# Stage B: Evidence engine (Evidence)

Read for this stage: 05-strategy-model.md, 06-indicators.md, 09-analytics.md, 13-testing.md, 07-accounts-tax.md (tax hooks), 04-data-pipeline.md (layer E, fail-closed), `docs/evidence/backtests.md`, 01-vision-targets.md (TR1), 02-process.md (AI-maintained components), `docs/analytics.md`, `docs/robustness-score.md`, `docs/strategy-library.md`, `docs/ai-maintained.md`.

## B1. Engine, backtester, reference implementation
- Full strategy model: indicators v1, signals (tolerance, delay, ensembles), chains, ranked blocks, exposure scaling, circuit breaker, synthetic leverage, USD and base-currency cash, costs, execution models, whole-share option, tax hooks (`TaxRegime` contract drafted).
- Reference implementation of the core math, written in a separate session that never reads `packages/core`.
- External golden values; testfol parity (same_close).
- **TR1:** re-run the evidence with next-day execution, costs and estimated tax in yen (owner's install); report median and share of 5-year windows.

## B2. Daily evaluation, library, forward records
- Evaluate all registered strategies daily (fail-closed, safe state); hash-chained forward records.
- Seed the library (10-15 families, owner approves `docs/strategy-library.md` first; families approved 2026-11-17). Daily evaluation, registration and forward records go live only after stage A's gates have passed and its stage review is done (decisions log 2026-11-01); until then on synthetic or stored data.

## B3. Robustness lab and statistics
- Parameter sweeps, walk-forward, block bootstrap, crisis replays; robustness score (formula approved first, pre-registered validation; machine checks and monthly monitoring, `docs/ai-maintained.md` component 2); deflated Sharpe and probability of backtest overfitting; Monte Carlo goal projection; regime history for the context pack.

## B4. Exploratory library
- Weekly variation sweep job, idea and trial log, exploratory registration and labels, round summaries (`docs/ai-maintained.md`, component 1). The `/maintain <component>` command that runs one round of any contract, and its schedule (how Claude reads the server's report before E1 is decided here). Registration of exploratory strategies starts only after stage A's gates have passed and its stage review is done, like any forward record (decisions log 2026-11-01).

> **Completion check:** when Stage B is believed done, read the full `REQUIREMENTS.md`, confirm every Stage B item and relevant requirement, list gaps, then run the stage review.

