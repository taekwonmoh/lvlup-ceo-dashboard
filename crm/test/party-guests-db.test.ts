import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { bringOverSql, planBringOver } from '../src/party-bring-over.ts';
import { pool } from './money-desk.ts';
import { addSlot, ask, BASE, clearParties, closeParties, code, dayAhead, front, newKey, openParties, orderRow, owner, pay, slotRow } from './party-desk.ts';

before(() => openParties('crm_party_guests'));
after(closeParties);
beforeEach(clearParties);

type Party = { id: string; slotId: string; guest: string; host: string };
async function party(over: Record<string, unknown> = {}, days = 30, time = '13:00'): Promise<Party> {
  const slotId = await addSlot(days, time);
  const key = newKey();
  const { confirmation } = (await pay(slotId, { key, ...over })).body;
  const codeOf = (link: string) => link.match(/\/[ph]\/([a-z0-9]+)$/)![1];
  return { id: (await orderRow(key)).booking_id, slotId, guest: codeOf(confirmation.guestLink), host: codeOf(confirmation.hostLink) };
}
const kid = (first: string, age = 7) => ({ first, last: 'Guest', age });
const kids = (count: number, age = 7) => Array.from({ length: count }, (_, index) => kid(`Kid ${'abcdef'[index]}`, age));
const family = { parentName: 'Pat Guest', email: 'pat@example.test', phone: '608-555-0177', allergyNote: 'milk' };
const rsvp = (to: Party, body: Record<string, unknown> = {}) => ask('', 'POST', `${BASE}/party/${to.guest}/rsvp`, { ...family, submitKey: newKey(), children: [kid('Casey')], waiver: null, ...body });
const see = (to: Party) => ask('', 'GET', `${BASE}/party/${to.guest}`);
const seeHost = (to: Party) => ask('', 'GET', `${BASE}/host/${to.host}`);
/** More than twenty answers in ten minutes from one place is refused, and a test is one place. */
const forget = () => pool.query('delete from public_rate_events');
async function fill(to: Party, spots: number): Promise<void> {
  for (let left = spots; left > 0; left -= 6) assert.equal((await rsvp(to, { email: `fill${left}@example.test`, children: kids(Math.min(6, left)) })).status, 200);
}
const waiverOn = async (text = 'Our waiver, first words.') => (await ask(owner, 'PUT', '/v1/parties/settings/goninjaW', { waiverText: text })).body.waiverVersion as string;

test('child 25 fits and child 26 does not, also when the last families answer at once', async () => {
  const one = await party();
  await fill(one, 23);
  assert.deepEqual([(await see(one)).body.spotsLeft, (await see(one)).body.state], [1, 'open']);
  const two = await rsvp(one, { children: kids(2) });
  assert.deepEqual(code(two), [409, 'party_full']);
  assert.match(two.body.error.message, /There is room for 1 more child\./);
  await forget();
  const last = await Promise.all(Array.from({ length: 6 }, (_, index) => rsvp(one, { email: `f${index}@example.test`, children: [kid('Last')] })));
  assert.deepEqual(last.map(row => row.status).sort(), [200, 409, 409, 409, 409, 409]);
  assert.deepEqual([(await see(one)).body.state, (await seeHost(one)).body.counted], ['full', 25]);
  // Under 4 is on the list and takes no spot.
  const small = await rsvp(one, { children: [kid('Baby', 3)] });
  assert.deepEqual([small.status, small.body.children], [200, [{ id: small.body.children[0].id, first: 'Baby', last: 'Guest', age: 3, countsTowardSpots: false }]]);
  const host = (await seeHost(one)).body;
  assert.deepEqual([host.counted, host.extraChildren, host.extraDueAtPartyCents, host.guests.length], [25, 5, 2500, 25]);
});

test('the same press adds a family once, and a changed list has only what is on it now', async () => {
  const one = await party();
  const submitKey = newKey();
  const sent = await Promise.all([1, 2, 3].map(() => rsvp(one, { submitKey, children: kids(2) })));
  assert.ok(sent.every(row => row.status === 200 && row.body.children.length === 2), JSON.stringify(sent.map(row => row.body)));
  assert.equal((await seeHost(one)).body.counted, 3);
  const path = `${BASE}/party/${one.guest}/rsvp/${submitKey}`;
  const kept = (await ask('', 'GET', path)).body;
  assert.deepEqual([kept.parentName, kept.email, kept.children.length, kept.allergyNote, kept.waiver], ['Pat Guest', 'pat@example.test', 2, 'milk', 'at_desk']);
  const fewer = await ask('', 'POST', path, { ...family, children: [kid('Kid b')], waiver: null });
  assert.deepEqual([fewer.status, fewer.body.children.map((row: any) => row.first), (await seeHost(one)).body.counted], [200, ['Kid b'], 2]);
  assert.equal((await pool.query(`select 1 from party_rsvps where status = 'rsvp'`)).rowCount, 1);
  const nobody = await ask('', 'POST', path, { children: [] });
  assert.deepEqual([nobody.status, nobody.body.children, (await seeHost(one)).body.counted], [200, [], 1]);
  const back = await ask('', 'POST', path, { ...family, children: kids(3), waiver: null });
  assert.deepEqual([back.body.children.length, (await seeHost(one)).body.counted], [3, 4]);
  assert.deepEqual(code(await ask('', 'GET', `${BASE}/party/${one.guest}/rsvp/${newKey()}`)), [404, 'not_found']);
});

