// Scenario generator and postflop drill checks (plain Node): `npm test`.
import assert from 'assert';
import fs from 'fs';
import { loadCharts, lookup } from '../js/profiles.js';
import { createHand, advance, getContext } from '../js/engine.js';
import { generateScenario, textureTags, playPreflop, headsUpVillain, flopRanges, mulberry32 } from '../js/scenario.js';
import { comboOf, rangeStrength, COMBOS, idToCard, cardToId } from '../js/solver.js';
import { solveSpot, loadSolution, comboStrategy } from '../js/bank.js';
import { skew } from '../js/tendencies.js';
import { evaluate } from '../js/equity.js';
import { Drill, gradeFor, RARE } from '../js/drill.js';
import { BB } from '../js/sizing.js';

loadCharts((f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

let passed = 0;
const pending = [];
function test(name, fn) {
  const done = (e) => {
    if (e) {
      console.error(`FAIL ${name}\n`, e);
      process.exitCode = 1;
    } else passed++;
  };
  try {
    const r = fn();
    if (r && r.then) pending.push(r.then(() => done(), done));
    else done();
  } catch (e) {
    done(e);
  }
}

test('scenarios are deterministic for a seed', () => {
  const a = generateScenario({ profile: 'pro', pot: '3BP', seed: 7 });
  const b = generateScenario({ profile: 'pro', pot: '3BP', seed: 7 });
  assert.deepStrictEqual(a, b);
  assert.strictEqual(a.potType, '3BP');
  assert.strictEqual(new Set([...a.hero, ...a.villain, ...a.board]).size, 9, 'no card dealt twice');
});

test('generator honours the filters', () => {
  for (const [pot, heroIP, texture, stackBB] of [['SRP', true, 'monotone', 100], ['3BP', false, 'paired', 200], ['4BP', null, 'wet', 100]]) {
    const s = generateScenario({ profile: 'pro', pot, heroIP, texture, stackBB, seed: 11 });
    assert.strictEqual(s.potType, pot);
    if (heroIP !== null) assert.strictEqual(s.heroIP, heroIP);
    assert.ok(s.tags.includes(texture), `${texture} in ${s.tags}`);
    assert.ok(s.tags.includes(`${stackBB}bb`));
    assert.strictEqual(s.stacks.hero + (stackBB * BB - s.stacks.hero), stackBB * BB);
  }
});

test('texture tags', () => {
  const has = (flop, ...tags) => tags.every((t) => textureTags(flop).includes(t));
  assert.ok(has(['Kh', '7h', '2h'], 'monotone'));
  assert.ok(has(['Ks', '7d', '7c'], 'paired', 'rainbow'));
  assert.ok(has(['9h', '8h', '7c'], 'two-tone', 'connected', 'wet'));
  assert.ok(has(['Ks', '7d', '2c'], 'dry', 'rainbow'));
  assert.ok(!textureTags(['Ks', '7d', '2c']).includes('wet'));
});

test('the villain hand is inside the range the solver gets', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const scn = generateScenario({ profile: ['pro', 'casual', 'omc', 'tilted'][seed % 4], seed });
    const { s } = playPreflop(scn);
    const v = headsUpVillain(s);
    const r = flopRanges(s, v);
    assert.ok(r.villain[comboOf(scn.villain[0], scn.villain[1])] > 0);
    assert.ok(r.hero[comboOf(scn.hero[0], scn.hero[1])] > 0);
  }
});

test('rule-adjusted 200bb charts (version 2) flat more hands than 100bb', () => {
  // A deep and a 100bb hand facing the same open give the same context apart from `deep`.
  const s = createHand({ button: 0, heroSeat: 5, seatProfiles: Array(9).fill('pro'), rng: mulberry32(3), stack: 400 });
  advance(s);
  const ctx = { ...getContext(s, s.toAct), chartVersion: 2 };
  assert.ok(ctx.deep);
  const deep = lookup('pro', ctx);
  const shallow = lookup('pro', { ...ctx, deep: false });
  const calls = (c) => [...c.map.values()].filter((a) => a.includes('call')).length;
  assert.ok(calls(deep) >= calls(shallow), 'deep chart never flats less');
  if (calls(shallow) > 0) assert.ok(deep.map.get('22')?.includes('call'), 'small pairs flat deep');
});

