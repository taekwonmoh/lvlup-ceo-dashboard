/** The link each event gets, who it lets in, several children on a free event, and migration 251. A real database, invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_event_links_db';
const SECRET = 'event-links-secret';
const env = { CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', EVENTS_WRITE_ENABLED: '1', EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', EVENTS_PUBLIC_LIST_ENABLED: '1' };
const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
const inDays = (days: number) => new Date(Date.parse(chicagoToday() + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const SOON = inDays(30);
let pool: any;
let member = '';
let family = '';

const token = (role: string, extra = {}) => signToken({
  sub: role, role, email: `${role}@example.test`, locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...extra,
} as any, SECRET);
const admin = () => token('admin');
async function api(method: string, path: string, body: unknown = null, auth: any = null) {
  const res = await handleWorkerRequest(new Request('https://crm.example.test' + path, {
    method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + (await auth) } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  }), env as any, undefined, { pool } as any);
  return { status: res.status, body: await res.json() as any };
}
async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string; slug: string }> {
  const row: Record<string, unknown> = { name: 'Buddy Night', event_type: 'other', location_id: 'waunakee', brand: 'lvlup', starts_on: SOON, member_price_cents: 0, non_member_price_cents: 0, published: true, ...over };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id, slug`, Object.values(row))).rows[0];
}
const slugOf = async (id: string) => (await pool.query('select slug from events where id = $1', [id])).rows[0].slug;
const publish = (id: string, published = true) => api('PATCH', `/v1/events/admin/${id}`, { published }, admin());
const listed = async (id: string) => (await api('GET', '/v1/desk/events', null, admin())).body.events.find((row: any) => row.id === id);
const people = { name: 'Kim Sample', email: 'kim@example.test' };
const book = (slug: string, body: Record<string, unknown>, auth: any = null) => api('POST', `/v1/public/events/${slug}/book`, body, auth);
const counts = async (id: string) => (await pool.query(
  `select registered, (select count(*)::int from event_registrations where event_id = e.id and status = 'registered') as going, (select count(*)::int from event_registrations where event_id = e.id and status = 'waitlisted') as waiting from events e where id = $1`, [id])).rows[0];
const KIDS = [{ name: 'Casey Sample', age: 9 }, { name: 'Drew Sample', age: 6 }, { name: 'Ash Sample', age: 7 }];

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  family = (await pool.query(`insert into families (display_name) values ('Sample') returning id`)).rows[0].id;
  member = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Riley', 'Sample', 'active') returning id`, [family])).rows[0].id;
});
after(async () => { await pool?.end(); });

test('publishing an event saves its link, and nothing later changes it', async () => {
  const { id } = await addEvent({ name: "Kids' Night: Ninja & Pizza!", published: false });
  assert.equal((await listed(id)).publicUrl, '', 'a draft has no link to give out');
  const done = await publish(id);
  const slug = `kids-night-ninja-pizza-${SOON}`;
  assert.deepEqual([done.body.slug, done.body.publicUrl], [slug, `https://lvlupma.com/events/${slug}`]);
  assert.equal((await listed(id)).publicUrl, done.body.publicUrl);
  assert.equal((await api('GET', `/v1/public/events/${slug}`)).body.event.name, "Kids' Night: Ninja & Pizza!");

  const form = { name: 'A new name', eventType: 'Other', locationId: 'waunakee', startsOn: inDays(40) };
  await api('PATCH', `/v1/events/admin/${id}`, form, admin());
  assert.equal(await slugOf(id), slug);
  await publish(id, false);
  assert.equal((await listed(id)).publicUrl, '');
  await api('PATCH', `/v1/events/admin/${id}`, { ...form, name: 'Another name' }, admin());
  await publish(id);
  assert.equal(await slugOf(id), slug, 'also after it was a draft again');

  const twin = await addEvent({ name: "Kids' Night: Ninja & Pizza!", published: false });
  assert.equal((await publish(twin.id)).body.slug, slug + '-2');
  const odd = await addEvent({ name: 'Phone-free Friday', published: false });
  assert.equal((await publish(odd.id)).body.slug, `event-${SOON}`, 'an odd name never stops a publish');
});

/** goninja.net sells all three programs at both locations, or none. */
const goNinjaSells = (on: boolean) => pool.query(
  `insert into gn_settings (location_id, book_weeks_on, book_days_on, book_nights_on) select place, $1, $1, $1 from unnest(array['goninjaW', 'goninjaV']) place
   on conflict (location_id) do update set book_weeks_on = $1, book_days_on = $1, book_nights_on = $1`, [on]);

