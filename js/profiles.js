// Villain profiles and their range charts. The ranges themselves live in
// data/ranges.csv so they are easy to read and edit, except the solved Pro
// charts (data/preflop/, generated); this module parses the files and picks
// the right chart for a given spot.

import { parseRange, parseWeightedRange, RANKS, rankIndex, ALL_HANDS, comboCount } from './cards.js';
import { decodeCharts, spotsFor } from './charts.js';
import { FORMATS, POSITIONS } from './formats.js';

export const PROFILES = {
  casual: {
    label: 'Casual',
    desc: 'Recreational. Limps and calls raises wide, raises only big hands.',
  },
  omc: {
    label: 'OMC',
    desc: 'Old man coffee. Only plays monsters: raises the top ~6% and folds the rest.',
  },
  pro: {
    label: 'Pro',
    desc: 'Solid regular with GTO-ish ranges. This chart is the grading baseline for your decisions.',
  },
  tilted: {
    label: 'Tilted',
    desc: 'Steaming. Opens and 3-bets far too wide and oversizes, then gives up the junk when raised.',
  },
};
export const PROFILE_ORDER = ['casual', 'omc', 'pro', 'tilted'];

// CSV column -> the actions allowed for hands listed in it. Hands in no column fold.
// `raise` and `call` take per-hand weights ("A5s:0.4" raises 40% of A5s); a
// hand may be weighted in both, and whatever is left folds. The three two-way
// columns are even 50/50 mixes (the older chart notation).
export const COLUMNS = {
  raise: ['raise'],
  call: ['call'],
  raise_or_call: ['raise', 'call'],
  raise_or_fold: ['raise', 'fold'],
  call_or_fold: ['call', 'fold'],
};

const EARLY_POSITIONS = new Set(['UTG', 'UTG+1', 'UTG+2', 'LJ']);

function limpGroup(pos) {
  if (pos === 'UTG' || pos === 'UTG+1' || pos === 'UTG+2') return 'EP';
  if (pos === 'LJ' || pos === 'HJ') return 'MP';
  if (pos === 'CO' || pos === 'BTN') return 'LP';
  return pos; // SB, BB
}

// ---- Spot naming -----------------------------------------------------------

const KIND_LABEL = {
  rfi: 'Unopened pot (RFI)',
  limped: 'Facing limpers',
  vsOpen: 'Facing an open raise',
  vs3bet: 'Facing a 3-bet',
  vs4bet: 'Facing a 4-bet',
  vsAllin: 'Facing an all-in',
};

const QUALIFIER_LABEL = {
  EP: 'early position', MP: 'middle position', LP: 'CO/BTN', SB: 'small blind', BB: 'big blind (option)',
  IP_early: 'not in the blinds, vs UTG–LJ open', IP_late: 'not in the blinds, vs HJ–SB open',
  SB_early: 'small blind vs UTG–LJ open', SB_late: 'small blind vs HJ–SB open',
  BB_early: 'big blind vs UTG–LJ open', BB_late: 'big blind vs HJ–SB open',
  invested: 'already in the pot', cold: 'cold', vs5bet: 'after your 4-bet',
};

const FACING = { Open: 'open', '3bet': '3-bet', '4bet': '4-bet', '5bet': '5-bet', '6bet': '6-bet', '7bet': '7-bet', '8bet': '8-bet', '9bet': '9-bet' };

export function spotLabel(spot) {
  const [kind, qual, opponent, third] = spot.split('.');
  const facing = kind.match(/^vs(Limp)?(Open|Raise|[3-9]bet)(Jam)?$/);
  if (facing && POSITIONS.includes(qual)) {
    const [, limp, raise, jam] = facing;
    const what = `${jam ? 'all-in ' : ''}${raise === 'Raise' ? 'raise after limping' : FACING[raise]}${limp && raise !== 'Raise' ? ' in a limped pot' : ''}`;
    if (!third) return `${qual} vs ${opponent} ${what}`;
    return raise === 'Open' ? `${qual} vs ${opponent} ${what}, ${third} calls` : `${qual} vs ${opponent} open, ${third} ${what}`;
  }
  if (/limp$/.test(opponent)) return `${qual} vs ${parseInt(opponent, 10)} limper${opponent[0] === '1' ? '' : 's'}`;
  if (opponent) {
    return `${qual} vs ${opponent} ${kind === 'limped' ? 'limp' : kind}`;
  }
  const base = KIND_LABEL[kind] || kind;
  if (!qual) return `${base} — any position`;
  if (kind === 'rfi') return `${base} — ${qual}`;
  return `${base} — ${QUALIFIER_LABEL[qual] || qual}`;
}

