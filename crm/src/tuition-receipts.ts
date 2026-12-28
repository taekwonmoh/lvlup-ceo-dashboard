/**
 * "Email me a receipt each time tuition is paid": a parent's own choice, off until they turn it on.
 *
 *   GET /v1/me/receipts                                          the signed-in parent's choice
 *   PUT /v1/me/receipts                       { on }             change it
 *   PUT /v1/desk/members/:id/guardians/:gid/receipts { email, on }  staff, for a family who asked
 *
 * It belongs to the email the parent signs in with, so two parents can choose differently. A
 * student's own login has no choice to make. Every change leaves a history row on the family.
 * It is only about receipts: a declined payment notice never looks here (tuition-notices.ts).
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { sharedBills } from './family-payment-history.ts';
import { featureOn } from './feature-flags.ts';
import { guardianFamilies } from './member-payment-methods.ts';
import { paymentDeclineNoticesEnabled, receiptEmailsSending, type FollowUpEnv } from './payment-followup.ts';
import { isSeparate } from './payer-scope.ts';
import type { Queryable } from './payment-link.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';

type Result = { status: number; body: unknown };

const clean = (email: unknown) => String(email ?? '').trim().toLowerCase();

export function isMyReceiptsPath(method: string, parts: string[]): boolean {
  return parts.length === 3 && parts[0] === 'v1' && parts[1] === 'me' && parts[2] === 'receipts' && (method === 'GET' || method === 'PUT');
}

export function isStaffReceiptsPath(method: string, parts: string[]): boolean {
  return method === 'PUT' && parts.length === 7 && parts[0] === 'v1' && parts[1] === 'desk'
    && parts[2] === 'members' && parts[4] === 'guardians' && parts[6] === 'receipts';
}

/** The emails, of these, that want tuition receipts. */
export async function wantingReceipts(db: Queryable, emails: unknown[]): Promise<Set<string>> {
  const rows = (await db.query(`select email from tuition_receipt_choices where wants and email = any($1::text[])`, [emails.map(clean).filter(Boolean)])).rows;
  return new Set(rows.map(row => String(row.email)));
}

/**
 * The family's parents whose sign-in email wants tuition receipts. Usually nobody. `payerId` is the
 * one of two payers whose money it was: then only that parent, whatever the other one chose. While
 * two people pay for the family and nobody knows whose money it was, no parent is written to.
 */
export async function receiptParents(db: Queryable, familyId: string | null, payerId: string | null = null): Promise<Array<{ email: string; firstName: string }>> {
  if (!familyId || (!payerId && await isSeparate(db, familyId))) return [];
  const parents = (await db.query(
    `select c.email, coalesce(min(g.first_name), '') as first_name
       from tuition_receipt_choices c
       join guardians g on lower(btrim(g.email)) = c.email or lower(btrim(g.secondary_email)) = c.email
       join guardian_families gf on gf.guardian_id = g.id
      where gf.family_id = $1 and ($2::uuid is null or g.id = $2::uuid) and c.wants and c.email not like '%@placeholder.invalid'
      group by c.email order by c.email`,
    [familyId, payerId],
  )).rows.map(row => ({ email: String(row.email), firstName: String(row.first_name) }));
  if (!await featureOn(db as unknown as Sql, 'family_logins')) return parents;
  // An adult who was given a sign-in chose for itself too. Not where two parents each pay a part.
  const added = (await db.query(
    `select c.email, k.first_name from tuition_receipt_choices c join family_logins fl on fl.email = c.email join member_contacts k on k.id = fl.contact_id
      where fl.family_id = $1 and c.wants and fl.can_sign_in and not fl.needs_staff order by c.email`, [familyId],
  )).rows.map(row => ({ email: String(row.email), firstName: String(row.first_name) })).filter(row => !parents.some(parent => parent.email === row.email));
  return added.length && !(await sharedBills(db, [familyId])).length ? [...parents, ...added] : parents;
}

