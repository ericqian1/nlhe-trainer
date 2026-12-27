#!/usr/bin/env node
// Fit the preflop solver's postflop model (js/preflop.js#REALIZATION, matchups and
// committed) to our own postflop solves. Needs the Rust backend (npm run build:native).
//
//   node scripts/calibrate.mjs run --format cash-100 --line srp-btn-bb [--minutes 50] [--flops N]
//       [--seed 1] [--target 0.025] [--part 0 --parts 1]
//       Solve sampled flops for one preflop line (ranges from data/preflop/lines/<format>.json,
//       written by `preflop.mjs solve`) until the time or the flops run out, and record, per
//       hand class, how far each player's solved EV share of the pot lands from its raw
//       equity on that flop. Writes data/preflop/calibration/<format>-<line>.s<seed>.p<part>.json;
//       the parts of a line solve different flops of one seeded deal.
//   node scripts/calibrate.mjs fit
//       Fits the model over every calibration file. Writes data/preflop/realization.json
//       (read by `preflop.mjs solve`).
//   node scripts/calibrate.mjs matrix [--formats a,b] [--scale 1]
//       Print the jobs of a round as JSON, for .github/workflows/calibrate.yml.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseSizes, equityMatrix, COMBOS, idToCard, cardToId } from '../js/solver.js';
import { nativeValues } from '../js/native.js';
import { handKey } from '../js/cards.js';
import { evaluate } from '../js/equity.js';
import { mulberry32 } from '../js/scenario.js';
import { CLASSES, N_CLASSES, WEIGHTS, COMPAT, CALIBRATION_LINES, TERMS, BASES, termValues, realization, handStrength, MATCHUP_GROUPS, GROUP_OF, equityTables } from '../js/preflop.js';
import { FORMATS } from '../js/formats.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'data', 'preflop');
const calDir = path.join(dir, 'calibration');
const N = N_CLASSES;
const CLASS_OF = Int16Array.from(COMBOS, ([a, b]) => CLASSES.indexOf(handKey(idToCard(a), idToCard(b))));
const BB_DOLLARS = 2; // the postflop solver works at $1/$2

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const round = (x) => Number(x.toPrecision(6));

// ---- one flop --------------------------------------------------------------------------

function solveFlop({ board, ranges, pot, stack, flopSizes, target, maxIterations }) {
  const combos = ranges.map((r) => Float64Array.from(CLASS_OF, (c) => r[c]));
  const b = board.map(cardToId);
  const sizes = chooseSizes({ board: b, pot, stack, ranges: combos, iterations: 50 }).sizes;
  const s = nativeValues({
    board: b, pot, stack, ranges: combos,
    sizes: [[sizes[0]], [sizes[1]]],
    ...(flopSizes ? { firstStreetSizes: [[flopSizes[0]], [flopSizes[1]]] } : {}),
    algorithm: 'dcfr', sumStreets: 2,
  }, { target, maxIterations, checkEvery: 10, fast: true });
  // Raw equity on this flop over every turn and river: E[i * n1 + j], 0 if blocked.
  const E = equityMatrix(b, ...s.hands);
  const [n0, n1] = s.hands.map((h) => h.length);
  const out = [];
  let chips = 0;
  let mass = 0;
  for (let p = 0; p < 2; p++) {
    const opp = s.weights[1 - p];
    const W = new Float64Array(N);
    const R = new Float64Array(N);
    const EQ = new Float64Array(N);
    for (let i = 0; i < s.hands[p].length; i++) {
      const [a, c] = COMBOS[s.hands[p][i]];
      let z = 0;
      let e = 0;
      for (let j = 0; j < opp.length; j++) {
        const [x, y] = COMBOS[s.hands[1 - p][j]];
        if (a === x || a === y || c === x || c === y) continue;
        z += opp[j];
        e += opp[j] * (p === 0 ? E[i * n1 + j] : 1 - E[j * n1 + i]);
      }
      if (!(z > 0)) continue;
      const w = s.weights[p][i];
      const cls = CLASS_OF[s.hands[p][i]];
      W[cls] += w * z;
      R[cls] += w * (s.values[p][i] / pot - e);
      EQ[cls] += w * e;
      chips += w * s.matched[p][i];
      mass += w * z;
    }
    out.push({ W, R, EQ });
  }
  return { sizes, exploitability: s.exploitability, iterations: s.iterations, ms: s.ms, mb: Math.round(s.peakMB), matched: chips / mass / pot, hands: [n0, n1], players: out };
}

