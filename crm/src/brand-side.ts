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

/** Which sides this login can switch between. Null means off for this login: today's CRM. Do not call it inside a transaction. */
export async function sidesOf(db: Queryable, actor: Actor): Promise<Sides | null> {
  if (!isStaffRole(platformRoleOf(actor))) return null;
  const openTo = String((await rows(db, 'select open_to from crm_sides'))[0]?.open_to || 'off');
  const owner = isOwnerActor(actor);
  if (openTo !== 'staff' && !(openTo === 'owners' && owner)) return null;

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