/** Saves the choice, with one history row on each family this parent has. Says nothing changed when nothing did. */
async function saveChoice(tx: Sql, input: { email: string; on: boolean; actor: Actor; kind: 'staff' | 'parent' }): Promise<void> {
  // One change at a time for one email, so the history never misses a step.
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('tuition-receipts:' || $1, 0))`, [input.email]);
  const was = (await wantingReceipts(tx as unknown as Queryable, [input.email])).size > 0;
  if (was === input.on) return;
  await tx.query(
    `insert into tuition_receipt_choices (email, wants, updated_by) values ($1, $2, $3)
     on conflict (email) do update set wants = excluded.wants, updated_by = excluded.updated_by, updated_at = now()`,
    [input.email, input.on, input.actor.email],
  );
  await tx.query(
    `insert into profile_audit
       (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
     select $2, $3, $4, 'guardian.receipts', 'guardian', g.id, gf.family_id, 'tuitionReceipts', $5, $6, $4 = 'parent',
            (select m.location_id from members m where m.family_id = gf.family_id order by m.created_at, m.id limit 1)
       from guardians g join guardian_families gf on gf.guardian_id = g.id
      where lower(btrim(g.email)) = $1 or lower(btrim(g.secondary_email)) = $1`,
    [input.email, input.actor.email, input.actor.role, input.kind, was ? 'on' : 'off', input.on ? 'on' : 'off'],
  );
  if (!await featureOn(tx, 'family_logins')) return;
  await tx.query(
    `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent)
     select $2, $3, $4, 'guardian.receipts', 'contact', contact_id, family_id, 'tuitionReceipts', $5, $6, $4 = 'parent' from family_logins where email = $1 and can_sign_in and not needs_staff`,
    [input.email, input.actor.email, input.actor.role, input.kind, was ? 'on' : 'off', input.on ? 'on' : 'off'],
  );
}

/** Staff corrected a parent's email. It is the same person signing in, so the choice goes along. */
export async function moveReceiptChoice(tx: Sql, from: string, to: string): Promise<void> {
  await tx.query(
    `insert into tuition_receipt_choices (email, wants, updated_by) select $2, wants, updated_by from tuition_receipt_choices where email = $1
     on conflict (email) do update set wants = excluded.wants, updated_by = excluded.updated_by, updated_at = now()`,
    [clean(from), clean(to)],
  );
  await tx.query(`delete from tuition_receipt_choices where email = $1`, [clean(from)]);
}

const readOn = (body: Record<string, unknown>): boolean => {
  if (typeof body.on !== 'boolean') throw new CrmError(400, 'bad_setting', 'Choose on or off.');
  return body.on;
};

export async function handleMyReceipts(input: { method: string; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env?: FollowUpEnv }): Promise<Result> {
  const { actor, pool, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  try {
    await guardianFamilies(pool, actor);
  } catch (err) {
    if (err instanceof CrmError && err.code === 'guardian_only') throw new CrmError(403, 'guardian_only', 'Only a parent or guardian can choose this.');
    throw err;
  }
  const email = clean(actor.email);
  if (input.method === 'PUT') {
    // Also refused centrally. Staff looking at a family's page never change it.
    if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
    const on = readOn(input.body);
    await withTx(pool, tx => saveChoice(tx, { email, on, actor, kind: 'parent' }));
  }
  // Until these emails are switched on, the page says so instead of promising them.
  const sending = receiptEmailsSending({ env }) && paymentDeclineNoticesEnabled(env);
  return { status: 200, body: { email, on: (await wantingReceipts(pool as unknown as Queryable, [email])).has(email), sending } };
}

export async function handleStaffReceipts(input: { parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool }): Promise<Result> {
  const { parts, actor, body, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const missing = () => new CrmError(404, 'not_found', 'Not found.');
  if (!isUuid(parts[3]) || !isUuid(parts[5])) throw missing();
  const on = readOn(body);
  const email = clean(body.email);
  return withTx(pool, async tx => {
    const row = (await tx.query(
      `select m.location_id, g.email, g.secondary_email
         from members m join guardian_families gf on gf.family_id = m.family_id join guardians g on g.id = gf.guardian_id
        where m.id = $1 and g.id = $2`,
      [parts[3], parts[5]],
    )).rows[0];
    if (!row || !canSeeLocation(actor, String(row.location_id))) throw missing();
    if (!email || ![clean(row.email), clean(row.secondary_email)].includes(email)) {
      throw new CrmError(409, 'email_changed', 'This parent no longer uses that email. Load the page again.');
    }
    await saveChoice(tx, { email, on, actor, kind: 'staff' });
    return { status: 200, body: { email, on } };
  });
}
