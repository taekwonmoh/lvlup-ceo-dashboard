/**
 * A payment of a payment plan can be saved as a membership fee, so an upgrade fee paid in parts is
 * never tuition. A pretend card network on a real local database. Invented people.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { TUITION_KINDS } from '../src/payments-ledger.ts';
import { call, clearMoney, closeDesk, ENV, FAMILY, gateway, MEMBER, openDesk, owner, pool, saveCard } from './money-desk.ts';

before(() => openDesk('crm_fee_plan_test'));
after(closeDesk);
beforeEach(async () => { await clearMoney(); await pool.query('delete from installment_plans'); });

const env = { ...ENV, INSTALLMENTS_ENABLED: '1' };

test('a plan payment taken as a membership fee is saved under that category, and a made-up category is still refused', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '1');
  // A $349.00 fee in two parts.
  const made = await call(owner, 'POST', '/v1/installment-plans', { memberId: MEMBER, totalCents: 34900, count: 2, cadence: 'monthly' }, { env });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const [first] = (await call(owner, 'GET', `/v1/installment-plans?memberId=${MEMBER}`, undefined, { env })).body.plans[0].payments;
  const take = (category: string, more: object = {}) => call(owner, 'POST', `/v1/installment-plans/payments/${first.id}/take`, { paymentMethodId: card, category, ...more }, { env });
  assert.equal((await take('membership_fees', { quote: true })).body.error.code, 'bad_category');
  const quote = await take('membership_fee', { quote: true });
  assert.deepEqual([quote.status, quote.body.charged, gateway.moneySent().length], [200, false, 0]);
  const done = await take('membership_fee', { expectedTotalCents: quote.body.priced.totalCents });
  assert.deepEqual([done.body.charged, gateway.moneySent().length], [true, 1]);
  const [paid] = (await pool.query(`select source, kind, description, amount_cents, period_on, tuition_paid_once from manual_payments`)).rows;
  assert.deepEqual(paid, { source: 'plan', kind: 'membership_fee', description: 'Plan payment 1 of 2', amount_cents: 17450, period_on: null, tuition_paid_once: false });
  assert.equal(TUITION_KINDS.includes(paid.kind), false);
});
