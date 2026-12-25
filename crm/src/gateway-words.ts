/**
 * What a parent or front-desk person reads when Authorize.net refuses to save or change a
 * payment method. Its own text names fields and schemas, so it only goes to the log.
 */
import { CrmError } from './errors.ts';

const DOWN = 'The card processor is not answering right now. Wait a minute, then check the list before you try again.';
const FORM_EXPIRED = 'The secure form timed out. Enter the details again.';

const BY_CODE: Record<string, string> = {
  E00001: DOWN,
  E00053: DOWN,
  E00040: 'The card processor no longer has this payment method. Add it again.',
  E00042: 'This account already holds as many payment methods as the card processor allows. The school has to clear an old one there first.',
  E00114: FORM_EXPIRED,
  E00115: FORM_EXPIRED,
  E00116: FORM_EXPIRED,
  E00117: FORM_EXPIRED,
};

const BY_ERROR: Record<string, string> = {
  profile_create_error: 'The bank did not accept that. Check the numbers and dates, or use another payment method.',
  profile_update_error: 'The bank did not accept that change. Check the date and address, or add the card again.',
  profile_read_error: DOWN,
  gateway_unreachable: DOWN,
  gateway_http_error: DOWN,
  gateway_bad_response: DOWN,
  gateway_credentials_missing: 'This school cannot save payment methods right now.',
};

/** Same status and code, plain words. Errors that are not from Authorize.net pass through. */
export async function inPlainWords<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (!(err instanceof CrmError) || !Object.hasOwn(BY_ERROR, err.code)) throw err;
    const gatewayCode = String(err.details?.gatewayCode ?? '');
    console.warn('payment method refused', err.code, gatewayCode, err.message);
    throw new CrmError(err.status, err.code, BY_CODE[gatewayCode] || BY_ERROR[err.code], { ...err.details, gatewayText: err.message });
  }
}
