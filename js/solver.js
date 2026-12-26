// Heads-up postflop solver: range vs range, from the current street through
// the river, with every turn and river card (no runout sampling).
//
// Algorithm: Discounted CFR (`algorithm: 'dcfr'`, what the bank and the app use) or
// CFR+, alternating updates, vectorised so each tree node handles whole ranges.
//
// Memory and speed, all lossless:
//   * Suit isomorphism: at each chance node, turn/river cards that are
//     equivalent under a suit permutation fixing the board (and the ranges)
//     are solved once and the result is permuted for the others. Saves ~25%
//     on two-tone flops and ~50% on monotone flops; rainbow flops have no
//     free suit pairs.
//   * Float32 regrets and strategy sums. River nodes can keep regrets only: the
//     average strategy is stored for the first `sumStreets` streets of a solve (bank
//     and app solves store all three); below that, play is evaluated with the final
//     current strategy, which saves memory.
//   * Card removal is exact: range-vs-range showdown and fold values use
//     O(n) per-card inclusion-exclusion and a sorted sweep at the river, so
//     no hand-vs-hand matrix is needed past the current street.
//   * Branches the opponent never reaches are skipped (lossless pruning).
//
// Abstraction (not lossless, stated in the UI): one bet size per player per
// street (plus check/fold/call), raises to RAISE_MULT× and the third
// bet/raise is all-in. On the first street the hero's other bet sizes are in
// the tree as "locked" actions: the hero takes them with a tiny probability
// so the villain's responses are solved and their EVs are exact, but they
// don't change the solution.
//
// Player 0 is out of position (acts first on each street), player 1 in
// position. Amounts are dollars; utilities are measured from the start of the
// solve (what a player ends with minus what they had then).

import { evaluate } from './equity.js';
import { skewInfo, skewInPlace } from './tendencies.js';

export const RANKS_LOW = '23456789TJQKA';
export const SUITS_ID = 'shdc';
export const idToCard = (id) => RANKS_LOW[id >> 2] + SUITS_ID[id & 3];
export const cardToId = (c) => (typeof c === 'number' ? c : RANKS_LOW.indexOf(c[0]) * 4 + SUITS_ID.indexOf(c[1]));

// All 1326 two-card combos as card ids [lo, hi].
export const COMBOS = [];
export const COMBO_INDEX = new Int16Array(52 * 52).fill(-1);
for (let a = 0; a < 52; a++) {
  for (let b = a + 1; b < 52; b++) {
    COMBO_INDEX[a * 52 + b] = COMBO_INDEX[b * 52 + a] = COMBOS.length;
    COMBOS.push([a, b]);
  }
}
export const comboOf = (a, b) => COMBO_INDEX[cardToId(a) * 52 + cardToId(b)];
export const comboCards = (k) => COMBOS[k].map(idToCard);

// The 24 suit permutations.
const PERMS = [];
(function permute(prefix, rest) {
  if (!rest.length) PERMS.push(prefix);
  for (let i = 0; i < rest.length; i++) permute([...prefix, rest[i]], [...rest.slice(0, i), ...rest.slice(i + 1)]);
})([], [0, 1, 2, 3]);
const permCard = (g, c) => (c & ~3) | PERMS[g][c & 3];
const PERM_INVERSE = PERMS.map((p) => PERMS.findIndex((q) => q.every((v, i) => p[v] === i)));
const COMBO_PERM = PERMS.map((_, g) => Int16Array.from(COMBOS, ([a, b]) => COMBO_INDEX[permCard(g, a) * 52 + permCard(g, b)]));

export const BET_SIZES = [0.3, 0.7, 1, 1.5, 'allin']; // what the player may choose
export const RAISE_MULT = 3;
export const MAX_AGGRESSION = 3; // bet, raise, then all-in
export const ALLIN_SHARE = 0.6; // a bet over 60% of the remaining stack becomes all-in
export const MIN_BET = 2;
const LOCK_EPS = 1e-3;

const ACT = 0;
const FOLD = 1;
const SHOW = 2;
const CHANCE = 3;
const EQUITY = 4;

// Equity (0-1) of every combo of player p's range against the other range, both as
// they were on `board`, once the board is `at`. The same numbers as Solver#strength,
// without building a tree. Indexed by global combo; 0.5 for hands not in the range.
export function rangeStrength(board, ranges, p, at = board) {
  const s = Object.create(Solver.prototype);
  s.board = board.map(cardToId);
  s.nodes = [];
  s.rivers = new Map();
  s.setupHands(ranges);
  s.setupBuffers();
  const out = new Float64Array(1326).fill(0.5);
  s.strength(p, at.map(cardToId)).forEach((x, i) => (out[s.hands[p][i]] = x));
  return out;
}

export class Solver {
  // cfg: { board, pot, stack, ranges: [Float64Array(1326) x2],
  //   sizes: [[...], [...]] bet sizes per player (fractions of pot or 'allin'),
  //   locked: { player, bets: [...], raiseAllin } extra first-street actions,
  //   start: { player, c: [c0, c1], aggr, checked } to start mid-street,
  //   leaf: 'chance' (default, full runouts) | 'equity' (street only),
  //   firstStreetSizes: [[...], [...]] sizes on the first street only (else sizes),
  //   raiseMult, maxAggression, sumStreets (default 2), isomorphism (default true),
  //   allocate (default true; false when js/native.js runs the iterations),
  //   nodeLocks: [{ path: [action indices from the root, first street only],
  //                 strat: { [globalCombo]: [prob per action] } }] }
  // A node lock fixes the acting player's strategy for the listed hands at
  // that node; the rest of the game is solved around it.
  constructor(cfg) {
    this.cfg = cfg;
    this.board = cfg.board.map(cardToId);
    this.pot = cfg.pot;
    this.stack = cfg.stack;
    this.raiseMult = cfg.raiseMult ?? RAISE_MULT;
    this.maxAggression = cfg.maxAggression ?? MAX_AGGRESSION;
    this.sumStreets = cfg.sumStreets ?? 2;
    this.leaf = cfg.leaf || 'chance';
    this.iterations = 0;
    this.setupHands(cfg.ranges);
    this.setupSymmetry(cfg.isomorphism !== false);
    this.nodes = [];
    this.rivers = new Map();
    const st = cfg.start || { player: 0, c: [0, 0], aggr: 0, checked: false };
    this.root = this.act(st.player, st.c.slice(), st.aggr, st.checked, this.board, 0, Math.min(st.c[0], st.c[1]));
    if (this.leaf === 'equity') this.E = equityMatrix(this.board, this.hands[0], this.hands[1]);
    // allocate: false leaves regrets and sums to js/native.js (the Rust backend fills them).
    if (cfg.allocate !== false) this.allocate();
    else this.bytes = this.nodes.reduce((b, n) => b + (n.kind === ACT ? n.types.length * this.n[n.player] * 4 * (n.s < this.sumStreets ? 2 : 1) : 0), 0);
    this.setupBuffers();
    this.setupNodeLocks(cfg.nodeLocks || []);
  }

