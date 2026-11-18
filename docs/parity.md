# testfol parity

External golden values for the backtest engine (requirements 13, "testfol parity"; 05, execution).
Saku backtests each case the owner exported from testfol on the server's stored data and compares
the summary stats. A misread rule that core and the reference implementation share shows up here
as a red layer E result. Code: `packages/plugin-sdk/src/jobs/parity.ts`; it runs in `pnpm verify`
and the weekly run.

Summary stats may be kept in this public file. Daily equity curves and saved testfol pages stay in
the private submodule (`private/`). A case stored by an earlier run that is missing from this run is red on every run, never a silent pass (a missing or unmounted `private/` makes every case missing), until an admin records its removal with the reason (how is set when built). Not built yet: today, no cases folder gives no results and only a log line.

## A case

A folder `private/test/testfol/<case>/` (private) holding `case.json`:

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
      { "name": "Risk on", "when": { "all": ["trend"] }, "holdings": [{ "ticker": "SPY?L=3&E=0.9", "weight": 100 }] },
      { "name": "Cash", "holdings": [{ "ticker": "CASH_USD", "weight": 100 }] }
    ]
  },
  "from": "1994-01-25",
  "to": "2026-10-28",
  "stats": { "cagr": 0.1532, "maxDrawdown": -0.4211, "switches": 57 }
}
```

(The numbers above are made up.) Today the case is read from `case.json`. Requirements 13 name YAML (the `yaml` parser is approved and used for strategy files); reading a YAML case is not built yet. The folder layout is the one the requirements name.

Rules, each checked; a case that breaks one is refused (red, "cannot run", with the reason):
- `strategy`: a valid Saku strategy with `"execution": "same_close"` written out (testfol's timing;
  an omitted execution means `next_open`). Same-close trading is not achievable in practice: it
  trades at a close that is not yet known. It exists only for this comparison.
- Real tickers only: SPY, not SPYSIM (any ticker ending in `SIM` is refused). Synthetic leverage is allowed with `E` written out (`SPY?L=3&E=0.9`; the refusal of a leveraged
  ticker without `E` is not built yet). Until requirements 05's testfol formula is built (C43), Saku
  reads an omitted `E` as 0 and charges no `SW` or `SP`. So testfol runs the ticker with those costs
  written out (`SPY?L=3&E=0.9&SW=1&SP=0`), while `case.json` keeps `SPY?L=3&E=0.9` (Saku refuses
  `SW` and `SP` until C43 is built). With testfol's defaults (read: https://testfol.io/help "By default, L is 1
  (resulting in no change), SW is 1.1, and SP is sgn(L) * 0.4%."; "By default, E is 0%, but adds an
  extra 0.333% for every point of negative leverage, or 0.5% for every point of positive leverage
  above 1."), a 3x holding costs about 0.2 x the cash rate + 0.88 percentage points a year more in
  testfol with `E` written, and 0.2 x the cash rate + 1.88 with `E` omitted, on the days it is held.
  The CAGR gap is about that times the share of days held, so it can exceed the 0.3-point tolerance
  or hide inside it.
- Every indicator operand writes `totalReturn` out (a threshold has none, and the schema refuses one there; `true` is testfol's reading, requirements 05
  "Signals"); the schema still defaults it to false. The refusal of an indicator operand without it is not
  built yet.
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
   on or after 1993-02-01, and testfol's default (same-close) timing (read: https://testfol.io/help "Allocation conditions are evaluated as true or false at the close of each trading day."; "The default is "Daily", meaning that switches occur as soon as the conditions change."; "The strategy is invested on the close of the specified start date."); a leveraged ticker written as in the rule above (`E` given, plus `SW=1&SP=0` in testfol only); each signal's "Use total return" set as the case's `totalReturn` (read: https://testfol.io/help "These use price or total-return history according to Use total return").
2. Run it and save the page (or a screenshot) in `private/ops/` (private).
3. Note from the results: each ticker as testfol ran it, the first and last date of the results, CAGR, max drawdown, and the
   number of switches from the Trading Stats tab. testfol's definition of a switch is unverified
   until the first real case (Saku's is below).
4. Write the same strategy as Saku strategy JSON, a leveraged ticker without `SW` and `SP` (`SPY?L=3&E=0.9`; check it with `pnpm strategy check <file>`),
   add `"execution": "same_close"`, and save `private/test/testfol/<case>/case.json` as above.
5. Run `pnpm verify` on the server. The log shows one `Layer E testfol_parity` line per case.

## How Saku computes the case

- Decisions from the whole stored history up to `to`: indicators and tolerance bands warm up on
  data before `from`.
- The equity curve from `from` (a day Saku decides on) to `to`, trading at each
  decision's close (`same_close`), starting at 1.
- CAGR over calendar time (365.25-day years) from the first to the last day of the curve; max
  drawdown on daily closes; a switch is any change of the holdings list after the first entry (a
  ticker or a weight; a reorder of the same holdings is no trade and no switch).
  Synthetic leverage uses today's built formula (`docs/indicators.md` "Synthetic leverage"; requirements 05's testfol formula with SW and SP is not built yet, C43): per covered day held (`docs/indicators.md` "Returns"), return = L * r - (L - 1) * cash rate / 100 / 252 - E / 100 / 252, with E 0 unless set and that day's cash rate as known before its open. There is no -100% floor: a day whose growth is 0 or below stops the backtest and refuses the case (cannot run).
- A slippage or fee the case's strategy omits is read as 0 (the case is testfol's run; a cost set in testfol is written out in the strategy).
- A session from `from` to `to` on which Saku has no decision refuses the case: Saku would hold the safe state there, while testfol errors (requirements 05, "Deviation from testfol"). Not built yet: today the backtest holds the safe state there.
- Data health from each ticker's first stored bar through `to`, by each stored bar's latest
  grade. Warm-up days count: they feed the indicators, and band state starts at each
  comparison's first valid value (among the dates every signal ticker has a bar) and carries into the first decision, so a bad day before `from` can change the curve. A red or ungraded day, or a session
  without a stored bar, for any ticker the case reads refuses the case (the message names the
  ticker, the count and the first date). Yellow days are computed and counted in the message; the
  status still follows the tolerances. A case that may hold cash or a leveraged ticker (in an allocation or the safe state) is also graded on the cash rate on every day from `from` to `to` that the backtest reads it (decision days, sessions and covered days between them; warm-up days are not graded, since no indicator reads the rate). The lag is the number of business days of the cash series' calendar strictly between the last known value's date and the day. The usual value, from two business days before, is 1 behind and green. No cash source, no known value, more than 5 business days behind, or a day outside the years the cash series' calendar covers refuses the case. A value 2 to 5 behind is computed and counted in the message. Not built yet: today only the allocations' holdings make a case graded on the cash rate.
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
Saku bug (fixed). Still to check on the first real case: which rate testfol finances `?L=` with by default (its LETF presets use EFFRX, read: https://testfol.io/help "using EFFRX financing"; Saku uses DTB3, requirements 04), whether testfol warms indicators up on data before its start date the way Saku does, whether testfol's CAGR annualizes by calendar time or by 252 trading days a year (its CAGR indicator uses 252, read: https://testfol.io/help "The CAGR indicator is the annualized version of the Return indicator, using (1 + return)^(252 / lookback) - 1."; its DCA money-weighted return uses calendar days, read: https://testfol.io/help "It annualizes using actual calendar days / 365.25"; Saku uses 365.25-day years), and which rate testfol's cash holding earns (Saku: DTB3).

| Case | Difference | Cause | Decision | Date |
|---|---|---|---|---|
| Synthetic leverage costs (until C43 is built) | testfol charges SW 1.1, SP sgn(L) * 0.4% and E 0.5% per point above 1 by default, and floors a day at -100%; Saku's built formula charges no SW or SP, reads an omitted E as 0 and refuses a day at or below -100% | Saku's formula is not built yet (requirements 05, C43); read: https://testfol.io/help "The total annual cost of leverage is then calculated as SW * (L-1) * (FR+SP)."; read: https://testfol.io/help "The maximum single-day loss for a leveraged ticker is capped at -100%." | Cases are written with `SW=1&SP=0` and E in testfol until it is built | 2026-11-18 |
| Breakouts | testfol has "% Below High" / "% Above Low" (today included, lookback at least 2); Saku has N-day `high`/`low` (lookback at least 1) and writes a breakout as price > N-day high, delay 1 | Different indicators (C33); read: https://testfol.io/help "High and low are the highest and lowest closing values in the trailing lookback, including the current close." | Recorded, not followed until C63 | 2026-11-18 |
| Average drawdown | testfol averages the drawdown over every day below the all-time high; Saku averages the episodes' deepest points (`docs/analytics.md`) | Definition (C36); read: https://testfol.io/help "Avg Drawdown is the average drawdown depth across all days when the portfolio is below an all time high." | Recorded, not followed until C63 | 2026-11-18 |
| Downside deviation target | Saku's target is the cash return (`docs/analytics.md`); testfol's is 0 (it uses only negative returns) | Definition (C36); read: https://testfol.io/help "Downside Deviation: standard deviation-like risk measure that only uses negative returns" | Recorded, not followed until C63 | 2026-11-18 |
| Drawdown sign | testfol's Drawdown indicator is a positive magnitude (10% down = 10); Saku's `drawdown` is negative (-10) | Convention (C63); read: https://testfol.io/help "The Drawdown indicator is the magnitude of the percent drawdown of the specified ticker." | Recorded, not followed until C63 | 2026-11-18 |
| Synthetic leverage with `next_open` | A night move that takes the open value to 0 or below makes the holding worthless from that open, even when the day's close-to-close return stays above -100%; testfol's daily floor applies to the close-to-close return | Saku splits each session at the open (`next_open`); testfol floors the daily return | Recorded (`docs/indicators.md` "Synthetic leverage") | 2026-11-18 |
| Synthetic leverage financing and expense on a `next_open` split day | Saku charges the whole day's financing and expense in the open value; how testfol accrues them is not stated (it trades at closes) | Unverified | To check with a testfol run | 2026-11-18 |
