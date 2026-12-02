// Drills screen: pick scenarios from the precomputed bank (or your own saved
// ones) by tag, play the preflop (graded against the Pro chart) and the
// postflop (graded against the solver), against the scenario's villain profile.

import { $, h, fill, cardEl } from './dom.js';
import { PROFILES } from './profiles.js';
import { createHand, advance, applyAction } from './engine.js';
import { gradeDecision } from './grade.js';
import { targetRaise, BB } from './sizing.js';
import { mulberry32, POT_LABELS, TEXTURES } from './scenario.js';
import { Drill, STREETS } from './drill.js';
import { solveInWorker } from './solver-client.js';
import { strategyGrid, actionLabels, actionColors, freqBar, freqLegend } from './grid.js';
import { TENDENCIES } from './tendencies.js';

const USER_KEY = 'nlhe-trainer:userbank:v1';
const bbs = (d) => `${(d / BB).toFixed(1)}bb`;

const st = {
  loaded: false,
  entries: [],
  filters: { pot: new Set(), pos: new Set(), stack: new Set(), profile: new Set(), texture: new Set(), source: new Set() },
  skipPreflop: false,
  cur: null, // { entry, scn, flop }
  phase: 'idle', // 'preflop' | 'postflop' | 'done'
  pre: null,
  drill: null,
  feedback: [],
  progress: null,
  error: null,
  stats: { decisions: 0, loss: 0, grades: {} },
};

// ---- bank loading --------------------------------------------------------------

export function userBank() {
  try {
    return JSON.parse(localStorage.getItem(USER_KEY)) || [];
  } catch (e) {
    return [];
  }
}

export function saveToUserBank(item) {
  const list = userBank().filter((x) => x.scenario.id !== item.scenario.id);
  list.push(item);
  try {
    localStorage.setItem(USER_KEY, JSON.stringify(list));
    return true;
  } catch (e) {
    return false; // storage full or unavailable
  }
}

function entryOf(scn, flop, source, file) {
  return {
    id: scn.id, source, file, tags: scn.tags, potType: scn.potType, heroIP: scn.heroIP, stackBB: scn.stackBB,
    profile: scn.profile, heroPos: scn.heroPos, villainPos: scn.villainPos, flop: scn.board.slice(0, 3), hero: scn.hero,
    exploitability: flop.exploitability, data: file ? null : { scenario: scn, flop },
  };
}

async function loadEntries() {
  const entries = [];
  try {
    const res = await fetch('data/bank/index.json', { cache: 'no-cache' });
    if (res.ok) for (const e of (await res.json()).scenarios) entries.push({ ...e, source: 'bank' });
  } catch (e) { /* no bank yet */ }
  for (const item of userBank()) entries.push(entryOf(item.scenario, item.flop, 'mine'));
  st.entries = entries;
  st.loaded = true;
}

export async function refreshDrillBank() {
  await loadEntries();
  if (isVisible()) render();
}

const isVisible = () => !$('#screen-drills').hidden;

// ---- filters ---------------------------------------------------------------------

const FILTER_GROUPS = [
  { key: 'pot', label: 'Pot', values: ['SRP', '3BP', '4BP', 'LIMP'], test: (e, v) => e.potType === v, name: (v) => POT_LABELS[v] },
  { key: 'pos', label: 'You are', values: ['IP', 'OOP'], test: (e, v) => (v === 'IP') === e.heroIP, name: (v) => (v === 'IP' ? 'In position' : 'Out of position') },
  { key: 'stack', label: 'Stacks', values: [100, 200], test: (e, v) => e.stackBB === v, name: (v) => `${v}bb` },
  { key: 'profile', label: 'Villain', values: ['casual', 'omc', 'pro', 'tilted'], test: (e, v) => e.profile === v, name: (v) => PROFILES[v].label },
  { key: 'texture', label: 'Board', values: TEXTURES, test: (e, v) => e.tags.includes(v), name: (v) => v },
  { key: 'source', label: 'Source', values: ['bank', 'mine'], test: (e, v) => e.source === v, name: (v) => (v === 'bank' ? 'Bank' : 'Mine') },
];

