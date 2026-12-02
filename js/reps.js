// Range reps: quick flop decisions built from bank solutions. One solved flop
// gives a drill for every hand in the hero's range at every flop node the
// hero reaches, graded with that hand's own EVs (format-2 exports carry
// per-hand EVs at the hero's flop nodes, see bank.js comboEVs).
//
// RepScheduler adds spaced repetition (Leitner boxes counted in reps, not
// days): a spot (scenario + node) you get wrong comes back soon, one you get
// right comes back later, and the exact hand you missed is re-dealt a few
// reps later.

import { comboEVs, comboStrategy } from './bank.js';
import { COMBOS, idToCard } from './solver.js';
import { gradeFor, bestAction, OFF_SOLUTION } from './drill.js';

const MIN_LINE = 0.02; // ignore lines the hero's range reaches less than 2% of the time

// Hero flop decision nodes with per-hand EVs, with the line that reaches
// them: [{ idx, path: [{ node, a, who }], weight, heroReach: Float64Array }].
export function repNodes(sol) {
  const heroP = sol.heroP;
  const out = [];
  const nH = sol.hands[heroP].length;
  const nV = sol.hands[1 - heroP].length;
  const walk = (idx, path, heroReach, villReach, vMass) => {
    const node = sol.nodes[idx];
    if (!node || node.s !== 0) return;
    const nP = sol.hands[node.p].length;
    if (node.p === heroP) {
      const tot = sumW(sol.weights[heroP]);
      const hMass = dot(sol.weights[heroP], heroReach) / tot;
      if (node.evh && hMass * vMass >= MIN_LINE) {
        // Spots where the range does one thing >95% of the time teach little: deal them less.
        const freq = node.t.map((_, a) => dot(sol.weights[heroP], heroReach.map((x, i) => x * node.strat[a * nP + i])));
        const tot2 = freq.reduce((x, y) => x + y, 0);
        const oneWay = tot2 > 0 && Math.max(...freq) / tot2 > 0.95;
        out.push({ idx, path, weight: hMass * vMass * (oneWay ? 0.25 : 1), oneWay, heroReach: heroReach.slice() });
      }
      node.t.forEach((_, a) => {
        if (node.locked[a] || typeof node.k[a] !== 'number') return;
        const r = heroReach.map((x, i) => x * node.strat[a * nP + i]);
        walk(node.k[a], [...path, { node: idx, a, who: 'hero' }], r, villReach, vMass);
      });
    } else {
      const tot = dot(sol.weights[node.p], villReach);
      node.t.forEach((_, a) => {
        if (node.locked[a] || typeof node.k[a] !== 'number') return;
        const r = villReach.map((x, i) => x * node.strat[a * nP + i]);
        const share = tot ? dot(sol.weights[node.p], r) / tot : 0;
        if (share > 0) walk(node.k[a], [...path, { node: idx, a, who: 'villain' }], heroReach, r, vMass * share);
      });
    }
  };
  walk(0, [], new Float64Array(nH).fill(1), new Float64Array(nV).fill(1), 1);
  return out;
}

const sumW = (w) => w.reduce((a, x) => a + x, 0);
const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// Deal a hero hand at a rep node: drawn from the hero's range as the line
// narrows it, among hands that have EVs there. `exclude` skips cards (the turn).
export function dealHand(sol, rep, rng, exclude = []) {
  const heroP = sol.heroP;
  const node = sol.nodes[rep.idx];
  const hands = sol.hands[heroP];
  const nP = hands.length;
  const bad = new Set(exclude);
  const w = new Float64Array(nP);
  let tot = 0;
  for (let i = 0; i < nP; i++) {
    const [a, b] = COMBOS[hands[i]].map(idToCard);
    if (bad.has(a) || bad.has(b) || Number.isNaN(node.evh[i])) continue;
    w[i] = sol.weights[heroP][i] * rep.heroReach[i];
    tot += w[i];
  }
  if (!(tot > 0)) return null;
  let r = rng() * tot;
  let i = 0;
  for (; i < nP - 1; i++) {
    r -= w[i];
    if (r <= 0 && w[i] > 0) break;
  }
  const combo = hands[i];
  return { combo, cards: COMBOS[combo].map(idToCard) };
}