test('nobody sees another family: not on the guest page, and not on the host page', async () => {
  const one = await party();
  await rsvp(one, { children: [kid('Casey')], allergyNote: 'tree nuts' });
  for (const text of [JSON.stringify((await see(one)).body), JSON.stringify((await seeHost(one)).body)]) {
    for (const secret of ['pat@example.test', '555-0177', 'tree nuts', 'Pat Guest', '"Guest"']) assert.ok(!text.includes(secret), secret);
  }
  // The guest page does not show who booked, the payment, or the host's link either.
  const guest = JSON.stringify((await see(one)).body);
  for (const secret of ['jordan@example.test', '555-0123', one.host, 'pty', 'Casey', 'peanuts']) assert.ok(!guest.includes(secret), secret);
  assert.deepEqual((await seeHost(one)).body.guests, [{ first: 'Casey', lastInitial: 'G', age: 7, toddler: false, waiver: 'at_desk', hasAllergyNote: true }]);
});

test('a party that moved shows its new time, one that is canceled says so, and one that started is closed', async () => {
  const one = await party();
  const to = await addSlot(40, '10:00');
  const version = async () => (await ask(owner, 'GET', `/v1/parties/bookings/${one.id}`)).body.version;
  await ask(owner, 'POST', `/v1/parties/bookings/${one.id}/move`, { version: await version(), slotId: to, oldTime: 'open' });
  assert.deepEqual([(await see(one)).body.date, (await seeHost(one)).body.time, (await slotRow(one.slotId)).status], [await dayAhead(40), '10:00', 'open']);
  await ask(owner, 'POST', `/v1/parties/bookings/${one.id}/cancel`, { version: await version(), reason: 'Family is sick', oldTime: 'open', feeCents: null });
  const gone = (await see(one)).body;
  assert.deepEqual([Object.keys(gone).sort(), gone.state, gone.childFirst], [['brand', 'childFirst', 'email', 'phone', 'state', 'text', 'title'], 'canceled', 'Riley']);
  assert.deepEqual([code(await rsvp(one)), (await seeHost(one)).body.state], [[409, 'party_canceled'], 'canceled']);

  const two = await party({ host: { name: 'Jordan Sample', email: 'two@example.test', phone: '608-555-0123' } }, 31);
  await pool.query(`update party_slots set starts_at = now() - interval '1 minute', ends_at = now() + interval '104 minutes' where id = $1`, [two.slotId]);
  assert.deepEqual([(await see(two)).body.state, code(await rsvp(two))], ['closed', [409, 'rsvp_closed']]);
});

test('a wrong code is not found, and many of them are refused', async () => {
  const wrong = () => ask('', 'GET', `${BASE}/party/${'0'.repeat(32)}`);
  assert.deepEqual(code(await wrong()), [404, 'not_found']);
  assert.deepEqual(code(await ask('', 'GET', `${BASE}/host/nope`)), [404, 'not_found']);
  const one = await party();
  assert.deepEqual(code(await ask('', 'GET', `${BASE}/host/${one.guest}`)), [404, 'not_found']);
  // The pages keep working while booking is off.
  assert.equal((await ask('', 'GET', `${BASE}/party/${one.guest}`, undefined, { PARTY_BOOKING_ENABLED: '0', BILLING_CHARGES_ENABLED: '0' })).status, 200);
});

test('a GymDesk party that only has the whole name of the child: first name on both pages and for staff, and the last name is kept', async () => {
  const one = await party();
  const version = await waiverOn();
  for (const [first, whole, says] of [[null, 'Riley Sample', ['Riley', 'Sample']], ['', ' Riley  van  Sample ', ['Riley', 'van Sample']], [null, 'Riley', ['Riley', '']], [null, '', ['', '']]] as const) {
    await pool.query(`update party_bookings set child_first = $1, child_last = '', child_name = $2`, [first, whole]);
    const { id } = (await pool.query('select id from party_bookings')).rows[0];
    const staff = (await ask(owner, 'GET', `/v1/parties/bookings/${id}`)).body.child;
    assert.deepEqual([(await see(one)).body.childFirst, (await seeHost(one)).body.childFirst, [staff.first, staff.last]], [says[0], says[0], says], whole);
  }
  await pool.query(`update party_bookings set child_first = null, child_name = 'Riley Sample'`);
  assert.equal((await ask('', 'POST', `${BASE}/host/${one.host}/waiver`, { agreed: true, signerName: 'Jordan Sample', version })).status, 200);
  assert.deepEqual((await pool.query('select child_first, child_last from party_rsvps where is_birthday_child')).rows, [{ child_first: 'Riley', child_last: 'Sample' }]);
});

