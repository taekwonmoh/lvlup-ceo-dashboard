/**
 * The three emails of Go Ninja After School, and the words staff copy when emails are off.
 *
 *   wait     the family is on the waitlist
 *   offer    a spot is held for them, with their private link
 *   joined   they signed up on the website
 *
 * Off until an owner turns "Emails to families" on, and the CRM's own email switch stays above it.
 * Each one goes through the same outbox as the receipts (transactional.ts), so a second press never
 * sends a second email. Nothing here throws: the family's place or spot is saved already.
 *
 * Anybody can type any name and any email on the website. So no subject has a typed name in it.
 */
import type { Db } from './gn-access.ts';
import { AFTER_SCHOOL_AT, tidy } from './gn-words.ts';
import { dollars, PARTY_EMAIL, PARTY_PHONE, PARTY_TEXT } from './party-words.ts';
import { accountEmailDeps, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { sendAfterSchool } from './transactional.ts';

export const JOIN_PAGE = 'https://goninja.net/after-school-join';
/** After the #, so no server ever writes the code down. */
export const joinLink = (code: string) => `${JOIN_PAGE}#${code}`;
export const QUESTIONS = `Questions? Text ${PARTY_TEXT}, call ${PARTY_PHONE}, or email ${PARTY_EMAIL}.`;
const PLACE = 'After School at Go Ninja Waunakee';
export const HOURS = 'After School is 2:45 to 5:45 PM on school days.';

export type EmailState = 'sent' | 'off' | 'no_email' | 'not_sent';
export type Written = { subject: string; text: string };

/** "Tuesday, January 26" */
export const longDay = (day: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(day + 'T12:00:00Z'));
/** "June 8, 2027" */
export const yearDay = (day: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(day + 'T12:00:00Z'));
/** "Thursday, January 14 at 4:30 PM", on the clock in Waunakee. */
export function momentWords(at: Date): string {
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', ...options }).format(at).replace(/\u202f/g, ' ');
  return `${part({ weekday: 'long', month: 'long', day: 'numeric' })} at ${part({ hour: 'numeric', minute: '2-digit' })}`;
}
const hello = (parentName: string) => `Hi ${tidy(parentName).split(' ')[0] || 'there'},`;
const hoursWords = (hours: number) => (hours === 1 ? '1 hour' : `${hours} hours`);
/** "$129 a week plus the card fee" */
const weekWords = (weeklyCents: number, fee: boolean) => `${dollars(weeklyCents)} a week${fee ? ' plus the card fee' : ''}`;
const whole = (lines: Array<string | null>): string => [...lines.filter(line => line !== null), '', QUESTIONS, '', 'Go Ninja'].join('\n');

export function waitWords(row: { first: string; parentName: string; offerHours: number }): Written {
  const first = tidy(row.first);
  return {
    subject: 'You are on the After School waitlist',
    text: whole([
      hello(row.parentName), '',
      `${first} is on the waitlist for ${PLACE}. Nothing was charged.`, '',
      `We go in the order families asked. When a spot opens for ${first}, we will send you a private link. You will have ${hoursWords(row.offerHours)} to join.`, '',
      `Plans changed? Tell us and we will take ${first} off the list.`,
    ]),
  };
}

export type OfferWords = { first: string; parentName: string; until: Date; link: string; weeklyCents: number; signupCents: number; hasFee: boolean };
export function offerWords(row: OfferWords): Written {
  const first = tidy(row.first);
  return {
    subject: 'A spot is open in After School',
    text: whole([
      hello(row.parentName), '',
      `A spot opened in ${PLACE}, and it is being held for ${first} until ${momentWords(row.until)}.`, '',
      'Join After School here:', row.link, '',
      `You will sign the waiver and save a card. Nothing is charged when you join. It is ${weekWords(row.weeklyCents, row.hasFee)}, on Tuesdays.${row.signupCents ? ` The first payment also has the one-time ${dollars(row.signupCents)} signup fee.` : ''}`, '',
      'This link is only for your family. If you do not join by then, we may offer the spot to another family.',
    ]),
  };
}
/** For a text or an email staff send themselves. */
export const copyWords = (row: Pick<OfferWords, 'first' | 'parentName' | 'until' | 'link'>): string =>
  `${hello(row.parentName)} a spot opened for ${tidy(row.first)} in ${PLACE}. It is held until ${momentWords(row.until)}. Join here: ${row.link}`;

export type JoinedWords = { first: string; parentName: string; startsOn: string; firstBillOn: string; lastBillOn: string; weeklyCents: number; signupCents: number; hasFee: boolean; card: string };
export function joinedWords(row: JoinedWords): Written {
  const first = tidy(row.first), plus = row.hasFee ? ' plus the card fee' : '';
  return {
    subject: 'Your After School spot is saved',
    text: whole([
      hello(row.parentName), '',
      `${first}’s spot in ${PLACE} is saved.`, '',
      `First day: ${longDay(row.startsOn)}`,
      `First payment: ${longDay(row.firstBillOn)}. ${dollars(row.weeklyCents + row.signupCents)}${plus}${row.signupCents ? `: the first week (${dollars(row.weeklyCents)}) and the one-time signup fee (${dollars(row.signupCents)})` : ''}.`,
      row.firstBillOn < row.lastBillOn ? `After that: ${weekWords(row.weeklyCents, row.hasFee)}, every Tuesday. The last one is ${yearDay(row.lastBillOn)}.` : null,
      `Card: ${row.card}`, '',
      'Nothing was charged today. Our team checks your sign-up before the first day and will contact you if something needs fixing.', '',
      HOURS,
    ]),
  };
}

/** Send one, or say why not. `key` is the same for the same email, so it goes out once. */
export async function emailFamily(db: Db, followUp: FollowUpDeps | undefined, mail: { on: boolean; key: string; email: string | null; words: Written }): Promise<EmailState> {
  try {
    if (!mail.on || followUp?.env?.EMAIL_DELIVERY_ENABLED !== '1') return 'off';
    if (!mail.email || mail.email.trim().toLowerCase() === PARTY_EMAIL) return 'no_email';
    const { status } = await sendAfterSchool(accountEmailDeps(followUp, db as Queryable), { email: mail.email, locationId: AFTER_SCHOOL_AT, idempotencyKey: mail.key, ...mail.words });
    return status === 'sent' || status === 'duplicate' ? 'sent' : status === 'disabled' ? 'off' : 'not_sent';
  } catch (err) {
    console.error(JSON.stringify({ event: 'after_school_email_failed', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    return 'not_sent';
  }
}
