# NLHE trainer: agent context

Static, no-build, dependency-free web app (vanilla ES modules) for 9-handed $1/$2 NLHE: preflop trainer, heads-up postflop drills graded by our own range-vs-range CFR solver, and a precomputed scenario bank. Live: GitHub Pages from `main`. User-facing docs: `README.md`. Architecture and file formats: `docs/architecture.md`. Bank coverage and gaps (generated): `docs/coverage.md`.

## Commands

- `npm test`: all tests + `scripts/check-context.mjs` (~30 s). `npm run test:fast` skips the solver/engine suites.
- `npm start`: serve on :8080 (ES modules need http, not file://).
- `npm run build:native`: build the Rust backend (`native/`, needs cargo). Node scripts (bank builds, hand studies via `js/native.js#solveTo`) use it when built; `SOLVER_BACKEND=js` forces JS. `npm run bench:native -- data/bank/x.json` times both; `npm run verify:native -- --max-seconds 120` re-solves bank files in Rust and diffs them against the stored exports.
- `npm run coverage`: regenerate `docs/coverage.md` and `data/bank/index.json`. `-- --suggest N --out plans/x.json` writes a gap-filling plan.
- `npm run bank -- --plan plans/x.json [--dry-run]`: generate and solve scenarios into `data/bank/`. `-- --rebuild [--stale]` re-solves every bank file (or only those older than `js/bank.js#EXPORT_FORMAT`) from its stored scenario. Long builds: a commit message with `[bank-build plans/x.json]` runs `.github/workflows/bank.yml`.
- `node scripts/plan-bank.mjs --out plans/x.json`: plan a whole new bank on the current preflop charts (after they change).
- `npm run eval -- build|run|score|add|spots`: trainer evals (does the coach steer correctly?).
- `npm run check`: validate bank files, generated files and every path/symbol these context docs mention.
- `node scripts/preflop.mjs solve --format cash-100` (or `all`; needs the Rust build): solve preflop charts into `data/preflop/charts/`; `show --format cash-100 [--spot rfi.BTN]` prints them; `exploit --format ...` (after a solve) writes the adjustments to each player profile. `node scripts/calibrate.mjs run|fit`: fit its postflop model to flop solves; full rounds (6-8 h) run through `.github/workflows/calibrate.yml` (commit message with `[calibrate]`, or `[resolve]` to only refit and re-solve).

## Module map (js/)

- Preflop: `js/engine.js` (9-handed hand sim), `js/profiles.js` (charts: solved Pro + range CSV, versions, lookup), `js/sizing.js`, `js/grade.js` (EV-loss grading), `js/preflop.js` (preflop CFR solver, postflop model), `js/formats.js` (cash, live, MTT and bubble formats: stacks, antes, sizes), `js/icm.js` (bubble payouts), `js/charts.js` (solved chart files, spot names), `js/exploit.js` (best responses to the player profiles).
- Solver: `js/solver.js` (DCFR flop→river, suit isomorphism, node locks), `js/bank.js` (solve + compact export/load, per-hand EVs), `js/solver-worker.js` / `js/solver-client.js` (Web Worker; the browser always runs JS).
- Rust backend: `native/src/main.rs` runs the postflop iterations and exploitability for a tree that `js/native.js` serialises from a JS `Solver`; results load back into it, so queries and export stay in JS. `native/src/bin/preflop.rs` does the same for the preflop solver (`js/preflop-native.js`).
- Scenarios: `js/scenario.js` (seeded generator, ranges entering the flop), `js/taxonomy.js` (15 facet dimensions), `js/spec.js` (spec/plan schema), `js/coverage.js` (targets, gaps, suggestions).
- Drills: `js/drill.js` (full-hand drill vs profile-skewed villain), `js/reps.js` (range reps + spaced repetition), `js/tendencies.js` (profile skews), UI in `js/drill-ui.js`, `js/format-ui.js` (game picker, chart loading), `js/solver-ui.js`, `js/grid.js`.
- Donkey Test page: `donkey.html`, `js/donkey-ui.js`, `js/donkey-data.js` (52 questions, the test's likely key, dispute notes). The key is the old quiz's, not our solver's: never use it to grade or coach.
- Trainee: `js/history.js` (browser history), `js/leaks.js` (decision records, leak profile, focus weights), `scripts/trainee-profile.mjs` (`npm run profile`).
- Coach: `scripts/spot.mjs` (solver answer for a bank spot and hand). Evals: `scripts/eval-lib.mjs` (cases, truth, scoring), `scripts/eval-streets.mjs` (turn, river, preflop, review, trap cases), `scripts/eval-numbers.mjs` (invented numbers), `scripts/eval-trainer.mjs`, `evals/trainer-system.md`, `evals/cases/adversarial.jsonl`.

## Local trainee context

`.trainer/` is gitignored (except its README): `npm start` appends every graded decision to `.trainer/history.jsonl`; `npm run profile` writes `.trainer/profile.md`. The SessionStart hook prints a brief of it. Read it before coaching; never commit it.

## Rules

- **GTO accuracy is the product.** Bank solves must reach ≤0.5% pot exploitability (`scripts/bank-io.mjs#BANK_MAX_EXPLOITABILITY`). Any change to `js/solver.js`, `js/bank.js` or the tree shape needs the solver-accuracy skill's checks before merge.
- **The Rust backend mirrors `js/solver.js` operation for operation and must stay bit-identical** (`tests/native.test.js`, `npm run verify:native`). A change to the iteration math, `current`/`strategy`, terminals, chance nodes or the `evaluate` best response goes into both files in the same change.
- **Never hand-edit** `data/bank/*.json`, `data/bank/index.json`, `docs/coverage.md` or `data/preflop/`; they are generated. Bank files must replay exactly from their seeds (checked).
- **Determinism**: every random choice in generation takes a seeded RNG (`mulberry32`). A spec + seed always gives the same scenario; keep it that way (no `Math.random` in `js/scenario.js`).
- Raises that would leave under 25% of the stack behind are made all-in (`js/sizing.js#SNAP_SHARE`); bank files with less behind fail validation.
- **Taxonomy is the vocabulary**: new spot kinds become facet values in `js/taxonomy.js`, then coverage targets in `js/coverage.js`. Facets are computed from stored scenarios, so taxonomy changes never need a re-solve.
- Exports are versioned (`format` in `js/bank.js`); loaders must accept older formats (the app degrades: format 1 has no range reps).
- Explanations in the UI are terse. Always show the best response vs the villain's profile next to the GTO answer.
- Before merging UI or drill changes, run the `poker-instructor` subagent audit (`.claude/agents/poker-instructor.md`); we review and merge our own PRs after it passes.
- Coach changes (coach skill, `evals/trainer-system.md`, explanations) need a trainer-evals run with no regression in sycophancy or fabrication; the `trainer-auditor` subagent (`.claude/agents/trainer-auditor.md`) red-teams it.
- Keep this file short. Procedures live in skills; reference in `docs/architecture.md`. `npm run check` fails when a path or `file.js#symbol` mentioned here stops existing: fix the doc in the same change.

## Skills (.claude/skills)

- `generate-scenarios`: grow the bank: coverage → plan → dry run → solve → validate → commit.
- `solver-accuracy`: accuracy bar, validation suite, TexasSolver cross-check, known approximations.
- `context-maintenance`: how the self-healing checks work and what to update when code moves.
- `coach`: live training session: read the trainee's leaks, steer their reps, explain spots, build spots for their gaps.
- `trainer-evals`: grounded adversarial eval loop for the coach: build cases, answer, score, audit.

## Known gaps (update when closed)

- Limped pots in the bank are SB vs BB on two-tone or monotone flops only: ~1,000 hands a side need 9-12 GB there (about 30-60 min on a GitHub runner) and ~19 GB on a rainbow flop. Pots with other limpers have no solved preflop charts. Build limped pots through `.github/workflows/bank.yml`, not in an agent session.
- Reps pick scenarios uniformly, so 3-bet and 4-bet pots (about half the spots) still come up more often than at a live $1/$2 table.
- Range reps cover flop decisions only (per-hand EVs are exported for hero flop nodes, not turn/river).
- Every bank spot follows a line the solved charts play (chart version 4, `scripts/plan-bank.mjs`), so the bank has few cold 4-bets, no pots with an open and a caller, and no limpers other than the SB. Those last two, and lines the solver plays under 0.2% of the time, still use rule-based charts (`js/profiles.js#MIX_RULES`, `js/profiles.js#DEEP_RULES`). When the charts change, `npm run check` warns and the generate-scenarios skill says how to replace the bank.
- The preflop solve has no rake, one size per raise, and a fitted model of postflop value (`docs/architecture.md`). After a tree or model change, run a calibration round, then compare opening and 3-bet widths across seats (`tests/formats.test.js`) and read `lineChecks` in `data/preflop/realization.json` with their `se`. The live 400bb and 800bb charts are still from the first flop round: the second one had QQ fold to 3-bets there on 2-16 flops per line, so a `[resolve]` needs more flops at those depths first, or restore those two. Weakest: 400bb and 800bb (a line's hand groups are measured to about 0.04-0.06 pot, from 2-16 flops each; elsewhere 0.014-0.03), the order of close suited hands (0.05 pot), multiway pots (uncalibrated).
- One bet size per player per street in the solved strategy. Other sizes are locked: the villain's reply to them is solved as if the hero's whole range took that size, so a locked size can show a much higher EV than the solution (16-46% of hands at nodes with locked sizes, by more than 1% pot). Drills grade choosing one as Off-solution, and the coach and evals treat them as not better than the solution.
