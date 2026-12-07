//! Fixed-point math for Domino markets: Q60 primitives (`fixed`) and a log-domain LMSR over
//! every path of a chain of up to 6 yes/no events (`lmsr`). Integer only, so the program and the
//! off-chain client compute bit-identical prices.
pub mod fixed;
pub mod lmsr;

pub use fixed::{MathErr, ONE, R};
