// One-Leg Rider — a conservative single-leg trend bot for the btc-race-24h
// bars replay (cbBTC vs USDC, 1-minute bars, long only, 1000 USDC start).
//
//   - History: every batch's close per universe symbol is appended to a
//     per-symbol array, warm-up batches included (their bars count).
//   - Entry (once, never before): the bot has never bought, the batch seq is
//     below NO_ENTRY_AFTER_SEQ, at least LOOKBACK_LONG bars of history exist,
//     and BOTH trailing returns meet their floors — the 120-bar return at
//     ENTRY_LONG_BPS (+1.00%) and the 30-bar return at ENTRY_SHORT_BPS
//     (+0.25%). Returns are computed on integer closes by bigint
//     cross-multiplication: (now - ref) * BPS >= bps * ref.
//   - Size: 98% of cash (CASH_FRACTION_NUM / CASH_FRACTION_DEN), capped by
//     state.weightRoom(symbol); below hello.fees.min_notional_quote_units it
//     does not buy and may try again on a later bar while the trends hold.
//   - Exit: while holding, the high-water mark of closes since entry is
//     tracked; a close at or below highWater * (1 - STOP_BPS / BPS), i.e. a
//     3.5% trailing stop, sells the entire position in one order.
//   - After that sell the bot is done: it never places another order for the
//     rest of the window. No re-entry, no cooldown, no second position. If
//     the entry never fires it places no orders at all.
//
// Deterministic: no wall clock, no randomness, no environment reads; every
// comparison stays in bigint.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_LONG = 120;
const ENTRY_LONG_BPS = 100n;
const LOOKBACK_SHORT = 30;
const ENTRY_SHORT_BPS = 25n;
const STOP_BPS = 350n;
const NO_ENTRY_AFTER_SEQ = 1380;
const CASH_FRACTION_NUM = 98n;
const CASH_FRACTION_DEN = 100n;
const MAX_SLIPPAGE_BPS = 10_000;

/** Closes seen so far per symbol, one entry per batch (warm-up included). */
const closes = new Map<string, bigint[]>();
/** The buy order has been sent: no second entry, ever. */
let bought = false;
/** The trailing stop has fired: no orders for the rest of the window. */
let exited = false;
/** Highest close seen since the buy was decided. */
let highWater = 0n;

/** The one symbol in the universe (cbBTC against USDC). */
function symbolOf(state: BarsState): string | null {
  return state.hello.symbols[0]?.symbol ?? null;
}

/** True when the trailing `lookback`-bar return is at least `minBps`, exactly. */
function returnAtLeastBps(history: readonly bigint[], lookback: number, minBps: bigint): boolean {
  const i = history.length - 1;
  const ref = i - lookback;
  if (ref < 0) return false;
  const now = history[i]!;
  const then = history[ref]!;
  if (then <= 0n) return false;
  return (now - then) * BPS >= minBps * then;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const history = closes.get(symbol) ?? [];
      history.push(close);
      closes.set(symbol, history);
    }
    if (state.warmingUp || exited) return [];
    const symbol = symbolOf(state);
    if (symbol === null) return [];
    const close = state.close(symbol);

    // Once bought, every new close can raise the high-water mark.
    if (bought && close !== null && close > highWater) highWater = close;

    const position = state.positions.get(symbol);
    if (position !== undefined) {
      if (close !== null && highWater > 0n) {
        const stop = (highWater * (BPS - STOP_BPS)) / BPS;
        if (close <= stop) {
          exited = true;
          return [{ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies OrderInput];
        }
      }
      return [];
    }

    // Bought but not yet filled (or the order was refused): never re-enter.
    if (bought) return [];
    if (batch.seq >= NO_ENTRY_AFTER_SEQ) return [];

    const history = closes.get(symbol) ?? [];
    if (history.length <= LOOKBACK_LONG) return [];
    if (!returnAtLeastBps(history, LOOKBACK_LONG, ENTRY_LONG_BPS)) return [];
    if (!returnAtLeastBps(history, LOOKBACK_SHORT, ENTRY_SHORT_BPS)) return [];
    if (close === null) return [];

    const cashSpend = (state.cash * CASH_FRACTION_NUM) / CASH_FRACTION_DEN;
    const room = state.weightRoom(symbol);
    const notional = cashSpend < room ? cashSpend : room;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];

    bought = true;
    highWater = close;
    return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies OrderInput];
  },
});
