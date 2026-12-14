// 9-handed preflop solver: CFR over the preflop tree with the trainer's own
// raise sizes (js/sizing.js), producing mixed charts per stack depth.
//
// Game model (approximations, all stated in the docs):
//   * Hands are the 169 classes. Card removal between the players still in
//     a pot is exact on average (COMPAT: compatible combos of j given a combo
//     of i); folded players' hands are treated as independent of ours.
//   * Postflop is not played: a pot that sees a flop pays each player a share
//     of the pot from preflop equity, adjusted by an equity-realization model
//     (position, initiative, hand strength, playability) fitted to our own
//     postflop solves (scripts/calibrate.mjs). Zero-sum; 3-way pots combine
//     pairwise shares.
//   * Tree: fold / call / raise at every decision. Opens are 5bb, the SB can
//     limp, the BB can iso-raise a limp (6bb); 3-bet (4 + callers) x, 4-bet
//     (2.5 + 0.5 x callers) x, then all-in; a raise leaving under 25% of the
//     stack is all-in (SNAP_SHARE). At most 3 players see a flop in a
//     single-raised pot and 2 in a 3-bet or bigger pot: past that cap a
//     player may only fold or raise.
// Units are big blinds; values are a player's net chips from the start.

import { ALL_HANDS, comboCount, combosOf } from './cards.js';
import { evaluate, cardId } from './equity.js';
import { SNAP_SHARE } from './sizing.js';

export const POSITIONS = ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
export const N_CLASSES = 169;
export const CLASSES = ALL_HANDS; // grid order: 'AA', 'AKs', ... '22'
export const WEIGHTS = Float64Array.from(CLASSES, comboCount);
const SB = 7;
const BB = 8;
// Postflop order: SB, BB, then UTG..BTN. Higher = acts later (in position).
const POSTFLOP_RANK = [2, 3, 4, 5, 6, 7, 8, 0, 1];
export const OPEN_BB = 5;

// ---- hand classes ----------------------------------------------------------------

const RANK_ORDER = 'AKQJT98765432';
const rankOf = (r) => 12 - RANK_ORDER.indexOf(r); // A = 12 ... 2 = 0

// Playability features: what, beyond raw equity, decides how much of its
// equity a hand realizes postflop. Realization differences between two hands
// are weighted per feature (REALIZATION, fitted by scripts/calibrate.mjs).
export const FEATURES = ['suited', 'connected', 'pair', 'high'];
export function features(key) {
  const hi = rankOf(key[0]);
  const lo = rankOf(key[1]);
  if (key.length === 2) return [0, 0, 1, hi / 12];
  let gap = hi - lo - 1;
  if (hi === 12 && lo <= 3) gap = 3 - lo; // wheel aces
  return [key[2] === 's' ? 1 : 0, [1, 0.7, 0.4, 0.15][gap] || 0, 0, (hi + lo) / 24];
}
export const FEAT = CLASSES.map(features);

// COMPAT[i * 169 + j]: average number of combos of class j compatible with
// one combo of class i (no shared card).
export const COMPAT = (() => {
  const ids = CLASSES.map((k) => combosOf(k).map(([a, b]) => [cardId(a), cardId(b)]));
  const out = new Float64Array(N_CLASSES * N_CLASSES);
  for (let i = 0; i < N_CLASSES; i++) {
    for (let j = 0; j < N_CLASSES; j++) {
      let n = 0;
      for (const [a, b] of ids[i]) for (const [c, d] of ids[j]) if (a !== c && a !== d && b !== c && b !== d) n++;
      out[i * N_CLASSES + j] = n / ids[i].length;
    }
  }
  return out;
})();
// A combo of i leaves 1225 of 1326 combos: scale for scalar (blocker-free) masses.
const FREE = 1225 / 1326;

// ---- preflop equity table ------------------------------------------------------

// equity[i * 169 + j] = all-in equity of class i vs class j (ties split),
// sampled: `trials` random compatible combo pairs and boards per class pair.
export function equityTable(rng, trials = 20000, onRow) {
  const ids = CLASSES.map((k) => combosOf(k).map(([a, b]) => [cardId(a), cardId(b)]));
  const eq = new Float64Array(N_CLASSES * N_CLASSES);
  const cards = new Int32Array(7);
  const used = new Uint8Array(52);
  for (let i = 0; i < N_CLASSES; i++) {
    for (let j = i; j < N_CLASSES; j++) {
      let win = 0;
      let n = 0;
      for (let t = 0; t < trials; t++) {
        const [a, b] = ids[i][Math.floor(rng() * ids[i].length)];
        const [c, d] = ids[j][Math.floor(rng() * ids[j].length)];
        if (a === c || a === d || b === c || b === d) { t--; continue; }
        used.fill(0);
        used[a] = used[b] = used[c] = used[d] = 1;
        for (let k = 0; k < 5; k++) {
          let x;
          do x = Math.floor(rng() * 52); while (used[x]);
          used[x] = 1;
          cards[2 + k] = x;
        }
        cards[0] = a; cards[1] = b;
        const s1 = evaluate(cards, 7);
        cards[0] = c; cards[1] = d;
        const s2 = evaluate(cards, 7);
        win += s1 > s2 ? 1 : s1 === s2 ? 0.5 : 0;
        n++;
      }
      eq[i * N_CLASSES + j] = win / n;
      eq[j * N_CLASSES + i] = 1 - win / n;
    }
    if (onRow) onRow(i);
  }
  return eq;
}

// ---- equity realization ------------------------------------------------------------

