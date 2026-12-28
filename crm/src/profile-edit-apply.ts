/**
 * Real persistence for a single-member profile edit.
 *
 * The profile engine (ui/.. lib/profile-edit.js) validates field edits and the
 * role matrix, but it only ever worked against its in-memory SAMPLE book and
 * never touched the database. This applies a validated `edit` to the real
 * `members` row and writes a `profile_audit` trail.
 *
 * Validation is NOT reimplemented: a one-member engine `book` is built from the
 * real row and the SAME engine runs the edit, so the field cleaners and the
 * lead/instructor/parent field matrix are reused verbatim. The scalar members
 * columns persist; a staff note (member_notes, staff-only) and the emergency
 * contacts (member_contacts) persist too. The member photo reference
 * (members.photo_storage_path) and staff tags (entity_tags) also persist, and
 * are lead-only — the same roles the engine's field matrix allows them for. The
 * engine's cleanPhoto only knows the sample photo, so photo + tags are validated
 * and written here (like contacts), not through the engine. Household link/merge
 * stays preview-only here and is reported in unpersistedFields.
 *
 * Gated: staff edits need PROFILE_EDIT_ENABLED, a member/guardian self-edit needs
 * MEMBER_SELF_EDIT_ENABLED. With the flag off this validates and reports what
 * WOULD change, and writes nothing. Never charges, never calls an outside service.
 */
import '../lib/profile-edit.js';
import type { Actor } from './auth.ts';
import { canSeeLocation } from './auth.ts';
import { CrmError } from './errors.ts';
import { isLoginElsewhere } from './family-logins.ts';
import { chicagoToday } from './dates.ts';
import { guardPagePickup } from './gn-kids.ts';
import { beltFromText, currentBelt, programHint, promoteMember, sameBelt } from './promote.ts';
import { askTheSchool, payerOf } from './payer-scope.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { rankById } from './ranks.ts';

export type ProfileEditEnv = { PROFILE_EDIT_ENABLED?: string; MEMBER_SELF_EDIT_ENABLED?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Editable field -> members column. Only these scalar fields are persisted. */
const COLUMN: Record<string, string> = {
  firstName: 'first_name', lastName: 'last_name', preferredName: 'preferred_name',
  dob: 'birth_date', gender: 'gender', email: 'email',
  addressLine1: 'address_line1', addressCity: 'address_city', addressRegion: 'address_region', addressPostal: 'address_postal',
  locationId: 'location_id', brand: 'brand', program: 'program_label', rank: 'rank_label',
  beltSize: 'belt_size', uniformSize: 'uniform_size', startDate: 'started_on',
  medicalNotes: 'medical_notes', emailOptIn: 'email_opt_in', smsOptIn: 'sms_opt_in',
};
/** The DB columns we load into the engine member, keyed by engine field name. */
const SELECT_COLUMNS = 'id, family_id, location_id, first_name, last_name, preferred_name, birth_date::text as birth_date, gender, email, address_line1, address_city, address_region, address_postal, brand, program_label, rank_label, belt_size, uniform_size, started_on::text as started_on, medical_notes, email_opt_in, sms_opt_in';

type Engine = {
  apply: (action: string, input: Record<string, unknown>) => {
    ok: boolean; status?: number; code?: string; message?: string;
    member?: Record<string, unknown>;
    book?: { members: Array<Record<string, unknown>> };
    audit?: Array<Record<string, unknown>>;
  };
};
function engine(): Engine {
  const root = globalThis as typeof globalThis & { ProfileEdit?: Engine };
  if (!root.ProfileEdit) throw new CrmError(500, 'profile_engine_missing', 'Profile editing did not load.');
  return root.ProfileEdit;
}

/** lead | instructor | parent — mirrors profile-routes.profileRole, from the real actor. */
function roleOf(actor: Actor): 'lead' | 'instructor' | 'parent' {
  if (actor.role === 'admin' || actor.platformRole === 'owner' || actor.platformRole === 'school_lead') return 'lead';
  if (actor.role === 'guardian' || actor.role === 'member' || actor.platformRole === 'family') return 'parent';
  return 'instructor';
}

/** Map a DB members row to the engine's member shape (engine field names). */
function toEngineMember(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id), householdId: String(row.family_id), kind: 'student',
    firstName: row.first_name ?? '', lastName: row.last_name ?? '', preferredName: row.preferred_name ?? '',
    dob: row.birth_date ?? '', gender: row.gender ?? '', email: row.email ?? '',
    addressLine1: row.address_line1 ?? '', addressCity: row.address_city ?? '', addressRegion: row.address_region ?? '', addressPostal: row.address_postal ?? '',
    locationId: String(row.location_id), brand: row.brand ?? '', program: row.program_label ?? '', rank: row.rank_label ?? '',
    beltSize: row.belt_size ?? '', uniformSize: row.uniform_size ?? '', startDate: row.started_on ?? '',
    medicalNotes: row.medical_notes ?? '', emailOptIn: row.email_opt_in === true, smsOptIn: row.sms_opt_in === true,
    tags: [], photo: '', staffNotes: '',
  };
}

