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
  if (event.capacity == null) return Infinity;
  // The GymDesk refresh can write its own count over events.registered, so the people on the
  // roster and the seats held for a payment are counted too. Read after the lock, so it is current.
  const here = (await client.query(
    `select (select count(*) from event_registrations where event_id = $1 and status = 'registered')
          + (select coalesce(sum(seats), 0) from event_orders where event_id = $1 and status = 'checking') as taken`,
    [eventId],
  )).rows[0];
  return Math.max(0, Number(event.capacity) - Math.max(Number(event.registered), Number(here?.taken) || 0));
}
