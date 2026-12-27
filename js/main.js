import { PROFILES, PROFILE_ORDER, CHART_FILES, loadCharts, chartsIn, exploitCharts, formatCharts, adjustable, factsText, factFor, chartFreqs, normalizeFreqs, pickAction, ACTIONS, CHART_VERSION, DEEP_BB, MIX_RULES, DEEP_RULES } from './profiles.js';
import { FORMATS, FAMILIES, POSITIONS, canJam } from './formats.js';
import { ensureFormat, ensureExploits, formatPicker } from './format-ui.js';
import { amount, isLive, BB } from './sizing.js';
import { createHand, advance, applyAction } from './engine.js';
import { gradeDecision, adjustment, adjustmentText, mixText, evText, MIX_MIN } from './grade.js';
import { gridKey, comboCount, ALL_HANDS } from './cards.js';
import { $, h, fill, cardEl } from './dom.js';
import { initEquity, renderEquity } from './equity-ui.js';
import { renderDrills } from './drill-ui.js';
import { recordPreflop } from './history.js';
import { renderSolver } from './solver-ui.js';

const STORE_KEY = 'nlhe-trainer:table:v1';
const FORMAT_KEY = 'nlhe-trainer:format:v1';
const DEFAULT_TABLE = ['casual', 'omc', 'casual', 'pro', 'tilted', 'casual', 'omc', 'pro', 'casual'];

const app = {
  screen: 'train',
  table: null,
  draft: null, // counts being edited on the setup screen
  tableDirty: false,
  button: Math.floor(Math.random() * 9),
  hand: null,
  ctx: null, // hero's decision context, null when hero isn't to act
  roll: 0, // 0-99 random number for playing mixed hands, fresh each decision
  feedback: [],
  stats: { decisions: 0, correct: 0, raises: 0, exact: 0, close: 0 },
  rangeProfile: 'pro',
  rangeGroup: 'rfi', // Ranges tab, Pro: which kind of spot (SPOT_GROUPS) ...
  rangePos: 'any', // ... and whose decision
  rangeAdjust: false, // Ranges tab, other profiles: show how to adjust instead of how they play
  format: 'live-100', // the game played on the Pre-Flop tab and shown on the Ranges tab
};

const money = (n) => amount(n, app.hand ? app.hand.format : app.format);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function profileBadge(profile) {
  if (!profile) return h('span', { class: 'badge hero' }, 'You');
  return h('span', { class: `badge prof-${profile}` }, PROFILES[profile].label);
}

// ---- persistence --------------------------------------------------------------

function loadTable() {
  try {
    const t = JSON.parse(localStorage.getItem(STORE_KEY));
    if (Array.isArray(t) && t.length === 9 && t.every((p) => PROFILES[p])) return t;
  } catch (e) { /* storage unavailable */ }
  return null;
}

function saveTable() {
  loadAdjustments();
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(app.table));
  } catch (e) { /* storage unavailable */ }
  app.tableDirty = true;
}

function savedFormat() {
  try {
    const id = localStorage.getItem(FORMAT_KEY);
    if (FORMATS[id]) return id;
  } catch (e) { /* storage unavailable */ }
  return app.format;
}

// Switch the game: fetch its charts, then re-render `screen`.
async function setFormat(id, screen) {
  app.wanted = id;
  $('#screen-' + screen).setAttribute('aria-busy', 'true');
  try {
    await ensureFormat(id);
    if (app.rangeAdjust && adjustable(id)) await ensureExploits(id, [app.rangeProfile]);
  } catch (e) {
    if (app.wanted === id) showError(`Could not load the ${FORMATS[id].label} charts (${e.message}).`);
    return;
  } finally {
    if (app.wanted === id) $('#screen-' + screen).removeAttribute('aria-busy');
  }
  if (app.wanted !== id) return; // another click came later
  $('#load-error').hidden = true;
  app.format = id;
  try {
    localStorage.setItem(FORMAT_KEY, id);
  } catch (e) { /* storage unavailable */ }
  loadAdjustments();
  if (screen === 'ranges') {
    app.tableDirty = true;
    renderRanges();
  } else nextHand();
}

// The adjustments to the profiles at the table. Feedback shows them once they are in.
function loadAdjustments() {
  if (adjustable(app.format)) ensureExploits(app.format, app.table).catch((e) => showError(`Could not load the profile adjustments (${e.message}).`));
}

function showError(text) {
  const el = $('#load-error');
  el.textContent = text;
  el.hidden = false;
}

// ---- action naming --------------------------------------------------------------

