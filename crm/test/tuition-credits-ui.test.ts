/** Credits on a profile, and on the billing run page, as the live desk draws them. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk } from './live-desk-harness.ts';

const MEMBER = '00000000-0000-4000-8000-000000000001';
const ME = { role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], canFinance: true, access: { revenue: true, billing: true } };
const CREDITS = '/v1/tuition-credits';
const pay = (dueOn: string, over: Record<string, unknown> = {}) => ({
  scheduleId: 's1', dueOn, billOn: dueOn, planName: 'Standard', memberNames: '<i>Lane</i> Sample', locationId: 'waunakee', mine: true, priceCents: 23900, oncePriceCents: null, creditCents: 0, feeCents: 0, totalCents: 23900, waiting: false, ...over,
});
const view = (over: Record<string, unknown> = {}) => ({
  memberId: MEMBER, firstName: 'Lane', payments: [pay('2027-01-05'), pay('2027-02-05')], leftCents: 0, gymdeskCollects: [], credits: [],
  choices: [
    { appliesTo: 'payment', scheduleId: 's1', dueOn: '2027-01-05', locationId: 'waunakee', mostCents: 23900 },
    { appliesTo: 'payment', scheduleId: 's1', dueOn: '2027-02-05', locationId: 'waunakee', mostCents: 23900 },
    { appliesTo: 'student', locationId: 'waunakee' },
    { appliesTo: 'family', locationId: 'waunakee', names: ['Lane', 'Remy'] },
  ], ...over,
});
const saved = { id: 'c1', owner: 'payment', dueOn: '2027-01-05', locationId: 'waunakee', amountCents: 16000, remainingCents: 16000, kind: 'manual_staff', note: 'Cleans <the> studio', expiresOn: null, status: 'unused', canCancel: true,
  events: [{ action: 'issued', cents: 16000, remainingCents: 16000, note: 'Cleans <the> studio', by: 'lead@example.test', on: '2026-12-24', billDate: null }] };

function desk(answers: Record<string, any>, hash = '#members', upcoming: Record<string, unknown> = {}, me: unknown = ME) {
  const sent: Array<{ path: string; body: any }> = [];
  const page = bootDesk(hash, (path, body) => {
    if (body) sent.push({ path, body });
    if (path === '/v1/me') return { status: 200, body: me };
    if (path === '/v1/members') return { status: 200, body: { members: [{ id: MEMBER, firstName: 'Lane', lastName: 'Sample', locationId: 'waunakee', status: 'active' }] } };
    if (path === '/v1/desk/members/' + MEMBER) return { status: 200, body: { memberId: MEMBER, payments: [], attendance: [], upcoming: { amountCents: 23900, nextBillOn: '2027-01-05', planName: 'Standard', membershipStatus: 'active', scheduleId: 's1', canChangePrice: false, onlyNext: null, ...upcoming } } };
    const answer = answers[(body ? 'POST ' : '') + path];
    const reply = typeof answer === 'function' ? answer(body) : answer;
    return reply?.status ? reply : { status: 200, body: reply ?? {} };
  });
  return { ...page, sent, text: () => page.html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') };
}
async function open(answers: Record<string, any>) {
  const page = desk(answers);
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  return page;
}

test('a credit: say how much and why, see normal price, credit, and charge, then add it', async () => {
  let reply: any = { added: false, charged: false, lowered: [{ ...pay('2027-01-05'), addedCents: 16000, creditCents: 16000, totalCents: 7900 }], laterCents: 0 };
  const page = await open({ [CREDITS]: view(), ['POST ' + CREDITS]: () => reply });
  assert.match(page.text(), /Tuition credits No credits\. A credit takes money off a tuition payment and leaves the price alone\. Add a credit/);
  page.click('uc-add', { 'data-member': MEMBER });
  assert.match(page.text(), /Only the Jan 5, 2027 payment, \$239\.00 \(Standard\).*Lane’s next payments, until it is used up.*Any payment for Lane, Remy, until it is used up/);
  page.fields['uc-amount'] = '0';
  page.click('uc-next');
  assert.match(page.text(), /Enter the credit in dollars and cents/);
  page.fields['uc-amount'] = '$160';
  page.click('uc-next');
  assert.match(page.text(), /Say why/);
  assert.equal(page.sent.length, 0);
  page.fields['uc-reason'] = 'Cleans the studio';
  page.fields['uc-choice'] = '0';
  page.click('uc-next');
  await page.settle();
  const look = page.sent.pop()!.body;
  assert.deepEqual([look.confirm, look.appliesTo, look.scheduleId, look.dueOn, look.amountCents, look.reason], [undefined, 'payment', 's1', '2027-01-05', 16000, 'Cleans the studio']);
  assert.match(page.text(), /Add a \$160\.00 credit\?.*Normal price \$239\.00 Credit −\$160\.00 Will be charged \$79\.00 Payments after that are back to the normal price\. The normal price does not change\. Nothing is charged now\./);
  assert.doesNotMatch(page.html(), /<i>Lane/);

  // Refused: nothing says it was added, and trying again sends the same key.
  reply = { status: 503, body: { error: { code: 'busy', message: 'Try again in a minute.' } } };
  page.click('uc-save');
  await page.settle();
  const first = page.sent.pop()!.body;
  assert.deepEqual([first.confirm, first.expectedCents], [true, 7900]);
  assert.match(page.text(), /Try again in a minute/);
  reply = { added: true, creditId: 'c1', ...view({ payments: [pay('2027-01-05', { creditCents: 16000, totalCents: 7900 })], credits: [saved], leftCents: 16000 }) };
  page.click('uc-save');
  await page.settle();
  assert.equal(page.sent.pop()!.body.requestKey, first.requestKey);
  assert.match(page.text(), /Upcoming payment.*\$239\.00.*Normal price \$239\.00 Credit −\$160\.00 Will be charged \$79\.00/);
  assert.match(page.text(), /Only the Jan 5, 2027 payment \$160\.00 Not used yet · Cleans &lt;the&gt; studio History Dec 24, 2026 · Added \$160\.00 · lead@example\.test/);
});

test('a covered payment says nothing is charged, and what is left stays', async () => {
  const page = await open({ [CREDITS]: view(), ['POST ' + CREDITS]: { added: false, lowered: [{ ...pay('2027-01-05'), addedCents: 23900, creditCents: 23900, totalCents: 0 }], laterCents: 1000 } });
  page.click('uc-add', { 'data-member': MEMBER });
  Object.assign(page.fields, { 'uc-amount': '249', 'uc-reason': 'Cleans', 'uc-choice': '2' });
  page.click('uc-next');
  await page.settle();
  assert.match(page.text(), /Nothing will be charged \$0\.00 \$10\.00 stays on the account for payments after that/);
});

test('an old screen is read again and nothing is said to be added', async () => {
  let n = 0;
  const page = await open({ [CREDITS]: view(), ['POST ' + CREDITS]: () => (n++ ? { status: 409, body: { error: { code: 'changed', message: 'The payment changed since you looked. Nothing was added.' } } } : { added: false, lowered: [{ ...pay('2027-01-05'), creditCents: 100, totalCents: 23800 }], laterCents: 0 }) });
  page.click('uc-add', { 'data-member': MEMBER });
  Object.assign(page.fields, { 'uc-amount': '1', 'uc-reason': 'Test', 'uc-choice': '0' });
  page.click('uc-next');
  await page.settle();
  page.click('uc-save');
  await page.settle();
  assert.match(page.text(), /Nothing was added/);
  assert.match(page.html(), /data-act="uc-next"/);
  assert.doesNotMatch(page.text(), /The credit is added/);
});

test('cancel an unused credit with a reason; a used one has no cancel button', async () => {
  const used = { ...saved, id: 'c2', owner: 'student', remainingCents: 0, status: 'used', canCancel: false, events: [...saved.events, { action: 'applied', cents: 16000, remainingCents: 0, note: null, by: 'billing run', on: '2027-01-05', billDate: '2027-01-05', memberNames: 'Lane Sample' }] };
  const page = await open({ [CREDITS]: view({ credits: [saved, used] }), [`POST ${CREDITS}/c1/cancel`]: { canceledCents: 16000 } });
  assert.equal(page.html().split('data-act="uc-cancel"').length, 2);
  assert.match(page.text(), /Used and canceled credits \(1\) Lane’s payments \$160\.00 Used.*\$160\.00 used on the Lane Sample, Jan 5, 2027 payment · billing run/);
  page.click('uc-cancel', { 'data-id': 'c1', 'data-member': MEMBER });
  page.fields['uc-why'] = '';
  page.click('uc-cancel-save');
  assert.match(page.text(), /Say why/);
  page.fields['uc-why'] = 'Stopped cleaning';
  page.click('uc-cancel-save');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: `${CREDITS}/c1/cancel`, body: { reason: 'Stopped cleaning' } });
});

test('a login without billing access sees no credits; a failed read says so', async () => {
  const no = await open({ [CREDITS]: { status: 403, body: { error: { code: 'forbidden', message: 'No.' } } } });
  assert.doesNotMatch(no.text(), /Tuition credits/);
  const down = await open({ [CREDITS]: { status: 500, body: {} } });
  assert.match(down.text(), /The credits did not load\. Try again/);
});

test('GymDesk still collects there: the form says to lower it in GymDesk', async () => {
  const page = await open({ [CREDITS]: view({ gymdeskCollects: ['waunakee'] }) });
  page.click('uc-add', { 'data-member': MEMBER });
  assert.match(page.text(), /GymDesk still collects some payments at Waunakee\. A credit added here does not change those/);
});

test('the billing run shows the price, the credit, and payments covered whole', async () => {
  const line = { kind: 'due', scheduleId: 's1', familyId: 'f1', memberNames: 'Lane Sample', planName: 'Standard', locationId: 'waunakee', dueOn: '2027-01-05', tuitionCents: 7900, creditCents: 16000, feeCents: 0, totalCents: 7900, method: { label: 'Visa ending 1111' }, action: 'charge', openPayments: [] };
  const config = { config: { enabled: false, dryRun: true, declineNotices: false, maxDaysLate: 10, retryDays: [3, 5, 7] }, chargingOn: false, nextRun: { on: '2027-01-05', at: '2027-01-05T12:00:00.000Z' }, schools: [{ locationId: 'waunakee', on: false, paused: false, startOn: null, dayCapCents: null }], canAct: true, canChangeAll: false };
  const page = desk({ '/v1/admin/billing/config': config, '/v1/admin/billing/attention': { items: [], waiting: [] }, '/v1/admin/billing/preview': { on: '2027-01-05', asOf: '2027-01-04T18:00:00Z', gymdeskPaymentsThrough: {}, lines: [line],
    totals: { chargeCount: 1, tuitionCents: 7900, feeCents: 0, totalCents: 7900, readyCount: 0, readyCents: 0, skippedCount: 1, decisionCount: 0, creditCents: 26000, coveredCount: 1 } } }, '#billing-run');
  await page.settle();
  assert.match(page.text(), /\$239\.00 less a \$160\.00 credit/);
  assert.match(page.text(), /Credits take \$260\.00 off\. 1 payment is covered whole, with no charge\./);
});

/** The profile, with the next payment as the server describes it. */
async function due(upcoming: Record<string, unknown>, body: Record<string, unknown>) {
  const page = desk({ [CREDITS]: view(body) }, '#members', upcoming);
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  return page;
}

