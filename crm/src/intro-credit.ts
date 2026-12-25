/**
 * Same-day intro credit: money off tuition when a new student enrolls the same day as their
 * intro class. Every enrollment asks introCredit(), so they all give the same answer.
 *
 *   introCredit       decides, and says why in words. Reads only.
 *   giveIntroCredit   records it, inside the enrollment's own transaction.
 *   dropIntroCredit   the membership ended: cancels what was not used.
 *   introCreditsToLedger   the school's billing start date was set after they enrolled.
 *
 * One row in intro_credits per student and brand, ever. When the CRM collects the first payment
 * the money is an ordinary tuition credit. When GymDesk or the desk collects it, there is no
 * tuition credit, only the row, because staff take it off themselves.
 */
import type { Actor } from './auth.ts';
import { loadSchoolBilling, merchantAccountId } from './billing-plan.ts';
import { asDay, chicagoToday, dayLabel } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { insertCredit, staffId } from './rollover-routes.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { assertSettingsAccess } from './staff-access.ts';
import { INTRO_LABEL, voidCredit } from './tuition-credits.ts';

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
const TRIAL_PLAN = /\btrial\b/i;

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
async function familyEmails(db: Queryable, familyId: string | null, email: string): Promise<string[]> {
  const rows = familyId ? (await db.query(
    `select g.email, g.email_2, g.secondary_email from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1`, [familyId],
  )).rows : [];
  return [...new Set([key(email), ...rows.flatMap(row => [key(row.email), key(row.email_2), key(row.secondary_email)])])]
    .filter(value => value.includes('@') && !value.endsWith('@placeholder.invalid'));
}

/** Has this student, under any record we can match, had a real membership with this brand? A trial is not one. */
async function memberBefore(db: Queryable, ask: IntroAsk, brand: string, emails: string[]): Promise<boolean> {
  const { child } = ask;
  return (await db.query(
    `select exists (
       select 1 from members m
         join locations ml on ml.id = m.location_id
         join membership_members mm on mm.member_id = m.id
         join memberships ms on ms.id = mm.membership_id
         join locations l on l.id = ms.location_id
         left join plans p on p.id = ms.plan_id
        where l.brand::text = $1 and ms.status::text <> 'trial' and coalesce(p.name, '') !~* '\\mtrial\\M'
          and (m.id = $2::uuid
            or (lower(btrim(m.first_name)) = $4 and (m.birth_date is null or $6::date is null or m.birth_date = $6::date)
                and (m.family_id = $3::uuid or m.family_id in (
                      select gf.family_id from guardian_families gf join guardians g on g.id = gf.guardian_id
                       where lower(g.email) = any($7::text[]) or lower(g.email_2) = any($7::text[]) or lower(g.secondary_email) = any($7::text[]))))
            or (lower(btrim(m.first_name)) = $4 and lower(btrim(m.last_name)) = $5 and m.birth_date = $6::date)))
       or exists (
       select 1 from imported_former_members f join locations l on l.id = f.location_id
        where l.brand::text = $1 and lower(btrim(f.email)) = any($7::text[]) and lower(btrim(f.first_name)) = $4
          and btrim(f.plan_name) <> '' and f.plan_name !~* '\\m(trial|intro|free)\\M') as before`,
    [brand, ask.memberId, ask.familyId, key(child.first), key(child.last), child.birthDate, emails],
  )).rows[0].before === true;
}

type Given = { on: string; undone: boolean };

/** The credit this student already had, under any record we can match. */
async function alreadyGiven(db: Queryable, ask: IntroAsk, brand: string, emails: string[]): Promise<Given | null> {
  const row = (await db.query(
    `select to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as on_day, undone_at is not null as undone
       from intro_credits
      where brand = $1 and (member_id = $2::uuid or (guardian_email = any($3::text[]) and first_key = $4)
         or (first_key = $4 and last_key = $5 and birth_date = $6::date))
      order by created_at limit 1`,
    [brand, ask.memberId, emails, key(ask.child.first), key(ask.child.last), ask.child.birthDate],
  )).rows[0];
  return row ? { on: String(row.on_day), undone: row.undone === true } : null;
}

type IntroRecord = { day: string; happened: boolean; from: 'booking' | 'check_in' | 'lead'; bookingId: string | null; leadId: string | null; hint: string };

