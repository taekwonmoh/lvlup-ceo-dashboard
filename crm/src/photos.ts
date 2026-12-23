/**
 * Household avatars and gallery photos.
 * Upload and read URLs are signed Worker paths with a 15 minute expiry.
 * Bytes are stored in member_photo_blobs after EXIF removal. Buckets stay private.
 * This module does not call Supabase project xxyndswrierztzdbjvrd.
 */
import { randomUUID } from 'node:crypto';
import type { Actor } from './auth.ts';
import { canSeeLocation } from './auth.ts';
import { CrmError } from './errors.ts';
import { assertNoPhoneText } from './names.ts';
import { MAX_EDGE, MAX_PHOTO_BYTES, THUMB_EDGE, normalizeMime, processImage, storedMime } from './photo-bytes.ts';
import { READ_TTL_SEC, photoSecret, readUrl, safeEqual, signParts, uploadUrl } from './photo-sign.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { assertCanReadMember, assertCanWriteMember, assertGuardian, familyIdFor, isStaff, loadMember, requireActor } from './household.ts';
import { attachPhoto, createMilestone, deleteMilestone, detachPhoto, getJourney, patchMilestone } from './scrapbook.ts';

const PROD_PROJECTS = /xxyndswrierztzdbjvrd|belfzlyvgjheudxhviyt/i;
const PATH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/(?:avatar|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

type PhotoEnv = { CRM_TOKEN_SECRET?: string; CRM_SUPABASE_URL?: string; SUPABASE_URL?: string };

export function isMemberMediaPath(method: string, parts: string[]) {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'me' && parts[2] === 'photos') return true;
  if (parts[1] === 'me' && parts[2] === 'photo-consent') return method === 'GET' || method === 'PUT';
  if (parts[1] === 'me' && parts[2] === 'members' && parts[4] === 'avatar') return method === 'GET' || method === 'PUT';
  if (parts[1] === 'me' && parts[2] === 'members' && parts[4] === 'journey') return method === 'GET';
  if (parts[1] === 'me' && parts[2] === 'journey') return method === 'POST' || method === 'PATCH' || method === 'DELETE';
  if (parts[1] === 'photos' && method === 'GET' && parts.length === 2) return true;
  if (parts[1] === 'photos' && method === 'POST' && parts[3] === 'moderation') return true;
  return false;
}

export function isRawPhotoUpload(method: string, parts: string[]) {
  return method === 'PUT' && parts[0] === 'v1' && parts[1] === 'me' && parts[2] === 'photos' && parts[3] === 'uploads' && !!parts[4] && !parts[5];
}

function assertSandbox(env: PhotoEnv) {
  const url = `${env.CRM_SUPABASE_URL || ''} ${env.SUPABASE_URL || ''}`;
  if (PROD_PROJECTS.test(url)) throw new CrmError(503, 'storage_blocked', 'This API does not use that database.');
}

function limits() {
  return {
    maxBytes: MAX_PHOTO_BYTES,
    maxEdge: MAX_EDGE,
    thumbMaxEdge: THUMB_EDGE,
    allowedTypes: ['image/jpeg', 'image/png', 'image/heic', 'image/webp'],
    expiresInSeconds: READ_TTL_SEC,
  };
}