test('a payment the desk takes by hand never says the credit lowers it, or that it will be charged', async () => {
  const credited = { payments: [pay('2027-01-05', { creditCents: 16000, totalCents: 7900 })], deskCollects: ['waunakee'] };
  const page = await due({ deskCollects: true, gymdeskCollects: false, paidAtDesk: false }, credited);
  assert.match(page.text(), /Take it at the desk\. The credit is not used on a payment taken at the desk\. It waits for the first payment charged here\./);
  assert.doesNotMatch(page.text(), /Will be charged/);
  page.click('uc-add', { 'data-member': MEMBER });
  assert.match(page.text(), /The desk takes some payments by hand at Waunakee\. A credit added here is not used on those\./);
  assert.doesNotMatch(page.text(), /GymDesk still collects/);
  assert.match((await due({}, credited)).text(), /Will be charged \$79\.00/);
});

test('a login that cannot see billing is not shown credits, and the desk does not ask for them', async () => {
  const page = desk({ [CREDITS]: view() }, '#members', {}, { ...ME, canFinance: false, access: { revenue: false, billing: false, pos: true } });
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  assert.match(page.text(), /Upcoming payment/);
  assert.doesNotMatch(page.text(), /Tuition credits/);
  assert.equal(page.paths().some((path: string) => path.startsWith(CREDITS)), false);
});

