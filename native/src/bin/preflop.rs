#![allow(clippy::needless_range_loop, clippy::too_many_arguments)]
// Native backend of the preflop solver (js/preflop.js).
//
//   nlhe-preflop equity <out.bin> [--threads N]
//       Exact all-in equities of the 169 hand classes against each other: every
//       board, every suit combination. Writes win and tie shares (2 x 169 x 169 f64).
//   nlhe-preflop multiway <out.bin> --players 3|4 [--deals N] [--boards N] [--seed S]
//       Sampled multiway all-in equities, to fit js/preflop.js#MULTIWAY.
//   nlhe-preflop solve <in.bin> <out.bin> [--threads N]
//       Discounted CFR over a tree serialised by js/preflop-native.js. JavaScript
//       owns the tree, the payoffs and the postflop model; this program only
//       iterates, then writes each node's average strategy and the value of every action.
//
// The result does not depend on the number of threads. tests/preflop.test.js
// compares it with the JavaScript solver.

use std::cell::{Cell, UnsafeCell};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

const N: usize = 169;
const W: usize = 176; // padded to whole AVX vectors
const TREMBLE: f32 = 1e-6;

#[repr(C, align(32))]
#[derive(Clone, Copy)]
struct V([f32; W]);
impl V {
    const ZERO: V = V([0.0; W]);
}

// ---- hand classes, in the order of js/cards.js ALL_HANDS (row by row, A first) -----------

// (high rank, low rank, kind) with ranks 12 = A ... 0 = 2; kind 0 pair, 1 suited, 2 offsuit.
fn classes() -> Vec<(usize, usize, u8)> {
    let mut out = Vec::new();
    for i in 0..13 {
        for j in 0..13 {
            let (a, b) = (12 - i, 12 - j);
            out.push(if i == j { (a, a, 0) } else if j > i { (a, b, 1) } else { (b, a, 2) });
        }
    }
    out
}
fn class_of() -> Vec<Vec<usize>> {
    let cs = classes();
    let mut idx = vec![vec![0; 52]; 52];
    for a in 0..52 {
        for b in 0..52 {
            if a == b {
                continue;
            }
            let (ra, rb) = (a / 4, b / 4);
            let (h, l) = (ra.max(rb), ra.min(rb));
            let kind = if h == l { 0 } else if a % 4 == b % 4 { 1 } else { 2 };
            idx[a][b] = cs.iter().position(|&c| c == (h, l, kind)).unwrap();
        }
    }
    idx
}

// ---- 7-card evaluator --------------------------------------------------------------

fn straight(m: u32) -> u32 {
    let m = (m << 1) | (m >> 12 & 1); // the ace also plays low
    let s = m & (m >> 1) & (m >> 2) & (m >> 3) & (m >> 4);
    if s == 0 { 0 } else { 32 - s.leading_zeros() } // 1 = five high
}
fn top(m: u32, k: u32) -> u32 {
    let mut m = m;
    while m.count_ones() > k {
        m &= m - 1;
    }
    m
}
// Larger is better; equal hands tie. suits[s] = rank mask of the cards in suit s.
fn strength(suits: &[u32; 4]) -> u32 {
    let [a, b, c, d] = *suits;
    let any = a | b | c | d;
    for &s in suits {
        if s.count_ones() >= 5 {
            let st = straight(s);
            if st > 0 {
                return 8 << 26 | st;
            }
            // Five or more suited cards leave no room for quads or a full house in 7 cards.
            return 5 << 26 | top(s, 5);
        }
    }
    let quads = a & b & c & d;
    let two = (a & b) | (a & c) | (a & d) | (b & c) | (b & d) | (c & d);
    let three = (a & b & c) | (a & b & d) | (a & c & d) | (b & c & d);
    let hi = |m: u32| 31 - m.leading_zeros();
    if quads != 0 {
        let q = 1 << hi(quads);
        return 7 << 26 | (hi(q) << 13) | top(any & !q, 1);
    }
    if three != 0 {
        let t = 1 << hi(three);
        let p = two & !t;
        if p != 0 {
            return 6 << 26 | (hi(t) << 13) | hi(p);
        }
    }
    let st = straight(any);
    if st > 0 {
        return 4 << 26 | st;
    }
    if three != 0 {
        let t = 1 << hi(three);
        return 3 << 26 | (hi(t) << 13) | top(any & !t, 2);
    }
    if two != 0 {
        let pairs = top(two, 2);
        if pairs.count_ones() == 2 {
            let (h, l) = (hi(pairs), hi(pairs & (pairs - 1) ^ pairs));
            let k = hi(any & !pairs);
            return 2 << 26 | (h << 8) | (l << 4) | k;
        }
        return 1 << 26 | (hi(pairs) << 13) | top(any & !pairs, 3);
    }
    top(any, 5)
}

