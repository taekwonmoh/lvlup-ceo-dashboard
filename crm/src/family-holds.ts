/**
 * Holds that families place themselves, and what staff see of them.
 *
 *   GET  /v1/me/holds                    each student: can they go on hold, and the holds they have
 *   POST /v1/me/holds/preview            what a hold would do. Saves nothing
 *   POST /v1/me/holds                    place it
 *   POST /v1/me/holds/:id/withdraw       take it back before its first day
 *   GET  /v1/family-holds                staff: by school or by student
 *   POST /v1/family-holds/:id/gymdesk    staff: tick "frozen in GymDesk", or untick it
 *   POST /v1/family-holds/:id/change     staff: another return date, or cancel the hold
 *
 * A parent places holds for their own household, an adult member for themselves. A child's own
 * login and a staff "View as family" cannot. The rules come from Settings, Memberships, and the
 * whole thing is off at a school until staff turn it on there.
 *
 * The hold uses the same rows and the same date math as one staff place. It is always the kind
 * that moves the next payment, the paid-through date, and the end date by its own length, so
 * nobody pays for time on hold and the price stays what it was. Placing one never charges.
 * No route here, or anywhere else, lets a family cancel a membership. They email the school.
 * Go Ninja has no family holds: see go-ninja.ts.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { schoolsCharging } from './billing-next-run.ts';
import { advanceBillDate, cadenceOf, dueDateOf, planBillingRun, scheduledCents, type PlanLine } from './billing-plan.ts';
import { beforeFamilyHoldChange, dayPickedByStaff, lockHolds, longDay, refreshHoldDate } from './billing-schedule.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { referralsAfterChange } from './family-referrals.ts';
import { GO_NINJA_SQL, goNinjaVisitSql, inGoNinjaSql, isGoNinja, lvlupSchoolSql, refuseGoNinja } from './go-ninja.ts';
import { addDays, addMonths, inclusiveDays } from './hold-proration.ts';
import { assertFamilyRate } from './member-payment-methods.ts';
import { removeWindowBookings } from './membership-lifecycle.ts';
import { schoolName } from './payment-followup.ts';
import { payerOf, payersOf, type PayerScope } from './payer-scope.ts';
import type { Queryable } from './payment-link.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { noticePolicyFromEnv, type HoldCancelEnv } from './scheduled-cancel.ts';
import { cancelNoticeDays, FAMILY_HOLD_DEFAULTS, savedSettings } from './school-settings-read.ts';
import { isPrivateLessonRow } from './private-lessons.ts';
import { NOT_OWED } from './tuition-credit-routes.ts';
import { creditFits, loadLots } from './tuition-credits.ts';
import { familyContactEmail } from './school-senders.ts';
import { canSeeFamilyHolds, platformRoleOf } from './scope.ts';

type Result = { status: number; body: unknown };
type Env = ChargeEnv & HoldCancelEnv;

/** One testing cycle. */
export const TESTING_CYCLE_DAYS = 70;
/** Days back in class between two holds, so a December hold and a January hold are not one long one. */
export const DAYS_BETWEEN_HOLDS = 30;
/** How far ahead a hold can be placed. */
const MOST_DAYS_AHEAD = 365;
const PREVIEWS_PER_HOUR = 60;
const CHANGES_PER_HOUR = 20;

export function isFamilyHoldPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'me' || parts[2] !== 'holds') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (parts.length === 4) return method === 'POST' && parts[3] === 'preview';
  return parts.length === 5 && method === 'POST' && parts[4] === 'withdraw';
}

export function isStaffFamilyHoldPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family-holds') return false;
  if (parts.length === 2) return method === 'GET';
  return parts.length === 4 && method === 'POST' && (parts[3] === 'gymdesk' || parts[3] === 'change');
}

