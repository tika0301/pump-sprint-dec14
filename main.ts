// Pump.fun 6H Paper Sprint (Dec 14) bot — momentum breakout on young curves.
// Competition: u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2
//
// Protocol: agent-fun/replay/v2 via the vendored shim. After the hello
// message, each batch carries one slot of chain events; we answer with
// orders for that slot (they fill two slots later). Everything here is
// deterministic: no clock, no randomness, no network — the batch slot
// is the only clock, and ties break on the mint string.
//
// Why momentum: round-trip friction is ~2.5% in curve fees plus a fixed
// tx fee per order, and the size cap is 1% of a curve's real SOL
// reserve, so a position only pays when the coin keeps running after we
// enter. We therefore buy young curves that are already moving up on
// dominant buy flow, size into the cap in proportion to signal strength,
// and leave on take-profit, a trailing stop, a hard stop-loss, a
// momentum flip, or a time stop that recycles the position slot.
//
// Guardrail pressure: a paid place needs a >=0.01 SOL round trip on at
// least 20 distinct coins and max drawdown <= 50%. The bot tracks
// completed round trips from fills and progressively loosens its entry
// filters when the pace falls behind what a six-hour window (~54,000
// slots) allows, ending in a small-size desperation mode late in the
// window rather than finishing selective and unranked. Capital is
// 10 SOL, at most 5 open positions, no shorts, no leverage.
//
// This is the same momentum-breakout design the author ran in the
// earlier Dec 13 replay sprint, re-entered for the Dec 14 sprint with
// the competition identifiers updated; strategy parameters are kept
// unchanged rather than refitted to a dev window.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW_SLOTS = 54_000; // six hours at ~400 ms per slot
const MIN_ROUND_TRIP = 0.012 * SOL; // guardrail is 0.01 SOL; keep margin
const SAMPLE_EVERY = 25; // slots between price samples per mint
const MAX_SAMPLES = 90; // ~2,250 slots of sampled history

interface Track {
  firstSlot: number;
  lastSlot: number;
  lastPrice: number;
  samples: { slot: number; price: number }[];
  buyEma: number; // decayed buy volume, lamports
  sellEma: number; // decayed sell volume, lamports
  emaSlot: number;
  trades: number;
  buyers: Set<string>;
}

interface PosInfo {
  entrySlot: number;
  peakPrice: number;
  desperation: boolean;
}

const tracks = new Map<string, Track>();
const posInfo = new Map<string, PosInfo>();
const cooldownUntil = new Map<string, number>();
const boughtMints = new Set<string>();
const completedMints = new Set<string>();
let firstSlot: number | null = null;
let batchCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      firstSlot: slot,
      lastSlot: slot,
      lastPrice: 0,
      samples: [],
      buyEma: 0,
      sellEma: 0,
      emaSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
    };
    tracks.set(mint, t);
  }
  return t;
}

/** Price roughly `back` slots ago, or null when history is too short. */
function priceAgo(t: Track, slot: number, back: number): number | null {
  const target = slot - back;
  for (let i = t.samples.length - 1; i >= 0; i--) {
    if (t.samples[i].slot <= target) return t.samples[i].price;
  }
  // No sample that old: use the earliest one if it still spans half the
  // window, so a fast young coin is not invisible to the momentum test.
  const first = t.samples[0];
  if (first !== undefined && slot - first.slot >= back / 2) return first.price;
  return null;
}

function momentum(t: Track, slot: number, back: number): number | null {
  const past = priceAgo(t, slot, back);
  if (past === null || past <= 0 || t.lastPrice <= 0) return null;
  return t.lastPrice / past - 1;
}

/** Highest sampled price inside the last `back` slots. */
function recentPeak(t: Track, slot: number, back: number): number {
  let peak = t.lastPrice;
  for (let i = t.samples.length - 1; i >= 0; i--) {
    if (t.samples[i].slot < slot - back) break;
    if (t.samples[i].price > peak) peak = t.samples[i].price;
  }
  return peak;
}

