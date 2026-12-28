/**
 * Real persistence for household link/merge — the household half of profile editing.
 *
 * The profile engine (lib/profile-edit.js) validates and previews household moves/merges
 * against its in-memory sample book but never touched the database. This applies a validated
 * `move` or `merge` to the real rows and writes a profile_audit trail.
 *
 * The AUTHORITATIVE household link in the live schema is members.family_id (NOT NULL, FK to
 * families). The richer household_memberships ledger from migration 026 is not populated by
 * anything in this codebase and members carry no child/adult `kind`, so this deliberately
 * does NOT invent household_memberships rows — it moves members.family_id and keeps
 * families.billing_member_id / archived_at / merged_into consistent. Nothing is deleted: a
 * merged household is archived (archived_at + merged_into), its members reassigned.
 *
 * A membership is billed to its own family_id, so it goes along when every student on it is in the new
 * household. The new household then sees it, pays for it, and has to choose its own payment method.
 * A plan shared with somebody who stays behind stays where it is. Payments keep the household
 * they were taken under: the billing plan finds them by the membership.
 *
 * A student's photos and event sign-ups always go along. Contacts, and sign-ins a parent gave out, go along on a merge:
 * see family-people.ts.
 *
 *   move  — reassign ONE member to another existing household (reversible).
 *   merge — fold a whole source household into a target: reassign every member, then archive
 *           the source. Requires confirm (destructive-ish, though non-deleting).
 *
 * Lead-only, matching the engine's role gate (admin / owner / school_lead). Gated by
 * PROFILE_EDIT_ENABLED: off ⇒ validates + reports what would change (persisted:false),
 * writes nothing; on ⇒ writes in one transaction. Never charges, never calls out.
 * Returns null when the ids are sample (non-uuid) ids so the caller previews via the engine.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { platformRoleOf } from './scope.ts';
import { CrmError } from './errors.ts';
import { isSeparate } from './payer-scope.ts';
import { closeOwnAccount, everybodyFollows, photosFollow, safetyPeopleFollow, signUpsFollow } from './family-people.ts';
import { featureOn } from './feature-flags.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

export type HouseholdApplyEnv = { PROFILE_EDIT_ENABLED?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type HouseholdOutcome = {
  ok: true;
  op: 'move' | 'merge';
  persisted: boolean;
  enabled: boolean;
  memberId?: string;
  sourceFamilyId?: string;
  targetFamilyId: string;
  movedMembers: number;
  archivedSource?: boolean;
};

/** admin / owner / school_lead — the roles the engine lets move or merge households. */
function isLead(actor: Actor): boolean {
  if (actor.role === 'admin') return true;
  const pr = platformRoleOf(actor);
  return pr === 'owner' || pr === 'school_lead';
}

/** A non-admin lead may act on a family only when it has a member in their schools. */
async function familyInScope(pool: SqlPool, actor: Actor, familyId: string): Promise<boolean> {
  if (actor.role === 'admin' || platformRoleOf(actor) === 'owner') return true;
  const r = await pool.query(
    `select 1 from members where family_id = $1 and location_id = any($2) limit 1`,
    [familyId, actor.locationIds],
  );
  return (r.rowCount ?? 0) > 0;
}

async function auditRow(tx: Sql, actor: Actor, action: string, entityType: string, entityId: string, familyId: string, from: string, to: string, locationId: string | null, kind: 'staff' | 'parent' = 'staff') {
  await tx.query(
    `insert into profile_audit
       (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
     values ($1,$2,$10,$3,$4,$5,$6,'householdId',$7,$8,$10 = 'parent',$9)`,
    [actor.email, actor.role, action, entityType, entityId, familyId, from.slice(0, 4000), to.slice(0, 4000), locationId, kind],
  );
}

/** The memberships of the students who moved go with them, unless somebody on the same plan stayed behind. */
async function moveMemberships(tx: Sql, input: { memberId: string } | { sourceFamilyId: string }, targetFamilyId: string): Promise<void> {
  const byMember = 'memberId' in input;
  await tx.query(
    `update memberships ms set family_id = $2
      where ms.family_id <> $2 and ${byMember ? 'ms.id in (select mm.membership_id from membership_members mm where mm.member_id = $1)' : 'ms.family_id = $1'}
        and not exists (select 1 from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id and m.family_id <> $2)`,
    [byMember ? input.memberId : input.sourceFamilyId, targetFamilyId],
  );
}

/**
 * One student to another household, inside the caller's transaction. The caller has checked who may do
 * it. Changes no price, bill date, or card.
 */
