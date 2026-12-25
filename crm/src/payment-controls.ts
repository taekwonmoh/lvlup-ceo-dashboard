/**
 * GET and PUT /v1/billing/controls: the owner's switches for card refunds and for the
 * daily returns check. Both are off until an owner turns them on. Turning one on sends
 * nothing by itself.
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { assertCanRefund, loadPaymentControls, staffRefundsEnabled, type RefundEnv } from './refund-access.ts';
import { platformRoleOf } from './scope.ts';

export function isPaymentControlsPath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'PUT') && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'controls' && parts.length === 3;
}

export async function handlePaymentControls(input: {
  method: string; actor: Actor | null; body: Record<string, unknown>; db: Queryable; env: RefundEnv;
}): Promise<{ status: number; body: unknown }> {
  const { actor, body, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertCanRefund(actor);
  const owner = platformRoleOf(actor) === 'owner';
  if (input.method === 'PUT') {
    if (!owner) throw new CrmError(403, 'forbidden', 'Only an owner can change this.');
    const { allowCardRefunds, checkReturns } = body;
    const wrong = (value: unknown) => value !== undefined && typeof value !== 'boolean';
    if (wrong(allowCardRefunds) || wrong(checkReturns) || (allowCardRefunds === undefined && checkReturns === undefined)) {
      throw new CrmError(400, 'bad_setting', 'Choose on or off.');
    }
    await db.query(
      `with saved as (
         update payment_controls set allow_card_refunds = coalesce($1, allow_card_refunds), check_returns = coalesce($2, check_returns),
                updated_by = $3, updated_at = now() where id = 1 returning allow_card_refunds, check_returns)
       insert into audit_log (actor_email, action, entity_type, detail)
       select $3, 'payment_controls_changed', 'payment_controls',
              jsonb_build_object('allowCardRefunds', allow_card_refunds, 'checkReturns', check_returns) from saved`,
      [allowCardRefunds ?? null, checkReturns ?? null, String(actor.email || '')],
    );
  }
  const problems = (await db.query(
    `select merchant_location_id, problem from payment_return_checks where problem is not null order by merchant_location_id`)).rows;
  return {
    status: 200,
    body: {
      ...await loadPaymentControls(db),
      canChange: owner,
      // The server's own stop switch. While it is off, card refunds stay off whatever is chosen here.
      serverAllowsRefunds: staffRefundsEnabled(input.env) && input.env.BILLING_CHARGES_ENABLED === '1',
      returnProblems: problems.map(row => ({ account: String(row.merchant_location_id), problem: String(row.problem) })),
    },
  };
}
