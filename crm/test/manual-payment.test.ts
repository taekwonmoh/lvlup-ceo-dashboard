/**
 * Record a cash/check payment — money received in person, recorded in the CRM.
 * Proves: the path matcher claims only /v1/pos/manual-payment(s); staff guard
 * (null → 401, member → 403); method must be cash/check; a card payload is refused;
 * a walk-in needs a school; a past date marks source 'backfill', today marks 'pos',
 * a future date is refused; multi-line total + by-category breakdown; the
 * MANUAL_PAYMENTS_ENABLED gate drafts-only while off and inserts one row per line
 * while on (member → family_id resolved, walk-in → null); and every response is
 * charged:false. No processor, no card — this never charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isManualPaymentPath,
  buildManualPaymentDraft,
  manualPaymentsEnabled,
  handleManualPayment,
  persistManualPayment,
  resolvePaymentTarget,
  type ManualPaymentBody,
  type ManualPaymentDraft,
} from '../src/manual-payment.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { priceSale } from '../src/sale-pricing.ts';

function actor(role: Actor['role'], locationIds: string[] = ['waunakee', 'eastmad']): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const MEMBER_UUID = '11111111-1111-4111-8111-111111111111';
const FAMILY_UUID = '22222222-2222-4222-8222-222222222222';
const TODAY = '2026-12-24';

function body(over: Partial<ManualPaymentBody> = {}): ManualPaymentBody {
  return {
    method: 'cash',
    memberId: MEMBER_UUID,
    locationId: 'waunakee',
    lineItems: [{ category: 'tuition', description: 'December', amountCents: 12000 }],
    ...over,
  };
}

/** What the handler does with the gate on: check the schools, then write. */
async function record(pool: SqlPool, draft: ManualPaymentDraft, who: Actor) {
  const target = await resolvePaymentTarget(pool, draft, who);
  const sale = await priceSale(pool, { lines: draft.lines, locationId: target.locationId, on: draft.paidOn });
  return persistManualPayment(pool, draft, target, who, sale);
}

/** A fake pool that records inserts and answers the member + uuid lookups. */
function fakePool(opts: { member?: { locationId: string; familyId: string | null } | null; failInsertAt?: number; imported?: Record<string, unknown>[] } = {}): {
  pool: SqlPool;
  inserts: Array<unknown[]>;
  log: string[];
  reads: Array<unknown[]>;
} {
  const inserts: Array<unknown[]> = [];
  const log: string[] = [];
  const reads: Array<unknown[]> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.includes('from imported_payments')) return { rows: opts.imported ?? [], rowCount: 0 };
    if (q.includes('from imported_pro_shop_sales')) return { rows: [], rowCount: 0 };
    if (q.includes('from manual_payments')) { reads.push(params); return { rows: [], rowCount: 0 }; }
    if (q.includes('from members')) {
      if (opts.member === null) return { rows: [], rowCount: 0 };
      const m = opts.member ?? { locationId: 'waunakee', familyId: FAMILY_UUID };
      return { rows: [{ location_id: m.locationId, family_id: m.familyId }], rowCount: 1 };
    }
    if (q.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
    if (q.includes('from payment_splits')) return { rows: [], rowCount: 0 };
    if (q === 'begin' || q === 'commit' || q === 'rollback') { log.push(q); return { rows: [], rowCount: 0 }; }
    if (q.startsWith('insert into manual_payments')) {
      if (opts.failInsertAt === inserts.length) throw new Error('insert failed');
      inserts.push(params);
      return { rows: [], rowCount: 1 };
    }
    throw new Error('unexpected query: ' + q.slice(0, 80));
  };
  const pool = { query, connect: async () => pool } as unknown as SqlPool;
  return { pool, inserts, log, reads };
}

// --- path matcher -----------------------------------------------------------

test('path matcher claims only the manual-payment routes', () => {
  assert.equal(isManualPaymentPath('POST', ['v1', 'pos', 'manual-payment']), true);
  assert.equal(isManualPaymentPath('GET', ['v1', 'pos', 'manual-payments']), true);
  assert.equal(isManualPaymentPath('POST', ['v1', 'pos', 'charge']), false);
  assert.equal(isManualPaymentPath('GET', ['v1', 'pos', 'categories']), false);
  assert.equal(isManualPaymentPath('POST', ['v1', 'pos', 'manual-payment', 'x']), false);
});

// --- draft validation -------------------------------------------------------

test('prices a single cash line and defaults to today → source pos', () => {
  const d = buildManualPaymentDraft(body(), TODAY);
  assert.equal(d.method, 'cash');
  assert.equal(d.methodLabel, 'Cash');
  assert.equal(d.totalCents, 12000);
  assert.equal(d.paidOn, TODAY);
  assert.equal(d.source, 'pos');
  assert.equal(d.charged, false);
  assert.deepEqual(d.byCategory, [{ category: 'tuition', label: 'Tuition', amountCents: 12000 }]);
});

