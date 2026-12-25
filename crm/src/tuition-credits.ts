/**
 * Credits on tuition: which bills a credit lowers, and the ledger behind it.
 *
 * The ledger is tuition_credits (one row per credit, with what is left of it) and
 * tuition_credit_events (added, used on a bill, given back, canceled). A credit belongs to
 * one chosen payment, to one student, or to the whole family, and lowers payments at the
 * school that gave it. The tuition price never changes: a bill keeps its price, and the
 * credit is taken off what is collected.
 *
 * Planning only reads. A credit is used inside the transaction that claims or closes the
 * bill, so it is used once, or not at all. Nothing here charges a card.
 */
import { addDays } from './billing.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';
import { applyTuitionCredits } from './rollover.ts';

/** The note on a same-day intro credit, and its name on bills and receipts. */
export const INTRO_LABEL = 'Same-day intro credit';

export type TuitionLot = {
  id: string;
  familyId: string;
  /** Null: the whole family. */
  memberId: string | null;
  /** Set with dueOn: one chosen payment. */
  scheduleId: string | null;
  dueOn: string | null;
  /** Null: nobody it belongs to is billed at the school that gave it any more, so it works anywhere. */
  locationId: string | null;
  expiresOn: string | null;
  createdAt: string;
  /** Not used by any bill yet, in cents. Goes down while a plan is made. */
  left: number;
  /** The same-day intro credit, which bills and receipts name. */
  intro?: boolean;
  /** An intro credit is for the first membership with one brand, so the other brand's bills never use it. */
  goninja?: boolean;
};

const isGoNinja = (locationId: string) => locationId.startsWith('goninja');

export type CreditUse = { creditId: string; cents: number; intro?: boolean };

/** The part of a bill this file needs. */
export type CreditBill = {
  scheduleId: string; dueOn: string; familyId: string | null; memberIds: string[]; locationId: string;
  /** How far before the chosen date a bill can be and still be that payment, if its date was moved. */
  graceDays: number;
};

const LIVE = `c.voided = false and c.remaining_cents > 0 and (c.expires_on is null or c.expires_on >= $1::date)`;

/** Every credit that could lower a bill of these families, students, or schedules on a day. */
export async function loadLots(db: Queryable, input: { on: string; families: string[]; members: string[]; schedules: string[] }): Promise<TuitionLot[]> {
  const rows = (await db.query(
    `select c.id::text as id, c.family_id::text as family_id, c.member_id::text as member_id, c.schedule_id::text as schedule_id, c.due_on::text as due_on,
            c.expires_on::text as expires_on, c.created_at, c.remaining_cents, c.location_id as given_at, exists (select 1 from intro_credits i where i.credit_id = c.id) as intro,
            case when exists (select 1 from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
                               where s.location_id = c.location_id and s.schedule_status in ('active', 'paused')
                                 and case when c.member_id is null then ms.family_id = c.family_id
                                          else exists (select 1 from membership_members mm where mm.membership_id = ms.id and mm.member_id = c.member_id) end)
                 then c.location_id end as location_id
       from tuition_credits c
      where ${LIVE} and (c.family_id = any($2::uuid[]) or c.member_id = any($3::uuid[]) or c.schedule_id = any($4::uuid[]))
      order by c.created_at, c.id`,
    [input.on, input.families, input.members, input.schedules],
  )).rows;
  const text = (value: unknown) => (value == null ? null : String(value));
  return rows.map(row => ({
    id: String(row.id), familyId: String(row.family_id), memberId: text(row.member_id), scheduleId: text(row.schedule_id), dueOn: text(row.due_on),
    locationId: text(row.location_id), expiresOn: text(row.expires_on), createdAt: new Date(row.created_at as string).toISOString(), left: Number(row.remaining_cents) || 0,
    ...(row.intro === true ? { intro: true, goninja: isGoNinja(String(row.given_at || '')) } : {}),
  }));
}

/** Is this credit for this bill? A chosen payment that was skipped or closed passes its credit to the next one. */
export function creditFits(lot: TuitionLot, bill: CreditBill): boolean {
  if (lot.intro && lot.goninja !== isGoNinja(bill.locationId)) return false;
  if (lot.scheduleId) return lot.scheduleId === bill.scheduleId && bill.dueOn >= addDays(lot.dueOn!, -bill.graceDays);
  if (lot.locationId && lot.locationId !== bill.locationId) return false;
  return lot.memberId ? bill.memberIds.includes(lot.memberId) : lot.familyId === bill.familyId;
}

