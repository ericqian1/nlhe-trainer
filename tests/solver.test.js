// Solver checks against known equilibria and invariants (plain Node): `npm test`.
import assert from 'assert';
import { Solver, comboOf, cardToId, BET_SIZES } from '../js/solver.js';
import { skew } from '../js/tendencies.js';
import { SPOTS, parseClasses } from '../scripts/compare-texassolver.mjs';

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
const merge = (...rs) => rs.reduce((a, r) => a.map((x, i) => x + r[i]));
const board = (s) => s.split(' ').map(cardToId);
const close = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);

// Polarised river: OOP holds the nuts (KK, trips) or air (34), IP holds a
// bluff-catcher (QQ). With pot P and bet B the textbook equilibrium is:
//   OOP bets all nuts and bluffs so bluffs are B/(P+2B) of its betting range,
//   IP calls P/(P+B) of the time (minimum defence), the air is indifferent.
// With P = B = 100, 3 nut combos and 6 air combos: air bets 25%, IP calls 50%,
// OOP's EV is (3·150 + 6·0)/9 = 50 and IP's is 50.
test('polarised river matches the textbook equilibrium', () => {
  const oop = merge(range('KhKc KhKd KdKc'), range('3c4c 3d4d 3h4h 3c4d 3d4c 3h4c'));
  const ip = range('QsQh QsQd QsQc QhQd QhQc QdQc');
  const s = new Solver({ board: board('Ks 2c 7d 9h 2s'), pot: 100, stack: 1000, ranges: [oop, ip], sizes: [[1], [1]], maxAggression: 1, algorithm: 'dcfr' });
  s.run(400);
  assert.ok(s.exploitability() < 0.001, `exploitability ${s.exploitability()}`);
  const root = s.root;
  const bet = root.types.indexOf('bet');
  assert.strictEqual(root.tos[bet], 100);
  const local = (p, h) => s.local[p][comboOf(h.slice(0, 2), h.slice(2))];
  for (const h of ['KhKc', 'KhKd', 'KdKc']) close(s.handStrategy(root, local(0, h))[bet], 1, 0.01, `${h} bets`);
  const airBet = ['3c4c', '3d4d', '3h4h', '3c4d', '3d4c', '3h4c'].reduce((a, h) => a + s.handStrategy(root, local(0, h))[bet], 0) / 6;
  close(airBet, 0.25, 0.02, 'air bet frequency');
  const facing = root.children[bet];
  const call = facing.types.indexOf('call');
  const callFreq = s.rangeStrategy(facing, s.walk([bet]).reach[1])[call];
  close(callFreq, 0.5, 0.02, 'IP call frequency');
  close(s.rootValue(0, 'avg'), 50, 0.5, 'OOP EV');
  close(s.rootValue(1, 'avg'), 50, 0.5, 'IP EV');
});

// The same game with a half-pot bet: bluffs are 0.5/2 = 25% of the bet range
// (air bets 1/6 of the time with 3 value : 6 air), IP calls 2/3.
test('half-pot bet changes the frequencies as theory says', () => {
  const oop = merge(range('KhKc KhKd KdKc'), range('3c4c 3d4d 3h4h 3c4d 3d4c 3h4c'));
  const ip = range('QsQh QsQd QsQc QhQd QhQc QdQc');
  const s = new Solver({ board: board('Ks 2c 7d 9h 2s'), pot: 100, stack: 1000, ranges: [oop, ip], sizes: [[0.5], [0.5]], maxAggression: 1, algorithm: 'dcfr' });
  s.run(400);
  const root = s.root;
  const bet = root.types.indexOf('bet');
  const airIdx = ['3c4c', '3d4d', '3h4h', '3c4d', '3d4c', '3h4c'].map((h) => s.local[0][comboOf(h.slice(0, 2), h.slice(2))]);
  const airBet = airIdx.reduce((a, i) => a + s.handStrategy(root, i)[bet], 0) / 6;
  close(airBet, 1 / 6, 0.02, 'air bet frequency');
  const facing = root.children[bet];
  close(s.rangeStrategy(facing, s.walk([bet]).reach[1])[facing.types.indexOf('call')], 2 / 3, 0.02, 'IP call frequency');
});

