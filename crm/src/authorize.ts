/**
 * Authorize.net request shapes. Sandbox fixtures only.
 * This module never calls the network and never submits a charge.
 */
import { CrmError } from './errors.ts';

export type AuthNetEnv = {
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
};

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
}) {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'amountCents must be a positive integer');
  }
  return {
    createTransactionRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: '[secret]' },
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

export function submitCharge(): never {
  throw new CrmError(403, 'charges_disabled', 'This backbone never submits a charge.');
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
