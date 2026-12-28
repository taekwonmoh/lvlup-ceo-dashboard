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
 * A bill the CRM did not try at all, because the saved card has expired, sends the same kind of
 * notice once. A family with no saved card is not emailed: the desk gets a task.
 *
 * All are written down in transactional_messages, so asking twice, or twice at once, sends once.
 */
import { addDays } from './billing.ts';
import { recurringInvoiceNumber, shareInvoiceNumber, type PlanLine } from './billing-plan.ts';
import { asDay } from './dates.ts';
import { borrowedFrom } from './goninja-card.ts';
import { recipientKey } from './outbound.ts';
import { accountEmailDeps, applyPaymentFollowUp, type FollowUpDeps } from './payment-followup.ts';
import { loadMoneyTaken } from './money-back.ts';
import { isSeparate } from './payer-scope.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask, closePaymentTask, type PaymentTask } from './payment-tasks.ts';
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
  method: { type: string; brand: string | null; last4: string | null; /** "LVLUP Waunakee", for a Go Ninja bill on a method saved there. */ savedAt?: string | null } | null;
  /** One of two payers, when it is their share or their card. Nobody else in the family hears about it. */
  payerGuardianId?: string | null;
  /** The school adds a card fee, and `amountCents` is without it: no card is picked yet. */
  beforeCardFee?: boolean;
};

export const billOf = (line: PlanLine, on: string): TuitionBill => ({
  locationId: line.locationId, familyId: line.familyId, memberId: line.memberId, membershipId: line.membershipId,
  invoiceNumber: line.invoiceNumber, amountCents: line.totalCents, on, payerGuardianId: line.share?.guardianId ?? line.payer?.guardianId ?? null,
  method: line.method && { type: line.method.type, brand: line.method.brand, last4: line.method.last4, savedAt: borrowedFrom(line.locationId, line.method.merchantLocationId) },
});

