# Writing a plug-in

Anything particular to one provider, country or broker is a plug-in, never core code (requirements
`docs/requirements/15-plugins.md`). Plug-ins return data; core validates it before anything is
stored. A plug-in never writes to the database.

## Public and private

| Folder | For |
|---|---|
| `plugins-public/` | Plug-ins for official APIs, with neutral names, and the template |
| `private/` | Your own plug-ins, usually a private git repo mounted as a submodule (unofficial, scraped or personal sources go only here) |

Each folder is a package whose `src/index.ts` exports one array per kind it has. A missing folder
is skipped, so the public repo builds, tests and runs without `private/`. Real recorded provider
responses go only in the private repo; public fixtures are synthetic.

## Kinds and methods

Types are in `packages/plugin-sdk/src/types.ts`. A package exports `bars`, `series`, `fx`,
`taxFx`, `issuers`, `calendars`, `notifiers` and `taxRegimes` (any subset). Each plug-in's
`info.kind` matches its array (`bar`, `series`, `fx`, `tax_fx`, `issuer`, `calendar`); another
kind is refused at load.

| Export | Interface | Methods |
|---|---|---|
| `bars` | `BarSource` | `fetchBars(ticker, from, to, ctx)` returns raw daily bars (`RawBar[]`); optional `fetchMeta(ticker, ctx)` returns `TickerMeta` |
| `series` | `SeriesSource` | `fetchSeries(id, from, to, ctx)` returns dated points (`SeriesPoint[]`, or `SeriesFetch` `{ points, completeSpan }`): cash rates, index levels |
| `fx` | `FxSource` | `supports(pair)`; `fetchRates(pair, from, to, ctx)` returns `FxRate[]` |
| `taxFx` | `TaxFxSource` | `supports(pair)`; `fetchRates(pair, from, to, ctx)` returns `TaxFxRate[]`: broker-style rates for tax, each an `FxRate` with its stored `kind` (`tax_mid`, `tax_buy`, `tax_sell`) and `name`, the rate's name as the install's regime declares it (a key of `TaxRegime.fx.rates`, mapping onto the same kind). See "Tax FX sources" |
| `issuers` | `IssuerSource` | `supports(ticker)`; `fetchRecords(ticker, from, to, ctx)` returns NAV, distributions and splits, each record with the currency (ISO 4217) of its NAV and distribution (required with a NAV and with a nonzero distribution; a response with a record lacking it is refused whole) (checks only, never a value used) |
| `calendars` | `CalendarSource` | a `calendars` array of exchange or series holiday tables |
| `notifiers` | `Notifier` | `validTarget(target)`; `send(target, text, ctx)`. Errors must not contain the target or the key |
| `taxRegimes` | `TaxRegime` | none: declarations only (see "Writing a tax regime") |

Dates are `YYYY-MM-DD` trading dates. Return raw values as the provider gives them (provider
adjusted values only in the fields meant for checks); never compute indicators or derived series.
A missing field stays missing, it never becomes a zero.

Series and FX sources that keep vintages: when the source revises a value to "no value" (a later
vintage of the date is empty), return a withdrawal for that date and vintage,
`{ date, withdrawn: true, publishedAt }` (`SeriesWithdrawal`; for FX `{ pair, date, withdrawn:
true, publishedAt }`), never a zero. From its publication time (or, without one, the fetch) on,
point-in-time reads treat the date as having no value; a later value for the date restores it.
Send one only for a date the source had a value for; a date that never had one is left out.
Every series point and FX rate is either a withdrawal (`withdrawn: true`, no value) or a finite
number, and an FX rate is above 0 (series values may be 0 or negative, as cash rates are; a 0 or
negative valuation FX rate is not refused yet); anything else (a null, missing or NaN value without `withdrawn: true`, or a withdrawal
with a value) refuses the whole response, nothing stored. So do two different vintages (two
values, or a value and a withdrawal) for the same date and publication moment (the same instant
in any spelling, `Z` or an offset); the same vintage twice is stored once.