test('a waiver is signed only with the words that are on the page now', async () => {
  const one = await party({ secondChild: { first: 'Sam', last: 'Sample', age: 5 } });
  assert.deepEqual([(await see(one)).body.waiver, (await rsvp(one, { waiver: { agreed: true, signerName: 'Pat Guest', version: 'x' } })).body.waiver], [null, 'at_desk']);
  assert.deepEqual([(await seeHost(one)).body.birthdayWaiver, code(await ask('', 'POST', `${BASE}/host/${one.host}/waiver`, { agreed: true, signerName: 'Jordan Sample', version: 'x' }))], ['at_desk', [409, 'no_waiver']]);

  const first = await waiverOn();
  assert.match(first, /^\d{4}-\d{2}-\d{2}-1$/);
  assert.deepEqual((await see(one)).body.waiver, { version: first, text: 'Our waiver, first words.' });
  assert.deepEqual(code(await rsvp(one)), [400, 'must_sign']);
  const version = await waiverOn('Our waiver, second words.');
  assert.match(version, /-2$/);
  const old = await rsvp(one, { waiver: { agreed: true, signerName: 'Pat Guest', version: first } });
  assert.deepEqual([code(old), old.body.waiver.version], [[409, 'waiver_changed'], version]);
  const submitKey = newKey();
  const good = await rsvp(one, { submitKey, children: kids(2), waiver: { agreed: true, signerName: 'Pat Guest', version } });
  assert.deepEqual([good.status, good.body.waiver], [200, 'signed']);
  const row = (await pool.query(`select waiver_version, waiver_signer_name, waiver_text_hash, waiver_signed_at from party_rsvps where waiver_accepted limit 1`)).rows[0];
  assert.deepEqual([row.waiver_version, row.waiver_signer_name, row.waiver_text_hash.length, !!row.waiver_signed_at], [version, 'Pat Guest', 64, true]);
  // Taking one child off keeps the signature. A new child needs one.
  const path = `${BASE}/party/${one.guest}/rsvp/${submitKey}`;
  assert.deepEqual([(await ask('', 'POST', path, { ...family, children: [kid('Kid b')], waiver: null })).body.waiver], ['signed']);
  assert.deepEqual(code(await ask('', 'POST', path, { ...family, children: [kid('Kid b'), kid('New')], waiver: null })), [400, 'must_sign']);

  const sign = (v: string) => ask('', 'POST', `${BASE}/host/${one.host}/waiver`, { agreed: true, signerName: 'Jordan Sample', version: v });
  assert.deepEqual(code(await sign(first)), [409, 'waiver_changed']);
  const before = (await seeHost(one)).body;
  assert.equal(before.birthdayWaiver, 'needed');
  const after = await sign(version);
  assert.deepEqual([after.body.birthdayWaiver, after.body.counted, after.body.guests.length], ['signed', before.counted, before.guests.length]);
  await sign(version);
  assert.equal((await pool.query(`select 1 from party_rsvps where is_birthday_child and waiver_accepted`)).rowCount, 2);
  // The words that were signed can still be read.
  const kept = (await pool.query(`select detail->>'waiverText' as text from audit_log where action = 'party_waiver_saved' order by at`)).rows.map(item => item.text);
  assert.deepEqual(kept, ['Our waiver, first words.', 'Our waiver, second words.']);
});

test('what a guest types is checked, and a sixth of a class cannot be sent at once', async () => {
  const one = await party();
  const wrong: Array<[Record<string, unknown>, string]> = [
    [{ children: [] }, 'bad_child'], [{ children: kids(6).concat(kids(1)) }, 'bad_child'], [{ children: [{ first: 'A', last: 'B' }] }, 'bad_child'], [{ children: [kid('A', 18)] }, 'bad_child'],
    [{ parentName: '' }, 'bad_name'], [{ email: 'no' }, 'bad_email'], [{ allergyNote: 'card 4111' + ' 1111'.repeat(3) }, 'card_not_allowed'], [{ submitKey: 'x' }, 'bad_key'],
  ];
  for (const [over, want] of wrong) assert.deepEqual(code(await rsvp(one, over)), [400, want], JSON.stringify(over));
  assert.equal((await pool.query('select 1 from party_rsvps')).rowCount, 0);
});

test('the desk adds a guest, changes one, and takes one off', async () => {
  const one = await party();
  const guests = `/v1/parties/bookings/${one.id}/guests`;
  const added = await ask(front, 'POST', guests, { first: 'Drew', last: 'Desk', age: 6, parentName: 'Lee Desk', parentEmail: null, parentPhone: null, deskNote: '' });
  assert.deepEqual([added.status, added.body.counted, added.body.guests[0].first], [200, 2, 'Drew']);
  const id = added.body.guests[0].id;
  const younger = await ask(front, 'PATCH', `${guests}/${id}`, { first: 'Drew', last: 'Desk', age: 3, parentName: 'Lee Desk', deskNote: 'eggs' });
  assert.deepEqual([younger.body.counted, younger.body.guests[0].toddler, younger.body.guests[0].deskNote, younger.body.guests[0].allergyNote], [1, true, 'eggs', '']);
  const off = await ask(front, 'PATCH', `${guests}/${id}`, { remove: true });
  assert.deepEqual([off.body.guests[0].status, (await seeHost(one)).body.guests.length], ['cancelled', 0]);
  await fill(one, 24);
  assert.deepEqual(code(await ask(front, 'POST', guests, { first: 'One', last: 'More', age: 6, parentName: 'Lee Desk' })), [409, 'party_full']);
});