// Each class's mean equity on a flop against the other range, per player: what
// the control variate in `targets` needs. Over every turn and river, hands in
// order of strength: a hand beats the range below it, less the combos its own cards block.
export function flopEquities(board, ranges) {
  const b = board.map(cardToId);
  const live = [...COMBOS.keys()].filter((k) => !COMBOS[k].some((c) => b.includes(c)) && ranges.some((r) => r[CLASS_OF[k]] > 0));
  const w = ranges.map((r) => Float64Array.from(live, (k) => r[CLASS_OF[k]]));
  const won = ranges.map(() => new Float64Array(live.length)); // over the runouts
  const met = ranges.map(() => new Float64Array(live.length));
  const deck = Array.from({ length: 52 }, (_, c) => c).filter((c) => !b.includes(c));
  const cards = Int32Array.from([0, 0, ...b, 0, 0]);
  const order = new Float64Array(live.length);
  const [below, tied] = [new Float64Array(53), new Float64Array(53)]; // by card; [52] is everything
  const add = (to, k, x) => {
    const [c, d] = COMBOS[live[k]];
    to[c] += x;
    to[d] += x;
    to[52] += x;
  };
  const facing = (mass, k) => mass[52] - mass[COMBOS[live[k]][0]] - mass[COMBOS[live[k]][1]];
  for (let t = 0; t < deck.length; t++) for (let r = t + 1; r < deck.length; r++) {
    cards[5] = deck[t];
    cards[6] = deck[r];
    let n = 0;
    for (let k = 0; k < live.length; k++) {
      const [c, d] = COMBOS[live[k]];
      if (c === deck[t] || d === deck[t] || c === deck[r] || d === deck[r]) continue;
      cards[0] = c;
      cards[1] = d;
      order[n++] = evaluate(cards, 7) * 2048 + k;
    }
    const sorted = order.subarray(0, n).sort();
    for (let p = 0; p < 2; p++) {
      const opp = w[1 - p];
      below.fill(0);
      for (let i = 0; i < n;) {
        const rank = Math.floor(sorted[i] / 2048);
        let end = i;
        tied.fill(0);
        for (; end < n && Math.floor(sorted[end] / 2048) === rank; end++) add(tied, sorted[end] % 2048, opp[sorted[end] % 2048]);
        for (; i < end; i++) {
          const k = sorted[i] % 2048;
          won[p][k] += facing(below, k) + (facing(tied, k) + opp[k]) / 2; // the same two cards are blocked twice
        }
        for (let c = 0; c < 53; c++) below[c] += tied[c];
      }
      for (let i = 0; i < n; i++) met[p][sorted[i] % 2048] += facing(below, sorted[i] % 2048) + opp[sorted[i] % 2048];
    }
  }
  return ranges.map((_, p) => {
    const [x, m] = [new Float64Array(N), new Float64Array(N)];
    live.forEach((k, i) => {
      x[CLASS_OF[k]] += w[p][i] * won[p][i];
      m[CLASS_OF[k]] += w[p][i] * met[p][i];
    });
    return Array.from(x, (v, c) => (m[c] > 0 ? Math.round((1e4 * v) / m[c]) / 1e4 : 0));
  });
}

// ---- run: sampled flops for one line ---------------------------------------------------

// Flops dealt off shuffled decks, 17 per deck: every flop is uniform, and each
// rank comes up almost equally often, so few flops still balance who hits.
export function dealFlops(rng, n) {
  const flops = [];
  while (flops.length < n) {
    const deck = Array.from({ length: 52 }, (_, i) => i);
    for (let i = 51; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    for (let k = 0; k + 3 <= 51 && flops.length < n; k += 3) flops.push(deck.slice(k, k + 3).map(idToCard));
  }
  return flops;
}

// Exploitability to solve a flop to, as a share of the pot. A hand's value moves
// by about 0.1 pot from flop to flop, so more flops beat closer solves.
const TARGET = 0.025;

function run() {
  const format = arg('format');
  const line = arg('line');
  if (!FORMATS[format]) throw new Error(`Unknown format "${format}": ${Object.keys(FORMATS).join(', ')}`);
  const lines = JSON.parse(fs.readFileSync(path.join(dir, 'lines', `${format}.json`), 'utf8'));
  const seed = +arg('seed', 1);
  const part = +arg('part', 0);
  const parts = +arg('parts', 1);
  const budget = +arg('minutes', 50) * 60000;
  const maxFlops = +arg('flops', 100);
  const target = +arg('target', TARGET);
  const t0 = Date.now();
  // Several lines share the time of one job equally.
  line.split(',').forEach((name, k, all) => {
    const L = lines.lines[name];
    if (!L) return console.log(`${format} ${name}: no flop at this depth; skipped`);
    const until = t0 + (budget * (k + 1)) / all.length;
    // A line nobody takes has nothing to measure.
    if (L.ranges.some((r) => width(r) < 0.002)) return console.log(`${format} ${name}: ${L.players.join(' vs ')} hardly ever reach this flop; skipped`);
    const nameSeed = [...name].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, [...format].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7));
    const flops = dealFlops(mulberry32(nameSeed ^ seed), maxFlops * parts).filter((_, i) => i % parts === part);
    const flopSizes = name.startsWith('3bp') || name.startsWith('4bp') ? [0.3, 0.3] : undefined;
    const job = { ranges: L.ranges, pot: L.pot * BB_DOLLARS, stack: L.behind * BB_DOLLARS, flopSizes, target, maxIterations: +arg('max-iterations', 200) };
    console.log(`${format} ${name} part ${part + 1}/${parts}: ${L.players.join(' vs ')}, pot ${L.pot.toFixed(1)}bb, ${L.behind.toFixed(1)}bb behind, ranges ${L.ranges.map((r) => `${(100 * width(r)).toFixed(1)}%`).join(' vs ')}`);
    const done = [];
    let longest = 0;
    for (const board of flops) {
      if (Date.now() + longest * 0.7 > until) break;
      const t = Date.now();
      try {
        const r = solveFlop({ ...job, board });
        done.push([r, board]);
        console.log(`  ${board.join('')}: ${r.iterations} it, ${(r.exploitability * 100).toFixed(2)}% pot, ${r.hands.join(' x ')} hands, ${((Date.now() - t) / 1000).toFixed(0)} s, ${r.mb} MB`);
      } catch (err) {
        console.log(`  ${board.join('')}: failed (${err.message})`);
      }
      longest = Math.max(longest, Date.now() - t);
    }
    if (!done.length) return console.log('  no flop finished');
    const players = [0, 1].map((p) => ({ pos: L.players[p], range: L.ranges[p] }));
    fs.mkdirSync(calDir, { recursive: true });
    // Files from every round are kept: each holds the ranges it was solved with.
    const file = path.join(calDir, `${format}-${name}.s${seed}.p${part}.json`);
    fs.writeFileSync(file, JSON.stringify({
      format, line: name, part, parts, pot: L.pot, behind: L.behind, spr: L.spr, preflopModel: lines.model, target, seed,
      flops: done.map(([r, board]) => ({
        board, sizes: r.sizes, exploitability: round(r.exploitability), iterations: r.iterations, ms: Math.round(r.ms), mb: r.mb, matched: round(r.matched),
        players: r.players.map((x) => ({ W: Array.from(x.W, round), R: Array.from(x.R, round), Q: Array.from(x.EQ, (e, c) => (x.W[c] > 0 ? Math.round((1e4 * e) / x.W[c]) / 1e4 : 0)) })),
      })),
      players,
    }) + '\n');
    console.log(`wrote ${path.relative(root, file)}`);
  });
}

