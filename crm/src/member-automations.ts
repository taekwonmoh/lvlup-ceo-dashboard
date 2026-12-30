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
  canShare, goodStart, htmlPage, messageOf, MESSAGES, plainText, wordsMark, GROUPS, type Group, type MessageDef, type Prices, type Reader, type Track,
} from './member-automation-words.ts';
import { newslettersBlocked } from './newsletter-optouts.ts';
import { noticeDepsFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { guessCategory, highest } from './membership-category.ts';
import { replyNeedsPerson } from './member-reply-kind.ts';
import { emailChannelEnabled, smsChannelEnabled, type OutboundDeps } from './outbound.ts';
import { deliveryRestricted } from './parked-access.ts';
import { beltFromText } from './promote.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { rankById } from './ranks.ts';
import { replyReachesSchool, smsIdentityForSchool } from './school-senders.ts';

type Row = Record<string, any>;
export type MemberAutomationEnv = NoticeEnv & AnswerEnv;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const between = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
/** No message before 10 in the morning or after 7 at night, Central time. */
const FIRST_HOUR = 10;
const LAST_HOUR = 19;
const chicagoHour = (now: Date) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(now));
export const inSendingHours = (now: Date) => chicagoHour(now) >= FIRST_HOUR && chicagoHour(now) < LAST_HOUR;
/** Nothing more goes today. */
export const afterHours = (now: Date) => chicagoHour(now) >= LAST_HOUR;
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
  /** Paying guardian first, then the second guardian. Each email once. */
  copies: Array<{ first: string; email: string }>;
  category: string | null; week: number | null | undefined; flex: boolean;
  /** Which prices the day 70 message uses: Standard 2x and Standard 3x are different memberships. */
  family: string | null;
  /** The first day of the membership, when it is their first one here. */
  start: string | null; startMade: Date | null;
  yellow: { on: string; made: Date } | null;
  days: string[]; booked: boolean; gear: boolean;
  /** Why nothing may go to this family now, or ''. */
  stop: Stop;
  /** There is a pause on record. */
  paused: boolean;
  /** Approved holds that are not over yet. */
  holds: Array<{ from: string; to: string | null }>;
  skips: string[]; yeses: Array<{ key: string; on: string }>;
  /** Everything the family got, for any child. `track` is the program it was about. */
  sent: Array<{ key: string; day: string; status: string; memberId: string; track: string | null; sentTo: string }>;
};
export type Stop = '' | 'left' | 'hold' | 'asked' | 'past_due' | 'paused' | 'replied' | 'unhappy' | 'unsubscribed' | 'bounced' | 'no_email' | 'program' | 'no_age';
/** One of these on one child stops the whole family. */
const FAMILY_STOPS: Stop[] = ['asked', 'past_due', 'paused', 'replied', 'unhappy', 'unsubscribed'];
/** Staff can start these again with "Keep going". */
export const PAUSED: Stop[] = ['paused', 'replied', 'unhappy'];
export const STOP_WORDS: Record<Exclude<Stop, ''>, string> = {
  left: 'Canceled, or no active membership', hold: 'On hold', asked: 'Asked for a hold or to cancel. Answer that first', past_due: 'A payment is past due', paused: 'Paused by staff', replied: 'They replied. A person answers now',
  unhappy: 'Said “Not so good”. A person calls now', unsubscribed: 'Asked us to stop', bounced: 'Emails to this address come back. Check the address', no_email: 'No email on file', program: 'Program not known. Add the birth date or the belt', no_age: 'Add the birth date',
};

const LIVE = `('active', 'past_due', 'hold', 'pending_cancel')`;
const LVLUP = `('waunakee', 'eastmad', 'verona', 'deforest')`;
/** A trial is not a membership yet. The same test as first-class-gymdesk.ts. */
const REAL_PLAN = `coalesce(p.name, '') !~* '\\mtrial\\M'`;
/** A set, or the one piece nobody buys without a set. A mouthguard alone is not gear. */
const GEAR = `(sparring|safety|protective)[a-z ]*(gear|set|kit|package|bundle)|gear (package|set|kit|bundle)|chest (protector|guard)`;