test('while goninja.net sells nothing, a Go Ninja camp or night keeps its link and is booked here like any event', async () => {
  await goNinjaSells(false);
  const night = await addEvent({ name: 'Parent Night Out', event_type: 'pno', location_id: 'goninjaV', brand: 'goninja', slug: 'pno-verona', member_price_cents: 3500, non_member_price_cents: 3500 });
  const seen = await api('GET', '/v1/public/events/pno-verona');
  assert.deepEqual([seen.status, seen.body.event.nonMemberPriceCents], [200, 3500]);
  assert.match((await book('pno-verona', { ...people, child: 'Casey', age: 9 })).body.error.message, /\$35\.00/, 'it asks for the money, like any event');
  const url = 'https://lvlupma.com/events/pno-verona';
  assert.deepEqual([(await listed(night.id)).bookOnGoNinja, (await listed(night.id)).publicUrl], [false, url]);
  assert.equal((await publicRow(night.id)).publicUrl, url);
  const admins = (await api('GET', '/v1/events/admin', null, admin())).body.events.find((row: any) => row.id === night.id);
  assert.deepEqual([admins.bookOnGoNinja, admins.publicUrl], [false, url]);

  const made = (await api('POST', '/v1/events/admin', { ...goForm, name: 'Spring Camp', eventType: 'Summer Camp', memberPriceCents: 0, nonMemberPriceCents: 0 }, admin())).body.event;
  assert.equal((await publish(made.id)).body.publicUrl, `https://lvlupma.com/events/spring-camp-${SOON}`);
  assert.equal((await book(made.slug, { ...people, child: 'Casey', age: 9 })).status, 201);
  // Published before events had links: saving it gives it one, which is what the staff note says.
  const old = await addEvent({ name: 'No School Day', location_id: 'goninjaW', brand: 'goninja' });
  assert.equal((await listed(old.id)).publicUrl, '');
  await api('PATCH', `/v1/events/admin/${old.id}`, { ...goForm, name: 'No School Day', eventType: 'Other' }, admin());
  assert.equal((await listed(old.id)).publicUrl, `https://lvlupma.com/events/no-school-day-${SOON}`);

  // One program at one location turned on closes only that one.
  await pool.query(`update gn_settings set book_nights_on = true where location_id = 'goninjaV'`);
  assert.equal((await api('GET', '/v1/public/events/pno-verona')).body.error.code, 'book_on_goninja');
  assert.deepEqual([(await listed(night.id)).bookOnGoNinja, (await listed(night.id)).publicUrl, (await publicRow(night.id)).publicUrl], [true, '', null]);
  assert.equal((await api('GET', `/v1/public/events/${made.slug}`)).status, 200);
});

test('a Go Ninja camp, no-school day, or Parent Night Out that goninja.net sells gets no link here, and other Go Ninja events do', async () => {
  await goNinjaSells(true);
  for (const over of [{ event_type: 'camp', name: 'Spring Break' }, { event_type: 'pno', name: 'PNO' }, { name: 'No School Day' }, { name: "Parents' Night Out" }, { name: 'Winter Camp', brand: 'lvlup' }]) {
    const { id } = await addEvent({ location_id: 'goninjaW', brand: 'goninja', published: false, ...over });
    const done = await publish(id);
    assert.deepEqual([done.status, done.body.slug, done.body.publicUrl], [200, null, ''], over.name);
    assert.equal((await listed(id)).bookOnGoNinja, true);
  }
  const open = await addEvent({ location_id: 'goninjaV', brand: 'lvlup', name: 'Obstacle Race', published: false });
  assert.equal((await publish(open.id)).body.slug, `obstacle-race-${SOON}`);
  assert.equal((await listed(open.id)).bookOnGoNinja, false);
  assert.equal((await publish((await addEvent({ name: 'Camp at LVLUP', event_type: 'camp', published: false })).id)).body.slug, `camp-at-lvlup-${SOON}`);
});

