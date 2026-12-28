/**
 * Hardening for the public, unauthenticated join / enroll endpoints (GO-LIVE.md phase 6):
 *   1. Rate limiting — a DB-backed sliding window per IP+endpoint (defense-in-depth; edge
 *      rate-limiting at Cloudflare is the primary layer and is a provisioning step).
 *   2. CAPTCHA — Cloudflare Turnstile token verification. Active only when TURNSTILE_SECRET
 *      is configured; otherwise skipped (dev/sandbox), so it auto-engages at go-live.
 *
 * None of this charges, and the public endpoints stay gated OFF until their own flags are on.
 * No card data is ever handled here.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';

export type PublicGuardEnv = {
  TURNSTILE_SECRET?: string;
  PUBLIC_RATE_LIMIT?: string;       // max requests per window per IP+endpoint (default 12)
  PUBLIC_RATE_WINDOW_SEC?: string;  // window length in seconds (default 600)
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
export async function assertRateLimit(pool: Sql, env: PublicGuardEnv, input: { ip: string; endpoint: string; limit?: number; windowSec?: number }): Promise<void> {
  const ip = String(input.ip || '').trim();
  if (!ip) return; // unknown IP — leave it to the edge layer; never key the whole world into one bucket
  const limit = input.limit ?? intEnv(env.PUBLIC_RATE_LIMIT, 12, 1, 10000);
  const windowSec = input.windowSec ?? intEnv(env.PUBLIC_RATE_WINDOW_SEC, 600, 10, 86400);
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
 * What one home or phone line has. Every IPv6 line gets a whole /64, and can use another address of
 * it for each request, so a limit on the full address stops nobody there.
 */
export function networkOf(address: string): string {
  const ip = String(address || '').trim().toLowerCase().split('%')[0];
  if (!ip.includes(':')) return ip;
  const inside = ip.match(/^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (inside) return inside[1];
  const [head, tail] = ip.split('::').map(part => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/**
 * For something a stranger could guess. Takes a place in each bucket before anybody looks at the
 * guess, and only then counts, so guesses that are sent all at once cannot pass the count together.
 * A full bucket refuses and keeps no place, so the right answer is refused too and tells nothing.
 * Call what comes back when the guess was right: it gives the places back. A bucket without a name is skipped.
 */
export async function takeGuess(pool: Sql, env: PublicGuardEnv, buckets: Array<{ ip: string; endpoint: string; limit: number }>): Promise<() => Promise<void>> {
  const window = String(intEnv(env.PUBLIC_RATE_WINDOW_SEC, 600, 10, 86400));
  const places: unknown[] = [];
  const giveBack = async () => { if (places.length) await pool.query(`delete from public_rate_events where id = any($1::bigint[])`, [places]); };
  try {
    // One after the other: who is stopped by the first one never fills the next, which others share.
    for (const { ip, endpoint, limit } of buckets) {
      if (!ip) continue;
      const bucket = endpoint + '|' + ip.slice(0, 120);
      places.push((await pool.query(
        `with old as (delete from public_rate_events where id in (
           select id from public_rate_events where bucket_key = $1 and created_at < now() - ($2 || ' seconds')::interval limit 500 for update skip locked))
         insert into public_rate_events (bucket_key) values ($1) returning id`, [bucket, window])).rows[0].id);
      const row = (await pool.query(`select count(*)::int as n from public_rate_events where bucket_key = $1 and created_at > now() - ($2 || ' seconds')::interval`, [bucket, window])).rows[0];
      if (Number(row?.n) > limit) {
        await giveBack();
        throw new CrmError(429, 'rate_limited', 'Too many requests. Please wait a moment and try again.');
      }
    }
  } catch (err) {
    if (err instanceof CrmError) throw err;
    throw new CrmError(503, 'rate_check_failed', 'Please try again in a moment.');
  }
  return giveBack;
}

/**
 * The one address Cloudflare reports for every call another Worker makes, so for every visitor who
 * comes through the website's own proxy. A limit on it would lock out the whole website.
 */
export const WEBSITE_PROXY_IP = '2a06:98c0:3600::103';

/**
 * Limits for public writes: the visitor's address, then the email typed in, then what is being
 * filled up (a class, a party slot, a school's lead list). The shared one is counted last, so one
 * visitor who is already refused cannot use it up for everybody else.
 */
export async function assertPublicWriteLimits(pool: Sql, env: PublicGuardEnv, input: { endpoint: string; ip?: string; perIp?: number; email?: unknown; target: string; perTarget: number }): Promise<void> {
  const ip = String(input.ip || '').trim();
  if (ip && ip !== WEBSITE_PROXY_IP) await assertRateLimit(pool, env, { ip, endpoint: input.endpoint + ':ip', limit: input.perIp });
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
