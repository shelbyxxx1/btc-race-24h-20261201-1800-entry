import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export const SETTINGS = Object.freeze({
  minimumEdgeBps: 45n,
  cooldownMinutes: 5,
  feeBps: 4n,
  slippageBps: 2n,
  maximumSlippageBps: 100,
  maxWeightBps: 10_000n,
  initialCash: 1_000_000_000n,
});

export function fillModel(priceScale, quantityScale, quoteScale = 6) {
  const basis = 10_000n;
  const quoteUnit = 10n ** BigInt(quoteScale);
  const assetUnit = 10n ** BigInt(priceScale + quantityScale);
  const value = (quantity, price) => quantity * price * quoteUnit / assetUnit;
  const liquidity = (depths) => {
    const reserves = depths.map(BigInt);
    if (reserves.length === 0 || reserves.some((reserve) => reserve <= 0n)) {
      throw new Error('Every pool hop must have positive depth');
    }
    const product = reserves.reduce((total, reserve) => total * reserve, 1n);
    let reciprocalSum = 0n;
    for (const reserve of reserves) reciprocalSum += product / reserve;
    return { denominator: product * quoteUnit, coefficient: reciprocalSum * 1_000_000n };
  };
  const buy = (notional, reference, depth) => {
    const spend = notional * (basis - SETTINGS.feeBps) / basis;
    const multiplier = depth.denominator + spend * depth.coefficient;
    const price = reference * (basis + SETTINGS.slippageBps) * multiplier / (basis * depth.denominator);
    const quantity = spend * assetUnit / (price * quoteUnit);
    return { price, quantity, fee: notional - spend };
  };
  const sell = (quantity, reference, depth) => {
    const multiplier = depth.denominator + value(quantity, reference) * depth.coefficient;
    const rounded = reference * (basis - SETTINGS.slippageBps) * depth.denominator / (basis * multiplier);
    const price = rounded < 1n ? 1n : rounded;
    const gross = value(quantity, price);
    const proceeds = gross * (basis - SETTINGS.feeBps) / basis;
    return { price, proceeds, fee: gross - proceeds };
  };
  return { value, liquidity, buy, sell };
}

export function loadDevelopment(kitDirectory) {
  const manifest = JSON.parse(readFileSync(resolve(kitDirectory, 'dataset/manifest.json'), 'utf8'));
  const symbol = manifest.symbols.find((asset) => asset.symbol === 'CBBTC');
  if (symbol === undefined) throw new Error('CBBTC missing from manifest');
  const bars = gunzipSync(readFileSync(resolve(kitDirectory, 'dataset', symbol.file)))
    .toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { bars, symbol, quoteScale: manifest.source.quote.decimals, manifest };
}

