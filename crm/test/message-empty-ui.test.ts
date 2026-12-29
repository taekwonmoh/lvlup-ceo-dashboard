/** Messages opens on incoming only. When that list is empty it says so, with one tap to the sent list. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const SENT = { id: 'out:2', direction: 'sent', channel: 'email', party: 'Ana Alder', to: 'pat@example.test', locationId: 'waunakee', conversationId: null, subjectOrPreview: 'Snow day', body: 'No class tonight.', status: 'sent', at: '2026-12-24T18:00:00.000Z' };

function open() {
  const asked: (string | null)[] = [];
  const desk = bootDesk('#messages-history', (path, _body, _method, query) => {
    if (path === '/v1/health') return ok({ staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
    if (path === '/v1/staff/me') return ok({ allSchools: true, email: 's@example.test' });
    if (path === '/v1/messages/unread') return ok({ count: 0 });
    if (path === '/v1/messages/conversations') return ok({ conversations: [] });
    if (path !== '/v1/messages/history') return ok({});
    const direction = query?.get('direction') ?? null;
    asked.push(direction);
    return ok({ items: direction === 'received' ? [] : [SENT], nextBefore: null });
  });
  return { desk, asked };
}

test('the page still opens on incoming, and an empty list says so with one button to the sent list', async () => {
  const { desk, asked } = open();
  await desk.settle();
  assert.deepEqual([...new Set(asked)], ['received'], 'incoming is still the first list');
  assert.match(desk.html(), /<p class="meta">Nothing has come in yet\. This list shows incoming messages only\.<\/p><button type="button" class="big" data-act="mc-dir" data-val="sent">Show sent messages<\/button>/);
  assert.ok(!desk.html().includes('pat@example.test'));
  desk.click('mc-dir', { 'data-val': 'sent' });
  await desk.settle();
  assert.equal(asked.at(-1), 'sent');
  assert.match(desk.html(), /data-act="mc-dir" data-val="sent" aria-pressed="true"/);
  assert.ok(desk.html().includes('pat@example.test'), 'the sent message is one tap away');
  assert.ok(!desk.html().includes('Show sent messages'));
});

test('with a filter on, the empty incoming list still offers the sent list', async () => {
  const { desk } = open();
  await desk.settle();
  desk.click('mc-channel', { 'data-val': 'sms' });
  await desk.settle();
  assert.match(desk.html(), /No incoming messages match these filters\. Sent messages are on their own list\./);
  assert.match(desk.html(), /data-act="mc-dir" data-val="sent">Show sent messages</);
});

test('an empty sent list, and an empty list of both, keep their own words and no button', async () => {
  const desk = bootDesk('#messages-history', (path) => {
    if (path === '/v1/staff/me') return ok({ allSchools: true, email: 's@example.test' });
    if (path === '/v1/messages/history') return ok({ items: [], nextBefore: null });
    if (path === '/v1/messages/conversations') return ok({ conversations: [] });
    return ok({});
  });
  await desk.settle();
  desk.click('mc-dir', { 'data-val': 'sent' });
  await desk.settle();
  assert.match(desk.html(), /No messages match these filters\./);
  assert.ok(!desk.html().includes('Show sent messages'));
  desk.click('mc-dir', { 'data-val': '' });
  await desk.settle();
  assert.match(desk.html(), /No messages yet\. Texts and emails show here as they go out and come in\./);
  assert.ok(!desk.html().includes('Show sent messages'));
});
