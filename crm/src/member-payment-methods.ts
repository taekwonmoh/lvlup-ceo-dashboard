/**
 * A family's own saved cards and bank accounts, for the members site.
 *
 *   GET   /v1/me/payment-methods                     every method, by school
 *   GET   /v1/me/payment-methods/accept-config       public keys for the secure card form
 *   POST  /v1/me/payment-methods                     add, or replace one (replaceId). A card's
 *         expMonth and expYear go with the token: a new card with the same number keeps its old
 *         date at Authorize.net until it is told the new one. `needsDate` in the answer is the id
 *         of a card that still has an old date, for the page to open Edit on.
 *   POST  /v1/me/payment-methods/:id/default
 *   PATCH /v1/me/payment-methods/:id                 expiry date and billing address
 *   POST  /v1/me/payment-methods/:id/remove
 *
 * Guardians only, checked against the guardian rows for the signed-in email. A student or
 * a staff person who shares the family does not get in. The family and the school always
 * come from the database: another family's id is "not found", never "not allowed".
 * An adult a parent gave a sign-in to (family-logins.ts) sees the saved methods and may pay with them,
 * and changes nothing: adding, removing, editing, and choosing the default is for a parent.
 * Nothing here charges.
 */
import type { Actor } from './auth.ts';
import { fetchCustomerProfile, type SubmitChargeDeps } from './authorize.ts';
import { schoolsCharging, schoolsTakenOver } from './billing-next-run.ts';
import { findCardPayload } from './card-guard.ts';
import type { attemptCreateProfile } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { cardOnFileEnabled, type FlexiblePaymentsEnv } from './flexible-payments.ts';
import { borrowedMethod, savedAtLabel } from './goninja-card.ts';
import { mergedAway, sharedBills } from './family-payment-history.ts';
import { addedLoginFamilies } from './parent-identity.ts';
import { askTheSchool, payersOf, walletOf } from './payer-scope.ts';
import { schoolName } from './payment-followup.ts';
import { cardIsExpired, type Queryable } from './payment-link.ts';
import {
  defaultForNew, editMethod, merchantOf, methodsFor, nextDraft, recordAdded, removeMethod, setDefaultMethod, usedAtNinja,
  type FamilyMethod, type WalletActor, type WalletDeps,
} from './payment-method-service.ts';
import { savedMethodLabel } from './pos-method.ts';
import { assertUuid, isUuid, readOnce, type SqlPool } from './query.ts';
import { SCHOOL_LIST } from './school-scope.ts';
import { fillMissingCardDetails, loadAcceptPublicConfig, onFileNote, vaultMemberPaymentMethod } from './staff-payment-vault.ts';
import { billedPlaces, unknownPayment, upcomingPayments } from './upcoming-family-payments.ts';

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

/** Families this login is a parent of. Without the ones where it was only given a sign-in. */
export async function parentFamilies(pool: SqlPool, actor: Actor): Promise<string[]> {
  if (actor.viewAs && actor.role === 'guardian' && !actor.email) return actor.familyIds;
  if (!actor.familyIds.length) return [];
  return (await pool.query(
    `select distinct gf.family_id::text as id
       from guardians g join guardian_families gf on gf.guardian_id = g.id
      where (lower(g.email) = lower($1) or lower(g.secondary_email) = lower($1))
        and gf.family_id = any($2::uuid[])`,
    [actor.email, actor.familyIds],
  )).rows.map(row => String(row.id));
}

export const PARENT_ONLY = 'Only a parent on this account can add, change, or remove a card.';

/** Families whose money this login may see and pay with their saved methods. Fails closed on anything else. */
export async function guardianFamilies(pool: SqlPool, actor: Actor): Promise<string[]> {
  // Staff look at a family where nobody has an email yet, so there is no login to check.
  if (actor.viewAs && actor.role === 'guardian' && !actor.email) return actor.familyIds;
  if (actor.familyIds.length) {
    const mine = await parentFamilies(pool, actor);
    // An adult who was given a sign-in pays with the family's cards too. Not where two parents each pay
    // a part: this person is neither of them, and neither may see the other's money.
    const added = (await addedLoginFamilies(pool, actor.email)).filter(id => actor.familyIds.includes(id));
    const split = added.length ? await sharedBills(pool, added) : [];
    const ids = [...new Set([...mine, ...added.filter(id => !split.includes(id))])];
    if (ids.length) return ids;
  }
  throw new CrmError(403, 'guardian_only', 'Only a parent or guardian on the account can see payment methods.');
}

