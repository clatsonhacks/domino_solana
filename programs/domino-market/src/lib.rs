//! domino_market: one LMSR market maker over every path of a Domino chain (2 to 6 linked yes/no events).
//!
//! * Outcome space: state `j` (0..2^n) has bit `i` set when event `i` happened. An *event mask* is a
//!   u64 bitmap of states; buying `d` shares of a mask pays 1 collateral unit per share if the final
//!   path lies in it. "SOL down", "SOL down AND BTC down", "BTC down only if SOL fell first" are all masks.
//! * Pricing: `domino_math::lmsr` (Q60, integer only). Rounding always favours the maker.
//! * Domino effect: settling event `i` removes every contradicting state from the live set and the
//!   remaining prices renormalise in the same instruction.
//! * Settlement:
//!   - `pyth_move` events settle PERMISSIONLESSLY from Pyth `PriceUpdateV2` accounts (owned by the Pyth
//!     receiver, fully verified): anyone records the window-start print, then anyone settles with the
//!     window-end print. No key can choose the outcome.
//!   - `attested` events (news, rates, anything Pyth does not carry) are settled by the config's
//!     resolver key, which is the multi-source news oracle; each settlement carries the sha256 of the
//!     oracle's replayable settlement record.
//!   - Trading pauses while any event's window has ended but the event is not yet settled, so nobody
//!     trades on a known result.
//! * Solvency: the creator locks `ceil(b * ln(1 / p_min))`, the maker's worst-case loss, when the market opens.
//! * Agent accounts: an `AgentPolicy` lets an AI agent key trade from an escrow the owner funds, inside
//!   per-trade and per-day caps, an optional market allow-list and a kill switch. The PROGRAM enforces
//!   the limits, so a compromised agent key can lose at most the caps.
#![allow(unexpected_cfgs)]
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use domino_math::lmsr;

declare_id!("49XEAF6YUSYQaWdLt96SyJwvbHnNMydCda9JnocYZSWC");

pub const CONFIG_SEED: &[u8] = b"dm:config";
pub const MARKET_SEED: &[u8] = b"dm:market";
pub const VAULT_SEED: &[u8] = b"dm:vault";
pub const POSITION_SEED: &[u8] = b"dm:pos";
pub const POLICY_SEED: &[u8] = b"dm:agent";
pub const ESCROW_SEED: &[u8] = b"dm:escrow";
pub const BOOK_SEED: &[u8] = b"dm:book";
pub const BACKER_SEED: &[u8] = b"dm:backer";

/// Earnings book: how a settled market's fees are split. Owners are the chain's creator and the
/// owners of the events it reuses; backers (and the house, for its opening deposit) share the
/// maker's result pro rata to their stake, plus the liquidity share of the fees.
pub const MAX_OWNERS: usize = 6;
pub const OWNERS_FEE_BPS: u64 = 4_000;
pub const LP_FEE_BPS: u64 = 4_000;
pub const PROTOCOL_FEE_BPS: u64 = 2_000;

pub const MAX_NODES: usize = lmsr::MAX_NODES as usize;
pub const MAX_STATES: usize = lmsr::MAX_STATES;
pub const MAX_FEE_BPS: u16 = 500;
pub const MAX_ALLOWED_MARKETS: usize = 8;
/// After the last window ends, anyone may cancel a market that still is not settled once this much time has passed.
pub const LIVENESS_TIMEOUT_S: i64 = 7 * 24 * 3600;
pub const SECONDS_PER_DAY: i64 = 86_400;

/// Pyth Solana receiver program (owner of every posted `PriceUpdateV2`).
pub const PYTH_RECEIVER_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// sha256("account:PriceUpdateV2")[..8]
pub const PRICE_UPDATE_V2_DISC: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
pub const PRICE_UPDATE_V2_LEN: usize = 134;
/// Full verification serialises the level as one byte, so the struct ends one byte early.
pub const PRICE_UPDATE_V2_MIN_FULL_LEN: usize = 133;

pub mod status {
    pub const OPEN: u8 = 1;
    pub const SETTLED: u8 = 2;
    pub const CANCELLED: u8 = 3;
}

pub mod node_kind {
    /// Settled by the resolver key (news oracle) with the hash of its settlement record.
    pub const ATTESTED: u8 = 0;
    /// Settled by anyone from two Pyth prints: window start and window end.
    pub const PYTH_MOVE: u8 = 1;
}

#[error_code]
pub enum DominoError {
    #[msg("bad parameters")]
    BadParams,
    #[msg("market is not open")]
    NotOpen,
    #[msg("market is not settled")]
    NotSettled,
    #[msg("market is not cancelled")]
    NotCancelled,
    #[msg("trading is paused: an event window has ended and the event is not settled yet")]
    AwaitingResolution,
    #[msg("event mask selects no live path")]
    DeadMask,
    #[msg("price moved past your limit")]
    Slippage,
    #[msg("not enough shares in every path of this mask")]
    NotEnoughShares,
    #[msg("math out of range")]
    Math,
    #[msg("not the resolver")]
    NotResolver,
    #[msg("event already settled")]
    AlreadyResolved,
    #[msg("wrong settlement kind for this event")]
    WrongKind,
    #[msg("price update is not a fully verified Pyth PriceUpdateV2")]
    BadPriceUpdate,
    #[msg("price update is for another feed")]
    WrongFeed,
    #[msg("price print is outside the allowed window")]
    OffWindow,
    #[msg("price confidence interval too wide")]
    WideConfidence,
    #[msg("start price not recorded yet")]
    NoStartPrice,
    #[msg("start price already recorded")]
    StartAlreadyRecorded,
    #[msg("nothing to claim")]
    NothingToClaim,
    #[msg("not allowed")]
    Unauthorized,
    #[msg("agent is switched off by its owner")]
    AgentKilled,
    #[msg("trade exceeds the agent's per-trade cap")]
    OverTradeCap,
    #[msg("trade exceeds the agent's daily cap")]
    OverDailyCap,
    #[msg("market is not on the agent's allow-list")]
    MarketNotAllowed,
    #[msg("wrong collateral mint")]
    WrongMint,
    #[msg("too early")]
    TooEarly,
    #[msg("this market pays out through its earnings book")]
    HasBook,
    #[msg("backing is closed once the first event's window starts")]
    BackingClosed,
}

// ---------------------------------------------------------------- state

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    /// Settles `attested` events (the news oracle key).
    pub resolver: Pubkey,
    pub fee_recipient: Pubkey,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, Default, InitSpace)]
