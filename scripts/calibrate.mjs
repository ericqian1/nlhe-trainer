#!/usr/bin/env node
// Fit the preflop solver's equity-realization model (js/preflop.js#REALIZATION)
// to our own postflop solves.
//
//   node scripts/calibrate.mjs run --depth 100 --line srp-btn-bb [--flops 12] [--seed 1] [--target 0.01] [--parallel 2]
//       Solve sampled flops for one preflop line (ranges from data/preflop/lines-<depth>.json,
//       written by `preflop.mjs solve`) and record, per hand class, how far each player's
//       solved EV share of the pot lands from its raw equity on that flop.
//       Writes data/preflop/calibration/<depth>-<line>.s<seed>[.p<part>].json (--part k --parts n
//       splits a line's flops over several jobs).
//   node scripts/calibrate.mjs fit
//       One weighted regression of the realization terms (js/preflop.js#TERMS) over every
//       calibration file. Writes data/preflop/realization.json (read by `preflop.mjs solve`).
//   node scripts/calibrate.mjs matrix [--limped]
//       Print the jobs (depth x line) as JSON, for .github/workflows/calibrate.yml.
//       Limped pots (2-4.5 h per job) only with --limped.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Solver, chooseSizes, equityMatrix, COMBOS, idToCard, cardToId } from '../js/solver.js';
import { handKey } from '../js/cards.js';
import { loadRanges, allCharts } from '../js/profiles.js';
import { mulberry32 } from '../js/scenario.js';
import { CLASSES, N_CLASSES, WEIGHTS, COMPAT, CALIBRATION_LINES, TERMS, BASES, termValues, realization, handStrength } from '../js/preflop.js';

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

// Flops per job, how many run at once and how many jobs (parts) a line is split
// into, by cost (GitHub runners: 4 cores, 16 GB; the solver's arrays live
// outside the JS heap, so worker heap limits don't cap them). Single-raised
// pots take 15-90 min and 2-4 GB per flop; limped pots more than a runner can
// hold twice, so they solve one flop at a time over several jobs.
export function jobSize(line, depth) {
  const kind = line.split('-')[0];
  if (kind === '4bp' || kind === '3bp') return { flops: 24, parallel: 3, parts: 1 };
  if (kind === 'srp') return depth >= 200 ? { flops: 8, parallel: 2, parts: 2 } : { flops: 12, parallel: 2, parts: 2 };
  return depth >= 200 ? { flops: 2, parallel: 1, parts: 4 } : { flops: 2, parallel: 1, parts: 5 }; // limped
}

