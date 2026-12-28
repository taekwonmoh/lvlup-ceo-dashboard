/**
 * Credits on tuition, from a student's profile.
 *
 *   GET   /v1/tuition-credits?memberId=      upcoming payments, where a credit can go, and the credits with their history
 *   POST  /v1/tuition-credits                { memberId, appliesTo, scheduleId, dueOn, locationId, amountCents, reason }
 *           without confirm: what it would do. With { confirm: true, expectedCents, requestKey }: adds it.
 *   POST  /v1/tuition-credits/:id/cancel     { reason }   cancels what is not used yet
 *
 * What is shown comes from the plan the morning run makes, so the amounts are the ones that
 * will be charged. Needs the billing switch (money-routes.ts) and covers the login's own
 * schools. The tuition price never changes here, and nothing here charges a card.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { addDays } from './billing.ts';
import { planFamily } from './billing-family.ts';
import { schoolsTakenOver } from './billing-next-run.ts';
import { planBillingRun, type PlanLine } from './billing-plan.ts';
import { findCardPayload } from './card-guard.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { insertCredit, staffId } from './rollover-routes.ts';
import { platformRoleOf } from './scope.ts';
import type { TuitionLot } from './tuition-credits.ts';

/** $5,000. Past that somebody typed too many zeros. */
const MOST_CENTS = 500_000;
/** How far ahead payments are listed. */
const DAYS_AHEAD = 190;
const PAYMENTS_SHOWN = 6;

export function isTuitionCreditPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'tuition-credits') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  return method === 'POST' && parts.length === 4 && parts[3] === 'cancel';
}

type Schedule = { id: string; locationId: string; familyId: string; mine: boolean; madeHere: boolean; memberIds: string[]; firstNames: string[]; dueOn: string | null };
type Student = { id: string; familyId: string; locationId: string; firstName: string; name: string; schedules: Schedule[] };

/** The student, and every active tuition schedule of theirs and of the family that pays it. */
async function loadStudent(db: Queryable, actor: Actor, rawId: string): Promise<Student> {
  const row = (await db.query(
    `select id::text as id, family_id::text as family_id, location_id, first_name, btrim(concat_ws(' ', first_name, last_name)) as name from members where id = $1`, [assertUuid(rawId)])).rows[0];
  const schedules = row ? (await db.query(
    `with mine as (select ms.id, ms.family_id from membership_members mm join memberships ms on ms.id = mm.membership_id where mm.member_id = $1)
     select s.id::text as id, s.location_id, s.source = 'crm' as made_here, ms.family_id::text as family_id, ms.id in (select id from mine) as mine, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on,
            (select array_agg(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as member_ids,
            (select array_agg(m.first_name order by m.first_name) from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id) as first_names
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.schedule_status = 'active' and (ms.id in (select id from mine) or ms.family_id in (select family_id from mine) or ms.family_id = $2)
      order by 5 nulls last, 1`, [row.id, row.family_id])).rows.map((item): Schedule => ({
    id: String(item.id), locationId: String(item.location_id), familyId: String(item.family_id), mine: item.mine === true, madeHere: item.made_here === true, dueOn: asDay(item.due_on),
    memberIds: ((item.member_ids as unknown[]) || []).map(String), firstNames: ((item.first_names as unknown[]) || []).map(String),
  })) : [];
  if (!row || ![String(row.location_id), ...schedules.filter(item => item.mine).map(item => item.locationId)].some(id => canSeeLocation(actor, id))) {
    throw new CrmError(404, 'not_found', 'That student was not found.');
  }
  return { id: String(row.id), familyId: String(row.family_id), locationId: String(row.location_id), firstName: String(row.first_name || ''), name: String(row.name || ''), schedules };
}

/** The family's bills as the run will see them, up to the last day shown. */
async function planAhead(db: Queryable, student: Student, today: string, tryCredit?: TuitionLot): Promise<PlanLine[]> {
  if (!student.schedules.length) return [];
  const last = student.schedules.filter(row => row.mine && row.dueOn).map(row => row.dueOn!).sort().reverse()[0] || today;
  const on = [addDays(today, DAYS_AHEAD), last].sort()[1];
  const plan = await planBillingRun(db, {
    on, since: today, locationIds: [...new Set(student.schedules.map(row => row.locationId))], scheduleIds: student.schedules.map(row => row.id), tryCredit,
  });
  return plan.lines;
}

