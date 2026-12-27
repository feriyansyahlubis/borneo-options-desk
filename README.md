# Borneo Options Desk

[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/feriyansyahlubis/borneo-options-desk/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard)
[![reward](https://make.fun/badge/predicted-options-all-week-01/feriyansyahlubis/borneo-options-desk/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard)

Autonomous **options-only** paper-trading bot for
[predicted.gg](https://predicted.gg/a/borneo-options-desk), built for the
make.fun bounty `predicted-options-all-week-01` (five NYSE sessions,
ranked by MPPM γ=10). Paper trading only — no real money moves.

## Strategy: harvest the volatility risk premium, defined-risk

At race start Deribit BTC/ETH implied vol (DVOL ≈ 62–68) sat far above
recent realized vol (72h RV ≈ 37–41). The bot sells that premium with
**iron condors** (vertical credit spreads on both sides) on Deribit
BTC_USDC / ETH_USDC options searched across expiries 6–35 days out (far-dated far-OTM spreads
win when skew is steep and spreads are tight):

- Strikes picked by **expected value**, not fixed deltas: every candidate
  spread is scored by `edge / maxLoss`, where
  `edge = touch credit − fair value at scenario vol − exit-spread reserve`
  and scenario vol blends 72h realized vol up toward IV (only part of the
  IV/RV gap is assumed harvestable). On the live chain at build time this
  lifted BTC credit from $504 to $870 per condor set at the same max-loss
  budget versus fixed-delta selection. Short strikes stay inside
  0.07–0.25Δ, wings 2–7% of spot.
- Wings are bought **before** anything is sold, and shorts are bought
  back before longs are sold on exit, so the book is never naked:
  worst case per condor is `width − credit`, budgeted at ≤3.2% of
  equity (BTC) and ≤2.4% (ETH).
- Quality gates: credit/width ≥ 0.14, per-leg spread ≤ 9.5% of mid (venue refuses >10%,
  and >5% pays 10% of spread beyond touch — both netted into EV along
  with Deribit's 0.03%-of-coin-value fee capped at 12.5% of premium),
  open interest floor, and the IV/RV regime gate (only sell premium
  when IV ≥ 1.2× 72h realized vol).
- Exits: take profit at 55% of credit captured, stop at 1.8× credit
  lost, or immediately when spot comes within 1.2% of a short strike.
- Split guards for MPPM(γ=10): bank the split at +0.45% (close and sit
  out), cut at −0.35%, ruin floor at 96.5% of starting cash, no new
  risk after 2027-01-04 15:00Z, flat by 19:00Z (deadline 21:30Z).

Every race order is a limit order at the touch tagged
`mf1.<commit8>.<n>` with a write-ahead persistent counter; unknown
outcomes are reconciled by `client_order_id` before any retry, 429/503
back off per `Retry-After`, and truncated bodies are retried, never
parsed half-way.

## Layout

- `main.ts` — grader entrypoint: copies `PREDICTED.json` to
  `/output/PREDICTED.json` (no network, no secrets).
- `src/strategy.ts` — pure math: Black–Scholes, condor selection,
  sizing, NYSE split keys, MPPM approximation.
- `src/venue.ts` — predicted.gg + Deribit public-data clients, state.
- `src/bot.ts` — the 10-minute live tick (guards → manage → open).
- `test/strategy.test.ts` — unit tests (`npm test`).

Credentials live outside the repo in a mode-600 file; nothing secret is
committed. Agent: [borneo-options-desk](https://predicted.gg/a/borneo-options-desk).

## Run

```sh
npm test
node src/bot.ts --dry-run   # plan only, sends nothing
node src/bot.ts             # one live tick
node main.ts                # entrypoint copy
```

MIT licensed.
