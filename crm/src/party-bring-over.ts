/**
 * Birthday parties that were booked in GymDesk, for one Go Ninja location: reads the
 * registrations file and the location's party times, and writes SQL. Nothing here connects to
 * anything, sends anything, or charges anything. Counts and problems never hold a name.
 */
import { createHash } from 'node:crypto';
import { parseExportDate, parseExportDateTime } from './gymdesk-export.ts';
import { partySlotRef } from './goninja-cutover.ts';
import { SHORT_LOCK } from './party-short.ts';
import { takenSql } from './party-times.ts';
import { MAX_CHILDREN, PARTY_EMAIL, PARTY_MINUTES, isPartyLocation } from './party-words.ts';
import { parseCsv } from './qbo-export.ts';

/** Who changed a row, so a time that staff changed is told apart from one this tool changed. */
export const TOOL = 'gymdesk-bring-over';

export type PartyTimes = {
  weekly: { weekday: number; time: string }[];
  openFrom: string;
  openUntil: string;
  closed: { date: string; time: string }[];
  closedDates: string[];
};
export type Problem = { date: string; time: string; code: string; text: string };
type Start = { date: string; time: string; children: Map<string, string>; people: Person[]; hold: boolean; available: boolean; odd: boolean };
type Person = { ref: string; memberId: string; first: string; last: string; name: string; email: string; phone: string; bookedOn: string; isChild: boolean };
export type BroughtParty = {
  ref: string; date: string; time: string; childName: string; hostName: string; hostEmail: string; hostPhone: string;
  guests: { ref: string; first: string; last: string; name: string; email: string; phone: string; isChild: boolean }[];
  needsCheck: string; head: string; people: string;
};
export type BringOver = {
  locationId: string; asOf: string;
  parties: BroughtParty[]; holds: { date: string; time: string }[];
  /** Closed until a person looked. `other`: a camp or a class is there, so a party the CRM has at that time does not stop the tool. */
  blocked: { date: string; time: string; other?: true }[];
  closed: { date: string; time: string }[]; open: { date: string; time: string }[];
  problems: Problem[];
  counts: { rows: number; past: number; parties: number; guests: number; holds: number; toCheck: number; twice: number; leftOut: Record<string, number> };
};

const NEEDED = ['Session', 'Date', 'Time', 'Member ID', 'Name', 'Email', 'Phone', 'Booked on'];
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const isDay = (text: unknown): text is string => typeof text === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text + 'T00:00:00Z'))
  && new Date(text + 'T00:00:00Z').toISOString().slice(0, 10) === text;
const isTime = (text: unknown): text is string => typeof text === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(text);
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const plusDays = (day: string, n: number) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const weekdayOf = (day: string) => new Date(day + 'T12:00:00Z').getUTCDay();
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();
const same = (text: string) => tidy(text).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N} ]/gu, '');
const crosses = (a: { date: string; time: string }, b: { date: string; time: string }) =>
  a.date === b.date && Math.abs(minutes(a.time) - minutes(b.time)) < PARTY_MINUTES;

/** Camps and the rest are only counted. The words never quote the title, which may hold a name. */
function leftOutKind(session: string): string {
  if (/after.?school/i.test(session)) return 'after-school';
  if (/no.?school/i.test(session)) return 'no-school days';
  if (/camp/i.test(session)) return 'camps';
  if (/open gym|open play|drop.?in/i.test(session)) return 'open gym';
  if (/night out|PNO/i.test(session)) return 'Parents Night Out';
  if (/academy|mvmt|movement/i.test(session)) return 'Movement Academy';
  return 'other';
}

/** Party titles are typed by hand, so any of these words in another title may be a party or a held time. */
const MAY_BE_PARTY = /birth\W?day|b\W?day|part(?:y|ies)\b|\breserv|\bhold\b|\bheld\b|\bprivate\b/i;
/** 7:45 to 4:00. The file has only the start. */
const CAMP_MINUTES = 495;

