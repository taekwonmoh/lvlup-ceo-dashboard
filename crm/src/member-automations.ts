/**
 * Automatic messages for new members, sparring gear, and upgrades. LVLUP only.
 *
 * It works like the first-class follow-ups: a switch in the database, one saved row for each
 * message so it goes once, a fresh look at the family right before each send, and the same door
 * out (sendMemberNotice). The automation catalog is not used, because it only makes dry runs.
 *
 * planFor() answers "what is due for this student on this day" and is used by the sender and by
 * the owner's 14-day list, so the list cannot promise something else than what is sent.
 *
 * A message that could not go (a hold, a declined payment, a pause) is not saved up. When it is
 * too late for it, it is left out for good.
 */
import { phone10 } from './ads-leads.ts';
import { toE164 } from './automation-run.ts';
import { cadenceOf } from './billing-plan.ts';
import { addDays, PLAN_NAMES_SQL } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { isValidEmail } from './email-send.ts';
import { featureOn } from './feature-flags.ts';
import { firstClassEmailFooter } from './first-class-messages.ts';
import { FIRST_CLASS_PLACES } from './first-class.ts';
import { isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { answerLink, answersReady, type AnswerEnv } from './member-answers.ts';
import {
  goodStart, htmlPage, MESSAGES, plainText, wordsMark, GROUPS, type Group, type MessageDef, type Prices, type Reader, type Track,
} from './member-automation-words.ts';
import { noticeDepsFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { guessCategory, highest } from './membership-category.ts';
import { emailChannelEnabled, smsChannelEnabled, type OutboundDeps } from './outbound.ts';
import { deliveryRestricted } from './parked-access.ts';
import { replyReachesSchool } from './school-senders.ts';
import type { Sql, SqlPool } from './query.ts';

type Row = Record<string, any>;
export type MemberAutomationEnv = NoticeEnv & AnswerEnv;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const between = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
/** No message before 10 in the morning or after 7 at night, Central time. */
const FIRST_HOUR = 10;
const LAST_HOUR = 19;
const chicagoHour = (now: Date) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(now));
export const inSendingHours = (now: Date) => chicagoHour(now) >= FIRST_HOUR && chicagoHour(now) < LAST_HOUR;
const SENDS_PER_RUN = 40;

// --- switches -----------------------------------------------------------------------------

export type SchoolSwitches = { school: FirstClassSchool; masterAt: Date | null; onAt: Date | null; gymdeskOffAt: Date | null; groups: Partial<Record<Group, { on?: boolean; at?: string; by?: string; words?: string }>>; row: Row };

export async function loadSwitches(db: Sql): Promise<SchoolSwitches[]> {
  return (await db.query(`select * from member_automation_settings order by location_id`)).rows.filter(row => isFirstClassSchool(row.location_id)).map(row => ({
    school: row.location_id, masterAt: row.master_at ? new Date(row.master_at) : null, onAt: row.on_at ? new Date(row.on_at) : null,
    gymdeskOffAt: row.gymdesk_off_at ? new Date(row.gymdesk_off_at) : null, groups: row.groups || {}, row,
  }));
}

/** From when each group counts at a school: the latest of the three switches. A group that is off, or whose words changed, is not in it. */
export type Starts = Partial<Record<Group, Date>>;
export function startsOf(one: SchoolSwitches): Starts {
  const out: Starts = {};
  if (!one.masterAt || !one.onAt || !one.gymdeskOffAt) return out;
  for (const group of GROUPS) {
    const set = one.groups[group];
    if (set?.on === true && set.at && set.words === wordsMark(group)) out[group] = new Date(Math.max(one.masterAt.getTime(), one.onAt.getTime(), Date.parse(set.at)));
  }
  return out;
}

/** Why this school could not send, or ''. */
export function senderProblem(env: MemberAutomationEnv, school: FirstClassSchool): string {
  const has = (key: string) => String((env as Record<string, unknown>)[key] || '').trim() !== '';
  if (!FIRST_CLASS_PLACES[school]?.address) return 'The school has no address.';
  if (!has(`RESEND_FROM_${school.toUpperCase()}`) && !has('RESEND_FROM_LVLUP') && !has('RESEND_FROM')) return 'No email address to send from is set for this school.';
  if (!replyReachesSchool(env, school)) return 'A reply to this school’s email would not reach anybody.';
  return '';
}

// --- students -----------------------------------------------------------------------------

export type Student = {
  id: string; familyId: string; school: FirstClassSchool; first: string; name: string; age: number | null; track: Track | null; adult: boolean;
  parent: string; email: string; phone: string | null; textOk: boolean; addresses: { emails: string[]; phones: string[] };
  category: string | null; week: number | null | undefined; flex: boolean;
  /** The first day of the membership, when it is their first one here. */
  start: string | null; startMade: Date | null;
  yellow: { on: string; made: Date } | null; legacy: { on: string; made: Date } | null;
  days: string[]; booked: boolean; gear: boolean;
  /** Why nothing may go to this family now, or ''. */
  stop: Stop;
  skips: string[]; yeses: string[];
  sent: Array<{ key: string; on: string; day: string; status: string; memberId: string }>;
};
export type Stop = '' | 'left' | 'hold' | 'past_due' | 'paused' | 'replied' | 'unsubscribed' | 'no_email' | 'program';
export const STOP_WORDS: Record<Exclude<Stop, ''>, string> = {
  left: 'Canceled, or no active membership', hold: 'On hold', past_due: 'A payment is past due', paused: 'Paused by staff', replied: 'They replied. A person answers now',
  unsubscribed: 'Asked us to stop', no_email: 'No email on file', program: 'Program not known. Add the birth date or the belt',
};

const LIVE = `('active', 'past_due', 'hold', 'pending_cancel')`;
const LVLUP = `('waunakee', 'eastmad', 'verona', 'deforest')`;
/** A set, or the one piece nobody buys without a set. A mouthguard alone is not gear. */
const GEAR = `(sparring|safety|protective)[a-z ]*(gear|set|kit|package|bundle)|gear (package|set|kit|bundle)|chest (protector|guard)`;

/**
 * Students who may get something: joined since `from`, or earned a belt since then. `only`
 * looks at some students again, right before a send.
 */
export async function loadStudents(db: Sql, schools: string[], from: string, now: Date, only: string[] | null = null): Promise<Student[]> {
  if (!schools.length) return [];
  const today = chicagoToday(now);
  const people = (await db.query(
    `/* member-automations */
     with live as (
       select mm.member_id, (array_agg(ms.location_id order by ms.started_on desc, ms.id))[1] as school,
              bool_or(ms.status::text = 'active') as active, bool_or(ms.status::text = 'hold') as held, bool_or(ms.status::text = 'pending_cancel') as leaving
         from memberships ms join membership_members mm on mm.membership_id = ms.id join plans p on p.id = ms.plan_id
        where ms.location_id = any($1::text[]) and ms.status::text in ${LIVE} and p.program::text <> 'goninja'
        group by 1
     ), started as (
       select mm.member_id, min(ms.started_on) as start_on, (array_agg(ms.created_at order by ms.started_on, ms.created_at))[1] as made
         from memberships ms join membership_members mm on mm.membership_id = ms.id join plans p on p.id = ms.plan_id
        where ms.location_id in ${LVLUP} and ms.status::text <> 'trial' and p.program::text <> 'goninja'
        group by 1
     )
     select m.id::text as id, m.family_id::text as family_id, live.school, coalesce(nullif(btrim(m.preferred_name), ''), m.first_name) as first, m.last_name, m.birth_date::text as born, m.program_label, m.email as own_email,
            m.status::text as member_status, m.started_on::text as member_since, m.sms_opt_in, live.active, live.held, live.leaving, started.start_on::text as start_on, started.made,
            exists (select 1 from leads l where l.converted_member_id = m.id and l.text_consent_at is not null) as lead_texts,
            (select category from member_categories c where c.member_id = m.id) as chosen,
            (select json_agg(json_build_object('name', n.name, 'week', c.per_week, 'known', c.name_key is not null, 'group', c.plan_group, 'cadence', coalesce(
                      (select s.billing_cadence from imported_billing_schedules s where s.membership_id = ms.id and s.schedule_status in ('active', 'paused') order by s.imported_at desc limit 1), ms.billing_cadence, p.interval::text), 'prepaid', ms.prepaid))
               from membership_members mm join memberships ms on ms.id = mm.membership_id and ms.status::text in ${LIVE} and ms.location_id in ${LVLUP} join plans p on p.id = ms.plan_id
               cross join lateral ${PLAN_NAMES_SQL} has cross join lateral unnest(has.names) as n(name) left join class_access_plans c on c.name_key = public.class_name_key(n.name)
              where mm.member_id = m.id) as plans,
            (select json_agg(json_build_object('belt', r.canonical_id, 'ladder', r.program_code, 'at', r.sort_order, 'on', e.awarded_on::text, 'made', e.created_at, 'source', e.source) order by e.awarded_on, e.created_at)
               from member_rank_events e join ranks r on r.id = e.rank_id where e.member_id = m.id and e.stripe_name is null) as belts,
            g.first_name as parent, g.email, g.phone, g.secondary_email, g.email_2, g.phone_2, g.no_marketing,
            exists (select 1 from holds h join membership_members mm on mm.membership_id = h.membership_id where mm.member_id = m.id and h.status::text in ('approved', 'active') and h.start_on <= $3::date and (h.end_on is null or h.end_on >= $3::date)) as on_hold,
            (exists (select 1 from memberships ms where ms.family_id = m.family_id and ms.status::text = 'past_due')
              or exists (select 1 from billing_dunning d join members o on o.id = d.member_id where o.family_id = m.family_id and d.status = 'open')
              or exists (select 1 from declined_card_rescues d left join members o on o.id = d.member_id where coalesce(d.family_id, o.family_id) = m.family_id and d.status in ('open', 'card_updated'))
              or exists (select 1 from recurring_billing_items i join memberships ms on ms.id = i.membership_id where ms.family_id = m.family_id and i.status in ('declined', 'error', 'missing_profile'))) as past_due,
            (exists (select 1 from member_automation_marks k where k.member_id = m.id and k.kind = 'has_gear' and k.cleared_at is null)
              or exists (select 1 from pro_shop_orders o join pro_shop_order_lines l on l.order_id = o.id join pro_shop_items i on i.id = l.item_id
                          where (o.member_id = m.id or (o.member_id is null and o.family_id = m.family_id)) and not o.preview and i.name ~* '${GEAR}')
              or exists (select 1 from imported_shop_orders o join imported_shop_order_lines l on l.order_id = o.id where (o.member_id = m.id or (o.member_id is null and o.family_id = m.family_id)) and l.item_name ~* '${GEAR}')
              or exists (select 1 from imported_pro_shop_sales s where s.member_id = m.id and s.item_name ~* '${GEAR}')
              or exists (select 1 from manual_payments s where (s.member_id = m.id or (s.member_id is null and s.family_id = m.family_id)) and s.status = 'paid' and s.entry_type = 'payment' and s.description ~* '${GEAR}')
              or exists (select 1 from retail_purchases s where (s.member_id = m.id or (s.member_id is null and s.family_id = m.family_id)) and s.description ~* '${GEAR}')) as gear,
            exists (select 1 from bookings b join class_sessions s on s.id = b.session_id where b.member_id = m.id and b.status = 'booked' and s.status = 'scheduled' and s.starts_at > $4::timestamptz) as booked,
            (select json_agg(json_build_object('kind', k.kind, 'key', k.message_key)) from member_automation_marks k where k.member_id = m.id and k.cleared_at is null) as marks,
            exists (select 1 from member_automation_marks k where k.family_id = m.family_id and k.kind = 'pause' and k.cleared_at is null) as paused,
            (select k.reason from member_automation_marks k where k.family_id = m.family_id and k.kind = 'pause' and k.cleared_at is null limit 1) as pause_reason,
            (select max(k.cleared_at) from member_automation_marks k where k.family_id = m.family_id and k.kind = 'pause') as unpaused_at
       from live join members m on m.id = live.member_id
       left join started on started.member_id = m.id
       left join lateral (
         select g.first_name, g.email, g.phone, g.secondary_email, g.email_2, g.phone_2, exists (select 1 from notification_preferences n where n.guardian_id = g.id and n.marketing_revoked_at is not null and not n.marketing) as no_marketing
           from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id
          order by (gf.role = 'payer') desc, g.created_at, g.id limit 1) g on true
      where ($5::uuid[] is null and (started.start_on >= $2::date or exists (select 1 from member_rank_events e where e.member_id = m.id and e.awarded_on >= $2::date))) or m.id = any($5::uuid[])
      order by m.birth_date nulls last, m.id`,
    [schools, from, today, now.toISOString(), only],
  )).rows;
  if (!people.length) return [];
  const ids = people.map(row => row.id);
  const families = [...new Set(people.map(row => row.family_id))];
  const days = await classDays(db, ids, now);
  const sent = (await db.query(
    `select member_id::text as member_id, family_id::text as family_id, message_key, occurrence::text as occurrence, status, (created_at at time zone 'America/Chicago')::date::text as day, created_at
       from member_automation_sends where family_id = any($1::uuid[]) order by created_at`, [families],
  )).rows;
  const students = people.map(row => studentOf(row, days.get(row.id) || [], sent, today));
  await stopThoseWhoAnswered(db, students, people, sent);
  return students;
}

function studentOf(row: Row, days: string[], sent: Row[], today: string): Student {
  const plans: Row[] = row.plans || [];
  const category = row.chosen || highest(plans.map(plan => guessCategory(plan.name)));
  const belts: Row[] = row.belts || [];
  const last = belts.at(-1);
  const age = row.born && DAY.test(row.born) ? Math.floor(between(row.born, today) / 365.2425) : null;
  const track = trackOf(category, age, last?.ladder, row.program_label);
  const own = String(row.own_email || '').trim();
  const first = String(row.first || '').trim() || 'Your student';
  const parentName = String(row.parent || '').trim();
  // An adult reads their own email. One whose bill goes to a parent is written about, not to.
  const adult = (track === 'adult' || track === 'fitboxing') && (isValidEmail(own) || !parentName || parentName.toLowerCase() === first.toLowerCase());
  const email = (adult && isValidEmail(own) ? own : String(row.email || '').trim()) || own;
  const self = !adult || !parentName || parentName.toLowerCase() === first.toLowerCase();
  const main = plans.filter(plan => plan.known && !['competition', 'fee'].includes(plan.group));
  const cadences = plans.map(plan => cadenceOf(plan.cadence));
  // Somebody who was here before is not new, whatever this membership says.
  const returning = row.member_since && row.start_on && between(row.member_since, row.start_on) > 60;
  const rose = (belt: Row) => belt.source === 'staff' || belt.source === 'testing' || belts.some(old => old.ladder === belt.ladder && old.at < belt.at && old.on <= belt.on);
  const yellow = belts.filter(belt => belt.belt === 'songahm.yellow' && belt.source !== 'gymdesk_import' && rose(belt)).at(-1);
  const green = belts.filter(belt => belt.ladder === 'songahm' && belt.at >= 50 && belt.at < 170 && belt.source !== 'gymdesk_import' && rose(belt)).at(-1);
  const marks: Row[] = row.marks || [];
  const stop: Stop = ['cancelled', 'inactive'].includes(row.member_status) || row.leaving || (!row.active && !row.held) ? 'left'
    : row.held || row.on_hold || row.member_status === 'hold' ? 'hold'
      : row.past_due ? 'past_due' : row.paused ? (row.pause_reason === 'replied' ? 'replied' : 'paused')
        : !isValidEmail(email) ? 'no_email' : row.no_marketing ? 'unsubscribed' : !track ? 'program' : '';
  return {
    id: row.id, familyId: row.family_id, school: row.school, first, name: `${first} ${row.last_name || ''}`.trim(), age, track, adult, parent: parentName || 'there', email,
    phone: self ? toE164(row.phone) : null, textOk: self && (row.sms_opt_in === true || row.lead_texts === true),
    addresses: { emails: [...new Set([own, row.email, row.secondary_email, row.email_2].map(value => String(value || '').trim().toLowerCase()).filter(Boolean))], phones: [...new Set([row.phone, row.phone_2].map(phone10).filter(Boolean) as string[])] },
    category, week: !main.length ? undefined : main.some(plan => plan.week == null) ? null : Math.max(...main.map(plan => Number(plan.week))),
    flex: cadences.length > 0 && cadences.every(one => one === 'every_4_weeks') && !plans.some(plan => plan.prepaid),
    start: returning ? null : row.start_on, startMade: row.made ? new Date(row.made) : null,
    yellow: yellow ? { on: yellow.on, made: new Date(yellow.made) } : null, legacy: green ? { on: green.on, made: new Date(green.made) } : null,
    days: row.start_on ? days.filter(day => day >= row.start_on) : days, booked: row.booked, gear: row.gear, stop,
    skips: marks.filter(mark => mark.kind === 'skip').map(mark => mark.key), yeses: marks.filter(mark => mark.kind === 'yes').map(mark => mark.key),
    sent: sent.filter(one => one.family_id === row.family_id).map(one => ({ key: one.message_key, on: one.occurrence, day: one.day, status: one.status, memberId: one.member_id })),
  };
}

/** Which voice a student gets. Null when nothing on file says it. */
export function trackOf(category: string | null, age: number | null, ladder: unknown, label: unknown): Track | null {
  if (category === 'fitboxing') return 'fitboxing';
  if (age !== null && age >= 18) return 'adult';
  if (category === 'mini_tigers' || ladder === 'mini_tiger') return 'mini_tigers';
  if (category === 'tiger_leaders' || ladder === 'tiger') return 'tigers';
  if (age !== null) return age >= 8 ? 'beginners' : age >= 5 ? 'tigers' : 'mini_tigers';
  if (ladder === 'songahm') return 'beginners';
  const words = String(label || '').toLowerCase();
  return /mini/.test(words) ? 'mini_tigers' : /tiger/.test(words) ? 'tigers' : null;
}

/** The day of each class a student came to, oldest first. The same rule as class-credit.ts, for many students at once. */
async function classDays(db: Sql, ids: string[], now: Date): Promise<Map<string, string[]>> {
  const rows = (await db.query(
    `/* member-automations */
     with went as (
       select a.member_id, a.session_id, a.attended_on as day from attendance a where a.member_id = any($1::uuid[]) and a.status in ('present', 'late')
       union all select c.member_id, c.class_session_id, c.checkin_on from checkins c where c.member_id = any($1::uuid[])
       union all select i.member_id, null, i.checkin_on from imported_checkins i where i.member_id = any($1::uuid[])
       union all select b.member_id, b.session_id, (s.starts_at at time zone 'America/Chicago')::date from bookings b join class_sessions s on s.id = b.session_id
                  where b.member_id = any($1::uuid[]) and b.status in ('booked', 'checked_in') and s.status = 'scheduled' and s.starts_at <= $2::timestamptz and coalesce(b.counts_toward_rank, true) and b.auto_checkin_note is null
     )
     select member_id::text as id, min(day)::text as day from went where session_id is not null group by member_id, session_id
     union all
     select distinct w.member_id::text, w.day::text from went w where w.session_id is null and not exists (select 1 from went o where o.member_id = w.member_id and o.day = w.day and o.session_id is not null)
     order by 2`, [ids, now.toISOString()],
  )).rows;
  const out = new Map<string, string[]>();
  for (const row of rows) out.set(row.id, [...(out.get(row.id) || []), row.day]);
  return out;
}

/** Unsubscribed or STOP on any address of the family, and a reply that the incoming hook did not catch. */
async function stopThoseWhoAnswered(db: Sql, students: Student[], people: Row[], sent: Row[]): Promise<void> {
  const emails = [...new Set(students.flatMap(one => one.addresses.emails))];
  const phones = [...new Set(students.flatMap(one => one.addresses.phones))];
  const out = (await db.query(
    `select lower(btrim(address)) as email, right(regexp_replace(address, '\\D', '', 'g'), 10) as phone, channel from message_suppressions
      where (channel = 'email' and lower(btrim(address)) = any($1::text[])) or (channel = 'sms' and right(regexp_replace(address, '\\D', '', 'g'), 10) = any($2::text[]))`, [emails, phones],
  )).rows;
  const replies = (await db.query(
    `select lower(btrim(from_address)) as email, right(regexp_replace(from_address, '\\D', '', 'g'), 10) as phone, channel, max(received_at) as at from inbound_messages
      where coalesce(keyword, 'none') not in ('stop', 'start', 'help') and ((channel = 'email' and lower(btrim(from_address)) = any($1::text[])) or (channel = 'sms' and right(regexp_replace(from_address, '\\D', '', 'g'), 10) = any($2::text[])))
      group by 1, 2, 3`, [emails, phones],
  )).rows;
  const theirs = (one: Student, row: Row) => (row.channel === 'email' ? one.addresses.emails.includes(row.email) : one.addresses.phones.includes(row.phone));
  for (const [at, one] of students.entries()) {
    if (one.stop && one.stop !== 'program') continue;
    if (out.some(row => theirs(one, row))) { one.stop = 'unsubscribed'; continue; }
    const first = sent.find(row => row.family_id === one.familyId);
    if (!first) continue;
    const since = Math.max(new Date(first.created_at).getTime(), people[at].unpaused_at ? new Date(people[at].unpaused_at).getTime() : 0);
    if (replies.some(row => theirs(one, row) && new Date(row.at).getTime() > since)) one.stop = 'replied';
  }
}

// --- what is due --------------------------------------------------------------------------

export type Facts = { starts: Starts; prices: (category: string | null) => Prices | null; asks: boolean; today: string };
export type Due = { def: MessageDef; student: Student; occurrence: string; due: string; last: string; maybe: string; why: string };

const after = (since: Date | undefined, on: string | null, made: Date | null) => {
  if (!since || !on) return false;
  const day = chicagoToday(since);
  return on > day || (on === day && !!made && made >= since);
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : /s$/.test(word) ? 'es' : 's'}`;
const planTimes = (one: Student) => (one.week === 1 ? 8 : 16);

/** Everything still to go to this student on this day. `day` after today is a guess: classes to come are not known. */
export function planFor(one: Student, day: string, facts: Facts): Due[] {
  const out: Due[] = [];
  for (const def of MESSAGES) {
    const since = facts.starts[def.group];
    if (!since || !one.track || (def.tracks && !def.tracks.includes(one.track))) continue;
    const isNew = after(since, one.start, one.startMade);
    const belt = def.counts === 'yellow' ? one.yellow : def.counts === 'legacy' ? one.legacy : null;
    const reached = def.counts === 'classes' ? one.days[(def.classes || 0) - 1] : null;
    const anchor = def.counts === 'join' ? (isNew ? one.start : null) : def.counts === 'classes' ? (isNew && reached ? reached : null) : belt && after(since, belt.on, belt.made) ? belt.on : null;
    if (!anchor) continue;
    const occurrence = def.counts === 'classes' ? one.start as string : anchor;
    if (one.sent.some(row => row.memberId === one.id && row.key === def.key && row.on === occurrence)) continue;
    const due = addDays(anchor, def.day);
    const last = addDays(due, def.late);
    if (day < due || day > last) continue;
    const check = allowed(def, one, day, facts);
    if (check === false) continue;
    out.push({ def, student: one, occurrence, due, last, maybe: check, why: reason(def, one, anchor) });
  }
  return out.sort((a, b) => a.due.localeCompare(b.due) || MESSAGES.indexOf(a.def) - MESSAGES.indexOf(b.def));
}

/** false: not for them. '' : yes. Words: only if that turns out to be so. */
function allowed(def: MessageDef, one: Student, day: string, facts: Facts): false | string {
  const later = day > facts.today;
  const enough = (need: number) => (one.days.length >= need ? '' : later ? `Only if ${one.first} has come ${plural(need, 'time')} by then` : false as const);
  if (one.skips.includes(def.key)) return false;
  // The same guide to a brother or sister in the same program is not news.
  if (['guide', 'belts', 'week3', 'plan'].includes(def.key) && one.sent.some(row => row.memberId !== one.id && row.key === def.key && row.status === 'sent' && between(row.day, day) < 60)) return false;
  switch (def.key) {
    case 'book': return one.booked || one.days.length ? false : later ? 'Only if no class is booked by then' : '';
    case 'week2': return enough(goodStart(one.week, 2));
    case 'ask1': case 'ask2': return facts.asks ? '' : false;
    case 'tiger_leaders': return one.category === 'standard' ? '' : false;
    case 'adp': return one.category === 'standard' && one.age !== null && one.age >= 8 ? '' : false;
    case 'legacy': return one.category === 'adp' && one.yeses.includes('legacy') ? '' : false;
    case 'plan': return one.flex && one.category && facts.prices(one.category) ? enough(planTimes(one)) : false;
    case 'gear1': case 'gear2': case 'gear3': return one.gear ? false : '';
    default: return '';
  }
}

const short = (day: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
function reason(def: MessageDef, one: Student, anchor: string): string {
  if (def.counts === 'classes') return `Came to class ${def.classes} on ${short(anchor)}`;
  if (def.counts === 'join') return `Joined ${short(anchor)}`;
  return def.counts === 'yellow' ? `Yellow Belt on ${short(anchor)}` : `New belt on ${short(anchor)}, on ADP`;
}

export type Pick = { def: MessageDef; dues: Due[]; reader: Reader };

/**
 * The one message a family gets on a day, or null. The one that has waited longest goes first.
 * Brothers and sisters who are due the same words the same day are in one message.
 */
export function pickFor(family: Student[], day: string, facts: Facts): Pick | null {
  if (family.some(one => one.sent.some(row => row.day === day))) return null;
  if (family.some(one => ['past_due', 'paused', 'replied', 'unsubscribed'].includes(one.stop))) return null;
  const dues = family.filter(one => !one.stop).flatMap(one => planFor(one, day, facts)).filter(due => !due.def.checkin || !hadCheckin(due.student, day));
  dues.sort((a, b) => a.due.localeCompare(b.due) || MESSAGES.indexOf(a.def) - MESSAGES.indexOf(b.def));
  const lead = dues[0];
  if (!lead) return null;
  const good = (one: Student) => one.days.length >= goodStart(one.week, 1);
  const together = lead.student.adult ? [lead] : dues.filter(due => due.def === lead.def && !due.student.adult && due.student.track === lead.student.track && due.student.email === lead.student.email && due.maybe === lead.maybe
    && !['ask', 'classes'].some(kind => due.def.key.startsWith(kind)) && (due.def.key !== 'week1' || good(due.student) === good(lead.student)) && due.student.week === lead.student.week);
  const mine = together.length ? together : [lead];
  const names = mine.map(due => due.student.first);
  const one = lead.student;
  return { def: lead.def, dues: mine, reader: {
    school: one.school, parent: one.parent, name: names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0], many: names.length > 1, adult: one.adult,
    // An adult child whose parent pays is written about like an older student.
    track: !one.adult && (one.track === 'adult' || one.track === 'fitboxing') ? (one.track === 'fitboxing' ? 'fitboxing' : 'beginners') : one.track as Track,
    week: one.week, classes: Math.min(...mine.map(due => due.student.days.length)), ...(lead.def.key === 'plan' ? { prices: facts.prices(one.category) || undefined } : {}),
  } };
}
const hadCheckin = (one: Student, day: string) => one.sent.some(row => row.memberId === one.id && between(row.day, day) < 7 && MESSAGES.some(def => def.key === row.key && def.checkin));

/** A text only where the message has one, they said yes to texts, and texts are on. */
export const byText = (pick: Pick, env: MemberAutomationEnv) => !!pick.def.text && (pick.def.key !== 'week1' || pick.reader.classes < goodStart(pick.reader.week, 1))
  && pick.dues[0].student.textOk && !!pick.dues[0].student.phone && smsChannelEnabled(env);

// --- prices and gear ------------------------------------------------------------------------

/** This school's own prices for one kind of membership, or null when one of the three is missing, doubled, or not lower. */
export async function loadPrices(db: Sql, school: string): Promise<(category: string | null) => Prices | null> {
  const rows = (await db.query(
    `select name, amount_cents, interval::text as interval from plans where location_id = $1 and offered and active and interval::text in ('every_4_weeks', 'every_6_months', 'yearly') and amount_cents > 0`, [school],
  )).rows;
  return category => {
    if (!category) return null;
    const of = (interval: string) => rows.filter(row => row.interval === interval && guessCategory(row.name) === category);
    const [four, six, year] = [of('every_4_weeks'), of('every_6_months'), of('yearly')];
    if (four.length !== 1 || six.length !== 1 || year.length !== 1) return null;
    const out = { four: Number(four[0].amount_cents), six: Number(six[0].amount_cents), year: Number(year[0].amount_cents) };
    return out.six < out.four * 6.5 && out.year < out.four * 13 ? out : null;
  };
}

/** The gear set families can order now, by its name in the Pro Shop. */
export async function loadGearItem(db: Sql): Promise<string | undefined> {
  const row = (await db.query(`select name from pro_shop_items where active and brand::text <> 'goninja' and name ~* '${GEAR}' order by (name ~* '(package|set|kit|bundle)') desc, sort_order, name limit 1`)).rows[0];
  return row ? String(row.name) : undefined;
}

// --- tasks for staff --------------------------------------------------------------------------

type TaskDef = { kind: string; group: Group; counts: 'join' | 'yellow' | 'legacy'; day: number; late: number; want: (one: Student, facts: Facts) => boolean; title: (one: Student) => string; detail: string };
const TASKS: TaskDef[] = [
  { kind: 'start', group: 'welcome', counts: 'join', day: 0, late: 5, want: () => true, title: one => `New student: ${one.name}`, detail: 'Say hello by name at the next class, and check the uniform size.' },
  { kind: 'week1', group: 'checkins', counts: 'join', day: 8, late: 4, want: one => one.days.length < goodStart(one.week, 1), title: one => `Call ${one.name}’s family about week 1`, detail: 'Fewer classes than planned in the first week. Find two class times that work.' },
  { kind: 'week2', group: 'checkins', counts: 'join', day: 14, late: 5, want: one => one.days.length < goodStart(one.week, 2), title: one => `Call ${one.name}’s family about the first two weeks`, detail: 'Ask about the schedule, how class feels, and anything in the way.' },
  { kind: 'month1', group: 'checkins', counts: 'join', day: 30, late: 7, want: one => one.days.length < goodStart(one.week, 4), title: one => `${one.name} came fewer than ${goodStart(one.week, 4)} times in the first month`, detail: 'This is the clearest early sign of leaving. Call this week.' },
  { kind: 'note', group: 'checkins', counts: 'join', day: 45, late: 7, want: () => true, title: one => `Write a short note about ${one.name}`, detail: 'One real strength, and one goal for the next two weeks.' },
  { kind: 'gear', group: 'gear', counts: 'yellow', day: 0, late: 21, want: one => !one.gear, title: one => `Size ${one.name} for sparring gear`, detail: 'Yellow Belt. The family gets up to three reminders. Tap “Has gear” to stop them.' },
  { kind: 'tiger_leaders', group: 'upgrades', counts: 'join', day: 26, late: 14, want: (one) => one.track === 'tigers' && one.category === 'standard' && !one.skips.includes('tiger_leaders'), title: one => `Is ${one.name} ready for Tiger Leaders?`, detail: 'The invitation goes out on day 33. Tap “Not yet” to hold it back.' },
  { kind: 'adp', group: 'upgrades', counts: 'yellow', day: 0, late: 10, want: one => (one.track === 'beginners' || one.track === 'adult') && one.category === 'standard' && (one.age || 0) >= 8 && !one.skips.includes('adp'), title: one => `Is ${one.name} ready for Athlete Development?`, detail: 'The invitation goes out 4 days after Yellow Belt. Tap “Not yet” to hold it back.' },
  { kind: 'legacy', group: 'upgrades', counts: 'legacy', day: 0, late: 30, want: one => one.category === 'adp' && !one.skips.includes('legacy') && !one.yeses.includes('legacy'), title: one => `Should ${one.name} hear about Legacy?`, detail: 'Nothing goes out unless you tap “Send it.”' },
];
/** Tasks that can hold back or let go one message. */
export const TASK_MESSAGE: Record<string, string> = { tiger_leaders: 'tiger_leaders', adp: 'adp', legacy: 'legacy' };

export async function addTask(db: Sql, one: { id: string; school: string }, kind: string, occurrence: string, title: string, detail: string): Promise<void> {
  await db.query(
    `insert into member_automation_tasks (member_id, location_id, kind, occurrence, title, detail) values ($1, $2, $3, $4::date, $5, $6) on conflict (member_id, kind, occurrence) do nothing`,
    [one.id, one.school, kind, occurrence, title.slice(0, 200), detail],
  );
}

async function makeTasks(db: Sql, students: Student[], facts: Facts, day: string): Promise<void> {
  for (const one of students) {
    if (one.stop === 'left' || one.stop === 'hold' || one.stop === 'past_due') continue;
    for (const task of TASKS) {
      const since = facts.starts[task.group];
      const belt = task.counts === 'yellow' ? one.yellow : task.counts === 'legacy' ? one.legacy : null;
      const anchor = task.counts === 'join' ? (after(since, one.start, one.startMade) ? one.start : null) : belt && after(since, belt.on, belt.made) ? belt.on : null;
      if (!anchor || day < addDays(anchor, task.day) || day > addDays(anchor, task.day + task.late) || !task.want(one, facts)) continue;
      if (one.sent.some(row => row.memberId === one.id && row.key === TASK_MESSAGE[task.kind] && row.on === anchor)) continue;
      await addTask(db, one, task.kind, anchor, task.title(one), task.detail);
    }
    const isNew = after(facts.starts.welcome, one.start, one.startMade);
    if (isNew && one.days[0] && between(one.days[0], day) <= 3) await addTask(db, one, 'first_class', one.start as string, `${one.name} came to the first class as a member`, 'Write the family one thing you saw in class.');
    const plan = one.sent.find(row => row.memberId === one.id && row.key === 'plan' && row.status === 'sent');
    if (plan && between(plan.day, day) >= 1 && between(plan.day, day) <= 10 && one.flex) await addTask(db, one, 'plan', plan.on, `Talk with ${one.name}’s family about 6 months or a year`, 'They got the prices by email. Ask at the next class if they have questions.');
    // No hole in a message: with no price, a person looks first.
    const seventy = after(facts.starts.upgrades, one.start, one.startMade) ? addDays(one.start as string, 70) : '';
    if (seventy && day >= seventy && day <= addDays(seventy, 21) && one.flex && one.days.length >= planTimes(one) && !one.sent.some(row => row.key === 'plan') && !facts.prices(one.category)) {
      await addTask(db, one, 'price', one.start as string, `A price is missing for ${one.name}’s family`, 'The message about 6 months or a year waits. It needs a price every 4 weeks, for 6 months, and for a year in Settings, Memberships.');
    }
  }
}

// --- sending ------------------------------------------------------------------------------

export type RunResult = { ran: boolean; why?: string; sent: number };

export async function factsFor(db: Sql, env: MemberAutomationEnv, school: string, starts: Starts, today: string): Promise<Facts> {
  return { starts, prices: await loadPrices(db, school), asks: answersReady(env), today };
}

/** The timer. Off, it stops after one question to the database. */
export async function runMemberAutomations(pool: SqlPool, env: MemberAutomationEnv, now = new Date(), deps: OutboundDeps = noticeDepsFor(pool, env)): Promise<RunResult> {
  if (!await featureOn(pool, 'member_automations')) return { ran: false, why: 'off', sent: 0 };
  if (!inSendingHours(now)) return { ran: false, why: 'hours', sent: 0 };
  if (env.AUTOMATION_DELIVERY_ENABLED !== '1' || !emailChannelEnabled(env) || deliveryRestricted(env)) return { ran: false, why: 'sending', sent: 0 };
  const today = chicagoToday(now);
  let sent = 0;
  for (const one of await loadSwitches(pool)) {
    const starts = startsOf(one);
    const since = Object.values(starts).map(at => chicagoToday(at)).sort()[0];
    if (!since || senderProblem(env, one.school)) continue;
    const facts = await factsFor(pool, env, one.school, starts, today);
    const from = since > addDays(today, -400) ? since : addDays(today, -400);
    const students = await loadStudents(pool, [one.school], from, now);
    await makeTasks(pool, students, facts, today);
    const gear = await loadGearItem(pool);
    for (const familyId of [...new Set(students.map(row => row.familyId))]) {
      if (sent >= SENDS_PER_RUN) break;
      if (!pickFor(students.filter(row => row.familyId === familyId), today, facts)) continue;
      try {
        if (await sendOne(pool, env, deps, one.school, students.filter(row => row.familyId === familyId).map(row => row.id), facts, gear, now)) sent += 1;
      } catch { /* one family must not stop the rest */ }
    }
  }
  return { ran: true, sent };
}

/** Looks at the family once more, claims the message, and sends it. */
async function sendOne(pool: SqlPool, env: MemberAutomationEnv, deps: OutboundDeps, school: FirstClassSchool, ids: string[], old: Facts, gear: string | undefined, now: Date): Promise<boolean> {
  const today = chicagoToday(now);
  const on = await featureOn(pool, 'member_automations') ? (await loadSwitches(pool)).find(row => row.school === school) : null;
  if (!on) return false;
  const facts = { ...old, starts: startsOf(on) };
  const family = await loadStudents(pool, [school], today, now, ids);
  const pick = pickFor(family, today, facts);
  if (!pick) return false;
  const [lead] = pick.dues;
  const { email, phone } = lead.student;
  if (await heardToday(pool, lead.student, today)) return false;
  const text = byText(pick, env);
  const to = text ? phone as string : email;
  const claimed = (await pool.query(
    `insert into member_automation_sends (member_id, family_id, location_id, message_key, occurrence, channel, sent_to, created_at)
     select id, $2, $3, $4, day, $5, $6, $8::timestamptz from unnest($1::uuid[], $7::date[]) as t(id, day)
     on conflict (member_id, message_key, occurrence) do nothing returning id::text as id`,
    [pick.dues.map(due => due.student.id), lead.student.familyId, school, pick.def.key, text ? 'sms' : 'email', to, pick.dues.map(due => due.occurrence), now.toISOString()],
  )).rows.map(row => String(row.id));
  const release = () => pool.query(`delete from member_automation_sends where id = any($1::uuid[]) and status = 'sending'`, [claimed]);
  if (claimed.length !== pick.dues.length) { await release(); return false; }
  const reader: Reader = { ...pick.reader, gear, answer: value => answerLink(env, claimed[0], value) };
  const mail = pick.def.mail(reader);
  const footer = firstClassEmailFooter(env, to);
  const words = text ? pick.def.text!(reader) : plainText(mail, school) + footer;
  const result = await sendMemberNotice(env, {
    template: 'automation', channel: text ? 'sms' : 'email', locationId: school, to, entityId: lead.student.id, memberId: lead.student.id, occurrence: `member ${pick.def.key} ${lead.occurrence}`, fields: {},
    previewNote: `Member message: ${pick.def.name}.`,
    renderedOverride: text ? { subject: '', text: words, textBody: words } : { subject: mail.subject, text: words, textBody: words, html: htmlPage(mail, school, footer) },
    ...(text ? {} : { marketing: true, marketingOptIn: true }), requiresAutomation: true, now,
  }, deps);
  // Nothing left the building, so the same message may be tried again.
  if (result.status === 'dry_run' || result.status === 'dropped' || result.status === 'skipped' || result.reason === 'log_unavailable' && !result.sent || result.reason === 'suppression_lookup') { await release(); return false; }
  const good = result.sent || result.status === 'duplicate' || result.status === 'deferred';
  await pool.query(`update member_automation_sends set status = $2, reason = $3, done_at = now() where id = any($1::uuid[])`, [claimed, good ? 'sent' : result.status === 'suppressed' ? 'stopped' : 'failed', result.reason]);
  // It is not tried again: the email company may have taken it before it said no.
  if (result.status === 'failed') await addTask(pool, { id: lead.student.id, school }, `failed_${pick.def.key}`, lead.occurrence, `A message to ${lead.student.name}’s family did not go`, `“${pick.def.name}.” Check the email address, and tell them yourself.`);
  return good;
}

/** Any automatic message to this family today, from here or from the first-class follow-ups. */
async function heardToday(db: Sql, one: Student, today: string): Promise<boolean> {
  return !!(await db.query(
    `select 1 from outbound_message_log
      where kind = 'automation' and status in ('sent', 'deferred') and created_at > $1::date - 2 and (created_at at time zone 'America/Chicago')::date = $1::date
        and (lower(payload->>'to') = any($2::text[]) or right(regexp_replace(coalesce(payload->>'to', ''), '\\D', '', 'g'), 10) = any($3::text[]) or member_id in (select id from members where family_id = $4)) limit 1`,
    [today, one.addresses.emails, one.addresses.phones, one.familyId],
  )).rows[0];
}

// --- a reply ---------------------------------------------------------------------------------

/**
 * A family wrote back. Their automatic messages stop, and a person at the school answers. Only
 * for a family that got one of these messages in the last 120 days. START and HELP change nothing.
 */
export async function memberFamilyReplied(db: Sql, from: string, channel: 'email' | 'sms', keyword: string | null | undefined): Promise<void> {
  if (keyword === 'start' || keyword === 'help' || !await featureOn(db, 'member_automations')) return;
  const email = channel === 'email' ? from.trim().toLowerCase() : '';
  const phone = channel === 'sms' ? phone10(from) || '' : '';
  if (!email && !phone) return;
  const rows = (await db.query(
    `with last as (
       select distinct on (s.family_id) s.family_id, s.member_id, s.location_id, s.message_key, (now() at time zone 'America/Chicago')::date::text as today
         from member_automation_sends s where s.status = 'sent' and s.created_at > now() - interval '120 days' order by s.family_id, s.created_at desc)
     select last.*, btrim(concat_ws(' ', m.first_name, m.last_name)) as name from last join members m on m.id = last.member_id
      where exists (select 1 from members o where o.family_id = last.family_id and $1 <> '' and lower(btrim(coalesce(o.email, ''))) = $1)
         or exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = last.family_id
                     and (($1 <> '' and $1 in (lower(btrim(coalesce(g.email, ''))), lower(btrim(coalesce(g.secondary_email, ''))), lower(btrim(coalesce(g.email_2, '')))))
                       or ($2 <> '' and $2 in (right(regexp_replace(coalesce(g.phone, ''), '\\D', '', 'g'), 10), right(regexp_replace(coalesce(g.phone_2, ''), '\\D', '', 'g'), 10)))))`,
    [email, phone],
  )).rows;
  for (const row of rows) {
    const paused = await db.query(
      `insert into member_automation_marks (kind, family_id, reason, created_by) values ('pause', $1, $2, 'reply') on conflict do nothing returning id`, [row.family_id, keyword === 'stop' ? 'stop' : 'replied'],
    );
    if (paused.rows.length && keyword !== 'stop') {
      await addTask(db, { id: row.member_id, school: row.location_id }, 'replied', row.today, `${row.name}’s family wrote back`, 'Read it in Messages and answer. Their automatic messages stopped. Tap “Keep going” to start them again.');
    }
  }
}