// Adds each class's flop equity (Q) to the files that lack it: 0.4 s a flop.
function addEquities() {
  const [part, parts] = [+arg('part', 0), +arg('parts', 1)];
  for (const file of fs.readdirSync(calDir).filter((f) => f.endsWith('.json')).sort().filter((_, i) => i % parts === part)) {
    const text = fs.readFileSync(path.join(calDir, file), 'utf8');
    const cal = JSON.parse(text);
    if (cal.flops.every((f) => f.players[0].Q)) continue;
    for (const f of cal.flops) flopEquities(f.board, cal.players.map((x) => x.range)).forEach((Q, p) => (f.players[p].Q = Q));
    fs.writeFileSync(path.join(calDir, file), JSON.stringify(cal) + '\n');
    console.log(`${file}: equities of ${cal.flops.length} flops`);
  }
}

// A round: minutes of one 4-core runner per line, per format. Wide ranges and
// deep stacks take 3-15 minutes a flop, 4-bet pots well under one.
const LINE_MINUTES = {
  'srp-btn-bb': 100, 'srp-sb-bb': 100, 'limp-sb-bb': 100, 'srp-co-btn': 60, 'srp-utg-bb': 50, 'srp-utg-btn': 40,
  '3bp-btn-bb,3bp-sb-bb': 50, '3bp-co-btn,3bp-utg-btn,3bp-utg-bb': 50, '4bp-btn-sb,4bp-co-btn': 25,
};
const JOB_MINUTES = 100;
// The live formats have 2,000 flops from the first rounds, short stacks solve fast.
const FORMAT_SHARE = { 'mtt-20': 0.4, 'mtt-50': 0.7, 'live-100': 0.25, 'live-200': 0.25, 'live-400': 0.8, 'live-800': 0.8 };
function matrix() {
  const scale = +arg('scale', 1.4);
  // Bubble tables use the MTT measurements: the flops are played for the same chips.
  const only = arg('formats', '').split(',').filter((id) => id && id !== 'true');
  const formats = only.length ? only : Object.keys(FORMATS).filter((id) => FORMATS[id].family !== 'bubble' && FORMAT_SHARE[id] !== 0);
  return formats.flatMap((format) => Object.entries(LINE_MINUTES).flatMap(([line, m]) => {
    const total = m * scale * (FORMAT_SHARE[format] || 1);
    const parts = Math.ceil(total / JOB_MINUTES);
    return Array.from({ length: parts }, (_, part) => ({ format, line, minutes: Math.round(total / parts), part, parts }));
  }));
}

// ---- fit ---------------------------------------------------------------------------
//
// One regression over every calibration file: per player and hand class, the
// mean gap between solved pot share and flop equity is modelled as
//   sum_k sum_b coef[k][b] * spr / (spr + BASES[b]) * T_k
// where T_k is term k (js/preflop.js#termValues) averaged over the opponent's
// range with card removal. Each file is its own group (its own ranges), so
// files from earlier rounds remain valid data.

const aggressorOf = (line) => {
  const raises = CALIBRATION_LINES[line].filter(([, a]) => a === 'raise');
  return raises.length ? raises[raises.length - 1][0] : null;
};

// classes: per player, the hands to describe (default: the ones in their range).
function design(cal, eq, hs, classes = null) {
  const rows = [];
  const aggr = aggressorOf(cal.line);
  const hero = classes || cal.players.map((x) => [...CLASSES.keys()].filter((c) => x.range[c] > 0));
  const basis = BASES.map((h) => cal.spr / (cal.spr + h));
  for (let p = 0; p < 2; p++) {
    const me = cal.players[p];
    const opp = cal.players[1 - p];
    const d = p === 1 ? 1 : -1; // player 1 is in position
    const a = aggr === me.pos ? 1 : aggr === opp.pos ? -1 : 0;
    const up = a > 0 || (a === 0 && me.pos === 'BB'); // has the raiser's part (js/preflop.js#MATCHUPS)
    for (const c of hero[p]) {
      let m = 0;
      let q = 0; // equity over every flop
      const T = new Float64Array(TERMS.length);
      for (let j = 0; j < N; j++) {
        const x = opp.range[j] * COMPAT[c * N + j];
        if (!x) continue;
        termValues(eq[c * N + j], c, j, d, a, hs).forEach((t, k) => (T[k] += x * t));
        m += x;
        q += x * eq[c * N + j];
      }
      if (m > 0) rows.push({ p, c, a, up, q: q / m, x: [...T].flatMap((t) => basis.map((g) => (g * t) / m)) });
    }
  }
  return rows;
}