// ---- A party that was booked in GymDesk, and its families answer on the new link ----

type Listed = [name: string, email: string];
const FRIENDS: Listed[] = Array.from({ length: 15 }, (_, i) => [`Kid ${'abcdefghijklmno'[i]} Friend`, `f${i}@example.test`]);
const TIMES = { weekly: [{ weekday: 6, time: '13:00' }], openFrom: '2026-12-26', openUntil: '2027-03-27', closed: [], closedDates: [] };
async function fromGymdesk(people: Listed[] = [['Mia Birthday', 'mia@example.test'], ...FRIENDS]): Promise<{ party: Party; again: () => Promise<unknown>; list: () => Promise<any[]> }> {
  const csv = ['Session,Instructor,Date,Time,Member ID,Name,Email,Phone,Membership,Booked on,Checked in,Source',
    ...people.map(([name, email], i) => `"Mia's Birthday Party - ${people.length} people",Coach,03/06/2027,1:00pm,G${i},${name},${email},6085550100,,"11/01/2026 1:${10 + i}pm",No,Website`)].join('\n');
  const again = () => pool.query(bringOverSql(planBringOver({ locationId: 'goninjaW', csv, times: TIMES, asOf: '2026-12-26' })));
  await again();
  const row = (await pool.query(`select id, slot_id, guest_code, host_code from party_bookings where source = 'gymdesk_import'`)).rows[0];
  return { party: { id: row.id, slotId: row.slot_id, guest: row.guest_code, host: row.host_code }, again, list: async () => (await pool.query(`select * from party_rsvps where booking_id = $1 and status = 'rsvp'`, [row.id])).rows };
}
const named = (name: string, age = 7) => { const words = name.split(' '); return { first: words.slice(0, -1).join(' '), last: words.at(-1)!, age }; };
const money = async (to: Party) => { const { counted, spotsLeft, extraDueAtPartyCents } = (await seeHost(to)).body; return [counted, spotsLeft, extraDueAtPartyCents]; };

test('sixteen children come over from GymDesk, their families answer on the new link, and it is still sixteen and $0', async () => {
  const { party: one, again, list } = await fromGymdesk();
  const version = await waiverOn();
  assert.deepEqual(await money(one), [16, 9, 0]);
  await pool.query(`update party_rsvps set desk_note = 'eggs', staff_changed_at = now() where parent_email = 'f3@example.test'`);
  for (const [i, [name, email]] of FRIENDS.entries()) {
    await forget();
    const said = await rsvp(one, { parentName: `Parent ${name}`, email: i % 2 ? email.toUpperCase() : 'another@example.test', allergyNote: i === 3 ? '' : 'milk', children: [named(i % 3 ? name : name.toLowerCase())], waiver: { agreed: true, signerName: 'Pat Guest', version } });
    assert.equal(said.status, 200, JSON.stringify(said.body));
    assert.deepEqual([said.status, said.body.children.length, said.body.waiver, said.body.party.spotsLeft], [200, 1, 'signed', 9], name);
  }
  assert.deepEqual(await money(one), [16, 9, 0]);
  const rows = await list();
  assert.equal(rows.length, 16);
  assert.ok(rows.every(row => row.gymdesk_ref && (row.is_birthday_child || (row.child_age === '7' && row.waiver_accepted && row.parent_name.startsWith('Parent') && row.staff_changed_at))));
  assert.deepEqual(rows.filter(row => row.desk_note === 'eggs').length, 1, 'what the desk wrote about an allergy stays');
  await again();
  assert.deepEqual([await money(one), (await list()).filter(row => row.child_age === '7').length], [[16, 9, 0], 15]);
});

test('a parent under their own name, a brother, and the birthday child are not counted twice, and a wrong name takes nobody off', async () => {
  const { party: one, list, again } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ['Pat Guest', 'pat@example.test'], ['Leo Sample', 'sam@example.test'], ['Ivy Sample', 'sam@example.test'], ['No Mail', '']]);
  assert.equal((await money(one))[0], 5);
  await rsvp(one, { children: [kid('Casey')] }); // Pat said yes in GymDesk, for Casey
  assert.equal((await money(one))[0], 5);
  await rsvp(one, { parentName: 'Sam Sample', email: 'sam@example.test', children: [named('Ivy Sample'), named('Leon Sample'), named('Max Sample'), named('Baby Sample', 2)] });
  assert.equal((await money(one))[0], 7, 'Max is new, Baby takes no spot, and Leo stays next to Leon');
  assert.ok((await names(one)).includes('Leo'));
  await rsvp(one, { parentName: 'No Mail', email: 'new@example.test', children: [named('Child Mail')] });
  assert.equal((await money(one))[0], 7);
  const host = newKey();
  const path = `${BASE}/party/${one.guest}/rsvp/${host}`;
  await rsvp(one, { submitKey: host, parentName: 'Mom Birthday', email: 'mia@example.test', children: [named('Mia Birthday'), named('Ben Birthday')] });
  assert.equal((await money(one))[0], 8, 'only her brother is new');
  const count = async (children: unknown[]) => { assert.equal((await ask('', 'POST', path, { ...family, email: 'mia@example.test', children, waiver: null })).status, 200); return (await money(one))[0]; };
  assert.equal(await count([named('Ben Birthday')]), 8, 'she is counted with or without a line');
  assert.equal(await count([named('Ben Birthday'), named('Mia Birthday')]), 8);
  assert.equal(await count([]), 7);
  assert.equal(await count([named('Mia Birthday')]), 7);
  await again();
  assert.equal((await money(one))[0], 7);
  assert.equal((await list()).filter(row => row.is_birthday_child).length, 1);
});

