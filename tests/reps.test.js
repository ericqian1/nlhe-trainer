// Range reps and spaced repetition (plain Node): `npm test`.
import assert from 'assert';
import fs from 'fs';
import { loadCharts } from '../js/profiles.js';
import { generateScenario, playPreflop, headsUpVillain, flopRanges, flopSizesFor, mulberry32 } from '../js/scenario.js';
import { solveSpot, loadSolution, comboEVs, handCombo, settle } from '../js/bank.js';
import { repNodes, dealHand, gradeRep, RepScheduler, BOX_GAPS, pickRepEntry, DealCycle, AGAIN_GAPS } from '../js/reps.js';

loadCharts((f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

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

// A small 4-bet pot, solved fresh (a second or two).
const scn = generateScenario({ profile: 'casual', pot: '4BP', stackBB: 100, seed: 3 });
const { s } = playPreflop(scn);
const r = flopRanges(s, headsUpVillain(s));
const heroP = scn.heroIP ? 1 : 0;
const spot = {
  board: scn.board.slice(0, 3), nextCards: [scn.board[3]], pot: scn.pot, stack: Math.min(scn.stacks.hero, scn.stacks.villain),
  ranges: heroP === 0 ? [r.hero, r.villain] : [r.villain, r.hero], heroP, profile: scn.profile,
  heroCards: scn.hero, villainCards: scn.villain, flopSizes: flopSizesFor(scn.potType),
};
const { out } = solveSpot(spot, { target: 0.005, maxIterations: 300 });
const sol = loadSolution(JSON.parse(JSON.stringify(out)));

test('per-hand EVs match the scenario hand EVs', () => {
  assert.strictEqual(out.format, 3);
  const combo = handCombo(scn.hero);
  let n = 0;
  for (const node of sol.nodes.filter((x) => x.evh)) {
    const evs = comboEVs(sol, node, combo);
    if (!evs) continue;
    evs.forEach((v, a) => assert.ok(Math.abs(v - node.ev[a]) <= 0.03, `ev ${v} vs ${node.ev[a]}`));
    if (node.xev) comboEVs(sol, node, combo, true).forEach((v, a) => assert.ok(Math.abs(v - node.xev[a]) <= 0.03));
    n++;
  }
  assert.ok(n > 0, 'some node has the hero hand');
});

test('rep nodes, dealing and grading', () => {
  const reps = repNodes(sol);
  assert.ok(reps.length > 0);
  for (const rep of reps) {
    assert.strictEqual(sol.nodes[rep.idx].p, heroP);
    assert.ok(rep.weight > 0 && rep.weight <= 1);
  }
  const rng = mulberry32(9);
  for (let k = 0; k < 50; k++) {
    const rep = reps[k % reps.length];
    const hand = dealHand(sol, rep, rng, [scn.board[3]]);
    assert.ok(hand && !hand.cards.includes(scn.board[3]));
    assert.ok(!hand.cards.some((c) => scn.board.slice(0, 3).includes(c)));
    const node = sol.nodes[rep.idx];
    const g = gradeRep(sol, rep, hand.combo, 0);
    assert.strictEqual(g.ev.length, node.t.length);
    assert.ok(!node.locked[g.best], 'a locked size never sets the bar');
    const best = gradeRep(sol, rep, hand.combo, g.best);
    assert.strictEqual(best.grade, 'Best');
    assert.ok(g.loss >= -1e-9);
    const lk = node.locked.findIndex(Boolean);
    if (lk >= 0) assert.strictEqual(gradeRep(sol, rep, hand.combo, lk).grade, 'Off-solution', 'a locked size is never graded Best');
  }
});

test('frequencies that contradict the EVs are taken from the EVs', () => {
  const free = [false, false, false];
  assert.strictEqual(settle([0.6, 0.4, 0], [0, 2, -5], free, 100), null, 'a mix within 3% of the pot stays');
  assert.strictEqual(settle([0.05, 0.95, 0], [0, 20, -5], free, 100), null, 'so do traces of a bad action');
  assert.deepStrictEqual(settle([0.66, 0.34, 0], [0, 20, -5], free, 100), [0, 1, 0]);
  assert.deepStrictEqual(settle([0.4, 0.15, 0.45], [19, 20, -5], free, 100).map((x) => +x.toFixed(2)), [0.73, 0.27, 0]);
  assert.deepStrictEqual(settle([1, 0, 0], [0, 20, 90], [false, false, true], 100), [0, 1, 0], 'a locked size is no reference');
});

test('no bank flop hand shows an action that its EVs call a mistake', () => {
  const dir = new URL('../data/bank/', import.meta.url);
  let fixed = 0;
  let hands = 0;
  for (const e of JSON.parse(fs.readFileSync(new URL('index.json', dir), 'utf8')).scenarios.filter((_, k) => k % 8 === 0)) {
    const { flop } = JSON.parse(fs.readFileSync(new URL(e.file, dir), 'utf8'));
    const [raw, shown] = [loadSolution(flop, { raw: true }), loadSolution(flop)];
    shown.nodes.forEach((n, x) => {
      if (!n.evh) return;
      const N = shown.hands[n.p].length;
      const pot = shown.pot + n.c[0] + n.c[1];
      for (let i = 0; i < N; i++) {
        const at = (arr) => n.t.map((_, a) => arr[a * N + i]);
        const [p, q, ev] = [at(n.strat), at(raw.nodes[x].strat), at(n.evh)];
        if (ev.some(Number.isNaN)) continue;
        hands++;
        const top = Math.max(...ev.filter((_, a) => !n.locked[a]));
        p.forEach((f, a) => assert.ok(n.locked[a] || f < 0.1 || top - ev[a] <= 0.03 * pot + 1e-6, `${e.file} node ${x}`));
        assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-3);
        if (n.unsettled[i]) fixed++;
        else assert.deepStrictEqual(p, q, 'other hands keep the solved mix');
      }
    });
  }
  assert.ok(fixed > 0 && fixed < hands / 4, `${fixed} of ${hands} corrected`);
});

test('spaced repetition', () => {
  let saved = null;
  const S = new RepScheduler({ get: () => saved, set: (v) => (saved = JSON.parse(JSON.stringify(v))) });
  S.record('a#0', 5, 'Best', 0);
  assert.strictEqual(S.state.spots['a#0'].box, 1);
  assert.strictEqual(S.state.spots['a#0'].due, 1 + BOX_GAPS[1]);
  S.record('b#0', 7, 'Mistake', 3);
  assert.strictEqual(S.state.spots['b#0'].box, 0);
  assert.strictEqual(S.dueRetry(), null, 'retry not due yet');
  for (let k = 0; k < 4; k++) S.record(`c#${k}`, 1, 'Good', 0);
  assert.deepStrictEqual(S.dueRetry() && [S.dueRetry().key, S.dueRetry().combo], ['b#0', 7]);
  assert.strictEqual(S.rank(['a#0', 'b#0', 'z#9'])[0], 'b#0', 'overdue miss first');
  S.record('b#0', 7, 'Best', 0);
  assert.strictEqual(S.dueRetry(), null, 'fixed retry is cleared');
  S.record('d#0', 3, 'Mistake', 1);
  for (let k = 0; k < 4; k++) S.record(`e#${k}`, 1, 'Good', 0);
  S.record('d#0', 3, 'Mistake', 1);
  assert.ok(!S.state.retry.some((r) => r.key === 'd#0'), 'a missed retry is not queued again');
  const T = new RepScheduler({ get: () => saved, set: () => {} });
  assert.strictEqual(T.state.n, S.state.n, 'persists');
});

test('stale spots are pruned after a re-solve', () => {
  const S = new RepScheduler(null);
  S.record('x#3', 1, 'Mistake', 2);
  S.record('x#9', 1, 'Good', 0);
  S.record('y#3', 1, 'Mistake', 2);
  S.prune('x', [9, 12]);
  assert.deepStrictEqual(Object.keys(S.state.spots).sort(), ['x#9', 'y#3']);
  assert.ok(!S.state.retry.some((r) => r.key === 'x#3'));
  assert.ok(S.state.retry.some((r) => r.key === 'y#3'), 'other scenarios untouched');
});

test('rep scenario choice: fresh and reviews alternate, no immediate repeat', () => {
  const S = new RepScheduler(null);
  const list = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const rng = mulberry32(4);
  // Nothing seen: always a fresh scenario.
  assert.strictEqual(pickRepEntry(list, S, { rng }).review, false);
  S.record('a#0', 1, 'Mistake', 1);
  S.record('b#0', 1, 'Best', 0);
  S.record('x#0', 1, 'Best', 0); // a#0 due again (box 0, gap 2)
  assert.ok(S.isDue('a#0'));
  let p = pickRepEntry(list, S, { lastWasReview: false, rng });
  assert.deepStrictEqual([p.entry.id, p.review], ['a', true], 'a due review comes first');
  p = pickRepEntry(list, S, { lastWasReview: true, rng });
  assert.ok(['c', 'd'].includes(p.entry.id), 'after a review, a fresh scenario');
  p = pickRepEntry(list, S, { lastWasReview: false, lastId: 'a', rng });
  assert.notStrictEqual(p.entry.id, 'a', 'never the same scenario twice in a row when there is another');
  // Everything seen, nothing due: the scenario due soonest.
  const T = new RepScheduler(null);
  for (const id of ['a', 'b', 'c', 'd']) T.record(`${id}#0`, 1, 'Best', 0);
  T.state.spots['c#0'].due = T.state.n + 1;
  assert.strictEqual(pickRepEntry(list, T, { rng }).entry.id, 'c');
  assert.strictEqual(pickRepEntry([], T, { rng }), null);
  // Focus weight picks inside the pool.
  const U = new RepScheduler(null);
  const counts = { a: 0, b: 0, c: 0, d: 0 };
  for (let k = 0; k < 400; k++) counts[pickRepEntry(list, U, { rng, weight: (e) => (e.id === 'd' ? 10 : 1) }).entry.id]++;
  assert.ok(counts.d > 250, `focus weight respected ${JSON.stringify(counts)}`);
});

test('full-hand deal cycle: each scenario once per cycle, misses come back', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const C = new DealCycle(mulberry32(7));
  const first = ids.map(() => C.next(ids));
  assert.deepStrictEqual(first.slice().sort(), ids, 'every scenario once before any repeats');
  let prev = first[first.length - 1];
  for (let k = 0; k < 60; k++) {
    const id = C.next(ids);
    assert.notStrictEqual(id, prev, 'no back-to-back repeat');
    prev = id;
  }
  const D = new DealCycle(mulberry32(8));
  const x = D.next(ids);
  D.again(x);
  const order = Array.from({ length: 20 }, () => D.next(ids));
  const at = order.map((id, i) => (id === x ? i + 1 : -1)).filter((i) => i > 0);
  assert.strictEqual(at[0], AGAIN_GAPS[0] + 1, `a missed scenario comes back after ${AGAIN_GAPS[0]} other hands`);
  D.again(x);
  D.again(x); // capped
  const more = Array.from({ length: 30 }, () => D.next(ids));
  assert.strictEqual(new DealCycle().again('q') ?? 'ok', 'ok');
  const replays = Object.values(D.replays)[0];
  assert.strictEqual(replays, AGAIN_GAPS.length, 'at most AGAIN_GAPS.length replays');
  assert.ok(more.length === 30);
  // Focus mode still serves due misses first.
  const G = new DealCycle(mulberry32(3));
  const y = G.next(ids, () => 1);
  G.again(y);
  const fseq = Array.from({ length: AGAIN_GAPS[0] + 1 }, () => G.next(ids, (id) => (id === y ? 0.0001 : 1)));
  assert.strictEqual(fseq[AGAIN_GAPS[0]], y, 'focus mode honours misses');
  // Narrowing the filters keeps to the new set.
  const sub = ['b', 'c'];
  for (let k = 0; k < 6; k++) assert.ok(sub.includes(D.next(sub)));
  assert.strictEqual(new DealCycle().next([]), null);
  assert.strictEqual(new DealCycle().next(['solo']), 'solo');
  // Focus mode avoids the last few scenarios.
  const F = new DealCycle(mulberry32(9));
  const seq = Array.from({ length: 30 }, () => F.next(ids, (id) => (id === 'a' ? 20 : 1)));
  for (let i = 1; i < seq.length; i++) assert.notStrictEqual(seq[i], seq[i - 1]);
  assert.ok(seq.filter((id) => id === 'a').length >= 8, 'focus still oversamples the leak');
});

console.log(`${passed} reps tests passed`);
