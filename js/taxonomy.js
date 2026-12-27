// Scenario taxonomy: the canonical facets that describe a heads-up postflop
// spot. Used to tag bank scenarios, to ask the generator for specific spots
// (`require` in a spec), and to measure coverage (scripts/coverage.mjs).
//
// A facet is { dim: value }. Every dimension and its allowed values are in
// DIMENSIONS; `scenarioFacets` computes all of them for a scenario and
// `validateFacets` checks a facet object against the schema. Legacy flat
// `tags` (scenario.tags) are kept for the Drills filters.
//
// Changing a dimension: update DIMENSIONS, the function that computes it,
// tests/taxonomy.test.js, then `npm run coverage` (the coverage map and
// bank index are regenerated; no re-solve is needed: facets are computed
// from the stored scenario).

import { evaluate, cardId } from './equity.js';
import { formatOf } from './formats.js';

const R = '23456789TJQKA';
const rank = (c) => R.indexOf(c[0]);
const POS_GROUP = { UTG: 'EP', 'UTG+1': 'EP', 'UTG+2': 'EP', LJ: 'MP', HJ: 'MP', CO: 'LP', BTN: 'LP', SB: 'SB', BB: 'BB' };

const GROUPS = ['EP', 'MP', 'LP', 'SB', 'BB'];
const MATCHUPS = GROUPS.flatMap((a) => GROUPS.filter((b) => !(a === b && (a === 'SB' || a === 'BB'))).map((b) => `${a}v${b}`));

export const DIMENSIONS = {
  // Preflop
  potType: { values: ['LIMP', 'SRP', '3BP', '4BP'], doc: 'Raises before the flop: 0 (limped), 1, 2, 3.' },
  position: { values: ['IP', 'OOP'], doc: 'Hero acts last (IP) or first (OOP) postflop.' },
  role: { values: ['aggressor', 'caller', 'limper'], doc: 'Hero made the last preflop raise, called it, or the pot was limped.' },
  matchup: {
    values: [...MATCHUPS, 'limped'],
    doc: 'Seat groups, last preflop aggressor first (EP UTG-UTG+2, MP LJ-HJ, LP CO-BTN, SB, BB). BBvSB = BB raised SB.',
  },
  game: { values: ['live', 'cash', 'mtt'], doc: 'Game format (js/formats.js): $1/$2 live with 5bb opens, cash with 2.5-3bb opens, tournament with a big blind ante.' },
  stack: { values: ['20bb', '50bb', '100bb', '200bb', '400bb', '800bb'], doc: 'Starting stack depth.' },
  spr: { values: ['<2', '2-4', '4-8', '8+'], doc: 'Effective stack / pot on the flop.' },
  profile: { values: ['pro', 'casual', 'omc', 'tilted'], doc: 'Villain profile.' },
  // Flop
  suits: { values: ['rainbow', 'two-tone', 'monotone'], doc: 'Flop suit pattern.' },
  pairing: { values: ['unpaired', 'paired', 'trips'], doc: 'Flop rank pairing.' },
  highCard: { values: ['A', 'K', 'Q', 'J-T', '9-'], doc: 'Highest flop card.' },
  connectivity: { values: ['connected', 'gapped', 'disconnected'], doc: 'connected: the three ranks fit in a 5-rank window (a straight is possible); gapped: two of them do; else disconnected.' },
  // Hero's hand on the flop
  heroHand: {
    values: ['straight+', 'set', 'trips', 'two-pair', 'overpair', 'top-pair', 'middle-pair', 'weak-pair', 'combo-draw', 'flush-draw', 'oesd', 'gutshot', 'overcards', 'air'],
    doc: 'Best made class, else best draw, else overcards/air. Pairs that use only board cards do not count.',
  },
  heroDraw: { values: ['combo', 'flush', 'oesd', 'gutshot', 'none'], doc: 'Draw held alongside any made hand (combo = flush draw + straight draw).' },
  // Turn (the scenario's turn card)
  turn: { values: ['pairs-board', 'flush-completes', 'straight-card', 'overcard', 'brick'], doc: 'First matching kind of the turn card.' },
};

