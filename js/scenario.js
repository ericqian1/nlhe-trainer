// Scenario engine: deal 9-handed hands with the preflop simulator, keep the
// ones that reach a heads-up flop with the hero, and describe them (pot type,
// positions, stack depth, board texture). Everything is seeded so a scenario
// can be replayed exactly from its seeds.

import { createHand, advance, applyAction, POSITIONS } from './engine.js';
import { lookup, normalize, normalizeFreqs, chartFreqs, PROFILE_ORDER, CHART_VERSION } from './profiles.js';
import { targetRaise, BB } from './sizing.js';
import { gradeDecision, MIX_MIN } from './grade.js';
import { FORMATS } from './formats.js';
import { handKey, newDeck, shuffle } from './cards.js';
import { COMBOS, idToCard, comboOf } from './solver.js';
import { preflopFacets, flopFacets, heroHandFacets, turnFacet, satisfies, PREFLOP_DIMS } from './taxonomy.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const POT_TYPES = { 1: 'LIMP', 2: 'SRP', 3: '3BP', 4: '4BP' };
export const POT_LABELS = { LIMP: 'Limped pot', SRP: 'Single-raised pot', '3BP': '3-bet pot', '4BP': '4-bet pot' };
export const STACK_DEPTHS = [100, 200]; // in bb

// Flop bet size for both players by pot type. In 3-bet and 4-bet pots the
// flop is played with a small size (low SPR: a third of the pot is the
// standard c-bet); otherwise the size comes from the pre-solve (chooseSizes).
export const flopSizesFor = (potType) => (potType === '3BP' || potType === '4BP' ? [0.3, 0.3] : undefined);

// Postflop acting order: SB, BB, UTG ... BTN.
export const postflopOrder = (idx) => (idx >= 7 ? idx - 7 : idx + 2);

// Hero's preflop choices while generating: a Pro-chart action, preferring to
// continue (and, with `aggressive`, to raise) so more hands reach a flop.
function heroChooser(rng, aggressive) {
  return (ctx, s) => {
    const hero = s.players[s.heroIdx];
    const chart = lookup('pro', ctx);
    // Skip rare mix-ins: solved charts carry some at 1-2%.
    const played = (chart.map.get(hero.key) || ['fold']).filter((a) => chartFreqs(chart, hero.key)[a] >= MIX_MIN - 1e-9);
    const acts = normalize(played, ctx);
    const cont = acts.filter((a) => a !== 'fold');
    let action;
    if (!cont.length) action = acts[0];
    else if (aggressive && cont.includes('raise')) action = 'raise';
    else action = cont[Math.floor(rng() * cont.length)];
    if (action === 'jam') return { action: 'raise', raiseTo: ctx.maxTo };
    return { action, raiseTo: action === 'raise' ? targetRaise(ctx).to : undefined };
  };
}

// The hand a scenario starts from, and its RNG.
export function dealScenario(scn) {
  const rng = mulberry32(scn.seed);
  const s = createHand({ seatProfiles: scn.seatProfiles, button: scn.button, heroSeat: scn.heroSeat, rng, format: scn.format, stack: scn.stackBB * BB, chartVersion: scn.chartVersion || 1 });
  return { s, rng };
}

// Play a scenario's preflop. `choose(ctx, s)` returns the hero's
// { action, raiseTo }; by default the hero repeats the scenario's line.
export function playPreflop(scn, choose) {
  const { s, rng } = dealScenario(scn);
  let k = 0;
  const line = [];
  const pick = choose || (() => scn.heroLine[k++] || { action: 'fold' });
  let ctx = advance(s, rng);
  while (ctx) {
    const { action, raiseTo } = pick(ctx, s);
    line.push({ action, raiseTo });
    applyAction(s, s.heroIdx, action, raiseTo);
    ctx = advance(s, rng);
  }
  return { s, line };
}

