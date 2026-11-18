# 12. Architecture, stack, accounts, hosting, non-functional

Built the same way as the owner's other app (Tora): a generic public repo, private specifics in a submodule, everything particular to a place or person as a plug-in or an admin setting.

## Tech stack
| Area | Choice | Notes |
|---|---|---|
| Runtime | Node.js 24 LTS (Maintenance LTS since 2026-10-20, end of life 2028-04-30), pinned in `.nvmrc` (the update script installs that version through nvm) | pnpm via corepack (`packageManager`). Node 25 and later no longer bundle Corepack, so a move to Node 26 (LTS since 2026-11-10) first installs it separately (`npm i -g corepack`) in `docs/setup.md` and `ops/update-server.sh`. Not done yet: today the update's Node step runs `corepack enable`, which would fail on Node 26, and the update would go back (read: https://raw.githubusercontent.com/nodejs/Release/main/schedule.json "\"maintenance\": \"2026-10-20\""; read: https://nodejs.org/en/about/previous-releases "v 26 Lithium May 05, 2026 Nov 10, 2026 LTS"; read: https://nodejs.org/download/release/v25.8.0/docs/api/corepack.html "Corepack will no longer be distributed starting with Node.js v25.") |
| Language | TypeScript `strict` | |
| Monorepo | pnpm workspaces | |
| Web | Next.js (App Router) with React | UI and server actions; light work only |
| UI | Tailwind CSS + shadcn/ui | |
| Charts | TradingView Lightweight Charts; ECharts or Recharts for heatmaps and distributions (chosen in D1) | Lightweight Charts is Apache 2.0 with an attribution duty: the app names TradingView as the product creator: the NOTICE file's attribution notice and a link to https://www.tradingview.com/ on the page that shows the charts (D1; read: https://raw.githubusercontent.com/tradingview/lightweight-charts/master/README.md "You shall add the \"attribution notice\" from the NOTICE file and a link to <https://www.tradingview.com/> to the page of your website or mobile application that is available to your users."; read: https://raw.githubusercontent.com/tradingview/lightweight-charts/master/README.md "This license requires specifying TradingView as the product creator.") |
| i18n | next-intl, message files per language (08) | |
| Validation / YAML | zod, `yaml` | |
| Database | SQLite file through libSQL (`@libsql/client`) and Drizzle ORM | Add-only migrations (add first, drop in a later migration). Each leaves the version before working on the migrated database, since an update that goes back keeps them (a new column nullable or with a default; no new trigger or CHECK refuses what that version writes; system-design section 13). A migration that has run on the server is never edited, renumbered or regenerated; migrations run from the server's CLI and the update script, never from a web request |
| Auth | Own `packages/auth` (password hashing with scrypt from Node's `crypto` at OWASP's minimum cost N=2^17, r=8, p=1, parameters stored with each hash; TOTP, backup codes, secret encryption) | See below. scrypt rather than OWASP's first choice, Argon2id: Node's `crypto.argon2` (added in v24.7.0) was marked release candidate in v24.7.0, and the pinned v24.22.1 gives it no marker of its own; the choice is revisited before the D1 sign-in. New hashes use N=2^17. Hashes made before 2026-11-18 used N=2^15: `pnpm user upgrade-hashes` brings every stored hash below the current cost to it without the password, by hashing the stored hash again at the current cost (a `scrypt-wrap` hash that verifies only the same password; idempotent; a malformed hash is left as it is and the command exits 1). Not built yet: at the D1 sign-in, a correct password whose hash is wrapped or below the current cost replaces it with a plain hash at the current cost, and the check for an unknown username costs as much as a plain current hash; until then a wrapped hash verifies about 1.25 times slower than a plain one, so its timing can tell that the username exists. Not built yet: a password change command (backups made before the upgrade keep the N=2^15 hashes of the passwords then in use) and a reset for an account with a malformed hash (read: https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html "Use Argon2id with a minimum configuration of 19 MiB of memory, an iteration count of 2, and 1 degree of parallelism."; read: same "If Argon2id is not available, use scrypt with a minimum CPU/memory cost parameter of (2^17)" and "a minimum block size of 8 (1024 bytes), and a parallelization parameter of 1.") |
| Jobs | Node CLI (tsx) run by systemd timers on the server | Refuse to run on Vercel or CI |
| Numerics | float64 analytics; decimal.js for money, tax, quotas | Money stored as decimal strings with currency |
| Dates | Node's built-in `Intl` (time zones) and own helpers | No date library |
| Logging | Own JSON-lines logger (`packages/plugin-sdk/src/jobs/log.ts`) | One file per job in `~/.local/state/saku/logs/` |
| Market data | Plug-ins (15) through the SDK's HTTP client | |
| Integrity | SHA-256 hash chain over RFC 8785 canonical JSON; RFC 3161 timestamps (`openssl ts`) | |
| MCP | `@modelcontextprotocol/sdk` | |
| Testing | Vitest, fast-check, Playwright | |
| Lint/format | ESLint, Prettier | |
| Hosting | The admin's always-on machine; Tailscale Funnel; healthchecks.io; Discord/Telegram | ¥0 |