test('the same-day intro credit has its own line, and one the desk took off is told apart', async () => {
  const intro = { on: '2026-12-24', introOn: '2026-12-24', amountCents: 10000, takenBy: 'crm', locationId: 'waunakee', undone: false };
  const crm = await open({ [CREDITS]: view({ introCredit: intro, credits: [{ ...saved, owner: 'student', dueOn: null, amountCents: 10000, remainingCents: 10000, kind: 'promo', note: 'Same-day intro credit' }], payments: [pay('2027-01-05', { creditCents: 14100, introCents: 10000, totalCents: 9800 }), pay('2027-02-05')] }) });
  assert.match(crm.text(), /Normal price \$239\.00 Same-day intro credit −\$100\.00 Credit −\$41\.00 Will be charged \$98\.00/);
  assert.match(crm.text(), /Lane’s payments \$100\.00 Not used yet · Same-day intro credit .* Cancel this credit/);
  assert.doesNotMatch(crm.text(), /Taken off at the desk/);
  const only = await open({ [CREDITS]: view({ introCredit: intro, payments: [pay('2027-01-05', { creditCents: 10000, introCents: 10000, totalCents: 13900 })] }) });
  assert.doesNotMatch(only.text(), / Credit −/);

  const desk = await open({ [CREDITS]: view({ introCredit: { ...intro, takenBy: 'desk', id: 'intro-1', canCancel: true } }), ['POST ' + CREDITS]: { added: false, charged: false, lowered: [], laterCents: 5000 } });
  assert.match(desk.text(), /Same-day intro credit \$100\.00 Dec 24, 2026 · Taken off at the desk or in GymDesk, not here\./);
  desk.click('uc-add', { 'data-member': MEMBER });
  desk.fields['uc-amount'] = '50';
  desk.fields['uc-reason'] = 'Extra';
  desk.click('uc-next');
  await desk.settle();
  assert.match(desk.text(), /Add a \$50\.00 credit\? Lane already had the \$100\.00 same-day intro credit\./);
});

