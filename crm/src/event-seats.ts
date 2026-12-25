/** One rule for the last spot: lock the event, check it is still open, then count. */
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';

/** Spots left, or Infinity when the event has no limit. Private-lesson slots are booked while unpublished. */
export async function lockEventForSignup(client: Sql, eventId: string, draftOk = false): Promise<number> {
  const event = (await client.query(
    `select capacity, coalesce(registered, 0) as registered, published, cancelled_at, coalesce(ends_on, starts_on)::text as last_day
       from events where id = $1 for update`,
    [eventId],
  )).rows[0];
  if (!event || (!draftOk && event.published !== true)) throw new CrmError(404, 'not_found', 'Event not found.');
  if (event.cancelled_at) throw new CrmError(409, 'cancelled', 'This event was canceled.');
  if (event.last_day && String(event.last_day) < chicagoToday()) throw new CrmError(409, 'event_over', 'This event is over.');
  return event.capacity == null ? Infinity : Math.max(0, Number(event.capacity) - Number(event.registered));
}