// Chance that a pocket pair flops a set or better.
const SET_ODDS = 1 - (48 * 47 * 46) / (50 * 49 * 48);
// Per row: mean gap over the given flops, weighted by how often the class
// reaches the flop (each player's weights sum to 1). Pairs earn most of their
// gap on the 12% of flops that make a set, which a dozen flops over- or
// under-sample: their set and no-set flops are averaged separately and combined
// at the exact odds (a pair that saw only one kind has no target).
// slopes (flopSlopes): a control variate. A hand's gap rises with its equity on
// the flop, and its mean equity over all flops is known exactly, so what the
// sampled flops gave it above or below that is taken off again.
export function targets(rows, flops, slopes = null) {
  const zero = () => [0, 1].map(() => [new Float64Array(N), new Float64Array(N)]);
  const W = zero(); // [player][set flopped][class]
  const R = zero();
  const Q = zero();
  for (const f of flops) {
    const ranks = new Set(f.board.map((card) => card[0]));
    for (let p = 0; p < 2; p++) for (let c = 0; c < N; c++) {
      const set = CLASSES[c].length === 2 && ranks.has(CLASSES[c][0]) ? 1 : 0;
      W[p][set][c] += f.players[p].W[c];
      R[p][set][c] += f.players[p].R[c];
      if (slopes) Q[p][set][c] += f.players[p].Q[c] * f.players[p].W[c];
    }
  }
  const tot = W.map((kinds) => kinds.reduce((s, a) => s + a.reduce((x, y) => x + y, 0), 0));
  const y = [];
  const w = [];
  for (const { p, c, q } of rows) {
    const [miss, set] = [W[p][0][c], W[p][1][c]];
    const pair = CLASSES[c].length === 2;
    if (!(miss + set > 0) || (pair && !(miss > 0 && set > 0))) {
      y.push(0);
      w.push(0);
      continue;
    }
    const mean = (x) => (pair ? (1 - SET_ODDS) * x[p][0][c] / miss + SET_ODDS * x[p][1][c] / set : x[p][0][c] / miss);
    y.push(mean(R) - (slopes ? slopes[p][+pair] * (mean(Q) - q) : 0));
    w.push((miss + set) / tot[p]);
  }
  return { y, w };
}

// How much a hand's gap moves with its equity from flop to flop, per pot type
// (srp, 3bp, ...), player, and pair or not: { srp: [[unpaired, pair], ...] }.
export function flopSlopes(cals) {
  const acc = {};
  for (const { flops, line } of cals) {
    const s = (acc[line.split('-')[0]] ||= [0, 1].map(() => [0, 1].map(() => [0, 0])));
    for (let p = 0; p < 2; p++) for (let c = 0; c < N; c++) {
      const pair = +(CLASSES[c].length === 2);
      const seen = flops.filter((f) => f.players[p].W[c] > 0);
      for (const kind of pair ? [0, 1] : [0]) {
        const pts = seen.filter((f) => !pair || +f.board.some((card) => card[0] === CLASSES[c][0]) === kind).map((f) => [f.players[p].Q[c], f.players[p].R[c] / f.players[p].W[c]]);
        if (pts.length < 2) continue;
        const [mq, my] = [0, 1].map((k) => pts.reduce((x, pt) => x + pt[k], 0) / pts.length);
        for (const [q, y] of pts) {
          s[p][pair][0] += WEIGHTS[c] * (q - mq) * (y - my);
          s[p][pair][1] += WEIGHTS[c] * (q - mq) ** 2;
        }
      }
    }
  }
  return Object.fromEntries(Object.entries(acc).map(([k, s]) => [k, s.map((x) => x.map(([xy, xx]) => (xx > 0 ? round(xy / xx) : 0)))]));
}

// Weight of a file in the fit: its flops, or 0 when a player's range is under
// MIN_WIDTH of all hands. Against a range that is nearly one hand (rounds 1-4
// had callers holding only QQ) the opponent plays a different game.
const MIN_WIDTH = 0.015;
const width = (range) => range.reduce((s, x, c) => s + x * WEIGHTS[c], 0) / 1326;
const fileWeight = (cal) => (cal.players.some((p) => width(p.range) < MIN_WIDTH) ? 0 : cal.flops.length / 12);

// Weighted least squares over groups of rows; ridge shrinks each coefficient
// in proportion to its column's scale.
function wls(groups, ridge) {
  const k = groups[0].rows[0].x.length;
  const A = Array.from({ length: k }, () => new Float64Array(k + 1));
  for (const { rows, t, weight } of groups) {
    rows.forEach((r, n) => {
      const w = t.w[n] * weight;
      if (!w) return;
      for (let i = 0; i < k; i++) {
        A[i][k] += w * r.x[i] * t.y[n];
        for (let j = 0; j < k; j++) A[i][j] += w * r.x[i] * r.x[j];
      }
    });
  }
  for (let i = 0; i < k; i++) A[i][i] = A[i][i] * (1 + ridge) + 1e-12;
  return solveLinear(A);
}

const sse = (rows, beta, t) => rows.reduce((s, r, n) => s + t.w[n] * (t.y[n] - r.x.reduce((u, x, i) => u + x * beta[i], 0)) ** 2, 0);

const predict = (r, beta) => r.x.reduce((u, x, i) => u + x * beta[i], 0);

// ---- matchup corrections (js/preflop.js#matchupShift): what the regression
// misses on each line, one number per hand and role. A Gaussian process:
// corrections are 0 give or take a little, and alike for similar hands
// (similarity), so a noisy hand leans on its neighbours and an unmeasured one
// falls back to them, or to 0 when none are near. Each format's fit starts from
// one over every format, where those at a similar SPR count most.