/**
 * Take up to `cents` for one bill off these credits: the one meant for this payment first,
 * then the student's own, then the family's. Among those, the one that ends soonest, then
 * the oldest. Lowers `left` on each.
 */
export function useLots(lots: TuitionLot[], bill: CreditBill, cents: number, on: string): CreditUse[] {
  const uses: CreditUse[] = [];
  const mine = lots.filter(lot => lot.left > 0 && creditFits(lot, bill));
  let need = cents;
  for (const kind of [mine.filter(lot => lot.scheduleId), mine.filter(lot => !lot.scheduleId && lot.memberId), mine.filter(lot => !lot.scheduleId && !lot.memberId)]) {
    const { applications, creditAppliedCents } = applyTuitionCredits(need, on, kind.map(lot => ({
      id: lot.id, remainingCents: lot.left, expiresOn: lot.expiresOn, createdAt: lot.createdAt,
    })));
    need -= creditAppliedCents;
    for (const { id, appliedCents } of applications) {
      const lot = kind.find(row => row.id === id)!;
      lot.left -= appliedCents;
      uses.push({ creditId: id, cents: appliedCents, ...(lot.intro ? { intro: true } : {}) });
    }
  }
  return uses;
}

export const usedCents = (uses: CreditUse[]): number => uses.reduce((sum, use) => sum + use.cents, 0);

/** How much of a bill's credit is the same-day intro credit: what an earlier try took, and what this one would. */
export const introPart = (line: { creditCents: number; heldIntroCents?: number; creditUses?: CreditUse[] }): number =>
  Math.min(line.creditCents, (line.heldIntroCents || 0) + usedCents((line.creditUses || []).filter(use => use.intro)));

/** SQL: the same, for a saved bill. */
export const introCentsSql = (schedule: string, billDate: string) => `(select coalesce(sum(case e.action when 'applied' then e.amount_cents when 'returned' then -e.amount_cents else 0 end), 0)::int
  from tuition_credit_events e join intro_credits ic on ic.credit_id = e.credit_id where e.schedule_id = ${schedule} and e.bill_date = ${billDate})`;

/** Put back what a plan took for a bill that turned out not to need it, last one first. */
export function unuse(lots: TuitionLot[], uses: CreditUse[], cents: number): CreditUse[] {
  let back = cents;
  const kept: CreditUse[] = [];
  for (const use of [...uses].reverse()) {
    const take = Math.min(back, use.cents);
    back -= take;
    const lot = lots.find(row => row.id === use.creditId);
    if (lot) lot.left += take;
    if (use.cents > take) kept.unshift({ ...use, cents: use.cents - take });
  }
  return kept;
}

/** What a credit was used for on one bill, less what was given back. */
async function heldBy(client: Sql, bill: { scheduleId: string; dueOn: string }): Promise<Array<CreditUse & { familyId: string }>> {
  return (await client.query(
    `select e.credit_id::text as credit_id, e.family_id::text as family_id,
            sum(case e.action when 'applied' then e.amount_cents when 'returned' then -e.amount_cents else 0 end)::int as cents, max(e.created_at) as at
       from tuition_credit_events e where e.schedule_id = $1 and e.bill_date = $2::date
      group by 1, 2 having sum(case e.action when 'applied' then e.amount_cents when 'returned' then -e.amount_cents else 0 end) > 0
      order by 4 desc, 1`,
    [bill.scheduleId, bill.dueOn],
  )).rows.map(row => ({ creditId: String(row.credit_id), familyId: String(row.family_id), cents: Number(row.cents) }));
}