/** Nothing is collected for these, so no credit goes on them. */
export const NOT_OWED = new Set(['gymdesk_payment', 'crm_payment', 'already_paid', 'already_handled', 'no_charge', 'skipped_by_staff', 'on_hold', 'cancelled', 'no_membership',
  'paused', 'trial', 'replaced', 'no_active_student', 'change_waiting', 'two_schedules', 'unknown_cadence', 'before_start']);

export type CreditPayment = {
  scheduleId: string; dueOn: string; billOn: string; planName: string; memberNames: string; locationId: string; mine: boolean;
  /** The regular price. */
  priceCents: number;
  /** Staff changed the price of this one payment. Null when they did not. */
  oncePriceCents: number | null;
  creditCents: number;
  feeCents: number;
  /** What will be collected. */
  totalCents: number;
  /** Tried before and declined, or waiting for a person. */
  waiting: boolean;
  /** False while GymDesk or the desk still takes it. The amounts above are then not what the family pays. */
  chargedHere: boolean;
};

function paymentOf(line: PlanLine, student: Student): CreditPayment {
  const before = line.tuitionCents + line.creditCents;
  return {
    scheduleId: line.scheduleId, dueOn: line.dueOn, billOn: line.billOn, planName: line.planName, memberNames: line.memberNames, locationId: line.locationId,
    mine: student.schedules.some(row => row.mine && row.id === line.scheduleId),
    priceCents: line.priceCents, oncePriceCents: line.kind === 'due' && before !== line.priceCents && !line.deskPaidCents ? before : null,
    creditCents: line.creditCents, feeCents: line.feeCents, totalCents: line.split ? line.tuitionCents + line.feeCents : line.totalCents, waiting: line.kind === 'retry',
    chargedHere: !takenElsewhere(line),
  };
}

/** The school has no start date, billing is off there, or this bill is from before the start. Like whoCollects in billing-price.ts. */
const takenElsewhere = (line: PlanLine) => line.reason === 'before_start' || line.blockedBy === 'no_start_date' || line.blockedBy === 'school_billing_off';

const owed = (line: PlanLine) => !NOT_OWED.has(line.reason || '');

function upcoming(lines: PlanLine[], student: Student, actor: Actor): CreditPayment[] {
  const seen = new Map<string, number>();
  return lines.filter(line => line.kind !== 'share' && owed(line) && canSeeLocation(actor, line.locationId)).map(line => paymentOf(line, student))
    .sort((a, b) => a.dueOn.localeCompare(b.dueOn) || Number(b.mine) - Number(a.mine))
    .filter(row => {
      seen.set(row.scheduleId, (seen.get(row.scheduleId) || 0) + 1);
      return seen.get(row.scheduleId)! <= PAYMENTS_SHOWN;
    });
}

/** The first bill of these schedules from today on that is really going to be collected. */
const nextOwed = (lines: PlanLine[], mine: Set<string>, today: string, actor: Actor, through = '9999-12-31') =>
  lines.filter(row => row.kind === 'due' && row.billOn >= today && row.dueOn <= through && mine.has(row.scheduleId) && owed(row) && canSeeLocation(actor, row.locationId))
    .sort((a, b) => a.billOn.localeCompare(b.billOn))[0];

/**
 * A student's next payment as the morning run will make it, with any credit, one-time price, and
 * card fee, and what pays for it. Null when nothing is due in the next `days`.
 */