// Heads-up pot share of hand i (player p) vs hand j (player o), raw equity e:
//   share = e + sum_k c_k(spr) * T_k
// with terms T_k (each flips sign from o's side, so shares stay zero-sum):
//   position    +1 if p is in position, -1 if o is
//   initiative  +1 if p made the last preflop raise, -1 if o did, 0 in a limped pot
//   sharpen     2e - 1             (strong hands get paid, weak ones fold)
//   suited, connected, pair, high: F_f(i) - F_f(j) (FEATURES)
//   strong      H(i) - H(j), H = max(0, s - 0.55), s = equity vs a random hand
//               (handStrength): strong hands win more than their equity
//   premium     the same with max(0, s - 0.7)
//   pairRank    P(i) - P(j), P = rank / 12 for a pair, else 0
//   initiativeSuited ... initiativePairRank  initiative sign * (F(i) + F(j))
//               for each hand feature F above: a hand is worth something
//               different to the raiser than to the caller
// The hand-level terms are hinges, 0 for hands weaker than about K9o, so hands
// the calibration ranges rarely hold (trash) fall back to equity and
// playability instead of an extrapolated curve. Single matchups stay near
// [0, 1]; an earlier cubic in e left that range on dominated pairs.
// A share can still leave [0, 1]: a hand that wins stacks wins more than the pot.
// Each coefficient is a mix of two curves in the stack-to-pot ratio behind,
//   c_k(spr) = sum_b coef[k][b] * spr / (spr + BASES[b]),
// so all-in pots pay raw equity. The default is a guess; data/preflop/realization.json
// (fitted to postflop solves by scripts/calibrate.mjs) replaces it.
const HAND_TERMS = [...FEATURES, 'strong', 'premium', 'pairRank'];
export const TERMS = ['position', 'initiative', 'sharpen', ...HAND_TERMS, ...HAND_TERMS.map((t) => `initiative${t[0].toUpperCase()}${t.slice(1)}`)];
// Terms that flip with the position sign d or the initiative sign a.
export const TERM_SIGN = TERMS.map((t) => (t === 'position' ? 'd' : t.startsWith('initiative') ? 'a' : null));
export const BASES = [1, 8];
export const REALIZATION = {
  source: 'default (unfitted guess)',
  terms: TERMS,
  bases: BASES,
  coef: [0.15, 0.08, 0.15, 0.15, 0.08, 0.4, 0.2, ...Array(10).fill(0)].map((c) => [0, c]),
};
const PAIR_RANK = CLASSES.map((k) => (k.length === 2 ? rankOf(k[0]) / 12 : 0));
const STRONG = 0.55;
const PREMIUM = 0.7;
// Equity of each class against a random hand, with card removal.
export function handStrength(eq) {
  const s = new Float64Array(N_CLASSES);
  for (let i = 0; i < N_CLASSES; i++) {
    let v = 0;
    let m = 0;
    for (let j = 0; j < N_CLASSES; j++) {
      const w = COMPAT[i * N_CLASSES + j];
      v += w * eq[i * N_CLASSES + j];
      m += w;
    }
    s[i] = v / m;
  }
  return s;
}
// Coefficients c_k at one stack-to-pot ratio.
export function realization(spr, model = REALIZATION) {
  const bases = model.bases || BASES;
  return TERMS.map((term, k) => {
    const row = model.coef[model.terms.indexOf(term)];
    if (!row || !(spr > 0)) return 0;
    return row.reduce((sum, c, b) => sum + (c * spr) / (spr + bases[b]), 0);
  });
}
// The terms for classes i vs j: e = equity of i, d = position sign,
// a = initiative sign, hs = handStrength(eq).
const handFeatures = (h, hs) => [...FEAT[h], Math.max(0, hs[h] - STRONG), Math.max(0, hs[h] - PREMIUM), PAIR_RANK[h]];
export function termValues(e, i, j, d, a, hs) {
  const Fi = handFeatures(i, hs);
  const Fj = handFeatures(j, hs);
  return [d, a, 2 * e - 1, ...Fi.map((f, k) => f - Fj[k]), ...Fi.map((f, k) => a * (f + Fj[k]))];
}

// Matchup corrections. One formula cannot fit every matchup (it had the BB fold
// 22-99 to an UTG open the flop solves say to call, and the BTN call a BB 3-bet
// with 44-66 they say to fold), so heads-up single-raised and 3-bet pots add what
// the solves measured on top of it, per matchup, depth and hand:
//   caller's share += caller[i] - raiser[j], raiser's -= the same.
// scripts/calibrate.mjs#fitMatchups fits one number per hand, where similar hands
// share evidence, so hands nobody measured get little or none. MATCHUP_GROUPS
// are only for reporting errors.
const isPair = (k) => k.length === 2;
const facesLow = (k) => '98765432'.includes(k[1]);
export const MATCHUP_GROUPS = {
  '22-55': (k) => isPair(k) && '2345'.includes(k[0]),
  '66-99': (k) => isPair(k) && '6789'.includes(k[0]),
  'TT-QQ': (k) => isPair(k) && 'TJQ'.includes(k[0]),
  'KK-AA': (k) => isPair(k) && 'KA'.includes(k[0]),
  'A2s-A9s': (k) => k[0] === 'A' && k[2] === 's' && facesLow(k),
  'ATs-AKs': (k) => k[0] === 'A' && k[2] === 's' && !facesLow(k),
  'A2o-A9o': (k) => k[0] === 'A' && k[2] === 'o' && facesLow(k),
  'ATo-AKo': (k) => k[0] === 'A' && k[2] === 'o' && !facesLow(k),
  'suited broadway': (k) => k[2] === 's' && 'KQJ'.includes(k[0]) && !facesLow(k),
  'offsuit broadway': (k) => k[2] === 'o' && 'KQJ'.includes(k[0]) && !facesLow(k),
  'suited connectors': (k) => ['T9s', '98s', '87s', '76s', '65s', '54s'].includes(k),
};
export const GROUP_OF = CLASSES.map((k) => Object.values(MATCHUP_GROUPS).findIndex((has) => has(k)));
// The measured matchups and how much of each applies to a raiser and caller
// (position indices): seats in between mix the early and the late one.
// 3-bet pots: the opener calls in (ip) or out of position (oop). Only BTN and CO
// opens were measured, so the correction fades to none for an UTG open.
export const MATCHUPS = ['oopEarly', 'oopLate', 'ipEarly', 'ipLate', 'sb', 'threeBetIp', 'threeBetOop'];
export function matchupWeights(raiser, caller, level = 1) {
  if (level === 2) {
    if (caller > 6 || caller > raiser) return {}; // a blind's open or a cold-caller: not measured
    return raiser >= SB ? { threeBetIp: caller / 6 } : { threeBetOop: caller / 5 };
  }
  const opener = raiser;
  if (opener === SB) return { sb: 1 };
  if (opener > 6) return {}; // the BB raising a limp
  if (caller >= SB) return { oopEarly: 1 - opener / 6, oopLate: opener / 6 }; // UTG ... BTN vs a blind
  return { ipEarly: 1 - opener / 5, ipLate: opener / 5 }; // UTG ... CO vs a later seat
}
// [caller, raiser] corrections per class at a stack depth, or null.
export function matchupShift(model, raiser, caller, stack, level = 1) {
  const byDepth = model.matchups?.[stack >= 150 ? 200 : 100];
  const out = [new Float64Array(N_CLASSES), new Float64Array(N_CLASSES)];
  let any = false;
  for (const [m, w] of Object.entries(matchupWeights(raiser, caller, level))) {
    const fitted = byDepth?.[m];
    if (!fitted || !w) continue;
    any = true;
    [fitted.caller, fitted.raiser].forEach((v, r) => v.forEach((x, h) => { out[r][h] += w * x; }));
  }
  return any ? out : null;
}