export async function moveOneMember(tx: Sql, input: { memberId: string; sourceId: string; targetId: string; locationId: string; actor: Actor; kind?: 'staff' | 'parent' }): Promise<void> {
  const { memberId, sourceId, targetId } = input;
  // If this member was the source household's billing contact, clear it first
  // (the FK would otherwise still point at a member who has left the family).
  await tx.query(`update families set billing_member_id = null where id = $1 and billing_member_id = $2`, [sourceId, memberId]);
  await tx.query(`update members set family_id = $2 where id = $1`, [memberId, targetId]);
  await moveMemberships(tx, { memberId }, targetId);
  await photosFollow(tx, [memberId]);
  await signUpsFollow(tx, [memberId]);
  await auditRow(tx, input.actor, 'household.move', 'member', memberId, targetId, sourceId, targetId, input.locationId, input.kind);
}

/**
 * A whole household into another one, inside the caller's transaction. Returns how many students moved.
 * `people` is who comes along from the contact list: everybody when staff merge two records of one
 * family, and only the safety contacts when two homes become one account.
 */
export async function foldHousehold(tx: Sql, input: { sourceId: string; targetId: string; actor: Actor; kind?: 'staff' | 'parent'; people?: 'all' | 'safety' }): Promise<number> {
  const { sourceId, targetId } = input;
  const upd = await tx.query(`update members set family_id = $2 where family_id = $1 returning id::text as id`, [sourceId, targetId]);
  const memberIds = upd.rows.map(row => String(row.id));
  await moveMemberships(tx, { sourceFamilyId: sourceId }, targetId);
  await photosFollow(tx, memberIds);
  await signUpsFollow(tx, memberIds);
  if (input.people === 'safety') await safetyPeopleFollow(tx, { from: sourceId, to: targetId, memberIds, wholeHousehold: true });
  else {
    await everybodyFollows(tx, { from: sourceId, to: targetId, memberIds, actor: input.actor });
    await closeOwnAccount(tx, { from: sourceId, to: targetId, memberIds, actor: input.actor });
  }
  // Archive the source household, clear its billing pointer, and record the merge.
  await tx.query(`update families set billing_member_id = null, archived_at = now(), merged_into = $2 where id = $1`, [sourceId, targetId]);
  await auditRow(tx, input.actor, 'household.merge', 'family', sourceId, targetId, sourceId, targetId, null, input.kind);
  return upd.rowCount ?? 0;
}

/** Does this email open the household as a parent does, and not only as one student? */
async function opensWhole(tx: Sql, email: string, familyId: string): Promise<boolean> {
  const match = email ? await lookupParentByEmail(tx, email) : null;
  return !!match?.familyIds.includes(familyId) && !(match.role === 'member' && match.memberId);
}

/**
 * The move staff make by hand. Sign-in goes by email, so an email that is also a parent somewhere, or was
 * given a sign-in somewhere, would open the whole new household. The join of two accounts refuses that
 * (family-links.ts), and so does this while family accounts are on.
 */
async function moveByStaff(tx: Sql, input: { memberId: string; sourceId: string; targetId: string; locationId: string; actor: Actor }): Promise<void> {
  const { memberId, sourceId, targetId, actor } = input;
  const guarded = await featureOn(tx, 'family_logins') || await featureOn(tx, 'family_links');
  const email = guarded ? String((await tx.query(`select lower(btrim(email)) as email from members where id = $1`, [memberId])).rows[0]?.email ?? '') : '';
  const before = guarded && await opensWhole(tx, email, targetId);
  await moveOneMember(tx, input);
  await closeOwnAccount(tx, { from: sourceId, to: targetId, memberIds: [memberId], actor });
  if (guarded && !before && await opensWhole(tx, email, targetId)) {
    throw new CrmError(409, 'shared_login', 'Nothing was moved. This student’s email also signs in to another account, so it would open everything in the new household. Give the student an email of their own, or take it off, and then move them.');
  }
}

/**
 * Apply a real household move/merge. Returns null for sample ids (caller previews via the
 * engine). Throws CrmError for a real request that fails validation or scope.
 */
/** A share belongs to a payer of one family. Moving a student would leave bills with a payer from another. */
const endSplitFirst = () => new CrmError(409, 'split_payments', 'This family has split payments. End the split first, then move the student.');

