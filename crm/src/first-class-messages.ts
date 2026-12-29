/**
 * What a family gets about a free first class, word for word, and when.
 *
 * Every message has its own switch per school and all of them start off. A switch that is on is
 * not enough: only the wordings in APPROVED_WORDS go out, and that is checked at every send.
 * Sending goes through
 * the same door as every other notice (sendMemberNotice), so the log, stop words, suppressions,
 * quiet hours, and test mode apply. A text only ever goes to a parent who ticked the box.
 *
 * runFirstClassMessages() is the timed scan. It runs on the 5-minute timer and stops after one
 * query when no school has a timed message on.
 */
import { toE164 } from './automation-run.ts';
import { scheduledSendingOn } from './class-reminders.ts';
import { referralSetting } from './family-referrals.ts';
import { featureOn } from './feature-flags.ts';
import { chicagoToday, chicagoWhen } from './dates.ts';
import { isValidEmail } from './email-send.ts';
import { phone10 } from './ads-leads.ts';
import { ageNumber, firstClassSettings, FIRST_CLASS_PLACES, linkToken, notMigrated, type FirstClassEnv, type Typed } from './first-class.ts';
import { isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { noticeDepsFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { joinName, splitName } from './names.ts';
import { emailChannelEnabled, flushDeferred, inQuietHours, outboundIdempotencyKey, recipientKey, smsChannelEnabled, type OutboundDeps } from './outbound.ts';
import type { OutboundLog } from './outbound-log.ts';
import type { OutboundKind } from './outbound-templates.ts';
import { assertRateLimit } from './public-guard.ts';
import { isUuid, type Sql } from './query.ts';
import { unsubscribeSecret, unsubscribeToken } from './unsubscribe.ts';

export type FirstClassMessageEnv = NoticeEnv & FirstClassEnv & { CRM_PUBLIC_BASE_URL?: string };
export type Words = { subject: string; text: string };

export const MESSAGE_KEYS = ['confirm_email', 'confirm_text', 'reminder_email', 'reminder_text', 'changed', 'after_class', 'missed', 'unfinished'] as const;
export type MessageKey = typeof MESSAGE_KEYS[number];
/** These go out by themselves later, so they also need scheduled sending. */
export const TIMED_KEYS: readonly MessageKey[] = ['reminder_email', 'reminder_text', 'after_class', 'missed', 'unfinished'];
/** Follow-ups. These also wait for automation sending, and the email has a way to stop them. */
export const FOLLOW_UP_KEYS: readonly MessageKey[] = ['after_class', 'missed', 'unfinished'];

/** Each thing that can be sent, by channel. */
type Wording = 'confirm_email' | 'confirm_text' | 'reminder_email' | 'reminder_text' | 'changed_email' | 'changed_text' | 'after_class_email' | 'after_class_text' | 'missed_email' | 'missed_text' | 'unfinished_email' | 'unfinished_text' | 'noshow_day5_text';
type Version = 'child' | 'mini_tigers' | 'adult' | 'fitboxing' | 'several';

const VERSIONS: Version[] = ['child', 'mini_tigers', 'adult', 'fitboxing', 'several'];
const reviewed = (wording: Wording) => VERSIONS.map(version => `${wording}:${version}`);

/**
 * The wordings the owner read and said yes to on Dec 25, 2026. Existing live paths may still
 * send these while first_class_followups is off.
 */
export const APPROVED_WORDS = new Set<string>(['confirm_email:child', 'confirm_text:child', 'reminder_text:child', 'missed_text:child']);

/**
 * Wordings Mike approved on Dec 27, 2026, including the Fitboxing glove line and the day-5 text.
 * Existing live paths send these only when first_class_followups is on. The new journey sends
 * the follow-up ones only while that switch is on.
 */
export const FOLLOWUP_APPROVED_WORDS = new Set<string>([
  ...reviewed('confirm_email'), ...reviewed('confirm_text'),
  ...reviewed('reminder_email'), ...reviewed('reminder_text'),
  ...reviewed('changed_email'), ...reviewed('changed_text'),
  ...reviewed('after_class_email'), ...reviewed('after_class_text'),
  ...reviewed('missed_email'), ...reviewed('missed_text'),
  ...reviewed('unfinished_email'), ...reviewed('unfinished_text'),
  ...reviewed('noshow_day5_text'),
]);

/** Which version of a message these people would read. The texts are the same for every child. */
function versionOf(wording: Wording, people: Person[]): Version {
  if (people.length > 1) return 'several';
  const [one] = people;
  if (!one) return 'child';
  if (one.program === 'fitboxing') return 'fitboxing';
  if (one.adult || one.grown || one.program === 'adults') return 'adult';
  return one.program === 'mini_tigers' && wording.endsWith('_email') ? 'mini_tigers' : 'child';
}
const keyOf = (wording: Wording, people: Person[]) => `${wording}:${versionOf(wording, people)}`;
/** Live paths: the Dec 25 words, or a Dec 27 wording only while the follow-up switch is on. */
const approved = (wording: Wording, people: Person[], followupsOn = false): boolean => {
  const key = keyOf(wording, people);
  return APPROVED_WORDS.has(key) || (followupsOn && FOLLOWUP_APPROVED_WORDS.has(key));
};
/** True when the owner approved this wording for the new follow-up journey. */
export function wordingApproved(wording: string, people: Person[]): boolean {
  const key = keyOf(wording as Wording, people);
  return APPROVED_WORDS.has(key) || FOLLOWUP_APPROVED_WORDS.has(key);
}
async function followupsOn(db: Sql): Promise<boolean> {
  return featureOn(db, 'first_class_followups');
}

const SITE = 'https://lvlupma.com';
const VIDEO = `${SITE}/watch?v=120`;
const bookUrl = (school: FirstClassSchool) => `${SITE}/book?location=${FIRST_CLASS_PLACES[school].join}`;
const linkUrl = (token: string) => `${SITE}/my-class#t=${token}`;

export type Person = {
  school: FirstClassSchool; parent: string; first: string;
  /** The person who booked is the one taking the class. */
  adult: boolean;
  /** 18 or older, whoever booked. The child wording is not for them. */
  grown?: boolean;
  program: string | null; when: string; time: string; link: string;
};

const email = (subject: string, school: FirstClassSchool, lines: string[]): Words =>
  ({ subject, text: `${lines.join('\n\n')}\n\nLVLUP ${FIRST_CLASS_PLACES[school].name}\n${FIRST_CLASS_PLACES[school].address}` });
const place = (person: Person) => `LVLUP ${FIRST_CLASS_PLACES[person.school].name}`;
const whose = (person: Person, sentence = false) => (person.adult ? `${sentence ? 'Your' : 'your'}` : `${person.first}'s`);

/** `prize`: the older dice game. Its sentence is left out once family referral links are on, so two rewards are never promised for one friend. */
export function confirmEmail(people: Person[], prize = true): Words {
  const [one] = people;
  const where = `Where: ${FIRST_CLASS_PLACES[one.school].address}`;
  const bye = 'See you soon,\nTeam LVLUP';
  if (people.length > 1) {
    const names = people.map(person => (person.adult ? 'you' : person.first));
    const list = `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    return email(`${list.charAt(0).toUpperCase()}${list.slice(1)} are booked! Here's what to expect`, one.school, [
      `Hey ${one.parent},`,
      `You're all set for a free first class at ${place(one)}:`,
      people.map(person => `${person.adult ? 'You' : person.first}: ${person.when}\nChange or cancel: ${person.link}`).join('\n\n'),
      `Watch this 2-minute video before your first class: ${VIDEO}`,
      'Before you come:',
      [where, 'Wear comfortable athletic clothes. No uniform needed.', 'Bring a water bottle.', 'Arrive 10 minutes early so we can welcome you and introduce everyone to the instructor.'].join('\n'),
      'Something come up? Use the links above, or just reply to this email.',
      bye,
    ]);
  }
  const change = `Something come up? Change or cancel here: ${one.link} Or just reply to this email.`;
  if (one.program === 'fitboxing' || one.adult) {
    const box = one.program === 'fitboxing';
    return email(box ? "You're booked for Fitboxing! Here's what to expect" : "You're booked! Here's what to expect", one.school, [
      `Hey ${one.parent},`,
      `${one.adult ? "You're" : `${one.first} is`} all set for a free first class at ${place(one)}: ${one.when}.`,
      where,
      box
        ? "Wear clothes you can sweat in and bring water. We'll loan you gloves, or you can bring your own or purchase ours before class. Arrive 10 minutes early so we can welcome you."
        : 'Wear comfortable workout clothes and bring water. No uniform needed. Arrive 10 minutes early so we can welcome you.',
      change, bye,
    ]);
  }
  return email(`${one.first} is booked! Here's what to expect`, one.school, [
    `Hey ${one.parent},`,
    `${one.first} is all set for a free first class at ${place(one)}: ${one.when}.`,
    `Watch this 2-minute video before your first class: ${VIDEO}`,
    'Before you come:',
    [
      where, 'Wear comfortable athletic clothes. No uniform needed.', 'Bring a water bottle.',
      `Arrive 10 minutes early so we can welcome you and introduce ${one.first} to the instructor.`,
      one.program === 'mini_tigers'
        ? "It's normal for 3 and 4 year olds to need a minute. You're welcome to stay close the first class."
        : `Parents watch from the lobby, so ${one.first} can focus on the mat.`,
    ].join('\n'),
    `Bring a friend! Kids feel more comfortable trying something new with a buddy. Just reply with their name and we'll save them a spot.${prize ? ` If your friend enrolls, ${one.first} gets to play the LVLUP dice game for a referral prize, and everyone wins.` : ''}`,
    change, bye,
  ]);
}

