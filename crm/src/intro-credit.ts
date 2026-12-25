/**
 * Same-day intro credit: money off tuition when a new student enrolls the same day as their
 * intro class. Every enrollment asks introCredit(), so they all give the same answer.
 *
 *   introCredit       decides, and says why in words. Reads only.
 *   giveIntroCredit   records it, inside the enrollment's own transaction.
 *   dropIntroCredit   the membership ended: cancels what was not used.
 *   cancelIntroCredit   staff take back one the desk was going to take off.
 *   placeIntroCredits   the school's billing start date changed after they enrolled.
 *   moveIntroCredit, followIntroCredit   the first bill, its price, or its school changed.
 *
 * One row in intro_credits per student and brand, ever. When the CRM collects the first payment
 * the money is an ordinary tuition credit. When GymDesk or the desk collects it, staff take it
 * off themselves, and only what is left for payments the CRM will collect is a tuition credit.
 */
import type { Actor } from './auth.ts';
import { billsTogether, loadSchoolBilling, merchantAccountId } from './billing-plan.ts';
import { addDays, cadenceOf } from './billing.ts';
import { asDay, chicagoToday, dayLabel } from './dates.ts';
import { CrmError } from './errors.ts';
import { INTRO_BILL, introDates } from './intro-bills.ts';
import type { Queryable } from './payment-link.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { importedCentsSql, importedCoversSql, TUITION_KINDS } from './payments-ledger.ts';
import { insertCredit, staffId } from './rollover-routes.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { assertSettingsAccess } from './staff-access.ts';
import { INTRO_LABEL, settleCredits, voidCredit } from './tuition-credits.ts';

export type IntroChild = { first: string; last: string; birthDate: string | null };

export type IntroAsk = {
  locationId: string;
  planName: string;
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

/** Can a student who picks this plan get the credit? The join page asks this too, so it never promises more. */
export const introPlan = (planName: string, amountCents: number): boolean => amountCents > 0 && !TRY_PLAN.test(planName);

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
       from checkins c join locations l on l.id = c.location_id where c.member_id = $2::uuid and l.brand::text = $1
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
  if (!introPlan(ask.planName, ask.amountCents)) return answer('free');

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
  if (!introPlan(ask.planName, ask.amountCents) || !(await introSetting(db, ask.locationId)).on) return;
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

/** Who takes the credit off. crmCents is what the CRM takes off by itself, and the rest is for staff. */
export type IntroPlace = { takenBy: 'crm' | 'desk'; crmCents: number };

/**
 * The CRM collects from the school's billing start date on, and GymDesk or the desk before it.
 * Staff take the credit off each payment before that day, so only what is left after those is a
 * tuition credit.
 */
export function placeIntro(input: { startOn: string | null; firstPaymentOn: string; cadence: string | null; priceCents: number; creditCents: number }): IntroPlace {
  const { startOn, firstPaymentOn, priceCents, creditCents } = input;
  const cadence = cadenceOf(input.cadence);
  if (!startOn || !cadence) return { takenBy: 'desk', crmCents: 0 };
  if (firstPaymentOn >= startOn) return { takenBy: 'crm', crmCents: creditCents };
  return { takenBy: 'desk', crmCents: introDates(firstPaymentOn, cadence, priceCents, creditCents, startOn).left };
}

export const startOnAt = async (db: Queryable, locationId: string, on: string): Promise<string | null> =>
  (await loadSchoolBilling(db, on)).get(merchantAccountId(locationId, null))?.startOn || null;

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
  return { introCredit: { code: answer.code, words: answer.words, creditCents: answer.creditCents, ...place }, ...afterIntro(amountCents, answer.creditCents) };
}

type Enrolled = { memberId: string; familyId: string; membershipId: string; firstPaymentOn: string; hasSchedule: boolean; by: string };

/** Save the credit after the membership and its billing are saved. Nothing is saved unless the answer is 'given'. */
export async function giveIntroCredit(client: Sql, answer: IntroAnswer, ask: IntroAsk, to: Enrolled): Promise<IntroResult> {
  const db = client as unknown as Queryable;
  let place: IntroPlace = { takenBy: 'desk', crmCents: 0 };
  if (answer.code === 'given' && to.hasSchedule) {
    const cadence = (await client.query(`select billing_cadence from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`, [to.membershipId])).rows[0]?.billing_cadence;
    place = placeIntro({ startOn: await startOnAt(db, ask.locationId, to.firstPaymentOn), firstPaymentOn: to.firstPaymentOn, cadence: cadence ? String(cadence) : null, priceCents: ask.amountCents, creditCents: answer.creditCents });
  }
  await saveGiven(client, { answer, ask, place, ...to });
  return introResult(answer, place, ask.amountCents);
}

