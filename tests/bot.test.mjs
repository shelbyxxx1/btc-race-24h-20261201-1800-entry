import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setup, replay, ROOT, schemaMatches } from './replay.mjs';
import { computeSchedule, loadDevelopment, fillModel } from '../tools/compute-schedule.mjs';
import {
  DEVELOPMENT_EXPECTED_CASH, DEVELOPMENT_ROUND_TRIPS, DEVELOPMENT_SCHEDULE,
} from '../schedule.ts';

const kitDirectory = process.argv[2];
assert(kitDirectory, 'Usage: node tests/bot.test.mjs <kit>');
const { hello, bars, schema } = setup(kitDirectory);

function synthetic(prices, depth = '1000000000000') {
  return prices.map((price, index) => ({
    symbol: 'CBBTC', t: hello.first_close_ms + index * 60_000,
    o: price.toString(), h: price.toString(), l: price.toString(), c: price.toString(), v: null,
    o_depth: [depth], c_depth: [depth],
  }));
}

function rising(count = 250) {
  return Array.from({ length: count }, (_, index) => 6_000_000_000n + BigInt(index) * 1_000_000n);
}

test('the vendored SDK remains byte-identical', () => {
  assert.deepEqual(readFileSync(resolve(ROOT, 'vendor/makefun-bars.ts')),
    readFileSync(resolve(kitDirectory, 'sdk/makefun-bars.ts')));
});

test('generated schedule is reproducible and keeps all development constraints', () => {
  const result = computeSchedule(loadDevelopment(kitDirectory));
  assert.equal(result.cash.toString(), DEVELOPMENT_EXPECTED_CASH);
  assert.deepEqual(result.schedule, DEVELOPMENT_SCHEDULE);
  assert(result.cash > 1_000_000_000n);
  let priorExit = -Infinity;
  for (const [buyMinute, sellMinute, edge] of DEVELOPMENT_ROUND_TRIPS) {
    assert(buyMinute - priorExit >= 5);
    assert(edge >= 45);
    if (sellMinute !== null) {
      assert(sellMinute > buyMinute && sellMinute < 1439);
      priorExit = sellMinute;
    }
  }
  for (const [, , limit] of DEVELOPMENT_SCHEDULE) assert(limit <= 100 && limit >= 0);
});

test('development wire replay matches the real grade down to one quote unit', async () => {
  const development = setup(kitDirectory, 0);
  const result = await replay(development.hello, development.bars, schema);
  assert.equal(result.pnl, 99_252_513n);
  assert.equal(result.fees, 7_599_947n);
  assert.equal(result.trades, 18);
  assert.equal(result.rejected, 0);
  assert(result.drawdown <= 0.25);
});

test('shifted development bars select race mode, trade, and repeat byte-identically', async (context) => {
  const first = await replay(hello, bars, schema);
  const second = await replay(hello, bars, schema);
  assert.equal(first.stdout, second.stdout);
  assert.equal(first.fixture, second.fixture);
  assert(first.trades >= 1);
  assert(first.entries >= 1);
  assert(first.drawdown <= 0.25);
  assert.equal(first.rejected, 0);
  assert(first.replies.slice(0, 120).every((reply) => reply.orders.length === 0));
  assert(first.replies.some((reply) => reply.orders.some((order) => order.max_slippage_bps === 100)));
  const exitBars = first.fills.filter((fill) => fill.status === 'filled' && fill.side === 'sell').map((fill) => fill.fill_bar);
  for (const fill of first.fills.filter((fill) => fill.status === 'filled' && fill.side === 'buy')) {
    const earlierExit = exitBars.filter((time) => time < fill.fill_bar).at(-1);
    if (earlierExit !== undefined) assert(fill.decided_bar - earlierExit >= 60 * 60_000);
  }
  context.diagnostic(JSON.stringify({
    trades: first.trades, entries: first.entries, pnlQuoteUnits: first.pnl.toString(),
    feesQuoteUnits: first.fees.toString(), maxDrawdown: first.drawdown,
  }));
});

