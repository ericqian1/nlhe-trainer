// Raise sizes. Amounts are $ at $1/$2 (1bb = $2) everywhere in the app; the
// non-live formats (js/formats.js) use their own sizes and are shown in bb.
// Live formulas:
//   Open / iso  = 5bb + 1bb per limper
//   3-bet       = (4 + callers) x open size
//   4-bet       = (2.5 + 0.5 x callers) x 3-bet size
//   5-bet       = all-in, or 2.3 x the raise when more than 200bb deep
//   Any raise that would leave under 25% of the stack behind goes all-in instead.

import { formatOf, raiseSize, POSTFLOP_RANK, POSITIONS } from './formats.js';

export const SB = 1;
export const BB = 2;
export const STACK = 200;
// A raise leaving less than this share of the stack behind is made all-in.
export const SNAP_SHARE = 0.25;

// All-in instead of a raise that leaves under SNAP_SHARE of the stack behind.
export const snapAllIn = (to, maxTo) => (to < maxTo && maxTo - to < SNAP_SHARE * maxTo ? maxTo : to);

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const isLive = (format) => !format || formatOf(format).family === 'live';
const cents = (x) => Math.round(x * 100) / 100;
// An amount for display: "$12" in the live game, "2.5bb" in the other formats.
export const amount = (dollars, format) => (isLive(format) ? `$${cents(dollars)}` : `${Math.round((dollars / BB) * 10) / 10}bb`);

const RAISE_NAMES = ['Open', '3-bet', '4-bet', '5-bet', '6-bet', '7-bet'];

// The size a format's charts were solved with.
function formatRaise(ctx, format) {
  const ip = !!ctx.raiserPos && POSTFLOP_RANK[ctx.idx] > POSTFLOP_RANK[POSITIONS.indexOf(ctx.raiserPos)];
  const from = ctx.lastRaiseTo / BB;
  const size = raiseSize(format, { level: ctx.level - 1, i: ctx.idx, limpers: ctx.limpers, callers: ctx.callers, from, ip });
  const to = Math.min(cents(size * BB), ctx.maxTo);
  const name = ctx.level === 1 && ctx.limpers ? 'Iso' : RAISE_NAMES[ctx.level - 1] || 'Re-raise';
  let formula;
  if (to >= ctx.maxTo) formula = `${name} = all-in (${amount(ctx.maxTo, format)})`;
  else if (ctx.level === 1) formula = `${name} = ${amount(to, format)}`;
  else formula = `${name} = ${Math.round((size / from) * 10) / 10} × ${amount(ctx.lastRaiseTo, format)} ${ip ? 'in' : 'out of'} position = ${amount(to, format)}`;
  return { to: Math.max(to, ctx.minRaiseTo), formula, allIn: to >= ctx.maxTo };
}

// ctx comes from engine.getContext(). Returns the formula-correct "raise to" amount.
export function targetRaise(ctx) {
  const format = ctx.format ? formatOf(ctx.format) : null;
  if (format && (!isLive(format) || (ctx.level > 3 && format.sizing.more))) return formatRaise(ctx, format);
  let to;
  let formula;
  if (ctx.level === 1) {
    const bbs = 5 + ctx.limpers;
    to = bbs * BB;
    formula = ctx.limpers
      ? `Iso = 5bb + ${plural(ctx.limpers, 'limper')} × 1bb = ${bbs}bb = $${to}`
      : `Open = 5bb = $${to}`;
  } else if (ctx.level === 2) {
    to = (4 + ctx.callers) * ctx.lastRaiseTo;
    formula = `3-bet = (4 + ${plural(ctx.callers, 'caller')}) × $${ctx.lastRaiseTo} open = $${to}`;
  } else if (ctx.level === 3) {
    to = Math.round((2.5 + 0.5 * ctx.callers) * ctx.lastRaiseTo);
    formula = `4-bet = (2.5 + 0.5 × ${plural(ctx.callers, 'caller')}) × $${ctx.lastRaiseTo} 3-bet = $${to}`;
  } else {
    to = ctx.maxTo;
    formula = `5-bet = all-in ($${to})`;
  }
  const capped = to > ctx.maxTo;
  if (capped) {
    to = ctx.maxTo;
    formula += ` → capped at your stack: all-in $${to}`;
  } else if (snapAllIn(to, ctx.maxTo) !== to) {
    formula += ` → leaves $${ctx.maxTo - to} behind: all-in $${ctx.maxTo}`;
    to = ctx.maxTo;
  }
  return { to: Math.max(to, ctx.minRaiseTo), formula, allIn: to >= ctx.maxTo };
}