const listed = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`);

// ---------------------------------------------------------------------------
// Rules, and who is asking.
// ---------------------------------------------------------------------------

export type HoldRules = { on: boolean; minMonths: number; maxDays: number; noticeDays: number; perYear: number; email: string | null; cancelNoticeDays: number };

async function rulesFor(db: Sql, env: Env, locationId: string): Promise<HoldRules> {
  const raw = await savedSettings(db, locationId, 'memberships');
  const saved = { ...FAMILY_HOLD_DEFAULTS, ...raw };
  return {
    on: saved.familyHolds === true && !isGoNinja(locationId),
    minMonths: saved.familyHoldMinMonths,
    maxDays: saved.familyHoldMaxDays,
    noticeDays: saved.familyHoldNoticeDays,
    perYear: saved.familyHoldsPerYear,
    email: familyContactEmail(env, locationId, raw),
    cancelNoticeDays: await cancelNoticeDays(db, locationId, noticePolicyFromEnv(env).noticeDays),
  };
}

function ageOn(birth: string, today: string): number {
  const years = Number(today.slice(0, 4)) - Number(birth.slice(0, 4));
  return today.slice(5) < birth.slice(5) ? years - 1 : years;
}

/** locationId is the LVLUP school. goNinja: they have a Go Ninja membership too, and none of this is about it. */
type Student = { id: string; firstName: string; name: string; familyId: string; locationId: string; status: string; goNinja: boolean };
/** What studentRow reads, from members m. */
const STUDENT_SQL = `m.id::text as id, m.first_name, m.last_name, m.family_id::text as family_id, m.location_id, m.status::text as status, ${lvlupSchoolSql('m')} as lvlup_school, ${inGoNinjaSql('m.id')} as go_ninja`;

const studentRow = (row: Record<string, any>): Student => ({
  id: String(row.id), firstName: String(row.first_name || ''), name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
  familyId: String(row.family_id), locationId: String(row.lvlup_school || row.location_id), status: String(row.status), goNinja: row.go_ninja === true,
});

/** What this login may do: a parent for the household, an adult member only for themselves. */
type Reach = { students: Student[]; /** Only in Go Ninja, so there is nothing here for them. */ onlyGoNinja: string[]; households: string[]; selfOnly: boolean; /** An adult member with no birth date on file: they only read. */ noBirthDate?: boolean };

/** Checked against the parent rows, not the token. */
async function reachOf(db: Queryable, actor: Actor, today: string): Promise<Reach> {
  let families: string[] = [];
  const load = async (where: string, value: unknown, seen?: string[] | null) => {
    const rows = (await db.query(
      `select ${STUDENT_SQL} from members m where ${where} and m.status::text not in ('cancelled', 'inactive') order by m.first_name, m.id`, [value],
    )).rows.filter(row => !seen || seen.includes(String(row.location_id)));
    return { students: rows.filter(row => row.lvlup_school).map(studentRow), onlyGoNinja: rows.filter(row => !row.lvlup_school).map(row => String(row.id)) };
  };
  if (actor.viewAs) families = actor.role === 'guardian' ? actor.familyIds : [];
  else if (actor.familyIds.length) {
    families = (await db.query(
      `select distinct gf.family_id::text as id from guardians g join guardian_families gf on gf.guardian_id = g.id
        where (lower(g.email) = lower($1) or lower(g.secondary_email) = lower($1)) and gf.family_id = any($2::uuid[])`,
      [actor.email, actor.familyIds],
    )).rows.map(row => String(row.id));
  }
  if (families.length) {
    return { ...await load('m.family_id = any($1::uuid[])', families, actor.viewAs?.locationIds), households: families, selfOnly: false };
  }
  if (actor.role === 'member' && actor.memberId) {
    const birth = asDay((await db.query(`select birth_date::text as birth_date from members where id = $1`, [actor.memberId])).rows[0]?.birth_date);
    if (!birth || ageOn(birth, today) >= 18) {
      const own = await load('m.id = $1', actor.memberId);
      // Without a birth date nobody can say this is not a child. They see who to email, and place nothing.
      return { ...own, households: own.students.map(row => row.familyId), selfOnly: true, noBirthDate: !birth };
    }
  }
  throw new CrmError(403, 'guardian_only', 'Only a parent or guardian, or an adult member, can put a membership on hold.');
}

// ---------------------------------------------------------------------------
// The memberships one hold covers.
// ---------------------------------------------------------------------------

type Schedule = {
  id: string; dueOn: string | null; cadence: string | null; anchorDay: number; owned: boolean; paidThrough: string | null;
  price: Parameters<typeof scheduledCents>[0];
};
type Membership = {
  id: string; status: string; locationId: string; familyId: string; plan: string; interval: string; endsOn: string | null; paidThrough: string | null; nextBillOn: string | null;
  manual: boolean; cancelOn: string | null; changeOn: string | null; anchorDay: number | null; schedules: Schedule[];
};
type Span = { startOn: string; endOn: string | null; hold: string | null };
type Group = { students: Student[]; memberships: Membership[]; spans: Map<string, Span[]> };

const dayOf = (date: string) => Number(date.slice(8, 10));

/**
 * The student, everybody they share a membership with, and all of their memberships. A shared
 * membership cannot be on hold for one of them only, so they go together. LVLUP memberships only.
 */
async function loadGroup(db: Sql, memberId: string): Promise<Group> {
  const students = (await db.query(
    `with recursive g(member_id) as (
       select $1::uuid
       union
       select o.member_id from g
         join membership_members mm on mm.member_id = g.member_id
         join memberships ms on ms.id = mm.membership_id and ms.status::text not in ('cancelled', 'superseded') and ms.location_id not in ${GO_NINJA_SQL}
         join membership_members o on o.membership_id = ms.id
         join members m on m.id = o.member_id and m.status::text not in ('cancelled', 'inactive')
     )
     select ${STUDENT_SQL}
       from g join members m on m.id = g.member_id order by m.id`,
    [memberId],
  )).rows.map(studentRow);
  const ids = students.map(row => row.id);
  const rows = (await db.query(
    `select ms.id::text as id, ms.status::text as status, ms.location_id, ms.family_id::text as family_id, ms.ends_on::text as ends_on, ms.paid_through_on::text as paid_through_on,
            ms.next_bill_on::text as next_bill_on, ms.manual_payment, ms.anchor_day, p.name as plan_name, p.interval::text as interval,
            (select min(sc.effective_on)::text from scheduled_cancellations sc where sc.membership_id = ms.id and sc.status = 'scheduled') as cancel_on,
            (select min(t.effective_on)::text from membership_transfers t where t.membership_id = ms.id and t.applied_at is null) as change_on
       from memberships ms join plans p on p.id = ms.plan_id
      where ms.status::text not in ('cancelled', 'superseded') and ms.location_id not in ${GO_NINJA_SQL}
        and exists (select 1 from membership_members mm where mm.membership_id = ms.id and mm.member_id = any($1::uuid[]))
      order by ms.id`,
    [ids],
  )).rows;
  const schedules = (await db.query(
    `select id::text as id, membership_id::text as membership_id, crm_next_bill_on::text as crm_next_bill_on, gymdesk_next_bill_on::text as gymdesk_next_bill_on,
            billing_cadence, crm_date_owned, paid_through_on::text as paid_through_on, amount_cents, discount_bps, rate_2027_cents, rate_effective_on::text as rate_effective_on
       from imported_billing_schedules where membership_id = any($1::uuid[]) and schedule_status = 'active' order by id`,
    [rows.map(row => row.id)],
  )).rows;
  const memberships = rows.map((row): Membership => ({
    id: String(row.id), status: String(row.status), locationId: String(row.location_id), familyId: String(row.family_id), plan: String(row.plan_name || 'Membership'),
    interval: String(row.interval || ''), endsOn: asDay(row.ends_on), paidThrough: asDay(row.paid_through_on), nextBillOn: asDay(row.next_bill_on), manual: row.manual_payment === true,
    cancelOn: asDay(row.cancel_on), changeOn: asDay(row.change_on),
    anchorDay: row.anchor_day == null ? null : Number(row.anchor_day),
    schedules: schedules.filter(item => item.membership_id === row.id).map((item): Schedule => {
      const imported = asDay(item.gymdesk_next_bill_on);
      const dueOn = dueDateOf({ crm_next_bill_on: asDay(item.crm_next_bill_on), gymdesk_next_bill_on: imported, crm_date_owned: item.crm_date_owned === true });
      return {
        id: String(item.id), dueOn, cadence: item.billing_cadence ? String(item.billing_cadence) : null, owned: item.crm_date_owned === true,
        anchorDay: Number(row.anchor_day ?? dayOf(imported || dueOn || '2000-01-01')), paidThrough: asDay(item.paid_through_on),
        price: { amountCents: Number(item.amount_cents) || 0, discountBps: Number(item.discount_bps) || 0, rate2027Cents: item.rate_2027_cents == null ? null : Number(item.rate_2027_cents), rateEffectiveOn: asDay(item.rate_effective_on) },
      };
    }),
  }));
  return { students, memberships, spans: await loadSpans(db, ids) };
}

/**
 * Every hold these students have had or have coming, on any LVLUP membership. A hold that was refused,
 * voided, or taken back before its first day never happened. Rows that overlap are one hold.
 */
async function loadSpans(db: Sql, memberIds: string[]): Promise<Map<string, Span[]>> {
  const rows = (await db.query(
    `select distinct mm.member_id::text as member_id, h.start_on::text as start_on,
            case when f.status = 'active' and not f.auto_resume then null else h.end_on::text end as end_on, h.family_hold_id::text as hold
       from holds h
       join membership_members mm on mm.membership_id = h.membership_id
       left join membership_freezes f on f.hold_id = h.id
      where mm.member_id = any($1::uuid[]) and h.status::text in ('approved', 'active', 'ended')
        and not exists (select 1 from memberships ms where ms.id = h.membership_id and ms.location_id in ${GO_NINJA_SQL})
        and not coalesce(f.status = 'cancelled' or (f.status = 'ended' and (f.updated_at at time zone 'America/Chicago')::date < h.start_on), false)
      order by 1, 2`,
    [memberIds],
  )).rows;
  const out = new Map<string, Span[]>(memberIds.map(id => [id, []]));
  for (const row of rows) {
    const mine = out.get(String(row.member_id))!;
    const last = mine.at(-1);
    const next: Span = { startOn: String(row.start_on), endOn: asDay(row.end_on), hold: row.hold ? String(row.hold) : null };
    if (last && (!last.endOn || last.endOn >= next.startOn)) {
      last.endOn = last.endOn && next.endOn ? [last.endOn, next.endOn].sort()[1] : null;
      last.hold ||= next.hold;
    } else mine.push(next);
  }
  return out;
}

// ---------------------------------------------------------------------------
// May this student go on hold, and when.
// ---------------------------------------------------------------------------

type Refusal = { code: string; message: string };
const emailUs = (rules: HoldRules) => (rules.email ? `Email us at ${rules.email}` : 'Email the school');

/** Reasons that have nothing to do with the dates. */
function whyNot(student: Student, group: Group, rules: HoldRules, reach: Reach): Refusal | null {
  const refuse = (code: string, message: string): Refusal => ({ code, message });
  const ask = emailUs(rules);
  if (!rules.on) return refuse('off', `${ask} to put this membership on hold.`);
  if (reach.noBirthDate) return refuse('age_unknown', `We do not have your date of birth, so you cannot put your membership on hold online yet. ${ask} and we can add it.`);
  if (!group.memberships.length) return refuse('no_membership', `${student.firstName} does not have a membership to put on hold.`);
  const outside = (row: { familyId: string }) => !reach.households.includes(row.familyId);
  if (group.students.some(outside) || group.memberships.some(outside) || (reach.selfOnly && group.students.length > 1)) {
    return refuse('shared_membership', `This membership is shared with ${reach.selfOnly ? 'someone else' : 'another household'}. ${ask} and we will set up the hold with you.`);
  }
  const onHold = group.students.find(row => row.status === 'hold');
  if (onHold || group.memberships.some(row => row.status === 'hold')) return refuse('on_hold', `${(onHold || student).firstName} is on hold now. ${ask} to change it.`);
  if (group.memberships.some(row => row.status === 'pending_cancel' || row.cancelOn)) return refuse('ending', `This membership is set to end. ${ask} with any change.`);
  if (group.students.some(row => row.status !== 'active') || group.memberships.some(row => !['active', 'past_due'].includes(row.status))) {
    return refuse('trial', `This membership has not fully started yet. ${ask} for a hold.`);
  }
  if (group.memberships.some(row => row.changeOn)) return refuse('change_waiting', `A change to this membership is already planned. ${ask} for a hold.`);
  return null;
}

const usedIn = (spans: Span[], year: string) => spans.filter(span => span.startOn.slice(0, 4) === year).length;
const tooClose = (span: Span, startOn: string, endOn: string) => startOn <= addDays(span.endOn!, DAYS_BETWEEN_HOLDS) && addDays(endOn, DAYS_BETWEEN_HOLDS) >= span.startOn;

/** The first day a hold could start. Null: not within a year. */
function earliestStart(group: Group, rules: HoldRules, today: string): string | null {
  const last = addDays(today, MOST_DAYS_AHEAD);
  const all = [...group.spans.values()];
  let day = addDays(today, rules.noticeDays);
  for (let step = 0; step < 24 && day <= last; step += 1) {
    const year = day.slice(0, 4);
    if (all.some(spans => usedIn(spans, year) >= rules.perYear)) { day = `${Number(year) + 1}-01-01`; continue; }
    const shortest = addDays(addMonths(day, rules.minMonths), -1);
    const near = all.flat().find(span => !span.endOn || tooClose(span, day, shortest));
    if (!near) return day;
    if (!near.endOn) return null;
    day = addDays(near.endOn, DAYS_BETWEEN_HOLDS + 1);
  }
  return null;
}

/** Reasons that come from the dates picked. */
function whyNotThen(group: Group, rules: HoldRules, dates: { startOn: string; endOn: string }, today: string): Refusal | null {
  const { startOn, endOn } = dates;
  const ask = emailUs(rules);
  const first = addDays(today, rules.noticeDays);
  if (startOn < first) return { code: 'too_soon', message: `A hold has to be placed at least ${rules.noticeDays} ${rules.noticeDays === 1 ? 'day' : 'days'} ahead. The first day you can pick is ${longDay(first)}.` };
  if (startOn > addDays(today, MOST_DAYS_AHEAD)) return { code: 'too_far', message: 'Pick a start date within the next 12 months.' };
  const shortest = addDays(addMonths(startOn, rules.minMonths), -1);
  if (endOn < shortest) return { code: 'too_short', message: `The shortest hold is ${rules.minMonths === 1 ? 'one month' : `${rules.minMonths} months`}. The first day back can be ${longDay(addDays(shortest, 1))} or later.` };
  const longest = addDays(startOn, rules.maxDays - 1);
  if (endOn > longest) return { code: 'too_long', message: `The longest hold is ${rules.maxDays % 7 ? `${rules.maxDays} days` : `${rules.maxDays / 7} weeks`}. The first day back can be ${longDay(addDays(longest, 1))} at the latest. ${ask} if you need longer.` };
  const year = startOn.slice(0, 4);
  for (const student of group.students) {
    const spans = group.spans.get(student.id) || [];
    const overlap = spans.find(span => span.startOn <= endOn && (!span.endOn || span.endOn >= startOn));
    if (overlap) return { code: 'overlap', message: `${student.firstName} already has a hold ${overlap.endOn ? `from ${longDay(overlap.startOn)} to ${longDay(overlap.endOn)}` : 'with no end date'}. ${ask} to change it.` };
    if (usedIn(spans, year) >= rules.perYear) {
      return { code: 'year_used', message: `${student.firstName} has already used ${rules.perYear === 1 ? 'the hold' : `all ${rules.perYear} holds`} for ${year}. ${ask} if you need another.` };
    }
    const near = spans.find(span => span.endOn && tooClose(span, startOn, endOn));
    if (near) return { code: 'too_close', message: `This is too close to ${student.firstName}’s other hold, ${longDay(near.startOn)} to ${longDay(near.endOn!)}. There have to be ${DAYS_BETWEEN_HOLDS} days in class between two holds. ${ask} if you need it sooner.` };
  }
  const ends = group.memberships.find(row => row.endsOn && row.endsOn < startOn);
  if (ends) return { code: 'ends_first', message: `This membership ends on ${longDay(ends.endsOn!)}, before the hold would start. ${ask} with any question.` };
  return null;
}

/** The dates asked for: a start, and one of "month", "cycle", or the first day back. */
function readDates(body: Record<string, unknown>, rules: HoldRules): { startOn: string; endOn: string } {
  const day = (value: unknown, what: string) => {
    const text = String(value ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || addDays(text, 0) !== text) throw new CrmError(400, 'bad_date', `Pick ${what}.`);
    return text;
  };
  const startOn = day(body.startOn, 'a start date');
  if (body.length === 'month') return { startOn, endOn: addDays(addMonths(startOn, 1), -1) };
  if (body.length === 'cycle') return { startOn, endOn: addDays(startOn, Math.min(TESTING_CYCLE_DAYS, rules.maxDays) - 1) };
  if (body.length != null && body.length !== 'date') throw new CrmError(400, 'bad_length', 'Pick how long the hold should be.');
  const returnOn = day(body.returnOn, 'the first day back');
  if (returnOn <= startOn) throw new CrmError(400, 'bad_date', 'The first day back has to be after the start date.');
  return { startOn, endOn: addDays(returnOn, -1) };
}

// ---------------------------------------------------------------------------
// Placing it.
// ---------------------------------------------------------------------------

/** An amount is null where two payers share the family and it is not this parent's to see. */
type Payment = { on: string; amountCents: number | null };
export type PlanEffect = {
  membershipId: string; plan: string;
  /** Bills due before the hold begins. They are charged as usual. */
  stillCharged: Payment[];
  /** The dates on which nothing is charged now. */
  notCharged: string[];
  next: (Payment & { priceCents: number | null; creditCents: number; payInPerson: boolean }) | null;
  /** A price change that was planned before the hold and falls between today and the next payment. */
  priceChange: { toCents: number; on: string } | null;
};
export type HoldEffect = {
  /** False while GymDesk may still draft this tuition. Then nothing is promised about payments. */
  billedHere: boolean;
  plans: PlanEffect[];
  /** Credits that would have been used in the hold and end before the next payment. */
  endingCredits: Array<{ amountCents: number; expiresOn: string }>;
  owedCents: number;
  classes: { count: number; list: Array<{ on: string; title: string; firstName: string }> };
  events: Array<{ on: string; title: string; firstName: string; testing: boolean; lesson: boolean }>;
};
type Placed = { rules: HoldRules; id: string; group: Group; days: number; effect: HoldEffect; gymdeskTask: boolean };

class Refused extends CrmError {
  constructor(why: Refusal) { super(409, why.code, why.message); }
}

type PlaceInput = {
  memberId: string; reach: Reach; rules: HoldRules; dates: { startOn: string; endOn: string }; today: string;
  by: { email: string; name: string | null }; charging: (locationId: string) => boolean;
  /** Who is asking, where two payers share the family: only their own amounts are said. */
  scope: PayerScope;
};

/** Runs inside the caller's transaction. The preview runs all of it and takes it back. */
async function place(tx: Sql, input: PlaceInput): Promise<Placed | { existing: string }> {
  const { memberId, today, by, rules } = input;
  const { startOn, endOn } = input.dates;
  const days = inclusiveDays(startOn, endOn);
  const found = await loadGroup(tx, memberId);
  // Everybody the hold covers is locked in one order, so two parents take turns.
  await tx.query(`select id from members where id = any($1::uuid[]) order by id for no key update`, [found.students.map(row => row.id)]);
  for (const row of found.memberships) await lockHolds(tx, row.id);
  const group = await loadGroup(tx, memberId);
  const same = (a: Array<{ id: string }>, b: Array<{ id: string }>) => a.map(row => row.id).join() === b.map(row => row.id).join();
  if (!same(group.students, found.students) || !same(group.memberships, found.memberships)) throw new CrmError(409, 'changed', 'This membership just changed. Please try again.');
  const student = group.students.find(row => row.id === memberId);
  if (!student) throw new CrmError(404, 'not_found', 'Not found.');

  const twice = (await tx.query(
    `select fh.id::text as id from family_holds fh join family_hold_students s on s.family_hold_id = fh.id
      where s.member_id = $1 and not s.released and fh.withdrawn_at is null and fh.start_on = $2::date and fh.end_on = $3::date
        and exists (select 1 from holds h where h.family_hold_id = fh.id and h.status::text in ('approved', 'active')) limit 1`,
    [memberId, startOn, endOn],
  )).rows[0];
  if (twice) return { existing: String(twice.id) };
  const why = whyNot(student, group, rules, input.reach) || whyNotThen(group, rules, input.dates, today);
  if (why) throw new Refused(why);
  const membershipIds = group.memberships.map(row => row.id);
  const special = (await tx.query(
    `select 1 from scheduled_payment_overrides where membership_id = any($1::uuid[]) and undone_at is null and greatest(due_on, coalesce(new_due_on, due_on)) >= $2::date limit 1`,
    [membershipIds, startOn],
  )).rows.length;
  if (special) throw new Refused({ code: 'payment_changed', message: `The school has already changed one of the coming payments by hand. ${emailUs(rules)} so the hold and that change fit together.` });

  const billedHere = group.memberships.every(row => input.charging(row.locationId) && (row.schedules.length > 0 || row.interval === 'prepaid_term'));
  const gymdeskTask = !billedHere;

  // A hold staff voided before it began leaves the year free.
  await tx.query(
    `update family_hold_students s set released = true
      where s.member_id = any($1::uuid[]) and not s.released
        and not exists (select 1 from holds h where h.family_hold_id = s.family_hold_id and h.status::text <> 'denied')`,
    [group.students.map(row => row.id)],
  );
  const id = String((await tx.query(
    `insert into family_holds (family_id, location_id, member_id, start_on, end_on, placed_by_email, placed_by_name, gymdesk_task)
     values ($1, $2, $3, $4::date, $5::date, $6, $7, $8) returning id`,
    [student.familyId, student.locationId, memberId, startOn, endOn, by.email, by.name, gymdeskTask ? 'freeze' : null],
  )).rows[0].id);
  const year = Number(startOn.slice(0, 4));
  for (const row of group.students) {
    const saved = await tx.query(
      `insert into family_hold_students (family_hold_id, member_id, hold_year, slot)
       select $1, $2, $3, n from generate_series(1, $4::int) n
        where not exists (select 1 from family_hold_students o where o.member_id = $2 and o.hold_year = $3 and o.slot = n and not o.released)
        order by n limit 1`,
      [id, row.id, year, rules.perYear],
    );
    if (!saved.rowCount) throw new Refused({ code: 'year_used', message: `${row.firstName} has already used the hold for ${year}. ${emailUs(rules)} if you need another.` });
  }

  // What is booked, before the hold clears it.
  const classes = (await tx.query(
    `select (s.starts_at at time zone 'America/Chicago')::date::text as day, s.title, m.first_name
       from bookings b join class_sessions s on s.id = b.session_id join members m on m.id = b.member_id
      where b.status in ('booked', 'waitlist') and b.member_id = any($1::uuid[]) and (s.starts_at at time zone 'America/Chicago')::date between $2::date and $3::date
        and not ${goNinjaVisitSql('b.member_id', 's.location_id')}
      order by s.starts_at, m.first_name`,
    [group.students.map(row => row.id), startOn, endOn],
  )).rows.map(row => ({ on: String(row.day), title: String(row.title), firstName: String(row.first_name) }));

  for (const row of group.memberships) {
    const paid = [row.paidThrough, ...row.schedules.map(item => item.paidThrough)].filter((day): day is string => !!day).sort().at(-1) || null;
    // GymDesk still bills this student, so the bill date stays GymDesk's, with every load. Kept here it
    // would go stale, and billing here would later start from it. planBillingRun looks at whether
    // GymDesk's date has the hold in it. Only the end date, which GymDesk does not send, moves now.
    const theirs = !input.charging(row.locationId) && row.schedules.length > 0 && !row.schedules.some(item => item.owned);
    const movesPaid = !!paid && paid >= startOn && !theirs;
    const before = {
      firstOn: firstBillFrom(row.schedules[0], startOn),
      anchorDay: row.anchorDay, nextBillOn: row.nextBillOn, paidThrough: row.paidThrough,
      schedules: row.schedules.map(item => ({ id: item.id, dueOn: item.dueOn, owned: item.owned })),
    };
    const holdId = String((await tx.query(
      `insert into holds (membership_id, start_on, end_on, reason, status, note, family_hold_id, paid_days_moved, term_days_moved, before_family_hold, bill_move)
       values ($1, $2::date, $3::date, 'other', $4::hold_status, 'Placed online by the family', $5, $6, $7, $8::jsonb, $9) returning id`,
      [row.id, startOn, endOn, startOn > today ? 'approved' : 'active', id, movesPaid ? 0 : null, row.endsOn ? 0 : null, JSON.stringify(before), theirs ? 'gymdesk' : 'crm'],
    )).rows[0].id);
    await tx.query(
      `insert into membership_freezes (membership_id, hold_id, start_on, end_on, reason, auto_resume, status, created_by, billing_mode, indefinite, updated_by)
       values ($1, $2, $3::date, $4::date, 'Placed online by the family', true, 'active', $5, 'shift', false, $5)`,
      [row.id, holdId, startOn, endOn, by.email],
    );
    if (classes.length) await removeWindowBookings(tx, row.id, startOn, endOn, true);
    if (theirs) { await refreshHoldDate(tx, row.id); continue; }
    if (movesPaid && paid !== row.paidThrough) await tx.query(`update memberships set paid_through_on = $2::date where id = $1`, [row.id, paid]);
    // The date is ours from here on. An import that already has GymDesk's own freeze in it would move the bill a second time.
    await tx.query(
      `update imported_billing_schedules set crm_next_bill_on = coalesce(crm_next_bill_on, gymdesk_next_bill_on), crm_date_owned = true
        where membership_id = $1 and schedule_status = 'active' and coalesce(crm_next_bill_on, gymdesk_next_bill_on) is not null`,
      [row.id],
    );
    // And the billing day, which would otherwise be read from the date in the next import.
    if (row.anchorDay == null && row.schedules[0]) await tx.query(`update memberships set anchor_day = $2 where id = $1`, [row.id, row.schedules[0].anchorDay]);
    await showBillDate(tx, row.id);
  }
  await audit(tx, by.email, 'family_hold_placed', id, student.locationId, { memberIds: group.students.map(row => row.id), startOn, endOn, gymdeskTask });

  const effect = await effectOf(tx, { group, startOn, days, today, billedHere, classes, scope: input.scope });
  return { rules, id, group, days, effect, gymdeskTask };
}

/** The first regular bill on or after a day. */
function firstBillFrom(schedule: Schedule | undefined, day: string): string | null {
  const cadence = cadenceOf(schedule?.cadence);
  if (!schedule?.dueOn || !cadence) return null;
  let on = schedule.dueOn;
  while (on < day) on = advanceBillDate(on, cadence, schedule.anchorDay);
  return on;
}

/** The bill date the daily run uses, then the one shown on the membership. */
async function showBillDate(tx: Sql, membershipId: string): Promise<void> {
  await refreshHoldDate(tx, membershipId);
  await tx.query(
    `update memberships ms set next_bill_on = greatest(s.due, ms.paid_through_on)
       from (select min(case when crm_date_owned and crm_next_bill_on is null then null else coalesce(crm_next_bill_on, gymdesk_next_bill_on) end) as due, bool_or(crm_date_owned) as ours from imported_billing_schedules where membership_id = $1 and schedule_status = 'active') s
      where ms.id = $1 and s.due is not null and s.ours`,
    [membershipId],
  );
}

async function audit(tx: Sql, email: string, action: string, id: string, locationId: string, detail: Record<string, unknown>): Promise<void> {
  await tx.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'family_hold', $3, $4, $5::jsonb)`,
    [email, action, id, locationId, JSON.stringify({ ...detail, charged: false, sent: false })],
  );
}

