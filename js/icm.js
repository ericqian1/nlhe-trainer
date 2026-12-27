// Independent Chip Model (Malmuth-Harville): what a stack is worth in prize
// money. Used for the bubble charts (js/formats.js).
//
// Harville's finishing order is the order of independent exponential clocks
// with rates equal to the stacks: the first to ring wins. So
//   P(player i finishes behind exactly k others) = integral of
//     s_i e^(-s_i t) P(exactly k of the others have rung by t) dt,
// which is exact for any field and quick when most stacks are equal.

// A 1,000-entry tournament, 150 paid, 151 left: the money is one elimination
// away and all 151 stacks are equal. Prizes in buy-ins: a min-cash of 1.6, then
// p_k = 1.6 (150 / k)^a with a set so the prizes add up to the prize pool.
function payouts(entries, paid, minCash) {
  let [lo, hi] = [0, 3];
  const at = (a) => Array.from({ length: paid }, (_, k) => minCash * (paid / (k + 1)) ** a);
  for (let n = 0; n < 60; n++) {
    const a = (lo + hi) / 2;
    if (at(a).reduce((x, y) => x + y, 0) > entries) hi = a;
    else lo = a;
  }
  return at(lo);
}
export const ICM_BUBBLE = { entries: 1000, paid: 150, left: 151, minCash: 1.6, prizes: payouts(1000, 150, 1.6) };

// Expected prize of each stack in `table`, with `others` more players of
// stack `each`. Stacks of 0 are out and share the places right behind the survivors.
export function icm(table, others, each, prizes, steps = 120) {
  const alive = table.map((s, i) => [s, i]).filter(([s]) => s > 1e-9);
  const out = table.map(() => 0);
  const n = alive.length + others;
  const busted = table.length - alive.length;
  // The hand's losers tie for places n .. n + busted - 1 (0-based).
  if (busted) {
    let share = 0;
    for (let k = n; k < n + busted; k++) share += (prizes[k] || 0) / busted;
    table.forEach((s, i) => { if (!(s > 1e-9)) out[i] = share; });
  }
  // Substitute u = e^(-each t): t from 0 to infinity is u from 1 to 0; Gauss-Legendre on u.
  const [xs, ws] = legendre(steps);
  for (let g = 0; g < steps; g++) {
    const u = (xs[g] + 1) / 2;
    const w = ws[g] / 2;
    const t = -Math.log(u) / each;
    // Finishes of the equal stacks by time t: binomial(others, 1 - u).
    const base = binomial(others, g, steps, 1 - u);
    const q = alive.map(([s]) => Math.exp(-s * t)); // still running at t
    alive.forEach(([s, i], a) => {
      let dist = base;
      alive.forEach((_, b) => {
        if (b === a) return;
        const next = new Float64Array(dist.length + 1);
        for (let k = 0; k < dist.length; k++) {
          next[k] += dist[k] * q[b];
          next[k + 1] += dist[k] * (1 - q[b]);
        }
        dist = next;
      });
      let v = 0;
      for (let k = 0; k < Math.min(dist.length, prizes.length); k++) v += dist[k] * prizes[k];
      out[i] += (w * s * q[a] * v) / (each * u); // dt = du / (each u)
    });
  }
  return out;
}

const BINOMIALS = new Map(); // the same few (others, step) come back all the time
function binomial(n, g, steps, p) {
  const key = `${n}|${g}|${steps}`;
  if (BINOMIALS.has(key)) return BINOMIALS.get(key);
  const out = new Float64Array(n + 1);
  // In logs: (1 - p)^n underflows for the large fields.
  let log = 0;
  const lp = Math.log(p);
  const lq = Math.log1p(-p);
  for (let k = 0; k <= n; k++) {
    if (k > 0) log += Math.log((n - k + 1) / k);
    out[k] = Math.exp(log + (k ? k * lp : 0) + (n - k ? (n - k) * lq : 0));
  }
  BINOMIALS.set(key, out);
  return out;
}

// Prize value of every stack at a 9-handed table where the rest of the field
// holds `each`. Players still on `each` are interchangeable: one of them stands for all.
export function tableValue(stacks, each, bubble) {
  const same = stacks.filter((s) => Math.abs(s - each) < 1e-9).length;
  const odd = stacks.filter((s) => Math.abs(s - each) >= 1e-9);
  const elsewhere = bubble.left - stacks.length;
  const v = icm(same ? [...odd, each] : odd, elsewhere + Math.max(0, same - 1), each, bubble.prizes);
  let k = 0;
  return stacks.map((s) => (Math.abs(s - each) < 1e-9 ? v[odd.length] : v[k++]));
}

const RULES = new Map();
function legendre(n) {
  if (RULES.has(n)) return RULES.get(n);
  const x = new Float64Array(n);
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let z = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5));
    let dp = 1;
    for (let it = 0; it < 100; it++) {
      let [p0, p1] = [1, z];
      for (let k = 2; k <= n; k++) [p0, p1] = [p1, ((2 * k - 1) * z * p1 - (k - 1) * p0) / k];
      dp = (n * (z * p1 - p0)) / (z * z - 1);
      const step = p1 / dp;
      z -= step;
      if (Math.abs(step) < 1e-15) break;
    }
    x[i] = z;
    w[i] = 2 / ((1 - z * z) * dp * dp);
  }
  RULES.set(n, [x, w]);
  return [x, w];
}
