/**
 * Brings the free first classes families already booked in GymDesk into the CRM, so a spot is
 * not given away twice when a school switches over.
 *
 * Staff paste or choose GymDesk's bookings file, and the leads file when they have it. The rows
 * use the same names as the command-line importer (gymdesk-refs.ts), so pasting twice, or
 * running the importer later, changes nothing. Saving reads the files again. Nothing pasted is kept.
 *
 * GymDesk can still show a school's old times. A booking at a time we do not have goes on the first class
 * of that day that fits the child, and the desk is asked to call, because the family does not know
 * the new time. When nothing fits that day, the family goes on the call list instead.
 */
import { createHash } from 'node:crypto';
import type { Actor } from './auth.ts';
import { chicagoToday, chicagoWhen, dayLabel } from './dates.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { CrmError } from './errors.ts';
import { deskAt } from './first-class-desk.ts';
import { familyLeads, fillSpots, lockFamily, sameChild, syncLead } from './first-class.ts';
import { firstClassLabel, firstClassTitle, isFirstClassSchool } from './first-class-titles.ts';
import { parseBookingsCsv } from './gymdesk-export.ts';
import { leadRef, normName, parseClock, registrationRef } from './gymdesk-refs.ts';
import { parseTable } from './gymdesk.ts';
import { joinName, splitName } from './names.ts';
import { normalizeDeliveryAddress } from './parked-access.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

const MAX_CHARS = 900_000;
const CANCELED = /^cancell?ed$/;
type Row = Record<string, any>;
type Person = { child: string; parent: string; email: string; phone: string; age: string };

function people(...texts: string[]): Map<string, Person> {
  const out = new Map<string, Person>();
  for (const text of texts) {
    const [head, ...body] = text.trim() ? parseTable(text) : [];
    if (!head) continue;
    const header = head.map(cell => cell.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/_/g, ' '));
    const pick = (row: string[], names: string[]) => {
      for (const name of names) { const at = header.indexOf(name); if (at >= 0 && row[at]?.trim()) return row[at].trim(); }
      return '';
    };
    for (const row of body) {
      const id = pick(row, ['lead id', 'gymdesk lead id', 'member id', 'gymdesk member id', 'student id', 'person id', 'id']);
      if (!id) continue;
      const had = out.get(id);
      const guardian = pick(row, ['guardian name', 'guardian', 'parent', 'contact name']) || joinName(pick(row, ['guardian first name', 'guardian first']), pick(row, ['guardian last name', 'guardian last']));
      const own = joinName(pick(row, ['first name']), pick(row, ['last name'])) || pick(row, ['child name', 'child', 'student name', 'student', 'member name', 'member', 'lead', 'name']);
      const phone = normalizeDeliveryAddress(pick(row, ['phone', 'mobile', 'cell', 'home phone']));
      const email = pick(row, ['email']).toLowerCase();
      out.set(id, {
        child: had?.child || own.slice(0, 80), parent: had?.parent || guardian.slice(0, 80),
        email: had?.email || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email.slice(0, 200) : ''), phone: had?.phone || (/^\+1\d{10}$/.test(phone) ? phone : ''),
        age: had?.age || (/^\d{1,2}$/.exec(pick(row, ['age', 'child age']))?.[0] ?? ''),
      });
    }
  }
  return out;
}

/** The file may say "LVLUP Martial Arts - Verona". A name that fits no school is not this school. */
function schoolIn(name: string, known: string): string {
  if (known) return known;
  const words = name.toLowerCase();
  if (words.includes('ninja')) return '';
  const found = [['waunakee', 'waunakee'], ['east madison', 'eastmad'], ['verona', 'verona'], ['deforest', 'deforest']].filter(([town]) => words.includes(town));
  return found.length === 1 ? found[0][1] : '';
}

/** The same GymDesk booking always gets the same id, so its call is asked for once. */
const callKey = (ref: string) => createHash('md5').update(ref).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/**
 * `no_class`: the class they booked is not here and nothing that day fits, so saving asks the desk to call.
 * `asked`: that call is already on the list, or was made. `canceled_here`: GymDesk still has it, and staff or the family took it off here. `was_member`: staff decide. */
