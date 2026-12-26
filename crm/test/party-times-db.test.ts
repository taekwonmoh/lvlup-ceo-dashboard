import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { pool } from './money-desk.ts';
import { addSlot, ask, clearParties, closeParties, code, dayAhead, front, instructor, lead, openParties, otherLead, owner, pay, slotRow } from './party-desk.ts';

before(() => openParties('crm_party_times'));
after(closeParties);
beforeEach(clearParties);

const T = '/v1/parties/times';
const board = async (from: string, to: string, who = owner) => (await ask(who, 'GET', `/v1/parties/board?locationId=goninjaW&from=${from}&to=${to}`)).body;

test('a weekly time keeps its hour when the clocks change in March and in November', async () => {
  // Fixed days, checked with the clock moved back so they stay in the future.
  const local = async (from: string, to: string) => {
    const { status, body } = await ask(lead, 'POST', `${T}/weekly`, { locationId: 'goninjaW', weekday: 0, time: '13:00', from, to, preview: false });
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  assert.deepEqual((await local('2027-03-07', '2027-03-21')).added, 3);
  assert.deepEqual((await local('2027-10-31', '2027-11-14')).added, 3);
  const rows = (await board('2027-03-01', '2027-11-30')).times.map((row: any) => [row.date, row.time, row.end]);
  assert.deepEqual(rows, ['2027-03-07', '2027-03-14', '2027-03-21', '2027-10-31', '2027-11-07', '2027-11-14'].map(date => [date, '13:00', '14:45']));
  const hours = (await pool.query(`select extract(hour from starts_at at time zone 'UTC')::int as h, extract(epoch from ends_at - starts_at)::int / 60 as m from party_slots order by starts_at`)).rows;
  assert.deepEqual(hours.map(row => [row.h, row.m]), [[19, 105], [18, 105], [18, 105], [18, 105], [19, 105], [19, 105]]);
});

test('weekly times: a preview writes nothing, a second run adds nothing, and a time staff closed stays closed', async () => {
  const [from, to] = [await dayAhead(1), await dayAhead(28)];
  const weekday = new Date(from + 'T12:00:00Z').getUTCDay();
  const ask4 = (preview: boolean | undefined) => ask(lead, 'POST', `${T}/weekly`, { locationId: 'goninjaW', weekday, time: '10:00', from, to, preview });
  assert.deepEqual((await ask4(undefined)).body, { added: 4, nextToClosed: [], skipped: [] });
  assert.equal((await pool.query('select 1 from party_slots')).rowCount, 0);
  assert.equal((await ask4(false)).body.added, 4);
  const second = (await board(from, to)).times[1];
  assert.equal((await ask(lead, 'POST', `${T}/${second.slotId}/close`, { note: 'Staff training' })).status, 200);
  const again = (await ask4(false)).body;
  assert.deepEqual([again.added, again.skipped.map((row: any) => row.why)], [0, ['exists', 'closed', 'exists', 'exists']]);
  assert.deepEqual(await slotRow(second.slotId), { status: 'closed', reason: 'staff' });
  // One that crosses an existing party time is left out, and named.
  const crosses = (await ask(lead, 'POST', `${T}/weekly`, { locationId: 'goninjaW', weekday, time: '11:00', from, to, preview: true })).body;
  assert.deepEqual([crosses.added, crosses.nextToClosed, crosses.skipped.map((row: any) => row.why)], [1, [second.date], ['overlaps', 'overlaps', 'overlaps']], 'the one staff closed is named');
});

test('one time: added once, never on top of another, and never in the past', async () => {
  const date = await dayAhead(5);
  const add = (time: string, day = date, who = lead, locationId = 'goninjaW') => ask(who, 'POST', T, { locationId, date: day, time });
  const made = await add('13:00');
  assert.equal(made.status, 201);
  assert.deepEqual(code(await add('13:00')), [409, 'time_exists']);
  assert.deepEqual(code(await add('14:30')), [409, 'overlaps']);
  assert.equal((await add('14:45')).status, 201);
  assert.equal((await add('13:00', date, otherLead, 'goninjaV')).status, 201);
  assert.deepEqual(code(await add('13:00', await dayAhead(-1))), [400, 'in_past']);
  assert.deepEqual(code(await add('25:00')), [400, 'bad_time']);
  assert.deepEqual(code(await add('13:00', '2027-02-30')), [400, 'bad_date']);
  for (const who of [front, instructor]) assert.deepEqual(code(await add('17:00', date, who)), [403, 'forbidden']);
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => add('18:00')))).map(row => row.status).sort(), [201, 409, 409]);
});

test('closing and opening: not a time with a party, and not one that is being paid for', async () => {
  const slotId = await addSlot(20);
  const press = (what: string, id = slotId, who = lead) => ask(who, 'POST', `${T}/${id}/${what}`, { note: 'Lights out' });
  assert.deepEqual((await press('close')).body, { slotId, state: 'closed', note: 'Lights out' });
  assert.equal((await press('close')).status, 200);
  const closed = (await board(await dayAhead(0), await dayAhead(30))).times[0];
  assert.deepEqual([closed.state, closed.reason, closed.note], ['closed', 'staff', 'Lights out']);
  assert.equal((await press('open')).body.state, 'open');
  assert.equal((await pay(slotId)).status, 200);
  assert.deepEqual([code(await press('close')), code(await press('open'))], [[409, 'has_party'], [409, 'has_party']]);
  assert.deepEqual(code(await press('open', slotId, otherLead)), [404, 'not_found']);
  const paying = await addSlot(21, '13:00', 'goninjaW', { status: 'closed', reason: 'paying' });
  assert.deepEqual(code(await press('open', paying)), [409, 'being_checked']);
});

