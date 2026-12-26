/** The student's page: what is at the top, who sees money, brothers and sisters, and the small links. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANA, CLASS, EVENT, full, ok, PROFILE, TODAY } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const [ABE, GUS, FAR] = [21, 22, 23].map(n => '00000000-0000-4000-8000-0000000000' + n);
const DECLINED = { kind: 'declined', tone: 'bad', title: 'Payment declined Dec 20', text: '$159.00. The card has expired.' };
const TOP = {
  nextPayment: { on: '2027-01-05', amountCents: 15900, feeCents: 0, how: 'saved', methodLabel: 'Visa ending 1234' },
  alerts: [DECLINED, { kind: 'medical', tone: 'warn', title: 'Medical note', text: 'Peanuts' }],
};
const kid = (id: string, firstName: string, more = {}) => ({ id, firstName, lastName: 'Alder', status: 'active', locationId: 'waunakee', ...more });
const pack = (over: Record<string, unknown> = {}) => ({
  memberId: ANA, familyId: '00000000-0000-4000-8000-0000000000f1', locationId: 'waunakee', canSeeMoney: true, canSeeFamilyHolds: true, upcoming: { amountCents: 15900, nextBillOn: '2027-01-05', planName: 'Standard' }, memberships: [], payments: [],
  attendance: [], contacts: [], profile: PROFILE, charges: false, sample: false,
  family: { guardians: [], members: [kid(ANA, 'Ana'), kid(ABE, 'Abe'), kid(GUS, 'Gus', { status: 'cancelled' }), kid(FAR, 'Fay', { locationId: 'deforest' })] }, top: TOP, ...over,
});
const open = (desk: Record<string, unknown>, more: (call: Sent) => Reply | undefined = () => undefined) =>
  openDesk('#member/' + ANA, full, call => more(call) || (call.path.startsWith('/v1/desk/members/') ? ok(desk) : undefined));
const drawer = (page: { html: () => string }) => page.html().split('class="drawer"')[1] || '';
const top = (page: { html: () => string }) => drawer(page).split('<header class="member-top">')[1].split('</header>')[0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

test('the declined payment and the next payment are at the top, above everything else', async () => {
  const page = await open(pack());
  assert.match(top(page), /Ana Alder Active Age 10 · Orange Belt · .*Waunakee.*Next payment Jan 5, \$159\.00 , Visa ending 1234.*Payment declined Dec 20 \$159\.00\. The card has expired\..*Medical note Peanuts/);
  assert.match(drawer(page), /class="mt-alert bad" role="alert"/);
  const all = drawer(page);
  assert.ok(all.indexOf('mt-alerts') < all.indexOf('Book a class') && all.indexOf('mt-alerts') < all.indexOf('data-channel="text"'));
});

test('a fee is named after what pays, card or bank account', async () => {
  for (const [bank, says] of [[true, /\$160\.27 with the bank fee, Bank account ending 2022/], [false, /\$160\.27 with the card fee, /]] as const) {
    const page = await open(pack({ top: { nextPayment: { on: '2027-01-05', amountCents: 16027, feeCents: 127, bank, how: 'saved', methodLabel: bank ? 'Bank account ending 2022' : 'Visa ending 1234' }, alerts: [] } }));
    assert.match(top(page).replace(/ , /g, ', '), says);
  }
});

test('a login without payment rights sees no payment and no declined card, even if one were sent', async () => {
  const page = await open(pack({ canSeeMoney: false }));
  assert.match(top(page), /Medical note Peanuts/);
  assert.doesNotMatch(top(page), /declined|Next payment|\$|Visa|Payments/);
});

test('an older server sends no top part, and the page still opens', async () => {
  const page = await open(pack({ top: undefined }));
  assert.match(top(page), /Ana Alder/);
  assert.doesNotMatch(drawer(page), /mt-alerts|mt-next/);
});

test('without its file the page opens as before', async () => {
  const page = await open(pack());
  (page.context as any).CrmMemberTop = undefined;
  await page.click('close');
  await page.click('open', { 'data-id': ANA });
  assert.match(drawer(page), /class="who-head"/);
  assert.match(drawer(page), /data-act="ci-go"/);
});

test('a sister is checked in from her brother’s page, and each child of Check in all has an own request and Undo', async () => {
  const taken: string[] = [];
  const page = await open(pack(), call => {
    if (call.path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false });
    if (call.method === 'POST' && call.path === '/v1/checkins') { taken.push((call.body as any).memberId); return ok({ result: 'recorded', id: 'c-' + (call.body as any).memberId, checkedInAt: TODAY + 'T22:32:00.000Z' }); }
    if (call.method === 'DELETE') { taken.push('undo ' + call.path.split('/').pop()); return ok({ removed: true }); }
    return undefined;
  });
  assert.doesNotMatch(top(page), /Fay/, 'a brother at a school this login may not open is not named');
  assert.match(top(page), /Brothers and sisters Check in all 2 Abe Check in Gus Canceled/);
  await page.click('ci-go', { 'data-id': ABE, 'data-name': 'Abe Alder', 'data-school': 'waunakee' });
  assert.deepEqual(taken, [ABE]);
  assert.match(drawer(page), /<strong>Abe Alder<\/strong> In at/);
  assert.doesNotMatch(top(page), /Check in all/, 'one left, so its own button is enough');
  await page.click('ci-undo', { 'data-id': ABE });
  taken.length = 0;
  await page.click('mt-all');
  assert.deepEqual(taken, [ANA, ABE]);
  for (const id of [ANA, ABE]) assert.match(drawer(page), new RegExp('data-act="ci-undo" data-id="' + id + '"'));
  await page.click('ci-undo', { 'data-id': ANA });
  assert.equal(taken[2], 'undo c-' + ANA);
  assert.match(drawer(page), /<strong>Abe Alder<\/strong> In at/, 'the other child stays in');
});

test('the small links open the form, and nothing is saved until its own button', async () => {
  const page = await open(pack(), call => call.path === '/v1/members/pipeline/hold' && call.method === 'POST' ? ok({ status: 'hold' }) : undefined);
  const small = drawer(page).split('class="mt-small"')[1];
  assert.match(small, />Place on hold<.*>Cancel membership</);
  assert.doesNotMatch(drawer(page), /Pipeline/);
  const before = page.sent.length;
  await page.click('pipe-transition', { 'data-tx': 'hold', 'data-id': ANA });
  assert.match(drawer(page), /Put this student on hold/);
  await page.click('ps-close');
  assert.equal(page.sent.length, before);
  assert.match(drawer(page), />Place on hold</);
});

test('hold, resume, bring back: only the link that fits, and none at Go Ninja', async () => {
  const links = async (status: string, more: Record<string, unknown> = {}, school = 'waunakee') => {
    const page = await open(pack({ locationId: school, family: { guardians: [], members: [kid(ANA, 'Ana', { status, locationId: school })] }, ...more }), call => call.path === '/v1/staff/me' ? ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee', 'goninjaW', 'goninjaV'], allSchools: true })
      : call.path === '/v1/members' ? ok({ members: [{ id: ANA, firstName: 'Ana', lastName: 'Alder', locationId: school, status }] }) : undefined);
    return [...drawer(page).matchAll(/data-act="pipe-transition" data-tx="(\w+)"/g)].map(row => row[1]).join();
  };
  assert.equal(await links('active'), 'hold,cancel');
  assert.equal(await links('hold'), 'resume');
  assert.equal(await links('active', { profile: { ...PROFILE, status: 'hold' } }), 'cancel', 'a hold the family placed is changed on that hold');
  assert.equal(await links('cancelled'), 'reactivate');
  for (const school of ['goninjaW', 'goninjaV']) for (const status of ['active', 'hold', 'cancelled']) assert.equal(await links(status, {}, school), '');
});

test('a class that was booked and came to is one line', async () => {
  const visit = (source: string, more = {}) => ({ date: '2026-12-22', className: 'Color Belts', locationId: 'waunakee', source, ...more });
  const page = await open(pack({ attendance: [visit('booking', { status: 'booked' }), visit('checkin'), visit('booking', { status: 'cancelled', className: 'Sparring' }), visit('booking', { status: 'booked', className: 'Sparring' }), visit('checkin', { date: '2026-12-21' })] }));
  const rows = drawer(page).split('visit-list">')[1].split('<h2')[0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.match(rows, /^Color Belts [^·]*Dec 22 · checked in Sparring [^·]*Dec 22 · booked Color Belts [^·]*Dec 21 · checked in$/);
});

test('the student opens over the class list and the event list, and closing shows the list again', async () => {
  const signedUp = ok({ eventId: EVENT, capacity: 9, registered: 2, checking: [], attendees: [
    { id: 'r1', memberId: ANA, name: 'Ana Alder', kind: 'member', status: 'registered', home_location_id: 'waunakee' }, { id: 'r2', memberId: null, name: 'Riley Guest', kind: 'lead', status: 'registered' }] });
  for (const [hash, sheet] of [['#class/' + CLASS, 'roster-sheet'], ['#event/' + EVENT, 'event-sheet']]) {
    const page = await openDesk(hash, full, call => call.path.startsWith('/v1/desk/members/') ? ok(pack()) : call.path === `/v1/events/${EVENT}/roster` ? signedUp : undefined);
    if (sheet === 'event-sheet') await assert.rejects(page.tap('open-member', 'Riley Guest'), /no open-member/, 'a guest has no page');
    await page.tap(sheet === 'roster-sheet' ? 'cl-open' : 'open-member', 'Ana Alder');
    const html = page.html();
    assert.ok(html.indexOf(sheet) > 0 && html.indexOf('class="drawer"') > html.indexOf(sheet), sheet + ' is behind the student');
    await page.click('pm-add', { 'data-id': ANA });
    assert.ok(page.html().indexOf('pm-sheet') > page.html().indexOf('class="drawer"'), 'the card form is in front of the student');
    page.back(); await page.settle();
    await page.click('close');
    assert.match(page.html(), new RegExp(sheet));
    assert.doesNotMatch(page.html(), /class="drawer"/);
  }
});

test('the family’s own messages are on the page, and nobody else’s', async () => {
  const chat = (id: string, more: Record<string, unknown>) => ({ id, channel: 'sms', address: '+16085550142', name: 'Pat Alder', memberId: null, preview: 'We are late', lastFrom: 'them', at: TODAY + 'T20:00:00Z', unread: 1, ...more });
  const page = await open(pack({ family: { members: [kid(ANA, 'Ana')], guardians: [{ id: 'g', firstName: 'Pat', lastName: 'Alder', phones: ['(608) 555-0142'], emails: [], gets: [] }] } }), call => call.path.startsWith('/v1/messages/conversations')
    ? ok({ conversations: [chat('in_1', {}), chat('in_2', { address: '+16085550999', name: 'Someone Else', preview: 'Other family' }), chat('in_3', { channel: 'email', address: 'x@example.test', memberId: ANA, preview: 'By student' })] }) : undefined);
  const part = drawer(page).split('id="part-messages"')[1].split('id="part-notes"')[0];
  assert.match(part, /We are late/);
  assert.match(part, /By student/);
  assert.doesNotMatch(part, /Other family/);
});

test('Check in all is only for this school. A sister at another school keeps her own button', async () => {
  const taken: string[] = [];
  const page = await open(pack(), call => {
    if (call.path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee', 'deforest'], allSchools: false });
    if (call.method === 'POST' && call.path === '/v1/checkins') { taken.push((call.body as any).memberId); return ok({ result: 'recorded', id: 'c', checkedInAt: TODAY + 'T22:32:00.000Z' }); }
    return undefined;
  });
  assert.match(top(page), /Fay LVLUP DeForest Check in|Fay DeForest Check in/);
  assert.match(top(page), /Check in all 2/);
  await page.click('mt-all');
  assert.deepEqual(taken, [ANA, ABE]);
});

test('a note being written stays through a check-in, belongs to one student, and goes when it is saved', async () => {
  let refuse = true;
  const page = await open(pack(), call => call.method === 'POST' && call.path === '/v1/checkins' ? ok({ result: 'recorded', id: 'c', checkedInAt: TODAY + 'T22:32:00.000Z' })
    : call.method === 'POST' && call.path.endsWith('/notes') ? (refuse ? { status: 500, body: {} } : ok({ id: 'n9' })) : undefined);
  const box = () => /<textarea id="note-add-body"[^>]*>([^<]*)</.exec(drawer(page))?.[1];
  page.typeInto('note-add-body', 'Mom called <b>', { 'data-note-for': ANA });
  await page.click('ci-go', { 'data-id': ABE, 'data-name': 'Abe Alder', 'data-school': 'waunakee' });
  assert.equal(box(), 'Mom called &lt;b&gt;');
  await page.click('open', { 'data-id': ABE });
  assert.equal(box(), '');
  await page.click('open', { 'data-id': ANA });
  await page.click('note-add');
  assert.equal(box(), 'Mom called &lt;b&gt;', 'not saved, so not gone');
  refuse = false;
  await page.click('note-add');
  assert.equal(box(), '');
});

test('a student without a belt is told as that, not as "Member"', async () => {
  const page = await open(pack({ profile: { ...PROFILE, rank: '' } }), call => call.path === '/v1/members' ? ok({ members: [{ id: ANA, firstName: 'Ana', lastName: 'Alder', locationId: 'waunakee', status: 'active' }] }) : undefined);
  const belt = drawer(page).split('id="part-belt"')[1].split('<h2')[0].split('id="part-payments"')[0];
  assert.match(belt, /No belt on file\./);
  assert.doesNotMatch(belt, /Member/);
});

test('the bar keeps a check-in that failed, and drops a good one on another page', async () => {
  let fails = true;
  const page = await open(pack(), call => call.path === '/v1/checkins' ? (fails ? { status: 500, body: {} } : ok({ result: 'recorded', id: 'c', checkedInAt: TODAY + 'T22:32:00.000Z' })) : undefined);
  const bar = () => (page.html().split('class="ci-bar"')[1] || '').split('class="cmd-layer"')[0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  await page.click('ci-go', { 'data-id': ANA, 'data-name': 'Ana Alder', 'data-school': 'waunakee' });
  fails = false;
  await page.click('ci-go', { 'data-id': ABE, 'data-name': 'Abe Alder', 'data-school': 'waunakee' });
  assert.match(bar(), /Ana Alder was not checked in\. Try again Close Abe Alder In at 4:32 PM Undo Close/);
  await page.click('open-pos');
  assert.match(bar(), /Ana Alder was not checked in/);
  assert.doesNotMatch(bar(), /Abe/);
});

test('on an event list, a student at a school this login may not see is only a name', async () => {
  const page = await openDesk('#event/' + EVENT, full, call => call.path === '/v1/staff/me' ? ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false })
    : call.path === `/v1/events/${EVENT}/roster` ? ok({ eventId: EVENT, capacity: 9, registered: 1, checking: [], attendees: [{ id: 'r1', memberId: ANA, name: 'Ana Alder', kind: 'member', status: 'registered', home_location_id: 'verona' }] }) : undefined);
  assert.match(page.html(), /<span class="roster-who"><strong>Ana Alder/);
  await assert.rejects(page.tap('open-member', 'Ana Alder'), /no open-member/);
});

const answers = (page: { context: Record<string, unknown> }, says: boolean) => { const asked: string[] = []; page.context.confirm = (words: string) => { asked.push(words); return says; }; return asked; };
const value = (page: { html: () => string }, id: string) => new RegExp(`<textarea id="${id}"[^>]*>([^<]*)<`).exec(drawer(page))?.[1];

test('an incident report being written stays through a check-in, belongs to one student, and goes when it is saved', async () => {
  let refuse = true;
  const page = await open(pack(), call => call.path === '/v1/checkins' && call.method === 'POST' ? ok({ result: 'recorded', id: 'c', checkedInAt: TODAY + 'T22:32:00.000Z' })
    : call.path === '/v1/incidents' && call.method === 'POST' ? (refuse ? { status: 500, body: {} } : ok({ saved: true, incident: { id: 'i1', type: 'injury', severity: 'low', occurredAt: TODAY, description: 'Fell', followUpStatus: 'open' } })) : undefined);
  await page.click('inc-log-open');
  page.typeInto('inc-desc', 'Fell in sparring <b>', { 'data-note-for': 'inc-desc ' + ANA });
  page.typeInto('inc-action', 'Ice given', { 'data-note-for': 'inc-action ' + ANA });
  await page.click('ci-go', { 'data-id': ABE, 'data-name': 'Abe Alder', 'data-school': 'waunakee' });
  assert.deepEqual([value(page, 'inc-desc'), value(page, 'inc-action')], ['Fell in sparring &lt;b&gt;', 'Ice given']);
  // Another page and back, without closing the student.
  await page.click('open-pos');
  page.back(); await page.settle();
  assert.equal(value(page, 'inc-desc'), 'Fell in sparring &lt;b&gt;');
  await page.click('inc-save');
  assert.equal(value(page, 'inc-desc'), 'Fell in sparring &lt;b&gt;', 'not saved, so not gone');
  refuse = false;
  await page.click('inc-save');
  assert.equal(value(page, 'inc-desc'), undefined, 'the form is closed');
  await page.click('inc-log-open');
  assert.equal(value(page, 'inc-desc'), '');
  assert.equal(page.posts('/v1/incidents')[1].body.description, 'Fell in sparring <b>');
});

test('Back, Close and another student ask before a form with something in it is closed', async () => {
  const forms: [string, (page: Awaited<ReturnType<typeof open>>) => Promise<void>, RegExp][] = [
    ['incident', async page => { await page.click('inc-log-open'); page.typeInto('inc-desc', 'Fell', { 'data-note-for': 'inc-desc ' + ANA }); }, /<textarea id="inc-desc"[^>]*>Fell</],
    ['details', async page => { await page.click('me-member'); page.typeInto('me-addressCity', 'Lodi', { 'data-me': 'addressCity' }); }, /id="me-addressCity"[^>]*value="Lodi"/],
  ];
  for (const [name, write, kept] of forms) for (const leave of ['back', 'close', 'sister']) {
    const page = await openDesk('#today', full, call => call.path.startsWith('/v1/desk/members/') ? ok(pack()) : undefined);
    const go = async () => { if (leave === 'back') { page.back(); await page.settle(); } else if (leave === 'close') await page.click('close'); else await page.click('mt-open', { 'data-id': ABE, 'data-name': 'Abe Alder', 'data-school': 'waunakee' }); };
    await page.click('open', { 'data-id': ANA });
    await write(page);
    const no = answers(page, false);
    await go(); await page.settle();
    assert.deepEqual(no, ['Close without saving? What you typed will be gone.'], name + ' ' + leave);
    assert.equal(page.where(), '#member/' + ANA);
    await page.click('home-earlier'); // draws the page again
    assert.match(drawer(page), kept, 'no: everything is still there');
    const yes = answers(page, true);
    await go();
    assert.equal(yes.length, 1);
    assert.equal(page.where(), leave === 'sister' ? '#member/' + ABE : '#today');
    // It is really gone, and nothing is asked again.
    if (leave !== 'sister') { await page.click('open', { 'data-id': ANA }); assert.doesNotMatch(drawer(page), kept); await page.click('close'); }
    assert.equal(yes.length, 1);
  }
});

test('an open form with nothing typed is closed without a question', async () => {
  const page = await open(pack());
  const asked = answers(page, false);
  await page.click('inc-log-open');
  await page.click('me-member');
  await page.click('close');
  assert.deepEqual([asked, page.where()], [[], '#members']);
});
