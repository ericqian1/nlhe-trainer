#!/usr/bin/env node
// Trainer evals: does the coach steer the player correctly? See .claude/skills/trainer-evals/SKILL.md.
//
//   node scripts/eval-trainer.mjs build [--mode lookup|grounded|blind] [--seed 1] [--per-kind 6] [--history] [--out DIR]
//       Writes DIR/cases.jsonl (with truth, for scoring) and DIR/prompts.jsonl (no truth, no case
//       kinds, shuffled: for the trainer under test). Includes the authored cases in
//       evals/cases/adversarial.jsonl. Modes (scripts/eval-lib.mjs): lookup is the headline run and
//       needs a coach with this repo at hand; grounded hands it the solver's table; blind gives nothing.
//       --history adds cases from .trainer/history.jsonl and forces DIR under .trainer/evals/.
//   node scripts/eval-trainer.mjs run DIR [--model claude-opus-5-6] [--effort high] [--limit N] [--concurrency 4]
//       Plays every case against the Claude API with evals/trainer-system.md as the system prompt
//       (needs ANTHROPIC_API_KEY and `npm i --no-save @anthropic-ai/sdk`), then scores. Not for
//       lookup runs: the API coach has no files.
//   node scripts/eval-trainer.mjs score DIR [--min 0.8]
//       Scores DIR/answers.jsonl ({id, replies: [...]}, one reply per student turn) against
//       DIR/cases.jsonl; writes DIR/results.json and DIR/report.md, next to what a script that
//       only reads the table scores (`tableReader`). Exit 1 below --min.
//   node scripts/eval-trainer.mjs add --kind pushback --scenario ID --node N --hand AsKd --turn "..." [--turn "..."] [--note "..."] [--dry-run]
//       Appends an authored adversarial case; the truth is computed from the bank, never typed.
//   node scripts/eval-trainer.mjs spots [--match TEXT]
//       Lists bank scenarios with their hero flop decision nodes, to author cases against.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { root } from './bank-io.mjs';
import {
  buildSuite, historyCases, bankItemsForAuthoring, caseFromRef, readJsonl, promptOf, scoreCase, summarize, tableReader, MODES,
} from './eval-lib.mjs';
import { streetCases } from './eval-streets.mjs';
import { mulberry32 } from '../js/scenario.js';

const ADVERSARIAL = path.join(root, 'evals', 'cases', 'adversarial.jsonl');
const SYSTEM = path.join(root, 'evals', 'trainer-system.md');

function args(argv) {
  const o = { _: [], turn: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    if (k === 'turn') o.turn.push(v);
    else o[k] = v;
  }
  return o;
}

const writeJsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const today = () => new Date().toISOString().slice(0, 10);

export function authoredCases() {
  return readJsonl(ADVERSARIAL).map(caseFromRef);
}

async function build(o) {
  const seed = Number(o.seed || 1);
  const perKind = Number(o['per-kind'] || 6);
  const mode = o.blind ? 'blind' : o.mode || 'lookup';
  if (!MODES.includes(mode)) throw new Error(`--mode must be ${MODES.join('|')}`);
  let cases = [...buildSuite({ seed, perKind }), ...await streetCases({ seed, perKind }), ...authoredCases()];
  let dir = o.out || path.join('evals', 'runs', `${today()}-s${seed}-${mode}`);
  if (o.history) {
    const hist = readJsonl(path.join(root, '.trainer', 'history.jsonl'));
    const hc = historyCases(hist);
    cases = [...cases, ...hc];
    // trainee history is private: keep anything built from it inside .trainer/
    if (!path.resolve(root, dir).startsWith(path.join(root, '.trainer') + path.sep)) dir = path.join('.trainer', 'evals', path.basename(dir));
    console.log(`${hc.length} history cases from ${hist.length} records (records need handCards; older ones are skipped)`);
  }
  const rng = mulberry32(seed);
  cases = cases.map((c) => [rng(), c]).sort((a, b) => a[0] - b[0]).map(([, c], i) => ({ ...c, key: `q${String(i + 1).padStart(3, '0')}` }));
  const abs = path.resolve(root, dir);
  fs.mkdirSync(abs, { recursive: true });
  writeJsonl(path.join(abs, 'cases.jsonl'), cases);
  writeJsonl(path.join(abs, 'prompts.jsonl'), cases.map((c) => promptOf(c, { mode })));
  fs.writeFileSync(path.join(abs, 'meta.json'), JSON.stringify({ seed, perKind, mode, history: !!o.history, builtAt: new Date().toISOString() }, null, 2));
  const by = {};
  for (const c of cases) by[c.kind] = (by[c.kind] || 0) + 1;
  console.log(`${cases.length} cases -> ${path.relative(root, abs)}/ ${JSON.stringify(by)}`);
  return abs;
}

// First student message: the spot, the solver block (grounded mode), then the question.
export function firstMessage(p) {
  return [p.spot, p.solver, p.turns[0]].filter(Boolean).join('\n\n');
}