test('after a party at an unusual time is canceled, the normal times around it can be sold again', async () => {
  for (const oldTime of ['closed', 'open'] as const) {
    await clearParties();
    const [one, odd, three] = [await addSlot(30, '13:00'), await addSlot(30, '14:00'), await addSlot(30, '15:15')];
    const paid = await pay(odd);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    // What the GymDesk tool does with the times next to a party.
    await pool.query(`update party_slots set status = 'closed', closed_reason = 'gymdesk', closed_note = 'Overlaps a GymDesk party' where id = any($1::uuid[])`, [[one, three]]);
    const press = (what: string, id: string) => ask(lead, 'POST', `${T}/${id}/${what}`, {});
    const refused = await press('open', one);
    assert.deepEqual(code(refused), [409, 'overlaps']);
    assert.match(refused.body.error.message, /Another party time, 2:00 PM, is too close/);
    const id = (await pool.query(`select id from party_bookings where slot_id = $1`, [odd])).rows[0].id;
    const { version } = (await ask(lead, 'GET', `/v1/parties/bookings/${id}`)).body;
    const canceled = await ask(lead, 'POST', `/v1/parties/bookings/${id}/cancel`, { version, reason: 'Family is sick', oldTime, feeCents: null });
    assert.deepEqual([canceled.status, canceled.body.oldTimeNote, (await slotRow(odd)).status], [200, null, oldTime]);
    if (oldTime === 'open') {
      assert.match((await press('open', one)).body.error.message, /close 2:00 PM first/);
      assert.equal((await press('close', odd)).status, 200);
    }
    assert.deepEqual([(await press('open', one)).status, (await press('open', three)).status], [200, 200]);
    assert.deepEqual(code(await press('open', odd)), [409, 'overlaps'], 'and never two times that cross');
    assert.equal((await pay(one, { host: { name: 'Jordan Sample', email: 'next@example.test', phone: '608-555-0123' } })).status, 200);
  }
});

test('a time GymDesk has something at blocks the times next to it until a manager looked', async () => {
  const [one, odd] = [await addSlot(30, '13:00', 'goninjaW', { status: 'closed', reason: 'gymdesk' }), await addSlot(30, '14:00', 'goninjaW', { status: 'closed', reason: 'gymdesk' })];
  await pool.query(`update party_slots set import_batch = 'gymdesk-bring-over:hold' where id = $1`, [odd]);
  const press = (what: string, id: string, who = lead) => ask(who, 'POST', `${T}/${id}/${what}`, {});
  const refused = await press('open', one);
  assert.deepEqual(code(refused), [409, 'gymdesk_hold']);
  assert.match(refused.body.error.message, /GymDesk has something at 2:00 PM/);
  assert.deepEqual(code(await ask(lead, 'POST', T, { locationId: 'goninjaW', date: await dayAhead(30), time: '15:15' })), [409, 'gymdesk_hold']);
  assert.deepEqual(code(await press('close', odd, front)), [403, 'forbidden']);
  assert.equal((await press('close', odd)).status, 200);
  assert.deepEqual(await slotRow(odd), { status: 'closed', reason: 'staff' });
  assert.equal((await press('open', one)).status, 200);
  // A time that was never on the board, next to one that is only closed.
  assert.equal((await ask(lead, 'POST', T, { locationId: 'goninjaW', date: await dayAhead(30), time: '15:15' })).status, 201);
});

test('every week fills in a normal time next to one that is only closed, like one time does', async () => {
  const day = await dayAhead(30);
  const odd = await addSlot(30, '14:00', 'goninjaW', { status: 'closed', reason: 'gymdesk' });
  await pool.query(`update party_slots set import_batch = 'gymdesk-bring-over:hold' where id = $1`, [odd]);
  const weekly = async (preview: boolean) => (await ask(lead, 'POST', `${T}/weekly`, { locationId: 'goninjaW', weekday: new Date(day + 'T12:00:00Z').getUTCDay(), time: '13:00', from: day, to: day, preview })).body;
  assert.deepEqual(await weekly(true), { added: 0, nextToClosed: [], skipped: [{ date: day, why: 'overlaps' }] }, 'GymDesk may have something there');
  assert.equal((await ask(lead, 'POST', `${T}/${odd}/close`, {})).status, 200);
  assert.deepEqual([(await weekly(true)), (await weekly(false)).added], [{ added: 1, nextToClosed: [day], skipped: [] }, 1]);
  assert.deepEqual(code(await ask(lead, 'POST', `${T}/${odd}/open`, {})), [409, 'overlaps'], 'and never two times that cross');
});

test('closing a time and paying for it at once: one of the two', async () => {
  for (let round = 0; round < 5; round += 1) {
    const slotId = await addSlot(20 + round);
    const [paid, closed] = await Promise.all([pay(slotId, { host: { name: 'Jordan Sample', email: `r${round}@example.test`, phone: '608-555-0123' } }), ask(lead, 'POST', `${T}/${slotId}/close`, {})]);
    assert.equal([paid, closed].filter(row => row.status === 200).length, 1, JSON.stringify([paid.body, closed.body]));
    assert.equal((await slotRow(slotId)).reason, paid.status === 200 ? 'booked' : 'staff');
  }
});

test('no party code marks a time as held any more', () => {
  const dir = new URL('../src/', import.meta.url);
  for (const name of readdirSync(dir).filter(file => /^party-(times|orders|book|guests|staff|words)\.ts$/.test(file))) {
    assert.doesNotMatch(readFileSync(new URL(name, dir), 'utf8').replace(/^ \*.*$/gm, ''), /'held'/, name);
  }
});
