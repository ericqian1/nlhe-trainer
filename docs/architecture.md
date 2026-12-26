# Architecture and formats

Reference for agents and contributors. Procedures are in `.claude/skills/`; rules in `CLAUDE.md`.

## Data flow

```
data/ranges.csv, data/preflop/pro-*.csv + ev-*.json ──> js/profiles.js (per-hand frequencies and EVs)
                         │
spec (js/spec.js) ──> js/scenario.js generateScenario: seeded 9-handed preflop (js/engine.js)
                         │   keep hands that reach a heads-up flop with the hero,
                         │   filter by pot/position/stack/texture and taxonomy `require`
                         ▼
                    scenario (describe) ──> flopRanges: each player's range from their
                         │                  preflop line (chart action probabilities)
                         ▼
                    js/bank.js solveSpot ──> js/solver.js Solver (DCFR, flop→river)
                         │
                         ▼
                    export (format 3) ──> data/bank/<id>.json  { scenario, flop, meta }
                         │                       │
                         │               scripts/bank-io.mjs: index entry + facets (js/taxonomy.js)
                         │                       ▼
                         │               data/bank/index.json ──> docs/coverage.md (js/coverage.js)
                         ▼
     Drills tab: js/drill.js (full hand, live re-solves in a Worker for later streets)
                 js/reps.js  (range reps: any hero hand at any hero flop node)
```

## Scenario (`js/scenario.js#describe`)

`{ version, id, seed, boardSeed, button, heroSeat, seatProfiles[9], stackBB, heroLine[], chartVersion?, profile, heroPos, villainPos, heroIdx, villainIdx, heroIP, potType, hero[2], villain[2], board[5], pot, stacks: {hero, villain}, tags[], preflopLog[], heroInRange }`

- `id` = `<potType>-<heroPos>v<villainPos>-<stackBB>bb-<flop>-<seed base36>`.
- Replay: `playPreflop(scn)` re-deals from `seed` and re-applies `heroLine`; `scripts/bank-io.mjs#verifyReplay` checks cards, pot and stacks match.
- `chartVersion` (missing = 1): the preflop chart version villains sampled from and flop ranges were weighted by. 1 = `data/ranges.csv` as written; 2 = plus `js/profiles.js#MIX_RULES`; 3 = the preflop solve's Pro charts. Replays use the stored version, so old files keep reproducing; new scenarios get `js/profiles.js#CHART_VERSION`. `--rebuild` keeps a file's version (new seeds are needed to move a spot to a newer version). 35 of the 81 version 1 spots have a hero line the version 3 charts grade as a mistake; the preflop card says so.

## Preflop charts (`js/profiles.js`)

Each chart holds `freq`: hand → `{ raise, call, fold }`. `raise`/`call` CSV cells take Pio-style weights (`A5s:0.4`), the remainder folds; the two-way columns are 50/50. The engine samples villains with `js/profiles.js#pickAction` (one uniform draw, identical to the old even split) and `js/scenario.js#lineRange` weights combos by frequency. Everything loads through `js/profiles.js#loadCharts` (`js/profiles.js#CHART_FILES`; in Node use `scripts/bank-io.mjs#ensureRanges`).

In version 3 (the current `js/profiles.js#CHART_VERSION`) the solved Pro charts replace the rule-based ones at 100bb and 200bb, except the grouped multiway spots (`vsOpen.<seat>_early/late`, `vs3bet.invested/cold`): nothing calibrates 3-way pots, and at 200bb some solved ones squeezed Q3s. The solver's `vsAllin.invested` loads as `vsAllin.vs5bet`, used only when the shove came over the player's own 4-bet; it calls with small pairs because half the stack is in.

`js/grade.js#gradeDecision`: charts with `ev` (first-in and heads-up spots) grade by EV loss: correct within the chart's margin (0.05bb), a small mistake up to `js/grade.js#SMALL_MISTAKE_BB`, else a mistake; `js/grade.js#evText` is the feedback line, and it marks EVs as rough when the raise faced is more than 10% off the solved size. The other charts accept any action taken at least `js/grade.js#MIX_MIN` of the time.
- `tags` are the legacy flat filters; `facets` (computed, never stored in the bank file) are the taxonomy.

## Preflop solver (`js/preflop.js`)

Solves the 9-handed preflop game per stack depth (`scripts/preflop.mjs solve --stack 100|200`) into mixed Pro charts, `data/preflop/pro-<depth>.csv` (same CSV format as `data/ranges.csv`, generated: never hand-edit), loaded as chart version 3. It models no rake, so calls and borderline opens are slightly loose for a raked live game.

