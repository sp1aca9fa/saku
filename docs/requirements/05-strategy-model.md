# 05. Strategy model

## Strategies
- Unlimited strategies; detail view; side-by-side comparison of up to 4.
- testfol-style model, extended. A feature testfol has is built as testfol does (parity testable). A feature testfol lacks is built as a Saku-only feature, labeled as such wherever shown and checked by the reference implementation only:
  - **Signals:** comparisons of indicators or thresholds; options `totalReturn`, `tolerancePct` (symmetric hysteresis, as testfol: in percentage points on a comparison where either side is a percent-unit indicator (as testfol: `return`, `volatility`, `drawdown` in v1; VIX and Treasury yields from F2), relative to the reference otherwise); each indicator has its own `delayDays` (default 0): a lag applied after the indicator is computed, so it outputs its value from N trading days earlier (testfol's delay; trading days at any timeframe; negative delays refused, they would read the future; combined signals add no delay of their own); derived (NOT) and aggregate (AND/OR) signals; **ensemble signals** (vote across several signals; output = share agreeing).
  - **Allocations:** ordered priority chain with any number of fallbacks; first allocation whose conditions are true is active; last is an unconditional fallback. **Filtered fallbacks** through the chain (e.g. bonds only if bonds are above their own trend, else cash).
  - **Holdings:** fixed weights; **ranked blocks** (top N by an indicator, built as testfol's ranked allocations; details its documentation leaves open, such as ties, are checked with testfol runs before they are built); **exposure scaling**, written as testfol-style allocations: volatility steps (target T, measured volatility V; the 3x, 2x, 1x or 0x fund is held while V is below T/3, T/2, T, or above T, i.e. T / V rounded down to a listed step) become an ordered allocation chain; ensemble-share scaling (the share of members agreeing sets the weight of the risk fund, the rest in the fallback) becomes one allocation per count with an "exactly N members true" condition. **Rebalancing within an allocation:** each allocation is rebalanced to its weights at its own frequency, as testfol (default daily), separate from the trading frequency, which times only switches.
  - **Drawdown circuit breaker** (optional, Saku-only): when the strategy's own value falls more than X% from its peak, it switches to the safe state until a re-entry rule the user sets is true (for example the normal signal true for N trading days in a row); the peak restarts from the value at re-entry. Shown as a breaker switch, not a signal change.
  - **Synthetic leverage:** `SPY?L=3&E=0.9`, as testfol: daily return = L * r - SW * (L - 1) * (cashRate + SP)/100/252 - E/100/252 (cashRate, SP and E in percent a year), SW (swap multiplier) 1.1 and SP (spread, a year) sgn(L) * 0.4% by default, settable as testfol's ticker parameters `SW` and `SP`; L < 0 is an inverse fund (SP then the lending spread); L = 0 is refused (a Saku choice: testfol's help does not cover it). E defaults as testfol (read: https://testfol.io/help "By default, E is 0%, but adds an extra 0.333% for every point of negative leverage, or 0.5% for every point of positive leverage above 1."); a day's synthetic return is floored at -100%, as testfol (read: https://testfol.io/help "The maximum single-day loss for a leveraged ticker is capped at -100%."): the curve is then wiped out (no metrics, `docs/analytics.md` item 13) instead of the run failing.
  - **Cash:** `CASH_USD` (USD T-bill yield, carries FX exposure in base-currency terms) or `CASH_BASE` (the base currency's deposit rate, an admin setting; converting incurs FX spread and may realize taxable gains). Decision cards show the base-currency impact of either choice.
  - **Safe state** (required for every strategy, see 04).
  - **Trading frequency:** daily, weekly, monthly, as testfol: signals are evaluated at every close, and allocation switches happen only on the last trading day of the week or month (earlier with an offset). **Costs:** slippage (bps), fees and FX spread, defaulting to the install's broker cost settings (C2).
  - **Account type:** one of the account types the install's tax regime defines (07); every regime defines a `taxable` default. Tax-advantaged accounts where eligible.
- **Tolerance semantics** (as testfol; C39, C57): with t = tolerancePct, on a comparison where either side is a percent-unit indicator (as testfol: `return`, `volatility`, `drawdown` in v1; VIX and Treasury yields from F2) the band is in percentage points (read: https://testfol.io/help "For percent-based indicators (Return, Volatility, Drawdown, Win Rate, VIX, VIX3M, and all Treasury yield indicators), the tolerance is in absolute terms."): true when value > ref + t, false when value < ref - t; on any other comparison it is relative: true when value > ref + |ref| * t/100, false when value < ref - |ref| * t/100 (|ref| for a negative reference is a Saku choice: testfol's help does not state it; ref * (1 +- t/100) for a positive ref, the only case in v1); otherwise unchanged. Initial state on the first valid day: plain comparison (value > ref). Verified against testfol parity. For `<` the band is mirrored: true when value < the lower edge, false when value > the upper edge; on the first day, value < ref.

## Execution model
- Signals are computed from a close once the day's data is final (the next morning in Japan); the earliest realistic trade is the next US session.
- `execution: next_open | next_close | same_close`. **Default: next_open** (with slippage) for backtests, forward tracking and alerts.
- `same_close` exists only for testfol parity tests and is labeled "not achievable: it trades at a close that is not yet known" wherever shown.
- Small amounts: optional whole-share modeling in backtests; the rebalance calculator always rounds to whole shares and shows residual cash.

## Versions and registration
- **Draft** strategies can be edited and backtested freely; they create no forward record.
- **Registering** a strategy creates an immutable StrategyVersion and starts its forward record. Edits to a registered strategy create a new draft. A registered version keeps the model it was registered under. Where a later engine change alters what its fields compute (tolerance units, rebalancing within an allocation, synthetic financing and expense defaults), the version keeps the earlier behavior, frozen into it at registration as its costs are (C2); the change applies to new versions.
- **Tamper-evident record:** each registration and each daily forward entry is hash-chained (each entry includes the hash of the previous), and chain heads are timestamped externally (e.g. signed git tags or OpenTimestamps), so "registered on date X, and every day since" is provable.
- The forward record stores what was actually signaled at the time (including safe-state days); later recomputations are annotations, never edits.

## YAML
Canonical YAML validated by zod; visual builder and YAML round-trip without loss. Keys and values are language-neutral (names are free text). `account` refers to an account type key of the install's tax regime and is validated against it.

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
    left:  { indicator: volatility, ticker: SPY, length: 20 }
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