// ---- flop facets -------------------------------------------------------------------

function straightWindows(ranks) {
  // 5-rank windows (wheel included) holding at least 3 of the distinct ranks.
  const set = new Set(ranks);
  if (set.has(12)) set.add(-1);
  let n = 0;
  for (let lo = -1; lo <= 8; lo++) {
    let k = 0;
    for (let r = lo; r < lo + 5; r++) if (set.has(r)) k++;
    if (k >= 3) n++;
  }
  return n;
}

export function flopFacets(flop) {
  const ranks = flop.map(rank);
  const distinct = [...new Set(ranks)].sort((a, b) => a - b);
  const nSuits = new Set(flop.map((c) => c[1])).size;
  const top = Math.max(...ranks);
  const near = (a, b) => Math.abs(a - b) <= 4 || (a === 12 && b <= 3) || (b === 12 && a <= 3);
  let connectivity = 'disconnected';
  if (distinct.length === 3 && straightWindows(distinct) > 0) connectivity = 'connected';
  else if (distinct.some((a, i) => distinct.some((b, j) => j > i && near(a, b)))) connectivity = 'gapped';
  return {
    suits: nSuits === 1 ? 'monotone' : nSuits === 2 ? 'two-tone' : 'rainbow',
    pairing: distinct.length === 3 ? 'unpaired' : distinct.length === 2 ? 'paired' : 'trips',
    highCard: top === 12 ? 'A' : top === 11 ? 'K' : top === 10 ? 'Q' : top >= 8 ? 'J-T' : '9-',
    connectivity,
  };
}

// ---- hero hand on the flop ------------------------------------------------------------

function makesStraight(rankSet) {
  const s = new Set(rankSet);
  if (s.has(12)) s.add(-1);
  for (let lo = -1; lo <= 8; lo++) {
    let ok = true;
    for (let r = lo; r < lo + 5 && ok; r++) ok = s.has(r);
    if (ok) return true;
  }
  return false;
}

export function heroHandFacets(hole, board) {
  const cards = [...hole, ...board];
  const cat = evaluate(cards.map(cardId), cards.length) >> 20;
  const br = board.map(rank);
  const hr = hole.map(rank);
  const sortedBoard = [...new Set(br)].sort((a, b) => b - a);
  const topB = sortedBoard[0];
  const pocket = hr[0] === hr[1];
  const hits = hr.filter((r) => br.includes(r));

  // Draws (need a hole card to count).
  const suitCount = {};
  for (const c of cards) suitCount[c[1]] = (suitCount[c[1]] || 0) + 1;
  const fd = cat < 5 && hole.some((c) => suitCount[c[1]] === 4);
  const all = cards.map(rank);
  let outsRanks = 0;
  if (cat < 4) {
    for (let x = 0; x < 13; x++) if (makesStraight([...all, x]) && !makesStraight([...br, x])) outsRanks++;
  }
  const sd = outsRanks >= 2 ? 'oesd' : outsRanks === 1 ? 'gutshot' : null;
  const heroDraw = fd && sd ? 'combo' : fd ? 'flush' : sd || 'none';

  let made = null;
  if (cat >= 4) made = 'straight+';
  else if (cat === 3) made = pocket && br.includes(hr[0]) ? 'set' : hits.length ? 'trips' : null;
  else if (cat === 2 && hits.length === 2 && hr[0] !== hr[1]) made = 'two-pair';
  else if (cat === 2 && pocket && hr[0] > topB) made = 'overpair';
  if (!made && (cat === 1 || cat === 2)) {
    if (pocket) made = hr[0] > topB ? 'overpair' : hr[0] > (sortedBoard[1] ?? -1) ? 'middle-pair' : 'weak-pair';
    else if (hits.length) {
      const p = Math.max(...hits);
      made = p === topB ? 'top-pair' : p === sortedBoard[1] ? 'middle-pair' : 'weak-pair';
    }
  }
  let heroHand = made;
  if (!heroHand) {
    if (heroDraw === 'combo') heroHand = 'combo-draw';
    else if (heroDraw === 'flush') heroHand = 'flush-draw';
    else if (heroDraw !== 'none') heroHand = heroDraw;
    else heroHand = hr.every((r) => r > topB) ? 'overcards' : 'air';
  }
  return { heroHand, heroDraw };
}

