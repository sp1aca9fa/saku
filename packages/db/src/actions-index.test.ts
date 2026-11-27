import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The owner's actions file (private, in the private submodule) stays a clean index: built, no
// owner text waiting in it, items within their limits. Skipped where the submodule is not checked
// out (CI, a public clone). The tool's own tests: `node --test ops/actions-index.test.mjs`.
const ROOT = join(import.meta.dirname, '../../..');
const SCRIPT = join(ROOT, 'ops/actions-index.mjs');
const ACTIONS = join(ROOT, 'private/ops/actions.md');

describe.skipIf(!existsSync(ACTIONS))('the owner actions file', () => {
  it('passes the index check', () => {
    const run = spawnSync(process.execPath, [SCRIPT, 'check', ACTIONS], { encoding: 'utf8' });
    expect(run.stderr + run.stdout).toBe('');
    expect(run.status).toBe(0);
  });
});
