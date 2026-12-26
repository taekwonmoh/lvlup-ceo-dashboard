/** Taking one payment from where it is owed: the Upcoming payment card, and an event's roster. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANA, EVENT, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const CARD = '00000000-0000-4000-8000-0000000000d1';
const SPOT = '00000000-0000-4000-8000-0000000000f1';
const GUEST = '00000000-0000-4000-8000-0000000000f2';
const BILL = { amountCents: 15000, locationId: 'waunakee', cardFeeCents: 450, bankFeeCents: 150 };
const UPCOMING = {
  amountCents: 15000, nextBillOn: '2026-12-25', planName: 'Standard', membershipStatus: 'active', scheduleId: 's1', canChangePrice: false, onlyNext: null, later: null,
  gymdeskCollects: false, deskCollects: true, paidAtDesk: false, deskBill: BILL,
};

async function desk(hash: string, special: (path: string, body: any) => Reply | undefined = () => undefined, me: Record<string, unknown> = {}) {
  const sent: { path: string; body: any }[] = [];
  const page = bootDesk(hash, (path, body, method = 'GET') => {
    if (method !== 'GET') sent.push({ path, body });
    const reply = special(path, body);
    if (reply) return reply;
    if (path === '/v1/me') return ok({ ...(full(path).body as object), ...me });
    if (path === '/v1/payment-methods') return ok({ methods: [{ id: CARD, label: 'Visa ending 1111', methodType: 'card', isDefault: true, expMonth: 12, expYear: 2099 }] });
    if (path === '/v1/desk/members/' + ANA) return ok({ ...(full(path).body as object), upcoming: UPCOMING });
    if (path === '/v1/desk/events') return ok({ charges: false, payOnlineSchools: [], events: [{ id: EVENT, title: 'Board Clinic', name: 'Board Clinic', type: 'clinic', eventType: 'clinic', date: '2027-01-20', endDate: '2027-01-20', time: '', locationId: 'waunakee', capacity: 10, registered: 2, memberPriceCents: 3500, nonMemberPriceCents: 4000, tiers: [] }] });
    if (path === `/v1/events/${EVENT}/roster`) return ok({ eventId: EVENT, capacity: 10, registered: 2, checking: [], attendees: [
      { id: SPOT, memberId: ANA, name: 'Ana Alder', kind: 'member', status: 'registered', payment: null, unpaid: { amountCents: 3500 } },
      { id: GUEST, memberId: null, name: 'Kim Sample', kind: 'lead', status: 'registered', payment: null, unpaid: { amountCents: null } },
    ] });
    return full(path);
  }, 1280);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  return { ...page, sent, click, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

test('Take this payment opens the register on that bill, shows the fee and total, and sends which bill it is', async () => {
  const page = await desk('#members');
  await page.click('open', { 'data-id': ANA });
  assert.match(page.text(), /Nobody collects this by itself yet\. Take it here\. Take this payment/);
  await page.click('take-bill', { 'data-id': ANA });
  assert.match(page.text(), /Tuition payment Standard, due Dec 25, 2026 Price \$150\.00 Card or bank fee \$4\.50 Total \$154\.50/);
  assert.match(page.text(), /Review charge/);
  await page.click('pos-misc-save');
  assert.equal(page.sent.length, 0, 'the total is agreed first');
  assert.match(page.text(), /Charge \$154\.50 to Visa ending 1111/);
  page.answerWith(((path: string, body: any, method: string) => {
    if (method !== 'GET') page.sent.push({ path, body });
    return path === '/v1/pos/charge' ? ok({ charged: true, methodLabel: 'Visa ending 1111', taxCents: 0, feeCents: 450, invoiceNumber: 'pos1', receiptEmail: null }) : full(path);
  }) as any);
  await page.click('pos-misc-save');
  const { path, body } = page.sent[0];
  assert.deepEqual([path, body.due, body.memberId, body.locationId, body.expectedTotalCents], ['/v1/pos/charge', { scheduleId: 's1', dueOn: '2026-12-25' }, ANA, 'waunakee', 15450]);
  assert.deepEqual(body.lineItems.map((line: any) => [line.category, line.amountCents, line.qty]), [['tuition', 15000, 1]]);
  assert.match(page.text(), /\$154\.50 charged to Visa ending 1111/);
  assert.match(page.text(), /Card or bank fee \$4\.50/);
});

test('cash has no fee, No charge is not a payment, and another buyer is no longer this bill', async () => {
  const page = await desk('#members', path => (path === '/v1/pos/manual-payment' ? ok({ persisted: true, paymentRef: 'abcdef12-0', taxCents: 0, totalCents: 15000 }, 201) : undefined));
  await page.click('open', { 'data-id': ANA });
  await page.click('take-bill', { 'data-id': ANA });
  await page.click('pos-pay', { 'data-id': 'preview' });
  await page.click('pos-misc-save');
  assert.match(page.text(), /Choose cash, check, or card on file\./);
  assert.equal(page.sent.length, 0);
  await page.click('pos-pay', { 'data-id': 'cash' });
  assert.doesNotMatch(page.text(), /Card or bank fee/);
  await page.click('pos-misc-save');
  assert.deepEqual([page.sent[0].body.due, page.sent[0].body.expectedTotalCents, page.sent[0].body.method], [{ scheduleId: 's1', dueOn: '2026-12-25' }, 15000, 'cash']);

  await page.click('open', { 'data-id': ANA });
  await page.click('take-bill', { 'data-id': ANA });
  await page.click('pos-guest');
  assert.doesNotMatch(page.text(), /Tuition payment/);
  await page.click('pos-misc');
  assert.match(page.text(), /Not for tuition or an event sign-up/);
});

test('no Take button without the register right, or when the bill is not the desk’s', async () => {
  const instructor = await desk('#members', () => undefined, { access: { billing: true, pos: false } });
  await instructor.click('open', { 'data-id': ANA });
  assert.doesNotMatch(instructor.html(), /take-bill/);
  const paid = await desk('#members', path => (path === '/v1/desk/members/' + ANA ? ok({ ...(full(path).body as object), upcoming: { ...UPCOMING, paidAtDesk: true, deskBill: null } }) : undefined));
  await paid.click('open', { 'data-id': ANA });
  assert.match(paid.text(), /already recorded as paid/);
  assert.doesNotMatch(paid.html(), /take-bill/);
});

test('an older month still owed, the rest of a month, a month paid ahead, and a payment to look at first', async () => {
  const show = async (upcoming: Record<string, unknown>) => {
    const page = await desk('#members', path => (path === '/v1/desk/members/' + ANA ? ok({ ...(full(path).body as object), upcoming: { ...UPCOMING, ...upcoming } }) : undefined));
    await page.click('open', { 'data-id': ANA });
    return page;
  };
  const take = async (page: Awaited<ReturnType<typeof show>>) => {
    await page.click('take-bill', { 'data-id': ANA });
    await page.click('pos-pay', { 'data-id': 'cash' });
    await page.click('pos-misc-save');
    return [page.sent[0].body.due, page.sent[0].body.expectedTotalCents];
  };
  const open = { dueOn: '2026-12-25', paidCents: 0, look: [], why: null };
  const plain = await show({ deskOpen: open, lastPaidOn: '2026-11-25' });
  assert.match(plain.text(), /The Nov 25, 2026 payment is paid\. Nobody collects this by itself yet\. Take it here\./);
  const older = await show({ deskOpen: { ...open, dueOn: '2026-11-25' } });
  assert.match(older.text(), /The Nov 25, 2026 payment is still owed: \$150\.00\. Take it here\. Take this payment/);
  assert.deepEqual(await take(older), [{ scheduleId: 's1', dueOn: '2026-11-25' }, 15000]);
  const rest = await show({ deskOpen: { ...open, paidCents: 5000 }, deskBill: { ...BILL, amountCents: 10000 } });
  assert.match(rest.text(), /\$50\.00 of it is paid, and \$100\.00 is left\. Take it here\. Take the rest/);
  assert.deepEqual(await take(rest), [{ scheduleId: 's1', dueOn: '2026-12-25' }, 10000]);
  const ahead = await show({ paidAtDesk: true, deskBill: null, deskOpen: null, deskAhead: { ...BILL, dueOn: '2027-01-25', look: [], paidCents: 0 } });
  assert.match(ahead.text(), /already recorded as paid\. The next one is \$150\.00, due Jan 25, 2027\. Take the Jan 25, 2027 payment now/);
  assert.deepEqual(await take(ahead), [{ scheduleId: 's1', dueOn: '2027-01-25' }, 15000]);
  const look = await show({ deskOpen: { ...open, look: [{ on: '2026-11-25', cents: 30000 }] } });
  assert.match(look.text(), /Look first: \$300\.00 on Nov 25, 2026 was already paid and may be for this payment\..* It was for something else\. Take this payment/);
  assert.deepEqual(await take(look), [{ scheduleId: 's1', dueOn: '2026-12-25', looked: true }, 15000]);
  // Long words go on a second line. On one line the button is wider than a phone.
  assert.match(readFileSync(new URL('../ui/desk-live.css', import.meta.url), 'utf8'), /\.big\[data-act="take-bill"\] \{ white-space: normal;/);
  const waits = await show({ deskBill: null, deskOpen: { ...open, why: 'The cardholder disputed this payment.' } });
  assert.match(waits.text(), /Nobody collects this by itself yet\. The cardholder disputed this payment\./);
  assert.doesNotMatch(waits.html(), /take-bill/);
  // The oldest open month is behind months that are paid already.
  const behind = await show({ paidAtDesk: true, deskBill: null, deskAhead: null, deskOpen: { ...open, dueOn: '2027-02-25', why: 'The cardholder disputed this payment.' } });
  assert.match(behind.text(), /already recorded as paid\. The Feb 25, 2027 payment cannot be taken here now\. The cardholder disputed this payment\./);
  assert.doesNotMatch(behind.html(), /take-bill/);
});

test('the roster says who has not paid and takes the payment for that spot', async () => {
  const page = await desk('#events', path => (path === '/v1/pos/manual-payment' ? ok({ persisted: true, paymentRef: 'abcdef12-0', taxCents: 0, totalCents: 2000 }, 201) : undefined));
  await page.click('event-jump', { 'data-id': EVENT });
  assert.match(page.text(), /Ana Alder.*Not paid, \$35\.00 Registered Take \$35\.00/);
  assert.match(page.text(), /Kim Sample.*Not paid Registered Take payment/);
  assert.doesNotMatch(page.text(), /Create charge/);
  await page.click('roster-pay', { 'data-event': EVENT, 'data-rid': GUEST });
  assert.match(page.text(), /Event payment Board Clinic · Kim Sample.*more than one price\. Enter the one they chose/);
  page.fields['pos-misc-amt'] = '20.00';
  await page.click('pos-misc-save');
  assert.equal(page.sent.length, 0, 'nobody has said how they are paying');
  await page.click('pos-pay', { 'data-id': 'cash' });
  await page.click('pos-misc-save');
  const { body } = page.sent[0];
  assert.deepEqual([body.due, body.memberId, body.method, body.expectedTotalCents, body.lineItems[0].category], [{ registrationId: GUEST }, undefined, 'cash', 2000, 'events']);
  assert.match(page.text(), /\$20\.00 cash recorded/);
});
