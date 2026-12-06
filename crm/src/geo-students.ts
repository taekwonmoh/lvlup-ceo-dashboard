/**
 * Student map data — a READ-ONLY aggregation of where members live, by postal code.
 *
 *   GET /v1/geo/students?school=&program=&group=UUID
 *
 * Staff/admin only, school-scoped (admin sees all; staff see only their locations). It
 * returns AGGREGATES — a count per (postal, school) — never a member row or home address.
 * There is NOTHING to gate: it writes nothing, charges nothing, calls no external service
 * (no geocoder), and reads only data the staffer can already see. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';

export function isGeoStudentsPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'geo' && parts[2] === 'students' && parts.length === 3;
}

function cleanProgram(raw: string | null): string | null {
  const v = String(raw || '').trim();
  return v && v.length <= 80 ? v : null;
}

export async function handleGeoStudents(input: {
  actor: Actor | null;
  search: URLSearchParams;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const { pool } = input;

  // School scope. Admins see every school; staff see only their own locations.
  const isAdmin = input.actor.role === 'admin';
  const scopeLocations = isAdmin ? null : input.actor.locationIds.slice();
  if (!isAdmin && (!scopeLocations || scopeLocations.length === 0)) {
    return { status: 200, body: { points: [], schools: [], total: 0, located: 0, unlocated: 0, charged: false as const } };
  }

  // Optional single-school filter (must be within scope).
  const schoolFilter = String(input.search.get('school') || '').trim();
  if (schoolFilter && !canSeeLocation(input.actor, schoolFilter)) throw new CrmError(404, 'not_found', 'Not found.');
  const program = cleanProgram(input.search.get('program'));
  const groupRaw = String(input.search.get('group') || '').trim();
  const groupId = groupRaw ? assertUuid(groupRaw) : null;

  const where: string[] = [];
  const params: unknown[] = [];
  if (scopeLocations) { params.push(scopeLocations); where.push(`m.location_id = any($${params.length})`); }
  if (schoolFilter) { params.push(schoolFilter); where.push(`m.location_id = $${params.length}`); }
  if (program) { params.push(program); where.push(`m.program_label = $${params.length}`); }
  const join = groupId ? 'join member_group_members g on g.member_id = m.id and g.group_id = $' + (params.push(groupId)) : '';
  const whereSql = where.length ? 'where ' + where.join(' and ') : '';

  let rows: Array<{ location_id: string; address_postal: string | null; n: string | number }> = [];
  try {
    rows = (await pool.query(
      `select m.location_id, m.address_postal, count(*) as n
         from members m ${join}
         ${whereSql}
         group by m.location_id, m.address_postal`,
      params,
    )).rows as typeof rows;
  } catch (err) {
    rethrowDb(err);
  }

  const byPostal = new Map<string, { postal: string; count: number; bySchool: Record<string, number> }>();
  const schools = new Set<string>();
  let total = 0, located = 0, unlocated = 0;
  for (const r of rows) {
    const n = Number(r.n) || 0;
    total += n;
    const postal = r.address_postal == null ? '' : String(r.address_postal).trim();
    const school = String(r.location_id);
    schools.add(school);
    if (!/^[0-9]{5}$/.test(postal)) { unlocated += n; continue; }
    located += n;
    let pt = byPostal.get(postal);
    if (!pt) { pt = { postal, count: 0, bySchool: {} }; byPostal.set(postal, pt); }
    pt.count += n;
    pt.bySchool[school] = (pt.bySchool[school] || 0) + n;
  }

  return {
    status: 200,
    body: {
      points: Array.from(byPostal.values()).sort((a, b) => b.count - a.count),
      schools: Array.from(schools),
      total, located, unlocated,
      charged: false as const,
    },
  };
}
