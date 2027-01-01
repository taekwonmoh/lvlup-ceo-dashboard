/**
 * The party board for staff. Go Ninja Waunakee and Go Ninja Verona only.
 *
 *   GET   /v1/parties/board?locationId=&from=&to=       every time, and what needs a look
 *   POST  /v1/parties/times, /times/weekly, /times/:id/close, /times/:id/open
 *   GET   /v1/parties/pay-config?locationId=            POST /v1/parties/quote
 *   POST  /v1/parties/bookings                          by card, or paid another way (owner)
 *   GET   /v1/parties/orders/:key                       POST /v1/parties/orders/:id/time
 *   GET   /v1/parties/bookings/:id                      PATCH to change details
 *   POST  /v1/parties/bookings/:id/move, /cancel, /guests   PATCH /guests/:guestId
 *   GET   /v1/parties/settings/:locationId              PUT, owner only
 *
 * A party at another location is "not found". Canceling moves no money: the refund is the
 * ordinary one in Transactions. Every change is written to audit_log, never with card data.
 */
import { randomBytes } from 'node:crypto';
import { assertStaff, canSeeLocation, moneyReaches, moneyRefused, textShown, type Actor } from './auth.ts';
import { merchantAccountFor } from './billing.ts';
import { CrmError } from './errors.ts';
import { cleanEmail, cleanName } from './events-public.ts';
import { readChild, readChildName, readDetails, readExpected, readHost, readLocation, readPhone, readWords, refuseCardNumbers, sayNothingCharged } from './party-book.ts';
import {
  birthdayChild, birthdayChildren, birthdayWaiver, countChildren, extraChildren, GIVE_BACK, gymdeskName, isCanceled, isToddler, loadParty, lockParty, noteIsForAnother, partyGuests, sha256, signed, spotsLeft, type GuestRow, type PartyRow,
} from './party-guests.ts';
import {
  auditParty, chargeParty, dropRefundedOrders, hostOf, LEDGER, orderOf, orderWentBack, partyAnswer, partyClaimKey, quoteParty, readPartyOrder, samePress, WENT_BACK, writeParty, type Answer, type PartyDeps, type PartyOrder,
} from './party-orders.ts';
import {
  addTime, addWeekly, closeTime, isFree, LIVE, lockLocation, lockSlots, NOTHING, openTime, openTimeCount, overlapsOther, partyCardForm, partyPrice, partySettings, readDay, readSlot, setSlot,
  slotTaken, whenSql, whyNotOn, type PartyEnv, type PartySettings, type Slot,
} from './party-times.ts';
import {
  dollars, EXTRA_CHILD_CENTS, guestLink, hostLink, MAX_CHILDREN, partyPlace, partyWhen, type BoardTime, type Child, type PartyGuest, type PartyMay,
} from './party-words.ts';
import { loadMoneyTaken, lockPayment, waitingText, type MoneyTaken } from './money-back.ts';
import { unfinishedCalled, unfinishedParties, unfinishedPlace } from './party-unfinished.ts';
import { partyTaskKey } from './refund-party-note.ts';
import { closePaymentTask } from './payment-tasks.ts';
import { loadMerchantFee } from './pos-method.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { canRefund, cardRefundsOffText, cardRefundsOn } from './refund-access.ts';
import { canDiscount, canEnroll, platformRoleOf } from './scope.ts';
import { assertSwitch, isOwnerActor } from './staff-access.ts';
import { readOpaqueData } from './staff-payment-vault.ts';
import { handlePartyChecklist } from './party-checklist.ts';

type Db = Pick<Sql, 'query'>;
const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
const notFound = () => refuse(404, 'not_found', 'That party was not found.');
const maybe = (value: unknown) => (value == null || value === '' ? null : String(value));

// ---------------------------------------------------------------------------
// Who may do what.
// ---------------------------------------------------------------------------

const isDesk = (actor: Actor) => canEnroll(platformRoleOf(actor));
const isManager = (actor: Actor) => canDiscount(platformRoleOf(actor));
const takesPayment = (actor: Actor) => { try { assertSwitch(actor, 'pos'); return isDesk(actor); } catch { return false; } };

const needDesk = (actor: Actor) => { if (!isDesk(actor)) throw refuse(403, 'forbidden', 'An instructor login can look at parties and cannot change them.'); };
const needManager = (actor: Actor) => { if (!isManager(actor)) throw refuse(403, 'forbidden', 'Only an owner or a manager can do this.'); };
const needOwner = (actor: Actor) => { if (!isOwnerActor(actor)) throw refuse(403, 'forbidden', 'Only an owner can do this.'); };

/** Payments can be off at one of a person's locations. The parties and the guests still show there. */
const needPayments = (actor: Actor, locationId: string) => { if (!moneyReaches(actor, locationId)) throw moneyRefused(locationId); };

export function partyMay(actor: Actor, locationId: string): PartyMay & { changeSettings: boolean } {
  const [desk, manager, owner] = [isDesk(actor), isManager(actor), isOwnerActor(actor)];
  const money = moneyReaches(actor, locationId);
  return { times: manager, book: desk, takeCard: takesPayment(actor) && money, outside: owner, move: manager, cancel: manager && money, settings: manager, changeSettings: owner };
}

/** A location on this login. Somebody else's is not there at all. */
function mine(actor: Actor, locationId: unknown): string {
  const id = readLocation(locationId);
  if (!canSeeLocation(actor, id)) throw refuse(404, 'not_found', 'That location was not found.');
  return id;
}

async function mySlot(pool: Db, actor: Actor, slotId: unknown): Promise<Slot> {
  const slot = await readSlot(pool, slotId);
  if (!slot || !slot.locationId.startsWith('goninja') || !canSeeLocation(actor, slot.locationId)) throw refuse(404, 'not_found', 'That time was not found.');
  return slot;
}

async function myParty(pool: Db, actor: Actor, id: string): Promise<PartyRow> {
  const party = isUuid(id) ? await loadParty(pool, 'id', id) : null;
  if (!party || !party.location_id.startsWith('goninja') || !canSeeLocation(actor, party.location_id)) throw notFound();
  return party;
}

// ---------------------------------------------------------------------------
// The board.
// ---------------------------------------------------------------------------

const childName = (party: PartyRow) => String(party.child_name || party.child_first || '').trim();