// Index of the heads-up opponent if the hand reached a heads-up flop with the hero.
export function headsUpVillain(s) {
  if (!s.over || !s.result || s.result.type !== 'flop' || s.result.players.length !== 2) return -1;
  if (!s.result.players.includes(s.heroIdx)) return -1;
  return s.result.players.find((i) => i !== s.heroIdx);
}

// The 5 board cards, dealt from the cards nobody holds.
export function dealBoard(s, boardSeed, flop = null) {
  const held = new Set([...s.players.flatMap((p) => p.cards), ...(flop || [])]);
  const deck = shuffle(newDeck().filter((c) => !held.has(c)), mulberry32(boardSeed));
  return flop ? [...flop, ...deck.slice(0, 2)] : deck.slice(0, 5);
}

// ---- board texture -------------------------------------------------------------

const RANK_ORDER = '23456789TJQKA';
export const TEXTURES = ['dry', 'wet', 'paired', 'monotone', 'two-tone', 'rainbow', 'high', 'low', 'connected'];

export function textureTags(flop) {
  const ranks = flop.map((c) => RANK_ORDER.indexOf(c[0]));
  const suits = new Set(flop.map((c) => c[1])).size;
  const distinct = [...new Set(ranks)].sort((a, b) => a - b);
  const tags = [];
  if (suits === 1) tags.push('monotone');
  else if (suits === 2) tags.push('two-tone');
  else tags.push('rainbow');
  if (distinct.length < 3) tags.push('paired');
  const top = Math.max(...ranks);
  if (top >= RANK_ORDER.indexOf('Q')) tags.push('high');
  else if (top <= RANK_ORDER.indexOf('9')) tags.push('low');
  // Ranks with the ace also counted low, for wheel draws.
  const withWheel = distinct.includes(12) ? [-1, ...distinct] : distinct;
  let closePairs = 0;
  for (let i = 0; i < withWheel.length; i++) for (let j = i + 1; j < withWheel.length; j++) if (withWheel[j] - withWheel[i] <= 2) closePairs++;
  const connected = distinct.length === 3 && (distinct[2] - distinct[0] <= 4 || (distinct.includes(12) && distinct[1] <= 3));
  if (connected) tags.push('connected');
  const wet = suits === 1 || connected || (suits === 2 && closePairs > 0);
  const dry = suits === 3 && closePairs === 0 && !connected;
  if (wet) tags.push('wet');
  else if (dry || (distinct.length < 3 && suits === 3)) tags.push('dry');
  return tags;
}

// What is wrong with a hand's preflop line by the current Pro charts; [] when the
// charts play it. The hero's own actions must grade as correct plays the chart really
// makes (not just close). With `solved`, every decision of the hero and of a Pro villain
// must have an exact solved chart: not a rule-based one (js/profiles.js) and not a
// grouped one that averages many pots (cold 4-bets, callers in between).
export function lineProblems(s, villainIdx, heroLine, { solved = false } = {}) {
  const out = [];
  let k = 0;
  for (const d of s.decisions) {
    const p = s.players[d.idx];
    if (d.idx === s.heroIdx) {
      const { action, raiseTo } = heroLine[k++];
      const g = gradeDecision(d.ctx, p.key, action, raiseTo);
      if (g.ungraded) out.push(`${p.pos} ${p.key} ${action}: no chart for the size faced`);
      else if (!g.correct || g.close) out.push(`${p.pos} ${p.key} ${action}: ${g.verdict}`);
      else if (g.offRange) out.push(`${p.pos} ${p.key} ${action}: Pro never gets here with this hand`);
      if (solved && !g.chart.ev) out.push(`${p.pos}: no exact solved chart (${g.chart.spot})`);
    } else if (solved && d.idx === villainIdx && p.profile === 'pro') {
      const chart = lookup('pro', { ...d.ctx, chartVersion: CHART_VERSION });
      if (!chart.ev) out.push(`${p.pos}: no exact solved chart (${chart.spot})`);
    }
  }
  return out;
}

// ---- generation ------------------------------------------------------------------

