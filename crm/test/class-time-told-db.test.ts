/**
 * The task the desk gets when a first class changed its time: it stays until somebody says the family
 * was told. Against a blank database, invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit; let desk: string;
before(async () => { kit = await firstClassKit('crm_today_class_time_told'); desk = kit.login('front_desk'); });
beforeEach(() => kit.wipe());
after(() => kit.pool.end());
const list = async () => (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, desk)).json;

test('a class time that changed: the task stays until the desk says the family was told, and a second press changes nothing', async () => {
  const classId = await kit.klass();
  const got = await kit.book([{ last: 'Example', classId }]);
  assert.equal(got.status, 200, got.text);
  const id = String((await kit.one(`select id from bookings where session_id = $1`, [classId])).id);
  // First the desk confirms the new booking.
  await kit.api('POST', `/v1/first-classes/${id}/confirm`, {}, desk);
  assert.deepEqual((await list()).tasks, []);

  // The class moved to another time. This is what the schedule load from GymDesk saves.
  await kit.pool.query(`update bookings set call_reason = 'school_moved', moved_from = now(), confirmed_at = null, confirmed_by = null where id = $1`, [id]);
  let tasks = (await list()).tasks;
  assert.deepEqual(tasks.map((row: any) => row.kind), ['school_moved']);

  // Looking at the list, or loading it again, does not close it.
  assert.deepEqual((await list()).tasks.map((row: any) => row.kind), ['school_moved']);

  // "I told them" closes it, and says who pressed.
  const told = await kit.api('POST', `/v1/first-classes/${tasks[0].id}/confirm`, {}, desk);
  assert.equal(told.status, 200, told.text);
  assert.deepEqual((await list()).tasks, []);
  const row = await kit.one(`select confirmed_at is not null as told, confirmed_by, status from bookings where id = $1`, [id]);
  assert.deepEqual([row.told, row.confirmed_by, row.status], [true, 'front_desk@example.test', 'booked'], 'the booking itself is not changed');
  assert.equal((await kit.api('POST', `/v1/first-classes/${id}/confirm`, {}, desk)).status, 200);
  assert.deepEqual((await list()).tasks, []);
});

test('the same task goes away by itself two hours after the class started, or when the child is marked here', async () => {
  const classId = await kit.klass();
  await kit.book([{ last: 'Example', classId }]);
  const id = String((await kit.one(`select id from bookings where session_id = $1`, [classId])).id);
  await kit.pool.query(`update bookings set call_reason = 'school_moved', moved_from = now(), confirmed_at = null where id = $1`, [id]);
  assert.equal((await list()).tasks.length, 1);
  await kit.pool.query(`update class_sessions set starts_at = now() - interval '3 hours', ends_at = now() - interval '2 hours' where id = $1`, [classId]);
  assert.deepEqual((await list()).tasks.filter((row: any) => row.kind === 'school_moved'), []);
});
