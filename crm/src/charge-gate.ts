/**
 * Authorize.net charge gate.
 * Default is off. Sandbox only. Existing CIM profile ids only.
 * This file never calls the network and never accepts a card number.
 */
import { CrmError } from './errors.ts';
import {
  authorizeMode,
  buildChargeProfileRequest,
  submitCharge,
  type ChargeResult,
  type SubmitChargeDeps,
} from './authorize.ts';

export type ChargeEnv = {
  BILLING_CHARGES_ENABLED?: string;
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
  BILLING_CHARGE_SINK?: string;
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
};

export type ChargeBody = {
  customerProfileId?: string;
  paymentProfileId?: string;
  amountCents?: number;
  invoiceNumber?: string;
  apiLoginId?: string;
  /** Which CIM profile type this draft intends to charge. Kept off the processor body. */
  paymentProfileType?: 'card' | 'bank';
  cardNumber?: string;
  cvv?: string;
  pan?: string;
};

const CARD_KEYS = /^(cardnumber|card_number|cvv|cvc|pan|accountnumber|account_number)$/i;

export function findCardPayload(value: unknown, path = ''): string | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    const compact = value.replace(/[ -]/g, '');
    if (/^\d{13,19}$/.test(compact)) return path || 'value';
    return null;
  }
  if (typeof value === 'number') {
    const text = String(value);
    if (/^\d{13,19}$/.test(text)) return path || 'value';
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findCardPayload(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (CARD_KEYS.test(key)) return key;
      const hit = findCardPayload(child, path ? `${path}.${key}` : key);
      if (hit) return hit;
    }
  }
  return null;
}

export type ChargeSink = (request: unknown) => void;

/**
 * Shared gate for both the preview builder and the live-sandbox submitter.
 * Refuses a card payload, refuses unless the charge flag is on and the mode is
 * sandbox, refuses live, and requires an existing CIM profile id. Returns the
 * validated profile ids and the declared (off-body) profile type.
 */
function guardCharge(env: ChargeEnv, body: ChargeBody): {
  customerProfileId: string;
  paymentProfileId: string;
  paymentProfileType: 'card' | 'bank' | null;
} {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  }
  if (env.BILLING_CHARGES_ENABLED !== '1') {
    throw new CrmError(403, 'charges_disabled', 'Charging is off.');
  }
  authorizeMode(env);
  if (env.AUTHORIZENET_LIVE === '1') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off.');
  }
  const customerProfileId = String(body.customerProfileId || '');
  const paymentProfileId = String(body.paymentProfileId || '');
  if (!/^\d{1,12}$/.test(customerProfileId) || !/^\d{1,12}$/.test(paymentProfileId)) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id is required.');
  }
  const paymentProfileType = body.paymentProfileType === 'bank' || body.paymentProfileType === 'card'
    ? body.paymentProfileType
    : null;
  return { customerProfileId, paymentProfileId, paymentProfileType };
}

/**
 * Builds the CIM charge body when the flag is on and the mode is sandbox.
 * Always returns submitted: false. A test sink may observe the body.
 * There is no HTTP client in this function.
 */
export function prepareCharge(env: ChargeEnv, body: ChargeBody, sink?: ChargeSink) {
  const { customerProfileId, paymentProfileId, paymentProfileType } = guardCharge(env, body);
  const request = buildChargeProfileRequest({
    apiLoginId: body.apiLoginId || 'sandbox-login',
    customerProfileId,
    paymentProfileId,
    amountCents: Number(body.amountCents),
    invoiceNumber: String(body.invoiceNumber || 'shadow'),
  });
  if (env.BILLING_CHARGE_SINK === 'mock' && sink) sink(request);
  return { submitted: false as const, mode: 'sandbox' as const, paymentProfileType, request };
}

/**
 * Actually submit a CIM profile charge against the Authorize.net SANDBOX.
 * Same gate as `prepareCharge` (card payload refused, charges flag + sandbox
 * required, live refused, existing CIM profile id required), then hands off to
 * `submitCharge`, which reads real credentials from env and POSTs to the
 * sandbox endpoint. Default off → the gate throws before any network call.
 *
 * On approval returns the submitter's structured result plus the declared
 * profile type. On a decline or gateway error it throws the `CrmError` that
 * `submitCharge` raised (carrying the gateway code in `details.gatewayCode`).
 */
export async function attemptCharge(
  env: ChargeEnv,
  body: ChargeBody,
  deps: SubmitChargeDeps = {},
): Promise<ChargeResult & { paymentProfileType: 'card' | 'bank' | null }> {
  const { customerProfileId, paymentProfileId, paymentProfileType } = guardCharge(env, body);
  const result = await submitCharge(
    env,
    {
      apiLoginId: body.apiLoginId,
      customerProfileId,
      paymentProfileId,
      amountCents: Number(body.amountCents),
      invoiceNumber: String(body.invoiceNumber || 'shadow'),
    },
    deps,
  );
  return { ...result, paymentProfileType };
}
