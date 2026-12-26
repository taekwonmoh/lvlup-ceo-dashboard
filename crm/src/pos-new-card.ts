/**
 * A card typed in at the register, for a student or for someone who is not one.
 *
 * The number goes from the page straight to Authorize.net's own form. Only the token that
 * comes back reaches this server. It can be used once, it is never saved, and it is never
 * written to a log. pos-charge.ts prices the sale, charges it, and saves it exactly as it does
 * for a saved card. Only who pays and with what is decided here.
 *
 * One switch for each school, off until an owner turns it on (locations.desk_new_card_on).
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { hasOwnMerchantLogin, merchantCredentials, type SubmitChargeDeps } from './authorize.ts';
import { merchantAccountFor } from './billing.ts';
import type { CollectEnv } from './billing-collect.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { TUITION_KINDS } from './payments-ledger.ts';
import { savedMethodLabel, type SavedMethod } from './pos-method.ts';
import { isUuid, type SqlPool } from './query.ts';
import { assertRouteAccess } from './staff-access.ts';
import { loadAcceptPublicConfig, readOpaqueData } from './staff-payment-vault.ts';

const refuse = (status: number, code: string, message: string) => new CrmError(status, code, `${message} Nothing was charged.`);

/** Someone who is not a student. The register asks for a name, and an email only for the receipt. */
export type WalkIn = { name: string; email: string | null };

export type NewCard = {
  opaqueData: { dataDescriptor: string; dataValue: string };
  walkIn: WalkIn | null;
  /** What the page said the card ends in, so an unclear charge can be named. Authorize.net's answer replaces it. */
  brand: string | null;
  last4: string | null;
};

const BRANDS = ['Visa', 'Mastercard', 'American Express', 'Discover'];

const checkDigitOk = (digits: string) => [...digits].reverse().reduce((total, digit, at) => {
  const n = at % 2 ? Number(digit) * 2 : Number(digit);
  return total + (n > 9 ? n - 9 : n);
}, 0) % 10 === 0;

/** A card number written into a name or a description, also with a date after it. A phone number is too short to be one. */
function holdsCardNumber(text: string): boolean {
  return [13, 14, 15, 16, 19].some(length => [...text.matchAll(new RegExp(`(?<!\\d)(?=([2-6](?:[ .-]?\\d){${length - 1}})(?!\\d))`, 'g'))]
    .some(found => checkDigitOk(found[1].replace(/\D/g, ''))));
}

