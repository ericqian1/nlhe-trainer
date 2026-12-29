#!/usr/bin/env node
// Plan a whole new bank: the one to run when the preflop charts change and the
// stored spots no longer follow them (npm run check warns).
//
//   node scripts/plan-bank.mjs --out plans/x.json [--seed 1] [--srp 42 --3bp 28 --4bp 18 --limp 8]
//   node scripts/plan-bank.mjs --out plans/x.json --keep --seed 2 --srp 8 --3bp 4 --4bp 0 --limp 0   # that many more
//
// Every spec has solvedLine (js/scenario.js#lineProblems). Candidates are generated for
// every pot, seat, role, stack and villain, then picked one at a time: first what closes
// the most open coverage targets (js/coverage.js), then what the bank has least of.
// Deterministic for a seed and a set of charts. Next: npm run bank -- --plan X --dry-run.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Worker, isMainThread, parentPort } from 'worker_threads';
import { buildIndex, ensureRanges, villainOnlyJams } from './bank-io.mjs';
import { spotFor } from './build-bank.mjs';
import { scenarioFacets } from '../js/taxonomy.js';
import { targets } from '../js/coverage.js';
import { generateScenario, mulberry32 } from '../js/scenario.js';
import { handKey } from '../js/cards.js';
import { chooseSizes, cardToId } from '../js/solver.js';
import { DEFAULT_SOLVE } from '../js/spec.js';

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : dflt);

// Spots per pot type: mostly single-raised pots, as at a live table.
const QUOTA = { SRP: Number(opt('srp', 42)), '3BP': Number(opt('3bp', 28)), '4BP': Number(opt('4bp', 18)), LIMP: Number(opt('limp', 8)) };
const PROFILE_SHARE = { pro: 0.4, casual: 0.3, omc: 0.12, tilted: 0.18 };
const BLIND_BATTLES = 0.2; // at most this share of a pot type is SB vs BB (the generator deals many more)
const TRIES = 14; // candidates per combination
const MAX_TRIES = 15000; // hands dealt per candidate
const MIN_COMBOS = 10; // a range thinner than this makes a poor drill
// How much a repeat of each facet costs a candidate.
const NOVELTY = { matchup: 4, suits: 0.2, highCard: 0.7, connectivity: 0.4, heroHand: 1, turn: 0.2, position: 0.6, role: 0.6, stack: 0.8 };

// Every combination of pot, role, position, stack and villain, with its candidate seeds.
function combinations(seed) {
  const rng = mulberry32(seed);
  const out = [];
  for (const pot of Object.keys(QUOTA)) for (const role of pot === 'LIMP' ? ['limper'] : ['aggressor', 'caller']) {
    for (const heroIP of [true, false]) for (const stackBB of [100, 200]) for (const profile of Object.keys(PROFILE_SHARE)) {
      // Only casual players and Pros limp from the small blind often enough.
      if (pot === 'LIMP' && !['pro', 'casual'].includes(profile)) continue;
      const seeds = Array.from({ length: TRIES }, () => Math.floor(rng() * 1e9));
      const require = { role };
      // Both limped ranges are ~1,000 hands: a rainbow flop has no interchangeable suits and
      // needs ~19 GB, more than a GitHub runner has; with two suits missing it takes half.
      if (pot === 'LIMP') require.suits = ['two-tone', 'monotone'];
      out.push({ spec: { pot, heroIP, stackBB, profile, solvedLine: true, require }, seeds });
    }
  }
  // Calls in position are mostly the BB against the SB above.
  for (const stackBB of [100, 200]) for (const profile of Object.keys(PROFILE_SHARE)) {
    out.push({ spec: { pot: 'SRP', heroIP: true, stackBB, profile, solvedLine: true, require: { role: 'caller', matchup: ['EPvMP', 'EPvLP', 'MPvLP', 'LPvLP'] } }, seeds: Array.from({ length: 6 }, () => Math.floor(rng() * 1e9)) });
  }
  // Boards too rare to turn up above.
  for (const pot of ['SRP', '3BP', '4BP']) for (const stackBB of [100, 200]) {
    out.push({ spec: { pot, heroIP: null, stackBB, profile: 'pro', solvedLine: true, require: { pairing: 'trips' } }, seeds: [Math.floor(rng() * 1e9), Math.floor(rng() * 1e9)] });
  }
  return out;
}

