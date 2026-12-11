#!/usr/bin/env node
// Fit the preflop solver's equity-realization model (js/preflop.js#REALIZATION)
// to our own postflop solves.
//
//   node scripts/calibrate.mjs run --depth 100 --line srp-btn-bb [--flops 12] [--seed 1] [--target 0.01] [--parallel 2]
//       Solve sampled flops for one preflop line (ranges from data/preflop/lines-<depth>.json,
//       written by `preflop.mjs solve`) and record, per hand class, how far each player's
//       solved EV share of the pot lands from its raw equity on that flop.
//       Writes data/preflop/calibration/<depth>-<line>.json.
//   node scripts/calibrate.mjs fit
//       Fit lambda and the feature kappas per line, then their curves in SPR, from every
//       calibration file. Writes data/preflop/realization.json (read by `preflop.mjs solve`).
//   node scripts/calibrate.mjs matrix
//       Print the jobs (depth x line) as JSON, for .github/workflows/calibrate.yml.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Solver, chooseSizes, equityMatrix, COMBOS, idToCard, cardToId } from '../js/solver.js';
import { handKey } from '../js/cards.js';
import { mulberry32 } from '../js/scenario.js';
import { CLASSES, N_CLASSES, COMPAT, FEAT, FEATURES, CALIBRATION_LINES } from '../js/preflop.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'data', 'preflop');
const calDir = path.join(dir, 'calibration');
const DEPTHS = [100, 200];
const N = N_CLASSES;
const CLASS_OF = Int16Array.from(COMBOS, ([a, b]) => CLASSES.indexOf(handKey(idToCard(a), idToCard(b))));
const BB_DOLLARS = 2; // the postflop solver works at $1/$2

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const round = (x) => Number(x.toPrecision(6));

// ---- one flop (worker) ---------------------------------------------------------------

function solveFlop({ board, ranges, pot, stack, flopSizes, target, maxIterations }) {
  const combos = ranges.map((r) => Float64Array.from(CLASS_OF, (c) => r[c]));
  const b = board.map(cardToId);
  const sizes = chooseSizes({ board: b, pot, stack, ranges: combos }).sizes;
  const s = new Solver({
    board: b, pot, stack, ranges: combos,
    sizes: [[sizes[0]], [sizes[1]]],
    firstStreetSizes: flopSizes ? [[flopSizes[0]], [flopSizes[1]]] : undefined,
    algorithm: 'dcfr', sumStreets: 3,
  });
  const stats = s.stats();
  let exploitability = Infinity;
  while (s.iterations < maxIterations) {
    s.run(Math.min(25, maxIterations - s.iterations));
    exploitability = s.exploitability();
    if (exploitability <= target) break;
  }
  // Raw equity on this flop over every turn and river: E[i * n1 + j], 0 if blocked.
  const E = equityMatrix(b, s.hands[0], s.hands[1]);
  const [n0, n1] = s.n;
  const out = [];
  for (let p = 0; p < 2; p++) {
    const opp = s.weights[1 - p];
    const v = Float64Array.from(s.evaluate(s.root, p, opp, 'avg'));
    const z = s.blockedSums(p, opp);
    const W = new Float64Array(N);
    const R = new Float64Array(N);
    const EQ = new Float64Array(N);
    for (let i = 0; i < s.n[p]; i++) {
      if (!(z[i] > 0)) continue;
      let e = 0;
      if (p === 0) for (let j = 0; j < n1; j++) e += opp[j] * E[i * n1 + j];
      else {
        for (let j = 0; j < n0; j++) e += opp[j] * E[j * n1 + i];
        e = z[i] - e;
      }
      e /= z[i];
      const share = v[i] / z[i] / pot;
      const w = s.weights[p][i] * z[i];
      const c = CLASS_OF[s.hands[p][i]];
      W[c] += w;
      R[c] += w * (share - e);
      EQ[c] += w * e;
    }
    out.push({ W, R, EQ });
  }
  return { sizes, exploitability, iterations: s.iterations, ms: s.ms, mb: stats.mb, players: out };
}

// ---- run: sampled flops for one line ---------------------------------------------------

// Flops per job and how many run at once, by cost (GitHub runners: 4 cores, 16 GB).
// Limped and deep single-raised pots take 15-60 min and several GB per flop.
export function jobSize(line, depth) {
  const kind = line.split('-')[0];
  if (kind === '4bp' || kind === '3bp') return { flops: 24, parallel: 3 };
  if (kind === 'srp') return depth >= 200 ? { flops: 8, parallel: 2 } : { flops: 12, parallel: 2 };
  return depth >= 200 ? { flops: 6, parallel: 2 } : { flops: 8, parallel: 2 }; // limped
}