// ---- exact pair equities -------------------------------------------------------------

fn equity(out: &str, threads: usize) {
    // One representative per suit pattern of boards, with its multiplicity.
    let mut perms = Vec::new();
    for a in 0..4 {
        for b in 0..4 {
            for c in 0..4 {
                for d in 0..4 {
                    if a != b && a != c && a != d && b != c && b != d && c != d {
                        perms.push([a, b, c, d]);
                    }
                }
            }
        }
    }
    let mut boards: Vec<([u32; 4], u32)> = Vec::new();
    for c0 in 0..52u32 {
        for c1 in c0 + 1..52 {
            for c2 in c1 + 1..52 {
                for c3 in c2 + 1..52 {
                    for c4 in c3 + 1..52 {
                        let mut s = [0u32; 4];
                        for c in [c0, c1, c2, c3, c4] {
                            s[(c % 4) as usize] |= 1 << (c / 4);
                        }
                        // Canonical: suit masks in descending order.
                        if s[0] < s[1] || s[1] < s[2] || s[2] < s[3] {
                            continue;
                        }
                        let mut images: Vec<[u32; 4]> = perms.iter().map(|p| [s[p[0]], s[p[1]], s[p[2]], s[p[3]]]).collect();
                        images.sort_unstable();
                        images.dedup();
                        boards.push((s, images.len() as u32));
                    }
                }
            }
        }
    }
    let total: u64 = boards.iter().map(|b| b.1 as u64).sum();
    assert_eq!(total, 2_598_960);
    let cls = class_of();
    let mut combos = Vec::new();
    for a in 0..52usize {
        for b in 0..a {
            combos.push((a, b, cls[a][b]));
        }
    }
    let next = AtomicUsize::new(0);
    let parts: Vec<(Vec<f64>, Vec<f64>)> = std::thread::scope(|sc| {
        let hs: Vec<_> = (0..threads)
            .map(|_| {
                sc.spawn(|| {
                    let mut win = vec![0f64; N * N];
                    let mut tie = vec![0f64; N * N];
                    loop {
                        let k = next.fetch_add(256, Ordering::Relaxed);
                        if k >= boards.len() {
                            break;
                        }
                        for (s, mult) in &boards[k..(k + 256).min(boards.len())] {
                            one_board(s, *mult as f32, &combos, &mut win, &mut tie);
                        }
                    }
                    (win, tie)
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let mut win = vec![0f64; N * N];
    let mut tie = vec![0f64; N * N];
    for (w, t) in &parts {
        for k in 0..N * N {
            win[k] += w[k];
            tie[k] += t[k];
        }
    }
    let mut bytes = Vec::with_capacity(16 * N * N);
    let mut all = vec![0f64; N * N];
    for i in 0..N {
        for j in 0..N {
            all[i * N + j] = win[i * N + j] + win[j * N + i] + tie[i * N + j];
        }
    }
    for m in [&win, &tie] {
        for k in 0..N * N {
            bytes.extend_from_slice(&(m[k] / all[k]).to_le_bytes());
        }
    }
    std::fs::write(out, bytes).unwrap();
}

fn one_board(s: &[u32; 4], mult: f32, combos: &[(usize, usize, usize)], win: &mut [f64], tie: &mut [f64]) {
    let on = |c: usize| s[c % 4] >> (c / 4) & 1 == 1;
    let mut hands: Vec<(u32, usize)> = Vec::with_capacity(1081);
    for (k, &(a, b, _)) in combos.iter().enumerate() {
        if on(a) || on(b) {
            continue;
        }
        let mut t = *s;
        t[a % 4] |= 1 << (a / 4);
        t[b % 4] |= 1 << (b / 4);
        hands.push((strength(&t), k));
    }
    hands.sort_unstable();
    // weaker[class]: combos already passed; by card too, for card removal.
    let mut weaker = [0f32; N];
    let mut by_card = vec![[0f32; N]; 52];
    let mut i = 0;
    while i < hands.len() {
        let mut e = i;
        while e < hands.len() && hands[e].0 == hands[i].0 {
            e += 1;
        }
        for &(_, k) in &hands[i..e] {
            let (a, b, c) = combos[k];
            let row = &mut win[c * N..(c + 1) * N];
            let (xa, xb) = (&by_card[a], &by_card[b]);
            for j in 0..N {
                row[j] += (mult * (weaker[j] - xa[j] - xb[j])) as f64;
            }
        }
        for &(_, k) in &hands[i..e] {
            let (a, b, c) = combos[k];
            for &(_, l) in &hands[i..e] {
                let (x, y, d) = combos[l];
                if a != x && a != y && b != x && b != y {
                    tie[c * N + d] += mult as f64;
                }
            }
        }
        for &(_, k) in &hands[i..e] {
            let (a, b, c) = combos[k];
            weaker[c] += 1.0;
            by_card[a][c] += 1.0;
            by_card[b][c] += 1.0;
        }
        i = e;
    }
}

// ---- sampled multiway equities ----------------------------------------------------------

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        ((self.next() >> 32) * n as u64 >> 32) as usize
    }
}

// Rows of [class x players, share x players] (f64) for random deals.
fn multiway(out: &str, players: usize, deals: usize, boards: usize, seed: u64, threads: usize) {
    let cls = class_of();
    let rows: Vec<Vec<u8>> = std::thread::scope(|sc| {
        let hs: Vec<_> = (0..threads)
            .map(|t| {
                let cls = &cls;
                sc.spawn(move || {
                    let mut buf = Vec::new();
                    for d in (t..deals).step_by(threads) {
                        let mut rng = Rng(seed ^ (d as u64).wrapping_mul(0xD6E8_FEB8_6659_FD93));
                        let mut deck: Vec<usize> = (0..52).collect();
                        for i in 0..2 * players {
                            let j = i + rng.below(52 - i);
                            deck.swap(i, j);
                        }
                        let mut share = vec![0f64; players];
                        for _ in 0..boards {
                            for i in 2 * players..2 * players + 5 {
                                let j = i + rng.below(52 - i);
                                deck.swap(i, j);
                            }
                            let mut s = [0u32; 4];
                            for &c in &deck[2 * players..2 * players + 5] {
                                s[c % 4] |= 1 << (c / 4);
                            }
                            let st: Vec<u32> = (0..players)
                                .map(|p| {
                                    let mut t = s;
                                    for &c in &deck[2 * p..2 * p + 2] {
                                        t[c % 4] |= 1 << (c / 4);
                                    }
                                    strength(&t)
                                })
                                .collect();
                            let best = *st.iter().max().unwrap();
                            let n = st.iter().filter(|&&x| x == best).count() as f64;
                            for p in 0..players {
                                if st[p] == best {
                                    share[p] += 1.0 / n;
                                }
                            }
                        }
                        for p in 0..players {
                            buf.extend_from_slice(&(cls[deck[2 * p]][deck[2 * p + 1]] as f64).to_le_bytes());
                        }
                        for p in 0..players {
                            buf.extend_from_slice(&(share[p] / boards as f64).to_le_bytes());
                        }
                    }
                    buf
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap()).collect()
    });
    std::fs::write(out, rows.concat()).unwrap();
}

// ---- input of a solve ------------------------------------------------------------------

struct Rd {
    b: Vec<u8>,
    p: usize,
}
impl Rd {
    fn u32(&mut self) -> u32 {
        let v = u32::from_le_bytes(self.b[self.p..self.p + 4].try_into().unwrap());
        self.p += 4;
        v
    }
    fn f64(&mut self) -> f64 {
        let v = f64::from_le_bytes(self.b[self.p..self.p + 8].try_into().unwrap());
        self.p += 8;
        v
    }
    fn i32s(&mut self, n: usize) -> Vec<i32> {
        (0..n).map(|_| self.u32() as i32).collect()
    }
    fn vec(&mut self) -> V {
        let mut v = V::ZERO;
        for h in 0..N {
            v.0[h] = self.f64() as f32;
        }
        v
    }
}

struct Part {
    ce: f32,
    own: V,
    opp: V,
}
struct Node {
    player: usize,
    a: usize,
    at: usize, // offset of its regrets and sums, in vectors
    children: [i32; 4],
    cut: i32,
}
struct Terminal {
    active: u32,
    lose: [f32; 9], // value with none of the pot (or outright, for a folded or lone player)
    gain: [f32; 9], // plus this much times the pot share
    tie: [f32; 9],  // plus this much times the chance of a tie (ICM all-ins)
    parts: [i32; 12], // per ordered pair of active players, in seat order
}
struct Multi {
    prod: f32,
    sum: f32,
    own: V,
}
struct Game {
    weights: V,
    hi: [usize; N],
    lo: [usize; N],
    ce: Vec<V>, // columns: ce[j][h] = P(j | h) x equity of h against j
    ct: Vec<V>,
    parts: Vec<Part>,
    multi: [Multi; 2], // 3 and 4 players
    nodes: Vec<Node>,
    terms: Vec<Terminal>,
    slots: usize,
}

fn parse(b: Vec<u8>) -> (Game, usize, usize, f64) {
    let mut r = Rd { b, p: 0 };
    assert_eq!(r.u32(), 0x5048_4c4e, "not a preflop solver input");
    assert_eq!(r.u32(), 1, "version");
    let iterations = r.u32() as usize;
    let every = r.u32() as usize;
    let target = r.f64();
    let weights = r.vec();
    let ce = (0..N).map(|_| r.vec()).collect();
    let ct = (0..N).map(|_| r.vec()).collect();
    let mut multi = || Multi { prod: r.f64() as f32, sum: r.f64() as f32, own: r.vec() };
    let multi = [multi(), multi()];
    let parts: Vec<Part> = (0..r.u32()).map(|_| Part { ce: r.f64() as f32, own: r.vec(), opp: r.vec() }).collect();
    let n = r.u32() as usize;
    let mut slots = 0;
    let mut nodes: Vec<Node> = (0..n)
        .map(|_| {
            let player = r.u32() as usize;
            let a = r.u32() as usize;
            let c = r.i32s(4);
            assert!(player < 9 && (1..=4).contains(&a));
            slots += a;
            Node { player, a, at: slots - a, children: [c[0], c[1], c[2], c[3]], cut: -1 }
        })
        .collect();
    let m = r.u32() as usize;
    let terms: Vec<Terminal> = (0..m)
        .map(|_| {
            let active = r.u32();
            let mut nine = || {
                let mut x = [0f32; 9];
                x.iter_mut().for_each(|v| *v = r.f64() as f32);
                x
            };
            let (lose, gain, tie) = (nine(), nine(), nine());
            let parts_: Vec<i32> = r.i32s(12);
            assert!(active.count_ones() <= 4 && parts_.iter().all(|&k| k < parts.len() as i32));
            Terminal { active, lose, gain, tie, parts: parts_.try_into().unwrap() }
        })
        .collect();
    assert_eq!(r.p, r.b.len(), "trailing input");
    for (i, nd) in nodes.iter().enumerate() {
        for &c in &nd.children[..nd.a] {
            assert!(if c >= 0 { c as usize > i && (c as usize) < n } else { (!c as usize) < m });
        }
    }
    // Subtrees of at most CUT nodes: the units of parallel work.
    const CUT: usize = 300;
    let mut size = vec![1usize; n];
    for i in (0..n).rev() {
        for &c in &nodes[i].children[..nodes[i].a] {
            if c >= 0 {
                size[i] += size[c as usize];
            }
        }
    }
    let mut stack = vec![0usize];
    let mut k = 0;
    while let Some(i) = stack.pop() {
        if size[i] <= CUT {
            nodes[i].cut = k;
            k += 1;
            continue;
        }
        let nd = &nodes[i];
        stack.extend(nd.children[..nd.a].iter().filter(|&&c| c >= 0).map(|&c| c as usize));
    }
    let cs = classes();
    let mut hi = [0; N];
    let mut lo = [0; N];
    for h in 0..N {
        hi[h] = cs[h].0;
        lo[h] = cs[h].1;
    }
    (Game { weights, hi, lo, ce, ct, parts, multi, nodes, terms, slots }, iterations, every, target)
}

// ---- vector kernels ----------------------------------------------------------------------

macro_rules! fast {
    ($name:ident, $body:ident, ($($arg:ident : $ty:ty),*)) => {
        #[inline]
        fn $name($($arg: $ty),*) {
            #[cfg(target_arch = "x86_64")]
            {
                #[target_feature(enable = "avx2,fma")]
                unsafe fn wide($($arg: $ty),*) { $body::<true>($($arg),*) }
                if std::is_x86_feature_detected!("avx2") && std::is_x86_feature_detected!("fma") {
                    return unsafe { wide($($arg),*) };
                }
            }
            $body::<false>($($arg),*)
        }
    };
}

// out = sum over j of r[j] * m[j]. Entries far below the largest can't matter.
#[inline(always)]
fn combine_body<const F: bool>(r: &V, m: &[V], out: &mut V) {
    *out = V::ZERO;
    let max = r.0.iter().fold(0f32, |a, &b| if b > a { b } else { a });
    let floor = max * 1e-8;
    let mut js = [0usize; N];
    let mut k = 0;
    for j in 0..N {
        js[k] = j;
        k += (r.0[j] > floor) as usize;
    }
    let mut i = 0;
    while i + 4 <= k {
        let (a, b, c, d) = (&m[js[i]].0, &m[js[i + 1]].0, &m[js[i + 2]].0, &m[js[i + 3]].0);
        let (ra, rb, rc, rd) = (r.0[js[i]], r.0[js[i + 1]], r.0[js[i + 2]], r.0[js[i + 3]]);
        for h in 0..W {
            out.0[h] = if F {
                ra.mul_add(a[h], rb.mul_add(b[h], rc.mul_add(c[h], rd.mul_add(d[h], out.0[h]))))
            } else {
                ra * a[h] + (rb * b[h] + (rc * c[h] + (rd * d[h] + out.0[h])))
            };
        }
        i += 4;
    }
    while i < k {
        let (a, ra) = (&m[js[i]].0, r.0[js[i]]);
        for h in 0..W {
            out.0[h] += ra * a[h];
        }
        i += 1;
    }
}
fast!(combine, combine_body, (r: &V, m: &[V], out: &mut V));

#[inline(always)]
fn showdown_body<const F: bool>(k: f32, lose: f32, gain: f32, ce: f32, m: &V, e: &V, own: &V, s: &V, out: &mut V) {
    for h in 0..W {
        out.0[h] = k * (lose * m.0[h] + gain * (ce * e.0[h] + own.0[h] * m.0[h] + s.0[h]));
    }
}
fast!(showdown, showdown_body, (k: f32, lose: f32, gain: f32, ce: f32, m: &V, e: &V, own: &V, s: &V, out: &mut V));

#[inline(always)]
fn axpy_body<const F: bool>(k: f32, x: &V, out: &mut V) {
    for h in 0..W {
        out.0[h] += k * x.0[h];
    }
}
fast!(axpy, axpy_body, (k: f32, x: &V, out: &mut V));

#[inline(always)]
fn product_body<const F: bool>(x: &V, y: &V, out: &mut V) {
    for h in 0..W {
        out.0[h] = x.0[h] * y.0[h];
    }
}
fast!(product, product_body, (x: &V, y: &V, out: &mut V));

// Regret matching, one vector per action.
#[inline(always)]
fn matching_body<const F: bool>(r: &[V], out: &mut [V; 4]) {
    let a = r.len();
    let mut s = V::ZERO;
    for x in r {
        for h in 0..W {
            s.0[h] += x.0[h].max(0.0);
        }
    }
    let u = 1.0 / a as f32;
    for k in 0..a {
        for h in 0..W {
            out[k].0[h] = if s.0[h] > 0.0 { r[k].0[h].max(0.0) / s.0[h] } else { u };
        }
    }
}
fast!(matching, matching_body, (r: &[V], out: &mut [V; 4]));

#[inline(always)]
fn update_body<const F: bool>(r: &mut V, s: &mut V, cv: &V, v: &V, own: &V, sig: &V, pos: f32, neg: f32, gamma: f32) {
    for h in 0..W {
        let x = r.0[h];
        r.0[h] = x * (if x > 0.0 { pos } else { neg }) + (cv.0[h] - v.0[h]);
        s.0[h] = s.0[h] * gamma + own.0[h] * sig.0[h];
    }
}
fast!(update, update_body, (r: &mut V, s: &mut V, cv: &V, v: &V, own: &V, sig: &V, pos: f32, neg: f32, gamma: f32));

// ---- solver --------------------------------------------------------------------------------

// A player's reach, with the products showdowns need worked out on demand.
struct Reach {
    r: V,
    scalar: f32,
    have: Cell<u8>,
    mass: UnsafeCell<V>,
    eq: UnsafeCell<V>,
    tie: UnsafeCell<V>,
}

struct Store(UnsafeCell<Vec<V>>);
unsafe impl Sync for Store {}
impl Store {
    fn new(n: usize) -> Store {
        Store(UnsafeCell::new(vec![V::ZERO; n]))
    }
    // Threads work on disjoint subtrees, so on disjoint ranges.
    #[allow(clippy::mut_from_ref)]
    fn get(&self, at: usize, n: usize) -> &mut [V] {
        unsafe { std::slice::from_raw_parts_mut((*self.0.get()).as_mut_ptr().add(at), n) }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Average,
    Best,
}

struct Solver<'a> {
    g: &'a Game,
    regret: Store,
    sum: Store,
    slots: Store,  // values of the cut subtrees
    values: Store, // value of every action, written by record()
}

type Reaches<'r> = [&'r Reach; 9];

impl<'a> Solver<'a> {
    fn new(g: &'a Game) -> Self {
        let cuts = g.nodes.iter().filter(|n| n.cut >= 0).count();
        Solver { g, regret: Store::new(g.slots), sum: Store::new(g.slots), slots: Store::new(cuts), values: Store::new(g.slots) }
    }

    fn reach(&self, r: V) -> Reach {
        let mut m = 0f32;
        for h in 0..N {
            m += r.0[h] * self.g.weights.0[h];
        }
        Reach { r, scalar: m / 1326.0, have: Cell::new(0), mass: UnsafeCell::new(V::ZERO), eq: UnsafeCell::new(V::ZERO), tie: UnsafeCell::new(V::ZERO) }
    }

    // Share of the opponent's combos left once ours are out of the deck, weighted by x
    // (js/preflop.js#mass).
    fn mass_of(&self, x: &V, out: &mut V) {
        let g = self.g;
        let mut all = 0f32;
        let mut held = [0f32; 13];
        for j in 0..N {
            let w = x.0[j] * g.weights.0[j];
            all += w;
            held[g.hi[j]] += w;
            held[g.lo[j]] += w;
        }
        for h in 0..N {
            out.0[h] = (all - (held[g.hi[h]] + held[g.lo[h]]) * 0.25 + x.0[h]) / 1225.0;
        }
    }
    fn mass<'r>(&self, r: &'r Reach) -> &'r V {
        if r.have.get() & 1 == 0 {
            self.mass_of(&r.r, unsafe { &mut *r.mass.get() });
            r.have.set(r.have.get() | 1);
        }
        unsafe { &*r.mass.get() }
    }
    fn eq<'r>(&self, r: &'r Reach) -> &'r V {
        if r.have.get() & 2 == 0 {
            combine(&r.r, &self.g.ce, unsafe { &mut *r.eq.get() });
            r.have.set(r.have.get() | 2);
        }
        unsafe { &*r.eq.get() }
    }
    fn tie<'r>(&self, r: &'r Reach) -> &'r V {
        if r.have.get() & 4 == 0 {
            combine(&r.r, &self.g.ct, unsafe { &mut *r.tie.get() });
            r.have.set(r.have.get() | 4);
        }
        unsafe { &*r.tie.get() }
    }

    fn terminal(&self, t: &Terminal, p: usize, reach: &Reaches, out: &mut V) {
        let g = self.g;
        let here = t.active >> p & 1 == 1;
        let n = t.active.count_ones() as usize;
        let mut k = 1f32;
        for o in 0..9 {
            if o != p && !(here && t.active >> o & 1 == 1) {
                k *= reach[o].scalar;
            }
        }
        if k == 0.0 {
            *out = V::ZERO;
            return;
        }
        if !here || n == 1 {
            out.0 = [k * t.lose[p]; W];
            return;
        }
        // Position of p among the active players, for the pair table.
        let seat = (t.active & ((1 << p) - 1)).count_ones() as usize;
        let mut opps = [0usize; 3];
        let mut pair = [0usize; 3];
        let mut c = 0;
        for o in 0..9 {
            if o != p && t.active >> o & 1 == 1 {
                opps[c] = o;
                pair[c] = t.parts[seat * (n - 1) + c] as usize;
                c += 1;
            }
        }
        if n == 2 {
            let r = reach[opps[0]];
            let q = &g.parts[pair[0]];
            let (m, e) = (self.mass(r), self.eq(r));
            let mut x = V::ZERO;
            let mut s = V::ZERO;
            product(&r.r, &q.opp, &mut x);
            self.mass_of(&x, &mut s);
            showdown(k, t.lose[p], t.gain[p], q.ce, m, e, &q.own, &s, out);
            if t.tie[p] != 0.0 {
                axpy(k * t.tie[p], self.tie(r), out);
            }
            return;
        }
        // Multiway: share = prod x (product of the equities against each opponent)
        // + sum x (their sum) + own[h] + (2 / n) x (what the postflop model adds to each pair).
        let mw = &g.multi[n - 3];
        let mut m = [&V::ZERO; 3];
        let mut e = [&V::ZERO; 3];
        let mut adj = [V::ZERO; 3];
        for c in 0..n - 1 {
            let r = reach[opps[c]];
            let q = &g.parts[pair[c]];
            m[c] = self.mass(r);
            e[c] = self.eq(r);
            let mut x = V::ZERO;
            let mut s = V::ZERO;
            product(&r.r, &q.opp, &mut x);
            self.mass_of(&x, &mut s);
            for h in 0..N {
                adj[c].0[h] = (q.ce - 1.0) * e[c].0[h] + q.own.0[h] * m[c].0[h] + s.0[h];
            }
        }
        let f = 2.0 / n as f32;
        for h in 0..N {
            let mut all = 1f32;
            let mut prod = mw.prod;
            for c in 0..n - 1 {
                all *= m[c].0[h];
                prod *= e[c].0[h];
            }
            let mut s = prod + mw.own.0[h] * all;
            for c in 0..n - 1 {
                let mut rest = 1f32;
                for d in 0..n - 1 {
                    if d != c {
                        rest *= m[d].0[h];
                    }
                }
                s += rest * (mw.sum * e[c].0[h] + f * adj[c].0[h]);
            }
            out.0[h] = k * (t.lose[p] * all + t.gain[p] * s);
        }
        for h in N..W {
            out.0[h] = 0.0;
        }
    }

    fn visit(&self, c: i32, p: usize, reach: &Reaches, own: &V, step: &Step, out: &mut V) {
        if c < 0 {
            self.terminal(&self.g.terms[!c as usize], p, reach, out);
        } else {
            self.cfr(c as usize, p, reach, own, step, out);
        }
    }

    fn cfr(&self, i: usize, p: usize, reach: &Reaches, own: &V, step: &Step, out: &mut V) {
        let nd = &self.g.nodes[i];
        if step.top && nd.cut >= 0 {
            *out = self.slots.get(nd.cut as usize, 1)[0];
            return;
        }
        let mut sig = [V::ZERO; 4];
        let regret = self.regret.get(nd.at, nd.a);
        matching(regret, &mut sig);
        *out = V::ZERO;
        if nd.player != p {
            for a in 0..nd.a {
                let next = self.reach(tremble(&reach[nd.player].r, &sig[a]));
                let mut r = *reach;
                r[nd.player] = &next;
                let mut cv = V::ZERO;
                self.visit(nd.children[a], p, &r, own, step, &mut cv);
                axpy(1.0, &cv, out);
            }
            return;
        }
        let mut cvs = [V::ZERO; 4];
        for a in 0..nd.a {
            let next = tremble(own, &sig[a]);
            self.visit(nd.children[a], p, reach, &next, step, &mut cvs[a]);
            for h in 0..N {
                out.0[h] += sig[a].0[h] * cvs[a].0[h];
            }
        }
        let sum = self.sum.get(nd.at, nd.a);
        for a in 0..nd.a {
            update(&mut regret[a], &mut sum[a], &cvs[a], out, own, &sig[a], step.pos, step.neg, step.gamma);
        }
    }

    // Collect every cut subtree's reaches: (node, reach of each player).
    fn collect(&self, i: usize, reach: [V; 9], jobs: &mut Vec<(usize, [V; 9])>) {
        let nd = &self.g.nodes[i];
        if nd.cut >= 0 {
            jobs.push((i, reach));
            return;
        }
        let mut sig = [V::ZERO; 4];
        matching(self.regret.get(nd.at, nd.a), &mut sig);
        for a in 0..nd.a {
            if nd.children[a] >= 0 {
                let mut r = reach;
                r[nd.player] = tremble(&reach[nd.player], &sig[a]);
                self.collect(nd.children[a] as usize, r, jobs);
            }
        }
    }

    fn ones(&self) -> V {
        let mut v = V::ZERO;
        v.0[..N].fill(1.0);
        v
    }

    fn iterate(&self, t: usize, threads: usize) {
        let t = t as f64;
        let mut step = Step { pos: (t.powf(1.5) / (t.powf(1.5) + 1.0)) as f32, neg: 0.5, gamma: ((t / (t + 1.0)).powi(2)) as f32, top: false };
        let start = self.ones();
        for p in 0..9 {
            let mut jobs = Vec::new();
            self.collect(0, [start; 9], &mut jobs);
            let next = AtomicUsize::new(0);
            std::thread::scope(|sc| {
                for _ in 0..threads {
                    sc.spawn(|| loop {
                        let k = next.fetch_add(1, Ordering::Relaxed);
                        if k >= jobs.len() {
                            break;
                        }
                        let (i, r) = &jobs[k];
                        let rs: Vec<Reach> = r.iter().map(|x| self.reach(*x)).collect();
                        let refs: Reaches = std::array::from_fn(|o| &rs[o]);
                        self.cfr(*i, p, &refs, &r[p], &step, &mut self.slots.get(self.g.nodes[*i].cut as usize, 1)[0]);
                    });
                }
            });
            step.top = true;
            let rs: Vec<Reach> = (0..9).map(|_| self.reach(start)).collect();
            let refs: Reaches = std::array::from_fn(|o| &rs[o]);
            let mut out = V::ZERO;
            self.cfr(0, p, &refs, &start, &step, &mut out);
            step.top = false;
        }
    }

    fn average(&self, nd: &Node, out: &mut [V; 4]) {
        let s = self.sum.get(nd.at, nd.a);
        for h in 0..N {
            let t: f32 = s.iter().map(|x| x.0[h]).sum();
            for a in 0..nd.a {
                out[a].0[h] = if t > 0.0 { s[a].0[h] / t } else { 1.0 / nd.a as f32 };
            }
        }
    }

    // Value of p's hands against everyone's average strategy, playing it too or
    // best-responding; `record` keeps the value of each of p's actions.
    fn evaluate(&self, c: i32, p: usize, reach: &Reaches, mode: Mode, record: bool, out: &mut V) {
        if c < 0 {
            self.terminal(&self.g.terms[!c as usize], p, reach, out);
            return;
        }
        let nd = &self.g.nodes[c as usize];
        let mut sig = [V::ZERO; 4];
        self.average(nd, &mut sig);
        *out = V::ZERO;
        if nd.player != p {
            for a in 0..nd.a {
                let mut x = V::ZERO;
                product(&reach[nd.player].r, &sig[a], &mut x);
                if x.0.iter().all(|&y| y == 0.0) {
                    continue;
                }
                let next = self.reach(x);
                let mut r = *reach;
                r[nd.player] = &next;
                let mut cv = V::ZERO;
                self.evaluate(nd.children[a], p, &r, mode, record, &mut cv);
                axpy(1.0, &cv, out);
            }
            return;
        }
        for a in 0..nd.a {
            let mut cv = V::ZERO;
            self.evaluate(nd.children[a], p, reach, mode, record, &mut cv);
            for h in 0..N {
                match mode {
                    Mode::Best => out.0[h] = if a == 0 { cv.0[h] } else { out.0[h].max(cv.0[h]) },
                    Mode::Average => out.0[h] += sig[a].0[h] * cv.0[h],
                }
            }
            if record {
                self.values.get(nd.at, nd.a)[a] = cv;
            }
        }
    }

    // Per player: value of the average strategy and what a best response adds.
    fn exploitability(&self, threads: usize, record: bool) -> Vec<(f64, f64)> {
        let next = AtomicUsize::new(0);
        let mut out = vec![(0f64, 0f64); 9];
        std::thread::scope(|sc| {
            let hs: Vec<_> = (0..threads.min(9))
                .map(|_| {
                    sc.spawn(|| {
                        let mut got = Vec::new();
                        loop {
                            let p = next.fetch_add(1, Ordering::Relaxed);
                            if p >= 9 {
                                return got;
                            }
                            let rs: Vec<Reach> = (0..9).map(|_| self.reach(self.ones())).collect();
                            let refs: Reaches = std::array::from_fn(|o| &rs[o]);
                            let mean = |v: &V| (0..N).map(|h| v.0[h] as f64 * self.g.weights.0[h] as f64).sum::<f64>() / 1326.0;
                            let mut v = V::ZERO;
                            self.evaluate(0, p, &refs, Mode::Average, false, &mut v);
                            let avg = mean(&v);
                            self.evaluate(0, p, &refs, Mode::Best, record, &mut v);
                            got.push((p, avg, mean(&v) - avg));
                        }
                    })
                })
                .collect();
            for h in hs {
                for (p, v, g) in h.join().unwrap() {
                    out[p] = (v, g);
                }
            }
        });
        out
    }
}

