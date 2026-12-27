/**
 * Authorize.net request shapes.
 *
 * Profile vaulting stays sandbox-only (`authorizeMode`). Charging, refunding,
 * and voiding a stored CIM profile can target the sandbox or the live endpoint.
 * Live is reached only when BILLING_CHARGES_ENABLED=1, AUTHORIZENET_MODE=live,
 * and AUTHORIZENET_LIVE=1. All three default off / sandbox, so a normal process
 * never calls the live host. Callers pass a mock fetch in tests.
 *
 * No card number is placed in a request. The transaction key is not logged.
 */
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';

export type AuthNetEnv = {
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
};

/** Sandbox host. Used whenever the charge flag is on and the mode is sandbox. */
export const AUTHNET_SANDBOX_ENDPOINT = 'https://apitest.authorize.net/xml/v1/request.api';

/**
 * Production host. Used only when the charge flag is on, AUTHORIZENET_MODE is
 * live, and AUTHORIZENET_LIVE is 1. Tests mock fetch and never open this URL.
 */
export const AUTHNET_LIVE_ENDPOINT = 'https://api.authorize.net/xml/v1/request.api';

export type GatewayTarget = { mode: 'sandbox' | 'live'; endpoint: string };

/**
 * Where a charge, refund, or void is allowed to go.
 * Throws synchronously when charging is off or live is not fully armed, before
 * any network call. Profile vaulting does not use this; it stays on authorizeMode.
 */
export function resolveChargeGateway(env?: AuthNetEnv & { BILLING_CHARGES_ENABLED?: string }): GatewayTarget {
  if (!env || env.BILLING_CHARGES_ENABLED !== '1') {
    throw new CrmError(403, 'charges_disabled', 'This backbone never submits a charge.');
  }
  const mode = (env.AUTHORIZENET_MODE || 'sandbox').toLowerCase();
  if (mode === 'live') {
    if (env.AUTHORIZENET_LIVE !== '1') {
      throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off. AUTHORIZENET_LIVE=1 is required with AUTHORIZENET_MODE=live.');
    }
    return { mode: 'live', endpoint: AUTHNET_LIVE_ENDPOINT };
  }
  if (mode !== 'sandbox') {
    throw new CrmError(400, 'bad_mode', 'AUTHORIZENET_MODE must be sandbox or live.');
  }
  if (env.AUTHORIZENET_LIVE === '1') {
    throw new CrmError(403, 'live_disabled', 'AUTHORIZENET_LIVE=1 is set while AUTHORIZENET_MODE is sandbox.');
  }
  return { mode: 'sandbox', endpoint: AUTHNET_SANDBOX_ENDPOINT };
}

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
  /**
   * Real Authorize.net transaction key. Omitted everywhere a request is only
   * previewed or logged, where it stays the `[secret]` placeholder so no key
   * can leak into a response body. Only the live sandbox read passes a real key.
   */
  transactionKey?: string;
  /** Ask for the real expiry date of each card. Without it Authorize.net answers XXXX. */
  showExpiry?: boolean;
}) {
  return {
    getCustomerProfileRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey ?? '[secret]' },
      customerProfileId: input.customerProfileId,
      ...(input.showExpiry ? { unmaskExpirationDate: true } : {}),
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

/** The card or bank account a payment was made with, as Authorize.net masks it. Never a full number. */
export type OriginalPayment =
  | { kind: 'card'; last4: string }
  | { kind: 'bank'; accountType: string | null; maskedRouting: string; maskedAccount: string; holder: string };

/**
 * Authorize.net refunds to the method on the original transaction when it is given that
 * transaction's id and the last four digits. The expiration date is sent as XXXX.
 */
function originalPaymentBody(payment: OriginalPayment) {
  if (payment.kind === 'card') {
    if (!/^\d{4}$/.test(payment.last4)) throw new CrmError(400, 'bad_last4', 'The last four digits of the card are required to refund.');
    return { creditCard: { cardNumber: payment.last4, expirationDate: 'XXXX' } };
  }
  if (!/^X+\d{4}$/.test(payment.maskedAccount)) throw new CrmError(400, 'bad_last4', 'The last four digits of the bank account are required to refund.');
  return {
    bankAccount: {
      ...(payment.accountType ? { accountType: payment.accountType } : {}),
      routingNumber: payment.maskedRouting,
      accountNumber: payment.maskedAccount,
      nameOnAccount: payment.holder,
    },
  };
}

/**
 * `refundTransaction` referencing a PRIOR transaction, sent to a stored CIM profile or to
 * the method on that transaction.
 *
 * Mirrors `buildChargeProfileRequest` exactly, except the transactionType is
 * `refundTransaction` and the body carries `refTransId` (the original
 * Authorize.net transaction id being reversed). The money is returned to the
 * card/bank already on file via the CIM profile reference — NO card number is
 * ever placed in this body, only the customer/payment profile ids and the prior
 * transaction id. An unlinked credit (no refTransId) would require a raw PAN and
 * is deliberately NOT built here.
 *
 * The transaction key defaults to the `[secret]` placeholder (so a previewed or
 * logged request never carries a real key), exactly like the charge builder.
 */
export function buildRefundProfileRequest(input: {
  apiLoginId: string;
  customerProfileId?: string;
  paymentProfileId?: string;
  /** Used in place of the saved profile, which may have been removed since. */
  payment?: OriginalPayment;
  amountCents: number;
  /** The original Authorize.net transaction id being refunded. */
  refTransId: string;
  invoiceNumber: string;
  transactionKey?: string;
}) {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'amountCents must be a positive integer');
  }
  if (!/^\d{1,20}$/.test(String(input.refTransId || ''))) {
    throw new CrmError(400, 'bad_ref_trans', 'A numeric original transaction id is required to refund.');
  }
  return {
    createTransactionRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey ?? '[secret]' },
      // A notice about this refund carries it back as merchantReferenceId.
      refId: input.invoiceNumber,
      transactionRequest: {
        transactionType: 'refundTransaction',
        amount: (input.amountCents / 100).toFixed(2),
        ...(input.payment ? { payment: originalPaymentBody(input.payment) } : {
          profile: {
            customerProfileId: input.customerProfileId,
            paymentProfile: { paymentProfileId: input.paymentProfileId },
          },
        }),
        refTransId: String(input.refTransId),
        order: { invoiceNumber: input.invoiceNumber },
      },
    },
  };
}

