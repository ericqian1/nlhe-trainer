// Bank file IO and validation, shared by build-bank, coverage and
// check-context. A bank file is data/bank/<scenario.id>.json:
//   { scenario: <scenario.js describe()>, flop: <bank.js exportSolution()>, meta?: { builtAt, solver, spec, plan } }

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadCharts } from '../js/profiles.js';
import { playPreflop, headsUpVillain, textureTags, depthName, lineProblems } from '../js/scenario.js';
import { loadSolution } from '../js/bank.js';
import { scenarioFacets, validateFacets } from '../js/taxonomy.js';
import { SNAP_SHARE, BB } from '../js/sizing.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const bankDir = path.join(root, 'data', 'bank');
export const indexFile = path.join(bankDir, 'index.json');

// Bank quality bar (docs/accuracy.md). Exploitability is a fraction of the pot.
export const BANK_MAX_EXPLOITABILITY = 0.005;

let rangesLoaded = false;
export function ensureRanges() {
  if (!rangesLoaded) loadCharts((f) => fs.readFileSync(path.join(root, f), 'utf8'));
  rangesLoaded = true;
}

export const bankFiles = () => fs.readdirSync(bankDir).filter((f) => f.endsWith('.json') && f !== 'index.json').sort();
export const readBank = (f) => JSON.parse(fs.readFileSync(path.join(bankDir, f), 'utf8'));

export function indexEntry(f, { scenario: s, flop }) {
  return {
    id: s.id, file: f, tags: s.tags, facets: scenarioFacets(s), potType: s.potType, heroIP: s.heroIP, stackBB: s.stackBB,
    profile: s.profile, heroPos: s.heroPos, villainPos: s.villainPos, flop: s.board.slice(0, 3), hero: s.hero,
    exploitability: Math.round(flop.exploitability * 10000) / 10000, iterations: flop.iterations,
    sizes: flop.sizes, rangeDrill: flop.format >= 2,
  };
}

export const indexText = (entries) => `${JSON.stringify({ format: 2, scenarios: entries }, null, 1)}\n`;

export function buildIndex() {
  ensureRanges();
  return bankFiles().map((f) => indexEntry(f, readBank(f)));
}

export function writeIndex() {
  const entries = buildIndex();
  fs.writeFileSync(indexFile, indexText(entries));
  return entries.length;
}

// Replay a stored scenario's preflop from its seeds and check it reproduces
// the stored hand exactly (cards, pot, stacks, villain seat).
export function verifyReplay(scn) {
  ensureRanges();
  const { s } = playPreflop(scn);
  const v = headsUpVillain(s);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const problems = [];
  if (v !== scn.villainIdx) problems.push(`villain seat ${v} != ${scn.villainIdx}`);
  if (s.pot !== scn.pot) problems.push(`pot ${s.pot} != ${scn.pot}`);
  if (!same(s.players[s.heroIdx].cards, scn.hero)) problems.push('hero cards differ');
  if (v >= 0 && !same(s.players[v].cards, scn.villain)) problems.push('villain cards differ');
  if (v >= 0 && (s.players[s.heroIdx].stack !== scn.stacks.hero || s.players[v].stack !== scn.stacks.villain)) problems.push('stacks differ');
  return problems;
}

// What the current preflop charts say against a stored line, [] when they play it
// (js/scenario.js#lineProblems).
export function offChart(scn) {
  ensureRanges();
  const { s } = playPreflop(scn);
  return lineProblems(s, headsUpVillain(s), scn.heroLine);
}

// { errors: [...], warnings: [...] } for one bank file.
// The size a player bets least badly can be all-in where they hardly ever bet. The skewed
// profiles bet anyway (js/tendencies.js), so the drill would open with a huge overbet jam.
// sizes: [oop, ip] on the flop; spot: { heroP, pot, stack }.
export const villainOnlyJams = (sizes, { heroP, pot, stack }) => sizes[1 - heroP] === 'allin' && stack > 2 * pot;

export function validateBankFile(f, data = readBank(f)) {
  const errors = [];
  const warnings = [];
  const { scenario: s, flop } = data;
  if (!s || !flop) return { errors: ['missing scenario or flop'], warnings };
  if (`${s.id}.json` !== f) errors.push(`file name != id (${s.id})`);
  const flopCards = s.board.slice(0, 3);
  const idPrefix = `${s.potType}-${s.heroPos}v${s.villainPos}-${depthName(s)}-${flopCards.join('')}-`;
  if (!s.id.startsWith(idPrefix)) errors.push(`id does not match its fields (${idPrefix}…)`);
  if (new Set([...s.hero, ...s.villain, ...s.board]).size !== 9) errors.push('a card is dealt twice');
  const behind = s.stacks ? Math.min(s.stacks.hero, s.stacks.villain) : Infinity;
  if (behind < SNAP_SHARE * s.stackBB * BB) errors.push(`only $${behind} behind: the generator now makes that raise all-in (js/sizing.js#SNAP_SHARE)`);
  const tags = [s.potType, s.heroIP ? 'IP' : 'OOP', `${s.stackBB}bb`, s.profile, ...textureTags(flopCards)];
  if (JSON.stringify(tags) !== JSON.stringify(s.tags)) errors.push(`tags ${s.tags} != recomputed ${tags}`);
  errors.push(...validateFacets(scenarioFacets(s)).map((e) => `facets: ${e}`));
  errors.push(...verifyReplay(s).map((e) => `replay: ${e}`));
  if (JSON.stringify(flop.board) !== JSON.stringify(flopCards)) errors.push('solution board != scenario flop');
  if (flop.turn !== s.board[3]) errors.push('solution turn != scenario turn');
  if (flop.heroP !== (s.heroIP ? 1 : 0)) errors.push('solution heroP != scenario position');
  if (flop.pot !== s.pot) errors.push('solution pot != scenario pot');
  if (!(flop.exploitability <= BANK_MAX_EXPLOITABILITY + 1e-4)) errors.push(`exploitability ${(flop.exploitability * 100).toFixed(2)}% pot > ${BANK_MAX_EXPLOITABILITY * 100}%`);
  try {
    const sol = loadSolution(flop);
    const heroNodes = sol.nodes.filter((n) => n.s === 0 && n.p === flop.heroP);
    if (!heroNodes.length) errors.push('no hero decision on the flop');
    if (villainOnlyJams(flop.flopSizes || flop.sizes, flop)) errors.push('the villain\'s only flop bet is all-in for over 2x the pot (villainOnlyJams): plan another spot');
    if (heroNodes.some((n) => !n.ev)) errors.push('a hero flop node has no EVs');
    if (flop.format >= 2 && heroNodes.some((n) => !n.evh)) errors.push('format 2 but a hero flop node has no per-hand EVs');
    // A node the profile never reaches (its skew gives that villain line zero weight) has no
    // vs-profile EVs; the first hero node is always reached.
    if (s.profile !== 'pro' && !heroNodes[0].xev) errors.push('the first hero flop node has no vs-profile EVs');
  } catch (e) {
    errors.push(`solution does not decode: ${e.message}`);
  }
  if (!(flop.format >= 2)) warnings.push('format 1: no per-hand EVs, so no range drills (npm run bank -- --rebuild)');
  else if (flop.format < 3) warnings.push('format 2: EVs of rarely-taken actions use the average continuation and run low (npm run bank -- --rebuild --stale)');
  if (offChart(s).length) warnings.push('the preflop charts no longer play the hero\'s line: plan a new bank (node scripts/plan-bank.mjs)');
  if (!data.meta) warnings.push('no build metadata (meta)');
  return { errors, warnings };
}