pub struct NodeRule {
    pub kind: u8,
    /// Pyth feed id (pyth_move) or zero.
    pub feed_id: [u8; 32],
    /// 0 = down, 1 = up.
    pub direction: u8,
    /// Move threshold in basis points of the start price (pyth_move).
    pub threshold_bps: u32,
    /// Max conf / price in basis points accepted for a print.
    pub max_conf_bps: u16,
    /// Max |publish_time - target| in seconds for a print.
    pub max_skew_s: u32,
    pub window_start: i64,
    pub window_end: i64,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub creator: Pubkey,
    pub collateral_mint: Pubkey,
    /// Hash of the chain id string; with the creator it seeds this PDA.
    pub chain_id_hash: [u8; 32],
    /// sha256 of the canonical chain spec JSON (also registered in domino_registry).
    pub spec_hash: [u8; 32],
    pub b: u64,
    pub fee_bps: u16,
    pub n_nodes: u8,
    pub status: u8,
    pub live: u64,
    pub resolved_mask: u8,
    pub outcome_mask: u8,
    pub final_state: u8,
    pub nodes: [NodeRule; MAX_NODES],
    /// Window-start price per pyth_move node (raw Pyth integer) and its exponent; 0 = not recorded.
    pub start_price: [i64; MAX_NODES],
    pub start_expo: [i32; MAX_NODES],
    /// Q60 log-weight per state.
    pub weights: [i128; MAX_STATES],
    pub total_shares: [u64; MAX_STATES],
    pub subsidy: u64,
    pub fees_accrued: u64,
    /// Sum over holders of max(0, net spend), for pro-rata refunds on cancel.
    pub pos_spent: u64,
    pub creator_claim: u64,
    pub fee_claim: u64,
    /// Refund scale in ppb (1e9 = full refund).
    pub refund_scale: u64,
    pub creator_claimed: bool,
    pub fee_claimed: bool,
    pub created_at: i64,
    pub last_window_end: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

impl Market {
    pub fn n_states(&self) -> usize {
        1usize << self.n_nodes
    }
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub shares: [u64; MAX_STATES],
    /// Net collateral spent on this market (buys - sells), may be negative.
    pub spent: i64,
    pub refunded: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct AgentPolicy {
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub collateral_mint: Pubkey,
    pub per_trade_cap: u64,
    pub daily_cap: u64,
    pub day: i64,
    pub spent_today: u64,
    pub killed: bool,
    /// Empty (all default) = any market.
    pub allowed_markets: [Pubkey; MAX_ALLOWED_MARKETS],
    pub total_trades: u64,
    pub bump: u8,
    pub escrow_bump: u8,
}

impl AgentPolicy {
    fn allows(&self, market: &Pubkey) -> bool {
        let list: Vec<&Pubkey> = self.allowed_markets.iter().filter(|m| **m != Pubkey::default()).collect();
        list.is_empty() || list.iter().any(|m| *m == market)
    }
}

/// Per-market earnings book (see BOOK_SEED).
#[account]
#[derive(InitSpace)]
pub struct Book {
    pub market: Pubkey,
    pub owners: [Pubkey; MAX_OWNERS],
    /// Each owner's part of the owners' fee share, in bps; they sum to 10_000.
    pub owner_bps: [u16; MAX_OWNERS],
    pub n_owners: u8,
    /// The house's stake: the opening deposit locked by the market creator.
    pub house_stake: u64,
    /// Total staked by backers.
    pub backed: u64,
    /// Set by the first claim after the market settles or is cancelled.
    pub snapped: bool,
    /// Maker pool (what the maker kept) and fees at the snapshot.
    pub pool: u64,
    pub fees: u64,
    /// Bit i = owner i claimed.
    pub owners_claimed: u8,
    pub house_claimed: bool,
    pub protocol_claimed: bool,
    pub bump: u8,
}

impl Book {
    fn stakes(&self) -> u64 {
        self.house_stake.saturating_add(self.backed)
    }
    fn lp_pot(&self) -> u64 {
        self.pool.saturating_add(self.fees * LP_FEE_BPS / 10_000)
    }
    fn stake_share(&self, stake: u64) -> u64 {
        let total = self.stakes();
        if total == 0 {
            return 0;
        }
        ((self.lp_pot() as u128) * stake as u128 / total as u128) as u64
    }
    fn owner_share(&self, i: usize) -> u64 {
        let pot = self.fees * OWNERS_FEE_BPS / 10_000;
        ((pot as u128) * self.owner_bps[i] as u128 / 10_000) as u64
    }
    fn protocol_share(&self) -> u64 {
        self.fees * PROTOCOL_FEE_BPS / 10_000
    }
}

#[account]
#[derive(InitSpace)]
pub struct Backer {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub stake: u64,
    pub claimed: bool,
    pub bump: u8,
}

pub mod book_role {
    pub const OWNER: u8 = 0;
    pub const HOUSE: u8 = 1;
    pub const BACKER: u8 = 2;
    pub const PROTOCOL: u8 = 3;
}

// ---------------------------------------------------------------- events

#[event]
pub struct MarketOpened {
    pub market: Pubkey,
    pub creator: Pubkey,
    pub chain_id_hash: [u8; 32],
    pub spec_hash: [u8; 32],
    pub n_nodes: u8,
    pub b: u64,
    pub subsidy: u64,
}

#[event]
pub struct Traded {
    pub market: Pubkey,
    pub trader: Pubkey,
    /// Set when the trade came through an AgentPolicy.
    pub agent: Option<Pubkey>,
    pub is_buy: bool,
    pub mask: u64,
    pub shares: u64,
    pub collateral: u64,
    pub fee: u64,
}

#[event]
pub struct StartPriceRecorded {
    pub market: Pubkey,
    pub node: u8,
    pub price: i64,
    pub expo: i32,
    pub publish_time: i64,
}

#[event]
pub struct NodeResolved {
    pub market: Pubkey,
    pub node: u8,
    pub happened: bool,
    pub live: u64,
    /// pyth_move: 0; attested: sha256 of the oracle settlement record.
    pub evidence: [u8; 32],
}

#[event]
pub struct MarketSettled {
    pub market: Pubkey,
    pub final_state: u8,
}

#[event]
pub struct MarketCancelled {
    pub market: Pubkey,
    pub refund_scale: u64,
}

#[event]
pub struct Paid {
    pub market: Pubkey,
    pub to: Pubkey,
    pub amount: u64,
    /// 0 redeem, 1 refund, 2 creator, 3 fees, 4 earnings-book share
    pub kind: u8,
}

#[event]
pub struct BookOpened {
    pub market: Pubkey,
    pub owners: Vec<Pubkey>,
    pub owner_bps: Vec<u16>,
}

#[event]
pub struct MarketBacked {
    pub market: Pubkey,
    pub backer: Pubkey,
    pub amount: u64,
    /// Liquidity parameter after backing (raised only while nobody has traded).
    pub b: u64,
}

#[event]
pub struct PolicyChanged {
    pub policy: Pubkey,
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub per_trade_cap: u64,
    pub daily_cap: u64,
    pub killed: bool,
}

// ---------------------------------------------------------------- helpers

fn m(e: domino_math::MathErr) -> Error {
    let _ = e;
    error!(DominoError::Math)
}

fn fee_of(amount: u64, bps: u16) -> u64 {
    if bps == 0 {
        return 0;
    }
    ((amount as u128 * bps as u128 + 9_999) / 10_000) as u64
}

fn trading_open(mk: &Market, now: i64) -> Result<()> {
    require!(mk.status == status::OPEN, DominoError::NotOpen);
    for i in 0..mk.n_nodes as usize {
        if mk.resolved_mask >> i & 1 == 0 && now >= mk.nodes[i].window_end {
            return err!(DominoError::AwaitingResolution);
        }
    }
    Ok(())
}

fn add_spent(mk: &mut Market, pos: &mut Position, delta: i64) -> Result<()> {
    let before = pos.spent.max(0) as u64;
    pos.spent = pos.spent.checked_add(delta).ok_or(error!(DominoError::Math))?;
    let after = pos.spent.max(0) as u64;
    mk.pos_spent = mk.pos_spent.checked_add(after).and_then(|v| v.checked_sub(before)).ok_or(error!(DominoError::Math))?;
    Ok(())
}

/// Pure trade effect on market + position. Returns (collateral moved excluding fee, fee).
fn apply_buy(mk: &mut Market, pos: &mut Position, mask: u64, shares: u64, max_cost: u64) -> Result<(u64, u64)> {
    let a = mask & mk.live;
    require!(a != 0, DominoError::DeadMask);
    let n = mk.n_states();
    let cost = lmsr::buy(&mut mk.weights[..n], mk.live, a, shares, mk.b).map_err(m)?;
    let fee = fee_of(cost, mk.fee_bps);
    let total = cost.checked_add(fee).ok_or(error!(DominoError::Math))?;
    require!(total <= max_cost, DominoError::Slippage);
    for j in 0..n {
        if a >> j & 1 == 1 {
            pos.shares[j] = pos.shares[j].checked_add(shares).ok_or(error!(DominoError::Math))?;
            mk.total_shares[j] = mk.total_shares[j].checked_add(shares).ok_or(error!(DominoError::Math))?;
        }
    }
    mk.fees_accrued = mk.fees_accrued.checked_add(fee).ok_or(error!(DominoError::Math))?;
    add_spent(mk, pos, total as i64)?;
    Ok((cost, fee))
}

fn apply_sell(mk: &mut Market, pos: &mut Position, mask: u64, shares: u64, min_proceeds: u64) -> Result<(u64, u64)> {
    let a = mask & mk.live;
    require!(a != 0, DominoError::DeadMask);
    let n = mk.n_states();
    for j in 0..n {
        if a >> j & 1 == 1 {
            require!(pos.shares[j] >= shares, DominoError::NotEnoughShares);
        }
    }
    let proceeds = lmsr::sell(&mut mk.weights[..n], mk.live, a, shares, mk.b).map_err(m)?;
    let fee = fee_of(proceeds, mk.fee_bps);
    let net = proceeds.saturating_sub(fee);
    require!(net >= min_proceeds, DominoError::Slippage);
    for j in 0..n {
        if a >> j & 1 == 1 {
            pos.shares[j] -= shares;
            mk.total_shares[j] -= shares;
        }
    }
    mk.fees_accrued = mk.fees_accrued.checked_add(fee).ok_or(error!(DominoError::Math))?;
    add_spent(mk, pos, -(net as i64))?;
    Ok((proceeds, fee))
}

fn settle_if_done(mk: &mut Market, market_key: Pubkey, vault_amount: u64) {
    let all = ((1u16 << mk.n_nodes) - 1) as u8;
    if mk.resolved_mask == all {
        mk.final_state = mk.outcome_mask;
        mk.status = status::SETTLED;
        let need = mk.total_shares[mk.final_state as usize].saturating_add(mk.fees_accrued);
        mk.creator_claim = vault_amount.saturating_sub(need);
        mk.fee_claim = mk.fees_accrued;
        emit!(MarketSettled { market: market_key, final_state: mk.final_state });
    }
}

fn resolve(mk: &mut Market, market_key: Pubkey, node: u8, happened: bool, evidence: [u8; 32], vault_amount: u64) -> Result<()> {
    require!(mk.status == status::OPEN, DominoError::NotOpen);
    require!((node as usize) < mk.n_nodes as usize, DominoError::BadParams);
    require!(mk.resolved_mask >> node & 1 == 0, DominoError::AlreadyResolved);
    mk.resolved_mask |= 1 << node;
    if happened {
        mk.outcome_mask |= 1 << node;
    }
    mk.live = lmsr::settle_node(mk.live, mk.n_states(), node, happened);
    emit!(NodeResolved { market: market_key, node, happened, live: mk.live, evidence });
    settle_if_done(mk, market_key, vault_amount);
    Ok(())
}

pub struct VerifiedPrice {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
}

/// Zero-copy decode of a Pyth receiver `PriceUpdateV2` account:
/// disc(8) | write_authority(32) | verification(1 = Full) | feed_id(32) | price i64 | conf u64 | expo i32 | publish_time i64 | ...
pub fn decode_price_update_v2(data: &[u8]) -> Result<VerifiedPrice> {
    require!(
        data.len() >= PRICE_UPDATE_V2_MIN_FULL_LEN && data.len() <= PRICE_UPDATE_V2_LEN && data[..8] == PRICE_UPDATE_V2_DISC,
        DominoError::BadPriceUpdate
    );
    require!(data[40] == 1, DominoError::BadPriceUpdate);
    let le8 = |o: usize| i64::from_le_bytes(data[o..o + 8].try_into().unwrap());
    Ok(VerifiedPrice {
        feed_id: data[41..73].try_into().unwrap(),
        price: le8(73),
        conf: u64::from_le_bytes(data[81..89].try_into().unwrap()),
        exponent: i32::from_le_bytes(data[89..93].try_into().unwrap()),
        publish_time: le8(93),
    })
}

fn read_print(info: &AccountInfo, rule: &NodeRule, target: i64) -> Result<VerifiedPrice> {
    require_keys_eq!(*info.owner, PYTH_RECEIVER_ID, DominoError::BadPriceUpdate);
    let d = info.try_borrow_data()?;
    let v = decode_price_update_v2(&d)?;
    require!(v.feed_id == rule.feed_id, DominoError::WrongFeed);
    require!(v.price > 0, DominoError::BadPriceUpdate);
    require!((v.publish_time - target).abs() <= rule.max_skew_s as i64, DominoError::OffWindow);
    require!(
        (v.conf as u128) * 10_000 <= (v.price as u128) * rule.max_conf_bps as u128,
        DominoError::WideConfidence
    );
    Ok(v)
}

/// Did a move from `start` to `end` (same exponent) cross the rule's threshold?
pub fn pyth_move_happened(rule: &NodeRule, start: i64, end: i64) -> bool {
    let (s, e, t) = (start as i128, end as i128, rule.threshold_bps as i128);
    if rule.direction == 1 {
        e * 10_000 >= s * (10_000 + t)
    } else {
        e * 10_000 <= s * (10_000 - t)
    }
}

fn vault_signer<'a>(market: &'a Pubkey, bump: &'a [u8; 1]) -> [&'a [u8]; 3] {
    [VAULT_SEED, market.as_ref(), bump]
}

fn pay_from_vault<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    market: &Pubkey,
    vault_bump: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let bump = [vault_bump];
    let seeds = vault_signer(market, &bump);
    token::transfer(
        CpiContext::new_with_signer(
            token_program.key(),
            Transfer { from: vault.to_account_info(), to: to.to_account_info(), authority: vault.to_account_info() },
            &[&seeds],
        ),
        amount,
    )
}