/**
 * `voidTransaction` for an unsettled charge. Authorize.net voids the whole
 * transaction; a partial return is a refund, not a void. The body carries the
 * prior transaction id only — no card number, no bank account, no amount.
 */
export function buildVoidRequest(input: {
  apiLoginId: string;
  refTransId: string;
  invoiceNumber: string;
  transactionKey?: string;
}) {
  if (!/^\d{1,20}$/.test(String(input.refTransId || ''))) {
    throw new CrmError(400, 'bad_ref_trans', 'A numeric original transaction id is required to void.');
  }
  return {
    createTransactionRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey ?? '[secret]' },
      refId: input.invoiceNumber,
      transactionRequest: {
        transactionType: 'voidTransaction',
        refTransId: String(input.refTransId),
      },
    },
  };
}

export type AcceptOpaqueData = { dataDescriptor: string; dataValue: string };

/**
 * `createCustomerProfileRequest` — vault an Accept.js token into a NEW CIM
 * customer profile with one payment profile. The opaque token is nested at
 * `profile.paymentProfiles.payment.opaqueData`, exactly where Authorize.net
 * expects it. No card number is ever placed in this body; only the token.
 *
 * The transaction key defaults to the `[secret]` placeholder (so a previewed or
 * logged request never carries a real key), exactly like `buildChargeProfileRequest`.
 */
export function buildCreateCustomerProfileRequest(input: {
  apiLoginId: string;
  opaqueData: AcceptOpaqueData;
  merchantCustomerId?: string;
  description?: string;
  email?: string;
  transactionKey?: string;
}) {
  // Authorize.net reads these in order and refuses a request that has them out of order.
  const profile: Record<string, unknown> = {};
  if (input.merchantCustomerId) profile.merchantCustomerId = input.merchantCustomerId;
  if (input.description) profile.description = input.description;
  if (input.email) profile.email = input.email;
  profile.paymentProfiles = {
    customerType: 'individual',
    payment: {
      opaqueData: {
        dataDescriptor: input.opaqueData.dataDescriptor,
        dataValue: input.opaqueData.dataValue,
      },
    },
  };
  return {
    createCustomerProfileRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey ?? '[secret]' },
      profile,
      // Sandbox test validation only; never a live auth.
      validationMode: 'testMode',
    },
  };
}

/**
 * `createCustomerPaymentProfileRequest` — add a payment profile (from an Accept.js
 * token) to an EXISTING CIM customer. Same `[secret]` placeholder default.
 */
export function buildCreateCustomerPaymentProfileRequest(input: {
  apiLoginId: string;
  customerProfileId: string;
  opaqueData: AcceptOpaqueData;
  transactionKey?: string;
}) {
  return {
    createCustomerPaymentProfileRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey ?? '[secret]' },
      customerProfileId: input.customerProfileId,
      paymentProfile: {
        customerType: 'individual',
        payment: {
          opaqueData: {
            dataDescriptor: input.opaqueData.dataDescriptor,
            dataValue: input.opaqueData.dataValue,
          },
        },
      },
      validationMode: 'testMode',
    },
  };
}

export type SubmitChargeEnv = AuthNetEnv & {
  BILLING_CHARGES_ENABLED?: string;
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
  /**
   * Per-merchant-account credentials. Mike runs SIX Authorize.net accounts
   * (see MERCHANT_ROUTES in billing.ts). A charge is routed to its account by
   * suffixing the base var with `merchantEnvSuffix(accountId)`, e.g.
   * `AUTHORIZENET_API_LOGIN_ID__WAUNAKEE`,
   * `AUTHORIZENET_TRANSACTION_KEY__GONINJA_WAUNAKEE`,
   * `AUTHORIZENET_API_LOGIN_ID__GONINJA_VERONA`.
   * When no per-account var is set, the unsuffixed global is used (single-account
   * behaviour, which every existing test relies on).
   */
  [key: `AUTHORIZENET_API_LOGIN_ID__${string}`]: string | undefined;
  [key: `AUTHORIZENET_TRANSACTION_KEY__${string}`]: string | undefined;
};

/**
 * Normalize a merchant account id into the env-var suffix it uses: uppercased,
 * underscores kept, other punctuation removed. `goninja_waunakee` becomes
 * `GONINJA_WAUNAKEE`, so the slot is `AUTHORIZENET_API_LOGIN_ID__GONINJA_WAUNAKEE`.
 */
