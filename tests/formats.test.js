// Game formats in the app: the solved charts of every format, how a hand being
// played finds its chart, sizes, antes, open-shoves, and grading by EV.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadCharts, lookup, chartFreqs, formatCharts, chartsIn, exploitCharts, targetProfile, profileFacts, adjustable, exploitFile, spotLabel, ACTIONS } from '../js/profiles.js';
import { FORMATS, POSITIONS } from '../js/formats.js';
import { createHand, advance, applyAction, getContext, nextActor } from '../js/engine.js';
import { targetRaise, BB } from '../js/sizing.js';
import { gradeDecision, adjustment, adjustmentText, evText, MIX_MIN, SMALL_MISTAKE_BB, SMALL_MISTAKE_POT, SMALL_MISTAKE_MAX } from '../js/grade.js';
import { EXPLOIT_PROFILES, profileStrategy, nodeContext, exploitSpot } from '../js/exploit.js';
import { buildTree, CLASSES } from '../js/preflop.js';
import { generateScenario, playPreflop, mulberry32, headsUpVillain, flopRanges } from '../js/scenario.js';
import { scenarioFacets, validateFacets } from '../js/taxonomy.js';
import { validateSpec, expandPlan } from '../js/spec.js';
import { sourceOf } from '../scripts/preflop.mjs';

