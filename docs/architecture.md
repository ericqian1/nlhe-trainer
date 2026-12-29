# Architecture and formats

Reference for agents and contributors. Procedures are in `.claude/skills/`; rules in `CLAUDE.md`.

## Data flow

```
data/ranges.csv, data/preflop/charts/<format>.json ──> js/profiles.js (per-hand frequencies and EVs)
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

`{ version, id, seed, boardSeed, button, heroSeat, seatProfiles[9], stackBB, format?, heroLine[], chartVersion?, profile, heroPos, villainPos, heroIdx, villainIdx, heroIP, potType, hero[2], villain[2], board[5], pot, stacks: {hero, villain}, tags[], preflopLog[], heroInRange }`

- `id` = `<potType>-<heroPos>v<villainPos>-<stackBB>bb-<flop>-<seed base36>`, with the family before the depth outside the live game (`mtt-50bb`).
- `format` (missing = the live game at `stackBB`): a `js/formats.js#FORMATS` id, any but the bubble ones. Amounts are $ at 1bb = $2 in every format.
- Replay: `playPreflop(scn)` re-deals from `seed` and re-applies `heroLine`; `scripts/bank-io.mjs#verifyReplay` checks cards, pot and stacks match.
- `chartVersion` (missing = 1): the preflop chart version villains sampled from and flop ranges were weighted by. 1 = `data/ranges.csv` as written; 2 = plus `js/profiles.js#MIX_RULES`; 3 = the first preflop solve's Pro charts; 4 = the solve of the hand's format. Replays use the stored version, so old files keep reproducing; new scenarios get `js/profiles.js#CHART_VERSION`. `--rebuild` keeps a file's version (new seeds are needed to move a spot to a newer version). The bank is on version 4: `js/scenario.js#lineProblems` checks a line against the current charts (`solvedLine` in a spec asks for it), and `scripts/bank-io.mjs#validateBankFile` warns about files that fail it.

## Preflop charts (`js/profiles.js`)

Each chart holds `freq`: hand → `{ raise, call, fold, jam? }` (`jam`: all-in where the format also has a smaller raise). `raise`/`call` CSV cells take Pio-style weights (`A5s:0.4`), the remainder folds; the two-way columns are 50/50. The engine samples villains with `js/profiles.js#pickAction` (one uniform draw, identical to the old even split) and `js/scenario.js#lineRange` weights combos by frequency. Everything loads through `js/profiles.js#loadCharts` (`js/profiles.js#CHART_FILES`; in Node use `scripts/bank-io.mjs#ensureRanges`).

In version 4 (the current `js/profiles.js#CHART_VERSION`) `js/profiles.js#lookup` names the hand's line with the same function the solver does (`js/charts.js#spotsFor`, from the engine's `hist`) and takes that spot of the format's solved charts (`js/profiles.js#formatCharts`), exact before grouped. Lines the solver doesn't have (limpers other than the SB, lines it plays under 0.2%) use version 2's rule charts, tightened versus early opens. Format files load on first use: Node reads them, the browser fetches them first (`js/format-ui.js#ensureFormat`). Sizes come from `js/formats.js#raiseSize` for the solver and the table alike (`js/sizing.js#targetRaise`; the live formulas stay in $ so old seeds replay).

In version 3 the first solver's Pro charts replace the rule-based ones at 100bb and 200bb, except the grouped multiway spots (`vsOpen.<seat>_early/late`, `vs3bet.invested/cold`): nothing calibrates 3-way pots, and at 200bb some solved ones squeezed Q3s. Version 4 keeps the rule charts for an open and a caller in cash and live games (`scripts/preflop.mjs`, `OPEN_AND_CALLER`: the solver's callers hold only big hands, so it folds TT there); tournaments use the solved ones, which are rough. The solver's `vsAllin.invested` loads as `vsAllin.vs5bet`, used only when the shove came over the player's own 4-bet; it calls with small pairs because half the stack is in.

`js/grade.js#gradeDecision`: charts with `ev` (spots with one exact line) grade by EV loss: correct within the chart's margin (0.05bb, or 1% of the pot if that is more), a small mistake up to `js/grade.js#SMALL_MISTAKE_BB` or `js/grade.js#SMALL_MISTAKE_POT` of the pot after a call (the model's error; `js/grade.js#SMALL_MISTAKE_POT_DEEP` from 400bb up, `js/grade.js#SMALL_MISTAKE_MAX` at most, never facing an all-in), else a mistake; `js/grade.js#evText` is the feedback line, and it marks EVs as rough when the raise faced is more than 10% off the solved size. The other charts accept any action taken at least `js/grade.js#MIX_MIN` of the time.
- `tags` are the legacy flat filters; `facets` (computed, never stored in the bank file) are the taxonomy.

