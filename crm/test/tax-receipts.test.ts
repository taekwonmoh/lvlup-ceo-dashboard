/**
 * Sales tax & compliant receipts (ops-tax). DB-free and network-free.
 *
 * Two halves, both proven safe/inert by default:
 *   - The PURE cores (computeTax / assembleReceipt / receiptNumber / taxability).
 *     Only taxable lines are taxed; a zero rate (or no rate) taxes nothing; rounding
 *     is per-line, deterministic, and reconciles (total = subtotal + tax); tax is
 *     SEPARATELY STATED on the assembled receipt; an explicit per-line flag beats the
 *     category default and nothing is ever taxed on a guess.
 *   - The ROUTE (handleTaxReceipts) through an injected in-memory Postgres mock:
 *     read/set a location's rate (set is finance-scoped), and issue a receipt that
 *     computes tax SERVER-SIDE from the seeded rate, writes the receipt + its line
 *     items, is idempotent on retry, and is refused for plain staff / a family actor
 *     / an unknown school or member. With NO rate seeded, a receipt issues with 0 tax
 *     — the "inert by data" posture. Nothing here charges a card or touches a gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assembleReceipt,
  brandForLocation,
  categoryTaxableDefault,
  computeTax,
  handleTaxReceipts,
  isTaxReceiptPath,
  locationLabel,
  receiptDedupeKey,
  receiptNumber,
} from '../src/tax.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// ===========================================================================
// Part A — the pure cores (no DB, no env)
// ===========================================================================

test('isTaxReceiptPath matches the tax-rate and receipt routes only', () => {
  assert.equal(isTaxReceiptPath('GET', ['v1', 'tax-rates']), true);
  assert.equal(isTaxReceiptPath('PUT', ['v1', 'tax-rates']), true);
  assert.equal(isTaxReceiptPath('POST', ['v1', 'tax-rates']), true);
  assert.equal(isTaxReceiptPath('POST', ['v1', 'receipts']), true);
  assert.equal(isTaxReceiptPath('GET', ['v1', 'receipts']), false);
  assert.equal(isTaxReceiptPath('DELETE', ['v1', 'tax-rates']), false);
  assert.equal(isTaxReceiptPath('POST', ['v1', 'tax-rates', 'x']), false);
  assert.equal(isTaxReceiptPath('POST', ['v1', 'taxes']), false);
});

test('taxability defaults: tuition/membership exempt, retail taxable, unknown exempt', () => {
  assert.equal(categoryTaxableDefault('membership'), false);
  assert.equal(categoryTaxableDefault('tuition'), false);
  assert.equal(categoryTaxableDefault('proshop'), true);
  assert.equal(categoryTaxableDefault('merch'), true);
  assert.equal(categoryTaxableDefault('uniform'), true);
  assert.equal(categoryTaxableDefault('gear'), true);
  assert.equal(categoryTaxableDefault('party'), false); // gray-area default exempt
  assert.equal(categoryTaxableDefault('something-weird'), false); // unknown ⇒ exempt
  assert.equal(categoryTaxableDefault(null), false);
  assert.equal(categoryTaxableDefault(undefined), false);
  assert.equal(categoryTaxableDefault('ProShop'), true); // case-insensitive
});

test('computeTax taxes only taxable lines and reconciles', () => {
  const r = computeTax(
    [
      { description: 'Monthly tuition', quantity: 1, unitAmountCents: 15000, category: 'membership' },
      { description: 'Youth gi', quantity: 2, unitAmountCents: 4500, category: 'uniform' },
    ],
    550, // 5.5%
  );
  // tuition exempt; gi 2×4500 = 9000, tax = round(9000*550/10000)=round(495)=495
  assert.equal(r.subtotalCents, 15000 + 9000);
  assert.equal(r.lines[0].taxCents, 0);
  assert.equal(r.lines[0].taxable, false);
  assert.equal(r.lines[1].taxable, true);
  assert.equal(r.lines[1].taxCents, 495);
  assert.equal(r.taxCents, 495);
  assert.equal(r.totalCents, r.subtotalCents + r.taxCents);
});

test('computeTax with a zero rate (or no rate) taxes nothing', () => {
  const lines = [{ description: 'Belt', quantity: 1, unitAmountCents: 1200, category: 'proshop' }];
  const r = computeTax(lines, 0);
  assert.equal(r.taxCents, 0);
  assert.equal(r.lines[0].taxable, true); // still a taxable line…
  assert.equal(r.lines[0].taxCents, 0); // …but 0 at a 0 rate
  assert.equal(r.totalCents, r.subtotalCents);
});

test('computeTax rounds each taxable line half-away-from-zero, independently', () => {
  // Two 10¢ taxable lines at 5%: each 0.5¢ → rounds UP to 1¢ → total tax 2¢.
  // (Rounding the 20¢ subtotal once would give 1¢; per-line rounding is the choice.)
  const r = computeTax(
    [
      { description: 'Sticker A', quantity: 1, unitAmountCents: 10, taxable: true },
      { description: 'Sticker B', quantity: 1, unitAmountCents: 10, taxable: true },
    ],
    500,
  );
  assert.equal(r.lines[0].taxCents, 1);
  assert.equal(r.lines[1].taxCents, 1);
  assert.equal(r.taxCents, 2);
  // A line just under the half rounds down: 9¢ at 5% = 0.45 → 0.
  const under = computeTax([{ description: 'x', quantity: 1, unitAmountCents: 9, taxable: true }], 500);
  assert.equal(under.taxCents, 0);
});

test('computeTax lets an explicit per-line taxable flag override the category default', () => {
  // A "party" line (default exempt) explicitly marked taxable IS taxed.
  const taxed = computeTax([{ description: 'Party package', quantity: 1, unitAmountCents: 20000, category: 'party', taxable: true }], 500);
  assert.equal(taxed.lines[0].taxCents, 1000);
  // A "proshop" line (default taxable) explicitly marked exempt is NOT taxed.
  const exempt = computeTax([{ description: 'Promo tee', quantity: 1, unitAmountCents: 20000, category: 'proshop', taxable: false }], 500);
  assert.equal(exempt.lines[0].taxCents, 0);
});

test('computeTax rejects malformed lines', () => {
  assert.throws(() => computeTax([], 500), (e: unknown) => e instanceof CrmError && e.code === 'no_line_items');
  assert.throws(
    () => computeTax([{ description: '', quantity: 1, unitAmountCents: 100 }], 500),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_line',
  );
  assert.throws(
    () => computeTax([{ description: 'x', quantity: 0, unitAmountCents: 100 }], 500),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_line',
  );
  assert.throws(
    () => computeTax([{ description: 'x', quantity: 1, unitAmountCents: -5 }], 500),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_line',
  );
  assert.throws(() => computeTax([{ description: 'x', quantity: 1, unitAmountCents: 100 }], 20000), (e: unknown) => e instanceof CrmError && e.code === 'bad_rate');
});

test('assembleReceipt is itemized with tax separately stated and reconciling totals', () => {
  const computed = computeTax(
    [
      { description: 'Monthly tuition', quantity: 1, unitAmountCents: 15000, category: 'membership' },
      { description: 'Rash guard', quantity: 1, unitAmountCents: 4000, category: 'proshop' },
    ],
    550,
  );
  const r = assembleReceipt({
    seller: { locationId: 'waunakee', locationName: locationLabel('waunakee'), brand: brandForLocation('waunakee') },
    receiptNumber: 'WAU-20261202-ABC123',
    occurredOn: '2026-12-02',
    computed,
    jurisdiction: 'WI state 5% + Dane County 0.5%',
    payment: { transId: '40056789012', invoiceNumber: 'inv-9' },
    subject: { familyId: null, memberId: 'm1' },
  });
  // Seller identity present.
  assert.equal(r.seller.brand, 'LVLUP');
  assert.equal(r.seller.locationName, 'LVLUP Waunakee');
  // Itemization carries each line's amount.
  assert.equal(r.lineItems.length, 2);
  assert.equal(r.lineItems[1].lineSubtotalCents, 4000);
  // Tax is its OWN line, separately stated, and labeled with the jurisdiction + rate.
  assert.ok(r.taxLine.description.includes('Sales tax'));
  assert.ok(r.taxLine.description.includes('5.5%'));
  assert.equal(r.taxLine.taxCents, r.taxCents);
  // Totals reconcile and the payment reference is kept.
  assert.equal(r.totalCents, r.subtotalCents + r.taxCents);
  assert.equal(r.payment.transId, '40056789012');
});

test('assembleReceipt shows a zero-tax receipt as "Sales tax (none)"', () => {
  const computed = computeTax([{ description: 'Tuition', quantity: 1, unitAmountCents: 15000, category: 'tuition' }], 0);
  const r = assembleReceipt({
    seller: { locationId: 'goninjaW', locationName: locationLabel('goninjaW'), brand: brandForLocation('goninjaW') },
    receiptNumber: 'GNW-20261202-ZZZ999',
    occurredOn: '2026-12-02',
    computed,
    jurisdiction: null,
    payment: {},
    subject: { familyId: 'f1', memberId: null },
  });
  assert.equal(r.taxCents, 0);
  assert.equal(r.taxLine.description, 'Sales tax (none)');
  assert.equal(r.seller.brand, 'GO NINJA');
  assert.equal(r.totalCents, r.subtotalCents);
});

test('receiptNumber is deterministic & stable for a dedupe key, distinct across keys', () => {
  const a = receiptNumber('waunakee', '2026-12-02', 'receipt:waunakee:f1:-:2026-12-02:19000:abcd');
  const b = receiptNumber('waunakee', '2026-12-02', 'receipt:waunakee:f1:-:2026-12-02:19000:abcd');
  const c = receiptNumber('waunakee', '2026-12-02', 'receipt:waunakee:f1:-:2026-12-02:20000:abcd');
  assert.equal(a, b); // same key ⇒ same number (a retry reproduces it)
  assert.notEqual(a, c);
  assert.match(a, /^WAU-20261202-[0-9A-F]{6}$/);
  assert.match(receiptNumber('eastmad', '2026-01-05', 'k'), /^EMAD-20260105-/);
});

test('receiptDedupeKey: caller key wins; a different sale yields a different key', () => {
  const computed = computeTax([{ description: 'Gi', quantity: 1, unitAmountCents: 4500, category: 'uniform' }], 500);
  const base = { locationId: 'waunakee', familyId: 'f1', memberId: null, occurredOn: '2026-12-02', computed, payment: {} };
  const k1 = receiptDedupeKey({ idempotencyKey: null, ...base });
  const k2 = receiptDedupeKey({ idempotencyKey: null, ...base, payment: { transId: '40056789012' } });
  assert.notEqual(k1, k2); // a different payment ref ⇒ a new receipt
  assert.equal(receiptDedupeKey({ idempotencyKey: 'mine', ...base }), 'k:mine');
});

// ===========================================================================
// Part B — the route (handleTaxReceipts) with an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

function makeMock() {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members = new Map<string, { family_id: string | null }>();
  const families = new Set<string>();
  const rates: Row[] = [];
  const settings: Row[] = [];
  const receipts: Row[] = [];
  const lineItems: Row[] = [];
  const seenSql: string[] = [];
  const empty = { rows: [] as Row[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;

    if (q.startsWith('select') && q.includes('from sales_tax_settings')) {
      const hit = settings.find(r => r.location_id === String(params[0]));
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    if (q.startsWith('insert into sales_tax_settings')) {
      const [location_id, rate_milli, tuition_on, proshop_on, events_on, parties_on, jurisdiction, actor_email] = params as any[];
      let row = settings.find(r => r.location_id === location_id);
      if (row) Object.assign(row, { rate_milli, tuition_on, proshop_on, events_on, parties_on, jurisdiction, actor_email });
      else {
        row = { location_id, rate_milli, tuition_on, proshop_on, events_on, parties_on, jurisdiction, actor_email };
        settings.push(row);
      }
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('select') && q.includes('from tax_rates')) {
      const [loc, onDate] = params as [string, string];
      const hit = rates
        .filter(r => r.location_id === loc && r.active && r.effective_on <= onDate)
        .sort((a, b) => (a.effective_on < b.effective_on ? 1 : -1))[0];
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    if (q.startsWith('insert into tax_rates')) {
      const [location_id, rate_bps, jurisdiction, effective_on, active, actor_email] = params as any[];
      let row = rates.find(r => r.location_id === location_id && r.effective_on === effective_on);
      if (row) {
        Object.assign(row, { rate_bps, jurisdiction, active, actor_email });
      } else {
        row = { id: uuid(), location_id, rate_bps, jurisdiction, effective_on, active, actor_email };
        rates.push(row);
      }
      return { rows: [row], rowCount: 1 };
    }
    if (q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ id: params[0], family_id: m.family_id }], rowCount: 1 } : empty;
    }
    if (q.includes('from families where id =')) {
      return families.has(String(params[0])) ? { rows: [{ id: params[0] }], rowCount: 1 } : empty;
    }
    if (q.startsWith('select') && q.includes('from receipts where idempotency_key =')) {
      const hit = receipts.find(r => r.idempotency_key === String(params[0]));
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    if (q.startsWith('insert into receipts')) {
      const [receipt_number, location_id, family_id, member_id, occurred_on,
        subtotal_cents, tax_cents, total_cents, applied_rate_bps, jurisdiction,
        original_trans_id, original_invoice_number, , actor_email, idempotency_key] = params as any[];
      if (receipts.some(r => r.idempotency_key === String(idempotency_key))) return empty; // on conflict do nothing
      const row: Row = {
        id: uuid(), receipt_number, location_id, family_id, member_id, occurred_on,
        subtotal_cents, tax_cents, total_cents, applied_rate_bps, jurisdiction,
        original_trans_id, original_invoice_number, actor_email, idempotency_key,
      };
      receipts.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('insert into receipt_line_items')) {
      const [receipt_id, line_no, description, quantity, unit_amount_cents, line_subtotal_cents, taxable, category, tax_cents] = params as any[];
      lineItems.push({ receipt_id, line_no, description, quantity, unit_amount_cents, line_subtotal_cents, taxable, category, tax_cents });
      return empty;
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool, rates, settings, receipts, lineItems, seenSql,
    addMember: (id: string, family_id: string | null) => members.set(id, { family_id }),
    addFamily: (id: string) => families.add(id),
    seedRate: (location_id: string, rate_bps: number, jurisdiction: string, effective_on: string) =>
      rates.push({ id: uuid(), location_id, rate_bps, jurisdiction, effective_on, active: true }),
  };
}

const FAMILY = '00000000-0000-4000-8000-0000000f0001';
const MEMBER = '00000000-0000-4000-8000-0000000a0001';

function financeActor(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function plainStaffActor(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function familyActor(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: [FAMILY], memberId: null, canFinance: false, exp: 9999999999 };
}

function ctx(over: Partial<Parameters<typeof handleTaxReceipts>[0]> & { pool: SqlPool }) {
  return {
    method: 'POST',
    parts: ['v1', 'receipts'],
    search: new URLSearchParams(),
    actor: financeActor(),
    body: {},
    env: {},
    ...over,
  } as Parameters<typeof handleTaxReceipts>[0];
}

test('GET /v1/tax-rates returns the seeded active rate, or 0 when none', async () => {
  const mock = makeMock();
  mock.seedRate('waunakee', 550, 'WI 5.5%', '2026-01-01');
  const got = await handleTaxReceipts(ctx({
    pool: mock.pool, method: 'GET', parts: ['v1', 'tax-rates'],
    search: new URLSearchParams({ locationId: 'waunakee', onDate: '2026-12-02' }),
  }));
  assert.equal(got.status, 200);
  assert.equal((got.body as any).rateBps, 550);
  assert.equal((got.body as any).jurisdiction, 'WI 5.5%');

  const none = await handleTaxReceipts(ctx({
    pool: mock.pool, method: 'GET', parts: ['v1', 'tax-rates'],
    search: new URLSearchParams({ locationId: 'verona' }),
  }));
  assert.equal((none.body as any).rateBps, 0);
  assert.equal((none.body as any).active, false);
});

test('PUT /v1/tax-rates sets a rate (finance); plain staff is refused', async () => {
  const mock = makeMock();
  const set = await handleTaxReceipts(ctx({
    pool: mock.pool, method: 'PUT', parts: ['v1', 'tax-rates'],
    body: { locationId: 'waunakee', rateBps: 550, jurisdiction: 'WI state + Dane County', effectiveOn: '2026-01-01' },
  }));
  assert.equal(set.status, 200);
  assert.equal((set.body as any).rateBps, 550);
  assert.equal(mock.rates.length, 1);

  await assert.rejects(
    handleTaxReceipts(ctx({
      pool: mock.pool, actor: plainStaffActor(), method: 'PUT', parts: ['v1', 'tax-rates'],
      body: { locationId: 'waunakee', rateBps: 550, jurisdiction: 'x' },
    })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('GET /v1/tax-rates is refused for staff who cannot see the school', async () => {
  const mock = makeMock();
  mock.seedRate('verona', 500, 'WI 5%', '2026-01-01');
  await assert.rejects(
    handleTaxReceipts(ctx({
      pool: mock.pool, actor: plainStaffActor(['waunakee']), method: 'GET', parts: ['v1', 'tax-rates'],
      search: new URLSearchParams({ locationId: 'verona' }),
    })),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('POST /v1/receipts issues a compliant receipt, taxing only retail, and writes line items', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  mock.seedRate('waunakee', 550, 'WI state 5% + Dane County 0.5%', '2026-01-01');
  const res = await handleTaxReceipts(ctx({
    pool: mock.pool,
    body: {
      locationId: 'waunakee', memberId: MEMBER, occurredOn: '2026-12-02',
      lineItems: [
        { description: 'Monthly tuition', quantity: 1, unitAmountCents: 15000, category: 'membership' },
        { description: 'Youth gi', quantity: 2, unitAmountCents: 4500, category: 'uniform' },
      ],
      payment: { transId: '40056789012', invoiceNumber: 'inv-9' },
    },
  }));

  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.subtotalCents, 24000);
  assert.equal(body.taxCents, 495); // only the gi is taxed: round(9000*550/10000)
  assert.equal(body.totalCents, 24495);
  assert.equal(body.appliedRateBps, 550);
  assert.equal(body.memberId, MEMBER);
  assert.equal(body.familyId, FAMILY);
  assert.equal(body.idempotent, false);
  // Compliant: itemized + tax separately stated.
  assert.equal(body.receipt.lineItems.length, 2);
  assert.ok(body.receipt.taxLine.description.includes('Sales tax'));
  assert.equal(body.receipt.taxLine.taxCents, 495);
  assert.match(body.receiptNumber, /^WAU-20261202-/);
  // Line items persisted, with the right taxable flags.
  assert.equal(mock.lineItems.length, 2);
  assert.equal(mock.lineItems[0].taxable, false);
  assert.equal(mock.lineItems[1].taxable, true);
  assert.equal(mock.lineItems[1].tax_cents, 495);
  // No charge/gateway SQL whatsoever.
  assert.equal(mock.seenSql.some(s => /charge|gateway|authorize/i.test(s)), false);
});

test('POST /v1/receipts with NO rate seeded issues a 0-tax receipt (inert by data)', async () => {
  const mock = makeMock();
  mock.addFamily(FAMILY);
  const res = await handleTaxReceipts(ctx({
    pool: mock.pool,
    body: {
      locationId: 'deforest', familyId: FAMILY,
      lineItems: [{ description: 'Belt', quantity: 1, unitAmountCents: 1200, category: 'proshop' }],
    },
  }));
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.taxCents, 0);
  assert.equal(body.appliedRateBps, 0);
  assert.equal(body.totalCents, 1200);
  assert.equal(body.receipt.taxLine.description, 'Sales tax (none)');
});

test('POST /v1/receipts is idempotent on a retried identical issue', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  mock.seedRate('waunakee', 500, 'WI 5%', '2026-01-01');
  const payload = {
    locationId: 'waunakee', memberId: MEMBER, occurredOn: '2026-12-02',
    lineItems: [{ description: 'Rash guard', quantity: 1, unitAmountCents: 4000, category: 'proshop' }],
    idempotencyKey: 'sale-abc',
  };
  const first = await handleTaxReceipts(ctx({ pool: mock.pool, body: { ...payload } }));
  const second = await handleTaxReceipts(ctx({ pool: mock.pool, body: { ...payload } }));
  assert.equal(first.status, 201);
  assert.equal((first.body as any).idempotent, false);
  assert.equal(second.status, 200);
  assert.equal((second.body as any).idempotent, true);
  assert.equal((second.body as any).id, (first.body as any).id);
  assert.equal(mock.receipts.length, 1);
  assert.equal(mock.lineItems.length, 1); // line items not re-written on the retry
});

test('POST /v1/receipts enforces the finance scope (plain staff + family actor refused)', async () => {
  const mock = makeMock();
  mock.addMember(MEMBER, FAMILY);
  const payload = {
    locationId: 'waunakee', memberId: MEMBER,
    lineItems: [{ description: 'Gi', quantity: 1, unitAmountCents: 4500, category: 'uniform' }],
  };
  await assert.rejects(
    handleTaxReceipts(ctx({ pool: mock.pool, actor: plainStaffActor(), body: payload })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    handleTaxReceipts(ctx({ pool: mock.pool, actor: familyActor(), body: payload })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.equal(mock.receipts.length, 0);
});

test('POST /v1/receipts refuses an unknown school and an unknown member', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleTaxReceipts(ctx({ pool: mock.pool, body: { locationId: 'eastmadison', memberId: MEMBER, lineItems: [{ description: 'x', quantity: 1, unitAmountCents: 100 }] } })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
  await assert.rejects(
    handleTaxReceipts(ctx({ pool: mock.pool, body: { locationId: 'waunakee', memberId: MEMBER, lineItems: [{ description: 'x', quantity: 1, unitAmountCents: 100 }] } })),
    (e: unknown) => e instanceof CrmError && e.code === 'unknown_member',
  );
});

test('an unauthenticated caller is refused before any DB access', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleTaxReceipts(ctx({ pool: mock.pool, actor: null, body: { locationId: 'waunakee' } })),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  assert.equal(mock.seenSql.length, 0);
});
