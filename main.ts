// Core + Slice: a guardrail-aware BTC scalp bot for btc-race-4h-20261201-1000.
//
// The idea, in one paragraph: on 1-minute cbBTC bars there is no reliable
// short-horizon signal. Backtests on the frozen 24h dev window show every
// signal family (dip-bounce, EMA cross, mean reversion, breakout, momentum
// continuation) losing money BEFORE costs, with a mean gross return around
// -10 bps per round trip, while simply being long earns the window's drift
// (+2.9% over the dev window: buy-and-hold makes +$25.32). A round trip costs
// ~12 bps fixed (4 bps fee + 2 bps slippage per side) plus price impact, so
// frequent full-size scalping can only lose. The winning shape is therefore:
// hold a big core long to capture the drift, and rotate a small $150 slice
// purely to clear the 20-trades-per-4h guardrail at the lowest possible cost
// per trip (smallest size = smallest impact, ~15 bps all-in per round trip).
// The slice sells on +25 bps or after 10 bars and rebuys on a 40 bps dip or
// after 8 bars, so even a perfectly flat 4h block still produces ~28 trades
// (measured on a synthetic flat market) while the core keeps ~85% exposure.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends hello once, then one
// batch per minute (each with the bar that just closed, the fills of the
// orders sent on the previous batch, and the account), then done. Every order
// decided on a batch fills at the NEXT bar's open, so the bot tracks fills
// from the next batch before deciding anything new. All signal math is done
// in integer price units (no floats, no clock, no randomness), so two runs on
// the same bars produce byte-identical orders.
//
// Backtest (offline replay of the dev window with the kit's exact fill model,
// validated against grade-local buy-and-hold: +$25.315 vs +$25.32):
//   dev net PnL +$8.61, 168 trades, max drawdown 3.6%,
//   min trades in any cold-start 4h block 28, rolling 4h minimum 26,
//   worst 4h block -$9.50, mean round-trip gross -2.7 bps (net -$0.15/trip).

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Core long: bought once on the first bar, held to the end of the window. */
const CORE_USDC = 850_000_000n; // $850 in micro-USDC
/** Slice: the rotating portion. $150 keeps impact ~2 bps/side and the
 *  per-trip cost near the ~15 bps floor, while staying far above the $100
 *  minimum buy even after many losing trips decay its cash. */
const SLICE_USDC = 150_000_000n; // $150 in micro-USDC
const MIN_NOTIONAL = 100_000_000n; // $100: the harness's minimum buy
/** Take profit on the slice, in bps of its fill price. */
const TAKE_PROFIT_BPS = 25n;
/** Stop loss on the slice, in bps. 1% is effectively off at 1-minute
 *  horizons (the 10-bar time exit caps losses first); tight stops were
 *  measured to lock in losses on this data. */
const STOP_LOSS_BPS = 100n;
/** Time exit: sell the slice this many bars after its buy was decided. */
const MAX_HOLD_BARS = 10;
/** Rebuy the slice when the close is this far below the last sell fill. */
const REBUY_DIP_BPS = 40n;
/** ...or at the latest this many bars after the sell was decided, so the
 *  trade count never depends on a dip arriving. */
const REBUY_AFTER_BARS = 8;
/** Bars to wait after a sell before a rebuy can be decided. */
const REBUY_COOLDOWN_BARS = 1;
/** Slippage cap on every order: 3% past the latest close. 1-minute moves
 *  on the dev window peak near 0.5%, so normal fills are never rejected. */
const MAX_SLIPPAGE_BPS = 300;

const BPS = 10_000n;

/** True when close is at least `bps` above entry (integer price units). */
function upByBps(close: bigint, entry: bigint, bps: bigint): boolean {
  return close * BPS >= entry * (BPS + bps);
}

/** True when close is at least `bps` below entry (integer price units). */
function downByBps(close: bigint, entry: bigint, bps: bigint): boolean {
  return close * BPS <= entry * (BPS - bps);
}

