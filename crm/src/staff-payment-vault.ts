/**
 * Shared Accept.js → CIM vault for staff "add a payment method" and the public
 * card-update link. The browser tokenizes; this module never accepts a card
 * number, CVV, or bank account number. Nothing here charges.
 */
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { merchantAccountFor } from './billing.ts';
import { merchantCredentials, fetchCustomerProfile, fetchPublicClientKey, type SubmitChargeDeps } from './authorize.ts';
import { attemptCreateProfile, type ChargeEnv } from './charge-gate.ts';
import { storeVaultedProfile, type Queryable } from './payment-link.ts';
import { rethrowDb, type Sql } from './query.ts';

export type OpaqueData = { dataDescriptor?: string; dataValue?: string };

export type VaultEnv = ChargeEnv & {
  AUTHORIZENET_LIVE?: string;
};

export type AcceptPublicConfig = {
  school: string;
  merchantLocationId: string;
  apiLoginId: string;
  clientKey: string;
  environment: 'sandbox' | 'live';
  clientKeyConfigured: boolean;
  message: string | null;
};

export function readOpaqueData(body: Record<string, unknown>): { dataDescriptor: string; dataValue: string } {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  }
  const opaque = body.opaqueData && typeof body.opaqueData === 'object'
    ? body.opaqueData as OpaqueData
    : { dataDescriptor: String(body.dataDescriptor || ''), dataValue: String(body.dataValue || '') };
  const dataDescriptor = String(opaque.dataDescriptor || '').trim();
  const dataValue = String(opaque.dataValue || '').trim();
  if (!dataDescriptor || dataValue.length < 8) {
    throw new CrmError(400, 'bad_token', 'An Accept.js token is required.');
  }
  return { dataDescriptor, dataValue };
}

export function acceptEnvironment(env: VaultEnv | undefined): 'sandbox' | 'live' {
  return (env?.AUTHORIZENET_MODE || 'sandbox').toLowerCase() === 'live' ? 'live' : 'sandbox';
}

/**
 * What the browser needs to tokenize a card for this school. A key saved on
 * merchant_accounts wins. Otherwise Authorize.net is asked for the account's key.
 */
export async function loadAcceptPublicConfig(
  pool: Sql,
  env: VaultEnv | undefined,
  school: string,
  gatewayDeps?: SubmitChargeDeps,
): Promise<AcceptPublicConfig> {
  let merchantLocationId = '';
  try {
    merchantLocationId = merchantAccountFor(school).merchantLocationId;
  } catch {
    throw new CrmError(400, 'bad_location', 'No merchant account for that school.');
  }
  let apiLoginId = '';
  let clientKey = '';
  let environment: 'sandbox' | 'live' = acceptEnvironment(env);
  try {
    const row = (await pool.query(
      `select api_login_id, client_key, environment from merchant_accounts where location_id = $1`,
      [merchantLocationId],
    )).rows[0] as { api_login_id?: string | null; client_key?: string | null; environment?: string | null } | undefined;
    apiLoginId = String(row?.api_login_id || '').trim();
    clientKey = String(row?.client_key || '').trim();
    if (row?.environment === 'live' || row?.environment === 'sandbox') environment = row.environment;
  } catch (err) {
    rethrowDb(err);
  }
  if (!apiLoginId) {
    apiLoginId = merchantCredentials(env || {}, merchantLocationId).apiLoginId;
  }
  let message = 'This school cannot take a card here yet. Its Authorize.net credentials are not set up.';
  if (!clientKey && merchantCredentials(env || {}, merchantLocationId).transactionKey) {
    try {
      const found = await fetchPublicClientKey(env || {}, merchantLocationId, gatewayDeps);
      // The key, the login, and the browser script all have to belong to one account.
      ({ clientKey, apiLoginId, mode: environment } = found);
      message = 'Authorize.net has no public client key for this school yet. An Authorize.net administrator can create one under Account, Settings, Security Settings, General Security Settings, Manage Public Client Key. Then open this again.';
    } catch (err) {
      const code = err instanceof CrmError ? String((err.details as { gatewayCode?: string } | undefined)?.gatewayCode || err.code) : 'unknown';
      console.warn('public client key lookup failed', merchantLocationId, code);
      message = `Authorize.net did not give us this school’s card form (${code}). Close this and try again.`;
    }
  }
  const clientKeyConfigured = clientKey.length > 0 && apiLoginId.length > 0;
  return {
    school,
    merchantLocationId,
    apiLoginId,
    clientKey,
    environment,
    clientKeyConfigured,
    message: clientKeyConfigured ? null : message,
  };
}

export type VaultMember = {
  id: string;
  family_id: string;
  location_id: string;
  email?: string | null;
};

