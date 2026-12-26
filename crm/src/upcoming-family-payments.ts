/**
 * What a family will pay next, and whether their card will work, for the Payments page on the
 * family site.
 *
 * Every line comes from the plan the morning run makes (planBillingRun), one look for each day on
 * which something can happen. So credits, holds, end dates, moved days, one-time prices, the card
 * fee, and the card itself are the ones that run will use. Nothing here is worked out twice.
 *
 * A family never reads that nothing is scheduled unless that is certain. A school this app does not
 * bill yet, a bill a person has to look at first, a date nobody knows, and a bill two parents share
 * are all `unknown`, and the page tells the parent to ask the school.
 *
 * Reads only. Nothing here charges a card or sends a message.
 */
import { LOCATION_IDS } from './automations.ts';
import { nextRun, schoolsCharging } from './billing-next-run.ts';
import { planBillingRun, type PlanLine, type PlanReason } from './billing-plan.ts';
import { addDays } from './billing.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { asDay, chicagoToday } from './dates.ts';
import { sharedBills } from './family-payment-history.ts';
import type { Queryable } from './payment-link.ts';
import type { FamilyMethod } from './payment-method-service.ts';
import { savedMethodLabel } from './pos-method.ts';

/** How far ahead the page looks. A payment after that is listed only when it is a plan's very next one. */
export const DAYS_AHEAD = 35;

export type UpcomingLine = {
  /**
   * charge: the card or bank account shown is charged that day.
   * covered: a credit pays all of it, so nothing is charged.
   * in_person: this family pays at the school.
   * no_card: it is due, and no saved method can be charged. `why` says what is wrong.
   * hold: on hold. day is when payments start again, or null when nobody has set it.
   * with_school: a payment that did not go through, and the school takes it from here.
   * unknown: there is, or may be, a payment and this page cannot say when or how much.
   */
  kind: 'charge' | 'covered' | 'in_person' | 'no_card' | 'hold' | 'with_school' | 'unknown';
  day: string | null;
  familyId: string;
  schoolId: string;
  /** First names. Empty when the line is about the whole school. */
  who: string;
  plan: string;
  /** What the family pays that day, with the card fee in it. */
  amountCents: number;
  feeCents: number;
  creditCents: number;
  /** "Visa ending 1234". */
  method: string;
  methodId: string | null;
  /** Another try of a payment that did not go through. */
  again: boolean;
  why?: 'none' | 'expired' | 'choose';
};

export type CardProblem = {
  kind: 'expired' | 'expires_before_next' | 'declined';
  familyId: string;
  schoolId: string;
  /** The card or bank account it is about. */
  method: string;
  methodId: string | null;
  expMonth: number | null;
  expYear: number | null;
  /** The next payment that needs a working card. Null when this page cannot say. */
  nextOn: string | null;
  nextCents: number | null;
  /** declined: when it did not go through, how much, and the day it is tried again. */
  declinedOn: string | null;
  declinedCents: number | null;
  retryOn: string | null;
};

export type FamilyPlace = { familyId: string; schoolId: string };
export type Upcoming = { through: string; lines: UpcomingLine[]; problems: CardProblem[] };

type Schedule = { id: string; familyId: string; schoolId: string; dueOn: string | null; members: string[] };

/** Nothing happens on such a day, and the plan's own next day says what comes after it. */
const PASSED = new Set<PlanReason | null>(['already_handled', 'skipped_by_staff', 'moved_by_staff', 'no_charge', 'already_paid', 'gymdesk_payment', 'crm_payment']);
/** An older bill a person looks at. The one after it is what the family wants to know. */
const PAST = new Set<PlanReason | null>(['before_start', 'older_period', 'late', 'unpaid_in_person', 'other_plan_charged']);
/** This plan has no more payments. */
const OVER = new Set<PlanReason | null>(['cancelled', 'replaced', 'trial', 'no_active_student']);
/** A payment that was tried and did not go through, and a working card would settle it. */
const NEEDS_CARD = new Set<PlanReason | null>([null, 'retry_later', 'declined', 'charge_error', 'record_not_found', 'answered_not_charged', 'late', 'no_saved_method', 'card_expired', 'no_default_method', 'payment_returned']);
const WHY: Partial<Record<PlanReason, UpcomingLine['why']>> = { card_expired: 'expired', no_default_method: 'choose' };

const RECURRING = `('weekly', 'every_2_weeks', 'every_4_weeks', 'monthly', 'every_6_months', 'yearly')`;

