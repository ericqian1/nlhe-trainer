// Solver screen: generate a scenario (or fix the flop), see the expected
// memory and time, solve it in a Web Worker, then browse the strategy
// (action-line navigator, 13x13 grid, per-combo breakdown), play it as a
// drill, save it to your bank or download it for the shared bank.

import { $, h, fill, cardEl } from './dom.js';
import { PROFILES, PROFILE_ORDER } from './profiles.js';
import { generateScenario, playPreflop, headsUpVillain, flopRanges, POT_LABELS, TEXTURES } from './scenario.js';
import { solveInWorker, estimateInWorker, cancelSolves } from './solver-client.js';
import { loadSolution, comboStrategy } from './bank.js';
import { strategyGrid, actionLabels, actionColors, freqBar, freqLegend, rangeFreqs, KEY_OF_COMBO } from './grid.js';
import { comboCards, comboOf } from './solver.js';
import { BB } from './sizing.js';
import { saveToUserBank, playScenario, refreshDrillBank } from './drill-ui.js';
import { TENDENCIES } from './tendencies.js';

const ACCURACY = { fast: { label: 'Fast (2% pot)', target: 0.02 }, standard: { label: 'Standard (0.5% pot)', target: 0.005 }, fine: { label: 'Fine (0.2% pot)', target: 0.002 } };

const st = {
  form: { profile: 'pro', pot: 'SRP', pos: 'any', stack: 100, texture: 'any', flop: '', accuracy: 'standard' },
  scn: null,
  spot: null,
  estimate: null,
  solving: null, // { started, iterations, exploitability, ms, stats }
  result: null, // { scenario, flop }
  sol: null, // loaded export for browsing
  path: [], // export node indices from the root
  pick: null, // selected 13x13 class
  error: null,
  note: null,
};

const bbs = (d) => `${(d / BB).toFixed(1)}bb`;

// ---- setup --------------------------------------------------------------------

function select(key, options) {
  return h('select', { onchange: (e) => {
    st.form[key] = isNaN(Number(e.target.value)) ? e.target.value : Number(e.target.value);
  } }, options.map(([v, label]) => h('option', { value: v, selected: String(st.form[key]) === String(v) }, label)));
}

function renderSetup() {
  fill($('#solver-setup'),
    h('h2', null, 'Solve a spot'),
    h('p', { class: 'muted small' }, 'Deals 9-handed hands until one matches, then solves the flop through the river in your browser.'),
    h('div', { class: 'form-grid' },
      h('label', null, 'Villain', select('profile', PROFILE_ORDER.map((p) => [p, PROFILES[p].label]))),
      h('label', null, 'Pot', select('pot', [['any', 'Any'], ...Object.entries(POT_LABELS)]))),
    h('div', { class: 'form-grid' },
      h('label', null, 'You are', select('pos', [['any', 'Either'], ['ip', 'In position'], ['oop', 'Out of position']])),
      h('label', null, 'Stacks', select('stack', [[100, '100bb'], [200, '200bb']]))),
    h('div', { class: 'form-grid' },
      h('label', null, 'Board', select('texture', [['any', 'Any'], ...TEXTURES.map((t) => [t, t])])),
      h('label', null, 'Or flop', h('input', { type: 'text', placeholder: 'e.g. Ks7d2c', value: st.form.flop, oninput: (e) => (st.form.flop = e.target.value.trim()) }))),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: generate, disabled: !!st.solving }, 'Generate scenario'),
      h('label', { class: 'file-btn' }, 'Load JSON', h('input', { type: 'file', accept: '.json,application/json', onchange: loadFile }))),
    st.error ? h('p', { class: 'error' }, st.error) : null,
    st.scn ? scenarioSummary() : null);
}

function parseFlop(text) {
  if (!text) return null;
  const cards = text.replace(/[\s,]/g, '').match(/[2-9TJQKA][shdc]/gi);
  if (!cards || cards.length !== 3) throw new Error('Flop must be 3 cards like Ks7d2c');
  const norm = cards.map((c) => c[0].toUpperCase() + c[1].toLowerCase());
  if (new Set(norm).size !== 3) throw new Error('Flop cards must differ');
  return norm;
}

async function generate() {
  st.error = null;
  st.result = null;
  st.sol = null;
  st.estimate = null;
  try {
    const f = st.form;
    const scn = generateScenario({
      profile: f.profile, stackBB: f.stack, pot: f.pot === 'any' ? null : f.pot,
      heroIP: f.pos === 'any' ? null : f.pos === 'ip', texture: f.texture === 'any' ? null : f.texture,
      flop: parseFlop(f.flop), maxTries: 100000,
    });
    st.scn = scn;
    st.spot = spotOf(scn);
    render();
    st.estimate = await estimateInWorker(st.spot);
  } catch (e) {
    st.error = e.message === 'No matching scenario found' ? 'No hand matched (this villain may never play that pot type). Loosen the filters.' : e.message;
  }
  render();
}