  // Resolve node locks into per-node fixed strategies (local hand indices).
  setupNodeLocks(locks) {
    for (const lock of locks) {
      let node = this.root;
      for (const a of lock.path) {
        if (node.kind !== ACT || !node.children[a]) throw new Error('A node lock path leaves the first street');
        node = node.children[a];
      }
      if (node.kind !== ACT) throw new Error('A node lock must be on an action node');
      const A = node.types.length;
      const nP = this.n[node.player];
      node.fixed ||= new Float64Array(A * nP);
      node.fixedMask ||= new Uint8Array(nP);
      for (const [k, probs] of Object.entries(lock.strat)) {
        const i = this.local[node.player][k];
        if (i < 0) continue;
        if (probs.length !== A) throw new Error(`A node lock needs ${A} action probabilities`);
        const sum = probs.reduce((x, y) => x + Math.max(0, y), 0);
        if (!(sum > 0)) continue;
        for (let a = 0; a < A; a++) node.fixed[a * nP + i] = Math.max(0, probs[a]) / sum;
        node.fixedMask[i] = 1;
      }
    }
  }

  // Overwrite the locked hands' rows of a strategy at a node-locked node.
  applyFixed(node, out) {
    const nP = this.n[node.player];
    const A = node.types.length;
    const F = node.fixed;
    const M = node.fixedMask;
    for (let i = 0; i < nP; i++) {
      if (!M[i]) continue;
      for (let a = 0; a < A; a++) out[a * nP + i] = F[a * nP + i];
    }
    return out;
  }

  // ---- setup ------------------------------------------------------------------

  setupHands(ranges) {
    const onBoard = new Uint8Array(52);
    for (const c of this.board) onBoard[c] = 1;
    this.hands = [];
    this.weights = [];
    this.local = [];
    for (let p = 0; p < 2; p++) {
      let max = 0;
      for (let k = 0; k < 1326; k++) max = Math.max(max, ranges[p][k]);
      const hs = [];
      const ws = [];
      for (let k = 0; k < 1326; k++) {
        const [a, b] = COMBOS[k];
        // Hands with negligible weight can't affect the result.
        if (ranges[p][k] > max * 1e-9 && !onBoard[a] && !onBoard[b]) {
          hs.push(k);
          ws.push(ranges[p][k]);
        }
      }
      if (!hs.length) throw new Error(`Player ${p} has no hands on this board`);
      this.hands.push(Int16Array.from(hs));
      this.weights.push(Float64Array.from(ws));
      const loc = new Int32Array(1326).fill(-1);
      hs.forEach((k, i) => (loc[k] = i));
      this.local.push(loc);
    }
    this.n = [this.hands[0].length, this.hands[1].length];
    this.cardsOf = this.hands.map((hs) => {
      const out = new Uint8Array(hs.length * 2);
      hs.forEach((k, i) => {
        out[2 * i] = COMBOS[k][0];
        out[2 * i + 1] = COMBOS[k][1];
      });
      return out;
    });
    this.sameIdx = [0, 1].map((p) => Int32Array.from(this.hands[p], (k) => this.local[1 - p][k]));
    // withCard[p][c]: local indices of p's hands holding card c.
    this.withCard = [0, 1].map((p) => {
      const lists = Array.from({ length: 52 }, () => []);
      this.hands[p].forEach((k, i) => {
        lists[COMBOS[k][0]].push(i);
        lists[COMBOS[k][1]].push(i);
      });
      return lists.map((l) => Int32Array.from(l));
    });
  }

  // A suit permutation is usable if it maps each range onto itself with equal
  // weights; permLocal[p][g][i] = local index of the image of hand i.
  setupSymmetry(enabled) {
    this.permLocal = [[], []];
    this.validPerm = PERMS.map((_, g) => {
      if (!enabled && g !== 0) return false;
      for (let p = 0; p < 2; p++) {
        const map = new Int32Array(this.n[p]);
        for (let i = 0; i < this.n[p]; i++) {
          const j = this.local[p][COMBO_PERM[g][this.hands[p][i]]];
          if (j < 0 || Math.abs(this.weights[p][j] - this.weights[p][i]) > 1e-9 * (1 + this.weights[p][i])) return false;
          map[i] = j;
        }
        this.permLocal[p][g] = map;
      }
      // Node locks must look the same after the permutation too.
      for (const lock of this.cfg.nodeLocks || []) {
        for (const [k, probs] of Object.entries(lock.strat)) {
          const other = lock.strat[COMBO_PERM[g][k]];
          if (!other || other.some((x, a) => Math.abs(x - probs[a]) > 1e-9)) return false;
        }
      }
      return true;
    });
  }

  // ---- tree ---------------------------------------------------------------------

  add(node) {
    node.id = this.nodes.length;
    this.nodes.push(node);
    return node;
  }