const goForm = { locationId: 'goninjaW', startsOn: SOON, startTime: '09:00' };
const publicRow = async (id: string) => (await api('GET', '/v1/public/events')).body.events.find((row: any) => row.id === id);

test('while goninja.net sells it, a Go Ninja camp has no link and cannot be booked here, also the way staff really make one', async () => {
  await goNinjaSells(true);
  for (const [name, eventType] of [['Winter Break Camp', 'Summer Camp'], ['PNO December', 'Other'], ['Kids Night Out', "Parents' Night Out"]]) {
    const made = (await api('POST', '/v1/events/admin', { ...goForm, name, eventType }, admin())).body.event;
    assert.deepEqual([made.slug, made.publicUrl], [null, ''], name);
    assert.equal((await publish(made.id)).status, 200);
    const saved = (await api('PATCH', `/v1/events/admin/${made.id}`, { ...goForm, name, eventType, capacity: 9 }, admin())).body.event;
    assert.deepEqual([saved.published, saved.slug, saved.publicUrl, await slugOf(made.id)], [true, null, '', null], name);
    // It has a link from before, and people may have it.
    const slug = `old-link-${made.id.slice(0, 8)}`;
    await pool.query('update events set slug = $2 where id = $1', [made.id, slug]);
    const again = (await api('PATCH', `/v1/events/admin/${made.id}`, { ...goForm, name, eventType, capacity: 8 }, admin())).body.event;
    assert.equal(again.publicUrl, '');
    assert.equal((await listed(made.id)).publicUrl, '');
    const row = await publicRow(made.id);
    assert.deepEqual([row.name, row.slug, row.publicUrl], [name, null, null], 'on the calendar, with no link');
    for (const res of [await api('GET', `/v1/public/events/${slug}`), await book(slug, { ...people, child: 'Casey', age: 9 }), await book(slug, { memberId: member }, token('guardian', { familyIds: [family] }))]) {
      assert.deepEqual([res.status, res.body.error.code], [409, 'book_on_goninja'], name);
      assert.match(res.body.error.message, /booked on goninja\.net/);
    }
    assert.deepEqual(await counts(made.id), { registered: 0, going: 0, waiting: 0 });
    await publish(made.id, false);
    assert.equal((await api('GET', `/v1/public/events/${slug}`)).status, 404, 'a draft says nothing about itself');
  }
});

test('a private lesson or a birthday party never opens here, and a published event cannot be turned into one', async () => {
  const form = { name: 'Open Gym', eventType: 'Party', locationId: 'waunakee', startsOn: SOON };
  const made = (await api('POST', '/v1/events/admin', form, admin())).body.event;
  await publish(made.id);
  for (const name of ['Casey Birthday Party', 'Private Lesson with Pat']) {
    const res = await api('PATCH', `/v1/events/admin/${made.id}`, { ...form, name }, admin());
    assert.deepEqual([res.status, res.body.error.code], [409, 'private_booking']);
    assert.match(res.body.error.message, /Change this event to a draft first\. Nothing was saved/);
  }
  assert.equal((await api('GET', `/v1/public/events/${made.slug}`)).body.event.name, 'Open Gym');
  // As a draft it can be, and then it cannot be published.
  await publish(made.id, false);
  assert.equal((await api('PATCH', `/v1/events/admin/${made.id}`, { ...form, name: 'Casey Birthday Party' }, admin())).status, 200);
  assert.equal((await publish(made.id)).body.error.code, 'private_booking');

  const teacher = (await pool.query(`insert into private_lesson_instructors (slug, display_name) values ('lee-sample', 'Lee Sample') returning id`)).rows[0].id;
  for (const [slug, over] of Object.entries({ 'old-birthday': { name: 'Casey Birthday Party', event_type: 'party' }, 'old-lesson': { name: 'Private Lesson with Pat' }, 'old-slot': { name: 'Lee at 4', instructor_id: teacher } })) {
    const event = await addEvent({ slug, ...over });
    for (const res of [await api('GET', `/v1/public/events/${slug}`), await book(slug, { ...people, child: 'Casey', age: 9 })]) {
      assert.deepEqual([res.status, res.body.error.code], [404, 'not_found'], slug);
      assert.doesNotMatch(JSON.stringify(res.body), /Casey|Pat|Lee/);
    }
    assert.equal(await publicRow(event.id), undefined, 'and it is not in the public list');
    assert.deepEqual(await counts(event.id), { registered: 0, going: 0, waiting: 0 });
  }
});

