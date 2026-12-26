// Postflop drill: plays a scenario's heads-up hand from the flop to the end,
// with the villain acting from the solved strategy skewed by its profile, and
// grades every hero decision against the solution (GTO) and against the best
// exploit of the villain's profile.
//
// The flop (and the scenario's turn) come from a precomputed export. Streets
// that aren't in it, and turn spots where the hero picks a size the turn
// solution doesn't contain, are solved live through `solve(spot)`, which
// returns a Promise of an export (a Web Worker in the browser).
//
// Two villain ranges are followed: `reach` as if it had played the solution (the
// ranges of the next GTO solve) and `vreach` as its profile really plays (what the
// vs-profile answers on later streets are a best response to).

import { loadSolution, comboStrategy, settledStrategy, handCombo } from './bank.js';
import { BET_SIZES, betTo, raiseTo, COMBOS, cardToId, idToCard, rangeStrength } from './solver.js';
import { handKey } from './cards.js';
import { skewInfo, skewInPlace } from './tendencies.js';
import { evaluate } from './equity.js';
import { BB } from './sizing.js';

export const STREETS = ['flop', 'turn', 'river'];
const SIZE_LABEL = { 0.3: '30%', 0.7: '70%', 1: '100%', 1.5: '150%', allin: 'All-in' };

// Grade thresholds, as a share of the pot at the decision.
export const GRADES = [
  { name: 'Best', max: 0.01 },
  { name: 'Good', max: 0.03 },
  { name: 'Inaccuracy', max: 0.08 },
  { name: 'Mistake', max: Infinity },
];
// A size outside the solved strategy (locked) isn't graded against the solution: its EV
// assumes the villain answers as if the hero's whole range took it, so it can look better
// than the solution's size. It gets its own grade and its loss is never negative.
export const OFF_SOLUTION = 'Off-solution';

// Least share of a hand kept in a range by an action the strategy gives (almost) nothing.
const REACH_FLOOR = 1e-4;
// A line that the hero's hand, or the villain's range, takes less often than this is off the
// solution's path.
export const RARE = 0.05;

export function gradeFor(loss, pot) {
  const share = loss / Math.max(pot, 1);
  return GRADES.find((g) => share <= g.max || (g.name === 'Best' && loss <= 0.2)).name;
}

export class Drill {
  // scn: scenario (see scenario.js); flop: export of the flop solve.
  // opts: { solve(spot) -> Promise<export>, rng }
  constructor(scn, flop, opts) {
    this.scn = scn;
    this.solveLive = opts.solve;
    this.rng = opts.rng || Math.random;
    this.heroP = scn.heroIP ? 1 : 0;
    this.villainP = 1 - this.heroP;
    this.profile = scn.profile;
    this.heroCombo = handCombo(scn.hero);
    this.villainCombo = handCombo(scn.villain);
    this.street = 0;
    this.log = [];
    this.decisions = [];
    this.over = false;
    this.result = null;
    this.busy = null; // text while a live solve runs
    this.turnTried = false; // settleTurn runs once per hand, even when its solve fails
    this.potStart = scn.pot; // pot at the start of the current solve
    const start = scn.stackBB * BB;
    this.invested = { hero: start - scn.stacks.hero, villain: start - scn.stacks.villain };
    this.setSolution(loadSolution(flop), 0);
  }

  // villainRange: the profile villain's range (global combos) at this solve's start,
  // when it isn't the solve's own.
  setSolution(sol, street, villainRange = null) {
    this.sol = sol;
    this.solStreet = street; // the export's street 0
    this.node = 0;
    this.reach = [sol.weights[0].slice(), sol.weights[1].slice()];
    this.vreach = villainRange ? Float64Array.from(sol.hands[this.villainP], (k) => villainRange[k]) : this.reach[this.villainP].slice();
    this.strengths = [];
    this.heroReach = 1; // how often the hero's hand plays its line in the solution
    this.villainReach = 1; // and the villain's range its own
    this.startStreet(0);
  }

  startStreet(node) {
    this.node = node;
    this.streetPath = [];
    this.streetStart = { reach: this.reach.map((r) => r.slice()), vreach: this.vreach.slice(), node };
  }