function actionName(action, ctx) {
  if (action === 'fold') return 'Fold';
  if (action === 'jam') return 'All-in';
  if (action === 'call') {
    if (ctx.checkOption) return 'Check';
    if (ctx.level === 1) return ctx.pos === 'SB' ? 'Complete' : 'Limp';
    return ctx.toCall >= ctx.stack ? 'Call all-in' : 'Call';
  }
  if (ctx.level === 1) return ctx.limpers ? 'Iso-raise' : 'Open';
  return { 2: '3-bet', 3: '4-bet', 4: '5-bet' }[ctx.level] || 'Re-raise';
}

// ---- screens ----------------------------------------------------------------------

const SCREENS = ['train', 'drills', 'solver', 'equity', 'ranges', 'setup'];

function showScreen(name) {
  app.screen = name;
  history.replaceState(null, '', `#${name}`);
  for (const s of SCREENS) $(`#screen-${s}`).hidden = s !== name;
  for (const b of document.querySelectorAll('nav.tabs button')) b.classList.toggle('active', b.dataset.screen === name);
  if (name === 'train') {
    if (!app.hand || (app.tableDirty && app.hand.over)) nextHand();
    else renderTrain();
  }
  if (name === 'ranges') renderRanges();
  if (name === 'setup') renderSetup();
  if (name === 'equity') renderEquity();
  if (name === 'drills') renderDrills();
  if (name === 'solver') renderSolver();
}

function renderStats() {
  const s = app.stats;
  const pct = s.decisions ? Math.round((100 * s.correct) / s.decisions) : 0;
  fill($('#stats'), 
    h('span', null, 'Decisions ', h('strong', null, `${s.correct}/${s.decisions}`), s.decisions ? ` (${pct}%)` : ''),
    h('span', null, 'Sizing ', h('strong', null, `${s.exact}/${s.raises}`), ' exact', s.close ? ` · ${s.close} close` : ''),
    h('button', { class: 'link', title: 'Reset session stats', onclick: () => {
      app.stats = { decisions: 0, correct: 0, raises: 0, exact: 0, close: 0 };
      renderStats();
    } }, 'reset'),
  );
}

// ---- training loop ----------------------------------------------------------------

// The other profiles' charts describe live cash players, so tournaments seat Pros.
const tournament = (format) => !adjustable(format);
const villains = () => (tournament(app.format) ? Array(9).fill('pro') : app.table);

function nextHand() {
  app.tableDirty = false;
  app.button = (app.button + 1) % 9;
  const heroSeat = Math.floor(Math.random() * 9);
  app.hand = createHand({ seatProfiles: villains(), button: app.button, heroSeat, format: app.format, chartVersion: CHART_VERSION });
  app.feedback = [];
  app.ctx = advance(app.hand);
  app.roll = Math.floor(Math.random() * 100);
  renderTrain();
}

function heroAct(action, raiseTo) {
  const s = app.hand;
  const ctx = app.ctx;
  if (!ctx || s.over) return;
  const hero = s.players[s.heroIdx];
  if (action === 'raise') raiseTo = Math.min(raiseTo, ctx.maxTo);
  const g = gradeDecision(ctx, hero.key, action, raiseTo);
  recordPreflop(ctx, hero.key, action, g);

  if (!g.ungraded) app.stats.decisions++;
  if (g.correct && !g.ungraded) app.stats.correct++;
  if (g.sizing) {
    app.stats.raises++;
    if (g.sizing.grade === 'exact') app.stats.exact++;
    if (g.sizing.grade === 'close') app.stats.close++;
  }
  app.feedback.push({ ctx, action, raiseTo, g, x: adjustment(ctx, hero.key, g), key: hero.key, roll: app.roll });

  applyAction(s, s.heroIdx, action, raiseTo);
  app.ctx = advance(s);
  app.roll = Math.floor(Math.random() * 100);
  renderTrain();
}

function submitRaise() {
  const ctx = app.ctx;
  const input = $('#raise-input');
  const err = $('#raise-error');
  const live = isLive(app.hand.format);
  const raw = input.value.replace(/[$,\s]|bb$/gi, '');
  const amt = Number(raw) * (live ? 1 : BB);
  if (!raw || !Number.isFinite(amt)) {
    err.textContent = `Enter a raise-to amount in ${live ? 'dollars' : 'big blinds'}.`;
    input.focus();
    return;
  }
  if (amt < ctx.minRaiseTo && amt < ctx.maxTo) {
    err.textContent = `Minimum raise is to ${money(ctx.minRaiseTo)}.`;
    input.focus();
    return;
  }
  heroAct('raise', live ? Math.round(amt) : amt);
}