/**
 * Students who may get something: joined since `from`, or earned a belt since then. `only`
 * looks at some students again, right before a send. Ask for every school at once: brothers and
 * sisters at two schools are one family.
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
        where ms.location_id = any($1::text[]) and ms.status::text in ${LIVE} and p.program::text <> 'goninja' and ${REAL_PLAN}
        group by 1
     ), started as (
       select mm.member_id, min(ms.started_on) as start_on, (array_agg(ms.created_at order by ms.started_on, ms.created_at))[1] as made
         from memberships ms join membership_members mm on mm.membership_id = ms.id join plans p on p.id = ms.plan_id
        where ms.location_id in ${LVLUP} and ms.status::text <> 'trial' and p.program::text <> 'goninja' and ${REAL_PLAN}
        group by 1
     )
     select m.id::text as id, m.family_id::text as family_id, live.school, coalesce(nullif(btrim(m.preferred_name), ''), m.first_name) as first, m.first_name as legal_first, m.last_name, m.birth_date::text as born, m.program_label, m.email as own_email,
            exists (select 1 from guardian_families f join guardians o on o.id = f.guardian_id where f.family_id = m.family_id
                       and lower(btrim(m.email)) in (lower(btrim(o.email)), lower(btrim(o.secondary_email)), lower(btrim(o.email_2)))
                       and lower(btrim(o.first_name)) not in (lower(btrim(m.first_name)), lower(btrim(coalesce(m.preferred_name, ''))))) as parents_email,
            m.status::text as member_status, m.started_on::text as member_since, m.sms_opt_in, live.active, live.held, live.leaving, started.start_on::text as start_on, started.made,
            exists (select 1 from leads l where l.converted_member_id = m.id and l.text_consent_at is not null) as lead_texts,
            (select category from member_categories c where c.member_id = m.id) as chosen,
            (select json_agg(json_build_object('name', n.name, 'week', c.per_week, 'known', c.name_key is not null, 'group', c.plan_group, 'cadence', coalesce(
                      (select s.billing_cadence from imported_billing_schedules s where s.membership_id = ms.id and s.schedule_status in ('active', 'paused') order by s.imported_at desc limit 1), ms.billing_cadence, p.interval::text), 'prepaid', ms.prepaid))
               from membership_members mm join memberships ms on ms.id = mm.membership_id and ms.status::text in ${LIVE} and ms.location_id in ${LVLUP} join plans p on p.id = ms.plan_id and ${REAL_PLAN}
               cross join lateral ${PLAN_NAMES_SQL} has cross join lateral unnest(has.names) as n(name) left join class_access_plans c on c.name_key = public.class_name_key(n.name)
              where mm.member_id = m.id) as plans,
            (select json_agg(json_build_object('belt', r.canonical_id, 'ladder', r.program_code, 'at', r.sort_order, 'on', e.awarded_on::text, 'made', e.created_at, 'source', e.source, 'ref', e.source_ref, 'before', e.prior_label) order by e.awarded_on, e.created_at)
               from member_rank_events e join ranks r on r.id = e.rank_id where e.member_id = m.id and e.stripe_name is null) as belts,
            g.first_name as parent, g.email, g.phone, g.secondary_email, g.email_2, g.phone_2, g.no_marketing,
            (select json_agg(json_build_object('from', h.start_on::text, 'to', h.end_on::text) order by h.start_on) from holds h join membership_members mm on mm.membership_id = h.membership_id where mm.member_id = m.id and h.status::text in ('approved', 'active') and (h.end_on is null or h.end_on >= $3::date)) as holds,
            exists (select 1 from memberships ms where ms.family_id = m.family_id and ms.status::text in ${LIVE}
                       and (exists (select 1 from hold_cancel_requests q where q.membership_id = ms.id and q.status = 'pending')
                         or exists (select 1 from holds h where h.membership_id = ms.id and h.status::text = 'requested' and h.end_on >= $3::date))) as asked,
            (exists (select 1 from memberships ms where ms.family_id = m.family_id and ms.status::text = 'past_due')
              or exists (select 1 from billing_dunning d join members o on o.id = d.member_id where o.family_id = m.family_id and d.status = 'open')
              or exists (select 1 from declined_card_rescues d left join members o on o.id = d.member_id where coalesce(d.family_id, o.family_id) = m.family_id and d.status in ('open', 'card_updated'))
              or exists (select 1 from recurring_billing_items i join memberships ms on ms.id = i.membership_id where ms.family_id = m.family_id and i.status in ('declined', 'error', 'missing_profile'))
              or exists (select 1 from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join memberships ms on ms.id = i.membership_id where ms.family_id = m.family_id and x.status in ('declined', 'error'))) as past_due,
            (exists (select 1 from member_automation_marks k where k.member_id = m.id and k.kind = 'has_gear' and k.cleared_at is null)
              or exists (select 1 from pro_shop_orders o join pro_shop_order_lines l on l.order_id = o.id join pro_shop_items i on i.id = l.item_id
                          where (o.member_id = m.id or (o.member_id is null and o.family_id = m.family_id)) and not o.preview and i.name ~* '${GEAR}')
              or exists (select 1 from imported_shop_orders o join imported_shop_order_lines l on l.order_id = o.id where (o.member_id = m.id or (o.member_id is null and o.family_id = m.family_id)) and l.item_name ~* '${GEAR}')
              or exists (select 1 from imported_pro_shop_sales s where s.member_id = m.id and s.item_name ~* '${GEAR}')
              or exists (select 1 from manual_payments s where (s.member_id = m.id or (s.member_id is null and s.family_id = m.family_id)) and s.status = 'paid' and s.entry_type = 'payment' and s.description ~* '${GEAR}')
              or exists (select 1 from retail_purchases s where (s.member_id = m.id or (s.member_id is null and s.family_id = m.family_id)) and s.description ~* '${GEAR}')) as gear,
            exists (select 1 from bookings b join class_sessions s on s.id = b.session_id where b.member_id = m.id and b.status = 'booked' and s.status = 'scheduled' and s.starts_at > $4::timestamptz) as booked,
            (select json_agg(json_build_object('kind', k.kind, 'key', k.message_key, 'on', (k.created_at at time zone 'America/Chicago')::date::text)) from member_automation_marks k where k.member_id = m.id and k.cleared_at is null) as marks,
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
    `select member_id::text as member_id, family_id::text as family_id, message_key, track, status, sent_to, ${WENT} as went, (created_at at time zone 'America/Chicago')::date::text as day, created_at
       from member_automation_sends where family_id = any($1::uuid[]) order by created_at`, [families],
  )).rows;
  const copies = await familyCopies(db, families);
  const students = people.map(row => studentOf(row, days.get(row.id) || [], sent, today, copies.get(row.family_id) || []));
  await stopThoseWhoAnswered(db, students, people, sent);
  return students;
}

/** The approved hold this day is in. */
export const holdOn = (holds: Student['holds'], day: string) => holds.find(hold => hold.from <= day && (!hold.to || hold.to >= day));

/** Paying guardian first, then every other guardian and second address. One row for each email. */
async function familyCopies(db: Sql, families: string[]): Promise<Map<string, Array<{ first: string; email: string; emails: string[]; phones: string[] }>>> {
  const rows = (await db.query(
    `select gf.family_id::text as family_id, g.first_name, g.email, g.secondary_email, g.email_2, g.phone, g.phone_2, g.second_contact_moved_to, gf.role::text as role, g.created_at
       from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = any($1::uuid[])
      order by (gf.role = 'payer') desc, g.created_at, g.id`, [families],
  )).rows;
  const out = new Map<string, Array<{ first: string; email: string; emails: string[]; phones: string[] }>>();
  for (const row of rows) {
    const list = out.get(row.family_id) || [];
    const extra = row.second_contact_moved_to ? [] : [row.secondary_email, row.email_2];
    const emails = [row.email, ...extra].map(value => String(value || '').trim()).filter(value => isValidEmail(value));
    const phones = [row.phone, row.phone_2].map(phone10).filter(Boolean) as string[];
    for (const email of emails) {
      if (list.some(one => one.email.toLowerCase() === email.toLowerCase())) continue;
      list.push({ first: String(row.first_name || '').trim() || 'there', email, emails: emails.map(value => value.toLowerCase()), phones });
    }
    // Keep addresses even when this guardian has no email of their own, so a reply still matches.
    if (!emails.length) list.push({ first: String(row.first_name || '').trim() || 'there', email: '', emails: [], phones });
    out.set(row.family_id, list);
  }
  return out;
}