test('until an event is published its link follows the name and the day', async () => {
  const form = { name: 'Casey Sample Clinic', eventType: 'Clinic', locationId: 'waunakee', startsOn: SOON };
  const made = (await api('POST', '/v1/events/admin', form, admin())).body.event;
  const moved = { ...form, name: 'Spring Clinic', startsOn: inDays(37) };
  await api('PATCH', `/v1/events/admin/${made.id}`, moved, admin());
  const done = await publish(made.id);
  assert.equal(done.body.slug, `spring-clinic-${inDays(37)}`);
  await api('PATCH', `/v1/events/admin/${made.id}`, { ...moved, name: 'Fall Clinic' }, admin());
  assert.equal(await slugOf(made.id), done.body.slug, 'and from then on it stays');

  // Published before the Worker wrote that down: taking it back to a draft does.
  const older = await addEvent({ slug: 'shared-long-ago' });
  await publish(older.id, false);
  await api('PATCH', `/v1/events/admin/${older.id}`, moved, admin());
  assert.equal(await slugOf(older.id), 'shared-long-ago');
});

test('staff mark an event members only, and an edit that does not say keeps it', async () => {
  const form = { name: 'Team Practice', eventType: 'Other', locationId: 'waunakee', startsOn: SOON, memberPriceCents: 0, nonMemberPriceCents: 0 };
  const made = (await api('POST', '/v1/events/admin', { ...form, audience: 'members' }, admin())).body.event;
  assert.equal(made.audience, 'members');
  await api('PATCH', `/v1/events/admin/${made.id}`, { ...form, capacity: 5 }, admin());
  await publish(made.id);
  assert.deepEqual([(await listed(made.id)).audience, (await listed(made.id)).membersOnly], ['members', true]);
  assert.equal((await book(made.slug, { ...people, child: 'Casey', age: 9 })).body.error.code, 'members_only');
  await api('PATCH', `/v1/events/admin/${made.id}`, { ...form, audience: 'public' }, admin());
  assert.equal((await book(made.slug, { ...people, child: 'Casey', age: 9 })).status, 201);
  assert.equal((await api('PATCH', `/v1/events/admin/${made.id}`, { ...form, audience: 'staff' }, admin())).body.error.code, 'bad_audience');
});

test('a members event or a belt test turns every guest away, also one who types a student id', async () => {
  for (const [slug, over] of Object.entries({
    'gate-members': { audience: 'members' }, 'gate-type': { event_type: 'belt_test' }, 'gate-rank': { rank_advancement: true }, 'gate-name': { name: 'Spring Belt Test' },
    'gate-testing': { name: 'Testing Cycle 1' }, 'gate-midterm': { name: 'Black Belt Midterm' }, 'gate-rank-test': { name: 'Rank Test' }, 'gate-number': { name: 'Test 4' },
  })) {
    const event = await addEvent({ slug, ...over });
    for (const body of [{ ...people, child: 'Casey', age: 9 }, { ...people, children: KIDS }, { memberId: member }]) {
      const res = await book(slug, body);
      assert.deepEqual([res.status, res.body.error.code], [403, 'members_only'], slug);
      assert.match(res.body.error.message, /Sign in to the member app/);
    }
    const stranger = await book(slug, { memberId: member }, token('guardian', { familyIds: ['00000000-0000-4000-8000-0000000000ff'] }));
    assert.equal(stranger.body.error.code, 'members_only', 'someone else’s login is not enough');
    assert.deepEqual(await counts(event.id), { registered: 0, going: 0, waiting: 0 });
  }
  assert.equal((await book('gate-members', { memberId: member }, token('guardian', { familyIds: [family] }))).status, 201, 'the student’s own parent, signed in');
});