const clock = (at: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(at).replace(/\u202f/g, ' ');

/**
 * What the CRM knows about this student's intro class. A booked class that has started counts
 * as taken: nobody marks a free trial as here, and one that is marked not here is not 'booked'
 * any more. A lead that names another child says nothing about this one.
 */
async function introRecords(db: Queryable, ask: IntroAsk, brand: string, emails: string[]): Promise<{ rows: IntroRecord[]; missed: string[] }> {
  const rows = (await db.query(
    `with mine as (
       select l.id, l.trial_on, l.pipeline_status
         from leads l join locations s on s.id = l.location_id
         cross join lateral (select lower(btrim(coalesce(l.first_name, ''))) as first, lower(btrim(coalesce(l.child_name, ''))) as whole) n
        where s.brand::text = $1
          and (l.converted_member_id = $2::uuid
            or ((l.id = $3::uuid or lower(btrim(l.email)) = any($4::text[]))
                and (n.first = $5 or n.whole = $5 or left(n.whole, length($5) + 1) = $5 || ' '
                  or (l.id = $3::uuid and n.first = '' and n.whole = ''))))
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
    [brand, ask.memberId, ask.leadId, emails, key(ask.child.first), ask.attended === true],
  )).rows;
  const out: IntroRecord[] = [];
  const missed: string[] = [];
  for (const row of rows) {
    const from = row.from_kind as IntroRecord['from'];
    const at = row.starts_at ? new Date(row.starts_at as string) : null;
    const day = String(row.day);
    if (row.status === 'released' || row.status === 'no_show') { missed.push(day); continue; }
    const happened = row.status === 'here' || (!!at && at.getTime() <= ask.now.getTime());
    const hint = happened ? '' : at ? `They are booked for ${clock(at)}` : 'Their lead says the trial is';
    out.push({ day, happened, from, bookingId: row.booking_id ? String(row.booking_id) : null, leadId: row.lead_id ? String(row.lead_id) : null, hint });
  }
  return { rows: out, missed };
}

/** Today, and every day the family sent this request. */
async function daysThatCount(db: Queryable, ask: IntroAsk, today: string): Promise<string[]> {
  if (!ask.requestId) return [today];
  const row = (await db.query(
    `select (select array_agg(d::text) from unnest(sent_days) d) as sent, to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as first_day
       from enrollment_requests where id = $1 and location_id = $2`,
    [ask.requestId, ask.locationId],
  )).rows[0];
  if (!row) return [today];
  const sent = (Array.isArray(row.sent) ? row.sent.map(String) : []).concat(String(row.first_day));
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
  if (ask.amountCents <= 0 || TRIAL_PLAN.test(ask.planName)) return answer('free');

  // Nothing can be looked up for a student with no name yet.
  if (!name) return answer('ask', 'Enter the student’s name to see if the same-day intro credit applies.');

  const brand = String((await db.query(`select brand::text as brand from locations where id = $1`, [ask.locationId])).rows[0]?.brand || '');
  const emails = await familyEmails(db, ask.familyId, ask.guardianEmail);
  const had = await alreadyGiven(db, ask, brand, emails);
  // The credit is the reason worth saying when both are true, because it names the day.
  if (had) return answer('already_given', `No intro credit: ${name} already had it on ${dayLabel(had.on)}.${had.undone ? ' It was canceled with that enrollment.' : ''}`);
  if (await memberBefore(db, ask, brand, emails)) return answer('not_first', `No intro credit: ${name} had a membership before.`);

  const today = chicagoToday(ask.now);
  const days = await daysThatCount(db, ask, today);
  const { rows, missed } = await introRecords(db, ask, brand, emails);
  const off = `${introDollars(setting.amountCents)} off`;
  const given = (day: string, more: Partial<IntroAnswer>) => answer('given',
    day === today ? `Intro class today: ${off}.` : `Intro class ${dayLabel(day)}, the day they asked to join: ${off}.`,
    { creditCents: setting.amountCents, introOn: day, ...more });

  // The first class that happened is the intro class. A second free class does not renew the offer.
  const first = rows.find(row => row.happened);
  if (first && days.includes(first.day)) return given(first.day, { knownFrom: first.from, bookingId: first.bookingId, leadId: first.leadId });
  const planned = rows.filter(row => !row.happened);
  const other = first?.day || (planned.length && !planned.some(row => days.includes(row.day)) ? planned[planned.length - 1].day : '');
  if (other) return answer('other_day', `No intro credit: our records show ${name}’s intro class on ${dayLabel(other)}.`, { introOn: other });

  if (ask.who === 'parent') return answer('parent_maybe', introMaybe(setting.amountCents));
  const question = days.length > 1 ? `Was ${name}’s intro class the day they asked to join, or today?` : `Was ${name}’s intro class today?`;
  if (ask.answer === 'no') return answer('said_no', 'No intro credit: the intro class was not today.', { question, days });
  if (ask.answer === null) {
    const near = planned.find(row => days.includes(row.day));
    const when = (day: string) => (day === today ? 'today' : `on ${dayLabel(day)}`);
    const gone = missed.find(day => days.includes(day));
    const hint = near ? `${near.hint} ${when(near.day)}.` : gone ? `They were booked ${when(gone)} but not marked here.` : '';
    return answer('ask', question, { question, days, hint });
  }
  if (!days.includes(ask.answer)) throw new CrmError(400, 'bad_intro_day', `Answer the intro class question for ${name} again. Nothing was saved.`);
  return given(ask.answer, { knownFrom: 'staff', question, days });
}

/**
 * The same decision for an enrollment that is being saved. Staff have to answer when nothing on
 * file does, or a promised credit would be lost without anyone noticing. `quotedCents` is the
 * credit that was on the screen.
 */
export async function decideIntro(client: Sql, ask: IntroAsk, quotedCents: number | null = null): Promise<IntroAnswer> {
  const answer = await introCredit(client as unknown as Queryable, ask);
  if (ask.who === 'staff') assertIntroAnswered(answer, ask.child.first);
  if (quotedCents !== null && quotedCents !== answer.creditCents) throw introChanged();
  return answer;
}

function assertIntroAnswered(answer: IntroAnswer, name: string): void {
  if (answer.code === 'ask') {
    throw new CrmError(400, 'intro_answer_needed', `Was ${name.trim()}’s intro class today? Pick Yes or No. If you do not see the question, refresh the page. Nothing was saved.`);
  }
}

const introChanged = () => new CrmError(409, 'intro_credit_changed', 'The same-day intro credit changed since you looked. Nothing was saved. Check it and try again.');

/** Who collects the first payment: the CRM from the school's billing start date on, and GymDesk or the desk before it. */
export async function introTakenBy(db: Queryable, input: { locationId: string; firstPaymentOn: string; hasSchedule: boolean }): Promise<'crm' | 'desk'> {
  if (!input.hasSchedule) return 'desk';
  const startOn = (await loadSchoolBilling(db, input.firstPaymentOn)).get(merchantAccountId(input.locationId, null))?.startOn;
  return startOn && input.firstPaymentOn >= startOn ? 'crm' : 'desk';
}

export type IntroResult = {
  introCredit?: { code: IntroCode; words: string; creditCents: number; takenBy: 'crm' | 'desk' };
  /** What the first payment comes to after the intro credit. */
  dueCents?: number;
  /** What is left of the credit for the payment after that. */
  carryCents?: number;
};

/** What an enrollment answers about the credit. Nothing at all where the offer cannot apply. */
export function introResult(answer: IntroAnswer, takenBy: 'crm' | 'desk', amountCents: number): IntroResult {
  if (answer.code === 'off' || answer.code === 'free') return {};
  return { introCredit: { code: answer.code, words: answer.words, creditCents: answer.creditCents, takenBy }, ...afterIntro(amountCents, answer.creditCents) };
}

type Enrolled = { memberId: string; familyId: string; membershipId: string; firstPaymentOn: string; hasSchedule: boolean; by: string };

/** Save the credit after the membership and its billing are saved. Nothing is saved unless the answer is 'given'. */
export async function giveIntroCredit(client: Sql, answer: IntroAnswer, ask: IntroAsk, to: Enrolled): Promise<IntroResult> {
  const takenBy = answer.code === 'given'
    ? await introTakenBy(client as unknown as Queryable, { locationId: ask.locationId, firstPaymentOn: to.firstPaymentOn, hasSchedule: to.hasSchedule }) : 'desk';
  await saveGiven(client, { answer, ask, takenBy, ...to });
  return introResult(answer, takenBy, ask.amountCents);
}

/** The caller's transaction rolls back when somebody else was first. */
async function saveGiven(client: Sql, input: Enrolled & { answer: IntroAnswer; ask: IntroAsk; takenBy: 'crm' | 'desk' }): Promise<void> {
  const { answer, ask } = input;
  if (answer.code !== 'given' || !answer.introOn) return;
  const db = client as unknown as Queryable;
  const [email] = await familyEmails(db, input.familyId, ask.guardianEmail);
  const row = (await client.query(
    `insert into intro_credits (brand, member_id, membership_id, location_id, first_key, last_key, birth_date, guardian_email, amount_cents, taken_by,
                                first_payment_on, intro_on, known_from, booking_id, lead_id, request_id, recorded_by)
     select l.brand::text, $2, $3, l.id, $4, $5, $6::date, $7, $8, $9, $10::date, $11::date, $12, $13, $14, $15, $16 from locations l where l.id = $1
     on conflict do nothing returning id::text as id`,
    [
      ask.locationId, input.memberId, input.membershipId, key(ask.child.first), key(ask.child.last), ask.child.birthDate, email || '', answer.creditCents, input.takenBy,
      input.firstPaymentOn, answer.introOn, answer.knownFrom, answer.bookingId, answer.leadId || ask.leadId, ask.requestId, input.by,
    ],
  )).rows[0];
  if (!row) throw introChanged();
  if (input.takenBy === 'crm') await toLedger(client, { id: String(row.id), familyId: input.familyId, memberId: input.memberId, locationId: ask.locationId, amountCents: answer.creditCents, by: input.by });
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
  await client.query(`update intro_credits set credit_id = $2, taken_by = 'crm' where id = $1`, [row.id, creditId]);
}

/** Money the desk has to collect, and what carries over. */
export const afterIntro = (amountCents: number, creditCents: number) => ({ dueCents: Math.max(0, amountCents - creditCents), carryCents: Math.max(0, creditCents - amountCents) });

/**
 * A membership ended. A student with no other membership in the brand keeps none of the credit
 * that is left. What a bill already used stays used. Answers how much staff have to take back
 * out of GymDesk themselves.
 */
export async function dropIntroCredit(client: Sql, input: { membershipId: string; endsOn: string; by: string }): Promise<{ deskCents: number }> {
  const rows = (await client.query(
    `select i.id::text as id, i.credit_id::text as credit_id, i.taken_by, i.amount_cents, i.first_payment_on::text as first_on, c.remaining_cents, c.voided
       from intro_credits i
       left join tuition_credits c on c.id = i.credit_id
      where i.undone_at is null and i.member_id in (select member_id from membership_members where membership_id = $1)
        and i.brand = (select l.brand::text from memberships ms join locations l on l.id = ms.location_id where ms.id = $1)
        and not exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id join locations l on l.id = ms.location_id
                         where mm.member_id = i.member_id and ms.id <> $1 and ms.status::text in ${LIVE} and l.brand::text = i.brand)
      order by i.id for update of i`,
    [input.membershipId],
  )).rows;
  let deskCents = 0;
  for (const row of rows) {
    const amount = Number(row.amount_cents);
    let undone = false;
    if (row.taken_by === 'desk') {
      undone = input.endsOn <= String(row.first_on);
      if (undone) deskCents += amount;
    } else if (row.credit_id) {
      undone = row.voided !== true && Number(row.remaining_cents) === amount;
      await voidCredit(client, { creditId: String(row.credit_id), by: input.by, reason: 'Enrollment canceled' });
    }
    if (undone) await client.query(`update intro_credits set undone_at = now() where id = $1`, [row.id]);
  }
  return { deskCents };
}

/**
 * The owner set the day the CRM starts billing a school. A first payment on or after that day was
 * going to be taken by the desk and now is not, so its credit goes in the ledger. Safe to repeat.
 */
export async function introCreditsToLedger(client: Sql, input: { merchantId: string; startOn: string; today: string; by: string }): Promise<number> {
  const rows = (await client.query(
    `select i.id::text as id, i.member_id::text as member_id, m.family_id::text as family_id, i.location_id, i.amount_cents
       from intro_credits i join members m on m.id = i.member_id
      where i.taken_by = 'desk' and i.undone_at is null and i.first_payment_on >= $2::date and i.first_payment_on > $3::date
        and coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = i.location_id), i.location_id) = $1
        and exists (select 1 from membership_members mm join imported_billing_schedules s on s.membership_id = mm.membership_id
                     where mm.member_id = i.member_id and s.schedule_status in ('active', 'paused') and s.location_id = i.location_id)
      order by i.id for update of i`,
    [input.merchantId, input.startOn, input.today],
  )).rows;
  for (const row of rows) {
    await toLedger(client, { id: String(row.id), familyId: String(row.family_id), memberId: String(row.member_id), locationId: String(row.location_id), amountCents: Number(row.amount_cents), by: input.by });
  }
  return rows.length;
}

export type IntroGiven = { on: string; introOn: string; amountCents: number; takenBy: 'crm' | 'desk'; locationId: string; undone: boolean };

/** The student's own row, for the profile. Null when they never had it. */
export async function introGivenTo(db: Queryable, memberId: string): Promise<IntroGiven | null> {
  const row = (await db.query(
    `select to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as on_day, intro_on::text as intro_on, amount_cents, taken_by, location_id, undone_at is not null as undone
       from intro_credits where member_id = $1 order by created_at desc limit 1`, [memberId],
  )).rows[0];
  return row ? {
    on: String(row.on_day), introOn: asDay(row.intro_on)!, amountCents: Number(row.amount_cents), takenBy: row.taken_by === 'crm' ? 'crm' : 'desk',
    locationId: String(row.location_id), undone: row.undone === true,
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
