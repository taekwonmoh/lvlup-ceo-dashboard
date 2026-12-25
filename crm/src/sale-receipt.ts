/**
 * The emailed receipt for a register sale or a one-off charge, and the one per-school switch
 * every CRM receipt follows: sales, one-off charges, tuition, and refunds. Settings shows the
 * same switch.
 *
 * It goes to the parent who paid, or else to the family's paying parent, through the same sender and the same switches
 * as every other receipt, and only for a school that has turned it on in
 * payment_receipt_settings, or when staff press Email on a sale. The answer says what really happened, so a screen only says
 * a receipt was emailed when it was. Never throws: the payment is already done.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { CrmError } from './errors.ts';
import { loadPayer } from './family-payer.ts';
import { applyPaymentFollowUp, paymentReceiptsEnabled, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { platformRoleOf } from './scope.ts';
import type { ReceiptItem } from './transactional.ts';

export type ReceiptStatus = 'sent' | 'off' | 'no_email' | 'not_sent';

export async function receiptEmailsOn(db: Queryable, locationId: string): Promise<boolean> {
  const row = (await db.query(`select email_receipts from payment_receipt_settings where location_id = $1`, [locationId])).rows[0];
  return row?.email_receipts === true;
}

export async function saveReceiptEmails(db: Queryable, locationId: string, on: boolean, by: string): Promise<void> {
  await db.query(
    `insert into payment_receipt_settings (location_id, email_receipts, updated_by) values ($1, $2, $3)
     on conflict (location_id) do update set email_receipts = excluded.email_receipts, updated_by = excluded.updated_by, updated_at = now()`,
    [locationId, on, by.slice(0, 120)],
  );
}

export async function emailSaleReceipt(db: Queryable, followUp: FollowUpDeps | undefined, sale: {
  source: 'pos' | 'event' | 'one_off';
  locationId: string;
  memberId: string | null;
  familyId: string | null;
  /** The parent whose card it was, or who staff said paid. Only they get the receipt. */
  payerGuardianId?: string | null;
  on: string;
  invoiceNumber: string;
  transactionId: string | null;
  items: ReceiptItem[];
  taxCents: number;
  feeCents: number;
  totalCents: number;
  cardBrand?: string | null;
  last4?: string | null;
  /** "Cash" or "Check" when no card was used. */
  paidBy?: string | null;
  /** Staff pressed Email on this sale. It goes out whether or not the school emails every receipt. */
  asked?: { receiptKey: string; email: string | null };
}): Promise<ReceiptStatus> {
  if (!followUp) return 'off';
  try {
    if (!sale.asked && !(await receiptEmailsOn(db, sale.locationId))) return 'off';
    const email = sale.asked?.email || (await loadPayer(db, sale.familyId, { payerGuardianId: sale.payerGuardianId, invoiceNumber: sale.invoiceNumber })).email;
    if (!email) return 'no_email';
    const sent = await applyPaymentFollowUp(followUp, {
      outcome: 'charged',
      source: sale.source,
      locationId: sale.locationId,
      amountCents: sale.totalCents,
      on: sale.on,
      invoiceNumber: sale.invoiceNumber,
      transactionId: sale.transactionId,
      purpose: sale.items.map(item => item.description).filter(Boolean).join(', ').slice(0, 120) || 'Sale',
      cardBrand: sale.cardBrand ?? null,
      last4: sale.last4 ?? null,
      memberId: sale.memberId,
      familyId: sale.familyId,
      email,
      receiptKey: sale.asked?.receiptKey,
      items: sale.items,
      taxCents: sale.taxCents,
      feeCents: sale.feeCents,
      paidBy: sale.paidBy ?? null,
    });
    const status = sent.receipt?.status;
    if (status === 'sent' || status === 'duplicate') return 'sent';
    return status === 'disabled' ? 'off' : 'not_sent';
  } catch (err) {
    console.error(JSON.stringify({ event: 'sale_receipt_failed', invoiceNumber: sale.invoiceNumber, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    return 'not_sent';
  }
}

export function isReceiptSettingsPath(method: string, parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'receipt-settings' && parts.length === 3
    && (method === 'GET' || method === 'PUT');
}

/** GET lists the schools this login can see. PUT { locationId, emailReceipts } saves one. */
export async function handleReceiptSettings(input: {
  method: string; actor: Actor | null; body: Record<string, unknown>; db: Queryable; env: FollowUpDeps['env'];
}): Promise<{ status: number; body: unknown }> {
  const { actor, body, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const role = platformRoleOf(actor);
  if (role !== 'owner' && role !== 'school_lead') throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can change receipts.');
  if (input.method === 'PUT') {
    const locationId = String(body.locationId || '');
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, locationId)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
    if (typeof body.emailReceipts !== 'boolean') throw new CrmError(400, 'bad_setting', 'Choose on or off.');
    const by = String(actor.email || '');
    const before = await receiptEmailsOn(db, locationId);
    await saveReceiptEmails(db, locationId, body.emailReceipts, by);
    await recordSettingsChange(db as unknown as Sql, { locationId, section: 'payments', before: { receipts: before }, after: { receipts: body.emailReceipts }, by });
  }
  const on = new Set((await db.query(`select location_id from payment_receipt_settings where email_receipts`)).rows.map(row => String(row.location_id)));
  return {
    status: 200,
    body: {
      // A school can be on while email is off for everyone. The screen says so.
      emailOn: paymentReceiptsEnabled(input.env) && input.env?.EMAIL_DELIVERY_ENABLED === '1',
      schools: LOCATION_IDS.filter(id => canSeeLocation(actor, id)).map(id => ({ locationId: id, emailReceipts: on.has(id) })),
    },
  };
}
