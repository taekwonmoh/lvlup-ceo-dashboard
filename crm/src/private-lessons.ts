/**
 * Shared private-lesson helpers. Slots stay on the events table. Instructors
 * live in private_lesson_instructors. Nothing here charges or sends.
 */
import { asDay } from './dates.ts';

export const PRIVATE_LESSON_NAME_RE = /private\s+lesson/i;
export const PRIVATE_LESSON_RESERVED_RE = /reserved for/i;
export const PRIVATE_LESSON_WAUNAKEE_HOST_RE = /\(at waunakee\)/i;

export function isPrivateLessonName(name: unknown): boolean {
  return PRIVATE_LESSON_NAME_RE.test(String(name || ''));
}

export function isReservedPrivateLesson(name: unknown): boolean {
  return PRIVATE_LESSON_RESERVED_RE.test(String(name || ''));
}

export function isPrivateLessonRow(row: { instructor_id?: unknown; instructorId?: unknown; name?: unknown; title?: unknown }): boolean {
  const instructor = row.instructor_id ?? row.instructorId;
  if (instructor != null && String(instructor) !== '') return true;
  return isPrivateLessonName(row.name ?? row.title);
}

export function hostLocationIdForSlot(name: unknown, locationId: unknown): string | null {
  if (PRIVATE_LESSON_WAUNAKEE_HOST_RE.test(String(name || ''))) return 'waunakee';
  if (locationId == null || locationId === '') return null;
  return String(locationId);
}

export function minutesBetween(start: unknown, end: unknown): number | null {
  const parse = (value: unknown): number | null => {
    const text = String(value || '').trim();
    const match = /^(\d{1,2}):(\d{2})/.exec(text);
    if (!match) return null;
    const hours = Number(match[1]);
    const mins = Number(match[2]);
    if (!Number.isFinite(hours) || !Number.isFinite(mins)) return null;
    return hours * 60 + mins;
  };
  const from = parse(start);
  const to = parse(end);
  if (from == null || to == null || to <= from) return null;
  return to - from;
}

export function dayOf(value: unknown): string | null {
  return asDay(value);
}

export function timeOf(value: unknown): string | null {
  if (value == null || value === '') return null;
  const text = String(value);
  return text.length >= 5 ? text.slice(0, 5) : text;
}

export function intOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

export function slugifyInstructor(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'instructor';
}