function renderTrain() {
  renderStats();
  fill($('#train-format'), formatPicker(app.format, (id) => setFormat(id, 'train')),
    h('span', { class: 'muted small' }, FAMILIES[FORMATS[app.format].family].desc, tournament(app.format) ? ' Every villain is a Pro.' : ''));
  renderFelt();
  renderLog();
  renderSpot();
  renderDecision();
  renderFeedback();
}

function seatXY(k, rx, ry) {
  const a = ((90 + k * 40) * Math.PI) / 180;
  return [50 + rx * Math.cos(a), 50 + ry * Math.sin(a)];
}

function renderFelt() {
  const s = app.hand;
  const felt = $('#felt');
  const heroSeat = s.players[s.heroIdx].seat;
  const nodes = [h('div', { class: 'felt-center' }, h('div', { class: 'pot-label' }, 'Pot'), h('div', { class: 'pot' }, money(s.pot)))];
  for (let k = 0; k < 9; k++) {
    const seat = (heroSeat + k) % 9;
    const p = s.players.find((q) => q.seat === seat);
    const [x, y] = seatXY(k, 43, 40);
    const [bx, by] = seatXY(k, 27, 22);
    const showCards = p.isHero || (s.over && !p.folded);
    const cards = showCards
      ? p.cards.map((c) => cardEl(c, p.isHero ? '' : 'sm'))
      : p.folded ? [] : [h('span', { class: 'pcard back sm' }), h('span', { class: 'pcard back sm' })];
    nodes.push(h('div', {
      class: `seat ${p.isHero ? 'hero' : `prof-${p.profile}`} ${p.folded ? 'folded' : ''} ${app.ctx && p.isHero ? 'acting' : ''}`,
      style: `left:${x}%;top:${y}%`,
    },
    h('div', { class: 'seat-top' }, h('span', { class: 'seat-pos' }, p.pos), p.pos === 'BTN' ? h('span', { class: 'dealer', title: 'Button' }, 'D') : null),
    h('div', { class: 'seat-name' }, p.isHero ? 'You' : PROFILES[p.profile].label),
    h('div', { class: 'seat-cards' }, cards),
    h('div', { class: 'seat-stack' }, p.allIn ? 'all-in' : money(p.stack))));
    if (p.committed > 0) nodes.push(h('div', { class: 'bet', style: `left:${bx}%;top:${by}%` }, money(p.committed)));
  }
  fill(felt, ...nodes);
}

function resultText(s) {
  const r = s.result;
  const who = (p) => (p.isHero ? 'You' : `${p.pos} (${PROFILES[p.profile].label})`);
  if (r.type === 'win') {
    const w = s.players[r.winner];
    return w.isHero ? `Everyone folds — you win ${money(r.amount)}.` : `${who(w)} wins ${money(r.amount)} uncontested.`;
  }
  const names = r.players.map((i) => (s.players[i].isHero ? 'you' : s.players[i].pos)).join(', ');
  return r.type === 'allin'
    ? `All-in preflop: ${names} — pot ${money(r.pot)}.`
    : `${plural(r.players.length, 'player')} see the flop (${names}) — pot ${money(r.pot)}.`;
}

function renderLog() {
  const s = app.hand;
  const items = s.log.map((e) => h('li', { class: `${e.isHero ? 'hero' : ''} ${e.type}` },
    h('span', { class: 'log-pos' }, e.pos), profileBadge(e.profile), h('span', { class: 'log-text' }, e.text)));
  if (s.over) items.push(h('li', { class: 'result' }, resultText(s)));
  const ol = $('#log');
  fill(ol, ...items);
  ol.scrollTop = ol.scrollHeight;
}

function describeSpot(ctx) {
  const s = app.hand;
  const lastRaise = [...s.log].reverse().find((e) => e.type === 'raise');
  const raiseLine = lastRaise ? `${lastRaise.pos} (${lastRaise.isHero ? 'you' : PROFILES[lastRaise.profile].label}) ${lastRaise.text}` : '';
  const callers = ctx.callers ? `, ${plural(ctx.callers, 'caller')}` : '';
  switch (ctx.kind) {
    case 'rfi':
      return 'Folded to you — unopened pot.';
    case 'limped':
      return `${plural(ctx.limpers, 'limper')} in front.${ctx.checkOption ? ' You have the option.' : ''}`;
    case 'vsOpen':
      return `${raiseLine}${callers}.`;
    case 'vs3bet':
    case 'vs4bet':
      return `${raiseLine}${callers}. ${ctx.invested ? "You're already in the pot." : 'You have not put money in yet.'}`;
    default:
      return `${raiseLine}${callers}. Calling puts you all-in.`;
  }
}

