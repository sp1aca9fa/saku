**Status: Families approved 2026-11-17; Q1 settled by the owner 2026-11-17 (its financing reopened, C64); Q4 and Q7 settled by review 2026-11-18 (decisions log); the other open questions below.** Written 2026-11-01 for the owner's approval before the library is seeded (stage B2, requirements 09 "Strategy library"). Nothing here is registered. No backtest was run to write it and it contains no performance numbers.

# Strategy library (proposal)

12 families, 63 variants (55 expressible with today's engine; leveraged ones backtest only from the real fund's start until the Q1 twin splice is built. 59 once rebalancing within an allocation is built (family 9's 4; registered earlier they would freeze drifting weights), 63 once ranked blocks are built (family 12's 4). Families 7 and 8 hold 4 and 6 of them, C59). 59 variants (63 with family 12) are within requirements 09's cap of about 100 registered variants (settled by review, C60). Each family says what it does, the tickers it needs, its research basis, its caveats, its variants and a YAML sketch of one variant (the one robustness score v1's validation population starts from; family 12 has none until ranked blocks exist) in the current schema (`docs/indicators.md`, `templates/strategies/setup-1.yaml`).

## How to read the citations

Written without web access. Every citation is marked **to verify**, with the exact claim it is cited for. Before seeding, each one is checked against the paper itself; a citation whose claim does not hold is removed, and its family goes back to the owner. No page numbers and no reported results are quoted, so none can be wrong.

## Conventions for every sketch (choices, each with its reason)

