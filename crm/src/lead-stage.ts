/**
 * The stage a lead is really in, for every list and count.
 *
 * `leads.pipeline_status` is moved by syncLead() in first-class.ts whenever a first class is
 * booked, moved or marked. A lead can still say `new` while it has a first class on the books:
 * a class copied in from GymDesk after it had started was never passed to syncLead, and a
 * booking saved before syncLead existed was never looked at again. Such a lead belongs under
 * Trials. Reading it here means the page is right without rewriting a row.
 */

/** SQL for the stage of the lead in table alias `l`. */
export function stageSql(l: string): string {
  return `case when ${l}.pipeline_status = 'new' and exists (
      select 1 from bookings sb join class_sessions ss on ss.id = sb.session_id
       where sb.lead_id = ${l}.id and sb.kind = 'trial' and sb.status in ('booked', 'waitlist', 'no_show') and ss.status = 'scheduled')
    then 'trial_booked' else ${l}.pipeline_status end`;
}

const digits = (column: string) => `right(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), 10)`;
const letters = (column: string) => `lower(regexp_replace(coalesce(${column}, ''), '[^[:alpha:]]', '', 'g'))`;

/**
 * SQL that is true when the lead in alias `l` became a student.
 *
 * Enrolling in the CRM marks the lead. A family that was enrolled any other way, such as a
 * student copied in from GymDesk, never had its lead marked, so the lead is also counted when
 * its school has a student with the same first name, in a family with the lead's email or
 * phone, who started on or after the day the lead came in. A brother or sister who was already
 * a student has another first name or an earlier start, so they are not counted.
 */
export function leadJoinedSql(l: string): string {
  const firstName = `coalesce(nullif(btrim(${l}.first_name), ''), split_part(btrim(coalesce(${l}.child_name, '')), ' ', 1))`;
  return `(${l}.pipeline_status = 'converted' or ${l}.converted_member_id is not null or exists (
      select 1 from members jm
       where jm.location_id = ${l}.location_id
         and ${letters('jm.first_name')} <> '' and ${letters('jm.first_name')} = ${letters(firstName)}
         and coalesce(jm.started_on, (jm.created_at at time zone 'America/Chicago')::date) >= (${l}.created_at at time zone 'America/Chicago')::date
         and exists (
           select 1 from guardian_families jf join guardians jg on jg.id = jf.guardian_id
            where jf.family_id = jm.family_id
              and ((nullif(btrim(${l}.email), '') is not null and lower(btrim(${l}.email)) in (lower(btrim(jg.email)), lower(btrim(jg.secondary_email)), lower(btrim(jg.email_2))))
                or (length(${digits(`${l}.phone`)}) = 10 and ${digits(`${l}.phone`)} in (${digits('jg.phone')}, ${digits('jg.phone_2')}))))))`;
}

export const OPEN_STAGES = ['new', 'trial_booked', 'trial_attended'] as const;

const STAGE_WORDS: Record<string, string> = {
  new: 'New lead',
  trial_booked: 'First class booked',
  trial_attended: 'Came to a first class',
  converted: 'Enrolled',
  lost: 'Closed',
};

export function stageLabel(stage: unknown): string {
  return STAGE_WORDS[String(stage || 'new')] || 'New lead';
}

const NO_NAME = /^(website\s*sign[\s-]*up|web\s*sign[\s-]*up|visitor|guest|lead|unknown|none|n\/?a|test|-+)$/i;

/** A name that is only a placeholder from an import, like "Website signup", is no name. */
export function realName(value: unknown): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return NO_NAME.test(text) ? '' : text;
}

export type LeadNames = { student: string; studentFirst: string; studentLast: string; parent: string; parentFirst: string; parentLast: string; unnamed: boolean };

/**
 * The student and the parent of a lead, as two names. An import that put one name in both boxes
 * gives it to the student only when a child name was typed, so a parent is not shown twice.
 */
export function leadNames(row: {
  first_name?: unknown; last_name?: unknown; child_name?: unknown;
  guardian_name?: unknown; guardian_first_name?: unknown; guardian_last_name?: unknown;
}): LeadNames {
  const one = (value: unknown) => realName(value);
  const typedFirst = one(row.first_name), typedLast = one(row.last_name);
  const child = one(row.child_name);
  const student = [typedFirst, typedLast].filter(Boolean).join(' ') || child;
  const parentTyped = [one(row.guardian_first_name), one(row.guardian_last_name)].filter(Boolean).join(' ');
  let parent = one(row.guardian_name) || parentTyped;
  // The same words in both boxes are one person. They stay the student, and the parent is not known.
  if (parent && student && parent.toLowerCase() === student.toLowerCase()) parent = '';
  const split = (name: string) => { const parts = name.split(' ').filter(Boolean); return { first: parts[0] || '', last: parts.slice(1).join(' ') }; };
  const s = typedFirst ? { first: typedFirst, last: typedLast } : split(student);
  const p = parent && parent === parentTyped ? { first: one(row.guardian_first_name), last: one(row.guardian_last_name) } : split(parent);
  return { student, studentFirst: s.first, studentLast: s.last, parent, parentFirst: p.first, parentLast: p.last, unnamed: !student };
}

/**
 * SQL: a first class that is on the books and still coming: booked or on the waiting list, in a class that
 * runs. For `bookings b` joined to `class_sessions s`. The list of first classes and the "Trials this week"
 * number on Today both count by this, so the number and the list it opens cannot disagree.
 */
export const COMING_FIRST_CLASS = `b.kind = 'trial' and b.status in ('booked', 'waitlist') and s.status = 'scheduled'`;
/** SQL: the day of a class at its school. Every school is in America/Chicago. For `class_sessions s`. */
export const TRIAL_DAY = `(s.starts_at at time zone 'America/Chicago')::date`;
