import type { Actor } from './auth.ts';
import { canSeeLocation } from './auth.ts';
import { CrmError } from './errors.ts';
import { assertUuid, type Sql } from './query.ts';

export type MemberRow = {
  id: string;
  family_id: string;
  location_id: string;
  first_name: string;
  last_name: string;
  birth_date: string | Date | null;
};

export function requireActor(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  return actor;
}

export function isStaff(actor: Actor) {
  return actor.role === 'admin' || actor.role === 'staff';
}

export async function loadMember(db: Sql, memberId: string): Promise<MemberRow> {
  assertUuid(memberId);
  const row = await db.query(
    `select id, family_id, location_id, first_name, last_name, birth_date
     from members where id = $1`,
    [memberId],
  );
  if (!row.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  return row.rows[0] as MemberRow;
}

export function assertCanReadMember(actor: Actor, member: { id: string; family_id: string; location_id: string }) {
  if (actor.role === 'admin') return;
  if (actor.role === 'staff') {
    if (!canSeeLocation(actor, member.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
    return;
  }
  if (actor.role === 'guardian') {
    if (!actor.familyIds.includes(member.family_id)) throw new CrmError(404, 'not_found', 'Not found.');
    return;
  }
  if (actor.role === 'member' && actor.memberId === member.id && actor.familyIds.includes(member.family_id)) return;
  throw new CrmError(404, 'not_found', 'Not found.');
}

export function assertCanWriteMember(actor: Actor, member: { id: string; family_id: string; location_id: string }) {
  if (actor.role === 'guardian' && actor.familyIds.includes(member.family_id)) return;
  if (actor.role === 'member' && actor.memberId === member.id && actor.familyIds.includes(member.family_id)) return;
  if (isStaff(actor)) throw new CrmError(403, 'forbidden', 'A household account uploads photos for the family.');
  throw new CrmError(404, 'not_found', 'Not found.');
}

export function assertGuardian(actor: Actor) {
  if (actor.role === 'guardian' || actor.role === 'admin') return;
  throw new CrmError(403, 'forbidden', 'A guardian sets photo consent for the household.');
}

export function familyIdFor(actor: Actor, requested: string) {
  if (actor.role === 'admin') {
    if (!requested) throw new CrmError(400, 'bad_family', 'Choose a household.');
    return assertUuid(requested);
  }
  const ids = actor.familyIds.filter(Boolean);
  if (requested) {
    assertUuid(requested);
    if (!ids.includes(requested)) throw new CrmError(404, 'not_found', 'Not found.');
    return requested;
  }
  if (ids.length !== 1) throw new CrmError(400, 'bad_family', 'Choose a household.');
  return ids[0];
}