Series sources without vintages (current values only) cannot send a withdrawal: a value the
source stops publishing is simply absent. Such a source returns `{ points, completeSpan: true }`
(`SeriesFetch`) when the answer holds every value it still publishes from the first point's date
through the requested `to` (read to the last page, checked against the count the provider
announced, the same on every page). On a full fetch (bootstrap, weekly), core then stores a
withdrawal, known from the fetch, for each stored date in that span left out of the answer (a
date after the last point but on or before `to` included); stored dates before the first point
or after `to` are kept. Never declare it for an answer that may be partial or capped. A plain list
is never compared.

### `PluginInfo`

Every source has an `info` that describes it. Each job run (and `pnpm plugins`) saves the data
sources' descriptions to the database. The fields below are for data sources. A notifier's
`NotifierInfo` has only `key`, `kind: 'notifier'`, `name`, `limits`, one `keyEnv`, `termsUrl`
and `maxLength` (the longest message the service accepts), and it is neither saved nor listed by
`pnpm plugins`. The fields:

- `key`: stored with every row it provides; never change it once data exists.
- `kind`, `name`, `provides` (tickers, series, pairs, markets, `cashRates` per currency).
- `suggestedRole`: used only when its data kind has no roles yet (the first run that loads it); you decide afterwards with `pnpm sources` (see
  `docs/running.md`).
- `limits`: the provider's requests per minute, hour and day, and symbols per month, each a
  whole number of at least 1. Not checked at load yet: a 0 is not refused and reads as no limit on
  requests, so never declare one.