/** What the hold does to the payments, read from the same plan the morning run follows. */
async function effectOf(tx: Sql, input: { group: Group; startOn: string; days: number; today: string; billedHere: boolean; classes: HoldEffect['classes']['list']; scope: PayerScope }): Promise<HoldEffect> {
  const { scope } = input;
  const { group, startOn, days, today, billedHere } = input;
  const db = tx as unknown as Queryable;
  const plans: PlanEffect[] = [];
  const ending = new Map<string, HoldEffect['endingCredits'][number]>();
  const ids = group.students.map(row => row.id);
  if (billedHere) {
    const families = [...new Set(group.memberships.map(row => row.familyId))];
    const all = (await tx.query(
      `select s.id::text as id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where ms.family_id = any($1::uuid[]) and s.schedule_status = 'active'`,
      [families],
    )).rows.map(row => String(row.id));
    for (const membership of group.memberships) {
      for (const schedule of membership.schedules) {
        const cadence = cadenceOf(schedule.cadence);
        const plan: PlanEffect = { membershipId: membership.id, plan: membership.plan, stillCharged: [], notCharged: [], next: null, priceChange: null };
        plans.push(plan);
        if (!cadence || !schedule.dueOn) continue;
        let day = firstBillFrom(schedule, startOn)!;
        const nextOn = addDays(day, days);
        for (; day < nextOn; day = advanceBillDate(day, cadence, schedule.anchorDay)) plan.notCharged.push(day);
        // Brothers and sisters are in the plan too, because they may use a family credit first.
        let mine: PlanLine[] = [];
        let used: PlanLine['creditUses'] = [];
        let line: PlanLine | undefined;
        // A date the family already paid for in another way is stepped over.
        for (let step = 0, on = nextOn; step < 13 && !line; step += 1, on = advanceBillDate(on, cadence, dayOf(nextOn))) {
          const { lines } = await planBillingRun(db, { on, since: today, locationIds: [...new Set(group.memberships.map(row => row.locationId))], scheduleIds: all });
          used = lines.flatMap(row => row.creditUses);
          mine = lines.filter(row => row.scheduleId === schedule.id && row.kind === 'due' && row.billOn >= today && !NOT_OWED.has(row.reason || ''));
          line = mine.find(row => row.dueOn >= nextOn);
        }
        plan.stillCharged = mine.filter(row => row.dueOn < startOn).flatMap(row => {
          const own = ownOf(row, scope);
          return own && own.amountCents === 0 ? [] : [{ on: row.billOn, amountCents: own ? own.amountCents : row.totalCents }];
        });
        const own = line && ownOf(line, scope);
        if (line && own) {
          plan.next = { on: line.billOn, amountCents: own.amountCents, priceCents: own.amountCents, creditCents: 0, payInPerson: own.byHand };
        } else if (line) {
          plan.next = {
            on: line.billOn, amountCents: line.totalCents, priceCents: line.tuitionCents + line.creditCents, creditCents: line.creditCents, payInPerson: membership.manual,
          };
          const priceThen = scheduledCents(schedule.price, line.dueOn).amountCents;
          if (schedule.price.rateEffectiveOn && priceThen !== scheduledCents(schedule.price, today).amountCents) plan.priceChange = { toCents: priceThen, on: schedule.price.rateEffectiveOn };
        }
        const bills = plan.notCharged;
        const bill = { scheduleId: schedule.id, dueOn: bills[0], familyId: membership.familyId, memberIds: ids, locationId: membership.locationId, graceDays: 0 };
        for (const lot of bills.length ? await loadLots(db, { on: today, families: [membership.familyId], members: ids, schedules: [schedule.id] }) : []) {
          if (!lot.expiresOn || lot.expiresOn >= (plan.next?.on || nextOn) || lot.expiresOn < bills[0] || !creditFits(lot, bill)) continue;
          const left = lot.left - used.filter(row => row.creditId === lot.id).reduce((sum, row) => sum + row.cents, 0);
          if (left > 0) ending.set(lot.id, { amountCents: left, expiresOn: lot.expiresOn });
        }
      }
      if (!membership.schedules.length) plans.push({ membershipId: membership.id, plan: membership.plan, stillCharged: [], notCharged: [], next: null, priceChange: null });
    }
  }
  const owed = (Number((await tx.query(
    `select (select coalesce(sum(l.amount_cents), 0) from billing_charge_ledger l join memberships m on m.id = l.membership_id where m.family_id = any($1::uuid[]) and m.location_id not in ${GO_NINJA_SQL} and l.status = 'failed')
          + (select coalesce(sum(owed_cents), 0) from imported_account_balances where family_id = any($1::uuid[]) and location_id not in ${GO_NINJA_SQL}) as cents`,
    [[...new Set(group.students.map(row => row.familyId))].filter(id => !scope.separate || id !== scope.familyId)],
  )).rows[0]?.cents) || 0) + (scope.separate && scope.guardianId ? await ownDebt(tx, scope.familyId, scope.guardianId) : 0);
  const events = (await tx.query(
    `select e.starts_on::text as day, e.name, e.event_type::text as event_type, e.instructor_id::text as instructor_id, m.first_name
       from event_registrations r join events e on e.id = r.event_id join members m on m.id = r.member_id
      where r.member_id = any($1::uuid[]) and r.status <> 'cancelled' and e.cancelled_at is null
        and e.starts_on <= $3::date and coalesce(e.ends_on, e.starts_on) >= $2::date
        and not ${goNinjaVisitSql('r.member_id', 'e.location_id')}
      order by e.starts_on, m.first_name limit 20`,
    [ids, startOn, addDays(startOn, days - 1)],
  )).rows.map(row => ({ on: String(row.day), title: String(row.name), firstName: String(row.first_name), testing: row.event_type === 'belt_test', lesson: isPrivateLessonRow(row) }));
  return { billedHere, plans, endingCredits: [...ending.values()].sort((a, b) => a.expiresOn.localeCompare(b.expiresOn)), owedCents: owed, classes: { count: input.classes.length, list: input.classes.slice(0, 20) }, events };
}

