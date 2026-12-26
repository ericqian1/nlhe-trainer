// Trainee history and leak profile. Every graded decision becomes a record; the
// profile groups records by taxonomy facets and by mistake pattern to find where
// this player loses the most EV, and lists a spot type as a leak only when its
// losses are more than luck explains (`standouts`). Pure functions, used by the
// app (js/history.js) and by scripts/trainee-profile.mjs (writes
// .trainer/profile.md for the agent).
//
// Postflop record: { id, t, mode: 'rep'|'hand', scenario, node, street, situation,
//   chosen, best, gto (solver probability of the chosen action), loss (bb),
//   lossPot (share of the pot), grade, hand: 'AKs', handCards: ['As','Kd'], facets: { ...scenario
//   facets, heroHand, heroDraw for the dealt hand on that street's board } }
//   Grade 'Off-solution' (a size the solver didn't solve) has no real loss: such
//   records are counted but left out of every average.
// Preflop record (`preflopRecord`): { id, t, mode: 'pre', street: 'preflop', format, spot (chart spot id), situation (its kind), pos, chosen,
//   best, freq, loss (bb, null when the chart has no EV), lossPot, grade, size, hand }

import { heroHandFacets } from './taxonomy.js';
import { mulberry32 } from './scenario.js';
import { BB } from './sizing.js';
import { OFF_SOLUTION } from './drill.js';
import { SMALL_MISTAKE_BB } from './grade.js';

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

// The history record of a graded preflop decision (js/grade.js#gradeDecision).
export function preflopRecord(ctx, key, action, g) {
  const grade = g.close ? 'Good' : g.correct ? 'Best' : g.loss !== null && g.loss <= SMALL_MISTAKE_BB ? 'Inaccuracy' : 'Mistake';
  const [kind, pos] = g.chart.spot.split('.');
  return {
    mode: 'pre', street: 'preflop',
    format: ctx.format || (ctx.deep ? 'live-200' : 'live-100'),
    spot: g.chart.spot, situation: kind, pos: ctx.pos || pos,
    chosen: g.action || action, best: g.best, freq: Math.round(g.freq * 1000) / 1000,
    loss: g.loss, lossPot: g.loss === null ? 0 : Math.round(((g.loss * BB) / ctx.pot) * 10000) / 10000,
    grade, size: g.sizing ? g.sizing.grade : null, hand: key,
  };
}

const MIN_N = 5; // decisions a spot type needs ...
const MIN_SPOTS = 3; // ... from at least this many different scenarios
const MIN_HITS = 3; // times a mistake pattern has to show
const SAME = 0.8; // groups sharing this much of their decisions are one leak
const CHANCE = 0.1; // chance that a player without any leak is told of one
const SHUFFLES = 400;

const mean = (xs) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0);

// The groups of records whose average value is higher than luck explains. With ~70
// spot types and lumpy losses, some always look bad, so the bar is the largest
// deviation over all groups when the same values are dealt out at random: only
// CHANCE of players without a leak have any group above it. Values are capped so
// that one disaster doesn't make a leak. items: [{ value, groups: [key], spot }];
// returns a Set of keys.
export function standouts(items, { minN = MIN_N, minSpots = MIN_SPOTS, chance = CHANCE } = {}) {
  const N = items.length;
  const members = new Map();
  items.forEach((it, i) => it.groups.forEach((k) => {
    if (!members.has(k)) members.set(k, []);
    members.get(k).push(i);
  }));
  const groups = [...members].filter(([, m]) => m.length >= minN && m.length < N && new Set(m.map((i) => items[i].spot ?? `#${i}`)).size >= minSpots);
  const cap = 4 * mean(items.map((it) => it.value));
  const v = Float64Array.from(items, (it) => Math.min(it.value, cap));
  const avg = mean([...v]);
  const sd = Math.sqrt(mean([...v].map((x) => (x - avg) ** 2)));
  if (!groups.length || !(sd > 0)) return new Set();
  const z = (m) => {
    let t = 0;
    for (const i of m) t += v[i];
    return (t / m.length - avg) / (sd * Math.sqrt(1 / m.length - 1 / N));
  };
  const actual = groups.map(([k, m]) => [k, z(m)]);
  const rng = mulberry32(N);
  const tops = [];
  for (let s = 0; s < SHUFFLES; s++) {
    for (let i = N - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [v[i], v[j]] = [v[j], v[i]];
    }
    tops.push(Math.max(...groups.map(([, m]) => z(m))));
  }
  tops.sort((a, b) => a - b);
  const bar = tops[Math.floor(SHUFFLES * (1 - chance))];
  return new Set(actual.filter(([, x]) => x > bar).map(([k]) => k));
}

