---
name: context-maintenance
description: How this repo keeps its agent context (CLAUDE.md, .claude/, docs/, generated coverage) correct and current. Use when a check-context hook or CI error appears, after moving or renaming code that docs mention, or when updating CLAUDE.md, skills or the subagent.
---

# Context maintenance

The context layer is checked like code, so it can't silently rot.

## What enforces it

- `scripts/check-context.mjs` (run by `npm test`, CI and `npm run check`):
  - every `data/bank/*.json` passes `scripts/bank-io.mjs#validateBankFile` (schema, replay from seeds, tags and facets, exploitability ≤0.5% pot, EVs present; warnings for old formats or missing metadata);
  - `data/bank/index.json` and `docs/coverage.md` equal what the bank implies (else "stale: run npm run coverage");
  - every backticked repo path in `CLAUDE.md`, `.claude/**/*.md` and `docs/*.md` exists, every `file.js#symbol` is exported from that file, every npm script mentioned exists, and every `tests/*.test.js` runs in `npm test`.
- Hooks in `.claude/settings.json`: SessionStart prints only problems, so a new session starts with any staleness in view; PostToolUse runs `node scripts/check-context.mjs --hook` after edits to the bank, taxonomy, scripts or context docs (and after `bank`/`coverage` commands), regenerates the index and coverage map, and exits 2 with any errors so they get fixed in the same session.

## When a check fails

- "does not exist" / "is not exported": the code moved. Update the doc reference (point at a file rather than a line; use `file.js#symbol` for exports).
- "stale": `npm run coverage`.
- Bank "replay" errors: the preflop simulator, charts or RNG use changed, so stored seeds no longer reproduce. Restore determinism, or regenerate the affected spots (new ids) and delete the old files.
- Bank "exploitability": re-solve that spot at the standard target; never relax `BANK_MAX_EXPLOITABILITY`.

## Writing context

- `CLAUDE.md`: orientation, commands, rules, known gaps. Keep it short; procedures go in a skill, reference in `docs/architecture.md`.
- Skills: one workflow each, with exact commands. Update the skill in the same PR as the workflow change.
- Known gaps in `CLAUDE.md` are the roadmap: remove a line when it is closed, add one when you find a limitation.
- Facts the code can't show (decisions, measured costs, validation results) go in the relevant skill, dated.
