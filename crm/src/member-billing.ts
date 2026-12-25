/**
 * Member-facing billing self-service (member/guardian scoped).
 *
 * A signed-in member or guardian sees ONLY their own family's billing: their
 * charge history, any past-due balance, and the card on file (masked). They can
 * PREVIEW a payment of a past-due balance and PREVIEW an update of the card on
 * file. Both money paths are GATED and PREVIEW-ONLY:
 *
 *   - payBalance routes through the EXISTING gated charge path (prepareCharge in
 *     charge-gate.ts). prepareCharge never calls the network and never submits;
 *     while BILLING_CHARGES_ENABLED is off (the default) the gate throws before a
 *     request is even built, which is the point — nothing is charged. This module
 *     surfaces that blocked gate as a preview, never an error, and never calls
 *     attemptCharge.
 *   - updateCardOnFile routes through the EXISTING CIM vault path
 *     (prepareCreateProfile in charge-gate.ts) with an Accept.js opaque token.
 *     While gated it previews/validates but never calls attemptCreateProfile and
 *     never writes a live gateway profile (no payment_profiles write here).
 *
 * This module never accepts a raw card number (card-guard), never calls the
 * network, and never writes a charge or a vaulted profile. The read queries are
 * scoped by the actor's family ids, so a member cannot read another family's
 * billing. A staff / admin / anonymous actor with no member identity is rejected;
 * staff use the finance billing views, not this self-service surface.
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import {
  prepareCharge,
  prepareCreateProfile,
  type ChargeBody,
  type ChargeEnv,
  type CreateProfileBody,
} from './charge-gate.ts';
import type { SqlPool } from './query.ts';

export type MemberBillingActor = { actor: Actor | null };

/**
 * Resolve the family scope for a member self-service request. Only a signed-in
 * member or guardian with at least one linked family reaches the data; everyone
 * else (staff, admin, or an actor with no family) is rejected. Returns the
 * family ids every read and the charge-profile lookup are scoped to.
 */
export function memberFamilyScope(actor: Actor | null): string[] {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'guardian' && actor.role !== 'member') {
    throw new CrmError(403, 'forbidden', 'Billing self-service is for a signed-in member or guardian.');
  }
  const familyIds = (actor.familyIds || []).filter((id): id is string => typeof id === 'string' && id.trim() !== '');
  if (!familyIds.length) {
    throw new CrmError(403, 'forbidden', 'No family is linked to this sign-in.');
  }
  return familyIds;
}

export type HistoryKind = 'charge' | 'refund' | 'credit' | 'adjustment';
export type HistoryStatus = 'paid' | 'due' | 'failed' | 'returned' | 'posted';

export type BillingHistoryItem = {
  id: string;
  kind: HistoryKind;
  /** America/Chicago calendar date (YYYY-MM-DD) the item is dated for. */
  date: string;
  /** Always in the member's view: positive = a charge they owe/paid, positive refund/credit = money back. */
  amountCents: number;
  status: HistoryStatus;
  label: string;
  invoiceNumber?: string;
  locationId?: string;
};

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function chargeHistoryItem(row: Record<string, unknown>): BillingHistoryItem {
  const status = String(row.status || '');
  const mapped: HistoryStatus = status === 'charged' ? 'paid' : status === 'failed' ? 'failed' : 'due';
  const label = mapped === 'paid' ? 'Tuition payment'
    : mapped === 'failed' ? 'Tuition draft failed'
    : 'Upcoming tuition draft';
  return {
    id: String(row.id || ''),
    kind: 'charge',
    date: String(row.period_on || ''),
    amountCents: num(row.amount_cents),
    status: mapped,
    label,
    invoiceNumber: row.invoice_number ? String(row.invoice_number) : undefined,
    locationId: row.location_id ? String(row.location_id) : undefined,
  };
}

