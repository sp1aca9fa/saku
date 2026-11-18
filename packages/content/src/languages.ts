// `pnpm languages`: what each language file lacks against en.json. Exits 1 when an install
// language (docs/languages.md: English and Japanese) lacks a text.
import { pathToFileURL } from 'node:url';
import { BASE_LANGUAGE, languages, missingKeys, translator } from './index';

/** Languages whose coverage CI enforces (the owner's install; docs/languages.md). */
export const INSTALL_LANGUAGES = ['en', 'ja'];

/** The report lines and whether an install language misses a text. */
export function languageReport(
  codes: string[] = languages(),
  missing: (code: string) => string[] = missingKeys,
): { lines: string[]; failed: boolean } {
  const t = translator(BASE_LANGUAGE);
  const lines: string[] = [];
  let failed = false;
  for (const code of codes) {
    const keys = code === BASE_LANGUAGE ? [] : missing(code);
    if (keys.length === 0) {
      lines.push(t('languagesCli.complete', { code }));
      continue;
    }
    if (INSTALL_LANGUAGES.includes(code)) failed = true;
    lines.push(t('languagesCli.missing', { code, count: keys.length }));
    for (const k of keys) lines.push(`  ${k}`);
  }
  return { lines, failed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { lines, failed } = languageReport();
  console.log(lines.join('\n'));
  process.exitCode = failed ? 1 : 0;
}
