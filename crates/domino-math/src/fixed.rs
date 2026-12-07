//! Q60 log-domain fixed-point primitives (F = 60). Every intermediate is checked and fails closed; no floats.
//! Error bounds in ulps (2^-60): exp_neg 4, ln1p 6, lse 10, ln_width 7, ratio 1.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathErr {
    Overflow,
    Domain,
    BadParam,
    Slippage,
}
pub type R<T> = Result<T, MathErr>;

pub const F: u32 = 60;
pub const ONE: u128 = 1u128 << F;
/// round(ln2 * 2^60)
pub const LN2: u128 = 799_144_290_325_165_979;
/// round(ln2 * 2^76)
pub const LN2_HI: u128 = 52_372_720_210_750_077_582_494;
pub const GUARD: u32 = 16;
pub const EXP_TERMS: u32 = 19;
pub const LN_TERMS: u32 = 21;
/// x >= (F+1) ln2 => e^-x < 2^-(F+1) => 0
pub const EXP_CUT: u128 = 61 * LN2;

pub const EPS_EXP: i128 = 4;
pub const EPS_LN1P: i128 = 6;
pub const EPS_LSE: i128 = EPS_EXP + EPS_LN1P;
pub const EPS_DIV: i128 = 1;
pub const EPS_LNW: i128 = 7;
pub const EPS_LEAF: i128 = EPS_LNW + EPS_DIV;
pub const EPS_LEVEL: i128 = EPS_LSE + EPS_DIV;
/// declared bound (ulps) after h nested lse levels
pub fn err_bound_ulp(h: u8) -> i128 {
    EPS_LEAF + EPS_LEVEL * (h.max(1) as i128 - 1)
}

/// floor(a*b / 2^60) for a,b >= 0 with a*b < 2^128 (fails closed otherwise). Reference implementation (u128).
#[inline(always)]
pub fn mul_q_ref(a: u128, b: u128) -> R<u128> {
    Ok(a.checked_mul(b).ok_or(MathErr::Overflow)? >> F)
}

/// Same value as `mul_q_ref` for a, b < 2^61, computed with 32-bit limbs and native u64 multiplies (SBF has no
/// 128-bit multiply: the u128 path costs ~10x more CU). Bit-identical (tested against `mul_q_ref`).
#[inline(always)]
pub fn mul_q(a: u128, b: u128) -> R<u128> {
    if (a | b) >> 61 != 0 {
        return Err(MathErr::Overflow); // unreachable inside the declared domain; fail closed
    }
    let (a, b) = (a as u64, b as u64);
    let (al, ah) = (a & 0xffff_ffff, a >> 32);
    let (bl, bh) = (b & 0xffff_ffff, b >> 32);
    let p0 = al * bl;
    let mid = ah * bl + al * bh; // < 2^62
    let p3 = ah * bh; // < 2^58
    let (lo, c) = p0.overflowing_add((mid & 0xffff_ffff) << 32);
    let hi = p3 + (mid >> 32) + c as u64; // product = hi * 2^64 + lo, < 2^122
    Ok(((hi << 4) | (lo >> 60)) as u128)
}

/// e^{-x}, x >= 0 in Q60 -> [0, ONE]. Division by the small Horner index is done in u64 (the quotient operand
/// is < 2^60, so this avoids the 128-bit software divide).
pub fn exp_neg(x: i128) -> R<i128> {
    if x < 0 {
        return Err(MathErr::Domain);
    }
    let x = x as u128;
    if x >= EXP_CUT {
        return Ok(0);
    }
    let k = x / (LN2 as u128); // u128/u128 but quotient <= 61; value of x < 2^66
    let r = x - k * LN2;
    let mut t: u128 = ONE;
    let mut j = EXP_TERMS as u64;
    while j >= 1 {
        let m = mul_q(r, t)? as u64; // < 2^60
        t = ONE - (m / j) as u128;
        j -= 1;
    }
    Ok((t >> (k as u32)) as i128)
}

/// ln(1+t), t in [0, ONE] (Q60).
pub fn ln1p(t: i128) -> R<i128> {
    if t < 0 || t > ONE as i128 {
        return Err(MathErr::Domain);
    }
    let t = t as u128;
    let num = t.checked_mul(ONE).ok_or(MathErr::Overflow)?;
    let z = num / (2 * ONE + t);
    let w = mul_q(z, z)?;
    let mut a: u128 = (ONE as u64 / (2 * LN_TERMS as u64 + 1)) as u128;
    let mut n = LN_TERMS as i64 - 1;
    while n >= 0 {
        let m = mul_q(w, a)?;
        a = (ONE as u64 / (2 * n as u64 + 1)) as u128 + m;
        n -= 1;
    }
    Ok(mul_q(2 * z, a)? as i128)
}

