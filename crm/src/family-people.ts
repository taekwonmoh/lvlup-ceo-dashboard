/**
 * What goes along when students change household: their photos, their event sign-ups, and the people on
 * the contact list.
 *
 * Photos are opened by the household they were saved under, so they always follow the student. The
 * household a student left can no longer open them, and the one they are in now can.
 *
 * People are different. `all` is for staff who merge two records of one family: everybody comes along,
 * with the sign-in they were given. `safety` is for two homes that become one account, or an adult who
 * leaves one: only who to call and who may pick up comes along. The rest stays on the old household for
 * staff. What the other home typed in is then shown to the new one the way a school's own contact is,
 * with the phone and email hidden.
 */
import type { Actor } from './auth.ts';
import { sharedBills } from './family-payment-history.ts';
import { queueFamilyMail } from './family-account-mail.ts';
import { familyParents, familySchool } from './family-logins.ts';
import { featureOn } from './feature-flags.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';

type Row = Record<string, any>;
const str = (value: unknown) => String(value ?? '').trim();
const HIDDEN = `added_by = case when added_by = 'family' then 'staff' else added_by end`;

/** After the students moved. The photo rules read the consent of the household they are in now. */
export async function photosFollow(tx: Sql, memberIds: string[]): Promise<void> {
  if (!memberIds.length) return;
  await tx.query(
    `update member_photos p set family_id = m.family_id, featured = p.featured and f.photo_consent is true
       from members m join families f on f.id = m.family_id where p.member_id = m.id and m.id = any($1::uuid[]) and p.family_id <> m.family_id`, [memberIds],
  );
  for (const table of ['member_photo_blobs', 'photo_upload_grants', 'journey_milestones']) {
    await tx.query(`update ${table} t set family_id = m.family_id from members m where t.member_id = m.id and m.id = any($1::uuid[]) and t.family_id <> m.family_id`, [memberIds]);
  }
}

/**
 * After the students moved. The emails about a sign-up, such as a spot from the waitlist or another
 * date, go to the household on it, and the one that closed has nobody left. Payments stay where they are.
 */
export async function signUpsFollow(tx: Sql, memberIds: string[]): Promise<void> {
  if (!memberIds.length) return;
  await tx.query(
    `update event_registrations r set family_id = m.family_id from members m where r.member_id = m.id and m.id = any($1::uuid[]) and r.status <> 'cancelled' and r.family_id <> m.family_id`, [memberIds],
  );
}

/** Who to call in an emergency and who may pick up. A whole-family contact of one student stays that student's. */
export async function safetyPeopleFollow(tx: Sql, input: { from: string; to: string; memberIds: string[]; wholeHousehold: boolean }): Promise<void> {
  const one = input.wholeHousehold && input.memberIds.length === 1 ? input.memberIds[0] : null;
  await tx.query(
    `update member_contacts set family_id = $2, member_id = coalesce(member_id, $3::uuid), ${HIDDEN}, updated_at = now()
      where family_id = $1 and kind in ('emergency', 'pickup') and ($4::boolean or member_id = any($5::uuid[]))`,
    [input.from, input.to, one, input.wholeHousehold, input.memberIds],
  );
  // The rest stays with the family that knows them, and no longer for a student who is gone.
  if (!input.wholeHousehold) await tx.query(`update member_contacts set member_id = null, gets_texts = false, gets_emails = false, updated_at = now() where family_id = $1 and member_id = any($2::uuid[])`, [input.from, input.memberIds]);
}

/**
 * An adult who left a family (family-links.ts) is the paying parent of an account of their own. Once staff
 * put them on another household, that one is empty, and being its parent would open the new household to
 * them as a parent too. There they are a student again. The parents of the family they once left stay off
 * the new household in the next GymDesk load, unless they are its parents.
 */
