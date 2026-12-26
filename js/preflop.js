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
import { cardId } from './equity.js';
import { formatOf } from './formats.js';
import { tableValue } from './icm.js';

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

// ---- preflop equity tables -----------------------------------------------------

// data/preflop/equity.json, built by `scripts/preflop.mjs equity` (native/src/bin/preflop.rs):
//   eq    N x N all-in equity of class i vs j, ties split (exact: every board and suit)
//   tie   N x N chance of a tie
//   multiway  { 3, 4 }: { prod, sum, own[N] }, the 3- and 4-way all-in share of hand h
//         as prod x (product of its equities against each opponent) + sum x (their
//         sum) + own[h], fitted to sampled deals. Against ranges it is within about
//         0.01-0.02 per class; averaging pairwise equities alone put AA 0.1 too high.
export function equityTables(json) {
  const win = Float64Array.from(json.win);
  const tie = Float64Array.from(json.tie);
  return { eq: win.map((w, k) => w + tie[k] / 2), tie, multiway: json.multiway };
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
export const BASES = [1, 8, 40];
export const REALIZATION = {
  source: 'default (unfitted guess)',
  terms: TERMS,
  bases: BASES,
  coef: [0.15, 0.08, 0.15, 0.15, 0.08, 0.4, 0.2, ...Array(10).fill(0)].map((c) => [0, c, 0]),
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
//   oop / ip       a blind / a later seat calls an open (UTG ... BTN / CO)
//   sb             the BB calls an SB open
//   limp           the BB checks an SB limp (nobody raised: the BB takes the raiser's place)
//   threeBetIp     the opener calls a blind's 3-bet; threeBetOop a later seat's
//   threeBetSb     the SB opened and calls the BB's 3-bet
//   fourBetOop     the 3-bettor calls a 4-bet out of position; fourBetIp in position
export const MATCHUPS = ['oopEarly', 'oopLate', 'ipEarly', 'ipLate', 'sb', 'limp', 'threeBetIpEarly', 'threeBetIp', 'threeBetOopEarly', 'threeBetOop', 'threeBetSb', 'fourBetOop', 'fourBetIp'];
export function matchupWeights(raiser, caller, level = 1) {
  const mix = (early, late, seat, last) => ({ [early]: 1 - seat / last, [late]: seat / last });
  if (level === 0) return { limp: 1 };
  if (level === 1) {
    if (raiser === SB) return { sb: 1 };
    if (raiser > 6) return {}; // the BB raising a limp
    return caller >= SB ? mix('oopEarly', 'oopLate', raiser, 6) : mix('ipEarly', 'ipLate', raiser, 5);
  }
  if (level === 2) {
    if (caller === SB && raiser === BB) return { threeBetSb: 1 };
    if (caller > 6 || caller > raiser) return {}; // a cold caller: not measured
    return raiser >= SB ? mix('threeBetIpEarly', 'threeBetIp', caller, 6) : mix('threeBetOopEarly', 'threeBetOop', caller, 5);
  }
  if (level === 3) return POSTFLOP_RANK[caller] < POSTFLOP_RANK[raiser] ? { fourBetOop: 1 } : { fourBetIp: 1 };
  return {};
}
// Which measured ranges a format's corrections come from.
const groupOfFormat = (family) => (family === 'bubble' ? 'mtt' : family);
// [caller, raiser] corrections per class at a stack-to-pot ratio, or null.
// model.matchups[family][matchup] lists them by SPR; between two measured SPRs
// they are interpolated in log(spr), below the lowest they fade out with the
// SPR, above the highest they stay.
export function matchupShift(model, raiser, caller, spr, level = 1, family = 'live') {
  const byLine = model.matchups?.[groupOfFormat(family)] || model.matchups?.live;
  const out = [new Float64Array(N_CLASSES), new Float64Array(N_CLASSES)];
  let any = false;
  for (const [m, w] of Object.entries(matchupWeights(raiser, caller, level))) {
    const at = byLine?.[m] || model.matchups?.live?.[m];
    if (!at?.length || !w) continue;
    any = true;
    let k = at.findIndex((x) => x.spr >= spr);
    if (k < 0) k = at.length;
    const add = (x, f) => [x.caller, x.raiser].forEach((v, r) => v.forEach((y, h) => { out[r][h] += w * f * y; }));
    if (k === 0) add(at[0], spr / at[0].spr);
    else if (k === at.length) add(at[k - 1], 1);
    else {
      const f = Math.log(spr / at[k - 1].spr) / Math.log(at[k].spr / at[k - 1].spr);
      add(at[k - 1], 1 - f);
      add(at[k], f);
    }
  }
  return any ? out : null;
}

// Chips each player still puts in after the flop on average, as a share of the
// pot (measured by scripts/calibrate.mjs). Only ICM needs it: a flop pot is
// then worth winning pot + x or losing x, not just its average.
export const committed = (spr, model = REALIZATION) => {
  const [size, half] = model.commit || [1, 4];
  return (size * spr) / (spr + half);
};

// ---- tree --------------------------------------------------------------------------

const FOLD = 0;
const CALL = 1;
const RAISE = 2;
const JAM = 3; // all-in, where a smaller raise is also on offer
export const ACTION_NAMES = ['fold', 'call', 'raise', 'jam'];

// A single-raised pot is full at this many players: nobody new may call, except
// the BB, who closes the action. Players with money in may always call a raise. (3-bet pots were once capped at two, so
// after a squeeze the opener's call forced the cold-caller to fold, even AA: the
// others learned to squeeze and call behind it, and flat-calling looked losing.)
const MAX_SINGLE_RAISED = 3;

// State: inv[9] (bb in), folded mask, level (0 = blinds only, 1 = open or
// limp-iso, 2 = 3-bet, 3 = 4-bet, ...), bet (current), toAct,
// pending (bitmask of players who still have to act), limped mask,
// callers at the current level, lastRaiseTo, allin (the last raise was).
function initial(game) {
  const inv = new Float64Array(9);
  inv[SB] = 0.5;
  inv[BB] = 1;
  return { game, inv, folded: 0, vol: 0, level: 0, bet: 1, pending: 0x1ff, limped: 0, callers: 0, lastRaiseTo: 1, stack: game.stack, allin: false, aggr: -1 };
}

// What player i raises to: the format's size for this level (js/formats.js),
// all-in when that would leave too little behind.
function raiseTarget(st, i) {
  const z = st.game.sizing;
  const ip = st.aggr >= 0 && POSTFLOP_RANK[i] > POSTFLOP_RANK[st.aggr];
  let to;
  if (st.level === 0) to = st.limped ? z.iso : z.open(i);
  else if (st.level === 1) to = z.three(st.lastRaiseTo, st.callers, ip);
  else if (st.level === 2) to = z.four(st.lastRaiseTo, st.callers, ip);
  else to = z.more ? z.more(st.lastRaiseTo, st.callers, ip) : st.stack;
  return to >= st.stack || st.stack - to < z.snap * st.stack ? st.stack : to;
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

// How many players may already have matched the bet for player i, with no money
// in voluntarily, to be allowed to call it.
function coldCap(st, i) {
  if (st.level === 1) return i === BB ? MAX_SINGLE_RAISED + 1 : MAX_SINGLE_RAISED; // the BB closes the action
  if (playing(st) >= MAX_SINGLE_RAISED) return 0;
  return st.allin ? MAX_SINGLE_RAISED : st.level === 2 ? 2 : 0; // one cold call of a 3-bet
}
// Players still in with money in voluntarily; at most 4 can see a showdown.
const playing = (st) => popcount(st.vol & ~st.folded);

function legal(st, i) {
  const out = [];
  const jam = !st.allin && (st.game.sizing.jam || []).includes(st.level);
  const raises = () => (jam && raiseTarget(st, i) < st.stack ? [RAISE, JAM] : [RAISE]);
  if (st.level === 0) {
    // Unopened: fold / open; the SB may also limp; the BB checks a limp or isos.
    if (i === BB) return [CALL, ...raises()];
    if (i === SB) return [FOLD, CALL, ...raises()];
    return [FOLD, ...raises()];
  }
  if (st.bet > st.inv[i]) out.push(FOLD);
  const cold = !(st.vol >> i & 1);
  const canCall = !cold || matched(st) < coldCap(st, i);
  if (canCall) out.push(CALL);
  if (!st.allin && st.bet < st.stack && (!cold || playing(st) < 4)) out.push(...raises());
  if (!out.length) out.push(FOLD);
  return out;
}

function apply(st, i, a) {
  const s = { ...st, inv: st.inv.slice() };
  s.pending &= ~(1 << i);
  if (a >= RAISE || (a === CALL && st.bet > st.inv[i])) s.vol |= 1 << i;
  if (a === FOLD) {
    s.folded |= 1 << i;
  } else if (a === CALL) {
    if (st.level === 0 && i === SB) s.limped |= 1 << i;
    if (st.bet > st.inv[i]) s.callers = st.callers + 1;
    s.inv[i] = st.bet;
  } else {
    const to = a === JAM ? st.stack : raiseTarget(st, i);
    s.inv[i] = to;
    s.bet = to;
    s.lastRaiseTo = to;
    s.aggr = i;
    s.callers = 0;
    s.allin = to >= st.stack;
    s.level = st.level + 1;
    // Everyone still in must act again. Facing a 4-bet or more, players with
    // no voluntary money in fold; facing a 3-bet they may fold or cold 4-bet
    // (or call a shove).
    s.pending = 0;
    for (let k = 0; k < 9; k++) {
      if (k === i || s.folded >> k & 1) continue;
      // From a 5-bet on only the player re-raised stays in: three players
      // trading 5-bets are a rounding error and most of the tree.
      const gone = s.level >= 3 && (!(s.vol >> k & 1) || (s.level >= 4 && k !== st.aggr));
      if (gone) s.folded |= 1 << k;
      else s.pending |= 1 << k;
    }
  }
  return s;
}

// Build the tree of a format (js/formats.js; a number is that live stack).
// Node: { player, actions, children, id, to (what a raise makes it) } or terminal
// { terminal: true, inv, active (mask), pot, spr, aggr, level }. Antes are in the
// pot but not in inv; a BB that paid one has that much less to call with, so in
// an all-in with the BB everyone else gets the excess back.
export function buildTree(format) {
  const game = formatOf(format);
  const nodes = [];
  let terminals = 0;
  function build(st, from, hist) {
    const alive = 0x1ff & ~st.folded;
    if (popcount(alive) === 1 || !st.pending) {
      const inv = st.inv.slice();
      let bet = st.bet;
      if (game.ante && st.bet >= st.stack && alive >> BB & 1 && popcount(alive) > 1) {
        bet = st.stack - game.ante;
        for (let k = 0; k < 9; k++) inv[k] = Math.min(inv[k], bet);
      }
      const pot = inv.reduce((x, y) => x + y, 0) + game.ante;
      const allin = st.bet >= st.stack;
      return { terminal: true, id: terminals++, inv, active: alive, pot, spr: allin ? 0 : (st.stack - st.bet) / pot, aggr: st.aggr, level: st.level };
    }
    const i = nextToAct(st, from);
    // Facing no bet with nothing to decide (e.g. pending but all matched by a check).
    const actions = legal(st, i);
    const node = { player: i, actions, children: null, id: nodes.length, level: st.level, toCall: st.bet - st.inv[i], to: actions.includes(RAISE) ? raiseTarget(st, i) : null, bet: st.bet, hist, allin: st.allin, vol: (st.vol >> i) & 1, callers: st.callers };
    nodes.push(node);
    node.children = actions.map((a) => build(apply(st, i, a), i, [...hist, [i, a]]));
    return node;
  }
  const root = build(initial(game), 8, []); // UTG (0) acts first
  return { game, root, nodes, terminals };
}

// ---- payoffs -------------------------------------------------------------------------

// What a terminal pays each player, as value = lose + gain x (pot share) + tie x P(tie).
// Players who are out, or alone in the pot, just get `lose`. Chip formats
// count net big blinds. On the bubble a value is prize money (js/icm.js) minus
// the stack's worth at the start of the hand, in units of the average prize
// value of one big blind, so the two read on the same scale.
export function payoffs(game, t, model = REALIZATION) {
  const [lose, gain, tie] = [new Float64Array(9), new Float64Array(9), new Float64Array(9)];
  const paid = (p) => t.inv[p] + (p === BB ? game.ante : 0);
  const active = [...Array(9).keys()].filter((p) => t.active >> p & 1);
  if (!game.icm) {
    for (let p = 0; p < 9; p++) {
      const on = active.includes(p);
      lose[p] = (on && active.length === 1 ? t.pot : 0) - paid(p);
      gain[p] = on && active.length > 1 ? t.pot : 0;
    }
    return { lose, gain, tie };
  }
  const base = Array.from({ length: 9 }, (_, p) => game.stack - paid(p));
  const worth = prizeValues(game);
  const start = worth(new Array(9).fill(game.stack))[0];
  const value = (stacks) => worth(stacks).map((x) => ((x - start) * game.stack) / start);
  if (active.length === 1) {
    value(base.map((s, p) => s + (p === active[0] ? t.pot : 0))).forEach((x, p) => (lose[p] = x));
    return { lose, gain, tie };
  }
  // After the flop the winner takes x more from one loser.
  const n = active.length;
  const x = t.spr > 0 ? committed(t.spr, model) * t.pot : 0;
  const wins = active.map((w) => value(base.map((s, p) => {
    if (p === w) return s + t.pot + x;
    return active.includes(p) ? Math.max(0, s - x / (n - 1)) : s;
  })));
  for (let p = 0; p < 9; p++) {
    const k = active.indexOf(p);
    if (k < 0) {
      lose[p] = wins.reduce((s, v) => s + v[p], 0) / n;
      continue;
    }
    const up = wins[k][p];
    const down = wins.reduce((s, v, j) => s + (j === k ? 0 : v[p]), 0) / (n - 1);
    // The chance of winning that gives this chip share: (share x pot + x') / (pot + x + x').
    const mine = x / (n - 1);
    const span = t.pot + x + mine;
    lose[p] = down + ((up - down) * mine) / span;
    gain[p] = ((up - down) * t.pot) / span;
    if (n === 2 && !(t.spr > 0)) {
      const half = value(base.map((s, q) => s + (active.includes(q) ? t.pot / 2 : 0)))[p];
      tie[p] = half - (up + down) / 2;
    }
  }
  return { lose, gain, tie };
}

const PRIZES = new Map(); // game id -> Map of sorted stacks -> values
function prizeValues(game) {
  if (!PRIZES.has(game.id)) PRIZES.set(game.id, new Map());
  const seen = PRIZES.get(game.id);
  return (stacks) => {
    const s = stacks.map((x) => Math.round(x * 100) / 100);
    const order = [...s.keys()].sort((a, b) => s[a] - s[b]);
    const key = order.map((i) => s[i]).join();
    if (!seen.has(key)) seen.set(key, tableValue(order.map((i) => s[i]), game.stack, game.icm));
    const v = seen.get(key);
    const out = new Array(9);
    order.forEach((i, k) => (out[i] = v[k]));
    return out;
  };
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

// Discounted CFR (alpha 1.5, beta 0, gamma 2), alternating updates, vectorised
// over the 169 classes. Showdown values use the equity table `eq` (169 x 169).
//
// The share of hand h vs j is linear in e plus a part for h and a part for j
// (shareParts), so a showdown needs only three products with the opponent's
// range r: its mass CN r, its equity CE r (both kept with r, which many
// terminals share) and CN (part of j * r), and `mass` multiplies by CN in a few hundred steps.
export class PreflopSolver {
  // format: an id or object of js/formats.js (a number is that live stack);
  // tables: equityTables(). allocate: false leaves the arrays to js/preflop-native.js.
  constructor({ format, tables, model = REALIZATION, allocate = true }) {
    const tree = buildTree(format);
    this.game = tree.game;
    this.stack = this.game.stack;
    this.tables = tables;
    this.model = model;
    const { eq } = tables;
    this.root = tree.root;
    this.nodes = tree.nodes;
    this.iterations = 0;
    if (allocate) for (const node of this.nodes) {
      node.regret = new Float64Array(node.actions.length * N);
      node.sum = new Float64Array(node.actions.length * N);
    }
    // Equity with card removal folded in, normalised so a full range has mass 1.
    this.CE = new Float64Array(NN);
    this.CT = new Float64Array(NN); // the same for the chance of a tie
    for (let k = 0; k < NN; k++) {
      this.CE[k] = (COMPAT[k] / 1225) * eq[k];
      this.CT[k] = (COMPAT[k] / 1225) * tables.tie[k];
    }
    const hs = handStrength(eq);
    this.features = CLASSES.map((_, h) => handFeatures(h, hs));
    this.parts = new Map();
  }

  // Share of hand h vs j at one terminal for one opponent, as
  // ce * e + own[h] + opp[j]: d = position sign, a = initiative sign (see
  // realization); p and o are set for heads-up pots, which get their matchup
  // correction (js/preflop.js#matchupWeights).
  shareParts(spr, d, a, p = -1, o = -1, level = 0) {
    const key = `${spr}|${d}|${a}|${p}|${o}|${level}`;
    let parts = this.parts.get(key);
    if (!parts) {
      const c = realization(spr, this.model);
      const F = HAND_TERMS.length;
      const own = new Float64Array(N);
      const opp = new Float64Array(N);
      const up = a > 0 || (a === 0 && p === BB); // p has the raiser's part
      const shift = p < 0 ? null : matchupShift(this.model, up ? p : o, up ? o : p, spr, level, this.game.family);
      const [mine, theirs] = !shift ? [null, null] : up ? [shift[1], shift[0]] : shift;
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
    t.pay ||= payoffs(this.game, t, this.model);
    const [lose, gain, tie] = [t.pay.lose[p], t.pay.gain[p], t.pay.tie[p]];
    if (!inP || !opps.length) return v.fill(lose * fold);
    const n = opps.length + 1;
    const S = []; // what the postflop model adds to the equity against each opponent
    const E = [];
    const M = [];
    for (const o of opps) {
      const r = reach[o];
      const { ce, own, opp } = this.pairParts(t, p, o);
      const e = this.equityOf(r);
      const m = r.mass;
      const x = new Float64Array(N);
      for (let j = 0; j < N; j++) x[j] = r[j] * opp[j];
      const s = mass(x);
      for (let h = 0; h < N; h++) s[h] += (ce - 1) * e[h] + own[h] * m[h];
      S.push(s);
      E.push(e);
      M.push(m);
    }
    if (n === 2) {
      for (let h = 0; h < N; h++) v[h] = fold * (lose * M[0][h] + gain * (E[0][h] + S[0][h]));
      if (tie) {
        const r = reach[opps[0]];
        for (let h = 0; h < N; h++) {
          let x = 0;
          for (let j = 0; j < N; j++) x += r[j] * this.CT[h * N + j];
          v[h] += fold * tie * x;
        }
      }
      return v;
    }
    // Multiway: the fitted all-in share (equityTables) plus 2/n of what the
    // postflop model adds to each pair.
    const mw = this.tables.multiway[n];
    for (let h = 0; h < N; h++) {
      let all = 1;
      let prod = mw.prod;
      for (let k = 0; k < n - 1; k++) {
        all *= M[k][h];
        prod *= E[k][h];
      }
      let share = prod + mw.own[h] * all;
      for (let k = 0; k < n - 1; k++) {
        let rest = 1;
        for (let q = 0; q < n - 1; q++) if (q !== k) rest *= M[q][h];
        share += rest * (mw.sum * E[k][h] + (2 / n) * S[k][h]);
      }
      v[h] = fold * (lose * all + gain * share);
    }
    return v;
  }

  // shareParts for players p and o at terminal t.
  pairParts(t, p, o) {
    const d = POSTFLOP_RANK[p] > POSTFLOP_RANK[o] ? 1 : -1;
    const a = t.aggr === p ? 1 : t.aggr === o ? -1 : 0;
    return popcount(t.active) === 2 && t.spr > 0 ? this.shareParts(t.spr, d, a, p, o, t.level) : this.shareParts(t.spr, d, a);
  }

  cfr(node, p, reach) {
    if (node.terminal) return this.terminal(node, p, reach);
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

  run(iterations) {
    for (let k = 0; k < iterations; k++) {
      for (let p = 0; p < 9; p++) this.cfr(this.root, p, Array.from({ length: 9 }, () => new Float64Array(N).fill(1)));
      this.iterations++;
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
// evs(hand) -> [ev per action], the fold first, or null.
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

const RAISE_NAMES = ['Open', '3bet', '4bet', '5bet', '6bet', '7bet', '8bet', '9bet'];

// Chart spot ids a node's strategy feeds. Exact spots name every player with
// money in, me first (js/charts.js#describeSpot):
//   rfi.CO                   first in
//   vsOpen.BB.CO             facing an open; vsOpen.BB.CO.BTN: and the BTN's call
//   vs3bet.CO.BTN            the opener facing a 3-bet; vs3bet.BB.CO.BTN: cold
//   vs4bet.BTN.CO  vs5bet.CO.BTN ...
//   limped.BB.SB  vsLimpRaise.SB.BB  vsLimp3bet.BB.SB  vsLimp4bet.SB.BB
// A bet that went all-in where a smaller raise was on offer is "...Jam" (vsOpenJam.BB.BTN).
// The rest is grouped (exact: false): vsOpen.IP_early ... with callers,
// vs3bet.invested / .cold, vs4bet.invested, vsAllin.invested / .cold.
export function spotsFor(node) {
  const me = POSITIONS[node.player];
  const acts = node.hist.filter(([, a]) => a !== FOLD);
  const raises = acts.filter(([, a]) => a >= RAISE);
  const calls = acts.length - raises.length;
  const exact = (...parts) => [{ id: parts.join('.'), exact: true }];
  const name = (i) => POSITIONS[i];
  if (node.level === 0) {
    if (!acts.length) return exact('rfi', me);
    return exact('limped', 'BB', 'SB');
  }
  const last = raises[raises.length - 1];
  const jam = last[1] === JAM ? 'Jam' : '';
  if (acts[0][0] === SB && acts[0][1] === CALL) {
    return calls > 1 ? [] : exact(`vsLimp${node.level === 1 ? 'Raise' : RAISE_NAMES[node.level - 1]}${jam}`, me, name(last[0]));
  }
  const kind = `vs${RAISE_NAMES[node.level - 1]}${jam}`;
  const opener = raises[0][0];
  if (node.level === 1) {
    if (!calls) return exact(kind, me, name(opener));
    const out = calls === 1 ? exact(kind, me, name(opener), name(acts[1][0])) : [];
    if (!jam) out.push({ id: `vsOpen.${group(me)}_${EARLY.has(name(opener)) ? 'early' : 'late'}` });
    return out;
  }
  if (!calls) {
    // Two players trading raises, or a cold player facing an open and a 3-bet.
    const trading = raises.every(([i], k) => i === raises[k % 2][0]) && raises[1][0] !== opener;
    if (trading && node.player === raises[(raises.length - 2) % 2][0]) return exact(kind, me, name(last[0]));
    if (node.level === 2) return [...exact(kind, me, name(opener), name(last[0])), ...(jam ? [] : [{ id: 'vs3bet.cold' }])];
  }
  if (node.allin) return [{ id: node.vol ? 'vsAllin.invested' : 'vsAllin.cold' }];
  if (node.level <= 3) return [{ id: `${kind}.${node.vol ? 'invested' : 'cold'}` }];
  return [];
}

// Actions within this many big blinds of a hand's best action are treated as
// equally good: the hand keeps the solver's mix of them. Anything worse is
// dropped, so the charts do not carry noise from actions the solver barely
// dislikes (mixes swing between calibration rounds while the EVs do not).
// Trainer grading uses the same margin (js/grade.js).
export const INDIFFERENT_BB = 0.05;

// Keep the part of a mix within `margin` of the best action. ev: one EV per
// action; mix: the frequencies. Returns the frequencies.
export function purify(ev, mix, margin = INDIFFERENT_BB) {
  const best = Math.max(...ev);
  const close = ev.map((x) => x >= best - margin - 1e-9);
  const total = mix.reduce((s, f, k) => s + (close[k] ? f : 0), 0);
  if (total > 1e-6) return mix.map((f, k) => (close[k] ? f / total : 0));
  return ev.map((x, k) => (k === ev.indexOf(best) ? 1 : 0));
}

// A spot whose last raise is made with less than this share of the raiser's hands
// is left out: against a range that is only noise there is nothing to learn.
const MIN_LINE = 0.002;

// Walk the average strategy and collect every chart spot:
//   { id: { exact, acts: ['fold', ...], to (raise to), call (chips to call), pot, hands } }
// hands: { AKs: { f: [frequency per action], ev: [bb per action], reach } }, with
// EVs from the start of the hand (see actionValues). Hands that reach the
// spot less than minReach of the time are left out. Grouped spots average their
// nodes by reach and carry no EVs, sizes or pot.
export function extractCharts(solver, { minReach = 0.01, margin = INDIFFERENT_BB } = {}) {
  const acc = new Map();
  const values = solver.actionValues();
  const start = Array.from({ length: 9 }, () => new Float64Array(N).fill(1));
  const walk = (node, reach, line) => {
    if (node.terminal) return;
    const A = node.actions.length;
    const sigma = solver.average(node);
    const q = node.player;
    let others = 1;
    for (let o = 0; o < 9; o++) if (o !== q) others *= PreflopSolver.scalarMass(reach[o]);
    if (!(others > 1e-12)) return;
    if (line >= MIN_LINE) {
      for (const spot of spotsFor(node)) {
        let e = acc.get(spot.id);
        if (!e) {
          const acts = spot.exact ? node.actions : [FOLD, CALL, RAISE, JAM];
          acc.set(spot.id, (e = { exact: !!spot.exact, acts, w: new Float64Array(N), own: new Float64Array(N), f: acts.map(() => new Float64Array(N)), ev: acts.map(() => new Float64Array(N)) }));
          if (spot.exact) Object.assign(e, { to: node.to, call: node.toCall, bet: node.bet, facing: node.allin });
        } else if (spot.exact) throw new Error(`Two nodes share the spot ${spot.id}`);
        const cvs = values.get(node);
        for (let h = 0; h < N; h++) {
          const w = reach[q][h] * others;
          e.w[h] += w;
          e.own[h] = Math.max(e.own[h], reach[q][h]);
          node.actions.forEach((a, k) => {
            const at = e.acts.indexOf(a);
            e.f[at][h] += w * sigma[k * N + h];
            e.ev[at][h] += reach[q][h] * cvs[k][h]; // cvs carry the opponents' reach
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
      const raise = node.actions[a] >= RAISE;
      walk(child, next, raise ? PreflopSolver.scalarMass(r) / PreflopSolver.scalarMass(reach[q]) : line);
    });
  };
  walk(solver.root, start, 1);
  const charts = {};
  for (const [id, e] of acc) {
    const hands = {};
    const maxW = Math.max(...e.w);
    // The blockers in others' ranges move each hand's true weight a little: EVs
    // are normalised by the scalar masses, as in terminal().
    for (let h = 0; h < N; h++) {
      const inRange = e.exact ? e.own[h] >= minReach : e.w[h] >= minReach * maxW;
      if (!inRange || !(e.w[h] > 0)) continue;
      const f = e.f.map((x) => x[h] / e.w[h]);
      const ev = e.ev.map((x) => x[h] / e.w[h]);
      hands[CLASSES[h]] = e.exact ? { f: purify(ev, f, margin), ev, reach: e.own[h] } : { f, ev: null, reach: e.w[h] / maxW };
    }
    const { exact, acts, to, call, bet, facing } = e;
    charts[id] = { exact, acts: acts.map((a) => ACTION_NAMES[a]), ...(exact ? { to, call, bet, allin: facing } : {}), hands };
  }
  return charts;
}

// ---- lines to the flop (calibration) -----------------------------------------------

// Preflop lines whose flops scripts/calibrate.mjs solves to fit the postflop
// model: the main heads-up pot types, both in- and out-of-position callers.
export const CALIBRATION_LINES = {
  'srp-btn-bb': [['BTN', 'raise'], ['BB', 'call']],
  'srp-utg-bb': [['UTG', 'raise'], ['BB', 'call']],
  'srp-co-btn': [['CO', 'raise'], ['BTN', 'call']],
  'srp-utg-btn': [['UTG', 'raise'], ['BTN', 'call']],
  'srp-sb-bb': [['SB', 'raise'], ['BB', 'call']],
  'limp-sb-bb': [['SB', 'call'], ['BB', 'call']],
  '3bp-co-btn': [['CO', 'raise'], ['BTN', 'raise'], ['CO', 'call']],
  '3bp-btn-bb': [['BTN', 'raise'], ['BB', 'raise'], ['BTN', 'call']],
  '3bp-utg-btn': [['UTG', 'raise'], ['BTN', 'raise'], ['UTG', 'call']],
  '3bp-utg-bb': [['UTG', 'raise'], ['BB', 'raise'], ['UTG', 'call']],
  '3bp-sb-bb': [['SB', 'raise'], ['BB', 'raise'], ['SB', 'call']],
  '4bp-btn-sb': [['BTN', 'raise'], ['SB', 'raise'], ['BTN', 'raise'], ['SB', 'call']],
  '4bp-co-btn': [['CO', 'raise'], ['BTN', 'raise'], ['CO', 'raise'], ['BTN', 'call']],
};

// Hands that take an action a little less often than they might are mixed into
// the calibration ranges: a hand the current solution wrongly drops would
// otherwise never be measured, and the mistake could not correct itself. The
// floor is EXPLORE for an action as good as the best, falling off with what it
// loses relative to the pot.
const EXPLORE = 0.3;
const EXPLORE_LOSS = 0.04; // of the pot

// Follow a line (everyone not named folds) through the average strategy.
// Returns the two players (out of position first), their class reach, the
// pot and what is left behind, in big blinds; null when the line isn't in the
// tree or ends all-in. explore: widen the ranges as above.
export function rangesAlong(solver, steps, { drop = 0.005, explore = false } = {}) {
  const reach = {};
  const values = explore ? solver.actionValues() : null;
  let node = solver.root;
  let k = 0;
  let others = 1;
  while (!node.terminal) {
    const pos = POSITIONS[node.player];
    const named = k < steps.length && steps[k][0] === pos;
    const a = node.actions.indexOf(named ? ACTION_NAMES.indexOf(steps[k++][1]) : FOLD);
    if (a < 0) return null;
    if (node.actions[a] !== FOLD) {
      const sigma = solver.average(node);
      const cvs = values?.get(node);
      const r = reach[pos] || new Float64Array(N).fill(1);
      // Counterfactual values carry the opponents' reach: per hand dealt, folding
      // out of the pot is worth what it costs, so the fold sets the scale.
      let weight = 1;
      for (let o = 0; o < 9; o++) if (o !== node.player && reach[POSITIONS[o]]) weight *= PreflopSolver.scalarMass(Float64Array.from(reach[POSITIONS[o]]));
      const pot = node.bet * 2 + 1.5;
      for (let h = 0; h < N; h++) {
        let p = sigma[a * N + h];
        if (explore) {
          let best = -Infinity;
          for (const v of cvs) best = Math.max(best, v[h]);
          const loss = (best - cvs[a][h]) / (weight * others);
          const floor = EXPLORE * Math.exp(-loss / (EXPLORE_LOSS * pot));
          if (floor > 0.03) p = Math.max(p, floor);
        }
        r[h] *= p;
      }
      reach[pos] = r;
    } else {
      // The folds in front are part of the counterfactual weight too.
      const sigma = solver.average(node);
      const r = reach[pos] || new Float64Array(N).fill(1);
      others *= PreflopSolver.scalarMass(r.map((x, h) => x * sigma[a * N + h]));
      delete reach[pos];
    }
    node = node.children[a];
  }
  const players = Object.keys(reach).sort((x, y) => POSTFLOP_RANK[POSITIONS.indexOf(x)] - POSTFLOP_RANK[POSITIONS.indexOf(y)]);
  if (players.length !== 2 || k !== steps.length) throw new Error(`Line ${JSON.stringify(steps)} does not reach a heads-up flop`);
  if (!(node.spr > 0)) return null;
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
  return { players, ranges, pot: node.pot, behind: node.spr * node.pot, spr: node.spr };
}