function studentOf(row: Row, days: string[], sent: Row[], today: string, guardians: Array<{ first: string; email: string; emails: string[]; phones: string[] }> = []): Student {
  const plans: Row[] = row.plans || [];
  const category = row.chosen || highest(plans.map(plan => guessCategory(plan.name)));
  const belts: Row[] = row.belts || [];
  const last = belts.at(-1);
  const age = row.born && DAY.test(row.born) ? Math.floor(between(row.born, today) / 365.2425) : null;
  const track = trackOf(category, age, last?.ladder, row.program_label, row.school);
  const own = String(row.own_email || '').trim();
  const first = String(row.first || '').trim() || 'Your student';
  const parentName = String(row.parent || '').trim();
  // The person who pays is the student: the name matches the legal or the preferred first name.
  const self = !parentName || [first, String(row.legal_first || '').trim()].some(name => name.toLowerCase() === parentName.toLowerCase());
  // An adult reads their own email. One whose email is a parent's is written about, not to. So is everybody under 18.
  const ownInbox = isValidEmail(own) && !row.parents_email;
  const adult = (track === 'adult' || track === 'fitboxing') && (age === null ? self : age >= 18 && (self || ownInbox));
  const email = (adult && ownInbox ? own : String(row.email || '').trim()) || own;
  const main = plans.filter(plan => plan.known && !['competition', 'fee'].includes(plan.group));
  const week = !main.length ? undefined : main.some(plan => plan.week == null) ? null : Math.max(...main.map(plan => Number(plan.week)));
  const cadences = plans.map(plan => cadenceOf(plan.cadence));
  // Somebody who was here before is not new, whatever this membership says.
  const returning = row.member_since && row.start_on && between(row.member_since, row.start_on) > 60;
  const moved = belts.filter((belt, at) => belt.source !== 'gymdesk_import' && rose(belts, at));
  // The first Yellow Belt, however often it was written down. The newest belt for Legacy. Not one that was a mistake.
  const yellow = moved.find(belt => belt.belt === 'songahm.yellow' && !takenBack(belts, belt));
  const marks: Row[] = row.marks || [];
  const holds: Student['holds'] = row.holds || [];
  const stop: Stop = ['cancelled', 'inactive'].includes(row.member_status) || row.leaving || (!row.active && !row.held) ? 'left'
    : row.held || holdOn(holds, today) || row.member_status === 'hold' ? 'hold'
      : row.asked ? 'asked' : row.past_due ? 'past_due' : row.paused ? (row.pause_reason === 'replied' ? 'replied' : row.pause_reason === 'not_great' ? 'unhappy' : 'paused')
        // With no birth date, a student with the name of the one who pays may be a grown-up. Never guess "child".
        : !isValidEmail(email) ? 'no_email' : row.no_marketing ? 'unsubscribed' : !track ? 'program' : age === null && self && !adult ? 'no_age' : '';
  return {
    id: row.id, familyId: row.family_id, school: row.school, first, name: `${first} ${row.last_name || ''}`.trim(), age, track, adult, parent: parentName || 'there', email,
    phone: self || !adult ? toE164(row.phone) : null, textOk: (self || !adult) && (row.sms_opt_in === true || row.lead_texts === true),
    addresses: {
      emails: [...new Set([own, row.email, row.secondary_email, row.email_2, ...guardians.flatMap(one => one.emails)].map(value => String(value || '').trim().toLowerCase()).filter(Boolean))],
      phones: [...new Set([row.phone, row.phone_2, ...guardians.flatMap(one => one.phones)].map(value => phone10(String(value || ''))).filter(Boolean) as string[])],
    },
    copies: adult
      ? [{ first, email }].filter(one => isValidEmail(one.email))
      : (guardians.filter(one => isValidEmail(one.email)).map(one => ({ first: one.first, email: one.email })).length
        ? guardians.filter(one => isValidEmail(one.email)).map(one => ({ first: one.first, email: one.email }))
        : [{ first: parentName || 'there', email }].filter(one => isValidEmail(one.email))),
    // Mini Tigers is sold as one class a week.
    category, week: category === 'mini_tigers' && week == null ? 1 : week,
    family: familyOf(plans.map(plan => plan.name), category, week),
    flex: cadences.length > 0 && cadences.every(one => one === 'every_4_weeks') && !plans.some(plan => plan.prepaid),
    start: returning ? null : row.start_on, startMade: row.made ? new Date(row.made) : null,
    yellow: yellow ? { on: yellow.on, made: new Date(yellow.made) } : null,
    days: row.start_on ? days.filter(day => day >= row.start_on) : days, booked: row.booked, gear: row.gear, stop, paused: row.paused, holds,
    skips: marks.filter(mark => mark.kind === 'skip').map(mark => mark.key), yeses: marks.filter(mark => mark.kind === 'yes').map(mark => ({ key: mark.key, on: mark.on })),
    sent: sent.filter(one => one.family_id === row.family_id).map(one => ({ key: one.message_key, day: one.day, status: one.status, memberId: one.member_id, track: one.track, sentTo: String(one.sent_to || '') })),
  };
}

/**
 * Was this belt a mistake? Yes, when a later record puts the student lower on the same ladder. A copy
 * from GymDesk for the same day is only behind.
 */
const takenBack = (belts: Row[], belt: Row) => belts.slice(belts.indexOf(belt) + 1)
  .some(row => row.ladder === belt.ladder && row.at < belt.at && !(row.on === belt.on && String(row.source).startsWith('gymdesk')));

/**
 * Did the student move up to this belt? Not when they already had it or a higher one on the same
 * ladder: that is a correction, or the same belt written down twice. GymDesk may write the belt the
 * school just gave with an earlier day, so a copy made later, up to 30 days apart, does not count
 * against it. A belt typed on the profile, or loaded from GymDesk, counts only with a lower one on record.
 */
function rose(belts: Row[], at: number): boolean {
  const belt = belts[at];
  const past = belts.slice(0, at);
  // A belt that was a mistake, and was put right before this one, does not count against it.
  const old = past.filter(row => row.ladder === belt.ladder && !takenBack(past, row));
  const before = rankById(beltFromText(belt.before, belt.ladder) || '');
  const label = before && before.program === belt.ladder ? before.sortOrder : null;
  if (label !== null && label >= belt.at) return false;
  if (old.some(row => row.at > belt.at || (row.at === belt.at && (Date.parse(row.made) < Date.parse(belt.made) || between(row.on, belt.on) > 30)))) return false;
  const given = belt.source === 'testing' || (belt.source === 'staff' && !String(belt.ref || '').startsWith('profile:'));
  return given || label !== null || old.some(row => row.at < belt.at);
}

const THREE_X = /(^|[^a-z0-9])3\s*x([^a-z0-9]|$)/i;
/** A catalog row that names only how it is paid: Flex, Committed, Yearly All-In. */
const PAY_WAY = /^(?:20\d\d\s+)?(?:(?:standard|black belt journey)\s+)?(?:flex|committed|all[ -]?in|yearly all[ -]?in)\b/i;
const withoutTerm = (name: string) => name
  .replace(/^\s*20\d\d\s+/, '')
  .replace(/\s*[-–—(,]\s*(\d{1,2}|six|twelve|one)[\s-]*(months?|years?)(\s*(prepaid|paid up front|up front))?\s*\)?\s*$/i, '')
  .replace(/\s+(6|six|12|twelve)[\s-]*months?(\s*(prepaid|paid up front|up front))?\s*$/i, '')
  .replace(/\s+(a year|yearly|annual|all[ -]?in|yearly all[ -]?in|committed|flex)\s*$/i, '')
  .trim();

/**
 * The price group of one plan. Standard 2x and Standard 3x are different memberships, even though
 * both are the Standard category. A 6-month prepaid or Yearly All-In row belongs with the 4-week
 * plan of the same size. Null when the name says no group.
 */
export function planFamily(name: unknown, perWeek?: number | null): string | null {
  const raw = String(name || '');
  const base = withoutTerm(raw) || raw;
  const category = guessCategory(raw) || guessCategory(base) || (PAY_WAY.test(raw) || PAY_WAY.test(base) ? 'standard' : null);
  if (!category) return null;
  if (category !== 'standard') return category;
  return THREE_X.test(raw) || THREE_X.test(base) || perWeek === 3 ? 'standard:3x' : 'standard:2x';
}

/** The student's own price group, from the plans they are on now. */
export function familyOf(names: string[], category: string | null, week: number | null | undefined): string | null {
  const found = names.map(name => planFamily(name, week === 3 ? 3 : null)).filter(Boolean) as string[];
  if (found.includes('standard:3x')) return 'standard:3x';
  if (found.length) return found[0];
  if (category === 'standard') return week === 3 ? 'standard:3x' : 'standard:2x';
  return category;
}

