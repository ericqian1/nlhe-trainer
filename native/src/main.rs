#![allow(clippy::too_many_arguments, clippy::needless_range_loop)]
// Index loops are kept on purpose: they mirror js/solver.js line for line.
// Native compute backend for js/solver.js.
//
// js/native.js serialises a built Solver (tree, hands, showdown orders, suit
// isomorphism maps, node locks, discount schedule) to a binary file; this
// program runs the CFR iterations and the exploitability checks and writes the
// strategy sums (and regrets) back. The tree, the queries and the export stay
// in JavaScript, so the only code duplicated here is the iteration math.
//
// Every floating-point operation mirrors js/solver.js in the same order
// (f64 arithmetic, f32 storage, the same summation order, the DCFR discounts
// computed by JavaScript), so a native solve reproduces the JavaScript solve
// bit for bit; tests/native.test.js checks that. Threads split chance nodes
// by card; each card's values are summed in card order afterwards, so the
// result doesn't depend on the thread count either.
//
// Usage: nlhe-solver <in.bin> <out.bin> [--threads N] [--label text] [--values]
// --values writes each hand's value instead of the strategies (js/native.js#nativeValues).

use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Instant;

const MAGIC: &[u8; 4] = b"NLHS";
const VERSION: u32 = 1;
const LOCK_EPS: f64 = 1e-3;

// Unchecked indexing for the hot loops. Every index comes from data that
// parse() validates (cards < 52, hand indices < n, permutation maps and
// showdown orders within range), so the bounds checks can't fail.
macro_rules! g {
    ($s:expr, $i:expr) => {
        {
            #[allow(unused_unsafe)]
            let v = unsafe { *$s.get_unchecked($i) };
            v
        }
    };
}
macro_rules! gm {
    ($s:expr, $i:expr) => {
        {
            #[allow(unused_unsafe)]
            let v = unsafe { $s.get_unchecked_mut($i) };
            v
        }
    };
}

// ---- input -------------------------------------------------------------------

struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Rd<'a> {
    fn bytes(&mut self, n: usize) -> &'a [u8] {
        let s = &self.b[self.p..self.p + n];
        self.p += n;
        s
    }
    fn u8(&mut self) -> u8 {
        self.bytes(1)[0]
    }
    fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.bytes(4).try_into().unwrap())
    }
    fn i32(&mut self) -> i32 {
        i32::from_le_bytes(self.bytes(4).try_into().unwrap())
    }
    fn f64(&mut self) -> f64 {
        f64::from_le_bytes(self.bytes(8).try_into().unwrap())
    }
    fn f64s(&mut self, n: usize) -> Vec<f64> {
        (0..n).map(|_| self.f64()).collect()
    }
    fn f32s(&mut self, n: usize) -> Vec<f32> {
        self.bytes(n * 4).chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
    }
    fn i32s(&mut self, n: usize) -> Vec<i32> {
        (0..n).map(|_| self.i32()).collect()
    }
    fn u32s(&mut self, n: usize) -> Vec<u32> {
        (0..n).map(|_| self.u32()).collect()
    }
    fn u8s(&mut self, n: usize) -> Vec<u8> {
        self.bytes(n).to_vec()
    }
}

// ---- tree ----------------------------------------------------------------------

struct Fixed {
    probs: Vec<f64>, // A * nP
    mask: Vec<u8>,   // nP
}

struct Act {
    player: usize,
    a: usize,
    n_locked: usize,
    children: Box<[u32]>,
    locked: Box<[bool]>,
    aggr: Box<[bool]>,
    roff: usize,
    soff: Option<usize>,
    fixed: Option<Box<Fixed>>,
}

struct Chance {
    reps: Vec<u8>,
    children: Vec<u32>,
    orbits: Vec<Vec<(u8, u8)>>, // (card, gInv)
    denom: f64,
}

enum Node {
    Act(Act),
    Fold { folder: usize, c: [f64; 2] },
    Show { c: f64, river: u32 },
    Chance(Box<Chance>),
    Equity { c: f64 },
}

struct River {
    score: [Vec<i32>; 2],
    order: [Vec<u32>; 2],
}

struct Tree {
    pot: f64,
    n: [usize; 2],
    weights: [Vec<f64>; 2],
    cards: [Vec<u8>; 2],
    same: [Vec<i32>; 2],
    with_card: [Vec<Vec<u32>>; 2],
    perm: [Vec<Option<Vec<u32>>>; 2],
    nodes: Vec<Node>,
    rivers: Vec<River>,
    eq: Vec<f32>,
    max_a: usize,
    regret_len: usize,
    sum_len: usize,
}

struct Plan {
    dcfr: bool,
    start_iter: usize,
    max_iter: usize,
    check_every: usize,
    target: f64,
    keep_regrets: bool,
    pos: Vec<f64>, // DCFR discounts by iteration t (index t)
    neg: f64,
    avg: Vec<f64>,
    regret: Option<Vec<f32>>,
    sum: Option<Vec<f32>>,
}

