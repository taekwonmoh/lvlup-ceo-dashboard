/**
 * Camps, no-school days, and Parent Night Out that were booked in GymDesk, for one Go Ninja
 * location: reads the bookings file, and the payments file when there is one, and writes SQL.
 * Nothing here connects to anything, sends anything, or charges anything. What was paid stays a
 * note on the list and is never CRM income. Counts and problems never hold a name.
 */
import { createHash } from 'node:crypto';
import { parseExportDate, parseExportDateTime, parseMoneyCents } from './gymdesk-export.ts';
import { isDay, isGnLocation, KIND_NAMES, nameWords, plusDays, sameName, tidy, weekdayOf, type GnLocation, type Kind } from './gn-words.ts';
import { parseCsv } from './qbo-export.ts';

/** Who made a row, so one that staff changed is told apart from one this tool made. */
export const TOOL = 'gymdesk-bring-over';

/** Camp doors open at 7:45. Pickup is 4:30 in Waunakee and 4:00 in Verona, as goninja.net says. */
const OPENS = '07:45';
const SUMMER_ENDS: Record<GnLocation, string> = { goninjaW: '16:30', goninjaV: '16:00' };

/** The 2027 dates on goninja.net and in the Dec 25, 2026 file. Waunakee has no camp the week of July 5. */
const MONDAYS: Record<GnLocation, string[]> = {
  goninjaW: ['2027-06-14', '2027-06-21', '2027-06-28', '2027-07-12', '2027-07-19', '2027-07-26', '2027-08-02', '2027-08-09', '2027-08-16', '2027-08-23'],
  goninjaV: ['2027-07-26', '2027-08-02', '2027-08-09', '2027-08-16', '2027-08-23'],
};
const NO_SCHOOL: Record<GnLocation, string[]> = {
  goninjaW: ['2027-01-18', '2027-01-29', '2027-02-26', '2027-03-19', '2027-04-30', '2027-05-28'],
  goninjaV: [],
};
/** On the owner's 2027 wall calendar without a location, so they are only named here. A manager adds each one with "Add a date". */
export const NIGHTS_WITHOUT_A_PLACE = ['2027-02-13', '2027-04-10', '2027-04-30', '2027-08-07'];

export type BroughtDate = { ref: string; kind: Kind; name: string; days: { on: string; start: string | null; end: string | null }[] };
export type BroughtKid = { ref: string; refs: string[]; gymdeskIds: string[]; first: string; last: string; email: string; phone: string };
export type BroughtSpot = { kid: string; date: string; paidHow: 'gymdesk' | 'not_paid'; paidCents: number | null; paidNote: string };
export type Problem = { date: string; code: string; text: string };
export type BringOver = {
  locationId: GnLocation; asOf: string; hasList: boolean; dates: BroughtDate[]; kids: BroughtKid[]; spots: BroughtSpot[]; problems: Problem[];
  counts: { rows: number; past: number; passes: number; twice: number; leftOut: Record<string, number>; planned: number };
};

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const refOf = (kind: Kind, first: string) => `${kind}:${first}`;
const NEEDED = ['Session', 'Date', 'Time', 'Member ID', 'Name', 'Email', 'Phone'];
const PAID = ['Member ID', 'Description', 'Status', 'Processing Fee', 'Total', 'Refunded'];

function week(first: string, last: string, end: string): BroughtDate['days'] {
  const days = [];
  for (let on = first; on <= last; on = plusDays(on, 1)) if (weekdayOf(on) % 6) days.push({ on, start: OPENS, end });
  return days;
}

/** The camp weeks and no-school days of 2027, 40 spots each. Nobody sees them until an owner turns the location on. */
export function plannedDates(locationId: GnLocation): BroughtDate[] {
  return [
    ...NO_SCHOOL[locationId].map(on => ({ ref: refOf('no_school_day', on), kind: 'no_school_day' as const, name: KIND_NAMES.no_school_day, days: [{ on, start: OPENS, end: null }] })),
    ...MONDAYS[locationId].map((on, i) => ({ ref: refOf('summer_week', on), kind: 'summer_week' as const, name: `Summer Camp Week ${i + 1}`, days: week(on, plusDays(on, 4), SUMMER_ENDS[locationId]) })),
  ];
}