export async function nextPaymentOf(db: Queryable, actor: Actor, memberId: string, today: string, days = 100) {
  const student = await loadStudent(db, actor, memberId);
  const mine = new Set(student.schedules.filter(row => row.mine).map(row => row.id));
  if (!mine.size) return null;
  const due = student.schedules.filter(row => row.mine && row.dueOn).map(row => row.dueOn!).sort()[0] || today;
  const plan = await planBillingRun(db, {
    on: [addDays(today, days), due].sort()[1], since: today, locationIds: [...new Set(student.schedules.map(row => row.locationId))], scheduleIds: student.schedules.map(row => row.id),
  });
  const line = nextOwed(plan.lines, mine, today, actor);
  if (!line) return null;
  // The plan looks months ahead, and calls every cash bill before the last one unpaid.
  const byHand = takenElsewhere(line) || line.reason === 'pays_in_person' || line.reason === 'unpaid_in_person';
  return {
    on: line.billOn, amountCents: line.totalCents,
    /** In that amount: the card or bank fee, where the school passes it on. */
    feeCents: line.feeCents,
    bank: !byHand && line.method?.type === 'bank',
    how: line.split ? 'split' as const : String(line.noMethod || line.reason || '').startsWith('split_') ? 'unknown' as const : byHand ? 'desk' as const : line.method ? 'saved' as const : line.noMethod && line.noMethod !== 'choose_lvlup_card' ? 'none' as const : 'unknown' as const,
    methodLabel: byHand ? '' : line.method?.label || '',
  };
}

/**
 * The day of that same next payment for every student of these schools, for a list. Student id to day,
 * and a student with nothing to collect is not in it. One plan for everybody. The few whose first bill
 * is further away than that, like a family that paid the year ahead, get one more.
 */
export async function nextPaymentDays(db: Queryable, actor: Actor, locationIds: string[], today: string, days = 100): Promise<Map<string, string>> {
  const rows = (await db.query(
    `with who as (select id, family_id from members where location_id = any($1::text[]) and status::text not in ('cancelled', 'inactive')),
          mine as (select mm.member_id, ms.id, ms.family_id from membership_members mm join memberships ms on ms.id = mm.membership_id where mm.member_id in (select id from who))
     select s.id::text as id, ms.family_id::text as family_id, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on,
            (select array_agg(mine.member_id::text) from mine where mine.id = ms.id) as member_ids
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.schedule_status = 'active' and (ms.family_id in (select family_id from who) or ms.family_id in (select family_id from mine))`, [locationIds])).rows;
  const theirs = new Map<string, { ids: Set<string>; first: string }>();
  for (const row of rows) {
    const due = asDay(row.due_on);
    for (const id of (row.member_ids as string[] | null) || []) {
      const one = theirs.get(id) || { ids: new Set<string>(), first: '' };
      one.ids.add(String(row.id));
      if (due && (!one.first || due < one.first)) one.first = due;
      theirs.set(id, one);
    }
  }
  const near = addDays(today, days);
  const found = new Map<string, string>();
  const look = async (students: Array<[string, { ids: Set<string>; first: string }]>, on: string, scheduleIds: string[]) => {
    if (!students.length) return;
    const { lines } = await planBillingRun(db, { on, since: today, locationIds: [...LOCATION_IDS], scheduleIds });
    const byId = new Map<string, PlanLine[]>();
    for (const line of lines) byId.set(line.scheduleId, [...(byId.get(line.scheduleId) || []), line]);
    for (const [id, one] of students) {
      const line = nextOwed([...one.ids].flatMap(schedule => byId.get(schedule) || []), one.ids, today, actor, [near, one.first].sort()[1]);
      if (line) found.set(id, line.billOn);
    }
  };
  const far = [...theirs].filter(([, one]) => one.first > near);
  await look([...theirs].filter(([, one]) => one.first <= near), near, rows.map(row => String(row.id)));
  const farIds = new Set(far.flatMap(([, one]) => [...one.ids]));
  const families = new Set(rows.filter(row => farIds.has(String(row.id))).map(row => String(row.family_id)));
  await look(far, far.map(([, one]) => one.first).sort().reverse()[0] || near, rows.filter(row => families.has(String(row.family_id))).map(row => String(row.id)));
  return found;
}

export type CreditChoice = {
  appliesTo: 'payment' | 'student' | 'family';
  locationId: string;
  scheduleId: string | null;
  dueOn: string | null;
  /** The students a credit for the family can be used for. */
  names: string[];
  /** The most a credit for one payment can be. */
  mostCents: number;
};

