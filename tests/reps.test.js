// Range reps and spaced repetition (plain Node): `npm test`.
import assert from 'assert';
import fs from 'fs';
import { loadRanges } from '../js/profiles.js';
import { generateScenario, playPreflop, headsUpVillain, flopRanges, flopSizesFor, mulberry32 } from '../js/scenario.js';
import { solveSpot, loadSolution, comboEVs, handCombo } from '../js/bank.js';
import { repNodes, dealHand, gradeRep, RepScheduler, BOX_GAPS } from '../js/reps.js';

loadRanges(fs.readFileSync(new URL('../data/ranges.csv', import.meta.url), 'utf8'));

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

console.log(`${passed} reps tests passed`);
