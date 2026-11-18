# System design (v0.4, Saku)

How Saku is built. Stage A is designed in detail; later stages are outlined and detailed at their stage reviews. Requirements live in `docs/requirements/`. The structure follows the owner's other app, Tora: a generic public repo, plug-ins for everything particular to a place, provider or person, and private specifics in a submodule.

## 1. Components

```mermaid
flowchart LR
  subgraph Sources
    T[Tiingo]
    AL[Alpaca / Massive]
    Y[Yahoo]
    E[ECB FX]
    F[FRED]
    I[ETF issuers]
  end
  subgraph Server [Admin's always-on machine]
    J[jobs CLI + plug-ins<br/>ingest, verify, evaluate,<br/>forward-track, notify, backup, anchor]
    DB[(SQLite file)]
    W[Next.js app<br/>127.0.0.1:3001]
  end
  M[MCP server, on the machine running Claude<br/>reads the analysis copy]
  N[Discord / Telegram]
  H[healthchecks.io]
  TS[RFC 3161 timestamp authority]
  FN[Tailscale Funnel]
  P[Phones and browsers]
  T & AL & Y & E & F & I --> J
  J <--> DB
  W <--> DB
  J --> N
  J --> H
  J --> TS
  P --> FN --> W
  DB -. daily backup .-> M
```

| Component | Responsibility | Stage |
|---|---|---|
| `packages/plugin-sdk` | Plug-in contracts, polite HTTP client, jobs CLI | A1 |
| `plugins-public/`, `private/` | Source, calendar and notifier plug-ins (public, private), tax regimes, templates | A1, C1 |
| `packages/data` | Verification layers, severity rules, stand-in rule, fault injection, calendars | A |
| `packages/db` | Schema, migrations, queries, user CLI, seed, backup and restore | A1 |
| `packages/auth` | Passwords, TOTP, backup codes, secret encryption | A1 (tables, CLI), D1 (UI) |
| `packages/core` | Engine: adjusted series, indicators, signals, strategies, execution models, backtests, metrics (`docs/analytics.md`), tax engine | A2 (minimal), B, C |
| `packages/reference` | Independent core math (not tax) | B1 |
| `packages/core/src/analytics` | Metrics, overfitting statistics, Monte Carlo (B3); robustness and finder later (B3, F3) | B3, F3 |
| `apps/web` | UI, server actions (light only), admin pages | D (admin bits earlier as needed) |
| `packages/mcp` | Read-only MCP server | E |

## 2. Product model and infrastructure
- **A closed install for a few accounts.** No sign-up page; the first admin is made with `pnpm user create`; admins manage accounts in the app. Each person's data is scoped by `owner_id`; market data, checks, health, plug-in descriptions and the library are shared.
- **Self-hosted.** Everything runs on one always-on machine as systemd services under the admin's user. The owner's: a mini PC (Intel N150, 16 GB, 500 GB SSD, Ubuntu Server 24.04), shared with Tora (port 3000, nightly collect after midnight JST, a VNC display).
- **Reached through Tailscale Funnel** (owner: `tailscale funnel --bg --https=8443 3001`). Tora's watchdog resets all Funnel mappings when its address fails, so it re-adds Saku's (maintained on the Tora side).

| Environment | Where | Purpose |
|---|---|---|
| Local | Developer's PC (WSL), SQLite file, synthetic test data (the demo seed, `pnpm demo`, arrives in D1) | Development and tests on synthetic data |
| CI | GitHub Actions on the public repo | Lint, typecheck, tests, build, coverage gates; synthetic data only, no secrets; jobs refuse to run here |
| Production | The admin's machine | App, database, jobs, backups, `pnpm verify` on real data |