export function merchantEnvSuffix(merchantLocationId: string): string {
  return String(merchantLocationId || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
}

/**
 * Resolve the Authorize.net credentials for a given merchant account. A per-account
 * `__<SUFFIX>` var wins; otherwise the unsuffixed global is used. `merchantLocationId`
 * is the ACCOUNT id from `merchantAccountFor(locationId).merchantLocationId`, not the
 * raw school location. With no merchant id, only the globals are consulted.
 */
export function merchantCredentials(
  env: SubmitChargeEnv,
  merchantLocationId?: string,
): { apiLoginId: string; transactionKey: string } {
  const bag = env as Record<string, string | undefined>;
  const suffix = merchantLocationId ? merchantEnvSuffix(merchantLocationId) : '';
  const pick = (base: string): string => {
    if (suffix) {
      const scoped = bag[`${base}__${suffix}`];
      if (scoped && scoped.trim()) return scoped.trim();
    }
    const global = bag[base];
    return global ? global.trim() : '';
  };
  return {
    apiLoginId: pick('AUTHORIZENET_API_LOGIN_ID'),
    transactionKey: pick('AUTHORIZENET_TRANSACTION_KEY'),
  };
}

/** This account has its own login and key. The shared one is not enough: the money would go somewhere else. */
export function hasOwnMerchantLogin(env: SubmitChargeEnv, merchantLocationId: string): boolean {
  const bag = env as Record<string, string | undefined>;
  const suffix = merchantEnvSuffix(merchantLocationId);
  return !!suffix && ['AUTHORIZENET_API_LOGIN_ID', 'AUTHORIZENET_TRANSACTION_KEY'].every(base => !!bag[`${base}__${suffix}`]?.trim());
}

/** Charges a card once from its Accept.js token. Nothing is saved for later. */
export function buildOpaqueChargeRequest(input: {
  apiLoginId: string;
  transactionKey: string;
  amountCents: number;
  invoiceNumber: string;
  opaqueData: AcceptOpaqueData;
}) {
  return {
    createTransactionRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey },
      transactionRequest: {
        transactionType: 'authCaptureTransaction',
        amount: (input.amountCents / 100).toFixed(2),
        payment: { opaqueData: input.opaqueData },
        order: { invoiceNumber: input.invoiceNumber },
      },
    },
  };
}

export type SubmitChargeInput = {
  customerProfileId?: string;
  paymentProfileId?: string;
  /** An Accept.js token to charge once, instead of a saved profile. */
  opaqueData?: AcceptOpaqueData;
  amountCents: number;
  invoiceNumber: string;
  /** Overrides the api login id from env when supplied (e.g. a per-merchant login). */
  apiLoginId?: string;
  /**
   * The merchant ACCOUNT id (from `merchantAccountFor(locationId)`). When set, the
   * api login id AND transaction key are resolved from that account's per-account
   * env vars, falling back to the globals. This is how a charge lands on the right
   * one of the six Authorize.net accounts.
   */
  merchantLocationId?: string;
};

export type SubmitChargeDeps = {
  /** Injected in tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
};

export type ChargeResult = {
  submitted: true;
  approved: true;
  mode: 'sandbox' | 'live';
  transactionId: string;
  responseCode: string;
  authCode: string | null;
  avsResultCode: string | null;
  messages: { code: string; text: string }[];
  /** "Visa" and the last four digits, as Authorize.net names them. */
  brand?: string | null;
  last4?: string | null;
  raw: unknown;
};

type AuthNetMessage = { code?: string; text?: string; description?: string };
type AuthNetTxnResponse = {
  responseCode?: string;
  authCode?: string;
  avsResultCode?: string;
  cvvResultCode?: string;
  transId?: string;
  accountNumber?: string;
  accountType?: string;
  refTransID?: string;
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

function txnMessages(txn: AuthNetTxnResponse | undefined): { code: string; text: string }[] {
  return (txn?.messages || []).map(m => ({
    code: String(m.code ?? ''),
    text: String(m.description ?? m.text ?? ''),
  }));
}

/** POST one JSON request. The body is not logged. HTTP failures carry no payload. */
export async function postAuthNet(
  doFetch: typeof fetch,
  target: GatewayTarget,
  request: unknown,
  kind: 'charge' | 'refund' | 'void' | 'merchant details' | 'report' | 'payment method',
): Promise<AuthNetResponse> {
  const host = target.mode === 'live' ? 'Authorize.net' : 'the Authorize.net sandbox';
  let res: Response;
  let text: string;
  try {
    res = await doFetch(target.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      // Without a limit, one hung connection would hold up everyone behind it.
      signal: AbortSignal.timeout(30_000),
    });
    text = await res.text();
  } catch (err) {
    throw new CrmError(502, 'gateway_unreachable', `Could not reach ${host}.`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  if (!res.ok) {
    throw new CrmError(502, 'gateway_http_error', `${host} returned HTTP ${res.status}.`, {
      httpStatus: res.status,
    });
  }
  try {
    return parseAuthNetJson(text);
  } catch {
    throw new CrmError(502, 'gateway_bad_response', `${host} returned an unparseable ${kind} response.`);
  }
}

/**
 * Submit a CIM profile charge.
 *
 * Gated: the guard throws synchronously (so `submitCharge()` with no args is a
 * synchronous throw) and no network is touched unless BILLING_CHARGES_ENABLED
 * is on. Sandbox is the default host. The live host is used only when
 * AUTHORIZENET_MODE=live and AUTHORIZENET_LIVE=1 are both set.
 *
 * Returns a structured result on approval. Throws a `CrmError` carrying the
 * gateway decline/error code (in `code` and `details.gatewayCode`) otherwise.
 * The thrown error does not include the request body or the transaction key.
 */
export function submitCharge(
  env?: SubmitChargeEnv,
  input?: SubmitChargeInput,
  deps: SubmitChargeDeps = {},
): Promise<ChargeResult> {
  const target = resolveChargeGateway(env);
  if (!env || !input) {
    throw new CrmError(400, 'charge_input_required', 'A charge needs a customer and payment profile.');
  }
  const creds = merchantCredentials(env, input.merchantLocationId);
  const apiLoginId = (input.apiLoginId || creds.apiLoginId || '').trim();
  const transactionKey = creds.transactionKey;
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'An apiLoginId and transactionKey are required to submit a charge.');
  }
  const customerProfileId = String(input.customerProfileId || '');
  const paymentProfileId = String(input.paymentProfileId || '');
  if (!input.opaqueData && (!/^\d{1,20}$/.test(customerProfileId) || !/^\d{1,20}$/.test(paymentProfileId))) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id is required.');
  }
  const { amountCents, invoiceNumber } = input;
  const request = input.opaqueData
    ? buildOpaqueChargeRequest({ apiLoginId, transactionKey, amountCents, invoiceNumber, opaqueData: input.opaqueData })
    : buildChargeProfileRequest({ apiLoginId, transactionKey, customerProfileId, paymentProfileId, amountCents, invoiceNumber });
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to submit the charge.');
  }
  return postCharge(doFetch, target, request);
}