// ---- tree --------------------------------------------------------------------------

const FOLD = 0;
const CALL = 1;
const RAISE = 2;
export const ACTION_NAMES = ['fold', 'call', 'raise'];

// A single-raised pot is full at this many players: nobody new may call. Players
// with money in may always call a raise. (3-bet pots were once capped at two, so
// after a squeeze the opener's call forced the cold-caller to fold, even AA: the
// others learned to squeeze and call behind it, and flat-calling looked losing.)
const MAX_SINGLE_RAISED = 3;

// State: inv[9] (bb in), folded mask, level (0 = blinds only, 1 = open or
// limp-iso, 2 = 3-bet, 3 = 4-bet, 4+ = all-in), bet (current), toAct,
// pending (bitmask of players who still have to act), limped mask,
// callers at the current level, lastRaiseTo.
function initial(stack) {
  const inv = new Float64Array(9);
  inv[SB] = 0.5;
  inv[BB] = 1;
  return { inv, folded: 0, vol: 0, level: 0, bet: 1, toAct: 0, pending: 0x1ff, limped: 0, callers: 0, lastRaiseTo: 1, stack, allin: false, aggr: -1 };
}

function raiseTarget(st) {
  const limpers = popcount(st.limped);
  let to;
  if (st.level === 0) to = OPEN_BB + limpers;
  else if (st.level === 1) to = (4 + st.callers) * st.lastRaiseTo;
  else if (st.level === 2) to = Math.round((2.5 + 0.5 * st.callers) * st.lastRaiseTo);
  else to = st.stack;
  if (to >= st.stack || st.stack - to < SNAP_SHARE * st.stack) to = st.stack;
  return to;
}

function popcount(m) {
  let n = 0;
  for (; m; m &= m - 1) n++;
  return n;
}

function matched(st) {
  let n = 0;
  for (let i = 0; i < 9; i++) if (!(st.folded >> i & 1) && st.inv[i] === st.bet) n++;
  return n;
}

function nextToAct(st, from) {
  for (let k = 1; k <= 9; k++) {
    const i = (from + k) % 9;
    if (st.pending >> i & 1) return i;
  }
  return -1;
}

function legal(st, i) {
  const out = [];
  const toCall = st.bet - st.inv[i];
  if (st.level === 0) {
    // Unopened: fold / open; the SB may also limp; the BB checks a limp or isos.
    if (i === BB) return [CALL, RAISE];
    if (i === SB) return [FOLD, CALL, RAISE];
    return [FOLD, RAISE];
  }
  if (toCall > 0) out.push(FOLD);
  const cold = !(st.vol >> i & 1);
  if (cold && st.level >= 2) return st.allin || st.bet >= st.stack ? [FOLD] : [FOLD, RAISE];
  const canCall = !cold || matched(st) < MAX_SINGLE_RAISED;
  if (canCall) out.push(CALL);
  if (!st.allin && st.bet < st.stack) out.push(RAISE);
  if (!out.length) out.push(FOLD);
  return out;
}

function apply(st, i, a) {
  const s = { ...st, inv: st.inv.slice() };
  s.pending &= ~(1 << i);
  if (a === RAISE || (a === CALL && st.bet > st.inv[i])) s.vol |= 1 << i;
  if (a === FOLD) {
    s.folded |= 1 << i;
  } else if (a === CALL) {
    if (st.level === 0 && i === SB) s.limped |= 1 << i;
    if (st.bet > st.inv[i]) s.callers = st.callers + 1;
    s.inv[i] = st.bet;
  } else {
    const to = raiseTarget(st);
    s.inv[i] = to;
    s.bet = to;
    s.lastRaiseTo = to;
    s.aggr = i;
    s.callers = 0;
    s.allin = to >= st.stack;
    s.level = st.level + 1;
    // Everyone still in must act again. Facing a 4-bet or more, players with
    // no voluntary money in fold; facing a 3-bet they may fold or cold 4-bet.
    s.pending = 0;
    for (let k = 0; k < 9; k++) {
      if (k === i || s.folded >> k & 1) continue;
      if (s.level >= 3 && !(s.vol >> k & 1)) s.folded |= 1 << k;
      else s.pending |= 1 << k;
    }
  }
  return s;
}

