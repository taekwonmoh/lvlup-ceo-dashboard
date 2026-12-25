/**
 * Digital scrapbook. Generated milestones come from rank history, belt tests,
 * tournaments, event attendance, and certificates. Households add custom rows
 * and attach photos they already uploaded.
 * Minors stay household + staff. Nothing on the timeline is a public page.
 */
import type { Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertNoPhoneText } from './names.ts';
import { assertLocationId } from './automations.ts';
import { THUMB_EDGE } from './photo-bytes.ts';
import { readUrl } from './photo-sign.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { assertCanReadMember, assertCanWriteMember, isStaff, loadMember, requireActor, type MemberRow } from './household.ts';

type MilestoneSeed = {
  type: string;
  date: string;
  title: string;
  result: string | null;
  locationId: string | null;
  rankId: string | null;
  stripeName: string | null;
  source: string;
  sourceId: string;
};

const TEST_RESULT: Record<string, string> = {
  passed: 'Passed',
  not_passed: 'Not passed',
  no_show: 'No show',
};

function dateOnly(value: unknown): string {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new CrmError(400, 'bad_date', 'Use a YYYY-MM-DD date.');
  const year = Number(text.slice(0, 4));
  if (year < 1990 || year > 2035) throw new CrmError(400, 'bad_date', 'That date is outside the scrapbook range.');
  return text;
}

function titleOf(value: unknown): string {
  const title = String(value || '').trim();
  if (!title || title.length > 140) throw new CrmError(400, 'bad_title', 'Add a title under 140 characters.');
  assertNoPhoneText(title, 'Titles cannot include phone numbers.');
  return title;
}

function optionalText(value: unknown, max: number, code: string, label: string): string | null {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > max) throw new CrmError(400, code, `${label} must be under ${max} characters.`);
  assertNoPhoneText(text, `${label} cannot include phone numbers.`);
  return text;
}

