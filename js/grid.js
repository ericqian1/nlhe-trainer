// Strategy display helpers shared by the drill and the solver browser:
// action labels and colours, frequency bars, and the 13x13 strategy grid
// (each cell split left-to-right by action frequency, the usual solver view).

import { h } from './dom.js';
import { gridKey, handKey } from './cards.js';
import { COMBOS, idToCard } from './solver.js';

export const KEY_OF_COMBO = COMBOS.map(([a, b]) => handKey(idToCard(a), idToCard(b)));

const money = (x) => `$${Math.round(x)}`;

// Labels for a node's actions, with street-relative amounts and pot share.
export function actionLabels(node, pot) {
  const potNow = pot + node.c[0] + node.c[1];
  return node.t.map((t, a) => {
    const amt = node.to[a] - node.base;
    if (t === 'check' || t === 'fold') return t[0].toUpperCase() + t.slice(1);
    if (t === 'call') return `Call ${money(node.to[a] - node.c[node.p])}`;
    if (t === 'allin') return `All-in ${money(amt)}`;
    if (t === 'raise') return `Raise to ${money(amt)}`;
    return `Bet ${money(amt)} (${Math.round((100 * amt) / potNow)}%)`;
  });
}

// Colours: passive green, fold blue, bets/raises from light to dark red by size.
export function actionColors(node) {
  const aggr = node.t.map((t, a) => (t === 'bet' || t === 'raise' || t === 'allin' ? a : -1)).filter((a) => a >= 0);
  const shades = ['#f2a09a', '#e8685f', '#d4382d', '#a31f16', '#6e120c'];
  return node.t.map((t, a) => {
    if (t === 'check' || t === 'call') return '#5fb36b';
    if (t === 'fold') return '#6f8fbf';
    const r = aggr.indexOf(a);
    return t === 'allin' ? shades[4] : shades[Math.min(3, Math.round((r / Math.max(1, aggr.length - 1)) * 3))];
  });
}

export function freqBar(freqs, colors, labels, opts = {}) {
  const segs = freqs.map((f, a) => (f > 0.0005 && !(opts.hide && opts.hide[a])
    ? h('span', { class: 'seg', style: `width:${(f * 100).toFixed(2)}%;background:${colors[a]}`, title: `${labels[a]}: ${(f * 100).toFixed(1)}%` })
    : null));
  return h('div', { class: 'freqbar' }, segs);
}

export function freqLegend(freqs, colors, labels, opts = {}) {
  return h('div', { class: 'freq-legend' }, freqs.map((f, a) => (opts.hide && opts.hide[a] ? null
    : h('span', null, h('i', { style: `background:${colors[a]}` }), `${labels[a]} `, h('strong', null, `${(f * 100).toFixed(f < 0.1 && f > 0 ? 1 : 0)}%`)))));
}

// Per-class aggregates of a node's strategy over the acting player's reach.
export function classStrategy(sol, node, reach) {
  const nP = sol.hands[node.p].length;
  const A = node.t.length;
  const classes = new Map();
  for (let i = 0; i < nP; i++) {
    const w = reach[i];
    if (!(w > 0)) continue;
    const key = KEY_OF_COMBO[sol.hands[node.p][i]];
    let c = classes.get(key);
    if (!c) classes.set(key, (c = { weight: 0, freq: new Float64Array(A), combos: [] }));
    c.weight += w;
    c.combos.push(i);
    for (let a = 0; a < A; a++) c.freq[a] += w * node.strat[a * nP + i];
  }
  for (const c of classes.values()) for (let a = 0; a < A; a++) c.freq[a] /= c.weight;
  return classes;
}

// Range-wide frequencies for the acting player.
export function rangeFreqs(sol, node, reach) {
  const nP = sol.hands[node.p].length;
  const out = node.t.map(() => 0);
  let tot = 0;
  for (let i = 0; i < nP; i++) {
    const w = reach[i];
    if (!(w > 0)) continue;
    tot += w;
    for (let a = 0; a < out.length; a++) out[a] += w * node.strat[a * nP + i];
  }
  return out.map((x) => (tot ? x / tot : 0));
}

// 13x13 grid. Cell opacity shows how much of the class is still in range.
export function strategyGrid(sol, node, reach, { highlight, onPick, pot, hide } = {}) {
  const classes = classStrategy(sol, node, reach);
  const colors = actionColors(node);
  const labels = actionLabels(node, pot ?? sol.pot);
  let maxW = 0;
  const full = new Map(); // class -> weight at full reach (all combos weight 1 => count)
  for (const [key, c] of classes) {
    const per = c.weight / c.combos.length;
    full.set(key, per);
    maxW = Math.max(maxW, per);
  }
  const cells = [];
  for (let r = 0; r < 13; r++) {
    for (let col = 0; col < 13; col++) {
      const key = gridKey(r, col);
      const c = classes.get(key);
      if (!c) {
        cells.push(h('div', { class: 'scell empty' }, key));
        continue;
      }
      let x = 0;
      const stops = [];
      node.t.forEach((_, a) => {
        if (hide && hide[a]) return;
        const f = c.freq[a] * 100;
        if (f <= 0.05) return;
        stops.push(`${colors[a]} ${x.toFixed(1)}% ${(x + f).toFixed(1)}%`);
        x += f;
      });
      if (x < 99.9) stops.push(`#ccc ${x.toFixed(1)}% 100%`);
      const opacity = 0.35 + 0.65 * Math.min(1, full.get(key) / (maxW || 1));
      const title = `${key}: ${node.t.map((_, a) => (hide && hide[a] ? null : `${labels[a]} ${(c.freq[a] * 100).toFixed(0)}%`)).filter(Boolean).join(', ')}`;
      cells.push(h('div', {
        class: `scell ${key === highlight ? 'me' : ''}`,
        style: `background:linear-gradient(to right, ${stops.join(', ')});opacity:${opacity.toFixed(2)}`,
        title,
        onclick: onPick ? () => onPick(key, c) : null,
      }, key));
    }
  }
  return h('div', { class: 'sgrid' }, cells);
}