  capped(to, base) {
    return cappedTo(to, base, this.stack);
  }

  betTo(size, base, c) {
    return betTo(size, base, c, this.pot, this.stack);
  }

  act(player, c, aggr, checked, board, s, base) {
    const node = this.add({ kind: ACT, player, c, aggr, board, s, base, types: [], tos: [], locked: [], children: [] });
    const opp = 1 - player;
    const lock = s === 0 && this.cfg.locked && this.cfg.locked.player === player ? this.cfg.locked : null;
    const withC = (to) => (player === 0 ? [to, c[1]] : [c[0], to]);
    const push = (type, to, child, locked = false) => {
      node.types.push(type);
      node.tos.push(to);
      node.locked.push(locked);
      node.children.push(child);
    };
    if (c[opp] > c[player]) {
      push('fold', c[player], this.add({ kind: FOLD, folder: player, c: c.slice() }));
      const callTo = Math.min(c[opp], this.stack);
      push('call', callTo, this.close(board, [callTo, callTo], s, callTo >= this.stack));
      if (aggr < this.maxAggression && c[opp] < this.stack) {
        const to = raiseTo(base, c[opp], this.stack, aggr, this.maxAggression, this.raiseMult);
        push(to >= this.stack ? 'allin' : 'raise', to, this.act(opp, withC(to), aggr + 1, false, board, s, base));
        if (lock && lock.raiseAllin && to < this.stack) {
          push('allin', this.stack, this.act(opp, withC(this.stack), aggr + 1, false, board, s, base), true);
        }
      }
    } else {
      push('check', c[player], checked || player === 1
        ? this.close(board, c.slice(), s, false)
        : this.act(opp, c.slice(), aggr, true, board, s, base));
      const tos = new Map();
      const sizes = s === 0 && this.cfg.firstStreetSizes ? this.cfg.firstStreetSizes[player] : this.cfg.sizes[player];
      for (const f of sizes) tos.set(this.betTo(f, base, c), false);
      if (lock) for (const f of lock.bets) {
        const to = this.betTo(f, base, c);
        if (!tos.has(to)) tos.set(to, true);
      }
      for (const [to, locked] of [...tos].sort((x, y) => x[0] - y[0])) {
        push(to >= this.stack ? 'allin' : 'bet', to, this.act(opp, withC(to), aggr + 1, false, board, s, base), locked);
      }
    }
    return node;
  }

  close(board, c, s, allIn) {
    if (board.length === 5) return this.add({ kind: SHOW, c, river: this.river(board) });
    if (this.leaf === 'equity') return this.add({ kind: EQUITY, c });
    const node = this.add({ kind: CHANCE, c, board, s, reps: [], orbits: [], children: [] });
    const onBoard = new Uint8Array(52);
    for (const x of board) onBoard[x] = 1;
    // Suit permutations that fix the board (as a set) and both ranges.
    const group = [];
    for (let g = 0; g < 24; g++) {
      if (this.validPerm[g] && board.every((x) => onBoard[permCard(g, x)])) group.push(g);
    }
    const seen = new Uint8Array(52);
    for (let card = 0; card < 52; card++) {
      if (onBoard[card] || seen[card]) continue;
      const orbit = [];
      for (const g of group) {
        const img = permCard(g, card);
        if (seen[img]) continue;
        seen[img] = 1;
        orbit.push({ card: img, gInv: PERM_INVERSE[g] });
      }
      const next = [...board, card];
      node.reps.push(card);
      node.orbits.push(orbit);
      node.children.push(allIn
        ? this.close(next, c, s + 1, true)
        : this.act(0, c.slice(), 0, false, next, s + 1, c[0]));
    }
    node.denom = 52 - board.length - 4; // runouts per non-conflicting hand pair
    return node;
  }

  // Showdown data for a river board: hand scores and ascending orders.
  river(board) {
    const key = [...board].sort((a, b) => a - b).join(',');
    let r = this.rivers.get(key);
    if (r) return r;
    r = { board: board.slice(), score: [], order: [] };
    const cards = new Int32Array(7);
    board.forEach((x, i) => (cards[2 + i] = x));
    const onBoard = new Uint8Array(52);
    for (const x of board) onBoard[x] = 1;
    for (let p = 0; p < 2; p++) {
      const sc = new Int32Array(this.n[p]);
      const ord = [];
      for (let i = 0; i < this.n[p]; i++) {
        const a = this.cardsOf[p][2 * i];
        const b = this.cardsOf[p][2 * i + 1];
        if (onBoard[a] || onBoard[b]) {
          sc[i] = -1;
          continue;
        }
        cards[0] = a;
        cards[1] = b;
        sc[i] = evaluate(cards, 7);
        ord.push(i);
      }
      ord.sort((x, y) => sc[x] - sc[y]);
      r.score.push(sc);
      r.order.push(Int32Array.from(ord));
    }
    this.rivers.set(key, r);
    return r;
  }

  allocate() {
    let bytes = 0;
    for (const node of this.nodes) {
      if (node.kind !== ACT) continue;
      const size = node.types.length * this.n[node.player];
      node.regret = new Float32Array(size);
      node.sum = node.s < this.sumStreets ? new Float32Array(size) : null;
      bytes += size * 4 * (node.sum ? 2 : 1);
    }
    this.bytes = bytes;
  }

  stats() {
    const count = (k) => this.nodes.filter((n) => n.kind === k).length;
    return { nodes: this.nodes.length, act: count(ACT), chance: count(CHANCE), rivers: this.rivers.size, hands: this.n.slice(), mb: Math.round(this.bytes / 1e6) };
  }

  // ---- scratch buffers ----------------------------------------------------------------
  // Typed-array allocation dominates small nodes, so traversal reuses one set
  // of buffers per tree depth (a node's result stays valid until its parent
  // has consumed it).