// Build the tree. Node: { player, actions, children, id } or terminal
// { terminal: true, inv, active (mask), pot, spr, aggr, level }.
export function buildTree(stack) {
  const nodes = [];
  let terminals = 0;
  function build(st, from, hist) {
    const alive = 0x1ff & ~st.folded;
    if (popcount(alive) === 1 || !st.pending) {
      terminals++;
      const pot = st.inv.reduce((x, y) => x + y, 0);
      const behind = st.stack - st.bet;
      return { terminal: true, inv: st.inv, active: alive, pot, spr: behind / pot, aggr: st.aggr, level: st.level };
    }
    const i = nextToAct(st, from);
    // Facing no bet with nothing to decide (e.g. pending but all matched by a check).
    const actions = legal(st, i);
    const node = { player: i, actions, children: null, id: nodes.length, level: st.level, toCall: st.bet - st.inv[i], hist, allin: st.allin, vol: (st.vol >> i) & 1, callers: st.callers };
    nodes.push(node);
    node.children = actions.map((a) => build(apply(st, i, a), i, [...hist, [i, a]]));
    return node;
  }
  const root = build(initial(stack), 8, []); // UTG (0) acts first
  return { root, nodes, terminals };
}

// ---- solver ------------------------------------------------------------------------

const N = N_CLASSES;
const NN = N * N;
// Every action keeps at least this much reach while solving, so responses to
// lines a player never takes are still trained (regret matching is
// scale-invariant); otherwise a best response exploits stale off-path nodes.
const TREMBLE = 1e-6;

// out[h] = sum over j of x[j] * COMPAT[h, j] / 1225: every combo, less those
// holding either of h's cards, plus h's own combo (taken off twice). Suits are
// symmetric, so a quarter of a rank's combos hold any one of its cards.
const RANK_HI = Int32Array.from(CLASSES, (k) => rankOf(k[0]));
const RANK_LO = Int32Array.from(CLASSES, (k) => rankOf(k[1]));
export function mass(x, out = new Float64Array(N)) {
  let all = 0;
  const held = new Float64Array(13); // combos per rank, counting a pair's twice
  for (let j = 0; j < N; j++) {
    const w = x[j] * WEIGHTS[j];
    all += w;
    held[RANK_HI[j]] += w;
    held[RANK_LO[j]] += w;
  }
  for (let h = 0; h < N; h++) out[h] = (all - (held[RANK_HI[h]] + held[RANK_LO[h]]) / 4 + x[h]) / 1225;
  return out;
}

// Subtrees of at most CUT_SIZE decision nodes, the units of parallel work,
// largest first. Sets node.cut on their roots.
const CUT_SIZE = 300;
function cutTree(root) {
  const size = (node) => (node.terminal ? 0 : (node.size = 1 + node.children.reduce((n, c) => n + size(c), 0)));
  size(root);
  const cuts = [];
  const walk = (node) => {
    if (node.terminal) return;
    if (node.size <= CUT_SIZE) cuts.push(node);
    else node.children.forEach(walk);
  };
  walk(root);
  cuts.sort((a, b) => b.size - a.size).forEach((node, i) => (node.cut = i));
  return cuts;
}

// Discounted CFR (alpha 1.5, beta 0, gamma 2), alternating updates, vectorised
// over the 169 classes. Showdown values use the equity table `eq` (169 x 169).
//
// The share of hand h vs j is linear in e plus a part for h and a part for j
// (shareParts), so a showdown needs only three products with the opponent's
// range r: its mass CN r, its equity CE r (both kept with r, which many
// terminals share) and CN (part of j * r), and `mass` multiplies by CN in a few hundred steps.
export class PreflopSolver {
  // buffer: a SharedArrayBuffer from bufferSize(stack) to solve on several
  // threads (scripts/preflop.mjs), which all build this solver on it.
  constructor({ stack, eq, model = REALIZATION, buffer = null }) {
    this.stack = stack;
    this.model = model;
    const tree = buildTree(stack);
    this.root = tree.root;
    this.nodes = tree.nodes;
    this.iterations = 0;
    let at = 0;
    const array = (n) => (buffer ? new Float64Array(buffer, (at += n * 8) - n * 8, n) : new Float64Array(n));
    for (const node of this.nodes) {
      const A = node.actions.length;
      node.regret = array(A * N);
      node.sum = array(A * N);
    }
    this.cuts = cutTree(this.root);
    this.slots = this.cuts.map(() => array(N));
    this.useSlots = false;
    // Equity with card removal folded in, normalised so a full range has mass 1.
    this.CE = new Float64Array(NN);
    for (let k = 0; k < NN; k++) this.CE[k] = (COMPAT[k] / 1225) * eq[k];
    const hs = handStrength(eq);
    this.features = CLASSES.map((_, h) => handFeatures(h, hs));
    this.parts = new Map();
  }

  static bufferSize(stack) {
    const { root, nodes } = buildTree(stack);
    return 8 * N * (nodes.reduce((n, node) => n + 2 * node.actions.length, 0) + cutTree(root).length);
  }

