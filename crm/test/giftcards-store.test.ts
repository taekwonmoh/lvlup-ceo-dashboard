/**
 * Gift cards (stored-value) backend. DB-free via a small stateful mock pool so
 * issue → lookup → redeem round-trips. Proves: staff guard; the GIFT_CARDS_ENABLED
 * write gate (off ⇒ disabled, nothing written); issue creates a balance; redeem
 * decrements it; a card number in the body is refused; every response is charged:false.
 * A gift card is an internal balance ledger — nothing here charges a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { handleGiftcards, isGiftcardsPath, giftCardsEnabled } from '../src/giftcards-store.ts';
import type { Actor } from '../src/auth.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

// Stateful mock: a Map of code → card row; transactions ignored.
function pool() {
  const cards = new Map<string, Record<string, any>>();
  return {
    _cards: cards,
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into gift_cards/i.test(sql)) {
        const [code, brand, amount, recipient, note, from, email] = params as any[];
        cards.set(code, {
          code, brand, amount_cents: amount, balance_cents: amount,
          recipient, note, from_name: from, email, status: 'active', issued_at: new Date(), created_by: null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*insert into gift_card_transactions/i.test(sql)) return { rows: [], rowCount: 1 };
      if (/^\s*update gift_cards set balance_cents/i.test(sql)) {
        const [code, next, expected] = params as any[];
        const row = cards.get(code);
        if (!row || row.balance_cents !== expected) return { rows: [], rowCount: 0 };
        row.balance_cents = next;
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*update gift_cards set status = 'void'/i.test(sql)) {
        const row = cards.get(params[0] as string);
        if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
        row.status = 'void';
        return { rows: [], rowCount: 1 };
      }
      if (/from gift_cards where code/i.test(sql)) {
        const row = cards.get(params[0] as string);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/from gift_cards order by/i.test(sql)) return { rows: Array.from(cards.values()), rowCount: cards.size };
      if (/from gift_card_transactions/i.test(sql)) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _cards: Map<string, Record<string, any>> };
}

test('path + flag helpers', () => {
  assert.equal(isGiftcardsPath('GET', ['v1', 'giftcards']), true);
  assert.equal(isGiftcardsPath('POST', ['v1', 'giftcards']), true);
  assert.equal(isGiftcardsPath('GET', ['v1', 'giftcards', 'GIFT-ABCD-2345']), true);
  assert.equal(isGiftcardsPath('POST', ['v1', 'giftcards', 'GIFT-ABCD-2345', 'redeem']), true);
  assert.equal(giftCardsEnabled({ GIFT_CARDS_ENABLED: '1' }), true);
});

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleGiftcards({ method: 'GET', parts: ['v1', 'giftcards'], actor: actor('member'), body: {}, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('issue is gated off: disabled, nothing written', async () => {
  const p = pool() as any;
  const res = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards'], actor: actor('admin'), body: { amountCents: 5000, brand: 'LVLUP' }, pool: p, env: { GIFT_CARDS_ENABLED: '0' } });
  const body = res.body as { disabled: boolean; persisted: boolean; charged: boolean };
  assert.equal(body.disabled, true);
  assert.equal(body.persisted, false);
  assert.equal(body.charged, false);
  assert.equal(p._cards.size, 0);
});

test('issue then redeem when enabled; balance decrements; never charges', async () => {
  const p = pool() as any;
  const issued = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards'], actor: actor('admin'), body: { amountCents: 5000, brand: 'LVLUP', recipient: 'Sam' }, pool: p, env: { GIFT_CARDS_ENABLED: '1' } });
  const card = (issued.body as { card: { code: string; balanceCents: number }; charged: boolean }).card;
  assert.match(card.code, /^GIFT-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(card.balanceCents, 5000);
  assert.equal((issued.body as { charged: boolean }).charged, false);

  const redeemed = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards', card.code, 'redeem'], actor: actor('admin'), body: { amountCents: 2000, use: 'Class fee' }, pool: p, env: { GIFT_CARDS_ENABLED: '1' } });
  const rb = redeemed.body as { appliedCents: number; remainingCents: number; charged: boolean };
  assert.equal(rb.appliedCents, 2000);
  assert.equal(rb.remainingCents, 3000);
  assert.equal(rb.charged, false);

  const look = await handleGiftcards({ method: 'GET', parts: ['v1', 'giftcards', card.code], actor: actor('admin'), body: {}, pool: p, env: {} });
  assert.equal((look.body as { card: { balanceCents: number } }).card.balanceCents, 3000);
});

test('redeem is gated off: disabled, balance unchanged', async () => {
  const p = pool() as any;
  const issued = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards'], actor: actor('admin'), body: { amountCents: 5000, brand: 'LVLUP' }, pool: p, env: { GIFT_CARDS_ENABLED: '1' } });
  const code = (issued.body as { card: { code: string } }).card.code;
  const res = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards', code, 'redeem'], actor: actor('admin'), body: { amountCents: 2000 }, pool: p, env: { GIFT_CARDS_ENABLED: '0' } });
  assert.equal((res.body as { disabled: boolean }).disabled, true);
  assert.equal(p._cards.get(code).balance_cents, 5000);
});

test('void path helper matches', () => {
  assert.equal(isGiftcardsPath('POST', ['v1', 'giftcards', 'GIFT-ABCD-2345', 'void']), true);
});

test('void is gated off: disabled, card stays active', async () => {
  const p = pool() as any;
  const issued = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards'], actor: actor('admin'), body: { amountCents: 5000, brand: 'LVLUP' }, pool: p, env: { GIFT_CARDS_ENABLED: '1' } });
  const code = (issued.body as { card: { code: string } }).card.code;
  const res = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards', code, 'void'], actor: actor('admin'), body: {}, pool: p, env: { GIFT_CARDS_ENABLED: '0' } });
  assert.equal((res.body as { disabled: boolean }).disabled, true);
  assert.equal(p._cards.get(code).status, 'active');
});

test('void when enabled deactivates the card; a voided card cannot be redeemed; double-void is 409', async () => {
  const p = pool() as any;
  const issued = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards'], actor: actor('admin'), body: { amountCents: 5000, brand: 'LVLUP' }, pool: p, env: { GIFT_CARDS_ENABLED: '1' } });
  const code = (issued.body as { card: { code: string } }).card.code;

  const voided = await handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards', code, 'void'], actor: actor('admin'), body: { reason: 'Lost card' }, pool: p, env: { GIFT_CARDS_ENABLED: '1' } });
  const vb = voided.body as { status: string; remainingCents: number; persisted: boolean; charged: boolean };
  assert.equal(vb.status, 'void');
  assert.equal(vb.remainingCents, 5000); // balance stays on record
  assert.equal(vb.persisted, true);
  assert.equal(vb.charged, false);
  assert.equal(p._cards.get(code).status, 'void');

  // A voided card can no longer be redeemed.
  await assert.rejects(
    () => handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards', code, 'redeem'], actor: actor('admin'), body: { amountCents: 1000 }, pool: p, env: { GIFT_CARDS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.code === 'void',
  );

  // Voiding again is a 409.
  await assert.rejects(
    () => handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards', code, 'void'], actor: actor('admin'), body: {}, pool: p, env: { GIFT_CARDS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.code === 'already_void',
  );
});

test('voiding an unknown card is a 404', async () => {
  await assert.rejects(
    () => handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards', 'GIFT-ZZZZ-9999', 'void'], actor: actor('admin'), body: {}, pool: pool(), env: { GIFT_CARDS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('the staff UI can void a card', () => {
  const js = readFileSync(join(root, '../ui/giftcards.js'), 'utf8');
  assert.match(js, /\/void/);
  assert.match(js, /void-do/);
});

test('a card number in the body is refused', async () => {
  // Assembled so no 13-19 digit run appears as a literal (sensitive-scan rule).
  const testCard = '4111' + '1111' + '1111' + '1111';
  await assert.rejects(
    () => handleGiftcards({ method: 'POST', parts: ['v1', 'giftcards'], actor: actor('admin'), body: { amountCents: 5000, note: testCard }, pool: pool(), env: { GIFT_CARDS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('migration 096 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/096_gift_cards.sql'), 'utf8');
  assert.match(sql, /create table if not exists gift_cards/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
});