  setupBuffers() {
    this.maxN = Math.max(this.n[0], this.n[1]);
    this.maxA = 1;
    for (const node of this.nodes) {
      if (node.kind !== ACT) continue;
      this.maxA = Math.max(this.maxA, node.types.length);
      node.nLocked = node.locked.filter(Boolean).length;
      node.aggrMask = Uint8Array.from(node.types, (t) => (t === 'bet' || t === 'raise' || t === 'allin' ? 1 : 0));
    }
    this.bufs = [];
    this.cardSum = new Float64Array(52);
    this.win = new Float64Array(this.maxN);
    this.lose = new Float64Array(this.maxN);
    this.valid = new Float64Array(this.maxN);
  }

  buf(d) {
    let b = this.bufs[d];
    if (!b) {
      const N = this.maxN;
      b = this.bufs[d] = {
        vals: new Float64Array(N),
        child: Array.from({ length: this.maxA }, () => new Float64Array(N)),
        reach: new Float64Array(N),
        sigma: new Float64Array(this.maxA * N),
        ro: new Float64Array(N),
        rs: new Float64Array(N),
      };
    }
    return b;
  }

  // ---- values at terminals ---------------------------------------------------------

  // out[i] = Σ_j r[j] over the opponent's hands that share no card with p's hand i.
  blockedSums(p, r, out = new Float64Array(this.n[p])) {
    const opp = 1 - p;
    const cardSum = this.cardSum;
    cardSum.fill(0);
    const oc = this.cardsOf[opp];
    const nO = this.n[opp];
    let total = 0;
    for (let j = 0; j < nO; j++) {
      const v = r[j];
      if (v === 0) continue;
      total += v;
      cardSum[oc[2 * j]] += v;
      cardSum[oc[2 * j + 1]] += v;
    }
    const mc = this.cardsOf[p];
    const same = this.sameIdx[p];
    const nP = this.n[p];
    for (let i = 0; i < nP; i++) {
      const sIdx = same[i];
      out[i] = total - cardSum[mc[2 * i]] - cardSum[mc[2 * i + 1]] + (sIdx >= 0 ? r[sIdx] : 0);
    }
    return out;
  }

  // this.win[i] = Σ r[j] over opponent hands that p's hand i beats (no shared
  // cards); this.lose likewise. Hands blocked by the board are left untouched.
  showdownSums(p, r, river) {
    const opp = 1 - p;
    const myScore = river.score[p];
    const myOrd = river.order[p];
    const opScore = river.score[opp];
    const opOrd = river.order[opp];
    const mc = this.cardsOf[p];
    const oc = this.cardsOf[opp];
    const win = this.win;
    const lose = this.lose;
    const cardSum = this.cardSum;
    cardSum.fill(0);
    let total = 0;
    let j = 0;
    const nOrd = opOrd.length;
    for (let k = 0; k < myOrd.length; k++) {
      const i = myOrd[k];
      const s = myScore[i];
      while (j < nOrd && opScore[opOrd[j]] < s) {
        const o = opOrd[j++];
        const v = r[o];
        total += v;
        cardSum[oc[2 * o]] += v;
        cardSum[oc[2 * o + 1]] += v;
      }
      win[i] = total - cardSum[mc[2 * i]] - cardSum[mc[2 * i + 1]];
    }
    cardSum.fill(0);
    total = 0;
    j = nOrd - 1;
    for (let k = myOrd.length - 1; k >= 0; k--) {
      const i = myOrd[k];
      const s = myScore[i];
      while (j >= 0 && opScore[opOrd[j]] > s) {
        const o = opOrd[j--];
        const v = r[o];
        total += v;
        cardSum[oc[2 * o]] += v;
        cardSum[oc[2 * o + 1]] += v;
      }
      lose[i] = total - cardSum[mc[2 * i]] - cardSum[mc[2 * i + 1]];
    }
  }

  terminal(node, p, r, out) {
    const nP = this.n[p];
    const valid = this.blockedSums(p, r, out);
    if (node.kind === FOLD) {
      const payoff = node.folder === p ? -node.c[p] : this.pot + node.c[1 - p];
      for (let i = 0; i < nP; i++) valid[i] *= payoff;
      return valid;
    }
    const c = node.c[0];
    const total = this.pot + 2 * c;
    if (node.kind === EQUITY) {
      const eq = this.equityDot(p, r, valid);
      for (let i = 0; i < nP; i++) out[i] = total * eq[i] - c * valid[i];
      return out;
    }
    this.showdownSums(p, r, node.river);
    const score = node.river.score[p];
    const win = this.win;
    const lose = this.lose;
    for (let i = 0; i < nP; i++) {
      if (score[i] < 0) {
        out[i] = 0; // hand shares a card with the board: never reaches here
        continue;
      }
      const v = valid[i];
      out[i] = total * (0.5 * (v + win[i] - lose[i])) - c * v;
    }
    return out;
  }

  equityDot(p, r, valid) {
    const { E, n } = this;
    const n1 = n[1];
    if (p === 0) {
      const out = new Float64Array(n[0]);
      for (let i = 0; i < n[0]; i++) {
        let s = 0;
        const row = i * n1;
        for (let j = 0; j < n1; j++) s += E[row + j] * r[j];
        out[i] = s;
      }
      return out;
    }
    const out = new Float64Array(n1);
    for (let i = 0; i < n[0]; i++) {
      const ri = r[i];
      if (ri === 0) continue;
      const row = i * n1;
      for (let j = 0; j < n1; j++) out[j] += E[row + j] * ri;
    }
    for (let j = 0; j < n1; j++) out[j] = valid[j] - out[j];
    return out;
  }

  // ---- strategies ------------------------------------------------------------------