struct Step {
    pos: f32,
    neg: f32,
    gamma: f32,
    top: bool,
}

// Every action keeps at least TREMBLE of its reach, so answers to lines nobody
// takes are still trained.
#[inline]
fn tremble(r: &V, sig: &V) -> V {
    let mut x = V::ZERO;
    for h in 0..N {
        x.0[h] = r.0[h] * sig.0[h].max(TREMBLE);
    }
    x
}

fn solve(input: &str, output: &str, threads: usize) {
    let (g, iterations, every, target) = parse(std::fs::read(input).unwrap());
    let s = Solver::new(&g);
    let t0 = Instant::now();
    let mut done = 0;
    let mut ex = vec![(0f64, 0f64); 9];
    while done < iterations {
        done += 1;
        s.iterate(done, threads);
        if done % every == 0 || done == iterations {
            ex = s.exploitability(threads, false);
            let worst = ex.iter().map(|e| e.1).fold(0.0, f64::max);
            eprintln!("  it {done} ({:.0} s): worst seat gains {:.3} bb/100 from a best response", t0.elapsed().as_secs_f64(), worst * 100.0);
            if worst <= target {
                break;
            }
        }
    }
    s.exploitability(threads, true);
    // Iterations, per player value and gain, then per node the average strategy
    // and the action values (f32, action-major).
    let mut out: Vec<u8> = Vec::with_capacity(160 + g.slots * N * 8);
    out.extend_from_slice(&(done as f64).to_le_bytes());
    for (v, gain) in &ex {
        out.extend_from_slice(&v.to_le_bytes());
        out.extend_from_slice(&gain.to_le_bytes());
    }
    for nd in &g.nodes {
        let mut sig = [V::ZERO; 4];
        s.average(nd, &mut sig);
        for v in sig[..nd.a].iter().chain(s.values.get(nd.at, nd.a).iter()) {
            for h in 0..N {
                out.extend_from_slice(&v.0[h].to_le_bytes());
            }
        }
    }
    std::fs::write(output, out).unwrap();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let opt = |name: &str, def: usize| args.iter().position(|a| a == name).map_or(def, |i| args[i + 1].parse().unwrap());
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let threads = opt("--threads", cores).max(1);
    match args.get(1).map(String::as_str) {
        Some("equity") => equity(&args[2], threads),
        Some("multiway") => multiway(&args[2], opt("--players", 3), opt("--deals", 200_000), opt("--boards", 1000), opt("--seed", 1) as u64, threads),
        Some("solve") => solve(&args[2], &args[3], threads),
        _ => {
            eprintln!("usage: nlhe-preflop equity <out> | multiway <out> --players 3 | solve <in> <out>");
            std::process::exit(2);
        }
    }
}
