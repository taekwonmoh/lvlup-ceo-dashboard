/**
 * What happened to a charge that was already sent under this key.
 *
 * After a dropped connection staff press the button again. Prices, the promo, or the
 * card may have changed since, and none of that may answer "nothing was charged" when
 * the first try went through. So this is asked before anything else is checked.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { sqlClaimStore, type ClaimRecord, type ClaimStore } from './gateway-claim.ts';
import { lockDue } from './desk-due.ts';
import type { Queryable } from './payment-link.ts';
import { recordGatewayPayment, type GatewayPayment } from './payments-ledger.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { savedReceipt } from './sale-receipt.ts';

const dollars = (cents: number) => '$' + (cents / 100).toFixed(2);

/** The payment can be saved while the claim is not. The ledger then has the answer. */
async function withLedgerAnswer(db: Queryable, store: ClaimStore, claim: ClaimRecord): Promise<ClaimRecord> {
  if (claim.status !== 'pending' && claim.staffReason !== 'unconfirmed') return claim;
  const paid = (await db.query(
    `select gateway_trans_id from manual_payments where claim_key = $1 and entry_type = 'payment' limit 1`, [claim.key],
  )).rows[0];
  if (!paid) return claim;
  const answer = {
    status: 'approved' as const, transactionId: paid.gateway_trans_id == null ? null : String(paid.gateway_trans_id),
    needsStaff: false, staffReason: null,
  };
  await store.update(claim.key, answer).catch(() => {
    console.error(JSON.stringify({ event: 'charge_claim_update_failed', claimKey: claim.key, locationId: claim.locationId }));
  });
  return { ...claim, ...answer };
}

/** The ledger key of cash or a check taken at the register. It can never hide a card charge made under the same sale number. */
export const cashKey = (saleKey: string) => `cash:${saleKey}`;

export const itemList = (lines: Array<{ description?: string | null; qty?: number }>) => lines.filter(line => line.description)
  .map(line => line.description + ((line.qty || 1) > 1 ? ` × ${line.qty}` : '')).join(', ');

/** What was recorded in cash or by check under this sale number, or null. */
export async function earlierCash(db: Queryable, saleKey: string) {
  const rows = (await db.query(
    `select payment_ref, location_id, member_id, method, method_label, description, qty, tax_cents, total_cents
       from manual_payments where claim_key = $1 and entry_type = 'payment' order by line_no`, [cashKey(saleKey)],
  )).rows;
  if (!rows.length) return null;
  const sum = (field: string) => rows.reduce((total, row) => total + Number(row[field]), 0);
  return {
    paymentRef: String(rows[0].payment_ref),
    locationId: String(rows[0].location_id),
    memberId: rows[0].member_id == null ? null : String(rows[0].member_id),
    method: String(rows[0].method),
    methodLabel: String(rows[0].method_label),
    items: itemList(rows as Array<{ description?: string; qty?: number }>),
    rows: rows.length,
    taxCents: sum('tax_cents'),
    totalCents: sum('total_cents'),
  };
}

async function assertNoCash(db: Queryable, saleKey: string): Promise<void> {
  const cash = await earlierCash(db, saleKey);
  if (cash) throw new CrmError(409, 'earlier_sale_recorded', `This sale is already paid: ${dollars(cash.totalCents)} ${cash.methodLabel.toLowerCase()}. The card was not charged.`);
}

/** Cash and card under one sale number take turns, so whichever is second sees the first. Held until the transaction ends. */
export function lockSaleNumber(client: Sql, saleKey: string) {
  return client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`sale:${saleKey}`]);
}

/** The claims of card sales at the register. One is only saved, and so only charged, when no cash or check was taken for it. */
export function saleClaimStore(pool: SqlPool): ClaimStore {
  return {
    ...sqlClaimStore(pool),
    insertPending: row => withTx(pool, async client => {
      await lockSaleNumber(client, row.key);
      await assertNoCash(client, row.key);
      const due = (row.detail as GatewayPayment | null | undefined)?.due;
      if (due) await lockDue(client as unknown as Queryable, due, 'Nothing was charged.', row.key);
      return sqlClaimStore(client).insertPending(row);
    }),
  };
}

/** SQL: this card claim took money, or may have. Only a clear decline did not. */
export const CARD_MAY_HAVE_PAID = `(c.status <> 'declined' or c.staff_reason = 'unconfirmed')`;

/** A card charge under this sale number that went through, or may have. Taking cash too could make the family pay twice. */
export async function assertNoCardCharge(db: Queryable, saleKey: string): Promise<void> {
  const claim = (await db.query(
    `select c.status, c.amount_cents, c.invoice_number from billing_gateway_claims c
      where c.idempotency_key = $1 and ${CARD_MAY_HAVE_PAID}`, [saleKey],
  )).rows[0];
  if (!claim) return;
  if (claim.status === 'approved') {
    throw new CrmError(409, 'earlier_sale_charged', `The first try went through: ${dollars(Number(claim.amount_cents))} was charged to the card. No cash or check was recorded.`);
  }
  throw new CrmError(409, 'charge_unconfirmed', `The card may have been charged for this sale. Look for ${claim.invoice_number} in Authorize.net. If it is not there, start a new sale. No cash or check was recorded.`);
}

