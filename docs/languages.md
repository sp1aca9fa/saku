# Languages

An install runs in any two languages, neither has to be English (requirements
`docs/requirements/08-ux-language.md`); until the web app (D1) there is only the primary language,
no secondary. Every user-facing text lives in `packages/content/messages/`, never in code; a
plug-in's texts live in its own `messages/` files (a tax regime's in
`messages/<regime>/<code>.json`, `docs/plugins.md`).

- `en.json` is the base and holds every text. Other files may be partial: a
  missing text falls back to English. The owner's install languages may not: a content test
  (`packages/content/src/index.test.ts`) already fails when `ja.json` lacks a text.
- Languages are found from the files in that folder, so installed languages are the files there.
- Texts use ICU placeholders (`{name}`), so the files work unchanged with the web app's i18n
  (next-intl) when it arrives; there a partial language file is merged over `en.json` key by key (a deep merge, so a namespace with some texts missing keeps the English ones), since next-intl alone renders `namespace.key` for a missing message (read: https://next-intl.dev/docs/usage/configuration "In this case `${namespace}.${key}` will be rendered instead to keep your app running."; "If you expect missing messages for certain locales, you can consider merging messages e.g. from the default locale").
- Set the default for users who chose none: `pnpm settings set primary_language <code>`.
  A code with no file falls back to English. Alerts use the user's language, else the
  primary, else English; `pnpm health` and `pnpm audit-report` use `--lang <code>`, else the
  primary, else English.

## Add a language

1. Copy `packages/content/messages/en.json` to `packages/content/messages/<code>.json` (a
   language code such as `pt` or `pt-BR`, the format `packages/db/src/settings.ts` accepts for
   `primary_language`). Keep the keys; translate the values and keep the placeholders.
   You may leave texts out and add them later. A plug-in with texts gets a `<code>.json` in its own
   `messages/` folder too, imported in its source as the template's tax regime does.
2. Use natural financial terms of the language, not word-for-word translations. Regime-specific
   terms belong to the tax regime plug-in's own files.
3. Run `pnpm test`: the content tests parse every message file, fail on a key `en.json` lacks, and
   check that each text keeps the placeholders of its `en.json` text.
4. Set it with `pnpm settings set primary_language <code>`.

## Coverage

CI fails when a language the owner's install uses (English and Japanese) lacks a text: today a
content test checks `ja.json`; from the web app (stage D1) the coverage check does it.
`pnpm languages` lists, for each language file, the texts it lacks against `en.json`, and exits 1 when English or Japanese lacks one. Other installs run the
same check for their own languages; how an install names its languages to the check is designed
with D1 (not designed yet). A feature is done only when its texts
exist in `en.json` and the install's languages.