fn parse(buf: &[u8]) -> (Tree, Plan) {
    let mut r = Rd { b: buf, p: 0 };
    assert!(r.bytes(4) == MAGIC, "not a solver input file");
    let v = r.u32();
    assert!(v == VERSION, "input format {} (this binary reads {})", v, VERSION);
    let pot = r.f64();
    let n = [r.u32() as usize, r.u32() as usize];
    let weights = [r.f64s(n[0]), r.f64s(n[1])];
    let cards = [r.u8s(2 * n[0]), r.u8s(2 * n[1])];
    let same = [r.i32s(n[0]), r.i32s(n[1])];
    let mut with_card: [Vec<Vec<u32>>; 2] = [vec![Vec::new(); 52], vec![Vec::new(); 52]];
    for p in 0..2 {
        // Same order as js/solver.js#setupHands: by hand, first card then second.
        for i in 0..n[p] {
            with_card[p][cards[p][2 * i] as usize].push(i as u32);
            with_card[p][cards[p][2 * i + 1] as usize].push(i as u32);
        }
    }
    let mut perm: [Vec<Option<Vec<u32>>>; 2] = [vec![None; 24], vec![None; 24]];
    for g in 0..24 {
        if r.u8() == 1 {
            for p in 0..2 {
                perm[p][g] = Some(r.u32s(n[p]));
            }
        }
    }
    let count = r.u32() as usize;
    let mut nodes = Vec::with_capacity(count);
    let (mut roff, mut soff, mut max_a) = (0usize, 0usize, 1usize);
    for _ in 0..count {
        let kind = r.u8();
        nodes.push(match kind {
            0 => {
                let player = r.u8() as usize;
                let a = r.u8() as usize;
                let has_sum = r.u8() == 1;
                let children = r.u32s(a).into_boxed_slice();
                let locked: Box<[bool]> = r.u8s(a).iter().map(|&x| x == 1).collect();
                let aggr: Box<[bool]> = r.u8s(a).iter().map(|&x| x == 1).collect();
                let fixed = if r.u8() == 1 {
                    let probs = r.f64s(a * n[player]);
                    let mask = r.u8s(n[player]);
                    Some(Box::new(Fixed { probs, mask }))
                } else {
                    None
                };
                let size = a * n[player];
                let node = Act {
                    player,
                    a,
                    n_locked: locked.iter().filter(|&&x| x).count(),
                    children,
                    locked,
                    aggr,
                    roff,
                    soff: if has_sum { Some(soff) } else { None },
                    fixed,
                };
                roff += size;
                if has_sum {
                    soff += size;
                }
                max_a = max_a.max(a);
                Node::Act(node)
            }
            1 => {
                let folder = r.u8() as usize;
                Node::Fold { folder, c: [r.f64(), r.f64()] }
            }
            2 => {
                let c = r.f64();
                Node::Show { c, river: r.u32() }
            }
            3 => {
                let k = r.u32() as usize;
                let denom = r.f64();
                let mut ch = Chance { reps: Vec::with_capacity(k), children: Vec::with_capacity(k), orbits: Vec::with_capacity(k), denom };
                for _ in 0..k {
                    ch.reps.push(r.u8());
                    ch.children.push(r.u32());
                    let m = r.u8() as usize;
                    ch.orbits.push((0..m).map(|_| (r.u8(), r.u8())).collect());
                }
                Node::Chance(Box::new(ch))
            }
            4 => Node::Equity { c: r.f64() },
            _ => panic!("bad node kind {}", kind),
        });
    }
    let nr = r.u32() as usize;
    let mut rivers = Vec::with_capacity(nr);
    for _ in 0..nr {
        let s0 = r.i32s(n[0]);
        let s1 = r.i32s(n[1]);
        let l0 = r.u32() as usize;
        let o0 = r.u32s(l0);
        let l1 = r.u32() as usize;
        let o1 = r.u32s(l1);
        rivers.push(River { score: [s0, s1], order: [o0, o1] });
    }
    let eq_len = r.u32() as usize;
    let eq = r.f32s(eq_len);
    // Plan.
    let dcfr = r.u8() == 1;
    let start_iter = r.u32() as usize;
    let max_iter = r.u32() as usize;
    let check_every = r.u32() as usize;
    let target = r.f64();
    let keep_regrets = r.u8() == 1;
    let nd = r.u32() as usize;
    let pos = r.f64s(nd);
    let neg = r.f64();
    let avg = r.f64s(nd);
    let (regret, sum) = if r.u8() == 1 { (Some(r.f32s(roff)), Some(r.f32s(soff))) } else { (None, None) };
    assert!(r.p == buf.len(), "trailing bytes in input");
    let tree = Tree { pot, n, weights, cards, same, with_card, perm, nodes, rivers, eq, max_a, regret_len: roff, sum_len: soff };
    validate(&tree);
    let plan = Plan { dcfr, start_iter, max_iter, check_every, target, keep_regrets, pos, neg, avg, regret, sum };
    (tree, plan)
}

// Every index the unchecked loops use must be in range.
fn validate(t: &Tree) {
    let count = t.nodes.len();
    for p in 0..2 {
        assert!(t.n[p] > 0 && t.weights[p].len() == t.n[p]);
        assert!(t.cards[p].iter().all(|&c| c < 52), "card out of range");
        assert!(t.same[p].iter().all(|&j| j >= -1 && (j as i64) < t.n[1 - p] as i64), "bad same-hand index");
        for m in t.perm[p].iter().flatten() {
            assert!(m.len() == t.n[p] && m.iter().all(|&j| (j as usize) < t.n[p]), "bad permutation map");
        }
    }
    for r in &t.rivers {
        for p in 0..2 {
            assert!(r.score[p].len() == t.n[p] && r.order[p].iter().all(|&i| (i as usize) < t.n[p]), "bad showdown data");
        }
    }
    for node in &t.nodes {
        match node {
            Node::Act(a) => {
                assert!(a.a > 0 && a.a > a.n_locked && a.children.iter().all(|&c| (c as usize) < count), "bad action node");
                if let Some(f) = &a.fixed {
                    assert!(f.probs.len() == a.a * t.n[a.player] && f.mask.len() == t.n[a.player]);
                }
            }
            Node::Chance(ch) => {
                for k in 0..ch.reps.len() {
                    assert!(ch.reps[k] < 52 && (ch.children[k] as usize) < count, "bad chance node");
                    for &(card, g) in &ch.orbits[k] {
                        assert!(card < 52 && g < 24 && t.perm[0][g as usize].is_some() && t.perm[1][g as usize].is_some(), "bad orbit");
                    }
                }
            }
            Node::Show { river, .. } => assert!((*river as usize) < t.rivers.len(), "bad river index"),
            Node::Equity { .. } => assert!(t.eq.len() == t.n[0] * t.n[1], "missing equity matrix"),
            Node::Fold { folder, .. } => assert!(*folder < 2),
        }
    }
}