export function confirmText(person: Person): string {
  return `${person.adult ? "You're" : `${person.first} is`} booked for a free class at ${place(person)}, ${person.when}! Arrive 10 min early, comfy clothes + water. Need a new time? ${person.link} or just reply. - Team LVLUP`;
}

export function reminderEmail(person: Person): Words {
  return email(`See you tomorrow at ${place(person)}`, person.school, [
    `Hey ${person.parent},`,
    `${whose(person, true)} free first class is tomorrow, ${person.when}, at ${FIRST_CLASS_PLACES[person.school].address}. Arrive 10 minutes early, in comfortable clothes, with a water bottle.`,
    `Can't make it? Pick another time: ${person.link}`,
    'Team LVLUP',
  ]);
}
export function reminderText(person: Person): string {
  return `Reminder: ${whose(person)} free class at ${place(person)} is tomorrow at ${person.time}. Arrive 10 min early. Need a new time? ${person.link} - Team LVLUP`;
}

export function changedEmail(person: Person): Words {
  return email(`New time for ${whose(person)} free class`, person.school, [
    `Hey ${person.parent},`,
    `${whose(person, true)} free first class at ${place(person)} is now ${person.when}.`,
    `Where: ${FIRST_CLASS_PLACES[person.school].address}`,
    `Need a different time? ${person.link}`,
    'Team LVLUP',
  ]);
}
export function changedText(person: Person): string {
  return `${whose(person, true)} free class at ${place(person)} is now ${person.when}. Need a different time? ${person.link} - Team LVLUP`;
}

