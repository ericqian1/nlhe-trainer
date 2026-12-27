// Node-only bridge to native/src/bin/preflop.rs, the fast backend of the preflop
// solver. JavaScript builds the tree, the payoffs and the postflop model
// (js/preflop.js) and writes them out; Rust runs the iterations and returns every
// node's average strategy and action values. tests/preflop.test.js checks that
// both solvers agree.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NATIVE_DIR } from './native.js';
import { PreflopSolver, payoffs, WEIGHTS, N_CLASSES } from './preflop.js';

const N = N_CLASSES;
export const PREFLOP_BIN = path.join(NATIVE_DIR, 'target', 'release', process.platform === 'win32' ? 'nlhe-preflop.exe' : 'nlhe-preflop');
export const preflopNativeAvailable = () => fs.existsSync(PREFLOP_BIN);

export function runPreflopBin(args, { quiet = false } = {}) {
  if (!preflopNativeAvailable()) throw new Error(`Preflop backend missing: run npm run build:native (${PREFLOP_BIN})`);
  const r = spawnSync(PREFLOP_BIN, args.map(String), { stdio: ['ignore', 'inherit', quiet ? 'ignore' : 'inherit'] });
  if (r.status !== 0) throw new Error(`nlhe-preflop ${args[0]} failed (${r.signal || `exit ${r.status}`})`);
}

export function readF64(file) {
  const b = fs.readFileSync(file);
  return new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}

const popcount = (m) => {
  let n = 0;
  for (; m; m &= m - 1) n++;
  return n;
};

// A preflop solution: what extractCharts and rangesAlong need, from the backend.
export class PreflopSolution extends PreflopSolver {
  constructor(cfg) {
    super({ ...cfg, allocate: false });
  }

  // target: stop once no seat gains more than this many bb from a best response.
  solve({ iterations = 1000, every = 100, target = 0, threads, quiet = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlhe-preflop-'));
    try {
      const [input, output] = ['in.bin', 'out.bin'].map((f) => path.join(dir, f));
      fs.writeFileSync(input, this.serialize({ iterations, every, target }));
      runPreflopBin(['solve', input, output, ...(threads ? ['--threads', threads] : [])], { quiet });
      this.load(output);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return this;
  }

  serialize({ iterations, every, target }) {
    const { nodes, tables } = this;
    const terms = [];
    for (const node of nodes) for (const c of node.children) if (c.terminal) terms[c.id] = c;
    const parts = [];
    const ids = new Map();
    const partOf = (t, p, o) => {
      const part = this.pairParts(t, p, o);
      if (!ids.has(part)) {
        ids.set(part, parts.length);
        parts.push(part);
      }
      return ids.get(part);
    };
    const rows = terms.map((t) => {
      const active = [...Array(9).keys()].filter((p) => t.active >> p & 1);
      const pairs = active.length < 2 ? [] : active.flatMap((p) => active.filter((o) => o !== p).map((o) => partOf(t, p, o)));
      while (pairs.length < 12) pairs.push(0);
      return { t, pairs, pay: payoffs(this.game, t, this.model) };
    });
    const size = 24 + 8 * N * (1 + 2 * N) + 2 * 8 * (2 + N) + 4 + parts.length * 8 * (1 + 2 * N) + 4 + nodes.length * 24 + 4 + rows.length * (4 + 27 * 8 + 48);
    const buf = Buffer.alloc(size);
    let at = 0;
    const u32 = (x) => { at = buf.writeUInt32LE(x >>> 0, at); };
    const f64 = (x) => { at = buf.writeDoubleLE(x, at); };
    u32(0x50484c4e);
    u32(1);
    u32(iterations);
    u32(every);
    f64(target);
    WEIGHTS.forEach(f64);
    for (const M of [this.CE, this.CT]) for (let j = 0; j < N; j++) for (let h = 0; h < N; h++) f64(M[h * N + j]);
    for (const n of [3, 4]) {
      const mw = tables.multiway[n];
      f64(mw.prod);
      f64(mw.sum);
      mw.own.forEach(f64);
    }
    u32(parts.length);
    for (const { ce, own, opp } of parts) {
      f64(ce);
      own.forEach(f64);
      opp.forEach(f64);
    }
    u32(nodes.length);
    for (const node of nodes) {
      u32(node.player);
      u32(node.actions.length);
      for (let a = 0; a < 4; a++) {
        const c = node.children[a];
        u32(!c ? 0 : c.terminal ? ~c.id : c.id);
      }
    }
    u32(rows.length);
    for (const { t, pairs, pay } of rows) {
      if (popcount(t.active) > 4) throw new Error('More than 4 players at a showdown');
      u32(t.active);
      for (const v of [pay.lose, pay.gain, pay.tie]) v.forEach(f64);
      pairs.forEach(u32);
    }
    if (at !== size) throw new Error(`Serialised ${at} of ${size} bytes`);
    return buf;
  }

  load(file) {
    const b = fs.readFileSync(file);
    this.iterations = b.readDoubleLE(0);
    this.gains = Array.from({ length: 9 }, (_, p) => ({ value: b.readDoubleLE(8 + 16 * p), gain: b.readDoubleLE(16 + 16 * p) }));
    const f = new Float32Array(b.buffer.slice(b.byteOffset + 152, b.byteOffset + b.length));
    let at = 0;
    this.values = new Map();
    for (const node of this.nodes) {
      const A = node.actions.length;
      node.sum = f.subarray(at, at + A * N); // already the average strategy
      this.values.set(node, node.actions.map((_, a) => f.subarray(at + (A + a) * N, at + (A + a + 1) * N)));
      at += 2 * A * N;
    }
    if (at !== f.length) throw new Error('The backend wrote a different tree');
  }

  average(node) {
    return node.sum;
  }

  actionValues() {
    return this.values;
  }
}
