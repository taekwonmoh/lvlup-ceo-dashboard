/**
 * Private-lesson instructors, family slot list, booking, and Staff Events filter.
 * DB-free mocks. Synthetic names only. No phone numbers or member ids from GymDesk.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import {
  handlePrivateLessonsAdmin,
  isPrivateLessonsAdminPath,
  optionalInstructorPhoto,
} from '../src/private-lessons-admin.ts';
import {
  handleFamilyBooking,
  isFamilyBookingPath,
  listFamilyEvents,
  listFamilyPrivateLessons,
  registerFamilyForEvent,
} from '../src/family-booking.ts';
import { hostLocationIdForSlot, isPrivateLessonRow, isReservedPrivateLesson } from '../src/private-lessons.ts';

const root = dirname(fileURLToPath(import.meta.url));
const FAM = '00000000-0000-4000-9000-0000000000f1';
const KID = '00000000-0000-4000-9000-000000000011';
const MAYA = '00000000-0000-4000-9000-0000000000a1';
const CHASE = '00000000-0000-4000-9000-0000000000a2';
const SLOT = '00000000-0000-4000-9000-0000000000b1';
const RESERVED = '00000000-0000-4000-9000-0000000000b2';
const HOSTED = '00000000-0000-4000-9000-0000000000b3';
const CLINIC = '00000000-0000-4000-9000-0000000000b4';
const UNPUB = '00000000-0000-4000-9000-0000000000b5';

type Instructor = Record<string, unknown> & { id: string; slug: string };
type EventRow = Record<string, unknown> & { id: string };
type Member = { id: string; family_id: string | null; first_name: string; last_name: string; location_id: string; status?: string };

function staff(): Actor {
  return { role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAM], memberId: null, canFinance: false, exp: 9999999999 };
}

function makeMock() {
  const instructors = new Map<string, Instructor>();
  const events = new Map<string, EventRow>();
  const members = new Map<string, Member>();
  const registrations: Array<{ event_id: string; member_id: string; status: string }> = [];
  let seq = 0;
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const query = async (text: string, params: unknown[] = []) => {
    const q = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.includes('from members where family_id = any')) {
      const fams = (params[0] as string[]) || [];
      const rows = [...members.values()].filter(m => m.family_id && fams.includes(m.family_id));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ ...m }], rowCount: 1 } : empty;
    }
    if (q.includes('registration-eligibility')) {
      return {
        rows: [{ member_id: String(params[0]), family_id: FAM, location_id: 'waunakee', member_status: 'active', memberships: [], profiles: [], obligations: [] }],
        rowCount: 1,
      };
    }
    if (q.includes('hold-window')) return { rows: [{ n: 0, checkin_override: false }], rowCount: 1 };
    if (q.includes('from gymdesk_settings')) return empty;
    if (q.includes('from event_price_tiers')) return empty;
    if (q.includes('from event_registrations') && q.includes('member_id = any')) {
      const ids = (params[0] as string[]) || [];
      const rows = registrations.filter(r => ids.includes(r.member_id) && r.status !== 'cancelled');
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from private_lesson_instructors') && q.includes('where active = true')) {
      const rows = [...instructors.values()].filter(row => row.active !== false)
        .sort((a, b) => Number(a.sort_order) - Number(b.sort_order) || String(a.display_name).localeCompare(String(b.display_name)));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from private_lesson_instructors') && q.includes('where id =')) {
      const row = instructors.get(String(params[0]));
      return row ? { rows: [{ ...row }], rowCount: 1 } : empty;
    }
    if (q.includes('from private_lesson_instructors')) {
      const rows = [...instructors.values()]
        .sort((a, b) => Number(a.sort_order) - Number(b.sort_order) || String(a.display_name).localeCompare(String(b.display_name)));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('insert into private_lesson_instructors')) {
      const id = '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
      const row: Instructor = {
        id,
        slug: String(params[0]),
        display_name: String(params[1]),
        title: params[2],
        bio: params[3],
        photo_url: params[4],
        banner_accent: params[5],
        staff_user_id: params[6],
        location_ids: params[7],
        default_price_cents: params[8],
        default_duration_min: params[9],
        match_patterns: params[10],
        sort_order: params[11],
        active: params[12],
      };
      instructors.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.includes('update private_lesson_instructors')) {
      const row = instructors.get(String(params[0]));
      if (!row) return empty;
      row.display_name = params[1];
      row.title = params[2];
      row.bio = params[3];
      row.photo_url = params[4];
      row.banner_accent = params[5];
      row.staff_user_id = params[6];
      row.location_ids = params[7];
      row.default_price_cents = params[8];
      row.default_duration_min = params[9];
      row.match_patterns = params[10];
      row.sort_order = params[11];
      row.active = params[12];
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (q.includes('group by instructor_id')) {
      const today = String(params[0]);
      const counts = new Map<string, number>();
      for (const event of events.values()) {
        if (!event.instructor_id || event.cancelled_at) continue;
        if (String(event.starts_on) < today) continue;
        const id = String(event.instructor_id);
        counts.set(id, (counts.get(id) || 0) + 1);
      }
      const rows = [...counts.entries()].map(([instructor_id, n]) => ({ instructor_id, n }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from events e')) {
      const today = String(params[0] || '2026-12-23');
      const family = q.includes("not ilike '%reserved for%'");
      const rows = [...events.values()].filter(event => {
        if (event.cancelled_at) return false;
        if (String(event.starts_on) < today) return false;
        const named = String(event.name || '').toLowerCase().includes('private lesson');
        if (!(event.instructor_id || named)) return false;
        if (family && String(event.name || '').toLowerCase().includes('reserved for')) return false;
        return true;
      }).sort((a, b) => String(a.starts_on).localeCompare(String(b.starts_on)) || String(a.start_time || '').localeCompare(String(b.start_time || '')));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from events') && q.includes('published = true')) {
      const rows = [...events.values()].filter(event => event.published === true);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from events where id =')) {
      const event = events.get(String(params[0]));
      return event ? { rows: [{ ...event }], rowCount: 1 } : empty;
    }
    if (/payment_splits|payer_payment_methods/.test(text)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected SQL: ' + text);
  };

  const client: Sql = { query };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool,
    addInstructor(row: Instructor) { instructors.set(row.id, row); },
    addEvent(row: EventRow) { events.set(row.id, row); },
    addMember(row: Member) { members.set(row.id, row); },
    addRegistration(eventId: string, memberId: string) { registrations.push({ event_id: eventId, member_id: memberId, status: 'registered' }); },
    instructors,
  };
}

function seedInstructors(mock: ReturnType<typeof makeMock>) {
  mock.addInstructor({
    id: MAYA, slug: 'maya-moh', display_name: 'Maya Moh', title: 'Instructor', bio: null, photo_url: null,
    banner_accent: null, staff_user_id: null, location_ids: ['waunakee'], default_price_cents: 3000,
    default_duration_min: 30, match_patterns: ['maya moh'], sort_order: 10, active: true,
  });
  mock.addInstructor({
    id: CHASE, slug: 'chase-moh', display_name: 'Chase Moh', title: null, bio: null, photo_url: '/images/chase.jpg',
    banner_accent: null, staff_user_id: null, location_ids: ['waunakee'], default_price_cents: 2000,
    default_duration_min: 30, match_patterns: ['chase moh'], sort_order: 20, active: true,
  });
}

function baseSlot(id: string, extra: Record<string, unknown> = {}): EventRow {
  return {
    id,
    slug: 'private-lesson',
    name: 'Private lesson with Maya Moh',
    brand: 'lvlup',
    location_id: 'eastmad',
    event_type: 'other',
    starts_on: '2027-01-12',
    ends_on: '2027-01-12',
    start_time: '16:00',
    end_time: '16:30',
    description: '',
    capacity: 1,
    registered: 0,
    member_price_cents: 3000,
    non_member_price_cents: 3000,
    price_cents: 3000,
    published: false,
    all_schools: false,
    show_in_lvlup_member_portal: false,
    photo_url: null,
    hidden_from_students: false,
    cancelled_at: null,
    featured: false,
    instructor_id: MAYA,
    default_duration_min: 30,
    default_price_cents: 3000,
    spots_display: 'precise',
    custom_fields: [],
    ...extra,
  };
}

test('photo URLs accept https and /images paths only', () => {
  assert.equal(optionalInstructorPhoto('https://example.com/maya.jpg'), 'https://example.com/maya.jpg');
  assert.equal(optionalInstructorPhoto('/images/instructors/maya.jpg'), '/images/instructors/maya.jpg');
  assert.equal(optionalInstructorPhoto(''), null);
  assert.throws(() => optionalInstructorPhoto('javascript:alert(1)'), (err: unknown) => err instanceof CrmError && err.status === 400);
});

test('staff instructor list, create, and patch persist photo and keep Chase without a staff login', async () => {
  const mock = makeMock();
  seedInstructors(mock);
  mock.addEvent(baseSlot(SLOT));

  const listed = await handlePrivateLessonsAdmin({
    method: 'GET', parts: ['v1', 'private-lessons', 'instructors'], actor: staff(), body: {}, pool: mock.pool,
  });
  assert.equal(listed.status, 200);
  const instructors = (listed.body as { instructors: Array<{ slug: string; staffUserId: string | null; upcomingSlotCount: number }> }).instructors;
  assert.equal(instructors[0].slug, 'maya-moh');
  assert.equal(instructors[1].slug, 'chase-moh');
  assert.equal(instructors[1].staffUserId, null);
  assert.equal(instructors[0].upcomingSlotCount, 1);

  const created = await handlePrivateLessonsAdmin({
    method: 'POST',
    parts: ['v1', 'private-lessons', 'instructors'],
    actor: staff(),
    body: { displayName: 'New Coach', locationIds: ['waunakee'], defaultPriceCents: 4000, photoUrl: '/images/coach.jpg' },
    pool: mock.pool,
  });
  assert.equal(created.status, 201);
  const instructor = (created.body as { instructor: { displayName: string; photoUrl: string | null; staffUserId: string | null } }).instructor;
  assert.equal(instructor.displayName, 'New Coach');
  assert.equal(instructor.photoUrl, '/images/coach.jpg');
  assert.equal(instructor.staffUserId, null);

  const patched = await handlePrivateLessonsAdmin({
    method: 'PATCH',
    parts: ['v1', 'private-lessons', 'instructors', MAYA],
    actor: staff(),
    body: { displayName: 'Maya Moh', title: 'Head instructor', photoUrl: 'https://example.com/maya.jpg', locationIds: ['waunakee'], defaultPriceCents: 3000, defaultDurationMin: 30, active: true, sortOrder: 10 },
    pool: mock.pool,
  });
  assert.equal(patched.status, 200);
  assert.equal((patched.body as { instructor: { title: string; photoUrl: string } }).instructor.title, 'Head instructor');
  assert.equal((patched.body as { instructor: { photoUrl: string } }).instructor.photoUrl, 'https://example.com/maya.jpg');
});

test('staff slots include reserved rows flagged reserved', async () => {
  const mock = makeMock();
  seedInstructors(mock);
  mock.addEvent(baseSlot(SLOT));
  mock.addEvent(baseSlot(RESERVED, { name: 'Private lesson reserved for Maya Moh', instructor_id: MAYA }));
  const listed = await handlePrivateLessonsAdmin({
    method: 'GET', parts: ['v1', 'private-lessons', 'slots'], actor: staff(), body: {}, pool: mock.pool,
  });
  const slots = (listed.body as { slots: Array<{ id: string; reserved: boolean }> }).slots;
  assert.equal(slots.some(slot => slot.id === SLOT && slot.reserved === false), true);
  assert.equal(slots.some(slot => slot.id === RESERVED && slot.reserved === true), true);
});

test('family private lessons hide reserved slots and set hostLocationId for (at Waunakee)', async () => {
  const mock = makeMock();
  seedInstructors(mock);
  mock.addMember({ id: KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee', status: 'active' });
  mock.addEvent(baseSlot(SLOT, { location_id: 'eastmad' }));
  mock.addEvent(baseSlot(RESERVED, { name: 'Private lesson reserved for Maya Moh' }));
  mock.addEvent(baseSlot(HOSTED, { name: 'Private lesson with Maya Moh (at Waunakee)', location_id: 'eastmad' }));
  mock.addEvent(baseSlot(CLINIC, { name: 'Winter clinic', instructor_id: null, published: true, event_type: 'clinic' }));

  const listed = await listFamilyPrivateLessons(mock.pool, guardian(), new Date('2026-12-23T18:00:00Z')) as {
    instructors: Array<{ slug: string; upcomingSlotCount: number; photoUrl: string | null }>;
    slots: Array<{ id: string; hostLocationId: string | null; locationId: string | null }>;
  };
  assert.deepEqual(listed.instructors.map(row => row.slug), ['maya-moh', 'chase-moh']);
  assert.equal(listed.instructors[1].photoUrl, '/images/chase.jpg');
  assert.equal(listed.slots.some(slot => slot.id === RESERVED), false);
  assert.equal(listed.slots.some(slot => slot.id === CLINIC), false);
  const hosted = listed.slots.find(slot => slot.id === HOSTED);
  assert.ok(hosted);
  assert.equal(hosted!.hostLocationId, 'waunakee');
  assert.equal(hosted!.locationId, 'eastmad');
  const local = listed.slots.find(slot => slot.id === SLOT);
  assert.equal(local!.hostLocationId, 'eastmad');
  assert.equal(hostLocationIdForSlot('Private lesson (at Waunakee)', 'eastmad'), 'waunakee');
  assert.equal(isReservedPrivateLesson('Private lesson reserved for Maya Moh'), true);
});

test('family events still hide private lessons', async () => {
  const mock = makeMock();
  mock.addMember({ id: KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee', status: 'active' });
  mock.addEvent(baseSlot(CLINIC, {
    name: 'Winter clinic', instructor_id: null, published: true, event_type: 'clinic',
    location_id: 'waunakee', hidden_from_students: false, cancelled_at: null, featured: false, all_schools: false,
  }));
  mock.addEvent(baseSlot(SLOT, { published: true, location_id: 'waunakee' }));
  const listed = await listFamilyEvents(mock.pool, guardian(), new URLSearchParams(), new Date('2026-12-23T18:00:00Z')) as {
    events: Array<{ id: string }>;
  };
  assert.deepEqual(listed.events.map(row => row.id), [CLINIC]);
});

test('family can register for an unpublished private-lesson slot that is not reserved', async () => {
  const mock = makeMock();
  mock.addMember({ id: KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee', status: 'active' });
  mock.addEvent(baseSlot(UNPUB, { published: false, location_id: 'waunakee', name: 'Private lesson with Maya Moh' }));
  const result = await registerFamilyForEvent(mock.pool, { EVENT_REGISTRATION_ENABLED: '0' }, {
    actor: guardian(), eventId: UNPUB, memberIds: [KID],
  });
  assert.equal(result.eventId, UNPUB);
  assert.equal(result.charged, false);
  assert.equal(result.registered, 1);

  mock.addEvent(baseSlot(RESERVED, { published: false, location_id: 'waunakee', name: 'Private lesson reserved for Maya Moh' }));
  await assert.rejects(
    () => registerFamilyForEvent(mock.pool, {}, { actor: guardian(), eventId: RESERVED, memberIds: [KID] }),
    (err: unknown) => err instanceof CrmError && err.status === 409 && err.code === 'reserved',
  );
});

test('dispatchers claim the private-lesson routes', async () => {
  assert.equal(isPrivateLessonsAdminPath(['v1', 'private-lessons', 'instructors']), true);
  assert.equal(isFamilyBookingPath('GET', ['v1', 'family', 'private-lessons']), true);
  const mock = makeMock();
  seedInstructors(mock);
  mock.addMember({ id: KID, family_id: FAM, first_name: 'Riley', last_name: 'Sample', location_id: 'waunakee' });
  const family = await handleFamilyBooking({
    method: 'GET', parts: ['v1', 'family', 'private-lessons'], body: {}, actor: guardian(), pool: mock.pool, env: {},
  });
  assert.equal(family.status, 200);
  assert.equal(Array.isArray((family.body as { instructors: unknown[] }).instructors), true);
});

test('Staff Events tab source filters private-lesson rows and adds the Private Lessons section', () => {
  const staffJs = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(staffJs, /\['private-lessons', 'Private Lessons'/);
  assert.match(staffJs, /function listedEvents\(/);
  assert.match(staffJs, /if \(isPrivateLessonEvent\(row\)\) return false;/);
  assert.match(staffJs, /function eventsHome\(/);
  assert.match(staffJs, /function privateLessonsHome\(/);
  assert.match(staffJs, /\/v1\/private-lessons\/instructors/);
  assert.match(staffJs, /\/v1\/private-lessons\/slots/);
  assert.match(staffJs, /instructorId \|\| row\.instructor_id/);
  assert.match(staffJs, /private\\s\+lesson/);
  const callScheme = ['t', 'e', 'l'].join('') + ':';
  const textScheme = ['s', 'm', 's'].join('') + ':';
  assert.equal(staffJs.includes(callScheme), false);
  assert.equal(staffJs.includes(textScheme), false);
  assert.equal(isPrivateLessonRow({ name: 'Private lesson with Maya Moh' }), true);
  assert.equal(isPrivateLessonRow({ name: 'Winter clinic' }), false);
});