async function saveEvent(client: Sql, bill: { scheduleId: string; dueOn: string; locationId: string }, event: {
  creditId: string; action: 'applied' | 'returned'; cents: number; remaining: number; familyId: string; by: string; note: string | null;
}): Promise<void> {
  await client.query(
    `insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, actor_email, note, schedule_id, bill_date)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::date)`,
    [event.creditId, event.familyId, event.action, event.cents, event.remaining, event.by, event.note, bill.scheduleId, bill.dueOn],
  );
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'tuition_credit', $3, $4, $5::jsonb)`,
    [event.by, event.action === 'applied' ? 'tuition_credit_used' : 'tuition_credit_returned', event.creditId, bill.locationId,
      JSON.stringify({ scheduleId: bill.scheduleId, billDate: bill.dueOn, amountCents: event.cents, remainingCents: event.remaining, note: event.note || undefined })],
  );
}

type BillCredit = CreditBill & {
  /** Credit on the bill in all, with what an earlier try already took. */
  creditCents: number;
  /** What the plan took now. */
  creditUses: CreditUse[];
  /** The credits the plan knew about. */
  creditsSeen: string[];
};

/**
 * Make the ledger agree with the plan for one bill, inside the transaction that claims or
 * closes it. False when a credit was used, canceled, or added since the plan was made: the
 * caller rolls back and the bill is planned again.
 */
export async function settleCredits(client: Sql, bill: BillCredit, input: { on: string; by: string; note?: string | null }): Promise<boolean> {
  const before = usedCents(await heldBy(client, bill));
  const now = usedCents(bill.creditUses);
  if (before + now < bill.creditCents) return false;
  // One order for everybody, so two runs cannot wait for each other.
  const uses = [...bill.creditUses].sort((a, b) => a.creditId.localeCompare(b.creditId));
  for (const use of uses) {
    const row = (await client.query(
      `update tuition_credits c set remaining_cents = remaining_cents - $2 where c.id = $3 and ${LIVE} and c.remaining_cents >= $2
       returning remaining_cents, family_id::text as family_id`,
      [input.on, use.cents, use.creditId],
    )).rows[0];
    if (!row) return false;
    await saveEvent(client, bill, { creditId: use.creditId, action: 'applied', cents: use.cents, remaining: Number(row.remaining_cents), familyId: String(row.family_id), by: input.by, note: input.note ?? null });
  }
  if (before + now > bill.creditCents) await returnCredits(client, bill, { cents: before + now - bill.creditCents, by: input.by, note: input.note || 'The payment covered this part.', fixBill: false });
  return true;
}

/** A credit added after the plan was made would lower this bill, so it has to be planned again before anything is collected. */
export async function newCredit(client: Sql, bill: BillCredit, on: string): Promise<boolean> {
  const lots = await loadLots(client as unknown as Queryable, { on, families: bill.familyId ? [bill.familyId] : [], members: bill.memberIds, schedules: [bill.scheduleId] });
  return lots.some(lot => !bill.creditsSeen.includes(lot.id) && creditFits(lot, bill));
}

/** Give back the credit a bill used, all of it or the last `cents` of it. Safe to repeat. Answers how much went back. */
export async function returnCredits(client: Sql, bill: { scheduleId: string; dueOn: string; locationId: string }, input: {
  cents?: number; by: string; note: string;
  /** False when the caller saves the bill's amounts itself. */
  fixBill?: boolean;
}): Promise<number> {
  // Two answers for one bill take turns, so a credit cannot go back twice.
  await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`bill-credit:${bill.scheduleId}:${bill.dueOn}`]);
  let left = input.cents ?? Infinity;
  let done = 0;
  for (const use of await heldBy(client, bill)) {
    const cents = Math.min(left, use.cents);
    if (cents <= 0) break;
    // Canceling a credit cancels what was unused then. What a bill gives back can be used again.
    const row = (await client.query(
      `update tuition_credits set remaining_cents = least(amount_cents, remaining_cents + $2), voided = false, voided_at = null, voided_by = null, void_reason = null
        where id = $1 returning remaining_cents`, [use.creditId, cents])).rows[0];
    await saveEvent(client, bill, { creditId: use.creditId, action: 'returned', cents, remaining: Number(row.remaining_cents), familyId: use.familyId, by: input.by, note: input.note.slice(0, 300) });
    left -= cents;
    done += cents;
    // An intro credit ends with the enrollment, so it does not come back to a student who left.
    const gone = (await client.query(
      `select 1 from intro_credits i where i.credit_id = $1
          and not exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id join locations l on l.id = ms.location_id
                           where mm.member_id = i.member_id and l.brand::text = i.brand and ms.status::text in ('active', 'hold', 'pending_cancel', 'past_due'))`, [use.creditId])).rows[0];
    if (gone) await voidCredit(client, { creditId: use.creditId, by: input.by, reason: 'Enrollment canceled' });
  }
  if (done && input.fixBill !== false) {
    // A bill that was never collected goes back to its price. A charged one keeps what was taken.
    await client.query(
      `update recurring_billing_items set credit_cents = greatest(0, credit_cents - $3), amount_cents = amount_cents + $3, total_cents = total_cents + $3, updated_at = now()
        where schedule_id = $1 and bill_date = $2::date and status <> 'charged' and credit_cents >= $3`,
      [bill.scheduleId, bill.dueOn, done],
    );
  }
  return done;
}

/** Cancel what is left of a credit. What was used stays used. Answers how much was canceled. */
export async function voidCredit(client: Sql, input: { creditId: string; by: string; reason: string }): Promise<number> {
  const row = (await client.query(`select family_id, location_id, remaining_cents, voided from tuition_credits where id = $1 for update`, [input.creditId])).rows[0];
  const cents = Number(row?.remaining_cents) || 0;
  if (!row || row.voided || !cents) return 0;
  await client.query(`update tuition_credits set voided = true, remaining_cents = 0, voided_at = now(), voided_by = $2, void_reason = $3 where id = $1`, [input.creditId, input.by, input.reason]);
  await client.query(
    `insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, actor_email, note) values ($1, $2, 'voided', $3, 0, $4, $5)`,
    [input.creditId, row.family_id, -cents, input.by, input.reason],
  );
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'tuition_credit_canceled', 'tuition_credit', $2, $3, $4::jsonb)`,
    [input.by, input.creditId, row.location_id, JSON.stringify({ amountCents: cents, reason: input.reason })],
  );
  return cents;
}