  get board() {
    return this.scn.board.slice(0, 3 + this.street);
  }

  get current() {
    return this.sol.nodes[this.node];
  }

  // Pot and contributions at the current node, in dollars.
  get potNow() {
    const n = this.current;
    return this.sol.pot + n.c[0] + n.c[1];
  }

  heroToAct() {
    return !this.over && !this.busy && this.current.p === this.heroP;
  }

  // ---- hero options ---------------------------------------------------------------

  // Buttons for the hero: every size the player may choose, mapped to the
  // solution's action index (-1 when a live re-solve is needed).
  options() {
    const n = this.current;
    const { pot, stack } = this.sol;
    const me = n.p;
    const opp = 1 - me;
    const base = n.base;
    const find = (type, to) => n.t.findIndex((t, a) => n.to[a] === to && (t === type || (to >= stack && t === 'allin')));
    const opts = [];
    const add = (o) => {
      if (!opts.some((x) => x.to === o.to && x.kind === o.kind)) opts.push(o);
    };
    if (n.c[opp] > n.c[me]) {
      add({ kind: 'fold', label: 'Fold', to: n.c[me], idx: n.t.indexOf('fold') });
      const callTo = Math.min(n.c[opp], stack);
      add({ kind: 'call', label: `Call $${callTo - n.c[me]}`, to: callTo, idx: n.t.indexOf('call') });
      if (n.c[opp] < stack && n.t.some((t) => t === 'raise' || t === 'allin')) {
        const to = raiseTo(base, n.c[opp], stack, n.ag);
        if (to < stack) add({ kind: 'raise', label: `Raise to $${to - base}`, to, idx: find('raise', to) });
        add({ kind: 'raise', label: `All-in $${stack - base}`, to: stack, idx: find('allin', stack) });
      }
    } else {
      add({ kind: 'check', label: 'Check', to: n.c[me], idx: n.t.indexOf('check') });
      for (const size of BET_SIZES) {
        const to = betTo(size, base, n.c, pot, stack);
        const label = to >= stack ? `All-in $${stack - base}` : `Bet $${to - base} (${SIZE_LABEL[size]})`;
        add({ kind: 'bet', label, to, size, idx: find(to >= stack ? 'allin' : 'bet', to) });
      }
    }
    return opts;
  }

  // ---- solution view for the current hero node ----------------------------------

  // { probs, ev, xev } for the hero's hand at the current node (null when
  // the node has no EVs, e.g. a live solve without them).
  heroView() {
    const n = this.current;
    const { probs, unsettled } = settledStrategy(this.sol, n, this.heroCombo, n.ev);
    return { probs, unsettled, ev: n.ev || null, xev: n.xev || null, locked: n.locked, types: n.t, tos: n.to, base: n.base };
  }

  // ---- acting ----------------------------------------------------------------------

  async heroAct(opt) {
    if (!this.heroToAct()) throw new Error('Not the hero\'s turn');
    let idx = opt.idx;
    if (idx < 0) {
      // Amounts are relative to the solve's start, which moves when the
      // re-solve starts on a later street: match on the amount this street.
      const rel = opt.to - this.current.base;
      await this.resolveStreet('Solving your bet size…');
      const base = this.current.base;
      idx = this.options().find((o) => o.kind === opt.kind && o.to - base === rel)?.idx ?? -1;
      if (idx < 0) throw new Error('Size not available after re-solve');
    }
    const n = this.current;
    const view = this.heroView();
    const pot = this.potNow;
    const d = { holds: this.villainHolds(), view: { sol: this.sol, node: n, reach: this.reach[this.heroP].slice(), pot: this.sol.pot }, street: STREETS[this.street], board: this.board.slice(), pot, label: opt.label, chosen: idx, types: n.t, tos: n.to, base: n.base, locked: n.locked, probs: view.probs, unsettled: view.unsettled };
    if (view.ev) {
      const best = bestAction(view.ev, n.locked);
      d.ev = view.ev;
      d.best = best;
      d.loss = Math.max(0, view.ev[best] - view.ev[idx]);
      d.grade = n.locked[idx] ? OFF_SOLUTION : gradeFor(d.loss, pot);
    }
    if (view.xev) {
      const best = bestAction(view.xev, n.locked);
      d.xev = view.xev;
      d.xbest = best;
      d.xloss = Math.max(0, view.xev[best] - view.xev[idx]);
    }
    this.decisions.push(d);
    await this.apply(idx);
  }

