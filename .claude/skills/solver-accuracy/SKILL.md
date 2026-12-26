---
name: solver-accuracy
description: Accuracy standards and validation for the CFR solver and drill grading. Use before changing js/solver.js, js/bank.js, tree shape, bet sizing, ranges entering the flop or grading, and when a solver result looks wrong.
---

# Solver accuracy

## The bar

- Exploitability (average best-response gain, as a fraction of the pot) ≤ 0.5% for bank spots; the Solver tab offers 2% / 0.5% / 0.2%. Grades use EV loss as a share of the pot (`js/drill.js#GRADES`), so solution error must stay well under the 1% "Best" band.
- Per-hand EVs are quantised to $0.05 (`js/bank.js#EV_STEP`); strategies to 1/255.

## Validation suite (`tests/solver.test.js`, all must pass)

Closed-form equilibria: Kuhn poker (value −1/18, call/bluff 1/3), AKQ half-street (bluff 1/(P+1), call (P−1)/(P+1)), polarised river with pot and half-pot bets. Engine invariants: flop and turn solves converge below 0.2%; suit isomorphism on/off agree; locked sizes stay out of the solution but get exact EVs; node locks (a station gets no bluffs, an over-bluffer gets called); river subgames inside a turn solve equal independent river solves; profile skews move probability the right way. `tests/reps.test.js` checks per-hand EVs equal the scenario hand's EVs.

## When you change the solver or the export

1. `node tests/solver.test.js`, `node tests/reps.test.js` and `node tests/native.test.js`. The Rust backend (`native/src/main.rs`) mirrors the iteration math, strategies, terminals, chance nodes and best response of `js/solver.js` in the same floating-point order: change both together, then `npm run verify:native -- --max-seconds 120` (re-solves the faster bank spots in Rust; every export must be identical to the stored file). Tree-building and export changes need only the JS side (the tree is serialised). A change that alters results on purpose needs re-recorded fixtures (`NLHE_RECORD=tests/fixtures/solves.jsonl` with `js/native.js#solveTo`) and a bank rebuild.
2. Cross-check against TexasSolver on the shared spots: `node scripts/compare-texassolver.mjs write <dir>`, run its `console_solver -i <id>.txt` per spot, then `node scripts/compare-texassolver.mjs compare <dir>`. Reference results (2026-12-01): river identical; turn values within 0.04% pot; frequencies within 0.5-2 points except the turn call/jam split. A regression beyond these needs an explanation before merge. TexasSolver weights river cards 1/46 vs our exact 1/44 (`TEXAS_DENOM=1` reproduces theirs).
3. If the export or tree changed: `npm run bank -- --rebuild` (re-solves every bank file; hours for the wide SRPs), then `npm run check`.

## Known approximations (state them in the UI, don't hide them)

- One solved size per player per street (a pre-solve picks the most-used), raises 3×, third raise all-in, bets over 60% of the remaining stack become all-in. 3BP/4BP flops use 30%.
- Ranges entering the flop are chart-derived (`js/scenario.js#flopRanges`), which for chart versions 3 and 4 come from our preflop solve (`js/preflop.js`, no rake, modelled postflop value) and for older bank files from hand-written charts. The bubble formats have no flop scenarios: the postflop solver counts chips, not prize money.
- Off the solution's path, frequencies are noise (the average strategy is weighted by the hand's own reach) and EVs are rougher but better: 45 contradictory bank turns solved again to 0.1% kept the best EV play in 42, the most-played action in 12. Where the villain's line is the rare one (under 5% of its range), EV losses can be off by 15-40% of the pot, so drills solve those turns live. `js/bank.js#settle` corrects what is shown; `loadSolution(out, { raw: true })` gives the frequencies as solved. Never judge or grade by raw frequencies there.
- "vs profile" answers are a best response to heuristic skews of the solution (`js/tendencies.js`), not a model fitted to real players.

## Debugging a suspicious spot

Open it in the Solver tab (download or open the bank JSON), browse the line and check: range sizes and weights (a hero hand at 5% weight was off-chart, see `heroInRange`), exploitability, the sizes chosen, and whether the action is a locked size. Re-solve at 0.2% to see whether the answer moves.