// ---- turn card ------------------------------------------------------------------------

export function turnFacet(flop, turn) {
  const fr = flop.map(rank);
  const t = rank(turn);
  if (fr.includes(t)) return 'pairs-board';
  const suit = flop.filter((c) => c[1] === turn[1]).length;
  if (suit === 2) return 'flush-completes';
  if (straightWindows([...fr, t]) > straightWindows(fr)) return 'straight-card';
  if (t > Math.max(...fr)) return 'overcard';
  return 'brick';
}

// ---- scenario facets --------------------------------------------------------------------

const isRaise = (e) => / to (\$\d+|[\d.]+bb)/.test(e.text) && !/^calls/.test(e.text);

export function preflopFacets(scn) {
  const raises = scn.preflopLog.filter(isRaise);
  const last = raises[raises.length - 1];
  let role = 'limper';
  let matchup = 'limped';
  if (last) {
    role = last.isHero ? 'aggressor' : 'caller';
    const aggrPos = last.isHero ? scn.heroPos : scn.villainPos;
    const callPos = last.isHero ? scn.villainPos : scn.heroPos;
    matchup = `${POS_GROUP[aggrPos]}v${POS_GROUP[callPos]}`;
  }
  const eff = Math.min(scn.stacks.hero, scn.stacks.villain);
  const r = eff / scn.pot;
  return {
    potType: scn.potType,
    position: scn.heroIP ? 'IP' : 'OOP',
    role,
    matchup,
    game: scn.format ? formatOf(scn.format).family : 'live',
    stack: `${scn.stackBB}bb`,
    spr: r < 2 ? '<2' : r < 4 ? '2-4' : r < 8 ? '4-8' : '8+',
    profile: scn.profile,
  };
}

// All facets of a stored scenario (see scenario.js `describe`).
export function scenarioFacets(scn) {
  const flop = scn.board.slice(0, 3);
  return {
    ...preflopFacets(scn),
    ...flopFacets(flop),
    ...heroHandFacets(scn.hero, flop),
    turn: turnFacet(flop, scn.board[3]),
  };
}

// Problems with a facet object (unknown dimensions or values); [] when valid.
export function validateFacets(f, { partial = false } = {}) {
  const errs = [];
  for (const [k, v] of Object.entries(f)) {
    if (!DIMENSIONS[k]) errs.push(`unknown dimension "${k}"`);
    else for (const x of [].concat(v)) if (!DIMENSIONS[k].values.includes(x)) errs.push(`${k}: unknown value "${x}"`);
  }
  if (!partial) for (const k of Object.keys(DIMENSIONS)) if (!(k in f)) errs.push(`missing dimension "${k}"`);
  return errs;
}

// Does a facet object satisfy a requirement { dim: value | [values] }?
export function satisfies(f, req) {
  if (!req) return true;
  return Object.entries(req).every(([k, v]) => [].concat(v).includes(f[k]));
}

// Dimensions that depend only on the preflop / only on the board.
export const PREFLOP_DIMS = ['potType', 'position', 'role', 'matchup', 'game', 'stack', 'spr', 'profile'];
export const BOARD_DIMS = ['suits', 'pairing', 'highCard', 'connectivity', 'heroHand', 'heroDraw', 'turn'];