// ---- CSV loading -------------------------------------------------------------

// 'jam' (all-in next to a smaller raise) only appears in the solved tournament charts.
export const ACTIONS = ['jam', 'raise', 'call', 'fold'];
const EPS = 1e-9;

// Hand -> legal actions with a non-zero frequency, in ACTIONS order.
function actionMap(freq) {
  const map = new Map();
  for (const [key, f] of freq) map.set(key, ACTIONS.filter((a) => f[a] > EPS));
  return map;
}

function parseRow(row) {
  const freq = new Map(); // key -> { raise, call, fold }, hands in no column are absent (pure fold)
  const where = new Map(); // key -> first column it appeared in
  const weighted = new Set(); // keys given an explicit weight
  const id = `${row.profile} ${row.spot}`;
  for (const [col, acts] of Object.entries(COLUMNS)) {
    for (const [key, w] of parseWeightedRange(row[col])) {
      const prev = where.get(key);
      if (prev && (acts.length > 1 || COLUMNS[prev].length > 1)) throw new Error(`${id}: ${key} listed in two columns`);
      if (acts.length > 1 && w !== 1) throw new Error(`${id}: ${key}: weights go in the raise and call columns`);
      where.set(key, prev || col);
      if (w !== 1) weighted.add(key);
      let f = freq.get(key);
      if (!f) freq.set(key, (f = { raise: 0, call: 0, fold: 0 }));
      for (const a of acts) f[a] += w / acts.length;
    }
  }
  for (const [key, f] of freq) {
    const left = 1 - f.raise - f.call;
    if (left < -1e-6) throw new Error(`${id}: ${key} raise + call weights exceed 1`);
    f.fold = left < 1e-6 ? 0 : left;
  }
  return { freq, weighted };
}

function parseCharts(csvText, source) {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  const header = lines[0].split(',').map((s) => s.trim());
  const charts = {};
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    const row = {};
    header.forEach((h, i) => (row[h] = (cells[i] || '').trim()));
    if (!PROFILES[row.profile]) throw new Error(`Unknown profile "${row.profile}" in ${source}`);
    const columns = Object.fromEntries(Object.keys(COLUMNS).map((col) => [col, row[col] || '']));
    const { freq, weighted } = parseRow(row);
    if (!charts[row.profile]) charts[row.profile] = {};
    charts[row.profile][row.spot] = { profile: row.profile, spot: row.spot, label: spotLabel(row.spot), freq, weighted, map: actionMap(freq), columns };
  }
  return charts;
}

// What the charts are read from at start-up. loadCharts(read) gets each file's text
// from read(path), a path relative to the repo root. The solved charts of a
// format load on first use through the same function when it can read them (Node);
// the browser fetches them ahead with loadFormat.
export const CHART_FILES = ['data/ranges.csv', 'data/preflop/pro-100.csv', 'data/preflop/ev-100.json', 'data/preflop/pro-200.csv', 'data/preflop/ev-200.json'];
export function loadCharts(read) {
  READ = read;
  const at = (d) => ({ csv: read(`data/preflop/pro-${d}.csv`), ev: JSON.parse(read(`data/preflop/ev-${d}.json`)) });
  return loadRanges(read('data/ranges.csv'), { 100: at(100), 200: at(200) });
}

let READ = null;
const BY_FORMAT = {}; // format id -> { spot id: chart }

export const formatFile = (id) => `data/preflop/charts/${id}.json`;
export const formatLoaded = (id) => !!BY_FORMAT[id];

