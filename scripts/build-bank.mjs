#!/usr/bin/env node
// Build the precomputed scenario bank: generate curated heads-up scenarios
// with the preflop simulator and solve each flop (through the river) offline.
//
//   node scripts/build-bank.mjs                 # the curated plan, 3 in parallel
//   node scripts/build-bank.mjs --parallel 2 --target 0.005 --max-iterations 400
//   node scripts/build-bank.mjs --pot 3BP --ip --stack 200 --texture wet --profile casual --count 2
//   node scripts/build-bank.mjs --plan plans/gaps.json [--dry-run]   # a plan file (js/spec.js)
//   node scripts/build-bank.mjs --rebuild       # re-solve every bank file from its stored scenario
//   node scripts/build-bank.mjs --rebuild --stale  # only files older than the current export format
//   node scripts/build-bank.mjs --index         # only rebuild data/bank/index.json
//
// Solves run in the Rust backend (native/, `npm run build:native`) when it is
// built: bit-identical results, several times faster and less memory. Each of
// the --parallel solves gets cores/parallel threads (--threads N overrides);
// SOLVER_BACKEND=js forces the JavaScript solver.
//
// Each scenario is written to data/bank/<id>.json; existing files are kept, so
// an interrupted run resumes. Memory: up to ~1.5 GB per wide single-raised-pot
// flop solve; 3-bet and 4-bet pots need far less.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fork } from 'child_process';
import { fileURLToPath } from 'url';
import { generateScenario, playPreflop, headsUpVillain, flopRanges, flopSizesFor } from '../js/scenario.js';
import { solveSpot, EXPORT_FORMAT } from '../js/bank.js';
import { scenarioFacets } from '../js/taxonomy.js';
import { writeIndex, verifyReplay, ensureRanges, BANK_MAX_EXPLOITABILITY } from './bank-io.mjs';
import { useNative, nativeSolveFresh } from '../js/native.js';
import { expandPlan, validateSpec } from '../js/spec.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bankDir = path.join(root, 'data', 'bank');
ensureRanges();

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};

// ---- the curated plan ------------------------------------------------------------
// Every pot type x position x stack depth, each with two board textures and a
// rotating villain profile, plus limped pots vs casual players.
export function curatedPlan() {
  const textures = ['dry', 'wet', 'paired', 'monotone', 'low', 'connected', 'high', 'two-tone'];
  const profiles = ['pro', 'casual', 'tilted', 'omc'];
  const plan = [];
  let t = 0;
  let p = 0;
  for (const pot of ['SRP', '3BP', '4BP']) {
    for (const heroIP of [true, false]) {
      for (const stackBB of [100, 200]) {
        for (let k = 0; k < 2; k++) {
          plan.push({ pot, heroIP, stackBB, texture: textures[t++ % textures.length], profile: profiles[p++ % profiles.length] });
        }
      }
    }
  }
  plan.push({ pot: 'LIMP', heroIP: true, stackBB: 100, texture: 'low', profile: 'casual' });
  plan.push({ pot: 'LIMP', heroIP: false, stackBB: 200, texture: 'high', profile: 'casual' });
  return plan.map((spec, i) => ({ ...spec, seed: 1000 + i }));
}

// Generate a scenario for a spec; if the profile never produces that pot
// type (casual players rarely 4-bet), try the other profiles.
export function scenarioFor(spec) {
  const errs = validateSpec({ texture: null, ...spec, heroIP: spec.heroIP ?? null });
  if (errs.length) throw new Error(`Invalid spec ${JSON.stringify(spec)}: ${errs.join('; ')}`);
  if (spec.require || spec.flop) return generateScenario({ ...spec, maxTries: 200000 }); // a profile switch would break the request
  const order = [spec.profile, ...['pro', 'tilted', 'casual', 'omc'].filter((x) => x !== spec.profile)];
  for (const profile of order) {
    try {
      return generateScenario({ ...spec, profile, maxTries: 60000 });
    } catch (e) { /* try the next profile */ }
  }
  throw new Error(`No scenario for ${JSON.stringify(spec)}`);
}

export function spotFor(scn) {
  const { s } = playPreflop(scn);
  const v = headsUpVillain(s);
  const r = flopRanges(s, v);
  const heroP = scn.heroIP ? 1 : 0;
  return {
    board: scn.board.slice(0, 3),
    nextCards: [scn.board[3]],
    pot: scn.pot,
    stack: Math.min(scn.stacks.hero, scn.stacks.villain),
    ranges: heroP === 0 ? [r.hero, r.villain] : [r.villain, r.hero],
    heroP,
    profile: scn.profile,
    heroCards: scn.hero,
    villainCards: scn.villain,
    heroInRange: r.heroInRange,
    flopSizes: flopSizesFor(scn.potType),
  };
}

