/**
 * Recurring / scheduled tuition charge run (ties #132 attemptCharge to #133's
 * stored CIM profiles). DB-free: sandbox fixtures + a mocked fetch, no real
 * network and no live credentials.
 *
 * Proves: a due membership WITH a stored profile + flag on submits the right
 * sandbox charge and records the approval; a membership with NO usable profile
 * is skipped as payment_method_missing and the gateway is never called; the flag
 * off stays a pure dry-run with no network; one declined member is recorded as
 * failed with its gateway code while the rest of the batch still processes; and a
 * period already charged is not charged twice. Persistence uses an in-memory
 * query mock — the same shape authnet-vault.test.ts uses — so no Postgres.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTHNET_SANDBOX_ENDPOINT, type SubmitChargeEnv } from '../src/authorize.ts';
import {
  runScheduledCharges,
  storeChargeRun,
  type DueCharge,
} from '../src/recurring-billing.ts';
import type { Queryable } from '../src/payment-link.ts';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'authnet');
const APPROVED = readFileSync(join(fixtures, 'approved.json'), 'utf8');
const DECLINED = readFileSync(join(fixtures, 'declined.json'), 'utf8');

type Recorded = { url: string; init: RequestInit | undefined; body: any };

/**
 * A fetch stand-in that records every call and replies per-customer. Default is
 * the approved fixture; `routes` maps a customerProfileId to a different body so
 * one member in a batch can decline.
 */
function routedFetch(routes: Record<string, string> = {}) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    const custId = body?.createTransactionRequest?.transactionRequest?.profile?.customerProfileId || '';
    calls.push({ url: String(url), init, body });
    const reply = routes[custId] || APPROVED;
    return new Response(reply, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const SANDBOX_ENV: SubmitChargeEnv = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
  AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
};

function due(partial: Partial<DueCharge> & Pick<DueCharge, 'id' | 'invoiceNumber'>): DueCharge {
  return {
    memberId: partial.memberId ?? '90004002',
    locationId: partial.locationId ?? 'waunakee',
    on: partial.on ?? '2026-12-01',
    amountCents: partial.amountCents ?? 20900,
    autopayMethod: partial.autopayMethod ?? 'card',
    profiles: partial.profiles ?? [
      { customerProfileId: '910000020', paymentProfileId: '810000012', methodType: 'card' },
    ],
    ...partial,
  };
}

// --- flag off (default) -----------------------------------------------------

test('flag off (default): a due membership is a dry-run — no network, nothing charged', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    {},
    { due: [due({ id: 'm1', invoiceNumber: 'm1-2026-12' })] },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 0);
  assert.equal(result.submitted, false);
  assert.equal(result.charged, false);
  assert.equal(result.dryRunCount, 1);
  assert.equal(result.chargedCount, 0);
  assert.equal(result.items[0].outcome, 'dry_run');
  // The dry-run still resolves which profile WOULD be charged.
  assert.equal(result.items[0].paymentProfileType, 'card');
});

test('flag off: attemptCharge is never invoked (spy stays untouched)', async () => {
  let called = 0;
  const spy = (async () => { called += 1; throw new Error('should not be called'); }) as any;
  const result = await runScheduledCharges(
    {},
    { due: [due({ id: 'm1', invoiceNumber: 'm1-2026-12' })] },
    { attemptCharge: spy },
  );
  assert.equal(called, 0);
  assert.equal(result.items[0].outcome, 'dry_run');
});

// --- flag on + a usable profile ---------------------------------------------

test('flag on: a due membership with a stored profile is charged with the right body', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    { due: [due({ id: 'm1', invoiceNumber: 'm1-2026-12', amountCents: 24900 })] },
    { fetch: fetchImpl },
  );

  assert.equal(result.submitted, true);
  assert.equal(result.charged, true);
  assert.equal(result.chargedCount, 1);
  assert.equal(result.chargedCents, 25622);
  assert.equal(result.items[0].feeCents, 722);
  const item = result.items[0];
  assert.equal(item.outcome, 'charged');
  assert.equal(item.transactionId, '40056789012');
  assert.equal(item.gatewayCode, null);

  // Exactly one sandbox POST, carrying the stored CIM profile and the derived amount.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AUTHNET_SANDBOX_ENDPOINT);
  assert.equal(calls[0].url, 'https://apitest.authorize.net/xml/v1/request.api');
  const tx = calls[0].body.createTransactionRequest.transactionRequest;
  assert.equal(tx.amount, '256.22');
  assert.equal(tx.profile.customerProfileId, '910000020');
  assert.equal(tx.profile.paymentProfile.paymentProfileId, '810000012');
  assert.equal(tx.order.invoiceNumber, 'm1-2026-12');
  // Never a card number on the wire, and the declared method type stays off the body.
  assert.equal(JSON.stringify(calls[0].body).includes('4111'), false);
  assert.equal(JSON.stringify(calls[0].body).includes('paymentProfileType'), false);
});