// The solved charts of a format, from its file's text. Charts read like the CSV
// ones, plus: format, margin (bb within which actions count as equal), acts,
// bet (the raise faced), to (what a raise makes it), both in bb, and in spots with
// one exact line `ev` ({ hand: [fold, call, raise, jam] } in bb from the start of
// the hand, null = not an action there). Grouped spots have no EVs: they average
// different positions and sizes.
export function loadFormat(id, text) {
  BY_FORMAT[id] = readCharts(id, text);
}

function readCharts(id, text) {
  const file = decodeCharts(JSON.parse(text));
  const out = {};
  for (const [spot, s] of Object.entries(file.spots)) {
    const freq = new Map();
    const ev = {};
    const reach = {}; // how often each hand gets here
    const hands = Object.entries(s.hands);
    // Grouped spots list every action: keep the ones that happen.
    const acts = s.exact ? s.acts : s.acts.filter((a, k) => a !== 'jam' || hands.some(([, x]) => x.f[k] > 0));
    for (const [key, x] of hands) {
      reach[key] = x.reach;
      const f = { raise: 0, call: 0, fold: 0 };
      acts.forEach((a) => (f[a] = x.f[s.acts.indexOf(a)]));
      if (f.raise || f.call || f.jam) freq.set(key, f);
      if (x.ev) ev[key] = ['fold', 'call', 'raise', 'jam'].map((a) => (s.acts.includes(a) ? x.ev[s.acts.indexOf(a)] : null));
    }
    out[spot] = {
      profile: 'pro', spot, label: spotLabel(spot), freq, map: actionMap(freq), columns: {},
      solved: FORMATS[id].stack, format: id, margin: s.margin ?? file.margin, acts, bet: s.bet, to: s.to, reach,
      ...(s.exact ? { ev } : {}),
    };
  }
  return out;
}

// Adjustments to a profile (js/exploit.js): the same chart objects, with the best
// response's EVs against a table of that profile.
const EXPLOITS = {};
export const exploitFile = (id, profile) => `data/preflop/exploits/${id}-${profile}.json`;
export function loadExploit(id, profile, text) {
  EXPLOITS[`${id}-${profile}`] = Object.fromEntries(Object.entries(readCharts(id, text)).map(([spot, c]) => [spot, { ...c, versus: profile }]));
}
// { spot id: chart }, or null when not loaded.
export function exploitCharts(id, profile) {
  const key = `${id}-${profile}`;
  const text = !EXPLOITS[key] && READ ? READ(exploitFile(id, profile)) : null; // nothing in the browser, which fetches
  if (text) loadExploit(id, profile, text);
  return EXPLOITS[key] || null;
}

// Limpers the adjustments' tree allows (js/exploit.js); spots exist for fewer than that.
export const MAX_LIMPERS = 3;
// Profiles describe live cash players: no adjustments in tournaments.
export const adjustable = (format) => FORMATS[format].ante === 0;

// What a profile's charts add up to, in % of hands (the raise size does not matter to
// them). fold3: opens it folds to a 3-bet; foldLimp: limps it folds to a raise.
export function profileFacts(profile) {
  const raised = { kind: 'vsOpen', pos: 'BTN', openerPos: 'CO', invested: false, toCall: 1, canRaise: true, level: 2, limpers: 0, callers: 0 };
  const at = { first: { ...raised, kind: 'rfi', level: 1 }, raised, bet3: { ...raised, kind: 'vs3bet', level: 3, invested: true } };
  const t = { all: 0, open: 0, limp: 0, bet3: 0, fold: 0, fold3: 0, foldLimp: 0 };
  for (const key of ALL_HANDS) {
    const n = comboCount(key);
    const [first, open, bet3] = [at.first, at.raised, at.bet3].map((ctx) => freqsFor(profile, ctx, key));
    t.all += n;
    t.open += n * first.raise;
    t.limp += n * first.call;
    t.bet3 += n * open.raise;
    t.fold += n * open.fold;
    t.fold3 += n * first.raise * bet3.fold;
    t.foldLimp += n * first.call * open.fold;
  }
  const pct = (x, of) => (of ? Math.round((1000 * x) / of) / 10 : 0);
  return { open: pct(t.open, t.all), limp: pct(t.limp, t.all), bet3: pct(t.bet3, t.all), fold: pct(t.fold, t.all), fold3: pct(t.fold3, t.open), foldLimp: pct(t.foldLimp, t.limp) };
}
const pc = (x) => `${x < 10 ? x : Math.round(x)}%`;
export function factsText(profile) {
  const f = profileFacts(profile);
  return `Opens ${pc(f.open)} of hands${f.limp ? ` and limps ${pc(f.limp)}` : ''}. Facing an open, 3-bets ${pc(f.bet3)} and folds ${pc(f.fold)}. Folds ${pc(f.fold3)} of its opens to a 3-bet${f.limp ? ` and ${pc(f.foldLimp)} of its limps to a raise` : ''}.`;
}