// Regression: subtrees the opponent stops reaching must still accumulate the
// average strategy, or the solve stalls (a 2-vs-2 turn stuck at 6% pot).
test('turn solve with unreachable lines converges', () => {
  const s = new Solver({ board: board('3d 6d Ad Ts'), pot: 200, stack: 300, ranges: [range('QsQh QdQc'), range('KsKh AsKs')], sizes: [[1], [1]], algorithm: 'dcfr' });
  s.run(100);
  assert.ok(s.exploitability() < 0.001, `exploitability ${s.exploitability()}`);
});

test('flop solve (every turn and river) converges', () => {
  const s = new Solver({ board: board('3d 6d Ad'), pot: 200, stack: 300, ranges: [range('QsQh QdQc 7c7h'), range('KsKh AsKs 5d4d')], sizes: [[1], [1]], algorithm: 'dcfr' });
  s.run(80);
  assert.ok(s.exploitability() < 0.002, `exploitability ${s.exploitability()}`);
  close(s.rootValue(0, 'avg') + s.rootValue(1, 'avg'), 200, 1e-6, 'constant sum');
});

// Suit isomorphism is lossless: same values with and without it.
test('suit isomorphism gives identical results', () => {
  const r0 = range('AhKh AsKs AdKd AcKc QhQs QdQc QhQd QsQc JhTh JsTs JcTc');
  const r1 = range('KhQh KsQs KcQc KdQd 9h9s 9d9c 9h9d 9s9c 8s7s 8h7h 8c7c');
  const make = (iso) => new Solver({ board: board('2d 5d Jd 4s'), pot: 60, stack: 200, ranges: [r0, r1], sizes: [[0.7], [0.7]], isomorphism: iso, algorithm: 'dcfr' });
  const a = make(true);
  const b = make(false);
  a.run(30);
  b.run(30);
  close(a.rootValue(0, 'avg'), b.rootValue(0, 'avg'), 1e-6, 'OOP value');
  close(a.exploitability(), b.exploitability(), 1e-9, 'exploitability');
});

test('locked sizes stay out of the solution but get EVs', () => {
  const oop = range('AhAs KhKs QhQs 5h4h 6h5h 7h6h');
  const ip = range('JhJs TdTc 9d9c AdQd');
  const s = new Solver({ board: board('Kd 8c 3s 2h'), pot: 50, stack: 300, ranges: [oop, ip], sizes: [[0.7], [0.7]], locked: { player: 0, bets: BET_SIZES, raiseAllin: true }, algorithm: 'dcfr' });
  s.run(60);
  const root = s.root;
  const lockedIdx = root.locked.map((l, a) => (l ? a : -1)).filter((a) => a >= 0);
  assert.ok(lockedIdx.length >= 3, 'other sizes are in the tree');
  const freqs = s.rangeStrategy(root, s.walk([]).reach[0]);
  for (const a of lockedIdx) assert.ok(freqs[a] < 0.005, `locked action ${a} at ${freqs[a]}`);
  const ev = s.actionValues(root, 0, s.weights[1]);
  assert.ok(ev.every(Number.isFinite));
  assert.ok(s.exploitability() < 0.02, `exploitability ${s.exploitability()}`);
});

// Node locking: lock IP to call every bet in the polarised river game. The
// best response for OOP is then to value-bet only: air stops bluffing.
test('node lock: a calling station gets no bluffs', () => {
  const oop = merge(range('KhKc KhKd KdKc'), range('3c4c 3d4d 3h4h 3c4d 3d4c 3h4c'));
  const ipHands = 'QsQh QsQd QsQc QhQd QhQc QdQc';
  const ip = range(ipHands);
  const make = (nodeLocks) => new Solver({ board: board('Ks 2c 7d 9h 2s'), pot: 100, stack: 1000, ranges: [oop, ip], sizes: [[1], [1]], maxAggression: 1, algorithm: 'dcfr', nodeLocks });
  const probe = make([]);
  const bet = probe.root.types.indexOf('bet');
  const facing = probe.root.children[bet];
  const strat = {};
  for (const h of ipHands.split(' ')) strat[comboOf(h.slice(0, 2), h.slice(2))] = facing.types.map((t) => (t === 'call' ? 1 : 0));
  const s = make([{ path: [bet], strat }]);
  s.run(300);
  assert.ok(s.exploitability() < 0.002, `exploitability ${s.exploitability()}`);
  const air = ['3c4c', '3d4d', '3h4h', '3c4d', '3d4c', '3h4c'].reduce((a, h) => a + s.handStrategy(s.root, s.local[0][comboOf(h.slice(0, 2), h.slice(2))])[bet], 0) / 6;
  close(air, 0, 0.02, 'air bet frequency vs a station');
  close(s.handStrategy(s.root, s.local[0][comboOf('Kh', 'Kc')])[bet], 1, 0.01, 'nuts bet');
  const call = s.rangeStrategy(s.root.children[bet], s.walk([bet]).reach[1])[s.root.children[bet].types.indexOf('call')];
  close(call, 1, 1e-9, 'locked call frequency');
  // OOP now wins 3 nut combos x 200 and checks air down for 0: (3*200)/9 = 66.7.
  close(s.rootValue(0, 'avg'), 200 / 3, 0.7, 'OOP EV vs a station');
});

