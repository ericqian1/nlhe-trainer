// Trainee history and leak profile. Every graded postflop decision becomes a
// record; the profile groups records by taxonomy facets and by mistake
// pattern to find where this player loses the most EV. Pure functions, used
// by the app (localStorage + the local server's .trainer/history.jsonl) and
// by scripts/trainee-profile.mjs (writes .trainer/profile.md for the agent).
//
// Record: { id, t, mode: 'rep'|'hand', scenario, node, street, situation,
//   chosen, best, gto (solver probability of the chosen action), loss (bb),
//   lossPot (share of the pot), grade, hand: 'AKs', handCards: ['As','Kd'], facets: { ...scenario
//   facets, heroHand, heroDraw for the dealt hand on that street's board } }

import { heroHandFacets } from './taxonomy.js';

export const SITUATIONS = ['first-to-act', 'vs-check', 'facing-bet', 'facing-raise'];

// Kind of an action for mistake patterns.
export function actionKind(types, a, facing) {
  const t = types[a];
  if (t === 'allin') return facing ? 'raise' : 'bet';
  return t;
}

export function situationOf(node, lastWasCheck) {
  const facing = node.c[1 - node.p] > node.c[node.p];
  if (!facing) return lastWasCheck ? 'vs-check' : 'first-to-act';
  return node.ag >= 2 ? 'facing-raise' : 'facing-bet';
}

// Facets of the hero's hand on a board; draws don't count on the river.
export function handFacetsOn(cards, board) {
  const f = heroHandFacets(cards, board);
  if (board.length === 5 && ['combo-draw', 'flush-draw', 'oesd', 'gutshot'].includes(f.heroHand)) {
    return { heroHand: 'air', heroDraw: 'none' };
  }
  return board.length === 5 ? { ...f, heroDraw: 'none' } : f;
}

const MIN_N = 5;

// Mistake patterns: name, the situations it applies to, and the test.
const PATTERNS = [
  { key: 'over-folds', label: 'Folds when continuing is better', applies: (r) => r.situation.startsWith('facing'), hit: (r) => r.chosen === 'fold' && r.best !== 'fold' },
  { key: 'calls-too-wide', label: 'Calls when folding is better', applies: (r) => r.situation.startsWith('facing'), hit: (r) => r.chosen === 'call' && r.best === 'fold' },
  { key: 'misses-raises', label: 'Calls or folds when raising is best', applies: (r) => r.situation.startsWith('facing'), hit: (r) => r.chosen !== 'raise' && r.best === 'raise' },
  { key: 'over-raises', label: 'Raises when calling or folding is better', applies: (r) => r.situation.startsWith('facing'), hit: (r) => r.chosen === 'raise' && r.best !== 'raise' },
  { key: 'too-passive', label: 'Checks when betting is better', applies: (r) => !r.situation.startsWith('facing'), hit: (r) => r.chosen === 'check' && r.best === 'bet' },
  { key: 'over-bets', label: 'Bets when checking is better', applies: (r) => !r.situation.startsWith('facing'), hit: (r) => r.chosen === 'bet' && r.best === 'check' },
];

const BAD = new Set(['Inaccuracy', 'Mistake']);

// Leak profile of a list of records (most recent `window` only).
export function leakProfile(records, { window = 1000, minN = MIN_N } = {}) {
  const rs = records.slice(-window).filter((r) => r && r.facets && Number.isFinite(r.lossPot));
  const n = rs.length;
  const mean = (xs) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0);
  const base = mean(rs.map((r) => r.lossPot));
  const groups = new Map();
  const add = (dim, value, r) => {
    const k = `${dim}=${value}`;
    if (!groups.has(k)) groups.set(k, { dim, value, rs: [] });
    groups.get(k).rs.push(r);
  };
  for (const r of rs) {
    for (const [dim, value] of Object.entries(r.facets)) add(dim, value, r);
    add('situation', r.situation, r);
    add('street', r.street, r);
  }
  const facetLeaks = [...groups.values()]
    .filter((g) => g.rs.length >= minN)
    .map((g) => {
      const avg = mean(g.rs.map((r) => r.lossPot));
      return {
        dim: g.dim, value: g.value, n: g.rs.length,
        avgLossPot: avg,
        mistakeRate: g.rs.filter((r) => BAD.has(r.grade)).length / g.rs.length,
        // EV lost beyond the player's own average, summed: where fixing pays most.
        excess: (avg - base) * g.rs.length,
      };
    })
    .filter((g) => g.excess > 0)
    .sort((a, b) => b.excess - a.excess);
  const patterns = PATTERNS.map((p) => {
    const pool = rs.filter(p.applies);
    const hits = pool.filter(p.hit);
    return { key: p.key, label: p.label, n: pool.length, hits: hits.length, rate: pool.length ? hits.length / pool.length : 0, lossPot: hits.reduce((a, r) => a + r.lossPot, 0) };
  }).filter((p) => p.hits >= 2).sort((a, b) => b.lossPot - a.lossPot);
  const grades = {};
  for (const r of rs) grades[r.grade] = (grades[r.grade] || 0) + 1;
  return {
    decisions: n,
    since: rs.length ? rs[0].t : null,
    avgLossPot: base,
    avgLossBB: mean(rs.map((r) => r.loss)),
    grades,
    facetLeaks: facetLeaks.slice(0, 12),
    patterns,
  };
}