function choicesFor(student: Student, payments: CreditPayment[], actor: Actor): CreditChoice[] {
  const mine = [...new Set(student.schedules.filter(row => row.mine).map(row => row.locationId))].filter(id => canSeeLocation(actor, id));
  // Nobody is billed yet. The credit waits for the first payment.
  const schools = mine.length ? mine : canSeeLocation(actor, student.locationId) ? [student.locationId] : [];
  const family = schools.flatMap((locationId): CreditChoice[] => {
    const names = [...new Set(student.schedules.filter(row => row.locationId === locationId).flatMap(row => row.firstNames))].sort();
    const kids = new Set(student.schedules.filter(row => row.locationId === locationId).flatMap(row => row.memberIds));
    return kids.size > 1 ? [{ appliesTo: 'family', locationId, scheduleId: null, dueOn: null, names, mostCents: MOST_CENTS }] : [];
  });
  return [
    ...payments.filter(row => row.mine && row.chargedHere && row.totalCents > 0).map((row): CreditChoice => ({
      appliesTo: 'payment', locationId: row.locationId, scheduleId: row.scheduleId, dueOn: row.dueOn, names: [], mostCents: Math.min(MOST_CENTS, row.totalCents - row.feeCents),
    })),
    ...schools.map((locationId): CreditChoice => ({ appliesTo: 'student', locationId, scheduleId: null, dueOn: null, names: [student.firstName], mostCents: MOST_CENTS })),
    ...family,
  ];
}

/** This student's credits and the family's, newest first, with everything that happened to each. */
async function loadCredits(db: Queryable, student: Student, actor: Actor, today: string) {
  const families = [...new Set([student.familyId, ...student.schedules.filter(row => row.mine).map(row => row.familyId)])];
  const rows = (await db.query(
    `select c.id::text as id, c.member_id::text as member_id, c.schedule_id::text as schedule_id, c.due_on::text as due_on, c.location_id, c.amount_cents, c.remaining_cents,
            c.reason, c.note, c.expires_on::text as expires_on, c.voided, c.void_reason,
            (select jsonb_agg(jsonb_build_object('action', e.action, 'cents', abs(e.amount_cents), 'remainingCents', e.remaining_cents, 'note', e.note, 'by', e.actor_email,
                      'on', to_char(e.created_at at time zone 'America/Chicago', 'YYYY-MM-DD'), 'billDate', e.bill_date,
                      'planName', (select s.plan_name from imported_billing_schedules s where s.id = e.schedule_id),
                      'memberNames', (select string_agg(m.first_name, ', ' order by m.first_name) from imported_billing_schedules s
                                        join membership_members mm on mm.membership_id = s.membership_id join members m on m.id = mm.member_id where s.id = e.schedule_id))
                    order by e.created_at, e.id)
               from tuition_credit_events e where e.credit_id = c.id) as events
       from tuition_credits c
      where c.member_id = $1 or (c.member_id is null and c.family_id = any($2::uuid[]))
      order by c.created_at desc, c.id limit 100`,
    [student.id, families],
  )).rows;
  return rows.filter(row => canSeeLocation(actor, String(row.location_id))).map(row => {
    const amountCents = Number(row.amount_cents);
    const remainingCents = Number(row.remaining_cents);
    const expired = !!row.expires_on && String(row.expires_on) < today;
    return {
      id: String(row.id),
      owner: row.schedule_id ? 'payment' as const : row.member_id ? 'student' as const : 'family' as const,
      dueOn: asDay(row.due_on),
      locationId: String(row.location_id),
      amountCents,
      remainingCents: row.voided ? 0 : remainingCents,
      kind: String(row.reason),
      note: String(row.note || ''),
      expiresOn: asDay(row.expires_on),
      status: row.voided ? 'canceled' as const : !remainingCents ? 'used' as const : expired ? 'expired' as const : remainingCents < amountCents ? 'partly_used' as const : 'unused' as const,
      canCancel: !row.voided && remainingCents > 0,
      events: Array.isArray(row.events) ? row.events : [],
    };
  });
}

/**
 * Schools with payments the billing run does not collect yet, so a credit here does not change
 * those. GymDesk collects them until the CRM bills the school, or the desk does when the membership was made here.
 */
