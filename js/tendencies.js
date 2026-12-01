// Postflop tendencies of the villain profiles, applied on top of the solved
// GTO strategy. A villain's action probabilities for one hand are the solver's
// probabilities, skewed by the profile's leaks and by how strong the hand is
// (its equity against the opponent's starting range on the current board, 0-1).
//
// Pro plays the solution unchanged. The other profiles' leaks follow their
// preflop descriptions:
//   casual: a calling station. Folds too little, raises rarely, bets less.
//   omc:    a nit. Folds anything that isn't strong, bets only strong hands.
//   tilted: a maniac. Bets and raises too much, folds too little.

export const TENDENCIES = {
  pro: 'Plays the solver strategy.',
  casual: 'Folds 60% less often, turns 60% of raises into calls (below ~85% equity), checks half of its bets (below ~75% equity).',
  omc: 'Below 60% equity facing a bet: folds 70% of calls and never raises. Below 80%: calls instead of raising. Below 65% equity: never bets.',
  tilted: 'Facing a bet: calls half its folds and raises 30% of its calls. Otherwise bets half its checks, with its largest size.',
};

// Precompute, per node, where the relevant actions are.
export function skewInfo(types, locked) {
  const free = (a) => !(locked && locked[a]);
  const idx = (t) => types.findIndex((x, a) => x === t && free(a));
  const aggr = [];
  types.forEach((t, a) => {
    if ((t === 'bet' || t === 'raise' || t === 'allin') && free(a)) aggr.push(a);
  });
  const nonAllin = aggr.filter((a) => types[a] !== 'allin');
  return {
    fold: idx('fold'),
    call: idx('call'),
    check: idx('check'),
    aggr,
    big: nonAllin.length ? nonAllin[nonAllin.length - 1] : aggr.length ? aggr[0] : -1,
  };
}

function move(p, from, to, share) {
  if (from < 0 || to < 0) return;
  const amt = p[from] * share;
  p[from] -= amt;
  p[to] += amt;
}

// Skew one hand's probabilities `p` (indexed like the node's actions) in place.
export function skewInPlace(profile, info, p, strength) {
  const { fold, call, check, aggr, big } = info;
  const facing = fold >= 0;
  if (profile === 'casual') {
    if (facing) {
      move(p, fold, call, 0.6);
      if (strength < 0.85) for (const a of aggr) move(p, a, call, 0.6);
    } else if (strength < 0.75) {
      for (const a of aggr) move(p, a, check, 0.5);
    }
  } else if (profile === 'omc') {
    if (facing) {
      if (strength < 0.6) {
        move(p, call, fold, 0.7);
        for (const a of aggr) move(p, a, fold, 1);
      } else if (strength < 0.8) {
        for (const a of aggr) move(p, a, call, 1);
      }
    } else if (strength < 0.65) {
      for (const a of aggr) move(p, a, check, 1);
    }
  } else if (profile === 'tilted') {
    if (facing) {
      move(p, fold, call, 0.5);
      if (aggr.length) move(p, call, aggr[0], 0.3);
    } else {
      move(p, check, big, 0.5);
    }
  }
  return p;
}

// Convenience for a single hand: returns a new array.
export function skew(profile, types, probs, strength, locked) {
  const p = Array.from(probs);
  if (!profile || profile === 'pro') return p;
  return skewInPlace(profile, skewInfo(types, locked), p, strength);
}