function dealFlops(rng, n) {
  const flops = [];
  while (flops.length < n) {
    const cards = new Set();
    while (cards.size < 3) cards.add(Math.floor(rng() * 52));
    flops.push([...cards].map(idToCard));
  }
  return flops;
}

async function run() {
  const depth = +arg('depth', 100);
  const line = arg('line');
  if (!CALIBRATION_LINES[line]) throw new Error(`Unknown line "${line}": ${Object.keys(CALIBRATION_LINES).join(', ')}`);
  const nFlops = +arg('flops', jobSize(line, depth).flops);
  // Stop starting flops after this many minutes and keep what is done.
  const budget = +arg('budget', 290) * 60000;
  const seed = +arg('seed', 1);
  const target = +arg('target', 0.01);
  const parallel = Math.max(1, +arg('parallel', Math.min(jobSize(line, depth).parallel, os.cpus().length)));
  const lines = JSON.parse(fs.readFileSync(path.join(dir, `lines-${depth}.json`), 'utf8'));
  const L = lines.lines[line];
  const nameSeed = [...line].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, depth);
  const flops = dealFlops(mulberry32(nameSeed ^ seed), nFlops);
  const flopSizes = line.startsWith('3bp') || line.startsWith('4bp') ? [0.3, 0.3] : undefined;
  const job = { ranges: L.ranges, pot: L.pot * BB_DOLLARS, stack: L.behind * BB_DOLLARS, flopSizes, target, maxIterations: +arg('max-iterations', 400) };
  console.log(`${depth}bb ${line}: ${L.players.join(' vs ')}, pot ${L.pot}bb, ${L.behind}bb behind, ${nFlops} flops, ${parallel} at a time`);
  const results = new Array(nFlops);
  let next = 0;
  const t0 = Date.now();
  const worker = async () => {
    while (next < nFlops && Date.now() - t0 < budget) {
      const k = next++;
      // A flop that fails (e.g. out of memory) is logged and skipped.
      results[k] = await new Promise((res) => {
        const w = new Worker(fileURLToPath(import.meta.url), { workerData: { ...job, board: flops[k] }, resourceLimits: { maxOldGenerationSizeMb: Math.floor(14000 / parallel) } });
        w.on('message', res);
        w.on('error', (err) => {
          console.log(`  ${flops[k].join('')}: failed (${err.message})`);
          res(null);
        });
      });
      const r = results[k];
      if (!r) continue;
      console.log(`  ${flops[k].join('')}: ${r.iterations} it, ${(r.exploitability * 100).toFixed(2)}% pot, ${(r.ms / 1000).toFixed(0)} s, ${r.mb} MB (${((Date.now() - t0) / 60000).toFixed(1)} min)`);
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  const done = results.map((r, k) => [r, k]).filter(([r]) => r);
  if (!done.length) throw new Error('No flop finished within the budget');
  if (done.length < nFlops) console.log(`  time budget reached: ${done.length} of ${nFlops} flops`);
  const players = [0, 1].map((p) => {
    const acc = { W: new Float64Array(N), R: new Float64Array(N), EQ: new Float64Array(N) };
    for (const [r] of done) for (const key of ['W', 'R', 'EQ']) for (let c = 0; c < N; c++) acc[key][c] += r.players[p][key][c];
    return { pos: L.players[p], range: L.ranges[p], W: Array.from(acc.W, round), R: Array.from(acc.R, round), EQ: Array.from(acc.EQ, round) };
  });
  fs.mkdirSync(calDir, { recursive: true });
  const file = path.join(calDir, `${depth}-${line}.json`);
  fs.writeFileSync(file, JSON.stringify({
    depth, line, pot: L.pot, behind: L.behind, spr: L.spr, preflopModel: lines.model, target, seed,
    flops: done.map(([r, k]) => ({
      board: flops[k], sizes: r.sizes, exploitability: round(r.exploitability), iterations: r.iterations, ms: Math.round(r.ms), mb: r.mb,
      players: r.players.map((x) => ({ W: Array.from(x.W, round), R: Array.from(x.R, round) })),
    })),
    players,
  }) + '\n');
  console.log(`wrote ${path.relative(root, file)}`);
}

// ---- fit ---------------------------------------------------------------------------

// Weighted least squares; ridge shrinks each coefficient in proportion to its
// column's scale (ridge on standardized features).
function wls(X, y, w, ridge) {
  const k = X[0].length;
  const A = Array.from({ length: k }, () => new Float64Array(k));
  const b = new Float64Array(k);
  for (let r = 0; r < X.length; r++) {
    if (!w[r]) continue;
    for (let i = 0; i < k; i++) {
      b[i] += w[r] * X[r][i] * y[r];
      for (let j = 0; j < k; j++) A[i][j] += w[r] * X[r][i] * X[r][j];
    }
  }
  for (let i = 0; i < k; i++) A[i][i] *= 1 + Math.max(ridge, 1e-9);
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let j = c; j <= k; j++) M[r][j] -= f * M[c][j];
    }
  }
  return M.map((row, i) => row[k] / row[i]);
}

