/**
 * A day the school is closed, and the free first classes of that day. The booking is kept: it leaves
 * "First classes today" and the desk is asked to call the family. Against a blank database, invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit; let desk: string; let owner: string;
before(async () => { kit = await firstClassKit('crm_today_closed_day'); desk = kit.login('front_desk'); owner = kit.login('owner'); });
beforeEach(async () => { await kit.wipe(); await kit.pool.query(`delete from class_closures`); });
after(() => kit.pool.end());
const list = async () => (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, desk)).json;

/** A first class later today, booked by a family online. */
async function bookedToday() {
  const classId = await kit.klass();
  const got = await kit.book([{ last: 'Example', classId }]);
  assert.equal(got.status, 200, got.text);
  await kit.pool.query(`update class_sessions set starts_at = now() + interval '2 minutes', ends_at = now() + interval '47 minutes', occurrence_on = ((now() + interval '2 minutes') at time zone 'America/Chicago')::date where id = $1`, [classId]);
  const day = String((await kit.one(`select (starts_at at time zone 'America/Chicago')::date::text as d from class_sessions where id = $1`, [classId])).d);
  return { classId, day };
}

test('closing the day takes the first class off the list of today, keeps the booking, and asks for a call', async () => {
  const { classId, day } = await bookedToday();
  assert.equal((await list()).today.length, 1);

  const closed = await kit.api('POST', '/v1/schedule/close-day', { locationId: 'verona', on: day, reason: 'Snow' }, owner);
  assert.equal(closed.status, 200, closed.text);
  const now = await list();
  assert.deepEqual(now.today, [], 'not on First classes today');
  assert.deepEqual(now.tasks.map((row: any) => row.kind), ['school_canceled'], 'the desk calls the family');
  const kept = await kit.one(`select status, cancelled_with_class from bookings where session_id = $1`, [classId]);
  assert.deepEqual([kept.status, kept.cancelled_with_class], ['cancelled', 'booked'], 'the booking is kept, so opening the day brings it back');

  // The class list says the class went with its day, so Today can say "Closed today" once.
  const classes = (await kit.api('GET', `/v1/schedule/sessions?locationId=verona&from=${day}&through=${day}`, undefined, desk)).json.sessions;
  assert.deepEqual(classes.map((row: any) => [row.status, row.closedDay, row.cancelReason]), [['cancelled', true, 'Snow']]);
});

test('a class canceled by itself is not a closed day', async () => {
  const { classId, day } = await bookedToday();
  const off = await kit.api('POST', `/v1/schedule/sessions/${classId}/cancel`, { reason: 'Coach is out' }, owner);
  assert.equal(off.status, 200, off.text);
  const classes = (await kit.api('GET', `/v1/schedule/sessions?locationId=verona&from=${day}&through=${day}`, undefined, desk)).json.sessions;
  assert.deepEqual(classes.map((row: any) => [row.status, row.closedDay]), [['cancelled', undefined]]);
});

test('a class that is put back on a closed day is a class that runs, so its first class is listed', async () => {
  const { classId, day } = await bookedToday();
  await kit.api('POST', '/v1/schedule/close-day', { locationId: 'verona', on: day, reason: 'Snow' }, owner);
  const back = await kit.api('POST', `/v1/schedule/sessions/${classId}/restore`, {}, owner);
  assert.equal(back.status, 200, back.text);
  const now = await list();
  assert.equal(now.today.length, 1);
  assert.equal((await kit.one(`select count(*)::int as n from class_closures`)).n, 1, 'the day itself still says closed');
});