// Range reps re-deal the hands you miss, so the same decision can be on record many
// times. Count it once, at its average loss, when looking for leaks.
function distinct(rs) {
  const out = new Map();
  rs.forEach((r, i) => {
    const k = r.scenario && r.handCards ? [r.scenario, r.street, r.node, r.situation, r.handCards.join('')].join('|') : `#${i}`;
    if (!out.has(k)) out.set(k, { r, losses: [] });
    out.get(k).losses.push(r.lossPot);
  });
  return [...out.values()].map(({ r, losses }) => ({ r, value: mean(losses) }));
}

const facing = (r) => r.situation.startsWith('facing');
const costly = (r) => r.lossPot > 0.01; // picking the other side of a tie is no mistake

// Mistake patterns: name, the situations it applies to, and the test.
const PATTERNS = [
  { key: 'over-folds', label: 'Folds when continuing is better', applies: facing, hit: (r) => r.chosen === 'fold' && r.best !== 'fold' },
  { key: 'calls-too-wide', label: 'Calls when folding is better', applies: facing, hit: (r) => r.chosen === 'call' && r.best === 'fold' },
  { key: 'misses-raises', label: 'Calls or folds when raising is best', applies: facing, hit: (r) => r.chosen !== 'raise' && r.best === 'raise' },
  { key: 'over-raises', label: 'Raises when calling or folding is better', applies: facing, hit: (r) => r.chosen === 'raise' && r.best !== 'raise' },
  { key: 'too-passive', label: 'Checks when betting is better', applies: (r) => !facing(r), hit: (r) => r.chosen === 'check' && r.best === 'bet' },
  { key: 'over-bets', label: 'Bets when checking is better', applies: (r) => !facing(r), hit: (r) => r.chosen === 'bet' && r.best === 'check' },
];

const raises = (a) => a === 'raise' || a === 'jam';
const PRE_PATTERNS = [
  { key: 'pre-too-loose', label: 'Plays hands Pro folds', applies: () => true, hit: (r) => r.chosen !== 'fold' && r.best === 'fold' },
  { key: 'pre-too-tight', label: 'Folds hands Pro plays', applies: () => true, hit: (r) => r.chosen === 'fold' && r.best !== 'fold' },
  { key: 'pre-flats', label: 'Calls hands Pro raises', applies: () => true, hit: (r) => r.chosen === 'call' && raises(r.best) },
  { key: 'pre-over-raises', label: 'Raises hands Pro calls', applies: () => true, hit: (r) => raises(r.chosen) && r.best === 'call' },
];

const BAD = new Set(['Inaccuracy', 'Mistake']);
const badRate = (rs) => rs.filter((r) => BAD.has(r.grade)).length / rs.length;

function groupBy(rs, keysOf) {
  const groups = new Map();
  for (const r of rs) {
    for (const k of keysOf(r)) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
  }
  return groups;
}

// Different names for (nearly) the same decisions are one leak: keep the first of them,
// with the other names in `also`. leaks: [{ key, rs }], worst first.
function mergeSame(leaks) {
  const out = [];
  for (const g of leaks) {
    const twin = out.find((x) => {
      const has = new Set(x.rs);
      const both = g.rs.filter((r) => has.has(r)).length;
      return both / (g.rs.length + x.rs.length - both) >= SAME;
    });
    if (twin) twin.also.push(g.key);
    else out.push({ ...g, also: [] });
  }
  return out.map(({ rs, key, ...g }) => g);
}

function countPatterns(rs, patterns, bad) {
  return patterns.map((p) => {
    const pool = rs.filter(p.applies);
    const hits = pool.filter((r) => bad(r) && p.hit(r));
    return { key: p.key, label: p.label, n: pool.length, hits: hits.length, rate: pool.length ? hits.length / pool.length : 0, lossPot: hits.reduce((a, r) => a + r.lossPot, 0) };
  }).filter((p) => p.hits >= MIN_HITS);
}