/** A payment the school took: card, cash, or check. The amount includes tax and fee. */
function paymentHistoryItem(row: Record<string, unknown>): BillingHistoryItem {
  const back = String(row.entry_type || 'payment') !== 'payment';
  const what = [String(row.description || ''), String(row.method_label || '')].filter(Boolean).join(' · ');
  const label = back ? 'Money returned' : 'Payment';
  return {
    id: String(row.id || ''),
    kind: back ? 'refund' : 'charge',
    date: String(row.paid_on || ''),
    amountCents: Math.abs(num(row.amount_cents)),
    status: back ? 'returned' : 'paid',
    label: what ? `${label}: ${what}` : label,
    invoiceNumber: row.invoice_number ? String(row.invoice_number) : undefined,
    locationId: row.location_id ? String(row.location_id) : undefined,
  };
}

function adjustmentHistoryItem(row: Record<string, unknown>): BillingHistoryItem {
  const kind = String(row.kind || 'adjustment');
  const amount = num(row.amount_cents);
  const label = kind === 'refund' ? 'Refund'
    : kind === 'credit' ? 'Account credit'
    : 'Account adjustment';
  return {
    id: String(row.id || ''),
    kind: (kind === 'refund' || kind === 'credit' ? kind : 'adjustment'),
    date: String(row.occurred_on || ''),
    amountCents: amount,
    status: kind === 'refund' ? 'returned' : 'posted',
    label: row.reason ? `${label} — ${String(row.reason)}` : label,
  };
}

/**
 * The member's billing history: recurring tuition charges (from the write-ahead
 * charge ledger, scoped to their family's memberships) and any refunds / credits
 * / adjustments posted to their family. Most recent first. Read-only.
 */
export async function billingHistory(pool: SqlPool, input: MemberBillingActor): Promise<{ items: BillingHistoryItem[] }> {
  const familyIds = memberFamilyScope(input.actor);
  const charges = await pool.query(
    `select l.id::text as id,
            l.location_id,
            to_char(l.period_on, 'YYYY-MM-DD') as period_on,
            l.invoice_number,
            l.amount_cents,
            l.status
       from billing_charge_ledger l
       join memberships m on m.id = l.membership_id
      where m.family_id = any($1::uuid[]) and l.status not in ('settled', 'waived')
        and not exists (select 1 from manual_payments p where p.invoice_number = l.invoice_number and p.family_id = m.family_id)
      order by l.period_on desc, l.created_at desc
      limit 300`,
    [familyIds],
  );
  const payments = await pool.query(
    `select payment_ref::text as id, entry_type, location_id,
            to_char(paid_on, 'YYYY-MM-DD') as paid_on,
            sum(total_cents)::int as amount_cents,
            min(invoice_number) as invoice_number,
            min(method_label) as method_label,
            coalesce(string_agg(description, ', ' order by line_no), '') as description
       from manual_payments
      where family_id = any($1::uuid[]) and status = 'paid'
      group by payment_ref, entry_type, location_id, paid_on
      order by paid_on desc
      limit 300`,
    [familyIds],
  );
  const adjustments = await pool.query(
    `select id::text as id,
            kind,
            amount_cents,
            to_char(occurred_on, 'YYYY-MM-DD') as occurred_on,
            reason,
            category
       from account_adjustments
      where family_id = any($1::uuid[])
        -- The older screen saved these whether or not any money went back.
        and not (kind in ('refund', 'void') and gateway_status <> 'submitted')
      order by occurred_on desc
      limit 300`,
    [familyIds],
  );
  const items = [
    ...charges.rows.map(chargeHistoryItem),
    ...payments.rows.map(paymentHistoryItem),
    ...adjustments.rows.map(adjustmentHistoryItem),
  ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id.localeCompare(b.id)));
  return { items };
}

export type MemberBalance = {
  /** Sum of failed recurring drafts — tuition that did not go through. */
  pastDueCents: number;
  pastDueCount: number;
  /** Opening balance owed, carried over at cutover (imported, verbatim). */
  openingOwedCents: number;
  /** Credit the family holds (account credit + prepaid), drawable later. */
  creditCents: number;
  /** What the family owes right now: past-due drafts plus the opening owed balance. */
  outstandingCents: number;
  currency: 'usd';
};