  // Share of hand h vs j at one terminal for one opponent, as
  // ce * e + own[h] + opp[j]: d = position sign, a = initiative sign (see
  // realization); p and o are set for heads-up pots at raise level 1 or 2, which
  // get their matchup correction.
  shareParts(spr, d, a, p = -1, o = -1, level = 0) {
    const key = `${spr}|${d}|${a}|${p}|${o}|${level}`;
    let parts = this.parts.get(key);
    if (!parts) {
      const c = realization(spr, this.model);
      const F = HAND_TERMS.length;
      const own = new Float64Array(N);
      const opp = new Float64Array(N);
      const shift = p < 0 ? null : matchupShift(this.model, a > 0 ? p : o, a > 0 ? o : p, this.stack, level);
      const [mine, theirs] = !shift ? [null, null] : a > 0 ? [shift[1], shift[0]] : shift;
      for (let h = 0; h < N; h++) {
        own[h] = c[0] * d + c[1] * a - c[2] + (mine ? mine[h] : 0);
        opp[h] = theirs ? -theirs[h] : 0;
        this.features[h].forEach((f, k) => {
          own[h] += f * (c[3 + k] + a * c[3 + F + k]);
          opp[h] += f * (a * c[3 + F + k] - c[3 + k]);
        });
      }
      parts = { ce: 1 + 2 * c[2], own, opp };
      this.parts.set(key, parts);
    }
    return parts;
  }

  // Mass and equity of range r against each hand, kept on r: reach arrays are
  // never changed once made.
  products(r) {
    if (r.of !== this.CE) {
      r.of = this.CE;
      r.mass = mass(r);
      r.equity = null;
    }
    return r;
  }

  equityOf(r) {
    if (this.products(r).equity) return r.equity;
    const CE = this.CE;
    const out = new Float64Array(N);
    // Four rows at a time: one long sum per row keeps the CPU waiting on itself.
    let h = 0;
    for (; h + 4 <= N; h += 4) {
      const [k0, k1, k2, k3] = [h * N, (h + 1) * N, (h + 2) * N, (h + 3) * N];
      let x0 = 0;
      let x1 = 0;
      let x2 = 0;
      let x3 = 0;
      for (let j = 0; j < N; j++) {
        const w = r[j];
        x0 += w * CE[k0 + j];
        x1 += w * CE[k1 + j];
        x2 += w * CE[k2 + j];
        x3 += w * CE[k3 + j];
      }
      out[h] = x0;
      out[h + 1] = x1;
      out[h + 2] = x2;
      out[h + 3] = x3;
    }
    for (; h < N; h++) for (let j = 0; j < N; j++) out[h] += r[j] * CE[h * N + j];
    return (r.equity = out);
  }

  static scalarMass(r) {
    if (r.scalar === undefined) {
      let m = 0;
      for (let j = 0; j < N; j++) m += r[j] * WEIGHTS[j];
      r.scalar = m / 1326;
    }
    return r.scalar;
  }

  // Regret-matched current strategy (A x N, action-major).
  current(node, out = new Float64Array(node.actions.length * N)) {
    const A = node.actions.length;
    const R = node.regret;
    for (let h = 0; h < N; h++) {
      let s = 0;
      for (let a = 0; a < A; a++) s += R[a * N + h] > 0 ? R[a * N + h] : 0;
      for (let a = 0; a < A; a++) out[a * N + h] = s > 0 ? (R[a * N + h] > 0 ? R[a * N + h] / s : 0) : 1 / A;
    }
    return out;
  }

  average(node, out = new Float64Array(node.actions.length * N)) {
    const A = node.actions.length;
    const S = node.sum;
    for (let h = 0; h < N; h++) {
      let s = 0;
      for (let a = 0; a < A; a++) s += S[a * N + h];
      for (let a = 0; a < A; a++) out[a * N + h] = s > 0 ? S[a * N + h] / s : 1 / A;
    }
    return out;
  }

  // Value vector of player p at a terminal, given every player's reach.
  terminal(t, p, reach) {
    const v = new Float64Array(N);
    const inP = (t.active >> p) & 1;
    let fold = 1; // mass of everyone not at showdown with p
    const opps = [];
    for (let o = 0; o < 9; o++) {
      if (o === p) continue;
      if (inP && (t.active >> o) & 1) opps.push(o);
      else fold *= PreflopSolver.scalarMass(reach[o]);
    }
    if (fold === 0) return v;
    if (!inP || !opps.length) {
      const payoff = (inP ? t.pot : 0) - t.inv[p];
      v.fill(payoff * fold);
      return v;
    }
    // n-way: share = 1/n + (2/n) * sum over opponents of (pairwise share - 1/2);
    // heads-up this is the pairwise share, and it is zero-sum for any n.
    const n = opps.length + 1;
    const corrected = n === 2 && (t.level === 1 || t.level === 2) && t.aggr >= 0 && t.spr > 0;
    const S = [];
    const Mo = [];
    for (const o of opps) {
      const r = reach[o];
      const d = POSTFLOP_RANK[p] > POSTFLOP_RANK[o] ? 1 : -1;
      const a = t.aggr === p ? 1 : t.aggr === o ? -1 : 0;
      const { ce, own, opp } = corrected ? this.shareParts(t.spr, d, a, p, o, t.level) : this.shareParts(t.spr, d, a);
      const e = this.equityOf(r);
      const m = r.mass;
      const x = new Float64Array(N);
      for (let j = 0; j < N; j++) x[j] = r[j] * opp[j];
      const s = mass(x);
      for (let h = 0; h < N; h++) s[h] += ce * e[h] + own[h] * m[h];
      S.push(s);
      Mo.push(m);
    }
    for (let h = 0; h < N; h++) {
      let all = 1;
      for (const m of Mo) all *= m[h];
      let share = all / n;
      for (let k = 0; k < S.length; k++) {
        let others = 1;
        for (let q = 0; q < Mo.length; q++) if (q !== k) others *= Mo[q][h];
        share += (2 / n) * (S[k][h] - 0.5 * Mo[k][h]) * others;
      }
      v[h] = fold * (t.pot * share - t.inv[p] * all);
    }
    return v;
  }

