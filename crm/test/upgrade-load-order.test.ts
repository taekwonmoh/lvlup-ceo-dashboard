/**
 * The upgrade files reach each other in a circle through billing-plan.ts. Whichever file a program
 * opens first, every one of them must load: none may need another's numbers while it is loading.
 * Each file below is opened first, alone, in its own process. Nothing reaches a database or a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FIRST = ['adp-order-routes', 'sale-returns', 'upgrade-rules', 'upgrade-only', 'upgrade-promos', 'upgrade-flow', 'billing-plan', 'membership-lifecycle'];

test('each upgrade file loads when it is the first one opened', () => {
  for (const name of FIRST) {
    const file = fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url));
    const out = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e',
      'import(process.argv[1]).then(() => console.log("loaded"), err => console.log("FAILED " + err.message))', file], { encoding: 'utf8' });
    assert.equal(out.trim(), 'loaded', name);
  }
});
