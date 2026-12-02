/**
 * Authorize.net request shapes. Sandbox fixtures only.
 * This module never calls the network and never submits a charge.
 */
import { CrmError } from './errors.ts';

export type AuthNetEnv = {
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
};

/** The only endpoint this module ever POSTs to. Live/production is never targeted here. */
export const AUTHNET_SANDBOX_ENDPOINT = 'https://apitest.authorize.net/xml/v1/request.api';

export function authorizeMode(env: AuthNetEnv) {
  const mode = (env.AUTHORIZENET_MODE || 'sandbox').toLowerCase();
  if (mode === 'live' && env.AUTHORIZENET_LIVE !== '1') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off. AUTHORIZENET_LIVE=1 is required even to acknowledge live mode.');
  }
  if (mode === 'live') {
    throw new CrmError(403, 'live_network_disabled', 'Live mode was acknowledged. This build still does not call Authorize.net.');
  }
  if (mode !== 'sandbox') {
    throw new CrmError(400, 'bad_mode', 'AUTHORIZENET_MODE must be sandbox.');
  }
  return 'sandbox' as const;
}

export function buildGetCustomerProfileRequest(input: {
  apiLoginId: string;
  customerProfileId: string;
}) {
  return {
    getCustomerProfileRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: '[secret]' },
      customerProfileId: input.customerProfileId,
    },
  };
}

export function buildChargeProfileRequest(input: {
  apiLoginId: string;
  customerProfileId: string;
  paymentProfileId: string;
  amountCents: number;
  invoiceNumber: string;
  /**
   * Real Authorize.net transaction key. Omitted everywhere a request is only
   * previewed or logged, where it stays the `[secret]` placeholder so no key
   * can leak into a response body.
   */
  transactionKey?: string;
}) {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'amountCents must be a positive integer');
  }
  return {
    createTransactionRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey ?? '[secret]' },
      transactionRequest: {
        transactionType: 'authCaptureTransaction',
        amount: (input.amountCents / 100).toFixed(2),
        profile: {
          customerProfileId: input.customerProfileId,
          paymentProfile: { paymentProfileId: input.paymentProfileId },
        },
        order: { invoiceNumber: input.invoiceNumber },
      },
    },
  };
}

export type SubmitChargeEnv = AuthNetEnv & {
  BILLING_CHARGES_ENABLED?: string;
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
};

export type SubmitChargeInput = {
  customerProfileId: string;
  paymentProfileId: string;
  amountCents: number;
  invoiceNumber: string;
  /** Overrides the api login id from env when supplied (e.g. a per-merchant login). */
  apiLoginId?: string;
};

export type SubmitChargeDeps = {
  /** Injected in tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
};

export type ChargeResult = {
  submitted: true;
  approved: true;
  mode: 'sandbox';
  transactionId: string;
  responseCode: string;
  authCode: string | null;
  avsResultCode: string | null;
  messages: { code: string; text: string }[];
  raw: unknown;
};

type AuthNetMessage = { code?: string; text?: string; description?: string };
type AuthNetTxnResponse = {
  responseCode?: string;
  authCode?: string;
  avsResultCode?: string;
  cvvResultCode?: string;
  transId?: string;
  messages?: AuthNetMessage[];
  errors?: { errorCode?: string; errorText?: string }[];
};
type AuthNetResponse = {
  transactionResponse?: AuthNetTxnResponse;
  messages?: { resultCode?: string; message?: AuthNetMessage[] };
};

/** Authorize.net prefixes its JSON with a UTF-8 BOM that breaks a plain JSON.parse. */
function parseAuthNetJson(text: string): AuthNetResponse {
  const cleaned = text.replace(/^\uFEFF/, '').trim();
  return JSON.parse(cleaned) as AuthNetResponse;
}

/**
 * Submit a CIM profile charge against the Authorize.net SANDBOX.
 *
 * Gated: the guard throws synchronously (so `submitCharge()` with no args is a
 * synchronous throw, exactly as the old stub was) and no network is touched
 * unless BILLING_CHARGES_ENABLED is on and the mode is sandbox. Live mode still
 * throws through `authorizeMode`. The only endpoint reached is the sandbox one.
 *
 * Returns a structured result on approval. Throws a `CrmError` carrying the
 * gateway decline/error code (in `code` and `details.gatewayCode`) otherwise.
 */
export function submitCharge(
  env?: SubmitChargeEnv,
  input?: SubmitChargeInput,
  deps: SubmitChargeDeps = {},
): Promise<ChargeResult> {
  // Synchronous gate — default off means no network and a sync throw.
  if (!env || env.BILLING_CHARGES_ENABLED !== '1') {
    throw new CrmError(403, 'charges_disabled', 'This backbone never submits a charge.');
  }
  authorizeMode(env); // sandbox only; throws for any live mode.
  if (env.AUTHORIZENET_LIVE === '1') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off.');
  }
  if (!input) {
    throw new CrmError(400, 'charge_input_required', 'A charge needs a customer and payment profile.');
  }
  const apiLoginId = (input.apiLoginId || env.AUTHORIZENET_API_LOGIN_ID || '').trim();
  const transactionKey = (env.AUTHORIZENET_TRANSACTION_KEY || '').trim();
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'Sandbox apiLoginId and transactionKey are required to submit a charge.');
  }
  const customerProfileId = String(input.customerProfileId || '');
  const paymentProfileId = String(input.paymentProfileId || '');
  if (!/^\d{1,20}$/.test(customerProfileId) || !/^\d{1,20}$/.test(paymentProfileId)) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id is required.');
  }
  const request = buildChargeProfileRequest({
    apiLoginId,
    transactionKey,
    customerProfileId,
    paymentProfileId,
    amountCents: input.amountCents,
    invoiceNumber: input.invoiceNumber,
  });
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to submit the charge.');
  }
  return postCharge(doFetch, request);
}