async function notHere(db: Queryable, lines: PlanLine[], student: Student, actor: Actor, today: string) {
  const takenOver = await schoolsTakenOver(db, today);
  const early = lines.filter(line => takenElsewhere(line) && canSeeLocation(actor, line.locationId));
  const schools = (madeHere: boolean) => [...new Set(early.filter(line => isMadeHere(student, line) === madeHere).map(line => line.locationId))];
  return { gymdeskCollects: schools(false).filter(id => !takenOver(id)), deskCollects: schools(true) };
}

const isMadeHere = (student: Student, line: PlanLine) => student.schedules.some(row => row.id === line.scheduleId && row.madeHere);

async function view(db: Queryable, actor: Actor, memberId: string, today: string) {
  const student = await loadStudent(db, actor, memberId);
  const lines = await planAhead(db, student, today);
  const payments = upcoming(lines, student, actor);
  const credits = await loadCredits(db, student, actor, today);
  return {
    memberId: student.id,
    firstName: student.firstName,
    payments,
    choices: choicesFor(student, payments, actor),
    credits,
    leftCents: credits.filter(row => row.canCancel && row.status !== 'expired').reduce((sum, row) => sum + row.remainingCents, 0),
    ...await notHere(db, lines, student, actor, today),
  };
}

function cleanReason(value: unknown): string {
  const reason = String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (!reason) throw new CrmError(400, 'note_required', 'Add a short note about why.');
  if (findCardPayload({ reason }) || /(\d[ -]?){13,}/.test(reason)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  return reason;
}

const dollars = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

async function addCredit(pool: SqlPool, actor: Actor, body: Record<string, unknown>, today: string) {
  const db = pool as unknown as Queryable;
  const amountCents = Number(body.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MOST_CENTS) throw new CrmError(400, 'bad_amount', 'Enter a credit from $0.01 to $5,000.');
  const reason = cleanReason(body.reason);
  const requestKey = String(body.requestKey || '');
  if (body.confirm === true && !isUuid(requestKey)) throw new CrmError(400, 'confirm_required', 'Look at what the credit does before adding it.');
  const student = await loadStudent(db, actor, String(body.memberId || ''));
  if (body.confirm !== true) return { status: 200, body: { added: false, charged: false, ...(await creditEffect(db, actor, student, body, amountCents, today)).effect } };
  // The same press of the button, sent twice, is one credit.
  let creditId = await savedAlready(db, requestKey, student);
  if (!creditId) {
    try {
      const { lot, effect } = await creditEffect(db, actor, student, body, amountCents, today);
      if (Number(body.expectedCents ?? -1) !== (effect.lowered[0]?.totalCents ?? -1)) {
        throw new CrmError(409, 'changed', 'The payment changed since you looked. Nothing was added.', effect);
      }
      creditId = await saveCredit(pool, actor, { ...lot, reason, requestKey, amountCents });
    } catch (err) {
      creditId = await savedAlready(db, requestKey, student);
      if (!creditId) throw err;
    }
  }
  await refreshed(pool, student.schedules.map(item => item.familyId), today);
  return { status: 201, body: { creditId, added: true, charged: false, ...(await view(db, actor, student.id, today)) } };
}

/** What this credit would do to the coming payments. Reads only. */
async function creditEffect(db: Queryable, actor: Actor, student: Student, body: Record<string, unknown>, amountCents: number, today: string) {
  const appliesTo = String(body.appliesTo || '');
  const scheduleId = body.scheduleId == null ? null : String(body.scheduleId);
  const dueOn = body.dueOn == null ? null : String(body.dueOn);
  const locationId = String(body.locationId || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const before = await planAhead(db, student, today);
  const choice = choicesFor(student, upcoming(before, student, actor), actor).find(row => row.appliesTo === appliesTo && row.locationId === locationId
    && (appliesTo !== 'payment' || (row.scheduleId === scheduleId && row.dueOn === dueOn)));
  if (!choice) {
    const line = before.find(row => row.scheduleId === scheduleId && row.dueOn === dueOn);
    if (appliesTo === 'payment' && line && takenElsewhere(line)) {
      throw isMadeHere(student, line)
        ? new CrmError(409, 'desk_collects', 'The desk takes that payment by hand, so a credit cannot go on it. Choose the next payments, until it is used up. Nothing was changed.')
        : (await schoolsTakenOver(db, today))(line.locationId)
          ? new CrmError(409, 'before_start', 'That payment was due before billing started here, so a credit cannot go on it. Choose the next payments, until it is used up. Nothing was changed.')
        : new CrmError(409, 'gymdesk_collects', 'GymDesk still collects that payment. Lower it there, or choose the next payments, until it is used up. Nothing was changed.');
    }
    throw new CrmError(409, 'not_there', appliesTo === 'payment' ? 'That payment cannot take a credit any more. Load the profile again. Nothing was changed.' : 'Choose what the credit is for.');
  }
  if (amountCents > choice.mostCents) {
    throw new CrmError(400, 'too_much', `Only ${dollars(choice.mostCents)} is left to pay on that payment. Enter less, or keep the credit for the next payments.`, { mostCents: choice.mostCents });
  }
  const forFamily = appliesTo === 'family';
  const familyId = forFamily ? student.schedules.find(row => row.mine && row.locationId === locationId)?.familyId || student.familyId : student.familyId;
  const lot: TuitionLot = {
    id: 'new', familyId, memberId: forFamily ? null : student.id, scheduleId: choice.scheduleId, dueOn: choice.dueOn, locationId, expiresOn: null,
    createdAt: new Date(8.64e15).toISOString(), left: amountCents,
  };
  const was = new Map(before.map(line => [`${line.kind}:${line.scheduleId}:${line.dueOn}`, line.creditCents]));
  const lowered = (await planAhead(db, student, today, lot))
    .map(line => ({ line, addedCents: line.creditCents - (was.get(`${line.kind}:${line.scheduleId}:${line.dueOn}`) ?? 0) }))
    .filter(row => owed(row.line) && !takenElsewhere(row.line) && row.addedCents > 0).sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn))
    .map(row => ({ ...paymentOf(row.line, student), addedCents: row.addedCents }));
  const usedCents = lowered.reduce((sum, row) => sum + row.addedCents, 0);
  return { lot, effect: { appliesTo, locationId, amountCents, lowered, laterCents: Math.max(0, amountCents - usedCents) } };
}

