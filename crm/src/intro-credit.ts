/**
 * Same-day intro credit: money off tuition when a new Taekwondo student enrolls the same day as
 * their intro class. Every enrollment asks introCredit(), so they all give the same answer.
 *
 *   introCredit       decides, and says why in words. Reads only.
 *   giveIntroCredit   records it, inside the enrollment's own transaction.
 *   dropIntroCredit   the membership ended: cancels what was not used.
 *
 * One row in intro_credits per student and brand, ever. The money itself is an ordinary tuition
 * credit, so nothing in billing knows about this file. A membership paid in full up front has no
 * bill to lower, so there the row only says that staff take it off by hand. Off at every school
 * until an owner turns it on (Memberships, Same-day intro credit).
 */
import type { Actor } from './auth.ts';
import { loadSchoolBilling, merchantAccountId } from './billing-plan.ts';
import { asDay, chicagoToday, dayLabel } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { insertCredit, staffId } from './rollover-routes.ts';
import { isGoNinja } from './go-ninja.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { assertSettingsAccess } from './staff-access.ts';

/** The note on the credit, which staff see on the profile. */
export const INTRO_LABEL = 'Same-day intro credit';

export type IntroChild = { first: string; last: string; birthDate: string | null };

export type IntroAsk = {
  locationId: string;
  planName: string;
  /** The plan's program. Fitboxing is not part of the offer. */
  program: string;
  /** The first tuition price, after any discount. */
  amountCents: number;
  /** Null while a new student is only being quoted. */
  memberId: string | null;
  familyId: string | null;
  guardianEmail: string;
  child: IntroChild;
  leadId: string | null;
  requestId: string | null;
  /** What staff picked: null for nothing yet, 'no', or the day (YYYY-MM-DD). */
  answer: string | null;
  /** The lead was marked as here for the trial, when the caller has already converted it. */
  attended?: boolean;
  /** The only student on the form. A lead that names no child can then only mean this one. */
  onlyStudent?: boolean;
  who: 'staff' | 'parent';
  now: Date;
};

export type IntroCode = 'off' | 'free' | 'not_first' | 'already_given' | 'given' | 'other_day' | 'parent_maybe' | 'ask' | 'said_no';

export type IntroAnswer = {
  code: IntroCode;
  /** More than 0 only when it is given. */
  creditCents: number;
  /** The school's amount, whatever the answer is. */
  offerCents: number;
  words: string;
  hint: string;
  /** The question staff answer. Blank when a record already says, so there is nothing to ask. */
  question: string;
  introOn: string | null;
  /** The days staff can pick when the answer is 'ask'. */
  days: string[];
  knownFrom: 'booking' | 'check_in' | 'lead' | 'staff' | null;
  bookingId: string | null;
  leadId: string | null;
};

const LIVE = `('active', 'hold', 'pending_cancel', 'past_due')`;
/** SQL and JavaScript: a plan with one of these words in its name is a way to try a class, not a membership. */
const TRY_WORDS = 'trials?|intro|free';
const TRY_PLAN = new RegExp(`\\b(${TRY_WORDS})\\b`, 'i');

/** Taekwondo only: these are other sports. */
const OTHER_SPORT = /fit\W?box|kick\W?box|fitness/i;

/** Can a student who picks this plan get the credit? The join page asks this too, so it never promises more. */
export const introPlan = (planName: string, amountCents: number, program: string): boolean =>
  amountCents > 0 && !TRY_PLAN.test(planName) && !OTHER_SPORT.test(planName) && !OTHER_SPORT.test(program);

const key = (value: unknown) => String(value ?? '').trim().toLowerCase();
export const introDollars = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

export const introMaybe = (cents: number) => `If your intro class was today, we will take ${introDollars(cents)} off when we confirm it.`;

export type IntroSetting = { on: boolean; amountCents: number };

/** No row means off. */
export async function introSetting(db: Queryable, locationId: string): Promise<IntroSetting> {
  const row = (await db.query(`select is_on, amount_cents from intro_credit_settings where location_id = $1`, [locationId])).rows[0];
  return { on: row?.is_on === true, amountCents: row ? Number(row.amount_cents) : 10000 };
}

