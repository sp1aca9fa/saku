# 04. Data pipeline (pillar 1)

## Sources and roles
Every source is a plug-in (15). Plug-ins suggest a role; the admin assigns roles in Settings:
- **Primary:** the canonical source for a data kind. Its values are what calculations use.
- **Secondary:** an independent source used for cross-checks (layer B) and, under the rules below, as a stand-in when the primary is missing. More than one secondary may be assigned.
- **Check:** used only for verification (layers B to D), for comparison only, never as a value.

Default plug-ins for the owner's install (to be confirmed in A1; limits and terms verified and recorded in `docs/data-spike.md`):

| Data kind | Role | Source | Plug-in | Notes (verify in A1) |
|---|---|---|---|---|
| Daily bars | Primary | Tiingo (free Starter) | Public | Official API, BYOK. 500 unique symbols/month, 50 requests/hour, 1,000/day, 30+ years. Personal, internal use. |
| Daily bars | Secondary (candidates) | Alpaca market data (free Basic: from 2016, 200 calls/min; IEX is the only feed usable without a subscription, SIP history only older than 15 minutes; the feed used is the one measured in A1, `docs/data-spike.md`) (read: https://docs.alpaca.markets/docs/historical-stock-data-1 "This is the only feed that can be used without a subscription."; read: https://docs.alpaca.markets/docs/about-market-data-api "Since 2016", "200 / min", "latest 15 minutes"); Massive, formerly Polygon (free: end-of-day, 2 years, 5 calls/min, individual use) | Public | Official APIs. A1 evaluates both; one or both become secondaries. |
| Daily bars | Secondary (history) | Yahoo Finance via `yahoo-finance2` | Private | Unofficial. Its "close" is already split-adjusted (un-split before comparing). The only free secondary with 30+ years, so it covers full-history checks. |
| Issuer data (best effort) | Check | ETF issuer websites: daily NAV, distributions, splits | Private | Formats vary. A check, not a gate. |
| Daily FX (USD/base) | Primary | ECB euro reference rates (USD/JPY as a cross) | Public | Daily valuation. No rates on TARGET holidays. |
| Daily FX | Secondary | Yahoo `JPY=X`; FRED `DEXJPUS` (daily values, published weekly in the Fed's H.10 release; New York noon buying rates; read: https://fred.stlouisfed.org/series/DEXJPUS "Noon buying rates in New York City for cable transfers payable in foreign currencies."; read: https://www.federalreserve.gov/releases/h10/about.htm "These data are current up through the latest H.10 release and are updated weekly on Mondays at 4:15 p.m.") | Private / public | Cross-checks. |
| FX for tax | Primary | Broker-style rates (TTM/TTS/TTB), e.g. a bank's published daily rates | Private | Used by the tax engine (07), as the tax regime requires. Source chosen in C1. |
| Cash rates | Primary | FRED `DTB3` (USD T-bill); deposit rate for the base currency (admin setting, actual current rate) | Public / setting | `DTB3` (H.15) is posted each business day at 4:15 pm New York for the previous day and is missing on US bond-market full closes (SIFMA's recommendations, versioned per year: these include the Federal Reserve holidays and, in some years, Good Friday; the cash series' calendar; read: https://www.federalreserve.gov/releases/h15/ "The release is posted daily Monday through Friday at 4:15pm."; read: https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTB3&cosd=2021-03-30&coed=2024-04-02 "2022-04-15," and "2023-04-07,4.81") (not built yet: the code checks it on the Federal Reserve calendar). |
| Independent index check | Check | FRED `SP500` | Public | 10 years only, price index. |
| Event calendar (F1) | Primary | Federal Reserve (FOMC), BLS (CPI, jobs report) | Public | Versioned static data. |

Rejected for v1: Stooq (key required, unclear terms), Alpha Vantage (25 requests/day), Twelve Data free (internal non-display use only; read: https://twelvedata.com/pricing "Internal non-display usage"), EODHD free (20 calls/day). Paid upgrades only with owner approval: Tiingo Power ($30/month), Norgate, EODHD.

## What is imported
| Data | Fields | Use |
|---|---|---|
| Daily bars | date, open, high, low, unadjusted close, volume, dividend cash, split factor | All calculations |
| Provider adjusted values | adjClose (Tiingo, Yahoo), Yahoo split-adjusted close | Cross-checks only |
| Issuer data | NAV, distributions, splits | Cross-checks (layer D) |
| Ticker metadata | inception date, exchange, active status | Validation, warm-up, history disclosure |
| Rates, FX, index | DTB3, deposit rate, ECB rates, DEXJPUS, SP500 | Cash, leverage cost, base-currency valuation, sanity checks |

No indicators, signals or derived series are imported.

## Import schedule
- **Bootstrap:** full history from all sources.
- **Daily:** an hourly timer on the server runs the daily job **once per trading day**, at the first check after the day's data is final (time measured in A1). It fetches the target day and the 10 trading days before it (11 sessions) for every ticker in use (the overlap catches late corrections), issuer data, FX and rates. A run in which a source failed or was stopped for an item, or a step failed, is incomplete (no stamp, no heartbeat) and is retried at the next check. A bar that a source which answered did not deliver leaves the run complete: the day is graded (yellow for a missing secondary; the stand-in rule, or red, for a missing primary) and the next runs' 11-session window asks for it again. Catch-up covers every unprocessed trading day (e.g. after the server was off).
- **Upserts** go through a **revision log** (old value, new value, source, time); stored data is never silently overwritten. For bars the log covers raw fields only (open, high, low, unadjusted close, volume, dividend, split). Provider-adjusted values (Tiingo `adjClose`, Yahoo split-adjusted closes), which providers rewrite for the whole history after every dividend or split, keep the latest snapshot plus one **re-adjustment event** per implied factor found in a refetch (source, date range, factor); they are used only for return comparisons, which a rescaling does not change. A symbol re-import that changes or clears any stored symbol field (domicile and leverage factor included) goes through the revision log too (old value, new value, time, and a reason the import must give), never a silent overwrite (not built yet: today the new value overwrites the stored one); once tax results exist, the tax years it affects are recomputed as annotations (C38).
- **Weekly:** full-history refetch and diff; changes go to the revision log and trigger recomputation.
- **Retries:** through the plug-in SDK's HTTP client (backoff, per-source caps). A source that refuses (403, 429) is stopped for the run.
- **Calendars:** NYSE holidays and half-days, US bond-market full closes (SIFMA, for DTB3; not built yet: the Federal Reserve calendar is used) and ECB (TARGET) holidays from versioned static tables.
- **Manual fallback:** validated CSV import.
- **Quota guard:** each plug-in declares its provider's limits; the SDK never goes above 80% of any of them.

## Point-in-time series (rates, FX, index)
- The value a calculation reads for trading date D (cash accrual, synthetic leverage cost, base-currency valuation) is the **last value known at 09:30 New York on D** (D's open; C48 for FX, the same rule for rates) (`asOf(series, D)`); checks and freshness grades read values as known at the run's time (as built), never later. One shared function serves the live pipeline and the backtester, so a backtest never uses a value the live run could not have had (no look-ahead).
- Expected gaps (known holidays of that series' calendar) are green. Unexpected gaps are yellow. Staleness beyond 5 business days is red.
- FX health affects only base-currency valuation and tax, never a signal computed in USD.
- **FX grading for base-currency valuation** (C49): a valuation rate is **red** when it is more than 5 business days behind (counted on the FX series' own calendar as for every series above: the latest business day missing is the normal lag (not built yet: today the lag is counted in NYSE sessions, not on the FX series' calendar)) or a second source disagrees with it (a red FX cross-check); that day's base-currency value is then unknown (only that day), and a conversion to or from base-currency cash on a red day leaves the position unknown from then on. It is **yellow** when it is 2 to 5 business days behind or single-source (no second source checked it); the value is computed with a warning visible to the user wherever the value is shown, from the first page that shows it (D1); until pages exist, the warning is in the daily job log.
- Assumption: daily cash accrual and synthetic leverage cost use the last `DTB3` value known before D's open (usually two business days earlier: D-1's value is posted on D at 4:15 pm).

## What is calculated
Adjusted series: a **forward-accumulated total-return index** from raw close, dividends and splits (dividends reinvested at the ex-day close; 1.0 on the first date (decided, C26, not built yet: the series will end at today's price instead, `docs/indicators.md` "Series"); today a new dividend never changes past values; once C26 is built, a new dividend or split rescales every past value by one factor (ex-day close/(ex-day close + dividend), or 1/split), which leaves daily returns, comparisons within one series and layer E's checks unchanged; fixed levels follow by C26's recorded factor); daily returns; daily cash returns (USD and base currency); synthetic leverage; base-currency series; indicators (06); signals; allocations; equity curves; tax (07); metrics; statistics (09).

## Verification layers
| Layer | Check | Default tolerance | Frequency |
|---|---|---|---|
| A. Bar validation | Prices > 0; high ≥ max(open, close); low ≤ min(open, close); volume ≥ 0; no duplicates; trading days only; flag (yellow) daily total-return moves > 25% (1x) or > 60% (3x), linear in the leverage factor between (2x: 42.5%); flag (yellow) a close equal to the previous session's with no split | As stated | Every bar |
| B. Cross-source | Raw close: primary vs each secondary (after un-splitting Yahoo) | ≤ 0.05% | Daily |
| | Dividend and split events match | Exact dates, ≤ 1% amounts | Daily |
| | **Daily returns** of our adjusted series vs each provider's adjusted series (not levels, which drift over decades) (decided, C23, not built yet: compares only the adjustment part, our adjusted return less our close return against the provider's adjusted return less its close return, <= 0.02pp; closes are judged by the close check alone. Like for like: a provider following CRSP (Yahoo; read: https://help.yahoo.com/kb/SLN28256.html "adhering to Center for Research in Security Prices (CRSP) standards") scales past prices by 1 - d instead of reinvesting at the ex-day close, so its part is compared with ours restated that way, (1 + p) x d/(1 - d), with d the dividend over the previous close and p our close return; the tolerance and the part compared are C23's) | ≤ 0.02pp per day | Daily |
| | FX: primary vs secondary; FRED once published (decided, C22, not built yet: each rate against Yahoo's high-low range that day: inside, or outside by at most 0.2% of the nearest bound, is green; more than 0.2% outside is yellow, more than 0.4% is red; a day with no real range (high = low = close) keeps the point comparison, 0.5% yellow, 1% red) | ≤ 0.5% | Daily / weekly |
| C. Economic sanity | Daily return of SSO ≈ 2x, UPRO/SPXL ≈ 3x SPY; QLD ≈ 2x, TQQQ ≈ 3x QQQ | Volatility-scaled: 0.5pp + 10% of the absolute expected move; ex-dividend days adjusted (leveraged ETFs track the index, not SPY) | Daily |
| | SPY daily return vs FRED S&P 500 index return | ≤ 0.1pp (ex-dividend adjusted); covers the last 10 years only | Daily |
| D. Issuer reconciliation (best effort) | Market close vs issuer NAV within normal premium/discount; distributions and splits match issuer records | Per-ETF thresholds set in A3 | Daily |
| E. Calculation integrity | Incremental vs full recomputation | ≤ 1e-9 relative (exact only where the window is recomputed) | Weekly |
| | Independent reference implementation of the core math (adjusted series, indicators, signals, equity curves; not tax) | ≤ 1e-9 relative, with near-tie handling (06) | Every commit (synthetic data) and weekly on real data |
| | External golden values: testfol parity, TradingView-verified indicator values, owner-computed tax cases | See 13 | Every commit / weekly on real data |
| F. Fault injection | Material corruptions (decimal shifts, missed splits or dividends, stale closes, missing days, duplicates, swapped tickers, timezone shifts) must be detected and must never produce a normal signal (except a missing primary day the stand-in rule fills: yellow, never green), with all sources available. Separately: a day with a single source is never green. | 100% of material faults | Every commit |
| G. Revisions | Weekly diff; recompute and report which past signals would have differed (forward records annotated, never edited) | Any change | Weekly |
| H. Liveness | Heartbeat ping on full success; a keep-alive ping once per calendar day (New York) on a date with no session and on the first session after such dates (never on a session's own evening or on the next calendar day when that day is also a session, when the session ping is due), while the latest final session is done and the latest daily run (re-check and forced runs included) succeeded, no red re-check is stuck past its deadline and the latest final session is at most 7 calendar days old, so non-trading days do not read as an outage; daily data-health report; monthly audit report | n/a | Daily / monthly |

Open, high and low are not cross-checked in layer B yet. A measuring command first reports how far the sources' opens, highs and lows differ on the install's data; the cross-check and its tolerance are then proposed from those numbers (owner, C32). Until that check exists, range volatilities (Parkinson, Garman-Klass, Yang-Zhang, which read open, high and low) are refused at registration.

Checks, tolerances and rationale are documented in `docs/data-pipeline.md`.

**Storage of results:** daily runs store every check result. Weekly full-history passes store every non-green result in full and one summary row per (run, layer, check) with counts and the largest deviation. Every check still runs on every bar.

## Severity rules
| Situation | Status |
|---|---|
| All checks pass | Green |
| A secondary source, issuer site or FX cross-check unavailable; a mismatch within 2x tolerance; a single-day layer C deviation within 3x tolerance | Yellow |
| Primary data missing with no usable stand-in (below); layer A failure; mismatch above 2x tolerance; layer C deviation above 3x tolerance or repeated 3 days | Red |

Layer D (issuer data) is advisory: its results are capped at yellow (2026-11-01).

Not built yet: the SPY vs index check (layer C) has no 3-day streak rule (C80); the leverage check has one.

SPY's index check for D is graded by the first daily run that has FRED's index value for D: D's own run when FRED has posted it by that run's FRED fetch (2026-11-16's value was posted at 20:11 New York, before the 20:20 run; `docs/data-spike.md`), else the next daily run. When D's own run lacks it, D is decided without it; a later red index check for D annotates D's forward entries (not built yet).

### Primary missing, secondary present (automatic, no human decision)
1. The stand-in is the first secondary in role order whose bar passes layer A with no flag (a move or unchanged-close flag refuses it: red); it must also pass layer C where it applies. Every secondary with a bar for D (one failing layer A included) must agree within layer B tolerance, on the close and on dividend and split events. Within a secondary's declared dividend listing delay, a dividend it does not list yet is pending, not a confirmation of no dividend, so the stand-in's dividend needs another secondary's confirmation (none: red). A dividend another secondary lists that the stand-in's source has not listed yet is red. Otherwise: red. (Not built yet: today only secondaries passing layer A are compared, on the close only.)
2. **Decision-margin test:** each affected strategy's signals are recomputed with the stand-in price moved up and down by an uncertainty band. The band is a share of the stand-in price: the tolerance of the tightest independent check that passed that day: layer B tolerance when two secondaries whose bars pass layer A agree (a failing one can only block, never tighten the band), 0.1pp when the fund's index check passed, otherwise the layer C tolerance. A check is independent only when its other side comes from a different source than the stand-in; an underlying that is itself a stand-in from the same source does not count (not built yet). With no independent check that day (one secondary, no index yet) the band is 0.5% (as built; whether to refuse instead is C82). The test evaluates every combination of each unresolved stand-in price at its band's low or high end; more than 4 stand-in prices in one test is red (2^n evaluations). An indicator that is not monotone in a price (a volatility) is also evaluated at its extreme inside the band (not built yet). If no signal can flip within the band: **yellow** ("secondary source only"). If any could: **red for that strategy only**.
3. At most 2 stand-in days in a row per ticker; the 3rd is red, counted in sessions in a row without the primary's bar, whatever stood in for them (a refused day included).
4. When the primary's bar for D arrives and passes its own checks for D (layer A; layer B close and events against every secondary other than the stand-in's source), it resolves the stand-in: layer B compares its close, dividend and split with the stand-in's (not built yet: today any arriving primary bar resolves it, on the close only). A primary bar that fails its checks leaves the stand-in open. A mismatch above tolerance is recorded in the stand-in's record (source, stand-in value, primary value, deviation, time), annotates the forward record (never edits it) and alerts: "D's signal used a secondary price that was off by X; with the corrected price it would have been Y."

5. A stand-in the primary never replaces (a lasting hole in the primary's history) is closed only by an admin command with a written reason ("primary will not deliver"); it is recorded, the record keeps the stand-in price, and nothing waits on it any more. Never closed automatically.
6. Unresolved stand-ins inside a signal's lookback (not only on their own day) are moved by the decision-margin test together with the day's own stand-ins. The lookback is the whole history an indicator reads, however old: `ema` and the all-time drawdown read every value since the series' first one, so an unresolved stand-in anywhere in that history counts (owner, C28). A tolerance band's state comes from history too. An older unresolved stand-in counts for a comparison while that comparison has kept the same state from the last day whose value read it (or the evaluated day before) through D. For a total-return operand, a stand-in bar with a distribution counts at any age (`docs/indicators.md` "History dependence").

Stand-in bars are stored as raw data from their source; the canonical bar records which source it came from.

**Closed-day bars:** a bar dated on a day the trading calendar is closed is kept out of the canonical series (signals never read it); the raw bar and its red result stay stored and visible. A dividend or split dated on a closed day keeps the fund red from the next session until the source corrects the date or an admin resolves it with a reason; Saku never moves the event (C19).

## Fail-closed behavior and safe state
- **Yellow:** signals are computed; every alert and screen shows the warning and reason.
- **Red in the lookback:** a strategy is also red on a day when a ticker its signals read had a red, ungraded or missing day (missing: no canonical bar, neither the primary's nor a stand-in) within the last 10 trading days before it (the daily re-check window) (10 + delayDays sessions for a delayed indicator, requirements 05) (not built yet: 10 today), so a price flagged within the last 10 sessions never yields a normal signal (for a red day where the data disagree: decided, C50, not built yet, the candidate test of the next bullet instead). It clears by itself when a later run grades that day again as not red.
- **Red:** no normal signal is presented for strategies depending on the affected data. Each strategy declares a **safe state** (default for leveraged strategies: 1x of the underlying; user can choose cash). The alert says: "Data unreliable today. Your strategy's safe action is X," with exact instructions. The safe state is recorded in the forward record as such (decided, C50, not built yet: on a red day, the strategy is computed with each candidate value (each source's value and, for a fund-vs-index red, the price the index move implies); if every candidate gives the same allocation, the normal signal goes out and the strategy shows orange ("data disagree; the signal is the same with every candidate value"), while the day stays red; the test also runs on every later day the red day stays in a lookback, and above a cap on combinations the safe state applies; missing, stale or impossible data stay red; registration refuses only a red day with missing data or one whose candidates change the signal, and C1's 10-day red rule becomes this test for disagreements).
- **Red re-check before execution:** when a day is red at its first grading, the strategy's users get a provisional message at once (the data problem, that it is being re-checked, the deadline, and the safe-state instruction that applies if nothing changes). The day is graded again every hour until the deadline: an admin setting, default one hour before the next regular US open (the execution point of `next_open`), following US daylight saving. One final instruction is sent when the day turns not red (the normal signal, under the yellow rules if yellow) or at the deadline (the safe state stands). The forward record stores the final instruction, with the time it was decided, as what was signaled (the entry is committed before sending); the time it was sent is an annotation; the first red grading and its time are kept as a note. A day clears only when its checks pass on corrected data, never by loosening a check. A correction after the deadline is an annotation, as before. Only data known before the deadline is used, so there is no look-ahead relative to the execution.
- Status appears on the dashboard, in every alert, in every MCP response about signals, and in the audit report.

## Storage, keys, budget
- A SQLite file on the server (12). Database size and free disk on the admin page; warn at 70% of disk.
- BYOK: provider keys live in the server's `.env`, at install level (market data is shared by the install's accounts). Plug-ins read them; the web app never needs them.
- No paid service until free genuinely limits a robust system, and only with owner approval.

