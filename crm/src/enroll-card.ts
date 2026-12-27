/**
 * Keep the card of an online enrollment for the next bill, after its first payment was approved.
 *
 * The enrollment charges the one-time Accept.js token first. Only when Authorize.net approved it
 * is the card stored, from that same transaction (createCustomerProfileFromTransactionRequest).
 * A declined or refused card is therefore never stored, and a token that is only being tried
 * leaves nothing behind.
 *
 * Same gate as a charge: off unless BILLING_CHARGES_ENABLED is on, the sandbox host unless the
 * live mode is fully armed. No card number is sent or received here, only the transaction's id.
 * Used by the online enrollment only. The daily billing run does not call this.
 */
import { merchantCredentials, postAuthNet, resolveChargeGateway, type SubmitChargeDeps, type SubmitChargeEnv } from './authorize.ts';
import { CrmError } from './errors.ts';

export type CardFromPaymentInput = {
  transactionId: string;
  /** The Authorize.net account the payment was taken on. */
  merchantLocationId: string;
  merchantCustomerId?: string;
  description?: string;
  email?: string;
};

export type CardFromPayment = { customerProfileId: string; paymentProfileId: string; mode: 'sandbox' | 'live' };

/** The transaction key defaults to a placeholder, so a logged or previewed request never carries the real one. */
export function buildProfileFromTransactionRequest(input: CardFromPaymentInput & { apiLoginId: string; transactionKey?: string }) {
  // Authorize.net reads these in order and refuses a request that has them out of order.
  const customer: Record<string, string> = {};
  if (input.merchantCustomerId) customer.merchantCustomerId = input.merchantCustomerId;
  if (input.description) customer.description = input.description;
  if (input.email) customer.email = input.email;
  return {
    createCustomerProfileFromTransactionRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey ?? '[secret]' },
      transId: input.transactionId,
      ...(Object.keys(customer).length ? { customer } : {}),
    },
  };
}

type ProfileAnswer = {
  customerProfileId?: string | number;
  customerPaymentProfileIdList?: Array<string | number> | { numericString?: Array<string | number> };
  messages?: { resultCode?: string; message?: Array<{ code?: string; text?: string }> };
};

/** Throws when the card was not stored. The payment itself is not touched either way. */
export async function profileFromTransaction(env: SubmitChargeEnv, input: CardFromPaymentInput, deps: SubmitChargeDeps = {}): Promise<CardFromPayment> {
  if (!env || env.BILLING_CHARGES_ENABLED !== '1') throw new CrmError(403, 'charges_disabled', 'This backbone never stores a card.');
  const gateway = resolveChargeGateway(env);
  const transactionId = String(input.transactionId || '');
  if (!/^\d{4,20}$/.test(transactionId)) throw new CrmError(400, 'bad_transaction', 'A card is stored from an approved payment only.');
  const creds = merchantCredentials(env, input.merchantLocationId);
  if (!creds.apiLoginId || !creds.transactionKey) throw new CrmError(500, 'gateway_credentials_missing', 'This school has no card login.');
  const doFetch = deps.fetch || (globalThis.fetch as typeof fetch | undefined);
  if (!doFetch) throw new CrmError(500, 'fetch_unavailable', 'No fetch implementation is available to store the card.');
  const answer = await postAuthNet(doFetch, gateway, buildProfileFromTransactionRequest({ ...input, transactionId, ...creds }), 'payment method') as ProfileAnswer;
  const list = answer.customerPaymentProfileIdList;
  const first = Array.isArray(list) ? list[0] : list?.numericString?.[0];
  const customerProfileId = String(answer.customerProfileId ?? '');
  const paymentProfileId = first == null ? '' : String(first);
  if (answer.messages?.resultCode === 'Ok' && /^\d{1,12}$/.test(customerProfileId) && /^\d{1,12}$/.test(paymentProfileId)) {
    return { customerProfileId, paymentProfileId, mode: gateway.mode };
  }
  const top = answer.messages?.message?.[0];
  throw new CrmError(502, 'card_not_stored', 'The card was not stored.', { gatewayCode: String(top?.code || 'unknown'), resultCode: answer.messages?.resultCode || null });
}