/** The caller's transaction rolls back when somebody else was first. */
async function saveGiven(client: Sql, input: Enrolled & { answer: IntroAnswer; ask: IntroAsk; place: IntroPlace }): Promise<void> {
  const { answer, ask } = input;
  if (answer.code !== 'given' || !answer.introOn) return;
  const db = client as unknown as Queryable;
  const [email] = await familyEmails(db, input.familyId, ask.guardianEmail);
  const row = (await client.query(
    `insert into intro_credits (brand, member_id, membership_id, location_id, first_key, last_key, birth_date, guardian_email, amount_cents, first_price_cents, taken_by,
                                first_payment_on, intro_on, known_from, booking_id, lead_id, request_id, recorded_by)
     select l.brand::text, $2, $3, l.id, $4, $5, $6::date, $7, $8, $9, $10, $11::date, $12::date, $13, $14, $15, $16, $17 from locations l where l.id = $1
     on conflict do nothing returning id::text as id`,
    [
      ask.locationId, input.memberId, input.membershipId, key(ask.child.first), key(ask.child.last), ask.child.birthDate, email || '', answer.creditCents, ask.amountCents, input.place.takenBy,
      input.firstPaymentOn, answer.introOn, answer.knownFrom, answer.bookingId, answer.leadId || ask.leadId, ask.requestId, input.by,
    ],
  )).rows[0];
  if (!row) throw introChanged();
  if (input.place.crmCents) await toLedger(client, { id: String(row.id), familyId: input.familyId, memberId: input.memberId, locationId: ask.locationId, amountCents: input.place.crmCents, by: input.by });
  if (answer.knownFrom === 'staff' && ask.leadId) {
    await client.query(
      `update leads set trial_on = coalesce(trial_on, $2::date) where id = $1 and lower(split_part(btrim(coalesce(nullif(btrim(first_name), ''), child_name, '')), ' ', 1)) = split_part($3, ' ', 1)`,
      [ask.leadId, answer.introOn, key(ask.child.first)],
    );
  }
}

/** The tuition credit itself, in the ledger every other credit is in. */
async function toLedger(client: Sql, row: { id: string; familyId: string; memberId: string; locationId: string; amountCents: number; by: string }): Promise<void> {
  const creditId = await insertCredit(client as never, {
    familyId: row.familyId, memberId: row.memberId, locationId: row.locationId, amountCents: row.amountCents, reason: 'promo', expiresOn: null,
    issuedBy: await staffId(client as never, row.by), actorEmail: row.by, note: INTRO_LABEL,
  });
  await client.query(`update intro_credits set credit_id = $2 where id = $1`, [row.id, creditId]);
}

/** Money the desk has to collect, and what carries over. */
export const afterIntro = (amountCents: number, creditCents: number) => ({ dueCents: Math.max(0, amountCents - creditCents), carryCents: Math.max(0, creditCents - amountCents) });

/**
 * What the desk took for this student's first payment: the price less the credit, the whole
 * price, or nothing we can tell. Brothers and sisters who enrolled the same day can be paid in one
 * sale under one name.
 */
async function deskTook(client: Sql, row: Record<string, any>): Promise<'less' | 'whole' | ''> {
  const family = (await client.query(
    `select s.amount_cents, coalesce((select i.amount_cents from intro_credits i where i.membership_id = f.id and i.undone_at is null), 0) as credit_cents
       from memberships f join imported_billing_schedules s on s.membership_id = f.id
      where f.family_id = $1 and f.id <> $2 and f.started_on = $3::date and s.location_id = $4`,
    [row.family_id, row.membership_id, row.since, row.bill_location || row.location_id],
  )).rows.map(other => Math.max(0, Number(other.amount_cents) - Number(other.credit_cents))).filter(cents => cents > 0);
  // One sale can name the membership on each of its lines. Each of those is a payment of its own.
  const paid = (await client.query(
    `select p.membership_id is not null as named, case when p.membership_id is null then p.member_id = $2 else p.membership_id = $3 end as mine,
            (sum(p.amount_cents) + coalesce((select sum(r.amount_cents) from manual_payments r
              where r.refund_of = p.payment_ref and r.kind = any($5::text[]) and r.membership_id is not distinct from p.membership_id), 0))::int as cents
       from manual_payments p
      where p.entry_type = 'payment' and p.status = 'paid' and p.kind = any($5::text[]) and p.source is distinct from 'recurring' and p.family_id = $1 and p.paid_on >= $4::date
      group by p.payment_ref, p.membership_id, p.member_id`,
    [row.family_id, row.member_id, row.membership_id, row.since, TUITION_KINDS],
  )).rows.map(payment => ({ named: payment.named === true, mine: payment.mine === true, cents: Number(payment.cents) }));
  const price = Number(row.first_price_cents);
  const less = price - Math.min(price, Number(row.amount_cents));
  const own = paid.filter(payment => payment.mine).map(payment => payment.cents);
  const all = own.reduce((sum, cents) => sum + cents, 0);
  if (less > 0 && (own.includes(less) || all === less || paid.some(({ named, cents }) => !named && billsTogether(cents, [less], family, need => need).length))) return 'less';
  return all >= price ? 'whole' : '';
}