// ---- shared mutable state ------------------------------------------------------------
// Regrets and strategy sums live in two flat arrays. Each tree node owns a
// disjoint slice and every node has one parent, so threads working on
// different chance children never touch the same slice.

#[derive(Clone, Copy)]
struct Ptr(*mut f32);
unsafe impl Send for Ptr {}
unsafe impl Sync for Ptr {}

// ---- per-thread scratch ----------------------------------------------------------------

#[derive(Default)]
struct Buf {
    vals: Vec<f64>,
    child: Vec<Vec<f64>>,
    reach: Vec<f64>,
    sigma: Vec<f64>,
    ro: Vec<f64>,
    rs: Vec<f64>,
}

struct Ctx {
    bufs: Vec<Buf>,
    cs: [f64; 52],
    win: Vec<f64>,
    lose: Vec<f64>,
    tmp: Vec<f64>,
    par: bool,
    n: usize,
    max_a: usize,
}

impl Ctx {
    fn new(n: usize, max_a: usize) -> Ctx {
        Ctx { bufs: Vec::new(), cs: [0.0; 52], win: vec![0.0; n], lose: vec![0.0; n], tmp: vec![0.0; n], par: false, n, max_a }
    }
    fn take(&mut self, d: usize) -> Buf {
        while self.bufs.len() <= d {
            let n = self.n;
            self.bufs.push(Buf {
                vals: vec![0.0; n],
                child: (0..self.max_a).map(|_| vec![0.0; n]).collect(),
                reach: vec![0.0; n],
                sigma: vec![0.0; self.max_a * n],
                ro: vec![0.0; n],
                rs: vec![0.0; n],
            });
        }
        std::mem::take(&mut self.bufs[d])
    }
    fn put(&mut self, d: usize, b: Buf) {
        self.bufs[d] = b;
    }
}

#[derive(Clone, Copy)]
enum Mode {
    Cfr(f64),
    Br,
    Avg, // both players play the average strategy (--values)
}

struct Disc {
    pos: f64,
    neg: f64,
    avg: f64,
}

struct Solver<'t> {
    t: &'t Tree,
    reg: Ptr,
    sum: Ptr,
    disc: Option<Disc>,
    matched: bool, // terminals pay the chips each player put in and had matched
    threads: usize,
    pool: Vec<Mutex<Ctx>>,
}

impl<'t> Solver<'t> {
    // Safety: each node's slice is disjoint from every other node's and only
    // the thread working on that node's subtree touches it (see Ptr).
    #[inline]
    fn regret_ro(&self, nd: &Act) -> &[f32] {
        unsafe { std::slice::from_raw_parts(self.reg.0.add(nd.roff), nd.a * self.t.n[nd.player]) }
    }
    #[inline]
    #[allow(clippy::mut_from_ref)]
    fn regret(&self, nd: &Act) -> &mut [f32] {
        unsafe { std::slice::from_raw_parts_mut(self.reg.0.add(nd.roff), nd.a * self.t.n[nd.player]) }
    }
    #[inline]
    #[allow(clippy::mut_from_ref)]
    fn sums(&self, nd: &Act) -> Option<&mut [f32]> {
        nd.soff.map(|o| unsafe { std::slice::from_raw_parts_mut(self.sum.0.add(o), nd.a * self.t.n[nd.player]) })
    }

    // ---- terminal values ----

    fn blocked_sums(&self, cs: &mut [f64; 52], p: usize, r: &[f64], out: &mut [f64]) {
        let t = self.t;
        let opp = 1 - p;
        *cs = [0.0; 52];
        let no = t.n[opp];
        let oc = &t.cards[opp][..2 * no];
        let r = &r[..no];
        let mut total = 0.0;
        for j in 0..no {
            let v = g!(r, j);
            if v == 0.0 {
                continue;
            }
            total += v;
            *gm!(cs, g!(oc, 2 * j) as usize) += v;
            *gm!(cs, g!(oc, 2 * j + 1) as usize) += v;
        }
        let np = t.n[p];
        let mc = &t.cards[p][..2 * np];
        let same = &t.same[p][..np];
        let out = &mut out[..np];
        for i in 0..np {
            let s = g!(same, i);
            *gm!(out, i) = total - g!(cs, g!(mc, 2 * i) as usize) - g!(cs, g!(mc, 2 * i + 1) as usize) + if s >= 0 { g!(r, s as usize) } else { 0.0 };
        }
    }

