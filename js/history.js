// The trainee's decision history in the browser: localStorage, plus the local dev
// server's .trainer/history.jsonl (see .trainer/README.md). Record formats and the
// leak profile are in js/leaks.js.

import { preflopRecord } from './leaks.js';

const KEY = 'nlhe-trainer:history:v1';
const KEEP = { post: 3000, pre: 2000 }; // most recent records kept in the browser
export const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(globalThis.location?.hostname);

let version = 0; // goes up with every record, so that views know to refresh
export const historyVersion = () => version;

export function localHistory() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || [];
  } catch (e) {
    return [];
  }
}

// The newest `KEEP` postflop and preflop records, in their order: quick preflop hands
// must not push the postflop ones out.
export function trimHistory(list, keep = KEEP) {
  const left = { ...keep };
  return list.slice().reverse().filter((r) => left[r.mode === 'pre' ? 'pre' : 'post']-- > 0).reverse();
}

export function recordDecision(rec) {
  const r = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, t: new Date().toISOString(), ...rec };
  try {
    localStorage.setItem(KEY, JSON.stringify(trimHistory([...localHistory(), r])));
  } catch (e) { /* storage full or unavailable */ }
  version++;
  if (LOCAL) fetch('api/history', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r) }).catch(() => {});
}

// A decision of the Pre-Flop tab, graded by js/grade.js#gradeDecision. Drills don't record
// theirs: bank hands always see a flop, some on lines the charts fold, so they would show
// leaks that aren't there. Nor is a hand Pro never holds here a mistake of this decision,
// or one against a raise far from any solved size gradable.
export function recordPreflop(ctx, key, action, g) {
  if (!g.offRange && !g.ungraded) recordDecision(preflopRecord(ctx, key, action, g));
}
