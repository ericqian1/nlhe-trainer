// Scenario specs and plans: the reproducible input of the bank builder.
//
// A spec asks the generator for one scenario:
//   { pot: 'LIMP'|'SRP'|'3BP'|'4BP', heroIP: true|false|null, stackBB: 100|200|400|800,
//     format?: 'cash-100' | 'mtt-50' | ... (js/formats.js; default: live at stackBB; it sets stackBB),
//     profile: 'pro'|'casual'|'omc'|'tilted', seed: integer,
//     texture?: legacy tag (scenario.js TEXTURES), flop?: ['Ah','Kd','2c'],
//     solvedLine?: true (only preflop lines read from the solved charts, scenario.js#lineProblems),
//     require?: { <taxonomy dimension>: value | [values] }, note?: string }
// The same spec always yields the same scenario (seeded generator).
//
// A plan (plans/*.json) is a list of specs plus solve settings:
//   { name, description?, solve?: { target, maxIterations },
//     defaults?: <partial spec>, specs?: [<spec>...],
//     sweep?: { axes: { <spec field>: [values...] }, count?: n, seed: integer } }
// `expandPlan` turns it into a flat, deterministic list of full specs.

import { DIMENSIONS, validateFacets } from './taxonomy.js';
import { TEXTURES } from './scenario.js';
import { FORMATS } from './formats.js';

const POTS = ['LIMP', 'SRP', '3BP', '4BP'];
const PROFILES = ['pro', 'casual', 'omc', 'tilted'];
const CARD = /^[2-9TJQKA][shdc]$/;
const SPEC_FIELDS = ['pot', 'heroIP', 'stackBB', 'format', 'profile', 'seed', 'texture', 'flop', 'require', 'solvedLine', 'note'];

export const DEFAULT_SOLVE = { target: 0.005, maxIterations: 400 };

export function validateSpec(spec) {
  const errs = [];
  for (const k of Object.keys(spec)) if (!SPEC_FIELDS.includes(k)) errs.push(`unknown field "${k}"`);
  if (!POTS.includes(spec.pot)) errs.push(`pot must be one of ${POTS.join(', ')}`);
  if (![true, false, null, undefined].includes(spec.heroIP)) errs.push('heroIP must be true, false or null');
  const format = FORMATS[spec.format || `live-${spec.stackBB}`];
  if (spec.format && (!format || format.icm)) errs.push(`format must be one of ${Object.values(FORMATS).filter((f) => !f.icm).map((f) => f.id).join(', ')}`);
  else if (!format) errs.push('stackBB must be 100, 200, 400 or 800');
  else if (spec.stackBB !== format.stack) errs.push(`stackBB must be ${format.stack} in ${format.id}`);
  if (!PROFILES.includes(spec.profile)) errs.push(`profile must be one of ${PROFILES.join(', ')}`);
  if (!Number.isInteger(spec.seed) || spec.seed < 0) errs.push('seed must be a non-negative integer');
  if (spec.solvedLine != null && typeof spec.solvedLine !== 'boolean') errs.push('solvedLine must be true or false');
  if (spec.texture != null && !TEXTURES.includes(spec.texture)) errs.push(`texture must be one of ${TEXTURES.join(', ')}`);
  if (spec.flop != null) {
    if (!Array.isArray(spec.flop) || spec.flop.length !== 3 || !spec.flop.every((c) => CARD.test(c)) || new Set(spec.flop).size !== 3) errs.push('flop must be 3 distinct cards like "Ah"');
  }
  if (spec.require != null) {
    errs.push(...validateFacets(spec.require, { partial: true }).map((e) => `require: ${e}`));
    for (const [k, v] of Object.entries(spec.require)) {
      // Fields that already have a spec field must not contradict it.
      if (k === 'potType' && ![].concat(v).includes(spec.pot)) errs.push('require.potType contradicts pot');
      if (k === 'stack' && ![].concat(v).includes(`${spec.stackBB}bb`)) errs.push('require.stack contradicts stackBB');
    }
  }
  return errs;
}

function cartesian(axes) {
  return Object.entries(axes).reduce((acc, [k, vals]) => acc.flatMap((o) => vals.map((v) => ({ ...o, [k]: v }))), [{}]);
}

// Flat list of validated specs. Throws with every problem listed.
export function expandPlan(plan) {
  const errs = [];
  if (!plan || typeof plan.name !== 'string') errs.push('plan.name is required');
  const defaults = { heroIP: null, stackBB: 100, profile: 'pro', ...(plan.defaults || {}) };
  const withStack = (s) => (FORMATS[s.format] ? { ...s, stackBB: FORMATS[s.format].stack } : s);
  const specs = [];
  (plan.specs || []).forEach((s, i) => specs.push(withStack({ ...defaults, seed: (plan.seed ?? 1) + i, ...s })));
  if (plan.sweep) {
    const { axes = {}, count = 1, seed } = plan.sweep;
    if (!Number.isInteger(seed)) errs.push('sweep.seed must be an integer');
    let k = 0;
    for (const combo of cartesian(axes)) {
      for (let c = 0; c < count; c++) specs.push(withStack({ ...defaults, ...combo, seed: seed + k++ }));
    }
  }
  if (!specs.length) errs.push('plan has no specs (give specs or sweep)');
  specs.forEach((s, i) => validateSpec(s).forEach((e) => errs.push(`spec ${i}: ${e}`)));
  const solve = { ...DEFAULT_SOLVE, ...(plan.solve || {}) };
  if (!(solve.target > 0 && solve.target <= 0.02)) errs.push('solve.target must be in (0, 0.02] (fraction of the pot); bank standard is 0.005');
  if (errs.length) throw new Error(`Invalid plan:\n  ${errs.join('\n  ')}`);
  return { name: plan.name, solve, specs };
}

// Stable key of a spec (for de-duplication and logs).
export const specKey = (s) => JSON.stringify(SPEC_FIELDS.filter((k) => k !== 'note' && s[k] != null).map((k) => [k, s[k]]));

export { DIMENSIONS };