async function board(pool: SqlPool, env: PartyEnv, actor: Actor, search: URLSearchParams): Promise<Answer> {
  const locationId = mine(actor, search.get('locationId'));
  const [from, to] = [readDay(search.get('from')), readDay(search.get('to'))];
  if (to < from || Date.parse(to) - Date.parse(from) > 400 * 86_400_000) throw refuse(400, 'bad_date', 'Choose up to 400 days.');
  const desk = isDesk(actor);
  const rows = (await pool.query(
    `select s.id as slot_id, ${whenSql('s')}, s.status as slot_status, s.closed_reason, s.closed_note, o.checking, b.id as booking_id,
            to_char(now() at time zone 'America/Chicago', 'YYYY-MM-DD') as today
       from party_slots s
       left join party_bookings b on b.slot_id = s.id and b.${LIVE}
       left join lateral (select true as checking from party_orders o where o.slot_id = s.id and o.status = 'checking' limit 1) o on true
      where s.location_id = $1 and s.status <> 'inactive'
        and s.starts_at >= ($2::date::timestamp at time zone 'America/Chicago') and s.starts_at < (($3::date + 1)::timestamp at time zone 'America/Chicago')
      order by s.starts_at`, [locationId, from, to])).rows;
  const ids = rows.map(row => row.booking_id).filter(Boolean);
  const parties = new Map((await pool.query(`select b.* from party_bookings b where b.id = any($1::uuid[])`, [ids])).rows.map(row => [String(row.id), row as PartyRow]));
  const guests = new Map<string, GuestRow[]>();
  for (const guest of (await pool.query(`select booking_id, status, is_birthday_child, counts_toward_cap, waiver_accepted from party_rsvps where booking_id = any($1::uuid[])`, [ids])).rows) {
    guests.set(String(guest.booking_id), [...guests.get(String(guest.booking_id)) || [], guest]);
  }
  const times: BoardTime[] = rows.map(row => {
    const party = row.booking_id ? parties.get(String(row.booking_id))! : null;
    const state = party ? 'booked' : row.checking || row.closed_reason === 'paying' ? 'checking' : row.slot_status === 'open' ? 'open' : 'closed';
    return {
      slotId: String(row.slot_id), date: row.date, time: row.time, end: row.end, state, reason: state === 'closed' ? (row.closed_reason === 'gymdesk' ? 'gymdesk' : 'staff') : null,
      note: desk ? maybe(row.closed_note) : null, party: party ? boardParty(party, guests.get(party.id) || [], desk, moneyReaches(actor, locationId)) : null,
    };
  });
  const settings = await partySettings(pool, locationId);
  const notFinished = desk ? await unfinishedParties(pool, locationId) : null;
  const today = (await pool.query(`select to_char(now() at time zone 'America/Chicago', 'YYYY-MM-DD') as today`)).rows[0].today;
  return {
    status: 200,
    body: {
      locationId, school: partyPlace(locationId).school, bookingOn: settings.bookingOn, today, may: partyMay(actor, locationId), times,
      ...(notFinished ? { notFinished } : {}),
      attention: desk ? await attention(pool, env, actor, locationId) : { paidWithoutTime: [], beingChecked: [], needsCheck: [], refundsOwed: [] },
    },
  };
}

function boardParty(party: PartyRow, guests: GuestRow[], desk: boolean, money: boolean): BoardTime['party'] {
  const list = guests.filter(guest => guest.status === 'rsvp');
  const ready = list.filter(signed).length;
  // A birthday child who is not on the list yet still has to sign.
  const all = list.length + Math.max(0, birthdayChildren(party) - list.filter(guest => guest.is_birthday_child).length);
  return {
    id: party.id, childName: childName(party), childAge: String(party.child_age ?? ''), hostName: party.host_name,
    ...(desk ? { hostPhone: party.host_phone || '', hostEmail: party.host_email, paid: money ? party.payment_source ?? undefined : undefined } : {}),
    children: countChildren(party, guests), maxChildren: MAX_CHILDREN, needsCheck: party.needs_check === true, needsCheckReason: desk ? party.needs_check_reason ?? null : null,
    waiversSigned: ready, waiversMissing: all - ready,
  };
}

/** Whether this login can refund a card now. Somebody who may, while card refunds are off, is told that and not to ask a manager. */
async function mayRefund(pool: SqlPool, env: PartyEnv, actor: Actor): Promise<{ can: boolean; note: string | null }> {
  if (!canRefund(actor)) return { can: false, note: null };
  return await cardRefundsOn(pool, env) ? { can: true, note: null } : { can: false, note: await cardRefundsOffText(pool) };
}

async function attention(pool: SqlPool, env: PartyEnv, actor: Actor, locationId: string) {
  await dropRefundedOrders(pool, locationId);
  const orders = (await pool.query(
    `select o.*, to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as created_on from party_orders o
      where o.location_id = $1 and (o.needs_time or o.status = 'checking') order by o.created_at limit 200`, [locationId])).rows.map(orderOf);
  const check = (await pool.query(
    `select b.id, b.child_name, b.needs_check_reason, ${whenSql('s')} from party_bookings b join party_slots s on s.id = b.slot_id
      where b.location_id = $1 and b.needs_check and b.status = 'booked' order by s.starts_at limit 200`, [locationId])).rows;
  const owed = (await pool.query(
    `select * from (select b.id, b.child_name, ${whenSql('s')}, s.starts_at, b.refund_due_cents, pay.payment_ref, ${WENT_BACK} as went_back
       from party_bookings b join party_slots s on s.id = b.slot_id join party_orders o on o.id = b.order_id ${LEDGER}
      where b.location_id = $1 and b.status in ('canceled', 'cancelled') and b.payment_source = 'card' and b.refund_due_cents > 0) x
      where x.refund_due_cents > x.went_back order by x.starts_at limit 200`, [locationId])).rows;
  // A refund that is not in the ledger yet counts. Its part comes back on the list when it turns out that it did not go through.
  const taken = await loadMoneyTaken(pool, owed.map(row => maybe(row.payment_ref)).filter(ref => ref !== null));
  const refund = await mayRefund(pool, env, actor);
  const money = moneyReaches(actor, locationId);
  return {
    paidWithoutTime: orders.filter(order => order.needsTime).map(order => ({
      orderId: order.id, childName: `${order.details.child.first} ${order.details.child.last}`, hostName: order.buyerName, hostPhone: order.buyerPhone, hostEmail: order.buyerEmail,
      invoiceNumber: order.invoiceNumber, totalCents: money ? order.totalCents : null, paidOn: order.createdOn, wanted: { date: order.quote.date, time: order.quote.time },
    })),
    beingChecked: orders.filter(order => order.status === 'checking').map(order => ({
      orderId: order.id, date: order.quote.date, time: order.quote.time, hostName: order.buyerName, invoiceNumber: order.invoiceNumber, since: order.createdAt,
    })),
    needsCheck: check.map(row => ({ id: row.id, date: row.date, time: row.time, childName: row.child_name, reason: row.needs_check_reason })),
    refundsOwed: !money ? [] : owed.flatMap(row => {
      const back = taken.get(String(row.payment_ref)), refundCents = Number(row.refund_due_cents) - Math.max(Number(row.went_back), back?.cents ?? 0), waiting = waitingText(back);
      return refundCents <= 0 ? [] : [{
        id: row.id, childName: row.child_name, date: row.date, paymentRef: maybe(row.payment_ref), refundCents, canRefund: refund.can && !!row.payment_ref && !waiting, refundNote: waiting ? `${waiting} ${THE_REST}` : refund.note,
      }];
    }),
  };
}