function solveOne(spec, target, maxIterations, rebuildFile, planName) {
  const scn = rebuildFile ? JSON.parse(fs.readFileSync(rebuildFile, 'utf8')).scenario : scenarioFor(spec);
  const file = rebuildFile || path.join(bankDir, `${scn.id}.json`);
  if (!rebuildFile && fs.existsSync(file)) return { id: scn.id, skipped: true };
  if (rebuildFile) {
    const problems = verifyReplay(scn);
    if (problems.length) throw new Error(`${scn.id} does not replay: ${problems.join(', ')}`);
  }
  const spot = spotFor(scn);
  const t0 = Date.now();
  const native = useNative();
  const threads = Number(opt('threads', 0)) || undefined;
  const { out, solver } = solveSpot(spot, {
    target, maxIterations,
    onBuilt: (st) => log(`${scn.id}: tree ${st.nodes} nodes, ${st.hands.join('x')} hands, ${st.mb} MB${native ? ', rust backend' : ''}`),
    // The native backend prints its own progress lines (label) while it runs.
    onProgress: native ? null : (p) => log(`${scn.id}: ${p.iterations} it, ${(p.exploitability * 100).toFixed(2)}% pot, ${Math.round(p.ms / 1000)}s`),
    backend: native ? (cfg, o) => nativeSolveFresh(cfg, { ...o, threads }) : null,
    label: scn.id,
  });
  // One file over the bar fails the whole bank's check, so it is never written.
  if (out.exploitability > BANK_MAX_EXPLOITABILITY + 1e-4) throw new Error(`${scn.id}: ${(out.exploitability * 100).toFixed(2)}% pot after ${out.iterations} iterations; raise solve.maxIterations in the plan`);
  scn.heroInRange = spot.heroInRange;
  const prev = rebuildFile ? JSON.parse(fs.readFileSync(rebuildFile, 'utf8')).meta : null;
  const meta = { builtAt: new Date().toISOString(), solver: { algorithm: 'dcfr', target, maxIterations, backend: native ? 'rust' : 'js' }, spec: spec || prev?.spec || null, plan: planName || prev?.plan || null };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ scenario: scn, flop: out, meta }));
  fs.renameSync(`${file}.tmp`, file);
  return { id: scn.id, seconds: Math.round((Date.now() - t0) / 1000), exploitability: out.exploitability, rssMB: Math.round(process.memoryUsage().rss / 1e6), ...(solver.native ? { rustMB: Math.round(solver.native.peakMB) } : {}) };
}

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

// Hand class of a hero hand ("KK", "AKs", "T9o").
function handClass([a, b]) {
  const R = '23456789TJQKA';
  const [hi, lo] = R.indexOf(a[0]) >= R.indexOf(b[0]) ? [a, b] : [b, a];
  return hi[0] === lo[0] ? hi[0] + lo[0] : hi[0] + lo[0] + (a[1] === b[1] ? 's' : 'o');
}

// Spread the hero's hands: spots already in the bank keep their seed; for the
// others, try other seeds until the hero's hand class is new to the bank.
function diversify(plan) {
  const used = new Set();
  const fresh = [];
  for (const spec of plan) {
    try {
      const scn = scenarioFor(spec);
      if (fs.existsSync(path.join(bankDir, `${scn.id}.json`))) used.add(handClass(scn.hero));
      else fresh.push(spec);
    } catch (e) {
      fresh.push(spec);
    }
  }
  for (const spec of fresh) {
    let best = spec;
    for (let k = 0; k < 30; k++) {
      const trial = { ...spec, seed: spec.seed + 100000 * k };
      try {
        const cls = handClass(scenarioFor(trial).hero);
        if (!used.has(cls)) {
          best = trial;
          used.add(cls);
          break;
        }
      } catch (e) { /* no scenario for this seed */ }
    }
    Object.assign(spec, best);
  }
  return plan;
}