/** "Mia's Birthday Party with Ana Test" is "Mia". Empty when the title holds no name. */
export function childNameOf(session: string): string {
  const match = session.match(/^(.*?)\s*Birthday\s+Party/i);
  return match ? tidy(match[1].replace(/['’‘`´]s?$/i, '')) : '';
}

export function checkTimes(raw: unknown): PartyTimes {
  const times = (raw || {}) as PartyTimes;
  const bad = (what: string): never => { throw new Error('The times file is not right: ' + what); };
  if (!Array.isArray(times.weekly) || !times.weekly.length) bad('weekly is missing.');
  if (times.weekly.some(row => !Number.isInteger(row?.weekday) || row.weekday < 0 || row.weekday > 6 || !isTime(row.time))) bad('a weekly row needs a weekday from 0 (Sunday) to 6 and a time like 10:45.');
  if (!isDay(times.openFrom)) bad('openFrom must be a date like 2026-12-26.');
  if (!isDay(times.openUntil)) bad('openUntil must be a date like 2027-06-27. Read the last date the GymDesk party page offers.');
  if (times.openUntil < times.openFrom || times.openUntil > plusDays(times.openFrom, 731)) bad('openUntil is before openFrom, or more than two years later.');
  if (!Array.isArray(times.closed) || times.closed.some(row => !isDay(row?.date) || !isTime(row.time))) bad('a closed row needs a date and a time.');
  if (!Array.isArray(times.closedDates) || times.closedDates.some(day => !isDay(day))) bad('closedDates must be dates.');
  for (const [i, a] of times.weekly.entries()) {
    if (times.weekly.slice(i + 1).some(b => a.weekday === b.weekday && Math.abs(minutes(a.time) - minutes(b.time)) < PARTY_MINUTES)) bad('two weekly times on one day are the same or overlap.');
  }
  return times;
}

function readRows(csv: string) {
  const [head, ...body] = parseCsv(csv);
  const names = (head || []).map(name => tidy(name).toLowerCase());
  const missing = NEEDED.filter(name => !names.includes(name.toLowerCase()));
  if (missing.length) throw new Error('This is not a GymDesk registrations file. Missing column: ' + missing.join(', ') + '.');
  const at = (row: string[], name: string) => tidy(row[names.indexOf(name.toLowerCase())] || '');
  return body.filter(row => row.some(cell => cell.trim())).map((row, index) => ({ line: index + 2, get: (name: string) => at(row, name) }));
}

function timeOf(raw: string): string {
  const read = parseExportDateTime('1/1/2000 ' + raw);
  return read && read.time ? read.time : '';
}

/** When each person booked, to the minute if the file says so. Empty when it cannot be read. */
function bookedAt(raw: string): string {
  const read = parseExportDateTime(raw);
  if (read) return read.date + ' ' + read.time;
  return /^\d{4}-\d{2}-\d{2}/.test(raw) && parseExportDate(raw) ? raw.replace('T', ' ') : '';
}

export function planBringOver(input: { locationId: string; csv: string; times: PartyTimes; asOf: string }): BringOver {
  const { locationId, asOf } = input;
  if (!isPartyLocation(locationId)) throw new Error('The location must be goninjaW or goninjaV.');
  if (!isDay(asOf)) throw new Error('The as-of date must be like 2026-12-26.');
  const times = checkTimes(input.times);
  const rows = readRows(input.csv);
  if (!rows.length) throw new Error('The file has no rows. Nothing was written.');
  const problems: Problem[] = [];
  const problem = (date: string, time: string, code: string, text: string) => problems.push({ date, time, code, text });
  const leftOut: Record<string, number> = {};
  let past = 0, twice = 0;
  const others = new Map<string, { date: string; time: string }>();
  const starts = new Map<string, Start>();
  for (const row of rows) {
    const session = row.get('Session');
    const available = /available for booking/i.test(session), hold = !available && /^reserved for/i.test(session);
    const party = !available && !hold && /birthday\s+party/i.test(session);
    const date = parseExportDate(row.get('Date')) || '', time = timeOf(row.get('Time'));
    if (date && date < asOf) { past += 1; continue; }
    let odd = false;
    if (!party && !hold && !available) {
      const kind = leftOutKind(session);
      leftOut[kind] = (leftOut[kind] || 0) + 1;
      odd = kind === 'other' || MAY_BE_PARTY.test(session);
      if (!odd) {
        // A camp or a class at a party time. Nobody can have a party then.
        const long = kind === 'camps' || kind === 'no-school days' ? CAMP_MINUTES : PARTY_MINUTES;
        for (const at of isDay(date) && isTime(time) ? times.weekly : []) {
          const apart = minutes(at.time) - minutes(time);
          if (at.weekday === weekdayOf(date) && apart < long && apart > -PARTY_MINUTES) others.set(date + ' ' + at.time, { date, time: at.time });
        }
        continue;
      }
    }
    if (!isDay(date) || !isTime(time)) throw new Error('Line ' + row.line + (odd ? ' may be a party, and its' : ' is a party with a') + ' date or time' + (odd ? '' : ' that') + ' cannot be read. Nothing was written.');
    if (available) leftOut['open party times'] = (leftOut['open party times'] || 0) + 1;
    const key = date + ' ' + time;
    const start: Start = starts.get(key) || { date, time, children: new Map(), people: [], hold: false, available: false, odd: false };
    starts.set(key, start);
    if (odd) { start.odd = true; continue; }
    if (hold) { start.hold = true; continue; }
    // "Sample, Ivy" is Ivy Sample.
    const name = row.get('Name').replace(/^([^,]+), ?([^,]+)$/, '$2 $1');
    if (available) { if (name) start.available = true; continue; }
    const child = childNameOf(session);
    start.children.set(same(child), child);
    const email = row.get('Email').toLowerCase(), memberId = row.get('Member ID');
    if (!name && !email && !memberId) continue;
    const partyRef = partySlotRef(locationId, date, time);
    const ref = sha([partyRef, memberId || same(name) + '\n' + email].join('\n'));
    if (start.people.some(person => person.ref === ref)) { twice += 1; continue; }
    const words = name.split(' ');
    start.people.push({ ref, memberId, name, first: words[0] || 'Guest', last: words.slice(1).join(' '), email, phone: row.get('Phone'), bookedOn: bookedAt(row.get('Booked on')), isChild: false });
  }

  const parties: BroughtParty[] = [], holds: BringOver['holds'] = [], blocked: BringOver['blocked'] = [];
  for (const start of [...starts.values()].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))) {
    const { date, time } = start;
    if (start.children.size > 1 || (start.children.size && (start.hold || start.available))) {
      problem(date, time, 'two_titles', 'Two different titles at this time. No party was written. The time is closed until somebody looks.');
      blocked.push({ date, time });
      continue;
    }
    if (!start.children.size) {
      if (start.odd) {
        problem(date, time, 'unknown_title', 'Somebody or something is at this time in GymDesk, under a title this tool does not know. No party was written. The time is closed until somebody looks.');
        blocked.push({ date, time });
      } else if (start.hold) holds.push({ date, time });
      else if (start.available) {
        problem(date, time, 'booked_not_named', 'Somebody is on a time that is still called open in GymDesk. No party was written. The time is closed until somebody looks.');
        blocked.push({ date, time });
      }
      continue;
    }
    const childName = [...start.children.values()][0];
    const reasons: string[] = [];
    const firsts = childName.split(/\s+(?:and|&|\+)\s+|\s*[&,+]\s*/i).map(part => same(part).split(' ')[0]).filter(Boolean);
    for (const person of start.people) person.isChild = firsts.includes(same(person.first));
    let guests = start.people;
    let host: Person | null = start.people[0] || null;
    if (!childName) reasons.push('The GymDesk title does not name the birthday child.');
    if (start.odd) {
      reasons.push('GymDesk has something else at this same time, under another title.');
      problem(date, time, 'something_else_too', 'This party was written, and GymDesk has another title at the same time. Look at it in GymDesk.');
    }
    if (!host) reasons.push('Nobody is on the GymDesk list for this party.');
    else {
      const readable = start.people.every(person => person.bookedOn);
      const first = start.people.map(person => person.bookedOn).sort()[0];
      const earliest = start.people.filter(person => person.bookedOn === first);
      if (readable && earliest.length === 1) host = earliest[0];
      else {
        reasons.push('Host not certain. Please check who booked this party.');
        problem(date, time, 'host_not_certain', 'It is not certain which family booked this party.');
      }
      if (!host.email) {
        reasons.push('No email for the host. The email of the school is saved until somebody enters one.');
        problem(date, time, 'no_host_email', 'The family that booked has no email in the file.');
      }
      const booked = host;
      if (!booked.isChild) {
        // A parent who booked for the child on this same list is not one more child.
        const forChild = start.people.some(person => person !== booked && person.isChild && ((person.email && person.email === booked.email) || (person.last && same(person.last) === same(booked.last))));
        if (forChild) guests = start.people.filter(person => person !== booked);
        else {
          reasons.push('The person who booked may be an adult. Please take them off the guest list if so.');
          problem(date, time, 'host_maybe_guest', 'The person who booked is on the guest list and may be an adult.');
        }
      }
    }
    if (guests.length > MAX_CHILDREN) {
      reasons.push('There are more than 25 people on the GymDesk list.');
      problem(date, time, 'over_25', 'More than 25 people are on the list. All of them were kept.');
    }
    if (parties.some(other => crosses(other, start))) {
      reasons.push('Another party starts less than 1 hour 45 minutes away from this one.');
      problem(date, time, 'overlaps', 'This party overlaps another one in the file.');
    }
    if (!times.weekly.some(row => row.weekday === weekdayOf(date) && row.time === time)) problem(date, time, 'unusual_time', 'This is not one of the weekly party times. Check that the file is for this location.');
    const hostName = host?.name || 'Not known', hostEmail = host?.email || PARTY_EMAIL, hostPhone = host?.phone || '';
    const list = guests.map(({ ref, first: given, last, name, email, phone, isChild }) => ({ ref, first: given, last, name, email, phone, isChild }));
    parties.push({
      ref: partySlotRef(locationId, date, time), date, time, childName: childName || 'Birthday child', hostName, hostEmail, hostPhone, guests: list,
      needsCheck: reasons.join(' '),
      head: sha(JSON.stringify([childName, hostName, hostEmail, hostPhone])).slice(0, 20),
      people: sha(JSON.stringify(list.map(row => Object.values(row)).sort())).slice(0, 20),
    });
  }

  for (const at of others.values()) {
    if ([...parties, ...holds, ...blocked].some(other => crosses(other, at))) continue;
    problem(at.date, at.time, 'other_session', 'A camp, a class, or another session is at this party time in GymDesk. The time is closed until somebody looks.');
    blocked.push({ ...at, other: true });
  }
  problems.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

  const taken = [...parties, ...holds, ...blocked];
  const key = (row: { date: string; time: string }) => row.date + ' ' + row.time;
  const closed = new Map<string, { date: string; time: string }>();
  for (const row of times.closed) closed.set(key(row), { date: row.date, time: row.time });
  for (const date of times.closedDates) for (const row of times.weekly) if (row.weekday === weekdayOf(date)) closed.set(date + ' ' + row.time, { date, time: row.time });
  for (const [at, row] of closed) if (row.date < asOf || taken.some(other => crosses(other, row))) closed.delete(at);
  const open: { date: string; time: string }[] = [];
  for (let date = times.openFrom < asOf ? asOf : times.openFrom; date <= times.openUntil; date = plusDays(date, 1)) {
    if (times.closedDates.includes(date)) continue;
    for (const row of times.weekly) {
      const at = { date, time: row.time };
      if (row.weekday === weekdayOf(date) && !closed.has(key(at)) && !taken.some(other => crosses(other, at))) open.push(at);
    }
  }
  const order = (a: { date: string; time: string }, b: { date: string; time: string }) => key(a).localeCompare(key(b));
  return {
    locationId, asOf, parties, holds, blocked, closed: [...closed.values()].sort(order), open: open.sort(order), problems,
    counts: { rows: rows.length, past, parties: parties.length, guests: parties.reduce((sum, row) => sum + row.guests.length, 0), holds: holds.length, toCheck: parties.filter(row => row.needsCheck).length, twice, leftOut },
  };
}

/** Every party time in Verona is also one in Waunakee, so the times cannot show that the file is for the other location. The count can. */
export function checkCount(plan: BringOver, expected: number): void {
  if (plan.parties.length === expected) return;
  throw new Error('The file has ' + plan.parties.length + ' parties for ' + plan.locationId + ', and you expected ' + expected + '. Is it the file of the other location? Nothing was written.');
}

/** For the screen and problems.txt. Dates, times, and counts only. */
export function reportLines(plan: BringOver): string[] {
  const c = plan.counts;
  return [
    'Location: ' + plan.locationId, 'From: ' + plan.asOf, 'Rows in the file: ' + c.rows, 'Left out, in the past: ' + c.past,
    ...Object.entries(c.leftOut).sort().map(([kind, n]) => 'Left out, ' + kind + ': ' + n),
    'Same person twice: ' + c.twice, 'Parties: ' + c.parties + (plan.parties.length ? ', the last on ' + plan.parties[plan.parties.length - 1].date : ''),
    'Guests: ' + c.guests, 'Held in GymDesk: ' + c.holds, 'Parties to check: ' + c.toCheck,
    'Times to close: ' + plan.closed.length, 'Times to open: ' + plan.open.length + (plan.open.length ? ', the last on ' + plan.open[plan.open.length - 1].date : ''),
    'Problems: ' + plan.problems.length, ...plan.problems.map(row => '  ' + row.date + ' ' + row.time + ' ' + row.code + ': ' + row.text),
  ];
}

const MISSING_REASON = 'Not in the newest GymDesk list. It may be canceled or moved there.';
const CHANGED_REASON = 'It changed in GymDesk after staff changed it here. Please compare the two.';
const OTHER_FAMILY = 'Another family has this time in GymDesk now. Please call the first family. Both links are new. What was here before is in the history.';
const OTHER_HOST = 'The birthday child and the family that booked are different in GymDesk now. Please check who has this party.';
/** SQL: a name without capitals, spaces at the ends, or anything that is not a letter or a number. */
const plain = (sql: string) => `regexp_replace(lower(${sql}), '[^[:alnum:]]+', '', 'g')`;

/** Every character that could end the quoted text is written as an escape. */
function inSql(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]|[$']/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

/**
 * One transaction. It reads what the CRM has now, so the same SQL can be run twice, and SQL from
 * a newer file can follow it. It needs migrations 210 to 212, and 252 for the short links.
 */
export function bringOverSql(plan: BringOver): string {
  const data = inSql({ locationId: plan.locationId, asOf: plan.asOf, parties: plan.parties, holds: plan.holds, blocked: plan.blocked, closed: plan.closed, open: plan.open });
  return `-- PRIVATE: this file holds names. Delete it when you are done.
-- GymDesk birthday parties for ${plan.locationId}, from ${plan.asOf}. Sends nothing and charges nothing.
-- Run it with: psql -v ON_ERROR_STOP=1 -f apply.sql
begin;
set local lock_timeout = '10s';
create temp table bring_over_counts (what text primary key, n integer not null default 0) on commit drop;
insert into bring_over_counts (what) values ('parties added'), ('parties updated'), ('parties already here'), ('parties staff changed, left alone'), ('parties of another family now, to check'), ('parties not in this list, to check'),
  ('guests added'), ('guests updated'), ('guests taken off'), ('times closed'), ('times opened'), ('times left alone');
do $bring$
declare
  d constant jsonb := $data$${data}$data$::jsonb;
  tool constant text := '${TOOL}';
  loc constant text := d->>'locationId';
  span constant interval := interval '${PARTY_MINUTES} minutes';
  p jsonb; g jsonb; r record; s party_slots%rowtype; b party_bookings%rowtype; old party_rsvps%rowtype;
  st timestamptz; sid uuid; bid uuid; mark text; kind text; was text; same_host boolean; other boolean; refs text[]; seen uuid[] := '{}'; changed integer; hit integer;
begin
  -- Before the times, like the Worker: whoever books a party now waits here, not half way.
  ${SHORT_LOCK.replace('select', 'perform')};
  perform 1 from locations where id = loc for no key update;
  if not found then raise exception 'STOP: there is no location %.', loc; end if;
  -- Nobody can take, open, or close a party time until this is done.
  lock table party_slots in share row exclusive mode;

  for p in select value from jsonb_array_elements(d->'parties') loop
    st := ((p->>'date') || ' ' || (p->>'time'))::timestamp at time zone 'America/Chicago';
    mark := tool || ':' || (p->>'head') || ':' || (p->>'people');
    kind := '';
    other := false;
    select * into b from party_bookings where gymdesk_ref = p->>'ref' for update;
    hit := case when found then 1 else 0 end;
    if hit = 1 then
      seen := seen || b.id;
      select * into s from party_slots where id = b.slot_id;
      if b.status in ('cancelled', 'canceled') or b.moved_at is not null or s.starts_at <> st then kind := 'staff'; end if;
      same_host := (b.host_email <> '' and lower(b.host_email) = p->>'hostEmail' and b.host_email <> '${PARTY_EMAIL}') or (b.host_name <> 'Not known' and ${plain('b.host_name')} = ${plain("p->>'hostName'")});
      -- Nobody from the first list is on this one: the time was sold again in GymDesk.
      other := not same_host and exists (select 1 from party_rsvps o where o.booking_id = b.id and o.source = 'gymdesk_import')
        and not exists (select 1 from party_rsvps o, jsonb_array_elements(p->'guests') n(g) where o.booking_id = b.id and o.source = 'gymdesk_import'
          and (o.gymdesk_ref = n.g->>'ref' or ${plain("o.child_first || o.child_last")} = ${plain("(n.g->>'first') || (n.g->>'last')")} or (o.parent_email <> '' and lower(o.parent_email) = n.g->>'email')))
        and not exists (select 1 from jsonb_array_elements(p->'guests') n(g) where ${plain('b.host_name')} = ${plain("n.g->>'name'")} or (lower(b.host_email) = n.g->>'email' and b.host_email not in ('', '${PARTY_EMAIL}')))
        and not exists (select 1 from party_rsvps o where o.booking_id = b.id and o.source = 'gymdesk_import' and (${plain("o.child_first || o.child_last")} = ${plain("p->>'hostName'")} or (o.parent_email <> '' and lower(o.parent_email) = p->>'hostEmail')));
      if other and kind = 'staff' then
        -- Staff moved or canceled the first party. It lets go of this time, and the new one is a party of its own.
        update party_bookings set gymdesk_ref = encode(sha256(convert_to(b.gymdesk_ref || ':' || b.id::text, 'UTF8')), 'hex'), import_batch = tool || ':missing', updated_at = now() where id = b.id;
        hit := 0;
      end if;
    end if;
    if hit = 0 then
      -- Staff moved a GymDesk party to this time, and then GymDesk did the same.
      select q.* into b from party_bookings q join party_slots t on t.id = q.slot_id
        where q.location_id = loc and q.source = 'gymdesk_import' and q.moved_at is not null and q.status not in ('cancelled', 'canceled')
          and t.starts_at = st and lower(q.host_email) = p->>'hostEmail' and lower(q.child_name) = lower(p->>'childName') for update of q;
      if found then seen := seen || b.id; update bring_over_counts set n = n + 1 where what = 'parties staff changed, left alone'; continue; end if;
      kind := 'new';
    end if;

    if kind <> 'staff' then
      select to_char(t.starts_at at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI') as at into r from party_slots t
        where t.location_id = loc and t.status <> 'inactive' and t.starts_at < st + span and t.ends_at > st
          and (exists (select 1 from party_orders o where o.slot_id = t.id and o.status = 'checking')
            or exists (select 1 from party_bookings q where q.slot_id = t.id and q.status not in ('cancelled', 'canceled')
              and q.gymdesk_ref is distinct from p->>'ref' and (q.source is distinct from 'gymdesk_import' or t.starts_at = st))) limit 1;
      if found then raise exception 'STOP: the GymDesk party on % at % and a party or a payment in the CRM at % want the same time. Nothing was changed.', p->>'date', p->>'time', r.at; end if;
      -- The time belongs to this party, whoever closed or opened it before.
      select * into s from party_slots where location_id = loc and starts_at = st and status <> 'inactive';
      if not found then select * into s from party_slots where location_id = loc and gymdesk_ref = p->>'ref' and starts_at = st; end if;
      if found then
        sid := s.id;
        update party_slots t set status = 'closed', held_at = null, closed_reason = 'gymdesk', updated_by = tool, updated_at = now(),
               gymdesk_ref = case when t.gymdesk_ref is null and not exists (select 1 from party_slots x where x.location_id = loc and x.gymdesk_ref = p->>'ref') then p->>'ref' else t.gymdesk_ref end
         where t.id = sid and (t.status <> 'closed' or t.closed_reason is distinct from 'gymdesk');
      else
        insert into party_slots (location_id, starts_at, ends_at, status, closed_reason, gymdesk_ref, created_by, updated_by, import_batch)
          values (loc, st, st + span, 'closed', 'gymdesk',
            case when not exists (select 1 from party_slots x where x.location_id = loc and x.gymdesk_ref = p->>'ref') then p->>'ref' end, tool, tool, tool)
          returning id into sid;
      end if;
      update party_slots set status = 'closed', held_at = null, closed_reason = 'gymdesk', closed_note = 'Overlaps a GymDesk party', updated_by = tool, updated_at = now()
       where location_id = loc and id <> sid and status in ('open', 'held') and starts_at < st + span and ends_at > st;
      get diagnostics changed = row_count;
      update bring_over_counts set n = n + changed where what = 'times closed';
    end if;

    if kind = 'new' then
      insert into party_bookings (slot_id, location_id, booking_key, host_name, host_email, host_phone, child_name, child_first, child_age, guest_count, status,
          payment_status, payment_source, source, gymdesk_ref, import_batch, access_key_hash, flow_state, party_starts_at, party_ends_at, brand, needs_check, needs_check_reason, created_by)
        values (sid, loc, 'pty_' || replace(gen_random_uuid()::text, '-', ''), p->>'hostName', p->>'hostEmail', p->>'hostPhone', p->>'childName', split_part(p->>'childName', ' ', 1), '',
          greatest(1, jsonb_array_length(p->'guests')), 'booked', 'paid', 'gymdesk', 'gymdesk_import', p->>'ref', mark,
          encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')), 'hex'), 'paid', st, st + span, 'goninja',
          p->>'needsCheck' <> '', nullif(p->>'needsCheck', ''), tool)
        returning id into bid;
      seen := seen || bid;
      update bring_over_counts set n = n + 1 where what = 'parties added';
    elsif other then
      bid := b.id;
      was := concat_ws(', ', b.child_name, b.host_name, nullif(b.host_email, ''), nullif(b.host_phone, ''));
      insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values (tool, 'party_other_family', 'party_booking', bid, loc,
        jsonb_build_object('text', 'Another family has this time in GymDesk now. Before: ' || was || '.', 'before', to_jsonb(b)));
      -- New links, so the first family and its guests cannot open the party of the second one.
      update party_bookings set import_batch = mark, updated_at = now(), host_name = p->>'hostName', host_email = p->>'hostEmail', host_phone = p->>'hostPhone',
          child_name = p->>'childName', child_first = split_part(p->>'childName', ' ', 1), child_last = default, child_age = '', second_child = null, allergies = default, notes = default,
          children_expected = null, guest_count = greatest(1, jsonb_array_length(p->'guests')), staff_changed_at = null,
          guest_code = replace(gen_random_uuid()::text, '-', ''), host_code = replace(gen_random_uuid()::text, '-', ''),
          payment_status = 'paid', payment_source = 'gymdesk', party_starts_at = st, party_ends_at = st + span,
          needs_check = true, needs_check_reason = concat_ws(' ', '${OTHER_FAMILY}', nullif(p->>'needsCheck', ''))
        where id = bid;
      update party_rsvps set status = 'cancelled' where booking_id = bid;
      update bring_over_counts set n = n + 1 where what = 'parties of another family now, to check';
    else
      bid := b.id;
      if b.import_batch is not distinct from mark then
        update bring_over_counts set n = n + 1 where what = case when kind = 'staff' then 'parties staff changed, left alone' else 'parties already here' end;
      elsif kind = 'staff' or b.staff_changed_at is not null then
        -- A new guest alone is not a reason to look. A new host or title is.
        update party_bookings set import_batch = mark, updated_at = now(),
            needs_check = needs_check or coalesce(split_part(b.import_batch, ':', 2) <> p->>'head', true),
            needs_check_reason = case when coalesce(split_part(b.import_batch, ':', 2) <> p->>'head', true) then '${CHANGED_REASON}' else needs_check_reason end
          where id = bid;
        update bring_over_counts set n = n + 1 where what = 'parties staff changed, left alone';
      else
        update party_bookings set import_batch = mark, updated_at = now(), host_name = p->>'hostName', host_email = p->>'hostEmail', host_phone = p->>'hostPhone',
            child_name = p->>'childName', child_first = split_part(p->>'childName', ' ', 1), guest_count = greatest(1, jsonb_array_length(p->'guests')),
            payment_status = 'paid', payment_source = 'gymdesk', party_starts_at = st, party_ends_at = st + span,
            needs_check = p->>'needsCheck' <> '' or (not same_host and lower(b.child_name) <> lower(p->>'childName')),
            needs_check_reason = nullif(concat_ws(' ', case when not same_host and lower(b.child_name) <> lower(p->>'childName') then '${OTHER_HOST}' end, nullif(p->>'needsCheck', '')), '')
          where id = bid;
        update bring_over_counts set n = n + 1 where what = 'parties updated';
      end if;
    end if;

    if kind = 'staff' and b.status in ('cancelled', 'canceled') then continue; end if;
    -- The two short links. A party that has them keeps them, unless another family has it now.
    if to_regprocedure('public.party_short_codes(uuid, boolean)') is not null then perform party_short_codes(bid, other and kind <> 'new'); end if;
    refs := '{}';
    for g in select value from jsonb_array_elements(p->'guests') loop
      refs := refs || (g->>'ref');
      select * into old from party_rsvps where gymdesk_ref = g->>'ref' for update;
      if not found then
        -- This family answered on the new guest link before GymDesk's list had it. It is one guest, not two.
        select o.* into old from party_rsvps o where o.booking_id = bid and o.gymdesk_ref is null and o.status = 'rsvp'
            and (${plain("o.child_first || o.child_last")} = ${plain("(g->>'first') || (g->>'last')")}
              -- Another name with the same email may be a brother or sister, so it is a guest of its own. Only less of the last name, or the parent's own name, is the same one.
              or (((g->>'email' <> '' and lower(o.parent_email) = g->>'email' and ${plain('o.child_first')} = ${plain("g->>'first'")} and (starts_with(${plain('o.child_last')}, ${plain("g->>'last'")}) or starts_with(${plain("g->>'last'")}, ${plain('o.child_last')})))
                or ${plain("o.parent_name")} = ${plain("(g->>'first') || (g->>'last')")}) and o.is_birthday_child = (g->>'isChild')::boolean and not exists (
                select 1 from jsonb_array_elements(p->'guests') n(x) where ${plain("o.child_first || o.child_last")} = ${plain("(n.x->>'first') || (n.x->>'last')")})))
          order by ${plain("o.child_first || o.child_last")} = ${plain("(g->>'first') || (g->>'last')")} desc, lower(o.parent_email) = g->>'email' desc, o.created_at limit 1 for update of o;
        if found then
          update party_rsvps set gymdesk_ref = g->>'ref', is_birthday_child = is_birthday_child or (g->>'isChild')::boolean, staff_changed_at = coalesce(staff_changed_at, now()),
              listed_as = jsonb_build_object('child_first', g->>'first', 'child_last', g->>'last', 'parent_email', g->>'email', 'parent_phone', nullif(g->>'phone', ''), 'is_birthday_child', (g->>'isChild')::boolean) where id = old.id;
          continue;
        end if;
        insert into party_rsvps (booking_id, child_first, child_last, child_age, parent_name, parent_email, parent_phone, status, waiver_document_code, guest_token_hash,
            source, gymdesk_ref, import_batch, is_birthday_child)
          values (bid, g->>'first', g->>'last', '', '', g->>'email', nullif(g->>'phone', ''), 'rsvp', case when (g->>'isChild')::boolean then 'birthday_waiver_host' else 'birthday_waiver_guest' end, g->>'ref',
            'gymdesk_import', g->>'ref', tool, (g->>'isChild')::boolean);
        update bring_over_counts set n = n + 1 where what = 'guests added';
      elsif old.staff_changed_at is null then
        update party_rsvps set status = 'rsvp', child_first = g->>'first', child_last = g->>'last', parent_email = g->>'email', parent_phone = nullif(g->>'phone', ''), is_birthday_child = (g->>'isChild')::boolean
          where id = old.id and (status, child_first, child_last, parent_email, coalesce(parent_phone, ''), is_birthday_child)
            is distinct from ('rsvp', g->>'first', g->>'last', g->>'email', g->>'phone', (g->>'isChild')::boolean);
        get diagnostics changed = row_count;
        update bring_over_counts set n = n + changed where what = 'guests updated';
      end if;
    end loop;
    update party_rsvps set status = 'cancelled' where booking_id = bid and source = 'gymdesk_import' and staff_changed_at is null and status <> 'cancelled' and not (gymdesk_ref = any (refs));
    get diagnostics changed = row_count;
    update bring_over_counts set n = n + changed where what = 'guests taken off';
  end loop;

  -- A file with something wrong in it must not cancel a party or open its time, so a person looks.
  update party_bookings q set needs_check = true, needs_check_reason = '${MISSING_REASON}', import_batch = tool || ':missing', updated_at = now()
    from party_slots t
   where t.id = q.slot_id and q.location_id = loc and q.source = 'gymdesk_import' and q.status not in ('cancelled', 'canceled') and not (q.id = any (seen))
     and t.starts_at >= (d->>'asOf')::timestamp at time zone 'America/Chicago' and q.import_batch is distinct from tool || ':missing';
  get diagnostics changed = row_count;
  update bring_over_counts set n = n + changed where what = 'parties not in this list, to check';

  -- Held in GymDesk, or not clear there. Closed the first time only: after that the desk decides.
  for p in select value || jsonb_build_object('note', 'Held in GymDesk') from jsonb_array_elements(d->'holds')
      union all select value || jsonb_build_object('note', 'The GymDesk list is not clear for this time') from jsonb_array_elements(d->'blocked') loop
    st := ((p->>'date') || ' ' || (p->>'time'))::timestamp at time zone 'America/Chicago';
    if exists (select 1 from party_slots where location_id = loc and starts_at = st and import_batch = tool || ':hold') then
      update bring_over_counts set n = n + 1 where what = 'times left alone';
      continue;
    end if;
    if exists (select 1 from party_slots t where t.location_id = loc and t.status <> 'inactive' and t.starts_at < st + span and t.ends_at > st
        and (exists (select 1 from party_orders o where o.slot_id = t.id and o.status = 'checking')
          -- A party from an earlier list keeps its time closed by itself, and is marked below when its title is gone.
          or exists (select 1 from party_bookings q where q.slot_id = t.id and q.status not in ('cancelled', 'canceled') and (q.moved_at is not null or q.source is distinct from 'gymdesk_import')))) then
      -- The desk sold a party next to a camp or a class. That is for the desk to know.
      if (p->>'other')::boolean then update bring_over_counts set n = n + 1 where what = 'times left alone'; continue; end if;
      raise exception 'STOP: GymDesk holds % at %, and the CRM has a party or a payment then. Nothing was changed.', p->>'date', p->>'time';
    end if;
    update party_slots set status = 'closed', held_at = null, closed_reason = 'gymdesk', closed_note = p->>'note', updated_by = tool, updated_at = now(),
        import_batch = case when starts_at = st then tool || ':hold' else import_batch end
      where location_id = loc and starts_at < st + span and ends_at > st and (status in ('open', 'held') or (status = 'closed' and starts_at = st));
    if not exists (select 1 from party_slots where location_id = loc and starts_at = st and status <> 'inactive') then
      insert into party_slots (location_id, starts_at, ends_at, status, closed_reason, closed_note, created_by, updated_by, import_batch)
        values (loc, st, st + span, 'closed', 'gymdesk', p->>'note', tool, tool, tool || ':hold');
    end if;
    update bring_over_counts set n = n + 1 where what = 'times closed';
  end loop;

  -- A time staff opened, closed, or removed stays that way. A time nobody ever touched that was
  -- put away by migration 210 was made up, so it does not count as one.
  for p in select value from jsonb_array_elements(d->'closed') loop
    st := ((p->>'date') || ' ' || (p->>'time'))::timestamp at time zone 'America/Chicago';
    update party_slots set status = 'closed', closed_reason = 'staff', closed_note = 'Closed in GymDesk', updated_by = tool, updated_at = now()
      where location_id = loc and starts_at = st and status = 'open' and coalesce(updated_by, created_by, tool) = tool;
    get diagnostics changed = row_count;
    if changed = 0 and not exists (select 1 from party_slots t where t.location_id = loc and t.starts_at = st and (t.status <> 'inactive' or t.created_by is not null or t.updated_by is not null))
        and not exists (select 1 from party_slots t where t.location_id = loc and t.status <> 'inactive' and t.starts_at < st + span and t.ends_at > st) then
      insert into party_slots (location_id, starts_at, ends_at, status, closed_reason, closed_note, created_by, updated_by, import_batch)
        values (loc, st, st + span, 'closed', 'staff', 'Closed in GymDesk', tool, tool, tool);
      changed := 1;
    end if;
    update bring_over_counts set n = n + 1 where what = case when changed = 0 then 'times left alone' else 'times closed' end;
  end loop;

  for p in select value from jsonb_array_elements(d->'open') loop
    st := ((p->>'date') || ' ' || (p->>'time'))::timestamp at time zone 'America/Chicago';
    insert into party_slots (location_id, starts_at, ends_at, status, created_by, updated_by, import_batch)
      select loc, st, st + span, 'open', tool, tool, tool
       where st > now()
         and not exists (select 1 from party_slots t where t.location_id = loc and t.starts_at = st and (t.status <> 'inactive' or t.created_by is not null or t.updated_by is not null))
         and not exists (select 1 from party_slots t where t.location_id = loc and t.status <> 'inactive' and t.starts_at < st + span and t.ends_at > st);
    get diagnostics changed = row_count;
    update bring_over_counts set n = n + 1 where what = case when changed = 0 then 'times left alone' else 'times opened' end;
  end loop;

  select count(*) into hit from party_slots o join party_slots c on c.location_id = loc and c.id <> o.id and c.status = 'closed' and ${takenSql('c')}
     and c.starts_at < o.ends_at and c.ends_at > o.starts_at where o.location_id = loc and o.status in ('open', 'held') and o.starts_at > now();
  if hit > 0 then raise exception 'STOP: % open times overlap a time that is taken. Nothing was changed.', hit; end if;
end $bring$;
select what, n from bring_over_counts
union all select 'NOW: parties from GymDesk', count(*)::integer from party_bookings b join party_slots s on s.id = b.slot_id where b.location_id = '${plan.locationId}' and b.source = 'gymdesk_import' and b.status = 'booked' and s.starts_at >= '${plan.asOf}'::timestamp at time zone 'America/Chicago'
union all select 'NOW: open times', count(*)::integer from party_slots where location_id = '${plan.locationId}' and status = 'open' and starts_at > now()
union all select 'NOW: closed times without a party', count(*)::integer from party_slots s where s.location_id = '${plan.locationId}' and s.status = 'closed' and s.starts_at > now() and not exists (select 1 from party_bookings b where b.slot_id = s.id and b.status = 'booked');
commit;
`;
}