// ---------------------------------------------------------------------------
// One party.
// ---------------------------------------------------------------------------

/** What is kept and what goes back, by the rule, when the party is canceled today. */
export function cancelMath(party: PartyRow, settings: PartySettings, feeCents: number | null = null, back: Back = NONE) {
  const wentBackCents = back.cents;
  const daysAhead = Number(party.days_ahead);
  const paidCents = party.payment_source === 'card' ? Number(party.order_cents) || 0 : 0;
  // What was given back already cannot be kept any more.
  const fee = Math.min(Math.max(0, paidCents - wentBackCents), feeCents ?? (daysAhead >= settings.fullRefundDays ? 0 : settings.cancelFeeCents));
  const owedCents = paidCents - fee;
  const refundCents = Math.max(0, owedCents - wentBackCents);
  const away = daysAhead === 0 ? 'today' : `${daysAhead} ${daysAhead === 1 ? 'day' : 'days'} away`;
  const text = party.payment_source !== 'card' ? ELSEWHERE
    : wentBackCents ? `The party is ${away}. ${fee ? `${money(fee)} is kept. ` : ''}${backWords(back, refundCents)}`
    : fee ? `The party is ${away}. ${money(fee)} is kept and ${money(refundCents)} goes back.` : `The party is ${away}. All of the ${money(paidCents)} goes back.`;
  return { daysAhead, paidCents, feeCents: fee, owedCents, wentBackCents, refundCents, text };
}
/** What went back on the payment of a party, and a refund that is not saved yet or has no answer yet: neither can be kept, or refunded a second time. */
type Back = Pick<MoneyTaken, 'cents' | 'waitingCents' | 'waiting'>;
const NONE: Back = { cents: 0, waitingCents: 0 };
async function partyBack(db: Db, party: PartyRow): Promise<Back> {
  const ref = party.payment_source === 'card' ? await paymentOf(db, party) : null;
  return (ref && (await loadMoneyTaken(db, [ref])).get(ref)) || NONE;
}
const THE_REST = 'Refund the rest when the first refund is finished.';
const savedWords = (back: Back) => (back.cents > back.waitingCents ? `${money(back.cents - back.waitingCents)} was already given back. ` : '');
const backWords = (back: Back, left: number) => savedWords(back) + (!back.waitingCents ? left ? `${money(left)} still goes back.` : 'Nothing more is owed.'
  : `${waitingText(back)} ${left ? `${money(left)} more still goes back.` : back.waiting === 'saving' ? 'Nothing more is owed.' : 'If it goes through, nothing more is owed.'}`);
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const ELSEWHERE = 'This party was not paid in the CRM. Give any money back where it was paid.';

async function paymentOf(db: Db, party: PartyRow): Promise<string | null> {
  if (!party.claim_key) return null;
  return maybe((await db.query(`select payment_ref from manual_payments where claim_key = $1 and entry_type = 'payment' limit 1`, [party.claim_key])).rows[0]?.payment_ref);
}

async function partyView(db: Db, actor: Actor, id: string): Promise<Record<string, unknown>> {
  const party = (await loadParty(db, 'id', id))!;
  const guests = await partyGuests(db, id);
  const settings = await partySettings(db, party.location_id);
  const desk = isDesk(actor);
  const counted = countChildren(party, guests);
  const card = party.payment_source === 'card';
  const back = await partyBack(db, party);
  const child: Child = { ...birthdayChild(party), age: ageOf(party.child_age) };
  const base = {
    id, version: party.version, status: isCanceled(party) ? 'canceled' : 'booked', locationId: party.location_id, school: partyPlace(party.location_id).school, slotId: party.slot_id,
    date: party.date, time: party.time, end: party.end, hostName: party.host_name, child, secondChild: party.second_child ?? null, allergies: party.allergies || '',
    childrenExpected: party.children_expected ?? null, counted, spotsLeft: spotsLeft(counted), extraChildren: extraChildren(counted),
    needsCheck: party.needs_check === true, birthdayWaiver: birthdayWaiver(party, guests, settings), guests: guests.map(guest => guestView(guest, desk, guests)), may: partyMay(actor, party.location_id),
  };
  if (!desk) return { ...base, needsCheckReason: null, payment: null, history: [] };
  const history = (await db.query(
    `select at, actor_email, detail->>'text' as text from audit_log where entity_type = 'party_booking' and entity_id = $1 and detail->>'text' is not null order by at desc limit 100`, [id])).rows;
  const money = moneyReaches(actor, party.location_id);
  return {
    ...base, hostEmail: party.host_email, hostPhone: party.host_phone || '', notes: party.notes || '', extraDueAtPartyCents: extraChildren(counted) * EXTRA_CHILD_CENTS,
    paid: money ? party.payment_source ?? null : null, outsideNote: money ? party.outside_note ?? null : null, needsCheckReason: party.needs_check_reason ?? null,
    payment: card && money ? { invoiceNumber: party.invoice_number, totalCents: Number(party.order_cents), methodLabel: party.card_label || 'Card', paidOn: party.paid_on, paymentRef: await paymentOf(db, party), refundedCents: back.cents - back.waitingCents } : null,
    guestLink: guestLink(party), hostLink: hostLink(party), cancelPreview: money ? cancelMath(party, settings, null, back) : null,
    ...(isCanceled(party) ? { canceledAt: party.canceled_at, cancelReason: party.cancel_reason, ...(money ? { cancelFeeCents: party.cancel_fee_cents, refundDueCents: party.refund_due_cents } : {}) } : {}),
    history: history.map(row => ({ at: new Date(row.at).toISOString(), by: row.actor_email, text: textShown(actor, party.location_id, row.text) })),
  };
}

const ageOf = (value: unknown): number | string => (/^\d{1,2}$/.test(String(value ?? '')) ? Number(value) : String(value ?? ''));

/** Who already answered with the email of a line nobody answered for: the same child under another name, or a brother or sister. */
function askAbout(guest: GuestRow, guests: GuestRow[]): string | null {
  if (guest.status !== 'rsvp' || guest.source !== 'gymdesk_import' || guest.submit_key_hash || !guest.parent_email) return null;
  const email = String(guest.parent_email).toLowerCase();
  const same = guests.filter(other => other.status === 'rsvp' && other.submit_key_hash && String(other.parent_email || '').toLowerCase() === email);
  return same.map(other => `${other.child_first} ${other.child_last}`.trim()).join(', ') || null;
}

