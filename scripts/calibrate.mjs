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
import { CLASSES, N_CLASSES, WEIGHTS, COMPAT, CALIBRATION_LINES, TERMS, BASES, termValues, realization, handStrength, MATCHUP_GROUPS, GROUP_OF } from '../js/preflop.js';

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
  // UTG pots solve fastest and their close calls (22-TT) need the most flops.
  if (line.startsWith('srp-utg')) return { flops: depth >= 200 ? 4 : 6, parallel: 2, parts: 8 };
  if (kind === 'srp') return depth >= 200 ? { flops: 4, parallel: 2, parts: 4 } : { flops: 6, parallel: 2, parts: 4 };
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
  'srp-utg-btn': [['vsOpen.BTN.UTG', 'call']],
  'srp-sb-bb': [['vsOpen.BB.SB', 'call']],
  '3bp-co-btn': [['rfi.CO', 'raise'], ['vs3bet.CO.BTN', 'call']],
  '3bp-btn-bb': [['rfi.BTN', 'raise'], ['vs3bet.BTN.BB', 'call']],
  '4bp-btn-sb': [['vsOpen.SB.BTN', 'raise'], ['vs4bet.invested', 'call']],
};
// The opener's range is widened the same way, less: to EXPLORE_OPEN x the
// ranges.csv chart plus borderline hands it leaves out. (Not the SB, whose
// chart limps most hands, and whose solved raises are wide anyway.)
const EXPLORE_OPEN = 0.25;
const BORDERLINE_OPENS = { UTG: ['AJo', 'KQo', '55', 'A4s', 'K9s', 'J9s', 'T9s', '87s'], CO: ['A9o', 'A8o', 'A5o', 'K9o', 'T9o'], BTN: [] };
export function exploreRanges(line, L) {
  const wide = exploreCaller(line, L);
  const opener = CALIBRATION_LINES[line][0][0];
  if (!line.startsWith('srp') || !BORDERLINE_OPENS[opener]) return wide;
  const chart = allCharts(1).pro[`rfi.${opener}`].freq;
  const floor = (k) => EXPLORE_OPEN * Math.max(chart.get(k)?.raise || 0, BORDERLINE_OPENS[opener].includes(k) ? 1 : 0);
  return { ...wide, ranges: wide.ranges.map((r, p) => (wide.players[p] !== opener ? r : r.map((x, c) => Math.max(x, floor(CLASSES[c]))))) };
}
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
  const L = exploreRanges(line, lines.lines[line]);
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
  return solveLinear(A);
}

const sse = (rows, beta, t) => rows.reduce((s, r, n) => s + t.w[n] * (t.y[n] - r.x.reduce((u, x, i) => u + x * beta[i], 0)) ** 2, 0);

const predict = (r, beta) => r.x.reduce((u, x, i) => u + x * beta[i], 0);

// ---- matchup corrections (js/preflop.js#matchupShift): what the regression
// misses on each single-raised and 3-bet line, one number per hand and role. A Gaussian
// process: corrections are 0 give or take a little, and alike for similar hands
// (similarity), so a noisy hand leans on its neighbours and an unmeasured one
// falls back to them, or to 0 when none are near. Fitted on both depths, then
// per depth starting from that.

