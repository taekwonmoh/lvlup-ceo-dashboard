/**
 * A lead's date of birth. The age box (`leads.child_age`) stays, and follows the date, so every
 * page that reads an age is right for a lead with a date and for an older lead with only an age.
 */
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { leadColumns, leadSwitch } from './lead-switch.ts';
import type { Sql } from './query.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Whole years on a day. Null for a date that is not real, in the future, or over 120 years back. */
export function ageOn(birthDate: string | null | undefined, today = chicagoToday()): number | null {
  if (!birthDate || !DAY.test(birthDate)) return null;
  const [y, m, d] = birthDate.split('-').map(Number);
  const real = new Date(Date.UTC(y, m - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) return null;
  if (birthDate > today) return null;
  const [ty, tm, td] = today.split('-').map(Number);
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
  return age >= 0 && age <= 120 ? age : null;
}

/** A birth date typed by staff, or '' when the box was left empty. */
export function readBirthDate(value: unknown, today = chicagoToday()): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (ageOn(text, today) === null) throw new CrmError(400, 'bad_birth_date', 'Enter a real date of birth, in the past.');
  return text;
}

/**
 * Keeps a date of birth on a lead, when the switch lead_birth_date is on. A date already there
 * stays: only the lead's own page changes it. Safe inside a transaction.
 */
export async function keepBirthDate(db: Pick<Sql, 'query'>, leadId: string, birthDate: string | null | undefined): Promise<boolean> {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return false;
  if (!await leadColumns(db) || !await leadSwitch(db, 'lead_birth_date')) return false;
  await db.query(`update leads set birth_date = $2::date where id = $1 and birth_date is null`, [leadId, birthDate]);
  return true;
}

