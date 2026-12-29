/** All messages: a recipient worked out from the family record says so, and a row with nobody keeps the plain note. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const AT = '2026-12-24T18:00:00.000Z';
const ROWS = [
  { id: 'tx:1', direction: 'sent', channel: 'email', party: 'Nia Stone', to: 'lee.stone@example.test', recipientFrom: 'family_record', locationId: 'waunakee', conversationId: null, subjectOrPreview: 'Payment receipt', body: null, status: 'sent', at: AT },
  { id: 'tx:2', direction: 'sent', channel: 'email', party: null, to: 'pat@example.test, sam@example.test', locationId: 'waunakee', conversationId: null, subjectOrPreview: 'Payment receipt', body: null, status: 'sent', at: AT },
  { id: 'tx:3', direction: 'sent', channel: 'email', party: null, to: null, locationId: 'waunakee', conversationId: null, subjectOrPreview: 'Payment receipt', body: null, status: 'sent', at: AT },
];

test('the row says when the recipient comes from the family record', async () => {
  const desk = bootDesk('#messages-history', (path) => {
    if (path === '/v1/staff/me') return ok({ allSchools: true, email: 's@example.test' });
    if (path === '/v1/messages/history') return ok({ items: ROWS, nextBefore: null });
    if (path === '/v1/messages/conversations') return ok({ conversations: [] });
    return ok({});
  });
  await desk.settle();
  desk.click('mc-dir', { 'data-val': 'sent' });
  await desk.settle();
  const rows = desk.html().split('class="mc-row"').slice(1).map(row => row.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '));
  assert.equal(rows.length, 3);
  assert.match(rows[0], /Nia Stone .*Email · lee\.stone@example\.test · from the family record · Waunakee/);
  assert.match(rows[1], /pat@example\.test, sam@example\.test/);
  assert.doesNotMatch(rows[1], /from the family record|Recipient not recorded/);
  assert.match(rows[2], /Recipient not recorded/);
  assert.doesNotMatch(rows[2], /from the family record/);
});