/** The next bill was moved to another day without being billed. A credit chosen for it goes along. */
export function moveChosenCredit(client: Sql, input: { scheduleId: string; from: string; to: string }) {
  return client.query(
    `update tuition_credits set due_on = $3::date where schedule_id = $1 and due_on = $2::date and voided = false and remaining_cents > 0`,
    [input.scheduleId, input.from, input.to],
  );
}

const dollars = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

/** What a payment was for, as the payment history and the exports show it. The amount beside it is what was collected. */
export function creditedDescription(name: string, creditCents: number, introCents = 0): string {
  const other = creditCents - introCents;
  const parts = [introCents > 0 ? `${dollars(introCents)} same-day intro credit` : '', other > 0 ? `${dollars(other)} credit` : ''].filter(Boolean);
  return parts.length ? `${name} (after ${parts.join(' and ')})` : name;
}

/** Receipt lines: the price, and the credit as its own line. */
export function creditedItems(name: string, line: { tuitionCents: number; creditCents?: number }, introCents = 0): Array<{ description: string; qty: number; amountCents: number }> {
  const credit = line.creditCents || 0;
  const minus = (description: string, cents: number) => (cents > 0 ? [{ description, qty: 1, amountCents: -cents }] : []);
  return [{ description: name, qty: 1, amountCents: line.tuitionCents + credit }, ...minus(INTRO_LABEL, introCents), ...minus('Credit', credit - introCents)];
}

/** SQL: every time a credit was used on a tuition bill, or given back (negative). No money moved, so these are never revenue. */
export const CREDITS_USED = `
  select e.id, (e.created_at at time zone 'America/Chicago')::date as used_on, e.created_at as at, s.location_id, e.actor_email,
         case e.action when 'applied' then e.amount_cents else -e.amount_cents end as credit_cents,
         case when s.location_id like 'goninja%' then 'gn_classes' else 'tuition' end as kind, e.note,
         case when exists (select 1 from intro_credits i where i.credit_id = e.credit_id) then '${INTRO_LABEL}' else 'Credit' end || case e.action when 'applied' then ' used on ' else ' given back from ' end || coalesce(nullif(s.plan_name, ''), 'tuition') || ' due ' || to_char(e.bill_date, 'YYYY-MM-DD') as description,
         (select min(mm.member_id::text) from membership_members mm where mm.membership_id = s.membership_id) as member_id
    from tuition_credit_events e join imported_billing_schedules s on s.id = e.schedule_id
   where e.action in ('applied', 'returned')`;
