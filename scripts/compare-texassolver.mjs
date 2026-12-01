// Cross-check this solver against TexasSolver (github.com/bupticybee/TexasSolver,
// an open-source solver whose results its author aligned with PioSolver).
// TexasSolver isn't bundled or called from the app: you run its console
// version yourself and this script compares the two solutions.
//
//   node scripts/compare-texassolver.mjs write <dir>
//       writes one TexasSolver input file per validation spot (<id>.txt);
//       run `console_solver -i <id>.txt` in <dir>, which dumps <id>.json
//   node scripts/compare-texassolver.mjs compare <dir> [id...]
//       solves the same spots here and prints, for every node of the first
//       street, both solvers' range frequencies and the mean per-combo gap
//
// The spots are built so both tools grow the same tree: one bet size per
// street, a raise means all-in (TexasSolver: a raise size it has to cap), and
// no bet crosses this solver's 60%-of-stack all-in rule unless it is capped
// in both.

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { Solver, cardToId, comboOf, COMBOS, idToCard } from '../js/solver.js';

const RANKS = '23456789TJQKA';

export const SPOTS = [
  {
    id: 'river-srp',
    board: 'Ks 9d 5c 2h 7s', pot: 100, stack: 200, size: 1,
    oop: 'AA,KK:0.5,99,55,77,AK,KQs,KJs,KTs,K9s,QJs,JTs,T9s,98s,87s,76s,65s,A5s,A4s,A3s,QTs:0.5',
    ip: 'QQ,JJ,TT,88,66,44,33,22,AK:0.5,AQ,KQ,KJ,KT,K9s,K8s,QJ,JT,T9,98,87s,76s,A9s,A8s,A7s,A6s',
  },
  {
    id: 'turn-3bp',
    board: 'Ks 9d 5c 2h', pot: 100, stack: 200, size: 1,
    oop: 'QQ,JJ,TT,99,AK,AQs,AJs,KQs,A5s,A4s,76s,65s',
    ip: 'AA,KK,QQ:0.5,JJ:0.5,AK,AQs,KQs:0.5,A5s:0.5',
  },
  {
    id: 'turn-srp-half',
    board: 'Td 8d 4s 2c', pot: 60, stack: 270, size: 0.5,
    oop: 'AA,KK,QQ,JJ,TT,99,88,77,66,AK,AQ,AJs,ATs,KQs,KJs,QJs,JTs,T9s,98s,87s,76s,65s',
    ip: 'TT:0.5,99,88,77,66,55,44,AQs,AJs,ATs,A9s,KQs,KJs,KTs,QJs,QTs,JTs,J9s,T9s,98s,97s,87s,86s,76s,65s,54s',
  },
];

// "AA,AKs:0.5,KQ" -> Float64Array(1326) of weights.
export function parseClasses(text) {
  const w = new Float64Array(1326);
  for (const part of text.split(',')) {
    const [cls, weight = '1'] = part.trim().split(':');
    const r1 = RANKS.indexOf(cls[0]);
    const r2 = RANKS.indexOf(cls[1]);
    const kind = cls[2] || (r1 === r2 ? 'p' : 'any');
    for (let k = 0; k < 1326; k++) {
      const [a, b] = COMBOS[k].map(idToCard);
      const ra = RANKS.indexOf(a[0]);
      const rb = RANKS.indexOf(b[0]);
      if (!((ra === r1 && rb === r2) || (ra === r2 && rb === r1))) continue;
      const suited = a[1] === b[1];
      if ((kind === 's' && !suited) || (kind === 'o' && suited)) continue;
      w[k] = Number(weight);
    }
  }
  return w;
}

function inputFile(spot) {
  const streets = spot.board.split(' ').length === 4 ? ['turn', 'river'] : ['river'];
  const pct = Math.round(spot.size * 100);
  const lines = [
    `set_pot ${spot.pot}`,
    `set_effective_stack ${spot.stack}`,
    `set_board ${spot.board.split(' ').join(',')}`,
    `set_range_oop ${spot.oop}`,
    `set_range_ip ${spot.ip}`,
  ];
  for (const st of streets) {
    for (const p of ['oop', 'ip']) {
      lines.push(`set_bet_sizes ${p},${st},bet,${pct}`);
      lines.push(`set_bet_sizes ${p},${st},raise,1000`);
      if (p === 'oop') lines.push(`set_bet_sizes ${p},${st},donk,${pct}`);
    }
  }
  lines.push('set_allin_threshold 1.0', 'build_tree', 'set_thread_num 4', 'set_accuracy 0.1', 'set_max_iteration 1000',
    'set_print_interval 50', 'set_use_isomorphism 1', 'start_solve', 'set_dump_rounds 1', `dump_result ${spot.id}.json`);
  return `${lines.join('\n')}\n`;
}

