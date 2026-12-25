/**
 * Authorize.net charge gate.
 * Default is off. Sandbox only. Existing CIM profile ids only.
 * This file never calls the network and never accepts a card number.
 */
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { merchantAccountKey } from './billing.ts';
import {
  authorizeMode,
  buildChargeProfileRequest,
  buildCreateCustomerPaymentProfileRequest,
  buildCreateCustomerProfileRequest,
  createCimProfile,
  resolveChargeGateway,
  submitCharge,
  type AcceptOpaqueData,
  type ChargeResult,
  type CreateCimProfileResult,
  type SubmitChargeDeps,
} from './authorize.ts';

// Re-exported so existing importers (payment-link.ts, platform-api.ts) keep
// their `import { findCardPayload } from './charge-gate.ts'` working.
export { findCardPayload };

export type ChargeEnv = {
  BILLING_CHARGES_ENABLED?: string;
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
  BILLING_CHARGE_SINK?: string;
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
  // Per-merchant-account credentials (six accounts; see MERCHANT_ROUTES in
  // billing.ts). Suffixed by merchantEnvSuffix(account id).
  [key: `AUTHORIZENET_API_LOGIN_ID__${string}`]: string | undefined;
  [key: `AUTHORIZENET_TRANSACTION_KEY__${string}`]: string | undefined;
};

/**
 * The merchant ACCOUNT id a draft belongs to. An explicit `merchantLocationId`
 * on the body wins; otherwise it is derived from the member's school `locationId`
 * via `merchantAccountKey` (goninjaW → goninja_waunakee, goninjaV →
 * goninja_verona, each LVLUP school → itself). Undefined when neither is
 * present (falls back to global creds).
 */
function merchantIdFor(body: { merchantLocationId?: string; locationId?: string }): string | undefined {
  if (body.merchantLocationId) return merchantAccountKey(String(body.merchantLocationId));
  if (body.locationId) return merchantAccountKey(String(body.locationId));
  return undefined;
}

export type ChargeBody = {
  customerProfileId?: string;
  paymentProfileId?: string;
  /** An Accept.js token to charge once, instead of a saved profile. */
  opaqueData?: AcceptOpaqueData;
  amountCents?: number;
  invoiceNumber?: string;
  apiLoginId?: string;
  /** The member's school location; routed to its merchant account via merchantAccountFor. */
  locationId?: string;
  /** The merchant ACCOUNT id directly, if already resolved. Overrides locationId. */
  merchantLocationId?: string;
  /** Which CIM profile type this draft intends to charge. Kept off the processor body. */
  paymentProfileType?: 'card' | 'bank';
  cardNumber?: string;
  cvv?: string;
  pan?: string;
};

export type ChargeSink = (request: unknown) => void;

/**
 * Preview gate. Sandbox body only. Live mode is refused here so a preview never
 * looks like a production request. The submitter uses `guardChargeSubmit`.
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
 * Submit gate. Same checks as the preview, except the host follows
 * `resolveChargeGateway`: sandbox by default, live only when the mode and the
 * live acknowledgement are both set. Throws before any network call otherwise.
 */
function guardChargeSubmit(env: ChargeEnv, body: ChargeBody): {
  customerProfileId: string;
  paymentProfileId: string;
  paymentProfileType: 'card' | 'bank' | null;
} {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  }
  resolveChargeGateway(env);
  const customerProfileId = String(body.customerProfileId || '');
  const paymentProfileId = String(body.paymentProfileId || '');
  if (!body.opaqueData && (!/^\d{1,12}$/.test(customerProfileId) || !/^\d{1,12}$/.test(paymentProfileId))) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id is required.');
  }
  const paymentProfileType = body.paymentProfileType === 'bank' || body.paymentProfileType === 'card'
    ? body.paymentProfileType
    : null;
  return { customerProfileId, paymentProfileId, paymentProfileType };
}

/**
 * Submit a CIM profile charge. Default off. Sandbox unless live mode is fully
 * armed. On a decline it throws the `CrmError` from `submitCharge`.
 */
export async function attemptCharge(
  env: ChargeEnv,
  body: ChargeBody,
  deps: SubmitChargeDeps = {},
): Promise<ChargeResult & { paymentProfileType: 'card' | 'bank' | null }> {
  const { customerProfileId, paymentProfileId, paymentProfileType } = guardChargeSubmit(env, body);
  const result = await submitCharge(
    env,
    {
      apiLoginId: body.apiLoginId,
      merchantLocationId: merchantIdFor(body),
      customerProfileId,
      paymentProfileId,
      opaqueData: body.opaqueData,
      amountCents: Number(body.amountCents),
      invoiceNumber: String(body.invoiceNumber || 'shadow'),
    },
    deps,
  );
  return { ...result, paymentProfileType };
}