  // Run villain actions (and live solves) until the hero acts or the hand ends.
  async advance() {
    while (!this.over && this.current.p === this.villainP) {
      const n = this.current;
      const probs = comboStrategy(this.sol, n, this.villainCombo);
      const strength = this.sol.vs[this.street - this.solStreet] ?? 0.5;
      skewInPlace(this.profile, skewInfo(n.t, n.locked), probs, strength);
      let r = this.rng();
      let a = 0;
      for (; a < probs.length - 1; a++) {
        if (n.locked[a]) continue;
        r -= probs[a];
        if (r <= 0) break;
      }
      while (n.locked[a] && a > 0) a--;
      await this.apply(a);
    }
    await this.settleTurn();
  }

  // The flop solve is thin on turns that the hero's hand or the villain's range hardly ever
  // gets to in the solution: its frequencies there are noise and its EVs rough (with a rare
  // villain line, off by up to 40% of the pot). Solve such a turn again from the ranges that
  // reach it, so that the decision is graded on a solve of its own.
  async settleTurn() {
    if (this.over || this.busy || this.street !== 1 || this.solStreet === 1 || this.current.p !== this.heroP) return;
    if (this.turnTried || (!this.heroView().unsettled && Math.min(this.heroReach, this.villainReach) >= RARE)) return;
    this.turnTried = true;
    try {
      await this.resolveStreet('Solving this turn…');
    } catch (e) { /* cancelled or failed: the flop solve's EVs still grade it */ }
  }

  async apply(a) {
    const n = this.current;
    const p = n.p;
    this.narrow(n, a);
    this.streetPath.push({ type: n.t[a], rel: n.to[a] - n.base });
    this.logAction(p, n, a);
    const kid = n.k[a];
    if (typeof kid === 'number') {
      this.node = kid;
      return this.advance();
    }
    const c = kid.c;
    if (kid.t === 'fold') return this.finish({ folder: kid.f, c });
    if (kid.t === 'show') return this.finish({ showdown: true, c });
    if (kid.t === 'allin') return this.finish({ showdown: true, c, runout: true });
    // Next street.
    this.street++;
    if (kid.n !== undefined) {
      this.startStreet(kid.n);
      this.blockBoard();
      return this.advance();
    }
    this.commit(c);
    await this.solveNextStreet();
    return this.advance();
  }

  // Narrow the acting player's range by the action it took at node n.
  narrow(n, a) {
    const p = n.p;
    if (p === this.heroP) this.heroReach *= comboStrategy(this.sol, n, this.heroCombo)?.[a] ?? 0;
    const A = n.t.length;
    const nP = this.sol.hands[p].length;
    const r = this.reach[p];
    let before = 0;
    let after = 0;
    for (let i = 0; i < nP; i++) {
      before += r[i];
      r[i] *= Math.max(n.strat[a * nP + i], REACH_FLOOR);
      after += r[i];
    }
    if (p !== this.villainP) return;
    this.villainReach *= before > 0 ? after / before : 0;
    const skewed = this.profile && this.profile !== 'pro';
    const strength = skewed ? this.villainStrength() : null;
    const info = skewed ? skewInfo(n.t, n.locked) : null;
    const probs = new Float64Array(A);
    for (let i = 0; i < nP; i++) {
      for (let b = 0; b < A; b++) probs[b] = n.strat[b * nP + i];
      if (skewed) skewInPlace(this.profile, info, probs, strength[i]);
      this.vreach[i] *= Math.max(probs[a], REACH_FLOOR);
    }
  }

