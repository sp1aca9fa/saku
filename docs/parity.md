# testfol parity

External golden values for the backtest engine (requirements 13, "testfol parity"; 05, execution).
Saku backtests each case the owner exported from testfol on the server's stored data and compares
the summary stats. A misread rule that core and the reference implementation share shows up here
as a red layer E result. Code: `packages/plugin-sdk/src/jobs/parity.ts`; it runs in `pnpm verify`
and the weekly run.

Summary stats may be kept in this public file. Daily equity curves and saved testfol pages stay in
the private submodule (`private/`). A case stored by an earlier run that is missing from this run is red on every run, never a silent pass (a missing or unmounted `private/` makes every case missing), until its removal is recorded with the reason in `private/test/testfol/removed.json`, a list of `{ "name", "reason", "date" }` written by hand (a Saku choice; the private repo's git history is the audit trail, and the file is read as checked out, uncommitted edits included). A removed.json that is a symlink or not a file, not valid JSON or not a list, or that holds an entry without a valid name, a non-empty reason and a YYYY-MM-DD date, an entry with any other key, or a name twice (read by the strategy file's JSON reader, duplicate keys refused), is red ("removed.json is invalid: ...") and removes nothing. An honored removal is no check result: it fails nothing and is counted neither checked nor passed. The run logs it every time as `<name>: removed <date>: <reason>`, and the first run that honors it appends an activity log row `parity.case_removed` (name, date, reason), so the removal stays on record even when removed.json was never committed (once per name and date; a new reason under the same name and date appends nothing). An entry naming a case that is neither present nor past is ignored. A case folder present in this run whose name is in removed.json is red ("listed in removed.json: delete the entry to run it"). The past cases are the distinct names, read as the message prefix up to the first `: `, over every stored `testfol_parity` row of every run (the missing ones included); a prefix that fails the name rule is not a past case. A missing cases folder makes every past case missing (red); with no past case it gives no results and a log line. Every entry of the cases folder except removed.json and names starting with `.` (skipped) is a case: a symlink or an entry that is not a folder is red (`not a case folder: <name>`). A case folder name holds only `A-Z`, `a-z`, `0-9`, `_` and `-`; another name is red (`invalid case name: <name>`). These rows put the reason first, so their prefix fails the name rule and never becomes a past case; only a folder with a valid name writes `<name>: ...`. Names are compared exactly, and two folder names equal ignoring letter case are both red.

## A case

A folder `private/test/testfol/<case>/` (private) holding `case.yaml` or `case.json` (not both; JSON shown):

```json
{
  "strategy": {
    "name": "Example trend",
    "account": "taxable",
    "execution": "same_close",
    "safeState": { "holdings": [{ "ticker": "CASH_USD", "weight": 100 }] },
    "evaluation": { "frequency": "daily" },
    "signals": [
      {
        "id": "trend",
        "type": "compare",
        "left": { "indicator": "price", "ticker": "SPY", "totalReturn": true },
        "op": ">",
        "right": { "indicator": "sma", "ticker": "SPY", "length": 200, "totalReturn": true },
        "tolerancePct": 3
      }
    ],
    "allocations": [
      { "name": "Risk on", "when": { "all": ["trend"] }, "holdings": [{ "ticker": "SPY?L=3&E=0.9&SW=1.1&SP=0.4", "weight": 100 }] },
      { "name": "Cash", "holdings": [{ "ticker": "CASH_USD", "weight": 100 }] }
    ]
  },
  "from": "1994-01-25",
  "to": "2026-10-28",
  "stats": { "cagr": 0.1532, "maxDrawdown": -0.4211, "switches": 57 },
  "testfolTickers": { "SPY?L=3&E=0.9&SW=1.1&SP=0.4": "SPY?L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX" }
}
```

(The numbers above are made up.) A case is read from `case.yaml` (requirements 13) or `case.json`, the same fields as above, by the strategy file reader (`parseStrategyYaml` for `case.yaml`, its JSON reader for `case.json`; duplicate keys refused). A folder whose files named `case.*` (any letter case) are not exactly one of `case.yaml` or `case.json` is refused, naming them (red: which one counts would be a guess). The folder layout is the one the requirements name.

Rules, each checked; a case that breaks one is refused (red, "cannot run", with the reason):
- `strategy`: a valid Saku strategy with `"execution": "same_close"` written out (testfol's timing;
  an omitted execution means `next_open`). Same-close trading is not achievable in practice: it
  trades at a close that is not yet known. It exists only for this comparison.
