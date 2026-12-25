/**
 * GymDesk history importer v2 (src/gymdesk-history-import.ts). The normalizer is pure; the
 * handler is DB-free via a stateful mock pool (external_ids for member/rank-event/attendance/
 * note mapping, ranks lookup, pro_shop_items by sku). Proves: validation + card-guard;
 * admin-only; dryRun previews totals; the GYMDESK_IMPORT_ENABLED gate; a real import creates
 * rank events / attendance / notes / products, skips unknown members and ranks, a re-run
 * UPDATES (no duplicates); charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { normalizeGymdeskHistory, handleGymdeskHistoryImport, isGymdeskHistoryImportPath } from '../src/gymdesk-history-import.ts';

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const PAYLOAD = {
  ranks: [
    { gymdeskId: 're-1', memberGymdeskId: 'm-1', program: 'songahm', rank: 'Orange', awardedOn: '2025-03-01' },
    { gymdeskId: 're-2', memberGymdeskId: 'm-missing', rank: 'Yellow', awardedOn: '2025-04-01' }, // unknown member
    { gymdeskId: 're-3', memberGymdeskId: 'm-1', rank: 'Nonexistent Belt', awardedOn: '2025-05-01' }, // unknown rank
  ],
  attendance: [
    { gymdeskId: 'at-1', memberGymdeskId: 'm-1', locationId: 'waunakee', attendedOn: '2025-06-01', status: 'present' },
  ],
  notes: [
    { gymdeskId: 'nt-1', memberGymdeskId: 'm-1', body: 'Great kid, works hard', pinned: true },
  ],
  products: [
    { sku: 'tkd-belt-white', name: 'White Belt', brand: 'lvlup', category: 'belts', description: 'Standard white belt', priceCents: 500, fulfillmentModes: ['studio_pickup'] },
  ],
};

/** Mock pool: m-1 maps to a member, m-missing does not; 'songahm'/'Orange' resolves a rank. */
function pool() {
  const ext: Record<string, any>[] = [{ entity_type: 'member', entity_id: 'member-1', value: 'm-1' }];
  const rankEvents: any[] = [], attendance: any[] = [], notes: any[] = [], products: any[] = [];
  let seq = 0;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const run = async (sql: string, params: unknown[] = []) => {
    if (/begin|commit|rollback/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/select entity_id from external_ids/i.test(sql)) { const r = ext.find(e => e.entity_type === params[0] && e.value === params[1]); return { rows: r ? [{ entity_id: r.entity_id }] : [], rowCount: r ? 1 : 0 }; }
    if (/select id from ranks/i.test(sql)) { return /orange/i.test(String(params[1])) && params[0] === 'songahm' ? { rows: [{ id: 'rank-orange' }], rowCount: 1 } : { rows: [], rowCount: 0 }; }
    if (/^\s*insert into member_rank_events/i.test(sql)) { const id = uid(); rankEvents.push({ id }); return { rows: [{ id }], rowCount: 1 }; }
    if (/^\s*insert into attendance/i.test(sql)) { const id = uid(); attendance.push({ id }); return { rows: [{ id }], rowCount: 1 }; }
    if (/^\s*insert into member_notes/i.test(sql)) { const id = uid(); notes.push({ id }); return { rows: [{ id }], rowCount: 1 }; }
    if (/select id from pro_shop_items/i.test(sql)) { const r = products.find(p => p.sku === params[0]); return { rows: r ? [{ id: r.id }] : [], rowCount: r ? 1 : 0 }; }
    if (/^\s*insert into pro_shop_items/i.test(sql)) { products.push({ id: uid(), sku: params[0] }); return { rows: [], rowCount: 1 }; }
    if (/^\s*update /i.test(sql)) return { rows: [], rowCount: 1 };
    if (/^\s*insert into external_ids/i.test(sql)) { ext.push({ entity_type: (sql.match(/values \('(\w+)'/) || [])[1], entity_id: params[0], value: params[1] }); return { rows: [], rowCount: 1 }; }
    return { rows: [], rowCount: 0 };
  };
  const api: any = { _ranks: rankEvents, _att: attendance, _notes: notes, _products: products, query: run, connect: async () => ({ query: run, release() {} }) };
  return api as SqlPool & { _ranks: any[]; _att: any[]; _notes: any[]; _products: any[] };
}

test('path helper', () => {
  assert.equal(isGymdeskHistoryImportPath('POST', ['v1', 'import', 'gymdesk', 'history']), true);
  assert.equal(isGymdeskHistoryImportPath('POST', ['v1', 'import', 'gymdesk', 'classes']), false);
  assert.equal(isGymdeskHistoryImportPath('POST', ['v1', 'import', 'gymdesk']), false);
});

test('normalizer validates each section', () => {
  const h = normalizeGymdeskHistory(PAYLOAD);
  assert.equal(h.ranks.length, 3);
  assert.equal(h.ranks[0].program, 'songahm');
  assert.equal(h.attendance[0].status, 'present');
  assert.equal(h.notes[0].pinned, true);
  assert.equal(h.products[0].fulfillmentModes[0], 'studio_pickup');
});

test('normalizer rejects bad rows + card payloads', () => {
  assert.throws(() => normalizeGymdeskHistory({ products: [{ sku: 'X', name: 'a', brand: 'lvlup', priceCents: 1 }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_sku');
  assert.throws(() => normalizeGymdeskHistory({ products: [{ sku: 'ok-sku', name: 'a', brand: 'acme', priceCents: 1 }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_brand');
  assert.throws(() => normalizeGymdeskHistory({ notes: [{ gymdeskId: 'n', memberGymdeskId: 'm', body: 'call ' + 'tel' + ':555' }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_note');
  assert.throws(() => normalizeGymdeskHistory({ attendance: [{ gymdeskId: 'a', memberGymdeskId: 'm', locationId: 'nowhere', attendedOn: '2025-01-01' }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_location');
  const testCard = '4111' + '1111' + '1111' + '1111';
  assert.throws(() => normalizeGymdeskHistory({ notes: [{ gymdeskId: 'n', memberGymdeskId: 'm', body: testCard }] }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('non-admin refused', async () => {
  await assert.rejects(
    () => handleGymdeskHistoryImport({ actor: actor('staff'), body: PAYLOAD, pool: pool(), env: { GYMDESK_IMPORT_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('dryRun previews; gated off disabled; enabled imports + skips + re-run updates, and products keep staff edits', async () => {
  const p = pool() as any;
  const dry = await handleGymdeskHistoryImport({ actor: actor('admin'), body: { ...PAYLOAD, dryRun: true }, pool: p, env: { GYMDESK_IMPORT_ENABLED: '0' } });
  assert.equal((dry.body as any).preview.ranks.total, 3);
  assert.equal(p._ranks.length, 0);

  const off = await handleGymdeskHistoryImport({ actor: actor('admin'), body: PAYLOAD, pool: p, env: { GYMDESK_IMPORT_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal(p._ranks.length, 0);

  const on = await handleGymdeskHistoryImport({ actor: actor('admin'), body: PAYLOAD, pool: p, env: { GYMDESK_IMPORT_ENABLED: '1' } });
  const b = on.body as any;
  assert.equal(b.ranks.created, 1);                 // re-1 only
  assert.equal(b.ranks.skippedUnknownMember, 1);    // re-2
  assert.equal(b.ranks.skippedUnknownRank, 1);      // re-3
  assert.equal(b.attendance.created, 1);
  assert.equal(b.notes.created, 1);
  assert.equal(b.products.created, 1);
  assert.equal(b.charged, false);
  assert.equal(p._ranks.length, 1);
  assert.equal(p._products.length, 1);

  const rerun = await handleGymdeskHistoryImport({ actor: actor('admin'), body: PAYLOAD, pool: p, env: { GYMDESK_IMPORT_ENABLED: '1' } });
  const r = rerun.body as any;
  assert.equal(r.ranks.created, 0);
  assert.equal(r.ranks.updated, 1);
  assert.equal(r.attendance.updated, 1);
  assert.equal(r.notes.updated, 1);
  assert.equal(r.products.updated, 0);
  assert.equal(r.products.kept, 1);
  assert.equal(p._ranks.length, 1);     // no duplicate
  assert.equal(p._products.length, 1);  // no duplicate
  const replace = await handleGymdeskHistoryImport({ actor: actor('admin'), body: { ...PAYLOAD, overwriteProducts: true }, pool: p, env: { GYMDESK_IMPORT_ENABLED: '1' } });
  assert.equal((replace.body as any).products.updated, 1);
});

test('admin UI previews history imports', () => {
  const js = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../ui/staff.js'), 'utf8');
  assert.match(js, /\/v1\/import\/gymdesk\/history/);
  assert.match(js, /act === 'gd-preview-history'/);
});