  // The hands the profile villain most often has here: [{ key: 'AKs', share }], at most `n`.
  villainHolds(n = 4) {
    const seen = new Set([...this.scn.hero, ...this.board].map(cardToId));
    const by = new Map();
    let all = 0;
    this.sol.hands[this.villainP].forEach((k, i) => {
      if (COMBOS[k].some((c) => seen.has(c))) return;
      const key = handKey(...COMBOS[k].map(idToCard));
      by.set(key, (by.get(key) || 0) + this.vreach[i]);
      all += this.vreach[i];
    });
    return [...by].map(([key, w]) => ({ key, share: all ? w / all : 0 })).filter((x) => x.share >= 0.05)
      .sort((a, b) => b.share - a.share).slice(0, n);
  }

  // Every villain hand's strength on the current board, as the profile skews see it:
  // equity against the hero's range at the start of the solve.
  villainStrength() {
    const { sol, villainP } = this;
    const k = this.street - this.solStreet;
    if (!this.strengths[k]) {
      // Not the export's rounded `eqh`: a hand at a skew's cut-off would change sides.
      const all = rangeStrength(sol.board, this.globalRanges(sol.weights), villainP, this.board);
      this.strengths[k] = Float64Array.from(sol.hands[villainP], (h) => all[h]);
    }
    return this.strengths[k];
  }

  // Zero both reaches for hands that hold a board card.
  blockBoard() {
    const dead = new Set(this.board.map(cardToId));
    for (let p = 0; p < 2; p++) {
      this.sol.hands[p].forEach((k, i) => {
        const [x, y] = COMBOS[k];
        if (!dead.has(x) && !dead.has(y)) return;
        this.reach[p][i] = 0;
        if (p === this.villainP) this.vreach[i] = 0;
      });
    }
  }

  // Move this solve's contributions into the pot before starting a new solve.
  commit(c) {
    this.potStart = this.sol.pot + c[0] + c[1];
    this.invested.hero += c[this.heroP];
    this.invested.villain += c[this.villainP];
    this.stackNow = this.sol.stack - c[0];
  }

  globalRanges(reach) {
    return [0, 1].map((p) => {
      const out = new Float64Array(1326);
      this.sol.hands[p].forEach((k, i) => (out[k] = reach[p][i]));
      return out;
    });
  }

  // The live solve for ranges `reach` (and the profile villain's `vreach`) on the current board.
  spotFor(reach, vreach, pot, stack, sizes) {
    const ranges = this.globalRanges(reach);
    ensure(ranges[this.heroP], this.heroCombo);
    ensure(ranges[this.villainP], this.villainCombo);
    const spot = {
      board: this.board, pot, stack, ranges, heroP: this.heroP, profile: this.profile,
      heroCards: this.scn.hero, villainCards: this.scn.villain, nextCards: [],
    };
    if (sizes) spot.sizes = sizes;
    if (this.profile && this.profile !== 'pro') {
      const own = [];
      own[this.villainP] = vreach;
      own[this.heroP] = reach[this.heroP];
      spot.villainRange = this.globalRanges(own)[this.villainP];
      ensure(spot.villainRange, this.villainCombo);
      keep(ranges[this.villainP], spot.villainRange);
    }
    return spot;
  }

  async solveNextStreet() {
    this.blockBoard();
    const spot = this.spotFor(this.reach, this.vreach, this.potStart, this.stackNow);
    this.busy = `Solving the ${STREETS[this.street]}…`;
    try {
      const out = await this.solveLive(spot);
      this.setSolution(loadSolution(out), this.street, spot.villainRange);
    } finally {
      this.busy = null;
    }
  }