function countGrades(rs) {
  const grades = {};
  for (const r of rs) grades[r.grade] = (grades[r.grade] || 0) + 1;
  return grades;
}

// Leak profile of a list of records (the most recent `window` postflop and preflop ones).
export function leakProfile(records, { window = 1000, minN = MIN_N } = {}) {
  const ok = records.filter((r) => r && Number.isFinite(r.lossPot));
  const all = ok.filter((r) => r.mode !== 'pre' && r.facets).slice(-window);
  const rs = all.filter((r) => r.grade !== OFF_SOLUTION);
  const base = mean(rs.map((r) => r.lossPot));
  const keysOf = (r) => [...Object.entries(r.facets).filter(([, v]) => v !== undefined), ['situation', r.situation], ['street', r.street]].map(([d, v]) => `${d}=${v}`);
  const real = standouts(distinct(rs).map(({ r, value }) => ({ value, groups: keysOf(r), spot: r.scenario })), { minN });
  const facetLeaks = mergeSame([...groupBy(rs, keysOf)]
    .filter(([k]) => real.has(k))
    .map(([k, g]) => {
      const avg = mean(g.map((r) => r.lossPot));
      const at = k.indexOf('=');
      return {
        key: k, rs: g, dim: k.slice(0, at), value: k.slice(at + 1), n: g.length,
        avgLossPot: avg,
        mistakeRate: badRate(g),
        // EV lost beyond the player's own average, summed: where fixing pays most.
        excess: (avg - base) * g.length,
      };
    })
    .filter((g) => g.excess > 0)
    .sort((a, b) => b.excess - a.excess));
  return {
    decisions: rs.length,
    offSolution: all.length - rs.length,
    since: all.length ? all[0].t : null,
    avgLossPot: base,
    avgLossBB: mean(rs.map((r) => r.loss)),
    grades: countGrades(rs),
    facetLeaks: facetLeaks.slice(0, 12),
    patterns: countPatterns(rs, PATTERNS, costly).sort((a, b) => b.lossPot - a.lossPot),
    preflop: preflopProfile(ok.filter((r) => r.mode === 'pre').slice(-window), minN),
  };
}