// Lock OOP to bluff all its air: IP must call every time (bluffs > 1/3 of bets).
test('node lock: an over-bluffer gets called', () => {
  const air = '3c4c 3d4d 3h4h 3c4d 3d4c 3h4c';
  const oop = merge(range('KhKc KhKd KdKc'), range(air));
  const ip = range('QsQh QsQd QsQc QhQd QhQc QdQc');
  const probe = new Solver({ board: board('Ks 2c 7d 9h 2s'), pot: 100, stack: 1000, ranges: [oop, ip], sizes: [[1], [1]], maxAggression: 1 });
  const bet = probe.root.types.indexOf('bet');
  const strat = {};
  for (const h of air.split(' ')) strat[comboOf(h.slice(0, 2), h.slice(2))] = probe.root.types.map((t) => (t === 'bet' ? 1 : 0));
  const s = new Solver({ board: board('Ks 2c 7d 9h 2s'), pot: 100, stack: 1000, ranges: [oop, ip], sizes: [[1], [1]], maxAggression: 1, algorithm: 'dcfr', nodeLocks: [{ path: [], strat }] });
  s.run(300);
  const facing = s.root.children[bet];
  close(s.rangeStrategy(facing, s.walk([bet]).reach[1])[facing.types.indexOf('call')], 1, 0.02, 'IP calls everything');
  assert.ok(s.exploitability() < 0.002, `exploitability ${s.exploitability()}`);
});

// A lock that treats suits differently must switch off the isomorphism that
// would otherwise merge those suits; a suit-blind lock keeps it.
test('node locks and suit isomorphism', () => {
  const r0 = range('AhKh AsKs AdKd AcKc QhQs QdQc QhQd QsQc');
  const r1 = range('KhQh KsQs KcQc KdQd 9h9s 9d9c 9h9d 9s9c');
  const cfg = { board: board('2d 5d Jd 4s'), pot: 60, stack: 200, ranges: [r0, r1], sizes: [[0.7], [0.7]], algorithm: 'dcfr' };
  const probe = new Solver(cfg);
  const A = probe.root.types.length;
  const checkAll = probe.root.types.map((t) => (t === 'check' ? 1 : 0));
  const sym = {};
  for (const h of ['AhKh', 'AsKs', 'AdKd', 'AcKc']) sym[comboOf(h.slice(0, 2), h.slice(2))] = checkAll;
  const asym = { [comboOf('Ah', 'Kh')]: checkAll };
  const a = new Solver({ ...cfg, nodeLocks: [{ path: [], strat: sym }] });
  assert.ok(a.validPerm.filter(Boolean).length > 1, 'suit-blind lock keeps isomorphism');
  const b = new Solver({ ...cfg, nodeLocks: [{ path: [], strat: asym }] });
  const count = (x) => x.validPerm.filter(Boolean).length;
  assert.ok(count(b) < count(probe), 'suit-specific lock drops the permutations that move hearts');
  const c = new Solver({ ...cfg, isomorphism: false, nodeLocks: [{ path: [], strat: sym }] });
  const d = new Solver({ ...cfg, isomorphism: false, nodeLocks: [{ path: [], strat: asym }] });
  for (const x of [a, b, c, d]) x.run(30);
  // A pure lock leaves exact regret ties at zero, which float rounding breaks
  // differently in the two traversal orders; the values agree to 0.01% of the pot.
  close(a.rootValue(0, 'avg'), c.rootValue(0, 'avg'), 0.006, 'suit-blind lock, with and without isomorphism');
  close(b.rootValue(0, 'avg'), d.rootValue(0, 'avg'), 1e-6, 'suit-specific lock (no isomorphism left to use)');
  assert.strictEqual(A, a.root.types.length);
});