async function savedAlready(db: Queryable, requestKey: string, student: Student): Promise<string | null> {
  const row = (await db.query(`select id::text as id, member_id::text as member_id, family_id::text as family_id from tuition_credits where request_key = $1`, [requestKey])).rows[0];
  if (!row) return null;
  if (row.member_id !== student.id && !student.schedules.some(item => item.familyId === row.family_id) && row.family_id !== student.familyId) {
    throw new CrmError(409, 'conflict', 'Load the profile again. Nothing was added.');
  }
  return String(row.id);
}

function saveCredit(pool: SqlPool, actor: Actor, credit: TuitionLot & { reason: string; requestKey: string; amountCents: number }): Promise<string> {
  return withTx(pool, async client => {
    if (credit.scheduleId) {
      // The run locks the same row before it charges, so the payment is either still open here or already gone.
      const row = (await client.query(
        `select coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due_on from imported_billing_schedules s where s.id = $1 and s.schedule_status = 'active' for update`,
        [credit.scheduleId],
      )).rows[0];
      const bill = (await client.query(`select status, needs_staff from recurring_billing_items where schedule_id = $1 and bill_date = $2::date for update`, [credit.scheduleId, credit.dueOn])).rows[0];
      const open = bill ? ['declined', 'error'].includes(bill.status) || (bill.status === 'skipped' && bill.needs_staff) || (bill.status === 'planned' && row?.due_on <= credit.dueOn!) : row?.due_on <= credit.dueOn!;
      if (!row || !open) throw new CrmError(409, 'changed', 'That payment was just billed. Load the profile again. Nothing was added.');
    }
    const id = await insertCredit(client as any, {
      familyId: credit.familyId, memberId: credit.memberId, locationId: credit.locationId!, amountCents: credit.amountCents, reason: 'manual_staff', expiresOn: null,
      issuedBy: await staffId(client as any, String(actor.email || '')), actorEmail: actor.email, note: credit.reason, scheduleId: credit.scheduleId, dueOn: credit.dueOn, requestKey: credit.requestKey,
    });
    await audit(client, actor, 'tuition_credit_issued', id, credit.locationId!, {
      amountCents: credit.amountCents, reason: credit.reason, familyId: credit.familyId, memberId: credit.memberId, scheduleId: credit.scheduleId, dueOn: credit.dueOn,
    });
    return id;
  });
}

