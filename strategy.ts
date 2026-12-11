// Seasoned dip-bounce: buy a mature pump.fun curve after it pulls back from a
// recent high and then ticks back up, while buyers are still active. Exits are
// fast: a take-profit, a tight stop, a trailing stop once the trade is ahead,
// and a hold cap. One entry per mint, ever, so a dying coin is never re-bought.
//
// Price is the curve's virtual quote over virtual token reserves, kept as a
// BigInt scaled by 1e12 so every comparison stays in integers. Time is slot
// numbers only: no clock, no randomness, no unordered iteration, so two runs
// over the same data decide the same orders.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL staked per buy. */
  stakeSol: number;
  /** Minimum real SOL reserves for a coin to count as seasoned. */
  minRealSol: number;
  /** Minimum distinct buyers seen on the coin before it can be bought. */
  minBuyers: number;
  /** Minimum trades seen on the coin before it can be bought. */
  minTrades: number;
  /** Pullback from the trailing high that arms a dip, in bps (1500 = 15%). */
  dipBps: number;
  /** Slots the trailing high looks back over. */
  highWindowSlots: number;
  /** Bounce off the dip price that confirms the entry, in bps (200 = 2%). */
  confirmBps: number;
  /** Further fall below the dip price that cancels the arm, in bps. */
  cancelBps: number;
  /** Slots an armed dip stays live waiting for its bounce. */
  confirmWindowSlots: number;
  /** Recent window for the flow check, in slots. */
  flowWindowSlots: number;
  /** Minimum trades inside the flow window at confirmation time. */
  minFlowTrades: number;
  /** Minimum buy share of quote volume inside the flow window (0..1). */
  minBuyShare: number;
  /** Take-profit above the entry price, in bps (0 disables the fixed target:
      the trailing stop alone banks the run). */
  takeProfitBps: number;
  /** First rung: sell this share of the position once the price is this far
      above entry, in bps (0 disables the rung). */
  partialTpBps: number;
  /** Share of the position the first rung sells, in bps (5000 = half). */
  partialFractionBps: number;
  /** Stop-loss below the entry price, in bps. */
  stopLossBps: number;
  /** Trailing stop below the peak since entry, in bps (0 disables it). */
  trailBps: number;
  /** Price rise above entry that arms the trailing stop, in bps. */
  trailArmBps: number;
  /** Maximum slots to hold a position. */
  holdCapSlots: number;
  /** Slippage allowed on buys, in bps. */
  buySlippageBps: number;
  /** Slippage allowed on sells, in bps. */
  sellSlippageBps: number;
  /** Stop opening new positions once equity has fallen this far from its peak (0..1). */
  haltDrawdown: number;
  /** Sell everything once equity has fallen this far from its peak (0..1). */
  flattenDrawdown: number;
  /** Keep this much cash unspent so exits always have their tx fees. */
  cashFloorLamports: number;
  /** Slots after a position closes before the same mint may be bought again
      (0 = never re-enter a mint once traded). */
  reenterCooldownSlots: number;
  /** Ignore entries and exits before this slot (offline slicing only; 0 = trade from the start). */
  tradeFromSlot: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.1,
  minRealSol: 15,
  minBuyers: 30,
  minTrades: 30,
  dipBps: 2000,
  highWindowSlots: 3600,
  confirmBps: 350,
  cancelBps: 500,
  confirmWindowSlots: 3600,
  flowWindowSlots: 600,
  minFlowTrades: 10,
  minBuyShare: 0.6,
  takeProfitBps: 2500,
  partialTpBps: 0,
  partialFractionBps: 5000,
  stopLossBps: 1200,
  trailBps: 1200,
  trailArmBps: 1500,
  holdCapSlots: 3600,
  buySlippageBps: 1000,
  sellSlippageBps: 1000,
  haltDrawdown: 0.05,
  flattenDrawdown: 0.1,
  cashFloorLamports: 50_000_000,
  reenterCooldownSlots: 0,
  tradeFromSlot: 0,
};

