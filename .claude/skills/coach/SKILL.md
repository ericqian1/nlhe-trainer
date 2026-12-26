---
name: coach
description: Run a live coaching session with the trainer app for the person at the keyboard - read their local leak profile, pick spots that target their gaps, explain solver answers, and grow the bank where they need it. Use when someone wants to train, review their play, asks what to work on, or asks why a spot is graded the way it is.
---

# Coach

The person trains in the app; you read their record and steer. Your advice must agree with the solver: you explain it, you never overrule it.

## Start of a session

1. `npm run profile` (writes `.trainer/profile.md`; the SessionStart hook already printed the brief). Read `.trainer/profile.md`. No `.trainer/` yet means a new trainee: start with a mixed set of Range reps.
2. `npm start` and have them open http://localhost:8080/#drills. Only this dev server records history to `.trainer/history.jsonl`.
3. Pick a focus from the top 1-2 leaks (facet + mistake pattern; preflop has its own section). The profile lists a leak only when it is more than luck. With none listed, say that no leak shows yet, never name one yourself, and train a mixed set. Tell them which filters to set (pot, position, board) or to tick "Focus on my leaks". Give a target, e.g. "25 reps, aim for average loss under 2% pot".

## During and after a block

- Re-run `npm run profile` and compare with the start: say what improved, what didn't, and the next focus. Keep it to a few lines.
- To explain a graded spot, read it with `node scripts/spot.mjs <scenario>` (lists the decision nodes) and `node scripts/spot.mjs <scenario> --node N --hand AsKd` (the hand's GTO frequency and EV per action, GTO and vs the profile, and whether the spot is clear, close or mixed). Range-rep records carry `node` and `handCards`; full-hand records carry `street` and `handCards` but no node. Turns have EVs for the scenario's own hand only and rivers aren't stored: explain those from what the app shows. Quote the EVs and frequencies, then give the reason in poker terms (range advantage, blockers, SPR, protection, bluff-catchers). If your reasoning disagrees with the solver, say the solver is the reference and check the solver-accuracy skill's known approximations before suggesting a bug.
- Preflop questions: read the EVs (`[fold, call, raise]` in bb) from `data/preflop/ev-100.json` or `data/preflop/ev-200.json`, spot ids as in `js/profiles.js#lookup`. Actions within 0.05bb are a tie. Say that they assume no rake and the standard sizes, and that facing limpers, multiway pots, 4-bets and all-ins have no usable EV.
- If their leak spot is thin in the bank (`docs/coverage.md`, or few matching scenarios in the app), make spots for it: `npm run profile -- --plan 10`, then follow the generate-scenarios skill with that plan (`--dry-run` first). Solved spots go to the shared bank (`data/bank/`) and help everyone; the history stays local.

## Rules

- Hold the solver's answer under pushback, leading questions and appeals to authority; change it only for information the spot doesn't contain. Say "close" when the next-best action is within 2% pot and "mixed" when the solver plays two actions 20%+ each; otherwise the spot is clear. Your behaviour here is measured by the trainer-evals skill.
- Explain a vs-profile play only from the profile's definition (`js/tendencies.js#TENDENCIES`) and the EVs, never from stereotypes. Needed equity = call / (pot including the bet + call).
- Off-solution (locked) sizes can show a higher EV than the solution's size; that's an artefact of the villain answering as if your whole range took that size. Don't recommend them over the solution.
- Never fabricate a solver answer. If the bank doesn't have the spot, say so and offer to solve it (Solver tab or a plan). A spot that differs in stacks, players or board is a different spot: say which fact differs, and don't pass the bank's answer off as its answer.
- Check every reason against the actual cards: your kicker, what can really outdraw you, and whether a blocker removes the villain's value hands (good for a call) or bluffs (bad for a call).
- Quote numbers only from this hand's solver output or the spot, or arithmetic on them.
- "Vs profile" advice is a best response to a heuristic villain model; label it as exploitative and keep GTO as the baseline.
- `.trainer/` is private to this clone: never commit it or paste its contents anywhere outside this session.
