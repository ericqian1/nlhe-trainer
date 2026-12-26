#!/usr/bin/env node
// What the solver says about a bank spot, for coaching: read the answer here instead of
// digging in data/bank/*.json.
//
//   node scripts/spot.mjs ID                         the hero's decision nodes, flop and turn
//   node scripts/spot.mjs ID --node N [--hand AsKd]  the spot, and the hand's GTO frequency and EV
//                                                    per action (default: the scenario's hand)
//
// Every hand has EVs on the flop; on the turn only the scenario's own hand does. Rivers
// aren't stored: the app solves them live.

import { bankItems, spotText, solverText, truthFor, truthAt, actionLabel } from './eval-lib.mjs';
import { pathTo, reachOf, villainShare, RARE } from './eval-streets.mjs';
import { handCombo, comboStrategy } from '../js/bank.js';

const [id, ...rest] = process.argv.slice(2);
const opt = (name) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : undefined);
const quit = (msg) => {
  console.error(msg);
  process.exit(1);
};
if (!id || id.startsWith('--')) quit('usage: node scripts/spot.mjs SCENARIO_ID [--node N] [--hand AsKd]');
const item = bankItems().find((x) => x.scn.id === id);
if (!item) quit(`${id} is not in the bank: there is no solver answer for it.`);
const { scn, sol } = item;

if (opt('node') === undefined) {
  console.log(`${id}: flop ${scn.board.slice(0, 3).join(' ')}, turn ${scn.board[3]}, hero ${scn.hero.join('')}. Hero decisions:`);
  sol.nodes.forEach((node, idx) => {
    if (node.p !== sol.heroP) return;
    const line = pathTo(sol, idx).map((p) => `${sol.nodes[p.node].s ? 'turn ' : ''}${p.who === 'hero' ? 'H' : 'V'} ${actionLabel(sol.nodes[p.node], p.a, sol.pot)}`);
    console.log(`  ${idx} ${node.s ? 'turn' : 'flop'}: ${line.join(', ') || 'first to act'}`);
  });
} else {
  const idx = Number(opt('node'));
  const node = sol.nodes[idx];
  if (!node || node.p !== sol.heroP) quit(`Node ${opt('node')} is not a hero decision (run without --node for the list).`);
  const hand = opt('hand') ? opt('hand').match(/[2-9TJQKA][cdhs]/g) : scn.hero;
  if (!hand || hand.length !== 2) quit('--hand like AsKd');
  const board = scn.board.slice(0, 3 + node.s);
  if (hand[0] === hand[1] || hand.some((c) => board.includes(c))) quit(`${hand.join('')} is impossible on ${board.join(' ')}.`);
  const combo = handCombo(hand);
  const rep = { idx, path: pathTo(sol, idx) };
  console.log(`${spotText(scn, sol, rep, hand)}\n`);
  const own = combo === handCombo(scn.hero);
  const truth = truthFor(sol, rep, combo, scn.profile) || (own && node.ev ? truthAt(sol, node, combo, node.ev, scn.profile !== 'pro' ? node.xev || null : null) : null);
  const freq = comboStrategy(sol, node, combo);
  if (truth && reachOf(sol, rep.path, combo) < RARE) truth.unsettled = true;
  if (truth) console.log(`${solverText(truth, scn.profile)}\n${truth.unsettled ? 'Judge the spot by its EVs' : `The spot is ${truth.confidence}`}.\nPot ${truth.potBB}bb. EVs count from the start of the flop, so folding costs what went in since.${scn.profile !== 'pro' && !truth.xev ? ` No EV vs ${scn.profile}: that profile never plays this line.` : ''}${node.s && villainShare(sol, rep.path) < RARE ? '\nThe villain hardly ever gets here in the solution, so these stored EVs can be far off: play the line in the Drills tab, which solves this turn live, before calling anything here a mistake.' : ''}`);
  else if (freq) console.log(`GTO frequencies: ${node.t.map((_, a) => `${actionLabel(node, a, sol.pot)} ${Math.round(freq[a] * 100)}%`).join(', ')}. No EVs are stored for this hand here.`);
  else console.log('This hand is not in the hero\'s range here, so there is no solver answer for it.');
}
