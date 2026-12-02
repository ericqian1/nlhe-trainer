// Drills screen: pick scenarios from the precomputed bank (or your own saved
// ones) by tag, play the preflop (graded against the Pro chart) and the
// postflop (graded against the solver), against the scenario's villain profile.

import { $, h, fill, cardEl } from './dom.js';
import { PROFILES } from './profiles.js';
import { createHand, advance, applyAction } from './engine.js';
import { gradeDecision } from './grade.js';
import { targetRaise, BB } from './sizing.js';
import { mulberry32, POT_LABELS, TEXTURES } from './scenario.js';
import { COMBOS, idToCard } from './solver.js';
import { Drill, STREETS } from './drill.js';
import { solveInWorker } from './solver-client.js';
import { strategyGrid, actionLabels, actionColors, freqBar, freqLegend } from './grid.js';
import { TENDENCIES } from './tendencies.js';
import { loadSolution } from './bank.js';
import { repNodes, dealHand, gradeRep, RepScheduler } from './reps.js';
import { scenarioFacets } from './taxonomy.js';
import { leakProfile, focusWeight, actionKind, situationOf, handFacetsOn } from './leaks.js';

const USER_KEY = 'nlhe-trainer:userbank:v1';
const MODE_KEY = 'nlhe-trainer:drillmode';
const REPS_KEY = 'nlhe-trainer:reps:v1';
const HISTORY_KEY = 'nlhe-trainer:history:v1';
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

const store = (key) => ({
  get() {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch (e) {
      return null;
    }
  },
  set(v) {
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch (e) { /* storage full or unavailable */ }
  },
});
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
  mode: store(MODE_KEY).get() === 'reps' ? 'reps' : 'hand', // 'hand' (full hands) | 'reps' (range reps)
  rep: null, // { entry, scn, sol, rep, hand, result }
  repStats: { n: 0, loss: 0, grades: {} },
  focus: false, // deal weighted toward the player's leaks
  serverHistory: [], // .trainer/history.jsonl when served locally
};
// ---- trainee history (see js/leaks.js, .trainer/README.md) ----------------------------

function localHistory() {
  return store(HISTORY_KEY).get() || [];
}

function allHistory() {
  const seen = new Set();
  return [...st.serverHistory, ...localHistory()].filter((r) => r && !seen.has(r.id) && seen.add(r.id))
    .sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

let profileCache = null;
function profile() {
  return (profileCache ||= leakProfile(allHistory()));
}

function recordDecision(rec) {
  const r = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, t: new Date().toISOString(), ...rec };
  const list = localHistory();
  list.push(r);
  store(HISTORY_KEY).set(list.slice(-3000));
  profileCache = null;
  if (LOCAL) fetch('api/history', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r) }).catch(() => {});
}

function exportHistory() {
  const blob = new Blob([JSON.stringify(allHistory())], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: 'nlhe-trainer-history.json' });
  document.body.append(a);
  a.click();
  a.remove();
}

const pickByWeight = (items, weight) => {
  const ws = items.map(weight);
  let x = Math.random() * ws.reduce((a, w) => a + w, 0);
  for (let i = 0; i < items.length; i++) if ((x -= ws[i]) <= 0) return items[i];
  return items[items.length - 1];
};

