/**
 * The Settings page on the live desk, against a stubbed API. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const LOC = '/v1/settings/waunakee';
const booking = {
  values: { limitFutureBooking: false, daysInAdvance: 14, bookingCutoffMinutes: 120, allowBookAfterStart: false, allowMemberCancel: true, cancelNoticeMinutes: 1440, requireCardOnFile: true, blockWhenOverdue: true, familiesSeeWhoBooked: true },
  saved: false, version: 'b1', notes: [{ key: 'blockWhenOverdue', old: false }],
};
const body = () => ({
  locationId: 'waunakee',
  sections: {
    info: { values: { name: '1 "Main" <St>' }, saved: true, version: 'i1' },
    booking: structuredClone(booking),
    payments: { values: { shopTaxMilli: 5500, passFee: true, cardBps: 290, cardFixedCents: 0, bankBps: 80, bankFixedCents: 0 }, saved: false, version: 'p1', limits: {}, ownerOnly: [], example: { tuitionCents: 10000, cardFeeCents: 290, bankFeeCents: 80 } },
    memberships: { values: { cancelNoticeDays: 30, holdMaxDays: null, holdsPerYear: null }, saved: false, version: 'm1' },
    checkin: { values: { minutesBefore: 30, minutesAfter: 15, distanceM: 150 }, saved: false, version: 'c1', distanceWorks: false },
    messages: { values: { reviewLink: null }, saved: false, version: 'g1', emailFrom: 'hello@example.test', replyTo: null },
  } as Record<string, any>,
  status: { charging: true, monthlyBilling: 'off', receiptsSending: true, connections: [{ id: 'cards', name: 'Card payments', connected: true }, { id: 'text', name: 'Texts', connected: false }] },
  plans: [{ id: 'p-1', version: 'v1', name: 'Standard <b>', priceCents: 17900, active: true, program: 'taekwondo', programName: 'Taekwondo', interval: 'monthly', members: 3 }],
  can: { money: true, owner: true },
});
const KEYS = ['revenue', 'billing', 'payroll', 'reports', 'pos', 'events', 'messaging', 'settings'];
const none = Object.fromEntries(KEYS.map(key => [key, false]));
const staff = (over = {}) => ({
  staff: [
    { staffId: 's1', email: 'pat@example.test', name: 'Pat Alder', firebaseRole: 'staff', dashRoleLabel: 'Front Desk', active: true, schools: ['waunakee'], preset: 'front_desk', presetLabel: 'Front desk', access: { ...none, pos: true }, canEdit: true },
    { staffId: 's2', email: 'own@example.test', name: 'Bo Birch', firebaseRole: 'admin', dashRoleLabel: 'Admin', active: true, schools: [], preset: 'owner', presetLabel: 'Owner', access: { ...none, settings: true }, canEdit: false },
  ],
  presets: [{ code: 'owner', label: 'Owner', access: Object.fromEntries(KEYS.map(k => [k, true])) }, { code: 'manager', label: 'Manager', access: { ...none, revenue: true, pos: true } }, { code: 'front_desk', label: 'Front desk', access: { ...none, pos: true } }],
  accessKeys: KEYS.map(code => ({ code, label: 'Can ' + code, note: '' })), canGrant: ['pos', 'settings'], canAddOwner: false, schools: ['waunakee'], writeEnabled: true, switchesEnforced: true, ...over,
});

function boot(hash: string, opts: { me?: object; load?: () => Reply; write?: (path: string, body: any) => Reply; staff?: object; home?: string } = {}) {
  const sent: { path: string; body: any }[] = [];
  let home = opts.home || 'waunakee';
  const desk = bootDesk(hash, (path, sentBody) => {
    if (path === '/v1/staff/me') return ok(opts.me || { allSchools: true, role: 'admin', email: 's@example.test' });
    if (path === '/v1/me/prefs') { home = sentBody?.home_school || home; return ok({ home_school: home }); }
    if (path === '/v1/admin/staff' && !sentBody) return ok(opts.staff || staff());
    if (sentBody && (path.startsWith('/v1/settings/') || path.startsWith('/v1/admin/'))) {
      sent.push({ path, body: sentBody });
      return opts.write ? opts.write(path, sentBody) : ok({});
    }
    if (path === LOC) return opts.load ? opts.load() : ok(body());
    if (path === LOC + '/history') return ok({ history: [{ id: 'h1', section: 'payments', subject: null, by: 's@example.test', at: '2026-12-24T18:00:00Z', changes: [{ key: 'shopTaxMilli', from: 5500, to: 5000 }, { key: 'passFee', from: false, to: true }] }] });
    return ok({});
  });
  const set = (form: string, key: string, value: string | boolean, part?: string) => desk.type('set-field', { 'data-form': form, 'data-key': key, ...(part ? { 'data-part': part } : {}) }, value);
  const go = async (id: string) => { desk.click('set-page', { 'data-id': id }); await desk.settle(); };
  const save = async (form: string) => { desk.click('set-save', { 'data-form': form }); await desk.settle(); };
  return { ...desk, sent, set, go, save };
}

test('a refresh on Settings loads the real values once, with no samples, and escapes them', async () => {
  const desk = boot('#settings');
  await desk.settle();
  const html = desk.html();
  assert.match(html, /School info · Waunakee/);
  assert.ok(html.includes('1 &quot;Main&quot; &lt;St&gt;'));
  assert.equal(desk.count(LOC), 1);
  for (const id of ['info', 'booking', 'payments', 'memberships', 'checkin', 'messages', 'import', 'staff', 'connections', 'history']) {
    await desk.go(id);
    const page = desk.html().slice(desk.html().indexOf('set-body'));
    assert.doesNotMatch(page, /<St>|Standard <b>/, id);
    assert.doesNotMatch(page.replace(/<[^>]*>/g, ' '), /sample|sandbox|preview|_ENABLED/i, id);
  }
  assert.equal(desk.count(LOC), 1, 'moving between pages does not ask again');
  assert.equal(desk.sent.length, 0);
});

test('with All Schools picked, Settings asks for one and loads nothing', async () => {
  const desk = boot('#settings', { home: 'all' });
  await desk.settle();
  assert.match(desk.html(), /Pick a school\./);
  assert.equal(desk.count(LOC), 0);
  desk.click('set-school', { 'data-id': 'waunakee' });
  await desk.settle();
  assert.match(desk.html(), /School info · Waunakee/);
});

test('a failed load says so, does not loop, and Try again works', async () => {
  let broken = true;
  const desk = boot('#settings', { load: () => (broken ? { status: 403, body: { error: { message: 'That school is not on this login.' } } } : ok(body())) });
  await desk.settle();
  assert.match(desk.html(), /That school is not on this login\./);
  assert.equal(desk.count(LOC), 1);
  broken = false;
  desk.click('set-retry');
  await desk.settle();
  assert.match(desk.html(), /id="set-info-name"/);
  assert.doesNotMatch(desk.html(), /Address|Hours/, 'the website does not read these yet');
});

test('one Save sends only what changed, and says saved only after the server answers', async () => {
  const desk = boot('#settings', { write: (_path, sent) => ok({ section: { ...booking, values: { ...booking.values, ...sent.changes }, saved: true, version: 'b2', notes: [] } }) });
  await desk.settle();
  await desk.go('booking');
  assert.match(desk.html(), /GymDesk had this off\. The CRM does what is shown here until you save\./);
  assert.match(desk.html(), /data-act="set-save" data-form="booking" disabled/);
  desk.set('booking', 'cancelNoticeMinutes', '3', 'n');
  desk.set('booking', 'blockWhenOverdue', false);
  desk.click('set-save', { 'data-form': 'booking' });
  desk.click('set-save', { 'data-form': 'booking' });
  assert.match(desk.html(), /Saving…/);
  assert.doesNotMatch(desk.html(), /Class booking saved/);
  await desk.settle();
  assert.deepEqual(desk.sent, [{ path: LOC + '/booking', body: { version: 'b1', changes: { cancelNoticeMinutes: 4320, blockWhenOverdue: false } } }], 'one request, even on a double click');
  assert.match(desk.html(), /Class booking saved/);
  assert.doesNotMatch(desk.html(), /GymDesk had this/);
});

test('a stale page keeps what was typed, shows why, and reads the new values', async () => {
  let loads = 0;
  const desk = boot('#settings', {
    load: () => { loads += 1; const b = body(); b.sections.memberships.version = 'm' + loads; b.sections.memberships.values.holdMaxDays = loads > 1 ? 60 : null; return ok(b); },
    write: (_path, sent) => (sent.version === 'm1' ? { status: 409, body: { error: { code: 'settings_changed', message: 'Someone else changed this page. Look it over and save again.' } } } : ok({ section: { ...body().sections.memberships, version: 'm3', saved: true } })),
  });
  await desk.settle();
  await desk.go('memberships');
  desk.set('memberships', 'cancelNoticeDays', '45');
  await desk.save('memberships');
  assert.match(desk.html(), /Someone else changed this page/);
  assert.doesNotMatch(desk.html(), /Memberships saved/);
  assert.match(desk.html(), /id="set-memberships-cancelNoticeDays"[^>]*value="45"/);
  assert.match(desk.html(), /id="set-memberships-holdMaxDays"[^>]*value="60"/);
  await desk.save('memberships');
  assert.deepEqual(desk.sent[1].body, { version: 'm2', changes: { cancelNoticeDays: 45 } });
});

test('a failed or unanswered save never says saved, and a bad number is not sent', async () => {
  const desk = boot('#settings', { write: () => ({ status: 500, body: {} }) });
  await desk.settle();
  await desk.go('payments');
  assert.match(desk.html(), /Card: \$100\.00 \+ \$2\.90 = \$102\.90/);
  desk.set('payments', 'cardFixedCents', '0.50');
  await desk.go('payments');
  assert.match(desk.html(), /Card: \$100\.00 \+ \$3\.00 = \$103\.00/, 'the example stops at 3%, like the charge');
  desk.set('payments', 'cardFixedCents', '0');
  assert.match(desk.html(), /Shop sales never carry this fee/);
  assert.match(desk.html(), /href="#billing-run"/);
  desk.set('payments', 'shopTaxMilli', '5,5');
  await desk.save('payments');
  assert.equal(desk.sent.length, 0);
  assert.match(desk.html(), /Sales tax on shop sales is not a number/);
  desk.set('payments', 'shopTaxMilli', '5.625');
  await desk.save('payments');
  assert.deepEqual(desk.sent[0].body.changes, { shopTaxMilli: 5625 });
  assert.match(desk.html(), /Nothing was saved\./);
  assert.doesNotMatch(desk.html(), /Payments saved/);
});

test('money settings are not shown to a login without them, and fees are locked for a non-owner', async () => {
  const hidden = body();
  delete hidden.sections.payments;
  hidden.can.money = false;
  const desk = boot('#settings', { load: () => ok(hidden) });
  await desk.settle();
  await desk.go('payments');
  assert.match(desk.html(), /Payment settings are not on your login/);
  await desk.go('memberships');
  const locked = body();
  locked.sections.payments.ownerOnly = ['shopTaxMilli', 'passFee', 'cardBps', 'cardFixedCents', 'bankBps', 'bankFixedCents'];
  const lead = boot('#settings', { load: () => ok(locked) });
  await lead.settle();
  await lead.go('payments');
  assert.match(lead.html(), /id="set-payments-shopTaxMilli"[^>]*disabled/);
});

test('Settings keeps the hold and cancel rules and sends prices to the Memberships page', async () => {
  const desk = boot('#settings');
  await desk.settle();
  await desk.go('memberships');
  assert.match(desk.html(), /id="set-memberships-cancelNoticeDays"/);
  assert.match(desk.html(), /href="#memberships"/);
  assert.doesNotMatch(desk.html(), /179\.00/, 'there is one place to change a price');
});

test('staff access sends only what was touched, and offers only what this login can give', async () => {
  const desk = boot('#settings', { write: () => ok({ staff: { name: 'Pat Alder', active: true } }) });
  await desk.settle();
  await desk.go('staff');
  assert.match(desk.html(), /pat@example\.test/);
  assert.doesNotMatch(desk.html(), /data-act="set-login-edit" data-id="s2"/, 'the server said this one cannot be edited');
  desk.click('set-login-edit', { 'data-id': 's1' });
  assert.doesNotMatch(desk.html(), /value="owner"/);
  assert.match(desk.html(), /id="set-login-access-revenue"[^>]*disabled/);
  desk.type('set-login', { 'data-key': 'name' }, 'Pat A');
  desk.click('set-login-save');
  await desk.settle();
  assert.deepEqual(desk.sent, [{ path: '/v1/admin/staff/s1', body: { name: 'Pat A' } }]);

  desk.click('set-login-edit', { 'data-id': 's1' });
  desk.type('set-login', { 'data-key': 'preset' }, 'manager');
  desk.click('set-login-off');
  assert.equal(desk.sent.length, 1, 'turning a login off asks first');
  desk.click('set-login-save');
  await desk.settle();
  assert.deepEqual((desk.sent[1].body as any).access, { ...none, pos: true }, 'revenue is not granted by a login that lacks it');
});

test('turning a login off sends only that, even with no name, no school, and half-made edits', async () => {
  const rows = staff({ canGrant: KEYS });
  Object.assign(rows.staff[0], { name: null, schools: [] });
  const desk = boot('#settings', { staff: rows, write: () => ok({ staff: { name: null, email: 'pat@example.test', active: false } }) });
  await desk.settle();
  await desk.go('staff');
  desk.click('set-login-edit', { 'data-id': 's1' });
  desk.type('set-login', { 'data-key': 'preset' }, 'manager');
  desk.click('set-login-off');
  assert.equal(desk.sent.length, 0);
  desk.click('set-login-off');
  await desk.settle();
  assert.deepEqual(desk.sent, [{ path: '/v1/admin/staff/s1', body: { active: false } }]);
  assert.match(desk.html(), /pat@example\.test can no longer sign in here\./);
});

test('while the staff list is not enforced, the page says so and never claims someone is locked out', async () => {
  const desk = boot('#settings', { staff: staff({ switchesEnforced: false }), write: () => ok({ staff: { name: 'Pat Alder', active: false } }) });
  await desk.settle();
  await desk.go('staff');
  assert.match(desk.html(), /saved but do not limit anyone yet/);
  desk.click('set-login-edit', { 'data-id': 's1' });
  assert.match(desk.html(), /saved but do not limit anyone yet/);
  desk.click('set-login-off');
  desk.click('set-login-off');
  await desk.settle();
  assert.match(desk.html(), /Pat Alder saved\. This does not limit anyone yet\./);
  assert.doesNotMatch(desk.html(), /can no longer sign in/);
  const live = boot('#settings');
  await live.settle();
  await live.go('staff');
  assert.doesNotMatch(live.html(), /do not limit anyone/);
});

test('staff access is look-only while changes are off', async () => {
  const rows = staff({ writeEnabled: false });
  rows.staff.forEach(row => { row.canEdit = false; });
  const desk = boot('#settings', { staff: rows });
  await desk.settle();
  await desk.go('staff');
  assert.match(desk.html(), /You can look but not edit/);
  assert.doesNotMatch(desk.html(), /set-login-edit/);
});

test('the gear follows the Settings right, not the number of schools', async () => {
  const access = { ...none, settings: true };
  const lead = boot('#today', { me: { allSchools: false, role: 'staff', locationIds: ['waunakee'], access } });
  await lead.settle();
  assert.match(lead.html(), /class="school-gear"/);
  const front = boot('#today', { me: { allSchools: false, role: 'staff', locationIds: ['waunakee'], access: none } });
  await front.settle();
  assert.doesNotMatch(front.html(), /class="school-gear"/);
  const owner = boot('#today', { me: { allSchools: true, role: 'admin', access: null } });
  await owner.settle();
  assert.match(owner.html(), /class="school-gear"/);
});

test('old settings links open the matching page, and history reads in plain words', async () => {
  const desk = boot('#settings-tax');
  await desk.settle();
  assert.match(desk.html(), /Payments · Waunakee/);
  await desk.go('history');
  assert.match(desk.html(), /Sales tax on shop sales: 5\.5% → <b>5%<\/b>/);
  assert.match(desk.html(), /Families pay the fee: off → <b>on<\/b>/);
});

test('holds families place: off, with its numbers hidden, until the switch is on', async () => {
  const mine = body();
  mine.sections.memberships.values = { ...mine.sections.memberships.values, familyHolds: false, familyHoldMinMonths: 1, familyHoldMaxDays: 70, familyHoldNoticeDays: 7, familyHoldsPerYear: 1, familyEmail: null };
  mine.sections.memberships.familyEmailNow = null;
  const desk = boot('#settings', { load: () => ok(mine) });
  await desk.settle();
  await desk.go('memberships');
  assert.match(desk.html(), /Families can place their own hold/);
  assert.doesNotMatch(desk.html(), /Longest hold for families/);
  assert.match(desk.html(), /Not filled in, so families are told to ask the front desk for it/);
  desk.set('memberships', 'familyHolds', true);
  assert.match(desk.html(), /Longest hold for families, in days/);
  desk.set('memberships', 'familyEmail', 'school@example.test');
  desk.set('memberships', 'familyHoldNoticeDays', '10');
  await desk.save('memberships');
  const last = desk.sent.at(-1)!;
  assert.deepEqual(last.body.changes, { familyHolds: true, familyHoldNoticeDays: 10, familyEmail: 'school@example.test' });
});

test('the hold setting names GymDesk only at a school the CRM does not bill', async () => {
  for (const [monthlyBilling, named] of [['on', false], ['paused', false], ['off', true]] as const) {
    const mine = body();
    mine.status = { ...mine.status, monthlyBilling };
    const desk = boot('#settings', { load: () => ok(mine) });
    await desk.settle();
    await desk.go('memberships');
    assert.match(desk.html(), /You see each one on the profile and in Pipeline, On Hold\./);
    assert.equal(/GymDesk still collects tuition/.test(desk.html()), named, monthlyBilling);
  }
});

test('payment settings say how receipts work, with no switch to set', async () => {
  const desk = boot('#settings');
  await desk.settle();
  await desk.go('payments');
  const html = desk.html();
  assert.match(html, /One-time purchases always email a receipt/);
  assert.match(html, /Monthly tuition receipts go only to parents who turn them on/);
  assert.match(html, /A declined tuition payment always emails the family/);
  assert.doesNotMatch(html, /data-key="receipts"|not being sent from the CRM yet/);
});

test('Go Ninja: the staff rules are there, and nothing for families to turn on', async () => {
  const mine = body();
  mine.sections.memberships = { ...mine.sections.memberships, goNinja: true, values: { ...mine.sections.memberships.values, familyHolds: false, familyEmail: null } } as any;
  const desk = boot('#settings', { load: () => ok(mine) });
  await desk.settle();
  await desk.go('memberships');
  assert.match(desk.html(), /Days of notice to cancel a membership/);
  assert.match(desk.html(), /Longest hold, in days/);
  assert.match(desk.html(), /Go Ninja classes are sold by the session/);
  assert.doesNotMatch(desk.html(), /set-memberships-family|Families can|Holds families place|testing cycle/);
});

test('automatic check-in is a switch and a first day, and only an owner can touch it', async () => {
  const section = (values = {}, ownerOnly: string[] = []) => ({ ...booking, values: { ...booking.values, autoCheckin: false, autoCheckinFrom: null, ...values }, ownerOnly, checkinWorks: true });
  const loaded = (row: object) => () => { const all = body(); all.sections.booking = row; return ok(all); };
  const desk = boot('#settings', { load: loaded(section()), write: (_path, sent) => ok({ section: section(sent.changes) }) });
  await desk.settle();
  await desk.go('booking');
  assert.match(desk.html(), /Check students in when class starts/);
  assert.doesNotMatch(desk.html(), /type="date"/, 'no day to pick until it is on');
  desk.set('booking', 'autoCheckin', true);
  desk.set('booking', 'autoCheckinFrom', '2027-01-02');
  await desk.save('booking');
  assert.deepEqual(desk.sent[0].body.changes, { autoCheckin: true, autoCheckinFrom: '2027-01-02' });
  assert.match(desk.html(), /type="date"[^>]*value="2027-01-02"/);
  const manager = boot('#settings', { load: loaded(section({ autoCheckin: true, autoCheckinFrom: '2027-01-02' }, ['autoCheckin', 'autoCheckinFrom'])) });
  await manager.settle();
  await manager.go('booking');
  assert.match(manager.html(), /Only an owner can change automatic check-in/);
  assert.match(manager.html(), /data-key="autoCheckin" disabled/);
  assert.match(manager.html(), /data-key="autoCheckinFrom" disabled/);
});

test('only an owner sees the new card switch as something to turn on, and it is off to start', async () => {
  const load = (ownerOnly: string[]) => () => { const page = body(); Object.assign(page.sections.payments, { ownerOnly, values: { ...page.sections.payments.values, deskNewCard: false } }); return ok(page); };
  const owner = boot('#settings', { load: load([]) });
  await owner.settle();
  await owner.go('payments');
  assert.match(owner.html(), /Take a new card at the register/);
  owner.set('payments', 'deskNewCard', true);
  await owner.save('payments');
  assert.deepEqual(owner.sent.at(-1)!.body.changes, { deskNewCard: true });
  const old = boot('#settings');
  await old.settle();
  await old.go('payments');
  assert.doesNotMatch(old.html(), /data-key="deskNewCard"[^>]*checked/, 'a CRM from before this shows it off');
});

test('a login at two schools gets a payments switch for each school, and the save says which', async () => {
  const access = { ...none, pos: true, revenue: true };
  const desk = boot('#settings', { write: () => ok({ staff: { name: 'Ty Elm', active: true } }), staff: staff({
    staff: [{ staffId: 's3', email: 'two@example.test', name: 'Ty Elm', firebaseRole: 'staff', dashRoleLabel: 'Lead', active: true, schools: ['waunakee', 'verona'], moneySchools: ['waunakee', 'verona'], preset: 'manager', presetLabel: 'Manager', access, canEdit: true }],
    schools: ['waunakee', 'verona'], canGrant: KEYS,
  }) });
  await desk.settle();
  await desk.go('staff');
  desk.click('set-login-edit', { 'data-id': 's3' });
  const switches = desk.html().match(/id="set-login-money-[a-zA-Z]+"[^>]*/g) || [];
  assert.equal(switches.length, 2, switches.join(' '));
  assert.ok(switches.every(one => / checked/.test(one)), 'both start on, as they are today');
  desk.type('set-login-money', { 'data-key': 'verona' }, false);
  desk.click('set-login-save');
  await desk.settle();
  assert.deepEqual(desk.sent.at(-1)!.body.moneySchools, ['waunakee']);
});

test('a login at one school has no payments switch for each school', async () => {
  const desk = boot('#settings');
  await desk.settle();
  await desk.go('staff');
  desk.click('set-login-edit', { 'data-id': 's1' });
  assert.doesNotMatch(desk.html(), /set-login-money-/);
});