fn check_policy_trade(p: &mut AgentPolicy, market: &Pubkey, amount: u64, now: i64) -> Result<()> {
    require!(!p.killed, DominoError::AgentKilled);
    require!(p.allows(market), DominoError::MarketNotAllowed);
    require!(amount <= p.per_trade_cap, DominoError::OverTradeCap);
    let day = now.div_euclid(SECONDS_PER_DAY);
    if day != p.day {
        p.day = day;
        p.spent_today = 0;
    }
    let after = p.spent_today.checked_add(amount).ok_or(error!(DominoError::Math))?;
    require!(after <= p.daily_cap, DominoError::OverDailyCap);
    p.spent_today = after;
    p.total_trades += 1;
    Ok(())
}

// ---------------------------------------------------------------- program

#[program]
pub mod domino_market {
    use super::*;

    pub fn init_config(ctx: Context<InitConfig>, resolver: Pubkey, fee_recipient: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.resolver = resolver;
        c.fee_recipient = fee_recipient;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn set_config(ctx: Context<SetConfig>, resolver: Pubkey, fee_recipient: Pubkey, new_admin: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.resolver = resolver;
        c.fee_recipient = fee_recipient;
        c.admin = new_admin;
        Ok(())
    }

    /// Open a market at the given joint opening prices (the agents' pooled forecast) and lock the maker's
    /// worst-case loss in the market vault.
    pub fn create_market(
        ctx: Context<CreateMarket>,
        chain_id_hash: [u8; 32],
        spec_hash: [u8; 32],
        b: u64,
        fee_bps: u16,
        probs_ppb: Vec<u32>,
        nodes: Vec<NodeRule>,
    ) -> Result<()> {
        let n = nodes.len();
        require!((1..=MAX_NODES).contains(&n), DominoError::BadParams);
        require!(fee_bps <= MAX_FEE_BPS && b > 0, DominoError::BadParams);
        let init = lmsr::init_weights(n as u8, &probs_ppb).map_err(|_| error!(DominoError::BadParams))?;
        let subsidy = lmsr::required_subsidy(b, &probs_ppb).map_err(m)?;
        let now = Clock::get()?.unix_timestamp;
        let mut last = 0i64;
        for r in &nodes {
            require!(r.kind == node_kind::ATTESTED || r.kind == node_kind::PYTH_MOVE, DominoError::BadParams);
            require!(r.window_end > r.window_start && r.window_end > now, DominoError::BadParams);
            if r.kind == node_kind::PYTH_MOVE {
                require!(r.threshold_bps < 10_000 && r.max_skew_s > 0 && r.max_conf_bps > 0, DominoError::BadParams);
            }
            last = last.max(r.window_end);
        }

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.creator_token.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.creator.to_account_info(),
                },
            ),
            subsidy,
        )?;

        let mk = &mut ctx.accounts.market;
        mk.creator = ctx.accounts.creator.key();
        mk.collateral_mint = ctx.accounts.collateral_mint.key();
        mk.chain_id_hash = chain_id_hash;
        mk.spec_hash = spec_hash;
        mk.b = b;
        mk.fee_bps = fee_bps;
        mk.n_nodes = n as u8;
        mk.status = status::OPEN;
        mk.live = lmsr::full_mask(1 << n);
        for (i, r) in nodes.iter().enumerate() {
            mk.nodes[i] = *r;
        }
        for (j, w) in init.iter().enumerate() {
            mk.weights[j] = *w;
        }
        mk.subsidy = subsidy;
        mk.refund_scale = 0;
        mk.created_at = now;
        mk.last_window_end = last;
        mk.bump = ctx.bumps.market;
        mk.vault_bump = ctx.bumps.vault;
        emit!(MarketOpened {
            market: mk.key(),
            creator: mk.creator,
            chain_id_hash,
            spec_hash,
            n_nodes: mk.n_nodes,
            b,
            subsidy
        });
        Ok(())
    }

    pub fn buy(ctx: Context<Trade>, mask: u64, shares: u64, max_cost: u64) -> Result<()> {
        trading_open(&ctx.accounts.market, Clock::get()?.unix_timestamp)?;
        let key = ctx.accounts.market.key();
        init_position(&mut ctx.accounts.position, key, ctx.accounts.trader.key(), ctx.bumps.position);
        let (cost, fee) = apply_buy(&mut ctx.accounts.market, &mut ctx.accounts.position, mask, shares, max_cost)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.trader_token.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.trader.to_account_info(),
                },
            ),
            cost + fee,
        )?;
        emit!(Traded { market: key, trader: ctx.accounts.trader.key(), agent: None, is_buy: true, mask, shares, collateral: cost, fee });
        Ok(())
    }

    pub fn sell(ctx: Context<Trade>, mask: u64, shares: u64, min_proceeds: u64) -> Result<()> {
        trading_open(&ctx.accounts.market, Clock::get()?.unix_timestamp)?;
        let key = ctx.accounts.market.key();
        init_position(&mut ctx.accounts.position, key, ctx.accounts.trader.key(), ctx.bumps.position);
        let (proceeds, fee) = apply_sell(&mut ctx.accounts.market, &mut ctx.accounts.position, mask, shares, min_proceeds)?;
        let vb = ctx.accounts.market.vault_bump;
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.trader_token, &key, vb, proceeds - fee)?;
        emit!(Traded { market: key, trader: ctx.accounts.trader.key(), agent: None, is_buy: false, mask, shares, collateral: proceeds, fee });
        Ok(())
    }

    /// Permissionless: record a pyth_move event's window-start print.
    pub fn record_start_price(ctx: Context<RecordPrice>, node: u8) -> Result<()> {
        let mk = &mut ctx.accounts.market;
        require!(mk.status == status::OPEN, DominoError::NotOpen);
        let i = node as usize;
        require!(i < mk.n_nodes as usize, DominoError::BadParams);
        let rule = mk.nodes[i];
        require!(rule.kind == node_kind::PYTH_MOVE, DominoError::WrongKind);
        require!(mk.start_price[i] == 0, DominoError::StartAlreadyRecorded);
        let v = read_print(&ctx.accounts.price_update, &rule, rule.window_start)?;
        mk.start_price[i] = v.price;
        mk.start_expo[i] = v.exponent;
        emit!(StartPriceRecorded { market: mk.key(), node, price: v.price, expo: v.exponent, publish_time: v.publish_time });
        Ok(())
    }

    /// Permissionless: settle a pyth_move event from its window-end print.
    pub fn resolve_node_pyth(ctx: Context<ResolvePyth>, node: u8) -> Result<()> {
        let key = ctx.accounts.market.key();
        let vault_amount = ctx.accounts.vault.amount;
        let mk = &mut ctx.accounts.market;
        let i = node as usize;
        require!(i < mk.n_nodes as usize, DominoError::BadParams);
        let rule = mk.nodes[i];
        require!(rule.kind == node_kind::PYTH_MOVE, DominoError::WrongKind);
        require!(mk.start_price[i] > 0, DominoError::NoStartPrice);
        require!(Clock::get()?.unix_timestamp >= rule.window_end, DominoError::TooEarly);
        let v = read_print(&ctx.accounts.price_update, &rule, rule.window_end)?;
        require!(v.exponent == mk.start_expo[i], DominoError::BadPriceUpdate);
        let happened = pyth_move_happened(&rule, mk.start_price[i], v.price);
        resolve(mk, key, node, happened, [0u8; 32], vault_amount)
    }

    /// The news oracle settles an attested event, with the sha256 of its replayable settlement record.
    pub fn resolve_node_attested(ctx: Context<ResolveAttested>, node: u8, happened: bool, evidence: [u8; 32]) -> Result<()> {
        let key = ctx.accounts.market.key();
        let vault_amount = ctx.accounts.vault.amount;
        let mk = &mut ctx.accounts.market;
        let i = node as usize;
        require!(i < mk.n_nodes as usize, DominoError::BadParams);
        require!(mk.nodes[i].kind == node_kind::ATTESTED, DominoError::WrongKind);
        resolve(mk, key, node, happened, evidence, vault_amount)
    }

    /// The resolver may cancel an open market (e.g. an invalid print); anyone may once the liveness timeout passed.
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        let key = ctx.accounts.market.key();
        let bal = ctx.accounts.vault.amount;
        let now = Clock::get()?.unix_timestamp;
        let mk = &mut ctx.accounts.market;
        require!(mk.status == status::OPEN, DominoError::NotOpen);
        let is_resolver = ctx.accounts.caller.key() == ctx.accounts.config.resolver;
        require!(is_resolver || now >= mk.last_window_end + LIVENESS_TIMEOUT_S, DominoError::Unauthorized);
        mk.status = status::CANCELLED;
        let scale = if mk.pos_spent == 0 || bal >= mk.pos_spent {
            1_000_000_000u64
        } else {
            ((bal as u128) * 1_000_000_000 / mk.pos_spent as u128) as u64
        };
        mk.refund_scale = scale;
        let owed = ((mk.pos_spent as u128) * scale as u128 / 1_000_000_000) as u64;
        mk.creator_claim = bal.saturating_sub(owed);
        mk.fees_accrued = 0;
        emit!(MarketCancelled { market: key, refund_scale: scale });
        Ok(())
    }

    /// Pay 1 collateral unit per share held on the final path.
    pub fn redeem(ctx: Context<Claim>) -> Result<()> {
        let key = ctx.accounts.market.key();
        let mk = &ctx.accounts.market;
        require!(mk.status == status::SETTLED, DominoError::NotSettled);
        let fs = mk.final_state as usize;
        let pos = &mut ctx.accounts.position;
        let amount = pos.shares[fs];
        require!(amount > 0, DominoError::NothingToClaim);
        pos.shares[fs] = 0;
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.to, &key, mk.vault_bump, amount)?;
        emit!(Paid { market: key, to: ctx.accounts.to.key(), amount, kind: 0 });
        Ok(())
    }

    /// Cancelled market: return the holder's net spend (pro rata if the vault is short).
    pub fn refund(ctx: Context<Claim>) -> Result<()> {
        let key = ctx.accounts.market.key();
        let mk = &ctx.accounts.market;
        require!(mk.status == status::CANCELLED, DominoError::NotCancelled);
        let pos = &mut ctx.accounts.position;
        require!(pos.spent > 0 && !pos.refunded, DominoError::NothingToClaim);
        pos.refunded = true;
        let amount = ((pos.spent as u128) * mk.refund_scale as u128 / 1_000_000_000) as u64;
        require!(amount > 0, DominoError::NothingToClaim);
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.to, &key, mk.vault_bump, amount)?;
        emit!(Paid { market: key, to: ctx.accounts.to.key(), amount, kind: 1 });
        Ok(())
    }

    /// Pay the creator what the maker kept (deposit + trading income - payouts - fees).
    pub fn claim_creator(ctx: Context<ClaimCreator>) -> Result<()> {
        let key = ctx.accounts.market.key();
        let mk = &mut ctx.accounts.market;
        require!(mk.status == status::SETTLED || mk.status == status::CANCELLED, DominoError::NotSettled);
        require!(ctx.accounts.book.data_is_empty(), DominoError::HasBook);
        require!(!mk.creator_claimed && mk.creator_claim > 0, DominoError::NothingToClaim);
        mk.creator_claimed = true;
        let (amount, vb) = (mk.creator_claim, mk.vault_bump);
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.to, &key, vb, amount)?;
        emit!(Paid { market: key, to: ctx.accounts.to.key(), amount, kind: 2 });
        Ok(())
    }

    pub fn claim_fees(ctx: Context<ClaimFees>) -> Result<()> {
        let key = ctx.accounts.market.key();
        let mk = &mut ctx.accounts.market;
        require!(mk.status == status::SETTLED, DominoError::NotSettled);
        require!(ctx.accounts.book.data_is_empty(), DominoError::HasBook);
        require!(!mk.fee_claimed && mk.fee_claim > 0, DominoError::NothingToClaim);
        mk.fee_claimed = true;
        let (amount, vb) = (mk.fee_claim, mk.vault_bump);
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.to, &key, vb, amount)?;
        emit!(Paid { market: key, to: ctx.accounts.to.key(), amount, kind: 3 });
        Ok(())
    }

    // ------------------------------------------------------------ earnings book

    /// The market creator names who owns the chain and its events; from then on the maker's
    /// result and the fees pay out through the book instead of claim_creator / claim_fees.
    pub fn open_book(ctx: Context<OpenBook>, owners: Vec<Pubkey>, owner_bps: Vec<u16>) -> Result<()> {
        let mk = &ctx.accounts.market;
        require!(mk.status == status::OPEN, DominoError::NotOpen);
        require!(!owners.is_empty() && owners.len() <= MAX_OWNERS && owners.len() == owner_bps.len(), DominoError::BadParams);
        require!(owner_bps.iter().map(|b| *b as u32).sum::<u32>() == 10_000, DominoError::BadParams);
        let key = mk.key();
        let book = &mut ctx.accounts.book;
        book.market = key;
        for (i, (o, b)) in owners.iter().zip(owner_bps.iter()).enumerate() {
            book.owners[i] = *o;
            book.owner_bps[i] = *b;
        }
        book.n_owners = owners.len() as u8;
        book.house_stake = mk.subsidy;
        book.bump = ctx.bumps.book;
        emit!(BookOpened { market: key, owners, owner_bps });
        Ok(())
    }

    /// Anyone backs the market maker before the first event's window opens. The stake shares the
    /// maker's result and the liquidity share of the fees, pro rata. While nobody has traded yet it
    /// also deepens the market (raises `b` in proportion, prices unchanged).
    pub fn back(ctx: Context<Back>, amount: u64) -> Result<()> {
        require!(amount > 0, DominoError::BadParams);
        let now = Clock::get()?.unix_timestamp;
        let mk = &mut ctx.accounts.market;
        require!(mk.status == status::OPEN, DominoError::NotOpen);
        let first = mk.nodes[..mk.n_nodes as usize].iter().map(|r| r.window_start).min().unwrap_or(0);
        require!(now < first, DominoError::BackingClosed);
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.backer_token.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.backer.to_account_info(),
                },
            ),
            amount,
        )?;
        let untraded = mk.fees_accrued == 0 && mk.total_shares[..mk.n_states()].iter().all(|s| *s == 0);
        let book = &mut ctx.accounts.book;
        if untraded && mk.subsidy > 1 {
            // required subsidy is ceil(b * L) + 1, so b * L <= subsidy - 1; scaling b by
            // (base + amount) / base keeps the vault above the new worst-case loss.
            let base = mk.subsidy - 1 + book.backed;
            let nb = (mk.b as u128) * (base as u128 + amount as u128) / base as u128;
            mk.b = u64::try_from(nb).map_err(|_| error!(DominoError::Math))?;
        }
        book.backed = book.backed.checked_add(amount).ok_or(error!(DominoError::Math))?;
        let st = &mut ctx.accounts.stake;
        if st.market == Pubkey::default() {
            st.market = mk.key();
            st.owner = ctx.accounts.backer.key();
            st.bump = ctx.bumps.stake;
        }
        st.stake = st.stake.checked_add(amount).ok_or(error!(DominoError::Math))?;
        emit!(MarketBacked { market: mk.key(), backer: st.owner, amount, b: mk.b });
        Ok(())
    }

    /// Pay one share of a settled (or cancelled) market's book. `role`: 0 owner (index), 1 house,
    /// 2 backer (pass the Backer account), 3 protocol. Permissionless; funds go only to the payee.
    pub fn claim_book(ctx: Context<ClaimBook>, role: u8, index: u8) -> Result<()> {
        let key = ctx.accounts.market.key();
        let mk = &mut ctx.accounts.market;
        require!(mk.status == status::SETTLED || mk.status == status::CANCELLED, DominoError::NotSettled);
        let book = &mut ctx.accounts.book;
        if !book.snapped {
            book.snapped = true;
            book.pool = if mk.creator_claimed { 0 } else { mk.creator_claim };
            book.fees = if mk.status == status::SETTLED && !mk.fee_claimed { mk.fee_claim } else { 0 };
            mk.creator_claimed = true;
            mk.fee_claimed = true;
        }
        let to_owner = ctx.accounts.to.owner;
        let amount = match role {
            book_role::OWNER => {
                let i = index as usize;
                require!(i < book.n_owners as usize, DominoError::BadParams);
                require!(book.owners_claimed >> i & 1 == 0, DominoError::NothingToClaim);
                require_keys_eq!(to_owner, book.owners[i], DominoError::Unauthorized);
                book.owners_claimed |= 1 << i;
                book.owner_share(i)
            }
            book_role::HOUSE => {
                require!(!book.house_claimed, DominoError::NothingToClaim);
                require_keys_eq!(to_owner, mk.creator, DominoError::Unauthorized);
                book.house_claimed = true;
                book.stake_share(book.house_stake)
            }
            book_role::BACKER => {
                let st = ctx.accounts.stake.as_mut().ok_or(error!(DominoError::BadParams))?;
                require_keys_eq!(st.market, key, DominoError::BadParams);
                require!(!st.claimed && st.stake > 0, DominoError::NothingToClaim);
                require_keys_eq!(to_owner, st.owner, DominoError::Unauthorized);
                st.claimed = true;
                book.stake_share(st.stake)
            }
            book_role::PROTOCOL => {
                require!(!book.protocol_claimed, DominoError::NothingToClaim);
                require_keys_eq!(to_owner, ctx.accounts.config.fee_recipient, DominoError::Unauthorized);
                book.protocol_claimed = true;
                book.protocol_share()
            }
            _ => return err!(DominoError::BadParams),
        };
        require!(amount > 0, DominoError::NothingToClaim);
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.to, &key, mk.vault_bump, amount)?;
        emit!(Paid { market: key, to: ctx.accounts.to.key(), amount, kind: 4 });
        Ok(())
    }

    // ------------------------------------------------------------ agent policy

    pub fn create_policy(ctx: Context<CreatePolicy>, per_trade_cap: u64, daily_cap: u64, allowed_markets: Vec<Pubkey>) -> Result<()> {
        require!(per_trade_cap > 0 && daily_cap >= per_trade_cap, DominoError::BadParams);
        require!(allowed_markets.len() <= MAX_ALLOWED_MARKETS, DominoError::BadParams);
        let p = &mut ctx.accounts.policy;
        p.owner = ctx.accounts.owner.key();
        p.agent = ctx.accounts.agent.key();
        p.collateral_mint = ctx.accounts.collateral_mint.key();
        p.per_trade_cap = per_trade_cap;
        p.daily_cap = daily_cap;
        p.killed = false;
        for (i, mk) in allowed_markets.iter().enumerate() {
            p.allowed_markets[i] = *mk;
        }
        p.bump = ctx.bumps.policy;
        p.escrow_bump = ctx.bumps.escrow;
        emit!(PolicyChanged { policy: p.key(), owner: p.owner, agent: p.agent, per_trade_cap, daily_cap, killed: false });
        Ok(())
    }

    pub fn update_policy(ctx: Context<OwnPolicy>, per_trade_cap: u64, daily_cap: u64, killed: bool, allowed_markets: Vec<Pubkey>) -> Result<()> {
        require!(per_trade_cap > 0 && daily_cap >= per_trade_cap, DominoError::BadParams);
        require!(allowed_markets.len() <= MAX_ALLOWED_MARKETS, DominoError::BadParams);
        let p = &mut ctx.accounts.policy;
        p.per_trade_cap = per_trade_cap;
        p.daily_cap = daily_cap;
        p.killed = killed;
        p.allowed_markets = [Pubkey::default(); MAX_ALLOWED_MARKETS];
        for (i, mk) in allowed_markets.iter().enumerate() {
            p.allowed_markets[i] = *mk;
        }
        emit!(PolicyChanged { policy: p.key(), owner: p.owner, agent: p.agent, per_trade_cap, daily_cap, killed });
        Ok(())
    }

    /// Owner pulls collateral out of the agent's escrow (works even when the agent is killed).
    pub fn withdraw_escrow(ctx: Context<WithdrawEscrow>, amount: u64) -> Result<()> {
        let p = &ctx.accounts.policy;
        let (owner, agent, bump) = (p.owner, p.agent, p.bump);
        let b = [bump];
        let seeds: [&[u8]; 4] = [POLICY_SEED, owner.as_ref(), agent.as_ref(), &b];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.escrow.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.policy.to_account_info(),
                },
                &[&seeds],
            ),
            amount,
        )
    }

    /// The agent key buys from the escrow; the program enforces the owner's limits.
    pub fn agent_buy(ctx: Context<AgentTrade>, mask: u64, shares: u64, max_cost: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        trading_open(&ctx.accounts.market, now)?;
        let key = ctx.accounts.market.key();
        let pkey = ctx.accounts.policy.key();
        init_position(&mut ctx.accounts.position, key, pkey, ctx.bumps.position);
        let (cost, fee) = apply_buy(&mut ctx.accounts.market, &mut ctx.accounts.position, mask, shares, max_cost)?;
        check_policy_trade(&mut ctx.accounts.policy, &key, cost + fee, now)?;
        let p = &ctx.accounts.policy;
        let (owner, agent, bump) = (p.owner, p.agent, p.bump);
        let b = [bump];
        let seeds: [&[u8]; 4] = [POLICY_SEED, owner.as_ref(), agent.as_ref(), &b];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.escrow.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.policy.to_account_info(),
                },
                &[&seeds],
            ),
            cost + fee,
        )?;
        emit!(Traded { market: key, trader: pkey, agent: Some(agent), is_buy: true, mask, shares, collateral: cost, fee });
        Ok(())
    }

    /// The agent sells back into the escrow. Sells reduce risk, so only the kill switch and allow-list apply.
    pub fn agent_sell(ctx: Context<AgentTrade>, mask: u64, shares: u64, min_proceeds: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        trading_open(&ctx.accounts.market, now)?;
        let p = &ctx.accounts.policy;
        require!(!p.killed, DominoError::AgentKilled);
        let key = ctx.accounts.market.key();
        require!(p.allows(&key), DominoError::MarketNotAllowed);
        let pkey = p.key();
        let agent = p.agent;
        init_position(&mut ctx.accounts.position, key, pkey, ctx.bumps.position);
        let (proceeds, fee) = apply_sell(&mut ctx.accounts.market, &mut ctx.accounts.position, mask, shares, min_proceeds)?;
        let vb = ctx.accounts.market.vault_bump;
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.escrow, &key, vb, proceeds - fee)?;
        ctx.accounts.policy.total_trades += 1;
        emit!(Traded { market: key, trader: pkey, agent: Some(agent), is_buy: false, mask, shares, collateral: proceeds, fee });
        Ok(())
    }

    /// Anyone may redeem (or refund) an agent position; the money always goes back to the escrow.
    pub fn agent_redeem(ctx: Context<AgentClaim>) -> Result<()> {
        let key = ctx.accounts.market.key();
        let mk = &ctx.accounts.market;
        let pos = &mut ctx.accounts.position;
        let amount = match mk.status {
            status::SETTLED => {
                let fs = mk.final_state as usize;
                let a = pos.shares[fs];
                pos.shares[fs] = 0;
                a
            }
            status::CANCELLED => {
                require!(pos.spent > 0 && !pos.refunded, DominoError::NothingToClaim);
                pos.refunded = true;
                ((pos.spent as u128) * mk.refund_scale as u128 / 1_000_000_000) as u64
            }
            _ => return err!(DominoError::NotSettled),
        };
        require!(amount > 0, DominoError::NothingToClaim);
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.escrow, &key, mk.vault_bump, amount)?;
        emit!(Paid { market: key, to: ctx.accounts.escrow.key(), amount, kind: if mk.status == status::SETTLED { 0 } else { 1 } });
        Ok(())
    }
}

