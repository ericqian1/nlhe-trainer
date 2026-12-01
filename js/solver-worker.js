// Web Worker that runs solves off the main thread.
// Messages in:  { id, type: 'estimate' | 'solve', spot, opts }
// Messages out: { id, type: 'built' | 'progress' | 'estimate' | 'done' | 'error', ... }

import { solveSpot } from './bank.js';
import { Solver, chooseSizes, BET_SIZES, cardToId } from './solver.js';

const toRanges = (spot) => ({ ...spot, ranges: spot.ranges.map((r) => Float64Array.from(r)) });

self.onmessage = (e) => {
  const { id, type, opts = {} } = e.data;
  const post = (msg) => self.postMessage({ id, ...msg });
  try {
    const spot = toRanges(e.data.spot);
    if (type === 'estimate') {
      // Build the tree and time a couple of iterations.
      const board = spot.board.map(cardToId);
      const sizes = chooseSizes({ board, pot: spot.pot, stack: spot.stack, ranges: spot.ranges, iterations: 30 }).sizes;
      const t0 = Date.now();
      const s = new Solver({ board, pot: spot.pot, stack: spot.stack, ranges: spot.ranges, sizes: [[sizes[0]], [sizes[1]]], firstStreetSizes: spot.flopSizes ? [[spot.flopSizes[0]], [spot.flopSizes[1]]] : undefined, locked: { player: spot.heroP, bets: BET_SIZES, raiseAllin: true }, algorithm: 'dcfr', sumStreets: 3 });
      const buildMs = Date.now() - t0;
      s.run(2);
      post({ type: 'estimate', stats: s.stats(), sizes, buildMs, msPerIteration: s.ms / 2 });
      return;
    }
    const { out } = solveSpot(spot, {
      ...opts,
      onBuilt: (stats) => post({ type: 'built', stats }),
      onProgress: (p) => post({ type: 'progress', ...p }),
    });
    post({ type: 'done', out });
  } catch (err) {
    post({ type: 'error', message: err.message });
  }
};