// Preflop is judged by how often a decision is a mistake: only part of the charts have EVs.
function preflopProfile(rs, minN) {
  const keysOf = (r) => [r.situation, `${r.pos} ${r.situation}`, r.pos];
  const wrong = (r) => (BAD.has(r.grade) ? 1 : 0);
  const real = standouts(rs.map((r) => ({ value: wrong(r), groups: keysOf(r) })), { minN });
  const known = rs.filter((r) => Number.isFinite(r.loss));
  const rate = rs.length ? badRate(rs) : 0;
  return {
    decisions: rs.length,
    mistakeRate: rate,
    avgLossBB: mean(known.map((r) => r.loss)),
    withEV: known.length,
    offSizes: rs.filter((r) => r.size === 'off').length,
    raises: rs.filter((r) => r.size).length,
    grades: countGrades(rs),
    leaks: mergeSame([...groupBy(rs, keysOf)].filter(([k]) => real.has(k))
      .map(([k, g]) => ({ key: k, rs: g, spot: k, n: g.length, mistakeRate: badRate(g), excess: (badRate(g) - rate) * g.length }))
      // Between two names for the same decisions, the more specific one.
      .sort((a, b) => b.excess - a.excess || b.spot.length - a.spot.length)).slice(0, 6),
    patterns: countPatterns(rs, PRE_PATTERNS, wrong).sort((a, b) => b.hits - a.hits),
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

const NO_LEAK = 'No spot type stands out from the rest yet: the differences so far are within luck.';

// Short, agent- and human-readable summary.
export function profileMarkdown(p, { brief = false } = {}) {
  const pre = p.preflop;
  if (!p.decisions && !p.offSolution && !pre.decisions) return brief ? 'Trainee profile: no graded decisions yet.' : '# Trainee profile\n\nNo graded decisions yet.\n';
  const leaks = p.facetLeaks.slice(0, brief ? 3 : 12);
  const pats = p.patterns.slice(0, brief ? 2 : 6);
  const off = p.offSolution ? `${p.offSolution} more used a size the solver didn't solve (not graded)` : '';
  if (brief) {
    const post = `Trainee profile: ${p.decisions} postflop decisions, avg loss ${pct(p.avgLossPot)} pot (${p.avgLossBB.toFixed(2)}bb)${off ? `; ${off}` : ''}. ${leaks.length ? `Leaks: ${leaks.map((g) => `${g.dim}=${g.value} (${pct(g.avgLossPot)} pot, n=${g.n})`).join('; ')}.` : NO_LEAK}`;
    return [
      post,
      pats.length ? `Patterns: ${pats.map((x) => `${x.label.toLowerCase()} ${Math.round(x.rate * 100)}% of ${x.n}`).join('; ')}.` : '',
      pre.decisions ? `Preflop: ${pre.decisions} decisions, ${pct(pre.mistakeRate)} mistakes${pre.leaks.length ? `; leaks: ${pre.leaks.slice(0, 2).map((g) => `${spotName(g.spot)} (${pct(g.mistakeRate)}, n=${g.n})`).join('; ')}` : ''}.` : '',
      'Details: .trainer/profile.md. Targeted plan: npm run profile -- --plan 10.',
    ].filter(Boolean).join('\n');
  }
  const grades = (g) => Object.entries(g).map(([name, k]) => `${k} ${name.toLowerCase()}`).join(', ');
  const lines = ['# Trainee profile', '', `<!-- Generated by npm run profile from .trainer/history.jsonl. Local only (gitignored). -->`, ''];
  lines.push('## Postflop', '');
  if (p.decisions || off) lines.push(`${p.decisions} graded decisions since ${p.since} · average EV loss ${pct(p.avgLossPot)} of the pot (${p.avgLossBB.toFixed(2)}bb) · ${grades(p.grades)}${off ? ` · ${off}` : ''}`);
  else lines.push('No graded decisions yet.');
  lines.push('', '### Leaks by spot type', '');
  if (leaks.length) {
    lines.push(`Spot types where this player loses more than their own average, by more than luck explains (a player without leaks sees one here ${Math.round(CHANCE * 100)}% of the time). Overlapping types can be one leak. Excess = extra pot-shares lost in total.`, '');
    lines.push('| Facet | Decisions | Avg loss (pot) | Inaccuracy+ rate | Excess |', '|---|---:|---:|---:|---:|');
    for (const g of leaks) lines.push(`| ${g.dim} = ${g.value}${g.also.length ? ` (same decisions: ${g.also.join(', ')})` : ''} | ${g.n} | ${pct(g.avgLossPot)} | ${pct(g.mistakeRate)} | ${g.excess.toFixed(2)} |`);
  } else lines.push(NO_LEAK);
  lines.push('', '### Mistake patterns', '');
  if (!pats.length) lines.push(`None with ${MIN_HITS}+ occurrences yet.`);
  for (const x of pats) lines.push(`- ${x.label}: ${x.hits} of ${x.n} (${Math.round(x.rate * 100)}%), ${x.lossPot.toFixed(2)} pots lost`);
  lines.push('', '## Preflop', '');
  if (!pre.decisions) lines.push('No graded decisions yet.');
  else {
    lines.push(`${pre.decisions} graded decisions · ${pct(pre.mistakeRate)} mistakes · ${pre.withEV ? `average EV loss ${pre.avgLossBB.toFixed(3)}bb over the ${pre.withEV} with solved EVs` : 'none with solved EVs'}${pre.raises ? ` · ${pre.offSizes} of ${pre.raises} raises off the standard size` : ''} · ${grades(pre.grades)}`, '');
    if (pre.leaks.length) for (const g of pre.leaks) lines.push(`- Leak: ${spotName(g.spot)}, ${pct(g.mistakeRate)} mistakes in ${g.n}`);
    else lines.push(NO_LEAK);
    for (const x of pre.patterns) lines.push(`- ${x.label}: ${x.hits} of ${x.n}`);
  }
  lines.push('');
  return lines.join('\n');
}

const SPOT_NAMES = { rfi: 'first in', limped: 'facing limpers', vsOpen: 'facing an open', vs3bet: 'facing a 3-bet', vs4bet: 'facing a 4-bet', vsAllin: 'facing an all-in' };
// "BB vsOpen" -> "BB facing an open"
export const spotName = (key) => key.split(' ').map((w) => SPOT_NAMES[w] || w).join(' ');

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