function lerp(a: number, b: number, x: number): number {
  return a + (b - a) * x;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const elapsed = slot - firstSlot;
  batchCount++;

  // --- learn from fills: round trips completed, cooldowns, entries ---
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      if (!posInfo.has(f.mint)) {
        const t = tracks.get(f.mint);
        posInfo.set(f.mint, {
          entrySlot: slot,
          peakPrice: t !== undefined ? t.lastPrice : 0,
          desperation: false,
        });
      }
    } else {
      if (boughtMints.has(f.mint)) completedMints.add(f.mint);
      if (!state.positions.has(f.mint)) {
        posInfo.delete(f.mint);
        cooldownUntil.set(f.mint, slot + 600);
      }
    }
  }

  // --- fold this slot's events into per-mint tracks ---
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint, slot);
      t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.lastSlot = slot;
    } else if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint, slot);
      const decay = Math.pow(0.5, Math.max(0, slot - t.emaSlot) / 200);
      t.buyEma *= decay;
      t.sellEma *= decay;
      t.emaSlot = slot;
      const amount = Number(BigInt(e.quote_amount));
      if (e.is_buy) {
        t.buyEma += amount;
        if (t.buyers.size < 300) t.buyers.add(e.user);
      } else {
        t.sellEma += amount;
      }
      t.trades++;
      t.lastSlot = slot;
      t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const lastSample = t.samples[t.samples.length - 1];
      if (t.lastPrice > 0 && (lastSample === undefined || slot - lastSample.slot >= SAMPLE_EVERY)) {
        t.samples.push({ slot, price: t.lastPrice });
        if (t.samples.length > MAX_SAMPLES) t.samples.shift();
      }
    }
  }
  // Refresh held coins from marks even when they had no trade this slot.
  for (const mint of state.positions.keys()) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const t = trackFor(mint, slot);
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (p > 0) t.lastPrice = p;
  }

  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    else pendingBuy.add(p.order.mint);
  }

  // --- exits first: they free capital and position slots ---
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const t = tracks.get(mint);
    if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || holding.token_amount <= 0n) continue;
    let info = posInfo.get(mint);
    if (info === undefined) {
      info = { entrySlot: slot, peakPrice: price, desperation: false };
      posInfo.set(mint, info);
    }
    if (price > info.peakPrice) info.peakPrice = price;
    const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
    const gain = entryPrice > 0 ? price / entryPrice - 1 : 0;
    const peakGain = entryPrice > 0 ? info.peakPrice / entryPrice - 1 : 0;
    const held = slot - info.entrySlot;
    const momShort = t !== undefined ? momentum(t, slot, 150) : null;
    const buyShare =
      t !== undefined && t.buyEma + t.sellEma > 0 ? t.buyEma / (t.buyEma + t.sellEma) : 0.5;

    // Exit checks, named so each reason reads on its own. These are
    // the same thresholds as before, only spelled out: desperation
    // positions use their fast +/-12% / 400-slot rules instead of the
    // conviction exits, while the flatten and liquidity-drain guards
    // apply to every position regardless of how it was opened.
    const flattenBeforeEnd = elapsed > WINDOW_SLOTS - 1_500;
    const liquidityDrained =
      Number(curve.real_quote_reserves) < 0.6 * SOL && gain < 0.1;
    const desperationExit =
      info.desperation && (gain >= 0.12 || gain <= -0.12 || held >= 400);
    const takeProfit = !info.desperation && gain >= 0.45; // bank the run
    const trailingStop =
      !info.desperation && peakGain >= 0.25 && price <= info.peakPrice * 0.82;
    const hardStopLoss = !info.desperation && gain <= -0.18;
    const momentumFlip =
      !info.desperation && gain >= 0.08 && momShort !== null && momShort <= -0.08;
    const hardTimeStop = !info.desperation && held >= 7_500; // ~50 min
    const slowRecycle = !info.desperation && held >= 3_600 && gain < 0.2;
    const deadMoney =
      !info.desperation && held >= 1_800 && gain < 0.03 && buyShare < 0.5;
    const sell =
      flattenBeforeEnd ||
      liquidityDrained ||
      desperationExit ||
      takeProfit ||
      trailingStop ||
      hardStopLoss ||
      momentumFlip ||
      hardTimeStop ||
      slowRecycle ||
      deadMoney;

    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1800,
      });
      pendingSell.add(mint);
    }
  }

  // --- entries ---
  const maxOpen = state.hello.caps.max_open_positions;
  const freeSlots = maxOpen - state.committedPositionCount();
  const orderCap = state.hello.caps.max_orders_per_batch;

  // Equity estimate for the drawdown guardrail (max 50% from 10 SOL):
  // shrink size when down, and stop opening conviction positions when
  // close to the line — only tiny desperation round trips may continue.
  let equity = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve !== undefined) {
      equity += Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
  }
  const equitySol = equity / SOL;

  if (freeSlots > 0 && orders.length < orderCap && elapsed < WINDOW_SLOTS - 1_500) {
    // Guardrail pace: expect ~28 round trips spread over the window.
    const expected = 28 * Math.min(1, elapsed / 40_000);
    const progress = completedMints.size + state.positions.size;
    let urgency = Math.min(1, Math.max(0, (expected - progress) / 6));
    if (elapsed > 32_000 && completedMints.size < 20) urgency = Math.max(urgency, 0.7);
    const desperation = elapsed > 40_000 && progress < 20;
    if (equitySol < 5.4 && !desperation) return orders; // protect drawdown guardrail

    const realMin = desperation ? 1.1 : lerp(2.0, 1.15, urgency);
    const momMidMin = desperation ? -0.15 : lerp(0.18, 0.0, urgency);
    const momShortMin = desperation ? -0.12 : lerp(-0.03, -0.08, urgency);
    const buyShareMin = desperation ? 0.45 : lerp(0.62, 0.5, urgency);
    const flowMin = (desperation ? 0.03 : lerp(0.15, 0.03, urgency)) * SOL;
    const maxPeakDrawdown = desperation ? 0.4 : lerp(0.18, 0.3, urgency);
    const minTrades = desperation ? 2 : urgency > 0.5 ? 3 : 6;
    const cooldown = urgency > 0.7 ? 150 : 600;

    interface Candidate {
      mint: string;
      score: number;
      size: bigint;
    }
    const candidates: Candidate[] = [];
    const freeCash = state.freeCashLamports();

    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const until = cooldownUntil.get(mint);
      if (until !== undefined && slot < until - (600 - cooldown)) continue;
      // Liquidity band: below realMin the curve is too thin to exit
      // cleanly after fees; above 35 SOL it is nearly graduated and
      // the remaining upside no longer pays for the entry friction.
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const tooThin = realSol < realMin;
      const nearlyGraduated = realSol > 35;
      if (tooThin || nearlyGraduated) continue;

      // Activity: the coin must have traded enough, recently, and be
      // young enough that its move is still a curve move, not noise
      // on an old, abandoned mint.
      const t = tracks.get(mint);
      if (t === undefined) continue;
      if (t.trades < minTrades || t.lastPrice <= 0) continue;
      const stale = slot - t.lastSlot > 300;
      if (stale) continue; // no recent trade: the mark is not live
      const tooOld =
        curve.created_slot !== null && slot - curve.created_slot > 22_000;
      if (tooOld) continue;

      // Flow: decayed buy volume must clear the urgency-scaled floor
      // and dominate sell volume, so we join a move other buyers are
      // already paying for instead of trying to start one alone.
      if (t.buyEma < flowMin) continue;
      const totalFlow = Math.max(1, t.buyEma + t.sellEma);
      const buyShare = t.buyEma / totalFlow;
      if (buyShare < buyShareMin) continue;

      // Momentum: the 750-slot move must be positive (or only mildly
      // negative when urgency/desperation loosens the filters), and
      // the 150-slot move must not already be rolling over.
      const momMid = momentum(t, slot, 750);
      const momShort = momentum(t, slot, 150);
      if (momMid === null || momMid < momMidMin) continue;
      if (momShort !== null && momShort < momShortMin) continue;

      // Peak distance: a coin already far below its 1,500-slot high
      // is dumping; buying that dip on a bonding curve usually means
      // providing exit liquidity to earlier holders.
      const peak = recentPeak(t, slot, 1_500);
      const peakDrawdown = peak > 0 ? 1 - t.lastPrice / peak : 0;
      if (peakDrawdown > maxPeakDrawdown) continue;

      // Size feasibility: the 1%-of-reserve cap must still allow a
      // round trip above the 0.01 SOL guardrail minimum.
      const cap = state.maxBuyLamports(mint);
      if (cap < BigInt(Math.floor(MIN_ROUND_TRIP))) continue;

      // Score: momentum first, then buy-share, flow size, and buyer
      // breadth, penalised by distance from the recent peak. Every
      // term is capped so one vertical coin cannot dominate sizing.
      const momentumTerm = Math.min(momMid, 1) * 0.45;
      const buyShareTerm = buyShare * 0.25;
      const flowTerm = Math.min(t.buyEma / SOL, 1) * 0.2;
      const breadthTerm = Math.min(t.buyers.size / 40, 1) * 0.1;
      const peakPenalty = peakDrawdown * 0.5;
      const score =
        momentumTerm + buyShareTerm + flowTerm + breadthTerm - peakPenalty;
      // Never rebuy a completed mint until 24 distinct coins are banked,
      // so repeat trades cannot starve the 20-coin guardrail.
      if (completedMints.size < 24 && completedMints.has(mint)) continue;

      let target = desperation ? 0.015 * SOL : (0.03 + 0.1 * Math.max(0, score)) * SOL;
      if (equitySol < 7) target *= 0.5; // down on the day: halve conviction size
      target = Math.min(target, Number(cap) * 0.98, Number(freeCash) * 0.3);
      if (target < MIN_ROUND_TRIP) continue;
      candidates.push({ mint, score, size: BigInt(Math.floor(target)) });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let placed = 0;
    for (const c of candidates) {
      if (placed >= freeSlots || orders.length >= orderCap) break;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.size,
        max_slippage_bps: 1200,
      });
      posInfo.set(c.mint, { entrySlot: slot, peakPrice: 0, desperation });
      placed++;
    }
  }

  // Prune stale tracks occasionally so a six-hour run stays light.
  if (batchCount % 2_000 === 0) {
    for (const [mint, t] of tracks) {
      if (slot - t.lastSlot > 20_000 && !state.positions.has(mint)) tracks.delete(mint);
    }
  }

  return orders;
}

await runBot({ onBatch });
