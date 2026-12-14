// Pump.fun 6H Paper Sprint (Dec 14) — momentum breakout, paper only.
// Competition: u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2
//
// The replay harness sends one batch per slot after the hello; orders
// returned for a batch fill two slots later. The slot counter is the
// only clock used here: no wall time, no randomness, no network, and
// every tie breaks on the mint string, so two runs over the same
// window produce byte-identical order logs.
//
// Economics that shape the strategy: a round trip pays roughly 2.5%
// in curve fees plus a fixed fee per order, and any single buy is
// capped at 1% of the curve's real SOL reserve. Small, early, and
// merely "cheap" entries therefore lose by construction. The bot only
// buys young curves that are already rising on dominant buy flow,
// sizes toward the cap in proportion to signal strength, and exits on
// take-profit, a trailing stop, a hard stop, a momentum flip, or one
// of several time stops that recycle the scarce position slots.
//
// Guardrails for a paid place: at least 0.01 SOL round trips on 20+
// distinct coins, and max drawdown of 50% on the 10 SOL paper stack,
// at most 5 open positions, no shorts and no leverage. Because a
// selective bot can finish the six hours (~54,000 slots) unranked for
// lack of round trips, entry filters loosen progressively when the
// completed-coin pace falls behind schedule, ending in a small-size
// desperation mode late in the window.
//
// Design lineage: this is the momentum-breakout approach the author
// ran in the Dec 13 replay sprint, re-entered for Dec 14. Parameters
// are deliberately kept unchanged instead of refitted to any single
// dev window, which would mostly fit that window's particular coins.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const WINDOW_SLOTS = 54_000; // six hours at roughly 400 ms per slot
const FLATTEN_LEAD = 1_500; // stop opening / start flattening this early
const MIN_ROUND_TRIP_LAMPORTS = 0.012 * LAMPORTS_PER_SOL; // guardrail: 0.01
const SAMPLE_GAP = 25; // slots between stored price samples per mint
const SAMPLE_CAP = 90; // about 2,250 slots of sampled history

interface MintTrack {
  lastSlot: number;
  lastPrice: number;
  samples: { slot: number; price: number }[];
  buyFlow: number; // decayed buy volume, lamports
  sellFlow: number; // decayed sell volume, lamports
  flowSlot: number;
  trades: number;
  buyers: Set<string>;
}

interface HeldInfo {
  entrySlot: number;
  peakPrice: number;
  desperation: boolean;
}

const tracks = new Map<string, MintTrack>();
const heldInfo = new Map<string, HeldInfo>();
const cooldownUntil = new Map<string, number>();
const boughtMints = new Set<string>();
const completedMints = new Set<string>();
let firstSlot: number | null = null;
let batchesSeen = 0;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualQuote <= 0n || virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function trackFor(mint: string, slot: number): MintTrack {
  let track = tracks.get(mint);
  if (track === undefined) {
    track = {
      lastSlot: slot,
      lastPrice: 0,
      samples: [],
      buyFlow: 0,
      sellFlow: 0,
      flowSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
    };
    tracks.set(mint, track);
  }
  return track;
}

/**
 * Price about `back` slots ago. Falls back to the earliest sample when
 * it still spans at least half the lookback, so a coin that launched
 * recently and moved fast is visible to the momentum test instead of
 * being skipped for lack of history. Null means "not enough history".
 */
function priceBack(track: MintTrack, slot: number, back: number): number | null {
  const target = slot - back;
  for (let i = track.samples.length - 1; i >= 0; i--) {
    if (track.samples[i].slot <= target) return track.samples[i].price;
  }
  const earliest = track.samples[0];
  if (earliest !== undefined && slot - earliest.slot >= back / 2) {
    return earliest.price;
  }
  return null;
}

function momentumOver(track: MintTrack, slot: number, back: number): number | null {
  const past = priceBack(track, slot, back);
  if (past === null || past <= 0 || track.lastPrice <= 0) return null;
  return track.lastPrice / past - 1;
}

/** Highest sampled price inside the trailing `back` slots. */
function trailingPeak(track: MintTrack, slot: number, back: number): number {
  let peak = track.lastPrice;
  for (let i = track.samples.length - 1; i >= 0; i--) {
    const sample = track.samples[i];
    if (sample.slot < slot - back) break;
    if (sample.price > peak) peak = sample.price;
  }
  return peak;
}

/** Linear interpolation used to loosen filters as urgency rises. */
function blend(from: number, to: number, x: number): number {
  return from + (to - from) * x;
}

