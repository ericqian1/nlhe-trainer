// Coverage of the scenario bank against the taxonomy (taxonomy.js): which
// kinds of spots the bank has, which are missing, and specs that would fill
// the gaps. Pure functions over index entries ({ facets, ... });
// scripts/coverage.mjs does the file IO and writes docs/coverage.md.
//
// Targets are deliberately explicit: edit TARGETS to change what "covered"
// means, then run `npm run coverage`.

import { DIMENSIONS } from './taxonomy.js';

const HAND_BUCKETS = {
  'strong (two pair+)': ['straight+', 'set', 'trips', 'two-pair'],
  'top pair / overpair': ['overpair', 'top-pair'],
  'middle / weak pair': ['middle-pair', 'weak-pair'],
  draw: ['combo-draw', 'flush-draw', 'oesd', 'gutshot'],
  'overcards / air': ['overcards', 'air'],
};

const POSTFLOP_POTS = ['SRP', '3BP', '4BP'];
const CORE_MATCHUPS = {
  SRP: ['LPvBB', 'SBvBB', 'EPvBB', 'MPvBB', 'LPvSB', 'EPvLP', 'MPvLP', 'LPvLP'],
  '3BP': ['BBvLP', 'SBvLP', 'BBvSB', 'LPvMP', 'LPvEP', 'BBvEP', 'SBvEP', 'MPvEP'],
  // No BB or SB 4-bets: against a late 3-bet that is nearly always a cold 4-bet, too rare to plan for.
  '4BP': ['LPvBB', 'MPvLP', 'EPvLP', 'LPvSB'],
};

// Each target: { group, key, label, need, match(facets) -> bool, spec: partial spec that targets it }
export function targets() {
  const T = [];
  // Core grid: pot x role x position x stack.
  for (const pot of [...POSTFLOP_POTS, 'LIMP']) {
    const roles = pot === 'LIMP' ? ['limper'] : ['aggressor', 'caller'];
    for (const role of roles) for (const position of ['IP', 'OOP']) for (const stack of ['100bb', '200bb']) {
      T.push({
        group: 'Core grid', key: `core:${pot}:${role}:${position}:${stack}`, label: `${pot} · hero ${role} · ${position} · ${stack}`, need: 2,
        match: (f) => f.potType === pot && f.role === role && f.position === position && f.stack === stack,
        spec: { pot, heroIP: position === 'IP', stackBB: parseInt(stack, 10), require: pot === 'LIMP' ? undefined : { role } },
      });
    }
  }
  // The big blind facing a small blind raise is also a caller in position: ask for the others apart.
  for (const stack of ['100bb', '200bb']) {
    const matchups = ['EPvMP', 'EPvLP', 'MPvLP', 'LPvLP'];
    T.push({
      group: 'Core grid', key: `core:SRP:cold-call:IP:${stack}`, label: `SRP · hero calls an open in position · ${stack}`, need: 2,
      match: (f) => f.potType === 'SRP' && f.role === 'caller' && f.position === 'IP' && f.stack === stack && matchups.includes(f.matchup),
      spec: { pot: 'SRP', heroIP: true, stackBB: parseInt(stack, 10), require: { role: 'caller', matchup: matchups } },
    });
  }
  // Flop textures per pot type.
  for (const pot of POSTFLOP_POTS) {
    for (const dim of ['suits', 'pairing', 'highCard', 'connectivity']) {
      for (const value of DIMENSIONS[dim].values) {
        const need = dim === 'pairing' && value === 'trips' ? 1 : 2;
        T.push({
          group: `Flop texture · ${pot}`, key: `flop:${pot}:${dim}:${value}`, label: `${pot} · ${dim} ${value}`, need,
          match: (f) => f.potType === pot && f[dim] === value,
          spec: { pot, require: { [dim]: value } },
        });
      }
    }
  }
  // Hero hand strength per pot type.
  for (const pot of POSTFLOP_POTS) {
    for (const [bucket, values] of Object.entries(HAND_BUCKETS)) {
      T.push({
        group: `Hero hand · ${pot}`, key: `hand:${pot}:${bucket}`, label: `${pot} · ${bucket}`, need: 2,
        match: (f) => f.potType === pot && values.includes(f.heroHand),
        spec: { pot, require: { heroHand: values } },
      });
    }
  }
  // Position matchups.
  for (const pot of POSTFLOP_POTS) {
    for (const m of CORE_MATCHUPS[pot]) {
      T.push({
        group: `Matchup · ${pot}`, key: `matchup:${pot}:${m}`, label: `${pot} · ${m}`, need: 1,
        match: (f) => f.potType === pot && f.matchup === m,
        spec: { pot, require: { matchup: m } },
      });
    }
  }
  // Villain profiles per pot type.
  for (const pot of [...POSTFLOP_POTS, 'LIMP']) {
    for (const profile of DIMENSIONS.profile.values) {
      T.push({
        group: 'Villain profile', key: `profile:${pot}:${profile}`, label: `${pot} · vs ${profile}`, need: pot === 'LIMP' && profile !== 'casual' ? 0 : 1,
        match: (f) => f.potType === pot && f.profile === profile,
        spec: { pot, profile },
      });
    }
  }
  // Turn cards and SPR, overall.
  for (const value of DIMENSIONS.turn.values) {
    T.push({ group: 'Turn card', key: `turn:${value}`, label: `turn ${value}`, need: 3, match: (f) => f.turn === value, spec: { pot: 'SRP', require: { turn: value } } });
  }
  for (const value of DIMENSIONS.spr.values) {
    T.push({ group: 'SPR', key: `spr:${value}`, label: `SPR ${value}`, need: 2, match: (f) => f.spr === value, spec: { pot: value === '<2' ? '4BP' : value === '8+' ? 'SRP' : '3BP', require: { spr: value } } });
  }
  return T.filter((t) => t.need > 0);
}

