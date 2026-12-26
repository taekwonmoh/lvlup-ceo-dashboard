/**
 * HQ Home owner KPI summary (hq-kpis). DB-free and network-free.
 *
 * An injected in-memory pg mock answers the three SELECTs (revenue, today's
 * classes, upcoming events) from seeded rows, so the aggregation is real:
 *   - revenue is bucketed per brand and labeled with the owner's categories;
 *     a membership line lands on tuition (LVLUP) / mvmt_academy (Go Ninja), a
 *     retail line on merchandise / merch, a party line on events / birthday_parties,
 *     a refund_credit nets the brand catch-all, and the no-source buckets
 *     (private_lessons, afterschool, summer_camp) stay null;
 *   - a null-capacity event yields a null fill; a bounded one yields registered/capacity;
 *   - today's slate and events are scoped to the actor's locations;
 *   - a non-admin naming a school outside its scope is refused (404);
 *   - a guardian is 403 and an anonymous caller is 401;
 *   - NOTHING is written — no insert/update/delete/charge/gateway SQL is ever issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hqSummary,
  handleHqSummary,
  isHqSummaryPath,
  birthdaysInClass,
  LVLUP_BUCKETS,
  GONINJA_BUCKETS,
} from '../src/hq-kpis.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

type Row = Record<string, any>;
const ASOF = '2026-11-24';

/** Any marker that would mean a write, a charge, a gateway call, or a billing side effect. */
function writeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /\binsert\b|\bupdate\b|\bdelete\b|\bupsert\b|authorize|gateway(?!_t)|\bcharge\b|begin;?$|commit;?$/i.test(s));
}

function inScope(locationId: string | null, scope: string[] | null): boolean {
  return scope == null || (locationId != null && scope.includes(locationId));
}

function makeMock(seed: { lines?: Row[]; sessions?: Row[]; events?: Row[]; members?: Row[]; templates?: Row[]; attending?: Row[] } = {}) {
  const lines: Row[] = (seed.lines ?? []).map(r => ({ ...r }));
  const sessions: Row[] = (seed.sessions ?? []).map(r => ({ ...r }));
  const events: Row[] = (seed.events ?? []).map(r => ({ ...r }));
  const members: Row[] = (seed.members ?? []).map(r => ({ ...r }));
  const templates: Row[] = (seed.templates ?? []).map(r => ({ ...r }));
  const seenSql: string[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();

    // --- revenue: invoice_lines join invoices, grouped by location + kind ---
    if (q.includes('from invoice_lines il') && q.includes('join invoices i')) {
      const [scope, start, nextStart] = params as [string[] | null, string, string];
      const kept = lines.filter(l =>
        l.shadow === false &&
        ['open', 'paid'].includes(l.status) &&
        inScope(l.location_id, scope) &&
        l.created_on >= start && l.created_on < nextStart);
      const grouped = new Map<string, Row>();
      for (const l of kept) {
        const key = l.location_id + '|' + l.kind;
        const cur = grouped.get(key) || { location_id: l.location_id, kind: l.kind, cents: 0 };
        cur.cents += l.amount_cents;
        grouped.set(key, cur);
      }
      return { rows: [...grouped.values()], rowCount: grouped.size };
    }

    // --- payments collected: covered on real Postgres in payments-ledger.test.ts ---
    if (q.includes('from imported_payments ip')) return { rows: [], rowCount: 0 };

    // --- today's classes ---
    if (q.includes('from class_sessions cs')) {
      const [scope, asOf] = params as [string[] | null, string];
      const rows = sessions.filter(s =>
        s.status === 'scheduled' && inScope(s.location_id, scope) && s.on === asOf);
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }

    // --- upcoming events ---
    if (q.includes('from events')) {
      const [scope, asOf, through] = params as [string[] | null, string, string];
      const rows = events.filter(e =>
        e.starts_on != null && e.starts_on >= asOf && e.starts_on <= through && inScope(e.location_id, scope));
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }

    // --- birthdays-in-class: active members + their programs ---
    if (q.includes('from members m') && q.includes('join membership_members mm')) {
      const [scope] = params as [string[] | null];
      const rows = members.filter(m =>
        (m.status ?? 'active') === 'active' &&
        (m.ms_status ?? 'active') === 'active' &&
        m.birth_date != null &&
        inScope(m.location_id, scope));
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }

    // --- birthdays-in-class: active class templates ---
    if (q.includes('from class_templates')) {
      const [scope] = params as [string[] | null];
      const rows = templates.filter(t =>
        (t.active ?? true) === true && inScope(t.location_id, scope));
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }

    // --- birthdays-in-class: who is booked or checked in (real Postgres: birthday-badge-db.test.ts) ---
    if (q.includes('from bookings b join class_sessions cs')) {
      const [ids, from, through] = params as [string[], string, string];
      const rows = (seed.attending ?? []).filter(a => ids.includes(a.member_id) && a.day >= from && a.day <= through);
      return { rows, rowCount: rows.length };
    }

    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, seenSql };
}