/**
 * The family's current outstanding balance. A failed recurring draft is past
 * due; the imported opening position adds what was owed at cutover. Credit the
 * family holds is reported separately and never auto-applied here. Read-only.
 */
export async function currentBalance(pool: SqlPool, input: MemberBillingActor): Promise<MemberBalance> {
  const familyIds = memberFamilyScope(input.actor);
  const failed = await pool.query(
    `select coalesce(sum(l.amount_cents), 0)::int as past_due_cents,
            count(*)::int as past_due_count
       from billing_charge_ledger l
       join memberships m on m.id = l.membership_id
      where m.family_id = any($1::uuid[])
        and l.status = 'failed'`,
    [familyIds],
  );
  const opening = await pool.query(
    `select coalesce(sum(owed_cents), 0)::int as owed_cents,
            coalesce(sum(creditable_cents), 0)::int as creditable_cents
       from imported_account_balances
      where family_id = any($1::uuid[])`,
    [familyIds],
  );
  const pastDueCents = num(failed.rows[0]?.past_due_cents);
  const pastDueCount = num(failed.rows[0]?.past_due_count);
  const openingOwedCents = num(opening.rows[0]?.owed_cents);
  const creditCents = num(opening.rows[0]?.creditable_cents);
  return {
    pastDueCents,
    pastDueCount,
    openingOwedCents,
    creditCents,
    outstandingCents: pastDueCents + openingOwedCents,
    currency: 'usd',
  };
}

export type MaskedCardOnFile = {
  brand: string | null;
  type: 'card' | 'bank' | null;
  expMonth: number | null;
  expYear: number | null;
  isDefault: boolean;
  linkStatus: string | null;
};

function maskedCard(row: Record<string, unknown>): MaskedCardOnFile {
  const method = row.method_type === 'card' || row.method_type === 'bank' ? row.method_type : null;
  return {
    brand: row.brand != null && String(row.brand).trim() !== '' ? String(row.brand) : null,
    type: method,
    expMonth: row.exp_month == null ? null : num(row.exp_month),
    expYear: row.exp_year == null ? null : num(row.exp_year),
    isDefault: row.is_default === true,
    linkStatus: row.link_status != null ? String(row.link_status) : null,
  };
}

/**
 * The family's cards on file, masked. Brand, type, expiry and default flag only —
 * never a card number (none is stored; last-4 was dropped in migration 024), and
 * the opaque CIM profile ids are kept server-side, off this response.
 */
export async function cardsOnFile(pool: SqlPool, input: MemberBillingActor): Promise<MaskedCardOnFile[]> {
  const familyIds = memberFamilyScope(input.actor);
  const res = await pool.query(
    `select brand, method_type, exp_month, exp_year, is_default, link_status
       from payment_profiles
      where family_id = any($1::uuid[])
         or exists (
           select 1 from payment_profile_links ppl
            where ppl.profile_id = payment_profiles.id
              and ppl.family_id = any($1::uuid[])
              and ppl.merchant_location_id = payment_profiles.location_id
         )
      order by is_default desc, created_at desc`,
    [familyIds],
  );
  return res.rows.map(maskedCard);
}

type ChargeProfile = {
  locationId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: 'card' | 'bank' | null;
};

/**
 * The family's default confirmed CIM profile, resolved server-side for the
 * (gated) pay path. Never returned to the client. A needs_staff_confirm row is
 * not usable; only a confirmed link can back a charge.
 */
async function resolveChargeProfile(pool: SqlPool, familyIds: string[]): Promise<ChargeProfile | null> {
  const res = await pool.query(
    `select location_id, customer_profile_id, payment_profile_id, method_type
       from payment_profiles
      where link_status = 'confirmed'
        and (
          family_id = any($1::uuid[])
          or exists (
            select 1 from payment_profile_links ppl
             where ppl.profile_id = payment_profiles.id
               and ppl.family_id = any($1::uuid[])
               and ppl.merchant_location_id = payment_profiles.location_id
          )
        )
      order by is_default desc, (family_id = any($1::uuid[])) desc, created_at desc
      limit 1`,
    [familyIds],
  );
  const row = res.rows[0];
  if (!row) return null;
  const method = row.method_type === 'card' || row.method_type === 'bank' ? row.method_type : null;
  return {
    locationId: String(row.location_id || ''),
    customerProfileId: String(row.customer_profile_id || ''),
    paymentProfileId: String(row.payment_profile_id || ''),
    methodType: method,
  };
}

