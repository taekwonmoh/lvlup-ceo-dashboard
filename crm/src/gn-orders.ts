/**
 * Paying for Go Ninja camp weeks, no-school days, and nights by card: several children and dates
 * at one location in one payment, on the website or for a caller.
 *
 * One press of Pay is one row in gn_orders, with the same key as its gateway claim:
 *
 *   quoteCamp         today's prices, read here and never taken from the page
 *   chargeCamp        keeps every place and saves the claim in one transaction, then charges once
 *   settleCampOrder   after a clear answer. Paid puts the children on the lists. Declined frees
 *                     the places. An answer nobody knows keeps them.
 *   readCampOrder     what happened to a payment. Finishes it when its answer was saved.
 *   finishCampOrders  the daily job, for an answer that was saved while the order was not
 *
 * It follows party-orders.ts. A place that is kept counts in the same number as a child on the
 * list (see SESSION in gn-sessions.ts). When money arrives and the place is gone, the item says
 * needs_place and staff find another date or give the money back.
 * Locks: the order, the dates in id order, the child, the place. Nothing here turns on or off
 * with the website's switch once somebody paid.
 */
import { randomUUID } from 'node:crypto';
import { afterSchoolStudents } from './after-school.ts';
import { merchantAccountFor } from './billing.ts';
import { chargeStoredProfile, type CollectResult } from './billing-collect.ts';
import { priceCharge } from './billing-rules.ts';
import { assertSchoolNotPaused } from './charge-ledger.ts';
import { sqlClaimStore, type ClaimStore } from './gateway-claim.ts';
import { audit, type Answer, type Db } from './gn-access.ts';
import { careOf, signaturesOf, type Care, type Signed } from './gn-answers.ts';
import { emailCampBooked } from './gn-book-email.ts';
import { KID, kidOfStudent, lockLiveKid, type KidRow } from './gn-kids.ts';
import { familyLink } from './gn-places.ts';
import { CAMP_PAY, ITEM_WENT_BACK } from './gn-paid.ts';
import { bookSettings, CampRefusal, goodToKnow, loadPrices, priceOf, refundRules, refundText, type Price, type PriceBook, type Special } from './gn-prices.ts';
import { BEING_CHECKED, findSessions, lockSessions, type Session } from './gn-sessions.ts';
import { keepOrHold, whoCounts } from './gn-told.ts';
import { isWeekly, placeWords, sameName, whenWords, type GnLocation, type Kind } from './gn-words.ts';
import { CLAIM_ANSWER, whyDeclined, type CardAnswer, type PartyDeps } from './party-orders.ts';
import { NOTHING, type PartyEnv } from './party-times.ts';
import { dollars, PARTY_EMAIL, PARTY_PHONE, PARTY_TEXT, partyPlace } from './party-words.ts';
import { receiptEmailsSending, type FollowUpDeps } from './payment-followup.ts';
import { addPaymentTask, closePaymentTask } from './payment-tasks.ts';
import { recordGatewayPayment, splitCents, type GatewayPayment } from './payments-ledger.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { emailSaleReceipt } from './sale-receipt.ts';
import { LATE_MS } from './tuition-notices.ts';

export type Buyer = { name: string; email: string; phone: string };
/** What somebody typed about one child, already checked. `kidId` and `memberId` are only from the desk. */
export type OrderChild = {
  ref: string; first: string; last: string; birthDate: string | null; age: number | null; sessionIds: string[]; afterSchool: boolean; care: Care | null;
  kidId: string | null; memberId: string | null; special: Special | null;
};

export type QuoteLine = {
  ref: string; sessionId: string; kind: Kind; name: string; when: string; child: string; listCents: number; offCents: number; offWords: string | null; cents: number; feeCents: number;
};
export type CampQuote = {
  locationId: string; today: string; lines: QuoteLine[]; subtotalCents: number; cardFeeCents: number; taxCents: number; totalCents: number; afterSchoolNotFound: string[];
};

export type CampOrder = {
  id: string; claimKey: string; locationId: GnLocation; merchantLocationId: string; channel: 'online' | 'desk'; buyer: Buyer; quote: CampQuote; totalCents: number; invoiceNumber: string;
  methodLabel: string | null; last4: string | null; transactionId: string | null; status: 'checking' | 'paid' | 'declined';
  /** Declined on the website a moment ago. Until this is over the website still says that it is being checked. */
  held: boolean; familyCode: string; recordedBy: string; createdOn: string; createdAt: string;
};

const maybe = (value: unknown) => (value == null ? null : String(value));
const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);
const ORDER = `select o.*, (o.status = 'declined' and o.held_until > clock_timestamp()) as held, to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as created_on from gn_orders o`;

const orderOf = (row: Record<string, any>): CampOrder => ({
  id: String(row.id), claimKey: String(row.claim_key), locationId: row.location_id, merchantLocationId: String(row.merchant_location_id), channel: row.channel,
  buyer: { name: String(row.buyer_name), email: String(row.buyer_email), phone: String(row.buyer_phone) }, quote: row.quote, totalCents: Number(row.total_cents), invoiceNumber: String(row.invoice_number),
  methodLabel: maybe(row.method_label), last4: maybe(row.last4), transactionId: maybe(row.transaction_id), status: row.status, held: row.held === true, familyCode: String(row.family_code), recordedBy: String(row.recorded_by),
  createdOn: String(row.created_on), createdAt: new Date(row.created_at).toISOString(),
});

/** `by` is a column this file names, never something typed. */
export async function loadCampOrder(db: Db, by: 'claim_key' | 'id' | 'family_code', value: string, lock = false): Promise<CampOrder | null> {
  const row = (await db.query(`${ORDER} where o.${by} = $1${lock ? ' for update of o' : ''}`, [value])).rows[0];
  return row ? orderOf(row) : null;
}