loadCharts((f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const FILES = {};
const file = (id) => (FILES[id] ??= JSON.parse(fs.readFileSync(new URL(`../data/preflop/charts/${id}.json`, import.meta.url), 'utf8')));
let n = 0;
const test = (name, fn) => {
  try {
    fn();
    n++;
  } catch (e) {
    console.error(`FAIL ${name}\n`, e);
    process.exitCode = 1;
  }
};

const hand = (format) => createHand({ seatProfiles: Array(9).fill('pro'), button: 0, heroSeat: 0, rng: mulberry32(1), format, chartVersion: 4 });
// Play a line and return the context of the next player. steps: { UTG: 'raise', ... } per
// orbit; everyone not named folds until the last named seat has acted.
function at(format, ...orbits) {
  const s = hand(format);
  for (const steps of orbits) {
    const left = new Set(Object.keys(steps));
    while (left.size) {
      const i = nextActor(s);
      const act = steps[POSITIONS[i]] || 'fold';
      left.delete(POSITIONS[i]);
      applyAction(s, i, act, act === 'raise' ? targetRaise(getContext(s, i)).to : undefined);
    }
  }
  return getContext(s, nextActor(s));
}
const foldTo = (format, pos) => {
  const s = hand(format);
  for (let i = 0; POSITIONS[i] !== pos; i++) applyAction(s, i, 'fold');
  return getContext(s, POSITIONS.indexOf(pos));
};
// How far apart, in bb, the model leaves similar hands: 0.05 pot, its error. 43o and J9o were 0.6.
const ORDER_BB = 0.3;
const spot = (ctx) => lookup('pro', { ...ctx, chartVersion: 4 }).spot;

test('every format has charts whose mixes agree with their EVs', () => {
  for (const [id, f] of Object.entries(FORMATS)) {
    const charts = formatCharts(id);
    for (const pos of POSITIONS.slice(0, 8)) assert.ok(charts[`rfi.${pos}`]?.ev.AA, `${id} rfi.${pos}`);
    for (const c of Object.values(charts)) {
      assert.equal(c.solved, f.stack);
      assert.ok(!/undefined/.test(c.label) && c.label !== c.spot, c.label);
      for (const x of c.freq.values()) assert.ok(Math.abs(ACTIONS.reduce((s, a) => s + (x[a] || 0), 0) - 1) < 1e-6, `${id} ${c.spot}`);
      for (const [k, row] of Object.entries(c.ev || {})) {
        const x = chartFreqs(c, k);
        const best = Math.max(...row.filter((v) => v !== null));
        ['fold', 'call', 'raise', 'jam'].forEach((a, i) => {
          if (x[a] > 0) assert.ok(row[i] !== null && row[i] >= best - c.margin - 0.011 - file(id).evStep, `${id} ${c.spot} ${k} ${a}`);
        });
      }
    }
  }
});

// A best-response gain can look small while a whole seat is still wrong; an
// unfinished solve shows up here first, as a seat opening wider than the next one.
test('every seat opens at least as wide as the seat before it', () => {
  const combos = (k) => (k.length === 2 ? 6 : k[2] === 's' ? 4 : 12);
  for (const id of Object.keys(FORMATS)) {
    const charts = formatCharts(id);
    let before = 0;
    for (const p of POSITIONS.slice(0, 7)) {
      const c = charts[`rfi.${p}`];
      const share = Object.keys(c.ev).reduce((x, k) => x + combos(k) * (1 - (chartFreqs(c, k).fold || 0)), 0) / 1326;
      assert.ok(share > before - 0.005, `${id}: ${p} opens ${(100 * share).toFixed(1)}%, the seat before ${(100 * before).toFixed(1)}%`);
      before = share;
    }
  }
});

// Too few flop solves once had the BB call 43o against the BTN and fold J9o.
// Calls only: low suited connectors 3-bet as bluffs where higher ones fold.
test('no hand folds where a lower one with as wide a gap calls for a profit', () => {
  const R = '23456789TJQKA';
  const at = (k) => [R.indexOf(k[0]), R.indexOf(k[1])];
  for (const id of Object.keys(FORMATS)) {
    const wrong = [];
    for (const c of Object.values(formatCharts(id))) {
      if (!c.ev || !/^(rfi|vsOpen)\.[^.]+(\.[^.]+)?$/.test(c.spot)) continue;
      const hands = Object.keys(c.ev).filter((k) => k.length === 3);
      const gain = (k) => Math.max(...c.ev[k].slice(1).filter((x) => x !== null)) - c.ev[k][0];
      for (const hi of hands) for (const lo of hands) {
        const [[a, b], [x, y]] = [at(hi), at(lo)];
        if (hi[2] !== lo[2] || !(a > x && b > y && a - b <= x - y)) continue;
        if (chartFreqs(c, hi).fold > 0.9 && chartFreqs(c, lo).call > 0.5 && c.ev[lo][1] - c.ev[lo][0] - gain(hi) > ORDER_BB) wrong.push(`${c.spot} ${hi} < ${lo}`);
      }
    }
    assert.deepEqual(wrong, [], id);
  }
});

// Pairs that were pooled too little had 66 call a 3-bet where TT folded, by 5-8% of the pot.
// Hand by hand the model is only good to about SMALL_MISTAKE_POT, so smaller gaps pass.
test('no pair folds where a lower pair calls for more than the model can be off by', () => {
  const P = ['AA', 'KK', 'QQ', 'JJ', 'TT', '99', '88', '77', '66', '55', '44', '33', '22'];
  for (const id of Object.keys(FORMATS)) {
    for (const c of Object.values(formatCharts(id))) {
      if (!c.ev || !/^(vsOpen|vs3bet)\.[^.]+\.[^.]+$/.test(c.spot)) continue;
      const hands = P.filter((k) => c.ev[k]);
      hands.forEach((hi, i) => {
        if (chartFreqs(c, hi).fold < 0.9) return;
        const top = Math.max(...c.ev[hi].slice(1).filter((x) => x !== null)) - c.ev[hi][0];
        for (const lo of hands.slice(i + 1)) assert.ok(chartFreqs(c, lo).call < 0.5 || c.ev[lo][1] - c.ev[lo][0] - top < SMALL_MISTAKE_POT * (2 * c.bet + 1.5), `${id} ${c.spot} ${hi} folds, ${lo} calls`);
      });
    }
  }
});

test('a hand in play finds the chart of its exact line', () => {
  assert.equal(spot(foldTo('cash-100', 'CO')), 'rfi.CO');
  assert.equal(spot(at('cash-100', { CO: 'raise', BTN: 'fold', SB: 'fold' })), 'vsOpen.BB.CO');
  assert.equal(spot(at('mtt-100', { CO: 'raise', BTN: 'call', SB: 'fold' })), 'vsOpen.BB.CO.BTN');
  // Nothing measures 3-way pots: cash games keep the rule chart.
  const squeeze = lookup('pro', at('cash-100', { CO: 'raise', BTN: 'call', SB: 'fold' }));
  assert.ok(squeeze.spot === 'vsOpen.BB_late' && !squeeze.solved);
  assert.equal(spot(at('cash-100', { CO: 'raise', BTN: 'raise', SB: 'fold', BB: 'fold' })), 'vs3bet.CO.BTN');
  assert.equal(spot(at('cash-100', { CO: 'raise', BTN: 'raise' })), 'vs3bet.SB.CO.BTN');
  assert.equal(spot(at('cash-100', { CO: 'raise', BTN: 'raise', SB: 'fold', BB: 'fold' }, { CO: 'raise' })), 'vs4bet.BTN.CO');
  assert.equal(spot(at('cash-100', { SB: 'call' })), 'limped.BB.SB');
  assert.equal(spot(at('cash-100', { SB: 'call', BB: 'raise' })), 'vsLimpRaise.SB.BB');
  assert.equal(spotLabel('vsOpen.BB.CO.BTN'), 'BB vs CO open, BTN calls');
  assert.equal(spotLabel('vs3bet.BB.CO.BTN'), 'BB vs CO open, BTN 3-bet');
  // Limpers other than the SB are not solved: the rule charts answer.
  const limped = lookup('pro', at('live-100', { UTG: 'call' }));
  assert.ok(limped.spot === 'limped.EP' && !limped.solved);
  const over = lookup('pro', at('live-100', { UTG: 'call', CO: 'raise' }));
  assert.ok(over.spot === 'vsOpen.IP_late' && !over.solved, over.spot);
  assert.ok(chartsIn('cash-100', 'pro')['limped.EP'] && chartsIn('cash-100', 'pro')['vsOpen.BB.CO'].solved === 100);
});

test('sizes, antes and shoves follow the format', () => {
  const bb = (ctx) => targetRaise(ctx).to / BB;
  assert.equal(bb(foldTo('cash-100', 'CO')), 2.5);
  assert.equal(bb(at('cash-100', { CO: 'raise' })), 7.5); // BTN, in position
  assert.equal(bb(at('cash-100', { CO: 'raise', BTN: 'fold', SB: 'fold' })), 10.5);
  assert.equal(bb(foldTo('live-400', 'CO')), 5);
  assert.equal(bb(at('live-400', { CO: 'raise', BTN: 'raise', SB: 'fold', BB: 'fold' }, { CO: 'raise' })), 115);
  const mtt = foldTo('mtt-20', 'BTN');
  assert.equal(mtt.pot / BB, 2.5); // blinds and the ante
  assert.equal(targetRaise(mtt).formula, 'Open = 2bb');
  const jam = at('mtt-20', { BTN: 'jam', SB: 'fold' });
  assert.equal(spot(jam), 'vsOpenJam.BB.BTN');
  assert.deepEqual([jam.kind, jam.canRaise, jam.toCall / BB], ['vsAllin', false, 18]); // 20, less the blind and the ante
  // A shove where the charts have none (100bb) goes to the rule charts, not to the 2.5bb open's.
  assert.equal(spot(at('cash-100', { BTN: 'jam', SB: 'fold' })), 'vsAllin.cold');
  // A chart's sizes are the ones the table uses.
  for (const id of Object.keys(FORMATS)) {
    for (const ctx of [foldTo(id, 'CO'), at(id, { CO: 'raise', BTN: 'fold', SB: 'fold' }), at(id, { CO: 'raise', BTN: 'raise', SB: 'fold', BB: 'fold' })]) {
      const c = lookup('pro', ctx);
      assert.ok(Math.abs(c.to - targetRaise(ctx).to / BB) < 0.51 && Math.abs(c.bet - ctx.lastRaiseTo / BB) < 0.01, `${id} ${c.spot}: ${c.to} ${targetRaise(ctx).to / BB}`);
    }
  }
});

test('simulated hands of every format keep the chips and find charts', () => {
  for (const id of Object.keys(FORMATS)) {
    const rng = mulberry32(7);
    let solved = 0;
    let all = 0;
    for (let k = 0; k < 400; k++) {
      const s = createHand({ seatProfiles: Array(9).fill('pro'), button: k % 9, heroSeat: k % 7, rng, format: id, chartVersion: 4 });
      for (let ctx = advance(s, rng); ctx; ctx = advance(s, rng)) {
        const chart = lookup('pro', ctx);
        const f = chartFreqs(chart, s.players[s.heroIdx].key);
        const act = ACTIONS.filter((a) => f[a] > 0)[0];
        const g = gradeDecision(ctx, s.players[s.heroIdx].key, act === 'jam' ? 'raise' : act, act === 'jam' ? ctx.maxTo : act === 'raise' ? targetRaise(ctx).to : undefined);
        if (f[act] >= MIX_MIN) assert.ok(g.correct, `${id} ${chart.spot} ${s.players[s.heroIdx].key} ${act}`);
        // Cash games: an open with a caller has a rule chart (scripts/preflop.mjs#OPEN_AND_CALLER).
        if (ctx.kind !== 'vsOpen' || !ctx.callers) all++;
        if (chart.solved && (ctx.kind !== 'vsOpen' || !ctx.callers)) solved++;
        applyAction(s, s.heroIdx, act, targetRaise(ctx).to);
      }
      const paid = s.players.reduce((a, p) => a + (FORMATS[id].stack * BB - p.stack), 0);
      assert.ok(Math.abs(paid - s.pot) < 0.011, `${id}: ${paid} in, pot ${s.pot}`);
    }
    assert.ok(solved / all > 0.98, `${id}: ${solved} of ${all} decisions had a solved chart`);
  }
});

test('solved spots grade by EV loss', () => {
  const c = foldTo('live-100', 'UTG');
  const aa = gradeDecision(c, 'AA', 'fold');
  assert.ok(!aa.correct && aa.verdict === 'Mistake' && aa.best === 'raise');
  assert.equal(aa.loss, aa.ev.raise - aa.ev.fold);
  assert.match(evText(aa), /^Costs \d+\.\d\dbb \(\$\d+\.\d\d\) vs raise\.$/);
  assert.equal(evText(gradeDecision(c, 'AA', 'raise', 10)), null, 'nothing to say about a clear, correct open');
  const limp = gradeDecision(c, 'AA', 'call');
  assert.ok(!limp.correct && limp.loss === null && /Not part/.test(evText(limp)));
  // Every hand: correct exactly when within the margin, small mistakes up to SMALL_MISTAKE_BB.
  let ties = 0;
  for (const [k, row] of Object.entries(formatCharts('live-100')['rfi.UTG'].ev)) {
    const gap = Math.round((row[2] - row[0]) * 100) / 100;
    const fold = gradeDecision(c, k, 'fold');
    const open = gradeDecision(c, k, 'raise', 10);
    assert.equal(fold.correct, gap <= 0.05 + 1e-9, k);
    assert.equal(open.correct, gap >= -0.05 - 1e-9, k);
    if (fold.correct && open.correct) {
      ties++;
      for (const g of [fold, open]) {
        const text = evText(g) || '';
        assert.match(text, g.close ? (g.proActs[0] === 'fold' ? /^About break-even against Pros\. Fold in a raked game\.$/ : /^Within 0\.05bb/) : g.mixed ? /either is fine/ : /^$/);
        assert.equal(g.mixed, Math.min(g.freqs.fold, g.freqs.raise) >= MIX_MIN - 1e-9, 'mixed means Pro plays both');
      }
      assert.equal(open.close, open.freq < MIX_MIN - 1e-9);
    } else {
      assert.equal((fold.correct ? open : fold).verdict, Math.abs(gap) <= SMALL_MISTAKE_BB + 1e-9 ? 'Small mistake' : 'Mistake', k);
    }
  }
  assert.ok(ties > 0);
  // Facing a bet a small mistake may cost what the model can be off by: 4% of the pot after a call.
  const call = at('live-100', { UTG: 'raise' });
  const close = Object.keys(formatCharts('live-100')['vsOpen.UTG+1.UTG'].ev).map((k) => gradeDecision(call, k, 'call'));
  assert.ok(close.every((x) => Math.abs(x.small - 0.46) < 1e-9 && (x.correct || x.verdict === (x.loss <= x.small ? 'Small mistake' : 'Mistake'))));
  assert.ok(close.some((x) => /within the model's error \(0\.46bb here\)/.test(evText(x) || '')));
  assert.match(evText(gradeDecision(c, 'K5o', 'raise', 60)), /EV is for the \$10 size; yours was \$60\./);
  const g = gradeDecision({ ...c, chartVersion: 1 }, 'AA', 'fold');
  assert.ok(g.ev, 'grading uses the current charts even for a v1 replay');
});

test('folding a monster to an all-in is a mistake, and re-raising KK never is', () => {
  let folds = 0;
  let kings = 0;
  for (const id of ['cash-100', 'live-100', 'live-200']) {
    for (const opener of ['LJ', 'HJ', 'CO']) {
      const line = { [opener]: 'raise', BTN: 'raise', SB: 'fold', BB: 'fold' };
      const c = at(id, line);
      assert.equal(c.kind, 'vs3bet');
      const g = gradeDecision(c, 'KK', 'raise', targetRaise(c).to);
      assert.ok(g.correct, `${id} ${opener} KK`);
      if (g.slowplay) kings++;
      assert.ok(g.small <= SMALL_MISTAKE_MAX);
      assert.equal(gradeDecision(c, 'KK', 'fold').verdict, 'Mistake');
      const jam = at(id, line, { [opener]: 'raise', BTN: 'raise' });
      if (!jam.facingAllin) continue;
      const fold = gradeDecision(jam, 'KK', 'fold');
      if (fold.loss === null || fold.correct) continue; // off range, or break-even against so tight a shove
      assert.equal(fold.verdict, fold.loss > SMALL_MISTAKE_BB ? 'Mistake' : 'Small mistake', `${id} ${opener} KK vs all-in`);
      assert.ok(!/model/.test(evText(fold)));
      folds++;
    }
  }
  assert.ok(folds && kings, `${folds} ${kings}`);
});

test('EVs against an unusual size, or with a hand Pro never holds here, are flagged', () => {
  const c = at('live-100', { CO: 'raise' });
  assert.equal(gradeDecision(c, 'AA', 'fold').sizeFaced, null);
  const big = gradeDecision({ ...c, lastRaiseTo: 15, currentBet: 15, toCall: 15 }, 'AA', 'fold');
  assert.deepEqual(big.sizeFaced, { bb: 7.5, assumed: 5 });
  assert.match(evText(big), /Rough: solved against 5bb, not 7\.5bb, so play tighter/);
  assert.match(evText(gradeDecision({ ...c, lastRaiseTo: 15, currentBet: 15, toCall: 15 }, 'AA', 'raise', 60)), /^Rough/, 'also when the choice is right');
  const g = gradeDecision(at('live-100', { UTG: 'raise', BTN: 'raise', SB: 'fold', BB: 'fold' }), '72o', 'fold');
  assert.ok(g.offRange && g.correct && g.loss === null);
});

test('a shove is graded apart from the small raise where the chart has both', () => {
  const c = foldTo('mtt-20', 'SB');
  const chart = lookup('pro', c);
  assert.deepEqual(chart.acts, ['fold', 'call', 'raise', 'jam']);
  const jammer = Object.entries(chart.ev).find(([k]) => (chart.freq.get(k)?.jam || 0) > 0.9)[0];
  const g = gradeDecision(c, jammer, 'raise', c.maxTo);
  assert.ok(g.action === 'jam' && g.correct && g.sizing === null, jammer);
  assert.doesNotMatch(evText(gradeDecision(c, 'AA', 'fold')), /\$/, 'no dollars in a tournament');
});

test('sizes far from the solved ones are not graded as if they were', () => {
  const size = (format, bb) => gradeDecision(foldTo(format, 'CO'), 'AA', 'raise', bb * BB).sizing.grade;
  assert.deepEqual([2.5, 2.6, 2.7, 3].map((x) => size('cash-100', x)), ['exact', 'exact', 'close', 'off']);
  assert.deepEqual([5, 5.5, 7].map((x) => size('live-100', x)), ['exact', 'exact', 'off'], 'live is to the dollar');
  const shove = gradeDecision(foldTo('cash-100', 'CO'), 'AKs', 'raise', 100 * BB);
  assert.ok(!shove.correct && shove.verdict === 'Right play, far too big');
  assert.match(evText(shove), /^EV is for the 2\.5bb size; yours was 100bb\.$/);
  // Facing a raise nowhere near a solved size: no grade and no EV.
  const c = at('live-100', { CO: 'raise' });
  const g = gradeDecision({ ...c, lastRaiseTo: 30, currentBet: 30, toCall: 30 }, 'K7o', 'call');
  assert.ok(g.ungraded && g.loss === null && g.verdict === 'Not graded' && adjustment(c, 'K7o', g) === null);
  assert.match(evText(g), /^No chart for a raise to 15bb/);
});

test('a profile\'s numbers come from its charts', () => {
  const f = profileFacts('casual');
  assert.ok(f.open > 3 && f.open < 5 && f.limp > 40 && f.bet3 < 2, JSON.stringify(f));
  assert.ok(profileFacts('tilted').open > 40 && profileFacts('omc').limp === 0);
});

test('flop scenarios start from the format they are dealt in', () => {
  for (const format of ['live-100', 'live-400', 'cash-100', 'mtt-50']) {
    const scn = generateScenario({ format, pot: 'SRP', seed: 5 });
    assert.deepEqual([scn.format, scn.stackBB, scn.chartVersion], [format, FORMATS[format].stack, 4]);
    assert.deepEqual(validateFacets(scenarioFacets(scn)), []);
    const { s } = playPreflop(scn); // replays
    const v = headsUpVillain(s);
    assert.deepEqual([s.pot, s.players[v].cards], [scn.pot, scn.villain]);
    const r = flopRanges(s, v);
    assert.ok(r.heroInRange);
    // The ranges are the chart's: a player who only opened holds exactly the opening range.
    const opener = s.decisions.find((d) => d.action === 'raise');
    assert.ok(opener && Math.max(...(opener.idx === s.heroIdx ? r.hero : r.villain)) <= 1);
  }
  assert.throws(() => generateScenario({ format: 'bubble-20', seed: 1 }), /No flop scenarios/);
  assert.deepEqual(validateSpec({ pot: 'SRP', stackBB: 50, format: 'mtt-50', profile: 'pro', seed: 1 }), []);
  assert.ok(validateSpec({ pot: 'SRP', stackBB: 100, format: 'mtt-50', profile: 'pro', seed: 1 }).length);
  assert.ok(validateSpec({ pot: 'SRP', stackBB: 50, profile: 'pro', seed: 1 }).length);
  assert.equal(expandPlan({ name: 'x', specs: [{ pot: 'SRP', format: 'mtt-50' }] }).specs[0].stackBB, 50);
});

test('adjustments: the best response to a profile, next to the GTO play', () => {
  for (const id of Object.keys(FORMATS).filter(adjustable)) {
    for (const profile of EXPLOIT_PROFILES) {
      const meta = JSON.parse(fs.readFileSync(new URL(`../${exploitFile(id, profile)}`, import.meta.url), 'utf8'));
      assert.equal(meta.gto, sourceOf(id), `${id} ${profile}: built next to another solve, run scripts/preflop.mjs exploit`);
      const charts = exploitCharts(id, profile);
      for (const c of Object.values(charts)) {
        const gto = formatCharts(id)[c.spot];
        for (const [k, row] of Object.entries(c.ev)) {
          const f = chartFreqs(c, k);
          const best = Math.max(...row.filter((x) => x !== null));
          const cost = ['fold', 'call', 'raise', 'jam'].reduce((s, a, i) => s + (f[a] > 0 ? f[a] * (best - row[i]) : 0), 0);
          const mines = k.length === 2 && f.call === 1 && c.bet > 1 && best - row[0] <= c.margin + 0.03; // js/exploit.js#SET_MINE
          assert.ok(mines || cost <= c.margin + 0.03, `${id} ${profile} ${c.spot} ${k} gives up ${cost}`);
          if (gto) assert.ok(gto.ev[k], `${c.spot} ${k}: GTO gets here`);
        }
      }
    }
  }
  const folds = (p, s) => { let x = 0; for (const [k] of Object.entries(exploitCharts('live-100', p)[s].ev)) x += chartFreqs(exploitCharts('live-100', p)[s], k).fold; return x; };
  assert.ok(folds('omc', 'vsOpen.BTN.CO') > folds('tilted', 'vsOpen.BTN.CO') + 20, 'an OMC raise is folded to, a tilted one is not');
  // Which profile an adjustment is about.
  const table = (rest) => ['pro', ...Array(2).fill(rest), 'casual', ...Array(5).fill('casual')];
  const s = createHand({ seatProfiles: table('casual'), button: 0, heroSeat: 0, rng: mulberry32(1), format: 'live-100', chartVersion: 4 });
  applyAction(s, 0, 'call'); // seat 3 is UTG, a casual
  for (let i = 1; i < 6; i++) applyAction(s, i, 'fold');
  const c = getContext(s, 6);
  assert.equal(targetProfile({ ...c, behindProfiles: ['omc', 'omc'] }), null, 'a limper alone does not make the table');
  assert.equal(targetProfile(c), 'casual');
  const g = gradeDecision(c, 'AA', 'fold');
  const x = adjustment(c, 'AA', g);
  assert.deepEqual([x.profile, x.best, x.chart.spot], ['casual', 'raise', 'limped.BTN.1limp']);
  assert.equal(adjustmentText({ ...x, best: 'raise', gain: 1.234 }, { action: 'fold' }), 'raise (+1.23bb over yours)');
  // A pair is told to look for a set, though the model has the call losing.
  const mine = exploitCharts('live-200', 'casual')['vs3bet.UTG.BB'];
  assert.ok(chartFreqs(mine, 'QQ').call === 1 && mine.ev.QQ[0] > mine.ev.QQ[1]);
  assert.equal(adjustmentText({ ...x, best: 'call', gain: -10 }, { action: 'fold' }), 'call (cheap enough to try for a set)');
  assert.equal(adjustmentText({ ...x, best: 'raise' }, { action: 'raise' }), 'raise (yours)');
  assert.equal(adjustmentText({ ...x, best: 'raise', gain: null }, { action: 'call' }), 'raise', 'not "yours" for an action the chart does not have');
  assert.ok(x.gain > 1 && Math.abs(x.gain - (x.ev.raise - x.ev.fold)) < 0.011);
  assert.equal(targetProfile(foldTo('live-100', 'BTN')), null, 'nothing to adjust against Pros');
});

test('a profile in the tree plays its chart', () => {
  const tree = buildTree('live-100', { limpers: 3 });
  let node = tree.root;
  const limp = profileStrategy('casual', node);
  const h = (k) => CLASSES.indexOf(k);
  const at = (a) => node.actions.indexOf(a) * 169;
  assert.deepEqual([limp[at(1) + h('77')], limp[at(2) + h('AA')], limp[at(0) + h('72o')]], [1, 1, 1]);
  node = node.children[node.actions.indexOf(1)]; // UTG limps
  assert.deepEqual([nodeContext(node).kind, exploitSpot(node)], ['limped', 'limped.UTG+1.1limp']);
  node = node.children[node.actions.indexOf(2)];
  assert.deepEqual([nodeContext(node).kind, exploitSpot(node)], ['vsOpen', null]);
});

console.log(`${n} format tests passed`);