/** Which voice a student gets. Null when nothing on file says it. Mini Tigers only by membership or belt, never by age, and never at DeForest, which has none. */
export function trackOf(category: string | null, age: number | null, ladder: unknown, label: unknown, school = ''): Track | null {
  if (category === 'fitboxing') return 'fitboxing';
  if (age !== null && age >= 18) return 'adult';
  const mini: Track = school === 'deforest' ? 'tigers' : 'mini_tigers';
  if (category === 'mini_tigers' || ladder === 'mini_tiger') return mini;
  if (category === 'tiger_leaders' || ladder === 'tiger') return 'tigers';
  const words = String(label || '').toLowerCase();
  if (age !== null) return age >= 8 ? 'beginners' : age < 5 && !category && /mini/.test(words) ? mini : 'tigers';
  if (ladder === 'songahm') return 'beginners';
  return /mini/.test(words) ? mini : /tiger/.test(words) ? 'tigers' : null;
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

/** What a family writes this many days after our last message is not an answer to it. */
const REPLY_DAYS = 120;
/** It reached the family, or it may have. */
const WENT = `(status = 'sent' or coalesce(reason, '') = 'unknown')`;

/**
 * No to newsletters or STOP on any address of the family, and a reply that the incoming hook did not catch.
 * An address that bounced is no request to stop: it only holds back what would go to that address.
 */
async function stopThoseWhoAnswered(db: Sql, students: Student[], people: Row[], sent: Row[]): Promise<void> {
  const emails = [...new Set(students.flatMap(one => one.addresses.emails))];
  const phones = [...new Set(students.flatMap(one => one.addresses.phones))];
  const out = (await db.query(
    `select lower(btrim(address)) as email, right(regexp_replace(address, '\\D', '', 'g'), 10) as phone, channel, reason from message_suppressions
      where (channel = 'email' and lower(btrim(address)) = any($1::text[])) or (channel = 'sms' and right(regexp_replace(address, '\\D', '', 'g'), 10) = any($2::text[]))`, [emails, phones],
  )).rows;
  const bounced = new Set(out.filter(row => row.channel === 'email' && row.reason === 'bounced').map(row => String(row.email)));
  const noNews = await newslettersBlocked(db, emails);
  const replies = (await db.query(
    `select lower(btrim(from_address)) as email, right(regexp_replace(from_address, '\\D', '', 'g'), 10) as phone, channel, array_agg(received_at) as at, array_agg(body) as bodies from inbound_messages
      where coalesce(keyword, 'none') not in ('stop', 'start', 'help') and ((channel = 'email' and lower(btrim(from_address)) = any($1::text[])) or (channel = 'sms' and right(regexp_replace(from_address, '\\D', '', 'g'), 10) = any($2::text[])))
      group by 1, 2, 3`, [emails, phones],
  )).rows;
  const theirs = (one: Student, row: Row) => (row.channel === 'email' ? one.addresses.emails.includes(row.email) : one.addresses.phones.includes(row.phone));
  for (const [at, one] of students.entries()) {
    if (one.stop && one.stop !== 'program' && one.stop !== 'no_age') continue;
    const saidNo = one.addresses.emails.some(email => noNews.has(email) && !bounced.has(email)) || out.some(row => row.channel !== 'email' && theirs(one, row));
    if (saidNo) { one.stop = 'unsubscribed'; continue; }
    if (bounced.has(one.email.toLowerCase())) { one.stop = 'bounced'; continue; }
    // The same rule as memberFamilyReplied: only a reply that came within REPLY_DAYS of a message.
    const went = sent.filter(row => row.family_id === one.familyId && row.went).map(row => +new Date(row.created_at));
    const since = people[at].unpaused_at ? +new Date(people[at].unpaused_at) : 0;
    const answers = (when: number) => when > since && went.some(sentAt => when > sentAt && when - sentAt < REPLY_DAYS * 86_400_000);
    if (replies.some(row => theirs(one, row) && row.at.some((when: Date, at: number) => answers(+new Date(when)) && replyNeedsPerson(row.bodies?.[at])))) one.stop = 'replied';
  }
}

// --- what is due --------------------------------------------------------------------------

/** What is true at one school. `sells`: the kinds of membership a new person can buy there now. */
export type PriceAsk = { category: string | null; family: string | null };
export type Facts = { school: string; starts: Starts; prices: (ask: PriceAsk | string | null) => Prices | null; sells: Set<string>; asks: boolean; today: string };
export type AllFacts = Map<string, Facts>;
export type Due = { def: MessageDef; student: Student; occurrence: string; due: string; last: string; maybe: string; why: string };

const after = (since: Date | undefined, on: string | null, made: Date | null) => {
  if (!since || !on) return false;
  const day = chicagoToday(since);
  return on > day || (on === day && !!made && made >= since);
};
/** An invitation goes only where the school sells it. DeForest has no Tiger Leaders. */
export const offered = (key: string, facts: { school: string; sells: Set<string> }) => !INVITES.includes(key) || (facts.sells.has(key) && !(key === 'tiger_leaders' && facts.school === 'deforest'));
const INVITES = ['tiger_leaders', 'adp'];
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : /s$/.test(word) ? 'es' : 's'}`;
const planTimes = (one: Student) => (one.week === 1 ? 8 : 16);

/** Everything still to go to this student on this day. `day` after today is a guess: classes to come are not known. */
export function planFor(one: Student, day: string, facts: Facts): Due[] {
  const out: Due[] = [];
  for (const def of MESSAGES) {
    const since = facts.starts[def.group];
    if (!since || !one.track || (def.tracks && !def.tracks.includes(one.track))) continue;
    const isNew = after(since, one.start, one.startMade);
    const belt = def.counts === 'yellow' ? one.yellow : null;
    const reached = def.counts === 'classes' ? one.days[(def.classes || 0) - 1] : null;
    const anchor = def.counts === 'join' ? (isNew ? one.start : null) : def.counts === 'classes' ? (isNew && reached ? reached : null) : belt && after(since, belt.on, belt.made) ? belt.on : null;
    if (!anchor) continue;
    // Once for each student and address, whatever happens to the dates later. A copy that failed may go again.
    if (copiesDone(one, def.key)) continue;
    const occurrence = def.counts === 'classes' ? one.start as string : anchor;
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
  /** `before`: the class that made it enough was this many days ago. */
  const enough = (need: number, before = 0) => (one.days.filter(came => came <= addDays(day, -before)).length >= need ? '' : later ? `Only if ${one.first} has come ${plural(need, 'time')} by then` : false as const);
  if (one.skips.includes(def.key) || !offered(def.key, facts)) return false;
  // The same guide to a brother or sister in the same program is not news. The plan message is the same in every program.
  if (['guide', 'belts', 'week3', 'plan'].includes(def.key) && one.sent.some(row => row.memberId !== one.id && row.key === def.key && (row.track === one.track || def.key === 'plan') && row.status === 'sent' && between(row.day, day) < 60)) return false;
  switch (def.key) {
    case 'book': return one.booked || one.days.length ? false : later ? 'Only if no class is booked by then' : '';
    case 'week2': return enough(goodStart(one.week, 2));
    case 'ask1': case 'ask2': return facts.asks ? '' : false;
    // Staff get a few days to say "Not yet", also when the last class it needs came late.
    case 'tiger_leaders': return one.category === 'standard' ? enough(goodStart(one.week, 4), 3) : false;
    case 'adp': return one.category === 'standard' && one.age !== null && one.age >= 8 ? '' : false;
    case 'plan': return one.flex && one.family && facts.prices(one) ? enough(planTimes(one)) : false;
    case 'gear1': case 'gear2': case 'gear3': return one.gear ? false : '';
    default: return '';
  }
}

export const shortDay = (day: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
function reason(def: MessageDef, one: Student, anchor: string): string {
  if (def.counts === 'classes') return `Came to class ${def.classes} on ${shortDay(anchor)}`;
  if (def.counts === 'join') return `Joined ${shortDay(anchor)}`;
  return `Yellow Belt on ${shortDay(anchor)}`;
}

export type Pick = { def: MessageDef; dues: Due[]; reader: Reader };

/** Classes in the 30 days up to this day. */
const lately = (one: Student, day: string) => one.days.filter(came => came <= day && came > addDays(day, -30)).length;
/** Did they come enough for the good words? Only these messages have other words. Months 2 and 3 look at the last 30 days, so also at somebody who stopped coming. */
function cameEnough(key: string, one: Student, day: string): boolean {
  if (key === 'month2' || key === 'month3') return lately(one, day) >= goodStart(one.week, 4);
  return (key !== 'week1' && key !== 'month1') || one.days.length >= goodStart(one.week, key === 'week1' ? 1 : 4);
}

/**
 * The one message a family gets on a day, or null. The one that has waited longest goes first, at
 * whatever school. Brothers and sisters who are due the same words the same day are in one message.
 */
const copySent = (one: Student, key: string, email: string) => one.sent.some(row => row.memberId === one.id && row.key === key && row.sentTo.toLowerCase() === email.toLowerCase());
const copiesDone = (one: Student, key: string) => one.copies.length > 0 && one.copies.every(copy => copySent(one, key, copy.email));
const startedToday = (family: Student[], day: string) => [...new Set(family.flatMap(one => one.sent.filter(row => row.day === day).map(row => row.key)))];

export function pickFor(family: Student[], day: string, all: AllFacts): Pick | null {
  if (family.some(one => FAMILY_STOPS.includes(one.stop))) return null;
  const already = startedToday(family, day);
  const dues = family.filter(one => !one.stop && !holdOn(one.holds, day) && all.has(one.school)).flatMap(one => planFor(one, day, all.get(one.school) as Facts)).filter(due => !due.def.checkin || !hadCheckin(due.student, day))
    .filter(due => !already.length || already.includes(due.def.key));
  dues.sort((a, b) => a.due.localeCompare(b.due) || MESSAGES.indexOf(a.def) - MESSAGES.indexOf(b.def));
  const lead = dues[0];
  if (!lead) return null;
  // Classes to come are not known, so for a later day the list looks at the last 30 days there are.
  const known = [day, (all.get(lead.student.school) as Facts).today].sort()[0];
  const together = lead.student.adult ? [lead] : dues.filter(due => due.def === lead.def && !due.student.adult && due.student.school === lead.student.school && due.student.track === lead.student.track && due.student.email === lead.student.email && due.maybe === lead.maybe
    && canShare(due.def) && cameEnough(due.def.key, due.student, known) === cameEnough(due.def.key, lead.student, known) && due.student.week === lead.student.week
    // The one-month message reads differently for a Tiger Leader, so a Tiger and a Tiger Leader do not share it.
    && (lead.def.key !== 'month1' || sparsAsTiger(due.student) === sparsAsTiger(lead.student))
    // Standard 2x and Standard 3x have different prices, so they do not share the day 70 email.
    && (lead.def.key !== 'plan' || due.student.family === lead.student.family));
  const mine = together.length ? together : [lead];
  const names = mine.map(due => due.student.first);
  const one = lead.student;
  return { def: lead.def, dues: mine, reader: {
    school: one.school, parent: one.parent, name: names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0], many: names.length > 1, adult: one.adult,
    // An adult child whose parent pays is written about like an older student.
    track: !one.adult && (one.track === 'adult' || one.track === 'fitboxing') ? (one.track === 'fitboxing' ? 'fitboxing' : 'beginners') : one.track as Track,
    week: one.week, classes: Math.min(...mine.map(due => due.student.days.length)), recent: Math.min(...mine.map(due => lately(due.student, known))), ...(lead.def.key === 'plan' ? { prices: all.get(one.school)?.prices(one) || undefined } : {}),
    ...(sparsAsTiger(one) ? { leaders: true } : {}),
  } };
}
/** Tigers do not spar. Tiger Leaders do. Only the membership says who is one. */
const sparsAsTiger = (one: Student) => one.track === 'tigers' && one.category === 'tiger_leaders';
const hadCheckin = (one: Student, day: string) => one.sent.some(row => row.memberId === one.id && between(row.day, day) < 7 && MESSAGES.some(def => def.key === row.key && def.checkin));

/** A text only where the message has one, they said yes to texts, texts are on, and the school has a text sender. If not, the email goes. */
export const byText = (pick: Pick, env: MemberAutomationEnv) => !!pick.def.text && (pick.def.key !== 'week1' || pick.reader.classes < goodStart(pick.reader.week, 1))
  && pick.dues[0].student.textOk && !!pick.dues[0].student.phone && textsReady(env, pick.reader.school);
export const textsReady = (env: MemberAutomationEnv, school: string) => smsChannelEnabled(env) && !!smsIdentityForSchool(env, school).messagingServiceSid;

// --- prices and gear ------------------------------------------------------------------------

const askOf = (ask: PriceAsk | string | null): PriceAsk => typeof ask === 'string' || ask == null
  ? { category: ask, family: ask === 'standard' ? 'standard:2x' : ask }
  : ask;

/** This school's own prices for one membership, or null when one of the three is missing, doubled, or not lower. */
export async function loadPrices(db: Sql, school: string): Promise<(ask: PriceAsk | string | null) => Prices | null> {
  const rows = (await db.query(
    `select p.name, p.amount_cents, p.interval::text as interval, c.per_week
       from plans p
       left join class_access_plans c on c.name_key = public.class_name_key(p.name)
      where p.location_id = $1 and p.offered and p.active and p.interval::text in ('every_4_weeks', 'every_6_months', 'yearly') and p.amount_cents > 0`, [school],
  )).rows;
  // A prepaid name that is not on the class limits list takes the size of the same membership without the term.
  const known = new Map<string, number>();
  for (const row of rows) if (row.per_week != null) known.set(withoutTerm(String(row.name)).toLowerCase(), Number(row.per_week));
  const family = (row: Row) => planFamily(row.name, row.per_week != null ? Number(row.per_week) : known.get(withoutTerm(String(row.name)).toLowerCase()) ?? null);
  return ask => {
    const want = askOf(ask);
    if (!want.family && !want.category) return null;
    const key = want.family || (want.category === 'standard' ? 'standard:2x' : want.category);
    const of = (interval: string) => rows.filter(row => row.interval === interval && family(row) === key);
    const [four, six, year] = [of('every_4_weeks'), of('every_6_months'), of('yearly')];
    // Two of one way to pay in the same membership is a real duplicate: nothing goes.
    if (four.length !== 1 || six.length !== 1 || year.length !== 1) return null;
    const out = { four: Number(four[0].amount_cents), six: Number(six[0].amount_cents), year: Number(year[0].amount_cents) };
    return out.six < out.four * 6.5 && out.year < out.four * 13 ? out : null;
  };
}

/** The kinds of membership a new person can buy at this school today. */
export async function loadSells(db: Sql, school: string): Promise<Set<string>> {
  const rows = (await db.query(`select name from plans where location_id = $1 and offered and active and interval::text in ('every_4_weeks', 'monthly', 'every_6_months', 'yearly')`, [school])).rows;
  return new Set(rows.map(row => guessCategory(row.name)).filter(Boolean) as string[]);
}

/** The programs somebody at this school can be in, sold now or still paid by a member. The owner reads only these voices. */
export async function loadPrograms(db: Sql, school: string): Promise<{ fitboxing: boolean; mini: boolean }> {
  const rows = (await db.query(
    `select p.name from plans p where p.location_id = $1 and p.active and (p.offered or exists (select 1 from memberships ms where ms.plan_id = p.id and ms.status::text in ${LIVE}))
     union select s.plan_name from imported_billing_schedules s where s.location_id = $1 and s.schedule_status in ('active', 'paused')
     union select c.category from member_categories c join members m on m.id = c.member_id where m.location_id = $1 and m.status::text = 'active'`, [school],
  )).rows;
  const has = (key: string) => rows.some(row => row.name === key || guessCategory(row.name) === key);
  return { fitboxing: has('fitboxing'), mini: school !== 'deforest' && has('mini_tigers') };
}

/** The gear set families can order now, by its name in the Pro Shop. */
export async function loadGearItem(db: Sql): Promise<string | undefined> {
  const row = (await db.query(`select name from pro_shop_items where active and brand::text <> 'goninja' and name ~* '${GEAR}' order by (name ~* '(package|set|kit|bundle)') desc, sort_order, name limit 1`)).rows[0];
  return row ? String(row.name) : undefined;
}

// --- tasks for staff --------------------------------------------------------------------------

type TaskDef = { kind: string; group: Group; counts: 'join' | 'yellow'; day: number; late: number; want: (one: Student, facts: Facts) => boolean; title: (one: Student) => string; detail: string };
const TASKS: TaskDef[] = [
  { kind: 'start', group: 'welcome', counts: 'join', day: 0, late: 5, want: () => true, title: one => `New student: ${one.name}`, detail: 'Say hello by name at the next class, and check the uniform size.' },
  { kind: 'week1', group: 'checkins', counts: 'join', day: 8, late: 4, want: one => one.days.length < goodStart(one.week, 1), title: one => `Call ${one.name}’s family about week 1`, detail: 'Fewer classes than planned in the first week. Find two class times that work.' },
  { kind: 'week2', group: 'checkins', counts: 'join', day: 14, late: 5, want: one => one.days.length < goodStart(one.week, 2), title: one => `Call ${one.name}’s family about the first two weeks`, detail: 'Ask about the schedule, how class feels, and anything in the way.' },
  { kind: 'month1', group: 'checkins', counts: 'join', day: 30, late: 7, want: one => one.days.length < goodStart(one.week, 4), title: one => `${one.name} came fewer than ${goodStart(one.week, 4)} times in the first month`, detail: 'This is the clearest early sign of leaving. Call this week.' },
  { kind: 'note', group: 'checkins', counts: 'join', day: 45, late: 7, want: () => true, title: one => `Write a short note about ${one.name}`, detail: 'One real strength, and one goal for the next two weeks.' },
  { kind: 'gear', group: 'gear', counts: 'yellow', day: 0, late: 21, want: one => !one.gear, title: one => `Size ${one.name} for sparring gear`, detail: 'Yellow Belt. The family gets up to three reminders. Tap “Has gear” to stop them.' },
  { kind: 'tiger_leaders', group: 'upgrades', counts: 'join', day: 26, late: 14, want: (one) => one.track === 'tigers' && one.category === 'standard' && one.days.length >= goodStart(one.week, 4) && !one.skips.includes('tiger_leaders'), title: one => `Is ${one.name} ready for Tiger Leaders?`, detail: 'The invitation goes out on day 33, or a few days later. Tap “Not yet” to hold it back.' },
  { kind: 'adp', group: 'upgrades', counts: 'yellow', day: 0, late: 10, want: one => (one.track === 'beginners' || one.track === 'adult') && one.category === 'standard' && (one.age || 0) >= 8 && !one.skips.includes('adp'), title: one => `Is ${one.name} ready for Athlete Development?`, detail: 'The invitation goes out 4 days after Yellow Belt. Tap “Not yet” to hold it back.' },
];
/** Tasks that can hold back or let go one message. */
export const TASK_MESSAGE: Record<string, string> = { tiger_leaders: 'tiger_leaders', adp: 'adp' };

export async function addTask(db: Sql, one: { id: string; school: string }, kind: string, occurrence: string, title: string, detail: string): Promise<void> {
  await db.query(
    `insert into member_automation_tasks (member_id, location_id, kind, occurrence, title, detail) values ($1, $2, $3, $4::date, $5, $6) on conflict do nothing`,
    [one.id, one.school, kind, occurrence, title.slice(0, 200), detail],
  );
}

/** A belt that was a mistake takes its open tasks along. They come back with the real belt. */
async function dropBeltTasks(db: Sql, students: Student[]): Promise<void> {
  const without = students.filter(one => !one.yellow).map(one => one.id);
  await db.query(
    `delete from member_automation_tasks where status = 'open' and kind in ('gear', 'adp') and member_id = any($1::uuid[])`, [without],
  );
  // A leftover Legacy task from before that message was removed. Closing it cannot send anything.
  await db.query(`update member_automation_tasks set status = 'done', closed_at = now(), closed_by = 'removed' where status = 'open' and kind = 'legacy'`);
}

async function makeTasks(db: Sql, students: Student[], all: AllFacts, day: string): Promise<void> {
  for (const one of students) {
    const facts = all.get(one.school);
    if (!facts || ['left', 'hold', 'asked', 'past_due'].includes(one.stop)) continue;
    for (const task of TASKS) {
      const since = facts.starts[task.group];
      const belt = task.counts === 'yellow' ? one.yellow : null;
      const anchor = task.counts === 'join' ? (after(since, one.start, one.startMade) ? one.start : null) : belt && after(since, belt.on, belt.made) ? belt.on : null;
      if (!anchor || day < addDays(anchor, task.day) || day > addDays(anchor, task.day + task.late) || !task.want(one, facts)) continue;
      const invite = TASK_MESSAGE[task.kind];
      if (invite && (!offered(invite, facts) || one.stop === 'unhappy' || one.sent.some(row => row.memberId === one.id && row.key === invite))) continue;
      await addTask(db, one, task.kind, anchor, task.title(one), task.detail);
    }
    const isNew = after(facts.starts.welcome, one.start, one.startMade);
    if (isNew && one.days[0] && between(one.days[0], day) <= 3) await addTask(db, one, 'first_class', one.start as string, `${one.name} came to the first class as a member`, 'Write the family one thing you saw in class.');
    const plan = one.sent.find(row => row.memberId === one.id && row.key === 'plan' && row.status === 'sent');
    if (plan && between(plan.day, day) >= 1 && between(plan.day, day) <= 10 && one.flex) await addTask(db, one, 'plan', one.start || plan.day, `Talk with ${one.name}’s family about 6 months or a year`, 'They got the prices by email. Ask at the next class if they have questions.');
    // No hole in a message: with no price, a person looks first.
    const seventy = after(facts.starts.upgrades, one.start, one.startMade) ? addDays(one.start as string, 70) : '';
    if (seventy && day >= seventy && day <= addDays(seventy, 21) && one.flex && one.days.length >= planTimes(one) && !one.sent.some(row => row.key === 'plan') && !facts.prices(one)) {
      await addTask(db, one, 'price', one.start as string, `A price is missing for ${one.name}’s family`, 'The message about 6 months or a year waits. It needs a price every 4 weeks, for 6 months, and for a year in Settings, Memberships.');
    }
  }
}

// --- sending ------------------------------------------------------------------------------

export type RunResult = { ran: boolean; why?: string; sent: number };

export async function factsFor(db: Sql, env: MemberAutomationEnv, school: string, starts: Starts, today: string): Promise<Facts> {
  return { school, starts, prices: await loadPrices(db, school), sells: await loadSells(db, school), asks: answersReady(env), today };
}
/** Every school that sends now. A school with no working sender is left out. */
export async function factsNow(db: Sql, env: MemberAutomationEnv, today: string): Promise<AllFacts> {
  const all: AllFacts = new Map();
  for (const one of await loadSwitches(db)) {
    const starts = startsOf(one);
    if (Object.keys(starts).length && !senderProblem(env, one.school)) all.set(one.school, await factsFor(db, env, one.school, starts, today));
  }
  return all;
}
/** The first day any of these schools counts from, at most 400 days back. */
export function firstDay(all: AllFacts, today: string): string {
  const since = [...all.values()].flatMap(one => Object.values(one.starts)).map(at => chicagoToday(at)).sort()[0] || today;
  return since > addDays(today, -400) ? since : addDays(today, -400);
}

/** The timer. Off, it stops after one question to the database. */
export async function runMemberAutomations(pool: SqlPool, env: MemberAutomationEnv, now = new Date(), deps: OutboundDeps = noticeDepsFor(pool, env)): Promise<RunResult> {
  if (!await featureOn(pool, 'member_automations')) return { ran: false, why: 'off', sent: 0 };
  if (!inSendingHours(now)) return { ran: false, why: 'hours', sent: 0 };
  if (env.AUTOMATION_DELIVERY_ENABLED !== '1' || !emailChannelEnabled(env) || deliveryRestricted(env)) return { ran: false, why: 'sending', sent: 0 };
  const today = chicagoToday(now);
  let sent = 0;
  await closeStuck(pool, now);
  const facts = await factsNow(pool, env, today);
  if (!facts.size) return { ran: true, sent };
  const students = await loadStudents(pool, [...facts.keys()], firstDay(facts, today), now);
  await pauseThoseWhoAnswered(pool, students, today);
  await dropBeltTasks(pool, students);
  await makeTasks(pool, students, facts, today);
  const gear = await loadGearItem(pool);
  for (const familyId of new Set(students.map(row => row.familyId))) {
    if (sent >= SENDS_PER_RUN) break;
    const family = students.filter(row => row.familyId === familyId);
    if (!pickFor(family, today, facts)) continue;
    try {
      if (await sendOne(pool, env, deps, family.map(row => row.id), facts, gear, now)) sent += 1;
    } catch { /* one family must not stop the rest */ }
  }
  return { ran: true, sent };
}

/**
 * A message that was claimed and never finished, because the run stopped in the middle. It may have
 * gone, so it is not sent again. The lead hears about it.
 */
async function closeStuck(pool: SqlPool, now: Date): Promise<void> {
  await withTx(pool, async db => {
    const rows = (await db.query(
      `update member_automation_sends s set status = 'failed', reason = 'unknown', done_at = now() from members m
        where m.id = s.member_id and s.status = 'sending' and s.created_at < $1::timestamptz - interval '15 minutes'
        returning s.member_id::text as id, s.family_id::text as family, s.location_id as school, s.message_key as key, s.occurrence::text as occurrence, btrim(concat_ws(' ', coalesce(nullif(btrim(m.preferred_name), ''), m.first_name), m.last_name)) as name`, [now.toISOString()],
    )).rows;
    const told = new Set<string>();
    for (const row of rows) {
      if (told.has(row.family + row.key)) continue;
      told.add(row.family + row.key);
      await addTask(db, row as { id: string; school: string }, `failed_${row.key}`, row.occurrence, `We do not know if a message to ${row.name}’s family went`, `“${messageOf(row.key)?.name || row.key}.” The system stopped while it was going out, and it does not try again. Ask them at the next class.`);
    }
  });
}

/** Looks at the family once more, claims the message, and sends it. */
async function sendOne(pool: SqlPool, env: MemberAutomationEnv, deps: OutboundDeps, ids: string[], old: AllFacts, gear: string | undefined, now: Date): Promise<boolean> {
  const today = chicagoToday(now);
  if (!await featureOn(pool, 'member_automations')) return false;
  const facts: AllFacts = new Map();
  for (const one of await loadSwitches(pool)) { const was = old.get(one.school); if (was) facts.set(one.school, { ...was, starts: startsOf(one) }); }
  const family = await loadStudents(pool, [...facts.keys()], today, now, ids);
  const pick = pickFor(family, today, facts);
  if (!pick) return false;
  const [lead] = pick.dues;
  const { email, phone, school } = lead.student;
  const text = byText(pick, env);
  const copies = text ? [{ first: lead.student.adult ? lead.student.first : lead.student.parent, email: phone as string }] : lead.student.copies;
  if (!copies.length) return false;
  let any = false;
  let sentHere = lead.student.sent.some(row => row.day === today && row.key === pick.def.key);
  for (const copy of copies) {
    if (!text && copySent(lead.student, pick.def.key, copy.email)) continue;
    const to = copy.email;
    const claimed = await withTx(pool, async db => {
      const { emails, phones } = lead.student.addresses;
      for (const key of [...new Set([...emails, email.toLowerCase(), to.toLowerCase(), ...phones])].sort()) await db.query(`select pg_advisory_xact_lock(hashtextextended($1, 265))`, [key]);
      if (!sentHere && await heardToday(db, lead.student, today)) return [];
      const rows = (await db.query(
        `insert into member_automation_sends (member_id, family_id, location_id, message_key, occurrence, channel, sent_to, track, to_student, created_at)
         select id, $2, $3, $4, day, $5, $6, $9, $10, $8::timestamptz from unnest($1::uuid[], $7::date[]) as t(id, day)
         on conflict do nothing returning id::text as id`,
        [pick.dues.map(due => due.student.id), lead.student.familyId, school, pick.def.key, text ? 'sms' : 'email', to, pick.dues.map(due => due.occurrence), now.toISOString(), lead.student.track, lead.student.adult],
      )).rows.map(row => String(row.id));
      if (rows.length === pick.dues.length) return rows;
      await db.query(`delete from member_automation_sends where id = any($1::uuid[])`, [rows]);
      return [];
    });
    if (!claimed.length) continue;
    const release = () => pool.query(`delete from member_automation_sends where id = any($1::uuid[]) and status = 'sending'`, [claimed]);
    const reader: Reader = { ...pick.reader, parent: text || lead.student.adult ? pick.reader.parent : copy.first, gear, answer: value => answerLink(env, claimed[0], value) };
    const mail = pick.def.mail(reader);
    const footer = firstClassEmailFooter(env, to);
    const words = text ? pick.def.text!(reader) : plainText(mail, school) + footer;
    const result = await sendMemberNotice(env, {
      template: 'automation', channel: text ? 'sms' : 'email', locationId: school, to, entityId: lead.student.id, memberId: lead.student.id, occurrence: `member ${pick.def.key} ${lead.occurrence} ${to.toLowerCase()}`, fields: {},
      previewNote: `Member message: ${pick.def.name}.`,
      renderedOverride: text ? { subject: '', text: words, textBody: words } : { subject: mail.subject, text: words, textBody: words, html: htmlPage(mail, school, footer) },
      ...(text ? {} : { marketing: true, marketingOptIn: true }), requiresAutomation: true, now,
    }, deps);
    if (result.status === 'dry_run' || result.status === 'dropped' || result.status === 'skipped' || result.reason === 'log_unavailable' && !result.sent || result.reason === 'suppression_lookup') { await release(); continue; }
    const good = result.sent || result.status === 'duplicate' || result.status === 'deferred';
    await pool.query(`update member_automation_sends set status = $2, reason = $3, done_at = now() where id = any($1::uuid[])`, [claimed, good ? 'sent' : result.status === 'suppressed' ? 'stopped' : 'failed', result.reason]);
    if (result.status === 'failed') await addTask(pool, { id: lead.student.id, school }, `failed_${pick.def.key}`, lead.occurrence, `A message to ${lead.student.name}’s family did not go`, `“${pick.def.name}.” Check the email address, and tell them yourself.`);
    if (good) { any = true; sentHere = true; }
    if (text) break;
  }
  return any;
}

/**
 * Any automatic message to this family, or to one of their addresses, today: from here, also one that
 * is still going out, or from the first-class follow-ups. A sign-up link a person texted is not one.
 */
export async function heardToday(db: Sql, one: Student, today: string): Promise<boolean> {
  const emails = [...new Set([...one.addresses.emails, one.email.toLowerCase()])];
  return !!(await db.query(
    `select 1 from outbound_message_log
      where kind = 'automation' and status in ('sent', 'deferred') and idempotency_key not like 'enroll-link:%'
        and created_at > $1::date - 2 and (created_at at time zone 'America/Chicago')::date = $1::date
        and (lower(payload->>'to') = any($2::text[]) or right(regexp_replace(coalesce(payload->>'to', ''), '\\D', '', 'g'), 10) = any($3::text[]) or member_id in (select id from members where family_id = $4))
     union all
     select 1 from member_automation_sends
      where created_at > $1::date - 2 and (created_at at time zone 'America/Chicago')::date = $1::date
        and (family_id = $4 or lower(btrim(sent_to)) = any($2::text[]) or (channel = 'sms' and right(regexp_replace(sent_to, '\\D', '', 'g'), 10) = any($3::text[]))) limit 1`,
    [today, emails, one.addresses.phones, one.familyId],
  )).rows[0];
}

// --- a reply ---------------------------------------------------------------------------------

/**
 * A family wrote back. Their automatic messages stop, and a person at the school answers. Only
 * for a family that got one of these messages in the last 120 days. START and HELP change nothing.
 * What is missed here, because the main switch was off or something broke, the timer finds (pauseThoseWhoAnswered).
 */
export async function memberFamilyReplied(db: Sql, from: string, channel: 'email' | 'sms', keyword: string | null | undefined, body = ''): Promise<void> {
  if (keyword === 'start' || keyword === 'help' || !await featureOn(db, 'member_automations')) return;
  // A plain thank-you does not pause. STOP still does, through the keyword.
  if (keyword !== 'stop' && !replyNeedsPerson(body)) return;
  const email = channel === 'email' ? from.trim().toLowerCase() : '';
  const phone = channel === 'sms' ? phone10(from) || '' : '';
  if (!email && !phone) return;
  const rows = (await db.query(
    `with last as (
       select distinct on (s.family_id) s.family_id, s.member_id, s.location_id, s.message_key, (now() at time zone 'America/Chicago')::date::text as today
         from member_automation_sends s where ${WENT} and s.created_at > now() - interval '${REPLY_DAYS} days' order by s.family_id, s.created_at desc)
     select last.*, btrim(concat_ws(' ', m.first_name, m.last_name)) as name from last join members m on m.id = last.member_id
      where exists (select 1 from members o where o.family_id = last.family_id and $1 <> '' and lower(btrim(coalesce(o.email, ''))) = $1)
         or exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = last.family_id
                     and (($1 <> '' and $1 in (lower(btrim(coalesce(g.email, ''))), lower(btrim(coalesce(g.secondary_email, ''))), lower(btrim(coalesce(g.email_2, '')))))
                       or ($2 <> '' and $2 in (right(regexp_replace(coalesce(g.phone, ''), '\\D', '', 'g'), 10), right(regexp_replace(coalesce(g.phone_2, ''), '\\D', '', 'g'), 10)))))`,
    [email, phone],
  )).rows;
  for (const row of rows) await pauseForReply(db, { id: row.member_id, familyId: row.family_id, school: row.location_id, name: row.name }, row.today, keyword === 'stop' ? 'stop' : 'replied');
}

/** The pause and the task belong together: the task has the button that ends the pause. */
async function pauseForReply(db: Sql, one: { id: string; familyId: string; school: string; name: string }, today: string, reason: 'stop' | 'replied'): Promise<void> {
  const paused = await db.query(`insert into member_automation_marks (kind, family_id, reason, created_by) values ('pause', $1, $2, 'reply') on conflict do nothing returning id`, [one.familyId, reason]);
  if (paused.rows.length && reason === 'replied') await addTask(db, one, 'replied', today, `${one.name}’s family wrote back`, 'Read it in Messages and answer. Their automatic messages stopped. Tap “Keep going” to start them again.');
}

/** A family the sender stops for a reply is always paused, and the lead always has the task. */
async function pauseThoseWhoAnswered(pool: SqlPool, students: Student[], today: string): Promise<void> {
  const told = new Set<string>();
  for (const one of students) {
    if (one.stop !== 'replied' || one.paused || told.has(one.familyId)) continue;
    told.add(one.familyId);
    await withTx(pool, db => pauseForReply(db, one, today, 'replied'));
  }
}