- `provider` (optional, default the key): the provider whose limits the requests count against.
  Plug-ins of one provider (its bars and its FX, two plug-ins on one key) declare the same
  `provider` and the same `limits`; loading refuses a set where they differ. Their requests then
  share one count: in a run their clients are paced together, and across runs the usage is
  stored under the provider id. Usage a plug-in stored under its key before it declared the
  provider still counts (loaded with the provider's); new usage goes under the provider id only.
  Same form as a key. Changing or removing it later keeps the old id's usage counting: each run
  (and `pnpm plugins`, `pnpm probe`) saves the plug-in's description with the provider ids it
  was saved under before and when each stopped (`formerProviders: [{ id, since }]`), and the
  quota guard loads the requests and symbols stored under an old id before `since` with the new
  id's (later rows belong to plug-ins still on that id). An old id is dropped 32 days after
  `since` (the 31-day symbol window plus the day a symbol is stored under), whatever it holds.
  A saved description that cannot be read is left as saved: the run reports it (incomplete,
  with the row's kind and key) and that plug-in's provider sends nothing, since its history is
  unknown; other providers go on. To recover, never restore the whole database (that loses
  usage counts and forward records since the backup): restore the last backup made before the
  row went bad to a separate file (`pnpm restore <backup> /path/to/copy.db`, `docs/backups.md`)
  and copy only that row's `description` (by key and kind) into the live database; or delete
  that `plugin_info` row when its provider id has not changed in the last 32 days, and the next
  run saves it afresh. Notifier keys share this namespace: a notifier whose key equals
  a data provider id counts with it, so it must not equal one unless their limits match.
- `keyEnv`: the environment variable(s) holding the key, read from `.env`.
- `termsUrl`: the provider's terms.
- `noAi`: the terms forbid giving its data to AI models (left out of MCP and AI exports).
  `noAiItems` marks single tickers, series or pairs.
- `unofficial`: not an official API.
- `history`: how far back the plan reaches. `calendar`: the days it publishes on, so a gap on a
  closed day is expected.
- `adjCloseRounding` (bar sources sending adjusted closes): their relative rounding, how far two
  fetches' ratios of one real re-adjustment can differ. A change within it is stored without a
  re-adjustment event. Default 1e-9 (for a provider sending unrounded values; double precision itself rounds near
  1e-16), at most 1e-5: a larger value refuses the load, since it could hide a small dividend's
  re-adjustment (0.01 on a 500 share is 2e-5). A source rounding adjusted closes to d decimals
  needs about 10^-d divided by its lowest adjusted close. Where that is above 1e-5 (2 decimals on
  closes under about 1,000), declare 1e-5: its larger rounding changes are then recorded as
  re-adjustment events (verification data only; `pnpm sources readjustments` lists them). Or
  leave its adjusted closes out. State the provider's
  precision it rests on next to the value, and check it with `pnpm sources readjustments`.
- `dividendListingLagDays` (bar sources that list a cash dividend only some time after its
  ex-date, e.g. once processed): the most calendar days after the ex-date it may still report
  none, a whole number from 1 to 366. While the source is a secondary, a dividend of the
  primary that it reports as 0, dated within that many days before the checking run's target date
  (not the clock), is `dividend_pending` in layer B (green when another
  secondary confirmed it, else yellow), not a disagreement; older, it is compared as usual (red
  when missing). Leave it out for a source that lists dividends on their ex-date. State the
  provider's behavior it rests on next to the value (Alpaca: 120, the plug-in's corporate actions
  look-ahead: Alpaca gives no guarantee on when it lists a corporate action (read:
  https://docs.alpaca.markets/reference/corporateactions-1 "Currently Alpaca has no guarantees on
  the creation time of corporate actions."); observed: a cash dividend is listed once processed,
  about its payable date, and SPY's 2026-09-18 ex-date was processed about 2026-10-30). Never
  make such a source the bars primary: its recent dividends would be missing (`pnpm sources set`
  does not refuse it yet).
- `publishes` (issuer sources): what their records hold, `{ nav?: true, distributions?: true,
  splits?: true }`, at least one. Layer D compares only the declared kinds: a NAV-only file
  declares `{ nav: true }` and its missing distributions are never read as mismatches; values of
  an undeclared kind are ignored. Not declared: inferred from the records (NAV when any record
  has one; distributions and splits always compared), so declare it whenever you know. If what
  the files hold differs per fund, leave it out.

### The context

`ctx` has `http` (the SDK client), `now`, `log`, `apiKey` (the first `keyEnv`) and `keys`. In a
job run it also has `finalAfter`: the New York time (`HH:MM`, `SAKU_DAILY_AFTER`, default 20:00)
from which a session's data counts as final, the same as for the daily target. Return only final
data within the asked range; a later run's window covers the date.

## The HTTP client

- Never call `fetch` directly. Use `ctx.http` (`json`, `text`, `bytes`, `post`).
- It keeps to 80% of each declared limit (rounded down, at least 1, so a limit of 1 is used in
  full; requirements 04 and 15 say never above 80%: C97), waiting when it can and stopping with a quota error
  when the wait would be too long.
- It retries server errors and timeouts with backoff (notifiers: no retry, since a resent
  message could arrive twice; it is tried again at the next check).
- It stops that source for the run on 403, 429 or a captcha or challenge page, and never works
  around a block: a 429 or a challenge page stops every source of that provider for the run,
  since a sibling sending on would work around it; a 403 stops only the source it was answered
  to (it can refuse one endpoint or plan). A 4xx error carries a short excerpt of the provider's
  reason.
- Keys and tokens in URLs are masked in errors and logs. Prefer sending a key in a header.
- Sources run one after another, each with its own client. The clients of one provider
  (`provider`) share one count of requests and symbols, so together they stay under 80%. A
  notifier's channels share their service's count, but a refusal stops only the channel it was
  answered to.

### Tax FX sources

A `TaxFxSource` (C1) returns a bank's published daily rates for tax, as published: never compute
one (a mid from buy and sell, say); a rate not published that day is left out. For a pair
`USDXTS` (XTS per USD), from the customer's view of the dollar:

| Kind | The rate at which | Example name |
|---|---|---|
| `tax_buy` | the customer buys the base currency (the bank's selling rate; the highest) | TTS |
| `tax_mid` | the middle rate | TTM |
| `tax_sell` | the customer sells the base currency (the bank's buying rate; the lowest) | TTB |

Core fetches the dollar against the install regime's currency, only while the regime is set and
unchanged, and checks each response whole before storing it (`taxFxProblems`): the pair, a real
date, a tax kind, a `name` the regime declares on that kind, values finite and above 0, one
statement per vintage, a publication time with a time of day and a zone (or none: known from
the fetch), and per date, on the latest vintage of each kind as a point-in-time read returns it,
`tax_buy >= tax_mid >= tax_sell` (again when storing, against the stored rates too, so a
republished TTS below the stored TTM is refused). A refused date also refuses every later
response that holds it. A daily run (the last 10 sessions) stores nothing for the pair until
the date leaves its window. It then stores the later dates, while the refused date stays
without a rate (read as missing; nothing marks it as refused yet). A bootstrap run (the full
history) is refused each time, until the bank's data for that date passes. Each refused run
reports it (C95). A response with any problem stores nothing (see "Tax FX" in `docs/data-pipeline.md`). The
template has one: `plugins-public/template/src/example-tax-fx.ts`.

## Start from the template

`plugins-public/template/` holds a runnable bar source for a made-up provider, a tax regime for a
made-up country and a tax FX source for a made-up bank there, each with fixtures and a test (see
its `README.md`). The template is not loaded by the jobs: only `src/index.ts` of
`plugins-public/` and of `private/` are loaded and tested, so a plug-in goes into one of those two
packages, never a new one.

1. Copy the template's source file into `src/` of `plugins-public/` (an official API, or a tax
   regime from official sources; neutral names in fixtures and tests) or `private/` (anything
   else). Copy its fixtures and test next to that package's own (`test/fixtures/` and `test/` in
   `plugins-public/`; every test file in the two packages runs with `pnpm test`), and for a tax
   regime its `messages/<regime>/` texts.
2. Rename the source, set its `key`, `info` and limits from the provider's terms.
3. Replace the fixtures with the provider's answers saved as files (real recorded answers only in
   `private/`; public fixtures are synthetic), and map them in the source.
4. Add it to the matching array in that package's `src/index.ts` (`bars`, `series`, `fx`,
   `taxFx`, `issuers`, `calendars`, `notifiers`, `taxRegimes`). Export the array if the package
   has none for that kind yet.

## Writing a tax regime

A `TaxRegime` declares a country's account types and tax rules (requirements 07); the tax engine
in core computes with them. It has no methods and makes no requests. Start from
`plugins-public/template/src/example-tax-regime.ts` (Examplia, a made-up country).

| Field | What it declares |
|---|---|
| `info` | `key` (the `tax_regime` setting; 2-40 of `a-z`, `0-9` and `-`, starting with a letter; never changed once users have tax data), `kind: 'tax_regime'`, `version` (raised with every change of a rule, e.g. `2026.1`), `nameKey`, `country` (ISO 3166-1 alpha-2), `currency` (ISO 4217: taxes and limits are computed in it), `sources` (links to the official rules, at least one) |
| `yearStart` | First day of the regime year as `MM-DD` (`01-01`, `04-06`): annual limits and carryforward count in these years |
| `yearDate`, `fxDate` | Which date of a trade places it in a regime year, and which date's tax rate converts it. Only `trade_date` is accepted for now: `settlement_date` is in the type but refused until a settlement lag can be declared (without one the date is unknown, and a rate on a settlement date may be later than what is known at the decision, `asOf`: it would have to show as pending, never fall back to the trade date's rate), so a regime whose year or rate follows the settlement date cannot be declared yet (C93). The rate is read through `asOf` on exactly the trade date (the rule the tax engine, not built yet, follows): with `next_open` the trade date is the session after the decision, so the amount recorded for the trade is pending until the bank publishes that date's rate, never computed at another date's rate (an estimate shown before the trade, for switching costs and quota checks: C93). A trade date the bank publishes no rate for (its holiday) has no rate: the amount stays unknown, since a fallback cannot be declared yet (C93). A dividend's year and rate date (ex-date or pay date) cannot be declared yet either (C93) |
| `accountTypes` | Each: `key` (a `taxable` one is required, the default for timing and leveraged strategies), `treatment` (`taxable` or `tax_advantaged`), `nameKey`, `descriptionKey`, then the rows below |
| `eligibility` | `leveraged` (whether leveraged or inverse products may be held, by `symbols.leverage_factor`; the symbol import requires every symbol to state it), `assetClasses` (`'all'` or a list of the asset classes in requirements 03; a value outside it is not refused at load yet and matches no symbol), `designatedOnly` (only products on a list an authority keeps; where the list comes from is not in the contract yet, so such an account type holds nothing eligible until it is; requirements 07 want an admin list of labeled ETF proxies for this until local fund data exists, not built yet, C35), `purchaseModes` (`lump_sum`, `periodic`) |
| `quota` | `annual` and `lifetime` limits (at least one; leave `quota` out for none) and `release`: which limits a sale frees (`limits`: `annual`, `lifetime`, each one the account type or one of its groups declares), at `book_value` (the sold position's cost in the regime's currency, by the `costBasis` method) or `proceeds`, from the `next_year` or the `trade_date`. No `release`: a sale frees nothing. Not settled yet (C92), and the tax engine is not built yet: whether a freed limit is freed at every level that declares it (the account type's own and its groups'), what freeing `annual` from the `next_year` means, and what `proceeds` above the cost free. Purchases count at their cost in the regime's currency, converted at the purchase rate (`fx.purchases`). Whether fees count, a quota rate other than the purchase rate, and how the amount is rounded cannot be declared yet (C92) |
| `quotaGroups` | Limits several account types share (e.g. one lifetime cap for two), each with `key`, `nameKey`, `accountTypes` and an `annual` or `lifetime` limit. An account type's `release` may free a limit its group declares; its own limits are not above its groups' (annual at most the group's annual and lifetime, lifetime at most the group's lifetime) |
| `tax` | `realizedGains` and `dividends` rates, as fractions (`"0.20315"` for 20.315%): one combined rate per kind of income; the parts of a rate (several taxes) and the rounding of a tax amount cannot be declared yet (C92) |
| `losses` | `offsets` (`gains`, `dividends`; empty for none), `carryforwardYears` (0 to 100, or `'unlimited'`: the number of regime years after the loss's year in which it may still offset, so 3 lets a loss of year Y offset in Y+1 to Y+3), `conditions`, each naming what it applies to (`{ kind: 'filing', appliesTo: ['carryforward'], textKey }`: the carryforward only for a person who files a return, in-year offsets without one; whether that return must be filed for every regime year from the loss's year to the year of use, as in Japan (07), is not declarable yet, C94). Also not declarable yet (C92): what a carried loss offsets in a later year, and in which order (after that year's own losses, oldest first: for Japan, to confirm, C35). A carryforward above 0 with empty `offsets` has nothing to offset and is not refused yet |
| `foreignTaxCredit` | Per account type: `false`, or `{ conditions: [...] }` (the same condition kinds, without `appliesTo`; none: always credited) |
| `foreignDividendBase` | Per account type: whether the dividend tax on a foreign dividend is charged on the `gross` dividend or `net_of_withholding` |
| `foreignWithholding` | Withholding at source per paying country (`{ country, rate }`), matched against `symbols.domicile`; an account type may override it for some countries (its own `foreignWithholding`). The regime's own country is refused in the list: its dividends are not foreign and are taxed at the account type's `tax.dividends` rate. A country not listed, or a symbol without a domicile, has an unknown withholding (never read as 0) |
| `costBasis` | `method` (`moving_average`, `fifo`) and `sameDayOrder` (how one day's trades of a product meet the method: `execution`, `purchases_first`, `sales_first`) |
| `fx` | The regime's own rate names, each mapped onto a stored kind (`tax_mid`, `tax_buy`, `tax_sell`; e.g. `TTM`, `TTS`, `TTB`; one name per kind, since rates are stored by kind), and which name converts `purchases`, `sales` and `dividends` |
| `transfers` | Moves allowed without a sale (`{ from, to }`); any other move is a sale and a new purchase, both costs shown |
| `texts` | Per language code a tree of texts; `en` is required and complete, others may be partial |

Rules the loader enforces (a regime that breaks one is refused whole, with every problem named):

- Every amount and rate is a decimal written as text (`"2400000"`, `"0.1"`), never a number: no
  sign, exponent, grouping or `%`. Rates are from 0 to 1. Limits are above 0 and in the regime's
  `currency`; an annual limit is not above the lifetime one.
- No unknown fields (a misspelt optional field would silently drop a rule). Keys of account types
  and groups are 2-40 of `a-z`, `0-9` and `_`, starting with a letter; every reference (groups, transfers, `fx` uses)
  names something declared.
- Every text key resolves in the English texts; another language names no key English lacks.
  Write amounts and rates in texts as `{placeholders}` the app fills from the declaration, so a
  text never disagrees with a rule. A text receives only the placeholders its declaration has a
  value for (`REGIME_TEXT_PLACEHOLDERS`): an account description `gainsRate` and `dividendsRate`,
  `annual` and `lifetime` when the account type declares that limit, `groupAnnual` and
  `groupLifetime` when exactly one of its groups declares one, `carryforwardYears` when the
  carryforward is a number of years; a loss condition `carryforwardYears` only when it applies to
  the carryforward and that is a number; names and credit conditions none. A text using another
  one, or braces other than `{name}`, is refused. `regimeTextValues(regime, accountKey,
  language)` builds the values from the declaration (rates as percentages, limits as amounts in the
  regime's currency, each in the text's language format (`Intl.NumberFormat`), every digit kept; amounts and rates have at most 20 decimals), and the
  regime's translator throws when a placeholder is left unfilled.
- An account type's limits are within its groups' limits; a loss condition applies to something
  the account type has (offsets, a carryforward above 0 years).

The install stores the declaration's fingerprint (sha256 of its RFC 8785 canonical JSON without
the texts) and version when the regime is set. A plug-in update that changes anything but the
texts (a rule, a key, a text key, the version or a source link) is not used until the admin sets
the regime again (`pnpm plugins tax-regime <key>`). Until then no tax result is computed, and
each tax FX source with a role is reported as stopped, so every run is incomplete (no
heartbeat). Once users have tax data, setting it again is refused (their data was computed under
the old rules): restore the plug-in version it was set with. Fix wording only in `texts`.

Choose the install's regime with `pnpm plugins tax-regime <key>` (`docs/running.md`). A rule the
contract cannot declare is a reason to extend the contract at a stage review, never country code
in core. Have someone who knows the rules check the declaration; the regime gets its own golden
cases once the engine exists.

## Testing on fixtures

Use `fixtureContext` from `@saku/plugin-sdk/testing`: a context whose HTTP client answers from
saved files and never touches the network. It records the URLs, headers and bodies requested, so a
test can check that the key is not in the URL. The template test shows the pattern: the mapping to
raw bars, key handling, and failing loudly when an answer changes shape. Run with `pnpm test`
(the `private/` package is tested when it is checked out). No test makes a live call.

## Checklist before turning a source on

1. The provider's terms are checked (`termsUrl` is right), including whether its data may go to
   AI models: set `noAi` when not.
2. Official API, or `unofficial: true` and the plug-in in the private repo.
3. `limits` match the plan you have, and the key variable is in `.env`.
4. Tests on fixtures pass (`pnpm test`), and `pnpm typecheck`.
5. `pnpm plugins` loads it (lists `<kind> <key>`). A plug-in of a data kind that already has roles
   has no role and is neither fetched nor checked until you assign one (`pnpm sources list` shows
   it). The first plug-ins of a data kind with no roles yet (a first tax FX or issuer source) get
   their suggested roles on the next run (logged as `source_roles.seed`): set the role first if
   the suggestion is not what you want.
6. One real run looks right: run `pnpm bootstrap` or `pnpm daily` on the server and compare a few
   values with the provider's site.
7. A source added to a data kind that already has a primary starts as secondary or check (`pnpm sources set <bars|series|fx|tax_fx|issuer> <key> secondary`: the data kind, not the `info.kind` that `pnpm plugins` lists) until its
   numbers agree with the primary in the data-health checks.