// Flops dealt off shuffled decks, 17 per deck: every flop is uniform, and each
// rank comes up almost equally often, so few flops still balance who hits.
export function dealFlops(rng, n) {
  const flops = [];
  while (flops.length < n) {
    const deck = Array.from({ length: 52 }, (_, i) => i);
    for (let i = 51; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    for (let k = 0; k + 3 <= 51 && flops.length < n; k += 3) flops.push(deck.slice(k, k + 3).map(idToCard));
  }
  return flops;
}

// The caller's chart decisions on each line (data/ranges.csv Pro). The caller's
// solved range is widened to at least EXPLORE x this one: flops are otherwise
// only solved with hands the current solution plays, so a hand it wrongly
// folds would never be measured and the mistake could not correct itself.
// (4-bet pots take the whole chart range: it is only about 2% of hands.)
const EXPLORE = 0.5;
const CALLER_CHARTS = {
  'srp-btn-bb': [['vsOpen.BB.BTN', 'call']],
  'srp-utg-bb': [['vsOpen.BB.UTG', 'call']],
  'srp-co-btn': [['vsOpen.BTN.CO', 'call']],
  'srp-sb-bb': [['vsOpen.BB.SB', 'call']],
  '3bp-co-btn': [['rfi.CO', 'raise'], ['vs3bet.CO.BTN', 'call']],
  '3bp-btn-bb': [['rfi.BTN', 'raise'], ['vs3bet.BTN.BB', 'call']],
  '4bp-btn-sb': [['vsOpen.SB.BTN', 'raise'], ['vs4bet.invested', 'call']],
};
export function exploreCaller(line, L) {
  const steps = CALLER_CHARTS[line];
  if (!steps) return L;
  loadRanges(fs.readFileSync(path.join(root, 'data', 'ranges.csv'), 'utf8'));
  const charts = allCharts(1).pro;
  const caller = CALIBRATION_LINES[line].at(-1)[0];
  const floor = line.startsWith('4bp') ? 1 : EXPLORE;
  const ranges = L.ranges.map((r, p) => (L.players[p] !== caller ? r : r.map((x, c) => {
    const chart = steps.reduce((f, [spot, act]) => f * (charts[spot].freq.get(CLASSES[c])?.[act] || 0), 1);
    return Math.max(x, floor * chart);
  })));
  return { ...L, ranges };
}

async function run() {
  const depth = +arg('depth', 100);
  const line = arg('line');
  if (!CALIBRATION_LINES[line]) throw new Error(`Unknown line "${line}": ${Object.keys(CALIBRATION_LINES).join(', ')}`);
  const nFlops = +arg('flops', jobSize(line, depth).flops);
  const part = +arg('part', 0);
  const parts = +arg('parts', 1);
  // Stop starting flops after this many minutes and keep what is done.
  const budget = +arg('budget', 290) * 60000;
  const seed = +arg('seed', 1);
  const target = +arg('target', 0.01);
  const parallel = Math.max(1, +arg('parallel', Math.min(jobSize(line, depth).parallel, os.cpus().length)));
  const lines = JSON.parse(fs.readFileSync(path.join(dir, `lines-${depth}.json`), 'utf8'));
  const L = exploreCaller(line, lines.lines[line]);
  // A line nobody takes has nothing to measure.
  if (L.ranges.some((r) => !r.some((x) => x > 0))) {
    console.log(`${depth}bb ${line}: ${L.players.join(' vs ')} never reach this flop in the current preflop solution; skipped`);
    return;
  }
  const nameSeed = [...line].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, depth);
  // Part k of n takes flops k*nFlops .. (k+1)*nFlops-1 of one seeded deal.
  const flops = dealFlops(mulberry32(nameSeed ^ seed), nFlops * parts).slice(part * nFlops, (part + 1) * nFlops);
  const flopSizes = line.startsWith('3bp') || line.startsWith('4bp') ? [0.3, 0.3] : undefined;
  const job = { ranges: L.ranges, pot: L.pot * BB_DOLLARS, stack: L.behind * BB_DOLLARS, flopSizes, target, maxIterations: +arg('max-iterations', 400) };
  console.log(`${depth}bb ${line}${parts > 1 ? ` part ${part + 1}/${parts}` : ''}: ${L.players.join(' vs ')}, pot ${L.pot}bb, ${L.behind}bb behind, ${nFlops} flops, ${parallel} at a time`);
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
  // Files from every round are kept: each holds the ranges it was solved with.
  const file = path.join(calDir, `${depth}-${line}.s${seed}${parts > 1 ? `.p${part}` : ''}.json`);
  fs.writeFileSync(file, JSON.stringify({
    depth, line, part, parts, pot: L.pot, behind: L.behind, spr: L.spr, preflopModel: lines.model, target, seed,
    flops: done.map(([r, k]) => ({
      board: flops[k], sizes: r.sizes, exploitability: round(r.exploitability), iterations: r.iterations, ms: Math.round(r.ms), mb: r.mb,
      players: r.players.map((x) => ({ W: Array.from(x.W, round), R: Array.from(x.R, round) })),
    })),
    players,
  }) + '\n');
  console.log(`wrote ${path.relative(root, file)}`);
}

// ---- fit ---------------------------------------------------------------------------
//
// One regression over every calibration file: per player and hand class, the
// mean gap between solved pot share and flop equity is modelled as
//   sum_k sum_b coef[k][b] * spr / (spr + BASES[b]) * T_k
// where T_k is term k (js/preflop.js#termValues) averaged over the opponent's
// range with card removal. Each file is its own group (its own ranges), so
// files from earlier rounds remain valid data.

