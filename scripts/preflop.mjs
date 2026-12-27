#!/usr/bin/env node
// Preflop solver CLI (needs the Rust backend: npm run build:native).
//   node scripts/preflop.mjs equity
//       builds data/preflop/equity.json: exact all-in equities of the 169 hand
//       classes, and the fitted 3- and 4-way shares (js/preflop.js#equityTables).
//   node scripts/preflop.mjs solve --format cash-100[,mtt-20,...|all] [--iters N] [--target bb] [--lines-only]
//       writes data/preflop/charts/<format>.json (js/charts.js reads it) and
//       data/preflop/lines/<format>.json (ranges entering the calibration flops).
//   node scripts/preflop.mjs exploit --format cash-100[,...|all]
//       writes data/preflop/exploits/<format>-<profile>.json, the best response to each
//       player profile (js/exploit.js); run it after a solve.
//   node scripts/preflop.mjs show --format cash-100 [--profile casual] [--spot rfi.BTN]
//       prints the range widths of a solved format, or one chart.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { N_CLASSES, CLASSES, WEIGHTS, extractCharts, REALIZATION, CALIBRATION_LINES, rangesAlong, pairOrder, INDIFFERENT_BB, handStrength, equityTables, POSITIONS } from '../js/preflop.js';
import { PreflopSolution, runPreflopBin, readF64 } from '../js/preflop-native.js';
import { FORMATS } from '../js/formats.js';
import { encodeCharts, decodeCharts } from '../js/charts.js';
import { formatCharts, exploitFile, adjustable } from '../js/profiles.js';
import { EXPLOIT_PROFILES, profileTable, bestResponse, adjust } from '../js/exploit.js';
import { ensureRanges } from './bank-io.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'data', 'preflop');
const EQUITY_FILE = path.join(dir, 'equity.json');
export const MODEL_FILE = path.join(dir, 'realization.json');
// The fitted postflop model if there is one, else the default guess.
export const loadModel = () => (fs.existsSync(MODEL_FILE) ? JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8')).model : REALIZATION);
export const loadTables = () => equityTables(JSON.parse(fs.readFileSync(EQUITY_FILE, 'utf8')));
export const chartFile = (id) => path.join(dir, 'charts', `${id}.json`);
export const linesFile = (id) => path.join(dir, 'lines', `${id}.json`);
export const DEFAULT_ITERS = 2000;
const TARGET = 0.0005; // bb per hand: stop once no seat gains more (0.05 bb/100)

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const N = N_CLASSES;
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

// ---- equity tables ---------------------------------------------------------------------

function solveLinear(A) {
  const k = A.length;
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < k; r++) {
      if (r === c || !A[r][c]) continue;
      const f = A[r][c] / A[c][c];
      for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j];
    }
  }
  return A.map((row, i) => row[k] / row[i]);
}

// Fit the n-way all-in share on sampled deals, weighted towards hands that get
// this far: a class at the 35th percentile counts half.
function fitMultiway(rows, n, eq) {
  const hs = handStrength(eq);
  const order = [...CLASSES.keys()].sort((a, b) => hs[b] - hs[a]);
  const weight = new Float64Array(N);
  let seen = 0;
  for (const h of order) {
    seen += WEIGHTS[h] / 1326;
    weight[h] = 1 / (1 + (seen / 0.35) ** 3);
  }
  const K = 2 + N;
  const A = Array.from({ length: K }, () => new Float64Array(K + 1));
  for (let k = 0; k < rows.length; k += 2 * n) {
    let w = 1;
    for (let p = 0; p < n; p++) w *= weight[rows[k + p]];
    if (w < 1e-3) continue;
    for (let p = 0; p < n; p++) {
      let prod = 1;
      let sum = 0;
      for (let o = 0; o < n; o++) {
        if (o === p) continue;
        const e = eq[rows[k + p] * N + rows[k + o]];
        prod *= e;
        sum += e;
      }
      const at = [[0, prod], [1, sum], [2 + rows[k + p], 1]];
      for (const [i, x] of at) {
        A[i][K] += w * x * rows[k + n + p];
        for (const [j, z] of at) A[i][j] += w * x * z;
      }
    }
  }
  const prior = n === 3 ? 0.24 : 0.16; // a class with few deals leans on the average intercept
  for (let i = 2; i < K; i++) {
    A[i][i] += 5;
    A[i][K] += 5 * prior;
  }
  const b = solveLinear(A);
  return { prod: round(b[0], 6), sum: round(b[1], 6), own: b.slice(2).map((x) => round(x, 5)) };
}