// Generate one scenario. opts:
//   profile: villain profile for all 8 other seats ('casual', 'omc', 'pro', 'tilted')
//   stackBB: 100, 200, 400 or 800: the live game at that depth
//   format: a game format instead (js/formats.js), except the bubble ones: their
//            chips are worth less the more you have, and the flop solver counts chips
//   pot: wanted pot type ('SRP', '3BP', '4BP', 'LIMP') or null for any
//   heroIP: true / false / null
//   texture: a tag from TEXTURES the flop must have, or null
//   flop: a fixed flop (3 cards), or null
//   require: taxonomy facets the scenario must have, { dim: value | [values] }
//            (see taxonomy.js DIMENSIONS), e.g. { role: 'caller', suits: 'monotone', heroHand: 'flush-draw' }
//   solvedLine: true = only lines read from the solved charts (lineProblems)
//   seed: base seed
export function generateScenario(opts = {}) {
  const format = opts.format || `live-${opts.stackBB || 100}`;
  if (!FORMATS[format] || FORMATS[format].icm) throw new Error(`No flop scenarios for the format "${format}"`);
  const stackBB = FORMATS[format].stack;
  const { profile = 'pro', pot = null, heroIP = null, texture = null, maxTries = 200000 } = opts;
  const req = opts.require || null;
  const preReq = req && Object.fromEntries(Object.entries(req).filter(([k]) => PREFLOP_DIMS.includes(k)));
  const boardReq = req && Object.fromEntries(Object.entries(req).filter(([k]) => !PREFLOP_DIMS.includes(k)));
  const hero = (s) => s.players[s.heroIdx];
  const base = mulberry32(opts.seed ?? (Math.random() * 2 ** 32) >>> 0);
  const seatProfiles = Array(9).fill(profile);
  for (let tries = 0; tries < maxTries; tries++) {
    const seed = (base() * 2 ** 32) >>> 0;
    const r = mulberry32(seed ^ 0x9e3779b9);
    const scn = { seed, button: Math.floor(r() * 9), heroSeat: Math.floor(r() * 9), seatProfiles, stackBB, format, heroLine: [], chartVersion: CHART_VERSION };
    const aggressive = pot === '3BP' || pot === '4BP' ? r() < 0.8 : r() < 0.3;
    const { s, line } = playPreflop(scn, heroChooser(r, aggressive));
    const v = headsUpVillain(s);
    if (v < 0) continue;
    const potType = POT_TYPES[Math.min(s.level, 4)];
    if (s.level > 4) continue;
    if (pot && potType !== pot) continue;
    const ip = postflopOrder(s.heroIdx) > postflopOrder(v);
    if (heroIP !== null && heroIP !== ip) continue;
    if (lineProblems(s, v, line, { solved: !!opts.solvedLine }).length) continue;
    scn.heroLine = line;
    if (preReq && Object.keys(preReq).length && !satisfies(preflopFacets(describe(scn, s, v, dealBoard(s, 0), 0)), preReq)) continue;
    // The board doesn't depend on the action, so search board seeds for the texture.
    const boardOk = (b) => {
      const flop = b.slice(0, 3);
      if (texture && !textureTags(flop).includes(texture)) return false;
      if (!boardReq || !Object.keys(boardReq).length) return true;
      const f = { ...flopFacets(flop), ...heroHandFacets(hero(s).cards, flop), turn: turnFacet(flop, b[3]) };
      return satisfies(f, boardReq);
    };
    let boardSeed = (r() * 2 ** 32) >>> 0;
    let board = dealBoard(s, boardSeed);
    if (opts.flop) {
      // A fixed flop: skip deals where someone holds one of its cards.
      const held = new Set(s.players.flatMap((p) => p.cards));
      if (opts.flop.some((c) => held.has(c))) continue;
      board = dealBoard(s, boardSeed, opts.flop);
      if (!boardOk(board)) continue;
    } else {
      let ok = boardOk(board);
      for (let k = 0; k < 400 && !ok; k++) {
        boardSeed = (r() * 2 ** 32) >>> 0;
        board = dealBoard(s, boardSeed);
        ok = boardOk(board);
      }
      if (!ok) continue;
    }
    return describe(scn, s, v, board, boardSeed);
  }
  throw new Error('No matching scenario found');
}