    fn showdown_sums(&self, cx: &mut Ctx, p: usize, r: &[f64], river: &River) {
        let t = self.t;
        let opp = 1 - p;
        let my_score = &river.score[p][..];
        let my_ord = &river.order[p][..];
        let op_score = &river.score[opp][..];
        let op_ord = &river.order[opp][..];
        let mc = &t.cards[p][..];
        let oc = &t.cards[opp][..];
        let cs = &mut cx.cs;
        let win = &mut cx.win[..];
        let lose = &mut cx.lose[..];
        *cs = [0.0; 52];
        let mut total = 0.0;
        let mut j = 0usize;
        let n_ord = op_ord.len();
        for k in 0..my_ord.len() {
            let i = g!(my_ord, k) as usize;
            let s = g!(my_score, i);
            while j < n_ord && g!(op_score, g!(op_ord, j) as usize) < s {
                let o = g!(op_ord, j) as usize;
                j += 1;
                let v = g!(r, o);
                total += v;
                *gm!(cs, g!(oc, 2 * o) as usize) += v;
                *gm!(cs, g!(oc, 2 * o + 1) as usize) += v;
            }
            *gm!(win, i) = total - g!(cs, g!(mc, 2 * i) as usize) - g!(cs, g!(mc, 2 * i + 1) as usize);
        }
        *cs = [0.0; 52];
        total = 0.0;
        let mut j = n_ord;
        for k in (0..my_ord.len()).rev() {
            let i = g!(my_ord, k) as usize;
            let s = g!(my_score, i);
            while j > 0 && g!(op_score, g!(op_ord, j - 1) as usize) > s {
                j -= 1;
                let o = g!(op_ord, j) as usize;
                let v = g!(r, o);
                total += v;
                *gm!(cs, g!(oc, 2 * o) as usize) += v;
                *gm!(cs, g!(oc, 2 * o + 1) as usize) += v;
            }
            *gm!(lose, i) = total - g!(cs, g!(mc, 2 * i) as usize) - g!(cs, g!(mc, 2 * i + 1) as usize);
        }
    }

    fn terminal(&self, cx: &mut Ctx, node: &Node, p: usize, r: &[f64], out: &mut [f64]) {
        let t = self.t;
        let np = t.n[p];
        self.blocked_sums(&mut cx.cs, p, r, out);
        if self.matched {
            let (chips, score) = match node {
                Node::Fold { c, .. } => (c[0].min(c[1]), None),
                Node::Show { c, river } => (*c, Some(&t.rivers[*river as usize].score[p])),
                Node::Equity { c } => (*c, None),
                _ => unreachable!(),
            };
            for i in 0..np {
                out[i] *= if score.is_some_and(|s| s[i] < 0) { 0.0 } else { chips };
            }
            return;
        }
        match node {
            Node::Fold { folder, c } => {
                let payoff = if *folder == p { -c[p] } else { t.pot + c[1 - p] };
                for x in out[..np].iter_mut() {
                    *x *= payoff;
                }
            }
            Node::Equity { c } => {
                let c = *c;
                let total = t.pot + 2.0 * c;
                self.equity_dot(cx, p, r, out);
                let eq = &cx.tmp;
                for i in 0..np {
                    out[i] = total * eq[i] - c * out[i];
                }
            }
            Node::Show { c, river } => {
                let c = *c;
                let total = t.pot + 2.0 * c;
                let river = &t.rivers[*river as usize];
                self.showdown_sums(cx, p, r, river);
                let score = &river.score[p];
                for i in 0..np {
                    if score[i] < 0 {
                        out[i] = 0.0;
                        continue;
                    }
                    let v = out[i];
                    out[i] = total * (0.5 * (v + cx.win[i] - cx.lose[i])) - c * v;
                }
            }
            _ => unreachable!(),
        }
    }

    // cx.tmp[i] = equity-weighted opponent reach (js/solver.js#equityDot).
    fn equity_dot(&self, cx: &mut Ctx, p: usize, r: &[f64], valid: &[f64]) {
        let t = self.t;
        let (n0, n1) = (t.n[0], t.n[1]);
        let e = &t.eq;
        let out = &mut cx.tmp;
        if p == 0 {
            for i in 0..n0 {
                let mut s = 0.0;
                let row = &e[i * n1..(i + 1) * n1];
                for j in 0..n1 {
                    s += row[j] as f64 * r[j];
                }
                out[i] = s;
            }
            return;
        }
        out[..n1].fill(0.0);
        for i in 0..n0 {
            let ri = r[i];
            if ri == 0.0 {
                continue;
            }
            let row = &e[i * n1..(i + 1) * n1];
            for j in 0..n1 {
                out[j] += row[j] as f64 * ri;
            }
        }
        for j in 0..n1 {
            out[j] = valid[j] - out[j];
        }
    }

    // ---- strategies ----

    fn apply_fixed(&self, nd: &Act, out: &mut [f64]) {
        if let Some(f) = &nd.fixed {
            let np = self.t.n[nd.player];
            for i in 0..np {
                if f.mask[i] == 0 {
                    continue;
                }
                for a in 0..nd.a {
                    out[a * np + i] = f.probs[a * np + i];
                }
            }
        }
    }

    fn current(&self, nd: &Act, out: &mut [f64]) {
        let a_n = nd.a;
        let np = self.t.n[nd.player];
        let r = &self.regret_ro(nd)[..a_n * np];
        let out = &mut out[..a_n * np];
        let uniform = 1.0 / (a_n - nd.n_locked) as f64;
        if nd.n_locked == 0 {
            for i in 0..np {
                let mut sum = 0.0;
                for a in 0..a_n {
                    let x = g!(r, a * np + i) as f64;
                    if x > 0.0 {
                        sum += x;
                    }
                }
                if sum > 0.0 {
                    for a in 0..a_n {
                        let x = g!(r, a * np + i) as f64;
                        *gm!(out, a * np + i) = if x > 0.0 { x / sum } else { 0.0 };
                    }
                } else {
                    for a in 0..a_n {
                        *gm!(out, a * np + i) = uniform;
                    }
                }
            }
        } else {
            let locked = &nd.locked[..a_n];
            let aggr_mask = &nd.aggr[..a_n];
            for i in 0..np {
                let mut sum = 0.0;
                for a in 0..a_n {
                    let x = g!(r, a * np + i) as f64;
                    if !locked[a] && x > 0.0 {
                        sum += x;
                    }
                }
                let mut aggr = 0.0;
                for a in 0..a_n {
                    if locked[a] {
                        continue;
                    }
                    let x = g!(r, a * np + i) as f64;
                    let v = if sum > 0.0 { if x > 0.0 { x / sum } else { 0.0 } } else { uniform };
                    *gm!(out, a * np + i) = v;
                    if aggr_mask[a] {
                        aggr += v;
                    }
                }
                let each = LOCK_EPS * (aggr + 0.02);
                let keep = 1.0 - each * nd.n_locked as f64;
                for a in 0..a_n {
                    let o = gm!(out, a * np + i);
                    *o = if locked[a] { each } else { *o * keep };
                }
            }
        }
        self.apply_fixed(nd, out);
    }

