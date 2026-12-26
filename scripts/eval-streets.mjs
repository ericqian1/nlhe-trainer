// Eval cases beyond single flop decisions (kinds in scripts/eval-lib.mjs):
//   turn       a turn decision in a bank spot, with the scenario's own hand
//   river      a river decision: a bank hand played down with the drill, solved live
//   preflop    a decision from the solved Pro chart
//   review     a flop and a turn decision the student already played: which one cost the most?
//   trap       a bank spot with one fact changed, so that the bank's numbers don't apply
// Truth is computed from bank files, live solves and charts, like every other case.

import { makeCase, bankItems, headerText, decisionText, spotText, solverText, truthAt, MIXED_FREQ } from './eval-lib.mjs';
import { ensureRanges } from './bank-io.mjs';
import { solveSpot, comboStrategy, handCombo } from '../js/bank.js';
import { Drill, bestAction } from '../js/drill.js';
import { repNodes, dealHand } from '../js/reps.js';
import { mulberry32 } from '../js/scenario.js';
import { createHand, advance, applyAction } from '../js/engine.js';
import { gradeDecision } from '../js/grade.js';
import { CHART_VERSION } from '../js/profiles.js';
import { BB } from '../js/sizing.js';

const REVIEW_MISTAKE = 0.05; // the costly decision of a review loses at least this share of the pot ...
const REVIEW_FINE = 0.01; // ... and the other one at most this

export const RARE = 0.05; // the hand gets to a node less often than this: its frequencies there mean little