test('check keeps its number; cash drops any number', () => {
  const chk = buildManualPaymentDraft(body({ method: 'check', checkNumber: '  1042 ' }), TODAY);
  assert.equal(chk.method, 'check');
  assert.equal(chk.methodLabel, 'Check');
  assert.equal(chk.checkNumber, '1042');
  const cash = buildManualPaymentDraft(body({ method: 'cash', checkNumber: '1042' }), TODAY);
  assert.equal(cash.checkNumber, '');
});

test('a past date is a backfill; a future date is refused', () => {
  const back = buildManualPaymentDraft(body({ paidOn: '2026-11-01' }), TODAY);
  assert.equal(back.source, 'backfill');
  assert.equal(back.paidOn, '2026-11-01');
  assert.throws(() => buildManualPaymentDraft(body({ paidOn: '2027-01-01' }), TODAY), (e: unknown) => e instanceof CrmError && e.code === 'future_date');
});

test('a walk-in needs a school; a member does not', () => {
  const walkin = buildManualPaymentDraft(body({ memberId: '', locationId: 'eastmad' }), TODAY);
  assert.equal(walkin.memberId, null);
  assert.equal(walkin.locationId, 'eastmad');
  assert.throws(() => buildManualPaymentDraft(body({ memberId: '', locationId: '' }), TODAY), (e: unknown) => e instanceof CrmError && e.code === 'location_required');
});

test('multi-line total and per-category breakdown', () => {
  const d = buildManualPaymentDraft(body({
    lineItems: [
      { category: 'tuition', amountCents: 10000 },
      { category: 'retail', amountCents: 2500, qty: 2 },
      { category: 'tuition', amountCents: 500 },
    ],
  }), TODAY);
  assert.equal(d.totalCents, 10000 + 5000 + 500);
  const tuition = d.byCategory.find(c => c.category === 'tuition');
  const retail = d.byCategory.find(c => c.category === 'retail');
  assert.equal(tuition?.amountCents, 10500);
  assert.equal(retail?.amountCents, 5000);
});

