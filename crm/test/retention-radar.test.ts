/**
 * Retention Radar: quiet students, new-member drop-off, hold returns, snooze,
 * dismiss, notes, and gated check-in messages. Synthetic names only.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';
import { chicagoToday } from '../src/dates.ts';
import {
  addDays,
  classifyRadar,
  DEFAULT_THRESHOLDS,
  isRetentionRadarPath,
  radarTemplate,
} from '../src/retention-radar.ts';

await import('../ui/retention-radar.js');

const root = dirname(fileURLToPath(import.meta.url));
const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_retention_radar';
const SECRET = 'dev-only-secret';
process.env.CRM_TOKEN_SECRET = SECRET;
process.env.AUTHORIZENET_MODE = 'sandbox';
process.env.EMAIL_DELIVERY_ENABLED = '0';
process.env.SMS_DELIVERY_ENABLED = '0';
process.env.OUTBOUND_MODE = 'test';

let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

function token(role: 'admin' | 'staff' | 'guardian', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: role === 'staff' ? ['waunakee'] : [],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    ...extra,
  }, SECRET);
}

async function api(method: string, path: string, tok: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
}

test('path helper covers the queue and the member actions', () => {
  assert.equal(isRetentionRadarPath('GET', ['v1', 'retention-radar']), true);
  assert.equal(isRetentionRadarPath('PUT', ['v1', 'retention-radar', 'config']), true);
  assert.equal(isRetentionRadarPath('POST', ['v1', 'retention-radar', 'members', '00000000-0000-4000-8000-000000000001', 'note']), true);
  assert.equal(isRetentionRadarPath('GET', ['v1', 'reports', 'retention']), false);
});

test('quiet, new-member, hold, and excused-hold classification', () => {
  const asOf = '2026-12-21';
  const base = {
    memberStatus: 'active',
    startedOn: '2026-01-10',
    lastCheckinOn: '2026-12-10',
    coveringHoldEndOn: null,
    recentHoldEndOn: null,
    snoozedUntil: null,
    snoozedAt: null,
    dismissedAt: null,
  };
  assert.equal(classifyRadar({ ...base, lastCheckinOn: '2026-12-10' }, DEFAULT_THRESHOLDS, asOf)?.risk, 'warning');
  assert.equal(classifyRadar({ ...base, lastCheckinOn: '2026-12-07' }, DEFAULT_THRESHOLDS, asOf)?.risk, 'urgent');
  assert.equal(classifyRadar({ ...base, lastCheckinOn: '2026-12-15' }, DEFAULT_THRESHOLDS, asOf), null);
  assert.equal(classifyRadar({ ...base, memberStatus: 'cancelled' }, DEFAULT_THRESHOLDS, asOf), null);
  assert.equal(classifyRadar({ ...base, memberStatus: 'hold', coveringHoldEndOn: '2027-01-20' }, DEFAULT_THRESHOLDS, asOf), null);
  assert.equal(classifyRadar({
    ...base, memberStatus: 'trial', startedOn: '2026-12-01', lastCheckinOn: '2026-12-12',
  }, DEFAULT_THRESHOLDS, asOf)?.risk, 'new_member');
  assert.equal(classifyRadar({
    ...base, startedOn: '2026-12-01', lastCheckinOn: '2026-12-12',
  }, DEFAULT_THRESHOLDS, asOf)?.risk, 'new_member');
  assert.equal(classifyRadar({
    ...base, memberStatus: 'hold', coveringHoldEndOn: '2026-12-25', lastCheckinOn: '2026-12-01',
  }, DEFAULT_THRESHOLDS, asOf)?.risk, 'hold_return');
  assert.equal(classifyRadar({
    ...base, dismissedAt: '2026-12-18T12:00:00Z', lastCheckinOn: '2026-12-10',
  }, DEFAULT_THRESHOLDS, asOf), null);
  assert.equal(classifyRadar({
    ...base, dismissedAt: '2026-12-08T12:00:00Z', lastCheckinOn: '2026-12-10',
  }, DEFAULT_THRESHOLDS, asOf)?.risk, 'warning');
  // 8:30 PM Chicago on 2026-12-21 is already 2026-12-22 in UTC.
  const evening = '2026-12-22T02:30:00.000Z';
  assert.equal(classifyRadar({
    ...base, dismissedAt: evening, lastCheckinOn: '2026-12-20',
  }, DEFAULT_THRESHOLDS, '2027-01-04'), null);
  assert.equal(classifyRadar({
    ...base, dismissedAt: evening, lastCheckinOn: '2026-12-21',
  }, DEFAULT_THRESHOLDS, '2027-01-04')?.risk, 'urgent');
  assert.equal(classifyRadar({
    ...base, snoozedAt: evening, snoozedUntil: '2027-01-20', lastCheckinOn: '2026-12-21',
  }, DEFAULT_THRESHOLDS, '2027-01-04')?.snoozed, false);
  assert.equal(classifyRadar({
    ...base, snoozedAt: evening, snoozedUntil: '2027-01-20', lastCheckinOn: '2026-12-20',
  }, DEFAULT_THRESHOLDS, '2027-01-04')?.snoozed, true);
});

test('templates stay warm and contain no phone copy', () => {
  const rendered = radarTemplate({ locationId: 'waunakee', studentName: 'Avery Sample', risk: 'new_member', daysSince: 8 });
  assert.match(rendered.subject, /Avery/);
  assert.match(rendered.text, /LVLUP Waunakee/);
  const callScheme = ['t', 'e', 'l'].join('') + ':';
  const textScheme = ['s', 'm', 's'].join('') + ':';
  assert.equal((rendered.text + rendered.textBody).toLowerCase().includes(callScheme), false);
  assert.equal((rendered.text + rendered.textBody).toLowerCase().includes(textScheme), false);
});

test('staff preview and sample UI stay free of phone links', () => {
  const files = [
    '../ui/retention-radar.js',
    '../ui/retention-radar.css',
    '../preview/retention-radar.html',
    '../preview/staff.html',
  ];
  for (const file of files.slice(1)) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.equal(text.toLowerCase().includes(['t', 'e', 'l'].join('') + ':'), false, file);
    assert.equal(text.toLowerCase().includes(['s', 'm', 's'].join('') + ':'), false, file);
  }
  const staff = readFileSync(join(root, '../preview/staff.html'), 'utf8');
  assert.equal(staff.includes('retention-radar.js'), true);
  const radar = (globalThis as typeof globalThis & { CrmRetentionRadar: { page: (ctx: object) => string; sampleRows: () => Array<{ name: string }> } }).CrmRetentionRadar;
  const html = radar.page({ live: false });
  assert.match(html, /Retention Radar/);
  // Only a real family has a number to call. A sample name never does.
  assert.equal(html.includes('href="' + ['t', 'e', 'l'].join('') + ':'), false);
  assert.match(html, /All Schools/);
  assert.match(html, /New Member Drop-Off/);
  assert.equal(radar.sampleRows().every(row => /Sample/.test(row.name)), true);
});

test('migration 152 is the radar file and 151 is unused here', () => {
  const sql = readFileSync(join(root, '../migrations/152_retention_radar.sql'), 'utf8');
  assert.match(sql, /enable row level security/);
  assert.match(sql, /retention_radar_cases/);
  assert.equal(sql.includes('151_'), false);
});

before(async () => {
  bootstrapDatabase('crm_retention_radar');
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  grantCrmApp();
  const app = createApp(pool);
  const server = createServer((req, res) => { void app.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  base = 'http://127.0.0.1:' + port;
  close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});

after(async () => {
  if (close) await close();
  if (pool) await pool.end();
});

test('queue, notes, snooze, dismiss, gated send, and check-in clear', async () => {
  const family = await pool.query(`insert into families (display_name) values ('Sample household') returning id`);
  const familyId = family.rows[0].id as string;
  await pool.query(
    `insert into guardians (email, first_name, last_name) values ('parent@example.test', 'Pat', 'Sample') returning id`,
  );
  const guardian = await pool.query(`select id from guardians where email = 'parent@example.test'`);
  await pool.query(
    `insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`,
    [familyId, guardian.rows[0].id],
  );

  async function addMember(first: string, school: string, status: string, started: string) {
    const row = await pool.query(
      `insert into members (family_id, location_id, first_name, last_name, status, started_on, program_label, rank_label)
       values ($1, $2, $3, 'Sample', $4, $5, 'Taekwondo', 'White Belt') returning id`,
      [familyId, school, first, status, started],
    );
    return String(row.rows[0].id);
  }

  const asOf = chicagoToday();
  const started = addDays(asOf, -340);
  const quiet = await addMember('Quiet', 'waunakee', 'active', started);
  const warn = await addMember('Warn', 'waunakee', 'active', started);
  const fresh = await addMember('Fresh', 'eastmad', 'trial', addDays(asOf, -20));
  const held = await addMember('Held', 'verona', 'hold', started);
  const gone = await addMember('Gone', 'waunakee', 'cancelled', started);
  const returning = await addMember('Return', 'deforest', 'hold', started);

  await pool.query(
    `insert into checkins (member_id, family_id, location_id, checkin_on, source, dedupe_key)
     values
       ($1::uuid, $2::uuid, 'waunakee', $7::date, 'staff', 'day:' || $1::text || ':waunakee:' || $7::text),
       ($3::uuid, $2::uuid, 'waunakee', $8::date, 'staff', 'day:' || $3::text || ':waunakee:' || $8::text),
       ($4::uuid, $2::uuid, 'eastmad', $9::date, 'staff', 'day:' || $4::text || ':eastmad:' || $9::text),
       ($5::uuid, $2::uuid, 'verona', $10::date, 'staff', 'day:' || $5::text || ':verona:' || $10::text),
       ($6::uuid, $2::uuid, 'deforest', $10::date, 'staff', 'day:' || $6::text || ':deforest:' || $10::text)`,
    [quiet, familyId, warn, fresh, held, returning, addDays(asOf, -16), addDays(asOf, -11), addDays(asOf, -9), addDays(asOf, -20)],
  );

  const planV = await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval)
     values ('verona', 'Core', 'taekwondo', 6000, 'every_4_weeks') returning id`,
  );
  const planD = await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval)
     values ('deforest', 'Core', 'taekwondo', 6000, 'every_4_weeks') returning id`,
  );
  const msV = await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on)
     values ($1, 'verona', $2, 'hold', $3::date, $3::date) returning id`,
    [familyId, planV.rows[0].id, started],
  );
  const msD = await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on)
     values ($1, 'deforest', $2, 'hold', $3::date, $3::date) returning id`,
    [familyId, planD.rows[0].id, started],
  );
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2), ($3, $4)`, [
    msV.rows[0].id, held, msD.rows[0].id, returning,
  ]);
  await pool.query(
    `insert into holds (membership_id, start_on, end_on, reason, status)
     values ($1, $3::date, $4::date, 'travel', 'active'),
            ($2, $3::date, $5::date, 'travel', 'active')`,
    [msV.rows[0].id, msD.rows[0].id, addDays(asOf, -20), addDays(asOf, 30), addDays(asOf, 3)],
  );

  const admin = token('admin');
  const listed = await api('GET', '/v1/retention-radar?asOf=' + asOf, admin);
  assert.equal(listed.status, 200);
  assert.equal(listed.json.charged, false);
  assert.equal(listed.json.delivery.email, '0');
  const names = (listed.json.rows as Array<{ name: string; risk: string }>).map(row => row.name + ':' + row.risk).sort();
  assert.equal(names.includes('Quiet Sample:urgent'), true);
  assert.equal(names.includes('Warn Sample:warning'), true);
  assert.equal(names.includes('Fresh Sample:new_member'), true);
  assert.equal(names.includes('Return Sample:hold_return'), true);
  assert.equal(names.some(name => name.startsWith('Held ')), false);
  assert.equal(names.some(name => name.startsWith('Gone ')), false);
  assert.equal(JSON.stringify(listed.json).includes('parent@example.test'), false);
  assert.equal(listed.json.summary.bySchool.length, 6);
  // One side of the CRM counts and lists its own locations only.
  const sides = [];
  for (const side of ['lvlup', 'goninja']) {
    const mine = (await api('GET', '/v1/retention-radar?side=' + side, token('admin'))).json;
    const places = mine.summary.bySchool.map((row: { locationId: string }) => row.locationId);
    assert.deepEqual(places.filter((id: string) => id.startsWith('goninja')).length, side === 'goninja' ? 2 : 0);
    assert.ok(mine.rows.every((row: { locationId: string }) => places.includes(row.locationId)));
    sides.push(mine.summary.all);
  }
  assert.equal(sides[0] + sides[1], listed.json.summary.all);

  const staff = token('staff');
  const scoped = await api('GET', '/v1/retention-radar?asOf=' + asOf, staff);
  assert.equal((scoped.json.rows as Array<{ locationId: string }>).every(row => row.locationId === 'waunakee'), true);

  const note = await api('POST', `/v1/retention-radar/members/${quiet}/note`, admin, { body: 'Left a voicemail with the family.' });
  assert.equal(note.status, 201);
  const notes = await pool.query(`select body from member_notes where member_id = $1`, [quiet]);
  assert.match(String(notes.rows[0].body), /Retention outreach/);

  // Written down at 7:30 in the evening, which is already the next day in UTC.
  await pool.query(`update retention_radar_outreach set created_at = ($2::date + time '19:30') at time zone 'America/Chicago' where member_id = $1`, [quiet, addDays(asOf, -1)]);
  const evening = (await api('GET', '/v1/retention-radar?asOf=' + asOf, admin)).json.rows.find((row: { memberId: string }) => row.memberId === quiet);
  assert.equal(evening.lastOutreachOn, addDays(asOf, -1));

  const snooze = await api('POST', `/v1/retention-radar/members/${warn}/snooze`, admin, { days: 7, reason: 'Family vacation' });
  assert.equal(snooze.status, 200);
  const afterSnooze = await api('GET', '/v1/retention-radar?asOf=' + asOf + '&bucket=snoozed', admin);
  assert.equal((afterSnooze.json.rows as Array<{ memberId: string }>).some(row => row.memberId === warn), true);

  const send = await api('POST', `/v1/retention-radar/members/${quiet}/message`, admin, { channel: 'email' });
  assert.equal(send.status, 200);
  assert.equal(send.json.sent, false);
  assert.equal(send.json.status, 'disabled');
  assert.equal(send.json.charged, false);

  const dismiss = await api('POST', `/v1/retention-radar/members/${fresh}/dismiss`, admin, { reason: 'Resolved' });
  assert.equal(dismiss.status, 200);
  const afterDismiss = await api('GET', '/v1/retention-radar?asOf=' + asOf, admin);
  assert.equal((afterDismiss.json.rows as Array<{ memberId: string }>).some(row => row.memberId === fresh), false);

  await pool.query(
    `insert into checkins (member_id, family_id, location_id, checkin_on, source, dedupe_key)
     values ($1::uuid, $2::uuid, 'eastmad', $3::date, 'staff', 'day:' || $1::text || ':eastmad:' || $3::text)`,
    [fresh, familyId, asOf],
  );
  const afterReturn = await api('GET', '/v1/retention-radar?asOf=' + asOf, admin);
  assert.equal((afterReturn.json.rows as Array<{ memberId: string }>).some(row => row.memberId === fresh), false);
  const cleared = await pool.query(`select dismissed_at, cleared_at from retention_radar_cases where member_id = $1`, [fresh]);
  assert.equal(cleared.rows[0].dismissed_at, null);
  assert.ok(cleared.rows[0].cleared_at);

  const rls = await pool.query(`
    select relname, relrowsecurity from pg_class
     where relname in ('retention_radar_config', 'retention_radar_cases', 'retention_radar_outreach')
  `);
  assert.equal(rls.rows.every(row => row.relrowsecurity === true), true);

  const guest = token('guardian');
  const denied = await api('GET', '/v1/retention-radar', guest);
  assert.equal(denied.status === 401 || denied.status === 403, true);
});

test('an evening Chicago dismiss or snooze clears after a same-day check-in', async () => {
  const family = await pool.query(`insert into families (display_name) values ('Evening household') returning id`);
  const familyId = family.rows[0].id as string;
  const asOf = '2026-12-21';
  const evening = '2026-12-22T02:30:00.000Z';

  async function addQuiet(first: string) {
    const row = await pool.query(
      `insert into members (family_id, location_id, first_name, last_name, status, started_on, program_label, rank_label)
       values ($1, 'waunakee', $2, 'Sample', 'active', '2026-01-10', 'Taekwondo', 'White Belt') returning id`,
      [familyId, first],
    );
    const id = String(row.rows[0].id);
    await pool.query(
      `insert into checkins (member_id, family_id, location_id, checkin_on, source, dedupe_key)
       values ($1::uuid, $2::uuid, 'waunakee', '2026-12-05', 'staff', 'day:' || $1::text || ':waunakee:2026-12-05')`,
      [id, familyId],
    );
    return id;
  }

  const dismissed = await addQuiet('EveningDismiss');
  const snoozed = await addQuiet('EveningSnooze');
  await pool.query(
    `insert into retention_radar_cases (member_id, location_id, dismissed_at, dismiss_reason)
     values ($1, 'waunakee', $2::timestamptz, 'Resolved')`,
    [dismissed, evening],
  );
  await pool.query(
    `insert into retention_radar_cases (member_id, location_id, snoozed_at, snoozed_until, snooze_reason)
     values ($1, 'waunakee', $2::timestamptz, '2026-12-28', 'Family vacation')`,
    [snoozed, evening],
  );

  const admin = token('admin');
  const before = await api('GET', '/v1/retention-radar?asOf=' + asOf, admin);
  assert.equal((before.json.rows as Array<{ memberId: string }>).some(row => row.memberId === dismissed), false);
  const snoozedBefore = await api('GET', '/v1/retention-radar?asOf=' + asOf + '&bucket=snoozed', admin);
  assert.equal((snoozedBefore.json.rows as Array<{ memberId: string }>).some(row => row.memberId === snoozed), true);

  await pool.query(
    `insert into checkins (member_id, family_id, location_id, checkin_on, source, dedupe_key)
     values
       ($1::uuid, $3::uuid, 'waunakee', $4::date, 'staff', 'day:' || $1::text || ':waunakee:' || $4::text),
       ($2::uuid, $3::uuid, 'waunakee', $4::date, 'staff', 'day:' || $2::text || ':waunakee:' || $4::text)`,
    [dismissed, snoozed, familyId, asOf],
  );

  const after = await api('GET', '/v1/retention-radar?asOf=' + asOf, admin);
  assert.equal((after.json.rows as Array<{ memberId: string }>).some(row => row.memberId === dismissed), false);
  assert.equal((after.json.rows as Array<{ memberId: string }>).some(row => row.memberId === snoozed), false);
  const snoozedAfter = await api('GET', '/v1/retention-radar?asOf=' + asOf + '&bucket=snoozed', admin);
  assert.equal((snoozedAfter.json.rows as Array<{ memberId: string }>).some(row => row.memberId === snoozed), false);
  const cases = await pool.query(
    `select member_id::text as member_id, dismissed_at, snoozed_at, cleared_at
       from retention_radar_cases where member_id = any($1::uuid[])`,
    [[dismissed, snoozed]],
  );
  assert.equal(cases.rows.length, 2);
  for (const row of cases.rows) {
    assert.equal(row.dismissed_at, null);
    assert.equal(row.snoozed_at, null);
    assert.ok(row.cleared_at);
  }
});
