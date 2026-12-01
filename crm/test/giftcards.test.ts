import { test } from 'node:test';
import assert from 'node:assert/strict';

// Minimal localStorage so the gift-card store works under node.
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};

await import('../ui/giftcards.js');

const G = (globalThis as typeof globalThis & {
  CrmGiftCards: {
    parseAmount: (s: string) => number;
    redeemAmount: (bal: number, req: number) => { applied: number; remaining: number };
    issue: (i: { amount?: string; recipient?: string; from?: string; email?: string; brand?: string }) => { error?: string; card?: { code: string; balanceCents: number; from?: string; email?: string; brand?: string } };
    redeem: (code: string, cents: number, use: string) => { error?: string; applied?: number; remaining?: number };
    lookup: (code: string) => { balanceCents: number } | null;
  };
}).CrmGiftCards;

test('parseAmount and redeemAmount are correct and cannot overdraw', () => {
  assert.equal(G.parseAmount('$50'), 5000);
  assert.equal(G.parseAmount('50.25'), 5025);
  assert.ok(Number.isNaN(G.parseAmount('abc')));
  assert.ok(Number.isNaN(G.parseAmount('0')));
  assert.ok(Number.isNaN(G.parseAmount('')));
  assert.deepEqual(G.redeemAmount(5000, 2000), { applied: 2000, remaining: 3000 });
  assert.deepEqual(G.redeemAmount(5000, 9000), { applied: 5000, remaining: 0 });
});

test('issue a card, then spend the reusable balance across purchases', () => {
  const res = G.issue({ amount: '100', recipient: 'Sample Family', from: 'A Friend', email: 'friend@example.com', brand: 'GO NINJA' });
  assert.equal(res.error, undefined);
  const code = res.card!.code;
  assert.match(code, /^GIFT-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(res.card!.balanceCents, 10000);
  assert.equal(res.card!.from, 'A Friend'); // gift-giver flow stores who it's from
  assert.equal(res.card!.email, 'friend@example.com');
  assert.equal(res.card!.brand, 'GO NINJA'); // branded card (logo picks LVLUP vs Go Ninja)

  const r1 = G.redeem(code, 3000, 'Event');
  assert.equal(r1.applied, 3000);
  assert.equal(r1.remaining, 7000);

  const r2 = G.redeem(code, 7000, 'Merchandise');
  assert.equal(r2.applied, 7000);
  assert.equal(r2.remaining, 0);

  assert.equal(G.redeem(code, 1000, 'Private lesson').error, 'This card has no balance left.');
  assert.equal(G.lookup(code)!.balanceCents, 0);
});

test('redeem rejects an unknown code', () => {
  assert.equal(G.redeem('GIFT-ZZZZ-ZZZZ', 1000, 'Event').error, 'No gift card with that code.');
});