function matches() {
  return st.entries.filter((e) => FILTER_GROUPS.every((g) => {
    const set = st.filters[g.key];
    return !set.size || [...set].some((v) => g.test(e, v));
  }));
}

function renderFilters() {
  const list = matches();
  fill($('#drill-filters'),
    h('h2', null, 'Postflop drills'),
    h('p', { class: 'muted small' }, 'Heads-up spots from 9-handed hands. Pick tags (none = any), then deal.'),
    FILTER_GROUPS.map((g) => h('div', { class: 'chip-group' },
      h('div', { class: 'chip-label' }, g.label),
      h('div', { class: 'chips' }, g.values.map((v) => {
        const on = st.filters[g.key].has(v);
        return h('button', { class: `chip ${on ? 'on' : ''}`, onclick: () => {
          if (on) st.filters[g.key].delete(v);
          else st.filters[g.key].add(v);
          render();
        } }, g.name(v));
      })))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.skipPreflop, onchange: (e) => (st.skipPreflop = e.target.checked) }), 'Skip preflop'),
    h('div', { class: 'row' },
      h('button', { class: 'primary', disabled: !list.length, onclick: () => deal(list) }, `Deal (${list.length})`),
      h('a', { href: '#solver', class: 'small' }, 'Generate new →')),
    st.loaded && !st.entries.length ? h('p', { class: 'muted small' }, 'The bank is empty. Generate a scenario on the Solver tab, or build the bank with ', h('code', null, 'npm run bank'), '.') : null,
    statsLine());
}

function statsLine() {
  const s = st.stats;
  if (!s.decisions) return null;
  return h('p', { class: 'small muted' }, `${s.decisions} postflop decisions · avg EV loss ${(s.loss / s.decisions / BB).toFixed(2)}bb · `,
    Object.entries(s.grades).map(([g, n]) => `${n} ${g.toLowerCase()}`).join(', '));
}

// ---- dealing -------------------------------------------------------------------------

