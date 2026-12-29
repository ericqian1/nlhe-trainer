# NLHE Trainer

**Live app:** https://ericqian1.github.io/nlhe-trainer/

A static, no-build web app for drilling preflop decisions and raise sizing in 9-handed no-limit hold'em, plus postflop drills against a GTO solver, the solver itself, and a postflop equity and EV-0 calculator.

- You sit in a random seat each hand; the other 8 seats are villains with fixed profiles you choose on **Table setup**: `casual` (limps/overlimps, calls wide), `omc` (only plays monsters), `pro` (GTO-ish) and `tilted` (too wide and aggressive).
- Pick the game on the **Pre-Flop** or **Ranges** tab: live $1/$2 (5bb opens) or standard cash (2.5-3bb opens) at 100, 200, 400 or 800bb, and tournaments (1bb big blind ante) or the money bubble (ICM) at 20, 50, 100 or 200bb.
- Villains act from range charts: `pro` from our own preflop solver, the others from [`data/ranges.csv`](data/ranges.csv). Tournaments seat only Pros. The **Ranges** tab shows every chart as a 13×13 grid, by kind of spot and seat.
- Your fold / call / raise is graded against the **pro** chart for the same spot, by how much EV it gives up (see [Preflop grading](#preflop-grading)).
- Raise amounts are the total you raise *to* ($ in the live game, bb in the others). They are graded against the size the charts were solved with. In the live game that is:

| Raise | Formula |
|---|---|
| Open / iso | 5bb + 1bb per limper |
| 3-bet | (4 + callers) × open size |
| 4-bet | (2.5 + 0.5 × callers) × 3-bet size |
| 5-bet | all-in (2.3 × the 4-bet above 200bb) |

The other formats' sizes are in [`js/formats.js`](js/formats.js). "Exact" means within $1 of the formula live and within 0.1bb elsewhere; "close" means within 10%. A raise to twice the target or more is marked wrong whatever the hand.

### Preflop grading

The Pro charts come from our 9-handed preflop solver, which stores the EV of every action for every hand when you are first in, facing a raise (in tournaments with at most one caller in between), or trading raises with one opponent:

- **Correct** — within 0.05bb ($0.10) of the best action, or 1% of the pot in a big one. When several actions are that close, either is fine.
- **Close** — within that margin too, but Pro almost never does it (a weak open, a break-even 4-bet bluff). It counts as correct; the card tells you what Pro does.
- **Small mistake** — costs up to 0.15bb ($0.30), or 4% of the pot after a call (6% from 400bb up, at most 1bb, and not facing an all-in): the postflop model can be off by about that much.
- **Mistake** — costs more, or isn't part of the strategy (open-limping outside the small blind).

Everywhere else there is no EV to grade with, and any action the Pro chart takes at least 10% of the time is correct: limpers other than the small blind, and in cash and live games a raise with a caller (rule-based charts, because nothing measures 3-way pots yet), and pots with more players in (solved, but averaged over many lines).

Against a `casual`, `omc` or `tilted` opponent (cash and live games) the card also shows the **adjustment**: the most profitable play against a table of that profile, and what it gains over yours. It assumes they play their chart nine times in ten and GTO the tenth, and a hand leaves GTO only for more than 4% of the pot. Pairs that GTO plays call rather than fold to a raise of under 8% of the stack (KK 16%), since they can flop a set. Your grade stays GTO. The Ranges tab has the full adjusted charts under each profile's **How to adjust**. They count preflop mistakes only, so hands that profit from outplaying a weak player later (small pairs, suited connectors) are undervalued. There are none with three or more limpers in, or in tournaments: the profiles describe live cash players.

What the solved charts assume:

- **No rake.** In a raked $1/$2 game play a little tighter than they do, above all with calls and borderline opens.
- **Fixed sizes** per format, one per raise (plus all-in at 20 and 50bb). Against another size the EV is marked as rough.
- **Equal stacks.** The bubble charts are for one player off the money in a 1,000-entry tournament paying 150.
- **Estimated postflop play**: the value of seeing a flop is a model fitted to thousands of flops solved with our postflop solver, not a full solve of every board. Its error is usually a few tenths of a bb for a hand that calls a raise, and more in 3-bet pots and multiway, so don't read much into small EV differences or the order of borderline hands.

On the **Pre-Flop** tab, keyboard: `F` fold, `C` call/check, `R` jump to the raise box (Enter submits), `A` all-in where the charts have it as its own option, `Enter` next hand.

## Equity checker

The **Equity** tab computes your equity against a known hand or a range, preflop or on any street. Postflop, every remaining turn/river card is enumerated exactly. Preflop (empty board) is exact against a single hand (all 1,712,304 boards) and simulated against a range (~600k random boards, shown with its ±95% margin):

1. **Your hand** — click your two cards in the 52-card picker.
2. **Board** — leave empty for preflop, or click 3, 4 or 5 cards (flop, turn, river).
3. **Villain** — either *Exact hand* (two cards from the same card picker) or *Range*: drag across the matrix to paint hands, or load any villain chart (raise + call, raise only, or call only). Combos blocked by known cards are removed.
4. **Pot & bet** — pot before the betting (default 50bb = $100), your bet already in (if you're facing a raise), and villain's bet/raise-to. The **bb / $** toggle switches inputs and results between big blinds and dollars (1bb = $2).

Press **Compute equity**. The result shows win/tie/lose, your equity against each hand in the range (heat map), and the EV-0 threshold: the largest bet (or raise-to) you can call on pure equity. With equity `E`, pot `P`, your bet `h` and villain's bet/raise-to `R`:

- calling costs `R − h` to win a final pot of `P + 2R`, so the required equity is `(R − h) / (P + 2R)`
- EV of calling = `E·(P + 2R) − (R − h)`
- break-even size `R* = (E·P + h) / (1 − 2E)`; at `E ≥ 50%` every call is +EV
- **EV-neutral bet (if you bet first):** villain calls `B` to win `P + 2B` with equity `1 − E`, so their call breaks even at `B* = (1 − E)·P / (2E − 1)`. Bet more than `B*` and calling is a mistake for them; at `E ≤ 50%` there is no value bet (check).

These treat the bet or call as the last money in — no implied odds, future betting or fold equity.

## Editing ranges

Each row of `data/ranges.csv` is one chart: `profile, spot, raise, call, raise_or_call, raise_or_fold, call_or_fold`. Hands in no column fold. Tokens are space-separated standard notation: `77+`, `55-22`, `A9s+`, `KTo+`, `A5s-A2s`, `AKo`, `AK`.

Charts are mixed strategies. A `raise` or `call` token can carry a weight, Pio-style: `A5s:0.4` raises 40% of A5s; a hand may be weighted in both columns and the rest folds. The two-way columns split 50/50. For Pro, the CSV is only used where the preflop solver has no chart: facing limpers and lines it almost never takes. The solved charts are in `data/preflop/charts/` and are generated, so edits there are overwritten. The rule-based Pro charts mix their raise *mix-ins* by approximate rule (`MIX_RULES` in `js/profiles.js`), never adding or removing a hand; hands with an explicit weight are left as written. The grid splits each cell by frequency, and the trainer shows an RNG number (0-99) for playing mixes.

Spots, from most to least specific (the app uses the first one a profile defines):

| Situation | Specific spot ids | Generic |
|---|---|---|
| Folded to you | `rfi.UTG` … `rfi.SB` | `rfi` |
| Facing limpers | `limped.EP` / `MP` / `LP` / `SB` / `BB` | `limped` |
| Facing an open | `vsOpen.{IP,SB,BB}_{early,late}` (raiser UTG–LJ = early) | `vsOpen` |
| Facing 3-bet / 4-bet / all-in | `vs3bet.invested` / `vs3bet.cold` (same for `vs4bet`, `vsAllin`) | `vs3bet`, … |

A hand may appear in only one column per row; `npm test` checks this.

## Postflop drills

The **Drills** tab deals a full 9-handed hand: preflop is played from the charts (your preflop decisions are graded as on the Pre-Flop tab), the pot narrows to you and one villain, then you play flop, turn and river against that villain.

- Every postflop decision is graded against a range-vs-range solve of the spot: **Best** (loses ≤1% of the pot vs the solution), **Good** (≤3%), **Inaccuracy** (≤8%) or **Mistake**. A size outside the solved strategy is graded **Off-solution** (its EV assumes the villain doesn't adjust to it).
- Next to the GTO answer the card shows the best action **vs the villain's profile**: a best response to the solved strategy skewed by that profile's tendencies (casual calls too much, omc folds without a strong hand, tilted over-bluffs and over-calls).
- You may pick any size: check/fold, 30%, 70%, 100%, 150% pot or all-in. The solution uses fold/check plus **one** size per player (the size its quick pre-solve uses most). Other sizes stay in the tree with the opponent's responses solved, so off-size choices are graded with a real EV.
- Filter the bank by pot type (limped, SRP, 3-bet, 4-bet), position (IP/OOP), stack depth, villain profile and flop texture.

The flop and the scenario's turn come from the precomputed bank in [`data/bank/`](data/bank/). The river, and turns you reach with a different size, are solved live in a Web Worker.

**Range reps** (toggle at the top of the Drills tab) are quick flop decisions: a random hand from your range, as your line narrows it, at a solved flop node, graded with that hand's own EVs (GTO and vs profile). Keys `1`-`6` act, `Enter` deals the next. Spaced repetition: a spot you miss comes back within a few reps and the exact hand is re-dealt; spots you get right come back less often. Progress is kept in your browser. One solved flop gives hundreds of distinct reps.

## Solver

The **Solver** tab exposes the same engine. Generate a spot (pot type, position, stack depth, villain, texture or a custom flop), see the memory and time estimate, solve it, then browse the solution: an action-line navigator, a 13×13 strategy grid, per-combo frequencies and EVs, and range summaries. A solved spot can be played as a drill, saved to your browser's bank, or downloaded as JSON.

How it works:

- **Discounted CFR** (α=1.5, β=0, γ=2) on the full game tree from the flop to the river, with every turn and river card (no abstraction of runouts, no "betting stops after this street").
- **Lossless suit isomorphism**: suit permutations that fix the board and both ranges are solved once. A two-tone flop needs ~39% fewer nodes, a monotone flop ~71%.
- **Exact card removal** at showdowns and chance nodes, Float32 storage, and pruning of subtrees the opponent never reaches.
- Accuracy is reported as **exploitability in % of the pot**. Bank spots target 0.5%; the Solver tab offers 2% (fast), 0.5% and 0.2%.
- **Rust backend** for offline solves (bank builds, scripts): `npm run build:native` (needs [Rust](https://rustup.rs)). It runs the same iterations natively and multi-threaded with bit-identical results (`tests/native.test.js`); the browser keeps the JavaScript solver.
- Measured on a laptop-class machine: a narrow 3-bet pot flop takes ~0.4 GB and ~1 minute to 0.3%; wide single-raised and limped pots need 1.3 to 4 GB and several minutes to tens of minutes.

**Node locking.** In the strategy browser, open *Node lock* on any flop node: lock the acting player's whole range to frequencies you set (each hand keeps its preferences from the solution, scaled to match), or lock a single hand class picked in the grid, then re-solve. The other player's strategy becomes the best response to the lock. Locks are flop-only.

Validation (`tests/solver.test.js`), all against published equilibria:

- **Kuhn poker** (played as a river with three disjoint hands): the first player's value is −1/18 ante, the second player calls the middle hand 1/3 and bluffs 1/3, and the first player bets its best hand 3× as often as it bluffs.
- **AKQ half-street game** (Chen & Ankenman): bluffs 1/(P+1), calls (P−1)/(P+1).
- **Polarised river** (nuts + air vs a bluff-catcher), pot and half-pot bets: bluff ratio, minimum defence and both EVs.
- **Node locks**: a station that always calls gets no bluffs; an over-bluffer gets called every time.
- Turn and flop solves converge below 0.2% with constant-sum values; isomorphism on and off agree.

`scripts/compare-texassolver.mjs` cross-checks against [TexasSolver](https://github.com/bupticybee/TexasSolver) (open source, results aligned with PioSolver by its author) on turn and river spots whose trees match exactly: `write <dir>` makes its input files, you run its console solver, and `compare <dir>` prints both solvers' frequencies node by node. TexasSolver is not bundled or called by the app. Results on 2026-12-01:

| Spot | Range frequencies (reached nodes) | TexasSolver's solution in this solver's game |
|---|---|---|
| River, pot-size bet | within 1.1 points | 0.07% pot exploitable (its own figure: 0.07%); OOP value 75.79 vs 75.77 |
| Turn, 3-bet pot, pot-size bet | within 0.5 points, except the call/jam split facing a bet (5 vs 0–14 points) | 0.78% pot; OOP value 23.35 vs 23.39 |
| Turn, single-raised pot, half-pot bet | within 2 points | 0.41% pot; OOP value 31.25 vs 31.25 |

The river agrees exactly. On turns the values agree to 0.04% of the pot but TexasSolver's mix is slightly exploitable here; part of that is a modelling difference (TexasSolver weights each river card by 1/46 instead of the exact 1/44 for a given pair of hands, see `TEXAS_DENOM=1` in the script), and this solver's river subgames inside a turn solve match independent river solves (a regression test).

## Donkey Test

[Donkey Test](https://ericqian1.github.io/nlhe-trainer/donkey.html) is a 52-question quiz rebuilt from write-ups of the old donkeytest.com. Take it with the answers at the end or after each question. The key is what that test most likely wanted, not solver output; questions where strong or modern play disagrees are marked. Progress is kept in your browser.

## Building the scenario bank

```sh
npm run coverage                      # rewrite docs/coverage.md (the gap map) and data/bank/index.json
npm run coverage -- --suggest 20 --out plans/gaps.json   # a plan that fills the biggest gaps
npm run bank -- --plan plans/gaps.json --dry-run         # generate only: ids, range sizes, facets
npm run bank -- --plan plans/gaps.json --parallel 2      # solve; resumable
npm run bank -- --pot 3BP --oop --stack 200 --texture monotone --count 3
npm run bank -- --rebuild             # re-solve every bank file from its stored scenario
npm run check                         # validate bank files, generated files and the agent context
```

Every scenario is described by 15 facets ([`js/taxonomy.js`](js/taxonomy.js)): pot type, position, preflop role, seat matchup, game, stack depth, SPR, villain profile, flop suits/pairing/high card/connectivity, the hero's made hand and draw, and the turn card's kind. Plans ([`plans/`](plans/)) are reproducible lists of specs; a spec can `require` any facet values. [`docs/coverage.md`](docs/coverage.md) lists what the bank covers and what it is missing. Each child process gets 4 GB of heap; use `--parallel 1` for the widest spots on a 16 GB machine.

Working on this repo with Claude Code: [`CLAUDE.md`](CLAUDE.md) and [`.claude/`](.claude/) hold the agent context (skills for generating scenarios and solver accuracy, a poker-instructor audit subagent, and hooks that keep the coverage map and docs current).

## Approximations

- **One bet size** per player per spot (the solution shape asked for). Raises are 3× and the third raise is all-in.
- **Ranges entering the flop** come from the charts: a Pro's from the preflop solve of the format, the other profiles' from the CSV. Every stored spot follows a preflop line those solved charts play.
- **Rule-based charts at 200bb and deeper** (facing limpers) are the 100bb ones adjusted by rule: facing limpers or an open, wherever the 100bb chart flats it also flats every pocket pair, 54s–T9s and 64s–T8s; facing a 3-bet it adds pairs and suited connectors only when the caller is in position; facing a 3-bet or 4-bet, value re-raises other than AA/KK (QQ, JJ, TT, AK, AQs) become raise-or-call while bluffs stay raise-or-fold.
- **Profile tendencies** are heuristics applied to the solved strategy by hand strength; the "vs profile" answer is a best response to that skewed strategy, on every street against the range the profile really arrives with.

## Running locally

ES modules and `fetch` need a web server, not `file://`:

```sh
npm start        # http://localhost:8080
npm test         # engine, range, solver and drill checks, plain Node (no dependencies)
npm run bank     # (re)build the precomputed drill bank, see below
```

## Deploying

GitHub Pages serves the repo root directly — no build. In the repo's **Settings → Pages**, set Source to *Deploy from a branch*, branch `main`, folder `/ (root)`.

## Granular Pro ranges

Pro RFI charts and position-pair responses are transcribed from the
[Casino.org / Replay Poker preflop PDF](https://www.casino.org/blog/wp-content/uploads/Preflop_charts_final.pdf).
These charts have discrete actions, with value and bluff raises both represented
by `raise`, and small-blind limps represented by `call`. No mixed frequencies are inferred.

Exact spots use `vsOpen.<player>.<opener>`, `vs3bet.<opener>.<3-bettor>`, and
`vsLimpRaise.SB.BB`. Grouped opponent labels are expanded into separate rows.
The source's ambiguous `UTG vs LJ+2 3bet` chart is excluded from active lookup.

Exact open-response charts apply only when there are no limpers or prior callers.
Exact 3-bet-response charts apply to the original opener in a pot without limpers
or third-party calls. The SB limp/BB raise chart has its own lookup. Existing
broad ranges remain the fallbacks for cold decisions, multiway pots, and situations
not covered by the source. Other villain profiles and sizing rules are unchanged.

The source does not specify stack depth or raise-size assumptions. These ranges
are a transcription, not a verified solver solution for this trainer's 100bb game.