const fullName = (guest: GuestRow) => `${guest.child_first} ${guest.child_last}`.trim();
/** The children one family, or one stranger, sent together. */
const sameAnswer = (guest: GuestRow, guests: GuestRow[]) => (guest.submit_key_hash ? guests.filter(other => other.status === 'rsvp' && other.submit_key_hash === guest.submit_key_hash) : []);
function sameNameAnswered(guest: GuestRow, guests: GuestRow[]): boolean {
  if (guest.status !== 'rsvp' || guest.source !== 'gymdesk_import' || guest.submit_key_hash) return false;
  return guests.some(other => other.status === 'rsvp' && other.submit_key_hash && fullName(other).toLowerCase() === fullName(guest).toLowerCase());
}

function guestView(guest: GuestRow, desk: boolean, guests: GuestRow[]): PartyGuest {
  const inGymdesk = gymdeskName(guest);
  return {
    id: guest.id, first: guest.child_first, last: guest.child_last, age: String(guest.child_age ?? ''), toddler: guest.participant_role === 'toddler', isBirthdayChild: guest.is_birthday_child === true,
    parentName: guest.parent_name, ...(desk ? { parentEmail: guest.parent_email, parentPhone: guest.parent_phone ?? null } : {}), allergyNote: guest.allergy_note || '', deskNote: guest.desk_note || '',
    deskNoteFor: guest.desk_note ? guest.desk_note_for || null : null, deskNoteForAnother: noteIsForAnother(guest),
    gymdeskName: inGymdesk && inGymdesk.toLowerCase() !== `${guest.child_first} ${guest.child_last}`.trim().toLowerCase() ? inGymdesk : null, askAbout: desk ? askAbout(guest, guests) : null, sameNameAnswered: desk && sameNameAnswered(guest, guests),
    answeredWith: desk ? sameAnswer(guest, guests).filter(other => other !== guest).map(fullName) : [],
    waiver: signed(guest) ? 'signed' : 'at_desk', waiverSigner: signed(guest) ? guest.waiver_signer_name : null,
    waiverSignedAt: guest.waiver_signed_at ? new Date(guest.waiver_signed_at).toISOString() : null, status: guest.status === 'rsvp' ? 'rsvp' : 'cancelled',
  };
}

const changed = () => refuse(409, 'changed', 'Somebody else changed this party just now. Nothing was saved. Look at it again.');
const assertVersion = (party: PartyRow, version: unknown) => { if (version !== party.version) throw changed(); };
const assertBooked = (party: PartyRow) => { if (isCanceled(party)) throw refuse(409, 'canceled', 'This party was canceled. Nothing was changed.'); };

// ---------------------------------------------------------------------------
// Booking for a family that calls.
// ---------------------------------------------------------------------------

type Input = { method: string; parts: string[]; search: URLSearchParams; body: Record<string, unknown>; pool: SqlPool; env: PartyEnv; actor: Actor; deps?: PartyDeps };

const noPrice = () => refuse(409, 'no_price', `This location has no party price. ${NOTHING}`);

function readWaive(actor: Actor, body: Record<string, unknown>): boolean {
  if (body.waiveLateFee === true) needManager(actor);
  return body.waiveLateFee === true;
}

async function book(input: Input): Promise<Answer> {
  const { actor, body, pool, env, deps = {} } = input;
  refuseCardNumbers(body);
  const claimKey = partyClaimKey(body.key);
  const outside = body.pay === 'outside';
  if (outside) needOwner(actor);
  else if (body.pay !== 'card') throw refuse(400, 'bad_pay', 'Choose how the party is paid.');
  else assertSwitch(actor, 'pos');
  const waiveLateFee = readWaive(actor, body);
  const slot = await mySlot(pool, actor, body.slotId);
  if (!outside) needPayments(actor, slot.locationId);
  const host = readHost(body);
  const details = readDetails(body, null);
  if (outside) {
    const note = readWords(body.outsideNote, 200, 'The note');
    if (note.length < 3) throw refuse(400, 'note_required', 'Write how this party was paid.');
    const id = await withTx(pool, async client => {
      const locked = (await lockSlots(client, [slot.id])).get(slot.id);
      const earlier = (await client.query(`select id, slot_id from party_bookings where client_key = $1`, [claimKey])).rows[0];
      if (earlier) {
        if (String(earlier.slot_id) !== slot.id) throw refuse(409, 'key_in_use', 'Refresh the page and start again.');
        return String(earlier.id);
      }
      if (!isFree(locked)) throw slotTaken();
      const made = await writeParty(client, { slot: locked, host, details, paid: 'outside', outsideNote: note, clientKey: claimKey, by: actor.email });
      await auditParty(client, made, slot.locationId, actor.email, 'party_booked', `Booked for the family. Paid another way: ${note}`, { slotId: slot.id });
      return made;
    });
    return { status: 200, body: { status: 'paid', bookingId: id, booking: await partyView(pool, actor, id) } };
  }
  const known = async (order: PartyOrder): Promise<Answer> => {
    if (order.channel !== 'desk' || order.slotId !== slot.id) throw refuse(409, 'key_in_use', 'Refresh the page and start again.');
    return deskAnswer(pool, order, deps);
  };
  const earlier = await readPartyOrder(pool, claimKey);
  if (earlier) return known(earlier);
  return samePress(pool, claimKey, known, async () => {
    const opaqueData = readOpaqueData({ opaqueData: body.opaqueData });
    if (!isFree(slot)) throw slotTaken();
    const price = await partyPrice(pool, slot.locationId);
    if (!price) throw noPrice();
    if (!(await partyCardForm(pool, env, slot.locationId, deps.fetch)).ready) throw refuse(409, 'no_card_account', 'Cards cannot be taken for this location right now.');
    return withBookingId(pool, claimKey, await chargeParty(pool, env, deps, {
      claimKey, slot, settings: await partySettings(pool, slot.locationId), price, channel: 'desk', host, details, expectedTotalCents: body.expectedTotalCents, opaqueData, waiveLateFee, minDays: 0,
      recordedBy: actor.email,
    }));
  });
}

async function withBookingId(pool: SqlPool, claimKey: string, answer: Answer): Promise<Answer> {
  if (answer.status !== 200) return answer;
  const row = (await pool.query(`select booking_id from party_orders where claim_key = $1`, [claimKey])).rows[0];
  return { ...answer, body: { ...answer.body, bookingId: maybe(row?.booking_id) } };
}

const deskAnswer = async (pool: SqlPool, order: PartyOrder, deps: PartyDeps): Promise<Answer> =>
  withBookingId(pool, order.claimKey, await partyAnswer(pool, order, await partySettings(pool, order.locationId), deps));

// ---------------------------------------------------------------------------
// Changing a party.
// ---------------------------------------------------------------------------