- Real tickers only: SPY, not SPYSIM (any ticker ending in `SIM` is refused). Synthetic leverage is allowed with `E`, `SW` and `SP` written out (`SPY?L=3&E=0.9&SW=1.1&SP=0.4`; a leveraged ticker without all three is refused). A case runs under the current engine model (a case is not a registered version, `docs/indicators.md` "Version freeze"), whose `testfol` synthetic formula charges testfol's defaults (read: https://testfol.io/help "By default, L is 1
  (resulting in no change), SW is 1.1, and SP is sgn(L) * 0.4%."; "By default, E is 0%, but adds an
  extra 0.333% for every point of negative leverage, or 0.5% for every point of positive leverage
  above 1."). So the case file writes `L`, `E`, `SW` and `SP` as testfol ran them (`SPY?L=3&E=0.9&SW=1.1&SP=0.4`): a leveraged ticker (L not 1) in the case file (`case.yaml` or `case.json`) without `E`, `SW` and `SP` all written is refused (E so that no case rests on Saku's reading of testfol's E default), since a gap in them (at 3x, about 0.2 x the cash rate + 0.88 points a year from SW and SP, and 1.0 more from E's default) can hide inside the 0.3-point CAGR tolerance. testfol runs every case with `FR=CASHX` written (read: https://testfol.io/help "These are equivalent and represent the performance of a continuous investment in 3-month Treasury Bills."). Saku finances with DTB3, the 3-month T-bill rate, so testfol's default financing rate never enters a case. `FR` in the strategy is refused (the ticker grammar: Saku finances with the cash rate). A case with L < 0 is refused for now, since it cannot write `SP` until the testfol check of its sign, and 0 < L < 1 is refused (the engine refuses such a holding before computing, in every backtest and evaluation, parity cases and drafts included; strategy check and registration report it first, `fractionalLeverage`).
- `testfolTickers`: each holding but cash (any allocation's and the safe state's) as testfol ran it, required when the strategy may hold a ticker with parameters (`{"SPY?L=3&E=0.9&SW=1.1&SP=0.4": "SPY?L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX"}`). Parity refuses: a holding left out, a name that is no holding, a testfol ticker it cannot read (keys `L`, `E`, `SW`, `SP` as plain decimals and `FR`, each once), another base, an `L`, `E`, `SW` or `SP` that differs from the strategy's (each written on both sides or on neither; `L` 1 and no `L` are the same), a leveraged holding whose testfol ticker lacks `FR=CASHX`, and an `FR` other than `CASHX` (`packages/plugin-sdk/src/jobs/parity.ts`, `testfolTickerErrors`). A case stored before this rule has no `testfolTickers` and is refused until it is added.
- Every indicator operand writes `totalReturn` out (a threshold has none, and the schema refuses one there; `true` is testfol's reading, requirements 05
  "Signals"). An omitted value would read by the
  engine model (total return under the current one), so a case writes it out and its series does not depend
  on how the model reads an omitted value; parity refuses an indicator operand without it (built; it checks whether the
  field is written).
- `from`: the first day of testfol's results, on or after 1993-02-01. Every ticker the case reads
  must have stored bars on or before `from`, and Saku must decide on `from` itself: every signal already has a value that day (its warm-up done on stored data before it). A first decision after `from` refuses the case.
- `to`: the last day of testfol's results; a trading day with stored bars (Saku must decide on it).
- `stats.cagr`: a fraction (0.1532 for 15.32%). `stats.maxDrawdown`: a negative fraction (-0.4211
  for a 42.11% drawdown). `stats.switches`: required, a whole number (requirements 13 sets a
  tolerance for it, so a case without it would overstate parity).
- No other keys (a misspelled key is refused, not ignored).

## Exporting a case from testfol

Unverified until the first real case: these steps and where testfol shows each number.