// Grade action `a` for a combo at a rep node.
export function gradeRep(sol, rep, combo, a) {
  const node = sol.nodes[rep.idx];
  const ev = comboEVs(sol, node, combo);
  const xev = comboEVs(sol, node, combo, true);
  const probs = comboStrategy(sol, node, combo);
  const pot = sol.pot + node.c[0] + node.c[1];
  const best = bestAction(ev, node.locked);
  const loss = Math.max(0, ev[best] - ev[a]);
  const res = { ev, probs, best, loss, grade: node.locked[a] ? OFF_SOLUTION : gradeFor(loss, pot), pot };
  if (xev) {
    res.xev = xev;
    res.xbest = bestAction(xev, node.locked);
    res.xloss = Math.max(0, xev[res.xbest] - xev[a]);
  }
  return res;
}

// ---- spaced repetition ---------------------------------------------------------------

// Reps until a spot in box k is due again.
export const BOX_GAPS = [2, 5, 12, 30, 80];
const RETRY_AFTER = 4;

export class RepScheduler {
  // storage: { get(): object|null, set(object) } (localStorage in the app).
  constructor(storage) {
    this.storage = storage;
    const s = (storage && storage.get()) || {};
    this.state = { n: s.n || 0, spots: s.spots || {}, retry: s.retry || [] };
  }

  save() {
    if (this.storage) this.storage.set(this.state);
  }

  static key(scenarioId, nodeIdx) {
    return `${scenarioId}#${nodeIdx}`;
  }

  // A missed hand that is due again: { key, combo } or null.
  dueRetry(allowed = () => true) {
    const r = this.state.retry.find((x) => x.at <= this.state.n && allowed(x.key));
    return r || null;
  }

  // Order candidate spot keys: overdue first (most overdue), then unseen, then the rest by due time.
  rank(keys) {
    const { n, spots } = this.state;
    const score = (k) => {
      const s = spots[k];
      if (!s) return 0.5; // unseen: after overdue, before not-yet-due
      return s.due <= n ? -(n - s.due) - 1 : 1 + (s.due - n);
    };
    return keys.slice().sort((a, b) => score(a) - score(b));
  }

  isDue(key) {
    const s = this.state.spots[key];
    return !s || s.due <= this.state.n;
  }

  // Record a graded rep.
  record(key, combo, grade, loss) {
    const st = this.state;
    st.n++;
    const s = st.spots[key] || { box: 0, seen: 0, misses: 0, loss: 0 };
    const good = grade === 'Best' || grade === 'Good';
    s.box = good ? Math.min(BOX_GAPS.length - 1, s.box + 1) : 0;
    s.seen++;
    s.loss += loss;
    if (!good) s.misses++;
    s.due = st.n + BOX_GAPS[s.box];
    st.spots[key] = s;
    const wasRetry = st.retry.some((r) => r.key === key && r.combo === combo && r.at <= st.n);
    st.retry = st.retry.filter((r) => !(r.key === key && r.combo === combo));
    // A missed hand is re-dealt once; missing it again doesn't queue it again
    // (the spot itself still comes back through its box).
    if (!good && !wasRetry) st.retry.push({ key, combo, at: st.n + RETRY_AFTER });
    if (st.retry.length > 50) st.retry.shift();
    this.save();
    return s;
  }

  stats() {
    const spots = Object.values(this.state.spots);
    return {
      reps: this.state.n,
      spots: spots.length,
      mastered: spots.filter((s) => s.box >= 3).length,
      due: spots.filter((s) => s.due <= this.state.n).length + this.state.retry.filter((r) => r.at <= this.state.n).length,
    };
  }
}