export async function vaultMemberPaymentMethod(input: {
  pool: Sql;
  env: VaultEnv;
  member: VaultMember;
  body: Record<string, unknown>;
  methodType: 'card' | 'bank';
  setAsDefault: boolean;
  description: string;
  vault?: typeof attemptCreateProfile;
  fetchProfile?: typeof fetchCustomerProfile;
  gatewayDeps?: SubmitChargeDeps;
}): Promise<{
  profileId: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  methodType: 'card' | 'bank';
  isDefault: boolean;
}> {
  const opaque = readOpaqueData(input.body);
  if (input.env.BILLING_CHARGES_ENABLED !== '1') {
    throw new CrmError(403, 'charges_disabled', 'Saving a payment method needs billing vaulting to be on.');
  }
  let merchantLocationId: string;
  try {
    merchantLocationId = merchantAccountFor(input.member.location_id).merchantLocationId;
  } catch {
    throw new CrmError(400, 'bad_location', 'No merchant account for that school.');
  }
  const familyId = String(input.member.family_id || '');
  if (!familyId) throw new CrmError(409, 'no_family', 'This member cannot store a payment method yet.');

  let existingCustomer = '';
  try {
    const existing = (await input.pool.query(
      `select customer_profile_id from payment_profiles
        where family_id = $1 and location_id = $2
        order by is_default desc nulls last limit 1`,
      [familyId, merchantLocationId],
    )).rows[0] as { customer_profile_id?: string } | undefined;
    existingCustomer = existing?.customer_profile_id ? String(existing.customer_profile_id) : '';
  } catch (err) {
    rethrowDb(err);
  }

  const vault = input.vault || attemptCreateProfile;
  const save = (customerProfileId?: string) => vault(input.env, {
    opaqueData: opaque,
    customerProfileId,
    locationId: input.member.location_id,
    merchantLocationId,
    // Authorize.net calls two customers with the same description and email duplicates,
    // so the family id keeps one family from colliding with another.
    description: `${input.description} ${familyId}`,
    email: input.member.email || undefined,
  }, input.gatewayDeps);
  let result = await save(existingCustomer || undefined);
  // This family is still on file there, for example after a card was removed here.
  // Add the card to that customer.
  if (!existingCustomer && result.duplicate && result.customerProfileId && !result.customerPaymentProfileId) {
    result = await save(result.customerProfileId);
  }

  if (!result.customerProfileId || !result.customerPaymentProfileId) {
    throw new CrmError(502, 'no_profile', 'The processor did not return a payment profile.');
  }

  let brand: string | null = input.methodType === 'bank' ? 'bank' : null;
  let last4: string | null = null;
  let expMonth: number | null = null;
  let expYear: number | null = null;
  let methodType: 'card' | 'bank' = input.methodType;
  try {
    const read = input.fetchProfile || fetchCustomerProfile;
    const view = await read(input.env, {
      customerProfileId: result.customerProfileId,
      merchantLocationId,
    }, input.gatewayDeps);
    const match = view.paymentMethods.find(m => m.customerPaymentProfileId === result.customerPaymentProfileId)
      || view.paymentMethods[view.paymentMethods.length - 1];
    if (match) {
      brand = match.brand;
      last4 = match.last4;
      expMonth = match.expMonth;
      expYear = match.expYear;
      methodType = match.type;
    }
  } catch {
    // Masked metadata is optional. The CIM ids are what billing charges.
  }

  await storeVaultedProfile(input.pool as unknown as Queryable, {
    merchantLocationId,
    familyId,
    customerProfileId: result.customerProfileId,
    paymentProfileId: result.customerPaymentProfileId,
    methodType,
    expMonth,
    expYear,
    isDefault: input.setAsDefault,
    brand,
    last4,
    environment: result.mode,
  });

  let profileId = '';
  try {
    const saved = (await input.pool.query(
      `select id from payment_profiles
        where location_id = $1 and customer_profile_id = $2 and payment_profile_id = $3`,
      [merchantLocationId, result.customerProfileId, result.customerPaymentProfileId],
    )).rows[0] as { id?: string } | undefined;
    profileId = saved?.id ? String(saved.id) : '';
    if (profileId) {
      await input.pool.query(
        `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
         values ($1, $2, $3, $4)
         on conflict (profile_id, family_id, location_id) do nothing`,
        [profileId, familyId, input.member.location_id, merchantLocationId],
      );
    }
  } catch (err) {
    rethrowDb(err);
  }

  return {
    profileId,
    brand,
    last4,
    expMonth,
    expYear,
    methodType,
    isDefault: input.setAsDefault,
  };
}

const READ_DETAILS_MS = 4000;

/**
 * Fill in the brand and last four for saved methods that came from the GymDesk import
 * without them, so staff can see which card they are about to charge.
 *
 * Reads the masked customer record from Authorize.net and stores four digits at most. It
 * never charges, never changes which method is the default, and never overwrites a detail
 * already stored. If Authorize.net is slow or refuses, the list simply stays as it was.
 * Returns true when something was stored.
 */
export async function fillMissingCardDetails(input: {
  pool: Sql;
  env: VaultEnv;
  profileIds: string[];
  fetchProfile?: typeof fetchCustomerProfile;
  gatewayDeps?: SubmitChargeDeps;
}): Promise<boolean> {
  if (!input.profileIds.length) return false;
  const rows = (await input.pool.query(
    `select id, location_id, customer_profile_id, payment_profile_id from payment_profiles
      where id = any($1::uuid[]) and last4 is null
        and customer_profile_id is not null and payment_profile_id is not null`,
    [input.profileIds],
  )).rows as Record<string, unknown>[];
  const customers = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const key = `${row.location_id}|${row.customer_profile_id}`;
    customers.set(key, [...(customers.get(key) || []), row]);
  }
  const read = input.fetchProfile || fetchCustomerProfile;
  const stored = await Promise.all([...customers.values()].slice(0, 5).map(async group => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const view = await Promise.race([
        read(input.env, {
          customerProfileId: String(group[0].customer_profile_id),
          merchantLocationId: String(group[0].location_id),
        }, input.gatewayDeps),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('slow')), READ_DETAILS_MS); }),
      ]);
      let any = false;
      for (const row of group) {
        const match = view.paymentMethods.find(m => m.customerPaymentProfileId === String(row.payment_profile_id));
        if (!match || !/^\d{4}$/.test(match.last4 || '')) continue;
        await input.pool.query(
          `update payment_profiles
              set last4 = $2, brand = coalesce(brand, $3),
                  exp_month = coalesce(exp_month, $4), exp_year = coalesce(exp_year, $5)
            where id = $1 and last4 is null`,
          [row.id, match.last4, match.brand, match.expMonth, match.expYear],
        );
        any = true;
      }
      return any;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }));
  return stored.includes(true);
}
