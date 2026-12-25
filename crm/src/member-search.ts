/**
 * Staff lookup for the Enroll / Upgrade sheet.
 * Name, school, status, current plan, and rank only. A parent's name or phone number
 * finds the student, but no phone, email, or card data is sent back.
 * Location grants follow canSeeLocation, including when staff access switches
 * are present (an owner with listed schools is limited to those schools).
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { currentRankOrder } from './current-rank.ts';

const SEARCH_LIMIT = 10;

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
};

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

function clampLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return SEARCH_LIMIT;
  return Math.min(SEARCH_LIMIT, Math.floor(n));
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
  opts: { q?: unknown; limit?: unknown },
): Promise<{ status: number; body: { members: MemberSearchHit[] } }> {
  assertStaff(actor);
  const q = String(opts.q ?? '').trim();
  if (q.length < 2) throw new CrmError(400, 'bad_query', 'Type at least two characters.');
  if (q.length > 80) throw new CrmError(400, 'bad_query', 'Search text is too long.');
  const locations = memberSearchLocations(actor);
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
  const limit = push(clampLimit(opts.limit));
  const text =
    `select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.status,
            payer.name as parent_name,
            f.display_name as family_name,
            plan.plan_name as plan_name,
            rk.rank_name as rank_name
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
        and m.status in ('trial', 'active', 'hold')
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
                 or regexp_replace(coalesce(g.phone, '') || ' ' || coalesce(g.phone_2, ''), '[^0-9 ]', '', 'g') like ${phone}::text)
          )
          or exists (
            select 1 from member_contacts c
             where c.family_id = m.family_id
               and regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like ${phone}::text
          )
        )
      order by m.last_name, m.first_name
      limit ${limit}`;

  const rows = (await pool.query(text, params)).rows;
  return { status: 200, body: { members: rows.map(hitFromRow) } };
}
