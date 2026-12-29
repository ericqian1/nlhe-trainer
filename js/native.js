// Node-only bridge to the Rust compute backend (native/, built with
// `npm run build:native`). The tree, queries and export stay in js/solver.js;
// the CFR iterations and exploitability checks run natively and the strategy
// sums (and regrets where no sum is kept) are loaded back into the Solver.
// The Rust code mirrors js/solver.js operation for operation, so a native
// solve gives bit-identical results (tests/native.test.js).
//
//   const s = new Solver({ ...cfg, allocate: false });  // skip the JS arrays
//   nativeSolve(s, { target: 0.005, maxIterations: 400, checkEvery: 25 });
//   s.strategy(node) ... exportSolution(s, ...)          // as before
//
// Not for the browser: it spawns a process. The app's in-browser solves keep
// using js/solver.js directly.

import fs from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import v8 from 'v8';
import vm from 'vm';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { KIND, Solver } from './solver.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NATIVE_DIR = path.join(root, 'native');
export const NATIVE_BIN = path.join(NATIVE_DIR, 'target', 'release', process.platform === 'win32' ? 'nlhe-solver.exe' : 'nlhe-solver');
const MAGIC = 'NLHS';
const VERSION = 1;

export const nativeAvailable = () => fs.existsSync(NATIVE_BIN);

// Build the binary (cargo, release profile). Returns true when it exists afterwards.
export function buildNative({ quiet = false } = {}) {
  const r = spawnSync('cargo', ['build', '--release', '--manifest-path', path.join(NATIVE_DIR, 'Cargo.toml')], { stdio: quiet ? 'ignore' : 'inherit' });
  return r.status === 0 && nativeAvailable();
}

// The backend to use for a script: SOLVER_BACKEND=js|rust, default rust when
// the binary is built.
export function useNative() {
  const want = process.env.SOLVER_BACKEND;
  if (want === 'js') return false;
  if (want === 'rust' && !nativeAvailable()) throw new Error(`SOLVER_BACKEND=rust but ${NATIVE_BIN} is missing: run npm run build:native`);
  return nativeAvailable();
}

// ---- serialisation ----------------------------------------------------------------

class Writer {
  constructor(fd) {
    this.fd = fd;
    this.buf = Buffer.alloc(1 << 20);
    this.pos = 0;
  }
  room(n) {
    if (this.pos + n > this.buf.length) this.flush();
  }
  flush() {
    if (this.pos) fs.writeSync(this.fd, this.buf, 0, this.pos);
    this.pos = 0;
  }
  u8(x) { this.room(1); this.buf.writeUInt8(x, this.pos); this.pos += 1; }
  u32(x) { this.room(4); this.buf.writeUInt32LE(x, this.pos); this.pos += 4; }
  f64(x) { this.room(8); this.buf.writeDoubleLE(x, this.pos); this.pos += 8; }
  // A typed array's raw bytes (little-endian platforms only).
  raw(typed) {
    const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    if (bytes.length > this.buf.length / 2) {
      this.flush();
      fs.writeSync(this.fd, bytes);
      return;
    }
    this.room(bytes.length);
    bytes.copy(this.buf, this.pos);
    this.pos += bytes.length;
  }
}

