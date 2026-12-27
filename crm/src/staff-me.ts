/**
 * Signed-in staff profile for the live desk.
 *
 * GET /v1/staff/me reads the staff_users row for the verified email and
 * returns the display name, first name, role, and school grants. It never
 * returns a sample name. `sides` is there only for a login that can switch
 * between LVLUP and Go Ninja. Read-only.
 */
import { assertStaff, moneySchoolsOnly, type Actor } from './auth.ts';
import { sidesOf, type Sides } from './brand-side.ts';
import { CrmError } from './errors.ts';
import { schoolsOn } from './first-class.ts';
import { canCancelClass, canTakeCash } from './owner-rules.ts';
import type { SqlPool } from './query.ts';
import { canEnroll, platformRoleOf } from './scope.ts';

export type StaffMe = {
  email: string;
  name: string;
  firstName: string;
  role: Actor['role'];
  locationIds: string[];
  homeLocationId: string | null;
  allSchools: boolean;
  canFinance: boolean;
  canEnroll: boolean;
  access: Actor['access'] | null;
  /** Only an owner records cash and paper checks. */
  canTakeCash: boolean;
  /** A manager or an owner cancels a class or closes a day. */
  canCancelClass: boolean;
  /** Schools whose free first classes families book on the website, so staff can send that page. */
  freeClassSchools: string[];
  /** The schools where this login has the money side. Null means all of its schools. */
  moneySchools: string[] | null;
  sides?: Sides;
};

export function isStaffMePath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'staff' && parts[2] === 'me';
}

export function firstNameOf(name: string, email: string): string {
  const fromName = String(name || '').trim().split(/\s+/)[0] || '';
  if (fromName) return fromName;
  const local = String(email || '').split('@')[0].split(/[.+_-]/)[0] || '';
  if (!local || /\d/.test(local)) return '';
  return local.charAt(0).toUpperCase() + local.slice(1).toLowerCase();
}

function missingSchema(err: unknown): boolean {
  const pg = err as { code?: string };
  return pg.code === '42P01' || pg.code === '42703';
}

export async function lookupStaffProfile(pool: SqlPool, email: string): Promise<{ name: string; homeLocationId: string | null }> {
  const key = String(email || '').trim().toLowerCase();
  if (!key) return { name: '', homeLocationId: null };
  try {
    const found = await pool.query(
      `select name, home_location_id
         from staff_users
        where lower(email) = $1
        limit 1`,
      [key],
    );
    const row = found.rows[0];
    return {
      name: row && row.name != null ? String(row.name).trim() : '',
      homeLocationId: row && row.home_location_id ? String(row.home_location_id) : null,
    };
  } catch (err) {
    if (missingSchema(err)) return { name: '', homeLocationId: null };
    throw err;
  }
}

export function staffMeFromActor(actor: Actor, profile: { name: string; homeLocationId: string | null }, freeClassSchools: string[] = []): StaffMe {
  const name = profile.name;
  const firstName = firstNameOf(name, actor.email);
  const allSchools = actor.role === 'admin' && actor.locationIds.length === 0;
  return {
    email: actor.email,
    name,
    firstName,
    role: actor.role,
    locationIds: actor.locationIds.slice(),
    homeLocationId: profile.homeLocationId,
    allSchools,
    canFinance: actor.canFinance === true,
    canEnroll: canEnroll(platformRoleOf(actor)),
    access: actor.access ?? null,
    canTakeCash: canTakeCash(actor),
    canCancelClass: canCancelClass(actor),
    freeClassSchools,
    moneySchools: moneySchoolsOnly(actor),
  };
}

export async function staffMe(pool: SqlPool, actor: Actor | null): Promise<{ status: number; body: StaffMe }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const [profile, sides, freeClass] = await Promise.all([lookupStaffProfile(pool, actor.email), sidesOf(pool, actor), schoolsOn(pool)]);
  const me = staffMeFromActor(actor, profile, freeClass);
  return { status: 200, body: sides ? { ...me, sides } : me };
}

export async function actorWithStaffName(pool: SqlPool, actor: Actor): Promise<Actor & { name: string; firstName: string }> {
  if (actor.role !== 'admin' && actor.role !== 'staff') {
    return { ...actor, name: '', firstName: '' };
  }
  const profile = await lookupStaffProfile(pool, actor.email);
  return {
    ...actor,
    name: profile.name,
    firstName: firstNameOf(profile.name, actor.email),
  };
}
