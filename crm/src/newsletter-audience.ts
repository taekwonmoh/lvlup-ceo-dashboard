/**
 * Newsletter audience: schools, members, leads, saved groups, program, and rank.
 * Families that share an email get one copy. Another adult on the family gets one of their own only
 * after they asked for it (message-choices.ts). Staff only see their schools.
 */
import { resolveMemberIds, resolveRecipientsTogether, type AudienceFilter } from './audience.ts';
import { assertStaff, canSeeLocation, platformRoleOf, type Actor } from './auth.ts';
import { LOCATION_IDS, isLocationId } from './automations.ts';
import { isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { moreNewsletterAdults } from './message-choices.ts';
import { normalizeSuppressionAddress, suppressedAmong } from './message-suppressions.ts';
import { newslettersBlocked } from './newsletter-optouts.ts';
import { isUuid, type Sql } from './query.ts';
import { canEnroll } from './scope.ts';

export const SCHOOL_NAMES: Record<string, string> = {
  waunakee: 'Waunakee',
  verona: 'Verona',
  eastmad: 'East Madison',
  deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

export const BUILTIN_AUDIENCES = [
  { id: 'active_taekwondo', name: 'Active Taekwondo students' },
  { id: 'athlete_development', name: 'Athlete Development' },
  { id: 'competition_team', name: 'Competition Team' },
  { id: 'black_belts', name: 'Black belts' },
] as const;

export type BuiltinAudience = typeof BUILTIN_AUDIENCES[number]['id'];

const LEAD_OPEN = ['new', 'booked', 'showed', 'no_show'];
const LEAD_ALL = [...LEAD_OPEN, 'enrolled', 'cold'];

export type NewsletterAudience = {
  locationIds: string[];
  includeMembers: boolean;
  includeLeads: boolean;
  memberIds: string[];
  leadIds: string[];
  groupIds: string[];
  programs: string[];
  ranks: string[];
  presets: BuiltinAudience[];
  leadStatuses: string[];
};

export type AudiencePerson = {
  email: string;
  memberId: string | null;
  leadId: string | null;
  locationId: string;
  first: string;
  last: string;
  familyLast: string;
  name: string;
  /** On the list only because their family added them (family-logins.ts). */
  added?: true;
};

export type AudiencePlan = {
  ready: AudiencePerson[];
  held: { email: string | null; name: string; reason: string; memberId: string | null; leadId: string | null }[];
  recipientCount: number;
  familyCount: number;
};

function cleanIds(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : []).map(id => String(id ?? '').trim().toLowerCase()).filter(Boolean))];
}

function cleanWords(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : []).map(item => String(item ?? '').trim()).filter(Boolean))].slice(0, 40);
}

export function readAudience(value: unknown, actor: Actor): NewsletterAudience {
  const bag = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const requested = cleanWords(bag.locationIds).filter(isLocationId);
  const locationIds = (requested.length ? requested : actor.locationIds.filter(isLocationId));
  if (requested.some(id => !canSeeLocation(actor, id))) throw new CrmError(404, 'not_found', 'Not found.');
  const allowed = locationIds.filter(id => canSeeLocation(actor, id));
  if (!allowed.length) throw new CrmError(400, 'bad_location', 'Pick at least one school you can open.');
  const memberIds = cleanIds(bag.memberIds);
  const leadIds = cleanIds(bag.leadIds);
  const groupIds = cleanIds(bag.groupIds);
  if ([...memberIds, ...leadIds, ...groupIds].some(id => !isUuid(id))) {
    throw new CrmError(400, 'bad_id', 'Every person and group must be an id.');
  }
  const presets = cleanWords(bag.presets).filter((id): id is BuiltinAudience => BUILTIN_AUDIENCES.some(row => row.id === id));
  const leadStatuses = cleanWords(bag.leadStatuses).filter(status => LEAD_ALL.includes(status));
  return {
    locationIds: allowed,
    includeMembers: bag.includeMembers === true,
    includeLeads: bag.includeLeads === true,
    memberIds,
    leadIds,
    groupIds,
    programs: cleanWords(bag.programs),
    ranks: cleanWords(bag.ranks),
    presets,
    leadStatuses: leadStatuses.length ? leadStatuses : LEAD_OPEN,
  };
}