  // Regret matching+ over the unlocked actions; locked actions get a tiny
  // probability proportional to how often the hand is aggressive.
  current(node, out = new Float64Array(node.types.length * this.n[node.player])) {
    const A = node.types.length;
    const nP = this.n[node.player];
    const R = node.regret;
    const locked = node.locked;
    const nLocked = node.nLocked;
    const mask = node.aggrMask;
    const uniform = 1 / (A - nLocked);
    if (!nLocked) {
      for (let i = 0; i < nP; i++) {
        let sum = 0;
        for (let a = 0; a < A; a++) {
          const r = R[a * nP + i];
          if (r > 0) sum += r;
        }
        if (sum > 0) for (let a = 0; a < A; a++) {
          const r = R[a * nP + i];
          out[a * nP + i] = r > 0 ? r / sum : 0;
        }
        else for (let a = 0; a < A; a++) out[a * nP + i] = uniform;
      }
      return node.fixed ? this.applyFixed(node, out) : out;
    }
    for (let i = 0; i < nP; i++) {
      let sum = 0;
      for (let a = 0; a < A; a++) if (!locked[a] && R[a * nP + i] > 0) sum += R[a * nP + i];
      let aggr = 0;
      for (let a = 0; a < A; a++) {
        if (locked[a]) continue;
        const r = R[a * nP + i];
        const v = sum > 0 ? (r > 0 ? r / sum : 0) : uniform;
        out[a * nP + i] = v;
        if (mask[a]) aggr += v;
      }
      const each = LOCK_EPS * (aggr + 0.02);
      const keep = 1 - each * nLocked;
      for (let a = 0; a < A; a++) out[a * nP + i] = locked[a] ? each : out[a * nP + i] * keep;
    }
    return node.fixed ? this.applyFixed(node, out) : out;
  }

  // Final strategy used for play and evaluation: the average where it is
  // stored (first `sumStreets` streets), else the current CFR+ strategy.
  strategy(node, out = new Float64Array(node.types.length * this.n[node.player])) {
    if (!node.sum) return this.current(node, out);
    const A = node.types.length;
    const nP = this.n[node.player];
    const S = node.sum;
    for (let i = 0; i < nP; i++) {
      let sum = 0;
      for (let a = 0; a < A; a++) sum += S[a * nP + i];
      for (let a = 0; a < A; a++) out[a * nP + i] = sum > 0 ? S[a * nP + i] / sum : 1 / A;
    }
    return node.fixed ? this.applyFixed(node, out) : out;
  }

  // ---- CFR+ ----------------------------------------------------------------------------

  run(iterations, onProgress) {
    const t0 = Date.now();
    for (let k = 0; k < iterations; k++) {
      const t = ++this.iterations;
      if (this.cfg.algorithm === 'dcfr') {
        // DCFR(α=1.5, β=0, γ=2), Brown & Sandholm 2019, applied lazily.
        const tp = t - 1;
        const pa = tp ** 1.5;
        this.discount = { pos: tp ? pa / (pa + 1) : 0, neg: 0.5, avg: tp ? (tp / t) ** 2 : 0 };
      }
      for (let p = 0; p < 2; p++) this.cfr(this.root, p, this.weights[1 - p], this.weights[p], t, 0);
      if (onProgress) onProgress(k + 1, iterations);
    }
    this.ms = (this.ms || 0) + Date.now() - t0;
  }

  // Counterfactual values of p's hands at `node` (written to the depth-d
  // buffer), updating p's regrets and strategy sums on the way.
  cfr(node, p, rOpp, rSelf, t, d) {
    const b = this.buf(d);
    if (node.kind === CHANCE) return this.chance(node, p, rOpp, rSelf, b, (child, ro, rs) => this.cfr(child, p, ro, rs, t, d + 1));
    if (node.kind !== ACT) return this.terminal(node, p, rOpp, b.vals);
    const A = node.types.length;
    const nP = this.n[node.player];
    const sigma = this.current(node, b.sigma);
    const values = b.vals;
    if (node.player === p) {
      const reach = b.reach;
      for (let a = 0; a < A; a++) {
        const off = a * nP;
        for (let i = 0; i < nP; i++) reach[i] = rSelf[i] * sigma[off + i];
        const v = this.cfr(node.children[a], p, rOpp, reach, t, d + 1);
        const keep = b.child[a];
        for (let i = 0; i < nP; i++) keep[i] = v[i];
      }
      values.fill(0, 0, nP);
      for (let a = 0; a < A; a++) {
        const v = b.child[a];
        const off = a * nP;
        for (let i = 0; i < nP; i++) values[i] += sigma[off + i] * v[i];
      }
      const R = node.regret;
      const S = node.sum;
      const dc = this.discount;
      for (let a = 0; a < A; a++) {
        const v = b.child[a];
        const off = a * nP;
        if (dc) {
          // Discounted CFR: shrink past regrets, keep negatives.
          for (let i = 0; i < nP; i++) {
            const r = R[off + i];
            R[off + i] = r * (r > 0 ? dc.pos : dc.neg) + v[i] - values[i];
          }
          if (S) for (let i = 0; i < nP; i++) S[off + i] = S[off + i] * dc.avg + rSelf[i] * sigma[off + i];
        } else {
          for (let i = 0; i < nP; i++) {
            const x = R[off + i] + v[i] - values[i];
            R[off + i] = x > 0 ? x : 0;
          }
          if (S) for (let i = 0; i < nP; i++) S[off + i] += t * rSelf[i] * sigma[off + i];
        }
      }
      return values;
    }
    const nMe = this.n[p];
    values.fill(0, 0, nMe);
    const reach = b.reach;
    for (let a = 0; a < A; a++) {
      const off = a * nP;
      let any = false;
      for (let j = 0; j < nP; j++) {
        const x = rOpp[j] * sigma[off + j];
        reach[j] = x;
        if (x > 0) any = true;
      }
      if (!any) {
        // The opponent never gets here, so p's values are zero and its regrets
        // don't move; p's average strategy must still be accumulated, or the
        // line stays exploitable if the opponent later deviates into it.
        this.accumulate(node.children[a], p, rSelf, t, d + 1);
        continue;
      }
      const v = this.cfr(node.children[a], p, reach, rSelf, t, d + 1);
      for (let i = 0; i < nMe; i++) values[i] += v[i];
    }
    return values;
  }