const aggressorOf = (line) => {
  const raises = CALIBRATION_LINES[line].filter(([, a]) => a === 'raise');
  return raises.length ? raises[raises.length - 1][0] : null;
};

function design(cal, eq, hs) {
  const rows = [];
  const aggr = aggressorOf(cal.line);
  const basis = BASES.map((h) => cal.spr / (cal.spr + h));
  for (let p = 0; p < 2; p++) {
    const me = cal.players[p];
    const opp = cal.players[1 - p];
    const d = p === 1 ? 1 : -1; // player 1 is in position
    const a = aggr === me.pos ? 1 : aggr === opp.pos ? -1 : 0;
    for (let c = 0; c < N; c++) {
      if (!(me.range[c] > 0)) continue;
      let m = 0;
      const T = new Float64Array(TERMS.length);
      for (let j = 0; j < N; j++) {
        const x = opp.range[j] * COMPAT[c * N + j];
        if (!x) continue;
        termValues(eq[c * N + j], c, j, d, a, hs).forEach((t, k) => (T[k] += x * t));
        m += x;
      }
      if (m > 0) rows.push({ p, c, a, x: [...T].flatMap((t) => basis.map((g) => (g * t) / m)) });
    }
  }
  return rows;
}

// Chance that a pocket pair flops a set or better.
const SET_ODDS = 1 - (48 * 47 * 46) / (50 * 49 * 48);
// Per row: mean gap over the given flops, weighted by how often the class
// reaches the flop (each player's weights sum to 1). Pairs earn most of their
// gap on the 12% of flops that make a set, which a dozen flops over- or
// under-sample: their set and no-set flops are averaged separately and combined
// at the exact odds (a pair that saw only one kind has no target).
export function targets(rows, flops) {
  const zero = () => [0, 1].map(() => [new Float64Array(N), new Float64Array(N)]);
  const W = zero(); // [player][set flopped][class]
  const R = zero();
  for (const f of flops) {
    const ranks = new Set(f.board.map((card) => card[0]));
    for (let p = 0; p < 2; p++) for (let c = 0; c < N; c++) {
      const set = CLASSES[c].length === 2 && ranks.has(CLASSES[c][0]) ? 1 : 0;
      W[p][set][c] += f.players[p].W[c];
      R[p][set][c] += f.players[p].R[c];
    }
  }
  const tot = W.map((kinds) => kinds.reduce((s, a) => s + a.reduce((x, y) => x + y, 0), 0));
  const y = [];
  const w = [];
  for (const { p, c } of rows) {
    const [miss, set] = [W[p][0][c], W[p][1][c]];
    const pair = CLASSES[c].length === 2;
    if (!(miss + set > 0) || (pair && !(miss > 0 && set > 0))) {
      y.push(0);
      w.push(0);
      continue;
    }
    y.push(pair ? (1 - SET_ODDS) * R[p][0][c] / miss + SET_ODDS * R[p][1][c] / set : R[p][0][c] / miss);
    w.push((miss + set) / tot[p]);
  }
  return { y, w };
}

// Weight of a file in the fit: its flops, or 0 when a player's range is under
// MIN_WIDTH of all hands. Against a range that is nearly one hand (rounds 1-4
// had callers holding only QQ) the opponent plays a different game.
const MIN_WIDTH = 0.015;
const width = (range) => range.reduce((s, x, c) => s + x * WEIGHTS[c], 0) / 1326;
const fileWeight = (cal) => (cal.players.some((p) => width(p.range) < MIN_WIDTH) ? 0 : cal.flops.length / 12);

// Weighted least squares over groups of rows; ridge shrinks each coefficient
// in proportion to its column's scale.
function wls(groups, ridge) {
  const k = groups[0].rows[0].x.length;
  const A = Array.from({ length: k }, () => new Float64Array(k + 1));
  for (const { rows, t, weight } of groups) {
    rows.forEach((r, n) => {
      const w = t.w[n] * weight;
      if (!w) return;
      for (let i = 0; i < k; i++) {
        A[i][k] += w * r.x[i] * t.y[n];
        for (let j = 0; j < k; j++) A[i][j] += w * r.x[i] * r.x[j];
      }
    });
  }
  for (let i = 0; i < k; i++) A[i][i] = A[i][i] * (1 + ridge) + 1e-12;
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j];
    }
  }
  return A.map((row, i) => row[k] / row[i]);
}

