---
name: generate-scenarios
description: Grow or refine the solved scenario bank (data/bank) to cover more spot types, textures, lines, stack depths and hero hands. Use when asked to generate, solve or add scenarios, fill coverage gaps, add a new spot type or facet, or rebuild the bank.
---

# Generate scenarios

The bank is the drill content. Every file is a seeded scenario plus its flop→river solution. Coverage is measured against the taxonomy in `js/taxonomy.js` with targets in `js/coverage.js`; `docs/coverage.md` is the current gap map.

## Fill gaps (the usual loop)

1. `npm run coverage -- --gaps`: list open targets. `docs/coverage.md` has the same as tables.
2. `npm run coverage -- --suggest 20 --out plans/<name>.json`: one spec per gap, core grid first. Edit the plan freely (drop expensive specs, add `require` facets, change profiles); `js/spec.js` validates it.
3. `npm run bank -- --plan plans/<name>.json --dry-run`: generates every scenario without solving and prints id, range sizes (`hands AxB`) and facets. A `FAIL` line means the generator found no matching hand: loosen `require` or change pot/position.
4. Solve: `npm run build:native` once (Rust backend: identical results, see the Rust backend section of `docs/architecture.md`), then `npm run bank -- --plan plans/<name>.json --parallel 2`. Each solve gets cores/parallel threads. Cheapest first; resumable (existing files are skipped). Cost guide for the JavaScript solver, by `hands AxB` (the Rust backend: ~7x faster on 4 cores, ~2.5x on one; peak memory about a third lower): under 100x100 seconds; 3BP under 250x250 a few minutes; 100bb SRP 8-14 min, 0.7-1.3 GB; 200bb SRP and limped pots 20-45+ min, up to 5 GB: `--parallel 1` on a 16 GB machine, and not in a cloud session (2 h job limit). Split a plan rather than starting jobs that cannot finish. Agent sessions lose background jobs when the container is reclaimed, so long solves go to GitHub: push a commit whose message contains `[bank-build plans/<name>.json]` (or just `[bank-build]` to re-solve stale files). `.github/workflows/bank.yml` re-solves stale files in 4 shards and the plan in 8 (`--shard k/8`), validates, and pushes the solved files back to the branch. That push doesn't trigger CI, so push once more after it lands. A spot over the accuracy bar is left out (raise `solve.maxIterations`; 200bb limped pots need more than 400); if the commit job itself failed, `[bank-from RUN_ID]` in a commit message recovers what that run solved.
5. `npm run coverage` regenerates `data/bank/index.json` and `docs/coverage.md` (the PostToolUse hook also does this). `npm run check` validates every bank file (replay from seeds, exploitability ≤0.5% pot, EVs present). Commit the plan, the new bank files, the index and the coverage map together.

## After the preflop charts change

`npm run check` warns about bank files whose hero line the charts no longer play (`scripts/bank-io.mjs#offChart`), and the ranges in every older file are the old charts'. Replace the whole bank:

1. `node scripts/plan-bank.mjs --out plans/<name>.json` (seconds): about 100 specs, all with `solvedLine` (every preflop decision of the hero and of a Pro villain is a real play of an exact solved chart), picked for coverage first, then variety, mostly single-raised pots. Dry-run it.
2. Push with `[bank-build plans/<name>.json]`. Leave the old files in: tests and evals use them until the new ones land.
3. Delete the old files, move `evals/cases/adversarial.jsonl` and `tests/native.test.js` to new spots, then `npm run coverage` and `npm test`.

## Specific spots

- One-off: `npm run bank -- --pot 3BP --oop --stack 200 --texture monotone --profile casual --count 2 --seed 77`.
- `"solvedLine": true` in a spec: only preflop lines read from the exact solved charts (`js/scenario.js#lineProblems`). Use it for every new spec unless the spot needs a rule-based chart (limpers other than the SB, an open and a caller).
- By facet: a plan spec with `require`, e.g. `{ "pot": "SRP", "heroIP": false, "require": { "role": "caller", "suits": "monotone", "heroHand": ["flush-draw", "combo-draw"] } }`. Values are listed in `js/taxonomy.js#DIMENSIONS`.
- A fixed flop: `"flop": ["Ah", "Kd", "2c"]` in a spec.
- Sweeps: `"sweep": { "axes": { "pot": ["3BP", "4BP"], "heroIP": [true, false], "stackBB": [100, 200] }, "count": 2, "seed": 9000 }` expands to 16 specs with consecutive seeds. See `plans/example-sweep.json`.

## Adding a new kind of spot

- New facet value or dimension: edit `js/taxonomy.js` (DIMENSIONS + the function computing it; add it to `PREFLOP_DIMS` if it only depends on the preflop), add cases to `tests/taxonomy.test.js`, add targets in `js/coverage.js`, then `npm run coverage`. No re-solve: facets are computed from stored scenarios.
- New pot structure or line the preflop simulator can't produce (squeeze pots, cold 4-bets, multiway preflop that ends heads-up): extend `js/engine.js` / `js/scenario.js`; keep every random choice on the seeded RNG; existing bank files must still replay (`npm run check`).
- New stack depth: needs charts (the `DEEP_RULES` pattern in `js/profiles.js`), `STACK_DEPTHS` in `js/scenario.js`, the `stack` dimension, and spec validation in `js/spec.js`.
- Changing the export (new per-node data): bump `format` in `js/bank.js`, keep loaders tolerant of older formats, then `npm run bank -- --rebuild` (re-solves every file from its stored scenario; same cost as building them).

## Quality bar

Bank solves target 0.5% pot (`DEFAULT_SOLVE` in `js/spec.js`); `npm run check` rejects anything worse. Never loosen the target to make a spot fit in time; split the work instead. See the solver-accuracy skill.