// Model terms per (player, class) row: [±V, S, D_f...] averaged over the
// opponent's range with card removal (see js/preflop.js#realization).
function design(cal, eq) {
  const rows = [];
  for (let p = 0; p < 2; p++) {
    const opp = cal.players[1 - p].range;
    const dir = p === 1 ? 1 : -1; // player 1 is in position
    for (let c = 0; c < N; c++) {
      if (!(cal.players[p].range[c] > 0)) continue;
      let m = 0;
      let V = 0;
      let S = 0;
      const D = new Float64Array(FEATURES.length);
      for (let j = 0; j < N; j++) {
        const x = opp[j] * COMPAT[c * N + j];
        if (!x) continue;
        const e = eq[c * N + j];
        const v = x * e * (1 - e);
        m += x;
        V += v;
        S += v * (2 * e - 1);
        for (let f = 0; f < FEATURES.length; f++) D[f] += v * (FEAT[c][f] - FEAT[j][f]);
      }
      if (m > 0) rows.push({ p, c, x: [dir * V / m, S / m, ...Array.from(D, (d) => d / m)] });
    }
  }
  return rows;
}

// Targets from a set of flops: per row, the mean gap between solved share and
// equity, weighted by how often the class reaches the flop (each player's
// weights normalised so both count equally).
function targets(rows, flops) {
  const W = [0, 1].map(() => new Float64Array(N));
  const R = [0, 1].map(() => new Float64Array(N));
  for (const f of flops) for (let p = 0; p < 2; p++) for (let c = 0; c < N; c++) {
    W[p][c] += f.players[p].W[c];
    R[p][c] += f.players[p].R[c];
  }
  const tot = W.map((a) => a.reduce((s, x) => s + x, 0));
  return {
    y: rows.map(({ p, c }) => (W[p][c] > 0 ? R[p][c] / W[p][c] : 0)),
    w: rows.map(({ p, c }) => (tot[p] > 0 ? W[p][c] / tot[p] : 0)),
  };
}

const sse = (rows, beta, { y, w }) => rows.reduce((s, row, r) => s + w[r] * (y[r] - row.x.reduce((t, x, i) => t + x * beta[i], 0)) ** 2, 0);

// Leave-one-flop-out error of a line's fit, relative to predicting no gap.
function cvError(rows, flops, ridge) {
  let err = 0;
  let base = 0;
  for (let k = 0; k < flops.length; k++) {
    const train = targets(rows, flops.filter((_, i) => i !== k));
    const test = targets(rows, [flops[k]]);
    const beta = wls(rows.map((r) => r.x), train.y, train.w, ridge);
    err += sse(rows, beta, test);
    base += sse(rows, beta.map(() => 0), test);
  }
  return err / base;
}

export const RIDGES = [0, 0.01, 0.03, 0.1, 0.3, 1, 3];

// Fit max * spr / (spr + half) to (spr, value) points: grid over half, least squares for max.
function fitCurve(points) {
  let best = null;
  for (let half = 0.25; half <= 128; half *= 1.1) {
    let num = 0;
    let den = 0;
    for (const { spr, value, weight = 1 } of points) {
      const g = spr / (spr + half);
      num += weight * g * value;
      den += weight * g * g;
    }
    const max = num / den;
    const err = points.reduce((s, { spr, value, weight = 1 }) => s + weight * (value - (max * spr) / (spr + half)) ** 2, 0);
    if (!best || err < best.err) best = { max, half, err };
  }
  return { max: round(best.max), half: round(best.half) };
}