type Action = 'add' | 'cancel' | 'here' | 'no_class' | 'asked' | 'no_name' | 'waiting' | 'canceled_here' | 'was_member';
type Planned = {
  action: Action; ref: string; personId: string; person: Person; sessionId: string; bookingId: string; leadId: string;
  name: string; what: string; when: string; overFull: boolean;
  /** The time GymDesk has, when the class goes on another one here. "at" is blank when it is not a time we can read. */
  oldTime: { when: string; at: string } | null;
  /** The lead is closed here, and adding the class opens it again. */
  closed: '' | 'closed' | 'not_real';
};
export type GymdeskPlan = { rows: Planned[]; ignored: { members: number; otherClasses: number; otherSchool: number; past: number; canceled: number }; unreadable: number };

async function plan(db: Sql, locationId: string, bookings: string, leads: string, now: Date): Promise<GymdeskPlan> {
  const parsed = parseBookingsCsv(bookings);
  if (!parsed.rows.length) throw new CrmError(400, 'no_rows', 'No bookings were found in that file. Use the bookings export from GymDesk, with its first line.');
  const who = people(bookings, leads);
  const today = chicagoToday(now);
  const clockNow = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit' }).format(now);
  const out: GymdeskPlan = { rows: [], ignored: { members: 0, otherClasses: 0, otherSchool: 0, past: 0, canceled: 0 }, unreadable: parsed.rejected.length };
  const sessions = (await db.query(
    `select s.id, s.title, s.trial_open, s.trial_program, s.age_min, s.age_max, s.capacity, s.starts_at, s.gymdesk_session_ref, coalesce(t.title, '') as series,
            coalesce(s.occurrence_on, (s.starts_at at time zone 'America/Chicago')::date)::text as day, to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') as clock,
            (select count(*)::int from bookings b where b.session_id = s.id and b.status = 'booked') as taken
       from class_sessions s left join class_templates t on t.id = s.template_id
      where s.location_id = $1 and s.status = 'scheduled' and s.starts_at > $2::timestamptz order by s.starts_at, s.id`,
    [locationId, now.toISOString()],
  )).rows;
  const ids = [...new Set(parsed.rows.map(row => row.memberId || row.leadId))];
  // Somebody with a running membership is booking an ordinary class, whatever it is called. A trial or an ended one may be a real first class.
  const members = new Map((await db.query(
    `select e.value, bool_or(ms.status::text in ('active', 'hold', 'past_due', 'pending_cancel') and coalesce(p.name, '') !~* '\\mtrial\\M') as running
       from external_ids e join membership_members mm on mm.member_id = e.entity_id join memberships ms on ms.id = mm.membership_id left join plans p on p.id = ms.plan_id
      where e.system = 'gymdesk' and e.entity_type = 'member' and e.value = any($1::text[]) group by 1`, [ids],
  )).rows.map(row => [String(row.value), row.running === true]));
  const refOf = (row: (typeof parsed.rows)[number]) => registrationRef(locationId, row.memberId || row.leadId, row.className.replace(/\s+/g, ' '), row.bookedOn, parseClock(row.classTime || '') || '');
  // Looked up by name and not by day: the desk may have moved a child to an earlier class that is over by now.
  const refs = new Map((await db.query(
    `select b.gymdesk_ref, b.id, b.lead_id, b.status, b.desk_edited_at, b.family_changed_at, s.starts_at, s.status = 'scheduled' as running, s.starts_at <= $2::timestamptz as started,
            (s.starts_at at time zone 'America/Chicago')::date < ($2::timestamptz at time zone 'America/Chicago')::date as before_today
       from bookings b join class_sessions s on s.id = b.session_id where b.gymdesk_ref = any($3::text[]) and s.location_id = $1`,
    [locationId, now.toISOString(), [...new Set(parsed.rows.map(refOf))]],
  )).rows.map(row => [String(row.gymdesk_ref), row]));
  const known = new Map((await db.query(
    `select e.value, e.entity_id, l.pipeline_status, l.converted_member_id is not null or l.pipeline_status = 'converted' as enrolled,
            exists (select 1 from audit_log a join bookings b on b.id = a.entity_id where a.action = 'first_class_not_real' and b.lead_id = l.id) as not_real
       from external_ids e join leads l on l.id = e.entity_id where e.system = 'gymdesk' and e.entity_type = 'lead' and e.value = any($1::text[])`, [ids.map(id => leadRef(locationId, id))],
  )).rows.map(row => [String(row.value), row]));
  const asked = new Set((await db.query(
    `select request_key from first_class_requests where location_id = $1 and kind = 'ask' and request_key = any($2::uuid[])`,
    [locationId, parsed.rows.map(row => callKey(refOf(row)))],
  )).rows.map(row => String(row.request_key)));
  // One person can be in the file twice for one class: canceled, then booked again. The row that still stands is the answer.
  const standing = new Map<string, { row: (typeof parsed.rows)[number]; rank: number }>();
  for (const row of parsed.rows) {
    if (row.locationName && schoolIn(row.locationName, row.locationId) !== locationId) { out.ignored.otherSchool += 1; continue; }
    if (row.bookedOn < today) { out.ignored.past += 1; continue; }
    const personId = row.memberId || row.leadId;
    if (members.get(personId)) { out.ignored.members += 1; continue; }
    const clock = parseClock(row.classTime || '') || '';
    const ref = refOf(row);
    // A class that already started today is over, in GymDesk or here. The next one that day is not theirs, and nobody has to call.
    if ((row.bookedOn === today && clock && clock <= clockNow) || (refs.get(ref)?.started && !refs.get(ref)?.before_today)) { out.ignored.past += 1; continue; }
    const rank = CANCELED.test(row.status) ? 0 : /^wait/.test(row.status) ? 1 : 2;
    const had = standing.get(ref);
    if (!had) standing.set(ref, { row, rank });
    else if (rank > had.rank) { had.row = row; had.rank = rank; }
  }
  for (const [ref, { row, rank }] of standing) {
    const personId = row.memberId || row.leadId;
    const clock = parseClock(row.classTime || '') || '';
    const title = normName(row.className);
    const day = sessions.filter(item => item.day === row.bookedOn);
    let session = day.find(item => row.sessionId && String(item.gymdesk_session_ref) === row.sessionId)
      || day.find(item => item.clock === clock && [normName(item.title), normName(item.series)].includes(title));
    const person = who.get(personId) || { child: '', parent: '', email: '', phone: '', age: '' };
    const canceled = rank === 0;
    const lead = known.get(leadRef(locationId, personId));
    const base = {
      ref, personId, person, name: person.child || person.parent, bookingId: '', leadId: lead ? String(lead.entity_id) : '', overFull: false, oldTime: null as Planned['oldTime'],
      closed: (lead?.pipeline_status !== 'lost' ? '' : lead.not_real ? 'not_real' : 'closed') as Planned['closed'],
    };
    // They had their class on an earlier day than GymDesk says. It was marked, or it is on Today to be marked. Nothing is left to add, cancel, or open again.
    const over = refs.get(ref);
    if (over?.before_today) {
      if (canceled) out.ignored.canceled += 1;
      else out.rows.push({ ...base, action: ['cancelled', 'late_cancel'].includes(String(over.status)) ? 'canceled_here' : 'here', leadId: String(over.lead_id || base.leadId), sessionId: '', what: row.className, when: chicagoWhen(over.starts_at), closed: '' });
      continue;
    }
    if (!session) {
      // Only a class whose name looks like a first class is worth staff looking at.
      const mine = refs.get(ref);
      const old = `${dayLabel(row.bookedOn)}${row.classTime ? ` at ${row.classTime}` : ''}`;
      if (canceled && mine && !mine.desk_edited_at && ['booked', 'waitlist'].includes(String(mine.status))) {
        out.rows.push({ ...base, action: 'cancel', bookingId: String(mine.id), leadId: String(mine.lead_id || ''), sessionId: '', what: row.className, when: old });
        continue;
      }
      if (canceled) { out.ignored.canceled += 1; continue; }
      if (!/\b(1st|first|trial|intro)\b/.test(title)) { out.ignored.otherClasses += 1; continue; }
      const gone = { ...base, sessionId: '', what: row.className, when: old };
      // Put on a class here before: that stands, wherever it is now.
      if (mine?.running && ['booked', 'waitlist'].includes(String(mine.status))) { out.rows.push({ ...gone, action: 'here', bookingId: String(mine.id), leadId: String(mine.lead_id || base.leadId) }); continue; }
      const child = splitName(person.child || person.parent);
      if (!base.leadId && mine?.lead_id) gone.leadId = base.leadId = String(mine.lead_id);
      if (!base.leadId && child.firstName) gone.leadId = base.leadId = (await familyLeads(db, locationId, person)).find(item => item.first && sameChild(item, { first: child.firstName, last: child.lastName }))?.id || '';
      // The desk may have called and booked them on a new time already.
      const coming = base.leadId ? (await db.query(
        `select b.id from bookings b join class_sessions s on s.id = b.session_id where b.lead_id = $1 and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled' and s.starts_at > $2::timestamptz limit 1`, [base.leadId, now.toISOString()],
      )).rows[0] : null;
      if (coming) { out.rows.push({ ...gone, action: 'here', bookingId: String(coming.id) }); continue; }
      if (mine && (mine.desk_edited_at || mine.family_changed_at)) { out.rows.push({ ...gone, action: 'canceled_here' }); continue; }
      if (asked.has(callKey(ref))) { out.rows.push({ ...gone, action: 'asked' }); continue; }
      if (!base.name) { out.rows.push({ ...gone, action: 'no_name', name: `GymDesk person ${personId}` }); continue; }
      if (members.has(personId) || lead?.enrolled) { out.rows.push({ ...gone, action: 'was_member' }); continue; }
      const wanted = firstClassTitle(row.className)?.program || (/mini/.test(title) ? 'mini_tigers' : /tiger/.test(title) ? 'tigers' : /fit\s*box/.test(title) ? 'fitboxing' : '');
      const age = /^\d+$/.test(person.age) ? Number(person.age) : null;
      const fits = rank === 1 ? undefined : day.filter(item => item.trial_open && Number(item.taken) < sessionSeatCapacity(Number(item.capacity))
        && (item.trial_program === 'fitboxing') === (wanted === 'fitboxing')
        && (age === null ? !!wanted && item.trial_program === wanted : (item.age_min == null || age >= Number(item.age_min)) && (item.age_max == null || age <= Number(item.age_max))))
        // The same kind of class first, then the nearest time.
        .sort((a, b) => Number(b.trial_program === wanted) - Number(a.trial_program === wanted) || (clock ? Math.abs(minutes(a.clock) - minutes(clock)) - Math.abs(minutes(b.clock) - minutes(clock)) : 0))[0];
      if (!fits) { out.rows.push({ ...gone, action: 'no_class' }); continue; }
      session = fits;
      base.oldTime = { when: old, at: clock };
      if (mine) base.bookingId = String(mine.id);
      session.taken += 1;
      out.rows.push({ ...base, action: 'add', sessionId: String(session.id), what: firstClassLabel(session.trial_program, session.age_min, session.age_max), when: chicagoWhen(session.starts_at) });
      continue;
    }
    if (!session.trial_open) { out.ignored.otherClasses += 1; continue; }
    const at = { sessionId: String(session.id), what: firstClassLabel(session.trial_program, session.age_min, session.age_max), when: chicagoWhen(session.starts_at) };
    const mine = refs.get(ref);
    if (canceled) {
      if (mine && !mine.desk_edited_at && ['booked', 'waitlist'].includes(String(mine.status))) out.rows.push({ ...base, ...at, action: 'cancel', bookingId: String(mine.id), leadId: String(mine.lead_id || '') });
      else out.ignored.canceled += 1;
      continue;
    }
    const ours = mine && ['booked', 'waitlist'].includes(String(mine.status));
    if (mine && (ours ? mine.status === 'booked' || mine.desk_edited_at || rank === 1 : false)) { out.rows.push({ ...base, ...at, action: 'here', bookingId: String(mine.id), leadId: String(mine.lead_id || base.leadId) }); continue; }
    if (mine && !ours && (mine.desk_edited_at || mine.family_changed_at)) { out.rows.push({ ...base, ...at, action: 'canceled_here' }); continue; }
    if (rank === 1) { out.rows.push({ ...base, ...at, action: 'waiting' }); continue; }
    if (!base.name) { out.rows.push({ ...base, ...at, action: 'no_name', name: `GymDesk person ${personId}` }); continue; }
    if (members.has(personId) || lead?.enrolled) { out.rows.push({ ...base, ...at, action: 'was_member' }); continue; }
    const child = splitName(person.child || person.parent);
    if (!base.leadId) base.leadId = (await familyLeads(db, locationId, person)).find(row => row.first && sameChild(row, { first: child.firstName, last: child.lastName }))?.id || '';
    const held = base.leadId ? (await db.query(
      `select id, status from bookings where session_id = $1 and lead_id = $2 and (status = 'booked' or (status = 'cancelled' and (desk_edited_at is not null or family_changed_at is not null))) order by status = 'booked' desc limit 1`, [session.id, base.leadId],
    )).rows[0] : null;
    if (held?.status === 'booked') { out.rows.push({ ...base, ...at, action: 'here', bookingId: String(held.id) }); continue; }
    if (held) { out.rows.push({ ...base, ...at, action: 'canceled_here' }); continue; }
    // Canceled in GymDesk and booked there again: the row we have goes back, so nobody is counted twice.
    if (mine) base.bookingId = String(mine.id);
    session.taken += 1;
    out.rows.push({ ...base, ...at, action: 'add', overFull: session.taken > sessionSeatCapacity(Number(session.capacity)) });
  }
  return out;
}