test('a name that only sounds like a test is still open to guests', async () => {
  for (const [slug, name] of [['open-contest', 'Contest 5'], ['open-latest', 'The Latest 3 Moves'], ['open-terms', 'Midwinter Party']]) {
    await addEvent({ slug, name });
    assert.equal((await book(slug, { ...people, child: 'Casey', age: 9 })).status, 201, name);
  }
});

test('a canceled event says so, and an unknown link is never a made-up event', async () => {
  await addEvent({ slug: 'called-off', cancelled_at: new Date() });
  for (const res of [await api('GET', '/v1/public/events/called-off'), await book('called-off', { ...people, child: 'Casey', age: 9 })]) {
    assert.deepEqual([res.status, res.body.error.code, res.body.error.message], [409, 'cancelled', 'This event was canceled.']);
  }
  // A slug from the practice events. Those are only for a page with no database.
  for (const slug of ['parents-night-out-2026-12-04', 'summer-camp-2027-06-14', 'nothing-here']) {
    assert.equal((await api('GET', `/v1/public/events/${slug}`)).status, 404, slug);
    assert.equal((await book(slug, { guardianName: 'Kim Sample', childName: 'Casey Sample', childAge: '9', email: 'kim@example.test', waiverAccepted: true })).status, 404, slug);
  }
});

test('several children on a free event: a spot each, all of them or none, and pressing twice changes nothing', async () => {
  const event = await addEvent({ slug: 'free-night', capacity: 4 });
  assert.equal((await api('GET', '/v1/public/events/free-night')).body.event.maxChildren, 6);
  const two = await Promise.all([1, 2].map(() => book('free-night', { ...people, children: KIDS.slice(0, 2) })));
  assert.deepEqual(two.map(res => res.status), [201, 201]);
  assert.deepEqual(two[0].body.booking.children.map((child: any) => [child.name, child.status]), [['Casey Sample', 'registered'], ['Drew Sample', 'registered']]);
  assert.deepEqual(two.map(res => res.body.booking.already === true).sort(), [false, true]);
  assert.deepEqual(await counts(event.id), { registered: 2, going: 2, waiting: 0 });
  assert.deepEqual((await pool.query(`select l.child_name, l.child_age, l.guardian_name from leads l join event_registrations r on r.lead_id = l.id where r.event_id = $1 order by 1`, [event.id])).rows,
    [{ child_name: 'Casey Sample', child_age: '9', guardian_name: 'Kim Sample' }, { child_name: 'Drew Sample', child_age: '6', guardian_name: 'Kim Sample' }]);

  // One is there already, so only the new one takes a spot.
  const third = await book('free-night', { ...people, children: [KIDS[0], KIDS[2]] });
  assert.deepEqual(third.body.booking.children.map((child: any) => child.already), [true, false]);
  assert.equal(third.body.booking.already, undefined);
  assert.deepEqual(await counts(event.id), { registered: 3, going: 3, waiting: 0 });

  // One spot for two: nobody is split up, and nothing is saved.
  const lee = { name: 'Lee Sample', email: 'lee@example.test', children: [{ name: 'Bay Sample', age: 8 }, { name: 'Sky Sample', age: 5 }] };
  const short = await book('free-night', lee);
  assert.deepEqual([short.status, short.body.error.code], [409, 'event_full']);
  assert.match(short.body.error.message, /Only 1 spot is left, and you picked 2 children\. Nothing was booked/);
  assert.deepEqual(await counts(event.id), { registered: 3, going: 3, waiting: 0 });
  // They can wait together, and move up together when there is room.
  assert.equal((await book('free-night', { ...lee, waitlist: true })).body.booking.status, 'waitlisted');
  assert.deepEqual(await counts(event.id), { registered: 3, going: 3, waiting: 2 });
  await pool.query('update events set capacity = 5 where id = $1', [event.id]);
  assert.equal((await book('free-night', { ...lee, waitlist: true })).body.error.code, 'spots_open');
  assert.equal((await book('free-night', lee)).body.booking.status, 'registered');
  assert.deepEqual(await counts(event.id), { registered: 5, going: 5, waiting: 0 });
});