test('rejects a bad method, a card payload, no lines, a bad category', () => {
  assert.throws(() => buildManualPaymentDraft(body({ method: 'card' }), TODAY), (e: unknown) => e instanceof CrmError && e.code === 'bad_method');
  const pan = ['4111', '1111', '1111', '1111'].join(' ');
  assert.throws(() => buildManualPaymentDraft(body({ note: pan }), TODAY), (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed');
  assert.throws(() => buildManualPaymentDraft(body({ lineItems: [] }), TODAY), (e: unknown) => e instanceof CrmError && e.code === 'no_lines');
  assert.throws(() => buildManualPaymentDraft(body({ lineItems: [{ category: 'nope', amountCents: 100 }] }), TODAY), (e: unknown) => e instanceof CrmError && e.code === 'bad_category');
});

// --- handler + gate ---------------------------------------------------------

test('null actor → 401, member role → 403', async () => {
  const { pool } = fakePool();
  await assert.rejects(
    handleManualPayment({ method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(), actor: null, body: body() as Record<string, unknown>, pool, env: {} }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  await assert.rejects(
    handleManualPayment({ method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(), actor: actor('member'), body: body() as Record<string, unknown>, pool, env: {} }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('gate OFF: a draft, persisted:false, charged:false, no inserts', async () => {
  assert.equal(manualPaymentsEnabled({}), false);
  const { pool, inserts } = fakePool();
  const res = await handleManualPayment({
    method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(),
    actor: actor('admin'), body: body() as Record<string, unknown>, pool, env: { MANUAL_PAYMENTS_ENABLED: '0' },
  });
  assert.equal(res.status, 200);
  const b = res.body as Record<string, unknown>;
  assert.equal(b.persisted, false);
  assert.equal(b.charged, false);
  assert.equal(b.disabled, true);
  assert.equal(inserts.length, 0);
});

test('gate ON member: inserts one row per line, resolves family_id, charged:false', async () => {
  assert.equal(manualPaymentsEnabled({ MANUAL_PAYMENTS_ENABLED: '1' }), true);
  const { pool, inserts, log } = fakePool({ member: { locationId: 'waunakee', familyId: FAMILY_UUID } });
  const res = await handleManualPayment({
    method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(),
    actor: actor('admin'),
    body: body({ method: 'check', checkNumber: '1042', lineItems: [{ category: 'tuition', amountCents: 10000 }, { category: 'retail', amountCents: 3000 }] }) as Record<string, unknown>,
    pool, env: { MANUAL_PAYMENTS_ENABLED: '1' },
  });
  assert.equal(res.status, 201);
  const b = res.body as Record<string, unknown>;
  assert.equal(b.persisted, true);
  assert.equal(b.charged, false);
  assert.equal(b.rows, 2);
  assert.equal(inserts.length, 2);
  // params: [ref, location, member, family, paidOn, amount, kind, method, label, check, note, source, by]
  assert.equal(inserts[0][0], b.paymentRef);
  assert.equal(inserts[1][0], b.paymentRef);
  assert.deepEqual(log, ['begin', 'commit']);
  assert.equal(inserts[0][3], FAMILY_UUID);
  assert.equal(inserts[0][7], 'check');
  assert.equal(inserts[0][9], '1042');
});

test('gate ON walk-in: inserts with null member/family', async () => {
  const { pool, inserts } = fakePool();
  await handleManualPayment({
    method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(),
    actor: actor('admin'),
    body: body({ memberId: '', locationId: 'eastmad' }) as Record<string, unknown>,
    pool, env: { MANUAL_PAYMENTS_ENABLED: '1' },
  });
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][1], 'eastmad'); // location
  assert.equal(inserts[0][2], null);      // member
  assert.equal(inserts[0][3], null);      // family
});

test('persist refuses a member that is not in the CRM', async () => {
  const { pool } = fakePool({ member: null });
  const draft = buildManualPaymentDraft(body(), TODAY);
  await assert.rejects(
    record(pool, draft, actor('staff')),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('staff cannot record against a member or a school outside their schools', async () => {
  const other = fakePool({ member: { locationId: 'verona', familyId: null } });
  await assert.rejects(
    record(other.pool, buildManualPaymentDraft(body(), TODAY), actor('staff', ['waunakee'])),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  const walkin = fakePool();
  await assert.rejects(
    record(walkin.pool, buildManualPaymentDraft(body({ memberId: '', locationId: 'verona' }), TODAY), actor('staff', ['waunakee'])),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.equal(other.inserts.length + walkin.inserts.length, 0);
});

test('a failed line rolls the whole payment back', async () => {
  const { pool, log } = fakePool({ failInsertAt: 1 });
  const draft = buildManualPaymentDraft(body({ lineItems: [{ category: 'tuition', amountCents: 100 }, { category: 'retail', amountCents: 200 }] }), TODAY);
  await assert.rejects(record(pool, draft, actor('staff')), /insert failed/);
  assert.deepEqual(log, ['begin', 'rollback']);
});

test('listing is scoped to the schools the actor can see; a school-wide list needs finance', async () => {
  const list = (who: Actor, qs: string, pool: SqlPool) => handleManualPayment({
    method: 'GET', parts: ['v1', 'pos', 'manual-payments'], search: new URLSearchParams(qs), actor: who, body: {}, pool, env: {},
  });
  const { pool, reads } = fakePool();
  await assert.rejects(list(actor('staff'), '', pool), (e: unknown) => e instanceof CrmError && e.status === 403);
  await list(actor('staff', ['waunakee']), 'memberId=' + MEMBER_UUID, pool);
  assert.deepEqual(reads[0], [MEMBER_UUID, ['waunakee']]);
  await list({ ...actor('staff', ['waunakee']), canFinance: true }, 'locationId=verona', pool);
  assert.deepEqual(reads[1], [[]]); // an out-of-scope school matches nothing, not everything
});

test('a check number is limited to letters, digits, spaces, and dashes', () => {
  assert.throws(() => buildManualPaymentDraft(body({ method: 'check', checkNumber: 'x:1' }), TODAY), (e: unknown) => e instanceof CrmError && e.code === 'bad_check_number');
});

test('dates: an impossible day and a mistyped year are refused', () => {
  const code = (paidOn: string) => {
    try { buildManualPaymentDraft(body({ paidOn }), TODAY); return 'ok'; } catch (e) { return (e as CrmError).code; }
  };
  assert.equal(code('2026-02-30'), 'bad_date');
  assert.equal(code('2016-12-24'), 'date_too_old');
  assert.equal(code('2021-12-24'), 'ok');
  assert.equal(code(TODAY), 'ok');
});

test('a possible duplicate answers 409 and writes nothing until staff confirm', async () => {
  const imported = [{ paid_on: '2026-12-20', amount_cents: 12000, method_label: 'Check', detail: 'December', name: 'Riley Sample' }];
  const send = (pool: SqlPool, over: Partial<ManualPaymentBody>, flag = '1') => handleManualPayment({
    method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(),
    actor: actor('admin'), body: body(over) as Record<string, unknown>, pool, env: { MANUAL_PAYMENTS_ENABLED: flag },
  });
  const warned = fakePool({ imported });
  const res = await send(warned.pool, {});
  assert.equal(res.status, 409);
  const b = res.body as { error: { code: string }; persisted: boolean; charged: boolean; duplicates: unknown[] };
  assert.equal(b.error.code, 'possible_duplicate');
  assert.equal(b.persisted, false);
  assert.equal(b.charged, false);
  assert.deepEqual(b.duplicates, [{ source: 'gymdesk', paidOn: '2026-12-20', amountCents: 12000, name: 'Riley Sample', method: 'Check', detail: 'December' }]);
  assert.equal(warned.inserts.length, 0);

  // Only a real `true` confirms, so a stray string cannot skip the warning.
  assert.equal((await send(warned.pool, { confirmDuplicate: 'true' as unknown as boolean })).status, 409);
  assert.equal((await send(warned.pool, { confirmDuplicate: true })).status, 201);
  assert.equal(warned.inserts.length, 1);

  // Gate off stays a draft even with a confirmation, and nothing is written.
  const off = fakePool({ imported });
  assert.equal((await send(off.pool, { confirmDuplicate: true }, '0')).status, 200);
  assert.equal(off.inserts.length, 0);
});