/** What the page sent for a new card, or null when this sale is for a saved one. Looks at nothing but the request. */
export function readNewCard(body: Record<string, unknown>): NewCard | null {
  if (body.opaqueData == null) return null;
  const walkIn = body.walkIn && typeof body.walkIn === 'object' ? body.walkIn as Record<string, unknown> : null;
  const lines = Array.isArray(body.lineItems) ? body.lineItems as Array<Record<string, unknown> | null> : [];
  const typed = [walkIn?.name, walkIn?.email, body.promoCode, ...lines.map(line => line?.description)].map(value => String(value ?? ''));
  if (findCardPayload(body) || typed.some(holdsCardNumber)) {
    throw refuse(400, 'card_not_allowed', 'A card number was sent where it does not belong. Type it only into the card form.');
  }
  if (body.paymentMethodId) throw refuse(400, 'one_card', 'Choose the saved card or the new card, not both.');
  const opaqueData = readOpaqueData(body);
  if (opaqueData.dataDescriptor.length > 100 || opaqueData.dataValue.length > 8000) throw refuse(400, 'bad_token', 'The card form gave an answer that does not look right. Type the card again.');
  const memberId = String(body.memberId || '').trim();
  let buyer: WalkIn | null = null;
  if (!memberId) {
    const name = String(walkIn?.name || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    const email = String(walkIn?.email || '').trim().slice(0, 200);
    if (!name) throw refuse(400, 'name_required', 'Type the name of whoever is paying.');
    if (email && !/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(email)) throw refuse(400, 'bad_email', 'That email does not look right. Fix it, or leave it blank.');
    buyer = { name, email: email || null };
  }
  const card = body.card && typeof body.card === 'object' ? body.card as Record<string, unknown> : {};
  return {
    opaqueData, walkIn: buyer,
    brand: BRANDS.find(brand => brand === card.brand) ?? null,
    last4: /^\d{4}$/.test(String(card.last4 ?? '')) ? String(card.last4) : null,
  };
}

/** Read through the whole row, so a database without the column says off. */
export async function newCardOn(db: Queryable, locationId: string): Promise<boolean> {
  const row = (await db.query(`select to_jsonb(l)->>'desk_new_card_on' as is_on from locations l where l.id = $1`, [locationId])).rows[0];
  return row?.is_on === 'true';
}

export async function saveNewCardOn(db: Queryable, locationId: string, on: boolean): Promise<void> {
  await db.query(`update locations set desk_new_card_on = $2 where id = $1`, [locationId, on]);
}

const canSaveCards = (env: Record<string, unknown>, actor: Actor) => {
  if (env.CARD_ON_FILE_ENABLED !== '1') return false;
  try { assertRouteAccess('POST', ['v1', 'payment-methods'], actor); return true; } catch { return false; }
};

/** For the register page: is the choice there, and may this login keep the card for a family. Null when the switch is off. */
export async function newCardForPage(db: Queryable, env: CollectEnv, actor: Actor, locationId: string): Promise<{ on: true; canSave: boolean } | null> {
  if (env.BILLING_CHARGES_ENABLED !== '1' || !hasOwnMerchantLogin(env, merchantAccountFor(locationId).merchantLocationId)) return null;
  return await newCardOn(db, locationId) ? { on: true, canSave: canSaveCards(env as Record<string, unknown>, actor) } : null;
}

/** The public keys the card form needs. Asked for only when somebody chooses New card. */
export async function newCardForm(db: Queryable, env: CollectEnv, locationId: string, deps: SubmitChargeDeps) {
  const config = await loadAcceptPublicConfig(db as unknown as SqlPool, env, locationId, deps);
  // The card form has to belong to the account the charge goes to.
  const ready = config.clientKeyConfigured && config.apiLoginId === merchantCredentials(env, config.merchantLocationId).apiLoginId;
  return {
    ready, environment: config.environment, apiLoginId: ready ? config.apiLoginId : '', clientKey: ready ? config.clientKey : '',
    message: ready ? null : 'A new card cannot be taken at this school right now. Use a saved card, or ask an owner.',
  };
}

/** Who pays with this card, in the same shape as a saved method. Every check here comes before the charge. */
export async function newCardMethod(db: Queryable, env: CollectEnv, actor: Actor, card: NewCard, sale: {
  memberId: string; locationId: string; lines: Array<{ category: string }>;
}): Promise<SavedMethod> {
  if (!canSeeLocation(actor, sale.locationId)) throw refuse(403, 'forbidden', 'That school is outside your schools.');
  const merchantLocationId = merchantAccountFor(sale.locationId).merchantLocationId;
  if (!(await newCardOn(db, sale.locationId)) || !hasOwnMerchantLogin(env, merchantLocationId)) {
    throw refuse(409, 'new_card_off', 'New cards are not taken at the register at this school. Use a saved card, or ask an owner.');
  }
  let familyId: string | null = null;
  if (sale.memberId) {
    const member = isUuid(sale.memberId) ? (await db.query(`select location_id, family_id from members where id = $1`, [sale.memberId])).rows[0] : null;
    if (!member || !canSeeLocation(actor, String(member.location_id || ''))) throw refuse(404, 'member_not_found', 'That member is not in this CRM.');
    familyId = member.family_id == null ? null : String(member.family_id);
  } else if (sale.lines.some(line => TUITION_KINDS.includes(line.category))) {
    throw refuse(400, 'student_needed', 'Choose the student this tuition is for.');
  }
  return {
    id: '', customerProfileId: '', paymentProfileId: '', method: 'card', brand: card.brand, last4: card.last4,
    label: savedMethodLabel(card.brand, card.last4, 'card'), merchantLocationId, familyId,
  };
}

/** Who bought it, kept on the payment. A walk-in has no profile to say so. */
export const walkInNote = (walkIn: WalkIn) => `Walk-in: ${walkIn.name}${walkIn.email ? ` (${walkIn.email})` : ''}`;

/** The bank did not say no: a number, date, or code was typed wrong, or the form timed out. The page keeps what was typed. */
export const canRetype = (code: string | null | undefined) => ['6', '7', '44', '45', '65', '78', 'E00114'].includes(String(code || ''));

/** Why the card was not charged, for somebody standing at the counter. Authorize.net's own text is for merchants. */
export function declineWords(label: string, method: 'card' | 'bank', result: { failureCode?: string | null; failureMessage?: string | null }): string {
  const again = method === 'card' ? 'Try another card.' : 'Try another way to pay.';
  const code = String(result.failureCode || '');
  if (['2', '3', '4'].includes(code)) return `The bank did not approve ${label}. Nothing was charged. ${again}`;
  const reason: Record<string, string> = {
    6: 'The card number is not right. Check it and try again.',
    7: 'The expiration date is not right. Check it and try again.',
    8: `The card has expired. ${again}`,
    27: `The billing ZIP code does not match the card. ${again}`,
    44: 'The security code is not right. Check it and try again.',
    45: 'The security code or ZIP code is not right. Check them and try again.',
    65: 'The security code is not right. Check it and try again.',
    78: 'The security code is not right. Check it and try again.',
    E00114: 'The card form timed out. Type the card again.',
    E00040: `That saved card is no longer available. ${again}`,
  };
  return `${label} was not charged. ${reason[code] || result.failureMessage || 'The payment did not go through.'}`;
}
