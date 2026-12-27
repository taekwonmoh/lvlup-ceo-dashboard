/** The written steps of release 3: every migration is in them, and going back takes the timers away before the older Worker comes back. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const doc = readFileSync(new URL('../../docs/crm/RELEASE-3.md', import.meta.url), 'utf8');

test('the steps name every file, keep the live variables, and use the timers of the Worker', () => {
  for (const [, folder, file, number] of doc.matchAll(/\| `((?:free-class-release|release-3)\/)([\w-]+\.sql)` \| (\d*)/g)) {
    assert.ok(existsSync(new URL(`../docs/${folder}${file}`, import.meta.url)), file);
    if (number) assert.match(readFileSync(new URL(`../docs/${folder}${file}`, import.meta.url), 'utf8'), new RegExp(`values \\('${number}_`), file);
  }
  for (const number of [187, 188, 190, 192, 198, 199, 200, 201, 202]) assert.match(doc, new RegExp(`\\.sql\` \\| ${number} \\|`));
  for (const line of doc.match(/npx wrangler deploy .*/g) || []) assert.match(line, /--keep-vars --var CRM_BUILD_VERSION:\$\(git rev-parse HEAD\)$/);
  const timers = /"crons": (\[.*\])/.exec(readFileSync(new URL('../worker/wrangler.jsonc', import.meta.url), 'utf8'))![1];
  assert.ok(doc.slice(0, doc.indexOf('## 6. Going back')).includes(`"crons": ${timers}`));
});

test('going back: switches, then timers, then a wait, then the older Worker', () => {
  const back = doc.slice(doc.indexOf('## 6. Going back'));
  const at = ['Turn off automatic check-in', 'take away all of their money pages', 'wrangler triggers deploy', 'Wait those 15 minutes', 'wrangler rollback'].map(text => { const i = back.indexOf(text); assert.ok(i > 0, text); return i; });
  assert.deepEqual(at, at.slice().sort((a, b) => a - b));
});