/**
 * An earlier charge of the same total, to the same card, for the same member, that
 * nobody has an answer for yet. After a reload the page starts a new sale number, so the
 * number alone cannot catch it. Staff who checked send the earlier invoice number back.
 */
async function unclearTwin(db: Queryable, input: { key: string; memberId: string; paymentProfileId: string; last4: string | null; locationId: string; amountCents: number }): Promise<string | null> {
  const row = (await db.query(
    `select c.invoice_number from billing_gateway_claims c
      where c.kind = 'charge' and c.idempotency_key <> $1
        -- A card typed in at the desk has no profile, and a walk-in no member. Then the school and the last four say it is the same card.
        and (c.detail->>'memberId' = $2 and c.detail->>'paymentProfileId' = $3
          or c.location_id = $5 and c.detail->>'last4' = $6 and ($3 = '' or c.detail->>'paymentProfileId' is null))
        and c.amount_cents = $4
        and (c.status = 'pending' or c.staff_reason = 'unconfirmed')
        and c.created_at > now() - interval '2 days'
        and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type = 'payment')
      order by c.created_at desc limit 1`,
    [input.key, input.memberId, input.paymentProfileId, input.amountCents, input.locationId, input.last4],
  )).rows[0];
  return row ? String(row.invoice_number || '') : null;
}

/** The answer when such a charge is waiting and nobody has said they looked it up. Null: go on. */
export async function askAboutUnclearTwin(db: Queryable, input: {
  key: string; memberId: string; paymentProfileId: string; last4: string | null; locationId: string; amountCents: number; methodLabel: string; checkedInvoice: unknown;
}): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const twin = await unclearTwin(db, input);
  if (twin === null || String(input.checkedInvoice ?? '') === twin) return null;
  return {
    status: 409,
    body: {
      error: {
        code: 'earlier_charge_unclear',
        message: `An earlier charge of ${dollars(input.amountCents)} to ${input.methodLabel} has no answer yet, so it may have gone through. Ask the owner or a school lead to look for ${twin} in Authorize.net. Nothing was charged this time.`,
      },
      enabled: true, charged: false, earlierInvoice: twin,
    },
  };
}

export async function earlierCharge(input: {
  db: Queryable;
  store: ClaimStore | undefined;
  actor: Actor;
  key: string;
  locationId: string;
  memberId: string;
  expectedTotalCents: unknown;
}): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const found = await input.store?.get(input.key);
  if (!found) {
    await assertNoCash(input.db, input.key);
    return null;
  }
  const claim = await withLedgerAnswer(input.db, input.store!, found);
  const detail = claim.detail as GatewayPayment | null | undefined;
  if (claim.kind !== 'charge' || claim.locationId !== input.locationId || !canSeeLocation(input.actor, claim.locationId)
    || (detail && (detail.memberId ?? '') !== input.memberId)) {
    throw new CrmError(409, 'key_in_use', 'That sale number was used for another sale. Refresh the page and start again.');
  }
  const label = detail?.methodLabel || 'the saved payment method';
  const base = {
    enabled: true, persisted: true, needsStaff: claim.needsStaff, staffReason: claim.staffReason,
    transactionId: claim.transactionId, invoiceNumber: claim.invoiceNumber, methodLabel: label,
  };
  if (claim.status === 'approved') {
    const saved = detail ? await recordGatewayPayment(input.db, { ...detail, transactionId: claim.transactionId }) : null;
    if (Number(input.expectedTotalCents) !== claim.amountCents) {
      const items = itemList(detail?.lines || []);
      throw new CrmError(409, 'earlier_sale_charged',
        `The first try went through: ${dollars(claim.amountCents)} was charged to ${label}${items ? ` for ${items}` : ''}. This different total was not charged.`);
    }
    return {
      status: 200,
      body: {
        ...base, charged: true, unconfirmed: false, pending: false, duplicate: true, inFlight: false, outcome: 'replay',
        taxCents: (detail?.lines || []).reduce((sum, line) => sum + (line.taxCents || 0), 0),
        totalCents: claim.amountCents,
        paymentRef: saved?.paymentRef ?? null,
        receiptEmail: await savedReceipt(input.db, saved?.paymentRef ?? null),
      },
    };
  }
  if (claim.status === 'pending' || claim.staffReason === 'unconfirmed') {
    return {
      status: 502,
      body: {
        error: {
          code: 'charge_unconfirmed',
          message: `Authorize.net did not confirm this charge to ${label}. Look for ${claim.invoiceNumber} in Authorize.net before trying again.`,
        },
        ...base, charged: false, unconfirmed: true, pending: true, duplicate: false, inFlight: claim.status === 'pending', outcome: 'in_flight',
      },
    };
  }
  // The card was declined. The family may have paid in cash since.
  await assertNoCash(input.db, input.key);
  return null;
}