/** Every email this family uses, with the one on the form. */
export async function familyEmails(db: Queryable, familyId: string | null, email: string): Promise<string[]> {
  const rows = familyId ? (await db.query(
    `select g.email, g.email_2, g.secondary_email from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1`, [familyId],
  )).rows : [];
  return [...new Set([key(email), ...rows.flatMap(row => [key(row.email), key(row.email_2), key(row.secondary_email)])])]
    .filter(value => value.includes('@') && !value.endsWith('@placeholder.invalid'));
}

/**
 * Has this student, under any record we can match, had a real membership with this brand? One
 * that costs nothing, or only tries a class, is not one. `unsure` is a former GymDesk record that
 * does not say what they had, so a person decides.
 */
async function memberBefore(db: Queryable, ask: IntroAsk, brand: string, emails: string[]): Promise<{ before: boolean; unsure: string }> {
  const { child } = ask;
  const here = (await db.query(
    `select exists (
       select 1 from members m
         join membership_members mm on mm.member_id = m.id
         join memberships ms on ms.id = mm.membership_id
         join locations l on l.id = ms.location_id
         left join plans p on p.id = ms.plan_id
        where l.brand::text = $1 and ms.status::text <> 'trial' and coalesce(p.name, '') !~* $8 and coalesce(p.amount_cents, 1) > 0
          and (m.id = $2::uuid
            or (lower(btrim(m.first_name)) = $4 and (m.birth_date is null or $6::date is null or m.birth_date = $6::date)
                and (m.family_id = $3::uuid or m.family_id in (
                      select gf.family_id from guardian_families gf join guardians g on g.id = gf.guardian_id
                       where lower(g.email) = any($7::text[]) or lower(g.email_2) = any($7::text[]) or lower(g.secondary_email) = any($7::text[]))))
            or (lower(btrim(m.first_name)) = $4 and lower(btrim(m.last_name)) = $5 and m.birth_date = $6::date))) as before`,
    [brand, ask.memberId, ask.familyId, key(child.first), key(child.last), child.birthDate, emails, `\\m(${TRY_WORDS})\\M`],
  )).rows[0].before === true;
  if (here) return { before: true, unsure: '' };
  const former = (await db.query(
    `select btrim(f.plan_name) as plan, f.joined_on::text as joined, f.canceled_on::text as canceled
       from imported_former_members f join locations l on l.id = f.location_id
      where l.brand::text = $1 and lower(btrim(f.email)) = any($2::text[]) and lower(btrim(f.first_name)) = $3
      order by f.joined_on nulls last`,
    [brand, emails, key(child.first)],
  )).rows;
  if (former.some(row => row.plan && !TRY_PLAN.test(String(row.plan)))) return { before: true, unsure: '' };
  const blank = former.find(row => !row.plan);
  const when = blank ? [blank.joined ? `joined ${monthLabel(blank.joined)}` : '', blank.canceled ? `canceled ${monthLabel(blank.canceled)}` : ''].filter(Boolean) : [];
  return { before: false, unsure: blank ? `GymDesk shows them as a former member${when.length ? `, ${when.join(', ')}` : ''}.` : '' };
}

const monthLabel = (day: unknown) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' }).format(new Date(`${asDay(day)}T00:00:00Z`));

type Given = { on: string; undone: boolean };

/** The credit this student already had, under any record we can match. */
async function alreadyGiven(db: Queryable, ask: IntroAsk, brand: string, emails: string[]): Promise<Given | null> {
  const row = (await db.query(
    `select to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as on_day, undone_at is not null as undone
       from intro_credits
      where brand = $1 and (member_id = $2::uuid or (guardian_email = any($3::text[]) and first_key = $4 and (birth_date is null or $6::date is null or birth_date = $6::date))
         or (first_key = $4 and last_key = $5 and birth_date = $6::date))
      order by created_at limit 1`,
    [brand, ask.memberId, emails, key(ask.child.first), key(ask.child.last), ask.child.birthDate],
  )).rows[0];
  return row ? { on: String(row.on_day), undone: row.undone === true } : null;
}

/**
 * proof: they were checked in or marked here. booked: a class they were booked for has started,
 * and nobody marked it. planned: a day somebody wrote down. missed: marked not here.
 */