export function campClaimKey(value: unknown): string {
  const key = String(value ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw new CampRefusal(400, 'bad_key', `Refresh the page and try again. ${NOTHING}`);
  return `camp:${key}`;
}

/** The income group of each program. */
const CATEGORY: Record<Kind, string> = { summer_week: 'gn_summer_camp', no_school_day: 'gn_events', parent_night_out: 'gn_events', movement_academy: 'gn_classes' };
/** The desk types the school's own address for a caller who has none, so that one is not a person. */
const isPerson = (email: string) => email.toLowerCase() !== PARTY_EMAIL;

// ---------------------------------------------------------------------------
// Who is on file. Only a name together with a parent's own email or phone counts, and the birth
// date when both have one. Anybody can type these, so no answer to the website says what was found.
// ---------------------------------------------------------------------------

type Contact = { email: string; phone: string };
type OnFile = { first: string; last: string; birth_date: string | null; contacts: Array<{ email: string | null; phone: string | null }> };
function isThisChild(row: OnFile, child: Pick<OrderChild, 'first' | 'last' | 'birthDate'>, buyer: Contact): boolean {
  if (!sameName(`${row.first} ${row.last}`, `${child.first} ${child.last}`)) return false;
  if (row.birth_date && child.birthDate && row.birth_date !== child.birthDate) return false;
  const phone = digits(buyer.phone), email = buyer.email.trim().toLowerCase();
  return row.contacts.some(one => (phone.length === 10 && digits(one.phone) === phone) || (email !== '' && isPerson(email) && String(one.email ?? '').trim().toLowerCase() === email));
}

/** SQL: the parents of student `m`, as [{email, phone}]. */
const PARENTS = `coalesce((select jsonb_agg(jsonb_build_object('email', g.email, 'phone', g.phone)) from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id), '[]')`;

/**
 * Which of these children are in After School now. One read for all, so an answer takes as long for
 * a stranger as for a member. On the website the birth date has to be on file and the same.
 */
async function inAfterSchool(db: Db, children: OrderChild[], buyer: Contact | null, today: string, website: boolean): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const ids = (await afterSchoolStudents(db, today)).map(student => student.memberId);
  if (!ids.length) return found;
  const rows = (await db.query(`select m.id::text as id, k.id::text as kid_id, m.first_name as first, m.last_name as last, m.birth_date::text as birth_date, ${PARENTS} as contacts from members m left join gn_kids k on k.member_id = m.id where m.id = any($1::uuid[])`, [ids])).rows;
  for (const child of children) {
    const hit = rows.find(row => (child.memberId ? row.id === child.memberId : child.kidId ? row.kid_id === child.kidId : buyer && isThisChild(row as OnFile, child, buyer) && (!website || (row.birth_date && row.birth_date === child.birthDate))));
    if (hit) found.set(child.ref, String(hit.id));
  }
  return found;
}

/** A date a child has already. `checking`: only in a payment that nobody knows the end of, so the child is on no list. */
export type There = { ref: string; sessionId: string; checking: boolean };
/** Children in this payment who have a place on a date already, or one that is being checked. */
export async function alreadyThere(db: Db, sessionIds: string[], children: Array<Pick<OrderChild, 'ref' | 'first' | 'last' | 'birthDate' | 'sessionIds' | 'kidId' | 'memberId'>>, buyer: Contact | null): Promise<There[]> {
  const rows = (await db.query(
    `select false as checking, p.session_id::text as session_id, k.id::text as kid_id, k.member_id::text as member_id, coalesce(m.first_name, k.first_name) as first, coalesce(m.last_name, k.last_name) as last, coalesce(m.birth_date, k.birth_date)::text as birth_date,
            jsonb_build_array(jsonb_build_object('email', k.parent_email, 'phone', k.parent_phone)) || case when m.id is null then '[]' else ${PARENTS} end as contacts
       from gn_spots p join gn_kids k on k.id = p.kid_id left join members m on m.id = k.member_id where p.status = 'on' and p.session_id = any($1::uuid[])
     union all
     select true, i.session_id::text, c.asked_kid_id::text, coalesce(c.asked_member_id, c.after_school_member_id)::text, c.first_name, c.last_name, c.birth_date::text, jsonb_build_array(jsonb_build_object('email', o.buyer_email, 'phone', o.buyer_phone))
       from gn_order_items i join gn_orders o on o.id = i.order_id join gn_order_kids c on c.id = i.order_kid_id where o.status = 'checking' and i.session_id = any($1::uuid[])`, [sessionIds])).rows;
  return children.flatMap(child => child.sessionIds.flatMap(sessionId => {
    const hits = rows.filter(row => row.session_id === sessionId && (
      (child.kidId && row.kid_id === child.kidId) || (child.memberId && row.member_id === child.memberId) || (buyer && isThisChild(row as OnFile, child, buyer))));
    return hits.length ? [{ ref: child.ref, sessionId, checking: hits.every(row => row.checking) }] : [];
  }));
}

// ---------------------------------------------------------------------------
// The price.
// ---------------------------------------------------------------------------

export type Plan = { quote: CampQuote; items: Array<{ child: OrderChild; session: Session; price: Price }>; afterSchool: Map<string, string> };
type Ask = { locationId: string; children: OrderChild[]; buyer: Contact | null; today: string; sessions: Map<string, Session>; channel: 'online' | 'desk'; book?: PriceBook };

/** Today's price of every child on every date, and the card fee this location passes on, split over them to the cent. */
export async function planCamp(db: Db, ask: Ask): Promise<Plan> {
  const book = ask.book ?? await loadPrices(db);
  const afterSchool = await inAfterSchool(db, ask.children, ask.buyer, ask.today, ask.channel === 'online');
  const items = ask.children.flatMap(child => child.sessionIds.map(id => {
    const session = ask.sessions.get(id)!;
    const price = priceOf(book, session, ask.today, { inAfterSchool: afterSchool.has(child.ref), special: child.special });
    if (!price) throw new CampRefusal(409, 'no_price', `${placeWords(session)} has no price yet. ${NOTHING} Text us at ${PARTY_TEXT}.`, { sessionIds: [id] });
    return { child, session, price };
  }));
  const subtotalCents = items.reduce((sum, item) => sum + item.price.cents, 0);
  const fee = await loadMerchantFee(db as Sql, merchantAccountFor(ask.locationId).merchantLocationId);
  const { feeCents } = await priceCharge({ listCents: subtotalCents, method: 'card', locationId: ask.locationId, fee });
  const fees = splitCents(feeCents, items.map(item => item.price.cents));
  return {
    items, afterSchool,
    quote: {
      locationId: ask.locationId, today: ask.today,
      lines: items.map(({ child, session, price }, i) => ({
        ref: child.ref, sessionId: session.id, kind: session.kind, name: session.name, when: whenWords(session), child: child.first,
        listCents: price.listCents, offCents: Math.max(0, price.listCents - price.cents), offWords: price.words, cents: price.cents, feeCents: fees[i],
      })),
      subtotalCents, cardFeeCents: feeCents, taxCents: 0, totalCents: subtotalCents + feeCents,
      afterSchoolNotFound: ask.children.filter(child => child.afterSchool && !afterSchool.has(child.ref)).map(child => child.ref),
    },
  };
}

