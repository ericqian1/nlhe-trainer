// Trainee history and leak profile (plain Node): `npm test`.
import assert from 'assert';
import { leakProfile, focusWeight, leakSpecs, profileMarkdown, situationOf, actionKind, handFacetsOn } from '../js/leaks.js';
import { validateSpec } from '../js/spec.js';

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

console.log(`${passed} leaks tests passed`);
