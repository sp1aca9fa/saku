# 03. Assets

The asset universe is an admin choice. Each tier needs its own data gate before its tickers are usable in strategies. Its definition is due by stage C2 (C89). Not built yet: today the only gate is A1's, computed over the symbols active when it runs. A symbol imported after the A1 gate has passed is judged by no tier gate, only by the full-history check below. Tier 2's gate is due by F2: how a series is graded (its sources, staleness by its release schedule, its full history).
- Every ticker, in a default tier or added by an admin, is usable only after passing the data quality checks (04) over its full history. Built for registration: every ticker a strategy reads or holds, its safe state included, must be an active symbol whose latest full-history run succeeded and graded it from its first stored bar through the latest final session with no red day (yellow is allowed). Cash tickers are left out because they have no bars, and a synthetic ticker is checked as its base. Old red days are resolved by fixing their causes, or by an admin's "explained" mark when that fails after real effort (decisions log 2026-11-01; the mark is not built yet). Not built yet for drafts and backtests.
- Every change to a symbol's tier, asset class, currency, leverage factor, underlying, issuer, index series, domicile or active flag, by any command or page, goes through the revision log (old value, new value, time and a stated reason), filling an empty one included, never by a silent overwrite (decisions log, C38). A source fills the inception date and exchange once where empty and never overwrites them; an admin's correction of either goes through the revision log (not built yet).
- The templates' asset classes are `equity`, `bond`, `commodity` and `real_estate`. Tax eligibility reads them (`docs/plugins.md` "eligibility").
- The UI states each asset's history length and which crisis periods it covers. An asset's own coverage counts from its first stored bar, as in `docs/analytics.md` "Crisis replays". A strategy's coverage starts at its first evaluated date: the first date on which every ticker it may hold has a bar (any allocation's and the safe state's) and every signal is defined, which is each signal ticker's first bar plus its indicator's warm-up (`docs/indicators.md`; `docs/strategy-library.md` "One history"). While backtests use a leveraged fund's twin, the fund counts from its `underlying`'s first bar. A crisis window covered in part or in whole through a twin counts as covered (`docs/robustness-score.md` "Covered") and is labeled synthetic.

The tiers below are the default universe (US-listed ETFs, which the strategy library is built on).

| Tier | Assets | When | Notes |
|---|---|---|---|
| 0 (core) | SPY, SSO, UPRO, SPXL, QQQ, QLD, TQQQ, IEF, TLT, GLD. Cash (USD and the base currency, see 05). | Stage A | SPY-centric. Thin slice (A2) uses SPY, SSO, UPRO and cash. Short histories: QQQ from 1999, IEF and TLT 2002, GLD 2004 (no history before their first bar). Leveraged funds: SSO and QLD from 2006, SPXL 2008, UPRO 2009, TQQQ 2010. Through a leveraged fund's first stored bar, backtests use its synthetic twin: 05 "Synthetic leverage" on the fund's `underlying` at its leverage factor, financed as `docs/strategy-library.md` Q1 for every strategy (SW 1, SP 0 until C64 is answered), with E = the fund's expense ratio. The twin's return runs through that bar's close and the real fund's from its next session, with no trade, cost or tax at the switch (Q1). Whole-share runs refuse synthetic holdings, so they start at the real fund's first stored bar, labeled. The twin is labeled in every result and is never stored or used as a signal operand. Not built yet; no field stores the expense ratio yet. |
| 1 | VT, VTI, IWM, EFA, VWO, SHY, AGG, TIP, VNQ, DBC, sector ETFs (the 11 in `templates/universe/us-etf-tier1.json`) | C2 | Benchmarks and diversification; alternatives via ETF proxies. Shortest histories (they miss the 2008 crisis window, which starts 2007-10-09, `docs/robustness-score.md`): VT from 2008, XLRE 2015, XLC 2018. The other Tier 1 start dates are listed by C2. |
| 2 | Signal inputs, never tradable: FRED `BAMLH0A0HYM2`, `T10Y2Y`, `NFCI`, `UNRATE`, `VIXCLS`, `SP500` | F2 | Regime filters. A signal decided at D's close reads each series through `asOf` as known by that close, never by observation date (no look-ahead), in backtests and the forward record alike. Each series' publication time (as 04 states for `DTB3`) and when a vintage dated D counts as known are due by F2; a revised series (`UNRATE`, `NFCI`) is read from its stored vintages only, so none is read before its first vintage (assumed; checked by F2). FRED history limits, counted back from Saku's first import: `BAMLH0A0HYM2` the last 3 years only (since April 2026), so a filter on it backtests at most that far unless a longer licensed source is added; `SP500` the last 10 years (a price index, without dividends). FRED keeps no vintages for `SP500`, so it is known only from Saku's fetch time (`docs/data-pipeline.md` "Series"). Read through `asOf`, it has no value before the first fetch, and how a filter on it is backtested is due by F2. F2 also checks which Tier 2 series ALFRED keeps vintages for, and whether values that FRED later drops stay readable. `SP500` is already imported from stage A as the independent index check (04). Whether `T10Y2Y` (a spread FRED computes) is imported or computed from its two yields is due by F2 (C90). |
| 3 | Large-cap US stocks | Later | Survivorship caveats. |
| 4 (optional) | Local-market ETFs and mutual fund NAVs (e.g. Japanese funds such as eMAXIS, through a plug-in) | Later | Until a source exists, labeled US ETF proxies. |
| 5 (optional) | Crypto | Later | 24/7 calendar. |

