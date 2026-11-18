# Agent profile

Read by the shared agents (the `selfhost-blueprint` repo's `claude/agents`, linked into
`~/.claude`) and by the orchestrator. The loop and tiers are the shared `/ship`
(`~/.claude/commands/ship.md`); the report format is in `CLAUDE.md`.

## The app

Saku is a rule-based investing assistant: it collects raw market data from several sources,
checks it, runs strategies and backtests, and keeps tamper-evident forward records of what it
signaled. The worst failure is acting on wrong data or a wrong calculation; a forward record,
once written, cannot be corrected (only annotated).

## Rules files

- Public: `CLAUDE.md`, all of it (the data, numerics, integrity and agnostic-core rules never
  break).
- Private: `private/ops/claude-rules.md` (read it if it exists).

## Risk class

A (silent and lasting): forward records are hash-chained and never corrected, and signals, money
and tax are acted on.

## Trust territory (Tier 2)

Areas: data pipeline, checks and data health, engine and indicators, backtests, forward records
and the hash chain, alerts about signals, money, tax, auth and authorization, migrations, secrets
handling; any new page.

Paths (a changed file here makes the change Tier 2):
- `packages/core/`, `packages/reference/`, `packages/data/`, `packages/db/`, `packages/auth/`
- `packages/plugin-sdk/src/` except `cli/` files that only change wording or argument parsing
- `plugins-public/src/`, `private/` code (not `private/ops/`)
- `ops/update-server.sh`, `ops/ci-status.sh`, `ops/copy-backups.sh`, `ops/systemd/`, `.github/workflows/`, the root `package.json`, `vitest.config.ts`, `.nvmrc`
- any app page or server route (from D1)

## Domain checklist

- No look-ahead: anything read before it was known; rates, FX and index values only through
  `asOf`.
- Unknown values never turned into 0 or a guess; a doubtful data state never gives a normal or
  confident result; red data applies the strategy's safe state.
- Stored data never overwritten without the revision log; forward records append-only and
  hash-chained; checks never loosened, tolerances never tuned.
- float64 for analytics, decimal.js for money, tax and quotas; money carries its currency.
- Near-ties as requirements 06 sets them: within 1e-9 relative of the bound keeps the previous state. Against a bound of exactly 0, |value| <= 1e-9 in the percent indicators' unit (percentage points) is a tie; this is not built yet, only the relative rule runs today. On a comparison's first valid day a tie with the reference is false (`docs/indicators.md`). Metric comparisons follow their own docs.
- Fault cases for every new data path.

## Owner decides