const LINE_MATCHUP = {
  'srp-utg-bb': 'oopEarly', 'srp-btn-bb': 'oopLate', 'srp-utg-btn': 'ipEarly', 'srp-co-btn': 'ipLate', 'srp-sb-bb': 'sb', 'limp-sb-bb': 'limp',
  '3bp-btn-bb': 'threeBetIp', '3bp-utg-bb': 'threeBetIpEarly', '3bp-co-btn': 'threeBetOop', '3bp-utg-btn': 'threeBetOopEarly', '3bp-sb-bb': 'threeBetSb',
  '4bp-btn-sb': 'fourBetOop', '4bp-co-btn': 'fourBetIp',
};
const SPR_REACH = 0.8; // how far apart, in log(spr), pots stay alike
const OTHER_FAMILY = 0.5; // weight of another family's ranges at the same SPR
const GROUPS = Object.keys(MATCHUP_GROUPS);
// Combos x flops of evidence a hand needs to count half on its own: in the fit over
// every format, and in a format's own step away from it. Chosen on held-out flops
// of the lines with 3-30 flops.
const SHRINK = 300;
const SHRINK_OWN = 1000;
const REACH = 3; // ranks over which hands of a kind stay alike
// Pairs differ more from the regression, and from each other: with the settings of
// other hands, flats with AA and KK came out 0.15 pot too low on held-out flops (now 0.02).
const PAIR_REACH = 1.5;
const PAIR_VARIANCE = 10; // against 1
const KINSHIP = 0.5; // how alike a suited hand and its offsuit twin are
const similarity = (i, j) => {
  const [a, b] = [CLASSES[i], CLASSES[j]];
  if ((a.length === 2) !== (b.length === 2)) return 0;
  const gap = (k) => 'AKQJT98765432'.indexOf(a[k]) - 'AKQJT98765432'.indexOf(b[k]);
  if (a.length === 2) return PAIR_VARIANCE * Math.exp(-(gap(0) ** 2) / (2 * PAIR_REACH ** 2));
  const d2 = gap(0) ** 2 + gap(1) ** 2;
  return Math.exp(-d2 / (2 * REACH ** 2)) * (a[2] === b[2] ? 1 : KINSHIP);
};
// Inverse of the prior covariance, the penalty matrix of the fit.
let PRIOR = null;
function prior() {
  if (PRIOR) return PRIOR;
  const M = Array.from({ length: N }, (_, i) => Float64Array.from({ length: 2 * N }, (__, j) => (j < N ? similarity(i, j) + (i === j ? 0.02 : 0) : j - N === i ? 1 : 0)));
  for (let c = 0; c < N; c++) {
    const p = M[c][c]; // positive definite: no pivoting needed
    for (let j = c; j < 2 * N; j++) M[c][j] /= p;
    for (let r = 0; r < N; r++) {
      const f = M[r][c];
      if (r === c || !f) continue;
      for (let j = c; j < 2 * N; j++) M[r][j] -= f * M[c][j];
    }
  }
  return (PRIOR = M.map((row) => row.slice(N)));
}
const MIN_REACH = 0.1; // classes barely in a range are measured too noisily
const measured = (c, r, n) => c.t.w[n] > 0 && c.cal.players[r.p].range[r.c] >= MIN_REACH;

// Row of the correction regression: [caller values, raiser values]; the hand's
// own counts +1, the opponent's minus their share of its range.
function groupRow(c, r) {
  const x = new Float64Array(2 * N);
  const opp = c.cal.players[1 - r.p].range;
  const [mine, theirs] = r.up ? [N, 0] : [0, N];
  let m = 0;
  for (let j = 0; j < N; j++) m += opp[j] * COMPAT[r.c * N + j];
  for (let j = 0; j < N; j++) x[theirs + j] -= (opp[j] * COMPAT[r.c * N + j]) / m;
  x[mine + r.c] += 1;
  return x;
}

// A higher pair is worth at least as much of the pot as a lower one: it beats it
// and flops as many sets. A few flops can say otherwise (TT below 66), so each
// line's corrections are moved, as little as possible, until they agree. Checked
// against the opponent's measured range and against the hands they play for
// sure, which is narrower.
const PAIRS = [...CLASSES.keys()].filter((c) => CLASSES[c].length === 2); // AA first
const SURE = 0.35; // more than js/preflop.js#rangesAlong mixes in to measure
export function orderPairs(files, beta, v, eq, hs) {
  const { cal } = files[files.length - 1];
  const sure = cal.players.map((x) => ({ ...x, range: x.range.map((w) => (w > SURE ? w : 0)) }));
  for (const players of [cal.players, sure, cal.players, sure]) {
    if (players.some((x) => !x.range.some((w) => w > 0))) continue;
    const c = { cal: { ...cal, players } };
    const rows = design(c.cal, eq, hs, [PAIRS, PAIRS]);
    for (const p of [0, 1]) {
      const mine = rows.filter((r) => r.p === p);
      const share = mine.map((r) => r.q + predict(r, beta) + dot(groupRow(c, r), v));
      const seen = mine.map((r) => 1 + files.reduce((s, f) => s + (f.cal.players[p].range[r.c] >= MIN_REACH ? f.cal.flops.length : 0), 0));
      fallingFit(share, seen).forEach((x, i) => (v[(mine[i].up ? N : 0) + mine[i].c] += x - share[i]));
    }
  }
}