async function editParty(input: Input, id: string): Promise<Answer> {
  const { actor, body, pool } = input;
  await myParty(pool, actor, id);
  await withTx(pool, async client => {
    const party = (await lockParty(client, 'id', id))!;
    assertVersion(party, body.version);
    const set: Record<string, unknown> = {};
    const said: string[] = [];
    const change = (column: string, value: unknown, label: string) => {
      if (JSON.stringify(party[column] ?? '') === JSON.stringify(value ?? '')) return;
      set[column] = value;
      said.push(label);
    };
    if ('hostName' in body) change('host_name', cleanName(body.hostName, 'The name'), 'name');
    if ('hostEmail' in body) change('host_email', cleanEmail(body.hostEmail), 'email');
    if ('hostPhone' in body) change('host_phone', body.hostPhone ? readPhone(body.hostPhone) : '', 'phone');
    const child = (value: unknown, who: string): Child => {
      // A party from GymDesk may have no age yet, and only a first name.
      const row = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
      if (party.payment_source !== 'gymdesk') return readChild(value, who);
      const name = readChildName({ first: row.first, last: row.last || 'x' }, who);
      const age = row.age == null || row.age === '' ? '' : readChild({ first: 'x', last: 'x', age: row.age }, who).age;
      return { first: name.first, last: row.last ? name.last : '', age };
    };
    if ('child' in body) {
      const kid = child(body.child, 'the birthday child');
      change('child_first', kid.first, 'birthday child');
      change('child_last', kid.last, 'birthday child');
      change('child_age', String(kid.age), 'age');
      change('child_name', `${kid.first} ${kid.last}`.trim(), 'birthday child');
    }
    if ('secondChild' in body) {
      const kid = body.secondChild ? child(body.secondChild, 'the second birthday child') : null;
      if (kid && !party.second_child && spotsLeft(countChildren(party, await partyGuests(client, id))) < 1) throw partyFull(0);
      const same = (a: Child | null, b: Child | null) => `${a?.first}|${a?.last}|${a?.age}` === `${b?.first}|${b?.last}|${b?.age}`;
      if (!same(kid, party.second_child)) { set.second_child = kid ? JSON.stringify(kid) : null; said.push('second birthday child'); }
    }
    if ('allergies' in body) change('allergies', readWords(body.allergies, 500, 'Allergies'), 'allergies');
    if ('notes' in body) change('notes', readWords(body.notes, 1000, 'Notes'), 'notes');
    if ('childrenExpected' in body) change('children_expected', body.childrenExpected == null || body.childrenExpected === '' ? null : readExpected(body.childrenExpected), 'children expected');
    if (body.clearNeedsCheck === true && party.needs_check) { set.needs_check = false; set.needs_check_reason = null; said.push('looked at and right'); }
    const columns = Object.keys(set);
    if (!columns.length) return;
    await client.query(
      `update party_bookings set ${columns.map((column, index) => `${column} = $${index + 2}`).join(', ')}, staff_changed_at = now(), updated_at = clock_timestamp() where id = $1`, [id, ...Object.values(set)]);
    await auditParty(client, id, party.location_id, actor.email, 'party_changed', `Changed: ${[...new Set(said)].join(', ')}.`, { before: Object.fromEntries(columns.map(column => [column, party[column] ?? null])), after: set });
  });
  return { status: 200, body: await partyView(pool, actor, id) };
}

const readOldTime = (value: unknown): 'open' | 'closed' => {
  if (value !== 'open' && value !== 'closed') throw refuse(400, 'bad_old_time', 'Say if the old time opens for others or stays closed.');
  return value;
};
const KEPT_CLOSED = 'The old time stays closed, because another party time is too close to it.';
/** The time a party leaves. One that has passed, or that another time on the board overlaps, is never opened. */
async function leaveTime(client: Sql, slot: Slot, oldTime: 'open' | 'closed', by: string): Promise<{ opened: boolean; note: string | null }> {
  const crossed = oldTime === 'open' && !slot.past && await overlapsOther(client, slot.id);
  const opened = oldTime === 'open' && !slot.past && !crossed;
  await setSlot(client, slot.id, opened ? { status: 'open', by } : { status: 'closed', reason: 'staff', note: crossed ? 'Another party time is too close' : null, by });
  return { opened, note: crossed ? KEPT_CLOSED : null };
}

async function moveParty(input: Input, id: string): Promise<Answer> {
  const { actor, body, pool } = input;
  const seen = await myParty(pool, actor, id);
  const oldTime = readOldTime(body.oldTime);
  const target = await mySlot(pool, actor, body.slotId);
  if (target.locationId !== seen.location_id) throw refuse(409, 'other_location', 'Choose a time at the same location.');
  const oldTimeNote = await withTx(pool, async client => {
    const slots = await lockSlots(client, [seen.slot_id, target.id]);
    const party = (await lockParty(client, 'id', id))!;
    assertBooked(party);
    // Its time moved between reading and locking, so these are not the right locks.
    if (party.slot_id !== seen.slot_id) throw changed();
    assertVersion(party, body.version);
    const [from, to] = [slots.get(party.slot_id)!, slots.get(target.id)];
    if (!isFree(to)) throw refuse(409, 'slot_taken', 'That time is not open any more. Nothing was changed. Choose another time.');
    await client.query(
      `update party_bookings b set slot_id = s.id, party_starts_at = s.starts_at, party_ends_at = s.ends_at, moved_at = now(), moved_by = $3, staff_changed_at = now(), updated_at = clock_timestamp()
         from party_slots s where b.id = $1 and s.id = $2`, [id, to.id, actor.email]);
    const left = await leaveTime(client, from, oldTime, actor.email);
    await setSlot(client, to.id, { status: 'closed', reason: party.payment_source === 'gymdesk' ? 'gymdesk' : 'booked', by: actor.email });
    await auditParty(client, id, party.location_id, actor.email, 'party_moved', `Moved from ${partyWhen(from.date, from.time)} to ${partyWhen(to.date, to.time)}. ${left.note || `The old time ${left.opened ? 'is open for others' : 'stays closed'}.`}`, { fromSlotId: from.id, toSlotId: to.id });
    return left.note;
  });
  return { status: 200, body: { ...await partyView(pool, actor, id), oldTimeNote } };
}