async function audit(db: Sql, actor: Actor, action: string, id: string, locationId: string | null) {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
     values ($1, $2, 'journey_milestone', $3, $4)`,
    [actor.email, action, id, locationId],
  );
}

async function upsertSeed(db: Sql, member: MemberRow, seed: MilestoneSeed) {
  const title = seed.title.trim().slice(0, 140);
  await db.query(
    `insert into journey_milestones (
       member_id, family_id, location_id, milestone_type, occurred_on, title, result,
       rank_id, stripe_name, source, source_id, subject_is_minor, audience
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, 'household')
     on conflict (member_id, source, source_id) where source_id is not null and deleted_at is null
     do update set
       location_id = excluded.location_id,
       milestone_type = excluded.milestone_type,
       occurred_on = excluded.occurred_on,
       title = excluded.title,
       result = case when journey_milestones.member_edited then journey_milestones.result else excluded.result end,
       rank_id = excluded.rank_id,
       stripe_name = excluded.stripe_name,
       updated_at = now()`,
    [
      member.id, member.family_id, seed.locationId, seed.type, seed.date, title, seed.result,
      seed.rankId, seed.stripeName, seed.source, seed.sourceId,
    ],
  );
}

export async function syncJourney(db: Sql, member: MemberRow) {
  const started = await db.query(
    `select coalesce(min(ms.started_on), (m.created_at at time zone 'America/Chicago')::date)::text as occurred_on,
            m.location_id, l.name as school
     from members m
     join locations l on l.id = m.location_id
     left join membership_members mm on mm.member_id = m.id
     left join memberships ms on ms.id = mm.membership_id
     where m.id = $1
     group by m.created_at, m.location_id, l.name`,
    [member.id],
  );
  const start = started.rows[0];
  if (start) {
    await upsertSeed(db, member, {
      type: 'start',
      date: String(start.occurred_on),
      title: `Started at ${start.school}`,
      result: null,
      locationId: String(start.location_id),
      rankId: null,
      stripeName: null,
      source: 'membership_start',
      sourceId: member.id,
    });
  }

  const ranks = await db.query(
    `select e.id::text as id, e.awarded_on::text as awarded_on, e.stripe_name, e.rank_id::text as rank_id, rk.name
     from member_rank_events e
     join ranks rk on rk.id = e.rank_id
     where e.member_id = $1`,
    [member.id],
  );
  for (const row of ranks.rows) {
    const stripe = row.stripe_name ? String(row.stripe_name) : null;
    await upsertSeed(db, member, {
      type: 'rank_promotion',
      date: String(row.awarded_on),
      title: stripe ? `${row.name} · ${stripe}` : String(row.name),
      result: null,
      locationId: member.location_id,
      rankId: String(row.rank_id),
      stripeName: stripe,
      source: 'member_rank_events',
      sourceId: String(row.id),
    });
  }

  const tests = await db.query(
    `select r.id::text as id, t.held_on::text as held_on, t.location_id, r.status
     from testing_registrations r
     join testing_events t on t.id = r.testing_event_id
     where r.member_id = $1 and r.status in ('passed', 'not_passed', 'no_show')`,
    [member.id],
  );
  for (const row of tests.rows) {
    await upsertSeed(db, member, {
      type: 'belt_test',
      date: String(row.held_on),
      title: 'Belt test',
      result: TEST_RESULT[String(row.status)] || null,
      locationId: String(row.location_id),
      rankId: null,
      stripeName: null,
      source: 'testing_registrations',
      sourceId: String(row.id),
    });
  }

  const events = await db.query(
    `select er.id::text as id, coalesce(e.starts_on, current_date)::text as occurred_on,
            e.location_id, e.name, e.event_type
     from event_registrations er
     join events e on e.id = er.event_id
     where er.member_id = $1
       and coalesce(er.status, 'registered') = 'registered'
       and e.cancelled_at is null
       and coalesce(e.starts_on, $2::date) <= $2::date`,
    [member.id, chicagoToday()],
  );
  // A page for a signup that was canceled, or for a day that has not come yet, comes off. One the family wrote on or put a photo on stays.
  await db.query(
    `update journey_milestones j set deleted_at = now()
      where j.member_id = $1 and j.source = 'event_registrations' and j.deleted_at is null and not j.member_edited
        and not (j.source_id = any($2::uuid[]))
        and not exists (select 1 from journey_milestone_photos p where p.milestone_id = j.id)`,
    [member.id, events.rows.map(row => String(row.id))],
  );
  for (const row of events.rows) {
    const eventType = String(row.event_type || '');
    const type = eventType === 'tournament' ? 'tournament' : eventType === 'belt_test' ? 'belt_test' : 'event';
    await upsertSeed(db, member, {
      type,
      date: String(row.occurred_on),
      title: String(row.name || 'Event'),
      result: null,
      locationId: row.location_id ? String(row.location_id) : member.location_id,
      rankId: null,
      stripeName: null,
      source: 'event_registrations',
      sourceId: String(row.id),
    });
  }

  const certificates = await db.query(
    `select c.id::text as id, (c.created_at at time zone 'America/Chicago')::date::text as occurred_on, c.rank_id::text as rank_id, rk.name
     from certificate_jobs c
     join ranks rk on rk.id = c.rank_id
     where c.member_id = $1`,
    [member.id],
  );
  for (const row of certificates.rows) {
    await upsertSeed(db, member, {
      type: 'certificate',
      date: String(row.occurred_on),
      title: `${row.name} certificate`,
      result: null,
      locationId: member.location_id,
      rankId: String(row.rank_id),
      stripeName: null,
      source: 'certificate_jobs',
      sourceId: String(row.id),
    });
  }
}

function photoView(secret: string, row: Record<string, any>, staff: boolean) {
  const minor = row.subject_is_minor === true;
  const featured = row.featured === true;
  const consent = row.household_consent === true;
  const approved = row.moderation_status === 'approved';
  const isPublic = !minor && featured && consent && approved && row.audience === 'recap';
  const full = readUrl(secret, String(row.bucket), String(row.storage_path));
  const smallEnough = row.width != null && row.height != null && Number(row.width) <= THUMB_EDGE && Number(row.height) <= THUMB_EDGE;
  const thumbPath = row.thumb_path ? String(row.thumb_path) : (smallEnough ? String(row.storage_path) : null);
  const thumb = thumbPath ? readUrl(secret, String(row.bucket), thumbPath) : null;
  return {
    id: row.id,
    memberId: row.member_id,
    caption: row.caption,
    contextType: row.context_type,
    contentType: row.content_type,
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
    staffOnly: staff && (row.moderation_status === 'hidden' || row.moderation_status === 'deleted'),
  };
}

async function milestonePhotos(db: Sql, ids: string[], staff: boolean, secret: string) {
  const grouped = new Map<string, ReturnType<typeof photoView>[]>();
  if (!ids.length) return grouped;
  const rows = await db.query(
    `select l.milestone_id, p.id, p.member_id, p.caption, p.bucket, p.storage_path, p.thumb_path,
            p.content_type, p.width, p.height, p.subject_is_minor, p.household_consent,
            p.moderation_status, p.featured, p.audience, p.context_type
     from journey_milestone_photos l
     join member_photos p on p.id = l.photo_id
     where l.milestone_id = any($1::uuid[])
       and p.deleted_at is null
       and ($2::boolean or p.moderation_status not in ('hidden', 'deleted'))
     order by l.attached_at`,
    [ids, staff],
  );
  for (const row of rows.rows) {
    const list = grouped.get(String(row.milestone_id)) || [];
    list.push(photoView(secret, row, staff));
    grouped.set(String(row.milestone_id), list);
  }
  return grouped;
}

async function readJourney(db: Sql, actor: Actor, member: MemberRow, secret: string) {
  // Looking as a parent must not write their journey for them.
  if (!actor.viewAs) await syncJourney(db, member);
  const staff = isStaff(actor);
  const header = await db.query(
    `select public.member_is_minor(m.birth_date) as minor,
            f.photo_consent,
            m.photo_storage_path, m.avatar_thumb_path, m.avatar_width, m.avatar_height
     from members m
     join families f on f.id = m.family_id
     where m.id = $1`,
    [member.id],
  );
  const top = header.rows[0] || {};
  const rows = await db.query(
    `select j.id, j.milestone_type, j.occurred_on::text as occurred_on, j.title, j.result,
            j.location_id, j.rank_id, j.stripe_name, j.notes, j.source, j.subject_is_minor,
            j.audience, rk.name as rank_name, rk.canonical_id
     from journey_milestones j
     left join ranks rk on rk.id = j.rank_id
     where j.member_id = $1 and j.deleted_at is null
     order by j.occurred_on desc, j.created_at desc`,
    [member.id],
  );
  const photos = await milestonePhotos(db, rows.rows.map(row => String(row.id)), staff, secret);
  const avatarPath = top.photo_storage_path ? String(top.photo_storage_path) : null;
  const avatar = avatarPath ? readUrl(secret, 'member-avatars', avatarPath) : null;
  const thumbPath = top.avatar_thumb_path ? String(top.avatar_thumb_path) : null;
  const minor = top.minor === true;
  return {
    memberId: member.id,
    minor,
    audience: 'household',
    public: false,
    householdConsent: top.photo_consent === true,
    avatar: avatar ? {
      viewUrl: avatar.url,
      thumbUrl: thumbPath ? readUrl(secret, 'member-avatars', thumbPath).url : null,
      expiresAt: avatar.expiresAt,
      expiresInSeconds: avatar.expiresInSeconds,
      width: top.avatar_width,
      height: top.avatar_height,
      public: false,
      audience: 'household',
    } : null,
    milestones: rows.rows.map(row => ({
      id: row.id,
      memberId: member.id,
      type: row.milestone_type,
      date: row.occurred_on,
      locationId: row.location_id,
      title: row.title,
      result: row.result,
      rankId: row.rank_id,
      rankName: row.rank_name,
      canonicalRankId: row.canonical_id,
      stripeName: row.stripe_name,
      notes: row.notes,
      source: row.source,
      generated: row.source !== 'member',
      minor: row.subject_is_minor === true,
      audience: 'household',
      public: false,
      photos: photos.get(String(row.id)) || [],
    })),
  };
}

export async function getJourney(pool: SqlPool, actorIn: Actor | null, memberId: string, secret: string) {
  const actor = requireActor(actorIn);
  const member = await loadMember(pool, memberId);
  assertCanReadMember(actor, member);
  const body = await withTx(pool, client => readJourney(client, actor, member, secret));
  return { status: 200, body };
}

async function rankOrNull(db: Sql, value: unknown) {
  if (value == null || value === '') return null;
  const id = assertUuid(String(value));
  const found = await db.query(`select id from ranks where id = $1`, [id]);
  if (!found.rowCount) throw new CrmError(400, 'bad_rank', 'Unknown rank.');
  return id;
}

export async function createMilestone(pool: SqlPool, actorIn: Actor | null, milestoneId: string | null, body: Record<string, unknown>, secret: string) {
  const actor = requireActor(actorIn);
  if (body.type != null && body.type !== 'custom') {
    throw new CrmError(400, 'custom_only', 'Households can add custom scrapbook entries. Rank, test, and event rows are added from the studio record.');
  }
  const explicit = body.memberId || body.member_id;
  const member = await loadMember(pool, String(explicit || milestoneId || ''));
  assertCanWriteMember(actor, member);
  const id = explicit && milestoneId ? assertUuid(milestoneId) : null;
  const title = titleOf(body.title);
  const date = dateOnly(body.date || body.occurredOn);
  const locationId = body.locationId || body.location_id ? assertLocationId(String(body.locationId || body.location_id)) : null;
  const result = optionalText(body.result, 80, 'bad_result', 'Result');
  const notes = optionalText(body.notes, 1000, 'bad_note', 'Notes');
  try {
    const saved = await withTx(pool, async client => {
      const rankId = await rankOrNull(client, body.rankId || body.rank_id);
      if (id) {
        const existing = await client.query(`select 1 from journey_milestones where id = $1`, [id]);
        if (existing.rowCount) throw new CrmError(409, 'conflict', 'That scrapbook entry already exists.');
      }
      const inserted = await client.query(
        `insert into journey_milestones (
           id, member_id, family_id, location_id, milestone_type, occurred_on, title, result,
           rank_id, notes, source, created_by_email
         ) values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, 'custom', $5, $6, $7, $8, $9, 'member', $10)
         returning id, location_id`,
        [id, member.id, member.family_id, locationId, date, title, result, rankId, notes, actor.email],
      );
      const createdId = String(inserted.rows[0].id);
      await audit(client, actor, 'journey.create', createdId, inserted.rows[0].location_id ? String(inserted.rows[0].location_id) : member.location_id);
      const journey = await readJourney(client, actor, member, secret);
      return journey.milestones.find(row => row.id === createdId) || null;
    });
    if (!saved) throw new CrmError(500, 'error', 'The scrapbook entry was not saved.');
    return { status: 201, body: saved };
  } catch (err) {
    rethrowDb(err);
  }
}

export async function patchMilestone(pool: SqlPool, actorIn: Actor | null, milestoneId: string, body: Record<string, unknown>, secret: string) {
  const actor = requireActor(actorIn);
  const id = assertUuid(milestoneId);
  try {
    const saved = await withTx(pool, async client => {
      const existing = await client.query(
        `select id, member_id, source, location_id from journey_milestones where id = $1 and deleted_at is null`,
        [id],
      );
      if (!existing.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      const member = await loadMember(client, String(existing.rows[0].member_id));
      assertCanWriteMember(actor, member);
      const generated = existing.rows[0].source !== 'member';
      if (generated && (body.title != null || body.date != null || body.locationId != null || body.type != null)) {
        throw new CrmError(400, 'generated_milestone', 'Studio rows keep their title and date. You can add a result and a note.');
      }
      const result = body.result === undefined ? undefined : optionalText(body.result, 80, 'bad_result', 'Result');
      const notes = body.notes === undefined ? undefined : optionalText(body.notes, 1000, 'bad_note', 'Notes');
      if (!generated) {
        const title = body.title == null ? null : titleOf(body.title);
        const date = body.date == null && body.occurredOn == null ? null : dateOnly(body.date || body.occurredOn);
        const locationId = body.locationId == null && body.location_id == null
          ? undefined
          : (body.locationId === '' || body.location_id === '' ? null : assertLocationId(String(body.locationId || body.location_id)));
        const rankId = body.rankId === undefined && body.rank_id === undefined ? undefined : await rankOrNull(client, body.rankId || body.rank_id);
        await client.query(
          `update journey_milestones
           set title = coalesce($2, title),
               occurred_on = coalesce($3::date, occurred_on),
               location_id = case when $4::boolean then $5 else location_id end,
               result = case when $6::boolean then $7 else result end,
               notes = case when $8::boolean then $9 else notes end,
               rank_id = case when $10::boolean then $11 else rank_id end,
               member_edited = true
           where id = $1`,
          [id, title, date, locationId !== undefined, locationId ?? null, result !== undefined, result ?? null, notes !== undefined, notes ?? null, rankId !== undefined, rankId ?? null],
        );
      } else {
        await client.query(
          `update journey_milestones
           set result = case when $2::boolean then $3 else result end,
               notes = case when $4::boolean then $5 else notes end,
               member_edited = true
           where id = $1`,
          [id, result !== undefined, result ?? null, notes !== undefined, notes ?? null],
        );
      }
      await audit(client, actor, 'journey.update', id, member.location_id);
      const journey = await readJourney(client, actor, member, secret);
      return journey.milestones.find(row => row.id === id) || null;
    });
    if (!saved) throw new CrmError(404, 'not_found', 'Not found.');
    return { status: 200, body: saved };
  } catch (err) {
    rethrowDb(err);
  }
}

export async function deleteMilestone(pool: SqlPool, actorIn: Actor | null, milestoneId: string) {
  const actor = requireActor(actorIn);
  const id = assertUuid(milestoneId);
  const existing = await pool.query(
    `select id, member_id, source, location_id from journey_milestones where id = $1 and deleted_at is null`,
    [id],
  );
  if (!existing.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  if (existing.rows[0].source !== 'member') {
    throw new CrmError(409, 'generated_milestone', 'Studio rows stay on the scrapbook. You can add a note, or hide a photo.');
  }
  const member = await loadMember(pool, String(existing.rows[0].member_id));
  assertCanWriteMember(actor, member);
  await withTx(pool, async client => {
    await client.query(`update journey_milestones set deleted_at = now() where id = $1`, [id]);
    await audit(client, actor, 'journey.delete', id, member.location_id);
  });
  return { status: 200, body: { id, deleted: true } };
}

export async function attachPhoto(pool: SqlPool, actorIn: Actor | null, milestoneId: string, body: Record<string, unknown>, secret: string) {
  const actor = requireActor(actorIn);
  const id = assertUuid(milestoneId);
  const photoId = assertUuid(String(body.photoId || body.photo_id || ''));
  try {
    const saved = await withTx(pool, async client => {
      const milestone = await client.query(
        `select id, member_id, location_id from journey_milestones where id = $1 and deleted_at is null`,
        [id],
      );
      if (!milestone.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      const member = await loadMember(client, String(milestone.rows[0].member_id));
      assertCanWriteMember(actor, member);
      const photo = await client.query(
        `select id, member_id, moderation_status, deleted_at from member_photos where id = $1`,
        [photoId],
      );
      if (!photo.rowCount || photo.rows[0].deleted_at || photo.rows[0].moderation_status === 'deleted' || photo.rows[0].moderation_status === 'hidden') {
        throw new CrmError(404, 'not_found', 'Not found.');
      }
      if (String(photo.rows[0].member_id) !== member.id) throw new CrmError(409, 'photo_member_mismatch', 'That photo belongs to a different member.');
      await client.query(
        `insert into journey_milestone_photos (milestone_id, photo_id) values ($1, $2)`,
        [id, photoId],
      );
      await audit(client, actor, 'journey.photo.attach', id, member.location_id);
      const journey = await readJourney(client, actor, member, secret);
      return journey.milestones.find(row => row.id === id) || null;
    });
    return { status: 200, body: saved };
  } catch (err) {
    rethrowDb(err);
  }
}

export async function detachPhoto(pool: SqlPool, actorIn: Actor | null, milestoneId: string, photoId: string) {
  const actor = requireActor(actorIn);
  const id = assertUuid(milestoneId);
  const photo = assertUuid(photoId);
  const milestone = await pool.query(
    `select member_id, location_id from journey_milestones where id = $1 and deleted_at is null`,
    [id],
  );
  if (!milestone.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const member = await loadMember(pool, String(milestone.rows[0].member_id));
  assertCanWriteMember(actor, member);
  const removed = await pool.query(
    `delete from journey_milestone_photos where milestone_id = $1 and photo_id = $2`,
    [id, photo],
  );
  if (!removed.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  await audit(pool, actor, 'journey.photo.detach', id, member.location_id);
  return { status: 200, body: { id, photoId: photo, detached: true } };
}