1. Build the strategy in testfol's tactical allocation backtest with SPY (not SPYSIM), a start date
   on or after 1993-02-01, and testfol's default (same-close) timing (read: https://testfol.io/help "Allocation conditions are evaluated as true or false at the close of each trading day."; "The default is "Daily", meaning that switches occur as soon as the conditions change."; "The strategy is invested on the close of the specified start date."); a leveraged ticker written as in the rule above (`E`, `SW`, `SP` and `FR=CASHX` given, such as `SPY?L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX`); each signal's "Use total return" set as the case's `totalReturn`, after noting whether it started on for the first signal added on a new page in a fresh private browser window (testfol may keep settings from an earlier visit), before any setting was changed (a later or copied signal may take another's setting; kept with the saved page, step 2; Known differences) (read: https://testfol.io/help "follows the signal's Use total return setting").
2. Run it and save the page (or a screenshot) in `private/ops/` (private).
3. Note from the results: each ticker as testfol ran it (saved as `testfolTickers` in `case.json`, step 4), the first and last date of the results, CAGR, max drawdown, and the
   number of switches from the Trading Stats tab. testfol's definition of a switch is unverified
   until the first real case (Saku's is below).
4. Write the same strategy as Saku strategy JSON, a leveraged ticker with the `L`, `E`, `SW` and `SP` testfol ran and without `FR` (`SPY?L=3&E=0.9&SW=1.1&SP=0.4`) (check it with `pnpm strategy check <file>`),
   add `"execution": "same_close"` and `testfolTickers` (step 3), and save `private/test/testfol/<case>/case.json` as above.
5. Run `pnpm verify` on the server. The log shows one `Layer E testfol_parity` line per case.

## How Saku computes the case

- Decisions from the whole stored history up to `to`: indicators and tolerance bands warm up on
  data before `from`.
- The equity curve from `from` (a day Saku decides on) to `to`, trading at each
  decision's close (`same_close`), starting at 1.
- CAGR over calendar time (365.25-day years) from the first to the last day of the curve; max
  drawdown on daily closes; a switch is any change of the holdings list after the first entry (a
  ticker or a weight; a reorder of the same holdings is no trade and no switch).
  Synthetic leverage uses the current model's `testfol` formula (`docs/indicators.md` "Synthetic leverage"; requirements 05): per covered day held (`docs/indicators.md` "Returns"), return = L * r - SW * (L - 1) * (cash rate + SP) / 100 / 252 - E / 100 / 252, with testfol's defaults where a key is not written (a leveraged case writes `SW` and `SP`) and that day's cash rate as known before its open. A synthetic holding's day at or below -100% (from a base return that is finite and above -100%) leaves it at 0 (the result lists each floored day, and the message names how many and the first); a base day at or below -100% or not finite stops the run, so the case cannot run; a curve that reaches 0 gives no CAGR or drawdown, so the case cannot run.
- A slippage or fee the case's strategy omits is read as 0 (the case is testfol's run; a cost set in testfol is written out in the strategy).
- A session from `from` to `to` on which Saku has no decision refuses the case: Saku would hold the safe state there, while testfol errors (requirements 05, "Deviation from testfol").
- Data health from each ticker's first stored bar through `to`, by each stored bar's latest
  grade. Warm-up days count: they feed the indicators, and band state starts at each
  comparison's first valid value (among the dates every signal ticker has a bar) and carries into the first decision, so a bad day before `from` can change the curve. A red or ungraded day, or a session
  without a stored bar, for any ticker the case reads refuses the case (the message names the
  ticker, the count and the first date). Yellow days are computed and counted in the message; the
  status still follows the tolerances. A case that may hold cash or a leveraged ticker (in an allocation or the safe state; the safe state's cash can only add a refusal, never change a pass) is also graded on the cash rate on every day from `from` to `to` that the backtest reads it (decision days, sessions and covered days between them; warm-up days are not graded, since no indicator reads the rate). The lag is the number of business days of the cash series' calendar strictly between the last known value's date and the day. The usual value, from two business days before, is 1 behind and green. No cash source, no known value, more than 5 business days behind, or a day outside the years the cash series' calendar covers refuses the case. A value 2 to 5 behind is computed and counted in the message.
- Every result with backtest numbers starts with the label `same_close (not achievable)`; a refused case ("cannot run: ...") shows no numbers.

## Tolerances (requirements 13, never widened)

| Stat | Tolerance |
|---|---|
| CAGR | +/- 0.3 percentage points (absolute) |
| Max drawdown | +/- 1.0 percentage points (absolute) |
| Switches | +/- 5% of testfol's count (today's code also allows 1 switch on any count; requirements 13 does not say so, so this is not approved: C98) |

A case is green when every stat is within its tolerance, red otherwise or when it cannot run.
Every case is stored in full each run (green included: ours, testfol's, the difference and the
window). A red case fails the run and alerts the admins; it stays red on every run until its cause is fixed: a Saku bug in the code, or, for an accepted testfol convention, by re-exporting the case from testfol with settings that match Saku's (testfol's numbers are never edited by hand). Either way the cause is recorded below. The stored deviation is the worst |difference| / tolerance over the stats (above 1
is outside).

## Results

| Case | Period | Stat | testfol | Saku | Difference | Status | Date |
|---|---|---|---|---|---|---|---|

## Known differences