function view(found: GymdeskPlan): Row {
  const count = (action: Action) => found.rows.filter(row => row.action === action).length;
  return {
    add: count('add'), here: count('here'), cancel: count('cancel'), noClass: count('no_class'), newTime: found.rows.filter(row => row.action === 'add' && row.oldTime).length, asked: count('asked'), noName: count('no_name'), waiting: count('waiting'), canceledHere: count('canceled_here'), wasMember: count('was_member'),
    noPhone: found.rows.filter(row => row.action === 'add' && !row.person.phone).length, ignored: found.ignored, unreadable: found.unreadable,
    rows: found.rows.slice(0, 300).map(row => ({ action: row.action, name: row.name, parent: row.person.parent, phone: row.person.phone, email: row.person.email, age: row.person.age, what: row.what, when: row.when, oldWhen: row.oldTime?.when || '', overFull: row.overFull, closed: row.action === 'add' || row.action === 'here' ? row.closed : '' })),
  };
}

function input(actor: Actor | null, body: Row): { locationId: string; bookings: string; leads: string; staff: Actor } {
  const locationId = String(body.locationId || '');
  if (!isFirstClassSchool(locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const staff = deskAt(actor, locationId);
  const bookings = String(body.bookings || '');
  const leads = String(body.leads || '');
  if (!bookings.trim()) throw new CrmError(400, 'no_file', 'Paste the bookings from GymDesk, or choose the file.');
  if (bookings.length + leads.length > MAX_CHARS) throw new CrmError(413, 'too_big', 'That is too much at once. Export only the coming weeks.');
  return { locationId, bookings, leads, staff };
}

export async function previewGymdesk(pool: SqlPool, actor: Actor | null, body: Row, now: Date): Promise<Row> {
  const { locationId, bookings, leads } = input(actor, body);
  return view(await plan(pool, locationId, bookings, leads, now));
}

/** A closed lead with a class coming: the desk has to see them. */
async function reopen(db: Sql, leadId: string): Promise<void> {
  await db.query(`update leads set pipeline_status = 'new', status = 'new' where id = $1 and pipeline_status = 'lost'`, [leadId]);
  await syncLead(db, leadId);
}

/** Adds what the preview showed. No message goes out. The desk is asked to call only a family whose class time changed or is gone. */
export async function saveGymdesk(pool: SqlPool, actor: Actor | null, body: Row, now: Date): Promise<Row> {
  const { locationId, bookings, leads, staff } = input(actor, body);
  return withTx(pool, async db => {
    // One paste at a time per school.
    await db.query(`select location_id from first_class_settings where location_id = $1 for update`, [locationId]);
    const found = await plan(db, locationId, bookings, leads, now);
    await db.query(`select id from class_sessions where id = any($1::uuid[]) order by id for update`, [[...new Set(found.rows.map(row => row.sessionId).filter(Boolean))]]);
    const freed: string[] = [];
    for (const row of found.rows) {
      if (row.action === 'cancel') {
        await db.query(`update bookings set status = 'cancelled' where id = $1 and desk_edited_at is null`, [row.bookingId]);
        if (row.leadId) await syncLead(db, row.leadId);
        if (row.sessionId) freed.push(row.sessionId);
      }
      if (row.action === 'here' && row.bookingId) {
        // Booked here first: give our row GymDesk's name, so the importer does not add it again.
        // An older booking that has the name keeps it. It is marked as ours, so the importer leaves it alone.
        await db.query(`update bookings set desk_edited_at = coalesce(desk_edited_at, now()) where gymdesk_ref = $2 and id <> $1`, [row.bookingId, row.ref]);
        await db.query(`update bookings set gymdesk_ref = $2, desk_edited_at = coalesce(desk_edited_at, now()) where id = $1 and gymdesk_ref is null and not exists (select 1 from bookings x where x.gymdesk_ref = $2)`, [row.bookingId, row.ref]);
        if (row.leadId && row.closed) await reopen(db, row.leadId);
      }
      if (row.action !== 'add' && row.action !== 'no_class') continue;
      const { person } = row;
      await lockFamily(db, locationId, person);
      const childName = person.child || person.parent;
      const child = splitName(childName);
      const parent = splitName(person.parent || childName);
      let leadId = row.leadId;
      if (leadId) {
        await db.query(`update leads set email = coalesce(nullif(email, ''), nullif($2, '')), phone = coalesce(nullif(phone, ''), nullif($3, '')), child_age = coalesce(nullif(child_age, ''), nullif($4, '')) where id = $1`, [leadId, person.email, person.phone, person.age]);
      } else {
        // Two rows for one new child: the second one finds the lead the first one made.
        const twin = (await db.query(`select entity_id from external_ids where system = 'gymdesk' and entity_type = 'lead' and value = $1`, [leadRef(locationId, row.personId)])).rows[0];
        leadId = twin ? String(twin.entity_id) : String((await db.query(
          `insert into leads (location_id, guardian_name, email, phone, child_name, child_age, source, status, pipeline_status, first_name, last_name, guardian_first_name, guardian_last_name)
           values ($1, $2, nullif($3, ''), nullif($4, ''), $5, nullif($6, ''), 'gymdesk_lead', 'new', 'new', nullif($7, ''), nullif($8, ''), nullif($9, ''), nullif($10, '')) returning id`,
          [locationId, person.parent || childName, person.email, person.phone, childName, person.age, child.firstName, child.lastName, parent.firstName, parent.lastName],
        )).rows[0].id);
      }
      await db.query(`insert into external_ids (entity_type, entity_id, system, value) values ('lead', $1, 'gymdesk', $2) on conflict do nothing`, [leadId, leadRef(locationId, row.personId)]);
      await db.query(`update leads set pipeline_status = 'new', status = 'new' where id = $1 and pipeline_status = 'lost'`, [leadId]);
      if (row.action === 'no_class') {
        await db.query(
          `insert into first_class_requests (request_key, location_id, kind, lead_ids, asked_for) values ($1, $2, 'ask', array[$3::uuid], $4) on conflict (request_key) do nothing`,
          [callKey(row.ref), locationId, leadId, `Booked in GymDesk for ${row.what}, ${row.when}. That class is not on our schedule. Help them pick a new one.`.slice(0, 300)],
        );
        await syncLead(db, leadId);
        continue;
      }
      if (row.bookingId) {
        await db.query(`update bookings set session_id = $2, status = 'booked', cancelled_with_class = null, confirmed_at = now(), confirmed_by = 'GymDesk' where id = $1 and desk_edited_at is null`, [row.bookingId, row.sessionId]);
      } else await db.query(
        `insert into bookings (session_id, kind, lead_id, status, source, gymdesk_ref, booked_at, confirmed_at, confirmed_by) values ($1, 'trial', $2, 'booked', 'gymdesk_import', $3, now(), now(), 'GymDesk')
         on conflict do nothing`,
        [row.sessionId, leadId, row.ref],
      );
      if (row.oldTime) {
        await db.query(
          `update bookings b set call_reason = 'school_moved', confirmed_at = null, confirmed_by = null, call_done_at = null,
                  moved_from = case when $3 <> '' then ((s.starts_at at time zone 'America/Chicago')::date + $3::time) at time zone 'America/Chicago' end
             from class_sessions s where s.id = b.session_id and b.gymdesk_ref = $1 and b.session_id = $2 and b.status = 'booked'`, [row.ref, row.sessionId, row.oldTime.at],
        );
      }
      await syncLead(db, leadId);
    }
    await fillSpots(db, freed, now);
    await db.query(`update first_class_settings set gymdesk_checked_at = now(), gymdesk_checked_by = $2 where location_id = $1`, [locationId, staff.email || 'staff']);
    const out = view(found);
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, location_id, detail) values ($1, 'first_class_gymdesk_added', 'location', $2, $3::jsonb)`,
      [staff.email || null, locationId, JSON.stringify({ added: out.add, newTime: out.newTime, toCall: out.noClass, canceled: out.cancel, here: out.here })],
    );
    return { ok: true, ...out };
  });
}
