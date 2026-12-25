/**
 * Read, change, and delete one payment method stored at Authorize.net.
 *
 * None of these can charge. No full card number is ever sent or returned: a card is
 * named by its profile ids and its masked number (`XXXX1111`), which Authorize.net
 * accepts back as "leave the number alone".
 */
import {
  merchantCredentials,
  postAuthNet,
  resolveChargeGateway,
  resolveReadGateway,
  type GatewayTarget,
  type SubmitChargeDeps,
  type SubmitChargeEnv,
} from './authorize.ts';
import { CrmError } from './errors.ts';

export type PaymentProfileRef = {
  merchantLocationId: string;
  customerProfileId: string;
  paymentProfileId: string;
};

const BILL_TO = ['firstName', 'lastName', 'company', 'address', 'city', 'state', 'zip', 'country', 'phoneNumber', 'faxNumber', 'email'] as const;
export type BillTo = Partial<Record<(typeof BILL_TO)[number], string>>;

/** What Authorize.net has stored, kept whole so an update can send it all back. */
export type StoredPaymentProfile = {
  customerType: string | null;
  billTo: BillTo;
  card: { cardNumber: string; expirationDate: string; last4: string } | null;
  driversLicense: { number: string; state: string; dateOfBirth: string } | null;
  taxId: string | null;
  isDefault: boolean | null;
  networkTransId: string | null;
  networkAmount: string | null;
  excludeFromAccountUpdater: boolean | null;
};

function requestParts(env: SubmitChargeEnv, ref: PaymentProfileRef) {
  if (!/^\d{1,20}$/.test(ref.customerProfileId) || !/^\d{1,20}$/.test(ref.paymentProfileId)) {
    throw new CrmError(400, 'profile_required', 'A saved payment method is required.');
  }
  const { apiLoginId, transactionKey } = merchantCredentials(env, ref.merchantLocationId);
  if (!apiLoginId || !transactionKey) {
    throw new CrmError(500, 'gateway_credentials_missing', 'This school has no Authorize.net credentials.');
  }
  return { name: apiLoginId, transactionKey };
}

async function send(gateway: GatewayTarget, request: unknown, deps: SubmitChargeDeps) {
  const parsed = await postAuthNet(deps.fetch || globalThis.fetch, gateway, request, 'payment method') as Record<string, any>;
  const top = parsed.messages?.message?.[0];
  return {
    ok: parsed.messages?.resultCode === 'Ok',
    code: String(top?.code || 'unknown'),
    text: String(top?.text || 'Authorize.net refused the change.'),
    parsed,
  };
}

const text = (value: unknown) => (value == null ? '' : String(value).trim());

export async function getPaymentProfile(env: SubmitChargeEnv, ref: PaymentProfileRef, deps: SubmitChargeDeps = {}): Promise<StoredPaymentProfile> {
  const merchantAuthentication = requestParts(env, ref);
  const res = await send(resolveReadGateway(env), {
    getCustomerPaymentProfileRequest: {
      merchantAuthentication,
      customerProfileId: ref.customerProfileId,
      customerPaymentProfileId: ref.paymentProfileId,
      unmaskExpirationDate: true,
    },
  }, deps);
  if (!res.ok) {
    throw new CrmError(res.code === 'E00040' ? 404 : 502, 'profile_read_error', 'Authorize.net could not find that payment method.', { gatewayCode: res.code });
  }
  const found = res.parsed.paymentProfile || {};
  const billTo: BillTo = {};
  for (const key of BILL_TO) if (text(found.billTo?.[key])) billTo[key] = text(found.billTo[key]);
  const card = found.payment?.creditCard;
  const masked = text(card?.cardNumber);
  const license = found.driversLicense;
  return {
    customerType: text(found.customerType) || null,
    billTo,
    card: /^X{4}\d{4}$/.test(masked) ? { cardNumber: masked, expirationDate: text(card.expirationDate) || 'XXXX', last4: masked.slice(-4) } : null,
    driversLicense: license?.number ? { number: text(license.number), state: text(license.state), dateOfBirth: text(license.dateOfBirth) } : null,
    taxId: text(found.taxId) || null,
    isDefault: typeof found.defaultPaymentProfile === 'boolean' ? found.defaultPaymentProfile : null,
    networkTransId: text(found.originalNetworkTransId) || null,
    networkAmount: text(found.originalAuthAmount) || null,
    excludeFromAccountUpdater: typeof found.excludeFromAccountUpdater === 'boolean' ? found.excludeFromAccountUpdater : null,
  };
}

