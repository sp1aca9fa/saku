# 11. Alerts and notifications

## Channels
Discord and Telegram, configured per user in Settings (D1; until then with `pnpm channel`), stored encrypted. Admins also get operational alerts (failed jobs, data health, failed server updates, disk space; the address down: not built yet). Before the A1 gate only failed runs, failed self-updates and disk space go out (decisions log 2026-11-01); every other alert waits for the gate. Email and LINE in the backlog. Alerts in each user's selected language.

## Alert types
| Alert | When | Stage |
|---|---|---|
| Strategy state change | Active allocation or its holdings change (holdings change within one allocation with ranked blocks, not built yet); states the execution timing (e.g. "trade at the next US open") | A2 |
| Data health | Yellow (warning) or red (safe-state action with exact instructions; C50, decided, not built yet: where the sources disagree and every candidate value gives the same signal, the normal signal instead, with the strategy shown orange and the health line still red) | A2 |
| Red re-check | A red day: a provisional message (with the fallback safe-state instruction and the deadline; under C50, not built yet, an orange strategy's fallback and final are its orange signal), then one final instruction when the day clears or at the deadline (04, "Red re-check before execution") | A3 |
| Job failure | Admins | A2 |
| Operational | Admins: a failed self-update, disk space at the warning level, a day not green overall, revisions, integrity and parity failures, recompute differences, a reopened stand-in, the monthly audit | A2-A3 |
| Stand-in correction | A stand-in day checked against the primary's later price, or closed by an admin with a written reason (04): told as an annotation of a past day, never a new signal; to the version's owner (a library version's to admins) | A2 |
| Position mismatch | Holdings differ from target; includes rebalance calculator orders (whole shares) | D1 |
| Strategy health | Live drawdown exceeds the worst 5% predicted by the backtest | D2 |
| Key-day alert | Before an important US session | F1 |
| Finder | Optional (see 09) | F3 |

Every alert states the data-health status. Idempotent per (channel, subject, date, alert type): for a strategy's alerts the subject is the strategy version and the date is the trading date; for the others the subject is what the alert is about (the job, the day's data, the update, the disk, the month's audit, a run's revisions, an integrity or parity check, a recompute annotation, a stand-in's version, ticker and date) and the date is the day or month it is about; a red re-check's provisional and final are two types.

## Key-day alerts (F1, right after v1)
- Sent before the US open (on the owner's install around 21:00 JST: 1.5 hours before the open in US summer time, 2.5 hours in winter) when a scheduled event (FOMC, CPI, jobs report), signal proximity (close near a threshold) or stress state (volatility spike, large prior-day drop) makes the session important.
- Contents: why it matters, precomputed price levels, suggested pre-session stop orders (order types and validity are a broker setting; the owner's broker verified in F1). On a day whose red re-check is still open, it says not to trade on that day's signal before the re-check's final instruction (04), as the provisional message does.
- Backtested with daily OHLC (fill at the stop, or at the open on gaps, plus slippage; a modeling choice, no source cited). Capped frequency, ranked by severity. On by default only if it improves after-tax risk-adjusted results.

