/**
 * Bulk "collect cards" campaign — the cutover tool on top of card-update links
 * (src/card-update-links.ts). DB-free via a stateful mock pool. Proves: bulk-issue targets
 * an explicit member list or a whole school; it is gated the same as a single link (off ⇒
 * disabled, nothing written); a card payload is refused; school scope is enforced; the
 * campaign status counts a member's latest link; and every response is charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { handleCardUpdateLinks, isCardUpdateLinksPath } from '../src/card-update-links.ts';

const root = dirname(fileURLToPath(import.meta.url));
const M1 = '00000000-0000-4000-8000-000000000001';
const M2 = '00000000-0000-4000-8000-000000000002';
const MV = '00000000-0000-4000-8000-0000000000v1'.replace('v', 'a');

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool() {
  const links: Record<string, any>[] = [];
  const members: Record<string, string> = { [M1]: 'waunakee', [M2]: 'waunakee', [MV]: 'verona' };
  return {
    _links: links,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from members where id = any/i.test(sql)) {
        const ids = params[0] as string[];
        return { rows: ids.filter(id => members[id]).map(id => ({ id, location_id: members[id] })), rowCount: 0 };
      }
      if (/from members where location_id/i.test(sql)) {
        const loc = params[0] as string;
        const rows = Object.entries(members).filter(([, l]) => l === loc).map(([id, l]) => ({ id, location_id: l }));
        return { rows, rowCount: rows.length };
      }
      if (/from members where id = \$1/i.test(sql)) {
        const loc = members[params[0] as string];
        return { rows: loc ? [{ id: params[0], first_name: 'X', last_name: 'Y', location_id: loc }] : [], rowCount: loc ? 1 : 0 };
      }
      if (/from card_update_links where token/i.test(sql)) { const r = links.find(l => l.token === params[0]); return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }; }
      if (/^\s*insert into card_update_links/i.test(sql)) {
        const [token, member_id] = params as any[];
        const row = { token, member_id, status: 'pending', created_by: null, created_at: new Date(), expires_at: params[3], used_at: null, processor_ref: null };
        links.push(row); return { rows: [row], rowCount: 1 };
      }
      // Campaign status join: return each member's latest link (mock: just return all links with member location).
      if (/join members m on m\.id = l\.member_id/i.test(sql)) {
        const scope = params.find(p => Array.isArray(p)) as string[] | undefined;
        const rows = links
          .filter(l => !scope || scope.includes(members[l.member_id]))
          .map(l => ({ status: l.status, expires_at: l.expires_at }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _links: any[] };
}

test('path matches bulk + campaign', () => {
  assert.equal(isCardUpdateLinksPath('POST', ['v1', 'card-update-links', 'bulk']), true);
  assert.equal(isCardUpdateLinksPath('GET', ['v1', 'card-update-links', 'campaign']), true);
});

test('bulk is gated off: disabled, nothing written, but reports the request size', async () => {
  const p = pool() as any;
  const res = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links', 'bulk'], actor: actor('admin'), body: { school: 'waunakee' }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '0' } });
  assert.equal((res.body as any).disabled, true);
  assert.equal((res.body as any).requested, 2);
  assert.equal((res.body as any).issued, 0);
  assert.equal(p._links.length, 0);
});

test('bulk by school issues a link per member when enabled; never charges', async () => {
  const p = pool() as any;
  const res = await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links', 'bulk'], actor: actor('admin'), body: { school: 'waunakee' }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  assert.equal((res.body as any).issued, 2);
  assert.equal((res.body as any).charged, false);
  assert.equal((res.body as any).links.length, 2);
  assert.equal(p._links.length, 2);
});

test('bulk by memberIds enforces school scope', async () => {
  const p = pool() as any;
  // A staff member in waunakee cannot target a verona member.
  await assert.rejects(
    () => handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links', 'bulk'], actor: actor('staff', ['waunakee']), body: { memberIds: [M1, MV] }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('bulk refuses a card payload and an empty scope', async () => {
  const p = pool() as any;
  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(
    () => handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links', 'bulk'], actor: actor('admin'), body: { school: 'waunakee', note: testCard }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
  await assert.rejects(
    () => handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links', 'bulk'], actor: actor('admin'), body: {}, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('campaign status counts links by effective status (read, ungated)', async () => {
  const p = pool() as any;
  await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links', 'bulk'], actor: actor('admin'), body: { school: 'waunakee' }, pool: p, env: { CARD_UPDATE_LINKS_ENABLED: '1' } });
  p._links[0].status = 'used';
  const search = new URLSearchParams({ school: 'waunakee' });
  const res = await handleCardUpdateLinks({ method: 'GET', parts: ['v1', 'card-update-links', 'campaign'], search, actor: actor('admin'), body: {}, pool: p, env: {} });
  const b = res.body as { used: number; pending: number; expired: number; charged: boolean };
  assert.equal(b.used, 1);
  assert.equal(b.pending, 1);
  assert.equal(b.charged, false);
});

test('staff UI exposes the collect-cards campaign', () => {
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(js, /cardCampaignPanel\(\)/);
  assert.match(js, /\/v1\/card-update-links\/bulk/);
  assert.match(js, /\/v1\/card-update-links\/campaign/);
  assert.match(js, /act === 'cc-issue'/);
});