/** Every school where these families have a student or a bill. The card that is charged is the one saved where the bill is. */
async function loadPlaces(pool: SqlPool, actor: Actor, familyIds: string[]): Promise<Place[]> {
  const rows = (await pool.query(
    `select family_id::text as family_id, location_id, array_agg(first_name order by first_name) as students
       from members where family_id = any($1::uuid[]) group by 1, 2`,
    [familyIds],
  )).rows;
  const billed = await billedPlaces(pool, familyIds, chicagoToday());
  const scopes = await payersOf(pool, actor, familyIds);
  const visible = actor.viewAs?.locationIds;
  const order = SCHOOL_LIST.map(school => String(school.id));
  const placeAt = (familyId: string, schoolId: string, students: string[]): Place => {
    const scope = scopes.get(familyId)!;
    return { familyId: scope.familyId, schoolId, students, ...walletOf(scope) };
  };
  const attends = rows.map(row => placeAt(String(row.family_id), String(row.location_id), (row.students as string[]).map(String)));
  return [...attends, ...billed.filter(place => !attends.some(other => other.familyId === place.familyId && other.schoolId === place.schoolId)).map(place => placeAt(place.familyId, place.schoolId, place.students))]
    .filter(place => order.includes(place.schoolId) && (!visible || visible.includes(place.schoolId)))
    .sort((a, b) => order.indexOf(a.schoolId) - order.indexOf(b.schoolId) || a.familyId.localeCompare(b.familyId));
}

function placeFor(places: Place[], schoolId: string, familyId: string): Place {
  const found = places.filter(place => place.schoolId === schoolId && (!familyId || place.familyId === familyId));
  if (!found.length) throw new CrmError(400, 'bad_school', 'Choose one of your schools.');
  if (found.length > 1) throw new CrmError(400, 'choose_family', 'Choose which students this is for.');
  return found[0];
}