const sse = (rows, beta, t) => rows.reduce((s, r, n) => s + t.w[n] * (t.y[n] - r.x.reduce((u, x, i) => u + x * beta[i], 0)) ** 2, 0);

// Cross-validation by round (files with one seed): fit on the other rounds,
// predict this one. Each round has its own ranges, so this measures what the
// preflop solve needs, predicting pots whose ranges were not fitted.
function crossValidate(cals, ridge) {
  const err = cals.map(() => 0);
  const base = cals.map(() => 0);
  for (const seed of new Set(cals.map((c) => c.cal.seed))) {
    const beta = wls(cals.filter((c) => c.cal.seed !== seed), ridge);
    cals.forEach((c, n) => {
      if (c.cal.seed !== seed) return;
      err[n] = c.weight * sse(c.rows, beta, c.t);
      base[n] = c.weight * sse(c.rows, beta.map(() => 0), c.t);
    });
  }
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  return { overall: 1 - sum(err) / sum(base), perFile: err.map((e, n) => (base[n] > 0 ? 1 - e / base[n] : null)) };
}

// Hand groups the model must get right on average, for raisers and callers
// separately. R^2 alone hid a 0.1-0.3 pot error on callers' pairs for 3 rounds.
const isPair = (k) => k.length === 2;
const low = (k) => 'T98765432'.includes(k[1]) && k[1] !== 'T';
export const HAND_GROUPS = {
  '22-55': (k) => isPair(k) && '2345'.includes(k[0]),
  '66-99': (k) => isPair(k) && '6789'.includes(k[0]),
  'TT-QQ': (k) => isPair(k) && 'TJQ'.includes(k[0]),
  'KK-AA': (k) => isPair(k) && 'KA'.includes(k[0]),
  'A2s-A9s': (k) => k[0] === 'A' && k[2] === 's' && low(k),
  'A2o-A9o': (k) => k[0] === 'A' && k[2] === 'o' && low(k),
  'suited broadway': (k) => k[2] === 's' && 'KQJ'.includes(k[0]) && !low(k),
  'offsuit broadway': (k) => k[2] === 'o' && 'KQJ'.includes(k[0]) && !low(k),
  'suited connectors': (k) => ['T9s', '98s', '87s', '76s', '65s', '54s'].includes(k),
};
const MAX_BIAS = 0.05; // of the pot
const MIN_REACH = 0.1; // classes barely in a range are measured too noisily

// Mean of measured - fitted gap per group and role, weighted by combos and flops.
function checkGroups(cals, beta) {
  const out = [];
  for (const [role, a] of [['raiser', 1], ['caller', -1]]) {
    for (const [name, has] of Object.entries(HAND_GROUPS)) {
      let W = 0;
      let D = 0;
      for (const c of cals) {
        if (!c.weight) continue;
        c.rows.forEach((r, n) => {
          if (r.a !== a || !c.t.w[n] || !has(CLASSES[r.c]) || c.cal.players[r.p].range[r.c] < MIN_REACH) return;
          const w = c.cal.flops.length * WEIGHTS[r.c];
          W += w;
          D += w * (c.t.y[n] - r.x.reduce((s, x, i) => s + x * beta[i], 0));
        });
      }
      if (W) out.push({ role, group: name, bias: round(D / W), ok: Math.abs(D / W) <= MAX_BIAS });
    }
  }
  return out;
}

export const RIDGES = [0, 0.01, 0.03, 0.1, 0.3, 1];

