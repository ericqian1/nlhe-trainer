// Taxonomy, spec/plan validation and coverage checks (plain Node): `npm test`.
import assert from 'assert';
import { lookup } from '../js/profiles.js';
import fs from 'fs';
import { loadCharts } from '../js/profiles.js';
import { flopFacets, heroHandFacets, turnFacet, scenarioFacets, validateFacets, DIMENSIONS } from '../js/taxonomy.js';
import { generateScenario, playPreflop, headsUpVillain, lineProblems } from '../js/scenario.js';
import { validateSpec, expandPlan } from '../js/spec.js';
import { coverage, suggestSpecs, targets } from '../js/coverage.js';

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

test('flop facets', () => {
  assert.deepStrictEqual(flopFacets(['Kh', '7h', '2h']), { suits: 'monotone', pairing: 'unpaired', highCard: 'K', connectivity: 'disconnected' });
  assert.deepStrictEqual(flopFacets(['9s', '8d', '7c']), { suits: 'rainbow', pairing: 'unpaired', highCard: '9-', connectivity: 'connected' });
  assert.deepStrictEqual(flopFacets(['Ks', 'Kd', '4d']), { suits: 'two-tone', pairing: 'paired', highCard: 'K', connectivity: 'disconnected' });
  assert.strictEqual(flopFacets(['As', '2d', '3c']).connectivity, 'connected', 'wheel');
  assert.strictEqual(flopFacets(['Qs', 'Td', '4c']).connectivity, 'gapped');
  assert.strictEqual(flopFacets(['5s', '5d', '5c']).pairing, 'trips');
});

test('hero hand classes', () => {
  const hh = (hole, board) => heroHandFacets(hole, board).heroHand;
  assert.strictEqual(hh(['Ah', 'Kh'], ['Qh', 'Jh', '2c']), 'combo-draw');
  assert.strictEqual(hh(['9c', '8c'], ['7d', '6s', '2h']), 'oesd');
  assert.strictEqual(hh(['Ac', 'Qd'], ['Jh', 'Tc', '2d']), 'gutshot');
  assert.strictEqual(hh(['Ts', 'Td'], ['9c', '5d', '2h']), 'overpair');
  assert.strictEqual(hh(['5s', '5d'], ['5c', 'Kd', '2h']), 'set');
  assert.strictEqual(hh(['Kd', '7c'], ['Kh', '7s', '2h']), 'two-pair');
  assert.strictEqual(hh(['Kd', 'Qc'], ['Kh', '7s', '2h']), 'top-pair');
  assert.strictEqual(hh(['8d', '7d'], ['Kh', '7s', '2h']), 'middle-pair');
  assert.strictEqual(hh(['2d', '3d'], ['Kh', '7s', '2h']), 'weak-pair');
  assert.strictEqual(hh(['Ad', 'Qd'], ['Jh', '7s', '2h']), 'overcards');
  assert.strictEqual(hh(['4d', '3c'], ['Kh', '9s', '8h']), 'air');
  assert.strictEqual(hh(['Kd', '2c'], ['Kh', 'Ks', '8h']), 'trips');
  assert.strictEqual(hh(['9d', '8d'], ['7h', '6s', '5h']), 'straight+');
  assert.strictEqual(heroHandFacets(['Ah', '5h'], ['Kh', '7h', '5d']).heroDraw, 'flush', 'pair + flush draw');
  assert.strictEqual(heroHandFacets(['Ah', '5h'], ['Kh', '7h', '5d']).heroHand, 'weak-pair');
});

test('turn facets', () => {
  assert.strictEqual(turnFacet(['Kh', '7s', '2h'], '7d'), 'pairs-board');
  assert.strictEqual(turnFacet(['Kh', '7s', '2h'], '9h'), 'flush-completes');
  assert.strictEqual(turnFacet(['Kh', '7s', '2c'], 'Ad'), 'overcard');
  assert.strictEqual(turnFacet(['Kh', '7s', '2c'], '3d'), 'brick');
  assert.strictEqual(turnFacet(['9h', '6s', '2c'], '7d'), 'straight-card');
  assert.strictEqual(flopFacets(['Ah', '7h', '2h']).connectivity, 'gapped', 'A2 counts as close (wheel)');
});