const LINE_MATCHUP = { 'srp-utg-bb': 'oopEarly', 'srp-btn-bb': 'oopLate', 'srp-utg-btn': 'ipEarly', 'srp-co-btn': 'ipLate', 'srp-sb-bb': 'sb', '3bp-btn-bb': 'threeBetIp', '3bp-co-btn': 'threeBetOop' };
const GROUPS = Object.keys(MATCHUP_GROUPS);
// Chosen by held-out rounds (hand-by-hand R^2 0.757; 0.745-0.757 over the ranges tried).
const SHRINK = 300; // combos x flops of evidence a hand needs to count half on its own
const REACH = 3; // ranks over which hands of a kind stay alike
const KINSHIP = 0.5; // how alike a suited hand and its offsuit twin are
const similarity = (i, j) => {
  const [a, b] = [CLASSES[i], CLASSES[j]];
  if ((a.length === 2) !== (b.length === 2)) return 0;
  const gap = (k) => 'AKQJT98765432'.indexOf(a[k]) - 'AKQJT98765432'.indexOf(b[k]);
  const d2 = a.length === 2 ? gap(0) ** 2 : gap(0) ** 2 + gap(1) ** 2;
  return Math.exp(-d2 / (2 * REACH ** 2)) * (a[2] === b[2] ? 1 : KINSHIP);
};
// Inverse of the prior covariance, the penalty matrix of the fit.
let PRIOR = null;
function prior() {
  if (PRIOR) return PRIOR;
  const M = Array.from({ length: N }, (_, i) => Float64Array.from({ length: 2 * N }, (__, j) => (j < N ? similarity(i, j) + (i === j ? 0.02 : 0) : j - N === i ? 1 : 0)));
  for (let c = 0; c < N; c++) {
    const p = M[c][c]; // positive definite: no pivoting needed
    for (let j = c; j < 2 * N; j++) M[c][j] /= p;
    for (let r = 0; r < N; r++) {
      const f = M[r][c];
      if (r === c || !f) continue;
      for (let j = c; j < 2 * N; j++) M[r][j] -= f * M[c][j];
    }
  }
  return (PRIOR = M.map((row) => row.slice(N)));
}
const MIN_REACH = 0.1; // classes barely in a range are measured too noisily
const measured = (c, r, n) => c.t.w[n] > 0 && c.cal.players[r.p].range[r.c] >= MIN_REACH;

// Row of the correction regression: [caller values, raiser values]; the hand's
// own counts +1, the opponent's minus their share of its range.
function groupRow(c, r) {
  const x = new Float64Array(2 * N);
  const opp = c.cal.players[1 - r.p].range;
  const [mine, theirs] = r.a > 0 ? [N, 0] : [0, N];
  let m = 0;
  for (let j = 0; j < N; j++) m += opp[j] * COMPAT[r.c * N + j];
  for (let j = 0; j < N; j++) x[theirs + j] -= (opp[j] * COMPAT[r.c * N + j]) / m;
  x[mine + r.c] += 1;
  return x;
}