function fit() {
  const eq = Float64Array.from(JSON.parse(fs.readFileSync(path.join(dir, 'equity.json'), 'utf8')).equity);
  const hs = handStrength(eq);
  const files = fs.existsSync(calDir) ? fs.readdirSync(calDir).filter((f) => f.endsWith('.json')).sort() : [];
  if (!files.length) throw new Error('No calibration files: run `calibrate.mjs run` first');
  const cals = files.map((file) => {
    const cal = JSON.parse(fs.readFileSync(path.join(calDir, file), 'utf8'));
    if (!cal.flops[0]?.players) throw new Error(`${file} has no per-flop data: re-run it`);
    const rows = design(cal, eq, hs);
    return { file, cal, rows, t: targets(rows, cal.flops), weight: fileWeight(cal) };
  });
  const used = cals.filter((c) => c.weight > 0);
  console.log(`${used.length} of ${cals.length} files used (a range under ${MIN_WIDTH * 100}% of hands excludes a file)`);
  const scores = RIDGES.map((r) => crossValidate(cals, r));
  // The lightest ridge within 0.005 of the best: ties go to less shrinkage,
  // which otherwise pulls the strongest hands toward their equity.
  const top = Math.max(...scores.map((s) => s.overall));
  const best = scores.findIndex((s) => s.overall >= top - 0.005);
  const ridge = RIDGES[best];
  console.log(`cross-validated R^2 by ridge: ${RIDGES.map((r, i) => `${r}: ${scores[i].overall.toFixed(3)}`).join(', ')} -> ${ridge}`);
  const beta = wls(cals, ridge);
  const coef = TERMS.map((_, k) => BASES.map((__, b) => round(beta[k * BASES.length + b])));
  const nFlops = used.reduce((s, c) => s + c.cal.flops.length, 0);
  const model = { source: `fitted to ${nFlops} flop solves in ${used.length} files, ridge ${ridge}, held-out-round R^2 ${scores[best].overall.toFixed(2)} (${new Date().toISOString().slice(0, 10)})`, terms: TERMS, bases: BASES, coef };
  const fileStats = cals.map((c, n) => {
    const t = c.t;
    return {
      file: c.file, used: c.weight > 0, depth: c.cal.depth, line: c.cal.line, spr: round(c.cal.spr), flops: c.cal.flops.length,
      worstExploitability: Math.max(...c.cal.flops.map((f) => f.exploitability)),
      r2: round(1 - sse(c.rows, beta, t) / sse(c.rows, beta.map(() => 0), t)),
      cvR2: scores[best].perFile[n] === null ? null : round(scores[best].perFile[n]),
    };
  });
  for (const f of fileStats.filter((x) => x.used)) console.log(`  ${f.file.padEnd(26)} spr ${f.spr.toFixed(2).padStart(6)}  ${String(f.flops).padStart(2)} flops  R^2 ${f.r2.toFixed(2)}  CV R^2 ${f.cvR2 === null ? '-' : f.cvR2.toFixed(2)}`);
  console.log('coefficients by SPR:');
  for (const spr of [0.5, 2, 9, 18, 50]) console.log(`  spr ${String(spr).padStart(4)}: ${realization(spr, model).map((c, k) => `${TERMS[k]} ${c.toFixed(3)}`).join('  ')}`);
  const checks = checkGroups(used, beta);
  console.log(`hand-group bias (measured - fitted, pots; limit ${MAX_BIAS}):`);
  for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.role} ${c.group.padEnd(18)} ${c.bias.toFixed(3)}`);
  fs.writeFileSync(path.join(dir, 'realization.json'), JSON.stringify({ model, ridge, cv: scores.map((s, i) => ({ ridge: RIDGES[i], r2: round(s.overall) })), checks, files: fileStats }, null, 1) + '\n');
  console.log('wrote data/preflop/realization.json');
}

// ---- entry ---------------------------------------------------------------------------

if (!isMainThread) {
  parentPort.postMessage(solveFlop(workerData));
} else if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (cmd === 'run') await run();
  else if (cmd === 'fit') fit();
  else if (cmd === 'matrix') {
    const names = Object.keys(CALIBRATION_LINES).filter((line) => process.argv.includes('--limped') || !line.startsWith('limp'));
    console.log(JSON.stringify(DEPTHS.flatMap((depth) => names.flatMap((line) => {
      const size = jobSize(line, depth);
      return Array.from({ length: size.parts }, (_, part) => ({ depth, line, ...size, part }));
    }))));
  }
  else console.log('usage: calibrate.mjs run --depth 100 --line srp-btn-bb [--flops N] | fit | matrix');
}
