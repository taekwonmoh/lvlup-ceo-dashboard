/** goninja.net/p/smith0205 and goninja.net/h/<random>: who gets which, what they open, and what they never give away. Invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleGuestPath } from '../src/party-guests.ts';
import { GUEST_SHORT, HOST_LETTERS, HOST_SHORT, hostLastName, newHostShort, SHORT_WORDS } from '../src/party-short.ts';
import { partyAliasBase } from '../src/tinyurl.ts';
import { gateway, pool } from './money-desk.ts';
import { addSlot, ask, BASE, clearParties, closeParties, code, dayAhead, form, host, newKey, openParties, orderRow, owner, parties, pay, TOTAL } from './party-desk.ts';

before(() => openParties('crm_party_short_links'));
after(closeParties);
beforeEach(clearParties);

const sql = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
const FILE = '252_party_short_links.sql';
const mmdd = async (days: number) => (await dayAhead(days)).slice(5).replace('-', '');
const as = (name: string, email = 'family@example.test') => ({ host: { ...host, name, email } });
const last = (link: string) => link.split(/[/#]/).at(-1)!;
type Booked = { id: string; key: string; slotId: string; guest: string; hosts: string; links: any };
async function booked(over: Record<string, unknown> = {}, days = 30, time = '13:00', locationId = 'goninjaW'): Promise<Booked> {
  const slotId = await addSlot(days, time, locationId);
  const key = newKey();
  const answer = await pay(slotId, { key, expectedTotalCents: TOTAL[locationId], ...over });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const links = answer.body.confirmation;
  return { id: (await orderRow(key)).booking_id, key, slotId, guest: last(links.guestLink), hosts: last(links.hostLink), links };
}
const row = async (id: string) => (await pool.query(`select * from party_bookings where id = $1`, [id])).rows[0];
const guest = (name: string) => ask('', 'GET', `${BASE}/party/${name}`);
const hostPage = (name: string) => ask('', 'GET', `${BASE}/host/${name}`);
const NAMES: Array<[string, string]> = [
  ['Jordan Sample', 'sample'], ['  Jordan   SAMPLE ', 'sample'], ['José Muñoz', 'munoz'], ['Zoë Müller-Weiß', 'mullerweiss'], ["Pat O'Example", 'oexample'], ['Pat O’Example', 'oexample'],
  ['Robin Sample Jr.', 'sample'], ['Robin Sample, Jr', 'sample'], ['Robin Sample III', 'sample'], ['Dr. Kim Example, PhD', 'example'], ['Sample, Jordan', 'sample'], ['The Sample Family', 'sample'],
  ['Jordan Sample (mom)', 'sample'], ['Jordan and Riley Sample', 'sample'], ['Bjørn Ødegård', 'odegard'], ['Łukasz Đặng', 'dang'], ['Ægir Þórsson', 'thorsson'], ['Ana de la Muestra', 'muestra'],
  ['Jo Li', 'li'], ['Jordan', 'jordan'], ['Jordan Jr', 'jordan'], ['Jordan S.', ''], ['Not known', ''], ['王 芳', ''], ['12 34', ''], ['', ''], [', ,', ''], ['Jr', ''], ['jordan@example.test', ''],
  ['Jordan Sample4', 'sample'], ['Jordan\u00a0Sample', 'sample'], ['Pat ' + 'Verylongname'.repeat(4), 'verylongnameverylongname'], ['İpek Işık', 'isik'],
];

test('the last name in the link: accents, hyphens, Jr, and nothing usable, the same in the Worker and in the SQL', async () => {
  for (const [name, want] of NAMES) {
    assert.equal(hostLastName(name), want, name);
    assert.equal((await pool.query('select party_host_last($1) as last', [name])).rows[0].last, want, 'SQL: ' + name);
  }
  assert.equal((await pool.query('select party_host_last(null) as last')).rows[0].last, '');
  assert.ok(sql(FILE).includes(`array['${SHORT_WORDS.join("', '")}']`) && sql(FILE).includes(`'${HOST_LETTERS}'`), 'the same words and letters');
});

test('the host code: 12 letters and numbers that nobody mixes up, at least 58 bits, and never the same twice', async () => {
  assert.ok(12 * Math.log2(HOST_LETTERS.length) >= 58);
  assert.doesNotMatch(HOST_LETTERS, /[ilo01]/);
  const made = [...Array.from({ length: 3000 }, newHostShort), ...(await pool.query('select party_new_host_short() as code from generate_series(1, 3000)')).rows.map(line => line.code)];
  assert.ok(made.every(one => HOST_SHORT.test(one)));
  assert.equal(new Set(made).size, 6000);
  // Every letter comes about as often as the others, in both.
  for (const half of [made.slice(0, 3000), made.slice(3000)]) for (const letter of HOST_LETTERS) {
    const share = half.join('').split(letter).length - 1;
    assert.ok(share > 950 && share < 1400, `${letter} came ${share} times, and 1161 is even`);
  }
});

test('families with one last name on one day, at both schools, all at the same moment', async () => {
  const at: Array<[string, string]> = [['goninjaW', '10:00'], ['goninjaW', '12:00'], ['goninjaW', '14:00'], ['goninjaV', '10:00'], ['goninjaV', '12:00'], ['goninjaV', '14:00']];
  const slots = await Promise.all(at.map(([locationId, time]) => addSlot(35, time, locationId)));
  const answers = await Promise.all(slots.map((slotId, index) => pay(slotId, { ...as('Casey Sample', `family${index}@example.test`), expectedTotalCents: TOTAL[at[index][0]] })));
  assert.ok(answers.every(answer => answer.status === 200), JSON.stringify(answers.map(answer => answer.body)));
  const base = 'sample' + await mmdd(35);
  const names = answers.map(answer => last(answer.body.confirmation.guestLink));
  assert.equal(new Set(names).size, 6);
  assert.equal(names.filter(name => name === base).length, 1);
  for (const [index, name] of names.entries()) assert.match(name, new RegExp(`^${base}(${at[index][0] === 'goninjaW' ? 'w' : 'v'}\\d?)?$`));
  assert.equal(new Set(answers.map(answer => answer.body.confirmation.hostLink)).size, 6);
  // Each one opens its own party.
  for (const [index, name] of names.entries()) assert.deepEqual([(await guest(name)).body.time, (await guest(name)).body.school], [at[index][1], at[index][0] === 'goninjaW' ? 'Waunakee' : 'Verona']);
});

test('the desk, a payment that got its time later, and a name nobody can use get both links too', async () => {
  const outside = await ask(owner, 'POST', '/v1/parties/bookings', { ...form, ...as('Robin Example Jr'), key: newKey(), slotId: await addSlot(31), pay: 'outside', outsideNote: 'Paid by check' });
  assert.deepEqual([outside.body.booking.guestLink, HOST_SHORT.test(last(outside.body.booking.hostLink))], [`https://goninja.net/p/example${await mmdd(31)}`, true]);
  const desk = await ask(owner, 'POST', '/v1/parties/bookings', { ...form, ...as('Robin Example', 'two@example.test'), key: newKey(), slotId: await addSlot(31, '16:00'), pay: 'card', expectedTotalCents: TOTAL.goninjaW });
  assert.equal(desk.body.confirmation.guestLink, `https://goninja.net/p/example${await mmdd(31)}w`);

  // Paid for a time that is gone, and staff find another one: the link has the new day.
  const order = await booked(as('Sam Later', 'later@example.test'), 32);
  await pool.query(`update party_orders set booking_id = null, needs_time = true where claim_key = $1`, ['party:' + order.key]);
  await pool.query(`delete from party_bookings where id = $1`, [order.id]);
  const given = await ask(owner, 'POST', `/v1/parties/orders/${(await orderRow(order.key)).id}/time`, { slotId: await addSlot(45) });
  assert.equal(given.body.guestLink, `https://goninja.net/p/later${await mmdd(45)}`, JSON.stringify(given.body));

  const word = await booked(as('王 芳', 'wang@example.test'), 33);
  assert.ok(SHORT_WORDS.some(one => partyAliasBase(one, '2027-' + word.guest.slice(-4, -2) + '-' + word.guest.slice(-2)) === word.guest), word.guest);
  assert.match(word.guest, GUEST_SHORT);
  assert.equal((await guest(word.guest)).status, 200);
});

test('a party that moves, gets another host name, or is canceled keeps its links, and the long ones work forever', async () => {
  const one = await booked(as('Morgan Mover'));
  const long = await row(one.id);
  const links = `https://goninja.net/p/mover${await mmdd(30)}`;
  assert.equal(one.links.guestLink, links);
  const page = async () => (await ask(owner, 'GET', `/v1/parties/bookings/${one.id}`)).body;
  const moved = await ask(owner, 'POST', `/v1/parties/bookings/${one.id}/move`, { version: (await page()).version, slotId: await addSlot(41, '10:00'), oldTime: 'open' });
  assert.deepEqual([moved.body.guestLink, moved.body.hostLink], [links, one.links.hostLink]);
  await ask(owner, 'PATCH', `/v1/parties/bookings/${one.id}`, { version: (await page()).version, hostName: 'Morgan Other' });
  for (const name of [one.guest, long.guest_code]) assert.deepEqual([(await guest(name)).body.date, (await guest(name)).body.time], [await dayAhead(41), '10:00'], name);
  for (const name of [one.hosts, long.host_code]) assert.deepEqual([(await hostPage(name)).body.hostName, (await hostPage(name)).body.guestLink], ['Morgan Other', links], name);

  // A family can answer on one link and change it on the other.
  const submitKey = newKey();
  const family = { parentName: 'Pat Guest', email: 'pat@example.test', phone: null, allergyNote: '', waiver: null, children: [{ first: 'Casey', last: 'Guest', age: 7 }] };
  assert.equal((await ask('', 'POST', `${BASE}/party/${long.guest_code}/rsvp`, { ...family, submitKey })).status, 200);
  assert.equal((await ask('', 'GET', `${BASE}/party/${one.guest.toUpperCase()}/rsvp/${submitKey}`)).body.children.length, 1);
  assert.equal((await ask('', 'POST', `${BASE}/party/${one.guest}/rsvp/${submitKey}`, { ...family, children: [] })).body.children.length, 0);

  // Somebody else books the first day. The name is still taken.
  assert.equal((await booked(as('Alex Mover', 'alex@example.test'), 30, '16:00')).guest, one.guest + 'w');
  await ask(owner, 'POST', `/v1/parties/bookings/${one.id}/cancel`, { version: (await page()).version, reason: 'Family is sick', oldTime: 'open', feeCents: null });
  assert.deepEqual([(await guest(one.guest)).body.state, (await guest(long.guest_code)).body.state, (await hostPage(one.hosts)).body.state], ['canceled', 'canceled', 'canceled']);
  assert.deepEqual([(await page()).guestLink, (await page()).hostLink], [links, one.links.hostLink]);
});

test('what a stranger reads who guesses the name: first names, the time, the place, and the room left', async () => {
  const one = await booked({ ...as('Jordan Hostname', 'jordan@example.test'), child: { first: 'Riley', last: 'Childname', age: 7 }, secondChild: { first: 'Sam', last: 'Childname', age: 5 } });
  await pool.query(`update party_bookings set party_title = 'Riley Childname turns 7', notes = 'back door' where id = $1`, [one.id]);
  const all = await row(one.id);
  const answer = await ask('', 'POST', `${BASE}/party/${one.guest}/rsvp`, {
    submitKey: newKey(), parentName: 'Pat Guest', email: 'pat@example.test', phone: '608-555-0177', allergyNote: 'tree nuts', waiver: null, children: [{ first: 'Casey', last: 'Guest', age: 7 }] });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const open = (await guest(one.guest)).body;
  assert.deepEqual(Object.keys(open).sort(), ['address', 'brand', 'childFirst', 'date', 'email', 'end', 'goodToKnow', 'listedCanAnswer', 'mapUrl', 'phone', 'school', 'secondChildFirst', 'spotsLeft', 'state', 'text', 'time', 'title', 'waiver']);
  assert.deepEqual([open.childFirst, open.secondChildFirst, open.title, open.spotsLeft], ['Riley', 'Sam', "Riley's Birthday Party", 22]);
  await pool.query(`update party_bookings set status = 'canceled' where id = $1`, [one.id]);
  const canceled = (await guest(one.guest)).body;
  assert.deepEqual(Object.keys(canceled).sort(), ['brand', 'childFirst', 'email', 'phone', 'state', 'text', 'title']);
  for (const text of [open, answer.body.party, canceled].map(body => JSON.stringify(body).toLowerCase())) {
    for (const secret of ['hostname', 'childname', 'jordan', 'casey', 'pat guest', 'example.test', '555-', 'tree nuts', 'peanuts', 'back door', 'turns 7', one.id, one.slotId, all.guest_code, all.host_code, all.host_short, '/h/', 'party-host', one.links.invoiceNumber]) {
      assert.ok(!text.includes(String(secret).toLowerCase()), `the guest page has ${secret}`);
    }
  }
  // The full name of a party that has no first name of its own is cut too.
  await pool.query(`update party_bookings set status = 'booked', child_first = '', child_name = 'Riley Childname' where id = $1`, [one.id]);
  assert.doesNotMatch(JSON.stringify((await guest(one.guest)).body), /Childname/);
});

test('one link never opens the other page, and a wrong name gets the answer of a wrong code', async () => {
  const one = await booked();
  const all = await row(one.id);
  const wrong = await guest('0'.repeat(32));
  assert.deepEqual(code(wrong), [404, 'not_found']);
  for (const name of [one.hosts, all.host_code, 'nobody0101', one.guest + 'w', one.guest.slice(0, -1), 'x', "a'b", '%25', 'a'.repeat(200)]) assert.deepEqual(await guest(name), wrong, 'guest page: ' + name);
  for (const name of [one.guest, all.guest_code, 'nobody0101', one.hosts.slice(0, -1), one.hosts + 'a']) assert.deepEqual(await hostPage(name), wrong, 'host page: ' + name);
  assert.deepEqual(code(await ask('', 'POST', `${BASE}/party/nobody0101/rsvp`, { submitKey: newKey() })), [404, 'not_found']);
  assert.deepEqual(code(await ask('', 'POST', `${BASE}/host/${one.guest}/waiver`, { agreed: true })), [404, 'not_found']);
  // A party of another kind of school is not on these pages.
  await assert.rejects(pool.query(`update party_bookings set guest_short = 'Not Good' where id = $1`, [one.id]), (err: any) => err.constraint === 'party_bookings_guest_short_chk');
});

test('after 30 wrong names a guesser gets no more answers, right or wrong, and a long link still opens', async () => {
  const one = await booked();
  const all = await row(one.id);
  const from = async (ip: string, what: string, name: string) => {
    try { return (await handleGuestPath({ method: 'GET', parts: ['v1', 'public', 'party-booking', what, name], body: {}, pool: pool as any, env: {}, ip }))!.status; } catch (err: any) { return err.status; }
  };
  for (let n = 0; n < 40; n += 1) assert.equal(await from('203.0.113.5', 'party', one.guest), 200, 'the right one is never counted');
  // Names and codes, on both pages, are one count.
  for (let n = 0; n < 30; n += 1) assert.equal(await from('203.0.113.5', n % 2 ? 'party' : 'host', n % 3 ? `guess${1000 + n}` : 'f'.repeat(32)), 404);
  assert.deepEqual([await from('203.0.113.5', 'party', 'guess9999'), await from('203.0.113.5', 'party', one.guest), await from('203.0.113.5', 'host', 'f'.repeat(32))], [429, 429, 429]);
  assert.deepEqual([await from('203.0.113.5', 'party', all.guest_code), await from('203.0.113.5', 'host', one.hosts)], [200, 200]);
  assert.equal(await from('203.0.113.6', 'party', one.guest), 200, 'somebody else is not stopped');
});

test('a paid party is booked with its long links when the short ones cannot be made, also before 252 has run', async () => {
  const quiet = console.error;
  const said: string[] = [];
  console.error = (line: string) => { said.push(String(line)); };
  try {
    await pool.query('alter table party_bookings rename column guest_short to not_yet');
    const one = await booked(as('Jordan Unlucky'));
    const all = await row(one.id);
    assert.deepEqual([one.links.guestLink, HOST_SHORT.test(all.host_short ?? '')], [`https://goninja.net/party-rsvp#${all.guest_code}`, false]);
    assert.deepEqual([one.links.hostLink, (await parties()).length, gateway.moneySent().length], [`https://goninja.net/party-host#${all.host_code}`, 1, 1]);
    assert.equal((await guest(all.guest_code)).status, 200);
    assert.deepEqual([said.length, /unlucky/i.test(said.join())], [1, false], 'the log has no name');
  } finally {
    console.error = quiet;
    await pool.query('alter table party_bookings rename column not_yet to guest_short');
  }
});

test('252: gives upcoming parties their links, in the order they were booked, prints counts only, and a second run changes nothing', async () => {
  const party = async (name: string, days: number, time: string, over: { locationId?: string; status?: string; booked?: string } = {}) => (await pool.query(
    `insert into party_bookings (slot_id, location_id, host_name, host_email, child_name, child_age, guest_count, access_key_hash, status, created_at)
     values ($1, $2, $3, 'pat@example.test', 'Casey', '7', 10, 'x', $4, $5) returning id`,
    [await addSlot(days, time, over.locationId, { status: 'closed', reason: 'booked' }), over.locationId || 'goninjaW', name, over.status || 'booked', over.booked || '2026-12-01'])).rows[0].id;
  const [second, first, verona, none, today, past, canceled, other] = [
    await party('Ana Muestra', 50, '13:00', { booked: '2026-12-09' }), await party('Bo Muestra', 50, '10:00', { booked: '2026-12-02' }), await party('Cy Muestra', 50, '13:00', { locationId: 'goninjaV', booked: '2026-12-10' }),
    await party('Not known', 51, '13:00'), await party('Dee Heute', 0, '00:30'), await party('Eli Gestern', -3, '13:00'), await party('Flo Abgesagt', 52, '13:00', { status: 'canceled' }), await party('Gus Elsewhere', 53, '13:00', { locationId: 'waunakee' })];
  const run = async () => (await pool.query(sql(FILE)) as unknown as Array<{ rows: any[] }>).at(-1)!.rows;
  assert.deepEqual(await run(), [{ upcoming_with_short_links: '5', upcoming_without: '0' }]);
  const base = 'muestra' + await mmdd(50);
  const names = async () => (await pool.query(`select id, guest_short, host_short, guest_code, host_code, updated_at from party_bookings order by id`)).rows;
  const now = new Map((await names()).map(line => [line.id, line]));
  assert.deepEqual([first, second, verona, today].map(id => now.get(id).guest_short), [base, base + 'w', base + 'v', 'heute' + await mmdd(0)]);
  assert.ok(SHORT_WORDS.some(word => now.get(none).guest_short.startsWith(word)));
  for (const id of [first, second, verona, none, today]) assert.match(now.get(id).host_short, HOST_SHORT);
  for (const id of [past, canceled, other]) assert.deepEqual([now.get(id).guest_short, now.get(id).host_short], [null, null]);
  const was = await names();
  // One the older Worker booked in between.
  const late = await party('Hal Muestra', 50, '16:00');
  assert.deepEqual(await run(), [{ upcoming_with_short_links: '6', upcoming_without: '0' }]);
  assert.deepEqual((await names()).filter(line => line.id !== late), was);
  // The Worker goes on from there.
  assert.equal((await row(late)).guest_short, base + 'w2');
  assert.equal((await booked(as('Ida Muestra'), 50, '18:00')).guest, base + 'w3');

  await assert.rejects(pool.query(sql('undo/' + FILE)), /STOP: parties have short links/);
  await pool.query('rollback');
  assert.equal((await names()).length, 10, 'nothing was changed');
  await pool.query(`set party.drop_short_links = 'yes'; ${sql('undo/' + FILE)}; reset party.drop_short_links`);
  assert.equal((await pool.query(`select 1 from information_schema.columns where table_name = 'party_bookings' and column_name in ('guest_short', 'host_short')`)).rowCount, 0);
  assert.equal((await pool.query(`select 1 from pg_proc where proname in ('party_short_codes', 'party_host_last', 'party_new_host_short')`)).rowCount, 0);
  assert.equal((await guest((await row(first)).guest_code)).status, 200);
  await pool.query(sql('undo/' + FILE));
  assert.equal((await run())[0].upcoming_without, '0');
  await pool.query(`insert into schema_migrations (name) values ($1)`, [FILE]);
});

test('parties are brought over while families book: nobody waits forever, and every link is its own', async () => {
  const { bringOverSql, planBringOver } = await import('../src/party-bring-over.ts');
  const [year, month, day] = (await dayAhead(60)).split('-');
  const HEAD = '"Session name","Instructors","Session date","Session time","Member ID","Member name","Email","Phone","Notes","Booked on","Paid","Source"';
  const { HEAD: real } = { HEAD: readFileSync(new URL('./fixtures/party-bring-over/goninjaW.csv', import.meta.url), 'utf8').split('\n')[0] };
  assert.equal(real.split(',').length, HEAD.split(',').length);
  const line = ["Mia's Birthday Party", 'Coach', `${month}/${day}/${year}`, '1:00pm', 'M1', 'Mia Sample', 'mia@example.test', '6085550199', '', '11/01/2026 1:00pm', 'No', 'Website'].map(cell => `"${cell}"`).join(',');
  const times = { ...JSON.parse(readFileSync(new URL('./fixtures/party-bring-over/times.json', import.meta.url), 'utf8')), openFrom: '2027-12-30', openUntil: '2027-12-31' };
  const text = bringOverSql(planBringOver({ locationId: 'goninjaW', csv: [real, line].join('\n') + '\n', times, asOf: '2026-12-26' }));
  const slots = await Promise.all(['08:00', '10:00', '16:00', '18:00'].map(time => addSlot(60, time)));
  const bring = async () => { const client = await pool.connect(); try { await client.query(text); } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); } };
  const [, ...answers] = await Promise.all([bring(), ...slots.map((slotId, index) => pay(slotId, as('Casey Sample', `f${index}@example.test`)))]) as any[];
  assert.ok(answers.every(answer => answer.status === 200), JSON.stringify(answers.map(answer => answer.body)));
  const rows = await parties();
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map(one => one.guest_short.replace(/^sample\d{4}/, '')).sort(), ['', 'w', 'w2', 'w3', 'w4']);
  assert.ok(rows.every(one => HOST_SHORT.test(one.host_short)));
});