function solveLinear(A) {
  const k = A.length;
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

export function fitMatchups(cals, beta) {
  const G = N;
  const K = 2 * N;
  const P = prior();
  // Corrections around `start`, or null without data.
  const solve = (subset, start) => {
    const A = Array.from({ length: K }, (_, i) => Float64Array.from({ length: K + 1 }, (__, j) => (j < K && (i < N) === (j < N) ? SHRINK * P[i % N][j % N] : 0)));
    let n0 = 0;
    for (const c of subset) {
      c.rows.forEach((r, n) => {
        if (!measured(c, r, n)) return;
        n0++;
        const w = c.cal.flops.length * WEIGHTS[r.c];
        const x = rowOf(c, n);
        const e = c.t.y[n] - predict(r, beta) - dot(x, start);
        const at = [];
        for (let i = 0; i < K; i++) if (x[i]) at.push(i);
        for (const i of at) {
          A[i][K] += w * x[i] * e;
          for (const j of at) A[i][j] += w * x[i] * x[j];
        }
      });
    }
    return n0 ? solveLinear(A).map((v, i) => v + start[i]) : null;
  };
  const out = Object.fromEntries(DEPTHS.map((d) => [d, {}]));
  for (const [line, matchup] of Object.entries(LINE_MATCHUP)) {
    const of = cals.filter((c) => c.weight && c.cal.line === line);
    const pooled = solve(of, new Array(K).fill(0));
    if (!pooled) continue; // not measured: no correction
    for (const d of DEPTHS) {
      const v = solve(of.filter((c) => c.cal.depth === d), pooled) || pooled;
      out[d][matchup] = { caller: v.slice(0, G).map(round), raiser: v.slice(G).map(round) };
    }
  }
  return out;
}

const dot = (x, v) => x.reduce((s, y, i) => s + y * v[i], 0);
function rowOf(c, n) {
  c.groupRows ||= new Map();
  if (!c.groupRows.has(n)) c.groupRows.set(n, groupRow(c, c.rows[n]));
  return c.groupRows.get(n);
}

function correction(c, n, matchups) {
  const m = matchups?.[c.cal.depth]?.[LINE_MATCHUP[c.cal.line]];
  return m ? dot(rowOf(c, n), [...m.caller, ...m.raiser]) : 0;
}

// Cross-validation by round (files with one seed): fit on the other rounds,
// predict this one. Each round has its own ranges, so this measures what the
// preflop solve needs, predicting pots whose ranges were not fitted. Also
// scores corrected pots hand by hand (every combo counts the same), with
// and without the matchup corrections.
function crossValidate(cals, ridge) {
  const err = cals.map(() => 0);
  const base = cals.map(() => 0);
  const pots = { srp: [0, 0, 0], '3bp': [0, 0, 0] }; // squared error without and with corrections, total
  for (const seed of new Set(cals.map((c) => c.cal.seed))) {
    const train = cals.filter((c) => c.cal.seed !== seed);
    const beta = wls(train, ridge);
    const matchups = fitMatchups(train, beta);
    cals.forEach((c, n) => {
      if (c.cal.seed !== seed) return;
      err[n] = c.weight * sse(c.rows, beta, c.t);
      base[n] = c.weight * sse(c.rows, beta.map(() => 0), c.t);
      if (!c.weight || !LINE_MATCHUP[c.cal.line]) return;
      const srp = pots[c.cal.line.slice(0, 3)];
      c.rows.forEach((r, k) => {
        if (!measured(c, r, k)) return;
        const w = c.cal.flops.length * WEIGHTS[r.c];
        const e = c.t.y[k] - predict(r, beta);
        srp[0] += w * e ** 2;
        srp[1] += w * (e - correction(c, k, matchups)) ** 2;
        srp[2] += w * c.t.y[k] ** 2;
      });
    });
  }
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  return { overall: 1 - sum(err) / sum(base), pots: Object.entries(pots).map(([name, s]) => [name, 1 - s[0] / s[2], 1 - s[1] / s[2]]), perFile: err.map((e, n) => (base[n] > 0 ? 1 - e / base[n] : null)) };
}

// Hand groups the model must get right on average, for raisers and callers
// separately, overall and on every line and depth. R^2 alone hid a 0.1-0.3 pot
// error on callers' pairs for 3 rounds, and the overall means then hid that
// the BB's pairs were 0.1 too low vs UTG while the BTN's were too high vs CO.
export const HAND_GROUPS = MATCHUP_GROUPS;
const MAX_BIAS = 0.05; // of the pot

// Mean of measured - fitted share per group and role (and line), weighted by
// combos and flops. se: standard error between files, null with one file. A
// line's group fails only when it is off by more than noise (2 se).
function checkGroups(cals, beta, matchups, byLine = false) {
  const acc = new Map();
  for (const c of cals) {
    if (!c.weight) continue;
    c.rows.forEach((r, n) => {
      if (!r.a || GROUP_OF[r.c] < 0 || !measured(c, r, n)) return;
      const key = [r.a > 0 ? 'raiser' : 'caller', GROUPS[GROUP_OF[r.c]], ...(byLine ? [c.cal.depth, c.cal.line] : [])].join('|');
      const files = acc.get(key) || acc.set(key, new Map()).get(key);
      const f = files.get(c.file) || files.set(c.file, [0, 0]).get(c.file);
      const w = c.cal.flops.length * WEIGHTS[r.c];
      f[0] += w;
      f[1] += w * (c.t.y[n] - predict(r, beta) - correction(c, n, matchups));
    });
  }
  return [...acc].map(([key, files]) => {
    const [role, group, depth, line] = key.split('|');
    const fs_ = [...files.values()];
    const W = fs_.reduce((s, f) => s + f[0], 0);
    const bias = fs_.reduce((s, f) => s + f[1], 0) / W;
    const n = fs_.length;
    const se = n > 1 ? Math.sqrt((fs_.reduce((s, f) => s + (f[1] - f[0] * bias) ** 2, 0) / W ** 2) * (n / (n - 1))) : null;
    const ok = Math.abs(bias) <= MAX_BIAS || (byLine && (se === null || Math.abs(bias) <= 2 * se));
    return { role, group, ...(byLine ? { depth: +depth, line } : {}), bias: round(bias), se: se === null ? null : round(se), ok };
  });
}

// The parts of one line and round are one deal with the same ranges: join their
// flops, because a pair only counts where a file has flops with and without a set.
export function mergeParts(loaded) {
  const out = new Map();
  for (const { file, cal } of loaded) {
    const key = file.replace(/\.p\d+\.json$/, '.json');
    const had = out.get(key);
    const same = had && had.cal.players.every((p, i) => p.range.every((x, c) => x === cal.players[i].range[c]));
    if (same) had.cal = { ...had.cal, flops: [...had.cal.flops, ...cal.flops] };
    else out.set(had ? file : key, { file: had ? file : key, cal });
  }
  return [...out.values()];
}

export const RIDGES = [0, 0.01, 0.03, 0.1, 0.3, 1];

function fit() {
  const eq = Float64Array.from(JSON.parse(fs.readFileSync(path.join(dir, 'equity.json'), 'utf8')).equity);
  const hs = handStrength(eq);
  const files = fs.existsSync(calDir) ? fs.readdirSync(calDir).filter((f) => f.endsWith('.json')).sort() : [];
  if (!files.length) throw new Error('No calibration files: run `calibrate.mjs run` first');
  const loaded = files.map((file) => {
    const cal = JSON.parse(fs.readFileSync(path.join(calDir, file), 'utf8'));
    if (!cal.flops[0]?.players) throw new Error(`${file} has no per-flop data: re-run it`);
    return { file, cal };
  });
  const cals = mergeParts(loaded).map(({ file, cal }) => {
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
  const matchups = fitMatchups(used, beta);
  for (const [name, without, with_] of scores[best].pots) console.log(`${name} pots, held-out R^2 hand by hand: ${without.toFixed(3)}, with matchup corrections ${with_.toFixed(3)}`);
  const coef = TERMS.map((_, k) => BASES.map((__, b) => round(beta[k * BASES.length + b])));
  const nFlops = used.reduce((s, c) => s + c.cal.flops.length, 0);
  const model = { source: `fitted to ${nFlops} flop solves in ${used.length} files, ridge ${ridge}, held-out-round R^2 ${scores[best].overall.toFixed(2)} (${new Date().toISOString().slice(0, 10)})`, terms: TERMS, bases: BASES, coef, matchups };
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
  const checks = checkGroups(used, beta, matchups);
  const lineChecks = checkGroups(used, beta, matchups, true);
  console.log(`hand-group bias (measured - fitted, pots; limit ${MAX_BIAS}):`);
  for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.role} ${c.group.padEnd(18)} ${c.bias.toFixed(3)}`);
  const off = lineChecks.filter((c) => !c.ok);
  console.log(`by line: ${off.length} of ${lineChecks.length} off by more than ${MAX_BIAS} and 2 standard errors`);
  for (const c of off) console.log(`  FAIL ${c.depth}bb ${c.line} ${c.role} ${c.group.padEnd(18)} ${c.bias.toFixed(3)} +- ${c.se.toFixed(3)}`);
  fs.writeFileSync(path.join(dir, 'realization.json'), JSON.stringify({ model, ridge, cv: scores.map((s, i) => ({ ridge: RIDGES[i], r2: round(s.overall) })), checks, lineChecks, files: fileStats }, null, 1) + '\n');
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
