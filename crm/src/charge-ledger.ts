/**
 * Write-ahead recurring charge ledger and the per-school billing pause.
 *
 * billing_charge_runs is one JSON summary per merchant per day, written after
 * the batch and overwritten on a rerun. This module records one row per
 * membership and billing period (the draft date) BEFORE the gateway call and
 * updates it after. The unique key is (membership_id, period_on).
 *
 * A school is chargeable only when merchant_accounts says live_billing_enabled,
 * billing_paused is false, and environment matches the process mode. Sandbox
 * runs charge sandbox schools. A live run (AUTHORIZENET_MODE=live and
 * AUTHORIZENET_LIVE=1, plus the charge flag) charges schools whose environment
 * is live. live_billing_enabled defaults false. billing_paused is the kill
 * switch. The school-gates route still cannot flip a school to live.
 *
 * This module never calls the network and never accepts a card number.
 */
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { merchantAccountKey } from './billing.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { asDay } from './dates.ts';
import { isUuid, type SqlPool } from './query.ts';

export type SchoolGate = {
  paused: boolean;
  liveEnabled: boolean;
  environment: string;
};

export type ChargeClaim = {
  claimed: boolean;
  reason: 'inserted' | 'already_charged' | 'in_flight' | 'retried' | 'retry_exhausted' | 'retry_not_due' | 'retry_unscheduled';
  /** Set when a failed period is reclaimed. How many automatic retries this claim is. */
  automaticRetries?: number;
  /** Date of the first decline, when the row has one. */
  firstFailedOn?: string | null;
};

const GATE_SELECT =
  `select location_id, billing_paused, live_billing_enabled, environment from merchant_accounts`;

function asBool(value: unknown): boolean {
  return value === true;
}

export function schoolChargeAllowed(gate: SchoolGate | undefined, mode: 'sandbox' | 'live' = 'sandbox'): boolean {
  if (!gate) return false;
  if (gate.paused) return false;
  if (!gate.liveEnabled) return false;
  return gate.environment === mode;
}

export function schoolBlockReason(gate: SchoolGate | undefined, mode: 'sandbox' | 'live' = 'sandbox'): string {
  if (!gate) return 'school_billing_off';
  if (gate.paused) return 'school_paused';
  if (!gate.liveEnabled) return 'school_billing_off';
  if (gate.environment !== mode) {
    return mode === 'sandbox' && gate.environment === 'live'
      ? 'school_environment_live'
      : 'school_environment_mismatch';
  }
  return 'school_billing_off';
}

function gateFromRow(row: Record<string, unknown>): SchoolGate {
  return {
    paused: asBool(row.billing_paused),
    liveEnabled: asBool(row.live_billing_enabled),
    environment: String(row.environment || '').toLowerCase(),
  };
}

/** Read every school's pause / enable flags. Missing schools are not chargeable. */
export async function loadSchoolChargeGates(client: Queryable): Promise<Map<string, SchoolGate>> {
  const res = await client.query(GATE_SELECT);
  const gates = new Map<string, SchoolGate>();
  for (const row of res.rows) {
    const id = String(row.location_id || '');
    if (!id) continue;
    gates.set(id, gateFromRow(row));
  }
  return gates;
}

/**
 * The payment pause covers every charge at a school, not only the daily run. It is keyed
 * by merchant account. A school with no row was never paused. A database error is thrown,
 * so a charge is refused when the pause cannot be read.
 */
export async function assertSchoolNotPaused(client: Queryable, merchantLocationId: string): Promise<void> {
  const res = await client.query(`select billing_paused from merchant_accounts where location_id = $1`, [merchantLocationId]);
  if (res.rows[0]?.billing_paused === true) {
    throw new CrmError(409, 'school_paused', 'Payments are paused for this school. Nothing was charged.');
  }
}

function safeReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return reason.replace(/\d{13,19}/g, '[redacted]').slice(0, 500);
}

/**
 * Insert the period as pending, or reclaim a failed period for a later retry.
 * A pending or charged row is not claimed again, so the gateway is not called.
 */