function spotOf(scn) {
  const { s } = playPreflop(scn);
  const r = flopRanges(s, headsUpVillain(s));
  const heroP = scn.heroIP ? 1 : 0;
  return {
    board: scn.board.slice(0, 3), nextCards: [scn.board[3]], pot: scn.pot,
    stack: Math.min(scn.stacks.hero, scn.stacks.villain),
    ranges: heroP === 0 ? [r.hero, r.villain] : [r.villain, r.hero],
    heroP, profile: scn.profile, heroCards: scn.hero, villainCards: scn.villain,
  };
}

function scenarioSummary() {
  const scn = st.scn;
  const count = st.spot.ranges.map((r) => r.filter((x) => x > 0).length);
  const combos = [count[st.spot.heroP], count[1 - st.spot.heroP]];
  const est = st.estimate;
  let estLine = h('p', { class: 'muted small' }, 'Estimating tree size…');
  if (est) {
    const iters = { fast: 40, standard: 120, fine: 220 }[st.form.accuracy];
    const secs = (est.msPerIteration * iters) / 1000 + est.buildMs / 1000;
    estLine = h('p', { class: 'small' }, `Tree ${est.stats.nodes.toLocaleString()} nodes · about ${Math.round(est.stats.mb * 1.6)} MB · `,
      `${(est.msPerIteration / 1000).toFixed(2)} s per iteration · roughly ${secs < 90 ? `${Math.round(secs)} s` : `${Math.round(secs / 60)} min`} (`,
      `≈${iters} iterations). Bet sizes chosen: OOP ${sizeName(est.sizes[0])}, IP ${sizeName(est.sizes[1])}.`);
  }
  return h('div', { class: 'scn-summary' },
    h('p', null, h('strong', null, `${POT_LABELS[scn.potType]} · ${scn.stackBB}bb`), ` · you ${scn.heroPos} (${scn.heroIP ? 'IP' : 'OOP'}) `,
      scn.hero.map((c) => cardEl(c)), ` vs ${scn.villainPos} `, h('span', { class: `badge prof-${scn.profile}`, title: TENDENCIES[scn.profile] }, PROFILES[scn.profile].label)),
    h('p', null, 'Flop ', scn.board.slice(0, 3).map((c) => cardEl(c)), ` · pot $${scn.pot} · stacks $${st.spot.stack} · your range ${combos[0]} combos, villain ${combos[1]}`),
    estLine,
    h('div', { class: 'row' },
      h('label', null, 'Accuracy ', h('select', { onchange: (e) => { st.form.accuracy = e.target.value; render(); } },
        Object.entries(ACCURACY).map(([k, v]) => h('option', { value: k, selected: st.form.accuracy === k }, v.label)))),
      h('button', { class: 'primary', disabled: !!st.solving || !est, onclick: solve }, 'Solve')));
}

const sizeName = (s) => (s === 'allin' ? 'all-in' : `${Math.round(s * 100)}%`);

async function solve() {
  st.error = null;
  st.solving = { started: Date.now(), iterations: 0, exploitability: null };
  render();
  try {
    const out = await solveInWorker(st.spot, { target: ACCURACY[st.form.accuracy].target, maxIterations: 600 }, (ev) => {
      if (ev.type === 'progress') Object.assign(st.solving, ev);
      if (ev.type === 'built') st.solving.stats = ev.stats;
      renderRun();
    });
    st.result = { scenario: st.scn, flop: out };
    openResult(st.result);
  } catch (e) {
    if (e.message !== 'Cancelled') st.error = e.message;
  }
  st.solving = null;
  render();
}

