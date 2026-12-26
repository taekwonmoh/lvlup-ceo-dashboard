/** The live staff desk, clicked through with a stubbed server: it says "In", "Booked", or
 * "Saved" only after the server does, and it never changes anyone on a single stray tap. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, BEN, CLASS, PARENT, TODAY, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

type Sent = { method: string; path: string; body: any };
const refuse = (status: number, code: string, message = ''): Reply => ({ status, body: { error: { code, message } } });
const OFFLINE: Reply = { status: 0, body: null };
const NOON = '2026-12-24T22:32:00.000Z';
const recorded = ok({ result: 'recorded', id: 'c1', checkedInAt: NOON }, 201);

/** Boots a page and keeps every write. `special` answers the paths a test cares about. */
async function desk(hash: string, special: (sent: Sent, query: URLSearchParams) => Reply | undefined = () => undefined, width = 1280) {
  const sent: Sent[] = [];
  const page = bootDesk(hash, (path, body, method = 'GET', query = new URLSearchParams()) => {
    const call = { method, path, body };
    if (method !== 'GET') sent.push(call);
    const reply = special(call, query);
    if (reply === OFFLINE) throw new TypeError('offline');
    return reply ?? full(path);
  }, width);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  return { ...page, sent, click, posts: (path: string) => sent.filter(row => row.path === path), text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
const checkin = (reply: (body: any) => Reply) => (call: Sent) => call.path === '/v1/checkins' && call.method === 'POST' ? reply(call.body) : undefined;
const who = { 'data-id': ANA, 'data-name': 'Ana Alder', 'data-school': 'waunakee' };

test('a profile check-in is sent to the server and shows the time it recorded', async () => {
  const page = await desk('#members', checkin(() => recorded));
  await page.click('open', { 'data-id': ANA });
  assert.match(page.html(), /data-act="ci-go"/);
  await page.click('ci-go', who);
  assert.deepEqual(page.posts('/v1/checkins').map(row => row.body), [{ memberId: ANA, locationId: 'waunakee', source: 'staff' }]);
  assert.match(page.text(), /Ana Alder In at 4:32 PM/);
});

test('a class list checks a student into that class', async () => {
  const page = await desk('#today', checkin(() => recorded));
  await page.click('class-open', { 'data-id': CLASS });
  assert.match(page.html(), new RegExp(`data-act="ci-go"[^>]*data-id="${ANA}"[^>]*data-session="${CLASS}"`));
  assert.match(page.text(), /Ben Birch In at 4:32 PM/, 'someone already in shows the time, not a button');
  await page.click('ci-go', { ...who, 'data-session': CLASS });
  assert.equal(page.posts('/v1/checkins')[0].body.sessionId, CLASS);
});

test('a missed class that counts can be canceled on the class list, after a second press', async () => {
  const SEAT = 'b0000000-0000-4000-8000-0000000000b7';
  let gone = false;
  const row = (over = {}) => ({ id: SEAT, memberId: ANA, firstName: 'Ana', lastName: '<b>Alder', status: 'released', checkedInAt: null, attendance: null, ...over });
  const page = await desk('#today', call => call.path === `/v1/schedule/sessions/${CLASS}/roster` ? ok({ roster: gone ? [] : [row({ missed: true, accessNote: '' }), row({ id: 'x', memberId: 'x', firstName: 'Old', lastName: 'Way' })] })
    : call.path === `/v1/bookings/${SEAT}/cancel` ? (gone = true, ok({ cancelled: true, promotedBookingId: null })) : undefined);
  await page.click('class-open', { 'data-id': CLASS });
  // Early in the day the class is also open on the page behind the list.
  assert.deepEqual([...new Set([...page.html().matchAll(/data-act="missed-ask"[^>]*data-id="([^"]+)"/g)].map(found => found[1]))], [SEAT], 'only on the row the server marked');
  assert.doesNotMatch(page.html(), /<b>Alder/);
  await page.click('missed-ask', { 'data-id': SEAT });
  assert.equal(page.posts(`/v1/bookings/${SEAT}/cancel`).length, 0);
  assert.match(page.text(), /Cancel this booking\? Then it does not use up a class\./);
  await page.click('missed-cancel', { 'data-id': SEAT });
  assert.equal(page.posts(`/v1/bookings/${SEAT}/cancel`).length, 1);
  assert.match(page.text(), /Booking canceled\. It does not use up a class now\./);
  assert.doesNotMatch(page.html(), /missed-ask/);
});

test('the door desk finds a real student and checks them in', async () => {
  const page = await desk('#door', checkin(() => recorded));
  page.typeInto('ci-q', 'ald');
  await page.settle();
  assert.match(page.text(), /Ana Alder/);
  await page.click('ci-go', who);
  assert.equal(page.posts('/v1/checkins').length, 1);
  assert.match(page.text(), /In at 4:32 PM/);
});

test('a check-in that did not save never says In', async () => {
  for (const [reply, says] of [
    [refuse(503, 'checkin_disabled'), /not turned on yet, so Ana Alder was not checked in/],
    [refuse(409, 'inactive_membership'), /no active membership at .*Nothing was recorded/],
    [refuse(409, 'waiver_required'), /needs to sign a waiver first/],
    [refuse(500, 'internal'), /did not save/],
    [ok({ result: 'refused' }), /did not save/],
    [OFFLINE, /The CRM did not answer/],
  ] as [Reply, RegExp][]) {
    const page = await desk('#members', checkin(() => reply));
    await page.click('open', { 'data-id': ANA });
    await page.click('ci-go', who);
    assert.match(page.text(), says);
    assert.doesNotMatch(page.text(), /Ana Alder (Already in|In) at/);
  }
});

test('a second tap says they are already in, and Undo removes only what this desk recorded', async () => {
  const again = await desk('#members', checkin(() => ok({ result: 'duplicate', id: 'c1', checkedInAt: NOON })));
  await again.click('open', { 'data-id': ANA });
  await again.click('ci-go', who);
  assert.match(again.text(), /Already in at 4:32 PM/);
  assert.doesNotMatch(again.html(), /data-act="ci-undo"/);

  const page = await desk('#members', call => call.method === 'DELETE' ? ok({ undone: true }) : checkin(() => recorded)(call));
  await page.click('open', { 'data-id': ANA });
  await page.click('ci-go', who);
  await page.click('ci-undo');
  assert.equal(page.sent.filter(row => row.method === 'DELETE')[0].path, '/v1/checkins/c1');
  assert.match(page.text(), /Check-in removed/);
  assert.match(page.html(), /data-act="ci-go"/);
});

test('a student on hold is checked in only when staff choose to', async () => {
  const page = await desk('#members', checkin(body => body.checkinOverride ? recorded : refuse(409, 'membership_frozen')));
  await page.click('open', { 'data-id': ANA });
  await page.click('ci-go', who);
  assert.match(page.text(), /on hold\. Nothing was recorded/);
  assert.equal(page.posts('/v1/checkins')[0].body.checkinOverride, undefined);
  await page.click('ci-anyway', who);
  assert.equal(page.posts('/v1/checkins')[1].body.checkinOverride, true);
  assert.match(page.text(), /In at 4:32 PM/);
});

const BOOK = `/v1/sessions/${CLASS}/bookings`;
async function booking(reply: (body: any) => Reply) {
  const page = await desk('#members', call => call.path === BOOK ? reply(call.body) : undefined);
  await page.click('open', { 'data-id': ANA });
  page.fields['cb-session'] = CLASS;
  return page;
}

test('booking a student without a card asks for a reason, then sends it', async () => {
  const page = await booking(body => body.overrideReason ? ok({ bookings: [{ id: 'b', status: 'booked' }] }, 201) : refuse(409, 'override_reason_required'));
  await page.click('cb-book', { 'data-id': ANA });
  assert.match(page.text(), /Reason for booking anyway/);
  assert.doesNotMatch(page.text(), /Booked:/);
  page.fields['cb-reason'] = 'ok';
  await page.click('cb-book', { 'data-id': ANA });
  assert.equal(page.posts(BOOK).length, 1, 'a two letter reason is not sent');
  page.fields['cb-reason'] = 'Card is coming Friday';
  await page.click('cb-book', { 'data-id': ANA });
  assert.deepEqual(page.posts(BOOK)[1].body, { memberId: ANA, overrideReason: 'Card is coming Friday' });
  assert.match(page.text(), /Booked:/);
});

test('a class past the membership asks for a short reason, and the reason goes with that class only', async () => {
  const says = 'Ana Alder: Class 3 this week. The membership gives 2. Write a short reason to book anyway.';
  const page = await booking(body => body.accessReason ? ok({ bookings: [{ id: 'b', status: 'booked' }] }, 201) : refuse(409, 'class_access_reason', says));
  await page.click('cb-book', { 'data-id': ANA });
  assert.ok(page.text().includes(says));
  assert.match(page.text(), /Reason for the extra class.*Book anyway/);
  await page.click('cb-book', { 'data-id': ANA });
  assert.equal(page.posts(BOOK).length, 1, 'an empty reason is not sent');
  page.fields['cb-limit'] = 'Makeup';
  await page.click('cb-book', { 'data-id': ANA });
  assert.deepEqual(page.posts(BOOK)[1].body, { memberId: ANA, accessReason: 'Makeup' });
  assert.match(page.text(), /Booked:/);
  assert.doesNotMatch(page.text(), /Reason for the extra class/);
});

test('a check-in past the membership is saved, and the note is shown beside it', async () => {
  const page = await desk('#members', checkin(() => ({ ...recorded, body: { ...(recorded.body as object), accessNote: 'Class 3 this week. The <b>membership</b> gives 2.' } })));
  await page.click('open', { 'data-id': ANA });
  await page.click('ci-go', who);
  assert.match(page.text(), /Ana Alder In at 4:32 PM/);
  assert.match(page.html(), /class="ci-note">Class 3 this week\. The &lt;b&gt;/);
});

test('booking says waitlist, refused, or no answer exactly as the server did', async () => {
  for (const [reply, says] of [
    [ok({ bookings: [{ id: 'b', status: 'waitlist' }] }, 201), /On the waitlist for/],
    [refuse(409, 'no_payment_method', 'Add a card first.'), /Add a card first\. Nothing was booked/],
    [refuse(403, 'forbidden', 'Your login cannot book classes.'), /Nothing was booked/],
    [refuse(409, 'account_check', 'Something on this account needs a look before booking. Ask an owner.'), /needs a look before booking\. Ask an owner\. Nothing was booked/],
    [refuse(409, 'override_reason_required', 'Something on this account needs a look. Write a reason to book anyway.'), /needs a look\. Write a reason to book anyway\./],
    [OFFLINE, /The CRM did not answer/],
  ] as [Reply, RegExp][]) {
    const page = await booking(() => reply);
    await page.click('cb-book', { 'data-id': ANA });
    assert.match(page.text(), says);
    assert.doesNotMatch(page.text(), /Booked:/);
    if (/needs a look/.test(says.source)) assert.doesNotMatch(page.text(), /past-due/, 'payments are not on this login there');
  }
});

test('editing a student starts from their real details and sends only the change', async () => {
  const page = await desk('#members', call => call.path === '/v1/profile/edit' ? ok({ persisted: true }) : undefined);
  await page.click('open', { 'data-id': ANA });
  await page.click('me-member');
  assert.match(page.html(), /id="me-firstName"[^>]*value="Ana"/);
  assert.match(page.html(), /id="me-addressLine1"[^>]*value="1 Oak St"/);
  page.fields['me-addressLine1'] = '9 Elm St';
  await page.click('me-save');
  assert.deepEqual(page.posts('/v1/profile/edit').map(row => row.body), [{ memberId: ANA, patch: { addressLine1: '9 Elm St' } }]);
  assert.match(page.text(), /Student details saved/);
});

test('an edit the server did not keep stays open and says so', async () => {
  for (const [reply, says] of [
    [ok({ persisted: false, dryRun: true }), /Nothing was saved\./],
    [refuse(403, 'forbidden', 'A school lead changes names.'), /A school lead changes names\./],
    [OFFLINE, /The CRM did not answer/],
  ] as [Reply, RegExp][]) {
    const page = await desk('#members', call => call.path === '/v1/profile/edit' ? reply : undefined);
    await page.click('open', { 'data-id': ANA });
    await page.click('me-member');
    page.fields['me-addressLine1'] = '9 Elm St';
    await page.click('me-save');
    assert.match(page.text(), says);
    assert.doesNotMatch(page.text(), /details saved/);
    assert.match(page.html(), /id="me-addressLine1"[^>]*value="9 Elm St"/, 'what was typed is still there');
  }
});

test('a parent phone is saved to that parent, and a front desk login is not offered names or emails', async () => {
  const path = `/v1/desk/members/${ANA}/guardians/${PARENT}`;
  const page = await desk('#members', call => call.path === path ? ok({ saved: true })
    : call.path === '/v1/me' ? ok({ role: 'staff', platformRole: 'front_desk', email: 'kim@example.test', locationIds: ['waunakee'] }) : undefined);
  await page.click('open', { 'data-id': ANA });
  await page.click('me-parent', { 'data-id': PARENT });
  assert.doesNotMatch(page.html(), /id="me-(firstName|email)"/);
  page.fields['me-phone'] = '608-555-0199';
  await page.click('me-save');
  assert.deepEqual(page.sent.filter(row => row.path === path), [{ method: 'PATCH', path, body: { phone: '608-555-0199' } }]);
  assert.match(page.text(), /Parent saved/);
});

test('the bubble in the member list opens a text to that student', async () => {
  const page = await desk('#members');
  assert.match(page.html(), new RegExp(`data-act="compose-member"[^>]*data-channel="text"[^>]*data-id="${ANA}"`));
  await page.click('compose-member', { 'data-id': ANA, 'data-channel': 'text' });
  assert.match(page.html(), /id="compose-body"|<textarea/);
  assert.match(page.text(), /Ana Alder/);
});

test('hold and cancel ask first, and nothing changes until the form is complete', async () => {
  for (const [tx, fields, body] of [
    ['hold', { 'ps-reason': 'travel', 'ps-date': '2027-02-01' }, { memberId: ANA, reason: 'travel', resumeOn: '2027-02-01' }],
    ['cancel', { 'ps-reason': 'Moving away', 'ps-date': TODAY }, { memberId: ANA, reason: 'Moving away', canceledOn: TODAY }],
  ] as [string, Record<string, string>, unknown][]) {
    const page = await desk('#pipeline', call => call.path === '/v1/members/pipeline/' + tx ? ok({ ok: true }) : undefined);
    await page.click('pipe-transition', { 'data-tx': tx, 'data-id': ANA });
    assert.equal(page.sent.length, 0);
    page.fields['ps-reason'] = '';
    await page.click('ps-go');
    assert.equal(page.sent.length, 0);
    Object.assign(page.fields, fields);
    await page.click('ps-go');
    assert.deepEqual(page.sent, [{ method: 'POST', path: '/v1/members/pipeline/' + tx, body }]);
  }
});

test('making a lead a member opens the enrollment form for that lead, and saves nothing by itself', async () => {
  const page = await desk('#leads');
  const opened: unknown[][] = [];
  Object.assign(page.context, { CrmEnrollLive: { open: (_: unknown, school: string, lead: string) => opened.push([school, lead]) } });
  await page.click('pipe-transition', { 'data-tx': 'convert', 'data-id': 'l1' });
  assert.equal(opened.length, 1);
  assert.equal(opened[0][1], 'l1');
  assert.equal(page.sent.length, 0);
});

test('a stage change the server refused is not reported as done', async () => {
  const page = await desk('#leads', call => call.path === '/v1/members/pipeline/book-trial' ? refuse(503, 'pipeline_write_disabled') : undefined);
  await page.click('pipe-transition', { 'data-tx': 'book-trial', 'data-id': 'l1' });
  await page.click('ps-go');
  assert.equal(page.posts('/v1/members/pipeline/book-trial')[0].body.trialOn, TODAY);
  assert.match(page.text(), /turned off, so nothing was saved/);
  assert.doesNotMatch(page.text(), /Trial booked/);
});

test('each page asks for the same thing once', async () => {
  for (const hash of ['#today', '#members', '#leads', '#radar', '#door', '#map', '#funnel', '#testing', '#messages']) {
    // The party board is asked once for each Go Ninja location.
    const boards: string[] = [];
    const page = await desk(hash, (call, query) => { if (call.path === '/v1/parties/board') boards.push(String(query.get('locationId'))); return undefined; });
    const seen = page.paths().filter(path => path !== '/v1/parties/board');
    const twice = [...new Set(seen.filter((path, i) => seen.indexOf(path) !== i))];
    assert.deepEqual([twice, new Set(boards).size], [[], boards.length], hash);
  }
});

test('another student’s check-in is shown under their own name, never as this one’s', async () => {
  const page = await desk('#members', checkin(() => recorded));
  await page.click('ci-go', { 'data-id': BEN, 'data-name': 'Ben Birch', 'data-school': 'verona' });
  await page.click('open', { 'data-id': ANA });
  assert.match(page.text(), /Ben Birch In at 4:32 PM/);
  assert.doesNotMatch(page.text(), /Ana Alder In at/);
  assert.match(page.html(), new RegExp(`data-act="ci-go" data-id="${ANA}"`));
});

test('a refusal is shown even when another student’s profile is open', async () => {
  const page = await desk('#members', checkin(() => refuse(409, 'waiver_required')));
  await page.click('open', { 'data-id': BEN });
  await page.click('cmd-open');
  page.typeInto('cmd-q', 'ana');
  await page.settle();
  await page.click('ci-go', who);
  assert.equal(page.posts('/v1/checkins').length, 1);
  assert.match(page.html(), /class="drawer"/);
  assert.match(page.text(), /Ana Alder needs to sign a waiver first\. Nothing was recorded/);

  // The same when the other profile was opened while the server was still thinking.
  const quick = await desk('#members', checkin(() => refuse(500, 'internal')));
  await quick.click('open', { 'data-id': ANA });
  const waiting = quick.click('ci-go', who);
  await quick.click('open', { 'data-id': BEN });
  await waiting;
  assert.match(quick.text(), /Ana Alder was not checked in/);
});

test('someone who came with no time on record is not given one', async () => {
  const page = await desk('#door', call => {
    if (call.path !== '/v1/desk/today') return undefined;
    const day = full(call.path);
    const body = day.body as any;
    return { ...day, body: { ...body, recentCheckins: [{ ...body.recentCheckins[0], memberId: ANA, firstName: 'Ana', lastName: 'Alder', at: null }] } };
  });
  assert.match(page.text(), /Ana Alder .*Came today/);
  assert.doesNotMatch(page.text(), /In at/);
  page.typeInto('ci-q', 'ald');
  await page.settle();
  assert.doesNotMatch(page.html(), /data-act="ci-go"/, 'the same visit is not checked in twice');
});

test('a student on hold who also owes money can be booked once both are accepted', async () => {
  const page = await booking(body => !body.checkinOverride ? refuse(409, 'membership_frozen')
    : !body.overrideReason ? refuse(409, 'override_reason_required') : ok({ bookings: [{ id: 'b', status: 'booked' }] }, 201));
  await page.click('cb-book', { 'data-id': ANA });
  await page.click('cb-book', { 'data-id': ANA });
  page.fields['cb-reason'] = 'Card is coming Friday';
  await page.click('cb-book', { 'data-id': ANA });
  assert.deepEqual(page.posts(BOOK).map(row => row.body), [
    { memberId: ANA }, { memberId: ANA, checkinOverride: true }, { memberId: ANA, checkinOverride: true, overrideReason: 'Card is coming Friday' },
  ]);
  assert.match(page.text(), /Booked:/);
});

test('what was accepted for one class is not carried to the next', async () => {
  const page = await booking(() => refuse(409, 'membership_frozen'));
  await page.click('cb-book', { 'data-id': ANA });
  const other = '00000000-0000-4000-8000-0000000000a2';
  page.typeInto('cb-session', other, { 'data-cb': 'session' });
  await page.click('cb-book', { 'data-id': ANA });
  assert.deepEqual(page.posts(`/v1/sessions/${other}/bookings`).map(row => row.body), [{ memberId: ANA }]);
});

test('a front desk login is not offered the student email, which opens the family account', async () => {
  const page = await desk('#members', call => call.path === '/v1/me' ? ok({ role: 'staff', platformRole: 'front_desk', email: 'kim@example.test', locationIds: ['waunakee'] }) : undefined);
  await page.click('open', { 'data-id': ANA });
  await page.click('me-member');
  assert.match(page.html(), /id="me-addressLine1"/);
  assert.doesNotMatch(page.html(), /id="me-email"/);
});

test('a profile opened without the member list waits for the student’s own school', async () => {
  const detail = '/v1/desk/members/' + ANA;
  let broken = true;
  const page = await desk('#today', call => call.path === '/v1/members' ? refuse(500, 'internal')
    : call.path !== detail ? undefined : broken ? refuse(500, 'internal') : ok({ ...full(detail).body as object, locationId: 'verona' }));
  await page.click('class-open', { 'data-id': CLASS });
  await page.click('open-member', { 'data-id': ANA, 'data-name': 'Ana Alder' });
  const profile = () => page.html().slice(page.html().indexOf('class="drawer"'));
  assert.match(profile(), /<h1>Ana Alder<\/h1>/);
  assert.doesNotMatch(profile(), /data-act="(ci-go|profile-charge|cb-book)"/);
  assert.doesNotMatch(profile(), /Waunakee/);
  broken = false;
  await page.click('retry-profile');
  assert.match(profile(), new RegExp(`data-act="ci-go" data-id="${ANA}" data-name="Ana Alder" data-school="verona"`));
  assert.match(profile(), /data-act="profile-charge"/);
});

test('picking a school on the radar does not hide absent students on Today', async () => {
  const page = await desk('#radar', (call, query) => call.path === '/v1/retention-radar' && query.get('school') === 'verona' ? ok({ rows: [], summary: { urgent: 0, bySchool: [] } }) : undefined);
  await page.click('rr-school', { 'data-id': 'verona' });
  assert.match(page.text(), /No students in this filter/);
  await page.click('tab', { 'data-tab': 'today' });
  assert.match(page.text(), /1 student has been away 14 days or more/);
});

test('Today says apart who has been away and who has no class on record', async () => {
  const sum = { urgent: 5, away: 3, noClass: 2, bySchool: [{ locationId: 'waunakee', urgent: 5, away: 1, noClass: 2 }] };
  const page = await desk('#today', call => call.path === '/v1/retention-radar' ? ok({ rows: [], summary: sum }) : undefined);
  assert.match(page.text(), /3 students have been away 14 days or more/);
  assert.match(page.text(), /2 students have no class on record/);
  assert.doesNotMatch(page.text(), /5 students/);
});

test('a note is saved once, also when Add note is tapped twice, and a note that did not save can be sent again', async () => {
  let bad = true;
  const page = await desk('#member/' + ANA, call => call.method === 'POST' && call.path.endsWith('/notes') ? (bad ? { status: 500, body: {} } : ok({ id: 'n9' })) : undefined);
  const notes = () => page.sent.filter(row => row.method === 'POST' && row.path.endsWith('/notes')).length;
  page.typeInto('note-add-body', 'Mom called', { 'data-note-for': ANA });
  page.click('note-add');
  await page.click('note-add');
  assert.equal(notes(), 1);
  bad = false;
  page.click('note-add');
  await page.click('note-add');
  assert.equal(notes(), 2, 'the first one was refused, so it may be sent again');
});

test('a cancellation or link that did not load is never reported as none', async () => {
  let broken = true;
  const cancel = `/v1/members/${ANA}/scheduled-cancel`;
  const page = await desk('#members', call => call.path === cancel || call.path === '/v1/card-update-links' ? (broken ? refuse(500, 'internal') : undefined) : undefined);
  await page.click('open', { 'data-id': ANA });
  assert.doesNotMatch(page.text(), /No cancellation is scheduled|No card-update links yet/);
  assert.match(page.text(), /a cancellation may be scheduled/);
  broken = false;
  await page.click('retry-cancel');
  await page.click('retry-cardlinks');
  assert.match(page.text(), /No cancellation is scheduled/);
  assert.match(page.text(), /No card-update links yet/);
});

test('a class text goes to the members booked in it, and a copy of the class is not offered', async () => {
  const page = await desk('#today');
  await page.click('class-open', { 'data-id': CLASS });
  assert.doesNotMatch(page.html(), /Duplicate session/);
  await page.click('compose-class', { 'data-id': CLASS, 'data-channel': 'text' });
  const sheet = page.html().slice(page.html().indexOf('compose-sheet'));
  assert.match(sheet, /Ana Alder/);
  assert.match(sheet, /Ben Birch/);
  assert.doesNotMatch(sheet, /Omar Reed|Nia Fox/);
  assert.match(page.text(), /Trial students are not on this message/);
});

test('End hold says off hold only when the membership is active again', async () => {
  for (const [membershipActive, says] of [[true, /Off hold\./], [false, /no active membership/]] as [boolean, RegExp][]) {
    const page = await desk('#pipeline', call => call.path === '/v1/members/pipeline/resume' ? ok({ status: 'active', membershipActive }) : undefined);
    await page.click('pipe-transition', { 'data-tx': 'resume', 'data-id': ANA });
    await page.click('ps-go');
    assert.match(page.text(), says);
    if (!membershipActive) assert.doesNotMatch(page.text(), /Off hold\./);
  }
});

test('a live profile has one of each: the family view, the next bill, and cards that never read as none until they load', async () => {
  const page = await desk('#members', call => call.path === '/v1/payment-methods' ? refuse(500, 'x') : undefined);
  await page.click('open', { 'data-id': ANA });
  const drawer = page.html().slice(page.html().indexOf('class="sheet-pin"'));
  const times = (what: RegExp) => (drawer.match(what) || []).length;
  assert.equal(times(/data-act="view-as"/g), 1);
  assert.equal(times(/<h2>Upcoming payment<\/h2>/g), 1);
  assert.match(page.text(), /Upcoming payment Standard/);
  assert.doesNotMatch(page.text(), /No card on file|No saved payment methods|Loading payment methods/);
});

test('the live desk enrolls on the real form, never the practice one', async () => {
  const page = await desk('#today');
  assert.match(page.html(), /data-act="open-enroll">Enroll a student</);
  assert.doesNotMatch(page.html(), /data-act="open-giftcards"/);
  const opened: string[] = [];
  Object.assign(page.context, { CrmEnrollLive: { open: () => opened.push('live') }, CrmEnroll: { openDesk: () => opened.push('practice') }, CrmGiftCards: { openDesk: () => opened.push('gift card') } });
  await page.click('open-enroll');
  await page.click('open-giftcards');
  assert.deepEqual(opened, ['live']);
});

test('a live profile shows the real waiver, classes since the last belt, and one way to book', async () => {
  const cls = (id: string, title: string, ageMin: number | null, ageMax: number | null) => ({
    id, title, ageMin, ageMax, locationId: 'waunakee', date: TODAY, time: '23:59', dur: 45, capacity: 20, booked: 0, waitlisted: 0, status: 'scheduled', instructor: '', program: 'Taekwondo',
  });
  const page = await desk('#members', call => {
    if (call.path === '/v1/schedule/sessions') return ok({ sessions: [cls(CLASS, 'Kids Class', 7, 12), cls('00000000-0000-4000-8000-0000000000a3', 'Adult Class', 13, null)] });
    if (call.path === `/v1/waivers/member/${ANA}`) return ok({ member: { id: ANA }, status: 'missing', blocked: true, needs: [{ title: 'Waiver' }], signed: [] });
    if (call.path === '/v1/desk/members/' + ANA) {
      const reply = full(call.path) as { status: number; body: any };
      return ok({ ...reply.body, profile: { ...reply.body.profile, classesSinceRank: 9 } });
    }
    return undefined;
  });
  await page.click('open', { 'data-id': ANA });
  assert.match(page.text(), /Waiver missing This student cannot be booked or checked in until it is signed/);
  assert.match(page.text(), /9 classes since the last promotion/);
  assert.equal(page.html().split('Book a class</h2>').length, 2);
  assert.match(page.html(), /Kids Class/);
  assert.doesNotMatch(page.html(), /Adult Class/, 'Ana is 10');
});