function buildEquity() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlhe-equity-'));
  try {
    const file = path.join(tmp, 'out.bin');
    runPreflopBin(['equity', file]);
    const all = readF64(file);
    const win = all.subarray(0, N * N);
    const tie = all.subarray(N * N);
    const eq = win.map((w, k) => w + tie[k] / 2);
    const multiway = {};
    const sample = { deals: 1500000, boards: 200, seed: 7 };
    for (const n of [3, 4]) {
      runPreflopBin(['multiway', file, '--players', n, '--deals', sample.deals, '--boards', sample.boards, '--seed', sample.seed + n]);
      multiway[n] = fitMultiway(readF64(file), n, eq);
    }
    fs.writeFileSync(EQUITY_FILE, JSON.stringify({ format: 2, classes: CLASSES, sample, win: Array.from(win, (x) => round(x, 6)), tie: Array.from(tie, (x) => round(x, 6)), multiway }) + '\n');
    console.log(`wrote ${path.relative(root, EQUITY_FILE)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- solve -----------------------------------------------------------------------------

export const width = (hands, acts, act) => {
  const k = acts.indexOf(act);
  return k < 0 ? 0 : Object.entries(hands).reduce((x, [h, c]) => x + c.f[k] * c.reach * WEIGHTS[CLASSES.indexOf(h)], 0) / 13.26;
};

// An open and a caller: nothing measures the value of 3-way pots, and the solver's
// callers hold only big hands, so it folds TT there. Cash and live games keep the
// rule-based charts; tournaments have no others.
const OPEN_AND_CALLER = /^vsOpen\.(\w+_\w+|[^.]+\.[^.]+\.[^.]+)$/;

function solveFormat(format, tables, model) {
  const t = Date.now();
  const s = new PreflopSolution({ format, tables, model });
  console.log(`${format.id}: ${s.nodes.length} decision nodes; ${model.source}`);
  s.solve({ iterations: +arg('iters', DEFAULT_ITERS), every: 100, target: +arg('target', TARGET), threads: arg('threads') });
  const gains = Object.fromEntries(s.gains.map((g, p) => [POSITIONS[p], round(g.gain * 100, 3)]));
  console.log(`  ${s.iterations} iterations, ${((Date.now() - t) / 1000).toFixed(0)} s; best-response gain (bb/100): ${Object.entries(gains).map((x) => x.join(' ')).join(', ')}`);
  const lines = Object.fromEntries(Object.entries(CALIBRATION_LINES).map(([name, steps]) => [name, rangesAlong(s, steps, { explore: true })]).filter(([, l]) => l));
  fs.mkdirSync(path.dirname(linesFile(format.id)), { recursive: true });
  fs.writeFileSync(linesFile(format.id), JSON.stringify({ format: format.id, model: model.source, iterations: s.iterations, lines }) + '\n');
  if (process.argv.includes('--lines-only')) return;
  const charts = extractCharts(s);
  if (format.ante === 0) for (const id of Object.keys(charts)) if (OPEN_AND_CALLER.test(id)) delete charts[id];
  const evs = Object.fromEntries(Object.entries(charts).filter(([, c]) => c.exact).map(([id, c]) => [id, Object.fromEntries(Object.entries(c.hands).map(([k, x]) => [k, x.ev]))]));
  const order = pairOrder(evs);
  for (const x of order) console.log(`  OUT OF ORDER ${x.id}: ${x.hand} is worth ${x.by.toFixed(2)}bb less than ${x.than}`);
  fs.mkdirSync(path.dirname(chartFile(format.id)), { recursive: true });
  fs.writeFileSync(chartFile(format.id), JSON.stringify(encodeCharts(charts, {
    id: format.id, model: model.source, iterations: s.iterations, gains, values: s.gains.map((g) => round(g.value * 100, 2)), margin: INDIFFERENT_BB,
  })) + '\n');
  console.log(`  ${Object.keys(charts).length} spots -> ${path.relative(root, chartFile(format.id))}`);
}

// Names the solve an adjustment file was built next to (checked by tests/formats.test.js).
export const sourceOf = (id) => createHash('sha256').update(fs.readFileSync(chartFile(id))).digest('hex').slice(0, 12);

// The best response to a table of each profile, next to the format's solved charts.
function exploit(format, tables, model) {
  if (!adjustable(format.id)) return console.log(`${format.id}: no adjustments, the profiles describe live cash players`);
  const t = Date.now();
  const gto = formatCharts(format.id);
  for (const profile of EXPLOIT_PROFILES) {
    const table = profileTable({ format, tables, model, profile, gto });
    const charts = {};
    for (let seat = 0; seat < 9; seat++) {
      for (const [id, spot] of Object.entries(bestResponse(table, seat))) {
        const c = adjust(spot, gto[id] || null, format.stack);
        if (Object.keys(c.hands).length) charts[id] = c;
      }
    }
    const file = path.join(root, exploitFile(format.id, profile));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(encodeCharts(charts, { id: format.id, profile, model: model.source, gto: sourceOf(format.id) })) + '\n');
  }
  console.log(`${format.id}: adjustments to ${EXPLOIT_PROFILES.join(', ')} in ${((Date.now() - t) / 1000).toFixed(0)} s`);
}

function show(id) {
  const profile = arg('profile');
  const { spots, ...meta } = decodeCharts(JSON.parse(fs.readFileSync(profile ? path.join(root, exploitFile(id, profile)) : chartFile(id), 'utf8')));
  const only = arg('spot');
  if (only) {
    const c = spots[only];
    const hand = arg('hand');
    if (!c || (hand && !c.hands[hand])) {
      console.error(c ? `${hand} never gets to ${only} in the ${profile ? 'adjusted' : 'solved'} charts (hands are named like AKs, AKo, TT)` : `No spot ${only} in ${id}: run without --spot for the list${OPEN_AND_CALLER.test(only) ? '. An open and a caller is not solved in cash games' : ''}`);
      process.exitCode = 1;
      return;
    }
    const size = [c.bet > 1 ? `facing ${c.bet}bb` : null, c.to ? `a raise makes it ${c.to}bb` : null].filter(Boolean).join(', ');
    if (hand) console.log([size, `EVs in bb from the start of the hand, within ${c.margin ?? meta.margin ?? 0.05}bb is a tie`].filter(Boolean).join('; '));
    for (const [k, x] of Object.entries(c.hands)) if (!hand || k === hand) console.log(k.padEnd(4), c.acts.map((a, n) => `${a} ${(100 * x.f[n]).toFixed(0).padStart(3)}% ${x.ev ? x.ev[n].toFixed(2) : ''}`).join('   '));
    return;
  }
  console.log(meta);
  for (const [spot, c] of Object.entries(spots)) console.log(spot.padEnd(26), c.exact ? `to ${c.to ?? '-'}`.padEnd(9) : 'grouped  ', c.acts.map((a) => `${a} ${width(c.hands, c.acts, a).toFixed(1).padStart(5)}%`).join('  '));
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  const pick = arg('format', 'all');
  if (cmd === 'equity') buildEquity();
  else if (cmd === 'solve') {
    const ids = pick === 'all' ? Object.keys(FORMATS) : pick.split(',');
    const [tables, model] = [loadTables(), loadModel()];
    for (const id of ids) {
      if (!FORMATS[id]) throw new Error(`Unknown format "${id}": ${Object.keys(FORMATS).join(', ')}`);
      solveFormat(FORMATS[id], tables, model);
    }
  } else if (cmd === 'exploit') {
    ensureRanges();
    const [tables, model] = [loadTables(), loadModel()];
    for (const id of pick === 'all' ? Object.keys(FORMATS) : pick.split(',')) exploit(FORMATS[id], tables, model);
  } else if (cmd === 'show') show(pick);
  else console.log('usage: preflop.mjs equity | solve --format cash-100[,...|all] [--iters N] | exploit --format cash-100[,...|all] | show --format cash-100 [--profile casual] [--spot rfi.BTN [--hand AJo]]');
}