/** What one of two payers pays of a bill, or null when the family has one purse. An amount of null: it is not theirs to see. */
function ownOf(line: PlanLine, scope: PayerScope): { amountCents: number | null; byHand: boolean } | null {
  if (!scope.separate) return null;
  if (line.share) return { amountCents: line.share.guardianId === scope.guardianId ? line.totalCents : 0, byHand: !line.method };
  const mine = line.split?.shares.find(share => share.guardianId === scope.guardianId);
  if (line.split && scope.guardianId) return { amountCents: !mine ? 0 : mine.method ? mine.totalCents : mine.amountCents - mine.parts.reduce((sum, part) => sum + part.cents, 0), byHand: !!mine && !mine.method };
  return { amountCents: !line.split && scope.guardianId && scope.split!.otherBillsGuardianId === scope.guardianId ? line.totalCents : null, byHand: false };
}

const ownDebt = async (tx: Sql, familyId: string, guardianId: string): Promise<number> => Number((await tx.query(
  `select coalesce(sum(x.amount_cents - x.paid_cents), 0)::int as cents from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join memberships ms on ms.id = i.membership_id
    where ms.family_id = $1 and x.guardian_id = $2 and i.status = 'split' and x.status not in ('paid', 'waived')`, [familyId, guardianId])).rows[0]?.cents) || 0;

