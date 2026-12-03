/**
 * Events importer (events-import). DB-free and network-free.
 *
 * Two halves, both proven preview / no-charge:
 *   - The PURE parser (parseCeoEvents): from a `ceo/events` JSON snapshot keyed by
 *     event id, keep only FUTURE events, route past ones to skipped with reason
 *     `past`, normalize a school name to a canonical location id (never
 *     `eastmadison`), accept a canonical id verbatim, map Firebase type → CRM kind,
 *     carry the Firebase key as externalId, and tolerate a missing-field row (skip,
 *     never throw).
 *   - The DB-backed importer (importFutureEvents) + route (handleEventsImport)
 *     through an injected in-memory pg mock: an UPSERT keyed on the Firebase key via
 *     external_ids (system firebase_events) so a re-run inserts no duplicate and
 *     changes nothing; staff scope enforced on the route; and NO registration /
 *     charge SQL is ever issued (the no-charge path is unreachable).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCeoEvents,
  importFutureEvents,
  handleEventsImport,
  isEventsImportPath,
  normalizeLocationId,
  FIREBASE_EVENTS_SYSTEM,
} from '../src/events-import.ts';
import type { SqlPool } from '../src/query.ts';
import type { Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const snapshot = JSON.parse(readFileSync(join(root, 'fixtures', 'ceo-events.json'), 'utf8'));
const ASOF = '2026-12-03';

const staff: Actor = {
  role: 'admin', email: 'mike@example.com', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: 9999999999,
};
const guardian: Actor = {
  role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['fam1'],
  memberId: null, canFinance: false, exp: 9999999999,
};

// ===========================================================================
// Part A — the pure parser
// ===========================================================================

test('parseCeoEvents keeps future events and drops past ones with reason past', () => {
  const { events, skipped } = parseCeoEvents(snapshot, ASOF);
  const keys = events.map(e => e.externalId).sort();
  assert.deepEqual(keys, ['belt-2027-01', 'gnw-summer-2027', 'winter-tourney-2027']);

  const past = skipped.find(s => s.key === 'holiday-party-2026');
  assert.ok(past, 'past event is skipped');
  assert.equal(past!.reason, 'past');
});

test('parseCeoEvents normalizes a school name to a canonical id (never eastmadison)', () => {
  const { events } = parseCeoEvents(snapshot, ASOF);
  const belt = events.find(e => e.externalId === 'belt-2027-01')!;
  assert.equal(belt.locationId, 'eastmad');
  assert.notEqual(belt.locationId, 'eastmadison');
  assert.equal(belt.brand, 'lvlup');
});

test('parseCeoEvents accepts a canonical location id verbatim', () => {
  const { events } = parseCeoEvents(snapshot, ASOF);
  const camp = events.find(e => e.externalId === 'gnw-summer-2027')!;
  assert.equal(camp.locationId, 'goninjaW');
  assert.equal(camp.brand, 'goninja');
});

test('parseCeoEvents maps Firebase type to CRM kind and a base-constraint event_type', () => {
  const { events } = parseCeoEvents(snapshot, ASOF);
  const camp = events.find(e => e.externalId === 'gnw-summer-2027')!;
  assert.equal(camp.kind, 'summer_camp');
  assert.equal(camp.dbKind, 'camp'); // summer_camp folds onto the base camp kind

  const belt = events.find(e => e.externalId === 'belt-2027-01')!;
  assert.equal(belt.kind, 'belt_test');
  assert.equal(belt.dbKind, 'belt_test');

  const tourney = events.find(e => e.externalId === 'winter-tourney-2027')!;
  assert.equal(tourney.kind, 'tournament');
  assert.equal(tourney.dbKind, 'tournament');
});

test('parseCeoEvents carries the Firebase key as externalId and reads start/end + price', () => {
  const { events } = parseCeoEvents(snapshot, ASOF);
  const camp = events.find(e => e.externalId === 'gnw-summer-2027')!;
  assert.equal(camp.externalId, 'gnw-summer-2027');
  assert.equal(camp.startsOn, '2027-06-14');
  assert.equal(camp.endsOn, '2027-06-18');
  assert.equal(camp.title, 'Go Ninja Summer Camp');
  assert.equal(camp.capacity, 24);
  assert.equal(camp.memberPriceCents, 14900);
  assert.equal(camp.nonMemberPriceCents, 17900);
  assert.equal(camp.priceCents, 17900);
});

test('parseCeoEvents tolerates a missing-field event (skipped, no throw)', () => {
  const { events, skipped } = parseCeoEvents(snapshot, ASOF);
  assert.ok(!events.some(e => e.externalId === 'tbd-clinic'));
  const bad = skipped.find(s => s.key === 'tbd-clinic')!;
  assert.equal(bad.reason, 'no_date');

  // Degenerate inputs never throw.
  assert.deepEqual(parseCeoEvents(null, ASOF), { events: [], skipped: [] });
  assert.deepEqual(parseCeoEvents('nope', ASOF), { events: [], skipped: [] });
  const junk = parseCeoEvents({ x: 5, y: { name: '', date: '2099-01-01', loc: 'waunakee' } }, ASOF);
  assert.equal(junk.events.length, 0);
  assert.equal(junk.skipped.length, 2);
});

test('parseCeoEvents keeps a multi-day event that is still in progress at asOf', () => {
  const inProgress = {
    camp: { name: 'Running camp', type: 'camp', loc: 'waunakee', startDate: '2026-12-01', end: '2026-12-10' },
  };
  const { events } = parseCeoEvents(inProgress, ASOF);
  assert.equal(events.length, 1, 'start before asOf but end after asOf stays future');
});

test('normalizeLocationId handles canonical ids, lowercased ids, and school names', () => {
  assert.equal(normalizeLocationId('goninjaW'), 'goninjaW');
  assert.equal(normalizeLocationId('goninjaw'), 'goninjaW');
  assert.equal(normalizeLocationId('verona'), 'verona');
  assert.equal(normalizeLocationId('East Madison'), 'eastmad');
  assert.equal(normalizeLocationId('eastmadison'), 'eastmad');
  assert.equal(normalizeLocationId('Go Ninja Verona'), 'goninjaV');
  assert.equal(normalizeLocationId('nowhere'), '');
  assert.equal(normalizeLocationId(''), '');
});

// ===========================================================================
// Part B — the DB-backed importer + route, through an in-memory pg mock
// ===========================================================================

type EventRow = Record<string, unknown> & { id: string };
type CrosswalkRow = { entity_type: string; entity_id: string; system: string; value: string };

type MockState = {
  events: Map<string, EventRow>;
  crosswalk: CrosswalkRow[];
  forbiddenSql: number; // any registration/charge statement would bump this
};

function makePool(): { pool: SqlPool; state: MockState } {
  let seq = 0;
  const state: MockState = { events: new Map(), crosswalk: [], forbiddenSql: 0 };

  const run = async (text: string, params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();

    // Guard: nothing here may touch a registration or charge path.
    if (/\b(bookings|registrations|charges?|payment|authorize|invoice|billing)\b/.test(sql)) {
      state.forbiddenSql++;
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('select entity_id from external_ids')) {
      const [system, value] = params as [string, string];
      const hit = state.crosswalk.find(c => c.system === system && c.entity_type === 'event' && c.value === value);
      return { rows: hit ? [{ entity_id: hit.entity_id }] : [], rowCount: hit ? 1 : 0 };
    }

    if (sql.startsWith('select location_id, name, event_type')) {
      const [id] = params as [string];
      const row = state.events.get(id);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.startsWith('insert into events')) {
      const id = '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
      const [
        location_id, name, event_type, starts_on, ends_on, capacity, price_cents,
        description, brand, member_price_cents, non_member_price_cents,
      ] = params as any[];
      state.events.set(id, {
        id, location_id, name, event_type, starts_on, ends_on, capacity, price_cents,
        description, brand, member_price_cents, non_member_price_cents,
        published: false, registered: 0,
      });
      return { rows: [{ id }], rowCount: 1 };
    }

    if (sql.startsWith('update events set')) {
      const [
        id, location_id, name, event_type, starts_on, ends_on, capacity, price_cents,
        description, brand, member_price_cents, non_member_price_cents,
      ] = params as any[];
      const row = state.events.get(id)!;
      Object.assign(row, {
        location_id, name, event_type, starts_on, ends_on, capacity, price_cents,
        description, brand, member_price_cents, non_member_price_cents,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('insert into external_ids')) {
      const [entity_id, system, value] = params as [string, string, string];
      const dup = state.crosswalk.some(c => c.system === system && c.entity_type === 'event' && c.value === value);
      if (!dup) state.crosswalk.push({ entity_type: 'event', entity_id, system, value });
      return { rows: [], rowCount: dup ? 0 : 1 };
    }

    throw new Error('unexpected SQL: ' + sql);
  };

  const sql: SqlPool = {
    query: run as SqlPool['query'],
    connect: async () => ({ query: run as SqlPool['query'], release() {} }),
  };
  return { pool: sql, state };
}

test('importFutureEvents inserts the future events and records the firebase_events crosswalk', async () => {
  const { pool, state } = makePool();
  const res = await importFutureEvents(pool, snapshot, { asOf: ASOF });

  assert.equal(res.imported, 3);
  assert.equal(res.updated, 0);
  assert.equal(res.skipped, 2); // past + missing-date
  assert.equal(res.charges, false);
  assert.equal(state.events.size, 3);
  assert.equal(state.crosswalk.length, 3);
  assert.ok(state.crosswalk.every(c => c.system === FIREBASE_EVENTS_SYSTEM && c.entity_type === 'event'));

  // Imported rows are preview-only: not published, nothing registered.
  for (const row of state.events.values()) {
    assert.equal(row.published, false);
    assert.equal(row.registered, 0);
  }
  assert.equal(state.forbiddenSql, 0, 'no registration/charge SQL issued');
});

test('importFutureEvents is idempotent: a re-run adds no duplicate and changes nothing', async () => {
  const { pool, state } = makePool();
  await importFutureEvents(pool, snapshot, { asOf: ASOF });
  const before = JSON.stringify([...state.events.entries()].sort());

  const res2 = await importFutureEvents(pool, snapshot, { asOf: ASOF });
  assert.equal(res2.imported, 0);
  assert.equal(res2.updated, 0);
  assert.equal(res2.unchanged, 3);
  assert.equal(state.events.size, 3, 'no duplicate events');
  assert.equal(state.crosswalk.length, 3, 'no duplicate crosswalk rows');
  assert.equal(JSON.stringify([...state.events.entries()].sort()), before, 'rows untouched');
});

test('importFutureEvents updates a changed field in place, keyed on the firebase key', async () => {
  const { pool, state } = makePool();
  await importFutureEvents(pool, snapshot, { asOf: ASOF });

  const changed = JSON.parse(JSON.stringify(snapshot));
  changed['gnw-summer-2027'].capacity = 30;
  changed['gnw-summer-2027'].name = 'Go Ninja Summer Camp (Week 1)';

  const res = await importFutureEvents(pool, changed, { asOf: ASOF });
  assert.equal(res.imported, 0);
  assert.equal(res.updated, 1);
  assert.equal(res.unchanged, 2);
  assert.equal(state.events.size, 3, 'still no new row');

  const campId = state.crosswalk.find(c => c.value === 'gnw-summer-2027')!.entity_id;
  const row = state.events.get(campId)!;
  assert.equal(row.capacity, 30);
  assert.equal(row.name, 'Go Ninja Summer Camp (Week 1)');
});

test('handleEventsImport is staff-scoped and preview/no-charge', async () => {
  const { pool, state } = makePool();

  await assert.rejects(
    () => handleEventsImport({ actor: guardian, body: { events: snapshot }, pool }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  await assert.rejects(
    () => handleEventsImport({ actor: null, body: { events: snapshot }, pool }),
    (err: unknown) => err instanceof CrmError && err.status === 401,
  );
  assert.equal(state.events.size, 0, 'nothing written on a refused call');

  const res = await handleEventsImport({ actor: staff, body: { events: snapshot }, pool, asOf: ASOF });
  assert.equal(res.status, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.imported, 3);
  assert.equal(body.charges, false);
  assert.equal(body.system, FIREBASE_EVENTS_SYSTEM);
  assert.equal(state.forbiddenSql, 0);
});

test('handleEventsImport accepts the snapshot as the body itself or under snapshot/events', async () => {
  for (const wrap of [snapshot, { events: snapshot }, { snapshot }]) {
    const { pool } = makePool();
    const res = await handleEventsImport({ actor: staff, body: wrap as Record<string, unknown>, pool, asOf: ASOF });
    assert.equal((res.body as Record<string, unknown>).imported, 3);
  }
});

test('isEventsImportPath matches only POST /v1/platform/events/import', () => {
  assert.equal(isEventsImportPath('POST', ['v1', 'platform', 'events', 'import']), true);
  assert.equal(isEventsImportPath('GET', ['v1', 'platform', 'events', 'import']), false);
  assert.equal(isEventsImportPath('POST', ['v1', 'platform', 'events']), false);
  assert.equal(isEventsImportPath('POST', ['v1', 'platform', 'events', 'import', 'x']), false);
});

// Regression: the LIVE dashboard `ceo/events` shape, which differs from the
// fixture — the title lives in `event` (not name/title), and many real events are
// COMPANY-WIDE with a blank `loc`. Verified against the 2026-12-03 live export.
test('parseCeoEvents handles the live ceo/events shape: event title + company-wide (no loc)', () => {
  const live = {
    evt_school: { event: 'Belt Testing', date: '2099-12-18', loc: 'waunakee', type: 'testing' },
    evt_company: { event: 'LVLUP Gala', date: '2099-01-09', loc: '', type: 'special' },
    evt_eastmad: { event: 'Belt Testing', date: '2099-12-18', loc: 'east madison', type: 'testing' },
    evt_badloc: { event: 'Mystery', date: '2099-05-01', loc: 'atlantis', type: 'other' },
  };
  const { events, skipped } = parseCeoEvents(live, '2026-12-03');
  const byId = Object.fromEntries(events.map((e) => [e.externalId, e]));

  // Title read from `event`.
  assert.equal(byId.evt_school?.title, 'Belt Testing');
  // `testing` type normalizes to the belt_test kind.
  assert.equal(byId.evt_school?.dbKind, 'belt_test');
  // School event gets a location + derived brand.
  assert.equal(byId.evt_school?.locationId, 'waunakee');
  assert.equal(byId.evt_school?.brand, 'lvlup');
  // `east madison` → canonical eastmad (never eastmadison).
  assert.equal(byId.evt_eastmad?.locationId, 'eastmad');
  // Company-wide (blank loc) imports with null location + null brand, NOT skipped.
  assert.ok(byId.evt_company, 'company-wide event kept');
  assert.equal(byId.evt_company?.locationId, null);
  assert.equal(byId.evt_company?.brand, null);
  // A loc that is present but unplaceable is still a bad_location skip.
  assert.equal(byId.evt_badloc, undefined);
  assert.deepEqual(skipped.map((s) => s.reason), ['bad_location']);
});