/** The same question about payments GymDesk took from this student since they enrolled. */
async function gymdeskTook(client: Sql, row: Record<string, any>): Promise<'less' | 'whole' | ''> {
  const price = Number(row.first_price_cents);
  const less = price - Math.min(price, Number(row.amount_cents));
  const paid = (await client.query(
    `select ${importedCentsSql('ip')}::int as cents from imported_payments ip where ip.member_id = $1 and ip.paid_on >= $2::date and ${importedCoversSql('ip')}`,
    [row.member_id, row.since],
  )).rows.map(payment => Number(payment.cents));
  return less > 0 && paid.includes(less) ? 'less' : paid.some(cents => cents >= price) ? 'whole' : '';
}

/** What staff already collected for the first payment, at the desk or in GymDesk. */
const firstTook = async (client: Sql, row: Record<string, any>) => await deskTook(client, row) || await gymdeskTook(client, row);

const INTRO_ROW = `select i.id::text as id, i.member_id::text as member_id, i.membership_id::text as membership_id, m.family_id::text as family_id, i.location_id, i.amount_cents, i.first_price_cents,
        i.taken_by, i.first_payment_on::text as first_on, to_char(i.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as since,
        i.credit_id::text as credit_id, c.amount_cents as credit_cents, c.remaining_cents, c.voided,
        i.intro_on::text as intro_on, i.undone_at is not null as undone, i.undone_reason,
        b.location_id as bill_location, b.cadence, b.amount_cents as bill_cents, b.due_on
   from intro_credits i join members m on m.id = i.member_id left join tuition_credits c on c.id = i.credit_id left join ${INTRO_BILL} b on true`;

const undo = (client: Sql, id: string, by: string, reason: string) =>
  client.query(`update intro_credits set undone_at = now(), undone_by = $2, undone_reason = $3 where id = $1`, [id, by.slice(0, 120), reason]);

/** What staff were told to take off by hand. The rest of the credit is in the ledger. */
const handCents = (row: Record<string, any>) => Number(row.amount_cents) - (row.credit_id ? Number(row.credit_cents) : 0);

/**
 * A membership ended. A student with no other membership in the credit's brand keeps none of the
 * credit that is left. What a bill already used stays used, and so does what came off a first
 * payment the desk took before its bill was closed. Answers how much staff have to take back out
 * of GymDesk themselves.
 */
export async function dropIntroCredit(client: Sql, input: { membershipId: string; endsOn: string; by: string }): Promise<{ deskCents: number }> {
  const rows = (await client.query(
    `${INTRO_ROW}
      where i.undone_at is null and i.member_id in (select member_id from membership_members where membership_id = $1)
        and not exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id join locations l on l.id = ms.location_id
                         where mm.member_id = i.member_id and ms.id <> $1 and ms.status::text in ${LIVE} and l.brand::text = i.brand)
      order by i.id for update of i`,
    [input.membershipId],
  )).rows;
  let deskCents = 0;
  for (const row of rows) {
    const amount = Number(row.amount_cents);
    const unused = row.taken_by === 'desk' ? input.endsOn <= String(row.first_on) : !!row.credit_id && row.voided !== true && Number(row.remaining_cents) === amount;
    // The desk took the price less the credit, so the credit was worth that much to them.
    const took = unused && await deskTook(client, row) === 'less';
    if (took && row.taken_by === 'crm') await useOnFirst(client, row, Math.min(amount, Number(row.first_price_cents)), input);
    if (unused && !took && row.taken_by === 'desk') deskCents += handCents(row);
    if (row.credit_id) await voidCredit(client, { creditId: String(row.credit_id), by: input.by, reason: 'Enrollment canceled' });
    if (unused && !took) await undo(client, String(row.id), input.by, 'Enrollment canceled');
  }
  return { deskCents };
}