Sources for the dates and limits above:
- read: https://www.proshares.com/our-etfs/leveraged-and-inverse/sso "6/19/06"
- read: https://www.proshares.com/our-etfs/leveraged-and-inverse/qld "6/19/06"
- read: https://www.proshares.com/our-etfs/leveraged-and-inverse/upro "6/23/09"
- read: https://www.proshares.com/our-etfs/leveraged-and-inverse/tqqq "2/9/10"
- read: https://www.ishares.com/us/products/239456/ishares-7-10-year-treasury-bond-etf "Jul 22, 2002" (IEF)
- read: https://www.ishares.com/us/products/239454/ishares-20-year-treasury-bond-etf "Jul 22, 2002" (TLT)
- read: https://www.spdrgoldshares.com/usa/gld/ "November 18, 2004"
- read: https://www.ssga.com/us/en/intermediary/etfs/the-communication-services-select-sector-spdr-fund-xlc "Jun 18 2018"
- read: https://www.ssga.com/us/en/intermediary/etfs/the-real-estate-select-sector-spdr-fund-xlre "Oct 07 2015"
- read: https://fred.stlouisfed.org/series/BAMLH0A0HYM2 "Starting in April 2026, this series will only include 3 years of observations. For more data, go to the source."
- read: https://fred.stlouisfed.org/series/SP500 "FRED and its associated services will include 10 years of daily history for Standard & Poors and Dow Jones Averages series."
- read: https://fred.stlouisfed.org/series/T10Y2Y "Series is calculated as the spread between 10-Year Treasury Constant Maturity (BC_10YEAR)"
- read: https://www.invesco.com/qqq-etf/en/home.html "Data is as of Invesco QQQ ETF inception date of March 10, 1999."
- read: https://www.direxion.com/uploads/SPXL-SPXS-Fact-Sheet.pdf "Inception Date 11/05/2008 11/05/2008"
- read: https://fund-docs.vanguard.com/F3141.pdf "Inception date 2008-06-24"
- read: https://fred.stlouisfed.org/series/SP500 "Since this is a price index and not a total return index, the S&P 500 index here does not contain dividends."
- The twin switch and coverage use each fund's first stored bar, so only these notes depend on the dates above.

No intraday data. Revisit only if auto-execution is ever added.

