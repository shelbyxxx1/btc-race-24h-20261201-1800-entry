import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillModel, loadDevelopment } from '../tools/compute-schedule.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DAY_SHIFT = 7 * 24 * 60 * 60 * 1000;

export function schemaMatches(value, schema) {
  if (schema.oneOf && schema.oneOf.filter((option) => schemaMatches(value, option)).length !== 1) return false;
  if (schema.anyOf && !schema.anyOf.some((option) => schemaMatches(value, option))) return false;
  if ('const' in schema && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'null' && value !== null) return false;
  if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
  if (schema.type === 'integer' && !Number.isSafeInteger(value)) return false;
  if (schema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return false;
  if (schema.minimum !== undefined && value < schema.minimum) return false;
  if (schema.maximum !== undefined && value > schema.maximum) return false;
  if (schema.type === 'string') {
    if (typeof value !== 'string') return false;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return false;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return false;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return false;
    if (schema.minItems !== undefined && value.length < schema.minItems) return false;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    if (schema.items && !value.every((item) => schemaMatches(item, schema.items))) return false;
  }
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
    if (schema.additionalProperties === false && Object.keys(value).some((key) => !Object.hasOwn(schema.properties, key))) return false;
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key) && !schemaMatches(value[key], property)) return false;
    }
  }
  return true;
}

export function setup(kitDirectory, shift = DAY_SHIFT) {
  const data = loadDevelopment(kitDirectory);
  const wireBars = data.bars.map((bar) => ({
    symbol: 'CBBTC', t: bar.t + shift,
    o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v,
    o_depth: bar.o_depth, c_depth: bar.c_depth,
  }));
  const hello = {
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '3085207257362906057',
    symbols: [{
      symbol: 'CBBTC', mint: data.symbol.mint,
      price_scale: data.symbol.price_scale, qty_scale: data.symbol.qty_scale,
    }],
    capital: { quote: 'USDC', quote_scale: data.quoteScale, quote_units: '1000000000' },
    bar_interval: '1m', first_close_ms: wireBars[0].t,
    caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10000, shorts: false, leverage: false },
    fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '1000000' }, latency_bars: 1,
  };
  const schema = JSON.parse(readFileSync(resolve(kitDirectory, 'protocol.schema.json'), 'utf8'));
  return { hello, bars: wireBars, schema };
}

