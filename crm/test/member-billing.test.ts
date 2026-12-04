/**
 * Member-facing billing self-service. No network, no live credentials, no DB:
 * an in-memory query mock scopes every read by the family ids in the SQL params,
 * so a member can never read another family's rows. The pay and card paths are
 * asserted GATED (charges/stores NOTHING) while the charge gate is off, and never
 * reach a live submitter. No raw card number appears anywhere — the Accept.js
 * token is an opaque non-card placeholder and the CIM ids are short.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  billingHistory,
  currentBalance,
  cardsOnFile,
  memberBillingSummary,
  payBalance,
  updateCardOnFile,
  memberFamilyScope,
} from '../src/member-billing.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool, Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const FAM_A = '00000000-0000-4000-8000-00000000000a';
const FAM_B = '00000000-0000-4000-8000-00000000000b';

// Opaque Accept.js token stand-ins — never a card/account number.
const SANDBOX_TOKEN = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-opaque-token-value' };

// Short, non-card CIM ids (4 digits) attached to each family's confirmed profile.
type Profile = { familyId: string; locationId: string; customerProfileId: string; paymentProfileId: string; methodType: string; isDefault: boolean; linkStatus: string; brand: string; expMonth: number; expYear: number };
type Ledger = { familyId: string; locationId: string; id: string; periodOn: string; invoiceNumber: string; amountCents: number; status: string };
type Adjustment = { familyId: string; id: string; kind: string; amountCents: number; occurredOn: string; reason: string };
type Opening = { familyId: string; owedCents: number; creditableCents: number };

type Store = { profiles: Profile[]; ledger: Ledger[]; adjustments: Adjustment[]; opening: Opening[] };

function firstArray(params: unknown[]): string[] {
  const p = params[0];
  return Array.isArray(p) ? (p as string[]) : [];
}

function makePool(store: Store): SqlPool & { seen: string[] } {
  const seen: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
    const fams = firstArray(params);
    const inScope = (familyId: string) => fams.includes(familyId);

    if (q.includes('from billing_charge_ledger') && q.includes('join memberships') && q.includes("status = 'failed'")) {
      const rows = store.ledger.filter(r => inScope(r.familyId) && r.status === 'failed');
      const past = rows.reduce((s, r) => s + r.amountCents, 0);
      return { rows: [{ past_due_cents: past, past_due_count: rows.length }], rowCount: 1 };
    }
    if (q.includes('from billing_charge_ledger') && q.includes('join memberships')) {
      const rows = store.ledger.filter(r => inScope(r.familyId)).map(r => ({
        id: r.id, location_id: r.locationId, period_on: r.periodOn,
        invoice_number: r.invoiceNumber, amount_cents: r.amountCents, status: r.status,
      }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from account_adjustments')) {
      const rows = store.adjustments.filter(r => inScope(r.familyId)).map(r => ({
        id: r.id, kind: r.kind, amount_cents: r.amountCents, occurred_on: r.occurredOn, reason: r.reason, category: null,
      }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from imported_account_balances')) {
      const rows = store.opening.filter(r => inScope(r.familyId));
      const owed = rows.reduce((s, r) => s + r.owedCents, 0);
      const creditable = rows.reduce((s, r) => s + r.creditableCents, 0);
      return { rows: [{ owed_cents: owed, creditable_cents: creditable }], rowCount: 1 };
    }
    if (q.includes('from payment_profiles') && q.includes("link_status = 'confirmed'")) {
      const rows = store.profiles.filter(r => inScope(r.familyId) && r.linkStatus === 'confirmed')
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
        .map(r => ({ location_id: r.locationId, customer_profile_id: r.customerProfileId, payment_profile_id: r.paymentProfileId, method_type: r.methodType }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from payment_profiles')) {
      const rows = store.profiles.filter(r => inScope(r.familyId)).map(r => ({
        brand: r.brand, method_type: r.methodType, exp_month: r.expMonth, exp_year: r.expYear,
        is_default: r.isDefault, link_status: r.linkStatus,
      }));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };
  const connect = async (): Promise<Sql> => ({ query, release() {} });
  return { query, connect, seen } as unknown as SqlPool & { seen: string[] };
}

function seeded(): Store {
  return {
    profiles: [
      { familyId: FAM_A, locationId: 'waunakee', customerProfileId: '9001', paymentProfileId: '8001', methodType: 'card', isDefault: true, linkStatus: 'confirmed', brand: 'Visa', expMonth: 7, expYear: 2029 },
      { familyId: FAM_B, locationId: 'verona', customerProfileId: '9002', paymentProfileId: '8002', methodType: 'card', isDefault: true, linkStatus: 'confirmed', brand: 'Amex', expMonth: 3, expYear: 2030 },
    ],
    ledger: [
      { familyId: FAM_A, locationId: 'waunakee', id: 'L-A1', periodOn: '2027-01-01', invoiceNumber: 'inv-a1', amountCents: 12000, status: 'charged' },
      { familyId: FAM_A, locationId: 'waunakee', id: 'L-A2', periodOn: '2027-02-01', invoiceNumber: 'inv-a2', amountCents: 12000, status: 'failed' },
      { familyId: FAM_A, locationId: 'waunakee', id: 'L-A3', periodOn: '2027-03-01', invoiceNumber: 'inv-a3', amountCents: 12000, status: 'pending' },
      { familyId: FAM_B, locationId: 'verona', id: 'L-B1', periodOn: '2027-02-01', invoiceNumber: 'inv-b1', amountCents: 9900, status: 'failed' },
    ],
    adjustments: [
      { familyId: FAM_A, id: 'ADJ-A1', kind: 'refund', amountCents: 5000, occurredOn: '2027-02-10', reason: 'overpaid' },
      { familyId: FAM_B, id: 'ADJ-B1', kind: 'credit', amountCents: 2500, occurredOn: '2027-02-11', reason: 'goodwill' },
    ],
    opening: [
      { familyId: FAM_A, owedCents: 3000, creditableCents: 1500 },
      { familyId: FAM_B, owedCents: 80000, creditableCents: 0 },
    ],
  };
}

function member(familyIds: string[], role: Actor['role'] = 'guardian'): Actor {
  return {
    role, email: 'parent@example.com', locationIds: [], familyIds,
    memberId: null, canFinance: false, platformRole: 'family', exp: 9999999999,
  };
}

const GATE_OFF: Record<string, string> = { AUTHORIZENET_MODE: 'sandbox' };
const GATE_ON: Record<string, string> = { BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' };

test('history and balance are scoped to the member’s own family', async () => {
  const pool = makePool(seeded());
  const history = await billingHistory(pool, { actor: member([FAM_A]) });
  // Only FAM_A rows: 3 ledger + 1 adjustment. Nothing from FAM_B.
  assert.equal(history.items.length, 4);
  assert.ok(history.items.every(i => i.id !== 'L-B1' && i.id !== 'ADJ-B1'));
  // Most recent first.
  assert.equal(history.items[0].date >= history.items[history.items.length - 1].date, true);
  // Status mapping: charged→paid, failed→failed, pending→due.
  assert.equal(history.items.find(i => i.id === 'L-A1')?.status, 'paid');
  assert.equal(history.items.find(i => i.id === 'L-A2')?.status, 'failed');
  assert.equal(history.items.find(i => i.id === 'L-A3')?.status, 'due');

  const balance = await currentBalance(pool, { actor: member([FAM_A]) });
  // Past due = failed draft 12000; opening owed 3000 → outstanding 15000; credit 1500.
  assert.equal(balance.pastDueCents, 12000);
  assert.equal(balance.openingOwedCents, 3000);
  assert.equal(balance.outstandingCents, 15000);
  assert.equal(balance.creditCents, 1500);
});

test('a member cannot read another family’s billing', async () => {
  const pool = makePool(seeded());
  // FAM_B's large 80000 opening balance and 9900 failed draft must never leak to FAM_A.
  const balance = await currentBalance(pool, { actor: member([FAM_A]) });
  assert.notEqual(balance.openingOwedCents, 80000);
  assert.equal(balance.pastDueCents, 12000);
  const history = await billingHistory(pool, { actor: member([FAM_A]) });
  assert.ok(!history.items.some(i => i.id === 'L-B1'));
  // And the reverse: FAM_B sees only its own.
  const bHist = await billingHistory(pool, { actor: member([FAM_B]) });
  assert.deepEqual(bHist.items.map(i => i.id).sort(), ['ADJ-B1', 'L-B1']);
});

test('cards on file are masked — no card/account number is exposed', async () => {
  const pool = makePool(seeded());
  const cards = await cardsOnFile(pool, { actor: member([FAM_A]) });
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.equal(card.brand, 'Visa');
  assert.equal(card.type, 'card');
  assert.equal(card.isDefault, true);
  // The response shape carries only masked metadata — no number, no CIM ids.
  const keys = Object.keys(card).sort();
  assert.deepEqual(keys, ['brand', 'expMonth', 'expYear', 'isDefault', 'linkStatus', 'type']);
});

test('pay is gated → previews, charges NOTHING while the charge gate is off', async () => {
  const pool = makePool(seeded());
  const res = await payBalance(pool, GATE_OFF, { actor: member([FAM_A]), amountCents: 15000 });
  assert.equal(res.charged, false);
  assert.equal(res.submitted, false);
  assert.equal(res.preview, true);
  assert.equal(res.gate.blocked, true);
  assert.equal(res.gate.reason, 'charges_disabled');
  assert.equal(res.hasProfile, true);
  assert.equal(res.intent.amountCents, 15000);
  assert.equal(res.outstandingCents, 15000);
});

test('pay with the flag on still only BUILDS the request — never submits', async () => {
  const pool = makePool(seeded());
  const res = await payBalance(pool, GATE_ON, { actor: member([FAM_A]), amountCents: 12000 });
  // The gate opens for the builder, but nothing is ever charged or submitted.
  assert.equal(res.gate.blocked, false);
  assert.equal(res.charged, false);
  assert.equal(res.submitted, false);
});

test('pay rejects a non-positive amount', async () => {
  const pool = makePool(seeded());
  await assert.rejects(
    () => payBalance(pool, GATE_OFF, { actor: member([FAM_A]), amountCents: 0 }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_amount',
  );
});

test('update-card is gated → no live profile write while the charge gate is off', async () => {
  const pool = makePool(seeded());
  const res = await updateCardOnFile(pool, GATE_OFF, { actor: member([FAM_A]), paymentNonce: SANDBOX_TOKEN });
  assert.equal(res.stored, false);
  assert.equal(res.submitted, false);
  assert.equal(res.preview, true);
  assert.equal(res.gate.blocked, true);
  assert.equal(res.hasToken, true);
  assert.equal(res.attachToExisting, true);
  // The mock pool never saw an INSERT/UPDATE into payment_profiles.
  assert.ok(!pool.seen.some(s => /insert into payment_profiles|update payment_profiles/i.test(s)));
});

test('update-card refuses a raw card number (card-guard)', async () => {
  const pool = makePool(seeded());
  // A field named like a card number is rejected before the vault path.
  await assert.rejects(
    () => updateCardOnFile(pool, GATE_OFF, { actor: member([FAM_A]), paymentNonce: { cardNumber: 'xxxx', dataValue: 'nope' } }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
});

test('staff, admin, and anonymous actors without member identity are rejected', async () => {
  const pool = makePool(seeded());
  const staff: Actor = { role: 'staff', email: 's@example.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
  await assert.rejects(() => billingHistory(pool, { actor: staff }), (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(() => currentBalance(pool, { actor: staff }), (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(() => payBalance(pool, GATE_OFF, { actor: staff, amountCents: 100 }), (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(() => updateCardOnFile(pool, GATE_OFF, { actor: staff, paymentNonce: SANDBOX_TOKEN }), (e: unknown) => e instanceof CrmError && e.status === 403);
  // Anonymous.
  await assert.rejects(() => billingHistory(pool, { actor: null }), (e: unknown) => e instanceof CrmError && e.status === 401);
  // A member/guardian with no linked family (synchronous guard).
  assert.throws(() => memberFamilyScope(member([])), (e: unknown) => e instanceof CrmError && e.status === 403);
});

test('memberBillingSummary bundles history + balance + cards, charged:false', async () => {
  const pool = makePool(seeded());
  const summary = await memberBillingSummary(pool, { actor: member([FAM_A]) });
  assert.equal(summary.charged, false);
  assert.equal(summary.preview, true);
  assert.equal(summary.items.length, 4);
  assert.equal(summary.balance.outstandingCents, 15000);
  assert.equal(summary.cardsOnFile.length, 1);
});