test('one child, one spot: a parent’s name typed another way, and a guest staff added first', async () => {
  const event = await addEvent({ slug: 'one-spot', capacity: 5 });
  const casey = { child: 'Casey Sample', age: 9, email: 'kim@example.test' };
  assert.equal((await book('one-spot', { ...casey, name: 'Kim Sample' })).status, 201);
  const again = await book('one-spot', { ...casey, name: 'Kimberly Sample' });
  assert.deepEqual([again.status, again.body.booking.already], [201, true]);
  assert.deepEqual(await counts(event.id), { registered: 1, going: 1, waiting: 0 });

  const added = await api('POST', `/v1/events/${event.id}/register`, { guest: { name: 'Drew Sample', email: 'kim@example.test' } }, admin());
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const both = await book('one-spot', { ...people, children: KIDS });
  assert.deepEqual(both.body.booking.children.map((child: any) => child.already), [true, true, false]);
  assert.deepEqual(await counts(event.id), { registered: 3, going: 3, waiting: 0 });
  // Another family's child with the same name is another child.
  assert.equal((await book('one-spot', { ...casey, name: 'Lee Sample', email: 'lee@example.test' })).body.booking.already, undefined);
  assert.deepEqual(await counts(event.id), { registered: 4, going: 4, waiting: 0 });
});

test('two families at once never go past the last spots', async () => {
  const event = await addEvent({ slug: 'race-night', capacity: 3 });
  const both = await Promise.all(['one', 'two'].map(who => book('race-night', { name: 'Pat Sample', email: `${who}@example.test`, children: KIDS.slice(0, 2) })));
  assert.deepEqual(both.map(res => res.status).sort(), [201, 409]);
  assert.deepEqual(await counts(event.id), { registered: 2, going: 2, waiting: 0 });
});

test('a list of children that is not right saves nothing', async () => {
  const event = await addEvent({ slug: 'strict-night' });
  const seven = Array.from({ length: 7 }, (_, i) => ({ name: `Child ${'abcdefg'[i]}`, age: 8 }));
  for (const [children, code] of [[seven, 'too_many_children'], [[], 'bad_children'], [[KIDS[0], { name: 'Drew' }], 'bad_children'], [[KIDS[0], KIDS[0]], 'same_child'], [[null], 'bad_children']] as const) {
    assert.deepEqual([(await book('strict-night', { ...people, children })).body.error.code], [code]);
  }
  assert.deepEqual(await counts(event.id), { registered: 0, going: 0, waiting: 0 });
  assert.equal((await book('strict-night', { ...people, children: seven.slice(0, 6) })).body.booking.children.length, 6);
});