function buyShareOf(track: MintTrack): number {
  const total = track.buyFlow + track.sellFlow;
  return total > 0 ? track.buyFlow / total : 0.5;
}

/** Fold fills into round-trip bookkeeping, cooldowns, and held info. */
function learnFromFills(state: BotState, batch: Batch, slot: number): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      boughtMints.add(fill.mint);
      if (!heldInfo.has(fill.mint)) {
        const track = tracks.get(fill.mint);
        heldInfo.set(fill.mint, {
          entrySlot: slot,
          peakPrice: track !== undefined ? track.lastPrice : 0,
          desperation: false,
        });
      }
    } else {
      if (boughtMints.has(fill.mint)) completedMints.add(fill.mint);
      if (!state.positions.has(fill.mint)) {
        heldInfo.delete(fill.mint);
        cooldownUntil.set(fill.mint, slot + 600);
      }
    }
  }
}

/** Fold this slot's create/trade events into the per-mint tracks. */
function learnFromEvents(batch: Batch, slot: number): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const track = trackFor(event.mint, slot);
      track.lastPrice = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      track.lastSlot = slot;
    } else if (event.event === 'TradeEvent') {
      const track = trackFor(event.mint, slot);
      // Flow memory halves every 200 slots: recent flow dominates.
      const decay = Math.pow(0.5, Math.max(0, slot - track.flowSlot) / 200);
      track.buyFlow *= decay;
      track.sellFlow *= decay;
      track.flowSlot = slot;
      const amount = Number(BigInt(event.quote_amount));
      if (event.is_buy) {
        track.buyFlow += amount;
        if (track.buyers.size < 300) track.buyers.add(event.user);
      } else {
        track.sellFlow += amount;
      }
      track.trades++;
      track.lastSlot = slot;
      track.lastPrice = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      const newest = track.samples[track.samples.length - 1];
      const sampleDue =
        track.lastPrice > 0 &&
        (newest === undefined || slot - newest.slot >= SAMPLE_GAP);
      if (sampleDue) {
        track.samples.push({ slot, price: track.lastPrice });
        if (track.samples.length > SAMPLE_CAP) track.samples.shift();
      }
    }
  }
}

/** Refresh held coins from curve marks even on slots they did not trade. */
function refreshHeldMarks(state: BotState, slot: number): void {
  for (const mint of state.positions.keys()) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = curvePrice(
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    if (price > 0) trackFor(mint, slot).lastPrice = price;
  }
}

interface ExitContext {
  elapsed: number;
  heldSlots: number;
  gain: number;
  peakGain: number;
  price: number;
  peakPrice: number;
  realQuoteSol: number;
  shortMomentum: number | null;
  buyShare: number;
  desperation: boolean;
}

/**
 * Every exit reason, named. The flatten and liquidity-drain guards
 * apply to all positions; desperation positions use fast +/-12% or
 * 400-slot rules instead of the conviction exits below them.
 */
function shouldExit(ctx: ExitContext): boolean {
  const flattenBeforeEnd = ctx.elapsed > WINDOW_SLOTS - FLATTEN_LEAD;
  const liquidityDrained = ctx.realQuoteSol < 0.6 && ctx.gain < 0.1;
  if (flattenBeforeEnd || liquidityDrained) return true;
  if (ctx.desperation) {
    return ctx.gain >= 0.12 || ctx.gain <= -0.12 || ctx.heldSlots >= 400;
  }
  const takeProfit = ctx.gain >= 0.45; // bank a completed run
  const trailingStop =
    ctx.peakGain >= 0.25 && ctx.price <= ctx.peakPrice * 0.82;
  const hardStopLoss = ctx.gain <= -0.18;
  const momentumFlip =
    ctx.gain >= 0.08 &&
    ctx.shortMomentum !== null &&
    ctx.shortMomentum <= -0.08;
  const hardTimeStop = ctx.heldSlots >= 7_500; // about 50 minutes
  const slowRecycle = ctx.heldSlots >= 3_600 && ctx.gain < 0.2;
  const deadMoney =
    ctx.heldSlots >= 1_800 && ctx.gain < 0.03 && ctx.buyShare < 0.5;
  return (
    takeProfit ||
    trailingStop ||
    hardStopLoss ||
    momentumFlip ||
    hardTimeStop ||
    slowRecycle ||
    deadMoney
  );
}

