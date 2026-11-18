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
| `plugins-public/`, `private/` | Source plug-ins (public, private), tax regimes, templates | A1, C1 |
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
| Local | Developer's PC (WSL), SQLite file, `pnpm db:seed` demo data | Development and tests on synthetic data |
| CI | GitHub Actions on the public repo | Lint, typecheck, tests, build, coverage gates; synthetic data only, no secrets; jobs refuse to run here |
| Production | The admin's machine | App, database, jobs, backups, `pnpm verify` on real data |

**Secrets** (the server's `.env` only): `AUTH_SECRET` (signs sessions, encrypts TOTP secrets and alert channel targets; kept in a password manager, a restored database needs the same one), provider keys (`TIINGO_API_KEY`, `FRED_API_KEY`, `ALPACA_*`, `MASSIVE_API_KEY`), `HEALTHCHECK_URL`, `TELEGRAM_BOT_TOKEN` (one bot per install). Alert targets (webhook addresses, chat ids) are stored encrypted in `notification_channels`, admins' operational channels flagged there.

## 3. Schedules (systemd timers, server time zone)
The US close is 05:00 or 06:00 JST (summer/winter). A1 measures when each bar source's data is final.

| Unit | Timer | Does |
|---|---|---|
| `saku-daily` | hourly (`OnCalendar=*-*-* *:20:00`, `Persistent=true`) | Once per trading day, at the first check after data is final: ingest, verify, evaluate, forward entries, alerts, timestamp, backup, admin alerts. A run that did not finish runs again at the next check. Exits at once when the day is done. |
| `saku-weekly` | Sunday 10:37 | Full refetch, revision diff, full recomputation, `pnpm verify` (core vs reference, parity, incremental vs full on real data) |
| `saku-monthly` | 1st, 11:47 (2nd and 3rd: retry only) | Audit report of the previous month (`pnpm monthly`), stored in the activity log, short form to admins after the A1 gate |
| `saku-update` | every 5 min | Pull both repos, install, migrate, build, restart, check; roll back and alert on failure; never while a job runs |
| `saku-app` | service | Web app on `127.0.0.1:3001` |
| Key-day (F1) | around 21:00 | Post-v1 |

Each job has its own stamp and lock in `~/.local/state/saku/`. Heavy jobs run with `Nice=10` and a `CPUQuota`. Saku's daily run (morning) and Tora's collect (after midnight) do not overlap.

## 4. Daily pipeline

```mermaid
flowchart TD
  S[Start: hourly check] --> D{Today's run done?}
  D -- yes --> X[Exit]
  D -- no --> C[Find unprocessed trading dates]
  C --> F[Plug-ins fetch: bars from every bar source, FX, series, issuers]
  F --> R[Store raw data, write revision log]
  R --> U[Un-split Yahoo closes]
  U --> V[Layers A-D per ticker and date]
  V --> SI{Primary missing?}
  SI -- yes --> ST[Stand-in rule: secondaries agree, decision-margin test]
  SI -- no --> A
  ST --> A[Compute adjusted series and returns]
  A --> V2[Return-based cross-checks, layer C]
  V2 --> HS[Severity rules: health per ticker and overall]
  HS --> E{Status of strategy inputs}
  E -- green/yellow --> EV[Evaluate signals, next-day execution]
  E -- red --> SS[Apply declared safe state]
  EV --> FW[Append forward entry to hash chain]
  SS --> FW
  FW --> TSA[Timestamp chain heads]
  TSA --> N[Alerts, idempotent, per user language]
  N --> B[Backup]
  B --> HB{Full success?}
  HB -- yes --> P[Ping heartbeat, stamp the day]
  HB -- no --> L[Log, admin alert, no ping, retry next check]
  P --> KA[Later checks: one keep-alive ping per New York date with no session ping due, while the latest daily run succeeded]
```

**State per trading date and ticker:** `pending` -> `fetched` -> `verified` (green/yellow/red) -> `evaluated` -> `notified`.

**Idempotency:** alerts keyed by (strategy version, trading date, alert type); forward entries keyed by (version, date). A stand-in correction alert (`stand_in_corrected`) is keyed by version, ticker and stand-in date too (subject `stand_in:<version>:<ticker>`, `@<stand-in date>` added for a later entry than the stand-in day), as its annotation is once per version, entry date, ticker and stand-in date; one about an annotation that does not read back by the annotation's id (`stand_in_unreadable:<id>`).

## 5. Data model

SQLite through Drizzle. Prices and returns as `real` (float64); money, tax and quota amounts as decimal `text` with a currency column; trading dates as `text` (`YYYY-MM-DD`, America/New_York); timestamps as ISO 8601 `text`. Enum columns with CHECK constraints. Migrations add first and drop in a later migration.

Stage A tables (A1 creates the market data, auth, settings and operations tables; `issuer_records` comes with A3 and the strategy, forward record, journal and channel tables with A2):

| Table | Key columns | Notes |
|---|---|---|
| `users` | id, username, password_hash, totp_secret (encrypted), is_admin, disabled, language | |
| `user_devices` | id, user_id, label, created_at, last_seen_at, revoked_at | Max 2 active |
| `backup_codes`, `login_attempts` | | Auth |
| `app_settings` | key, value | Install-wide admin settings (base currency, time zone, languages, regime, broker costs, benchmark set, ...; list in `docs/setup.md`, "Settings") |
| `deposit_rates` | rate_pct, from_date, currency, actor, created_at | The base currency's deposit rate as a dated series, append-only (triggers; a new entry starts after the latest or before the earliest, never on or between), read through `depositRateAsOf` (C2, migrations 0018, 0020) |
| `deposit_rate_revisions` | entry_id, old_rate_pct, new_rate_pct, reason, actor, created_at | Corrections of a deposit rate entry (the revision log), append-only; each replaces the rate in force (trigger-checked chain); `depositRateAsOf` reads those known by its `knownBy` (migration 0020) |
| `user_settings` | owner_id, example_amount, defaults (json) | Per user |
| `plugin_info` | key, kind, description (json), saved_at | Written by each job run; the description also keeps `formerProviders` (`{ id, since }`: provider ids it was saved under before and when each stopped, for 32 days) |
| `source_roles` | data_kind, plugin_key, role, position | Admin's choice |
| `symbols` | id, ticker, tier, asset_class, leverage_factor, underlying_symbol_id, index_series, issuer, domicile, inception_date, active | Leverage, underlying and index series drive layer C; leverage (stated for every symbol at import) and domicile (ISO 3166-1 alpha-2, null when not stated) feed tax regimes' eligibility and withholding |
| `bars_raw` | symbol_id, date, source, open, high, low, close, close_is_split_adjusted, volume, div_cash, split_factor, provider_adj_close, fetched_at; PK (symbol_id, date, source) | Never deleted |
| `bars` | symbol_id, date, open, high, low, close (unadjusted), volume, div_cash, split_factor, adj_close (ours: forward-accumulated total-return index), source, stand_in, stand_in_band, stand_in_basis (0012: the band and basis of the build that wrote a stand-in bar), status; PK (symbol_id, date) | Canonical |
| `bar_revisions` | id, symbol_id, date, source, field, old_value, new_value, detected_at, run_id | Raw fields only |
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
| `data_health` | id, run_id, date, symbol_id (null = overall), status, reasons | Daily: all in the window; full passes: non-green symbol rows and every graded date's overall row |
| `health_coverage` | run_id, symbol_id, from_date, to_date; PK (run_id, symbol_id) | Full passes: the dates graded per symbol (a missing non-green row is green only inside) |
| `strategies` | id, owner_id, name, yaml, status (draft), updated_at | Drafts: no forward record |
| `strategy_versions` | id, owner_id (null = library), strategy_id, name, canonical_json, registered_at, hash | Immutable |
| `forward_annotations` | id, version_id, date, kind, detail, run_id, created_at | Append-only; corrections and recomputations |
| `forward_entries` | version_id, date, payload (canonical JSON text as hashed), signal_state, holdings, safe_state_applied, equity, data_status, prev_hash, hash; PK (version_id, date) | Append-only |
| `chain_anchors` | id, chain_head_hash, anchored_at, method (rfc3161), authority, proof | |
| `journal_entries` | owner_id, version_id, signal_date, action (done/skipped/delayed), action_date, note | CLI in A2, UI in D1 |
| `notification_channels` | id, owner_id, type (the `Notifier` plug-in key), target_enc, admin, enabled | Per user; admin channels flagged; disabled, never deleted |
| `user_tax_accounts` | id, owner_id, account_type (a key of the install regime's account types, never `taxable`), opened_on, created_at, closed_on; unique (owner_id, account_type) while closed_on is null (0017) | Per user (requirements 07). `taxable` is implied for every user, never stored. Never deleted; only closed_on is set, once (triggers); no INSERT OR REPLACE over a row (0019); a reopened account is a new row, opened after the type's latest close. A row locks `tax_regime` (`USER_TAX_TABLES`) |
| `alerts_sent` | owner_id, channel_id, subject (version id or job type), date, type, allocation, sent_at; unique (channel, subject, date, type) | Idempotency; `allocation` is what the channel was last told |
| `job_runs` | id, job_type (daily, weekly, monthly, bootstrap, checks), started_at, finished_at, status, dates_processed, error, heartbeat_sent | |
| `provider_usage` | provider, window_type, window_start, request_count, unique_symbols | Quota guard |
| `activity_log` | id, at, actor, action, detail | Admin tasks, updates, resets |

Protected rows cannot be replaced: `INSERT OR REPLACE` deletes a conflicting row without firing its DELETE trigger, so BEFORE INSERT guards (0019) refuse any insert whose key exists in `user_tax_accounts` (also an open row of the same owner and type), `stand_in_closes`, `closed_event_resolutions`, `red_rechecks` (also the version and date), `strategy_versions`, `forward_entries`, `forward_annotations` and `chain_anchors`. `stand_ins` is not guarded this way: the verify run upserts open stand-ins by key (an upsert fires BEFORE INSERT triggers too); its closed rows stay protected against updates and deletes.

Every user-owned table has `owner_id`; every query on it is scoped in `packages/db` query functions that take the signed-in user, and tests call each server action as another user. Market data tables are global; only jobs write them. Later stages add (all with `owner_id`) trades, cash balances, tax lots, quota ledger, loss carryforward, paper portfolios, alerts, robustness reports, finder results.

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
interface Check { id: string; layer: 'A'|'B'|'C'|'D'|'E'; run(ctx: CheckContext): CheckResult[]; } // pure
type HealthStatus = 'green' | 'yellow' | 'red';
interface Notifier { info: NotifierInfo; validTarget(target: string): boolean; send(target: string, text: string, ctx: PluginContext): Promise<void>; } // A2; text already in the user's language
type Execution = 'next_open' | 'next_close' | 'same_close';
```

A plug-in package's `src/index.ts`: `export const bars: BarSource[] = [...]; export const series: SeriesSource[] = []; ...` (only the kinds it has).

## 7. Verification architecture
- **Registry of pure checks** over a context (all sources, issuer records, FX, series, calendars, metadata). The **severity aggregator** maps results to health per the rules in 04, including the stand-in rule.
- **Yahoo handling:** closes are un-split using recorded split events before comparison; adjusted series compared on daily returns, not levels.
- **Layer C tolerance:** 0.5pp plus 10% of the absolute expected move, adjusting for ex-dividend days (leveraged ETFs track the index, not SPY).
- **Point-in-time:** `asOf(series, date)` is the only way core reads rates, FX and index values, live and in backtests.
- **Fault injection harness:** applies one material mutation at a time to clean synthetic data and asserts detection and no normal signal; a separate test asserts single-source days are never green.
- **Reference implementation:** core math only, written in a separate session; compared in CI (synthetic) and weekly on real data (`pnpm verify`), with the near-tie rule.

## 8. Integrity: registration and hash chain
- Canonical form: RFC 8785 (JCS) JSON of the zod-parsed object. The exact hashed text is stored (`canonical_json`, `payload`), so database round-trips never change what is verified. This format never changes; a change would need a new chain version.
- Registering writes `strategy_versions` with `hash = sha256(canonical_json)`, where the JSON is `{kind: registration, owner, name, registeredAt, strategy}`. Registration and the forward record open only once the admin sets `forward_records_from` (after the A1 gate); the record starts with the first close after registration (the session's actual close from the NYSE calendar: 16:00 New York, 13:00 on a half-day, and 13:00 where the calendar cannot say whether the day closed early, so a close already known at registration is never recorded; `recordsDay`).
- Each `forward_entries` row stores `payload` (canonical JSON including `prevHash`: the previous entry's hash, or the version's hash for the first entry) and `hash = sha256(payload)`. The columns (allocation, holdings, safe state, data status, equity) repeat the payload for queries; verification checks they match. `strategy_versions`, `forward_entries`, `forward_annotations` and `chain_anchors` are append-only: SQLite triggers refuse updates and deletes.
- Daily, the chain heads are timestamped by an RFC 3161 timestamp authority (`openssl ts`, no npm dependency; a second authority as fallback) and recorded in `chain_anchors`. Signed git tags are not used: they prove who, not when.
- `pnpm strategy verify` recomputes every chain and checks the stored text matches the structured columns (timestamp tokens join with the RFC 3161 anchors); status on the admin page and in the MCP later.
- Each day's entry: the decision at the close with the data health of every dependency (signal tickers and anything the strategy may hold). Yellow: the decision with its reasons. Red, a red or ungraded day of a ticker the signals read among the 10 sessions before (requirements 04 "Red in the lookback", `lookback_red@date`), or stand-in prices that could flip a signal within their bands (decision-margin test: every corner of the bands of every unresolved stand-in price inside the signals' lookback or behind a state a tolerance band still carries, earlier ones included, together; more than 4 is red; an earlier one alone is yellow, `stand_in_lookback@date`): the declared safe state, recorded as such. Missed days are caught up in order. A stand-in later corrected by the primary adds a `stand_in_corrected` annotation (recorded vs corrected allocation, the stand-in's date) to each entry that used it (its day and later days appended while it was unresolved), never an edit; it waits while a dependency still has an unresolved stand-in dated on or before the entry (and on or after the version's first entry); recompute skips a waiting day, and one still waiting after the weekly full refetch makes that run incomplete, naming the stand-in. Its own step, run before every recompute (daily, weekly, `pnpm strategy recompute`) and caught up from `stand_ins`, so a version skipped in the resolving run is annotated later. Right after that step, the annotations not yet delivered are told (`stand_in_corrected` alert, requirements 04 stand-in rule 4): to the version's owner's channels in their language, a library version's to the admins' channels; per channel and version one message (the newest correction that changes the signal in full, each other one that changes it on its own line, the unchanged ones counted), with the day, ticker, deviation (2 decimals), recorded and corrected allocation, that the record is annotated, not changed, and that it is not a new signal, and the data health of the version's latest recorded day. Driven by the annotations and `alerts_sent`, so an undelivered one is caught up (the run is incomplete until then); not sent by `pnpm strategy recompute` or a drill. An annotation that does not read back is told to the admins once; the run is incomplete until that is delivered. A stand-in an admin closed (`pnpm sources stand-in close`, rule 5; outside the daily refetch window, its canonical bar that stand-in) is settled like a resolved one while its canonical bar is still that stand-in: nothing waits on it and the decision-margin test no longer moves it (a later price on that day reopens it, graded `stand_in_closed_changed`); the entries that used it while open get a `stand_in_closed` annotation (reason, close time, recorded allocation) and the owner one alert per version and close (`stand_in_closed`; a closed price that changes tells the admins, `stand_in_reopened`, and can be closed again, `stand_in_closes`), by the same catch-up step before the corrections.
- Every daily run evaluates each recorded day again with the current engine on today's canonical bars (`pnpm strategy recompute` by hand). A different allocation or signal adds a `recomputed` annotation naming the commit, once per distinct result, and an admin alert; the entry is never edited. A day a stand-in correction explains (the engine now decides its corrected allocation) is skipped. A difference can come from the engine or from data corrected since; the cause is found before new signals are trusted.

## 9. Numerics and time
- Trading dates are `YYYY-MM-DD` strings (America/New_York), never `Date` objects in core logic. Display in the install's time zone.
- 252-day annualization; float64 analytics (1e-9 relative tolerance); decimal.js money and tax.
- Near-tie rule: within 1e-9 relative, keep the previous state.
- Synthetic leverage and USD cash use `asOf` of the series a series plug-in declares as the USD cash rate (`provides.cashRates.USD`; FRED: `DTB3`) converted to a daily rate (unknown stays unknown, never 0%); base-currency cash uses the deposit rate series (`deposit_rates`, read through `depositRateAsOf`; unknown before its first entry). Base-currency valuation (the backtest's base-currency series, `CASH_BASE`'s USD value) uses the primary FX source's valuation rate `USD<base>` through `asOf` before each session opens (`jobs/base-currency.ts`; the forward record and registration refuse a value more than 5 sessions behind or graded red by `fx_match` from a current secondary, warn on 2 to 5 behind or a single source, and the forward record reads the deposit rate point in time; a refused FX leaves only the points that need it without a value); the FX spread is charged only on conversions between USD holdings and `CASH_BASE` (docs/indicators.md "Base currency", "Base-currency cash", "FX spread").

## 10. Compute placement
Library evaluation, robustness sweeps and Monte Carlo run in server jobs (results stored) or in the browser via Web Workers. Server actions only serve light requests.

## 11. Error handling and observability
Job runs and structured logs in `~/.local/state/saku/`; admin alert with the reason on failure; no heartbeat ping or keep-alive, so healthchecks.io alerts independently; retries, stand-in rule, then `pending`. Admin pages: server status (version, uptime, memory, disk, units, last runs, log tails), activity log, data health, quotas, chain status.

## 12. Security
No sign-up; password + TOTP + backup codes; 2 devices per account; lockout; authorization in every server action and route; `owner_id` scoping with wrong-user tests; secrets only in the server's `.env`; TOTP secrets and alert targets encrypted with `AUTH_SECRET`; the app listens on localhost only and is reached through Funnel; MCP reads a read-only copy; dependency and license checks; Next.js kept patched.

## 13. CI/CD
- Push: GitHub Actions runs lint, typecheck, tests (synthetic), fault injection, core vs reference (synthetic), chain tests, coverage gates, `pnpm docs:check`, build.
- Deploy: the server's update timer pulls, migrates and restarts (rolls back on failure). The owner pushes; Claude commits only.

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
- Massive (formerly Polygon): free end-of-day, 2 years, 5 calls/min, individual use; from what date its 2-year limit counts.
- Each provider's terms on giving data to AI models (`noAi`); Tiingo runs its own MCP server for AI agents, but its terms decide.
- ECB rate timing and USD/JPY cross derivation details.
- Issuer data availability per Tier 0 ETF.
- RFC 3161 authorities: chosen 2026-10-31 (FreeTSA first, DigiCert as fallback); both roots must be in the one file `SAKU_TSA_CAFILE` names (the system bundle plus FreeTSA's CA); DigiCert's root to confirm in it (`docs/data-spike.md`).
