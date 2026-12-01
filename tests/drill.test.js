// Scenario generator and postflop drill checks (plain Node): `npm test`.
import assert from 'assert';
import fs from 'fs';
import { loadRanges, lookup } from '../js/profiles.js';
import { createHand, advance, getContext } from '../js/engine.js';
import { generateScenario, textureTags, playPreflop, headsUpVillain, flopRanges, mulberry32 } from '../js/scenario.js';
import { comboOf } from '../js/solver.js';
import { solveSpot } from '../js/bank.js';
import { Drill, gradeFor } from '../js/drill.js';
import { BB } from '../js/sizing.js';

loadRanges(fs.readFileSync(new URL('../data/ranges.csv', import.meta.url), 'utf8'));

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

test('200bb charts flat more hands than 100bb', () => {
  // A deep and a 100bb hand facing the same open give the same context apart from `deep`.
  const s = createHand({ button: 0, heroSeat: 5, seatProfiles: Array(9).fill('pro'), rng: mulberry32(3), stack: 400 });
  advance(s);
  const ctx = getContext(s, s.toAct);
  assert.ok(ctx.deep);
  const deep = lookup('pro', ctx);
  const shallow = lookup('pro', { ...ctx, deep: false });
  const calls = (c) => [...c.map.values()].filter((a) => a.includes('call')).length;
  assert.ok(calls(deep) >= calls(shallow), 'deep chart never flats less');
  if (calls(shallow) > 0) assert.ok(deep.map.get('22')?.includes('call'), 'small pairs flat deep');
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

function close(a, b, tol, what) {
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
}

await Promise.all(pending);
console.log(`${passed} drill tests passed`);