export async function claimChargePeriod(
  client: Queryable,
  input: {
    membershipId: string;
    locationId: string;
    periodOn: string;
    invoiceNumber: string;
    amountCents: number;
    /** Run date. A scheduled retry is claimed only when this is on or after retry_on. */
    asOf?: string;
    /**
     * How many automatic retries may be claimed. Default 1 keeps the single
     * retry. The dunning flag passes the length of BILLING_RETRY_DAYS.
     */
    maxAutomaticRetries?: number;
  },
): Promise<ChargeClaim> {
  if (!isUuid(input.membershipId)) {
    throw new CrmError(400, 'bad_membership', 'A charge ledger row needs a membership uuid.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.periodOn)) {
    throw new CrmError(400, 'bad_period', 'The billing period must be YYYY-MM-DD.');
  }
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'A charge amount must be a positive number of cents.');
  }
  const inserted = await client.query(
    `insert into billing_charge_ledger
       (membership_id, location_id, period_on, invoice_number, amount_cents, status)
     values ($1, $2, $3::date, $4, $5, 'pending')
     on conflict (membership_id, period_on) do nothing
     returning id`,
    [input.membershipId, input.locationId, input.periodOn, input.invoiceNumber, input.amountCents],
  );
  if (inserted.rowCount) return { claimed: true, reason: 'inserted', automaticRetries: 0, firstFailedOn: null };

  const existing = await client.query(
    `select status, automatic_retries, needs_staff, retry_on, first_failed_on from billing_charge_ledger
     where membership_id = $1 and period_on = $2::date
     for update`,
    [input.membershipId, input.periodOn],
  );
  const prior = existing.rows[0] || {};
  const status = String(prior.status || '');
  const cap = input.maxAutomaticRetries && input.maxAutomaticRetries > 0 ? input.maxAutomaticRetries : 1;
  if (status === 'failed') {
    const retries = Number(prior.automatic_retries ?? 0);
    const needsStaff = prior.needs_staff === true;
    const retryOn = asDay(prior.retry_on);
    const firstFailedOn = asDay(prior.first_failed_on);
    if (needsStaff || retries >= cap) return { claimed: false, reason: 'retry_exhausted', automaticRetries: retries, firstFailedOn };
    if (!retryOn || !input.asOf) return { claimed: false, reason: 'retry_unscheduled', automaticRetries: retries, firstFailedOn };
    if (input.asOf < retryOn) return { claimed: false, reason: 'retry_not_due', automaticRetries: retries, firstFailedOn };
    const nextRetries = retries + 1;
    const retry = await client.query(
      `update billing_charge_ledger
         set status = 'pending', invoice_number = $3, amount_cents = $4, updated_at = now(),
             gateway_trans_id = null, gateway_code = null, failure_reason = null,
             automatic_retries = $5
       where membership_id = $1 and period_on = $2::date and status = 'failed'
       returning id`,
      [input.membershipId, input.periodOn, input.invoiceNumber, input.amountCents, nextRetries],
    );
    if (retry.rowCount) return { claimed: true, reason: 'retried', automaticRetries: nextRetries, firstFailedOn };
    return { claimed: false, reason: 'in_flight', automaticRetries: retries, firstFailedOn };
  }
  if (status === 'charged') return { claimed: false, reason: 'already_charged' };
  return { claimed: false, reason: 'in_flight' };
}