test('a family from GymDesk that cannot come is off the list, with everybody under its email, and stays off', async () => {
  const { party: one, again } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ['Leo Sample', 'sam@example.test'], ['Ivy Sample', 'sam@example.test'], ['Ada Other', 'ada@example.test']]);
  const submitKey = newKey();
  await rsvp(one, { submitKey, parentName: 'Sam Sample', email: 'sam@example.test', children: [named('Leo Sample')] });
  assert.equal((await money(one))[0], 4, 'Ivy stays until the family says so');
  const path = `${BASE}/party/${one.guest}/rsvp/${submitKey}`;
  assert.deepEqual((await ask('', 'POST', path, { parentName: 'Sam Sample', email: 'sam@example.test', children: [] })).body.children, []);
  assert.equal((await money(one))[0], 2);
  await again();
  assert.equal((await money(one))[0], 2);
  await ask('', 'POST', path, { parentName: 'Sam Sample', email: 'sam@example.test', children: [named('Ivy Sample'), named('Leo Sample')], waiver: null });
  assert.equal((await money(one))[0], 4);
});

test('a full GymDesk list still lets its own families answer, and nobody new', async () => {
  const { party: one } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ...Array.from({ length: 25 }, (_, i): Listed => [`Kid ${String.fromCharCode(97 + i)} Friend`, `f${i}@example.test`])]);
  assert.deepEqual([(await see(one)).body.state, (await see(one)).body.listedCanAnswer, (await money(one))[0]], ['full', true, 26]);
  assert.deepEqual(code(await rsvp(one, { children: [kid('New')] })), [409, 'party_full']);
  assert.equal((await rsvp(one, { email: 'f1@example.test', children: [named('Kid b Friend')] })).status, 200);
  assert.deepEqual(code(await rsvp(one, { email: 'f2@example.test', children: [named('Kid c Friend'), kid('Brother')] })), [409, 'party_full']);
  assert.equal((await money(one))[0], 26);
  // At 4:00 PM: the GymDesk list above made a 1:00 PM time on every Saturday, and 30 days from a Thursday is a Saturday.
  assert.equal((await see(await party({}, 30, '16:00'))).body.listedCanAnswer, false);
});

// ---- What the desk wrote, doubles, and names that are fixed ----

const deskWrites = async (to: Party, first: string, deskNote: string, age: number | null = null) => {
  const guest = (await ask(front, 'GET', `/v1/parties/bookings/${to.id}`)).body.guests.find((row: any) => row.first === first);
  const said = await ask(front, 'PATCH', `/v1/parties/bookings/${to.id}/guests/${guest.id}`, { first, last: guest.last, age, parentName: 'Not known', parentEmail: guest.parentEmail, deskNote });
  assert.equal(said.status, 200, JSON.stringify(said.body));
};
const names = async (to: Party) => (await seeHost(to)).body.guests.map((row: any) => row.first).sort();
const LEO_IVY: Listed[] = [['Mia Birthday', 'mia@example.test'], ['Leo Sample', 'sam@example.test'], ['Ivy Sample', 'sam@example.test']];
const sam = { parentName: 'Sam Sample', email: 'sam@example.test', allergyNote: '' };

test('somebody else who types the name of a child never gets what the desk wrote about that child', async () => {
  const { party: one } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ['Ivy Other', 'other@example.test']]);
  await deskWrites(one, 'Ivy', 'asthma, inhaler in bag');
  const submitKey = newKey();
  const path = `${BASE}/party/${one.guest}/rsvp/${submitKey}`;
  const stranger = { parentName: 'Not Theparent', email: 'stranger@example.test', allergyNote: '', children: [named('Ivy Other')] };
  const answers = [await rsvp(one, { ...stranger, submitKey }), await ask('', 'GET', path), await ask('', 'POST', path, { ...stranger, waiver: null }), await rsvp(one, { ...stranger, submitKey }), await see(one), await seeHost(one)];
  for (const said of answers) {
    assert.equal(said.status, 200, JSON.stringify(said.body));
    assert.doesNotMatch(JSON.stringify(said.body), /asthma|inhaler|desk_?note/i);
  }
  assert.equal(answers[1].body.allergyNote, '');
  assert.equal(answers[5].body.guests[0].hasAllergyNote, true, 'the family that booked sees that there is one');
  const staff = (await ask(front, 'GET', `/v1/parties/bookings/${one.id}`)).body.guests.find((row: any) => row.first === 'Ivy');
  assert.deepEqual([staff.deskNote, staff.allergyNote], ['asthma, inhaler in bag', '']);
});