const named = (sessions: Session[]) => sessions.map(placeWords).join('. ');
const idsOf = (children: OrderChild[]) => [...new Set(children.flatMap(child => child.sessionIds))];

/** The dates, all at this location, and each one can be booked. `may` is the rule of the website or of the desk. */
export async function readDates(db: Db, locationId: string, children: OrderChild[], may: (session: Session) => boolean): Promise<Map<string, Session>> {
  const ids = idsOf(children);
  const sessions = new Map((await findSessions(db, 's.id = any($1::uuid[])', [ids])).map(session => [session.id, session]));
  checkDates(sessions, ids, locationId, may);
  return sessions;
}
function checkDates(sessions: Map<string, Session>, ids: string[], locationId: string, may: (session: Session) => boolean): void {
  if ([...sessions.values()].some(session => session.locationId !== locationId)) {
    throw new CampRefusal(409, 'other_location', `One payment is for one location. Book Waunakee and Verona one after the other. ${NOTHING}`);
  }
  const closed = ids.filter(id => !sessions.has(id) || !may(sessions.get(id)!));
  if (closed.length) {
    const words = named(closed.map(id => sessions.get(id)).filter(Boolean) as Session[]);
    throw new CampRefusal(409, 'not_open', `${words ? `${words} cannot be booked any more.` : 'One of these dates cannot be booked any more.'} ${NOTHING}`, { sessionIds: closed });
  }
}

/** Refused when even one child would not fit, so nobody pays for half of what they asked for. */
function assertPlaces(sessions: Map<string, Session>, children: OrderChild[]): void {
  const short = [...sessions.values()].filter(session => session.taken + children.filter(child => child.sessionIds.includes(session.id)).length > session.spots);
  if (!short.length) return;
  const words = short.map(session => {
    const left = Math.max(0, session.spots - session.taken);
    return `${placeWords(session)} ${left ? `has only ${left === 1 ? '1 spot' : `${left} spots`} left.` : 'is full.'}`;
  }).join(' ');
  throw new CampRefusal(409, 'full', `${words} Nothing was booked and nothing was charged.`, { sessionIds: short.map(session => session.id) });
}

/** The desk hears which child is on which date already. */
async function assertNotThere(db: Db, sessions: Map<string, Session>, children: OrderChild[], buyer: Contact | null): Promise<void> {
  const places = await alreadyThere(db, [...sessions.keys()], children, buyer);
  if (!places.length) return;
  const words = places.map(place => {
    const first = children.find(child => child.ref === place.ref)!.first, date = placeWords(sessions.get(place.sessionId)!);
    return place.checking ? `A payment for ${first} on ${date} is still being checked. Look at it under Needs a look first.` : `${first} is already on ${date}.`;
  }).join(' ');
  throw new CampRefusal(409, 'already_on', `${words} ${NOTHING}`, { places });
}

/**
 * The price of a set of dates. Spots are looked at too, so a family hears about a full week before
 * typing a card. Whether a child is on a date already is only said to the desk. The website looks
 * at that when somebody pays, before the card is charged, and then answers as if the bank said no.
 */
export async function quoteCamp(db: Db, input: { locationId: string; children: OrderChild[]; buyer: Contact | null; today: string; channel: 'online' | 'desk'; may: (session: Session) => boolean }): Promise<CampQuote> {
  const sessions = await readDates(db, input.locationId, input.children, input.may);
  assertPlaces(sessions, input.children);
  if (input.channel === 'desk') await assertNotThere(db, sessions, input.children, input.buyer);
  return (await planCamp(db, { ...input, sessions })).quote;
}

// ---------------------------------------------------------------------------
// Charging.
// ---------------------------------------------------------------------------

export type ChargeCamp = {
  claimKey: string; locationId: GnLocation; channel: 'online' | 'desk'; buyer: Buyer; children: OrderChild[]; waiver: Signed | null; today: string;
  expectedTotalCents: unknown; opaqueData: { dataDescriptor: string; dataValue: string }; recordedBy: string; may: (session: Session) => boolean;
};
const totalChanged = (quote: CampQuote) => new CampRefusal(409, 'total_changed', `The total is $${(quote.totalCents / 100).toFixed(2)} now. ${NOTHING} Look it over and press Pay again.`, { quote });

type Draft = ChargeCamp & { quote: CampQuote; itemIds: string[]; invoiceNumber: string; merchant: string };

// ---------------------------------------------------------------------------
// What Pay says to a stranger. Whoever knows a child's name, birth date, and a parent's phone number
// could press Pay with a card that is refused, week by week, and hear from a different answer which
// week the child is on. So the website has one answer for "this child is on that date" and for "the
// bank said no": the same words, the same status, the same saved order, and it takes as long. A real
// try keeps its spots while the bank thinks, and anybody can read how many are left. So a no keeps
// them just as long, whether a card was sent or not (held_until), and until then everything on the
// website says that the payment is being checked. No job looks at it, because nothing was sent.
//
// This is not perfect. The bank never sees a try that was answered here, so somebody who reads the
// list of tries of the card can tell. The first such try closes the child on the website for 24
// hours and staff see who typed it, so nobody can go on week by week.
// ---------------------------------------------------------------------------

const DECLINED_ONLINE = `We could not book this online. ${NOTHING} Check the card number, the date, the code, and the ZIP code, or use another card. If it does not work, text us at ${PARTY_TEXT}.`;
/** A no on the website never comes faster than this after the order was saved, and never frees its spots earlier. Only tests change it. */
export const declineFloor = { ms: 3000 };
/** SQL: how long a try without a card keeps its spots. A slow bank is copied from one of its own last answers, never longer than 20 seconds. */
const HOLD = `greatest($2::numeric, coalesce((select x.ms from (select extract(epoch from (o.updated_at - o.created_at)) * 1000 as ms from gn_orders o
    where o.channel = 'online' and o.status = 'declined' and o.updated_at < o.created_at + interval '20 seconds' and exists (select 1 from billing_gateway_claims c where c.idempotency_key = o.claim_key)
    order by o.created_at desc limit 20) x order by random() limit 1), 0)) * interval '1 millisecond'`;
/** Waits until the spots of a declined payment are free, so the answer and the number of spots change together. */
async function whenFree(db: Db, claimKey: string): Promise<void> {
  const row = (await db.query(`select extract(epoch from (held_until - clock_timestamp())) * 1000 as ms from gn_orders where claim_key = $1`, [claimKey])).rows[0], ms = Number(row?.ms ?? 0);
  if (ms > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(ms) + 1));
}
/** The order is saved as declined, and no card is asked for anything. */
class NotOnline extends Error {}