let scheduler = null;
const sched = () => (scheduler ||= new RepScheduler(store(REPS_KEY)));
const solCache = new Map(); // entry id -> { data, sol, reps }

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
    rangeDrill: flop.format >= 2,
    facets: scenarioFacets(scn),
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
  if (LOCAL) {
    try {
      const res = await fetch('.trainer/history.jsonl', { cache: 'no-cache' });
      if (res.ok) st.serverHistory = (await res.text()).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    } catch (e) { /* no local history yet */ }
  }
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
  const reps = st.mode === 'reps';
  const list = reps ? matches().filter((e) => e.rangeDrill) : matches();
  fill($('#drill-filters'),
    h('h2', null, 'Postflop drills'),
    h('div', { class: 'chips mode-toggle' },
      [['hand', 'Full hands'], ['reps', 'Range reps']].map(([m, label]) => h('button', { class: `chip ${st.mode === m ? 'on' : ''}`, onclick: () => setMode(m) }, label))),
    h('p', { class: 'muted small' }, reps
      ? 'Quick flop decisions: a random hand from your range at a solved spot, graded by its own EV. Missed spots come back sooner.'
      : 'Heads-up spots from 9-handed hands. Pick tags (none = any), then deal.'),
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
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.focus, disabled: !profile().facetLeaks.length, onchange: (e) => { st.focus = e.target.checked; render(); } }),
      'Focus on my leaks', profile().facetLeaks.length ? null : h('span', { class: 'muted small' }, ' (after ~20 graded decisions)')),
    reps ? null : h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.skipPreflop, onchange: (e) => (st.skipPreflop = e.target.checked) }), 'Skip preflop'),
    h('div', { class: 'row' },
      h('button', { class: 'primary', disabled: !list.length, onclick: () => (reps ? dealRep(list) : deal(list)) }, reps ? `Deal rep (${plural(list.length, 'scenario')})` : `Deal (${list.length})`),
      h('a', { href: '#solver', class: 'small' }, 'Generate new →')),
    reps && !list.length && matches().length ? h('p', { class: 'muted small' }, `${plural(matches().length, 'matching scenario')} ${matches().length === 1 ? 'was' : 'were'} solved before range reps existed and need re-solving (`, h('code', null, 'npm run bank -- --rebuild'), '). Try other filters or Full hands.') : null,
    st.loaded && !st.entries.length ? h('p', { class: 'muted small' }, 'The bank is empty. Generate a scenario on the Solver tab, or build the bank with ', h('code', null, 'npm run bank'), '.') : null,
    reps ? repStatsLine() : statsLine(),
    leaksBlock());
}

function leaksBlock() {
  const p = profile();
  if (!p.decisions) return null;
  const top = p.facetLeaks.slice(0, 3);
  const pats = p.patterns.slice(0, 2);
  return h('details', { class: 'small leaks' },
    h('summary', null, `Your leaks (${p.decisions} decisions, avg loss ${(p.avgLossPot * 100).toFixed(1)}% pot)`),
    top.length ? h('ul', null, top.map((g) => h('li', null, `${g.dim} ${g.value}: ${(g.avgLossPot * 100).toFixed(1)}% pot lost (${g.n})`))) : h('p', { class: 'muted' }, 'Need 5+ decisions per spot type.'),
    pats.length ? h('ul', null, pats.map((x) => h('li', null, `${x.label}: ${x.hits} of ${x.n}`))) : null,
    h('button', { class: 'linkish', onclick: exportHistory }, 'Export history'));
}

function setMode(m) {
  st.mode = m;
  store(MODE_KEY).set(m);
  render();
}

