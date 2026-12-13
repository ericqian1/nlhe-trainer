// Preflop solver: tree shape, sizing, payoffs and a small convergence check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dealFlops, targets, exploreCaller } from '../scripts/calibrate.mjs';
import { mulberry32 } from '../js/scenario.js';
import { comboCount } from '../js/cards.js';
import { buildTree, PreflopSolver, POSITIONS, COMPAT, CLASSES, spotsFor, chartCells, realization, TERMS, termValues, handStrength, extractCharts, purify, INDIFFERENT_BB } from '../js/preflop.js';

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

test('single-raised pots are capped at 3 players', () => {
  let n = child(tree100.root, RAISE); // UTG opens
  n = child(n, CALL); // UTG+1 calls
  n = child(n, CALL); // UTG+2 calls
  assert.ok(!n.actions.includes(CALL), 'a fourth player cannot call');
  assert.deepEqual(spotsFor(n).map((s) => s.id), ['vsOpen.IP_early']);
});

test('a player with money in can always call', () => {
  for (const tree of [tree100, tree200]) {
    for (const n of tree.nodes) {
      if (n.vol && n.toCall > 0) assert.ok(n.actions.includes(CALL), JSON.stringify(n.hist));
    }
  }
  // CO opens, BTN calls, SB squeezes, CO calls: the BTN still has a call.
  let n = child(child(child(foldTo(tree100, 'CO'), RAISE), CALL), RAISE);
  n = child(child(n, FOLD), CALL);
  assert.equal(POSITIONS[n.player], 'BTN');
  assert.deepEqual(n.actions, [FOLD, CALL, RAISE]);
  assert.equal(terminalOf(child(n, CALL)).active.toString(2).replace(/0/g, '').length, 3);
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

test('realization grows with SPR and vanishes all-in', () => {
  assert.ok(realization(0).every((c) => c === 0));
  assert.ok(realization(2)[0] < realization(10)[0]);
  // A fitted model lists its terms by name; a term it lacks counts as 0.
  const c = realization(5, { terms: ['pair'], bases: [1], coef: [[0.6]] });
  assert.deepEqual(c, TERMS.map((t) => (t === 'pair' ? 0.5 : 0)));
});

test('realization terms flip sign from the other side (zero-sum)', () => {
  const eq = new Float64Array(CLASSES.length ** 2).fill(0.5);
  const hs = handStrength(eq);
  const [i, j] = [CLASSES.indexOf('KK'), CLASSES.indexOf('76s')];
  const a = termValues(0.8, i, j, 1, 1, hs);
  const b = termValues(0.2, j, i, -1, -1, hs);
  a.forEach((x, k) => assert.ok(Math.abs(x + b[k]) < 1e-12, TERMS[k]));
});

// Convergence and chart output on the real equity table (heads-up pots only
// would be faster, but the full tree is still a few seconds per iteration).
const eqFile = new URL('../data/preflop/equity.json', import.meta.url);
const eq = Float64Array.from(JSON.parse(fs.readFileSync(eqFile, 'utf8')).equity);
const solver = new PreflopSolver({ stack: 100, eq });
const mean = (v) => v.reduce((x, y, h) => x + y * [6, 4, 12][CLASSES[h].length === 2 ? 0 : CLASSES[h][2] === 's' ? 1 : 2], 0) / 1326;
// Sum of every seat's value at a terminal, with uneven ranges for the players in it.
const total = (t) => {
  const reach = Array.from({ length: 9 }, (_, p) => Float64Array.from({ length: 169 }, (_, h) => ((h * 7 + p * 13) % 10) / 10));
  return [...Array(9).keys()].reduce((x, p) => x + mean(solver.terminal(t, p, reach)), 0);
};

test('zero-sum heads-up showdowns', () => {
  // BTN opens, SB folds, BB calls: a heads-up showdown terminal.
  let ts = child(foldTo({ root: solver.root }, 'BTN'), RAISE);
  while (POSITIONS[ts.player] !== 'BB') ts = child(ts, FOLD);
  ts = child(ts, CALL);
  assert.ok(ts.terminal);
  assert.equal(ts.aggr, 6);
  assert.ok(Math.abs(total(ts)) < 1e-4, `sum ${total(ts)}`);
  const reach = Array.from({ length: 9 }, () => new Float64Array(169).fill(1));
  assert.ok(mean(solver.terminal(ts, 6, reach)) > mean(solver.terminal(ts, 8, reach)) + 0.5, 'in position with the initiative realizes more');
});

test('zero-sum 3-way showdowns', () => {
  // CO opens, BTN calls, SB folds, BB calls.
  let t = child(foldTo({ root: solver.root }, 'CO'), RAISE);
  t = child(t, CALL);
  t = child(t, FOLD);
  t = child(t, CALL);
  assert.ok(t.terminal);
  assert.equal(t.active, (1 << 5) | (1 << 6) | (1 << 8));
  assert.ok(Math.abs(total(t)) < 1e-4, `sum ${total(t)}`);
});

test('calibration flops balance ranks and replay from their seed', () => {
  const flops = dealFlops(mulberry32(5), 24);
  assert.deepEqual(flops, dealFlops(mulberry32(5), 24));
  const deck = flops.slice(0, 17).flat();
  assert.equal(new Set(deck).size, 51, 'one deck, no repeats');
  const seen = deck.reduce((n, c) => ({ ...n, [c[0]]: (n[c[0]] || 0) + 1 }), {});
  assert.ok(Object.values(seen).every((n) => n >= 3));
});

test('pair targets use the exact odds of flopping a set', () => {
  const c = CLASSES.indexOf('55');
  const flop = (board, gap) => {
    const z = () => ({ W: new Float64Array(169), R: new Float64Array(169) });
    const f = { board, players: [z(), z()] };
    f.players[0].W[c] = 1;
    f.players[0].R[c] = gap;
    return f;
  };
  const hit = flop(['5c', 'Kd', '2h'], 2);
  const miss = flop(['9c', 'Kd', '2h'], -0.2);
  const rows = [{ p: 0, c }];
  // Half the sampled flops are sets; the target still weights them at 11.8%.
  assert.ok(Math.abs(targets(rows, [hit, miss]).y[0] - (0.11755 * 2 - 0.88245 * 0.2)) < 1e-4);
  assert.equal(targets(rows, [miss]).w[0], 0, 'no target without both kinds');
});

test('calibration always measures a calling range', () => {
  const none = new Array(169).fill(0);
  const L = exploreCaller('srp-btn-bb', { players: ['BB', 'BTN'], ranges: [none, none] });
  const width = (r) => r.reduce((s, x, h) => s + x * comboCount(CLASSES[h]), 0) / 1326;
  assert.ok(width(L.ranges[0]) > 0.02, `caller ${width(L.ranges[0])}`);
  assert.equal(width(L.ranges[1]), 0, 'the raiser is left alone');
});

test('charts carry action EVs and purify hands that are not indifferent', () => {
  solver.run(2);
  const charts = extractCharts(solver);
  const utg = charts['rfi.UTG'].hands;
  assert.equal(utg.AA.ev.fold, 0, 'UTG folds for free');
  assert.equal(utg.AA.ev.call, null, 'no limping outside the SB');
  assert.ok(utg.AA.ev.raise > 1, `AA open EV ${utg.AA.ev.raise}`);
  for (const [k, f] of Object.entries(utg)) {
    if (f.mixed) {
      assert.ok(Math.abs(f.ev.raise - f.ev.fold) <= INDIFFERENT_BB, k);
    } else {
      assert.equal(f.raise, f.ev.raise > f.ev.fold ? 1 : 0, k);
    }
  }
});

test('action EVs assume the hand is played well afterwards', () => {
  // BTN flats a CO open, then (after a squeeze) its stored average strategy
  // folds everything: the EV of the flat must not depend on that.
  let node = solver.root;
  const step = (a) => (node = node.children[node.actions.indexOf(a)]);
  while (POSITIONS[node.player] !== 'CO') step(0);
  step(2);
  const btn = node;
  assert.equal(POSITIONS[btn.player], 'BTN');
  const call = btn.actions.indexOf(1);
  const before = solver.actionValues().get(btn)[call].slice();
  const saved = [];
  let folds = 0;
  const spoil = (n) => {
    if (n.terminal) return;
    if (n.player === btn.player) {
      saved.push([n, n.sum]);
      n.sum = new Float64Array(n.sum.length);
      n.sum.fill(1, 0, 169); // action 0 is the fold
      folds++;
    }
    n.children.forEach(spoil);
  };
  spoil(btn.children[call]);
  assert.ok(folds > 0);
  const after = solver.actionValues().get(btn)[call];
  for (const [n, s] of saved) n.sum = s;
  assert.deepEqual(after, before);
});

test('purify keeps only actions within the margin', () => {
  const p = (ev, mix) => { const { raise, call, fold, mixed } = purify(ev, mix, 0.05); return [raise, call, fold, mixed].map((x) => (typeof x === 'number' ? +x.toFixed(6) : x)); };
  assert.deepEqual(p({ fold: 0, call: null, raise: 0.05 }, { raise: 0.3, call: 0, fold: 0.7 }), [0.3, 0, 0.7, true]);
  assert.deepEqual(p({ fold: 0, call: null, raise: 0.06 }, { raise: 0.3, call: 0, fold: 0.7 }), [1, 0, 0, false]);
  assert.deepEqual(p({ fold: 0, call: 0.5, raise: 0.52 }, { raise: 0.2, call: 0.6, fold: 0.2 }), [0.25, 0.75, 0, true]);
  assert.deepEqual(p({ fold: 0, call: 0.5, raise: 0.9 }, { raise: 0, call: 1, fold: 0 }), [1, 0, 0, false]);
});

test('chart cells round and never exceed 1', () => {
  const cells = chartCells({ AA: { raise: 0.996, call: 0.004 }, A5s: { raise: 0.554, call: 0.448 }, '72o': { raise: 0.004, call: 0 } });
  assert.equal(cells.raise, 'AA A5s:0.55');
  assert.equal(cells.call, 'A5s:0.45');
});

console.log(`preflop: ${passed} tests passed`);