type IntroRecord = { day: string; what: 'proof' | 'booked' | 'planned' | 'missed'; from: 'booking' | 'check_in' | 'lead'; bookingId: string | null; leadId: string | null; clock: string };

const clock = (at: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(at).replace(/\u202f/g, ' ');

/** What the CRM knows about this student's intro class, oldest first. A lead that names another child says nothing about this one. */
async function introRecords(db: Queryable, ask: IntroAsk, brand: string, emails: string[], today: string): Promise<IntroRecord[]> {
  const rows = (await db.query(
    `with mine as (
       select l.id, l.trial_on, l.pipeline_status
         from leads l join locations s on s.id = l.location_id
         cross join lateral (select lower(btrim(coalesce(l.first_name, ''))) as first, lower(btrim(coalesce(l.child_name, ''))) as whole) n
        where s.brand::text = $1
          and (l.converted_member_id = $2::uuid
            or ((l.id = $3::uuid or lower(btrim(l.email)) = any($4::text[]))
                and (n.first = $5 or n.whole = $5 or left(n.whole, length($5) + 1) = $5 || ' '
                  or ($7 and l.id = $3::uuid and n.first = '' and n.whole = ''))))
     )
     select 'booking' as from_kind, (s.starts_at at time zone 'America/Chicago')::date::text as day, s.starts_at, b.status, b.id::text as booking_id, b.lead_id::text as lead_id
       from bookings b join class_sessions s on s.id = b.session_id join locations l on l.id = s.location_id
      where b.kind = 'trial' and s.status::text = 'scheduled' and l.brand::text = $1 and b.status in ('booked', 'released', 'no_show')
        and (b.lead_id in (select id from mine) or b.member_id = $2::uuid)
     union all
     select 'check_in', a.attended_on::text, null, 'here', null, a.lead_id::text
       from attendance a join locations l on l.id = a.location_id
      where a.status::text in ('present', 'late') and l.brand::text = $1 and (a.lead_id in (select id from mine) or a.member_id = $2::uuid)
     union all
     select 'check_in', c.checkin_on::text, null, 'here', null, null
       from checkins c join locations l on l.id = c.location_id where c.member_id = $2::uuid and l.brand::text = $1 and c.source is distinct from 'system'
     union all
     select 'lead', trial_on::text, null, case when pipeline_status = 'trial_attended' or (id = $3::uuid and $6) then 'here' else 'planned' end, null, id::text
       from mine where trial_on is not null
     order by 2, 1`,
    [brand, ask.memberId, ask.leadId, emails, key(ask.child.first), ask.attended === true, ask.onlyStudent === true],
  )).rows;
  return rows.map(row => {
    const at = row.starts_at ? new Date(row.starts_at as string) : null;
    const day = String(row.day);
    const what = row.status === 'released' || row.status === 'no_show' ? 'missed' : row.status === 'here' && day <= today ? 'proof' : at && at.getTime() <= ask.now.getTime() ? 'booked' : 'planned';
    return { day, what, from: row.from_kind as IntroRecord['from'], bookingId: row.booking_id ? String(row.booking_id) : null, leadId: row.lead_id ? String(row.lead_id) : null, clock: at ? clock(at) : '' };
  });
}

/** SQL: this child's own requests still waiting at a school ($1), by the family's emails ($2) and the child's first name ($3). */
export const WAITING_REQUEST = `r.location_id = $1 and r.status = 'new' and lower(btrim(r.email)) = any($2::text[]) and lower(btrim(r.children->0->>'firstName')) = $3`;

/** Today, and every day the family asked for this child to join. Each child has a request of their own, and staff can pick only one. */
async function daysThatCount(db: Queryable, ask: IntroAsk, emails: string[], today: string): Promise<string[]> {
  const rows = (await db.query(
    `select (select array_agg(d::text) from unnest(r.sent_days) d) as sent, to_char(r.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as first_day
       from enrollment_requests r where (r.id = $4::uuid and r.location_id = $1) or (${WAITING_REQUEST})`,
    [ask.locationId, emails, key(ask.child.first), ask.requestId],
  )).rows;
  const sent = rows.flatMap(row => (Array.isArray(row.sent) ? row.sent.map(String) : []).concat(String(row.first_day)));
  return [...new Set([...sent, today])].filter(day => day <= today).sort();
}

/**
 * Does this enrollment get the credit, and why. The first rule that fits is the answer, so a
 * record always beats what somebody picked. Run it before the membership is saved: a trial that
 * is replaced and a lead that is converted look different afterwards.
 */
export async function introCredit(db: Queryable, ask: IntroAsk): Promise<IntroAnswer> {
  const setting = await introSetting(db, ask.locationId);
  const name = ask.child.first.trim();
  const answer = (code: IntroCode, words = '', more: Partial<IntroAnswer> = {}): IntroAnswer => ({
    code, creditCents: 0, offerCents: setting.amountCents, words, hint: '', question: '', introOn: null, days: [], knownFrom: null, bookingId: null, leadId: null, ...more,
  });
  if (!setting.on) return answer('off');
  if (!introPlan(ask.planName, ask.amountCents, ask.program)) return answer('free');

  // Nothing can be looked up for a student with no name yet.
  if (!name) return answer('ask', 'Enter the student’s name to see if the same-day intro credit applies.');

  const brand = String((await db.query(`select brand::text as brand from locations where id = $1`, [ask.locationId])).rows[0]?.brand || '');
  const emails = await familyEmails(db, ask.familyId, ask.guardianEmail);
  const had = await alreadyGiven(db, ask, brand, emails);
  // The credit is the reason worth saying when both are true, because it names the day.
  if (had) return answer('already_given', `No intro credit: ${name} already had it on ${dayLabel(had.on)}.${had.undone ? ' It was canceled.' : ''}`);
  const { before, unsure } = await memberBefore(db, ask, brand, emails);
  if (before) return answer('not_first', `No intro credit: ${name} had a membership before.`);

  const today = chicagoToday(ask.now);
  const days = await daysThatCount(db, ask, emails, today);
  const rows = await introRecords(db, ask, brand, emails, today);
  const off = `${introDollars(setting.amountCents)} off`;
  const given = (day: string, more: Partial<IntroAnswer>) => answer('given',
    day === today ? `Intro class today: ${off}.` : `Intro class ${dayLabel(day)}, the day they asked to join: ${off}.`,
    { creditCents: setting.amountCents, introOn: day, ...more });
  const by = (row: IntroRecord) => ({ knownFrom: row.from, bookingId: row.bookingId, leadId: row.leadId });

  // The first class somebody was marked at is the intro class. A second free class does not renew the offer.
  const proof = rows.find(row => row.what === 'proof');
  if (proof && !days.includes(proof.day)) return answer('other_day', `No intro credit: our records show ${name}’s intro class on ${dayLabel(proof.day)}.`, { introOn: proof.day });
  // Nobody marks a free class, so a booking whose class has started counts, unless they were booked for an earlier one too.
  const taken = proof || rows.find(row => row.what === 'booked' && days.includes(row.day));
  const earlier = rows.filter(row => row.what === 'booked' && !days.includes(row.day) && (!taken || row.day < taken.day)).pop();
  if (taken && !earlier && !unsure) return given(taken.day, by(taken));

  if (ask.who === 'parent') return answer('parent_maybe', introMaybe(setting.amountCents));
  const question = days.length > 1 ? `Was ${name}’s intro class the day they asked to join, or today?` : `Was ${name}’s intro class today?`;
  if (ask.answer === 'no') return answer('said_no', 'No intro credit: the intro class was not today.', { question, days });
  if (ask.answer === null) return answer('ask', question, { question, days, hint: [unsure, introHint(rows, days, today, taken, earlier)].filter(Boolean).join(' ') });
  if (!days.includes(ask.answer)) throw new CrmError(400, 'bad_intro_day', `Answer the intro class question for ${name} again. Nothing was saved.`);
  return given(ask.answer, { knownFrom: 'staff', question, days });
}

/** What is on file that helps staff answer, but does not settle it. */
function introHint(rows: IntroRecord[], days: string[], today: string, taken: IntroRecord | undefined, earlier: IntroRecord | undefined): string {
  const when = (day: string) => (day === today ? 'today' : `on ${dayLabel(day)}`);
  if (earlier) return `They were ${taken ? 'also ' : ''}booked ${when(earlier.day)}.`;
  const counts = (row: IntroRecord) => days.includes(row.day);
  const planned = rows.filter(row => row.what === 'planned');
  const missed = rows.filter(row => row.what === 'missed');
  const says = (row: IntroRecord) => (row.clock ? `They are booked for ${row.clock} ${when(row.day)}.`
    : `Their lead says the trial ${row.day < today ? 'was' : 'is'} ${row.day === today ? 'today' : dayLabel(row.day)}.`);
  const near = planned.find(counts);
  if (near) return says(near);
  const gone = missed.find(counts) || missed.at(-1);
  if (gone) return `They were booked ${when(gone.day)} but not marked here.`;
  return planned.length ? says(planned.at(-1)!) : '';
}

/**
 * The same decision for an enrollment that is being saved. Staff have to answer when nothing on
 * file does, or a promised credit would be lost without anyone noticing. `quotedCents` is the
 * credit that was on the screen.
 */
export async function decideIntro(client: Sql, ask: IntroAsk, quotedCents: number | null = null): Promise<IntroAnswer> {
  await takeTurns(client, ask);
  const answer = await introCredit(client as unknown as Queryable, ask);
  if (ask.who === 'staff') assertIntroAnswered(answer, ask.child.first);
  if (quotedCents !== null && quotedCents !== answer.creditCents) throw introChanged();
  return answer;
}

/**
 * Two enrollments of one family take turns, whichever page each came from, so the second one
 * sees what the first one gave. A lead has no birthday and the family page does, so no index can
 * tell that they are one child. Held until the transaction ends.
 */
async function takeTurns(client: Sql, ask: IntroAsk): Promise<void> {
  const db = client as unknown as Queryable;
  if (!introPlan(ask.planName, ask.amountCents, ask.program) || !(await introSetting(db, ask.locationId)).on) return;
  const brand = String((await client.query(`select brand::text as brand from locations where id = $1`, [ask.locationId])).rows[0]?.brand || '');
  const emails = await familyEmails(db, ask.familyId, ask.guardianEmail);
  const before = await alreadyGiven(db, ask, brand, emails);
  // One order for everybody, so two enrollments cannot wait for each other.
  for (const who of [...emails, ...(ask.familyId ? [ask.familyId] : [])].sort()) await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`intro:${brand}:${who}`]);
  if (!before && await alreadyGiven(db, ask, brand, emails)) throw introChanged();
}

