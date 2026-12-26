// Game formats the preflop solver has charts for: stacks, antes, raise sizes
// and payouts. The solver (js/preflop.js#buildTree), the charts and the app all
// read this file, so a size shown next to a chart is the size it was solved with.
//
// Families:
//   live    $1/$2 live cash with the trainer's sizes (js/sizing.js): 5bb opens
//   cash    9-handed cash with standard solver sizes: 2.5-3bb opens
//   mtt     9-handed tournament, big blind ante, chip EV (no payouts)
//   bubble  the same tables one place off the money, valued with ICM
// Amounts are big blinds, raises are "raise to".

import { ICM_BUBBLE } from './icm.js';

const SB = 7;
const BB = 8;
const round1 = (x) => Math.round(x * 10) / 10;

// The trainer's fixed formulas (js/sizing.js): 5bb open, +1 per limper, (4 + callers) x
// 3-bet, (2.5 + 0.5 x callers) x 4-bet, then all-in; past 200bb a 5-bet or
// 6-bet is 2.3x until that leaves too little behind.
function liveSizing(stack) {
  return {
    open: () => 5,
    iso: 6,
    three: (from, callers) => (4 + callers) * from,
    four: (from, callers) => Math.round((2.5 + 0.5 * callers) * from),
    more: stack > 200 ? (from) => Math.round(2.3 * from) : null,
    snap: 0.25,
  };
}

// Standard solver sizes. x = [in position, out of position] multiples of the
// raise faced; every caller in between adds one more open to a 3-bet and half
// a 3-bet to a 4-bet.
function standardSizing({ open, sb, iso, three, four, more = null, jam = [], snap = 0.33 }) {
  return {
    open: (i) => (i === SB ? sb : open),
    iso,
    three: (from, callers, ip) => round1((three[ip ? 0 : 1] + callers) * from),
    four: (from, callers, ip) => round1((four[ip ? 0 : 1] + 0.5 * callers) * from),
    more: more && ((from, callers, ip) => round1(more[ip ? 0 : 1] * from)),
    jam, // raise levels (0 = open) that may also move all-in
    snap,
  };
}

const CASH = {
  100: { open: 2.5, sb: 3, iso: 3.5, three: [3, 4.2], four: [2.2, 2.5] },
  200: { open: 2.5, sb: 3, iso: 3.5, three: [3.3, 4.8], four: [2.3, 2.7], more: [2.1, 2.3] },
  400: { open: 3, sb: 3.5, iso: 4, three: [3.5, 5], four: [2.4, 2.9], more: [2.2, 2.4] },
  800: { open: 3, sb: 3.5, iso: 4, three: [3.5, 5], four: [2.4, 2.9], more: [2.2, 2.4] },
};
const MTT = {
  20: { open: 2, sb: 2.5, iso: 2.5, three: [2.5, 3], four: [2.2, 2.2], jam: [0, 1, 2], snap: 0.4 },
  50: { open: 2.2, sb: 3, iso: 3, three: [3, 3.7], four: [2.2, 2.3], jam: [1, 2] },
  100: { open: 2.3, sb: 3.5, iso: 3.5, three: [3, 4.3], four: [2.2, 2.5] },
  200: { open: 2.3, sb: 3.5, iso: 3.5, three: [3.3, 4.8], four: [2.3, 2.7], more: [2.1, 2.3] },
};

export const FAMILIES = {
  cash: { label: 'Cash', desc: '9-handed cash, standard sizes (2.5-3bb opens), no rake.' },
  live: { label: 'Live $1/$2', desc: '9-handed live cash, 5bb opens, no rake.' },
  mtt: { label: 'MTT', desc: '9-handed tournament with a 1bb big blind ante, chip EV.' },
  bubble: { label: 'MTT bubble', desc: '9-handed, one place off the money, equal stacks, ICM payouts.' },
};

const make = (family, stack, sizing, extra = {}) => ({
  id: `${family}-${stack}`, family, stack, ante: 0, icm: null, sizing,
  label: `${FAMILIES[family].label} ${stack}bb`, ...extra,
});

export const FORMATS = Object.fromEntries([
  ...[100, 200, 400, 800].map((s) => make('cash', s, standardSizing(CASH[s]))),
  ...[100, 200, 400, 800].map((s) => make('live', s, liveSizing(s))),
  ...[20, 50, 100, 200].map((s) => make('mtt', s, standardSizing(MTT[s]), { ante: 1 })),
  ...[20, 50, 100, 200].map((s) => make('bubble', s, standardSizing(MTT[s]), { ante: 1, icm: ICM_BUBBLE })),
].map((f) => [f.id, f]));

export const formatOf = (x) => (typeof x === 'object' ? x : FORMATS[typeof x === 'number' ? `live-${x}` : x]);