| Convention | Choice | Reason |
|---|---|---|
| Account | `taxable` | Every regime defines it (05); timing strategies switch, which tax-advantaged quotas suit poorly. |
| Execution | `next_open` | The default (05); `same_close` is not achievable. |
| Trading frequency (`evaluation.frequency`) | `daily` | The only one built; weekly and monthly are decided as testfol (C31 (1): signals checked every close, switches only on the period's last session), not built. |
| Costs | `slippageBps: 5`, fees and FX spread from the install's broker settings | As in Setup 1's template; never tuned. |
| Signal series | Total return (`totalReturn: true`) | Dividends count, and a split cannot flip a signal (C18). |
| Cash | `CASH_USD` | Library strategies hold `CASH_USD`; `CASH_BASE` versions are a decision-card choice, not separate variants. |
| Ensemble threshold | 0.5 (2 of 3 members) | A majority; the same in every family so it adds no trials. |
| Moving-average sets | E1 = SMA 150, 200, 250; E2 = SMA 100, 200, 300 | Both centered on 200 days (about the 10 months of Faber 2007 and the 200 days of Gayed and Bilello 2016); E2 is wider. Not chosen from any backtest. |
| Tolerance | 0 (the papers' plain rule) or 3% (Setup 1's, chosen after seeing results; labeled so on each variant using it) | Used only on a fund against its own average (relative there, as testfol); return, volatility and drawdown comparisons use none. |
| Safe state | 1x of the underlying (SPY; QQQ for the Nasdaq family; the equal mix for family 9) | Requirements 04 make 1x the default for leveraged strategies. For 1x strategies this is Q2. |
| Leveraged funds | Real funds (SSO, UPRO, QLD, TQQQ) in the sketches | What a user can buy; before a fund's start, backtests use its synthetic twin (Q1, settled 2026-11-17; financing open, C64). SPXL is interchangeable with UPRO and is not a separate variant (it would add a trial with no new idea). |

Leaving the strategy's own costs out lets the install's broker settings apply (05, stage C2).

## Caveats that apply to every family

- **Post-publication decay.** McLean and Pontiff (2016) (to verify: that returns of published predictors are lower after publication than in the papers' samples) is the reason to assume every edge here is smaller in the future than in its backtest. Library strategies are judged on post-registration results (09).
- **Selection bias and multiple testing.** The families were picked by someone who knows how the last 30 years went (the 2009-2021 bull market favors leverage; the Nasdaq-100 is chosen knowing it did well). Harvey, Liu and Zhu (2016) (to verify: that many tested strategies make conventional significance thresholds too lenient) and Bailey and López de Prado (2014) (to verify: that the best Sharpe ratio among many trials is inflated, and how to deflate it) apply. Every variant listed here (and any later twin) that is backtested on real data, registered or not (dropped ones included), plus the owner's earlier testfol runs (`docs/evidence/backtests.md`, 5 configurations), counts as a trial in the overfitting statistics (deflated Sharpe ratio and PBO, `docs/analytics.md` "Trials"); the robustness score's neighbor runs, validation population and known-answer tests are not library trials. Robustness score v1 has its own trial set (registered library variants plus those 5 configurations, `docs/robustness-score.md` "Trial set"); counting more there would be a new score version. C59 is answered before any library variant is backtested on real data. Overfitting statistics compare only the dates every trial has (`docs/analytics.md` "Trials"), from about late 2005 when family 9 is among them, so the 2000-02 bear is not in them (while the Q1 twin is not built and a TQQQ variant is among them, from 2010, so 2008 is not in them either); each variant's own metrics keep its full history.
- **One history.** About six non-overlapping 5-year windows exist for SPY, fewer for younger funds. Crisis coverage starts at each variant's first evaluated date (the later of every held ticker's first bar and each signal ticker's start plus its lookback, 03): IEF and TLT from mid-2002 (decisions from about mid-2003 where a signal reads them, families 2 and 9; from mid-2002 where they are only held, families 6 and 7), GLD from 2004 (about late 2005), QQQ from 1999 (see family 8); before a leveraged fund's start, the Q1 twin.
- **Tax and FX.** In a taxable account, each switch that sells at a gain realizes tax at the regime's flat rate (the cost model of requirements 09 before stage C1: one flat rate on gains, today's rate applied to every backtest year as a planning rate; rates in earlier years differed, to verify). Japan, for reference: 20.315% on listed shares' gains = 15% income tax (Act on Special Measures Concerning Taxation art. 37-11, read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第三十七条の十一 "の百分の十五に相当する金額に相当する所得税を課する。") + 0.315% special reconstruction income tax (2.1% of the income tax, Reconstruction Funding Act art. 13, read: https://laws.e-gov.go.jp/api/1/articles;lawNum=平成二十三年法律第百十七号;article=第十三条 "個人に対して課する復興特別所得税の額は、その個人のその年分の基準所得税額に百分の二・一の税率を乗じて計算した金額とする。"; for 2013 through 2047, read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1463.htm "平成25年から令和29年までの各年分については、復興特別所得税を所得税と併せて申告・納付します。") + 5% local inhabitant tax (its Local Tax Act article to verify), read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1463.htm "20％（所得税15％、住民税5％）". From income arising on 2027-01-01 the 2.1% is split into 1.1% special reconstruction income tax and 1% defense special income tax, total unchanged (read: https://www.nta.go.jp/publication/pamph/pdf/0026005-024_03.pdf "防衛特別所得税が創設され" and "これらの改正は、令和９年１月１日以後に生ずる所得に対する所得税について適用されます"). Under Japanese law the gain is computed in yen, each trade converted at the rate of its own day (Income Tax Act art. 57-3(1), read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和四十年法律第三十三号;article=第五十七条の三 "当該外貨建取引を行つた時における外国為替の売買相場により換算した金額として"; TTM per basic circular 57の3-2, to verify), so a dollar loss can be a yen gain and the reverse; this applies once the tax engine exists (stage C1), not in the model before stage C1; more switches mean more tax drag. All funds are USD funds, so yen results also carry FX.
- **Daily trading frequency.** The papers mostly trade monthly; switching daily, the same rule switches more often (more costs and tax). Monthly twins wait until monthly trading frequency (C31 (1), decided) is built.
- **Rebalancing inside an allocation.** testfol rebalances each allocation to its weights at its own frequency (default daily); Saku follows (requirements 05; not built yet: today weights drift until the allocation changes). Only family 9 holds more than one holding (cash included) in an allocation (its safe state too); family 12's top-2 variants would too. Family 9's frequency is Q3 (C56).

## Families

### 1. Trend filter, S&P 500, 1x

- **What it does:** holds SPY while its total-return price is above its long moving averages (a majority of three), else USD cash.
- **Tickers:** SPY, cash. History from 1993.
- **Research basis (to verify):** Faber, Mebane T. (2007). "A Quantitative Approach to Tactical Asset Allocation." _The Journal of Wealth Management_ 9(4). Claim: holding an asset only while its price is above its 10-month simple moving average, else Treasury bills, gave lower volatility and smaller drawdowns than buy and hold over the paper's sample. Hurst, Brian, Yao Hua Ooi, and Lasse Heje Pedersen (2017). "A Century of Evidence on Trend-Following Investing." _The Journal of Portfolio Management_ 44(1). Claim: time-series momentum (long or short each of up to 67 markets by its own past excess return over 1, 3 and 12 months, scaled by volatility, rebalanced monthly; read: https://fairmodel.econ.yale.edu/ec439/hurst.pdf "we construct an equal-weighted combination of 1-month, 3-month, and 12-month timeseries momentum strategies for the 67 markets"; read: https://fairmodel.econ.yale.edu/ec439/hurst.pdf "We find that time-series momentum has been consistently profitable throughout the past 137 years.") was profitable over a long history (read: https://fairmodel.econ.yale.edu/ec439/hurst.pdf "The most basic trend-following strategy is time-series momentum—going long markets with recent positive returns and shorting those with recent negative returns."). Family 1's long-or-cash rule on one index is an adaptation.
- **Caveats:** the paper trades monthly on a 10-month average; this is the daily 200-day version. Trend filters lag: they lose in fast V-shaped crashes and whipsaw in flat markets. In long bull markets they trail buy and hold (time in cash).
- **Variants (5):** E1 or E2, tolerance 0 or 3% (4); the single SMA 200, tolerance 0 (1, the literature's form, kept as a reference point).

```yaml
name: 'Trend 1x: SPY above its 150/200/250-day averages, else cash (tolerance 3%)'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: trend
    type: ensemble
    members:
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 250, totalReturn: true }
        tolerancePct: 3
    threshold: 0.5
allocations:
  - name: Stocks
    when: { all: [trend] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 2. Trend filter with a filtered bond fallback

- **What it does:** SPY while its trend is up; otherwise Treasuries (IEF or TLT) while the bonds' own trend is up; otherwise cash (the "filtered fallback" of requirements 05).
- **Tickers:** SPY, IEF or TLT, cash. Full history from 2002 (the bond funds' start), so the 2000-02 crash is not covered.
- **Research basis (to verify):** Faber (2007), as in family 1. Claim: the same moving-average rule applied to each asset class (bonds included) on its own. The stocks, else bonds, else cash chain is an adaptation: the paper holds each asset's equal share on its own filter.
- **Caveats:** stocks and bonds fell together in 2022; the bonds' own trend filter is what is meant to catch that, and it lags. TLT is about twice as rate-sensitive as IEF.
- **Variants (4):** IEF or TLT, tolerance 0 or 3% on both trends; E1 for both trends. 3% on IEF is a wider band relative to its volatility than on SPY.

```yaml
name: 'Trend 1x with bonds: SPY on trend, else IEF on its own trend, else cash'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: stocks
    type: ensemble
    members:
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 250, totalReturn: true }
    threshold: 0.5
  - id: bonds
    type: ensemble
    members:
      - left: { indicator: price, ticker: IEF, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: IEF, length: 150, totalReturn: true }
      - left: { indicator: price, ticker: IEF, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: IEF, length: 200, totalReturn: true }
      - left: { indicator: price, ticker: IEF, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: IEF, length: 250, totalReturn: true }
    threshold: 0.5
allocations:
  - name: Stocks
    when: { all: [stocks] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Bonds
    when: { all: [bonds] }
    holdings:
      - { ticker: IEF, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 3. Leveraged trend, S&P 500 (2x or 3x)

- **What it does:** holds a 2x or 3x S&P 500 fund while SPY's trend is up, else cash.
- **Tickers:** SPY (signal), SSO or UPRO, cash. Real funds from 2006 (SSO) and 2009 (UPRO); earlier history from the synthetic twin (Q1).
- **Research basis (to verify):** Gayed, Michael A., and Charles V. Bilello (2016). "Leverage for the Long Run: A Systematic Approach to Managing Risk and Magnifying Returns in Stocks." SSRN working paper. Claim: holding leveraged S&P 500 exposure only while the index is above its 200-day moving average (else Treasury bills) did better than buy-and-hold leverage over the paper's sample, because volatility tends to be lower and returns more persistent above the average. Cheng, Minder, and Ananth Madhavan (2009). "The Dynamics of Leveraged and Inverse Exchange-Traded Funds." _Journal of Investment Management_ 7(4). Claim: daily-reset leveraged funds compound away from L times the index over longer periods, losing in volatile, trendless markets.
- **Caveats:** a 3x fund can lose most of its value in a crash that the filter reacts to late (one fast gap is enough). The leverage cost depends on short-term rates, which were near zero for much of 2009-2021. The paper's result comes from one market and one sample. The paper uses a single 200-day average; the ensembles here are an adaptation.
- **Variants (8):** SSO or UPRO; E1 or E2; tolerance 0 or 3%.

```yaml
name: 'Leveraged trend: UPRO while SPY is above its 150/200/250-day averages, else cash (tolerance 3%)'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: trend
    type: ensemble
    members:
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 250, totalReturn: true }
        tolerancePct: 3
    threshold: 0.5
allocations:
  - name: Leveraged
    when: { all: [trend] }
    holdings:
      - { ticker: UPRO, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 4. Trend and calm volatility (the Setup 1 family)

- **What it does:** leverage while SPY's trend is up and its recent volatility is low; 1x SPY while the trend is up but volatility is high; otherwise cash.
- **Tickers:** SPY, SSO or UPRO, cash.
- **Research basis (to verify):** Faber (2007) and Gayed and Bilello (2016) for the trend part, as above. Moreira, Alan, and Tyler Muir (2017). "Volatility-Managed Portfolios." _The Journal of Finance_ 72(4). Claim: lowering exposure when recent realized volatility is high raised risk-adjusted returns of the market portfolio over the paper's sample, because high volatility was not followed by proportionally higher returns. Cheng and Madhavan (2009) for the leverage decay.
- **Caveats:** the paper scales exposure continuously and monthly; a yes/no volatility gate checked daily is a coarse version of it. The owner's Setup 1 parameters (one 20-day volatility, threshold 25, tolerance 3%) were chosen after seeing results (`docs/evidence/backtests.md`); Setup 2 was picked because it looked best and is left out for that reason. Cederburg et al. (2020) found that volatility-managed portfolios did not reliably beat the unmanaged ones out of sample (read: https://econpapers.repec.org/RePEc:eee:jfinec:v:138:y:2020:i:1:p:95-117 "reasonable out-of-sample versions generally earn lower certainty equivalent returns and Sharpe ratios"). In direct comparisons they did not systematically beat their unmanaged versions (read: https://econpapers.repec.org/RePEc:eee:jfinec:v:138:y:2020:i:1:p:95-117 "Volatility-managed portfolios do not systematically outperform their corresponding unmanaged portfolios in direct comparisons."). The gate reads past volatility only: a shock after a calm spell hits at full leverage.
- **Variants (7):** the "calm" signal is an ensemble of the 20-, 40- and 60-day volatility below a level of 20, 25 or 30 (percent a year; 25 is Setup 1's, chosen after seeing results, 20 and 30 bracket it; all three are above SPY's long-run volatility (about 19%; to verify: method, period and source), so "calm" holds most of the time at each level), with SSO or UPRO, the trend part as in the sketch (E1, tolerance 3%) (6); plus Setup 1 as written in `templates/strategies/setup-1.yaml` (1, labeled as chosen after seeing results).

```yaml
name: 'Trend and calm: UPRO on trend and calm, SPY on trend only, else cash (volatility below 25, tolerance 3%)'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: trend
    type: ensemble
    members:
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 250, totalReturn: true }
        tolerancePct: 3
    threshold: 0.5
  - id: calm
    type: ensemble
    members:
      - left: { indicator: volatility, ticker: SPY, length: 20, totalReturn: true }
        op: '<'
        right: { threshold: 25 }
      - left: { indicator: volatility, ticker: SPY, length: 40, totalReturn: true }
        op: '<'
        right: { threshold: 25 }
      - left: { indicator: volatility, ticker: SPY, length: 60, totalReturn: true }
        op: '<'
        right: { threshold: 25 }
    threshold: 0.5
allocations:
  - name: Risk on
    when: { all: [trend, calm] }
    holdings:
      - { ticker: UPRO, weight: 100 }
  - name: Trend only
    when: { all: [trend] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 5. Volatility steps (volatility targeting with fixed steps)

- **What it does:** picks 3x, 2x, 1x or cash from SPY's recent volatility, so that leverage x volatility stays at about a target T or below (levels rounded to 2 decimals): 3x when volatility is below T/3, 2x below T/2, 1x below T, else the fallback (cash). No trend signal.
- **Tickers:** SPY, SSO, UPRO, cash.
- **Research basis (to verify):** Moreira and Muir (2017), as in family 4. Harvey, Campbell R., Edward Hoyle, Russell Korgaonkar, Sandy Rattray, Matthew Sargaison, and Otto Van Hemert (2018). "The Impact of Volatility Targeting." _The Journal of Portfolio Management_ 45(1). Claim: targeting a constant volatility reduces the likelihood of extreme returns for risk assets such as equities. Cederburg et al. (2020), as in family 4, for the out-of-sample challenge.
- **Caveats:** exposure scaling (C31 (3)) writes this ordered allocation chain, read from the top, with the levels as written in the YAML (rounded to 2 decimals); the last step is the fallback (cash). Daily volatility crossings can cause many switches (the finder's limit is 12 a year). The 3x step needs volatility below T/3, which is rare. Volatility is past volatility: a shock after a calm spell hits at 3x at least until the next open, and longer while the lagging volatility (more so the 60-day one) stays below T/3.
- **Variants (6):** T = 15, 20 or 25 (percent a year; around what an investor would call the S&P 500's ordinary volatility, not taken from a backtest), with the 20- or 60-day volatility. Levels are T/3 and T/2 rounded to 2 decimals. Free parameters: T and the volatility length (20 days is Setup 1's, chosen after seeing results); the levels follow from T.

```yaml
name: 'Volatility steps: target 20% a year with 3x/2x/1x/cash from 20-day volatility'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: below3
    type: compare
    left: { indicator: volatility, ticker: SPY, length: 20, totalReturn: true }
    op: '<'
    right: { threshold: 6.67 }
  - id: below2
    type: compare
    left: { indicator: volatility, ticker: SPY, length: 20, totalReturn: true }
    op: '<'
    right: { threshold: 10 }
  - id: below1
    type: compare
    left: { indicator: volatility, ticker: SPY, length: 20, totalReturn: true }
    op: '<'
    right: { threshold: 20 }
allocations:
  - name: 3x
    when: { all: [below3] }
    holdings:
      - { ticker: UPRO, weight: 100 }
  - name: 2x
    when: { all: [below2] }
    holdings:
      - { ticker: SSO, weight: 100 }
  - name: 1x
    when: { all: [below1] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 6. Time-series momentum (absolute momentum), S&P 500

- **What it does:** holds SPY (or UPRO) while SPY's total return over the last 3, 6 and 12 months is positive (a majority of three), else cash or IEF.
- **Tickers:** SPY, UPRO, IEF, cash. History from 1993; from 2002 with IEF.
- **Research basis (to verify):** Moskowitz, Tobias J., Yao Hua Ooi, and Lasse Heje Pedersen (2012). "Time Series Momentum." _Journal of Financial Economics_ 104(2). Claim: an instrument's own past 12-month excess return predicted its next month's return across a broad set of futures and forwards (equity indices included).
- **Caveats:** the paper uses excess returns over T-bills, across many markets at once, monthly. Here: total return above 0 on one index, daily. When cash pays 5% a year, "above 0" is a weaker test than "above cash". The proposal uses "above 0", labeled on each strategy as a simplification of the paper's "above the T-bill return"; "above cash" is open (Q5, C58). Against the level 0 a value within 1e-9 percentage points of 0 is a tie (requirements 06, C27). No tolerance (the paper's plain rule). The 3- and 6-month lookbacks are a choice; the paper's main lookback is 12 months.
- **Variants (5):** SPY or UPRO, with cash or IEF as the fallback (4); plus the single 12-month (252-day) return, SPY, cash (1, the paper's main lookback).

```yaml
name: 'Absolute momentum: SPY while its 3/6/12-month total return is positive, else cash'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: momentum
    type: ensemble
    members:
      - left: { indicator: return, ticker: SPY, length: 63, totalReturn: true }
        op: '>'
        right: { threshold: 0 }
      - left: { indicator: return, ticker: SPY, length: 126, totalReturn: true }
        op: '>'
        right: { threshold: 0 }
      - left: { indicator: return, ticker: SPY, length: 252, totalReturn: true }
        op: '>'
        right: { threshold: 0 }
    threshold: 0.5
allocations:
  - name: Stocks
    when: { all: [momentum] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 7. Dual momentum, adapted to the Tier 0 universe

- **What it does:** if SPY's 12-month total return is positive, holds whichever of QQQ and SPY had the higher 12-month total return; otherwise IEF (or TLT).
- **Tickers:** SPY, QQQ, IEF or TLT. Full history from 2002.
- **Research basis (to verify):** Antonacci, Gary (2014). _Dual Momentum Investing: An Innovative Strategy for Higher Returns with Lower Risk._ McGraw-Hill Education. Claim: combining relative momentum (hold the stronger of US and non-US stocks) with absolute momentum (hold stocks only while their 12-month return beats T-bills, else bonds) gave higher returns with lower risk than holding stocks over the book's sample (to verify).
- **Caveats:** this is not the book's model. The book compares US with non-US stocks (two markets that diverge) and uses an aggregate bond fund; Tier 0 has neither, and QQQ and SPY move closely together, so the relative part adds less. The faithful version needs EFA and AGG (Tier 1, stage C2) and a monthly trading frequency (C31 (1), decided, not built). "Above 0" stands in for "above T-bills", labeled on each strategy as a simplification of the book's rule (Q5, C58, open); against 0 the absolute near-tie rule applies (C27). No tolerance (the book's plain rule).
- **Variants (4):** IEF or TLT as the fallback; a single 252-day lookback, or an ensemble of 126, 189 and 252 days for both parts (126 and 189 days are a choice; the book uses 12 months).

```yaml
name: 'Dual momentum (adapted): stronger of QQQ and SPY while SPY 12-month return is positive, else IEF'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: absolute
    type: compare
    left: { indicator: return, ticker: SPY, length: 252, totalReturn: true }
    op: '>'
    right: { threshold: 0 }
  - id: nasdaqStronger
    type: compare
    left: { indicator: return, ticker: QQQ, length: 252, totalReturn: true }
    op: '>'
    right: { indicator: return, ticker: SPY, length: 252, totalReturn: true }
allocations:
  - name: Nasdaq-100
    when: { all: [absolute, nasdaqStronger] }
    holdings:
      - { ticker: QQQ, weight: 100 }
  - name: S&P 500
    when: { all: [absolute] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Bonds
    holdings:
      - { ticker: IEF, weight: 100 }
```

### 8. Trend filter, Nasdaq-100 (1x, 2x or 3x)

- **What it does:** holds QQQ, QLD or TQQQ while QQQ's trend is up, else cash.
- **Tickers:** QQQ (signal), QLD or TQQQ, cash. QQQ from 1999: after warm-up, E1 decides from about March 2000 and E2 only after the first fall, so the 2000-02 crash is covered for C only when the variant's first evaluated date is on or before 2000-03-24 (robustness score "Covered"), else not covered; E1's and E2's first evaluated dates are to be checked on stored data; QLD from 2006, TQQQ from 2010, earlier from the synthetic twin (Q1).
- **Research basis (to verify):** Faber (2007) and Gayed and Bilello (2016), as above, for the rule. Neither tests the Nasdaq-100; applying it there is an extension, not a published result.
- **Caveats:** the strongest hindsight bias in this list: the Nasdaq-100 is included because it did well. Fewer, more concentrated holdings than the S&P 500; it fell much further in 2000-02. 3x on it has the largest decay and crash risk here.
- **Variants (6):** QQQ, QLD or TQQQ; E1 or E2; tolerance 0.

```yaml
name: 'Nasdaq-100 trend: TQQQ while QQQ is above its 150/200/250-day averages, else cash'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: QQQ, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: trend
    type: ensemble
    members:
      - left: { indicator: price, ticker: QQQ, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: QQQ, length: 150, totalReturn: true }
      - left: { indicator: price, ticker: QQQ, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: QQQ, length: 200, totalReturn: true }
      - left: { indicator: price, ticker: QQQ, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: QQQ, length: 250, totalReturn: true }
    threshold: 0.5
allocations:
  - name: Leveraged
    when: { all: [trend] }
    holdings:
      - { ticker: TQQQ, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 9. Three-asset trend (stocks, bonds, gold)

- **What it does:** a third each in SPY, IEF (or TLT) and GLD; each third is held only while that fund's own trend is up, else it sits in cash. Meant for the conservative and balanced tiers.
- **Tickers:** SPY, IEF or TLT, GLD, cash. Full history from 2004 (GLD).
- **Research basis (to verify):** Faber (2007). Claim: the moving-average rule applied to each of several asset classes, each with an equal share, gave lower volatility and drawdowns than the equal-weight buy-and-hold mix over the paper's sample.
- **Caveats:** the paper uses five asset classes and monthly rebalancing; here three; the rebalancing frequency within an allocation is Q3 (see the general caveats). Every on/off combination needs its own allocation (8), which is long but exact; ranked blocks or per-sleeve rules would shorten it. The first third is 33.34% so the weights add to 100.
- **Variants (4, not registered until rebalancing within an allocation is built):** IEF or TLT; the E1 ensemble or a single SMA 200 per fund.

```yaml
name: 'Three-asset trend: SPY, IEF, GLD a third each, each only on its own trend, else cash'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 33.34 }
    - { ticker: IEF, weight: 33.33 }
    - { ticker: GLD, weight: 33.33 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: s
    type: ensemble
    members:
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 250, totalReturn: true }
    threshold: 0.5
  - id: b
    type: ensemble
    members:
      - left: { indicator: price, ticker: IEF, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: IEF, length: 150, totalReturn: true }
      - left: { indicator: price, ticker: IEF, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: IEF, length: 200, totalReturn: true }
      - left: { indicator: price, ticker: IEF, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: IEF, length: 250, totalReturn: true }
    threshold: 0.5
  - id: g
    type: ensemble
    members:
      - left: { indicator: price, ticker: GLD, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: GLD, length: 150, totalReturn: true }
      - left: { indicator: price, ticker: GLD, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: GLD, length: 200, totalReturn: true }
      - left: { indicator: price, ticker: GLD, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: GLD, length: 250, totalReturn: true }
    threshold: 0.5
allocations:
  - name: All three
    when: { all: [s, b, g] }
    holdings:
      - { ticker: SPY, weight: 33.34 }
      - { ticker: IEF, weight: 33.33 }
      - { ticker: GLD, weight: 33.33 }
  - name: Stocks and bonds
    when: { all: [s, b], none: [g] }
    holdings:
      - { ticker: SPY, weight: 33.34 }
      - { ticker: IEF, weight: 33.33 }
      - { ticker: CASH_USD, weight: 33.33 }
  - name: Stocks and gold
    when: { all: [s, g], none: [b] }
    holdings:
      - { ticker: SPY, weight: 33.34 }
      - { ticker: GLD, weight: 33.33 }
      - { ticker: CASH_USD, weight: 33.33 }
  - name: Bonds and gold
    when: { all: [b, g], none: [s] }
    holdings:
      - { ticker: IEF, weight: 33.33 }
      - { ticker: GLD, weight: 33.33 }
      - { ticker: CASH_USD, weight: 33.34 }
  - name: Stocks only
    when: { all: [s], none: [b, g] }
    holdings:
      - { ticker: SPY, weight: 33.34 }
      - { ticker: CASH_USD, weight: 66.66 }
  - name: Bonds only
    when: { all: [b], none: [s, g] }
    holdings:
      - { ticker: IEF, weight: 33.33 }
      - { ticker: CASH_USD, weight: 66.67 }
  - name: Gold only
    when: { all: [g], none: [s, b] }
    holdings:
      - { ticker: GLD, weight: 33.33 }
      - { ticker: CASH_USD, weight: 66.67 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 10. Moving-average crossovers, S&P 500

- **What it does:** holds SPY (or UPRO) while a short average of SPY is above a long one, by a majority of three pairs (5 over 150 days, 2 over 200 days, 50 over 200 days), else cash.
- **Tickers:** SPY, UPRO, cash.
- **Research basis (to verify):** Brock, William, Josef Lakonishok, and Blake LeBaron (1992). "Simple Technical Trading Rules and the Stochastic Properties of Stock Returns." _The Journal of Finance_ 47(5). Claim: moving-average rules on a US stock index (including the 1-150, 5-150, 1-200 and 2-200 day pairs) produced return differences between buy and sell days that standard return models did not explain, over the paper's sample. Sullivan, Ryan, Allan Timmermann, and Halbert White (1999). "Data-Snooping, Technical Trading Rule Performance, and the Bootstrap." _The Journal of Finance_ 54(5). Claim: over the original sample the best rule's advantage survived the data-snooping adjustment (read: https://bashtage.github.io/kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Sullivan_Timmermann_White.pdf "certain trading rules did indeed outperform the benchmark, even after adjustment is made for data-snooping"), but it did not hold out of sample, 1987-1996 (read: https://bashtage.github.io/kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Sullivan_Timmermann_White.pdf "the superior performance of the best technical trading rule is not repeated in the out-of-sample experiment covering the 10-year period 1987–1996"), or on futures, 1984-1996 (read: https://bashtage.github.io/kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Sullivan_Timmermann_White.pdf "Over the 13-year period since the futures contract started trading in 1984, we find no evidence that the trading rules outperform the benchmark.").
- **Caveats:** the second paper is the main caveat: this family is included as a check on the trend idea, with that warning shown. The 50/200 pair is common practice; it is not one of Brock et al.'s pairs but lies within the rules Sullivan et al. tested (read: https://bashtage.github.io/kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Sullivan_Timmermann_White.pdf "n = 2, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 125, 150, 200, 250"; read: https://bashtage.github.io/kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Sullivan_Timmermann_White.pdf "m = number of fast-slow combinations of n;"). Exponential averages are an extension (the cited rules use simple ones, read: https://bashtage.github.io/kevinsheppard.com/files/teaching/mfe/advanced-econometrics/Sullivan_Timmermann_White.pdf "The moving average for a particular day is calculated as the arithmetic average of prices over the previous n days, including the current day.").
- **Variants (4):** simple or exponential averages; SPY or UPRO.

```yaml
name: 'Crossovers: SPY while short averages are above long ones (5/150, 2/200, 50/200), else cash'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: crossover
    type: ensemble
    members:
      - left: { indicator: sma, ticker: SPY, length: 5, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }
      - left: { indicator: sma, ticker: SPY, length: 2, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
      - left: { indicator: sma, ticker: SPY, length: 50, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
    threshold: 0.5
allocations:
  - name: Stocks
    when: { all: [crossover] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 11. Leverage with a drawdown stop

- **What it does:** leverage while SPY's trend is up and SPY is less than X% below its highest value of the last year; 1x SPY while the trend is up but the drawdown is deeper; otherwise cash.
- **Tickers:** SPY, SSO or UPRO, cash.
- **Research basis (to verify):** Kaminski, Kathryn M., and Andrew W. Lo (2014). "When Do Stop-Loss Rules Stop Losses?" _Journal of Financial Markets_ 18. Claim: a rule that moves out of stocks after a loss adds value when returns have momentum or regime changes, and costs return when prices follow a random walk. Gayed and Bilello (2016) for the trend part. The paper's rule leaves stocks; here the stop steps down to 1x, an extension.
- **Caveats:** this uses the underlying's drawdown, not the strategy's own equity (that is the circuit breaker, C31 (4)). Drawdown and trend overlap; the stop mostly acts in fast falls before the averages turn. The drawdown comparison has no tolerance (whether the paper's rule has a re-entry band is to verify), so it can switch often near X. X is SPY's fall: a 3x fund has lost about 1 - (1 - X)^3 when the stop acts (about 27%, 39% and 49% for X = 10, 15 and 20; more in a choppy fall), and it then holds 1x, not cash. The 252-day high forgets a peak older than a year, so in a fall lasting over a year leverage can return below the old peak.
- **Variants (6):** X = 10, 15 or 20 (a correction, a deeper correction, the usual bear-market line; conventions, not fitted); SSO or UPRO; the trend part as in the sketch (E1, tolerance 3%).

```yaml
name: 'Drawdown stop: UPRO on trend while SPY is within 10% of its 1-year high, SPY on trend, else cash (tolerance 3%)'
account: taxable
execution: next_open
safeState:
  holdings:
    - { ticker: SPY, weight: 100 }
evaluation: { frequency: daily }
costs: { slippageBps: 5 }
signals:
  - id: trend
    type: ensemble
    members:
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 150, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 200, totalReturn: true }
        tolerancePct: 3
      - left: { indicator: price, ticker: SPY, totalReturn: true }
        op: '>'
        right: { indicator: sma, ticker: SPY, length: 250, totalReturn: true }
        tolerancePct: 3
    threshold: 0.5
  - id: shallow
    type: compare
    left: { indicator: drawdown, ticker: SPY, length: 252, totalReturn: true }
    op: '>'
    right: { threshold: -10 }
allocations:
  - name: Leveraged
    when: { all: [trend, shallow] }
    holdings:
      - { ticker: UPRO, weight: 100 }
  - name: Trend only
    when: { all: [trend] }
    holdings:
      - { ticker: SPY, weight: 100 }
  - name: Cash
    holdings:
      - { ticker: CASH_USD, weight: 100 }
```

### 12. Relative-strength rotation (needs ranked blocks: decided as testfol, C31 (2), not built)

- **What it does:** from SPY, QQQ, IEF, TLT and GLD, holds the 1 (or 2, equal weights) with the highest total return over the lookback, each only while its own return is positive; else cash.
- **Tickers:** SPY, QQQ, IEF, TLT, GLD, cash. Full history from 2004.
- **Research basis (to verify):** Faber, Mebane T. (2010). "Relative Strength Strategies for Investing." SSRN working paper. Claim: rotating among asset classes into those with the strongest recent returns did better than equal weighting over the paper's sample. Antonacci (2014) for the absolute filter (claim as in family 7). Faber (2010) reports, as one of its variants, a filter of each holding by its 10-month average, else T-bills, over five asset classes, monthly (read: https://c.mql5.com/forextsd/forum/213/Relative%20Strength%20Strategies%20for%20Investing.pdf "only investing in the asset class if it is trading above its 10 month SMA (otherwise that portion is invested in T-Bills)"); the own-return filter here is Antonacci's form.
- **Caveats:** IEF and TLT overlap (both Treasuries), so the universe is effectively four. Top-1 rotation is concentrated. A top-1 version could be written today with pairwise return comparisons, but it would be long and its pairwise comparisons' near-tie states could disagree with each other; waiting for ranked blocks is cleaner. Positive means above 0, labeled as a simplification (Q5, C58); against 0 the absolute near-tie rule applies (C27). In a top-2 variant, a holding whose own return is not positive leaves its half in cash (Saku's proposed form; once ranked blocks are built it follows testfol's ranked blocks, standing rule 2026-11-17, checked against a testfol run before registration).
- **Variants (4, not registered until C31 (2) is built):** top 1 or top 2; 126-day or 252-day return.
- **YAML:** needs ranked blocks: decided as testfol, C31 (2), not built.

## Variants by feature

| Feature | Status | Families |
|---|---|---|
| Compare, ensemble, and/or/not signals; allocation chains; fixed weights | Built | 1-8, 10, 11 (9 also needs rebalancing) |
| `return`, `volatility` (close), `drawdown`, `sma`, `ema` | Built | 1-11 (12 once ranked blocks exist) |
| Weekly or monthly trading frequency (C31 (1)) | Decided, not built | Monthly twins of 1, 6, 7 and 9 would follow the papers more closely; proposed as 8 later variants (total then 71); which ones (and whether 2, 8 and 12 get twins) go to the owner once it is built |
| Ranked blocks (C31 (2)) | Decided, not built | 12 |
| Rebalancing within an allocation (requirements 05, C56) | Not built | 9 (its frequency is Q3, C56); 12's top-2 variants |
| Exposure scaling (C31 (3)) | Decided: written as an allocation chain (volatility steps built; ensemble-share scaling not built) | 5 (its chain) |
| Circuit breaker (C31 (4)) | Decided, not built (refused until C69) | None; 11 uses the underlying's drawdown instead |
| `delayDays` (C30, settled: per-indicator lag, see 05), N-day breakouts (C33), range volatilities (C32) | `delayDays` and N-day breakouts decided, not built; range volatilities refused at registration until C32's measurement | None proposed |
| Return above cash (no operand for the cash rate) | Open (Q5, C58) | 6, 7, 12 use "above 0", labeled as a simplification |

## Owner decisions

- **Families:** approved by the owner on 2026-11-17. Citations are still verified before seeding (see "How to read the citations"); whether to keep 7 and 8 is open (Q6, C59).
- **Q1. History before a leveraged fund existed (settled 2026-11-17, decisions log).** Library strategies hold the real fund; their backtests use the synthetic twin (`SPY?L=3&E=0.9&SW=1&SP=0`, E = the fund's expense ratio; without SW and SP the `testfol` model's defaults SW 1.1 and SP 0.4 would apply, C43) before the fund's first day and the real fund after, labeled in every result. Without it, a UPRO strategy's history starts in 2009 and misses the 2000-02 and 2008 crises. testfol's financing defaults (SW 1.1, SP 0.4%, C43) would change these twins: reopened as an owner item (C64); until it is answered, twins are financed as approved (SW 1, SP 0). At the fund's first day the holding continues with no trade, cost or tax: the twin's return through the fund's first close, the real fund's from its second session. The twin exists only inside a backtest (never stored, never a signal operand). Not built yet. Whole-share runs, which refuse synthetic holdings, start at the real fund's first day, labeled.
- **Settled by review (decisions log 2026-11-18):** Q4 tolerances follow testfol: percentage points on return, volatility and drawdown comparisons (C39, C57); Q7 59 variants (63 with family 12) are within requirements 09's cap of about 100 (C60).
- **Open (in the owner's decision list):** Q2 (C55) safe state of 1x strategies; Q3 (C56) rebalancing within family 9's allocations (testfol's default is daily, the paper's monthly); Q5 "above cash" against "above 0" (C58); Q6 (C59) keeping families 7 and 8; and whether to add families based on other indicators (C61) (a breakout family once C33 is built; v1.1 indicators only where a paper supports them). The library is not seeded until Q2, Q3, Q5, Q6 and C64 are answered, its citations are verified and the Q1 twin is built (family 9 also waits for rebalancing within an allocation, family 12 for ranked blocks); until then the proposals above apply to drafts only.

## References (all to verify)

- Antonacci, Gary (2014). _Dual Momentum Investing: An Innovative Strategy for Higher Returns with Lower Risk._ McGraw-Hill Education.
- Bailey, David H., and Marcos López de Prado (2014). "The Deflated Sharpe Ratio: Correcting for Selection Bias, Backtest Overfitting, and Non-Normality." _The Journal of Portfolio Management_ 40(5).
- Brock, William, Josef Lakonishok, and Blake LeBaron (1992). "Simple Technical Trading Rules and the Stochastic Properties of Stock Returns." _The Journal of Finance_ 47(5).
- Cederburg, Scott, Michael S. O'Doherty, Feifei Wang, and Xuemin (Sterling) Yan (2020). "On the Performance of Volatility-Managed Portfolios." _Journal of Financial Economics_ 138(1).
- Cheng, Minder, and Ananth Madhavan (2009). "The Dynamics of Leveraged and Inverse Exchange-Traded Funds." _Journal of Investment Management_ 7(4).
- Faber, Mebane T. (2007). "A Quantitative Approach to Tactical Asset Allocation." _The Journal of Wealth Management_ 9(4).
- Faber, Mebane T. (2010). "Relative Strength Strategies for Investing." SSRN working paper.
- Gayed, Michael A., and Charles V. Bilello (2016). "Leverage for the Long Run: A Systematic Approach to Managing Risk and Magnifying Returns in Stocks." SSRN working paper.
- Harvey, Campbell R., Edward Hoyle, Russell Korgaonkar, Sandy Rattray, Matthew Sargaison, and Otto Van Hemert (2018). "The Impact of Volatility Targeting." _The Journal of Portfolio Management_ 45(1).
- Harvey, Campbell R., Yan Liu, and Heqing Zhu (2016). "... and the Cross-Section of Expected Returns." _The Review of Financial Studies_ 29(1).
- Hurst, Brian, Yao Hua Ooi, and Lasse Heje Pedersen (2017). "A Century of Evidence on Trend-Following Investing." _The Journal of Portfolio Management_ 44(1).
- Kaminski, Kathryn M., and Andrew W. Lo (2014). "When Do Stop-Loss Rules Stop Losses?" _Journal of Financial Markets_ 18.
- McLean, R. David, and Jeffrey Pontiff (2016). "Does Academic Research Destroy Stock Return Predictability?" _The Journal of Finance_ 71(1).
- Moreira, Alan, and Tyler Muir (2017). "Volatility-Managed Portfolios." _The Journal of Finance_ 72(4).
- Moskowitz, Tobias J., Yao Hua Ooi, and Lasse Heje Pedersen (2012). "Time Series Momentum." _Journal of Financial Economics_ 104(2).
- Sullivan, Ryan, Allan Timmermann, and Halbert White (1999). "Data-Snooping, Technical Trading Rule Performance, and the Bootstrap." _The Journal of Finance_ 54(5).