test('a family that leaves the allergy box empty, twice, or fixes a name, never clears what the desk wrote', async () => {
  const { party: one, list } = await fromGymdesk(LEO_IVY);
  await deskWrites(one, 'Leo', 'peanut, carries EpiPen');
  const submitKey = newKey();
  const path = `${BASE}/party/${one.guest}/rsvp/${submitKey}`;
  const note = async () => (await list()).filter(row => row.desk_note).map(row => [row.child_first, row.desk_note, row.allergy_note]);
  await rsvp(one, { ...sam, submitKey, children: [named('Leo Sample')] });
  assert.deepEqual(await note(), [['Leo', 'peanut, carries EpiPen', '']]);
  const change = async (body: Record<string, unknown>) => assert.equal((await ask('', 'POST', path, { ...sam, waiver: null, ...body })).status, 200);
  await change({ children: [named('Leo Sample', 6)] });
  assert.deepEqual(await note(), [['Leo', 'peanut, carries EpiPen', '']]);
  await change({ children: [named('Leon Sample', 6)], allergyNote: 'milk' });
  assert.deepEqual(await note(), [['Leon', 'peanut, carries EpiPen', 'milk']]);
  await change({ children: [] });
  await change({ children: [named('Leon Sample', 6)] });
  assert.deepEqual(await note(), [['Leon', 'peanut, carries EpiPen', '']], 'their own words go when they clear them');
});

test('fixing the name of one child never takes a brother or sister off the list', async () => {
  for (const says of ['which line', 'nothing'] as const) {
    await clearParties();
    const { party: one, list } = await fromGymdesk(LEO_IVY);
    const submitKey = newKey();
    const path = `${BASE}/party/${one.guest}/rsvp/${submitKey}`;
    const first = await rsvp(one, { ...sam, submitKey, children: [named('Leo Sample')] });
    const line = first.body.children[0].id;
    assert.deepEqual([(await money(one))[0], await names(one)], [3, ['Ivy', 'Leo']]);
    const with_ = (name: string, id: string | null) => ({ ...named(name), ...(says === 'nothing' ? {} : { id }) });
    const fixed = await ask('', 'POST', path, { ...sam, waiver: null, children: [with_('Leon Sample', line)] });
    assert.deepEqual([fixed.status, fixed.body.children[0].id, (await money(one))[0], await names(one)], [200, line, 3, ['Ivy', 'Leon']]);
    // A child who is added later is new, and Ivy is still there.
    await ask('', 'POST', path, { ...sam, waiver: null, children: [with_('Leon Sample', line), with_('Max Sample', null)] });
    assert.deepEqual([(await money(one))[0], await names(one)], [4, ['Ivy', 'Leon', 'Max']]);
    if (says === 'nothing') continue;
    // Leon comes off and the name of Max is fixed at once: Max keeps his own line.
    const max = (await list()).find(row => row.child_first === 'Max').id;
    const both = await ask('', 'POST', path, { ...sam, waiver: null, children: [with_('Maxim Sample', max)] });
    assert.deepEqual([both.body.children.map((row: any) => row.id), await names(one)], [[max], ['Ivy', 'Maxim']]);
    // A line of another family is not taken by naming it.
    const ivy = (await list()).find(row => row.child_first === 'Ivy').id;
    await ask('', 'POST', path, { ...sam, waiver: null, children: [with_('Zed Sample', ivy)] });
    assert.deepEqual(await names(one), ['Ivy', 'Zed']);
  }
});

test('a parent with another email in GymDesk is not counted twice, unless two people have that name', async () => {
  const { party: one } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ['Pat Guest', 'work@example.test'], ['Al Twin', 'al1@example.test'], ['Al Twin', 'al2@example.test']]);
  assert.equal((await money(one))[0], 4);
  await rsvp(one, { email: 'home@example.test', children: [kid('Casey')] });
  assert.deepEqual([(await money(one))[0], await names(one)], [4, ['Al', 'Al', 'Casey']]);
  await rsvp(one, { parentName: 'Al Twin', email: 'home2@example.test', children: [named('Bo Twin')] });
  assert.equal((await money(one))[0], 5, 'nobody can tell which Al this is, so no line is taken');
});

