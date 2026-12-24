// Donkey Test page (donkey.html): take the 52 questions, then review them against the key.
import { QUESTIONS, scoreTest, splitCards } from './donkey-data.js';
import { $, h, fill, cardEl } from './dom.js';

const STORE_KEY = 'nlhe-trainer:donkey:v1';
const TOTAL = QUESTIONS.length;
const LETTERS = 'ABCDEFG';

// view: start | question | results. mode: 'end' shows the answers after the last
// question, 'each' after every one (the first answer then stands).
const FRESH = { view: 'start', mode: 'end', at: 0, answers: {}, finished: false, history: [] };
let state = load();
let filter = 'missed'; // results list: missed | disputed | all
let confirming = false; // asked to finish with questions unanswered

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && s.answers && Array.isArray(s.history) && QUESTIONS[s.at]) return { ...FRESH, ...s };
  } catch (e) { /* storage unavailable */ }
  return { ...FRESH, answers: {}, history: [] };
}

function update(patch) {
  const moved = ('view' in patch && patch.view !== state.view) || ('at' in patch && patch.at !== state.at);
  confirming = false;
  state = { ...state, ...patch };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch (e) { /* storage unavailable */ }
  render();
  if (moved) window.scrollTo(0, 0);
}

const answered = () => Object.keys(state.answers).length;
const optionText = (q, i) => `${LETTERS[i - 1]}. ${q.options[i - 1]}`;
const cards = (s, cls) => splitCards(s).map((c) => cardEl(c, cls));

// ---- actions ------------------------------------------------------------------

function begin(mode) {
  update({ view: 'question', mode, at: 0, answers: {}, finished: false });
}

function choose(i) {
  const q = QUESTIONS[state.at];
  if (i > q.options.length || (state.mode === 'each' && state.answers[q.n])) return;
  update({ answers: { ...state.answers, [q.n]: i } });
  $('.dt-next').focus({ preventScroll: true }); // the re-render dropped keyboard focus
}

// Index of the next unanswered question after this one, wrapping round; -1 when there is none.
function nextOpen() {
  for (let k = 1; k < TOTAL; k++) {
    const i = (state.at + k) % TOTAL;
    if (!state.answers[QUESTIONS[i].n]) return i;
  }
  return -1;
}

function next() {
  const i = nextOpen();
  if (i >= 0) update({ at: i });
  else if (answered() === TOTAL) finish();
}

function finish() {
  const { right } = scoreTest(state.answers);
  const entry = { date: new Date().toISOString().slice(0, 10), right, answered: answered(), mode: state.mode };
  filter = 'missed';
  update({ view: 'results', finished: true, history: [...state.history, entry].slice(-20) });
}

// ---- question -------------------------------------------------------------------

function table(q) {
  const board = (q.streets || []).map((s) => s[1]).join('');
  if (!q.hero && !board) return null;
  return h('div', { class: 'dt-felt' },
    board ? h('div', { class: 'dt-cards' }, h('small', null, 'Board'), h('div', null, cards(board, 'lg'))) : null,
    q.hero ? h('div', { class: 'dt-cards' }, h('small', null, q.pos ? `You · ${q.pos}` : 'You'), h('div', null, cards(q.hero, 'lg'))) : null);
}

function spot(q) {
  return [
    h('p', { class: 'muted small dt-game' }, [q.game, q.stacks, !q.hero && q.pos ? `You are ${q.pos}` : null].filter(Boolean).join(' · ')),
    table(q),
    q.streets ? h('dl', { class: 'dt-streets' }, q.streets.map(([name, cs, text]) => [
      h('dt', null, name), h('dd', null, cs ? h('span', { class: 'dt-inline' }, cards(cs, 'sm')) : null, text)])) : null,
    q.read ? h('p', { class: 'dt-read' }, h('strong', null, 'Read: '), q.read) : null,
  ];
}

function options(q, reveal) {
  const mine = state.answers[q.n];
  return h('div', { class: 'dt-options', role: 'group', 'aria-label': 'Answers' }, q.options.map((text, k) => {
    const i = k + 1;
    const cls = reveal ? (i === q.key ? 'right' : i === mine ? 'wrong' : '') : i === mine ? 'picked' : '';
    const mark = reveal && i === q.key ? 'Test answer' : reveal && i === mine ? 'Your answer' : null;
    return h('button', { class: `dt-option ${cls}`, disabled: reveal, 'aria-pressed': String(i === mine), onclick: () => choose(i) },
      h('span', { class: 'dt-letter' }, LETTERS[k]), h('span', null, text), mark ? h('span', { class: 'dt-mark' }, mark) : null);
  }));
}

