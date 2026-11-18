# Evidence: initial backtests (testfol.io, run by the owner)

Period 1996-09-27 to 2026-09-25 (30 years). Simulated S&P 500 (SPYSIM) and simulated leverage (`SPYSIM?L=3&E=0.9`), daily trading, USD, **same-close execution, before tax and FX**.

| Strategy | CAGR | Max drawdown | Longest drawdown | Volatility | Sharpe |
|---|---|---|---|---|---|
| S&P 500 buy and hold | 10.38% | -55.14% | 6.58 years | 19.30% | 0.49 |
| 3x buy and hold | 11.96% | -98.29% | 19.61 years | 57.89% | 0.45 |
| 3x + 200-day SMA filter (else cash) | 15.42% | -71.17% | 14.26 years | 36.97% | 0.51 |
| Setup 1: 3x if trend up (SMA 200, ±3% tolerance) and 20-day volatility < 25%; 1x if trend up only; else cash | 19.90% | -54.63% | 4.46 years | 36.23% | 0.62 |
| Setup 2: same, but 1x instead of cash (found by accident) | 20.52% | -65.95% | 7.34 years | 39.06% | 0.62 |

## Caveats (must accompany these numbers)
- Before tax: switches in 特定口座 realize 20.315% tax on gains (income tax 15%, plus the special reconstruction income tax of 2.1% of it (0.315%), 2013 to 2047, and resident tax 5%; read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1463.htm "20％（所得税15％、住民税5％）"; "復興特別所得税額は、基準所得税額に2.1パーセントの税率を掛けて計算します。"; "平成25年から令和29年までの各年分については、復興特別所得税を所得税と併せて申告・納付します。"). On income from 2027-01-01 that 2.1% is split into 1.1% reconstruction and 1% defense special income tax, total unchanged (read: https://www.nta.go.jp/publication/pamph/pdf/0026005-024_03.pdf "防衛特別所得税が創設され"; "これらの改正は、令和９年１月１日以後に生ずる所得に対する所得税について適用されます"; rules: requirements 07, `docs/strategy-library.md` "Tax and FX").
- Same-close execution is not achievable anywhere (it trades at a close not yet known when deciding); next-day execution will reduce results.
- Leverage is simulated, not real ETF history (UPRO exists only from 2009).
- Parameters were chosen after seeing results; Setup 2 was selected because it looked best (selection bias).
- One strategy family on one index; a single 30-year history (about six non-overlapping 5-year windows).
- USD terms; yen results depend on FX.

Interpretation: Setup 1's CAGR is 9.5pp a year above S&P 500 buy and hold over the whole period, before tax, in USD, with same-close execution. The aggressive target is measured differently (median rolling 5-year window, in yen, after tax and costs, next-day execution; requirements 01), so this is not a target result. Its max drawdown (-54.63% against -55.14%) is only 0.51pp better, a margin that next-day execution, tax or one data difference could erase: no clear pass of the drawdown condition. Whether any edge survives tax, next-day execution and the future is what TR1 and the forward records will show.