async function deal(list) {
  const entry = list[Math.floor(Math.random() * list.length)];
  st.error = null;
  try {
    let data = entry.data;
    if (!data) {
      const res = await fetch(`data/bank/${entry.file}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    }
    startScenario(entry, data);
  } catch (e) {
    st.error = `Could not load ${entry.id}: ${e.message}`;
    render();
  }
}

export function playScenario(data, source = 'mine') {
  location.hash = '#drills';
  startScenario(entryOf(data.scenario, data.flop, source), data);
}

function startScenario(entry, data) {
  st.cur = { entry, scn: data.scenario, flop: data.flop };
  st.feedback = [];
  st.drill = null;
  const scn = data.scenario;
  const rng = mulberry32(scn.seed);
  const s = createHand({ seatProfiles: scn.seatProfiles, button: scn.button, heroSeat: scn.heroSeat, rng, stack: scn.stackBB * BB });
  st.pre = { s, rng, k: 0, ctx: advance(s, rng) };
  st.phase = 'preflop';
  if (st.skipPreflop) {
    while (st.pre.ctx) preflopStep(null);
  }
  if (!st.pre.ctx) startPostflop();
  else render();
}

// Grade the hero's preflop choice (if any), then continue on the scenario's line.
function preflopStep(choice) {
  const { s, rng } = st.pre;
  const ctx = st.pre.ctx;
  const hero = s.players[s.heroIdx];
  const line = st.cur.scn.heroLine[st.pre.k++] || { action: 'fold' };
  if (choice) {
    const g = gradeDecision(ctx, hero.key, choice.action, choice.raiseTo);
    st.feedback.push({ kind: 'pre', ctx, choice, line, g, key: hero.key });
  }
  applyAction(s, s.heroIdx, line.action, line.raiseTo);
  st.pre.ctx = advance(s, rng);
}

function startPostflop() {
  st.phase = 'postflop';
  const rng = mulberry32((st.cur.scn.seed ^ Date.now()) >>> 0);
  st.drill = new Drill(st.cur.scn, st.cur.flop, { rng, solve: liveSolve });
  runDrill(() => st.drill.advance());
}

function liveSolve(spot) {
  st.progress = { text: 'Solving…' };
  render();
  return solveInWorker(spot, { target: 0.005, maxIterations: 300 }, (ev) => {
    if (ev.type === 'progress') st.progress = { text: `${st.drill.busy || 'Solving'} ${ev.iterations} iterations, ${(ev.exploitability * 100).toFixed(2)}% pot` };
    renderActions();
  }).finally(() => {
    st.progress = null;
  });
}

async function runDrill(fn) {
  try {
    await fn();
  } catch (e) {
    st.error = e.message;
  }
  if (st.drill && st.drill.over) st.phase = 'done';
  render();
}

function countDecision(d) {
  if (d.loss === undefined) return;
  st.stats.decisions++;
  st.stats.loss += d.loss;
  st.stats.grades[d.grade] = (st.stats.grades[d.grade] || 0) + 1;
}

async function heroPostflop(opt) {
  const d = st.drill;
  // Snapshot the range view before acting.
  const snap = { sol: d.sol, node: d.current, reach: d.reach[d.heroP].slice(), pot: d.sol.pot };
  st.feedback.push({ kind: 'post', pending: true, snap, label: opt.label });
  const fb = st.feedback[st.feedback.length - 1];
  await runDrill(async () => {
    const before = d.decisions.length;
    try {
      await d.heroAct(opt);
    } catch (e) {
      st.feedback.splice(st.feedback.indexOf(fb), 1); // the action didn't happen
      throw e;
    }
    fb.pending = false;
    fb.d = d.decisions[before];
    if (fb.d) fb.snap = fb.d.view; // a re-solve replaces the node the snapshot showed
    if (fb.d) countDecision(fb.d);
    await d.advance();
  });
}

// ---- rendering -------------------------------------------------------------------------

export function renderDrills() {
  if (!st.loaded) {
    loadEntries().then(render);
    fill($('#drill-filters'), h('p', { class: 'muted' }, 'Loading the scenario bank…'));
    return;
  }
  render();
}

function render() {
  renderFilters();
  renderTable();
  renderActions();
  renderFeedback();
}

function profileBadge(profile) {
  return h('span', { class: `badge prof-${profile}`, title: TENDENCIES[profile] }, PROFILES[profile].label);
}

function renderTable() {
  const box = $('#drill-table');
  if (!st.cur) {
    fill(box, h('p', { class: 'muted' }, 'Deal a scenario to start.'),
      st.error ? h('p', { class: 'error' }, st.error) : null);
    return;
  }
  const { scn } = st.cur;
  const d = st.drill;
  const shown = d ? d.board : [];
  const pot = d ? (d.over ? d.result.pot : d.potNow) : st.pre ? st.pre.s.pot : scn.pot;
  const showVillain = d && d.over && d.result.showdown;
  fill(box,
    h('div', { class: 'drill-head' },
      h('strong', null, `${POT_LABELS[scn.potType]} · ${scn.stackBB}bb`),
      h('span', null, `You ${scn.heroPos} (${scn.heroIP ? 'IP' : 'OOP'}) vs ${scn.villainPos} `, profileBadge(scn.profile)),
      h('span', { class: 'muted small' }, scn.tags.filter((t) => TEXTURES.includes(t)).join(' · '))),
    h('div', { class: 'drill-felt' },
      h('div', { class: 'board' }, [0, 1, 2, 3, 4].map((i) => (shown[i] ? cardEl(shown[i], 'lg') : h('span', { class: 'pcard lg slot' })))),
      h('div', { class: 'pot-line' }, `Pot $${Math.round(pot)} (${bbs(pot)})`),
      h('div', { class: 'players' },
        h('div', { class: 'pl hero' }, h('div', { class: 'muted small' }, `You · ${scn.heroPos}`), h('div', { class: 'hand' }, scn.hero.map((c) => cardEl(c, 'lg')))),
        h('div', { class: 'pl' }, h('div', { class: 'muted small' }, `Villain · ${scn.villainPos}`),
          h('div', { class: 'hand' }, showVillain ? scn.villain.map((c) => cardEl(c, 'lg')) : [h('span', { class: 'pcard lg back' }), h('span', { class: 'pcard lg back' })])))),
    h('details', { class: 'small' }, h('summary', null, 'Preflop action'),
      h('ol', { class: 'log' }, (st.pre ? st.pre.s.log : scn.preflopLog).map((e) =>
        h('li', { class: e.isHero ? 'hero' : '' }, h('span', { class: 'log-pos' }, e.pos), e.isHero ? `You ${e.text.replace(/^(\S+?)s\b/, '$1')}` : e.text)))),
    d && d.log.length ? h('ol', { class: 'log street-log' }, d.log.map((e) => h('li', { class: e.who === 'hero' ? 'hero' : '' },
      h('span', { class: 'log-pos' }, e.street), e.who === 'hero' ? 'You ' : 'Villain ', e.text))) : null,
    st.error ? h('p', { class: 'error' }, st.error) : null);
}

function renderActions() {
  const box = $('#drill-actions');
  if (!st.cur) return fill(box);
  if (st.phase === 'preflop' && st.pre.ctx) return fill(box, preflopButtons());
  const d = st.drill;
  if (!d) return fill(box);
  if (d.busy || st.progress) {
    return fill(box, h('div', { class: 'busy' }, h('span', { class: 'spinner' }), (st.progress && st.progress.text) || d.busy));
  }
  if (d.over) {
    const r = d.result;
    const net = r.net;
    const lost = st.drill.decisions.reduce((a, x) => a + (x.loss || 0), 0);
    return fill(box,
      h('p', { class: 'result-line' }, net >= 0 ? `You win $${Math.round(net)} (${bbs(net)})` : `You lose $${Math.round(-net)} (${bbs(-net)})`,
        r.showdown ? ' at showdown.' : ' — fold.'),
      h('p', { class: 'small muted' }, `EV lost vs GTO this hand: ${bbs(lost)}`),
      h('div', { class: 'row' }, h('button', { class: 'primary big', onclick: () => deal(matches()) }, 'Next scenario'),
        h('button', { onclick: () => startScenario(st.cur.entry, { scenario: st.cur.scn, flop: st.cur.flop }) }, 'Replay')));
  }
  if (!d.heroToAct()) return fill(box);
  const n = d.current;
  return fill(box,
    h('div', { class: 'spot-desc' }, `${STREETS[d.street][0].toUpperCase()}${STREETS[d.street].slice(1)} · you to act`,
      n.c[1 - n.p] > n.c[n.p] ? ` · facing $${n.c[1 - n.p] - n.base}` : ''),
    h('div', { class: 'act-row wrap' }, d.options().map((o) =>
      h('button', { class: `act ${o.kind === 'fold' ? 'fold' : o.kind === 'call' || o.kind === 'check' ? 'call' : 'raise'}`, onclick: () => heroPostflop(o) }, o.label))));
}

function preflopButtons() {
  const ctx = st.pre.ctx;
  const target = ctx.canRaise ? targetRaise(ctx).to : null;
  const callName = ctx.checkOption ? 'Check' : ctx.level === 1 ? (ctx.pos === 'SB' ? 'Complete' : 'Limp') : 'Call';
  return [
    h('div', { class: 'spot-desc' }, `Preflop · ${ctx.pos} · pot $${ctx.pot}${ctx.toCall ? ` · $${ctx.toCall} to call` : ''}`),
    h('div', { class: 'act-row' },
      ctx.checkOption ? null : h('button', { class: 'act fold', onclick: () => preStep({ action: 'fold' }) }, 'Fold'),
      h('button', { class: 'act call', onclick: () => preStep({ action: 'call' }) }, `${callName}${ctx.toCall ? ` $${ctx.toCall}` : ''}`),
      target ? h('button', { class: 'act raise', onclick: () => preStep({ action: 'raise', raiseTo: target }) }, `Raise to $${target}`) : null),
  ];
}

function preStep(choice) {
  preflopStep(choice);
  if (!st.pre.ctx) startPostflop();
  else render();
}

function renderFeedback() {
  fill($('#drill-feedback'), st.feedback.slice().reverse().map((f) => (f.kind === 'pre' ? preCard(f) : postCard(f))));
}

function preCard(f) {
  const { g, choice, line } = f;
  const names = { fold: 'Fold', call: 'Call', raise: 'Raise' };
  const diverged = line.action !== choice.action;
  return h('div', { class: `card fb ${g.correct ? 'ok' : 'bad'}` },
    h('div', { class: 'fb-head' }, h('span', { class: 'verdict' }, g.correct ? 'Correct' : 'Mistake'), h('span', { class: 'muted' }, `Preflop · ${f.ctx.pos} · ${f.key}`)),
    h('p', null, 'You: ', h('strong', null, names[choice.action]), ' · Pro: ', h('strong', null, g.proActs.map((a) => names[a]).join(' or '))),
    diverged ? h('p', { class: 'small muted' }, `The scenario continues on its line (${names[line.action]}).`) : null);
}

const GRADE_CLASS = { Best: 'ok', Good: 'ok', Inaccuracy: 'warn', Mistake: 'bad' };

function postCard(f) {
  if (f.pending || !f.d) return h('div', { class: 'card fb' }, h('p', { class: 'muted' }, `${f.label}…`));
  const d = f.d;
  const node = f.snap.node;
  const labels = actionLabels(node, f.snap.pot);
  const colors = actionColors(node);
  const hide = node.locked;
  const gto = d.probs ? node.t.map((_, a) => a).filter((a) => !node.locked[a] && d.probs[a] >= 0.01)
    .map((a) => `${labels[a]} ${Math.round(d.probs[a] * 100)}%`).join(' · ') : '—';
  const xprof = st.drill.profile;
  return h('div', { class: `card fb ${GRADE_CLASS[d.grade] || ''}` },
    h('div', { class: 'fb-head' },
      h('span', { class: 'verdict' }, d.grade || 'Played'),
      h('span', { class: 'muted' }, `${d.street} · ${d.label}`)),
    h('p', null, h('strong', null, 'GTO '), gto),
    d.ev ? h('p', null, d.loss > 0.005 ? `EV loss ${bbs(d.loss)} · best ${labels[d.best]}` : 'Highest-EV option.') : null,
    d.xev && xprof !== 'pro' ? h('p', null, h('strong', null, `vs ${PROFILES[xprof].label} `),
      `${labels[d.xbest]}`, d.xloss > 0.005 ? ` (+${bbs(d.xloss)} over yours)` : ' (yours)') : null,
    h('details', null, h('summary', null, 'Your range here'),
      freqBar(rangeOf(f.snap), colors, labels, { hide }),
      freqLegend(rangeOf(f.snap), colors, labels, { hide }),
      strategyGrid(f.snap.sol, node, f.snap.reach, { highlight: keyOf(st.cur.scn.hero), pot: f.snap.pot, hide })));
}

function rangeOf(snap) {
  const { sol, node, reach } = snap;
  const nP = sol.hands[node.p].length;
  const out = node.t.map(() => 0);
  let tot = 0;
  for (let i = 0; i < nP; i++) {
    if (!(reach[i] > 0)) continue;
    tot += reach[i];
    for (let a = 0; a < out.length; a++) out[a] += reach[i] * node.strat[a * nP + i];
  }
  return out.map((x) => (tot ? x / tot : 0));
}

function keyOf(cards) {
  const R = 'AKQJT98765432';
  let [a, b] = cards;
  if (R.indexOf(a[0]) > R.indexOf(b[0])) [a, b] = [b, a];
  if (a[0] === b[0]) return a[0] + b[0];
  return a[0] + b[0] + (a[1] === b[1] ? 's' : 'o');
}