// The one that matters at a decision (ctx.level: 1 unopened, 2 facing an open, ...), for a feedback card.
export function factFor(profile, ctx) {
  const f = profileFacts(profile);
  const { label } = PROFILES[profile];
  if (ctx.level === 1 && ctx.limpers) return f.limp ? `${label} folds ${pc(f.foldLimp)} of limps to a raise.` : '';
  if (ctx.level === 1) return `${label} folds ${pc(f.fold)} to an open.`;
  if (ctx.level === 2) return `${label} opens ${pc(f.open)} and folds ${pc(f.fold3)} of that to a 3-bet.`;
  return ctx.level === 3 ? `${label} 3-bets ${pc(f.bet3)}.` : '';
}

// The profile an adjustment would target here: the raiser's, else that of the
// limpers and everyone still to act; null when they differ or it is the Pro (who gets GTO).
export function targetProfile(ctx) {
  const who = ctx.level > 1 ? [ctx.raiserProfile] : [...(ctx.limperProfiles || []), ...(ctx.behindProfiles || [])];
  const [profile] = who || [];
  return profile && profile !== 'pro' && who.every((p) => p === profile) ? profile : null;
}

// The adjusted chart against that profile, or null.
export function exploitChart(ctx) {
  const profile = targetProfile(ctx);
  const charts = profile && ctx.format && adjustable(ctx.format) && exploitCharts(ctx.format, profile);
  if (!charts) return null;
  if (ctx.level === 1 && ctx.limpers) return charts[`limped.${ctx.pos}.${ctx.limpers}limp`] || null;
  const [spot] = spotsFor({ player: ctx.idx, level: ctx.level - 1, hist: ctx.hist, allin: ctx.facingAllin, vol: ctx.vol });
  return (spot && charts[spot.id]) || null;
}

// { spot id: chart } of a format's solved charts.
export function formatCharts(id) {
  if (!BY_FORMAT[id]) {
    if (!FORMATS[id]) throw new Error(`Unknown format "${id}"`);
    const text = READ && READ(formatFile(id));
    if (!text) throw new Error(`The ${FORMATS[id].label} charts are not loaded`);
    loadFormat(id, text);
  }
  return BY_FORMAT[id];
}

// Every chart a profile plays in a format: { spot id: chart }.
export function chartsIn(format, profile) {
  const base = allCharts(CHART_VERSION, FORMATS[format].stack >= DEEP_BB)[profile];
  return profile === 'pro' ? { ...formatCharts(format), ...Object.fromEntries(Object.entries(base).filter(([id]) => !(id in formatCharts(format)))) } : base;
}

// Solver charts that average many multiway pots. Nothing calibrates 3-way
// pots and some of these lines are barely reached (200bb squeezed Q3s), so the
// rule charts of version 2 stay in use there.
const MULTIWAY_SPOTS = new Set(['vsOpen.IP_early', 'vsOpen.IP_late', 'vsOpen.SB_early', 'vsOpen.SB_late', 'vsOpen.BB_early', 'vsOpen.BB_late', 'vs3bet.invested', 'vs3bet.cold']);

// Those rule charts call early opens with offsuit broadways the solver folds
// even without a caller in the pot, so version 3 takes them out.
const TIGHTER_SPOTS = ['vsOpen.IP_early', 'vsOpen.BB_early'];
function tighten(chart) {
  const freq = new Map(chart.freq);
  for (const key of ['AJo', 'ATo', 'KQo', 'KJo']) freq.delete(key);
  if (freq.has('AQo')) freq.set('AQo', { raise: 0, call: 0.5, fold: 0.5 });
  return { ...chart, freq, map: actionMap(freq) };
}