Each difference found, its cause and whether it is accepted (a documented testfol convention) or a
Saku bug (fixed). Still to check on the first real case: which rate testfol finances `?L=` with by default (its LETF presets use EFFRX, read: https://testfol.io/help "using EFFRX financing"; Saku uses DTB3, requirements 04; cases avoid it by running with `FR=CASHX`), whether testfol warms indicators up on data before its start date the way Saku does, whether testfol's CAGR annualizes by calendar time or by 252 trading days a year (its CAGR indicator uses 252, read: https://testfol.io/help "The CAGR indicator is the annualized version of the Return indicator, using (1 + return)^(252 / lookback) - 1."; its DCA money-weighted return uses calendar days, read: https://testfol.io/help "It annualizes using actual calendar days / 365.25"; Saku uses 365.25-day years), which rate testfol's cash holding earns (Saku: DTB3), and whether a newly added testfol signal starts with Use total return on (requirements 05 "Signals"; noted in step 1; if it starts off, the help sentence and the setting disagree: the difference is recorded here and settled through `/build` section 9 (its Fixes step, then the owner if a difference remains, `docs/agents.md` "Owner decides"), and until then the current model's `omittedTotalReturn` stays `total-return`, a version frozen with `price` keeping it).

| Case | Difference | Cause | Decision | Date |
|---|---|---|---|---|
| Dividend timing | Saku's total-return index reinvests on the ex-date (`docs/indicators.md` "Series"); testfol's help gives the distribution date for its Portfolio Backtester's "Invest dividends" box (read: https://testfol.io/help "Checking the "Invest dividends" box on a portfolio will reinvest all dividends into their respective assets on the distribution date.") and does not say which date its tactical allocation uses, for holdings or for signals | Unverified | Tracked until two short testfol cases show it, each from the session before an SPY ex-date to before its payable date (the issuer's distribution history). Both are hand readings kept with their saved pages (step 2), not case files: a case file holds only `stats`, and a case testfol differs on would fail every `pnpm verify`. Holdings: SPY 100 in both allocations of one signal (a strategy with no signals is not built yet, requirements 05 "Allocations"). Signals: fund A while SPY's `return` with `length` 1 (testfol's lookback 1) and `totalReturn: true` (tolerance 0) is above 0, fund B otherwise. A and B have no ex-date in the window, and there is no cash, because testfol's cash rate is unchecked. The case starts on a session where that return is below -0.05% and decides on an ex-date where Saku's total return is at least 0.05% and the price-only return at most -0.05%, with B's return and A's on the next session at least 0.1% apart. Each is read by testfol's Cumulative Return, which its Tactical Allocation help lists (read: https://testfol.io/help "Cumulative Return is the cumulative return over the backtest period (ending value divided by starting value minus 1)."). The reading is testfol's value less Saku's, set against the gap the distribution date would give (holdings: about minus D / the previous close, D the dividend per share; signals: B's return less A's on the session after the ex-date). Within half that gap of 0 means the ex-date; within half of it of the gap, the distribution date; anything else is recorded as unexplained. First confirm that testfol's Return takes a lookback of 1 and follows Use total return. Saku keeps the ex-date until the cases are read; a difference they show is settled through `/build` section 9 (its Fixes step, then the owner if a difference remains, `docs/agents.md` "Owner decides") | 2026-11-29 |
| Synthetic leverage costs (legacy `saku-v0` model) | testfol charges SW 1.1, SP sgn(L) * 0.4% and E 0.5% per point above 1 by default, and floors a day at -100%; `saku-v0` charges no SW or SP, reads an omitted E as 0 and refuses a day at or below -100% | read: https://testfol.io/help "The total annual cost of leverage is then calculated as SW * (L-1) * (FR+SP)."; read: https://testfol.io/help "The maximum single-day loss for a leveraged ticker is capped at -100%." | Built as the `testfol` model (C43, 2026-11-19): cases run under it and `case.json` writes the keys testfol ran (`testfolTickers`); versions frozen under `saku-v0` keep it | 2026-11-19 |
| Breakouts | testfol has "% Below High" / "% Above Low" (today included, lookback at least 2); Saku has N-day `high`/`low` (lookback at least 1) and writes a breakout as price > N-day high, delay 1 | Different indicators (C33); read: https://testfol.io/help "High and low are the highest and lowest closing values in the trailing lookback, including the current close." | Recorded, not followed until C63 | 2026-11-18 |
| Average drawdown | testfol averages the drawdown over every day below the all-time high; Saku averages the episodes' deepest points (`docs/analytics.md`) | Definition (C36); read: https://testfol.io/help "Avg Drawdown is the average drawdown depth across all days when the portfolio is below an all time high." | Recorded, not followed until C63 | 2026-11-18 |
| Downside deviation target | Saku's target is the cash return (`docs/analytics.md`); testfol's is 0 (it uses only negative returns) | Definition (C36); read: https://testfol.io/help "Downside Deviation: standard deviation-like risk measure that only uses negative returns" | Recorded, not followed until C63 | 2026-11-18 |
| Drawdown sign | testfol's Drawdown indicator is a positive magnitude (10% down = 10); Saku's `drawdown` is negative (-10) | Convention (C63); read: https://testfol.io/help "The Drawdown indicator is the magnitude of the percent drawdown of the specified ticker." | Recorded, not followed until C63 | 2026-11-18 |
| Synthetic leverage with `next_open` | A night move that takes the open value to 0 or below makes the holding worthless from that open, even when the day's close-to-close return stays above -100%; testfol's daily floor applies to the close-to-close return | Saku splits each session at the open (`next_open`); testfol floors the daily return | Recorded (`docs/indicators.md` "Synthetic leverage") | 2026-11-18 |
| Synthetic leverage financing and expense on a `next_open` split day | Saku charges the whole day's financing and expense in the open value; how testfol accrues them is not stated (it trades at closes) | Unverified | To check with a testfol run | 2026-11-18 |
| Synthetic expense default | Saku reads E as 0.5 * max(0, L - 1) + 0.333 * max(0, -L), linear in L, 0.333 as quoted (Saku's reading of testfol's default, never tuned). At L = -3 this gives 0.999% | Unverified: testfol's help gives "for every point" without a formula; read: https://testfol.io/help "adds an extra 0.333% for every point of negative leverage, or 0.5% for every point of positive leverage above 1."; read: https://testfol.io/help "The default value for E assumes a typical 1% expense ratio for -3x and 3x LETFs" (1% at -3x suggests 1/3 a point) | To check with testfol runs (L = -3, non-integer L); a correction is a new `synthetic` model value, and frozen versions keep this one | 2026-11-18 |
| Synthetic spread written with L < 0 | Saku refuses a written `SP` with L < 0; the default sgn(L) * 0.4% applies | Unverified: testfol's LETF Slippage tool signs a written spread by L (read: https://testfol.io/help "For inverse leverage, the spread is signed as a lending spread, so a 0.50% input is modeled as SP=-0.50%."); whether the `SP` ticker parameter is signed the same way is not stated | Refused until a testfol run (`?L=-3&SP=0.5` against `?L=-3&SP=-0.5`) | 2026-11-18; parity cases with L < 0 are refused until then (`docs/parity.md` "A case") |
| Synthetic leverage with 0 < L < 1 | Saku refuses 0 < L < 1 under the testfol formula. Read as written, SW * (L-1) * (FR+SP) credits 1.1 x (1 - L) x (cash rate + 0.4) by default, more than cash | Unverified: read: https://testfol.io/help "Borrowing spread is an extra annual spread added on top of the financing rate for leverage above 1x." | Refused until a testfol run | 2026-11-18 |
| Synthetic ticker bought again after going to 0 | A later buy at an open above 0 starts a fresh daily-reset position; a buy at an open worth 0 or below is 0 from that open | Unverified: testfol's help states the -100% cap, not what a later buy holds | To check with a testfol run | 2026-11-18 |
| Financing with FR=CASHX against DTB3 | Saku finances with DTB3 as published (a discount rate), testfol's CASHX is a T-bill return series | Unverified: DTB3 as published earns 0.108 point a year less than the 3-month bill at 5% (computed, indicators.md "Cash"; 0.145 at 6.2%). As a rate per session x 252 the gap is 0.102 at 5% and 0.137 at 6.2%. Saku finances at that rate, so held wholly at 3x its CAGR is higher by about 2.2 (SW x (L - 1)) x that per-session gap x (1 + the 3x holding's own CAGR). That is 0.23 point a year at 5% and 0.30 at 6.2% for a flat holding, and less for a falling one (0.24 at 6.2% for one losing 20% a year). It exceeds the 0.3 CAGR tolerance alone only for a holding gaining about 33% a year or more at 5%, or not losing at 6.2%. A cash-only case is lower by the gap (0.11 at 5%), also inside the tolerance. A switching case can cancel the two. | To check with a case held wholly at 3x over a high-rate window in which the 3x holding gains, and a cash-only case, not a switching case alone. The check reads the signed CAGR difference against these predicted values, not only the pass or fail result | 2026-11-18 |
