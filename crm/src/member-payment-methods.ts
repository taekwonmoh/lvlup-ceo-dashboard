/**
 * A family's own saved cards and bank accounts, for the members site.
 *
 *   GET   /v1/me/payment-methods                     every method, by school
 *   GET   /v1/me/payment-methods/accept-config       public keys for the secure card form
 *   POST  /v1/me/payment-methods                     add, or replace one (replaceId)
 *   POST  /v1/me/payment-methods/:id/default
 *   PATCH /v1/me/payment-methods/:id                 expiry date and billing address
 *   POST  /v1/me/payment-methods/:id/remove
 *
 * Guardians only, checked against the guardian rows for the signed-in email. A student or
 * a staff person who shares the family does not get in. The family and the school always
 * come from the database: another family's id is "not found", never "not allowed".
 * Nothing here charges.
 */
import type { Actor } from './auth.ts';
import { fetchCustomerProfile, type SubmitChargeDeps } from './authorize.ts';
import { schoolsCharging } from './billing-next-run.ts';
import { findCardPayload } from './card-guard.ts';
import type { attemptCreateProfile } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { cardOnFileEnabled, type FlexiblePaymentsEnv } from './flexible-payments.ts';
import { askTheSchool, payersOf } from './payer-scope.ts';
import { schoolName } from './payment-followup.ts';
import { cardIsExpired } from './payment-link.ts';
import {
  defaultForNew, editMethod, methodsFor, nextDraft, recordAdded, removeMethod, setDefaultMethod,
  type FamilyMethod, type WalletActor, type WalletDeps,
} from './payment-method-service.ts';
import { savedMethodLabel } from './pos-method.ts';
import { assertUuid, isUuid, type SqlPool } from './query.ts';
import { SCHOOL_LIST } from './school-scope.ts';
import { fillMissingCardDetails, loadAcceptPublicConfig, vaultMemberPaymentMethod } from './staff-payment-vault.ts';

export function isMemberPaymentMethodsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'me' || parts[2] !== 'payment-methods') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (parts.length === 4) return parts[3] === 'accept-config' ? method === 'GET' : method === 'PATCH';
  return parts.length === 5 && method === 'POST' && (parts[4] === 'default' || parts[4] === 'remove');
}

/** One family at one school. Most parents have exactly one. */
type Place = {
  familyId: string; schoolId: string; students: string[];
  /** One of two payers, who has only their own methods. */
  payerId?: string;
  /** Two payers share this family and this parent is neither. */
  closed: boolean;
};

export const ADDS_PER_HOUR = 5;
const CHANGES_PER_HOUR = 20;

/** Families this login is a guardian of. Fails closed on anything else. */
async function guardianFamilies(pool: SqlPool, actor: Actor): Promise<string[]> {
  if (actor.viewAs) {
    if (actor.role === 'guardian') return actor.familyIds;
  } else if (actor.familyIds.length) {
    const rows = (await pool.query(
      `select distinct gf.family_id::text as id
         from guardians g join guardian_families gf on gf.guardian_id = g.id
        where (lower(g.email) = lower($1) or lower(g.secondary_email) = lower($1))
          and gf.family_id = any($2::uuid[])`,
      [actor.email, actor.familyIds],
    )).rows;
    if (rows.length) return rows.map(row => String(row.id));
  }
  throw new CrmError(403, 'guardian_only', 'Only a parent or guardian on the account can see payment methods.');
}

async function loadPlaces(pool: SqlPool, actor: Actor, familyIds: string[]): Promise<Place[]> {
  const rows = (await pool.query(
    `select family_id::text as family_id, location_id, array_agg(first_name order by first_name) as students
       from members where family_id = any($1::uuid[]) group by 1, 2`,
    [familyIds],
  )).rows;
  const scopes = await payersOf(pool, actor, familyIds);
  const visible = actor.viewAs?.locationIds;
  const order = SCHOOL_LIST.map(school => String(school.id));
  return rows
    .map((row): Place => {
      const scope = scopes.get(String(row.family_id))!;
      return {
        familyId: scope.familyId, schoolId: String(row.location_id), students: (row.students as string[]).map(String),
        ...(scope.separate && scope.guardianId ? { payerId: scope.guardianId } : {}), closed: scope.separate && !scope.guardianId,
      };
    })
    .filter(place => order.includes(place.schoolId) && (!visible || visible.includes(place.schoolId)))
    .sort((a, b) => order.indexOf(a.schoolId) - order.indexOf(b.schoolId) || a.familyId.localeCompare(b.familyId));
}

function placeFor(places: Place[], schoolId: string, familyId: string): Place {
  const found = places.filter(place => place.schoolId === schoolId && (!familyId || place.familyId === familyId));
  if (!found.length) throw new CrmError(400, 'bad_school', 'Choose one of your schools.');
  if (found.length > 1) throw new CrmError(400, 'choose_family', 'Choose which students this is for.');
  return found[0];
}

const methodsAt = async (pool: SqlPool, place: Place): Promise<FamilyMethod[]> => (place.closed ? [] : methodsFor(pool, place));

