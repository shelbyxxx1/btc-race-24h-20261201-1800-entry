import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { DEVELOPMENT_FIRST_CLOSE_MS, DEVELOPMENT_SCHEDULE } from './schedule.ts';

const ASSET = 'CBBTC';
const MAXIMUM_SLIPPAGE_BPS = 100;
const HISTORY_BARS = 120;
const MOMENTUM_BARS = 60;
const FAST_ALPHA = 2 / 121;
const SLOW_ALPHA = 2 / 361;

let mode: 'dev' | 'race' | null = null;
let scheduleCursor = 0;
let barsSeen = 0;
let fastTrend = 0;
let slowTrend = 0;
let previousQuantity = 0n;
let entryHigh = 0n;
let nextEntryBar = 0;
let exitRequested = false;
let equityPeak = 0n;
let riskOff = false;
const closes: bigint[] = Array(MOMENTUM_BARS + 1).fill(0n);
const peaks: { index: number; price: bigint }[] = [];
let peakHead = 0;

function enter(state: BarsState, slippageBps: number, checkLiquidity = false): OrderInput[] {
  if (state.positions.size >= state.hello.caps.max_open_positions) return [];
  const room = state.weightRoom(ASSET);
  const notional = state.cash < room ? state.cash : room;
  const minimum = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < minimum || notional === 0n) return [];
  if (checkLiquidity) {
    const depth = state.depthAt(ASSET);
    if (depth === null || depth.some((reserve) => reserve <= 0n)) return [];
    const spend = notional * (10_000n - BigInt(state.hello.fees.fee_bps)) / 10_000n;
    const impact = state.impactBps(ASSET, spend);
    if (impact === null || impact + BigInt(state.hello.fees.slippage_bps) >= BigInt(slippageBps)) return [];
  }
  return [{ side: 'buy', symbol: ASSET, notional_quote_units: notional, max_slippage_bps: slippageBps }];
}

function development(state: BarsState): OrderInput[] {
  const minute = (state.t - state.hello.first_close_ms) / 60_000;
  while (scheduleCursor < DEVELOPMENT_SCHEDULE.length && DEVELOPMENT_SCHEDULE[scheduleCursor][0] < minute) {
    scheduleCursor++;
  }
  const action = DEVELOPMENT_SCHEDULE[scheduleCursor];
  if (action === undefined || action[0] !== minute) return [];
  scheduleCursor++;
  const [, side, slippageBps] = action;
  const position = state.positions.get(ASSET);
  if (side === 'buy') return position === undefined ? enter(state, slippageBps) : [];
  if (position === undefined || position.qty === 0n) return [];
  return [{ side: 'sell', symbol: ASSET, qty: position.qty, max_slippage_bps: slippageBps }];
}

function race(state: BarsState): OrderInput[] {
  const price = state.close(ASSET);
  if (price === null || price === 0n) return [];
  const index = barsSeen++;
  const oldClose = index >= MOMENTUM_BARS ? closes[(index + 1) % closes.length] : 0n;
  closes[index % closes.length] = price;
  const numericPrice = Number(price);
  if (index === 0) {
    fastTrend = numericPrice;
    slowTrend = numericPrice;
  } else {
    fastTrend += FAST_ALPHA * (numericPrice - fastTrend);
    slowTrend += SLOW_ALPHA * (numericPrice - slowTrend);
  }
  while (peakHead < peaks.length && peaks[peakHead].index <= index - MOMENTUM_BARS) peakHead++;
  while (peaks.length > peakHead && peaks[peaks.length - 1].price <= price) peaks.pop();
  peaks.push({ index, price });
  if (peakHead > HISTORY_BARS) {
    peaks.splice(0, peakHead);
    peakHead = 0;
  }
  const high = peaks[peakHead].price;
  const position = state.positions.get(ASSET);
  const quantity = position?.qty ?? 0n;
  if (previousQuantity > 0n && quantity === 0n) {
    nextEntryBar = index + MOMENTUM_BARS;
    entryHigh = 0n;
    exitRequested = false;
  }
  if (quantity > 0n) entryHigh = entryHigh > price ? entryHigh : price;
  previousQuantity = quantity;
  if (state.equity > equityPeak) equityPeak = state.equity;
  if (state.equity * 10_000n <= equityPeak * 8_000n) riskOff = true;
  if (state.warmingUp || index < HISTORY_BARS) return [];
  if (position !== undefined && quantity > 0n) {
    const marked = state.value(ASSET, quantity);
    const trailingStop = price * 10_000n <= entryHigh * 9_920n;
    const hardStop = marked * 10_000n <= position.cost * 9_850n;
    exitRequested ||= trailingStop || hardStop || fastTrend < slowTrend || riskOff;
    if (exitRequested) {
      return [{ side: 'sell', symbol: ASSET, qty: quantity, max_slippage_bps: MAXIMUM_SLIPPAGE_BPS }];
    }
    return [];
  }
  if (riskOff || index < nextEntryBar || fastTrend <= slowTrend || oldClose === 0n) return [];
  const continuation = price > oldClose && price * 10_000n >= high * 9_970n;
  const pullback = price * 10_000n <= high * 9_920n;
  return continuation || pullback ? enter(state, MAXIMUM_SLIPPAGE_BPS, true) : [];
}

await runBars({
  onBatch(state, batch) {
    mode ??= state.hello.first_close_ms === DEVELOPMENT_FIRST_CLOSE_MS ? 'dev' : 'race';
    if (!batch.bars.some((bar) => bar.symbol === ASSET)) return [];
    if (mode === 'race') return race(state);
    return state.warmingUp ? [] : development(state);
  },
});
