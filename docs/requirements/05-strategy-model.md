# 05. Strategy model

## Strategies
- Unlimited strategies; detail view; side-by-side comparison of up to 4.
- testfol-style model, extended. A feature testfol has is built as testfol does (parity testable). A feature testfol lacks is built as a Saku-only feature, labeled as such wherever shown and checked by the reference implementation only:
  - **Signals:** comparisons of indicators or thresholds; options `totalReturn` (default true, as testfol, read: https://testfol.io/help "All allocations and signals assume dividends are reinvested, i.e. the total return of tickers is used"; `false` reads split-adjusted prices without dividends, as testfol's per-signal "Use total return" setting (read: https://testfol.io/help "These use price or total-return history according to Use total return"; the price series testfol reads then is not confirmed, tracked); not built yet: the schema defaults to false, so until built, check and registration refuse an operand without an explicit `totalReturn`), `tolerancePct` (symmetric hysteresis, as testfol: in percentage points on a comparison where either side is a percent-unit indicator (as testfol: `return`, `volatility`, `drawdown` in v1; VIX and Treasury yields from F2), relative to the reference otherwise); each indicator has its own `delayDays` (default 0): a lag applied after the indicator is computed, so it outputs its value from N trading days earlier (testfol's delay; trading days at any timeframe; negative delays refused, they would read the future; combined signals add no delay of their own (read: https://testfol.io/help "They inherit their sources' timing and tolerance, with no additional delay"). A whole number of the ticker's trading sessions. A session N back that has no value gives no value (no decision that day, never a guess). The indicator's lookback reaches N sessions further back, and so do its red-in-lookback window (04, 10 + N sessions) and its stand-in reads. Not built yet); derived (NOT) and aggregate (AND/OR) signals; **ensemble signals** (M member comparisons; true when at least N are true, N = the smallest whole number >= threshold x M, computed in decimal, as testfol's "At least N" (read: https://testfol.io/help "Require All, Any, At least N, At most N, or Exactly N conditions to match"); the count is exact and gets no near-tie rule; the share agreeing (count / M) is also output, read only by ensemble-share scaling).
  - **Allocations:** ordered priority chain with any number of fallbacks; first allocation whose conditions are true is active; last is an unconditional fallback. **Filtered fallbacks** through the chain (e.g. bonds only if bonds are above their own trend, else cash).
  - **Holdings:** fixed weights; **ranked blocks** (top N by an indicator, built as testfol's ranked allocations; details its documentation leaves open, such as ties, are checked with testfol runs before they are built); **exposure scaling**, written as testfol-style allocations: volatility steps (target T, measured volatility V; an ordered chain read from the top: 3x while V < T/3, else 2x while V < T/2, else 1x while V < T, else the fallback (cash); thresholds are written in the YAML rounded to 2 decimals, as in strategy-library.md, and the YAML value is the one compared; tolerance and near-tie rules as below) become an ordered allocation chain; ensemble-share scaling (the share of members agreeing sets the weight of the risk fund, the rest in the fallback) becomes one allocation per count with an "exactly K members true" condition (risk-fund weight = K/M x 100 rounded to 2 decimals, the rest in the fallback, so the weights sum to 100; the YAML form of the "Exactly N" condition is set when built; not built yet). **Rebalancing within an allocation:** each allocation is rebalanced to its weights at its own frequency, as testfol (default daily), separate from the trading frequency, which times only switches.
  - **Drawdown circuit breaker** (optional, Saku-only): when the strategy's own value falls more than X% from its peak, it switches to the safe state until a re-entry rule the user sets is true (for example the normal signal true for N trading days in a row); the peak restarts from the value at re-entry. Shown as a breaker switch, not a signal change. The currency its drawdown is measured in is not settled yet; until it is, a strategy with a breaker is refused. The peak counts from its first value (in the forward record, from registration). On a day the strategy is red, the breaker is not checked and its peak is not updated. 0 < X < 100. Checked at every close and switched at the next execution, whatever the trading frequency. Re-entry: a condition over the strategy's signals (written like an allocation's `when`) true for N sessions in a row; the count starts the session after the trip, and every day the strategy is red (red in the lookback included) restarts it. On re-entry the strategy holds its normal allocation (for weekly or monthly, the last period-end one). Not built yet.
  - **Synthetic leverage:** `SPY?L=3&E=0.9`, as testfol: daily return = L * r - SW * (L - 1) * (cashRate + SP)/100/252 - E/100/252 (cashRate, SP and E in percent a year; cashRate read through `asOf` as known before each session; the /252 comes from testfol's LETF Slippage tool, not its ticker section; parity for `?L=` is not checked yet (tracked)), SW (swap multiplier) 1.1 and SP (spread, a year) sgn(L) * 0.4% by default, settable as testfol's ticker parameters `SW` and `SP`; L < 0 is an inverse fund (SP then the lending spread); L = 0 is refused (a Saku choice: testfol's help does not cover it). E defaults as testfol (read: https://testfol.io/help "By default, E is 0%, but adds an extra 0.333% for every point of negative leverage, or 0.5% for every point of positive leverage above 1."); a day's synthetic return is floored at -100%, as testfol (read: https://testfol.io/help "The maximum single-day loss for a leveraged ticker is capped at -100%."): the curve is then wiped out (no metrics, `docs/analytics.md` item 13) instead of the run failing.
  - **Cash:** `CASH_USD` (USD T-bill yield, carries FX exposure in base-currency terms) or `CASH_BASE` (the base currency's deposit rate, an admin setting; converting incurs FX spread and may realize taxable gains). Decision cards show the base-currency impact of either choice.
  - **Safe state** (required for every strategy, see 04).
  - **Trading frequency** (YAML `evaluation.frequency`): daily, weekly or monthly, as testfol: signals are evaluated at every close, and allocation switches happen only on the period's last session (or `offset` whole sessions before it) (read: https://testfol.io/help "Offset = n: Rebalancing occurs on the (n+1)-to-last trading day of the period"), as the exchange calendar lists it at that close. When that session turns out not to trade (an unscheduled closure), the switch happens at the next session. This is forced by no look-ahead (testfol is taken to use the calendar as it turned out, e.g. the week of 2001-09-10; not on its help page, tracked). Red data applies the safe state at any session. When the data is no longer red, the strategy goes back to the allocation decided at the last period end; if that period end was itself red, the first non-red close decides the allocation from the data as stored, as a period end would, and it holds to the next period end. A version registered mid-period holds the allocation decided at the last period end before its registration. Not built yet: the engine supports daily only (engine.ts:373). **Costs:** slippage (bps), fees and FX spread, defaulting to the install's broker cost settings (C2).
  - **Account type:** one of the account types the install's tax regime defines (07); every regime defines a `taxable` default. Tax-advantaged accounts where eligible.
- **Tolerance semantics** (as testfol; C39, C57): with t = tolerancePct, on a comparison where either side is a percent-unit indicator (as testfol: `return`, `volatility`, `drawdown` in v1; VIX and Treasury yields from F2) the band is in percentage points (read: https://testfol.io/help "For percent-based indicators (Return, Volatility, Drawdown, Win Rate, VIX, VIX3M, and all Treasury yield indicators), the tolerance is in absolute terms."): true when value > ref + t, false when value < ref - t; on any other comparison it is relative: true when value > ref + |ref| * t/100, false when value < ref - |ref| * t/100 (|ref| for a negative reference is a Saku choice: testfol's help does not state it; ref * (1 +- t/100) for a positive ref, the only case in v1); otherwise unchanged. Initial state on the first valid day (each comparison's own first day with both operand values, among the dates every signal ticker has a bar; its band state then carries through warm-up days before the strategy's first decision, as built; testfol's start is tracked): plain comparison (value > ref); a near-tie with ref on the first day is false (a Saku choice, the near-tie rule; indicators.md "Near-ties"). Verified against testfol parity. For `<` the band is mirrored: true when value < the lower edge, false when value > the upper edge; on the first day, value < ref.

## Execution model
- Signals are computed from a close once the day's data is final (the next morning in Japan); the earliest realistic trade is the next US session.
- `execution: next_open | next_close | same_close`. **Default: next_open** (with slippage) for backtests, forward tracking and alerts.
- `same_close` exists only for testfol parity tests and is labeled "not achievable: it trades at a close that is not yet known" wherever shown.
- Small amounts: optional whole-share modeling in backtests; the rebalance calculator always rounds to whole shares and shows residual cash.

## Versions and registration
- **Draft** strategies can be edited and backtested freely; they create no forward record.
- **Registering** a strategy creates an immutable StrategyVersion and starts its forward record. Edits to a registered strategy create a new draft. A registered version keeps the model it was registered under. Where a later engine change alters what its fields compute (tolerance units, rebalancing within an allocation, synthetic financing and expense defaults), the version keeps the earlier behavior, frozen into it at registration as its costs are (C2); the change applies to new versions.
- **Tamper-evident record:** each registration and each daily forward entry is hash-chained (each entry includes the hash of the previous), and chain heads are timestamped externally, daily by an RFC 3161 timestamp authority (system-design; signed git tags prove who, not when), so "registered no later than date X, and every day since" is provable (a timestamp proves the record existed by then).
- The forward record stores what was actually signaled at the time (including safe-state days); later recomputations are annotations, never edits.

## YAML
Canonical YAML validated by zod; visual builder and YAML round-trip without loss. Keys and values are language-neutral (names are free text). `account` refers to an account type key of the install's tax regime and is validated against it (not built yet: checked once a tax regime is installed, and until then only `taxable` is accepted; the schema accepts any key today, schema.ts:339).

```yaml
name: SPY 3x trend + vol filter (ensemble)
account: taxable
execution: next_open
safeState: { holdings: [{ ticker: SPY, weight: 100 }] }
evaluation: { frequency: daily }
costs: { slippageBps: 5, feePct: 0.1, fxSpreadPct: 0.2 }
signals:
  - id: A
    type: ensemble
    members:
      - { left: { indicator: price, ticker: SPY, totalReturn: true }, op: ">", right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }, tolerancePct: 3 }
      - { left: { indicator: price, ticker: SPY, totalReturn: true }, op: ">", right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }, tolerancePct: 3 }
      - { left: { indicator: price, ticker: SPY, totalReturn: true }, op: ">", right: { indicator: sma, ticker: SPY, length: 250, totalReturn: true }, tolerancePct: 3 }
    threshold: 0.5
  - id: B
    type: compare
    left:  { indicator: volatility, ticker: SPY, length: 20, totalReturn: true }
    op: "<"
    right: { threshold: 25 }
allocations:
  - name: Risk on
    when: { all: [A, B] }
    holdings: [{ ticker: "SPY?L=3&E=0.9", weight: 100 }]
  - name: Trend only
    when: { all: [A] }
    holdings: [{ ticker: SPY, weight: 100 }]
  - name: Cash
    holdings: [{ ticker: CASH_USD, weight: 100 }]
```

## Positions and journal
- Per user: a dated trade log (date, ticker, quantity, price, currency, fees, FX rate, account type); holdings derived; cash per currency.
- **Discipline journal** (v1): for each signal, the user records done / skipped / delayed (with date). Feeds the execution target and later the behavior-gap analysis.

## Entities
User, Device, BackupCode, LoginAttempt, AppSettings (admin, install-wide), UserSettings, NotificationChannel (per user), PluginInfo (descriptions saved by plug-ins), SourceRole, Symbol, Bar, IssuerRecord, BarRevision, FxRate, CheckResult, DataHealthStatus, Strategy (draft), StrategyVersion (registered), StrategyState, ForwardEntry (hash-chained), ChainAnchor (external timestamp), PaperPortfolio, Trade, CashBalance, JournalEntry, TaxAccount (per user, regime-defined type), QuotaLedger, TaxLot, LossCarryforward, Alert, FinderCriteria, FinderResult, RobustnessReport, EventCalendar, JobRun.

