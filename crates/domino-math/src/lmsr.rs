//! Log-domain LMSR over the 2^n paths ("states") of a chain of n <= 6 linked events.
//!
//! State `j` has bit `i` set when event `i` happened. Each state carries a log-weight
//! `L_j = ln(p0_j) + q_j / b` (Q60), where `p0_j` is the opening probability and `q_j` the net shares
//! sold on that state. The cost function is `C = b * ln(sum_j e^{L_j})` taken over the *live* states:
//! when an event settles, the states that contradict it leave the live set and every remaining
//! price renormalises at once (the domino effect).
//!
//! Rounding always favours the market maker: buys move `L` by `ceil(d / b)` and pay `ceil(cost)`,
//! sells move `L` by `floor(d / b)` and receive `floor(proceeds)`.
use crate::fixed::{ceil_div, exp_neg, ln1p, ratio, MathErr, LN2, ONE, R};

pub const MAX_NODES: u8 = 6;
pub const MAX_STATES: usize = 64;
/// Opening probabilities are given in parts per billion.
pub const PPB: u64 = 1_000_000_000;
/// Smallest opening probability of a state (1e-6). Bounds the maker's worst-case loss at b * ln(1e6).
pub const MIN_PPB: u32 = 1_000;
/// Largest move of one trade, |d / b| <= 20, which keeps every exponent inside the Q60 domain.
pub const MAX_STEP: i128 = 20 * ONE as i128;

/// ln(x) for x > 0 in Q60.
pub fn ln_q(x: u128) -> R<i128> {
    if x == 0 {
        return Err(MathErr::Domain);
    }
    let bits = 128 - x.leading_zeros() as i32; // x in [2^(bits-1), 2^bits)
    let k = bits - 1 - crate::fixed::F as i32; // x = m * 2^k with m in [ONE, 2 ONE)
    let m = if k >= 0 { x >> k } else { x << (-k) };
    let t = m - ONE;
    let kln2 = (k as i128).checked_mul(LN2 as i128).ok_or(MathErr::Overflow)?;
    kln2.checked_add(ln1p(t as i128)?).ok_or(MathErr::Overflow)
}

/// ln(p / 1e9) for an opening probability in parts per billion.
pub fn ln_ppb(p: u32) -> R<i128> {
    if p == 0 || p as u64 > PPB {
        return Err(MathErr::Domain);
    }
    ln_q((p as u128) * ONE / PPB as u128)
}

#[inline]
fn is_live(live: u64, j: usize) -> bool {
    live >> j & 1 == 1
}

/// ln(sum over live j of e^{l_j}), Q60.
pub fn log_sum_exp(l: &[i128], live: u64) -> R<i128> {
    let mut m: Option<i128> = None;
    for (j, &x) in l.iter().enumerate() {
        if is_live(live, j) {
            m = Some(m.map_or(x, |m| m.max(x)));
        }
    }
    let m = m.ok_or(MathErr::Domain)?;
    let mut s: u128 = 0;
    for (j, &x) in l.iter().enumerate() {
        if is_live(live, j) {
            s += exp_neg(m - x)? as u128; // each term <= ONE, at most 64 terms
        }
    }
    m.checked_add(ln_q(s)?).ok_or(MathErr::Overflow)
}

/// Initial log-weights from opening probabilities (ppb, one per state, summing to 1e9).
pub fn init_weights(n_nodes: u8, probs_ppb: &[u32]) -> R<Vec<i128>> {
    if n_nodes == 0 || n_nodes > MAX_NODES || probs_ppb.len() != 1usize << n_nodes {
        return Err(MathErr::BadParam);
    }
    let sum: u64 = probs_ppb.iter().map(|&p| p as u64).sum();
    if sum != PPB || probs_ppb.iter().any(|&p| p < MIN_PPB) {
        return Err(MathErr::BadParam);
    }
    probs_ppb.iter().map(|&p| ln_ppb(p)).collect()
}

