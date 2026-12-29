/**
 * What happened to a charge that was already sent under this key.
 *
 * After a dropped connection staff press the button again. Prices, the promo, or the
 * card may have changed since, and none of that may answer "nothing was charged" when
 * the first try went through. So this is asked before anything else is checked.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { APP_SALE, isAppSale } from './app-sale.ts';
import { CrmError } from './errors.ts';
import { sqlClaimStore, type ClaimRecord, type ClaimStore } from './gateway-claim.ts';
import { lockDue } from './desk-due.ts';
import { loadMoneyTaken } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { recordGatewayPayment, type GatewayPayment } from './payments-ledger.ts';
import { FRESH, withTx, type Sql, type SqlPool } from './query.ts';
import { savedReceipt } from './sale-receipt.ts';

const dollars = (cents: number) => '$' + (cents / 100).toFixed(2);

/** The payment can be saved while the claim is not. The ledger then has the answer. */
async function withLedgerAnswer(db: Queryable, store: ClaimStore, claim: ClaimRecord): Promise<ClaimRecord> {
  if (claim.status !== 'pending' && claim.staffReason !== 'unconfirmed') return claim;
  const paid = (await db.query(
    `select gateway_trans_id from manual_payments where claim_key = $1 and entry_type = 'payment' ${FRESH} limit 1`, [claim.key],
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
       from manual_payments where claim_key = $1 and entry_type = 'payment' ${FRESH} order by line_no`, [cashKey(saleKey)],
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
      where c.idempotency_key = $1 and ${CARD_MAY_HAVE_PAID} ${FRESH}`, [saleKey],
  )).rows[0];
  if (!claim) return;
  if (claim.status === 'approved') {
    throw new CrmError(409, 'earlier_sale_charged', `The first try went through: ${dollars(Number(claim.amount_cents))} was charged to the card. No cash or check was recorded.`);
  }
  throw new CrmError(409, 'charge_unconfirmed', `The card may have been charged for this sale. Look for ${claim.invoice_number} in Authorize.net. If it is not there, start a new sale. No cash or check was recorded.`);
}

type Twin = {
  invoice: string;
  /** Null: nobody knows if it went through. Set: it did, and this is what for. */
  paid: { saleKey: string; at: Date; items: string; hasStock: boolean; /** The family ordered and paid for it in the members app. */ fromApp: boolean } | null;
};

/** An order a family paid in the members app. `key` is the payment number or the sale number. */
export { APP_SALE, isAppSale };

/**
 * An earlier charge of the same total, to the same card, for the same member, that the desk never got an answer for.
 * After a reload the page starts a new sale number, so the number alone cannot catch it. Staff who
 * checked send the earlier invoice number back.
 *
 * Either nobody knows if it went through, or it did and only the answer was lost. The second kind shows
 * because its shop sale was never finished. A charge with no shop items has no such mark, so for that one
 * a few minutes count. `alsoPaid` is false for a payment that can only be taken once: its own bill,
 * event spot, or plan payment is closed when it is paid.
 *
 * An order a family paid in the members app counts for 12 hours too, though its shop sale is finished
 * the moment it is paid: the pieces wait on Orders, and the desk may ring the same thing up again.
 */