async function audit(db: Sql, actor: Actor, action: string, entityId: string, locationId: string | null) {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
     values ($1, $2, 'member_photo', $3, $4)`,
    [actor.email, action, entityId, locationId],
  );
}

function photoJson(row: Record<string, any>, secret: string) {
  const minor = row.subject_is_minor === true;
  const featured = row.featured === true;
  const consent = row.household_consent === true;
  const approved = row.moderation_status === 'approved';
  const isPublic = !minor && featured && consent && approved && row.audience === 'recap';
  const full = readUrl(secret, String(row.bucket || 'member-photos'), String(row.storage_path));
  const small = row.width != null && row.height != null && Number(row.width) <= THUMB_EDGE && Number(row.height) <= THUMB_EDGE;
  const thumbPath = row.thumb_path ? String(row.thumb_path) : (small ? String(row.storage_path) : null);
  const thumb = thumbPath ? readUrl(secret, String(row.bucket || 'member-photos'), thumbPath) : null;
  return {
    id: row.id,
    memberId: row.member_id,
    familyId: row.family_id,
    locationId: row.location_id,
    memberName: row.member_name || null,
    contextType: row.context_type,
    eventId: row.event_id || null,
    sessionId: row.session_id || null,
    testingEventId: row.testing_event_id || null,
    caption: row.caption,
    contentType: row.content_type,
    byteSize: row.byte_size,
    width: row.width,
    height: row.height,
    exifStripped: true,
    minor,
    householdConsent: consent,
    moderationStatus: row.moderation_status,
    featured,
    audience: isPublic ? 'recap' : 'household',
    public: isPublic,
    url: full.url,
    thumbUrl: thumb ? thumb.url : null,
    expiresAt: full.expiresAt,
    expiresInSeconds: full.expiresInSeconds,
    createdAt: row.created_at,
  };
}

const PHOTO_COLUMNS = `p.id, p.family_id, p.member_id, p.location_id, p.context_type, p.event_id, p.session_id,
  p.testing_event_id, p.caption, p.bucket, p.storage_path, p.thumb_path, p.content_type, p.byte_size,
  p.width, p.height, p.subject_is_minor, p.household_consent, p.moderation_status, p.featured, p.audience,
  p.created_at, trim(m.first_name || ' ' || m.last_name) as member_name`;

async function createGrant(pool: SqlPool, actor: Actor, body: Record<string, unknown>, secret: string) {
  const purpose = String(body.purpose || '');
  if (purpose !== 'avatar' && purpose !== 'moment') throw new CrmError(400, 'bad_purpose', 'Purpose is avatar or moment.');
  const mime = normalizeMime(String(body.contentType || body.content_type || ''));
  if (!mime) throw new CrmError(400, 'bad_type', 'Use a JPEG, PNG, HEIC, or WebP image.');
  const declared = Number(body.byteSize ?? body.byte_size);
  if (!Number.isInteger(declared) || declared < 1 || declared > MAX_PHOTO_BYTES) {
    throw new CrmError(400, 'too_large', 'Photos must be 10 MB or smaller.');
  }
  const member = await loadMember(pool, String(body.memberId || body.member_id || ''));
  assertCanWriteMember(actor, member);
  const id = randomUUID();
  const bucket = purpose === 'avatar' ? 'member-avatars' : 'member-photos';
  const storagePath = `${member.family_id}/${member.id}/${purpose === 'avatar' ? 'avatar' : id}`;
  const exp = Math.floor(Date.now() / 1000) + READ_TTL_SEC;
  await pool.query(
    `insert into photo_upload_grants (
       id, family_id, member_id, location_id, purpose, content_type, declared_bytes, bucket, storage_path, expires_at, created_by_email
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10), $11)`,
    [id, member.family_id, member.id, member.location_id, purpose, mime, declared, bucket, storagePath, exp, actor.email],
  );
  return {
    status: 201,
    body: {
      uploadId: id,
      uploadUrl: uploadUrl(secret, id, exp),
      method: 'PUT',
      headers: { 'content-type': mime },
      expiresAt: new Date(exp * 1000).toISOString(),
      bucket,
      storagePath,
      ...limits(),
    },
  };
}

async function acceptUpload(pool: SqlPool, actor: Actor, grantId: string, search: URLSearchParams, bytes: Uint8Array, contentType: string, secret: string) {
  assertUuid(grantId);
  const exp = search.get('exp') || '';
  const sig = search.get('sig') || '';
  const expected = signParts(secret, ['upload', grantId, exp]);
  if (!exp || !sig || Number(exp) < Math.floor(Date.now() / 1000) || !safeEqual(sig, expected)) {
    throw new CrmError(401, 'bad_signature', 'That upload link has expired.');
  }
  const grant = await pool.query(`select * from photo_upload_grants where id = $1`, [grantId]);
  if (!grant.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = grant.rows[0];
  if (new Date(row.expires_at).getTime() < Date.now()) throw new CrmError(401, 'bad_signature', 'That upload link has expired.');
  if (row.consumed_at) throw new CrmError(409, 'already_uploaded', 'That upload link was already used.');
  const member = await loadMember(pool, String(row.member_id));
  assertCanWriteMember(actor, member);
  const headerMime = normalizeMime(contentType) || normalizeMime(String(row.content_type));
  if (!headerMime || storedMime(headerMime) !== storedMime(normalizeMime(String(row.content_type)) || 'image/jpeg')) {
    throw new CrmError(415, 'bad_type', 'Send the same image type you requested.');
  }
  if (bytes.byteLength > Number(row.declared_bytes)) throw new CrmError(413, 'too_large', 'That file is larger than the upload you requested.');
  const image = processImage(Buffer.from(bytes), String(row.content_type));
  if (!image.ok) {
    const status = image.code === 'too_large' ? 413 : image.code === 'resize_required' || image.code === 'gps_not_stripped' ? 422 : 415;
    throw new CrmError(status, image.code, image.message);
  }
  const thumb = image.width != null && image.height != null && image.width <= THUMB_EDGE && image.height <= THUMB_EDGE;
  await withTx(pool, async client => {
    await client.query(
      `insert into member_photo_blobs (
         storage_path, bucket, family_id, member_id, location_id, content_type, bytes, byte_size, width, height
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (storage_path) do update
         set content_type = excluded.content_type, bytes = excluded.bytes, byte_size = excluded.byte_size,
             width = excluded.width, height = excluded.height, created_at = now()`,
      [row.storage_path, row.bucket, row.family_id, row.member_id, row.location_id, image.contentType, image.bytes, image.bytes.length, image.width, image.height],
    );
    await client.query(`update photo_upload_grants set consumed_at = now() where id = $1`, [grantId]);
  });
  return {
    status: 200,
    body: {
      uploadId: grantId,
      storagePath: row.storage_path,
      bucket: row.bucket,
      contentType: image.contentType,
      byteSize: image.bytes.length,
      width: image.width,
      height: image.height,
      exifStripped: true,
      thumb,
      ...limits(),
    },
  };
}

const TAGGED_CONTEXTS = ['event', 'tournament', 'belt_test', 'class'] as const;
type TaggedContext = typeof TAGGED_CONTEXTS[number];

function photoContext(body: Record<string, unknown>): TaggedContext | null {
  const raw = body.contextType ?? body.context_type;
  if (raw == null) return null;
  const context = String(raw).trim();
  if (!context || context === 'moment') return null;
  if ((TAGGED_CONTEXTS as readonly string[]).includes(context)) return context as TaggedContext;
  throw new CrmError(400, 'bad_context', 'A photo is for an event, tournament, belt test, class, or no tag.');
}

async function contextIds(db: Sql, context: TaggedContext | null, body: Record<string, unknown>) {
  if (!context) return { eventId: null, sessionId: null, testingEventId: null };
  const eventId = body.eventId || body.event_id ? assertUuid(String(body.eventId || body.event_id)) : null;
  const sessionId = body.sessionId || body.session_id ? assertUuid(String(body.sessionId || body.session_id)) : null;
  const testingEventId = body.testingEventId || body.testing_event_id ? assertUuid(String(body.testingEventId || body.testing_event_id)) : null;
  if (context === 'event' || context === 'tournament') {
    if (!eventId) throw new CrmError(400, 'bad_context', 'Choose the event for this photo.');
    const event = await db.query(`select id, event_type from events where id = $1`, [eventId]);
    if (!event.rowCount) throw new CrmError(404, 'not_found', 'That event was not found.');
    if (context === 'tournament' && event.rows[0].event_type !== 'tournament') {
      throw new CrmError(400, 'bad_context', 'That event is not a tournament.');
    }
  }
  if (context === 'class') {
    if (!sessionId) throw new CrmError(400, 'bad_context', 'Choose the class for this photo.');
    const session = await db.query(`select id from class_sessions where id = $1`, [sessionId]);
    if (!session.rowCount) throw new CrmError(404, 'not_found', 'That class was not found.');
  }
  if (context === 'belt_test') {
    if (!testingEventId && !eventId) throw new CrmError(400, 'bad_context', 'Choose the belt test for this photo.');
    if (testingEventId) {
      const test = await db.query(`select id from testing_events where id = $1`, [testingEventId]);
      if (!test.rowCount) throw new CrmError(404, 'not_found', 'That belt test was not found.');
    }
    if (eventId) {
      const event = await db.query(`select id from events where id = $1`, [eventId]);
      if (!event.rowCount) throw new CrmError(404, 'not_found', 'That event was not found.');
    }
  }
  return { eventId, sessionId, testingEventId };
}

async function createPhoto(pool: SqlPool, actor: Actor, body: Record<string, unknown>, secret: string) {
  const uploadId = assertUuid(String(body.uploadId || body.upload_id || ''));
  const context = photoContext(body);
  const caption = body.caption == null || body.caption === '' ? null : String(body.caption).trim();
  if (caption && caption.length > 280) throw new CrmError(400, 'bad_caption', 'Captions must be 280 characters or less.');
  if (caption) assertNoPhoneText(caption, 'Captions cannot include phone numbers.');
  try {
    const saved = await withTx(pool, async client => {
      const grant = await client.query(`select * from photo_upload_grants where id = $1`, [uploadId]);
      if (!grant.rowCount || grant.rows[0].purpose !== 'moment' || !grant.rows[0].consumed_at || grant.rows[0].linked_at) {
        throw new CrmError(400, 'bad_upload', 'Upload the photo before saving it.');
      }
      const row = grant.rows[0];
      const member = await loadMember(client, String(body.memberId || body.member_id || row.member_id));
      if (member.id !== String(row.member_id)) throw new CrmError(400, 'bad_upload', 'That upload is for a different member.');
      assertCanWriteMember(actor, member);
      const blob = await client.query(
        `select content_type, byte_size, width, height from member_photo_blobs where storage_path = $1 and bucket = $2`,
        [row.storage_path, row.bucket],
      );
      if (!blob.rowCount) throw new CrmError(400, 'bad_upload', 'Upload the photo before saving it.');
      const links = await contextIds(client, context, body);
      const width = blob.rows[0].width == null ? null : Number(blob.rows[0].width);
      const height = blob.rows[0].height == null ? null : Number(blob.rows[0].height);
      const thumb = width != null && height != null && width <= THUMB_EDGE && height <= THUMB_EDGE ? row.storage_path : null;
      const inserted = await client.query(
        `insert into member_photos (
           family_id, member_id, location_id, context_type, event_id, session_id, testing_event_id,
           caption, bucket, storage_path, thumb_path, content_type, byte_size, width, height,
           exif_stripped, created_by_email
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,true,$16)
         returning id`,
        [
          member.family_id, member.id, member.location_id, context, links.eventId, links.sessionId, links.testingEventId,
          caption, 'member-photos', row.storage_path, thumb,
          blob.rows[0].content_type, blob.rows[0].byte_size, width, height, actor.email,
        ],
      );
      await client.query(`update photo_upload_grants set linked_at = now() where id = $1`, [uploadId]);
      await audit(client, actor, 'photo.upload', String(inserted.rows[0].id), member.location_id);
      const full = await client.query(
        `select ${PHOTO_COLUMNS} from member_photos p join members m on m.id = p.member_id where p.id = $1`,
        [inserted.rows[0].id],
      );
      return full.rows[0];
    });
    return { status: 201, body: photoJson(saved, secret) };
  } catch (err) {
    rethrowDb(err);
  }
}

async function listPhotos(pool: SqlPool, actor: Actor, search: URLSearchParams, secret: string) {
  const requested = search.get('memberId') || '';
  if (requested) {
    const member = await loadMember(pool, requested);
    assertCanReadMember(actor, member);
    const rows = await pool.query(
      `select ${PHOTO_COLUMNS}
       from member_photos p join members m on m.id = p.member_id
       where p.member_id = $1 and p.deleted_at is null and p.moderation_status not in ('hidden', 'deleted')
       order by p.created_at desc`,
      [member.id],
    );
    return { status: 200, body: { photos: rows.rows.map(row => photoJson(row, secret)) } };
  }
  if (isStaff(actor)) throw new CrmError(400, 'bad_member', 'Choose a member.');
  const familyIds = actor.role === 'member' ? actor.familyIds : actor.familyIds;
  if (!familyIds.length) throw new CrmError(404, 'not_found', 'Not found.');
  const rows = await pool.query(
    `select ${PHOTO_COLUMNS}
     from member_photos p join members m on m.id = p.member_id
     where p.family_id = any($1::uuid[])
       and ($2::uuid is null or p.member_id = $2)
       and p.deleted_at is null
       and p.moderation_status not in ('hidden', 'deleted')
     order by p.created_at desc`,
    [familyIds, actor.role === 'member' ? actor.memberId : null],
  );
  return { status: 200, body: { photos: rows.rows.map(row => photoJson(row, secret)) } };
}

async function deletePhoto(pool: SqlPool, actor: Actor, photoId: string) {
  const id = assertUuid(photoId);
  const existing = await pool.query(`select id, member_id, location_id from member_photos where id = $1 and deleted_at is null`, [id]);
  if (!existing.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const member = await loadMember(pool, String(existing.rows[0].member_id));
  assertCanWriteMember(actor, member);
  await withTx(pool, async client => {
    await client.query(
      `update member_photos set moderation_status = 'deleted', deleted_at = now(), featured = false where id = $1`,
      [id],
    );
    await audit(client, actor, 'photo.delete', id, member.location_id);
  });
  return { status: 200, body: { id, deleted: true } };
}

async function readFile(pool: SqlPool, actor: Actor, search: URLSearchParams, secret: string) {
  const bucket = search.get('bucket') || '';
  const storagePath = search.get('path') || '';
  const exp = search.get('exp') || '';
  const sig = search.get('sig') || '';
  if (bucket !== 'member-avatars' && bucket !== 'member-photos') throw new CrmError(404, 'not_found', 'Not found.');
  if (!PATH_RE.test(storagePath)) throw new CrmError(404, 'not_found', 'Not found.');
  const expected = signParts(secret, ['read', bucket, storagePath, exp]);
  if (!exp || !sig || Number(exp) < Math.floor(Date.now() / 1000) || !safeEqual(sig, expected)) {
    throw new CrmError(401, 'bad_signature', 'That photo link has expired.');
  }
  const blob = await pool.query(
    `select bytes, content_type, family_id, member_id, location_id from member_photo_blobs where storage_path = $1 and bucket = $2`,
    [storagePath, bucket],
  );
  if (!blob.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = blob.rows[0];
  assertCanReadMember(actor, { id: String(row.member_id), family_id: String(row.family_id), location_id: String(row.location_id) });
  const bytes = row.bytes as Buffer;
  return {
    status: 200,
    body: null,
    bytes: new Uint8Array(bytes),
    contentType: String(row.content_type),
  };
}

async function setAvatar(pool: SqlPool, actor: Actor, memberId: string, body: Record<string, unknown>, secret: string) {
  const uploadId = assertUuid(String(body.uploadId || body.upload_id || ''));
  const member = await loadMember(pool, memberId);
  assertCanWriteMember(actor, member);
  const saved = await withTx(pool, async client => {
    const grant = await client.query(`select * from photo_upload_grants where id = $1`, [uploadId]);
    if (!grant.rowCount || grant.rows[0].purpose !== 'avatar' || !grant.rows[0].consumed_at || grant.rows[0].linked_at) {
      throw new CrmError(400, 'bad_upload', 'Upload the photo before saving it.');
    }
    if (String(grant.rows[0].member_id) !== member.id) throw new CrmError(400, 'bad_upload', 'That upload is for a different member.');
    const blob = await client.query(
      `select content_type, byte_size, width, height from member_photo_blobs where storage_path = $1 and bucket = 'member-avatars'`,
      [grant.rows[0].storage_path],
    );
    if (!blob.rowCount) throw new CrmError(400, 'bad_upload', 'Upload the photo before saving it.');
    const width = blob.rows[0].width == null ? null : Number(blob.rows[0].width);
    const height = blob.rows[0].height == null ? null : Number(blob.rows[0].height);
    const thumb = width != null && height != null && width <= THUMB_EDGE && height <= THUMB_EDGE ? grant.rows[0].storage_path : null;
    await client.query(
      `update members
       set photo_storage_path = $2, avatar_thumb_path = $3, avatar_content_type = $4, avatar_bytes = $5,
           avatar_width = $6, avatar_height = $7, avatar_exif_stripped = true, photo_updated_at = now()
       where id = $1`,
      [member.id, grant.rows[0].storage_path, thumb, blob.rows[0].content_type, blob.rows[0].byte_size, width, height],
    );
    await client.query(`update photo_upload_grants set linked_at = now() where id = $1`, [uploadId]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
       values ($1, 'avatar.set', 'member', $2, $3)`,
      [actor.email, member.id, member.location_id],
    );
    const minor = await client.query(`select public.member_is_minor(birth_date) as minor from members where id = $1`, [member.id]);
    return { blob: blob.rows[0], thumb, minor: minor.rows[0].minor === true };
  });
  const view = readUrl(secret, 'member-avatars', `${member.family_id}/${member.id}/avatar`);
  return {
    status: 200,
    body: {
      memberId: member.id,
      contentType: saved.blob.content_type,
      byteSize: saved.blob.byte_size,
      width: saved.blob.width,
      height: saved.blob.height,
      exifStripped: true,
      viewUrl: view.url,
      thumbUrl: saved.thumb ? view.url : null,
      expiresAt: view.expiresAt,
      expiresInSeconds: view.expiresInSeconds,
      minor: saved.minor,
      audience: 'household',
      public: false,
    },
  };
}

