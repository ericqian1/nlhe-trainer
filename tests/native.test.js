// The Rust backend (native/, js/native.js) must give bit-identical solutions
// to js/solver.js: same strategies, regrets, exploitability and bank exports.
// `npm test` builds the binary with cargo when it is missing; without cargo
// the suite is skipped locally and fails in CI.
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Solver, comboOf, cardToId, BET_SIZES, KIND } from '../js/solver.js';
import { nativeAvailable, buildNative, nativeSolve, nativeRun, nativeSolveFresh, strategyHash, rangesFromRecord } from '../js/native.js';
import { solveSpot } from '../js/bank.js';
import { SPOTS, parseClasses } from '../scripts/compare-texassolver.mjs';
import { spotFor } from '../scripts/build-bank.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!nativeAvailable() && !buildNative({ quiet: true })) {
  if (process.env.CI) throw new Error('native backend: cargo build failed');
  console.log('native: skipped (no cargo; install Rust and run npm run build:native)');
  process.exit(0);
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}\n`, e);
    process.exitCode = 1;
  }
}

const range = (hands, weight = 1) => {
  const w = new Float64Array(1326);
  for (const hnd of hands.split(' ')) w[comboOf(hnd.slice(0, 2), hnd.slice(2))] = weight;
  return w;
};
const board = (s) => s.split(' ').map(cardToId);

// The JavaScript loop that nativeSolve mirrors.
function jsSolve(s, target, maxIterations, checkEvery) {
  let ex = Infinity;
  while (s.iterations < maxIterations) {
    s.run(Math.min(checkEvery, maxIterations - s.iterations));
    ex = s.exploitability();
    if (ex <= target) break;
  }
  return ex;
}

// Every action node's strategy (and regret, where both kept one) bit for bit.
function assertIdentical(a, b, what) {
  assert.strictEqual(a.nodes.length, b.nodes.length, `${what}: tree size`);
  assert.strictEqual(a.iterations, b.iterations, `${what}: iterations`);
  for (let k = 0; k < a.nodes.length; k++) {
    const x = a.nodes[k];
    const y = b.nodes[k];
    if (x.kind !== KIND.ACT) continue;
    const sa = a.strategy(x);
    const sb = b.strategy(y);
    for (let i = 0; i < sa.length; i++) if (!Object.is(sa[i], sb[i])) assert.fail(`${what}: node ${k} strategy[${i}] ${sa[i]} vs ${sb[i]}`);
    if (x.sum && y.sum) assert.ok(Buffer.from(x.sum.buffer, x.sum.byteOffset, x.sum.byteLength).equals(Buffer.from(y.sum.buffer, y.sum.byteOffset, y.sum.byteLength)), `${what}: node ${k} sums`);
    if (x.regret && y.regret) assert.ok(Buffer.from(x.regret.buffer, x.regret.byteOffset, x.regret.byteLength).equals(Buffer.from(y.regret.buffer, y.regret.byteOffset, y.regret.byteLength)), `${what}: node ${k} regrets`);
  }
}

function both(cfg, { target = 0, maxIterations = 40, checkEvery = 20, threads } = {}, what = 'spot') {
  const a = new Solver(cfg);
  const ea = jsSolve(a, target, maxIterations, checkEvery);
  const b = new Solver({ ...cfg, allocate: false });
  const r = nativeSolve(b, { target, maxIterations, checkEvery, threads });
  assert.ok(Object.is(ea, r.exploitability), `${what}: exploitability ${ea} vs ${r.exploitability}`);
  assertIdentical(a, b, what);
  return { a, b, r };
}

const spotCfg = (spot, extra = {}) => ({
  board: board(spot.board), pot: spot.pot, stack: spot.stack, ranges: [parseClasses(spot.oop), parseClasses(spot.ip)],
  sizes: [[spot.size], [spot.size]], maxAggression: 2, algorithm: 'dcfr', sumStreets: 3, ...extra,
});

test('river and turn spots with locked sizes: identical to JS (DCFR, target stop)', () => {
  for (const spot of SPOTS) {
    both(spotCfg(spot, { locked: { player: 0, bets: BET_SIZES, raiseAllin: true } }), { target: 0.004, maxIterations: 60, checkEvery: 20 }, spot.board);
  }
});

test('thread count does not change the result', () => {
  const cfg = spotCfg(SPOTS[1]);
  const b1 = new Solver({ ...cfg, allocate: false });
  nativeSolve(b1, { maxIterations: 30, checkEvery: 10, threads: 1 });
  const b3 = new Solver({ ...cfg, allocate: false });
  nativeSolve(b3, { maxIterations: 30, checkEvery: 10, threads: 3 });
  assert.strictEqual(strategyHash(b1), strategyHash(b3));
});

test('CFR+, no isomorphism, river regrets kept below sumStreets', () => {
  both(spotCfg(SPOTS[1], { algorithm: undefined, sumStreets: 1, isomorphism: false }), { maxIterations: 30, checkEvery: 15 }, 'cfr+ turn');
});

test('node locks and equity leaves', () => {
  const oop = range('KhKc KhKd KdKc 3c4c 3d4d 3h4h 3c4d 3d4c 3h4c');
  const ip = range('QsQh QsQd QsQc QhQd QhQc QdQc');
  const strat = { [comboOf('3c', '4c')]: [0, 1], [comboOf('3d', '4d')]: [0, 1] };
  both({ board: board('Ks 2c 7d 9h 2s'), pot: 100, stack: 1000, ranges: [oop, ip], sizes: [[1], [1]], maxAggression: 1, algorithm: 'dcfr', nodeLocks: [{ path: [], strat }] }, { maxIterations: 60, checkEvery: 30 }, 'node lock');
  const r0 = range('QsQh QdQc 7c7h AhKh 5c4c JcTc');
  const r1 = range('KsKh AsKs 5d4d 9h8h 6c6h');
  both({ board: board('3d 6d Ad'), pot: 200, stack: 300, ranges: [r0, r1], sizes: [BET_SIZES, BET_SIZES], leaf: 'equity', algorithm: 'dcfr', sumStreets: 1 }, { maxIterations: 50, checkEvery: 25 }, 'equity leaf');
});

test('resume: JS then native then native equals JS throughout', () => {
  const cfg = spotCfg(SPOTS[1]);
  const a = new Solver(cfg);
  a.run(24);
  const b = new Solver(cfg);
  b.run(8);
  nativeRun(b, 8);
  nativeRun(b, 8);
  assertIdentical(a, b, 'resume');
  assert.ok(Object.is(a.exploitability(), b.exploitability()));
});

// A bank spot re-solved natively must reproduce its stored export exactly
// (strategies, per-hand EVs, exploitability). scripts/native-verify.mjs does
// this for the whole bank.
test('bank spot: native solve reproduces the stored file', () => {
  // A 4-bet pot at 100bb solves in a second; the file that took the most iterations checks the most.
  const { scenarios } = JSON.parse(fs.readFileSync(path.join(root, 'data', 'bank', 'index.json'), 'utf8'));
  const pick = scenarios.filter((e) => e.potType === '4BP' && e.stackBB === 100).reduce((a, b) => (b.iterations > a.iterations ? b : a));
  const file = path.join(root, 'data', 'bank', pick.file);
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { out } = solveSpot(spotFor(d.scenario), { target: d.meta.solver.target, maxIterations: d.meta.solver.maxIterations, backend: (cfg, o) => nativeSolveFresh(cfg, { ...o, threads: 2 }) });
  const strip = (o) => JSON.stringify({ ...o, ms: 0, stats: 0 });
  assert.strictEqual(strip(out), strip(d.flop));
});

// Solves recorded from the project's one-off hand studies (A2ss river jam,
// 76ss 4-bet-pot river lead, 77 SRP river bluff) with NLHE_RECORD: the
// strategy hash and exploitability the JavaScript solver produced, which both
// backends must reproduce.
test('recorded hand-study solves: both backends reproduce the recorded result', () => {
  const lines = fs.readFileSync(path.join(root, 'tests', 'fixtures', 'solves.jsonl'), 'utf8').trim().split('\n');
  for (const line of lines) {
    const rec = JSON.parse(line);
    const cfg = { ...rec.cfg, ranges: rangesFromRecord(rec.cfg) };
    const { a } = both(cfg, rec, rec.name);
    assert.strictEqual(a.iterations, rec.iterations, `${rec.name}: iterations`);
    assert.ok(Object.is(a.exploitability(), rec.exploitability), `${rec.name}: exploitability ${a.exploitability()} vs recorded ${rec.exploitability}`);
    assert.strictEqual(strategyHash(a), rec.strategy, `${rec.name}: strategy differs from the recording`);
  }
});

console.log(`native: ${passed} passed`);
