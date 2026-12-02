// Mixed preflop strategies: weighted CSV cells, mix-in rules, chart versions,
// frequency sampling and frequency grading.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadRanges, lookup, allCharts, chartFreqs, pickAction, CHART_VERSION, MIX_IN_RAISE } from '../js/profiles.js';
import { parseWeightedRange } from '../js/cards.js';
import { gradeDecision, MIX_MIN } from '../js/grade.js';

const csv = fs.readFileSync(new URL('../data/ranges.csv', import.meta.url), 'utf8');
let n = 0;
const test = (name, fn) => { fn(); n++; };

test('weighted tokens', () => {
  const m = parseWeightedRange('AA A5s:0.4 A4s-A2s:0.25');
  assert.equal(m.get('AA'), 1);
  assert.equal(m.get('A5s'), 0.4);
  assert.equal(m.get('A3s'), 0.25);
  assert.throws(() => parseWeightedRange('AKs:1.5'));
});

test('a hand weighted in raise and call folds the rest; over 1 is rejected', () => {
  const head = 'profile,spot,raise,call,raise_or_call,raise_or_fold,call_or_fold\n';
  loadRanges(`${head}pro,rfi,AA A5s:0.3,A5s:0.5,,,\n`);
  const f = chartFreqs(allCharts().pro.rfi, 'A5s');
  assert.deepEqual([f.raise, f.call].map((x) => +x.toFixed(6)), [0.3, 0.5]);
  assert.ok(Math.abs(f.fold - 0.2) < 1e-9);
  assert.throws(() => loadRanges(`${head}pro,rfi,A5s:0.8,A5s:0.5,,,\n`));
  assert.throws(() => loadRanges(`${head}pro,rfi,A5s,,A5s,,\n`));
});

loadRanges(csv);
const ctx = (o) => ({ toCall: 2, canRaise: true, limpers: 0, callers: 0, ...o });

test('version 1 is the CSV as written; version 2 mixes the mix-ins', () => {
  const rfi = { kind: 'rfi', pos: 'UTG' };
  assert.deepEqual(chartFreqs(lookup('pro', { ...rfi, chartVersion: 1 }), 'A5s'), { raise: 1, call: 0, fold: 0 });
  const v2 = chartFreqs(lookup('pro', rfi), 'A5s');
  assert.equal(v2.raise, MIX_IN_RAISE);
  assert.equal(v2.fold, 1 - MIX_IN_RAISE);
  assert.equal(chartFreqs(lookup('pro', rfi), 'A9s').raise, 1, 'top of a run stays pure');
  assert.equal(CHART_VERSION, 2);
});

test('3-bet bluffs mix with the stronger hand\'s action; 4-bet bluffs fold the rest', () => {
  const btn = lookup('pro', ctx({ kind: 'vsOpen', pos: 'BTN', raiserPos: 'CO' }));
  assert.equal(btn.spot, 'vsOpen.BTN.CO');
  assert.deepEqual(chartFreqs(btn, 'A8s'), { raise: 0.5, call: 0.5, fold: 0 }, 'A9s flats, so A8s 3-bets or flats');
  assert.equal(chartFreqs(btn, 'AKs').raise, 1);
  const co = lookup('pro', ctx({ kind: 'vs3bet', pos: 'CO', raiserPos: 'BTN', wasOpener: true, cleanHeadsUp: true }));
  assert.equal(co.spot, 'vs3bet.CO.BTN');
  assert.deepEqual(chartFreqs(co, 'A4s'), { raise: 0.5, call: 0, fold: 0.5 });
  const sb = allCharts().pro['vs3bet.SB.BB'];
  assert.equal(chartFreqs(sb, 'QQ').raise, 1, 'SB vs BB trap charts are left alone');
});

test('pairs mix only JJ-99 in position vs a 3-bet; other profiles never mix', () => {
  const POST = ['SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN'];
  for (const [id, c] of Object.entries(allCharts().pro)) {
    const [kind, pos, vs] = id.split('.');
    const ip = kind === 'vs3bet' && vs && POST.indexOf(pos) > POST.indexOf(vs);
    for (const [k, f] of c.freq) {
      if (k.length !== 2) continue;
      const v1 = chartFreqs(allCharts(1).pro[id], k);
      if (ip && ['JJ', 'TT', '99'].includes(k) && v1.raise === 1) assert.deepEqual(f, { raise: 0.5, call: 0.5, fold: 0 }, `${id} ${k}`);
      else assert.deepEqual(f, v1, `${id} ${k}`);
    }
  }
  const bb = allCharts().pro['vsOpen.BB.BTN'];
  assert.equal(chartFreqs(bb, 'K2o').fold, 0.5, 'junk 3-bet bluffs fold the rest, not flat');
  const co = allCharts().pro['vsOpen.CO.HJ'];
  assert.equal(chartFreqs(co, 'A2s').fold, 0.5, 'no cold-call with A2s because ATs flats');
  assert.equal(allCharts().tilted, allCharts(1).tilted);
});

test('pickAction matches the old even split exactly', () => {
  for (let i = 0; i < 1000; i++) {
    const u = i / 1000;
    assert.equal(pickAction({ raise: 0.5, call: 0.5, fold: 0 }, u), ['raise', 'call'][Math.floor(u * 2)]);
    assert.equal(pickAction({ raise: 0, call: 0.5, fold: 0.5 }, u), ['call', 'fold'][Math.floor(u * 2)]);
  }
  assert.equal(pickAction({ raise: 0.3, call: 0, fold: 0.7 }, 0.29), 'raise');
  assert.equal(pickAction({ raise: 0.3, call: 0, fold: 0.7 }, 0.31), 'fold');
});

test('grading accepts any action the mix takes at least MIX_MIN', () => {
  const c = ctx({ kind: 'rfi', pos: 'UTG', toCall: 2, level: 1, lastRaiseTo: 2, currentBet: 2, minRaiseTo: 4, maxTo: 200, stack: 200, pot: 3 });
  for (const a of ['raise', 'fold']) {
    const g = gradeDecision(c, 'A5s', a, 6);
    assert.ok(g.correct && g.mixed, a);
    assert.equal(g.freq, 0.5);
  }
  assert.equal(gradeDecision(c, 'A5s', 'call').correct, false);
  const g = gradeDecision({ ...c, chartVersion: 1 }, 'A5s', 'fold');
  assert.ok(g.correct, 'grading uses the current charts even for a v1 replay');
  assert.ok(MIX_MIN > 0 && MIX_MIN < 0.5);
});

console.log(`${n} mixed-range tests passed`);

// Mixing never adds or drops a hand: every chart plays the same hands as written.
for (const [p, charts] of Object.entries(allCharts())) {
  for (const [id, c] of Object.entries(charts)) {
    const v1 = allCharts(1)[p][id];
    assert.deepEqual([...c.freq.keys()].sort(), [...v1.freq.keys()].sort(), `${p} ${id}`);
    for (const [k, f] of c.freq) assert.ok(f.raise + f.call > 0, `${p} ${id} ${k} still played`);
  }
}