test('the same family on two phones is on the list once, and is told so', async () => {
  const { party: gym } = await fromGymdesk(LEO_IVY);
  // At 4:00 PM, not on a 1:00 PM Saturday of the GymDesk list (30 days from a Thursday is a Saturday).
  for (const [one, before] of [[gym, 3], [await party({}, 30, '16:00'), 2]] as const) {
    assert.equal((await rsvp(one, { ...sam, children: [named('Leo Sample')] })).status, 200);
    assert.equal((await money(one))[0], before);
    const second = newKey();
    const again = await rsvp(one, { ...sam, submitKey: second, email: 'SAM@example.test', children: [named('leo sample'), named('New Sample')] });
    assert.deepEqual(code(again), [409, 'already_listed']);
    assert.match(again.body.error.message, /^leo is already on the list\. Nothing was saved\./);
    assert.equal((await money(one))[0], before);
    // The same press, without Leo. Ivy keeps her own line.
    assert.equal((await rsvp(one, { ...sam, submitKey: second, children: [named('New Sample')] })).status, 200);
    assert.equal((await money(one))[0], before + 1);
    const path = `${BASE}/party/${one.guest}/rsvp/${second}`;
    assert.deepEqual(code(await ask('', 'POST', path, { ...sam, waiver: null, children: [named('New Sample'), named('Leo Sample')] })), [409, 'already_listed']);
    // Another family with a child of that name is another child.
    assert.equal((await rsvp(one, { parentName: 'Kim Other', email: 'kim@example.test', children: [named('Leo Sample')] })).status, 200);
    assert.equal((await money(one))[0], before + 2);
  }
  assert.ok((await names(gym)).includes('Ivy'));
});

// ---- A wrong name in the first answer, and correcting it ----

const line = async (to: Party, first: string) => (await ask(front, 'GET', `/v1/parties/bookings/${to.id}`)).body.guests.filter((row: any) => row.first === first && row.status === 'rsvp');
/** The first answer of a family, and a way to change it like the page does, with or without saying which line. */
async function answers(one: Party, who: Record<string, unknown>, children: Array<Record<string, unknown>>, says = true) {
  const submitKey = newKey();
  let said = await rsvp(one, { ...who, submitKey, children });
  assert.equal(said.status, 200, JSON.stringify(said.body));
  return async (next: string[], from: Array<number | null> = next.map((_, index) => index)) => {
    await forget();
    const was = said.body.children;
    said = await ask('', 'POST', `${BASE}/party/${one.guest}/rsvp/${submitKey}`, { ...who, waiver: null, children: next.map((name, index) => ({ ...named(name), ...(says ? { id: from[index] == null ? null : was[from[index]!].id } : {}) })) });
    assert.equal(said.status, 200, JSON.stringify(said.body));
    return said.body;
  };
}

test('a wrong name in a first answer takes no brother or sister off, and the note from the desk stays with its child', async () => {
  for (const says of [true, false]) for (const wrong of ['Leon Sample', 'Ivo Sample', 'Leo Smith', 'Max Sample']) {
    await clearParties();
    const { party: one } = await fromGymdesk(LEO_IVY);
    await deskWrites(one, 'Ivy', 'bee stings');
    const change = await answers(one, sam, [named(wrong)], says);
    assert.deepEqual([(await money(one))[0], await names(one)], [4, ['Ivy', 'Leo', wrong.split(' ')[0]].sort()], wrong);
    const [ivy] = await line(one, 'Ivy');
    assert.deepEqual([ivy.deskNote, ivy.deskNoteFor, ivy.deskNoteForAnother, ivy.askAbout], ['bee stings', 'Ivy Sample', false, wrong]);
    await change(['Leo Sample']);
    assert.deepEqual([(await money(one))[0], await names(one)], [3, ['Ivy', 'Leo']], wrong);
    assert.equal((await line(one, 'Leo'))[0].deskNote, '');
    assert.equal((await line(one, 'Ivy'))[0].deskNote, 'bee stings');
  }
  // One child listed, and only a brother answered for: both are on the list.
  await clearParties();
  const { party: one } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ['Tim Sample', 'sam@example.test']]);
  await rsvp(one, { ...sam, children: [named('Tom Sample')] });
  assert.deepEqual(await names(one), ['Tim', 'Tom']);
});

test('less of the last name in GymDesk is the same child, and a first name two children share is not', async () => {
  const { party: one } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ['Leo S', 'sam@example.test'], ['Ivy Sample', 'sam@example.test'], ['Juan Carlos Perez', 'juan@example.test']]);
  await rsvp(one, { ...sam, children: [named('Leo Sample')] });
  assert.deepEqual([(await money(one))[0], (await line(one, 'Leo'))[0].gymdeskName], [4, 'Leo S']);
  await rsvp(one, { ...sam, email: 'juan@example.test', children: [{ first: 'Juan', last: 'Pablo Perez', age: 7 }] });
  assert.equal((await money(one))[0], 5);
});

test('a parent who corrects a typing mistake has the child on the list once, at 20 children and $0', async () => {
  for (const says of [true, false]) {
    await clearParties();
    const { party: one, again } = await fromGymdesk([['Mia Birthday', 'mia@example.test'], ['Leo Sample', 'work@example.test'], ...Array.from({ length: 18 }, (_, i): Listed => [`Kid ${String.fromCharCode(97 + i)} Friend`, `f${i}@example.test`])]);
    await deskWrites(one, 'Leo', 'eggs');
    assert.deepEqual(await money(one), [20, 5, 0]);
    const change = await answers(one, { ...sam, email: 'home@example.test' }, [named('Loe Sample')], says);
    assert.deepEqual(await money(one), [21, 4, 500]);
    await deskWrites(one, 'Loe', 'wasps', 7);
    await change(['Leo Sample']);
    await again();
    assert.deepEqual(await money(one), [20, 5, 0]);
    const leo = await line(one, 'Leo');
    assert.deepEqual([leo.length, leo[0].age, leo[0].deskNote, leo[0].deskNoteFor], [1, '7', 'eggs / Written for Loe Sample: wasps', 'Leo Sample']);
    await change(['Leo Sample']);
    assert.equal((await line(one, 'Leo'))[0].deskNote, 'eggs / Written for Loe Sample: wasps', 'said once');
  }
});

