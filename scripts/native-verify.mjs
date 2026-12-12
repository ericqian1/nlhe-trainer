#!/usr/bin/env node
// Re-solve bank files with the Rust backend and check each export is
// identical to the stored one (strategies, per-hand EVs, exploitability,
// iterations): zero solution drift between the backends on real spots.
//
//   node scripts/native-verify.mjs [--max-seconds 120] [--threads N] [data/bank/x.json ...]
//
// --max-seconds skips files whose stored JavaScript solve took longer (the
// wide SRPs take 15-45 min in JS; run those through the bank workflow).

import fs from 'fs';
import path from 'path';
import { solveSpot } from '../js/bank.js';
import { nativeSolveFresh, nativeAvailable } from '../js/native.js';
import { spotFor } from './build-bank.mjs';
import { root } from './bank-io.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
if (!nativeAvailable()) throw new Error('Build the backend first: npm run build:native');
const maxSeconds = Number(opt('max-seconds', Infinity));
const threads = Number(opt('threads', 0)) || undefined;
const bankDir = path.join(root, 'data', 'bank');
let files = args.filter((a) => a.endsWith('.json'));
if (!files.length) files = fs.readdirSync(bankDir).filter((f) => f.endsWith('.json') && f !== 'index.json').map((f) => path.join(bankDir, f));
const strip = (o) => JSON.stringify({ ...o, ms: 0, stats: 0 });
let same = 0;
let differ = 0;
let skipped = 0;
let jsSec = 0;
let rustSec = 0;
for (const file of files.sort()) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stored = d.flop.ms / 1000;
  if (stored > maxSeconds) {
    skipped++;
    continue;
  }
  const t0 = Date.now();
  const { out } = solveSpot(spotFor(d.scenario), {
    target: d.meta.solver.target, maxIterations: d.meta.solver.maxIterations,
    backend: (build, o) => nativeSolveFresh(build, { ...o, threads }),
  });
  const sec = (Date.now() - t0) / 1000;
  const ok = strip(out) === strip(d.flop);
  if (ok) same++;
  else differ++;
  jsSec += stored;
  rustSec += sec;
  console.log(`${ok ? 'same  ' : 'DIFFER'} ${path.basename(file)}  ${out.iterations} it  ${(out.exploitability * 100).toFixed(3)}% pot  rust ${sec.toFixed(1)} s (stored JS solve ${stored.toFixed(1)} s)`);
}
console.log(`${same} identical, ${differ} different, ${skipped} skipped; rust ${Math.round(rustSec)} s for spots whose JS solves took ${Math.round(jsSec)} s`);
if (differ) process.exitCode = 1;