/// Collateral the creator must lock: ceil(b * ln(1 / p_min)), the maker's worst-case loss.
pub fn required_subsidy(b: u64, probs_ppb: &[u32]) -> R<u64> {
    let pmin = *probs_ppb.iter().min().ok_or(MathErr::BadParam)?;
    let neg_ln = -ln_ppb(pmin)?; // >= 0
    let c = ceil_div((b as i128).checked_mul(neg_ln).ok_or(MathErr::Overflow)?, ONE as i128);
    u64::try_from(c + 1).map_err(|_| MathErr::Overflow)
}

/// Q60 step for `d` shares at liquidity `b`. Buys round up, sells round down.
pub fn step(d: u64, b: u64, buy: bool) -> R<i128> {
    if b == 0 {
        return Err(MathErr::BadParam);
    }
    let x = if buy { ceil_div((d as i128) * ONE as i128, b as i128) } else { ratio(d as i128, b as i128)? };
    if x > MAX_STEP {
        return Err(MathErr::BadParam);
    }
    Ok(x)
}

/// Apply +/- `x` to every live state in `mask`. Returns the new log-sum-exp.
pub fn apply(l: &mut [i128], live: u64, mask: u64, x: i128) -> R<i128> {
    for (j, w) in l.iter_mut().enumerate() {
        if is_live(live & mask, j) {
            *w = w.checked_add(x).ok_or(MathErr::Overflow)?;
        }
    }
    log_sum_exp(l, live)
}

/// Collateral paid to buy `d` shares of the event `mask`: ceil(b * (LSE_after - LSE_before)).
/// Mutates `l` to the post-trade weights.
pub fn buy(l: &mut [i128], live: u64, mask: u64, d: u64, b: u64) -> R<u64> {
    if mask & live == 0 || d == 0 {
        return Err(MathErr::BadParam);
    }
    let before = log_sum_exp(l, live)?;
    let after = apply(l, live, mask, step(d, b, true)?)?;
    let c = ceil_div((b as i128).checked_mul(after - before).ok_or(MathErr::Overflow)?, ONE as i128);
    u64::try_from(c.max(1)).map_err(|_| MathErr::Overflow)
}

/// Collateral returned for selling `d` shares of `mask`: floor(b * (LSE_before - LSE_after)).
pub fn sell(l: &mut [i128], live: u64, mask: u64, d: u64, b: u64) -> R<u64> {
    if mask & live == 0 || d == 0 {
        return Err(MathErr::BadParam);
    }
    let before = log_sum_exp(l, live)?;
    let after = apply(l, live, mask, -step(d, b, false)?)?;
    let p = ((b as i128).checked_mul(before - after).ok_or(MathErr::Overflow)?).div_euclid(ONE as i128);
    u64::try_from(p.max(0)).map_err(|_| MathErr::Overflow)
}

/// Price of the event `mask` (probability that the final path lies in it), in ppb.
pub fn price_ppb(l: &[i128], live: u64, mask: u64) -> R<u64> {
    let lse = log_sum_exp(l, live)?;
    let mut s: u128 = 0;
    for (j, &x) in l.iter().enumerate() {
        if is_live(live & mask, j) {
            s += exp_neg(lse - x)? as u128;
        }
    }
    Ok(((s * PPB as u128) >> crate::fixed::F) as u64)
}

/// Live-state mask after event `node` settled with `happened`.
pub fn settle_node(live: u64, n_states: usize, node: u8, happened: bool) -> u64 {
    let mut out = 0u64;
    for j in 0..n_states {
        if is_live(live, j) && ((j >> node) & 1 == 1) == happened {
            out |= 1 << j;
        }
    }
    out
}

/// Mask of all states where event `node` happened (or did not).
pub fn node_mask(n_states: usize, node: u8, happened: bool) -> u64 {
    settle_node(full_mask(n_states), n_states, node, happened)
}

