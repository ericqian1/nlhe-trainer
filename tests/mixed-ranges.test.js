// Mixed preflop strategies: weighted CSV cells, mix-in rules, chart versions,
// the solved charts, frequency sampling, and grading by frequency and EV.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadRanges, loadCharts, lookup, allCharts, chartFreqs, pickAction, CHART_VERSION, MIX_IN_RAISE } from '../js/profiles.js';
import { parseWeightedRange } from '../js/cards.js';
import { gradeDecision, evText, MIX_MIN, SMALL_MISTAKE_BB } from '../js/grade.js';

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

loadCharts((f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const ctx = (o) => ({ toCall: 2, canRaise: true, limpers: 0, callers: 0, ...o });
const v2ctx = (o) => ctx({ chartVersion: 2, ...o });

test('version 1 is the CSV as written; version 2 mixes the mix-ins', () => {
  const rfi = { kind: 'rfi', pos: 'UTG' };
  assert.deepEqual(chartFreqs(lookup('pro', { ...rfi, chartVersion: 1 }), 'A5s'), { raise: 1, call: 0, fold: 0 });
  const v2 = chartFreqs(lookup('pro', { ...rfi, chartVersion: 2 }), 'A5s');
  assert.equal(v2.raise, MIX_IN_RAISE);
  assert.equal(v2.fold, 1 - MIX_IN_RAISE);
  assert.equal(chartFreqs(lookup('pro', { ...rfi, chartVersion: 2 }), 'A9s').raise, 1, 'top of a run stays pure');
  assert.equal(CHART_VERSION, 3);
});

test('3-bet bluffs mix with the stronger hand\'s action; 4-bet bluffs fold the rest', () => {
  const btn = lookup('pro', v2ctx({ kind: 'vsOpen', pos: 'BTN', raiserPos: 'CO' }));
  assert.equal(btn.spot, 'vsOpen.BTN.CO');
  assert.deepEqual(chartFreqs(btn, 'A8s'), { raise: 0.5, call: 0.5, fold: 0 }, 'A9s flats, so A8s 3-bets or flats');
  assert.equal(chartFreqs(btn, 'AKs').raise, 1);
  const co = lookup('pro', v2ctx({ kind: 'vs3bet', pos: 'CO', raiserPos: 'BTN', wasOpener: true, cleanHeadsUp: true }));
  assert.equal(co.spot, 'vs3bet.CO.BTN');
  assert.deepEqual(chartFreqs(co, 'A4s'), { raise: 0.5, call: 0, fold: 0.5 });
  const sb = allCharts(2).pro['vs3bet.SB.BB'];
  assert.equal(chartFreqs(sb, 'QQ').raise, 1, 'SB vs BB trap charts are left alone');
});

test('pairs mix only JJ-99 in position vs a 3-bet; other profiles never mix', () => {
  const POST = ['SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN'];
  for (const [id, c] of Object.entries(allCharts(2).pro)) {
    const [kind, pos, vs] = id.split('.');
    const ip = kind === 'vs3bet' && vs && POST.indexOf(pos) > POST.indexOf(vs);
    for (const [k, f] of c.freq) {
      if (k.length !== 2) continue;
      const v1 = chartFreqs(allCharts(1).pro[id], k);
      if (ip && ['JJ', 'TT', '99'].includes(k) && v1.raise === 1) assert.deepEqual(f, { raise: 0.5, call: 0.5, fold: 0 }, `${id} ${k}`);
      else assert.deepEqual(f, v1, `${id} ${k}`);
    }
  }
  const bb = allCharts(2).pro['vsOpen.BB.BTN'];
  assert.equal(chartFreqs(bb, 'K2o').fold, 0.5, 'junk 3-bet bluffs fold the rest, not flat');
  const co = allCharts(2).pro['vsOpen.CO.HJ'];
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

test('solved charts: first-in and heads-up spots only, 100bb and 200bb', () => {
  for (const deep of [false, true]) {
    const pro = allCharts(3, deep).pro;
    const rules = allCharts(2, deep).pro;
    const depth = deep ? 200 : 100;
    for (const id of ['rfi.UTG', 'rfi.SB', 'vsOpen.BTN.CO', 'vsOpen.BB.BTN', 'vs3bet.CO.BTN', 'vsLimpRaise.SB.BB', 'limped.BB.SB']) {
      assert.equal(pro[id].solved, depth, id);
      assert.ok(pro[id].ev.AA, id);
    }
    for (const id of ['vsOpen.IP_late', 'vsOpen.BB_late', 'vs3bet.invested', 'vs3bet.cold', 'limped.LP', 'vsAllin.invested', 'vs4bet.cold']) {
      assert.ok(!pro[id].solved, id);
      assert.deepEqual(pro[id].freq, rules[id].freq, id);
    }
    // The charts and the EVs agree: no hand takes an action outside the margin.
    for (const c of Object.values(pro).filter((x) => x.ev)) {
      for (const [k, row] of Object.entries(c.ev)) {
        const f = chartFreqs(c, k);
        const best = Math.max(...row.filter((x) => x !== null));
        ['fold', 'call', 'raise'].forEach((a, x) => {
          if (f[a] > 0.011) assert.ok(row[x] !== null && row[x] >= best - c.margin - 1e-9, `${depth} ${c.spot} ${k} ${a}`);
        });
      }
    }
  }
  assert.equal(allCharts(3, true).tilted, allCharts(3).tilted);
});

test('the loose call of a shove is only used after our 4-bet', () => {
  const shove = { kind: 'vsAllin', pos: 'BTN', raiserPos: 'BB', invested: true, canRaise: false };
  const after4 = lookup('pro', ctx({ ...shove, level: 5 }));
  assert.equal(after4.spot, 'vsAllin.vs5bet');
  assert.ok(chartFreqs(after4, 'TT').call === 1);
  assert.equal(lookup('pro', ctx({ ...shove, level: 3 })).spot, 'vsAllin.invested');
  assert.equal(lookup('pro', ctx({ ...shove, level: 5, chartVersion: 2 })).spot, 'vsAllin.invested');
});

const base = { level: 1, lastRaiseTo: 2, currentBet: 2, minRaiseTo: 4, maxTo: 200, stack: 200, pot: 3 };

test('solved spots grade by EV loss', () => {
  const c = ctx({ ...base, kind: 'rfi', pos: 'UTG' });
  const aa = gradeDecision(c, 'AA', 'fold');
  assert.ok(!aa.correct && aa.verdict === 'Mistake' && aa.best === 'raise');
  assert.equal(aa.loss, aa.ev.raise - aa.ev.fold);
  assert.match(evText(aa), /^Costs \d+\.\d\dbb \(\$\d+\.\d\d\) vs raise\.$/);
  assert.equal(evText(gradeDecision(c, 'AA', 'raise', 10)), null, 'nothing to say about a clear, correct open');
  const limp = gradeDecision(c, 'AA', 'call');
  assert.ok(!limp.correct && limp.loss === null && /Not part/.test(evText(limp)));
  // Every hand: correct exactly when within the margin, small mistakes up to SMALL_MISTAKE_BB.
  let ties = 0;
  for (const [k, row] of Object.entries(allCharts().pro['rfi.UTG'].ev)) {
    const gap = Math.round((row[2] - row[0]) * 100) / 100;
    const fold = gradeDecision(c, k, 'fold');
    const open = gradeDecision(c, k, 'raise', 10);
    assert.equal(fold.correct, gap <= 0.05 + 1e-9, k);
    assert.equal(open.correct, gap >= -0.05 - 1e-9, k);
    if (fold.correct && open.correct) {
      ties++;
      for (const g of [fold, open]) {
        const text = evText(g) || '';
        assert.match(text, g.close ? (g.proActs[0] === 'fold' ? /^Break-even at best/ : /^Within 0\.05bb/) : g.mixed ? /either is fine/ : /^$/);
        assert.equal(g.mixed, Math.min(g.freqs.fold, g.freqs.raise) >= MIX_MIN - 1e-9, 'mixed means Pro plays both');
      }
      assert.equal(open.close, open.freq < MIX_MIN - 1e-9);
    } else {
      assert.equal((fold.correct ? open : fold).verdict, Math.abs(gap) <= SMALL_MISTAKE_BB + 1e-9 ? 'Small mistake' : 'Mistake', k);
    }
  }
  assert.ok(ties > 0);
  assert.match(evText(gradeDecision(c, 'K5o', 'raise', 60)), /EV is for the \$10 size; yours was \$60\./);
  const g = gradeDecision({ ...c, chartVersion: 1 }, 'AA', 'fold');
  assert.ok(g.ev, 'grading uses the current charts even for a v1 replay');
});

test('EVs against an unusual size, or with a hand Pro never holds here, are flagged', () => {
  const c = ctx({ ...base, kind: 'vsOpen', level: 2, pos: 'BTN', raiserPos: 'CO', lastRaiseTo: 10, currentBet: 10, toCall: 10, minRaiseTo: 18, pot: 13 });
  assert.equal(gradeDecision(c, 'AA', 'fold').sizeFaced, null);
  const big = gradeDecision({ ...c, lastRaiseTo: 15, currentBet: 15, toCall: 15 }, 'AA', 'fold');
  assert.deepEqual(big.sizeFaced, { bb: 7.5, assumed: 5 });
  assert.match(evText(big), /Rough: solved against 5bb, not 7\.5bb, so play tighter/);
  assert.match(evText(gradeDecision({ ...c, lastRaiseTo: 15, currentBet: 15, toCall: 15 }, 'AA', 'raise', 60)), /^Rough/, 'also when the choice is right');
  const four = (to) => gradeDecision({ ...c, kind: 'vs4bet', level: 4, pos: 'BTN', raiserPos: 'BB', invested: true, maxTo: 400, lastRaiseTo: to, currentBet: to, toCall: to - 40 }, 'QQ', 'call');
  assert.equal(evText(four(100)), null);
  assert.match(evText(four(210)), /solved against 50bb, not 105bb/, 'also in a spot without EVs');
  const g = gradeDecision(ctx({ ...base, kind: 'vs3bet', level: 3, pos: 'UTG', raiserPos: 'BTN', wasOpener: true, cleanHeadsUp: true, invested: true, lastRaiseTo: 40, currentBet: 40, toCall: 30, minRaiseTo: 70, pot: 53 }), '72o', 'fold');
  assert.ok(g.offRange && g.correct && g.loss === null);
});

test('rule-based spots grade by frequency: any action taken at least MIX_MIN', () => {
  const c = ctx({ ...base, kind: 'vsOpen', level: 2, pos: 'BTN', raiserPos: 'CO', callers: 1, lastRaiseTo: 10, currentBet: 10, toCall: 10, minRaiseTo: 18, pot: 23 });
  const chart = allCharts().pro['vsOpen.IP_late'];
  const [key, f] = [...chart.freq].find(([, x]) => x.raise >= MIX_MIN && x.raise < 1);
  for (const a of ['raise', 'call', 'fold']) {
    const g = gradeDecision(c, key, a, 50);
    assert.equal(g.correct, f[a] >= MIX_MIN, `${key} ${a}`);
    assert.ok(g.ev === null && evText(g) === null);
  }
  assert.ok(MIX_MIN > 0 && MIX_MIN < 0.5);
});

console.log(`${n} mixed-range tests passed`);

// Mixing never adds or drops a hand: every chart plays the same hands as written.
for (const [p, charts] of Object.entries(allCharts(2))) {
  for (const [id, c] of Object.entries(charts)) {
    const v1 = allCharts(1)[p][id];
    assert.deepEqual([...c.freq.keys()].sort(), [...v1.freq.keys()].sort(), `${p} ${id}`);
    for (const [k, f] of c.freq) assert.ok(f.raise + f.call > 0, `${p} ${id} ${k} still played`);
  }
}