function admin(locs = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['f1'], memberId: null, canFinance: false, exp: 9999999999 };
}

/** A line as the invoice_lines⋈invoices join would present it, denormalized for the mock. */
function line(location_id: string, kind: string, amount_cents: number, extra: Partial<Row> = {}): Row {
  return { location_id, kind, amount_cents, status: 'paid', shadow: false, created_on: '2026-11-10', ...extra };
}

function fullSeed() {
  return {
    lines: [
      // LVLUP Waunakee: tuition family + a retail sale + a party (→ events) + a refund credit (→ events catch-all)
      line('waunakee', 'tuition', 22400),
      line('waunakee', 'proration', 1600),
      line('waunakee', 'upgrade', 7500),
      line('waunakee', 'retail', 4500),
      line('waunakee', 'party', 25000),
      line('waunakee', 'refund_credit', -2000),
      // Go Ninja Waunakee: Movement Academy tuition (→ mvmt_academy), merch, a birthday party
      line('goninjaW', 'tuition', 8900),
      line('goninjaW', 'retail', 1500),
      line('goninjaW', 'party', 30000),
      // Excluded: shadow invoice, void status, and an out-of-month line — none should count.
      line('waunakee', 'tuition', 99999, { shadow: true }),
      line('waunakee', 'tuition', 88888, { status: 'void' }),
      line('waunakee', 'tuition', 77777, { created_on: '2026-10-31' }),
    ],
    sessions: [
      { id: 's1', location_id: 'waunakee', template_id: 't1', title: 'Tiger TKD', starts_at: '2026-11-24T20:00:00Z', ends_at: '2026-11-24T21:00:00Z', capacity: 20, status: 'scheduled', instructor: 'Bryan Goad', on: ASOF },
      { id: 's2', location_id: 'verona', template_id: 't2', title: 'Sparring', starts_at: '2026-11-24T20:30:00Z', ends_at: '2026-11-24T21:30:00Z', capacity: 16, status: 'scheduled', instructor: 'Joey Zaworski', on: ASOF },
      { id: 's3', location_id: 'goninjaW', template_id: null, title: 'Ninja Movement', starts_at: '2026-11-24T22:00:00Z', ends_at: '2026-11-24T23:00:00Z', capacity: 12, status: 'scheduled', instructor: '', on: ASOF },
      // A different day — must not appear in today's slate.
      { id: 's4', location_id: 'waunakee', template_id: 't1', title: 'Yesterday', starts_at: '2026-11-23T20:00:00Z', ends_at: '2026-11-23T21:00:00Z', capacity: 20, status: 'scheduled', instructor: 'Bryan Goad', on: '2026-11-23' },
    ],
    events: [
      { id: 'e1', location_id: 'verona', name: 'Fall Tournament', event_type: 'tournament', starts_on: '2026-12-06', ends_on: '2026-12-06', capacity: 40, registered: 30 },
      { id: 'e2', location_id: 'goninjaW', name: 'Open Gym', event_type: 'other', starts_on: '2026-12-01', ends_on: null, capacity: null, registered: 5 },
      { id: 'e3', location_id: 'waunakee', name: 'Belt Test', event_type: 'belt_test', starts_on: '2026-11-30', ends_on: '2026-11-30', capacity: 0, registered: 0 },
    ],
  };
}

// ===========================================================================
// isHqSummaryPath
// ===========================================================================

test('isHqSummaryPath matches only GET /v1/hq/summary', () => {
  assert.equal(isHqSummaryPath('GET', ['v1', 'hq', 'summary']), true);
  assert.equal(isHqSummaryPath('POST', ['v1', 'hq', 'summary']), false);
  assert.equal(isHqSummaryPath('GET', ['v1', 'hq']), false);
  assert.equal(isHqSummaryPath('GET', ['v1', 'hq', 'summary', 'x']), false);
  assert.equal(isHqSummaryPath('GET', ['v1', 'home', 'summary']), false);
});

// ===========================================================================
// Revenue buckets per brand
// ===========================================================================

