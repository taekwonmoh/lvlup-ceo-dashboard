/** The class list after the automatic check-in: who the system checked in, "Did not come", and why someone was left out. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANA, BEN, CLASS, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const START = '2026-12-23T22:30:00.000Z';
const seat = (id: string, memberId: string, firstName: string, over: Record<string, unknown> = {}) => ({
  id, memberId, firstName, lastName: 'Sample', status: 'booked', kind: 'member', checkedInAt: null, attendance: '', bySystem: false, inThisClass: false, notInBecause: '', ...over,
});

async function openClass(seats: Record<string, unknown>[], opts: { canMark?: boolean; mark?: Reply } = {}) {
  const sent: { path: string; body: any }[] = [];
  let list = seats;
  const page = bootDesk('#today', (path, body, method = 'GET') => {
    if (method === 'POST' && path.endsWith('/came')) { sent.push({ path, body }); return opts.mark || ok({ came: body.came }); }
    if (path === `/v1/schedule/sessions/${CLASS}/roster`) return ok({ sessionId: CLASS, locationId: 'waunakee', canMark: opts.canMark !== false, roster: list });
    return full(path);
  }, 1280);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  await click('class-open', { 'data-id': CLASS });
  return { ...page, sent, click, next: (rows: Record<string, unknown>[]) => { list = rows; }, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
const who = (id: string, name: string, booking: string, came: string) => ({ 'data-id': id, 'data-name': name, 'data-school': 'waunakee', 'data-booking': booking, 'data-came': came });

test('one tap says a student did not come, and one more takes it back', async () => {
  const page = await openClass([seat('b1', ANA, 'Ana', { bySystem: true, inThisClass: true, checkedInAt: START })]);
  assert.match(page.text(), /Ana Sample Checked in by the system at 4:30 PM Did not come/);
  page.next([seat('b1', ANA, 'Ana', { status: 'no_show' })]);
  await page.click('ci-mark', who(ANA, 'Ana Sample', 'b1', ''));
  assert.deepEqual(page.sent, [{ path: '/v1/schedule/bookings/b1/came', body: { came: false } }]);
  assert.match(page.text(), /Ana Sample Did not come Undo/);
  assert.doesNotMatch(page.text(), /Checked in by the system/);
  await page.click('ci-mark', who(ANA, 'Ana Sample', 'b1', '1'));
  assert.deepEqual(page.sent[1].body, { came: true });
});

test('someone who could not be checked in is shown with the reason and a way in', async () => {
  const page = await openClass([
    seat('b1', ANA, 'Ana', { notInBecause: 'membership_frozen' }), seat('b2', BEN, 'Ben', { notInBecause: 'waiver_required' }), seat('b3', 'm3', 'Cal', { notInBecause: 'inactive_membership' }),
  ]);
  assert.match(page.text(), /Ana Sample Not checked in: membership is on hold Check in/);
  assert.match(page.text(), /Ben Sample Not checked in: needs to sign a waiver Check in/);
  assert.match(page.text(), /Cal Sample Not checked in: no active membership at this school Check in/);
});

test('any booked student can be marked as not there once class has started, before anyone checked them in', async () => {
  const page = await openClass([seat('b1', ANA, 'Ana'), seat('b2', BEN, 'Ben', { notInBecause: 'moved_up' })]);
  assert.match(page.text(), /Ana Sample Check in Did not come/);
  assert.match(page.text(), /Ben Sample Not checked in: moved up from the waitlist after class started Check in/);
  await page.click('ci-mark', who(ANA, 'Ana Sample', 'b1', ''));
  assert.deepEqual(page.sent[0].body, { came: false });
  const before = await openClass([seat('b1', ANA, 'Ana')], { canMark: false });
  assert.doesNotMatch(before.text(), /Did not come/);
});

test('a student booked again after Did not come waits for a person', async () => {
  const page = await openClass([seat('b2', ANA, 'Ana', { notInBecause: 'booked_again' })]);
  assert.match(page.text(), /Ana Sample Not checked in: staff said “Did not come” before this booking Check in/);
});

test('Today tells a lead which coming bookings will not check in, and why', async () => {
  const cls = (on: string, title = 'Kids') => ({ title, on, startsAt: `${on}T22:30:00.000Z` });
  const row = (memberId: string, name: string, reason: string, lastDay: string | null, classes: unknown[], locationId = 'waunakee') => ({ memberId, name, locationId, reason, lastDay, classes });
  let list: Reply = ok({ days: 14, more: true, students: [
    row(ANA, 'Ana Alder', 'inactive_membership', null, [cls('2027-01-02'), cls('2027-01-04'), cls('2027-01-05')]),
    row(BEN, '<b>Ben</b> Birch', 'membership_frozen', '2027-01-10', [cls('2027-01-04')], 'verona'),
    row('m3', 'Cal Sample', 'membership_frozen', '2027-01-01', [cls('2027-01-04')]),
    row('m4', 'Dee Sample', 'inactive_membership', '2027-01-03', [cls('2027-01-04')]),
    row('m5', 'Eli Sample', 'waiver_required', null, [cls('2027-01-04')]),
    row('m6', 'Fay Sample', 'membership_frozen', null, [cls('2027-01-04')]),
  ] });
  let role = 'school_lead';
  const boot = async () => {
    const page = bootDesk('#today', path => path === '/v1/schedule/will-not-check-in' ? list : path === '/v1/me' ? ok({ ...(full(path) as any).body, platformRole: role }) : full(path), 1280);
    await page.settle();
    return { ...page, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
  };
  const page = await boot();
  assert.match(page.text(), /Bookings that will not check in 6 students in the next 14 days\. See who and why/);
  assert.doesNotMatch(page.text(), /Ana Alder No active/);
  page.click('ci-ahead');
  await page.settle();
  assert.equal(page.count('/v1/schedule/will-not-check-in'), 2, 'opening it asks again, so a fixed membership is off the list');
  const text = page.text();
  assert.match(text, /Ana Alder No active membership at this school Waunakee · Sat, Jan 2, 4:30 PM, Kids and 2 more/);
  assert.match(text, /Membership is on hold through Sun, Jan 10 Verona · Mon, Jan 4/);
  assert.match(text, /Cal Sample On hold now\. The hold is set to end Fri, Jan 1, so make sure it has ended before class/);
  assert.match(text, /Dee Sample Membership ends Sun, Jan 3, before this class/);
  assert.match(text, /Eli Sample Needs to sign a waiver/);
  assert.match(text, /Fay Sample Membership is on hold Waunakee/);
  assert.match(text, /The soonest are here/);
  assert.ok(page.html().includes('&lt;b&gt;Ben') && !page.html().includes('<b>Ben'));
  page.click('ci-ahead');
  await page.settle();
  assert.doesNotMatch(page.text(), /Eli Sample/);

  list = { status: 500, body: {} };
  assert.match((await boot()).text(), /Bookings that will not check in: The list did not load\. Try again/);
  list = ok({ days: 14, more: false, students: [] });
  assert.doesNotMatch((await boot()).text(), /will not check in/);
  role = 'front_desk';
  assert.equal((await boot()).count('/v1/schedule/will-not-check-in'), 0, 'the front desk is not asked about it');
});

test('a login that may no longer change it sees what happened and no button', async () => {
  const page = await openClass([seat('b1', ANA, 'Ana', { bySystem: true, inThisClass: true, checkedInAt: START }), seat('b2', BEN, 'Ben', { status: 'no_show' })], { canMark: false });
  assert.doesNotMatch(page.html(), /data-act="ci-mark"/);
  assert.match(page.text(), /Ben Sample Did not come/);
});

test('a change that was not saved says so and leaves the list alone', async () => {
  const cases: [Reply, RegExp][] = [
    [{ status: 403, body: { error: { code: 'too_late', message: 'This can be changed until the end of the day after class. A school lead can still change it.' } } }, /A school lead can still change it/],
    [{ status: 500, body: { error: { code: 'x', message: 'secret detail' } } }, /That did not save\. Try again\./],
  ];
  for (const [mark, says] of cases) {
    const page = await openClass([seat('b1', ANA, 'Ana', { bySystem: true, inThisClass: true, checkedInAt: START })], { mark });
    await page.click('ci-mark', who(ANA, 'Ana Sample', 'b1', ''));
    assert.match(page.text(), says);
    assert.match(page.text(), /Checked in by the system/);
  }
  const held = await openClass([seat('b1', ANA, 'Ana', { status: 'no_show' })], { mark: { status: 409, body: { error: { code: 'membership_frozen', message: 'no' } } } });
  await held.click('ci-mark', who(ANA, 'Ana Sample', 'b1', '1'));
  assert.match(held.text(), /on hold\. Nothing was recorded\. Check in anyway/);
  await held.click('ci-mark', { ...who(ANA, 'Ana Sample', 'b1', '1'), 'data-anyway': '1' });
  assert.deepEqual(held.sent[1].body, { came: true, checkinOverride: true });
});

test('being in for an earlier class today is not being in for this one', async () => {
  const page = await openClass([seat('b1', ANA, 'Ana')]);
  await page.click('ci-close');
  assert.match(page.html(), new RegExp(`data-act="ci-go"[^>]*data-id="${ANA}"[^>]*data-session="${CLASS}"`));
});

test('the profile says what happened to each class', async () => {
  const row = (className: string, more: Record<string, unknown>) => ({ className, date: '2026-12-22', source: 'booking', status: 'booked', ...more });
  const page = bootDesk('#today', path => path === `/v1/desk/members/${ANA}` ? ok({
    ...(full(path) as any).body,
    attendance: [row('One', { source: 'checkin' }), row('Two', {}), row('Three', { status: 'no_show' }), row('Four', { notCheckedIn: true }), row('Five', { status: 'cancelled' }), row('Six', { status: 'waitlist' })],
  }) : full(path), 1280);
  await page.settle();
  page.click('open-member', { 'data-id': ANA, 'data-name': 'Ana Alder' });
  await page.settle();
  const text = page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  for (const [name, word] of [['One', 'checked in'], ['Two', 'booked'], ['Three', 'did not come'], ['Four', 'not checked in'], ['Five', 'canceled'], ['Six', 'on the waitlist']]) {
    assert.match(text, new RegExp(`${name} [^·]*· ${word} `));
  }
});