function table(csv: string, needed: string[], what: string) {
  const [head, ...body] = parseCsv(csv);
  const names = (head || []).map(name => tidy(name).toLowerCase());
  const missing = needed.filter(name => !names.includes(name.toLowerCase()));
  if (missing.length) throw new Error(`This is not a GymDesk ${what} file. Missing column: ${missing.join(', ')}.`);
  return body.filter(row => row.some(cell => cell.trim())).map((row, i) => ({ line: i + 2, get: (name: string) => tidy(row[names.indexOf(name.toLowerCase())] || '') }));
}

/** Parties and the rest are only counted. The words never quote the title, which may hold a name. */
function leftOutKind(session: string): string {
  if (/birthday|reserved for|available for booking/i.test(session)) return 'birthday parties and party times';
  if (/after.?school/i.test(session)) return 'after-school';
  if (/academy|mvmt|movement/i.test(session)) return 'Movement Academy';
  return 'other';
}

type Read = { kind: Kind; first: string; last: string; number: number; time: string } | { pass: true; weeks: number | null } | null;

/** What a row of the file is for. A camp that cannot be read stops everything: a child would be missing. */
function readSession(session: string, dateText: string, timeText: string, line: number): Read {
  const night = /night out|\bPNOs?\b/i.test(session), noSchool = /no.?school/i.test(session), camp = /\bcamps?\b/i.test(session);
  if (/birthday/i.test(session) || !(night || noSchool || camp)) return null;
  const bad = (): never => { throw new Error(`Line ${line} is a camp or a night with a date that cannot be read. Nothing was written.`); };
  if (camp && /\bpass\b/i.test(session)) return { pass: true, weeks: Number(session.match(/all (\d+) weeks/i)?.[1]) || null };
  const on = parseExportDate(dateText) || bad();
  if (!isDay(on)) bad();
  const time = parseExportDateTime('1/1/2000 ' + timeText)?.time || '';
  if (night || noSchool) return { kind: night ? 'parent_night_out' : 'no_school_day', first: on, last: on, number: 0, time };
  const range = session.match(/week\s*(\d+)\s*\((\d{1,2})\/(\d{1,2})\s*[-–]\s*(\d{1,2})\/(\d{1,2})\)/i);
  if (!range) return bad();
  const at = (month: string, day: string) => `${on.slice(0, 4)}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const [first, last] = [at(range[2], range[3]), at(range[4], range[5])];
  if (first !== on || !isDay(last) || last < first || last > plusDays(first, 6)) bad();
  return { kind: 'summer_week', first, last, number: Number(range[1]), time };
}

type Person = { ids: string[]; name: string; email: string; phone: string };
type Booking = Omit<BroughtSpot, 'kid'> & { person: Person; first: string };

export function planBringOver(input: { locationId: string; csv?: string | null; payments?: string | null; asOf: string }): BringOver {
  const { locationId, asOf } = input;
  if (!isGnLocation(locationId)) throw new Error('The location must be goninjaW or goninjaV.');
  if (!isDay(asOf)) throw new Error('The as-of date must be like 2027-01-10.');
  const problems: Problem[] = [], leftOut: Record<string, number> = {};
  const problem = (date: string, code: string, text: string) => problems.push({ date, code, text });
  let past = 0, passes = 0, twice = 0;
  const lastDay = (date: BroughtDate) => date.days[date.days.length - 1].on;
  const dates = new Map(plannedDates(locationId).filter(date => lastDay(date) >= asOf).map(date => [date.ref, date]));
  const planned = dates.size;
  const rows = input.csv == null ? [] : table(input.csv, NEEDED, 'bookings');
  if (input.csv != null && !rows.length) throw new Error('The file has no rows. Nothing was written.');
  const read = rows.map(row => ({ row, what: readSession(row.get('Session'), row.get('Date'), row.get('Time'), row.line) }));

  // The dates first, so a pass finds every week.
  for (const { what } of read) {
    if (!what || 'pass' in what) continue;
    const known = plannedDates(locationId).find(date => date.ref === refOf(what.kind, what.first));
    const number = known?.name.match(/Week (\d+)$/)?.[1];
    if (what.kind === 'summer_week' && what.first.startsWith('2027') && (!known || Number(number) !== what.number)) throw new Error('A camp week in this file is not a week of this location. Check that the file is for this location. Nothing was written.');
    if (what.last < asOf || dates.has(refOf(what.kind, what.first))) continue;
    if (what.kind === 'no_school_day' && what.first.startsWith('2027')) problem(what.first, 'new_date', 'This no-school day is in the file and was not planned. It was added.');
    dates.set(refOf(what.kind, what.first), {
      ref: refOf(what.kind, what.first), kind: what.kind, name: what.kind === 'summer_week' ? `Summer Camp Week ${what.number}` : KIND_NAMES[what.kind],
      days: what.kind === 'summer_week' ? week(what.first, what.last, SUMMER_ENDS[locationId]) : [{ on: what.first, start: what.time || null, end: null }],
    });
  }

  const paid = readPayments(input.payments);
  const bookings: Booking[] = [];
  for (const { row, what } of read) {
    if (!what) { const kind = leftOutKind(row.get('Session')); leftOut[kind] = (leftOut[kind] || 0) + 1; continue; }
    const day = parseExportDate(row.get('Date')) || '';
    const weeks = [...dates.values()].filter(date => date.kind === 'summer_week' && date.days[0].on.startsWith(day.slice(0, 4)));
    if ('pass' in what ? !weeks.length : what.last < asOf) { past += 1; continue; }
    // "Sample, Ivy" is Ivy Sample.
    const name = row.get('Name').replace(/^([^,]+), ?([^,]+)$/, '$2 $1');
    const id = row.get('Member ID');
    if (!nameWords(name).length) { problem(day, 'no_name', 'Somebody on this date has no name in the file. They were not added. Look in GymDesk.'); continue; }
    const person: Person = { ids: id ? [id] : [], name, email: row.get('Email').toLowerCase(), phone: phoneOf(row.get('Phone')) };
    const money = paid && paid(id, row.get('Session'), row.get('Date'));
    const flag = !money ? '' : money.found === 0 ? 'No payment was found in GymDesk. Please check.' : money.found > 1 ? 'GymDesk has more than one payment for this. Please check.' : money.refunded ? 'GymDesk shows money was given back. Please check.' : '';
    if (flag) problem(day, money!.found === 0 ? 'no_payment' : money!.found > 1 ? 'two_payments' : 'refunded', flag);
    const cents = money && money.found === 1 ? money.cents : null;
    const paidHow = money?.found === 0 ? 'not_paid' : 'gymdesk';
    if ('pass' in what) {
      passes += 1;
      const planned = MONDAYS[locationId].filter(first => first.startsWith(day.slice(0, 4))).length;
      if (what.weeks && planned && what.weeks !== planned) problem(day, 'pass_weeks', `The pass says ${what.weeks} weeks and there are ${planned}. The child was put on every week.`);
      for (const date of weeks) bookings.push({ person, date: date.ref, first: date.days[0].on, paidHow, paidCents: null, paidNote: flag || `Summer pass for every week${cents == null ? '' : `, $${(cents / 100).toFixed(2)} for all of them`}.` });
    } else bookings.push({ person, date: refOf(what.kind, what.first), first: what.first, paidHow, paidCents: flag ? null : cents, paidNote: flag });
  }

  const kids = joinPeople(bookings, locationId, problem);
  const spots = new Map<string, BroughtSpot>();
  for (const { person, first: _, ...place } of bookings) {
    const kid = kids.get(person)!.ref, key = kid + place.date, there = spots.get(key);
    if (there) twice += 1;
    // Twice on one date is one place, and the payment that was found is the one to show.
    if (!there || (there.paidCents == null && place.paidCents != null)) spots.set(key, { kid, ...place });
  }
  const order = [...dates.values()].sort((a, b) => a.days[0].on.localeCompare(b.days[0].on) || a.ref.localeCompare(b.ref));
  return {
    locationId, asOf, hasList: input.csv != null, dates: order, kids: [...new Set(kids.values())].sort((a, b) => a.ref.localeCompare(b.ref)),
    spots: [...spots.values()].sort((a, b) => (a.date + a.kid).localeCompare(b.date + b.kid)), problems: problems.sort((a, b) => a.date.localeCompare(b.date) || a.code.localeCompare(b.code)),
    counts: { rows: rows.length, past, passes, twice, leftOut, planned },
  };
}

const phoneOf = (text: string): string => {
  const digits = text.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : text;
};

/**
 * One child is one GymDesk number. GymDesk also has some children twice, under After School and
 * under the camp, and then an allergy typed on one would be missing on the other. The same name
 * with the same email, or with no email on one of them, is one child.
 */
function joinPeople(bookings: Booking[], locationId: string, problem: (date: string, code: string, text: string) => void): Map<Person, BroughtKid> {
  const groups: Person[][] = [];
  for (const { person } of bookings) {
    if (groups.some(group => group.includes(person))) continue;
    const near = groups.filter(group => group.some(other => person.ids.some(id => other.ids.includes(id)) || (sameName(person.name, other.name) && (!person.email || !other.email || person.email === other.email))));
    // A child without an email who could be either of two is not guessed.
    const sure = near.find(group => group.some(other => person.ids.some(id => other.ids.includes(id)))) || (near.length === 1 ? near[0] : null);
    if (sure) sure.push(person); else groups.push([person]);
  }
  const out = new Map<Person, BroughtKid>();
  groups.forEach((group, i) => {
    if (groups.slice(0, i).some(other => sameName(other[0].name, group[0].name))) problem(bookings.find(booking => group.includes(booking.person))!.first, 'same_name', 'Two children have the same name and different emails. They were kept apart. Look whether it is one child.');
    const ids = [...new Set(group.flatMap(person => person.ids))].sort();
    const refs = ids.length ? ids.map(id => sha(['gn-kid', locationId, id].join('\n'))) : [sha(['gn-kid', locationId, nameWords(group[0].name).join(' '), group[0].email].join('\n'))];
    const named = group.find(person => person.email) || group[0], words = named.name.split(' ');
    const kid: BroughtKid = { ref: refs[0], refs, gymdeskIds: ids, first: words[0], last: words.slice(1).join(' '), email: named.email, phone: group.find(person => person.phone)?.phone || '' };
    for (const person of group) out.set(person, kid);
  });
  return out;
}

/** GymDesk writes the booking's title and day into the payment. The card fee is not part of the price. */
function readPayments(csv: string | null | undefined) {
  if (csv == null) return null;
  const rows = table(csv, PAID, 'payments').filter(row => /camp|night out|PNO/i.test(row.get('Description')) && /^(paid|refunded)$/i.test(row.get('Status')));
  return (memberId: string, session: string, date: string): { found: number; cents: number; refunded: boolean } => {
    const mine = rows.filter(row => memberId && row.get('Member ID') === memberId && row.get('Description').includes(`${session} - ${date}`));
    const cents = (name: string) => (mine.length === 1 ? parseMoneyCents(mine[0].get(name)) || 0 : 0);
    return { found: mine.length, cents: cents('Total') - cents('Processing Fee'), refunded: cents('Refunded') !== 0 || mine.some(row => /^refunded$/i.test(row.get('Status'))) };
  };
}

/** For the screen and problems.txt. Dates and counts only. */
export function reportLines(plan: BringOver): string[] {
  const c = plan.counts;
  const on = (ref: string) => plan.spots.filter(spot => spot.date === ref).length;
  return [
    'Location: ' + plan.locationId, 'From: ' + plan.asOf,
    ...(plan.hasList ? [
      'Rows in the file: ' + c.rows, 'Left out, in the past: ' + c.past, ...Object.entries(c.leftOut).sort().map(([kind, n]) => `Left out, ${kind}: ${n}`),
      'Children: ' + plan.kids.length, 'Passes for every week: ' + c.passes, 'Same child twice on one date: ' + c.twice, 'Places on a list: ' + plan.spots.length,
    ] : ['No bookings file. Only the dates are made.']),
    'Dates: ' + plan.dates.length, ...plan.dates.map(date => `  ${date.days[0].on} ${date.name}: ${on(date.ref)}`),
    ...(NIGHTS_WITHOUT_A_PLACE.some(day => day >= plan.asOf) ? ['Parent Night Out dates without a location. Not made. A manager adds them with "Add a date": ' + NIGHTS_WITHOUT_A_PLACE.filter(day => day >= plan.asOf).join(', ')] : []),
    'Problems: ' + plan.problems.length, ...plan.problems.map(row => `  ${row.date} ${row.code}: ${row.text}`),
  ];
}

const MISSING = 'Not in the newest GymDesk list. It may be canceled or moved there. Please check.';

/** Every character that could end the quoted text is written as an escape. */
const inSql = (value: unknown): string => JSON.stringify(value).replace(/[^\x20-\x7e]|[$']/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));

export const isCheckCode = (code: string) => /^[0-9A-F]{8}$/.test(code);

/**
 * One transaction. Without a code it is the check: it does everything, prints the counts and a
 * check code, and takes it all back. With the code it saves, but only when the counts and the
 * list are exactly what the check printed. It reads what the CRM has now, so the same SQL can be
 * run twice, and SQL from a newer file can follow it. It needs migrations 221 to 223.
 */
export function bringOverSql(plan: BringOver, code: string | null = null): string {
  if (code !== null && !isCheckCode(code)) throw new Error('The check code is 8 letters and numbers. Copy it from the check run.');
  const data = inSql({ locationId: plan.locationId, asOf: plan.asOf, hasList: plan.hasList, dates: plan.dates, kids: plan.kids, spots: plan.spots });
  return `-- PRIVATE: this file holds names. Delete it when you are done.
-- GymDesk camps and nights for ${plan.locationId}, from ${plan.asOf}. Sends nothing and charges nothing.
-- ${code === null ? 'THE CHECK: it saves nothing. psql -v ON_ERROR_STOP=1 -f check.sql' : 'Saves, when nothing changed since the check. psql -v ON_ERROR_STOP=1 -f apply.sql'}
begin;
set local lock_timeout = '10s';
create temp table bring_over_counts (at integer generated always as identity, what text primary key, n integer not null default 0) on commit drop;
insert into bring_over_counts (what) values ('dates added'), ('dates already here'), ('children added'), ('children updated'), ('children already here'), ('children linked to a student'),
  ('places added'), ('places updated'), ('places already here'), ('places staff changed or took off, left alone'), ('places on a canceled date, left out'), ('places not in this list, to check');
create temp table bring_over_code (code text) on commit drop;
do $bring$
declare
  d constant jsonb := $data$${data}$data$::jsonb;
  tool constant text := '${TOOL}';
  loc constant text := d->>'locationId';
  expected constant text := ${code === null ? 'null' : `'${code}'`};
  p jsonb; k gn_kids%rowtype; s gn_sessions%rowtype; o gn_spots%rowtype;
  sid uuid; kid uuid; student uuid; hits integer; seen uuid[] := '{}'; refs text[]; changes integer; made text;
begin
  perform 1 from locations where id = loc;
  if not found then raise exception 'STOP: there is no location %.', loc; end if;
  -- In the same order as the pages, and after whoever is saving now.
  lock table gn_sessions, gn_kids, gn_spots in exclusive mode;

  for p in select value from jsonb_array_elements(d->'dates') loop
    select * into s from gn_sessions where location_id = loc and gymdesk_ref = p->>'ref';
    if not found then
      -- Somebody added the same date by hand. It is that date.
      select x.* into s from gn_sessions x where x.location_id = loc and x.kind = p->>'kind' and x.gymdesk_ref is null
        and (select min(y.on_day) from gn_session_days y where y.session_id = x.id) = (p->'days'->0->>'on')::date order by (x.status = 'on') desc, x.created_at limit 1;
      if found then update gn_sessions set gymdesk_ref = p->>'ref' where id = s.id; end if;
    end if;
    if found then
      update bring_over_counts set n = n + 1 where what = 'dates already here';
    else
      insert into gn_sessions (location_id, kind, name, source, gymdesk_ref, created_by, updated_by) values (loc, p->>'kind', p->>'name', 'gymdesk', p->>'ref', tool, tool) returning id into sid;
      insert into gn_session_days (session_id, on_day, start_time, end_time)
        select sid, (x->>'on')::date, (x->>'start')::time, (x->>'end')::time from jsonb_array_elements(p->'days') x;
      update bring_over_counts set n = n + 1 where what = 'dates added';
    end if;
  end loop;

  for p in select value from jsonb_array_elements(d->'kids') loop
    refs := array(select jsonb_array_elements_text(p->'refs'));
    -- The student with this GymDesk number here, or this name and the email of a parent. Only when it is one, and the name is the same.
    select count(distinct m.id), (array_agg(m.id))[1] into hits, student from members m
      where m.location_id = loc and lower(btrim(m.first_name)) = lower(p->>'first') and lower(btrim(m.last_name)) = lower(p->>'last')
        and (exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id where mm.member_id = m.id and ms.location_id = loc
                       and ms.gymdesk_member_id in (select jsonb_array_elements_text(p->'gymdeskIds')))
          or (p->>'email' <> '' and exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id and lower(g.email) = p->>'email')));
    if hits <> 1 then student := null; end if;
    select * into k from gn_kids where gymdesk_ref = any (refs) order by array_position(refs, gymdesk_ref) limit 1;
    if not found and student is not null then select * into k from gn_kids where member_id = student; end if;
    if k.id is not null then
      changes := 0;
      if k.member_id is null and student is not null and not exists (select 1 from gn_kids where member_id = student) then
        update gn_kids set member_id = student, updated_at = clock_timestamp() where id = k.id;
        update bring_over_counts set n = n + 1 where what = 'children linked to a student';
      end if;
      if k.gymdesk_ref is null then update gn_kids set gymdesk_ref = p->>'ref' where id = k.id; end if;
      if k.source = 'gymdesk' and k.staff_changed_at is null then
        update gn_kids set first_name = p->>'first', last_name = p->>'last', parent_email = nullif(p->>'email', ''), parent_phone = nullif(p->>'phone', ''), updated_at = clock_timestamp()
          where id = k.id and (first_name, last_name, coalesce(parent_email, ''), coalesce(parent_phone, '')) is distinct from (p->>'first', p->>'last', p->>'email', p->>'phone');
        get diagnostics changes = row_count;
      end if;
      update bring_over_counts set n = n + 1 where what = case when changes > 0 then 'children updated' else 'children already here' end;
    else
      insert into gn_kids (location_id, member_id, first_name, last_name, parent_email, parent_phone, source, gymdesk_ref, created_by, updated_by)
        values (loc, student, p->>'first', p->>'last', nullif(p->>'email', ''), nullif(p->>'phone', ''), 'gymdesk', p->>'ref', tool, tool);
      update bring_over_counts set n = n + 1 where what = 'children added';
      if student is not null then update bring_over_counts set n = n + 1 where what = 'children linked to a student'; end if;
    end if;
    k := null;
  end loop;

  for p in select x.value || jsonb_build_object('refs', q.value->'refs') from jsonb_array_elements(d->'spots') x join jsonb_array_elements(d->'kids') q on q.value->>'ref' = x.value->>'kid' loop
    select * into s from gn_sessions where location_id = loc and gymdesk_ref = p->>'date';
    refs := array(select jsonb_array_elements_text(p->'refs'));
    select id into kid from gn_kids where gymdesk_ref = any (refs) order by array_position(refs, gymdesk_ref) limit 1;
    if s.id is null or kid is null then raise exception 'STOP: a date or a child was not found after it was saved. Nothing was changed.'; end if;
    select * into o from gn_spots where session_id = s.id and kid_id = kid order by (status = 'on') desc, created_at desc limit 1;
    if found then
      seen := seen || o.id;
      if o.status = 'off' or o.staff_changed_at is not null or o.source <> 'gymdesk' then
        update bring_over_counts set n = n + 1 where what = 'places staff changed or took off, left alone';
      else
        update gn_spots set paid_how = p->>'paidHow', paid_cents = (p->>'paidCents')::integer, paid_note = nullif(p->>'paidNote', ''), note = nullif(note, '${MISSING}'), updated_at = clock_timestamp()
          where id = o.id and (paid_how, paid_cents, coalesce(paid_note, ''), coalesce(note, '')) is distinct from (p->>'paidHow', (p->>'paidCents')::integer, p->>'paidNote', coalesce(nullif(note, '${MISSING}'), ''));
        get diagnostics changes = row_count;
        update bring_over_counts set n = n + 1 where what = case when changes > 0 then 'places updated' else 'places already here' end;
      end if;
    elsif s.status <> 'on' then
      update bring_over_counts set n = n + 1 where what = 'places on a canceled date, left out';
    else
      insert into gn_spots (session_id, kid_id, paid_how, paid_cents, paid_note, source, gymdesk_ref, created_by, updated_by)
        values (s.id, kid, p->>'paidHow', (p->>'paidCents')::integer, nullif(p->>'paidNote', ''), 'gymdesk', p->>'kid', tool, tool) returning id into sid;
      seen := seen || sid;
      update bring_over_counts set n = n + 1 where what = 'places added';
    end if;
  end loop;

  -- A file with something wrong in it must not take a child off a camp, so a person looks.
  if (d->>'hasList')::boolean then
    update gn_spots q set note = '${MISSING}', updated_at = clock_timestamp() from gn_sessions x
      where x.id = q.session_id and x.location_id = loc and q.source = 'gymdesk' and q.status = 'on' and q.staff_changed_at is null and q.note is null and not (q.id = any (seen))
        and (select max(y.on_day) from gn_session_days y where y.session_id = x.id) >= (d->>'asOf')::date;
    get diagnostics changes = row_count;
    update bring_over_counts set n = n + changes where what = 'places not in this list, to check';
  end if;

  select coalesce(sum(n), 0) into changes from bring_over_counts where what ~ '(added|updated|linked to a student|to check)$';
  insert into bring_over_counts (what, n)
    select 'NOW: ' || min(y.on_day)::text || ' ' || x.name || case when x.status = 'on' then '' else ' (canceled)' end || case when count(*) over (partition by min(y.on_day), x.name, x.status) > 1 then ' ' || left(x.id::text, 8) else '' end,
           (select count(*) from gn_spots q where q.session_id = x.id and q.status = 'on')
      from gn_sessions x join gn_session_days y on y.session_id = x.id where x.location_id = loc group by x.id having max(y.on_day) >= (d->>'asOf')::date order by min(y.on_day), x.kind, x.id;
  select upper(left(encode(sha256(convert_to(d::text || string_agg(what || '=' || n, ';' order by at), 'UTF8')), 'hex'), 8)) into made from bring_over_counts;
  if expected is not null and changes > 0 and expected <> made then
    raise exception 'STOP: this is not what the check showed. The file, the tool, or the lists in the CRM changed since. Run the check again. Nothing was changed.';
  end if;
  if changes > 0 then
    insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values (tool, 'gn_bring_over', 'gn_settings', null, loc,
      jsonb_build_object('text', 'Brought camps and nights over from GymDesk.', 'counts', (select jsonb_object_agg(what, n) from bring_over_counts)));
  end if;
  insert into bring_over_code values (made);
end $bring$;
select what, n from bring_over_counts order by at;
select 'Check code' as what, code from bring_over_code;
${code === null ? 'rollback;' : 'commit;'}
`;
}