test('revenue is bucketed per brand with the owner categories; no-source buckets are null', async () => {
  const mock = makeMock(fullSeed());
  const res = await hqSummary(mock.pool, { actor: admin(), asOf: ASOF });

  assert.deepEqual(res.brands, ['lvlup', 'goninja']);
  assert.equal(res.readOnly, true);
  assert.equal(res.live, false);
  assert.deepEqual(res.revenueMonth, { from: '2026-11-01', through: '2026-11-30' });

  // LVLUP buckets are exactly the owner's four.
  const lvlup = res.revenue.lvlup.byCategory;
  assert.deepEqual(Object.keys(lvlup).sort(), [...LVLUP_BUCKETS].sort());
  // tuition = tuition + proration + upgrade
  assert.equal(lvlup.tuition, 22400 + 1600 + 7500);
  assert.equal(lvlup.merchandise, 4500);
  // events = party + refund_credit (catch-all), nets down
  assert.equal(lvlup.events, 25000 - 2000);
  assert.equal(lvlup.private_lessons, null); // no source → null, not 0
  assert.equal(res.revenue.lvlup.totalCents, (22400 + 1600 + 7500) + 4500 + (25000 - 2000));

  // Go Ninja buckets are exactly the owner's six.
  const gn = res.revenue.goninja.byCategory;
  assert.deepEqual(Object.keys(gn).sort(), [...GONINJA_BUCKETS].sort());
  assert.equal(gn.mvmt_academy, 8900); // membership tuition → Movement Academy
  assert.equal(gn.merch, 1500);
  assert.equal(gn.birthday_parties, 30000);
  assert.equal(gn.afterschool, null); // no source
  assert.equal(gn.summer_camp, null); // camp regs are preview/no-charge → null
  assert.equal(gn.misc_events, 0); // catch-all has a source but no rows this month
  assert.equal(res.revenue.goninja.totalCents, 8900 + 1500 + 30000);

  // Shadow / void / out-of-month lines were excluded.
  assert.ok(!Object.values(lvlup).includes(99999));
  assert.equal(writeMarkers(mock.seenSql), false);
});

test('a brand with no in-scope schools is omitted from the revenue object', async () => {
  const mock = makeMock(fullSeed());
  const res = await hqSummary(mock.pool, { actor: staff(['waunakee']), asOf: ASOF });
  assert.deepEqual(res.brands, ['lvlup']);
  assert.ok(res.revenue.lvlup);
  assert.equal(res.revenue.goninja, undefined);
});

// ===========================================================================
// Events fill %
// ===========================================================================

test('event fill = registered ÷ capacity; a null or zero capacity yields null fill', async () => {
  const mock = makeMock(fullSeed());
  const res = await hqSummary(mock.pool, { actor: admin(), asOf: ASOF });
  const byId = Object.fromEntries(res.upcomingEvents.map(e => [e.id, e]));

  assert.equal(byId.e1.fill, 0.75); // 30/40
  assert.equal(byId.e1.brand, 'lvlup');
  assert.equal(byId.e2.fill, null); // null capacity ⇒ null fill
  assert.equal(byId.e2.brand, 'goninja');
  assert.equal(byId.e3.fill, null); // zero capacity ⇒ null fill (unbounded, no divide-by-zero)
});

test('upcoming events honor the ~30-day window and location scope', async () => {
  const mock = makeMock(fullSeed());
  // A verona-only staff sees only the verona event, and only within the window.
  const res = await hqSummary(mock.pool, { actor: staff(['verona']), asOf: ASOF });
  assert.deepEqual(res.upcomingEvents.map(e => e.id), ['e1']);
});

// ===========================================================================
// Today's class slate + scope
// ===========================================================================

test("today's slate carries who's teaching where, scoped to the actor's locations", async () => {
  const mock = makeMock(fullSeed());
  const res = await hqSummary(mock.pool, { actor: staff(['waunakee']), asOf: ASOF });
  // Only the waunakee session today — not verona (out of scope), not goninja, not yesterday.
  assert.equal(res.classesToday.length, 1);
  const slot = res.classesToday[0];
  assert.equal(slot.id, 's1');
  assert.equal(slot.locationId, 'waunakee');
  assert.equal(slot.brand, 'lvlup');
  assert.equal(slot.instructor, 'Bryan Goad');
});

test('an admin sees every school in the slate; a blank instructor becomes null', async () => {
  const mock = makeMock(fullSeed());
  const res = await hqSummary(mock.pool, { actor: admin(), asOf: ASOF });
  const ids = res.classesToday.map(s => s.id).sort();
  assert.deepEqual(ids, ['s1', 's2', 's3']); // today's three, not yesterday's s4
  const ninja = res.classesToday.find(s => s.id === 's3')!;
  assert.equal(ninja.instructor, null);
});

