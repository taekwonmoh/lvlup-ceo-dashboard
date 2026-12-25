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