async function postCharge(
  doFetch: typeof fetch,
  target: GatewayTarget,
  request: unknown,
): Promise<ChargeResult> {
  const parsed = await postAuthNet(doFetch, target, request, 'charge');
  const txn = parsed.transactionResponse;
  const resultCode = parsed.messages?.resultCode || '';
  const responseCode = txn?.responseCode || '';
  const messages = txnMessages(txn);

  if (resultCode === 'Ok' && responseCode === '1') {
    return {
      submitted: true,
      approved: true,
      mode: target.mode,
      transactionId: String(txn?.transId ?? ''),
      responseCode,
      authCode: txn?.authCode != null ? String(txn.authCode) : null,
      avsResultCode: txn?.avsResultCode != null ? String(txn.avsResultCode) : null,
      messages,
      brand: txn?.accountType ? String(txn.accountType).slice(0, 40) : null,
      last4: /(\d{4})$/.exec(String(txn?.accountNumber || ''))?.[1] ?? null,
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
    { gatewayCode, gatewayText, responseCode: responseCode || null, resultCode: resultCode || null, transactionId: txn?.transId != null ? String(txn.transId) : null },
  );
}

export type SubmitRefundInput = {
  customerProfileId?: string;
  paymentProfileId?: string;
  /** Used in place of the saved profile, which may have been removed since. */
  payment?: OriginalPayment;
  amountCents: number;
  /** The original Authorize.net transaction id being refunded. */
  refTransId: string;
  invoiceNumber: string;
  /** Overrides the api login id from env when supplied (e.g. a per-merchant login). */
  apiLoginId?: string;
  /** Merchant ACCOUNT id (from `merchantAccountFor`). Routes to that account's credentials. */
  merchantLocationId?: string;
};

export type RefundResult = {
  submitted: true;
  refunded: true;
  mode: 'sandbox' | 'live';
  transactionId: string;
  responseCode: string;
  /** The original transaction id the gateway echoed back on the refund. */
  refTransId: string | null;
  messages: { code: string; text: string }[];
  raw: unknown;
};

/**
 * Submit a CIM-profile refund. Same gate as `submitCharge`: off by default, sandbox
 * unless AUTHORIZENET_MODE=live and AUTHORIZENET_LIVE=1. A refund references a
 * prior transaction id and a stored CIM profile, never a card number.
 */
export function submitRefund(
  env?: SubmitChargeEnv,
  input?: SubmitRefundInput,
  deps: SubmitChargeDeps = {},
): Promise<RefundResult> {
  const target = resolveChargeGateway(env);
  if (!env || !input) {
    throw new CrmError(400, 'refund_input_required', 'A refund needs a customer and payment profile and an original transaction id.');
  }
  // A raw PAN never reaches the processor layer; a refund references a prior
  // transaction and a stored CIM profile, never a card number.
  if (findCardPayload(input)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A refund references the prior transaction.');
  }
  const creds = merchantCredentials(env, input.merchantLocationId);
  const apiLoginId = (input.apiLoginId || creds.apiLoginId || '').trim();
  const transactionKey = creds.transactionKey;
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'An apiLoginId and transactionKey are required to submit a refund.');
  }
  const customerProfileId = String(input.customerProfileId || '');
  const paymentProfileId = String(input.paymentProfileId || '');
  if (!input.payment && (!/^\d{1,20}$/.test(customerProfileId) || !/^\d{1,20}$/.test(paymentProfileId))) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id is required.');
  }
  const refTransId = String(input.refTransId || '');
  if (!/^\d{1,20}$/.test(refTransId)) {
    throw new CrmError(400, 'bad_ref_trans', 'A numeric original transaction id is required to refund.');
  }
  const request = buildRefundProfileRequest({
    apiLoginId,
    transactionKey,
    customerProfileId,
    paymentProfileId,
    payment: input.payment,
    amountCents: input.amountCents,
    refTransId,
    invoiceNumber: input.invoiceNumber,
  });
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to submit the refund.');
  }
  return postRefund(doFetch, target, request);
}

async function postRefund(doFetch: typeof fetch, target: GatewayTarget, request: unknown): Promise<RefundResult> {
  const parsed = await postAuthNet(doFetch, target, request, 'refund');
  const txn = parsed.transactionResponse;
  const resultCode = parsed.messages?.resultCode || '';
  const responseCode = txn?.responseCode || '';
  const messages = txnMessages(txn);

  if (resultCode === 'Ok' && responseCode === '1') {
    return {
      submitted: true,
      refunded: true,
      mode: target.mode,
      transactionId: String(txn?.transId ?? ''),
      responseCode,
      refTransId: txn?.refTransID != null ? String(txn.refTransID) : null,
      messages,
      raw: parsed,
    };
  }

  // Declined (responseCode 2) or an error (3 / top-level Error). A common refund
  // error is E00027 (the original transaction is not yet settled — it must be
  // voided, not refunded); it surfaces like any other gateway error.
  const txnError = txn?.errors?.[0];
  const topMessage = parsed.messages?.message?.[0];
  const gatewayCode = txnError?.errorCode
    || txn?.messages?.[0]?.code
    || topMessage?.code
    || 'unknown';
  const gatewayText = txnError?.errorText
    || txn?.messages?.[0]?.description
    || topMessage?.text
    || 'Refund was not approved.';
  const declined = responseCode === '2';
  throw new CrmError(
    402,
    declined ? 'refund_declined' : 'refund_error',
    gatewayText,
    // Held for review: the refund exists there, and this is how to find it.
    { gatewayCode, gatewayText, responseCode: responseCode || null, resultCode: resultCode || null, transactionId: String(txn?.transId ?? '') },
  );
}