export async function closeOwnAccount(tx: Sql, input: { from: string; to: string; memberIds: string[]; actor: Actor }): Promise<void> {
  const { from, to, memberIds, actor } = input;
  if (memberIds.length !== 1 || (await tx.query(`select to_regclass('family_link_requests') is not null as known`)).rows[0]?.known !== true) return;
  const gone = await tx.query(
    `delete from guardian_families gf using guardians g, members m
      where gf.family_id = $1 and g.id = gf.guardian_id and m.id = $2 and lower(btrim(m.email)) in (lower(btrim(g.email)), lower(btrim(g.secondary_email)))
        and not exists (select 1 from members where family_id = $1)
        and exists (select 1 from family_link_requests r where r.kind = 'leave' and r.state = 'joined' and r.member_id = $2 and r.detached->>'familyId' = $1::text)
      returning g.id::text as id, g.email`, [from, memberIds[0]],
  );
  if (!gone.rowCount) return;
  await tx.query(
    `update family_link_requests r set detached = r.detached || jsonb_build_object('familyId', $2::uuid::text, 'parents', coalesce(
         (select jsonb_agg(p) from jsonb_array_elements(r.detached->'parents') p
           where not exists (select 1 from guardian_families gf where gf.family_id = $2::uuid and gf.guardian_id::text = p->>'guardianId')), '[]'::jsonb))
      where r.kind = 'leave' and r.state = 'joined' and r.member_id = $3 and r.detached->>'familyId' = $1::text`, [from, to, memberIds[0]],
  );
  await tx.query(
    `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent)
     values ($1, $2, 'staff', 'household.own_closed', 'guardian', $3, $4, 'householdId', $5, 'a student again', false)`,
    [actor.email, actor.role, gone.rows[0].id, to, `${gone.rows[0].email}: paying parent of ${from}`],
  );
}

/** Staff merged two records of one family. Nobody who could sign in is cut off without a word. */
export async function everybodyFollows(tx: Sql, input: { from: string; to: string; memberIds: string[]; actor: Actor }): Promise<void> {
  const { from, to, actor } = input;
  if ((await tx.query(`select to_regclass('family_logins') is not null as known`)).rows[0]?.known !== true) return;
  const on = await featureOn(tx, 'family_logins');
  const logins = (await tx.query(`select fl.*, fl.contact_id::text as contact_id, c.first_name, c.last_name from family_logins fl join member_contacts c on c.id = fl.contact_id where fl.family_id = $1 order by fl.created_at`, [from])).rows as Row[];
  // With the switch off a merge does what it always did, except that a sign-in is kept for later.
  if (!on && !logins.length) return;
  const one = input.memberIds.length === 1 ? input.memberIds[0] : null;
  await tx.query(
    `update member_contacts c set family_id = $2, member_id = case when l.contact_id is null then coalesce(c.member_id, $3::uuid) else c.member_id end, added_by = case when c.added_by = 'family' then 'staff' else c.added_by end, updated_at = now()
       from member_contacts x left join family_logins l on l.contact_id = x.id where x.id = c.id and c.family_id = $1 and ($4::boolean or l.contact_id is not null)`,
    [from, to, one, on],
  );
  if (!logins.length) return;
  const parents = await familyParents(tx, to);
  const payer = parents.find(parent => parent.payer);
  const school = await familySchool(tx, to);
  const split = (await sharedBills(tx as unknown as Queryable, [to])).length > 0;
  for (const login of logins) {
    const isParent = parents.some(parent => parent.emails.includes(str(login.email)));
    const same = isParent ? undefined : (await tx.query(`select contact_id from family_logins where family_id = $1 and email = $2`, [to, login.email])).rows[0];
    if (isParent || same) {
      await tx.query(`delete from family_logins where contact_id = $1`, [login.contact_id]);
      // The same person on both records keeps the most they had. Never past an email staff still have to check.
      if (same && !login.needs_staff) {
        await tx.query(
          `update family_logins set can_sign_in = can_sign_in or $2, wants_newsletters = wants_newsletters or $3, first_sign_in_at = coalesce(first_sign_in_at, $4), newsletters_confirmed_at = coalesce(newsletters_confirmed_at, $5), updated_at = now() where contact_id = $1 and not needs_staff`,
          [same.contact_id, login.can_sign_in, login.wants_newsletters, login.first_sign_in_at, login.newsletters_confirmed_at],
        );
      }
    } else {
      await tx.query(`update family_logins set family_id = $2, updated_at = now() where contact_id = $1`, [login.contact_id, to]);
    }
    const kept = isParent ? 'is a parent there' : same ? 'was already there' : 'came along';
    await tx.query(
      `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
       values ($1, $2, 'staff', 'login.merged', 'contact', $3, $4, 'familyLogin', $5, $6, false, $7)`,
      [actor.email, actor.role, login.contact_id, to, from, `${login.email}: ${kept}`, school],
    );
    if (on && !isParent && !same && payer?.emails[0]) {
      const who = `${str(login.first_name)} ${str(login.last_name)}`.trim();
      await queueFamilyMail(tx, { kind: 'login_added', to: payer.emails[0], familyId: to, locationId: school, contactId: login.contact_id, words: { to: payer.name.split(' ')[0], who, by: 'Your school', signIn: login.can_sign_in === true, ...(split ? { pay: false } : {}) } });
    }
  }
}
