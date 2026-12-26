# .trainer/ (local trainee context)

Everything in this folder except this README is gitignored. It is your own training record on this clone, so the coach agent (see `.claude/skills/coach/SKILL.md`) can see your history and target your gaps.

| File | Written by | What |
|---|---|---|
| `history.jsonl` | `npm start` while you train (the app POSTs each graded postflop decision, and those of the Pre-Flop tab, to `/api/history`) | One JSON record per decision (format in `js/leaks.js`). |
| `profile.md`, `profile.json` | `npm run profile` | Leak profile: spot types (taxonomy facets) where you lose more EV than your average by more than luck explains, mistake patterns (over-folding, missing raises, passivity...), and the same for preflop. |
| `plans/leaks-<date>.json` | `npm run profile -- --plan 10` | Scenario plan aimed at your top leaks; solve with `npm run bank -- --plan .trainer/plans/leaks-<date>.json`. |

On GitHub Pages the app keeps history in the browser only. Use Drills → Your leaks → Export history, then `npm run profile -- --import <file>` to bring it here.

Delete the folder to start fresh.