export async function applyRealHouseholdOp(input: {
  pool: SqlPool; actor: Actor; env: HouseholdApplyEnv; op: string; body: Record<string, unknown>;
}): Promise<HouseholdOutcome | null> {
  const { pool, actor, op } = input;
  if (op !== 'move' && op !== 'merge') return null; // other ops stay on the engine
  const flagOn = input.env.PROFILE_EDIT_ENABLED === '1';

  if (op === 'move') {
    const memberId = String(input.body.memberId || '');
    const targetFamilyId = String(input.body.householdId || input.body.targetId || '');
    if (!UUID.test(memberId) || !UUID.test(targetFamilyId)) return null; // sample ids → preview
    if (!isLead(actor)) throw new CrmError(403, 'forbidden', 'Only a lead or owner can move a member between households.');
    try {
      const m = (await pool.query(`select id, family_id, location_id from members where id = $1`, [memberId])).rows[0] as Record<string, unknown> | undefined;
      if (!m) throw new CrmError(404, 'not_found', 'That member is not on file.');
      const sourceFamilyId = String(m.family_id);
      if (sourceFamilyId === targetFamilyId) throw new CrmError(400, 'same_household', 'That member is already in this household.');
      const target = (await pool.query(`select id, archived_at from families where id = $1`, [targetFamilyId])).rows[0] as Record<string, unknown> | undefined;
      if (!target) throw new CrmError(404, 'not_found', 'That household does not exist.');
      if (target.archived_at) throw new CrmError(400, 'archived_household', 'That household has been merged away.');
      if (!(await familyInScope(pool, actor, sourceFamilyId)) || !(await familyInScope(pool, actor, targetFamilyId))) {
        throw new CrmError(404, 'not_found', 'Not found.');
      }
      if (await isSeparate(pool, sourceFamilyId) || await isSeparate(pool, targetFamilyId)) throw endSplitFirst();
      if (!flagOn) {
        return { ok: true, op, persisted: false, enabled: false, memberId, sourceFamilyId, targetFamilyId, movedMembers: 1 };
      }
      await withTx(pool, tx => moveByStaff(tx, { memberId, sourceId: sourceFamilyId, targetId: targetFamilyId, locationId: String(m.location_id), actor }));
      return { ok: true, op, persisted: true, enabled: true, memberId, sourceFamilyId, targetFamilyId, movedMembers: 1 };
    } catch (err) {
      if (err instanceof CrmError) throw err;
      throw rethrowDb(err);
    }
  }

  // merge
  const sourceId = String(input.body.sourceId || '');
  const targetId = String(input.body.targetId || input.body.householdId || '');
  if (!UUID.test(sourceId) || !UUID.test(targetId)) return null; // sample ids → preview
  if (!isLead(actor)) throw new CrmError(403, 'forbidden', 'Only a lead or owner can merge households.');
  if (sourceId === targetId) throw new CrmError(400, 'same_household', 'Choose a different household to merge into.');
  try {
    const rows = (await pool.query(`select id, archived_at from families where id = any($1::uuid[])`, [[sourceId, targetId]])).rows as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    const source = byId.get(sourceId), target = byId.get(targetId);
    if (!source || !target) throw new CrmError(404, 'not_found', 'A household does not exist.');
    if (source.archived_at) throw new CrmError(400, 'archived_household', 'That source household is already merged.');
    if (target.archived_at) throw new CrmError(400, 'archived_household', 'That target household has been merged away.');
    if (!(await familyInScope(pool, actor, sourceId)) || !(await familyInScope(pool, actor, targetId))) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    if (await isSeparate(pool, sourceId) || await isSeparate(pool, targetId)) throw endSplitFirst();
    const memberCount = Number((await pool.query(`select count(*)::int as n from members where family_id = $1`, [sourceId])).rows[0]?.n) || 0;
    if (input.body.confirm !== true && input.body.confirm !== 'true') {
      throw new CrmError(400, 'needs_confirm', `Merge this household into the target? ${memberCount} member(s) move and the old household is archived. Nothing is deleted.`);
    }
    if (!flagOn) {
      return { ok: true, op, persisted: false, enabled: false, sourceFamilyId: sourceId, targetFamilyId: targetId, movedMembers: memberCount, archivedSource: true };
    }
    const moved = await withTx(pool, tx => foldHousehold(tx, { sourceId, targetId, actor }));
    return { ok: true, op, persisted: true, enabled: true, sourceFamilyId: sourceId, targetFamilyId: targetId, movedMembers: moved, archivedSource: true };
  } catch (err) {
    if (err instanceof CrmError) throw err;
    throw rethrowDb(err);
  }
}