export function canceledEmail(person: Person, bySchool: boolean): Words {
  return email(`${whose(person, true)} free class is canceled`, person.school, [
    `Hey ${person.parent},`,
    ...(bySchool
      ? [`We're sorry, we had to cancel the class on ${person.when}.`, `Pick a new time here: ${person.link}`]
      : [`${whose(person, true)} free class on ${person.when} is canceled. We'd still love to meet you. Pick a new time any time: ${bookUrl(person.school)}`]),
    'Team LVLUP',
  ]);
}
export function canceledText(person: Person, bySchool: boolean): string {
  return bySchool
    ? `We're sorry, we had to cancel ${whose(person)} free class at ${place(person)} on ${person.when}. Pick a new time here: ${person.link} - Team LVLUP`
    : `${whose(person, true)} free class at ${place(person)} on ${person.when} is canceled. Pick a new time any time: ${bookUrl(person.school)} - Team LVLUP`;
}

/** `creditCents` is the school's same-day intro credit, 0 when it is off. */
export function afterClassEmail(person: Person, creditCents: number): Words {
  const dollars = `$${(creditCents / 100).toLocaleString('en-US', { minimumFractionDigits: creditCents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
  return email(person.adult ? 'How do you feel?' : `Ask ${person.first} this tonight`, person.school, [
    `Hey ${person.parent},`,
    person.adult
      ? 'Thanks for coming in today. How do you feel? Tell us, just reply.'
      : `Thanks for bringing ${person.first} in today. Tonight, ask ${person.first}: "What was your favorite part?"`,
    ...(creditCents > 0 && person.program !== 'fitboxing'
      ? [`Enroll today for the Same-Day Enrollment Bonus: a free uniform plus a ${dollars} tuition credit on your first payment.`] : []),
    `Ready to join? ${SITE}/join-${FIRST_CLASS_PLACES[person.school].join}`,
    'Questions? Just reply.',
    'Team LVLUP',
  ]);
}
export function afterClassText(person: Person): string {
  return `Thanks for coming to ${place(person)} today, ${person.parent}! How did ${person.adult ? 'you' : person.first} like class? Just reply. - Team LVLUP`;
}

export function missedEmail(person: Person): Words {
  return email(person.adult ? 'We missed you' : `We missed ${person.first}`, person.school, [
    `Hey ${person.parent},`,
    `We missed ${person.adult ? 'you' : person.first} at class. No problem, life happens. Pick a new time here: ${bookUrl(person.school)} Or reply and we'll find one for you.`,
    'Team LVLUP',
  ]);
}
export function missedText(person: Person): string {
  return `We missed ${person.adult ? 'you' : person.first} at ${place(person)}. Want a new time? Just reply. - Team LVLUP`;
}

/** Day-5 no-show text. Approved on Dec 27, 2026. Sent only by the follow-up journey. */
export function noshowDay5Text(person: Person): string {
  return person.adult
    ? `Hi ${person.parent}, just checking in. If you still want to try a class, reply and we'll find a time that works. - Team LVLUP`
    : `Hi ${person.parent}, just checking in. If ${person.first} still wants to try a class, reply and we'll find a time that works. - Team LVLUP`;
}

export function unfinishedEmail(school: FirstClassSchool, parent: string): Words {
  return email('Still want to try a free class?', school, [
    `Hey ${parent},`,
    `That class filled up before you finished. There are more open times: ${bookUrl(school)} Or just reply and we'll book it for you.`,
    'Team LVLUP',
  ]);
}
export function unfinishedText(school: FirstClassSchool): string {
  return `Still want to try a free class at LVLUP ${FIRST_CLASS_PLACES[school].name}? Pick a time: ${bookUrl(school)} or just reply. - Team LVLUP`;
}

