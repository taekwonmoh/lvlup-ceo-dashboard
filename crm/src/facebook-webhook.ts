/**
 * Facebook Lead Ads webhook (public, signature-verified) — the live inbound route that
 * Facebook calls when a lead submits one of your lead-ad forms.
 *
 *   GET  /v1/webhooks/facebook   — the subscription handshake (echoes hub.challenge when
 *                                  hub.verify_token matches FB_WEBHOOK_VERIFY_TOKEN).
 *   POST /v1/webhooks/facebook   — a leadgen notification. The body is HMAC-SHA256 signed
 *                                  with the app secret (header x-hub-signature-256); a
 *                                  missing/bad signature is rejected.
 *
 * Disabled (404) without FB_APP_SECRET, exactly like the Authorize.net webhook. A verified
 * notification is ACKed 200. Turning a leadgen id into a CRM lead needs a Graph API fetch
 * (with a page access token) and a page→school mapping — a certified go-live step; the
 * notification carries only { leadgen_id, form_id, page_id }. When a payload includes INLINE
 * field_data plus a resolvable school (test setups / alternate integrations), the lead is
 * created through the existing gated path (FB_LEADS_ENABLED). Nothing here charges.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { isLocationId } from './automations.ts';
import { mapFacebookLead, facebookLeadsEnabled, type FacebookLeadsEnv } from './facebook-leads.ts';
import { adsIntakeEnabled, ingestMetaEntry, type AdsEnv, type FetchLike } from './ads-leads.ts';

export type FacebookWebhookEnv = FacebookLeadsEnv & AdsEnv & { FB_APP_SECRET?: string; FB_WEBHOOK_VERIFY_TOKEN?: string };

export const FB_SIGNATURE_HEADER = 'x-hub-signature-256';

export function isFacebookWebhookPath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'POST') && parts[0] === 'v1' && parts[1] === 'webhooks' && parts[2] === 'facebook' && parts.length === 3;
}

function constantTimeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8'); const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Verify the `x-hub-signature-256: sha256=<hex>` header is the HMAC-SHA256 of the raw body
 * under the app secret. False when the secret or header is missing or mismatched. Pure.
 */
export function verifyFacebookSignature(rawBody: string, header: string | null | undefined, appSecret: string | null | undefined): boolean {
  if (!appSecret || !header) return false;
  const m = /^sha256=([0-9a-f]+)$/i.exec(String(header).trim());
  if (!m) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex');
  return constantTimeEqualHex(expected.toLowerCase(), m[1].toLowerCase());
}

export type LeadgenEntry = { leadgenId: string | null; formId: string | null; pageId: string | null; fieldData: unknown; location: string | null };

/** Pull the leadgen entries out of a webhook notification body. Pure. */
export function parseLeadgenNotification(rawBody: string): LeadgenEntry[] {
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody || '{}'); } catch { throw new CrmError(400, 'bad_body', 'Webhook body is not JSON.'); }
  const root = (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {};
  const entries = Array.isArray(root.entry) ? root.entry : [];
  const out: LeadgenEntry[] = [];
  for (const e of entries) {
    const changes = (e && typeof e === 'object' && Array.isArray((e as Record<string, unknown>).changes)) ? (e as Record<string, unknown>).changes as unknown[] : [];
    for (const ch of changes) {
      const v = (ch && typeof ch === 'object') ? ((ch as Record<string, unknown>).value as Record<string, unknown> | undefined) : undefined;
      if (!v) continue;
      out.push({
        leadgenId: v.leadgen_id == null ? null : String(v.leadgen_id),
        formId: v.form_id == null ? null : String(v.form_id),
        pageId: v.page_id == null ? null : String(v.page_id),
        fieldData: v.field_data ?? null,
        location: v.location == null ? null : String(v.location),
      });
    }
  }
  return out;
}

export async function handleFacebookWebhook(input: {
  method: string;
  parts: string[];
  search?: URLSearchParams;
  rawBody: string;
  signature: string | null | undefined;
  pool: Sql;
  env: FacebookWebhookEnv;
  fetchImpl?: FetchLike;
}): Promise<{ status: number; body: unknown; text?: string; contentType?: string } | null> {
  if (!isFacebookWebhookPath(input.method, input.parts)) return null;

  // Disabled entirely without the app secret (mirrors the Authorize.net webhook posture).
  if (!input.env.FB_APP_SECRET) return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };

  // GET — the subscription handshake.
  if (input.method === 'GET') {
    const mode = input.search?.get('hub.mode');
    const token = input.search?.get('hub.verify_token');
    const challenge = input.search?.get('hub.challenge') || '';
    if (mode === 'subscribe' && token && input.env.FB_WEBHOOK_VERIFY_TOKEN && constantTimeEqualHex(token, input.env.FB_WEBHOOK_VERIFY_TOKEN)) {
      return { status: 200, body: challenge, text: challenge, contentType: 'text/plain; charset=utf-8' };
    }
    return { status: 403, body: { error: { code: 'bad_verify_token', message: 'Verification failed.' } } };
  }

  // POST — verify the signature over the raw body BEFORE trusting anything in it.
  if (!verifyFacebookSignature(input.rawBody, input.signature, input.env.FB_APP_SECRET)) {
    return { status: 401, body: { error: { code: 'bad_signature', message: 'Signature check failed.' } } };
  }
  const entries = parseLeadgenNotification(input.rawBody);
  let created = 0;
  const intakeOn = adsIntakeEnabled(input.env);
  const enabled = facebookLeadsEnabled(input.env) || intakeOn;

  for (const entry of entries) {
    // The ads intake path verifies the signature above, then fetches the leadgen id
    // from Graph only when META_GRAPH_FETCH_ENABLED is 1. With that flag off it
    // stores an awaiting_fetch log and does not call the network.
    if (intakeOn) {
      try {
        const saved = await ingestMetaEntry({
          pool: input.pool,
          env: input.env,
          entry,
          raw: entry,
          fetchImpl: input.fetchImpl,
        });
        if (saved.created) created += 1;
      } catch (err) {
        if (err instanceof CrmError) continue;
        rethrowDb(err);
      }
      continue;
    }
    // Legacy inline path, still gated by FB_LEADS_ENABLED. No Graph call.
    if (!entry.fieldData || !entry.location || !isLocationId(entry.location)) continue;
    if (!enabled) continue; // gated: ACK but create nothing
    try {
      const lead = mapFacebookLead({ field_data: entry.fieldData as unknown[], locationId: entry.location, form_id: entry.formId, page_id: entry.pageId } as Record<string, unknown>);
      await input.pool.query(
        `insert into leads (location_id, guardian_name, phone, email, child_name, child_age, source, status, pipeline_status, utm)
         values ($1,$2,$3,$4,$5,$6,'facebook','new','new',$7::jsonb)`,
        [lead.locationId, lead.guardianName, lead.phone, lead.email, lead.childName, lead.childAge, JSON.stringify({ source: 'facebook', form_id: entry.formId, page_id: entry.pageId })],
      );
      created += 1;
    } catch (err) {
      // A single malformed entry must not fail the whole delivery (Facebook retries 200-less).
      if (err instanceof CrmError) continue;
      rethrowDb(err);
    }
  }

  // Always ACK 200 so Facebook does not retry a delivery we received.
  return { status: 200, body: { received: entries.length, created, enabled, charged: false as const } };
}
