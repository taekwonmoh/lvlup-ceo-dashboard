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

async function events(special: (path: string, method: string, body: any, query: URLSearchParams) => Reply | undefined = () => undefined) {
  const sent: { path: string; body: any }[] = [];
  const page = bootDesk('#events', (path, body, method = 'GET', query = new URLSearchParams()) => {
    if (method !== 'GET') sent.push({ path, body });
    const reply = special(path, method, body, query) ?? (path === '/v1/desk/events' ? EVENTS() : path === `/v1/events/${EVENT}/roster` ? ROSTER() : full(path));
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
    ...([
      [{ status: 'sent', to: ['pat@example.test', 'lee@example.test'] }, /Nothing was charged\. .*An email went to pat@example\.test and lee@example\.test\./],
      [{ status: 'sent', to: ['lee@example.test'], bounced: ['pat@example.test'] }, /An email went to lee@example\.test\. pat@example\.test does not work\. Ask the family for a new one\./],
      [{ status: 'no_email', to: [] }, /There is no email on file, so no email was sent\./],
      [{ status: 'bounced', to: [] }, /The email on file does not work, so no email was sent\./],
      [{ status: 'later', to: [] }, /The email did not go out yet\./],
      [{ status: 'with_payment', to: [] }, /The email goes out when you take the payment, or tomorrow morning\./],
    ] as const).map(([confirmation, says]): [Reply, RegExp] => [ok({ persisted: true, draft: { status: 'registered' }, confirmation }, 201), says]),
    [OFFLINE, /did not answer\. Check the roster/],
  ];
  for (const [reply, says] of cases) {
    const page = await events((path, method) => (method === 'POST' && path.endsWith('/register') ? reply : undefined));
    await page.click('roster-mode', { 'data-mode': 'member' });
    await page.click('roster-pick', { 'data-event': EVENT, 'data-id': BEN, 'data-name': 'Ben Birch' });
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
    [{ paid: true, refunded: false, wentBack: true, paidCents: 5150, paymentCents: 5150, refundedCents: 0, returnedCents: 5150, disputedCents: 0, leftCents: 0, people: 1 }, /\$51\.50 returned by the bank\. There is nothing to refund/],
    [{ paid: true, refunded: false, paidCents: 5150, paymentCents: 10300, refundedCents: 4000, returnedCents: 0, disputedCents: 2000, leftCents: 4300, people: 2 },
      /\$40\.00 of the \$103\.00 payment for 2 people was refunded\. \$20\.00 of the \$103\.00 payment for 2 people was taken back in a card dispute\. To give money back/],
    [{ paid: true, refunded: false, wentBack: true }, /Their payment had already gone back, so there is nothing to refund/],
    [{ paid: false }, /Removed from the roster\./],
  ];
  for (const [money, says] of cases) {
    const page = await events((path, method) => (path.endsWith('/cancel') ? ok(method === 'POST' ? { persisted: true, ...money } : { ask: false, enabled: true }) : undefined));
    await page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': RID });
    assert.match(page.text(), says);
  }
  const page = await events((path, method) => (path.endsWith('/cancel') ? (method === 'POST' ? OFFLINE : ok({ ask: false, enabled: true })) : undefined));
  await page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': RID });
  assert.match(page.text(), /did not answer\. Check the roster/);
  assert.doesNotMatch(page.text(), /Removed from the roster/);
});

test('a payment the bank or the cardholder took back is not shown as paid, and staff are told what to do', async () => {
  const payment = (more: Record<string, unknown>) => ({
    amountCents: 5150, paymentCents: 5150, people: 1, refundedCents: 0, returnedCents: 0, disputedCents: 0, methodLabel: 'Visa ending 1111', invoiceNumber: 'EV1', problem: null, answers: [], ...more,
  });
  const shown = async (...payments: Record<string, unknown>[]) => (await events(path => (path === `/v1/events/${EVENT}/roster` ? ROSTER({
    checking: [],
    attendees: payments.map((more, i) => ({ id: RID.slice(0, -1) + i, memberId: null, name: `Guest ${i}`, kind: 'lead', status: 'registered', registeredAt: null, payment: payment(more) })),
  }) : undefined))).text();
  const returned = await shown({ returnedCents: 5150, problem: 'The bank returned this payment. Collect it at the register.' });
  assert.match(returned, /Returned by the bank \$51\.50 · Visa ending 1111 · EV1 The bank returned this payment\. Collect it at the register\. Look in Transactions first/);
  assert.match(returned, /1 registered · 1 payment returned or disputed/);
  assert.doesNotMatch(returned, /Paid \$51\.50|refunded/);
  const disputed = await shown({ paymentCents: 10300, people: 2, disputedCents: 10300, problem: 'Answer it first.' }, { paymentCents: 10300, people: 2, disputedCents: 10300, problem: 'Answer it first.' });
  assert.match(disputed, /Card dispute \$51\.50 .*\$103\.00 of the \$103\.00 payment taken back in a card dispute Answer it first\./);
  assert.match(disputed, /2 registered · 1 payment returned or disputed/, 'two people on one payment are one payment');
  assert.doesNotMatch(disputed, /Look in Transactions/);
  const part = await shown({ disputedCents: 2000 }, { invoiceNumber: 'EV2', refundedCents: 5150 });
  assert.match(part, /Paid \$51\.50 · Visa ending 1111 · EV1 · \$20\.00 of the \$51\.50 payment taken back in a card dispute/);
  assert.match(part, /EV2 · \$51\.50 refunded/);
});