export type SubmitVoidInput = {
  refTransId: string;
  invoiceNumber: string;
  apiLoginId?: string;
  merchantLocationId?: string;
};

export type VoidResult = {
  submitted: true;
  voided: true;
  mode: 'sandbox' | 'live';
  transactionId: string;
  responseCode: string;
  refTransId: string | null;
  messages: { code: string; text: string }[];
};

/**
 * Void an unsettled transaction. Same gate as a charge. A void is always for
 * the full original transaction; partial amounts are refused by the ledger
 * caller before this runs. The request carries the transaction id only.
 */
export function submitVoid(
  env?: SubmitChargeEnv,
  input?: SubmitVoidInput,
  deps: SubmitChargeDeps = {},
): Promise<VoidResult> {
  const target = resolveChargeGateway(env);
  if (!env || !input) {
    throw new CrmError(400, 'void_input_required', 'A void needs the original transaction id.');
  }
  if (findCardPayload(input)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A void references the prior transaction.');
  }
  const creds = merchantCredentials(env, input.merchantLocationId);
  const apiLoginId = (input.apiLoginId || creds.apiLoginId || '').trim();
  const transactionKey = creds.transactionKey;
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'An apiLoginId and transactionKey are required to submit a void.');
  }
  const refTransId = String(input.refTransId || '');
  if (!/^\d{1,20}$/.test(refTransId)) {
    throw new CrmError(400, 'bad_ref_trans', 'A numeric original transaction id is required to void.');
  }
  const request = buildVoidRequest({
    apiLoginId,
    transactionKey,
    refTransId,
    invoiceNumber: input.invoiceNumber,
  });
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to submit the void.');
  }
  return postVoid(doFetch, target, request);
}

async function postVoid(doFetch: typeof fetch, target: GatewayTarget, request: unknown): Promise<VoidResult> {
  const parsed = await postAuthNet(doFetch, target, request, 'void');
  const txn = parsed.transactionResponse;
  const resultCode = parsed.messages?.resultCode || '';
  const responseCode = txn?.responseCode || '';
  if (resultCode === 'Ok' && responseCode === '1') {
    return {
      submitted: true,
      voided: true,
      mode: target.mode,
      transactionId: String(txn?.transId ?? ''),
      responseCode,
      refTransId: txn?.refTransID != null ? String(txn.refTransID) : null,
      messages: txnMessages(txn),
    };
  }
  const txnError = txn?.errors?.[0];
  const topMessage = parsed.messages?.message?.[0];
  const gatewayCode = txnError?.errorCode || txn?.messages?.[0]?.code || topMessage?.code || 'unknown';
  const gatewayText = txnError?.errorText || txn?.messages?.[0]?.description || topMessage?.text || 'Void was not approved.';
  throw new CrmError(402, responseCode === '2' ? 'void_declined' : 'void_error', gatewayText, {
    gatewayCode,
    gatewayText,
    responseCode: responseCode || null,
    resultCode: resultCode || null,
  });
}

export type CreateCimProfileInput = {
  opaqueData: AcceptOpaqueData;
  /** When set, a payment profile is added to this EXISTING CIM customer. */
  customerProfileId?: string;
  merchantCustomerId?: string;
  description?: string;
  email?: string;
  /** Overrides the api login id from env when supplied. */
  apiLoginId?: string;
  /**
   * Merchant ACCOUNT id (from `merchantAccountFor`). A card must be vaulted into the
   * SAME account whose Accept.js public keys tokenized it, or the vault fails; this
   * routes the create to that account's credentials.
   */
  merchantLocationId?: string;
};

export type CreateCimProfileResult = {
  created: true;
  mode: 'sandbox' | 'live';
  customerProfileId: string;
  /** Null when the gateway returned a customer id but no payment id (e.g. a bare dup). */
  customerPaymentProfileId: string | null;
  /** True when Authorize.net reported the profile already existed (E00039). */
  duplicate: boolean;
  messages: { code: string; text: string }[];
  raw: unknown;
};

type AuthNetProfileResponse = {
  customerProfileId?: string | number;
  customerPaymentProfileId?: string | number;
  customerPaymentProfileIdList?: string[] | { numericString?: string[] };
  messages?: { resultCode?: string; message?: AuthNetMessage[] };
};

/**
 * Vault an Accept.js opaque token into a CIM customer+payment profile against the
 * Authorize.net SANDBOX.
 *
 * Gated exactly like `submitCharge`: the guard throws synchronously (so
 * `createCimProfile()` with no args is a synchronous `charges_disabled` throw)
 * and no network is touched unless BILLING_CHARGES_ENABLED is on and the mode is
 * sandbox. Live mode still throws through `authorizeMode`. A raw card number in
 * the input is refused. The only endpoint reached is the sandbox one.
 *
 * On success returns `{ customerProfileId, customerPaymentProfileId }`. A
 * duplicate (resultCode Error, code E00039) is treated as success and returns the
 * existing customer profile id. Any other decline/error throws a `CrmError`
 * carrying the gateway code in `details.gatewayCode`, exactly like `postCharge`.
 */
