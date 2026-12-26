/**
 * The $100 same-day intro credit reads what this feature writes. Each test books or marks a free
 * class through the real routes, then asks introCredit() the way the enroll form does.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { introCredit } from '../src/intro-credit.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit, desk: string;
before(async () => {
  kit = await firstClassKit('crm_fc_credit');
  desk = kit.login('front_desk');
  await kit.pool.query(`update intro_credit_settings set is_on = true, amount_cents = 10000 where location_id = 'verona'`);
});
after(() => kit.pool.end());
beforeEach(() => kit.wipe());

const HOUR = 3_600_000;
/** Noon in Chicago, some days ago, so no test sits on midnight. */
const noon = (daysAgo: number) => { const at = new Date(Date.now() - daysAgo * 24 * HOUR); at.setUTCHours(18, 0, 0, 0); return at; };
const api = async (path: string, body: unknown = {}) => {
  const got = await kit.api('POST', `/v1/first-classes/${path}`, body, desk);
  assert.equal(got.status, 200, got.text);
  return got.json;
};
/** Books online for a coming class, then lets that class be `daysAgo`. */
async function tookPlace(daysAgo: number) {
  const classId = await kit.klass();
  const got = await kit.book([{ classId }]);
  assert.equal(got.status, 200, got.text);
  await kit.pool.query(`update class_sessions set starts_at = $2::timestamptz, ends_at = $2::timestamptz + interval '45 minutes', occurrence_on = ($2::timestamptz at time zone 'America/Chicago')::date where id = $1`, [classId, noon(daysAgo).toISOString()]);
  return String((await kit.one(`select id from bookings where session_id = $1`, [classId])).id);
}
const lead = async () => String((await kit.one(`select id from leads`)).id);
async function credit(daysAgo: number, answer: string | null = null, email = 'dana@example.test') {
  const got = await introCredit(kit.pool as never, {
    locationId: 'verona', planName: 'Taekwondo', program: 'taekwondo', amountCents: 19900, memberId: null, familyId: null, guardianEmail: email, child: { first: 'Ava', last: 'Example', birthDate: null },
    leadId: await lead(), requestId: null, answer, who: 'staff', now: new Date(noon(daysAgo).getTime() + HOUR),
  });
  return [got.code, got.creditCents, got.knownFrom];
}

test('Here gives the credit on the class day only, whichever day it was marked', async () => {
  const id = await tookPlace(2);
  await api(`${id}/here`);
  assert.equal((await credit(2))[0], 'given');
  assert.equal((await credit(2))[1], 10000);
  assert.equal((await credit(1))[0], 'other_day');
  // Taken back by mistake and marked again: the same answer.
  await api(`${id}/undo`);
  await api(`${id}/here`);
  assert.equal((await credit(2))[0], 'given');
});

test('a class from three weeks ago marked late is still the first class: no credit for today', async () => {
  const old = await tookPlace(20);
  const today = await kit.klass({ hours: 1.5 });
  const asked = await kit.api('POST', '/v1/first-classes/book', { leadId: await lead(), classId: today }, desk);
  assert.equal(asked.json.error.code, 'mark_first', asked.text);
  assert.equal(asked.json.mark.bookingId, old);
  await api(`${old}/here`, { startsAt: asked.json.mark.startsAt });
  const next = (await api('book', { leadId: await lead(), classId: today })).bookingId;
  await kit.pool.query(`update class_sessions set starts_at = $2::timestamptz, ends_at = $2::timestamptz + interval '45 minutes' where id = $1`, [today, noon(1).toISOString()]);
  await api(`${next}/here`);
  const got = await credit(1);
  assert.deepEqual([got[0], got[1]], ['other_day', 0]);
});

test('a missed class is no class: they get the credit on the day they do come', async () => {
  const missed = await tookPlace(9);
  await api(`${missed}/absent`);
  assert.deepEqual(await credit(2), ['ask', 0, null], 'nothing on file, so staff are asked');
  const next = (await api('book', { leadId: await lead(), classId: await kit.klass() })).bookingId;
  await kit.pool.query(`update class_sessions s set starts_at = $2::timestamptz, ends_at = $2::timestamptz + interval '45 minutes' from bookings b where b.id = $1 and s.id = b.session_id`, [next, noon(2).toISOString()]);
  await api(`${next}/here`);
  assert.equal((await credit(2))[0], 'given');
});

test('a canceled class leaves nothing behind, and a second free class does not renew the offer', async () => {
  const id = await tookPlace(9);
  await api(`${id}/here`);
  const again = (await api('book', { leadId: await lead(), classId: await kit.klass() })).bookingId;
  await api(`${again}/cancel`);
  assert.equal((await kit.one(`select pipeline_status from leads`)).pipeline_status, 'trial_attended');
  assert.equal((await credit(2))[0], 'other_day');

  await kit.wipe();
  const classId = await kit.klass();
  const booking = await kit.book([{ classId }]);
  assert.equal(booking.status, 200);
  await api(`${(await kit.one(`select id from bookings`)).id}/cancel`);
  assert.deepEqual(await credit(0), ['ask', 0, null]);
});
