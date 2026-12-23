import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { sampleJpeg } from '../src/photo-bytes.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_photo_test';
const SECRET = 'dev-only-secret';
process.env.CRM_TOKEN_SECRET = SECRET;
process.env.AUTHORIZENET_MODE = 'sandbox';
process.env.BILLING_CHARGES_ENABLED = '0';
process.env.AUTOMATION_DELIVERY_ENABLED = '0';
process.env.PUSH_DELIVERY_ENABLED = '0';
process.env.WEBHOOK_DELIVERY_ENABLED = '0';
process.env.QBO_ENABLED = '0';

let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

function token(role: 'admin' | 'staff' | 'guardian' | 'member', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: role === 'staff' ? ['waunakee'] : ['waunakee', 'verona'],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    ...extra,
  }, SECRET);
}

async function api(method: string, path: string, tok?: string, body?: unknown, raw?: Buffer, contentType?: string) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(tok ? { authorization: 'Bearer ' + tok } : {}),
      ...(raw ? { 'content-type': contentType || 'application/octet-stream' } : { 'content-type': 'application/json' }),
    },
    body: raw ? new Uint8Array(raw) : body == null ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get('content-type') || '';
  if (type.startsWith('image/')) {
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, json: {} as Record<string, any>, bytes, type };
  }
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json: json as Record<string, any>, bytes: Buffer.alloc(0), type };
}

