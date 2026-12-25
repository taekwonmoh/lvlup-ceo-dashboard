/** Events on the live staff desk: the roster says who paid and who is being checked, and only claims what the CRM saved. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, BEN, EVENT, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const OFFLINE: Reply = { status: 0, body: null };
const RID = '00000000-0000-4000-8000-0000000000f1';
const TIER = '00000000-0000-4000-8000-0000000000f2';
const EVENTS = (more = {}) => ok({ charges: false, payOnlineSchools: ['waunakee'], ...more, events: [{
  id: EVENT, title: 'Winter Camp', name: 'Winter Camp', type: 'summer_camp', eventType: 'summer_camp', date: '2027-01-20', endDate: '2027-01-20', time: '', locationId: 'waunakee',
  capacity: 2, registered: 2, memberPriceCents: 5000, nonMemberPriceCents: 6500, tiers: [{ id: TIER, name: 'Half day', amountCents: 3000, memberOnly: false, capacity: 1, sort: 0 }],
}] });
const CHECKING = { orderId: 'o1', names: ['Riley Sample'], totalCents: 5150, invoiceNumber: 'EV1', createdAt: '2026-12-20T15:00:00.000Z' };
const ROSTER = (more = {}) => ok({ eventId: EVENT, title: 'Winter Camp', capacity: 2, registered: 2, checking: [CHECKING], attendees: [
  { id: RID, memberId: ANA, name: 'Ana <b>Alder</b>', kind: 'member', status: 'registered', registeredAt: '2026-12-20T15:00:00.000Z', payment: null },
], ...more });

async function events(special: (path: string, method: string, body: any) => Reply | undefined = () => undefined) {
  const sent: { path: string; body: any }[] = [];
  const page = bootDesk('#events', (path, body, method = 'GET') => {
    if (method !== 'GET') sent.push({ path, body });
    const reply = special(path, method, body) ?? (path === '/v1/desk/events' ? EVENTS() : path === `/v1/events/${EVENT}/roster` ? ROSTER() : full(path));
    if (reply === OFFLINE) throw new TypeError('offline');
    return reply;
  }, 1280);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  await click('event-jump', { 'data-id': EVENT });
  return { ...page, sent, click, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

test('the drawn roster shows the payment being checked, holds its spot, and says nobody is paid for it', async () => {
  const page = await events();
  assert.match(page.text(), /Riley Sample/);
  assert.match(page.text(), /Payment being checked/);
  assert.match(page.text(), /1 held while a payment is checked/);
  assert.match(page.text(), /Waunakee · \$30\.00/, 'priced by its option, not the event price');
  assert.match(page.html(), /Ana &lt;b&gt;Alder/);
  assert.doesNotMatch(page.text(), /\$51\.50 paid|Paid \$51\.50/);
});

test('adding someone says waitlist or roster only as the CRM answered, and nothing when it did not', async () => {
  const cases: [Reply, RegExp][] = [
    [ok({ persisted: true, draft: { status: 'waitlisted' } }, 201), /Added to the waitlist/],
    [ok({ persisted: true, draft: { status: 'registered' } }, 201), /Added to the roster/],
    [{ status: 409, body: { error: { code: 'conflict', message: 'Ben is already signed up.' } } }, /Ben is already signed up/],
    [OFFLINE, /did not answer\. Check the roster/],
  ];
  for (const [reply, says] of cases) {
    const page = await events((path, method) => (method === 'POST' && path.endsWith('/register') ? reply : undefined));
    page.fields['roster-member'] = BEN;
    await page.click('roster-register', { 'data-event': EVENT, 'data-kind': 'member' });
    assert.match(page.text(), says);
    if (reply.status !== 201) assert.doesNotMatch(page.text(), /Added to the/);
    assert.equal(page.sent.filter(row => row.path.endsWith('/register')).length, 1);
  }
});

test('removing someone says what happened to their money', async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ paid: true, refunded: true }, /already refunded/],
    [{ paid: true, refunded: false, paidCents: 5150, paymentCents: 5150, refundedCents: 0, leftCents: 5150, people: 1 }, /\$51\.50 was paid and has not been refunded/],
    [{ paid: true, refunded: false, paidCents: 5150, paymentCents: 10300, refundedCents: 4000, leftCents: 6300, people: 2 }, /\$40\.00 of the \$103\.00 payment for 2 people was refunded/],
    [{ paid: true, refunded: false }, /Someone who handles billing has a task/],
    [{ paid: false }, /Removed from the roster\./],
  ];
  for (const [money, says] of cases) {
    const page = await events((path, method) => (method === 'POST' && path.endsWith('/cancel') ? ok({ persisted: true, ...money }) : undefined));
    await page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': RID });
    assert.match(page.text(), says);
  }
  const page = await events((path, method) => (method === 'POST' && path.endsWith('/cancel') ? OFFLINE : undefined));
  await page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': RID });
  assert.doesNotMatch(page.text(), /Removed from the roster/);
});

test('the editor keeps the id of each saved price option and says how families will pay', async () => {
  const page = await events();
  assert.match(page.html(), new RegExp(`data-tier-id="${TIER}"`));
  assert.match(page.html(), /id="event-fee-note">[^<]*families and guests pay it when they sign up online/);
  const off = await events(path => (path === '/v1/desk/events' ? EVENTS({ payOnlineSchools: [] }) : undefined));
  assert.match(off.html(), /id="event-fee-note">[^<]*told to call the school/);
});
