// Trainee history and leak profile (plain Node): `npm test`.
import assert from 'assert';
import fs from 'fs';
import { leakProfile, focusWeight, leakSpecs, profileMarkdown, situationOf, actionKind, handFacetsOn, preflopRecord } from '../js/leaks.js';
import { validateSpec } from '../js/spec.js';
import { mulberry32 } from '../js/scenario.js';
import { trimHistory } from '../js/history.js';
import { loadCharts } from '../js/profiles.js';
import { createHand, advance } from '../js/engine.js';
import { gradeDecision } from '../js/grade.js';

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

const rec = (i, facets, over) => ({ id: `r${i}`, t: `2026-12-02T10:${String(i % 60).padStart(2, '0')}:00Z`, mode: 'rep', street: 'flop', situation: 'facing-bet', chosen: 'call', best: 'call', loss: 0, lossPot: 0, grade: 'Best', facets, ...over });

test('leak profile finds the facet and pattern that cost the most', () => {
  const rs = [];
  for (let i = 0; i < 30; i++) rs.push(rec(i, { potType: 'SRP', suits: 'rainbow', heroHand: 'top-pair' }));
  // Monotone boards: folds that should continue.
  for (let i = 30; i < 45; i++) rs.push(rec(i, { potType: 'SRP', suits: 'monotone', heroHand: 'flush-draw' }, { chosen: 'fold', best: 'call', lossPot: 0.12, loss: 1.5, grade: 'Mistake' }));
  const p = leakProfile(rs);
  assert.strictEqual(p.decisions, 45);
  assert.ok(['suits', 'heroHand'].includes(p.facetLeaks[0].dim));
  assert.ok(p.facetLeaks.some((g) => g.dim === 'suits' && g.value === 'monotone'));
  assert.ok(!p.facetLeaks.some((g) => g.value === 'rainbow'), 'below-average facets are not leaks');
  assert.strictEqual(p.patterns[0].key, 'over-folds');
  assert.ok(focusWeight({ suits: 'monotone' }, p) > focusWeight({ suits: 'rainbow' }, p));
  for (const s of leakSpecs(p, 6)) assert.deepStrictEqual(validateSpec(s), [], JSON.stringify(s));
  assert.ok(profileMarkdown(p).includes('monotone'));
  assert.ok(profileMarkdown(p, { brief: true }).split('\n').length <= 4);
});

test('empty history', () => {
  const p = leakProfile([]);
  assert.strictEqual(p.decisions, 0);
  assert.strictEqual(focusWeight({ suits: 'monotone' }, p), 1);
  assert.deepStrictEqual(leakSpecs(p), []);
});

test('situations, action kinds and river hand facets', () => {
  assert.strictEqual(situationOf({ p: 0, c: [0, 0], ag: 0 }, false), 'first-to-act');
  assert.strictEqual(situationOf({ p: 1, c: [0, 0], ag: 0 }, true), 'vs-check');
  assert.strictEqual(situationOf({ p: 1, c: [20, 0], ag: 1 }, false), 'facing-bet');
  assert.strictEqual(situationOf({ p: 0, c: [20, 60], ag: 2 }, false), 'facing-raise');
  assert.strictEqual(actionKind(['fold', 'call', 'allin'], 2, true), 'raise');
  assert.strictEqual(actionKind(['check', 'bet', 'allin'], 2, false), 'bet');
  assert.deepStrictEqual(handFacetsOn(['Ah', '5h'], ['Kh', '7h', '2d', '9c', '3s']), { heroHand: 'air', heroDraw: 'none' });
  assert.strictEqual(handFacetsOn(['Ah', '5h'], ['Kh', '7h', '2d']).heroHand, 'flush-draw');
});

// Decisions on random bank spots, with a mistake rate per spot.
const bank = JSON.parse(fs.readFileSync(new URL('../data/bank/index.json', import.meta.url), 'utf8')).scenarios;
function play(n, rng, rate) {
  return Array.from({ length: n }, (_, i) => {
    const e = bank[Math.floor(rng() * bank.length)];
    const u = rng();
    const lossPot = rng() > rate(e.facets) ? 0 : u < 0.5 ? 0.02 : u < 0.8 ? 0.06 : 0.2;
    return rec(i, e.facets, { scenario: e.id, handCards: [`${i}`, ''], lossPot, loss: lossPot * 10, grade: lossPot > 0.08 ? 'Mistake' : lossPot > 0.03 ? 'Inaccuracy' : 'Best' });
  });
}