test('answering for one child by mistake and correcting it to the other puts the first one back as it was', async () => {
  for (const says of [true, false]) {
    await clearParties();
    const { party: one, again, list } = await fromGymdesk(LEO_IVY);
    await deskWrites(one, 'Ivy', 'bee stings');
    const change = await answers(one, { ...sam, allergyNote: 'milk' }, [named('Ivy Sample')], says);
    assert.deepEqual(await names(one), ['Ivy', 'Leo']);
    await change(['Leo Sample']);
    assert.deepEqual([(await money(one))[0], await names(one)], [3, ['Ivy', 'Leo']]);
    const [ivy] = await line(one, 'Ivy');
    assert.deepEqual([ivy.age, ivy.allergyNote, ivy.deskNote, ivy.deskNoteForAnother, ivy.parentEmail], ['', '', 'bee stings', false, 'sam@example.test']);
    const [leo] = await line(one, 'Leo');
    assert.deepEqual([leo.age, leo.allergyNote, leo.deskNote], ['7', 'milk', '']);
    await again();
    assert.deepEqual([(await money(one))[0], (await list()).length], [3, 3]);
    // She can still be answered for, and nobody of the family coming takes her off too.
    await change(['Leo Sample', 'Ivy Sample'], [0, null]);
    assert.deepEqual([(await money(one))[0], (await line(one, 'Ivy'))[0].age], [3, '7']);
    await change([]);
    assert.equal((await money(one))[0], 1);
  }
});

test('a child who is on another line of the family already does not come back a second time', async () => {
  const { party: one } = await fromGymdesk(LEO_IVY);
  await deskWrites(one, 'Leo', 'eggs');
  const change = await answers(one, sam, [named('Leo Sample')]);
  await change(['Max Sample']); // Leo's line, under another name
  await change(['Max Sample', 'Leo Sample'], [0, null]);
  await change(['Ivy Sample', 'Leo Sample'], [0, 1]);
  assert.deepEqual([(await money(one))[0], await names(one)], [3, ['Ivy', 'Leo']]);
  assert.deepEqual([(await line(one, 'Leo'))[0].deskNote, (await line(one, 'Ivy'))[0].deskNote], ['eggs', '']);
});

test('a note next to a child with another name says whose note it is, until the desk says it is about this child', async () => {
  const { party: one } = await fromGymdesk(LEO_IVY);
  await deskWrites(one, 'Leo', 'carries an EpiPen');
  const change = await answers(one, sam, [named('Leo Sample')]);
  await change(['Max Sample']);
  const [max] = await line(one, 'Max');
  assert.deepEqual([max.deskNote, max.deskNoteFor, max.deskNoteForAnother, max.gymdeskName], ['carries an EpiPen', 'Leo Sample', true, 'Leo Sample']);
  const save = async (more: Record<string, unknown>) => {
    const said = await ask(front, 'PATCH', `/v1/parties/bookings/${one.id}/guests/${max.id}`, { first: 'Max', last: 'Sample', age: 7, parentName: 'Sam Sample', parentEmail: 'sam@example.test', deskNote: 'carries an EpiPen', ...more });
    assert.equal(said.status, 200, JSON.stringify(said.body));
    const row = said.body.guests.find((guest: any) => guest.id === max.id);
    return [row.deskNoteFor, row.deskNoteForAnother];
  };
  assert.deepEqual(await save({}), ['Leo Sample', true], 'saving something else changes nothing about the note');
  assert.deepEqual(await save({ deskNote: 'carries an EpiPen, blue bag', deskNoteAbout: 'before' }), ['Leo Sample', true]);
  assert.deepEqual(await save({ deskNoteAbout: 'child' }), ['Max Sample', false]);
  assert.deepEqual(await save({ first: 'Maxim' }), ['Max Sample', true], 'the desk put another name on the line');
  assert.deepEqual(await save({ deskNote: '' }), [null, false]);
  assert.deepEqual(await save({ deskNote: 'eggs' }), ['Max Sample', false]);
  // The two families' pages never hold any of it.
  assert.doesNotMatch(JSON.stringify([(await see(one)).body, (await seeHost(one)).body]), /EpiPen|eggs|Written for/);
});

test('a renamed party title shows on the host page, and the guest page keeps to first names', async () => {
  const one = await party();
  await pool.query(`update party_bookings set party_title = $2 where id = $1`, [one.id, "Riley Sample's Big Birthday Party"]);
  assert.equal((await see(one)).body.title, "Riley's Birthday Party");
  assert.equal((await seeHost(one)).body.title, "Riley Sample's Big Birthday Party");
  assert.equal((await see(one)).body.brand, 'goninja');
});