export async function replay(hello, bars, schema, options = {}) {
  const model = fillModel(hello.symbols[0].price_scale, hello.symbols[0].qty_scale, hello.capital.quote_scale);
  const child = spawn(options.command ?? process.execPath, options.args ?? ['main.ts'], {
    cwd: ROOT, env: {}, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  const exited = new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const fixture = [];
  const replies = [];
  const fills = [];
  const ids = new Set();
  let cash = BigInt(hello.capital.quote_units);
  let quantity = 0n;
  let cost = 0n;
  let fees = 0n;
  let latest = null;
  let pending = [];
  let reference = null;
  let peak = cash;
  let drawdown = 0;
  let entries = 0;
  let trades = 0;
  let rejected = 0;

  function account() {
    return {
      cash_quote_units: cash.toString(),
      positions: quantity > 0n ? [{ symbol: 'CBBTC', qty: quantity.toString(), cost_quote_units: cost.toString() }] : [],
      equity_quote_units: (cash + (latest === null ? 0n : model.value(quantity, BigInt(latest.c)))).toString(),
    };
  }

  function mark() {
    const equity = BigInt(account().equity_quote_units);
    if (equity > peak) peak = equity;
    const loss = Number(peak - equity) / Number(peak);
    if (loss > drawdown) drawdown = loss;
  }

  function send(message) {
    assert(schemaMatches(message, schema.$defs.harness_message), `Invalid harness message: ${JSON.stringify(message)}`);
    const line = JSON.stringify(message);
    fixture.push(line);
    child.stdin.write(`${line}\n`);
  }

  function settle(order, sequence, bar, terminal = false) {
    const fill = {
      client_id: order.client_id, symbol: 'CBBTC', side: order.side, status: 'rejected',
      reason: null, decided_bar: hello.first_close_ms + (sequence - 1) * 60_000,
      fill_bar: hello.first_close_ms + sequence * 60_000,
      price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0',
    };
    if (sequence - 1 < (hello.warmup_bars ?? 0)) fill.reason = 'warmup';
    else if (terminal) fill.reason = 'after_end';
    else if (bar === null) fill.reason = 'no_bar';
    if (fill.reason !== null) {
      rejected++;
      fills.push(fill);
      return fill;
    }
    const open = BigInt(bar.o);
    const depth = model.liquidity(bar.o_depth);
    const limit = BigInt(order.max_slippage_bps);
    if (order.side === 'buy') {
      const notional = BigInt(order.notional_quote_units);
      assert.equal(quantity, 0n, 'Entry must not add to an existing position');
      assert(notional <= cash, 'Entry spends cash not held at decision');
      const fillPrice = model.buy(notional, open, depth);
      if (fillPrice.price * 10_000n > reference * (10_000n + limit)) fill.reason = 'max_slippage';
      else {
        cash -= notional;
        quantity = fillPrice.quantity;
        cost = notional;
        fees += fillPrice.fee;
        entries++;
        Object.assign(fill, {
          status: 'filled', price: fillPrice.price.toString(), qty: quantity.toString(),
          notional_quote_units: notional.toString(), fee_quote_units: fillPrice.fee.toString(),
        });
      }
    } else {
      const sellQuantity = BigInt(order.qty);
      assert.equal(sellQuantity, quantity, 'Every exit must empty the position');
      const fillPrice = model.sell(sellQuantity, open, depth);
      if (fillPrice.price * 10_000n < reference * (10_000n - limit)) fill.reason = 'max_slippage';
      else {
        cash += fillPrice.proceeds;
        quantity = 0n;
        cost = 0n;
        fees += fillPrice.fee;
        Object.assign(fill, {
          status: 'filled', price: fillPrice.price.toString(), qty: sellQuantity.toString(),
          notional_quote_units: fillPrice.proceeds.toString(), fee_quote_units: fillPrice.fee.toString(),
        });
      }
    }
    if (fill.status === 'filled') trades++;
    else rejected++;
    fills.push(fill);
    return fill;
  }

  try {
    send(hello);
    for (let sequence = 0; sequence < bars.length; sequence++) {
      const bar = bars[sequence];
      assert(pending.length <= 1, 'This simulator only needs one order per bar');
      const resolved = pending.map((order) => settle(order, sequence, bar));
      if (bar !== null) latest = bar;
      mark();
      const batchAccount = account();
      send({ type: 'batch', seq: sequence, t: hello.first_close_ms + sequence * 60_000,
        bars: bar === null ? [] : [bar], fills: resolved, account: batchAccount });
      const next = await iterator.next();
      assert.equal(next.done, false, `Bot exited on batch ${sequence}: ${stderr}`);
      assert(Buffer.byteLength(next.value) <= 65_536);
      const reply = JSON.parse(next.value);
      assert(schemaMatches(reply, schema.$defs.bot_message), `Invalid reply on batch ${sequence}`);
      assert.equal(reply.seq, sequence);
      assert(reply.orders.length <= Math.min(2, hello.caps.max_orders_per_bar));
      const buySpend = reply.orders.reduce((total, order) => total + BigInt(order.notional_quote_units ?? '0'), 0n);
      assert(buySpend <= cash);
      for (const order of reply.orders) {
        assert.equal(order.symbol, 'CBBTC');
        assert(!ids.has(order.client_id), `Duplicate client ID: ${order.client_id}`);
        ids.add(order.client_id);
        if (order.side === 'buy') {
          const amount = BigInt(order.notional_quote_units);
          assert(amount >= BigInt(hello.fees.min_notional_quote_units));
          const weightRoom = BigInt(batchAccount.equity_quote_units) * BigInt(hello.caps.max_weight_bps) / 10_000n;
          assert(amount <= weightRoom);
        }
      }
      replies.push(reply);
      pending = reply.orders;
      reference = latest === null ? null : BigInt(latest.c);
    }
    for (const order of pending) settle(order, bars.length, null, true);
    if (quantity > 0n) {
      const flattened = model.sell(quantity, BigInt(latest.c), model.liquidity(latest.c_depth));
      cash += flattened.proceeds;
      fees += flattened.fee;
      quantity = 0n;
      cost = 0n;
    }
    mark();
    send({ type: 'done', seq: bars.length, reason: 'end_of_data', account: account() });
    child.stdin.end();
    const extra = await iterator.next();
    assert.equal(extra.done, true, 'Bot replied to done or emitted extra stdout');
    const exit = await exited;
    assert.equal(exit.code, 0, `Bot failed: ${stderr}`);
    assert.equal(exit.signal, null);
    assert.equal(stdout.split('\n').filter(Boolean).length, bars.length);
    return {
      stdout, stderr, fixture: `${fixture.join('\n')}\n`, replies, fills,
      pnl: cash - BigInt(hello.capital.quote_units), trades, entries, rejected, fees, drawdown,
    };
  } finally {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null) child.kill();
  }
}
