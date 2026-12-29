/**
 * One lead, opened. The page a lead card, a search result and "Open lead" on a class list all go to.
 *
 *   GET   /v1/leads/:id          everything about one lead, for staff at that lead's school
 *   PATCH /v1/leads/:id          change the names, date of birth, email, phone, or close and reopen
 *   POST  /v1/leads/:id/notes    add a staff note
 *
 * The two saves are behind the switch lead_profile_edit (migration 283), off until the owner turns
 * it on. The read is open: it shows only what the Leads list, the class list and the Messages page
 * already show the same login. A coach sees no email, no phone and no messages, as on those pages.
 *
 * Every route answers "Not found" for a lead at a school this login does not have, and for a lead
 * of the other side when the page says which side it is on. Nothing here sends a message, and
 * nothing here reads or changes a bill, a card or a membership.
 */
import { canSeeLocation, platformRoleOf, textShown, assertStaff, type Actor } from './auth.ts';
import { SIDE_LOCATIONS, sideOf, type Side } from './brand-side.ts';
import { chicagoToday, chicagoWhen } from './dates.ts';
import { CrmError } from './errors.ts';
import { canEnroll } from './scope.ts';
import { leadColumns, leadSwitch } from './lead-switch.ts';
import { sourceGroup, sourceLabel } from './lead-source.ts';
import { leadNames, stageLabel, stageSql } from './lead-stage.ts';
import { assertNoPhoneText, joinName } from './names.ts';
import { HELD_BY_MAIL_SERVICE } from './outbound-log.ts';
import { normalizeDeliveryAddress } from './parked-access.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { STAFF_MESSAGE_KEY } from './staff-messages.ts';
import { syncLead } from './first-class.ts';