// The nearest sequence that never rises (weighted least squares: pool what is out of order).
export function fallingFit(y, w) {
  const blocks = [];
  y.forEach((x, i) => {
    blocks.push({ sum: x * w[i], w: w[i], n: 1 });
    while (blocks.length > 1) {
      const [a, b] = blocks.slice(-2);
      if (a.sum / a.w >= b.sum / b.w) break;
      blocks.splice(-2, 2, { sum: a.sum + b.sum, w: a.w + b.w, n: a.n + b.n });
    }
  });
  return blocks.flatMap((b) => Array(b.n).fill(b.sum / b.w));
}

function solveLinear(A) {
  const k = A.length;
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j];
    }
  }
  return A.map((row, i) => row[k] / row[i]);
}

// tables: { eq, hs }, to keep pairs in order (orderPairs); without them they are left as fitted.
export function fitMatchups(cals, beta, tables = null) {
  const K = 2 * N;
  const P = prior();
  // Normal equations of one file, so every fit is a weighted sum of them.
  const parts = new Map();
  const partOf = (c) => {
    if (parts.has(c)) return parts.get(c);
    const A = new Float64Array(K * K);
    const b = new Float64Array(K);
    c.rows.forEach((r, n) => {
      if (!measured(c, r, n)) return;
      const w = c.cal.flops.length * WEIGHTS[r.c];
      const x = rowOf(c, n);
      const e = c.t.y[n] - predict(r, beta);
      for (let i = 0; i < K; i++) {
        if (!x[i]) continue;
        const wx = w * x[i];
        b[i] += wx * e;
        for (let j = 0; j < K; j++) A[i * K + j] += wx * x[j];
      }
    });
    parts.set(c, { A, b });
    return parts.get(c);
  };
  // Corrections around `start`: argmin of the penalty on (v - start) plus the errors.
  const solve = (files, start, shrink) => {
    const M = Array.from({ length: K }, (_, i) => Float64Array.from({ length: K + 1 }, (__, j) => (j < K && (i < N) === (j < N) ? shrink * P[i % N][j % N] : 0)));
    for (const [c, w] of files) {
      const { A, b } = partOf(c);
      for (let i = 0; i < K; i++) {
        let e = b[i];
        for (let j = 0; j < K; j++) {
          e -= A[i * K + j] * start[j];
          M[i][j] += w * A[i * K + j];
        }
        M[i][K] += w * e;
      }
    }
    return solveSym(M).map((v, i) => v + start[i]);
  };
  const out = {};
  for (const [line, matchup] of Object.entries(LINE_MATCHUP)) {
    const of = cals.filter((c) => c.weight && c.cal.line === line);
    for (const id of new Set(of.map((c) => c.cal.format))) {
      const mine = of.filter((c) => c.cal.format === id);
      const { family } = FORMATS[id];
      const { spr } = mine[0].cal;
      const near = of.map((c) => [c, Math.exp(-(Math.log(c.cal.spr / spr) ** 2) / (2 * SPR_REACH ** 2)) * (FORMATS[c.cal.format].family === family ? 1 : OTHER_FAMILY)]).filter(([, w]) => w > 0.02);
      const v = solve(mine.map((c) => [c, 1]), solve(near, new Float64Array(K), SHRINK), SHRINK_OWN);
      if (tables) orderPairs(mine, beta, v, tables.eq, tables.hs);
      ((out[family] ||= {})[matchup] ||= []).push({ spr, caller: Array.from(v.slice(0, N), round), raiser: Array.from(v.slice(N), round) });
    }
  }
  for (const byLine of Object.values(out)) for (const at of Object.values(byLine)) at.sort((x, y) => x.spr - y.spr);
  return out;
}

// Cholesky solve of a symmetric positive definite system [A | b].
function solveSym(M) {
  const k = M.length;
  for (let i = 0; i < k; i++) {
    for (let j = 0; j <= i; j++) {
      let s = M[i][j];
      const [a, b] = [M[i], M[j]];
      for (let q = 0; q < j; q++) s -= a[q] * b[q];
      if (i === j) a[i] = Math.sqrt(s);
      else a[j] = s / b[j];
    }
  }
  const x = new Float64Array(k);
  for (let i = 0; i < k; i++) {
    let s = M[i][k];
    for (let q = 0; q < i; q++) s -= M[i][q] * x[q];
    x[i] = s / M[i][i];
  }
  for (let i = k - 1; i >= 0; i--) {
    let s = x[i];
    for (let q = i + 1; q < k; q++) s -= M[q][i] * x[q];
    x[i] = s / M[i][i];
  }
  return x;
}

const dot = (x, v) => x.reduce((s, y, i) => s + y * v[i], 0);
function rowOf(c, n) {
  c.groupRows ||= new Map();
  if (!c.groupRows.has(n)) c.groupRows.set(n, groupRow(c, c.rows[n]));
  return c.groupRows.get(n);
}

function correction(c, n, matchups) {
  const at = matchups?.[FORMATS[c.cal.format].family]?.[LINE_MATCHUP[c.cal.line]]?.find((m) => m.spr === c.cal.spr);
  return at ? dot(rowOf(c, n), [...at.caller, ...at.raiser]) : 0;
}

// Cross-validation of the regression: fit without one format's round, predict it.
const foldOf = (c) => `${c.cal.format}|${c.cal.seed}`;
function crossValidate(cals, ridge) {
  let [err, base] = [0, 0];
  for (const fold of new Set(cals.map(foldOf))) {
    const beta = wls(cals.filter((c) => foldOf(c) !== fold), ridge);
    for (const c of cals) {
      if (foldOf(c) !== fold) continue;
      err += c.weight * sse(c.rows, beta, c.t);
      base += c.weight * sse(c.rows, beta.map(() => 0), c.t);
    }
  }
  return 1 - err / base;
}