async function cancelParty(input: Input, id: string): Promise<Answer> {
  const { actor, body, pool, env } = input;
  const seen = await myParty(pool, actor, id);
  needPayments(actor, seen.location_id);
  const oldTime = readOldTime(body.oldTime);
  const reason = readWords(body.reason, 200, 'The reason');
  if (reason.length < 3) throw refuse(400, 'reason_required', 'Write why the party is canceled.');
  const fee = body.feeCents ?? null;
  if (fee !== null && (typeof fee !== 'number' || !Number.isInteger(fee) || fee < 0)) throw refuse(400, 'bad_fee', 'Enter the fee that is kept.');
  const math = await withTx(pool, async client => {
    const from = (await lockSlots(client, [seen.slot_id])).get(seen.slot_id)!;
    const party = (await lockParty(client, 'id', id))!;
    assertBooked(party);
    if (party.slot_id !== seen.slot_id) throw changed();
    assertVersion(party, body.version);
    // A refund that is being saved is counted, and its note that the party is still on the calendar is there to be closed.
    // One that is not saved, or that nobody knows about, is counted too, as it is for events.
    const ref = await paymentOf(client, party);
    if (ref) await lockPayment(client, ref);
    const back = await partyBack(client, party);
    const out = cancelMath(party, await partySettings(client, party.location_id), fee as number | null, back);
    const card = party.payment_source === 'card';
    await client.query(
      `update party_bookings set status = 'canceled', flow_state = 'canceled', canceled_at = now(), canceled_by = $2, cancel_reason = $3, cancel_fee_cents = $4, refund_due_cents = $5,
              needs_check = false, staff_changed_at = now(), updated_at = clock_timestamp() where id = $1`, [id, actor.email, reason, card ? out.feeCents : null, card ? out.owedCents : null]);
    await closePaymentTask(client, partyTaskKey(id));
    const left = await leaveTime(client, from, oldTime, actor.email);
    const kept = `${money(out.feeCents)} is kept`;
    const said = !card ? 'It was not paid in the CRM.' : back.waitingCents ? `${kept}. ${savedWords(back)}A refund of ${money(back.waitingCents)} was not finished yet.${out.refundCents ? ` ${money(out.refundCents)} more still goes back.` : ''}`
      : back.cents ? `${kept}. ${backWords(back, out.refundCents)}` : `${kept} and ${money(out.refundCents)} is to be refunded.`;
    await auditParty(client, id, party.location_id, actor.email, 'party_canceled', `Canceled: ${reason}. ${said}${left.note ? ` ${left.note}` : ''}`,
      { slotId: from.id, paidCents: out.paidCents, feeCents: out.feeCents, wentBackCents: out.wentBackCents, waitingCents: back.waitingCents, refundCents: out.refundCents, byRule: fee === null });
    return { ...out, back, card, oldTimeNote: left.note };
  });
  const paymentRef = math.card ? await paymentOf(pool, seen) : null;
  const waits = math.back.waitingCents > 0;
  const refund = !paymentRef || !math.refundCents ? { can: false, note: null } : waits ? { can: false, note: THE_REST } : await mayRefund(pool, env, actor);
  const already = math.wentBackCents ? `${money(math.wentBackCents)} was already given back. ` : '';
  const text = !math.card ? ELSEWHERE : waits ? `The party is canceled. ${backWords(math.back, math.refundCents)}` : math.refundCents ? `The party is canceled. ${already}${money(math.refundCents)} still has to be refunded. ${already ? 'That part has not moved yet.' : 'No money has moved yet.'}`
    : already ? `The party is canceled. ${already}Nothing more is owed.` : 'The party is canceled. Nothing goes back.';
  return {
    status: 200,
    body: {
      booking: await partyView(pool, actor, id), refundCents: math.refundCents, wentBackCents: math.wentBackCents, paymentRef, canRefund: refund.can, refundNote: refund.note,
      oldTimeNote: math.oldTimeNote, text: math.oldTimeNote ? `${text} ${math.oldTimeNote}` : text,
    },
  };
}

const partyFull = (room: number) => refuse(409, 'party_full', room ? `There is room for ${room} more ${room === 1 ? 'child' : 'children'}. Nothing was saved.` : 'The guest list is full. Nothing was saved.');

async function saveGuest(input: Input, id: string, guestId: string | null): Promise<Answer> {
  const { actor, body, pool } = input;
  await myParty(pool, actor, id);
  await withTx(pool, async client => {
    const party = (await lockParty(client, 'id', id))!;
    assertBooked(party);
    const guests = await partyGuests(client, id);
    const old = guestId ? guests.find(guest => guest.id === guestId) : null;
    if (guestId && !old) throw refuse(404, 'not_found', 'That guest was not found.');
    if (old && body.remove === true && body.wholeAnswer === true && old.submit_key_hash) {
      // Everybody somebody sent together, and the key they could change it with. What GymDesk listed is as it was.
      const all = sameAnswer(old, guests);
      await client.query(`update party_rsvps set submit_key_hash = null, guest_token_hash = encode(sha256(convert_to(id::text || ':taken off', 'UTF8')), 'hex') where booking_id = $1 and submit_key_hash = $2`, [id, old.submit_key_hash]);
      for (const guest of all) {
        if (guest.listed_as) await client.query(GIVE_BACK, [guest.id]);
        else await client.query(`update party_rsvps set status = 'cancelled', staff_changed_at = now() where id = $1`, [guest.id]);
      }
      const back = all.filter(guest => guest.listed_as).length;
      await auditParty(client, id, party.location_id, actor.email, 'party_guest_removed', `Took the whole answer off the guest list: ${all.map(fullName).join(', ')}.${back ? ` ${back} that GymDesk listed ${back === 1 ? 'is' : 'are'} as GymDesk had ${back === 1 ? 'it' : 'them'}.` : ''}`, { guestIds: all.map(guest => guest.id) });
      return;
    }
    if (old && body.remove === true) {
      await client.query(`update party_rsvps set status = 'cancelled', staff_changed_at = now() where id = $1`, [old.id]);
      await auditParty(client, id, party.location_id, actor.email, 'party_guest_removed', `Took ${old.child_first} off the guest list.`, { guestId: old.id });
      return;
    }
    const kid = readChildName(body, 'the child');
    // A guest from GymDesk may have no age.
    const age = body.age == null || body.age === '' ? '' : Number(body.age);
    if (age === '' ? old?.child_age !== '' : !Number.isInteger(age) || age < 0 || age > 17) throw refuse(400, 'bad_child', `Enter the age of ${kid.first}.`);
    const toddler = isToddler(age);
    const others = countChildren(party, guests.filter(guest => guest !== old));
    // A birthday child is counted with or without a row.
    if (!toddler && !old?.is_birthday_child && others + 1 > MAX_CHILDREN) throw partyFull(spotsLeft(others));
    const parentEmail = body.parentEmail ? cleanEmail(body.parentEmail) : '';
    const deskNote = readWords(body.deskNote, 1200, 'The note');
    // The same words stay about the child they were written for. New words are about this child, unless the desk says they are not.
    const name = `${kid.first} ${kid.last}`.trim();
    const before = old?.desk_note ? String(old.desk_note_for || '').trim() || `${old.child_first} ${old.child_last}`.trim() : '';
    const keeps = !!before && body.deskNoteAbout !== 'child' && (body.deskNoteAbout === 'before' || deskNote === String(old!.desk_note).trim());
    const values = [kid.first, kid.last, String(age), cleanName(body.parentName, 'The name of the parent'), parentEmail, body.parentPhone ? readPhone(body.parentPhone) : null,
      deskNote, toddler ? 'toddler' : 'participant', !toddler, !deskNote ? '' : keeps ? before : name];
    if (old) {
      // Another child is on this line now, so what was signed for the first one does not count.
      const renamed = `${old.child_first} ${old.child_last}`.toLowerCase() !== `${kid.first} ${kid.last}`.toLowerCase();
      await client.query(
        `update party_rsvps set child_first = $2, child_last = $3, child_age = $4, parent_name = $5, parent_email = $6, parent_phone = $7, desk_note = $8, participant_role = $9,
                counts_toward_cap = $10, desk_note_for = $11, status = 'rsvp', staff_changed_at = now()${renamed ? `, waiver_accepted = false, waiver_signed_at = null, waiver_signer_name = '', waiver_version = null, waiver_text_hash = null` : ''}
          where id = $1`, [old.id, ...values]);
    } else {
      await client.query(
        `insert into party_rsvps (booking_id, guest_token_hash, child_first, child_last, child_age, parent_name, parent_email, parent_phone, desk_note, participant_role, counts_toward_cap, desk_note_for,
                                  status, waiver_document_code, staff_changed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'rsvp', 'birthday_waiver_guest', now())`, [id, sha256(`${id}:${randomBytes(24).toString('hex')}:0`), ...values]);
    }
    await auditParty(client, id, party.location_id, actor.email, old ? 'party_guest_changed' : 'party_guest_added', `${old ? 'Changed' : 'Added'} ${kid.first} on the guest list.`, { guestId: old?.id ?? null });
  });
  return { status: 200, body: await partyView(pool, actor, id) };
}