**Secrets** (the server's `.env` only): `AUTH_SECRET` (signs sessions, encrypts TOTP secrets and alert channel targets; kept in a password manager, a restored database needs the same one), provider keys (`TIINGO_API_KEY`, `FRED_API_KEY`, `ALPACA_*`, `MASSIVE_API_KEY`), `HEALTHCHECK_URL` (daily session ping and keep-alive; the self-update also reports a failure to it when it cannot go back), `HEALTHCHECK_WEEKLY_URL`, `HEALTHCHECK_MONTHLY_URL`, `TELEGRAM_BOT_TOKEN` (one bot per install). Alert targets (webhook addresses, chat ids) are stored encrypted in `notification_channels`, admins' operational channels flagged there.

## 3. Schedules (systemd timers, server time zone)
The US close is 05:00 or 06:00 JST (summer/winter). A1 measures when each bar source's data is final. Until then data counts as final after 20:00 New York (`SAKU_DAILY_AFTER`): the daily run is the 20:20 New York check, 09:20 JST in summer and 10:20 JST in winter.

| Unit | Timer | Does |
|---|---|---|
| `saku-daily` | hourly (`OnCalendar=*-*-* *:20:00`, `Persistent=true`) | Each check first runs `pnpm probe` (A1 measurement; its failure never stops the daily job). Once per trading day, at the first check after data is final: ingest, verify, evaluate, forward entries, re-check and day alerts, stand-in annotations and their alerts, recompute, timestamp, data-health admin alert, disk check, backup, stamp, session ping. A run that did not finish runs again at the next check. When the day is done: the session ping again if it failed, then a red re-check run while one is open (requirements 04 "Red re-check before execution"; it writes no stamp and sends no session ping; a re-check that failed after its deadline is not run again until `pnpm daily --force`), then the keep-alive (also after a re-check run); then exit. |
| `saku-weekly` | Sunday 10:37 | Full refetch, revision diff, full recomputation, `pnpm verify` (core vs reference, parity, incremental vs full on real data) |
| `saku-monthly` | 1st, 11:47 (2nd and 3rd: retry only; through the 7th once built) | Audit report of the previous month (`pnpm monthly`), stored in the activity log, short form to admins after the A1 gate |
| `saku-update` | every 5 min | Only a main-repo commit that passed CI: pull it and the private commit it records, Node, install, migrate, check (plug-ins load, typecheck, tests; build, restart and the app answering once the app exists); go back and alert on failure; holds the jobs lock |
| `saku-app` | service | Web app on `127.0.0.1:3001` |
| Key-day (F1) | around 21:00 | Post-v1 |

All jobs and the self-update share one lock (`~/.local/state/saku/locks/jobs.lock`): a job that finds it held logs "Another job is running" and exits 0, and the update tries again at its next 5-minute check. The update also waits while a red re-check is open and its deadline is ahead, so it never holds the lock at a re-check's last check before its deadline, and a re-check stuck past its deadline never holds back the update that fixes it (not built yet: today that check exits, and the day is recorded late, on the safe state). Stamps in `~/.local/state/saku/stamps/`: `daily`, `heartbeat`, `keepalive`. The monthly job records the months done in its run (`job_runs.dates_processed`); the weekly job keeps no stamp. A weekly tick that finds the lock held is retried at the next hourly check while no weekly run has completed since that tick (not built yet: today it waits a week). Heavy jobs run with `Nice=10` and a `CPUQuota`. Saku's daily run (morning JST) and Tora's collect (after midnight) do not overlap. Red re-check runs (hourly until their deadline) and catch-up runs after an outage can overlap it; they run with the same `Nice=10` and `CPUQuota`.

## 4. Daily pipeline

```mermaid
flowchart TD
  S[Start: hourly check, after pnpm probe] --> D{Latest final session stamped?}
  D -- yes --> PR[Session ping again if it failed and the latest daily run succeeded]
  PR --> RC{Red re-check open, not stuck past its deadline?}
  RC -- no --> X[One keep-alive per requirements 04 row H; exit]
  RC -- yes --> C
  D -- no --> C[Target: latest final session; fetch and grade it and the 10 sessions before]
  C --> F[Plug-ins fetch: bars from every bar source, FX, series, issuers]
  F --> R[Store raw data, write revision log]
  R --> U[Un-split closes of split-adjusted sources]
  U --> V[Layers A-D per ticker and date]
  V --> SI{Primary missing?}
  SI -- yes --> ST[Stand-in rule: secondaries agree, decision-margin test]
  SI -- no --> A
  ST --> A[Compute adjusted series and returns]
  A --> V2[Return-based cross-checks, layer C]
  V2 --> HS[Severity rules: health per ticker and overall]
  HS --> E{Status of strategy inputs}
  E -- green/yellow, before any re-check deadline --> EV[Evaluate signals, next-day execution]
  E -- red, a later check before the deadline --> OP[Open or keep the re-check: provisional alert, no entry yet]
  E -- red at the last check before the deadline or with none left, or a re-check past its deadline whatever the grade --> SS[Apply declared safe state]
  EV --> FW[Append forward entry to hash chain]
  SS --> FW
  OP --> N
  FW --> N[Re-check and day alerts, idempotent, per user language]
  N --> SA[Stand-in annotations and their alerts, recompute]
  SA --> TSA[Timestamp chain heads]
  TSA --> AH[Data-health admin alert, disk check]
  AH --> B[Backup]
  B --> HB{Full success?}
  HB -- yes, the day's own run --> P[Stamp the day, ping heartbeat]
  HB -- yes, a re-check run --> K[No stamp, no session ping; one keep-alive per row H]
  HB -- no --> L[Log, admin alert, no ping or keep-alive, retry next check]
```

**Progress per trading date:** there is no state column. Progress is read from the stamps (`daily`, `heartbeat`), `data_health` (the grade per ticker and overall), `forward_entries` (per version and date), `red_rechecks` (open and closed re-checks) and `alerts_sent` (what each channel was told).

**Idempotency:** alerts keyed per channel by (subject, trading date, alert type) in `alerts_sent` (subject: the strategy version, or the job type for operational alerts); forward entries keyed by (version, date). A stand-in correction alert (`stand_in_corrected`) is keyed by version, ticker and stand-in date too (subject `stand_in:<version>:<ticker>`, `@<stand-in date>` added for a later entry than the stand-in day), as its annotation is once per version, entry date, ticker and stand-in date; one about an annotation that does not read back by the annotation's id (`stand_in_unreadable:<id>`).

## 5. Data model

SQLite through Drizzle. Prices and returns as `real` (float64); money, tax and quota amounts as decimal `text` with a currency column; trading dates as `text` (`YYYY-MM-DD`, America/New_York); timestamps as ISO 8601 `text`. Enum columns with CHECK constraints. Migrations add first and drop in a later migration, and leave the previous release working on the migrated database (section 13).

Tables (A1 creates the market data, auth, settings and operations tables; `issuer_records` comes with A3 and the strategy, forward record, journal and channel tables with A2; `user_tax_accounts` is from C1 and `deposit_rates`, `deposit_rate_revisions` from C2, built ahead during stage A's window):

| Table | Key columns | Notes |
|---|---|---|
| `users` | id, username, password_hash (null until set up), totp_secret_enc (encrypted with `AUTH_SECRET`), totp_last_step (replay guard), is_admin, disabled_at, language, setup_token_hash, setup_expires_at (one-time setup link, 24 hours), created_at, updated_at | |
| `user_devices` | id, user_id, label, created_at, last_seen_at, revoked_at | Max 2 active |
| `backup_codes`, `login_attempts` | | Auth |
| `app_settings` | key, value | Install-wide admin settings (base currency, time zone, languages, regime, broker costs, benchmark set, ...; list in `docs/setup.md`, "Settings") |
| `deposit_rates` | rate_pct, from_date, currency, actor, created_at | The base currency's deposit rate as a dated series, append-only (triggers; a new entry starts after the latest or before the earliest, never on or between), read through `depositRateAsOf` (C2, migrations 0018, 0020) |
| `deposit_rate_revisions` | entry_id, old_rate_pct, new_rate_pct, reason, actor, created_at | Corrections of a deposit rate entry (the revision log), append-only; each replaces the rate in force (trigger-checked chain); `depositRateAsOf` reads those known by its `knownBy` (migration 0020) |
| `user_settings` | owner_id, example_amount, example_currency, defaults (json), updated_at | Per user |
| `plugin_info` | key, kind, description (json), saved_at | Written by each job run; the description also keeps `formerProviders` (`{ id, since }`: provider ids it was saved under before and when each stopped, for 32 days) |
| `source_roles` | data_kind, plugin_key, role, position | Admin's choice |
| `symbols` | id, ticker, tier, asset_class, currency, exchange, leverage_factor, underlying_symbol_id, index_series, issuer, domicile, inception_date, active | Leverage, underlying and index series drive layer C; leverage (stated for every symbol at import) and domicile (ISO 3166-1 alpha-2, null when not stated) feed tax regimes' eligibility and withholding |
| `bars_raw` | symbol_id, date, source, open, high, low, close, close_is_split_adjusted, volume, div_cash, split_factor, provider_adj_close, fetched_at; PK (symbol_id, date, source) | Never deleted |
| `bars` | symbol_id, date, open, high, low, close (unadjusted), volume, div_cash, split_factor, adj_close (ours: forward-accumulated total-return index), source, stand_in, stand_in_band, stand_in_basis (0012: the band and basis of the build that wrote a stand-in bar), status; PK (symbol_id, date) | Canonical |
| `bar_revisions` | id, symbol_id, date, source, field, old_value, new_value, detected_at, run_id | Raw fields only |
| `symbol_revisions` | id, symbol_id, field, old_value, new_value, reason, actor, created_at | The revision log of symbol fields a re-import changes, fills or clears (C38, migration 0022): one row per field with its reason; append-only (triggers refuse update, delete, a blank reason or an unchanged value) |
| `readjustments` | id, symbol_id, source, from_date, to_date, factor, detected_at, run_id | One row per provider re-adjustment of adjusted values |
| `issuer_records` | symbol_id, source, date, nav, currency, distribution, split, fetched_at; PK (symbol_id, source, date, fetched_at) | Best effort, layer D checks only. A changed value for a date is a new row (the latest counts); never overwritten |
| `fx_rates` | pair, date, source, kind (valuation, tax_mid, tax_buy, tax_sell), rate, published_at, known_at, fetched_at; PK (pair, kind, date, source, known_at, fetched_at) | Valuation vs tax rates kept separate; generic tax kinds, each regime maps its names (TTM/TTS/TTB) onto them. A new value for a date and publication time (the same instant in any spelling) is a new row (vintage); `known_at` = `published_at`, else `fetched_at`; a restatement of a stored vintage is known from its fetch (also on read, for older rows), so `asOf` returns what was known at any moment |
| `series` | series, date, value, source, published_at, known_at, fetched_at; PK (series, date, source, known_at, fetched_at) | Rates, index, later macro; kept by vintage like `fx_rates`; `known_at` serves `asOf` |
| `series_withdrawals`, `fx_withdrawals` | as `series` and `fx_rates` without the value; same PKs | A source's withdrawal of a date's value (FRED: a later vintage reading '.'): from `known_at` on, `asOf` treats the date as having no value (looks further back), until a later value row restores it. Stored once; nothing in `series` or `fx_rates` changed |
| `series_spans` | series, source, fetched_at, first_date, last_date; PK (series, source, fetched_at) | The span a series answer complete for its span covered, per compared full fetch: first point's date and the requested end. Append-only; read only to list the stored dates newly before the served span once (spec 2026-10-31 vanished-values) |
| `check_results` | id, run_id, layer, check_name, symbol_id, source, date, status, observed, expected, tolerance, message | Daily: all in the window; full-history passes (bootstrap, `checks`, weekly): non-green only |
| `check_summaries` | run_id, layer, check_name, checked, passed, max_deviation | Full-history passes |
| `stand_ins` | symbol_id, date, source, close, band, basis, run_id, created_at, primary_close, deviation, resolved_at, resolved_run_id, closed_at, closed_by, close_reason (0011); PK (symbol_id, date) | Secondary bars used for a missing primary day; resolved when the primary arrives, or closed by an admin with a reason when it never will (requirements 04 stand-in rule 5; the first close, set once, the row's values then frozen by triggers) |
| `stand_in_closes` | id, symbol_id, date, source, close, band, basis, closed_by, reason, closed_at (0012) | Every admin close of a stand-in, append-only (triggers refuse update, delete, empty reason); the latest one settles it while the canonical bar has its price; a close made before 0012 is only in `stand_ins` |
| `closed_event_resolutions` | id, symbol_id, date, source, div_cash, split_factor, resolved_by, reason, resolved_at (0013) | An admin's resolution of a dividend or split dated on a closed day that is not real: it lifts that red only for the event's values as stored then. Append-only (triggers) |
| `data_health` | id, run_id, date, symbol_id (null = overall), status, reasons | Daily: all in the window; full passes: non-green symbol rows and every graded date's overall row |
| `health_coverage` | run_id, symbol_id, from_date, to_date; PK (run_id, symbol_id) | Full passes: the dates graded per symbol (a missing non-green row is green only inside) |
| `strategies` | id, owner_id, name, definition (json), created_at, updated_at | Drafts only (no status column): no forward record |
| `strategy_versions` | id, owner_id (null = library), strategy_id, name, canonical_json, registered_at, hash, costs_resolved (0021; not in the hashed text), model_keys (0024; key-set number of the stored `model`, 0 for versions stored before it; not in the hashed text) | Immutable |
| `forward_annotations` | id, version_id, date, kind, detail, run_id, created_at | Append-only; corrections and recomputations |
| `red_rechecks` | id, version_id, date, first_red_at, first_run_id, reasons, deadline, provisional (json), provisional_sent_at, provisional_channels, final_at, final_run_id, outcome (cleared, safe_state, late, not_rechecked), final_sent_at, final_channels; unique (version_id, date) (0014, 0015) | A day red at its first grading (requirements 04 "Red re-check before execution"). A set value is never changed and no row is deleted (triggers) |
| `forward_entries` | version_id, date, payload (canonical JSON text as hashed), allocation, holdings (json), safe_state_applied, equity, data_status, prev_hash, hash, run_id, created_at; PK (version_id, date) | Append-only |
| `chain_anchors` | id, chain_head_hash (sha256 of `heads`), heads (RFC 8785 text of {kind: 'anchor', date, heads}), anchored_at, method (rfc3161), authority, proof | |
| `journal_entries` | owner_id, version_id, signal_date, action (done/skipped/delayed), action_date, note | CLI in A2, UI in D1 |
| `notification_channels` | id, owner_id, type (the `Notifier` plug-in key), target_enc, admin, enabled | Per user; admin channels flagged; disabled, never deleted |
| `user_tax_accounts` | id, owner_id, account_type (a key of the install regime's account types, never `taxable`), opened_on, created_at, closed_on; unique (owner_id, account_type) while closed_on is null (0017) | Per user (requirements 07). `taxable` is implied for every user, never stored. Never deleted; only closed_on is set, once (triggers); no INSERT OR REPLACE over a row (0019); a reopened account is a new row, opened after the type's latest close. A row locks `tax_regime` (`USER_TAX_TABLES`) |
| `alerts_sent` | owner_id, channel_id, subject (version id or job type), date, type, allocation, sent_at; unique (channel, subject, date, type) | Idempotency; `allocation` is what the channel was last told |
| `job_runs` | id, job_type (daily, weekly, monthly, bootstrap, checks), started_at, finished_at, status, dates_processed, error, heartbeat_sent, recheck (0014: a red re-check run, left out of the A1 gate count) | |
| `provider_usage` | provider, window_type, window_start, request_count, unique_symbols | Quota guard |
| `activity_log` | id, at, actor, action, detail | Admin tasks, updates, resets |

Protected rows cannot be replaced: `INSERT OR REPLACE` deletes a conflicting row without firing its DELETE trigger while recursive triggers are off (SQLite's default, which SQLite says may change; the guards hold either way; read: https://www.sqlite.org/lang_conflict.html "When the REPLACE conflict resolution strategy deletes rows in order to satisfy a constraint, delete triggers fire if and only if recursive triggers are enabled."; read: https://www.sqlite.org/pragma.html "Recursive triggers may be turned on by default in future versions of SQLite."), so BEFORE INSERT guards (0019; 0020 for the deposit-rate tables; 0022 for `symbol_revisions`) refuse any insert whose key exists in `user_tax_accounts` (also an open row of the same owner and type), `stand_in_closes`, `closed_event_resolutions`, `red_rechecks` (also the version and date), `strategy_versions`, `forward_entries`, `forward_annotations`, `chain_anchors`, `deposit_rates`, `deposit_rate_revisions` and `symbol_revisions`; 0023 refuses an insert of the `app_settings` row `forward_records_from` with another value than the stored one while `strategy_versions` has a row, beside its no-update and no-delete triggers. `stand_ins` is not guarded this way: the verify run upserts open stand-ins by key (an upsert fires BEFORE INSERT triggers too, before its conflict is resolved; not shown by a source or a test yet); its closed rows stay protected against updates and deletes.

Every user-owned table is scoped to its user (`owner_id`; `user_id` on `user_devices` and `backup_codes`; forward entries, annotations and re-checks through their version's `owner_id`; rows with their own `owner_id`, such as `journal_entries` and `alerts_sent`, by it, even when they point to a library version; library versions `owner_id` null, shared with their child rows: every user reads them, no user changes them); every query on it is scoped in `packages/db` query functions that take the signed-in user, and tests call each server action as another user. Market data tables are global; only jobs write them. Later stages add (all with `owner_id`) trades, cash balances, tax lots, quota ledger, loss carryforward, paper portfolios, alerts, robustness reports, finder results.

Calendars (NYSE, bond market, ECB) are versioned files from `CalendarSource` plug-ins.

## 6. Key interfaces (sketches)

```ts
interface PluginInfo {
  key: string; kind: PluginKind; name: string; provides: unknown; suggestedRole: 'primary' | 'secondary' | 'check';
  limits?: { perMinute?: number; perHour?: number; perDay?: number; symbolsPerMonth?: number };
  provider?: string; // default: the key; plug-ins of one provider share one count of requests (same limits)
  keyEnv?: string; termsUrl: string; noAi?: boolean; unofficial?: boolean;
  calendar?: string; // series and FX: the calendar it publishes on (a missing value on a closed day is an expected gap)
  dividendListingLagDays?: number; // bars: lists a cash dividend up to this many days after its ex-date (layer B dividend_pending)
}
interface PluginContext { http: PoliteHttp; now: Date; log: Logger; }
interface BarSource { info: PluginInfo; fetchBars(ticker: string, from: TradingDate, to: TradingDate, ctx: PluginContext): Promise<RawBar[]>; } // RawBar flags split-adjusted closes
interface SeriesSource { info: PluginInfo; fetchSeries(id: string, from: TradingDate, to: TradingDate, ctx: PluginContext): Promise<SeriesPoint[] | SeriesFetch>; } // with publishedAt when known; SeriesFetch = { points, completeSpan } (current values complete for their span: core infers withdrawals on full fetches, docs/data-pipeline.md "Vanished values")
interface FxSource { info: PluginInfo; supports(pair: string): boolean; fetchRates(pair: string, from: TradingDate, to: TradingDate, ctx: PluginContext): Promise<FxRate[]>; }
interface TaxFxSource { info: PluginInfo; supports(pair: string): boolean; fetchRates(pair: string, from: TradingDate, to: TradingDate, ctx: PluginContext): Promise<TaxFxRate[]>; } // C1; TaxFxRate = FxRate & { kind: tax_mid|tax_buy|tax_sell; name: the regime's rate name }; checked whole before storing (docs/data-pipeline.md "Tax FX")
interface IssuerSource { info: PluginInfo; supports(ticker: string): boolean; fetchRecords(ticker: string, from: TradingDate, to: TradingDate, ctx: PluginContext): Promise<IssuerRecord[]>; }
interface TaxRegime { info: TaxRegimeInfo /* key, version, ... */; yearStart: string; yearDate; fxDate; accountTypes: TaxAccountType[]; quotaGroups?: QuotaGroup[]; costBasis; fx; foreignWithholding; transfers; texts; } // declarative, C1; amounts and rates as decimal text (docs/plugins.md "Writing a tax regime")
// Checks: pure functions in packages/data/src/checks.ts (layerA, layerB, leverageCheck, indexCheck, fxCheck, ...), each returning CheckResult[]; no registry or shared context
type HealthStatus = 'green' | 'yellow' | 'red';
interface Notifier { info: NotifierInfo; validTarget(target: string): boolean; send(target: string, text: string, ctx: PluginContext): Promise<void>; } // A2; text already in the user's language
type Execution = 'next_open' | 'next_close' | 'same_close';
```

A plug-in package's `src/index.ts`: `export const bars: BarSource[] = [...]; export const series: SeriesSource[] = []; ...` (only the kinds it has).

## 7. Verification architecture
- **Pure check functions** (`packages/data/src/checks.ts`, each returning `CheckResult[]`), called by the verify job with the sources, issuer records, FX, series, calendars and metadata each one needs. The **severity aggregator** maps results to health per the rules in 04, including the stand-in rule.
- **Yahoo handling:** closes are un-split using recorded split events before comparison; adjusted series compared on daily returns, not levels.
- **Layer C tolerances**, as docs/data-pipeline.md "Checks" sets them: `leverage_track` 0.5pp plus 10% of the absolute expected move, on total returns (ex-dividend days included), against leverage x the underlying's total return (SSO, UPRO: SPY); `index_match` 0.1pp (`checks.ts` `indexDay`).
- **Point-in-time:** `asOf(series, date)` is the only way core reads rates, FX and index values, live and in backtests: the last value known at 09:30 New York on the date (requirements 04); checks and freshness grades read values as known at the run's time.
- **Fault injection harness:** applies one material mutation at a time to clean synthetic data and asserts detection and the grades that the fault table in docs/data-pipeline.md expects for each row, for the day and for the strategy: a red row gives no normal signal; a yellow row keeps the normal signal with a warning and is never green; a row on data the signals do not read (a cash rate or FX behind, withdrawn or down) grades the day and leaves the strategy's grade as the table says (`faults.test.ts`); a separate test asserts single-source days are never green.
- **Reference implementation:** core math only, written in a separate session; compared in CI (synthetic) and weekly on real data (`pnpm verify`), with the near-tie rule.

## 8. Integrity: registration and hash chain
- Canonical form: RFC 8785 (JCS) JSON of the zod-parsed object. The exact hashed text is stored (`canonical_json`, `payload`), so database round-trips never change what is verified. This format never changes; a change would need a new chain version.
- Registering writes `strategy_versions` with `hash = sha256(canonical_json)`, where the JSON is `{kind: registration, owner, name, registeredAt, strategy}`. Registration and the forward record open only once the admin sets `forward_records_from` (after the A1 gate; a real calendar date; `setSetting` refuses changing it once any version is registered, since `recordsDay` and the audit read its current value; a database trigger refuses an update or delete of the `forward_records_from` row once `strategy_versions` has a row (migration 0023), as for the append-only tables); the record starts with the first close after registration (the session's actual close from the NYSE calendar: 16:00 New York, 13:00 on a half-day, and 13:00 where the calendar cannot say whether the day closed early, so a close already known at registration is never recorded; `recordsDay`).
- Each `forward_entries` row stores `payload` (canonical JSON including `prevHash`: the previous entry's hash, or the version's hash for the first entry) and `hash = sha256(payload)`. The columns (allocation, holdings, safe state, data status, equity) repeat the payload for queries; verification checks they match, and checks the version's columns (owner, name, registered_at) against its `canonical_json` (not built yet: `verifyChain` compares only date, allocation, safe state, data status and version, not holdings, equity or the version's columns). `costs_resolved` and `model_keys` are outside the hashed text; the no-update trigger fixes them after registration. `strategy_versions`, `forward_entries`, `forward_annotations` and `chain_anchors` are append-only: SQLite triggers refuse updates and deletes.
- At the end of every run whose heads differ from the latest anchor's (re-check runs included), the chain heads are timestamped by an RFC 3161 timestamp authority (not built yet: one anchor per date, `already anchored for <date>`, so a re-check run's entry waits for the next day's anchor) (`openssl ts`, no npm dependency; a second authority as fallback) and recorded in `chain_anchors`. Signed git tags are not used: they prove who, not when.
- `pnpm strategy verify` recomputes every chain and checks the stored text matches the structured columns (timestamp tokens join with the RFC 3161 anchors); status on the admin page and in the MCP later. Verify also checks time (not built yet). For each entry, take the first anchor whose head for that version is that entry or a later one: its token time (genTime, plus the token's stated accuracy when it has one) must be before the entry's execution point (the next session's open for `next_open`, its close for `next_close`). Before that point, an entry with no such anchor is pending. After it, an entry with no such anchor, or whose first such anchor is not in time, is reported `not timestamped before execution` (catch-up days included). This is a report, not a broken chain: verify lists it and the record shows the day as not proven in time. How such days count in forward results follows C65. An anchor whose head for a version matches no stored entry means the chain was rewritten, which is a problem. So is a version with entries past their execution point and no anchor at all (read: https://www.rfc-editor.org/rfc/rfc3161.txt "genTime is the time at which the time-stamp token has been created by the TSA."; read: same "accuracy represents the time deviation around the UTC time contained"). Whether annotations are also covered by the anchors: C96.
- Each day's entry: the decision at the close with the data health of every dependency (signal tickers and anything the strategy may hold). Yellow: the decision with its reasons. Red, a red or ungraded day of a ticker the signals read among the 10 sessions before (10 + `delayDays` for a delayed indicator, requirements 04 "Red in the lookback"; not built yet: 10 today), or a session there with no canonical bar (requirements 04 "Red in the lookback"; `lookback_red@date`, `lookback_ungraded@date`, `lookback_missing@date`, docs/data-pipeline.md), or stand-in prices that could flip a signal within their bands (decision-margin test: every corner of the bands of every unresolved stand-in price inside the signals' lookback or behind a state a tolerance band still carries, earlier ones included, together; more than 4 stand-in prices (one per ticker and date, so at most 16 evaluations) is red; an indicator that is not monotone in a price (a volatility) is also evaluated at its lowest and highest value over all the bands together, not band by band (requirements 04 rule 2, not built yet); when no evaluation flips a signal, an earlier one alone is yellow (`stand_in_lookback@date`), otherwise red (`decision_margin`)): the declared safe state, recorded as such. A day red at its first grading is first re-checked hourly until the deadline (requirements 04 "Red re-check before execution", `red_rechecks`): the entry records the final instruction and the time it was decided, and the first red grading stays in `red_rechecks`. Missed days are caught up in order, within the run's window (the target and the 10 sessions before; older days: requirements 12 "Risks of self-hosting", not built yet). A stand-in later corrected by the primary adds a `stand_in_corrected` annotation (recorded vs corrected allocation, the stand-in's date) to each entry that used it (its day and later days appended while it was unresolved), never an edit; it waits while a dependency still has an unresolved stand-in dated on or before the entry (and on or after the version's first entry); recompute skips a waiting day, and one still waiting after the weekly full refetch makes that run incomplete, naming the stand-in. Its own step, run before every recompute (daily, weekly, `pnpm strategy recompute`) and caught up from `stand_ins`, so a version skipped in the resolving run is annotated later. Right after that step, the annotations not yet delivered are told (`stand_in_corrected` alert, requirements 04 stand-in rule 4): to the version's owner's channels in their language, a library version's to the admins' channels; per channel and version one message (the newest correction that changes the signal in full, each other one that changes it on its own line, the unchanged ones counted), with the day, ticker, deviation (|primary close / stand-in close - 1| as a percent, 2 decimals, halves rounded away from zero), recorded and corrected allocation, that the record is annotated, not changed, and that it is not a new signal, and the data health of the version's latest recorded day. Driven by the annotations and `alerts_sent`, so an undelivered one is caught up (the run is incomplete until then); not sent by `pnpm strategy recompute` or a drill. An annotation that does not read back is told to the admins once; the run is incomplete until that is delivered. A stand-in an admin closed (`pnpm sources stand-in close`, rule 5; outside the daily refetch window, its canonical bar that stand-in) is settled like a resolved one while its canonical bar is still that stand-in: nothing waits on it and the decision-margin test no longer moves it (a later price on that day reopens it, graded `stand_in_closed_changed`); the entries that used it while open get a `stand_in_closed` annotation (reason, close time, recorded allocation) and the owner one alert per version and close (`stand_in_closed`; a closed price that changes tells the admins, `stand_in_reopened`, and can be closed again, `stand_in_closes`), by the same catch-up step before the corrections.
- Every daily run evaluates each recorded day again with the current engine on today's canonical bars (`pnpm strategy recompute` by hand). A different allocation or signal adds a `recomputed` annotation (on a safe-state day only the recorded signals are compared, because the entry records the safe state and not the normal allocation; a safe-state day that recorded no signals is skipped) naming the commit, once per distinct result, and an admin alert; the entry is never edited. A day a stand-in correction explains (the engine now decides its corrected allocation) is skipped. A difference can come from the engine or from data corrected since; the cause is found before new signals are trusted.

## 9. Numerics and time
- Trading dates are `YYYY-MM-DD` strings (America/New_York), never `Date` objects in core logic, shown as they are (never converted); times display in the install's time zone (requirements 12, admin settings).
- 252-day annualization; float64 analytics (1e-9 relative tolerance); decimal.js money and tax.
- Near-tie rule: within 1e-9 relative, or within 1e-9 absolute against a bound of 0 (requirements 06), keep the previous state (C27).
- Synthetic leverage and USD cash use `asOf` of the series a series plug-in declares as the USD cash rate (`provides.cashRates.USD`; FRED: `DTB3`) converted to a daily rate per session it covers, read at the session's open (docs/indicators.md "Cash", `cashReadAt`; unknown stays unknown, never 0%); base-currency cash uses the deposit rate series (`deposit_rates`, read through `depositRateAsOf`; unknown before its first entry). Base-currency valuation (the backtest's base-currency series, `CASH_BASE`'s USD value) uses the primary FX source's valuation rate `USD<base>` through `asOf` before each session opens (`jobs/base-currency.ts`; the forward record and registration refuse a value more than 5 business days behind on the FX series' own calendar (requirements 04 C49; not built yet: counted in NYSE sessions today) or graded red by `fx_match` from a current secondary, warn on 2 to 5 behind or a single source, and the forward record reads the deposit rate point in time; a refused FX leaves only the points that need it without a value); the FX spread is charged only on conversions between USD holdings and `CASH_BASE` (docs/indicators.md "Base currency", "Base-currency cash", "FX spread").

## 10. Compute placement
Library evaluation, robustness sweeps and Monte Carlo run in server jobs (results stored) or in the browser via Web Workers. Server actions only serve light requests.

## 11. Error handling and observability
Job runs and structured logs in `~/.local/state/saku/`; admin alert with the reason on failure; no heartbeat ping or keep-alive, so healthchecks.io alerts independently; retries, stand-in rule, then `pending`. Admin pages: server status (version, uptime, memory, disk, units, last runs, log tails), activity log, data health, quotas, chain status.

## 12. Security
No sign-up; password + TOTP + backup codes; 2 devices per account; lockout; authorization in every server action and route; `owner_id` scoping with wrong-user tests; secrets only in the server's `.env`; TOTP secrets and alert targets encrypted with `AUTH_SECRET`; the app listens on localhost only and is reached through Funnel; MCP reads a read-only copy; dependency and license checks; Next.js kept patched.

## 13. CI/CD
- Push: GitHub Actions runs `pnpm check:all` (typecheck, lint, `format:check`, tests (synthetic: fault injection, core vs reference, chain tests, coverage gates) and `pnpm docs:check`), then `pnpm build`.
- Deploy (`ops/update-server.sh`, run by the saku-update timer every 5 minutes): it takes only a commit whose GitHub CI passed and never runs while a job runs (it holds the jobs lock). It pulls both repos, installs the Node version and packages, migrates, then checks that the plug-ins load and that typecheck and tests pass. A failed step goes back to the previous version, and migrations already run stay. So every migration must leave the previous release working: a new column is nullable or has a default, and a new or replaced trigger or CHECK refuses nothing the previous release writes (0015's `red_rechecks_told` did not meet this). A migration that has run on the server, even in an update that then went back, is never edited, renumbered or regenerated. Drizzle's migrator applies only migrations newer than the last one recorded (it compares their `folderMillis`), so an edited one never runs and a renumbered or regenerated one can run again over its own changes (not checked in CI yet). A failed version is not tried again until a newer push. The web app's build and restart join these steps when the app exists. The owner pushes; Claude commits only.

## 14. Architecture decision records
| ADR | Decision | Reason |
|---|---|---|
| 001 | Monorepo, pnpm workspaces | Shared types across jobs, web, MCP |
| 002 | Next.js | One app for UI and server actions, React underneath |
| 003 | ~~Supabase (Tokyo)~~ superseded by 011 | |
| 004 | ~~GitHub Actions for jobs~~ superseded by 011 | |
| 005 | Indicators computed locally | Determinism, exact definitions |
| 006 | Reference implementation for core math only | Independent check where it adds value; tax verified by owner cases |
| 007 | float64 analytics, decimal money | Speed and exactness |
| 008 | ~~Single owner, Supabase RLS~~ superseded by 012 | |
| 009 | Next-day execution default | Realistic for a user who cannot trade at the close |
| 010 | Hash-chained forward records with external timestamps (RFC 3161) | Provable, tamper-evident track records |
| 011 | Self-hosted on the admin's machine: SQLite (libSQL + Drizzle), systemd timers, Tailscale Funnel | No free-tier limits, home connection for sources, the owner's proven Tora setup |
| 012 | A few accounts per install, own auth, `owner_id` scoping in the query layer | Family use; SQLite has no row-level security |
| 013 | Plug-ins for everything particular to a country, provider or person; public and private (submodule) | Template-worthy public repo; bring your own data |

New ADRs go to `docs/adr/`.

## 15. Open items for Stage A
- Data finalization times per bar source; secondary availability over the 20-session run.
- Alpaca: corporate actions coverage back to 2016 (SIP daily bars on the free plan and the sign-up from Japan are confirmed, `docs/data-spike.md`).
- Massive (formerly Polygon): free end-of-day, 2 years, 5 calls/min, individual use (not confirmed: the current pricing pages show only paid plans; the plug-in keeps `perMinute: 5`); from what date its 2-year limit counts.
- Each provider's terms on giving data to AI models (`noAi`); Tiingo's terms decide (no official Tiingo MCP server found; community servers exist; read: https://truthifi.com/providermcps/tiingo-mcp "As of this update (2026), Tiingo has not published its own MCP server.", a third-party page).
- USD/JPY cross derivation details (ECB rate timing is settled in docs/data-pipeline.md "Series and FX": known from 17:00 Frankfurt, not built yet).
- Issuer data availability per Tier 0 ETF.
- RFC 3161 authorities: chosen 2026-10-31 (FreeTSA first, DigiCert as fallback); both roots must be in the one file `SAKU_TSA_CAFILE` names (the system bundle plus FreeTSA's CA); DigiCert's root to confirm in it (`docs/data-spike.md`).
