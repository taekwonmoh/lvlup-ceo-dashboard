/**
 * schedule-builder: the write side of class scheduling.
 *
 * A class is defined once as a recurring `class_templates` row; PUBLISHING it
 * materializes concrete dated `class_sessions` — exactly the rows the live booking
 * (booking-capacity.ts) and check-in (door-checkin.ts) paths already read. So the
 * schedule you build is the one people book into and get checked in against.
 *
 * DB-free and network-free: the recurrence and validation are pure functions, and the
 * gate/scope properties run through a query-recording pool mock so no real database or
 * network is touched. Safety properties under test:
 *   * Recurrence matches the builder engine's weekday convention (JS getUTCDay,
 *     0=Sun..6=Sat), honors week-of-month and the starts/ends window, and is bounded.
 *   * Flag off (SCHEDULE_BUILDER_ENABLED != '1') is inert: create issues NO query and
 *     publish issues NO write (it may read to preview dates). Nothing ever charges or sends.
 *   * School scope is enforced: a template outside the actor's schools is refused.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import {
  occurrenceDates,
  cleanTemplate,
  scheduleBuilderEnabled,
  createTemplate,
  publishTemplate,
  listTemplates,
} from '../src/class-schedule.ts';

const admin: Actor = { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], canFinance: true } as unknown as Actor;
const staffWaunakee: Actor = { role: 'staff', email: 'bryan@lvlupma.com', locationIds: ['waunakee'], canFinance: false } as unknown as Actor;

/** A query-recording pool. `rows` is what every query returns; `calls` captures SQL text. */
function mockPool(rows: unknown[] = []): SqlPool & { calls: string[] } {
  const calls: string[] = [];
  const sql = async (text: string) => { calls.push(text); return { rows, rowCount: rows.length }; };
  const pool = {
    calls,
    query: (text: string) => sql(text),
    connect: async () => ({ query: (text: string) => sql(text), release() {} } as unknown as Sql),
  };
  return pool as unknown as SqlPool & { calls: string[] };
}

function validBody(over: Record<string, unknown> = {}) {
  return { locationId: 'waunakee', program: 'taekwondo', title: 'Little Tigers', weekdays: [1, 3, 5], startLocal: '16:30', durationMin: 45, capacity: 20, ...over };
}

// ---- occurrenceDates (pure recurrence) ----

test('occurrenceDates picks only the template weekdays, JS convention 0=Sun..6=Sat', () => {
  // 2026-12-07 is a Monday. Ask for Mon(1), Wed(3), Fri(5) across one week.
  const dates = occurrenceDates({ weekdays: [1, 3, 5] }, '2026-12-07', '2026-12-13');
  assert.deepEqual(dates, ['2026-12-07', '2026-12-09', '2026-12-11']);
});

test('occurrenceDates handles Sunday as 0 and Saturday as 6', () => {
  const sun = occurrenceDates({ weekdays: [0] }, '2026-12-07', '2026-12-13');
  assert.deepEqual(sun, ['2026-12-13']); // the Sunday in that week
  const sat = occurrenceDates({ weekdays: [6] }, '2026-12-07', '2026-12-13');
  assert.deepEqual(sat, ['2026-12-12']);
});

test('occurrenceDates honors week-of-month (2nd Saturday only)', () => {
  // December 2026 Saturdays: 5(1st), 12(2nd), 19(3rd), 26(4th).
  const dates = occurrenceDates({ weekdays: [6], weekOfMonth: 2 }, '2026-12-01', '2026-12-31');
  assert.deepEqual(dates, ['2026-12-12']);
});

test('occurrenceDates clamps to startsOn/endsOn', () => {
  const dates = occurrenceDates({ weekdays: [1, 2, 3, 4, 5], startsOn: '2026-12-09', endsOn: '2026-12-10' }, '2026-12-01', '2026-12-31');
  assert.deepEqual(dates, ['2026-12-09', '2026-12-10']);
});

test('occurrenceDates returns nothing for an inverted or invalid range', () => {
  assert.deepEqual(occurrenceDates({ weekdays: [1] }, '2026-12-31', '2026-12-01'), []);
  assert.deepEqual(occurrenceDates({ weekdays: [1] }, 'not-a-date', '2026-12-01'), []);
});

