/**
 * Billing settings — Sales tax. Per-school rate (up to 3 decimal places) and
 * category switches. Unconfigured schools keep the receipt-engine defaults.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  categoryTaxable,
  categoryTaxableDefault,
  computeTax,
  handleTaxReceipts,
  parseRatePercent,
} from '../src/tax.ts';
import { quotePartyPrice } from '../src/party-flow.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const root = dirname(fileURLToPath(import.meta.url));

test('the preview studio keeps its fee and tax panels; the live desk links to Settings', () => {
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const growth = readFileSync(join(root, '../ui/growth-desk.js'), 'utf8');
  assert.match(staff, /Billing settings/);
  assert.match(staff, /taxPanel/);
  assert.match(growth, /<h2>Sales tax<\/h2>/);
  assert.match(growth, /Save tax settings/);
  assert.match(growth, /Tuition \/ Memberships/);
  assert.match(growth, /Pro Shop Purchases/);
  assert.match(growth, /Events \/ Clinics/);
  assert.match(growth, /Birthday Parties/);
  assert.doesNotMatch(growth, /\/v1\/tax-rates/);
  assert.match(staff, /!settingsDesk\(\) \? window\.CrmGrowth\.feePanel/);
  assert.match(growth, /Sales tax report/);
});

test('parseRatePercent accepts county rates and rejects out-of-range values', () => {
  assert.equal(parseRatePercent('5.5'), 5500);
  assert.equal(parseRatePercent('5.625'), 5625);
  assert.equal(parseRatePercent('0'), 0);
  assert.equal(parseRatePercent('20'), 20000);
  assert.throws(() => parseRatePercent('20.001'), (e: unknown) => e instanceof CrmError && e.code === 'bad_rate');
  assert.throws(() => parseRatePercent('5.6251'), (e: unknown) => e instanceof CrmError && e.code === 'bad_rate');
  assert.throws(() => parseRatePercent('-1'), (e: unknown) => e instanceof CrmError && e.code === 'bad_rate');
});

test('unconfigured computeTax keeps category defaults; saved switches override them', () => {
  const lines = [
    { description: 'Tuition', quantity: 1, unitAmountCents: 20900, category: 'tuition' },
    { description: 'Tee', quantity: 1, unitAmountCents: 4500, category: 'proshop' },
    { description: 'Clinic', quantity: 1, unitAmountCents: 8000, category: 'clinic' },
    { description: 'Party', quantity: 1, unitAmountCents: 21900, category: 'party' },
  ];
  const plain = computeTax(lines, 550);
  assert.equal(plain.lines[0].taxable, false);
  assert.equal(plain.lines[1].taxable, true);
  assert.equal(plain.lines[2].taxable, false);
  assert.equal(plain.lines[3].taxable, false);
  assert.equal(plain.taxCents, 248); // round(4500 * 550 / 10000)

  const saved = computeTax(lines, 0, {
    rateMilli: 5625,
    categories: { tuition: false, proshop: true, events: true, parties: false },
  });
  assert.equal(saved.lines[1].taxCents, 253); // round(4500 * 5625 / 100000)
  assert.equal(saved.lines[2].taxable, true);
  assert.equal(saved.lines[2].taxCents, 450); // round(8000 * 5625 / 100000)
  assert.equal(saved.taxCents, 703);
  assert.equal(categoryTaxable('clinic', { tuition: false, proshop: true, events: true, parties: false }), true);
  assert.equal(categoryTaxableDefault('clinic'), false);
});

test('party quotes stay untaxed until saved settings turn parties on', () => {
  const plain = quotePartyPrice('goninjaW');
  assert.equal(plain.taxCents, 0);
  const taxed = quotePartyPrice('goninjaW', 0, false, {
    rateMilli: 5500,
    categories: { tuition: false, proshop: true, events: false, parties: true },
  });
  assert.ok(taxed.taxCents > 0);
});

type Row = Record<string, any>;

function makeMock() {
  const rates: Row[] = [];
  const settings: Row[] = [];
  const empty = { rows: [] as Row[], rowCount: 0 };
  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase().trim();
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
      if (row) Object.assign(row, { rate_bps, jurisdiction, active, actor_email });
      else {
        row = { location_id, rate_bps, jurisdiction, effective_on, active, actor_email };
        rates.push(row);
      }
      return { rows: [row], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as SqlPool;
  return { pool, rates, settings };
}

function financeActor(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}

test('PUT /v1/tax-rates saves a 5.625% school rate and category switches', async () => {
  const mock = makeMock();
  const set = await handleTaxReceipts({
    pool: mock.pool,
    method: 'PUT',
    parts: ['v1', 'tax-rates'],
    search: new URLSearchParams(),
    actor: financeActor(),
    body: {
      locationId: 'waunakee',
      ratePercent: 5.625,
      jurisdiction: 'LVLUP Waunakee sales tax',
      categories: { tuition: false, proshop: true, events: true, parties: false },
    },
    env: {},
  });
  assert.equal(set.status, 200);
  assert.equal((set.body as any).ratePercent, 5.625);
  assert.equal((set.body as any).rateMilli, 5625);
  assert.equal((set.body as any).categories.events, true);
  assert.equal((set.body as any).charged, false);
  assert.equal(mock.settings.length, 1);
  assert.equal(mock.rates[0].rate_bps, 563);

  const listed = await handleTaxReceipts({
    pool: mock.pool,
    method: 'GET',
    parts: ['v1', 'tax-rates'],
    search: new URLSearchParams(),
    actor: financeActor(),
    body: {},
    env: {},
  });
  const waunakee = ((listed.body as any).rates as any[]).find(row => row.locationId === 'waunakee');
  const verona = ((listed.body as any).rates as any[]).find(row => row.locationId === 'verona');
  assert.equal(waunakee.ratePercent, 5.625);
  assert.equal(waunakee.configured, true);
  assert.equal(verona.rateBps, 0);
  assert.equal(verona.configured, false);
  assert.equal(verona.categories.proshop, true);
});

test('PUT /v1/tax-rates refuses a Billing rate above 20%', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleTaxReceipts({
      pool: mock.pool,
      method: 'PUT',
      parts: ['v1', 'tax-rates'],
      search: new URLSearchParams(),
      actor: financeActor(),
      body: { locationId: 'waunakee', ratePercent: 20.5, categories: { proshop: true } },
      env: {},
    }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_rate',
  );
  assert.equal(mock.settings.length, 0);
});
