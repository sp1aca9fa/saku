# 06. Indicators and numeric rules

All computed locally from verified data, each with documented formula, parameters and warm-up period (`docs/indicators.md` and tooltips in the install's languages).

- **v1:** Price, SMA, EMA, Return over N days, Volatility (close-to-close, sqrt(252)), Parkinson, Garman-Klass and Yang-Zhang volatility, Drawdown from N-day or all-time high, N-day High/Low, Threshold; tolerance bands on any comparison.
- **N-day High/Low:** the maximum (minimum) of the last N series values, today included (owner, C33: as testfol's "% Below High", which includes today; differences from testfol's "% Below High" and "% Above Low" are in `docs/parity.md` Known differences). A price can never be above its own N-day high with today included, so a breakout is written "price > N-day high, delay 1" (`delayDays: 1` on the high: yesterday's N-day high). Strategy check and registration refuse a fund's price compared with its own N-day high or low (when the price's day lies in the high's or low's window: high or low `delayDays` dh, price's dp, length N, dh <= dp <= dh + N - 1), with a message pointing to delay 1 (built; delays are not built yet, so today every such pair is refused). Strategy check and registration, not parse, also refuse comparisons whose two sides are equal or ordered on every day under today's engine (the state never changes, or changes at most once; Saku only, so testfol strategies still parse; built for a closed list in `docs/indicators.md` "Fixed levels", others in `docs/backlog.md`), and a points band with an edge its indicator never crosses (requirements 05 "Tolerance semantics").
- **v1.1:** RSI, MACD, Bollinger Bands, ATR, moving-average slope, relative strength, rolling correlation.
- **Tier 2 (F2):** credit spread level and change, yield curve, NFCI, unemployment trend (Sahm-style), VIX, T-bill rate.

## Numeric rules
- float64 for prices, returns and indicators; decimal.js for money, tax and quotas.
- **Near-ties:** when a compared value is within 1e-9 (relative) of the bound it would cross (the reference, or a relative band's edge), the comparison is a tie and the previous state is kept. Against a bound of exactly 0 (a reference of 0) a relative rule cannot apply (1e-9 of 0 is 0), so there a value within 1e-9 percentage points of 0 (absolute: |value| <= 1e-9 in the percent indicators' unit) is a tie and keeps the previous state (owner, C27). A points band uses only its own tie rule (requirements 05 "Tolerance semantics": the difference d = value - ref against t, with the tie room 1e-9 x max(t, |ref|), at least 1e-9 absolute at an edge of exactly 0). Core and reference implementations apply the same rule; tie days are logged and are not treated as mismatches.
- Annualization uses 252 trading days.