fn init_position(pos: &mut Account<Position>, market: Pubkey, owner: Pubkey, bump: u8) {
    if pos.market == Pubkey::default() {
        pos.market = market;
        pos.owner = owner;
        pos.bump = bump;
    }
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ DominoError::Unauthorized)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(chain_id_hash: [u8; 32])]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(
        init, payer = creator, space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, creator.key().as_ref(), chain_id_hash.as_ref()], bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        init, payer = creator, seeds = [VAULT_SEED, market.key().as_ref()], bump,
        token::mint = collateral_mint, token::authority = vault
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint, token::authority = creator)]
    pub creator_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = trader, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), trader.key().as_ref()], bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = market.collateral_mint, token::authority = trader)]
    pub trader_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RecordPrice<'info> {
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    /// CHECK: owner (Pyth receiver), layout and verification level are checked in `read_print`.
    pub price_update: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ResolvePyth<'info> {
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: owner (Pyth receiver), layout and verification level are checked in `read_print`.
    pub price_update: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ResolveAttested<'info> {
    pub resolver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = resolver @ DominoError::NotResolver)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = market.collateral_mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimCreator<'info> {
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.collateral_mint, token::authority = market.creator)]
    pub to: Box<Account<'info, TokenAccount>>,
    /// CHECK: must be empty: a market with an earnings book pays through claim_book.
    #[account(seeds = [BOOK_SEED, market.key().as_ref()], bump)]
    pub book: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimFees<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.collateral_mint, token::authority = config.fee_recipient)]
    pub to: Box<Account<'info, TokenAccount>>,
    /// CHECK: must be empty: a market with an earnings book pays through claim_book.
    #[account(seeds = [BOOK_SEED, market.key().as_ref()], bump)]
    pub book: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct OpenBook<'info> {
    #[account(mut, address = market.creator @ DominoError::Unauthorized)]
    pub creator: Signer<'info>,
    #[account(seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(init, payer = creator, space = 8 + Book::INIT_SPACE, seeds = [BOOK_SEED, market.key().as_ref()], bump)]
    pub book: Box<Account<'info, Book>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Back<'info> {
    #[account(mut)]
    pub backer: Signer<'info>,
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [BOOK_SEED, market.key().as_ref()], bump = book.bump)]
    pub book: Box<Account<'info, Book>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = backer, space = 8 + Backer::INIT_SPACE,
        seeds = [BACKER_SEED, market.key().as_ref(), backer.key().as_ref()], bump
    )]
    pub stake: Box<Account<'info, Backer>>,
    #[account(mut, token::mint = market.collateral_mint, token::authority = backer)]
    pub backer_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimBook<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [BOOK_SEED, market.key().as_ref()], bump = book.bump)]
    pub book: Box<Account<'info, Book>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub stake: Option<Box<Account<'info, Backer>>>,
    #[account(mut, token::mint = market.collateral_mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CreatePolicy<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: any key the owner chooses as the agent's signing key.
    pub agent: UncheckedAccount<'info>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(
        init, payer = owner, space = 8 + AgentPolicy::INIT_SPACE,
        seeds = [POLICY_SEED, owner.key().as_ref(), agent.key().as_ref()], bump
    )]
    pub policy: Box<Account<'info, AgentPolicy>>,
    #[account(
        init, payer = owner, seeds = [ESCROW_SEED, policy.key().as_ref()], bump,
        token::mint = collateral_mint, token::authority = policy
    )]
    pub escrow: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnPolicy<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [POLICY_SEED, owner.key().as_ref(), policy.agent.as_ref()], bump = policy.bump, has_one = owner @ DominoError::Unauthorized)]
    pub policy: Box<Account<'info, AgentPolicy>>,
}