test('flag on: autopayMethod bank picks the bank profile and threads the declared type', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    {
      due: [due({
        id: 'm1',
        invoiceNumber: 'm1-2026-12',
        autopayMethod: 'bank',
        profiles: [
          { customerProfileId: '910000020', paymentProfileId: '810000012', methodType: 'card' },
          { customerProfileId: '910000099', paymentProfileId: '820000045', methodType: 'bank' },
        ],
      })],
    },
    { fetch: fetchImpl },
  );
  assert.equal(result.items[0].outcome, 'charged');
  assert.equal(result.items[0].paymentProfileType, 'bank');
  const tx = calls[0].body.createTransactionRequest.transactionRequest;
  assert.equal(tx.profile.customerProfileId, '910000099');
  assert.equal(tx.profile.paymentProfile.paymentProfileId, '820000045');
});

// --- no usable profile ------------------------------------------------------

test('a membership with no stored profile is skipped as payment_method_missing, gateway NOT called', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    { due: [due({ id: 'm1', invoiceNumber: 'm1-2026-12', profiles: [] })] },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 0);
  assert.equal(result.chargedCount, 0);
  assert.equal(result.paymentMethodMissingCount, 1);
  assert.equal(result.items[0].outcome, 'payment_method_missing');
});

test('the billing-run gate (paymentMethodMissing flags) is honored before the gateway', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    {
      // A bank payer with no bank profile on file and card_on_file no → missing.
      due: [due({
        id: 'm1',
        invoiceNumber: 'm1-2026-12',
        autopayMethod: 'bank',
        hasBankProfile: false,
        paymentMethodOnFile: false,
        profiles: [{ customerProfileId: '910000020', paymentProfileId: '810000012', methodType: 'card' }],
      })],
    },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 0);
  assert.equal(result.items[0].outcome, 'payment_method_missing');
});

// --- one declines, the rest still process -----------------------------------

test('one member declines but the batch keeps going', async () => {
  // Member m2 (customer 910000099) declines; m1 and m3 approve.
  const { fetchImpl, calls } = routedFetch({ '910000099': DECLINED });
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    {
      due: [
        due({ id: 'm1', invoiceNumber: 'm1-2026-12' }),
        due({
          id: 'm2',
          invoiceNumber: 'm2-2026-12',
          profiles: [{ customerProfileId: '910000099', paymentProfileId: '820000045', methodType: 'card' }],
        }),
        due({ id: 'm3', invoiceNumber: 'm3-2026-12' }),
      ],
    },
    { fetch: fetchImpl },
  );

  // All three were attempted; the whole batch ran despite the decline.
  assert.equal(calls.length, 3);
  assert.equal(result.chargedCount, 2);
  assert.equal(result.failedCount, 1);

  const failed = result.items.find(i => i.id === 'm2')!;
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.gatewayCode, '2'); // the sandbox decline code
  assert.equal(failed.transactionId, null);
  assert.equal(result.items.find(i => i.id === 'm1')!.outcome, 'charged');
  assert.equal(result.items.find(i => i.id === 'm3')!.outcome, 'charged');
});

// --- idempotency ------------------------------------------------------------

test('idempotency: a period already charged this run is not charged twice', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    {
      due: [
        due({ id: 'm1', invoiceNumber: 'm1-2026-12' }),
        // Same invoice/period for the same membership — a duplicate due row.
        due({ id: 'm1', invoiceNumber: 'm1-2026-12' }),
      ],
    },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 1);
  assert.equal(result.chargedCount, 1);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.items[1].outcome, 'skipped_already_charged');
});

test('idempotency: a period charged in a prior run is skipped before any fetch', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    {
      due: [due({ id: 'm1', invoiceNumber: 'm1-2026-12' })],
      alreadyChargedInvoices: ['m1-2026-12'],
    },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 0);
  assert.equal(result.chargedCount, 0);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.items[0].outcome, 'skipped_already_charged');
});

// --- safety: a card number never reaches the gateway ------------------------

test('a card number smuggled onto a profile is refused by the charge gate, not charged', async () => {
  const { fetchImpl, calls } = routedFetch();
  const result = await runScheduledCharges(
    SANDBOX_ENV,
    {
      due: [due({
        id: 'm1',
        invoiceNumber: 'm1-2026-12',
        // 16-digit run in a profile id → the guard inside attemptCharge refuses it.
        profiles: [{ customerProfileId: '4111111111111111', paymentProfileId: '810000012', methodType: 'card' }],
      })],
    },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 0);
  assert.equal(result.chargedCount, 0);
  assert.equal(result.failedCount, 1);
  assert.equal(result.items[0].outcome, 'failed');
  assert.equal(result.items[0].gatewayCode, 'card_not_allowed');
});

// --- persistence (in-memory query mock, no Postgres) ------------------------

test('storeChargeRun writes the summary jsonb keyed by merchant + run date', async () => {
  const calls: { sql: string; params: unknown[] }[] = [];
  const client: Queryable = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
  };
  const summary = { chargedCount: 2, chargedCents: 41800, failedCount: 1 };
  await storeChargeRun(client, { merchantLocationId: 'waunakee', runOn: '2026-12-01', summary });

  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /insert into billing_charge_runs/i);
  assert.match(calls[0].sql, /on conflict \(merchant_location_id, run_on\) do update/i);
  assert.equal(calls[0].params[0], 'waunakee');
  assert.equal(calls[0].params[1], '2026-12-01');
  assert.deepEqual(JSON.parse(String(calls[0].params[2])), summary);
});
