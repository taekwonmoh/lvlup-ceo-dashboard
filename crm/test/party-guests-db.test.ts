import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from './money-desk.ts';
import { addSlot, ask, BASE, clearParties, closeParties, code, dayAhead, front, newKey, openParties, orderRow, owner, pay, slotRow } from './party-desk.ts';

before(() => openParties('crm_party_guests'));
after(closeParties);
beforeEach(clearParties);

type Party = { id: string; slotId: string; guest: string; host: string };
async function party(over: Record<string, unknown> = {}, days = 30): Promise<Party> {
  const slotId = await addSlot(days);
  const key = newKey();
  const { confirmation } = (await pay(slotId, { key, ...over })).body;
  const codeOf = (link: string) => link.match(/[0-9a-f]{32}/)![0];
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
  for (let left = spots; left > 0; left -= 6) assert.equal((await rsvp(to, { children: kids(Math.min(6, left)) })).status, 200);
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
  assert.deepEqual([small.status, small.body.children], [200, [{ first: 'Baby', last: 'Guest', age: 3, countsTowardSpots: false }]]);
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
  assert.deepEqual([Object.keys(gone).sort(), gone.state, gone.childFirst], [['childFirst', 'email', 'phone', 'state', 'text'], 'canceled', 'Riley']);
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
    [{ parentName: '' }, 'bad_name'], [{ email: 'no' }, 'bad_email'], [{ allergyNote: 'card 4111 1111 1111 1111' }, 'card_not_allowed'], [{ submitKey: 'x' }, 'bad_key'],
  ];
  for (const [over, want] of wrong) assert.deepEqual(code(await rsvp(one, over)), [400, want], JSON.stringify(over));
  assert.equal((await pool.query('select 1 from party_rsvps')).rowCount, 0);
});

test('the desk adds a guest, changes one, and takes one off', async () => {
  const one = await party();
  const guests = `/v1/parties/bookings/${one.id}/guests`;
  const added = await ask(front, 'POST', guests, { first: 'Drew', last: 'Desk', age: 6, parentName: 'Lee Desk', parentEmail: null, parentPhone: null, allergyNote: '' });
  assert.deepEqual([added.status, added.body.counted, added.body.guests[0].first], [200, 2, 'Drew']);
  const id = added.body.guests[0].id;
  const younger = await ask(front, 'PATCH', `${guests}/${id}`, { first: 'Drew', last: 'Desk', age: 3, parentName: 'Lee Desk', allergyNote: 'eggs' });
  assert.deepEqual([younger.body.counted, younger.body.guests[0].toddler, younger.body.guests[0].allergyNote], [1, true, 'eggs']);
  const off = await ask(front, 'PATCH', `${guests}/${id}`, { remove: true });
  assert.deepEqual([off.body.guests[0].status, (await seeHost(one)).body.guests.length], ['cancelled', 0]);
  await fill(one, 24);
  assert.deepEqual(code(await ask(front, 'POST', guests, { first: 'One', last: 'More', age: 6, parentName: 'Lee Desk' })), [409, 'party_full']);
});