async function main() {
  fs.mkdirSync(bankDir, { recursive: true });
  let target = Number(opt('target', 0.005));
  let maxIterations = Number(opt('max-iterations', 400));
  let planName = null;
  if (flag('index')) {
    console.log(`index: ${writeIndex()} scenarios`);
    return;
  }
  if (opt('one') || opt('one-file')) {
    const res = solveOne(opt('one') ? JSON.parse(opt('one')) : null, target, maxIterations, opt('one-file'), opt('plan-name'));
    process.send ? process.send(res) : console.log(res);
    return;
  }
  let plan;
  if (flag('rebuild')) {
    // Re-solve every bank file from its stored scenario (e.g. after an export format change).
    plan = fs.readdirSync(bankDir).filter((f) => f.endsWith('.json') && f !== 'index.json')
      .filter((f) => !flag('stale') || !(JSON.parse(fs.readFileSync(path.join(bankDir, f), 'utf8')).flop.format >= EXPORT_FORMAT))
      .map((f) => ({ file: path.join(bankDir, f) }));
  } else if (opt('plan')) {
    const p = expandPlan(JSON.parse(fs.readFileSync(opt('plan'), 'utf8')));
    plan = p.specs;
    planName = p.name;
    if (!opt('target')) target = p.solve.target;
    if (!opt('max-iterations')) maxIterations = p.solve.maxIterations;
  } else if (opt('pot')) {
    const n = Number(opt('count', 1));
    plan = Array.from({ length: n }, (_, i) => ({
      pot: opt('pot'), heroIP: flag('ip') ? true : flag('oop') ? false : null,
      stackBB: Number(opt('stack', 100)), texture: opt('texture', null), profile: opt('profile', 'pro'),
      seed: Number(opt('seed', Date.now() % 1e9)) + i,
    }));
  } else plan = diversify(curatedPlan());

  if (flag('dry-run')) {
    // Generate (no solve): ids, facets and range sizes, to check a plan.
    for (const spec of plan) {
      try {
        const scn = spec.file ? JSON.parse(fs.readFileSync(spec.file, 'utf8')).scenario : scenarioFor(spec);
        const sp = spotFor(scn);
        const hands = sp.ranges.map((r) => r.filter((x) => x > 0).length);
        const exists = fs.existsSync(path.join(bankDir, `${scn.id}.json`));
        console.log(`${exists ? 'have' : 'new '} ${scn.id}  hands ${hands.join('x')}  ${JSON.stringify(scenarioFacets(scn))}`);
      } catch (e) {
        console.log(`FAIL ${JSON.stringify(spec)}: ${e.message}`);
      }
    }
    return;
  }

  // Cheapest spots first (cost grows with the number of hands in both ranges).
  const size = (spec) => {
    try {
      const sp = spotFor(spec.file ? JSON.parse(fs.readFileSync(spec.file, 'utf8')).scenario : scenarioFor(spec));
      return sp.ranges.reduce((n, r) => n + r.filter((x) => x > 0).length, 0);
    } catch (e) {
      return Infinity;
    }
  };
  plan = plan.map((spec) => [size(spec), spec]).sort((a, b) => a[0] - b[0]).map(([, spec]) => spec);
  // --shard k/n: this runner's share (CI splits the work across jobs), dealt out by cost.
  const [shard, shards] = String(opt('shard', '0/1')).split('/').map(Number);
  plan = plan.filter((_, i) => i % shards === shard);

  const parallel = Math.max(1, Number(opt('parallel', Math.min(3, os.cpus().length))));
  const threads = Number(opt('threads', 0)) || Math.max(1, Math.floor(os.cpus().length / parallel));
  log(`${plan.length} scenarios, ${parallel} at a time, target ${(target * 100).toFixed(2)}% pot, ${useNative() ? `rust backend, ${threads} threads each` : 'js backend'}`);
  let next = 0;
  const runOne = () => new Promise((resolve) => {
    if (next >= plan.length) return resolve();
    const spec = plan[next++];
    const which = spec.file ? ['--one-file', spec.file] : ['--one', JSON.stringify(spec)];
    if (planName) which.push('--plan-name', planName);
    const child = fork(fileURLToPath(import.meta.url), [...which, '--target', String(target), '--max-iterations', String(maxIterations), '--threads', String(threads)], { execArgv: ['--max-old-space-size=4096'] });
    child.on('message', (res) => log(`done ${JSON.stringify(res)}`));
    child.on('exit', (code) => {
      if (code) log(`failed ${JSON.stringify(spec)} (exit ${code})`);
      writeIndex();
      resolve(runOne());
    });
  });
  await Promise.all(Array.from({ length: parallel }, runOne));
  log(`index: ${writeIndex()} scenarios`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