  cfr(node, p, reach) {
    if (node.terminal) return this.terminal(node, p, reach);
    if (this.useSlots && node.cut !== undefined) return this.slots[node.cut];
    const A = node.actions.length;
    const sigma = this.current(node);
    const q = node.player;
    if (q !== p) {
      const v = new Float64Array(N);
      for (let a = 0; a < A; a++) {
        const r = new Float64Array(N);
        let any = false;
        for (let h = 0; h < N; h++) if ((r[h] = reach[q][h] * Math.max(sigma[a * N + h], TREMBLE)) > 0) any = true;
        if (!any) continue;
        const next = reach.slice();
        next[q] = r;
        const cv = this.cfr(node.children[a], p, next);
        for (let h = 0; h < N; h++) v[h] += cv[h];
      }
      return v;
    }
    const vals = [];
    const v = new Float64Array(N);
    for (let a = 0; a < A; a++) {
      const next = reach.slice();
      const r = new Float64Array(N);
      for (let h = 0; h < N; h++) r[h] = reach[p][h] * Math.max(sigma[a * N + h], TREMBLE);
      next[p] = r;
      const cv = this.cfr(node.children[a], p, next);
      vals.push(cv);
      for (let h = 0; h < N; h++) v[h] += sigma[a * N + h] * cv[h];
    }
    // DCFR discounting, then accumulate regrets and the reach-weighted strategy.
    const t = this.iterations + 1;
    const pos = t ** 1.5 / (t ** 1.5 + 1);
    const gamma = (t / (t + 1)) ** 2;
    const R = node.regret;
    const S = node.sum;
    for (let a = 0; a < A; a++) {
      for (let h = 0; h < N; h++) {
        const k = a * N + h;
        R[k] = R[k] * (R[k] > 0 ? pos : 0.5) + vals[a][h] - v[h];
        S[k] = S[k] * gamma + reach[p][h] * sigma[k];
      }
    }
    return v;
  }

  // Parallel pass for player p: solveCuts on every thread solves the subtrees
  // that `next` hands out into this.slots, then one thread calls finishPass to
  // update the nodes above them. Exactly the serial pass, whatever the threads.
  solveCuts(p, next) {
    const at = new Array(this.cuts.length);
    const walk = (node, reach) => {
      if (node.terminal) return;
      if (node.cut !== undefined) { at[node.cut] = reach; return; }
      const sigma = this.current(node);
      node.actions.forEach((_, a) => {
        const to = reach.slice();
        to[node.player] = reach[node.player].map((x, h) => x * Math.max(sigma[a * N + h], TREMBLE));
        walk(node.children[a], to);
      });
    };
    walk(this.root, Array.from({ length: 9 }, () => new Float64Array(N).fill(1)));
    for (let i = next(); i < this.cuts.length; i = next()) this.slots[i].set(this.cfr(this.cuts[i], p, at[i]));
  }

  finishPass(p) {
    this.useSlots = true;
    this.cfr(this.root, p, Array.from({ length: 9 }, () => new Float64Array(N).fill(1)));
    this.useSlots = false;
  }

  // pass(p): one player's update, serial by default.
  run(iterations, onIteration, pass = (p) => this.cfr(this.root, p, Array.from({ length: 9 }, () => new Float64Array(N).fill(1)))) {
    for (let k = 0; k < iterations; k++) {
      for (let p = 0; p < 9; p++) pass(p);
      this.iterations++;
      if (onIteration) onIteration(this.iterations);
    }
  }

  // Value of p's hands when p best-responds (br) or plays the average
  // strategy, everyone else playing the average strategy. With a record map,
  // stores at each of p's nodes the counterfactual value of every action.
  evaluate(node, p, reach, br, record = null) {
    if (node.terminal) return this.terminal(node, p, reach);
    const A = node.actions.length;
    const sigma = this.average(node);
    const q = node.player;
    const v = new Float64Array(N);
    if (q === p) v.fill(br ? -Infinity : 0);
    const cvs = q === p && record ? [] : null;
    for (let a = 0; a < A; a++) {
      const next = reach.slice();
      const r = new Float64Array(N);
      let any = false;
      for (let h = 0; h < N; h++) if ((r[h] = reach[q][h] * (q === p && br ? 1 : sigma[a * N + h])) > 0) any = true;
      if (q !== p && !any) continue;
      next[q] = r;
      const cv = this.evaluate(node.children[a], p, next, br, record);
      if (cvs) cvs.push(cv);
      for (let h = 0; h < N; h++) {
        if (q !== p) v[h] += cv[h];
        else if (br) v[h] = Math.max(v[h], cv[h]);
        else v[h] += sigma[a * N + h] * cv[h];
      }
    }
    if (cvs) record.set(node, cvs);
    return v;
  }

  // Counterfactual value of every action at every node, for the player to
  // act: Map node -> [action] -> N. Opponents play the average strategy and the
  // player plays their best from there on: after an action they almost never
  // take, their own average strategy is only noise from the first iterations
  // (it once folded AA to a squeeze, so calling with AA showed a loss).
  actionValues() {
    const start = Array.from({ length: 9 }, () => new Float64Array(N).fill(1));
    const record = new Map();
    for (let p = 0; p < 9; p++) this.evaluate(this.root, p, start, true, record);
    return record;
  }

  // Per player: [value, best-response value, gain] in bb per hand dealt.
  exploitability() {
    const start = Array.from({ length: 9 }, () => new Float64Array(N).fill(1));
    const out = [];
    const mean = (v) => v.reduce((s, x, h) => s + x * WEIGHTS[h], 0) / 1326;
    for (let p = 0; p < 9; p++) {
      const avg = mean(this.evaluate(this.root, p, start, false));
      const best = mean(this.evaluate(this.root, p, start, true));
      out.push({ pos: POSITIONS[p], value: avg, br: best, gain: best - avg });
    }
    return out;
  }
}