function assertIntroAnswered(answer: IntroAnswer, name: string): void {
  if (answer.code === 'ask') {
    throw new CrmError(400, 'intro_answer_needed', `Was ${name.trim()}’s intro class today? Pick Yes or No. If you do not see the question, refresh the page. Nothing was saved.`);
  }
}

const introChanged = () => new CrmError(409, 'intro_credit_changed', 'The same-day intro credit changed since you looked. Nothing was saved. Check it and try again.');

/** What comes off now, and what waits. With no billing schedule the CRM never charges this membership, so staff take the credit off by hand. */
export type IntroPlace = { takenBy: 'crm' | 'desk'; now: boolean };

export const startOnAt = async (db: Queryable, locationId: string, on: string): Promise<string | null> =>
  (await loadSchoolBilling(db, on)).get(merchantAccountId(locationId, null))?.startOn || null;

/** The CRM collects from the school's billing start date on. A first payment before that day is the desk's, and the credit waits for the first one charged here. */
export function placeIntro(input: { startOn: string | null; firstPaymentOn: string; hasSchedule: boolean }): IntroPlace {
  if (!input.hasSchedule) return { takenBy: 'desk', now: true };
  return { takenBy: 'crm', now: !!input.startOn && input.firstPaymentOn >= input.startOn };
}