A closed list; anything else the orchestrator decides and reports. What a signal means, how money
or risk is shown, which data is trusted (when the requirements do not decide), requirement
changes, tax rules of a real regime or the core tax engine that the owner's cases do not settle
(a case settles a rule only when it tells its readings apart; the template regime's cases settle
only the template's own rules). How a
strategy-model feature matches testfol: only what the standing rule of 2026-11-17 leaves open. A
difference from a reference tool left after the Fixes step that changes, at the precision shown,
a risk number users see or a number a signal or step users act on is decided from (`/ship`
section 9 item 4); differences C63 covers wait on C63.

## Doc levels

Doc review (`/ship` section 9) levels each changed doc hunk by its content; this section only
raises a level.
- Docs: `CLAUDE.md`, `README.md`, `docs/`, `templates/`, `plugins-public/template/README.md`,
  `private/README.md`, `private/ops/*.md` (top level only), `packages/content/messages/en.json`
  whole (glossary, help, tooltips, decision-card and alert texts; a text stating a formula or value,
  such as the "square root of 252" tooltips, is level 3 by content) and
  `packages/content/messages/ja.json` the same way, every plug-in's `messages/**/*.json` (public and
  private) the same way, and `.env.example`. A messages file (`en.json`, `ja.json`, any plug-in's
  `messages/**/*.json`) has no headings, so a change brings it whole into scope (`/ship` section 9),
  with the same keys in the other language files. Its parts are groups of whole top-level keys, filled in file order (slug: the key), of
  at most 4,000 words. A key counts as its `en.json` words (string values split on
  whitespace; key names and JSON syntax not counted) times the language files that hold it (a file holds a key when it has any string under it). A key
  over the limit splits into groups of its whole next-level keys (slug: `key.subkey`), not mixed
  with other keys. A part runs at the level of its
  highest key or hunk, and `Doc-Level` and the `doc-reviews.csv` row take the highest level any
  part ran at. Unchanged keys come in at their own content level, and a row covers a key only at
  or above it.
  `private/` docs are diffed in the submodule, every command run as `git --glob-pathspecs -C
  private` with the pathspec `-- README.md 'ops/*.md' '**/messages/**/*.json'`: `diff <old>..<new>`
  (the ids from the Subproject commit lines of `git diff <range> -- private`, any `-dirty` suffix
  dropped); `diff <pointer>..HEAD` for commits no row covers yet (`<pointer>`: the main repo's
  recorded pointer at the range end, or HEAD's for the working tree); `diff HEAD` for staged and
  unstaged changes; `ls-files --others --exclude-standard` for untracked doc files, reviewed whole.
  All are reviewed before the owner pushes `private/`. Excluded: `REQUIREMENTS.md`
  (generated, reviewed through `docs/requirements/`), `LICENSE.md`.
- Floor: 1 for every hunk on the doc paths, wording-only hunks included. Only the level 0 kinds
  stay 0: the actions, done and notes files (the notes' Decisions section is a decisions log:
  level 2), `docs/backlog.md`, ledgers and run folders.
- Paths that raise: `docs/requirements/` at least 2 (wording-only hunks included); `templates/` 3.
- Reference tools, run only by the owner (a value from a run is an owner check, `/ship` section 9
  item 5): as requirements 13 names them, with its tolerances and `docs/parity.md`'s records:
  testfol for strategy-model features, TradingView for indicator values, the owner's tax
  cases (the template regime's cases for that regime only). Until C63 (in the actions file: whether indicators and metrics also follow testfol) is
  answered, indicators and metrics keep their documented readings (TradingView, cited sources),
  differences from testfol go in `docs/parity.md` Known differences, and parity settles no shown
  metric. testfol golden values are only the requirements 13 stats (CAGR, max drawdown, switches)
  of a `docs/parity.md` case; any other testfol number is a lead, except an owner run's result for
  a detail requirements 05 leaves to testfol runs. A testfol help page quoted
  with `read:` (https://testfol.io/help) is a source for a behavior it describes, not one it only
  names.

## Doc review focus

- Also the Domain checklist above and `CLAUDE.md`'s data, numerics and integrity rules.
- No look-ahead: every rule that reads data says which day's value it reads and that the value was known by then
  (rates, FX and index values only through `asOf`).
- Formulas and statistics: units, day counts, sample or population and annualization stated; each
  definition matches its cited source, and a strategy-model feature (requirements 05's signal logic, allocations, holdings
  and timing; not 06 indicators or 09 metrics) matches testfol (standing rule 2026-11-17). A
  difference on a parity stat is settled as requirements 13 and `docs/parity.md` say; any other
  difference through `/ship` section 9's Fixes step.
- Missing, unknown, yellow or red inputs: what the rule does (never 0 or a guess; yellow computes
  with a visible warning; red applies the safe state).
- Saku-only: a strategy-model feature testfol lacks is Saku-only and labeled (requirements 05)
  when a read help page, a dated owner answer or an owner run shows the lack; until then the lack
  is a tracked check (`/ship` section 9 item 5), which holds back nothing the requirements or the
  decisions log already settle. A deviation forced by `CLAUDE.md`'s "Data rules" or "Execution and
  numerics" is stated in 05 with a decisions-log entry naming testfol's behavior and that rule,
  with no Saku-only label; `same_close` keeps its 05 label.
- Tax rules name the law they rest on (article, effective date); money names its currency and
  where and how it is rounded (rounding mode).
- Integrity: forward records, the hash chain and immutability (registered versions, library
  strategies, the approved robustness score) are never weakened: a changed definition
  reaches them only as a new version, and changing an approved one is `/ship` section 9 item 3.

## Standing rules

Confirmed by the owner 2026-11-04; later entries carry the date of the owner's answer.

- 2026-10-29: reviewer findings: fix what is right, take the recommended option on cosmetic
  asks, skip what is wrong; ideas that fit the current stage are built, others go to
  `docs/backlog.md`.
- 2026-11-01: admin-only operational alerts (about the server and the runs, never data or
  signals) may go out before the A1 gate.
- 2026-11-17 (C30, C31, decisions log): a strategy-model feature testfol has is built as testfol
  does; details its documentation leaves open are checked with testfol runs: before building where
  requirements 05 says so (05:8, ranked blocks), otherwise as tracked checks (`/ship` section 9
  item 5). Saku-only features and forced deviations: as Doc review focus states.

## Texts and time

- User-facing text: `packages/content` (`en.json` base, `ja.json` for the owner's install).
- Trading dates in America/New_York as `YYYY-MM-DD`, shown as they are (never converted); times display in the install's time zone (requirements 12, admin settings).

## CHECKS

`pnpm check:all`

## Models and efforts

The orchestrator passes these values as `model` and `effort` when it starts each agent.

| Role | Model | Effort | Note |
|---|---|---|---|
| builder | sonnet | medium | |
| builder-heavy | opus | high | chained records and money: mistakes cannot be recomputed away |
| code-reviewer-light | sonnet | medium | |
| code-reviewer | opus | high | accepted findings in nearly every run so far |
| Tier 3: builder-heavy, code-reviewer | opus | xhigh | plan, build, normal and adversarial review |
| ux-reviewer | sonnet | medium | Tier 1 and 2 UI, from D1 |
| trust-reviewer | sonnet | medium | Tier 2 UI, from D1 |
| triage | opus | medium | when two or more reviewers ran |
| challenger | opus | high | direction only, on request or at a stage's start |
| summarizer | haiku | low | |
| doc-reviewer-consistency | opus | high | doc level 1-3 |
| doc-reviewer-clarity | sonnet | high | doc level 2; a different model on purpose |
| doc-reviewer-source | opus | high | doc level 3; web tools |
| doc-reviewer-examples | opus | xhigh | doc level 3 |
| doc-reviewer-adversarial | opus | xhigh | doc level 3 |
| doc-reviewer-derive | sonnet | high | on trial, doc drills only |

## Reviews used

- Tier 0: none (except doc review and the actions-file review, below). Tier 1: code-reviewer-light (+ ux-reviewer if UI, from D1). Tier 2:
  code-reviewer (+ ux-reviewer and trust-reviewer if UI, from D1). Tier 3: code-reviewer on the
  plan, then code-reviewer normal and adversarial, triage (+ ux-reviewer and trust-reviewer if
  UI, from D1).
- Doc review (`/ship` section 9), in any tier, Tier 0 included: doc level 1 consistency; level 2
  consistency and clarity; level 3 consistency, source, examples and adversarial; triage
  (`Mode: docs`) when two or more ran.
- Owner's actions file: when items with commands were added or changed, code-reviewer-light with
  `Mode: actions`, once per task, any tier (`/ship` section 6).
- Page crawler for screenshots: from D1 (phone, wide, half-widescreen 1920 px, full widescreen
  3840 px, dark; Japanese too when translated).

## Paths

- Spec template: `docs/spec-template.md`.
- Run logs: `.agent-runs/<date>-<slug>/` (git-ignored).
- Ledgers: `private/ops/agent-ledger.csv` (per reviewer run), `private/ops/run-ledger.csv` (per
  task, from 2026-11-03); reviewed docs in `private/ops/doc-reviews.csv` (from 2026-11-18).
- Owner's copies of sources: `private/sources/<slug>.<ext>` (slug: author-year, or site and page; a
  second with the same slug adds a letter, `smith-2020b`), added by the owner for tracked items
  (`/ship` section 9, item 5). The main session passes the copy's path to `doc-reviewer-source`,
  which cites it as `read: private/sources/<file> "<quote>"`; the main session runs section 9's
  quote check on the copy and records it in `log.md`; a new `doc-reviews.csv` row for the scope
  closes the tracked item. A copy that disagrees with the doc: the doc is fixed, and code built
  from it becomes a code task with `escape_of`.
- Owner's actions: `private/ops/actions.md` (done items and the work log in `actions-done.md`).

## Setup changes

- 2026-11-03: risk class A recorded; Tier 3 row added (`xhigh`); run ledger started.
- 2026-11-04: challenger added (opus high); evaluated per `/ship` section 8, not by the noisy or redundant triggers.
- 2026-11-07: from a spend measure over one session in each project, about a tenth of it avoidable around builders: builders auto-compact at 200k, a long rehearsal runs in the background with no polling and on a small sample while fixing, a start map goes in the builder's prompt, a stale resume above about 150k gives way to a fresh builder; the agent ledger gains `severe` and `fix_caused`; `spend-view.mjs` joins the setup review. No review step changed.
- 2026-11-07: `/ship` gains class B only rules (a recoverable route for one-offs, two triage rules). This project is class A: its Tier 3 and triage are unchanged.
- 2026-11-07: by the owner, review measures run only when the setup changes, not per setup review: a reviewer's text, model or effort, or a new model version, which `setup-view.mjs` now reports. No review step changed.
- 2026-11-11: by the owner, edits to the shared setup are checked by what they change: any edit to `/ship` or a shared agent is Tier 3; review measures rerun only for what code reviewers get; a loop edit that could let more through gets a back-check on past tasks. Shared-setup items for the owner now live in the blueprint's `private/global-actions.md`. This project's own reviews are unchanged.
- 2026-11-18: by the owner (G3), doc review adopted (`/ship` section 9, blueprint 6d358e0): doc levels, review focus and the six doc reviewers' rows (class A defaults). Adoption is the commit adding this entry; doc text from before it is reviewed by catch-up tasks (`doc-catchup-`). For docs in `private/`, adoption is the submodule commit the adoption commit's pointer records; text from earlier submodule commits is reviewed by catch-up.
- 2026-11-18: the profile's testfol, reference-tool, metric and Saku-only paragraphs cut to pointers to requirements 05, 13, the decisions log and `/ship` section 9, where those rules live: five review rounds of the longer text kept finding new ambiguities in its restatements. Rules found nowhere else stay as one sentence each (C63 interim, never-alter guard, strategy-model scope, forced deviations, item-4 route, tax, messages-file parts).