  // Strategy-sum update only (no values), for subtrees the opponent can't reach.
  accumulate(node, p, rSelf, t, d) {
    if (node.kind === CHANCE) {
      const b = this.buf(d);
      const nP = this.n[p];
      const mine = this.withCard[p];
      for (let k = 0; k < node.reps.length; k++) {
        const rs = b.rs;
        for (let i = 0; i < nP; i++) rs[i] = rSelf[i];
        for (const i of mine[node.reps[k]]) rs[i] = 0;
        this.accumulate(node.children[k], p, rs, t, d + 1);
      }
      return;
    }
    if (node.kind !== ACT) return;
    const A = node.types.length;
    if (node.player !== p) {
      for (let a = 0; a < A; a++) this.accumulate(node.children[a], p, rSelf, t, d + 1);
      return;
    }
    const nP = this.n[p];
    let any = false;
    for (let i = 0; i < nP; i++) if (rSelf[i] > 0) { any = true; break; }
    if (!any || !node.sum) return;
    const b = this.buf(d);
    const sigma = this.current(node, b.sigma);
    const S = node.sum;
    const dc = this.discount;
    for (let a = 0; a < A; a++) {
      const off = a * nP;
      if (dc) for (let i = 0; i < nP; i++) S[off + i] = S[off + i] * dc.avg + rSelf[i] * sigma[off + i];
      else for (let i = 0; i < nP; i++) S[off + i] += t * rSelf[i] * sigma[off + i];
    }
    const reach = b.reach;
    for (let a = 0; a < A; a++) {
      const off = a * nP;
      for (let i = 0; i < nP; i++) reach[i] = rSelf[i] * sigma[off + i];
      this.accumulate(node.children[a], p, reach, t, d + 1);
    }
  }

  // Chance node: solve one representative card per suit-isomorphism orbit and
  // permute its values onto the other cards of the orbit.
  chance(node, p, rOpp, rSelf, b, recurse) {
    const opp = 1 - p;
    const nP = this.n[p];
    const nO = this.n[opp];
    const values = b.vals;
    values.fill(0, 0, nP);
    const mine = this.withCard[p];
    const theirs = this.withCard[opp];
    const ro = b.ro;
    const rs = rSelf ? b.rs : null;
    for (let k = 0; k < node.reps.length; k++) {
      const card = node.reps[k];
      for (let j = 0; j < nO; j++) ro[j] = rOpp[j];
      const blockedOpp = theirs[card];
      for (let x = 0; x < blockedOpp.length; x++) ro[blockedOpp[x]] = 0;
      if (rs) {
        for (let i = 0; i < nP; i++) rs[i] = rSelf[i];
        const bm = mine[card];
        for (let x = 0; x < bm.length; x++) rs[bm[x]] = 0;
      }
      const v = recurse(node.children[k], ro, rs);
      const orbit = node.orbits[k];
      for (let o = 0; o < orbit.length; o++) {
        const map = this.permLocal[p][orbit[o].gInv];
        if (orbit[o].gInv === 0) for (let i = 0; i < nP; i++) values[i] += v[i];
        else for (let i = 0; i < nP; i++) values[i] += v[map[i]];
        // Hands holding the dealt card don't see this runout.
        const bm = mine[orbit[o].card];
        for (let x = 0; x < bm.length; x++) values[bm[x]] -= v[map[bm[x]]];
      }
    }
    const d = node.denom;
    for (let i = 0; i < nP; i++) values[i] /= d;
    return values;
  }

  // ---- evaluation --------------------------------------------------------------------------

  // Values of p's hands at `node` given the opponent's reach. mode:
  //   'avg'     both follow the solved strategy
  //   'br'      p best-responds
  //   'exploit' p best-responds; the opponent follows the solution skewed
  //             by `profile` tendencies
  // record(node, childValues, nP), if given, is called at each of p's action
  // nodes with the per-action values of all p's hands (valid during the call).
  evaluate(node, p, rOpp, mode, profile, d = 0, record = null) {
    const b = this.buf(d);
    if (node.kind === CHANCE) return this.chance(node, p, rOpp, null, b, (child, ro) => this.evaluate(child, p, ro, mode, profile, d + 1, record));
    if (node.kind !== ACT) return this.terminal(node, p, rOpp, b.vals);
    const A = node.types.length;
    const nP = this.n[node.player];
    const values = b.vals;
    if (node.player === p) {
      for (let a = 0; a < A; a++) {
        const v = this.evaluate(node.children[a], p, rOpp, mode, profile, d + 1, record);
        const keep = b.child[a];
        for (let i = 0; i < nP; i++) keep[i] = v[i];
      }
      if (record) record(node, b.child, nP, rOpp);
      if (mode === 'avg') {
        const sigma = this.strategy(node, b.sigma);
        values.fill(0, 0, nP);
        for (let a = 0; a < A; a++) {
          const v = b.child[a];
          const off = a * nP;
          for (let i = 0; i < nP; i++) values[i] += sigma[off + i] * v[i];
        }
      } else {
        // A best response in the solved game can't use the locked sizes; the
        // exploit (vs profile) may use any size.
        values.fill(-Infinity, 0, nP);
        for (let a = 0; a < A; a++) {
          if (mode === 'br' && node.locked[a]) continue;
          const v = b.child[a];
          for (let i = 0; i < nP; i++) if (v[i] > values[i]) values[i] = v[i];
        }
        // Node-locked hands can't deviate: they play their fixed strategy.
        if (node.fixed) {
          const F = node.fixed;
          const M = node.fixedMask;
          for (let i = 0; i < nP; i++) {
            if (!M[i]) continue;
            let x = 0;
            for (let a = 0; a < A; a++) x += F[a * nP + i] * b.child[a][i];
            values[i] = x;
          }
        }
      }
      return values;
    }
    const sigma = mode === 'exploit' ? this.skewed(node, profile, b.sigma) : this.strategy(node, b.sigma);
    const nMe = this.n[p];
    values.fill(0, 0, nMe);
    const reach = b.reach;
    for (let a = 0; a < A; a++) {
      const off = a * nP;
      let any = false;
      for (let j = 0; j < nP; j++) {
        const x = rOpp[j] * sigma[off + j];
        reach[j] = x;
        if (x > 0) any = true;
      }
      if (!any) continue;
      const v = this.evaluate(node.children[a], p, reach, mode, profile, d + 1, record);
      for (let i = 0; i < nMe; i++) values[i] += v[i];
    }
    return values;
  }