// Kuhn poker on a river: both players hold one of three disjoint combos
// (QQ < KK < AA, so "J, Q, K"), antes 10 each, one bet of 10, no raises.
// Published equilibrium (Kuhn 1950): the first player's value is -1/18 ante;
// the second player calls with Q 1/3 and bluffs J 1/3 after a check; the
// first player bets K three times as often as it bluffs J.
test('Kuhn poker matches the published equilibrium', () => {
  const hands = 'QsQh KsKh AsAh';
  const s = new Solver({ board: board('2c 5d 9h Js 3c'), pot: 20, stack: 1000, ranges: [range(hands), range(hands)], sizes: [[0.5], [0.5]], maxAggression: 1, algorithm: 'dcfr' });
  s.run(3000);
  assert.ok(s.exploitability() < 0.001, `exploitability ${s.exploitability()}`);
  close(s.rootValue(0, 'avg'), 10 - 10 / 18, 0.02, 'first player value');
  const L = (p, h) => s.local[p][comboOf(h.slice(0, 2), h.slice(2))];
  const root = s.root;
  const bet = root.types.indexOf('bet');
  const check = root.types.indexOf('check');
  const jBet = s.handStrategy(root, L(0, 'QsQh'))[bet];
  const kBet = s.handStrategy(root, L(0, 'AsAh'))[bet];
  assert.ok(jBet <= 1 / 3 + 0.02, `J bluff ${jBet}`);
  close(kBet, 3 * jBet, 0.03, 'K bets 3x the J bluff');
  close(s.handStrategy(root, L(0, 'KsKh'))[bet], 0, 0.02, 'Q checks');
  const facing = root.children[bet];
  close(s.handStrategy(facing, L(1, 'KsKh'))[facing.types.indexOf('call')], 1 / 3, 0.02, 'second player calls Q');
  const afterCheck = root.children[check];
  close(s.handStrategy(afterCheck, L(1, 'QsQh'))[afterCheck.types.indexOf('bet')], 1 / 3, 0.02, 'second player bluffs J');
  close(s.handStrategy(afterCheck, L(1, 'AsAh'))[afterCheck.types.indexOf('bet')], 1, 0.02, 'second player bets K');
});

// The AKQ half-street game (Chen & Ankenman, The Mathematics of Poker): the
// first player must check (a node lock), pot P bets, one bet of 1. The bettor
// bluffs Q 1/(P+1) of the time and the caller calls K (P-1)/(P+1).
test('AKQ half-street game via a node lock', () => {
  const hands = 'QsQh KsKh AsAh';
  const probe = new Solver({ board: board('2c 5d 9h Js 3c'), pot: 30, stack: 1000, ranges: [range(hands), range(hands)], sizes: [[1 / 3], [1 / 3]], maxAggression: 1 });
  const checkAll = probe.root.types.map((t) => (t === 'check' ? 1 : 0));
  const strat = Object.fromEntries(hands.split(' ').map((h) => [comboOf(h.slice(0, 2), h.slice(2)), checkAll]));
  const s = new Solver({ board: board('2c 5d 9h Js 3c'), pot: 30, stack: 1000, ranges: [range(hands), range(hands)], sizes: [[1 / 3], [1 / 3]], maxAggression: 1, algorithm: 'dcfr', nodeLocks: [{ path: [], strat }] });
  s.run(2000);
  const L = (p, h) => s.local[p][comboOf(h.slice(0, 2), h.slice(2))];
  const afterCheck = s.root.children[s.root.types.indexOf('check')];
  const bet = afterCheck.types.indexOf('bet');
  assert.strictEqual(afterCheck.tos[bet], 10);
  close(s.handStrategy(afterCheck, L(1, 'QsQh'))[bet], 1 / 4, 0.02, 'Q bluffs 1/(P+1)');
  close(s.handStrategy(afterCheck, L(1, 'AsAh'))[bet], 1, 0.01, 'A bets');
  close(s.handStrategy(afterCheck, L(1, 'KsKh'))[bet], 0, 0.02, 'K checks');
  const facing = afterCheck.children[bet];
  close(s.handStrategy(facing, L(0, 'KsKh'))[facing.types.indexOf('call')], 1 / 2, 0.02, 'K calls (P-1)/(P+1)');
});