// "100bb" in the live game, "mtt-50bb" elsewhere.
export const depthName = (scn) => `${!scn.format || FORMATS[scn.format].family === 'live' ? '' : `${FORMATS[scn.format].family}-`}${scn.stackBB}bb`;

export function describe(scn, s, v, board, boardSeed) {
  const hero = s.players[s.heroIdx];
  const vil = s.players[v];
  const heroIP = postflopOrder(s.heroIdx) > postflopOrder(v);
  const potType = POT_TYPES[Math.min(s.level, 4)];
  const flop = board.slice(0, 3);
  const textures = textureTags(flop);
  return {
    version: 1,
    id: `${potType}-${hero.pos}v${vil.pos}-${depthName(scn)}-${flop.join('')}-${scn.seed.toString(36)}`,
    seed: scn.seed,
    boardSeed,
    button: scn.button,
    heroSeat: scn.heroSeat,
    seatProfiles: scn.seatProfiles,
    stackBB: scn.stackBB,
    heroLine: scn.heroLine,
    ...(scn.format ? { format: scn.format } : {}), // missing = the live game
    ...(scn.chartVersion > 1 ? { chartVersion: scn.chartVersion } : {}), // missing = 1
    profile: vil.profile,
    heroPos: hero.pos,
    villainPos: vil.pos,
    heroIdx: s.heroIdx,
    villainIdx: v,
    heroIP,
    potType,
    hero: hero.cards,
    villain: vil.cards,
    board,
    pot: s.pot,
    stacks: { hero: hero.stack, villain: vil.stack },
    tags: [potType, heroIP ? 'IP' : 'OOP', `${scn.stackBB}bb`, vil.profile, ...textures],
    preflopLog: s.log.map((e) => ({ pos: e.pos, isHero: e.isHero, profile: e.profile, text: e.text })),
  };
}

// ---- ranges entering the flop -----------------------------------------------------

// Combo weights for one player's preflop line: the product, over their
// decisions, of the frequency their profile's chart takes that action with
// the hand (as the simulator samples it). The hero is read against the Pro
// chart; a decision no Pro hand would make is skipped.
export function lineRange(s, idx, profile) {
  const w = new Float64Array(1326).fill(1);
  const keyOf = COMBOS.map(([a, b]) => handKey(idToCard(a), idToCard(b)));
  for (const d of s.decisions.filter((x) => x.idx === idx)) {
    const chart = lookup(profile, d.ctx);
    const prob = {};
    let mass = 0;
    for (const key of new Set(keyOf)) {
      prob[key] = normalizeFreqs(chartFreqs(chart, key), d.ctx)[d.action];
      mass += prob[key];
    }
    if (mass === 0) continue; // off-chart line: this decision tells us nothing
    for (let k = 0; k < 1326; k++) w[k] *= prob[keyOf[k]];
  }
  return w;
}

// [heroRange, villainRange] entering the flop. The players' own hands are kept
// in their ranges (at a small weight if the line wouldn't hold them).
export function flopRanges(s, villainIdx) {
  const hero = s.players[s.heroIdx];
  const vil = s.players[villainIdx];
  const hr = lineRange(s, s.heroIdx, 'pro');
  const vr = lineRange(s, villainIdx, vil.profile);
  const keep = (w, cards) => {
    const k = comboOf(cards[0], cards[1]);
    const max = Math.max(...w);
    const inRange = w[k] > 0;
    if (w[k] < 0.05 * max) w[k] = 0.05 * max;
    return inRange;
  };
  const heroInRange = keep(hr, hero.cards);
  keep(vr, vil.cards);
  return { hero: hr, villain: vr, heroInRange };
}

export { PROFILE_ORDER, POSITIONS };
