/**
 * May families sign up for this event yet?
 *
 * One answer for the public page, the member app, paying online, and the lists, so none of them
 * can turn a blank price into a free event. Staff at the desk can always add somebody by hand.
 */
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { goNinjaSelling, soldOnGoNinja, type CampRow } from './event-share.ts';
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

export const bookOnGoNinja = () => new CrmError(409, 'book_on_goninja', 'This one is booked on goninja.net. Nothing was booked here.');

/** Refuse an event that goninja.net sells now. Nothing is read for any other kind of event. */
export async function refuseSoldOnGoNinja(db: Sql, row: CampRow): Promise<void> {
  if (soldOnGoNinja(await goNinjaSelling(db, [row]), row)) throw bookOnGoNinja();
}
