/**
 * The newsletter planner as it was before it was made fast: one family and one address at a time.
 * It is kept only so a test can show that the fast one gives the same answer. Nothing in src uses it.
 */
import { resolveRecipients, type AudienceFilter } from '../src/audience.ts';
import { assertStaff, canSeeLocation, platformRoleOf, type Actor } from '../src/auth.ts';
import { isValidEmail } from '../src/email-send.ts';
import { CrmError } from '../src/errors.ts';
import { moreNewsletterAdults } from '../src/message-choices.ts';
import { isSuppressed, normalizeSuppressionAddress } from '../src/message-suppressions.ts';
import { marketingBlocked, type AudiencePerson, type AudiencePlan, type BuiltinAudience, type NewsletterAudience } from '../src/newsletter-audience.ts';
import type { Sql } from '../src/query.ts';
import { canEnroll } from '../src/scope.ts';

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

export async function planAudienceOneByOne(db: Sql, actor: Actor, audience: NewsletterAudience): Promise<AudiencePlan> {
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
      const matched = await resolveRecipients(db, actor, { filter });
      let allowedIds = matched.memberIds;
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
        ? await resolveRecipients(db, actor, { includeIds: chosen })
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
      // The other adults who said yes, on the same families. Each address once, whatever else it is on.
      const byFamily = new Map<string, Record<string, any>>();
      for (const row of people) {
        const family = String(row.family_id || '');
        if (family && !byFamily.has(family) && canSeeLocation(actor, String(row.location_id)) && (audience.locationIds.includes(String(row.location_id)) || memberIds.has(String(row.id)))) byFamily.set(family, row);
      }
      for (const adult of await moreNewsletterAdults(db, [...byFamily.keys()])) {
        const row = byFamily.get(adult.familyId);
        if (!row || seen.has(adult.email) || !isValidEmail(adult.email) || await marketingBlocked(db, adult.email)) continue;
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
