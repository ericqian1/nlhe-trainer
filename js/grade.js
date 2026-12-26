// Grade the hero's decision against the Pro chart, and a raise size against the
// sizing formula. Solved charts (first-in and heads-up spots) grade by EV loss;
// the rule-based ones grade by how often the chart takes the action.

import { lookup, chartFreqs, normalizeFreqs, exploitChart, ACTIONS, CHART_VERSION } from './profiles.js';
import { targetRaise, isLive, amount, BB } from './sizing.js';
import { formatOf } from './formats.js';

export const SIZE_TOLERANCE = 0.1; // within 10% of target counts as "close"
// An EV loss above the chart's margin and up to this many bb is a small mistake.
export const SMALL_MISTAKE_BB = 0.15;
// Rule-based charts: an action taken at least this often is a correct part of the mix;
// rarer ones are graded as mistakes (you would be over-playing a tiny mix-in).
export const MIX_MIN = 0.1;

export function gradeDecision(ctx, key, action, raiseTo) {
  // Always the current charts, even when replaying a hand dealt on an older version.
  const chart = lookup('pro', { ...ctx, chartVersion: CHART_VERSION });
  const freqs = normalizeFreqs(chartFreqs(chart, key), ctx);
  // Where the chart has an all-in next to a smaller raise, they are graded apart.
  if (action === 'raise' && raiseTo >= ctx.maxTo && chart.acts?.includes('jam')) action = 'jam';
  // Actions the chart takes, most frequent first.
  const proActs = ACTIONS.filter((a) => freqs[a] > 1e-9).sort((a, b) => freqs[b] - freqs[a]);
  const freq = freqs[action] || 0;
  const res = {
    chart,
    action, // as graded: 'jam' for an all-in the chart lists apart
    format: ctx.format,
    freqs,
    freq,
    proActs,
    correct: freq >= MIX_MIN - 1e-9,
    mixed: proActs.length > 1,
    best: proActs[0],
    target: ctx.canRaise ? targetRaise(ctx) : null,
    sizing: null,
    fine: proActs.filter((a) => freqs[a] >= MIX_MIN - 1e-9), // the actions that make up the mix
    ev: null, // { fold, call, raise, jam } in bb, null = not an action here (solved charts)
    loss: null, // bb lost vs the best action, null when there is no EV
    margin: null,
    close: false, // within the margin, but Pro almost never does it
    offRange: false, // the solved Pro never gets here with this hand
    sizeFaced: null, // { bb, assumed } when the raise faced is not the solved size
  };
  if (chart.solved && ctx.level > 1) {
    // EVs are only rough against a size more than SIZE_TOLERANCE from the solved one.
    const assumed = chart.bet;
    const faced = ctx.lastRaiseTo / BB;
    if (assumed && Math.abs(faced - assumed) / assumed > SIZE_TOLERANCE) res.sizeFaced = { bb: faced, assumed };
  }
  if (chart.ev) {
    const row = chart.ev[key];
    res.offRange = !row;
    if (row) {
      const ev = { fold: row[0], call: row[1], raise: ctx.canRaise ? row[2] : null, jam: ctx.canRaise ? row[3] : null };
      const legal = ACTIONS.filter((a) => ev[a] !== null).sort((a, b) => ev[b] - ev[a]);
      const loss = (a) => Math.round((ev[legal[0]] - ev[a]) * 100) / 100;
      res.ev = ev;
      res.margin = chart.margin;
      res.best = legal[0];
      const even = legal.filter((a) => loss(a) <= chart.margin + 1e-9);
      res.fine = even.filter((a) => freqs[a] >= MIX_MIN - 1e-9);
      res.mixed = res.fine.length > 1;
      res.loss = ev[action] === null || ev[action] === undefined ? null : loss(action);
      res.correct = even.includes(action);
      res.close = res.correct && !res.fine.includes(action);
    }
  }
  if (action === 'raise' && res.target) {
    const diff = raiseTo - res.target.to;
    const grade = Math.abs(diff) <= 1 ? 'exact' : Math.abs(diff) / res.target.to <= SIZE_TOLERANCE ? 'close' : 'off';
    res.sizing = { grade, diff, entered: raiseTo };
  }
  res.verdict = verdict(res);
  return res;
}