/** Where a saved method is used. The owning family first, because it can do the most with it. */
async function findMethod(pool: SqlPool, places: Place[], id: string, familyId: string): Promise<{ place: Place; method: FamilyMethod }> {
  let shared: { place: Place; method: FamilyMethod } | null = null;
  for (const place of places) {
    if (familyId && place.familyId !== familyId) continue;
    const method = (await methodsAt(pool, place)).find(m => m.id === id);
    if (method && !method.shared) return { place, method };
    if (method && !shared) shared = { place, method };
  }
  if (!shared) throw new CrmError(404, 'not_found', 'No such payment method.');
  return shared;
}

/**
 * Counts attempts, not successes, so the form cannot be used to test stolen cards. Keyed
 * on the family: the members site sends every call from its own server, not the parent's.
 */
export async function assertFamilyRate(pool: SqlPool, familyId: string, action: 'add' | 'change' | 'hold' | 'hold-preview', limit: number): Promise<void> {
  const bucket = `wallet-${action}|${familyId}`;
  let used = 0;
  try {
    const mine = (await pool.query(`insert into public_rate_events (bucket_key) values ($1) returning id`, [bucket])).rows[0];
    used = Number((await pool.query(
      `select count(*)::int as n from public_rate_events where bucket_key = $1 and created_at > now() - interval '1 hour'`,
      [bucket],
    )).rows[0].n);
    if (used > limit) await pool.query(`delete from public_rate_events where id = $1`, [mine.id]);
    await pool.query(`delete from public_rate_events where bucket_key = $1 and created_at < now() - interval '1 hour'`, [bucket]);
  } catch {
    throw new CrmError(503, 'rate_check_failed', 'Please try again in a moment.');
  }
  if (used > limit) throw new CrmError(429, 'rate_limited', 'Too many tries. Please wait an hour, or call the front desk.');
}

async function wallet(pool: SqlPool, env: FlexiblePaymentsEnv, places: Place[], canEdit: boolean) {
  // Schools move over from GymDesk one at a time.
  const drafting = await schoolsCharging(pool, env, new Date());
  const draftsHere = places.length > 0 && places.every(place => drafting(place.schoolId));
  const methods = [];
  for (const place of places) {
    const list = await methodsAt(pool, place);
    const next = list.length && drafting(place.schoolId) ? await nextDraft(pool, place.familyId, place.schoolId, place.payerId) : null;
    // Several marks together mean nobody has chosen, so none of them is shown as the default.
    const decided = list.filter(m => m.isDefault).length === 1;
    for (const method of list) {
      const isDefault = method.isDefault && decided;
      methods.push({
        id: method.id,
        schoolId: place.schoolId,
        schoolName: schoolName(place.schoolId),
        familyId: place.familyId,
        label: method.label,
        brand: method.brand,
        last4: method.last4,
        expMonth: method.expMonth,
        expYear: method.expYear,
        methodType: method.methodType,
        isDefault,
        shared: method.shared,
        expired: method.expired,
        editable: canEdit && !method.shared && method.methodType === 'card',
        autopay: next?.profileId === method.id ? { nextOn: next.nextOn, amountCents: next.amountCents, creditCents: next.creditCents || 0, coveredOn: next.coveredOn || null } : null,
      });
    }
  }
  return {
    methods,
    schools: places.map(place => ({ id: place.schoolId, name: schoolName(place.schoolId), familyId: place.familyId, students: place.students })),
    canEdit,
    /** Two payers: only this parent sees these. */
    ...(places.some(place => place.payerId) ? { private: true } : {}),
    tuitionDraftedHere: draftsHere,
    notice: draftsHere ? null
      : 'Tuition may still be drafted from the payment method you gave the front desk before. Call the front desk if you need that changed now.',
  };
}