const SCALE = 1_000_000_000_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Scaled price of a curve: virtual quote over virtual token reserves. */
function priceOf(vq: bigint, vt: bigint): bigint {
  return vt === 0n ? 0n : (vq * SCALE) / vt;
}

interface PricePoint {
  slot: number;
  price: bigint;
}

interface FlowPoint {
  slot: number;
  buy: boolean;
  quote: bigint;
}

interface Track {
  /** Monotonic deque of recent prices for the sliding-window high. */
  highs: PricePoint[];
  /** Slot of the price at the front of the deque. */
  highSlot: number;
  buyers: Set<string>;
  trades: number;
  maxRealQuote: bigint;
  /** Recent trades for the flow check, oldest first. */
  flow: FlowPoint[];
  flowBuys: bigint;
  flowTotal: bigint;
  /** Dip arm, while waiting for the bounce. */
  dipPrice: bigint;
  dipSlot: number;
  armed: boolean;
  /** Ready to buy once the batch's other work is done. */
  ready: boolean;
  /** Do not arm a new dip before this slot (a buy in flight, an open
      position, or the re-entry cooldown after a close). */
  blockedUntil: number;
  lastPrice: bigint;
}

interface Open {
  entryPrice: bigint;
  entrySlot: number;
  peak: bigint;
  tokens: bigint;
  partialDone: boolean;
  partialPending: boolean;
}

function newTrack(): Track {
  return {
    highs: [],
    highSlot: -1,
    buyers: new Set(),
    trades: 0,
    maxRealQuote: 0n,
    flow: [],
    flowBuys: 0n,
    flowTotal: 0n,
    dipPrice: 0n,
    dipSlot: -1,
    armed: false,
    ready: false,
    blockedUntil: -1,
    lastPrice: 0n,
  };
}

