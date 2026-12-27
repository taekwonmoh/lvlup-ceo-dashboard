/**
 * The last copy of class bookings from GymDesk, for the four LVLUP schools.
 *
 * It reads one GymDesk bookings file for each school and writes SQL. It never connects to a
 * database, and the SQL sends nothing and charges nothing. The full importer
 * (registrations-import.ts) must not be used for this: it also rewrites the classes, and would
 * bring Verona's old times back. This one never changes a class.
 *
 * The SQL does the matching, because only the database knows the students and the classes:
 *   check.sql  reads, reports, and prints a code. The transaction is read only.
 *   apply.sql  does the same again under a lock, and stops unless its own code is that code.
 *
 * GymDesk writes one line for each class date, also for somebody who booked every week, and it
 * lists only bookings that still stand. So a copied booking that is gone from the file was canceled.
 */
import { ORDINARY_CLASS } from './attendance-days.ts';
import { parseExportDate, parseExportDateTime } from './gymdesk-export.ts';
import { parseTable } from './gymdesk.ts';
import { classifySessionName, normName, parseClock, registrationRef, sha } from './registrations-import.ts';

export const COPY_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'] as const;
export type CopySchool = (typeof COPY_SCHOOLS)[number];
const SCHOOL_NAME: Record<CopySchool, string> = { waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest' };

/** From this day Verona has new class times in the CRM. GymDesk still has the old ones. */
const VERONA_NEW_TIMES = '2027-01-02';
/** East Madison's second Wednesday Black Belts class. It was taken off on Dec 25, 2026. */
const REMOVED_CLASS = '1862281';
/** The importer's rule: this many dates of one class are a weekly booking. */
const WEEKLY_FROM = 4;
const TOOL = 'gymdesk-bookings-copy';

export type LeftOut = 'first class' | 'private lesson' | 'belt test' | 'camp' | 'event' | 'waitlist' | 'canceled' | 'listed twice';
type CopyRow = { loc: CopySchool; n: number; person: string; title: string; day: string; clock: string; ref: string; booked: string | null; weekly: string | null };
export type BookingsCopy = {
  from: string; through: string; madeAt: string; print: string; schools: CopySchool[]; rows: CopyRow[]; seen: string[];
  files: Record<string, { lines: number; classes: number; last: string; leftOut: Partial<Record<LeftOut, number>>; unreadable: number[] }>;
};

/** What a line is when it is not an ordinary class. '' is an ordinary class. */
export function leftOutKind(title: string): LeftOut | '' {
  const text = normName(title);
  if (/\b(1st|first)\s+class\b|\btrial\b|\bintro\b/.test(text)) return 'first class';
  if (/\bprivate\b|\blessons?\b|\breserved\b/.test(text)) return 'private lesson';
  if (/\b(prep|practice)\b/.test(text)) return '';
  const kind = classifySessionName(title).kind;
  if (kind === 'belt_test') return 'belt test';
  if (kind === 'camp') return 'camp';
  if (kind !== 'class' || /potluck|parade|\bparty\b|graduation|gauntlet|open play|game night|package|\bgala\b/.test(text)) return 'event';
  return '';
}

export function planBookingsCopy(input: { from: string; through: string; madeAt: string; files: Partial<Record<CopySchool, string>> }): BookingsCopy {
  const { from, through } = input;
  for (const day of [from, through]) if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Write the days as YYYY-MM-DD.');
  if (through < from) throw new Error('The last day is before the first day.');
  const out: BookingsCopy = { from, through, madeAt: input.madeAt, print: '', schools: [], rows: [], seen: [], files: {} };
  const seen = new Set<string>();
  const texts = new Map<string, CopySchool>();
  for (const loc of COPY_SCHOOLS) {
    const text = input.files[loc];
    if (text == null) continue;
    const name = SCHOOL_NAME[loc];
    const same = texts.get(text.trim());
    if (same) throw new Error(`${name} and ${SCHOOL_NAME[same]} have the same file.`);
    texts.set(text.trim(), loc);
    const [head = [], ...body] = parseTable(text);
    const header = head.map(cell => cell.replace(/^\uFEFF/, '').trim().toLowerCase());
    const at = (label: string) => header.indexOf(label);
    for (const label of ['session', 'date', 'time', 'member id', 'booked on']) if (at(label) < 0) throw new Error(`The ${name} file has no "${label}" column. Use the file from GymDesk's Bookings list.`);
    if (!body.length) throw new Error(`The ${name} file has no bookings. Nothing would be left to compare with.`);
    const file: BookingsCopy['files'][string] = { lines: body.length, classes: 0, last: '', leftOut: {}, unreadable: [] };
    const skip = (kind: LeftOut) => { file.leftOut[kind] = (file.leftOut[kind] || 0) + 1; };
    const mine: CopyRow[] = [];
    body.forEach((cells, index) => {
      const cell = (label: string) => (at(label) < 0 ? '' : cells[at(label)] || '').trim();
      const n = index + 2;
      const person = cell('member id'), title = cell('session').replace(/\s+/g, ' ');
      const day = parseExportDate(cell('date')), clock = parseClock(cell('time'));
      if (!/^\d{1,12}$/.test(person) || !title || !day || !clock) { file.unreadable.push(n); return; }
      if (day < from || day > through) throw new Error(`Line ${n} of the ${name} file is on ${day}. That is outside ${from} to ${through}. Use the same days that were picked in GymDesk.`);
      if (day > file.last) file.last = day;
      const status = cell('status').toLowerCase();
      if (/^cancell?ed$/.test(status)) { skip('canceled'); return; }
      const ref = registrationRef(loc, person, title, day, clock);
      if (seen.has(ref)) { skip('listed twice'); return; }
      seen.add(ref);
      const kind = leftOutKind(title);
      if (kind) { skip(kind); return; }
      if (/^wait/.test(status)) { skip('waitlist'); return; }
      const booked = parseExportDateTime(cell('booked on'));
      mine.push({ loc, n, person, title, day, clock, ref, booked: booked?.time ? `${booked.date} ${booked.time}` : null, weekly: null });
    });
    const series = (row: CopyRow) => row.person + '\n' + normName(row.title);
    const dates = new Map<string, number>();
    for (const row of mine) dates.set(series(row), (dates.get(series(row)) || 0) + 1);
    for (const row of mine) if ((dates.get(series(row)) || 0) >= WEEKLY_FROM) row.weekly = sha(['recur', loc, row.person, normName(row.title)]);
    file.classes = mine.length;
    out.files[loc] = file;
    out.schools.push(loc);
    out.rows.push(...mine);
  }
  if (!out.schools.length) throw new Error('Give at least one school a file.');
  out.seen = [...seen];
  out.print = sha([from, through, JSON.stringify([out.schools, out.rows, out.seen])]).slice(0, 12);
  return out;
}

/** What the files hold. School, counts, and line numbers only. */
export function fileReport(plan: BookingsCopy): string[] {
  const lines = [`Days: ${plan.from} to ${plan.through}`, `Files from: ${plan.madeAt}`, `Files' code: ${plan.print}`];
  for (const loc of plan.schools) {
    const file = plan.files[loc];
    lines.push(`${SCHOOL_NAME[loc]}: ${file.lines} lines, the last on ${file.last || 'no day'}. Ordinary classes: ${file.classes}.`);
    for (const [kind, n] of Object.entries(file.leftOut).sort()) lines.push(`  Left out, ${kind}: ${n}`);
    if (file.unreadable.length) lines.push(`  Could not be read, lines ${file.unreadable.join(', ')}`);
  }
  return lines;
}

/** Every character that could end the quoted text, and everything that is not plain ASCII, is an escape. */
function inSql(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]|[$']/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

const key = (column: string) => `lower(btrim(regexp_replace(translate(coalesce(${column}, ''), chr(8216) || chr(8217) || chr(8219) || chr(8242) || chr(96), repeat(chr(39), 5)), '\\s+', ' ', 'g')))`;

/**
 * The kind of class a title means, and its levels. Both sides go through it: the GymDesk line and the
 * CRM class. A class with no level in its name takes every level of its kind.
 */
const kindOf = (column: string) => String.raw`
  cross join lateral (select case
      when ${column} ~ '\mfit\W*box' then 'fitboxing'
      when ${column} ~ '\mtiger leader' then 'tiger leaders'
      when ${column} ~ '\mlegacy\M' then 'legacy'
      when ${column} ~ '\mcompetition team\M' then 'competition team'
      when ${column} ~ '\m(adp|xma|sparring|weapons?|athlete development|strength|specialty)\M' then 'athlete development'
      when ${column} ~ '\mtigers?\M' then 'tigers'
      when ${column} ~ '\m(all ranks|all belts|beginners?|white belts?|intermediates?|int|advanced?|adv|black belts?)\M' then 'taekwondo'
      when ${column} ~ '\mfamily\M' then 'family'
      when ${column} ~ '\m(adults?|teens?)\M' then 'adults'
      else 'other' end as grp) g
  cross join lateral (select case
      when g.grp = 'tigers' then array_remove(array[case when ${column} ~ '\mmini\M' then 'mini' end,
        case when regexp_replace(${column}, '\mmini[-\s]*tigers?', '', 'g') ~ '\mtigers?\M' then 'tigers' end], null)
      when g.grp in ('athlete development', 'taekwondo') then array(select v.level from (values
        ('athlete development', 'xma', '\mxma\M'), ('athlete development', 'sparring', '\msparring\M'), ('athlete development', 'weapons', '\mweapons?\M'),
        ('athlete development', 'combat', '\mcombat\M(?!\s*weapon)'), ('athlete development', 'strength', '\mstrength'),
        ('athlete development', 'kids', '\mkids\M|12 and under'), ('athlete development', 'grown', '\madults?\M|\m13'),
        ('taekwondo', 'beginner', '\m(all ranks|all belts|beginners?|white belts?)\M'), ('taekwondo', 'intermediate', '\m(all ranks|all belts|intermediates?|int)\M'),
        ('taekwondo', 'advanced', '\m(all ranks|all belts|advanced?|adv)\M'), ('taekwondo', 'black belt', '\m(all ranks|all belts|black belts?)\M')
      ) v(grp, level, words) where v.grp = g.grp and ${column} ~ v.words order by 1)
      else array[case when g.grp = 'other' then ${column} else g.grp end] end as lv) l`;

const FIRST_CLASS = String.raw`'\m(1st|first)\s+class\M|\mtrial\M|\mintro\M'`;
const local = (at: string) => `(${at} at time zone 'America/Chicago')`;
const shown = (day: string, clock: string) => `to_char(${day} + ${clock}::time, 'Dy Mon FMDD, FMHH12:MI AM')`;
const isRole = `exists (select 1 from pg_roles where rolname = 'crm_owner')`;
/** Staff or the system did something with this seat here. The newer columns are read this way because they may not be there yet. */
const TOUCHED = `(b.credit_ledger_id is not null or b.override_reason is not null or to_jsonb(b)->>'auto_checkin_at' is not null
    or to_jsonb(b)->>'desk_edited_at' is not null or to_jsonb(b)->>'family_changed_at' is not null
    or exists (select 1 from checkins k where k.class_session_id = b.session_id and k.member_id = b.member_id)
    or exists (select 1 from attendance a where a.session_id = b.session_id and a.member_id = b.member_id))`;
const TABLES = ['run', 'rows', 'seen', 'schools', 'classes', 'plan', 'cancel', 'stops', 'report'];

export type SqlOptions = {
  /** The code from check.sql. Without it the SQL only reads. */
  code?: string;
  /** A person checked that so many bookings really were canceled in GymDesk. */
  manyCanceled?: boolean;
  /** Tests only: what "now" is. */
  now?: string;
};
const sqlNow = (now?: string) => (now ? `'${new Date(now).toISOString()}'::timestamptz` : 'now()');
export const CODE_RE = /^[a-f0-9]{12}-\d{1,5}-\d{1,5}-\d{1,5}-[a-f0-9]{8}$/;

export function copySql(plan: BookingsCopy, options: SqlOptions = {}): string {
  const { code } = options;
  if (code != null && !CODE_RE.test(code)) throw new Error('That is not a code from check.sql.');
  if (code && !code.startsWith(plan.print + '-')) throw new Error('That code belongs to other files or other days. Run check.sql for these files first.');
  const now = sqlNow(options.now);
  const schools = plan.schools.map(loc => ({ loc, name: SCHOOL_NAME[loc] }));
  /** One number for each school and one for all of them. */
  const counts = (sum: string, loc: string) => [...COPY_SCHOOLS.map(school => `coalesce(${sum} filter (where ${loc} = '${school}'), 0)`), `coalesce(${sum}, 0)`].join(', ');
  return `-- PRIVATE. GymDesk class bookings, ${plan.from} to ${plan.through}. It holds GymDesk member numbers.
-- ${code ? 'APPLY. All of it is saved, or nothing.' : 'CHECK ONLY. The database refuses any change in this transaction.'}
-- It sends nothing, charges nothing, and changes no class. Paste the whole file into the SQL editor.
begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';
drop table if exists pg_temp.gd_report;
create temp table gd_run (at timestamptz, code text) on commit drop;
create temp table gd_rows (loc text, n integer, person text, title text, day date, clock text, ref text, booked timestamp, weekly text, tkey text, grp text, lv text[]) on commit drop;
create temp table gd_seen (ref text) on commit drop;
create temp table gd_schools (loc text, name text) on commit drop;
create temp table gd_classes (id uuid, loc text, day date, clock text, starts_at timestamptz, ends_at timestamptz, title text, capacity integer, runs boolean, is_open boolean, first boolean, tkey text, skey text, grp text, lv text[]) on commit drop;
create temp table gd_plan (loc text, n integer, ref text, person text, member_id uuid, outcome text, session_id uuid, booking_id uuid, moved boolean default false) on commit drop;
create temp table gd_cancel (booking_id uuid, loc text, session_id uuid, member_id uuid, status text, act text) on commit drop;
create temp table gd_stops (why text) on commit drop;
create temp table gd_report (ord integer, what text, waunakee text, "east madison" text, verona text, deforest text, "all" text, "look at" text);
grant select on gd_report to public;
do $role$ begin
  if ${isRole} then grant all on ${TABLES.map(name => 'gd_' + name).join(', ')} to crm_owner; end if;
end $role$;
${code ? '' : 'set transaction read only;\n'}do $role$ begin
  if ${isRole} then set local role crm_owner; end if;
end $role$;
${code ? `
-- Class rows first, then the bookings: the order the app locks in. Nobody books until this is done.
do $lock$ begin
  perform 1 from class_sessions where location_id in (${plan.schools.map(loc => `'${loc}'`).join(', ')}) and starts_at > ${now} order by id for update;
  lock table bookings in share row exclusive mode;
end $lock$;
` : ''}
insert into gd_run (at) values (${now});
insert into gd_schools select * from jsonb_to_recordset('${inSql(schools)}'::jsonb) as x(loc text, name text);
insert into gd_seen select jsonb_array_elements_text('${inSql(plan.seen)}'::jsonb);
insert into gd_rows
  select x.loc, x.n, x.person, x.title, x.day, x.clock, x.ref, x.booked, x.weekly, t.k, g.grp, l.lv
    from jsonb_to_recordset('${inSql(plan.rows)}'::jsonb) as x(loc text, n integer, person text, title text, day date, clock text, ref text, booked timestamp, weekly text)
    cross join lateral (select ${key('x.title')} as k) t ${kindOf('t.k')};
insert into gd_classes
  select s.id, s.location_id, d.day, to_char(${local('s.starts_at')}, 'HH24:MI'), s.starts_at, s.ends_at, s.title, s.capacity, s.status = 'scheduled',
         s.status = 'scheduled' and s.starts_at > r.at and t.k !~ ${FIRST_CLASS} and s.gymdesk_session_ref is distinct from '${REMOVED_CLASS}' and ${ORDINARY_CLASS}
           and not exists (select 1 from class_closures c where c.closed_on = d.day and (c.location_id is null or c.location_id = s.location_id) and (c.template_id is null or c.template_id = s.template_id)),
         t.k ~ ${FIRST_CLASS}, t.k, t.series, g.grp, l.lv
    from class_sessions s cross join gd_run r left join class_templates ct on ct.id = s.template_id
    cross join lateral (select ${local('s.starts_at')}::date as day) d
    cross join lateral (select ${key('s.title')} as k, ${key('ct.title')} as series) t ${kindOf('t.k')}
   where s.location_id in (select loc from gd_schools) and s.starts_at > r.at - interval '1 day';

-- 1. Lines that are done: the class has started, or the CRM already has this booking.
insert into gd_plan (loc, n, ref, person, outcome)
  select x.loc, x.n, x.ref, x.person, case when (x.day + x.clock::time) at time zone 'America/Chicago' <= r.at then 'past' end from gd_rows x cross join gd_run r;
update gd_plan p set booking_id = b.id, session_id = b.session_id, member_id = b.member_id,
    outcome = case when b.status in ('booked', 'waitlist') and s.status = 'scheduled' then 'here'
      when b.status in ('booked', 'waitlist') or b.cancelled_with_class is not null then 'class off'
      when b.status = 'cancelled' and b.import_batch like 'gdcopy.canceled.%' and b.member_id is not null and not ${TOUCHED}
        then case when exists (select 1 from gd_classes c where c.id = b.session_id and c.is_open) then 'back' else 'class off' end
      else 'changed here' end
  from bookings b join class_sessions s on s.id = b.session_id where b.gymdesk_ref = p.ref and p.outcome is null;

-- 2. The student, by GymDesk member number, the way the importer finds one.
update gd_plan p set member_id = case when f.n = 1 then f.id end, outcome = case f.n when 1 then 'found' when 0 then 'no student' else 'two students' end
  from (select q.person, count(distinct m.id) as n, min(m.id::text)::uuid as id
          from (select distinct person from gd_plan where outcome is null) q
          left join members m on m.firebase_student_key = 'gymdesk_' || q.person
            or m.id in (select e.entity_id from external_ids e where e.system = 'gymdesk' and e.entity_type = 'member' and e.value in (q.person, 'gymdesk_' || q.person))
         group by q.person) f
 where f.person = p.person and p.outcome is null;

-- 3. The class. The first step that finds one is the answer, and two classes in that step are never a guess.
with want as (
  select x.*, x.loc = 'verona' and x.day >= date '${VERONA_NEW_TIMES}' as new_times from gd_rows x join gd_plan p on p.ref = x.ref where p.outcome = 'found'
), earlier as ( -- Where the CRM already has the bookings of the same GymDesk class on the same day.
  select x.loc, x.tkey, x.day, x.clock, min(p.session_id::text)::uuid as id from gd_rows x join gd_plan p on p.ref = x.ref
   where p.outcome = 'here' group by 1, 2, 3, 4 having count(distinct p.session_id) = 1
), fits as (
  select w.ref, c.id, c.clock <> w.clock as moved, min(case
      when w.new_times and c.id = e.id and c.grp = w.grp then 1
      when c.clock = w.clock and w.tkey in (c.tkey, c.skey) then 2
      when c.clock = w.clock and c.grp = w.grp and c.lv = w.lv then 3
      when w.new_times and c.grp = w.grp and c.lv = w.lv then 4
      when w.new_times and c.grp = w.grp and (c.lv = '{}' or (w.lv <> '{}' and w.lv <@ c.lv)) then 5 end) as step
    from want w join gd_classes c on c.loc = w.loc and c.day = w.day and c.is_open
    left join earlier e on e.loc = w.loc and e.tkey = w.tkey and e.day = w.day and e.clock = w.clock
   group by 1, 2, 3
), best as (
  select ref, count(*) as n, min(id::text)::uuid as id, bool_or(moved) as moved from (select f.*, rank() over (partition by ref order by step) as place from fits f where step is not null) q where place = 1 group by ref
)
update gd_plan p set session_id = case when b.n = 1 then b.id end, moved = coalesce(b.n = 1 and b.moved, false),
    outcome = case when b.n = 1 then 'place' when b.n > 1 then 'two classes'
      when exists (select 1 from gd_classes c where c.loc = w.loc and c.day = w.day and c.clock = w.clock and not c.is_open and not c.first and (w.tkey in (c.tkey, c.skey) or (c.grp = w.grp and c.lv = w.lv))) then 'class off'
      else 'no class' end
  from want w left join best b on b.ref = w.ref where w.ref = p.ref;

-- 4. Copied bookings that are gone from the files. A booking made in the CRM has no GymDesk mark and is never here.
insert into gd_cancel
  select b.id, c.loc, b.session_id, b.member_id, b.status, case
      when b.kind <> 'member' then 'visitor'
      when exists (select 1 from gd_plan p where p.member_id = b.member_id and p.session_id = b.session_id and p.outcome in ('here', 'place')) then 'other name'
      when ${TOUCHED} then 'touched'
      when exists (select 1 from gd_plan p join gd_rows x on x.ref = p.ref where p.member_id = b.member_id and x.day = c.day and p.outcome in ('no class', 'two classes')) then 'not sure'
      else 'cancel' end
    from bookings b join gd_classes c on c.id = b.session_id cross join gd_run r
   where b.source = 'gymdesk_import' and b.gymdesk_ref is not null and b.status in ('booked', 'waitlist') and c.runs and not c.first and c.starts_at > r.at
     and c.day between date '${plan.from}' and date '${plan.through}' and not exists (select 1 from gd_seen s where s.ref = b.gymdesk_ref);

-- 5. Never twice in one class, and never two classes at one time.
update gd_plan p set outcome = 'here' where p.outcome in ('place', 'back') and exists (
  select 1 from bookings b where b.session_id = p.session_id and b.member_id = p.member_id and b.status in ('booked', 'waitlist') and b.id not in (select booking_id from gd_cancel where act = 'cancel'));
update gd_plan p set outcome = 'changed here' where p.outcome = 'place' and exists (
  select 1 from bookings b where b.session_id = p.session_id and b.member_id = p.member_id and b.status not in ('booked', 'waitlist') and coalesce(b.import_batch, '') not like 'gdcopy.canceled.%');
update gd_plan p set outcome = 'twice' from (select ref, row_number() over (partition by member_id, session_id order by outcome, loc, n) as at from gd_plan where outcome in ('place', 'back')) q where q.ref = p.ref and q.at > 1;
update gd_plan p set outcome = 'busy' from gd_classes c where c.id = p.session_id and p.outcome in ('place', 'back') and (
  exists (select 1 from bookings b join class_sessions s on s.id = b.session_id where b.member_id = p.member_id and b.status in ('booked', 'waitlist') and s.status = 'scheduled'
    and s.id <> c.id and s.starts_at < c.ends_at and s.ends_at > c.starts_at and b.id not in (select booking_id from gd_cancel where act = 'cancel'))
  or exists (select 1 from gd_plan o join gd_classes s on s.id = o.session_id where o.member_id = p.member_id and o.outcome in ('place', 'back') and s.id <> c.id and s.starts_at < c.ends_at and s.ends_at > c.starts_at));
update gd_plan set outcome = 'add' where outcome = 'place';

update gd_run set code = '${plan.print}-' || (select count(*) from gd_plan where outcome = 'add') || '-' || (select count(*) from gd_cancel where act = 'cancel') || '-' || (select count(*) from gd_plan where outcome = 'back')
  || '-' || left(encode(sha256(convert_to(coalesce((select string_agg(line, ',' order by line) from (
      select outcome || ref || session_id as line from gd_plan where outcome in ('add', 'back') union all select 'cancel' || booking_id from gd_cancel where act = 'cancel') q), ''), 'UTF8')), 'hex'), 8);

-- 6. Reasons to stop.
insert into gd_stops
  select 'The files are more than 12 hours old. Download them again.' from gd_run where at > '${new Date(plan.madeAt).toISOString()}'::timestamptz + interval '12 hours'
  union all select s.name || ': most of these students belong to another school. Is it the right file?' from gd_schools s
    join (select p.loc, count(*) as n, count(*) filter (where m.location_id = p.loc) as own from gd_plan p join members m on m.id = p.member_id group by 1) q on q.loc = s.loc where q.n >= 5 and q.own * 2 < q.n
${options.manyCanceled ? '' : `  union all select s.name || ': ' || q.gone || ' of ' || q.n || ' copied bookings are gone from the file. Was the whole list downloaded?' from gd_schools s
    join (select c.loc, count(*) as n, count(*) filter (where b.id in (select booking_id from gd_cancel where act = 'cancel')) as gone from bookings b join gd_classes c on c.id = b.session_id cross join gd_run r
      where b.source = 'gymdesk_import' and b.kind = 'member' and b.status in ('booked', 'waitlist') and c.runs and not c.first and c.starts_at > r.at and c.day between date '${plan.from}' and date '${plan.through}' group by 1) q
      on q.loc = s.loc where q.gone > 5 and q.gone * 3 > q.n
`}  union all select 'The bookings table does something by itself when a row changes. Somebody must look at that first.' where exists (select 1 from pg_trigger where tgrelid = 'bookings'::regclass and not tgisinternal);
${code ? applySql(plan, code) : ''}
-- 7. The report. No names.
insert into gd_report select -1, ${code ? `'SAVED'` : `'CHECK ONLY. Nothing was changed.'`}, null, null, null, null, null, ${code ? 'null' : `'Code for the next step: ' || code`} from gd_run;
insert into gd_report select 0, 'STOP', null, null, null, null, null, why from gd_stops;
insert into gd_report
  select l.ord, l.what, ${counts('sum(q.n)', 'q.loc')}, case when l.look then string_agg(q.at, '; ' order by q.at) end
    from (values (1, 'add', 'New in GymDesk, to add', false), (2, 'back', 'Booked again in GymDesk, to put back', false), (3, 'cancel', 'Canceled in GymDesk, to cancel', false),
      (4, 'here', 'Already in the CRM', false), (5, 'twice', 'Two lines for one class, added once', false), (6, 'past', 'The class has started, left alone', false),
      (20, 'no class', 'LOOK: no class fits', true), (21, 'two classes', 'LOOK: more than one class fits', true), (22, 'busy', 'LOOK: in another class at the same time', true),
      (23, 'class off', 'LOOK: the class is canceled in the CRM', true), (24, 'changed here', 'LOOK: canceled or changed in the CRM, still booked in GymDesk', true),
      (25, 'no student', 'LOOK: this GymDesk number is no student in the CRM', true), (26, 'two students', 'LOOK: this GymDesk number is two students in the CRM', true),
      (27, 'not sure', 'LOOK: gone from the file, but another line that day has no place', true), (28, 'touched', 'LOOK: gone from the file, but used in the CRM', true),
      (29, 'visitor', 'LOOK: a visitor booking that is gone from the file', true), (30, 'other name', 'Same class under another name, kept', false)) l(ord, outcome, what, look)
    left join (
      select p.loc, p.outcome, count(*) as n, s.name || ' lines ' || string_agg(p.n::text, ', ' order by p.n) as at from gd_plan p join gd_schools s on s.loc = p.loc group by p.loc, p.outcome, s.name
      union all select g.loc, g.act, 1, s.name || ' ' || ${shown('c.day', 'c.clock')} || ' ' || c.title from gd_cancel g join gd_classes c on c.id = g.session_id join gd_schools s on s.loc = g.loc
    ) q on q.outcome = l.outcome group by l.ord, l.outcome, l.what, l.look;
insert into gd_report
  select 40, 'New time in Verona: ' || to_char(x.day, 'Dy') || ' ' || to_char(x.clock::time, 'FMHH12:MI AM') || ' to ' || to_char(c.clock::time, 'FMHH12:MI AM'), null, null, count(*)::text, null, count(*)::text,
         c.title || ', lines ' || string_agg(x.n::text, ', ' order by x.n) || case when abs(extract(epoch from c.clock::time - x.clock::time)) > 2700 then '. More than 45 minutes away: ask the family.' else '' end
    from gd_plan p join gd_rows x on x.ref = p.ref join gd_classes c on c.id = p.session_id where p.outcome in ('add', 'back') and p.moved
   group by to_char(x.day, 'Dy'), extract(isodow from x.day), x.clock, c.clock, c.title order by extract(isodow from x.day), x.clock;
insert into gd_report
  select 41, 'New ones at a school that is not the student''s own', ${counts('count(*)', 'p.loc')}, null from gd_plan p join members m on m.id = p.member_id where p.outcome in ('add', 'back') and m.location_id <> p.loc having count(*) > 0;
insert into gd_report
  select 42, 'New ones for a student who is not active in the CRM', ${counts('count(*)', 'p.loc')}, string_agg(p.loc || ' line ' || p.n, ', ' order by p.loc, p.n) from gd_plan p join members m on m.id = p.member_id where p.outcome in ('add', 'back') and m.status::text <> 'active' having count(*) > 0;
insert into gd_report
  select 43, 'Fuller than its limit', ${COPY_SCHOOLS.map(loc => `case when c.loc = '${loc}' then seats.n::text end`).join(', ')}, seats.n::text, ${shown('c.day', 'c.clock')} || ' ' || c.title || ', limit ' || c.capacity
    from gd_classes c cross join lateral (select ${code
    ? `count(*)`
    : `count(*) - (select count(*) from gd_cancel g where g.session_id = c.id and g.act = 'cancel' and g.status = 'booked') + (select count(*) from gd_plan p where p.session_id = c.id and p.outcome in ('add', 'back'))`} as n from bookings b where b.session_id = c.id and b.status = 'booked') seats
   where seats.n > c.capacity and exists (select 1 from gd_plan p where p.session_id = c.id and p.outcome in ('add', 'back')) order by c.loc, c.starts_at;
insert into gd_report
  select 44, 'A spot opened and somebody is waiting', null, null, null, null, null, s.name || ' ' || ${shown('c.day', 'c.clock')} || ' ' || c.title from gd_classes c join gd_schools s on s.loc = c.loc
   where exists (select 1 from gd_cancel g where g.session_id = c.id and g.act = 'cancel' and g.status = 'booked')
     and exists (select 1 from bookings b where b.session_id = c.id and b.status = 'waitlist' and b.id not in (select booking_id from gd_cancel where act = 'cancel')) order by c.starts_at;
commit;
select what, waunakee, "east madison", verona, deforest, "all", "look at" from pg_temp.gd_report where ord < 7 or "all" is distinct from '0' order by ord, what, "look at";
`;
}

function applySql(plan: BookingsCopy, code: string): string {
  const batch = (what: string) => `gdcopy.${what}.${plan.print}`;
  return `
do $apply$
declare
  want constant text := '${code}';
  got text; why text; adds integer; cancels integer; backs integer; done integer; before text;
  made constant text := 'select count(*) || '':'' || coalesce(md5(string_agg(id || status, '','' order by id)), '''') from bookings where source is distinct from ''gymdesk_import''';
begin
  select string_agg(s.why, ' ') into why from gd_stops s;
  if why is not null then raise exception 'STOP, nothing was changed. %', why; end if;
  select r.code into got from gd_run r;
  if got <> want then raise exception 'STOP, nothing was changed. The check said % and it is % now. Run check.sql again and read it again.', want, got; end if;
  execute made into before;
  select count(*) filter (where outcome = 'add'), count(*) filter (where outcome = 'back') into adds, backs from gd_plan;
  select count(*) into cancels from gd_cancel where act = 'cancel';

  update bookings b set status = 'cancelled', import_batch = '${batch('canceled')}.' || b.status from gd_cancel g where g.booking_id = b.id and g.act = 'cancel' and b.source = 'gymdesk_import';
  get diagnostics done = row_count;
  if done <> cancels then raise exception 'STOP, nothing was changed. % of % were canceled.', done, cancels; end if;
  update bookings b set status = 'booked', import_batch = '${batch('back')}' from gd_plan p where p.booking_id = b.id and p.outcome = 'back';
  get diagnostics done = row_count;
  if done <> backs then raise exception 'STOP, nothing was changed. % of % were put back.', done, backs; end if;
  insert into bookings (session_id, kind, member_id, status, source, gymdesk_ref, booked_at, recurrence_group, import_batch)
    select p.session_id, 'member', p.member_id, 'booked', 'gymdesk_import', p.ref, x.booked at time zone 'America/Chicago', x.weekly, '${batch('added')}'
      from gd_plan p join gd_rows x on x.ref = p.ref where p.outcome = 'add';
  get diagnostics done = row_count;
  if done <> adds then raise exception 'STOP, nothing was changed. % of % were added.', done, adds; end if;
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
    select '${TOOL}', case when b.import_batch = '${batch('added')}' then 'gymdesk_booking_added' when b.import_batch = '${batch('back')}' then 'gymdesk_booking_put_back' else 'gymdesk_booking_canceled' end, 'booking', b.id, s.location_id
      from bookings b join class_sessions s on s.id = b.session_id
     where b.gymdesk_ref in (select ref from gd_plan where outcome in ('add', 'back')) or b.id in (select booking_id from gd_cancel where act = 'cancel');
  execute made into got;
  if got <> before then raise exception 'STOP, nothing was changed. A booking made in the CRM was touched.'; end if;
end $apply$;
`;
}

/** Takes one apply.sql back. Classes that have started, and seats somebody used, stay as they are. */
export function undoSql(plan: BookingsCopy, options: Pick<SqlOptions, 'now'> = {}): string {
  const now = sqlNow(options.now);
  const mark = `gdcopy.%${plan.print}%`;
  return `-- PRIVATE. Takes back the apply.sql of the files ${plan.print}. It sends nothing. Running it twice changes nothing more.
begin;
set local lock_timeout = '10s';
do $undo$
declare put_back integer; taken_off integer;
begin
  if ${isRole} then set local role crm_owner; end if;
  perform 1 from class_sessions s where s.starts_at > ${now} and exists (select 1 from bookings b where b.session_id = s.id and b.import_batch like '${mark}') order by s.id for update;
  lock table bookings in share row exclusive mode;
  update bookings b set status = 'cancelled', import_batch = 'gdcopy.canceled.undo-${plan.print}.booked'
   where b.import_batch in ('gdcopy.added.${plan.print}', 'gdcopy.back.${plan.print}') and b.status = 'booked' and not ${TOUCHED}
     and exists (select 1 from class_sessions s where s.id = b.session_id and s.starts_at > ${now});
  get diagnostics taken_off = row_count;
  update bookings b set status = split_part(b.import_batch, '.', 4), import_batch = 'gdcopy.undone.${plan.print}'
   where b.import_batch like 'gdcopy.canceled.${plan.print}.%' and b.status = 'cancelled' and not ${TOUCHED}
     and exists (select 1 from class_sessions s where s.id = b.session_id and s.starts_at > ${now} and s.status = 'scheduled')
     and not exists (select 1 from bookings o where o.session_id = b.session_id and o.member_id = b.member_id and o.status in ('booked', 'waitlist'));
  get diagnostics put_back = row_count;
  raise notice 'Put back: %. Taken off: %.', put_back, taken_off;
end $undo$;
commit;
select split_part(import_batch, '.', 2) as mark, status, count(*) from bookings where import_batch like '${mark}' group by 1, 2 order by 1, 2;
`;
}
