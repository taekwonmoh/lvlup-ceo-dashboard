/**
 * Staff lookup for the Enroll / Upgrade sheet.
 * Name, school, status, current plan, and rank only. A parent's name or phone number
 * finds the student, but no phone, email, or card data is sent back.
 * Location grants follow canSeeLocation, including when staff access switches
 * are present (an owner with listed schools is limited to those schools).
 *
 * find=1 is the desk's Find box. It also returns canceled students and open leads, with an
 * age, and up to 25 rows. Every other caller (the register, enrolling, the door) leaves it
 * out and gets current students only, as before.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { currentRankOrder } from './current-rank.ts';
import { chicagoToday } from './dates.ts';
import { attachPortalRanks } from './member-portal-rank.ts';
import { ageYears } from './testing-sheet.ts';

const SEARCH_LIMIT = 10;
const FIND_LIMIT = 25;

export type MemberSearchHit = {
  id: string;
  familyId: string | null;
  familyName: string;
  locationId: string;
  name: string;
  membership: string | null;
  rank: string | null;
  status: string;
  parent: string;
  /** Find only. */
  kind?: 'student' | 'lead';
  age?: number | null;
};

type SearchOptions = { q?: unknown; limit?: unknown; find?: unknown; locationId?: unknown };

/** Schools this staff login may search. Empty means the query returns nobody. */
export function memberSearchLocations(actor: Actor): string[] {
  assertStaff(actor);
  const known = (id: string) => isLocationId(id);
  // access present: grants are the list, except an owner with no grants (every school).
  if (actor.access) {
    if (actor.role === 'admin' && actor.locationIds.length === 0) return [...LOCATION_IDS];
    return actor.locationIds.filter(known).filter(id => canSeeLocation(actor, id));
  }
  if (actor.role === 'admin') return [...LOCATION_IDS];
  return actor.locationIds.filter(known).filter(id => canSeeLocation(actor, id));
}

function clampLimit(raw: unknown, most: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return most;
  return Math.min(most, Math.floor(n));
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => '\\' + ch);
}

function hitFromRow(row: Record<string, unknown>): MemberSearchHit {
  const first = row.first_name == null ? '' : String(row.first_name);
  const last = row.last_name == null ? '' : String(row.last_name);
  const familyName = row.family_name == null || String(row.family_name).trim() === ''
    ? last
    : String(row.family_name);
  return {
    id: String(row.id),
    familyId: row.family_id == null ? null : String(row.family_id),
    familyName,
    locationId: String(row.location_id),
    name: [first, last].filter(Boolean).join(' ').trim(),
    membership: row.plan_name == null ? null : String(row.plan_name),
    rank: row.rank_name == null ? null : String(row.rank_name),
    status: String(row.status || ''),
    parent: String(row.parent_name || ''),
  };
}

