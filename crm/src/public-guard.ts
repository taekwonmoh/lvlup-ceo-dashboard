/**
 * Hardening for the public, unauthenticated join / enroll endpoints (GO-LIVE.md phase 6):
 *   1. Rate limiting — a DB-backed sliding window per IP+endpoint (defense-in-depth; edge
 *      rate-limiting at Cloudflare is the primary layer and is a provisioning step).
 *   2. CAPTCHA — Cloudflare Turnstile token verification. Active only when TURNSTILE_SECRET
 *      is configured; otherwise skipped (dev/sandbox), so it auto-engages at go-live.
 *   3. Email OTP — a one-time code proving the submitter controls the email, required before
 *      the public enroll WRITE creates a member + vaults a card.
 *
 * None of this charges, and the public endpoints stay gated OFF until their own flags are on.
 * Codes are stored hashed with a short TTL; no card data is ever handled here.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';

export type PublicGuardEnv = {
  TURNSTILE_SECRET?: string;
  PUBLIC_RATE_LIMIT?: string;       // max requests per window per IP+endpoint (default 12)
  PUBLIC_RATE_WINDOW_SEC?: string;  // window length in seconds (default 600)
  OTP_TTL_SEC?: string;             // OTP lifetime (default 600)
};

function intEnv(v: string | undefined, def: number, min: number, max: number): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
}

// --- 1. Rate limiting -------------------------------------------------------

/**
 * Sliding-window rate limit per bucket (IP + endpoint). Throws 429 when the window is full,
 * otherwise records this request. A blank IP (unknown) is not limited here — the edge layer
 * covers that case. Opportunistically prunes old rows for the bucket.
 */
export async function assertRateLimit(pool: Sql, env: PublicGuardEnv, input: { ip: string; endpoint: string; limit?: number }): Promise<void> {
  const ip = String(input.ip || '').trim();
  if (!ip) return; // unknown IP — leave it to the edge layer; never key the whole world into one bucket
  const limit = input.limit ?? intEnv(env.PUBLIC_RATE_LIMIT, 12, 1, 10000);
  const windowSec = intEnv(env.PUBLIC_RATE_WINDOW_SEC, 600, 10, 86400);
  const bucket = input.endpoint + '|' + ip.slice(0, 120);
  try {
    const row = (await pool.query(
      `select count(*)::int as n from public_rate_events where bucket_key = $1 and created_at > now() - ($2 || ' seconds')::interval`,
      [bucket, String(windowSec)],
    )).rows[0];
    if (Number(row?.n) >= limit) throw new CrmError(429, 'rate_limited', 'Too many requests. Please wait a moment and try again.');
    await pool.query(`insert into public_rate_events (bucket_key) values ($1)`, [bucket]);
    // Prune old rows for this bucket so the table stays small (best-effort).
    await pool.query(`delete from public_rate_events where bucket_key = $1 and created_at < now() - ($2 || ' seconds')::interval`, [bucket, String(windowSec)]);
  } catch (err) {
    if (err instanceof CrmError) throw err;
    // A rate-limit storage error must not open the gate on a public money path: fail closed.
    throw new CrmError(503, 'rate_check_failed', 'Please try again in a moment.');
  }
}

/**
 * Limits for public writes that reach the Worker through the website's own proxy, where the
 * caller's IP is the proxy's. Keyed on the email typed in, then on what is being filled up
 * (a class, a party slot, a school's lead list).
 */
export async function assertPublicWriteLimits(pool: Sql, env: PublicGuardEnv, input: { endpoint: string; email: unknown; target: string; perTarget: number }): Promise<void> {
  const email = String(input.email || '').trim().toLowerCase();
  if (email) await assertRateLimit(pool, env, { ip: email, endpoint: input.endpoint + ':email' });
  await assertRateLimit(pool, env, { ip: input.target, endpoint: input.endpoint + ':target', limit: input.perTarget });
}

// --- 2. Turnstile CAPTCHA ---------------------------------------------------

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ json: () => Promise<unknown> }>;

/**
 * Verify a Cloudflare Turnstile token. Returns true when it is valid, false otherwise. When
 * no secret is configured this returns true (CAPTCHA not enforced yet — dev/sandbox).
 */
