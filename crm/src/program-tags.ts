/**
 * Program tags for a free first class. Applied at booking, and again when a
 * person reports Here or the student enrolls. Other PROGRAM - * tags on that
 * profile are replaced. Unrelated tags stay.
 *
 * Behind crm_feature_flags.first_class_followups, which defaults off.
 */
import { featureOn } from './feature-flags.ts';
import { ageNumber } from './first-class.ts';
import { isFirstClassProgram } from './first-class-titles.ts';
import type { Sql } from './query.ts';
import { writeTag } from './tag-effects.ts';

export const PROGRAM_TAGS = {
  mini_tigers: 'PROGRAM - MINI TIGERS',
  tigers: 'PROGRAM - TIGERS',
  beginners: 'PROGRAM - BEGINNERS',
  adult: 'PROGRAM - ADULT',
  fitboxing: 'PROGRAM - FITBOXING',
} as const;

export const VOICE_ADULT = 'VOICE - ADULT';

export type ProgramTrack = 'kids' | 'adult' | 'fitboxing';

/** Mini Tigers, Tigers, Beginners / ages 8+ / Kids & Teens, Adult, Fitboxing. */
export function programTagFor(program: unknown, age: unknown): { tags: string[]; track: ProgramTrack } {
  const years = ageNumber(age);
  const adultAge = years != null && years >= 18;
  if (program === 'fitboxing') return { tags: [PROGRAM_TAGS.fitboxing], track: 'fitboxing' };
  if (program === 'adults' || (program === 'teens' && adultAge) || (adultAge && program !== 'mini_tigers' && program !== 'tigers' && program !== 'beginners')) {
    return { tags: [PROGRAM_TAGS.adult, VOICE_ADULT], track: 'adult' };
  }
  if (program === 'mini_tigers') return { tags: [PROGRAM_TAGS.mini_tigers], track: 'kids' };
  if (program === 'tigers') return { tags: [PROGRAM_TAGS.tigers], track: 'kids' };
  if (program === 'beginners' || program === 'teens' || !isFirstClassProgram(program)) {
    return { tags: [PROGRAM_TAGS.beginners], track: adultAge ? 'adult' : 'kids' };
  }
  return { tags: [PROGRAM_TAGS.beginners], track: 'kids' };
}

async function tagId(db: Sql, name: string, locationId: string): Promise<string | null> {
  const row = (await db.query(
    `select id from tags
      where lower(name) = lower($1) and archived = false and (location_id = $2 or location_id is null)
      order by (location_id is null), id limit 1`,
    [name, locationId],
  )).rows[0];
  return row?.id ? String(row.id) : null;
}

async function replaceProgramTags(db: Sql, input: {
  locationId: string;
  leadId?: string | null;
  memberId?: string | null;
  keep: string[];
}): Promise<void> {
  const subject = input.memberId
    ? { memberId: input.memberId, leadId: null, familyId: null }
    : input.leadId
      ? { memberId: null, leadId: input.leadId, familyId: null }
      : null;
  if (!subject) return;
  const current = (await db.query(
    `select t.id, t.name from entity_tags e join tags t on t.id = e.tag_id
      where e.member_id is not distinct from $1 and e.lead_id is not distinct from $2
        and (t.name ilike 'PROGRAM - %' or lower(t.name) = lower($3))`,
    [subject.memberId, subject.leadId, VOICE_ADULT],
  )).rows;
  const keep = new Set(input.keep.map(name => name.toLowerCase()));
  for (const row of current) {
    if (keep.has(String(row.name).toLowerCase())) continue;
    await writeTag(db, { op: 'remove', tagId: String(row.id), subject, addedBy: null, source: 'automation' });
  }
  for (const name of input.keep) {
    const id = await tagId(db, name, input.locationId);
    if (!id) continue;
    await writeTag(db, { op: 'add', tagId: id, subject, addedBy: null, source: 'automation' });
  }
}

/** Apply the program tag for this lead's latest first class. No-op while the switch is off. */
export async function applyProgramTagsForLead(db: Sql, leadId: string): Promise<string[]> {
  if (!await featureOn(db, 'first_class_followups')) return [];
  const lead = (await db.query(
    `select l.id, l.location_id, l.child_age, l.converted_member_id,
            (select s.trial_program from bookings b join class_sessions s on s.id = b.session_id
              where b.lead_id = l.id and b.kind = 'trial' and b.status in ('booked', 'no_show')
              order by s.starts_at desc limit 1) as program
       from leads l where l.id = $1`,
    [leadId],
  )).rows[0];
  if (!lead) return [];
  const mapped = programTagFor(lead.program, lead.child_age);
  await replaceProgramTags(db, { locationId: String(lead.location_id), leadId, keep: mapped.tags });
  if (lead.converted_member_id) {
    await replaceProgramTags(db, { locationId: String(lead.location_id), memberId: String(lead.converted_member_id), keep: mapped.tags });
  }
  return mapped.tags;
}