// The best response to the opponent's profile with this hand (js/exploit.js), or null where there is
// none: { profile, best, gain (bb over the action taken), over (bb over the GTO choice),
// ev, chart }. `g` is the graded decision.
export function adjustment(ctx, key, g) {
  const chart = exploitChart(ctx);
  const row = chart?.ev?.[key];
  if (!row) return null;
  const ev = Object.fromEntries(['fold', 'call', 'raise', 'jam'].map((a, k) => [a, a === 'raise' || a === 'jam' ? (ctx.canRaise ? row[k] : null) : row[k]]));
  const legal = ACTIONS.filter((a) => ev[a] !== null && ev[a] !== undefined);
  const top = legal.reduce((a, b) => (ev[b] > ev[a] ? b : a));
  const best = ev[g.best] !== null && ev[top] - ev[g.best] <= chart.margin ? g.best : top;
  const cents = (x) => Math.round(x * 100) / 100;
  return {
    profile: chart.versus, best, ev, chart,
    gain: ev[g.action] === null || ev[g.action] === undefined ? null : cents(ev[top] - ev[g.action]),
    over: ev[g.best] === null || ev[g.best] === undefined ? null : cents(ev[top] - ev[g.best]),
  };
}

const DID = { fold: 'folds', call: 'calls', raise: 'raises', jam: 'goes all-in' };

function verdict(g) {
  if (g.close) return `Close — Pro ${DID[g.proActs[0]]}`;
  if (g.correct) return g.mixed ? 'Correct — mixed' : 'Correct';
  if (g.loss !== null && g.loss <= SMALL_MISTAKE_BB) return 'Small mistake';
  return g.ev === null && g.freq > 0 ? 'Mistake — rare mix-in' : 'Mistake';
}

// The $ after a bb amount: only the live game is played in dollars.
const inDollars = (bb, g) => (isLive(g.format) ? ` ($${(bb * BB).toFixed(2)})` : '');

// Cash games are usually raked; the solves assume no rake.
const isRaked = (g) => !g.format || formatOf(g.format).ante === 0;

// One line on what the choice costs (solved charts), or null. `name` names an action.
const roughText = (g) => (g.sizeFaced ? `Rough: solved against ${g.sizeFaced.assumed}bb, not ${g.sizeFaced.bb}bb${g.sizeFaced.bb > g.sizeFaced.assumed ? ', so play tighter' : ''}.` : null);
export function evText(g, name = (a) => a) {
  if (g.offRange) return 'Pro never gets here with this hand, so there is no EV to compare.';
  if (!g.ev) return roughText(g); // grouped solved spots have no EVs
  const out = [];
  if (g.loss === null) return `Not part of the solved strategy. Best: ${name(g.best)}.`;
  if (g.close && g.proActs[0] === 'fold') out.push(`Break-even at best, and only against perfect opponents. ${isRaked(g) ? 'Fold: rake makes this a loser.' : 'Folding is simpler.'}`);
  else if (g.close) out.push(`Within ${g.margin}bb${inDollars(g.margin, g)} of ${name(g.proActs[0])}, so it hardly matters.`);
  else if (!g.correct) out.push(`Costs ${g.loss.toFixed(2)}bb${inDollars(g.loss, g)} vs ${name(g.best)}.`);
  else if (g.fine.length > 1) {
    const last = g.fine.length - 1;
    const list = `${g.fine.slice(0, last).map(name).join(', ')} and ${name(g.fine[last])}`;
    out.push(`${list} are within ${g.margin}bb${inDollars(g.margin, g)}: ${g.fine.length > 2 ? 'all three are' : 'either is'} fine${g.fine.includes('fold') && isRaked(g) ? '; fold if the game is raked' : ''}.`);
  }
  // The EV of a raise is for the standard size, whatever was entered.
  if (g.sizing?.grade === 'off') out.push(`EV is for the ${amount(g.target.to, g.format)} size; yours was ${amount(g.sizing.entered, g.format)}.`);
  if (g.sizeFaced) out.push(roughText(g));
  return out.join(' ') || null;
}

// "Raise 60% · Call 40%" for display, with an action-name function for the spot.
export function mixText(freqs, name = (a) => a) {
  return ACTIONS.filter((a) => freqs[a] > 0.005).sort((a, b) => freqs[b] - freqs[a])
    .map((a) => `${name(a)} ${Math.round(freqs[a] * 100)}%`).join(' · ');
}