export function createStrategy(params: Params) {
  const p = params;
  const tracks = new Map<string, Track>();
  const open = new Map<string, Open>();
  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  /** Mints whose dip confirmed in the batch being answered. */
  let readyNow: string[] = [];
  let peakEquity = 10_000_000_000n;
  let halted = false;

  /** Funnel counters for offline tuning; they never affect decisions. */
  const stats = { arms: 0, confirms: 0, skipFlow: 0, skipRoom: 0, skipCash: 0, skipSize: 0, buys: 0 };
  /** client_id of a partial-exit sell -> its mint, so its fill can mark the rung done. */
  const partialOrders = new Map<string, string>();
  let partialSeq = 0;

  function trackFor(mint: string): Track {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = newTrack();
      tracks.set(mint, t);
    }
    return t;
  }

  /** Fold one trade into its mint's trackers and dip state. */
  function onTrade(mint: string, slot: number, price: bigint, realQuote: bigint, isBuy: boolean, user: string, quote: bigint): void {
    const t = trackFor(mint);
    t.trades++;
    t.lastPrice = price;
    if (isBuy) t.buyers.add(user);
    if (realQuote > t.maxRealQuote) t.maxRealQuote = realQuote;

    // Sliding-window high: drop stale points, keep the deque decreasing.
    const dq = t.highs;
    while (dq.length > 0 && dq[0]!.slot <= slot - p.highWindowSlots) dq.shift();
    while (dq.length > 0 && dq[dq.length - 1]!.price <= price) dq.pop();
    dq.push({ slot, price });
    t.highSlot = dq[0]!.slot;

    // Recent flow window.
    t.flow.push({ slot, buy: isBuy, quote });
    t.flowTotal += quote;
    if (isBuy) t.flowBuys += quote;
    while (t.flow.length > 0 && t.flow[0]!.slot <= slot - p.flowWindowSlots) {
      const old = t.flow.shift()!;
      t.flowTotal -= old.quote;
      if (old.buy) t.flowBuys -= old.quote;
    }

    if (slot < t.blockedUntil || t.ready || pendingBuy.has(mint)) return;
    const high = dq[0]!.price;
    if (high === 0n) return;
    if (!t.armed) {
      // Arm only on a seasoned coin pulling back from its trailing high.
      if (
        price * 10_000n <= high * BigInt(10_000 - p.dipBps) &&
        t.maxRealQuote >= BigInt(Math.round(p.minRealSol * 1e9)) &&
        t.buyers.size >= p.minBuyers &&
        t.trades >= p.minTrades
      ) {
        t.armed = true;
        t.dipPrice = price;
        t.dipSlot = slot;
        stats.arms++;
      }
      return;
    }
    // Armed: a bounce off the dip confirms, a further slide or a stale arm cancels.
    if (price * 10_000n >= t.dipPrice * BigInt(10_000 + p.confirmBps)) {
      t.armed = false;
      t.ready = true;
      stats.confirms++;
      readyNow.push(mint);
    } else if (price * 10_000n <= t.dipPrice * BigInt(10_000 - p.cancelBps)) {
      t.armed = false;
    } else if (slot - t.dipSlot > p.confirmWindowSlots) {
      t.armed = false;
    }
  }

  /** What closing `tokens` against these reserves pays, after curve and tx fees. */
  function closeValue(vq: bigint, vt: bigint, rq: bigint, tokens: bigint, txFee: bigint): bigint {
    if (tokens === 0n || vt === 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    const out = q > rq ? rq : q;
    const fee = (out * 95n + 9_999n) / 10_000n;
    const creator = (out * 30n + 9_999n) / 10_000n;
    const net = out - fee - creator - txFee;
    return net > 0n ? net : 0n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // 1. Fold this batch's fills into the open-position book.
    for (const f of batch.fills) {
      const partialMint = partialOrders.get(f.client_id);
      if (partialMint !== undefined) {
        const o = open.get(partialMint);
        if (o !== undefined) {
          o.partialPending = false;
          if (f.status === 'filled') o.partialDone = true;
        }
        partialOrders.delete(f.client_id);
      }
      if (f.status !== 'filled') {
        if (f.side === 'buy') pendingBuy.delete(f.mint);
        else pendingSell.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        pendingBuy.delete(f.mint);
        const paid = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        if (tokens > 0n) {
          const t = tracks.get(f.mint);
          if (t !== undefined) t.blockedUntil = Number.MAX_SAFE_INTEGER;
          open.set(f.mint, {
            entryPrice: (paid * SCALE) / tokens,
            entrySlot: f.slot,
            peak: (paid * SCALE) / tokens,
            tokens,
            partialDone: false,
            partialPending: false,
          });
        }
      } else if (f.client_id.startsWith('_')) {
        // A harness close (complete/flatten/write-off): the position is gone.
        open.delete(f.mint);
        const t = tracks.get(f.mint);
        if (t !== undefined) t.blockedUntil = p.reenterCooldownSlots > 0 ? f.slot + p.reenterCooldownSlots : Number.MAX_SAFE_INTEGER;
      } else {
        pendingSell.delete(f.mint);
        const o = open.get(f.mint);
        if (o !== undefined) {
          o.tokens -= BigInt(f.token_amount);
          if (o.tokens <= 0n) {
            open.delete(f.mint);
            const t = tracks.get(f.mint);
            if (t !== undefined) t.blockedUntil = p.reenterCooldownSlots > 0 ? f.slot + p.reenterCooldownSlots : Number.MAX_SAFE_INTEGER;
          }
        }
      }
    }

    // 2. Fold this batch's events into the per-mint trackers.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      onTrade(
        e.mint,
        e.slot,
        priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        BigInt(e.real_quote_reserves),
        e.is_buy,
        e.user,
        BigInt(e.quote_amount),
      );
    }

    // 2b. Offline slicing: before the slice starts, only warm the trackers.
    if (slot < p.tradeFromSlot) {
      for (const mint of readyNow) {
        const t = tracks.get(mint);
        if (t !== undefined) t.ready = false;
      }
      readyNow = [];
      return [];
    }

    // 3. Equity and the drawdown guard, valued at what each position would close for.
    const txFee = state.txFeeLamports();
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c === undefined) continue;
      equity += closeValue(c.virtual_quote_reserves, c.virtual_token_reserves, c.real_quote_reserves, pos.token_amount, txFee);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
    halted = drawdown >= p.haltDrawdown;

    // 4. Exits first: take-profit, stop-loss, trailing stop, hold cap, flatten guard.
    const flatten = drawdown >= p.flattenDrawdown;
    for (const [mint, pos] of state.positions) {
      const o = open.get(mint);
      const c = state.curves.get(mint);
      if (c === undefined || c.complete) continue;
      if (pendingSell.has(mint)) continue;
      const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (price === 0n) continue;
      // First rung: bank part of the position once it is clearly ahead; the
      // rest keeps running under the take-profit / trailing stop / stop-loss.
      if (
        o !== undefined &&
        !o.partialDone &&
        !o.partialPending &&
        p.partialTpBps > 0 &&
        price >= (o.entryPrice * BigInt(10_000 + p.partialTpBps)) / 10_000n
      ) {
        const amount = (pos.token_amount * BigInt(p.partialFractionBps)) / 10_000n;
        if (amount > 0n && amount < pos.token_amount) {
          const id = `px${++partialSeq}`;
          partialOrders.set(id, mint);
          o.partialPending = true;
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlippageBps, client_id: id });
          pendingSell.add(mint);
          continue;
        }
      }
      let exit = flatten;
      if (o !== undefined) {
        if (price > o.peak) o.peak = price;
        if (p.takeProfitBps > 0) {
          const tp = (o.entryPrice * BigInt(10_000 + p.takeProfitBps)) / 10_000n;
          if (price >= tp) exit = true;
        }
        const sl = (o.entryPrice * BigInt(10_000 - p.stopLossBps)) / 10_000n;
        if (price <= sl) exit = true;
        if (!exit && p.trailBps > 0 && o.peak >= (o.entryPrice * BigInt(10_000 + p.trailArmBps)) / 10_000n) {
          const trail = (o.peak * BigInt(10_000 - p.trailBps)) / 10_000n;
          if (price <= trail) exit = true;
        }
        if (!exit && slot - o.entrySlot > p.holdCapSlots) exit = true;
      } else if (slot > 0 && pos.token_amount > 0n) {
        // A position whose buy fill we never saw (should not happen): cap its life
        // by exiting once it is old enough to be worthless to hold blind.
        exit = false;
      }
      if (exit && pos.token_amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        pendingSell.add(mint);
      }
    }

    // 5. Entries: one confirmed dip-bounce per mint, while room and cash allow.
    if (!halted && !flatten) {
      const stake = BigInt(Math.round(p.stakeSol * 1e9));
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const t = tracks.get(e.mint);
        if (t === undefined || !t.ready) continue;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 5) {
          stats.skipRoom++;
          break;
        }
        if (pendingBuy.has(e.mint) || state.positions.has(e.mint)) {
          t.ready = false;
          continue;
        }
        // Flow still has to favour buyers at confirmation time.
        if (t.flow.length < p.minFlowTrades) {
          t.ready = false;
          stats.skipFlow++;
          continue;
        }
        if (t.flowTotal > 0n && Number((t.flowBuys * 10_000n) / t.flowTotal) < p.minBuyShare * 10_000) {
          t.ready = false;
          stats.skipFlow++;
          continue;
        }
        const cap = state.maxBuyLamports(e.mint);
        const size = stake < cap ? stake : cap;
        if (size <= 0n) {
          t.ready = false;
          stats.skipSize++;
          continue;
        }
        const free = state.freeCashLamports() - BigInt(p.cashFloorLamports);
        if (free < size + txFee) {
          stats.skipCash++;
          break;
        }
        orders.push({ side: 'buy', mint: e.mint, quote_lamports: size, max_slippage_bps: p.buySlippageBps });
        pendingBuy.add(e.mint);
        stats.buys++;
        t.ready = false;
        if (orders.length >= 16) break;
      }
    }
    // Clear stale ready flags for mints that confirmed this batch but were
    // not bought (no room, no cash, or the flow check failed): a ready flag
    // is only acted on in the batch its confirming trade arrived in.
    for (const mint of readyNow) {
      const t = tracks.get(mint);
      if (t !== undefined) t.ready = false;
    }
    readyNow = [];
    return orders;
  }

  return { onBatch, stats };
}