pub fn full_mask(n_states: usize) -> u64 {
    if n_states >= 64 {
        u64::MAX
    } else {
        (1u64 << n_states) - 1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(x: i128) -> f64 {
        x as f64 / ONE as f64
    }

    fn float_cost(p0: &[f64], q: &[f64], b: f64, live: u64) -> f64 {
        let s: f64 = p0.iter().zip(q).enumerate().filter(|(j, _)| live >> j & 1 == 1).map(|(_, (p, q))| p * (q / b).exp()).sum();
        b * s.ln()
    }

    #[test]
    fn ln_q_matches_float() {
        for &x in &[1e-6, 0.001, 0.25, 0.5, 1.0, 1.5, 7.0, 64.0, 1000.0] {
            let q = (x * ONE as f64) as u128;
            assert!((f(ln_q(q).unwrap()) - x.ln()).abs() < 1e-12, "{x}");
        }
        assert!((f(ln_ppb(500_000_000).unwrap()) + 2f64.ln()).abs() < 1e-12);
    }

    #[test]
    fn opening_prices_round_trip() {
        let probs = [400_000_000u32, 100_000_000, 300_000_000, 200_000_000];
        let l = init_weights(2, &probs).unwrap();
        let live = full_mask(4);
        for (j, &p) in probs.iter().enumerate() {
            let got = price_ppb(&l, live, 1 << j).unwrap() as i64;
            assert!((got - p as i64).abs() <= 2, "{j}: {got}");
        }
        // event 0 happened = states 1 and 3
        assert!((price_ppb(&l, live, node_mask(4, 0, true)).unwrap() as i64 - 300_000_000).abs() <= 2);
    }

    #[test]
    fn buy_cost_matches_float_lmsr_and_favours_maker() {
        let probs = [250_000_000u32; 4];
        let b = 100_000_000u64; // 100 USDC of liquidity (6 decimals)
        let mut l = init_weights(2, &probs).unwrap();
        let live = full_mask(4);
        let mask = node_mask(4, 1, true);
        let d = 5_000_000u64; // 5 shares
        let paid = buy(&mut l, live, mask, d, b).unwrap();
        let p0 = [0.25; 4];
        let mut q = [0.0; 4];
        let exact0 = float_cost(&p0, &q, b as f64, live);
        for j in 0..4 {
            if mask >> j & 1 == 1 {
                q[j] = d as f64;
            }
        }
        let exact = float_cost(&p0, &q, b as f64, live) - exact0;
        assert!(paid as f64 >= exact && paid as f64 - exact < 2.0, "{paid} vs {exact}");
        // selling it straight back returns at most what was paid
        let back = sell(&mut l, live, mask, d, b).unwrap();
        assert!(back <= paid && paid - back <= 2);
    }

    #[test]
    fn settling_an_event_reprices_the_rest() {
        // P(A)=0.5, P(B|A)=0.8, P(B|not A)=0.2. state bits: bit0 = A, bit1 = B
        let probs = [400_000_000u32, 100_000_000, 100_000_000, 400_000_000];
        let l = init_weights(2, &probs).unwrap();
        let all = full_mask(4);
        let b_yes = node_mask(4, 1, true);
        assert!((price_ppb(&l, all, b_yes).unwrap() as i64 - 500_000_000).abs() <= 2);
        let live = settle_node(all, 4, 0, true);
        assert_eq!(live, 0b1010);
        assert!((price_ppb(&l, live, b_yes).unwrap() as i64 - 800_000_000).abs() <= 2);
    }

    #[test]
    fn subsidy_covers_worst_case() {
        let probs = [1_000u32, 999_999_000];
        let s = required_subsidy(10_000_000, &probs).unwrap();
        let exact = 10_000_000f64 * (1e9f64 / 1_000f64).ln();
        assert!(s as f64 >= exact && (s as f64) - exact < 3.0);
        assert!(init_weights(1, &[999, 999_999_001]).is_err());
        assert!(init_weights(1, &[500_000_000, 400_000_000]).is_err());
    }

    #[test]
    fn six_events_sixty_four_states() {
        let probs = vec![15_625_000u32; 64];
        let mut l = init_weights(6, &probs).unwrap();
        let live = full_mask(64);
        let mask = node_mask(64, 5, true);
        let c = buy(&mut l, live, mask, 1_000_000, 50_000_000).unwrap();
        assert!(c > 500_000 && c < 520_000, "{c}");
        assert!(price_ppb(&l, live, mask).unwrap() > 500_000_000);
    }
}