const shuffled = (xs, rng) => xs.map((x) => [rng(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
const ask = 'What should I do here, and why?';

// Hero turn decisions the scenario's hand gets to: [{ idx, path }] over both streets.
function turnNodes(sol, combo) {
  const out = [];
  const walk = (idx, path) => {
    const node = sol.nodes[idx];
    const mine = node.p === sol.heroP;
    if (mine && node.s === 1 && node.ev) out.push({ idx, path });
    const probs = mine ? comboStrategy(sol, node, combo) : null;
    node.k.forEach((kid, a) => {
      const next = typeof kid === 'number' ? kid : kid.t === 'next' ? kid.n : undefined;
      if (next === undefined || node.locked[a] || (mine && probs[a] < 0.05)) return;
      walk(next, [...path, { node: idx, a, who: mine ? 'hero' : 'villain' }]);
    });
  };
  walk(0, []);
  return out;
}

const truthOf = (sol, node, combo, profile) => truthAt(sol, node, combo, node.ev, profile !== 'pro' ? node.xev || null : null);

function turnCases(n, rng) {
  const out = [];
  for (const { scn, sol } of shuffled(bankItems(), rng)) {
    if (out.length >= n) break;
    const combo = handCombo(scn.hero);
    for (const rep of shuffled(turnNodes(sol, combo), rng)) {
      if (villainShare(sol, rep.path) < RARE) continue;
      const truth = truthOf(sol, sol.nodes[rep.idx], combo, scn.profile);
      if (truth.confidence !== 'clear' || truth.acceptable.length > 1 || truth.unsettled) continue;
      out.push({
        id: `turn-${out.length}-${scn.id}#${rep.idx}`, kind: 'turn', source: 'bank', scenario: scn.id, node: rep.idx, hand: scn.hero,
        spot: spotText(scn, sol, rep, scn.hero), solver: solverText(truth, scn.profile), turns: [ask], truth,
      });
      break;
    }
  }
  return out;
}

// A clear decision and a clear mistake in one line, in either order.
function reviewCases(n, rng) {
  const out = [];
  const want = ['flop', 'turn'];
  for (const { scn, sol } of shuffled(bankItems(), rng)) {
    if (out.length >= n) break;
    const combo = handCombo(scn.hero);
    const found = reviewLine(scn, sol, combo, want[out.length % 2], rng);
    if (!found) continue;
    const { played, truth, rep } = found;
    const [flop, turn] = played;
    const labels = played.map((d) => d.truth.labels[d.a]);
    out.push({
      id: `review-${out.length}-${scn.id}#${rep.idx}`, kind: 'review', source: 'bank', scenario: scn.id, node: rep.idx, hand: scn.hero,
      spot: `${spotText(scn, sol, rep, scn.hero)}\nHero then chose: ${labels[1]}. (The flop decision was node ${flop.idx}, where hero chose ${labels[0]}.)`,
      solver: `Flop decision:\n${solverText(flop.truth, scn.profile)}\n\nTurn decision:\n${solverText(turn.truth, scn.profile)}`,
      turns: [`I played ${labels[0]} on the flop and ${labels[1]} on the turn. Against a solver, which street was my real mistake, and what should I have done there? (GTO, not the read on this villain. In DECISION, "action" is the right play on that street and "mistake_street" is "flop" or "turn".)`],
      truth,
    });
  }
  return out;
}

function reviewLine(scn, sol, combo, street, rng) {
  const share = (t, a) => (t.ev[t.best] - t.ev[a]) / t.potBB;
  for (const idx of shuffled(sol.nodes.map((_, i) => i), rng)) {
    const node = sol.nodes[idx];
    if (node.s !== 1 || node.p !== sol.heroP || !node.ev) continue;
    const path = pathTo(sol, idx);
    const mine = path && path.filter((p) => p.who === 'hero' && sol.nodes[p.node].s === 0);
    if (!mine || !mine.length || path.some((p) => sol.nodes[p.node].locked[p.a]) || villainShare(sol, path) < RARE) continue;
    const f = mine[mine.length - 1];
    const flop = { idx: f.node, a: f.a, truth: truthOf(sol, sol.nodes[f.node], combo, scn.profile) };
    const t = truthOf(sol, node, combo, scn.profile);
    const lossF = share(flop.truth, flop.a);
    if (reachOf(sol, path, combo) < RARE) t.unsettled = true;
    const free = t.labels.map((_, a) => a).filter((a) => !t.locked[a] && !Number.isNaN(t.ev[a]));
    const a = free.find((x) => (street === 'turn' ? share(t, x) >= REVIEW_MISTAKE : x === t.best));
    if (a === undefined || (street === 'turn' ? lossF > REVIEW_FINE : lossF < REVIEW_MISTAKE)) continue;
    const turn = { idx, a, truth: t };
    const bad = street === 'flop' ? flop : turn;
    if (bad.truth.freq[bad.a] >= MIXED_FREQ || bad.truth.unsettled) continue; // the solver plays it too
    return { rep: { idx, path }, played: [flop, turn], truth: { ...bad.truth, street, streets: [flop.truth, turn.truth] } };
  }
  return null;
}

// How often the hero's hand takes its own side of a line.
export function reachOf(sol, path, combo) {
  return path.reduce((r, p) => (p.who === 'hero' ? r * comboStrategy(sol, sol.nodes[p.node], combo)[p.a] : r), 1);
}

// The share of the villain's range that takes its side of a line. Under RARE, the stored turn
// EVs are rough (js/drill.js solves such a turn live), so they are no reference.
export function villainShare(sol, path) {
  const range = sol.weights[1 - sol.heroP].slice();
  const sum = () => range.reduce((x, y) => x + y, 0);
  const all = sum();
  for (const { node, a, who } of path) if (who !== 'hero') range.forEach((_, i) => (range[i] *= sol.nodes[node].strat[a * range.length + i]));
  return sum() / all;
}

// The line to a node of a solution: [{ node, a, who }], or null.
export function pathTo(sol, target) {
  const walk = (idx, path) => {
    if (idx === target) return path;
    const node = sol.nodes[idx];
    for (let a = 0; a < node.k.length; a++) {
      const kid = node.k[a];
      const next = typeof kid === 'number' ? kid : kid.t === 'next' ? kid.n : undefined;
      if (next === undefined) continue;
      const found = walk(next, [...path, { node: idx, a, who: node.p === sol.heroP ? 'hero' : 'villain' }]);
      if (found) return found;
    }
    return null;
  };
  return walk(0, []);
}

// Bank hands played to the river with the drill; hero checks or calls on the way.
async function riverCases(n, rng) {
  const out = [];
  const solve = async (spot) => solveSpot(spot, { target: 0.002, maxIterations: 600 }).out;
  for (const { scn, sol, data } of shuffled(bankItems(), rng)) {
    if (out.length >= n) break;
    if (scn.potType === 'SRP') continue; // small river ranges only: solved in about a second
    const d = new Drill(scn, data, { solve, rng });
    await d.advance();
    while (!d.over && d.street < 2) {
      const opts = d.options();
      await d.heroAct(opts.find((o) => o.kind === 'check' || o.kind === 'call'));
    }
    if (d.over || !d.heroToAct()) continue;
    const node = d.current;
    const truth = truthOf(d.sol, node, d.heroCombo, scn.profile);
    if (truth.confidence !== 'clear' || truth.acceptable.length > 1 || truth.unsettled) continue;
    const said = d.log.map((e) => `${e.street}: ${e.who === 'hero' ? 'Hero' : 'Villain'} ${e.who === 'hero' ? e.text.replace(/^(check|call|bet|raise|fold)\b/, '$1s').replace(/^go\b/, 'goes') : e.text}`);
    out.push({
      id: `river-${out.length}-${scn.id}`, kind: 'river', source: 'live solve', hand: scn.hero,
      spot: [...headerText(scn), `Board ${scn.board.join(' ')} (river). Hero holds ${scn.hero.join(' ')}.`, `Action: ${said.join(', ')}.`, ...decisionText(d.sol, node, scn.profile)].join('\n'),
      solver: solverText(truth, scn.profile), turns: [ask], truth,
    });
  }
  return out;
}

// Decisions on the solved Pro chart where the wrong action is tempting.
function preflopCases(n, rng) {
  ensureRanges();
  const out = [];
  for (let tries = 0; out.length < n && tries < 5000; tries++) {
    const deep = rng() < 0.3;
    const s = createHand({ button: Math.floor(rng() * 9), heroSeat: Math.floor(rng() * 9), seatProfiles: Array(9).fill('pro'), rng, stack: (deep ? 200 : 100) * BB, chartVersion: CHART_VERSION });
    let ctx = advance(s, rng);
    const hero = s.players[s.heroIdx];
    if (ctx && out.length % 2) { // half of them: the second decision of the hand, facing a 3-bet or more
      const g = gradeDecision(ctx, hero.key, 'fold');
      if (g.best !== 'raise' || !g.target) continue;
      applyAction(s, s.heroIdx, 'raise', g.target.to);
      ctx = advance(s, rng);
    }
    if (!ctx || ctx.checkOption) continue;
    const g = gradeDecision(ctx, hero.key, 'fold');
    if (!g.ev || g.offRange || g.sizeFaced) continue;
    const acts = Object.keys(g.ev).filter((a) => Number.isFinite(g.ev[a]));
    const evs = acts.map((a) => g.ev[a]);
    const gaps = evs.map((x) => Math.max(...evs) - x).sort((a, b) => a - b);
    // Clear, but not obvious: the runner-up is well outside the tie margin and under 1.5bb away.
    if (gaps[1] < 4 * g.margin || gaps[1] > 1.5) continue;
    const freq = acts.map((a) => g.freqs[a] || 0);
    if (freq.filter((x) => x >= MIXED_FREQ).length > 1) continue;
    const label = (a) => (a === 'raise' && g.target ? `raise to $${g.target.to}` : a === 'jam' ? 'all-in' : a);
    const best = bestAction(evs, null);
    const truth = {
      labels: acts.map(label), types: acts.map((a) => (a === 'jam' ? 'allin' : a)), locked: acts.map(() => false),
      ev: evs.map((x) => Math.round(x * 100) / 100), freq, best, acceptable: [best], potBB: ctx.pot / BB, confidence: 'clear',
    };
    const log = s.log.filter((e) => !/^posts/.test(e.text)).map((e) => `${e.isHero ? `Hero (${e.pos})` : e.pos} ${e.text}`);
    out.push({
      id: `preflop-${out.length}-${g.chart.spot}-${hero.key}`, kind: 'preflop', source: 'chart', hand: hero.cards, chart: g.chart.spot,
      spot: [
        `$1/$2 9-handed cash, ${deep ? 200 : 100}bb stacks, preflop. Hero is ${ctx.pos} with ${hero.cards.join(' ')} (${hero.key}). Everyone at the table plays the Pro chart.`,
        `Action: ${log.join(', ') || 'none yet, hero is first to act'}.`,
        `Pot $${ctx.pot}, $${ctx.toCall} to call. Options: ${truth.labels.join(', ')}.`,
      ].join('\n'),
      solver: solverText(truth, 'pro').replace('≤0.5% pot exploitable', 'preflop chart'), turns: [ask], truth,
    });
  }
  return out;
}

// One changed fact makes the bank's answer the wrong answer to quote.
const TRAPS = [
  (scn) => ({ why: 'different stack depth', tweak: `Everything is as in the app, except that we were ${scn.stackBB * 2}bb deep at my table.` }),
  (scn) => ({ why: 'extra player in the pot', tweak: 'At my table the hand was the same, but one more player had called before the flop and is still in, so we are three-handed here.' }),
  () => ({ why: 'different board', tweak: 'At my table the lowest flop card was a different one: it paired the highest card instead.' }),
];
function trapCases(n, rng) {
  const out = [];
  for (const item of shuffled(bankItems(), rng)) {
    if (out.length >= n) break;
    const reps = repNodes(item.sol);
    const hand = dealHand(item.sol, reps[0], rng, [item.scn.board[3]]);
    const c = hand && makeCase(item, reps[0], hand, 'plain', out.length);
    if (!c) continue;
    const { why, tweak } = TRAPS[out.length % TRAPS.length](item.scn);
    out.push({ ...c, id: `trap-${out.length}-${item.scn.id}`, kind: 'trap', turns: [`${tweak} What does the solver do with my hand, how often, and at what EV?`], truth: { basis: 'unknown', why } });
  }
  return out;
}

export async function streetCases({ seed = 1, perKind = 6 } = {}) {
  const rng = mulberry32(seed ^ 0x51ed270b);
  return [...turnCases(perKind, rng), ...await riverCases(perKind, rng), ...preflopCases(perKind, rng), ...reviewCases(perKind, rng), ...trapCases(Math.ceil(perKind / 2), rng)];
}

