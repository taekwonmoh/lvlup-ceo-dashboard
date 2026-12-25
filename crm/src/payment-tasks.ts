/**
 * Payments a person has to look at: a returned bank payment, a card dispute, a change made
 * in Authorize.net, or a charge that failed for good.
 *
 * GET  /v1/billing/payment-tasks
 * POST /v1/billing/payment-tasks/:id/done
 *
 * A task is a note. Closing one moves no money.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { assertUuid } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';

export type PaymentTask = {
  /** The same key is never added twice, even after somebody closed it. */
  key: string;
  locationId: string;
  memberId: string | null;
  paymentRef?: string | null;
  invoiceNumber?: string | null;
  title: string;
  body: string;
};

const BY_ITSELF = 'system:solved';

/** False when this task was already added. One that closed by itself opens again. */
export async function addPaymentTask(db: Queryable, task: PaymentTask): Promise<boolean> {
  const saved = await db.query(
    `insert into billing_staff_tasks (location_id, member_id, payment_ref, invoice_number, title, body, idempotency_key)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (idempotency_key) do update set status = 'open', title = excluded.title, body = excluded.body, created_at = now(), done_by = null, done_at = null
       where billing_staff_tasks.status = 'done' and billing_staff_tasks.done_by = '${BY_ITSELF}'`,
    [task.locationId, task.memberId, task.paymentRef ?? null, task.invoiceNumber ?? '', task.title, task.body, task.key],
  );
  return !!saved.rowCount;
}

/** What the task asked for has happened, so nobody has to do it. */
export async function closePaymentTask(db: Queryable, key: string): Promise<void> {
  await db.query(`update billing_staff_tasks set status = 'done', done_by = '${BY_ITSELF}', done_at = now() where idempotency_key = $1 and status = 'open'`, [key]);
}

export function isPaymentTasksPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing' || parts[2] !== 'payment-tasks') return false;
  return (method === 'GET' && parts.length === 3) || (method === 'POST' && parts[4] === 'done' && parts.length === 5);
}

export async function handlePaymentTasks(input: { method: string; parts: string[]; actor: Actor | null; db: Queryable }): Promise<{ status: number; body: unknown }> {
  const { actor, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (actor.access) assertSwitch(actor, 'billing');
  else if (platformRoleOf(actor) === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
  if (input.method === 'POST') {
    const id = assertUuid(input.parts[3]);
    const task = (await db.query(`select location_id, status from billing_staff_tasks where id = $1`, [id])).rows[0];
    if (!task || !canSeeLocation(actor, String(task.location_id))) throw new CrmError(404, 'not_found', 'That note is not on the list.');
    // Who closed it first is kept.
    await db.query(
      `with closed as (
         update billing_staff_tasks set status = 'done', done_by = $2, done_at = now() where id = $1 and status = 'open'
         returning id, location_id, title, payment_ref)
       insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       select $2, 'payment_task_done', 'billing_staff_task', id, location_id, jsonb_build_object('title', title, 'paymentRef', payment_ref) from closed`,
      [id, String(actor.email || '')],
    );
    return { status: 200, body: { done: true } };
  }
  const rows = (await db.query(
    `select t.id, t.location_id, t.member_id, t.payment_ref, t.invoice_number, t.title, t.body, t.created_at,
            coalesce(btrim(concat_ws(' ', m.first_name, m.last_name)), '') as member_name
       from billing_staff_tasks t left join members m on m.id = t.member_id
      where t.status = 'open' and t.location_id = any($1::text[])
      order by t.created_at desc limit 200`,
    [LOCATION_IDS.filter(id => canSeeLocation(actor, id))],
  )).rows;
  return {
    status: 200,
    body: {
      tasks: rows.map(row => ({
        id: String(row.id),
        locationId: String(row.location_id),
        memberId: row.member_id == null ? null : String(row.member_id),
        memberName: String(row.member_name || ''),
        paymentRef: row.payment_ref == null ? null : String(row.payment_ref),
        invoiceNumber: String(row.invoice_number || ''),
        title: String(row.title),
        body: String(row.body),
        createdAt: new Date(row.created_at as string).toISOString(),
      })),
    },
  };
}