export async function searchMembersForDesk(
  pool: Sql,
  actor: Actor,
  opts: SearchOptions,
): Promise<{ status: number; body: { members: MemberSearchHit[] } }> {
  assertStaff(actor);
  const q = String(opts.q ?? '').trim();
  if (q.length < 2) throw new CrmError(400, 'bad_query', 'Type at least two characters.');
  if (q.length > 80) throw new CrmError(400, 'bad_query', 'Search text is too long.');
  const find = opts.find === '1' || opts.find === true;
  const oneSchool = String(opts.locationId ?? '').trim();
  const locations = memberSearchLocations(actor).filter(id => !oneSchool || id === oneSchool);
  if (!locations.length) return { status: 200, body: { members: [] } };

  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const locParam = push(locations);
  const pattern = push('%' + escapeLike(q) + '%');
  // A phone number, however it is typed. Fewer than four digits would match everyone.
  const digits = /^[\d\s().+-]+$/.test(q) ? q.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '') : '';
  const phone = push(digits.length >= 4 ? '%' + digits + '%' : null);
  const most = clampLimit(opts.limit, find ? FIND_LIMIT : SEARCH_LIMIT);
  const limit = push(most);
  const text =
    `select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.status,
            payer.name as parent_name,
            f.display_name as family_name,
            plan.plan_name as plan_name,
            rk.rank_name as rank_name${find ? `,
            to_char(m.birth_date, 'YYYY-MM-DD') as birth_date` : ''}
       from members m
       join families f on f.id = m.family_id
       left join lateral (
         select p.name as plan_name
           from membership_members mm
           join memberships ms on ms.id = mm.membership_id
           join plans p on p.id = ms.plan_id
          where mm.member_id = m.id and ms.status = 'active'
          order by ms.started_on desc
          limit 1
       ) plan on true
       left join lateral (
         select r.name as rank_name
           from member_rank_events e
           join ranks r on r.id = e.rank_id
          where e.member_id = m.id
          order by ${currentRankOrder('e', 'r')}
          limit 1
       ) rk on true
       left join lateral (
         select btrim(coalesce(g.first_name, '') || ' ' || coalesce(g.last_name, '')) as name
           from guardian_families gf
           join guardians g on g.id = gf.guardian_id
          where gf.family_id = m.family_id
          order by case gf.role when 'payer' then 0 else 1 end, g.created_at
          limit 1
       ) payer on true
      where m.location_id = any(${locParam}::text[])
        ${find ? '' : `and m.status in ('trial', 'active', 'hold')`}
        and (
          m.first_name ilike ${pattern} escape '\\'
          or m.last_name ilike ${pattern} escape '\\'
          or coalesce(m.preferred_name, '') ilike ${pattern} escape '\\'
          or (coalesce(m.first_name, '') || ' ' || coalesce(m.last_name, '')) ilike ${pattern} escape '\\'
          or coalesce(f.display_name, '') ilike ${pattern} escape '\\'
          or exists (
            select 1 from guardian_families gf
              join guardians g on g.id = gf.guardian_id
             where gf.family_id = m.family_id
               and ((coalesce(g.first_name, '') || ' ' || coalesce(g.last_name, '')) ilike ${pattern} escape '\\'
                 or regexp_replace(coalesce(g.phone, ''), '[^0-9]', '', 'g') like ${phone}::text
                 or regexp_replace(coalesce(g.phone_2, ''), '[^0-9]', '', 'g') like ${phone}::text)
          )
          or exists (
            select 1 from member_contacts c
             where c.family_id = m.family_id
               and regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like ${phone}::text
          )
        )
      order by ${find ? `(m.status = 'cancelled'), (${beginsWith(push(escapeLike(q) + '%'))}) desc, ` : ''}m.last_name, m.first_name
      limit ${limit}`;

  const rows = (await pool.query(text, params)).rows;
  if (!find) return { status: 200, body: { members: rows.map(hitFromRow) } };

  const today = chicagoToday();
  const belts = await attachPortalRanks(pool, rows.map(row => ({ id: String(row.id) })));
  const students = rows.map((row, index): MemberSearchHit => ({
    ...hitFromRow(row),
    rank: belts[index].rankName || hitFromRow(row).rank,
    kind: 'student',
    age: ageYears(row.birth_date == null ? null : String(row.birth_date), today),
  }));
  const leads = await findLeads(pool, locations, q, digits, most);
  // A lead is worth more to the desk than a student who left, and less than one who trains.
  const here = students.filter(row => row.status !== 'cancelled');
  const gone = students.filter(row => row.status === 'cancelled');
  return { status: 200, body: { members: [...here, ...leads, ...gone].slice(0, most) } };
}

function beginsWith(param: string): string {
  return `coalesce(m.first_name, '') ilike ${param} escape '\\' or coalesce(m.last_name, '') ilike ${param} escape '\\'
          or (coalesce(m.first_name, '') || ' ' || coalesce(m.last_name, '')) ilike ${param} escape '\\'`;
}

/** Open leads. A lead who joined is found as the student they became. */
async function findLeads(pool: Sql, locations: string[], q: string, digits: string, most: number): Promise<MemberSearchHit[]> {
  const { rows } = await pool.query(
    `select l.id, l.location_id, l.pipeline_status, l.child_age,
            coalesce(nullif(btrim(coalesce(l.first_name, '') || ' ' || coalesce(l.last_name, '')), ''), nullif(btrim(l.child_name), ''), l.guardian_name) as name,
            coalesce(l.guardian_name, '') as parent_name
       from leads l
      where l.location_id = any($1::text[])
        and l.converted_member_id is null
        and l.pipeline_status in ('new', 'trial_booked', 'trial_attended')
        and (concat_ws(' ', l.guardian_name, l.child_name) ilike $2 escape '\\'
          or concat_ws(' ', l.first_name, l.last_name) ilike $2 escape '\\'
          or concat_ws(' ', l.guardian_first_name, l.guardian_last_name) ilike $2 escape '\\'
          or regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g') like $3::text)
      order by l.created_at desc
      limit $4`,
    [locations, '%' + escapeLike(q) + '%', digits.length >= 4 ? '%' + digits + '%' : null, most],
  );
  return rows.map((row): MemberSearchHit => {
    const name = String(row.name || '').trim();
    const parent = String(row.parent_name || '').trim();
    const age = /^\d{1,2}$/.test(String(row.child_age ?? '').trim()) ? Number(row.child_age) : null;
    return {
      id: String(row.id),
      familyId: null,
      familyName: parent || name,
      locationId: String(row.location_id),
      name,
      membership: null,
      rank: null,
      status: String(row.pipeline_status || 'new'),
      parent: parent === name ? '' : parent,
      kind: 'lead',
      age,
    };
  });
}
