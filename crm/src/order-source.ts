/**
 * Which ad or link a party or camp payment came from.
 *
 * The page puts its tags in `utm`. They are taken out before the payment code reads the request, and
 * saved on the order after it has answered. So a tag can never refuse a payment, change a price, or
 * change the answer: the payment code does not know about them. The switch order_sources starts off.
 */
import { wholeLetters } from './ads-leads.ts';
import type { SqlPool } from './query.ts';
import { webSwitch } from './web-switch.ts';

const TAGS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'gbraid', 'wbraid', 'fbclid'] as const;
const MOST = 200;

/** Known tags only, each cut to 200 letters. */
export function orderTags(value: unknown): Record<string, string> {
  const typed = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const out: Record<string, string> = {};
  for (const tag of TAGS) {
    const text = typeof typed[tag] === 'string' ? wholeLetters((typed[tag] as string).slice(0, 2000).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, MOST)).trim() : '';
    // A link anybody can write is not a place to keep an email or a card number.
    if (text && !text.includes('@') && !(tag.startsWith('utm_') && /\d(?:[ -]?\d){12,}/.test(text))) out[tag] = text;
  }
  return out;
}

const SAME: Record<string, string> = { google: 'google', adwords: 'google', google_ads: 'google', facebook: 'meta', fb: 'meta', ig: 'meta', instagram: 'meta', meta: 'meta', an: 'meta', msg: 'meta' };
/** google, meta, the name in utm_source, or website when there is no tag. */
export function sourceOf(tags: Record<string, string>): string {
  const named = (tags.utm_source || '').toLowerCase().replace(/[^a-z0-9._-]+/g, ' ').trim().slice(0, 40).trim();
  if (named) return Object.hasOwn(SAME, named) ? SAME[named] : named;
  if (tags.gclid || tags.gbraid || tags.wbraid) return 'google';
  return tags.fbclid ? 'meta' : 'website';
}

type Table = 'party_orders' | 'gn_orders';
const PREFIX: Record<Table, string> = { party_orders: 'party:', gn_orders: 'camp:' };

/** Runs a payment without its tags, then writes them on the order. What goes wrong with a tag is only logged. */
export async function withTags<T>(pool: SqlPool, table: Table, body: Record<string, unknown>, run: (body: Record<string, unknown>) => Promise<T>): Promise<T> {
  const { utm, ...rest } = body;
  try {
    return await run(rest);
  } finally {
    await saveTags(pool, table, String(body.key ?? ''), utm).catch(err => console.error(JSON.stringify({ event: 'order_tags_failed', table, code: String(err?.code || 'error') })));
  }
}

async function saveTags(pool: SqlPool, table: Table, key: string, utm: unknown): Promise<void> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key) || !await webSwitch(pool, 'order_sources')) return;
  const tags = orderTags(utm);
  await pool.query(`update ${table} set source = $2, utm = $3::jsonb where claim_key = $1 and channel = 'online' and source is null`, [PREFIX[table] + key, sourceOf(tags), JSON.stringify(tags)]);
}