// ---- charts ------------------------------------------------------------------------

const EARLY = new Set(['UTG', 'UTG+1', 'UTG+2', 'LJ']);
const group = (pos) => (pos === 'SB' || pos === 'BB' ? pos : 'IP');

// Pairs out of order: spots where a pair's best action gains over folding at
// least `slack` bb less than a smaller pair's. Small steps are real (blockers)
// or noise; big ones mean the postflop model is wrong there.
export function pairOrder(spots, slack = 0.25) {
  const out = [];
  for (const [id, hands] of Object.entries(spots)) {
    let top = null;
    for (const r of '23456789TJQKA') {
      const ev = hands[r + r];
      if (!ev || ev[0] === null) continue;
      const gain = Math.max(...ev.filter((x) => x !== null)) - ev[0];
      if (top && top.gain - gain > slack) out.push({ id, hand: r + r, than: top.hand, by: top.gain - gain });
      if (!top || gain > top.gain) top = { hand: r + r, gain };
    }
  }
  return out;
}

// Chart spot ids (js/profiles.js) a node's strategy feeds: an exact spot, or
// a grouped fallback that averages every node of its kind by reach.
export function spotsFor(node) {
  const me = POSITIONS[node.player];
  const acts = node.hist.filter(([, a]) => a !== FOLD);
  const raises = acts.filter(([, a]) => a === RAISE);
  const out = [];
  if (node.level === 0) {
    if (!acts.length) out.push({ id: `rfi.${me}`, exact: true });
    else if (node.player === BB && acts.length === 1 && acts[0][0] === SB) out.push({ id: 'limped.BB.SB', exact: true });
    return out;
  }
  if (node.allin && node.toCall > 0) {
    out.push({ id: node.vol ? 'vsAllin.invested' : 'vsAllin.cold' });
    return out;
  }
  if (node.level === 1) {
    const [opener] = raises[0];
    const limpIso = acts[0][0] === SB && acts[0][1] === CALL;
    if (limpIso) {
      if (node.player === SB && acts.length === 2) out.push({ id: 'vsLimpRaise.SB.BB', exact: true });
      return out;
    }
    if (acts.length === 1) out.push({ id: `vsOpen.${me}.${POSITIONS[opener]}`, exact: true });
    else if (node.player !== opener) {
      out.push({ id: `vsOpen.${group(me)}_${EARLY.has(POSITIONS[opener]) ? 'early' : 'late'}` });
    }
    return out;
  }
  if (node.level === 2) {
    const opener = raises[0][0];
    const threeBettor = raises[1][0];
    if (acts.length === 2 && node.player === opener && acts[0][1] === RAISE) {
      out.push({ id: `vs3bet.${POSITIONS[opener]}.${POSITIONS[threeBettor]}`, exact: true });
    }
    out.push({ id: node.vol ? 'vs3bet.invested' : 'vs3bet.cold' });
    return out;
  }
  if (node.level === 3) out.push({ id: node.vol ? 'vs4bet.invested' : 'vs4bet.cold' });
  return out;
}

// Actions within this many big blinds of a hand's best action are treated as
// equally good: the hand keeps the solver's mix of them. Anything worse is
// dropped, so the charts do not carry noise from actions the solver barely
// dislikes (mixes swing between calibration rounds while the EVs do not).
// Trainer grading uses the same margin (js/grade.js).
export const INDIFFERENT_BB = 0.05;
const ACTION_KEYS = ['fold', 'call', 'raise'];
const round2 = (x) => (x === null ? null : Math.round(x * 100) / 100);

// Keep the part of a mix within `margin` of the best action. ev and mix are
// { fold, call, raise }, ev in bb to 0.01 (as stored) and null when illegal.
export function purify(ev, mix, margin = INDIFFERENT_BB) {
  const legal = ACTION_KEYS.filter((k) => ev[k] !== null);
  const best = Math.max(...legal.map((k) => ev[k]));
  const close = legal.filter((k) => ev[k] >= best - margin - 1e-9);
  const total = close.reduce((s, k) => s + mix[k], 0);
  const out = { fold: 0, call: 0, raise: 0 };
  if (total > 1e-6) for (const k of close) out[k] = mix[k] / total;
  else out[close.find((k) => ev[k] === best)] = 1;
  return { ...out, mixed: close.length > 1 };
}

