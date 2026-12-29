/**
 * Staff lookup for the Enroll / Upgrade sheet.
 * Name, school, status, current plan, and rank only. A parent's name, email or phone number
 * finds the student, but no phone, email, or card data is sent back.
 * Every typed word has to match, in any order (nameWords). A student whose own name matches comes
 * before one who is found by a parent, so the ones left out by the limit are never the closest ones.
 * `side` narrows to LVLUP or Go Ninja before the limit, `near` puts one school first, and `more` in the
 * answer says that somebody was left out.
 * Location grants follow canSeeLocation, including when staff access switches
 * are present (an owner with listed schools is limited to those schools).
 *
 * find=1 is the desk's Find box. It also returns canceled students and open leads, with an
 * age, and 25 rows. Every other caller (the register, enrolling, the door) leaves it
 * out and gets current students only, as before.
 *
 * leads=1 is New Message. While the `message_leads` switch is on, and for a login that works with
 * leads, open leads come after the current students, each marked `kind: 'lead'`. The same schools
 * and the same side as the students. Students who left are not added.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { currentRankOrder } from './current-rank.ts';
import { chicagoToday } from './dates.ts';
import { attachPortalRanks } from './member-portal-rank.ts';
import { SIDE_LOCATIONS, sideOf } from './brand-side.ts';
import { nameLettersSql, nameWords } from './gn-words.ts';
import { ageYears } from './testing-sheet.ts';
import { stageSql } from './lead-stage.ts';
import { notMerged } from './lead-switch.ts';
import { featureOn } from './feature-flags.ts';
import { canEnroll, platformRoleOf } from './scope.ts';

/** Rows when the page does not say how many, and the most it may ask for. */
const SEARCH_LIMIT = 10;
const MOST = 25;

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
  /** Find and New Message only. */
  kind?: 'student' | 'lead';
  age?: number | null;
  /** Find only, for a lead: the other schools where the same person is also a lead. */
  alsoAt?: string[];
};

type SearchOptions = { q?: unknown; limit?: unknown; find?: unknown; locationId?: unknown; side?: unknown; near?: unknown; leads?: unknown };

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

function clampLimit(raw: unknown, usual: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return usual;
  return Math.min(MOST, Math.floor(n));
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => '\\' + ch);
}

/** What is typed, as LIKE patterns. No words means nobody matches, never everybody. */
function typed(q: string) {
  const words = nameWords(q);
  // A phone number, however it is typed. Fewer than four digits would match everyone.
  const digits = /^[\d\s().+-]+$/.test(q) ? q.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '') : '';
  // With an @ any part of the address counts. Without one it has to start with what is typed: "mail" is in half of all addresses.
  const one = q.toLowerCase(), whole = one.includes('@');
  const email = /^\S{3,}$/.test(one) && /[a-z0-9]/.test(one) ? (whole ? '%' : '') + escapeLike(one) + '%' : null;
  return {
    words: words.length ? words.map(word => '%' + escapeLike(word) + '%') : null,
    starts: '% ' + escapeLike(words.join(' ')) + '%',
    phone: digits.length >= 4 ? '%' + digits + '%' : null,
    email,
  };
}
type Typed = ReturnType<typeof typed>;
const phoneIs = (column: string, param: string) => `regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g') like ${param}::text`;
const emailIs = (column: string, param: string) => `lower(coalesce(${column}, '')) like ${param}::text`;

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
): Promise<{ status: number; body: { members: MemberSearchHit[]; more: boolean } }> {
  assertStaff(actor);
  const q = String(opts.q ?? '').trim();
  if (q.length < 2) throw new CrmError(400, 'bad_query', 'Type at least two characters.');
  if (q.length > 80) throw new CrmError(400, 'bad_query', 'Search text is too long.');
  const find = opts.find === '1' || opts.find === true;
  const asked = String(opts.locationId ?? '').trim();
  const oneSchool = asked === 'all' ? '' : asked;
  const side = sideOf(opts.side || null);
  // The wall. Whatever the page asks for only takes schools away from this list.
  const locations = memberSearchLocations(actor).filter(id => (!oneSchool || id === oneSchool) && (!side || SIDE_LOCATIONS[side].includes(id)));
  if (!locations.length) return { status: 200, body: { members: [], more: false } };

  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const locParam = push(locations);
  const said = typed(q);
  const words = push(said.words);
  const starts = push(said.starts);
  const phone = push(said.phone);
  const email = push(said.email);
  const near = push(String(opts.near ?? '').trim());
  const most = clampLimit(opts.limit, find ? MOST : SEARCH_LIMIT);
  // One more than is sent, to know whether somebody is left out.
  const limit = push(most + 1);
  // First who matches, then what is shown about them, so a short word that matches a thousand students stays quick.
  const text =
    `with typed as materialized (
      select m.id, ${find ? `(m.status = 'cancelled')` : 'false'} as gone,
             case when own.name like ${starts}::text then 0 when own.name like all(${words}::text[]) then 1 else 2 end as far
        from members m
        join families f on f.id = m.family_id
        cross join lateral (select ' ' || ${nameLettersSql(`concat_ws(' ', m.first_name, m.last_name, m.preferred_name)`)} as name) own
        cross join lateral (
          select ${nameLettersSql(`concat_ws(' ', f.display_name, string_agg(concat_ws(' ', g.first_name, g.last_name), ' '))`)} as names,
                 coalesce(bool_or(${phoneIs('g.phone', phone)} or ${phoneIs('g.phone_2', phone)}), false) as phone,
                 coalesce(bool_or(${emailIs('g.email', email)} or ${emailIs('g.secondary_email', email)} or ${emailIs('g.email_2', email)}), false) as email
            from guardian_families gf
            join guardians g on g.id = gf.guardian_id
           where gf.family_id = m.family_id
        ) parents
       where m.location_id = any(${locParam}::text[])
         ${find ? '' : `and m.status in ('trial', 'active', 'hold')`}
         and (
           own.name || ' ' || parents.names like all(${words}::text[])
           or parents.phone
           or parents.email
           or ${emailIs('m.email', email)}
           or exists (
             select 1 from member_contacts c
              where c.family_id = m.family_id
                and ${phoneIs('c.phone', phone)}
           )
         )
       order by gone, far, (m.location_id = ${near}::text) desc, m.last_name, m.first_name, m.id
       limit ${limit}
    )
    select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.status,
            payer.name as parent_name,
            f.display_name as family_name,
            plan.plan_name as plan_name,
            rk.rank_name as rank_name${find ? `,
            to_char(m.birth_date, 'YYYY-MM-DD') as birth_date` : ''}
       from typed
       join members m on m.id = typed.id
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
      order by typed.gone, typed.far, (m.location_id = ${near}::text) desc, m.last_name, m.first_name, m.id`;

  const rows = (await pool.query(text, params)).rows;
  if (!find) {
    const wantsLeads = (opts.leads === '1' || opts.leads === true) && canEnroll(platformRoleOf(actor)) && await featureOn(pool, 'message_leads');
    if (!wantsLeads) return { status: 200, body: { members: rows.slice(0, most).map(hitFromRow), more: rows.length > most } };
    // Students first, as the box has always shown them. A third of the rows is kept for leads, so a
    // common name with many students does not push every lead out.
    const leads = await findLeads(pool, locations, said, most + 1);
    const room = Math.min(leads.length, Math.max(most - rows.length, Math.ceil(most / 3)));
    const students = rows.slice(0, most - room).map((row): MemberSearchHit => ({ ...hitFromRow(row), kind: 'student' }));
    return { status: 200, body: { members: [...students, ...leads.slice(0, room)], more: rows.length + leads.length > most } };
  }

  const today = chicagoToday();
  const belts = await attachPortalRanks(pool, rows.map(row => ({ id: String(row.id) })));
  const students = rows.map((row, index): MemberSearchHit => ({
    ...hitFromRow(row),
    rank: belts[index].rankName || hitFromRow(row).rank,
    kind: 'student',
    age: ageYears(row.birth_date == null ? null : String(row.birth_date), today),
  }));
  const leads = await findLeads(pool, locations, said, most + 1, String(opts.near ?? '').trim());
  // A lead is worth more to the desk than a student who left, and less than one who trains.
  const here = students.filter(row => row.status !== 'cancelled');
  const gone = students.filter(row => row.status === 'cancelled');
  const all = [...here, ...leads, ...gone];
  return { status: 200, body: { members: all.slice(0, most), more: all.length > most } };
}

