/**
 * One side of the CRM at a time: Today, leads, classes, events and messages. Real Postgres,
 * invented people. LVLUP people are all named Birchwood and Go Ninja people Rivers, so a name of
 * the wrong side is easy to find in an answer. Nothing is sent.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { SIDE_LOCATIONS } from '../src/brand-side.ts';
import { handleComms } from '../src/comms-routes.ts';
import { handleConversations } from '../src/conversations.ts';
import { chicagoToday } from '../src/dates.ts';
import { handleDeskLive } from '../src/desk-live.ts';
import { migrate } from '../src/migrate.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { handleTwilioInbound } from '../src/sms-inbound.ts';
import { listContacts } from '../src/profiles.ts';
import { staffMe } from '../src/staff-me.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const ENV = { TWILIO_AUTH_TOKEN: 'test-token', TWILIO_MESSAGING_SERVICE_LVLUP: 'MGlvlup', TWILIO_MESSAGING_SERVICE_GONINJA: 'MGninja' } as Record<string, string>;
const TODAY = chicagoToday();
const LVLUP_MOM = '+16085550111';
const NINJA_MOM = '+16085550112';
/** One child at each brand. */
const BOTH_MOM = '+16085550113';
const NEW_LVLUP = '+16085550114';
const NEW_NINJA = '+16085550115';
/** Wrote to both numbers, and is at no school yet. */
const NEW_BOTH = '+16085550116';

let pool: pg.Pool;
let sms = 0;
const base = { familyIds: [], memberId: null, canFinance: false, exp: 9_999_999_999 };
const owner: Actor = { ...base, role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true };
const staff = (...locationIds: string[]): Actor => ({ ...base, role: 'staff', email: 'desk@example.test', locationIds });
const everySchool = staff(...SIDE_LOCATIONS.lvlup, ...SIDE_LOCATIONS.goninja);

async function text(from: string, body: string, service: 'MGlvlup' | 'MGninja') {
  const params: Record<string, string> = { From: from, Body: body, MessageSid: 'SM' + (sms += 1), MessagingServiceSid: service };
  const url = 'https://api.example.test/v1/webhooks/twilio-inbound';
  const signature = createHmac('sha1', ENV.TWILIO_AUTH_TOKEN).update(url + Object.keys(params).sort().map(key => key + params[key]).join('')).digest('base64');
  await handleTwilioInbound({ method: 'POST', parts: ['v1', 'webhooks', 'twilio-inbound'], rawBody: new URLSearchParams(params).toString(), requestUrl: url, signature, env: ENV, pool });
}

async function call(path: string, actor: Actor, body?: Record<string, unknown>): Promise<Record<string, any>> {
  const url = new URL('https://x.test/v1/' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  const input = { method: body ? 'POST' : 'GET', parts, search: url.searchParams, actor, body: body || {} };
  const res = parts[2] === 'conversations'
    ? await handleConversations({ ...input, env: {}, pool: pool as unknown as Sql })
    : parts[1] === 'messages'
      ? await handleComms({ ...input, pool, env: {} as NodeJS.ProcessEnv })
      : await handleDeskLive({ ...input, pool: pool as unknown as SqlPool });
  return res!.body as Record<string, any>;
}
const refused = (status: number, code: string) => (err: any) => { assert.deepEqual([err.status, err.code], [status, code]); return true; };

const LISTS = ['desk/today', 'desk/leads', 'desk/events', 'schedule/sessions', 'messages/threads', 'messages/history', 'messages/conversations'];
const NOT_ON = {
  goninja: /Birchwood|"(waunakee|verona|eastmad|deforest)"|LVLUP/,
  lvlup: /Rivers|"goninja|Go Ninja/,
};

async function family(last: string, phone: string, students: [string, string][]) {
  const id = (await pool.query(`insert into families (display_name) values ($1) returning id`, [last + ' family'])).rows[0].id;
  const g = (await pool.query(`insert into guardians (email, first_name, last_name, phone, relationship) values ($1, 'Pat', $2, $3, 'Mom') returning id`, [randomUUID() + '@example.test', last, phone])).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, g]);
  for (const [first, school] of students) {
    const lastName = school.startsWith('goninja') ? 'Rivers' : 'Birchwood';
    const member = (await pool.query(`insert into members (family_id, location_id, first_name, last_name) values ($1, $2, $3, $4) returning id`, [id, school, first, lastName])).rows[0].id;
    const planId = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ($1, $2, 'taekwondo', 4000, 'monthly') returning id`, [school, 'Plan ' + lastName])).rows[0].id;
    const plan = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on)
      values ($1, $2, $3, 'active', $4::date, $4::date) returning id`, [id, school, planId, TODAY])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [plan, member]);
    await pool.query(`insert into imported_checkins (location_id, gymdesk_ref, gymdesk_member_id, member_id, checkin_on, class_name) values ($1, $2, $2, $3, $4, $5)`, [school, first, member, TODAY, 'Class ' + lastName]);
  }
  return id as string;
}

