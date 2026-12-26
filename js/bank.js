// Solve a heads-up spot and export the parts a drill or the strategy browser
// needs, in a compact JSON format shared by the offline bank
// (scripts/build-bank.mjs), the in-app generator and live solves.
//
// An export holds, for the street being solved (and, for a flop solve, the
// actual turn card's turn street): every action node's strategy for every
// hand in the acting player's range (uint8-quantised), the hero's EV for each
// action (GTO, and vs the villain's profile), and the villain's hand
// strength used by the profile tendencies.

import { Solver, chooseSizes, BET_SIZES, KIND, COMBOS, cardToId, comboOf } from './solver.js';

// ---- base64 helpers (browser and Node) ------------------------------------

export function toB64(typed) {
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(str, Type) {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Type(bytes.buffer);
}

// ---- solving ----------------------------------------------------------------

export const DEFAULT_TARGET = 0.005; // exploitability, as a fraction of the pot

// spot: { board: [...cards], pot, stack, ranges: [oop, ip] (Float64Array(1326)),
//   heroP: 0|1, profile, heroCards, villainCards, nextCards: [turn] for a
//   flop solve, sizes?: [oop, ip], flopSizes?: [oop, ip] (first street only),
//   start?, nodeLocks? (see Solver),
//   villainRange?: Float64Array(1326), the villain's range as its profile really plays
//   it when that differs from ranges[1 - heroP] (later streets of a drill). Only the
//   vs-profile EVs use it; the solution is for `ranges` }
// opts: { target, maxIterations, checkEvery, onProgress({ iterations, exploitability, ms, stats }),
//   backend: js/native.js#nativeSolveFresh to run the iterations in Rust (Node only), label }
export function solveSpot(spot, opts = {}) {
  const target = opts.target ?? DEFAULT_TARGET;
  const maxIterations = opts.maxIterations ?? 400;
  const checkEvery = opts.checkEvery ?? 25;
  const board = spot.board.map(cardToId);
  const sizes = spot.sizes || chooseSizes({ board, pot: spot.pot, stack: spot.stack, ranges: spot.ranges, start: spot.start }).sizes;
  const cfg = {
    board, pot: spot.pot, stack: spot.stack, ranges: spot.ranges,
    sizes: [[sizes[0]], [sizes[1]]],
    firstStreetSizes: spot.flopSizes ? [[spot.flopSizes[0]], [spot.flopSizes[1]]] : undefined,
    locked: { player: spot.heroP, bets: BET_SIZES, raiseAllin: true },
    algorithm: 'dcfr', sumStreets: 3, start: spot.start,
    nodeLocks: spot.nodeLocks,
  };
  let solver;
  let stats;
  let exploitability = Infinity;
  if (opts.backend) {
    // A native backend (Node only, js/native.js#nativeSolveFresh) runs the same loop.
    ({ solver, stats, exploitability } = opts.backend(cfg, { target, maxIterations, checkEvery, onBuilt: opts.onBuilt, onProgress: opts.onProgress, label: opts.label }));
  } else {
    solver = new Solver(cfg);
    stats = solver.stats();
    if (opts.onBuilt) opts.onBuilt(stats);
    while (solver.iterations < maxIterations) {
      solver.run(Math.min(checkEvery, maxIterations - solver.iterations));
      exploitability = solver.exploitability();
      if (opts.onProgress) opts.onProgress({ iterations: solver.iterations, exploitability, ms: solver.ms, stats });
      if (exploitability <= target) break;
    }
  }
  const out = exportSolution(solver, spot, sizes);
  out.iterations = solver.iterations;
  out.exploitability = exploitability;
  out.ms = solver.ms;
  out.stats = stats;
  return { solver, out };
}

// Per-hand EVs are stored as Int16 multiples of EV_STEP dollars (±$1638);
// EV_NONE marks a hand that can't be at the node (blocked by the opponent's range).
// Bump when the export changes; `npm run bank -- --rebuild --stale` re-solves older files.
export const EXPORT_FORMAT = 3;
export const EV_STEP = 0.05;
export const EV_NONE = -32768;
function quantizeEVs(childVals, A, nP, valid) {
  const q = new Int16Array(A * nP);
  for (let a = 0; a < A; a++) {
    for (let i = 0; i < nP; i++) {
      q[a * nP + i] = valid[i] > 0 ? Math.max(-32767, Math.min(32767, Math.round(childVals[a][i] / valid[i] / EV_STEP))) : EV_NONE;
    }
  }
  return q;
}

function quantize(strategy) {
  const q = new Uint8Array(strategy.length);
  for (let i = 0; i < q.length; i++) q[i] = Math.round(strategy[i] * 255);
  return q;
}

export function exportSolution(solver, spot, sizes) {
  const heroP = spot.heroP;
  const villainP = 1 - heroP;
  const nodes = [];
  const index = new Map(); // solver node -> export index
  const frame = new Map(); // solver node -> local-hand maps into the actual card's frame
  const turnCard = spot.nextCards && spot.nextCards[0] ? cardToId(spot.nextCards[0]) : -1;

  // Export the first street, then the actual turn's street under each line.
  const visit = (node, maps) => {
    if (node.kind !== KIND.ACT) return;
    index.set(node, nodes.length);
    frame.set(node, maps);
    nodes.push(node);
    for (const child of node.children) {
      if (child.kind === KIND.ACT) visit(child, maps);
      else if (child.kind === KIND.CHANCE && turnCard >= 0 && node.s === 0) {
        const k = child.orbits.findIndex((orbit) => orbit.some((o) => o.card === turnCard));
        const o = child.orbits[k].find((x) => x.card === turnCard);
        const turnMaps = [solver.permLocal[0][o.gInv], solver.permLocal[1][o.gInv]];
        if (child.children[k].kind === KIND.ACT) visit(child.children[k], turnMaps);
      }
    }
  };
  visit(solver.root, null);

  const local = (p, cards) => solver.local[p][comboOf(cards[0], cards[1])];
  const heroLocal = local(heroP, spot.heroCards);
  const villainLocal = local(villainP, spot.villainCards);
  // Index of a hand (actual frame) inside a node's solved (representative) frame.
  const inFrame = (node, p, i) => (frame.get(node) ? frame.get(node)[p][i] : i);

  const ev = new Map();
  const xev = new Map();
  // Every hero hand's EV per action at the hero's first-street nodes (for
  // range drills: any hand from the hero's range can be graded there).
  const evAll = new Map();
  const xevAll = new Map();
  const recorder = (store, storeAll) => (node, childVals, nP, rOpp) => {
    if (!index.has(node)) return;
    const sums = solver.blockedSums(heroP, rOpp);
    const i = inFrame(node, heroP, heroLocal);
    const valid = sums[i];
    store.set(node, childVals.slice(0, node.types.length).map((v) => (valid > 0 ? v[i] / valid : 0)));
    if (node.s === 0 && !frame.get(node)) storeAll.set(node, quantizeEVs(childVals, node.types.length, nP, sums));
  };
  // Hero EVs per action assume the hero plays its best response afterwards (the villain keeps
  // the solution). With the average strategy downstream, actions a hand almost never takes
  // inherit a barely-trained continuation and their losses come out far too large (format 3).
  solver.evaluate(solver.root, heroP, solver.weights[villainP], 'br', null, 0, recorder(ev, evAll));
  if (spot.profile && spot.profile !== 'pro') {
    const v = spot.villainRange;
    const reach = v ? Float64Array.from(solver.hands[villainP], (k) => v[k]) : solver.weights[villainP];
    solver.evaluate(solver.root, heroP, reach, 'exploit', spot.profile, 0, recorder(xev, xevAll));
  }

  const exported = nodes.map((node) => {
    const A = node.types.length;
    const nP = solver.n[node.player];
    const raw = solver.strategy(node);
    const maps = frame.get(node);
    // Strategy in the actual card's frame: hand i plays like hand map[i] did.
    const strat = new Float64Array(A * nP);
    for (let a = 0; a < A; a++) {
      for (let i = 0; i < nP; i++) strat[a * nP + i] = raw[a * nP + (maps ? maps[node.player][i] : i)];
    }
    const kids = node.children.map((child) => {
      if (child.kind === KIND.ACT) return index.get(child);
      if (child.kind === KIND.FOLD) return { t: 'fold', f: child.folder, c: child.c };
      if (child.kind === KIND.SHOW) return { t: 'show', c: child.c };
      // Chance: next street (or an all-in runout).
      const allIn = child.c[0] >= solver.stack;
      if (allIn) return { t: 'allin', c: child.c };
      const k = turnCard >= 0 && node.s === 0 ? child.orbits.findIndex((orbit) => orbit.some((o) => o.card === turnCard)) : -1;
      const next = k >= 0 ? index.get(child.children[k]) : undefined;
      return next === undefined ? { t: 'next', c: child.c } : { t: 'next', c: child.c, n: next };
    });
    const e = {
      s: node.s, p: node.player, c: node.c, base: node.base, ag: node.aggr,
      t: node.types, to: node.tos, k: kids,
      q: toB64(quantize(strat)),
    };
    if (node.locked.some(Boolean)) e.lk = node.locked.map((x) => (x ? 1 : 0));
    if (ev.has(node)) e.ev = ev.get(node).map((x) => Math.round(x * 1000) / 1000);
    if (xev.has(node)) e.xev = xev.get(node).map((x) => Math.round(x * 1000) / 1000);
    if (evAll.has(node)) e.eh = toB64(evAll.get(node));
    if (xevAll.has(node)) e.xeh = toB64(xevAll.get(node));
    return e;
  });

  // Villain hand strength per street (for the profile tendencies).
  const boardIds = spot.board.map(cardToId);
  const vs = [solver.strength(villainP, boardIds)[villainLocal]];
  if (turnCard >= 0) vs.push(solver.strength(villainP, [...boardIds, turnCard])[villainLocal]);

  // Each hand's equity against the other range at the start of the street.
  const eqh = [0, 1].map((p) => {
    const st = solver.strength(p, boardIds);
    return toB64(Uint8Array.from(st, (x) => Math.round(x * 255)));
  });

  return {
    format: EXPORT_FORMAT,
    evStep: EV_STEP,
    eqh,
    board: spot.board,
    turn: spot.nextCards ? spot.nextCards[0] : null,
    pot: spot.pot,
    stack: spot.stack,
    start: spot.start || null,
    sizes,
    flopSizes: spot.flopSizes || null,
    heroP,
    profile: spot.profile || 'pro',
    hands: solver.hands.map((h) => toB64(Uint16Array.from(h))),
    weights: solver.weights.map((w) => toB64(Float32Array.from(w))),
    vs: vs.map((x) => Math.round(x * 1000) / 1000),
    nodes: exported,
  };
}

// ---- loading ------------------------------------------------------------------

// A solution's frequencies mean little where play hardly ever gets: a hand that never takes
// a line keeps the first, untrained iterations there (often an even split). The EVs hold up
// better: solving 45 such turns again confirmed the best EV play in 42 and the most-played
// action in 12. So an action played SETTLE.share+ that loses more than SETTLE.loss of the
// pot is a contradiction, and the actions losing that much are taken out of the hand's mix.
export const SETTLE = { share: 0.1, loss: 0.03 };

// probs, ev (dollars), locked: per action; pot in dollars at the decision.
// Returns the corrected probabilities, or null when frequencies and EVs agree.
export function settle(probs, ev, locked, pot) {
  const free = probs.map((_, a) => a).filter((a) => !locked[a]);
  const best = free.reduce((b, a) => (ev[a] > ev[b] ? a : b), free[0]);
  const costly = (a) => ev[best] - ev[a] > SETTLE.loss * pot;
  if (!free.some((a) => probs[a] >= SETTLE.share && costly(a))) return null;
  const left = free.filter((a) => !costly(a));
  const sum = left.reduce((x, a) => x + probs[a], 0);
  return probs.map((x, a) => (!left.includes(a) ? 0 : sum > 0 ? x / sum : a === best ? 1 : 0));
}

// Decode an export into typed arrays (strategies normalised per hand, and settled where the
// export has the hand's EVs; `raw` keeps them as solved, e.g. after a node lock).
export function loadSolution(out, { raw = false } = {}) {
  const hands = out.hands.map((s) => Int32Array.from(fromB64(s, Uint16Array)));
  const weights = out.weights.map((s) => Float64Array.from(fromB64(s, Float32Array)));
  const local = hands.map((hs) => {
    const m = new Int32Array(1326).fill(-1);
    hs.forEach((k, i) => (m[k] = i));
    return m;
  });
  const nodes = out.nodes.map((e) => {
    const q = fromB64(e.q, Uint8Array);
    const A = e.t.length;
    const nP = hands[e.p].length;
    const strat = new Float32Array(A * nP);
    for (let i = 0; i < nP; i++) {
      let sum = 0;
      for (let a = 0; a < A; a++) sum += q[a * nP + i];
      for (let a = 0; a < A; a++) strat[a * nP + i] = sum ? q[a * nP + i] / sum : 1 / A;
    }
    const node = { ...e, strat, locked: e.lk ? e.lk.map(Boolean) : e.t.map(() => false) };
    if (e.eh) node.evh = decodeEVs(e.eh, out.evStep);
    if (e.xeh) node.xevh = decodeEVs(e.xeh, out.evStep);
    if (node.evh && !raw) settleNode(node, nP, out.pot + e.c[0] + e.c[1]);
    return node;
  });
  const eqh = out.eqh ? out.eqh.map((s) => Float32Array.from(fromB64(s, Uint8Array), (x) => x / 255)) : null;
  return { ...out, hands, weights, local, nodes, eqh };
}

function settleNode(node, nP, pot) {
  const acts = node.t.map((_, a) => a);
  node.unsettled = new Uint8Array(nP); // hands whose frequencies were corrected
  for (let i = 0; i < nP; i++) {
    const ev = acts.map((a) => node.evh[a * nP + i]);
    if (ev.some(Number.isNaN)) continue;
    const p = settle(acts.map((a) => node.strat[a * nP + i]), ev, node.locked, pot);
    if (!p) continue;
    node.unsettled[i] = 1;
    p.forEach((x, a) => (node.strat[a * nP + i] = x));
  }
}

function decodeEVs(str, step = EV_STEP) {
  const q = fromB64(str, Int16Array);
  return Float32Array.from(q, (x) => (x === EV_NONE ? NaN : x * step));
}

// EV of each action for one global combo of the hero at a loaded node, from
// the per-hand table (format 2, first-street hero nodes). `exploit` reads the
// vs-profile table. Null when the node has no table or the hand isn't there.
export function comboEVs(sol, node, combo, exploit = false) {
  const tab = exploit ? node.xevh : node.evh;
  if (!tab) return null;
  const i = sol.local[node.p][combo];
  if (i < 0) return null;
  const nP = sol.hands[node.p].length;
  const evs = node.t.map((_, a) => tab[a * nP + i]);
  return evs.some(Number.isNaN) ? null : evs;
}

// Probabilities of each action for one global combo at a loaded node.
export function comboStrategy(sol, node, combo) {
  const i = sol.local[node.p][combo];
  if (i < 0) return null;
  const nP = sol.hands[node.p].length;
  return node.t.map((_, a) => node.strat[a * nP + i]);
}

// The same for the hand whose EVs (dollars) are known: { probs, unsettled }.
export function settledStrategy(sol, node, combo, ev) {
  const probs = comboStrategy(sol, node, combo);
  if (!probs) return { probs, unsettled: false };
  const fixed = ev ? settle(probs, ev, node.locked, sol.pot + node.c[0] + node.c[1]) : null;
  return { probs: fixed || probs, unsettled: !!fixed || !!(node.unsettled && node.unsettled[sol.local[node.p][combo]]) };
}

export const handCombo = (cards) => comboOf(cards[0], cards[1]);
export { COMBOS };