function renderSpot() {
  const s = app.hand;
  const hero = s.players[s.heroIdx];
  const ctx = app.ctx;
  let desc;
  if (ctx) desc = describeSpot(ctx);
  else if (!app.feedback.length && s.result.type === 'win' && s.result.winner === s.heroIdx) desc = 'Folded around to you in the big blind — a walk. No decision this hand.';
  else desc = resultText(s);
  fill($('#spot'), 
    h('div', { class: 'spot-head' },
      h('span', { class: 'pos-chip' }, hero.pos),
      h('span', { class: 'hero-cards' }, hero.cards.map((c) => cardEl(c, 'lg'))),
      h('span', { class: 'hand-key' }, hero.key)),
    h('p', { class: 'spot-desc' }, desc),
    ctx ? h('div', { class: 'spot-nums' },
      h('span', null, 'Pot ', h('strong', null, money(ctx.pot))),
      h('span', null, 'To call ', h('strong', null, money(ctx.toCall))),
      h('span', null, 'Your stack ', h('strong', null, money(ctx.stack))),
      h('span', { title: 'For mixed hands. Low numbers raise, then call, then fold.' },
        'RNG ', h('strong', null, app.roll))) : null,
  );
}

function renderDecision() {
  const s = app.hand;
  const ctx = app.ctx;
  const box = $('#decision');
  if (!ctx) {
    fill(box, h('button', { class: 'primary big', onclick: nextHand }, 'Next hand ', h('kbd', null, 'Enter')));
    return;
  }
  const buttons = [];
  if (!ctx.checkOption) buttons.push(h('button', { class: 'act fold', onclick: () => heroAct('fold') }, 'Fold ', h('kbd', null, 'F')));
  buttons.push(h('button', { class: 'act call', onclick: () => heroAct('call') },
    actionName('call', ctx), ctx.toCall ? ` ${money(ctx.toCall)}` : '', ' ', h('kbd', null, 'C')));
  const live = isLive(ctx.format);
  if (ctx.canRaise && canJam(FORMATS[ctx.format], ctx.level - 1)) {
    buttons.push(h('button', { class: 'act raise', onclick: () => heroAct('raise', ctx.maxTo) }, `All-in ${money(ctx.maxTo)} `, h('kbd', null, 'A')));
  }
  const raise = ctx.canRaise
    ? h('div', { class: 'raise-row' },
      h('label', { for: 'raise-input' }, `${actionName('raise', ctx)} to`),
      h('div', { class: 'money-input' }, live ? h('span', null, '$') : null,
        h('input', { id: 'raise-input', type: 'text', inputmode: live ? 'numeric' : 'decimal', autocomplete: 'off', placeholder: 'amount',
          onkeydown: (e) => {
            if (e.key === 'Enter') submitRaise();
            if (e.key === 'Escape') e.target.blur();
          } }), live ? null : h('span', null, 'bb')),
      h('button', { class: 'act raise', onclick: submitRaise }, actionName('raise', ctx), ' ', h('kbd', null, 'R')))
    : null;
  fill(box, 
    h('div', { class: 'act-row' }, buttons),
    raise,
    ctx.canRaise ? h('p', { class: 'hint' }, `Min raise to ${money(ctx.minRaiseTo)} · all-in is ${money(ctx.maxTo)}. Type the total you raise to.`) : null,
    h('p', { class: 'error', id: 'raise-error' }),
  );
}

function renderFeedback() {
  const list = $('#feedback');
  fill(list, ...app.feedback.map((f) => feedbackCard(f)).reverse());
}

// Where a Pro chart comes from.
const chartBadge = (c) => h('span', { class: `badge ${c.solved ? 'solved' : 'rules'}`, title: c.solved ? 'From our preflop solver' : 'Approximate, by rule: not solved' }, c.solved ? `Solved · ${c.format ? FORMATS[c.format].label : `${c.solved}bb`}` : 'Rule-based');