/** Is the credit staff take off by hand still to come? Not once its payment was taken or its bill was closed. */
const handOpen = async (client: Sql, row: Record<string, any>): Promise<boolean> =>
  !(row.due_on && String(row.due_on) > String(row.first_on)) && await firstTook(client, row) !== 'less';

/**
 * Staff take back a credit the desk or GymDesk was going to take off, before it is used. What
 * waited in the ledger for a later payment goes too. The student still counts as having had it, so
 * it is never given again. Null when there is no such credit. deskCents is what staff may have set
 * up in GymDesk.
 */
export async function cancelIntroCredit(client: Sql, input: { id: string; by: string; reason: string; sees: (locationId: string) => boolean }): Promise<{ canceledCents: number; deskCents: number; familyId: string } | null> {
  const row = (await client.query(`${INTRO_ROW} where i.id = $1 and i.taken_by = 'desk' for update of i`, [input.id])).rows[0];
  const locationId = String(row?.bill_location || row?.location_id || '');
  if (!row || !input.sees(locationId)) return null;
  if (row.undone === true) throw new CrmError(409, 'already_canceled', 'That credit was already canceled.');
  if (!await handOpen(client, row)) {
    throw new CrmError(409, 'already_used', `The first payment was already taken with this credit off it, so it is used. Nothing was changed. To take it back, collect ${introDollars(Math.min(handCents(row), Number(row.first_price_cents)))} from the family.`);
  }
  if (row.credit_id) await voidCredit(client, { creditId: String(row.credit_id), by: input.by, reason: input.reason });
  await undo(client, String(row.id), input.by, input.reason);
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'intro_credit_canceled', 'intro_credit', $2, $3, $4::jsonb)`,
    [input.by, row.id, locationId, JSON.stringify({ amountCents: Number(row.amount_cents), reason: input.reason, memberId: row.member_id, membershipId: row.membership_id })],
  );
  return { canceledCents: Number(row.amount_cents), deskCents: handCents(row), familyId: String(row.family_id) };
}

/** Record the credit as used on the first bill, which nobody will close any more. */
async function useOnFirst(client: Sql, row: Record<string, any>, cents: number, input: { endsOn: string; by: string }): Promise<void> {
  const bill = (await client.query(`select id::text as id, location_id from imported_billing_schedules where membership_id = $1 order by schedule_status = 'active' desc, id limit 1`, [row.membership_id])).rows[0];
  if (!bill) return;
  const creditId = String(row.credit_id);
  await settleCredits(client, {
    scheduleId: String(bill.id), dueOn: String(row.first_on), familyId: String(row.family_id), memberIds: [String(row.member_id)], locationId: String(bill.location_id), graceDays: 0,
    creditCents: cents, creditUses: [{ creditId, cents }], creditsSeen: [creditId],
  }, { on: input.endsOn, by: input.by, note: 'The desk took the first payment less the credit.' });
}

/**
 * Who takes the credit off this student's first payment now, and how much of it is in the ledger.
 * What was used, or canceled by staff, stays as it is. Safe to repeat. True when it changed.
 */
async function placeRow(client: Sql, row: Record<string, any>, input: { startOn: string | null; by: string; why: string }): Promise<boolean> {
  const has = row.credit_id ? Number(row.credit_cents) : 0;
  if (!row.cadence || !row.due_on || (row.credit_id && (row.voided === true || Number(row.remaining_cents) !== has))) return false;
  const passed = String(row.due_on) > String(row.first_on);
  // Nobody used it on the first bill, so it waits in the ledger for the next one.
  const waits = passed && row.taken_by === 'crm' && Number(row.bill_cents) > 0;
  const firstOn = String(waits ? row.due_on : row.first_on);
  const price = Number(waits ? row.bill_cents : row.first_price_cents);
  // Staff already took it off the first payment. An earlier start date never gives that part again.
  const startOn = input.startOn && passed && !waits && input.startOn <= firstOn ? addDays(firstOn, 1) : input.startOn;
  const place = placeIntro({ startOn, firstPaymentOn: firstOn, cadence: String(row.cadence), priceCents: price, creditCents: Number(row.amount_cents) });
  if (place.takenBy === row.taken_by && place.crmCents === has) return false;
  // They already paid the whole price, so the credit still waits for a payment here.
  if (!waits && place.crmCents < has && await deskTook(client, row) === 'whole') return false;
  if (row.credit_id) await voidCredit(client, { creditId: String(row.credit_id), by: input.by, reason: input.why });
  await client.query(`update intro_credits set credit_id = null, taken_by = $2, first_payment_on = $3::date, first_price_cents = $4 where id = $1`, [row.id, place.takenBy, firstOn, price]);
  if (place.crmCents) {
    await toLedger(client, { id: String(row.id), familyId: String(row.family_id), memberId: String(row.member_id), locationId: String(row.bill_location), amountCents: place.crmCents, by: input.by });
  }
  return true;
}

/** The owner set, moved, or cleared the day the CRM starts billing a school, so who takes the credit off can be somebody else now. Answers how many changed. */
export async function placeIntroCredits(client: Sql, input: { merchantId: string; startOn: string | null; by: string }): Promise<number> {
  const rows = (await client.query(
    `${INTRO_ROW}
      where i.undone_at is null and coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = b.location_id), b.location_id) = $1
      order by i.id for update of i`,
    [input.merchantId],
  )).rows;
  let moved = 0;
  for (const row of rows) if (await placeRow(client, row, { ...input, why: 'The day billing starts here was changed' })) moved += 1;
  return moved;
}

const introRowsOf = async (client: Sql, membershipId: string) =>
  (await client.query(`${INTRO_ROW} where i.undone_at is null and b.membership_id = $1 order by i.id for update of i`, [membershipId])).rows;

/** The first bill was moved to another day and nobody paid it, so the credit goes along: a hold, a new billing day, or a skipped month. */
export async function moveIntroCredit(client: Sql, input: { membershipId: string; from: string; to: string; by?: string; on?: string }): Promise<void> {
  for (const row of await introRowsOf(client, input.membershipId)) {
    if (String(row.first_on) !== input.from || input.from === input.to) continue;
    // Staff took that payment and its day has passed, so the credit was used with it.
    if (input.from < (input.on || chicagoToday()) && await firstTook(client, row)) continue;
    await client.query(`update intro_credits set first_payment_on = $2::date where id = $1`, [row.id, input.to]);
    await placeHere(client, { ...row, first_on: input.to }, input.by, 'The first payment was moved');
  }
}

/** The membership moved to another school, or its price changed. An unpaid first bill has the new price, and the new school collects it. */
export async function followIntroCredit(client: Sql, input: { membershipId: string; by?: string }): Promise<void> {
  for (const row of await introRowsOf(client, input.membershipId)) {
    const cents = Number(row.bill_cents);
    if (row.due_on === row.first_on && cents > 0 && cents !== Number(row.first_price_cents) && !await firstTook(client, row)) {
      await client.query(`update intro_credits set first_price_cents = $2 where id = $1`, [row.id, cents]);
      row.first_price_cents = cents;
    }
    await placeHere(client, row, input.by, 'The membership was changed');
  }
}

async function placeHere(client: Sql, row: Record<string, any>, by: string | undefined, why: string): Promise<void> {
  await placeRow(client, row, { startOn: await startOnAt(client as unknown as Queryable, String(row.bill_location), String(row.first_on)), by: by || 'system', why });
}

export type IntroGiven = {
  id: string; on: string; introOn: string; amountCents: number; takenBy: 'crm' | 'desk';
  /** The part that is a tuition credit here. */
  crmCents: number;
  locationId: string; undone: boolean; undoneReason: string;
  /** Staff take it off by hand and it is not used yet. One in the ledger is canceled there. */
  canCancel: boolean;
};

/** The student's own row, for the profile. Null when they never had it. `locationId` is the school that bills them now. */
export async function introGivenTo(db: Queryable, memberId: string): Promise<IntroGiven | null> {
  const client = db as unknown as Sql;
  const row = (await client.query(`${INTRO_ROW} where i.member_id = $1 order by i.created_at desc limit 1`, [memberId])).rows[0];
  return row ? {
    id: String(row.id), on: String(row.since), introOn: asDay(row.intro_on)!, amountCents: Number(row.amount_cents), takenBy: row.taken_by === 'crm' ? 'crm' : 'desk', crmCents: Number(row.credit_cents) || 0,
    locationId: String(row.bill_location || row.location_id), undone: row.undone === true, undoneReason: String(row.undone_reason || ''),
    canCancel: row.undone !== true && row.taken_by === 'desk' && await handOpen(client, row),
  } : null;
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
