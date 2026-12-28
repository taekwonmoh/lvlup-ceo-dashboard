/**
 * Family Events tab payload: banners, all-schools visibility, and the rows
 * that stay off the member list. DB-free mock. Synthetic names only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { listFamilyEvents, isFamilyPortalExcludedEvent } from '../src/family-booking.ts';

const FAM = '00000000-0000-4000-9000-0000000000f1';
const WAUNAKEE_KID = '00000000-0000-4000-9000-000000000011';
const VERONA_KID = '00000000-0000-4000-9000-000000000012';
const BANNER_EVENT = '00000000-0000-4000-9000-000000000041';
const ALL_EVENT = '00000000-0000-4000-9000-000000000042';
const LOCAL_EVENT = '00000000-0000-4000-9000-000000000043';
const UNPUBLISHED = '00000000-0000-4000-9000-000000000044';
const HIDDEN = '00000000-0000-4000-9000-000000000045';
const PARTY = '00000000-0000-4000-9000-000000000046';
const PRIVATE = '00000000-0000-4000-9000-000000000047';
const PAST = '00000000-0000-4000-9000-000000000048';
const NAMED_PARTY = '00000000-0000-4000-9000-000000000049';
const FEATURED_GALA = '00000000-0000-4000-9000-00000000004a';
const EARLY_CLINIC = '00000000-0000-4000-9000-00000000004b';

type Member = { id: string; family_id: string | null; first_name: string; last_name: string; location_id: string };
type EventRow = Record<string, unknown> & { id: string };

function guardian(): Actor {
  return {
    role: 'guardian',
    email: 'parent@example.test',
    locationIds: [],
    familyIds: [FAM],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

function eventDay(value: unknown): string | null {
  if (value == null || value === '') return null;
  return String(value).slice(0, 10);
}

function sortFamilyEventRows(rows: EventRow[], sql: string): EventRow[] {
  const featuredFirst = sql.includes('order by coalesce(featured, false) desc');
  return rows.slice().sort((a, b) => {
    if (featuredFirst) {
      const af = a.featured === true ? 1 : 0;
      const bf = b.featured === true ? 1 : 0;
      if (af !== bf) return bf - af;
    }
    const as = eventDay(a.starts_on);
    const bs = eventDay(b.starts_on);
    if (as == null && bs != null) return 1;
    if (bs == null && as != null) return -1;
    if (as && bs && as !== bs) return as < bs ? -1 : 1;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

function makeMock(goNinjaSells: Record<string, unknown>[] = []) {
  const members = new Map<string, Member>();
  const events = new Map<string, EventRow>();
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };
  let lastEventsSql = '';

  const query = async (text: string, params: unknown[] = []) => {
    const q = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.includes('from members where family_id = any')) {
      const fams = (params[0] as string[]) || [];
      const rows = [...members.values()].filter(m => m.family_id && fams.includes(m.family_id));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from events')) {
      lastEventsSql = q;
      const rows = sortFamilyEventRows([...events.values()], q);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from gn_settings')) return { rows: goNinjaSells, rowCount: goNinjaSells.length };
    if (q.includes('from event_price_tiers')) return empty;
    throw new Error('unexpected SQL: ' + text);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    get lastEventsSql() { return lastEventsSql; },
    addMember(m: Member) { members.set(m.id, m); },
    addEvent(e: EventRow) { events.set(e.id, e); },
  };
}

function baseEvent(id: string, extra: Record<string, unknown> = {}): EventRow {
  return {
    id,
    slug: 'sample-event',
    name: 'Sample clinic',
    brand: 'lvlup',
    location_id: 'waunakee',
    event_type: 'clinic',
    starts_on: '2027-06-20',
    ends_on: '2027-06-21',
    start_time: '10:00',
    end_time: '12:00',
    description: 'Bring a uniform.',
    capacity: 20,
    registered: 2,
    member_price_cents: 0,
    non_member_price_cents: 0,
    published: true,
    all_schools: false,
    show_in_lvlup_member_portal: false,
    photo_url: null,
    hidden_from_students: false,
    cancelled_at: null,
    featured: false,
    ...extra,
  };
}

function seed(mock: ReturnType<typeof makeMock>) {
  mock.addMember({ id: WAUNAKEE_KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee' });
  mock.addMember({ id: VERONA_KID, family_id: FAM, first_name: 'Blake', last_name: 'Sample', location_id: 'verona' });
}

test('family events pass photoUrl, description, and endsOn through for the banner', async () => {
  const mock = makeMock();
  seed(mock);
  mock.addEvent(baseEvent(BANNER_EVENT, {
    slug: 'belt-clinic',
    name: 'Belt clinic',
    photo_url: 'https://example.com/banner.jpg',
    description: 'Wear a clean uniform.',
    ends_on: '2027-06-21',
  }));
  const listed = await listFamilyEvents(
    mock.pool,
    guardian(),
    new URLSearchParams('memberId=' + WAUNAKEE_KID),
    new Date('2026-12-23T18:00:00Z'),
  ) as {
    events: Array<{
      id: string;
      photoUrl: string | null;
      description: string;
      blurb: string;
      endsOn: string | null;
      endDate: string | null;
      allSchools: boolean;
      publicUrl: string | null;
      title: string;
      date: string | null;
    }>;
  };
  const row = listed.events.find(event => event.id === BANNER_EVENT);
  assert.ok(row);
  assert.equal(row!.photoUrl, 'https://example.com/banner.jpg');
  assert.equal(row!.description, 'Wear a clean uniform.');
  assert.equal(row!.blurb, 'Wear a clean uniform.');
  assert.equal(row!.endsOn, '2027-06-21');
  assert.equal(row!.endDate, '2027-06-21');
  assert.equal(row!.title, 'Belt clinic');
  assert.equal(row!.date, '2027-06-20');
  assert.equal(row!.publicUrl, 'https://lvlupma.com/events/belt-clinic');
});

test('a Go Ninja camp a family sees has no event page to share while goninja.net sells it', async () => {
  for (const [sells, publicUrl] of [[true, null], [false, 'https://lvlupma.com/events/winter-camp']] as const) {
    const mock = makeMock(sells ? [{ location_id: 'goninjaW', book_weeks_on: true }] : []);
    mock.addMember({ id: WAUNAKEE_KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'goninjaW' });
    mock.addEvent(baseEvent(BANNER_EVENT, { slug: 'winter-camp', name: 'Winter Camp', event_type: 'camp', brand: 'goninja', location_id: 'goninjaW' }));
    const listed = await listFamilyEvents(mock.pool, guardian(), new URLSearchParams('memberId=' + WAUNAKEE_KID), new Date('2026-12-23T18:00:00Z')) as { events: Array<{ name: string; publicUrl: string | null }> };
    assert.deepEqual(listed.events.map(row => [row.name, row.publicUrl]), [['Winter Camp', publicUrl]]);
  }
});

test('all_schools events are visible at every LVLUP home school', async () => {
  const mock = makeMock();
  seed(mock);
  mock.addEvent(baseEvent(LOCAL_EVENT, {
    slug: 'waunakee-clinic',
    name: 'Waunakee clinic',
    location_id: 'waunakee',
    all_schools: false,
  }));
  mock.addEvent(baseEvent(ALL_EVENT, {
    slug: 'all-lvlup-night',
    name: 'All LVLUP night',
    location_id: 'waunakee',
    all_schools: true,
    photo_url: 'https://example.com/all-schools.jpg',
  }));

  const verona = await listFamilyEvents(
    mock.pool,
    guardian(),
    new URLSearchParams('memberId=' + VERONA_KID),
    new Date('2026-12-23T18:00:00Z'),
  ) as { events: Array<{ id: string; allSchools: boolean; locationId: string | null; photoUrl: string | null }> };
  assert.equal(verona.events.some(row => row.id === LOCAL_EVENT), false);
  const open = verona.events.find(row => row.id === ALL_EVENT);
  assert.ok(open);
  assert.equal(open!.allSchools, true);
  assert.equal(open!.locationId, 'waunakee');
  assert.equal(open!.photoUrl, 'https://example.com/all-schools.jpg');

  const waunakee = await listFamilyEvents(
    mock.pool,
    guardian(),
    new URLSearchParams('memberId=' + WAUNAKEE_KID),
    new Date('2026-12-23T18:00:00Z'),
  ) as { events: Array<{ id: string }> };
  assert.equal(waunakee.events.some(row => row.id === LOCAL_EVENT), true);
  assert.equal(waunakee.events.some(row => row.id === ALL_EVENT), true);
});

test('family events hide unpublished, hidden, party, private-lesson, and past rows', async () => {
  const mock = makeMock();
  seed(mock);
  mock.addEvent(baseEvent(BANNER_EVENT, { slug: 'open-clinic', name: 'Open clinic' }));
  mock.addEvent(baseEvent(UNPUBLISHED, { slug: 'draft-clinic', name: 'Draft clinic', published: false }));
  mock.addEvent(baseEvent(HIDDEN, { slug: 'staff-only', name: 'Staff only clinic', hidden_from_students: true }));
  mock.addEvent(baseEvent(PARTY, { slug: 'party-slot', name: 'Saturday booking', event_type: 'party' }));
  mock.addEvent(baseEvent(NAMED_PARTY, { slug: 'riley-birthday', name: 'Riley birthday party', event_type: 'other' }));
  mock.addEvent(baseEvent(PRIVATE, { slug: 'private-lesson', name: 'Private lesson with coach', event_type: 'other' }));
  mock.addEvent(baseEvent(PAST, {
    slug: 'old-clinic',
    name: 'Old clinic',
    starts_on: '2026-11-01',
    ends_on: '2026-11-01',
  }));

  const listed = await listFamilyEvents(
    mock.pool,
    guardian(),
    new URLSearchParams('memberId=' + WAUNAKEE_KID),
    new Date('2026-12-23T18:00:00Z'),
  ) as { events: Array<{ id: string }> };
  const ids = listed.events.map(row => row.id);
  assert.deepEqual(ids, [BANNER_EVENT]);
  assert.equal(isFamilyPortalExcludedEvent({ event_type: 'party', name: 'Open gym' }), true);
  assert.equal(isFamilyPortalExcludedEvent({ event_type: 'other', name: 'Private lesson' }), true);
  assert.equal(isFamilyPortalExcludedEvent({ event_type: 'clinic', name: 'Winter clinic' }), false);
});

test('family events return featured as a boolean and pin featured rows to the top', async () => {
  const mock = makeMock();
  seed(mock);
  mock.addEvent(baseEvent(EARLY_CLINIC, {
    slug: 'early-clinic',
    name: 'Early clinic',
    starts_on: '2027-01-10',
    ends_on: '2027-01-10',
    featured: false,
  }));
  mock.addEvent(baseEvent(FEATURED_GALA, {
    slug: 'lvlup-gala',
    name: 'LVLUP Gala',
    starts_on: '2027-03-20',
    ends_on: '2027-03-20',
    featured: true,
  }));
  mock.addEvent(baseEvent(BANNER_EVENT, {
    slug: 'later-clinic',
    name: 'Later clinic',
    starts_on: '2027-02-14',
    ends_on: '2027-02-14',
  }));

  const listed = await listFamilyEvents(
    mock.pool,
    guardian(),
    new URLSearchParams('memberId=' + WAUNAKEE_KID),
    new Date('2026-12-23T18:00:00Z'),
  ) as { events: Array<{ id: string; featured: unknown; name: string }> };

  assert.match(mock.lastEventsSql, /\bfeatured\b/);
  assert.match(mock.lastEventsSql, /order by coalesce\(featured, false\) desc, starts_on nulls last, name/);
  assert.deepEqual(listed.events.map(row => row.id), [FEATURED_GALA, EARLY_CLINIC, BANNER_EVENT]);
  assert.equal(listed.events[0].featured, true);
  assert.equal(typeof listed.events[0].featured, 'boolean');
  assert.equal(listed.events[1].featured, false);
  assert.equal(typeof listed.events[1].featured, 'boolean');
  assert.equal(listed.events[2].featured, false);
  assert.equal(typeof listed.events[2].featured, 'boolean');
});
