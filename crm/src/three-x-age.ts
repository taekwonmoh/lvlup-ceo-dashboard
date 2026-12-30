/**
 * Standard 3x is not for a Tigers age child. The owner, December 29, 2026: "Tigers age child should
 * not be able to sign up for 3X at all. They need to do the standard 2X, and if they want more than
 * that, they would need to join Tiger Leaders."
 *
 * Tigers are ages 5 to 7 and Mini Tigers 3 and 4, so the rule is the birth date: under 8 on the day
 * of the sign-up, no Standard 3x. It is asked by the server on every road to a membership: staff
 * enrollment, Change membership, the family sign-up, and the website.
 *
 * No birth date: where a membership is made or changed, it is refused until the birth date is on
 * file, because nobody can say the student is 8. Where only a request for staff is saved, it goes
 * on, and the staff enrollment that finishes it needs the birthday and asks again.
 */
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { ageOn } from './lead-birth.ts';
import { FRESH, isUuid, type Sql } from './query.ts';

type Reader = Pick<Sql, 'query'>;

export const THREE_X_MIN_AGE = 8 as const;

export const THREE_X_AGE_WORDS = {
  staff: (student: string) => `${student} is under 8. Standard 3x is not offered at the Tigers age. Pick Standard 2x. A Tigers student who wants more classes joins Tiger Leaders. Nothing was saved.`,
  staffNoBirth: (student: string) => `Standard 3x is for students 8 and older, and ${student} has no birth date on file. Add the birth date first. Nothing was saved.`,
  family: 'Standard 3x is for students 8 and older. Please choose the Standard membership. A younger student who wants more classes can join Tiger Leaders, so ask us at the school.',
  familyNoBirth: 'Please enter the student’s birth date. Standard 3x is for students 8 and older.',
};

/** "2027 Standard 3x Membership - 6 months prepaid" is the same membership as the name without the ending. */
const withoutTerm = (name: string) => name.replace(/\s*[-–—(,]\s*(\d{1,2}|six|twelve|one)[\s-]*(months?|years?)(\s*(prepaid|paid up front|up front))?\s*\)?\s*$/i, '')
  .replace(/\s*[-–—(,]\s*(yearly|annual)(\s*(prepaid|paid up front|up front))?\s*\)?\s*$/i, '').trim();
const NAMED_3X = /(^|[^a-z0-9])3\s*x([^a-z0-9]|$)/i;
const NOT_STANDARD = /tiger[-\s]?leader|\blegacy\b|\badp\b|accelerated|athlete development|fit[-\s]?box|comp(etition)?[-\s]team|add[ _-]?on/i;

/**
 * Whether this plan is Standard with 3 classes a week. The class access plan list decides, by the
 * plan's own name or by its name without the prepaid ending. A plan the list does not know at all is
 * read by its name, so a 3x plan nobody added to the list yet is still caught.
 */
export async function isStandardThreeX(db: Reader, planId: string | null | undefined): Promise<boolean> {
  if (!planId || !isUuid(String(planId))) return false;
  const plan = (await db.query(`/* three-x-age */ select p.name from plans p where p.id = $1 ${FRESH}`, [String(planId)])).rows[0];
  if (!plan) return false;
  const name = String(plan.name || '');
  const names = [...new Set([name, withoutTerm(name)].filter(Boolean))];
  const rows = (await db.query(
    `/* three-x-age */ select n.ord, c.plan_group, c.per_week from unnest($1::text[]) with ordinality as n(name, ord)
       join class_access_plans c on c.name_key = public.class_name_key(n.name) where true ${FRESH} order by n.ord`,
    [names],
  )).rows;
  if (rows.length) return String(rows[0].plan_group) === 'standard' && Number(rows[0].per_week) === 3;
  return NAMED_3X.test(name) && !NOT_STANDARD.test(name);
}

export type AgeStudent = { name: string; birthDate: string | null | undefined; /** An age somebody typed, used only when there is no birth date. */ age?: string | number | null };

/**
 * The stop for a Standard 3x plan. `noBirth` says what an unknown age does: refuse, or go on (for a
 * request that staff finish later). Throws 409 three_x_age. Does nothing for any other plan.
 */
export async function assertThreeXAge(db: Reader, input: {
  planId: string | null | undefined; students: AgeStudent[]; audience: 'staff' | 'family'; noBirth: 'refuse' | 'allow'; today?: string;
}): Promise<void> {
  if (!input.students.length || !(await isStandardThreeX(db, input.planId))) return;
  const today = input.today || chicagoToday();
  for (const student of input.students) {
    const name = String(student.name || '').trim() || 'This student';
    let age = ageOn(student.birthDate ? String(student.birthDate).slice(0, 10) : null, today);
    if (age === null && student.age != null && /^\d{1,3}$/.test(String(student.age).trim())) age = Number(String(student.age).trim());
    if (age === null) {
      if (input.noBirth === 'allow') continue;
      throw new CrmError(409, 'three_x_age', input.audience === 'staff' ? THREE_X_AGE_WORDS.staffNoBirth(name) : THREE_X_AGE_WORDS.familyNoBirth);
    }
    if (age < THREE_X_MIN_AGE) throw new CrmError(409, 'three_x_age', input.audience === 'staff' ? THREE_X_AGE_WORDS.staff(name) : THREE_X_AGE_WORDS.family);
  }
}