  // Re-solve the current street from its start with the hero's extra sizes in
  // the tree, then replay this street's actions so far.
  async resolveStreet(text) {
    const startNode = this.sol.nodes[this.streetStart.node];
    const pot = this.sol.pot + startNode.c[0] + startNode.c[1];
    const stack = this.sol.stack - startNode.base;
    // Same sizes as the solution so far, or this street's actions might not be in the new tree.
    const spot = this.spotFor(this.streetStart.reach, this.streetStart.vreach, pot, stack, this.sol.sizes);
    const path = this.streetPath.slice();
    const before = { pot: this.potStart, invested: { ...this.invested } };
    this.busy = text;
    try {
      const out = await this.solveLive(spot);
      if (this.street !== this.solStreet) {
        // Entering a new solve mid-hand: book the earlier streets' money.
        this.invested.hero += startNode.base;
        this.invested.villain += startNode.base;
        this.potStart = pot;
      }
      this.setSolution(loadSolution(out), this.street, spot.villainRange);
      for (const step of path) {
        const n = this.current;
        const a = n.t.findIndex((t, i) => !n.locked[i] && t === step.type && n.to[i] - n.base === step.rel);
        const idx = a >= 0 ? a : n.t.findIndex((t, i) => t === step.type && n.to[i] - n.base === step.rel);
        this.narrow(n, idx);
        this.streetPath.push(step);
        this.node = n.k[idx];
      }
    } catch (e) {
      this.potStart = before.pot;
      this.invested = before.invested;
      throw e;
    } finally {
      this.busy = null;
    }
  }

  logAction(p, n, a) {
    const who = p === this.heroP ? 'hero' : 'villain';
    const t = n.t[a];
    const amt = n.to[a] - n.base;
    // Second person for the hero ("You check"), third for the villain.
    const v = (you, them) => (who === 'hero' ? you : them);
    let text;
    if (t === 'check') text = v('check', 'checks');
    else if (t === 'fold') text = v('fold', 'folds');
    else if (t === 'call') text = `${v('call', 'calls')} $${n.to[a] - n.c[p]}`;
    else if (t === 'bet') text = `${v('bet', 'bets')} $${amt}`;
    else if (t === 'raise') text = `${v('raise', 'raises')} to $${amt}`;
    else text = `${v('go', 'goes')} all-in for $${amt}`;
    this.log.push({ street: STREETS[this.street], who, text });
  }

  finish({ folder, showdown, c }) {
    // On a fold, the uncalled part of the last bet goes back to the bettor.
    if (!showdown) c = [Math.min(c[0], c[1]), Math.min(c[0], c[1])];
    this.commit(c);
    const pot = this.potStart;
    let heroWins;
    if (!showdown) heroWins = folder === this.villainP ? 1 : 0;
    else {
      this.street = 2;
      const score = (cards) => {
        const ids = [...cards, ...this.scn.board].map(cardToId);
        return evaluate(ids, 7);
      };
      const h = score(this.scn.hero);
      const v = score(this.scn.villain);
      heroWins = h > v ? 1 : h === v ? 0.5 : 0;
    }
    this.over = true;
    this.result = {
      showdown: !!showdown,
      heroWins,
      pot,
      net: heroWins * pot - this.invested.hero,
    };
  }
}

// The best action for grading: the highest EV among the solution's own
// actions. Locked sizes (the hero's off-solution sizes, kept in the tree at
// ~0.1%) get EVs but the opponent's response to them is barely trained, so
// they never set the bar; choosing one is graded against the best unlocked
// action (and never scores a negative loss).
export function bestAction(ev, locked) {
  let b = -1;
  for (let i = 0; i < ev.length; i++) if (!(locked && locked[i]) && (b < 0 || ev[i] > ev[b] + 1e-9)) b = i;
  return b < 0 ? argmax(ev) : b;
}

function argmax(xs) {
  let b = 0;
  for (let i = 1; i < xs.length; i++) if (xs[i] > xs[b]) b = i;
  return b;
}

// The solver drops hands under 1e-9 of a range's largest weight. Keep the ones the
// profile villain still holds (a station calls hands the solution always folds) in
// its solved range, at a weight too small to change the solution.
function keep(range, held) {
  const top = Math.max(...range) * 1e-8;
  const min = Math.max(...held) * 1e-6;
  for (let k = 0; k < range.length; k++) if (held[k] > min && range[k] < top) range[k] = top;
}

function ensure(range, combo) {
  let max = 0;
  for (const x of range) max = Math.max(max, x);
  if (range[combo] < 1e-3 * max) range[combo] = 1e-3 * max;
}

export const bb = (dollars) => dollars / BB;