export type GateState = { blocked: boolean; reason: string | null };

export type PayBalancePreview = {
  /** Always false. This surface never charges a card. */
  charged: false;
  /** Always false. prepareCharge never submits; attemptCharge is never called. */
  submitted: false;
  preview: true;
  gate: GateState;
  amountCents: number;
  outstandingCents: number;
  hasProfile: boolean;
  /** The recorded (preview-only) intent. Persisting it is deferred to go-live. */
  intent: { kind: 'pay_balance'; amountCents: number; outstandingCents: number };
};

// Gate codes the charge path raises that mean "blocked, preview only" rather
// than an unexpected error. Any other CrmError propagates.
const PAY_GATE_CODES = new Set(['charges_disabled', 'live_disabled', 'live_network_disabled', 'bad_mode', 'profile_required', 'card_not_allowed']);

/**
 * Preview a payment of the family's outstanding balance. Routes through the
 * EXISTING gated charge builder (prepareCharge): while BILLING_CHARGES_ENABLED is
 * off the gate throws before a request is built, so nothing is charged — reported
 * here as a blocked-gate preview, never an error. Even with the flag on,
 * prepareCharge only BUILDS the CIM request (submitted:false); the live submitter
 * (attemptCharge) is never called from here. `charged` and `submitted` are always
 * false.
 */
export function payBalance(
  pool: SqlPool,
  env: ChargeEnv,
  input: MemberBillingActor & { amountCents: number },
): Promise<PayBalancePreview> {
  return payBalanceImpl(pool, env, input);
}

async function payBalanceImpl(
  pool: SqlPool,
  env: ChargeEnv,
  input: MemberBillingActor & { amountCents: number },
): Promise<PayBalancePreview> {
  const familyIds = memberFamilyScope(input.actor);
  const cents = Math.round(num(input.amountCents));
  if (!Number.isInteger(cents) || cents <= 0) {
    throw new CrmError(400, 'bad_amount', 'A payment amount must be a positive number of cents.');
  }
  const balance = await currentBalance(pool, { actor: input.actor });
  const profile = await resolveChargeProfile(pool, familyIds);
  const body: ChargeBody = profile
    ? {
        customerProfileId: profile.customerProfileId,
        paymentProfileId: profile.paymentProfileId,
        paymentProfileType: profile.methodType ?? undefined,
        // The stored CIM profile already lives under its merchant account; charge
        // it there so a member self-pay lands on the right one of the six accounts.
        merchantLocationId: profile.locationId || undefined,
        amountCents: cents,
        invoiceNumber: 'member-self-pay',
      }
    : { amountCents: cents, invoiceNumber: 'member-self-pay' };

  let gate: GateState = { blocked: true, reason: 'charges_disabled' };
  try {
    // Never submits, never a network call. On success it has only BUILT the body.
    prepareCharge(env, body);
    gate = { blocked: false, reason: null };
  } catch (err) {
    if (err instanceof CrmError && PAY_GATE_CODES.has(err.code)) {
      gate = { blocked: true, reason: err.code };
    } else {
      throw err;
    }
  }
  return {
    charged: false,
    submitted: false,
    preview: true,
    gate,
    amountCents: cents,
    outstandingCents: balance.outstandingCents,
    hasProfile: !!profile,
    intent: { kind: 'pay_balance', amountCents: cents, outstandingCents: balance.outstandingCents },
  };
}

export type PaymentNonce = { dataDescriptor?: string; dataValue?: string };

