# CLAUDE.md (Saku)

## Reading protocol (follow every session)
1. Read `docs/requirements/00-index.md` (its Status table names the current stage).
2. Read the current stage file in `docs/requirements/stages/` (ask if the current stage is unclear).
3. Read only the area files that stage file lists as relevant to the task, and the relevant sections of `docs/system-design.md`.
4. Read the full `REQUIREMENTS.md` only for the **completion check** at the end of a stage, or when the owner asks.

If a request conflicts with the requirements, point out the conflict and ask before proceeding.

## Pillars (priority order, use them for trade-offs)
1. Reliability: never act on wrong data or wrong calculations.
2. Evidence: research-backed, overfitting-aware, judged on tamper-evident forward results.
3. Decision clarity: trade-offs in the base currency and ranges, everywhere.
4. Accessibility: professional methods usable without understanding the math.
5. Honesty and protection: show uncertainty and luck; never oversell.

## Working rules
- Work stage by stage. Nothing beyond A1 goes live until its gate passes (A2 development during A1's window is allowed, see stage-a).
- Only the current stage is detailed. If a later-stage detail is unclear, ask; don't invent.
- Don't implement unrequested features; put ideas in `docs/backlog.md` and mention them.
- Small changes: one feature or fix per branch/PR, with tests.
- Ask before adding a dependency (MIT, Apache 2.0, BSD, ISC only; never GPL/AGPL/LGPL), an external service, or anything that could cost money.
- Never commit API keys, `.env` files or market data to the public repo. Real recorded responses go only in the private `private/` submodule.
- Requirement changes: edit the split files in `docs/requirements/`, run `pnpm docs:build`, add a `14-decisions-log.md` entry. Never edit `REQUIREMENTS.md` directly.
- Unsure about a provider's limits or terms: check current docs and record findings in `docs/data-spike.md` or `docs/data-pipeline.md`.
- The app makes no LLM/AI API calls.

## Agnostic core (mandatory)
- Nothing particular to one country, provider, broker, language or person is hardcoded in core. It is a plug-in (`docs/requirements/15-plugins.md`) or an admin setting.
- Public plug-ins use official APIs; unofficial, scraped or personal ones go in the private `private/` submodule. Public examples and tests use neutral made-up names.
- Plug-ins never call `fetch` directly (use the SDK's HTTP client) and never write to the database.

## Language (mandatory)
Every user-facing string goes through `packages/content` (next-intl); `en.json` is the base, other language files may be partial. No hardcoded user-facing text, including in plug-ins. Code, comments, database values, docs and commits in US English.

## Data rules (never break)
- Import only raw data; never import indicators or derived series. Provider adjusted values and issuer data are for verification only.
- Yellow: compute with a visible warning. Red: never present a normal signal; apply the strategy's declared safe state and give exact instructions.
- Never silently overwrite stored data; use the revision log.
- Never disable or loosen a check to make a run pass; report the failure.
- Fault injection must detect 100% of material faults (all sources available); single-source days are never green; new data paths need fault cases.
- Rates, FX and index values are read only through `asOf` (no look-ahead).
- Data-health status appears wherever a signal is shown.

## Execution and numerics
- Default execution is next-day (`next_open`). `same_close` only for testfol parity tests, labeled as not achievable.
- float64 for analytics; decimal.js for money, tax and quotas; money always carries its currency.
- Near-ties (within 1e-9 relative; within 1e-9 absolute against a bound of 0, requirements 06) keep the previous state, in both core and reference.
- Trading dates in America/New_York as `YYYY-MM-DD`; display in the install's time zone.

## Reference implementation
`packages/reference` (core math only, not tax) never imports from `packages/core`. If they disagree, find the root cause; never copy one into the other. External golden values (testfol, TradingView, owner's tax cases) take precedence.

## Integrity rules (never break)
- Drafts create no forward record. Registered versions and library strategies are immutable.
- Forward records are append-only and hash-chained over RFC 8785 canonical JSON (the hashed text is stored); they store what was actually signaled (including safe-state days). Recomputations are annotations, never edits.
- The finder uses only post-registration forward data as its sanity check; no look-ahead.
- The robustness formula is approved before validation; validation is run once on held-out data and recorded whatever the result. Never iterate until it passes.
- Never tune defaults, weights, tolerances or strategies to hit targets or make results look better. Report honestly; targets change only at target reviews.
- Every research-library strategy cites its research basis; exploratory strategies log their reason before any test (`docs/ai-maintained.md`).

## UX rules
- A UI feature is done only when tooltips, help text, glossary entries and decision-card text exist in `en.json` and in the owner's install languages (EN, JA).
- Every strategy display has a decision card and the full metric set; outcomes as ranges and base-currency amounts.
- Risks shown before a risky setting takes effect. No profiling questionnaires.
- No sign-up page. Every user-owned table has `owner_id`; every query on it is scoped to the signed-in user, and authorization is checked in every server action and route (never only in middleware). Market data stays global.

## Compute, jobs and MCP
- Heavy computation runs in server jobs or the browser (Web Workers), never in a web request.
- Jobs and plug-ins run only on the server; they refuse to run when `VERCEL` or `CI` is set. Idempotent, catch up on all unprocessed trading days, respect quotas, heartbeat only on full success; the daily keep-alive only while requirements 04 row H holds.
- MCP level 1 is read-only (reads the analysis copy; no writes, no notifications); compact responses (< 20,000 characters) including data-health status; `noAi` sources' raw data left out.
- Migrations are add-only (drop in a later migration).

## Testing
- External golden values first; core vs reference comparison; incremental vs full (≤ 1e-9); fault injection; chain verification; wrong-user authorization tests; synthetic fixtures in the public repo; no live calls in tests. Real-data suites run on the server (`pnpm verify`).
- CI gates: lint, typecheck, tests, build, `pnpm docs:check`, tooltip and metric coverage; language coverage from D1.

## Agents (the main session orchestrates)
The loop is the shared `/ship` (`~/.claude/commands/ship.md`, from the `selfhost-blueprint` repo
linked into `~/.claude`): tiers 0-3 decided by the changed files, Tier 3 handling, which questions
may stop the work, how to write for the owner, the setup review, doc review. Read it before any
Tier 1-3 work, with or without `/ship`. Any doc edit, Tier 0 work included, follows its section 9
(doc review): each changed hunk gets a doc level 0-3 by its content, and a hunk at level 1-3 is
reviewed before anything is built from it or it is pushed; a level 3 section a spec computes
from is reviewed before building even when older (its catch-up task goes first). This project's profile is
`docs/agents.md`: risk class, trust-territory paths, domain checklist, the model and effort per
role (pass them as `model` and `effort` every time an agent is started), the owner's list,
standing rules, doc paths, levels and review focus. The main session plans, writes the
spec, routes, triages and commits; it implements only trivial changes itself (a review fix of a
few lines, docs, a comment). Subagents cannot spawn subagents.

| Tier | When | Review |
|---|---|---|
| 0 | Docs, comments, config with no behavior change, test-only changes, a renaming refactor with unchanged tests | None; CHECKS only (exceptions: a doc hunk at doc level 1-3 gets its doc review, `/ship` section 9; actions-file items with commands get `Mode: actions`, section 6) |
| 1 | Product code outside trust territory (CLI wording and glue, tooling, ops scripts with no data effect; UI without numbers or signals) | `code-reviewer-light`; `ux-reviewer` if UI |
| 2 | A file on the trust-territory paths (listed in `docs/agents.md`); any new page | `code-reviewer`; `ux-reviewer` and `trust-reviewer` if UI |
| 3 | Tier 2 the normal loop cannot verify (`/ship` section 1 triggers) | plan review, then normal and adversarial review, `triage` |

UI reviews (`ux-reviewer`, `trust-reviewer`, the page crawler) start at D1.

## Communication
The report after each task (and at the end of a `/ship` run), short, no step recap:
```
Done: <what changed; tier and why>
Tested: <checks and tests; what was not tested>
Actions: <"New actions from this round are in <the actions file>." or "No new actions raised.">
Open issues: <unresolved after 2 rounds, known limits; or none>
Assumed: <every assumption about trading, statistics, data or tax (tax with the rule it rests on); or none>
Backlog ideas: <or none>
Reviewers: <each that ran: findings N, accepted N; useful, noisy or redundant (from the ledger)>
Agent feedback: <only if an agent was unhelpful: why, and which line of `docs/agents.md` (or, if it holds for every project, of the shared agent) to change>
```
A reviewer is noisy when over 70% of its findings were rejected across this and its last 3 runs; redundant when it had no accepted finding in its last 3 runs, or each was also found by another reviewer.