before(async () => {
  bootstrapDatabase('crm_photo_test');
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

test('household photos, moderation, and the scrapbook', async () => {
  const health = await api('GET', '/v1/health');
  assert.equal(health.json.charges, false);
  assert.equal(health.json.automationDelivery, '0');
  assert.equal(String(JSON.stringify(health.json)).includes('xxyndswrierztzdbjvrd'), false);

  const buckets = await pool.query(`select id, public, file_size_limit from photo_buckets order by id`);
  assert.deepEqual(buckets.rows.map(row => row.id), ['member-avatars', 'member-photos']);
  assert.equal(buckets.rows.every(row => row.public === false), true);
  assert.equal(buckets.rows.every(row => Number(row.file_size_limit) === 10485760), true);

  const family = await pool.query(`insert into families (display_name) values ('Sample household') returning id`);
  const otherFamily = await pool.query(`insert into families (display_name) values ('Other household') returning id`);
  const familyId = family.rows[0].id as string;
  const otherId = otherFamily.rows[0].id as string;
  const child = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'waunakee', 'Riley', 'Sample', '2016-04-02', 'active') returning id`,
    [familyId],
  );
  const adult = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'waunakee', 'Jordan', 'Sample', '1990-01-01', 'active') returning id`,
    [familyId],
  );
  const away = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'verona', 'Avery', 'Sample', '2015-02-02', 'active') returning id`,
    [otherId],
  );
  const childId = child.rows[0].id as string;
  const adultId = adult.rows[0].id as string;
  const awayId = away.rows[0].id as string;
  const guardian = token('guardian', { familyIds: [familyId], email: 'guardian@example.test' });
  const childToken = token('member', { familyIds: [familyId], memberId: childId, email: 'child@example.test' });
  const outsider = token('guardian', { familyIds: [otherId], email: 'other@example.test' });
  const staff = token('staff', { locationIds: ['waunakee'] });
  const admin = token('admin', { locationIds: ['waunakee', 'verona'] });

  const plan = await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval)
     values ('waunakee', 'Core', 'taekwondo', 6000, 'every_4_weeks') returning id`,
  );
  const membership = await pool.query(
    `insert into memberships (family_id, location_id, plan_id, started_on, anchor_on)
     values ($1, 'waunakee', $2, '2024-09-03', '2024-09-03') returning id`,
    [familyId, plan.rows[0].id],
  );
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership.rows[0].id, childId]);
  const yellow = await pool.query(`select id from ranks where program_code = 'songahm' and name = 'Yellow' limit 1`);
  await pool.query(
    `insert into member_rank_events (member_id, rank_id, awarded_on, source) values ($1, $2, '2025-06-16', 'testing')`,
    [childId, yellow.rows[0].id],
  );
  const testEvent = await pool.query(
    `insert into testing_events (location_id, held_on, program_code) values ('waunakee', '2025-06-16', 'songahm') returning id`,
  );
  await pool.query(
    `insert into testing_registrations (testing_event_id, member_id, status) values ($1, $2, 'passed')`,
    [testEvent.rows[0].id, childId],
  );
  const tournament = await pool.query(
    `insert into events (location_id, name, event_type, starts_on) values ('waunakee', 'Fall Invitational', 'tournament', '2026-11-08') returning id`,
  );
  const camp = await pool.query(
    `insert into events (location_id, name, event_type, starts_on) values ('waunakee', 'Summer Camp', 'camp', '2026-07-14') returning id`,
  );
  await pool.query(
    `insert into event_registrations (event_id, member_id, family_id) values ($1, $2, $3), ($4, $2, $3)`,
    [tournament.rows[0].id, childId, familyId, camp.rows[0].id],
  );
  await pool.query(`insert into certificate_jobs (member_id, rank_id) values ($1, $2)`, [childId, yellow.rows[0].id]);
  const session = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity)
     values ('waunakee', 'Sparring', '2026-11-02T23:00:00Z', '2026-11-03T00:00:00Z', 20) returning id`,
  );

  const blocked = await api('PUT', '/v1/me/members/' + adultId + '/avatar', childToken, { uploadId: '00000000-0000-4000-8000-000000000000' });
  assert.equal(blocked.status, 404);

  async function upload(tok: string, memberId: string, purpose: 'avatar' | 'moment', bytes: Buffer) {
    const grant = await api('POST', '/v1/me/photos/upload-url', tok, {
      memberId, purpose, contentType: 'image/jpeg', byteSize: bytes.length,
    });
    assert.equal(grant.status, 201, JSON.stringify(grant.json));
    assert.equal(String(grant.json.uploadUrl).startsWith('/v1/me/photos/uploads/'), true);
    assert.equal(String(grant.json.uploadUrl).includes('http'), false);
    assert.equal(grant.json.bucket, purpose === 'avatar' ? 'member-avatars' : 'member-photos');
    assert.equal(grant.json.maxBytes, 10485760);
    const put = await api('PUT', grant.json.uploadUrl, tok, undefined, bytes, 'image/jpeg');
    assert.equal(put.status, 200, JSON.stringify(put.json));
    assert.equal(put.json.exifStripped, true);
    assert.equal(String(put.json.storagePath).includes('http'), false);
    const again = await api('PUT', grant.json.uploadUrl, tok, undefined, bytes, 'image/jpeg');
    assert.equal(again.status, 409);
    return { grant: grant.json, uploaded: put.json };
  }

  const avatarBytes = sampleJpeg({ width: 48, height: 48 });
  const avatar = await upload(guardian, childId, 'avatar', avatarBytes);
  const savedAvatar = await api('PUT', '/v1/me/members/' + childId + '/avatar', guardian, { uploadId: avatar.grant.uploadId });
  assert.equal(savedAvatar.status, 200, JSON.stringify(savedAvatar.json));
  assert.equal(savedAvatar.json.public, false);
  assert.equal(savedAvatar.json.minor, true);
  assert.equal(String(savedAvatar.json.viewUrl).startsWith('/v1/me/photos/file'), true);
  const avatarFile = await api('GET', savedAvatar.json.viewUrl, guardian);
  assert.equal(avatarFile.status, 200);
  assert.equal(avatarFile.type.startsWith('image/jpeg'), true);
  assert.equal(avatarFile.bytes.includes(Buffer.from('GPSLatitude')), false);
  const staffAvatar = await api('GET', '/v1/me/members/' + childId + '/avatar', staff);
  assert.equal(staffAvatar.status, 200);
  const hiddenAvatar = await api('GET', savedAvatar.json.viewUrl, outsider);
  assert.equal(hiddenAvatar.status, 404);

  const gps = sampleJpeg({ gps: true, width: 40, height: 30 });
  const childPhoto = await upload(guardian, childId, 'moment', gps);
  const created = await api('POST', '/v1/me/photos', guardian, {
    uploadId: childPhoto.grant.uploadId,
    memberId: childId,
    caption: 'Class practice',
    contextType: 'class',
    sessionId: session.rows[0].id,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.minor, true);
  assert.equal(created.json.public, false);
  assert.equal(created.json.audience, 'household');
  assert.equal(created.json.moderationStatus, 'pending');
  assert.equal(created.json.exifStripped, true);
  assert.equal(String(JSON.stringify(created.json)).includes('https://'), false);
  assert.equal(String(JSON.stringify(created.json)).includes('/object/public/'), false);
  const file = await api('GET', created.json.url, guardian);
  assert.equal(file.bytes.includes(Buffer.from('GPSLatitude')), false);
  assert.equal(file.bytes[0], 0xff);

  const wide = await api('POST', '/v1/me/photos/upload-url', guardian, {
    memberId: childId, purpose: 'moment', contentType: 'image/jpeg', byteSize: 500,
  });
  const tooBig = sampleJpeg({ width: 1700, height: 20 });
  const refused = await api('PUT', wide.json.uploadUrl, guardian, undefined, tooBig, 'image/jpeg');
  assert.equal(refused.status, 422);
  assert.equal(refused.json.error.code, 'resize_required');

  const adultPhoto = await upload(guardian, adultId, 'moment', sampleJpeg({ width: 64, height: 40 }));
  const adultRow = await api('POST', '/v1/me/photos', guardian, {
    uploadId: adultPhoto.grant.uploadId,
    memberId: adultId,
    caption: 'Tournament',
    contextType: 'tournament',
    eventId: tournament.rows[0].id,
  });
  assert.equal(adultRow.status, 201, JSON.stringify(adultRow.json));
  assert.equal(adultRow.json.minor, false);

  const awayGrant = await api('POST', '/v1/me/photos/upload-url', outsider, {
    memberId: awayId, purpose: 'moment', contentType: 'image/jpeg', byteSize: sampleJpeg().length,
  });
  assert.equal(awayGrant.status, 201, JSON.stringify(awayGrant.json));
  await api('PUT', awayGrant.json.uploadUrl, outsider, undefined, sampleJpeg(), 'image/jpeg');
  const awaySession = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity)
     values ('verona', 'Forms', '2026-11-04T23:00:00Z', '2026-11-05T00:00:00Z', 12) returning id`,
  );
  const awayPhoto = await api('POST', '/v1/me/photos', outsider, {
    uploadId: awayGrant.json.uploadId, memberId: awayId, contextType: 'class', sessionId: awaySession.rows[0].id,
  });
  assert.equal(awayPhoto.status, 201, JSON.stringify(awayPhoto.json));

  const queue = await api('GET', '/v1/photos?locationId=waunakee&status=pending', staff);
  assert.equal(queue.status, 200, JSON.stringify(queue.json));
  const queued = queue.json.photos.map((row: { id: string }) => row.id);
  assert.equal(queued.includes(created.json.id), true);
  assert.equal(queued.includes(adultRow.json.id), true);
  assert.equal(queued.includes(awayPhoto.json.id), false);
  const verona = await api('GET', '/v1/photos?locationId=verona&status=pending', staff);
  assert.equal(verona.json.photos.length, 0);

  const early = await api('POST', '/v1/photos/' + created.json.id + '/moderation', staff, { action: 'feature' });
  assert.equal(early.status, 409);
  assert.equal(early.json.error.code, 'not_approved');
  const approved = await api('POST', '/v1/photos/' + created.json.id + '/moderation', staff, { action: 'approve' });
  assert.equal(approved.json.moderationStatus, 'approved');
  const needsConsent = await api('POST', '/v1/photos/' + created.json.id + '/moderation', staff, { action: 'feature' });
  assert.equal(needsConsent.status, 409);
  assert.equal(needsConsent.json.error.code, 'consent_required');
  await assert.rejects(
    pool.query(`update member_photos set featured = true, moderation_status = 'approved' where id = $1`, [created.json.id]),
    (err: { message?: string }) => /photo_consent_required/.test(err.message || ''),
  );

  const consent = await api('PUT', '/v1/me/photo-consent', guardian, { consent: true });
  assert.equal(consent.status, 200, JSON.stringify(consent.json));
  assert.equal(consent.json.consent, true);
  const childFeature = await api('POST', '/v1/photos/' + created.json.id + '/moderation', staff, { action: 'feature' });
  assert.equal(childFeature.status, 200, JSON.stringify(childFeature.json));
  assert.equal(childFeature.json.featured, true);
  assert.equal(childFeature.json.public, false);
  assert.equal(childFeature.json.audience, 'household');

  await api('POST', '/v1/photos/' + adultRow.json.id + '/moderation', admin, { action: 'approve' });
  const adultFeature = await api('POST', '/v1/photos/' + adultRow.json.id + '/moderation', admin, { action: 'feature' });
  assert.equal(adultFeature.json.featured, true);
  assert.equal(adultFeature.json.public, true);
  assert.equal(adultFeature.json.audience, 'recap');
  assert.equal(String(adultFeature.json.url).startsWith('/v1/'), true);
  assert.equal(String(adultFeature.json.url).includes('http'), false);

  const off = await api('PUT', '/v1/me/photo-consent', guardian, { familyId, consent: false });
  assert.equal(off.json.consent, false);
  const cleared = await pool.query(`select featured, audience from member_photos where id = $1`, [adultRow.json.id]);
  assert.equal(cleared.rows[0].featured, false);
  assert.equal(cleared.rows[0].audience, 'household');

  const hidden = await api('POST', '/v1/photos/' + created.json.id + '/moderation', staff, { action: 'hide' });
  assert.equal(hidden.json.moderationStatus, 'hidden');
  const gallery = await api('GET', '/v1/me/photos?memberId=' + childId, guardian);
  assert.equal(gallery.json.photos.some((row: { id: string }) => row.id === created.json.id), false);
  const hiddenQueue = await api('GET', '/v1/photos?locationId=waunakee&status=hidden', staff);
  assert.equal(hiddenQueue.json.photos.some((row: { id: string }) => row.id === created.json.id), true);
  const removed = await api('DELETE', '/v1/me/photos/' + adultRow.json.id, guardian);
  assert.equal(removed.json.deleted, true);
  const audits = await pool.query(
    `select action from audit_log where entity_type = 'member_photo' and entity_id = $1 order by at`,
    [created.json.id],
  );
  assert.equal(audits.rows.map(row => row.action).includes('photo.upload'), true);
  assert.equal(audits.rows.map(row => row.action).includes('photo.moderate.approve'), true);
  assert.equal(audits.rows.map(row => row.action).includes('photo.moderate.hide'), true);

  const journey = await api('GET', '/v1/me/members/' + childId + '/journey', guardian);
  assert.equal(journey.status, 200, JSON.stringify(journey.json));
  assert.equal(journey.json.public, false);
  assert.equal(journey.json.minor, true);
  assert.equal(journey.json.audience, 'household');
  const types = journey.json.milestones.map((row: { type: string }) => row.type);
  for (const kind of ['start', 'rank_promotion', 'belt_test', 'tournament', 'event', 'certificate']) {
    assert.equal(types.includes(kind), true, kind);
  }
  assert.equal(journey.json.milestones.find((row: { type: string }) => row.type === 'start').date, '2024-09-03');
  assert.equal(journey.json.milestones.find((row: { type: string }) => row.type === 'belt_test').result, 'Passed');
  assert.equal(journey.json.avatar.public, false);
  assert.equal(String(journey.json.avatar.viewUrl).startsWith('/v1/'), true);
  const again = await api('GET', '/v1/me/members/' + childId + '/journey', guardian);
  const starts = await pool.query(
    `select count(*)::int as n from journey_milestones where member_id = $1 and source = 'membership_start' and deleted_at is null`,
    [childId],
  );
  assert.equal(starts.rows[0].n, 1);
  assert.equal(again.json.milestones.length, journey.json.milestones.length);

  const tournamentRow = journey.json.milestones.find((row: { type: string }) => row.type === 'tournament');
  const medal = await api('PATCH', '/v1/me/journey/' + tournamentRow.id, guardian, { result: 'Gold' });
  assert.equal(medal.status, 200, JSON.stringify(medal.json));
  assert.equal(medal.json.result, 'Gold');
  assert.equal(medal.json.generated, true);
  const locked = await api('PATCH', '/v1/me/journey/' + tournamentRow.id, guardian, { title: 'Renamed' });
  assert.equal(locked.status, 400);
  const kept = await api('DELETE', '/v1/me/journey/' + tournamentRow.id, guardian);
  assert.equal(kept.status, 409);
  assert.equal(kept.json.error.code, 'generated_milestone');

  const custom = await api('POST', '/v1/me/journey', guardian, {
    memberId: childId, type: 'custom', date: '2026-08-01', title: 'First camp weekend', locationId: 'waunakee', notes: 'Forms division',
  });
  assert.equal(custom.status, 201, JSON.stringify(custom.json));
  assert.equal(custom.json.generated, false);
  assert.equal(custom.json.public, false);
  const fresh = await upload(guardian, childId, 'moment', sampleJpeg({ width: 20, height: 20 }));
  const linkedPhoto = await api('POST', '/v1/me/photos', guardian, {
    uploadId: fresh.grant.uploadId, memberId: childId, contextType: 'event', eventId: camp.rows[0].id, caption: 'Camp',
  });
  const attached = await api('POST', '/v1/me/journey/' + custom.json.id + '/photos', guardian, { photoId: linkedPhoto.json.id });
  assert.equal(attached.status, 200, JSON.stringify(attached.json));
  assert.equal(attached.json.photos.length, 1);
  assert.equal(attached.json.photos[0].public, false);
  const detached = await api('DELETE', '/v1/me/journey/' + custom.json.id + '/photos/' + linkedPhoto.json.id, guardian);
  assert.equal(detached.json.detached, true);
  const deleted = await api('DELETE', '/v1/me/journey/' + custom.json.id, guardian);
  assert.equal(deleted.json.deleted, true);
  const missing = await api('GET', '/v1/me/members/' + childId + '/journey', outsider);
  assert.equal(missing.status, 404);

  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select crm_private.set_actor('family', '', $1)`, [otherId]);
    await client.query('set role crm_app');
    const hiddenRows = await client.query(`select count(*)::int as n from member_photos where family_id = $1`, [familyId]);
    assert.equal(hiddenRows.rows[0].n, 0);
    const own = await client.query(`select count(*)::int as n from member_photos where family_id = $1`, [otherId]);
    assert.equal(own.rows[0].n, 1);
    await client.query(`select crm_private.set_actor('school_lead', 'verona', '')`);
    const waunakee = await client.query(`select count(*)::int as n from member_photos where location_id = 'waunakee'`);
    assert.equal(waunakee.rows[0].n, 0);
  } finally {
    await client.query('rollback');
    client.release();
  }
});

test('untagged Scrapbook photos save, list, and attach to a milestone', async () => {
  const family = await pool.query(`insert into families (display_name) values ('Untagged household') returning id`);
  const familyId = family.rows[0].id as string;
  const child = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'waunakee', 'Casey', 'Sample', '2017-03-03', 'active') returning id`,
    [familyId],
  );
  const childId = child.rows[0].id as string;
  const guardian = token('guardian', { familyIds: [familyId], email: 'untagged@example.test' });
  const session = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity)
     values ('waunakee', 'Beginners', '2026-12-01T23:00:00Z', '2026-12-02T00:00:00Z', 16) returning id`,
  );
  const camp = await pool.query(
    `insert into events (location_id, name, event_type, starts_on) values ('waunakee', 'Winter Camp', 'camp', '2026-12-20') returning id`,
  );

  async function uploadMoment() {
    const bytes = sampleJpeg({ width: 24, height: 24 });
    const grant = await api('POST', '/v1/me/photos/upload-url', guardian, {
      memberId: childId, purpose: 'moment', contentType: 'image/jpeg', byteSize: bytes.length,
    });
    assert.equal(grant.status, 201, JSON.stringify(grant.json));
    const put = await api('PUT', grant.json.uploadUrl, guardian, undefined, bytes, 'image/jpeg');
    assert.equal(put.status, 200, JSON.stringify(put.json));
    return grant.json.uploadId as string;
  }

  const omitted = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, caption: 'No tag',
  });
  assert.equal(omitted.status, 201, JSON.stringify(omitted.json));
  assert.equal(omitted.json.contextType, null);
  assert.equal(omitted.json.eventId, null);
  assert.equal(omitted.json.sessionId, null);
  assert.equal(omitted.json.testingEventId, null);

  const moment = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: 'moment', caption: 'Moment tag',
  });
  assert.equal(moment.status, 201, JSON.stringify(moment.json));
  assert.equal(moment.json.contextType, null);

  const empty = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: '',
  });
  assert.equal(empty.status, 201, JSON.stringify(empty.json));
  assert.equal(empty.json.contextType, null);

  const explicitNull = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: null,
  });
  assert.equal(explicitNull.status, 201, JSON.stringify(explicitNull.json));
  assert.equal(explicitNull.json.contextType, null);

  const tagged = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: 'class', sessionId: session.rows[0].id, caption: 'Class',
  });
  assert.equal(tagged.status, 201, JSON.stringify(tagged.json));
  assert.equal(tagged.json.contextType, 'class');
  assert.equal(tagged.json.sessionId, session.rows[0].id);

  const taggedEvent = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: 'event', eventId: camp.rows[0].id,
  });
  assert.equal(taggedEvent.status, 201, JSON.stringify(taggedEvent.json));
  assert.equal(taggedEvent.json.contextType, 'event');
  assert.equal(taggedEvent.json.eventId, camp.rows[0].id);

  const invalid = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: 'party',
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, 'bad_context');

  const missingClass = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: 'class',
  });
  assert.equal(missingClass.status, 400);
  assert.equal(missingClass.json.error.code, 'bad_context');

  const missingEvent = await api('POST', '/v1/me/photos', guardian, {
    uploadId: await uploadMoment(), memberId: childId, contextType: 'event',
  });
  assert.equal(missingEvent.status, 400);
  assert.equal(missingEvent.json.error.code, 'bad_context');

  const listed = await api('GET', '/v1/me/photos?memberId=' + childId, guardian);
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  const listedIds = listed.json.photos.map((row: { id: string }) => row.id);
  for (const id of [omitted.json.id, moment.json.id, empty.json.id, explicitNull.json.id, tagged.json.id, taggedEvent.json.id]) {
    assert.equal(listedIds.includes(id), true, id);
  }
  const untaggedListed = listed.json.photos.find((row: { id: string }) => row.id === omitted.json.id);
  assert.equal(untaggedListed.contextType, null);
  assert.equal(untaggedListed.eventId, null);
  assert.equal(untaggedListed.sessionId, null);

  const stored = await pool.query(
    `select context_type, event_id, session_id, testing_event_id from member_photos where id = $1`,
    [omitted.json.id],
  );
  assert.equal(stored.rows[0].context_type, null);
  assert.equal(stored.rows[0].event_id, null);
  assert.equal(stored.rows[0].session_id, null);
  assert.equal(stored.rows[0].testing_event_id, null);

  const custom = await api('POST', '/v1/me/journey', guardian, {
    memberId: childId, type: 'custom', date: '2026-12-10', title: 'Untagged weekend', locationId: 'waunakee',
  });
  assert.equal(custom.status, 201, JSON.stringify(custom.json));
  const attached = await api('POST', '/v1/me/journey/' + custom.json.id + '/photos', guardian, { photoId: omitted.json.id });
  assert.equal(attached.status, 200, JSON.stringify(attached.json));
  assert.equal(attached.json.photos.length, 1);
  assert.equal(attached.json.photos[0].id, omitted.json.id);
  assert.equal(attached.json.photos[0].contextType, null);

  const journey = await api('GET', '/v1/me/members/' + childId + '/journey', guardian);
  assert.equal(journey.status, 200, JSON.stringify(journey.json));
  const milestone = journey.json.milestones.find((row: { id: string }) => row.id === custom.json.id);
  assert.equal(milestone.photos.some((row: { id: string; contextType: string | null }) => row.id === omitted.json.id && row.contextType == null), true);
});