// ---------------------------------------------------------------------------
// CIM profile create (Accept.js capture → stored CIM customer+payment profile).
// Same gate as the charge path: default off, live only when AUTHORIZENET_LIVE=1,
// no card number ever accepted. The only thing that crosses the wire is the opaque token.
// Vaulting never charges.
// ---------------------------------------------------------------------------

export type CreateProfileBody = {
  /** The Accept.js opaque token. A raw PAN is never accepted. */
  opaqueData?: { dataDescriptor?: string; dataValue?: string };
  /** When set, a payment profile is added to this EXISTING CIM customer. */
  customerProfileId?: string;
  merchantCustomerId?: string;
  description?: string;
  email?: string;
  apiLoginId?: string;
  /** The member's school location; routed to its merchant account via merchantAccountFor. */
  locationId?: string;
  /** The merchant ACCOUNT id directly, if already resolved. Overrides locationId. */
  merchantLocationId?: string;
  /** Present only so the gate can reject it if someone slips a card in. */
  cardNumber?: string;
  cvv?: string;
  pan?: string;
};

/**
 * Shared gate for the profile-create preview builder and the live-sandbox vault.
 * Refuses a card payload, refuses unless the charge flag is on and the mode is
 * sandbox, refuses live, and requires a plausible Accept.js token. Returns the
 * token parts and the optional existing customer profile id.
 */
function guardCreateProfile(env: ChargeEnv, body: CreateProfileBody): {
  dataDescriptor: string;
  dataValue: string;
  customerProfileId: string;
} {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  }
  if (env.BILLING_CHARGES_ENABLED !== '1') {
    throw new CrmError(403, 'charges_disabled', 'Charging is off.');
  }
  resolveChargeGateway(env);
  const dataDescriptor = String(body.opaqueData?.dataDescriptor || '');
  const dataValue = String(body.opaqueData?.dataValue || '');
  if (!dataDescriptor || dataValue.length < 8) {
    throw new CrmError(400, 'bad_token', 'An Accept.js token is required.');
  }
  const customerProfileId = body.customerProfileId ? String(body.customerProfileId) : '';
  if (customerProfileId && !/^\d{1,20}$/.test(customerProfileId)) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id must be numeric.');
  }
  return { dataDescriptor, dataValue, customerProfileId };
}

/**
 * Builds the CIM profile-create request body when the flag is on and the mode is
 * sandbox, without calling the network. A test sink may observe the body. The
 * transaction key stays the `[secret]` placeholder, so nothing secret is built in.
 */
export function prepareCreateProfile(env: ChargeEnv, body: CreateProfileBody, sink?: ChargeSink) {
  const { dataDescriptor, dataValue, customerProfileId } = guardCreateProfile(env, body);
  const opaqueData = { dataDescriptor, dataValue };
  const request = customerProfileId
    ? buildCreateCustomerPaymentProfileRequest({
        apiLoginId: body.apiLoginId || 'sandbox-login',
        customerProfileId,
        opaqueData,
      })
    : buildCreateCustomerProfileRequest({
        apiLoginId: body.apiLoginId || 'sandbox-login',
        opaqueData,
        merchantCustomerId: body.merchantCustomerId,
        description: body.description,
        email: body.email,
      });
  if (env.BILLING_CHARGE_SINK === 'mock' && sink) sink(request);
  return { stored: false as const, mode: 'sandbox' as const, request };
}

/**
 * Actually vault an Accept.js token into a CIM customer+payment profile against
 * the Authorize.net SANDBOX. Same gate as `prepareCreateProfile`, then hands off
 * to `createCimProfile`, which reads real credentials from env and POSTs to the
 * sandbox endpoint. Default off → the gate throws before any network call.
 *
 * Returns the stored CIM ids. A duplicate (E00039) is treated as success.
 */
export async function attemptCreateProfile(
  env: ChargeEnv,
  body: CreateProfileBody,
  deps: SubmitChargeDeps = {},
): Promise<CreateCimProfileResult> {
  const { dataDescriptor, dataValue, customerProfileId } = guardCreateProfile(env, body);
  return createCimProfile(
    env,
    {
      apiLoginId: body.apiLoginId,
      merchantLocationId: merchantIdFor(body),
      opaqueData: { dataDescriptor, dataValue },
      customerProfileId: customerProfileId || undefined,
      merchantCustomerId: body.merchantCustomerId,
      description: body.description,
      email: body.email,
    },
    deps,
  );
}
