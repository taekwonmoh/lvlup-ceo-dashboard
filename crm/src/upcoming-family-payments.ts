/**
 * What a family will pay next, and whether their card will work, for the Payments page on the
 * family site.
 *
 * Every line comes from the plan the morning run makes (planBillingRun), one look for each day on
 * which something can happen. So credits, holds, end dates, moved days, one-time prices, the card
 * fee, and the card itself are the ones that run will use. Nothing here is worked out twice.
 *
 * A family never reads that nothing is scheduled unless that is certain. A school this app does not
 * bill yet, a bill a person has to look at first, a date nobody knows, a bill two parents share, and
 * one at a school this login may not see are all `unknown`, and the page says to ask the school.
 *
 * Reads only. Nothing here charges a card or sends a message.
 */
import { LOCATION_IDS } from './automations.ts';
import { nextRun, schoolsCharging } from './billing-next-run.ts';
import { loadHolds, planBillingRun, type Hold, type PlanLine, type PlanReason } from './billing-plan.ts';
import { addDays } from './billing.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { asDay, chicagoToday } from './dates.ts';
import { householdIds, sharedBills } from './family-payment-history.ts';
import { REFERRAL_LABEL, referralCredits } from './family-referrals.ts';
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
  /** "Referral: free payment", or null when the credit is another kind. */
  creditLabel?: string | null;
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
  /** declined: the last try that did not go through, and how much was tried then. */
  declinedOn: string | null;
  declinedCents: number | null;
  /** Set only when that day's run really tries it again, with what it will take then. */
  retryOn: string | null;
  retryCents: number | null;
  /** What happens to a declined payment now. new_card: nothing, until a card that works is saved. Null when this page cannot say. */
  then: 'try_again' | 'new_card' | 'school' | null;
  /** First names, when more than one payment did not go through, or when the try was on a card that is not this family's (the student was in another household then). */
  who: string;
};

export type FamilyPlace = { familyId: string; schoolId: string };
export type Upcoming = { through: string; lines: UpcomingLine[]; problems: CardProblem[] };

type Schedule = { id: string; familyId: string; schoolId: string; dueOn: string | null; paidThrough: string | null; members: string[]; membershipId: string; cancelOn: string | null };

/** Nothing happens on such a day, and the plan's own next day says what comes after it. */
const PASSED = new Set<PlanReason | null>(['already_handled', 'skipped_by_staff', 'moved_by_staff', 'no_charge', 'already_paid', 'gymdesk_payment', 'crm_payment']);
/** An older bill a person looks at. The one after it is what the family wants to know. */
const PAST = new Set<PlanReason | null>(['before_start', 'older_period', 'late', 'unpaid_in_person', 'other_plan_charged']);
/** This plan has no more payments. */
const OVER = new Set<PlanReason | null>(['cancelled', 'replaced', 'trial', 'no_active_student']);
/** A payment that was tried and did not go through, and a working card would settle it. */
const NEEDS_CARD = new Set<PlanReason | null>([null, 'retry_later', 'over_day_cap', 'declined', 'charge_error', 'record_not_found', 'answered_not_charged', 'late', 'no_saved_method', 'card_expired', 'no_default_method', 'choose_lvlup_card', 'payment_returned']);
/** The next try cannot be made, and a new card changes that. */
const NO_CARD = new Set<PlanReason | null>(['no_saved_method', 'card_expired', 'no_default_method']);
const WHY: Partial<Record<PlanReason, UpcomingLine['why']>> = { card_expired: 'expired', no_default_method: 'choose' };

const RECURRING = `('weekly', 'every_2_weeks', 'every_4_weeks', 'monthly', 'every_6_months', 'yearly')`;

export const unknownPayment = (place: FamilyPlace, who = '', plan = ''): UpcomingLine => ({
  kind: 'unknown', day: null, familyId: place.familyId, schoolId: place.schoolId, who, plan, amountCents: 0, feeCents: 0, creditCents: 0, method: '', methodId: null, again: false,
});

/** SQL: this plan costs something one day, and no schedule says when. */
const NO_SCHEDULE = `ms.status::text in ('active', 'hold', 'pending_cancel', 'past_due') and (ms.next_bill_on is not null or exists (
    select 1 from plans p where p.id = ms.plan_id and p.interval::text in ${RECURRING} and p.amount_cents > 0))
  and not exists (select 1 from imported_billing_schedules s where s.membership_id = ms.id)`;