## Preflop solver (`js/preflop.js`)

Solves the 9-handed preflop game of every format in `js/formats.js#FORMATS` (`node scripts/preflop.mjs solve --format cash-100`) into `data/preflop/charts/<format>.json`: per spot and hand, the mix and the EV of every action. Generated: never hand-edit. The iterations run in Rust (`native/src/bin/preflop.rs`, about a minute per 1,000 on 4 cores) over a tree and payoffs that JavaScript builds and `js/preflop-native.js` serialises; `js/preflop.js#PreflopSolver` is the same solver in plain JavaScript, kept as the reference the tests compare with. `data/preflop/pro-100.csv`, `pro-200.csv` and their `ev-*.json` are the frozen chart version 3 (the first solver, 5bb opens); nothing regenerates them.

- **Formats** (`js/formats.js`): `cash-*` (2.5-3bb opens) and `live-*` (the trainer's 5bb opens, `js/sizing.js`) at 100, 200, 400 and 800bb; `mtt-*` (1bb big blind ante, chip EV) and `bubble-*` (the same tables under ICM) at 20, 50, 100 and 200bb. No rake. Every raise size a chart assumes is in the chart file (`to`).
- **Tree** (`js/preflop.js#buildTree`): fold / call / raise at one size per level, plus all-in where a format's `jam` lists the level. No open-limps except the SB's. A single-raised pot takes 3 players, 4 when the BB closes the action; one cold call of a 3-bet; cold players fold to a 4-bet; from a 5-bet on only the player re-raised may raise, the others in the pot call or fold. (They used to fold outright. Their 3-bet was then dead money, so the solver 5-bet anything over a cold 4-bet, and the equilibrium had no 3-bets at all in some seats: after a tree change compare 3-bet widths across seats, `gains` won't show it.) A raise that leaves under `snap` of the stack is all-in.
- **Hands**: the 169 classes; card removal between players in a pot via `js/preflop.js#COMPAT`; folded players' hands treated as independent. `data/preflop/equity.json` (`scripts/preflop.mjs equity`) holds exact all-in equities and tie chances for every class pair, and the 3- and 4-way shares fitted to sampled deals (`js/preflop.js#equityTables`): within 0.01-0.02 per class against ranges, where averaging pairwise equities put AA 0.1 too high.
- **ICM** (`js/icm.js`, `js/preflop.js#payoffs`): Malmuth-Harville over the whole field (`js/icm.js#ICM_BUBBLE`: 1,000 entries, 150 paid, 151 left, equal stacks, min-cash 1.6 buy-ins). Values are prize money in units of the average prize value of one big blind. A flop pot is valued as winning the pot plus, or losing, the chips players usually still put in (`js/preflop.js#committed`); the postflop play itself is the chip-EV one.
- **Postflop value** (`js/preflop.js#realization`): a pot that sees a flop pays each player a share. Heads-up, share = `e + sum_k c_k(spr) T_k` per hand pair, with terms `js/preflop.js#TERMS`: position, initiative (last preflop raiser), sharpening `2e-1`, the playability features `js/preflop.js#FEATURES`, and hand-strength hinges on equity vs a random hand (`js/preflop.js#handStrength`: above 0.55 and 0.7, plus pair rank). Every hand feature enters twice, as a difference and times initiative. Each term flips sign from the other side, so it is zero-sum. The hinges are 0 for weak hands, so those fall back to equity and playability rather than an extrapolated curve; a cubic in `e` once drove dominated matchups below 0. Each `c_k` is a mix of `spr / (spr + h)` curves (`js/preflop.js#BASES`), 0 when all-in. Heads-up pots then add a matchup correction (`js/preflop.js#matchupShift`): what the flop solves measured beyond the formula per hand, role and matchup (`js/preflop.js#MATCHUPS`; seats in between mix the early and late one, a matchup nobody measured gets none), interpolated between the measured SPRs of the same family, also zero-sum. Multiway pots add 2/n of each pair's formula to the all-in share: nothing calibrates them.
- **Algorithm**: DCFR, alternating updates, vectorised over classes. Every action keeps a 1e-6 reach floor so responses to unused lines are trained; without it best responses exploit stale off-path nodes. Solves stop when no seat gains 0.05 bb/100 from a best response, or after `scripts/preflop.mjs#DEFAULT_ITERS` iterations; each chart file lists the gains.
- **Charts** (`js/preflop.js#extractCharts`, file format in `js/charts.js`): spot ids are explained at `js/charts.js#spotsFor`. EVs are in bb from the start of the hand; opponents play the average strategy and the hand plays its best afterwards, since its own average strategy is noise after an action it almost never takes. Actions within `js/preflop.js#INDIFFERENT_BB` (0.05bb) of a hand's best keep the solver's mix; worse ones are dropped (`js/preflop.js#purify`). Many hands are worth about 0 to open from early position, so their frequencies swing between rounds while their EVs do not: judge rounds and grade by EV, not frequency. Spots whose last raise is made with under 0.2% of hands are left out.
- **Player profiles** (`js/exploit.js`, `node scripts/preflop.mjs exploit`; cash and live formats): `data/preflop/exploits/<format>-<profile>.json` holds, per seat and spot, the EV of every action when all eight opponents play that profile's `data/ranges.csv` charts and the seat plays its best to the end of the hand, same tree and postflop model, plus open-limps (spots `limped.<seat>.<n>limp`, one or two limpers). Opponents leave their chart for GTO `js/exploit.js#OFF_CHART` of the time, so that one missing combo does not decide a hand. A hand keeps its GTO mix unless moving gains more than `js/exploit.js#ADJUST_POT` of the pot. Only preflop mistakes count: postflop value is the solution's. The trainer shows it when the raiser, or all limpers and everyone still to act, share a profile (`js/profiles.js#targetProfile`, `js/grade.js#adjustment`); grading stays on GTO. Each file names the solve it was built next to: re-run `exploit` after every `solve` (tested).
- **Calibration** (`scripts/calibrate.mjs`, `.github/workflows/calibrate.yml`): the postflop model is fitted to our postflop solver. For each line in `js/preflop.js#CALIBRATION_LINES` and format, sampled flops are solved to 2.5% pot (1% in the first rounds; a hand's value moves by about 0.1 pot from flop to flop, so more flops beat closer solves; `js/native.js#nativeValues`) with the ranges the preflop solve sends there (`data/preflop/lines/`); per hand class, the gap between solved EV share and raw equity on the same flop is recorded (`data/preflop/calibration/`; files from every round are kept, each with its own ranges, the ones named by depth alone are `live-*`). One regression over all files fits the coefficients, ridge chosen by predicting formats and rounds left out; the corrections are a Gaussian process over hands on the residuals (`scripts/calibrate.mjs#fitMatchups`): similar hands share evidence (pairs less, and they may stray further from the regression; a higher pair is never worth less than a lower one, `scripts/calibrate.mjs#orderPairs`), unmeasured ones fall back to their neighbours or 0, and each format starts from the fit to all formats at a similar SPR. Safeguards, each from a round that went wrong: hands that take a line a little less often than they might are mixed into its ranges (`js/preflop.js#rangesAlong`), or a hand the solution wrongly folds would never be measured, and 77+ and AK stay in every calling range at a token weight; files where a range is under 1.5% of hands are left out of the fit; pairs' set and no-set flops are combined at the exact odds (`scripts/calibrate.mjs#targets`) and flops are dealt off whole decks so ranks balance; what the sampled flops gave a hand above or below its exact preflop equity is taken off again (`scripts/calibrate.mjs#flopSlopes`, about half of the variance; without it 7 flops made the BB call 43o and fold J9o against the BTN); and every fit stores the mean error per hand group and role (limit 0.05 pot), overall and per line with its flop-to-flop standard error, and the R^2 on held-out flops. Check the per-line errors first: overall numbers hid real errors twice. Every solve also lists pairs out of order (`js/preflop.js#pairOrder`).

## Taxonomy (`js/taxonomy.js#DIMENSIONS`)

15 dimensions. Preflop: potType, position, role (aggressor/caller/limper), matchup (seat groups EP/MP/LP/SB/BB, aggressor first), game (live/cash/mtt), stack, spr, profile. Flop: suits, pairing, highCard, connectivity. Hero hand: heroHand (made class else draw else overcards/air), heroDraw. Turn: turn card kind. `PREFLOP_DIMS` are checked after the preflop, the rest during the board search.

## Specs and plans (`js/spec.js`)

Spec: `{ pot, heroIP, stackBB, format?, profile, seed, texture?, flop?, require?, note? }`. Plan: `{ name, description, solve: { target, maxIterations }, defaults, specs[], sweep: { axes, count, seed } }`. `js/spec.js#expandPlan` validates and expands to a flat list; the same plan always yields the same scenarios. Plans live in `plans/`.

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
