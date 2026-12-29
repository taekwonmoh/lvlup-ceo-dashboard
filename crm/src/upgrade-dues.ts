/**
 * Upgrade payments: the fee, a year paid in full, the rest of a prepaid year, and the background
 * check reminder. Switch: crm_feature_flags.upgrade_flow. A year or a prepaid payment also needs
 * upgrade_paid_in_full to be taken.
 *
 * NOTHING here charges by itself. A due date means a person presses on or after that day. Each
 * press goes through the one charge path the CRM already has for a saved card outside the register
 * (one-off-charge.ts), with every guard it has: owner or school lead only, the billing switch,
 * the charge flag, the charge number, the earlier-charge question, the agreed total, the $5,000
 * limit, the ledger and the audit log. The school's card or bank fee is added there. Every upgrade
 * payment is booked as a membership fee, so none of them is ever counted for a tuition bill.
 *
 *   GET  /v1/upgrades?memberId=                          upgrades of one student
 *   GET  /v1/upgrades/due?locationId=                    payments to take today
 *   POST /v1/upgrades/:upgradeId/dues/:dueId/take        quote:true only prices it. Else the press.
 *   POST /v1/upgrades/:upgradeId/dues/:dueId/close       paid another way, not owed, or done. Moves no money.
 *   POST /v1/upgrades/:upgradeId/fee-discount            change the promotion on a fee that is still open
 *   POST /v1/memberships/:id/upgrade-year                a year in full for a student who is already in ADP
 *
 * The charge number is made here from the payment and its try count (upg:{dueId}:{attempts}), never
 * sent by the browser. A new number is used only after a clear decline.
 *
 * A year in full: the press first writes down that the family is paid through the year (so the
 * daily run cannot bill them while the answer is not known), then charges. A clear decline puts
 * the dates back. No clear answer leaves them, and Check again asks about the same charge number.
 */