test('rule-adjusted 200bb (version 2): bluff 4-bets stay raise-or-fold, no OOP gapper flats vs a 3-bet', () => {
  const ctx = (pos, raiserPos) => ({ kind: 'vs3bet', pos, raiserPos, wasOpener: true, limpers: 0, cleanHeadsUp: true, deep: true, chartVersion: 2 });
  const btn = lookup('pro', ctx('BTN', 'SB'));
  for (const k of ['Q7s', 'J7s', 'K9o', 'QTo']) if (btn.map.has(k)) assert.ok(!btn.map.get(k).includes('call'), `${k} vs SB 3-bet`);
  assert.ok(btn.map.get('QQ').includes('call'), 'QQ may flat deep');
  const co = lookup('pro', ctx('CO', 'BTN'));
  for (const k of ['KJo', 'ATo']) if (co.map.has(k)) assert.ok(!co.map.get(k).includes('call'), `${k} OOP vs BTN 3-bet`);
  const utg = lookup('pro', ctx('UTG', 'BTN'));
  for (const k of ['64s', '75s', '22']) assert.ok(!(utg.map.get(k) || []).includes('call'), `UTG flats ${k} vs BTN 3-bet`);
});

test('a fold returns the uncalled bet before the pot is shown', () => {
  const d = Object.create(Drill.prototype);
  Object.assign(d, { heroP: 0, villainP: 1, sol: { pot: 113, stack: 350 }, invested: { hero: 50, villain: 50 }, scn: { board: [] }, street: 0 });
  d.finish({ folder: 1, c: [350, 0] });
  assert.strictEqual(d.result.pot, 113);
  assert.strictEqual(d.result.net, 63);
});

test('hand log uses "you" verbs for the hero', () => {
  const d = Object.create(Drill.prototype);
  Object.assign(d, { heroP: 0, log: [], street: 0 });
  const n = { t: ['check', 'bet', 'allin'], to: [0, 50, 350], base: 0 };
  d.logAction(0, n, 0);
  d.logAction(0, n, 2);
  d.logAction(1, n, 1);
  assert.deepStrictEqual(d.log.map((e) => e.text), ['check', 'go all-in for $350', 'bets $50']);
});

test('grades scale with the pot', () => {
  assert.strictEqual(gradeFor(0.1, 100), 'Best');
  assert.strictEqual(gradeFor(2, 100), 'Good');
  assert.strictEqual(gradeFor(5, 100), 'Inaccuracy');
  assert.strictEqual(gradeFor(20, 100), 'Mistake');
});

// A cheap 4-bet pot played to the end with live turn/river solves.
test('a drill plays to the end and conserves money', async () => {
  const scn = generateScenario({ profile: 'pro', pot: '4BP', seed: 5 });
  const { s } = playPreflop(scn);
  const v = headsUpVillain(s);
  const r = flopRanges(s, v);
  const heroP = scn.heroIP ? 1 : 0;
  const spot = { board: scn.board.slice(0, 3), nextCards: [scn.board[3]], pot: scn.pot, stack: Math.min(scn.stacks.hero, scn.stacks.villain), ranges: heroP === 0 ? [r.hero, r.villain] : [r.villain, r.hero], heroP, profile: scn.profile, heroCards: scn.hero, villainCards: scn.villain };
  const opts = { target: 0.02, maxIterations: 60 };
  const { out } = solveSpot(spot, opts);
  assert.ok(out.exploitability < 0.05);
  const live = async (sp) => solveSpot(sp, opts).out;
  const start = scn.stackBB * BB;
  const dead = scn.pot - (start - scn.stacks.hero) - (start - scn.stacks.villain);
  const rng = mulberry32(9);
  const d = new Drill(scn, out, { solve: live, rng });
  for (let k = 0; k < 40 && !d.over; k++) {
    if (d.heroToAct()) {
      const opts = d.options();
      assert.ok(opts.length >= 2);
      await d.heroAct(opts[Math.floor(rng() * opts.length)]);
    } else await d.advance();
  }
  assert.ok(d.over, 'hand finished');
  assert.ok(d.decisions.length >= 1);
  for (const x of d.decisions) assert.ok(Number.isFinite(x.loss ?? 0));
  const { pot, net, heroWins } = d.result;
  close(pot, d.invested.hero + d.invested.villain + dead, 1e-6, 'pot = contributions + dead money');
  close(net, heroWins * pot - d.invested.hero, 1e-9, 'net');
  assert.ok(d.invested.hero <= start + 1e-9 && d.invested.villain <= start + 1e-9, 'nobody invests more than their stack');
});