test('occurrenceDates is bounded (never runs away)', () => {
  const dates = occurrenceDates({ weekdays: [0, 1, 2, 3, 4, 5, 6] }, '2000-01-01', '2100-01-01');
  assert.ok(dates.length <= 5001);
});

// ---- cleanTemplate (validation) ----

test('cleanTemplate normalizes a valid body and applies defaults', () => {
  const t = cleanTemplate(validBody());
  assert.equal(t.locationId, 'waunakee');
  assert.equal(t.program, 'taekwondo');
  assert.equal(t.startLocal, '16:30');
  assert.deepEqual(t.weekdays, [1, 3, 5]);
  assert.equal(t.creditWeight, 1); // default
  assert.equal(t.feeMode, 'free'); // default (matches the schema CHECK + default)
  assert.equal(t.sessionKind, 'class'); // default
  assert.equal(t.priceCents, 0); // NOT NULL column defaulted
  assert.equal(t.active, true);
});

test('cleanTemplate rejects a bad program, empty weekdays, and bad time', () => {
  assert.throws(() => cleanTemplate(validBody({ program: 'karate' })), /program/);
  assert.throws(() => cleanTemplate(validBody({ weekdays: [] })), /day of the week/);
  assert.throws(() => cleanTemplate(validBody({ startLocal: '25:00' })), /HH:MM/);
});

test('cleanTemplate rejects a bad school and an inverted age range', () => {
  assert.throws(() => cleanTemplate(validBody({ locationId: 'eastmadison' })), /school/); // canonical id is eastmad
  assert.throws(() => cleanTemplate(validBody({ ageMin: 10, ageMax: 5 })), /age/);
});

test('cleanTemplate zero-pads a single-digit hour', () => {
  assert.equal(cleanTemplate(validBody({ startLocal: '9:05' })).startLocal, '09:05');
});

// ---- gate: flag off is inert ----

test('scheduleBuilderEnabled is true only for the exact string "1"', () => {
  assert.equal(scheduleBuilderEnabled({ SCHEDULE_BUILDER_ENABLED: '1' }), true);
  assert.equal(scheduleBuilderEnabled({ SCHEDULE_BUILDER_ENABLED: 'true' }), false);
  assert.equal(scheduleBuilderEnabled({ SCHEDULE_BUILDER_ENABLED: '0' }), false);
  assert.equal(scheduleBuilderEnabled({}), false);
  assert.equal(scheduleBuilderEnabled(undefined), false);
});

test('createTemplate with the flag OFF previews and issues NO query', async () => {
  const pool = mockPool();
  const res = await createTemplate({ SCHEDULE_BUILDER_ENABLED: '0' }, pool, admin, validBody());
  assert.equal(res.status, 200);
  assert.equal((res.body as { persisted: boolean }).persisted, false);
  assert.equal((res.body as { enabled: boolean }).enabled, false);
  assert.equal(pool.calls.length, 0); // nothing written, nothing even read
});

test('publishTemplate with the flag OFF reads to preview dates but writes NOTHING', async () => {
  // Pool returns one template row for the initial SELECT.
  const pool = mockPool([{ id: 't1', location_id: 'waunakee', weekdays: [1, 3, 5], weekday: 1, week_of_month: null, starts_on: null, ends_on: null }]);
  const res = await publishTemplate({ SCHEDULE_BUILDER_ENABLED: '0' }, pool, admin, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { from: '2026-12-07', through: '2026-12-13' });
  assert.equal(res.status, 200);
  assert.equal((res.body as { persisted: boolean }).persisted, false);
  assert.equal((res.body as { wouldCreate: number }).wouldCreate, 3);
  // A read of class_templates is allowed; an INSERT into class_sessions is not.
  assert.ok(!pool.calls.some(c => /insert\s+into\s+class_sessions/i.test(c)));
});

// ---- scope ----

test('listTemplates and createTemplate refuse a school outside the actor scope', async () => {
  const pool = mockPool();
  await assert.rejects(
    () => createTemplate({ SCHEDULE_BUILDER_ENABLED: '1' }, pool, staffWaunakee, validBody({ locationId: 'verona' })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.equal(pool.calls.length, 0); // refused before any write
});

test('a non-staff actor is refused', async () => {
  const pool = mockPool();
  const guest = { role: 'member', email: 'parent@example.com', locationIds: [] } as unknown as Actor;
  await assert.rejects(
    () => listTemplates(pool, guest),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});