    fn strategy(&self, nd: &Act, out: &mut [f64]) {
        let s = match self.sums(nd) {
            None => return self.current(nd, out),
            Some(s) => s,
        };
        let a_n = nd.a;
        let np = self.t.n[nd.player];
        let s = &s[..a_n * np];
        let out = &mut out[..a_n * np];
        for i in 0..np {
            let mut sum = 0.0;
            for a in 0..a_n {
                sum += g!(s, a * np + i) as f64;
            }
            for a in 0..a_n {
                *gm!(out, a * np + i) = if sum > 0.0 { g!(s, a * np + i) as f64 / sum } else { 1.0 / a_n as f64 };
            }
        }
        self.apply_fixed(nd, out);
    }

    // ---- traversal: values of p's hands at node `id` end up in cx.bufs[d].vals ----

    fn visit(&self, cx: &mut Ctx, id: u32, p: usize, r_opp: &[f64], r_self: &[f64], mode: Mode, d: usize) {
        let node = &self.t.nodes[id as usize];
        match node {
            Node::Chance(ch) => self.chance(cx, ch, p, r_opp, if let Mode::Cfr(_) = mode { Some(r_self) } else { None }, mode, d),
            Node::Act(nd) => match mode {
                Mode::Cfr(t) => self.cfr_act(cx, nd, p, r_opp, r_self, t, d),
                Mode::Br | Mode::Avg => self.br_act(cx, nd, p, r_opp, r_self, mode, d),
            },
            _ => {
                let mut b = cx.take(d);
                self.terminal(cx, node, p, r_opp, &mut b.vals);
                cx.put(d, b);
            }
        }
    }

    fn cfr_act(&self, cx: &mut Ctx, nd: &Act, p: usize, r_opp: &[f64], r_self: &[f64], t: f64, d: usize) {
        let mut b = cx.take(d);
        let a_n = nd.a;
        let np = self.t.n[nd.player];
        self.current(nd, &mut b.sigma);
        if nd.player == p {
            let r_self = &r_self[..np];
            for a in 0..a_n {
                let sig = &b.sigma[a * np..(a + 1) * np];
                let reach = &mut b.reach[..np];
                for i in 0..np {
                    *gm!(reach, i) = g!(r_self, i) * g!(sig, i);
                }
                self.visit(cx, nd.children[a], p, r_opp, &b.reach[..np], Mode::Cfr(t), d + 1);
                b.child[a][..np].copy_from_slice(&cx.bufs[d + 1].vals[..np]);
            }
            let vals = &mut b.vals[..np];
            vals.fill(0.0);
            for a in 0..a_n {
                let sig = &b.sigma[a * np..(a + 1) * np];
                let ch = &b.child[a][..np];
                for i in 0..np {
                    *gm!(vals, i) += g!(sig, i) * g!(ch, i);
                }
            }
            let vals = &b.vals[..np];
            let r = self.regret(nd);
            let s = self.sums(nd);
            // JS interleaves regret and sum updates per action; they touch
            // different arrays, so the order doesn't change any value.
            match &self.disc {
                Some(dc) => {
                    for a in 0..a_n {
                        let ra = &mut r[a * np..(a + 1) * np];
                        let v = &b.child[a][..np];
                        for i in 0..np {
                            let x = g!(ra, i) as f64;
                            *gm!(ra, i) = (x * (if x > 0.0 { dc.pos } else { dc.neg }) + g!(v, i) - g!(vals, i)) as f32;
                        }
                    }
                    if let Some(s) = s {
                        for a in 0..a_n {
                            let sa = &mut s[a * np..(a + 1) * np];
                            let sig = &b.sigma[a * np..(a + 1) * np];
                            for i in 0..np {
                                *gm!(sa, i) = (g!(sa, i) as f64 * dc.avg + g!(r_self, i) * g!(sig, i)) as f32;
                            }
                        }
                    }
                }
                None => {
                    for a in 0..a_n {
                        let ra = &mut r[a * np..(a + 1) * np];
                        let v = &b.child[a][..np];
                        for i in 0..np {
                            let x = g!(ra, i) as f64 + g!(v, i) - g!(vals, i);
                            *gm!(ra, i) = if x > 0.0 { x as f32 } else { 0.0 };
                        }
                    }
                    if let Some(s) = s {
                        for a in 0..a_n {
                            let sa = &mut s[a * np..(a + 1) * np];
                            let sig = &b.sigma[a * np..(a + 1) * np];
                            for i in 0..np {
                                *gm!(sa, i) = (g!(sa, i) as f64 + t * g!(r_self, i) * g!(sig, i)) as f32;
                            }
                        }
                    }
                }
            }
            cx.put(d, b);
            return;
        }
        let nme = self.t.n[p];
        b.vals[..nme].fill(0.0);
        let r_opp = &r_opp[..np];
        for a in 0..a_n {
            let sig = &b.sigma[a * np..(a + 1) * np];
            let reach = &mut b.reach[..np];
            let mut any = false;
            for j in 0..np {
                let x = g!(r_opp, j) * g!(sig, j);
                *gm!(reach, j) = x;
                if x > 0.0 {
                    any = true;
                }
            }
            if !any {
                self.accumulate(cx, nd.children[a], p, r_self, t, d + 1);
                continue;
            }
            self.visit(cx, nd.children[a], p, &b.reach[..np], r_self, Mode::Cfr(t), d + 1);
            let v = &cx.bufs[d + 1].vals[..nme];
            let vals = &mut b.vals[..nme];
            for i in 0..nme {
                *gm!(vals, i) += g!(v, i);
            }
        }
        cx.put(d, b);
    }

