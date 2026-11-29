# 09. Analytics: robustness, statistics, Monte Carlo, library, finder

## Robustness score components
| Component | Question | Measurement | Display example |
|---|---|---|---|
| Parameter stability | Only works at one setting? | % of neighboring parameter sets beating the benchmark risk-adjusted | "82% of nearby settings also work" |
| Time stability | Works across periods? | % of consecutive periods beating the benchmark, parameters fixed (v1: 3-year periods, `docs/robustness-score.md` R3) | "Won in 7 of 10 periods" |
| Crisis survival | Protects when it matters? | Drawdown vs benchmark in 2000-02, 2008, 2020, 2022 (only those covered by data, stated) | "Passed 3 of 4 crises" |
| Statistical confidence | Could it be luck? | Bootstrap (block) p-value of the edge, adjusted for the effective number of independent trials | "Results this good would appear 6% of the time with no edge" |
| Live decay | Still works after registration? | Forward results vs the backtest's bootstrapped range (v1: component L, which only lowers the score, R2) | "Live results in line with backtest" |

Benchmark calibrated to about 50; weakest-link aggregation (v1: the geometric mean, capped at the weakest component + 15, R2); "insufficient data" when history is too short.

## Overfitting statistics (shown alongside the score)
- **Deflated Sharpe ratio** (Bailey and López de Prado 2014), using the effective number of independent trials (not the raw count), and **probability of backtest overfitting** (combinatorially symmetric cross-validation; Bailey, Borwein, López de Prado and Zhu 2017, read: https://www.risk.net/journal-of-computational-finance/2471206/the-probability-of-backtest-overfitting "David H. Bailey, Jonathan M. Borwein, Marcos López de Prado and Qiji Jim Zhu"), which ranks every trial tried.

## Score validation (pre-registered)
- The formula is written in `docs/robustness-score.md` and approved by the owner **before** any validation is run.
- Known-answer tests: random-entry median ≤ 35; deliberately over-optimized ≤ 40; benchmark 45-55.
- Predictive check: run **once** on a held-out period not used to design the formula; the result is recorded in `docs/robustness-score.md` whatever it is. Any revision is logged with its reason and validated only on data not used in earlier attempts. Never iterate until it passes.
- Ongoing monitoring (`docs/ai-maintained.md`, component 2): machine checks on every computation, a monthly Claude review, outcomes analysis once 12 months of forward data exist; once validation has passed, revisions from monitoring only at the yearly target review (a failed known-answer test or predictive check is revised as above), old and new versions both kept.

## Monte Carlo goal projection
**Block bootstrap of the underlying asset returns** (preserving volatility clustering and autocorrelation), then re-run the strategy on each simulated path. Output: probability of reaching a user goal (e.g. 100,000 to 300,000 in the base currency in 5 years), including contribution plans.

## Strategy library
- 10-15 strategy families with parameter variants (up to about 100 registered variants), in `library/`, approved by the owner before seeding (B2).
- Every family cites its research basis in `docs/strategy-library.md`. Candidate references to verify: Faber (2007) tactical asset allocation; Moskowitz, Ooi and Pedersen (2012) time-series momentum; Antonacci (2014) dual momentum; Moreira and Muir (2017) volatility-managed portfolios; Cheng and Madhavan (2009) leveraged ETF dynamics; Gayed and Bilello (2016) leverage with moving-average rules; McLean and Pontiff (2016) post-publication decay; Bailey and López de Prado (deflated Sharpe, backtest overfitting).
- Parameter ensembles preferred over single parameters. Assume edges decay after publication; judge on post-registration results. Immutable once registered. No curated risk profiles.

## Exploratory library
- Strategies found by the exploration loop (`docs/ai-maintained.md`, component 1): a weekly server sweep of variations of a draft made from each registered strategy's latest version (requirements 05 "Registering"), and a monthly Claude round that logs ideas with their reason before testing and registers at most 3 per month.
- Labeled "hypothesis, not evidence" and shown apart from the research library; their own trial count (every variant tested, failed ones too) feeds their deflated Sharpe and robustness score, separate from the research library's.
- Same finder eligibility as library strategies (registered ≥ 126 trading days (about 6 months) and the rest); never moved into the research library without a cited study. Retired strategies keep their forward records.

## Finder behavior
- Always-visible panel comparing library strategies (and optionally the user's other strategies) against a chosen user strategy. Top 10 candidates (tentative).
- **Ranked on long-run robustness**, not recent performance: after-tax risk-adjusted results over full history with next-day execution, robustness score, deflated Sharpe. Recent forward results are a sanity check, not a trigger.
- Per candidate: metrics, decision card, tier ("Watch" / "Consider switching"), "qualifying for N days" (New York sessions on which both strategies' data health is green or yellow; a red or missing day pauses the count, neither adding nor resetting it; each session is counted once, from that session's run and the data health known then; a later revision or catch-up is an annotation, never a recount), "Add to my strategies" (the copy starts as a draft).
- Hysteresis on the ranking score to keep the list stable. Suggests only; never switches automatically.

## Finder default criteria (all configurable)
- **Eligibility:** registered ≥ 126 trading days (about 6 months); robustness score ≥ 60 (not applied after a failed predictive check until a revised formula passes, `docs/robustness-score.md` R5); probability of backtest overfitting ≤ 0.3; volatility within ±25% of the user strategy's (relative) and same leverage class; ≤ 12 switches per year; account-type eligible.
- **Consider switching (all must hold):** long-run Sharpe ≥ user's + 0.2 and Calmar ≥ user's, with ≥ 90% confidence after the luck check; max drawdown at most 2 percentage points deeper than the user's; forward results inside the candidate's expected range; estimated after-tax benefit exceeds the switching cost (tax, fees, FX) within 3 years.
- **Watch:** passes eligibility and most switching criteria.
- 12-month forward performance is shown as information only.
- Cost model before stage C1: the regime's flat rate on realized gains (Japan: 20.315%, as in requirements 07; the law in `docs/strategy-library.md` "Tax and FX") plus the install's broker fee and FX spread settings (editable).

Still to define before the finder is built (owner, C74): "same leverage class", how many criteria make "Watch", "N clearly exceeds M", the "≥ 90% confidence" test, which trial set a candidate's probability of backtest overfitting is computed on, whether the two strategies are compared over their common dates, and whether "qualifying" means eligible or in the tier shown (and whether a long pause resets the count).

## Finder integrity
Luck check ("N qualify; about M would by luck alone"; no "Consider switching" unless N clearly exceeds M); no look-ahead; finder self-test (follow suggestions vs stay) shown on the panel; optional notifications (20 consecutive qualifying sessions in "Consider switching", counted as above; 6-month cooldown per user strategy and candidate).