before(async () => {
  bootstrapDatabase('crm_brand_side_lists');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_brand_side_lists' });
  await migrate(pool);
  const lvlup = await family('Birchwood', LVLUP_MOM, [['Lou', 'waunakee'], ['Liv', 'verona']]);
  const ninja = await family('Rivers', NINJA_MOM, [['Nat', 'goninjaW'], ['Nia', 'goninjaV']]);
  await family('Alder', BOTH_MOM, [['Lee', 'waunakee'], ['Noa', 'goninjaW']]);
  for (const [school, last] of [['waunakee', 'Birchwood'], ['verona', 'Birchwood'], ['goninjaW', 'Rivers'], ['goninjaV', 'Rivers']]) {
    await pool.query(`insert into leads (location_id, guardian_name, child_name, last_name) values ($1, $2, 'Kid', $2)`, [school, last]);
    await pool.query(`insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status)
      values ($1, 'Class ' || $2::text, ($3 || ' 17:00 America/Chicago')::timestamptz, ($3 || ' 17:50 America/Chicago')::timestamptz, 20, 'scheduled')`, [school, last, TODAY]);
  }
  const event = (name: string, loc: string | null, brand: string | null, all: boolean) => pool.query(
    `insert into events (name, slug, event_type, location_id, brand, all_schools, starts_on, published) values ($1::text, $5, 'other', $2, $3, $4, current_date + 30, true)`,
    [name, loc, brand, all, randomUUID()]);
  await event('One Birchwood', 'waunakee', 'lvlup', false);
  await event('All Birchwood', null, 'lvlup', true);
  await event('Host Birchwood', 'verona', 'lvlup', true);
  await event('One Rivers', 'goninjaW', 'goninja', false);
  await event('Other Rivers', 'goninjaV', 'goninja', false);
  await event('All Rivers', null, 'goninja', true);
  await event('No brand', null, null, true);
  const thread = (id: string, school: string, last: string, unread: number) => pool.query(
    `insert into message_threads (family_id, location_id, subject, staff_unread_count) values ($1, $2, 'About ' || $3::text, $4)`, [id, school, last, unread]);
  await thread(lvlup, 'waunakee', 'Birchwood', 2);
  await thread(ninja, 'goninjaW', 'Rivers', 1);

  await text(LVLUP_MOM, 'Birchwood is late', 'MGlvlup');
  await text(NINJA_MOM, 'Rivers is late', 'MGninja');
  await text(BOTH_MOM, 'Party for Rivers?', 'MGninja');
  await text(NEW_LVLUP, 'Birchwood trial?', 'MGlvlup');
  await text(NEW_NINJA, 'Rivers camp?', 'MGninja');
  await text(NEW_BOTH, 'Rivers party?', 'MGninja');
  await text(NEW_BOTH, 'Birchwood class?', 'MGlvlup');
  await pool.query(`insert into inbound_messages (channel, from_address, body) values ('email', 'new@example.test', 'Nobody knows which brand')`);
  await pool.query(`insert into outbound_message_log (kind, channel, idempotency_key, status, payload, preview, location_id)
    values ('broadcast', 'sms', 'staff-message:x:1', 'sent', jsonb_build_object('to', $1::text, 'text', 'Which Birchwood class?'), 'x', null)`, [NEW_BOTH]);
});
after(() => pool.end());

