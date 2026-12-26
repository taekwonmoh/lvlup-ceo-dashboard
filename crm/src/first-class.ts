/**
 * The rules for a family's free first class: which classes are open, booking, the private
 * link, moving and canceling. The website, the front desk, the pipeline, the enroll form,
 * and the GymDesk paste step all come through here, so they cannot disagree.
 *
 * A free class is a trial booking for a lead on a class with the first-class mark. One child
 * is one lead. Marks (here, did not come) and the desk list are in first-class-desk.ts.
 *
 * The same-day intro credit reads what this writes: the booking, leads.trial_on, and the
 * attended mark. syncLead() is the one place that sets the last two on a lead.
 */
import { createHash } from 'node:crypto';
import { captureWebsiteAttribution, hasAdClick, phone10, queueAdStage, saveWebsiteAttribution, adsConversionsEnabled, type AdsEnv } from './ads-leads.ts';
import { chicagoWhen } from './dates.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { CrmError } from './errors.ts';
import { firstClassLabel, isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { joinName, splitName } from './names.ts';
import { normalizeDeliveryAddress } from './parked-access.ts';
import { safeEqual, signParts } from './photo-sign.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { assertRateLimit } from './public-guard.ts';
import { attributeReferral } from './rollover-routes.ts';
import { promoteEarliestWaitlist } from './schedule-booking.ts';

export const BOOK_CLOSES_MIN = 60;
export const BOOK_OPENS_DAYS = 28;
const MAX_LISTED = 60;
const MAX_STUDENTS = 4;
/** Coming spots one visitor can hold from one day of booking, and spots a school gives out online. */
const SPOTS_PER_VISITOR = 6;
const SPOTS_PER_HOUR = 20;
const SPOTS_PER_DAY = 60;
const FAMILY_PRESSES_PER_DAY = 4;
const CHANGES_PER_DAY = 5;
/** The same press sent again with something different. Each one can write to a new address. */
const CHANGES_PER_PRESS = 3;

export const FIRST_CLASS_PLACES: Record<FirstClassSchool, { name: string; address: string; join: string }> = {
  waunakee: { name: 'Waunakee', address: '1100 Frank H Street, Suite 8, Waunakee, WI 53597', join: 'waunakee' },
  eastmad: { name: 'East Madison', address: '2554 Agriculture Dr, Madison, WI 53718', join: 'east-madison' },
  verona: { name: 'Verona', address: '1155 Clarity Street, Suite 203, Verona, WI 53593', join: 'verona' },
  deforest: { name: 'DeForest', address: '7125 River Rd, DeForest, WI 53532', join: 'deforest' },
};

export type FirstClassEnv = AdsEnv & { CRM_TOKEN_SECRET?: string };

// --- private link -------------------------------------------------------------

/** Without a secret a link could be forged, so there is no default. */
function secretOf(env: FirstClassEnv): string {
  return String(env.CRM_TOKEN_SECRET || '');
}
export function linksReady(env: FirstClassEnv): boolean {
  return secretOf(env).length > 0;
}

export function linkToken(env: FirstClassEnv, bookingId: string): string {
  return `${Buffer.from(bookingId).toString('base64url')}.${signParts(secretOf(env), ['first-class', bookingId])}`;
}

const badLink = () => new CrmError(404, 'bad_link', 'This link does not work. Call us and we will help.');

export function bookingFromToken(env: FirstClassEnv, token: unknown): string {
  const [encoded, sig, extra] = String(token ?? '').slice(0, 300).split('.');
  if (!linksReady(env) || !encoded || !sig || extra !== undefined) throw badLink();
  const id = Buffer.from(encoded, 'base64url').toString('utf8');
  if (!isUuid(id) || !safeEqual(sig, signParts(secretOf(env), ['first-class', id]))) throw badLink();
  return id;
}

/** Proof that the page was opened first. Signed, so a script cannot make one up. */
export function formStamp(env: FirstClassEnv, now: Date): string {
  const at = String(now.getTime());
  return `${at}.${signParts(secretOf(env), ['first-class-form', at])}`;
}

export function formStampOk(env: FirstClassEnv, stamp: unknown, now: Date): boolean {
  const [at, sig] = String(stamp ?? '').slice(0, 200).split('.');
  if (!linksReady(env) || !/^\d{13}$/.test(at || '') || !sig || !safeEqual(sig, signParts(secretOf(env), ['first-class-form', at]))) return false;
  const age = now.getTime() - Number(at);
  return age >= 3_000 && age <= 12 * 3600_000;
}

// --- the switch ---------------------------------------------------------------

export type FirstClassSettings = { on: boolean; messages: Record<string, boolean> };

/** True when the error is a table or column that has not been added yet. */
export function notMigrated(err: unknown): boolean {
  return ['42P01', '42703'].includes(String((err as { code?: string })?.code));
}

export async function schoolsOn(db: Sql): Promise<FirstClassSchool[]> {
  try {
    const rows = (await db.query(`select location_id from first_class_settings where booking_on order by location_id`)).rows;
    return rows.map(row => String(row.location_id)).filter(isFirstClassSchool);
  } catch (err) {
    if (notMigrated(err)) return [];
    throw err;
  }
}

export async function firstClassSettings(db: Sql, locationId: string): Promise<FirstClassSettings> {
  const row = (await db.query(`select booking_on, messages from first_class_settings where location_id = $1`, [locationId])).rows[0];
  return { on: row?.booking_on === true, messages: (row?.messages || {}) as Record<string, boolean> };
}

// --- open classes -------------------------------------------------------------

export type OpenClass = {
  id: string; program: string | null; ageMin: number | null; ageMax: number | null;
  startsAt: string; endsAt: string; title: string; capacity: number; taken: number;
};

const NOT_CLOSED = `not exists (
  select 1 from class_closures x
   where x.closed_on = (s.starts_at at time zone 'America/Chicago')::date
     and (x.template_id = s.template_id or (x.template_id is null and (x.location_id is null or x.location_id = s.location_id))))`;

function openClass(row: Record<string, unknown>): OpenClass {
  const num = (value: unknown) => (value == null ? null : Number(value));
  return {
    id: String(row.id), program: row.trial_program ? String(row.trial_program) : null, ageMin: num(row.age_min), ageMax: num(row.age_max),
    startsAt: new Date(row.starts_at as string).toISOString(), endsAt: new Date(row.ends_at as string).toISOString(),
    title: String(row.title), capacity: Number(row.capacity), taken: Number(row.taken || 0),
  };
}

/** Marked classes from one hour to four weeks out with a free place, soonest first. A class with people waiting has none for the website. Not the switch. */
export async function openClasses(db: Sql, locationId: string, now: Date, staff = false): Promise<OpenClass[]> {
  const rows = (await db.query(
    `select s.id, s.title, s.trial_program, s.age_min, s.age_max, s.starts_at, s.ends_at, s.capacity,
            (select count(*)::int from bookings b where b.session_id = s.id and b.status = 'booked') as taken
       from class_sessions s
      where s.location_id = $1 and s.trial_open and s.status = 'scheduled'
        and s.starts_at >= $2::timestamptz and s.starts_at <= $3::timestamptz and ${NOT_CLOSED}
        ${staff ? '' : `and s.age_min is not null and not exists (select 1 from bookings w where w.session_id = s.id and w.status = 'waitlist')`}
      order by s.starts_at, s.id limit 400`,
    // Staff can book somebody who is standing there into a class that just began.
    [locationId, new Date(now.getTime() + (staff ? -120 : BOOK_CLOSES_MIN) * 60_000).toISOString(), new Date(now.getTime() + BOOK_OPENS_DAYS * 86_400_000).toISOString()],
  )).rows.map(openClass);
  return staff ? rows : rows.filter(row => row.taken < sessionSeatCapacity(row.capacity)).slice(0, MAX_LISTED);
}

export function publicClass(row: OpenClass): Record<string, unknown> {
  return {
    id: row.id, program: row.program, ageMin: row.ageMin, ageMax: row.ageMax, startsAt: row.startsAt, endsAt: row.endsAt,
    ...(sessionSeatCapacity(row.capacity) - row.taken === 1 ? { left: 1 } : {}),
  };
}

/** "18+" is 18. Null when it is not an age. */
export function ageNumber(value: unknown): number | null {
  const found = /^\s*(\d{1,2})\s*\+?\s*$/.exec(String(value ?? ''));
  return found ? Number(found[1]) : null;
}

export function ageFits(age: number, row: { ageMin: number | null; ageMax: number | null }): boolean {
  return (row.ageMin == null || age >= row.ageMin) && (row.ageMax == null || age <= row.ageMax || (age >= 18 && row.ageMax >= 18));
}

export type HeldClass = OpenClass & { locationId: string; open: boolean; waiting: number };

/** Locks the classes in id order, so two bookings can never wait on each other. */
async function lockClasses(db: Sql, ids: string[]): Promise<Map<string, HeldClass>> {
  const all = [...new Set(ids.filter(Boolean))];
  const rows = (await db.query(
    `select s.*, (s.trial_open and s.status = 'scheduled' and ${NOT_CLOSED}) as open_now from class_sessions s where s.id = any($1::uuid[]) order by s.id for update of s`,
    [all],
  )).rows;
  const held = new Map((await db.query(
    `select session_id, count(*) filter (where status = 'booked')::int as taken, count(*) filter (where status = 'waitlist')::int as waiting from bookings where session_id = any($1::uuid[]) group by 1`, [all],
  )).rows.map(row => [String(row.session_id), row]));
  return new Map(rows.map(row => [String(row.id), {
    ...openClass({ ...row, taken: held.get(String(row.id))?.taken || 0 }), locationId: String(row.location_id), open: row.open_now === true, waiting: Number(held.get(String(row.id))?.waiting || 0),
  }]));
}

/** Somebody left a class the caller has locked. Whoever waited longest gets the place, and the desk calls them. */
export async function fillSpots(db: Sql, sessionIds: Iterable<string>, now: Date): Promise<void> {
  for (const id of new Set(sessionIds)) {
    for (;;) {
      const row = (await db.query(
        `select s.capacity, (select count(*)::int from bookings b where b.session_id = s.id and b.status = 'booked') as taken
           from class_sessions s where s.id = $1 and s.status = 'scheduled' and s.starts_at > $2::timestamptz`, [id, now.toISOString()],
      )).rows[0];
      if (!row || Number(row.taken) >= sessionSeatCapacity(Number(row.capacity)) || !await promoteEarliestWaitlist(db, id)) break;
    }
  }
}

// --- what a lead says about its first class -------------------------------------

/**
 * Sets the lead's stage and trial day from its bookings and marks. The intro credit reads both.
 * An enrolled or lost lead is left alone. A lead already marked attended keeps its first day,
 * unless `undo` says the mark was just taken back.
 */
export async function syncLead(db: Sql, leadId: string, opts: { undo?: boolean } = {}): Promise<void> {
  const lead = (await db.query(`select pipeline_status, converted_member_id, trial_on::text as trial_on from leads where id = $1 for update`, [leadId])).rows[0];
  if (!lead || lead.converted_member_id || lead.pipeline_status === 'converted' || lead.pipeline_status === 'lost') return;
  const set = (stage: string, status: string, day: string | null) =>
    db.query(`update leads set pipeline_status = $2, status = $3::lead_status, trial_on = $4::date where id = $1`, [leadId, stage, status, day]);
  const came = (await db.query(`select min(attended_on)::text as day from attendance where lead_id = $1 and status in ('present', 'late')`, [leadId])).rows[0]?.day;
  if (came) {
    const first = lead.pipeline_status === 'trial_attended' && lead.trial_on && String(lead.trial_on) < String(came) ? String(lead.trial_on) : String(came);
    await set('trial_attended', 'showed', first);
    return;
  }
  if (lead.pipeline_status === 'trial_attended' && !opts.undo) return;
  const rows = (await db.query(
    `select b.status, (s.starts_at at time zone 'America/Chicago')::date::text as day, s.starts_at > now() as ahead
       from bookings b join class_sessions s on s.id = b.session_id
      where b.lead_id = $1 and b.kind = 'trial' and b.status in ('booked', 'waitlist', 'no_show') and s.status = 'scheduled'
      order by s.starts_at`,
    [leadId],
  )).rows;
  const booked = rows.filter(row => row.status === 'booked');
  const next = booked.find(row => row.ahead) || booked.at(-1);
  if (next) await set('trial_booked', 'booked', String(next.day));
  else if (rows.some(row => row.status === 'waitlist')) await set('trial_booked', 'booked', null);
  else if (rows.length) await set('trial_booked', 'no_show', null);
  else await set('new', 'new', null);
}

export async function syncLeadsOfSession(db: Sql, sessionId: string): Promise<void> {
  for (const row of (await db.query(`select distinct lead_id from bookings where session_id = $1 and lead_id is not null order by 1`, [sessionId])).rows) await syncLead(db, String(row.lead_id));
}

// --- the form -------------------------------------------------------------------

export type Parent = { first: string; last: string; email: string; phone: string };
export type Student = { self: boolean; first: string; last: string; age: string; years: number; classId: string };
export type FirstClassForm = {
  key: string; locationId: FirstClassSchool; parent: Parent; students: Student[]; note: string; texts: boolean; askedFor: string; from: Record<string, unknown>;
};

const bad = (field: string, message: string, student?: number) =>
  new CrmError(400, `bad_${field}`, message, { field, ...(student === undefined ? {} : { student }) });
const line = (value: unknown, max: number) => (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/i;

/** Letters, spaces, hyphens, apostrophes, and an initial's dot. A name goes into our emails, so never a link. */
export function cleanName(value: unknown): string | null {
  const name = line(value, 60);
  if (!name || name.length > 40 || !/^[\p{L}\p{M}'’. -]+$/u.test(name) || /\p{L}{2,}\.\p{L}/u.test(name)) return null;
  return name;
}

/** The parts of the form every booking needs, checked. Phone or email may be missing only at the desk. */
export function readForm(body: Record<string, any>, need: { classes: boolean }): FirstClassForm {
  if (!isUuid(String(body.key ?? ''))) throw new CrmError(400, 'press_again', 'That did not go through. Press the button again.');
  if (!isFirstClassSchool(body.school)) throw bad('school', 'Pick a school.');
  const p = body.parent && typeof body.parent === 'object' ? body.parent : {};
  const first = cleanName(p.first);
  if (!first) throw bad('parent_first', line(p.first, 60) ? 'Use only letters in the first name.' : 'Enter your first name.');
  const last = cleanName(p.last);
  if (!last) throw bad('parent_last', line(p.last, 60) ? 'Use only letters in the last name.' : 'Enter your last name.');
  const phone = normalizeDeliveryAddress(line(p.phone, 40));
  if (!/^\+1[2-9]\d{9}$/.test(phone)) throw bad('phone', 'Enter a 10-digit phone number.');
  const email = line(p.email, 200).toLowerCase();
  if (!EMAIL.test(email)) throw bad('email', email ? 'Check the email address.' : 'Enter your email.');
  const raw = Array.isArray(body.students) ? body.students : [];
  if (!raw.length) throw bad('child', 'Enter the name of the student.', 0);
  if (raw.length > MAX_STUDENTS) throw bad('students', 'Book up to four people at a time. Call us for a bigger group.');
  const students = raw.map((row: Record<string, unknown>, at: number): Student => {
    const self = row?.self === true;
    const years = self ? 18 : ageNumber(row?.age);
    const name = self ? first : cleanName(row?.first);
    if (!name) throw bad('child', line(row?.first, 60) ? 'Use only letters in the name.' : 'Enter the name of the student.', at);
    const family = self ? last : line(row?.last, 60) ? cleanName(row?.last) : '';
    if (family === null) throw bad('child', 'Use only letters in the name.', at);
    // The page has one box for the name, so "Ava Example" arrives as one.
    const whole = self || family ? { firstName: name, lastName: family } : splitName(name);
    if (years == null || years < 3 || years > 99) throw bad('age', 'Pick an age.', at);
    const classId = String(row?.classId ?? '');
    if (need.classes && !isUuid(classId)) throw bad('class', 'Pick a time.', at);
    return { self, first: whole.firstName, last: whole.lastName, age: years >= 18 ? '18+' : String(years), years, classId: need.classes ? classId.toLowerCase() : '' };
  });
  students.forEach((row, at) => {
    if (students.slice(0, at).some(other => sameChild(other, row))) throw bad('child', 'Enter each person once.', at);
  });
  return {
    key: String(body.key).toLowerCase(), locationId: body.school, parent: { first, last, email, phone }, students,
    note: String(typeof body.note === 'string' ? body.note : '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, 500),
    texts: body.texts === true, askedFor: line(body.askedFor, 300),
    from: body.from && typeof body.from === 'object' && !Array.isArray(body.from) ? body.from : {},
  };
}

// --- one child, one lead ----------------------------------------------------------

const nameKey = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** "Ava" and "Ava Example" are one child, whichever box the last name was typed in. "Ava Other" is not. */
export function sameChild(a: { first: string; last: string }, b: { first: string; last: string }): boolean {
  const [short, long] = [a, b].map(who => nameKey(`${who.first} ${who.last}`).split(' ')).sort((x, y) => x.length - y.length);
  return !!short[0] && short.every((word, at) => word === long[at]);
}

export type LeadMatch = {
  id: string; first: string; last: string; both: boolean;
  /** One of the two matches and nothing is known for the other. */
  blank: boolean;
  /** The lead itself has no email or no phone. What a family types online is not written there until staff say it is theirs. */
  missing: boolean;
};

/**
 * Open leads at this school that share the email or the last ten digits of the phone. Best match
 * first. A blank on the lead counts as what was last typed online for it, if staff were not asked
 * yet, so nobody else can fill the same blank.
 */
export async function familyLeads(db: Sql, locationId: string, contact: { email: string; phone: string }): Promise<LeadMatch[]> {
  const email = contact.email.trim().toLowerCase();
  const digits = phone10(contact.phone);
  if (!email && !digits) return [];
  return (await db.query(
    `with typed as (
       select distinct on (x.lead_id) x.lead_id, r.typed->>'email' as email, r.typed->>'phone' as phone
         from first_class_requests r cross join lateral jsonb_array_elements_text(r.typed->'held') as x(lead_id) order by x.lead_id, r.created_at desc
     ), found as (
       select l.*, coalesce(btrim(l.email), '') = '' or coalesce(btrim(l.phone), '') = '' as missing,
              lower(coalesce(nullif(btrim(l.email), ''), t.email, '')) as use_email, right(regexp_replace(coalesce(nullif(btrim(l.phone), ''), t.phone, ''), '[^0-9]', '', 'g'), 10) as use_phone
         from leads l left join typed t on t.lead_id = l.id::text
        where l.location_id = $1 and l.pipeline_status not in ('lost', 'converted') and l.converted_member_id is null)
     select id, first_name, last_name, child_name, use_email, use_phone, missing from found
      where ($2 <> '' and use_email = $2) or ($3 <> '' and use_phone = $3)
      order by created_at, id`,
    [locationId, email, digits],
  )).rows.map(row => {
    const child = row.first_name ? { firstName: String(row.first_name), lastName: String(row.last_name || '') } : splitName(row.child_name);
    const sameEmail = !!email && row.use_email === email;
    const samePhone = !!digits && row.use_phone === digits;
    return {
      id: String(row.id), first: child.firstName, last: child.lastName, missing: row.missing === true,
      both: sameEmail && samePhone, blank: (sameEmail && !row.use_phone) || (samePhone && !row.use_email),
    };
  }).sort((a, b) => Number(b.both) - Number(a.both));
}

/** One booking at a time for a family at a school, whichever door it comes through. */
export async function lockFamily(db: Sql, locationId: string, contact: { email: string; phone: string }): Promise<void> {
  const keys = [contact.email && `first-class:${locationId}:${contact.email.toLowerCase()}`, phone10(contact.phone) && `first-class:${locationId}:${phone10(contact.phone)}`];
  for (const key of keys.filter(Boolean).sort()) await db.query(`select pg_advisory_xact_lock(hashtext($1))`, [key]);
}

export const CONSENT_WORDS = 'I agree to receive text messages from LVLUP Martial Arts / Go Ninja about classes, scheduling, billing and events.';

/**
 * What a press asked for. `made` is the leads it added, whose contact it may still correct.
 * `held` is the older leads with a blank email or phone: what was typed for them stays here, with
 * the yes to texts, until staff say it is theirs (saveTypedContact in first-class-desk.ts).
 */
export type Typed = {
  parent: { first: string; last: string }; email: string; phone: string; texts: boolean;
  students: Array<{ first: string; last: string; age: string; classId: string }>; made: string[]; held: string[];
};
type Prior = { id: string; done: boolean; kind: string; leadIds: string[]; bookingIds: string[]; typed: Typed | null };

/**
 * The lead each student already has, if any. A family is known when the email and the phone both
 * match, or when one matches and the lead has nothing for the other. When the other one is
 * different it may be anybody who knows a child's name, so they are a new family to us, and the
 * desk sees "Same child?". `prior` is the same press sent before: a lead it added is still its own.
 */
async function knownLeads(db: Sql, form: FirstClassForm, prior?: Prior): Promise<Array<LeadMatch | undefined>> {
  const own = prior?.typed?.made.length ? (await db.query(
    `select id, first_name, last_name, child_name from leads where id = any($1::uuid[]) and location_id = $2 and pipeline_status not in ('lost', 'converted') and converted_member_id is null`,
    [prior.typed.made, form.locationId],
  )).rows.map((row): LeadMatch => {
    const child = row.first_name ? { firstName: String(row.first_name), lastName: String(row.last_name || '') } : splitName(row.child_name);
    return { id: String(row.id), first: child.firstName, last: child.lastName, both: true, blank: false, missing: false };
  }) : [];
  const known = [...own, ...(await familyLeads(db, form.locationId, form.parent)).filter(row => (row.both || row.blank) && !own.some(mine => mine.id === row.id))];
  const used = new Set<string>();
  const take = (row: LeadMatch | undefined) => { if (row) used.add(row.id); return row; };
  // Named matches first, so a lead with no child name cannot be taken by somebody's brother or sister.
  const named = form.students.map(student => take(known.find(row => !used.has(row.id) && row.first && sameChild(row, student))));
  return named.map(row => row || take(known.find(other => !used.has(other.id) && !other.first)));
}

/**
 * Fills in or adds the lead for each student. Only the age is replaced: children have birthdays,
 * and the class is picked by it. An email, a phone, or a yes to texts is never written on an older
 * lead that has a blank: anybody who knows one of the two could have typed the other.
 */
async function leadsFor(db: Sql, form: FirstClassForm, attr: Record<string, string>, found: Array<LeadMatch | undefined>, before: Typed | null = null): Promise<Array<{ id: string; created: boolean; held: boolean }>> {
  const source = hasAdClick(attr) ? (attr.source || 'website') : 'website';
  const out: Array<{ id: string; created: boolean; held: boolean }> = [];
  for (const [at, student] of form.students.entries()) {
    const known = found[at];
    const held = known?.missing === true;
    const childName = joinName(student.first, student.last);
    let id: string;
    if (known) {
      id = known.id;
      const was = (await db.query(`select child_age from leads where id = $1`, [id])).rows[0]?.child_age;
      await db.query(
        `update leads set
           guardian_name = coalesce(nullif(btrim(guardian_name), ''), $2), guardian_first_name = coalesce(guardian_first_name, $3), guardian_last_name = coalesce(guardian_last_name, $4),
           email = case when $13 <> '' and lower(email) = $13 then $5 else email end, phone = case when $14 <> '' and phone = $14 then $6 else phone end,
           child_name = case when coalesce(btrim(child_name), '') = '' or (position(' ' in btrim(child_name)) = 0 and $9 <> '') then $7 else child_name end,
           first_name = coalesce(first_name, $8), last_name = case when position(' ' in btrim(coalesce(first_name, ''))) > 0 then last_name else coalesce(last_name, nullif($9, '')) end,
           child_age = $10,
           source = case when source in ('lvlupma.com', 'website', 'join_page') then $11 else source end, utm = $12::jsonb || utm
         where id = $1`,
        [id, joinName(form.parent.first, form.parent.last), form.parent.first, form.parent.last, form.parent.email, form.parent.phone,
          childName, student.first, student.last, student.age, source, JSON.stringify(attr),
          // The same press sent again with a typing mistake fixed.
          before?.made.includes(id) ? before.email : '', before?.made.includes(id) ? before.phone : ''],
      );
      if (was && String(was) !== student.age) {
        await db.query(
          `insert into audit_log (action, entity_type, entity_id, location_id, detail) values ('lead_age_from_family', 'lead', $1, $2, $3::jsonb)`,
          [id, form.locationId, JSON.stringify({ was: String(was), now: student.age })],
        );
      }
    } else {
      id = String((await db.query(
        `insert into leads (location_id, guardian_name, guardian_first_name, guardian_last_name, email, phone, child_name, first_name, last_name, child_age, source, status, pipeline_status, utm)
         values ($1, $2, $3, nullif($4, ''), $5, nullif($6, ''), $7, $8, nullif($9, ''), $10, $11, 'new', 'new', $12::jsonb) returning id`,
        [form.locationId, joinName(form.parent.first, form.parent.last), form.parent.first, form.parent.last, form.parent.email, form.parent.phone,
          childName, student.first, student.last, student.age, source, JSON.stringify(attr)],
      )).rows[0].id);
    }
    if (form.note) await addNote(db, id, form.note);
    if (form.texts && !held) await db.query(`update leads set text_consent_at = now(), text_consent_words = $2 where id = $1 and text_consent_at is null`, [id, CONSENT_WORDS]);
    if (hasAdClick(attr)) await saveWebsiteAttribution(db, { leadId: id, locationId: form.locationId, attr });
    out.push({ id, created: !known, held });
  }
  return out;
}

export async function addNote(db: Sql, leadId: string, note: string): Promise<void> {
  await db.query(
    `update leads set note = left(case when coalesce(note, '') = '' then $2 when position($2 in note) > 0 then note else $2 || E'\\n' || note end, 1000) where id = $1`,
    [leadId, note],
  );
}

// --- booking ------------------------------------------------------------------------

export type Booked = {
  again: boolean; event: string; requestId: string;
  /** The same press with something different: the first booking was changed to match. */
  changed?: boolean;
  /** `was`: this booking took the child out of a class at that time. Said only to a family we are sure of. */
  classes: Array<{ bookingId: string; leadId: string; startsAt: string; endsAt: string; program: string | null; was?: string }>;
};

const gone = () => new CrmError(409, 'canceled', 'That booking was canceled. Pick a time again.');
const spotTaken = (student: number) => new CrmError(409, 'spot_taken', 'That spot was just taken. Nothing you typed was lost. Pick another time.', { student });

/** "Monday, January 4 at 4:15 PM" for a family. */
const longWhen = (value: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value)).replace(/\u202f/g, ' ').replace(/,? (?=\d+:)/, ' at ').replace(' at at ', ' at ');

function checkClass(row: HeldClass | undefined, locationId: string, now: Date, student?: number, then = ' Pick another time.') {
  const at = student === undefined ? {} : { student };
  if (!row || row.locationId !== locationId || !row.open) throw new CrmError(409, 'class_closed', `That class was just canceled.${then}`, at);
  if (new Date(row.startsAt).getTime() < now.getTime() + BOOK_CLOSES_MIN * 60_000) throw new CrmError(409, 'class_closed', `It is too late to book that class online.${then}`, at);
  return row;
}

export function wrongAge(row: OpenClass, age: string, student: number) {
  const ages = `ages ${row.ageMin} ${row.ageMax == null ? 'and up' : `to ${row.ageMax}`}`;
  return new CrmError(422, 'wrong_age', `This class is for ${ages}. Pick a time for age ${age}.`, { student });
}

/** The bookings a request made, in the order the students were typed. `live` is false when one of them was canceled since. */
async function bookedBy(db: Sql, requestId: string, again: boolean): Promise<Booked & { live: boolean }> {
  const rows = (await db.query(
    `select b.id, b.lead_id, b.first_class_request_id, b.status = 'booked' and s.status = 'scheduled' as live, s.starts_at, s.ends_at, s.trial_program,
            -- An older place that this press moved. For a family we are not sure of, bookOnline makes a new one, so nothing is said.
            case when b.first_class_request_id = r.id and b.created_at < r.created_at and b.family_changed_at >= r.created_at and b.moved_from <> s.starts_at then b.moved_from end as was
       from first_class_requests r
       cross join lateral unnest(r.booking_ids) with ordinality as x(booking_id, at)
       join bookings b on b.id = x.booking_id join class_sessions s on s.id = b.session_id
      where r.id = $1 order by x.at`,
    [requestId],
  )).rows;
  const made = rows.map(row => (row.first_class_request_id ? String(row.first_class_request_id) : ''));
  return {
    again, requestId, live: rows.length > 0 && rows.every(row => row.live === true),
    // The same classes booked again report the first booking, so an ad account never counts two.
    event: made.includes(requestId) ? requestId : made.find(Boolean) || requestId,
    classes: rows.map(row => ({
      bookingId: String(row.id), leadId: String(row.lead_id), program: row.trial_program ? String(row.trial_program) : null,
      startsAt: new Date(row.starts_at).toISOString(), endsAt: new Date(row.ends_at).toISOString(),
      ...(row.was ? { was: new Date(row.was).toISOString() } : {}),
    })),
  };
}

const typedOf = (form: FirstClassForm, leads: Array<{ id: string; created: boolean; held: boolean }> = [], before: Typed | null = null): Typed => ({
  parent: { first: form.parent.first, last: form.parent.last }, email: form.parent.email, phone: form.parent.phone, texts: form.texts,
  students: form.students.map(({ first, last, age, classId }) => ({ first, last, age, classId })),
  made: [...new Set([...(before?.made || []), ...leads.filter(row => row.created).map(row => row.id)])], held: [...new Set(leads.filter(row => row.held).map(row => row.id))],
});
const sameTyped = (a: Typed | null, b: Typed) => !!a && JSON.stringify([a.email, a.phone, a.students.map(row => [row.first, row.last, row.age, row.classId])]) === JSON.stringify([b.email, b.phone, b.students.map(row => [row.first, row.last, row.age, row.classId])]);

/** Takes the key for this press. A second press of the same button waits here for the first. */
async function takeKey(db: Sql, form: FirstClassForm, kind: 'booked' | 'ask', visitor = ''): Promise<Prior> {
  const made = (await db.query(
    `insert into first_class_requests (request_key, location_id, kind, asked_for, visitor) values ($1, $2, $3, nullif($4, ''), nullif($5, '')) on conflict (request_key) do nothing returning id`,
    [form.key, form.locationId, kind, form.askedFor, visitor],
  )).rows[0];
  if (made) return { id: String(made.id), done: false, kind, leadIds: [], bookingIds: [], typed: null };
  const row = (await db.query(`select id, kind, lead_ids, booking_ids, typed from first_class_requests where request_key = $1 for update`, [form.key])).rows[0];
  const prior = { id: String(row.id), kind: String(row.kind), leadIds: (row.lead_ids || []).map(String), bookingIds: (row.booking_ids || []).map(String), typed: (row.typed || null) as Typed | null };
  if (row.kind === 'booked' || row.kind === kind) return { ...prior, done: true };
  await db.query(
    `update first_class_requests set kind = $2, location_id = $3, asked_for = coalesce(nullif($4, ''), asked_for), handled_at = null, handled_by = null where id = $1`,
    [row.id, kind, form.locationId, form.askedFor],
  );
  return { ...prior, done: false };
}

/** The answer to a press that was already saved, or null when it is new or asks for something different. */
export async function repeatOf(db: Sql, form: FirstClassForm): Promise<Booked | null> {
  const row = (await db.query(`select id, typed from first_class_requests where request_key = $1 and kind = 'booked'`, [form.key])).rows[0];
  return row && sameTyped(row.typed, typedOf(form)) ? stillBooked(db, String(row.id)) : null;
}
async function stillBooked(db: Sql, requestId: string): Promise<Booked> {
  const { live, ...booked } = await bookedBy(db, requestId, true);
  if (!live) throw gone();
  return booked;
}

type LiveTrial = { id: string; leadId: string; sessionId: string; status: string; attended: boolean; requestId: string; email: string; phone: string };

/** The coming places these leads hold, soonest first. */
async function comingTrials(db: Sql, leadIds: string[], now: Date, lock = false): Promise<LiveTrial[]> {
  if (!leadIds.length) return [];
  return (await db.query(
    `select b.id, b.lead_id, b.session_id, b.status, b.first_class_request_id, r.typed->>'email' as email, r.typed->>'phone' as phone,
            exists (select 1 from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
       from bookings b join class_sessions s on s.id = b.session_id left join first_class_requests r on r.id = b.first_class_request_id
      where b.lead_id = any($1::uuid[]) and b.kind = 'trial' and b.status in ('booked', 'waitlist') and s.status = 'scheduled' and s.starts_at > $2::timestamptz
      order by s.starts_at, b.id ${lock ? 'for update of b' : ''}`,
    [leadIds, now.toISOString()],
  )).rows.map(row => ({ id: String(row.id), leadId: String(row.lead_id), sessionId: String(row.session_id), status: String(row.status), attended: row.attended === true, requestId: String(row.first_class_request_id || ''), email: String(row.email || ''), phone: String(row.phone || '') }));
}

/** Postgres stops one of two saves that wait on each other. Nothing was saved, so it is safe to start over once. */
async function withTxAgain<T>(pool: SqlPool, fn: (db: Sql) => Promise<T>): Promise<T> {
  try {
    return await withTx(pool, fn);
  } catch (err) {
    if ((err as { code?: string }).code !== '40P01') throw err;
    return withTx(pool, fn);
  }
}

/** Books every student, or nobody. The same press with different students or times changes what it booked before. */
export async function bookOnline(pool: SqlPool, env: FirstClassEnv, form: FirstClassForm, now: Date, visitor = ''): Promise<Booked> {
  const attr = captureWebsiteAttribution({ utm: form.from });
  let created = false;
  let out: Booked;
  try {
    out = await withTxAgain(pool, async db => {
      if (!(await firstClassSettings(db, form.locationId)).on) throw new CrmError(409, 'school_off', 'Booking moved. Pick your time again.');
      const request = await takeKey(db, form, 'booked', visitor);
      if (request.done && sameTyped(request.typed, typedOf(form))) return stillBooked(db, request.id);
      await assertNotFlooded(db, form, visitor, request.done);
      await lockFamily(db, form.locationId, form.parent);
      const found = await knownLeads(db, form, request);
      const knownIds = found.flatMap(row => (row ? [row.id] : []));
      const before = await comingTrials(db, [...new Set([...knownIds, ...request.leadIds])], now);
      const classes = await lockClasses(db, [...form.students.map(row => row.classId), ...before.map(row => row.sessionId)]);
      form.students.forEach((student, at) => {
        const row = checkClass(classes.get(student.classId), form.locationId, now, at);
        if (!ageFits(student.years, row)) throw wrongAge(row, student.age, at);
      });
      await db.query(`select id from leads where id = any($1::uuid[]) order by id for update`, [[...new Set([...knownIds, ...request.leadIds])]]);
      const live = await comingTrials(db, [...new Set([...knownIds, ...request.leadIds])], now, true);

      // Who keeps a place, who moves, and who needs a new one. Nothing about seats is decided until every move is known.
      const plan = form.students.map((student, at) => {
        const match = found[at];
        const mine = match ? live.filter(row => row.leadId === match.id) : [];
        const same = mine.find(row => row.sessionId === student.classId);
        const old = same || mine.find(row => !row.attended);
        // Theirs for sure: the email and the phone are both on the lead, or both were typed when this place was booked.
        const sure = !!old && ((match!.both && !match!.missing) || (old.email === form.parent.email && old.phone === form.parent.phone));
        return { target: classes.get(student.classId)!, match, same, old, sure };
      });
      const room = new Map<string, number>();
      for (const row of plan) if (row.sure && row.old?.status === 'booked' && row.old !== row.same) room.set(row.old.sessionId, (room.get(row.old.sessionId) || 0) + 1);
      plan.forEach(({ target, same, sure }, at) => {
        if (sure && same?.status === 'booked') return;
        const swap = room.get(target.id) || 0;
        if (swap) { room.set(target.id, swap - 1); return; }
        // Only a family we are sure of is told about its own place. Everybody else needs a free one, as a stranger would.
        if (same?.attended || target.taken >= sessionSeatCapacity(target.capacity) || target.waiting > Number(same?.status === 'waitlist')) throw spotTaken(at);
        target.taken += 1;
      });

      const leads = await leadsFor(db, form, attr, found, request.typed);
      created = leads.some(row => row.created);
      await db.query(
        `update first_class_requests set lead_ids = $2::uuid[], typed = $3::jsonb, location_id = $4,
                changes = case when $5 then changes || jsonb_build_array(jsonb_build_object('at', now(), 'school', $4::text, 'visitor', $6::text, 'email', typed->>'email', 'phone', typed->>'phone')) else changes end
          where id = $1`,
        [request.id, leads.map(row => row.id), JSON.stringify(typedOf(form, leads, request.typed)), form.locationId, request.done, visitor],
      );
      const bookings: string[] = [];
      const left: string[] = [];
      for (const [at, { target, same, old, sure }] of plan.entries()) {
        const leadId = leads[at].id;
        if (sure && same?.status === 'booked') { bookings.push(same.id); continue; }
        if (old?.status === 'booked') left.push(old.sessionId);
        if (sure && old) {
          await putInClass(db, old.id, target.id, { requestId: request.id, byFamily: !same });
          bookings.push(old.id);
          continue;
        }
        // A phone or an email alone moves the class, but never hands out the private link the family already has.
        if (old) await db.query(`update bookings set status = 'cancelled', desk_edited_at = now(), call_done_at = now() where id = $1`, [old.id]);
        const booking = String((await db.query(
          `insert into bookings (session_id, kind, lead_id, status, booked_at, first_class_request_id, family_changed_at, moved_from)
           values ($1, 'trial', $2, 'booked', now(), $3, case when $4::uuid is not null then now() end, (select starts_at from class_sessions where id = $4)) returning id`,
          [target.id, leadId, request.id, old && !same ? old.sessionId : null],
        )).rows[0].id);
        await db.query(`insert into attributions (lead_id, location_id, source_type, source_id) values ($1, $2, 'trial', $3)`, [leadId, form.locationId, booking]);
        bookings.push(booking);
      }
      // The same press, sent again without somebody: they do not hold a place any more.
      for (const row of live.filter(item => item.requestId === request.id && request.bookingIds.includes(item.id) && !bookings.includes(item.id) && !item.attended)) {
        await cancelBooking(db, row.id, true);
        if (row.status === 'booked') left.push(row.sessionId);
      }
      for (const id of [...new Set([...leads.map(row => row.id), ...request.leadIds])].sort()) await syncLead(db, id);
      await fillSpots(db, left, now);
      await db.query(`update first_class_requests set booking_ids = $2::uuid[] where id = $1`, [request.id, bookings]);
      await saveReferral(db, form, leads[0].id);
      const { live: _live, ...booked } = await bookedBy(db, request.id, false);
      return { ...booked, changed: request.done };
    });
  } catch (err) {
    if (err instanceof CrmError && (err.code === 'spot_taken' || err.code === 'class_closed')) await saveUnfinished(pool, form, attr, visitor).catch(() => {});
    throw err;
  }
  if (!out.again && !out.changed && out.event === out.requestId && adsConversionsEnabled(env)) {
    const base = { leadId: out.classes[0].leadId, locationId: form.locationId, actionSource: 'website' as const, email: form.parent.email, phone: form.parent.phone, sharedEventId: `fc-${out.event}` };
    try {
      if (created) await queueAdStage(pool, { ...base, stage: 'lead' });
      await queueAdStage(pool, { ...base, stage: 'trial' });
    } catch { /* the class is booked. A missed ad report must not undo that */ }
  }
  return out;
}

/** Moves a booking row into a class that the caller has locked and checked. The private link keeps working. */
export async function putInClass(db: Sql, bookingId: string, sessionId: string, opts: { requestId?: string; byFamily?: boolean } = {}): Promise<void> {
  await db.query(
    `update bookings b set session_id = $2, status = 'booked', cancelled_with_class = null, credit_returned_at = null, desk_edited_at = now(), call_done_at = null, call_reason = null,
            moved_from = case when b.session_id = $2 then b.moved_from else (select starts_at from class_sessions where id = b.session_id) end,
            family_changed_at = case when $4 then now() else b.family_changed_at end,
            confirmed_at = case when $4 then null else b.confirmed_at end, confirmed_by = case when $4 then null else b.confirmed_by end,
            first_class_request_id = coalesce($3::uuid, b.first_class_request_id)
      where b.id = $1`,
    [bookingId, sessionId, opts.requestId || null, opts.byFamily === true],
  );
}

async function saveReferral(db: Sql, form: FirstClassForm, leadId: string): Promise<void> {
  const code = line(form.from.referral, 20).toUpperCase();
  if (!/^[A-Z0-9]{6,16}$/.test(code)) return;
  // A code that is old, mistyped, or already used must not stop the class.
  await db.query('savepoint referral');
  try {
    await attributeReferral(db, { code, leadId, locationId: form.locationId, stage: 'trial_booked', email: form.parent.email });
    await db.query('release savepoint referral');
  } catch {
    await db.query('rollback to savepoint referral');
  }
}

/** Pressed Book, but the time was gone. Staff can call them. The same key later turns this into a booking. */
async function saveUnfinished(pool: SqlPool, form: FirstClassForm, attr: Record<string, string>, visitor: string): Promise<void> {
  await withTx(pool, async db => {
    const made = (await db.query(
      `insert into first_class_requests (request_key, location_id, kind, visitor) values ($1, $2, 'unfinished', nullif($3, '')) on conflict (request_key) do nothing returning id`, [form.key, form.locationId, visitor],
    )).rows[0];
    if (!made) return;
    await saveLeads(db, form, attr, { id: String(made.id), done: false, kind: 'unfinished', leadIds: [], bookingIds: [], typed: null });
  });
}

async function saveLeads(db: Sql, form: FirstClassForm, attr: Record<string, string>, request: Prior): Promise<string[]> {
  await lockFamily(db, form.locationId, form.parent);
  const leads = await leadsFor(db, form, attr, await knownLeads(db, form, request), request.typed);
  await db.query(`update first_class_requests set lead_ids = $2::uuid[], typed = $3::jsonb where id = $1`, [request.id, leads.map(row => row.id), JSON.stringify(typedOf(form, leads, request.typed))]);
  return leads.map(row => row.id);
}

/** Always the same key for the same press, so asking twice is still one line. */
function askKey(key: string): string {
  const hex = createHash('sha256').update(`first-class-ask:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** "Ask us for a time": the leads and one line on the desk's list. */
export async function askForTime(pool: SqlPool, form: FirstClassForm): Promise<void> {
  const attr = captureWebsiteAttribution({ utm: form.from });
  await withTxAgain(pool, async db => {
    if (!(await firstClassSettings(db, form.locationId)).on) throw new CrmError(409, 'school_off', 'Booking moved. Pick your time again.');
    let request = await takeKey(db, form, 'ask');
    // This press is already a booking, and now they want another time. The desk has to see both.
    if (request.done && request.kind === 'booked') request = await takeKey(db, { ...form, key: askKey(form.key) }, 'ask');
    if (request.done) return;
    const [first] = await saveLeads(db, form, attr, request);
    await saveReferral(db, form, first);
  });
}

/** The visitor's address as a mark that cannot be turned back into it. */
export function visitorKey(env: FirstClassEnv, address: string): string {
  return address ? signParts(secretOf(env), ['first-class-visitor', address]).slice(0, 24) : '';
}

/**
 * Stops one visitor, one family, or a crowd of made-up ones from filling a school's classes or
 * from writing to a list of strangers. Counted in spots, from what was saved, because one press
 * can take four. The same press sent again with something different counts as one more each time,
 * and it can only be changed a few times.
 */
async function assertNotFlooded(db: Sql, form: FirstClassForm, visitor: string, changing: boolean): Promise<void> {
  // One at a time for a school, so presses sent together are all counted.
  await db.query(`select pg_advisory_xact_lock(hashtextextended('first-class-spots:' || $1, 0))`, [form.locationId]);
  const row = (await db.query(
    `with recent as (select * from first_class_requests where request_key <> $1 and created_at > now() - interval '1 day'),
          changed as (select c.* from first_class_requests r cross join lateral jsonb_to_recordset(r.changes) as c(at timestamptz, school text, visitor text, email text, phone text)
                       where r.changes <> '[]'::jsonb and c.at > now() - interval '1 day')
     select (select coalesce(sum(greatest(cardinality(booking_ids), 1)), 0)::int from recent where location_id = $2 and kind <> 'ask' and created_at > now() - interval '1 hour')
              + (select count(*)::int from changed where school = $2 and at > now() - interval '1 hour') as hour,
            (select coalesce(sum(greatest(cardinality(booking_ids), 1)), 0)::int from recent where location_id = $2 and kind <> 'ask')
              + (select count(*)::int from changed where school = $2) as day,
            -- What this press said before counts too, but not when it is only now becoming a booking.
            (select count(*)::int from first_class_requests where (request_key <> $1 or $6) and created_at > now() - interval '1 day' and (typed->>'email' = $3 or typed->>'phone' = $4))
              + (select count(*)::int from changed where email = $3 or phone = $4) as family,
            (select count(distinct b.id)::int from recent r join bookings b on b.id = any(r.booking_ids) and b.status = 'booked' join class_sessions s on s.id = b.session_id and s.starts_at > now()
              where $5 <> '' and r.visitor = $5) + (select count(*)::int from changed where $5 <> '' and visitor = $5) as visitor,
            (select jsonb_array_length(changes) from first_class_requests where request_key = $1) as mine`,
    [form.key, form.locationId, form.parent.email, form.parent.phone, visitor, changing],
  )).rows[0];
  if (changing && Number(row.mine) >= CHANGES_PER_PRESS) throw new CrmError(429, 'too_many_changes', 'This booking was changed many times. Call us and we will help.');
  const more = form.students.length;
  if (Number(row.hour) + more > SPOTS_PER_HOUR || Number(row.day) + more > SPOTS_PER_DAY || Number(row.visitor) + more > SPOTS_PER_VISITOR || Number(row.family) >= FAMILY_PRESSES_PER_DAY) throw tooMany();
}

export const tooMany = () => new CrmError(429, 'busy', 'We are getting a lot of bookings right now. Ask us for a time and we will call you.');

// --- the private link ----------------------------------------------------------------

export type LinkedBooking = {
  id: string; leadId: string; locationId: FirstClassSchool; sessionId: string; program: string | null; ageMin: number | null; ageMax: number | null;
  startsAt: string; endsAt: string; state: 'booked' | 'canceled' | 'over'; years: number | null; childName: string; guardianName: string; childAge: string;
};

/** Locks a booking's lead, then the booking. Everything that changes both goes in this order, after the class. */
export async function lockBooking(db: Sql, bookingId: string): Promise<void> {
  await db.query(`select id from leads where id = (select lead_id from bookings where id = $1) for update`, [bookingId]);
  await db.query(`select id from bookings where id = $1 for update`, [bookingId]);
}

/**
 * Locks the booking's class, any other class it could go to, its lead, and the booking, in the
 * order everything else does. The row can move while this waits, and then nothing is changed.
 */
export async function lockWithClass(db: Sql, bookingId: string, others: string[] = []): Promise<Map<string, HeldClass>> {
  const where = async () => String((await db.query(`select session_id from bookings where id = $1`, [bookingId])).rows[0]?.session_id || '');
  const from = await where();
  const classes = await lockClasses(db, [from, ...others]);
  await lockBooking(db, bookingId);
  if (await where() !== from) throw new CrmError(409, 'press_again', 'That did not go through. Press the button again.');
  return classes;
}

/** A booking can be changed online a few times a day. Each change can send a message, and the address was only typed in. */
async function countChange(db: Sql, bookingId: string): Promise<void> {
  try {
    await assertRateLimit(db, {}, { ip: bookingId, endpoint: 'first-class:change', limit: CHANGES_PER_DAY, windowSec: 86_400 });
  } catch (err) {
    if (err instanceof CrmError && err.code === 'rate_limited') throw new CrmError(429, 'too_many_changes', 'This class was changed many times today. Call us and we will help.');
    throw err;
  }
}

export async function linkedBooking(db: Sql, bookingId: string, now: Date): Promise<LinkedBooking> {
  const row = (await db.query(
    `select b.id, b.status, b.session_id, s.location_id, s.trial_program, s.age_min, s.age_max, s.starts_at, s.ends_at, s.status as class_status,
            l.id as lead_id, l.child_age, l.child_name, l.guardian_name, l.pipeline_status, l.converted_member_id,
            exists (select 1 from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
       from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id
      where b.id = $1 and b.kind = 'trial'`,
    [bookingId],
  )).rows[0];
  if (!row || row.pipeline_status === 'lost' || !isFirstClassSchool(row.location_id)) throw badLink();
  const gone = row.status === 'cancelled' || row.status === 'late_cancel' || row.class_status !== 'scheduled';
  const over = new Date(row.starts_at) <= now || row.converted_member_id || row.attended || !(gone || row.status === 'booked' || row.status === 'waitlist');
  return {
    id: String(row.id), leadId: String(row.lead_id), locationId: row.location_id, sessionId: String(row.session_id), program: row.trial_program ? String(row.trial_program) : null,
    ageMin: row.age_min == null ? null : Number(row.age_min), ageMax: row.age_max == null ? null : Number(row.age_max),
    startsAt: new Date(row.starts_at).toISOString(), endsAt: new Date(row.ends_at).toISOString(), state: over ? 'over' : gone ? 'canceled' : 'booked',
    years: ageNumber(row.child_age), childName: String(row.child_name || ''), guardianName: String(row.guardian_name || ''), childAge: String(row.child_age || ''),
  };
}

const fitsBooking = (booking: LinkedBooking, row: OpenClass) => (booking.years == null ? row.program === booking.program : ageFits(booking.years, row));

/** What the private page shows. No name, phone, or email: a forwarded link must not give those away. */
export async function showLink(db: Sql, bookingId: string, now: Date): Promise<Record<string, unknown>> {
  const booking = await linkedBooking(db, bookingId, now);
  const classes = booking.state === 'over' ? [] : (await openClasses(db, booking.locationId, now))
    .filter(row => fitsBooking(booking, row) && !(booking.state === 'booked' && row.id === booking.sessionId));
  return {
    school: booking.locationId, program: booking.program, ageMin: booking.ageMin, ageMax: booking.ageMax,
    startsAt: booking.startsAt, endsAt: booking.endsAt, state: booking.state, classes: classes.map(publicClass),
  };
}

const over = () => new CrmError(409, 'over', 'This class has started or is over. Call the school to set up another.');

/** The family picks another time. Also brings a canceled class back at a new time. */
export async function moveByLink(pool: SqlPool, bookingId: string, sessionId: unknown, now: Date): Promise<{ changed: boolean }> {
  const classId = String(sessionId ?? '').toLowerCase();
  if (!isUuid(classId)) throw bad('class', 'Pick a time.');
  return withTxAgain(pool, async db => {
    const classes = await lockWithClass(db, bookingId, [classId]);
    const booking = await linkedBooking(db, bookingId, now);
    if (booking.state === 'over') throw over();
    if (booking.state === 'booked' && booking.sessionId === classId) return { changed: false };
    // A new time that does not work leaves the old class as it is, and the family has to hear that.
    const still = booking.state === 'booked' ? ` You still have your class on ${longWhen(booking.startsAt)}. Pick another time if you like.` : ' Pick another time.';
    const row = checkClass(classes.get(classId), booking.locationId, now, undefined, still);
    // The age is not said: whoever holds a forwarded link must not learn it.
    if (!fitsBooking(booking, row)) throw new CrmError(422, 'wrong_age', 'That class is for a different age. Pick another time.');
    // One child holds one place. An older, canceled link must not undo a newer booking.
    const other = (await comingTrials(db, [booking.leadId], now)).find(item => item.id !== bookingId && (booking.state === 'canceled' || item.sessionId === classId));
    if (other) throw new CrmError(409, 'have_newer', 'You already have another class booked. Use the newer link or call us.');
    if (row.waiting || row.taken >= sessionSeatCapacity(row.capacity)) throw new CrmError(409, 'spot_taken', `That spot was just taken.${still}`, { student: 0 });
    await countChange(db, bookingId);
    await putInClass(db, bookingId, classId, { byFamily: true });
    await syncLead(db, booking.leadId);
    if (booking.state === 'booked') await fillSpots(db, [booking.sessionId], now);
    return { changed: true };
  });
}

export async function cancelByLink(pool: SqlPool, bookingId: string, now: Date): Promise<{ changed: boolean }> {
  return withTxAgain(pool, async db => {
    await lockWithClass(db, bookingId);
    const booking = await linkedBooking(db, bookingId, now);
    if (booking.state === 'over') throw over();
    if (booking.state === 'canceled') return { changed: false };
    await countChange(db, bookingId);
    await cancelBooking(db, bookingId, true);
    await syncLead(db, booking.leadId);
    await fillSpots(db, [booking.sessionId], now);
    return { changed: true };
  });
}

export async function cancelBooking(db: Sql, bookingId: string, byFamily: boolean): Promise<void> {
  await db.query(
    `update bookings b set status = 'cancelled', desk_edited_at = now(), confirmed_at = null, confirmed_by = null, call_done_at = null, call_reason = null,
            moved_from = (select starts_at from class_sessions where id = b.session_id),
            family_changed_at = case when $2 then now() else null end
      where id = $1`,
    [bookingId, byFamily],
  );
}

/** "Tue, Jan 5 at 4:30 PM, Tigers, ages 5 to 7" for staff screens and errors. */
export function classWords(row: { startsAt: string; program: string | null; ageMin: number | null; ageMax: number | null }): string {
  return `${chicagoWhen(row.startsAt)}, ${firstClassLabel(row.program, row.ageMin, row.ageMax)}`;
}

export { lockClasses, checkClass, spotTaken, comingTrials, withTxAgain };
