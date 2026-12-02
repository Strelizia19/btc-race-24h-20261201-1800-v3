// Dip Hunter v3 — Late-Window Guard
//
// Long-only cbBTC/USDC bot for the make.fun agent-fun/bars-replay/v1 protocol.
// Idea: buy the dip — when the latest close has fallen at least 0.7% below the
// highest high of the last 90 one-minute bars — with the whole cash balance,
// then sell the whole position on the first of: +2.5% take-profit, -2% hard
// stop, or 240 bars held. The v3 twist: no new entry is opened in the last
// 300 bars of the window, so every trade keeps a full runway to reach its
// take-profit instead of being flattened by the end of the window.
//
// Everything is integer math on the harness's own units (prices as bigint
// strings at the symbol's price_scale, cash as micro-USDC), so every ratio
// below is scale-free. No network, no wall clock, no randomness, no file
// reads: the same batches always produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// How many recent bars supply the reference high for the dip test.
const LOOKBACK_BARS = 90;
// Entry: close at least this far (in basis points) below the 90-bar high.
const DIP_BPS = 70;
// Exit: take-profit and hard stop, in basis points from the fill price.
const TAKE_PROFIT_BPS = 250;
const STOP_LOSS_BPS = 200;
// Exit: longest a position may be held, in bars since the fill bar.
const MAX_HOLD_BARS = 240;
// The scored window is 1,440 bars; refuse new entries once this many bars
// or fewer remain, so a fresh trade is never cut short by the window end.
const WINDOW_BARS = 1440;
const LATE_GUARD_BARS = 300;
// Slippage headroom, in basis points from the latest close, for the fill at
// the next bar's open: the modelled 2 bps slippage plus the order's own pool
// impact on a full-size trade is roughly 10 bps, so 200 bps leaves ample
// room for the open to move while still rejecting absurd gaps. Sells get a
// wider band so a stop is not left stranded by a sharp down-gap.
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 500;
const BPS = 10_000n;

// The highs of the most recent bars, oldest first, capped at LOOKBACK_BARS.
const recentHighs: bigint[] = [];
// Fill price of the open position (same scale as a bar close), and the batch
// seq of the bar it filled on. Both are null / -1 while flat.
let entryPrice: bigint | null = null;
let entrySeq = -1;

function trackFill(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      entryPrice = BigInt(fill.price);
      entrySeq = batch.seq;
    } else {
      entryPrice = null;
      entrySeq = -1;
    }
  }
}

function pushHigh(high: bigint): void {
  recentHighs.push(high);
  if (recentHighs.length > LOOKBACK_BARS) recentHighs.shift();
}

function highestRecent(): bigint {
  let best = 0n;
  for (const h of recentHighs) if (h > best) best = h;
  return best;
}

async function main(): Promise<void> {
  await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // A minute with no CBBTC sample carries no bar: skip it entirely — no
    // order, no history update, no stale price treated as a fresh signal.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];

    // Fills of the previous batch's orders land in this batch; record them
    // before deciding anything on this bar.
    trackFill(batch);

    const close = BigInt(bar.c);
    // A corrupt bar with a non-positive close must not feed the dip test:
    // it would read as "dipped" against any positive peak and trigger a
    // spurious all-in buy. Skip it entirely instead.
    if (close <= 0n) return [];
    pushHigh(BigInt(bar.h));

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;

    if (heldQty > 0n) {
      // We hold a position. If its fill was never observed (it cannot happen
      // in a normal run, but stay safe), anchor the exits to this bar so the
      // position is managed from here instead of being sold at once.
      if (entryPrice === null) {
        entryPrice = close;
        entrySeq = batch.seq;
      }
      const entry = entryPrice;
      const heldBars = batch.seq - entrySeq;
      // Check in order: take-profit, then hard stop, then time-exit.
      const takeProfit = close * BPS >= entry * BigInt(BPS + BigInt(TAKE_PROFIT_BPS));
      const stoppedOut = close * BPS <= entry * BigInt(BPS - BigInt(STOP_LOSS_BPS));
      const timedOut = heldBars >= MAX_HOLD_BARS;
      if (takeProfit || stoppedOut || timedOut) {
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: SELL_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: a stale entry record must not survive a position that is gone.
    entryPrice = null;
    entrySeq = -1;

    // Warm-up batches build history only; orders on them are rejected.
    if (state.warmingUp) return [];

    // Late-window guard: only open when more than LATE_GUARD_BARS bars of
    // the scored window remain after this one.
    const scoredIndex = batch.seq - state.warmupBars;
    const barsLeft = WINDOW_BARS - scoredIndex - 1;
    if (barsLeft <= LATE_GUARD_BARS) return [];

    // Need a full lookback before the first dip test.
    if (recentHighs.length < LOOKBACK_BARS) return [];

    // Dip test: latest close at least DIP_BPS below the 90-bar high.
    const peak = highestRecent();
    if (peak <= 0n) return [];
    const dipped = close * BPS <= peak * BigInt(BPS - BigInt(DIP_BPS));
    if (!dipped) return [];

    // All-in with everything held as cash. The harness rejects a buy under
    // the 1 USDC minimum, so skip when the balance is dust.
    const cash = state.cash;
    if (cash < 1_000_000n) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: BUY_SLIPPAGE_BPS }];
  },
  });
}

void main();