function feedbackCard(f) {
  const { g, ctx, action, raiseTo } = f;
  const you = g.action === 'jam' ? 'All-in' : action === 'raise' ? `${actionName('raise', ctx)} to ${money(raiseTo)}` : actionName(action, ctx);
  const pro = mixText(g.freqs, (a) => actionName(a, ctx));
  const cost = evText(g, (a) => actionName(a, ctx), f.x);
  const versus = f.x && (f.x.best !== g.best || (f.x.gain ?? 0) > f.x.chart.margin)
    ? h('p', null, h('strong', null, `vs ${PROFILES[f.x.profile].label} `), adjustmentText(f.x, g, (a) => actionName(a, ctx)),
      h('span', { class: 'small muted' }, ` ${factFor(f.x.profile, ctx)}`),
      h('details', null, h('summary', null, `Adjusted chart: ${f.x.chart.label}, whole table ${PROFILES[f.x.profile].label}`), chartGrid(f.x.chart, f.key, ctx)))
    : f.x ? h('p', { class: 'small muted' }, `vs ${PROFILES[f.x.profile].label}: no change.`) : null;
  const rolled = g.proActs.length > 1 && !g.ungraded ? actionName(pickAction(g.freqs, f.roll / 100), ctx) : null;

  let sizing = null;
  if (g.sizing) {
    const { grade, diff } = g.sizing;
    const off = diff === 0 ? '' : ` (${diff > 0 ? '+' : '−'}${money(Math.abs(diff))})`;
    sizing = h('div', { class: `sizing ${grade}` },
      h('strong', null, `Sizing: ${grade}${grade === 'exact' ? '' : off}`),
      h('div', null, `Target ${money(g.target.to)}: ${g.target.formula}`));
  } else if (g.target && !g.ungraded && g.proActs.includes('raise')) {
    sizing = h('div', { class: 'sizing info' }, `If raising: ${money(g.target.to)}. ${g.target.formula}`);
  }

  return h('div', { class: `card fb ${g.ungraded ? '' : g.close || (g.tooBig && g.freq >= MIX_MIN) ? 'warn' : g.correct ? 'ok' : 'bad'}` },
    h('div', { class: 'fb-head' },
      h('span', { class: 'verdict' }, g.verdict),
      h('span', { class: 'muted' }, `${ctx.pos} · ${f.key} `, chartBadge(g.chart))),
    h('p', null, 'You: ', h('strong', null, you), g.ungraded ? null : [' · Pro: ', h('strong', null, pro)]),
    cost ? h('p', { class: 'small' }, cost) : null,
    versus,
    rolled ? h('p', { class: 'muted small' }, g.correct && !cost ? `Either is fine; RNG ${f.roll} said ${rolled}.` : `RNG ${f.roll} said ${rolled}.`) : null,
    sizing,
    h('details', { open: !g.correct },
      h('summary', null, `Pro chart: ${g.chart.label}`),
      chartGrid(g.chart, f.key, ctx)));
}

// ---- 13x13 chart rendering ------------------------------------------------------------

const ACT_VAR = { jam: 'var(--jam)', raise: 'var(--raise)', call: 'var(--call)', fold: 'var(--fold)' };
const ACT_LABEL = { jam: 'All-in', raise: 'Raise', call: 'Call', fold: 'Fold' };

// Each cell is split left to right by the hand's raise / call / fold frequency.
function chartGrid(chart, highlightKey, ctx) {
  const cells = [];
  for (let i = 0; i < 13; i++) {
    for (let j = 0; j < 13; j++) {
      const key = gridKey(i, j);
      const f = ctx ? normalizeFreqs(chartFreqs(chart, key), ctx) : chartFreqs(chart, key);
      const acts = ACTIONS.filter((a) => f[a] > 0.005);
      const me = key === highlightKey ? 'me' : '';
      const ev = chart.ev && chart.ev[key];
      const evs = ev ? `\nEV ${['fold', 'call', 'raise', 'jam'].map((a, n) => (ev[n] == null ? null : `${ACT_LABEL[a].toLowerCase()} ${ev[n].toFixed(2)}bb`)).filter(Boolean).join(' · ')}` : '';
      if (chart.ev && !ev) {
        cells.push(h('div', { class: `cell off ${me}`, title: `${key}: never gets here` }, key));
        continue;
      }
      const title = `${key}: ${mixText(f, (a) => ACT_LABEL[a])}${evs}`;
      if (acts.length === 1) {
        cells.push(h('div', { class: `cell a-${acts[0]} ${me}`, title }, key));
        continue;
      }
      let x = 0;
      const stops = acts.map((a) => {
        const from = x;
        x += f[a] * 100;
        return `${ACT_VAR[a]} ${from.toFixed(1)}% ${x.toFixed(1)}%`;
      });
      cells.push(h('div', { class: `cell mixed ${f.fold > 0.5 ? 'mostly-fold' : ''} ${me}`, style: `background:linear-gradient(to right, ${stops.join(', ')})`, title }, key));
    }
  }
  return h('div', { class: 'chart' }, h('div', { class: 'grid' }, cells), legend(chart));
}