// Weight for dealing a bank entry in focus mode: 1 plus how much of the
// player's excess loss its facets carry.
export function focusWeight(facets, profile) {
  if (!profile || !profile.facetLeaks.length) return 1;
  const top = profile.facetLeaks[0].excess || 1;
  let w = 1;
  for (const g of profile.facetLeaks) if (facets && facets[g.dim] === g.value) w += (3 * g.excess) / top;
  return w;
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;

// Short, agent- and human-readable summary.
export function profileMarkdown(p, { brief = false } = {}) {
  if (!p.decisions) return brief ? 'Trainee profile: no graded decisions yet.' : '# Trainee profile\n\nNo graded decisions yet.\n';
  const leaks = p.facetLeaks.slice(0, brief ? 3 : 12);
  const pats = p.patterns.slice(0, brief ? 2 : 6);
  if (brief) {
    return [
      `Trainee profile: ${p.decisions} decisions, avg loss ${pct(p.avgLossPot)} pot (${p.avgLossBB.toFixed(2)}bb).`,
      leaks.length ? `Top leaks: ${leaks.map((g) => `${g.dim}=${g.value} (${pct(g.avgLossPot)} pot, n=${g.n})`).join('; ')}.` : 'No facet leaks yet (need 5+ decisions per facet).',
      pats.length ? `Patterns: ${pats.map((x) => `${x.label.toLowerCase()} ${Math.round(x.rate * 100)}% of ${x.n}`).join('; ')}.` : '',
      'Details: .trainer/profile.md. Targeted plan: npm run profile -- --plan 10.',
    ].filter(Boolean).join('\n');
  }
  const lines = ['# Trainee profile', '', `<!-- Generated by npm run profile from .trainer/history.jsonl. Local only (gitignored). -->`, ''];
  lines.push(`${p.decisions} graded decisions since ${p.since} · average EV loss ${pct(p.avgLossPot)} of the pot (${p.avgLossBB.toFixed(2)}bb) · ${Object.entries(p.grades).map(([g, k]) => `${k} ${g.toLowerCase()}`).join(', ')}`);
  lines.push('', '## Leaks by spot type', '', 'Facets where this player loses more than their own average (excess = extra pot-shares lost in total).', '');
  lines.push('| Facet | Decisions | Avg loss (pot) | Inaccuracy+ rate | Excess |', '|---|---:|---:|---:|---:|');
  for (const g of leaks) lines.push(`| ${g.dim} = ${g.value} | ${g.n} | ${pct(g.avgLossPot)} | ${pct(g.mistakeRate)} | ${g.excess.toFixed(2)} |`);
  lines.push('', '## Mistake patterns', '');
  if (!pats.length) lines.push('None with 2+ occurrences yet.');
  for (const x of pats) lines.push(`- ${x.label}: ${x.hits} of ${x.n} (${Math.round(x.rate * 100)}%), ${x.lossPot.toFixed(2)} pots lost`);
  lines.push('');
  return lines.join('\n');
}

// Plan specs aimed at the top leaks (facets the generator can require).
const SPEC_DIMS = new Set(['potType', 'position', 'role', 'matchup', 'spr', 'suits', 'pairing', 'highCard', 'connectivity', 'heroHand', 'heroDraw', 'turn', 'stack', 'profile']);
export function leakSpecs(p, n = 10, seed = 70000) {
  const leaks = p.facetLeaks.filter((g) => SPEC_DIMS.has(g.dim));
  const out = [];
  for (let k = 0; out.length < n && leaks.length && k < n * 3; k++) {
    const g = leaks[k % leaks.length];
    const sprPot = { '<2': '4BP', '2-4': '3BP', '4-8': 'SRP', '8+': 'SRP' };
    const spec = { pot: g.dim === 'potType' ? g.value : g.dim === 'spr' ? sprPot[g.value] : ['SRP', '3BP', '4BP'][k % 3], heroIP: g.dim === 'position' ? g.value === 'IP' : null, stackBB: g.dim === 'stack' ? parseInt(g.value, 10) : 100, profile: g.dim === 'profile' ? g.value : 'pro', seed: seed + k, note: `leak ${g.dim}=${g.value}` };
    if (!['potType', 'position', 'stack', 'profile'].includes(g.dim)) spec.require = { [g.dim]: g.value };
    out.push(spec);
  }
  return out;
}