export async function verifyTurnstile(env: PublicGuardEnv, token: string, remoteIp: string, fetchImpl?: FetchLike): Promise<boolean> {
  const secret = String(env.TURNSTILE_SECRET || '');
  if (!secret) return true; // not configured → not enforced (auto-engages when the secret is set)
  const t = String(token || '');
  if (!t) return false;
  const doFetch = (fetchImpl || (globalThis.fetch as unknown as FetchLike));
  try {
    const body = new URLSearchParams({ secret, response: t, ...(remoteIp ? { remoteip: remoteIp } : {}) }).toString();
    const res = await doFetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
    });
    const out = await res.json() as { success?: boolean };
    return out?.success === true;
  } catch {
    return false; // network/verify failure → treat as not verified (fail closed)
  }
}

/** Enforce CAPTCHA when configured. No-op (passes) when TURNSTILE_SECRET is unset. */
export async function assertCaptcha(env: PublicGuardEnv, token: string, remoteIp: string, fetchImpl?: FetchLike): Promise<void> {
  if (!env.TURNSTILE_SECRET) return;
  const ok = await verifyTurnstile(env, token, remoteIp, fetchImpl);
  if (!ok) throw new CrmError(403, 'captcha_failed', 'Please complete the verification and try again.');
}

// --- 3. Email OTP -----------------------------------------------------------

function sixDigit(): string {
  // 6 digits, zero-padded. Uses crypto for unpredictability.
  const a = new Uint32Array(1);
  (globalThis.crypto as Crypto).getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, '0');
}

async function hashCode(email: string, code: string): Promise<string> {
  const data = new TextEncoder().encode(email.toLowerCase() + ':' + code);
  const digest = await (globalThis.crypto as Crypto).subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Issue an OTP for an email. Stores only the hash + a short TTL and returns the plaintext code
 * to the CALLER so the caller can deliver it by email (delivery is gated by the comms layer).
 * The code is never returned to the public client.
 */
export async function issueOtp(pool: Sql, env: PublicGuardEnv, input: { email: string; purpose?: 'enroll' }): Promise<{ code: string; expiresAt: string }> {
  const email = String(input.email || '').trim().toLowerCase();
  const purpose = input.purpose || 'enroll';
  const ttl = intEnv(env.OTP_TTL_SEC, 600, 60, 3600);
  const code = sixDigit();
  const codeHash = await hashCode(email, code);
  const row = (await pool.query(
    `insert into public_otp (purpose, email, code_hash, expires_at)
     values ($1, $2, $3, now() + ($4 || ' seconds')::interval) returning expires_at`,
    [purpose, email, codeHash, String(ttl)],
  )).rows[0];
  return { code, expiresAt: String(row?.expires_at ?? '') };
}

/**
 * Verify an OTP for an email. Throws 400 when it is wrong/expired/too many attempts. On success
 * it consumes the code (one-time). Increments attempts on a wrong guess.
 */
export async function verifyOtp(pool: Sql, input: { email: string; code: string; purpose?: 'enroll' }): Promise<void> {
  const email = String(input.email || '').trim().toLowerCase();
  const purpose = input.purpose || 'enroll';
  const code = String(input.code || '').trim();
  if (!/^\d{6}$/.test(code)) throw new CrmError(400, 'bad_otp', 'Enter the 6-digit code we emailed you.');
  const row = (await pool.query(
    `select id, code_hash, expires_at, attempts, consumed_at from public_otp
     where purpose = $1 and lower(email) = $2 and consumed_at is null and expires_at > now()
     order by created_at desc limit 1`,
    [purpose, email],
  )).rows[0] as { id: string; code_hash: string; attempts: number } | undefined;
  if (!row) throw new CrmError(400, 'otp_expired', 'That code has expired. Request a new one.');
  if (Number(row.attempts) >= 5) throw new CrmError(400, 'otp_attempts', 'Too many attempts. Request a new code.');
  const codeHash = await hashCode(email, code);
  if (codeHash !== String(row.code_hash)) {
    await pool.query(`update public_otp set attempts = attempts + 1 where id = $1`, [row.id]);
    throw new CrmError(400, 'otp_wrong', 'That code is not right. Try again.');
  }
  await pool.query(`update public_otp set consumed_at = now() where id = $1`, [row.id]);
}