// Walk the average strategy and collect, per chart spot, each class's
// reach-weighted raise and call frequencies, its reach, and the EV of each
// action (bb per hand from the start of the hand; see actionValues). Actions worse than the best by more than the margin are dropped.
export function extractCharts(solver, minReach = 0.01, margin = INDIFFERENT_BB) {
  const acc = new Map(); // id -> { exact, w, raise, call, own, ev[3], evw[3] }
  const values = solver.actionValues();
  const start = Array.from({ length: 9 }, () => new Float64Array(N).fill(1));
  const walk = (node, reach) => {
    if (node.terminal) return;
    const A = node.actions.length;
    const sigma = solver.average(node);
    const q = node.player;
    let others = 1;
    for (let o = 0; o < 9; o++) if (o !== q) others *= PreflopSolver.scalarMass(reach[o]);
    if (others > 1e-7) {
      for (const spot of spotsFor(node)) {
        let e = acc.get(spot.id);
        if (!e) {
          const z = () => new Float64Array(N);
          acc.set(spot.id, (e = { exact: !!spot.exact, w: z(), raise: z(), call: z(), own: z(), ev: [z(), z(), z()], evw: [z(), z(), z()] }));
        }
        const cvs = values.get(node);
        for (let h = 0; h < N; h++) {
          const w = reach[q][h] * others;
          e.w[h] += w;
          e.own[h] = Math.max(e.own[h], reach[q][h]);
          node.actions.forEach((a, k) => {
            if (a === RAISE) e.raise[h] += w * sigma[k * N + h];
            if (a === CALL) e.call[h] += w * sigma[k * N + h];
            // cvs already carry the opponents' reach: EV = sum reach * cv / sum w.
            e.ev[a][h] += reach[q][h] * cvs[k][h];
            e.evw[a][h] += w;
          });
        }
      }
    }
    node.children.forEach((child, a) => {
      if (child.terminal) return;
      const next = reach.slice();
      const r = new Float64Array(N);
      let any = false;
      for (let h = 0; h < N; h++) if ((r[h] = reach[q][h] * sigma[a * N + h]) > 1e-9) any = true;
      if (!any) return;
      next[q] = r;
      walk(child, next);
    });
  };
  walk(solver.root, start);
  const charts = {};
  for (const [id, e] of acc) {
    const hands = {};
    let maxW = 0;
    for (let h = 0; h < N; h++) maxW = Math.max(maxW, e.w[h]);
    for (let h = 0; h < N; h++) {
      const inRange = e.exact ? e.own[h] >= minReach : e.w[h] >= minReach * maxW;
      if (!inRange || e.w[h] <= 0) continue;
      const ev = {};
      ACTION_KEYS.forEach((key, a) => (ev[key] = round2(e.evw[a][h] > 0 ? e.ev[a][h] / e.evw[a][h] : null)));
      const raise = e.raise[h] / e.w[h];
      const call = e.call[h] / e.w[h];
      const f = purify(ev, { raise, call, fold: Math.max(0, 1 - raise - call) }, margin);
      hands[CLASSES[h]] = { raise: f.raise, call: f.call, reach: e.exact ? e.own[h] : e.w[h] / maxW, ev, mixed: f.mixed };
    }
    charts[id] = { exact: e.exact, hands };
  }
  return charts;
}

// CSV row cells (raise, call columns) for a chart, weights to 0.01.
export function chartCells(hands) {
  const raise = [];
  const call = [];
  const tok = (k, w) => (w >= 0.995 ? k : `${k}:${w.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}`);
  for (const k of CLASSES) {
    const f = hands[k];
    if (!f) continue;
    const r = Math.round(f.raise * 100) / 100;
    const c = Math.min(Math.round(f.call * 100) / 100, Math.round((1 - r) * 100) / 100);
    if (r >= 0.01) raise.push(tok(k, r));
    if (c >= 0.01) call.push(tok(k, c));
  }
  return { raise: raise.join(' '), call: call.join(' ') };
}

// ---- lines to the flop (calibration) -----------------------------------------------

// Preflop lines whose flops scripts/calibrate.mjs solves to fit REALIZATION:
// the main heads-up pot types, both in- and out-of-position callers.
export const CALIBRATION_LINES = {
  'srp-btn-bb': [['BTN', 'raise'], ['BB', 'call']],
  'srp-utg-bb': [['UTG', 'raise'], ['BB', 'call']],
  'srp-co-btn': [['CO', 'raise'], ['BTN', 'call']],
  'srp-utg-btn': [['UTG', 'raise'], ['BTN', 'call']],
  'srp-sb-bb': [['SB', 'raise'], ['BB', 'call']],
  'limp-sb-bb': [['SB', 'call'], ['BB', 'call']],
  '3bp-co-btn': [['CO', 'raise'], ['BTN', 'raise'], ['CO', 'call']],
  '3bp-btn-bb': [['BTN', 'raise'], ['BB', 'raise'], ['BTN', 'call']],
  '4bp-btn-sb': [['BTN', 'raise'], ['SB', 'raise'], ['BTN', 'raise'], ['SB', 'call']],
};

// Follow a line (everyone not named folds) through the average strategy.
// Returns the two players (out of position first), their class reach, the
// pot and what is left behind, in big blinds.
export function rangesAlong(solver, steps, drop = 0.005) {
  const names = ['fold', 'call', 'raise'];
  const reach = {};
  let node = solver.root;
  let k = 0;
  while (!node.terminal) {
    const pos = POSITIONS[node.player];
    let a;
    if (k < steps.length && steps[k][0] === pos) a = node.actions.indexOf(names.indexOf(steps[k++][1]));
    else a = node.actions.indexOf(FOLD);
    if (a < 0) throw new Error(`Line ${JSON.stringify(steps)} is not in the tree at ${pos}`);
    if (node.actions[a] !== FOLD) {
      const sigma = solver.average(node);
      const r = reach[pos] || new Float64Array(N).fill(1);
      for (let h = 0; h < N; h++) r[h] *= sigma[a * N + h];
      reach[pos] = r;
    }
    node = node.children[a];
  }
  const players = Object.keys(reach).sort((x, y) => POSTFLOP_RANK[POSITIONS.indexOf(x)] - POSTFLOP_RANK[POSITIONS.indexOf(y)]);
  if (players.length !== 2 || k !== steps.length) throw new Error(`Line ${JSON.stringify(steps)} does not reach a heads-up flop`);
  const bet = Math.max(...node.inv);
  // The lightest classes, up to `drop` of the range's combo weight, are cut:
  // they barely move a flop solve but make its tree several times bigger (a
  // solved range touches almost every class at some tiny frequency).
  const trim = (r) => {
    const order = [...r.keys()].sort((x, y) => r[x] - r[y]);
    const total = r.reduce((sum, x, h) => sum + x * WEIGHTS[h], 0);
    let cut = 0;
    const out = Array.from(r, (x) => Math.round(x * 1e4) / 1e4);
    for (const h of order) {
      cut += r[h] * WEIGHTS[h];
      if (cut > drop * total) break;
      out[h] = 0;
    }
    return out;
  };
  const ranges = players.map((p) => trim(reach[p]));
  return { players, ranges, pot: node.pot, behind: solver.stack - bet, spr: node.spr };
}
