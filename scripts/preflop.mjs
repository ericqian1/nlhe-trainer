#!/usr/bin/env node
// Preflop solver CLI.
//   node scripts/preflop.mjs equity [--trials N]      build data/preflop/equity.json (seeded)
//   node scripts/preflop.mjs solve --stack 100 [--iters N] [--out file]
//       writes data/preflop/pro-<stack>.csv (charts), ev-<stack>.json (EV per action)
//       and lines-<stack>.json (ranges entering the calibration flops); --iters
//       defaults to DEFAULT_ITERS (400 at 100bb, 1000 at 200bb).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { equityTable, PreflopSolver, N_CLASSES, CLASSES, extractCharts, chartCells, INDIFFERENT_BB, REALIZATION, CALIBRATION_LINES, rangesAlong } from '../js/preflop.js';
import { comboCount } from '../js/cards.js';
import { mulberry32 } from '../js/scenario.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'data', 'preflop');
const EQUITY_FILE = path.join(dir, 'equity.json');
export const MODEL_FILE = path.join(dir, 'realization.json');
// The fitted realization model if there is one, else the default guess.
export const DEFAULT_ITERS = { 100: 400, 200: 1000 };
export const loadModel = () => (fs.existsSync(MODEL_FILE) ? JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8')).model : REALIZATION);
export const EQUITY_SEED = 20261210;

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};

// Each worker builds the table for its own seed; rows are averaged so the
// result depends only on the seed and the worker count, both stored.
if (!isMainThread) {
  const eq = equityTable(mulberry32(workerData.seed), workerData.trials);
  parentPort.postMessage(eq);
} else {
  const cmd = process.argv[2];
  if (cmd === 'equity') {
    const trials = +arg('trials', 20000);
    const workers = +arg('workers', Math.min(16, os.cpus().length));
    const per = Math.ceil(trials / workers);
    const t = Date.now();
    const parts = await Promise.all(Array.from({ length: workers }, (_, w) => new Promise((res, rej) => {
      const wk = new Worker(fileURLToPath(import.meta.url), { workerData: { seed: EQUITY_SEED + w, trials: per } });
      wk.on('message', res);
      wk.on('error', rej);
    })));
    const eq = new Float64Array(N_CLASSES * N_CLASSES);
    for (const p of parts) for (let k = 0; k < eq.length; k++) eq[k] += p[k] / parts.length;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(EQUITY_FILE, JSON.stringify({
      seed: EQUITY_SEED, workers, trialsPerPair: per * workers, classes: CLASSES,
      equity: Array.from(eq, (x) => Math.round(x * 1e4) / 1e4),
    }) + '\n');
    console.log(`wrote ${path.relative(root, EQUITY_FILE)} in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  } else if (cmd === 'solve') {
    const stack = +arg('stack', 100);
    // 200bb converges more slowly (400 iterations left UTG 18 bb/100 exploitable).
    const iters = +arg('iters', DEFAULT_ITERS[stack] || 400);
    const eq = Float64Array.from(JSON.parse(fs.readFileSync(EQUITY_FILE, 'utf8')).equity);
    const t = Date.now();
    const model = loadModel();
    const s = new PreflopSolver({ stack, eq, model });
    console.log(`${stack}bb: ${s.nodes.length} decision nodes; realization model: ${model.source}`);
    const every = +arg('report', 50);
    s.run(iters, (i) => {
      if (i % 10 === 0) console.log(`  it ${i} (${((Date.now() - t) / 1000).toFixed(0)} s)`);
      if (i % every === 0) {
        const ex = s.exploitability();
        console.log('  ' + ex.map((e) => `${e.pos} ${(e.value * 100).toFixed(1)}/${(e.gain * 100).toFixed(2)}`).join('  ') + '  (value/BR gain, bb/100)');
      }
    });
    const ex = s.exploitability();
    const charts = extractCharts(s);
    const rows = Object.entries(charts).sort(([a], [b]) => a.localeCompare(b));
    const share = (hands, col) => Object.entries(hands).reduce((x, [k, f]) => x + f[col] * comboCount(k), 0) / 13.26;
    const mixedShare = (hands) => Object.entries(hands).reduce((x, [k, f]) => x + (f.mixed ? comboCount(k) : 0), 0) / 13.26;
    for (const [id, c] of rows) console.log(`  ${id.padEnd(22)} raise ${share(c.hands, 'raise').toFixed(1).padStart(5)}%  call ${share(c.hands, 'call').toFixed(1).padStart(5)}%  indifferent ${mixedShare(c.hands).toFixed(1).padStart(5)}%`);
    const out = arg('out', path.join(dir, `pro-${stack}.csv`));
    const lines = [
      `# Solved Pro charts, ${stack}bb, by scripts/preflop.mjs (js/preflop.js). Generated: do not hand-edit.`,
      `# Realization model: ${model.source}`,
      `# ${s.iterations} iterations; best-response gain per seat (bb/100): ${ex.map((e) => `${e.pos} ${(e.gain * 100).toFixed(2)}`).join(', ')}`,
      `# Hands within ${INDIFFERENT_BB} bb between their best actions keep the solver's mix; the rest play their best action. EVs per action: ev-${stack}.json.`,
      'profile,spot,raise,call,raise_or_call,raise_or_fold,call_or_fold',
      ...rows.map(([id, c]) => { const { raise, call } = chartCells(c.hands); return `pro,${id},${raise},${call},,,`; }),
    ];
    fs.writeFileSync(out, lines.join('\n') + '\n');
    console.log(`wrote ${path.relative(root, out)}`);
    // EV of each action per spot and hand (bb per hand dealt, from the start of
    // the hand), for grading by EV loss and for judging calibration rounds.
    const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);
    const evs = Object.fromEntries(rows.map(([id, c]) => [id, Object.fromEntries(Object.entries(c.hands).map(([k, f]) => [k, ['fold', 'call', 'raise'].map((a) => r2(f.ev[a]))]))]));
    const evFile = out.replace(/pro-(\d+)\.csv$/, 'ev-$1.json');
    if (evFile !== out) {
      fs.writeFileSync(evFile, JSON.stringify({ format: 1, stack, model: model.source, iterations: s.iterations, indifferentBb: INDIFFERENT_BB, actions: ['fold', 'call', 'raise'], spots: evs }) + '\n');
      console.log(`wrote ${path.relative(root, evFile)}`);
    }
    // Ranges entering the flop along the calibration lines (scripts/calibrate.mjs).
    const flopLines = Object.fromEntries(Object.entries(CALIBRATION_LINES).map(([name, steps]) => [name, rangesAlong(s, steps)]));
    const linesFile = path.join(dir, `lines-${stack}.json`);
    fs.writeFileSync(linesFile, JSON.stringify({ stack, model: model.source, iterations: s.iterations, lines: flopLines }) + '\n');
    console.log(`wrote ${path.relative(root, linesFile)}`);
  } else {
    console.log('usage: preflop.mjs equity [--trials N] | solve --stack 100 [--iters N]');
  }
}