export function createCimProfile(
  env?: SubmitChargeEnv,
  input?: CreateCimProfileInput,
  deps: SubmitChargeDeps = {},
): Promise<CreateCimProfileResult> {
  // Synchronous gate — default off means no network and a sync throw.
  // Live vaulting uses the same three flags as a live charge. Vaulting never charges.
  if (!env || env.BILLING_CHARGES_ENABLED !== '1') {
    throw new CrmError(403, 'charges_disabled', 'This backbone never stores a card.');
  }
  const gateway = resolveChargeGateway(env);
  if (!input) {
    throw new CrmError(400, 'profile_input_required', 'A profile needs an Accept.js token.');
  }
  // A raw PAN never reaches the processor layer; only the opaque token may cross.
  if (findCardPayload(input)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  }
  const dataDescriptor = String(input.opaqueData?.dataDescriptor || '');
  const dataValue = String(input.opaqueData?.dataValue || '');
  if (!dataDescriptor || dataValue.length < 8) {
    throw new CrmError(400, 'bad_token', 'An Accept.js token is required.');
  }
  const creds = merchantCredentials(env, input.merchantLocationId);
  const apiLoginId = (input.apiLoginId || creds.apiLoginId || '').trim();
  const transactionKey = creds.transactionKey;
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'apiLoginId and transactionKey are required to store a card.');
  }
  const existing = input.customerProfileId ? String(input.customerProfileId) : '';
  if (existing && !/^\d{1,20}$/.test(existing)) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id must be numeric.');
  }
  const opaqueData: AcceptOpaqueData = { dataDescriptor, dataValue };
  const request = existing
    ? buildCreateCustomerPaymentProfileRequest({ apiLoginId, transactionKey, customerProfileId: existing, opaqueData })
    : buildCreateCustomerProfileRequest({
        apiLoginId,
        transactionKey,
        opaqueData,
        merchantCustomerId: input.merchantCustomerId,
        description: input.description,
        email: input.email,
      });
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to store the profile.');
  }
  return postCreateProfile(doFetch, request, existing, gateway);
}

function firstPaymentProfileId(list: AuthNetProfileResponse['customerPaymentProfileIdList']): string {
  if (!list) return '';
  if (Array.isArray(list)) return list[0] != null ? String(list[0]) : '';
  const nested = list.numericString;
  return Array.isArray(nested) && nested[0] != null ? String(nested[0]) : '';
}