// ===========================================================================
// Scope + auth refusals
// ===========================================================================

test('a non-admin cannot name a school outside its scope (404)', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => hqSummary(mock.pool, { actor: staff(['waunakee']), asOf: ASOF, locationScope: 'verona' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('an unknown school id is refused (400)', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => hqSummary(mock.pool, { actor: admin(), asOf: ASOF, locationScope: 'eastmadison' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

test('a location switch narrows an admin to the named school', async () => {
  const mock = makeMock(fullSeed());
  const res = await hqSummary(mock.pool, { actor: admin(), asOf: ASOF, locationScope: 'goninjaW' });
  assert.deepEqual(res.scope, ['goninjaW']);
  assert.deepEqual(res.brands, ['goninja']);
  assert.equal(res.classesToday.length, 1);
  assert.equal(res.classesToday[0].id, 's3');
});

test('a guardian is refused (403) and an anonymous caller is refused (401)', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => hqSummary(mock.pool, { actor: guardian(), asOf: ASOF }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => hqSummary(mock.pool, { actor: null, asOf: ASOF }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

// ===========================================================================
// Read-only guarantee + route dispatch
// ===========================================================================

test('the summary issues only reads — no write/charge SQL at all', async () => {
  const mock = makeMock(fullSeed());
  await hqSummary(mock.pool, { actor: admin(), asOf: ASOF });
  assert.equal(writeMarkers(mock.seenSql), false);
  // Every statement is a SELECT.
  for (const sql of mock.seenSql) {
    assert.match(sql.trim().toLowerCase(), /^select/);
  }
});

// ===========================================================================
// Birthdays in class — the celebrate-in-class heads-up (birthday ∩ class-day)
// ===========================================================================

function dowOf(iso: string): number {
  return new Date(iso + 'T12:00:00Z').getUTCDay();
}

/** A member as the active-members⋈programs query presents it (for the pure matcher). */
function bdayMember(over: Partial<Record<string, any>> = {}) {
  return {
    id: 'm1',
    firstName: 'Avery',
    lastName: 'Chen',
    preferredName: null,
    locationId: 'waunakee',
    birthDate: '2017-11-26', // month-day 11-26, within the 11-24 window
    programs: ['tigers'],
    ...over,
  };
}

function tmpl(over: Partial<Record<string, any>> = {}) {
  return {
    locationId: 'waunakee',
    program: 'tigers',
    weekday: dowOf('2026-11-26'),
    title: 'Tigers',
    startLocal: '16:00',
    ...over,
  };
}

test('a birthday on a class day appears, with the age turned and the matching class', () => {
  const rows = birthdaysInClass([bdayMember()], [tmpl()], ASOF, 7);
  assert.equal(rows.length, 1);
  const b = rows[0];
  assert.equal(b.memberId, 'm1');
  assert.equal(b.name, 'Avery Chen');
  assert.equal(b.locationId, 'waunakee');
  assert.equal(b.brand, 'lvlup');
  assert.equal(b.date, '2026-11-26');
  assert.equal(b.weekday, dowOf('2026-11-26'));
  assert.equal(b.turnsAge, 2026 - 2017);
  assert.deepEqual(b.classes, [{ title: 'Tigers', program: 'tigers', startLocal: '16:00' }]);
});

test('preferred name substitutes the first name in the display name', () => {
  const rows = birthdaysInClass([bdayMember({ preferredName: 'AJ' })], [tmpl()], ASOF, 7);
  assert.equal(rows[0].name, 'AJ Chen');
});

test('a birthday on a NON-class day does not appear (wrong weekday, program, or school)', () => {
  // Template meets on a different weekday than the birthday.
  assert.equal(birthdaysInClass([bdayMember()], [tmpl({ weekday: (dowOf('2026-11-26') + 1) % 7 })], ASOF, 7).length, 0);
  // Template is a program the member is not enrolled in.
  assert.equal(birthdaysInClass([bdayMember()], [tmpl({ program: 'goninja' })], ASOF, 7).length, 0);
  // Template is at a different school.
  assert.equal(birthdaysInClass([bdayMember()], [tmpl({ locationId: 'verona' })], ASOF, 7).length, 0);
  // No class templates at all.
  assert.equal(birthdaysInClass([bdayMember()], [], ASOF, 7).length, 0);
});

test('a class day that is not the member birthday does not appear — only the birthday date does', () => {
  // The member has class on both their birthday (11-28) and another day in the
  // window (11-24); they must surface ONCE, on their birthday, not for the
  // non-birthday class day.
  const member = bdayMember({ birthDate: '2016-11-28' });
  const templates = [
    tmpl({ weekday: dowOf('2026-11-28'), title: 'Sat Tigers' }),
    tmpl({ weekday: dowOf('2026-11-24'), title: 'Tue Tigers' }),
  ];
  const rows = birthdaysInClass([member], templates, ASOF, 7);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, '2026-11-28');
  assert.deepEqual(rows[0].classes.map(c => c.title), ['Sat Tigers']);
});

test('an empty window (no members / no templates) returns nothing', () => {
  assert.deepEqual(birthdaysInClass([], [tmpl()], ASOF, 7), []);
  assert.deepEqual(birthdaysInClass([bdayMember()], [], ASOF, 7), []);
});

test('the look-ahead window is honored and clamped (1..31)', () => {
  // Birthday 11-30 is inside a 7-day window from 11-24 but outside a 1-day window.
  const member = bdayMember({ birthDate: '2015-11-30' });
  const t = tmpl({ weekday: dowOf('2026-11-30') });
  assert.equal(birthdaysInClass([member], [t], ASOF, 7).length, 1);
  assert.equal(birthdaysInClass([member], [t], ASOF, 1).length, 0); // windowDays 1 ⇒ only 11-24
  assert.equal(birthdaysInClass([member], [t], ASOF, 0).length, 0); // clamps to 1
  // A birthday 20 days out is caught only once the window is widened.
  const far = bdayMember({ id: 'm2', birthDate: '2015-12-14' });
  const tFar = tmpl({ weekday: dowOf('2026-12-14') });
  assert.equal(birthdaysInClass([far], [tFar], ASOF, 7).length, 0);
  assert.equal(birthdaysInClass([far], [tFar], ASOF, 999).length, 1); // clamps up to 31 ⇒ reaches 12-14
});

test('hqSummary wires birthdaysInClass through the DB, scoped to the actor', async () => {
  const seed = {
    ...fullSeed(),
    members: [
      { id: 'wk1', first_name: 'Avery', last_name: 'Chen', preferred_name: null, location_id: 'waunakee', birth_date: '2017-11-24', programs: ['tigers'] },
      { id: 'vr1', first_name: 'Rowan', last_name: 'Diaz', preferred_name: null, location_id: 'verona', birth_date: '2016-11-24', programs: ['tigers'] },
    ],
    templates: [
      { location_id: 'waunakee', program: 'tigers', weekday: dowOf(ASOF), title: 'Tigers', start_local: '16:00' },
      { location_id: 'verona', program: 'tigers', weekday: dowOf(ASOF), title: 'Tigers', start_local: '16:00' },
    ],
  };
  // Waunakee staff sees only the waunakee birthday.
  const scoped = await hqSummary(makeMock(seed).pool, { actor: staff(['waunakee']), asOf: ASOF });
  assert.equal(scoped.birthdaysInClass.length, 1);
  assert.equal(scoped.birthdaysInClass[0].inClass, false); // the timetable alone is not a booking
  const booked = await hqSummary(makeMock({ ...seed, attending: [{ member_id: 'wk1', day: ASOF }] }).pool, { actor: admin(), asOf: ASOF });
  assert.deepEqual(booked.birthdaysInClass.map(b => [b.memberId, b.inClass]).sort(), [['vr1', false], ['wk1', true]]);
  assert.equal(scoped.birthdaysInClass[0].memberId, 'wk1');
  assert.equal(scoped.birthdaysInClass[0].turnsAge, 2026 - 2017);
  // Admin sees both schools.
  const all = await hqSummary(makeMock(seed).pool, { actor: admin(), asOf: ASOF });
  assert.deepEqual(all.birthdaysInClass.map(b => b.memberId).sort(), ['vr1', 'wk1']);
});

test('birthdaysInClass is always an array, and the new reads are read-only', async () => {
  const mock = makeMock(fullSeed()); // no members/templates seeded
  const res = await hqSummary(mock.pool, { actor: admin(), asOf: ASOF });
  assert.deepEqual(res.birthdaysInClass, []);
  assert.equal(writeMarkers(mock.seenSql), false);
});

test('handleHqSummary dispatches a GET with the location switch', async () => {
  const mock = makeMock(fullSeed());
  const res = await handleHqSummary({
    search: new URLSearchParams({ asOf: ASOF, locationId: 'waunakee' }),
    actor: admin(),
    pool: mock.pool,
  });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.deepEqual(body.scope, ['waunakee']);
  assert.deepEqual(body.brands, ['lvlup']);
  assert.equal(writeMarkers(mock.seenSql), false);
});