test('generated scenarios have valid facets and honour `require`', () => {
  const reqs = [
    { pot: '3BP', require: { role: 'caller', suits: 'monotone' } },
    { pot: 'SRP', require: { heroHand: ['flush-draw', 'combo-draw'] } },
    { pot: '4BP', require: { pairing: 'paired', role: 'aggressor' } },
    { pot: 'SRP', require: { matchup: 'LPvBB', highCard: 'A' } },
  ];
  for (const [i, spec] of reqs.entries()) {
    const scn = generateScenario({ profile: 'pro', stackBB: 100, seed: 50 + i, ...spec });
    const f = scenarioFacets(scn);
    assert.deepStrictEqual(validateFacets(f), []);
    for (const [k, v] of Object.entries(spec.require)) assert.ok([].concat(v).includes(f[k]), `${k}=${f[k]} wanted ${v}`);
    const again = generateScenario({ profile: 'pro', stackBB: 100, seed: 50 + i, ...spec });
    assert.strictEqual(again.id, scn.id, 'deterministic');
  }
});

test('solvedLine: every preflop decision is a play of an exact solved chart', () => {
  const specs = [{ pot: 'SRP', profile: 'casual' }, { pot: '3BP', profile: 'pro' }, { pot: '4BP', profile: 'tilted' }, { pot: 'LIMP', profile: 'casual' }];
  for (const [i, spec] of specs.entries()) {
    const scn = generateScenario({ stackBB: 200, seed: 90 + i, solvedLine: true, ...spec });
    const { s } = playPreflop(scn);
    const v = headsUpVillain(s);
    assert.deepStrictEqual(lineProblems(s, v, scn.heroLine, { solved: true }), []);
    for (const d of s.decisions.filter((x) => x.idx === s.heroIdx || spec.profile === 'pro' && x.idx === v)) assert.ok(lookup('pro', d.ctx).ev, d.ctx.kind);
    // The same hand with its last action turned into a shove is not what the charts play.
    const last = scn.heroLine.length - 1;
    const g = lineProblems(s, v, scn.heroLine.map((x, k) => (k === last ? { action: 'raise', raiseTo: 399 } : x)));
    assert.ok(g.length, `${scn.id}: a 200bb shove passes`);
  }
  assert.ok(validateSpec({ pot: 'SRP', heroIP: true, stackBB: 100, profile: 'pro', seed: 1, solvedLine: 'yes' }).length);
});

test('spec and plan validation', () => {
  const ok = { pot: 'SRP', heroIP: true, stackBB: 100, profile: 'pro', seed: 1 };
  assert.deepStrictEqual(validateSpec(ok), []);
  assert.ok(validateSpec({ ...ok, pot: 'XX' }).length);
  assert.ok(validateSpec({ ...ok, require: { suits: 'purple' } }).length);
  assert.ok(validateSpec({ ...ok, require: { potType: '3BP' } }).length, 'contradiction');
  assert.ok(validateSpec({ ...ok, flop: ['Ah', 'Ah', '2c'] }).length);
  assert.ok(validateSpec({ ...ok, bogus: 1 }).length);
  const plan = expandPlan({ name: 'x', sweep: { axes: { pot: ['SRP', '3BP'], heroIP: [true, false] }, count: 2, seed: 100 } });
  assert.strictEqual(plan.specs.length, 8);
  assert.strictEqual(new Set(plan.specs.map((s) => s.seed)).size, 8);
  assert.throws(() => expandPlan({ name: 'x', specs: [{ pot: 'SRP', stackBB: 150 }] }), /stackBB/);
  assert.throws(() => expandPlan({ name: 'x', specs: [ok], solve: { target: 0.05 } }), /target/);
  for (const f of fs.readdirSync(new URL('../plans/', import.meta.url)).filter((x) => x.endsWith('.json'))) {
    expandPlan(JSON.parse(fs.readFileSync(new URL(`../plans/${f}`, import.meta.url), 'utf8')));
  }
});

test('coverage targets use valid facets and suggestions are valid specs', () => {
  for (const t of targets()) if (t.spec.require) assert.deepStrictEqual(validateFacets(t.spec.require, { partial: true }), [], t.key);
  const rows = coverage([]);
  assert.ok(rows.every((r) => r.gap === r.need));
  const specs = suggestSpecs(rows, 40);
  assert.strictEqual(specs.length, 40);
  for (const s of specs) assert.deepStrictEqual(validateSpec(s), [], JSON.stringify(s));
  assert.ok(Object.keys(DIMENSIONS).length >= 14);
});

console.log(`${passed} taxonomy tests passed`);
