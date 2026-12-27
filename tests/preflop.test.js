// Preflop solver: formats, tree shape, payoffs, ICM, the Rust backend, charts
// and the calibration of the postflop model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadTables } from '../scripts/preflop.mjs';
import { dealFlops, mergeParts, targets, fitMatchups, flopSlopes, flopEquities, fallingFit } from '../scripts/calibrate.mjs';
import { mulberry32 } from '../js/scenario.js';
import { FORMATS } from '../js/formats.js';
import { icm, tableValue, ICM_BUBBLE } from '../js/icm.js';
import { encodeCharts, decodeCharts, spotsFor } from '../js/charts.js';
import { PreflopSolution, preflopNativeAvailable } from '../js/preflop-native.js';
import { buildTree, PreflopSolver, POSITIONS, COMPAT, CLASSES, WEIGHTS, realization, TERMS, termValues, handStrength, extractCharts, purify, INDIFFERENT_BB, pairOrder, REALIZATION, payoffs, matchupShift, rangesAlong, CALIBRATION_LINES } from '../js/preflop.js';

const idx = (k) => CLASSES.indexOf(k);
let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
};
const near = (a, b, eps, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

const FOLD = 0, CALL = 1, RAISE = 2, JAM = 3;
const child = (node, a) => {
  const k = node.actions.indexOf(a);
  assert.ok(k >= 0, `${POSITIONS[node.player]} has no action ${a} after ${JSON.stringify(node.hist)}`);
  return node.children[k];
};
// Play named actions ('CO raise BB call'); everyone else folds.
const play = (root, line) => {
  const words = line.split(' ');
  let n = root;
  while (words.length) {
    const [pos, act] = words;
    if (POSITIONS[n.player] === pos) {
      n = child(n, { fold: FOLD, call: CALL, raise: RAISE, jam: JAM }[act]);
      words.splice(0, 2);
    } else n = child(n, FOLD);
  }
  return n;
};
const foldOut = (n) => {
  while (!n.terminal) n = n.actions.includes(FOLD) ? child(n, FOLD) : n.children[0];
  return n;
};
const tree = Object.fromEntries(['live-100', 'live-400', 'cash-100', 'mtt-20', 'mtt-50', 'bubble-20'].map((id) => [id, buildTree(id)]));
const tables = loadTables();

test('card removal counts', () => {
  // A combo of AA leaves 1 AA combo and 2 AKs combos; 72o is untouched.
  assert.equal(COMPAT[idx('AA') * 169 + idx('AA')], 1);
  assert.equal(COMPAT[idx('AA') * 169 + idx('72o')], 12);
  assert.equal(COMPAT[idx('AA') * 169 + idx('AKs')], 2);
  assert.equal(COMPAT[idx('AKs') * 169 + idx('AKo')], 6);
});

test('equity tables match published all-in equities', () => {
  // Win and tie shares over all boards and suits.
  const at = (a, b) => [tables.eq[idx(a) * 169 + idx(b)], tables.tie[idx(a) * 169 + idx(b)]];
  near(at('AA', 'KK')[0], 0.8195, 0.0005, 'AA v KK');
  near(at('AKs', 'QQ')[0], 0.4605, 0.0005, 'AKs v QQ');
  near(at('AKo', '22')[0], 0.4735, 0.001, 'AKo v 22');
  assert.ok(at('AKo', 'AKo')[1] > 0.95);
  for (let i = 0; i < 169; i++) for (let j = 0; j < 169; j++) near(tables.eq[i * 169 + j] + tables.eq[j * 169 + i], 1, 2e-6);
  // 3-way: AA against two random-ish hands wins about 73%, not the 0.8 of a heads-up pot.
  const mw = tables.multiway[3];
  const e = tables.eq[idx('AA') * 169 + idx('AKo')];
  const f = tables.eq[idx('AA') * 169 + idx('88')];
  const share = mw.prod * e * f + mw.sum * (e + f) + mw.own[idx('AA')];
  assert.ok(share > 0.7 && share < 0.78, `AA v AKo v 88: ${share}`);
});

test('live sizes follow js/sizing.js', () => {
  const root = tree['live-100'].root;
  let n = play(root, 'CO raise');
  while (POSITIONS[n.player] !== 'BB') n = child(n, FOLD);
  assert.equal(n.toCall, 4); // CO opens 5bb, BB has 1 in
  n = child(n, RAISE); // to 4 x 5 = 20
  assert.equal(POSITIONS[n.player], 'CO');
  assert.equal(n.toCall, 15);
  n = child(n, RAISE); // to 2.5 x 20 = 50
  assert.equal(n.toCall, 30);
  assert.ok(!n.allin);
  n = child(n, RAISE); // all-in
  assert.ok(n.allin);
  assert.deepEqual(n.actions, [FOLD, CALL]);
  assert.equal(n.toCall, 50);
  // 400bb: 5, 20, 50, 115, 265, then all-in.
  assert.deepEqual([5, 20, 50, 115, 265, 400], ['CO raise', 'BB raise', 'CO raise', 'BB raise', 'CO raise', 'BB raise'].map((_, k, all) => play(tree['live-400'].root, all.slice(0, k + 1).join(' ')).bet));
});

test('SB limp, BB iso, SB re-raise', () => {
  const bb = play(tree['live-100'].root, 'SB call');
  assert.deepEqual(bb.actions, [CALL, RAISE]);
  assert.equal(child(bb, CALL).pot, 2);
  const sb = child(bb, RAISE);
  assert.equal(sb.toCall, 5);
  assert.deepEqual(spotsFor(sb), [{ id: 'vsLimpRaise.SB.BB', exact: true }]);
  assert.equal(child(sb, RAISE).toCall, 18); // 24 - 6
});

test('who may call', () => {
  const root = tree['cash-100'].root;
  let n = child(child(child(root, RAISE), CALL), CALL); // UTG opens, two calls
  assert.ok(!n.actions.includes(CALL), 'a fourth player cannot call');
  while (POSITIONS[n.player] !== 'BB') n = child(n, FOLD);
  assert.ok(n.actions.includes(CALL), 'except the BB, who closes the action');
  // Players with money in may always call; at most 4 reach a showdown.
  const walk = (x) => {
    if (x.terminal) {
      assert.ok(x.active.toString(2).replace(/0/g, '').length <= 4);
      return;
    }
    if (x.vol && x.toCall > 0) assert.ok(x.actions.includes(CALL), JSON.stringify(x.hist));
    x.children.forEach(walk);
  };
  Object.values(tree).forEach((t) => walk(t.root));
  // One cold call of a 3-bet, none of a 4-bet.
  n = play(root, 'UTG raise CO raise BTN call');
  assert.ok(!child(n, FOLD).terminal && !child(n, FOLD).actions.includes(CALL) || POSITIONS[n.player] !== 'SB');
  n = play(root, 'UTG raise CO raise UTG raise');
  assert.equal(POSITIONS[n.player], 'CO');
  assert.equal(foldOut(n).active, 1); // UTG alone
});

test('short stacks can shove, and shoves can be called cold', () => {
  const root = tree['mtt-20'].root;
  assert.deepEqual(root.actions, [FOLD, RAISE, JAM]);
  const n = child(root, JAM);
  assert.ok(n.allin && n.actions.includes(CALL));
  assert.deepEqual(spotsFor(n), [{ id: 'vsOpenJam.UTG+1.UTG', exact: true }]);
  assert.ok(!tree['mtt-50'].root.actions.includes(JAM));
  assert.ok(play(tree['mtt-50'].root, 'BTN raise').actions.includes(JAM));
});

test('antes: the big blind has less to call with', () => {
  const root = tree['mtt-20'].root;
  const t = play(root, 'BTN jam BB call');
  assert.ok(t.terminal);
  assert.deepEqual([t.inv[6], t.inv[8], t.pot, t.spr], [19, 19, 39.5, 0]); // 19 + 19 + SB 0.5 + ante 1
  const p = payoffs(FORMATS['mtt-20'], t);
  assert.deepEqual([p.lose[6], p.lose[8], p.lose[7], p.lose[0]], [-19, -20, -0.5, 0]);
  // Chips are conserved: the pot goes to someone.
  near(p.lose.reduce((x, y) => x + y, 0) + p.gain[6], 0, 1e-9);
  const walk = foldOut(play(root, 'BTN raise'));
  near(payoffs(FORMATS['mtt-20'], walk).lose[6], 2.5, 1e-9); // blinds and ante
});

test('ICM: Malmuth-Harville by hand, and the bubble', () => {
  // Every finishing order of a small field, one by one.
  const brute = (s, prizes) => {
    const out = s.map(() => 0);
    const rec = (left, k, pr) => {
      if (k >= prizes.length || !left.length) return;
      const total = left.reduce((x, i) => x + s[i], 0);
      for (const i of left) {
        out[i] += (pr * s[i] * prizes[k]) / total;
        rec(left.filter((j) => j !== i), k + 1, (pr * s[i]) / total);
      }
    };
    rec(s.map((_, i) => i), 0, 1);
    return out;
  };
  icm([5, 3, 2.5], 2, 2, [50, 30, 20]).forEach((x, i) => near(x, brute([5, 3, 2.5, 2, 2], [50, 30, 20])[i], 0.01));
  const { prizes } = ICM_BUBBLE;
  near(prizes.reduce((x, y) => x + y, 0), 1000, 1e-6, 'prize pool');
  assert.equal(prizes.length, 150);
  // Equal stacks: an equal share. Busting on the bubble pays nothing, and a
  // double-up is worth much less than twice the stack.
  const even = tableValue(new Array(9).fill(20), 20, ICM_BUBBLE);
  near(even[0], 1000 / 151, 1e-6);
  const up = tableValue([40, 0, ...new Array(7).fill(20)], 20, ICM_BUBBLE);
  assert.equal(up[1], 0);
  const factor = even[0] / (up[0] - even[0]);
  assert.ok(factor > 1.5 && factor < 2, `bubble factor ${factor}`);
  assert.ok(up[2] > even[0], 'everyone else gains when a player busts');
  // The payoffs say the same: calling a shove risks more than it wins.
  const t = play(tree['bubble-20'].root, 'BTN jam BB call');
  const p = payoffs(FORMATS['bubble-20'], t);
  assert.ok(-p.lose[8] > 1.4 * (p.lose[8] + p.gain[8]));
  near(p.lose[8], -20, 1e-6); // a whole stack is 20 average big blinds
  assert.ok(p.lose[0] > 0, 'UTG gains from the clash');
  assert.ok(p.tie[8] > 0, 'a chop beats a coin flip');
});

test('the postflop model grows with SPR and vanishes all-in', () => {
  assert.ok(realization(0).every((c) => c === 0));
  assert.ok(realization(2)[0] < realization(10)[0]);
  // A fitted model lists its terms by name; a term it lacks counts as 0.
  const c = realization(5, { terms: ['pair'], bases: [1], coef: [[0.6]] });
  assert.deepEqual(c, TERMS.map((t) => (t === 'pair' ? 0.5 : 0)));
});

test('its terms flip sign from the other side (zero-sum)', () => {
  const eq = new Float64Array(CLASSES.length ** 2).fill(0.5);
  const hs = handStrength(eq);
  const a = termValues(0.8, idx('KK'), idx('76s'), 1, 1, hs);
  const b = termValues(0.2, idx('76s'), idx('KK'), -1, -1, hs);
  a.forEach((x, k) => assert.ok(Math.abs(x + b[k]) < 1e-12, TERMS[k]));
});

const mean = (v) => v.reduce((x, y, h) => x + y * WEIGHTS[h], 0) / 1326;
// Sum of every seat's value at a terminal in bb, with uneven ranges: each seat's
// value weighted by its own range, per deal that gets there.
const uneven = Array.from({ length: 9 }, (_, p) => Float64Array.from({ length: 169 }, (_, h) => ((h * 7 + p * 13) % 10) / 10));
const total = (s, t) => uneven.reduce((x, r, p) => x + mean(s.terminal(t, p, uneven).map((v, h) => v * r[h])), 0)
  / uneven.reduce((x, r) => x * mean(r), 1);
const up = (g) => CLASSES.map((x) => (g.includes(x) ? 0.1 : 0));
const fitted = {
  ...REALIZATION,
  matchups: { live: { oopEarly: [{ spr: 9, caller: up(['66', '77']), raiser: up(['KK', 'AA']) }], threeBetIp: [{ spr: 2, caller: up(['TT']), raiser: up(['AA']) }] } },
};
const plain = new PreflopSolver({ format: 'live-100', tables, allocate: false });
const shifted = new PreflopSolver({ format: 'live-100', tables, model: fitted, allocate: false });

test('showdowns are zero-sum', () => {
  for (const s of [plain, shifted]) {
    for (const line of ['BTN raise BB call', 'UTG raise BB call', 'BTN raise BB raise BTN call', 'SB call BB call']) near(total(s, foldOut(play(s.root, line))), 0, 1e-4, line);
    // Card removal is pair by pair and the multiway share is a fit: only nearly zero (bb).
    near(total(s, foldOut(play(s.root, 'CO raise BTN call BB call'))), 0, 0.4, '3-way');
  }
  const reach = Array.from({ length: 9 }, () => new Float64Array(169).fill(1));
  const t = play(plain.root, 'BTN raise BB call');
  assert.ok(mean(plain.terminal(t, 6, reach)) > mean(plain.terminal(t, 8, reach)) + 0.5, 'in position with the initiative realizes more');
});

test('matchup corrections reach the pots they were measured in', () => {
  const reach = Array.from({ length: 9 }, () => new Float64Array(169).fill(1));
  const gain = (line, pos, h) => {
    const [a, b] = [shifted, plain].map((s) => s.terminal(foldOut(play(s.root, line)), POSITIONS.indexOf(pos), reach)[idx(h)]);
    return a - b;
  };
  const pot = 10.5;
  const full = gain('UTG raise BB call', 'BB', '66');
  // +0.1 pot, less what it meets in KK-AA, scaled by the mass of the opponent's range.
  assert.ok(full > 0.09 * pot * 0.9 && full < 0.1 * pot + 1e-9, `66 gains ${full}`);
  near(gain('HJ raise BB call', 'BB', '66'), full / 3, 0.02, 'the HJ is two thirds of the way to the BTN');
  assert.ok(gain('UTG raise BB call', 'BB', 'K8o') < 0 && gain('UTG raise BB call', 'BB', 'K8o') > -0.03, 'trash only loses to the big pairs');
  assert.equal(gain('UTG raise BTN call', 'BTN', '77'), 0, 'no correction where nothing was fitted');
  assert.equal(gain('UTG raise BTN call BB call', 'BB', '77'), 0, '3-way pots are left alone');
  assert.ok(gain('BTN raise BB raise BTN call', 'BTN', 'TT') > 3.5);
  assert.equal(gain('UTG raise BB raise UTG call', 'UTG', 'TT'), 0, 'an UTG open was not measured');
  // Between two measured SPRs the corrections are interpolated, below the lowest they fade.
  const two = { matchups: { live: { sb: [{ spr: 4, caller: up(['66']), raiser: up([]) }, { spr: 16, caller: up([]), raiser: up([]) }] } } };
  const at = (spr) => matchupShift(two, 7, 8, spr, 1, 'mtt')[0][idx('66')];
  near(at(4), 0.1, 1e-12);
  near(at(8), 0.05, 1e-12);
  near(at(2), 0.05, 1e-12);
  assert.equal(at(50), 0);
});

test('corrections share evidence between similar hands only', () => {
  // One 200-flop file where the BB's 88 and 66 win 0.1 pot more than the formula, 77 is not measured.
  const range = (ks) => CLASSES.map((k) => (ks.includes(k) ? 1 : 0));
  const players = [{ range: range(['66', '88', 'K9s']) }, { range: range(['AA', 'AKs', 'QQ']) }];
  const rows = [['66', 0.1], ['88', 0.1], ['K9s', 0]].map(([k, y]) => ({ p: 0, a: -1, up: false, c: idx(k), x: [0], y }));
  const cal = { file: 'x', weight: 1, cal: { line: 'srp-utg-bb', format: 'live-100', spr: 9, players, flops: new Array(200) }, rows, t: { y: rows.map((r) => r.y), w: rows.map(() => 1) } };
  const m = fitMatchups([cal], [0]);
  const at = (k) => m.live.oopEarly[0].caller[idx(k)];
  assert.ok(at('77') > 0.8 * at('66') && at('77') > 0.8 * at('88'), 'an unmeasured pair follows its neighbours');
  assert.ok(at('22') < at('66') && at('AA') < 0.6 * at('88'), 'distant pairs less');
  assert.ok(Math.abs(at('72o')) < 0.02, 'trash stays put');
  assert.deepEqual(Object.keys(m), ['live']);
});

test('pairs out of order are reported', () => {
  const spots = { a: { 22: [0, 0.2], 33: [0, 0.6], 99: [0, -0.1, 0.1], AA: [0, 5, 6] }, b: { 22: [-1, 0], 33: [-1, -0.1] } };
  assert.deepEqual(pairOrder(spots).map((x) => [x.id, x.hand, x.than]), [['a', '99', '33']]);
});

test('calibration joins the parts of one deal', () => {
  const cal = (x, flop) => ({ players: [{ range: [x] }, { range: [1] }], flops: [flop] });
  const got = mergeParts([{ file: '100-a.s9.p0.json', cal: cal(1, 'x') }, { file: '100-a.s9.p1.json', cal: cal(1, 'y') }, { file: '100-a.s9.p2.json', cal: cal(0.5, 'z') }, { file: '100-b.s9.json', cal: cal(1, 'w') }]);
  assert.deepEqual(got.map((c) => [c.file, c.cal.flops.join('')]), [['100-a.s9.json', 'xy'], ['100-a.s9.p2.json', 'z'], ['100-b.s9.json', 'w']]);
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
  const c = idx('55');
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
test('fallingFit pools what is out of order', () => {
  assert.deepEqual(fallingFit([5, 3, 4, 1], [1, 1, 3, 1]), [5, 3.75, 3.75, 1]);
  assert.deepEqual(fallingFit([1, 2, 3], [1, 1, 2]), [2.25, 2.25, 2.25]);
});
test('targets take off what the sampled flops gave a hand beyond its equity', () => {
  const c = idx('43o');
  const flop = (q) => {
    const z = () => ({ W: new Float64Array(169), R: new Float64Array(169), Q: new Float64Array(169) });
    const f = { board: ['Kd', '9c', '2h'], players: [z(), z()] };
    f.players[0].W[c] = 2;
    f.players[0].Q[c] = q;
    f.players[0].R[c] = 2 * (1.5 * (q - 0.3) - 0.05); // -0.05 at its true equity of 0.3
    return f;
  };
  const flops = [flop(0.35), flop(0.6)];
  const slopes = flopSlopes([{ line: 'srp-btn-bb', flops }]).srp;
  near(slopes[0][0], 1.5, 1e-6);
  near(targets([{ p: 0, c, q: 0.3 }], flops, slopes).y[0], -0.05, 1e-6);
  // The equities themselves: AA against KK on a dry flop, and card removal.
  const range = (...hands) => { const r = new Array(169).fill(0); hands.forEach((h) => (r[idx(h)] = 1)); return r; };
  const [a, k] = flopEquities(['7c', '5d', '2h'], [range('AA'), range('KK', 'AA')]);
  near(a[idx('AA')], (6 * 0.915 + 0.5) / 7, 0.005); // meets six KK and one AA
  near(k[idx('KK')], 0.085, 0.01);
});

test('purify keeps only actions within the margin', () => {
  const p = (ev, mix) => purify(ev, mix, 0.05).map((x) => +x.toFixed(6));
  assert.deepEqual(p([0, 0.05], [0.7, 0.3]), [0.7, 0.3]);
  assert.deepEqual(p([0, 0.06], [0.7, 0.3]), [0, 1]);
  assert.deepEqual(p([0, 0.5, 0.52], [0.2, 0.6, 0.2]), [0, 0.75, 0.25]);
  assert.deepEqual(p([0, 0.5, 0.9], [0, 1, 0]), [0, 0, 1]);
});

// Everything below solves with the Rust backend.
if (!preflopNativeAvailable()) {
  console.log(`preflop: ${passed} tests passed; the Rust backend is not built (npm run build:native), so its tests were skipped`);
} else {
  const solved = new PreflopSolution({ format: 'mtt-20', tables }).solve({ iterations: 60, every: 60, quiet: true });
  test('the Rust backend plays the JavaScript solver\'s iterations', () => {
    for (const format of ['live-100', 'bubble-20']) {
      const js = new PreflopSolver({ format, tables });
      const rust = new PreflopSolution({ format, tables, model: REALIZATION }).solve({ iterations: 1, every: 1, threads: 3, quiet: true });
      js.run(1);
      let off = 0;
      let n = 0;
      js.nodes.forEach((node, i) => {
        const [a, b] = [js.average(node), rust.average(rust.nodes[i])];
        a.forEach((x, k) => { n++; off += Math.abs(x - b[k]) > 1e-3; });
      });
      assert.ok(off / n < 1e-4, `${format}: ${off} of ${n} frequencies differ`); // 32-bit floats flip a few exact ties
    }
  });
  test('threads do not change the result', () => {
    const [a, b] = [1, 4].map((threads) => new PreflopSolution({ format: 'mtt-20', tables }).solve({ iterations: 4, every: 4, threads, quiet: true }));
    a.nodes.forEach((node, i) => assert.deepEqual(node.sum, b.nodes[i].sum));
  });
  test('solves converge', () => {
    const worst = Math.max(...solved.gains.map((g) => g.gain));
    assert.ok(worst >= -1e-6 && worst < 0.02, `a best response gains ${worst} bb`);
  });
  const charts = extractCharts(solved);
  test('charts carry action EVs and drop actions that lose more than the margin', () => {
    const utg = charts['rfi.UTG'];
    assert.deepEqual([utg.acts, utg.to, utg.exact], [['fold', 'raise', 'jam'], 2, true]);
    assert.ok(Math.abs(utg.hands.AA.ev[0]) < 1e-6, 'UTG folds for free');
    assert.ok(utg.hands.AA.ev[1] > 1, `AA open EV ${utg.hands.AA.ev[1]}`);
    assert.ok(utg.hands['72o'].f[0] === 1);
    for (const c of Object.values(charts)) {
      for (const x of Object.values(c.hands)) {
        near(x.f.reduce((a, b) => a + b, 0), 1, 1e-6);
        if (x.ev) x.f.forEach((f, k) => assert.ok(f === 0 || x.ev[k] >= Math.max(...x.ev) - c.margin - 1e-6));
      }
    }
  });
  test('charts survive the trip to disk', () => {
    const back = decodeCharts(JSON.parse(JSON.stringify(encodeCharts(charts, { id: 'mtt-20' }))));
    assert.deepEqual(Object.keys(back.spots), Object.keys(charts));
    for (const [id, c] of Object.entries(charts)) {
      assert.deepEqual([back.spots[id].acts, back.spots[id].exact], [c.acts, c.exact]);
      assert.deepEqual(Object.keys(back.spots[id].hands), Object.keys(c.hands));
      for (const [k, x] of Object.entries(c.hands)) {
        const y = back.spots[id].hands[k];
        near(y.f.reduce((a, b) => a + b, 0), 1, 1e-9);
        x.f.forEach((f, a) => near(f, y.f[a], 1 / 255));
        if (x.ev) x.ev.forEach((e, a) => near(e, y.ev[a], 0.0051));
      }
    }
  });
  test('calibration ranges follow the line and include near misses', () => {
    const width = (r) => r.reduce((s, x, h) => s + x * WEIGHTS[h], 0) / 1326;
    const line = CALIBRATION_LINES['srp-btn-bb'];
    const [as, wide] = [false, true].map((explore) => rangesAlong(solved, line, { explore }));
    assert.deepEqual(as.players, ['BB', 'BTN']);
    near(as.pot, 5.5, 1e-9); // 2 + 2 + SB 0.5 + ante 1
    assert.ok(width(as.ranges[1]) > 0.2 && width(as.ranges[0]) > 0.3);
    for (const p of [0, 1]) assert.ok(width(wide.ranges[p]) > width(as.ranges[p]));
    assert.equal(rangesAlong(solved, CALIBRATION_LINES['4bp-btn-sb']), null, 'no flop after a 20bb 4-bet');
  });
  console.log(`preflop: ${passed} tests passed`);
}