  // Strategy of node.player skewed by profile tendencies, per hand.
  skewed(node, profile, out = new Float64Array(node.types.length * this.n[node.player])) {
    const sigma = this.strategy(node, out);
    if (!profile || profile === 'pro') return sigma;
    const A = node.types.length;
    const nP = this.n[node.player];
    const strength = this.strength(node.player, node.board);
    const info = node.skewInfo ||= skewInfo(node.types, node.locked);
    const probs = this.probScratch ||= new Float64Array(16);
    for (let i = 0; i < nP; i++) {
      for (let a = 0; a < A; a++) probs[a] = sigma[a * nP + i];
      skewInPlace(profile, info, probs, strength[i]);
      for (let a = 0; a < A; a++) sigma[a * nP + i] = probs[a];
    }
    return sigma;
  }

  // Equity of each of p's hands against the opponent's starting range on
  // `board`, averaged over the remaining runouts (memoised per board).
  strength(p, board) {
    this.strengthCache ||= new Map();
    const key = `${p}:${[...board].sort((a, b) => a - b).join(',')}`;
    let s = this.strengthCache.get(key);
    if (s) return s;
    const opp = this.weights[1 - p];
    s = new Float64Array(this.n[p]);
    if (board.length === 5) {
      const valid = this.blockedSums(p, opp);
      this.showdownSums(p, opp, this.river(board));
      const { win, lose } = this;
      const score = this.river(board).score[p];
      for (let i = 0; i < s.length; i++) s[i] = score[i] >= 0 && valid[i] > 0 ? (0.5 * (valid[i] + win[i] - lose[i])) / valid[i] : 0.5;
    } else {
      const onBoard = new Set(board);
      const cnt = new Float64Array(this.n[p]);
      for (let card = 0; card < 52; card++) {
        if (onBoard.has(card)) continue;
        const sub = this.strength(p, [...board, card]);
        const blocked = new Set(this.withCard[p][card]);
        for (let i = 0; i < s.length; i++) {
          if (blocked.has(i)) continue;
          s[i] += sub[i];
          cnt[i]++;
        }
      }
      for (let i = 0; i < s.length; i++) s[i] = cnt[i] ? s[i] / cnt[i] : 0.5;
      // River boards below a turn are only needed for this average.
      if (board.length === 4) for (const k of [...this.strengthCache.keys()]) if (k.split(',').length === 5 && !this.keepRiverStrength) this.strengthCache.delete(k);
    }
    this.strengthCache.set(key, s);
    return s;
  }

  // Average gain of a best-responding opponent, as a fraction of the pot.
  exploitability() {
    let sum = 0;
    for (let p = 0; p < 2; p++) sum += this.rootValue(p, 'br');
    return Math.max(0, (sum - this.pot) / 2 / this.pot);
  }

  // Expected value per unit of range weight for p at the root.
  rootValue(p, mode, profile) {
    const w = this.weights[p];
    const opp = this.weights[1 - p];
    const v = this.evaluate(this.root, p, opp, mode, profile);
    const z = this.blockedSums(p, opp);
    let num = 0;
    let den = 0;
    for (let i = 0; i < w.length; i++) {
      num += w[i] * v[i];
      den += w[i] * z[i];
    }
    return num / den;
  }

  // ---- queries used by the drill -----------------------------------------------------

  // Follow action indices from the root through the first street. Returns the
  // node and both players' reach (local weights) at it.
  walk(path) {
    let node = this.root;
    const reach = [this.weights[0].slice(), this.weights[1].slice()];
    for (const a of path) {
      if (node.kind !== ACT) throw new Error('Path runs past the end of the street');
      const sigma = this.strategy(node);
      const nP = this.n[node.player];
      const r = reach[node.player];
      for (let i = 0; i < nP; i++) r[i] *= sigma[a * nP + i];
      node = node.children[a];
    }
    return { node, reach };
  }

  // Per-action probabilities for one hand (local index) at an action node.
  handStrategy(node, i) {
    const sigma = this.strategy(node);
    const nP = this.n[node.player];
    return node.types.map((_, a) => sigma[a * nP + i]);
  }

  // Range-wide action frequencies at a node for the acting player.
  rangeStrategy(node, reach) {
    const sigma = this.strategy(node);
    const nP = this.n[node.player];
    const out = node.types.map(() => 0);
    let tot = 0;
    for (let i = 0; i < nP; i++) {
      tot += reach[i];
      for (let a = 0; a < out.length; a++) out[a] += reach[i] * sigma[a * nP + i];
    }
    return out.map((x) => (tot > 0 ? x / tot : 0));
  }

  // EV (dollars, from the start of the solve) of each action at `node` for
  // the acting player's hand i, given the opponent's reach. mode 'avg' (GTO,
  // both follow the solution afterwards) or 'exploit' (vs profile, hand plays
  // a best response afterwards).
  actionValues(node, i, rOpp, mode = 'avg', profile) {
    const p = node.player;
    const valid = this.blockedSums(p, rOpp)[i];
    return node.children.map((child) => {
      const v = this.evaluate(child, p, rOpp, mode, profile);
      return valid > 0 ? v[i] / valid : 0;
    });
  }