    // Strategy-sum update only, for subtrees the opponent can't reach.
    fn accumulate(&self, cx: &mut Ctx, id: u32, p: usize, r_self: &[f64], t: f64, d: usize) {
        match &self.t.nodes[id as usize] {
            Node::Chance(ch) => {
                let np = self.t.n[p];
                let k_n = ch.reps.len();
                if self.threads > 1 && !cx.par && k_n > 1 {
                    let next = AtomicUsize::new(0);
                    let workers = self.threads.min(k_n);
                    std::thread::scope(|sc| {
                        for w in 0..workers {
                            let next = &next;
                            sc.spawn(move || {
                                let mut g = self.pool[w].lock().unwrap();
                                g.par = true;
                                loop {
                                    let k = next.fetch_add(1, Ordering::Relaxed);
                                    if k >= k_n {
                                        break;
                                    }
                                    let mut b = g.take(d);
                                    b.rs[..np].copy_from_slice(&r_self[..np]);
                                    for &i in &self.t.with_card[p][ch.reps[k] as usize] {
                                        b.rs[i as usize] = 0.0;
                                    }
                                    self.accumulate(&mut g, ch.children[k], p, &b.rs[..np], t, d + 1);
                                    g.put(d, b);
                                }
                                g.par = false;
                            });
                        }
                    });
                    return;
                }
                let mut b = cx.take(d);
                for k in 0..k_n {
                    b.rs[..np].copy_from_slice(&r_self[..np]);
                    for &i in &self.t.with_card[p][ch.reps[k] as usize] {
                        b.rs[i as usize] = 0.0;
                    }
                    self.accumulate(cx, ch.children[k], p, &b.rs[..np], t, d + 1);
                }
                cx.put(d, b);
            }
            Node::Act(nd) => {
                let a_n = nd.a;
                if nd.player != p {
                    for a in 0..a_n {
                        self.accumulate(cx, nd.children[a], p, r_self, t, d + 1);
                    }
                    return;
                }
                let np = self.t.n[p];
                if !r_self[..np].iter().any(|&x| x > 0.0) {
                    return;
                }
                let s = match self.sums(nd) {
                    None => return,
                    Some(s) => s,
                };
                let mut b = cx.take(d);
                self.current(nd, &mut b.sigma);
                for a in 0..a_n {
                    let off = a * np;
                    match &self.disc {
                        Some(dc) => {
                            for i in 0..np {
                                s[off + i] = (s[off + i] as f64 * dc.avg + r_self[i] * b.sigma[off + i]) as f32;
                            }
                        }
                        None => {
                            for i in 0..np {
                                s[off + i] = (s[off + i] as f64 + t * r_self[i] * b.sigma[off + i]) as f32;
                            }
                        }
                    }
                }
                for a in 0..a_n {
                    let off = a * np;
                    for i in 0..np {
                        b.reach[i] = r_self[i] * b.sigma[off + i];
                    }
                    self.accumulate(cx, nd.children[a], p, &b.reach[..np], t, d + 1);
                }
                cx.put(d, b);
            }
            _ => {}
        }
    }