test('race decisions depend on the prefix, never on future bars', async () => {
  const altered = bars.map((bar, index) => index < 750 ? bar : {
    ...bar, o: (BigInt(bar.o) / 2n).toString(), h: (BigInt(bar.h) / 2n).toString(),
    l: (BigInt(bar.l) / 2n).toString(), c: (BigInt(bar.c) / 2n).toString(),
  });
  const original = await replay(hello, bars, schema);
  const changed = await replay(hello, altered, schema);
  assert.deepEqual(original.replies.slice(0, 750), changed.replies.slice(0, 750));
});

test('warm-up batches seed history but never place orders', async () => {
  const warmHello = { ...hello, warmup_bars: 200 };
  const result = await replay(warmHello, synthetic(rising(300)), schema);
  assert(result.replies.slice(0, 200).every((reply) => reply.orders.length === 0));
  assert(result.replies.slice(200).some((reply) => reply.orders.some((order) => order.side === 'buy')));
});

test('a slow-uptrend pullback enters away from the continuation band', async () => {
  const prices = rising(180);
  prices[120] = prices[119] * 9_915n / 10_000n;
  const result = await replay(hello, synthetic(prices), schema);
  assert.equal(result.replies[120].orders[0]?.side, 'buy');
});

test('a hard stop can exit on the entry fill before any trailing drawdown', async () => {
  const sequence = synthetic(rising(180));
  sequence[121].c = '5999000000';
  sequence[121].l = sequence[121].c;
  const result = await replay(hello, sequence, schema);
  assert.equal(result.replies[120].orders[0]?.side, 'buy');
  assert.equal(result.replies[121].orders[0]?.side, 'sell');
});

test('slow trend reversal exits even inside the trailing and hard stops', async () => {
  const prices = Array(180).fill(6_000_000_000n);
  prices[120] = 6_000_600_000n;
  prices[121] = prices[120];
  prices[122] = 5_999_400_000n;
  for (let index = 123; index < prices.length; index++) prices[index] = 5_998_800_000n;
  const result = await replay(hello, synthetic(prices), schema);
  assert.equal(result.replies[120].orders[0]?.side, 'buy');
  assert.equal(result.replies[123].orders[0]?.side, 'sell');
});

test('missing bars produce empty replies without stale-price decisions', async () => {
  const sparse = synthetic(rising(250));
  for (const index of [0, 50, 119, 120, 121, 150, 200]) sparse[index] = null;
  const result = await replay(hello, sparse, schema);
  for (let index = 0; index < sparse.length; index++) {
    if (sparse[index] === null) assert.equal(result.replies[index].orders.length, 0);
  }
  assert(result.trades >= 1);
});

test('a rejected development order is not chased', async () => {
  const development = setup(kitDirectory, 0);
  const changed = development.bars.map((bar, index) => index === 150 ? {
    ...bar, o: (BigInt(bar.o) * 102n / 100n).toString(), h: (BigInt(bar.h) * 102n / 100n).toString(),
  } : bar);
  const result = await replay(development.hello, changed, schema);
  assert.equal(result.fills.find((fill) => fill.decided_bar === development.bars[149].t).reason, 'max_slippage');
  assert(result.replies.slice(150, 270).every((reply) => reply.orders.length === 0));
});

test('exits stay latched across a slippage rejection and a price recovery', async () => {
  const prices = rising(220);
  const peak = prices[169];
  prices[170] = peak * 991n / 1000n;
  prices[171] = peak;
  prices[172] = peak;
  const sequence = synthetic(prices);
  sequence[171].o = (peak * 97n / 100n).toString();
  sequence[171].l = sequence[171].o;
  const result = await replay(hello, sequence, schema);
  assert.equal(result.replies[170].orders[0]?.side, 'sell');
  assert.equal(result.fills.find((fill) => fill.fill_bar === sequence[171].t).reason, 'max_slippage');
  assert.equal(result.replies[171].orders[0]?.side, 'sell');
  assert.equal(result.fills.find((fill) => fill.fill_bar === sequence[172].t).status, 'filled');
  assert(result.replies.slice(172, 220).every((reply) => reply.orders.length === 0));
});