/** A paid order whose time was gone gets a time, and becomes a party. */
async function giveTime(input: Input, orderId: string): Promise<Answer> {
  const { actor, body, pool } = input;
  const found = isUuid(orderId) ? (await pool.query(`select location_id, claim_key from party_orders where id = $1`, [orderId])).rows[0] : null;
  if (!found || !canSeeLocation(actor, found.location_id)) throw refuse(404, 'not_found', 'That payment was not found.');
  const target = await mySlot(pool, actor, body.slotId);
  if (target.locationId !== found.location_id) throw refuse(409, 'other_location', 'Choose a time at the location that was paid.');
  const id = await withTx(pool, async client => {
    const order = orderOf((await client.query(`select o.*, to_char(o.created_at, 'YYYY-MM-DD') as created_on from party_orders o where o.id = $1 for update of o`, [orderId])).rows[0]);
    if (!order.bookingId && order.status === 'paid' && await orderWentBack(client, order.id) >= order.totalCents) {
      throw refuse(409, 'refunded', 'This payment was given back, so there is nothing to book. Nothing was changed.');
    }
    if (!order.needsTime || order.bookingId) throw refuse(409, 'already_booked', 'This payment already has its party. Nothing was changed.');
    const slot = (await lockSlots(client, [target.id])).get(target.id);
    if (!isFree(slot)) throw refuse(409, 'slot_taken', 'That time is not open any more. Nothing was changed. Choose another time.');
    const made = await writeParty(client, { slot, host: hostOf(order), details: order.details, paid: 'card', order, by: actor.email });
    await client.query(`update party_orders set booking_id = $2, needs_time = false, updated_at = now() where id = $1`, [order.id, made]);
    await closePaymentTask(client as never, `party-paid-no-time:${order.id}`);
    await auditParty(client, made, slot.locationId, actor.email, 'party_booked', `Paid ${dollars(order.totalCents)} for ${partyWhen(order.quote.date, order.quote.time)}, which was gone. Staff gave it ${partyWhen(slot.date, slot.time)}.`, { orderId: order.id, slotId: slot.id });
    return made;
  });
  return { status: 200, body: await partyView(pool, actor, id) };
}

// ---------------------------------------------------------------------------
// The switch.
// ---------------------------------------------------------------------------

async function settingsView(input: Input, locationId: string): Promise<Answer> {
  const { pool, env, actor, deps = {} } = input;
  const settings = await partySettings(pool, locationId);
  const why = await whyNotOn(pool, env, locationId, deps.fetch);
  const fee = await loadMerchantFee(pool, merchantAccountFor(locationId).merchantLocationId);
  return {
    status: 200,
    body: {
      locationId, bookingOn: settings.bookingOn, minDaysOnline: settings.minDaysOnline, lateFeeCents: settings.lateFeeCents, cancelFeeCents: settings.cancelFeeCents, fullRefundDays: settings.fullRefundDays,
      priceCents: (await partyPrice(pool, locationId))?.cents ?? null, cardFee: { percentBps: fee.cardFeeBps, fixedCents: fee.cardFeeFixedCents ?? 0, passThrough: fee.passThrough },
      waiverVersion: settings.waiver?.version ?? null, waiverText: settings.waiver?.text ?? null, openTimes: await openTimeCount(pool, locationId), canTurnOn: !why, whyNot: why?.message ?? null, canChange: isOwnerActor(actor),
    },
  };
}

async function saveSettings(input: Input, locationId: string): Promise<Answer> {
  const { pool, env, actor, body, deps = {} } = input;
  if ('bookingOn' in body && typeof body.bookingOn !== 'boolean') throw refuse(400, 'bad_switch', 'Turn booking on or off.');
  if ('waiverText' in body && body.waiverText != null && typeof body.waiverText !== 'string') throw refuse(400, 'bad_waiver', 'Paste the words of the waiver.');
  if (body.bookingOn === true) {
    const why = await whyNotOn(pool, env, locationId, deps.fetch);
    if (why) throw why;
  }
  await withTx(pool, async client => {
    await lockLocation(client, locationId);
    const before = await partySettings(client, locationId);
    await client.query(`insert into party_settings (location_id, updated_by) values ($1, $2) on conflict (location_id) do nothing`, [locationId, actor.email]);
    if (typeof body.bookingOn === 'boolean' && body.bookingOn !== before.bookingOn) {
      await client.query(`update party_settings set booking_on = $2, updated_by = $3, updated_at = now() where location_id = $1`, [locationId, body.bookingOn, actor.email]);
      await auditParty(client, null, locationId, actor.email, body.bookingOn ? 'party_booking_on' : 'party_booking_off', `Turned booking on the website ${body.bookingOn ? 'on' : 'off'}.`, {}, 'party_settings');
    }
    if ('waiverText' in body) {
      // Kept exactly as pasted. The words in force are in the history, so what was signed can always be read.
      const text = typeof body.waiverText === 'string' && body.waiverText.trim() ? body.waiverText : null;
      if (text && text.length > 40_000) throw refuse(400, 'bad_waiver', 'That waiver is too long.');
      if (text !== (before.waiver?.text ?? null)) {
        const version = text ? (await client.query(
          `select to_char(now() at time zone 'America/Chicago', 'YYYY-MM-DD') || '-' || (1 + (select count(*) from audit_log where entity_type = 'party_settings' and action = 'party_waiver_saved' and location_id = $1
              and (at at time zone 'America/Chicago')::date = (now() at time zone 'America/Chicago')::date)) as version`, [locationId])).rows[0].version : null;
        await client.query(`update party_settings set waiver_text = $2, waiver_version = $3, updated_by = $4, updated_at = now() where location_id = $1`, [locationId, text, version, actor.email]);
        await auditParty(client, null, locationId, actor.email, 'party_waiver_saved', text ? `Saved waiver ${version}.` : 'Took the waiver away.', { version, waiverText: text }, 'party_settings');
      }
    }
  });
  return settingsView(input, locationId);
}

