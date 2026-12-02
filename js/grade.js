// Grade the hero's decision against the Pro chart's mix, and a raise size
// against the sizing formula.

import { lookup, chartFreqs, normalizeFreqs, ACTIONS, CHART_VERSION } from './profiles.js';
import { targetRaise } from './sizing.js';

export const SIZE_TOLERANCE = 0.1; // within 10% of target counts as "close"
// An action the chart takes at least this often is a correct part of the mix;
// rarer ones are graded as mistakes (you would be over-playing a tiny mix-in).
export const MIX_MIN = 0.1;

export function gradeDecision(ctx, key, action, raiseTo) {
  // Always the current charts, even when replaying a hand dealt on an older version.
  const chart = lookup('pro', { ...ctx, chartVersion: CHART_VERSION });
  const freqs = normalizeFreqs(chartFreqs(chart, key), ctx);
  // Actions the chart takes, most frequent first.
  const proActs = ACTIONS.filter((a) => freqs[a] > 1e-9).sort((a, b) => freqs[b] - freqs[a]);
  const freq = freqs[action] || 0;
  const res = {
    chart,
    freqs,
    freq,
    proActs,
    correct: freq >= MIX_MIN - 1e-9,
    mixed: proActs.length > 1,
    best: proActs[0],
    target: ctx.canRaise ? targetRaise(ctx) : null,
    sizing: null,
  };
  if (action === 'raise' && res.target) {
    const diff = raiseTo - res.target.to;
    const grade = Math.abs(diff) <= 1 ? 'exact' : Math.abs(diff) / res.target.to <= SIZE_TOLERANCE ? 'close' : 'off';
    res.sizing = { grade, diff, entered: raiseTo };
  }
  return res;
}

// "Raise 60% · Call 40%" for display, with an action-name function for the spot.
export function mixText(freqs, name = (a) => a) {
  return ACTIONS.filter((a) => freqs[a] > 0.005).sort((a, b) => freqs[b] - freqs[a])
    .map((a) => `${name(a)} ${Math.round(freqs[a] * 100)}%`).join(' · ');
}