test('an off-solution size on the turn re-solves and is played', async () => {
  // A stored hand (generated on chart version 3), so that new charts don't change what the
  // drill gets to see. AKo in the BB, 3-bet pot vs CO.
  const scn = {
    version: 1, seed: 844154886, button: 6, heroSeat: 8, seatProfiles: Array(9).fill('pro'), stackBB: 100, heroLine: [{ action: 'raise', raiseTo: 40 }],
    chartVersion: 3, profile: 'pro', heroIdx: 8, villainIdx: 5, heroIP: false, potType: '3BP', hero: ['Ks', 'Ah'], villain: ['Qd', 'Ad'],
    board: ['Th', 'As', '5s', 'Qc', 'Kd'], pot: 81, stacks: { hero: 160, villain: 160 },
  };
  const { s } = playPreflop(scn);
  const r = flopRanges(s, headsUpVillain(s));
  const heroP = scn.heroIP ? 1 : 0;
  const spot = { board: scn.board.slice(0, 3), nextCards: [scn.board[3]], pot: scn.pot, stack: Math.min(scn.stacks.hero, scn.stacks.villain), ranges: heroP === 0 ? [r.hero, r.villain] : [r.villain, r.hero], heroP, profile: scn.profile, heroCards: scn.hero, villainCards: scn.villain };
  const opts = { target: 0.05, maxIterations: 25 };
  const { out } = solveSpot(spot, opts);
  const live = async (sp) => solveSpot(sp, opts).out;
  let resolvedOnTurn = 0;
  for (let seed = 1; seed <= 12 && !resolvedOnTurn; seed++) {
    const d = new Drill(scn, out, { solve: live, rng: mulberry32(seed) });
    for (let k = 0; k < 40 && !d.over; k++) {
      if (!d.heroToAct()) { await d.advance(); continue; }
      const o = d.options();
      // Flop: keep the hand going, on the solution's path (off it, the turn is solved again
      // before the hero acts). Turn: pick a size the solution lacks.
      const off = d.street === 1 && d.street !== d.solStreet ? o.find((x) => x.idx < 0) : null;
      const probs = d.heroView().probs;
      const usual = o.filter((x) => x.idx >= 0 && x.kind !== 'fold').reduce((x, y) => (probs[y.idx] > probs[x.idx] ? y : x));
      await d.heroAct(off || usual);
      if (off) {
        resolvedOnTurn++;
        assert.strictEqual(d.decisions.at(-1).view.sol, d.sol, 'feedback shows the re-solved node');
      }
    }
  }
  assert.ok(resolvedOnTurn > 0, 'reached a turn re-solve');
});

