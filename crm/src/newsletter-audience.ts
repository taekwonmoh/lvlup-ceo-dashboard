/**
 * Newsletter audience: schools, members, leads, saved groups, program, and rank.
 * Families that share an email get one copy. Staff only see their schools.
 */
import { resolveRecipients, type AudienceFilter } from './audience.ts';
import { assertStaff, canSeeLocation, platformRoleOf, type Actor } from './auth.ts';
import { LOCATION_IDS, isLocationId } from './automations.ts';
import { isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { isSuppressed, normalizeSuppressionAddress } from './message-suppressions.ts';
import { isUuid, type Sql } from './query.ts';
import { canEnroll } from './scope.ts';

export type NewsletterAudience = {
  locationIds: string[];
  includeMembers: boolean;
  includeLeads: boolean;
  memberIds: string[];
  leadIds: string[];
  groupIds: string[];
  programs: string[];
  ranks: string[];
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
  return {
    locationIds: allowed,
    includeMembers: bag.includeMembers !== false,
    includeLeads: bag.includeLeads === true,
    memberIds,
    leadIds,
    groupIds,
    programs: cleanWords(bag.programs),
    ranks: cleanWords(bag.ranks),
  };
}

async function marketingBlocked(db: Sql, email: string): Promise<boolean> {
  if (await isSuppressed(db, 'email', email)) return true;
  const row = (await db.query(
    `select p.marketing, p.marketing_revoked_at
       from guardians g
       left join notification_preferences p on p.guardian_id = g.id
      where lower(g.email) = $1 or lower(coalesce(g.secondary_email, '')) = $1
      limit 1`,
    [email],
  )).rows[0];
  return !!(row && row.marketing_revoked_at);
}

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
      const resolved = await resolveRecipients(db, actor, { filter });
      ids.push(...resolved.memberIds);
    } else {
      const rows = (await db.query(
        `select m.id, m.location_id from member_group_members gm join members m on m.id = gm.member_id where gm.group_id = $1`,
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

export async function planAudience(db: Sql, actor: Actor, audience: NewsletterAudience): Promise<AudiencePlan> {
  assertStaff(actor);
  const ready: AudiencePerson[] = [];
  const held: AudiencePlan['held'] = [];
  const seen = new Set<string>();
  const families = new Set<string>();

  const memberIds = new Set(audience.memberIds);
  for (const id of await groupMemberIds(db, actor, audience.groupIds)) memberIds.add(id);

  if (audience.includeMembers) {
    for (const locationId of audience.locationIds) {
      const filter: AudienceFilter = {
        location: locationId,
        programs: audience.programs.length ? audience.programs : undefined,
        ranks: audience.ranks.length ? audience.ranks : undefined,
        status: 'active',
      };
      const resolved = await resolveRecipients(db, actor, {
        filter,
        includeIds: [...memberIds],
      });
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
          where m.id = any($1::uuid[])`,
        [resolved.memberIds],
      )).rows;
      const byId = new Map(people.map(row => [String(row.id), row]));
      for (const line of [...resolved.willSend, ...resolved.suppressed]) {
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
        if (resolved.suppressed.some(item => item.email.toLowerCase() === email) || await marketingBlocked(db, email)) {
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
    }
  } else if (memberIds.size) {
    const resolved = await resolveRecipients(db, actor, { includeIds: [...memberIds] });
    for (const line of resolved.willSend) {
      const email = line.email.trim().toLowerCase();
      if (seen.has(email) || await marketingBlocked(db, email)) continue;
      const row = (await db.query(
        `select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.preferred_name
           from members m where m.id = $1`,
        [line.memberId],
      )).rows[0];
      if (!row || !audience.locationIds.includes(String(row.location_id))) continue;
      seen.add(email);
      if (row.family_id) families.add(String(row.family_id));
      const first = String(row.preferred_name || row.first_name || '').trim();
      ready.push({
        email,
        memberId: String(row.id),
        leadId: null,
        locationId: String(row.location_id),
        first,
        last: String(row.last_name || ''),
        familyLast: String(row.last_name || ''),
        name: [first, row.last_name].filter(Boolean).join(' ') || 'Student',
      });
    }
  }

  if (audience.includeLeads || audience.leadIds.length) {
    if (!canEnroll(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'This login cannot email leads.');
    const leads = (await db.query(
      `select id, location_id, email, secondary_email, first_name, last_name, child_name, guardian_first_name, guardian_last_name, guardian_name
         from leads
        where location_id = any($1::text[])
          and ($2::uuid[] is null or id = any($2::uuid[]) or $3::boolean)`,
      [audience.locationIds, audience.leadIds.length ? audience.leadIds : null, audience.includeLeads],
    )).rows;
    for (const lead of leads) {
      if (!canSeeLocation(actor, String(lead.location_id))) continue;
      if (!audience.includeLeads && !audience.leadIds.includes(String(lead.id))) continue;
      const email = String(lead.email || lead.secondary_email || '').trim().toLowerCase();
      const first = String(lead.first_name || lead.guardian_first_name || String(lead.child_name || '').split(' ')[0] || '').trim();
      const name = String(lead.child_name || lead.guardian_name || 'Lead');
      if (!isValidEmail(email)) {
        held.push({ email: null, name, reason: 'no_contact', memberId: null, leadId: String(lead.id) });
        continue;
      }
      if (await marketingBlocked(db, email) || (normalizeSuppressionAddress('email', email) && await isSuppressed(db, 'email', email))) {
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
  return { schools, programs, ranks, groups };
}