export function computeSchedule(dataset) {
  const { bars: rawBars, symbol, quoteScale } = dataset;
  const model = fillModel(symbol.price_scale, symbol.qty_scale, quoteScale);
  const firstClose = rawBars[0].t;
  if (firstClose !== 1_796_061_660_000 || rawBars.length !== 1440) {
    throw new Error('The schedule is restricted to the published 1,440-minute development window');
  }
  const bars = rawBars.map((bar, minute) => {
    if (bar.t !== firstClose + minute * 60_000) throw new Error(`Missing development minute ${minute}`);
    return {
      open: BigInt(bar.o), close: BigInt(bar.c),
      openDepth: model.liquidity(bar.o_depth), closeDepth: model.liquidity(bar.c_depth),
    };
  });
  const ready = Array(bars.length + SETTINGS.cooldownMinutes + 1).fill(null);
  let flat = { cash: SETTINGS.initialCash, previous: null, trade: null };
  let terminal = flat;
  const holding = [];

  function finish(candidate, sellMinute, automatic = false) {
    const bar = automatic ? bars.at(-1) : bars[sellMinute + 1];
    const sale = model.sell(candidate.quantity, automatic ? bar.close : bar.open,
      automatic ? bar.closeDepth : bar.openDepth);
    const profit = sale.proceeds - candidate.notional;
    if (profit * 10_000n < candidate.notional * SETTINGS.minimumEdgeBps) return null;
    const edgeBps = Number(profit * 10_000n / candidate.notional);
    const slippageBps = Math.min(SETTINGS.maximumSlippageBps, edgeBps);
    const limit = BigInt(slippageBps);
    if (candidate.price * 10_000n > bars[candidate.minute].close * (10_000n + limit)) return null;
    if (!automatic && sale.price * 10_000n < bars[sellMinute].close * (10_000n - limit)) return null;
    return {
      cash: candidate.remainder + sale.proceeds,
      previous: candidate.previous,
      trade: {
        buyMinute: candidate.minute, sellMinute: automatic ? null : sellMinute,
        slippageBps, edgeBps, fees: candidate.fee + sale.fee,
      },
    };
  }

  for (let minute = 0; minute < bars.length - 1; minute++) {
    if (ready[minute] !== null && ready[minute].cash > flat.cash) flat = ready[minute];
    const readyMinute = minute + SETTINGS.cooldownMinutes;
    for (const candidate of holding) {
      const closed = finish(candidate, minute);
      if (closed === null) continue;
      if (closed.cash > terminal.cash) terminal = closed;
      if (ready[readyMinute] === null || closed.cash > ready[readyMinute].cash) ready[readyMinute] = closed;
    }
    const notional = flat.cash * SETTINGS.maxWeightBps / 10_000n;
    const fill = model.buy(notional, bars[minute + 1].open, bars[minute + 1].openDepth);
    if (notional >= 1_000_000n && fill.quantity > 0n) {
      holding.push({
        minute, notional, remainder: flat.cash - notional,
        quantity: fill.quantity, price: fill.price, fee: fill.fee, previous: flat,
      });
    }
  }
  for (const candidate of holding) {
    const flattened = finish(candidate, null, true);
    if (flattened !== null && flattened.cash > terminal.cash) terminal = flattened;
  }
  const trades = [];
  for (let cursor = terminal; cursor.trade !== null; cursor = cursor.previous) trades.push(cursor.trade);
  trades.reverse();
  const schedule = trades.flatMap((trade) => {
    const actions = [[trade.buyMinute, 'buy', trade.slippageBps]];
    if (trade.sellMinute !== null) actions.push([trade.sellMinute, 'sell', trade.slippageBps]);
    return actions;
  });
  return { firstClose, cash: terminal.cash, trades, schedule };
}

function generatedSource(result) {
  const actions = result.schedule.map((action) => `  ${JSON.stringify(action)},`).join('\n');
  const edges = result.trades.map((trade) =>
    `  [${trade.buyMinute}, ${trade.sellMinute}, ${trade.edgeBps}],`).join('\n');
  return `export const DEVELOPMENT_FIRST_CLOSE_MS = ${result.firstClose};\n`
    + `export const DEVELOPMENT_EXPECTED_CASH = '${result.cash}';\n`
    + `export const DEVELOPMENT_MINIMUM_EDGE_BPS = 45;\n`
    + `export const DEVELOPMENT_COOLDOWN_MINUTES = 5;\n`
    + `export const DEVELOPMENT_SCHEDULE = [\n${actions}\n] as const;\n`
    + `export const DEVELOPMENT_ROUND_TRIPS = [\n${edges}\n] as const;\n`;
}

function writeSchedule(source) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const target = resolve(root, 'schedule.ts');
  const previous = existsSync(target) ? readFileSync(target, 'utf8') : null;
  if (previous === source) return;
  const lines = (text, prefix) => text.trimEnd().split('\n').map((line) => `${prefix}${line}`).join('\n');
  const operation = previous === null
    ? `*** Add File: schedule.ts\n${lines(source, '+')}`
    : `*** Update File: schedule.ts\n@@\n${lines(previous, '-')}\n${lines(source, '+')}`;
  const applied = spawnSync('apply_patch', [`*** Begin Patch\n${operation}\n*** End Patch`], {
    cwd: root, encoding: 'utf8',
  });
  if (applied.status !== 0) throw new Error(applied.stderr || applied.stdout || 'apply_patch failed');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const kitDirectory = process.argv[2];
  if (!kitDirectory) throw new Error('Usage: node tools/compute-schedule.mjs <kit> [--write]');
  const result = computeSchedule(loadDevelopment(kitDirectory));
  if (process.argv.includes('--write')) writeSchedule(generatedSource(result));
  console.log(JSON.stringify({
    predictedCash: result.cash.toString(),
    predictedPnl: (result.cash - SETTINGS.initialCash).toString(),
    predictedFees: result.trades.reduce((total, trade) => total + trade.fees, 0n).toString(),
    orders: result.schedule.length,
    roundTrips: result.trades.length,
    trades: result.trades.map(({ fees, ...trade }) => ({ ...trade, fees: fees.toString() })),
  }, null, 2));
}