  // Ranges (1326-long, global combo index) from local reach vectors.
  globalRanges(reach, floor = 0) {
    return [0, 1].map((p) => {
      const out = new Float64Array(1326);
      let max = 0;
      for (const x of reach[p]) max = Math.max(max, x);
      this.hands[p].forEach((k, i) => (out[k] = Math.max(reach[p][i], floor * max)));
      return out;
    });
  }

  describe(node) {
    return { kind: ['act', 'fold', 'show', 'chance', 'equity'][node.kind], player: node.player, c: node.c, types: node.types, tos: node.tos, locked: node.locked };
  }
}

export const KIND = { ACT, FOLD, SHOW, CHANCE, EQUITY };

// Bet/raise amounts, shared by the tree and the UI. Amounts are cumulative
// chips put in since the start of the solve; base = both players' amount at
// the start of the current street.
export function cappedTo(to, base, stack) {
  return to - base >= ALLIN_SHARE * (stack - base) ? stack : Math.min(stack, to);
}
export function betTo(size, base, c, pot, stack) {
  if (size === 'allin') return stack;
  return cappedTo(base + Math.max(MIN_BET, Math.round(size * (pot + c[0] + c[1]))), base, stack);
}
export function raiseTo(base, facing, stack, aggr, maxAggression = MAX_AGGRESSION, mult = RAISE_MULT) {
  return aggr >= maxAggression - 1 ? stack : cappedTo(base + mult * (facing - base), base, stack);
}

// E[i * n1 + j] = equity of hands0[i] vs hands1[j] over every runout; 0 where
// they share a card. Used by the one-street size-selection pass.
export function equityMatrix(board, hands0, hands1) {
  const n0 = hands0.length;
  const n1 = hands1.length;
  const E = new Float32Array(n0 * n1);
  const dead = new Uint8Array(52);
  for (const c of board) dead[c] = 1;
  const deck = [];
  for (let c = 0; c < 52; c++) if (!dead[c]) deck.push(c);
  const cards = new Int32Array(7);
  board.forEach((c, i) => (cards[2 + i] = c));
  const s0 = new Int32Array(n0);
  const s1 = new Int32Array(n1);
  const used = new Uint8Array(52);
  const score = (hands, out) => {
    for (let i = 0; i < hands.length; i++) {
      const [a, b] = COMBOS[hands[i]];
      if (used[a] || used[b]) {
        out[i] = -1;
        continue;
      }
      cards[0] = a;
      cards[1] = b;
      out[i] = evaluate(cards, 7);
    }
  };
  const runout = () => {
    score(hands0, s0);
    score(hands1, s1);
    for (let i = 0; i < n0; i++) {
      const si = s0[i];
      if (si < 0) continue;
      const row = i * n1;
      for (let j = 0; j < n1; j++) {
        const sj = s1[j];
        if (sj < 0) continue;
        if (si > sj) E[row + j] += 1;
        else if (si === sj) E[row + j] += 0.5;
      }
    }
  };
  const need = 5 - board.length;
  let runouts;
  if (need === 0) {
    runout();
    runouts = 1;
  } else if (need === 1) {
    for (const x of deck) {
      used[x] = 1;
      cards[6] = x;
      runout();
      used[x] = 0;
    }
    runouts = deck.length - 4;
  } else {
    for (let p = 0; p < deck.length; p++) {
      used[deck[p]] = 1;
      cards[5] = deck[p];
      for (let q = p + 1; q < deck.length; q++) {
        used[deck[q]] = 1;
        cards[6] = deck[q];
        runout();
        used[deck[q]] = 0;
      }
      used[deck[p]] = 0;
    }
    const m = deck.length - 4;
    runouts = (m * (m - 1)) / 2;
  }
  for (let i = 0; i < n0; i++) {
    const [a, b] = COMBOS[hands0[i]];
    const row = i * n1;
    for (let j = 0; j < n1; j++) {
      const [c, d] = COMBOS[hands1[j]];
      E[row + j] = a === c || a === d || b === c || b === d ? 0 : E[row + j] / runouts;
    }
  }
  return E;
}

// Pick one bet size per player for a street: solve the street alone with
// every candidate size (later streets valued at equity, exact on the river)
// and keep each player's most-used size at their first chance to bet.
export function chooseSizes({ board, pot, stack, ranges, candidates = BET_SIZES, iterations = 100, start }) {
  const s = new Solver({ board, pot, stack, ranges, sizes: [candidates, candidates], leaf: 'equity', start, sumStreets: 1 });
  s.run(iterations);
  // OOP's first bet is at the root; IP's first bet is after OOP checks.
  const sizeAt = (node, player) => {
    if (!node || node.kind !== ACT || node.player !== player) return candidates[1];
    const reach = s.walk(pathTo(s, node)).reach[player];
    const freq = s.rangeStrategy(node, reach);
    let best = -1;
    node.types.forEach((t, a) => {
      if ((t === 'bet' || t === 'allin') && (best < 0 || freq[a] > freq[best])) best = a;
    });
    if (best < 0) return candidates[1];
    const to = node.tos[best];
    return candidates.find((f) => s.betTo(f, Math.min(node.c[0], node.c[1]), node.c) === to) ?? candidates[1];
  };
  const root = s.root;
  const oop = root.player === 0 ? sizeAt(root, 0) : candidates[1];
  const ipNode = root.player === 1 ? root : root.children[root.types.indexOf('check')];
  const ip = sizeAt(ipNode, 1);
  return { sizes: [oop, ip], solver: s };
}

function pathTo(s, target) {
  // Depth-first search for the action path from the root to `target`.
  const stack = [[s.root, []]];
  while (stack.length) {
    const [node, path] = stack.pop();
    if (node === target) return path;
    if (node.kind !== ACT) continue;
    node.children.forEach((c, a) => stack.push([c, [...path, a]]));
  }
  return [];
}