/** Coerce a validated engine value to what the DB column expects. */
function columnValue(field: string, value: unknown): unknown {
  if (field === 'emailOptIn' || field === 'smsOptIn') return value === true;
  if (field === 'dob' || field === 'startDate') return value ? String(value) : null;
  // nullable text: an emptied field becomes NULL (first/last name + locationId are never empty — the engine rejects that).
  const s = value == null ? '' : String(value);
  if (field === 'firstName' || field === 'lastName' || field === 'locationId') return s;
  return s === '' ? null : s;
}

export type ProfileEditOutcome = {
  ok: true;
  persisted: boolean;
  enabled: boolean;
  writeFlag: 'PROFILE_EDIT_ENABLED' | 'MEMBER_SELF_EDIT_ENABLED';
  memberId: string;
  changedFields: string[];
  unpersistedFields: string[];
};

const CONTACT_KINDS = ['emergency', 'pickup', 'other'];

type CleanContact = { kind: string; firstName: string; lastName: string; relationship: string | null; phone: string | null; email: string | null };

/**
 * Clean the emergency-contact rows the editor sends ({ name, relationship, ... }).
 * The client never sends a real phone (it is the literal "sample"), so a phone that
 * is not a real digit string is dropped. Each contact needs a name.
 */
function cleanContacts(raw: unknown[]): CleanContact[] {
  const out: CleanContact[] = [];
  for (const item of raw) {
    const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const full = String(row.name ?? '').trim();
    const first = String(row.firstName ?? '').trim();
    const last = String(row.lastName ?? '').trim();
    let firstName = first;
    let lastName = last;
    if (!firstName && full) {
      const parts = full.split(/\s+/);
      firstName = parts.shift() || '';
      lastName = parts.join(' ');
    }
    if (!firstName) continue; // a contact needs at least a name
    const kindRaw = String(row.kind ?? 'emergency');
    const kind = CONTACT_KINDS.indexOf(kindRaw) >= 0 ? kindRaw : 'emergency';
    const phoneRaw = String(row.phone ?? '').replace(/\D/g, '');
    out.push({
      kind,
      firstName: firstName.slice(0, 120),
      lastName: (lastName || '').slice(0, 120),
      relationship: row.relationship ? String(row.relationship).trim().slice(0, 120) || null : null,
      phone: phoneRaw.length >= 7 ? phoneRaw.slice(0, 20) : null, // "sample" → null
      email: row.email && String(row.email).indexOf('@') > 0 ? String(row.email).trim().slice(0, 200) : null,
    });
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Clean a member photo reference. This is the STORAGE PATH (the signed-upload
 * object key), never a public URL — it must satisfy members_photo_path_chk:
 * no http(s)://, no contact-scheme link, no '/object/public/', ≤300 chars. An empty value
 * clears the photo. The bytes themselves are uploaded to Storage out of band;
 * this only records which object the member's photo is.
 */
function cleanPhotoPath(value: unknown): string | null {
  const s = String(value ?? '').trim();
  if (s === '') return null;
  if (/https?:\/\//i.test(s) || /(?:tel|sms):/i.test(s) || s.indexOf('/object/public/') >= 0 || s.length > 300) {
    throw new CrmError(400, 'bad_photo', 'A photo reference must be a storage path, not a public URL.');
  }
  return s;
}

/** Brothers and sisters often share a parent's email. Another family's email would open that family's account. */
async function assertEmailFree(tx: Sql, email: string, familyId: string): Promise<void> {
  const taken = await tx.query(
    `select 1 from members where lower(email) = $1 and family_id <> $2
     union all
     select 1 from guardians g
      where (lower(g.email) = $1 or lower(g.secondary_email) = $1)
        and not exists (select 1 from guardian_families gf where gf.guardian_id = g.id and gf.family_id = $2)
     limit 1`,
    [email, familyId],
  );
  if (taken.rowCount || await isLoginElsewhere(tx, email, familyId)) throw new CrmError(409, 'email_in_use', 'Another family already uses that email.');
}

/**
 * A belt typed on the profile becomes a dated award, because the profile, the desk list, and the
 * member app all read awards first. Two edits on one day keep only the last one.
 */
async function applyRankEdit(client: Sql, actor: Actor, memberId: string, typed: string, program: string): Promise<void> {
  const now = await currentBelt(client, memberId);
  if (sameBelt(typed, now.name) || sameBelt(typed, now.label)) return;
  const own = now.canonicalId ? rankById(now.canonicalId)?.program || null : null;
  const hint = programHint(program);
  const canonicalId = (hint && beltFromText(typed, hint)) || (own && beltFromText(typed, own)) || beltFromText(typed, null);
  if (!canonicalId) {
    if (now.eventId) throw new CrmError(400, 'bad_rank', 'That belt is not on the list. Type it the way it appears on the belt chart, like Green - Decided.');
    await client.query(`update members set rank_label = $2 where id = $1`, [memberId, typed || null]);
    return;
  }
  if (canonicalId === now.canonicalId && now.eventId) return;
  const today = chicagoToday();
  await client.query(`delete from member_rank_events where member_id = $1 and awarded_on = $2::date and source_ref like 'profile:%'`, [memberId, today]);
  const award = await promoteMember(client, actor, {
    memberId, canonicalId, awardedOn: today, source: 'staff', sourceRef: `profile:${memberId}:${canonicalId}:${today}`,
  });
  if (!award.current) {
    throw new CrmError(409, 'rank_not_current', 'A higher belt was already recorded today, so this change would not show. Take that promotion back first.');
  }
}

/**
 * Apply a real single-member profile edit. Returns null when `memberId` is not a
 * real uuid (a sample id) so the caller falls back to the preview engine path.
 */
export async function applyRealProfileEdit(input: {
  pool: SqlPool;
  actor: Actor;
  env: ProfileEditEnv;
  body: Record<string, unknown>;
}): Promise<ProfileEditOutcome | null> {
  const memberId = String(input.body.memberId || '');
  if (!UUID.test(memberId)) return null;
  assertUuid(memberId);
  const role = roleOf(input.actor);
  const isSelf = role === 'parent';
  const writeFlag = isSelf ? 'MEMBER_SELF_EDIT_ENABLED' : 'PROFILE_EDIT_ENABLED';
  const flagOn = input.env[writeFlag] === '1';
  const patch = (input.body.patch && typeof input.body.patch === 'object') ? input.body.patch as Record<string, unknown> : {};
  if (!Object.keys(patch).length) throw new CrmError(400, 'empty', 'Nothing to save.');

  try {
    const found = await input.pool.query(`select ${SELECT_COLUMNS} from members where id = $1`, [memberId]);
    if (!found.rowCount) throw new CrmError(404, 'not_found', 'That member is not on file.');
    const row = found.rows[0] as Record<string, unknown>;

    // Real authorization against the live row (the engine's sample book can't do this).
    if (isSelf) {
      if (!(input.actor.familyIds || []).includes(String(row.family_id))) throw new CrmError(403, 'forbidden', 'That member is outside your family.');
    } else if (!canSeeLocation(input.actor, String(row.location_id))) {
      throw new CrmError(403, 'forbidden', 'That member is outside your schools.');
    }

    // A student's email signs in to the family's account too (parent-identity.ts), so staff
    // who are not leads cannot change it, the same rule guardian-edit.ts has for parents.
    const emailOf = (value: unknown) => String(value ?? '').trim().toLowerCase();
    const newEmail = 'email' in patch && emailOf(patch.email) !== emailOf(row.email) ? emailOf(patch.email) : null;
    if (newEmail !== null && role === 'instructor') {
      throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can change a student’s email, because it opens the family’s account.');
    }

    // Two payers: one parent cannot take over, or hand themselves, an address the other one uses.
    if (isSelf && (newEmail !== null || Array.isArray(input.body.contacts))) {
      const scope = await payerOf(input.pool, input.actor, String(row.family_id));
      if (scope.separate) {
        if (Array.isArray(input.body.contacts)) throw new CrmError(409, 'use_contacts', 'Change your own contacts under Contacts.');
        const others = (await input.pool.query(
          `select lower(g.email) as email, lower(g.secondary_email) as second from guardians g join guardian_families gf on gf.guardian_id = g.id
            where gf.family_id = $1 and g.id::text <> $2`, [row.family_id, scope.selfId || ''])).rows.flatMap(other => [other.email, other.second]).filter(Boolean);
        if (others.includes(emailOf(row.email)) || others.includes(newEmail)) throw askTheSchool();
      }
    }

    // Validate + apply through the shared engine using a one-member book.
    const before = toEngineMember(row);
    const book = {
      next: 100,
      households: [{ id: String(row.family_id), name: '', address: {
        line1: row.address_line1 ?? '', city: row.address_city ?? '', region: row.address_region ?? '', postal: row.address_postal ?? '',
      }, billingId: '', archivedAt: '', mergedInto: '' }],
      members: [JSON.parse(JSON.stringify(before))],
      contacts: [],
      audit: [],
    };
    const today = typeof input.body.today === 'string' ? input.body.today : new Date().toISOString().slice(0, 10);
    const at = typeof input.body.at === 'string' ? input.body.at : new Date().toISOString();
    // photo + tags are lead-only and persisted here, not by the engine (its cleanPhoto
    // only accepts the sample photo). For a lead, strip them from the engine patch and
    // handle them below; for any other role leave them in so the engine's field matrix
    // rejects them exactly as before.
    const canRel = role === 'lead';
    const enginePatch: Record<string, unknown> = { ...patch };
    if (canRel) { delete enginePatch.photo; delete enginePatch.tags; }
    // Run the engine only for the scalar/other fields. A pure photo/tags edit leaves
    // enginePatch empty (the engine rejects an empty patch), so skip it and carry the
    // row forward unchanged; the photo/tags blocks below do their own validation.
    let after: Record<string, unknown> = before;
    let result: ReturnType<Engine['apply']> = { ok: true };
    if (Object.keys(enginePatch).length) {
      result = engine().apply('edit', {
        actor: { role, familyIds: [String(row.family_id)], email: input.actor.email, name: input.actor.email },
        memberId, patch: enginePatch, today, at, book,
      });
      if (!result.ok) throw new CrmError(result.status || 400, result.code || 'bad_profile', result.message || 'Check the profile fields.');
      after = result.member || (result.book && result.book.members[0]) || {};
    }

    if ('locationId' in patch && String(after.locationId) !== String(row.location_id)) {
      if (!canSeeLocation(input.actor, String(after.locationId))) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
      // Changing only the student would leave the plan and the billing at the old school.
      const billed = await input.pool.query(
        `select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id
          where mm.member_id = $1 and ms.status::text in ('active', 'hold', 'past_due', 'pending_cancel') limit 1`,
        [memberId],
      );
      if (billed.rowCount) throw new CrmError(409, 'use_transfer', 'This student has a membership. Use Transfer so the plan and billing move too.');
    }

    // What changed, split into persistable scalar columns vs the rest.
    const changedFields: string[] = [];
    const unpersistedFields: string[] = [];
    const sets: Array<{ col: string; val: unknown }> = [];
    const RELATIONAL = new Set(['staffNotes', 'photo', 'tags']);
    for (const field of Object.keys(patch)) {
      if (field in COLUMN) { changedFields.push(field); if (field !== 'rank') sets.push({ col: COLUMN[field], val: columnValue(field, after[field]) }); continue; }
      if (canRel && RELATIONAL.has(field)) continue; // handled below
      if (field === 'staffNotes') continue; // staff note — handled below
      unpersistedFields.push(field); // household ops etc. stay preview-only (noted)
    }

    // Lead-only relational edits: the member photo reference + the staff tag set.
    const hasPhoto = canRel && 'photo' in patch;
    const photoPath = hasPhoto ? cleanPhotoPath(patch.photo) : null;
    let tagIds: string[] | null = null;
    if (canRel && 'tags' in patch) {
      const raw = Array.isArray(patch.tags) ? (patch.tags as unknown[]) : [];
      const ids = [...new Set(raw.map((t) => String(t)))].slice(0, 50);
      for (const id of ids) if (!UUID.test(id)) throw new CrmError(400, 'bad_tag', 'A tag must be a tag id.');
      // Validate existence, not archived, and in the actor's schools (a null-location tag is global).
      const tagRows = ids.length ? (await input.pool.query(`select id, location_id from tags where id = any($1::uuid[]) and archived = false`, [ids])).rows as Array<Record<string, unknown>> : [];
      const seen = new Map(tagRows.map((r) => [String(r.id), r.location_id == null ? null : String(r.location_id)]));
      for (const id of ids) {
        if (!seen.has(id)) throw new CrmError(400, 'bad_tag', 'A tag is unknown or archived.');
        const loc = seen.get(id)!;
        if (loc && input.actor.role !== 'admin' && !canSeeLocation(input.actor, loc)) throw new CrmError(403, 'forbidden', 'A tag is outside your schools.');
      }
      tagIds = ids;
    }
    const hasTags = tagIds != null;

    // Relational edits that DO persist now: a staff note and the emergency contacts.
    const noteBody = typeof patch.staffNotes === 'string' ? (patch.staffNotes as string).trim() : '';
    const hasNote = noteBody.length > 0;
    const rawContacts = Array.isArray(input.body.contacts) ? (input.body.contacts as unknown[]) : null;
    const contacts = rawContacts ? cleanContacts(rawContacts) : null;
    const hasContacts = contacts != null; // a provided array (even empty) means "set the contacts"

    if (!flagOn || (!sets.length && !('rank' in patch) && !hasNote && !hasContacts && !hasPhoto && !hasTags)) {
      if (hasNote) unpersistedFields.push('staffNotes');
      if (hasContacts) unpersistedFields.push('contacts');
      if (hasPhoto) unpersistedFields.push('photo');
      if (hasTags) unpersistedFields.push('tags');
      return { ok: true, persisted: false, enabled: flagOn, writeFlag, memberId, changedFields, unpersistedFields };
    }

    // Persist: the member UPDATE (+ audit) when scalars changed, a member_notes row
    // for a staff note, and a replace of this member's emergency contacts.
    const auditRows = (result.audit || []).filter(a => a.field && (a.field as string) in COLUMN);
    await withTx(input.pool, async (tx: Sql) => {
      if ('rank' in patch) await applyRankEdit(tx, input.actor, memberId, String(after.rank || ''), String(after.program || ''));
      if (sets.length) {
        if (newEmail) await assertEmailFree(tx, newEmail, String(row.family_id));
        const assignments = sets.map((s, i) => `${s.col} = $${i + 2}`).join(', ');
        await tx.query(`update members set ${assignments} where id = $1`, [memberId, ...sets.map(s => s.val)]);
      }
      for (const a of auditRows) {
        await tx.query(
          `insert into profile_audit
             (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
           values ($1,$2,$3,'profile.edit','member',$4,$5,$6,$7,$8,$9,$10)`,
          [
            input.actor.email, role, isSelf ? 'parent' : 'staff',
            memberId, String(row.family_id), String(a.field),
            a.from == null ? null : String(a.from), a.to == null ? null : String(a.to),
            isSelf, String(row.location_id),
          ],
        );
      }
      if (hasNote) {
        // Append a staff note (internal; never shown to families). A parent self-edit
        // cannot write staff notes, so this is staff-only.
        if (!isSelf) {
          // Exactly one of member_id/lead_id/family_id may be set (table CHECK).
          await tx.query(
            `insert into member_notes (member_id, body, pinned) values ($1, $2, false)`,
            [memberId, noteBody.slice(0, 4000)],
          );
        }
      }
      if (hasContacts && contacts) {
        // Replace this member's emergency contacts.
        await guardPagePickup(tx, input.actor, String(row.family_id), contacts.filter(c => c.kind === 'pickup').map(c => ({ name: `${c.firstName} ${c.lastName}`, memberId })));
        await tx.query(`delete from member_contacts where member_id = $1 and added_by is null`, [memberId]);
        for (let i = 0; i < contacts.length; i++) {
          const c = contacts[i];
          await tx.query(
            `insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone, email, relationship, sort_order)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [String(row.family_id), memberId, c.kind, c.firstName, c.lastName, c.phone, c.email, c.relationship, i],
          );
        }
      }
      if (hasPhoto) {
        // Record the photo's storage path (or clear it). Bytes live in Storage.
        await tx.query(
          `update members set photo_storage_path = $2, photo_updated_at = case when $2 is null then null else now() end where id = $1`,
          [memberId, photoPath],
        );
      }
      if (hasTags && tagIds) {
        // Replace the member's STAFF tag set, leaving automation/bulk/task/form tags
        // in place. The (tag_id, member_id) unique index means a tag can appear once
        // per member regardless of source, so add only tags not already present.
        await tx.query(`delete from entity_tags where member_id = $1 and source = 'staff' and tag_id <> all($2::uuid[])`, [memberId, tagIds]);
        if (tagIds.length) {
          await tx.query(
            `insert into entity_tags (tag_id, member_id, source)
             select t, $1, 'staff' from unnest($2::uuid[]) as t
             where not exists (select 1 from entity_tags e where e.member_id = $1 and e.tag_id = t)`,
            [memberId, tagIds],
          );
        }
      }
    });
    if (hasNote && !isSelf) changedFields.push('staffNotes');
    else if (hasNote) unpersistedFields.push('staffNotes');
    if (hasContacts) changedFields.push('contacts');
    if (hasPhoto) changedFields.push('photo');
    if (hasTags) changedFields.push('tags');
    return { ok: true, persisted: true, enabled: true, writeFlag, memberId, changedFields, unpersistedFields };
  } catch (err) {
    if (err instanceof CrmError) throw err;
    throw rethrowDb(err);
  }
}