// Held-out flops: fit the corrections on 2/3 of every file's flops and predict
// the rest. Per pot type, the hand-by-hand R^2 without and with corrections.
const FOLDS = 3;
function heldOut(cals, beta, tables) {
  const pots = {};
  const subset = (c, keep) => {
    const flops = c.cal.flops.filter((_, i) => keep(i % FOLDS));
    return { ...c, cal: { ...c.cal, flops }, t: targets(c.rows, flops, c.slope), groupRows: undefined };
  };
  for (let k = 0; k < FOLDS; k++) {
    const matchups = fitMatchups(cals.filter((c) => c.cal.flops.length >= FOLDS).map((c) => subset(c, (i) => i !== k)), beta, tables);
    for (const c of cals) {
      if (c.cal.flops.length < FOLDS) continue;
      const test = subset(c, (i) => i === k);
      const s = (pots[`${FORMATS[c.cal.format].family} ${c.cal.line.split('-')[0]}`] ||= [0, 0, 0]);
      test.rows.forEach((r, n) => {
        if (!measured(test, r, n)) return;
        const w = test.cal.flops.length * WEIGHTS[r.c];
        const e = test.t.y[n] - predict(r, beta);
        s[0] += w * e ** 2;
        s[1] += w * (e - correction(test, n, matchups)) ** 2;
        s[2] += w * test.t.y[n] ** 2;
      });
    }
  }
  return Object.fromEntries(Object.entries(pots).sort().map(([k, s]) => [k, [round(1 - s[0] / s[2]), round(1 - s[1] / s[2])]]));
}

// Hand groups the model must get right on average, for raisers and callers
// separately, overall and on every line and depth. R^2 alone hid a 0.1-0.3 pot
// error on callers' pairs for 3 rounds, and the overall means then hid that
// the BB's pairs were 0.1 too low vs UTG while the BTN's were too high vs CO.
export const HAND_GROUPS = MATCHUP_GROUPS;
const MAX_BIAS = 0.05; // of the pot

// Mean of measured - fitted share per group and role (and line), weighted by
// combos and flops. se: standard error from flop to flop. A line's group fails
// only when it is off by more than noise (2 se).
function checkGroups(cals, beta, matchups, byLine = false) {
  const acc = new Map();
  for (const c of cals) {
    if (!c.weight) continue;
    const rows = new Map(); // key -> [[row, combos x flops, miss]]
    c.rows.forEach((r, n) => {
      if (GROUP_OF[r.c] < 0 || !measured(c, r, n)) return;
      const key = [r.up ? 'raiser' : 'caller', GROUPS[GROUP_OF[r.c]], ...(byLine ? [c.cal.format, c.cal.line] : [])].join('|');
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push([r, c.cal.flops.length * WEIGHTS[r.c], c.t.y[n] - predict(r, beta) - correction(c, n, matchups)]);
    });
    for (const [key, list] of rows) {
      if (!acc.has(key)) acc.set(key, []);
      const w = list.reduce((s, x) => s + x[1], 0);
      acc.get(key).push({ w, miss: list.reduce((s, x) => s + x[1] * x[2], 0) / w, variance: flopVariance(c.cal.flops, list.map(([r]) => r), c.slope) });
    }
  }
  return [...acc].map(([key, files]) => {
    const [role, group, format, line] = key.split('|');
    const W = files.reduce((s, f) => s + f.w, 0);
    const bias = files.reduce((s, f) => s + f.w * f.miss, 0) / W;
    // One flop says nothing about the spread.
    const se = files.some((f) => f.variance === null) ? null : Math.sqrt(files.reduce((s, f) => s + (f.w / W) ** 2 * f.variance, 0));
    const ok = Math.abs(bias) <= MAX_BIAS || (byLine && (se === null || Math.abs(bias) <= 2 * se));
    return { role, group, ...(byLine ? { format, line } : {}), bias: round(bias), se: se === null ? null : round(se), ok };
  });
}

// Variance of the mean gap of some hands over a file's flops, or null with one flop.
function flopVariance(flops, rows, slopes) {
  const means = flops.map((f) => {
    let [w, y] = [0, 0];
    for (const { p, c, q } of rows) {
      const mass = f.players[p].W[c];
      if (!(mass > 0)) continue;
      w += WEIGHTS[c];
      y += WEIGHTS[c] * (f.players[p].R[c] / mass - slopes[p][+(CLASSES[c].length === 2)] * (f.players[p].Q[c] - q));
    }
    return w ? y / w : null;
  }).filter((x) => x !== null);
  const n = means.length;
  if (n < 2) return null;
  const mean = means.reduce((s, x) => s + x, 0) / n;
  return means.reduce((s, x) => s + (x - mean) ** 2, 0) / (n * (n - 1));
}

// The parts of one line and round are one deal with the same ranges: join their
// flops, because a pair only counts where a file has flops with and without a set.
export function mergeParts(loaded) {
  const out = new Map();
  for (const { file, cal } of loaded) {
    const key = file.replace(/\.p\d+\.json$/, '.json');
    const had = out.get(key);
    const same = had && had.cal.players.every((p, i) => p.range.every((x, c) => x === cal.players[i].range[c]));
    if (same) had.cal = { ...had.cal, flops: [...had.cal.flops, ...cal.flops] };
    else out.set(had ? file : key, { file: had ? file : key, cal });
  }
  return [...out.values()];
}

export const RIDGES = [0, 0.001, 0.01, 0.03, 0.1, 0.3];