const where = (rows: any[]) => [...new Set(rows.map(row => row.locationId ?? row.location_id ?? null))].sort();
/** The events made above. The migrations bring a few sample ones. */
const events = (body: Record<string, any>) => body.events.map((row: any) => row.name).filter((name: string) => /Birchwood|Rivers|No brand/.test(name)).sort();
const bodies = (rows: any[]) => rows.map(row => String(row.body ?? row.preview).split(/\s+\[/)[0]).sort();

test('no list on one side has a name, a school, an event or a message of the other', async () => {
  for (const actor of [owner, everySchool]) {
    for (const side of ['goninja', 'lvlup'] as const) {
      for (const list of LISTS) {
        const seen = JSON.stringify(await call(`${list}?side=${side}`, actor)).replace(/\[Sent to the (LVLUP|Go Ninja) number\.\]/g, '$1');
        assert.doesNotMatch(seen, NOT_ON[side], `${list} on ${side}`);
        assert.match(seen, side === 'goninja' ? /goninjaW/ : /waunakee/, `${list} on ${side} is not empty`);
      }
    }
  }
});

test('Today counts one side only, or one location of it', async () => {
  const today = (query: string) => call(`desk/today?${query}`, owner);
  const [all, ninja, lvlup, one] = [await today(''), await today('side=goninja'), await today('side=lvlup'), await today('side=goninja&locationId=goninjaV')];
  const counts = (body: any) => [body.headcount, body.leads, body.classesToday, body.schools.map((row: any) => row.locationId)];
  assert.deepEqual(counts(ninja), [3, 2, 2, ['goninjaV', 'goninjaW']]);
  assert.deepEqual(counts(lvlup), [3, 2, 2, ['verona', 'waunakee']]);
  assert.deepEqual(counts(one), [1, 1, 1, ['goninjaV']]);
  assert.deepEqual(counts(all).slice(0, 3), [6, 4, 4]);
  assert.equal((await call('desk/leads?side=goninja', owner)).total, 2);
  // Extra Go Ninja series sit on that side only. LVLUP months stay as they were.
  assert.equal(ninja.months.length, 12);
  assert.equal(typeof ninja.months[0].afterSchoolKids, 'number');
  assert.equal(typeof ninja.months[0].parties, 'number');
  assert.equal('afterSchoolKids' in lvlup.months[0], false);
  assert.equal('parties' in lvlup.months[0], false);
  assert.equal('afterSchoolKids' in all.months[0], false);
  assert.equal('afterSchoolKids' in one.months[0], false, 'Verona has no After School');
  assert.equal(typeof one.months[0].parties, 'number');
});

test('Go Ninja Today sends money only where the login has payments, and an LVLUP login gets nothing of Go Ninja', async () => {
  const paid: Actor = { ...staff('goninjaW', 'goninjaV'), email: 'paid@example.test', access: { revenue: true, billing: true, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false } };
  const onePay: Actor = { ...paid, email: 'one@example.test', moneySchools: ['goninjaW'] };
  const none: Actor = { ...paid, email: 'none@example.test', moneySchools: [] };
  const both = await call('desk/today?side=goninja', paid);
  assert.equal(typeof both.revenueCents, 'number');
  assert.equal(typeof both.months[0].revenueCents, 'number');
  const only = await call('desk/today?side=goninja', onePay);
  assert.deepEqual(only.revenueSchools, ['goninjaW']);
  const hidden = await call('desk/today?side=goninja', none);
  assert.equal(hidden.revenueCents, null);
  assert.equal(hidden.collected, null);
  assert.equal('revenueCents' in hidden.months[0], false);
  assert.equal('collected' in hidden.months[0], false);
  assert.equal(JSON.stringify(hidden).includes('revenueCents":0'), false);
  await assert.rejects(call('desk/today?side=goninja', staff('waunakee', 'verona')), refused(404, 'not_found'));
  const lvlup = await call('desk/today?side=lvlup', owner);
  const again = await call('desk/today?side=lvlup', owner);
  assert.deepEqual(Object.keys(lvlup.months[0]).sort(), Object.keys(again.months[0]).sort());
  assert.equal('afterSchoolKids' in lvlup.months[0], false);
});

test('a Go Ninja login that can open a family with an LVLUP child already sees that family\'s contacts; naming does not add a school', async () => {
  const familyId = (await pool.query(`select id from families where display_name = 'Alder family'`)).rows[0].id;
  const ninja = staff('goninjaW');
  const before = await listContacts(pool as unknown as Sql, ninja, familyId);
  assert.equal(before.status, 200);
  await pool.query(`insert into crm_sides (open_to, also_logins) values ('owners', array['desk@example.test']) on conflict (only_row) do update set open_to = 'owners', also_logins = array['desk@example.test']`);
  const after = await listContacts(pool as unknown as Sql, { ...ninja, emailVerified: true }, familyId);
  assert.deepEqual(after.body, before.body);
  await pool.query('delete from crm_sides');
});

test('an event for every school shows on the side of its brand', async () => {
  assert.deepEqual(events(await call('desk/events?side=goninja', owner)), ['All Rivers', 'One Rivers', 'Other Rivers']);
  assert.deepEqual(events(await call('desk/events?side=goninja&locationId=goninjaW', owner)), ['All Rivers', 'One Rivers']);
  assert.deepEqual(events(await call('desk/events?side=lvlup', owner)), ['All Birchwood', 'Host Birchwood', 'One Birchwood']);
  // As before with no side: every event for every school, whatever location was asked.
  assert.deepEqual(events(await call('desk/events?locationId=goninjaW', owner)), ['All Birchwood', 'All Rivers', 'Host Birchwood', 'No brand', 'One Rivers']);
  assert.equal(events(await call('desk/events', owner)).length, 7);
});

test('a side a login does not have gives nothing, and a wrong side is said in words', async () => {
  for (const list of [...LISTS, 'messages/unread']) {
    await assert.rejects(call(`${list}?side=goninja`, staff('waunakee', 'verona')), refused(404, 'not_found'), list);
    await assert.rejects(call(`${list}?side=lvlup`, staff('goninjaW')), refused(404, 'not_found'), list);
    await assert.rejects(call(`${list}?side=goninja&locationId=goninjaV`, staff('goninjaW')), refused(404, 'not_found'), list);
    await assert.rejects(call(`${list}?side=goninja&locationId=waunakee`, owner), refused(400, 'bad_side'), list);
    await assert.rejects(call(`${list}?side=both`, owner), refused(400, 'bad_side'), list);
    await assert.rejects(call(`${list}?side=`, owner), refused(400, 'bad_side'), list);
  }
  // A login of both brands sees on a side only its own schools there.
  const mixed = staff('verona', 'goninjaV');
  for (const list of ['desk/leads', 'schedule/sessions']) {
    const body = await call(`${list}?side=goninja`, mixed);
    assert.deepEqual(where(body.leads || body.sessions), ['goninjaV'], list);
  }
  assert.deepEqual(where((await call('messages/threads?side=lvlup', staff('waunakee', 'goninjaW'))).threads), ['waunakee']);
});

test('a text with no school shows on the side of the number it was sent to', async () => {
  const list = async (query: string, actor = owner) => (await call(`messages/conversations?${query}`, actor)).conversations as any[];
  const mine = (rows: any[], address: string) => rows.filter(row => row.address === address).map(row => [row.locationId, row.preview.split(' [')[0], row.unread, row.lastFrom]);

  const [ninja, lvlup, both] = [await list('side=goninja'), await list('side=lvlup'), await list('')];
  assert.deepEqual(mine(ninja, NEW_NINJA), [[null, 'Rivers camp?', 1, 'them']]);
  assert.deepEqual(mine(lvlup, NEW_NINJA), []);
  assert.deepEqual(mine(ninja, NEW_BOTH), [[null, 'Rivers party?', 1, 'them']]);
  assert.deepEqual(mine(lvlup, NEW_BOTH), [[null, 'Birchwood class?', 1, 'them']]);
  assert.equal(mine(both, NEW_BOTH)[0][2], 2, 'Both shows them as one conversation, as before');
  // An email with no school says no brand, so it is only in Both.
  assert.deepEqual([ninja, lvlup, both].map(rows => mine(rows, 'new@example.test').length), [0, 0, 1]);
  // One school asked for: only what is filed there.
  assert.deepEqual(where(await list('side=goninja&locationId=goninjaW')), ['goninjaW']);
  // A login that may not see texts with no school does not get them from a side either.
  assert.ok(!where(await list('side=goninja', staff('goninjaW', 'goninjaV'))).includes(null));
  assert.ok(where(await list('side=goninja', everySchool)).includes(null));

  const history = async (query: string) => (await call(`messages/history?${query}`, owner)).items as any[];
  assert.deepEqual(bodies(await history('side=goninja')), ['Party for Rivers?', 'Rivers camp?', 'Rivers is late', 'Rivers party?']);
  assert.ok(!where(await history('side=goninja&locationId=goninjaW')).includes(null));
  assert.ok(!where(await history('side=lvlup')).some(id => String(id).startsWith('goninja')));
  assert.ok((await history('side=lvlup')).every(row => row.direction === 'received'), 'a sent message with no school is only in Both');
  assert.equal((await history('')).length, 9);
});

test('a parent with a child at each brand: the Go Ninja side does not name the LVLUP student', async () => {
  const row = (await call('messages/conversations?side=goninja', owner)).conversations.find((item: any) => item.address === BOTH_MOM);
  assert.deepEqual([row.locationId, row.name, row.student], ['goninjaW', 'Pat Alder', 'Noa Rivers']);
  assert.equal((await call('messages/conversations?side=lvlup', owner)).conversations.some((item: any) => item.address === BOTH_MOM), false);
});

test('one conversation opens only on its own side, with only that side’s texts', async () => {
  const find = async (query: string, address: string) => (await call(`messages/conversations?${query}`, owner)).conversations.find((row: any) => row.address === address)?.id;
  const ninja = await find('side=goninja', NEW_BOTH);
  const lvlup = await find('side=lvlup', NEW_BOTH);
  const open = async (id: string, query: string) => bodies((await call(`messages/conversations/${id}?${query}`, owner)).messages);
  assert.deepEqual(await open(ninja, 'side=goninja'), ['Rivers party?']);
  assert.deepEqual(await open(lvlup, 'side=lvlup'), ['Birchwood class?']);
  assert.deepEqual(await open(ninja, ''), ['Birchwood class?', 'Rivers party?', 'Which Birchwood class?']);
  await assert.rejects(open(ninja, 'side=lvlup'), refused(404, 'not_found'));
  await assert.rejects(open(ninja, 'side=goninja&locationId=goninjaW'), refused(404, 'not_found'));
  const filed = await find('', NINJA_MOM);
  assert.deepEqual(await open(filed, 'side=goninja'), ['Rivers is late']);
  await assert.rejects(open(filed, 'side=lvlup'), refused(404, 'not_found'));
  await assert.rejects(open(filed, 'side=goninja&locationId=goninjaV'), refused(404, 'not_found'));
  await assert.rejects(call(`messages/conversations/${ninja}?side=goninja`, staff('goninjaW')), refused(404, 'not_found'));
});

test('unread has a number for each side, and reading on one side leaves the other unread', async () => {
  const unread = (query: string, actor = owner) => call(`messages/unread${query}`, actor);
  // LVLUP: a thread with 2, a parent, a new person, and a new person who wrote to both. Go Ninja: the same, with 1 and one parent more.
  assert.deepEqual(await unread('?side=goninja'), { count: 5, side: 'staff', sides: { lvlup: 5, goninja: 5, both: 11 } });
  assert.deepEqual(await unread('?side=lvlup'), { count: 5, side: 'staff', sides: { lvlup: 5, goninja: 5, both: 11 } });
  assert.deepEqual(await unread(''), { count: 11, side: 'staff' }, 'the same answer as before');
  assert.equal((await unread('?side=goninja&locationId=goninjaW')).count, 3);
  assert.equal((await unread('?side=goninja&locationId=goninjaV')).count, 0);
  assert.deepEqual(await unread('?side=goninja', staff('goninjaW')), { count: 3, side: 'staff', sides: { lvlup: 0, goninja: 3, both: 3 } });

  const id = (await call('messages/conversations?side=goninja', owner)).conversations.find((row: any) => row.address === NEW_BOTH).id;
  await assert.rejects(call(`messages/conversations/${id}/read`, owner, { side: 'lvlup' }), refused(404, 'not_found'));
  await assert.rejects(call(`messages/conversations/${id}/read`, owner, { side: 'both' }), refused(400, 'bad_side'));
  assert.equal((await unread('')).count, 11, 'a refused one changes nothing');
  assert.deepEqual(await call(`messages/conversations/${id}/read`, owner, { side: 'goninja' }), { read: true });
  assert.deepEqual((await unread('?side=goninja')).sides, { lvlup: 5, goninja: 4, both: 10 });
  assert.deepEqual(await call(`messages/conversations/${id}/read`, owner, {}), { read: true });
  assert.deepEqual((await unread('?side=goninja')).sides, { lvlup: 4, goninja: 4, both: 9 });
});

test('choosing a Go Ninja location leaves the text to the LVLUP number waiting on its own side', async () => {
  const id = (await call('messages/conversations?side=goninja', owner)).conversations.find((row: any) => row.address === NEW_BOTH).id;
  assert.deepEqual(await call(`messages/conversations/${id}/school`, owner, { locationId: 'goninjaV' }), { locationId: 'goninjaV', waiting: 1 });
  const rows = async (side: string) => (await call(`messages/conversations?side=${side}`, owner)).conversations.filter((row: any) => row.address === NEW_BOTH);
  assert.deepEqual((await rows('goninja')).map((row: any) => row.locationId), ['goninjaV']);
  assert.deepEqual((await rows('lvlup')).map((row: any) => row.locationId), [null]);
});

test('a family login is not asked about sides', async () => {
  const id = (await pool.query(`select id from families where display_name = 'Rivers family'`)).rows[0].id;
  const email = (await pool.query(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [id])).rows[0].email;
  const parent: Actor = { ...base, role: 'guardian', email, locationIds: [], familyIds: [id] };
  assert.deepEqual(await call('messages/unread?side=goninja', parent), { count: 0, side: 'family' });
  assert.equal((await call('messages/threads?side=lvlup', parent)).threads.length, 1);
  await assert.rejects(call('messages/conversations?side=goninja', parent), refused(404, 'not_found'));
  await assert.rejects(call('desk/today?side=goninja', parent), refused(403, 'forbidden'));
});

test('who am I: the same answer as before until the sides are on for this login', async () => {
  const me = async (actor: Actor) => (await staffMe(pool as unknown as SqlPool, actor)).body;
  const logins = [owner, everySchool, staff('goninjaW'), staff('waunakee')];
  const was = [];
  for (const actor of logins) was.push(JSON.stringify(await me(actor)));
  // Release 3's answer, letter for letter: nothing of the sides is in it.
  assert.equal(was[0], '{"email":"owner@example.test","name":"","firstName":"Owner","role":"admin","locationIds":[],"homeLocationId":null,"allSchools":true,"canFinance":true,"canEnroll":true,"access":null,"canTakeCash":true,"canCancelClass":true,"freeClassSchools":[],"moneySchools":null}');
  const set = (value: string) => pool.query(`insert into crm_sides (open_to) values ($1) on conflict (only_row) do update set open_to = excluded.open_to`, [value]);
  await set('off');
  for (const [i, actor] of logins.entries()) assert.equal(JSON.stringify(await me(actor)), was[i]);
  await set('owners');
  assert.deepEqual((await me(owner)).sides?.list, ['both', 'lvlup', 'goninja']);
  for (const i of [1, 2, 3]) assert.equal(JSON.stringify(await me(logins[i])), was[i]);
  await set('staff');
  assert.deepEqual((await me(logins[2])).sides, { list: ['goninja'], start: 'goninja', goninja: ['goninjaW'], lvlup: [], afterSchool: ['goninjaW'], camps: [] });
  assert.equal(JSON.stringify(await me(logins[3])), was[3]);
  await pool.query('drop table crm_sides');
  for (const [i, actor] of logins.entries()) assert.equal(JSON.stringify(await me(actor)), was[i]);
});