function renderRun() {
  const box = $('#solver-run');
  const s = st.solving;
  if (!s && !st.result) return fill(box, h('h2', null, 'Result'), h('p', { class: 'muted' }, 'Nothing solved yet.'));
  if (s) {
    const elapsed = (Date.now() - s.started) / 1000;
    const target = ACCURACY[st.form.accuracy].target;
    // Remaining time: DCFR exploitability falls roughly like 1/t^1.5.
    let eta = '';
    if (s.exploitability && s.iterations) {
      const need = s.exploitability <= target ? s.iterations : s.iterations * (s.exploitability / target) ** (1 / 1.5);
      const left = Math.max(0, ((need - s.iterations) * s.ms) / s.iterations / 1000);
      eta = ` · about ${left < 90 ? `${Math.round(left)} s` : `${Math.round(left / 60)} min`} left`;
    }
    const pct = s.exploitability ? Math.min(100, Math.max(2, 100 * Math.log(1 / s.exploitability) / Math.log(1 / target))) : 2;
    return fill(box, h('h2', null, 'Solving…'),
      h('div', { class: 'progress' }, h('span', { style: `width:${pct.toFixed(0)}%` })),
      h('p', { class: 'small' }, `${s.iterations} iterations · ${s.exploitability ? `${(s.exploitability * 100).toFixed(2)}% pot` : 'building tree'} · ${Math.round(elapsed)} s${eta}`),
      h('button', { onclick: () => { cancelSolves(); st.solving = null; render(); } }, 'Cancel'));
  }
  const out = st.result.flop;
  return fill(box, h('h2', null, 'Result'),
    h('p', { class: 'small' }, `Exploitability ${(out.exploitability * 100).toFixed(2)}% of the pot after ${out.iterations} iterations (${Math.round(out.ms / 1000)} s). `,
      `Bet sizes: OOP ${sizeName(out.sizes[0])}, IP ${sizeName(out.sizes[1])}; raises 3x, then all-in.`),
    st.note ? h('p', { class: 'small good' }, st.note) : null,
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => playScenario(st.result) }, 'Play as drill'),
      h('button', { onclick: () => {
        st.note = saveToUserBank(st.result) ? 'Saved to your bank (this browser).' : 'Browser storage is full; download the JSON instead.';
        refreshDrillBank();
        renderRun();
      } }, 'Save to my bank'),
      h('button', { onclick: download }, 'Download JSON')));
}

function download() {
  const blob = new Blob([JSON.stringify(st.result)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${st.result.scenario.id}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function loadFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data.scenario || !data.flop) throw new Error('Not a solved scenario file');
    st.scn = data.scenario;
    st.spot = null;
    st.result = data;
    openResult(data);
  } catch (err) {
    st.error = err.message;
  }
  render();
}

export function openResult(data) {
  st.result = data;
  st.scn = data.scenario;
  st.sol = loadSolution(data.flop);
  st.path = [0];
  st.pick = null;
}

// ---- strategy browser ----------------------------------------------------------------------

// Reach of both players along the current path.
function reachAlong() {
  const sol = st.sol;
  const reach = [sol.weights[0].slice(), sol.weights[1].slice()];
  for (let k = 0; k + 1 < st.path.length; k++) {
    const n = sol.nodes[st.path[k]];
    const a = n.k.findIndex((kid) => kid === st.path[k + 1] || (kid && kid.n === st.path[k + 1]));
    const nP = sol.hands[n.p].length;
    for (let i = 0; i < nP; i++) reach[n.p][i] *= n.strat[a * nP + i];
  }
  return reach;
}