type Row = Record<string, any>;
type Result = { status: number; body: Record<string, unknown> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isLeadId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const notFound = () => new CrmError(404, 'not_found', 'Not found.');
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function leadSideOf(locationId: string): Side {
  return SIDE_LOCATIONS.goninja.includes(locationId) ? 'goninja' : 'lvlup';
}

/** Front desk, school leads, managers and owners. A coach reads names and classes only. */
export function seesContact(actor: Actor): boolean {
  return canEnroll(platformRoleOf(actor));
}

/** A school lead, a manager or an owner. */
export function managesLeads(actor: Actor): boolean {
  const role = platformRoleOf(actor);
  return actor.role === 'admin' || role === 'owner' || role === 'school_lead' || role === 'ops';
}

function staffOnly(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

/** Whole years on a day. Null for a date that is not real, in the future, or over 120 years back. */
export function ageOn(birthDate: string | null | undefined, today = chicagoToday()): number | null {
  if (!birthDate || !DAY.test(birthDate)) return null;
  const [y, m, d] = birthDate.split('-').map(Number);
  const real = new Date(Date.UTC(y, m - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) return null;
  if (birthDate > today) return null;
  const [ty, tm, td] = today.split('-').map(Number);
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
  return age >= 0 && age <= 120 ? age : null;
}

/** A birth date typed by staff, or '' when the box was left empty. */
export function readBirthDate(value: unknown, today = chicagoToday()): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (ageOn(text, today) === null) throw new CrmError(400, 'bad_birth_date', 'Enter a real date of birth, in the past.');
  return text;
}

async function loadLead(db: Pick<Sql, 'query'>, actor: Actor, id: string, side: Side | null, has: boolean, lock = false): Promise<Row> {
  if (!isLeadId(id)) throw notFound();
  const extra = has ? `, l.birth_date::text as birth_date, l.merged_into_id, l.merged_at, l.merged_by` : `, null::text as birth_date, null::uuid as merged_into_id, null::timestamptz as merged_at, null::text as merged_by`;
  const row = (await db.query(
    `select l.id, l.location_id, loc.name as school, l.pipeline_status, ${lock ? 'l.pipeline_status' : stageSql('l')} as stage, l.status::text as status,
            l.guardian_name, l.guardian_first_name, l.guardian_last_name, l.first_name, l.last_name, l.child_name, l.child_age,
            l.email, l.secondary_email, l.phone, l.source, l.trial_on::text as trial_on, l.converted_member_id, l.note, l.created_at${extra}
       from leads l join locations loc on loc.id = l.location_id
      where l.id = $1${lock ? ' for update of l' : ''}`, [id])).rows[0];
  if (!row || !canSeeLocation(actor, String(row.location_id))) throw notFound();
  if (side && leadSideOf(String(row.location_id)) !== side) throw notFound();
  return row;
}

const KIND_WORDS: Record<string, string> = {
  after_school: 'After School message',
  automation: 'Automatic message',
  booking_confirmation: 'Booking confirmation',
  broadcast: 'Message to a group',
  camp_confirmation: 'Camp confirmation',
  class_change: 'Class change notice',
  class_reminder: 'Class reminder',
  dunning_notice: 'Payment notice',
  lesson_alert: 'Lesson alert',
  party_confirmation: 'Party confirmation',
  payment_failed: 'Payment notice',
  receipt: 'Receipt',
  registration_moved: 'Sign-up moved notice',
  retention_checkin: 'Check-in message',
  trial_confirmation: 'First class confirmation',
  waiver_request: 'Waiver request',
};
const STATUS_WORDS: Record<string, string> = {
  sent: 'Sent', held: 'Held by the mail service', dropped: 'Not sent', deferred: 'Waiting to send', suppressed: 'Not sent. They opted out.', disabled: 'Not sent. Sending is off.', failed: 'Did not go through',
};

/** The addresses a lead can be written to, as the message history stores them. */
function addressesOf(rows: Row[]): { emails: string[]; phones: string[] } {
  const emails = new Set<string>(), phones = new Set<string>();
  for (const row of rows) {
    for (const value of [row.email, row.secondary_email]) {
      const email = String(value || '').trim().toLowerCase();
      if (EMAIL.test(email)) emails.add(email);
    }
    const phone = normalizeDeliveryAddress(row.phone);
    if (phone && !phone.includes('@')) phones.add(phone);
  }
  return { emails: [...emails], phones: [...phones] };
}

/**
 * Every email and text to and from this lead's addresses, newest first, at the schools of this
 * side that the login has. A staff message shows its words. A system message can carry a private
 * link, so only its kind is shown, as on the Messages page.
 */
async function messagesOf(db: Pick<Sql, 'query'>, actor: Actor, lead: Row, merged: Row[]): Promise<Row[]> {
  const { emails, phones } = addressesOf([lead, ...merged]);
  if (!emails.length && !phones.length) return [];
  const schools = SIDE_LOCATIONS[leadSideOf(String(lead.location_id))].filter(id => canSeeLocation(actor, id));
  const rows = (await db.query(
    `select * from (
       select 'in_' || i.id as id, 'in' as dir, i.channel, null as kind, i.subject, i.body, 'received' as status, i.received_at as at, i.location_id
         from inbound_messages i
        where ((i.channel = 'email' and lower(i.from_address) = any($1::text[])) or (i.channel = 'sms' and lower(i.from_address) = any($2::text[])))
          and i.location_id = any($3::text[])
       union all
       select 'out_' || o.id, 'out', o.channel, case when o.idempotency_key like '${STAFF_MESSAGE_KEY}:%' then null else o.kind end,
              o.payload->>'subject',
              case when o.idempotency_key like '${STAFF_MESSAGE_KEY}:%' then coalesce(o.payload->>'text', o.preview) end,
              case when o.status = 'sent' and o.reason = '${HELD_BY_MAIL_SERVICE}' then 'held' else o.status end, o.created_at, o.location_id
         from outbound_message_log o
        where o.payload ? 'to' and o.kind <> 'staff_2fa'
          and ((o.channel = 'email' and lower(o.payload->>'to') = any($1::text[])) or (o.channel = 'sms' and lower(o.payload->>'to') = any($2::text[])))
          and o.location_id = any($3::text[])
     ) t order by at desc, id limit 200`,
    [emails, phones, schools],
  )).rows as Row[];
  return rows.map(row => {
    const system = row.dir === 'out' && row.kind;
    return {
      id: String(row.id),
      direction: row.dir === 'in' ? 'received' : 'sent',
      channel: row.channel === 'sms' ? 'sms' : 'email',
      at: new Date(row.at).toISOString(),
      when: chicagoWhen(row.at),
      subject: system ? null : textShown(actor, String(row.location_id), row.subject ?? null),
      body: system ? null : textShown(actor, String(row.location_id), row.body ?? null),
      kind: system ? (KIND_WORDS[String(row.kind)] || 'Automatic message') : null,
      status: row.dir === 'in' ? 'Received' : (STATUS_WORDS[String(row.status)] || 'Sent'),
    };
  });
}

const BOOKING_WORDS: Record<string, string> = {
  first_class_booked: 'First class booked by staff',
  first_class_moved: 'First class moved',
  first_class_here: 'Marked here at the first class',
  first_class_absent: 'Marked absent from the first class',
  first_class_undo: 'First class mark taken back',
  first_class_confirmed: 'Family confirmed the first class',
  first_class_called: 'Staff called about the first class',
  first_class_no_more_calls: 'No more calls about the first class',
  first_class_canceled: 'First class canceled',
  first_class_not_real: 'Marked as not a real lead',
  first_class_gymdesk_added: 'First class copied from GymDesk',
};
const LEAD_WORDS: Record<string, string> = {
  lead_added: 'Added at the front desk',
  lead_edited: 'Details changed',
  lead_closed: 'Lead closed',
  lead_reopened: 'Lead reopened',
  lead_note_added: 'Note added',
  lead_merged: 'Another lead was merged into this one',
  lead_merged_away: 'Merged into another lead',
  lead_age_from_family: 'Age filled in from the family',
};
const FIELD_WORDS: Record<string, string> = {
  studentName: 'student name', parentName: 'parent name', birthDate: 'date of birth', age: 'age', email: 'email', phone: 'phone',
};

/** What happened to this lead, newest first. Read from what is already kept: nothing new is recorded to make it. */
async function historyOf(db: Pick<Sql, 'query'>, lead: Row, ids: string[]): Promise<Row[]> {
  const out: Array<{ at: Date; what: string; by: string | null }> = [];
  out.push({ at: new Date(lead.created_at), what: `Came in as a lead. Source: ${sourceLabel(lead.source)}.`, by: null });
  const bookings = (await db.query(
    `select b.id, b.status, b.created_at, coalesce(b.booked_at, b.created_at) as booked_at, s.starts_at, s.title, b.source,
            exists (select 1 from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as came
       from bookings b join class_sessions s on s.id = b.session_id
      where b.lead_id = any($1::uuid[]) and b.kind = 'trial' order by b.created_at`, [ids])).rows as Row[];
  for (const b of bookings) {
    out.push({ at: new Date(b.booked_at), what: `First class booked: ${String(b.title || 'Class')}, ${chicagoWhen(b.starts_at)}.`, by: null });
    if (b.came) out.push({ at: new Date(b.starts_at), what: `Came to the first class: ${String(b.title || 'Class')}.`, by: null });
  }
  const audits = (await db.query(
    `select a.action, a.actor_email, a.at, a.detail,
            (select nullif(btrim(s.name), '') from staff_users s where lower(s.email) = lower(a.actor_email) limit 1) as by_name
       from audit_log a
      where (a.entity_type = 'lead' and a.entity_id = any($1::uuid[]))
         or (a.entity_type = 'booking' and a.entity_id = any($2::uuid[]))
      order by a.at desc limit 200`, [ids, bookings.map(b => b.id)])).rows as Row[];
  for (const a of audits) {
    const action = String(a.action);
    let what = LEAD_WORDS[action] || BOOKING_WORDS[action];
    if (!what) continue;
    if (action === 'lead_edited' && Array.isArray(a.detail?.fields)) {
      const names = (a.detail.fields as unknown[]).map(f => FIELD_WORDS[String(f)]).filter(Boolean);
      if (names.length) what = `Changed: ${names.join(', ')}`;
    }
    const by = a.by_name ? String(a.by_name) : a.actor_email ? String(a.actor_email).split('@')[0] : null;
    out.push({ at: new Date(a.at), what: what.endsWith('.') ? what : what + '.', by });
  }
  if (lead.converted_member_id || lead.pipeline_status === 'converted') out.push({ at: new Date(8640000000000000), what: 'Enrolled as a member.', by: null });
  out.sort((a, b) => b.at.getTime() - a.at.getTime());
  return out.map(one => ({
    at: one.at.getTime() === 8640000000000000 ? null : one.at.toISOString(),
    when: one.at.getTime() === 8640000000000000 ? '' : chicagoWhen(one.at),
    what: one.what, by: one.by,
  }));
}

/** GET /v1/leads/:id */
export async function readLeadProfile(pool: SqlPool, actorIn: Actor | null, id: string, search: URLSearchParams): Promise<Result> {
  const actor = staffOnly(actorIn);
  const has = await leadColumns(pool);
  const lead = await loadLead(pool, actor, id, sideOf(search.get('side')), has);
  const contact = seesContact(actor);
  const merged = has ? (await pool.query(
    `select id, email, secondary_email, phone, guardian_name, first_name, last_name, child_name, guardian_first_name, guardian_last_name, merged_at
       from leads where merged_into_id = $1 order by merged_at`, [lead.id])).rows as Row[] : [];
  const ids = [String(lead.id), ...merged.map(row => String(row.id))];
  const names = leadNames(lead);
  const birth = lead.birth_date ? String(lead.birth_date) : null;
  const typedAge = /^\d{1,3}$/.test(String(lead.child_age ?? '').trim()) ? Number(String(lead.child_age).trim()) : null;
  const age = birth ? ageOn(birth) : typedAge;

  const tags = (await pool.query(
    `select t.id, t.name, t.color from entity_tags e join tags t on t.id = e.tag_id where e.lead_id = $1 and not t.archived order by lower(t.name)`, [lead.id])).rows as Row[];
  const notes = (await pool.query(
    `select n.id, n.body, n.created_at, n.source, n.original_noted_on::text as noted_on,
            coalesce(nullif(btrim(s.name), ''), n.author_label) as by_name
       from member_notes n left join staff_users s on s.id = n.author_staff_id
      where n.lead_id = any($1::uuid[]) and n.deleted_at is null order by n.pinned desc, n.created_at desc limit 100`, [ids])).rows as Row[];
  const first = (await pool.query(
    `select b.id, b.status, s.starts_at, s.title, s.location_id, loc.name as school,
            exists (select 1 from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
       from bookings b join class_sessions s on s.id = b.session_id join locations loc on loc.id = s.location_id
      where b.lead_id = $1 and b.kind = 'trial' and b.status in ('booked', 'waitlist', 'no_show') and s.status = 'scheduled'
      order by (b.status = 'booked' and s.starts_at > now()) desc, s.starts_at desc limit 1`, [lead.id])).rows[0] as Row | undefined;
  const asked = (await pool.query(
    `select w.source, w.about, w.message, w.created_at from web_requests w where w.lead_id = any($1::uuid[]) order by w.created_at desc limit 20`, [ids],
  ).catch(err => { if ((err as { code?: string }).code === '42P01') return { rows: [] as Row[] }; throw err; })).rows as Row[];
  const into = lead.merged_into_id ? (await pool.query(`select id, location_id, first_name, last_name, child_name, guardian_name, guardian_first_name, guardian_last_name from leads where id = $1`, [lead.merged_into_id])).rows[0] as Row | undefined : undefined;

  const open = !lead.merged_into_id && lead.pipeline_status !== 'converted' && !lead.converted_member_id;
  const editOn = await leadSwitch(pool, 'lead_profile_edit');
  const legacy = String(lead.note || '').trim();
  return {
    status: 200,
    body: {
      lead: {
        id: String(lead.id),
        locationId: String(lead.location_id),
        school: String(lead.school),
        side: leadSideOf(String(lead.location_id)),
        stage: lead.merged_into_id ? 'merged' : String(lead.stage),
        stageLabel: lead.merged_into_id ? 'Merged into another lead' : stageLabel(lead.stage),
        name: names.student || names.parent || 'No name yet',
        unnamed: names.unnamed,
        studentName: names.student, studentFirst: names.studentFirst, studentLast: names.studentLast,
        parentName: names.parent, parentFirst: names.parentFirst, parentLast: names.parentLast,
        birthDate: birth,
        age,
        ageFrom: birth ? 'birthDate' : typedAge !== null ? 'typed' : null,
        ageText: birth || typedAge !== null ? null : (String(lead.child_age ?? '').trim() || null),
        email: contact ? (lead.email ? String(lead.email) : null) : null,
        secondaryEmail: contact ? (lead.secondary_email ? String(lead.secondary_email) : null) : null,
        phone: contact ? (lead.phone ? String(lead.phone) : null) : null,
        source: String(lead.source || ''),
        sourceLabel: sourceLabel(lead.source),
        sourceGroup: sourceGroup(lead.source),
        createdAt: new Date(lead.created_at).toISOString(),
        created: chicagoWhen(lead.created_at),
        trialOn: lead.trial_on ?? null,
        memberId: lead.converted_member_id ? String(lead.converted_member_id) : null,
        mergedInto: into ? { id: String(into.id), name: leadNames(into).student || leadNames(into).parent || 'No name yet' } : null,
        mergedFrom: merged.map(row => ({ id: String(row.id), name: leadNames(row).student || leadNames(row).parent || 'No name yet' })),
      },
      tags: tags.map(tag => ({ id: String(tag.id), name: String(tag.name), color: tag.color ? String(tag.color) : null })),
      notes: [
        ...notes.map(note => ({
          id: String(note.id), body: String(note.body), at: new Date(note.created_at).toISOString(),
          when: note.noted_on ? String(note.noted_on) : chicagoWhen(note.created_at),
          by: note.by_name ? String(note.by_name) : note.source === 'gymdesk_import' ? 'From GymDesk' : null,
        })),
        ...(legacy ? [{ id: 'first', body: legacy, at: null, when: '', by: 'From the booking' }] : []),
      ],
      firstClass: first ? {
        bookingId: String(first.id), title: String(first.title || 'Class'), startsAt: new Date(first.starts_at).toISOString(), when: chicagoWhen(first.starts_at),
        school: String(first.school), locationId: String(first.location_id),
        mark: first.attended ? 'here' : first.status === 'no_show' ? 'absent' : first.status === 'waitlist' ? 'waitlist' : new Date(first.starts_at).getTime() > Date.now() ? 'ahead' : 'unmarked',
      } : null,
      requests: asked.map(row => ({ source: sourceLabel(row.source), about: row.about ? String(row.about) : null, message: contact && row.message ? String(row.message) : null, when: chicagoWhen(row.created_at) })),
      history: await historyOf(pool, lead, ids),
      messages: contact ? await messagesOf(pool, actor, lead, merged) : [],
      can: {
        contact,
        edit: editOn && has && open && contact,
        note: editOn && open,
        message: contact && open,
      },
    },
  };
}

const line = (value: unknown, max: number) => (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function needSwitch(pool: SqlPool): Promise<void> {
  if (!await leadSwitch(pool, 'lead_profile_edit') || !await leadColumns(pool)) {
    throw new CrmError(409, 'lead_edit_off', 'Changing a lead is turned off, so nothing was saved.');
  }
}

/** PATCH /v1/leads/:id */
export async function editLead(pool: SqlPool, actorIn: Actor | null, id: string, body: Record<string, unknown>, search: URLSearchParams): Promise<Result> {
  const actor = staffOnly(actorIn);
  if (!seesContact(actor)) throw new CrmError(403, 'forbidden', 'The front desk or a school lead does this.');
  await needSwitch(pool);
  const side = sideOf(search.get('side'));
  
  await withTx(pool, async db => {
    const lead = await loadLead(db, actor, id, side, true, true);
    if (lead.merged_into_id) throw new CrmError(409, 'lead_merged', 'This lead was merged into another one. Open that lead instead.');
    if (lead.converted_member_id || lead.pipeline_status === 'converted') throw new CrmError(409, 'lead_enrolled', 'This lead is a member now. Change the member instead.');
    const set: string[] = [], args: unknown[] = [id], fields: string[] = [];
    const put = (column: string, value: unknown, cast = '') => { args.push(value); set.push(`${column} = $${args.length}${cast}`); };
    const has = (key: string) => Object.hasOwn(body, key);

    if (has('studentFirst') || has('studentLast')) {
      const first = line(body.studentFirst, 60), last = line(body.studentLast, 60);
      if (!first) throw new CrmError(400, 'bad_student', 'Enter the student’s first name.');
      assertNoPhoneText(joinName(first, last));
      put('first_name', first); put('last_name', last || null); put('child_name', joinName(first, last));
      fields.push('studentName');
    }
    if (has('parentFirst') || has('parentLast')) {
      const first = line(body.parentFirst, 60), last = line(body.parentLast, 60);
      if (!first) throw new CrmError(400, 'bad_guardian', 'Enter the parent’s first name.');
      assertNoPhoneText(joinName(first, last));
      put('guardian_first_name', first); put('guardian_last_name', last || null); put('guardian_name', joinName(first, last));
      fields.push('parentName');
    }
    if (has('birthDate')) {
      const birth = readBirthDate(body.birthDate);
      put('birth_date', birth || null, '::date');
      // The age box follows the date, so every page that still reads the age is right.
      if (birth) put('child_age', String(ageOn(birth)));
      fields.push('birthDate');
    }
    if (has('age') && !(has('birthDate') && String(body.birthDate ?? '').trim())) {
      const age = line(body.age, 3);
      if (age && !/^\d{1,2}$/.test(age)) throw new CrmError(400, 'bad_age', 'Enter the age as a number.');
      if (age && lead.birth_date && !has('birthDate')) throw new CrmError(400, 'bad_age', 'This lead has a date of birth. Change the date instead.');
      put('child_age', age || null);
      fields.push('age');
    }
    if (has('email')) {
      const email = line(body.email, 200).toLowerCase();
      if (email && !EMAIL.test(email)) throw new CrmError(400, 'bad_email', 'That email does not look right.');
      put('email', email || null);
      fields.push('email');
    }
    if (has('phone')) {
      const typed = line(body.phone, 40);
      const phone = typed ? normalizeDeliveryAddress(typed) : '';
      if (typed && (!phone || phone.includes('@'))) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
      put('phone', phone || null);
      fields.push('phone');
    }
    let action = 'lead_edited';
    if (has('closed')) {
      if (body.closed === true && lead.pipeline_status !== 'lost') { set.push(`pipeline_status = 'lost'`, `status = 'cold'`); action = 'lead_closed'; }
      if (body.closed === false && lead.pipeline_status === 'lost') { set.push(`pipeline_status = 'new'`, `status = 'new'`); action = 'lead_reopened'; }
    }
    if (!set.length) throw new CrmError(400, 'nothing_to_save', 'Nothing was changed.');
    await db.query(`update leads set ${set.join(', ')} where id = $1`, args);
    const after = (await db.query(`select email, phone from leads where id = $1`, [id])).rows[0];
    if (!after.email && !after.phone) throw new CrmError(400, 'no_contact', 'Keep a phone number or an email, so somebody can call them back.');
    // A reopened lead goes back to the stage its first class says.
    if (action === 'lead_reopened') await syncLead(db, id);
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'lead', $3, $4, $5::jsonb)`,
      [actor.email, action, id, lead.location_id, JSON.stringify({ fields })],
    );
    if (action !== 'lead_edited' && fields.length) {
      await db.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'lead_edited', 'lead', $2, $3, $4::jsonb)`,
        [actor.email, id, lead.location_id, JSON.stringify({ fields })],
      );
    }
  });
  return readLeadProfile(pool, actor, id, search);
}

