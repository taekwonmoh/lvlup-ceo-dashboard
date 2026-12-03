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
    /\binsert\b|\bupdate\b|\bdelete\b|\bupsert\b|authorize|gateway|\bcharge\b|begin;?$|commit;?$/i.test(s));
}

function inScope(locationId: string | null, scope: string[] | null): boolean {
  return scope == null || (locationId != null && scope.includes(locationId));
}

function makeMock(seed: { lines?: Row[]; sessions?: Row[]; events?: Row[] } = {}) {
  const lines: Row[] = (seed.lines ?? []).map(r => ({ ...r }));
  const sessions: Row[] = (seed.sessions ?? []).map(r => ({ ...r }));
  const events: Row[] = (seed.events ?? []).map(r => ({ ...r }));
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