#[derive(Accounts)]
pub struct WithdrawEscrow<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [POLICY_SEED, owner.key().as_ref(), policy.agent.as_ref()], bump = policy.bump, has_one = owner @ DominoError::Unauthorized)]
    pub policy: Box<Account<'info, AgentPolicy>>,
    #[account(mut, seeds = [ESCROW_SEED, policy.key().as_ref()], bump = policy.escrow_bump)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = policy.collateral_mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct AgentTrade<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    #[account(
        mut, seeds = [POLICY_SEED, policy.owner.as_ref(), agent.key().as_ref()], bump = policy.bump,
        constraint = policy.collateral_mint == market.collateral_mint @ DominoError::WrongMint
    )]
    pub policy: Box<Account<'info, AgentPolicy>>,
    #[account(mut, seeds = [ESCROW_SEED, policy.key().as_ref()], bump = policy.escrow_bump)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = agent, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), policy.key().as_ref()], bump
    )]
    pub position: Box<Account<'info, Position>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AgentClaim<'info> {
    #[account(seeds = [POLICY_SEED, policy.owner.as_ref(), policy.agent.as_ref()], bump = policy.bump)]
    pub policy: Box<Account<'info, AgentPolicy>>,
    #[account(mut, seeds = [ESCROW_SEED, policy.key().as_ref()], bump = policy.escrow_bump)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [MARKET_SEED, market.creator.as_ref(), market.chain_id_hash.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [VAULT_SEED, market.key().as_ref()], bump = market.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [POSITION_SEED, market.key().as_ref(), policy.key().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    pub token_program: Program<'info, Token>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(direction: u8, bps: u32) -> NodeRule {
        NodeRule { kind: node_kind::PYTH_MOVE, direction, threshold_bps: bps, ..Default::default() }
    }

    #[test]
    fn pyth_move_rule_matches_offchain_semantics() {
        // down 0.5%: 100.00 -> 99.50 happened, 99.51 did not
        assert!(pyth_move_happened(&rule(0, 50), 10_000, 9_950));
        assert!(!pyth_move_happened(&rule(0, 50), 10_000, 9_951));
        // up 1%: 100 -> 101 happened
        assert!(pyth_move_happened(&rule(1, 100), 10_000, 10_100));
        assert!(!pyth_move_happened(&rule(1, 100), 10_000, 10_099));
    }

    #[test]
    fn decodes_a_full_price_update() {
        let mut d = vec![0u8; 133];
        d[..8].copy_from_slice(&PRICE_UPDATE_V2_DISC);
        d[40] = 1;
        d[41..73].copy_from_slice(&[7u8; 32]);
        d[73..81].copy_from_slice(&14_212_000_000i64.to_le_bytes());
        d[81..89].copy_from_slice(&5_000_000u64.to_le_bytes());
        d[89..93].copy_from_slice(&(-8i32).to_le_bytes());
        d[93..101].copy_from_slice(&1_798_000_000i64.to_le_bytes());
        let v = decode_price_update_v2(&d).unwrap();
        assert_eq!((v.price, v.conf, v.exponent, v.publish_time, v.feed_id), (14_212_000_000, 5_000_000, -8, 1_798_000_000, [7u8; 32]));
        d[40] = 0;
        assert!(decode_price_update_v2(&d).is_err());
    }

    #[test]
    fn fee_rounds_up() {
        assert_eq!(fee_of(1, 100), 1);
        assert_eq!(fee_of(10_000, 100), 100);
        assert_eq!(fee_of(10_001, 100), 101);
        assert_eq!(fee_of(5, 0), 0);
    }
}
