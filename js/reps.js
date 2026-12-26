// Range reps: quick flop decisions built from bank solutions. One solved flop
// gives a drill for every hand in the hero's range at every flop node the
// hero reaches, graded with that hand's own EVs (format-2 exports carry
// per-hand EVs at the hero's flop nodes, see bank.js comboEVs).
//
// RepScheduler adds spaced repetition (Leitner boxes counted in reps, not
// days): a spot (scenario + node) you get wrong comes back soon, one you get
// right comes back later, and the exact hand you missed is re-dealt a few
// reps later.

import { comboEVs, settledStrategy } from './bank.js';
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
  const { probs, unsettled } = settledStrategy(sol, node, combo, ev);
  const pot = sol.pot + node.c[0] + node.c[1];
  const best = bestAction(ev, node.locked);
  const loss = Math.max(0, ev[best] - ev[a]);
  const res = { ev, probs, unsettled, best, loss, grade: node.locked[a] ? OFF_SOLUTION : gradeFor(loss, pot), pot };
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

  // Drop spots and retries of a scenario whose node isn't a rep node any more
  // (the bank was re-solved and the tree changed), so they stop counting as due.
  prune(scenarioId, validIdx) {
    const ok = new Set(validIdx.map((i) => RepScheduler.key(scenarioId, i)));
    const stale = (k) => k.startsWith(`${scenarioId}#`) && !ok.has(k);
    const before = Object.keys(this.state.spots).length + this.state.retry.length;
    for (const k of Object.keys(this.state.spots)) if (stale(k)) delete this.state.spots[k];
    this.state.retry = this.state.retry.filter((r) => !stale(r.key));
    if (Object.keys(this.state.spots).length + this.state.retry.length !== before) this.save();
  }

  dropRetry(key, combo) {
    this.state.retry = this.state.retry.filter((r) => !(r.key === key && r.combo === combo));
    this.save();
  }
}

// ---- choosing what to deal --------------------------------------------------------------

export const scenarioOf = (key) => key.slice(0, key.lastIndexOf('#'));

export function pickByWeight(items, weight, rng = Math.random) {
  const ws = items.map(weight);
  let x = rng() * ws.reduce((a, w) => a + w, 0);
  for (let i = 0; i < items.length; i++) if ((x -= ws[i]) <= 0) return items[i];
  return items[items.length - 1];
}

// Next scenario for a range rep. Alternates reviews (scenarios with a due
// spot) and unseen scenarios so misses come back without crowding out new
// spots; with neither, the scenario whose next spot is due soonest. Never the
// previous scenario twice in a row when there is another choice. `weight`
// (focus on leaks) biases the pick inside that pool.
// Returns { entry, review } (review: the scenario was seen before).
export function pickRepEntry(list, S, { lastWasReview = false, lastId = null, weight = null, rng = Math.random } = {}) {
  if (!list.length) return null;
  const keys = new Map();
  for (const k of Object.keys(S.state.spots)) {
    const id = scenarioOf(k);
    if (!keys.has(id)) keys.set(id, []);
    keys.get(id).push(k);
  }
  const others = list.length > 1 ? list.filter((e) => e.id !== lastId) : list;
  const fresh = others.filter((e) => !keys.has(e.id));
  const due = others.filter((e) => (keys.get(e.id) || []).some((k) => S.isDue(k)));
  let pool;
  if (fresh.length && (lastWasReview || !due.length)) pool = fresh;
  else if (due.length) pool = due;
  else {
    const soonest = (e) => (keys.has(e.id) ? Math.min(...keys.get(e.id).map((k) => S.state.spots[k].due)) : -Infinity);
    const min = Math.min(...others.map(soonest));
    pool = others.filter((e) => soonest(e) === min);
  }
  const entry = weight ? pickByWeight(pool, weight, rng) : pool[Math.floor(rng() * pool.length)];
  return { entry, review: keys.has(entry.id) };
}

// Full-hand dealing order: every matching scenario once per cycle in a
// shuffled order, never the same scenario twice in a row when there is
// another. A hand with a Mistake comes back AGAIN_GAPS[0] hands later, then
// once more AGAIN_GAPS[1] hands after that, at most (a full hand replays the
// same cards, so more repeats only teach the answer). In focus mode the pick
// is weighted by the leak profile over the scenarios not played in the last
// few hands; due misses still come first.
export const AGAIN_GAPS = [3, 10];
export class DealCycle {
  constructor(rng = Math.random) {
    this.rng = rng;
    this.queue = [];
    this.base = '';
    this.recent = [];
    this.n = 0; // hands dealt
    this.misses = []; // [{ id, at }]
    this.replays = {}; // id -> times queued again
  }

  next(ids, weight = null) {
    if (!ids.length) return null;
    const last = this.recent[this.recent.length - 1];
    const ok = (x) => ids.includes(x) && (x !== last || ids.length === 1);
    let id;
    const miss = this.misses.find((m) => m.at <= this.n && ok(m.id));
    if (miss) {
      id = miss.id;
      this.misses = this.misses.filter((m) => m !== miss);
    } else if (weight) {
      const keep = Math.min(5, Math.floor(ids.length / 2));
      const recent = new Set(this.recent.slice(-keep));
      const pool = ids.filter((x) => !recent.has(x));
      id = pickByWeight(pool.length ? pool : ids, weight, this.rng);
    } else {
      const base = ids.slice().sort().join('|');
      if (base !== this.base) {
        this.base = base;
        this.queue = this.shuffled(ids);
      }
      if (!this.queue.length) this.queue = this.shuffled(ids);
      if (this.queue.length > 1 && this.queue[0] === last) this.queue.push(this.queue.shift());
      if (this.queue[0] === last && ids.length > 1) this.queue.unshift(ids.find((x) => x !== last));
      id = this.queue.shift();
    }
    this.n++;
    this.recent = [...this.recent, id].slice(-10);
    return id;
  }

  // Deal a scenario again later (after a Mistake), at most AGAIN_GAPS.length times.
  again(id) {
    const k = this.replays[id] || 0;
    if (k >= AGAIN_GAPS.length || this.misses.some((m) => m.id === id)) return;
    this.replays[id] = k + 1;
    this.misses.push({ id, at: this.n + AGAIN_GAPS[k] });
  }

  shuffled(xs) {
    const a = xs.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
}