test('the editor keeps the id of each saved price option and says how families will pay', async () => {
  const page = await events();
  assert.match(page.html(), new RegExp(`data-tier-id="${TIER}"`));
  assert.match(page.html(), /id="event-fee-note">[^<]*families and guests pay it when they sign up online/);
  const off = await events(path => (path === '/v1/desk/events' ? EVENTS({ payOnlineSchools: [] }) : undefined));
  assert.match(off.html(), /id="event-fee-note">[^<]*told to call the school/);
});

test('a student who is not in the first 200 is found by typing, and added', async () => {
  const asked: URLSearchParams[] = [];
  const far = '00000000-0000-4000-8000-0000000003e7';
  const page = await events((path, method, _body, query) => {
    if (path === '/v1/members/search') {
      asked.push(query);
      return ok({ members: [
        { id: far, name: 'Zoe Zeller', first: 'Zoe', locationId: 'waunakee', rank: 'Red', parent: 'Lee Zeller', status: 'active' },
        { id: ANA, name: 'Ana Alder', locationId: 'waunakee', rank: '', parent: '', status: 'active' },
      ] });
    }
    return method === 'POST' && path.endsWith('/register') ? ok({ persisted: true, draft: { status: 'registered' } }, 201) : undefined;
  });
  await page.click('roster-mode', { 'data-mode': 'member' });
  assert.match(page.html(), /<label for="roster-q">Student<\/label><input id="roster-q" type="search"/, 'All Schools is picked at the top');
  assert.doesNotMatch(page.html(), /<select id="roster-member"/, 'no list that stops at 200');
  await page.click('roster-register', { 'data-event': EVENT, 'data-kind': 'member' });
  assert.match(page.text(), /Find the student first, then tap the name\./);
  assert.equal(page.sent.length, 0);
  page.typeInto('roster-q', 'zel', { 'data-event': EVENT });
  await page.settle();
  assert.equal(asked[0].get('q'), 'zel');
  assert.deepEqual([asked[0].get('locationId'), asked[0].get('near')], [null, 'waunakee'], 'every school, and the school of the event first');
  assert.match(page.text(), /Zoe Zeller\s*Red · Waunakee · Parent Lee Zeller/);
  assert.match(page.html(), new RegExp(`data-id="${ANA}"[^>]*disabled>[\\s\\S]*?Already on the roster`));
  await page.click('roster-pick', { 'data-event': EVENT, 'data-id': far, 'data-name': 'Zoe Zeller', 'data-about': 'Red' });
  await page.click('roster-register', { 'data-event': EVENT, 'data-kind': 'member' });
  assert.equal(page.sent[0].path, `/v1/events/${EVENT}/register`);
  assert.equal(page.sent[0].body.memberId, far);
  assert.match(page.text(), /Added to the roster/);
});

test('a full list says it stops there', async () => {
  let many = 10;
  const page = await events(path => path === '/v1/members/search'
    ? ok({ members: Array.from({ length: many }, (_, i) => ({ id: '00000000-0000-4000-8000-0000000004' + (10 + i), name: 'Avery Number' + i, locationId: 'waunakee', status: 'active' })) }) : undefined);
  await page.click('roster-mode', { 'data-mode': 'member' });
  page.typeInto('roster-q', 'avery', { 'data-event': EVENT }); await page.settle();
  assert.match(page.text(), /The first 10\. Type more of the name\./);
  many = 9;
  page.typeInto('roster-q', 'avery n', { 'data-event': EVENT }); await page.settle();
  assert.match(page.text(), /Avery Number8/);
  assert.doesNotMatch(page.text(), /Type more of the name/);
});

test('when the student search fails it says so, and never says nobody matches', async () => {
  const page = await events(path => path.startsWith('/v1/members/search') ? { status: 500, body: {} } : undefined);
  await page.click('roster-mode', { 'data-mode': 'member' });
  page.typeInto('roster-q', 'zel', { 'data-event': EVENT });
  await page.settle();
  assert.match(page.text(), /The search did not load\. Try again/);
  assert.doesNotMatch(page.text(), /No student matches/);
});

test('with one school picked the search stays at the school of the event, until Search all schools', async () => {
  const asked: URLSearchParams[] = [];
  const page = await events((path, _method, _body, query) => { if (path !== '/v1/members/search') return undefined; asked.push(query); return ok({ members: [], more: false }); });
  page.fire('change', { target: { id: 'school-scope', value: 'waunakee', getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } }); await page.settle();
  await page.click('event-jump', { 'data-id': EVENT });
  await page.click('roster-mode', { 'data-mode': 'member' });
  page.typeInto('roster-q', 'zel', { 'data-event': EVENT }); await page.settle();
  assert.match(page.text(), /Student at Waunakee[^]*No student matches at Waunakee\.\s*Search all schools/);
  await page.click('roster-everywhere', { 'data-event': EVENT });
  assert.deepEqual(asked.map(row => [row.get('locationId'), row.get('near')]), [['waunakee', null], [null, 'waunakee']]);
  assert.doesNotMatch(page.text(), /Search all schools/);
});