export type IntroResult = {
  introCredit?: { code: IntroCode; words: string; creditCents: number } & IntroPlace;
  /** What the first payment comes to after the intro credit. */
  dueCents?: number;
  /** What is left of the credit for the payment after that. */
  carryCents?: number;
};

/** What an enrollment answers about the credit. Nothing at all where the offer cannot apply. */
export function introResult(answer: IntroAnswer, place: IntroPlace, amountCents: number): IntroResult {
  if (answer.code === 'off' || answer.code === 'free') return {};
  return { introCredit: { code: answer.code, words: answer.words, creditCents: answer.creditCents, ...place }, ...afterIntro(amountCents, answer.creditCents, place) };
}

type Enrolled = { memberId: string; familyId: string; membershipId: string; firstPaymentOn: string; hasSchedule: boolean; by: string };

/**
 * Save the credit after the membership and its billing are saved. Nothing is saved unless the
 * answer is 'given'. The money is an ordinary tuition credit for this student, so holds, moved
 * days, refunds, and the billing run treat it like every other one.
 */
export async function giveIntroCredit(client: Sql, answer: IntroAnswer, ask: IntroAsk, to: Enrolled): Promise<IntroResult> {
  if (!answer.creditCents) return introResult(answer, { takenBy: 'crm', now: true }, ask.amountCents);
  const db = client as unknown as Queryable;
  const place = placeIntro({ startOn: await startOnAt(db, ask.locationId, to.firstPaymentOn), firstPaymentOn: to.firstPaymentOn, hasSchedule: to.hasSchedule });
  if (answer.code === 'given' && answer.introOn) {
    const [email] = await familyEmails(db, to.familyId, ask.guardianEmail);
    const row = (await client.query(
      `insert into intro_credits (brand, member_id, membership_id, location_id, first_key, last_key, birth_date, guardian_email, amount_cents, taken_by,
                                  first_payment_on, intro_on, known_from, booking_id, lead_id, request_id, recorded_by)
       select l.brand::text, $2, $3, l.id, $4, $5, $6::date, $7, $8, $9, $10::date, $11::date, $12, $13, $14, $15, $16 from locations l where l.id = $1
       on conflict do nothing returning id::text as id`,
      [
        ask.locationId, to.memberId, to.membershipId, key(ask.child.first), key(ask.child.last), ask.child.birthDate, email || '', answer.creditCents, place.takenBy,
        to.firstPaymentOn, answer.introOn, answer.knownFrom, answer.bookingId, answer.leadId || ask.leadId, ask.requestId, to.by,
      ],
    )).rows[0];
    // The caller's transaction rolls back when somebody else was first.
    if (!row) throw introChanged();
    if (place.takenBy === 'crm') {
      const creditId = await insertCredit(client as never, {
        familyId: to.familyId, memberId: to.memberId, locationId: ask.locationId, amountCents: answer.creditCents, reason: 'promo', expiresOn: null,
        issuedBy: await staffId(client as never, to.by), actorEmail: to.by, note: INTRO_LABEL,
      });
      await client.query(`update intro_credits set credit_id = $2 where id = $1`, [row.id, creditId]);
    }
    if (answer.knownFrom === 'staff' && ask.leadId) {
      await client.query(
        `update leads set trial_on = coalesce(trial_on, $2::date) where id = $1 and lower(split_part(btrim(coalesce(nullif(btrim(first_name), ''), child_name, '')), ' ', 1)) = split_part($3, ' ', 1)`,
        [ask.leadId, answer.introOn, key(ask.child.first)],
      );
    }
  }
  return introResult(answer, place, ask.amountCents);
}

