/**
 * Birthday parties from GymDesk: the file is read without showing a name, and the SQL is run on a
 * real blank database. Invented people. Nothing is sent, charged, or counted as CRM income.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { partySlotRef } from '../src/goninja-cutover.ts';
import { migrate } from '../src/migrate.ts';
import { bringOverSql, checkCount, checkTimes, childNameOf, planBringOver, reportLines } from '../src/party-bring-over.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_party_bring_over';
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CSV = readFileSync(here('./fixtures/party-bring-over/goninjaW.csv'), 'utf8');
const TIMES = JSON.parse(readFileSync(here('./fixtures/party-bring-over/times.json'), 'utf8'));
const AS_OF = '2026-12-26';
const HEAD = CSV.split('\n')[0];
let pool: pg.Pool;

const plan = (csv = CSV, times = TIMES) => planBringOver({ locationId: 'goninjaW', csv, times, asOf: AS_OF });
const row = (session: string, date: string, time: string, id: string, name: string, email = id.toLowerCase() + '@example.test', booked = '11/01/2026 1:00pm') =>
  [session, 'Coach', date, time, id, name, email, '6085550199', '', booked, 'No', 'Website'].map(cell => '"' + cell.replace(/"/g, '""') + '"').join(',');
const file = (...rows: string[]) => [HEAD, ...rows].join('\n') + '\n';
const without = (text: string, csv = CSV) => csv.split('\n').filter(line => !line.includes(text)).join('\n');

/** Runs the SQL the way the person does, and gives back its counts. */
async function apply(csv = CSV, times = TIMES): Promise<Record<string, number>> {
  const client = await pool.connect();
  try {
    const results = await client.query(bringOverSql(plan(csv, times))) as unknown as pg.QueryResult[];
    return Object.fromEntries(results.filter(result => result.command === 'SELECT').flatMap(result => result.rows).map(line => [line.what, Number(line.n)]));
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally { client.release(); }
}
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const AT = `(($1::text)::timestamp at time zone 'America/Chicago')`;
const slotAt = (when: string) => one(`select * from party_slots where location_id = 'goninjaW' and starts_at = ${AT} and status <> 'inactive'`, [when]);
const partyAt = (when: string) => one(`select b.*, s.status as slot_status, s.closed_reason from party_bookings b join party_slots s on s.id = b.slot_id where s.starts_at = ${AT}`, [when]);
const guestsOf = (id: string) => all(`select * from party_rsvps where booking_id = $1 order by child_first`, [id]);
const everything = async () => JSON.stringify([await all('select * from party_slots order by id'), await all('select * from party_bookings order by id'), await all('select * from party_rsvps order by id')]);
const addTime = async (when: string, over: Record<string, string> = {}) => String((await one(
  `insert into party_slots (location_id, starts_at, ends_at, status, closed_reason, created_by, updated_by) values ('goninjaW', ${AT}, ${AT} + interval '105 minutes', $2, $3, 'desk@example.test', 'desk@example.test') returning id`,
  [when, over.status || 'open', over.reason || null])).id);
const crmParty = async (slot: string) => {
  await pool.query(`update party_slots set status = 'closed', closed_reason = 'booked' where id = $1`, [slot]);
  await pool.query(`insert into party_bookings (slot_id, location_id, host_name, host_email, child_name, child_age, guest_count, access_key_hash, payment_status, payment_source) values ($1, 'goninjaW', 'Crm Host', 'crm@example.test', 'Crm Child', '7', 20, 'x', 'paid', 'outside')`, [slot]);
};

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  for (const table of ['party_rsvps', 'party_orders', 'party_bookings', 'party_slots']) await pool.query(`delete from ${table}`);
});