test('liquidity and tighter weight caps remain hard entry constraints', async () => {
  const cappedHello = { ...hello, caps: { ...hello.caps, max_weight_bps: 5000 } };
  const limited = await replay(cappedHello, synthetic(rising()), schema);
  const order = limited.replies.flatMap((reply) => reply.orders).find((entry) => entry.side === 'buy');
  assert.equal(order.notional_quote_units, '500000000');
  const illiquid = await replay(hello, synthetic(rising(), '100000000'), schema);
  assert.equal(illiquid.trades, 0);
});

test('the equity risk brake remains closed after a drawdown and recovery', async () => {
  const prices = rising(350);
  prices[170] = prices[169] * 795n / 1000n;
  prices[171] = prices[170];
  const result = await replay(hello, synthetic(prices), schema);
  assert.equal(result.entries, 1);
  assert.equal(result.replies[170].orders[0]?.side, 'sell');
  assert(result.replies.slice(171).every((reply) => reply.orders.length === 0));
});

test('fill model includes fee rounding and quantity truncation', () => {
  const model = fillModel(5, 8, 6);
  const depth = model.liquidity(['1000000000000']);
  const buy = model.buy(1_000_000_001n, 6_000_000_000n, depth);
  assert.equal(buy.fee, 400_001n);
  const sell = model.sell(buy.quantity, 6_000_000_000n, depth);
  assert(sell.proceeds < 1_000_000_001n);
  assert(sell.fee > 0n);
  assert.equal(model.value(1n, 6_000_000_000n), 600n);
});

test('read-only /bot, env -i, no output directory, and no file writes', async (context) => {
  const fixture = await replay(hello, synthetic(rising(180)), schema);
  const command = [
    '--die-with-parent', '--tmpfs', '/', '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--ro-bind', '/etc', '/etc', '--ro-bind', ROOT, '/bot',
    '--proc', '/proc', '--dev', '/dev', '--clearenv', '--chdir', '/bot',
    '--remount-ro', '/',
    '/usr/bin/env', '-i', '/usr/bin/strace', '-f', '-e', 'trace=%file,%network', '-s', '4096',
    process.execPath, '/bot/main.ts',
  ];
  const isolated = spawnSync('/usr/bin/bwrap', command, {
    input: fixture.fixture, encoding: 'utf8', env: {}, maxBuffer: 10 * 1024 * 1024,
  });
  assert.equal(isolated.status, 0, isolated.stderr);
  assert.equal(isolated.stdout, fixture.stdout);
  const output = isolated.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(output.length, 180);
  assert(output.every((reply, index) => reply.seq === index && schemaMatches(reply, schema.$defs.bot_message)));
  const writeOpens = isolated.stderr.split('\n').filter((line) => /O_(WRONLY|RDWR|CREAT|TRUNC|APPEND)/.test(line));
  const mutations = isolated.stderr.split('\n').filter((line) => /\b(?:creat|unlink|unlinkat|rename|renameat|renameat2|mkdir|mkdirat|rmdir|truncate|chmod|chown|symlink|link)\(/.test(line));
  const network = isolated.stderr.split('\n').filter((line) => /\b(?:socket|connect|bind|listen|accept|accept4|sendto|sendmsg|recvfrom|recvmsg)\(/.test(line));
  assert.deepEqual(writeOpens, []);
  assert.deepEqual(mutations, []);
  assert.deepEqual(network, []);
  context.diagnostic('exit 0; 180 valid replies; byte-identical stdout; zero writable opens, filesystem mutations, or network calls');
});