export function ourSolve(spot) {
  const s = new Solver({
    board: spot.board.split(' ').map(cardToId), pot: spot.pot, stack: spot.stack,
    ranges: [parseClasses(spot.oop), parseClasses(spot.ip)], sizes: [[spot.size], [spot.size]],
    maxAggression: 2, algorithm: 'dcfr', sumStreets: 3,
  });
  while (s.iterations < 2000) {
    s.run(50);
    if (s.exploitability() < 0.001) break;
  }
  return s;
}

const KIND = (name) => (name === 'CHECK' ? 'check' : name === 'CALL' ? 'call' : name === 'FOLD' ? 'fold' : 'aggr');
const ourKind = (t) => (t === 'check' || t === 'call' || t === 'fold' ? t : 'aggr');

export function compare(spot, theirs) {
  const s = ourSolve(spot);
  console.log(`\n${spot.id}: ${spot.board}, pot ${spot.pot}, stack ${spot.stack}, bet ${spot.size * 100}% (ours: ${s.iterations} iterations, ${(s.exploitability() * 100).toFixed(3)}% pot)`);
  const rows = [];
  const visit = (node, tnode, line, reach) => {
    if (!node || node.types === undefined || !tnode || tnode.node_type !== 'action_node') return;
    const p = node.player;
    const nP = s.n[p];
    // Pair actions by kind: each node has at most one bet/raise here.
    const map = node.types.map((t) => tnode.actions.findIndex((a) => KIND(a.split(' ')[0]) === ourKind(t)));
    if (map.some((x) => x < 0) || tnode.actions.length !== node.types.length) {
      rows.push({ line, note: `tree mismatch: ours [${node.types}] vs theirs [${tnode.actions}]` });
      return;
    }
    const sigma = s.strategy(node);
    const ours = node.types.map(() => 0);
    const them = node.types.map(() => 0);
    let gap = 0;
    let mass = 0;
    for (const [name, probs] of Object.entries(tnode.strategy.strategy)) {
      const i = s.local[p][comboOf(name.slice(0, 2), name.slice(2))];
      if (i < 0 || !(reach[p][i] > 0)) continue;
      const w = reach[p][i];
      mass += w;
      node.types.forEach((_, a) => {
        ours[a] += w * sigma[a * nP + i];
        them[a] += w * probs[map[a]];
        gap += (w * Math.abs(sigma[a * nP + i] - probs[map[a]])) / 2;
      });
    }
    if (mass > 0) {
      rows.push({
        line: line || 'root',
        who: p === 0 ? 'OOP' : 'IP',
        ours: node.types.map((t, a) => `${t} ${((100 * ours[a]) / mass).toFixed(1)}`).join(', '),
        theirs: node.types.map((t, a) => `${t} ${((100 * them[a]) / mass).toFixed(1)}`).join(', '),
        gap: (100 * gap) / mass,
      });
    }
    node.types.forEach((t, a) => {
      const next = [reach[0].slice(), reach[1].slice()];
      for (let i = 0; i < nP; i++) next[p][i] *= sigma[a * nP + i];
      visit(node.children[a], tnode.childrens[tnode.actions[map[a]]], `${line ? `${line} ` : ''}${p === 0 ? 'OOP' : 'IP'} ${t}`, next);
    });
  };
  visit(s.root, theirs, '', [s.weights[0].slice(), s.weights[1].slice()]);
  for (const r of rows) {
    if (r.note) console.log(`  ${r.line}: ${r.note}`);
    else console.log(`  ${r.line.padEnd(34)} ${r.who.padEnd(3)} ours: ${r.ours}\n  ${''.padEnd(38)} them: ${r.theirs}   per-combo gap ${r.gap.toFixed(1)}%`);
  }
  const gaps = rows.filter((r) => !r.note).map((r) => r.gap);
  return gaps.length ? Math.max(...gaps) : null;
}

const main = import.meta.url === pathToFileURL(process.argv[1]).href;
const [cmd, dir = '.', ...ids] = main ? process.argv.slice(2) : [];
if (!main) {
  // imported for its helpers
} else if (cmd === 'write') {
  fs.mkdirSync(dir, { recursive: true });
  for (const spot of SPOTS) fs.writeFileSync(path.join(dir, `${spot.id}.txt`), inputFile(spot));
  console.log(`Wrote ${SPOTS.length} TexasSolver inputs to ${dir}. Run console_solver -i <id>.txt there, then: compare ${dir}`);
} else if (cmd === 'compare') {
  for (const spot of SPOTS.filter((x) => !ids.length || ids.includes(x.id))) {
    const file = path.join(dir, `${spot.id}.json`);
    if (!fs.existsSync(file)) {
      console.log(`${spot.id}: no ${file} yet`);
      continue;
    }
    const worst = compare(spot, JSON.parse(fs.readFileSync(file, 'utf8')));
    console.log(`  worst per-combo gap: ${worst === null ? 'n/a' : `${worst.toFixed(1)}%`}`);
  }
} else {
  console.log('usage: compare-texassolver.mjs write <dir> | compare <dir> [id...]');
}