function candidatesOf({ spec: base, seeds }) {
  const out = [];
  for (const seed of seeds) {
    const spec = { ...base, seed };
    let scn;
    // The builder tries longer and stops at the same hand.
    try { scn = generateScenario({ ...spec, maxTries: MAX_TRIES }); } catch (e) { break; } // hardly ever happens against this villain
    const combos = spotFor(scn).ranges.map((r) => r.reduce((a, b) => a + b, 0));
    if (Math.min(...combos) >= MIN_COMBOS) out.push({ id: scn.id, spec, facets: scenarioFacets(scn), hand: handKey(...scn.hero) });
  }
  return out;
}

// One worker per core; the order of the result doesn't depend on which finishes first.
async function candidates(seed) {
  const jobs = combinations(seed);
  const found = jobs.map(() => []);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs.length, os.cpus().length) }, () => new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url));
    const send = () => {
      if (next < jobs.length) w.postMessage([next, jobs[next++]]);
      else w.terminate().then(resolve);
    };
    w.on('message', ([i, list]) => { found[i] = list; send(); });
    w.on('error', reject);
    send();
  })));
  const ids = new Set();
  return found.flat().filter((c) => !ids.has(c.id) && ids.add(c.id));
}

// The sizes the solve will use, about a second a spot: checked only for what gets picked.
function onlyJams(spec) {
  const spot = spotFor(generateScenario({ ...spec, maxTries: MAX_TRIES }));
  const { pot, stack, ranges, start } = spot;
  return villainOnlyJams(spot.flopSizes || chooseSizes({ board: spot.board.map(cardToId), pot, stack, ranges, start }).sizes, spot);
}

// kept: what the bank already has, as { facets, hand }.
function pick(pool, kept = []) {
  const chosen = [];
  const goals = targets().map((t) => ({ ...t, left: t.need }));
  const count = {}; // "pot|facet|value" -> how many so far
  const quota = { ...QUOTA };
  const take = (c) => {
    for (const g of goals) if (g.match(c.facets)) g.left--;
    const add = (key) => (count[key] = (count[key] || 0) + 1);
    for (const [dim, v] of Object.entries(c.facets)) add(`${c.facets.potType}|${dim}|${v}`);
    add(`${c.facets.potType}|all`);
    add(`hand|${c.hand}`);
  };
  kept.forEach(take);
  while (Object.values(quota).some((n) => n > 0)) {
    let best = null;
    for (const c of pool) {
      const { facets: f, spec, hand } = c;
      if (c.used || !quota[f.potType]) continue;
      const share = (key) => (count[`${f.potType}|${key}`] || 0) / Math.max(1, count[`${f.potType}|all`] || 0);
      let score = 2 * goals.filter((g) => g.left > 0 && g.match(f)).length;
      for (const [dim, w] of Object.entries(NOVELTY)) score -= w * share(`${dim}|${f[dim]}`);
      score -= 12 * (share(`profile|${spec.profile}`) - PROFILE_SHARE[spec.profile]);
      const blinds = ['SBvBB', 'BBvSB'];
      if (blinds.includes(f.matchup)) score -= 20 * Math.max(0, blinds.reduce((a, m) => a + share(`matchup|${m}`), 0) - BLIND_BATTLES);
      score -= 0.7 * (count[`hand|${hand}`] || 0);
      if (!best || score > best.score) best = { c, score };
    }
    if (!best) break;
    const { c } = best;
    c.used = true;
    if (onlyJams(c.spec)) continue;
    chosen.push(c);
    quota[c.facets.potType]--;
    take(c);
  }
  return { chosen, open: goals.filter((g) => g.left > 0) };
}

async function main() {
  const seed = Number(opt('seed', 1));
  const out = opt('out');
  if (!out) throw new Error('give --out plans/x.json');
  const pool = await candidates(seed);
  const kept = args.includes('--keep') ? buildIndex().map((e) => ({ id: e.id, facets: e.facets, hand: handKey(...e.hero) })) : [];
  const { chosen, open } = pick(pool.filter((c) => !kept.some((k) => k.id === c.id)), kept);
  const name = path.basename(out, '.json');
  // The default cap is short for 200bb limped pots; the rest stop at the target long before.
  const description = `${kept.length ? 'More spots' : 'Whole bank'} on the current preflop charts (scripts/plan-bank.mjs --seed ${seed}).`;
  fs.writeFileSync(out, `${JSON.stringify({ name, description, solve: { ...DEFAULT_SOLVE, maxIterations: 1000 }, specs: chosen.map((c) => c.spec) }, null, 1)}\n`);
  console.log(`${pool.length} candidates, ${chosen.length} specs -> ${out}; ${open.length} coverage targets left open: ${open.map((g) => `${g.key} (${g.left})`).join(', ') || 'none'}`);
}

ensureRanges();
if (isMainThread) main();
else parentPort.on('message', ([i, job]) => parentPort.postMessage([i, candidatesOf(job)]));