/** POST /v1/leads/:id/notes */
export async function addLeadNote(pool: SqlPool, actorIn: Actor | null, id: string, body: Record<string, unknown>, search: URLSearchParams): Promise<Result> {
  const actor = staffOnly(actorIn);
  await needSwitch(pool);
  const text = String(body.body ?? '').trim();
  if (!text || text.length > 4000) throw new CrmError(400, 'bad_note', 'Write a note under 4000 characters.');
  assertNoPhoneText(text, 'Notes cannot include phone numbers.');
  const side = sideOf(search.get('side'));
  await withTx(pool, async db => {
    const lead = await loadLead(db, actor, id, side, true, true);
    if (lead.merged_into_id) throw new CrmError(409, 'lead_merged', 'This lead was merged into another one. Open that lead instead.');
    const author = (await db.query(`select id from staff_users where lower(email) = lower($1) limit 1`, [actor.email])).rows[0]?.id ?? null;
    const note = (await db.query(
      `insert into member_notes (lead_id, body, author_staff_id, author_label) values ($1, $2, $3, $4) returning id`,
      [id, text, author, author ? null : String(actor.email).split('@')[0].slice(0, 120)],
    )).rows[0];
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'lead_note_added', 'lead', $2, $3, $4::jsonb)`,
      [actor.email, id, lead.location_id, JSON.stringify({ noteId: note.id })],
    );
  });
  return { ...(await readLeadProfile(pool, actor, id, search)), status: 201 };
}