// --- run state (all of it driven by hello/batch, never by the clock) ---
// Declared before runBars: the batch callback reads them on the first bar.
let pendingCore: string | null = null;
let coreBought = false;
let pendingSliceBuy: string | null = null;
let pendingSliceBuySeq = 0;
let pendingSliceSell: string | null = null;
let pendingSliceSellSeq = 0;
let sliceHeld = false;
let sliceEntry = 0n;
let sliceQty = 0n;
let sliceBar = 0;
let lastSell = 0n;
let sellBar = -1_000_000;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const close = state.close(SYMBOL);
    if (close === null || state.warmingUp) return [];

    // First, fold in the fills of the orders this bot sent on the previous
    // batch. Nothing is treated as held or sold until its fill confirms it,
    // so a rejected order is simply retried on the next bar.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status !== 'filled') {
        if (fill.client_id === pendingCore) pendingCore = null;
        if (fill.client_id === pendingSliceBuy) pendingSliceBuy = null;
        if (fill.client_id === pendingSliceSell) pendingSliceSell = null;
        continue;
      }
      if (fill.client_id === pendingCore) {
        pendingCore = null;
        coreBought = true;
      } else if (fill.client_id === pendingSliceBuy) {
        pendingSliceBuy = null;
        sliceHeld = true;
        sliceEntry = BigInt(fill.price);
        sliceQty = BigInt(fill.qty);
        // Timing uses the batch seq the buy was DECIDED on (recorded when
        // the order was sent): fill.decided_bar is the bar's close time in
        // ms, not a batch count, so it must never be used for bar arithmetic.
        sliceBar = pendingSliceBuySeq;
      } else if (fill.client_id === pendingSliceSell) {
        pendingSliceSell = null;
        sliceHeld = false;
        sliceQty = 0n;
        lastSell = BigInt(fill.price);
        sellBar = pendingSliceSellSeq;
      }
    }

    // The core goes in on the very first bar: no warm-up, no signal, just
    // the drift. One position, one order, then the slice does the churning.
    if (!coreBought && pendingCore === null) {
      const notional = state.cash < CORE_USDC ? state.cash : CORE_USDC;
      if (notional >= MIN_NOTIONAL) {
        const order: BuyInput = {
          side: 'buy', symbol: SYMBOL,
          notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        pendingCore = state.clientId();
        return [{ ...order, client_id: pendingCore }];
      }
      return [];
    }
    if (pendingCore !== null) return []; // core buy in flight; wait a bar.

    // The slice is held: sell it on take-profit, on the stop, or on the
    // time exit. The sell must stay above the $100 minimum at the close;
    // it always does (the slice is ~$150 and exits within 10 bars), but if
    // it ever did not, holding is safer than liquidating the core to empty.
    if (sliceHeld && pendingSliceSell === null) {
      const held = upByBps(close, sliceEntry, TAKE_PROFIT_BPS)
        || downByBps(close, sliceEntry, STOP_LOSS_BPS)
        || state.seq - sliceBar >= MAX_HOLD_BARS;
      if (held && sliceQty > 0n && state.value(SYMBOL, sliceQty, close) >= MIN_NOTIONAL) {
        const order: SellInput = {
          side: 'sell', symbol: SYMBOL,
          qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        pendingSliceSell = state.clientId();
        pendingSliceSellSeq = state.seq;
        return [{ ...order, client_id: pendingSliceSell }];
      }
      return [];
    }
    if (pendingSliceSell !== null) return []; // slice sell in flight.

    // The slice is in cash: rebuy it. The first slice buy follows the core
    // immediately; later ones wait for a dip below the last sell fill, or
    // for the rebuy timer, whichever comes first, so rotations keep coming
    // even in a flat market where no dip ever arrives.
    if (!sliceHeld && pendingSliceBuy === null && coreBought) {
      const firstBuy = lastSell === 0n;
      const cooled = state.seq - sellBar >= REBUY_COOLDOWN_BARS;
      const dipped = lastSell > 0n && downByBps(close, lastSell, REBUY_DIP_BPS);
      const timedOut = lastSell > 0n && state.seq - sellBar >= REBUY_AFTER_BARS;
      if (firstBuy || (cooled && (dipped || timedOut))) {
        const notional = state.cash < SLICE_USDC ? state.cash : SLICE_USDC;
        if (notional >= MIN_NOTIONAL) {
          const order: BuyInput = {
            side: 'buy', symbol: SYMBOL,
            notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS,
          };
          pendingSliceBuy = state.clientId();
          pendingSliceBuySeq = state.seq;
          return [{ ...order, client_id: pendingSliceBuy }];
        }
      }
    }
    return [];
  },
});