function renderBrowse() {
  const box = $('#solver-browse');
  if (!st.sol) return fill(box, h('h2', null, 'Strategy'), h('p', { class: 'muted' }, 'Solve or load a scenario to browse its strategy.'));
  const sol = st.sol;
  const scn = st.scn;
  const node = sol.nodes[st.path[st.path.length - 1]];
  const reach = reachAlong();
  const labels = actionLabels(node, sol.pot);
  const colors = actionColors(node);
  const who = node.p === sol.heroP ? 'You' : 'Villain';
  const pos = node.p === sol.heroP ? scn.heroPos : scn.villainPos;
  const board = node.s === 0 ? scn.board.slice(0, 3) : scn.board.slice(0, 4);
  const hide = node.locked;
  const freqs = rangeFreqs(sol, node, reach[node.p]);

  // Breadcrumb of the action line.
  const crumbs = [h('button', { class: 'crumb', onclick: () => { st.path = [0]; st.pick = null; renderBrowse(); } }, 'Flop')];
  for (let k = 0; k + 1 < st.path.length; k++) {
    const n = sol.nodes[st.path[k]];
    const a = n.k.findIndex((kid) => kid === st.path[k + 1] || (kid && kid.n === st.path[k + 1]));
    const lab = actionLabels(n, sol.pot)[a];
    const turn = typeof n.k[a] === 'object';
    crumbs.push(h('button', { class: 'crumb', onclick: () => { st.path = st.path.slice(0, k + 2); st.pick = null; renderBrowse(); } },
      `${n.p === sol.heroP ? 'You' : 'V'}: ${lab}${turn ? ` → turn ${scn.board[3]}` : ''}`));
  }

  const kids = node.t.map((t, a) => {
    if (hide[a] && node.p === sol.heroP && freqs[a] < 0.001) return null;
    const kid = node.k[a];
    const go = typeof kid === 'number' ? kid : kid.n;
    const end = typeof kid === 'number' ? null : kid.t === 'fold' ? 'hand ends' : kid.t === 'allin' ? 'all-in, runout' : kid.t === 'show' ? 'showdown' : kid.n === undefined ? 'river (solved live in drills)' : null;
    return h('button', { class: `act ${t === 'fold' ? 'fold' : t === 'check' || t === 'call' ? 'call' : 'raise'}`, disabled: go === undefined,
      title: end || '', onclick: () => { st.path = [...st.path, go]; st.pick = null; renderBrowse(); } },
    `${labels[a]}${hide[a] ? ' *' : ''}`, end ? h('span', { class: 'small muted' }, ` (${end})`) : null);
  });

  fill(box,
    h('h2', null, 'Strategy'),
    h('div', { class: 'crumbs' }, crumbs),
    h('p', null, h('strong', null, `${who} (${pos}) to act`), ' on ', board.map((c) => cardEl(c)), ` · pot $${sol.pot + node.c[0] + node.c[1]}`),
    freqBar(freqs, colors, labels, { hide }),
    freqLegend(freqs, colors, labels, { hide }),
    h('div', { class: 'browse-grid' },
      strategyGrid(sol, node, reach[node.p], { highlight: node.p === sol.heroP ? KEY_OF_COMBO[handIdx(scn.hero)] : null, pot: sol.pot, hide, onPick: (key) => { st.pick = key; renderBrowse(); } }),
      st.pick ? comboTable(node, reach, labels, colors) : h('p', { class: 'muted small' }, 'Click a hand for its combos.')),
    h('div', { class: 'act-row wrap' }, kids),
    hide.some(Boolean) ? h('p', { class: 'small muted' }, '* Your other bet sizes: not part of the solution, kept in the tree at a tiny frequency so their EVs and the villain\'s responses are solved.') : null,
    rangeSummary(reach));
}

const handIdx = (cards) => comboOf(cards[0], cards[1]);

function comboTable(node, reach, labels, colors) {
  const sol = st.sol;
  const p = node.p;
  const nP = sol.hands[p].length;
  const rows = [];
  for (let i = 0; i < nP; i++) {
    const k = sol.hands[p][i];
    if (KEY_OF_COMBO[k] !== st.pick || !(reach[p][i] > 0)) continue;
    const probs = comboStrategy(sol, node, k);
    const isHero = p === sol.heroP && k === handIdx(st.scn.hero);
    const eq = sol.eqh && node.s === 0 ? sol.eqh[p][i] : null;
    rows.push(h('tr', { class: isHero ? 'me' : '' },
      h('td', null, comboCards(k).map((c) => cardEl(c, 'sm'))),
      h('td', { class: 'bar-cell' }, freqBar(probs, colors, labels, { hide: node.locked })),
      h('td', { class: 'small' }, node.t.map((_, a) => (node.locked[a] || probs[a] < 0.005 ? null : `${labels[a]} ${Math.round(probs[a] * 100)}%`)).filter(Boolean).join(', ')),
      h('td', { class: 'small' }, eq === null ? '' : `${Math.round(eq * 100)}% eq`),
      h('td', { class: 'small' }, isHero && node.ev ? `EV ${node.ev.map((v, a) => (node.locked[a] ? null : `${labels[a]} ${bbs(v)}`)).filter(Boolean).join(', ')}` : '')));
  }
  return h('div', { class: 'combo-table' }, h('h3', null, st.pick), h('table', null, rows),
    h('p', { class: 'small muted' }, 'Equity is against the other range at the start of the street. EVs are shown for your hand.'));
}

function rangeSummary(reach) {
  const sol = st.sol;
  if (!sol.eqh) return null;
  const eqOf = (p) => {
    let num = 0;
    let den = 0;
    sol.weights[p].forEach((w, i) => {
      num += w * sol.eqh[p][i];
      den += w;
    });
    return den ? num / den : 0;
  };
  const comb = (p) => Math.round(reach[p].reduce((a, x) => a + (x > 0 ? 1 : 0), 0));
  const hp = sol.heroP;
  return h('p', { class: 'small muted' }, `Flop equity: your range ${Math.round(eqOf(hp) * 100)}%, villain ${Math.round(eqOf(1 - hp) * 100)}%. `,
    `Combos still in: you ${comb(hp)}, villain ${comb(1 - hp)}.`);
}

// ---- entry --------------------------------------------------------------------------------

function render() {
  renderSetup();
  renderRun();
  renderBrowse();
}

export function renderSolver() {
  render();
}