export type Stop = { id: string; first_name: string; last_name: string; birth_date: string | null; session_ids: string[]; buyer_email: string; buyer_phone: string };
const STOP = `select b.*, b.id::text as id, b.birth_date::text as birth_date, b.session_ids::text[] as session_ids, b.until > now() as closed, o.buyer_name, o.buyer_phone, o.buyer_email from gn_book_stops b join gn_orders o on o.id = b.order_id`;
/** `where` is SQL from this folder about `b` and `o`, never something typed. */
export const findStops = async (db: Db, where: string, values: unknown[]) => (await db.query(`${STOP} where ${where}`, values)).rows as Array<Stop & Record<string, any>>;
/** Where the child of a stop is now, of the dates it is about. Nothing: the reason for it is gone. */
export const stillThere = (db: Db, stop: Stop): Promise<There[]> => alreadyThere(db, stop.session_ids,
  [{ ref: stop.id, first: stop.first_name, last: stop.last_name, birthDate: stop.birth_date, sessionIds: stop.session_ids, kidId: null, memberId: null }], { email: stop.buyer_email, phone: stop.buyer_phone });

/**
 * The open stops of these children. One whose child is on none of its dates any more ends here: the
 * payment it was about did not go through, or staff took the child off.
 */
async function openStops(client: Sql, children: Array<Pick<OrderChild, 'first' | 'last' | 'birthDate'>>): Promise<Stop[]> {
  const rows = (await findStops(client, 'b.until > now() order by b.created_at limit 5000', []))
    .filter(row => children.some(child => sameName(`${row.first_name} ${row.last_name}`, `${child.first} ${child.last}`) && (!row.birth_date || !child.birthDate || row.birth_date === child.birthDate)));
  const open: Stop[] = [];
  for (const row of rows) {
    if ((await stillThere(client, row)).length) open.push(row);
    else await client.query(`update gn_book_stops set until = least(until, now()) where id = $1`, [row.id]);
  }
  return open;
}

/** Whether this press has to be answered without a charge. The first one closes the child on the website for 24 hours, and the desk hears of it. */
async function answersNo(client: Sql, draft: Draft, sessions: Map<string, Session>, plan: Plan): Promise<boolean> {
  const [stop] = await openStops(client, draft.children), places = stop ? [] : await alreadyThere(client, [...sessions.keys()], draft.children, draft.buyer);
  if (!stop && !places.length) return false;
  const orderId = await saveOrder(client, draft, plan, 'declined');
  await client.query(`update gn_orders set held_until = created_at + ${HOLD} where id = $1`, [orderId, declineFloor.ms]);
  if (stop) await client.query(`update gn_book_stops set tries = tries + 1 where id = $1`, [stop.id]);
  for (const child of draft.children.filter(one => places.some(place => place.ref === one.ref))) {
    await client.query(
      `insert into gn_book_stops (location_id, order_id, first_name, last_name, birth_date, session_ids) values ($1, $2, $3, $4, $5, $6::uuid[])`,
      [draft.locationId, orderId, child.first, child.last, child.birthDate, places.filter(place => place.ref === child.ref).map(place => place.sessionId)]);
  }
  return true;
}

/** The claim is saved together with every place, so a card is only charged for places that are kept. */
function placeClaimStore(pool: SqlPool, draft: Draft): ClaimStore {
  return {
    ...sqlClaimStore(pool),
    insertPending: async row => {
      const saved = await withTx(pool, async client => {
        const ids = idsOf(draft.children);
        const sessions = await lockSessions(client, ids);
        if ((await client.query(`select 1 from gn_orders where claim_key = $1`, [draft.claimKey])).rowCount) return 'exists';
        checkDates(sessions, ids, draft.locationId, draft.may);
        if (isPerson(draft.buyer.email) && (await client.query(
          `select 1 from gn_orders o where location_id = $1 and lower(buyer_email) = lower($2) and ${BEING_CHECKED} limit 1`, [draft.locationId, draft.buyer.email])).rowCount) {
          throw new CampRefusal(409, 'payment_being_checked', `An earlier payment of yours is still being checked. Do not pay again. Text us at ${PARTY_TEXT} and we will tell you if it went through.`);
        }
        if (draft.channel === 'desk') await assertNotThere(client, sessions, draft.children, draft.buyer);
        assertPlaces(sessions, draft.children);
        // Somebody may have changed a price between the quote and now.
        const plan = await planCamp(client, { ...draft, sessions });
        if (plan.quote.totalCents !== draft.quote.totalCents) throw totalChanged(plan.quote);
        // Last of all, so every other answer is the same for a child who is on a date and one who is not.
        if (draft.channel === 'online' && await answersNo(client, draft, sessions, plan)) return null;
        await saveOrder(client, draft, plan, 'checking');
        return sqlClaimStore(client).insertPending(row);
      });
      if (saved === null) throw new NotOnline();
      return saved;
    },
  };
}