import { assertStaff, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import type { CollectEnv } from './billing-collect.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import type { ClaimStore } from './gateway-claim.ts';
import { maySetPrice } from './membership-lifecycle.ts';
import { handleOneOffCharge } from './one-off-charge.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { MEMBERSHIP_FEE } from './payments-ledger.ts';
import { assertUuid, FRESH, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { canEnroll, platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';
import {
  billFacts, dayWords, dollars, dueLabel, dueView, firstBillFrom, groupsOf, IN_FORCE_SQL, isPrepaid, isSplit, linePays, NEEDS_PAID_IN_FULL, PROGRAM_NAMES, registerFee, saveUpgrade, stopWith,
  upgradeViews, WORDS, yearDates, type DueView, type FlowLine,
} from './upgrade-flow.ts';
import { feeDiscountAllowed, lessFifteenCents, staffMayDiscountFee, yearPayments } from './upgrade-rules.ts';

type Result = { status: number; body: unknown };

/**
 * What a year in full and the prepaid payments are booked as: a membership fee, like the upgrade
 * fee, and not tuition. Booked as tuition, the billing plan counts such a payment for any open
 * tuition bill of the student within ten days of it. The tests showed two bills it would close by
 * mistake: an older bill that was declined and is still being tried, and the first bill after a
 * prepaid time. A membership fee is never counted for a tuition bill. The description says what
 * the money is for. See the money proof in test/upgrade-dues-db.test.ts.
 */
export const LUMP_CATEGORY = MEMBERSHIP_FEE;

export const DUES_WORDS = {
  closed: 'This upgrade payment is already closed. Nothing was charged.',
  notChargedHere: 'It is not charged here.',
  notYet: (on: string) => `This is due on ${dayWords(on)}.`,
  yearTooEarly: (on: string) => `A bill at the old price is due on ${dayWords(on)}. Take the year payment after that bill.`,
  yearOutOfDate: (on: string) => `The bill for ${dayWords(on)} was already charged. This year payment is out of date. Ask an owner.`,
  role: 'Only an owner or a school lead can charge a card outside the register.',
  unconfirmedClose: 'Authorize.net has not confirmed a charge for this payment. Look it up under Charges to check first.',
  declined: 'The payment did not go through. Nothing was charged. Press the button to try again.',
  sayHow: 'Say how it was paid.',
  sayWhy: 'Say why it is not owed.',
  sayDone: 'Add a short note.',
  ownerCloses: 'Only an owner can say this was paid another way or is not owed.',
  doneIsCheck: 'Only the background check is marked done here.',
  managerDone: 'A manager marks the background check done.',
  badOutcome: 'Choose if it was paid another way or is not owed.',
  feeClosed: 'The fee is not open any more. The promotion cannot be changed.',
  yearGroup: 'A year in full here is for a student who is already in the Athlete Development Program.',
  yearBills: 'This membership does not have one bill. Ask an owner.',
  yearWaiting: 'A change is waiting for this membership. Finish it or cancel it first.',
  yearShared: 'More than one student is on this membership. Ask an owner.',
  yearExists: 'A year in full is already set for this student.',
  managerYear: 'A manager adds a year in full.',
  yearLaterPrice: (cents: number, on: string) => `A new price of ${dollars(cents)} starts on ${dayWords(on)}. A year in full cannot be worked out here. Ask an owner.`,
  billInProgress: (on: string) => `The bill for ${dayWords(on)} is being charged now, or its answer is not known yet. Check it on the Billing run page first. Nothing was charged.`,
  ended: 'This student is not in this program now. This is not charged here. An owner closes it.',
  checkApproval: 'Check that a school lead approved the application before you charge.',
};

/**
 * The first word of these addresses. money-schools.ts has no entry for it, and an address it does
 * not list is treated as a money address: a login sees only the schools where it has payments.
 * That is the right rule for upgrade payments. The word belongs in MONEY_HEADS there.
 */
export const UPGRADES_HEAD = 'upgrades';

export function isUpgradeDuesPath(method: string, parts: string[]): boolean {
  const [version, head] = parts;
  if (version !== 'v1') return false;
  if (head === 'memberships') return method === 'POST' && parts.length === 4 && parts[3] === 'upgrade-year';
  if (head !== UPGRADES_HEAD) return false;
  if (method === 'GET') return parts.length === 2 || (parts.length === 3 && parts[2] === 'due');
  if (method !== 'POST') return false;
  if (parts.length === 4) return parts[3] === 'fee-discount';
  return parts.length === 6 && parts[3] === 'dues' && (parts[5] === 'take' || parts[5] === 'close');
}

const notFound = () => new CrmError(404, 'not_found', 'Not found.');
const mayPress = (actor: Actor) => { const role = platformRoleOf(actor); return role === 'owner' || role === 'school_lead'; };
const keyOf = (dueId: string, attempts: number) => `upg:${dueId}:${attempts}`;
const dayOf = (value: unknown): string | null => (value == null || value === '' ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));

const DUE_SELECT = `
  select d.*, u.membership_id, u.member_id, u.location_id, u.kind as upgrade_kind, u.state as upgrade_state,
         btrim(concat_ws(' ', m.first_name, m.last_name)) as member_name, ${IN_FORCE_SQL} as in_force,
         (select min(coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on))::text from imported_billing_schedules s
           where s.membership_id = u.membership_id and s.schedule_status = 'active') as next_bill_on
    from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id left join members m on m.id = u.member_id`;

type DueRow = Record<string, any>;

async function loadDue(db: Queryable, actor: Actor, upgradeId: string, dueId: string): Promise<DueRow> {
  const row = (await db.query(`/* upgrade-due */ ${DUE_SELECT} where d.id = $1 and d.upgrade_id = $2 ${FRESH}`, [dueId, upgradeId])).rows[0];
  if (!row || !canSeeLocation(actor, String(row.location_id)) || !moneyReaches(actor, String(row.location_id))) throw notFound();
  return row;
}

const claimOf = async (db: Queryable, key: string) => (await db.query(
  `/* upgrade-due */ select status, staff_reason, invoice_number from billing_gateway_claims where idempotency_key = $1 ${FRESH}`, [key])).rows[0] as
  { status: string; staff_reason: string | null; invoice_number: string } | undefined;
const ledgerOf = async (db: Queryable, key: string) => (await db.query(
  `/* upgrade-due */ select payment_ref::text as payment_ref, paid_on::text as paid_on, invoice_number from manual_payments
    where claim_key = $1 and entry_type = 'payment' ${FRESH} order by line_no limit 1`, [key])).rows[0] as
  { payment_ref: string; paid_on: string; invoice_number: string | null } | undefined;
const clearDecline = (claim: { status: string; staff_reason: string | null } | undefined) =>
  !!claim && (claim.status === 'declined' || claim.status === 'error') && claim.staff_reason !== 'unconfirmed';

/** The family is paid through the year: on every bill row of the membership and on the membership. Returns what was there. */
async function markPaidThrough(client: Sql, membershipId: string, through: string, keepPrev: boolean): Promise<Record<string, unknown> | null> {
  const membership = (await client.query(
    `/* upgrade-year */ select paid_through_on::text as paid_through_on, next_bill_on::text as next_bill_on from memberships where id = $1 for update`, [membershipId])).rows[0];
  const bills = (await client.query(
    `/* upgrade-year */ select id::text as id, paid_through_on::text as paid_through_on from imported_billing_schedules
      where membership_id = $1 and schedule_status in ('active', 'paused') order by id for update`, [membershipId])).rows;
  await client.query(
    `/* upgrade-year */ update imported_billing_schedules set paid_through_on = greatest(paid_through_on, $2::date)
      where membership_id = $1 and schedule_status in ('active', 'paused')`, [membershipId, through]);
  // The membership never names a bill day inside a paid time, so its next bill day moves to the day after the year.
  await client.query(
    `/* upgrade-year */ update memberships set paid_through_on = greatest(paid_through_on, $2::date),
            next_bill_on = case when next_bill_on is null then null else greatest(next_bill_on, $2::date + 1) end
      where id = $1`, [membershipId, through]);
  if (!keepPrev) return null;
  return {
    membership: { paidThroughOn: dayOf(membership?.paid_through_on), nextBillOn: dayOf(membership?.next_bill_on) },
    bills: Object.fromEntries(bills.map(row => [String(row.id), dayOf(row.paid_through_on)])),
  };
}

/** Put the dates back as they were, but only where they still say what the press wrote. */
async function putPaidThroughBack(client: Sql, membershipId: string, through: string, prev: any): Promise<void> {
  if (!prev || typeof prev !== 'object') return;
  for (const [id, was] of Object.entries(prev.bills || {})) {
    if (!isUuid(id)) continue;
    await client.query(
      `/* upgrade-year */ update imported_billing_schedules set paid_through_on = $3::date where id = $1 and membership_id = $4 and paid_through_on = $2::date`,
      [id, through, was ?? null, membershipId]);
  }
  await client.query(
    `/* upgrade-year */ update memberships set paid_through_on = $3::date, next_bill_on = case when next_bill_on = $2::date + 1 then $4::date else next_bill_on end
      where id = $1 and paid_through_on = $2::date`,
    [membershipId, through, prev.membership?.paidThroughOn ?? null, prev.membership?.nextBillOn ?? null]);
}

const audit = (client: Pick<Sql, 'query'>, by: string | null, action: string, row: DueRow, detail: Record<string, unknown>) => client.query(
  `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'membership', $3, $4, $5::jsonb)`,
  [by, action, String(row.membership_id), String(row.location_id), JSON.stringify({ upgradeId: String(row.upgrade_id), dueId: String(row.id), kind: String(row.kind), amountCents: Number(row.amount_cents), ...detail })]);

/** The ledger has the payment for this try: the due is paid. A year has its dates written again, in case they were put back. */
async function markPaid(pool: SqlPool, row: DueRow, key: string, by: string | null): Promise<void> {
  const paid = await ledgerOf(pool as unknown as Queryable, key);
  if (!paid) return;
  const claim = await claimOf(pool as unknown as Queryable, key);
  await withTx(pool, async client => {
    const due = (await client.query(`/* upgrade-due */ select state, covers_through::text as covers_through from membership_upgrade_dues where id = $1 for update`, [row.id])).rows[0];
    if (!due || !['due', 'charging'].includes(String(due.state))) return;
    if (row.kind === 'year' && due.covers_through) await markPaidThrough(client, String(row.membership_id), dayOf(due.covers_through)!, false);
    await client.query(
      `/* upgrade-due */ update membership_upgrade_dues set state = 'paid', payment_ref = $2, invoice_number = $3, paid_on = $4::date, updated_at = now() where id = $1`,
      [row.id, paid.payment_ref, paid.invoice_number || claim?.invoice_number || null, paid.paid_on]);
    await audit(client, by, 'upgrade_due_paid', row, { paymentRef: paid.payment_ref, chargeKey: key });
  });
}

/** A clear decline, or a refusal before the card network: the due is open again, and a year's dates are as they were. */
async function putBack(pool: SqlPool, row: DueRow, attempts: number, by: string | null, why: string): Promise<void> {
  await withTx(pool, async client => {
    const due = (await client.query(
      `/* upgrade-due */ select state, attempts, covers_through::text as covers_through, prev_paid_through from membership_upgrade_dues where id = $1 for update`, [row.id])).rows[0];
    if (!due || due.state !== 'charging' || Number(due.attempts) !== attempts) return;
    // Never put back over a charge that went through, or that may have.
    const claim = (await client.query(`select status, staff_reason from billing_gateway_claims where idempotency_key = $1`, [keyOf(String(row.id), attempts)])).rows[0];
    if (claim && !clearDecline(claim as { status: string; staff_reason: string | null })) return;
    if (row.kind === 'year' && due.covers_through) {
      await putPaidThroughBack(client, String(row.membership_id), dayOf(due.covers_through)!, due.prev_paid_through);
      await audit(client, by, 'upgrade_year_dates_put_back', row, { coversThrough: dayOf(due.covers_through), was: due.prev_paid_through, why });
    }
    await client.query(`/* upgrade-due */ update membership_upgrade_dues set state = 'due', updated_at = now() where id = $1`, [row.id]);
  });
}

/** The ledger is the answer. A try that settled later is paid. A try that was clearly declined is open again. */
async function settle(pool: SqlPool, rows: DueRow[], by: string | null): Promise<void> {
  for (const row of rows) {
    if (row.state !== 'charging') continue;
    const key = keyOf(String(row.id), Number(row.attempts));
    if (await ledgerOf(pool as unknown as Queryable, key)) await markPaid(pool, row, key, by);
    else if (clearDecline(await claimOf(pool as unknown as Queryable, key))) await putBack(pool, row, Number(row.attempts), by, 'declined');
  }
}

const viewOf = async (db: Queryable, actor: Actor, row: DueRow, today: string): Promise<DueView> =>
  dueView(row, { actor, today, paidInFullOn: await featureOn(db as unknown as Sql, 'upgrade_paid_in_full'), nextBillOn: dayOf(row.next_bill_on) });

export async function handleUpgradeDues(input: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>;
  env: CollectEnv; pool: SqlPool; store?: ClaimStore; fetch?: typeof fetch; followUp?: FollowUpDeps;
}): Promise<Result> {
  const { method, parts, pool } = input;
  const db = pool as unknown as Queryable;
  // A switch that is off: the route is not there.
  if (!(await featureOn(pool, 'upgrade_flow'))) throw notFound();
  const actor = input.actor;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const today = chicagoToday();
  const by = String(actor.email || '').trim().toLowerCase() || null;

  if (parts[1] !== UPGRADES_HEAD) return yearOnly(pool, actor, assertUuid(parts[2]), input.body, today, by);

  if (method === 'GET' && parts.length === 2) {
    const memberId = assertUuid(String(input.search.get('memberId') || ''));
    const open = (await db.query(`/* upgrade-due */ ${DUE_SELECT} where u.member_id = $1 and d.state = 'charging' ${FRESH}`, [memberId])).rows;
    await settle(pool, open.filter(row => canSeeLocation(actor, String(row.location_id)) && moneyReaches(actor, String(row.location_id))), by);
    return { status: 200, body: { upgrades: await upgradeViews(pool, actor, 'u.member_id = $1', [memberId], today) } };
  }

  if (method === 'GET') {
    const wanted = String(input.search.get('locationId') || '').trim();
    const schools = LOCATION_IDS.filter(id => (!wanted || id === wanted) && canSeeLocation(actor, id) && moneyReaches(actor, id));
    const find = async () => (await db.query(
      `/* upgrade-due */ ${DUE_SELECT} where u.location_id = any($1::text[]) and u.state <> 'cancelled'
          and ((d.state = 'due' and d.due_on <= $2::date) or d.state = 'charging') ${FRESH} order by d.due_on, d.id limit 300`,
      [schools, today],
    )).rows;
    let rows = await find();
    if (rows.some(row => row.state === 'charging')) { await settle(pool, rows, by); rows = await find(); }
    const paidInFullOn = await featureOn(pool, 'upgrade_paid_in_full');
    return {
      status: 200,
      body: {
        dues: rows.map(row => ({
          ...dueView(row, { actor, today, paidInFullOn, nextBillOn: dayOf(row.next_bill_on) }),
          memberId: String(row.member_id), memberName: String(row.member_name || ''), locationId: String(row.location_id), programName: PROGRAM_NAMES[String(row.upgrade_kind)] || '',
        })),
      },
    };
  }

  const upgradeId = assertUuid(parts[2]);
  if (parts[3] === 'fee-discount') return feeDiscount(pool, actor, upgradeId, input.body, today, by);

  const dueId = assertUuid(parts[4]);
  let row = await loadDue(db, actor, upgradeId, dueId);
  const kind = String(row.kind);
  if (parts[5] === 'close') return closeDue(pool, actor, row, input.body, today, by);

  // --- take ------------------------------------------------------------------------------------
  if (NEEDS_PAID_IN_FULL.includes(kind) && !(await featureOn(pool, 'upgrade_paid_in_full'))) throw notFound();
  if (kind === 'background_check') throw new CrmError(409, 'not_charged_here', DUES_WORDS.notChargedHere);
  const wasCharging = row.state === 'charging';
  await settle(pool, [row], by);
  row = await loadDue(db, actor, upgradeId, dueId);
  if (row.upgrade_state === 'cancelled' || !['due', 'charging'].includes(String(row.state))) throw new CrmError(409, 'already_closed', DUES_WORDS.closed);
  // The membership ended, or the student is back on another plan. Nothing new is charged for it. A try that is out can still be checked.
  if (row.state === 'due' && row.in_force === false) {
    throw new CrmError(409, 'upgrade_ended', DUES_WORDS.ended);
  }
  // A try with no clear answer turned out to be declined. This press only learns that. It takes another press to charge.
  if (wasCharging && row.state === 'due' && input.body.quote !== true) {
    return { status: 402, body: { error: { code: 'charge_declined', message: DUES_WORDS.declined }, enabled: true, charged: false, unconfirmed: false, due: await viewOf(db, actor, row, today) } };
  }

  const from = dayOf(row.covers_from);
  const through = dayOf(row.covers_through);
  const fee = kind === 'fee';
  const chargeBody = (key: string | undefined) => ({
    locationId: String(row.location_id),
    memberId: String(row.member_id),
    category: fee ? MEMBERSHIP_FEE : LUMP_CATEGORY,
    amountCents: Number(row.amount_cents),
    description: fee ? 'Upgrade fee'
      : kind === 'year' ? `Year paid in full, ${dayWords(from!)} through ${dayWords(through!)}`
        : kind === 'prepaid_lump' ? 'Upgrade for the rest of the prepaid year'
          : dueLabel(kind, Number(row.seq), Number(row.of)),
    paymentMethodId: input.body.paymentMethodId,
    expectedTotalCents: input.body.expectedTotalCents,
    checkedInvoice: input.body.checkedInvoice,
    idempotencyKey: key,
  });
  const charge = (key: string | undefined, env: CollectEnv) => handleOneOffCharge({
    actor, env, db, store: input.store, fetch: input.fetch, followUp: input.followUp, body: chargeBody(key),
    internal: { membershipFee: true as const },
  });

  // With charging off the charge path prices the payment and stops there. So does a quote.
  if (input.body.quote === true || input.env.BILLING_CHARGES_ENABLED !== '1') {
    const priced = await charge(undefined, { ...input.env, BILLING_CHARGES_ENABLED: '0' });
    // What staff read next to the total, before the press. A fee taken at the register is not known to be this fee.
    const notes: string[] = [];
    if (fee) {
      const atRegister = await registerFee(pool, String(row.member_id), today);
      if (atRegister) notes.push(WORDS.feeAtRegister(atRegister.cents, atRegister.on));
      // Approval is a tick on the old dashboard. The CRM cannot read it, so it only reminds.
      if (await featureOn(pool, 'upgrade_lead_approval')) notes.push(DUES_WORDS.checkApproval);
    }
    return { status: priced.status, body: { ...(priced.body as object), ...(notes.length ? { notes } : {}), due: await viewOf(db, actor, row, today) } };
  }

  // The guard of the charge path, asked before anything is written down.
  assertSwitch(actor, 'billing');
  if (!mayPress(actor)) throw new CrmError(403, 'forbidden', DUES_WORDS.role);
  if (kind === 'prepaid_extra' && String(dayOf(row.due_on)) > today) throw new CrmError(409, 'not_yet', DUES_WORDS.notYet(dayOf(row.due_on)!));

  // Step 1. One transaction: the due becomes "charging" with a new try number, and a year is written down as paid through.
  let attempts = Number(row.attempts);
  if (row.state === 'due') {
    attempts = await withTx(pool, async client => {
      const due = (await client.query(`/* upgrade-due */ select state, attempts, amount_cents from membership_upgrade_dues where id = $1 for update`, [dueId])).rows[0];
      if (!due) throw notFound();
      // The amount that is charged is the one read here, with the row held. A promotion saved a moment ago is in it.
      row.amount_cents = due.amount_cents;
      // Another press got here first. This one asks about the same charge number.
      if (due.state === 'charging') return Number(due.attempts);
      if (due.state !== 'due') throw new CrmError(409, 'already_closed', DUES_WORDS.closed);
      const waiting = await client.query(
        `/* upgrade-due */ select 1 from billing_gateway_claims where idempotency_key like $1 and (status = 'pending' or staff_reason = 'unconfirmed') ${FRESH} limit 1`, [`upg:${dueId}:%`]);
      if (waiting.rowCount) throw new CrmError(409, 'charge_unconfirmed', DUES_WORDS.unconfirmedClose);
      let prev: Record<string, unknown> | null = null;
      if (kind === 'year') {
        await client.query(`/* upgrade-year */ select 1 from memberships where id = $1 for update`, [row.membership_id]);
        const next = dayOf((await client.query(
          `/* upgrade-year */ select min(coalesce(crm_next_bill_on, gymdesk_next_bill_on))::text as on from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`,
          [row.membership_id])).rows[0]?.on);
        if (next && from && next < from) throw new CrmError(409, 'year_too_early', DUES_WORDS.yearTooEarly(next));
        if (!next || !from || !through || next > from) throw new CrmError(409, 'year_out_of_date', DUES_WORDS.yearOutOfDate(from || today));
        // The morning job may be charging the first bill of this year right now, or its answer is not known yet. The bill day
        // only moves once that charge is saved, so without this stop the family could pay that bill and the year that covers it.
        const inFlight = await client.query(
          `/* upgrade-year */ select 1 from recurring_billing_items i
            where i.membership_id = $1 and i.bill_date >= $2::date and i.bill_date <= $3::date and i.live_claim and i.status in ('planned', 'unconfirmed') limit 1`,
          [row.membership_id, from, through]);
        if (inFlight.rowCount) throw new CrmError(409, 'bill_in_progress', DUES_WORDS.billInProgress(from));
        prev = await markPaidThrough(client, String(row.membership_id), through, true);
        await audit(client, by, 'upgrade_year_dates_set', row, { coversFrom: from, coversThrough: through, was: prev });
      }
      const next = Number(due.attempts) + 1;
      await client.query(
        `/* upgrade-due */ update membership_upgrade_dues set state = 'charging', attempts = $2, prev_paid_through = coalesce($3::jsonb, prev_paid_through), updated_at = now() where id = $1`,
        [dueId, next, prev ? JSON.stringify(prev) : null]);
      return next;
    });
  }

  // Step 2. The same charge number for this try, however often it is pressed.
  const key = keyOf(dueId, attempts);
  const answer = async (out: Result): Promise<Result> => ({ status: out.status, body: { ...(out.body as object), due: await viewOf(db, actor, await loadDue(db, actor, upgradeId, dueId), today) } });
  if (await ledgerOf(db, key)) {
    await markPaid(pool, row, key, by);
    return answer({ status: 200, body: { enabled: true, charged: true, duplicate: true, unconfirmed: false } });
  }
  const claim = await claimOf(db, key);
  // No clear answer yet: the charge path below is asked about the same number. It answers that nobody knows,
  // or that it went through, and it sends nothing to the card network a second time. The dates stay.
  if (clearDecline(claim)) {
    await putBack(pool, row, attempts, by, 'declined');
    return answer({ status: 402, body: { error: { code: 'charge_declined', message: DUES_WORDS.declined }, enabled: true, charged: false, unconfirmed: false } });
  }
  let out: Result;
  try {
    out = await charge(key, input.env);
  } catch (err) {
    // Refused before the card network: no method, a different total, over the limit. Nothing was sent.
    if (!(await claimOf(db, key))) await putBack(pool, row, attempts, by, err instanceof CrmError ? err.code : 'error');
    throw err;
  }
  const body = out.body as Record<string, any>;
  if (body.charged === true) await markPaid(pool, row, key, by);
  else if (!(out.status === 502 || body.unconfirmed === true)) await putBack(pool, row, attempts, by, String(body.error?.code || 'declined'));
  return answer(out);
}

// ---------------------------------------------------------------------------
// Close: paid another way, not owed, or done. Moves no money.
// ---------------------------------------------------------------------------

async function closeDue(pool: SqlPool, actor: Actor, row: DueRow, body: Record<string, unknown>, today: string, by: string | null): Promise<Result> {
  const outcome = String(body.outcome || '');
  const note = String(body.note ?? '').trim().slice(0, 300);
  const kind = String(row.kind);
  if (!['paid_elsewhere', 'not_owed', 'done'].includes(outcome)) throw new CrmError(400, 'bad_outcome', DUES_WORDS.badOutcome);
  if (outcome === 'done') {
    if (kind !== 'background_check') throw new CrmError(400, 'bad_outcome', DUES_WORDS.doneIsCheck);
    if (!maySetPrice(actor, String(row.location_id))) throw new CrmError(403, 'forbidden', DUES_WORDS.managerDone);
  } else if (platformRoleOf(actor) !== 'owner') {
    throw new CrmError(403, 'forbidden', DUES_WORDS.ownerCloses);
  }
  if (!note) throw new CrmError(400, 'note_required', outcome === 'paid_elsewhere' ? DUES_WORDS.sayHow : outcome === 'not_owed' ? DUES_WORDS.sayWhy : DUES_WORDS.sayDone);
  const state = outcome === 'done' ? 'paid_elsewhere' : outcome;
  await withTx(pool, async client => {
    const due = (await client.query(`/* upgrade-due */ select state, covers_from::text as covers_from, covers_through::text as covers_through from membership_upgrade_dues where id = $1 for update`, [row.id])).rows[0];
    const open = await client.query(
      `/* upgrade-due */ select 1 from billing_gateway_claims where idempotency_key like $1 and (status = 'pending' or staff_reason = 'unconfirmed') ${FRESH} limit 1`, [`upg:${row.id}:%`]);
    if (open.rowCount || due?.state === 'charging') throw new CrmError(409, 'charge_unconfirmed', DUES_WORDS.unconfirmedClose);
    if (!due || due.state !== 'due') throw new CrmError(409, 'already_closed', DUES_WORDS.closed);
    let prev: Record<string, unknown> | null = null;
    // A year that was paid another way is still a paid year: the bills inside it must not be charged.
    if (kind === 'year' && outcome === 'paid_elsewhere') {
      const from = dayOf(due.covers_from);
      const through = dayOf(due.covers_through);
      const next = dayOf((await client.query(
        `/* upgrade-year */ select min(coalesce(crm_next_bill_on, gymdesk_next_bill_on))::text as on from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`,
        [row.membership_id])).rows[0]?.on);
      if (next && from && next < from) throw new CrmError(409, 'year_too_early', DUES_WORDS.yearTooEarly(next));
      if (!next || !from || !through || next > from) throw new CrmError(409, 'year_out_of_date', DUES_WORDS.yearOutOfDate(from || today));
      prev = await markPaidThrough(client, String(row.membership_id), through, true);
    }
    await client.query(
      `/* upgrade-due */ update membership_upgrade_dues set state = $2, closed_by = $3, closed_note = $4, paid_on = case when $2 = 'paid_elsewhere' then $5::date end,
              prev_paid_through = coalesce($6::jsonb, prev_paid_through), updated_at = now() where id = $1`,
      [row.id, state, by, note, today, prev ? JSON.stringify(prev) : null]);
    await audit(client, by, 'upgrade_due_closed', row, { outcome, note, ...(prev ? { paidThroughWas: prev } : {}), charged: false });
  });
  const again = (await pool.query(`/* upgrade-due */ ${DUE_SELECT} where d.id = $1 ${FRESH}`, [row.id])).rows[0];
  return { status: 200, body: { closed: true, due: await viewOf(pool as unknown as Queryable, actor, again, today), charged: false } };
}

// ---------------------------------------------------------------------------
// The promotion on a fee that is still open.
// ---------------------------------------------------------------------------

async function feeDiscount(pool: SqlPool, actor: Actor, upgradeId: string, body: Record<string, unknown>, today: string, by: string | null): Promise<Result> {
  if (!canEnroll(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'The front desk or a school lead changes a membership.');
  const discount = Number(body.discountCents);
  const note = String(body.note ?? '').trim();
  if (!Number.isInteger(discount) || discount < 0) throw new CrmError(400, 'bad_amount', 'Enter the money off as dollars and cents.');
  const stop = await withTx(pool, async client => {
    const upgrade = (await client.query(`/* upgrade-fee */ select * from membership_upgrades where id = $1 for update`, [upgradeId])).rows[0];
    if (!upgrade || !canSeeLocation(actor, String(upgrade.location_id)) || !moneyReaches(actor, String(upgrade.location_id))) throw notFound();
    const due = (await client.query(`/* upgrade-fee */ select * from membership_upgrade_dues where upgrade_id = $1 and kind = 'fee' for update`, [upgradeId])).rows[0];
    if (!due || due.state !== 'due' || upgrade.state === 'cancelled') return stopWith(409, 'already_closed', DUES_WORDS.feeClosed);
    const list = Number(upgrade.fee_list_cents);
    const kind = String(upgrade.kind);
    if (discount > list) return stopWith(409, 'discount_too_big', WORDS.discountOverFee);
    if (!feeDiscountAllowed(kind, discount, list, platformRoleOf(actor) === 'owner')) {
      return stopWith(409, 'discount_too_big', staffMayDiscountFee(kind) ? WORDS.discountStaff : WORDS.discountOwnerOnly);
    }
    if (discount > 0 && (note.length < 1 || note.length > 200)) return stopWith(409, 'discount_note_required', WORDS.discountNote);
    await client.query(
      `/* upgrade-fee */ update membership_upgrades set fee_discount_cents = $2, fee_discount_note = $3, fee_discount_by = $4 where id = $1`,
      [upgradeId, discount, discount > 0 ? note : null, discount > 0 ? by : null]);
    if (discount === list) {
      // Nothing is left to pay. The amount stays as it was, for the record.
      await client.query(`/* upgrade-fee */ update membership_upgrade_dues set state = 'not_owed', closed_by = $2, closed_note = $3, updated_at = now() where id = $1`, [due.id, by, note.slice(0, 300)]);
    } else {
      await client.query(`/* upgrade-fee */ update membership_upgrade_dues set amount_cents = $2, updated_at = now() where id = $1`, [due.id, list - discount]);
    }
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'upgrade_fee_discount_changed', 'membership', $2, $3, $4::jsonb)`,
      [by, String(upgrade.membership_id), String(upgrade.location_id), JSON.stringify({
        upgradeId, dueId: String(due.id), listCents: list, wasDiscountCents: Number(upgrade.fee_discount_cents), discountCents: discount, note: note || null,
        wasDueCents: Number(due.amount_cents), dueCents: list - discount, charged: false,
      })]);
    return null;
  });
  if (stop) return stop;
  return { status: 200, body: { upgrade: (await upgradeViews(pool, actor, 'u.id = $1', [upgradeId], today))[0] || null, charged: false } };
}

// ---------------------------------------------------------------------------
// A year in full for a student who is already in ADP. No change of plan, no fee.
// ---------------------------------------------------------------------------

async function yearOnly(pool: SqlPool, actor: Actor, membershipId: string, body: Record<string, unknown>, today: string, by: string | null): Promise<Result> {
  if (!(await featureOn(pool, 'upgrade_paid_in_full'))) throw notFound();
  const membership = (await pool.query(
    `/* upgrade-year */ select ms.id::text as id, ms.location_id, ms.status::text as status, ms.plan_id::text as plan_id, p.name as plan_name
       from memberships ms left join plans p on p.id = ms.plan_id where ms.id = $1 ${FRESH}`, [membershipId])).rows[0];
  if (!membership || !canSeeLocation(actor, String(membership.location_id)) || !moneyReaches(actor, String(membership.location_id))) throw notFound();
  if (!maySetPrice(actor, String(membership.location_id))) throw new CrmError(403, 'forbidden', DUES_WORDS.managerYear);

  const work = async (db: Pick<Sql, 'query'>) => {
    const lines = (await db.query(
      `/* upgrade-year */ select s.id::text as id, s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.billing_cadence, s.schedule_status,
              coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due, s.plan_name
         from imported_billing_schedules s where s.membership_id = $1 and s.schedule_status = 'active' ${FRESH} order by s.id`, [membershipId])).rows as FlowLine[];
    const students = (await db.query(
      `/* upgrade-year */ select m.id::text as id from membership_members mm join members m on m.id = mm.member_id
        where mm.membership_id = $1 and m.status::text not in ('cancelled', 'inactive') ${FRESH} order by m.id`, [membershipId])).rows;
    const facts = await billFacts(db, membershipId);
    const group = (await groupsOf(db, [String(membership.plan_name || '')])).get(String(membership.plan_name || '')) || null;
    const waiting = (await db.query(`/* upgrade-year */ select 1 from membership_transfers where membership_id = $1 and applied_at is null ${FRESH} limit 1`, [membershipId])).rowCount;
    const exists = (await db.query(
      `/* upgrade-year */ select 1 from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id
        where u.membership_id = $1 and d.kind = 'year' and d.state in ('due', 'charging', 'paid', 'paid_elsewhere') and d.covers_through >= $2::date ${FRESH} limit 1`, [membershipId, today])).rowCount;
    const line = lines[0];
    const cadence = line?.billing_cadence ? String(line.billing_cadence) : null;
    const payments = cadence ? yearPayments(cadence) : null;
    const from = line ? firstBillFrom(dayOf(line.due), cadence, facts.anchorDay, today) : null;
    const dates = from ? yearDates(from, cadence, facts.anchorDay) : null;
    // A price that changes inside the year: twelve times the first bill would be the wrong year.
    const laterOn = line && line.rate_2027_cents != null ? dayOf(line.rate_effective_on) : null;
    const laterPrice = !!laterOn && !!dates && laterOn > dates.from && laterOn <= dates.through;
    const whyNot = group !== 'adp' ? 'group' : students.length !== 1 ? 'shared' : lines.length !== 1 ? 'bills' : waiting ? 'waiting' : exists ? 'exists'
      : !payments || !dates ? 'rhythm' : (await isSplit(db, membershipId, today)) ? 'split' : isPrepaid(facts, today) ? 'prepaid' : laterPrice ? 'later_price' : '';
    const each = line && from ? linePays(line, from) : null;
    const full = each != null && payments ? each * payments : null;
    const lump = full == null ? null : lessFifteenCents(full);
    const message = { group: DUES_WORDS.yearGroup, shared: DUES_WORDS.yearShared, bills: DUES_WORDS.yearBills, waiting: DUES_WORDS.yearWaiting, exists: DUES_WORDS.yearExists,
      rhythm: WORDS.yearRhythm, split: WORDS.yearSplit, prepaid: WORDS.yearPrepaid,
      later_price: laterPrice ? DUES_WORDS.yearLaterPrice(Number(line.rate_2027_cents), laterOn!) : '', '': '' }[whyNot];
    return {
      memberId: students[0]?.id ? String(students[0].id) : null, cadence, each, lump, dates, whyNot, message,
      year: { offered: !whyNot, whyNot, payments, eachCents: each, fullCents: full, lumpCents: lump, savesCents: full == null || lump == null ? null : full - lump,
        from: dates?.from ?? null, through: dates?.through ?? null, nextBillOn: dates?.nextBillOn ?? null, picked: true },
    };
  };

  const seen = await work(pool);
  if (body.preview === true) return { status: 200, body: { preview: true, year: seen.year, ...(seen.message ? { message: seen.message } : {}), charged: false } };
  if (seen.whyNot) return stopWith(409, 'year_not_offered', seen.message);
  if (body.expectedLumpCents == null || Number(body.expectedLumpCents) !== seen.lump) return stopWith(409, 'changed', WORDS.changed);
  const made = await withTx(pool, async client => {
    await client.query(`/* upgrade-year */ select 1 from memberships where id = $1 for update`, [membershipId]);
    const now = await work(client);
    if (now.whyNot) return stopWith(409, 'year_not_offered', now.message);
    if (now.lump !== seen.lump || now.dates?.from !== seen.dates?.from || !now.memberId || now.each == null || !now.dates || now.lump == null) return stopWith(409, 'changed', WORDS.changed);
    const id = String((await client.query(`select gen_random_uuid()::text as id`)).rows[0].id);
    await saveUpgrade(client, {
      id, transferId: null, membershipId, locationId: String(membership.location_id), fromPlanId: String(membership.plan_id), toPlanId: String(membership.plan_id), startOn: now.dates.from,
      by: by || String(actor.email || ''), state: 'active', kind: 'year_only',
      save: {
        memberId: now.memberId, fromPlanName: String(membership.plan_name || ''), fromGroup: 'adp', toPlanName: String(membership.plan_name || ''), accessOn: today > now.dates.from ? now.dates.from : today,
        cadence: now.cadence, standardCents: now.each, addCents: 0, newCents: now.each, agreed: false, keepOldBills: 0, feeListCents: 0, feeDiscountCents: 0, feeDiscountNote: null,
        prepaid: null, backgroundCheck: false,
        dues: [{ kind: 'year', seq: 1, of: 1, dueOn: today, amountCents: now.lump, coversFrom: now.dates.from, coversThrough: now.dates.through }],
      },
    });
    return id;
  });
  if (typeof made !== 'string') return made;
  return { status: 200, body: { upgrade: (await upgradeViews(pool, actor, 'u.id = $1', [made], today))[0] || null, charged: false } };
}
