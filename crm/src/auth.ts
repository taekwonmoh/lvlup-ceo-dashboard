import { createHmac, timingSafeEqual } from 'node:crypto';
import { CrmError } from './errors.ts';
import { isPlatformRole, type PlatformRole } from './scope.ts';
import { hidePrivateLinks } from './private-links.ts';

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
  /**
   * True only when Google's signed token says `email_verified: true`. Set by the Firebase check
   * (worker/src/firebase-certs.ts) and nowhere else. Missing is not verified.
   */
  emailVerified?: boolean;
  locationIds: string[];
  familyIds: string[];
  memberId: string | null;
  canFinance: boolean;
  platformRole?: PlatformRole;
  /** True when nobody gave this staff login a role, so `platformRole` is only a guess. */
  roleAssumed?: boolean;
  /** Set only after a staff-access lookup. Missing keeps the older gates. */
  access?: StaffAccessMap;
  /**
   * The schools where this login has the money side: payments, tuition, revenue, billing,
   * and reports. Set only when that is fewer than its schools; missing means all of them.
   */
  moneySchools?: string[];
  /** A staff person looking at the members site as this parent. Read only. Set by view-as.ts alone. */
  viewAs?: { name: string; canSignIn: boolean; partial: boolean; staffEmail: string; expiresAt: string; locationIds: string[] | null; hideMoney?: boolean; guardianId?: string | null };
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

/** Whether this login's money side reaches a school. It says nothing about which switches are on. */
export function moneyReaches(actor: Actor, locationId: string | null | undefined): boolean {
  return !actor.moneySchools || (locationId != null && actor.moneySchools.includes(String(locationId)));
}

const SCHOOL_NAMES: Record<string, string> = {
  waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona',
};

export function moneyRefused(locationId?: string | null): CrmError {
  const name = locationId ? SCHOOL_NAMES[locationId] : '';
  return new CrmError(403, 'no_money_here', name
    ? `Payments at ${name} are not on your login. Ask an owner if you need them.`
    : 'Payments are not on your login. Ask an owner if you need them.');
}

/** The schools a family-wide money read may show. Null means it is not limited by school. */
export function moneySchoolsOnly(actor: Actor): string[] | null {
  return actor.moneySchools ? actor.moneySchools.slice() : null;
}

/**
 * The schools whose payments this login may read about, for a family that can have a child at
 * another one. Null is every school: an owner, and a parent looking at their own family.
 * `moneySchools` alone is not enough, because it is only set when it is fewer than the login's schools.
 */
export function moneyReadSchools(actor: Actor): string[] | null {
  if (actor.role !== 'staff' && !(actor.role === 'admin' && actor.access && actor.locationIds.length)) return null;
  return actor.locationIds.filter(id => moneyReaches(actor, id));
}

/** Past due is about payments, so a login without the money side at that school reads it as active. */
export function statusShown(actor: Actor, locationId: string, status: string): string {
  return status === 'past_due' && (actor.viewAs?.hideMoney === true || !moneyReaches(actor, locationId)) ? 'active' : status;
}

/**
 * Message text as this login may read it. At a school without the money side, dollar
 * amounts are taken out, whoever wrote them.
 *
 * A staff login, an owner included, never reads a private link out of a stored message
 * (private-links.ts): the start of the address stays, the rest is gone. The same for a staff
 * person looking at the members site as a parent. A family reading its own messages keeps its links.
 */
export function textShown<T>(actor: Actor, locationId: string | null | undefined, text: T): T | string {
  if (typeof text !== 'string') return text;
  const staff = actor.role === 'admin' || actor.role === 'staff' || actor.viewAs != null;
  const words = staff ? hidePrivateLinks(text) : text;
  if (moneyReaches(actor, locationId)) return words;
  return words.replace(/\$\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d{2})?\s?(?:dollars|USD)\b/gi, '[amount hidden]');
}

/**
 * The same login, cut down to the schools where it has the money side. For a page that is
 * open to everybody at a school and reads payments for part of it.
 */
export function forMoney(actor: Actor): Actor {
  return actor.moneySchools ? { ...actor, locationIds: actor.moneySchools.slice() } : actor;
}

/** The part of a list of schools the money side reaches. Null stays null: every school. */
export function moneyPart(actor: Actor, scope: string[] | null): string[] | null {
  if (!actor.moneySchools) return scope;
  return scope ? scope.filter(id => moneyReaches(actor, id)) : actor.moneySchools.slice();
}

/**
 * The same right as assertFinance, as a question. Name the school whenever the answer
 * is about one, because a login can have the money side at one school and not another.
 */
export function canSeeMoney(actor: Actor, locationId?: string | null): boolean {
  if (locationId !== undefined && !moneyReaches(actor, locationId)) return false;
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