const RUNNING = `(ms.ends_on is null or ms.ends_on >= $2::date)`;

/**
 * Every school that still bills these families, with the students it is for. It is not always the
 * school a student goes to now: a student can change schools before the bill does, and then the
 * card that is charged is the one saved at the old school.
 */
export async function billedPlaces(db: Queryable, families: string[], today: string): Promise<Array<FamilyPlace & { students: string[] }>> {
  return (await db.query(
    `/* upcoming */
     select ms.family_id::text as family_id, b.location_id, coalesce(array_agg(distinct m.first_name) filter (where m.id is not null), '{}') as students
       from (select s.membership_id, s.location_id from imported_billing_schedules s
              where s.schedule_status in ('active', 'paused') and greatest(s.amount_cents, s.rate_2027_cents) > 0
             union select s.membership_id, i.location_id from recurring_billing_items i join imported_billing_schedules s on s.id = i.schedule_id
              where i.status in ('declined', 'error') and i.live_claim is not null
             union select ms.id, ms.location_id from memberships ms where ms.family_id = any($1::uuid[]) and ${NO_SCHEDULE}) b
       join memberships ms on ms.id = b.membership_id
       left join membership_members mm on mm.membership_id = ms.id left join members m on m.id = mm.member_id
      where ms.family_id = any($1::uuid[]) and ms.status::text not in ('cancelled', 'superseded', 'trial') and ${RUNNING}
      group by 1, 2 order by 1, 2`,
    [families, today],
  )).rows.map(row => ({ familyId: String(row.family_id), schoolId: String(row.location_id), students: (row.students as string[]).map(String) }));
}

/**
 * `methods` are the family's saved ones at each place, already read by the caller.
 * `places` are the ones this login may see.
 */
