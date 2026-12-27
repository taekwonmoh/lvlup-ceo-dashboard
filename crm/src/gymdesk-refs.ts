/** The names GymDesk rows are known by here. The importer and the paste step must agree on them. */
import { createHash } from 'node:crypto';

export function normName(value: string): string {
  return String(value || '')
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function sha(parts: string[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

export function registrationRef(locationId: string, personId: string, session: string, date: string, time: string): string {
  return sha(['reg', locationId, personId, normName(session), date, time]);
}

/** The external id of a lead that came from a GymDesk booking. */
export function leadRef(locationId: string, personId: string): string {
  return `reglead:${locationId}:${personId}`;
}

export function parseClock(raw: string): string | null {
  const v = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  const match = v.match(/^(\d{1,2}):(\d{2})(?::\d{2})?([ap]m)?$/);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const ap = match[3] || '';
  if (!Number.isInteger(hour) || minute > 59) return null;
  if (ap === 'pm' && hour < 12) hour += 12;
  if (ap === 'am' && hour === 12) hour = 0;
  if (hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