/** Exits run before entries: they free capital and position slots. */
function exitOrders(
  state: BotState,
  slot: number,
  elapsed: number,
  pendingSell: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
    const price = curvePrice(
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    if (price <= 0 || holding.token_amount <= 0n) continue;

    let info = heldInfo.get(mint);
    if (info === undefined) {
      info = { entrySlot: slot, peakPrice: price, desperation: false };
      heldInfo.set(mint, info);
    }
    if (price > info.peakPrice) info.peakPrice = price;

    const entryPrice =
      Number(holding.cost_lamports) / Number(holding.token_amount);
    const track = tracks.get(mint);
    const exit = shouldExit({
      elapsed,
      heldSlots: slot - info.entrySlot,
      gain: entryPrice > 0 ? price / entryPrice - 1 : 0,
      peakGain: entryPrice > 0 ? info.peakPrice / entryPrice - 1 : 0,
      price,
      peakPrice: info.peakPrice,
      realQuoteSol: Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL,
      shortMomentum: track !== undefined ? momentumOver(track, slot, 150) : null,
      buyShare: track !== undefined ? buyShareOf(track) : 0.5,
      desperation: info.desperation,
    });
    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1800,
      });
      pendingSell.add(mint);
    }
  }
  return orders;
}

/** Cash plus marked positions, in SOL, for the drawdown guardrail. */
function equitySol(state: BotState): number {
  let equity = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve !== undefined) {
      equity +=
        Number(holding.token_amount) *
        curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
  }
  return equity / LAMPORTS_PER_SOL;
}

interface EntryFilters {
  desperation: boolean;
  realMinSol: number;
  midMomentumMin: number;
  shortMomentumMin: number;
  buyShareMin: number;
  flowMinLamports: number;
  maxPeakDrawdown: number;
  minTrades: number;
  cooldownSlots: number;
}

/**
 * Filter set for this slot. Urgency measures how far the completed
 * round-trip pace is behind the roughly 28-coin schedule a six-hour
 * window supports; desperation is the late-window fallback that trades
 * tiny size on almost any live curve rather than finishing unranked.
 */
function entryFilters(elapsed: number, openCount: number): EntryFilters {
  const expected = 28 * Math.min(1, elapsed / 40_000);
  const progress = completedMints.size + openCount;
  let urgency = Math.min(1, Math.max(0, (expected - progress) / 6));
  if (elapsed > 32_000 && completedMints.size < 20) {
    urgency = Math.max(urgency, 0.7);
  }
  const desperation = elapsed > 40_000 && progress < 20;
  return {
    desperation,
    realMinSol: desperation ? 1.1 : blend(2.0, 1.15, urgency),
    midMomentumMin: desperation ? -0.15 : blend(0.18, 0.0, urgency),
    shortMomentumMin: desperation ? -0.12 : blend(-0.03, -0.08, urgency),
    buyShareMin: desperation ? 0.45 : blend(0.62, 0.5, urgency),
    flowMinLamports:
      (desperation ? 0.03 : blend(0.15, 0.03, urgency)) * LAMPORTS_PER_SOL,
    maxPeakDrawdown: desperation ? 0.4 : blend(0.18, 0.3, urgency),
    minTrades: desperation ? 2 : urgency > 0.5 ? 3 : 6,
    cooldownSlots: urgency > 0.7 ? 150 : 600,
  };
}

interface Candidate {
  mint: string;
  score: number;
  sizeLamports: bigint;
}

/**
 * Score one curve as a possible entry, or return null when any filter
 * rejects it. Momentum leads the score, then buy-share, flow size and
 * buyer breadth, penalised by distance below the recent peak; every
 * term is capped so one vertical coin cannot dominate position size.
 */