test('a credit the desk takes off itself is on the payment, until it is paid and after', async () => {
  const hand = { deskCollects: true, gymdeskCollects: false, introCredit: { creditCents: 10000, dueCents: 13900 } };
  // The ledger knows nothing about it: the credits below would say the full price.
  const text = (await due({ ...hand, paidAtDesk: false }, { deskCollects: ['waunakee'] })).text();
  assert.match(text, /Normal price \$239\.00 Same-day intro credit −\$100\.00 Take at the desk \$139\.00 Nobody collects this by itself yet\. Take it at the desk\. /);
  const paid = (await due({ ...hand, paidAtDesk: true }, { deskCollects: ['waunakee'] })).text();
  assert.match(paid, /Same-day intro credit −\$100\.00 Paid at the desk \$139\.00 This payment is already recorded as paid\./);
  assert.doesNotMatch(paid, /Take it at the desk/);
  const part = await open({ [CREDITS]: view({ introCredit: { on: '2026-12-24', introOn: '2026-12-24', amountCents: 10000, takenBy: 'desk', canCancel: true, crmCents: 4100, locationId: 'waunakee', undone: false } }) });
  assert.match(part.text(), /\$59\.00 is taken off at the desk or in GymDesk, not here\. The other \$41\.00 is a credit here\./);
});

test('the profile asks the desk for the same amount the enrollment did', async () => {
  const payments = [pay('2027-01-05', { creditCents: 10000, introCents: 10000, feeCents: 417, totalCents: 14317 })];
  const text = (await due({ deskCollects: true, gymdeskCollects: false, paidAtDesk: false }, { payments, deskCollects: ['waunakee'] })).text();
  assert.match(text, /Normal price \$239\.00 Same-day intro credit −\$100\.00 Take at the desk \$139\.00 Nobody collects this by itself yet\. Take it at the desk\. /);
  assert.doesNotMatch(text, /not used on a payment|Will be charged/);
  const covered = (await due({ deskCollects: true, gymdeskCollects: false, paidAtDesk: false }, { payments: [pay('2027-01-05', { creditCents: 23900, introCents: 10000, totalCents: 0 })], deskCollects: ['waunakee'] })).text();
  assert.match(covered, /Nothing to take \$0\.00 Nobody collects this by itself yet\. (?!Take it)/);
});

test('staff cancel a credit the desk takes off, say why, and are told to take it out of GymDesk', async () => {
  const intro = { id: 'intro-1', on: '2026-12-24', introOn: '2026-12-24', amountCents: 10000, takenBy: 'desk', crmCents: 0, locationId: 'waunakee', undone: false, undoneReason: '', canCancel: true };
  const page = await open({ [CREDITS]: view({ introCredit: intro }), ['POST ' + CREDITS + '/intro-1/cancel']: { creditId: 'intro-1', canceledCents: 10000, deskCents: 10000, charged: false } });
  assert.match(page.text(), /not here\. Cancel this credit/);
  page.click('uc-cancel', { 'data-id': 'intro-1', 'data-member': MEMBER });
  await page.settle();
  assert.match(page.text(), /Why cancel \$100\.00\?/);
  page.click('uc-cancel-save');
  await page.settle();
  assert.match(page.text(), /Say why\./);
  page.fields['uc-why'] = 'Not their first class';
  page.click('uc-cancel-save');
  await page.settle();
  assert.match(page.html() + page.text(), /The credit is canceled\. If \$100\.00 off was set up in GymDesk, take it out there too\./);
  const used = await open({ [CREDITS]: view({ introCredit: { ...intro, canCancel: false } }) });
  assert.match(used.text(), /Already taken off the first payment\./);
  assert.doesNotMatch(used.text(), /Cancel this credit/);
  const gone = await open({ [CREDITS]: view({ introCredit: { ...intro, canCancel: false, undone: true, undoneReason: '<b>Mistake</b>' } }) });
  assert.match(gone.html(), /Canceled: &lt;b&gt;Mistake&lt;\/b&gt;/);
});