function explain(q) {
  const mine = state.answers[q.n];
  const ok = mine === q.key;
  return h('div', { class: `card fb ${ok ? 'ok' : q.disputed && mine ? 'warn' : 'bad'}`, role: 'status' },
    h('div', { class: 'fb-head' },
      h('span', { class: 'verdict' }, ok ? 'Matches the test' : mine ? 'Differs from the test' : 'Not answered'),
      q.disputed ? h('span', { class: 'badge rules' }, 'Disputed') : null),
    h('p', null, h('strong', null, `Test: ${q.options[q.key - 1]}. `), q.why),
    q.disputed ? h('p', null, h('strong', null, 'Disputed: '), q.disputed) : null);
}

function renderQuestion() {
  const q = QUESTIONS[state.at];
  const mine = state.answers[q.n];
  const reveal = state.mode === 'each' && !!mine;
  const left = TOTAL - answered();
  const nextLabel = !left ? 'See results' : mine ? 'Next' : 'Skip';
  return [
    h('div', { class: 'dt-progress' },
      h('div', { class: 'dt-count' }, h('strong', null, `Question ${q.n} of ${TOTAL}`), h('span', { class: 'muted small' }, `${answered()} answered`)),
      h('div', { class: 'dt-bar' }, h('i', { style: `width:${(100 * answered()) / TOTAL}%` }))),
    h('div', { class: 'card' }, spot(q), h('h2', { class: 'dt-ask' }, q.ask || 'What do you do?'), options(q, reveal)),
    reveal ? explain(q) : null,
    h('div', { class: 'dt-nav' },
      h('button', { disabled: state.at === 0, onclick: () => update({ at: state.at - 1 }) }, 'Back'),
      h('button', { class: `dt-next ${mine ? 'primary' : ''}`, disabled: !mine && left === 1, onclick: next }, nextLabel, ' ', h('kbd', null, 'Enter'))),
    h('details', { class: 'card dt-jump', open: confirming },
      h('summary', null, 'All questions'),
      h('div', { class: 'dt-dots' }, QUESTIONS.map((x, i) => h('button', {
        class: `${state.answers[x.n] ? 'done' : ''} ${i === state.at ? 'now' : ''}`,
        'aria-label': `Question ${x.n}${state.answers[x.n] ? ', answered' : ''}`,
        onclick: () => update({ at: i }) }, x.n))),
      left && confirming ? h('div', null, h('p', null, `Finish and see the answers? ${left} unanswered will count as misses.`),
        h('div', { class: 'dt-nav' }, h('button', { onclick: () => { confirming = false; render(); } }, 'Keep going'), h('button', { onclick: finish }, 'Finish')))
        : h('button', { class: 'link', onclick: left ? () => { confirming = true; render(); } : finish }, left ? 'Finish early' : 'See results')),
    h('button', { class: 'link', onclick: () => update({ view: 'start' }) }, 'Save and exit'),
  ];
}

// ---- start ----------------------------------------------------------------------

function renderStart() {
  const going = !state.finished && answered() > 0;
  const tests = state.history.filter((r) => r.mode === 'end');
  const best = tests.length ? Math.max(...tests.map((r) => r.right)) : null;
  return h('div', { class: 'card dt-start' },
    h('h2', null, 'How good is your live no-limit game?'),
    h('p', null, `The Donkey Test was a popular poker quiz around 2010. These ${TOTAL} questions are rebuilt from players' write-ups of it. Most are $5/$10 live cash spots, about 100bb deep.`),
    h('p', null, 'Take the reads literally: "tight" means tight. Your progress is saved in this browser.'),
    going ? h('button', { class: 'primary big', onclick: () => update({ view: 'question' }) }, `Continue (${answered()} of ${TOTAL} answered)`) : null,
    h('button', { class: going ? 'big' : 'primary big', onclick: () => begin('end') }, going ? 'Start over, answers at the end' : 'Take the test', going ? null : h('small', null, 'Answers at the end')),
    h('button', { class: 'big', onclick: () => begin('each') }, going ? 'Start over, answer after each question' : 'Practice', going ? null : h('small', null, 'Answer after each question')),
    state.finished ? h('button', { class: 'link', onclick: () => update({ view: 'results' }) }, 'Last results') : null,
    best !== null ? h('p', { class: 'muted small' }, `Best test score so far: ${best} of ${TOTAL}.`) : null);
}