/**
 * Open leads. A lead who joined is found as the student they became.
 *
 * One family that asked at three schools has three lead rows. Find shows that person once, as
 * the lead at the school the login is on, or else the newest one, and says where else they asked.
 * Two rows are one person when the name is the same and they share an email or a phone.
 */
async function findLeads(pool: Sql, locations: string[], said: Typed, most: number, near = ''): Promise<MemberSearchHit[]> {
  const { rows } = await pool.query(
    `select l.id, l.location_id, ${stageSql('l')} as pipeline_status, l.child_age,
            coalesce(nullif(btrim(coalesce(l.first_name, '') || ' ' || coalesce(l.last_name, '')), ''), nullif(btrim(l.child_name), ''), l.guardian_name) as name,
            coalesce(l.guardian_name, '') as parent_name,
            lower(btrim(coalesce(l.email, ''))) as email, right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 10) as phone
       from leads l
      where l.location_id = any($1::text[])
        and l.converted_member_id is null${await notMerged(pool, 'l')}
        and l.pipeline_status in ('new', 'trial_booked', 'trial_attended')
        and (${nameLettersSql(`concat_ws(' ', l.first_name, l.last_name, l.child_name, l.guardian_name, l.guardian_first_name, l.guardian_last_name)`)} like all($2::text[])
          or ${phoneIs('l.phone', '$3')}
          or ${emailIs('l.email', '$4')})
      order by (l.location_id = $6::text) desc, l.created_at desc
      limit $5`,
    [locations, said.words, said.phone, said.email, most * 4, near],
  );
  type Found = { hit: MemberSearchHit; who: string; emails: Set<string>; phones: Set<string> };
  const people: Found[] = [];
  for (const row of rows) {
    const name = String(row.name || '').trim();
    const parent = String(row.parent_name || '').trim();
    const age = /^\d{1,2}$/.test(String(row.child_age ?? '').trim()) ? Number(row.child_age) : null;
    const who = name.toLowerCase().replace(/[^\p{L}]+/gu, '');
    const email = String(row.email || '');
    const phone = String(row.phone || '').length === 10 ? String(row.phone) : '';
    const place = String(row.location_id);
    // Two rows at one school stay two rows: staff can open either, and Possible duplicates lists them.
    const same = who ? people.find(one => one.who === who && one.hit.locationId !== place && ((email && one.emails.has(email)) || (phone && one.phones.has(phone)))) : undefined;
    if (same) {
      if (email) same.emails.add(email);
      if (phone) same.phones.add(phone);
      if (!same.hit.alsoAt!.includes(place)) same.hit.alsoAt!.push(place);
      continue;
    }
    people.push({
      who, emails: new Set(email ? [email] : []), phones: new Set(phone ? [phone] : []),
      hit: {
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
        alsoAt: [],
      },
    });
  }
  return people.slice(0, most).map(one => one.hit);
}