/** Update the pending row after the gateway call. A missing pending row is left alone. */
export async function finishChargePeriod(
  client: Queryable,
  input: { membershipId: string; periodOn: string },
  outcome: {
    status: 'charged' | 'failed';
    gatewayTransId?: string | null;
    gatewayCode?: string | null;
    failureReason?: string | null;
    automaticRetries?: number | null;
    needsStaff?: boolean | null;
    retryOn?: string | null;
    discountCents?: number | null;
    feeCents?: number | null;
    /** Kept once set. The first decline is the anchor for later retries. */
    firstFailedOn?: string | null;
  },
): Promise<void> {
  await client.query(
    `update billing_charge_ledger
       set status = $3, gateway_trans_id = $4, gateway_code = $5, failure_reason = $6,
           automatic_retries = coalesce($7, automatic_retries),
           needs_staff = coalesce($8, needs_staff),
           retry_on = $9,
           discount_cents = coalesce($10, discount_cents),
           fee_cents = coalesce($11, fee_cents),
           first_failed_on = coalesce(first_failed_on, $12::date),
           updated_at = now()
     where membership_id = $1 and period_on = $2::date and status = 'pending'`,
    [
      input.membershipId,
      input.periodOn,
      outcome.status,
      outcome.gatewayTransId ?? null,
      outcome.gatewayCode ?? null,
      safeReason(outcome.failureReason),
      outcome.automaticRetries ?? null,
      outcome.needsStaff ?? null,
      outcome.retryOn ?? null,
      outcome.discountCents ?? null,
      outcome.feeCents ?? null,
      outcome.firstFailedOn ?? null,
    ],
  );
}

export function isSchoolGatePath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'POST')
    && parts[0] === 'v1'
    && parts[1] === 'billing'
    && parts[2] === 'school-gates'
    && parts.length === 3;
}

function gateView(locationId: string, gate: SchoolGate | undefined) {
  return {
    locationId,
    paused: gate?.paused ?? false,
    liveBillingEnabled: gate?.liveEnabled ?? false,
    environment: gate?.environment || null,
    chargeable: schoolChargeAllowed(gate),
  };
}

/** Finance read of each school's pause and enable flags. Does not charge. */
export async function listSchoolChargeGates(pool: SqlPool, actor: Actor | null) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(actor);
  const gates = await loadSchoolChargeGates(pool);
  const schools = LOCATION_IDS
    .filter(id => canSeeLocation(actor, id))
    .map(id => gateView(id, gates.get(merchantAccountKey(id))));
  return { status: 200, body: { schools, liveMode: 'refused' as const } };
}

/**
 * Set only billing_paused for one school. Refuses any attempt to turn on live
 * billing or to change the merchant environment. A new row is sandbox with
 * live_billing_enabled false, so creating the row does not make the school
 * chargeable.
 */
export async function setSchoolBillingPaused(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(actor);
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  }
  if (
    'liveBillingEnabled' in body
    || 'live_billing_enabled' in body
    || 'AUTHORIZENET_LIVE' in body
    || 'AUTHORIZENET_MODE' in body
    || body.live === true
    || body.environment === 'live'
  ) {
    throw new CrmError(400, 'live_disabled', 'This switch only pauses a school. It does not enable live charging.');
  }
  const locationId = String(body.locationId ?? body.location_id ?? '').trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  if (typeof body.paused !== 'boolean') {
    throw new CrmError(400, 'bad_paused', 'paused must be true or false.');
  }
  if (!body.paused && actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Only an owner can start payments again.');
  const accountId = merchantAccountKey(locationId);
  const saved = await pool.query(
    `insert into merchant_accounts (location_id, label, environment, live_billing_enabled, billing_paused)
     values ($1, $2, 'sandbox', false, $3)
     on conflict (location_id) do update set billing_paused = excluded.billing_paused
     returning location_id, billing_paused, live_billing_enabled, environment`,
    [accountId, locationId, body.paused],
  );
  const row = saved.rows[0] || {};
  const gate = gateFromRow({
    billing_paused: row.billing_paused ?? body.paused,
    live_billing_enabled: row.live_billing_enabled ?? false,
    environment: row.environment ?? 'sandbox',
  });
  return {
    status: 200,
    body: { ...gateView(locationId, gate), liveMode: 'refused' as const },
  };
}

export async function handleSchoolGates(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}) {
  if (ctx.method === 'GET') return listSchoolChargeGates(ctx.pool, ctx.actor);
  return setSchoolBillingPaused(ctx.pool, ctx.actor, ctx.body);
}
