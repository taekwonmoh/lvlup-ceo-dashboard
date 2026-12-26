/**
 * The two sides of the CRM: LVLUP and Go Ninja.
 *
 * A side is only a view. It narrows a list to the locations of one brand that the login already
 * has. It never gives a right, so a list with `side` does not ask whether the switch is on.
 * No side at all is today's CRM, unchanged. The browser calls that one Both.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { isStaffRole, platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';

export type Side = 'lvlup' | 'goninja';

export const SIDE_LOCATIONS: Record<Side, readonly string[]> = {
  lvlup: ['waunakee', 'verona', 'eastmad', 'deforest'],
  goninja: ['goninjaW', 'goninjaV'],
};

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[] }> };

/** A side sent by the page. Null when none was sent. */
export function sideOf(value: unknown): Side | null {
  if (value === undefined || value === null) return null;
  if (value === 'lvlup' || value === 'goninja') return value;
  throw new CrmError(400, 'bad_side', 'Choose LVLUP or Go Ninja.');
}

export function readSide(search: URLSearchParams): Side | null {
  return sideOf(search.get('side'));
}

/** The locations of this side that the login has, or the one that was asked for. */
export function sideSchools(actor: Actor, side: Side, locationId?: string | null): string[] {
  const asked = String(locationId || '').trim();
  const one = asked && asked !== 'all' ? asked : '';
  if (one && !SIDE_LOCATIONS[side].includes(one)) throw new CrmError(400, 'bad_side', 'That location is not on this side.');
  const mine = SIDE_LOCATIONS[side].filter(id => (!one || id === one) && canSeeLocation(actor, id));
  if (!mine.length) throw new CrmError(404, 'not_found', 'Not found.');
  return mine;
}

export type Sides = {
  list: Array<'both' | Side>;
  start: 'both' | Side;
  goninja: string[];
  lvlup: string[];
  /** Go Ninja locations of this login with an After School page. */
  afterSchool: string[];
  /** Go Ninja locations of this login where camps and Parent Night Out are on. */
  camps: string[];
};

/** Reads a switch. A database from before the switch has no such table: then it is off. */
async function rows(db: Queryable, sql: string): Promise<Record<string, any>[]> {
  try {
    return (await db.query(sql)).rows;
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') return [];
    throw err;
  }
}

/**
 * The switch, and the single logins an owner named (232). The names are read through to_jsonb, so a database
 * from before 232, which has no such column, answers with nobody named instead of an error (42703).
 */
const SWITCH_SQL = `select s.open_to, to_jsonb(s) -> 'also_logins' as also_logins from crm_sides s`;

/**
 * Whether an owner named this login for the switch. Only the whole sign-in email counts, lowercase and trimmed on
 * both ends, and only when Google says the email is verified (`emailVerified`, set by the Firebase check alone).
 */
function isNamed(actor: Actor, list: unknown): boolean {
  if (actor.emailVerified !== true || !Array.isArray(list)) return false;
  const email = String(actor.email || '').trim().toLowerCase();
  return !!email && list.some(one => typeof one === 'string' && one === email);
}

/** Which sides this login can switch between. Null means off for this login: today's CRM. Do not call it inside a transaction. */
export async function sidesOf(db: Queryable, actor: Actor): Promise<Sides | null> {
  if (!isStaffRole(platformRoleOf(actor))) return null;
  const now = (await rows(db, SWITCH_SQL))[0];
  const openTo = String(now?.open_to || 'off');
  const owner = isOwnerActor(actor);
  // 'owners' is the owners, and the logins an owner named one by one. A named login is treated as every login is
  // under 'staff': the sides of its own locations, never Both. 'off' is off for everybody, named or not.
  if (openTo !== 'staff' && !(openTo === 'owners' && (owner || isNamed(actor, now?.also_logins)))) return null;

  const goninja = SIDE_LOCATIONS.goninja.filter(id => canSeeLocation(actor, id));
  const lvlup = SIDE_LOCATIONS.lvlup.filter(id => canSeeLocation(actor, id));
  if (!goninja.length) return null;
  const list: Sides['list'] = owner ? ['both', 'lvlup', 'goninja'] : lvlup.length ? ['lvlup', 'goninja'] : ['goninja'];
  const on = (await rows(db, 'select location_id from gn_settings where camps_on')).map(row => String(row.location_id));
  return {
    list,
    start: list[0],
    goninja,
    lvlup,
    afterSchool: goninja.filter(id => id === 'goninjaW'),
    camps: goninja.filter(id => on.includes(id)),
  };
}