// The river answer vs a profile must be a best response to the range that profile really
// arrives with, not to the solution's. Checked by brute force: a call's EV over folding,
// counted hand by hand against the villain's own range and betting frequencies.
test('river vs-profile EVs use the range the profile really has', async () => {
  const cards = (k) => COMBOS[k].map((c) => idToCard(c));
  let checked = 0;
  const dir = new URL('../data/bank/', import.meta.url);
  const bank = JSON.parse(fs.readFileSync(new URL('index.json', dir), 'utf8')).scenarios.filter((e) => /^3BP/.test(e.file));
  const opts = { target: 0.02, maxIterations: 60 };
  for (const profile of ['casual', 'omc', 'tilted']) {
    let faced = 0;
    for (const entry of bank.filter((e) => e.profile === profile)) {
      if (!faced) faced = await playFile(profile, JSON.parse(fs.readFileSync(new URL(entry.file, dir), 'utf8')));
    }
    assert.ok(faced, `${profile} was faced on the river`);
  }
  async function playFile(profile, data) {
    const flop = loadSolution(data.flop);
    const heroP = flop.heroP;
    const V = 1 - heroP;
    const ranges = flop.weights.map((w, p) => {
      const r = new Float64Array(1326);
      flop.hands[p].forEach((k, i) => (r[k] = w[i]));
      return r;
    });
    const strength = [0, 1].map((k) => rangeStrength(flop.board, ranges, V, data.scenario.board.slice(0, 3 + k)));
    // Give the villain its strongest hand on the turn, so that it bets the river often enough.
    const taken = [...data.scenario.hero, ...data.scenario.board];
    const held = [...flop.hands[V]].filter((k, i) => flop.weights[V][i] > 0.1 && !cards(k).some((c) => taken.includes(c)))
      .reduce((x, k) => (strength[1][k] > strength[1][x] ? k : x));
    const scn = { ...data.scenario, villain: cards(held) };
    const out = { ...data.flop, vs: strength.map((st) => st[held]) };
    let faced = 0;
    for (let seed = 1; seed <= 6 && !faced; seed++) {
      const sent = [];
      const d = new Drill(scn, out, { solve: async (sp) => { sent.push(sp); return solveSpot(sp, opts).out; }, rng: mulberry32(seed) });
      // Follow the villain's range by hand, with skew() on each of its actions.
      const own = flop.weights[V].slice();
      let atTurn = null; // the same, as the turn starts
      const apply = d.apply.bind(d);
      d.apply = (a) => {
        const n = d.current;
        if (d.street === 1) atTurn ||= own.slice();
        if (d.sol.board.length === 3 && n.p === V) {
          flop.hands[V].forEach((k, i) => {
            own[i] *= Math.max(1e-4, skew(profile, n.t, comboStrategy(d.sol, n, k), strength[d.street][k], n.locked)[a]);
          });
        }
        return apply(a);
      };
      await d.advance();
      for (let k = 0; k < 12 && !d.over; k++) {
        const o = d.options();
        const pick = o.find((x) => x.kind === 'check' || x.kind === 'call');
        const facing = d.street === 2 && pick.kind === 'call';
        const at = { vreach: d.vreach, hands: d.sol.hands[V], pot: d.potNow, node: d.current, board: d.board };
        await d.heroAct(pick);
        if (!facing) continue;
        faced++;
        const x = d.decisions.at(-1);
        const price = at.node.c[V] - at.node.c[heroP];
        const score = (h) => evaluate([...h, ...at.board].map(cardToId), 7);
        const mine = score(scn.hero);
        let [win, all] = [0, 0];
        at.hands.forEach((k, i) => {
          const c = cards(k);
          if (c.some((y) => scn.hero.includes(y))) return;
          const theirs = score(c);
          win += at.vreach[i] * (mine > theirs ? 1 : mine === theirs ? 0.5 : 0);
          all += at.vreach[i];
        });
        const [call, fold] = [x.types.indexOf('call'), x.types.indexOf('fold')];
        close(x.xev[call] - x.xev[fold], (win / all) * (at.pot + price) - price, at.pot * 0.01, `${profile} call vs fold`);
      }
      if (!sent.length) continue;
      checked++;
      const range = sent[0].villainRange;
      // A turn solved again (rarely reached) starts from the turn, before what was done on it.
      const mine = sent[0].board.length === 4 ? atTurn : own;
      const top = Math.max(...mine);
      flop.hands[V].forEach((k, i) => {
        if (k === d.villainCombo || cards(k).some((c) => scn.board.slice(3).includes(c))) return;
        close(range[k] / top, mine[i] / top, 0.02, `${profile} ${cards(k).join('')}`);
      });
      // The solution itself doesn't move, only the vs-profile EVs.
      if (checked > 1) continue;
      const [a, b] = [sent[0], { ...sent[0], villainRange: undefined }].map((sp) => solveSpot(sp, opts).out);
      assert.deepStrictEqual(a.nodes.map((n) => [n.q, n.ev]), b.nodes.map((n) => [n.q, n.ev]));
    }
    return faced;
  }
  assert.ok(checked >= 3);
});