export async function handleMemberPaymentMethods(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: FlexiblePaymentsEnv;
  vault?: typeof attemptCreateProfile;
  fetchProfile?: typeof fetchCustomerProfile;
  gatewayDeps?: SubmitChargeDeps;
  outbound?: WalletDeps['outbound'];
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, body, pool, env } = input;
  const families = await guardianFamilies(pool, actor);
  const places = await loadPlaces(pool, actor, families);
  const canEdit = cardOnFileEnabled(env) && env.BILLING_CHARGES_ENABLED === '1';
  const deps: WalletDeps = { gateway: input.gatewayDeps, outbound: input.outbound };

  if (method === 'GET' && parts.length === 3) {
    if (!actor.viewAs) {
      const unnamed = [];
      for (const place of places) unnamed.push(...(await methodsAt(pool, place)).filter(m => !m.last4).map(m => m.id));
      await fillMissingCardDetails({ pool, env, profileIds: [...new Set(unnamed)], fetchProfile: input.fetchProfile, gatewayDeps: input.gatewayDeps });
    }
    return { status: 200, body: await wallet(pool, env, places, canEdit) };
  }

  // Also refused centrally. A staff view must never reach the card form or a write.
  if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');

  if (method === 'GET') {
    const school = placeFor(places.filter((place, i) => places.findIndex(p => p.schoolId === place.schoolId) === i), String(input.search.get('school') || ''), '').schoolId;
    const config = canEdit ? await loadAcceptPublicConfig(pool, env, school, input.gatewayDeps) : null;
    const ready = !!config?.clientKeyConfigured;
    return {
      status: 200,
      body: {
        environment: config?.environment ?? null,
        apiLoginId: ready ? config!.apiLoginId : '',
        clientKey: ready ? config!.clientKey : '',
        ready,
        message: ready ? null : 'Cards cannot be saved online for this school right now. Please call the front desk.',
      },
    };
  }

  if (!canEdit) throw new CrmError(403, 'not_available', 'Payment methods cannot be changed online right now. Please call the front desk.');
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const familyId = String(body.familyId || '');
  if (familyId && !families.includes(familyId)) throw new CrmError(404, 'not_found', 'Not found.');
  const acting = (place: Place): WalletActor => ({ familyId: place.familyId, schoolId: place.schoolId, email: actor.email, by: 'family', ...(place.payerId ? { payerId: place.payerId } : {}) });
  const refused = (result: { code: string; message: string; choices: unknown[] }) =>
    ({ status: 409, body: { error: { code: result.code, message: result.message }, choices: result.choices } });

  if (parts.length === 3) {
    const replaceId = body.replaceId ? assertUuid(String(body.replaceId)) : null;
    const old = replaceId ? await findMethod(pool, places, replaceId, familyId) : null;
    const place = old ? old.place : placeFor(places, String(body.schoolId || ''), familyId);
    if (old && body.schoolId && body.schoolId !== place.schoolId) throw new CrmError(400, 'bad_school', 'A replacement has to be for the same school.');
    if (place.closed) throw askTheSchool();
    const who = acting(place);
    if (old && !old.method.shared && old.method.otherFamilies) {
      const check = await removeMethod(pool, env, who, { profileId: old.method.id, ownFamilyIds: families, dryRun: true });
      if (!check.removed && (check.code === 'shared_with_others' || check.code === 'used_by_your_family')) return refused(check);
    }
    await assertFamilyRate(pool, place.familyId, 'add', ADDS_PER_HOUR);
    const wanted = typeof body.setAsDefault === 'boolean' ? body.setAsDefault : old?.method.isDefault ? true : null;
    const { setAsDefault, message: defaultNote } = defaultForNew(await methodsAt(pool, place), wanted);
    const saved = await vaultMemberPaymentMethod({
      pool, env, body,
      member: { id: '', family_id: place.familyId, location_id: place.schoolId, email: actor.email },
      methodType: body.methodType === 'bank' ? 'bank' : 'card',
      setAsDefault,
      ...(place.payerId ? { owner: { guardianId: place.payerId, email: actor.email, assignedBy: 'payer' } } : {}),
      description: 'family-add-payment-method',
      vault: input.vault, fetchProfile: input.fetchProfile, gatewayDeps: input.gatewayDeps,
    });
    const label = savedMethodLabel(saved.brand, saved.last4, saved.methodType);
    await recordAdded(pool, env, who, { id: saved.profileId, label }, deps);
    let replaced = false;
    // Authorize.net keeps the old date of a card it already had. An expired one replaces nothing.
    if (old && old.method.id !== saved.profileId && !cardIsExpired(saved.expMonth, saved.expYear, chicagoToday())) {
      const result = await removeMethod(pool, env, who, {
        profileId: old.method.id,
        replacementId: setAsDefault ? saved.profileId : null,
        ownFamilyIds: families,
      }, deps);
      replaced = result.removed;
    }
    const after = await wallet(pool, env, places, canEdit);
    return {
      status: 201,
      body: {
        method: after.methods.find(m => m.id === saved.profileId && m.familyId === place.familyId) ?? null,
        methods: after.methods,
        replaced,
        message: saved.alreadySaved
          ? 'That one was already saved, so its old expiry date was kept. Tap Edit if the date has changed.'
          : [old && !replaced ? 'The new one is saved. The old one could not be removed yet.' : null, defaultNote].filter(Boolean).join(' ') || null,
        charged: false as const,
      },
    };
  }

  const id = parts[3];
  if (!isUuid(id)) throw new CrmError(404, 'not_found', 'No such payment method.');
  const { place } = await findMethod(pool, places, id, familyId);
  const who = acting(place);
  await assertFamilyRate(pool, place.familyId, 'change', CHANGES_PER_HOUR);
  if (method === 'PATCH') {
    await editMethod(pool, env, who, id, body, deps);
  } else if (parts[4] === 'default') {
    await setDefaultMethod(pool, who, id);
  } else {
    const result = await removeMethod(pool, env, who, {
      profileId: id,
      replacementId: body.replacementId ? assertUuid(String(body.replacementId)) : null,
      ownFamilyIds: families,
    }, deps);
    if (!result.removed) return refused(result);
  }
  return { status: 200, body: await wallet(pool, env, places, canEdit) };
}
