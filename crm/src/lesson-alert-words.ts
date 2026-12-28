/**
 * What a private lesson instructor reads, by email and by text.
 *
 * A message carries the student's first name and last initial, the day, the time, the school, and
 * whether it is paid. Never a phone, an email, an amount, or a note. No database in here.
 */
import { dayLabel } from './dates.ts';
import { schoolSender } from './school-senders.ts';

export type ChangeKind = 'booked' | 'moved' | 'canceled' | 'given_away' | 'given_to';
export type AlertKind = ChangeKind | 'reminder';
export const PAID_WORDS = { paid: 'Paid', free: 'Free', unpaid: 'Not paid yet', refunded: 'Refunded', unknown: 'See the CRM' } as const;
export type Paid = keyof typeof PAID_WORDS;
export type Attendee = { student: string; paid: Paid };
/** Where and when, in Chicago. `place` is the school where the lesson is held. */
export type LessonAt = { day: string; start: string | null; end: string | null; place: string };
export type AlertWords = { subject: string; text: string; html: string; phoneText: string };

/** Anybody can type a name on a public page, so only letters are kept. Fancy ones become plain. */
const letters = (value: unknown) => String(value ?? '').normalize('NFKC').replace(/[^\p{L}\p{M}'’ -]/gu, ' ').replace(/’/g, "'").replace(/\s+/g, ' ').trim();

/** "Riley S." Cut between letters, never inside one that takes two characters: the database refuses half a letter. */
export function shortName(first: unknown, last: unknown): string {
  const name = [...letters(first)].slice(0, 24).join('').trim();
  if (!name) return '';
  const initial = ([...letters(last).replace(/^['-]+/, '')][0] || '').toUpperCase();
  return initial ? `${name} ${initial}.` : name;
}

/** The words of a name in small letters, to see whether two names can be one person. */
export const nameWords = (name: unknown): string[] => letters(name).toLowerCase().split(' ').filter(Boolean);

/** "Private Lesson with Coach Sam, reserved for Riley Sample (at Waunakee)" is for Riley S. */
export function reservedStudent(eventName: unknown): string {
  const words = reservedWords(eventName);
  return shortName(words[0], words.length > 1 ? words[words.length - 1] : '');
}
function reservedWords(eventName: unknown): string[] {
  const after = /reserved for\s*:?\s*(.*)$/i.exec(String(eventName ?? ''))?.[1] || '';
  return letters(after.split(/[(,|:;0-9]|\s[-–—]\s|\s(?:at|on|with)\s/i)[0]).split(' ').filter(Boolean);
}
/** The whole name a slot is reserved for, in small letters. Empty when it says no name. */
export const reservedName = (eventName: unknown): string => reservedWords(eventName).join(' ').toLowerCase();

export const SOMEONE = 'a student';

export function clock(time: string | null): string {
  const [, hour, minute] = /^(\d{1,2}):(\d{2})/.exec(time || '') || [];
  return hour == null ? '' : `${Number(hour) % 12 || 12}:${minute} ${Number(hour) < 12 ? 'AM' : 'PM'}`;
}
const longDay = (day: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
const hours = (at: LessonAt) => [clock(at.start), clock(at.end)].filter(Boolean).join(' to ');
/** "Tue, Jan 5 at 4:00 PM". With `range`, "Tue, Jan 5, 4:00 PM to 4:30 PM". */
const short = (at: LessonAt, range = false) =>
  !at.start ? dayLabel(at.day) : range && at.end ? `${dayLabel(at.day)}, ${hours(at)}` : `${dayLabel(at.day)} at ${clock(at.start)}`;
const long = (at: LessonAt) => [longDay(at.day), hours(at)].filter(Boolean).join(', ');
const placeName = (id: string) => schoolSender(id)?.name || 'the school';

const listed = (items: string[]) => items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
/** The paid word, once when everybody has the same one, or after each name. */
function whoAndPaid(people: Attendee[]): { names: string; paid: string } {
  const same = people.every(person => person.paid === people[0].paid);
  return same
    ? { names: listed(people.map(person => person.student)), paid: PAID_WORDS[people[0].paid] }
    : { names: listed(people.map(person => `${person.student} (${lower(PAID_WORDS[person.paid])})`)), paid: '' };
}

const esc = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const FOOT = 'This message is sent by the CRM. If something looks wrong, ask your school.';

type Row = [label: string, value: string];
function email(school: string, hello: string, lead: string, rows: Row[]): { text: string; html: string } {
  const accent = schoolSender(school)?.brand === 'goninja' ? '#c8102e' : '#0058f8';
  const font = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif";
  const cells = rows.map(([label, value]) =>
    `<tr><td style="padding:9px 16px 9px 0;color:#5b6472;font-size:15px;vertical-align:top;white-space:nowrap">${esc(label)}</td>` +
    `<td style="padding:9px 0;color:#14181f;font-size:15px;font-weight:600">${esc(value)}</td></tr>`).join('');
  return {
    text: [hello, '', lead, '', ...rows.map(([label, value]) => `${label}: ${value}`), '', FOOT].join('\n'),
    html: '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>' +
      `<body style="margin:0;background:#ffffff;${font}"><div style="max-width:520px;margin:0 auto;padding:28px 20px">` +
      `<div style="color:${accent};font-size:15px;font-weight:700;padding-bottom:14px;border-bottom:3px solid ${accent}">${esc(placeName(school))}</div>` +
      `<p style="margin:22px 0 6px;font-size:16px;color:#14181f">${esc(hello)}</p>` +
      `<p style="margin:0 0 14px;font-size:16px;line-height:1.5;color:#14181f">${esc(lead)}</p>` +
      `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${cells}</table>` +
      `<p style="margin:26px 0 0;padding-top:14px;border-top:1px solid #e5e8ee;color:#5b6472;font-size:13px;line-height:1.5">${esc(FOOT)}</p>` +
      '</div></body></html>',
  };
}

const brandOf = (school: string) => schoolSender(school)?.brand === 'goninja' ? 'Go Ninja' : 'LVLUP';
const helloTo = (instructor: string) => { const first = letters(instructor).split(' ')[0]; return first ? `Hi ${first},` : 'Hi,'; };

/** One change. `school` picks whose name is on it. `was` is the old time of a lesson that moved. */
export function changeWords(kind: ChangeKind, input: { school: string; instructor: string; people: Attendee[]; at: LessonAt; was?: LessonAt }): AlertWords {
  const { school, at, was } = input;
  // Only the end or the school is different: then the start alone would say the same thing twice.
  const range = !!was && was.day === at.day && was.start === at.start;
  const { names, paid } = whoAndPaid(input.people);
  const plain = listed(input.people.map(person => person.student));
  const [now, before] = [short(at, range), was ? short(was, range) : ''];
  const place = placeName(at.place);
  const elsewhere = was && was.place !== at.place ? `, ${placeName(was.place)}` : '';
  const pay = paid ? ` ${paid === PAID_WORDS.unknown ? 'Payment: see the CRM' : paid}.` : '';
  const tail = `${plain} on ${now}, ${place}`;
  const said = {
    booked: {
      subject: `New private lesson: ${plain}, ${now}`, lead: 'You have a new private lesson.',
      phoneText: `New private lesson with ${names} on ${now}, ${place}.${pay}`,
    },
    moved: {
      subject: `Private lesson moved: ${plain}, now ${now}`, lead: 'A private lesson was moved.',
      phoneText: `Private lesson with ${names} moved to ${now}, ${place}. It was ${before}${elsewhere}.${pay}`,
    },
    canceled: {
      subject: `Private lesson canceled: ${plain}, ${now}`, lead: 'This private lesson was canceled.',
      phoneText: `Canceled: private lesson with ${tail}.`,
    },
    given_away: {
      subject: `Private lesson no longer yours: ${plain}, ${now}`, lead: 'The instructor of this private lesson was changed. You no longer have it.',
      phoneText: `You no longer have the private lesson with ${tail}. The instructor was changed.`,
    },
    given_to: {
      subject: `Private lesson now yours: ${plain}, ${now}`, lead: 'The instructor of this private lesson was changed. It is yours now.',
      phoneText: `You now have the private lesson with ${names} on ${now}, ${place}.${pay}`,
    },
  }[kind];
  const rows: Row[] = [
    [input.people.length > 1 ? 'Students' : 'Student', upper(paid ? names : plain)],
    [kind === 'moved' ? 'New time' : 'When', long(at)],
    ...(was && kind === 'moved' ? [['Old time', long(was) + elsewhere] as Row] : []),
    ['Where', place],
    ...(kind === 'canceled' || kind === 'given_away' ? [] : [['Payment', paid || input.people.map(person => `${upper(person.student)}: ${lower(PAID_WORDS[person.paid])}`).join(', ')] as Row]),
  ];
  return { subject: said.subject, phoneText: `${brandOf(school)}: ${said.phoneText}`, ...email(school, helloTo(input.instructor), said.lead, rows) };
}

export type ReminderLesson = { at: LessonAt; people: Attendee[] };
/** A long day still fits in a few texts. The email always has all of them. */
const TEXT_LESSONS = 10;

/** The evening before: all of tomorrow's lessons in one message, in order. */
export function reminderWords(input: { school: string; instructor: string; day: string; lessons: ReminderLesson[] }): AlertWords {
  const { lessons, day } = input;
  const one = lessons.length === 1;
  const places = [...new Set(lessons.map(lesson => lesson.at.place))];
  const paidOf = (paid: Paid) => paid === 'unknown' ? 'payment: see the CRM' : lower(PAID_WORDS[paid]);
  const line = (lesson: ReminderLesson, range: boolean) =>
    `${(range ? hours(lesson.at) : clock(lesson.at.start)) || 'Time not set'} ${listed(lesson.people.map(person => `${person.student} (${paidOf(person.paid)})`))}`;
  const shown = lessons.slice(0, TEXT_LESSONS);
  const sms = places.map(place => `${shown.filter(lesson => lesson.at.place === place).map(lesson => line(lesson, false)).join(', ')}, ${placeName(place)}`)
    .filter(part => !part.startsWith(',')).join('. ') + (lessons.length > shown.length ? `. And ${lessons.length - shown.length} more, see the CRM` : '');
  const rows: Row[] = lessons.map(lesson => [
    hours(lesson.at) || 'Time not set',
    `${upper(listed(lesson.people.map(person => `${person.student} (${paidOf(person.paid)})`)))}${places.length > 1 ? `, ${placeName(lesson.at.place)}` : ''}`,
  ]);
  if (places.length === 1) rows.push(['Where', placeName(places[0])]);
  return {
    subject: `Your private ${one ? 'lesson' : 'lessons'} tomorrow, ${dayLabel(day)}`,
    phoneText: `${brandOf(input.school)}: Private ${one ? 'lesson' : 'lessons'} tomorrow, ${dayLabel(day)}: ${sms}.`,
    ...email(input.school, helloTo(input.instructor), `You have ${one ? 'a private lesson' : `${lessons.length} private lessons`} tomorrow, ${longDay(day)}.`, rows),
  };
}