function fit() {
  const eq = Float64Array.from(JSON.parse(fs.readFileSync(path.join(dir, 'equity.json'), 'utf8')).equity);
  const files = fs.existsSync(calDir) ? fs.readdirSync(calDir).filter((f) => f.endsWith('.json')).sort() : [];
  if (!files.length) throw new Error('No calibration files: run `calibrate.mjs run` first');
  const cals = files.map((f) => ({ file: f, cal: JSON.parse(fs.readFileSync(path.join(calDir, f), 'utf8')) }));
  for (const c of cals) c.rows = design(c.cal, eq);
  // One ridge for every line, chosen by leave-one-flop-out error over lines with 3+ flops.
  const cvLines = cals.filter((c) => c.cal.flops.length >= 3 && c.cal.flops[0].players);
  let ridge = 0.3;
  if (cvLines.length) {
    const scores = RIDGES.map((r) => cvLines.reduce((s, c) => s + cvError(c.rows, c.cal.flops, r), 0) / cvLines.length);
    ridge = RIDGES[scores.indexOf(Math.min(...scores))];
    console.log(`ridge by leave-one-flop-out: ${RIDGES.map((r, i) => `${r}: ${scores[i].toFixed(3)}`).join(', ')} -> ${ridge}`);
  } else console.log(`too few flops per line for cross-validation; ridge ${ridge}`);
  const lines = [];
  for (const { file, cal, rows } of cals) {
    const all = targets(rows, cal.flops[0].players ? cal.flops : [{ players: cal.players }]);
    const beta = wls(rows.map((r) => r.x), all.y, all.w, ridge);
    const cv = cal.flops.length >= 3 && cal.flops[0].players ? 1 - cvError(rows, cal.flops, ridge) : null;
    const r2 = 1 - sse(rows, beta, all) / sse(rows, beta.map(() => 0), all);
    const r = { lambda: beta[0], mu: beta[1], kappa: beta.slice(2), r2, cvR2: cv };
    const worst = Math.max(...cal.flops.map((x) => x.exploitability));
    lines.push({ file, depth: cal.depth, line: cal.line, spr: round(cal.spr), flops: cal.flops.length, worstExploitability: worst, ...r });
    console.log(`${file.padEnd(24)} spr ${cal.spr.toFixed(2).padStart(6)}  lambda ${r.lambda.toFixed(3)}  mu ${r.mu.toFixed(3)}  kappa ${r.kappa.map((k) => k.toFixed(3)).join(' ')}  R2 ${r2.toFixed(2)}  CV R2 ${cv === null ? '-' : cv.toFixed(2)}  (${cal.flops.length} flops)`);
  }
  const curve = (get) => fitCurve(lines.map((l) => ({ spr: l.spr, value: get(l), weight: l.flops })));
  const model = {
    source: `fitted from ${lines.reduce((s, l) => s + l.flops, 0)} flop solves over ${lines.length} lines, ridge ${ridge} (${new Date().toISOString().slice(0, 10)})`,
    lambda: curve((l) => l.lambda),
    mu: curve((l) => l.mu),
    kappa: FEATURES.map((_, f) => curve((l) => l.kappa[f])),
  };
  const round3 = (x) => Math.round(x * 1000) / 1000;
  fs.writeFileSync(path.join(dir, 'realization.json'), JSON.stringify({
    features: FEATURES, ridge, model,
    lines: lines.map((l) => ({ ...l, lambda: round3(l.lambda), mu: round3(l.mu), kappa: l.kappa.map(round3), r2: round3(l.r2), cvR2: l.cvR2 === null ? null : round3(l.cvR2) })),
  }, null, 1) + '\n');
  console.log(`lambda ${JSON.stringify(model.lambda)}; mu ${JSON.stringify(model.mu)}; kappa ${FEATURES.map((f, i) => `${f} ${JSON.stringify(model.kappa[i])}`).join(', ')}`);
  console.log('wrote data/preflop/realization.json');
}

// ---- entry ---------------------------------------------------------------------------

if (!isMainThread) {
  parentPort.postMessage(solveFlop(workerData));
} else {
  const cmd = process.argv[2];
  if (cmd === 'run') await run();
  else if (cmd === 'fit') fit();
  else if (cmd === 'matrix') console.log(JSON.stringify(DEPTHS.flatMap((depth) => Object.keys(CALIBRATION_LINES).map((line) => ({ depth, line, ...jobSize(line, depth) })))));
  else console.log('usage: calibrate.mjs run --depth 100 --line srp-btn-bb [--flops N] | fit | matrix');
}