async function openTwin(db: Queryable, input: TwinInput): Promise<Twin | null> {
  const rows = (await db.query(
    `select c.idempotency_key, c.invoice_number, c.created_at, c.detail, p.payment_ref, s.status = 'open' as has_stock, (c.status = 'approved' or p.payment_ref is not null) as paid
       from billing_gateway_claims c
       left join lateral (select payment_ref::text from manual_payments where claim_key = c.idempotency_key and entry_type = 'payment' limit 1) p on true
       left join pro_shop_sale_stock s on s.sale_key = c.idempotency_key
      where c.kind = 'charge' and c.idempotency_key <> $1
        -- A card typed in at the desk has no profile, and a walk-in no member. Then the school and the last four say it is the same card.
        and (c.detail->>'memberId' = $2 and c.detail->>'paymentProfileId' = $3
          or c.location_id = $5 and c.detail->>'last4' = $6 and ($3 = '' or c.detail->>'paymentProfileId' is null))
        and c.amount_cents = $4
        and c.created_at > now() - interval '2 days'
        and case when c.status = 'approved' or p.payment_ref is not null then
              $7::boolean and coalesce(c.detail->>'source', '') <> 'recurring'
              -- Two students can share a card. A walk-in may be either of them.
              and ($2 = '' or coalesce(c.detail->>'memberId', $2) = $2)
              and case when starts_with(c.idempotency_key, '${APP_SALE}') then c.created_at > now() - interval '12 hours'
                       when s.sale_key is null then c.created_at > now() - interval '10 minutes'
                       -- Removed from the list by hand counts too: the items stayed, but the card was charged.
                       else s.status in ('open', 'dropped') and c.created_at > now() - interval '12 hours' end
            else c.status = 'pending' or c.staff_reason = 'unconfirmed' end
      order by c.created_at desc limit 10`,
    [input.key, input.memberId, input.paymentProfileId, input.amountCents, input.locationId, input.last4, input.alsoPaid],
  )).rows;
  const back = await loadMoneyTaken(db, rows.flatMap(row => (row.payment_ref ? [String(row.payment_ref)] : [])));
  // Money that already went back is not a second charge.
  const row = rows.find(one => (back.get(String(one.payment_ref))?.cents ?? 0) < input.amountCents);
  if (!row) return null;
  return {
    invoice: String(row.invoice_number || ''),
    paid: row.paid === true ? {
      saleKey: String(row.idempotency_key), at: new Date(row.created_at as string), items: itemList((row.detail as GatewayPayment | null)?.lines || []), hasStock: row.has_stock === true,
      fromApp: isAppSale(row.idempotency_key),
    } : null,
  };
}

type TwinInput = { key: string; memberId: string; paymentProfileId: string; last4: string | null; locationId: string; amountCents: number; alsoPaid: boolean };

/** "3:12 PM", at the school. */
const clock = (at: Date) => at.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ');

/** The answer when such a charge is there and nobody has said they looked at it. Null: go on. */
export async function askAboutTwin(db: Queryable, input: TwinInput & { methodLabel: string; checkedInvoice: unknown }): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const twin = await openTwin(db, input);
  if (twin === null || String(input.checkedInvoice ?? '') === twin.invoice) return null;
  const { paid } = twin;
  return {
    status: 409,
    body: {
      error: {
        code: 'earlier_charge_unclear',
        message: paid
          ? `This card was already charged ${dollars(input.amountCents)} at ${clock(paid.at)}${paid.items ? ` for ${paid.items}` : ''}${paid.fromApp ? ' in the app' : ''}. Is this a second sale? Nothing was charged this time.`
          : `An earlier charge of ${dollars(input.amountCents)} to ${input.methodLabel} has no answer yet, so it may have gone through. Ask the owner or a school lead to look for ${twin.invoice} in Authorize.net. Nothing was charged this time.`,
      },
      enabled: true, charged: false, earlierInvoice: twin.invoice,
      // The page offers to finish that first sale. A page from before this asks with the invoice alone.
      ...(paid ? { earlierPaid: { saleKey: paid.saleKey, hasStock: paid.hasStock } } : {}),
    },
  };
}

export type SaleState = { state: 'none' | 'declined' | 'unclear' | 'paid'; invoiceNumber?: string; totalCents?: number };

/** What became of one sale number. Only reads: the desk asks before it leaves a sale whose answer never came. */
export async function saleState(db: Queryable, store: ClaimStore | undefined, actor: Actor, key: string): Promise<SaleState> {
  const found = await store?.get(key);
  if (!found) {
    const cash = await earlierCash(db, key);
    return cash && canSeeLocation(actor, cash.locationId) ? { state: 'paid', totalCents: cash.totalCents } : { state: 'none' };
  }
  if (found.kind !== 'charge' || !canSeeLocation(actor, found.locationId)) throw new CrmError(404, 'not_found', 'That sale was not found.');
  const claim = await withLedgerAnswer(db, store!, found);
  return {
    state: claim.status === 'approved' ? 'paid' : claim.status === 'pending' || claim.staffReason === 'unconfirmed' ? 'unclear' : 'declined',
    invoiceNumber: claim.invoiceNumber, totalCents: claim.amountCents,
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