async function presetMemberIds(db: Sql, locationIds: string[], presets: BuiltinAudience[]): Promise<string[]> {
  if (!presets.length) return [];
  const ids = new Set<string>();
  for (const preset of presets) {
    let sql = '';
    if (preset === 'active_taekwondo') {
      sql = `select distinct mm.member_id as id
               from memberships ms
               join membership_members mm on mm.membership_id = ms.id
               join plans p on p.id = ms.plan_id
               join members m on m.id = mm.member_id
              where ms.location_id = any($1::text[]) and ms.status = 'active' and m.status = 'active' and p.program = 'taekwondo'`;
    } else if (preset === 'athlete_development') {
      sql = `select distinct mm.member_id as id
               from memberships ms
               join membership_members mm on mm.membership_id = ms.id
               join plans p on p.id = ms.plan_id
               join members m on m.id = mm.member_id
              where ms.location_id = any($1::text[]) and ms.status = 'active' and m.status = 'active'
                and (p.tier = 'adp' or p.program = 'leadership'
                  or exists (select 1 from plan_program_access a where a.plan_id = p.id and a.program = 'athlete_development'))`;
    } else if (preset === 'competition_team') {
      sql = `select distinct mm.member_id as id
               from memberships ms
               join membership_members mm on mm.membership_id = ms.id
               join plans p on p.id = ms.plan_id
               join members m on m.id = mm.member_id
              where ms.location_id = any($1::text[]) and ms.status = 'active' and m.status = 'active'
                and exists (select 1 from plan_program_access a where a.plan_id = p.id and a.program = 'competition_team')`;
    } else {
      sql = `select distinct m.id
               from members m
               join lateral (
                 select r.canonical_id, r.name
                   from member_rank_events e
                   join ranks r on r.id = e.rank_id
                  where e.member_id = m.id
                  order by e.created_at desc
                  limit 1
               ) r on true
              where m.location_id = any($1::text[]) and m.status = 'active'
                and (r.canonical_id ~ '^songahm\\.bb[1-9]$' or r.name ~* 'degree black')`;
    }
    const rows = (await db.query(sql, [locationIds])).rows;
    for (const row of rows) ids.add(String(row.id));
  }
  return [...ids];
}

/** Nobody on this list gets a newsletter. Asked right before each one goes out. The planner asks `newslettersBlocked` for the whole list at once. */
export const marketingBlocked = async (db: Sql, email: string): Promise<boolean> => (await newslettersBlocked(db, [email])).size > 0;