/** Every message as the owner reads it before turning it on. The same functions write the real ones. */
export function messageSamples(school: FirstClassSchool, creditCents: number): Array<{ key: MessageKey; name: string; when: string; samples: Array<{ about: string; subject?: string; text: string; approved: boolean }> }> {
  const kid: Person = { school, parent: 'Dana', first: 'Ava', adult: false, program: 'tigers', when: 'Tue, Jan 5 at 4:30 PM', time: '4:30 PM', link: '(their private link)' };
  const adult: Person = { ...kid, first: 'Dana', adult: true, program: 'beginners' };
  const mini: Person = { ...kid, program: 'mini_tigers' };
  const box: Person = { ...adult, program: 'fitboxing' };
  const two = [kid, { ...kid, first: 'Ben', when: 'Tue, Jan 5 at 5:15 PM' }];
  const mail = (about: string, wording: Wording, people: Person[], words: Words) => ({ about, ...words, approved: wordingApproved(wording, people) });
  const text = (about: string, wording: Wording, people: Person[], words: string) => ({ about, text: words, approved: wordingApproved(wording, people) });
  return [
    { key: 'confirm_email', name: 'Booking confirmation, email', when: 'Right after they book', samples: [
      mail('Child', 'confirm_email', [kid], confirmEmail([kid])), mail('Mini Tigers', 'confirm_email', [mini], confirmEmail([mini])), mail('Adult', 'confirm_email', [adult], confirmEmail([adult])),
      mail('Fitboxing', 'confirm_email', [box], confirmEmail([box])), mail('Two children', 'confirm_email', two, confirmEmail(two))] },
    { key: 'confirm_text', name: 'Booking confirmation, text', when: 'Right after they book', samples: [text('Child', 'confirm_text', [kid], confirmText(kid)), text('Adult', 'confirm_text', [adult], confirmText(adult))] },
    { key: 'reminder_email', name: 'Reminder, email', when: '10 AM the day before', samples: [mail('Child', 'reminder_email', [kid], reminderEmail(kid)), mail('Adult', 'reminder_email', [adult], reminderEmail(adult))] },
    { key: 'reminder_text', name: 'Reminder, text', when: '10 AM the day before', samples: [text('Child', 'reminder_text', [kid], reminderText(kid)), text('Adult', 'reminder_text', [adult], reminderText(adult))] },
    { key: 'changed', name: 'New time or canceled', when: 'When the class is moved or canceled', samples: [
      mail('New time, email', 'changed_email', [kid], changedEmail(kid)), text('New time, text', 'changed_text', [kid], changedText(kid)), mail('Canceled, email', 'changed_email', [kid], canceledEmail(kid, false)), text('Canceled, text', 'changed_text', [kid], canceledText(kid, false)),
      mail('We canceled the class, email', 'changed_email', [kid], canceledEmail(kid, true)), text('We canceled the class, text', 'changed_text', [kid], canceledText(kid, true))] },
    { key: 'after_class', name: 'After class', when: '30 minutes after a class they came to', samples: [
      mail('Child, email', 'after_class_email', [kid], afterClassEmail(kid, creditCents)), mail('Adult, email', 'after_class_email', [adult], afterClassEmail(adult, creditCents)), text('Text', 'after_class_text', [kid], afterClassText(kid))] },
    { key: 'missed', name: 'Did not come', when: '10 AM the next day', samples: [mail('Child, email', 'missed_email', [kid], missedEmail(kid)), text('Child, text', 'missed_text', [kid], missedText(kid))] },
    { key: 'unfinished', name: 'Started, did not book', when: '15 minutes after the time they picked was taken', samples: [mail('Email', 'unfinished_email', [], unfinishedEmail(school, 'Dana')), text('Text', 'unfinished_text', [], unfinishedText(school))] },
  ];
}

/** Messages with at least one wording the owner approved. The others cannot be turned on. */
export function approvedKeys(): MessageKey[] {
  return messageSamples('waunakee', 0).filter(item => item.samples.some(sample => sample.approved)).map(item => item.key);
}

/** What the log says instead of the words, which can hold a private link. A held text is also known by it. */
const NOTES = {
  confirm: 'Free class confirmation.', reminder: 'Free class reminder.', moved: 'Free class: new time.', canceled: 'Free class: canceled.',
  after: 'Free class: thank you.', missed: 'Free class: we missed you.', unfinished: 'Free class: still want to try?',
} as const;
const SWITCH: Record<string, MessageKey> = {
  [NOTES.confirm]: 'confirm_text', [NOTES.reminder]: 'reminder_text', [NOTES.moved]: 'changed', [NOTES.canceled]: 'changed', [NOTES.after]: 'after_class', [NOTES.missed]: 'missed', [NOTES.unfinished]: 'unfinished',
};

// --- sending ----------------------------------------------------------------------------

type Row = {
  id: string; school: FirstClassSchool; status: string; startsAt: string; endsAt: string; leadId: string;
  person: Person; email: string; phone: string | null;
};