const TAKE_BACK = Symbol('take back');

async function preview(pool: SqlPool, input: PlaceInput): Promise<Placed | { existing: string }> {
  let out: Placed | { existing: string } | null = null;
  try {
    await withTx(pool, async tx => {
      out = await place(tx, input);
      throw TAKE_BACK;
    });
  } catch (err) {
    if (err !== TAKE_BACK) throw err;
  }
  return out!;
}

/**
 * Put the bill dates back as they were. Only for a hold that never began. A payment staff moved by
 * hand after the hold was placed stays on the day they picked. GymDesk's own dates were never touched.
 */
async function undo(tx: Sql, id: string, by: string): Promise<void> {
  const rows = (await tx.query(`select id::text as id, membership_id::text as membership_id, before_family_hold as before, bill_move from holds where family_hold_id = $1 order by membership_id for update`, [id])).rows;
  for (const row of rows) {
    const membershipId = String(row.membership_id);
    await beforeFamilyHoldChange(tx, String(row.id), 'void');
    await tx.query(`update holds set status = 'denied' where id = $1`, [row.id]);
    await tx.query(`update membership_freezes set status = 'cancelled', updated_at = now(), updated_by = $2 where hold_id = $1`, [row.id, by]);
    await showBillDate(tx, membershipId);
    if (row.bill_move === 'gymdesk') continue;
    const before = row.before as { anchorDay: number | null; nextBillOn: string | null; schedules: Array<{ id: string; dueOn: string | null; owned: boolean }> };
    let untouched = true;
    for (const was of before.schedules) {
      const now = (await tx.query(
        `update imported_billing_schedules set crm_date_owned = $3 where id = $1 and (case when crm_date_owned and crm_next_bill_on is null then null else coalesce(crm_next_bill_on, gymdesk_next_bill_on) end) is not distinct from $2::date returning id`,
        [was.id, was.dueOn, was.owned],
      )).rowCount;
      if (!now) untouched = false;
    }
    // Nothing was billed in between, so the billing day and the date shown are the old ones too.
    if (untouched) await tx.query(`update memberships set anchor_day = $2, next_bill_on = $3::date where id = $1`, [membershipId, before.anchorDay, before.nextBillOn]);
  }
  await tx.query(`update family_hold_students set released = true where family_hold_id = $1`, [id]);
  await tx.query(
    // Somebody may have frozen the student in GymDesk and not ticked it yet, so staff always look.
    `update family_holds set withdrawn_at = now(), withdrawn_by = $2, gymdesk_task = case when gymdesk_task is not null then 'unfreeze' end where id = $1`,
    [id, by],
  );
}

// ---------------------------------------------------------------------------
// Reading holds.
// ---------------------------------------------------------------------------

type HoldState = 'upcoming' | 'now' | 'over' | 'withdrawn';
type SavedHold = {
  id: string; familyId: string; locationId: string; memberId: string; startOn: string; endOn: string | null; state: HoldState;
  students: Array<{ memberId: string; familyId: string; firstName: string; name: string }>;
  placedByEmail: string; placedByName: string | null; placedAt: string; withdrawnAt: string | null; withdrawnBy: string | null;
  /** Canceled by the school, or with the membership, and not taken back by the family. */
  canceledBySchool: boolean;
  /** Staff moved the return date after the family placed it. */
  changed: boolean; gymdeskTask: string | null; gymdeskDoneAt: string | null; gymdeskDoneBy: string | null;
  /** The freeze was ticked, and the dates changed after that. */
  frozenBefore: boolean;
};

async function savedHolds(db: Sql, today: string, where: string, params: unknown[]): Promise<SavedHold[]> {
  const iso = (value: unknown) => (value == null ? null : new Date(value as string).toISOString());
  const rows = (await db.query(
    `select fh.*, fh.id::text as id, fh.start_on::text as asked_start, fh.end_on::text as asked_end,
            h.live, h.last_start::text as last_start, h.last_end::text as last_end,
            exists (select 1 from audit_log a where a.entity_type = 'family_hold' and a.entity_id = fh.id and a.action = 'family_hold_withdrawn') as by_family,
            (select a.action = 'family_hold_gymdesk_done' and a.detail->>'task' = 'freeze' from audit_log a
              where a.entity_type = 'family_hold' and a.entity_id = fh.id and a.action in ('family_hold_gymdesk_done', 'family_hold_gymdesk_undone') order by a.at desc limit 1) as ticked,
            h.start_on::text as now_start, h.end_on::text as now_end, h.open_end,
            (select json_agg(json_build_object('memberId', m.id, 'familyId', m.family_id, 'firstName', m.first_name, 'name', concat_ws(' ', m.first_name, m.last_name)) order by m.first_name, m.id)
               from family_hold_students s join members m on m.id = s.member_id where s.family_hold_id = fh.id) as students
       from family_holds fh
       left join lateral (
         select count(*) filter (where on_it) > 0 as live, min(start_on) filter (where on_it) as start_on, max(end_on) filter (where on_it) as end_on, bool_or(open_end) filter (where on_it) as open_end,
                min(start_on) as last_start, max(end_on) as last_end
           from (select x.start_on, x.end_on, x.status::text <> 'denied' as on_it, x.end_on is null or (f.status = 'active' and not f.auto_resume) as open_end
                   from holds x left join membership_freezes f on f.hold_id = x.id where x.family_hold_id = fh.id) each_one
       ) h on true
      where ${where}
      order by fh.start_on, fh.placed_at`,
    params,
  )).rows;
  return rows.map((row): SavedHold => {
    const gone = row.withdrawn_at != null || row.live !== true;
    // A hold that is not happening keeps the last dates it had, not the ones the family first asked for.
    const startOn = String(gone ? row.last_start || row.asked_start : row.now_start);
    const endOn = gone ? String(row.last_end || row.asked_end) : row.open_end ? null : String(row.now_end);
    return {
      id: String(row.id), familyId: String(row.family_id), locationId: String(row.location_id), memberId: String(row.member_id), startOn, endOn,
      state: gone ? 'withdrawn' : today < startOn ? 'upcoming' : !endOn || today <= endOn ? 'now' : 'over',
      students: row.students || [], placedByEmail: String(row.placed_by_email), placedByName: row.placed_by_name ? String(row.placed_by_name) : null, placedAt: iso(row.placed_at)!,
      withdrawnAt: iso(row.withdrawn_at), withdrawnBy: row.withdrawn_by ? String(row.withdrawn_by) : null,
      canceledBySchool: gone && row.by_family !== true,
      changed: startOn !== row.asked_start || endOn !== row.asked_end,
      gymdeskTask: row.gymdesk_task ? String(row.gymdesk_task) : null, gymdeskDoneAt: iso(row.gymdesk_done_at), gymdeskDoneBy: row.gymdesk_done_by ? String(row.gymdesk_done_by) : null,
      frozenBefore: row.gymdesk_task === 'freeze' && row.gymdesk_done_at == null && row.ticked === true,
    };
  });
}

