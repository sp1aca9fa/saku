import { parseStoredStrategy } from '@saku/core';

/**
 * For `pnpm strategy list`: a stored version whose content the current schema no longer parses
 * (versions are immutable, so a stricter schema can refuse an old one) gets this note with the
 * first issue (unreadable JSON too); a version that still parses gets undefined.
 */
export function refusalNote(version: {
  canonicalJson: string;
  modelKeys: number;
}): string | undefined {
  let stored: unknown;
  try {
    stored = (JSON.parse(version.canonicalJson) as { strategy?: unknown }).strategy;
  } catch (e) {
    return `  REFUSED by the current schema: ${e instanceof Error ? e.message : String(e)}`;
  }
  // As stored versions are read (forward.ts `parseVersion`): limits added later do not apply, and
  // the engine model is read with the row's model_keys.
  const parsed = parseStoredStrategy(stored, version.modelKeys);
  if (parsed.success) return undefined;
  const issue = parsed.error.issues[0];
  const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  return `  REFUSED by the current schema: ${where}${issue?.message ?? 'unreadable'}`;
}
