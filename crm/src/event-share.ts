/** Which link staff hand out for an event, so no screen has to make one up. */
import { normalizeEventType } from './cross-brand-events.ts';
import { publicEventUrl } from './event-links.ts';
import { isPrivateLessonRow } from './private-lessons.ts';
import type { Sql } from './query.ts';

/** A private lesson or a birthday party carries a family's name. Migration 251 leaves out the same ones. */
export const isPrivateBooking = (row: { instructor_id?: unknown; name?: unknown }): boolean =>
  isPrivateLessonRow(row) || /private\s*lesson|birthday/i.test(String(row.name || ''));

export type CampRow = { location_id?: unknown; event_type?: unknown; name?: unknown };

/** The kinds of Go Ninja event that goninja.net can sell: camps, no-school days, and Parent Night Out. Migration 251 leaves out the same ones. */
export function bookedOnGoNinja(row: CampRow): boolean {
  if (!String(row.location_id || '').startsWith('goninja')) return false;
  return ['summer_camp', 'pno'].includes(normalizeEventType(String(row.event_type || '')))
    || /\bcamps?\b|no[\s-]*school|parents?['’]?s?['’]?\s*night|night\s*out|\bpno\b/i.test(String(row.name || ''));
}

const sellKey = (locationId: unknown, kind: 'weeks' | 'days' | 'nights') => `${String(locationId)}:${kind}`;
function campKind(row: CampRow): 'weeks' | 'days' | 'nights' {
  const name = String(row.name || '');
  if (/no[\s-]*school/i.test(name)) return 'days';
  return normalizeEventType(String(row.event_type || '')) === 'pno' || /night|\bpno\b/i.test(name) ? 'nights' : 'weeks';
}

/** Which programs goninja.net sells now, at which location. The switches are only read when one of these events could be sold there. */
export async function goNinjaSelling(db: Sql, events: CampRow[]): Promise<Set<string>> {
  if (!events.some(bookedOnGoNinja)) return new Set();
  const rows = (await db.query(`select location_id, book_weeks_on, book_days_on, book_nights_on from gn_settings`)).rows;
  return new Set(rows.flatMap(row => (['weeks', 'days', 'nights'] as const).filter(kind => row[`book_${kind}_on`] === true).map(kind => sellKey(row.location_id, kind))));
}

/**
 * goninja.net sells this one now and counts its spots, so the event link and the member app must not
 * sell them a second time. While that booking is off at the location, the event works like any other.
 */
export const soldOnGoNinja = (selling: Set<string>, row: CampRow): boolean =>
  bookedOnGoNinja(row) && selling.has(sellKey(row.location_id, campKind(row)));

/** An event nobody can open or book on the event page, so it is not given a link. */
export const hasNoEventPage = (selling: Set<string>, row: CampRow & { instructor_id?: unknown }): boolean =>
  soldOnGoNinja(selling, row) || isPrivateBooking(row);

/** What the schools call a belt test. The GymDesk import reads "testing" and "midterm" the same way. Migration 251 has the same words. */
const BELT_TEST_NAME = /\b(?:belts?|ranks?)[\s-]*test|\btesting\b|\bmid[\s-]*terms?\b|\btest\s*#?\d/i;

/** Only a family signed in to the member app can sign up: staff marked it members only, or it is a belt test, however it was entered. */
export function membersOnlyRow(row: { audience?: unknown; event_type?: unknown; rank_advancement?: unknown; name?: unknown }): boolean {
  return row.audience === 'members' || row.event_type === 'belt_test' || row.rank_advancement === true || BELT_TEST_NAME.test(String(row.name || ''));
}

/** The real link, or an empty one: a draft and an event with no saved link have none to give out. */
export function staffLink(selling: Set<string>, row: Record<string, unknown>): { publicUrl: string; bookOnGoNinja: boolean; membersOnly: boolean } {
  const bookOnGoNinja = soldOnGoNinja(selling, row);
  const open = row.published === true && row.cancelled_at == null && !!row.slug && !hasNoEventPage(selling, row);
  return { publicUrl: open ? publicEventUrl(String(row.brand || 'lvlup'), String(row.slug)) : '', bookOnGoNinja, membersOnly: membersOnlyRow(row) };
}