async function groupMemberIds(db: Sql, actor: Actor, groupIds: string[]): Promise<string[]> {
  if (!groupIds.length) return [];
  const groups = (await db.query(
    `select id, created_by, kind, rule_json, location_id from member_groups where id = any($1::uuid[])`,
    [groupIds],
  )).rows;
  if (groups.length !== groupIds.length) throw new CrmError(404, 'not_found', 'Not found.');
  const ids: string[] = [];
  for (const group of groups) {
    if (String(group.created_by) !== actor.email && actor.role !== 'admin') {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    if (group.kind === 'rule' && group.rule_json) {
      const filter = group.rule_json as AudienceFilter;
      if (!filter.location || !canSeeLocation(actor, filter.location)) throw new CrmError(404, 'not_found', 'Not found.');
      ids.push(...await resolveMemberIds(db, actor, { filter }));
    } else {
      const rows = (await db.query(
        `select m.id, m.location_id from member_group_members gm join members m on m.id = gm.member_id where gm.group_id = $1 and m.status = 'active'`,
        [group.id],
      )).rows;
      for (const row of rows) {
        if (!canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
        ids.push(String(row.id));
      }
    }
  }
  return [...new Set(ids)];
}

/**
 * Who gets it and who is held back. The number of queries depends on how many schools and saved
 * groups are chosen, not on how many people: every address of a school is asked about in one
 * query (unsubscribes, spam, a "no" on a form or in a sign-in), not one address at a time. With
 * one query for each person the review of a few hundred addresses did not answer in time.
 * The one thing that adds a query is a family whose first contact is shared by two parents saved
 * at the same moment (`familyEmailsFor`): one more for each such family.
 */
export async function planAudience(db: Sql, actor: Actor, audience: NewsletterAudience): Promise<AudiencePlan> {
  assertStaff(actor);
  const ready: AudiencePerson[] = [];
  const held: AudiencePlan['held'] = [];
  const seen = new Set<string>();
  const families = new Set<string>();

  const memberIds = new Set(audience.memberIds);
  for (const id of await groupMemberIds(db, actor, audience.groupIds)) memberIds.add(id);
  for (const id of await presetMemberIds(db, audience.locationIds, audience.presets || [])) memberIds.add(id);

  const filterOnly = !audience.includeMembers && !memberIds.size && (audience.programs.length > 0 || audience.ranks.length > 0);
  if (audience.includeMembers || memberIds.size || filterOnly) {
    for (const locationId of audience.locationIds) {
      const filter: AudienceFilter = { location: locationId, status: 'active' };
      let allowedIds = await resolveMemberIds(db, actor, { filter });
      if (audience.programs.length || audience.ranks.length) {
        const narrowed = (await db.query(
          `select m.id
             from members m
             left join lateral (
               select p.program::text as program
                 from membership_members mm
                 join memberships ms on ms.id = mm.membership_id
                 join plans p on p.id = ms.plan_id
                where mm.member_id = m.id and ms.status = 'active'
                order by ms.started_on desc
                limit 1
             ) prog on true
             left join lateral (
               select r.name, r.canonical_id, r.id::text as rank_id
                 from member_rank_events e
                 join ranks r on r.id = e.rank_id
                where e.member_id = m.id
                order by e.created_at desc
                limit 1
             ) rk on true
            where m.id = any($1::uuid[])
              and ($2::text[] is null or prog.program = any($2::text[]))
              and ($3::text[] is null or rk.name = any($3::text[]) or rk.canonical_id = any($3::text[]) or rk.rank_id = any($3::text[]))`,
          [allowedIds, audience.programs.length ? audience.programs : null, audience.ranks.length ? audience.ranks : null],
        )).rows;
        allowedIds = narrowed.map(row => String(row.id));
      }
      const allowed = new Set(allowedIds);
      const chosen = [...allowed].filter(id => audience.includeMembers || filterOnly || memberIds.has(id));
      const resolved = chosen.length
        ? await resolveRecipientsTogether(db, actor, { includeIds: chosen })
        : { memberIds: [] as string[], willSend: [] as { memberId: string | null; email: string }[], suppressed: [] as { email: string; memberId: string | null }[] };
      const people = (await db.query(
        `select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.preferred_name,
                g.email, g.secondary_email, g.last_name as family_last, f.display_name
           from members m
           left join families f on f.id = m.family_id
           left join lateral (
             select gu.email, gu.secondary_email, gu.last_name
               from guardian_families gf
               join guardians gu on gu.id = gf.guardian_id
              where gf.family_id = m.family_id
              order by case gf.role when 'payer' then 0 else 1 end, gu.created_at
              limit 1
           ) g on true
          where m.id = any($1::uuid[]) and m.status = 'active'`,
        [resolved.memberIds],
      )).rows;
      const byId = new Map(people.map(row => [String(row.id), row]));
      const lines = [...resolved.willSend, ...resolved.suppressed];
      const stopped = new Set(resolved.suppressed.map(item => item.email.toLowerCase()));
      const blocked = await newslettersBlocked(db, lines.map(line => line.email));
      for (const line of lines) {
        const row = line.memberId ? byId.get(line.memberId) : undefined;
        if (!row || !canSeeLocation(actor, String(row.location_id))) continue;
        if (!audience.locationIds.includes(String(row.location_id)) && !memberIds.has(String(row.id))) continue;
        const email = String(line.email || '').trim().toLowerCase();
        const first = String(row.preferred_name || row.first_name || '').trim();
        const last = String(row.last_name || '').trim();
        const name = [first, last].filter(Boolean).join(' ') || 'Student';
        if (!isValidEmail(email)) {
          held.push({ email: null, name, reason: 'no_contact', memberId: String(row.id), leadId: null });
          continue;
        }
        if (stopped.has(email) || blocked.has(email)) {
          held.push({ email, name, reason: 'opted_out', memberId: String(row.id), leadId: null });
          continue;
        }
        if (seen.has(email)) {
          held.push({ email, name, reason: 'same_contact', memberId: String(row.id), leadId: null });
          continue;
        }
        seen.add(email);
        if (row.family_id) families.add(String(row.family_id));
        ready.push({
          email,
          memberId: String(row.id),
          leadId: null,
          locationId: String(row.location_id),
          first,
          last,
          familyLast: String(row.family_last || row.display_name || last),
          name,
        });
      }
      // The other adults who said yes, on the same families. Each address once, whatever else it is on.
      const byFamily = new Map<string, Record<string, any>>();
      for (const row of people) {
        const family = String(row.family_id || '');
        if (family && !byFamily.has(family) && canSeeLocation(actor, String(row.location_id)) && (audience.locationIds.includes(String(row.location_id)) || memberIds.has(String(row.id)))) byFamily.set(family, row);
      }
      const adults = await moreNewsletterAdults(db, [...byFamily.keys()]);
      const blockedAdults = await newslettersBlocked(db, adults.map(adult => adult.email));
      for (const adult of adults) {
        const row = byFamily.get(adult.familyId);
        if (!row || seen.has(adult.email) || !isValidEmail(adult.email) || blockedAdults.has(normalizeSuppressionAddress('email', adult.email) || '')) continue;
        seen.add(adult.email);
        families.add(adult.familyId);
        const first = String(row.preferred_name || row.first_name || '').trim();
        const last = String(row.last_name || '').trim();
        ready.push({
          email: adult.email, memberId: String(row.id), leadId: null, locationId: String(row.location_id), first, last,
          familyLast: String(row.family_last || row.display_name || last), name: [first, last].filter(Boolean).join(' ') || 'Student',
          ...(adult.added ? { added: true as const } : {}),
        });
      }
    }
  }

  if (audience.includeLeads || audience.leadIds.length) {
    if (!canEnroll(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'This login cannot email leads.');
    const leads = (await db.query(
      `select id, location_id, email, secondary_email, first_name, last_name, child_name, guardian_first_name, guardian_last_name, guardian_name, status
         from leads
        where location_id = any($1::text[])
          and ($2::uuid[] is null or id = any($2::uuid[]) or $3::boolean)
          and (id = any($2::uuid[]) or status::text = any($4::text[]))`,
      [audience.locationIds, audience.leadIds.length ? audience.leadIds : null, audience.includeLeads, audience.leadStatuses],
    )).rows;
    const leadEmail = (lead: Record<string, any>) => String(lead.email || lead.secondary_email || '').trim().toLowerCase();
    const blockedLeads = await newslettersBlocked(db, leads.map(leadEmail));
    const stoppedLeads = await suppressedAmong(db, 'email', leads.map(leadEmail));
    for (const lead of leads) {
      if (!canSeeLocation(actor, String(lead.location_id))) continue;
      if (!audience.includeLeads && !audience.leadIds.includes(String(lead.id))) continue;
      const email = leadEmail(lead);
      const first = String(lead.first_name || lead.guardian_first_name || String(lead.child_name || '').split(' ')[0] || '').trim();
      const name = String(lead.child_name || lead.guardian_name || 'Lead');
      if (!isValidEmail(email)) {
        held.push({ email: null, name, reason: 'no_contact', memberId: null, leadId: String(lead.id) });
        continue;
      }
      if (blockedLeads.has(email) || stoppedLeads.has(normalizeSuppressionAddress('email', email) || '')) {
        held.push({ email, name, reason: 'opted_out', memberId: null, leadId: String(lead.id) });
        continue;
      }
      if (seen.has(email)) {
        held.push({ email, name, reason: 'same_contact', memberId: null, leadId: String(lead.id) });
        continue;
      }
      seen.add(email);
      ready.push({
        email,
        memberId: null,
        leadId: String(lead.id),
        locationId: String(lead.location_id),
        first,
        last: String(lead.last_name || lead.guardian_last_name || ''),
        familyLast: String(lead.guardian_last_name || lead.last_name || ''),
        name,
      });
    }
  }

  return { ready, held, recipientCount: ready.length, familyCount: families.size || ready.length };
}

export async function audienceOptions(db: Sql, actor: Actor, locationIds: string[]) {
  const schools = (locationIds.length ? locationIds : [...LOCATION_IDS]).filter(id => canSeeLocation(actor, id));
  const programs = (await db.query(
    `select distinct p.program as program
       from memberships ms
       join plans p on p.id = ms.plan_id
      where ms.location_id = any($1::text[]) and ms.status = 'active' and p.program is not null
      order by 1`,
    [schools],
  )).rows.map(row => String(row.program));
  const ranks = (await db.query(
    `select distinct r.name
       from members m
       join member_rank_events e on e.member_id = m.id
       join ranks r on r.id = e.rank_id
      where m.location_id = any($1::text[]) and m.status = 'active'
      order by 1`,
    [schools],
  )).rows.map(row => String(row.name));
  const groups = (await db.query(
    `select id, name, location_id, kind from member_groups
      where created_by = $1 or $2::boolean
      order by updated_at desc
      limit 50`,
    [actor.email, actor.role === 'admin'],
  )).rows.map(row => ({ id: String(row.id), name: String(row.name), locationId: row.location_id, kind: String(row.kind) }));
  return {
    schools: schools.map(id => ({ id, name: SCHOOL_NAMES[id] || id })),
    programs,
    ranks,
    groups,
    presets: BUILTIN_AUDIENCES,
    leadStatuses: [
      { id: 'new', name: 'New' },
      { id: 'booked', name: 'Booked' },
      { id: 'showed', name: 'Showed' },
      { id: 'no_show', name: 'No show' },
      { id: 'enrolled', name: 'Enrolled' },
      { id: 'cold', name: 'Cold' },
    ],
  };
}