async function saveOrder(client: Sql, draft: Draft, plan: Plan, status: 'checking' | 'declined'): Promise<string> {
  const { buyer, waiver } = draft;
  const orderId = (await client.query(
    `insert into gn_orders (claim_key, location_id, merchant_location_id, channel, buyer_name, buyer_email, buyer_phone, quote, total_cents, invoice_number, recorded_by, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12) returning id`,
    [draft.claimKey, draft.locationId, draft.merchant, draft.channel, buyer.name, buyer.email, buyer.phone, JSON.stringify(plan.quote), plan.quote.totalCents, draft.invoiceNumber, draft.recordedBy, status])).rows[0].id;
  const kids = new Map<string, string>();
  for (const [n, child] of draft.children.entries()) {
    const care = child.care;
    kids.set(child.ref, String((await client.query(
      `insert into gn_order_kids (order_id, n, first_name, last_name, birth_date, age, after_school_member_id, asked_kid_id, asked_member_id, allergies, no_allergies_on, emergency_name, emergency_phone, pickup, may_not,
                                  waiver_signed_at, waiver_signer, waiver_version, waiver_text_hash, medical_notes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, case when $16::text is not null then now() end, $16, $17, $18, $19) returning id`,
      [orderId, n + 1, child.first, child.last, child.birthDate, child.age, plan.afterSchool.get(child.ref) ?? null, child.kidId, child.memberId, care?.allergies ?? null, care?.noAllergies ? draft.today : null,
        care?.emergencyName ?? null, care?.emergencyPhone ?? null, JSON.stringify(care?.pickup ?? []), JSON.stringify(care?.mayNot ?? []), waiver?.signer ?? null, waiver?.version ?? null, waiver?.hash ?? null, care?.medicalNotes ?? null])).rows[0].id));
  }
  for (const [n, { child, session, price }] of plan.items.entries()) {
    await client.query(
      `insert into gn_order_items (id, order_id, order_kid_id, n, session_id, list_cents, cents, fee_cents, price_kind, percent_off, price_reason) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [draft.itemIds[n], orderId, kids.get(child.ref), n + 1, session.id, price.listCents, price.cents, plan.quote.lines[n].feeCents, price.kind, price.percentOff, price.reason]);
  }
  return String(orderId);
}

/** The same press can arrive twice at once. The second one finds its own places taken, so any refusal is checked against the order first. */
export async function samePress(pool: SqlPool, claimKey: string, answer: (order: CampOrder) => Promise<Answer>, run: () => Promise<Answer>): Promise<Answer> {
  try {
    return await run();
  } catch (err) {
    const order = await readCampOrder(pool, claimKey).catch(() => null);
    if (order) return answer(order);
    throw err;
  }
}

export async function chargeCamp(pool: SqlPool, env: PartyEnv, deps: PartyDeps, input: ChargeCamp): Promise<Answer> {
  const { claimKey, locationId, buyer, today } = input;
  const declined = async (why?: string) => {
    if (input.channel === 'online') await whenFree(pool, claimKey);
    return campAnswer(pool, (await loadCampOrder(pool, 'claim_key', claimKey))!, deps, why);
  };
  const sessions = await readDates(pool, locationId, input.children, input.may);
  const plan = await planCamp(pool, { ...input, sessions });
  const { quote } = plan;
  if (typeof input.expectedTotalCents !== 'number' || input.expectedTotalCents !== quote.totalCents) throw totalChanged(quote);
  const merchant = merchantAccountFor(locationId).merchantLocationId;
  await assertSchoolNotPaused(pool, merchant);
  const invoiceNumber = `cmp${claimKey.slice(5).replace(/[^A-Za-z0-9]/g, '').slice(-17)}`;
  const itemIds = plan.items.map(() => randomUUID() as string);
  const payment: GatewayPayment = {
    claimKey, locationId, merchantLocationId: merchant, memberId: null, familyId: null, paidOn: today, method: 'card', invoiceNumber, source: 'camp',
    recordedBy: input.recordedBy, note: `Paid ${input.channel === 'online' ? 'online ' : ''}by ${buyer.name} (${buyer.email})`,
    lines: plan.items.map(({ child, session, price }, i) => ({
      category: CATEGORY[session.kind], description: `${placeWords(session)}, ${child.first} ${child.last}`, amountCents: price.cents, feeCents: quote.lines[i].feeCents, refId: itemIds[i],
    })),
  };
  const now = async () => campAnswer(pool, (await readCampOrder(pool, claimKey))!, deps);
  let result: CollectResult;
  try {
    // The buyer sees the answer, so a decline is final and is never retried later.
    result = await chargeStoredProfile({ ...env, PAYMENT_DUNNING_ENABLED: '0', BILLING_DECLINE_RETRY_DELAY: '' }, {
      idempotencyKey: claimKey, opaqueData: input.opaqueData, listCents: quote.subtotalCents, invoiceNumber, locationId, merchantLocationId: merchant, method: 'card',
      fee: await loadMerchantFee(pool, merchant), runOn: today, detail: payment,
    }, { store: placeClaimStore(pool, { ...input, quote, itemIds, invoiceNumber, merchant }), fetch: deps.fetch });
  } catch (err) {
    if (err instanceof NotOnline) return declined();
    // A database problem after the card was sent. The order says it is being checked.
    const saved = await loadCampOrder(pool, 'claim_key', claimKey).catch(() => null);
    if (saved) return campAnswer(pool, saved, deps);
    throw err;
  }
  // A second press that finds the first one approved writes nothing: the first one's lines are in the claim.
  if (result.charged && !result.duplicate) {
    const methodLabel = result.last4 ? savedMethodLabel(result.brand ?? null, result.last4, 'card') : null;
    try {
      const { paymentRef } = await recordGatewayPayment(pool, { ...payment, methodLabel, brand: result.brand, last4: result.last4, transactionId: result.transactionId });
      const saved = await withTx(pool, client => settleCampOrder(client, claimKey, { charged: true, transactionId: result.transactionId, methodLabel, last4: result.last4 }));
      // A caller without an email: it is written down as that, so the morning job does not try again.
      await emailSaleReceipt(pool, deps.followUp, paymentRef, undefined, isPerson(buyer.email));
      await emailCampBooked(pool, deps.followUp, saved!, await orderPlaces(pool, saved!.id));
      return await campAnswer(pool, saved!, deps);
    } catch (err) {
      // The claim is approved, so the next look at this order, or the daily jobs, finish it.
      console.error(JSON.stringify({ event: 'camp_order_settle_failed', claimKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  const unknown = result.charged || result.unconfirmed === true || result.inFlight || result.staffReason === 'unconfirmed';
  if (unknown) return now().catch(async () => campAnswer(pool, (await loadCampOrder(pool, 'claim_key', claimKey))!, deps));
  await withTx(pool, client => settleCampOrder(client, claimKey, { charged: false }));
  return declined(whyDeclined(result));
}

// ---------------------------------------------------------------------------
// A clear answer.
// ---------------------------------------------------------------------------

/** Save a clear answer, once, however many times it is reported. Runs in the caller's transaction. */
export async function settleCampOrder(client: Sql, claimKey: string, answer: CardAnswer): Promise<CampOrder | null> {
  if (!claimKey.startsWith('camp:')) return null;
  const order = await loadCampOrder(client, 'claim_key', claimKey, true);
  if (!order) return null;
  if (!answer.charged) {
    if (order.status !== 'checking') return order;
    // Its places are free again by this alone: only a payment that is being checked keeps them. On the
    // website that is not before a try without a card would free them.
    await client.query(`update gn_orders set status = 'declined', updated_at = clock_timestamp(), held_until = case when channel = 'online' then created_at + $2::numeric * interval '1 millisecond' end where id = $1`, [order.id, declineFloor.ms]);
    // Somebody else may have tried the same child and date meanwhile. That child is on no list, so the website books again.
    const kids = (await client.query(`select first_name, last_name, birth_date::text as birth_date from gn_order_kids where order_id = $1`, [order.id])).rows;
    await openStops(client, kids.map(kid => ({ first: String(kid.first_name), last: String(kid.last_name), birthDate: kid.birth_date ?? null })));
    return loadCampOrder(client, 'id', order.id);
  }
  const card = { methodLabel: answer.methodLabel || order.methodLabel, last4: answer.last4 || order.last4, transactionId: answer.transactionId || order.transactionId };
  if (order.status !== 'paid') await putOnLists(client, order);
  await client.query(`update gn_orders set status = 'paid', method_label = $2, last4 = $3, transaction_id = $4, updated_at = now() where id = $1`, [order.id, card.methodLabel, card.last4, card.transactionId]);
  return { ...order, ...card, status: 'paid' };
}

const NO_PLACE = 'A camp payment went through and a child has no spot';

async function putOnLists(client: Sql, order: CampOrder): Promise<void> {
  const items = (await client.query(`select i.*, i.session_id::text as session_id from gn_order_items i where i.order_id = $1 order by i.n`, [order.id])).rows;
  const kids = (await client.query(`select c.*, c.birth_date::text as birth_date, c.no_allergies_on::text as no_allergies_on from gn_order_kids c where c.order_id = $1 order by c.n for update`, [order.id])).rows;
  const sessions = await lockSessions(client, items.map(item => item.session_id));
  // A payment that is being checked has its places. One that was saved as a no lost them, and takes them only while there is room.
  const kept = order.status === 'checking' || order.held;
  const added = new Map<string, number>();
  for (const child of kids) {
    const kid = await childOnFile(client, order, child);
    for (const item of items.filter(one => one.order_kid_id === child.id)) {
      const session = sessions.get(item.session_id)!;
      const there = (await client.query(`select 1 from gn_spots where session_id = $1 and kid_id = $2 and status = 'on'`, [session.id, kid.id])).rowCount;
      const why = session.status !== 'on' ? 'This date was canceled.' : there ? 'This child already has a spot on this date.'
        : !kept && session.taken + (added.get(session.id) ?? 0) >= session.spots ? 'This date is full.' : null;
      if (why) {
        await client.query(`update gn_order_items set needs_place = true, needs_place_why = $2 where id = $1`, [item.id, why]);
        await addPaymentTask(client, {
          key: `camp-paid-no-place:${item.id}`, locationId: order.locationId, memberId: null, invoiceNumber: order.invoiceNumber, title: NO_PLACE,
          body: `${order.buyer.name} paid ${dollars(item.cents + item.fee_cents)} for ${child.first_name} on ${placeWords(session)}. ${why} Call ${order.buyer.phone}, then choose another date under Camps, or give the money back.`,
        });
        continue;
      }
      added.set(session.id, (added.get(session.id) ?? 0) + 1);
      await giveSpot(client, { session, kid, item, by: order.recordedBy });
      await audit(client, {
        by: order.recordedBy, action: 'gn_spot_booked', entity: 'gn_spot', id: item.id, locationId: order.locationId,
        text: `Booked ${placeWords(session)} and paid ${dollars(item.cents + item.fee_cents)} by card${order.channel === 'online' ? ' on the website' : ''}.${item.price_reason ? ` Special price: ${item.price_reason}` : ''}`,
        more: { orderId: order.id, sessionId: session.id, kidId: String(kid.id) },
      });
    }
  }
}

/** One paid child on one locked date. What was paid has its share of the card fee in it. */
export async function giveSpot(client: Sql, spot: { session: Session; kid: KidRow; item: Record<string, any>; by: string; more?: { arrives?: unknown; note?: unknown; usedMove?: boolean; movedFrom?: string; difference?: number | null } }): Promise<string> {
  const { session, kid, item, by, more = {} } = spot;
  return String((await client.query(
    `insert into gn_spots (session_id, kid_id, paid_how, paid_cents, order_item_id, arrives, note, used_move, moved_from, moved_difference_cents, created_by, updated_by, staff_changed_at)
     values ($1, $2, 'card', $3, $4, $5, $6, $7, $8, $9, $10, $10, clock_timestamp()) returning id`,
    [session.id, kid.id, Number(item.cents) + Number(item.fee_cents), item.id, more.arrives ?? null, more.note ?? null, more.usedMove === true, more.movedFrom ?? null, more.difference || null, by])).rows[0].id);
}

/**
 * The child on the lists, locked. The one the desk chose, the After School student, or a child of
 * Go Ninja with this name and this email or phone. Otherwise a new line, and the lists say when
 * another child has the same name. What was typed is added and never takes a warning away. What
 * the website says about a child we already have waits until staff asked a parent (gn-told.ts).
 */
async function childOnFile(client: Sql, order: CampOrder, child: Record<string, any>): Promise<KidRow> {
  const student = child.asked_member_id ?? (child.asked_kid_id ? null : child.after_school_member_id);
  let kid = student ? await kidOfStudent(client, String(student), order.locationId, order.recordedBy) : child.asked_kid_id ? await lockLiveKid(client, String(child.asked_kid_id)) : null;
  if (!kid) {
    const rows = (await client.query(
      `select k.id::text as kid_id, k.member_id::text as member_id, coalesce(m.first_name, k.first_name) as first, coalesce(m.last_name, k.last_name) as last, coalesce(m.birth_date, k.birth_date)::text as birth_date,
              jsonb_build_array(jsonb_build_object('email', k.parent_email, 'phone', k.parent_phone)) || case when m.id is null then '[]' else ${PARENTS} end as contacts
         from gn_kids k left join members m on m.id = k.member_id where k.joined_to is null
       union all
       select null, m.id::text, m.first_name, m.last_name, m.birth_date::text, ${PARENTS} from members m
        where m.location_id in ('goninjaW', 'goninjaV') and m.status::text not in ('cancelled', 'inactive') and not exists (select 1 from gn_kids k where k.member_id = m.id)
       order by 2 nulls last, 1`)).rows;
    const hit = rows.find(row => isThisChild(row as OnFile, { first: child.first_name, last: child.last_name, birthDate: child.birth_date ?? null }, order.buyer));
    if (hit) kid = hit.kid_id ? await lockLiveKid(client, hit.kid_id) : await kidOfStudent(client, hit.member_id, order.locationId, order.recordedBy);
  }
  const isNew = !kid;
  if (!kid) {
    const id = (await client.query(
      `insert into gn_kids (location_id, first_name, last_name, birth_date, age, parent_name, parent_phone, parent_email, parent_by, parent_at, created_by, updated_by, staff_changed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp(), $9, $9, clock_timestamp()) returning id`,
      [order.locationId, child.first_name, child.last_name, child.birth_date, child.age, order.buyer.name, order.buyer.phone, isPerson(order.buyer.email) ? order.buyer.email : null, order.recordedBy])).rows[0].id;
    kid = (await client.query(`${KID} where k.id = $1`, [id])).rows[0] as KidRow;
    await audit(client, { by: order.recordedBy, action: 'gn_kid_added', entity: 'gn_kid', id: String(id), locationId: order.locationId, text: 'Added this child with a booking.', more: { orderId: order.id } });
  } else if (!kid.member_id) {
    // A child already on file keeps staff edits. An empty parent contact is filled only when staff typed the booking with the
    // caller on the phone. Online, anybody can type a child's name and a parent's phone number: that person's name or email
    // never becomes the parent on file by itself (gn-told.ts). The payment keeps who paid, and staff see it there.
    const fill: string[] = [], values: unknown[] = [kid.id], desk = order.channel === 'desk';
    if (desk && !String(kid.parent_name ?? '').trim() && order.buyer.name) { values.push(order.buyer.name); fill.push(`parent_name = $${values.length}`); }
    if (desk && !String(kid.parent_phone ?? '').trim() && order.buyer.phone) { values.push(order.buyer.phone); fill.push(`parent_phone = $${values.length}`); }
    if (desk && !String(kid.parent_email ?? '').trim() && isPerson(order.buyer.email)) { values.push(order.buyer.email); fill.push(`parent_email = $${values.length}`); }
    if (!kid.birth_date && child.birth_date) { values.push(child.birth_date); fill.push(`birth_date = $${values.length}`); }
    if (fill.length) {
      await client.query(`update gn_kids set ${fill.join(', ')}, parent_by = coalesce(parent_by, $${values.length + 1}), parent_at = coalesce(parent_at, clock_timestamp()), updated_at = clock_timestamp() where id = $1`, [...values, order.recordedBy]);
      kid = (await client.query(`${KID} where k.id = $1`, [kid.id])).rows[0] as KidRow;
    }
  }
  await client.query(`update gn_order_kids set kid_id = $2, made_kid = $3 where id = $1`, [child.id, kid.id, isNew]);
  await keepOrHold(client, kid, { ...child, kid_id: String(kid.id), made_kid: isNew }, { care: careOf(child), before: null, by: order.recordedBy, buyerName: order.buyer.name, desk: order.channel === 'desk', waivers: signaturesOf(child, order.locationId) });
  return (await client.query(`${KID} where k.id = $1`, [kid.id])).rows[0] as KidRow;
}

// ---------------------------------------------------------------------------
// Looking again.
// ---------------------------------------------------------------------------

export async function readCampOrder(pool: SqlPool, claimKey: string): Promise<CampOrder | null> {
  const order = await loadCampOrder(pool, 'claim_key', claimKey);
  if (order?.status !== 'checking') return order;
  const claim = (await pool.query(`select ${CLAIM_ANSWER} as charged, c.gateway_trans_id from billing_gateway_claims c where c.idempotency_key = $1`, [claimKey])).rows[0];
  if (claim?.charged == null) return order;
  return withTx(pool, client => settleCampOrder(client, claimKey, claim.charged ? { charged: true, transactionId: maybe(claim.gateway_trans_id) } : { charged: false }));
}

/** A child without a spot whose money was given back needs none any more. The staff page and the daily job both look. */
export async function dropRefundedPlaces(pool: SqlPool, locationId: string | null = null): Promise<number> {
  const rows = (await pool.query(
    `select i.id from gn_order_items i join gn_orders o on o.id = i.order_id ${CAMP_PAY} where i.needs_place and ($1::text is null or o.location_id = $1) and ${ITEM_WENT_BACK} >= i.cents + i.fee_cents limit 200`, [locationId])).rows;
  for (const row of rows) {
    await withTx(pool, async client => {
      const done = await client.query(`update gn_order_items set needs_place = false, needs_place_why = null where id = $1 and needs_place`, [row.id]);
      if (done.rowCount) await closePaymentTask(client as never, `camp-paid-no-place:${row.id}`);
    });
  }
  return rows.length;
}

/** The daily job. A payment that went through while the Worker stopped still puts the children on the lists. */
export async function finishCampOrders(pool: SqlPool): Promise<{ found: number; finished: number; refunded: number }> {
  const rows = (await pool.query(
    `select o.claim_key from gn_orders o join billing_gateway_claims c on c.idempotency_key = o.claim_key
      where o.status = 'checking' and c.updated_at < now() - interval '2 minutes' and ${CLAIM_ANSWER} is not null order by o.created_at limit 500`)).rows;
  let finished = 0;
  for (const row of rows) {
    try {
      if ((await readCampOrder(pool, String(row.claim_key)))?.status !== 'checking') finished += 1;
    } catch (err) {
      console.error(JSON.stringify({ event: 'camp_order_finish_failed', claimKey: row.claim_key, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  return { found: rows.length, finished, refunded: await dropRefundedPlaces(pool) };
}

/**
 * The morning job, after finishCampOrders. The booking email of a payment that nobody waited for, or that
 * could not be sent at the time, once more for a week. The key keeps it one email.
 */
export async function sendLateCampEmails(pool: SqlPool, followUp: FollowUpDeps | undefined): Promise<{ emailsFound: number; emailsSent: number }> {
  const rows = (await pool.query(
    `select o.id::text as id from gn_orders o left join billing_gateway_claims c on c.idempotency_key = o.claim_key
      where o.status = 'paid' and to_jsonb(o) ? 'book_email' and to_jsonb(o)->>'book_email' is null and o.created_at > now() - interval '7 days'
        and coalesce(c.created_at, o.created_at) < now() - interval '10 minutes' order by o.created_at limit 200`)).rows;
  const until = Date.now() + LATE_MS;
  let emailsSent = 0;
  for (const row of rows) {
    if (Date.now() > until) break;
    if (await emailCampBooked(pool, followUp, (await loadCampOrder(pool, 'id', row.id))!, await orderPlaces(pool, row.id), true) === 'sent') emailsSent += 1;
  }
  return { emailsFound: rows.length, emailsSent };
}

// ---------------------------------------------------------------------------
// What the family sees.
// ---------------------------------------------------------------------------

/** One child on one date of a payment, and where the child is now. */
export type Place = {
  itemId: string; orderKidId: string; first: string; last: string; bought: string; session: Session; spotId: string | null; status: 'on' | 'off' | 'call'; usedMove: boolean;
  cents: number; paidCents: number; wentBackCents: number; priceKind: Price['kind']; percentOff: number | null; listCents: number; reason: string | null; why: string | null;
  asked: { sessionId: string | null; note: string; at: string } | null;
};

export async function orderPlaces(db: Db, orderId: string): Promise<Place[]> {
  const rows = (await db.query(
    `select i.*, i.id::text as id, i.session_id::text as bought, c.first_name, c.last_name, coalesce(p.session_id, i.session_id)::text as session_now, p.id::text as spot_id, p.status as spot_status, p.used_move,
            i.move_asked_session::text as asked_session, ${ITEM_WENT_BACK} as went_back
       from gn_order_items i join gn_orders o on o.id = i.order_id join gn_order_kids c on c.id = i.order_kid_id ${CAMP_PAY}
       left join lateral (select x.* from gn_spots x where x.order_item_id = i.id order by (x.status = 'on') desc, x.off_at desc nulls last limit 1) p on true
      where i.order_id = $1 order by c.n, i.n`, [orderId])).rows;
  const sessions = new Map((await findSessions(db, 's.id = any($1::uuid[])', [[...new Set(rows.map(row => row.session_now))]])).map(session => [session.id, session]));
  return rows.map(row => ({
    itemId: row.id, orderKidId: String(row.order_kid_id), first: row.first_name, last: row.last_name, bought: row.bought, session: sessions.get(row.session_now)!, spotId: row.spot_id ?? null,
    status: row.spot_status === 'on' ? 'on' as const : row.needs_place ? 'call' as const : 'off' as const, usedMove: row.used_move === true,
    cents: Number(row.cents), paidCents: Number(row.cents) + Number(row.fee_cents), wentBackCents: Number(row.went_back), priceKind: row.price_kind, percentOff: row.percent_off == null ? null : Number(row.percent_off),
    listCents: Number(row.list_cents), reason: row.price_reason ?? null, why: row.needs_place_why ?? null,
    asked: row.move_asked_at ? { sessionId: row.asked_session ?? null, note: row.move_asked_note || '', at: new Date(row.move_asked_at).toISOString() } : null,
  }));
}

export const placeView = (place: Place) => {
  const { session } = place, [first] = session.days;
  return {
    itemId: place.itemId, sessionId: session.id, kind: session.kind, name: session.name, when: whenWords(session), from: session.from, to: session.to, start: first.start, end: first.end,
    status: place.status, paidCents: place.paidCents, wentBackCents: place.wentBackCents,
    // Every day a weekly class meets, so the calendar of the family gets one event for each class and not one of eight weeks.
    ...(isWeekly(session.kind) ? { classDates: session.days.map(day => day.on) } : {}),
  };
};

/** Whether the desk lets the person who paid take the child. When that is not a parent on file, somebody calls that parent first. */
export const pickupWords = (can: boolean) => ({ youCanPickUp: can, pickupWords: can ? null : 'We will call the parent we have on file before you can pick up.' });

export async function campConfirmation(db: Db, order: CampOrder, places: Place[], deps: PartyDeps): Promise<Record<string, unknown>> {
  const place = partyPlace(order.locationId), settings = await bookSettings(db, order.locationId);
  const children = [...new Set(places.map(one => one.orderKidId))].map(id => places.filter(one => one.orderKidId === id));
  const call = places.filter(one => one.status === 'call');
  const live = places.some(one => one.status === 'on');
  const kinds = [...new Set(places.map(one => one.session.kind))], who = await whoCounts(db, order.id);
  return {
    invoiceNumber: order.invoiceNumber, paidOn: order.createdOn, locationId: order.locationId, school: place.school, placeName: place.placeName, address: place.address, mapUrl: place.mapUrl, buyerName: order.buyer.name,
    children: children.map(mine => ({ first: mine[0].first, ...pickupWords(who.get(mine[0].orderKidId)?.payer !== false), pickup: who.get(mine[0].orderKidId)?.pickup ?? [], mayNot: who.get(mine[0].orderKidId)?.mayNot ?? [], places: mine.map(placeView) })),
    lines: [
      ...order.quote.lines.map(line => ({ label: `${line.name}, ${line.when}, ${line.child}`, amountCents: line.cents })),
      ...(order.quote.cardFeeCents ? [{ label: 'Card fee', amountCents: order.quote.cardFeeCents }] : []),
    ],
    totalCents: order.totalCents, methodLabel: order.methodLabel || 'Card', familyLink: familyLink(order.familyCode),
    goodToKnow: [...new Set(kinds.flatMap(goodToKnow))], refundRule: refundText(kinds, settings.refundDays), refundRules: refundRules(kinds, settings.refundDays), phone: PARTY_PHONE, text: PARTY_TEXT, email: PARTY_EMAIL,
    receiptEmail: live && receiptEmailsSending(deps.followUp) && isPerson(order.buyer.email) ? order.buyer.email : null,
    ...(call.length ? {
      needsCall: true, message: `Your payment went through, but there is no spot left for ${call.map(one => `${one.first} on ${placeWords(one.session)}`).join(', and for ')}. We will call you to choose another ${call.every(one => isWeekly(one.session.kind)) ? 'class' : 'date'} or give the money back.`,
    } : {}),
  };
}

const CHECKING = 'Your payment is being checked. Do not pay again. Your spots are kept while we find out if it went through.';

/** The same on the first answer, a second press, or a reload. Only the desk hears why the bank said no. */
export async function campAnswer(db: Db, order: CampOrder, deps: PartyDeps, declined?: string): Promise<Answer> {
  if (order.status === 'paid') return { status: 200, body: { status: 'paid', confirmation: await campConfirmation(db, order, await orderPlaces(db, order.id), deps) } };
  if (order.status === 'checking' || order.held) return { status: 202, body: { status: 'checking', message: CHECKING, invoiceNumber: order.invoiceNumber, school: partyPlace(order.locationId).school } };
  return { status: 402, body: { status: 'declined', error: { code: 'charge_declined', message: order.channel === 'online' ? DECLINED_ONLINE : declined || `${order.methodLabel || 'Your card'} was not charged. Nothing was booked. Try another card, or text us at ${PARTY_TEXT}.` } } };
}

/** Whether a key that is known already is this very press: the same family, children, and dates. */
export async function isSamePress(db: Db, order: CampOrder, input: { channel: 'online' | 'desk'; locationId: string; email: string; children: OrderChild[] }): Promise<boolean> {
  if (order.channel !== input.channel || order.locationId !== input.locationId || order.buyer.email !== input.email) return false;
  const saved = order.quote.lines.map(line => `${line.child}|${line.sessionId}`).sort().join();
  return saved === input.children.flatMap(child => child.sessionIds.map(id => `${child.first}|${id}`)).sort().join();
}
