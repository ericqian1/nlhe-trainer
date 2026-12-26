// Solved preflop charts, one file per game format: data/preflop/charts/<format>.json
// (js/formats.js), written by scripts/preflop.mjs. A file holds every chart spot
// (js/preflop.js#spotsFor) with each hand's mix and the EV of each action.
//
// On disk a spot's hands are base64 arrays in grid order (js/cards.js#ALL_HANDS):
//   f   Uint8, actions x 169: frequency x 255
//   e   Int16, actions x 169: EV / evStep (exact spots only)
//   r   Uint8, 169: how often the hand gets here x 255

import { ALL_HANDS } from './cards.js';

const N = ALL_HANDS.length;
export const CHART_FORMAT = 1;

const toB64 = (arr) => {
  const bytes = new Uint8Array(arr.buffer);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const fromB64 = (s, Type) => {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Type(bytes.buffer);
};

// Frequencies to 1/255ths that still add up to 1 (largest remainders).
function quantize(f) {
  const x = f.map((v) => v * 255);
  const out = x.map(Math.floor);
  let left = 255 - out.reduce((a, b) => a + b, 0);
  for (const k of [...x.keys()].sort((a, b) => x[b] - out[b] - (x[a] - out[a]))) if (left-- > 0) out[k]++;
  return out;
}

export function encodeCharts(charts, meta) {
  let top = 0;
  for (const c of Object.values(charts)) for (const h of Object.values(c.hands)) if (h.ev) top = Math.max(top, ...h.ev.map(Math.abs));
  const evStep = [0.01, 0.02, 0.05].find((s) => top / s < 32000);
  const spots = {};
  for (const [id, { exact, hands, ...info }] of Object.entries(charts)) {
    const A = info.acts.length;
    const f = new Uint8Array(A * N);
    const e = new Int16Array(A * N);
    const r = new Uint8Array(N);
    ALL_HANDS.forEach((k, h) => {
      const x = hands[k];
      if (!x) return;
      quantize(x.f).forEach((v, a) => (f[a * N + h] = v));
      if (x.ev) x.ev.forEach((v, a) => (e[a * N + h] = Math.round(v / evStep)));
      r[h] = Math.max(1, Math.round(x.reach * 255));
    });
    for (const key of ['to', 'call', 'bet']) if (typeof info[key] === 'number') info[key] = Math.round(info[key] * 100) / 100;
    spots[id] = { ...info, f: toB64(f), r: toB64(r), ...(exact ? { e: toB64(e) } : {}) };
  }
  return { format: CHART_FORMAT, ...meta, evStep, spots };
}

// The inverse: { ...meta, spots: { id: { exact, acts, to, call, bet, allin, hands } } }, with
// hands: { AKs: { f: [per action], ev: [bb per action] | null, reach } }.
export function decodeCharts(file) {
  if (file.format !== CHART_FORMAT) throw new Error(`Unknown chart format ${file.format}`);
  const spots = Object.fromEntries(Object.entries(file.spots).map(([id, s]) => [id, decodeSpot(s, file.evStep)]));
  return { ...file, spots };
}

function decodeSpot({ f: f64, e: e64, r: r64, ...info }, evStep) {
  const f = fromB64(f64, Uint8Array);
  const e = e64 ? fromB64(e64, Int16Array) : null;
  const r = fromB64(r64, Uint8Array);
  const hands = {};
  ALL_HANDS.forEach((k, h) => {
    if (!r[h]) return;
    const at = (a) => a * N + h;
    hands[k] = {
      f: info.acts.map((_, a) => f[at(a)] / 255),
      ev: e ? info.acts.map((_, a) => Math.round(e[at(a)] * evStep * 100) / 100) : null,
      reach: r[h] / 255,
    };
  });
  return { exact: !!e, ...info, hands };
}
