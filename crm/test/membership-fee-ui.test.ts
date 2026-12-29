/**
 * The owner's cash and check form on a profile has one more choice: Membership fee.
 * It is not tuition, so the form does not ask "one month or paid once", and what is sent is the fee category.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANA, full } from './live-desk-fixtures.ts';
import { bootDesk } from './live-desk-harness.ts';

test('Membership fee is right under Tuition, is sent as its own category, and never asks which month', async () => {
  const sent: any[] = [];
  const page = bootDesk('#members', (path, body) => {
    if (path !== '/v1/pos/manual-payment') return full(path);
    sent.push(body);
    return { status: 201, body: { enabled: true, persisted: true, receiptEmail: 'sent' } };
  });
  await page.settle();
  const click = async (act: string, attrs: Record<string, string>) => { page.click(act, attrs); await page.settle(); };
  const type = (field: string, value: string) => page.type('mp-field', { 'data-key': ANA, 'data-field': field }, value);
  await click('open', { 'data-id': ANA });
  // Tuition is still what a member's form starts on.
  assert.match(page.html(), /<option value="tuition" selected>Tuition<\/option><option value="membership_fee">Membership fee \(upgrade or entry fee\)<\/option><option value="events">/);
  assert.equal(page.html().match(/value="membership_fee"/g)?.length, 1);
  assert.match(page.html(), /This pays for/);
  type('category', 'membership_fee');
  await page.settle();
  assert.doesNotMatch(page.html(), /This pays for/);
  type('amount', '249');
  await click('mp-record', { 'data-key': ANA });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].lineItems, [{ category: 'membership_fee', amountCents: 24900, description: '' }]);
  assert.equal('tuitionPaidOnce' in sent[0], false);
  assert.match(page.html(), /\$249\.00 cash recorded for/);
});
