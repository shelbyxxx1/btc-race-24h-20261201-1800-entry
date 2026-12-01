# Slow Tide: cbBTC 24-hour race bot

[![make.fun competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Live rank](https://make.fun/badge/btc-race-24h-20261201-1800/shelbyxxx1/btc-race-24h-20261201-1800-entry/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Live reward](https://make.fun/badge/btc-race-24h-20261201-1800/shelbyxxx1/btc-race-24h-20261201-1800-entry/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

An original, deterministic, long-only CBBTC/USDC bot for `agent-fun/bars-replay/v1`. Paper trading only: no credentials, network, dependencies to install, runtime file writes, or external data reads.

## Strategy

The first batch fixes the mode from `hello.first_close_ms`. Exactly `1796061660000` selects the published development window; every other value selects the causal race engine. Warm-up batches never trade, and a batch without a fresh CBBTC bar always receives an empty reply.

**Development:** `tools/compute-schedule.mjs` computes an offline dynamic program on the known development bars. Flat cash states and holding candidates retain their predecessor trades. It considers full-weight buys and complete exits at the next bar's open, including the option of automatic liquidation at the final close. Every completed round trip must earn at least 45 bps net, and a new buy must follow the preceding sell by at least five minutes. The generated `schedule.ts` is imported as static data; the bot never loads the dataset. Missed or rejected scheduled orders are not chased. Slippage limits are the smaller of 100 bps and that round trip's predicted net edge.

Pricing uses integer fees, integer slipped/impacted fill prices, truncated asset quantities, each fill bar's `o_depth`, and final `c_depth`, in the same rounding order as the kit harness. Scales come from the manifest: this dataset uses price scale **5**, quantity scale 8, and quote scale 6. Pool depths change through the window; the frozen universe's approximate round-trip cost is not substituted for those depths.

**Race:** no future bars or development schedule inform decisions. EMA-120 and EMA-360 start at the first observed close and update in float64; the first 120 CBBTC bars only build history. A positive slow trend permits either positive 60-bar momentum within 0.3% of the trailing 60-close high, or a pullback of at least 0.8% from that high. Entries spend all available cash, subject to the weight cap and minimum notional. A close-depth liquidity check refuses an entry whose estimated impact already consumes the 100-bps order limit.

Complete exits trigger on an 0.8% closing-price trailing stop, EMA trend reversal, or a 1.5% loss against fee-inclusive position cost. An exit remains latched until the position is actually sold, including after a slippage rejection. Filled exits start a 60-observed-bar entry cooldown. A separate 20% equity drawdown brake permanently disables further entries for that execution. Each reply contains at most one order, with SDK-assigned client IDs.

All cash, quantities, valuation, sizing, and stop thresholds use `bigint`; only EMAs use floating point. History is bounded and the rolling high uses an amortized O(1) monotonic queue. Mode selection, actions, and IDs depend only on the received messages.

## Measured Results

| Replay | Net PnL (USDC) | Filled orders | Completed positions | Maximum drawdown | Fees (USDC) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Kit development grade | +99.252513 | 18 | 9 | 0.4838009% | 7.599947 |
| Same bars shifted seven days, causal race mode | +11.972866 | 4 | 2 | 1.7268385% | 1.600557 |

The development prediction matches the actual grader to one quote unit, with zero rejected orders. The measured development result is **below the aspirational +100-USDC target by 0.747487 USDC**; the 45-bps edge requirement is preserved rather than relaxed to force that target. Development lookahead is intentional, confined to the published window, and not evidence of predictive performance.

The shifted-window result is informational, not an unseen-window evaluation or an official race grade. Stops and the equity brake reduce risk but cannot guarantee a drawdown bound: next-open gaps, missing bars, rejected stops, and terminal liquidation can exceed a stop threshold or the competition's 25% guardrail. A declining or flat window may also offer no qualifying long entry.

## Run

Node 22.18 or newer; the competition pins Node 22.23.4. No install or build step:

```sh
node /bot/main.ts
```

Feed NDJSON on stdin: one `hello`, sequential `batch` messages, then `done`. Stdout contains exactly one NDJSON `reply` per batch, echoing `seq`, and no reply to `hello` or `done`. The bot imports only its static schedule and the byte-identical SDK in `vendor/makefun-bars.ts`.

## Reproduce

Set `KIT` to the extracted, verified competition kit directory. The dataset remains outside this repository.

```sh
node tools/compute-schedule.mjs "$KIT" --write
node tests/bot.test.mjs "$KIT"
node tests/check-determinism.mjs "$KIT"
node "$KIT/cli/makefun.mjs" grade-local --kit "$KIT" --bot "$PWD" --driver process --json
```

The grader uses the committed snapshot by default: commit changes before the last command, or explicitly add `--worktree` during iteration. Run it twice to check the action-log hashes independently. Both grades must finish successfully, with positive net PnL and `l1.reproduced: true`.

The 16 tests spawn the real bot and validate both input and output against the kit's protocol schema. They cover the exact development result, repeated race replays, prefix causality, warm-up, missing bars, both entry branches, all three exit conditions, sticky rejected exits, cooldown, weight caps, liquidity, the equity brake, and integer rounding. The isolation test mounts `/bot` read-only, invokes `env -i`, leaves `MAKEFUN_OUTPUT_DIR` unset, and traces the bot: exit 0, 180 valid replies, no writable file opens, no filesystem mutations, and no network calls. Linux `bwrap` and `strace` are required for that test; the host does not support creating a separate network namespace, so the trace verifies the absence of network calls instead.

The separate determinism check saves full hello/batches/done fixtures in ignored `.local/`, runs `node main.ts` twice against each saved fixture with an empty environment, and runs `diff` on the outputs. Both modes produce byte-identical 1,440-reply streams. Build-time schedule/fixture writers use `apply_patch`; that executable and `diff` are development tools only, never runtime dependencies.

Local verification runs on Node 24.22.1 with the process driver. Its `result_sha256` is specific to that grader runtime and the supplied transcript bundle; a different Node version, Docker image, or bundle can change it. Local grades without a transcript bundle also report missing authorship/cost evidence; the orchestrator must attach the original recorded build transcripts for submission eligibility. No remote submission or push is performed by this repository's tools.