const tightRules = (pro = {}) => ({ ...pro, ...Object.fromEntries(TIGHTER_SPOTS.filter((id) => pro[id]).map((id) => [id, tighten(pro[id])])) });

// Version 3's solved Pro charts at one depth. Heads-up and first-in spots also carry
// `ev` ({ hand: [fold, call, raise] } in bb, null = not an action there) and
// `margin` (bb within which actions count as equal); grouped spots don't,
// because their EVs average different positions and sizes.
function solvedCharts({ csv, ev }, depth) {
  const out = {};
  for (const [id, chart] of Object.entries(parseCharts(csv, `pro-${depth}.csv`).pro)) {
    if (MULTIWAY_SPOTS.has(id)) continue;
    // The solver only faces an all-in with a 4-bet already in: never use that
    // chart against an earlier shove, where calling needs a far better hand.
    const spot = id === 'vsAllin.invested' ? 'vsAllin.vs5bet' : id;
    const grouped = /\.(invested|vs5bet)$/.test(spot);
    out[spot] = { ...chart, spot, label: spotLabel(spot), solved: depth, ...(grouped ? {} : { ev: ev.spots[id], margin: ev.indifferentBb }) };
  }
  return out;
}

// csvText: data/ranges.csv. solved: { 100: { csv, ev }, 200: { csv, ev } }, the
// solved Pro charts and EVs of version 3; without them only versions 1 and 2 load.
export function loadRanges(csvText, solved = null) {
  const charts = parseCharts(csvText, 'ranges.csv');
  const deepAll = (set) => ({ pro: Object.fromEntries(Object.entries(set.pro || {}).map(([id, c]) => [id, deepen(c)])) });
  const mixed = { ...charts, pro: Object.fromEntries(Object.entries(charts.pro || {}).map(([id, c]) => [id, mixIn(c)])) };
  SETS = {
    1: { charts, deep: deepAll(charts) },
    2: { charts: mixed, deep: deepAll(mixed) },
  };
  if (solved) {
    // Solved spots replace the version 2 Pro charts; the rest (facing
    // limpers, multiway pots, cold 4-bets, other all-ins) keep version 2's,
    // some of them tightened.
    const rules = tightRules(mixed.pro);
    SETS[3] = {
      charts: { ...mixed, pro: { ...rules, ...solvedCharts(solved[100], 100) } },
      deep: { pro: { ...deepAll({ pro: rules }).pro, ...solvedCharts(solved[200], 200) } },
    };
  }
  // Version 4 plays the solved charts of the hand's format (formatCharts) and
  // these rule charts where the solver has none.
  const rules = tightRules(mixed.pro);
  SETS[4] = { charts: { ...mixed, pro: rules }, deep: deepAll({ pro: rules }) };
  return SETS[CHART_VERSION].charts;
}

// ---- chart versions --------------------------------------------------------------
// Version 1 is the CSV as written (two-way cells split 50/50). Version 2 adds
// MIX_RULES to the Pro charts. Version 3 replaces the Pro charts of first-in
// and heads-up spots with the preflop solve (js/preflop.js) at 100bb and
// 200bb. Version 4 uses the solve of the hand's game format (js/formats.js), which
// also covers most multiway spots. Seeded scenarios store the version they were
// generated with and replay with it (scenario.chartVersion, missing = 1), so
// bank files keep reproducing until they are rebuilt. Grading, the trainer
// and new scenarios use CHART_VERSION.
export const CHART_VERSION = 4;
export const DEEP_BB = 150; // from this depth the rule charts use DEEP_RULES
let SETS = null;