// Chips matched after the flop, size x spr / (spr + half), least squares over the flops.
function fitCommitted(cals) {
  const pts = cals.flatMap((c) => c.cal.flops.filter((f) => f.matched !== undefined).map((f) => [c.cal.spr, f.matched]));
  if (!pts.length) return null;
  let best = null;
  for (let half = 0.25; half < 60; half *= 1.05) {
    const g = pts.map(([x]) => x / (x + half));
    const size = g.reduce((s, x, i) => s + x * pts[i][1], 0) / g.reduce((s, x) => s + x * x, 0);
    const err = g.reduce((s, x, i) => s + (pts[i][1] - size * x) ** 2, 0);
    if (!best || err < best.err) best = { err, size, half };
  }
  return [round(best.size), round(best.half)];
}

function fit() {
  const { eq } = equityTables(JSON.parse(fs.readFileSync(path.join(dir, 'equity.json'), 'utf8')));
  const hs = handStrength(eq);
  const files = fs.existsSync(calDir) ? fs.readdirSync(calDir).filter((f) => f.endsWith('.json')).sort() : [];
  if (!files.length) throw new Error('No calibration files: run `calibrate.mjs run` first');
  const loaded = files.map((file) => {
    const cal = JSON.parse(fs.readFileSync(path.join(calDir, file), 'utf8'));
    cal.format ||= `live-${cal.depth}`; // rounds before there were formats
    return { file, cal };
  });
  const merged = mergeParts(loaded);
  const slopes = flopSlopes(merged.map(({ cal }) => cal));
  const cals = merged.map(({ file, cal }) => {
    const rows = design(cal, eq, hs);
    const slope = slopes[cal.line.split('-')[0]];
    return { file, cal, rows, slope, t: targets(rows, cal.flops, slope), weight: fileWeight(cal) };
  });
  const used = cals.filter((c) => c.weight > 0);
  console.log(`${used.length} of ${cals.length} files used (a range under ${MIN_WIDTH * 100}% of hands excludes a file)`);
  const scores = RIDGES.map((r) => crossValidate(used, r));
  // The lightest ridge within 0.005 of the best: ties go to less shrinkage,
  // which otherwise pulls the strongest hands toward their equity.
  const best = scores.findIndex((s) => s >= Math.max(...scores) - 0.005);
  const ridge = RIDGES[best];
  console.log(`regression R^2 on rounds and formats left out, by ridge: ${RIDGES.map((r, i) => `${r}: ${scores[i].toFixed(3)}`).join(', ')} -> ${ridge}`);
  const beta = wls(used, ridge);
  const matchups = fitMatchups(used, beta, { eq, hs });
  const pots = heldOut(used, beta, { eq, hs });
  for (const [name, [without, with_]] of Object.entries(pots)) console.log(`${name.padEnd(10)} held-out flops, R^2 hand by hand: ${without.toFixed(3)}, with matchup corrections ${with_.toFixed(3)}`);
  const coef = TERMS.map((_, k) => BASES.map((__, b) => round(beta[k * BASES.length + b])));
  const commit = fitCommitted(used);
  const nFlops = used.reduce((s, c) => s + c.cal.flops.length, 0);
  const model = { source: `fitted to ${nFlops} flop solves in ${used.length} files (${new Date().toISOString().slice(0, 10)})`, terms: TERMS, bases: BASES, coef, ...(commit ? { commit } : {}), matchups };
  const fileStats = cals.map((c) => ({
    file: c.file, used: c.weight > 0, format: c.cal.format, line: c.cal.line, spr: round(c.cal.spr), flops: c.cal.flops.length,
    worstExploitability: Math.max(...c.cal.flops.map((f) => f.exploitability)),
  }));
  if (commit) console.log(`matched after the flop: ${commit[0]} pot x spr / (spr + ${commit[1]})`);
  console.log('coefficients by SPR:');
  for (const spr of [0.5, 2, 9, 18, 50, 120]) console.log(`  spr ${String(spr).padStart(4)}: ${realization(spr, model).map((c, k) => `${TERMS[k]} ${c.toFixed(3)}`).join('  ')}`);
  const checks = checkGroups(used, beta, matchups);
  const lineChecks = checkGroups(used, beta, matchups, true);
  console.log(`hand-group bias (measured - fitted, pots; limit ${MAX_BIAS}):`);
  for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.role} ${c.group.padEnd(18)} ${c.bias.toFixed(3)}`);
  const off = lineChecks.filter((c) => !c.ok);
  console.log(`by line: ${off.length} of ${lineChecks.length} off by more than ${MAX_BIAS} and 2 standard errors`);
  for (const c of off) console.log(`  FAIL ${c.format} ${c.line} ${c.role} ${c.group.padEnd(18)} ${c.bias.toFixed(3)} +- ${c.se === null ? '?' : c.se.toFixed(3)}`);
  fs.writeFileSync(path.join(dir, 'realization.json'), JSON.stringify({ model, ridge, cv: scores.map((r2, i) => ({ ridge: RIDGES[i], r2: round(r2) })), heldOut: pots, checks, lineChecks, files: fileStats }, null, 1) + '\n');
  console.log('wrote data/preflop/realization.json');
}

// ---- entry ---------------------------------------------------------------------------

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (cmd === 'run') run();
  else if (cmd === 'equities') addEquities();
  else if (cmd === 'fit') {
    addEquities();
    fit();
  }
  else if (cmd === 'matrix') console.log(JSON.stringify(matrix()));
  else console.log('usage: calibrate.mjs run --format cash-100 --line srp-btn-bb | fit | matrix');
}
