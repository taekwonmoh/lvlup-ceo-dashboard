/**
 * Whether a school can charge on its own Authorize.net account.
 *
 * Tuition is never charged on the shared login, or on one that is also another school's:
 * the money would go to the wrong account. The two secrets of a school are
 * AUTHORIZENET_API_LOGIN_ID__<ACCOUNT> and AUTHORIZENET_TRANSACTION_KEY__<ACCOUNT>.
 */
import { hasOwnMerchantLogin, merchantCredentials, type SubmitChargeEnv } from './authorize.ts';
import { MERCHANT_ACCOUNTS } from './billing.ts';

export function chargesOnOwnLogin(env: SubmitChargeEnv, merchantLocationId: string): boolean {
  if (!hasOwnMerchantLogin(env, merchantLocationId)) return false;
  const mine = merchantCredentials(env, merchantLocationId).apiLoginId;
  return !MERCHANT_ACCOUNTS.some(other => other !== merchantLocationId && hasOwnMerchantLogin(env, other) && merchantCredentials(env, other).apiLoginId === mine);
}
