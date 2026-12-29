// Drills screen: pick scenarios from the precomputed bank (or your own saved
// ones) by tag, play the preflop (graded against the Pro chart) and the
// postflop (graded against the solver), against the scenario's villain profile.

import { $, h, fill, cardEl } from './dom.js';
import { PROFILES, adjustable, factFor } from './profiles.js';
import { advance, applyAction } from './engine.js';
import { gradeDecision, adjustment, adjustmentText, mixText, evText } from './grade.js';
import { targetRaise, BB } from './sizing.js';
import { mulberry32, dealScenario, POT_LABELS, TEXTURES } from './scenario.js';
import { FORMATS, formatOf, canJam } from './formats.js';
import { ensureFormat, ensureExploits } from './format-ui.js';
import { COMBOS, idToCard } from './solver.js';
import { Drill, STREETS, GRADES, OFF_SOLUTION } from './drill.js';
import { solveInWorker, cancelIfAlone } from './solver-client.js';
import { strategyGrid, actionLabels, actionColors, freqBar, freqLegend } from './grid.js';
import { TENDENCIES } from './tendencies.js';
import { loadSolution } from './bank.js';
import { repNodes, dealHand, gradeRep, RepScheduler, pickRepEntry, DealCycle } from './reps.js';
import { scenarioFacets } from './taxonomy.js';
import { leakProfile, focusWeight, actionKind, situationOf, handFacetsOn, spotName } from './leaks.js';
import { LOCAL, localHistory, recordDecision, historyVersion } from './history.js';

const USER_KEY = 'nlhe-trainer:userbank:v1';
const MODE_KEY = 'nlhe-trainer:drillmode';
const SKIP_PRE_KEY = 'nlhe-trainer:skippreflop';
const REPS_KEY = 'nlhe-trainer:reps:v1';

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
// "100bb", or "MTT 50bb" outside the live game.
const stakes = (scn) => (scn.format ? FORMATS[scn.format].label : `${scn.stackBB}bb`);
const bbs = (d) => `${(d / BB).toFixed(1)}bb`;

const st = {
  loaded: false,
  entries: [],
  filters: { pot: new Set(), pos: new Set(), stack: new Set(), profile: new Set(), texture: new Set(), source: new Set() },
  skipPreflop: store(SKIP_PRE_KEY).get() !== false, // bank hands all reach the flop, so their preflop is a biased sample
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

function allHistory() {
  const seen = new Set();
  return [...st.serverHistory, ...localHistory()].filter((r) => r && !seen.has(r.id) && seen.add(r.id))
    .sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

let profileCache = null;
let profileVersion = -1;
function profile() {
  if (!profileCache || profileVersion !== historyVersion()) profileCache = leakProfile(allHistory());
  profileVersion = historyVersion();
  return profileCache;
}

function exportHistory() {
  const blob = new Blob([JSON.stringify(allHistory())], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: 'nlhe-trainer-history.json' });
  document.body.append(a);
  a.click();
  a.remove();
}

let scheduler = null;
const sched = () => (scheduler ||= new RepScheduler(store(REPS_KEY)));
const solCache = new Map(); // entry id -> { data, sol, reps }
const cycle = new DealCycle(); // full-hand dealing order
const focusW = () => (st.focus && profile().facetLeaks.length ? (e) => focusWeight(e.facets, profile()) : null);
const repList = () => matches().filter((e) => e.rangeDrill);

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
  profileCache = null;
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
  { key: 'stack', label: 'Stacks', values: [20, 50, 100, 200, 400, 800], test: (e, v) => e.stackBB === v, name: (v) => `${v}bb` },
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
        const none = st.loaded && !st.entries.some((e) => g.test(e, v)); // e.g. no limped pots solved yet
        return h('button', { class: `chip ${on ? 'on' : ''}`, disabled: none && !on, title: none ? 'None in the bank yet' : null, onclick: () => {
          if (on) st.filters[g.key].delete(v);
          else st.filters[g.key].add(v);
          render();
        } }, g.name(v));
      })))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.focus, disabled: !profile().facetLeaks.length, onchange: (e) => { st.focus = e.target.checked; render(); } }),
      'Focus on my leaks', profile().facetLeaks.length ? null : h('span', { class: 'muted small' }, ' (none clear yet)')),
    reps ? null : h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.skipPreflop, onchange: (e) => { st.skipPreflop = e.target.checked; store(SKIP_PRE_KEY).set(st.skipPreflop); render(); } }), 'Skip preflop'),
    reps || st.skipPreflop ? null : h('p', { class: 'muted small' }, 'The hand goes to the flop whatever you choose, even where the chart folds. Only the Pre-Flop tab counts toward your preflop leaks.'),
    h('div', { class: 'row' },
      h('button', { class: 'primary', disabled: !list.length, onclick: () => (reps ? dealRep(repList()) : deal(matches())) }, reps ? `Deal rep (${plural(list.length, 'scenario')})` : `Deal (${list.length})`),
      h('a', { href: '#solver', class: 'small' }, 'Generate new →')),
    st.loaded && st.entries.length && !matches().length ? h('p', { class: 'muted small' }, 'No scenarios match these filters.') : null,
    reps && !list.length && matches().length ? h('p', { class: 'muted small' }, `${plural(matches().length, 'matching scenario')} ${matches().length === 1 ? 'was' : 'were'} solved before range reps existed and need re-solving (`, h('code', null, 'npm run bank -- --rebuild'), '). Try other filters or Full hands.') : null,
    st.loaded && !st.entries.length ? h('p', { class: 'muted small' }, 'The bank is empty. Generate a scenario on the Solver tab, or build the bank with ', h('code', null, 'npm run bank'), '.') : null,
    reps ? repStatsLine() : statsLine(),
    leaksBlock());
}