export const unknownPayment = (place: FamilyPlace, who = '', plan = ''): UpcomingLine => ({
  kind: 'unknown', day: null, familyId: place.familyId, schoolId: place.schoolId, who, plan, amountCents: 0, feeCents: 0, creditCents: 0, method: '', methodId: null, again: false,
});

/**
 * `methods` are the family's saved ones at each place, already read by the caller.
 * `places` are the ones this login may see.
 */
export async function upcomingPayments(db: Queryable, env: ChargeEnv, input: {
  places: Array<FamilyPlace & { methods: FamilyMethod[] }>; now?: Date;
}): Promise<Upcoming> {
  const now = input.now || new Date();
  const today = chicagoToday(now), run = nextRun(now).on, through = addDays(today, DAYS_AHEAD);
  const families = [...new Set(input.places.map(place => place.familyId))];
  const out: Upcoming = { through, lines: [], problems: [] };
  if (!families.length) return out;

  const shared = await sharedBills(db, families);
  const charging = await schoolsCharging(db, env, now);
  const schedules = (await db.query(
    `/* upcoming */
     select s.id::text as id, ms.family_id::text as family_id, s.location_id, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on,
            (select array_agg(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as members
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where ms.family_id = any($1::uuid[]) and s.schedule_status in ('active', 'paused')
        and ms.status::text not in ('cancelled', 'superseded', 'trial')`,
    [families],
  )).rows.map((row): Schedule => ({ id: String(row.id), familyId: String(row.family_id), schoolId: String(row.location_id), dueOn: asDay(row.due_on), members: ((row.members as string[]) || []).map(String) }));
  // A plan with a price and no schedule: something is owed one day, and nobody here knows when.
  const noSchedule = (await db.query(
    `/* upcoming */
     select distinct ms.family_id::text as family_id, ms.location_id
       from memberships ms left join plans p on p.id = ms.plan_id
      where ms.family_id = any($1::uuid[]) and ms.status::text in ('active', 'hold', 'pending_cancel', 'past_due') and (ms.ends_on is null or ms.ends_on >= $2::date)
        and (ms.next_bill_on is not null or (p.interval::text in ${RECURRING} and p.amount_cents > 0))
        and not exists (select 1 from imported_billing_schedules s where s.membership_id = ms.id)`,
    [families, today],
  )).rows.map(row => ({ familyId: String(row.family_id), schoolId: String(row.location_id) }));
  const names = new Map((await db.query(`/* upcoming */ select id::text as id, first_name from members where family_id = any($1::uuid[])`, [families])).rows.map(row => [String(row.id), String(row.first_name || '')]));
  const whoIs = (ids: string[]) => ids.map(id => names.get(id)).filter(Boolean).sort().join(' and ');

  for (const familyId of families) {
    const places = input.places.filter(place => place.familyId === familyId);
    if (shared.includes(familyId)) { out.lines.push(...places.map(place => unknownPayment(place))); continue; }
    // The whole family in one plan, whatever school each student is at: one credit can be for all of them.
    const mine = schedules.filter(row => row.familyId === familyId);
    const lines = await familyLines(mine);
    const seen = (schoolId: string) => places.some(place => place.schoolId === schoolId);
    out.lines.push(...lines.filter(line => seen(line.schoolId)));
    for (const place of places) {
      const here = mine.filter(row => row.schoolId === place.schoolId);
      const said = out.lines.some(line => line.familyId === familyId && line.schoolId === place.schoolId && line.kind === 'unknown');
      if (!said && (noSchedule.some(row => row.familyId === familyId && row.schoolId === place.schoolId) || (here.length > 0 && !charging(place.schoolId)))) out.lines.push(unknownPayment(place));
    }
    out.problems.push(...await problems(places, mine));
  }
  out.lines.sort((a, b) => (a.day || '9').localeCompare(b.day || '9') || a.who.localeCompare(b.who));
  return out;

  async function familyLines(mine: Schedule[]): Promise<UpcomingLine[]> {
    const found: UpcomingLine[] = [];
    const planned = mine.filter(row => charging(row.schoolId));
    const dated = planned.filter(row => row.dueOn);
    found.push(...planned.filter(row => !row.dueOn).map(row => unknownPayment(row, whoIs(row.members))));
    if (!planned.length) return found;
    const plan = async (on: string) => (await planBillingRun(db, { on, since: today, locationIds: [...LOCATION_IDS], scheduleIds: planned.map(row => row.id), env })).lines;
    const billedOn = (line: PlanLine) => [line.billOn || line.dueOn, run].sort()[1];
    const answered = new Set<string>();
    const add = (line: PlanLine, on: string) => {
      const key = line.itemId || `${line.scheduleId}:${line.dueOn}`;
      if (answered.has(key)) return;
      answered.add(key);
      const base = {
        day: on, familyId: line.familyId || '', schoolId: line.locationId, who: whoIs(line.memberIds), plan: line.planName, amountCents: line.totalCents, feeCents: line.feeCents,
        creditCents: line.creditCents, method: line.method?.label || '', methodId: line.method?.profileId || null, again: line.kind === 'retry',
      };
      const place = { familyId: base.familyId, schoolId: line.locationId };
      if (line.blockedBy || line.deskOnly) found.push(unknownPayment(place, base.who, base.plan));
      // The school's daily limit is about how much is sent in one morning. The bill is due that day all the
      // same. One that has already waited since an earlier day may need a person, so no day is promised.
      else if (line.action === 'charge' || (line.reason === 'over_day_cap' && line.billOn >= today)) found.push({ kind: 'charge', ...base });
      else if (line.reason === 'account_credit') found.push({ kind: 'covered', ...base, amountCents: 0, feeCents: 0, method: '', methodId: null });
      else if (line.reason === 'pays_in_person') found.push({ kind: 'in_person', ...base, method: '', methodId: null, feeCents: 0, amountCents: line.tuitionCents });
      else if (line.action === 'no_method') found.push({ kind: 'no_card', ...base, why: WHY[line.reason!] || 'none' });
      // A person looks at this one first, so neither the day nor the amount is certain.
      else found.push(unknownPayment(place, base.who, base.plan));
    };

    // Every day something can happen, from one look at the whole time.
    const ahead = await plan([through, run].sort()[1]);
    const days = new Set<string>(ahead.some(line => line.kind === 'retry' || line.dueOn <= run) ? [run] : []);
    for (const line of ahead) for (const day of [line.billOn, line.dueOn, line.until, line.moveTo, line.retryOn]) if (day && day > run && day <= through) days.add(day);
    const holding = new Set<string>();
    const open = new Map<string, PlanLine>();
    /** Reads one day, and says when each plan that had nothing that day comes next. */
    const look = async (on: string): Promise<Map<string, string>> => {
      const next = new Map<string, string>();
      for (const line of await plan(on)) {
        if (line.kind === 'retry') {
          if (line.action === 'charge') add(line, on);
          else if (line.action === 'settle' && line.reason === 'account_credit') add(line, on);
          // The family has a new card, and the tries by themselves are over.
          else if (line.newMethod && line.action === 'decide' && NEEDS_CARD.has(line.reason) && !answered.has(line.itemId!)) {
            answered.add(line.itemId!);
            found.push({ kind: 'with_school', day: line.dueOn, familyId: line.familyId || '', schoolId: line.locationId, who: whoIs(line.memberIds), plan: line.planName, amountCents: line.totalCents, feeCents: line.feeCents, creditCents: 0, method: '', methodId: null, again: true });
          }
          continue;
        }
        if (line.reason === 'moved_by_staff' && line.until) { next.set(line.scheduleId, line.until); continue; }
        if (line.reason === 'on_hold') {
          // One line for a hold, however many payments it passes. The last look has the day it ends.
          if (line.moveTo) next.set(line.scheduleId, line.moveTo);
          if (holding.has(line.scheduleId)) continue;
          holding.add(line.scheduleId);
          found.push({ kind: 'hold', day: line.moveTo || null, familyId: line.familyId || '', schoolId: line.locationId, who: whoIs(line.memberIds), plan: line.planName, amountCents: 0, feeCents: 0, creditCents: 0, method: '', methodId: null, again: false });
          continue;
        }
        if (PAST.has(line.reason)) {
          if (answered.has(`${line.scheduleId}:${line.dueOn}`)) continue;
          open.set(line.scheduleId, line);
          if (line.nextOn) next.set(line.scheduleId, line.nextOn);
          continue;
        }
        if (OVER.has(line.reason)) { answered.add(line.scheduleId); continue; }
        if (PASSED.has(line.reason)) { const day = line.moveTo || line.nextOn; if (day) next.set(line.scheduleId, day); continue; }
        if (billedOn(line) === on) add(line, on);
      }
      return next;
    };
    let last = new Map<string, string>();
    for (const day of [...days].sort()) last = new Map([...last, ...await look(day)]);

    // A plan whose next payment is further away, like one that is paid by the year.
    const hasLine = (id: string) => answered.has(id) || holding.has(id) || [...answered].some(key => key.startsWith(`${id}:`));
    for (const row of dated.filter(row => !hasLine(row.id))) {
      let day = [row.dueOn!, last.get(row.id) || ''].sort()[1];
      for (let step = 0; step < 4 && day && !hasLine(row.id); step += 1) {
        if (day <= through) break;
        const next = await look(day);
        day = next.get(row.id) && next.get(row.id)! > day ? next.get(row.id)! : '';
      }
    }
    for (const [id, line] of open) if (!hasLine(id)) found.push(unknownPayment({ familyId: line.familyId || '', schoolId: line.locationId }, whoIs(line.memberIds), line.planName));
    // Two open questions about one student are one thing to ask the school.
    return found.filter((line, i) => line.kind !== 'unknown' || found.findIndex(other => other.kind === 'unknown' && other.schoolId === line.schoolId && other.who === line.who) === i);
  }

  /** The first problem at each place that a new card would fix. */
  async function problems(places: typeof input.places, mine: Schedule[]): Promise<CardProblem[]> {
    const found: CardProblem[] = [];
    const failed = await failedBills(mine);
    for (const place of places) {
      const here = out.lines.filter(line => line.familyId === place.familyId && line.schoolId === place.schoolId);
      const dues = here.filter(line => (line.kind === 'no_card' || line.kind === 'charge') && !line.again);
      const next = dues[0] || null;
      const base = { familyId: place.familyId, schoolId: place.schoolId, nextOn: next?.day ?? null, nextCents: next?.amountCents ?? null };
      const bad = failed.find(row => row.schoolId === place.schoolId);
      if (bad) {
        found.push({ kind: 'declined', ...base, method: bad.method, methodId: bad.methodId, expMonth: null, expYear: null, declinedOn: bad.on, declinedCents: bad.cents, retryOn: bad.retryOn });
        continue;
      }
      const stuck = dues.find(line => line.kind === 'no_card' && line.why === 'expired');
      const usable = place.methods.filter(method => !method.expired);
      const cardOf = (methods: FamilyMethod[]) => methods.find(method => method.isDefault) || methods[0];
      const old = stuck ? cardOf(place.methods.filter(method => method.methodType === 'card'))
        // Nobody can say when the next payment is, but none of their cards works.
        : place.methods.length && !usable.length && here.some(line => line.kind === 'unknown') && mine.some(row => row.schoolId === place.schoolId) ? cardOf(place.methods) : null;
      if (!old) continue;
      found.push({
        kind: old.expired ? 'expired' : 'expires_before_next', ...base, ...(stuck ? { nextOn: stuck.day, nextCents: stuck.amountCents } : {}),
        method: savedMethodLabel(old.brand, old.last4, old.methodType), methodId: old.id, expMonth: old.expMonth, expYear: old.expYear, declinedOn: null, declinedCents: null, retryOn: null,
      });
    }
    return found;
  }

  /**
   * Payments that were really tried and did not go through: the same ones Failed payments counts as
   * declined (see `refused` in failed-payments.ts). Not one the cardholder disputed, not one GymDesk
   * may have, and not one the family has already saved another card for.
   */
  async function failedBills(mine: Schedule[]) {
    const open = !mine.length ? [] : (await db.query(
      `/* upcoming */
       select i.id::text as id, i.location_id, i.bill_date::text as bill_date, i.first_failed_on::text as failed_on, i.total_cents, i.method_label, i.payment_profile_id::text as profile_id
         from recurring_billing_items i
        where i.schedule_id = any($1::uuid[]) and (i.needs_staff or i.retry_on is not null)
          and ((i.status = 'declined' and i.reason is distinct from 'payment_disputed') or (i.status = 'error' and i.first_failed_on is not null))
        order by i.bill_date desc`,
      [mine.map(row => row.id)],
    )).rows;
    if (!open.length) return [];
    const { lines } = await planBillingRun(db, { on: run, since: today, locationIds: [...LOCATION_IDS], scheduleIds: mine.map(row => row.id), env });
    return open.flatMap(row => {
      const line = lines.find(item => item.itemId === row.id);
      if (!line || line.action === 'settle' || line.gymdeskShows || line.gymdeskPaid.length || line.newMethod || !NEEDS_CARD.has(line.reason)) return [];
      return [{
        schoolId: String(row.location_id), on: asDay(row.failed_on) || String(row.bill_date), cents: line.totalCents || Number(row.total_cents), method: String(row.method_label || ''),
        methodId: row.profile_id == null ? null : String(row.profile_id), retryOn: line.reason === 'retry_later' || line.action === 'charge' ? [line.retryOn || run, run].sort()[1] : null,
      }];
    });
  }
}