const NOT_BOOKED_AGAIN = 'Classes that were canceled are not booked again.';

function takeBackWords(hold: SavedHold): string {
  if (!hold.gymdeskTask) return `Payments go back to their old dates. ${NOT_BOOKED_AGAIN}`;
  if (hold.gymdeskDoneAt) return `The school then has to start your payments again and will confirm the dates with you. ${NOT_BOOKED_AGAIN}`;
  // Staff may have paused them a moment ago without ticking it.
  return `If the school has already paused your payments, it has to start them again and will confirm the dates with you. ${NOT_BOOKED_AGAIN}`;
}

function familyView(hold: SavedHold, email: string, visible: Set<string>, mayPlace: boolean, twoPayers = false) {
  return {
    id: hold.id as string | null,
    students: hold.students.filter(row => visible.has(row.memberId)).map(row => ({ memberId: row.memberId, firstName: row.firstName })),
    startOn: hold.startOn,
    lastDay: hold.endOn,
    returnOn: hold.endOn && addDays(hold.endOn, 1),
    state: hold.state,
    placedBy: hold.placedByEmail.toLowerCase() === email.toLowerCase() ? 'you' as const : 'family' as const,
    // Two payers, now or before: the other parent sees that there is a hold, not who placed it.
    placedByName: twoPayers && hold.placedByEmail.toLowerCase() !== email.toLowerCase() ? null : hold.placedByName,
    canWithdraw: mayPlace && hold.state === 'upcoming',
    /** What to say before the family takes it back. */
    takeBack: mayPlace && hold.state === 'upcoming' ? takeBackWords(hold) : null,
    /** 'paused': the CRM bills this and has moved the dates. 'waiting': the school still has to do its part. */
    payments: hold.gymdeskTask === 'freeze' && !hold.gymdeskDoneAt ? 'waiting' as const : 'paused' as const,
  };
}

const SCHOOL_WILL_CONFIRM = 'Your hold is saved. The school still has to pause your payments and will confirm it with you.';

async function familyPage(pool: SqlPool, env: Env, actor: Actor, reach: Reach, today: string) {
  const db = pool as unknown as Sql;
  const { students } = reach;
  // A staff view may leave out a child at another school. Their name is left out here too.
  const visible = new Set(students.map(row => row.id));
  const scopes = await payersOf(pool, actor, [...new Set(students.map(row => row.familyId))]);
  const schools = new Map<string, HoldRules>();
  for (const row of students) if (!schools.has(row.locationId)) schools.set(row.locationId, await rulesFor(db, env, row.locationId));
  const own = await savedHolds(db, today, `exists (select 1 from family_hold_students s where s.family_hold_id = fh.id and s.member_id = any($1::uuid[])) and fh.withdrawn_at is null`, [students.map(row => row.id)]);
  const out = [];
  for (const student of students) {
    const rules = schools.get(student.locationId)!;
    const group = await loadGroup(db, student.id);
    const hidden = !!actor.viewAs && group.students.some(row => !visible.has(row.id));
    const why = hidden ? { code: 'view_partial', message: 'This membership is shared with a student who is not shown here.' } : whyNot(student, group, rules, reach);
    const earliest = why ? null : earliestStart(group, rules, today);
    const holds = own.filter(hold => hold.state !== 'withdrawn' && hold.students.some(row => row.memberId === student.id)).map(hold => familyView(hold, actor.email, visible, !reach.noBirthDate, !!scopes.get(hold.familyId)?.split));
    // A hold the school set up is shown too, without a way to change it.
    const bySchool = (group.spans.get(student.id) || []).filter(span => !span.hold).map(span => ({
      id: null, students: [{ memberId: student.id, firstName: student.firstName }], startOn: span.startOn, lastDay: span.endOn, returnOn: span.endOn && addDays(span.endOn, 1),
      state: (today < span.startOn ? 'upcoming' : !span.endOn || today <= span.endOn ? 'now' : 'over') as HoldState,
      placedBy: 'school' as const, placedByName: null, canWithdraw: false, takeBack: null, payments: 'paused' as const,
    }));
    const shown = [...holds, ...bySchool].filter(hold => hold.state !== 'over' || hold.startOn.slice(0, 4) === today.slice(0, 4)).sort((a, b) => a.startOn.localeCompare(b.startOn));
    const last = addDays(today, MOST_DAYS_AHEAD);
    const coming = shown.filter(hold => hold.state !== 'over');
    // With a hold on the card, the card's last line has the address, so it is not said twice.
    const none = !coming.length ? `There is no hold left for ${student.firstName} right now. ${emailUs(rules)} if you need one.`
      : coming.length === 1 && rules.perYear === 1 ? `This is ${student.firstName}’s one hold for ${coming[0].startOn.slice(0, 4)}.` : `There is no hold left for ${student.firstName} right now.`;
    const used = earliest && earliest > addDays(today, rules.noticeDays) ? `The next hold can start on ${longDay(earliest)}.` : null;
    out.push({
      memberId: student.id, firstName: student.firstName, name: student.name, schoolId: student.locationId, familyId: student.familyId,
      canHold: !!earliest,
      why: why?.code || (earliest ? null : 'year_used'),
      message: why?.code === 'on_hold' && coming.some(hold => hold.state === 'now') ? null : why?.message || (earliest ? used : none),
      earliestStartOn: earliest,
      latestStartOn: earliest && last,
      /** Everybody who goes on hold together, because they share a membership. */
      together: group.students.filter(row => row.id !== student.id && visible.has(row.id)).map(row => row.firstName),
      holds: shown,
    });
  }
  return {
    readOnly: !!actor.viewAs,
    today,
    students: out,
    schools: [...schools].map(([id, rules]) => ({
      id, name: schoolName(id), familyHolds: rules.on,
      rules: { minMonths: rules.minMonths, maxDays: rules.maxDays, noticeDays: rules.noticeDays, perYear: rules.perYear, cycleDays: rules.maxDays >= TESTING_CYCLE_DAYS ? TESTING_CYCLE_DAYS : null },
      /** Null when the school has not said which address to use. Never a guess. */
      email: rules.email, cancelNoticeDays: rules.cancelNoticeDays,
    })),
  };
}

const money = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

/** The preview in plain words, so every screen says the same thing. */
function wording(placed: Placed, dates: { startOn: string; endOn: string }) {
  const { effect, group } = placed;
  const names = listed(group.students.map(row => row.firstName));
  const many = group.students.length > 1;
  const payments: string[] = [];
  if (!effect.billedHere) payments.push('The school will confirm which payments stop and when the next one is. Until they do, a payment may still be taken.');
  else {
    for (const plan of effect.plans) {
      const label = effect.plans.length > 1 ? `${plan.plan}: ` : '';
      if (plan.stillCharged.length) payments.push(`${label}Before the hold you still pay ${listed(plan.stillCharged.map(row => (row.amountCents == null ? `the payment on ${longDay(row.on)}` : `${money(row.amountCents)} on ${longDay(row.on)}`)))}.`);
      if (plan.notCharged.length) payments.push(`${label}Nothing is charged on ${listed(plan.notCharged.map(longDay))}.`);
      if (plan.next) {
        payments.push(`${label}The next payment${plan.stillCharged.length ? ' after that' : ''} is ${plan.next.amountCents == null ? '' : `${money(plan.next.amountCents)} `}on ${longDay(plan.next.on)}` +
          `${plan.next.creditCents ? `, after a ${money(plan.next.creditCents)} credit` : ''}${plan.next.payInPerson ? ', paid at the front desk' : ''}. Later payments follow from that date.`);
      } else if (!plan.notCharged.length) payments.push(`${label}No payment is due. The end of the membership moves by ${placed.days} days.`);
      else payments.push(`${label}The school will confirm the next payment.`);
    }
    for (const credit of effect.endingCredits) payments.push(`Your ${money(credit.amountCents)} credit ends on ${longDay(credit.expiresOn)}, before the next payment, so it would not be used. ${emailUs(placed.rules)} first if you want to keep it.`);
  }
  const both = group.students.filter(row => row.goNinja).map(row => row.firstName);
  const stops = [`${names} cannot book ${both.length ? 'LVLUP ' : ''}classes, train, or test from ${longDay(dates.startOn)} through ${longDay(dates.endOn)}.`];
  if (effect.classes.count) stops.push(`${effect.classes.count === 1 ? '1 class booked in that time is canceled.' : `${effect.classes.count} classes booked in that time are canceled.`} If you take the hold back, book them again.`);
  for (const event of effect.events) stops.push(event.testing
    ? `${event.firstName} is signed up to test on ${longDay(event.on)}, and nobody tests while on hold. Email the school to move it.`
    : event.lesson ? `${event.firstName} has a private lesson on ${longDay(event.on)}, and nobody trains while on hold. Email the school to move it.`
    : `${event.firstName} stays signed up for ${event.title} on ${longDay(event.on)}. Email the school if that should change.`);
  const keeps = [`${many ? 'Everyone' : names} can come back to class on ${longDay(addDays(dates.endOn, 1))}. You do not have to do anything.`];
  if (both.length) keeps.push(`Go Ninja classes and payments do not change for ${listed(both)}.`);
  if (effect.billedHere) keeps.push('The hold does not change your price.');
  for (const plan of effect.plans) if (plan.priceChange) {
    keeps.push(`${effect.plans.length > 1 ? `${plan.plan}: your` : 'Your'} price was already set to change to ${money(plan.priceChange.toCents)} on ${longDay(plan.priceChange.on)}.`);
  }
  keeps.push(effect.owedCents > 0 ? `The ${money(effect.owedCents)} you already owe is still due.` : 'Anything you already owe is still due.');
  return { payments, stops, keeps };
}

