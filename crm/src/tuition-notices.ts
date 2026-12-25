/**
 * The two emails automatic tuition can send: a receipt, and a notice that a payment did not go
 * through. The money is already settled when these run. They never throw and never change a bill.
 *
 * Receipt: only to a parent who turned it on (tuition-receipts.ts), once for each bill that was
 * paid. Receipts for one-time purchases are in sale-receipt.ts.
 *
 * Declined notice: for every try that was declined, and for a bank payment the bank sent back.
 * No family choice, unsubscribe link, or school setting holds it back. Only these do: billing
 * notices or email are off for the whole CRM, nobody in the family has an email, or the email
 * came back as undeliverable. Then the desk gets a task to call the family.
 *
 * Both are written down in transactional_messages, so asking twice sends once.
 */
import { recurringInvoiceNumber, type PlanLine } from './billing-plan.ts';
import { asDay } from './dates.ts';
import { recipientKey } from './outbound.ts';
import { accountEmailDeps, applyPaymentFollowUp, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { receiptParents } from './tuition-receipts.ts';

/** One bill, as both emails need it. */
export type TuitionBill = {
  locationId: string;
  familyId: string | null;
  memberId: string | null;
  membershipId: string | null;
  /** Without the try number, so it stays the same for the whole bill. */
  invoiceNumber: string;
  amountCents: number;
  /** The day it was paid, or tried. */
  on: string;
  method: { type: string; brand: string | null; last4: string | null } | null;
};

export const billOf = (line: PlanLine, on: string): TuitionBill => ({
  locationId: line.locationId, familyId: line.familyId, memberId: line.memberId, membershipId: line.membershipId,
  invoiceNumber: line.invoiceNumber, amountCents: line.totalCents, on, method: line.method,
});

/** "the Visa ending in 4242", "the bank account ending in 6789", or '' when the last four are not known. */
export function methodWords(method: TuitionBill['method']): string {
  const last4 = String(method?.last4 || '').replace(/\D/g, '').slice(-4);
  if (!method || last4.length !== 4) return '';
  if (method.type === 'bank') return `the bank account ending in ${last4}`;
  return `the ${String(method.brand || '').replace(/[^A-Za-z ]/g, '').trim().slice(0, 20) || 'card'} ending in ${last4}`;
}

/** "Sam", or "Sam and Ana" when one membership covers both. */
async function studentNames(db: Queryable, bill: TuitionBill): Promise<string> {
  const names = (await db.query(
    `select distinct btrim(m.first_name) as name from members m
      where m.id = $2::uuid or m.id in (select member_id from membership_members where membership_id = $1::uuid) order by 1`,
    [bill.membershipId, bill.memberId],
  )).rows.map(row => String(row.name || '')).filter(Boolean);
  return names.length > 2 ? `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}` : names.join(' and ');
}

type Reach = { email: string; firstName: string; phone: string | null; bounced: boolean };

/** Who hears about a declined payment: the paying parent, then another parent, then an adult who pays for themselves. */
async function noticePeople(db: Queryable, bill: TuitionBill): Promise<Reach[]> {
  const rows = (await db.query(
    `select p.email, p.first_name, p.phone,
            exists (select 1 from message_suppressions s where s.channel = 'email' and s.address = p.email and s.reason = 'bounced') as bounced
       from (select lower(btrim(e.email)) as email, g.first_name, g.phone, case when gf.role = 'payer' then 0 else 1 end as place, e.n, g.id
               from guardian_families gf join guardians g on g.id = gf.guardian_id
              cross join lateral (values (g.email, 1), (g.secondary_email, 2)) e(email, n)
              where gf.family_id = $1::uuid
             union all
             select lower(btrim(m.email)), m.first_name, null, 2, 1, m.id from members m
              where m.id = $2::uuid and not exists (select 1 from guardian_families gf where gf.family_id = $1::uuid)) p
      where p.email like '%_@_%' and p.email not like '%@placeholder.invalid'
      order by p.place, p.id, p.n`,
    [bill.familyId, bill.memberId],
  )).rows;
  return rows.map(row => ({
    email: String(row.email), firstName: String(row.first_name || '').trim(), phone: row.phone == null ? null : String(row.phone), bounced: row.bounced === true,
  }));
}

export type PaidBill = TuitionBill & {
  transactionId: string | null;
  feeCents: number;
  items: Array<{ description: string; qty: number; amountCents: number }>;
};

/** Answers what happened, for the bill. 'not_asked' when no parent turned receipts on. */
export async function sendTuitionReceipts(db: Queryable, deps: FollowUpDeps, bill: PaidBill): Promise<string> {
  const parents = await receiptParents(db, bill.familyId);
  if (!parents.length) return 'not_asked';
  const students = await studentNames(db, bill);
  const statuses: string[] = [];
  for (const parent of parents) {
    const sent = await applyPaymentFollowUp(accountEmailDeps(deps, db), {
      outcome: 'charged', source: 'recurring', locationId: bill.locationId, amountCents: bill.amountCents, on: bill.on,
      invoiceNumber: bill.invoiceNumber, transactionId: bill.transactionId, purpose: 'Tuition',
      memberId: bill.memberId, familyId: bill.familyId, email: parent.email,
      receiptKey: `tuition:${bill.invoiceNumber}:${recipientKey(parent.email)}`,
      items: bill.items, feeCents: bill.feeCents,
      tuition: { students, parentName: parent.firstName, paidWith: methodWords(bill.method) },
    });
    const status = sent.receipt?.status ?? 'failed';
    statuses.push(status === 'duplicate' ? 'sent' : status);
  }
  return statuses.find(status => status === 'sent') || statuses[0];
}

/**
 * Receipts for bills that turned out to be paid after the charge gave no clear answer: Authorize.net
 * confirmed them later, or the run had stopped. Everything else was looked at right after the charge.
 */
export async function sendLateReceipts(db: Queryable, deps: FollowUpDeps, on: string): Promise<void> {
  const rows = (await db.query(
    `select i.id::text as id, i.location_id, i.membership_id::text as membership_id, i.schedule_id::text as schedule_id, i.bill_date::text as bill_date, p.*
       from recurring_billing_items i
       cross join lateral (
         select min(p.family_id::text) as family_id, min(p.member_id::text) as member_id, min(p.paid_on)::text as paid_on,
                min(p.method) as method, min(p.brand) as brand, min(p.last4) as last4, min(p.gateway_trans_id) as transaction_id,
                sum(p.amount_cents)::int as cents, sum(p.fee_cents)::int as fee_cents, min(p.description) as description
           from manual_payments p
          where p.claim_key = 'recurring:' || i.schedule_id || ':' || to_char(i.bill_date, 'YYYY-MM-DD') and p.entry_type = 'payment' and p.status = 'paid') p
      where i.status = 'charged' and i.notification_status is null and i.bill_date > $1::date - 30 and p.cents is not null
      order by i.id limit 200`,
    [on],
  )).rows;
  for (const row of rows) {
    const status = await sendTuitionReceipts(db, deps, {
      locationId: String(row.location_id), familyId: row.family_id as string | null, memberId: row.member_id as string | null, membershipId: row.membership_id as string | null,
      invoiceNumber: recurringInvoiceNumber(String(row.schedule_id), String(row.bill_date)), amountCents: Number(row.cents) + Number(row.fee_cents), on: asDay(row.paid_on) || on,
      method: { type: String(row.method), brand: row.brand as string | null, last4: row.last4 as string | null },
      transactionId: row.transaction_id as string | null, feeCents: Number(row.fee_cents),
      items: [{ description: String(row.description || 'Tuition'), qty: 1, amountCents: Number(row.cents) }],
    });
    await db.query(`update recurring_billing_items set notification_status = $2 where id = $1`, [row.id, status]);
  }
}

const WHY_NOT: Record<string, string> = {
  no_email: 'Nobody in this family has an email on file.',
  bounced: 'The email on file does not work. Messages to it come back.',
  disabled: 'Declined payment emails are turned off for the whole CRM.',
  skipped: 'Emails from the CRM are held back right now.',
};

/**
 * Tell the family one try was declined, or that the bank sent a payment back. One email for
 * one try. When it cannot reach anybody, the desk gets one task for the bill.
 */
export async function sendDeclineNotice(db: Queryable, deps: FollowUpDeps, bill: TuitionBill & {
  /** 1 for the first try. */
  attempt: number;
  /** The day the next try is planned. Null when the CRM will not try again. */
  retryOn: string | null;
  /** The bank sent the money back on this day. */
  returnedOn?: string | null;
}): Promise<string> {
  let status = 'failed';
  try {
    const people = await noticePeople(db, bill);
    const to = people.find(person => !person.bounced);
    if (!people.length) status = 'no_email';
    else if (!to) status = 'bounced';
    else {
      const sent = await applyPaymentFollowUp(accountEmailDeps(deps, db), {
        outcome: 'failed', source: 'recurring', locationId: bill.locationId, amountCents: bill.amountCents, on: bill.on,
        invoiceNumber: bill.invoiceNumber, transactionId: null, purpose: 'Tuition',
        memberId: bill.memberId, familyId: bill.familyId, email: to.email, phone: to.phone,
        attempt: bill.attempt, notice: 'always', noticeKey: `${bill.invoiceNumber}:${bill.returnedOn ? 'returned' : bill.attempt}`,
        retryOn: bill.retryOn, returnedOn: bill.returnedOn ?? null,
        tuition: { students: await studentNames(db, bill), parentName: to.firstName, paidWith: methodWords(bill.method) },
      });
      status = sent.declineEmail?.status ?? 'failed';
      if (status === 'sent' || status === 'duplicate') return 'sent';
    }
  } catch (err) {
    console.error(JSON.stringify({ event: 'decline_notice_failed', invoiceNumber: bill.invoiceNumber, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
  await addPaymentTask(db, {
    key: `family-not-told:${bill.invoiceNumber}`,
    locationId: bill.locationId,
    memberId: bill.memberId,
    invoiceNumber: bill.invoiceNumber,
    title: 'A family was not told their tuition payment failed',
    body: `$${(bill.amountCents / 100).toFixed(2)} on ${bill.returnedOn || bill.on}. ${WHY_NOT[status] || 'The email could not be sent.'} Please call them.`,
  }).catch(() => false);
  return status;
}
