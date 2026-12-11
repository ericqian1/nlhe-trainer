// Preflop solver: tree shape, sizing, payoffs and a small convergence check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildTree, PreflopSolver, POSITIONS, COMPAT, CLASSES, spotsFor, chartCells, realization } from '../js/preflop.js';

const idx = (k) => CLASSES.indexOf(k);
let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
};

test('card removal counts', () => {
  // A combo of AA leaves 1 AA combo and 2 AKs combos; 72o is untouched.
  assert.equal(COMPAT[idx('AA') * 169 + idx('AA')], 1);
  assert.equal(COMPAT[idx('AA') * 169 + idx('72o')], 12);
  assert.equal(COMPAT[idx('AA') * 169 + idx('AKs')], 2);
  assert.equal(COMPAT[idx('AKs') * 169 + idx('AKo')], 6);
});

const tree100 = buildTree(100);
const tree200 = buildTree(200);
const child = (node, a) => node.children[node.actions.indexOf(a)];
const FOLD = 0, CALL = 1, RAISE = 2;
// Fold to `pos`, returning its node.
const foldTo = (tree, pos) => {
  let n = tree.root;
  while (POSITIONS[n.player] !== pos) n = child(n, FOLD);
  return n;
};
const terminalOf = (n) => {
  while (!n.terminal) n = n.children[0];
  return n;
};

test('sizes follow js/sizing.js', () => {
  const co = foldTo(tree100, 'CO');
  assert.deepEqual(co.actions, [FOLD, RAISE]);
  let n = child(co, RAISE); // CO opens 5bb
  while (POSITIONS[n.player] !== 'BB') n = child(n, FOLD);
  assert.equal(n.toCall, 4); // BB has 1 in
  n = child(n, RAISE); // BB 3-bets to 4 x 5 = 20
  assert.equal(POSITIONS[n.player], 'CO');
  assert.equal(n.toCall, 15);
  n = child(n, RAISE); // CO 4-bets to 2.5 x 20 = 50
  assert.equal(n.toCall, 30);
  assert.ok(!n.allin);
  n = child(n, RAISE); // BB 5-bets all-in
  assert.ok(n.allin);
  assert.deepEqual(n.actions, [FOLD, CALL]);
  assert.equal(n.toCall, 50);
});

test('SB limp, BB iso to 6bb, SB 3-bet to 24bb', () => {
  const sb = foldTo(tree100, 'SB');
  assert.deepEqual(sb.actions, [FOLD, CALL, RAISE]);
  const bb = child(sb, CALL);
  assert.deepEqual(bb.actions, [CALL, RAISE]);
  assert.equal(terminalOf(child(bb, CALL)).pot, 2);
  const sb2 = child(bb, RAISE);
  assert.equal(sb2.toCall, 5);
  assert.deepEqual(spotsFor(sb2).map((s) => s.id), ['vsLimpRaise.SB.BB']);
  assert.equal(child(sb2, RAISE).toCall, 18); // 24 - 6
});

test('pots are capped: 3 players in a single-raised pot, 2 in a 3-bet pot', () => {
  let n = child(tree100.root, RAISE); // UTG opens
  n = child(n, CALL); // UTG+1 calls
  n = child(n, CALL); // UTG+2 calls
  assert.ok(!n.actions.includes(CALL), 'a fourth player cannot call');
  assert.deepEqual(spotsFor(n).map((s) => s.id), ['vsOpen.IP_early']);
});

test('cold players fold to a 4-bet', () => {
  let n = child(tree100.root, RAISE); // UTG opens
  n = child(n, RAISE); // UTG+1 3-bets
  while (POSITIONS[n.player] !== 'UTG') n = n.actions.includes(FOLD) ? child(n, FOLD) : n.children[0];
  n = child(n, RAISE); // UTG 4-bets: everyone else is out, UTG+1 to act
  assert.equal(POSITIONS[n.player], 'UTG+1');
  assert.equal(terminalOf(child(n, FOLD)).active, 1); // UTG alone
});

test('200bb: the 5-bet is a 200bb shove', () => {
  let n = foldTo(tree200, 'BTN');
  n = child(n, RAISE);
  n = child(n, RAISE); // SB 3-bets to 20
  n = child(n, FOLD); // BB folds
  n = child(n, RAISE); // BTN 4-bets to 50
  n = child(n, RAISE); // SB shoves
  assert.equal(n.toCall, 150);
});

test('realization shrinks with SPR and vanishes all-in', () => {
  assert.deepEqual(realization(0), { lambda: 0, mu: 0, kappa: [0, 0, 0, 0] });
  assert.ok(realization(2).lambda < realization(10).lambda);
});

// Convergence and chart output on the real equity table (heads-up pots only
// would be faster, but the full tree is still a few seconds per iteration).
const eqFile = new URL('../data/preflop/equity.json', import.meta.url);
test('zero-sum heads-up showdowns', () => {
  const eq = Float64Array.from(JSON.parse(fs.readFileSync(eqFile, 'utf8')).equity);
  const s = new PreflopSolver({ stack: 100, eq });
  // BTN opens, SB folds, BB calls: a heads-up showdown terminal.
  let ts = child(foldTo({ root: s.root }, 'BTN'), RAISE);
  while (POSITIONS[ts.player] !== 'BB') ts = child(ts, FOLD);
  ts = child(ts, CALL);
  assert.ok(ts.terminal);
  const reach = Array.from({ length: 9 }, () => new Float64Array(169).fill(1));
  const mean = (v) => v.reduce((x, y, h) => x + y * [6, 4, 12][CLASSES[h].length === 2 ? 0 : CLASSES[h][2] === 's' ? 1 : 2], 0) / 1326;
  const btn = mean(s.terminal(ts, 6, reach));
  const bb = mean(s.terminal(ts, 8, reach));
  const folded = [0, 1, 2, 3, 4, 5, 7].reduce((x, p) => x + mean(s.terminal(ts, p, reach)), 0);
  assert.ok(Math.abs(btn + bb + folded) < 1e-4, `sum ${btn + bb + folded}`);
  assert.ok(btn > bb + 0.5, 'in position realizes more of the pot');
});

test('chart cells round and never exceed 1', () => {
  const cells = chartCells({ AA: { raise: 0.996, call: 0.004 }, A5s: { raise: 0.554, call: 0.448 }, '72o': { raise: 0.004, call: 0 } });
  assert.equal(cells.raise, 'AA A5s:0.55');
  assert.equal(cells.call, 'A5s:0.45');
});

console.log(`preflop: ${passed} tests passed`);

