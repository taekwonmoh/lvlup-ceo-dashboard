/**
 * The booking email: who is signed up for what, when and where, what was paid, the waiver step, and
 * the private page of the family. One for each payment, to the person who paid. Go Ninja only.
 *
 * Off until an owner turns it on for the location (gn_settings.book_email_on, migration 225). It goes
 * through the same outbox as the receipts (transactional.ts), so one payment never sends two, also when
 * two requests ask at once. The card receipt is another email and is not touched here.
 *
 * It is sent right after the payment. What was paid for while nobody waited for the answer, or could not
 * be sent, is tried once more by the morning job (gn-orders.ts, sendLateCampEmails). Never throws: the
 * payment is done and the children are on the lists already.
 */
import type { Db } from './gn-access.ts';
import type { CampOrder, Place } from './gn-orders.ts';
import { familyLink } from './gn-places.ts';
import { bookSettings, hasCredits, refundRules, timeWords, type BookSettings } from './gn-prices.ts';
import { isWeekly, KIND_NAMES, KINDS, tidy, whenWords, type GnLocation, type Kind } from './gn-words.ts';
import { clock, PARTY_EMAIL, PARTY_TEXT, partyPlace } from './party-words.ts';
import { accountEmailDeps, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask, closePaymentTask } from './payment-tasks.ts';
import { sendCampBooked } from './transactional.ts';

/** What is written on the payment. See the comment in migration 225. */
export type BookEmail = 'sent' | 'off' | 'no_email' | 'bounced' | 'not_sent' | 'nothing';

type Date = { kind: Kind; name: string; when: string; from: string; to: string; start: string | null; end: string | null };
/** Everything the email says. `waiver`: to sign on the private page, to sign at the desk, or both done. */
export type Booked = {
  locationId: GnLocation; buyerName: string; children: { first: string; waiver: 'needed' | 'at_desk' | 'signed'; dates: Date[] }[];
  totalCents: number; wentBackCents: number; paidWith: string; invoiceNumber: string; link: string; refundDays: number; withoutSpot: string[];
};