const methodsAt = async (db: Queryable, place: Place): Promise<FamilyMethod[]> => (place.closed ? [] : methodsFor(db, place));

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
export async function assertFamilyRate(pool: SqlPool, familyId: string, action: 'add' | 'change' | 'pay' | 'hold' | 'hold-preview', limit: number): Promise<void> {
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

/** "Sample", or "Sample and Example" for a parent of two families. A parent with their own share gets their own name. */
async function familyNames(pool: Pick<SqlPool, 'query'>, places: Place[]): Promise<string> {
  const rows = (await pool.query(
    `select distinct coalesce((select g.last_name from guardian_families gf join guardians g on g.id = gf.guardian_id
                                where gf.family_id = f.id and (f.id <> all($2::uuid[]) or g.id = any($3::uuid[])) and btrim(coalesce(g.last_name, '')) <> '' order by case gf.role when 'payer' then 0 else 1 end, g.created_at, g.id limit 1),
                              case when f.id <> all($2::uuid[]) then f.display_name end, '') as name
       from families f where f.id = any($1::uuid[]) order by 1`,
    [[...new Set(places.map(place => place.familyId))], places.filter(place => place.payerId || place.closed).map(place => place.familyId), places.flatMap(place => place.payerId || [])],
  )).rows;
  return [...new Set(rows.map(row => String(row.name).trim()).filter(Boolean))].join(' and ');
}

async function wallet(pool: SqlPool, env: FlexiblePaymentsEnv, families: string[], places: Place[], open: boolean, parentOf: string[]) {
  const edits = (familyId: string) => open && parentOf.includes(familyId);
  const canEdit = places.length ? places.some(place => edits(place.familyId)) : open;
  // Reads only from here on. Coming up looks at one day after another, and most of what it reads is the same on each.
  const db = readOnce(pool);
  // Schools move over from GymDesk one at a time.
  const drafting = await schoolsCharging(db, env, new Date());
  const takenOver = await schoolsTakenOver(db);
  const draftsHere = places.length > 0 && places.every(place => drafting(place.schoolId));
  const methods = [];
  const paysWith: Array<string | null> = [];
  const here: Array<{ familyId: string; schoolId: string; methods: FamilyMethod[]; covered: boolean }> = [];
  for (const place of places) {
    const list = await methodsAt(db, place);
    // Go Ninja pays from this one, saved at LVLUP. It is changed there, so it is only named here.
    const other = await borrowedMethod(db, place.familyId, merchantOf(place.schoolId), chicagoToday());
    paysWith.push(other && other !== 'choose' && other.profile ? savedAtLabel(savedMethodLabel(other.profile.brand, other.profile.last4, other.type), other.account) : null);
    here.push({ familyId: place.familyId, schoolId: place.schoolId, methods: list, covered: !!other });
    const next = list.length && drafting(place.schoolId) ? await nextDraft(db, place.familyId, place.schoolId, place.payerId) : null;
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
        editable: edits(place.familyId) && !method.shared && method.methodType === 'card',
        /** Go Ninja schools that are paid from it too. The page says so before it is removed or replaced. */
        usedAt: (await usedAtNinja(db, place.familyId, method.id)).map(use => use.name),
        autopay: next?.profileId === method.id ? { nextOn: next.nextOn, amountCents: next.amountCents, creditCents: next.creditCents || 0, coveredOn: next.coveredOn || null } : null,
      });
    }
  }
  // A card may just have been saved. Whatever goes wrong here, that answer still has to reach the family.
  const { through, lines, problems } = await upcomingPayments(db, env, { places: here }).catch((err: unknown) => {
    console.error(JSON.stringify({ event: 'upcoming_payments_failed', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    return { through: '', lines: here.map(place => unknownPayment(place)), problems: [] };
  });
  // The students and their bills went to another household, and this login is not on that one yet.
  if (await mergedAway(db, families)) lines.push(unknownPayment({ familyId: '', schoolId: '' }));
  return {
    methods,
    schools: places.map((place, i) => ({ id: place.schoolId, name: schoolName(place.schoolId), familyId: place.familyId, students: place.students, ...(paysWith[i] ? { paysWith: paysWith[i] } : {}), ...(open && !edits(place.familyId) ? { canEdit: false } : {}) })),
    /** What is due in the next weeks, for every student. Empty means that nothing is scheduled for certain. */
    upcoming: { through, lines },
    /** '' when every card is fine. The list says which card, at which school. */
    cardProblem: problems[0]?.kind ?? '',
    cardProblems: problems,
    /** For the top of a printed list of payments. */
    familyName: await familyNames(db, places),
    canEdit,
    /** Two payers: only this parent sees these. */
    ...(places.some(place => place.payerId) ? { private: true } : {}),
    /** Said instead of "ask at the front desk" to somebody who may pay and not change. */
    ...(open && places.some(place => !edits(place.familyId)) ? { editNote: PARENT_ONLY } : {}),
    tuitionDraftedHere: draftsHere,
    notice: places.every(place => drafting(place.schoolId) || takenOver(place.schoolId)) ? null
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
  const parentOf = await parentFamilies(pool, actor);
  const parentOnly = () => new CrmError(403, 'parent_only', PARENT_ONLY);
  const own = places.filter(place => parentOf.includes(place.familyId));

  if (method === 'GET' && parts.length === 3) {
    if (!actor.viewAs) {
      const unnamed = [];
      for (const place of places) unnamed.push(...(await methodsAt(pool, place)).filter(m => !m.last4).map(m => m.id));
      await fillMissingCardDetails({ pool, env, profileIds: [...new Set(unnamed)], fetchProfile: input.fetchProfile, gatewayDeps: input.gatewayDeps });
    }
    return { status: 200, body: await wallet(pool, env, families, places, canEdit, parentOf) };
  }

  // Also refused centrally. A staff view must never reach the card form or a write.
  if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');

  if (method === 'GET') {
    const school = placeFor(places.filter((place, i) => places.findIndex(p => p.schoolId === place.schoolId) === i), String(input.search.get('school') || ''), '').schoolId;
    if (!own.some(place => place.schoolId === school)) throw parentOnly();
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
  if (familyId && !parentOf.includes(familyId)) throw parentOnly();
  /** One of a family this login is a parent of. One it can only pay with is refused with the reason. */
  const findOwn = (id: string) => findMethod(pool, own, id, familyId).catch(async (err: unknown) => {
    if (own.length < places.length) {
      await findMethod(pool, places, id, familyId);
      throw parentOnly();
    }
    throw err;
  });
  const acting = (place: Place): WalletActor => ({ familyId: place.familyId, schoolId: place.schoolId, email: actor.email, by: 'family', ...(place.payerId ? { payerId: place.payerId } : {}) });
  const refused = (result: { code: string; message: string; choices: unknown[] }) =>
    ({ status: 409, body: { error: { code: result.code, message: result.message }, choices: result.choices } });

  if (parts.length === 3) {
    const replaceId = body.replaceId ? assertUuid(String(body.replaceId)) : null;
    const old = replaceId ? await findOwn(replaceId) : null;
    const wantedSchool = String(body.schoolId || '');
    if (!old && !own.some(place => place.schoolId === wantedSchool) && placeFor(places, wantedSchool, familyId)) throw parentOnly();
    const place = old ? old.place : placeFor(own, wantedSchool, familyId);
    if (old && body.schoolId && body.schoolId !== place.schoolId) throw new CrmError(400, 'bad_school', 'A replacement has to be for the same school.');
    if (place.closed) throw askTheSchool();
    const who = acting(place);
    if (old && !old.method.shared && old.method.otherFamilies) {
      const check = await removeMethod(pool, env, who, { profileId: old.method.id, ownFamilyIds: parentOf, dryRun: true });
      if (!check.removed && (check.code === 'shared_with_others' || check.code === 'used_by_your_family')) return refused(check);
    }
    await assertFamilyRate(pool, place.familyId, 'add', ADDS_PER_HOUR);
    const wanted = typeof body.setAsDefault === 'boolean' ? body.setAsDefault : old?.method.isDefault ? true : null;
    const before = await methodsAt(pool, place);
    const { setAsDefault, message: defaultNote } = defaultForNew(before, wanted);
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
    await recordAdded(pool, env, who, { id: saved.profileId, label }, deps, saved.dateSaved);
    let replaced = false;
    // An expired one replaces nothing.
    if (old && old.method.id !== saved.profileId && !cardIsExpired(saved.expMonth, saved.expYear, chicagoToday())) {
      const result = await removeMethod(pool, env, who, {
        profileId: old.method.id,
        replacementId: saved.isDefault ? saved.profileId : null,
        ownFamilyIds: parentOf,
      }, deps);
      replaced = result.removed;
    }
    const after = await wallet(pool, env, families, places, canEdit, parentOf);
    const now = after.methods.find(m => m.id === saved.profileId && m.familyId === place.familyId) ?? null;
    // Its own old date is not another card that had expired.
    const wasDefault = before.some(m => m.id === saved.profileId && m.isDefault);
    return {
      status: 201,
      body: {
        method: now,
        methods: after.methods,
        upcoming: after.upcoming,
        cardProblem: after.cardProblem,
        cardProblems: after.cardProblems,
        replaced,
        message: saved.stillExpired && now && !now.editable
          ? 'That card was already saved, and it still has its old date, so it cannot be charged. Please call the front desk to change the date.'
          : [
            onFileNote(saved),
            old && !replaced && !saved.alreadySaved ? 'The new one is saved. The old one could not be removed yet.' : null,
            saved.stillExpired || wasDefault || (saved.alreadySaved && !saved.dateSaved) ? null : defaultNote,
          ].filter(Boolean).join(' ') || null,
        needsDate: saved.stillExpired && now?.editable ? saved.profileId : null,
        charged: false as const,
      },
    };
  }

  const id = parts[3];
  if (!isUuid(id)) throw new CrmError(404, 'not_found', 'No such payment method.');
  const { place } = await findOwn(id);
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
      ownFamilyIds: parentOf,
    }, deps);
    if (!result.removed) return refused(result);
  }
  return { status: 200, body: await wallet(pool, env, families, places, canEdit, parentOf) };
}