function writeInput(file, solver, plan) {
  if (os.endianness() !== 'LE') throw new Error('The native backend needs a little-endian machine');
  const fd = fs.openSync(file, 'w');
  try {
    const w = new Writer(fd);
    w.raw(Buffer.from(MAGIC));
    w.u32(VERSION);
    w.f64(solver.pot);
    w.u32(solver.n[0]);
    w.u32(solver.n[1]);
    for (let p = 0; p < 2; p++) w.raw(Float64Array.from(solver.weights[p]));
    for (let p = 0; p < 2; p++) w.raw(solver.cardsOf[p]);
    for (let p = 0; p < 2; p++) w.raw(solver.sameIdx[p]);
    for (let g = 0; g < 24; g++) {
      w.u8(solver.validPerm[g] ? 1 : 0);
      if (solver.validPerm[g]) for (let p = 0; p < 2; p++) w.raw(solver.permLocal[p][g]);
    }
    const riverIdx = new Map();
    for (const r of solver.rivers.values()) riverIdx.set(r, riverIdx.size);
    w.u32(solver.nodes.length);
    for (const node of solver.nodes) {
      w.u8(node.kind);
      if (node.kind === KIND.ACT) {
        const A = node.types.length;
        w.u8(node.player);
        w.u8(A);
        w.u8(node.s < solver.sumStreets ? 1 : 0);
        for (const c of node.children) w.u32(c.id);
        for (const x of node.locked) w.u8(x ? 1 : 0);
        for (const x of node.aggrMask) w.u8(x);
        w.u8(node.fixed ? 1 : 0);
        if (node.fixed) {
          w.raw(node.fixed);
          w.raw(node.fixedMask);
        }
      } else if (node.kind === KIND.FOLD) {
        w.u8(node.folder);
        w.f64(node.c[0]);
        w.f64(node.c[1]);
      } else if (node.kind === KIND.SHOW) {
        w.f64(node.c[0]);
        w.u32(riverIdx.get(node.river));
      } else if (node.kind === KIND.CHANCE) {
        w.u32(node.reps.length);
        w.f64(node.denom);
        node.reps.forEach((card, k) => {
          w.u8(card);
          w.u32(node.children[k].id);
          w.u8(node.orbits[k].length);
          for (const o of node.orbits[k]) {
            w.u8(o.card);
            w.u8(o.gInv);
          }
        });
      } else if (node.kind === KIND.EQUITY) {
        w.f64(node.c[0]);
      } else throw new Error(`Unknown node kind ${node.kind}`);
    }
    w.u32(riverIdx.size);
    for (const r of riverIdx.keys()) {
      w.raw(r.score[0]);
      w.raw(r.score[1]);
      w.u32(r.order[0].length);
      w.raw(r.order[0]);
      w.u32(r.order[1].length);
      w.raw(r.order[1]);
    }
    const E = solver.E || new Float32Array(0);
    w.u32(E.length);
    w.raw(E);
    // Plan. DCFR discounts come from JavaScript so both backends use the
    // same Math.pow results (js/solver.js#run).
    const dcfr = solver.cfg.algorithm === 'dcfr';
    w.u8(dcfr ? 1 : 0);
    w.u32(solver.iterations);
    w.u32(plan.maxIterations);
    w.u32(plan.checkEvery);
    w.f64(plan.target);
    w.u8(plan.keepRegrets ? 1 : 0);
    const T = plan.maxIterations + 1;
    const pos = new Float64Array(T);
    const avg = new Float64Array(T);
    for (let t = 1; t < T; t++) {
      const tp = t - 1;
      const pa = tp ** 1.5;
      pos[t] = tp ? pa / (pa + 1) : 0;
      // The calibration's schedule: weights cubed, and the average starts over
      // at powers of 4, so the poor early strategies drop out.
      if (plan.fast) avg[t] = tp && !Number.isInteger(Math.log2(tp) / 2) ? (tp / t) ** 3 : 0;
      else avg[t] = tp ? (tp / t) ** 2 : 0;
    }
    w.u32(T);
    w.raw(pos);
    w.f64(0.5);
    w.raw(avg);
    // Resume from the solver's current regrets and sums.
    const resume = solver.iterations > 0;
    w.u8(resume ? 1 : 0);
    if (resume) {
      for (const node of solver.nodes) if (node.kind === KIND.ACT) {
        if (!node.regret) throw new Error('Cannot resume: the regrets were not kept (pass keepRegrets: true)');
        w.raw(node.regret);
      }
      for (const node of solver.nodes) if (node.kind === KIND.ACT && node.s < solver.sumStreets) w.raw(node.sum);
    }
    w.flush();
  } finally {
    fs.closeSync(fd);
  }
}