// ---- raise mix-ins ----------------------------------------------------------------
// The source charts are pure: a hand raises or it doesn't. Solvers mix the
// raises that sit below hands that only call or fold ("mix-ins", typically the
// suited-ace and offsuit 3-bet and 4-bet bluffs, or A5s opened from UTG while
// A8s-A6s fold). Approximate rules (not solved), Pro charts only, hands
// without explicit CSV weights only. No hand enters or leaves a range.
//   1. A non-pair the chart purely raises, when a stronger hand in one of its
//      ladders (same high card by kicker; same gap by rank, suited or offsuit)
//      doesn't purely raise, raises MIX_IN_RAISE of the time. The rest flats
//      if the chart flats a weaker hand of the same kind, else folds. Facing
//      a 3-bet or 4-bet the rest always folds. In the SB-vs-BB limp/trap
//      charts broadway hands are value and stay as written.
//   2. In position facing a 3-bet, JJ-99 4-bet or flat 50/50.
export const MIX_IN_RAISE = 0.5;
const MIX_PAIRS_IP_VS_3BET = ['JJ', 'TT', '99'];
export const MIX_RULES = [
  'Approximate mixes, by rule: a hand the chart raises while a stronger hand of its kind only calls or folds (A5s 3-bets while A9s flats) raises 50%. The rest flats if a weaker hand of its kind flats, else folds; facing a 3-bet or 4-bet it folds.',
  'In position facing a 3-bet, JJ-99 4-bet or flat 50/50.',
  'Facing an early open and a caller, AJo, ATo, KQo and KJo fold and AQo calls half the time: the solver folds most of them even without the caller.',
];

// Ladders of the same kind of hand: stronger (up, nearest first) and weaker
// (down): same high card by kicker, and same gap by rank.
function ladders(key) {
  const hi = rankIndex(key[0]);
  const lo = rankIndex(key[1]);
  const sfx = key[2];
  const row = [];
  const weakRow = [];
  for (let k = lo - 1; k > hi; k--) row.push(RANKS[hi] + RANKS[k] + sfx);
  for (let k = lo + 1; k < 13; k++) weakRow.push(RANKS[hi] + RANKS[k] + sfx);
  // Same gap, both ranks shifted: 65 -> 76, 87 ... (suited and offsuit).
  const diag = [];
  const weakDiag = [];
  for (let d = 1; hi - d >= 0; d++) diag.push(RANKS[hi - d] + RANKS[lo - d] + sfx);
  for (let d = 1; lo + d < 13; d++) weakDiag.push(RANKS[hi + d] + RANKS[lo + d] + sfx);
  return [{ up: row, down: weakRow }, { up: diag, down: weakDiag }];
}

// Charts that limp and trap (SB vs BB: AA/KK limp or flat). A raise below a
// trap is value there, so pairs and broadway hands are left as written.
const TRAP_CHARTS = new Set(['rfi.SB', 'vs3bet.SB.BB']);
const BROADWAY = 'AKQJT';
const isBroadway = (key) => BROADWAY.includes(key[0]) && BROADWAY.includes(key[1]);

function mixIn(chart) {
  const base = chart.freq;
  const [kind, pos, vs] = chart.spot.split('.');
  const reRaise = kind === 'vs3bet' || kind === 'vs4bet' || kind === 'vsAllin'; // 4-bet / 5-bet bluffs
  const trap = TRAP_CHARTS.has(chart.spot);
  // In position against the 3-bettor, medium pairs 4-bet or flat.
  const ipVs3bet = kind === 'vs3bet' && vs && POSTFLOP.indexOf(pos) > POSTFLOP.indexOf(vs);
  const pureRaise = (k) => (base.get(k)?.raise ?? 0) > 1 - EPS;
  const calls = (k) => {
    const f = base.get(k);
    return !!f && f.call > EPS && f.call >= f.fold;
  };
  const freq = new Map();
  let mixedHands = 0;
  const mix = (rest) => {
    mixedHands++;
    const next = { raise: MIX_IN_RAISE, call: 0, fold: 0 };
    next[rest] = 1 - MIX_IN_RAISE;
    return next;
  };
  for (const [key, f] of base) {
    let next = f;
    if (!pureRaise(key) || chart.weighted.has(key)) {
      // as written
    } else if (key.length === 2) {
      if (ipVs3bet && MIX_PAIRS_IP_VS_3BET.includes(key)) next = mix('call');
    } else if (!(trap && isBroadway(key))) {
      const lads = ladders(key);
      if (lads.some((l) => l.up.some((k) => !pureRaise(k)))) {
        // Flat the rest only where the chart flats this kind of hand at or below
        // this one; a hand below every flat of its kind folds the rest.
        const rest = !reRaise && lads.some((l) => l.down.some(calls)) ? 'call' : 'fold';
        next = mix(rest);
      }
    }
    freq.set(key, next);
  }
  return { ...chart, freq, map: actionMap(freq), mixIns: mixedHands };
}