export type UpdateCardPreview = {
  /** Always false. No live gateway profile is written from here. */
  stored: false;
  /** Always false. attemptCreateProfile (the live vault) is never called. */
  submitted: false;
  preview: true;
  gate: GateState;
  /** Whether the Accept.js token looked structurally present (descriptor + value). */
  hasToken: boolean;
  /** Whether a confirmed CIM customer already exists to attach the new card to. */
  attachToExisting: boolean;
};

const CARD_GATE_CODES = new Set(['charges_disabled', 'live_disabled', 'live_network_disabled', 'bad_mode', 'bad_token', 'card_not_allowed', 'profile_required']);

/**
 * Preview an update of the card on file. The ONLY acceptable input is an
 * Accept.js opaque token (dataDescriptor + dataValue); a raw card number is
 * refused by card-guard before anything else. Routes through the EXISTING CIM
 * vault builder (prepareCreateProfile): while gated it builds/validates but never
 * calls the live vault (attemptCreateProfile) and never writes payment_profiles,
 * so no live gateway profile is created. `stored` and `submitted` are always
 * false.
 */
export function updateCardOnFile(
  pool: SqlPool,
  env: ChargeEnv,
  input: MemberBillingActor & { paymentNonce: unknown },
): Promise<UpdateCardPreview> {
  return updateCardOnFileImpl(pool, env, input);
}

async function updateCardOnFileImpl(
  pool: SqlPool,
  env: ChargeEnv,
  input: MemberBillingActor & { paymentNonce: unknown },
): Promise<UpdateCardPreview> {
  const familyIds = memberFamilyScope(input.actor);
  // Card-guard first: a raw card/account number never reaches the vault path.
  if (findCardPayload(input.paymentNonce)) {
    throw new CrmError(400, 'card_not_allowed', 'A card number is not accepted. Tokenize it with Accept.js first.');
  }
  const nonce: PaymentNonce = input.paymentNonce && typeof input.paymentNonce === 'object'
    ? (input.paymentNonce as PaymentNonce)
    : {};
  const dataDescriptor = String(nonce.dataDescriptor || '');
  const dataValue = String(nonce.dataValue || '');
  const hasToken = dataDescriptor !== '' && dataValue.length >= 8;

  const existing = await resolveChargeProfile(pool, familyIds);
  const body: CreateProfileBody = {
    opaqueData: { dataDescriptor, dataValue },
    customerProfileId: existing ? existing.customerProfileId : undefined,
    // Add the new payment method to the SAME merchant account the family's CIM
    // customer already lives under. (First-ever card for a family with no profile
    // yet routes to the global default for now — see follow-up in the PR.)
    merchantLocationId: existing ? (existing.locationId || undefined) : undefined,
    description: 'member-self-update',
  };

  let gate: GateState = { blocked: true, reason: 'charges_disabled' };
  try {
    // Never calls the network and never writes a profile. On success it has only
    // BUILT the vault request body (stored:false).
    prepareCreateProfile(env, body);
    gate = { blocked: false, reason: null };
  } catch (err) {
    if (err instanceof CrmError && CARD_GATE_CODES.has(err.code)) {
      gate = { blocked: true, reason: err.code };
    } else {
      throw err;
    }
  }
  return {
    stored: false,
    submitted: false,
    preview: true,
    gate,
    hasToken,
    attachToExisting: !!existing,
  };
}

export type MemberBillingSummary = {
  items: BillingHistoryItem[];
  balance: MemberBalance;
  cardsOnFile: MaskedCardOnFile[];
  charged: false;
  preview: true;
};

/** The GET /v1/me/billing payload: history + balance + masked cards, all member-scoped. */
export async function memberBillingSummary(pool: SqlPool, input: MemberBillingActor): Promise<MemberBillingSummary> {
  // Scope is checked by each read; call them in parallel.
  const [history, balance, cards] = await Promise.all([
    billingHistory(pool, input),
    currentBalance(pool, input),
    cardsOnFile(pool, input),
  ]);
  return {
    items: history.items,
    balance,
    cardsOnFile: cards,
    charged: false,
    preview: true,
  };
}