// One Float32Array per size, read in a row from byte `at`; whole nodes share buffers:
// one buffer can't hold a big tree's output (Node reads 2 GiB at most at once).
const CHUNK = 2 ** 26; // floats
function readFloats(fd, at, sizes) {
  const out = [];
  for (let i = 0; i < sizes.length;) {
    let len = 0;
    let j = i;
    while (j < sizes.length && (j === i || len + sizes[j] <= CHUNK)) len += sizes[j++];
    const chunk = new Float32Array(len);
    const bytes = new Uint8Array(chunk.buffer);
    for (let got = 0; got < bytes.length;) {
      const n = fs.readSync(fd, bytes, got, bytes.length - got, at + got);
      if (!n) throw new Error('Native solver output is cut short');
      got += n;
    }
    at += bytes.length;
    for (let o = 0; i < j; o += sizes[i++]) out.push(chunk.subarray(o, o + sizes[i]));
  }
  return out;
}

function readOutput(file, solver, keepRegrets) {
  const fd = fs.openSync(file, 'r');
  try {
    let at = 0;
    const next = (n) => {
      const b = Buffer.alloc(n);
      if (fs.readSync(fd, b, 0, n, at) !== n) throw new Error('Native solver output is cut short');
      at += n;
      return b;
    };
    const u32 = () => next(4).readUInt32LE();
    const f64 = () => next(8).readDoubleLE();
    if (next(4).toString('latin1') !== MAGIC || u32() !== VERSION) throw new Error('Bad native solver output');
    const iterations = u32();
    const exploitability = f64();
    const ms = f64();
    const peakMB = f64();
    const threads = u32();
    const history = Array.from({ length: u32() }, () => ({ iterations: u32(), exploitability: f64(), ms: f64() }));
    const allRegrets = u32() === 1;
    const acts = solver.nodes.filter((node) => node.kind === KIND.ACT);
    const size = (node) => node.types.length * solver.n[node.player];
    const total = (nodes) => nodes.reduce((n, node) => n + size(node), 0);
    const withSum = acts.filter((node) => node.s < solver.sumStreets);
    const withRegret = allRegrets ? acts : acts.filter((node) => node.s >= solver.sumStreets);
    const mismatch = () => new Error('Native solver output does not match the tree');
    if (allRegrets !== !!keepRegrets || u32() !== total(withSum)) throw mismatch();
    const sumsAt = at;
    at += 4 * total(withSum);
    if (u32() !== total(withRegret)) throw mismatch();
    if (at + 4 * total(withRegret) !== fs.fstatSync(fd).size) throw mismatch();
    for (const node of acts) node.sum = node.regret = null;
    readFloats(fd, sumsAt, withSum.map(size)).forEach((x, k) => (withSum[k].sum = x));
    readFloats(fd, at, withRegret.map(size)).forEach((x, k) => (withRegret[k].regret = x));
    return { iterations, exploitability, ms, peakMB, threads, history };
  } finally {
    fs.closeSync(fd);
  }
}

// Free the JavaScript heap before a long native run (best effort).
let gcFn = null;
function collectGarbage() {
  try {
    if (!gcFn) {
      v8.setFlagsFromString('--expose-gc');
      gcFn = vm.runInNewContext('gc');
    }
    gcFn();
  } catch (e) { /* not available: the memory is freed later */ }
}

function spawnNative(inFile, outFile, { threads, label, values }) {
  const args = [inFile, outFile];
  if (threads) args.push('--threads', String(threads));
  if (label) args.push('--label', label);
  if (values) args.push('--values');
  const r = spawnSync(NATIVE_BIN, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) throw new Error(`Native solver failed (${r.signal || `exit ${r.status}`})`);
  fs.rmSync(inFile, { force: true });
}

function adopt(solver, res, keepRegrets) {
  solver.iterations = res.iterations;
  solver.ms = (solver.ms || 0) + res.ms;
  solver.native = { threads: res.threads, peakMB: res.peakMB };
  if (!keepRegrets) {
    solver.nativeFrozen = true;
    solver.run = () => { throw new Error('This solver was finished natively without keepRegrets; it cannot run further'); };
  }
}