// ---- results ----------------------------------------------------------------------

function renderResults() {
  const s = scoreTest(state.answers);
  const shown = QUESTIONS.filter((q) => filter === 'all' || (filter === 'missed' ? state.answers[q.n] !== q.key : q.disputed));
  const tab = (id, label) => h('button', { class: filter === id ? 'active' : '', onclick: () => { filter = id; render(); } }, label);
  return [
    h('div', { class: 'card' },
      h('div', { class: 'dt-score' }, h('span', { class: 'big-num' }, `${s.right} / ${s.total}`), h('span', { class: 'muted' }, `${Math.round((100 * s.right) / s.total)}% match the test's answers`)),
      s.answered < s.total ? h('p', null, `${s.total - s.answered} not answered.`) : null,
      s.missedDisputed ? h('p', null, `${s.missedDisputed} of your misses ${s.missedDisputed === 1 ? 'is on a question' : 'are on questions'} where strong players or modern play disagree with the test.`) : null,
      h('div', { class: 'dt-topics' }, s.topics.map((t) => h('div', null,
        h('span', null, t.topic), h('div', { class: 'dt-bar' }, h('i', { style: `width:${(100 * t.right) / t.total}%` })), h('strong', null, `${t.right}/${t.total}`)))),
      h('details', { class: 'small' }, h('summary', null, 'Where the answers come from'),
        h('p', null, 'The test never published its answers or how it turned them into a "Poker IQ", so there is no IQ here. The answers are from the ',
          h('a', { href: 'http://pokerbug.blogspot.com/p/donkey-test.html' }, 'pokerbug blog'),
          ', whose author scored 154, among the highest reported. On questions 24 and 32 we use the answer the author thought the test wanted. The explanations and "Disputed" notes are ours, partly from forum reviews; they are not solver output.')),
      h('div', { class: 'dt-nav' }, h('button', { onclick: () => update({ view: 'start' }) }, 'Take it again'))),
    h('div', { class: 'tabs dt-filter' }, tab('missed', `Missed (${s.missed.length})`), tab('disputed', 'Disputed'), tab('all', 'All')),
    shown.length ? shown.map((q) => h('details', { class: 'card dt-review' },
      h('summary', null,
        h('span', { class: `dt-tick ${state.answers[q.n] === q.key ? 'ok' : 'bad'}`, 'aria-label': state.answers[q.n] === q.key ? 'Match' : 'Miss' }, state.answers[q.n] === q.key ? '✓' : '✗'),
        h('strong', null, `${q.n}`),
        q.hero ? h('span', { class: 'dt-inline' }, cards(q.hero, 'sm')) : null,
        h('span', { class: 'dt-pick' }, state.answers[q.n] ? optionText(q, state.answers[q.n]) : 'Not answered'),
        q.disputed ? h('span', { class: 'badge rules' }, 'Disputed') : null),
      spot(q), q.ask ? h('p', null, h('strong', null, q.ask)) : null, options(q, true), explain(q)))
      : h('p', { class: 'card' }, 'Nothing here. You matched every one.'),
  ];
}

function render() {
  const view = state.view === 'results' ? renderResults() : state.view === 'question' ? renderQuestion() : renderStart();
  fill($('#donkey'), view);
}

document.addEventListener('keydown', (e) => {
  if (state.view !== 'question' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  const i = '1234567'.includes(k) ? Number(k) : LETTERS.toLowerCase().indexOf(k) + 1;
  if (k.length === 1 && i > 0) choose(i);
  else if (k === 'arrowleft' && state.at > 0) update({ at: state.at - 1 });
  else if (k === 'arrowright' && state.at < TOTAL - 1) update({ at: state.at + 1 });
  else if (k === 'enter' && !e.target.closest('button, a, summary')) next();
});

render();