// Reference: TexasSolver 0.2 (console, DCFR, 0.07% pot) on the same river
// tree, run with scripts/compare-texassolver.mjs on 2026-12-01. Range
// frequencies in % at each node of the river.
test('river spot agrees with TexasSolver', () => {
  const spot = SPOTS.find((x) => x.id === 'river-srp');
  const s = new Solver({ board: board(spot.board), pot: spot.pot, stack: spot.stack, ranges: [parseClasses(spot.oop), parseClasses(spot.ip)], sizes: [[spot.size], [spot.size]], maxAggression: 2, algorithm: 'dcfr' });
  s.run(150);
  const ref = [
    [[], { check: 25.9, bet: 74.1 }],
    [[0], { check: 69.7, bet: 30.3 }],
    [[0, 1], { fold: 49.0, call: 28.2, allin: 22.8 }],
    [[1], { fold: 56.0, call: 40.6, allin: 3.4 }],
  ];
  for (const [path, want] of ref) {
    const { node, reach } = s.walk(path);
    const freqs = s.rangeStrategy(node, reach[node.player]);
    for (const [t, pct] of Object.entries(want)) close(100 * freqs[node.types.indexOf(t)], pct, 1.5, `${path.join(',') || 'root'} ${t}`);
  }
});

// The river subgames inside a turn solve must be the equilibria of those
// subgames: compare them with independent river solves from the same ranges.
test('river subgames of a turn solve match independent river solves', () => {
  const spot = SPOTS.find((x) => x.id === 'turn-3bp');
  const s = new Solver({ board: board(spot.board), pot: spot.pot, stack: spot.stack, ranges: [parseClasses(spot.oop), parseClasses(spot.ip)], sizes: [[spot.size], [spot.size]], maxAggression: 2, algorithm: 'dcfr', sumStreets: 3 });
  s.run(150);
  const { node, reach } = s.walk([0, 0]); // check, check: the river is next
  for (const k of [0, 7]) {
    const card = node.reps[k];
    const ro = reach[1].slice();
    for (const j of s.withCard[1][card]) ro[j] = 0;
    const v = s.evaluate(node.children[k], 0, ro, 'avg');
    let full = 0;
    for (let i = 0; i < s.n[0]; i++) if (s.cardsOf[0][2 * i] !== card && s.cardsOf[0][2 * i + 1] !== card) full += reach[0][i] * v[i];
    const r = [0, 1].map((p) => {
      const out = new Float64Array(1326);
      s.hands[p].forEach((h, i) => (out[h] = reach[p][i]));
      return out;
    });
    const ind = new Solver({ board: [...s.board, card], pot: spot.pot, stack: spot.stack, ranges: r, sizes: [[spot.size], [spot.size]], maxAggression: 2, algorithm: 'dcfr' });
    ind.run(300);
    const vi = ind.evaluate(ind.root, 0, ind.weights[1], 'avg');
    const indTot = ind.weights[0].reduce((x, w, i) => x + w * vi[i], 0);
    close(full / indTot, 1, 0.002, `river ${k} subgame value`);
  }
});

test('profile tendencies move probability the right way', () => {
  const types = ['fold', 'call', 'raise'];
  const casual = skew('casual', types, [0.5, 0.3, 0.2], 0.4);
  assert.ok(casual[0] < 0.5 && casual[1] > 0.3);
  const nit = skew('omc', types, [0.2, 0.6, 0.2], 0.3);
  assert.ok(nit[0] > 0.5 && nit[2] === 0);
  const maniac = skew('tilted', ['check', 'bet', 'bet'], [0.6, 0.2, 0.2], 0.5);
  assert.ok(maniac[0] < 0.6 && maniac[2] > 0.2);
  for (const p of [casual, nit, maniac]) close(p.reduce((a, b) => a + b), 1, 1e-9, 'sums to 1');
});

console.log(`${passed} solver tests passed`);
