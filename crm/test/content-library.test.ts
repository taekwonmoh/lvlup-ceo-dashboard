/**
 * Rank-gated content library (src/content-library.ts). The visibility filter is pure; the
 * handler is DB-free via a stateful mock pool. Proves: a member sees only shared + their-
 * system items at/below their rank; staff see all with a lock flag; the
 * CONTENT_LIBRARY_ENABLED write gate (off ⇒ disabled, nothing written); card payloads
 * refused; charged:false; and the migration is additive/dev-only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { visibleContent, handleContent, isContentPath, contentLibraryEnabled, type ContentItem } from '../src/content-library.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: ['waunakee'], familyIds: ['f1'], memberId: 'mem', canFinance: false, exp: 9999999999 };
}

const ITEMS: ContentItem[] = [
  { id: 'a', title: 'Everyone basics', kind: 'video', url: null, vimeoId: '1', system: 'shared', minRankIndex: 0, active: true, sortOrder: 0 },
  { id: 'b', title: 'TKD white form', kind: 'video', url: null, vimeoId: '2', system: 'taekwondo', minRankIndex: 0, active: true, sortOrder: 1 },
  { id: 'c', title: 'TKD blue form', kind: 'video', url: null, vimeoId: '3', system: 'taekwondo', minRankIndex: 40, active: true, sortOrder: 2 },
  { id: 'd', title: 'Tigers only', kind: 'document', url: 'https://x/y', vimeoId: null, system: 'tigers', minRankIndex: 0, active: true, sortOrder: 3 },
  { id: 'e', title: 'Inactive', kind: 'link', url: 'https://x/z', vimeoId: null, system: 'shared', minRankIndex: 0, active: false, sortOrder: 4 },
];

test('path + flag helpers', () => {
  assert.equal(isContentPath('GET', ['v1', 'content']), true);
  assert.equal(isContentPath('POST', ['v1', 'content']), true);
  assert.equal(isContentPath('DELETE', ['v1', 'content', 'x']), true);
  assert.equal(contentLibraryEnabled({ CONTENT_LIBRARY_ENABLED: '1' }), true);
});

test('visibility: shared + own system at/below rank; nothing inactive', () => {
  // A taekwondo student at rank 10 sees a + b (not c @40, not d tigers, not e inactive).
  assert.deepEqual(visibleContent(ITEMS, 'taekwondo', 10).map(i => i.id), ['a', 'b']);
  // At rank 50 the blue form unlocks.
  assert.deepEqual(visibleContent(ITEMS, 'taekwondo', 50).map(i => i.id), ['a', 'b', 'c']);
  // A tigers student sees shared + tigers only.
  assert.deepEqual(visibleContent(ITEMS, 'tigers', 99).map(i => i.id), ['a', 'd']);
});

function pool() {
  const items: Record<string, any>[] = [];
  let seq = 0;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  return {
    _items: items,
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into content_items/i.test(sql)) {
        const [title, kind, url, vimeo_id, system, min_rank_index, sort_order] = params as any[];
        const r = { id: uid(), title, kind, url, vimeo_id, system, min_rank_index, sort_order, active: true };
        items.push(r); return { rows: [r], rowCount: 1 };
      }
      if (/from content_items/i.test(sql)) return { rows: items.slice(), rowCount: items.length };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _items: any[] };
}

test('members read only their unlocked items; reads are ungated', async () => {
  const p = pool() as any;
  // Seed two items directly.
  p._items.push({ id: 'i1', title: 'Shared', kind: 'video', url: null, vimeo_id: '1', system: 'shared', min_rank_index: 0, active: true, sort_order: 0 });
  p._items.push({ id: 'i2', title: 'High TKD', kind: 'video', url: null, vimeo_id: '2', system: 'taekwondo', min_rank_index: 90, active: true, sort_order: 1 });
  const res = await handleContent({ method: 'GET', parts: ['v1', 'content'], search: new URLSearchParams({ system: 'taekwondo', rankIndex: '10' }), actor: actor('member'), body: {}, pool: p, env: {} });
  const b = res.body as { items: Array<{ id: string }>; charged: boolean };
  assert.equal(b.items.length, 1); // only the shared one unlocks at rank 10
  assert.equal(b.items[0].id, 'i1');
  assert.equal(b.charged, false);
});

test('staff see all items with a lock flag', async () => {
  const p = pool() as any;
  p._items.push({ id: 'i1', title: 'Shared', kind: 'video', url: null, vimeo_id: '1', system: 'shared', min_rank_index: 0, active: true, sort_order: 0 });
  p._items.push({ id: 'i2', title: 'High TKD', kind: 'video', url: null, vimeo_id: '2', system: 'taekwondo', min_rank_index: 90, active: true, sort_order: 1 });
  const res = await handleContent({ method: 'GET', parts: ['v1', 'content'], search: new URLSearchParams({ system: 'taekwondo', rankIndex: '10' }), actor: actor('admin'), body: {}, pool: p, env: {} });
  const b = res.body as { items: Array<{ id: string; lockedForRank: boolean | null }> };
  assert.equal(b.items.length, 2);
  assert.equal(b.items.find(i => i.id === 'i2')!.lockedForRank, true);
});

test('create is gated off (disabled, nothing written); on persists; card payload refused', async () => {
  const p = pool() as any;
  const off = await handleContent({ method: 'POST', parts: ['v1', 'content'], actor: actor('admin'), body: { title: 'New', kind: 'video', system: 'shared' }, pool: p, env: { CONTENT_LIBRARY_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal(p._items.length, 0);

  const on = await handleContent({ method: 'POST', parts: ['v1', 'content'], actor: actor('admin'), body: { title: 'New', kind: 'video', system: 'taekwondo', minRankIndex: 20, vimeoId: 'vid' }, pool: p, env: { CONTENT_LIBRARY_ENABLED: '1' } });
  assert.equal((on.body as any).persisted, true);
  assert.equal((on.body as any).charged, false);
  assert.equal(p._items.length, 1);

  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(
    () => handleContent({ method: 'POST', parts: ['v1', 'content'], actor: actor('admin'), body: { title: testCard, kind: 'video' }, pool: p, env: { CONTENT_LIBRARY_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('a member cannot create', async () => {
  await assert.rejects(
    () => handleContent({ method: 'POST', parts: ['v1', 'content'], actor: actor('member'), body: { title: 'x' }, pool: pool(), env: { CONTENT_LIBRARY_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('UI: member library section + staff content admin tab are wired', () => {
  const m = readFileSync(join(root, '../ui/member.js'), 'utf8');
  assert.match(m, /rankLibrarySection\(who\)/);
  assert.match(m, /\/v1\/content\?system=/);
  const s = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(s, /adminContentTab\(\)/);
  assert.match(s, /\/v1\/content/);
  assert.match(s, /CONTENT_LIBRARY_ENABLED=0/);
});

test('migration 102 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/102_content_library.sql'), 'utf8');
  assert.match(sql, /create table if not exists content_items/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
});
