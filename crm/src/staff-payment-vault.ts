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
import { inPlainWords } from './gateway-words.ts';
import { updateCardProfile } from './authorize-profiles.ts';
import { chicagoToday } from './dates.ts';
import { cardIsExpired, storeVaultedProfile } from './payment-link.ts';
import { readCardEdit } from './payment-method-service.ts';
import { rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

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

/**
 * The date typed on the form, sent next to the token. Banks often send a new card with the same
 * number and a new date. Authorize.net answers that it has that card, keeps the old date, and does
 * not say which date the token held, and a token can be used only once. So the page sends the date.
 */
function typedDate(body: Record<string, unknown>): { expMonth: number; expYear: number } | null {
  if (String(body.expMonth ?? '').trim() === '' && String(body.expYear ?? '').trim() === '') return null;
  const { expMonth, expYear } = readCardEdit({ expMonth: body.expMonth, expYear: body.expYear });
  return expMonth && expYear ? { expMonth, expYear } : null;
}

export type SavedMethod = {
  profileId: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  methodType: 'card' | 'bank';
  isDefault: boolean;
  /** Authorize.net already had it. */
  alreadySaved: boolean;
  /** It had it, and the date typed now is the one it has. */
  dateSaved: boolean;
  /** It had it, and the card has expired by the date it kept. It cannot be charged. */
  stillExpired: boolean;
};

/** What to say about a method that was on file already. Null for a new one. */
export function onFileNote(saved: SavedMethod): string | null {
  if (!saved.alreadySaved) return null;
  if (saved.methodType === 'bank') return 'That bank account was already saved.';
  if (saved.stillExpired) return 'That card was already saved, and it still has its old date, so it cannot be charged. Tap Edit on that card and enter the new date.';
  if (saved.dateSaved) return `That card was already saved. Its date is now ${String(saved.expMonth).padStart(2, '0')}/${String(saved.expYear).slice(-2)}.`;
  return 'That one was already saved, so its old expiry date was kept. Tap Edit if the date has changed.';
}

export async function vaultMemberPaymentMethod(input: {
  pool: SqlPool;
  env: VaultEnv;
  member: VaultMember;
  body: Record<string, unknown>;
  methodType: 'card' | 'bank';
  setAsDefault: boolean;
  description: string;
  /** A link a family opened. It has no place to change a date. */
  byLink?: boolean;
  vault?: typeof attemptCreateProfile;
  fetchProfile?: typeof fetchCustomerProfile;
  gatewayDeps?: SubmitChargeDeps;
  /** One of two payers. They get their own customer at Authorize.net, so neither one's record holds the other's card. */
  owner?: { guardianId: string; email: string | null; assignedBy: string };
}): Promise<SavedMethod> {
  const opaque = readOpaqueData(input.body);
  // Before the token is used, so a date that cannot be right costs nothing.
  const typed = input.methodType === 'card' ? typedDate(input.body) : null;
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
    const existing = (await (input.owner ? input.pool.query(
      `select pp.customer_profile_id from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
        where o.family_id = $1 and pp.location_id = $2 and o.guardian_id = $3 and pp.family_id is null order by o.is_default desc, pp.created_at desc limit 1`,
      [familyId, merchantLocationId, input.owner.guardianId],
    ) : input.pool.query(
      `select customer_profile_id from payment_profiles
        where family_id = $1 and location_id = $2
        order by is_default desc nulls last limit 1`,
      [familyId, merchantLocationId],
    ))).rows[0] as { customer_profile_id?: string } | undefined;
    existingCustomer = existing?.customer_profile_id ? String(existing.customer_profile_id) : '';
  } catch (err) {
    rethrowDb(err);
  }

  const vault = input.vault || attemptCreateProfile;
  const save = (customerProfileId?: string) => inPlainWords(vault(input.env, {
    opaqueData: opaque,
    customerProfileId,
    locationId: input.member.location_id,
    merchantLocationId,
    // Authorize.net calls two customers with the same description and email duplicates,
    // so the family id keeps one family from colliding with another.
    description: `${input.description} ${input.owner?.guardianId || familyId}`,
    email: (input.owner ? input.owner.email : input.member.email) || undefined,
  }, input.gatewayDeps));
  let result = await save(existingCustomer || undefined);
  // This family is still on file there, for example after a card was removed here.
  // Add the card to that customer.
  if (!existingCustomer && result.duplicate && result.customerProfileId && !result.customerPaymentProfileId) {
    result = await save(result.customerProfileId);
  }

  const read = input.fetchProfile || fetchCustomerProfile;
  // Authorize.net does not always say which one it already has. With one of that kind on file, it is that one.
  if (result.duplicate && result.customerProfileId && !result.customerPaymentProfileId) {
    const there = await read(input.env, { customerProfileId: result.customerProfileId, merchantLocationId, showExpiry: true }, input.gatewayDeps).catch(() => null);
    const same = (there?.paymentMethods || []).filter(m => m.type === input.methodType);
    if (same.length !== 1) {
      if (input.methodType === 'bank') throw new CrmError(409, 'already_saved', 'That bank account is already saved.');
      // So the desk is asked the next morning, when their bill still waits for a card. See askAboutExpiredCard.
      await input.pool.query(
        `insert into audit_log (action, entity_type, location_id, detail) values ('payment_method_already_saved', 'payment_profile', $1, $2::jsonb)`,
        [input.member.location_id, JSON.stringify({ familyId })],
      ).catch((err: unknown) => console.error('a card that was already saved was not logged', err instanceof Error ? err.message : 'error'));
      throw new CrmError(409, 'already_saved', input.byLink
        ? 'That card is already saved with its old date. Please contact the front desk to change the date.'
        : 'That card is already saved. If its date has changed, change the date on the saved card.');
    }
    result = { ...result, customerPaymentProfileId: same[0].customerPaymentProfileId };
  }
  if (!result.customerProfileId || !result.customerPaymentProfileId) {
    throw new CrmError(502, 'no_profile', 'The payment method could not be saved. Please try again.');
  }

  let brand: string | null = input.methodType === 'bank' ? 'bank' : null;
  let last4: string | null = null;
  let expMonth: number | null = null;
  let expYear: number | null = null;
  let methodType: 'card' | 'bank' = input.methodType;
  let dateSaved = false;
  if (result.duplicate && typed) {
    try {
      await updateCardProfile(input.env, { merchantLocationId, customerProfileId: result.customerProfileId, paymentProfileId: result.customerPaymentProfileId },
        { ...typed, billing: {}, expectLast4: null }, input.gatewayDeps);
      dateSaved = true;
    } catch (err) {
      // The card keeps its old date, and whoever added it is told so.
      console.warn('card date not changed', err instanceof CrmError ? err.code : 'error');
    }
  }
  try {
    const view = await read(input.env, {
      customerProfileId: result.customerProfileId,
      merchantLocationId,
      showExpiry: true,
    }, input.gatewayDeps);
    const match = view.paymentMethods.find(m => m.customerPaymentProfileId === result.customerPaymentProfileId)
      || (result.duplicate ? undefined : view.paymentMethods[view.paymentMethods.length - 1]);
    if (match) {
      brand = match.brand;
      last4 = match.last4;
      expMonth = match.expMonth;
      expYear = match.expYear;
      methodType = match.type;
      // The answer to the date change can be lost after it worked.
      if (result.duplicate && typed && expMonth === typed.expMonth && expYear === typed.expYear) dateSaved = true;
    }
  } catch {
    // Masked metadata is optional. The CIM ids are what billing charges.
  }

  const customerProfileId = result.customerProfileId;
  const paymentProfileId = result.customerPaymentProfileId;
  if (typed && (dateSaved || (!result.duplicate && expMonth == null))) ({ expMonth, expYear } = typed);
  if (result.duplicate && (expMonth == null || expYear == null)) {
    // Authorize.net could not be read, so the date we have is the one it keeps.
    const known = (await input.pool.query(
      `select exp_month, exp_year from payment_profiles where location_id = $1 and customer_profile_id = $2 and payment_profile_id = $3`,
      [merchantLocationId, customerProfileId, paymentProfileId])).rows[0] as { exp_month?: number | null; exp_year?: number | null } | undefined;
    [expMonth, expYear] = [known?.exp_month ?? null, known?.exp_year ?? null];
  }
  const stillExpired = result.duplicate && methodType === 'card' && cardIsExpired(expMonth, expYear, chicagoToday());
  // A card that cannot be charged never takes the place of one that can.
  const isDefault = input.setAsDefault && !stillExpired;
  const saved = await withTx(input.pool, tx => storeVaultedProfile(tx, {
    merchantLocationId,
    familyId,
    customerProfileId,
    paymentProfileId,
    methodType,
    expMonth,
    expYear,
    isDefault,
    brand,
    last4,
    environment: result.mode,
    ...(input.owner ? { owner: input.owner } : {}),
  }));

  return {
    profileId: saved.id,
    brand,
    last4,
    expMonth,
    expYear,
    methodType,
    isDefault,
    alreadySaved: result.duplicate,
    dateSaved,
    stillExpired,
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