// Run iterations natively. With checkEvery > 0 this is js/bank.js#solveSpot's
// loop: run checkEvery iterations, measure exploitability, stop at `target`
// or maxIterations. checkEvery 0 runs to maxIterations without checks.
// keepRegrets keeps every regret so the solve can be resumed (in JS or here);
// without it only the arrays the queries read come back (less memory) and
// further iterations throw. Progress lines go to stderr when `label` is set.
export function nativeSolve(solver, { target = 0, maxIterations = 400, checkEvery = 25, threads, label, keepRegrets = false, onProgress } = {}) {
  if (!nativeAvailable()) throw new Error(`Native solver missing: run npm run build:native (${NATIVE_BIN})`);
  if (solver.nativeFrozen) throw new Error('This solver was finished natively without keepRegrets; it cannot run further');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlhe-solver-'));
  const inFile = path.join(dir, 'in.bin');
  const outFile = path.join(dir, 'out.bin');
  try {
    writeInput(inFile, solver, { target, maxIterations, checkEvery, keepRegrets });
    // The JS arrays (if allocated) are replaced by the result: free them first.
    for (const node of solver.nodes) if (node.kind === KIND.ACT) node.regret = node.sum = null;
    collectGarbage();
    spawnNative(inFile, outFile, { threads, label });
    const res = readOutput(outFile, solver, keepRegrets);
    adopt(solver, res, keepRegrets);
    if (onProgress) for (const h of res.history) onProgress(h);
    return res;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Lowest-memory solve for big trees. A short-lived Node child builds the tree
// from `cfg` and writes the backend's input, then exits; the backend runs with
// no JavaScript tree in memory anywhere; then this process builds the tree
// once (no regret arrays) and loads the result. Peak memory is the larger of
// the native solve and the JavaScript tree plus strategy sums, never both.
// cfg: a Solver config (ranges as Float64Array or arrays). Returns { solver, stats, ...result }.
export function nativeSolveFresh(cfg, { target = 0, maxIterations = 400, checkEvery = 25, threads, label, onBuilt, onProgress } = {}) {
  if (!nativeAvailable()) throw new Error(`Native solver missing: run npm run build:native (${NATIVE_BIN})`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlhe-solver-'));
  const cfgFile = path.join(dir, 'cfg.json');
  const inFile = path.join(dir, 'in.bin');
  const outFile = path.join(dir, 'out.bin');
  try {
    const plan = { target, maxIterations, checkEvery, keepRegrets: false };
    fs.writeFileSync(cfgFile, JSON.stringify({ cfg: plainConfig(cfg), plan }));
    const prep = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'prepare', cfgFile, inFile], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
    if (prep.status !== 0) throw new Error(`Preparing the native solve failed (${prep.signal || `exit ${prep.status}`})`);
    const { stats, shape } = JSON.parse(prep.stdout);
    if (onBuilt) onBuilt(stats);
    const nodeMBDuring = process.memoryUsage().rss / 1e6; // this process while the backend runs
    spawnNative(inFile, outFile, { threads, label });
    const solver = new Solver({ ...cfg, allocate: false });
    if (solver.nodes.length !== shape) throw new Error('The tree built here differs from the one solved');
    const res = readOutput(outFile, solver, false);
    adopt(solver, res, false);
    if (onProgress) for (const h of res.history) onProgress({ ...h, stats });
    return { solver, stats, nodeMBDuring, ...res };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Solve `cfg` and return only what each hand is worth from the root, without
// bringing the strategies back: for calibration runs on wide ranges, whose
// strategies are gigabytes. Returns { hands: [combo ids] x2, weights x2, values
// x2 (js/solver.js#evaluate from the root, mode 'avg'), matched x2 (the same
// for the chips each player had matched at the end), iterations, exploitability, ms, peakMB }.
// fast: a discount schedule that converges in fewer iterations (not js/solver.js's).
export function nativeValues(cfg, { target = 0, maxIterations = 400, checkEvery = 25, threads, label, fast = false } = {}) {
  if (!nativeAvailable()) throw new Error(`Native solver missing: run npm run build:native (${NATIVE_BIN})`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlhe-solver-'));
  const [cfgFile, inFile, outFile] = ['cfg.json', 'in.bin', 'out.bin'].map((f) => path.join(dir, f));
  try {
    fs.writeFileSync(cfgFile, JSON.stringify({ cfg: plainConfig(cfg), plan: { target, maxIterations, checkEvery, keepRegrets: false, fast }, hands: true }));
    const prep = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'prepare', cfgFile, inFile], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 1e8 });
    if (prep.status !== 0) throw new Error(`Preparing the native solve failed (${prep.signal || `exit ${prep.status}`})`);
    const { hands, weights } = JSON.parse(prep.stdout);
    spawnNative(inFile, outFile, { threads, label, values: true });
    const b = fs.readFileSync(outFile);
    const f = new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    let at = 4;
    const take = () => hands.map((h) => f.subarray(at, (at += h.length)));
    const [values, matched] = [take(), take()];
    if (at !== f.length) throw new Error('Native solver output does not match the hands');
    return { hands, weights, values, matched, iterations: f[0], exploitability: f[1], ms: f[2], peakMB: f[3] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A Solver config as JSON-safe data (ranges sparse: { combo: weight }; doubles round-trip exactly).
function plainConfig(c) {
  const sparse = (r) => Object.fromEntries([...r].map((w, k) => [k, w]).filter(([, w]) => w > 0));
  const out = { ...c, ranges: c.ranges.map(sparse) };
  delete out.allocate;
  return out;
}

// Plain iterations, like solver.run(n) (keeps regrets so it can be called again).
export function nativeRun(solver, iterations, opts = {}) {
  return nativeSolve(solver, { ...opts, maxIterations: solver.iterations + iterations, checkEvery: 0, keepRegrets: true });
}

// Drop-in for the scripts' "run 25, check, stop at target" loop: the Rust
// backend when built (SOLVER_BACKEND=js forces JavaScript), same result either
// way. Returns the last exploitability (fraction of the pot).
export function solveTo(solver, target, maxIterations, { checkEvery = 25, threads, label } = {}) {
  const cfg = process.env.NLHE_RECORD ? recordable(solver) : null;
  let ex = Infinity;
  if (useNative() && !solver.nativeFrozen) {
    ex = nativeSolve(solver, { target, maxIterations, checkEvery, threads, label }).exploitability;
  } else {
    while (solver.iterations < maxIterations) {
      solver.run(Math.min(checkEvery, maxIterations - solver.iterations));
      ex = solver.exploitability();
      if (ex <= target) break;
    }
  }
  if (cfg) {
    // NLHE_RECORD=file.jsonl appends each solve as a regression fixture
    // (tests/fixtures/solves.jsonl is made this way; tests/native.test.js replays it).
    const rec = { name: label || process.env.NLHE_RECORD_NAME || null, cfg, target, maxIterations, checkEvery, iterations: solver.iterations, exploitability: ex, strategy: strategyHash(solver) };
    fs.appendFileSync(process.env.NLHE_RECORD, `${JSON.stringify(rec)}\n`);
  }
  return ex;
}

// A solver's config as plain JSON, for fixtures.
function recordable(solver) {
  return { ...plainConfig(solver.cfg), board: solver.board.slice() };
}

export function rangesFromRecord(cfg) {
  return cfg.ranges.map((sp) => {
    const r = new Float64Array(1326);
    for (const [k, w] of Object.entries(sp)) r[k] = w;
    return r;
  });
}

// SHA-256 of every action node's final strategy (Float64, node order): equal
// hashes mean bit-identical solutions.
export function strategyHash(solver) {
  const h = crypto.createHash('sha256');
  for (const node of solver.nodes) {
    if (node.kind !== KIND.ACT) continue;
    const st = solver.strategy(node);
    h.update(Buffer.from(st.buffer, st.byteOffset, st.byteLength));
  }
  return h.digest('hex');
}

// Child-process entry for nativeSolveFresh: node js/native.js prepare <cfg.json> <in.bin>
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === 'prepare') {
  const { cfg, plan, hands } = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const solver = new Solver({ ...cfg, ranges: rangesFromRecord(cfg), allocate: false });
  writeInput(process.argv[4], solver, plan);
  process.stdout.write(JSON.stringify({ stats: solver.stats(), shape: solver.nodes.length, ...(hands ? { hands: solver.hands.map((h) => [...h]), weights: solver.weights.map((w) => [...w]) } : {}) }));
}