const money = (cents: number) => `$${(cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
/** "Riley", "Riley and Sam", "Riley, Sam and Kai" */
const list = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const dayLong = (on: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(on + 'T12:00:00Z'));
const once = (names: string[]) => [...new Set(names)];

/** The words, for the family and for the owner who reads them before turning this on. */
export function bookedWords(booked: Booked): { subject: string; text: string } {
  const place = partyPlace(booked.locationId), { children } = booked, names = list(once(children.map(child => tidy(child.first)))), are = children.length > 1 ? 'are' : 'is';
  const dates = children.flatMap(child => child.dates), same = once(dates.map(date => date.name)), first = [...dates].sort((a, b) => a.from.localeCompare(b.from) || String(a.start).localeCompare(String(b.start)))[0];
  const toSign = children.filter(child => child.waiver === 'needed'), atDesk = children.filter(child => child.waiver === 'at_desk');
  const kinds = KINDS.filter(kind => dates.some(date => date.kind === kind)), rules = refundRules(kinds, booked.refundDays);
  // A weekly class has a first class, not a first day. With a camp in the same payment it stays "day".
  const firstWord = dates.every(date => isWeekly(date.kind)) ? 'class' : 'day', moveWord = firstWord === 'class' ? 'class' : 'date';
  const line = (date: Date) => `- ${tidy(date.name)}: ${date.when}${timeWords(date.start, date.end) ? `, ${timeWords(date.start, date.end)}` : ''}${tidy(date.name).toLowerCase().includes(KIND_NAMES[date.kind].toLowerCase()) ? '' : ` (${KIND_NAMES[date.kind]})`}`;
  const text = [
    `Hi ${tidy(booked.buyerName).split(' ')[0] || 'there'},`,
    '',
    `Thank you. ${names} ${are} signed up at ${place.placeName}.`,
    '',
    ...children.flatMap(child => [`${tidy(child.first)}:`, ...child.dates.map(line), '']),
    `The first ${isWeekly(first.kind) ? 'class' : 'day'} is ${dayLong(first.from)}${first.start ? ` at ${clock(first.start)}` : ''}.`,
    `Where: ${place.placeName}, ${place.address}`,
    `Paid: ${money(booked.totalCents)} with ${booked.paidWith}. Payment number ${booked.invoiceNumber}.${booked.wentBackCents ? ` ${money(booked.wentBackCents)} was given back since.` : ''}`,
    ...(booked.withoutSpot.length ? ['', `One more thing: there is no spot left for ${list(booked.withoutSpot)}. We will write to you to choose another ${moveWord} or give that money back.`] : []),
    '',
    ...(toSign.length ? [`Before the first ${firstWord}, please sign the waiver for ${list(once(toSign.map(child => tidy(child.first))))} on your private page:`]
      : [`${atDesk.length ? `A parent signs the waiver for ${list(once(atDesk.map(child => tidy(child.first))))} at the front desk ${firstWord === 'class' ? 'at the first class' : 'on the first day'}.` : 'The waiver is signed.'} This is your private page:`]),
    booked.link,
    '',
    `On that page you can also check allergies and who may pick up, and ask to move to another ${moveWord}.${kinds.some(hasCredits) ? ' A free credit, if you get one, is there too.' : ''} Please keep the link to yourself. Whoever has it can see this booking.`,
    '',
    'Changed plans?',
    ...rules.map(rule => (rules.length > 1 ? `${rule.name}: ${rule.words}` : rule.words)),
    '',
    `To change something, reply to this email or text ${PARTY_TEXT}.`,
    '',
    'Go Ninja',
  ].join('\n');
  return { subject: `${names} ${are} signed up for ${same.length === 1 ? tidy(same[0]) : list(kinds.map(kind => KIND_NAMES[kind]))}`, text };
}

/** Invented people, with the rule and the waiver step of this location. The owner reads it before turning it on. */
export function sampleBooked(settings: BookSettings): { subject: string; text: string } {
  const week = (n: number, from: string, to: string, when: string): Date => ({ kind: 'summer_week', name: `Summer Camp Week ${n}`, when, from, to, start: '07:45', end: '16:30' });
  return bookedWords({
    locationId: settings.locationId, buyerName: 'Jordan Sample', children: [{ first: 'Riley', waiver: settings.waiver ? 'needed' : 'at_desk', dates: [week(3, '2027-06-28', '2027-07-02', 'Jun 28 to Jul 2, 2027')] }],
    totalCents: 12_345, wentBackCents: 0, paidWith: 'Visa ending in 1111', invoiceNumber: 'cmp-example', link: familyLink('example'), refundDays: settings.refundDays, withoutSpot: [],
  });
}

/** Whether the switch is on, and what is written on this payment. Before migration 225 there is no switch, so nothing is sent. */
async function readSwitch(db: Db, order: CampOrder): Promise<{ ready: boolean; on: boolean; was: string | null }> {
  const row = (await db.query(
    `select to_jsonb(o) ? 'book_email' as ready, to_jsonb(o)->>'book_email' as was,
            coalesce((select (to_jsonb(s)->>'book_email_on')::boolean from gn_settings s where s.location_id = o.location_id), false) as is_on
       from gn_orders o where o.id = $1`, [order.id])).rows[0];
  return { ready: row?.ready === true, on: row?.is_on === true, was: row?.was ?? null };
}

const TASK = (order: CampOrder) => `camp-email-not-sent:${order.id}`;

/**
 * Email the booking of a payment that went through. `last` is the morning job: nobody tries again after
 * it, so what it could not send is written down and the desk gets a note. Null: tried again later.
 */
export async function emailCampBooked(db: Queryable, followUp: FollowUpDeps | undefined, order: CampOrder, places: Place[], last = false): Promise<BookEmail | null> {
  try {
    const { ready, on, was } = await readSwitch(db, order);
    if (!ready || order.status !== 'paid') return null;
    if (was) return was as BookEmail;
    const save = async (what: BookEmail) => { await db.query(`update gn_orders set book_email = $2 where id = $1 and book_email is distinct from 'sent'`, [order.id, what]); return what; };
    // Turning it on later is for what is booked from then on.
    if (!on || followUp?.env?.EMAIL_DELIVERY_ENABLED !== '1') return await save('off');
    if (order.buyer.email.trim().toLowerCase() === PARTY_EMAIL) return await save('no_email');
    const there = places.filter(place => place.status === 'on'), call = places.filter(place => place.status === 'call');
    // Paid, and no date was free. The desk is asked to give one, and then there is something to say.
    if (!there.length) return call.length ? null : await save('nothing');
    const settings = await bookSettings(db, order.locationId);
    const signed = new Map((await db.query(`select id::text as id, waiver_signed_at is not null as signed from gn_order_kids where order_id = $1`, [order.id])).rows.map(row => [String(row.id), row.signed === true]));
    const dateOf = ({ session }: Place): Date => ({ kind: session.kind, name: session.name, when: whenWords(session), from: session.from, to: session.to, start: session.days[0]?.start ?? null, end: session.days[0]?.end ?? null });
    const { subject, text } = bookedWords({
      locationId: order.locationId, buyerName: order.buyer.name, totalCents: order.totalCents, wentBackCents: places.reduce((sum, place) => sum + place.wentBackCents, 0),
      paidWith: order.methodLabel || 'card', invoiceNumber: order.invoiceNumber, link: familyLink(order.familyCode), refundDays: settings.refundDays,
      children: once(there.map(place => place.orderKidId)).map(id => {
        const mine = there.filter(place => place.orderKidId === id);
        return { first: mine[0].first, waiver: signed.get(id) ? 'signed' as const : settings.waiver ? 'needed' as const : 'at_desk' as const, dates: mine.map(dateOf) };
      }),
      withoutSpot: call.map(place => `${tidy(place.first)} on ${tidy(place.session.name)}`),
    });
    const { status } = await sendCampBooked(accountEmailDeps(followUp!, db), { email: order.buyer.email, locationId: order.locationId, invoiceNumber: order.invoiceNumber, idempotencyKey: `camp-booked:${order.id}`, subject, text });
    if (status === 'sent' || status === 'duplicate') { await closePaymentTask(db, TASK(order)); return await save('sent'); }
    if (status === 'disabled') return await save('off');
    // Another request is sending it now, or the morning job tries it once more with the same key.
    if (status === 'sending' || !last) return null;
    await addPaymentTask(db, {
      key: TASK(order), locationId: order.locationId, memberId: null, invoiceNumber: order.invoiceNumber, title: 'A camp booking email could not be sent',
      body: `${tidy(order.buyer.name)} paid for ${list(once(there.map(place => tidy(place.first))))}. ${status === 'suppressed' ? 'The email address does not work.' : 'The email may not have gone out.'} Open the child on the list, copy the private page of the family, and text it to them.`,
    });
    return await save(status === 'suppressed' ? 'bounced' : 'not_sent');
  } catch (err) {
    console.error(JSON.stringify({ event: 'camp_book_email_failed', orderId: order.id, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    return null;
  }
}
