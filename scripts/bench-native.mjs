#!/usr/bin/env node
// Benchmark and drift-check the Rust backend (js/native.js) against the
// JavaScript solver on a bank spot: same tree, same iterations.
//
//   node scripts/bench-native.mjs data/bank/<id>.json [--iterations 25] [--threads 1,4]
//
// Each backend runs in its own process (clean peak memory). Prints seconds per
// iteration (wall clock: tree build, iterations, one exploitability check; for
// Rust also serialising and loading), peak RSS (Node, and the Rust process), the exploitability and a
// SHA-256 of every strategy sum: equal hashes mean bit-identical solutions.
// `--backend js|rust [--threads N]` runs one backend in this process (JSON out).

import fs from 'fs';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { Solver, BET_SIZES, KIND, cardToId } from '../js/solver.js';
import { nativeSolveFresh, nativeAvailable } from '../js/native.js';
import { spotFor } from './build-bank.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const file = args.find((a) => a.endsWith('.json'));
if (!file) {
  console.error('usage: node scripts/bench-native.mjs data/bank/<id>.json [--iterations 25] [--threads 1,4]');
  process.exit(2);
}
const iterations = Number(opt('iterations', 25));

function hashSums(solver) {
  const h = crypto.createHash('sha256');
  for (const node of solver.nodes) if (node.kind === KIND.ACT && node.sum) h.update(Buffer.from(node.sum.buffer, node.sum.byteOffset, node.sum.byteLength));
  return h.digest('hex').slice(0, 16);
}

function runOne(backend, threads) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const spot = spotFor(d.scenario);
  const sizes = d.flop.sizes;
  const cfg = {
    board: spot.board.map(cardToId), pot: spot.pot, stack: spot.stack, ranges: spot.ranges,
    sizes: [[sizes[0]], [sizes[1]]],
    firstStreetSizes: spot.flopSizes ? [[spot.flopSizes[0]], [spot.flopSizes[1]]] : undefined,
    locked: { player: spot.heroP, bets: BET_SIZES, raiseAllin: true },
    algorithm: 'dcfr', sumStreets: 3,
  };
  let solver;
  let exploitability;
  let nativePeakMB = 0;
  let nodeMBDuring = 0;
  const t1 = Date.now();
  if (backend === 'js') {
    solver = new Solver(cfg);
    solver.run(iterations);
    exploitability = solver.exploitability();
  } else {
    // As in bank builds: a child process builds the tree for Rust; this one builds it after.
    const r = nativeSolveFresh(cfg, { maxIterations: iterations, checkEvery: iterations, target: 0, threads });
    ({ solver, exploitability } = r);
    nativePeakMB = r.peakMB;
    nodeMBDuring = r.nodeMBDuring;
  }
  const ms = Date.now() - t1;
  return {
    backend, threads: threads || null, nodes: solver.stats().nodes, hands: solver.n.join('x'), ms,
    sPerIteration: +(ms / 1000 / iterations).toFixed(3), exploitability, hash: hashSums(solver),
    nodePeakMB: Math.round(process.resourceUsage().maxRSS / 1024), nativePeakMB: Math.round(nativePeakMB), nodeMBDuring: Math.round(nodeMBDuring),
  };
}

if (opt('backend')) {
  console.log(JSON.stringify(runOne(opt('backend'), Number(opt('threads', 0)) || undefined)));
} else {
  if (!nativeAvailable()) throw new Error('Build the backend first: npm run build:native');
  const self = fileURLToPath(import.meta.url);
  const run = (extra) => JSON.parse(execFileSync(process.execPath, ['--max-old-space-size=8192', self, file, '--iterations', String(iterations), ...extra], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
  const rows = [run(['--backend', 'js'])];
  for (const t of String(opt('threads', '1,4')).split(',')) rows.push(run(['--backend', 'rust', '--threads', t]));
  const js = rows[0];
  console.log(`${file}: ${js.nodes} nodes, ${js.hands} hands, ${iterations} iterations`);
  for (const r of rows) {
    const label = r.backend === 'js' ? 'js        ' : `rust x${r.threads}`.padEnd(10);
    const mem = r.backend === 'js' ? `${r.nodePeakMB} MB` : `${r.nativePeakMB} MB rust (node ${r.nodeMBDuring} MB meanwhile), then node ${r.nodePeakMB} MB`;
    console.log(`  ${label} ${r.sPerIteration.toFixed(3)} s/it (${(js.ms / r.ms).toFixed(2)}x)  peak ${mem}  expl ${(r.exploitability * 100).toFixed(4)}%  sums ${r.hash}${r.hash === js.hash ? ' (identical)' : ' (DIFFERENT)'}`);
  }
}
