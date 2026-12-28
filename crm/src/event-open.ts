/**
 * May families sign up for this event yet?
 *
 * One answer for the public page, the member app, paying online, and the lists, so none of them
 * can turn a blank price into a free event. Staff at the desk can always add somebody by hand.
 */
import { normalizeEventType } from './cross-brand-events.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { bookedOnGoNinja } from './event-share.ts';
import type { Sql } from './query.ts';

export const OPENS_SOON = 'Sign-up opens soon';

/** What one group pays for one person. Null when nobody set a price. 0 is free, because somebody entered it. */
export type EventPrices = { member: number | null; guest: number | null };

/** The highest price on an offer that has not ended. The GymDesk load writes 0 there for "no price", so only a price above 0 counts. */
export const OFFER_CENTS_SQL =
  `(select max(o.price_cents) from event_offers o where o.event_id = events.id and (o.ends_at is null or o.ends_at > now())) as offer_cents`;

function cents(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

/**
 * The price a group was given counts, also when it is 0. A group with no price of its own pays the
 * most that is set for the event or for the other group, so it never pays less than they do. A 0 for
 * the other group alone does not make it free.
 */
export function eventPrices(row: Record<string, unknown>): EventPrices {
  const general = cents(row.price_cents);
  const offer = cents(row.offer_cents);
  const own = { member: cents(row.member_price_cents), guest: cents(row.non_member_price_cents) };
  const price = (mine: number | null, other: number | null): number | null => {
    if (mine != null) return mine;
    const most = Math.max(general ?? 0, other ?? 0);
    if (most > 0) return most;
    if (general === 0) return 0;
    return offer ? offer : null;
  };
  return { member: price(own.member, own.guest), guest: price(own.guest, own.member) };
}

export function priceNotSet(nothing = 'Nothing was booked.'): CrmError {
  return new CrmError(409, 'price_not_set', `Sign-up is not open yet. The price is not set. ${nothing}`);
}

export type SignupWindow = { opensOn?: string | null; closesOn?: string | null };

/** The first and last day to sign up, in Wisconsin. A blank day is no limit. Both days count. */
export function windowClosed(window: SignupWindow, today = chicagoToday()): CrmError | null {
  if (window.opensOn && today < window.opensOn) return new CrmError(409, 'registration_not_open', 'Registration is not open yet. Nothing was booked.');
  if (window.closesOn && today > window.closesOn) return new CrmError(409, 'registration_closed', 'Registration is closed. Nothing was booked.');
  return null;
}

type CampRow = { location_id?: unknown; event_type?: unknown; name?: unknown };

const sellKey = (locationId: unknown, kind: 'weeks' | 'days' | 'nights') => `${String(locationId)}:${kind}`;
function campKind(row: CampRow): 'weeks' | 'days' | 'nights' {
  const name = String(row.name || '');
  if (/no[\s-]*school/i.test(name)) return 'days';
  return normalizeEventType(String(row.event_type || '')) === 'pno' || /night|\bpno\b/i.test(name) ? 'nights' : 'weeks';
}

/** Which programs goninja.net sells now, at which location. */
export async function goNinjaSelling(db: Sql): Promise<Set<string>> {
  const rows = (await db.query(`select location_id, book_weeks_on, book_days_on, book_nights_on from gn_settings`)).rows;
  return new Set(rows.flatMap(row => (['weeks', 'days', 'nights'] as const).filter(kind => row[`book_${kind}_on`] === true).map(kind => sellKey(row.location_id, kind))));
}

/**
 * A Go Ninja camp, no-school day, or Parent Night Out that goninja.net sells has its spots counted
 * there. The member app must not sell the same spots a second time. While that booking is off at the
 * location, the event works as it did before.
 */
export const soldOnGoNinja = (selling: Set<string>, row: CampRow): boolean =>
  bookedOnGoNinja(row) && selling.has(sellKey(row.location_id, campKind(row)));

export const bookOnGoNinja = () => new CrmError(409, 'book_on_goninja', 'This one is booked on goninja.net. Nothing was booked here.');

/** The same, looked up for one event. Nothing is read for any other kind of event. */
export async function refuseSoldOnGoNinja(db: Sql, row: CampRow): Promise<void> {
  if (bookedOnGoNinja(row) && soldOnGoNinja(await goNinjaSelling(db), row)) throw bookOnGoNinja();
}