// ---- 200bb adjustment -----------------------------------------------------------
// The source charts are for ~100bb. With 200bb behind, implied odds favour
// hands that flop disguised nut hands, and stacking off preflop needs a
// stronger hand. The Pro charts are adjusted by rule (not solved) at 200bb:
//   1. Facing limpers, an open or a limp-raise, wherever the chart already
//      flats some hands, it also flats every pocket pair, suited connector
//      54s-T9s and suited one-gapper 64s-T8s it would otherwise fold. Facing
//      a 3-bet it adds only pairs and connectors, and only when the caller
//      will be in position against the 3-bettor (exact position-pair charts).
//   2. Facing a 3-bet or 4-bet, value re-raises other than AA and KK (QQ, JJ,
//      TT, AK, AQs) mix re-raising and calling. Bluff re-raises stay
//      raise-or-fold.
export const DEEP_RULES = [
  'Flats every pocket pair, suited connector (54s–T9s) and suited one-gapper (64s–T8s) wherever the 100bb chart already flats vs limpers or an open.',
  'Facing a 3-bet in position, also flats pocket pairs and suited connectors; out of position it adds nothing.',
  'Facing a 3-bet or 4-bet, value re-raises other than AA/KK (QQ, JJ, TT, AK, AQs) become raise-or-call; bluffs stay raise-or-fold.',
];
const DEEP_CALLS = [...parseRange('22+ 54s 65s 76s 87s 98s T9s 64s 75s 86s 97s T8s')];
const DEEP_CALLS_3BET = [...parseRange('22+ 54s 65s 76s 87s 98s T9s')];
const DEEP_VALUE = new Set(parseRange('QQ JJ TT AKs AKo AQs'));
// Postflop order: SB and BB act first, then UTG ... BTN.
const POSTFLOP = ['SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN'];

function deepen(chart) {
  const [kind, pos, vs] = chart.spot.split('.');
  const freq = new Map([...chart.freq].map(([k, f]) => [k, { ...f }]));
  const flats = [...freq.values()].some((f) => f.call > EPS);
  let add = [];
  if (['limped', 'vsOpen', 'vsLimpRaise'].includes(kind)) add = DEEP_CALLS;
  else if (kind === 'vs3bet' && vs && POSTFLOP.indexOf(pos) > POSTFLOP.indexOf(vs)) add = DEEP_CALLS_3BET;
  if (flats) for (const key of add) if (!freq.has(key)) freq.set(key, { raise: 0, call: 1, fold: 0 });
  if (kind === 'vs3bet' || kind === 'vs4bet') {
    for (const [key, f] of freq) {
      if (DEEP_VALUE.has(key) && f.raise > 1 - EPS) freq.set(key, { raise: 0.5, call: 0.5, fold: 0 });
    }
  }
  return { ...chart, freq, map: actionMap(freq), label: `${chart.label} (200bb adjusted)`, deep: true };
}

// Every CSV and rule chart at a version (default: the current one), by profile
// then spot id; deep: the 200bb charts. Version 4's solved ones are in formatCharts.
export function allCharts(version = CHART_VERSION, deep = false) {
  if (!deep) return SETS[version].charts;
  const set = SETS[version] || SETS[2];
  return { ...set.charts, ...set.deep };
}