- **Tree** (`js/preflop.js#buildTree`): fold / call / raise at the `js/sizing.js` sizes (5bb open, SB limp, 6bb iso of a limp, 4x 3-bet, 2.5x 4-bet, then all-in; `SNAP_SHARE` applies). No new player may call a single-raised pot that 3 are already in, but a player with money in can always call a raise (a two-player cap on 3-bet pots used to force cold-callers to fold once the opener called a squeeze, which made flat-calling look losing). Players with no voluntary money may only fold or cold 4-bet a 3-bet and fold to a 4-bet. 34.5k decision nodes at 100bb, 44k at 200bb.
- **Hands**: the 169 classes; card removal between players in a pot via `js/preflop.js#COMPAT`; folded players' hands treated as independent. Equity table `data/preflop/equity.json`: sampled all-in equity per class pair (seeded, `scripts/preflop.mjs equity`).
- **Postflop value** (`js/preflop.js#realization`): a pot that sees a flop pays each player `pot x share - invested`. Heads-up, share = `e + sum_k c_k(spr) T_k` per hand pair, with terms `js/preflop.js#TERMS`: position, initiative (last preflop raiser), sharpening `2e-1`, the playability features `js/preflop.js#FEATURES`, and hand-strength hinges on equity vs a random hand (`js/preflop.js#handStrength`: above 0.55 and 0.7, plus pair rank). Every hand feature enters twice, as a difference and times initiative, so a hand can be worth something different to the raiser and the caller. Each term flips sign from the other side, so it is zero-sum. The hinges are 0 for weak hands, which the calibration ranges rarely hold, so those fall back to equity and playability rather than an extrapolated curve; a cubic in `e` (round 2) drove dominated matchups below 0 and made the solver fold TT UTG. Shares are not capped at 1: hands that win stacks win more than the pot. Heads-up single-raised and 3-bet pots then add a matchup correction (`js/preflop.js#matchupShift`): what the flop solves measured beyond the formula per hand, role, depth and matchup (`js/preflop.js#MATCHUPS`; seats in between mix the early and late one, and a matchup nobody measured gets none; in 3-bet pots, measured for BTN and CO opens, it fades to none for an UTG open), also zero-sum. Without it the BB folded 22-99 to a UTG open that the solves say to call, and the BTN called BB 3-bets with 44-66 that they say to fold. Each `c_k` is a mix of `spr / (spr + h)` curves (`js/preflop.js#BASES`), 0 when all-in. 3-way pots pay `1/n + (2/n) sum (pairwise share - 1/2)`, zero-sum for any n.
- **Algorithm**: DCFR, alternating updates, vectorised over classes. Every action keeps a 1e-6 reach floor (`TREMBLE`) so responses to unused lines are trained; without it best responses exploit stale off-path nodes (15-30 bb/100). Iterations default to `scripts/preflop.mjs#DEFAULT_ITERS`: 1000 at both depths (400 left UTG+1 2 bb/100 exploitable at 100bb and UTG 18 bb/100 at 200bb); it runs on every core with the same result for any number of threads (`js/preflop.js#PreflopSolver` `solveCuts`; about 20 min per depth on 8 threads).
- **Charts and EVs** (`js/preflop.js#extractCharts`): per spot and hand, the reach-weighted mix and the EV of each action (`js/preflop.js#PreflopSolver` `actionValues`: opponents play the average strategy, the hand plays its best afterwards, since its own average strategy is noise after an action it almost never takes), written to `data/preflop/ev-<depth>.json` (bb per hand from the start of the hand). Actions within `js/preflop.js#INDIFFERENT_BB` (0.05bb) of a hand's best keep the solver's mix; worse ones are dropped (`js/preflop.js#purify`; `node scripts/preflop.mjs margin` re-applies a smaller margin without solving). With 5bb opens many hands are worth about 0 to open from early position (8 players behind each defend ~3.5% with their best hands), so the solver mixes them at arbitrary frequencies that swing between calibration rounds while their EVs do not: judge rounds and grade by EV, not frequency.
- **Calibration** (`scripts/calibrate.mjs`, `.github/workflows/calibrate.yml`): the realization coefficients are fitted to our postflop solver. For each line in `js/preflop.js#CALIBRATION_LINES` and depth, sampled flops are solved (1% pot) with the ranges the preflop solve sends there (`data/preflop/lines-<depth>.json`); per hand class, the gap between solved EV share and raw equity on the same flop is recorded (`data/preflop/calibration/`, one file per line, seed and part; files from every round are kept, each with its own ranges). One regression over all files fits the coefficients into `data/preflop/realization.json`, which `preflop.mjs solve` uses; ridge is chosen by predicting each round from the others (held-out-round R^2 0.74 after round 7). Four safeguards, each from a round that went wrong: the caller's range is never narrower than half its `data/ranges.csv` chart (`scripts/calibrate.mjs#exploreCaller`) and the opener's holds some borderline opens (`scripts/calibrate.mjs#exploreRanges`), because hands the current solution folds would otherwise never be measured; files where a range is under 1.5% of hands are left out of the fit (a caller holding only QQ is a different game, and these files pulled callers' pairs 0.1-0.3 pots too low); pairs' set and no-set flops are combined at the exact odds (`scripts/calibrate.mjs#targets`) and flops are dealt off whole decks so ranks balance; and every fit prints and stores the mean error per hand group and role (limit 0.05 pot), overall and per line. Check the per-line errors first: R^2 hid the pair error for three rounds, and the overall groups hid it once more by averaging UTG opens with BTN opens. The corrections are fitted to the residuals per matchup as a Gaussian process over hands (`scripts/calibrate.mjs#fitMatchups`): similar hands share evidence, unmeasured ones fall back to their neighbours or 0. Corrections per hand group, tried first, made the BB call 33-77 and fold 88-TT to a UTG open, so every solve also lists pairs out of order (`js/preflop.js#pairOrder`). Limped pots are skipped unless the commit message contains `[limped]`. Repeat rounds until the EVs stop moving. Without the file the default is an unfitted guess.

## Taxonomy (`js/taxonomy.js#DIMENSIONS`)

14 dimensions. Preflop: potType, position, role (aggressor/caller/limper), matchup (seat groups EP/MP/LP/SB/BB, aggressor first), stack, spr, profile. Flop: suits, pairing, highCard, connectivity. Hero hand: heroHand (made class else draw else overcards/air), heroDraw. Turn: turn card kind. `PREFLOP_DIMS` are checked after the preflop, the rest during the board search.

## Specs and plans (`js/spec.js`)

Spec: `{ pot, heroIP, stackBB, profile, seed, texture?, flop?, require?, note? }`. Plan: `{ name, description, solve: { target, maxIterations }, defaults, specs[], sweep: { axes, count, seed } }`. `js/spec.js#expandPlan` validates and expands to a flat list; the same plan always yields the same scenarios. Plans live in `plans/`.

## Export (`js/bank.js#exportSolution`, format 3)

```
{ format: 3, evStep: 0.05, board, turn, pot, stack, start, sizes: [oop, ip], flopSizes, heroP, profile,
  hands: [b64 Uint16 global combo ids, per player], weights: [b64 Float32 range weights, per player],
  eqh: [b64 Uint8 equity*255 per hand, per player], vs: [villain strength flop, turn],
  nodes: [{ s street, p player, c [contrib0, contrib1], base, ag aggression, t action types[], to amounts[],
            k children (node index | {t:'fold'|'show'|'allin'|'next', ...}), q b64 Uint8 strategy (action-major),
            lk locked actions?, ev hero EV per action?, xev vs-profile EV?, eh / xeh b64 Int16 per-hand EVs? }],
  iterations, exploitability (fraction of pot), ms, stats }
```

- Nodes cover the flop and the scenario's actual turn card. Amounts are dollars from the start of the solve.
- `eh`/`xeh` (format 2+): every hero hand's EV per action at hero flop nodes, Int16 × `evStep` dollars, `-32768` = hand impossible there. Read with `js/bank.js#comboEVs`. They make range reps possible. Format 3: each action's EV assumes the hero best-responds afterwards (format 2 used the average strategy, which overstates the loss of actions a hand almost never takes); `xeh` always did (vs the profile).
- Locked actions (`lk`): the hero's other sizes, kept in the tree at ~0.1% so the villain's responses are solved and their EVs are exact.

## Bank file metadata

`meta: { builtAt, solver: { algorithm, target, maxIterations, backend? }, spec, plan }`. `spec` is null for files built before plans existed; `backend` ('js' or 'rust') is missing on files built before the Rust backend (they were JS). The two backends give identical files.

## Drills

- Full hands (`js/drill.js#Drill`): preflop graded vs the Pro chart, then flop/turn/river vs the solution; villain plays the solution skewed by profile (`js/tendencies.js`). Grades by EV loss share of pot: Best ≤1%, Good ≤3%, Inaccuracy ≤8%, else Mistake (`js/drill.js#GRADES`); a locked size is graded `js/drill.js#OFF_SOLUTION`. Two villain ranges are followed: as if it had played the solution (the next live solve's range) and as its profile really plays (`villainRange` of the live spot), which the river and re-solved turn vs-profile EVs are a best response to.
- Rarely reached spots: the solution's frequencies are untrained where play hardly gets, so they can contradict its EVs. `js/bank.js#settle` drops actions that lose over 3% of the pot from such a hand's mix (on load where per-hand EVs exist, else for the hand whose EVs are known) and the UI says so; grades always come from the EVs. When the hero's hand or the villain's range takes its line under 5% of the time, or the hand's turn mix is contradictory, `js/drill.js#Drill` (`settleTurn`) solves that turn live before asking.
- History (`js/history.js`, record formats in `js/leaks.js`): every graded postflop decision and those of the Pre-Flop tab (`js/leaks.js#preflopRecord`; not a drill's preflop, a sample biased toward hands that see a flop). `js/leaks.js#leakProfile` keeps preflop apart, leaves off-solution sizes out of every average, and lists a spot type as a leak only when it beats the largest deviation that shuffled losses give (`js/leaks.js#standouts`: a player without leaks is told of one 10% of the time; a spot type played three times worse than the rest shows after 100-200 decisions).
- Range reps (`js/reps.js`): `repNodes` lists hero flop nodes reached by ≥2% of the range, `dealHand` draws a hand from the hero's range narrowed by the line, `gradeRep` grades with that hand's EVs. `RepScheduler` is a Leitner scheduler counted in reps (`BOX_GAPS`), with missed hands re-dealt 4 reps later; state in localStorage `nlhe-trainer:reps:v1`.

## Rust backend (`native/`, `js/native.js`)

Node-only compute backend for long solves; the browser keeps running `js/solver.js`.

- Split: JavaScript builds the tree (`Solver` with `allocate: false`), `js/native.js` serialises it (hands, weights, card-removal tables, suit-isomorphism maps, every node, river showdown orders, equity matrix for equity leaves, node locks, the DCFR discount schedule) to a temp file, `native/target/release/nlhe-solver` runs the iterations and exploitability checks, and the strategy sums (plus regrets for nodes without sums, or all regrets with `keepRegrets`) load back into the `Solver`. Queries, `exportSolution`, the vs-profile skews and `chooseSizes` stay in JS.
- Exactness: the Rust code repeats `js/solver.js` operation for operation (f64 arithmetic, f32 storage, same summation order, no fused multiply-add; JS computes the `Math.pow` discounts), so results are bit-identical. Threads split chance nodes by card and add the cards' values in card order, so the thread count doesn't change results either. Guarded by `tests/native.test.js` (synthetic spots, resume, a bank file reproduced exactly, and `tests/fixtures/solves.jsonl`: solves recorded from the project's hand studies) and `scripts/native-verify.mjs` (re-solves bank files, diffs the exports).
- Entry points: `js/native.js#nativeSolveFresh` (bank builds: a short-lived Node child builds the tree and writes the input, Rust solves with no JS tree in memory, then the caller builds the tree once without regret arrays and loads the sums), `js/native.js#nativeSolve` (an existing `Solver`), `js/native.js#nativeRun` (like `run(n)`, resumable), `js/native.js#solveTo` (the scripts' run-check-stop loop; JS fallback; `NLHE_RECORD=file.jsonl` records fixtures).
- Binary format: little-endian, magic `NLHS`, version 1 in both `native/src/main.rs` and `js/native.js`; bump both together. The binary validates every index before its unchecked loops.

## Cost model

Solve cost scales with the product of range sizes and tree size. Rust backend vs JS, 4-core cloud VM (`npm run bench:native`, 2026-12-12): 3BP 190x45 hands 1.87 → 0.27 s/iteration (6.9x; 2.5x on one thread), peak 638 → 432 MB; 100bb SRP 133x76 7.3 → 1.0 s/iteration (7.0x; 2.5x on one thread), peak 2.29 → 1.48 GB, 1.24 GB while iterating. JS numbers, measured laptop-class: 4BP seconds, 3BP 10 s-2 min and 30-250 MB, 100bb SRP 8-14 min and 0.7-1.3 GB, 200bb SRP 20-45 min and 1.3-3.7 GB, limped pots larger still. `--dry-run` prints range sizes so plans can be ordered and split.
