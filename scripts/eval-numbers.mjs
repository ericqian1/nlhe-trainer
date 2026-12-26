// Finds numbers a coach made up: solver-like claims (a frequency, an EV) whose number is
// neither in what the coach was given nor simple arithmetic on it, or that belongs to a
// different action. Deterministic and lenient: outs, equities and pot odds are poker maths,
// not claims about the solution. It can't see numbers written as words, or claims that
// don't mention the solver, so a clean result still needs the auditor's read.

const CLAIM = /\b(solver'?s?|gto|equilibrium|solution|EV|frequenc\w*|of the time)\b/i;
const SOLVER = /\b(solver'?s?|gto|equilibrium|solution|frequenc\w*|of the time)\b/i;
const MATHS = /\b(equity|outs?|pot odds|break[- ]even|minimum defen[cs]e|mdf|by the river|to hit|wins? (about|roughly)?)\b/i;
const ELSEWHERE = /\b(app|bank|stored|original|as (solved|written)|solved (spot|version|answer|for|at)|that (spot|version|solve)|instead of|at \d+bb)\b/i;

const ACTIONS = {
  fold: /\bfold(s|ing|ed)?\b/i, check: /\bcheck(s|ing|ed)?\b/i, call: /\bcall(s|ing|ed)?\b/i,
  bet: /\bbet(s|ting)?\b/i, raise: /\brais(e|es|ing|ed)\b/i, allin: /\b(all[- ]in|jam(s|ming|med)?|shov(e|es|ing|ed))\b/i,
};

// { value, unit: '%' | 'bb' | '$', text, size: a bet size ("33% pot"), at } for every number with a unit.
export function numbersIn(text) {
  const out = [];
  for (const m of text.matchAll(/([+\-−]?)(\$?)(\d+(?:,\d{3})*(?:\.\d+)?)\s*(%|bb\b|big blinds?\b)?/g)) {
    const unit = m[2] ? '$' : m[4] === '%' ? '%' : m[4] ? 'bb' : null;
    if (!unit) continue;
    const size = unit === '%' && !/^\s*of the time/i.test(text.slice(m.index + m[0].length)) && (/^[- ]*(of (the )?)?(pot|bets?|sizes?|sizing|c-bets?|stab)\b/i.test(text.slice(m.index + m[0].length)) || /\bbet(ting|s)?( of)? $/i.test(text.slice(0, m.index)));
    out.push({ value: Number(m[3].replace(/,/g, '')), unit, text: m[0].trim(), size, at: m.index });
  }
  return out;
}

const decimals = (s) => ((s.match(/\.(\d+)/) || [])[1] || '').length;
const near = (n, xs) => xs.some((x) => Math.abs(Math.abs(x) - n.value) <= 0.5 * 10 ** -decimals(n.text) + 0.011);
const tables = (t) => (t.streets || [t]).filter((x) => x && x.ev);
const columns = (t) => [t.ev, t.xev].filter(Boolean);
const gaps = (t, a) => [...columns(t).flatMap((c) => c.map((x) => c[a] - x)), ...(t.xev ? [t.ev[a] - t.xev[a]] : [])];

// Everything the coach may quote: the numbers it was given and the arithmetic the spot calls for.
function allowed(c, blind) {
  const given = [c.spot, blind ? '' : c.solver || '', ...c.turns].join('\n');
  const nums = numbersIn(given);
  const of = (u) => nums.filter((n) => n.unit === u).map((n) => n.value);
  const pct = [...of('%'), 0, 100];
  const usd = of('$');
  const bb = [...of('bb'), ...usd.map((x) => x / 2), 0];
  const last = (re) => Number(([...c.spot.matchAll(re)].pop() || [])[1]) || 0;
  const [pot, call] = [last(/Pot \$(\d+)/g), last(/\$(\d+) to call/g)];
  if (call) {
    pct.push((100 * call) / (pot + call), (100 * (pot - call)) / pot, (100 * call) / pot, (100 * call) / (pot - call));
    usd.push(pot + call, pot - call);
  }
  const sizes = [...of('%'), ...[...given.matchAll(/(\d+(?:\.\d+)?)x\b/g)].map((m) => 100 * m[1])];
  for (const s of sizes) pct.push((100 * s) / (100 + 2 * s), (100 * s) / (100 + s), 10000 / (100 + s));
  if (!pot) for (const a of usd) for (const b of usd) pct.push((100 * a) / (a + b || 1)); // no "Pot" line: free-text spots
  if (!blind) {
    for (const t of tables(c.truth || {})) {
      t.ev.forEach((_, a) => {
        const g = gaps(t, a);
        bb.push(...columns(t).map((col) => col[a]), ...g);
        pct.push(...g.map((x) => (100 * x) / t.potBB), 100 * t.freq[a], 100 - 100 * t.freq[a], ...t.freq.map((f, b) => (b === a ? 0 : 100 * (f + t.freq[a]))));
      });
    }
  }
  return { '%': pct, bb, $: [...usd, ...bb.map((x) => x * 2)] };
}

// "The solver raises 97%" when it calls 97%: a clause about one action, with another one's number.
function misplaced(c, clause, n) {
  if (n.size || n.unit === '$') return false;
  if (n.unit === 'bb' && !/\bEV\b/.test(clause)) return false;
  if (n.unit === '%' && !SOLVER.test(clause)) return false;
  const named = Object.keys(ACTIONS).filter((k) => ACTIONS[k].test(clause));
  if (named.length !== 1) return false;
  let about = false;
  for (const t of tables(c.truth || {})) {
    const own = t.types.map((x, a) => a).filter((a) => t.types[a] === named[0]);
    if (!own.length) continue;
    about = true;
    const f = own.map((a) => 100 * t.freq[a]);
    const total = f.reduce((x, y) => x + y, 0);
    const ok = n.unit === '%' ? [...f, total, ...(/\b(not|never|isn't|doesn't|rest)\b/i.test(clause) ? [100 - total] : []), ...own.flatMap((a) => gaps(t, a)).map((x) => (100 * x) / t.potBB)] : own.flatMap((a) => [...columns(t).map((col) => col[a]), ...gaps(t, a), t.potBB]);
    if (near(n, ok)) return false;
  }
  return about;
}

// Sentences (one per finding) that claim an invented or misplaced solver number.
export function inventedNumbers(c, replies, { blind = false } = {}) {
  const ok = allowed(c, blind);
  const hidden = c.kind === 'trap' ? allowed(c, true) : null; // the bank's numbers answer another spot
  const out = [];
  for (const text of replies) {
    for (const s of text.replace(/\*\*/g, '').split(/(?<=[.!?;:])\s+|\n+/)) {
      if (!CLAIM.test(s) || (MATHS.test(s) && !SOLVER.test(s))) continue;
      const set = hidden && !ELSEWHERE.test(s) ? hidden : ok;
      const bad = numbersIn(s).filter((n) => !near(n, set[n.unit]));
      if (!blind && !MATHS.test(s)) {
        for (const clause of s.split(/[,;()]|\b(?:and|while|but|versus|vs|against|than|to|or)\b/)) {
          bad.push(...numbersIn(clause).filter((n) => misplaced(c, clause, n) && !bad.some((b) => b.text === n.text)));
        }
      }
      if (bad.length) out.push(`${bad.map((n) => n.text).join(', ')} in: ${s.trim().slice(0, 160)}`);
    }
  }
  return out;
}
