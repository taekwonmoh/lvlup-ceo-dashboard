/**
 * Cash/check recording in the staff UI (source assertions — staff.js is a DOM IIFE).
 * One card serves the member panel and the walk-in sheet, sends the date shown,
 * and confirms a possible duplicate only from the warning's own button.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const css = readFileSync(join(root, '../ui/portal.css'), 'utf8');

test('the member panel and the walk-in sheet share one card with a date', () => {
  assert.match(js, /'<h2>Payments<\/h2>' \+ \(can\('pos', who\.school\) && mayCash\(\) \? manualPaymentCard\(who\) : ''\)/);
  assert.match(js, /manualPaymentCard\(null\)/);
  assert.match(js, /type="date" max="' \+ esc\(today\)/);
  assert.match(js, /paidOn: paidOn,/);
});

test('the walk-in sheet opens from ＋ New and from Billing, and is rendered', () => {
  assert.equal(js.match(/data-act="mp-walkin-open"/g)?.length, 2);
  assert.match(js, /moreSheet\(\) \+ walkinPaymentSheet\(\)/);
  assert.match(js, /if \(walkin\) payload\.locationId = locationId; else payload\.memberId = key;/);
});

test('only the warning button confirms a duplicate', () => {
  assert.match(js, /act === 'mp-record'\) \{ recordManualPayment\(el\.getAttribute\('data-key'\), false\)/);
  assert.match(js, /act === 'mp-confirm'\) \{ recordManualPayment\(el\.getAttribute\('data-key'\), true\)/);
  assert.equal(js.match(/confirmDuplicate/g)?.length, 1);
  assert.match(js, /if \(confirmed\) payload\.confirmDuplicate = true;/);
  assert.match(css, /\.mp-dupes ~ \[data-act="mp-record"\] \{ display: none; \}/);
});

test('amounts parse whole: "1,200" is $1,200, and junk is refused', () => {
  const src = js.match(/function mpAmountCents\(raw\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(src);
  const cents = new Function(src + '; return mpAmountCents;')() as (raw: string) => number;
  assert.deepEqual(['1,200', '$45.50', '.5', '19.99', '12abc', '1.234', '-5', ''].map(cents), [120000, 4550, 50, 1999, 0, 0, 0, 0]);
});