/// ln(e^x + e^y), Q60 signed.
pub fn lse(x: i128, y: i128) -> R<i128> {
    let (x, y) = if x < y { (y, x) } else { (x, y) };
    let t = exp_neg(x.checked_sub(y).ok_or(MathErr::Overflow)?)?;
    x.checked_add(ln1p(t)?).ok_or(MathErr::Overflow)
}

/// ln(w) for integer 1 <= w < 2^31.
pub fn ln_width(w: u32) -> R<i128> {
    if w < 1 || w >= (1 << 31) {
        return Err(MathErr::Domain);
    }
    let k = 31 - w.leading_zeros();
    let t = (((w as u128) - (1u128 << k)) << F) >> k;
    let kln2 = (k as u128 * LN2_HI + (1u128 << (GUARD - 1))) >> GUARD;
    Ok(kln2 as i128 + ln1p(t as i128)?)
}

/// floor(s * 2^60 / b), b > 0.
pub fn ratio(s: i128, b: i128) -> R<i128> {
    let n = s.checked_mul(ONE as i128).ok_or(MathErr::Overflow)?;
    Ok(n.div_euclid(b))
}

pub fn ceil_div(a: i128, b: i128) -> i128 {
    -((-a).div_euclid(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn atanh_inv_scaled(inv: u128, prec: u32) -> u128 {
        let scale = 1u128 << prec;
        let mut pow = scale / inv;
        let mut sum = 0u128;
        let inv2 = inv * inv;
        let mut n = 0u128;
        while pow > 0 {
            sum += pow / (2 * n + 1);
            pow /= inv2;
            n += 1;
        }
        sum
    }

    #[test]
    fn constants_match_derivation() {
        // P = F + GUARD + 48 = 124 bits
        let p = F + GUARD + 48;
        let ln2p = 2 * atanh_inv_scaled(3, p);
        let sh = p - (F + GUARD);
        let hi = (ln2p + (1u128 << (sh - 1))) >> sh;
        let ln2 = (hi + (1u128 << (GUARD - 1))) >> GUARD;
        assert_eq!(hi, LN2_HI);
        assert_eq!(ln2, LN2);
        assert_eq!(EXP_CUT, 61 * LN2);
    }

    #[test]
    fn term_counts_match_derivation() {
        // 0.7^m / m! < 2^-(F+8)
        let mut m = 1u32;
        let mut lg = (0.7f64).log2();
        while lg >= -((F + 8) as f64) {
            m += 1;
            lg += (0.7f64).log2() - (m as f64).log2();
        }
        assert_eq!(m - 1, EXP_TERMS);
        let mut n = 1u32;
        while (0.75f64).log2() - ((n + 1) as f64) * (9f64).log2() >= -((F + 8) as f64) {
            n += 1;
        }
        assert_eq!(n, LN_TERMS);
    }

    #[test]
    fn limb_mul_is_bit_identical() {
        let mut x: u64 = 0x1234_5678_9abc_def1;
        let mut next = || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for i in 0..200_000u32 {
            let m = (1u64 << 61) - 1;
            let (mut a, mut b) = ((next() & m) as u128, (next() & m) as u128);
            if i % 7 == 0 {
                a = (1u128 << 61) - 1 - (i as u128 % 5);
            }
            if i % 11 == 0 {
                b = (1u128 << 60) + (i as u128 % 3);
            }
            assert_eq!(mul_q(a, b).unwrap(), mul_q_ref(a, b).unwrap(), "{a} {b}");
        }
        assert!(mul_q(1u128 << 61, 1).is_err());
    }

    #[test]
    fn primitives_sanity() {
        let one = ONE as i128;
        assert_eq!(exp_neg(0).unwrap(), one);
        // e^-ln2 = 1/2 within the declared 4 ulp
        assert!((exp_neg(LN2 as i128).unwrap() - one / 2).abs() <= EPS_EXP);
        // ln(1+1) = ln2
        assert!((ln1p(one).unwrap() - LN2 as i128).abs() <= EPS_LN1P);
        // ln(8) = 3 ln2
        assert!((ln_width(8).unwrap() - 3 * LN2 as i128).abs() <= EPS_LNW);
        // lse(0,0) = ln 2
        assert!((lse(0, 0).unwrap() - LN2 as i128).abs() <= EPS_LSE);
        assert_eq!(exp_neg(EXP_CUT as i128).unwrap(), 0);
        assert!(exp_neg(-1).is_err());
        assert!(ln1p(one + 1).is_err());
        assert_eq!(ratio(-1, 3).unwrap(), -ceil_div(ONE as i128, 3));
    }
}