async function postCreateProfile(
  doFetch: typeof fetch,
  request: unknown,
  existingCustomerProfileId: string,
  gateway: GatewayTarget,
): Promise<CreateCimProfileResult> {
  let res: Response;
  try {
    res = await doFetch(gateway.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
  } catch (err) {
    throw new CrmError(502, 'gateway_unreachable', `Could not reach Authorize.net (${gateway.mode}).`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const text = await res.text();
  if (!res.ok) {
    throw new CrmError(502, 'gateway_http_error', `Authorize.net ${gateway.mode} returned HTTP ${res.status}.`, {
      httpStatus: res.status,
    });
  }
  let parsed: AuthNetProfileResponse;
  try {
    parsed = parseAuthNetJson(text) as AuthNetProfileResponse;
  } catch {
    throw new CrmError(502, 'gateway_bad_response', `Authorize.net ${gateway.mode} returned an unparseable response.`);
  }
  const resultCode = parsed.messages?.resultCode || '';
  const messages: { code: string; text: string }[] = (parsed.messages?.message || []).map(m => ({
    code: String(m.code ?? ''),
    text: String(m.text ?? m.description ?? ''),
  }));

  if (resultCode === 'Ok') {
    const customerProfileId = String(parsed.customerProfileId ?? existingCustomerProfileId ?? '');
    const paymentId = parsed.customerPaymentProfileId != null
      ? String(parsed.customerPaymentProfileId)
      : firstPaymentProfileId(parsed.customerPaymentProfileIdList);
    return {
      created: true,
      mode: gateway.mode,
      customerProfileId,
      customerPaymentProfileId: paymentId || null,
      duplicate: false,
      messages,
      raw: parsed,
    };
  }

  const top = parsed.messages?.message?.[0];
  const gatewayCode = String(top?.code || 'unknown');
  const gatewayText = String(top?.text || top?.description || 'The profile could not be stored.');

  // A duplicate is expected on re-save: return the existing customer profile id.
  if (gatewayCode === 'E00039') {
    const fromText = gatewayText.match(/\bID\s+(\d{3,})/i)?.[1] || gatewayText.match(/(\d{5,})/)?.[1] || '';
    const customerProfileId = existingCustomerProfileId
      || (parsed.customerProfileId != null ? String(parsed.customerProfileId) : '')
      || fromText;
    // For a customer we named, the number in the text is the payment method's, not the customer's.
    const paymentId = parsed.customerPaymentProfileId != null
      ? String(parsed.customerPaymentProfileId)
      : firstPaymentProfileId(parsed.customerPaymentProfileIdList) || (existingCustomerProfileId && fromText !== existingCustomerProfileId ? fromText : '');
    return {
      created: true,
      mode: gateway.mode,
      customerProfileId,
      customerPaymentProfileId: paymentId || null,
      duplicate: true,
      messages,
      raw: parsed,
    };
  }

  throw new CrmError(
    402,
    'profile_create_error',
    gatewayText,
    { gatewayCode, gatewayText, resultCode: resultCode || null },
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

// ---------------------------------------------------------------------------
// Real sandbox read: getCustomerProfile against the Authorize.net SANDBOX.
//
// READ-ONLY. This path never charges and never returns or logs a full card or
// account number. Authorize.net returns the instrument already masked
// (e.g. `XXXX1111`); only the trailing 4 digits are kept. The expiration is
// masked as `XXXX` unless the merchant has the unmasking permission, so a real
// month/year is surfaced only when the gateway actually returns one.
// ---------------------------------------------------------------------------

export type ProfileReadEnv = AuthNetEnv & {
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
  BILLING_CHARGES_ENABLED?: string;
  [key: `AUTHORIZENET_API_LOGIN_ID__${string}`]: string | undefined;
  [key: `AUTHORIZENET_TRANSACTION_KEY__${string}`]: string | undefined;
};

export type FetchCustomerProfileInput = {
  customerProfileId: string;
  /** Overrides the api login id from env when supplied (e.g. a per-merchant login). */
  apiLoginId?: string;
  /** Merchant ACCOUNT id so a six-account read uses that account's credentials. */
  merchantLocationId?: string;
  showExpiry?: boolean;
};

/** A member's stored payment method, masked to what is safe to show. */
export type MaskedPaymentMethod = {
  customerPaymentProfileId: string;
  type: CimMethodType;
  /** Card network (Visa, Mastercard, …) or bank account type (checking/savings). Null when unknown. */
  brand: string | null;
  /** Last 4 digits only, never the full number. Null when the gateway did not return a masked number. */
  last4: string | null;
  /** Expiry month 1–12, or null when the gateway masks it (the common case). */
  expMonth: number | null;
  /** Expiry year, or null when the gateway masks it. */
  expYear: number | null;
  isDefault: boolean;
};

export type CustomerProfileView = {
  mode: 'sandbox' | 'live';
  source: 'gateway';
  customerProfileId: string;
  merchantCustomerId: string | null;
  paymentMethods: MaskedPaymentMethod[];
};

/**
 * Is a real sandbox profile read configured? True only when the mode is sandbox
 * (live throws in `authorizeMode`), live is not acknowledged, and both sandbox
 * credentials are present. A read needs no BILLING_CHARGES_ENABLED flag — that
 * gate is for charging, and this path never charges. When this is false the
 * caller falls back to the stored `payment_profiles` columns with no network.
 */
export function profileReadConfigured(env?: ProfileReadEnv): boolean {
  if (!env) return false;
  try {
    authorizeMode(env);
  } catch {
    return false;
  }
  if (env.AUTHORIZENET_LIVE === '1') return false;
  return !!((env.AUTHORIZENET_API_LOGIN_ID || '').trim() && (env.AUTHORIZENET_TRANSACTION_KEY || '').trim());
}

/** Where a read may go. It needs no charge flag, but live needs both live settings. */
export function resolveReadGateway(env: ProfileReadEnv): GatewayTarget {
  if ((env.AUTHORIZENET_MODE || 'sandbox').toLowerCase() === 'live') {
    if (env.AUTHORIZENET_LIVE !== '1') {
      throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off. AUTHORIZENET_LIVE=1 is required with AUTHORIZENET_MODE=live.');
    }
    return { mode: 'live', endpoint: AUTHNET_LIVE_ENDPOINT };
  }
  authorizeMode(env);
  if (env.AUTHORIZENET_LIVE === '1') {
    throw new CrmError(403, 'live_disabled', 'Live Authorize.net is off.');
  }
  return { mode: 'sandbox', endpoint: AUTHNET_SANDBOX_ENDPOINT };
}

/**
 * The public key the browser needs to turn a card into a token (Accept.js). Asked
 * of Authorize.net with the school's own credentials, so nobody has to copy it by
 * hand and a key replaced there keeps working here. Read only. `clientKey` is empty
 * when the account has no key yet. The transaction key never leaves the request.
 */
export async function fetchPublicClientKey(
  env: ProfileReadEnv,
  merchantLocationId: string,
  deps: SubmitChargeDeps = {},
): Promise<{ apiLoginId: string; clientKey: string; mode: 'sandbox' | 'live' }> {
  const gateway = resolveReadGateway(env);
  const { apiLoginId, transactionKey } = merchantCredentials(env as SubmitChargeEnv, merchantLocationId);
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'This school has no Authorize.net credentials.');
  }
  const parsed = await postAuthNet(deps.fetch || globalThis.fetch, gateway, {
    getMerchantDetailsRequest: { merchantAuthentication: { name: apiLoginId, transactionKey } },
  }, 'merchant details') as AuthNetResponse & { publicClientKey?: string };
  if (parsed.messages?.resultCode !== 'Ok') {
    const gatewayCode = String(parsed.messages?.message?.[0]?.code || 'unknown');
    throw new CrmError(502, 'merchant_details_error', 'Authorize.net refused the request.', { gatewayCode });
  }
  return { apiLoginId, clientKey: String(parsed.publicClientKey || '').trim(), mode: gateway.mode };
}

type AuthNetCreditCard = { cardNumber?: string; expirationDate?: string; cardType?: string };
type AuthNetBankAccount = { accountType?: string; accountNumber?: string; routingNumber?: string; nameOnAccount?: string };
type AuthNetPaymentProfile = {
  customerPaymentProfileId?: string | number;
  defaultPaymentProfile?: boolean;
  payment?: { creditCard?: AuthNetCreditCard; bankAccount?: AuthNetBankAccount };
};
type AuthNetGetProfileResponse = {
  profile?: {
    customerProfileId?: string | number;
    merchantCustomerId?: string;
    email?: string;
    // Authorize.net returns a single object when there is exactly one profile.
    paymentProfiles?: AuthNetPaymentProfile[] | AuthNetPaymentProfile;
  };
  messages?: { resultCode?: string; message?: AuthNetMessage[] };
};

/** Trailing 4 digits of a masked instrument (`XXXX1111` → `1111`). Never a full number. */
function lastFourOf(masked: string | undefined): string | null {
  const digits = String(masked ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/**
 * getCustomerProfile masks the expiration as `XXXX` unless the merchant has the
 * unmasking permission. A real value comes back as `YYYY-MM`; anything else
 * (including `XXXX`) yields nulls so we never display a guessed expiry.
 */
function parseMaskedExpiration(exp: string | undefined): { month: number | null; year: number | null } {
  const m = String(exp ?? '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return { month: null, year: null };
  const year = Number(m[1]);
  const month = Number(m[2]);
  return { month: month >= 1 && month <= 12 ? month : null, year: year > 0 ? year : null };
}

function maskGatewayProfile(p: AuthNetPaymentProfile): MaskedPaymentMethod {
  const id = p.customerPaymentProfileId != null ? String(p.customerPaymentProfileId) : '';
  const card = p.payment?.creditCard;
  const bank = p.payment?.bankAccount;
  if (bank && !card) {
    return {
      customerPaymentProfileId: id,
      type: 'bank',
      brand: bank.accountType ? String(bank.accountType) : null,
      last4: lastFourOf(bank.accountNumber),
      expMonth: null,
      expYear: null,
      isDefault: p.defaultPaymentProfile === true,
    };
  }
  const exp = parseMaskedExpiration(card?.expirationDate);
  return {
    customerPaymentProfileId: id,
    type: 'card',
    brand: card?.cardType ? String(card.cardType) : null,
    last4: lastFourOf(card?.cardNumber),
    expMonth: exp.month,
    expYear: exp.year,
    isDefault: p.defaultPaymentProfile === true,
  };
}

/**
 * Read a member's stored CIM profile from the Authorize.net SANDBOX and return a
 * MASKED view of the payment methods on file.
 *
 * Gated like the charge submitters, minus the charge flag (this never charges):
 * no env → `profile_read_disabled`; live mode throws through `authorizeMode`;
 * missing sandbox credentials → `gateway_credentials_missing` (before any
 * network). The only endpoint reached is the sandbox one, and the real
 * transaction key is placed only into the actual POST body.
 *
 * A gateway error (e.g. `E00040` profile-not-found) becomes a `CrmError`
 * carrying the gateway code in `details.gatewayCode`, exactly like `postCharge`.
 */
export function fetchCustomerProfile(
  env?: ProfileReadEnv,
  input?: FetchCustomerProfileInput,
  deps: SubmitChargeDeps = {},
): Promise<CustomerProfileView> {
  // Synchronous read gate — no env means no network and a sync throw.
  // A read never charges. Live reads need AUTHORIZENET_MODE=live and AUTHORIZENET_LIVE=1.
  if (!env) {
    throw new CrmError(403, 'profile_read_disabled', 'A profile read needs a sandbox configuration.');
  }
  const gateway = resolveReadGateway(env);
  if (!input) {
    throw new CrmError(400, 'profile_input_required', 'A customer profile id is required to read a card on file.');
  }
  const creds = merchantCredentials(env as SubmitChargeEnv, input.merchantLocationId);
  const apiLoginId = (input.apiLoginId || creds.apiLoginId || env.AUTHORIZENET_API_LOGIN_ID || '').trim();
  const transactionKey = (creds.transactionKey || env.AUTHORIZENET_TRANSACTION_KEY || '').trim();
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'apiLoginId and transactionKey are required to read a profile.');
  }
  const customerProfileId = String(input.customerProfileId || '');
  if (!/^\d{1,20}$/.test(customerProfileId)) {
    throw new CrmError(400, 'profile_required', 'An existing CIM profile id is required.');
  }
  const request = buildGetCustomerProfileRequest({ apiLoginId, transactionKey, customerProfileId, showExpiry: input.showExpiry });
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) {
    throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to read the profile.');
  }
  return postGetProfile(doFetch, request, gateway);
}

async function postGetProfile(doFetch: typeof fetch, request: unknown, gateway: GatewayTarget): Promise<CustomerProfileView> {
  let res: Response;
  try {
    res = await doFetch(gateway.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
  } catch (err) {
    throw new CrmError(502, 'gateway_unreachable', `Could not reach Authorize.net (${gateway.mode}).`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const text = await res.text();
  if (!res.ok) {
    throw new CrmError(502, 'gateway_http_error', `Authorize.net ${gateway.mode} returned HTTP ${res.status}.`, {
      httpStatus: res.status,
    });
  }
  let parsed: AuthNetGetProfileResponse;
  try {
    parsed = parseAuthNetJson(text) as AuthNetGetProfileResponse;
  } catch {
    throw new CrmError(502, 'gateway_bad_response', `Authorize.net ${gateway.mode} returned an unparseable response.`);
  }
  const resultCode = parsed.messages?.resultCode || '';
  if (resultCode !== 'Ok') {
    const top = parsed.messages?.message?.[0];
    const gatewayCode = String(top?.code || 'unknown');
    const gatewayText = String(top?.text || top?.description || 'The profile could not be read.');
    // E00040 = "The record cannot be found" (no such customer profile).
    const status = gatewayCode === 'E00040' ? 404 : 402;
    throw new CrmError(status, 'profile_read_error', gatewayText, { gatewayCode, gatewayText, resultCode: resultCode || null });
  }
  const profile = parsed.profile || {};
  const rawProfiles = profile.paymentProfiles;
  const list: AuthNetPaymentProfile[] = Array.isArray(rawProfiles)
    ? rawProfiles
    : rawProfiles
      ? [rawProfiles]
      : [];
  return {
    mode: gateway.mode,
    source: 'gateway',
    customerProfileId: profile.customerProfileId != null ? String(profile.customerProfileId) : '',
    merchantCustomerId: profile.merchantCustomerId != null ? String(profile.merchantCustomerId) : null,
    paymentMethods: list.map(maskGatewayProfile),
  };
}

/** A stored `payment_profiles` row, the columns a masked view needs. */
export type StoredProfileRow = {
  customer_profile_id?: string | null;
  payment_profile_id?: string | null;
  brand?: string | null;
  last4?: string | null;
  method_type?: string | null;
  exp_month?: number | string | null;
  exp_year?: number | string | null;
  is_default?: boolean | null;
};

/**
 * Map a stored `payment_profiles` row to the same masked shape as a gateway read,
 * for the graceful no-network fallback. last4 is four digits when stored; a full
 * card or bank number is never kept.
 */
export function maskStoredProfile(row: StoredProfileRow): MaskedPaymentMethod {
  const month = row.exp_month != null && row.exp_month !== '' ? Number(row.exp_month) : null;
  const year = row.exp_year != null && row.exp_year !== '' ? Number(row.exp_year) : null;
  const type: CimMethodType = row.method_type === 'bank' ? 'bank' : 'card';
  const last4 = row.last4 && /^[0-9]{4}$/.test(String(row.last4)) ? String(row.last4) : null;
  return {
    customerPaymentProfileId: row.payment_profile_id != null ? String(row.payment_profile_id) : '',
    type,
    brand: row.brand ? String(row.brand) : null,
    last4,
    expMonth: month != null && month >= 1 && month <= 12 ? month : null,
    expYear: year != null && year > 0 ? year : null,
    isDefault: row.is_default === true,
  };
}