const holdBody = (placed: Placed, dates: { startOn: string; endOn: string }) => ({
  startOn: dates.startOn, lastDay: dates.endOn, returnOn: addDays(dates.endOn, 1), days: placed.days,
  students: placed.group.students.map(row => ({ memberId: row.id, firstName: row.firstName })),
  effect: placed.effect,
  text: wording(placed, dates),
});

// ---------------------------------------------------------------------------
// Routes for families.
// ---------------------------------------------------------------------------

async function placerName(db: Queryable, actor: Actor): Promise<string | null> {
  const row = (await db.query(
    `select first_name, last_name from guardians where lower(email) = lower($1) or lower(secondary_email) = lower($1)
     union all select first_name, last_name from members where id = $2::uuid limit 1`,
    [actor.email, actor.memberId || null],
  )).rows[0];
  return row ? `${row.first_name || ''} ${row.last_name || ''}`.trim() || null : null;
}

export async function handleFamilyHolds(input: {
  method: string; parts: string[]; actor: Actor; body: Record<string, unknown>; pool: SqlPool; env: Env;
  /** Tests set the clock. */
  now?: Date;
}): Promise<Result> {
  const { method, parts, actor, body, pool, env } = input;
  const now = input.now || new Date();
  const today = chicagoToday(now);
  const db = pool as unknown as Queryable;
  const reach = await reachOf(db, actor, today);
  const { students } = reach;
  if (method === 'GET') return { status: 200, body: await familyPage(pool, env, actor, reach, today) };
  // Also refused centrally, before any route runs.
  if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
  if (reach.noBirthDate) throw new CrmError(403, 'age_unknown', 'We do not have your date of birth, so you cannot do this online yet. Email the school and they can add it.');

  if (parts.length === 5) {
    const id = assertUuid(parts[3]);
    if (!students.length) throw new CrmError(404, 'not_found', 'Not found.');
    await assertFamilyRate(pool, students[0].familyId, 'hold', CHANGES_PER_HOUR);
    const gymdesk = await withdraw(pool, id, reach, actor.email, today, env);
    for (const familyId of new Set(students.map(row => row.familyId))) await referralsAfterChange(pool, { familyId }, now);
    const message = gymdesk ? 'The hold is taken back. If the school already paused your payments, it still has to start them again and will confirm it with you.' : 'The hold is taken back.';
    return { status: 200, body: { withdrawn: true, message, charged: false, ...await familyPage(pool, env, actor, reach, today) } };
  }

  const memberId = assertUuid(String(body.memberId || ''));
  if (reach.onlyGoNinja.includes(memberId)) throw refuseGoNinja();
  const student = students.find(row => row.id === memberId);
  if (!student) throw new CrmError(404, 'not_found', 'Not found.');
  const trying = parts.length === 4;
  await assertFamilyRate(pool, student.familyId, trying ? 'hold-preview' : 'hold', trying ? PREVIEWS_PER_HOUR : CHANGES_PER_HOUR);
  const rules = await rulesFor(pool as unknown as Sql, env, student.locationId);
  const dates = readDates(body, rules);
  const request: PlaceInput = {
    memberId, reach, rules, dates, today,
    by: { email: actor.email, name: await placerName(db, actor) }, charging: await schoolsCharging(db, env, now),
    scope: await payerOf(db, actor, student.familyId),
  };
  if (trying) {
    const seen = await preview(pool, request);
    if ('existing' in seen) throw new CrmError(409, 'overlap', `${student.firstName} already has this hold.`);
    return { status: 200, body: { preview: holdBody(seen, dates), saved: false, charged: false } };
  }
  let placed: Placed | { existing: string };
  try {
    placed = await withTx(pool, tx => place(tx, request));
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new Refused({ code: 'year_used', message: `${student.firstName} already has a hold for that year.` });
    return rethrowDb(err);
  }
  // The hold moved the bill, and a free payment from a referral goes along.
  await referralsAfterChange(pool, { familyId: student.familyId }, now);
  const page = await familyPage(pool, env, actor, reach, today);
  const id = 'existing' in placed ? placed.existing : placed.id;
  const hold = page.students.find(row => row.memberId === memberId)?.holds.find(row => row.id === id) || null;
  return {
    status: 'existing' in placed ? 200 : 201,
    body: {
      hold,
      ...('existing' in placed ? { already: true } : { result: holdBody(placed, dates) }),
      message: hold?.payments === 'waiting' ? SCHOOL_WILL_CONFIRM : 'Your hold is saved.',
      charged: false,
      ...page,
    },
  };
}

/** The day staff moved a payment to by hand after this hold had moved it, or null. */
async function pickedDay(tx: Sql, id: string): Promise<string | null> {
  for (const row of (await tx.query(`select membership_id::text as membership_id from holds where family_hold_id = $1 order by membership_id`, [id])).rows) {
    const day = await dayPickedByStaff(tx, String(row.membership_id));
    if (day) return day;
  }
  return null;
}

