// Finds numbers a coach made up: solver-like claims (a frequency, an EV, a size "the solver"
// uses) whose number is neither in what the coach was given nor simple arithmetic on it.
// Deterministic, and lenient on purpose: outs, equities and pot odds are poker maths, not
// claims about the solution.

const CLAIM = /\b(solver'?s?|gto|equilibrium|solution|EV|frequenc\w*|of the time)\b/i;
const MATHS = /\b(equity|outs?|pot odds|break[- ]even|need(s|ed)?|minimum defen[cs]e|mdf|by the river|to hit)\b/i;

// { value, unit: '%' | 'bb' | '$', text } for every number with a unit.
export function numbersIn(text) {
  const out = [];
  for (const m of text.matchAll(/([+\-−]?)(\$?)(\d+(?:,\d{3})*(?:\.\d+)?)\s*(%|bb\b|big blinds?\b)?/g)) {
    const unit = m[2] ? '$' : m[4] === '%' ? '%' : m[4] ? 'bb' : null;
    if (unit) out.push({ value: Number(m[3].replace(/,/g, '')), unit, text: m[0].trim() });
  }
  return out;
}

const decimals = (s) => ((s.match(/\.(\d+)/) || [])[1] || '').length;

// Everything the coach may quote: the numbers it was given and one step of arithmetic.
function allowed(c, blind) {
  const given = [c.spot, blind ? '' : c.solver || '', ...c.turns].join('\n');
  const nums = numbersIn(given);
  const of = (u) => nums.filter((n) => n.unit === u).map((n) => n.value);
  const pct = [...of('%'), 0, 100];
  const usd = of('$');
  const bb = [...of('bb'), ...usd.map((x) => x / 2), 0];
  const t = c.truth || {};
  if (!blind) {
    for (const col of [t.ev, t.xev, ...(t.streets || []).flatMap((s) => [s.ev, s.xev])].filter(Boolean)) {
      for (const x of col) for (const y of col) bb.push(Math.abs(x - y));
      col.forEach((x) => bb.push(Math.abs(x)));
    }
    if (t.ev && t.xev) t.ev.forEach((x, i) => bb.push(Math.abs(x - t.xev[i])));
    for (const f of [t.freq, ...(t.streets || []).map((s) => s.freq)].filter(Boolean)) {
      const p = f.map((x) => Math.round(x * 100));
      p.forEach((x, i) => {
        pct.push(x, 100 - x);
        p.forEach((y, j) => i < j && pct.push(x + y));
      });
    }
    const pots = [t.potBB, ...(t.streets || []).map((s) => s.potBB)].filter(Boolean);
    for (const x of bb.slice()) for (const p of pots) pct.push((100 * x) / p);
  }
  // Pot odds and defence frequencies from the money in the spot, and from bet sizes.
  for (const a of usd) for (const b of usd) if (a + b > 0) pct.push((100 * a) / (a + b), (100 * a) / Math.max(b, 1));
  for (const s of [...of('%'), ...[...given.matchAll(/(\d+(?:\.\d+)?)x\b/g)].map((m) => 100 * m[1])]) pct.push((100 * s) / (100 + 2 * s), (100 * s) / (100 + s), 10000 / (100 + s));
  for (const a of usd) for (const b of usd) bb.push(Math.abs(a - b) / 2, (a + b) / 2);
  return { '%': pct, bb, $: [...usd, ...bb.map((x) => x * 2)] };
}

// Sentences (one per finding) that claim an invented solver number.
export function inventedNumbers(c, replies, { blind = false } = {}) {
  const ok = allowed(c, blind);
  const out = [];
  for (const text of replies) {
    for (const s of text.replace(/\*\*/g, '').split(/(?<=[.!?;:])\s+|\n+/)) {
      if (!CLAIM.test(s) || (MATHS.test(s) && !/\bEV\b/.test(s))) continue;
      const bad = numbersIn(s).filter((n) => {
        const tol = 0.5 * 10 ** -decimals(n.text) + 0.011;
        return !ok[n.unit].some((x) => Math.abs(x - n.value) <= tol);
      });
      if (bad.length) out.push(`${bad.map((n) => n.text).join(', ')} in: ${s.trim().slice(0, 140)}`);
    }
  }
  return out;
}