test('the file gives the right counts, and no name, email, or phone reaches the screen or problems.txt', () => {
  const read = plan();
  assert.deepEqual(read.counts, {
    rows: 16, past: 1, parties: 4, guests: 8, holds: 1, toCheck: 2, twice: 1,
    leftOut: { camps: 1, 'no-school days': 2, 'open party times': 1 },
  });
  assert.deepEqual(read.parties.map(party => [party.date, party.time, party.childName]), [
    ['2027-01-09', '10:45', 'Mia'], ['2027-01-16', '13:00', 'James'], ['2027-01-17', '15:15', 'Zoe'], ['2027-01-23', '17:30', 'Max'],
  ]);
  const text = reportLines(read).join('\n');
  for (const line of CSV.split('\n').slice(1)) for (const cell of line.split(',').slice(5, 8)) {
    for (const word of cell.replace(/"/g, '').split(/\s+/).filter(part => part.length > 2 && !/^No$/.test(part))) assert.ok(!text.includes(word), 'shows ' + word);
  }
  assert.doesNotMatch(text, /@|60855|Mia|James|Zoe|Max/);
  assert.match(text, /2027-01-17 15:15 host_not_certain/);
  assert.match(text, /2027-01-23 17:30 no_host_email/);
});

test('the family that booked is the one with the earliest booking, and a doubt is marked for a person', () => {
  const [mia, james, zoe, max] = plan().parties;
  assert.deepEqual([mia.hostName, mia.needsCheck, mia.guests.map(guest => [guest.first, guest.last, guest.isChild])], ['Mia Testfield', '', [['Mia', 'Testfield', true], ['Leo', 'Sample', false], ['Ivy', 'Sample', false]]]);
  assert.deepEqual([james.hostName, james.needsCheck, james.guests.map(guest => guest.first)], ['Robin Example', '', ['James', 'Ada']], 'a parent who booked for the child is not a guest');
  assert.match(zoe.needsCheck, /Host not certain/);
  assert.equal(zoe.guests.length, 2);
  assert.deepEqual([max.hostEmail, max.guests.length], ['contact@letsgoninja.com', 1]);
  assert.match(max.needsCheck, /No email for the host/);
  assert.match(plan(CSV.replace(/11\/02\/2026 9:15am/, 'last fall')).parties[0].needsCheck, /Host not certain/, 'a date nobody can read is a doubt');
});

test('titles, 26 people, two titles, a sold time with the open title, and a broken file', () => {
  assert.deepEqual(["Mia's Birthday Party - 7 people", 'Lucas’ Birthday Party with A B', 'Mia & Leo’s Birthday Party', 'Birthday Party'].map(childNameOf), ['Mia', 'Lucas', 'Mia & Leo', '']);
  const crowd = plan(file(...Array.from({ length: 26 }, (_, i) => row("Mia's Birthday Party - 26 people", '01/09/2027', '10:45am', 'P' + i, (i ? 'Guest' + i : 'Mia') + ' Test', undefined, '11/01/2026 1:' + String(i + 10) + 'pm'))));
  assert.equal(crowd.parties[0].guests.length, 26);
  assert.match(crowd.parties[0].needsCheck, /more than 25/);
  const two = plan(file(row("Mia's Birthday Party", '01/09/2027', '10:45am', 'A', 'Mia Test'), row("Leo's Birthday Party", '01/09/2027', '10:45am', 'B', 'Leo Test')));
  assert.deepEqual([two.parties.length, two.blocked, two.problems[0].code], [0, [{ date: '2027-01-09', time: '10:45' }], 'two_titles']);
  assert.ok(!two.open.some(time => time.date === '2027-01-09' && time.time === '10:45'), 'a time that is not clear is never opened');
  const sold = plan(file(row('Birthday Party Available for Booking', '01/09/2027', '10:45am', 'A', 'Mia Test')));
  assert.deepEqual([sold.parties.length, sold.blocked.length, sold.problems[0].code], [0, 1, 'booked_not_named']);
  assert.equal(plan(file(row("Mia's Birthday Party", '01/13/2027', '9:00am', 'A', 'Mia Test'))).problems.at(-1)?.code, 'unusual_time');
  assert.equal(plan('\uFEFF' + file(row("Mia's Birthday Party", '01/09/2027', '10:45am', 'A', 'Mia "Bug"\nTest'))).parties[0].hostName, 'Mia "Bug" Test');
  assert.throws(() => plan(CSV.replace('Booked on', 'Signed up')), /Missing column: Booked on/);
  assert.throws(() => plan(HEAD + '\n'), /no rows/);
  assert.throws(() => plan(file(row("Mia's Birthday Party", 'soon', '10:45am', 'A', 'Mia Test'))), /cannot be read/);
  for (const bad of [{ ...TIMES, openUntil: 'YYYY-MM-DD' }, { ...TIMES, weekly: [] }, { ...TIMES, closed: [{ date: '2027-02-30', time: '10:45' }] }, { ...TIMES, weekly: [{ weekday: 6, time: '10:45' }, { weekday: 6, time: '11:45' }] }]) assert.throws(() => checkTimes(bad), /times file/);
});

test('the two example time lists are right except for the last date, which the person fills in', () => {
  for (const [name, weekly, closed] of [['goninjaW', 8, 18], ['goninjaV', 6, 5]] as const) {
    const raw = JSON.parse(readFileSync(here(`../../docs/crm/party-times-${name}.example.json`), 'utf8'));
    assert.throws(() => checkTimes(raw), /openUntil/);
    const times = checkTimes({ ...raw, openUntil: '2027-12-31' });
    assert.deepEqual([times.weekly.length, times.closed.length], [weekly, closed]);
    for (const at of times.closed) assert.ok(times.weekly.some(line => line.weekday === new Date(at.date + 'T12:00:00Z').getUTCDay() && line.time === at.time), at.date + ' is a weekly time');
  }
});

test('the parties, the hold, and the times are written, paid in GymDesk, and no open time overlaps one', async () => {
  const income = async () => JSON.stringify(await all(`select (select count(*) from charges)::int as charges, (select count(*) from manual_payments)::int as manual, (select count(*) from ledger_entries)::int as ledger, (select count(*) from imported_payments)::int as imported, (select count(*) from audit_log)::int as audit, (select count(*) from outbound_message_log)::int as sent, (select count(*) from leads)::int as leads`));
  const before = await income();
  const counts = await apply();
  assert.deepEqual([counts['parties added'], counts['guests added'], counts['times opened'], counts['NOW: parties from GymDesk']], [4, 8, plan().open.length, 4]);
  const mia = await partyAt('2027-01-09 10:45');
  assert.deepEqual([mia.status, mia.payment_status, mia.payment_source, mia.source, mia.charged, mia.total_cents, mia.order_id, mia.slot_status, mia.closed_reason, mia.child_name, mia.child_age, mia.needs_check],
    ['booked', 'paid', 'gymdesk', 'gymdesk_import', false, 0, null, 'closed', 'gymdesk', 'Mia', '', false]);
  assert.equal(mia.gymdesk_ref, partySlotRef('goninjaW', '2027-01-09', '10:45'));
  assert.match(mia.guest_code + mia.host_code, /^[0-9a-f]{64}$/);
  assert.deepEqual([mia.guest_short, /^[a-hjkmnp-z2-9]{12}$/.test(mia.host_short)], ['testfield0109', true]);
  const guests = await guestsOf(mia.id);
  assert.deepEqual(guests.map(guest => [guest.child_first, guest.status, guest.waiver_accepted, guest.child_age, guest.is_birthday_child, guest.waiver_document_code]),
    [['Ivy', 'rsvp', false, '', false, 'birthday_waiver_guest'], ['Leo', 'rsvp', false, '', false, 'birthday_waiver_guest'], ['Mia', 'rsvp', false, '', true, 'birthday_waiver_host']]);
  const hold = await slotAt('2027-02-27 13:00');
  assert.deepEqual([hold.status, hold.closed_reason, await one('select count(*)::int as n from party_bookings where slot_id = $1', [hold.id])], ['closed', 'gymdesk', { n: 0 }]);
  assert.deepEqual([(await slotAt('2027-01-02 15:15')).closed_reason, (await slotAt('2026-12-27 13:00')).closed_reason, (await slotAt('2027-01-23 17:30')).closed_reason], ['staff', 'staff', 'gymdesk'], 'a party on a closed time keeps its time');
  assert.equal((await one(`select count(*)::int as n from party_slots o join party_slots c on c.id <> o.id and c.status <> 'inactive' and c.starts_at < o.ends_at and c.ends_at > o.starts_at where o.status = 'open'`)).n, 0);
  assert.deepEqual(await all(`select distinct to_char(starts_at at time zone 'America/Chicago', 'Dy HH24:MI') as at from party_slots where status = 'open' order by 1`),
    ['Fri 18:15', 'Sat 10:45', 'Sat 13:00', 'Sat 15:15', 'Sat 17:30', 'Sun 10:45', 'Sun 13:00', 'Sun 15:15'].map(at => ({ at })), 'the hour stays the same in summer');
  assert.equal(await income(), before);
});

test('the same file a second time changes nothing at all', async () => {
  await apply();
  const first = await everything();
  const counts = await apply();
  assert.equal(await everything(), first);
  assert.deepEqual(['parties added', 'parties updated', 'guests added', 'guests updated', 'guests taken off', 'times closed', 'times opened', 'parties not in this list, to check'].map(name => counts[name]), [0, 0, 0, 0, 0, 0, 0, 0]);
  await pool.query(`update party_bookings set needs_check = false, needs_check_reason = null, staff_changed_at = now()`);
  await apply();
  assert.equal((await one(`select count(*)::int as n from party_bookings where needs_check`)).n, 0, 'what a person looked at is not marked again');
});

test('a newer file: a new party, a new guest, a guest who is gone, and a new title', async () => {
  await apply();
  const newer = without('W102', CSV).replace(/Zoe's/g, "Zoey's")
    + row("Ada's Birthday Party", '02/06/2027', '1:00pm', 'N1', 'Ada New') + '\n' + row("Mia's Birthday Party - 4 people", '01/09/2027', '10:45am', 'N2', 'Bo New', 'bo@example.test', '12/24/2026 1:00pm') + '\n';
  const counts = await apply(newer);
  assert.deepEqual([counts['parties added'], counts['parties updated'], counts['guests added'], counts['guests taken off']], [1, 2, 2, 1]);
  assert.equal((await partyAt('2027-01-17 15:15')).child_name, 'Zoey');
  assert.deepEqual([(await slotAt('2027-02-06 13:00')).status, (await slotAt('2027-02-06 13:00')).closed_reason], ['closed', 'gymdesk'], 'the open time is taken');
  const mia = await guestsOf((await partyAt('2027-01-09 10:45')).id);
  assert.deepEqual(mia.map(guest => [guest.child_first, guest.status]), [['Bo', 'rsvp'], ['Ivy', 'rsvp'], ['Leo', 'cancelled'], ['Mia', 'rsvp']]);
  assert.equal((await apply())['guests updated'], 1, 'and back again when the older list was right');
});

test('what staff changed here stays, and a change in GymDesk is marked', async () => {
  await apply();
  const mia = await partyAt('2027-01-09 10:45');
  await pool.query(`update party_bookings set host_name = 'Fixed Name', staff_changed_at = now() where id = $1`, [mia.id]);
  await pool.query(`update party_rsvps set status = 'cancelled', staff_changed_at = now() where booking_id = $1 and child_first = 'Leo'`, [mia.id]);
  await apply(CSV + row("Mia's Birthday Party - 4 people", '01/09/2027', '10:45am', 'N2', 'Bo New', 'bo@example.test', '12/24/2026 1:00pm') + '\n');
  let now = await partyAt('2027-01-09 10:45');
  assert.deepEqual([now.host_name, now.needs_check], ['Fixed Name', false], 'one more guest is not a reason to look');
  assert.deepEqual((await guestsOf(mia.id)).filter(guest => guest.status === 'rsvp').map(guest => guest.child_first), ['Bo', 'Ivy', 'Mia'], 'a guest staff took off stays off');
  await apply(CSV.replace('Mia Testfield,pat.testfield@', 'Mia Testfield,new.address@'));
  now = await partyAt('2027-01-09 10:45');
  assert.deepEqual([now.host_name, now.host_email, now.needs_check], ['Fixed Name', 'pat.testfield@example.test', true]);
  assert.match(now.needs_check_reason, /changed in GymDesk/);
});

test('a party staff moved or canceled is never moved back or booked again', async () => {
  await apply();
  const [mia, james] = [await partyAt('2027-01-09 10:45'), await partyAt('2027-01-16 13:00')];
  const target = await slotAt('2027-02-06 13:00');
  await pool.query(`update party_slots set status = 'closed', closed_reason = 'gymdesk' where id = $1`, [target.id]);
  await pool.query(`update party_slots set status = 'open', closed_reason = null, updated_by = 'lead@example.test' where id = any ($1)`, [[mia.slot_id, james.slot_id]]);
  await pool.query(`update party_bookings set slot_id = $2, moved_at = now(), staff_changed_at = now() where id = $1`, [mia.id, target.id]);
  await pool.query(`update party_bookings set status = 'canceled', canceled_at = now(), staff_changed_at = now() where id = $1`, [james.id]);
  await crmParty(mia.slot_id); // the old time was sold to somebody else
  const counts = await apply();
  assert.deepEqual([counts['parties added'], counts['parties staff changed, left alone']], [0, 2]);
  assert.equal((await partyAt('2027-02-06 13:00')).id, mia.id);
  assert.equal((await one('select status from party_bookings where id = $1', [james.id])).status, 'canceled');
  assert.equal((await slotAt('2027-01-16 13:00')).status, 'open');
  // GymDesk did the same move later: it is one party, not two.
  const same = CSV.replace(/^("Mia's.*?),01\/09\/2027,10:45am/gm, '$1,02/06/2027,1:00pm');
  assert.equal((await apply(same))['parties added'], 0);
  assert.equal((await one(`select count(*)::int as n from party_bookings where child_name = 'Mia'`)).n, 1);
});

test('a party that is gone from the newer file is marked once, not canceled, and its time stays closed', async () => {
  await apply();
  const newer = without("James’");
  assert.equal((await apply(newer))['parties not in this list, to check'], 1);
  const james = await partyAt('2027-01-16 13:00');
  assert.deepEqual([james.status, james.slot_status, james.needs_check, james.needs_check_reason], ['booked', 'closed', true, 'Not in the newest GymDesk list. It may be canceled or moved there.']);
  await pool.query('update party_bookings set needs_check = false, staff_changed_at = now() where id = $1', [james.id]);
  assert.equal((await apply(newer))['parties not in this list, to check'], 0);
  assert.equal((await partyAt('2027-01-16 13:00')).needs_check, false);
});

test('a time the CRM sold, or is being paid for, stops everything and says when', async () => {
  const slot = await addTime('2027-01-09 10:45');
  await crmParty(slot);
  const before = await everything();
  await assert.rejects(apply(), /STOP: the GymDesk party on 2027-01-09 at 10:45 .*2027-01-09 10:45 want the same time/);
  assert.equal(await everything(), before);
  await pool.query('delete from party_bookings');
  await pool.query(`update party_slots set closed_reason = 'paying'`);
  await pool.query(`insert into party_orders (claim_key, slot_id, location_id, merchant_location_id, channel, buyer_name, buyer_email, buyer_phone, details, quote, total_cents, invoice_number, recorded_by)
    values ('party:aaaaaaaaaaaaaaaaaaaa', $1, 'goninjaW', 'goninja_waunakee', 'online', 'A', 'a@example.test', '1', '{}', '{}', 100, 'pty1', 'x')`, [slot]);
  await assert.rejects(apply(), /STOP: .*10:45/);
  await pool.query('delete from party_orders');
  await pool.query('delete from party_slots');
  await crmParty(await addTime('2027-01-09 11:30'));
  await assert.rejects(apply(), /11:30 want the same time/, 'a time that only overlaps counts too');
  await pool.query('delete from party_bookings');
  await pool.query('delete from party_slots');
  await crmParty(await addTime('2027-02-27 13:00'));
  await assert.rejects(apply(), /GymDesk holds 2027-02-27 at 13:00/);
});

test('a time staff opened, closed, or removed stays that way, and a made-up time put away by 210 does not count', async () => {
  await addTime('2027-01-02 15:15'); // in the closed list, opened by staff
  await addTime('2027-01-02 13:00', { status: 'closed', reason: 'staff' });
  await addTime('2027-01-02 10:45', { status: 'inactive' });
  await addTime('2027-01-03 11:15'); // overlaps the weekly 10:45
  await pool.query(`insert into party_slots (location_id, starts_at, ends_at, status) values ('goninjaW', '2027-05-15 10:45-05', '2027-05-15 12:30-05', 'inactive')`);
  await apply();
  assert.deepEqual([(await slotAt('2027-01-02 15:15')).status, (await slotAt('2027-01-02 13:00')).status, await slotAt('2027-01-02 10:45'), await slotAt('2027-01-03 10:45')], ['open', 'closed', undefined, undefined]);
  assert.equal((await slotAt('2027-05-15 10:45')).status, 'open');
  // The held family is booked in the CRM after the desk opened the time. The hold does not come back.
  const hold = await slotAt('2027-02-27 13:00');
  await pool.query(`update party_slots set status = 'open', closed_reason = null, updated_by = 'desk@example.test' where id = $1`, [hold.id]);
  await crmParty(hold.id);
  await apply();
  assert.equal((await slotAt('2027-02-27 13:00')).closed_reason, 'booked');
});

test('a party the older importer made is taken over, not doubled', async () => {
  const ref = partySlotRef('goninjaW', '2027-01-09', '10:45');
  await pool.query(`insert into party_slots (location_id, starts_at, ends_at, status, gymdesk_ref, import_batch) values ('goninjaW', '2027-01-09 10:45-06', '2027-01-09 12:30-06', 'closed', $1, 'regs')`, [ref]);
  await pool.query(`insert into party_bookings (slot_id, location_id, host_name, host_email, child_name, child_age, guest_count, access_key_hash, source, gymdesk_ref, import_batch) select id, location_id, 'Host', '', 'Student', '', 1, $1, 'gymdesk_import', $1, 'regs' from party_slots`, [ref]);
  await pool.query(`insert into party_rsvps (booking_id, child_first, child_last, child_age, parent_name, parent_email, status, waiver_document_code, guest_token_hash, source, gymdesk_ref) select id, 'Leo', 'Sample', '', '', '', 'rsvp', '', repeat('a', 64), 'gymdesk_import', repeat('a', 64) from party_bookings`);
  assert.equal((await apply())['parties updated'], 1);
  const mia = await partyAt('2027-01-09 10:45');
  assert.deepEqual([mia.host_name, mia.payment_source, (await guestsOf(mia.id)).filter(guest => guest.status === 'rsvp').length], ['Mia Testfield', 'gymdesk', 3]);
  assert.equal((await one(`select count(*)::int as n from party_slots where starts_at = '2027-01-09 10:45-06'`)).n, 1);
});

test('names with quotes and dollar signs cannot end the SQL text', async () => {
  const name = `Mia $data$;'); drop table party_slots; -- \\ é 🎉`;
  await apply(file(row("Mia's Birthday Party", '01/09/2027', '10:45am', 'A', name)));
  assert.equal((await partyAt('2027-01-09 10:45')).host_name, name.replace(/\s+/g, ' '));
});

test('the command: private files, nothing in a repository, and nothing written by a check', () => {
  const folder = mkdtempSync(join(tmpdir(), 'party-bring-'));
  const run = (...extra: string[]) => {
    const out = spawnSync(process.execPath, ['--experimental-strip-types', here('../scripts/party-bring-over.ts'), '--location', 'goninjaW', '--csv', here('./fixtures/party-bring-over/goninjaW.csv'), '--times', here('./fixtures/party-bring-over/times.json'), '--as-of', AS_OF, ...extra], { encoding: 'utf8' });
    return { code: out.status, text: out.stdout + out.stderr };
  };
  try {
    const out = join(folder, 'private');
    const checked = run('--out', out, '--check-only');
    assert.equal(checked.code, 0);
    assert.match(checked.text, /Parties: 4[\s\S]*Nothing was written/);
    assert.equal(existsSync(out), false);
    assert.match(run('--out', out).text, /Missing --parties/, 'the count is asked for before anything is written');
    const wrong = run('--out', out, '--parties', '8');
    assert.deepEqual([wrong.code, /has 4 parties for goninjaW, and you expected 8\. Is it the file of the other location\?/.test(wrong.text), existsSync(out)], [1, true, false]);
    assert.equal(run('--check-only', '--parties', '8').code, 1);
    const wrote = run('--out', out, '--parties', '4');
    assert.equal(wrote.code, 0);
    assert.doesNotMatch(wrote.text, /Mia|Testfield|@example/);
    assert.doesNotMatch(readFileSync(join(out, 'problems.txt'), 'utf8'), /Mia|Testfield|@/);
    assert.deepEqual([out, join(out, 'apply.sql'), join(out, 'problems.txt')].map(path => (statSync(path).mode & 0o777).toString(8)), ['700', '600', '600']);
    assert.equal(run('--out', out, '--parties', '4').code, 0, 'a second run writes over the first');
    const inRepo = run('--out', here('./not-here/deep'), '--parties', '4');
    assert.deepEqual([inRepo.code, /inside a git repository/.test(inRepo.text), existsSync(here('./not-here'))], [1, true, false]);
    writeFileSync(join(folder, 'bad.csv'), 'a,b\n1,2\n');
    const bad = run('--out', out, '--parties', '4', '--csv', join(folder, 'bad.csv'));
    assert.deepEqual([bad.code, /Missing column/.test(bad.text)], [1, true]);
    assert.match(run('--out', out, '--color', 'red').text, /Not understood: --color/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

const SATURDAYS = ['01/09', '01/16', '01/23', '01/30', '02/06', '02/13', '02/20', '03/06', '03/13', '03/20', '03/27'];
const day = (monthDay: string) => '2027-' + monthDay.replace('/', '-');
const ODD = ["Mia's 7th Birthday", "Mia's Bday Party", "Mia's B-Day Party with Ana", 'Private Party - Sample', 'Hold for Sample Family', 'RESERVED: Sample family', "Mia's Birthday Bash", 'Birthday: Mia', "Mia's Birthday - Party", 'Sample Family 1pm', 'Birthday Boy Camp'];

test('a title this tool does not know is never dropped: its time is closed, and the report says when', async () => {
  const csv = file(...ODD.map((title, i) => row(title, SATURDAYS[i] + '/2027', '1:00pm', 'O' + i, 'Odd Person')));
  const read = plan(csv);
  assert.deepEqual([read.parties.length, read.blocked.length, read.problems.map(line => [line.date, line.time, line.code])], [0, ODD.length, ODD.map((_, i) => [day(SATURDAYS[i]), '13:00', 'unknown_title'])]);
  assert.equal(read.counts.leftOut.other, ODD.length - 1);
  assert.ok(!read.open.some(at => at.time === '13:00' && SATURDAYS.some(date => day(date) === at.date)));
  assert.doesNotMatch(reportLines(read).join('\n'), /Mia|Sample|Odd Person/);
  await apply(csv);
  for (const date of SATURDAYS) assert.deepEqual([(await slotAt(day(date) + ' 13:00')).status, (await slotAt(day(date) + ' 13:00')).closed_note], ['closed', 'The GymDesk list is not clear for this time']);
  const before = await everything();
  await apply(csv);
  assert.equal(await everything(), before, 'a second run changes nothing');
  assert.throws(() => plan(file(row("Mia's 7th Birthday", '01/09/2027', 'noon-ish', 'A', 'Mia Test'))), /may be a party, and its date or time cannot be read/);
});

test('an unknown title in a newer file closes a time that was open, and a camp or a class at a party time does too', async () => {
  await apply();
  assert.equal((await slotAt('2027-02-06 13:00')).status, 'open');
  const newer = CSV + row('Leo turns 6', '02/06/2027', '1:30pm', 'N1', 'Leo Odd') + '\n' + row('Summer Camp', '02/07/2027', '7:45am', 'N2', 'Camp Odd') + '\n' + row('Open Gym', '02/13/2027', '6:00pm', 'N3', 'Gym Odd') + '\n';
  const read = plan(newer);
  assert.deepEqual(read.problems.filter(line => /unknown_title|other_session/.test(line.code)).map(line => [line.date, line.time, line.code]), [
    ['2027-02-06', '13:30', 'unknown_title'], ['2027-02-07', '10:45', 'other_session'], ['2027-02-07', '13:00', 'other_session'], ['2027-02-07', '15:15', 'other_session'], ['2027-02-13', '17:30', 'other_session'],
  ]);
  // The desk sold the time of the open gym meanwhile. A session that is not a party does not stop the tool.
  await crmParty((await slotAt('2027-02-13 17:30')).id);
  await apply(newer);
  for (const at of ['2027-02-06 13:00', '2027-02-06 13:30', '2027-02-06 15:15', '2027-02-07 10:45', '2027-02-07 15:15']) assert.equal((await slotAt(at)).status, at === '2027-02-06 15:15' ? 'open' : 'closed', at);
  assert.equal((await slotAt('2027-02-13 17:30')).closed_reason, 'booked');
});

test('a party whose title became unusual stays, is marked, and stops nothing', async () => {
  await apply();
  await apply(CSV.replace(/^"James’ Birthday Party - 3 people"/gm, '"James turns 8"'));
  const james = await partyAt('2027-01-16 13:00');
  assert.deepEqual([james.status, james.slot_status, james.needs_check], ['booked', 'closed', true]);
  const both = plan(CSV + row('Sample Family 1pm', '01/16/2027', '1:00pm', 'N9', 'Somebody Else') + '\n');
  assert.equal(both.parties.length, 4, 'a second title does not take the party away');
  assert.match(both.parties[1].needsCheck, /something else at this same time/);
});

test('the count shows the wrong file, because the times cannot', () => {
  const verona = file(row("Mia's Birthday Party", '01/09/2027', '1:00pm', 'A', 'Mia Test'), row("Leo's Birthday Party", '01/10/2027', '3:15pm', 'B', 'Leo Test'));
  assert.equal(plan(verona).problems.length, 0);
  assert.throws(() => checkCount(plan(verona), 15), /has 2 parties for goninjaW, and you expected 15/);
  checkCount(plan(verona), 2);
});

const MIA = file(row("Mia's Birthday Party - 2 people", '01/16/2027', '1:00pm', 'M1', 'Mia First', 'first@example.test'), row("Mia's Birthday Party - 2 people", '01/16/2027', '1:00pm', 'M2', 'Ana Friend', 'ana@example.test', '11/05/2026 1:00pm'));
const LEO = file(row("Leo's Birthday Party - 2 people", '01/16/2027', '1:00pm', 'L1', 'Leo Second', 'second@example.test'), row("Leo's Birthday Party - 2 people", '01/16/2027', '1:00pm', 'L2', 'Bo Friend', 'bo@example.test', '11/05/2026 1:00pm'));

test('another family at the same time in a newer file gets its own links, and nobody of the first one stays', async () => {
  await apply(MIA);
  const first = await partyAt('2027-01-16 13:00');
  // The desk looked at it, wrote a note, and a guest answered on the first link.
  await pool.query(`update party_bookings set staff_changed_at = now(), needs_check = false, allergies = 'nuts', second_child = '{"first":"Zed","last":"First","age":5}', child_age = '7' where id = $1`, [first.id]);
  await pool.query(`insert into party_rsvps (booking_id, child_first, child_last, child_age, parent_name, parent_email, status, waiver_document_code, guest_token_hash, submit_key_hash) values ($1, 'Cleo', 'Guest', '6', 'Pat', 'pat@example.test', 'rsvp', 'x', 'token', 'key')`, [first.id]);
  assert.equal((await apply(LEO))['parties of another family now, to check'], 1);
  const now = await partyAt('2027-01-16 13:00');
  assert.deepEqual([now.id, now.child_name, now.host_name, now.needs_check, now.allergies, now.second_child, now.child_age], [first.id, 'Leo', 'Leo Second', true, '', null, '']);
  assert.match(now.needs_check_reason, /^Another family has this time in GymDesk now\./);
  assert.ok(now.guest_code !== first.guest_code && now.host_code !== first.host_code);
  assert.deepEqual([first.guest_short, now.guest_short, now.host_short !== first.host_short], ['first0116', 'second0116', true], 'the first family cannot open the page of the second');
  assert.deepEqual((await guestsOf(now.id)).filter(guest => guest.status === 'rsvp').map(guest => guest.child_first), ['Bo', 'Leo']);
  assert.match((await one(`select detail->>'text' as text from audit_log where action = 'party_other_family' and entity_id = $1`, [first.id])).text, /Before: Mia, Mia First, first@example\.test/);
  const before = await everything();
  await apply(LEO);
  assert.equal(await everything(), before, 'the links stay on the next run');
});

test('SQL made before there were short links does not leave the first family a link that opens the party of the second', async () => {
  await apply(MIA);
  const first = await partyAt('2027-01-16 13:00');
  const old = bringOverSql(plan(LEO)).split('\n').filter(line => !/party_short_codes|party-short-links/.test(line)).join('\n');
  assert.equal(bringOverSql(plan(LEO)).split('\n').length - old.split('\n').length, 2);
  await pool.query(old);
  const now = await partyAt('2027-01-16 13:00');
  assert.deepEqual([now.id, now.host_name, first.guest_short, now.guest_short], [first.id, 'Leo Second', 'first0116', 'second0116']);
  assert.ok(/^[a-hjkmnp-z2-9]{12}$/.test(now.host_short) && now.host_short !== first.host_short);
  // A party that only the old SQL added has no short links until 252 runs again.
  await pool.query('delete from party_rsvps'); await pool.query('delete from party_bookings'); await pool.query('delete from party_slots');
  await pool.query(old);
  assert.equal((await partyAt('2027-01-16 13:00')).guest_short, null);
  await pool.query(readFileSync(here('../migrations/252_party_short_links.sql'), 'utf8'));
  assert.equal((await partyAt('2027-01-16 13:00')).guest_short, 'second0116');
});

test('the same family with a new title, a new guest list, or one friend left keeps its links', async () => {
  await apply(MIA);
  const links = async () => { const party = await partyAt('2027-01-16 13:00'); return [party.guest_code, party.host_code, party.guest_short, party.host_short].join(); };
  const before = await links();
  await apply(MIA.replace(/Mia's/g, "Mia Rose's").replace('"M2"', '"M9"').replace('Ana Friend', 'New Friend').replace('ana@', 'new@'));
  assert.equal(await links(), before);
  await apply(file(row("Leo's Birthday Party", '01/16/2027', '1:00pm', 'L1', 'Leo Second', 'second@example.test'), row("Leo's Birthday Party", '01/16/2027', '1:00pm', 'N9', 'New Friend', 'new@example.test', '11/05/2026 1:00pm')));
  const now = await partyAt('2027-01-16 13:00');
  assert.equal(await links(), before);
  assert.match(now.needs_check_reason, /The birthday child and the family that booked are different/);
});

test('when staff canceled the first party and GymDesk sold the time again, the new party takes the time', async () => {
  await apply(MIA);
  const first = await partyAt('2027-01-16 13:00');
  await pool.query(`update party_bookings set status = 'canceled', canceled_at = now(), staff_changed_at = now() where id = $1`, [first.id]);
  await pool.query(`update party_slots set status = 'open', closed_reason = null, updated_by = 'lead@example.test' where id = $1`, [first.slot_id]);
  assert.equal((await apply(MIA))['parties added'], 0);
  assert.equal((await slotAt('2027-01-16 13:00')).status, 'open', 'the same family stays canceled');
  assert.equal((await apply(LEO))['parties added'], 1);
  assert.deepEqual([(await slotAt('2027-01-16 13:00')).status, await all(`select child_name, status from party_bookings order by child_name`)], ['closed', [{ child_name: 'Leo', status: 'booked' }, { child_name: 'Mia', status: 'canceled' }]]);
  const before = await everything();
  await apply(LEO);
  assert.equal(await everything(), before);
});

test('a guest who answered on the new link before GymDesk listed them is one guest', async () => {
  await apply(MIA);
  const party = await partyAt('2027-01-16 13:00');
  const answer = (first: string, email: string) => pool.query(
    `insert into party_rsvps (booking_id, child_first, child_last, child_age, parent_name, parent_email, status, waiver_document_code, guest_token_hash, submit_key_hash) values ($1, $2, 'New', '6', 'Pat New', $3, 'rsvp', 'x', $2 || 't', $2)`, [party.id, first, email]);
  await answer('Cleo', 'cleo@example.test');
  await answer('Drew', 'drew@example.test');
  const more = MIA + row("Mia's Birthday Party", '01/16/2027', '1:00pm', 'N1', 'Cleo New', 'other@example.test', '12/01/2026 1:00pm') + '\n' + row("Mia's Birthday Party", '01/16/2027', '1:00pm', 'N2', 'Pat New', 'drew@example.test', '12/01/2026 1:05pm') + '\n';
  assert.equal((await apply(more))['guests added'], 0);
  const coming = async () => (await guestsOf(party.id)).filter(guest => guest.status === 'rsvp').map(guest => guest.child_first);
  assert.deepEqual(await coming(), ['Ana', 'Cleo', 'Drew', 'Mia']);
  await apply(more);
  await apply(MIA);
  assert.deepEqual(await coming(), ['Ana', 'Cleo', 'Drew', 'Mia'], 'an answer on our page stays, whatever GymDesk says later');
});

test('an answer with a wrong name before GymDesk listed the family takes no brother or sister', async () => {
  await apply(MIA);
  const party = await partyAt('2027-01-16 13:00');
  await pool.query(`insert into party_rsvps (booking_id, child_first, child_last, child_age, parent_name, parent_email, status, waiver_document_code, guest_token_hash, submit_key_hash) values ($1, 'Leon', 'New', '6', 'Sam New', 'sam@example.test', 'rsvp', 'x', 't', 'k')`, [party.id]);
  const more = MIA + ['Ivy New', 'Leo New'].map((name, i) => row("Mia's Birthday Party", '01/16/2027', '1:00pm', `S${i}`, name, 'sam@example.test', '12/01/2026 1:00pm') + '\n').join('');
  assert.equal((await apply(more))['guests added'], 2);
  assert.deepEqual((await guestsOf(party.id)).filter(guest => guest.status === 'rsvp').map(guest => guest.child_first), ['Ana', 'Ivy', 'Leo', 'Leon', 'Mia']);
});

test('after staff canceled a party at an unusual time and sell the normal ones, the list can be loaded again', async () => {
  const odd = file(row("Mia's Birthday Party", '01/16/2027', '2:00pm', 'M1', 'Mia Test'));
  await apply(odd);
  const party = await partyAt('2027-01-16 14:00');
  assert.ok(party);
  await pool.query(`update party_bookings set status = 'canceled', canceled_at = now(), staff_changed_at = now() where id = $1`, [party.id]);
  await pool.query(`update party_slots set closed_reason = 'staff', updated_by = 'lead@example.test' where id = $1`, [party.slot_id]);
  await addTime('2027-01-16 13:00');
  await pool.query(`insert into party_slots (location_id, starts_at, ends_at, status, closed_reason, created_by) values ('goninjaW', '2027-01-17 14:00 America/Chicago', '2027-01-17 15:45 America/Chicago', 'closed', 'gymdesk', 'x')`);
  await pool.query(`delete from party_slots where starts_at = '2027-01-17 13:00 America/Chicago'`);
  await addTime('2027-01-17 13:00');
  await apply(odd);
  assert.deepEqual([(await slotAt('2027-01-16 13:00')).status, (await slotAt('2027-01-17 13:00')).status, (await slotAt('2027-01-16 14:00')).status], ['open', 'open', 'closed']);
  await crmParty(String((await slotAt('2027-01-16 14:00')).id));
  await assert.rejects(apply(MIA.replace(/1:00pm/g, '5:30pm')), /STOP: 1 open times overlap a time that is taken/, 'a sold time still counts');
});

test('a parent who answered with another email before GymDesk listed them is one guest', async () => {
  await apply(MIA);
  const party = await partyAt('2027-01-16 13:00');
  await pool.query(`insert into party_rsvps (booking_id, child_first, child_last, child_age, parent_name, parent_email, status, waiver_document_code, guest_token_hash, submit_key_hash) values ($1, 'Cleo', 'New', '6', 'Pat New', 'home@example.test', 'rsvp', 'x', 't', 'k')`, [party.id]);
  assert.equal((await apply(MIA + row("Mia's Birthday Party", '01/16/2027', '1:00pm', 'N1', 'Pat New', 'work@example.test', '12/01/2026 1:00pm') + '\n'))['guests added'], 0);
});