// ---------------------------------------------------------------------------
// Paths.
// ---------------------------------------------------------------------------

/** Paths the screens before this one used. A cached page is told to reload. */
const OLD = new Set(['roster', 'waivers', 'change-requests', 'rsvp', 'staff', 'child-name']);
const refresh = (): Answer => ({ status: 410, body: { error: { code: 'moved', message: 'Refresh the page to use the new party screen.' } } });

/** Null for GET /v1/parties and GET /v1/parties/bookings, which older pages still read. */
export async function handlePartyStaff(input: Input): Promise<Answer | null> {
  const { method, parts, search, body, pool, env, actor, deps = {} } = input;
  const [what, id, sub, last] = parts.slice(2);
  if (!what || (what === 'bookings' && !id && method === 'GET')) return null;
  assertStaff(actor);
  if (OLD.has(what)) return refresh();
  const path = `${method} ${what}`;
  const depth = parts.length - 2;
  if (path === 'GET board' && depth === 1) return board(pool, env, actor, search);

  if (what === 'times' && method === 'POST') {
    if (depth === 1 || (id === 'weekly' && depth === 2)) {
      const locationId = mine(actor, body.locationId);
      needManager(actor);
      if (depth === 1) {
        const slot = await withTx(pool, async client => {
          const made = await addTime(client, { locationId, date: body.date, time: body.time, by: actor.email });
          await auditParty(client, made.id, locationId, actor.email, 'party_time_added', `Added ${partyWhen(made.date, made.time)}.`, {}, 'party_slot');
          return made;
        });
        return { status: 201, body: { slotId: slot.id } };
      }
      const preview = body.preview !== false;
      return withTx(pool, async client => {
        const out = await addWeekly(client, { locationId, weekday: body.weekday, time: body.time, from: body.from, to: body.to, preview, by: actor.email });
        if (!preview && out.added) await auditParty(client, null, locationId, actor.email, 'party_times_added', `Added ${out.added} weekly times.`, { weekday: body.weekday, time: body.time, from: body.from, to: body.to, added: out.added }, 'party_slot');
        return { status: 200, body: { ...out } };
      });
    }
    if (depth === 3 && (sub === 'close' || sub === 'open')) {
      const slot = await mySlot(pool, actor, id);
      needManager(actor);
      const now = await withTx(pool, async client => {
        const done = sub === 'close' ? await closeTime(client, slot.id, body.note, actor.email) : await openTime(client, slot.id, slot.locationId, actor.email);
        await auditParty(client, slot.id, slot.locationId, actor.email, sub === 'close' ? 'party_time_closed' : 'party_time_opened', `${sub === 'close' ? 'Closed' : 'Opened'} ${partyWhen(slot.date, slot.time)}.`, { before: slot.reason || slot.status, note: done.note }, 'party_slot');
        return done;
      });
      return { status: 200, body: { slotId: now.id, state: now.status === 'open' ? 'open' : 'closed', note: now.note } };
    }
  }

  if (path === 'GET pay-config' && depth === 1) {
    const locationId = mine(actor, search.get('locationId'));
    needDesk(actor);
    assertSwitch(actor, 'pos');
    needPayments(actor, locationId);
    return { status: 200, body: { ...await partyCardForm(pool, env, locationId, deps.fetch) } };
  }
  if (path === 'POST quote' && depth === 1) {
    const slot = await mySlot(pool, actor, body.slotId);
    needDesk(actor);
    return sayNothingCharged(async () => {
      const waive = readWaive(actor, body);
      if (!isFree(slot)) throw slotTaken();
      const price = await partyPrice(pool, slot.locationId);
      if (!price) throw noPrice();
      return { status: 200, body: { ...await quoteParty(pool, slot, await partySettings(pool, slot.locationId), price, waive) } };
    });
  }

  // A parent whose payment did not go through (party-unfinished.ts). Somebody called, so the row goes.
  if (method === 'POST' && what === 'unfinished' && depth === 3 && sub === 'called') {
    const locationId = await unfinishedPlace(pool, id);
    if (!locationId || !canSeeLocation(actor, locationId)) throw refuse(404, 'not_found', 'Not found.');
    needDesk(actor);
    await unfinishedCalled(pool, id, actor.email);
    return { status: 200, body: { ok: true } };
  }

  if (what === 'orders') {
    if (method === 'GET' && depth === 2) {
      needDesk(actor);
      const order = await readPartyOrder(pool, partyClaimKey(id));
      if (!order || !canSeeLocation(actor, order.locationId)) throw refuse(404, 'not_found', `There is no such payment. ${NOTHING}`);
      needPayments(actor, order.locationId);
      return deskAnswer(pool, order, deps);
    }
    if (method === 'POST' && depth === 3 && sub === 'time') {
      needManager(actor);
      return giveTime(input, id);
    }
  }

  if (what === 'settings' && depth === 2 && (method === 'GET' || method === 'PUT')) {
    const locationId = mine(actor, id);
    if (method === 'PUT') needOwner(actor);
    else needManager(actor);
    return method === 'PUT' ? saveSettings(input, locationId) : settingsView(input, locationId);
  }

  if (what === 'bookings') {
    if (method === 'POST' && depth === 1) {
      needDesk(actor);
      return sayNothingCharged(() => book(input));
    }
    // The screens before this one named a party by its key and not by its id.
    if (depth > 2 && !isUuid(id)) return refresh();
    if (method === 'GET' && depth === 2) {
      await myParty(pool, actor, id);
      return { status: 200, body: await partyView(pool, actor, id) };
    }
    // Instructors host parties. The checklist is theirs, even though other party writes stay at the desk.
    if (parts[4] === 'checklist') {
      return handlePartyChecklist({ method, parts, body, pool, actor });
    }
    if (depth >= 2 && (method === 'POST' || method === 'PATCH')) {
      await myParty(pool, actor, id);
      needDesk(actor);
      if (method === 'PATCH' && depth === 2) return editParty(input, id);
      if (method === 'POST' && depth === 3 && (sub === 'move' || sub === 'cancel')) {
        needManager(actor);
        return sub === 'move' ? moveParty(input, id) : cancelParty(input, id);
      }
      if (method === 'POST' && depth === 3 && sub === 'guests') return saveGuest(input, id, null);
      if (method === 'PATCH' && depth === 4 && sub === 'guests') return saveGuest(input, id, last);
      if (depth === 3 && (sub === 'refund' || sub === 'staff' || sub === 'child-name')) return refresh();
    }
  }
  throw refuse(404, 'not_found', 'Not found.');
}
