/**
 * Whether a staff login may open one family. Lists were already limited to a login's
 * schools; this applies the same limit to a direct link or id. A sibling at any of the
 * login's schools is enough. Answers 404, so an id does not confirm a family exists.
 */
import { canSeeFamily, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';

export async function assertStaffFamilyScope(db: Queryable, actor: Actor, familyId: string): Promise<void> {
  const notFound = new CrmError(404, 'not_found', 'Not found.');
  if (actor.role === 'admin') return;
  if (actor.role !== 'staff') {
    if (canSeeFamily(actor, familyId)) return;
    throw notFound;
  }
  const members = (await db.query(`select location_id from members where family_id = $1`, [familyId])).rows;
  if (!members.length) {
    // A new family with nobody added yet belongs to no school.
    const role = platformRoleOf(actor);
    if (role === 'owner' || role === 'school_lead') return;
    throw notFound;
  }
  if (!members.some(row => canSeeLocation(actor, String(row.location_id || '')))) throw notFound;
}

/** What a family paid is money information. A parent can always read their own. */
export function assertStatementAccess(actor: Actor): void {
  if (actor.role !== 'staff' && actor.role !== 'admin') return;
  if (!actor.access) {
    if (platformRoleOf(actor) === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
    return;
  }
  if (actor.access.revenue !== true) assertSwitch(actor, 'billing');
}

/** The same rule as a yes or no. Name the school whenever the answer is about one. */
export function canSeeStatements(actor: Actor, locationId?: string | null): boolean {
  try {
    assertStatementAccess(actor);
    return locationId === undefined || moneyReaches(actor, locationId);
  } catch {
    return false;
  }
}