export async function upcomingPayments(db: Queryable, env: ChargeEnv, input: {
  /** covered: Go Ninja is paid from a method saved at LVLUP, so an old card there is no problem. */
  places: Array<FamilyPlace & { methods: FamilyMethod[]; covered?: boolean }>; now?: Date;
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
     select s.id::text as id, ms.id::text as membership_id, ms.family_id::text as family_id, s.location_id, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on,
            (select min(c.effective_on)::text from scheduled_cancellations c where c.membership_id = ms.id and c.status = 'scheduled') as cancel_on, greatest(s.paid_through_on, ms.paid_through_on)::text as paid_through,
            (select array_agg(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as members
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where ms.family_id = any($1::uuid[]) and s.schedule_status in ('active', 'paused')
        and ms.status::text not in ('cancelled', 'superseded', 'trial')`,
    [families],
  )).rows.map((row): Schedule => ({ id: String(row.id), membershipId: String(row.membership_id), cancelOn: asDay(row.cancel_on), familyId: String(row.family_id), schoolId: String(row.location_id), dueOn: asDay(row.due_on), paidThrough: asDay(row.paid_through), members: ((row.members as string[]) || []).map(String) }));
  // A plan with a price and no schedule: something is owed one day, and nobody here knows when.
  const noSchedule = (await db.query(
    `/* upcoming */
     select distinct ms.family_id::text as family_id, ms.location_id
       from memberships ms where ms.family_id = any($1::uuid[]) and ${RUNNING} and ${NO_SCHEDULE}`,
    [families, today],
  )).rows.map(row => ({ familyId: String(row.family_id), schoolId: String(row.location_id) }));
  const names = new Map((await db.query(`/* upcoming */ select id::text as id, first_name from members where family_id = any($1::uuid[])`, [families])).rows.map(row => [String(row.id), String(row.first_name || '')]));
  /** For each declined bill: the day it is tried again, or why nothing is tried on that day. */
  const tries = new Map<string, { on: string; cents: number }>();
  const stuck = new Map<string, PlanReason | null>();
  /** The credits behind each line that a credit pays. */
  const uses = new Map<UpcomingLine, string[]>();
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
    // A bill at a school that is not one of these places. Its line is not shown, and the page must not look complete.
    const hidden = lines.some(line => !seen(line.schoolId)) || mine.some(row => !seen(row.schoolId) && !charging(row.schoolId))
      || noSchedule.some(row => row.familyId === familyId && !seen(row.schoolId));
    if (hidden && !out.lines.some(line => line.familyId === familyId && line.kind === 'unknown' && !line.who)) out.lines.push(unknownPayment(places[0]));
    out.problems.push(...await problems(places, mine));
  }
  const free = await referralCredits(db as never, [...uses.values()].flat());
  for (const [line, ids] of uses) line.creditLabel = ids.length && ids.every(id => free.has(id)) ? REFERRAL_LABEL : null;
  out.lines.sort((a, b) => (a.day || '9').localeCompare(b.day || '9') || a.who.localeCompare(b.who));
  return out;

  async function familyLines(mine: Schedule[]): Promise<UpcomingLine[]> {
    const found: UpcomingLine[] = [];
    const planned = mine.filter(row => charging(row.schoolId));
    const dated = planned.filter(row => row.dueOn);
    found.push(...planned.filter(row => !row.dueOn).map(row => unknownPayment(row, whoIs(row.members))));
    if (!planned.length) return found;
    // From the next run on: what runs out before it, like a credit, is not used any more.
    let finishes = false;
    const plan = async (on: string) => {
      const { config, lines } = await planBillingRun(db, { on, since: run, promise: true, locationIds: [...LOCATION_IDS], scheduleIds: planned.map(row => row.id), env, paidBefore });
      finishes = config.finishMemberships;
      return lines;
    };
    /** Declined bills a credit pays on a day already looked at. */
    const paidBefore = new Map<string, PlanLine['creditUses']>();
    const billedOn = (line: PlanLine) => [line.billOn || line.dueOn, run].sort()[1];
    const answered = new Set<string>();
    /** The first bill at each school that waits because nobody can say which one a payment the family made is for. */
    const doubts = new Map<string, string>();
    const doubt = (line: PlanLine) => {
      if (line.action !== 'decide' || line.reason === 'partial_payment' || !line.openPayments.some(payment => payment.source === 'ledger')) return;
      doubts.set(line.locationId, [doubts.get(line.locationId) || line.billOn, line.billOn].sort()[0]);
    };
    /** The holds of the plans with a declined bill, by schedule. */
    const holds = new Map<string, Hold[]>();
    const add = (line: PlanLine, on: string) => {
      const key = line.itemId || `${line.scheduleId}:${line.dueOn}`;
      if (answered.has(key)) return;
      answered.add(key);
      const base = {
        day: on, familyId: line.familyId || '', schoolId: line.locationId, who: whoIs(line.memberIds), plan: line.planName, amountCents: line.totalCents, feeCents: line.feeCents,
        creditCents: line.creditCents, method: line.method?.label || '', methodId: line.method?.profileId || null, again: line.kind === 'retry',
      };
      const place = { familyId: base.familyId, schoolId: line.locationId };
      doubt(line);
      // The membership is over by then, so that morning takes nothing. A bill moved past the end is not collected, and a person settles a declined one.
      const ends = planned.find(row => row.id === line.scheduleId)?.cancelOn;
      if (finishes && ends && on >= ends) { if (line.kind === 'retry') found.push(unknownPayment(place, base.who, base.plan)); return; }
      // A hold on any morning before that try can put it off, so the day is not promised. The bill is still owed.
      const held = line.kind === 'retry' && (holds.get(line.scheduleId) || []).some(hold => hold.startOn <= on && (!hold.endOn || hold.endOn >= run));
      if (line.blockedBy || line.deskOnly || (held && line.reason !== 'account_credit')) found.push(unknownPayment(place, base.who, base.plan));
      // The school's daily limit is about how much is sent in one morning. The bill is due that day all the
      // same. One that has already waited since an earlier day may need a person, so no day is promised.
      else if (line.action === 'charge' || (line.reason === 'over_day_cap' && (line.kind === 'retry' ? line.retryOn! : line.billOn) >= today)) {
        found.push({ kind: 'charge', ...base });
        if (line.itemId) tries.set(line.itemId, { on, cents: line.totalCents });
      }
      else if (line.reason === 'account_credit') {
        found.push({ kind: 'covered', ...base, amountCents: 0, feeCents: 0, method: '', methodId: null });
        if (line.itemId) paidBefore.set(line.itemId, line.creditUses);
      }
      else if (line.reason === 'pays_in_person') found.push({ kind: 'in_person', ...base, method: '', methodId: null, feeCents: 0, amountCents: line.tuitionCents });
      // The family has a card. The school has to say which one is charged.
      else if (line.action === 'no_method' && line.reason !== 'choose_lvlup_card') found.push({ kind: 'no_card', ...base, why: WHY[line.reason!] || 'none' });
      // A person looks at this one first, so neither the day nor the amount is certain.
      else found.push(unknownPayment(place, base.who, base.plan));
      if (line.creditCents) uses.set(found.at(-1)!, line.creditUses.map(use => use.creditId));
    };

    // Every day something can happen, from one look at the whole time.
    const ahead = await plan([through, run].sort()[1]);
    const days = new Set<string>(ahead.some(line => line.kind === 'retry' || line.dueOn <= run) ? [run] : []);
    for (const line of ahead) for (const day of [line.billOn, line.dueOn, line.until, line.moveTo, line.retryOn]) if (day && day > run && day <= through) days.add(day);
    // A declined bill waits while its membership is on hold, and the run looks at it again the morning after.
    const waiting = new Map(ahead.filter(line => line.kind === 'retry').map(line => [line.itemId!, line]));
    if (waiting.size) {
      const theirs = planned.filter(row => [...waiting.values()].some(line => line.scheduleId === row.id));
      const byMembership = await loadHolds(db, theirs.map(row => row.membershipId));
      for (const row of theirs) holds.set(row.id, byMembership.get(row.membershipId) || []);
      for (const hold of [...holds.values()].flat()) {
        const after = hold.endOn ? addDays(hold.endOn, 1) : '';
        if (after > run && after <= through) days.add(after);
      }
    }
    const paused = new Map<string, PlanLine>();
    const holding = new Set<string>();
    const open = new Map<string, PlanLine>();
    /** Plans that cost nothing on the last day this page looked at. */
    const free = new Set<string>();
    /** Reads one day, for one plan or for all, and says when each plan that had nothing that day comes next. */
    const look = async (on: string, only = ''): Promise<Map<string, string>> => {
      const next = new Map<string, string>();
      for (const line of await plan(on)) {
        if (only && line.scheduleId !== only) continue;
        if (line.kind === 'retry') {
          if (line.reason === 'on_hold') paused.set(line.itemId!, line);
          if (line.retryOn && line.retryOn <= on && !stuck.has(line.itemId!)) stuck.set(line.itemId!, line.reason);
          if (line.action === 'charge' || line.reason === 'over_day_cap') add(line, on);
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
          doubt(line);
          if (answered.has(`${line.scheduleId}:${line.dueOn}`)) continue;
          open.set(line.scheduleId, line);
          if (line.nextOn) next.set(line.scheduleId, line.nextOn);
          continue;
        }
        if (OVER.has(line.reason)) { answered.add(line.scheduleId); continue; }
        if (line.reason === 'no_charge') free.add(line.scheduleId); else free.delete(line.scheduleId);
        if (PASSED.has(line.reason)) { const day = line.moveTo || line.nextOn; if (day) next.set(line.scheduleId, day); continue; }
        if (billedOn(line) === on) add(line, on);
      }
      return next;
    };
    let last = new Map<string, string>();
    for (const day of [...days].sort()) last = new Map([...last, ...await look(day)]);

    // A plan whose next payment is further away, like one that is paid by the year, or paid ahead.
    const hasLine = (id: string) => answered.has(id) || holding.has(id) || [...answered].some(key => key.startsWith(`${id}:`));
    for (const row of dated.filter(row => !hasLine(row.id))) {
      let day = [row.dueOn!, last.get(row.id) || '', row.paidThrough ? addDays(row.paidThrough, 1) : ''].sort()[2];
      for (let step = 0; step < 4 && day > through && !hasLine(row.id); step += 1) {
        const next = (await look(day, row.id)).get(row.id);
        day = next && next > day ? next : '';
      }
      // Not found, and it does cost something. So nobody may read that nothing is scheduled.
      if (!hasLine(row.id) && !open.has(row.id) && !free.has(row.id)) found.push(unknownPayment(row, whoIs(row.members)));
    }
    for (const [id, line] of open) if (!hasLine(id)) found.push(unknownPayment({ familyId: line.familyId || '', schoolId: line.locationId }, whoIs(line.memberIds), line.planName));
    // Still owed, and no run on this page takes it. Nobody may read that all is well.
    for (const [id, line] of paused) if (!answered.has(id)) found.push(unknownPayment({ familyId: line.familyId || '', schoolId: line.locationId }, whoIs(line.memberIds), line.planName));
    // That payment may be for any bill after it as well, and then the run does not charge it.
    const certain = found.map(line => (line.kind === 'charge' && line.day! > (doubts.get(line.schoolId) || '9') ? unknownPayment(line, line.who, line.plan) : line));
    // Two open questions about one student are one thing to ask the school.
    return certain.filter((line, i) => line.kind !== 'unknown' || certain.findIndex(other => other.kind === 'unknown' && other.schoolId === line.schoolId && other.who === line.who) === i);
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
      // Each payment that did not go through is said, with the child's name when there is more than one.
      const bads = failed.filter(row => row.schoolId === place.schoolId);
      if (bads.length) {
        for (const bad of bads) found.push({ kind: 'declined', ...base, method: bad.method, methodId: bad.methodId, expMonth: null, expYear: null, declinedOn: bad.on, declinedCents: bad.cents, retryOn: bad.again?.on ?? null, retryCents: bad.again?.cents ?? null, then: bad.then, who: bad.who || (bads.length > 1 ? bad.child : '') });
        continue;
      }
      const stuck = dues.find(line => line.kind === 'no_card' && line.why === 'expired');
      const usable = place.methods.filter(method => !method.expired);
      const cardOf = (methods: FamilyMethod[]) => methods.find(method => method.isDefault) || methods[0];
      const old = stuck ? cardOf(place.methods.filter(method => method.methodType === 'card'))
        // Nobody can say when the next payment is, but none of their cards works.
        : !place.covered && place.methods.length && !usable.length && here.some(line => line.kind === 'unknown') && mine.some(row => row.schoolId === place.schoolId) ? cardOf(place.methods) : null;
      if (!old) continue;
      found.push({
        kind: old.expired ? 'expired' : 'expires_before_next', ...base, ...(stuck ? { nextOn: stuck.day, nextCents: stuck.amountCents } : {}),
        method: savedMethodLabel(old.brand, old.last4, old.methodType), methodId: old.id, expMonth: old.expMonth, expYear: old.expYear, declinedOn: null, declinedCents: null, retryOn: null, retryCents: null, then: null, who: '',
      });
    }
    return found;
  }

  /**
   * Payments that were really tried and did not go through: the same ones Failed payments counts as
   * declined (see `refused` in failed-payments.ts). Not one the cardholder disputed, not one GymDesk
   * may have, and not one the family has already saved another card for.
   *
   * The amount is the one that was tried. A credit added since only changes the next try. The card is
   * named only when it is this family's: a student can have moved here after another household's was tried.
   */
  async function failedBills(mine: Schedule[]) {
    const open = !mine.length ? [] : (await db.query(
      `/* upcoming */
       select i.id::text as id, i.location_id, i.bill_date::text as bill_date, coalesce((i.attempted_at at time zone 'America/Chicago')::date, i.first_failed_on, i.bill_date)::text as tried_on, i.total_cents, i.method_label, i.payment_profile_id::text as profile_id,
              exists (select 1 from payment_profiles pp where pp.id = i.payment_profile_id and (pp.family_id = any($2::uuid[])
                or exists (select 1 from payment_profile_links ppl where ppl.profile_id = pp.id and ppl.family_id = any($2::uuid[])))) as ours
         from recurring_billing_items i
        where i.schedule_id = any($1::uuid[]) and (i.needs_staff or i.retry_on is not null)
          and ((i.status = 'declined' and i.reason is distinct from 'payment_disputed') or (i.status = 'error' and i.first_failed_on is not null))
        order by i.bill_date desc`,
      [mine.map(row => row.id), await householdIds(db, families)],
    )).rows;
    if (!open.length) return [];
    const { lines } = await planBillingRun(db, { on: run, since: run, locationIds: [...LOCATION_IDS], scheduleIds: mine.map(row => row.id), env });
    return open.flatMap(row => {
      const line = lines.find(item => item.itemId === row.id);
      if (!line || line.action === 'settle' || line.gymdeskShows || line.gymdeskPaid.length || line.newMethod || !(NEEDS_CARD.has(line.reason) || line.reason === 'on_hold')) return [];
      const again = tries.get(String(row.id)) || null, why = stuck.has(String(row.id)) ? stuck.get(String(row.id))! : line.reason;
      return [{
        schoolId: String(row.location_id), on: asDay(row.tried_on)!, cents: Number(row.total_cents), again, child: whoIs(line.memberIds),
        then: again ? 'try_again' as const : NO_CARD.has(why) ? 'new_card' as const : why === 'retry_later' ? null : 'school' as const,
        ...(row.ours === true ? { method: String(row.method_label || ''), methodId: String(row.profile_id), who: '' } : { method: '', methodId: null, who: whoIs(line.memberIds) }),
      }];
    });
  }
}