// Share of the hands that get to this spot taking each action, and how many hand classes mix.
function legend(chart) {
  const combos = { jam: 0, raise: 0, call: 0, fold: 0 };
  let total = 0;
  let mixed = 0;
  for (const key of ALL_HANDS) {
    const n = comboCount(key) * (chart.reach ? chart.reach[key] || 0 : 1);
    const f = chartFreqs(chart, key);
    total += n;
    for (const a of ACTIONS) combos[a] += n * (f[a] || 0);
    if (n && ACTIONS.filter((a) => f[a] > 0.005).length > 1) mixed++;
  }
  return h('div', { class: 'legend' },
    ACTIONS.filter((a) => a !== 'jam' || combos.jam > 0).map((a) => h('span', null, h('i', { class: `cell a-${a}` }), `${ACT_LABEL[a]} ${((100 * combos[a]) / (total || 1)).toFixed(1)}%`)),
    mixed ? h('span', { class: 'muted' }, `${mixed} mixed hand${mixed === 1 ? '' : 's'}`) : null);
}

// ---- ranges screen ------------------------------------------------------------------

// The solved charts by kind of spot: [key, label, test(spot id split at the dots, chart)].
const seat = (x) => POSITIONS.includes(x);
const SPOT_GROUPS = [
  ['rfi', 'First in', ([kind]) => kind === 'rfi'],
  ['open', 'Facing an open', ([kind, me, , caller]) => /^vsOpen/.test(kind) && seat(me) && !caller],
  ['squeeze', 'Open and a caller', ([kind, , , caller]) => /^vsOpen/.test(kind) && !!caller],
  ['3bet', 'Your open is 3-bet', ([kind, me, , cold]) => /^vs3bet/.test(kind) && seat(me) && !cold],
  ['cold', 'Cold, facing a 3-bet', ([kind, , , cold]) => /^vs3bet/.test(kind) && !!cold],
  ['4bet', 'Facing a 4-bet or more', ([kind, me]) => /^vs[4-9]bet/.test(kind) && seat(me)],
  ['limp', 'SB limps', ([kind, me, other]) => (kind === 'limped' && seat(other)) || /^vsLimp/.test(kind)],
  ['limpers', 'Facing limpers', ([kind, , n]) => kind === 'limped' && /limp$/.test(n || '')],
  ['multi', 'Averaged multiway', (parts, c) => !!c.solved && !seat(parts[1])],
  ['rules', 'Rule-based', (parts, c) => !c.solved],
];

async function showAdjustments(on) {
  if (on && adjustable(app.format)) {
    try {
      await ensureExploits(app.format, [app.rangeProfile]);
    } catch (e) {
      showError(`Could not load the profile adjustments (${e.message}).`);
      return;
    }
  }
  app.rangeAdjust = on;
  renderRanges();
}

