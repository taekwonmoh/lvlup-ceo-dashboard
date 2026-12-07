/**
 * Gift cards (stored-value). Issue a card (create a balance), look one up, list, and
 * redeem (decrement the balance). A gift card is an INTERNAL BALANCE LEDGER — issuing
 * does not charge a card and redeeming does not charge a card; the customer's payment
 * for the card is a separate, out-of-scope step. Every response is charged:false.
 *
 *   - GET  /v1/giftcards                 → list
 *   - GET  /v1/giftcards/:code           → one card + its ledger
 *   - POST /v1/giftcards                 → issue; GATED by GIFT_CARDS_ENABLED
 *   - POST /v1/giftcards/:code/redeem    → redeem; GATED by GIFT_CARDS_ENABLED
 *   - POST /v1/giftcards/:code/void      → deactivate (lost / refunded / fraud); GATED
 *
 * Staff/admin only. While the gate is off, writes return { disabled: true } and
 * persist nothing (reads still work). The code is an opaque GIFT-XXXX-XXXX handle.
 * Voiding sets status='void' so the card can no longer be redeemed; it keeps the
 * remaining balance on record and never deletes the card or its ledger.
 */
import { randomInt } from 'node:crypto';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { rethrowDb } from './query.ts';
import { assertStaff, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';

export type GiftCardsEnv = { GIFT_CARDS_ENABLED?: string };

export function giftCardsEnabled(env: GiftCardsEnv | undefined): boolean {
  return env?.GIFT_CARDS_ENABLED === '1';
}

const MAX_CENTS = 1000000; // $10,000 stored-value cap
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // mirrors the client; no 0/O/1/I

function normalizeBrand(b: unknown): 'LVLUP' | 'GO NINJA' {
  const v = String(b || '').trim();
  return (v === 'GO NINJA' || v === 'goninja' || v === 'Go Ninja') ? 'GO NINJA' : 'LVLUP';
}

function normalizeCode(code: unknown): string {
  return String(code || '').trim().toUpperCase();
}

function assertCodeShape(code: string): string {
  if (!/^GIFT-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) throw new CrmError(400, 'bad_code', 'Not a gift card code.');
  return code;
}

function cleanCents(value: unknown, label: string): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) throw new CrmError(400, 'bad_amount', `${label} must be a positive amount in cents.`);
  if (n > MAX_CENTS) throw new CrmError(400, 'amount_too_large', `${label} is above the stored-value cap.`);
  return n;
}

function cleanText(value: unknown, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function block(): string {
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
  return s;
}
function newCode(): string {
  return 'GIFT-' + block() + '-' + block();
}

type CardRow = {
  code: string; brand: string; amount_cents: number; balance_cents: number;
  recipient: string | null; note: string | null; from_name: string | null; email: string | null;
  status: string; issued_at: string | Date | null; created_by: string | null;
};

function publicCard(row: CardRow, history?: Array<Record<string, any>>) {
  return {
    code: row.code,
    brand: row.brand,
    amountCents: Number(row.amount_cents),
    balanceCents: Number(row.balance_cents),
    recipient: row.recipient || '',
    note: row.note || '',
    from: row.from_name || '',
    email: row.email || '',
    status: row.status,
    issuedAt: row.issued_at,
    ...(history ? { history: history.map(h => ({ on: h.created_at, kind: h.kind, amountCents: Number(h.amount_cents), memo: h.memo || '' })) } : {}),
  };
}

export function isGiftcardsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'giftcards') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 4 && (parts[3] === 'redeem' || parts[3] === 'void')) return method === 'POST';
  return false;
}

async function loadCard(pool: Sql, code: string): Promise<CardRow | null> {
  try {
    return ((await pool.query(
      `select code, brand, amount_cents, balance_cents, recipient, note, from_name, email, status, issued_at, created_by
         from gift_cards where code = $1`,
      [code],
    )).rows[0] as CardRow) || null;
  } catch (err) {
    rethrowDb(err);
    return null;
  }
}