Dependencies must be compatible with PolyForm Noncommercial (MIT, Apache 2.0, BSD, ISC); no GPL/AGPL/LGPL.

## Accounts and access
- A few accounts per install, one or more admins (a second account waits until the data sources' personal-use terms are revisited, decisions log 2026-10-27). **No sign-up page.** The first account (an admin) is made from the CLI: `pnpm user create <username>`. Afterwards admins manage accounts in Settings > Admin > Accounts (create, reset password or authenticator, revoke devices, disable), each task confirmed with the admin's own authenticator code; a new account or reset gives a one-time setup link (24 hours).
- Sign-in: username + password + authenticator code (TOTP), or one of 8 one-time backup codes. **At most 2 devices per account**; a third is refused until one is revoked. Sign-in checks the account's device slots first. Every refusal at the password step (unknown user, wrong password, disabled account, both slots taken, authenticator not set up yet) shows one message: "Wrong username or password, or this account is already signed in on 2 devices or not set up yet. Sign out on one of its devices, or ask the admin." Every path does the same work (the password hash, a dummy one when the user is unknown, and the device count), so response times give nothing away, and every refusal counts toward lockout. A third device never reaches the authenticator step. A "2 devices" refusal at the authenticator step is allowed only when another device signed in meanwhile (the person has already proven password and code). Lockout: 5 failures per IP per 15 min, 10 per username per hour, 50 overall per hour.
- Authorization is checked in every server action and route handler (never only in middleware, which Next.js 16 calls `proxy`; read: https://nextjs.org/docs/app/api-reference/file-conventions/proxy "The `middleware` file convention is deprecated and has been renamed to `proxy`."), and every query on a user table is scoped to the signed-in user (`owner_id`; `user_id` on `user_devices` and `backup_codes`; forward entries, annotations and re-checks through their version's `owner_id`; rows with their own `owner_id`, such as journal entries and alerts sent, by it, even when they point to a library version; library versions have `owner_id` null and are shared with their child rows: every user reads them, no user changes them; data model in `docs/system-design.md`). Tests call each server action as the wrong user.
- **Demo account:** a normal account (same sign-in and device rules) filled with sample strategies, positions and journal entries by `pnpm demo <username>` (only accounts named `demo*` are touched), on the install's real market data (only after those personal-use terms are revisited). Used to show the app to someone.

## Admin settings (install-wide, no code edits)
Base currency (chosen before anything is stored), time zone (default display; trading dates stay America/New_York), primary and secondary language, asset universe, source roles and order (04), benchmark set (01), broker cost defaults, deposit rate (until stage D, then a public series, decisions log 2026-11-01), tax regime (07), default example amount, alert channels for admins. Each user has their own language, notification channels, tax accounts and defaults.

## Compute placement
Heavy computation (robustness sweeps, Monte Carlo, library evaluation) runs in server jobs (with lower CPU priority, see hosting) or in the browser (Web Workers), never in a web request. Results are stored and displayed.

## Layout
```
apps/web                 Next.js app (UI, server actions, auth pages)
packages/core            Engine: adjusted series, indicators, signals, strategies, execution, backtests, tax engine; src/analytics: metrics, overfitting statistics, Monte Carlo (robustness and finder later)
packages/reference       Independent core math (never imports packages/core)
packages/data            Verification layers, severity rules, fault injection, calendars
packages/plugin-sdk      Plug-in contracts, polite HTTP client, the jobs CLI (`pnpm daily`, `pnpm weekly`, ...)
packages/db              Drizzle schema, migrations, queries, user CLI, seed, backup and restore
packages/auth            Passwords, TOTP, backup codes, secret encryption
packages/content         Message files (en.json base, other languages)
packages/export          AI export
packages/mcp             Read-only MCP server
plugins-public/          Publishable plug-ins (Tiingo, FRED, ECB, Alpaca/Massive; calendars; Discord and Telegram notifiers; Japan tax regime in stage C1) and the templates
private/                 Private plug-ins, ops, notes (git submodule `saku-private`; optional)
library/ (B), templates/, scripts/ (synthetic test data is built in the tests, e.g. packages/plugin-sdk/src/jobs/testkit.ts; no market data in the repo)
docs/ (requirements/, system-design.md, evidence/, agents.md, ai-maintained.md, pages.md, spec-template.md, trust-review.md, ux-review.md, data-pipeline.md, indicators.md, analytics.md, parity.md,
       robustness-score.md, strategy-library.md, plugins.md, setup.md, running.md, backups.md, troubleshooting.md,
       languages.md, backlog.md, stage-reviews.md, target-reviews.md, data-spike.md)
```
`private/` is not a pnpm workspace member (the public lockfile never depends on it); it imports `@saku/*` through the root `node_modules`, and typecheck and tests include it when present. Commit inside it first, then commit the pointer in the main repo.

## Hosting (self-hosted)
- One always-on machine (the owner's: a mini PC with Ubuntu Server, shared with Tora) runs everything as plain systemd services under the owner's user, no Docker:
  - `saku-app`: the web app on `127.0.0.1:3001` only.
  - `saku-daily.timer`: hourly check (`pnpm probe`, then `pnpm daily`). It runs the daily job once per trading day (04); once the day is done, the session ping again when it failed, then a red re-check run while one is open, then the keep-alive. `saku-weekly.timer` and `saku-monthly.timer` run the weekly and monthly jobs. All jobs and the self-update share one lock (`locks/jobs.lock`); a job that finds it held logs "Another job is running" and exits 0. The monthly job retries on the 2nd and 3rd (through the 7th once built); a weekly tick that finds the lock held is retried at the next hourly check (not built yet: today it waits a week).
  - `saku-update.timer` (every 5 min): takes only a main-repo commit that passed GitHub CI (`SAKU_UPDATE_REQUIRE_CI=0` turns the gate off for a fork without CI). It pulls that commit and sets `private/` to the commit it records (not CI-gated), installs the `.nvmrc` Node and the packages, migrates, then checks the new version: until the web app exists, plug-ins load, typecheck and tests; then also build, restart and the app answering. On failure it goes back to the version before (migrations stay: they only add), logs it and alerts admins. It holds the jobs lock, so it never runs during a job and no job starts during it. It also waits while a red re-check is open and its deadline is ahead, so it never holds the lock at a re-check's last check before its deadline, and a re-check stuck past its deadline never holds it back (not built yet).
  - Heavy jobs run with `Nice=10` and a `CPUQuota`, so other apps on the machine stay responsive.
- Folders: `~/.local/share/saku/` (database; backups in `backups/` unless `SAKU_BACKUP_DIR` is set; `SAKU_DATA_DIR` moves it) and `~/.local/state/saku/` (logs, stamps, locks; `SAKU_STATE_DIR`). The analysis copy is kept on the PC that receives the off-machine copies (`docs/backups.md`). A second copy on the same machine sets its own `SAKU_DATA_DIR` and `SAKU_STATE_DIR`, and uses its own provider keys, since each database counts only its own quota use. It also needs its own systemd unit names, port and healthchecks.io checks. It shares the Node link (`~/.local/share/saku/node`, fixed in `ops/update-server.sh` and not moved by `SAKU_DATA_DIR`), so both copies run the Node version the last update installed.
- Address: Tailscale Funnel on its own port (owner: `tailscale funnel --bg --https=8443 3001`). No router port opened.
- Backups: a daily compressed copy of the database (the newest 30 backups, one per date (dates with no backup do not count), plus the first backup of each of the 12 newest months), copied off the machine (the owner: to their PC over ssh). `pnpm restore` loads a copy into a new, empty database only. Each user can download their own data (JSON) and load it into an empty account.
- Outside watch: healthchecks.io gets a ping after each full daily success, and a keep-alive once per calendar day (New York) on a date with no session and on the first session after such dates, under the conditions of requirements 04 row H (weekends and holidays have no session); the weekly and monthly jobs ping their own checks (`HEALTHCHECK_WEEKLY_URL`, `HEALTHCHECK_MONTHLY_URL`); it alerts when pings stop (the machine cannot report its own outage).
- Hosted options (e.g. Vercel + Turso) are not supported in v1; libSQL keeps them possible later.

## Risks of self-hosting
| Risk | Mitigation |
|---|---|
| The machine or network is down at run time | Hourly check catches up the latest final session and the 10 before it. For older days a daily run records nothing: the run is incomplete and names them until `pnpm weekly` or `pnpm bootstrap` has graded them (not built yet). A signal is for the next US session, so there are hours of slack; healthchecks.io alerts when pings stop |
| Disk failure | Daily backups off the machine; chain anchors are in the database, so in every backup. Entries, anchors and sent-alert records made after the last off-machine copy are lost with the disk |
| Clock drift (chain timestamps, the daily target, `known_at`) | NTP on; clock offset shown on the admin page (D1) |
| Public address | Password + TOTP + lockout + 2 devices; authorization in every server action; Next.js kept patched (dependency updates reviewed monthly) |
| A provider changes or blocks | Secondary sources and roles (04); a blocked source stops for the run, never worked around |

## Non-functional
- Security: as above; secrets (provider keys, `AUTH_SECRET`) only in the server's `.env`; alert channel targets encrypted at rest; no keys or market data in the public repo; MCP read-only.
- Observability: job runs table, structured logs, admin pages (server status, runs, freshness, checks, database size and disk, quotas, chain status, activity log).
- Performance: 30-year daily backtest < 2 s; nightly library evaluation < 5 min; one robustness sweep < 2 min, measured on the owner's machine (Intel N150 class).
- Disclaimer: "not financial advice"; data accuracy not guaranteed, health status shown (in the install's languages).

## Documentation and clone-and-run
- `README.md`: what Saku is, quick start (local, with the demo seed), the guide table. Guides in `docs/`, one per topic: setup (machine, first user, first settings), plug-ins (contracts, template, testing), running (jobs, schedule, logs), backups, languages, data pipeline, indicators, troubleshooting.

