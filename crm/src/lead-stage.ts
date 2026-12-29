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
       where sb.lead_id = ${l}.id and sb.kind = 'trial' and sb.status in ('booked', 'waitlist') and ss.status = 'scheduled')
    then 'trial_booked' else ${l}.pipeline_status end`;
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