async function getAvatar(pool: SqlPool, actor: Actor, memberId: string, secret: string) {
  const member = await loadMember(pool, memberId);
  assertCanReadMember(actor, member);
  const row = await pool.query(
    `select photo_storage_path, avatar_thumb_path, avatar_content_type, avatar_bytes, avatar_width, avatar_height,
            public.member_is_minor(birth_date) as minor
     from members where id = $1`,
    [member.id],
  );
  if (!row.rows[0]?.photo_storage_path) throw new CrmError(404, 'no_avatar', 'No profile photo yet.');
  const path = String(row.rows[0].photo_storage_path);
  const view = readUrl(secret, 'member-avatars', path);
  const thumb = row.rows[0].avatar_thumb_path ? readUrl(secret, 'member-avatars', String(row.rows[0].avatar_thumb_path)) : null;
  return {
    status: 200,
    body: {
      memberId: member.id,
      contentType: row.rows[0].avatar_content_type,
      byteSize: row.rows[0].avatar_bytes,
      width: row.rows[0].avatar_width,
      height: row.rows[0].avatar_height,
      exifStripped: true,
      viewUrl: view.url,
      thumbUrl: thumb ? thumb.url : null,
      expiresAt: view.expiresAt,
      expiresInSeconds: view.expiresInSeconds,
      minor: row.rows[0].minor === true,
      audience: 'household',
      public: false,
    },
  };
}