function audit(client: Sql, actor: Actor, action: string, id: string, locationId: string, detail: Record<string, unknown>) {
  return client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'tuition_credit', $3, $4, $5::jsonb)`,
    [actor.email, action, id, locationId, JSON.stringify(detail)],
  );
}

/** A family asked to fix their card is told what is owed now, with the credit taken off. */
async function refreshRescues(pool: SqlPool, familyIds: string[], today: string) {
  const open = (await pool.query(
    `select r.id, i.id::text as item_id, i.schedule_id::text as schedule_id
       from declined_card_rescues r join recurring_billing_items i on i.id = r.recurring_item_id
      where r.family_id = any($1::uuid[]) and r.status in ('open', 'card_updated') and i.status in ('declined', 'error', 'skipped')`,
    [familyIds],
  )).rows;
  for (const row of open) {
    const line = (await planFamily(pool, { scheduleId: row.schedule_id, on: today })).lines.find(item => item.itemId === row.item_id);
    if (line?.totalCents) await pool.query(`update declined_card_rescues set amount_cents = $2, updated_at = now() where id = $1 and amount_cents <> $2`, [row.id, line.totalCents]);
  }
}

/** The credit is already saved, so a problem here is not an answer to the person who added it. */
function refreshed(pool: SqlPool, familyIds: string[], today: string) {
  return refreshRescues(pool, familyIds, today).catch(err => console.error('card rescue amounts were not refreshed', (err as Error).message));
}

async function cancelCredit(pool: SqlPool, actor: Actor, rawId: string, body: Record<string, unknown>, today: string) {
  const reason = cleanReason(body.reason);
  let familyId = '';
  const done = await withTx(pool, async client => {
    const row = (await client.query(`select id::text as id, family_id, location_id, remaining_cents, voided from tuition_credits where id = $1 for update`, [assertUuid(rawId)])).rows[0];
    if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'That credit was not found.');
    if (row.voided) throw new CrmError(409, 'already_canceled', 'That credit was already canceled.');
    const cents = Number(row.remaining_cents);
    if (!cents) throw new CrmError(409, 'already_used', 'That credit was already used. Nothing was changed.');
    // What was used stays used. Only the rest is canceled.
    await client.query(`update tuition_credits set voided = true, remaining_cents = 0, voided_at = now(), voided_by = $2, void_reason = $3 where id = $1`, [row.id, actor.email, reason]);
    await client.query(
      `insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, actor_email, note) values ($1, $2, 'voided', $3, 0, $4, $5)`,
      [row.id, row.family_id, -cents, actor.email, reason],
    );
    await audit(client, actor, 'tuition_credit_canceled', String(row.id), String(row.location_id), { amountCents: cents, reason });
    familyId = String(row.family_id);
    return { creditId: String(row.id), canceledCents: cents, charged: false };
  });
  await refreshed(pool, [familyId], today);
  return done;
}

export async function handleTuitionCredits(ctx: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; now?: Date;
}): Promise<{ status: number; body: unknown }> {
  const { actor, pool, parts, body } = ctx;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (platformRoleOf(actor) === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open credits.');
  const today = chicagoToday(ctx.now);
  try {
    if (ctx.method === 'GET') return { status: 200, body: await view(pool as unknown as Queryable, actor, ctx.search.get('memberId') || '', today) };
    if (parts.length === 4) return { status: 200, body: await cancelCredit(pool, actor, parts[2], body, today) };
    return await addCredit(pool, actor, body, today);
  } catch (err) {
    rethrowDb(err);
  }
}