function renderRanges() {
  fill($('#range-tabs'), ...PROFILE_ORDER.map((p) =>
    h('button', { class: `${app.rangeProfile === p ? 'active' : ''} prof-${p}`, onclick: () => {
      app.rangeProfile = p;
      showAdjustments(app.rangeAdjust && p !== 'pro');
    } }, PROFILES[p].label)));
  const pro = app.rangeProfile === 'pro';
  const adjusting = !pro && app.rangeAdjust && adjustable(app.format);
  const format = FORMATS[app.format];
  const name = PROFILES[app.rangeProfile].label;
  const all = Object.values(adjusting ? exploitCharts(app.format, app.rangeProfile) : chartsIn(app.format, app.rangeProfile));
  let shown = all;
  let filters = null;
  if (pro || adjusting) {
    const inGroup = ([, , test]) => all.filter((c) => test(c.spot.split('.'), c));
    const groups = SPOT_GROUPS.filter((g) => inGroup(g).length);
    const group = groups.find(([key]) => key === app.rangeGroup) || groups[0];
    shown = inGroup(group);
    const seats = POSITIONS.filter((p) => shown.some((c) => c.spot.split('.')[1] === p));
    // Many spots: start with one seat's.
    const many = shown.length > 12;
    const pos = seats.includes(app.rangePos) ? app.rangePos : many && seats.length ? seats[seats.length - 1] : 'any';
    if (pos !== 'any') shown = shown.filter((c) => c.spot.split('.')[1] === pos);
    const choose = (key, value) => () => {
      app[key] = value;
      renderRanges();
    };
    filters = [
      h('div', { class: 'tabs unit-toggle', role: 'group', 'aria-label': 'Kind of spot' }, groups.map(([key, label]) => h('button', { class: key === group[0] ? 'active' : '', onclick: choose('rangeGroup', key) }, label))),
      seats.length > 1 ? h('div', { class: 'tabs unit-toggle', role: 'group', 'aria-label': 'Your seat' }, h('span', { class: 'muted small' }, 'You are'),
        many ? null : h('button', { class: pos === 'any' ? 'active' : '', onclick: choose('rangePos', 'any') }, 'Any'),
        seats.map((p) => h('button', { class: p === pos ? 'active' : '', onclick: choose('rangePos', p) }, p))) : null,
    ];
  }
  fill($('#range-desc'), PROFILES[app.rangeProfile].desc, pro ? null : ` ${factsText(app.rangeProfile)}`,
    pro ? null : !adjustable(app.format) ? h('p', { class: 'small muted' }, `No adjustments for ${format.label}: ${name} describes live cash players.`) : h('div', { class: 'tabs unit-toggle', role: 'group', 'aria-label': 'What to show' },
      h('button', { class: adjusting ? '' : 'active', onclick: () => showAdjustments(false) }, `How ${name} plays`),
      h('button', { class: adjusting ? 'active' : '', onclick: () => showAdjustments(true) }, 'How to adjust')),
    pro || adjusting ? [formatPicker(app.format, (id) => setFormat(id, 'ranges')), filters] : null,
    pro ? h('p', { class: 'small' }, `${format.label}: ${FAMILIES[format.family].desc} ${CHART_NOTE[format.family]} Hover a hand for its mix and EVs (bb, from the start of the hand). EVs are estimates: a few tenths of a bb can be model error.`) : null,
    adjusting ? h('p', { class: 'small' }, `The most profitable play when everyone else at the table is ${name}, next to GTO. A hand moves off GTO only when that gains over 4% of the pot; EVs are estimates, a few tenths of a bb can be model error. Assumes they play their chart nine times in ten and GTO the tenth, and play well after the flop, so hands that win by outplaying them later (small pairs, suited connectors) are undervalued. Check that your opponent fits the numbers above first.`) : null,
    pro ? h('details', { class: 'small' }, h('summary', null, 'How the rule-based charts work (limpers, rare multiway pots)'), ...MIX_RULES.map((r) => h('p', null, r)), ...(format.stack >= DEEP_BB ? DEEP_RULES.map((r) => h('p', null, `Deep: ${r}`)) : [])) : null);
  fill($('#range-charts'), ...shown.map((c) => {
    const gto = adjusting ? formatCharts(app.format)[c.spot] : null;
    return h('div', { class: 'card range-card' },
      h('h3', null, c.label),
      pro ? chartBadge(c) : adjusting ? h('span', { class: `badge prof-${c.versus}` }, `vs ${name}`) : null,
      c.to ? h('span', { class: 'muted small' }, `${c.bet > 1 ? `Facing ${c.bet}bb. ` : ''}Raise to ${c.to}bb.`) : c.bet > 1 ? h('span', { class: 'muted small' }, `Facing ${c.bet}bb.`) : null,
      c.solved ? null : h('code', { class: 'spot-id' }, `${c.profile},${c.spot}`),
      chartGrid(c),
      gto ? h('details', { class: 'small' }, h('summary', null, 'GTO chart'), chartGrid(gto)) : null,
      c.solved ? null : h('details', null, h('summary', null, 'CSV row'),
        h('dl', { class: 'csv-row' }, Object.entries(c.columns).filter(([, v]) => v)
          .map(([col, v]) => [h('dt', null, col), h('dd', null, v)]))));
  }));
}

const RAKE_NOTE = 'In a raked game play a little tighter, above all with calls and borderline opens.';
const CHART_NOTE = {
  live: RAKE_NOTE,
  cash: RAKE_NOTE,
  mtt: 'Chips are worth the same whoever holds them: right far from the money, too loose near it.',
  bubble: 'EVs are prize money, in the worth of one average big blind. With unequal stacks the big stacks can attack more and the middle ones must fold more.',
};

// ---- setup screen ------------------------------------------------------------------