test('a player without a leak is rarely told of one; a real leak is found', () => {
  const rng = mulberry32(3);
  let told = 0;
  let found = 0;
  for (let k = 0; k < 60; k++) if (leakProfile(play(150, rng, () => 0.3)).facetLeaks.length) told++;
  assert.ok(told <= 13, `${told} of 60 players without a leak were told of one`);
  for (let k = 0; k < 20; k++) if (leakProfile(play(300, rng, (f) => (f.suits === 'monotone' ? 0.9 : 0.3))).facetLeaks.some((g) => g.value === 'monotone')) found++;
  assert.ok(found >= 18, `found in ${found} of 20`);
  assert.ok(/within luck/.test(profileMarkdown(leakProfile(play(20, rng, () => 0.3)))));
});

test('one missed hand, re-dealt many times, is not a leak', () => {
  const rs = play(60, mulberry32(5), () => 0);
  const miss = { ...rec(0, bank[0].facets), scenario: bank[0].id, node: 3, handCards: ['As', 'Kd'], lossPot: 0.3, grade: 'Mistake' };
  for (let k = 0; k < 8; k++) rs.push({ ...miss, id: `m${k}` });
  assert.deepStrictEqual(leakProfile(rs).facetLeaks, []);
});

test('off-solution sizes are counted but never averaged as perfect play', () => {
  const rs = [rec(1, {}, { lossPot: 0.1, loss: 1, grade: 'Mistake' }), rec(2, {}, { chosen: 'bet', grade: 'Off-solution' })];
  const p = leakProfile(rs);
  assert.strictEqual(p.decisions, 1);
  assert.strictEqual(p.offSolution, 1);
  assert.strictEqual(p.avgLossPot, 0.1);
  assert.ok(profileMarkdown(p, { brief: true }).includes("1 more used a size the solver didn't solve"));
});

test('preflop decisions become records with their own profile', () => {
  loadCharts((f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  const rng = mulberry32(11);
  const rs = [];
  for (let k = 0; rs.length < 200; k++) {
    const s = createHand({ button: k % 9, heroSeat: Math.floor(rng() * 9), seatProfiles: Array(9).fill('pro'), rng });
    const ctx = advance(s, rng);
    if (!ctx) continue;
    // Never folds the big blind; follows the chart elsewhere.
    const key = s.players[s.heroIdx].key;
    const chart = gradeDecision(ctx, key, 'fold');
    const action = ctx.pos === 'BB' && !ctx.checkOption ? 'call' : chart.best;
    const r = preflopRecord(ctx, key, action, gradeDecision(ctx, key, action, chart.target?.to));
    assert.ok(Number.isFinite(r.lossPot) && r.lossPot >= 0 && r.spot && r.pos === ctx.pos, JSON.stringify(r));
    rs.push({ id: `p${rs.length}`, t: '2026-12-26', ...r });
  }
  const p = leakProfile([...rs, rec(1, { suits: 'rainbow' })]);
  assert.strictEqual(p.decisions, 1, 'preflop stays out of the postflop numbers');
  assert.strictEqual(p.preflop.decisions, 200);
  assert.ok(p.preflop.leaks.some((g) => g.spot === 'BB vsOpen' || g.also.includes('BB vsOpen')), JSON.stringify(p.preflop.leaks));
  assert.ok(!p.preflop.leaks.some((g) => /^(UTG|LJ|HJ|CO|BTN|SB)/.test(g.spot)), JSON.stringify(p.preflop.leaks));
  assert.strictEqual(p.preflop.patterns[0].key, 'pre-too-loose');
  assert.ok(profileMarkdown(p).includes('Leak: BB'));
});

test('browser history keeps the newest of each kind', () => {
  const list = [...Array(5)].flatMap((_, i) => [{ id: `a${i}`, mode: 'rep' }, { id: `b${i}`, mode: 'pre' }, { id: `c${i}`, mode: 'pre' }]);
  assert.deepStrictEqual(trimHistory(list, { post: 3, pre: 2 }).map((r) => r.id), ['a2', 'a3', 'a4', 'b4', 'c4']);
});

console.log(`${passed} leaks tests passed`);
