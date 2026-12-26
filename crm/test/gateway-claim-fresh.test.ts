/**
 * A database helper between the Worker and Postgres may keep the answer of a plain SELECT for a minute.
 * One that asks now() is never kept. What is read about a claim decides if a card is charged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoCardCharge, earlierCash } from '../src/earlier-charge.ts';
import { sqlClaimStore } from '../src/gateway-claim.ts';
import { readEventOrder } from '../src/event-orders.ts';
import { readPartyOrder } from '../src/party-orders.ts';

/** Answers like a helper that keeps every answer it may keep. */
function keeper() {
  const row = { idempotency_key: 'pos:sample-1', kind: 'charge', location_id: 'waunakee', amount_cents: 5000, invoice_number: 'inv1', status: 'pending', attempt_count: 1, automatic_retries: 0 };
  const kept = new Map<string, unknown>();
  const reads: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (/^\s*update/i.test(sql)) { row.status = String(params[1]); return { rows: [], rowCount: 1 }; }
    reads.push(sql);
    const key = sql + JSON.stringify(params);
    // An order whose answer is not known yet, so its claim is looked at.
    const order = { status: 'checking', details: {}, quote: {}, attendees: [], buyer_email: 'pat@example.test', created_at: '2027-01-05T12:00:00Z' };
    const answer = { rows: [/from (event|party)_orders/.test(sql) ? order : { ...row }], rowCount: 1 };
    if (/\bnow\(\)/.test(sql)) return answer;
    if (!kept.has(key)) kept.set(key, answer);
    return kept.get(key) as typeof answer;
  };
  return { db: { query } as any, reads };
}

test('a claim that was just saved is read as it is now, not as it was a moment ago', async () => {
  const { db } = keeper();
  const store = sqlClaimStore(db);
  assert.equal((await store.get('pos:sample-1'))?.status, 'pending');
  await store.update('pos:sample-1', { status: 'approved', transactionId: '60000000001' });
  assert.equal((await store.get('pos:sample-1'))?.status, 'approved', 'a second press must see that the card was charged');
  await store.update('pos:sample-1', { needsStaff: true });
  assert.equal((await store.get('pos:sample-1'))?.status, 'approved', 'and a later save must not put the old answer back');
});

test('the other looks that decide whether money is taken are never kept either', async () => {
  const { db, reads } = keeper();
  await assertNoCardCharge(db, 'pos:sample-1').catch(() => undefined);
  await earlierCash(db, 'pos:sample-1');
  await readEventOrder(db, 'event:sample-0000000001');
  await readPartyOrder(db, 'party:sample-0000000001');
  const looks = reads.filter(sql => /from (billing_gateway_claims|manual_payments)/.test(sql));
  assert.equal(looks.length, 4);
  for (const sql of looks) assert.match(sql, /now\(\) is not null/);
});