const countsOf = (table) => Object.fromEntries(PROFILE_ORDER.map((p) => [p, table.filter((t) => t === p).length]));

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function renderSetup() {
  const draft = app.draft || countsOf(app.table);
  const total = Object.values(draft).reduce((a, b) => a + b, 0);
  const setCount = (p, n) => {
    app.draft = { ...draft, [p]: Math.max(0, Math.min(9, n)) };
    renderSetup();
  };
  fill($('#counts'), ...PROFILE_ORDER.map((p) =>
    h('div', { class: 'count-row' },
      h('div', null, profileBadge(p), h('div', { class: 'muted small' }, PROFILES[p].desc, p === 'pro' ? null : ` ${factsText(p)}`)),
      h('div', { class: 'stepper' },
        h('button', { onclick: () => setCount(p, draft[p] - 1), 'aria-label': `Fewer ${PROFILES[p].label}` }, '−'),
        h('span', null, draft[p]),
        h('button', { onclick: () => setCount(p, draft[p] + 1), 'aria-label': `More ${PROFILES[p].label}` }, '+')))));
  const totalEl = $('#count-total');
  totalEl.textContent = `${total} / 9 seats`;
  totalEl.className = total === 9 ? 'muted' : 'error';
  $('#apply-counts').disabled = total !== 9;

  const nodes = [h('div', { class: 'felt-center' }, h('div', { class: 'pot-label' }, 'Seat layout'))];
  for (let seat = 0; seat < 9; seat++) {
    const [x, y] = seatXY(seat, 43, 40);
    nodes.push(h('div', { class: `seat setup prof-${app.table[seat]}`, style: `left:${x}%;top:${y}%` },
      h('div', { class: 'seat-top' }, h('span', { class: 'seat-pos' }, `Seat ${seat + 1}`)),
      h('select', { 'aria-label': `Seat ${seat + 1} profile`, onchange: (e) => {
        app.table[seat] = e.target.value;
        app.draft = null;
        saveTable();
        renderSetup();
      } }, PROFILE_ORDER.map((p) => h('option', { value: p, selected: app.table[seat] === p }, PROFILES[p].label)))));
  }
  fill($('#setup-felt'), ...nodes);
}

function applyCounts() {
  const draft = app.draft || countsOf(app.table);
  app.table = shuffled(PROFILE_ORDER.flatMap((p) => Array(draft[p]).fill(p)));
  app.draft = null;
  saveTable();
  renderSetup();
}

// ---- keyboard ------------------------------------------------------------------------

document.addEventListener('keydown', (e) => {
  if (app.screen !== 'train' || !app.hand) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.matches('input, select, textarea')) return;
  const k = e.key.toLowerCase();
  if (!app.ctx) {
    if (k === 'enter' || k === 'n' || k === ' ') {
      e.preventDefault();
      nextHand();
    }
    return;
  }
  if (k === 'f' && !app.ctx.checkOption) heroAct('fold');
  else if (k === 'c' || k === 'k') heroAct('call');
  else if (k === 'a' && app.ctx.canRaise && canJam(FORMATS[app.ctx.format], app.ctx.level - 1)) heroAct('raise', app.ctx.maxTo);
  else if (k === 'r' && app.ctx.canRaise) {
    e.preventDefault();
    $('#raise-input').focus();
  }
});

// ---- boot ------------------------------------------------------------------------------

async function boot() {
  for (const b of document.querySelectorAll('nav.tabs button')) b.addEventListener('click', () => showScreen(b.dataset.screen));
  $('#apply-counts').addEventListener('click', applyCounts);
  $('#shuffle-seats').addEventListener('click', () => {
    app.table = shuffled(app.table);
    saveTable();
    renderSetup();
  });
  initEquity();
  $('#start').addEventListener('click', () => {
    saveTable();
    showScreen('train');
  });

  try {
    const texts = Object.fromEntries(await Promise.all(CHART_FILES.map(async (f) => {
      const res = await fetch(f, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`${f}: HTTP ${res.status}`);
      return [f, await res.text()];
    })));
    loadCharts((f) => texts[f]);
    app.format = savedFormat();
    app.table = loadTable() || DEFAULT_TABLE.slice();
    await Promise.all([...new Set(['live-100', app.format])].map(ensureFormat));
  } catch (err) {
    showError(`Could not load the range charts (${err.message}). If you opened index.html directly from disk, serve the folder instead: npm start.`);
    return;
  }

  const stored = loadTable();
  loadAdjustments();
  renderStats();
  const fromHash = location.hash.slice(1);
  showScreen(SCREENS.includes(fromHash) ? fromHash : stored ? 'train' : 'setup');
  window.addEventListener('hashchange', () => {
    const name = location.hash.slice(1);
    if (SCREENS.includes(name) && name !== app.screen) showScreen(name);
  });
}

boot();