function leaksBlock() {
  const p = profile();
  const pre = p.preflop;
  if (!p.decisions && !p.offSolution && !pre.decisions) return null;
  const top = p.facetLeaks.slice(0, 3);
  const pats = p.patterns.slice(0, 2);
  const share = (x) => `${(x * 100).toFixed(1)}%`;
  return h('details', { class: 'small leaks' },
    h('summary', null, `Your leaks (${plural(p.decisions + p.offSolution + pre.decisions, 'decision')})`),
    p.decisions || p.offSolution ? h('p', null, p.decisions ? `Postflop: avg loss ${share(p.avgLossPot)} pot over ${p.decisions}.` : 'Postflop:',
      p.offSolution ? h('span', { class: 'muted' }, ` ${p.offSolution} off-solution, not counted.`) : null) : null,
    top.length ? h('ul', null, top.map((g) => h('li', null, `${g.dim} ${g.value}: ${share(g.avgLossPot)} pot lost (${g.n})`)))
      : p.decisions ? h('p', { class: 'muted' }, 'No spot type stands out: differences are within luck.') : null,
    pats.length ? h('ul', null, pats.map((x) => h('li', null, `${x.label}: ${x.hits} of ${x.n}`))) : null,
    pre.decisions ? h('p', null, `Preflop: ${share(pre.mistakeRate)} mistakes over ${pre.decisions}.`) : null,
    pre.leaks.length || pre.patterns.length ? h('ul', null,
      pre.leaks.slice(0, 2).map((g) => h('li', null, `${spotName(g.spot)}: ${share(g.mistakeRate)} mistakes (${g.n})`)),
      pre.patterns.slice(0, 2).map((x) => h('li', null, `${x.label}: ${x.hits} of ${x.n}`))) : null,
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
    s.n ? h('p', null, `This session: ${plural(s.n, 'rep')} · ${avgLoss(s, s.n)} · `,
      Object.entries(s.grades).map(([g, n]) => `${n} ${g.toLowerCase()}`).join(', ')) : null,
    all.reps ? h('p', null, `All time: ${plural(all.reps, 'rep')} over ${plural(all.spots, 'spot')} · ${all.mastered} mastered · ${all.due} due`) : null);
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// Average EV loss of a session's graded decisions; off-solution sizes have none.
function avgLoss(s, n) {
  const graded = n - (s.grades[OFF_SOLUTION] || 0);
  return graded ? `avg EV loss ${(s.loss / graded / BB).toFixed(2)}bb` : 'none graded';
}

function statsLine() {
  const s = st.stats;
  if (!s.decisions) return null;
  return h('p', { class: 'small muted' }, `${s.decisions} postflop decisions · ${avgLoss(s, s.decisions)} · `,
    Object.entries(s.grades).map(([g, n]) => `${n} ${g.toLowerCase()}`).join(', '));
}

// ---- dealing -------------------------------------------------------------------------

async function deal(list) {
  if (st.dealing) return;
  st.error = null;
  if (!list.length) {
    st.error = 'No scenarios match these filters.';
    return render();
  }
  const w = focusW();
  const byId = new Map(list.map((e) => [e.id, e]));
  const entry = byId.get(cycle.next(list.map((e) => e.id), w && ((id) => w(byId.get(id)))));
  st.dealing = true;
  const first = !st.cur;
  try {
    let data = entry.data;
    if (!data) {
      const res = await fetch(`data/bank/${entry.file}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    }
    st.scrollPending = first;
    await startScenario(entry, data);
  } catch (e) {
    st.error = `Could not load ${entry.id}: ${e.message}`;
    render();
  } finally {
    st.dealing = false;
  }
}

// On a phone the table starts below the filters: bring it into view.
// Instant, not smooth: the render that follows a deal would cut a smooth scroll short.
function scrollToTable() {
  const box = $('#drill-table');
  if (box.getBoundingClientRect().top > window.innerHeight * 0.3) box.scrollIntoView({ block: 'start' });
}

export function playScenario(data, source = 'mine') {
  location.hash = '#drills';
  startScenario(entryOf(data.scenario, data.flop, source), data);
}

async function startScenario(entry, data) {
  if (st.drill && st.drill.busy) cancelIfAlone(); // the hand left behind is still solving
  st.progress = null;
  const starting = (st.starting = {});
  const format = data.scenario.format || `live-${data.scenario.stackBB}`;
  await ensureFormat(format); // its preflop is graded with these charts
  if (adjustable(format)) await ensureExploits(format, [data.scenario.profile]).catch(() => {}); // the vs-profile line is an extra
  if (st.starting !== starting) return; // another hand was dealt meanwhile
  st.cur = { entry, scn: data.scenario, flop: data.flop };
  st.feedback = [];
  st.drill = null;
  const scn = data.scenario;
  const { s, rng } = dealScenario(scn);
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
    st.feedback.push({ kind: 'pre', ctx, choice, line, g, x: adjustment(ctx, hero.key, g), key: hero.key });
  }
  applyAction(s, s.heroIdx, line.action, line.raiseTo);
  st.pre.ctx = advance(s, rng);
}

function startPostflop() {
  st.phase = 'postflop';
  const rng = mulberry32((st.cur.scn.seed ^ Date.now()) >>> 0);
  const drill = new Drill(st.cur.scn, st.cur.flop, { rng, solve: (spot) => liveSolve(spot, drill) });
  st.drill = drill;
  runDrill(() => drill.advance());
}

// `drill` may no longer be the hand on the table when its solve reports back.
function liveSolve(spot, drill) {
  if (st.drill === drill) {
    st.progress = { text: drill.busy || 'Solving…' };
    render();
  }
  // A turn with ~1,000 hands on each side (limped pots) takes most of a minute.
  const slow = spot.board.length === 4 && spot.ranges.every((r) => r.filter((x) => x > 0).length > 500) ? 'Wide ranges, up to a minute or so. ' : '';
  return solveInWorker(spot, { target: 0.005, maxIterations: 300 }, (ev) => {
    if (st.drill !== drill) return;
    if (ev.type === 'progress') st.progress = { text: `${drill.busy || 'Solving'} ${slow}${ev.iterations} iterations, ${(ev.exploitability * 100).toFixed(2)}% pot` };
    renderActions();
  }).finally(() => {
    if (st.drill === drill) st.progress = null;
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
  if (d.grade !== OFF_SOLUTION) st.stats.loss += d.loss;
  st.stats.grades[d.grade] = (st.stats.grades[d.grade] || 0) + 1;
}

async function heroPostflop(opt) {
  const d = st.drill;
  const cur = st.cur;
  if (d.acting) return; // a second click while the first action is applied
  d.acting = true;
  // Snapshot the range view before acting.
  const snap = { sol: d.sol, node: d.current, reach: d.reach[d.heroP].slice(), pot: d.sol.pot };
  st.feedback.push({ kind: 'post', pending: true, snap, label: opt.label });
  const fb = st.feedback[st.feedback.length - 1];
  await runDrill(async () => {
    const before = d.decisions.length;
    try {
      await d.heroAct(opt);
    } catch (e) {
      d.acting = false;
      if (st.drill !== d) return;
      st.feedback.splice(st.feedback.indexOf(fb), 1); // the action didn't happen
      throw e;
    }
    d.acting = false;
    if (st.drill !== d) return; // a new scenario was dealt meanwhile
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
          mode: 'hand', scenario: cur.entry.id, street: fb.d.street,
          situation: situationOf(n, lastVillain && lastVillain.who !== 'hero' && /^checks/.test(lastVillain.text)),
          chosen: actionKind(n.t, fb.d.chosen, facing), best: actionKind(n.t, fb.d.best, facing),
          gto: fb.d.probs ? Math.round(fb.d.probs[fb.d.chosen] * 1000) / 1000 : null,
          loss: Math.round((fb.d.loss / BB) * 100) / 100, lossPot: Math.round((fb.d.loss / fb.d.pot) * 10000) / 10000,
          grade: fb.d.grade, hand: keyOf(cur.scn.hero), handCards: cur.scn.hero.slice(0, 2),
          facets: { ...(cur.entry.facets || scenarioFacets(cur.scn)), ...handFacetsOn(cur.scn.hero, fb.d.board) },
        });
      }
      if (fb.d.grade === 'Mistake') cycle.again(cur.entry.id);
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
  // After the first deal's table is drawn (scrolling earlier stops short: the page is still short).
  if (st.scrollPending && (st.drill || (st.pre && st.pre.ctx))) {
    st.scrollPending = false;
    scrollToTable();
  }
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
  sched().prune(entry.id, item.reps.map((r) => r.idx));
  return item;
}

// Pick the next rep: a missed hand that is due (never two reviews in a row),
// else a scenario from pickRepEntry and its most overdue (or unseen) spot.
async function dealRep(list) {
  if (st.dealing) return;
  st.error = null;
  if (!list.length) {
    st.error = matches().length ? 'None of the matching scenarios have range reps yet.' : 'No scenarios match these filters.';
    return render();
  }
  st.dealing = true;
  try {
    const S = sched();
    const ids = new Set(list.map((e) => e.id));
    const lastId = st.rep && list.length > 1 ? st.rep.entry.id : null;
    const retry = st.lastWasReview ? null : S.dueRetry((key) => {
      const id = key.slice(0, key.lastIndexOf('#'));
      return ids.has(id) && id !== lastId;
    });
    let entry;
    let rep;
    let hand = null;
    if (retry) {
      const idx = Number(retry.key.slice(retry.key.lastIndexOf('#') + 1));
      entry = list.find((e) => retry.key === RepScheduler.key(e.id, idx));
      const item = await loadEntry(entry);
      rep = item.reps.find((r) => r.idx === idx);
      const evh = rep && item.sol.nodes[idx].evh;
      const i = rep ? item.sol.hands[item.sol.heroP].indexOf(retry.combo) : -1;
      if (i >= 0 && Number.isFinite(evh[i])) hand = { combo: retry.combo, cards: comboCards(retry.combo) };
      else S.dropRetry(retry.key, retry.combo); // the bank changed under it
    }
    if (!hand) {
      const pick = pickRepEntry(list, S, { lastWasReview: st.lastWasReview, lastId: st.rep && st.rep.entry.id, weight: focusW() });
      entry = pick.entry;
      st.lastWasReview = pick.review;
      const item = await loadEntry(entry);
      if (!item.reps.length) throw new Error(`${entry.id} has no flop decisions to drill`);
      const keys = S.rank(item.reps.map((r) => RepScheduler.key(entry.id, r.idx)));
      // Among equally ranked spots, weight by how often the line happens.
      const top = keys.filter((k) => S.isDue(k));
      const pool = (top.length ? top : keys.slice(0, 1)).map((k) => item.reps.find((r) => RepScheduler.key(entry.id, r.idx) === k));
      rep = pickWeighted(pool);
      hand = dealHand(item.sol, rep, Math.random, [item.data.scenario.board[3]]);
      if (!hand) throw new Error('No hand to deal at this spot');
    } else st.lastWasReview = true;
    const item = solCache.get(entry.id);
    const first = !st.rep;
    st.rep = { entry, scn: item.data.scenario, sol: item.sol, rep, hand, result: null, chosen: -1 };
    if (first) {
      render();
      scrollToTable();
      return;
    }
  } catch (e) {
    st.error = `Could not deal a rep: ${e.message}`;
  } finally {
    st.dealing = false;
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
  if (R.result.grade !== OFF_SOLUTION) s.loss += R.result.loss;
  s.grades[R.result.grade] = (s.grades[R.result.grade] || 0) + 1;
  render();
}

function lineText(R) {
  const { sol } = R;
  return R.rep.path.map((p) => {
    const node = sol.nodes[p.node];
    const label = actionLabels(node, sol.pot)[p.a];
    const l = label.toLowerCase();
    if (/^all-in/.test(l)) return `${p.who === 'hero' ? 'you go' : 'villain goes'} all-in for${l.slice(6)}`;
    if (p.who === 'hero') return `you ${l}`;
    return `villain ${l.replace(/^(check|bet|raise|call|fold)\b/, '$1s')}`;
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
  const last = {};
  for (const p of R.rep.path) last[p.who] = verb(actionLabels(sol.nodes[p.node], sol.pot)[p.a]);
  fill(box,
    h('div', { class: 'drill-head' },
      h('strong', null, `${POT_LABELS[scn.potType]} · ${stakes(scn)}`),
      h('span', null, `You ${scn.heroPos} (${scn.heroIP ? 'IP' : 'OOP'}) vs ${scn.villainPos} `, profileBadge(scn.profile)),
      h('span', { class: 'muted small' }, scn.tags.filter((t) => TEXTURES.includes(t)).join(' · '))),
    headsUpTable(scn, {
      heroCards: R.hand.cards, villainCards: null, board: scn.board.slice(0, 3), pot, node, heroP: sol.heroP,
      stacks: scn.stacks, last, acting: !R.result,
    }),
    actionLine([['Preflop', preflopSummary(scn.preflopLog)], ['Flop', line.length ? line.join(', ') : 'you act first']]),
    st.error ? h('p', { class: 'error' }, st.error) : null);
}

// ---- table view: an online-style oval table, amounts in bb ---------------------------------

const bbn = (d) => `${Math.round((d / BB) * 10) / 10} bb`;
// Dollar amounts in UI text, shown in bb like the table: "Bet $24 (30%)" -> "Bet 12 bb (30%)".
const inBB = (t) => t.replace(/\$(\d+(?:\.\d+)?)/g, (_, x) => bbn(Number(x)));
const verb = (text) => {
  if (/all-in/i.test(text)) return 'All-in';
  const w = text.split(' ')[0].replace(/s$/, '');
  return w[0].toUpperCase() + w.slice(1);
};

function feltXY(k, rx, ry) {
  const a = ((90 + k * 40) * Math.PI) / 180;
  return [50 + rx * Math.cos(a), 50 + ry * Math.sin(a)];
}

// seats: [{ seat (or k: place around the table, 0 = bottom, 4.5 = top), pos, hero, profile, cards (null: face down), stack, bet, last, acting, allIn }]
function tableView({ heroSeat, seats, board, pot }) {
  const nodes = [h('div', { class: 'felt-center' },
    h('div', { class: 'board' }, [0, 1, 2, 3, 4].map((i) => (board[i] ? cardEl(board[i]) : h('span', { class: 'pcard slot' })))),
    h('div', { class: 'pot' }, `Total pot ${bbn(pot)}`))];
  for (const p of seats) {
    const k = p.k ?? (p.seat - heroSeat + 9) % 9;
    const [x, y] = feltXY(k, 43, 40);
    const [bx, by] = feltXY(k, 27, 23);
    nodes.push(h('div', { class: `seat ${p.hero ? 'hero' : `prof-${p.profile}`} ${p.acting ? 'acting' : ''}`, style: `left:${x}%;top:${y}%` },
      h('div', { class: 'seat-top' }, h('span', { class: 'seat-pos' }, p.pos), p.pos === 'BTN' ? h('span', { class: 'dealer', title: 'Button' }, 'D') : null,
        p.hero ? h('span', { class: 'seat-name' }, 'You') : p.profile ? profileBadge(p.profile) : null),
      h('div', { class: 'seat-cards' }, p.cards ? p.cards.map((c) => cardEl(c)) : [h('span', { class: 'pcard back sm' }), h('span', { class: 'pcard back sm' })]),
      h('div', { class: 'seat-stack' }, p.allIn ? 'All-in' : bbn(p.stack)),
      p.last ? h('div', { class: 'seat-act' }, p.last) : null));
    if (p.bet > 0) nodes.push(h('div', { class: 'bet', style: `left:${bx}%;top:${by}%` }, bbn(p.bet)));
  }
  return h('div', { class: 'felt drill-oval' }, nodes);
}

// Preflop: everyone still in the hand, with this street's bets.
function preflopTable(scn, s, acting) {
  const last = {};
  for (const e of s.log) if (e.type !== 'post') last[e.idx] = verb(e.text);
  const hero = s.players[s.heroIdx];
  return tableView({
    heroSeat: hero.seat, board: [], pot: s.pot,
    seats: s.players.filter((p) => p.isHero || !p.folded).map((p) => ({
      seat: p.seat, pos: p.pos, hero: p.isHero, profile: p.profile, cards: p.isHero ? p.cards : null,
      stack: p.stack, bet: p.committed, last: last[p.idx], acting: acting && p.isHero, allIn: p.allIn,
    })),
  });
}

// Heads-up postflop, hero at the bottom and the villain across. node: the current solver node (null once the hand is over);
// stacks: dollars behind at the street start of the solve; last: { hero, villain } action words.
function headsUpTable(scn, { heroCards, villainCards, board, pot, node, heroP, stacks, last, acting }) {
  const bet = (p) => (node ? node.c[p] - node.base : 0);
  const behind = (who, p) => stacks[who] - (node ? node.c[p] : 0);
  return tableView({
    heroSeat: scn.heroSeat, board, pot,
    seats: [
      { k: 0, pos: scn.heroPos, hero: true, cards: heroCards, stack: behind('hero', heroP), bet: bet(heroP), last: last.hero, acting },
      { k: 4.5, pos: scn.villainPos, profile: scn.profile, cards: villainCards, stack: behind('villain', 1 - heroP), bet: bet(1 - heroP), last: last.villain },
    ].map((p) => ({ ...p, allIn: p.stack <= 0 })),
  });
}

// One line of the action so far: "Preflop: UTG+1 opens to $10, you call · Flop: villain checks".
function actionLine(parts) {
  return h('p', { class: 'small muted action-line' }, parts.filter((x) => x && x[1]).map(([street, text], i) =>
    [i ? ' · ' : '', h('strong', null, `${street}: `), inBB(text)]));
}

function postflopTable(scn, d, showVillain) {
  const start = scn.stackBB * BB;
  const node = d.over ? null : d.current;
  const street = STREETS[d.street];
  const last = {};
  for (const e of d.log) if (e.street === street) last[e.who] = verb(e.text);
  return headsUpTable(scn, {
    heroCards: scn.hero, villainCards: showVillain ? scn.villain : null, board: d.board,
    pot: d.over ? d.result.pot : d.potNow, node, heroP: d.heroP,
    stacks: { hero: start - d.invested.hero, villain: start - d.invested.villain },
    last: d.over ? {} : last, acting: d.heroToAct(),
  });
}

// "UTG opens to $10, CO calls, SB 3-bets to $50, UTG calls" (folds and blinds left out).
function preflopSummary(log) {
  return log.filter((e) => !/^(folds|posts)/.test(e.text))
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
  const labels = actionLabels(node, R.sol.pot).map(inBB);
  if (R.result) {
    return fill(box, h('div', { class: 'row' },
      h('button', { class: 'primary big', onclick: () => dealRep(repList()) }, 'Next rep ', h('kbd', null, 'Enter'))));
  }
  const facing = node.c[1 - node.p] > node.c[node.p];
  return fill(box,
    h('div', { class: 'spot-desc' }, `Flop · you to act${facing ? ` · ${bbn(node.c[1 - node.p] - node.c[node.p])} to call` : ''}`),
    h('div', { class: 'act-row wrap' }, node.t.map((t, a) => h('button', {
      class: `act ${t === 'fold' ? 'fold' : t === 'call' || t === 'check' ? 'call' : 'raise'}`, onclick: () => repAct(a),
    }, labels[a], ' ', h('kbd', null, String(a + 1))))));
}

function renderRepFeedback() {
  const R = st.rep;
  if (!R || !R.result) return fill($('#drill-feedback'));
  const { sol, result: g } = R;
  const node = sol.nodes[R.rep.idx];
  const labels = actionLabels(node, sol.pot).map(inBB);
  const colors = actionColors(node);
  const hide = node.locked;
  const gto = node.t.map((_, a) => a).filter((a) => !node.locked[a] && g.probs[a] >= 0.01)
    .map((a) => `${labels[a]} ${Math.round(g.probs[a] * 100)}%`).join(' · ');
  const reach = R.rep.heroReach.map((x, i) => x * sol.weights[sol.heroP][i]);
  const prof = R.scn.profile;
  const evRow = (vals, best) => node.t.map((_, a) => h('td', { class: [a === best ? 'best' : a === R.chosen ? 'chosen' : '', node.locked[a] ? 'locked' : ''].join(' ').trim() }, `${(vals[a] / BB).toFixed(1)}${node.locked[a] ? '*' : ''}`));
  fill($('#drill-feedback'), h('div', { class: `card fb ${GRADE_CLASS[g.grade] || ''}` },
    h('div', { class: 'fb-head' }, h('span', { class: 'verdict' }, g.grade), h('span', { class: 'muted' }, `flop · ${labels[R.chosen]} · ${keyOf(R.hand.cards)}`)),
    h('p', null, h('strong', null, 'GTO '), gto || '—', rareNote(g)),
    h('p', null, lossLine(g, labels, R.chosen, node.locked)),
    g.xev && prof !== 'pro' ? h('p', null, h('strong', null, `vs ${PROFILES[prof].label} `), xLine(g, R.chosen, labels, node.locked))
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

let keyAt = 0;
document.addEventListener('keydown', (e) => {
  if (!isVisible() || e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input, select, textarea')) return;
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('button, a, summary')) return; // the focused control's own action
  if (e.repeat || performance.now() - keyAt < 250) return; // a double press would act on the next decision unseen
  if (st.mode === 'hand') return handKey(e);
  if (!st.rep) return;
  const node = st.rep.sol.nodes[st.rep.rep.idx];
  if (!st.rep.result) {
    const a = Number(e.key) - 1;
    if (a >= 0 && a < node.t.length) {
      e.preventDefault();
      keyAt = performance.now();
      repAct(a);
    }
  } else if (e.key === 'Enter' || e.key === ' ' || e.key === 'n') {
    e.preventDefault();
    keyAt = performance.now();
    dealRep(repList());
  }
});

// Full hands: F/C/R (A all-in) preflop, 1-6 postflop, Enter for the next scenario.
function handKey(e) {
  if (!st.cur) return;
  const k = e.key.toLowerCase();
  const press = (fn) => {
    e.preventDefault();
    keyAt = performance.now();
    fn();
  };
  if (st.phase === 'preflop' && st.pre.ctx) {
    const ctx = st.pre.ctx;
    if (k === 'f' && !ctx.checkOption) press(() => preStep({ action: 'fold' }));
    else if (k === 'c' || k === 'k') press(() => preStep({ action: 'call' }));
    else if (k === 'a' && ctx.canRaise && canJam(formatOf(ctx.format), ctx.level - 1)) press(() => preStep({ action: 'raise', raiseTo: ctx.maxTo }));
    else if (k === 'r' && ctx.canRaise) press(() => preStep({ action: 'raise', raiseTo: targetRaise(ctx).to }));
    return;
  }
  const d = st.drill;
  if (!d) return;
  if (d.over) {
    if (k === 'enter' || k === 'n' || k === ' ') press(() => deal(matches()));
  } else if (d.heroToAct() && !st.progress) {
    const o = d.options()[Number(k) - 1];
    if (o) press(() => heroPostflop(o));
  }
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
  const showVillain = d && d.over && d.result.showdown;
  // Before the flop the pot type, the villain's seat and the board texture
  // would give away the preflop answer: show only what the table shows.
  const pre = !d;
  fill(box,
    h('div', { class: 'drill-head' },
      h('strong', null, pre ? `Preflop · ${stakes(scn)}` : `${POT_LABELS[scn.potType]} · ${stakes(scn)}`),
      h('span', null, pre ? `You ${scn.heroPos}` : [`You ${scn.heroPos} (${scn.heroIP ? 'IP' : 'OOP'}) vs ${scn.villainPos} `, profileBadge(scn.profile)]),
      pre ? null : h('span', { class: 'muted small' }, scn.tags.filter((t) => TEXTURES.includes(t)).join(' · '))),
    pre ? preflopTable(scn, st.pre.s, !!st.pre.ctx) : postflopTable(scn, d, showVillain),
    actionLine([['Preflop', preflopSummary(st.pre ? st.pre.s.log : scn.preflopLog)],
      ...(d ? STREETS.map((street) => [street[0].toUpperCase() + street.slice(1), d.log.filter((e) => e.street === street).map((e) => `${e.who === 'hero' ? 'you' : 'villain'} ${e.text}`).join(', ')]) : [])]),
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
    const lost = st.drill.decisions.reduce((a, x) => a + (x.grade === OFF_SOLUTION ? 0 : x.loss || 0), 0);
    return fill(box,
      h('p', { class: 'result-line' }, resultText(r)),
      h('p', { class: 'small muted' }, `EV lost vs GTO this hand: ${bbs(lost)}`),
      h('div', { class: 'row' }, h('button', { class: 'primary big', onclick: () => deal(matches()) }, 'Next scenario ', h('kbd', null, 'Enter')),
        h('button', { onclick: () => startScenario(st.cur.entry, { scenario: st.cur.scn, flop: st.cur.flop }) }, 'Replay')));
  }
  if (!d.heroToAct()) return fill(box);
  const n = d.current;
  return fill(box,
    h('div', { class: 'spot-desc' }, `${STREETS[d.street][0].toUpperCase()}${STREETS[d.street].slice(1)} · you to act`,
      n.c[1 - n.p] > n.c[n.p] ? ` · ${bbn(n.c[1 - n.p] - n.c[n.p])} to call` : ''),
    h('div', { class: 'act-row wrap' }, d.options().map((o, i) =>
      h('button', { class: `act ${o.kind === 'fold' ? 'fold' : o.kind === 'call' || o.kind === 'check' ? 'call' : 'raise'}`, onclick: () => heroPostflop(o) }, inBB(o.label), ' ', h('kbd', null, String(i + 1))))));
}

function resultText(r) {
  const amt = (x) => {
    const a = Math.abs(x);
    return `${bbn(a)} ($${a < 10 ? a.toFixed(2).replace(/\.00$/, '') : Math.round(a)})`;
  };
  const how = r.showdown ? (r.heroWins === 0.5 ? 'Split pot at showdown' : 'At showdown') : r.heroWins ? 'Villain folds' : 'You fold';
  return `${how}: you ${r.net >= 0 ? 'win' : 'lose'} ${amt(r.net)}.`;
}

function preflopButtons() {
  const ctx = st.pre.ctx;
  const target = ctx.canRaise ? targetRaise(ctx).to : null;
  const callName = ctx.checkOption ? 'Check' : ctx.level === 1 ? (ctx.pos === 'SB' ? 'Complete' : 'Limp') : 'Call';
  return [
    h('div', { class: 'spot-desc' }, `Preflop · ${ctx.pos} · pot ${bbn(ctx.pot)}${ctx.toCall ? ` · ${bbn(ctx.toCall)} to call` : ''}`),
    h('div', { class: 'act-row' },
      ctx.checkOption ? null : h('button', { class: 'act fold', onclick: () => preStep({ action: 'fold' }) }, 'Fold ', h('kbd', null, 'F')),
      h('button', { class: 'act call', onclick: () => preStep({ action: 'call' }) }, `${callName}${ctx.toCall ? ` ${bbn(ctx.toCall)}` : ''} `, h('kbd', null, 'C')),
      target ? h('button', { class: 'act raise', onclick: () => preStep({ action: 'raise', raiseTo: target }) }, `Raise to ${bbn(target)} `, h('kbd', null, 'R')) : null,
      ctx.canRaise && canJam(FORMATS[ctx.format], ctx.level - 1) ? h('button', { class: 'act raise', onclick: () => preStep({ action: 'raise', raiseTo: ctx.maxTo }) }, `All-in ${bbn(ctx.maxTo)}`) : null),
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
  const names = { fold: 'Fold', call: f.ctx.checkOption ? 'Check' : 'Call', raise: 'Raise', jam: 'All-in' };
  const cost = evText(g, (a) => names[a], f.x);
  const diverged = line.action !== choice.action;
  const lineOk = gradeDecision(f.ctx, f.key, line.action, line.raiseTo).correct;
  return h('div', { class: `card fb ${g.ungraded ? '' : g.close ? 'warn' : g.correct ? 'ok' : 'bad'}` },
    h('div', { class: 'fb-head' }, h('span', { class: 'verdict' }, g.verdict), h('span', { class: 'muted' }, `Preflop · ${f.ctx.pos} · ${f.key} · ${g.chart.solved ? 'solved' : 'rule-based'} chart`)),
    h('p', null, 'You: ', h('strong', null, names[g.action]), ' · Pro: ', h('strong', null, mixText(g.freqs, (a) => names[a]))),
    cost ? h('p', { class: 'small' }, cost) : null,
    f.x ? h('p', null, h('strong', null, `vs ${PROFILES[f.x.profile].label} `), adjustmentText(f.x, g, (a) => names[a]), h('span', { class: 'small muted' }, ` ${factFor(f.x.profile, f.ctx)}`)) : null,
    !lineOk ? h('p', { class: 'small muted' }, `This spot was built on the older charts: it continues with ${names[line.action]}, which Pro no longer plays here.`)
      : diverged ? h('p', { class: 'small muted' }, `The scenario continues on its line (${names[line.action]}).`) : null);
}

const GRADE_CLASS = { Best: 'ok', Good: 'ok', Inaccuracy: 'warn', Mistake: 'bad', 'Off-solution': 'warn' };

// After the GTO frequencies when the solver's own contradicted its EVs (js/bank.js#settle).
const rareNote = (g) => (g.unsettled ? h('span', { class: 'muted small' }, ' (solver mix unreliable here: taken from the EVs)') : null);

// Verdict line under the GTO frequencies.
function lossLine(g, labels, chosen, locked) {
  if (locked[chosen]) return `Off-solution size: its EV assumes the villain doesn't adjust to it. Solution: ${labels[g.best]}${g.loss >= 0.1 ? ` (+${bbs(g.loss)})` : ''}.`;
  return g.loss >= 0.1 ? `EV loss ${bbs(g.loss)} · best ${labels[g.best]}` : 'Highest-EV option.';
}

// vs-profile line: never call the profile's best play "yours" unless it is.
// `g`: a graded decision (xev, xbest, xloss, best, pot in dollars). A small edge over the GTO
// play is within what the profile model can tell, so it isn't given as a reason to leave GTO.
function thinEdge(g) {
  return g.xbest !== g.best && g.xev[g.xbest] - g.xev[g.best] <= GRADES[1].max * g.pot;
}

function xLine(g, chosen, labels, locked) {
  const { xbest, xloss } = g;
  if (thinEdge(g)) {
    const yours = chosen === xbest || chosen === g.best;
    return `${labels[g.best]} or ${labels[xbest]}: about even${yours ? '' : locked[chosen] ? ' (your size is off-solution)' : ` (+${bbs(xloss)} over yours)`}`;
  }
  if (locked[chosen]) return `${labels[xbest]} (your size is off-solution, so its EV here is unverified)`;
  if (xbest === chosen) return `${labels[xbest]} (yours)`;
  return `${labels[xbest]}${xloss >= 0.1 ? ` (+${bbs(xloss)} over yours)` : ' (same EV as yours)'}`;
}

function postCard(f) {
  if (f.pending || !f.d) return h('div', { class: 'card fb' }, h('p', { class: 'muted' }, `${f.label}…`));
  const d = f.d;
  const node = f.snap.node;
  const labels = actionLabels(node, f.snap.pot).map(inBB);
  const colors = actionColors(node);
  const hide = node.locked;
  const gto = d.probs ? node.t.map((_, a) => a).filter((a) => !node.locked[a] && d.probs[a] >= 0.01)
    .map((a) => `${labels[a]} ${Math.round(d.probs[a] * 100)}%`).join(' · ') : '—';
  const xprof = st.drill.profile;
  return h('div', { class: `card fb ${GRADE_CLASS[d.grade] || ''}` },
    h('div', { class: 'fb-head' },
      h('span', { class: 'verdict' }, d.grade || 'Played'),
      h('span', { class: 'muted' }, `${d.street} · ${d.label}`)),
    h('p', null, h('strong', null, 'GTO '), gto, rareNote(d)),
    d.ev ? h('p', null, lossLine(d, labels, d.chosen, node.locked)) : null,
    d.xev && xprof !== 'pro' ? h('p', null, h('strong', null, `vs ${PROFILES[xprof].label} `), xLine(d, d.chosen, labels, node.locked)) : null,
    d.xev && xprof !== 'pro' && d.xbest !== d.best && !thinEdge(d) && d.holds.reduce((x, y) => x + y.share, 0) >= 0.5 ? h('p', { class: 'small muted' }, `${PROFILES[xprof].label} mostly gets here with: ${d.holds.map((x) => `${x.key} ${Math.round(x.share * 100)}%`).join(', ')}`) : null,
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