// Candidate spot ids for a context, most specific first. A profile can define
// a position-specific row (e.g. "rfi.CO") or just a generic one ("rfi").
function spotCandidates(ctx) {
  switch (ctx.kind) {
    case 'rfi':
      return [`rfi.${ctx.pos === 'BB' ? 'SB' : ctx.pos}`, 'rfi'];
    case 'limped':
      return [...(ctx.pos === 'BB' && ctx.limperPos === 'SB' ? ['limped.BB.SB'] : []), `limped.${limpGroup(ctx.pos)}`, 'limped'];
    case 'vsOpen': {
      const grp = ctx.pos === 'SB' || ctx.pos === 'BB' ? ctx.pos : 'IP';
      const vs = EARLY_POSITIONS.has(ctx.raiserPos) ? 'early' : 'late';
      const exact = ctx.limpers === 0 && ctx.callers === 0
        ? [`vsOpen.${ctx.pos}.${ctx.raiserPos}`] : [];
      if (ctx.pos === 'SB' && ctx.raiserPos === 'BB' && ctx.selfLimped && ctx.cleanHeadsUp)
        exact.unshift('vsLimpRaise.SB.BB');
      return [...exact, `vsOpen.${grp}_${vs}`, 'vsOpen'];
    }
    case 'vs3bet': {
      const exact = ctx.wasOpener && ctx.limpers === 0 && ctx.cleanHeadsUp
        ? [`vs3bet.${ctx.pos}.${ctx.raiserPos}`] : [];
      return [...exact, `vs3bet.${ctx.invested ? 'invested' : 'cold'}`, 'vs3bet'];
    }
    case 'vsAllin':
      // Level 5: the shove came over our 4-bet (chart version 3 only).
      return [...(ctx.invested && ctx.level === 5 ? ['vsAllin.vs5bet'] : []), `vsAllin.${ctx.invested ? 'invested' : 'cold'}`, 'vsAllin'];
    default:
      return [`${ctx.kind}.${ctx.invested ? 'invested' : 'cold'}`, ctx.kind];
  }
}

// ctx.chartVersion picks the chart version (a seeded hand's); default current.
export function lookup(profile, ctx) {
  const version = ctx.chartVersion || CHART_VERSION;
  const set = SETS[version];
  if (!set) throw new Error(`Chart version ${version} is not loaded (version 3 needs data/preflop/pro-100.csv and pro-200.csv)`);
  if (version >= 4 && profile === 'pro' && ctx.format) {
    const solved = formatCharts(ctx.format);
    for (const { id } of spotsFor({ player: ctx.idx, level: ctx.level - 1, hist: ctx.hist, allin: ctx.facingAllin, vol: ctx.vol })) if (solved[id]) return solved[id];
  }
  const charts = (ctx.deep && set.deep[profile]) || set.charts[profile] || {};
  for (const id of spotCandidates(ctx)) if (charts[id]) return charts[id];
  throw new Error(`No ${profile} chart for ${spotCandidates(ctx).join(' / ')}`);
}

// Map chart actions onto what is legal here: with no bet to call, "fold" means
// check; when raising isn't possible, "raise" means call.
export function normalize(acts, ctx) {
  const out = new Set();
  for (let a of acts) {
    if (a === 'fold' && ctx.toCall === 0) a = 'call';
    if ((a === 'raise' || a === 'jam') && !ctx.canRaise) a = 'call';
    out.add(a);
  }
  return ACTIONS.filter((a) => out.has(a));
}

export function actionsFor(profile, ctx, key) {
  const chart = lookup(profile, ctx);
  return normalize(chart.map.get(key) || ['fold'], ctx);
}

const PURE_FOLD = Object.freeze({ raise: 0, call: 0, fold: 1 });

// A chart's { raise, call, fold, jam? } frequencies for a hand, before legality.
export const chartFreqs = (chart, key) => chart.freq.get(key) || PURE_FOLD;

// Frequencies mapped onto what is legal here, as normalize() does for actions.
export function normalizeFreqs(f, ctx) {
  const out = { ...f };
  if (ctx.toCall === 0) {
    out.call += out.fold;
    out.fold = 0;
  }
  if (!ctx.canRaise) {
    out.call += out.raise + (out.jam || 0);
    out.raise = 0;
    if (out.jam) out.jam = 0;
  }
  return out;
}

export function freqsFor(profile, ctx, key) {
  return normalizeFreqs(chartFreqs(lookup(profile, ctx), key), ctx);
}

// Sample an action from frequencies with one uniform draw u in [0, 1), in
// ACTIONS order. For an even n-way mix this picks exactly what
// acts[Math.floor(u * n)] did, so seeded hands replay unchanged.
export function pickAction(f, u) {
  let acc = 0;
  let last = 'fold';
  for (const a of ACTIONS) {
    if (!(f[a] > EPS)) continue;
    acc += f[a];
    last = a;
    if (u < acc) return a;
  }
  return last;
}