async function consent(pool: SqlPool, actor: Actor, method: string, body: Record<string, unknown>) {
  assertGuardian(actor);
  const familyId = familyIdFor(actor, String(body.familyId || body.family_id || ''));
  if (method === 'GET') {
    const row = await pool.query(`select id, photo_consent, photo_consent_at from families where id = $1`, [familyId]);
    if (!row.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    return {
      status: 200,
      body: { familyId, consent: row.rows[0].photo_consent === true, consentedAt: row.rows[0].photo_consent_at },
    };
  }
  if (typeof body.consent !== 'boolean') throw new CrmError(400, 'bad_consent', 'Send consent true or false.');
  await withTx(pool, async client => {
    const found = await client.query(`select id from families where id = $1`, [familyId]);
    if (!found.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    await client.query(
      `update families
       set photo_consent = $2,
           photo_consent_at = case when $2 then now() else null end,
           photo_consent_by = case when $2 then $3 else null end
       where id = $1`,
      [familyId, body.consent, actor.email],
    );
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id)
       values ($1, 'photo.consent', 'family', $2)`,
      [actor.email, familyId],
    );
  });
  const row = await pool.query(`select photo_consent, photo_consent_at from families where id = $1`, [familyId]);
  return {
    status: 200,
    body: { familyId, consent: row.rows[0].photo_consent === true, consentedAt: row.rows[0].photo_consent_at },
  };
}

async function staffQueue(pool: SqlPool, actor: Actor, search: URLSearchParams, secret: string) {
  if (!isStaff(actor)) throw new CrmError(403, 'forbidden', 'Staff only.');
  const locationId = search.get('locationId') || '';
  if (locationId && !canSeeLocation(actor, locationId)) return { status: 200, body: { photos: [] } };
  const status = search.get('status') || 'pending';
  const rows = await pool.query(
    `select ${PHOTO_COLUMNS}
     from member_photos p join members m on m.id = p.member_id
     where ($1 = '' or p.location_id = $1)
       and ($2::boolean or p.location_id = any($3::text[]))
       and (
         ($4 = 'all')
         or ($4 = 'featured' and p.featured = true and p.deleted_at is null)
         or ($4 <> 'featured' and p.moderation_status = $4)
       )
     order by p.created_at desc
     limit 200`,
    [locationId, actor.role === 'admin', actor.locationIds, status],
  );
  return { status: 200, body: { photos: rows.rows.map(row => photoJson(row, secret)) } };
}

async function moderate(pool: SqlPool, actor: Actor, photoId: string, body: Record<string, unknown>, secret: string) {
  if (!isStaff(actor)) throw new CrmError(403, 'forbidden', 'Staff only.');
  const id = assertUuid(photoId);
  const action = String(body.action || '');
  if (!['approve', 'hide', 'delete', 'feature', 'unfeature'].includes(action)) {
    throw new CrmError(400, 'bad_action', 'Action is approve, hide, delete, feature, or unfeature.');
  }
  const existing = await pool.query(
    `select p.*, f.photo_consent as live_consent
     from member_photos p join families f on f.id = p.family_id
     where p.id = $1`,
    [id],
  );
  if (!existing.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = existing.rows[0];
  if (actor.role !== 'admin' && !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  if (row.deleted_at && action !== 'delete') throw new CrmError(409, 'deleted', 'That photo was deleted.');
  if (action === 'feature') {
    if (row.moderation_status !== 'approved') throw new CrmError(409, 'not_approved', 'Approve the photo before featuring it.');
    if (row.live_consent !== true) throw new CrmError(409, 'consent_required', 'Featuring a photo needs the household photo consent.');
  }
  const next = action === 'approve' ? 'approved' : action === 'hide' ? 'hidden' : action === 'delete' ? 'deleted' : row.moderation_status;
  const featured = action === 'feature' ? true : action === 'unfeature' || action === 'hide' || action === 'delete' ? false : row.featured;
  try {
    await withTx(pool, async client => {
      await client.query(
        `update member_photos
         set moderation_status = $2,
             featured = $3,
             moderated_at = now(),
             moderated_by = $4,
             deleted_at = case when $2 = 'deleted' then coalesce(deleted_at, now()) else deleted_at end
         where id = $1`,
        [id, next, featured, actor.email],
      );
      await audit(client, actor, `photo.moderate.${action}`, id, String(row.location_id));
    });
  } catch (err) {
    rethrowDb(err);
  }
  const full = await pool.query(`select ${PHOTO_COLUMNS} from member_photos p join members m on m.id = p.member_id where p.id = $1`, [id]);
  return { status: 200, body: photoJson(full.rows[0], secret) };
}

export async function handleMemberMedia(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  rawBody?: Uint8Array;
  contentType?: string;
  pool: SqlPool;
  env: PhotoEnv;
}): Promise<{ status: number; body: unknown; bytes?: Uint8Array; contentType?: string }> {
  assertSandbox(input.env);
  const actor = requireActor(input.actor);
  const secret = photoSecret(input.env);
  const { method, parts, search, body, pool } = input;
  if (parts[1] === 'me' && parts[2] === 'photos' && parts[3] === 'upload-url' && method === 'POST') {
    return createGrant(pool, actor, body, secret);
  }
  if (isRawPhotoUpload(method, parts)) {
    return acceptUpload(pool, actor, parts[4], search, input.rawBody || new Uint8Array(), input.contentType || '', secret);
  }
  if (parts[1] === 'me' && parts[2] === 'photos' && parts[3] === 'file' && method === 'GET') {
    return readFile(pool, actor, search, secret);
  }
  if (parts[1] === 'me' && parts[2] === 'photos' && !parts[3] && method === 'POST') return createPhoto(pool, actor, body, secret);
  if (parts[1] === 'me' && parts[2] === 'photos' && !parts[3] && method === 'GET') return listPhotos(pool, actor, search, secret);
  if (parts[1] === 'me' && parts[2] === 'photos' && parts[3] && method === 'DELETE' && !parts[4]) return deletePhoto(pool, actor, parts[3]);
  if (parts[1] === 'me' && parts[2] === 'members' && parts[4] === 'avatar' && method === 'PUT') return setAvatar(pool, actor, parts[3], body, secret);
  if (parts[1] === 'me' && parts[2] === 'members' && parts[4] === 'avatar' && method === 'GET') return getAvatar(pool, actor, parts[3], secret);
  if (parts[1] === 'me' && parts[2] === 'photo-consent') return consent(pool, actor, method, method === 'GET' ? { familyId: search.get('familyId') || '' } : body);
  if (parts[1] === 'photos' && method === 'GET') return staffQueue(pool, actor, search, secret);
  if (parts[1] === 'photos' && parts[3] === 'moderation' && method === 'POST') return moderate(pool, actor, parts[2], body, secret);
  if (parts[1] === 'me' && parts[2] === 'members' && parts[4] === 'journey' && method === 'GET') return getJourney(pool, actor, parts[3], secret);
  if (parts[1] === 'me' && parts[2] === 'journey' && method === 'POST' && parts[3] === undefined) return createMilestone(pool, actor, null, body, secret);
  if (parts[1] === 'me' && parts[2] === 'journey' && method === 'POST' && parts[3] && !parts[4]) return createMilestone(pool, actor, parts[3], body, secret);
  if (parts[1] === 'me' && parts[2] === 'journey' && method === 'PATCH' && parts[3]) return patchMilestone(pool, actor, parts[3], body, secret);
  if (parts[1] === 'me' && parts[2] === 'journey' && method === 'DELETE' && parts[3] && !parts[4]) return deleteMilestone(pool, actor, parts[3]);
  if (parts[1] === 'me' && parts[2] === 'journey' && method === 'POST' && parts[4] === 'photos') return attachPhoto(pool, actor, parts[3], body, secret);
  if (parts[1] === 'me' && parts[2] === 'journey' && method === 'DELETE' && parts[4] === 'photos' && parts[5]) return detachPhoto(pool, actor, parts[3], parts[5]);
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}
