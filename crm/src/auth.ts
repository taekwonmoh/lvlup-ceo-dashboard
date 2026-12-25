import { createHmac, timingSafeEqual } from 'node:crypto';
import { CrmError } from './errors.ts';
import { isPlatformRole, type PlatformRole } from './scope.ts';

export type { PlatformRole } from './scope.ts';
export { platformRoleOf, canApproveHolds, isStaffRole, seesAllSchools } from './scope.ts';

export type Role = 'admin' | 'staff' | 'guardian' | 'member';

/** Per-person switches. Absent means the login still uses role and canFinance. */
export type StaffAccessMap = {
  revenue: boolean;
  billing: boolean;
  payroll: boolean;
  reports: boolean;
  pos: boolean;
  events: boolean;
  messaging: boolean;
  settings: boolean;
};

export type Actor = {
  role: Role;
  email: string;
  locationIds: string[];
  familyIds: string[];
  memberId: string | null;
  canFinance: boolean;
  platformRole?: PlatformRole;
  /** Set only after a staff-access lookup. Missing keeps the older gates. */
  access?: StaffAccessMap;
  /** A staff person looking at the members site as this parent. Read only. Set by view-as.ts alone. */
  viewAs?: { name: string; canSignIn: boolean; partial: boolean; staffEmail: string; expiresAt: string; locationIds: string[] | null };
  exp: number;
};

function b64url(buf: Buffer | string) {
  return Buffer.from(buf).toString('base64url');
}

export function signToken(actor: Omit<Actor, 'exp'> & { exp?: number }, secret: string, ttlSec = 3600): string {
  const body: Actor = {
    ...actor,
    exp: actor.exp ?? Math.floor(Date.now() / 1000) + ttlSec,
  };
  const payload = b64url(JSON.stringify(body));
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + sig;
}

export function verifyToken(token: string, secret: string): Actor {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new CrmError(401, 'unauthorized', 'Sign in required.');
  }
  let actor: Actor;
  try { actor = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new CrmError(401, 'unauthorized', 'Sign in required.'); }
  if (!actor.exp || actor.exp < Math.floor(Date.now() / 1000)) {
    throw new CrmError(401, 'unauthorized', 'Sign in required.');
  }
  if (!['admin', 'staff', 'guardian', 'member'].includes(actor.role)) {
    throw new CrmError(401, 'unauthorized', 'Sign in required.');
  }
  if (actor.platformRole && !isPlatformRole(actor.platformRole)) {
    throw new CrmError(401, 'unauthorized', 'Sign in required.');
  }
  return actor;
}

export function assertStaff(actor: Actor) {
  if (actor.role !== 'admin' && actor.role !== 'staff') {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
}

export function assertAdmin(actor: Actor) {
  if (actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Only an admin can do that.');
}

/** The same right as assertFinance, as a question. */
export function canSeeMoney(actor: Actor): boolean {
  return actor.access ? actor.access.revenue === true : actor.role === 'admin' || actor.canFinance;
}

export function assertFinance(actor: Actor) {
  assertStaff(actor);
  if (actor.access) {
    if (actor.access.revenue !== true) {
      throw new CrmError(403, 'forbidden', 'Revenue access required.');
    }
    return;
  }
  if (actor.role !== 'admin' && !actor.canFinance) {
    throw new CrmError(403, 'forbidden', 'Finance access required.');
  }
}

export function canSeeLocation(actor: Actor, locationId: string) {
  if (actor.access) {
    if (actor.role === 'admin' && actor.locationIds.length === 0) return true;
    return actor.locationIds.includes(locationId);
  }
  if (actor.role === 'admin') return true;
  if (actor.role === 'staff') return actor.locationIds.includes(locationId);
  return false;
}

export function canSeeFamily(actor: Actor, familyId: string) {
  if (actor.role === 'admin') return true;
  if (actor.role === 'staff') return true;
  return actor.familyIds.includes(familyId);
}