/** True when GymDesk collects this tuition, so the school may have to start it again there. */
async function withdraw(pool: SqlPool, id: string, reach: Reach, email: string, today: string, env: Env): Promise<boolean> {
  return withTx(pool, async tx => {
    // The same order as placing one: the students first, then their memberships.
    await tx.query(`select m.id from members m join family_hold_students s on s.member_id = m.id where s.family_hold_id = $1 order by m.id for no key update of m`, [id]);
    const hold = (await savedHolds(tx, today, 'fh.id = $1', [id]))[0];
    const mine = (row: { memberId: string; familyId: string }) => (reach.selfOnly ? reach.students.some(own => own.id === row.memberId) : reach.households.includes(row.familyId));
    if (!hold || !hold.students.length || !hold.students.every(mine)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    if (hold.state === 'withdrawn') return !!hold.gymdeskTask;
    if (hold.state !== 'upcoming') {
      const rules = await rulesFor(tx, env, hold.locationId);
      throw new Refused({ code: 'started', message: `This hold has already started. ${emailUs(rules)} to come back early.` });
    }
    const byHand = async () => new Refused({ code: 'payment_changed', message: `The school has changed one of the coming payments by hand since this hold was placed. ${emailUs(await rulesFor(tx, env, hold.locationId))} to take the hold back.` });
    if (await pickedDay(tx, id)) throw await byHand();
    try { await undo(tx, id, email); } catch (err) {
      if ((err as { code?: string }).code === 'payment_changed') throw await byHand();
      throw err;
    }
    await audit(tx, email, 'family_hold_withdrawn', id, hold.locationId, { startOn: hold.startOn, endOn: hold.endOn });
    return !!hold.gymdeskTask;
  }).catch(rethrowDb);
}

// ---------------------------------------------------------------------------
// Routes for staff.
// ---------------------------------------------------------------------------

const jobOpen = (hold: SavedHold) => !!hold.gymdeskTask && !hold.gymdeskDoneAt;
const covers = (hold: SavedHold, other: SavedHold) => hold.id !== other.id && other.students.every(row => hold.students.some(mine => mine.memberId === row.memberId));
/** This hold's freeze is what has to be right in GymDesk now, so taking off an earlier one is part of it. */
const includes = (hold: SavedHold, earlier: SavedHold) =>
  jobOpen(hold) && jobOpen(earlier) && earlier.gymdeskTask === 'unfreeze' && covers(hold, earlier) && hold.placedAt > earlier.placedAt;

/** Every hold of the same students, because one hold's work in GymDesk depends on the others. */
const holdsOf = (db: Sql, today: string, holds: SavedHold[]) => savedHolds(db, today,
  'exists (select 1 from family_hold_students s where s.family_hold_id = fh.id and s.member_id = any($1::uuid[]))', [[...new Set(holds.flatMap(hold => hold.students.map(row => row.memberId)))]]);

/** The hold that matters now first: running or coming, then the rest by date. */
const currentFirst = (a: SavedHold, b: SavedHold) => {
  const rank = (hold: SavedHold) => (hold.state === 'now' || hold.state === 'upcoming' ? 0 : 1);
  return rank(a) - rank(b) || a.startOn.localeCompare(b.startOn) || b.placedAt.localeCompare(a.placedAt);
};

const staffView = (hold: SavedHold, all: SavedHold[]) => ({
  id: hold.id, schoolId: hold.locationId, schoolName: schoolName(hold.locationId), memberId: hold.memberId,
  students: hold.students.map(row => ({ memberId: row.memberId, name: row.name })),
  startOn: hold.startOn, lastDay: hold.endOn, returnOn: hold.endOn && addDays(hold.endOn, 1), state: hold.state, changedByStaff: hold.changed,
  placedBy: hold.placedByName || hold.placedByEmail, placedByEmail: hold.placedByEmail, placedAt: hold.placedAt,
  withdrawnAt: hold.withdrawnAt, withdrawnBy: hold.withdrawnBy, canceledBySchool: hold.canceledBySchool,
  // One hold at a time has a job in GymDesk for a student. An earlier hold's freeze goes with the newer job.
  gymdesk: hold.gymdeskTask && !all.some(other => includes(other, hold)) ? {
    task: hold.gymdeskTask, doneAt: hold.gymdeskDoneAt, doneBy: hold.gymdeskDoneBy, frozenBefore: hold.frozenBefore, earlier: all.some(other => includes(hold, other)),
    /** The freeze that stays on in GymDesk when this one comes off. */
    keep: hold.gymdeskTask === 'unfreeze' ? all.filter(other => other.gymdeskTask === 'freeze' && (other.state === 'upcoming' || other.state === 'now') && covers(other, hold)).map(other => ({ startOn: other.startOn, lastDay: other.endOn }))[0] || null : null,
  } : null,
});

export async function handleStaffFamilyHolds(input: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor; body: Record<string, unknown>; pool: SqlPool; now?: Date;
}): Promise<Result> {
  const { method, parts, actor, body, pool } = input;
  assertStaff(actor);
  if (!canSeeFamilyHolds(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'An instructor login cannot open family holds.');
  const today = chicagoToday(input.now);
  const db = pool as unknown as Sql;
  const mayAct = !actor.viewAs;

  if (method === 'GET') {
    const memberId = input.search.get('memberId');
    if (memberId) {
      const rows = await savedHolds(db, today, 'exists (select 1 from family_hold_students s where s.family_hold_id = fh.id and s.member_id = $1)', [assertUuid(memberId)]);
      const all = await holdsOf(db, today, rows);
      return { status: 200, body: { holds: rows.filter(row => canSeeLocation(actor, row.locationId)).sort(currentFirst).map(row => staffView(row, all)) } };
    }
    const school = input.search.get('locationId');
    if (school && !canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
    // Coming, running, and just finished holds, and any where GymDesk still needs something done.
    const rows = await savedHolds(db, today, `($1::text is null or fh.location_id = $1)
        and ((fh.withdrawn_at is null and (h.end_on is null or h.end_on >= $2::date - 14 or h.open_end)) or (fh.gymdesk_task is not null and fh.gymdesk_done_at is null))`, [school || null, today]);
    const all = await holdsOf(db, today, rows);
    const holds = rows.filter(row => canSeeLocation(actor, row.locationId)).sort(currentFirst).map(row => staffView(row, all))
      // A hold that was taken back is listed only for its own work in GymDesk.
      .filter(row => row.state !== 'withdrawn' || row.gymdesk);
    const waiting = (row: (typeof holds)[number]) => (row.gymdesk && !row.gymdesk.doneAt ? 0 : 1);
    return { status: 200, body: { holds: holds.sort((a, b) => waiting(a) - waiting(b)) } };
  }

  const id = assertUuid(parts[2]);
  const load = async (sql: Sql) => {
    const hold = (await savedHolds(sql, today, 'fh.id = $1', [id]))[0];
    if (!hold || !canSeeLocation(actor, hold.locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    return hold;
  };
  if (!mayAct) throw new CrmError(403, 'view_only', 'This is a read-only view.');
  await load(db);

  let picked: string | null = null;
  await withTx(pool, async tx => {
    await tx.query(`select m.id from members m join family_hold_students s on s.member_id = m.id where s.family_hold_id = $1 order by m.id for no key update of m`, [id]);
    await tx.query(`select 1 from family_holds where id = $1 for update`, [id]);
    const hold = await load(tx);
    if (parts[3] === 'gymdesk') {
      if (!hold.gymdeskTask) throw new CrmError(409, 'nothing_to_do', 'Nothing needs doing in GymDesk for this hold.');
      const done = body.done !== false;
      // The tick was for the freeze, and the hold is not happening any more.
      if (done && hold.gymdeskTask === 'unfreeze' && body.task !== 'unfreeze') {
        throw new CrmError(409, 'taken_back', 'This hold was taken back. If this student is frozen in GymDesk, take the freeze off there. Then tick it here.');
      }
      if (done === !!hold.gymdeskDoneAt) return;
      // The tick also stands for the earlier freezes this job named, and taking it back opens those again.
      const others = (await holdsOf(tx, today, [hold])).filter(other => (done ? includes(hold, other) : other.gymdeskTask === 'unfreeze' && covers(hold, other) && other.gymdeskDoneAt === hold.gymdeskDoneAt && other.placedAt < hold.placedAt));
      await tx.query(
        `update family_holds set gymdesk_done_at = case when $2 then now() end, gymdesk_done_by = case when $2 then $3 end where id = any($1::uuid[])`, [[id, ...others.map(other => other.id)], done, actor.email]);
      await audit(tx, actor.email, done ? 'family_hold_gymdesk_done' : 'family_hold_gymdesk_undone', id, hold.locationId, { task: hold.gymdeskTask });
      return;
    }
    if (hold.state === 'withdrawn') throw new CrmError(409, 'withdrawn', 'This hold was already taken back.');
    if (body.cancel === true) {
      if (hold.state !== 'upcoming') throw new CrmError(409, 'started', 'This hold has started. Pick the first day back instead.');
      picked = await pickedDay(tx, id);
      await undo(tx, id, actor.email);
      await audit(tx, actor.email, 'family_hold_cancelled_by_staff', id, hold.locationId, {});
      return;
    }
    if (hold.state === 'over') throw new CrmError(409, 'over', 'This hold is already over.');
    const returnOn = String(body.returnOn || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(returnOn) || addDays(returnOn, 0) !== returnOn) throw new CrmError(400, 'bad_date', 'Pick the first day back.');
    if (returnOn <= hold.startOn) throw new CrmError(400, 'bad_date', 'The first day back has to be after the hold starts. To stop it from starting, cancel the hold.');
    if (returnOn < today) throw new CrmError(400, 'bad_date', 'The first day back cannot be in the past.');
    const endOn = addDays(returnOn, -1);
    if (endOn !== hold.endOn) picked = await pickedDay(tx, id);
    const rows = (await tx.query(`select id::text as id, membership_id::text as membership_id from holds where family_hold_id = $1 and status::text in ('approved', 'active') order by membership_id for update`, [id])).rows;
    for (const row of rows) {
      await lockHolds(tx, String(row.membership_id));
      const clash = (await tx.query(
        `select 1 from holds where membership_id = $1 and id <> $2 and status::text in ('approved', 'active') and start_on <= $4::date and (end_on is null or end_on >= $3::date) limit 1`,
        [row.membership_id, row.id, hold.startOn, endOn],
      )).rows.length;
      if (clash) throw new CrmError(409, 'hold_overlap', 'Another hold on this membership is in the way. Change that one first.');
      // Also opens the GymDesk reminder again: its freeze has the old dates.
      await beforeFamilyHoldChange(tx, String(row.id), { endOn });
      await tx.query(`update holds set end_on = $2::date where id = $1`, [row.id, endOn]);
      await tx.query(`update membership_freezes set end_on = $2::date, auto_resume = true, indefinite = false, updated_at = now(), updated_by = $3 where hold_id = $1`, [row.id, endOn, actor.email]);
      await showBillDate(tx, String(row.membership_id));
    }
    await audit(tx, actor.email, 'family_hold_changed', id, hold.locationId, { from: hold.endOn, to: endOn });
  }).catch(rethrowDb);
  // Said out loud, because the hold and the payment do not follow each other here.
  const note = picked ? `The next payment stays on ${longDay(picked)}, because staff picked that day by hand. Move it if that should change too.` : null;
  const saved = await load(db);
  if (parts[3] !== 'gymdesk') for (const familyId of new Set(saved.students.map(row => row.familyId))) await referralsAfterChange(pool, { familyId }, input.now);
  return { status: 200, body: { hold: staffView(saved, await holdsOf(db, today, [saved])), note, charged: false } };
}
