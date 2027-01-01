/** Billing run, Failed payments, Card rescue, and the price on a profile, as the live desk draws them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ADMIN = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true };
const MANAGER = { role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], canFinance: true, access: { revenue: true, billing: true } };
const DESK = { ...MANAGER, canFinance: false, access: { revenue: false, billing: true } };
const NEXT = '2027-01-05';

const config = (over: Record<string, unknown> = {}) => ({
  config: { enabled: false, dryRun: true, declineNotices: false, maxDaysLate: 10, retryDays: [3, 5, 7] }, chargingOn: false, nextRun: { on: NEXT, at: '2027-01-05T12:00:00.000Z' },
  schools: [{ locationId: 'waunakee', on: false, paused: false, startOn: '2027-01-05', dayCapCents: null }, { locationId: 'verona', on: false, paused: false, startOn: null, dayCapCents: null }],
  canAct: true, canChangeAll: true, ...over,
});
const line = (over: Record<string, unknown> = {}) => ({
  kind: 'due', itemId: null, attempt: 0, retryOn: null, scheduleId: 's1', membershipId: 'ms1', familyId: 'f1', memberId: 'm1', memberNames: '<b>Avery</b>', planName: 'Standard',
  locationId: 'waunakee', dueOn: NEXT, tuitionCents: 10000, feeCents: 300, totalCents: 10300, method: { label: 'Visa ending 1111' }, action: 'charge', reason: null, reasonText: null,
  blockedBy: 'school_billing_off', blockedText: 'Automatic billing is off for this school.', nextOn: '2027-02-05', openPayments: [], until: null, ...over,
});
const preview = (over: Record<string, unknown> = {}) => ({
  on: NEXT, asOf: '2027-01-04T18:00:00Z', nextRun: config().nextRun, gymdeskPaymentsThrough: { waunakee: '2027-01-03' }, live: {},
  totals: { chargeCount: 2, tuitionCents: 20000, feeCents: 600, totalCents: 20600, readyCount: 0, readyCents: 0, skippedCount: 1, decisionCount: 0 },
  lines: [line(), line({ scheduleId: 's2', memberNames: 'Blair Sample' }), line({ scheduleId: 's3', familyId: 'f3', memberNames: 'Casey Sample', action: 'skip', reasonText: 'On hold.' })], ...over,
});
const item = (over: Record<string, unknown> = {}) => ({
  id: 'i1', scheduleId: 's9', membershipId: 'ms9', familyId: 'f9', memberId: 'm9', memberNames: 'Devon Sample', planName: 'Standard', locationId: 'waunakee', dueOn: '2027-01-02',
  tuitionCents: 10000, feeCents: 300, totalCents: 10300, status: 'declined', reasonText: 'Declined.', attempt: 3, retryOn: null, needsStaff: true, methodLabel: 'Visa ending 2222',
  invoiceNumber: 'rb123', note: null, openPayments: [], chargeNow: { totalCents: 10300, tuitionCents: 10000, feeCents: 300, methodLabel: 'Visa ending 2222' }, canQueue: true, ...over,
});

type Sent = Array<{ path: string; body: any }>;
function desk(hash: string, replies: Record<string, unknown>, me: unknown = ADMIN) {
  const sent: Sent = [];
  const page = bootDesk(hash, (path, body) => {
    if (body) sent.push({ path, body });
    if (path === '/v1/me') return { status: 200, body: me };
    const reply = body && replies['POST ' + path] !== undefined ? replies['POST ' + path] : replies[path];
    if (typeof reply === 'function') return reply(body);
    if (reply && typeof reply === 'object' && 'status' in reply && 'body' in reply) return reply as Reply;
    return { status: 200, body: reply ?? {} };
  });
  return { ...page, sent, text: () => page.html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') };
}
const B = '/v1/admin/billing/';
const refused = (code: string, message: string, status = 409): Reply => ({ status, body: { error: { code, message } } });
const all = (over: Record<string, unknown> = {}) => ({ [B + 'config']: config(), [B + 'preview']: preview(), [B + 'attention']: { chargingOn: false, items: [], waiting: [] }, [B + 'membership-changes']: { changes: [] }, [B + 'runs']: { runs: [], stopped: [] }, ...over });

test('the page says billing is off, who would be charged by family, and why the rest wait', async () => {
  const page = desk('#billing-run', all());
  await page.settle();
  assert.match(page.html(), /data-view="run" aria-pressed="true">Billing run/);
  assert.match(page.text(), /Automatic billing is off\. Nobody is charged by itself/);
  assert.match(page.text(), /Cancellations come by email\. Enter each one here or the family is still charged\. Older website requests are on the classic dashboard\./);
  assert.match(page.text(), /Would be charged 2 Total \$206\.00/);
  assert.doesNotMatch(page.html(), /&lt;b&gt;Avery/, 'the families are under Show who');
  page.click('br-fold', { 'data-id': 'who' });
  assert.match(page.html(), /&lt;b&gt;Avery/);
  assert.doesNotMatch(page.html(), /<b>Avery/);
  assert.match(page.text(), /Family total \$206\.00/);
  assert.match(page.text(), /None of these will be charged as things are now\. Waunakee: Automatic billing is off for this school/);
  assert.match(page.text(), /On hold\. \(1\)/);
  assert.doesNotMatch(page.text(), /Casey/, 'the names are under the reason');
  page.click('br-fold', { 'data-id': 'skip:On hold.' });
  assert.match(page.text(), /Casey Sample/);
  assert.doesNotMatch(page.html(), /data-kind="run"/);
  assert.match(page.text(), /Nothing is waiting for you/);
  assert.deepEqual([page.count(B + 'preview'), page.count(B + 'config'), page.count(B + 'preflight'), page.count(B + 'runs')], [1, 1, 0, 1]);
  assert.doesNotMatch(page.text(), /_ENABLED|sandbox|dry run|dry_run/i);
});

test('a refused page asks once and offers another try', async () => {
  const page = desk('#billing-run', { [B + 'config']: refused('forbidden', 'You cannot open this.', 403) });
  await page.settle();
  assert.match(page.text(), /You cannot open this\. Try again/);
  assert.equal(page.count(B + 'config'), 1);
  page.click('br-again', { 'data-name': 'config' });
  await page.settle();
  assert.equal(page.count(B + 'config'), 2);
});

test('front desk logins do not get the page, and a manager sees it without buttons that act', async () => {
  const front = desk('#billing', {}, DESK);
  await front.settle();
  assert.doesNotMatch(front.html(), /data-view="run"/);
  const page = desk('#billing-run', all({
    [B + 'config']: config({ canAct: false, canChangeAll: false, schools: config().schools.slice(0, 1) }),
    [B + 'attention']: { chargingOn: true, items: [item()], waiting: [] },
  }), MANAGER);
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  assert.match(page.text(), /Devon Sample/);
  assert.match(page.text(), /Only an owner of every school can charge or close these/);
  assert.doesNotMatch(page.html(), /data-act="br-(ask|off|save-main|save-school|go)"/);
});

const FIRST = { chargeCount: 2, tuitionCents: 20000, feeCents: 600, totalCents: 20600, schools: [{ locationId: 'waunakee', on: NEXT, chargeCount: 2, totalCents: 20600, gymdeskOld: false, problem: null, problemText: null }], lines: [line(), line({ scheduleId: 's2' })] };

test('turning a school on shows the first run and needs its total typed', async () => {
  let answer: any = refused('preview_changed', 'The first run changed since you looked. Check it again. Nothing was changed.');
  const page = desk('#billing-run', all({ [B + 'first-run']: FIRST, ['POST ' + B + 'config']: () => answer }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  page.fields['br-start-waunakee'] = '2027-01-05';
  page.fields['br-cap-waunakee'] = '500';
  page.click('br-ask', { 'data-kind': 'start', 'data-id': 'waunakee' });
  assert.match(page.text(), /Working out the first run/);
  assert.doesNotMatch(page.html(), /data-act="br-go"/);
  await page.settle();
  assert.match(page.text(), /The first run would charge 2 payments, \$206\.00 in all/);
  page.fields['br-total'] = '200';
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /Type the total shown above: 206\.00/);
  assert.equal(page.sent.length, 0);
  page.fields['br-total'] = '$206.00';
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.body), [{ confirm: true, expectedCount: 2, expectedCents: 20600, schools: [{ locationId: 'waunakee', on: true, startOn: '2027-01-05', dayCapCents: 50000 }] }]);
  assert.match(page.text(), /The first run changed since you looked/);
  assert.equal(page.count(B + 'first-run'), 2, 'the new list is loaded');
  assert.doesNotMatch(page.text(), /is turned on/);
  answer = { status: 200, body: config({ schools: [{ ...config().schools[0], on: true }] }) };
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /Waunakee is turned on\. Nobody is charged while automatic billing is off/);
});

test('a school with a problem cannot be turned on, and the main switch sends both settings', async () => {
  const stuck = { ...FIRST, schools: [{ ...FIRST.schools[0], problem: 'school_paused', problemText: 'Billing is paused for this school.' }] };
  const page = desk('#billing-run', all({ [B + 'first-run']: () => ({ status: 200, body: stuck }), ['POST ' + B + 'config']: config({ chargingOn: true }) }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  page.fields['br-start-waunakee'] = '2027-01-05';
  page.click('br-ask', { 'data-kind': 'start', 'data-id': 'waunakee' });
  await page.settle();
  assert.match(page.text(), /Billing is paused for this school/);
  assert.doesNotMatch(page.html(), /data-act="br-go"/);
  page.click('br-close');
  page.click('br-ask', { 'data-kind': 'start', 'data-id': '' });
  await page.settle();
  page.fields['br-total'] = '206';
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.body), [{ confirm: true, expectedCount: 2, expectedCents: 20600, enabled: true, dryRun: false }]);
  page.click('br-off', { 'data-id': '' });
  await page.settle();
  assert.deepEqual(page.sent[1].body, { enabled: false });
});

test('a paused school says the register is stopped too, and an owner can start payments again', async () => {
  const paused = config({ chargingOn: true, schools: [{ ...config().schools[0], on: true, paused: true }, config().schools[1]] });
  const page = desk('#billing-run', all({ [B + 'config']: paused, ['POST ' + B + 'config']: config({ chargingOn: true }) }));
  await page.settle();
  assert.match(page.text(), /Payments are paused at Waunakee\. No card or bank payment goes through there, by itself or at the register/);
  page.click('br-fold', { 'data-id': 'settings' });
  assert.match(page.text(), /Waunakee\s+Monthly tuition by itself\s+On .*All card and bank payments, the register too\s+Paused/);
  assert.match(page.text(), /Verona\s+Monthly tuition by itself\s+Off .*Not paused/);
  page.click('br-ask', { 'data-kind': 'unpause', 'data-id': 'waunakee' });
  assert.match(page.text(), /Monthly tuition is on here, so the next morning run charges what is due/);
  assert.equal(page.sent.length, 0);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.body), [{ schools: [{ locationId: 'waunakee', paused: false }] }]);
  assert.match(page.text(), /Payments are on again at Waunakee/);
  assert.doesNotMatch(page.text(), /Payments are paused at/);
  page.click('br-ask', { 'data-kind': 'pause', 'data-id': 'verona' });
  assert.match(page.text(), /That covers the register, one-off charges, and monthly tuition/);
});

test('saving a school that is off sends its date and limit, and a new date on one that is on needs the total', async () => {
  const on = config({ schools: [{ locationId: 'waunakee', on: true, paused: false, startOn: '2027-01-05', dayCapCents: null }, config().schools[1]] });
  const page = desk('#billing-run', all({ [B + 'config']: on, [B + 'first-run']: FIRST, ['POST ' + B + 'config']: on }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  page.fields['br-start-verona'] = '2027-02-01';
  page.fields['br-cap-verona'] = '-4';
  page.click('br-save-school', { 'data-id': 'verona' });
  assert.equal(page.sent.length, 0);
  page.fields['br-cap-verona'] = '';
  page.click('br-save-school', { 'data-id': 'verona' });
  await page.settle();
  assert.deepEqual(page.sent[0].body, { schools: [{ locationId: 'verona', startOn: '2027-02-01', dayCapCents: null }] });
  page.fields['br-start-waunakee'] = '2027-01-20';
  page.click('br-save-school', { 'data-id': 'waunakee' });
  await page.settle();
  assert.equal(page.sent.length, 1);
  assert.match(page.text(), /New start date for Waunakee/);
});

test('when today still has payments left, the day picker opens on today and the charge button is there', async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const page = desk('#billing-run', all({
    [B + 'config']: config({ chargingOn: true, nextRun: { on: '2027-01-06', at: '2027-01-06T12:00:00.000Z' }, schools: [{ locationId: 'waunakee', on: true, paused: false, startOn: today, dayCapCents: null }] }),
    [B + 'preview']: preview({ on: today, totals: { ...preview().totals, readyCount: 3, readyCents: 30900 } }),
    [B + 'runs']: { runs: [], stopped: [], today: { runDate: today, continuing: true, leftoverCount: 3, chargedCount: 10, chargedCents: 100000, declinedCount: 1, going: false, finishedAt: null, runIds: [], schools: {} } },
  }));
  await page.settle();
  await page.settle();
  assert.match(page.html(), new RegExp('id="br-day"[^>]*value="' + today + '"'));
  assert.match(page.html(), /data-kind="run"/);
  assert.match(page.text(), /Charge 3 payments now/);
});

test('a charge that answers before it finishes shows progress, then the paid and declined counts', async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  let polls = 0;
  const page = desk('#billing-run', all({
    [B + 'config']: config({ chargingOn: true, nextRun: { on: today, at: today + 'T12:00:00.000Z' }, schools: config().schools.slice(0, 1) }),
    [B + 'preview']: preview({ on: today, totals: { ...preview().totals, readyCount: 2, readyCents: 20600 } }),
    ['POST ' + B + 'run']: { status: 202, body: { id: 'run-1', running: true, chargedCount: 0, declinedCount: 0, leftoverCount: 2, mode: 'live' } },
    [B + 'runs/run-1']: () => {
      polls += 1;
      return { status: 200, body: { id: 'run-1', running: false, finishedAt: today + 'T12:05:00Z', chargedCount: 1, chargedCents: 10300, declinedCount: 1, leftoverCount: 0, mode: 'live', lines: [], stops: [], errorSummary: null } };
    },
  }));
  await page.settle();
  page.click('br-ask', { 'data-kind': 'run' });
  page.click('br-go');
  await page.settle();
  assert.equal(polls, 1);
  assert.match(page.text(), /1 payment charged, \$103\.00 · 1 declined/);
  assert.doesNotMatch(page.text(), /No answer came back/);
});

test('charging now names one school and the count and total that were shown', async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const live = { [B + 'config']: config({ chargingOn: true, nextRun: { on: today, at: today + 'T12:00:00.000Z' } }), [B + 'preview']: preview({ on: today, totals: { ...preview().totals, readyCount: 2, readyCents: 20600 } }) };
  const every = desk('#billing-run', all(live));
  await every.settle();
  assert.match(every.text(), /To charge these now, pick one school at the top/);
  assert.doesNotMatch(every.html(), /data-kind="run"/);

  let answer: any = refused('preview_changed', 'The list changed since you looked. Check it again. Nothing was charged.');
  const page = desk('#billing-run', all({ ...live, [B + 'config']: config({ ...(live[B + 'config'] as object), schools: config().schools.slice(0, 1) }), ['POST ' + B + 'run']: () => answer }));
  await page.settle();
  page.click('br-ask', { 'data-kind': 'run' });
  assert.match(page.text(), /Waunakee: 2 payments, \$206\.00/);
  assert.equal(page.sent.length, 0, 'asking sends nothing');
  page.click('br-go');
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.body), [{ dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 2, expectedCents: 20600 }]);
  assert.match(page.text(), /Nothing was charged/);
  answer = { status: 502, body: null };
  page.click('br-close');
  page.click('br-ask', { 'data-kind': 'run' });
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /No answer came back\. Some cards may have been charged/);
  assert.doesNotMatch(page.html(), /data-act="br-go"/, 'no second press');
});

test('a bill is charged, closed, and answered with exactly what the person saw', async () => {
  const unclear = item({ id: 'i2', status: 'unconfirmed', reasonText: 'No clear answer came back.', chargeNow: null, memberNames: 'Emery Sample' });
  const waiting = line({ scheduleId: 's5', memberNames: 'Finley Sample', action: 'decide', reason: 'partial_payment', reasonText: 'The family paid part of what is due.', blockedBy: null, chargeNow: null, openPayments: [{ source: 'gymdesk', ref: 'p7', cents: 4000, on: '2027-01-01' }] });
  const twins = line({ scheduleId: 's6', memberNames: 'Gray Sample', action: 'decide', reason: 'two_schedules', reasonText: 'Two schedules.', chargeNow: null });
  const page = desk('#billing-run', all({
    [B + 'attention']: { chargingOn: true, items: [item(), unclear], waiting: [waiting, twins] },
    ['POST ' + B + 'items/i1/retry']: { status: 'declined', message: 'The payment was declined. Nothing was charged.' },
  }));
  await page.settle();
  const open = (kind: string, id: string, tried = '1') => page.click('br-ask', { 'data-kind': kind, 'data-id': id, 'data-tried': tried, 'data-due': NEXT });
  open('charge', 'i1');
  assert.match(page.text(), /Charge \$103\.00 to Visa ending 2222\?/);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: B + 'items/i1/retry', body: { action: 'charge_now', confirm: true, expectedCents: 10300, expectedMethod: 'Visa ending 2222' } });
  assert.match(page.text(), /The payment was declined\. Nothing was charged/);
  page.click('br-close');

  open('waive', 'i1');
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /Add a short note first/);
  assert.equal(page.sent.length, 0);
  page.fields['br-note'] = 'Moved away';
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: B + 'items/i1/resolve', body: { action: 'waive', note: 'Moved away' } });

  assert.doesNotMatch(page.html(), /data-kind="(charge|waive|paid)" data-id="i2"/, 'an unclear charge is answered first');
  open('went_through', 'i2');
  page.fields['br-txn'] = '40050000009';
  delete page.fields['br-note'];
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: B + 'items/i2/resolve', body: { action: 'went_through', transactionId: '40050000009' } });

  open('paid', 's5', '');
  assert.match(page.html(), /value="gymdesk:p7"/);
  page.fields['br-note'] = 'Paid in GymDesk';
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /Pick the payment, or None of these/);
  assert.equal(page.sent.length, 0);
  page.fields['br-payment'] = 'gymdesk:p7';
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: B + 'schedules/s5/decide', body: { action: 'paid', dueOn: NEXT, note: 'Paid in GymDesk', payment: 'gymdesk:p7' } });
  assert.match(page.html(), /data-kind="stop_duplicate" data-id="s6"/);
  assert.doesNotMatch(page.html(), /data-kind="(paid|waive|move_to)" data-id="s6"/);
});

const payment = (over: Record<string, unknown> = {}) => ({ id: 'i1', kind: 'bill', memberId: 'm1', familyId: 'f1', memberName: '<i>Harper</i>', locationId: 'waunakee', planName: 'Standard', dueOn: '2027-01-02', amountCents: 10300, reason: 'Declined.', attempt: 3, nextText: 'Not tried again by itself', note: null, canRetry: true, ...over });
const FAILED = '/v1/billing/failed-payments';

test('a plan GymDesk replaced is one question for the student, and one press bills the right plan', async () => {
  const plan = (over: Record<string, unknown>) => ({ scheduleId: 'p1', planName: 'Standard', amountCents: 10000, nextBillOn: '2027-02-05', goneSince: '2027-01-10', since: '2026-12-01', ...over });
  const pick = (over: Record<string, unknown> = {}) => ({ gymdeskMemberId: '1', memberId: 'm7', memberNames: '<b>Avery</b>', familyId: 'f7', locationId: 'waunakee', keepsId: 'p1', simple: true,
    plans: [plan({}), plan({ scheduleId: 'p2', planName: 'Standard 2027', amountCents: 11000, goneSince: null })], ...over });
  const waiting = ['p1', 'p2'].map(id => line({ scheduleId: id, action: 'decide', reason: 'plan_replaced', reasonText: 'Old words.' }));
  const replies = (row: unknown) => all({ [B + 'attention']: { chargingOn: true, items: [], waiting, plansToPick: [row] },
    ['POST ' + B + 'schedules/p2/decide']: { status: 'picked', planName: 'Standard 2027', nextBillOn: '2027-02-05', charged: false } });
  const page = desk('#billing-run', replies(pick()));
  await page.settle();
  assert.match(page.text(), /Which plan is right\? GymDesk changed this student’s plan\. Nobody is billed for either one until you pick\./);
  assert.match(page.text(), /Not in GymDesk since [A-Za-z, ]*Jan 10[, 0-9]* · next bill [A-Za-z, ]*Feb 5/);
  assert.match(page.html(), /&lt;b&gt;Avery/);
  assert.doesNotMatch(page.text(), /Old words/, 'not asked again for each plan');
  page.click('br-ask', { 'data-kind': 'use_plan', 'data-pick': '1', 'data-id': 'p2' });
  assert.match(page.text(), /billed \$110\.00 for Standard 2027\. The next bill is [A-Za-z, ]*Feb 5[, 0-9]*\. Standard is stopped here\..* Nothing is charged now\./);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: B + 'schedules/p2/decide', body: { action: 'use_plan' } });

  const closer = desk('#billing-run', replies(pick({ simple: false })));
  await closer.settle();
  assert.doesNotMatch(closer.html(), /data-kind="use_plan"/);
  assert.match(closer.html(), /data-kind="stop_duplicate" data-pick="1" data-id="p1"/);
  const manager = desk('#billing-run', { ...replies(pick()), [B + 'config']: config({ canAct: false }) }, MANAGER);
  await manager.settle();
  assert.match(manager.text(), /until an owner picks/);
  assert.doesNotMatch(manager.html(), /data-pick="1"/);
});

test('a student with two plans can be answered once, from the bill', async () => {
  const waiting = line({ scheduleId: 's7', memberNames: 'Harper Sample', planName: 'Standard', action: 'decide', reason: 'second_plan', reasonText: 'This student is billed for two plans.', blockedBy: null,
    chargeNow: null, openPayments: [], otherPlans: [{ scheduleId: 's8', planName: 'Tiger Leaders' }] });
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [], waiting: [waiting] }, ['POST ' + B + 'schedules/s7/decide']: { status: 'both_right' } }));
  await page.settle();
  assert.match(page.text(), /The other plan is Tiger Leaders\. If one is wrong, open the profile and cancel it/);
  page.click('br-ask', { 'data-kind': 'both_right', 'data-id': 's7', 'data-tried': '', 'data-due': NEXT });
  assert.match(page.text(), /Standard and Tiger Leaders The student is billed for both from now on/);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: B + 'schedules/s7/decide', body: { action: 'both_right', dueOn: NEXT } });
});

test('Failed payments opened by link loads real rows once and repeats what the server said', async () => {
  const page = desk('#failed-payments', {
    [FAILED]: { payments: [payment(), payment({ id: 'o1', kind: 'old', memberName: 'Indigo Sample', familyId: 'f2', memberId: 'm2', canRetry: false })], expired: [{ familyId: 'f3', memberId: 'm3', memberName: 'Jules Sample', locationId: 'waunakee' }], chargingOn: false, unclearCount: 0, families: 3 },
    ['POST ' + FAILED + '/i1/retry']: { queued: true, billingEnabled: false, message: 'Automatic billing is off at this school, so this will not be tried until it is turned on.' },
  }, DESK);
  await page.settle();
  assert.equal(page.count(FAILED), 1);
  assert.match(page.html(), /&lt;i&gt;Harper/);
  assert.match(page.text(), /Automatic billing is off, so nothing is tried again by itself/);
  assert.match(page.text(), /Declined \(2\) .*Indigo Sample.*Card expired \(1\) .*Jules Sample/);
  assert.doesNotMatch(page.text(), /Practice list|sample names|Quinn Sample|SAMPLE-INV/);
  assert.equal((page.html().match(/data-act="fp-retry"/g) || []).length, 1, 'an old failure has no retry button');
  page.click('fp-retry', { 'data-id': 'i1' });
  await page.settle();
  assert.match(page.text(), /this will not be tried until it is turned on/);
  assert.equal(page.count(FAILED), 2);
});

test('Payments to fix lets an owner charge a declined bill now, with the Billing run question and its request', async () => {
  const offer = { totalCents: 10300, tuitionCents: 10000, creditCents: 0, feeCents: 300, methodLabel: 'Visa ending 2222' };
  // A retry is already scheduled, so "Try again with the next run" is not offered. The charge still is.
  const waits = payment({ canRetry: false, nextText: 'Next try Jan 5', reason: 'This transaction has been declined.', chargeNow: offer, gymdeskShows: null, gymdeskPaid: [] });
  const theirs = payment({ id: 'i3', memberName: 'Lane Sample', familyId: 'f4', memberId: 'm4', chargeNow: offer, gymdeskShows: { rows: [{ ref: 'g1', status: 'pending', cents: 10000, on: '2027-01-02' }] }, gymdeskPaid: [] });
  let list = [waits, theirs, payment({ id: 'i4', memberName: 'Noor Sample', familyId: 'f5', memberId: 'm5' })];
  const page = desk('#failed-payments', {
    [FAILED]: () => ({ status: 200, body: { payments: list, expired: [], chargingOn: true, unclearCount: 0 } }),
    ['POST ' + B + 'items/i1/retry']: () => { list = list.slice(1); return { status: 200, body: { status: 'charged', message: 'The payment went through.' } }; },
    ['POST ' + B + 'items/i3/retry']: refused('gymdesk_pending', 'GymDesk shows a payment for this bill. Nothing was charged.'),
  });
  await page.settle();
  assert.match(page.html(), /class="big primary" data-act="fp-charge" data-id="i1"[^>]*>Charge \$103\.00 now</);
  assert.match(page.html(), /class="big" data-act="fp-charge" data-id="i3"[^>]*>Charge it here, \$103\.00</);
  assert.doesNotMatch(page.html(), /data-act="fp-charge" data-id="i4"/, 'no offer from the server, no button');
  assert.doesNotMatch(page.html(), /data-act="fp-retry" data-id="i1"/);
  assert.equal(page.sent.length, 0);

  page.click('fp-charge', { 'data-id': 'i1' });
  assert.match(page.text(), /Charge this bill now\?.*Charge \$103\.00 to Visa ending 2222\?.*\$100\.00 \+ \$3\.00 card fee/);
  assert.equal(page.sent.length, 0, 'nothing is sent before the person says yes');
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: B + 'items/i1/retry', body: { action: 'charge_now', confirm: true, expectedCents: 10300, expectedMethod: 'Visa ending 2222' } });
  assert.match(page.text(), /The payment went through\./);
  assert.doesNotMatch(page.html(), /data-act="br-go"/, 'no second press');
  page.click('br-close');
  await page.settle();
  assert.equal(page.count(FAILED), 2, 'the list is asked for again');
  assert.doesNotMatch(page.html(), /data-id="i1"/, 'the charged bill is gone');

  // What GymDesk showed goes back with the charge, and a refusal is said as the server said it.
  page.click('fp-charge', { 'data-id': 'i3' });
  assert.match(page.text(), /If GymDesk collects it too, the family pays twice/);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop()!.body.gymdeskSeen, [{ ref: 'g1', status: 'pending' }]);
  assert.match(page.text(), /GymDesk shows a payment for this bill\. Nothing was charged\./);
});

test('a refused failed payments list asks once and shows no sample names', async () => {
  const page = desk('#failed-payments', { [FAILED]: refused('forbidden', 'Not allowed.', 403) });
  await page.settle();
  assert.equal(page.count(FAILED), 1);
  assert.match(page.text(), /Not allowed\. Try again/);
  assert.doesNotMatch(page.text(), /Quinn|Blake|No failed payments/);
});

test('the old Card rescue link opens Payments to fix. It shows this login\'s schools, hides Send when nothing can be sent, and asks before marking paid', async () => {
  const row = { id: 'r1', memberId: 'm1', memberName: 'Kai Sample', locationId: 'waunakee', schoolName: 'Waunakee', amountCents: 10300, declinedOn: '2027-01-02', declineReason: 'Declined', retryLabel: 'Not tried again by itself', canRetry: false, linkSent: false, linkOpened: false, cardUpdatedAt: null };
  const RESCUE = '/v1/billing/card-rescue';
  const page = desk('#card-rescue', {
    [FAILED]: { payments: [payment({ memberName: 'Kai Sample', canRetry: false })], expired: [], chargingOn: true, unclearCount: 0 },
    [RESCUE]: { cases: [row], schools: [{ id: 'waunakee', name: 'Waunakee' }], canSaveCard: true, canSend: false },
    ['POST ' + RESCUE + '/r1/link']: { link: { url: 'https://example.test/card?t=1' } }, ['POST ' + RESCUE + '/r1/resolve']: { resolved: true, paid: true },
  }, DESK);
  await page.settle();
  assert.match(page.text(), /Kai Sample/);
  assert.doesNotMatch(page.html(), /data-act="fp-send"|data-act="fp-rescue-retry"/);
  assert.doesNotMatch(page.text(), /Verona|DeForest|Riley Sample|flags/);
  page.click('fp-link', { 'data-id': 'r1' });
  await page.settle();
  assert.match(page.html(), /value="https:\/\/example\.test\/card\?t=1"/);
  assert.doesNotMatch(page.html(), /data-act="fp-(paid|resolve)"/, 'these two are under More');
  page.click('fp-more', { 'data-id': 'i1' });
  assert.match(page.html(), /data-act="fp-paid"[^]*data-act="fp-resolve"/);
  page.click('fp-paid', { 'data-id': 'r1' });
  assert.match(page.text(), /Was this really paid\?/);
  assert.equal(page.sent.length, 1);
  page.click('fp-paid-yes', { 'data-id': 'r1' });
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: RESCUE + '/r1/resolve', body: { paid: true } });
});

test('the Today tile counts what the server counted, and a dash when it did not answer', async () => {
  const today = (failedPayments: number | null, over: Record<string, unknown> = {}) => ({ '/v1/desk/today': { source: 'crm', live: true, failedPayments, ...over } });
  // Never tried, and tried and refused, are not the same thing to say to a family.
  const page = desk('#today', today(6, { failedDeclined: 2, failedExpired: 1 }));
  await page.settle();
  assert.match(page.html(), /href="#failed-payments"><span>Tuition to look at<\/span><strong>6</);
  assert.match(page.text(), /2 families have a payment that did not go through Open the list and call them/);
  assert.match(page.text(), /1 family has only expired cards Open the list and ask for a new card/);
  assert.match(page.text(), /3 families have a tuition payment that needs a look Open the list before you call anybody/);
  const wait = desk('#today', today(4, { failedDeclined: 0, failedExpired: 0 }));
  await wait.settle();
  assert.match(wait.text(), /4 families have a tuition payment that needs a look/);
  assert.doesNotMatch(wait.text(), /did not go through|call them/);
  // A server that does not say how many were tried.
  const older = desk('#today', today(4));
  await older.settle();
  assert.match(older.text(), /4 families have a tuition payment that needs a look/);
  assert.doesNotMatch(older.text(), /did not go through/);
  const none = desk('#today', today(null));
  await none.settle();
  assert.match(none.html(), /<span>Tuition to look at<\/span><strong>—</);
  assert.match(none.text(), /Tuition to look at could not be counted/);
  assert.doesNotMatch(none.text(), /Nothing is waiting/);
  const hidden = desk('#today', { '/v1/desk/today': { source: 'crm', live: true } });
  await hidden.settle();
  assert.doesNotMatch(hidden.text(), /Tuition to look at/, 'a login without billing access is not shown the count');
});

const MEMBER = '00000000-0000-4000-8000-000000000001';
const upcoming = { amountCents: 10800, nextBillOn: NEXT, planName: 'Standard', membershipStatus: 'active', scheduleId: 's1', canChangePrice: true, gymdeskCollects: true, onlyNext: null };
const profile = (over: Record<string, unknown> = {}) => ({
  '/v1/members': { members: [{ id: MEMBER, firstName: 'Lane', lastName: 'Sample', locationId: 'waunakee', status: 'active' }] },
  ['/v1/desk/members/' + MEMBER]: { memberId: MEMBER, upcoming: { ...upcoming, ...over }, payments: [], attendance: [] },
});

test('a price on a profile changes only when the server saved it', async () => {
  const PRICE = B + 'schedules/s1/price';
  let answer: any = refused('changed', 'The price changed since you looked. Nothing was changed here.');
  const page = desk('#members', { ...profile(), ['POST ' + PRICE]: () => answer });
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  assert.match(page.text(), /Upcoming payment Standard · due Jan 5, 2027 \$108\.00/);
  assert.doesNotMatch(page.text(), /Charges stay off|Draft amount|Upcoming draft/);
  page.click('up-edit', { 'data-id': MEMBER });
  page.fields['up-amount'] = '90';
  page.fields['up-reason'] = '';
  page.click('up-next');
  assert.match(page.text(), /Say why the price changes/);
  page.fields['up-reason'] = 'Agreed at the desk';
  page.click('up-next');
  assert.match(page.text(), /Change \$108\.00 to \$90\.00 from the Jan 5, 2027 payment on\?/);
  assert.match(page.text(), /Change the price in GymDesk too/);
  assert.equal(page.sent.length, 0);
  page.click('up-save');
  await page.settle();
  assert.deepEqual(page.sent.pop(), { path: PRICE, body: { amountCents: 9000, expectedCents: 10800, reason: 'Agreed at the desk', confirm: true } });
  assert.match(page.text(), /The price changed since you looked/);
  assert.doesNotMatch(page.text(), /new price is saved/);
  answer = { status: 200, body: { amountCents: 9000, nextBillOn: NEXT, gymdeskCollects: true, charged: false } };
  page.click('up-save');
  await page.settle();
  assert.match(page.text(), /The new price is saved\. Nothing was charged/);
});

test('a price already set to change later is shown, and a change asks what happens to it', async () => {
  const PRICE = B + 'schedules/s1/price';
  const page = desk('#members', { ...profile({ amountCents: 7900, later: { on: '2027-02-01', cents: 23900 } }), ['POST ' + PRICE]: { amountCents: 8900, nextBillOn: NEXT, later: { on: '2027-02-01', cents: 23900 }, gymdeskCollects: false } });
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  assert.match(page.text(), /The price changes to \$239\.00 on Feb 1, 2027\./);
  page.click('up-edit', { 'data-id': MEMBER });
  page.fields['up-amount'] = '89';
  page.fields['up-reason'] = 'Agreed';
  page.fields['up-later'] = 'drop';
  page.click('up-next');
  assert.match(page.text(), /The change to \$239\.00 on Feb 1, 2027 is canceled/);
  page.click('up-edit', { 'data-id': MEMBER });
  page.fields['up-later'] = 'keep';
  page.click('up-next');
  assert.match(page.text(), /new price until Feb 1, 2027, then \$239\.00 as already planned/);
  page.click('up-save');
  await page.settle();
  assert.equal(page.sent.pop()!.body.keepLater, true);
});

test('nobody is offered a price change that would not reach the bill', async () => {
  for (const [over, shows] of [[{ canChangePrice: false }, /\$108\.00/], [{ scheduleId: undefined, noBill: 'none' }, /No automatic payment is set up/],
    [{ scheduleId: undefined, noBill: 'two_schedules' }, /two billing schedules\. Neither is charged here until an owner stops one/], [{ scheduleId: undefined, noBill: 'plan_replaced' }, /there are two here\. Neither is charged until an owner picks the right one/], [{ scheduleId: undefined, noBill: 'unavailable' }, /The next payment did not load/], [{ membershipStatus: 'hold' }, /On hold, so it is not billed/]] as const) {
    const page = desk('#members', profile(over));
    await page.settle();
    page.click('open', { 'data-id': MEMBER });
    await page.settle();
    assert.match(page.text(), shows);
    if (!('membershipStatus' in over)) assert.doesNotMatch(page.html(), /data-act="up-edit"/);
  }
});

test('the confirm step says when a one-time change comes before the new price', async () => {
  const page = desk('#members', profile({ onlyNext: { skip: false, amountCents: 4000, dueOn: null } }));
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  page.click('up-edit', { 'data-id': MEMBER });
  page.fields['up-amount'] = '90';
  page.fields['up-reason'] = 'Agreed';
  page.click('up-next');
  assert.match(page.text(), /Change \$108\.00 to \$90\.00 after the Jan 5, 2027 payment\?/);
  assert.match(page.text(), /The next payment only: \$40\.00\. The new price starts with the payment after it/);
});

test('when no answer comes back the page never says nothing was saved, and loads the settings again', async () => {
  const lost = [{ status: 502, body: null }, { status: 0, body: null }];
  for (const answer of lost) {
    let now = config();
    const page = desk('#billing-run', all({
      [B + 'config']: () => ({ status: 200, body: now }), [B + 'first-run']: FIRST, ['POST ' + B + 'config']: () => answer,
      [B + 'attention']: { chargingOn: true, items: [item()], waiting: [] }, ['POST ' + B + 'items/i1/resolve']: () => answer,
    }));
    await page.settle();
    page.click('br-fold', { 'data-id': 'settings' });
    page.click('br-ask', { 'data-kind': 'start', 'data-id': '' });
    await page.settle();
    page.fields['br-total'] = '206';
    now = config({ chargingOn: true, config: { ...config().config, enabled: true, dryRun: false }, schools: [{ ...config().schools[0], on: true }] });
    page.click('br-go');
    await page.settle();
    assert.match(page.text(), /No answer came back\. Check this page to see what was saved/);
    assert.doesNotMatch(page.text(), /was not saved|Automatic billing is off\. /);
    assert.match(page.text(), /Automatic billing is on for Waunakee/);
    assert.doesNotMatch(page.html(), /data-act="br-go"/);
    page.click('br-close');

    page.click('br-ask', { 'data-kind': 'did_not', 'data-id': 'i1', 'data-tried': '1' });
    const loads = page.count(B + 'attention');
    page.click('br-go');
    await page.settle();
    assert.match(page.text(), /No answer came back/);
    assert.equal(page.count(B + 'attention'), loads + 1);
    page.click('br-close');

    for (const press of [() => page.click('br-off', { 'data-id': '' }), () => page.click('br-save-main')]) {
      const before = page.count(B + 'config');
      press();
      await page.settle();
      assert.match(page.text(), /No answer came back/);
      assert.doesNotMatch(page.text(), /was not saved|is turned off\./);
      assert.equal(page.count(B + 'config'), before + 2, 'sent, then loaded again');
    }
  }
});

test('billing can be turned off while a manual run is still going', async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const on = config({ chargingOn: true, schools: config().schools.slice(0, 1) });
  let finish: (reply: Reply) => void = () => {};
  const page = desk('#billing-run', all({
    [B + 'config']: on, [B + 'preview']: preview({ on: today, totals: { ...preview().totals, readyCount: 2, readyCents: 20600 } }),
    ['POST ' + B + 'run']: () => new Promise<Reply>(resolve => { finish = resolve; }), ['POST ' + B + 'config']: config({ schools: on.schools }),
  }));
  await page.settle();
  page.click('br-ask', { 'data-kind': 'run' });
  assert.doesNotMatch(page.html(), /Stop, and turn off/);
  page.click('br-go');
  await page.settle();
  assert.match(page.html(), /data-act="br-off" data-id="">Stop, and turn off automatic billing/);
  page.click('br-off', { 'data-id': '' });
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.path), [B + 'run', B + 'config']);
  assert.deepEqual(page.sent[1].body, { enabled: false });
  assert.match(page.text(), /turned off\. A run that is going stops after the card it is on/);
  assert.doesNotMatch(page.html(), /Stop, and turn off/);
  finish({ status: 200, body: { mode: 'live', chargedCount: 1, chargedCents: 10300, leftoverCount: 1 } });
  await page.settle();
  assert.match(page.text(), /1 payment charged, \$103\.00 · 1 left for the next run/);
  assert.match(page.text(), /Automatic billing is off/);
});

test('only the oldest open bill of a member has buttons, and they answer that bill', async () => {
  const bill = (dueOn: string, cents: number) => line({ scheduleId: 's7', dueOn, totalCents: cents, action: 'decide', reason: 'before_start', reasonText: 'Due before the CRM took over.', chargeNow: null, memberNames: 'Hollis Sample' });
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [], waiting: [bill('2026-11-05', 10000), bill('2026-12-05', 15000)] } }));
  await page.settle();
  assert.equal((page.html().match(/data-kind="waive"/g) || []).length, 1);
  assert.match(page.html(), /data-kind="waive" data-id="s7" data-due="2026-11-05"/);
  assert.match(page.text(), /Answer the older bill first/);
  page.click('br-ask', { 'data-kind': 'waive', 'data-id': 's7', 'data-tried': '', 'data-due': '2026-11-05' });
  assert.match(page.text(), /Nobody will be asked for \$100\.00/);
  page.fields['br-note'] = 'Paid in GymDesk';
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop()?.body, { action: 'waive', dueOn: '2026-11-05', note: 'Paid in GymDesk' });
});

test('not collecting the rest of a bill says how much that is, and that the part that is paid stays with it', async () => {
  const again = item({ id: 'i9', scheduleId: 's9', status: 'skipped', reason: 'payment_returned', totalCents: 15000, tuitionCents: 15000, feeCents: 0, creditCents: 0, paidSinceCents: 10000, needsStaff: true });
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: false, items: [again], waiting: [] } }));
  await page.settle();
  page.click('br-ask', { 'data-kind': 'waive', 'data-id': 'i9', 'data-tried': '1', 'data-due': again.dueOn });
  assert.match(page.text(), /Nobody will be asked for \$50\.00\. The \$100\.00 that is paid already stays with this bill\. The next bill is not changed\./);
});

test('moving a bill says what happens to the later ones, and repeats the dates the server saved', async () => {
  const waiting = line({ scheduleId: 's5', action: 'decide', reason: 'partial_payment', reasonText: 'Part paid.', chargeNow: null });
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [], waiting: [waiting] }, ['POST ' + B + 'schedules/s5/decide']: { status: 'moved', nextBillOn: '2027-01-25', thenOn: '2027-02-25' } }));
  await page.settle();
  page.click('br-ask', { 'data-kind': 'move_to', 'data-id': 's5', 'data-tried': '', 'data-due': NEXT });
  assert.match(page.text(), /changes the billing day for good\. Later bills are counted from the new day/);
  page.fields['br-move'] = '2027-01-25';
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.pop()?.body, { action: 'move_to', dueOn: NEXT, on: '2027-01-25' });
  assert.match(page.text(), /Moved to Mon, Jan 25\. The bill after that is Thu, Feb 25/);
});

test('a school with no start date is never called on', async () => {
  const page = desk('#billing-run', all({ [B + 'config']: config({ chargingOn: true, schools: [{ ...config().schools[0], on: true, startOn: null }] }) }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  assert.match(page.text(), /No school is turned on/);
  assert.match(page.html(), /<span class="badge">No start date</);
});

test('Card rescue hides the link when a family cannot save a card from it', async () => {
  const row = { id: 'r1', memberId: 'm1', memberName: 'Kai Sample', locationId: 'waunakee', schoolName: 'Waunakee', amountCents: 10300, declinedOn: '2027-01-02', declineReason: 'Declined', retryLabel: 'Not tried again by itself', canRetry: true, linkSent: false, linkOpened: false, cardUpdatedAt: null };
  const page = desk('#card-rescue', { [FAILED]: { payments: [], expired: [], chargingOn: true, unclearCount: 0 }, '/v1/billing/card-rescue': { cases: [row], schools: [{ id: 'waunakee', name: 'Waunakee' }], canSaveCard: false, canSend: false } }, DESK);
  await page.settle();
  assert.match(page.text(), /open the family's profile and add it there/);
  assert.doesNotMatch(page.html(), /data-act="fp-(link|send)"/);
  assert.doesNotMatch(page.text(), /[Ll]ink/);
  assert.match(page.html(), /data-act="fp-rescue-retry"/);
});

test('ending holds and cancellations each morning shows who is waiting before it can be turned on', async () => {
  const changes = [
    { id: 'c1', kind: 'cancel', locationId: 'waunakee', on: '2026-12-01', names: '<b>Avery</b> Sample', staying: '' },
    { id: 'h1', kind: 'hold', locationId: 'waunakee', on: '2026-12-02', names: 'Blair Sample', staying: 'Blair Sample' },
  ];
  let answer: any = refused('preview_changed', 'The list changed since you looked. Check it again. Nothing was changed.');
  const page = desk('#billing-run', all({ [B + 'membership-changes']: { changes }, ['POST ' + B + 'config']: () => answer }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  assert.match(page.text(), /End holds and cancellations on their day/);
  await page.settle();
  page.click('br-fold', { 'data-id': 'changes' });
  assert.match(page.text(), /Waiting now: 2 changes/);
  assert.match(page.html(), /&lt;b&gt;Avery/);
  assert.match(page.text(), /Blair Sample stays on hold until staff look/);
  page.click('br-ask', { 'data-kind': 'finish' });
  assert.equal(page.sent.length, 0);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.body), [{ finishMemberships: true, confirm: true, expectedChanges: 2 }]);
  assert.match(page.text(), /The list changed since you looked/);
});

test('a month GymDesk also collected says whether a payment or a credit had covered it', async () => {
  const twice = { itemId: 'i5', memberId: 'm5', memberNames: 'Ellis Sample', locationId: 'waunakee', dueOn: '2027-01-02', chargedCents: 10300, creditCents: 0, paidAtDesk: false, gymdeskCents: 10000, gymdeskOn: '2027-01-03' };
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [], waiting: [], paidTwice: [twice, { ...twice, itemId: 'i6', chargedCents: 0, creditCents: 10000 }] } }));
  await page.settle();
  assert.match(page.text(), /Paid twice\. \$103\.00 was charged here, and GymDesk took \$100\.00 on .*give one payment back/);
  assert.match(page.text(), /Paid twice\. A credit of \$100\.00 covered this month, and GymDesk took \$100\.00 on .*give the payment or the credit back/);
  const held = { ...twice, itemId: null, chargedCents: 0, hold: { startOn: '2027-01-28', endOn: '2027-03-01' }, gymdeskOn: '2027-02-01' };
  const other = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [], waiting: [], paidTwice: [held] } }));
  await other.settle();
  assert.match(other.text(), /on hold from Thu, Jan 28 to Mon, Mar 1 .*Paid during a hold\. GymDesk took \$100\.00 on Mon, Feb 1\. .*give that payment back, or use it for the next bill/);
  assert.doesNotMatch(other.text(), /Paid twice|A credit of/);
});

test('a month the bank took part of asks for the rest, and says what is paid', async () => {
  const row = { itemId: 'i7', scheduleId: 's7', memberId: 'm7', memberNames: 'Ellis Sample', locationId: 'waunakee', planName: 'Standard', dueOn: '2027-01-02', status: 'skipped', reason: 'payment_returned', reasonText: 'The bank returned a payment for this bill.', needsStaff: true, tuitionCents: 7000, creditCents: 0, paidCents: 8000, feeCents: 0, totalCents: 7000, actions: [] };
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [row], waiting: [], paidTwice: [] } }));
  await page.settle();
  assert.match(page.text(), /Ellis Sample ?\$70\.00.*\$80\.00 is paid already/);
});

test('the newest GymDesk payment is shown as only that, and a school with none is named', async () => {
  const page = desk('#billing-run', all({ [B + 'preview']: preview({ gymdeskPaymentsNone: ['verona'] }) }));
  await page.settle();
  assert.match(page.text(), /Newest GymDesk payment in the CRM: Waunakee Sun, Jan 3\. The CRM does not know what GymDesk took after its last load\./);
  assert.match(page.text(), /No GymDesk payment is in the CRM for Verona\./);
  assert.doesNotMatch(page.text(), /payments are in the CRM through|loaded through/i);
  // An answer without the new list, from a page or a Worker that was open during the release.
  const old = desk('#billing-run', all());
  await old.settle();
  assert.match(old.text(), /Newest GymDesk payment in the CRM: Waunakee/);
  assert.doesNotMatch(old.text(), /No GymDesk payment is in the CRM/);
});

test('at a school the CRM bills, nobody reads that GymDesk still charges a canceled student', async () => {
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [], waiting: [], plansToPick: [], canceledButListed: [{ ...STILL, gymdeskCharges: false }] } }));
  await page.settle();
  assert.match(page.text(), /Did this student leave\? The student is canceled here, but GymDesk still has this plan\. Nobody is billed here\./);
  page.click('br-ask', { 'data-id': 's77', 'data-kind': 'leave_canceled', 'data-pick': '1' });
  assert.match(page.text(), /stays canceled and is not billed here/);
  assert.doesNotMatch(page.text(), /charged there|there too|does not stop GymDesk|next GymDesk bill/);
});

const STILL = { scheduleId: 's77', memberId: 'm77', familyId: 'f77', memberNames: '<i>Gale</i> Sample', locationId: 'waunakee', planName: 'Standard 2027', amountCents: 11000, nextBillOn: '2027-02-01', canceledOn: '2027-01-02' };
test('a canceled student GymDesk still lists is asked about, and "Leave canceled" sends one answer', async () => {
  const page = desk('#billing-run', all({
    [B + 'attention']: { chargingOn: false, items: [], waiting: [], plansToPick: [], canceledButListed: [STILL] },
    ['POST ' + B + 'schedules/s77/decide']: { status: 'left_canceled', charged: false },
  }));
  await page.settle();
  assert.match(page.text(), /Did this student leave\? The student is canceled here, but GymDesk still has this plan\. Nobody is billed here\./);
  assert.match(page.text(), /Standard 2027 · canceled here Sat, Jan 2 · next GymDesk bill Mon, Feb 1/);
  assert.match(page.html(), /&lt;i&gt;Gale/);
  assert.doesNotMatch(page.text(), /Nothing is waiting for you/);
  page.click('br-ask', { 'data-id': 's77', 'data-kind': 'leave_canceled', 'data-pick': '1' });
  assert.match(page.text(), /This does not stop GymDesk\. Stop Standard 2027 there too, or the family is still charged\./);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.filter(row => /decide/.test(row.path)).map(row => [row.path, row.body.action]), [[B + 'schedules/s77/decide', 'leave_canceled']]);

  const lead = desk('#billing-run', all({ [B + 'config']: config({ canAct: false, canChangeAll: false }), [B + 'attention']: { chargingOn: false, items: [], waiting: [], canceledButListed: [STILL] } }), MANAGER);
  await lead.settle();
  assert.match(lead.text(), /Did this student leave/);
  assert.doesNotMatch(lead.html(), /data-kind="leave_canceled"/);
});

test('a bill GymDesk may still collect has two answers, and each says what it is', async () => {
  const shows = { status: 'pending', cents: 10000, on: '2027-01-02', rows: [{ ref: 'gd-77', status: 'pending', cents: 10000, on: '2027-01-02' }] };
  const text = 'GymDesk shows a payment of $100.00 for Jan 2 as pending. It may still collect it, or already has.';
  const row = line({ dueOn: '2027-01-02', action: 'decide', reason: 'gymdesk_pending', reasonText: text, gymdeskShows: shows, blockedBy: null, blockedText: null, openPayments: [{ source: 'gymdesk', ref: 'gd-77', cents: 10000, on: '2027-01-02' }],
    chargeNow: { totalCents: 10300, tuitionCents: 10000, feeCents: 300, methodLabel: 'Visa ending 1111' } });
  const old = item({ status: 'skipped', reasonText: 'GymDesk may still collect this, or already has.', note: text, gymdeskShows: shows });
  const page = desk('#billing-run', all({
    [B + 'config']: config({ chargingOn: true }), [B + 'attention']: { chargingOn: true, items: [old], waiting: [row] },
    ['POST ' + B + 'schedules/s1/decide']: (body: any) => ({ status: 200, body: body.action === 'charge_now' ? { status: 'charged', message: 'The payment went through.' } : { status: 'settled' } }),
    ['POST ' + B + 'items/i1/resolve']: { item: {} },
  }));
  await page.settle();
  assert.match(page.text(), /GymDesk shows a payment of \$100\.00 for Jan 2 as pending/);
  assert.match(page.text(), /GymDesk collected it Charge it here, \$103\.00/);
  assert.doesNotMatch(page.text(), /Already paid /);
  const due = { 'data-id': 's1', 'data-due': '2027-01-02', 'data-tried': '' };
  page.click('br-ask', { 'data-kind': 'gymdesk_paid', ...due });
  assert.match(page.text(), /Only say this after you saw in GymDesk that the payment went through/);
  page.click('br-go');
  await page.settle();
  page.click('br-ask', { 'data-kind': 'charge', ...due });
  assert.match(page.text(), /If GymDesk collects it too, the family pays twice/);
  page.click('br-go');
  await page.settle();
  page.click('br-close');
  page.click('br-ask', { 'data-kind': 'gymdesk_paid', 'data-id': 'i1', 'data-due': '2027-01-02', 'data-tried': '1' });
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(sent => sent.body), [
    { action: 'paid', dueOn: '2027-01-02', note: 'GymDesk collected it', payment: 'gymdesk:gd-77' },
    { action: 'charge_now', confirm: true, expectedCents: 10300, expectedMethod: 'Visa ending 1111', gymdeskSeen: [{ ref: 'gd-77', status: 'pending' }], dueOn: '2027-01-02' },
    { action: 'paid_elsewhere', note: 'GymDesk collected it', payment: 'gymdesk:gd-77' },
  ]);
});

test('a bill with a GymDesk payment is not moved, a paid one goes back with the charge, and no next try is promised', async () => {
  const paid = { gymdeskShows: null, gymdeskPaid: [{ ref: 'gd-9', cents: 14000, on: '2027-01-01' }], canMove: false };
  const row = line({ action: 'decide', reason: 'partial_payment', reasonText: 'Part paid. GymDesk took $140.00.', blockedBy: null, chargeNow: { totalCents: 6180, tuitionCents: 6000, feeCents: 180, methodLabel: 'Visa ending 1111' }, ...paid });
  const tried = item({ needsStaff: false, retryOn: '2027-01-05', ...paid });
  const page = desk('#billing-run', all({ [B + 'config']: config({ chargingOn: true }), [B + 'attention']: { chargingOn: true, items: [tried], waiting: [row] }, ['POST ' + B + 'schedules/s1/decide']: { status: 'charged', message: 'The payment went through.' } }));
  await page.settle();
  assert.doesNotMatch(page.text(), /Move to another day|Next try/);
  assert.match(page.text(), /Waits for an answer about GymDesk\./);
  page.click('br-ask', { 'data-kind': 'charge', 'data-id': 's1', 'data-due': NEXT, 'data-tried': '' });
  assert.match(page.text(), /GymDesk took \$140\.00/);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(sent => sent.body.gymdeskSeen), [[{ ref: 'gd-9', status: 'paid' }]]);
});

test('a GymDesk payment that closed a bill is shown, and an owner can say it was for something else, before the run, after it, and on a question', async () => {
  const words = 'That payment was for something else';
  const settled = line({ scheduleId: 's4', memberNames: 'Rowan Sample', action: 'settle', reason: 'gymdesk_payment', reasonText: 'GymDesk already collected this.', gymdeskTook: { cents: 25500, on: '2026-12-23', words: '<i>Down payment</i>' } });
  const asked = line({ scheduleId: 's5', dueOn: '2027-01-01', action: 'decide', reason: 'gymdesk_unclear', reasonText: 'GymDesk took $255.00.', gymdeskShows: null, canMove: false, gymdeskPaid: [{ ref: 'gd-1', cents: 25500, on: '2026-12-23' }, { ref: 'gd-2', cents: 4000, on: '2026-12-24' }] });
  const run = { id: 'r1', runDate: NEXT, mode: 'live', triggeredBy: 'cron', chargedCount: 0, chargedCents: 0, finishedAt: '2027-01-05T12:05:00Z' };
  const closed = { ...line({ scheduleId: 's6', memberNames: 'Sage Sample' }), action: undefined, status: 'settled', reason: 'gymdesk_payment', reasonText: 'GymDesk already collected this.' };
  const replies = (canAct: boolean) => all({
    [B + 'config']: config({ canAct }), [B + 'preview']: preview({ lines: [settled] }), [B + 'attention']: { chargingOn: false, items: [], waiting: [asked] }, [B + 'runs']: { runs: [run], stopped: [] }, [B + 'runs/r1']: { ...run, lines: [closed] },
    ...Object.fromEntries(['s4', 's5', 's6'].map(id => ['POST ' + B + `schedules/${id}/decide`, { status: 'not_tuition', reopened: id === 's6', others: id === 's6' ? [{ memberNames: '<b>Rowan</b> Sample', dueOn: '2026-12-29' }] : [], charged: false }])),
  });
  const page = desk('#billing-run', replies(true));
  await page.settle();
  page.click('br-fold', { 'data-id': 'skip:GymDesk already collected this.' });
  assert.match(page.text(), /Rowan Sample .* GymDesk took \$255\.00 for Wed, Dec 23, &lt;i&gt;Down payment&lt;\/i&gt; That payment was for something else/);
  page.click('br-ask', { 'data-kind': 'not_tuition', 'data-id': 's4', 'data-due': NEXT });
  assert.match(page.text(), /Was it for something else\?.*Rowan Sample.*The tuition is still owed\..*Nothing is charged now\./);
  assert.match(page.text(), /A bill that is still on its normal day is charged by the next morning run, if the family has a saved card or bank account\. Any other bill stays under Needs attention until an owner answers it\. A bill this payment closed already comes back there too, also one of a brother or sister\./);
  page.click('br-go');
  await page.settle();
  // Two payments: which one is asked.
  page.click('br-ask', { 'data-kind': 'not_tuition', 'data-id': 's5', 'data-due': '2027-01-01' });
  page.click('br-go');
  assert.match(page.text(), /Pick the payment that was for something else\./);
  page.click('br-close');
  page.click('br-fold', { 'data-id': 'runs' });
  await page.settle();
  page.click('br-fold', { 'data-id': 'run:r1' });
  await page.settle();
  assert.match(page.text(), /Sage Sample .*That payment was for something else/);
  page.click('br-ask', { 'data-kind': 'not_tuition', 'data-id': 's6', 'data-due': NEXT });
  page.click('br-go');
  await page.settle();
  assert.match(page.html(), /Saved\. The bill is open again, under Needs attention\. Also open again, under Needs attention: &lt;b&gt;Rowan&lt;\/b&gt; Sample, due Tue, Dec 29\. Nothing was charged\./);
  assert.deepEqual(page.sent.map(sent => [sent.path, sent.body]), ['s4', 's6'].map(id => [B + `schedules/${id}/decide`, { action: 'not_tuition', dueOn: NEXT }]));

  const lead = desk('#billing-run', replies(false), MANAGER);
  await lead.settle();
  lead.click('br-fold', { 'data-id': 'skip:GymDesk already collected this.' });
  assert.match(lead.text(), /GymDesk took \$255\.00/);
  assert.doesNotMatch(lead.text(), new RegExp(words));
});

test('a bill due later with a question about a GymDesk payment: an owner answers it on the day\'s list, before the run', async () => {
  const asked = line({ scheduleId: 's8', memberNames: 'Robin Sample', dueOn: NEXT, action: 'decide', reason: 'gymdesk_unclear', reasonText: 'GymDesk took $255.00 for Dec 23 (Down payment).', gymdeskPaid: [{ ref: 'gd-8', cents: 25500, on: '2026-12-23', words: 'Down payment' }] });
  const other = line({ scheduleId: 's9', memberNames: 'Sky Sample', dueOn: NEXT, action: 'decide', reason: 'late', reasonText: 'It is late.', gymdeskPaid: [] });
  const replies = (canAct: boolean) => all({
    [B + 'config']: config({ canAct }), [B + 'preview']: preview({ lines: [asked, other], totals: { ...preview().totals, decisionCount: 2 } }), [B + 'attention']: { chargingOn: true, items: [], waiting: [] },
    ['POST ' + B + 'schedules/s8/decide']: { status: 'not_tuition', reopened: false, others: [], charged: false },
  });
  const button = /data-kind="not_tuition" data-id="([^"]+)"/g;
  const page = desk('#billing-run', replies(true));
  await page.settle();
  for (const why of [asked.reasonText, other.reasonText]) page.click('br-fold', { 'data-id': 'decide:' + why });
  assert.match(page.text(), /Robin Sample .*That payment was for something else.*Sky Sample/);
  assert.deepEqual([...page.html().matchAll(button)].map(found => found[1]), ['s8']);
  page.click('br-ask', { 'data-kind': 'not_tuition', 'data-id': 's8', 'data-due': NEXT });
  assert.match(page.text(), /Was it for something else\?.*Robin Sample/);
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /Saved\. The tuition is still owed\. Nothing was charged\./);
  assert.deepEqual(page.sent.map(sent => [sent.path, sent.body]), [[B + 'schedules/s8/decide', { action: 'not_tuition', dueOn: NEXT }]]);

  const lead = desk('#billing-run', replies(false), MANAGER);
  await lead.settle();
  lead.click('br-fold', { 'data-id': 'decide:' + asked.reasonText });
  assert.match(lead.text(), /Robin Sample/);
  assert.equal([...lead.html().matchAll(button)].length, 0);
});

test('GymDesk payments somebody said were for something else stay on the page, and an owner can take that back', async () => {
  const other = { scheduleId: 's7', dueOn: '2027-01-01', locationId: 'waunakee', memberNames: '<b>Quinn</b> Sample', ref: 'gd-7', cents: 9800, on: '2026-12-25', words: '<i>Front desk</i>', by: 'owner@example.test', saidOn: '2026-12-28', note: 'Uniform' };
  const replies = (canAct: boolean) => all({
    [B + 'config']: config({ canAct }), [B + 'attention']: { chargingOn: false, items: [], waiting: [], notTuition: [other] }, ['POST ' + B + 'schedules/s7/decide']: { status: 'tuition_after_all', charged: false },
  });
  const page = desk('#billing-run', replies(true));
  await page.settle();
  assert.match(page.text(), /GymDesk payments that were for something else \(1\)/);
  page.click('br-fold', { 'data-id': 'not-tuition' });
  assert.match(page.html(), /&lt;b&gt;Quinn&lt;\/b&gt; Sample/);
  assert.match(page.text(), /GymDesk took \$98\.00 for Fri, Dec 25, &lt;i&gt;Front desk&lt;\/i&gt; · said by owner@example\.test on Mon, Dec 28, Uniform It was for tuition/);
  page.click('br-ask', { 'data-kind': 'tuition_after_all', 'data-id': 'gd-7' });
  assert.match(page.text(), /Was it for tuition after all\?.*GymDesk took \$98\.00 for Fri, Dec 25\. It counts for tuition again.*Nothing is charged or given back now\./);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(sent => [sent.path, sent.body]), [[B + 'schedules/s7/decide', { action: 'tuition_after_all', dueOn: '2027-01-01', payment: 'gymdesk:gd-7' }]]);

  const lead = desk('#billing-run', replies(false), MANAGER);
  await lead.settle();
  lead.click('br-fold', { 'data-id': 'not-tuition' });
  assert.match(lead.text(), /GymDesk took \$98\.00/);
  assert.doesNotMatch(lead.text(), /It was for tuition/);
});

test('two open GymDesk payments: the page says which ones it showed, and asks which one went through', async () => {
  const rows = [{ ref: 'gd-1', status: 'pending', cents: 10000, on: '2027-01-01' }, { ref: 'gd-2', status: 'overdue', cents: 10000, on: '2027-01-02' }];
  const row = line({ action: 'decide', reason: 'gymdesk_pending', reasonText: 'GymDesk shows payments of ...', gymdeskShows: { ...rows[0], rows }, blockedBy: null,
    openPayments: [...rows.map(one => ({ source: 'gymdesk', ...one })), { source: 'gymdesk', ref: 'gd-3', cents: 3000, on: '2026-12-28' }], chargeNow: { totalCents: 10300, tuitionCents: 10000, feeCents: 300, methodLabel: 'Visa ending 1111' } });
  const page = desk('#billing-run', all({ [B + 'config']: config({ chargingOn: true }), [B + 'attention']: { chargingOn: true, items: [], waiting: [row] }, ['POST ' + B + 'schedules/s1/decide']: { status: 'settled' } }));
  await page.settle();
  assert.match(page.text(), /GymDesk collected it Charge it here, \$103\.00 Already paid/, 'the paid one beside them can be picked too');
  const due = { 'data-id': 's1', 'data-due': NEXT, 'data-tried': '' };
  page.click('br-ask', { 'data-kind': 'gymdesk_paid', ...due });
  assert.match(page.text(), /Which GymDesk payment was it\? Pick one \$100\.00 on [^$]*pending in GymDesk \$100\.00 on [^$]*overdue in GymDesk/);
  assert.doesNotMatch(page.html(), /value="none"/);
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /Pick the payment that went through/);
  assert.equal(page.sent.length, 0);
  page.click('br-close');
  page.click('br-ask', { 'data-kind': 'charge', ...due });
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(sent => sent.body.gymdeskSeen), [[{ ref: 'gd-1', status: 'pending' }, { ref: 'gd-2', status: 'overdue' }]]);
});

test('a month that came back shows one text, offers the charge first, and promises only what is so', async () => {
  const text = 'This bill was closed as collected by GymDesk. GymDesk now shows a payment of $100.00 for Jan 2 as returned, so the month is open again. Make sure GymDesk will not try again. Then charge it here.';
  const rows = [{ ref: 'gd-1', status: 'returned', cents: 10000, on: '2027-01-02' }];
  const back = item({ status: 'skipped', reason: 'gymdesk_gave_up', reasonText: text, note: 'The family has a new payment method on file.', gymdeskShows: { ...rows[0], rows }, openPayments: [{ source: 'gymdesk', ...rows[0] }] });
  const page = desk('#billing-run', all({ [B + 'config']: config({ chargingOn: true }), [B + 'attention']: { chargingOn: true, items: [back], waiting: [] } }));
  await page.settle();
  assert.equal(page.text().split('GymDesk now shows').length, 2, 'said once');
  assert.match(page.text(), /Charge it here, \$103\.00 GymDesk collected it/);
  for (const kind of ['charge', 'gymdesk_paid']) {
    page.click('br-ask', { 'data-kind': kind, 'data-id': 'i1', 'data-due': '2027-01-02', 'data-tried': '1' });
    assert.ok(page.text().split('GymDesk now shows').length === 3, kind + ' says why, and a new card does not hide it');
    if (kind === 'gymdesk_paid') {
      assert.match(page.text(), /changed to a word like declined or returned, the bill comes back to this list with the next morning run, for up to 90 days after it was due\. It is not charged by itself then/);
      assert.doesNotMatch(page.text(), /nobody is asked for it again/i);
    }
    page.click('br-close');
  }
});

test('a run that stopped early says so at the top and in the result box, with where the rest are', async () => {
  const why = 'Many payments in a row were declined at this school, so the run stopped there.';
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const over = {
    [B + 'config']: config({ chargingOn: true, schools: config().schools.slice(0, 1) }), [B + 'preview']: preview({ on: today, totals: { ...preview().totals, readyCount: 2, readyCents: 20600 } }),
    [B + 'runs']: { runs: [], stopped: [{ locationId: 'waunakee', text: why, notReached: 3, runDate: '2027-01-01', triggeredBy: 'cron' }] },
  };
  const result = (body: Record<string, unknown>) => ({ mode: 'live', chargedCount: 0, chargedCents: 0, declinedCount: 0, unconfirmedCount: 0, errorCount: 0, leftoverCount: 0, lines: [], stops: [], ...body });
  const say = async (body: Record<string, unknown>) => {
    const page = desk('#billing-run', all({ ...over, ['POST ' + B + 'run']: result(body) }));
    await page.settle();
    assert.match(page.text(), /The morning run on Fri, Jan 1[, 0-9]* stopped early at Waunakee\. Many payments in a row were declined at this school, so the run stopped there\. 3 payments were not reached\. They wait for the next run, under Who would be charged\./);
    page.click('br-ask', { 'data-kind': 'run' });
    page.click('br-go');
    await page.settle();
    return page.text();
  };
  const stopped = await say({ declinedCount: 8, leftoverCount: 3, stops: [{ locationId: 'waunakee', text: why, notReached: 3 }] });
  assert.match(stopped, /The run stopped early\. Many payments in a row .* The declined ones are under Needs attention\. The ones not reached wait for the next run, under Who would be charged\./);
  assert.doesNotMatch(stopped, /The rest are under Needs attention/);
  const some = await say({ chargedCount: 1, chargedCents: 10300, declinedCount: 1 });
  assert.match(some, /The declined ones are under Needs attention/);
  assert.doesNotMatch(some, /The run stopped early|not reached wait/);
  const unclear = await say({ chargedCount: 1, unconfirmedCount: 1 });
  assert.match(unclear, /The ones with no clear answer are under Needs attention\. They may have gone through\. Look them up in Authorize\.net first\./);
  assert.doesNotMatch(unclear, /did not go through/);
  assert.match(await say({ declinedCount: 1, unconfirmedCount: 1 }), /The declined ones are under Needs attention\. The ones with no clear answer are/);
  assert.doesNotMatch(await say({ chargedCount: 2, chargedCents: 20600 }), /ones are under Needs attention|The run stopped early/);

  const lost = desk('#billing-run', all({ [B + 'runs']: { status: 500, body: null } }));
  await lost.settle();
  assert.match(lost.text(), /could not be checked whether the last run stopped early/);
  const none = desk('#billing-run', all());
  await none.settle();
  assert.doesNotMatch(none.text(), /stopped early/);
});

test('a run that was stopped by turning billing off does not say the next run takes the rest', async () => {
  const why = 'A school was turned off during this run, so the rest of its bills were not charged.';
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const off = { locationId: 'waunakee', text: why, turnedOff: true, notReached: 5 };
  const say = async (stops: unknown[], leftoverCount: number) => {
    const page = desk('#billing-run', all({
      [B + 'config']: config({ chargingOn: true, schools: config().schools.slice(0, 1) }), [B + 'preview']: preview({ on: today, totals: { ...preview().totals, readyCount: 2, readyCents: 20600 } }),
      [B + 'runs']: { runs: [], stopped: [{ ...off, runDate: '2027-01-01', triggeredBy: 'manual' }, { ...off, notReached: 1, runDate: '2027-01-01', triggeredBy: 'manual' }] },
      ['POST ' + B + 'run']: { mode: 'live', chargedCount: 1, chargedCents: 10300, declinedCount: 0, unconfirmedCount: 0, errorCount: 0, leftoverCount, errorSummary: 'school_turned_off:waunakee', lines: [], stops },
    }));
    await page.settle();
    assert.match(page.text(), /5 payments were not reached\. They are not charged until billing is turned on again\..*1 payment was not reached\. It is not charged until billing is turned on again\./);
    page.click('br-ask', { 'data-kind': 'run' });
    page.click('br-go');
    await page.settle();
    return page.text();
  };
  const all5 = await say([off], 5);
  assert.match(all5, /\$103\.00 · 5 not reached\. The run stopped early\. A school was turned off [^.]*\. The ones not reached are not charged until billing is turned on again\./);
  assert.doesNotMatch(all5, /next run, under|left for the next run/);
  assert.match(await say([off, { locationId: 'verona', text: 'The run paused so it stays inside the Worker\'s limits. The rest continue on the next timer.', turnedOff: false, continuing: true, notReached: 2 }], 7),
    /Where billing was turned off, the ones not reached are not charged until billing is turned on again\. The others continue on the next timer\./);
});

test('a move or an answer that is refused loads the list again behind the box', async () => {
  const bill = { ...line(), action: 'decide', reason: 'no_default_method', reasonText: 'More than one saved payment method.', gymdeskPaid: [], canMove: true, chargeNow: null };
  const shows = { status: 'pending', cents: 10000, on: NEXT, rows: [{ ref: 'g1', status: 'pending', cents: 10000, on: NEXT }] };
  let waiting: any = bill;
  let reply: any = refused('gymdesk_pending', 'GymDesk shows a payment of $100.00 for Jan 5 as pending. Say first who collects this month. Nothing was moved.');
  const page = desk('#billing-run', all({ [B + 'attention']: () => ({ status: 200, body: { chargingOn: true, items: [], waiting: [waiting] } }), ['POST ' + B + 'schedules/s1/decide']: () => reply }));
  await page.settle();
  waiting = { ...bill, reason: 'gymdesk_pending', reasonText: 'GymDesk shows a payment of $100.00 for Jan 5 as pending.', gymdeskShows: shows, openPayments: shows.rows.map(row => ({ ...row, source: 'gymdesk' })), canMove: false };
  page.click('br-ask', { 'data-kind': 'move_to', 'data-id': 's1', 'data-due': NEXT, 'data-tried': '' });
  page.click('br-go');
  await page.settle();
  assert.match(page.text(), /Say first who collects this month\. Nothing was moved\./, 'the box still says why');
  assert.equal(page.count(B + 'attention'), 2);
  assert.match(page.html(), /data-kind="gymdesk_paid"/);
  assert.doesNotMatch(page.html(), /data-act="br-ask"[^>]*data-kind="move_to"/);
  // One that is only filled in wrong changes nothing on the page.
  reply = refused('note_required', 'Add a short note about why.', 400);
  page.click('br-go');
  await page.settle();
  assert.equal(page.count(B + 'attention'), 2);
});

test('checking saved cards goes batch by batch, can stop and go on, and lists who to call', async () => {
  const answers = [
    { total: 30, before: 0, checked: 12, found: 11, noExpiry: 0, next: '9112', problems: [{ problem: 'not_found', names: 'Gone Sample', memberId: 'm7', method: 'Card', expires: null, nextBillOn: '2027-01-05' }] },
    { total: 30, before: 12, checked: 12, found: 12, noExpiry: 1, next: '9124', problems: [{ problem: 'expired', names: '<i>Old</i>', memberId: 'm8', method: 'Visa ending 1111', expires: '12/2026', nextBillOn: '2027-01-15' }] },
    { total: 30, before: 24, checked: 6, found: 6, noExpiry: 0, next: null, problems: [] },
  ];
  let failing = false;
  let step = 0;
  const one = config({ schools: config().schools.slice(0, 1) });
  const page = desk('#billing-run', all({ [B + 'config']: one, ['POST ' + B + 'card-check']: () => {
    if (failing) return { status: 502, body: { error: { code: 'school_login_refused', message: 'Authorize.net refused this school\'s login.' } } };
    if (step === 0) page.click('br-cards-stop', { 'data-id': 'waunakee' });
    return { status: 200, body: answers[step++] };
  } }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'cards' });
  const redraw = () => { page.click('br-fold', { 'data-id': 'settings' }); };
  assert.match(page.text(), /Nobody is charged, and nothing changes at Authorize\.net/);
  page.click('br-cards', { 'data-id': 'waunakee' });
  await page.settle();
  redraw();
  assert.match(page.text(), /12 of 30 saved methods checked\. Stopped\./);
  assert.match(page.text(), /Authorize\.net has no record of these \(1\).*Gone Sample Card · next bill Tue, Jan 5/);
  failing = true;
  page.click('br-cards-more', { 'data-id': 'waunakee' });
  await page.settle();
  redraw();
  assert.match(page.text(), /refused this school's login\./);
  failing = false;
  page.click('br-cards-more', { 'data-id': 'waunakee' });
  await page.settle();
  redraw();
  assert.match(page.text(), /30 of 30 saved methods checked\. 2 need a look\./);
  assert.match(page.html(), /&lt;i&gt;Old/);
  assert.match(page.text(), /Visa ending 1111 · expires 12\/2026/);
  assert.deepEqual(page.sent.map(row => row.body.after), [null, '9112', '9112', '9124']);

  const manager = desk('#billing-run', all({ [B + 'config']: config({ canAct: false, canChangeAll: false, schools: one.schools }) }), MANAGER);
  await manager.settle();
  assert.doesNotMatch(manager.text(), /Check saved cards/);
});

const checked = async (answers: any[]) => {
  let step = 0;
  const page = desk('#billing-run', all({ [B + 'config']: config({ schools: config().schools.slice(0, 1) }), ['POST ' + B + 'card-check']: () => ({ status: 200, body: answers[step++] }) }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'cards' });
  page.click('br-cards', { 'data-id': 'waunakee' });
  return page;
};
const bad = (problem: string, names: string, nextBillOn: string | null) => ({ problem, names, memberId: 'm', method: 'Card', expires: null, nextBillOn });

test('the check of saved cards draws only its own part of the page, so nothing typed elsewhere is lost', async () => {
  const page = await checked([
    { total: 24, before: 0, checked: 12, found: 12, noExpiry: 0, next: '9112', problems: [] },
    { total: 24, before: 12, checked: 12, found: 11, noExpiry: 0, next: null, problems: [bad('expired', 'Late Sample', '2027-01-20')] },
  ]);
  const box = { innerHTML: '' };
  const doc = page.context.document as any;
  const find = doc.getElementById;
  doc.getElementById = (id: string) => (id === 'br-cards' ? box : find(id));
  const before = page.html();
  await page.settle();
  assert.match(before, /<div id="br-cards">/);
  assert.equal(page.html(), before, 'the page around it is left alone');
  assert.match(box.innerHTML, /24 of 24 saved methods checked.*Late Sample/);
});

test('cards to call are in the order of the next bill, whatever batch they came in', async () => {
  const page = await checked([
    { total: 24, before: 0, checked: 12, found: 10, noExpiry: 0, next: '9112', problems: [bad('expired', 'B Sample', '2027-01-06'), bad('expired', 'D Sample', '2027-01-26')] },
    { total: 24, before: 12, checked: 12, found: 9, noExpiry: 0, next: null, problems: [bad('expired', 'A Sample', '2027-01-02'), bad('expired', 'C Sample', '2027-01-10'), bad('expired', 'E Sample', null)] },
  ]);
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  assert.deepEqual([...page.html().matchAll(/<strong>([A-E]) Sample/g)].map(row => row[1]), ['A', 'B', 'C', 'D', 'E']);
});

test('a school where nothing was found is not told to call the families, and no answer is not called an import problem', async () => {
  const three = (problem: string) => [{ total: 3, before: 0, checked: 3, found: 0, noExpiry: 0, next: null, problems: ['A', 'B', 'C'].map(name => bad(problem, name, '2027-01-02')) }];
  const none = await checked(three('not_found'));
  await none.settle();
  none.click('br-fold', { 'data-id': 'settings' });
  assert.match(none.text(), /None of them could be found\. That points to the school’s account.*Do not call the families/);
  assert.doesNotMatch(none.text(), /Ask the family/);
  const silent = await checked(three('unreadable'));
  await silent.settle();
  silent.click('br-fold', { 'data-id': 'settings' });
  assert.match(silent.text(), /Authorize\.net did not answer\. Try again later\./);
  assert.doesNotMatch(silent.text(), /That points to|Ask the family/);
});

test('a family with no clear default is listed with the way to choose one', async () => {
  const row = line({ action: 'no_method', reason: 'no_default_method', noMethod: 'no_default_method', reasonText: 'This family has more than one saved payment method and no single default.', method: null, chargeNow: null });
  const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: true, items: [], waiting: [row] } }));
  await page.settle();
  assert.match(page.text(), /no single default\..*Choose the default/);
  assert.doesNotMatch(page.html(), /data-kind="charge"/);
});

test('families who pay by cash or check are named that, not as work for the desk', async () => {
  const waiting = [line({ memberNames: 'Avery Sample', reason: 'pays_in_person', reasonText: 'Pays by cash or check. An owner records it.' })];
  for (const me of [ADMIN, MANAGER]) {
    const page = desk('#billing-run', all({ [B + 'attention']: { chargingOn: false, items: [], waiting } }), me);
    await page.settle();
    assert.match(page.text(), /Pays by cash or check \(1\)/);
    assert.doesNotMatch(page.text(), /Collect at the desk/);
  }
});

test('Go Ninja on LVLUP cards: the owner sees the families and the money first, and turns on exactly that', async () => {
  const label = 'Visa ending 1234, saved at LVLUP Waunakee';
  const look = {
    on: false, from: '2027-01-04', through: '2027-02-13', familyCount: 1, totalCents: 23800, chooseCount: 1,
    families: [
      { familyId: 'f1', memberId: 'm1', memberNames: '<b>Avery</b>', locationId: 'goninjaW', account: 'waunakee', accountName: 'LVLUP Waunakee', methodLabel: label, dueCents: 23800, count: 2, firstOn: NEXT, choices: 1, scheduleId: 's8' },
      { familyId: 'f2', memberId: 'm2', memberNames: 'Blair Sample', locationId: 'goninjaW', account: null, accountName: null, methodLabel: null, dueCents: 11900, count: 1, firstOn: NEXT, choices: 2, scheduleId: 's9' },
    ],
    accounts: [{ account: 'waunakee', name: 'LVLUP Waunakee', familyCount: 1, totalCents: 23800, dayCapCents: 100, paused: true }], schools: [{ locationId: 'goninjaW', dayCapCents: 100, billingOn: true }],
  };
  const page = desk('#billing-run', all({ [B + 'goninja-card']: look, ['POST ' + B + 'config']: refused('preview_changed', 'The list changed since you looked.') }));
  await page.settle();
  page.click('br-fold', { 'data-id': 'settings' });
  assert.match(page.text(), /Go Ninja can use a card saved at LVLUP Off/);
  assert.equal(page.count(B + 'goninja-card'), 0);
  page.click('br-ask', { 'data-kind': 'ninja_card' });
  await page.settle();
  assert.match(page.text(), /1 family, \$238\.00 due by/);
  assert.match(page.text(), /\$238\.00 goes to the account of LVLUP Waunakee\. Payments are paused there/);
  assert.match(page.text(), /daily limit of both schools: .*\$1\.00/);
  assert.match(page.text(), /an LVLUP family’s own payment can wait until the next morning/);
  assert.match(page.text(), /For 1 family you have to choose which LVLUP card pays/);
  assert.ok(page.text().includes(label));
  assert.match(page.html(), /&lt;b&gt;Avery/);
  assert.equal(page.sent.length, 0);
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent.map(row => row.body), [{ goninjaUsesLvlupCard: true, confirm: true, expectedFamilies: 1, expectedCents: 23800 }]);
  assert.match(page.text(), /The list changed since you looked/);
  assert.equal(page.count(B + 'goninja-card'), 2, 'the new list is shown');
});

test('from the owner\'s list a card is chosen or changed before the bill is due, and the list comes back', async () => {
  const label = 'Visa ending 1234, saved at LVLUP East Madison';
  const family = { familyId: 'f1', memberId: 'm1', locationId: 'goninjaW', dueCents: 11900, count: 1, firstOn: NEXT };
  const look = {
    on: true, from: '2027-01-04', through: '2027-02-13', familyCount: 1, totalCents: 11900, chooseCount: 1, accounts: [], schools: [],
    families: [
      { ...family, memberNames: 'Avery Sample', account: 'eastmad', accountName: 'LVLUP East Madison', methodLabel: label, choices: 2, scheduleId: 's8' },
      { ...family, memberNames: 'Blair Sample', account: null, accountName: null, methodLabel: null, choices: 2, scheduleId: 's9' },
      { ...family, memberNames: 'Casey Sample', account: 'waunakee', accountName: 'LVLUP Waunakee', methodLabel: 'Visa ending 9999, saved at LVLUP Waunakee', choices: 1, scheduleId: 's10' },
    ],
  };
  const page = desk('#billing-run', all({
    [B + 'goninja-card']: look,
    [B + 'goninja-card/choice']: { chosenId: 'p1', methods: [{ id: 'p1', label }, { id: 'p2', label: 'Visa ending 2222, saved at LVLUP DeForest' }] },
    ['POST ' + B + 'goninja-card/choice']: { chosen: true },
  }));
  await page.settle();
  page.click('br-ask', { 'data-kind': 'ninja_card' });
  await page.settle();
  assert.match(page.html(), /data-id="s8">Change</);
  assert.match(page.html(), /data-id="s9">Choose</);
  assert.doesNotMatch(page.html(), /data-id="s10"/);
  page.click('br-ask', { 'data-kind': 'lvlup_card', 'data-list': '1', 'data-id': 's8' });
  await page.settle();
  assert.match(page.text(), /Avery Sample/);
  assert.match(page.html(), /data-id="p1" checked/);
  page.click('br-lvlup', { 'data-id': 'p2' });
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent, [{ path: B + 'goninja-card/choice', body: { scheduleId: 's8', profileId: 'p2' } }]);
  assert.match(page.text(), /Casey Sample/, 'the list is back');
});

test('pausing an LVLUP school says that Go Ninja payments on its cards stop too, and how many', async () => {
  const on = config({ config: { ...config().config, goninjaUsesLvlupCard: true } });
  on.schools.push({ locationId: 'goninjaW', on: true, paused: false, startOn: NEXT, dayCapCents: null } as any);
  const family = { memberNames: 'Avery Sample', locationId: 'goninjaW', accountName: 'x', methodLabel: 'x', firstOn: NEXT, choices: 1 };
  const look = {
    on: true, from: '2027-01-04', through: '2027-02-13', familyCount: 3, totalCents: 1, chooseCount: 0, accounts: [], schools: [],
    families: [
      { ...family, familyId: 'f1', account: 'waunakee', dueCents: 51600, count: 4, scheduleId: 'a' }, { ...family, familyId: 'f2', account: 'waunakee', dueCents: 12900, count: 1, scheduleId: 'b' },
      { ...family, familyId: 'f3', account: 'eastmad', dueCents: 99900, count: 9, scheduleId: 'c' },
    ],
  };
  const open = async (view: unknown, id: string, answer: unknown = look, kind = 'pause') => {
    const page = desk('#billing-run', all({ [B + 'config']: view, [B + 'goninja-card']: answer }));
    await page.settle();
    page.click('br-fold', { 'data-id': 'settings' });
    page.click('br-ask', { 'data-kind': kind, 'data-id': id });
    const first = page.text();
    await page.settle();
    return { page, first };
  };
  const { page, first } = await open(on, 'waunakee');
  assert.match(first, /Go Ninja payments on cards saved here stop too\. Counting them\./);
  assert.match(page.html(), /data-act="br-go"/);
  assert.match(page.text(), /That is 5 payments of 2 families, \$645\.00, due by Sat, Feb 13\. On the day one is due it is listed under Needs attention/);
  // The count is only a help. Without it the pause still works.
  const broken = (await open(on, 'waunakee', refused('oops', 'No.', 500))).page;
  assert.match(broken.text(), /stop too\. How many could not be read/);
  assert.match(broken.html(), /data-act="br-go"/);
  assert.match((await open(on, 'verona')).page.text(), /No Go Ninja payment due by Sat, Feb 13 uses a card saved here/);
  // Not for a Go Ninja school, and not while the rule is off.
  for (const [view, id] of [[on, 'goninjaW'], [config(), 'waunakee']] as const) {
    const { page: other } = await open(view, id);
    assert.doesNotMatch(other.text(), /Go Ninja payments? (on|due)/);
    assert.equal(other.count(B + 'goninja-card'), 0);
  }
  const paused = { ...on, schools: [{ ...on.schools[0], paused: true }] };
  assert.match((await open(paused, 'waunakee', look, 'unpause')).page.text(), /Go Ninja payments on cards saved here start again too\. One that waited too long is not charged by itself/);
});

test('the one card left after the chosen one stopped working has to be chosen too, so there is a button for it', async () => {
  const look = {
    on: true, from: '2027-01-04', through: '2027-02-13', familyCount: 0, totalCents: 0, chooseCount: 1, accounts: [], schools: [],
    families: [{ familyId: 'f1', memberId: 'm1', memberNames: 'Avery Sample', locationId: 'goninjaW', account: null, accountName: null, methodLabel: null, dueCents: 12900, count: 1, firstOn: NEXT, choices: 1, scheduleId: 's8' }],
  };
  const page = desk('#billing-run', all({ [B + 'goninja-card']: look, [B + 'goninja-card/choice']: { chosenId: null, methods: [{ id: 'p1', label: 'Visa ending 1111, saved at LVLUP Waunakee' }] } }));
  await page.settle();
  page.click('br-ask', { 'data-kind': 'ninja_card' });
  await page.settle();
  assert.match(page.html(), /data-id="s8">Choose</);
  page.click('br-ask', { 'data-kind': 'lvlup_card', 'data-list': '1', 'data-id': 's8' });
  await page.settle();
  assert.match(page.text(), /No other LVLUP school is charged/);
});

test('a family with cards at two LVLUP schools: staff choose one, and nothing is charged', async () => {
  const stuck = line({ scheduleId: 's7', memberNames: 'Harper Sample', locationId: 'goninjaW', action: 'no_method', reason: 'choose_lvlup_card', noMethod: 'choose_lvlup_card', reasonText: 'Choose which one.', method: null, chargeNow: null, blockedBy: null });
  const page = desk('#billing-run', all({
    [B + 'attention']: { chargingOn: true, items: [], waiting: [stuck] },
    [B + 'goninja-card/choice']: { chosenId: null, methods: [{ id: 'p1', label: 'Visa ending 1111, saved at LVLUP East Madison' }, { id: 'p2', label: 'Visa ending 2222, saved at LVLUP DeForest' }] },
    ['POST ' + B + 'goninja-card/choice']: { chosen: true },
  }));
  await page.settle();
  assert.match(page.html(), /Choose which to charge/);
  page.click('br-ask', { 'data-kind': 'lvlup_card', 'data-id': 's7', 'data-due': NEXT, 'data-tried': '' });
  await page.settle();
  assert.match(page.text(), /Visa ending 2222, saved at LVLUP DeForest/);
  assert.doesNotMatch(page.html(), /data-act="br-go"/);
  page.click('br-lvlup', { 'data-id': 'p2' });
  page.click('br-go');
  await page.settle();
  assert.deepEqual(page.sent, [{ path: B + 'goninja-card/choice', body: { scheduleId: 's7', profileId: 'p2' } }]);
});
