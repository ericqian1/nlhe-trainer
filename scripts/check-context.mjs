#!/usr/bin/env node
// Keeps the repo's agent context honest. Checks:
//   1. bank: every data/bank file passes validateBankFile (schema, replay from
//      seeds, tags/facets, exploitability <= the bank standard, EVs present)
//   2. generated files are current: data/bank/index.json, docs/coverage.md
//   3. context docs (CLAUDE.md, .claude/**/*.md, docs/*.md) only reference
//      paths that exist, `npm run` scripts that exist, and `file.js#symbol`
//      exports that exist
//   4. every tests/*.test.js runs in `npm test`
//
//   node scripts/check-context.mjs            # report; exit 1 on errors (CI, npm test)
//   node scripts/check-context.mjs --fix      # also regenerate index + coverage
//   node scripts/check-context.mjs --hook     # Claude Code hook: reads the tool call on stdin,
//                                             # runs only when the bank/taxonomy/context changed
//   --quiet prints nothing when everything is fine.

import fs from 'fs';
import path from 'path';
import { root, bankFiles, validateBankFile } from './bank-io.mjs';
import { expected, stale, refresh } from './coverage.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);

// Paths whose change can make the context stale.
const WATCH = [/^data\/bank\//, /^data\/ranges\.csv$/, /^js\/(taxonomy|coverage|scenario|bank|spec)\.js$/, /^CLAUDE\.md$/, /^\.claude\/.*\.md$/, /^docs\/.*\.md$/, /^scripts\//, /^package\.json$/];

function hookRelevant() {
  let input = '';
  try {
    input = fs.readFileSync(0, 'utf8');
  } catch (e) {
    return true;
  }
  let call;
  try {
    call = JSON.parse(input);
  } catch (e) {
    return true;
  }
  const ti = call.tool_input || {};
  if (ti.file_path) {
    const rel = path.relative(root, path.resolve(ti.file_path));
    return WATCH.some((re) => re.test(rel));
  }
  if (ti.command) return /\b(bank|coverage|taxonomy)\b/.test(ti.command);
  return false;
}

function contextDocs() {
  const out = [];
  const add = (f) => fs.existsSync(path.join(root, f)) && out.push(f);
  add('CLAUDE.md');
  const walk = (dir) => {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.md')) out.push(rel);
    }
  };
  walk('.claude');
  walk('docs');
  return out;
}

const PATH_RE = /`((?:js|scripts|data|tests|docs|plans|\.claude|\.github)\/[^`\s*<>]+?|CLAUDE\.md|README\.md|package\.json|index\.html|styles\.css)(?:#([A-Za-z_$][\w$]*))?(?::\d+)?`/g;
const NPM_RE = /npm run ([a-z][\w:-]*)/g;

function checkDocs(errors) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const doc of contextDocs()) {
    if (doc === path.join('docs', 'coverage.md')) continue; // generated
    const text = fs.readFileSync(path.join(root, doc), 'utf8');
    for (const m of text.matchAll(PATH_RE)) {
      const [, p, sym] = m;
      const abs = path.join(root, p.replace(/\/$/, ''));
      if (!fs.existsSync(abs)) {
        errors.push(`${doc}: \`${p}\` does not exist`);
        continue;
      }
      if (sym && fs.statSync(abs).isFile()) {
        const src = fs.readFileSync(abs, 'utf8');
        const re = new RegExp(`export\\s+(?:async\\s+)?(?:function\\*?|const|let|class)\\s+${sym}\\b|export\\s*\\{[^}]*\\b${sym}\\b`);
        if (!re.test(src)) errors.push(`${doc}: \`${p}#${sym}\` is not exported`);
      }
    }
    for (const m of text.matchAll(NPM_RE)) if (!pkg.scripts[m[1]]) errors.push(`${doc}: \`npm run ${m[1]}\` is not a package.json script`);
  }
  const testCmd = pkg.scripts.test || '';
  for (const f of fs.readdirSync(path.join(root, 'tests')).filter((x) => x.endsWith('.test.js'))) {
    if (!testCmd.includes(`tests/${f}`)) errors.push(`tests/${f} is not run by npm test`);
  }
}

function main() {
  if (has('hook') && !hookRelevant()) return;
  const fix = has('fix') || has('hook');
  const errors = [];
  const warnings = [];
  for (const f of bankFiles()) {
    const r = validateBankFile(f);
    errors.push(...r.errors.map((e) => `data/bank/${f}: ${e}`));
    warnings.push(...r.warnings.map((e) => `data/bank/${f}: ${e}`));
  }
  const exp = expected();
  const fixed = [];
  if (fix) fixed.push(...refresh(exp));
  else for (const s of stale(exp)) errors.push(`${s} is stale: run \`npm run coverage\``);
  checkDocs(errors);

  const quiet = has('quiet') || has('hook');
  if (fixed.length) console.log(`check-context: regenerated ${fixed.join(', ')}`);
  // Group repeated warnings (e.g. many format-1 files) into one line.
  const byMsg = new Map();
  for (const w of warnings) {
    const msg = w.replace(/^data\/bank\/[^:]+: /, '');
    byMsg.set(msg, (byMsg.get(msg) || 0) + 1);
  }
  if (!quiet || errors.length) for (const [msg, n] of byMsg) console.log(`warning: ${n} bank file${n > 1 ? 's' : ''}: ${msg}`);
  for (const e of errors) console.error(`error: ${e}`);
  if (!quiet && !errors.length) console.log(`check-context: ok (${bankFiles().length} bank files, ${contextDocs().length} context docs)`);
  if (errors.length) {
    if (has('hook')) {
      // Exit 2: Claude Code shows stderr to the model so it can fix the context.
      console.error('Fix these before finishing (see .claude/skills/context-maintenance/SKILL.md).');
      process.exit(2);
    }
    process.exit(1);
  }
}

main();