    // Chance node: one representative card per suit orbit, values permuted
    // onto the rest of the orbit (js/solver.js#chance). With threads, the
    // cards are solved in parallel and summed in card order afterwards.
    fn chance(&self, cx: &mut Ctx, ch: &Chance, p: usize, r_opp: &[f64], r_self: Option<&[f64]>, mode: Mode, d: usize) {
        let t = self.t;
        let opp = 1 - p;
        let np = t.n[p];
        let no = t.n[opp];
        let k_n = ch.reps.len();
        // Opponent (and own) reach with the dealt card's hands removed, then the child.
        let solve_one = |g: &mut Ctx, b: &mut Buf, k: usize| {
            let card = ch.reps[k] as usize;
            b.ro[..no].copy_from_slice(&r_opp[..no]);
            for &j in &t.with_card[opp][card] {
                b.ro[j as usize] = 0.0;
            }
            if let Some(rs) = r_self {
                b.rs[..np].copy_from_slice(&rs[..np]);
                for &i in &t.with_card[p][card] {
                    b.rs[i as usize] = 0.0;
                }
            }
            self.visit(g, ch.children[k], p, &b.ro[..no], &b.rs[..np], mode, d + 1);
        };
        let add = |vals: &mut [f64], k: usize, v: &[f64]| {
            let vals = &mut vals[..np];
            for &(card, ginv) in &ch.orbits[k] {
                let map = &t.perm[p][ginv as usize].as_ref().unwrap()[..np];
                for i in 0..np {
                    *gm!(vals, i) += g!(v, g!(map, i) as usize);
                }
                // Hands holding the dealt card don't see this runout.
                for &i in &t.with_card[p][card as usize] {
                    *gm!(vals, i as usize) -= g!(v, g!(map, i as usize) as usize);
                }
            }
        };
        let mut b = cx.take(d);
        b.vals[..np].fill(0.0);
        if self.threads > 1 && !cx.par && k_n > 1 {
            let next = AtomicUsize::new(0);
            let workers = self.threads.min(k_n);
            let mut results: Vec<Vec<f64>> = vec![Vec::new(); k_n];
            std::thread::scope(|sc| {
                let handles: Vec<_> = (0..workers)
                    .map(|w| {
                        let next = &next;
                        let solve_one = &solve_one;
                        sc.spawn(move || {
                            let mut guard = self.pool[w].lock().unwrap();
                            let g: &mut Ctx = &mut guard;
                            g.par = true;
                            let mut wb = g.take(d);
                            let mut done = Vec::new();
                            loop {
                                let k = next.fetch_add(1, Ordering::Relaxed);
                                if k >= k_n {
                                    break;
                                }
                                solve_one(g, &mut wb, k);
                                done.push((k, g.bufs[d + 1].vals[..np].to_vec()));
                            }
                            g.put(d, wb);
                            g.par = false;
                            done
                        })
                    })
                    .collect();
                for h in handles {
                    for (k, v) in h.join().unwrap() {
                        results[k] = v;
                    }
                }
            });
            for k in 0..k_n {
                add(&mut b.vals, k, &results[k]);
            }
        } else {
            for k in 0..k_n {
                solve_one(cx, &mut b, k);
                add(&mut b.vals, k, &cx.bufs[d + 1].vals);
            }
        }
        let dn = ch.denom;
        for x in b.vals[..np].iter_mut() {
            *x /= dn;
        }
        cx.put(d, b);
    }

    // Best-response values (js/solver.js#evaluate, mode 'br'; Mode::Avg is its 'avg').
    fn br_act(&self, cx: &mut Ctx, nd: &Act, p: usize, r_opp: &[f64], r_self: &[f64], mode: Mode, d: usize) {
        let mut b = cx.take(d);
        let a_n = nd.a;
        let np = self.t.n[nd.player];
        if nd.player == p {
            for a in 0..a_n {
                self.visit(cx, nd.children[a], p, r_opp, r_self, mode, d + 1);
                b.child[a][..np].copy_from_slice(&cx.bufs[d + 1].vals[..np]);
            }
            if let Mode::Avg = mode {
                self.strategy(nd, &mut b.sigma);
                b.vals[..np].fill(0.0);
                for a in 0..a_n {
                    for i in 0..np {
                        b.vals[i] += b.sigma[a * np + i] * b.child[a][i];
                    }
                }
                cx.put(d, b);
                return;
            }
            b.vals[..np].fill(f64::NEG_INFINITY);
            for a in 0..a_n {
                if nd.locked[a] {
                    continue;
                }
                for i in 0..np {
                    if b.child[a][i] > b.vals[i] {
                        b.vals[i] = b.child[a][i];
                    }
                }
            }
            if let Some(f) = &nd.fixed {
                for i in 0..np {
                    if f.mask[i] == 0 {
                        continue;
                    }
                    let mut x = 0.0;
                    for a in 0..a_n {
                        x += f.probs[a * np + i] * b.child[a][i];
                    }
                    b.vals[i] = x;
                }
            }
            cx.put(d, b);
            return;
        }
        self.strategy(nd, &mut b.sigma);
        let nme = self.t.n[p];
        b.vals[..nme].fill(0.0);
        for a in 0..a_n {
            let off = a * np;
            let mut any = false;
            for j in 0..np {
                let x = r_opp[j] * b.sigma[off + j];
                b.reach[j] = x;
                if x > 0.0 {
                    any = true;
                }
            }
            if !any {
                continue;
            }
            self.visit(cx, nd.children[a], p, &b.reach[..np], r_self, mode, d + 1);
            let v = &cx.bufs[d + 1].vals;
            for i in 0..nme {
                b.vals[i] += v[i];
            }
        }
        cx.put(d, b);
    }

    fn root_value(&self, cx: &mut Ctx, p: usize) -> f64 {
        let t = self.t;
        let w = &t.weights[p];
        let opp = &t.weights[1 - p];
        // r_self is unused in best-response mode; pass p's weights for shape.
        self.visit(cx, 0, p, opp, w, Mode::Br, 0);
        let v = cx.bufs[0].vals[..t.n[p]].to_vec();
        let mut z = vec![0.0; t.n[p]];
        self.blocked_sums(&mut cx.cs, p, opp, &mut z);
        let (mut num, mut den) = (0.0, 0.0);
        for i in 0..w.len() {
            num += w[i] * v[i];
            den += w[i] * z[i];
        }
        num / den
    }

    // Every hand's value under the average strategies, times the opponent's
    // compatible weight (js/solver.js#evaluate from the root, mode 'avg').
    fn hand_values(&self, cx: &mut Ctx, p: usize) -> Vec<f64> {
        let t = self.t;
        self.visit(cx, 0, p, &t.weights[1 - p], &t.weights[p], Mode::Avg, 0);
        cx.bufs[0].vals[..t.n[p]].to_vec()
    }

    fn exploitability(&self, cx: &mut Ctx) -> f64 {
        let mut s = 0.0;
        for p in 0..2 {
            s += self.root_value(cx, p);
        }
        ((s - self.t.pot) / 2.0 / self.t.pot).max(0.0)
    }
}

// ---- output -------------------------------------------------------------------------

fn put_f32s(out: &mut impl Write, xs: &[f32]) {
    for x in xs {
        out.write_all(&x.to_le_bytes()).expect("write output");
    }
}

