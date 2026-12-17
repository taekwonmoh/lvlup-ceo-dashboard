/**
 * TinyURL API v2 client for Go Ninja party links on goninja.live.
 *
 * The API token is one optional secret (TINYURL_API_TOKEN). It is not in
 * wrangler.jsonc and is not provisioned. With no token, or when the call
 * fails, callers keep the public party page. This module never logs the token.
 */
import { CrmError } from './errors.ts';

export const TINYURL_DOMAIN = 'goninja.live';
export const TINYURL_CREATE_URL = 'https://api.tinyurl.com/create';

export type TinyUrlEnv = {
  TINYURL_API_TOKEN?: string;
} | null | undefined;

export type TinyCreateResult =
  | { ok: true; tinyUrl: string; alias: string }
  | { ok: false; reason: 'disabled' | 'failed' | 'alias_taken' | 'bad_body' };

export type TinyResolveResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

export interface TinyUrlClient {
  create(input: { url: string; domain: string; alias: string }): Promise<TinyCreateResult>;
  resolve(input: { domain: string; alias: string }): Promise<TinyResolveResult>;
}

export function tinyUrlEnabled(env?: TinyUrlEnv): boolean {
  return Boolean(env?.TINYURL_API_TOKEN && String(env.TINYURL_API_TOKEN).trim());
}

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}>;

function aliasFromUrl(tinyUrl: string, alias: string): string {
  try {
    const path = new URL(tinyUrl).pathname.replace(/^\//, '');
    return path || alias;
  } catch {
    return alias;
  }
}

/**
 * Live client. Create uses POST /create with domain + alias.
 * Resolve reads the alias back and returns the destination URL.
 * Any thrown network error becomes ok:false so the party page can still open.
 */
export function createTinyUrlClient(env: TinyUrlEnv, fetchImpl: FetchLike): TinyUrlClient {
  const token = String(env?.TINYURL_API_TOKEN || '').trim();
  return {
    async create({ url, domain, alias }) {
      if (!token) return { ok: false, reason: 'disabled' };
      try {
        const res = await fetchImpl(TINYURL_CREATE_URL, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ url, domain, alias }),
        });
        if (res.status === 422 || res.status === 409) return { ok: false, reason: 'alias_taken' };
        if (!res.ok) return { ok: false, reason: 'failed' };
        const json = await res.json() as { data?: { tiny_url?: string; tinyUrl?: string } };
        const tinyUrl = String(json?.data?.tiny_url || json?.data?.tinyUrl || '');
        if (!tinyUrl.startsWith('https://')) return { ok: false, reason: 'bad_body' };
        return { ok: true, tinyUrl, alias: aliasFromUrl(tinyUrl, alias) };
      } catch {
        return { ok: false, reason: 'failed' };
      }
    },
    async resolve({ domain, alias }) {
      if (!token) return { ok: false, reason: 'disabled' };
      try {
        const res = await fetchImpl(`https://api.tinyurl.com/alias/${encodeURIComponent(domain)}/${encodeURIComponent(alias)}`, {
          method: 'GET',
          headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
        });
        if (!res.ok) return { ok: false, reason: 'failed' };
        const json = await res.json() as { data?: { url?: string; tiny_url?: string } };
        const url = String(json?.data?.url || '');
        if (!url) return { ok: false, reason: 'bad_body' };
        return { ok: true, url };
      } catch {
        return { ok: false, reason: 'failed' };
      }
    },
  };
}

export function schoolAliasLetter(locationId: string): 'w' | 'v' {
  if (locationId === 'goninjaW') return 'w';
  if (locationId === 'goninjaV') return 'v';
  throw new CrmError(400, 'not_goninja', 'Short links are for Go Ninja schools.');
}

/** Lowercase host last name plus MMDD. Digits and letters only. */
export function partyAliasBase(hostLast: string, partyDate: string): string {
  const last = String(hostLast || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!last) throw new CrmError(400, 'bad_name', 'The host last name is needed for the party link.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(partyDate)) throw new CrmError(400, 'bad_date', 'Add the party date.');
  const mmdd = partyDate.slice(5, 7) + partyDate.slice(8, 10);
  return last + mmdd;
}

/**
 * smith0123, then smith0123w / smith0123v, then smith0123w2.
 * The alias is chosen once and stored. Renaming the child does not call this again.
 */
export function choosePartyAlias(hostLast: string, partyDate: string, locationId: string, taken: Set<string>): string {
  const base = partyAliasBase(hostLast, partyDate);
  if (!taken.has(base)) return base;
  const letter = schoolAliasLetter(locationId);
  const withSchool = base + letter;
  if (!taken.has(withSchool)) return withSchool;
  for (let n = 2; n < 50; n += 1) {
    const next = withSchool + String(n);
    if (!taken.has(next)) return next;
  }
  throw new CrmError(409, 'alias_taken', 'That party link is already used.');
}

export type ShortLinkOutcome = {
  alias: string;
  shortUrl: string | null;
  shareUrl: string;
  status: 'verified' | 'fallback' | 'mismatch';
  fetched: boolean;
};

/**
 * Create the goninja.live alias and check that it points at the public party page.
 * No token, a failed create, or a resolve that points somewhere else returns the
 * public page URL with status fallback or mismatch. fetch is not called when disabled.
 */
export async function assignPartyShortLink(input: {
  env?: TinyUrlEnv;
  client?: TinyUrlClient;
  publicUrl: string;
  hostLast: string;
  partyDate: string;
  locationId: string;
  taken: Set<string>;
}): Promise<ShortLinkOutcome> {
  const alias = choosePartyAlias(input.hostLast, input.partyDate, input.locationId, input.taken);
  const client = input.client || createTinyUrlClient(input.env, globalThis.fetch as FetchLike);
  if (!input.client && !tinyUrlEnabled(input.env)) {
    return { alias, shortUrl: null, shareUrl: input.publicUrl, status: 'fallback', fetched: false };
  }
  let created = await client.create({ url: input.publicUrl, domain: TINYURL_DOMAIN, alias });
  if (!created.ok && created.reason === 'alias_taken') {
    const retry = choosePartyAlias(input.hostLast, input.partyDate, input.locationId, new Set([...input.taken, alias]));
    created = await client.create({ url: input.publicUrl, domain: TINYURL_DOMAIN, alias: retry });
    if (created.ok) {
      const resolved = await client.resolve({ domain: TINYURL_DOMAIN, alias: created.alias });
      if (resolved.ok && resolved.url === input.publicUrl) {
        return { alias: created.alias, shortUrl: created.tinyUrl, shareUrl: created.tinyUrl, status: 'verified', fetched: true };
      }
      return { alias: created.alias, shortUrl: null, shareUrl: input.publicUrl, status: 'mismatch', fetched: true };
    }
  }
  if (!created.ok) {
    return { alias, shortUrl: null, shareUrl: input.publicUrl, status: 'fallback', fetched: true };
  }
  const resolved = await client.resolve({ domain: TINYURL_DOMAIN, alias: created.alias });
  if (!resolved.ok || resolved.url !== input.publicUrl) {
    return { alias: created.alias, shortUrl: null, shareUrl: input.publicUrl, status: 'mismatch', fetched: true };
  }
  return { alias: created.alias, shortUrl: created.tinyUrl, shareUrl: created.tinyUrl, status: 'verified', fetched: true };
}
