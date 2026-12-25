/**
 * Admin / Settings — Sales-tax rates (migration 044's tax_rates, reused as-is).
 * DB-free and network-free (an injected in-memory pg mock that mutates its rows).
 *
 * Proves:
 *   - Only GET /v1/admin/tax-rates is served. The rate is saved in Settings, Payments.
 *   - A login without the Settings right is refused 403.
 *   - The read returns one rate per canonical school (a school with no row is 0% and
 *     not configured) plus the read-only taxable-category reference.
 *   - NOTHING charges: no charge / gateway / invoice SQL is ever issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleAdminSettings,
  isAdminSettingsPath,
  listTaxRates,
} from '../src/admin-settings.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const OFF = { ADMIN_SETTINGS_WRITE_ENABLED: '0' };
const ON = { ADMIN_SETTINGS_WRITE_ENABLED: '1' };

const ADMIN: Actor = {
  role: 'admin', email: 'owner@example.com', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: Math.floor(Date.now() / 1000) + 3600,
};
const STAFF: Actor = {
  role: 'staff', email: 'lead@example.com', locationIds: ['waunakee'], familyIds: [],
  memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600,
};

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, or a draft — never allowed. */
function chargeOrGatewayMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|createtransactionrequest|\bcharge\b|into invoices|into charges|into billing/i.test(s));
}

function makeMock(seed: { rates?: Row[] } = {}) {
  const rates: Row[] = (seed.rates ?? []).map(r => ({ ...r }));
  const seenSql: string[] = [];

  const client: Sql = {
    query: async (sql: string, params: unknown[] = []) => {
      seenSql.push(sql);
      const q = sql.toLowerCase().trim();
      if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

      // Read: distinct-on latest active rate per location.
      if (q.startsWith('select') && q.includes('from tax_rates')) {
        const byLoc: Record<string, Row> = {};
        rates.filter(r => r.active !== false)
          .slice()
          .sort((a, b) => String(b.effective_on).localeCompare(String(a.effective_on)))
          .forEach(r => { if (!byLoc[r.location_id]) byLoc[r.location_id] = r; });
        const rows = Object.values(byLoc);
        return { rows, rowCount: rows.length };
      }

      // Write: upsert on (location_id, effective_on).
      if (q.includes('insert into tax_rates')) {
        const [location_id, rate_bps, jurisdiction, effective_on, active] = params as any[];
        let row = rates.find(r => r.location_id === location_id && String(r.effective_on) === String(effective_on));
        if (row) Object.assign(row, { rate_bps, jurisdiction, active });
        else { row = { location_id, rate_bps, jurisdiction, effective_on, active }; rates.push(row); }
        return { rows: [{ ...row }], rowCount: 1 };
      }

      throw new Error('unexpected sql: ' + sql);
    },
    release() { /* no-op */ },
  };
  const pool = { ...client, connect: async () => client } as unknown as SqlPool;
  return { pool, rates, seenSql };
}

// ===========================================================================
// Path matcher.
// ===========================================================================

test('isAdminSettingsPath matches the tax-rates surface only', () => {
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'tax-rates']), true);
  // Tax is saved in Settings, Payments. This list is read only.
  assert.equal(isAdminSettingsPath('PUT', ['v1', 'admin', 'tax-rates', 'waunakee']), false);
  // No collection write, no per-school POST/DELETE, no GET of one id.
  assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', 'tax-rates']), false);
  assert.equal(isAdminSettingsPath('PUT', ['v1', 'admin', 'tax-rates']), false);
  assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', 'tax-rates', 'waunakee']), false);
  assert.equal(isAdminSettingsPath('DELETE', ['v1', 'admin', 'tax-rates', 'waunakee']), false);
  // Not the finance /v1/tax-rates route (no admin prefix).
  assert.equal(isAdminSettingsPath('GET', ['v1', 'tax-rates']), false);
});

// ===========================================================================
// Read.
// ===========================================================================

test('listTaxRates is admin-only', async () => {
  const { pool } = makeMock();
  await assert.rejects(() => listTaxRates(pool, STAFF, OFF), (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(() => listTaxRates(pool, null, OFF), (e: unknown) => e instanceof CrmError && e.status === 401);
});

test('listTaxRates returns one rate per canonical school; absent ⇒ 0% not configured', async () => {
  const { pool } = makeMock({
    rates: [{ location_id: 'waunakee', rate_bps: 550, jurisdiction: 'WI 5% + Dane 0.5%', effective_on: '2026-01-01', active: true }],
  });
  const res = await listTaxRates(pool, ADMIN, OFF);
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.rates.length, 6);
  const wau = body.rates.find((r: any) => r.locationId === 'waunakee');
  assert.equal(wau.rateBps, 550);
  assert.equal(wau.ratePercent, 5.5);
  assert.equal(wau.configured, true);
  assert.equal(wau.active, true);
  const verona = body.rates.find((r: any) => r.locationId === 'verona');
  assert.equal(verona.rateBps, 0);
  assert.equal(verona.configured, false);
  assert.equal(verona.active, false);
});

test('listTaxRates surfaces the taxable reference straight from the engine', async () => {
  const { pool } = makeMock();
  const body = (await listTaxRates(pool, ADMIN, OFF)).body as any;
  const byCat: Record<string, boolean> = {};
  body.taxableCategories.forEach((c: any) => { byCat[c.category] = c.taxable; });
  assert.equal(byCat['membership'], false); // tuition exempt
  assert.equal(byCat['proshop'], true);     // retail taxable
  assert.equal(byCat['uniform'], true);
});

// ===========================================================================
// Dispatch + nothing charges.
// ===========================================================================

test('the school tax list is read only and never issues a charge', async () => {
  const { pool, rates, seenSql } = makeMock();
  const getRes = await handleAdminSettings({
    method: 'GET', parts: ['v1', 'admin', 'tax-rates'], actor: ADMIN, body: {}, pool, env: ON,
  });
  assert.equal(getRes.status, 200);
  await assert.rejects(
    () => handleAdminSettings({
      method: 'PUT', parts: ['v1', 'admin', 'tax-rates', 'verona'], actor: ADMIN,
      body: { ratePercent: 5, jurisdiction: 'WI' }, pool, env: ON,
    }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  assert.equal(rates.length, 0);
  assert.equal(chargeOrGatewayMarkers(seenSql), false);
});
