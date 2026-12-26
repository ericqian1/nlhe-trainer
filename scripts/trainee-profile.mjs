#!/usr/bin/env node
// Local trainee profile from .trainer/history.jsonl (written by `npm start`
// while you train; gitignored).
//
//   npm run profile                     # write .trainer/profile.md and profile.json
//   npm run profile -- --brief          # 3-4 line summary (the SessionStart hook prints this)
//   npm run profile -- --plan 10        # .trainer/plans/leaks-<date>.json: specs aimed at the top leaks
//   npm run profile -- --import file    # merge records exported from the app (Drills → Export history)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { leakProfile, profileMarkdown, leakSpecs } from '../js/leaks.js';
import { DEFAULT_SOLVE } from '../js/spec.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, '.trainer');
const historyFile = path.join(dir, 'history.jsonl');

export function readHistory(file = historyFile) {
  if (!fs.existsSync(file)) return [];
  const seen = new Set();
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    } catch (e) { /* skip a torn line */ }
  }
  return out.sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (opt('import')) {
    const recs = [].concat(JSON.parse(fs.readFileSync(opt('import'), 'utf8')));
    const have = new Set(readHistory().map((r) => r.id));
    const fresh = recs.filter((r) => r && r.id && !have.has(r.id));
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(historyFile, fresh.map((r) => `${JSON.stringify(r)}\n`).join(''));
    console.log(`imported ${fresh.length} new records (${recs.length - fresh.length} already present)`);
  }
  const history = readHistory();
  const profile = leakProfile(history);
  if (args.includes('--brief')) {
    if (history.length) console.log(profileMarkdown(profile, { brief: true }));
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.md'), profileMarkdown(profile));
  fs.writeFileSync(path.join(dir, 'profile.json'), `${JSON.stringify(profile, null, 1)}\n`);
  if (opt('plan')) {
    const date = new Date().toISOString().slice(0, 10);
    const specs = leakSpecs(profile, Number(opt('plan')));
    if (!specs.length) {
      console.log('No clear postflop leak to target yet: keep playing a mixed set.');
      return;
    }
    const file = path.join(dir, 'plans', `leaks-${date}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ name: `leaks-${date}`, description: 'Spots aimed at this trainee\'s top leaks (npm run profile -- --plan).', solve: DEFAULT_SOLVE, specs }, null, 2)}\n`);
    console.log(`${specs.length} specs -> ${path.relative(root, file)}. Next: npm run bank -- --plan ${path.relative(root, file)} --dry-run`);
  }
  console.log(profileMarkdown(profile, { brief: true }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