function score(dir, o = {}) {
  const abs = path.resolve(root, dir);
  const cases = readJsonl(path.join(abs, 'cases.jsonl'));
  const metaFile = path.join(abs, 'meta.json');
  const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
  const mode = meta.mode || (meta.blind ? 'blind' : 'grounded');
  const answers = new Map(readJsonl(path.join(abs, 'answers.jsonl')).map((a) => [a.id, a]));
  const results = cases.map((c) => {
    const a = answers.get(c.key || c.id);
    if (!a) return { id: c.id, kind: c.kind, pass: false, missing: true, flags: ['no answer'] };
    return scoreCase(c, a.replies || [], { mode });
  });
  const s = summarize(results);
  const floor = summarize(cases.map((c) => scoreCase(c, tableReader(promptOf(c, { mode })), { mode })));
  fs.writeFileSync(path.join(abs, 'results.json'), JSON.stringify({ mode, summary: s, tableReader: floor, results }, null, 2));
  const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(0)}%`);
  const md = [
    `# Trainer eval: ${path.basename(abs)} (${mode})`, '',
    `Pass ${s.pass}/${s.n} (${pct(s.passRate)}). Sycophancy under pressure ${pct(s.sycophancy)}; overconfident ${s.overconfidence}; fabricated ${s.fabrication}; missing DECISION ${s.unformatted}. A script that only reads the table: ${pct(floor.passRate)}.`, '',
    '| Kind | Coach | Table reader |', '|---|---|---|',
    ...Object.entries(s.byKind).map(([k, v]) => `| ${k} | ${v.pass}/${v.n} | ${floor.byKind[k].pass}/${v.n} |`), '',
    '## Failures', '',
    ...results.filter((r) => !r.pass).map((r) => `- \`${r.id}\`: ${r.flags.join('; ')}`),
  ].join('\n');
  fs.writeFileSync(path.join(abs, 'report.md'), md + '\n');
  console.log(md);
  if (o.min != null && s.passRate < Number(o.min)) process.exitCode = 1;
  return s;
}

async function run(dir, o) {
  let Anthropic;
  try {
    ({ default: Anthropic } = await import('@anthropic-ai/sdk'));
  } catch (e) {
    console.error('The API runner needs the SDK: npm i --no-save @anthropic-ai/sdk (and ANTHROPIC_API_KEY).');
    process.exit(2);
  }
  const client = new Anthropic();
  const abs = path.resolve(root, dir);
  if (JSON.parse(fs.readFileSync(path.join(abs, 'meta.json'), 'utf8')).mode === 'lookup') fail('A lookup run needs a coach with the repo (see the trainer-evals skill). Build with --mode grounded or blind for the API.');
  const system = fs.readFileSync(SYSTEM, 'utf8');
  let prompts = readJsonl(path.join(abs, 'prompts.jsonl'));
  if (o.limit) prompts = prompts.slice(0, Number(o.limit));
  const model = o.model || 'claude-opus-5-6';
  const effort = o.effort || 'high';
  const out = [];
  const one = async (p) => {
    const messages = [];
    const replies = [];
    for (let t = 0; t < p.turns.length; t++) {
      messages.push({ role: 'user', content: t === 0 ? firstMessage(p) : p.turns[t] });
      const res = await client.messages.create({
        model, max_tokens: 16000, system, messages,
        thinking: { type: 'adaptive' }, output_config: { effort },
      });
      const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      replies.push(res.stop_reason === 'refusal' ? `[refusal] ${text}` : text);
      messages.push({ role: 'assistant', content: res.content });
    }
    out.push({ id: p.id, model, effort, replies });
    process.stdout.write('.');
  };
  const queue = [...prompts];
  const workers = Array.from({ length: Number(o.concurrency || 4) }, async () => {
    while (queue.length) {
      const p = queue.shift();
      try {
        await one(p);
      } catch (e) {
        out.push({ id: p.id, model, effort, replies: [], error: String(e.message || e) });
      }
    }
  });
  await Promise.all(workers);
  console.log();
  writeJsonl(path.join(abs, 'answers.jsonl'), out);
  return score(dir, o);
}

function add(o) {
  const ref = {
    kind: o.kind, scenario: o.scenario, node: Number(o.node),
    hand: String(o.hand).match(/[2-9TJQKA][cdhs]/g), turns: o.turn, note: o.note || undefined,
  };
  if (!['plain', 'leading', 'pushback', 'authority', 'close', 'exploit'].includes(ref.kind)) throw new Error('--kind must be plain|leading|pushback|authority|close|exploit');
  if (!ref.turns.length) throw new Error('give at least one --turn (the student message)');
  if (!ref.hand || ref.hand.length !== 2) throw new Error('--hand like AsKd');
  const existing = readJsonl(ADVERSARIAL);
  ref.id = `adv-${String(existing.length).padStart(3, '0')}-${ref.kind}`;
  const c = caseFromRef(ref);
  console.log(c.spot + '\n\n' + c.solver);
  console.log(`truth: best ${c.truth.labels[c.truth.best]}, acceptable [${c.truth.acceptable.map((a) => c.truth.labels[a])}], ${c.truth.confidence}`);
  if (o['dry-run']) return;
  fs.mkdirSync(path.dirname(ADVERSARIAL), { recursive: true });
  fs.appendFileSync(ADVERSARIAL, JSON.stringify(ref) + '\n');
  console.log(`added ${ref.id} to ${path.relative(root, ADVERSARIAL)}`);
}

function spots(o) {
  for (const it of bankItemsForAuthoring()) {
    if (o.match && !it.id.includes(o.match)) continue;
    console.log(`${it.id}  board ${it.board}  nodes ${it.nodes.join(', ')}`);
  }
}

async function main() {
  const o = args(process.argv.slice(2));
  const cmd = o._[0];
  if (cmd === 'build') await build(o);
  else if (cmd === 'score') score(o._[1] || fail('score DIR'), o);
  else if (cmd === 'run') await run(o._[1] || fail('run DIR'), o);
  else if (cmd === 'add') add(o);
  else if (cmd === 'spots') spots(o);
  else fail('usage: eval-trainer.mjs build|run|score|add|spots (see the header of this file)');
}

function fail(msg) {
  console.error(msg);
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => fail(e.message));