// [{ ...target, have, gap }] for the bank entries.
export function coverage(entries) {
  return targets().map((t) => {
    const have = entries.filter((e) => t.match(e.facets)).length;
    return { ...t, have, gap: Math.max(0, t.need - have) };
  });
}

// Deterministic 32-bit hash for seeds.
function hash(str) {
  let x = 2166136261;
  for (let i = 0; i < str.length; i++) x = Math.imul(x ^ str.charCodeAt(i), 16777619);
  return x >>> 0;
}

// Specs that fill the biggest gaps first (core grid, then the rest), at most n.
// Each spec targets one gap; one solved scenario can close several gaps.
export function suggestSpecs(rows, n = 10) {
  const order = (r) => (r.group === 'Core grid' ? 0 : 1);
  const gaps = rows.filter((r) => r.gap > 0).sort((a, b) => order(a) - order(b) || b.gap - a.gap || a.key.localeCompare(b.key));
  const profiles = DIMENSIONS.profile.values;
  const out = [];
  for (const g of gaps) {
    for (let k = 0; k < g.gap && out.length < n; k++) {
      const h = hash(`${g.key}#${g.have + k}`);
      const spec = {
        pot: g.spec.pot,
        heroIP: g.spec.heroIP ?? null,
        stackBB: g.spec.stackBB ?? (h & 1 ? 200 : 100),
        profile: g.spec.profile ?? (g.spec.pot === 'LIMP' ? 'casual' : profiles[(h >>> 1) % profiles.length]),
        solvedLine: true,
        seed: h % 1e9,
        note: `fills ${g.key}`,
      };
      if (g.spec.require) spec.require = g.spec.require;
      out.push(spec);
    }
    if (out.length >= n) break;
  }
  return out;
}

// Markdown report. Deterministic (no dates) so CI can check it is current.
export function coverageMarkdown(rows, entries) {
  const lines = [];
  const total = rows.reduce((a, r) => a + r.need, 0);
  const met = rows.reduce((a, r) => a + Math.min(r.have, r.need), 0);
  const open = rows.filter((r) => r.gap > 0);
  lines.push('# Scenario coverage');
  lines.push('');
  lines.push('<!-- Generated by `npm run coverage` from data/bank/index.json and js/coverage.js. Do not edit by hand; CI fails if stale. -->');
  lines.push('');
  const reps = entries.filter((e) => e.rangeDrill).length;
  lines.push(`${entries.length} scenarios (${reps} with range reps) · ${Math.round((100 * met) / total)}% of coverage targets met · ${open.length} of ${rows.length} targets open.`);
  lines.push('');
  lines.push('Fill gaps: `npm run coverage -- --suggest 12 --out plans/gaps.json`, check with `npm run bank -- --plan plans/gaps.json --dry-run`, then solve without `--dry-run`. Wide SRP and limped spots need 2-12 GB: build them on GitHub (the generate-scenarios skill).');
  lines.push('');
  const groups = [...new Set(rows.map((r) => r.group))];
  for (const g of groups) {
    const rs = rows.filter((r) => r.group === g);
    const gapN = rs.filter((r) => r.gap > 0).length;
    lines.push(`## ${g} (${rs.length - gapN}/${rs.length})`);
    lines.push('');
    lines.push('| Target | Have | Need |');
    lines.push('|---|---:|---:|');
    for (const r of rs) lines.push(`| ${r.gap > 0 ? '✗ ' : ''}${r.label} | ${r.have} | ${r.need} |`);
    lines.push('');
  }
  lines.push('## Facet counts');
  lines.push('');
  for (const dim of Object.keys(DIMENSIONS)) {
    const counts = DIMENSIONS[dim].values.map((v) => [v, entries.filter((e) => e.facets[dim] === v).length]).filter(([, n]) => n > 0);
    lines.push(`- **${dim}**: ${counts.map(([v, n]) => `${v} ${n}`).join(', ') || '—'}`);
  }
  lines.push('');
  return lines.join('\n');
}