async function postCharge(doFetch: typeof fetch, request: unknown): Promise<ChargeResult> {
  let res: Response;
  try {
    res = await doFetch(AUTHNET_SANDBOX_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
  } catch (err) {
    throw new CrmError(502, 'gateway_unreachable', 'Could not reach the Authorize.net sandbox.', {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const text = await res.text();
  if (!res.ok) {
    throw new CrmError(502, 'gateway_http_error', `Authorize.net sandbox returned HTTP ${res.status}.`, {
      httpStatus: res.status,
    });
  }
  let parsed: AuthNetResponse;
  try {
    parsed = parseAuthNetJson(text);
  } catch {
    throw new CrmError(502, 'gateway_bad_response', 'Authorize.net sandbox returned an unparseable response.');
  }
  const txn = parsed.transactionResponse;
  const resultCode = parsed.messages?.resultCode || '';
  const responseCode = txn?.responseCode || '';
  const messages: { code: string; text: string }[] = (txn?.messages || []).map(m => ({
    code: String(m.code ?? ''),
    text: String(m.description ?? m.text ?? ''),
  }));

  // Approved: top-level Ok and a transactionResponse responseCode of 1.
  if (resultCode === 'Ok' && responseCode === '1') {
    return {
      submitted: true,
      approved: true,
      mode: 'sandbox',
      transactionId: String(txn?.transId ?? ''),
      responseCode,
      authCode: txn?.authCode != null ? String(txn.authCode) : null,
      avsResultCode: txn?.avsResultCode != null ? String(txn.avsResultCode) : null,
      messages,
      raw: parsed,
    };
  }

  // Declined (responseCode 2), held for review (4), or an error (3 / top-level Error).
  const txnError = txn?.errors?.[0];
  const topMessage = parsed.messages?.message?.[0];
  const gatewayCode = txnError?.errorCode
    || txn?.messages?.[0]?.code
    || topMessage?.code
    || 'unknown';
  const gatewayText = txnError?.errorText
    || txn?.messages?.[0]?.description
    || topMessage?.text
    || 'Charge was not approved.';
  const declined = responseCode === '2';
  throw new CrmError(
    402,
    declined ? 'charge_declined' : 'charge_error',
    gatewayText,
    { gatewayCode, gatewayText, responseCode: responseCode || null, resultCode: resultCode || null },
  );
}

export type CimMethodType = 'card' | 'bank';

/**
 * Pick the CIM payment profile the billing run should charge.
 * A bank membership is not given a profile that is known to be a card, and a
 * card membership is not given a profile that is known to be a bank.
 * An untyped profile (imported before this distinction) is still usable.
 */
export function selectCimProfile<T extends { paymentProfileId?: string | null; methodType?: CimMethodType | null }>(
  profiles: T[],
  autopayMethod: CimMethodType | null,
): T | null {
  const usable = profiles.filter(row => !!row.paymentProfileId);
  if (!usable.length) return null;
  if (autopayMethod) {
    const typed = usable.find(row => row.methodType === autopayMethod);
    if (typed) return typed;
    if (usable.some(row => row.methodType && row.methodType !== autopayMethod)) {
      return usable.find(row => !row.methodType) || null;
    }
  }
  return usable.find(row => !row.methodType) || usable[0];
}

export type SandboxProfile = {
  customerProfileId: string;
  merchantCustomerId: string;
  /** School merchant this sandbox profile belongs to, when the fixture says so. */
  locationId?: string;
  paymentProfiles: { customerPaymentProfileId: string; brand: string; methodType?: CimMethodType | null }[];
};

/**
 * Fixture stand-in for a CIM profile list filtered by merchant customer id.
 * No HTTP. Live mode still throws. This does not link a family.
 */
export function searchSandboxCustomerProfiles(env: AuthNetEnv, profiles: SandboxProfile[], merchantCustomerIds: string[]) {
  authorizeMode(env);
  const wanted = new Set(merchantCustomerIds.map(id => id.trim()).filter(Boolean));
  return profiles.filter(profile => wanted.has(profile.merchantCustomerId));
}

/** Fixture stand-in for getCustomerProfile. No HTTP. */
export function getCustomerProfile(env: AuthNetEnv, profiles: SandboxProfile[], customerProfileId: string) {
  authorizeMode(env);
  const hit = profiles.find(p => p.customerProfileId === customerProfileId);
  if (!hit) throw new CrmError(404, 'profile_not_found', 'No sandbox profile with that id.');
  return {
    customerProfileId: hit.customerProfileId,
    merchantCustomerId: hit.merchantCustomerId,
    paymentProfiles: hit.paymentProfiles.map(p => ({
      customerPaymentProfileId: p.customerPaymentProfileId,
      brand: p.brand,
    })),
  };
}