/** "the Visa ending in 4242", "the bank account ending in 6789", or '' when the last four are not known. */
export function methodWords(method: TuitionBill['method']): string {
  const last4 = String(method?.last4 || '').replace(/\D/g, '').slice(-4);
  if (!method || last4.length !== 4) return '';
  const where = method.savedAt ? ` saved at ${method.savedAt}` : '';
  if (method.type === 'bank') return `the bank account ending in ${last4}${where}`;
  return `the ${String(method.brand || '').replace(/[^A-Za-z ]/g, '').trim().slice(0, 20) || 'card'} ending in ${last4}${where}`;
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

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const owed = (bill: TuitionBill) => `${dollars(bill.amountCents)}${bill.beforeCardFee ? ' before the card fee,' : ''}`;

type Reach = { email: string; firstName: string; phone: string | null; bounced: boolean };

/** Who hears about a declined payment: the paying parent, then another parent, then an adult who pays for themselves. */
async function noticePeople(db: Queryable, bill: TuitionBill): Promise<Reach[]> {
  // Two people pay for this family and nobody knows whose bill it is. The desk is asked, and neither is written to.
  if (!bill.payerGuardianId && await isSeparate(db, bill.familyId)) return [];
  const rows = (await db.query(
    `select p.email, p.first_name, p.phone,
            exists (select 1 from message_suppressions s where s.channel = 'email' and s.address = p.email and s.reason = 'bounced') as bounced
       from (select lower(btrim(e.email)) as email, g.first_name, g.phone, case when gf.role = 'payer' then 0 else 1 end as place, e.n, g.id
               from guardian_families gf join guardians g on g.id = gf.guardian_id
              cross join lateral (values (g.email, 1), (g.secondary_email, 2)) e(email, n)
              where gf.family_id = $1::uuid and ($3::uuid is null or g.id = $3::uuid)
             union all
             select lower(btrim(m.email)), m.first_name, null, 2, 1, m.id from members m
              where m.id = $2::uuid and not exists (select 1 from guardian_families gf where gf.family_id = $1::uuid)) p
      where p.email like '%_@_%' and p.email not like '%@placeholder.invalid'
      order by p.place, p.id, p.n`,
    [bill.familyId, bill.memberId, bill.payerGuardianId ?? null],
  )).rows;
  return rows.map(row => ({
    email: String(row.email), firstName: String(row.first_name || '').trim(), phone: row.phone == null ? null : String(row.phone), bounced: row.bounced === true,
  }));
}

/**
 * Is this card the reader's own? Yes when they saved it themselves, or when it is the family's and there
 * is no other parent whose it could be. Two parents and nothing written down is a no.
 */
async function theirCard(db: Queryable, bill: TuitionBill, profileId: string, email: string): Promise<boolean> {
  const row = (await db.query(
    `select pp.family_id = $2::uuid as own, a.email as added_by, (select count(*) from guardian_families where family_id = $2::uuid)::int as parents,
            exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id
                     where gf.family_id = $2::uuid and $3 in (lower(btrim(g.email)), lower(btrim(g.secondary_email))) and a.email in (lower(btrim(g.email)), lower(btrim(g.secondary_email)))) as same_person
       from payment_profiles pp
       left join lateral (select lower(btrim(l.actor_email)) as email from audit_log l
                           where l.entity_type = 'payment_profile' and l.entity_id = pp.id and l.action = 'payment_method_added' and l.detail->>'by' = 'family'
                           order by l.at desc limit 1) a on true
      where pp.id = $1::uuid`,
    [profileId, bill.familyId, email],
  )).rows[0];
  if (row?.own !== true) return false;
  return row.added_by ? row.added_by === email || row.same_person === true : Number(row.parents) <= 1;
}

/** For an address that does not work, so nobody tries it again. */
export const NEW_EMAIL_WORDS = 'find the payment in Billing, Transactions, press Email receipt, and type the new email.';

/**
 * One parent did not get this receipt. Names them, because another parent may have it.
 * `ref`: the payment, or a bill's number. `why`: null when that address does not work.
 */
export function missedReceiptTask(paid: {
  ref: string; locationId: string; memberId: string | null; paymentRef?: string | null; invoiceNumber: string | null; cents: number; on: string; refund?: boolean;
}, parent: { email: string; firstName: string }, why: string | null): PaymentTask {
  const name = parent.firstName.trim();
  return {
    key: `receipt-not-sent:${paid.ref}:${recipientKey(parent.email)}`, locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef ?? null, invoiceNumber: paid.invoiceNumber,
    title: `A ${paid.refund ? 'refund ' : ''}receipt could not be emailed to ${name || 'a parent'}`,
    body: `${dollars(paid.cents)} on ${paid.on}. ${name ? `${name} (${parent.email})` : parent.email} ${paid.refund ? 'should hear that this money went back' : 'asked for tuition receipts'}. ${why
      ? `${why} To send this one, find the payment in Billing, Transactions, press Email receipt, and use this parent's email.`
      : `That address does not work. Ask this parent for an email that works, and change it on the profile, so the next receipts arrive. To send this one, ${NEW_EMAIL_WORDS} Then press Done here.`}`,
  };
}

export type PaidBill = TuitionBill & {
  transactionId: string | null;
  feeCents: number;
  items: Array<{ description: string; qty: number; amountCents: number }>;
  /** Part of it went back before this receipt went out. */
  givenBackCents?: number;
};

/** What makes one parent's automatic receipt for one bill different from every other email. */
export const tuitionReceiptKey = (invoiceNumber: string, email: string) => `tuition:${invoiceNumber}:${recipientKey(email)}`;

/** Email is switched on, and a setting it cannot go without is missing. */
const NOT_SET_UP: Record<string, string> = {
  no_sender: 'the key of the mail service is missing',
  no_from_address: 'this school has no From address',
  bad_sender: 'the From address of this school is not a real address',
};

/** One task for the school, the first day. Each receipt is still tried again every morning. */
const setupTask = (locationId: string, why: string): PaymentTask => ({
  key: `email-not-set-up:${locationId}`, locationId, memberId: null,
  title: 'Tuition receipts cannot be emailed',
  body: `Email is on, but ${NOT_SET_UP[why]}. Parents who asked for tuition receipts are not getting them. Please tell the owner. The CRM tries again each morning, for 30 days.`,
});

/** A receipt the mail service has not taken for this many days goes to the desk as well. */
const REFUSED_DAYS = 3;

/**
 * Answers what happened, for the bill. 'not_asked' when no parent turned receipts on. `later`:
 * sendLateReceipts tries again what did not work, so it is not for the desk yet. `tooLong`: it has
 * been tried for days, so the desk is told, and it is still tried.
 */
export async function sendTuitionReceipts(db: Queryable, deps: FollowUpDeps, bill: PaidBill, later = false, tooLong = false): Promise<string> {
  const parents = await receiptParents(db, bill.familyId, bill.payerGuardianId);
  if (!parents.length) return 'not_asked';
  const students = await studentNames(db, bill);
  const statuses: string[] = [];
  for (const parent of parents) {
    const sent = await applyPaymentFollowUp(accountEmailDeps(deps, db), {
      outcome: 'charged', source: 'recurring', locationId: bill.locationId, amountCents: bill.amountCents, on: bill.on,
      invoiceNumber: bill.invoiceNumber, transactionId: bill.transactionId, purpose: 'Tuition',
      memberId: bill.memberId, familyId: bill.familyId, email: parent.email,
      receiptKey: tuitionReceiptKey(bill.invoiceNumber, parent.email),
      items: bill.items, feeCents: bill.feeCents, givenBackCents: bill.givenBackCents, statementName: bill.method?.savedAt,
      tuition: { students, parentName: parent.firstName, paidWith: methodWords(bill.method) },
    });
    let status = sent.receipt?.status ?? 'failed';
    if (status === 'unclear' && later) status = 'failed';
    // Off on purpose is off. Anything else that held it back is not: it is tried again, and the desk hears.
    const why = sent.receipt?.reason ?? '';
    if (status === 'skipped') status = why === 'delivery_off' ? 'disabled' : 'failed';
    if (NOT_SET_UP[why]) await addPaymentTask(db, setupTask(bill.locationId, why));
    statuses.push(status === 'duplicate' ? 'sent' : status);
    // One task for this parent, and not one a month: the address stays wrong until somebody changes it.
    const task = (why: string | null) => missedReceiptTask({
      ref: why ? bill.invoiceNumber : 'bounced', locationId: bill.locationId, memberId: bill.memberId, invoiceNumber: bill.invoiceNumber, cents: bill.amountCents, on: bill.on,
    }, parent, why);
    if (status === 'suppressed') await addPaymentTask(db, task(null));
    else if (status === 'unclear') await addPaymentTask(db, task('The CRM could not tell if the email went out, so it may not have arrived.'));
    else if (status === 'failed' && tooLong) await addPaymentTask(db, task(`The CRM tried for ${REFUSED_DAYS} days and could not send it.`));
    else if (statuses.at(-1) === 'sent') {
      await closePaymentTask(db, task('Sent.').key);
      if (status === 'sent') await closePaymentTask(db, setupTask(bill.locationId, '').key);
    }
  }
  // One that failed is tried again (sendLateReceipts), and the parents who got theirs are not emailed twice.
  return statuses.find(status => status === 'sending') || statuses.find(status => status === 'failed') || statuses.find(status => status === 'sent') || statuses[0];
}

/** The charges, and the Worker's own limit, never wait longer than this for late emails. The rest goes next time. */
export const LATE_MS = 60_000;

/**
 * Receipts for bills that turned out to be paid after the charge gave no clear answer: Authorize.net
 * confirmed them later, staff did, or the run had stopped. And for receipts the mail service did not
 * take. It goes by the day the payment was saved: a bill can be paid long after it was due.
 * One that was canceled or given back in full since gets no receipt. The refund email told them.
 * The run calls it before the charges (`later`), while yesterday's key still counts, and after them.
 */
export async function sendLateReceipts(db: Queryable, deps: FollowUpDeps, on: string, later = false): Promise<void> {
  const rows = (await db.query(
    `select i.*, p.*
       from (select i.id, null::uuid as share_id, null::smallint as slot, i.location_id, i.membership_id::text as membership_id, i.schedule_id::text as schedule_id, i.bill_date::text as bill_date,
                    'recurring:' || i.schedule_id || ':' || to_char(i.bill_date, 'YYYY-MM-DD') as claim_key
               from recurring_billing_items i where i.status = 'charged' and (i.notification_status is null or i.notification_status = 'failed')
             union all
             -- One payer's own share, paid by the run. Only that parent hears, and only if they asked for receipts.
             select i.id, x.id, x.slot, i.location_id, i.membership_id::text, i.schedule_id::text, i.bill_date::text, x.claim_key
               from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
              where x.status = 'paid' and x.gateway_transaction_id is not null and (x.notification_status is null or x.notification_status = 'failed')) i
       cross join lateral (
         select min(p.payer_guardian_id::text) as payer_id, min(p.family_id::text) as family_id, min(p.member_id::text) as member_id, min(p.paid_on)::text as paid_on,
                min(p.method) as method, min(p.brand) as brand, min(p.last4) as last4, min(p.merchant_location_id) as account, min(p.gateway_trans_id) as transaction_id,
                sum(p.amount_cents)::int as cents, sum(p.fee_cents)::int as fee_cents, min(p.description) as description,
                min(p.recorded_at) as recorded_at, to_char(min(p.recorded_at) at time zone 'America/Chicago', 'YYYY-MM-DD') as saved_on, min(p.payment_ref::text) as payment_ref, bool_or(p.receipt_status is not distinct from 'before') as before_receipts
           from manual_payments p
          where p.claim_key = i.claim_key and p.entry_type = 'payment' and p.status = 'paid') p
      where p.recorded_at > now() - interval '30 days' and not p.before_receipts
      order by i.id, i.slot limit 200`,
  )).rows;
  const taken = await loadMoneyTaken(db, rows.map(row => String(row.payment_ref)));
  const until = Date.now() + LATE_MS;
  for (const row of rows) {
    if (Date.now() > until) return;
    const back = taken.get(String(row.payment_ref));
    const givenBackCents = back ? back.cents - back.waitingCents : 0;
    const since = [asDay(row.paid_on) || on, String(row.saved_on)].sort()[1];
    const status = givenBackCents > 0 && givenBackCents >= Number(row.cents) + Number(row.fee_cents) ? 'not_asked' : await sendTuitionReceipts(db, deps, {
      locationId: String(row.location_id), familyId: row.family_id as string | null, memberId: row.member_id as string | null, membershipId: row.membership_id as string | null,
      payerGuardianId: row.payer_id as string | null,
      invoiceNumber: row.share_id ? shareInvoiceNumber(String(row.schedule_id), String(row.bill_date), Number(row.slot) as 1 | 2) : recurringInvoiceNumber(String(row.schedule_id), String(row.bill_date)), amountCents: Number(row.cents) + Number(row.fee_cents), on: asDay(row.paid_on) || on,
      method: { type: String(row.method), brand: row.brand as string | null, last4: row.last4 as string | null, savedAt: borrowedFrom(String(row.location_id), row.account as string | null) },
      transactionId: row.transaction_id as string | null, feeCents: Number(row.fee_cents),
      items: [{ description: String(row.description || 'Tuition'), qty: 1, amountCents: Number(row.cents) }], givenBackCents,
    }, later, !later && addDays(since, REFUSED_DAYS) <= on);
    if (status !== 'sending') await db.query(`update ${row.share_id ? 'recurring_billing_shares' : 'recurring_billing_items'} set notification_status = $2 where id = $1`, [row.share_id || row.id, status]);
  }
}

const expiredKey = (invoiceNumber: string) => `${invoiceNumber}:expired`;

const WHY_NOT: Record<string, string> = {
  no_email: 'Nobody in this family has an email on file.',
  bounced: 'The email on file does not work. Messages to it come back.',
  disabled: 'Declined payment emails are turned off for the whole CRM.',
  skipped: 'Emails from the CRM are held back right now.',
  unclear: 'The CRM could not tell if the email went out, so they may not have it.',
  late: 'The billing run stopped before the email went out, and the day of the next try is here.',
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
  /** Nothing was tried: `method` is a card that has expired, and `on` is the day the bill was due. */
  expired?: boolean;
  /** With `expired`: the saved method, to say "your Visa" to the person whose card it is. */
  cardId?: string;
}): Promise<string> {
  let status = 'failed';
  try {
    const people = await noticePeople(db, bill);
    const to = people.find(person => !person.bounced);
    if (!people.length) status = 'no_email';
    else if (!to) status = 'bounced';
    else {
      const words = methodWords(bill.method) || (bill.expired ? 'the saved card' : '');
      const sent = await applyPaymentFollowUp(accountEmailDeps(deps, db), {
        outcome: 'failed', source: 'recurring', locationId: bill.locationId, amountCents: bill.amountCents, on: bill.on,
        invoiceNumber: bill.invoiceNumber, transactionId: null, purpose: 'Tuition',
        memberId: bill.memberId, familyId: bill.familyId, email: to.email, phone: to.phone,
        attempt: bill.attempt, notice: 'always', noticeKey: bill.expired ? expiredKey(bill.invoiceNumber) : `${bill.invoiceNumber}:${bill.returnedOn ? 'returned' : bill.attempt}`,
        retryOn: bill.retryOn, returnedOn: bill.returnedOn ?? null, expired: bill.expired, beforeCardFee: bill.beforeCardFee,
        tuition: { students: await studentNames(db, bill), parentName: to.firstName, paidWith: bill.cardId && await theirCard(db, bill, bill.cardId, to.email) ? words.replace(/^the /, 'your ') : words },
      });
      status = sent.declineEmail?.status ?? 'failed';
      if (status === 'sent') await closePaymentTask(db, `family-not-told:${bill.invoiceNumber}`).catch(() => undefined);
      if (status === 'sent' || status === 'duplicate') return 'sent';
      // Another run is telling them right now, and says so if it cannot.
      if (status === 'sending') return status;
    }
  } catch (err) {
    console.error(JSON.stringify({ event: 'decline_notice_failed', invoiceNumber: bill.invoiceNumber, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
  await askToCall(db, bill, status);
  return status;
}

/** One task for one bill, however many tries nobody heard about. */
async function askToCall(db: Queryable, bill: TuitionBill & { returnedOn?: string | null; expired?: boolean }, status: string): Promise<void> {
  const card = methodWords(bill.method) || 'the saved card';
  await addPaymentTask(db, {
    key: `family-not-told:${bill.invoiceNumber}`,
    locationId: bill.locationId,
    memberId: bill.memberId,
    invoiceNumber: bill.invoiceNumber,
    title: `A family ${status === 'unclear' ? 'may not know' : 'was not told'} their ${bill.expired ? 'saved card expired' : 'tuition payment failed'}`,
    body: `${owed(bill)} ${bill.expired ? `due ${bill.on}. It was not charged, because ${card} has expired` : `on ${bill.returnedOn || bill.on}`}. ${status === 'no_email' && bill.payerGuardianId ? 'The parent who pays this has no email on file.' : WHY_NOT[status] || 'The email could not be sent.'} Please call them.`,
  }).catch(() => false);
}

/** A bill the CRM should charge, and no card or bank account to charge. One task for the bill, and no email. */
export async function askForSavedCard(db: Queryable, bill: TuitionBill): Promise<void> {
  await addPaymentTask(db, {
    key: `no-saved-card:${bill.invoiceNumber}`, locationId: bill.locationId, memberId: bill.memberId, invoiceNumber: bill.invoiceNumber,
    title: 'A tuition bill has no saved card',
    body: `${owed(bill)} due ${bill.on}. It was not charged, because this family has no saved card or bank account that works at this school. Please call them to add one.`,
  });
}

/**
 * The family was told their card had expired, and they saved a new one. The bill was still not charged
 * in time, because the school had reached its limit for the day or was paused, or the bill had already
 * been declined, and now the CRM does not charge it by itself. They think it is paid, or will be, so the desk gets one task.
 */
export async function askToChargeNewCard(db: Queryable, bill: TuitionBill, itemId: string | null = null): Promise<void> {
  const told = await db.query(
    `select 1 from transactional_messages t where t.kind = 'payment_failed' and t.idempotency_key = $1 and t.status = 'sent'
        -- Tried again after that email: that try has its own answer, and its own email.
        and not exists (select 1 from recurring_billing_items i where i.id = $2::uuid and i.attempted_at > t.created_at)`,
    [expiredKey(bill.invoiceNumber), itemId]);
  if (!told.rows.length) return;
  await closePaymentTask(db, `card-still-expired:${bill.invoiceNumber}`);
  await addPaymentTask(db, {
    key: `new-card-waiting:${bill.invoiceNumber}`, locationId: bill.locationId, memberId: bill.memberId, invoiceNumber: bill.invoiceNumber,
    title: 'A family added a new card, and their tuition was not charged',
    body: `${owed(bill)} due ${bill.on}. We emailed this family that their card had expired, and they have a card or bank account that works now. The bill will not be charged by itself any more. Please charge it in Billing.`,
  });
}

/**
 * The family was told their card had expired, and still no card works. The desk gets one task for the
 * bill: the morning after somebody entered a card and it kept the old date, or once the bill is `late`.
 */
export async function askAboutExpiredCard(db: Queryable, bill: TuitionBill, late: boolean): Promise<void> {
  const told = (await db.query(
    `select exists (select 1 from audit_log l
                     where l.entity_type = 'payment_profile' and l.action in ('payment_method_added', 'payment_method_already_saved') and l.at > t.created_at
                       and l.detail->>'familyId' = $2 and l.location_id = $3) as tried
       from transactional_messages t where t.kind = 'payment_failed' and t.idempotency_key = $1 and t.status = 'sent'`,
    [expiredKey(bill.invoiceNumber), bill.familyId, bill.locationId])).rows[0];
  if (!told || (!told.tried && !late)) return;
  await addPaymentTask(db, {
    key: `card-still-expired:${bill.invoiceNumber}`, locationId: bill.locationId, memberId: bill.memberId, invoiceNumber: bill.invoiceNumber,
    title: 'A tuition bill waits, and the saved card is still expired',
    body: `${owed(bill)} due ${bill.on}. We emailed this family that their card had expired. ${told.tried ? 'They entered a card since then, but the CRM still has an old date for it.' : 'They have not saved one that works.'} It was not charged. Please call them. If the new card has the same number, press Edit on the saved card and enter the new date.`,
  });
}

/**
 * Declined tries nobody was told about, because the run stopped between saving the answer and
 * sending the email. Each keeps its own key, so an email that did go out is not sent again. A bill
 * paid or closed since is left alone, and so is one that is open because money went back.
 * `only`: just these bills, before the charges. The others wait until the run has looked at them.
 */
export async function sendLateDeclines(db: Queryable, deps: FollowUpDeps, now: Date, on: string, only: string[] | null = null): Promise<void> {
  const rows = (await db.query(
    `select i.id::text as id, i.location_id, i.membership_id::text as membership_id, i.schedule_id::text as schedule_id, i.bill_date::text as bill_date,
            i.total_cents, i.attempt_count, i.retry_on::text as retry_on, i.payer_guardian_id::text as payer_id, to_char(i.attempted_at at time zone 'America/Chicago', 'YYYY-MM-DD') as tried_on,
            ms.family_id::text as family_id, pp.method_type, pp.brand, pp.last4, coalesce(pp.location_id, i.merchant_location_id) as account,
            (select m.id::text from membership_members mm join members m on m.id = mm.member_id
              where mm.membership_id = i.membership_id order by m.status::text in ('cancelled', 'inactive'), m.id limit 1) as member_id
       from recurring_billing_items i
       left join memberships ms on ms.id = i.membership_id
       left join payment_profiles pp on pp.id = i.payment_profile_id
      where i.status = 'declined' and i.notification_status is null and i.gateway_transaction_id is null
        and coalesce(i.reason, '') not in ('payment_returned', 'payment_disputed', 'payment_refunded', 'answered_not_charged')
        -- Not one another run may be sending right now.
        and i.attempted_at > $1::timestamptz - interval '14 days' and i.attempted_at < $1::timestamptz - interval '20 minutes'
        and ($2::text[] is null or i.id::text = any($2::text[]))
      order by i.id limit 200`,
    [now.toISOString(), only],
  )).rows;
  const until = Date.now() + LATE_MS;
  for (const row of rows) {
    if (Date.now() > until) return;
    const retryOn = asDay(row.retry_on);
    const bill: TuitionBill = {
      locationId: String(row.location_id), familyId: row.family_id as string | null, memberId: row.member_id as string | null, membershipId: row.membership_id as string | null,
      invoiceNumber: recurringInvoiceNumber(String(row.schedule_id), String(row.bill_date)), amountCents: Number(row.total_cents), on: String(row.tried_on), payerGuardianId: row.payer_id as string | null,
      method: row.method_type == null ? null : { type: String(row.method_type), brand: row.brand as string | null, last4: row.last4 as string | null, savedAt: borrowedFrom(String(row.location_id), row.account as string | null) },
    };
    let status = 'late';
    // The email would name a day that is here or gone.
    if (retryOn && retryOn <= on) await askToCall(db, bill, status);
    else status = await sendDeclineNotice(db, deps, { ...bill, attempt: Number(row.attempt_count), retryOn });
    if (status !== 'sending') await db.query(`update recurring_billing_items set notification_status = $2 where id = $1`, [row.id, status]);
  }
}
