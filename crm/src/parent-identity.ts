/**
 * Parent sign-in after a verified Firebase ID token.
 *
 * `firebaseActor` maps staff from the signed `crm` claim and, with no claim,
 * returns an empty member actor (`familyIds: []`, `memberId: null`). Parents do
 * not get a custom claim. This module reads the CRM guardian and member rows
 * for the verified email and attaches the family and member ids. It does not
 * write, and it does not set Firebase claims.
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';

export type ParentMatch = {
  role: 'guardian' | 'member';
  familyIds: string[];
  memberId: string | null;
};

export type ParentQuery = {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
};

const UNCONFIGURED = 'database_unconfigured';

function uniqueIds(rows: Array<Record<string, unknown>>, key: string): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const id = row[key] == null ? '' : String(row[key]).trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Fill family ids from a directory match. Staff and admin keep their role,
 * schools, and finance switches so Staff CRM is unchanged. A staff login that
 * is also a parent still receives `familyIds` for the members portal.
 * A match with no family id leaves a non-staff actor empty.
 */
export function applyParentMatch(actor: Actor, match: ParentMatch | null): Actor {
  if (!match || match.familyIds.length === 0) return actor;
  if (actor.role === 'admin' || actor.role === 'staff') {
    return {
      ...actor,
      familyIds: match.familyIds,
      memberId: match.memberId,
    };
  }
  return {
    ...actor,
    role: match.role,
    platformRole: 'family',
    locationIds: [],
    familyIds: match.familyIds,
    memberId: match.memberId,
    canFinance: false,
  };
}

/**
 * Household actor for family self-service. A staff or admin login that is also
 * a parent keeps staff access on Staff CRM, and uses this guardian view on
 * family routes so bookings, events, billing, and photos stay on their kids.
 */
export function familyHouseholdActor(actor: Actor | null | undefined): Actor | null {
  if (!actor) return null;
  const familyIds = (actor.familyIds || []).filter(id => typeof id === 'string' && id.trim() !== '');
  if (!familyIds.length) return null;
  if (actor.role === 'guardian' || actor.role === 'member') return actor;
  if (actor.role !== 'admin' && actor.role !== 'staff') return null;
  return {
    ...actor,
    role: 'guardian',
    platformRole: 'family',
    familyIds,
  };
}

/**
 * Read-only lookup. Guardian email (including the secondary address) wins the
 * role. A single member row with the same email also sets `memberId`. Several
 * member rows share the family ids and leave `memberId` empty so the desk does
 * not guess which student signed in. No row returns null.
 */
export async function lookupParentByEmail(db: ParentQuery, email: string): Promise<ParentMatch | null> {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized.includes('@')) return null;

  let guardianRows: Array<Record<string, unknown>> = [];
  let memberRows: Array<Record<string, unknown>> = [];
  try {
    const guardians = await db.query(
      `select gf.family_id::text as family_id
         from guardians g
         join guardian_families gf on gf.guardian_id = g.id
        where lower(g.email) = $1
           or (g.secondary_email is not null and lower(g.secondary_email) = $1)
           or (g.email_2 is not null and lower(g.email_2) = $1)`,
      [normalized],
    );
    const members = await db.query(
      `select id::text as id, family_id::text as family_id
         from members
        where email is not null and lower(email) = $1`,
      [normalized],
    );
    guardianRows = guardians.rows || [];
    memberRows = members.rows || [];
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code === UNCONFIGURED) return null;
    throw new CrmError(503, 'auth_unavailable', 'Sign-in is temporarily unavailable.');
  }

  const guardianFamilies = uniqueIds(guardianRows, 'family_id');
  const memberIds = uniqueIds(memberRows, 'id');
  const familyIds = guardianFamilies.slice();
  for (const id of uniqueIds(memberRows, 'family_id')) {
    if (!familyIds.includes(id)) familyIds.push(id);
  }
  if (!familyIds.length) return null;

  const memberId = memberIds.length === 1 ? memberIds[0] : null;
  if (guardianFamilies.length) return { role: 'guardian', familyIds, memberId };
  return { role: 'member', familyIds, memberId };
}