test('251 gives every coming event its own link once, leaves out the ones with their own page, and can be taken back', async () => {
  await pool.query('delete from event_registrations');
  await pool.query('delete from events');
  await pool.query(`delete from audit_log where action = 'event_link_added'`);
  const add = async (over: Record<string, unknown>) => (await addEvent({ slug: null, ...over })).id;
  const gets: Record<string, string> = {
    [await add({ name: 'Spring Clinic' })]: `spring-clinic-${SOON}`,
    [await add({ name: 'Taken Name', slug: `kept-link` })]: 'kept-link',
    [await add({ name: "Kids' “Big” Day / 2027!!", published: false })]: `kids-big-day-2027-${SOON}`,
    [await add({ name: '!!!' })]: `event-${SOON}`,
    [await add({ name: 'Phone-free Friday', starts_on: inDays(31) })]: `event-${inDays(31)}`,
    [await add({ name: 'A very long event name that goes on and on past the end of it' })]: `a-very-long-event-name-that-goes-on-and-on-past-${SOON}`,
    [await add({ name: 'Already going', starts_on: inDays(-2), ends_on: inDays(2) })]: `already-going-${inDays(-2)}`,
    [await add({ name: 'Ninja Race', location_id: 'goninjaV' })]: `ninja-race-${SOON}`,
    [await add({ name: 'LVLUP Camp', event_type: 'camp', location_id: 'verona' })]: `lvlup-camp-${SOON}`,
    [await add({ name: 'Everywhere Party', location_id: null })]: `everywhere-party-${SOON}`,
  };
  const teacher = (await pool.query(`insert into private_lesson_instructors (slug, display_name) values ('pat-sample', 'Pat Sample') returning id`)).rows[0].id;
  const none = await Promise.all([
    { name: 'Yesterday', starts_on: inDays(-1) }, { name: 'Off', cancelled_at: new Date() }, { name: 'Private Lesson - Open' }, { name: 'Slot', instructor_id: teacher },
    { name: 'Casey turns 9 Birthday' }, { name: 'Team Only', audience: 'members' }, { name: 'Spring Test', event_type: 'belt_test' }, { name: 'Moving Up', rank_advancement: true },
    { name: 'Belt Testing' }, { name: 'Summer Week 1', event_type: 'camp', location_id: 'goninjaW' }, { name: 'PNO', event_type: 'pno', location_id: 'goninjaV' },
    { name: 'No-School Day', location_id: 'goninjaW', brand: 'lvlup' }, { name: 'Parents’ Night Out', location_id: 'goninjaV', brand: 'lvlup' }, { name: 'Winter Camp', location_id: 'goninjaW' },
    { name: 'Friday Fun', event_type: 'parents_night_out', location_id: 'goninjaW' }, { name: 'PNO December', location_id: 'goninjaW' }, { name: 'Kids Night Out', location_id: 'goninjaV' },
    { name: 'Testing Cycle 1' }, { name: 'Black Belt Midterm' }, { name: 'Rank Test' }, { name: 'Test 4' },
  ].map(add));
  const twins = [await add({ name: 'Open Mat' }), await add({ name: 'Open Mat' }), await add({ name: 'open mat!' })];

  await pool.query(sql('251_event_links_backfill.sql'));
  const now = async () => (await pool.query('select id, slug from events order by id')).rows;
  const first = await now();
  const got = new Map(first.map((row: any) => [row.id, row.slug]));
  for (const [id, slug] of Object.entries(gets)) assert.equal(got.get(id), slug);
  for (const id of none) assert.equal(got.get(id), null, (await pool.query('select name from events where id = $1', [id])).rows[0].name);
  assert.deepEqual(twins.map(id => got.get(id)).sort(), [`open-mat-${SOON}`, `open-mat-${SOON}-2`, `open-mat-${SOON}-3`]);
  // The same names get the same links from the Worker.
  const again = await addEvent({ name: "Kids' “Big” Day / 2027!!", published: false });
  assert.equal((await publish(again.id)).body.slug, `kids-big-day-2027-${SOON}-2`);
  await pool.query('delete from events where id = $1', [again.id]);

  await pool.query(sql('251_event_links_backfill.sql'));
  assert.deepEqual(await now(), first, 'running it again changes nothing');
  const wrote = (await pool.query(`select count(*)::int as n from audit_log where action = 'event_link_added'`)).rows[0].n;
  assert.equal(wrote, 12);

  await pool.query(sql('undo/251_event_links_backfill.sql'));
  assert.deepEqual((await now()).filter((row: any) => row.slug).map((row: any) => row.slug), ['kept-link']);
  await pool.query(sql('251_event_links_backfill.sql'));
  assert.deepEqual(await now(), first, 'and it can be run after being taken back');
});