fn clock() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) % 86400;
    format!("{:02}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60)
}

fn peak_rss_mb() -> f64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| s.lines().find(|l| l.starts_with("VmHWM:")).and_then(|l| l.split_whitespace().nth(1)?.parse::<f64>().ok()))
        .map(|kb| kb / 1024.0)
        .unwrap_or(0.0)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("usage: nlhe-solver <in.bin> <out.bin> [--threads N] [--label text] [--values]");
        std::process::exit(2);
    }
    let opt = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let threads = opt("--threads").and_then(|x| x.parse::<usize>().ok()).filter(|&x| x > 0).unwrap_or_else(|| std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1));
    let label = opt("--label");
    let input = std::fs::read(&args[1]).expect("read input");
    let (tree, mut plan) = parse(&input);
    drop(input);
    let mut reg = plan.regret.take().unwrap_or_else(|| vec![0.0f32; tree.regret_len]);
    let mut sum = plan.sum.take().unwrap_or_else(|| vec![0.0f32; tree.sum_len]);
    let maxn = tree.n[0].max(tree.n[1]);
    let mut solver = Solver {
        t: &tree,
        reg: Ptr(reg.as_mut_ptr()),
        sum: Ptr(sum.as_mut_ptr()),
        disc: None,
        matched: false,
        threads,
        pool: (0..threads).map(|_| Mutex::new(Ctx::new(maxn, tree.max_a))).collect(),
    };
    let mut cx = Ctx::new(maxn, tree.max_a);
    let t0 = Instant::now();
    let mut iter = plan.start_iter;
    let mut expl = f64::INFINITY;
    let mut history: Vec<(u32, f64, f64)> = Vec::new();
    let run = |solver: &mut Solver<'_>, cx: &mut Ctx, iter: &mut usize, n: usize| {
        for _ in 0..n {
            *iter += 1;
            let t = *iter;
            solver.disc = if plan.dcfr { Some(Disc { pos: plan.pos[t], neg: plan.neg, avg: plan.avg[t] }) } else { None };
            for p in 0..2 {
                let (w_opp, w_self) = (&tree.weights[1 - p], &tree.weights[p]);
                solver.visit(cx, 0, p, w_opp, w_self, Mode::Cfr(t as f64), 0);
            }
        }
    };
    if plan.check_every == 0 {
        let n = plan.max_iter.saturating_sub(iter);
        run(&mut solver, &mut cx, &mut iter, n);
    } else {
        while iter < plan.max_iter {
            let n = plan.check_every.min(plan.max_iter - iter);
            run(&mut solver, &mut cx, &mut iter, n);
            expl = solver.exploitability(&mut cx);
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            history.push((iter as u32, expl, ms));
            if let Some(l) = &label {
                eprintln!("[{}] {}: {} it, {:.2}% pot, {}s (native x{})", clock(), l, iter, expl * 100.0, (ms / 1000.0).round(), threads);
            }
            if expl <= plan.target {
                break;
            }
        }
    }
    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    if args.iter().any(|a| a == "--values") {
        // Instead of the strategies: iterations, exploitability, ms, peak MB, then per
        // player each hand's value and each hand's matched chips (f64).
        let mut out: Vec<u8> = Vec::new();
        for x in [iter as f64, expl, ms, peak_rss_mb()] {
            out.extend_from_slice(&x.to_le_bytes());
        }
        for matched in [false, true] {
            solver.matched = matched;
            for p in 0..2 {
                for x in solver.hand_values(&mut cx, p) {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
        }
        std::fs::write(&args[2], out).expect("write output");
        return;
    }
    drop(solver);
    // Output: header, history, then the arrays JavaScript needs. Straight to the file: on
    // the biggest trees a copy in memory would be gigabytes.
    let mut out = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&args[2]).expect("create output"));
    out.write_all(MAGIC).expect("write output");
    out.write_all(&VERSION.to_le_bytes()).expect("write output");
    out.write_all(&(iter as u32).to_le_bytes()).expect("write output");
    out.write_all(&expl.to_le_bytes()).expect("write output");
    out.write_all(&ms.to_le_bytes()).expect("write output");
    out.write_all(&peak_rss_mb().to_le_bytes()).expect("write output");
    out.write_all(&(threads as u32).to_le_bytes()).expect("write output");
    out.write_all(&(history.len() as u32).to_le_bytes()).expect("write output");
    for (it, e, m) in &history {
        out.write_all(&it.to_le_bytes()).expect("write output");
        out.write_all(&e.to_le_bytes()).expect("write output");
        out.write_all(&m.to_le_bytes()).expect("write output");
    }
    out.write_all(&(plan.keep_regrets as u32).to_le_bytes()).expect("write output");
    out.write_all(&(sum.len() as u32).to_le_bytes()).expect("write output");
    put_f32s(&mut out, &sum);
    drop(sum);
    if plan.keep_regrets {
        out.write_all(&(reg.len() as u32).to_le_bytes()).expect("write output");
        put_f32s(&mut out, &reg);
    } else {
        // Regrets only where no average is kept (play there uses the current strategy).
        let mut len = 0u32;
        for node in &tree.nodes {
            if let Node::Act(nd) = node {
                if nd.soff.is_none() {
                    len += (nd.a * tree.n[nd.player]) as u32;
                }
            }
        }
        out.write_all(&len.to_le_bytes()).expect("write output");
        for node in &tree.nodes {
            if let Node::Act(nd) = node {
                if nd.soff.is_none() {
                    put_f32s(&mut out, &reg[nd.roff..nd.roff + nd.a * tree.n[nd.player]]);
                }
            }
        }
    }
    out.flush().expect("write output");
}