/** What the first payment comes to, and what is left of the credit after it. */
export function afterIntro(amountCents: number, creditCents: number, place: IntroPlace): { dueCents: number; carryCents: number } {
  return place.now ? { dueCents: Math.max(0, amountCents - creditCents), carryCents: Math.max(0, creditCents - amountCents) } : { dueCents: amountCents, carryCents: creditCents };
}

/**
 * A membership ended. A student with no other membership in the credit's brand keeps none of the
 * credit that is left. What a bill already used stays used, and the student still counts as
 * having had it, so it is never given again.
 */
export async function dropIntroCredit(client: Sql, input: { membershipId: string; by: string }): Promise<void> {
  const rows = (await client.query(
    `select i.id::text as id, i.amount_cents, i.taken_by, i.credit_id::text as credit_id, i.location_id, m.family_id::text as family_id
       from intro_credits i join members m on m.id = i.member_id
      where i.undone_at is null and i.member_id in (select member_id from membership_members where membership_id = $1)
        and not exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id join locations l on l.id = ms.location_id
                         where mm.member_id = i.member_id and ms.id <> $1 and ms.status::text in ${LIVE} and l.brand::text = i.brand)
      order by i.id for update of i`,
    [input.membershipId],
  )).rows;
  for (const row of rows) {
    if (!row.credit_id) continue;
    const left = (await client.query(`select amount_cents, remaining_cents from tuition_credits where id = $1 and not voided for update`, [row.credit_id])).rows[0];
    const cents = Number(left?.remaining_cents) || 0;
    if (!cents) continue;
    await client.query(`update tuition_credits set voided = true, remaining_cents = 0, voided_at = now(), voided_by = $2, void_reason = 'Membership ended' where id = $1`, [row.credit_id, input.by]);
    await client.query(
      `insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, actor_email, note) values ($1, $2, 'voided', $3, 0, $4, 'Membership ended')`,
      [row.credit_id, row.family_id, -cents, input.by],
    );
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'tuition_credit_canceled', 'tuition_credit', $2, $3, $4::jsonb)`,
      [input.by, row.credit_id, row.location_id, JSON.stringify({ amountCents: cents, reason: 'Membership ended' })],
    );
    if (cents === Number(row.amount_cents)) await client.query(`update intro_credits set undone_at = now(), undone_by = $2, undone_reason = 'Membership ended' where id = $1`, [row.id, input.by.slice(0, 120)]);
  }
}

export type IntroMonth = { month: string; students: number; amountCents: number; canceled: number };

/** Given in each of the last 12 months, newest first. The amount leaves out what was canceled. Never income. */
export async function introMonths(db: Queryable, locationId: string): Promise<IntroMonth[]> {
  return (await db.query(
    `select to_char(i.created_at at time zone 'America/Chicago', 'YYYY-MM') as month, count(*)::int as students,
            sum(case when i.undone_at is not null then 0
                     when i.credit_id is null then i.amount_cents
                     else i.amount_cents - coalesce((select sum(-e.amount_cents) from tuition_credit_events e where e.credit_id = i.credit_id and e.action = 'voided'), 0) end)::int as cents,
            count(*) filter (where i.undone_at is not null or c.voided)::int as canceled
       from intro_credits i left join tuition_credits c on c.id = i.credit_id
      where i.location_id = $1 and i.created_at >= (date_trunc('month', now() at time zone 'America/Chicago') - interval '11 months') at time zone 'America/Chicago'
      group by 1 order by 1 desc`, [locationId],
  )).rows.map(row => ({ month: String(row.month), students: Number(row.students), amountCents: Math.max(0, Number(row.cents)), canceled: Number(row.canceled) }));
}

/** POST /v1/enroll/intro-credit  { locationId, on, amountCents }. The right to change prices. New enrollments only. */
export async function saveIntroSetting(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const locationId = String(body.locationId || '');
  const staff = assertSettingsAccess(actor, locationId, { money: true });
  if (isGoNinja(locationId)) throw new CrmError(409, 'lvlup_only', 'The same-day credit is for the LVLUP schools only. Nothing was saved.');
  const amountCents = Number(body.amountCents);
  if (typeof body.on !== 'boolean') throw new CrmError(400, 'bad_value', 'Pick on or off.');
  if (!Number.isInteger(amountCents) || amountCents < 100 || amountCents > 50000) throw new CrmError(400, 'bad_amount', 'Enter an amount from $1 to $500.');
  await withTx(pool, async client => {
    await client.query(`select id from locations where id = $1 for no key update`, [locationId]);
    const before = await introSetting(client as unknown as Queryable, locationId);
    if (before.on === body.on && before.amountCents === amountCents) return;
    await client.query(
      `insert into intro_credit_settings (location_id, is_on, amount_cents, updated_by) values ($1, $2, $3, $4)
       on conflict (location_id) do update set is_on = excluded.is_on, amount_cents = excluded.amount_cents, updated_by = excluded.updated_by, updated_at = now()`,
      [locationId, body.on, amountCents, staff.email.slice(0, 120)],
    );
    await recordSettingsChange(client, {
      locationId, section: 'plans', subject: INTRO_LABEL, before: { Offer: before.on, Amount: introDollars(before.amountCents) },
      after: { Offer: body.on, Amount: introDollars(amountCents) }, by: staff.email,
    });
  });
  return { status: 200, body: { introCredit: { on: body.on, amountCents } } };
}