// A turn that the hero's hand or the villain's range hardly ever gets to is solved again before the hero acts, and no
// decision shows a frequency that its own grade contradicts.
test('a rarely reached turn is re-solved, and grades agree with the frequencies shown', async () => {
  const dir = new URL('../data/bank/', import.meta.url);
  const files = JSON.parse(fs.readFileSync(new URL('index.json', dir), 'utf8')).scenarios.map((e) => e.file).filter((x) => /^4BP/.test(x));
  let turns = 0;
  let hands = 0;
  for (const file of files.slice(0, 12)) {
    const data = JSON.parse(fs.readFileSync(new URL(file, dir), 'utf8'));
    for (let seed = 1; seed <= 4; seed++) {
      const rng = mulberry32(seed);
      const sent = [];
      const d = new Drill(data.scenario, data.flop, { rng, solve: async (sp) => { sent.push(sp); return solveSpot(sp, { target: 0.01, maxIterations: 100 }).out; } });
      await d.advance();
      while (!d.over) {
        const [line, pot] = [d.log.length, d.potNow];
        const share = d.reach[d.villainP].reduce((a, b) => a + b, 0) / d.sol.weights[d.villainP].reduce((a, b) => a + b, 0);
        if (d.street === 1 && d.solStreet === 0) assert.ok(d.heroReach >= RARE && share > RARE * 0.8 && !d.heroView().unsettled, `${file}: off the path but not re-solved`);
        if (d.street === 1 && d.solStreet === 1) {
          turns++;
          assert.strictEqual(sent.length, 1);
          close(pot, d.scn.pot + d.invested.hero + d.invested.villain - 2 * (d.scn.stackBB * BB - d.scn.stacks.hero) + d.current.c[0] + d.current.c[1], 1e-6, 'pot after the replay');
        }
        const o = d.options().filter((x) => x.idx >= 0 && x.kind !== 'fold');
        await d.heroAct(o[Math.floor(rng() * o.length)]);
        assert.ok(d.log.length > line);
      }
      hands++;
      for (const x of d.decisions) {
        if (!x.ev) continue;
        x.probs.forEach((f, a) => assert.ok(x.locked[a] || f < 0.1 || x.ev[x.best] - x.ev[a] <= 0.03 * x.pot + 1e-6, `${file} ${x.street}: ${f} on a losing action`));
      }
    }
  }
  assert.ok(turns > 3 && turns < hands * 2, `${turns} re-solved turns in ${hands} hands`);
});

test('a turn solve that fails is not repeated', async () => {
  const dir = new URL('../data/bank/', import.meta.url);
  const file = JSON.parse(fs.readFileSync(new URL('index.json', dir), 'utf8')).scenarios.find((e) => /^4BP/.test(e.file)).file;
  const data = JSON.parse(fs.readFileSync(new URL(file, dir), 'utf8'));
  let failed = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const rng = mulberry32(seed);
    let calls = 0;
    const d = new Drill(data.scenario, data.flop, { rng, solve: async () => { calls++; throw new Error('Cancelled'); } });
    await d.advance();
    while (!d.over && d.street === 0) {
      const o = d.options().filter((x) => x.idx >= 0 && x.kind !== 'fold');
      await d.heroAct(o[Math.floor(rng() * o.length)]);
    }
    if (!calls) continue;
    failed++;
    assert.strictEqual(calls, 1);
    assert.ok(d.over || d.heroToAct(), 'the hand goes on, graded on the flop solve');
  }
  assert.ok(failed > 0);
});

function close(a, b, tol, what) {
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
}

await Promise.all(pending);
console.log(`${passed} drill tests passed`);