function repStatsLine() {
  const s = st.repStats;
  const all = sched().stats();
  return h('div', { class: 'small muted' },
    s.n ? h('p', null, `This session: ${plural(s.n, 'rep')} · avg EV loss ${(s.loss / s.n / BB).toFixed(2)}bb · `,
      Object.entries(s.grades).map(([g, n]) => `${n} ${g.toLowerCase()}`).join(', ')) : null,
    all.reps ? h('p', null, `All time: ${plural(all.reps, 'rep')} over ${plural(all.spots, 'spot')} · ${all.mastered} mastered · ${all.due} due`) : null);
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function statsLine() {
  const s = st.stats;
  if (!s.decisions) return null;
  return h('p', { class: 'small muted' }, `${s.decisions} postflop decisions · avg EV loss ${(s.loss / s.decisions / BB).toFixed(2)}bb · `,
    Object.entries(s.grades).map(([g, n]) => `${n} ${g.toLowerCase()}`).join(', '));
}

// ---- dealing -------------------------------------------------------------------------

async function deal(list) {
  const entry = st.focus ? pickByWeight(list, (e) => focusWeight(e.facets, profile())) : list[Math.floor(Math.random() * list.length)];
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
  const s = createHand({ seatProfiles: scn.seatProfiles, button: scn.button, heroSeat: scn.heroSeat, rng, stack: scn.stackBB * BB, chartVersion: scn.chartVersion || 1 });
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
    if (fb.d) {
      countDecision(fb.d);
      if (fb.d.ev) {
        const n = fb.d.view.node;
        const facing = n.c[1 - n.p] > n.c[n.p];
        const lastVillain = d.log.filter((e) => e.street === fb.d.street).slice(-1)[0];
        recordDecision({
          mode: 'hand', scenario: st.cur.entry.id, street: fb.d.street,
          situation: situationOf(n, lastVillain && lastVillain.who !== 'hero' && /^checks/.test(lastVillain.text)),
          chosen: actionKind(n.t, fb.d.chosen, facing), best: actionKind(n.t, fb.d.best, facing),
          gto: fb.d.probs ? Math.round(fb.d.probs[fb.d.chosen] * 1000) / 1000 : null,
          loss: Math.round((fb.d.loss / BB) * 100) / 100, lossPot: Math.round((fb.d.loss / fb.d.pot) * 10000) / 10000,
          grade: fb.d.grade, hand: keyOf(st.cur.scn.hero), handCards: st.cur.scn.hero.slice(0, 2),
          facets: { ...(st.cur.entry.facets || scenarioFacets(st.cur.scn)), ...handFacetsOn(st.cur.scn.hero, fb.d.board) },
        });
      }
    }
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
  if (st.mode === 'reps') {
    renderRepTable();
    renderRepActions();
    renderRepFeedback();
    return;
  }
  renderTable();
  renderActions();
  renderFeedback();
}

// ---- range reps ---------------------------------------------------------------------------

async function loadEntry(entry) {
  if (solCache.has(entry.id)) return solCache.get(entry.id);
  let data = entry.data;
  if (!data) {
    const res = await fetch(`data/bank/${entry.file}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  }
  const sol = loadSolution(data.flop);
  const item = { data, sol, reps: repNodes(sol) };
  solCache.set(entry.id, item);
  return item;
}

// Pick the next rep: a missed hand that is due, else the most overdue (or
// unseen) spot among the filtered scenarios.
async function dealRep(list) {
  st.error = null;
  try {
    const S = sched();
    const ids = new Set(list.map((e) => e.id));
    const retry = st.lastWasReview ? null : S.dueRetry((key) => ids.has(key.split('#')[0]));
    let entry;
    let rep;
    let hand = null;
    if (retry) {
      const [id, idx] = retry.key.split('#');
      entry = list.find((e) => e.id === id);
      const item = await loadEntry(entry);
      rep = item.reps.find((r) => r.idx === Number(idx));
      if (rep) hand = { combo: retry.combo, cards: comboCards(retry.combo) };
    }
    if (!hand) {
      // Alternate reviews (scenarios with a due spot) and new scenarios, so
      // misses come back without crowding out fresh spots; random among equals.
      const shuffled = list.slice().sort(() => Math.random() - 0.5);
      const seen = Object.keys(S.state.spots);
      const known = (e) => seen.some((k) => k.startsWith(`${e.id}#`));
      const dueIn = (e) => seen.some((k) => k.startsWith(`${e.id}#`) && S.isDue(k));
      const fresh = shuffled.filter((e) => !known(e));
      const due = shuffled.filter(dueIn);
      const preferNew = st.lastWasReview || !due.length;
      entry = st.focus && profile().facetLeaks.length
        ? pickByWeight(shuffled, (e) => focusWeight(e.facets, profile()))
        : (preferNew && fresh[0]) || due[0] || fresh[0] || shuffled[0];
      st.lastWasReview = known(entry);
      const item = await loadEntry(entry);
      if (!item.reps.length) throw new Error(`${entry.id} has no flop decisions to drill`);
      const keys = S.rank(item.reps.map((r) => RepScheduler.key(entry.id, r.idx)));
      // Among equally ranked spots, weight by how often the line happens.
      const top = keys.filter((k) => S.isDue(k));
      const pool = (top.length ? top : keys.slice(0, 1)).map((k) => item.reps.find((r) => RepScheduler.key(entry.id, r.idx) === k));
      rep = pickWeighted(pool);
      hand = dealHand(item.sol, rep, Math.random, [item.data.scenario.board[3]]);
      if (!hand) throw new Error('No hand to deal at this spot');
    }
    const item = solCache.get(entry.id);
    const first = !st.rep;
    st.rep = { entry, scn: item.data.scenario, sol: item.sol, rep, hand, result: null, chosen: -1 };
    if (retry && hand) st.lastWasReview = true;
    if (first) {
      render();
      const box = $('#drill-table');
      if (box.getBoundingClientRect().top > window.innerHeight * 0.6) box.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
  } catch (e) {
    st.error = `Could not deal a rep: ${e.message}`;
  }
  render();
}

function pickWeighted(reps) {
  const tot = reps.reduce((a, r) => a + r.weight, 0);
  let x = Math.random() * tot;
  for (const r of reps) if ((x -= r.weight) <= 0) return r;
  return reps[reps.length - 1];
}

const comboCards = (k) => COMBOS[k].map(idToCard);

function repAct(a) {
  const R = st.rep;
  if (!R || R.result) return;
  R.chosen = a;
  R.result = gradeRep(R.sol, R.rep, R.hand.combo, a);
  const key = RepScheduler.key(R.entry.id, R.rep.idx);
  sched().record(key, R.hand.combo, R.result.grade, R.result.loss);
  const node = R.sol.nodes[R.rep.idx];
  const facing = node.c[1 - node.p] > node.c[node.p];
  const last = R.rep.path[R.rep.path.length - 1];
  const flop = R.scn.board.slice(0, 3);
  recordDecision({
    mode: 'rep', scenario: R.entry.id, node: R.rep.idx, street: 'flop',
    situation: situationOf(node, last && R.sol.nodes[last.node].t[last.a] === 'check'),
    chosen: actionKind(node.t, a, facing), best: actionKind(node.t, R.result.best, facing),
    gto: Math.round(R.result.probs[a] * 1000) / 1000, loss: Math.round((R.result.loss / BB) * 100) / 100,
    lossPot: Math.round((R.result.loss / R.result.pot) * 10000) / 10000, grade: R.result.grade, hand: keyOf(R.hand.cards), handCards: R.hand.cards,
    facets: { ...(R.entry.facets || scenarioFacets(R.scn)), ...handFacetsOn(R.hand.cards, flop), turn: undefined },
  });
  const s = st.repStats;
  s.n++;
  s.loss += R.result.loss;
  s.grades[R.result.grade] = (s.grades[R.result.grade] || 0) + 1;
  render();
}

function lineText(R) {
  const { sol } = R;
  return R.rep.path.map((p) => {
    const node = sol.nodes[p.node];
    const label = actionLabels(node, sol.pot)[p.a];
    const l = label.toLowerCase();
    if (p.who === 'hero') return `You ${l}`;
    return `Villain ${/^all-in/.test(l) ? `goes ${l}` : l.replace(/^(check|bet|raise|call|fold)\b/, '$1s')}`;
  });
}

function renderRepTable() {
  const box = $('#drill-table');
  const R = st.rep;
  if (!R) {
    fill(box, h('p', { class: 'muted' }, 'Deal a rep to start. Each rep is one flop decision; press 1-6 to act and Enter for the next.'),
      st.error ? h('p', { class: 'error' }, st.error) : null);
    return;
  }
  const { scn, sol } = R;
  const node = sol.nodes[R.rep.idx];
  const pot = sol.pot + node.c[0] + node.c[1];
  const line = lineText(R);
  fill(box,
    h('div', { class: 'drill-head' },
      h('strong', null, `${POT_LABELS[scn.potType]} · ${scn.stackBB}bb`),
      h('span', null, `You ${scn.heroPos} (${scn.heroIP ? 'IP' : 'OOP'}) vs ${scn.villainPos} `, profileBadge(scn.profile)),
      h('span', { class: 'muted small' }, scn.tags.filter((t) => TEXTURES.includes(t)).join(' · '))),
    h('div', { class: 'drill-felt' },
      h('div', { class: 'board' }, [0, 1, 2, 3, 4].map((i) => (i < 3 ? cardEl(scn.board[i], 'lg') : h('span', { class: 'pcard lg slot' })))),
      h('div', { class: 'pot-line' }, `Pot $${Math.round(pot)} (${bbs(pot)}) · you have $${sol.stack - node.c[node.p]} behind`),
      h('div', { class: 'players' },
        h('div', { class: 'pl hero' }, h('div', { class: 'muted small' }, `You · ${scn.heroPos}`), h('div', { class: 'hand' }, R.hand.cards.map((c) => cardEl(c, 'lg')))),
        h('div', { class: 'pl' }, h('div', { class: 'muted small' }, `Villain · ${scn.villainPos}`),
          h('div', { class: 'hand' }, [h('span', { class: 'pcard lg back' }), h('span', { class: 'pcard lg back' })])))),
    h('p', { class: 'small muted preflop-line' }, 'Preflop: ', preflopSummary(scn)),
    h('ol', { class: 'log street-log' }, line.length ? line.map((t) => h('li', null, h('span', { class: 'log-pos' }, 'flop'), t)) : h('li', null, h('span', { class: 'log-pos' }, 'flop'), 'First to act')),
    st.error ? h('p', { class: 'error' }, st.error) : null);
}

// "UTG opens to $10, CO calls, SB 3-bets to $50, UTG calls" (folds and blinds left out).
function preflopSummary(scn) {
  return scn.preflopLog.filter((e) => !/^(folds|posts)/.test(e.text))
    .map((e) => {
      const text = e.text.replace(/ \(all-in\)/, ' all-in');
      return e.isHero ? `You (${e.pos}) ${text.replace(/^(\S+?)s\b/, '$1')}` : `${e.pos} ${text}`;
    }).join(', ');
}

function renderRepActions() {
  const box = $('#drill-actions');
  const R = st.rep;
  if (!R) return fill(box);
  const node = R.sol.nodes[R.rep.idx];
  const labels = actionLabels(node, R.sol.pot);
  if (R.result) {
    return fill(box, h('div', { class: 'row' },
      h('button', { class: 'primary big', onclick: () => dealRep(st.mode === 'reps' ? matches().filter((e) => e.rangeDrill) : matches()) }, 'Next rep ', h('kbd', null, 'Enter'))));
  }
  const facing = node.c[1 - node.p] > node.c[node.p];
  return fill(box,
    h('div', { class: 'spot-desc' }, `Flop · you to act${facing ? ` · $${node.c[1 - node.p] - node.c[node.p]} to call` : ''}`),
    h('div', { class: 'act-row wrap' }, node.t.map((t, a) => h('button', {
      class: `act ${t === 'fold' ? 'fold' : t === 'call' || t === 'check' ? 'call' : 'raise'}`, onclick: () => repAct(a),
    }, labels[a], ' ', h('kbd', null, String(a + 1))))));
}

function renderRepFeedback() {
  const R = st.rep;
  if (!R || !R.result) return fill($('#drill-feedback'));
  const { sol, result: g } = R;
  const node = sol.nodes[R.rep.idx];
  const labels = actionLabels(node, sol.pot);
  const colors = actionColors(node);
  const hide = node.locked;
  const gto = node.t.map((_, a) => a).filter((a) => !node.locked[a] && g.probs[a] >= 0.01)
    .map((a) => `${labels[a]} ${Math.round(g.probs[a] * 100)}%`).join(' · ');
  const reach = R.rep.heroReach.map((x, i) => x * sol.weights[sol.heroP][i]);
  const prof = R.scn.profile;
  const evRow = (vals, best) => node.t.map((_, a) => h('td', { class: [a === best ? 'best' : a === R.chosen ? 'chosen' : '', node.locked[a] ? 'locked' : ''].join(' ').trim() }, `${(vals[a] / BB).toFixed(1)}${node.locked[a] ? '*' : ''}`));
  fill($('#drill-feedback'), h('div', { class: `card fb ${GRADE_CLASS[g.grade] || ''}` },
    h('div', { class: 'fb-head' }, h('span', { class: 'verdict' }, g.grade), h('span', { class: 'muted' }, `flop · ${labels[R.chosen]} · ${keyOf(R.hand.cards)}`)),
    h('p', null, h('strong', null, 'GTO '), gto || '—'),
    h('p', null, lossLine(g, labels, R.chosen, node.locked)),
    g.xev && prof !== 'pro' ? h('p', null, h('strong', null, `vs ${PROFILES[prof].label} `), xLine(g.xbest, g.xloss, R.chosen, labels))
      : prof !== 'pro' ? h('p', { class: 'muted' }, `vs ${PROFILES[prof].label}: no read here (they rarely play this line, or your cards block the hands that do), so GTO is the reference.`) : null,
    h('div', { class: 'table-scroll' }, h('table', { class: 'ev-table small' },
      h('tr', null, h('th', null, 'EV (bb)'), node.t.map((_, a) => h('th', null, labels[a]))),
      h('tr', null, h('td', null, 'GTO'), evRow(g.ev, g.best)),
      g.xev && prof !== 'pro' ? h('tr', null, h('td', null, `vs ${PROFILES[prof].label}`), evRow(g.xev, g.xbest)) : null)),
    node.locked.some(Boolean) ? h('p', { class: 'muted small' }, '* off-solution size: villain\'s reply isn\'t adjusted to it, so its EV runs high.') : null,
    h('details', null, h('summary', null, 'Your range here'),
      freqBar(rangeOf({ sol, node, reach }), colors, labels, { hide }),
      freqLegend(rangeOf({ sol, node, reach }), colors, labels, { hide }),
      strategyGrid(sol, node, reach, { highlight: keyOf(R.hand.cards), pot: sol.pot, hide }))));
}

document.addEventListener('keydown', (e) => {
  if (st.mode !== 'reps' || !st.rep || !isVisible()) return;
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input, select, textarea')) return;
  const node = st.rep.sol.nodes[st.rep.rep.idx];
  if (!st.rep.result) {
    const a = Number(e.key) - 1;
    if (a >= 0 && a < node.t.length) {
      e.preventDefault();
      repAct(a);
    }
  } else if (e.key === 'Enter' || e.key === ' ' || e.key === 'n') {
    e.preventDefault();
    dealRep(matches().filter((x) => x.rangeDrill));
  }
});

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
      n.c[1 - n.p] > n.c[n.p] ? ` · $${n.c[1 - n.p] - n.c[n.p]} to call` : ''),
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

const GRADE_CLASS = { Best: 'ok', Good: 'ok', Inaccuracy: 'warn', Mistake: 'bad', 'Off-solution': 'warn' };

// Verdict line under the GTO frequencies.
function lossLine(g, labels, chosen, locked) {
  if (locked[chosen]) return `Off-solution size: its EV assumes the villain doesn't adjust to it. Solution: ${labels[g.best]}${g.loss >= 0.1 ? ` (+${bbs(g.loss)})` : ''}.`;
  return g.loss >= 0.1 ? `EV loss ${bbs(g.loss)} · best ${labels[g.best]}` : 'Highest-EV option.';
}

// vs-profile line: never call the profile's best play "yours" unless it is.
function xLine(xbest, xloss, chosen, labels) {
  if (xbest === chosen) return `${labels[xbest]} (yours)`;
  return `${labels[xbest]}${xloss >= 0.1 ? ` (+${bbs(xloss)} over yours)` : ' (same EV as yours)'}`;
}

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
    d.ev ? h('p', null, lossLine(d, labels, d.chosen, node.locked)) : null,
    d.xev && xprof !== 'pro' ? h('p', null, h('strong', null, `vs ${PROFILES[xprof].label} `), xLine(d.xbest, d.xloss, d.chosen, labels)) : null,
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
