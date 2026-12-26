// Picking a game format (js/formats.js) and fetching its solved charts. A
// format's file is loaded the first time a screen needs it.

import { h } from './dom.js';
import { FORMATS, FAMILIES } from './formats.js';
import { loadFormat, formatLoaded, formatFile, loadExploit, exploitCharts, exploitFile } from './profiles.js';

const loading = {};

function once(file, use) {
  loading[file] ??= fetch(file, { cache: 'no-cache' })
    .then((res) => {
      if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
      return res.text();
    })
    .then(use)
    .finally(() => delete loading[file]);
  return loading[file];
}

// Resolves once the format's charts are in js/profiles.js#formatCharts.
export const ensureFormat = (id) => (formatLoaded(id) ? Promise.resolve() : once(formatFile(id), (text) => loadFormat(id, text)));

// The same for the adjustments to the given profiles (js/profiles.js#exploitCharts).
export const ensureExploits = (id, profiles) => Promise.all([...new Set(profiles)].filter((p) => p !== 'pro' && !exploitCharts(id, p))
  .map((p) => once(exploitFile(id, p), (text) => loadExploit(id, p, text))));

const depths = (family) => Object.values(FORMATS).filter((f) => f.family === family).map((f) => f.stack);

// Game and stack depth, as two rows of buttons. Changing the game keeps the
// depth when it has it, else takes the closest.
export function formatPicker(current, pick) {
  const { family, stack } = FORMATS[current];
  const button = (label, id, title) => h('button', { class: id === current ? 'active' : '', 'aria-pressed': String(id === current), title, onclick: () => id !== current && pick(id) }, label);
  const near = (fam) => depths(fam).reduce((a, b) => (Math.abs(Math.log(b / stack)) < Math.abs(Math.log(a / stack)) ? b : a));
  return h('div', { class: 'format-picker' },
    h('div', { class: 'tabs unit-toggle', role: 'group', 'aria-label': 'Game' },
      Object.entries(FAMILIES).map(([fam, f]) => button(f.label, `${fam}-${fam === family ? stack : near(fam)}`, f.desc))),
    h('div', { class: 'tabs unit-toggle', role: 'group', 'aria-label': 'Stack depth' },
      depths(family).map((d) => button(`${d}bb`, `${family}-${d}`))));
}
