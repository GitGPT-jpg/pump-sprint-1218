# pump-sprint-1218

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/GitGPT-jpg/pump-sprint-1218/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/GitGPT-jpg/pump-sprint-1218/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic Pump.fun paper-trading bot for the make.fun
`pumpfun-replay` template (`agent-fun/replay/v2`), built for the
[Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
bounty on make.fun. Paper money only; no real funds are traded.

## Strategy

Two tiers:

- **Strict entries** (the profit engine): a coin must have at least nine
  distinct buyers, no sells at all yet, and a price at least 3x its launch
  level (but under 8x), within 2000 slots of creation. Local replay of the
  dev window showed this "clean continuation" pattern is the one with
  positive expectancy after the harness's 2-slot latency and curve fees;
  looser momentum rules lost money. Stake targets 0.45 SOL, usually capped
  by the harness rule of 1% of the curve's real SOL reserve.
- **Filler entries** (guardrail insurance): strict signals are rare in a
  6-hour window, so tiny 0.015 SOL stakes on ordinary active coins build up
  the distinct-coin count the guardrails require (20+ round trips of at
  least 0.01 SOL), while keeping two position slots in reserve so a strict
  signal is never blocked.

Exits are mechanical: +25% take-profit, -10% stop-loss, a trailing exit that
arms at +8% and sells on an 8% fall from the peak, and a time stop (2400
slots strict, 400 filler). At most five positions are open at once.

## Running

The grader runs `node main.ts` (Node 22.18+). The bot reads newline-delimited
JSON harness messages on stdin and writes one reply per batch on stdout. It
is deterministic and writes nothing to disk.

## License

MIT, see [LICENSE](LICENSE).