const clock = (at: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(at).replace(/\u202f/g, ' ');
const same = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/** Who a message is about and goes to. `r` is the press it came from, if any. Read with whoToTell(). */
const WHO = `l.id as lead_id, l.child_name, l.child_age, l.first_name, l.guardian_name, l.guardian_first_name, l.email, l.phone, l.text_consent_at is not null as texts,
       r.typed, array_position(r.lead_ids, l.id) as typed_at`;
const selectFrom = (press: string) => `select b.id, b.status, s.location_id, s.starts_at, s.ends_at, s.trial_program, ${WHO}
  from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id left join first_class_requests r on r.id = ${press}`;
const SELECT = selectFrom('b.first_class_request_id');

/**
 * The names, email, and phone for a message. The names are the ones typed on this booking, never
 * the ones on an older lead: whoever typed a known phone number must not learn whose it is. A lead
 * this press added is that family's own, so what staff corrected on it counts. An email or phone
 * typed for a blank on an older lead is used for this booking only, until staff answer.
 */
function whoToTell(row: Record<string, any>): { parent: string; first: string; adult: boolean; grown: boolean; email: string; phone: string | null } {
  const typed = (row.typed || null) as Typed | null;
  const id = String(row.lead_id);
  const asTyped = typed?.parent && !typed.made?.includes(id) ? typed : null;
  const held = typed?.held?.includes(id) ? typed : null;
  const child = asTyped?.students?.[Number(row.typed_at) - 1];
  const guardian = asTyped ? joinName(asTyped.parent.first, asTyped.parent.last) : row.guardian_name;
  const whole = child ? joinName(child.first, child.last) : row.child_name;
  const own = String(row.phone || '').trim();
  const phone = row.texts && own ? own : held?.texts && (!own || phone10(own) === phone10(held.phone)) ? held.phone : null;
  return {
    parent: String((asTyped ? asTyped.parent.first : row.guardian_first_name || splitName(row.guardian_name).firstName) || 'there'),
    first: String(child?.first || row.first_name || splitName(row.child_name).firstName || 'Your child'),
    adult: (ageNumber(row.child_age) ?? 0) >= 18 && same(whole, guardian), grown: (ageNumber(row.child_age) ?? 0) >= 18,
    email: String(row.email || '').trim() || held?.email || '', phone: toE164(phone) || null,
  };
}

function rowOf(env: FirstClassMessageEnv, row: Record<string, any>): Row | null {
  if (!isFirstClassSchool(row.location_id)) return null;
  const at = new Date(row.starts_at);
  const { parent, first, adult, grown, email, phone } = whoToTell(row);
  return {
    id: String(row.id), school: row.location_id, status: String(row.status), startsAt: at.toISOString(), endsAt: new Date(row.ends_at).toISOString(), leadId: String(row.lead_id),
    person: {
      school: row.location_id, parent, first, program: row.trial_program ? String(row.trial_program) : null, when: chicagoWhen(at), time: clock(at), link: linkUrl(linkToken(env, String(row.id))), adult, grown,
    },
    email, phone,
  };
}

/** `press` is the request being answered. A family that books the same class again keeps the first booking, but reads the names typed now. */
async function rowsFor(db: Sql, env: FirstClassMessageEnv, ids: string[], press = ''): Promise<Row[]> {
  const rows = (await db.query(`${press ? selectFrom('$2::uuid') : SELECT} where b.id = any($1::uuid[]) and b.kind = 'trial'`, press ? [ids, press] : [ids])).rows.map(row => rowOf(env, row));
  return ids.map(id => rows.find(row => row?.id === id)).filter((row): row is Row => !!row);
}

export type Told = { email: boolean; text: boolean };

export function firstClassEmailFooter(env: FirstClassMessageEnv, to: string): string {
  return footer(env, to);
}

function footer(env: FirstClassMessageEnv, to: string): string {
  const base = String(env.CRM_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const token = base ? unsubscribeToken(unsubscribeSecret(env), to) : null;
  return token ? `\n\nStop these emails: ${base}/v1/unsubscribe?t=${encodeURIComponent(token)}` : '\n\nTo stop these emails, reply STOP.';
}

/** An address was only typed in, so it gets a few of these a day, however many bookings name it. */
const NOTICES_PER_DAY = 8;
async function hadEnough(db: Sql, channel: string, to: string): Promise<boolean> {
  try {
    await assertRateLimit(db, {}, { ip: recipientKey(to), endpoint: `first-class:told:${channel}`, limit: NOTICES_PER_DAY, windowSec: 86_400 });
    return false;
  } catch {
    return true;
  }
}

type Send = { school: FirstClassSchool; wording: MessageKey; people: Person[]; entity: string; occurrence: string; kind: OutboundKind; note: string; followUp?: boolean;
  /** Set off by somebody on the website, so it counts toward the daily limit of that address. */
  typed?: boolean; email?: { to: string; words: Words } | null; text?: { to: string | null; words: string } | null };

const noticeOccurrence = (occurrence: string, to: string) => `${recipientKey(to)} ${occurrence}`;

/** True only when it really went to the family: not held for quiet hours, not a test, not stopped. */
async function send(db: Sql, env: FirstClassMessageEnv, deps: OutboundDeps, input: Send, now: Date): Promise<Told> {
  const told: Told = { email: false, text: false };
  const reached = (out: { sent: boolean; status: string; reason: string | null }) =>
    (out.sent || (out.status === 'duplicate' && out.reason === 'sent')) && String(env.OUTBOUND_MODE || '').trim() !== 'redirect';
  // Who it goes to is part of the key. "Already sent" to another address is not sent to this one.
  const once = (to: string) => noticeOccurrence(input.occurrence, to);
  const base = { template: input.kind, locationId: input.school, entityId: input.entity, fields: {}, previewNote: input.note, now, requiresAutomation: input.followUp };
  // The last door before a family: words the owner has not approved stop here.
  const later = await followupsOn(db);
  const say = (channel: 'email' | 'text') => approved((/_(email|text)$/.test(input.wording) ? input.wording : `${input.wording}_${channel}`) as Wording, input.people, later);
  if (input.email && say('email') && isValidEmail(input.email.to) && !(input.typed && await hadEnough(db, 'email', input.email.to))) {
    const text = input.followUp ? input.email.words.text + footer(env, input.email.to) : input.email.words.text;
    told.email = reached(await sendMemberNotice(env, { ...base, occurrence: once(input.email.to), channel: 'email', to: input.email.to, ...(input.followUp ? { marketing: true, marketingOptIn: true } : {}), renderedOverride: { subject: input.email.words.subject, text, textBody: text } }, deps));
  }
  if (input.text?.to && say('text') && !(input.typed && await hadEnough(db, 'sms', input.text.to))) {
    told.text = reached(await sendMemberNotice(env, { ...base, occurrence: once(input.text.to), channel: 'sms', to: input.text.to, renderedOverride: { subject: '', text: input.text.words, textBody: input.text.words } }, deps));
  }
  return told;
}

/** Whether a child booked now into a class of this type would get a confirmation. The enroll form says so before saving. */
export async function confirmationOn(db: Sql, env: FirstClassMessageEnv, school: FirstClassSchool): Promise<(program: string | null) => Told> {
  const { messages } = await firstClassSettings(db, school);
  const real = String(env.OUTBOUND_MODE || '').trim() !== 'redirect';
  const later = await followupsOn(db);
  return program => {
    const child = [{ program, adult: false } as Person];
    return {
      email: real && messages.confirm_email === true && emailChannelEnabled(env) && approved('confirm_email', child, later),
      text: real && messages.confirm_text === true && smsChannelEnabled(env) && approved('confirm_text', child, later),
    };
  };
}

const confirmKey = (rows: Row[]) => ({ entity: rows[0].id, occurrence: `confirm ${rows.map(row => row.startsAt.slice(0, 16)).join(' ')}` });

/** The confirmation for one booking request. Never throws: the class is booked whatever happens here. */
export async function sendConfirmation(db: Sql, env: FirstClassMessageEnv, bookingIds: string[], now = new Date(), deps = noticeDepsFor(db, env), press = ''): Promise<Told> {
  try {
    const rows = await rowsFor(db, env, bookingIds, press);
    if (!rows.length) return { email: false, text: false };
    const { messages } = await firstClassSettings(db, rows[0].school);
    const key = confirmKey(rows);
    const told: Told = { email: false, text: false };
    if (messages.confirm_email === true) {
      told.email = (await send(db, env, deps, { ...key, school: rows[0].school, wording: 'confirm_email', people: rows.map(row => row.person), kind: 'trial_confirmation', note: NOTES.confirm, typed: true, email: { to: rows[0].email, words: confirmEmail(rows.map(row => row.person), !(await referralSetting(db)).on) } }, now)).email;
    }
    if (messages.confirm_text === true) {
      const all = [];
      for (const row of rows) all.push((await send(db, env, deps, { ...confirmKey([row]), school: row.school, wording: 'confirm_text', people: [row.person], kind: 'trial_confirmation', note: NOTES.confirm, typed: true, text: { to: row.phone, words: confirmText(row.person) } }, now)).text);
      told.text = all.every(Boolean);
    }
    return told;
  } catch {
    return { email: false, text: false };
  }
}

/** Whether the confirmation for these bookings already went out, for an answer that got lost. */
export async function confirmationSent(db: Sql, env: FirstClassMessageEnv, bookingIds: string[], press = ''): Promise<Told & { tried: boolean }> {
  const rows = await rowsFor(db, env, bookingIds, press);
  if (!rows.length) return { email: false, text: false, tried: true };
  const keyOf = (one: Row[], to: string | null) => outboundIdempotencyKey('trial_confirmation', confirmKey(one).entity, noticeOccurrence(confirmKey(one).occurrence, to || ''));
  const texts = rows.map(row => keyOf([row], row.phone));
  const mail = keyOf(rows, rows[0].email);
  const log = (await db.query(
    `select channel, status, idempotency_key from outbound_message_log where kind = 'trial_confirmation' and idempotency_key = any($1::text[])`, [[mail, ...texts]],
  )).rows;
  const live = String(env.OUTBOUND_MODE || '').trim() !== 'redirect';
  const went = (channel: string, key: string) => live && log.some(row => row.channel === channel && row.status === 'sent' && row.idempotency_key === key);
  return { email: went('email', mail), text: texts.every(key => went('sms', key)), tried: log.length > 0 };
}

export type Change = 'moved' | 'canceled' | 'canceled_by_school';

/**
 * A canceled class's text that waited for morning has gone out, so that family was told after all: the desk's
 * "Nobody has told them yet" task for them is done, as when the message leaves at once (notifySession in
 * class-sessions.ts). It is read from the log, so a pass that failed is made up by the next one. Only a text of
 * this canceling that went to the family counts, not one that was dropped, or redirected to the test phone.
 *
 * One statement, so the mark, the record restoreLockedSession reads to take it off again, and the class's
 * "families told" are saved together.
 */
export async function markHeldCancelTexts(db: Sql): Promise<void> {
  await db.query(
    `with done as (
       update bookings b set call_done_at = now() from class_sessions s
        where s.id = b.session_id and s.status = 'cancelled' and b.kind = 'trial' and b.status = 'cancelled'
          and b.cancelled_with_class is not null and b.call_done_at is null
          and exists (select 1 from outbound_message_log o
                       where o.kind = 'class_change' and o.channel = 'sms' and o.status = 'sent' and o.original_masked is null
                         and o.created_at >= s.cancelled_at and o.idempotency_key like 'class_change:' || b.id::text || ':% canceled_by_school %')
       returning b.id, b.session_id, s.location_id, s.cancelled_at
     ), per_family as (
       insert into audit_log (action, entity_type, entity_id, location_id, detail)
       select 'first_class_told_by_message', 'booking', id, location_id, jsonb_build_object('sessionId', session_id, 'email', false, 'text', true, 'held', true) from done
     )
     insert into audit_log (action, entity_type, entity_id, location_id)
     select distinct 'class_families_told', 'class_session', d.session_id, d.location_id from done d
      where not exists (select 1 from audit_log a where a.entity_type = 'class_session' and a.action = 'class_families_told' and a.entity_id = d.session_id and a.at >= d.cancelled_at)`,
  );
}

/** "New time" or "canceled", when the school's switch is on. `once` names the change, so pressing twice sends once. Never throws. */
export async function sendChange(db: Sql, env: FirstClassMessageEnv, bookingId: string, change: Change, now = new Date(), deps = noticeDepsFor(db, env), once = now.toISOString().slice(0, 16)): Promise<Told> {
  try {
    const [row] = await rowsFor(db, env, [bookingId]);
    if (!row || new Date(row.startsAt) <= now || (await firstClassSettings(db, row.school)).messages.changed !== true) return { email: false, text: false };
    const p = row.person;
    return await send(db, env, deps, {
      school: row.school, wording: 'changed', people: [p], entity: row.id, kind: 'class_change', note: change === 'moved' ? NOTES.moved : NOTES.canceled,
      typed: change !== 'canceled_by_school',
      // The minute is in the key: moving to Thursday, back to Tuesday, and to Thursday again tells them each time.
      occurrence: `${change} ${row.startsAt.slice(0, 16)} ${once}`,
      email: { to: row.email, words: change === 'moved' ? changedEmail(p) : canceledEmail(p, change === 'canceled_by_school') },
      text: { to: row.phone, words: change === 'moved' ? changedText(p) : canceledText(p, change === 'canceled_by_school') },
    }, now);
  } catch {
    return { email: false, text: false };
  }
}

/** The school's same-day intro credit in cents, or 0 when it is off or not there yet. */
export async function introCreditCents(db: Sql, school: string): Promise<number> {
  try {
    const row = (await db.query(`select is_on, amount_cents from intro_credit_settings where location_id = $1`, [school])).rows[0];
    return row?.is_on === true ? Number(row.amount_cents) : 0;
  } catch (err) {
    if (notMigrated(err)) return 0;
    throw err;
  }
}

/**
 * Texts held for the night that are not true any more: the class was moved or canceled, the
 * message was switched off, or the family took back the yes to texts. They are dropped, not sent.
 */
export async function dropStaleTexts(db: Sql, log: OutboundLog, now: Date): Promise<void> {
  for (const held of await log.due(now.toISOString())) {
    if (!held.id || !isFirstClassSchool(held.locationId)) continue;
    const [, entity, occurrence = ''] = held.idempotencyKey.split(':');
    if (String(held.preview || '').startsWith('Free class follow-up.')) {
      const { stillWantedFollowup } = await import('./first-class-followups.ts');
      const journeyId = String(held.preview || '').trim().split(/\s+/).at(-1) || '';
      if (!isUuid(entity) || !isUuid(journeyId) || !await stillWantedFollowup(db, entity, String(held.payload?.to || ''), now, journeyId)) await log.markDropped(held.id, 'out_of_date');
      continue;
    }
    const key = SWITCH[String(held.preview || '')];
    if (!key) continue;
    if (!isUuid(entity) || !await stillTrue(db, key, { note: String(held.preview), school: held.locationId, entity, occurrence, to: String(held.payload?.to || '') }, now)) await log.markDropped(held.id, 'out_of_date');
  }
}

async function stillTrue(db: Sql, key: MessageKey, held: { note: string; school: FirstClassSchool; entity: string; occurrence: string; to: string }, now: Date): Promise<boolean> {
  if ((await firstClassSettings(db, held.school)).messages[key] !== true) return false;
  const wording = (/_text$/.test(key) ? key : `${key}_text`) as Wording;
  const later = await followupsOn(db);
  if (key === 'unfinished') {
    const row = (await db.query(
      `select ${WHO} from first_class_requests r join leads l on l.id = r.lead_ids[1]
        where r.id = $1 and r.kind = 'unfinished' and r.handled_at is null and not exists (select 1 from bookings b where b.lead_id = any(r.lead_ids) and b.created_at > r.created_at)`, [held.entity],
    )).rows[0];
    return !!row && whoToTell(row).phone === held.to && approved(wording, [], later);
  }
  const row = (await db.query(
    `select b.status = 'booked' and s.status = 'scheduled' as booked, b.status, s.starts_at, s.trial_program, ${WHO}
       from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id left join first_class_requests r on r.id = b.first_class_request_id where b.id = $1`, [held.entity],
  )).rows[0];
  if (!row) return false;
  const who = whoToTell(row);
  if (who.phone !== held.to || !approved(wording, [{ program: row.trial_program, adult: who.adult, grown: who.grown } as Person], later)) return false;
  const at = new Date(row.starts_at);
  // The key holds the class time the words were written for.
  if (!held.occurrence.includes(at.toISOString().slice(0, 16).replace(/:/g, '-'))) return false;
  if (key === 'after_class') return row.booked && chicagoToday(at) === chicagoToday(now);
  if (key === 'missed') return row.status === 'no_show';
  return at > now && (held.note === NOTES.canceled ? !row.booked : row.booked);
}

// --- the timed scan ------------------------------------------------------------------------

export type ScanResult = { ran: boolean; sent: number };

export async function runFirstClassMessages(db: Sql, env: FirstClassMessageEnv, now = new Date(), deps = noticeDepsFor(db, env)): Promise<ScanResult> {
  let rows: Record<string, any>[];
  try {
    rows = (await db.query(`select location_id, messages from first_class_settings where messages::text like '%true%'`)).rows;
  } catch (err) {
    if (notMigrated(err)) return { ran: false, sent: 0 };
    throw err;
  }
  const on = (key: MessageKey) => rows.filter(row => row.messages?.[key] === true).map(row => String(row.location_id));
  if (!rows.length) return { ran: false, sent: 0 };
  let sent = 0;
  const count = (told: Told) => { sent += Number(told.email) + Number(told.text); };

  // Texts that waited for morning. Only ours: other features have their own way to send theirs.
  if (deps.log && !inQuietHours(now, env)) {
    const log = deps.log;
    await dropStaleTexts(db, log, now);
    const mine = new Set<string>(['trial_confirmation', 'class_change', 'class_reminder', 'automation']);
    const flushed = await flushDeferred(env, {
      ...deps,
      log: { ...log, expire: async () => 0, due: async at => (await log.due(at)).filter(row => mine.has(row.kind) && String(row.preview || '').startsWith('Free class')) },
    }, now);
    sent += flushed.flushed;
  }
  // Whoever released it. A failure here must not stop the reminders below.
  await markHeldCancelTexts(db).catch(err => console.error(JSON.stringify({ event: 'first_class_told_held', failed: true, error: err instanceof Error ? err.message.slice(0, 300) : 'unknown' })));
  if (!TIMED_KEYS.some(key => on(key).length) || !await scheduledSendingOn(db)) return { ran: true, sent };
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(now));
  if (hour < 8 || hour >= 20) return { ran: true, sent };
  const find = async (schools: string[], where: string, params: unknown[] = []) => (schools.length
    ? (await db.query(`${SELECT} where b.kind = 'trial' and l.pipeline_status <> 'lost' and s.location_id = any($1::text[]) and ${where} order by s.starts_at limit 200`, [schools, ...params])).rows
      .map(row => rowOf(env, row)).filter((row): row is Row => !!row) : []);
  const today = chicagoToday(now);

  // 10 AM the day before. A late scan still sends that day; nothing goes out on the day of the class.
  const reminders = [...new Set([...on('reminder_email'), ...on('reminder_text')])];
  if (hour >= 10) {
    const due = await find(reminders, `b.status = 'booked' and s.status = 'scheduled' and l.converted_member_id is null
      and (s.starts_at at time zone 'America/Chicago')::date = $2::date + 1 and coalesce(b.booked_at, b.created_at) < $3::timestamptz - interval '6 hours'
      and coalesce(b.family_changed_at, b.created_at) < $3::timestamptz - interval '6 hours'`, [today, now.toISOString()]);
    for (const row of due) {
      const base = { school: row.school, people: [row.person], entity: row.id, occurrence: `reminder ${row.startsAt.slice(0, 16)}`, kind: 'class_reminder' as const, note: NOTES.reminder };
      if (on('reminder_email').includes(row.school)) count(await send(db, env, deps, { ...base, wording: 'reminder_email', email: { to: row.email, words: reminderEmail(row.person) } }, now));
      if (on('reminder_text').includes(row.school)) count(await send(db, env, deps, { ...base, wording: 'reminder_text', text: { to: row.phone, words: reminderText(row.person) } }, now));
    }
  }
  const NEWER = `not exists (select 1 from bookings n join class_sessions ns on ns.id = n.session_id where n.lead_id = b.lead_id and n.id <> b.id and n.status = 'booked' and ns.starts_at > s.starts_at)`;
  for (const row of await find(on('after_class'), `s.ends_at between $2::timestamptz - interval '12 hours' and $2::timestamptz - interval '30 minutes' and l.converted_member_id is null
      and exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = l.id and a.status in ('present', 'late')) and ${NEWER}`, [now.toISOString()])) {
    // "Thanks for coming in today" is wrong tomorrow.
    if (chicagoToday(new Date(row.startsAt)) !== today) continue;
    const { skipLegacyFirstClassFollowup } = await import('./first-class-followups.ts');
    if (await skipLegacyFirstClassFollowup(db)) continue;
    count(await send(db, env, deps, {
      school: row.school, wording: 'after_class', people: [row.person], entity: row.id, occurrence: `after ${row.startsAt.slice(0, 16)}`, kind: 'automation', note: NOTES.after, followUp: true,
      email: { to: row.email, words: afterClassEmail(row.person, await introCreditCents(db, row.school)) }, text: { to: row.phone, words: afterClassText(row.person) },
    }, now));
  }
  if (hour >= 10) {
    for (const row of await find(on('missed'), `b.status = 'no_show' and l.converted_member_id is null and b.call_done_at is null and ${NEWER}
        and (s.starts_at at time zone 'America/Chicago')::date = $2::date - 1`, [today])) {
      const { skipLegacyFirstClassFollowup } = await import('./first-class-followups.ts');
      if (await skipLegacyFirstClassFollowup(db)) continue;
      count(await send(db, env, deps, {
        school: row.school, wording: 'missed', people: [row.person], entity: row.id, occurrence: `missed ${row.startsAt.slice(0, 16)}`, kind: 'automation', note: NOTES.missed, followUp: true,
        email: { to: row.email, words: missedEmail(row.person) }, text: { to: row.phone, words: missedText(row.person) },
      }, now));
    }
  }
  const unfinished = on('unfinished');
  if (unfinished.length) {
    const open = (await db.query(
      `select r.id, r.location_id, ${WHO}
         from first_class_requests r join leads l on l.id = r.lead_ids[1]
        where r.kind = 'unfinished' and r.handled_at is null and r.location_id = any($1::text[]) and l.pipeline_status = 'new'
          and r.created_at between $2::timestamptz - interval '18 hours' and $2::timestamptz - interval '15 minutes'
          and not exists (select 1 from bookings b where b.lead_id = any(r.lead_ids) and b.created_at > r.created_at) limit 200`,
      [unfinished, now.toISOString()],
    )).rows;
    for (const row of open) {
      const school = row.location_id as FirstClassSchool;
      const { parent, email, phone } = whoToTell(row);
      count(await send(db, env, deps, {
        school, wording: 'unfinished', people: [], entity: String(row.id), occurrence: 'unfinished', kind: 'automation', note: NOTES.unfinished, followUp: true,
        email: { to: email, words: unfinishedEmail(school, parent) }, text: { to: phone, words: unfinishedText(school) },
      }, now));
    }
  }
  return { ran: true, sent };
}
