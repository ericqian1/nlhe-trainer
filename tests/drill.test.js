// Scenario generator and postflop drill checks (plain Node): `npm test`.
import assert from 'assert';
import fs from 'fs';
import { loadCharts, lookup } from '../js/profiles.js';
import { createHand, advance, getContext } from '../js/engine.js';
import { generateScenario, textureTags, playPreflop, headsUpVillain, flopRanges, mulberry32 } from '../js/scenario.js';
import { comboOf } from '../js/solver.js';
import { solveSpot } from '../js/bank.js';
import { Drill, gradeFor } from '../js/drill.js';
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
  const scn = generateScenario({ profile: 'pro', pot: '3BP', stackBB: 100, seed: 11 });
  const { s } = playPreflop(scn);
  const r = flopRanges(s, headsUpVillain(s));
  const heroP = scn.heroIP ? 1 : 0;
  const spot = { board: scn.board.slice(0, 3), nextCards: [scn.board[3]], pot: scn.pot, stack: Math.min(scn.stacks.hero, scn.stacks.villain), ranges: heroP === 0 ? [r.hero, r.villain] : [r.villain, r.hero], heroP, profile: scn.profile, heroCards: scn.hero, villainCards: scn.villain };
  const opts = { target: 0.05, maxIterations: 25 };
  const { out } = solveSpot(spot, opts);
  const live = async (sp) => solveSpot(sp, opts).out;
  let resolvedOnTurn = 0;
  for (let seed = 1; seed <= 6 && !resolvedOnTurn; seed++) {
    const d = new Drill(scn, out, { solve: live, rng: mulberry32(seed) });
    for (let k = 0; k < 40 && !d.over; k++) {
      if (!d.heroToAct()) { await d.advance(); continue; }
      const o = d.options();
      // Flop: keep the hand going. Turn: pick a size the solution lacks.
      const off = d.street === 1 && d.street !== d.solStreet ? o.find((x) => x.idx < 0) : null;
      const pick = off || o.find((x) => x.kind === 'check' || x.kind === 'call');
      await d.heroAct(pick);
      if (off) {
        resolvedOnTurn++;
        assert.strictEqual(d.decisions.at(-1).view.sol, d.sol, 'feedback shows the re-solved node');
      }
    }
  }
  assert.ok(resolvedOnTurn > 0, 'reached a turn re-solve');
});

function close(a, b, tol, what) {
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
}

await Promise.all(pending);
console.log(`${passed} drill tests passed`);
