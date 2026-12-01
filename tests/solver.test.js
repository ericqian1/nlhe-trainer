// Solver checks against known equilibria and invariants (plain Node): `npm test`.
import assert from 'assert';
import { Solver, comboOf, cardToId, BET_SIZES } from '../js/solver.js';
import { skew } from '../js/tendencies.js';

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