export async function handleGiftcards(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
  env: GiftCardsEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = giftCardsEnabled(input.env);
  const { method, parts, pool } = input;

  // GET /v1/giftcards — list
  if (method === 'GET' && parts.length === 2) {
    let rows: CardRow[] = [];
    try {
      rows = (await pool.query(
        `select code, brand, amount_cents, balance_cents, recipient, note, from_name, email, status, issued_at, created_by
           from gift_cards order by issued_at desc limit 500`,
      )).rows as CardRow[];
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { cards: rows.map(r => publicCard(r)), enabled, charged: false as const } };
  }

  // GET /v1/giftcards/:code — one card + ledger
  if (method === 'GET' && parts.length === 3) {
    const code = assertCodeShape(normalizeCode(parts[2]));
    const card = await loadCard(pool, code);
    if (!card) throw new CrmError(404, 'not_found', 'No gift card with that code.');
    let history: Record<string, any>[] = [];
    try {
      history = (await pool.query(
        `select kind, amount_cents, memo, created_at from gift_card_transactions where card_code = $1 order by created_at`,
        [code],
      )).rows;
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { card: publicCard(card, history), enabled, charged: false as const } };
  }

  // POST /v1/giftcards — issue
  if (method === 'POST' && parts.length === 2) {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'A gift card stores an internal balance, not a card number.');
    const amountCents = cleanCents(input.body.amountCents ?? input.body.amount, 'Gift card amount');
    const brand = normalizeBrand(input.body.brand);
    const recipient = cleanText(input.body.recipient, 120);
    const note = cleanText(input.body.note, 500);
    const from = cleanText(input.body.from, 120);
    const email = cleanText(input.body.email, 200);

    if (!enabled) {
      return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    }

    // Generate a unique code (retry on the vanishingly rare collision).
    let code = newCode();
    for (let i = 0; i < 5 && (await loadCard(pool, code)); i++) code = newCode();
    try {
      await pool.query(
        `insert into gift_cards (code, brand, amount_cents, balance_cents, recipient, note, from_name, email, status, created_by)
         values ($1, $2, $3, $3, $4, $5, $6, $7, 'active', $8)`,
        [code, brand, amountCents, recipient || null, note || null, from || null, email || null, input.actor.email || null],
      );
      await pool.query(
        `insert into gift_card_transactions (card_code, kind, amount_cents, memo, created_by)
         values ($1, 'issue', $2, 'Issued', $3)`,
        [code, amountCents, input.actor.email || null],
      );
    } catch (err) {
      rethrowDb(err);
    }
    const card = await loadCard(pool, code);
    return { status: 201, body: { card: card ? publicCard(card) : null, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // POST /v1/giftcards/:code/redeem — decrement balance
  if (method === 'POST' && parts.length === 4 && parts[3] === 'redeem') {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'Redemption takes an amount, not a card number.');
    const code = assertCodeShape(normalizeCode(parts[2]));
    const requestCents = cleanCents(input.body.amountCents ?? input.body.amount, 'Redeem amount');
    const use = cleanText(input.body.use || input.body.memo, 120) || 'Applied';

    // Scope/existence check runs regardless of the gate.
    const card = await loadCard(pool, code);
    if (!card) throw new CrmError(404, 'not_found', 'No gift card with that code.');
    if (card.status !== 'active') throw new CrmError(409, 'void', 'This card is not active.');
    if (Number(card.balance_cents) <= 0) throw new CrmError(409, 'empty', 'This card has no balance left.');

    if (!enabled) {
      return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    }

    const applied = Math.max(0, Math.min(Number(card.balance_cents), requestCents));
    if (applied <= 0) throw new CrmError(400, 'nothing_to_apply', 'Enter an amount to apply.');
    const remaining = Number(card.balance_cents) - applied;
    try {
      // Guard against a concurrent double-spend: only decrement if the balance is unchanged.
      const upd = await pool.query(
        `update gift_cards set balance_cents = $2 where code = $1 and balance_cents = $3`,
        [code, remaining, Number(card.balance_cents)],
      );
      if (!upd.rowCount) throw new CrmError(409, 'balance_changed', 'The balance changed; try again.');
      await pool.query(
        `insert into gift_card_transactions (card_code, kind, amount_cents, memo, created_by)
         values ($1, 'redeem', $2, $3, $4)`,
        [code, -applied, use, input.actor.email || null],
      );
    } catch (err) {
      if (err instanceof CrmError) throw err;
      rethrowDb(err);
    }
    return { status: 200, body: { appliedCents: applied, remainingCents: remaining, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // POST /v1/giftcards/:code/void — deactivate a card (lost / refunded / fraud)
  if (method === 'POST' && parts.length === 4 && parts[3] === 'void') {
    const code = assertCodeShape(normalizeCode(parts[2]));
    const reason = cleanText(input.body.reason || input.body.memo, 120) || 'Voided';

    // Existence + state check runs regardless of the gate.
    const card = await loadCard(pool, code);
    if (!card) throw new CrmError(404, 'not_found', 'No gift card with that code.');
    if (card.status === 'void') throw new CrmError(409, 'already_void', 'This card is already void.');

    if (!enabled) {
      return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    }

    const remaining = Number(card.balance_cents);
    try {
      // Only void a card that is still active (guards a concurrent redeem/void race).
      const upd = await pool.query(
        `update gift_cards set status = 'void' where code = $1 and status = 'active'`,
        [code],
      );
      if (!upd.rowCount) throw new CrmError(409, 'balance_changed', 'The card changed; try again.');
      // Record the void in the ledger (zero amount; the balance stays on record).
      await pool.query(
        `insert into gift_card_transactions (card_code, kind, amount_cents, memo, created_by)
         values ($1, 'void', 0, $2, $3)`,
        [code, reason, input.actor.email || null],
      );
    } catch (err) {
      if (err instanceof CrmError) throw err;
      rethrowDb(err);
    }
    return { status: 200, body: { code, status: 'void', remainingCents: remaining, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown gift card route.');
}
