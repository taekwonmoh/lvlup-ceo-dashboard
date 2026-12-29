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
import { ANA, full } from './live-desk-fixtures.ts';
import { bootDesk } from './live-desk-harness.ts';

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
  assert.match(js, /drawer\(\) \+ leadDrawer\(\) \+ checkInBar\(\) \+ walkinPaymentSheet\(\)/);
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

test('tuition on a profile asks whether it is one month or paid once, and nothing is guessed', async () => {
  const sent: any[] = [];
  let receiptEmail = 'sent';
  const page = bootDesk('#members', (path, body, method = 'GET') => {
    if (path !== '/v1/pos/manual-payment') return full(path);
    sent.push(body);
    return { status: 201, body: { enabled: true, persisted: true, receiptEmail } };
  });
  await page.settle();
  const click = async (act: string, attrs: Record<string, string>) => { page.click(act, attrs); await page.settle(); };
  const type = (field: string, value: string) => page.type('mp-field', { 'data-key': ANA, 'data-field': field }, value);
  await click('open', { 'data-id': ANA });
  assert.match(page.html(), /This pays for/);
  type('amount', '1200');
  await click('mp-record', { 'data-key': ANA });
  assert.equal(sent.length, 0);
  assert.match(page.html(), /Choose what this tuition pays for/);
  type('once', 'once');
  await click('mp-record', { 'data-key': ANA });
  assert.equal(sent[0].tuitionPaidOnce, true);
  assert.match(page.html(), /The receipt was emailed\./);
  // Asked again for the next payment.
  receiptEmail = 'not_asked';
  type('amount', '100');
  await click('mp-record', { 'data-key': ANA });
  assert.equal(sent.length, 1);
  type('once', 'month');
  await click('mp-record', { 'data-key': ANA });
  assert.equal(sent[1].tuitionPaidOnce, false);
  assert.match(page.html(), /No receipt was emailed\. To send one, open Billing, Transactions\./);
  type('category', 'retail');
  await page.settle();
  assert.doesNotMatch(page.html(), /This pays for/);
});