function scoreCandidate(
  state: BotState,
  mint: string,
  slot: number,
  filters: EntryFilters,
  equity: number,
): Candidate | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;

  const until = cooldownUntil.get(mint);
  if (until !== undefined && slot < until - (600 - filters.cooldownSlots)) {
    return null;
  }

  // Liquidity band: thinner than realMinSol cannot be exited cleanly
  // after fees; above 35 SOL the curve is nearly graduated and the
  // remaining upside no longer pays for the entry friction.
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
  if (realSol < filters.realMinSol || realSol > 35) return null;

  const track = tracks.get(mint);
  if (track === undefined) return null;
  if (track.trades < filters.minTrades || track.lastPrice <= 0) return null;
  if (slot - track.lastSlot > 300) return null; // stale mark, not live
  if (curve.created_slot !== null && slot - curve.created_slot > 22_000) {
    return null; // too old: its move is no longer a young-curve move
  }

  // Flow must clear the urgency-scaled floor and be buy-dominated:
  // join a move other buyers are paying for, never start one alone.
  if (track.buyFlow < filters.flowMinLamports) return null;
  const buyShare = buyShareOf(track);
  if (buyShare < filters.buyShareMin) return null;

  // The 750-slot move must be positive (or only mildly negative once
  // filters loosen) and the 150-slot move must not be rolling over.
  const midMomentum = momentumOver(track, slot, 750);
  const shortMomentum = momentumOver(track, slot, 150);
  if (midMomentum === null || midMomentum < filters.midMomentumMin) return null;
  if (shortMomentum !== null && shortMomentum < filters.shortMomentumMin) {
    return null;
  }

  // Far below the 1,500-slot high means dumping; buying that dip on a
  // bonding curve usually just provides exit liquidity to earlier
  // holders, so peak distance is both a filter and a score penalty.
  const peak = trailingPeak(track, slot, 1_500);
  const peakDrawdown = peak > 0 ? 1 - track.lastPrice / peak : 0;
  if (peakDrawdown > filters.maxPeakDrawdown) return null;

  // The 1%-of-reserve buy cap must still allow a guardrail-sized
  // round trip, otherwise the coin can never count toward the 20.
  const cap = state.maxBuyLamports(mint);
  if (cap < BigInt(Math.floor(MIN_ROUND_TRIP_LAMPORTS))) return null;

  // Repeat trades must not starve the distinct-coin guardrail.
  if (completedMints.size < 24 && completedMints.has(mint)) return null;

  const score =
    Math.min(midMomentum, 1) * 0.45 +
    buyShare * 0.25 +
    Math.min(track.buyFlow / LAMPORTS_PER_SOL, 1) * 0.2 +
    Math.min(track.buyers.size / 40, 1) * 0.1 -
    peakDrawdown * 0.5;

  let targetSol = filters.desperation
    ? 0.015
    : 0.03 + 0.1 * Math.max(0, score);
  if (equity < 7) targetSol *= 0.5; // down on the day: halve conviction
  const target = Math.min(
    targetSol * LAMPORTS_PER_SOL,
    Number(cap) * 0.98,
    Number(state.freeCashLamports()) * 0.3,
  );
  if (target < MIN_ROUND_TRIP_LAMPORTS) return null;
  return { mint, score, sizeLamports: BigInt(Math.floor(target)) };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const elapsed = slot - firstSlot;
  batchesSeen++;

  learnFromFills(state, batch, slot);
  learnFromEvents(batch, slot);
  refreshHeldMarks(state, slot);

  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell') pendingSell.add(pending.order.mint);
    else pendingBuy.add(pending.order.mint);
  }

  const orders = exitOrders(state, slot, elapsed, pendingSell);

  const maxOpen = state.hello.caps.max_open_positions;
  const freeSlots = maxOpen - state.committedPositionCount();
  const orderCap = state.hello.caps.max_orders_per_batch;
  const equity = equitySol(state);
  const filters = entryFilters(elapsed, state.positions.size);

  const canOpen =
    freeSlots > 0 &&
    orders.length < orderCap &&
    elapsed < WINDOW_SLOTS - FLATTEN_LEAD;
  // Near the 50% drawdown line, stop opening conviction positions;
  // only tiny desperation round trips may continue from there.
  if (canOpen && (equity >= 5.4 || filters.desperation)) {
    const candidates: Candidate[] = [];
    for (const mint of state.curves.keys()) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const candidate = scoreCandidate(state, mint, slot, filters, equity);
      if (candidate !== null) candidates.push(candidate);
    }
    candidates.sort(
      (a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1),
    );
    let placed = 0;
    for (const candidate of candidates) {
      if (placed >= freeSlots || orders.length >= orderCap) break;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.sizeLamports,
        max_slippage_bps: 1200,
      });
      heldInfo.set(candidate.mint, {
        entrySlot: slot,
        peakPrice: 0,
        desperation: filters.desperation,
      });
      placed++;
    }
  }

  // Prune stale tracks occasionally so a six-hour run stays light.
  if (batchesSeen % 2_000 === 0) {
    for (const [mint, track] of tracks) {
      if (slot - track.lastSlot > 20_000 && !state.positions.has(mint)) {
        tracks.delete(mint);
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