/**
 * Authorize.net replaces the whole record on an update: anything left out is cleared. So
 * everything it returned goes back, in the order its schema requires.
 */
export function buildUpdatePaymentProfile(stored: StoredPaymentProfile & { card: NonNullable<StoredPaymentProfile['card']> }, paymentProfileId: string) {
  const billTo: Record<string, string> = {};
  for (const key of BILL_TO) if (stored.billTo[key]) billTo[key] = stored.billTo[key];
  return {
    ...(stored.customerType ? { customerType: stored.customerType } : {}),
    ...(Object.keys(billTo).length ? { billTo } : {}),
    payment: { creditCard: { cardNumber: stored.card.cardNumber, expirationDate: stored.card.expirationDate } },
    ...(stored.driversLicense ? { driversLicense: stored.driversLicense } : {}),
    ...(stored.taxId ? { taxId: stored.taxId } : {}),
    ...(stored.isDefault == null ? {} : { defaultPaymentProfile: stored.isDefault }),
    ...(stored.networkTransId ? {
      subsequentAuthInformation: {
        originalNetworkTransId: stored.networkTransId,
        ...(stored.networkAmount ? { originalAuthAmount: stored.networkAmount } : {}),
      },
    } : {}),
    ...(stored.excludeFromAccountUpdater == null ? {} : { excludeFromAccountUpdater: stored.excludeFromAccountUpdater }),
    customerPaymentProfileId: paymentProfileId,
  };
}

/** Change a card's expiry date or billing details. Cards only: a bank account has no expiry date. */
export async function updateCardProfile(
  env: SubmitChargeEnv,
  ref: PaymentProfileRef,
  change: { expMonth: number | null; expYear: number | null; billing: BillTo; expectLast4: string | null },
  deps: SubmitChargeDeps = {},
): Promise<{ last4: string }> {
  const gateway = resolveChargeGateway(env);
  const stored = await getPaymentProfile(env, ref, deps);
  const card = stored.card;
  if (!card) throw new CrmError(409, 'not_a_card', 'Only a card can be changed. Add the bank account again instead.');
  if (change.expectLast4 && change.expectLast4 !== card.last4) {
    throw new CrmError(409, 'card_mismatch', 'Authorize.net has a different card number for this one. Add the card again instead.');
  }
  const expirationDate = change.expMonth && change.expYear
    ? `${change.expYear}-${String(change.expMonth).padStart(2, '0')}`
    : card.expirationDate;
  const paymentProfile = buildUpdatePaymentProfile(
    { ...stored, billTo: { ...stored.billTo, ...change.billing }, card: { ...card, expirationDate } },
    ref.paymentProfileId,
  );
  const res = await send(gateway, {
    updateCustomerPaymentProfileRequest: {
      merchantAuthentication: requestParts(env, ref),
      customerProfileId: ref.customerProfileId,
      paymentProfile,
      validationMode: 'none',
    },
  }, deps);
  if (!res.ok) throw new CrmError(402, 'profile_update_error', res.text, { gatewayCode: res.code });
  return { last4: card.last4 };
}

/** Permanent at Authorize.net. A method that is already gone counts as deleted. */
export async function deletePaymentProfile(env: SubmitChargeEnv, ref: PaymentProfileRef, deps: SubmitChargeDeps = {}): Promise<void> {
  const res = await send(resolveChargeGateway(env), {
    deleteCustomerPaymentProfileRequest: {
      merchantAuthentication: requestParts(env, ref),
      customerProfileId: ref.customerProfileId,
      customerPaymentProfileId: ref.paymentProfileId,
    },
  }, deps);
  if (!res.ok && res.code !== 'E00040') {
    throw new CrmError(502, 'profile_delete_error', res.text, { gatewayCode: res.code });
  }
}
