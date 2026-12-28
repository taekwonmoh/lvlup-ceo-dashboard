/**
 * Meta Lead Ads, Google Ads lead forms, and a generic JSON intake into the
 * members pipeline (leads.pipeline_status, migration 059).
 *
 * Outbound calls stay behind flags that default to "0":
 *   META_GRAPH_FETCH_ENABLED  — Graph API leadgen read
 *   ADS_SLACK_ENABLED         — Slack incoming webhook
 *   META_CAPI_ENABLED         — Meta Conversions API
 *   GOOGLE_ADS_UPLOAD_ENABLED — Google Ads click / enhanced conversions
 *   ADS_AUTOMATION_ENROLL_ENABLED — existing src_meta_ad / src_google_ad workflows
 *     (Resend only if AUTOMATION_DELIVERY_ENABLED is also 1)
 *
 * ADS_INTAKE_ENABLED gates writes. ADS_CONVERSIONS_ENABLED gates the queue.
 * ADS_SETTINGS_WRITE_ENABLED gates the admin settings write.
 * Secrets are read from env only and are never written to a table or a response.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { locationIdFromName } from './gymdesk.ts';
import { mapFacebookLead } from './facebook-leads.ts';
import { findCardPayload } from './card-guard.ts';
import { fireAutomation } from './automation-run.ts';
import { resendSender } from './email-resend.ts';

export type AdsEnv = {
  ADS_INTAKE_ENABLED?: string;
  META_GRAPH_FETCH_ENABLED?: string;
  ADS_SLACK_ENABLED?: string;
  ADS_CONVERSIONS_ENABLED?: string;
  META_CAPI_ENABLED?: string;
  GOOGLE_ADS_UPLOAD_ENABLED?: string;
  ADS_SETTINGS_WRITE_ENABLED?: string;
  ADS_AUTOMATION_ENROLL_ENABLED?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
  FB_APP_SECRET?: string;
  FB_WEBHOOK_VERIFY_TOKEN?: string;
  META_PAGE_ACCESS_TOKEN?: string;
  META_PAGE_TOKENS?: string;
  META_CAPI_ACCESS_TOKEN?: string;
  GOOGLE_ADS_WEBHOOK_KEY?: string;
  GOOGLE_ADS_ACCESS_TOKEN?: string;
  GOOGLE_ADS_DEVELOPER_TOKEN?: string;
  GOOGLE_ADS_LOGIN_CUSTOMER_ID?: string;
  ADS_INTAKE_TOKEN?: string;
  SLACK_ADS_WEBHOOK_SECRET?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;
  RESEND_FROM_LVLUP?: string;
  RESEND_FROM_GONINJA?: string;
};

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

const on = (value: string | undefined) => value === '1';

export function adsIntakeEnabled(env: AdsEnv | undefined): boolean {
  return on(env?.ADS_INTAKE_ENABLED);
}
export function metaGraphFetchEnabled(env: AdsEnv | undefined): boolean {
  return on(env?.META_GRAPH_FETCH_ENABLED);
}
export function adsSlackEnabled(env: AdsEnv | undefined): boolean {
  return on(env?.ADS_SLACK_ENABLED);
}
export function adsConversionsEnabled(env: AdsEnv | undefined): boolean {
  return on(env?.ADS_CONVERSIONS_ENABLED);
}
export function metaCapiEnabled(env: AdsEnv | undefined): boolean {
  return on(env?.META_CAPI_ENABLED);
}
export function googleAdsUploadEnabled(env: AdsEnv | undefined): boolean {
  return on(env?.GOOGLE_ADS_UPLOAD_ENABLED);
}

const SCHOOL_LABEL: Record<string, string> = {
  waunakee: 'Waunakee',
  eastmad: 'East Madison',
  verona: 'Verona',
  deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

const CLICK_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const;

export type AdAttribution = {
  provider: string;
  source: string;
  campaignId: string | null;
  campaignName: string | null;
  adsetId: string | null;
  adId: string | null;
  formId: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  gclid: string | null;
  gbraid: string | null;
  wbraid: string | null;
  fbclid: string | null;
  fbc: string | null;
  fbp: string | null;
};

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Meta / Google enhanced conversions: trim, lowercase, SHA-256 hex. */
export function hashEmail(email: string | null | undefined): string | null {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized.includes('@') || normalized.includes(' ')) return null;
  return sha256Hex(normalized);
}

/** Digits only, with a leading US country code, then SHA-256. */
export function hashPhone(phone: string | null | undefined): string | null {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  const withCountry = digits.length === 10 ? `1${digits}` : digits;
  return sha256Hex(withCountry);
}

function clean(value: unknown, max: number): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

/** Text without half an emoji, which is what a cut can leave. A jsonb column refuses it. */
export const wholeLetters = (text: string): string => text.replace(/\p{Surrogate}/gu, '');

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function verifyGoogleKey(given: string | null | undefined, expected: string | null | undefined): boolean {
  if (!given || !expected) return false;
  return sameText(String(given), String(expected));
}

/** School label from a lead form, using the GymDesk location map plus a few ad-form aliases. */
export function resolveSchoolName(raw: unknown): string | null {
  const text = clean(raw, 80);
  if (!text) return null;
  if (isLocationId(text)) return text;
  const key = text.toLowerCase()
    .replace(/[_/]+/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/\s+-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^lvlup martial arts\s+/, '')
    .replace(/^lvlup\s+/, '')
    .replace(/^go ninja\s+-\s+/, 'go ninja ')
    .trim();
  const direct = locationIdFromName(key) || locationIdFromName(key.replace(/-/g, ' '));
  if (direct) return direct;
  const extras: Record<string, string> = {
    'de forest': 'deforest',
    'madison east': 'eastmad',
    'east madison wi': 'eastmad',
    'go ninja w': 'goninjaW',
    'go ninja v': 'goninjaV',
    'goninja waunakee': 'goninjaW',
    'goninja verona': 'goninjaV',
  };
  return extras[key] || null;
}

const SCHOOL_FIELD = /school|location|academy|campus|which_school/;

export function fieldBag(fieldData: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(fieldData)) return out;
  for (const item of fieldData) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const name = clean(row.name || row.column_id || row.column_name, 80).toLowerCase();
    const values = Array.isArray(row.values) ? row.values : [row.string_value ?? row.values ?? row.value];
    if (!name) continue;
    const text = clean(values[0], 200);
    if (text) out[name] = text;
  }
  return out;
}

export function schoolFromFields(bag: Record<string, string>, explicit?: unknown): string | null {
  const direct = resolveSchoolName(explicit);
  if (direct) return direct;
  for (const [key, value] of Object.entries(bag)) {
    if (SCHOOL_FIELD.test(key)) {
      const school = resolveSchoolName(value);
      if (school) return school;
    }
  }
  return null;
}

export function captureWebsiteAttribution(body: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const bags: Record<string, unknown>[] = [];
  if (body && typeof body === 'object') {
    bags.push(body);
    for (const key of ['utm', 'attribution']) {
      const nested = body[key];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) bags.push(nested as Record<string, unknown>);
    }
  }
  const take = (key: string, value: unknown) => {
    const text = wholeLetters(clean(value, 200));
    if (!text || /(tel|sms):/i.test(text) || out[key]) return;
    out[key] = text;
  };
  for (const bag of bags) {
    for (const key of CLICK_KEYS) take(key, bag[key]);
    take('fbp', bag._fbp ?? bag.fbp);
    take('fbc', bag._fbc ?? bag.fbc);
  }
  // A top-level `source` is the lead origin, not an ad click. Only a nested utm
  // object may contribute a source label, so an existing `{ source: 'fixture' }`
  // utm blob stays intact.
  for (const bag of bags.slice(1)) {
    const source = bag.source;
    if (typeof source === 'string' && source.length <= 40 && !source.includes('@')) take('source', source);
  }
  return out;
}

export function hasAdClick(attr: Record<string, string>): boolean {
  return CLICK_KEYS.some(key => Boolean(attr[key]));
}

export function phone10(phone: string | null): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

export function metaPageToken(env: AdsEnv, pageId: string | null): string | null {
  if (pageId && env.META_PAGE_TOKENS) {
    try {
      const parsed = JSON.parse(env.META_PAGE_TOKENS) as Record<string, unknown>;
      const token = parsed?.[pageId];
      if (typeof token === 'string' && token.trim()) return token.trim();
    } catch {
      /* a bad map falls through to the single page token */
    }
  }
  const one = String(env.META_PAGE_ACCESS_TOKEN || '').trim();
  return one || null;
}

export type MetaLeadFetch = {
  field_data: unknown;
  form_id: string | null;
  campaign_id: string | null;
  campaign_name: string | null;
  adset_id: string | null;
  ad_id: string | null;
};

/** Graph API read of one leadgen id. Caller must already have checked the flag. */
export async function fetchMetaLead(leadgenId: string, token: string, fetchImpl: FetchLike): Promise<MetaLeadFetch> {
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(leadgenId)}?fields=created_time,id,form_id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,field_data`;
  const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) throw new CrmError(502, 'meta_graph', 'Meta did not return the lead.');
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { throw new CrmError(502, 'meta_graph', 'Meta did not return the lead.'); }
  return {
    field_data: parsed.field_data ?? null,
    form_id: parsed.form_id == null ? null : clean(parsed.form_id, 64),
    campaign_id: parsed.campaign_id == null ? null : clean(parsed.campaign_id, 64),
    campaign_name: parsed.campaign_name == null ? null : clean(parsed.campaign_name, 120),
    adset_id: parsed.adset_id == null ? null : clean(parsed.adset_id, 64),
    ad_id: parsed.ad_id == null ? null : clean(parsed.ad_id, 64),
  };
}

export function googleColumnsToFieldData(columns: unknown): unknown[] {
  if (!Array.isArray(columns)) return [];
  return columns.map(item => {
    const row = (item && typeof item === 'object') ? item as Record<string, unknown> : {};
    const id = clean(row.column_id || row.column_name, 80).toLowerCase().replace(/\s+/g, '_');
    const name = id === 'user_email' ? 'email' : id === 'user_phone' ? 'phone' : id;
    return { name, values: [row.string_value ?? ''] };
  });
}

type Normalized = ReturnType<typeof mapFacebookLead>;

function attributionFrom(input: {
  provider: string;
  source: string;
  bag: Record<string, string>;
  formId?: string | null;
  campaignId?: string | null;
  campaignName?: string | null;
  adsetId?: string | null;
  adId?: string | null;
  clicks?: Record<string, string>;
}): AdAttribution {
  const clicks = input.clicks || {};
  const pick = (key: string) => clicks[key] || input.bag[key] || null;
  return {
    provider: input.provider,
    source: input.source,
    campaignId: input.campaignId || input.bag.campaign_id || null,
    campaignName: input.campaignName || input.bag.campaign_name || input.bag.utm_campaign || null,
    adsetId: input.adsetId || input.bag.adset_id || input.bag.adgroup_id || null,
    adId: input.adId || input.bag.ad_id || null,
    formId: input.formId || null,
    utmSource: pick('utm_source'),
    utmMedium: pick('utm_medium'),
    utmCampaign: pick('utm_campaign'),
    utmContent: pick('utm_content'),
    utmTerm: pick('utm_term'),
    gclid: pick('gclid'),
    gbraid: pick('gbraid'),
    wbraid: pick('wbraid'),
    fbclid: pick('fbclid'),
    fbc: pick('fbc'),
    fbp: pick('fbp'),
  };
}

function utmJson(attr: AdAttribution): string {
  return JSON.stringify({
    source: attr.source,
    provider: attr.provider,
    form_id: attr.formId,
    campaign_id: attr.campaignId,
    campaign_name: attr.campaignName,
    adset_id: attr.adsetId,
    ad_id: attr.adId,
    utm_source: attr.utmSource,
    utm_medium: attr.utmMedium,
    utm_campaign: attr.utmCampaign,
    utm_content: attr.utmContent,
    utm_term: attr.utmTerm,
    gclid: attr.gclid,
    gbraid: attr.gbraid,
    wbraid: attr.wbraid,
    fbclid: attr.fbclid,
    fbc: attr.fbc,
    fbp: attr.fbp,
  });
}

async function pageSchool(db: Sql, pageId: string | null): Promise<string | null> {
  if (!pageId) return null;
  const row = await db.query(
    `select location_id from ad_school_settings where meta_page_id = $1 limit 1`,
    [pageId],
  );
  const id = row.rows[0]?.location_id;
  return id && isLocationId(String(id)) ? String(id) : null;
}

async function findIntake(db: Sql, provider: string, externalId: string) {
  const row = await db.query(
    `select id, lead_id, status from ad_intake_log where provider = $1 and external_id = $2`,
    [provider, externalId],
  );
  return row.rows[0] as { id: string; lead_id: string | null; status: string } | undefined;
}

async function markAwaiting(db: Sql, provider: string, externalId: string, raw: unknown) {
  const existing = await findIntake(db, provider, externalId);
  if (existing) {
    await db.query(`update ad_intake_log set status = 'awaiting_fetch', updated_at = now() where id = $1`, [existing.id]);
    return;
  }
  const inserted = await db.query(
    `insert into ad_intake_log (provider, external_id, status)
     values ($1, $2, 'awaiting_fetch')
     on conflict (provider, external_id) do update set status = 'awaiting_fetch', updated_at = now()
     returning id`,
    [provider, externalId],
  );
  const id = inserted.rows[0]?.id;
  if (id) {
    await db.query(
      `insert into ad_lead_payloads (intake_id, raw) values ($1, $2::jsonb)`,
      [id, JSON.stringify(raw ?? {})],
    );
  }
}

async function findDedupe(db: Sql, locationId: string, email: string | null, phone: string | null) {
  const mail = String(email || '').trim().toLowerCase();
  const last10 = phone10(phone);
  if (!mail && !last10) return null;
  const row = await db.query(
    `select id, pipeline_status, guardian_name, phone, email, child_name, child_age
     from leads
     where location_id = $1
       and pipeline_status <> 'lost'
       and (
         ($2::text <> '' and lower(coalesce(email, '')) = $2)
         or ($3::text <> '' and right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = $3)
       )
     order by created_at desc
     limit 1`,
    [locationId, mail, last10],
  );
  return (row.rows[0] as { id: string; pipeline_status: string; guardian_name: string | null; phone: string | null; email: string | null; child_name: string | null; child_age: string | null } | undefined) || null;
}

export type PersistResult = { leadId: string | null; status: string; created: boolean };

export async function persistAdLead(db: Sql, env: AdsEnv, input: {
  provider: 'meta' | 'google' | 'json' | 'website';
  externalId: string;
  lead: Normalized;
  attr: AdAttribution;
  raw: unknown;
  actionSource: 'system_generated' | 'website';
  fetchImpl?: FetchLike;
}): Promise<PersistResult> {
  const prior = await findIntake(db, input.provider, input.externalId);
  if (prior?.lead_id && prior.status !== 'awaiting_fetch') {
    return { leadId: String(prior.lead_id), status: 'duplicate', created: false };
  }

  const existing = await findDedupe(db, input.lead.locationId, input.lead.email, input.lead.phone);
  let leadId = '';
  let status: 'created' | 'updated' = 'created';
  if (existing) {
    leadId = String(existing.id);
    status = 'updated';
    await db.query(
      `update leads
       set guardian_name = coalesce(nullif(guardian_name, ''), $2),
           phone = coalesce(phone, $3),
           email = coalesce(email, $4),
           child_name = coalesce(child_name, $5),
           child_age = coalesce(child_age, $6),
           source = case when source in ('lvlupma.com', 'website', 'join_page') then $7 else source end,
           utm = utm || $8::jsonb
       where id = $1`,
      [leadId, input.lead.guardianName, input.lead.phone, input.lead.email, input.lead.childName, input.lead.childAge, input.attr.source, utmJson(input.attr)],
    );
  } else {
    const inserted = await db.query(
      `insert into leads (location_id, guardian_name, phone, email, child_name, child_age, source, status, pipeline_status, utm)
       values ($1,$2,$3,$4,$5,$6,$7,'new','new',$8::jsonb) returning id`,
      [input.lead.locationId, input.lead.guardianName, input.lead.phone, input.lead.email, input.lead.childName, input.lead.childAge, input.attr.source, utmJson(input.attr)],
    );
    leadId = String(inserted.rows[0].id);
  }

  let intakeId = prior?.id ? String(prior.id) : '';
  if (intakeId) {
    await db.query(
      `update ad_intake_log set location_id = $2, lead_id = $3, status = $4, updated_at = now() where id = $1`,
      [intakeId, input.lead.locationId, leadId, status],
    );
  } else {
    const log = await db.query(
      `insert into ad_intake_log (provider, external_id, location_id, lead_id, status)
       values ($1,$2,$3,$4,$5)
       on conflict (provider, external_id) do update
         set location_id = excluded.location_id, lead_id = excluded.lead_id, status = excluded.status, updated_at = now()
       returning id`,
      [input.provider, input.externalId, input.lead.locationId, leadId, status],
    );
    intakeId = String(log.rows[0].id);
  }
  await db.query(
    `insert into ad_lead_payloads (intake_id, location_id, raw) values ($1, $2, $3::jsonb)`,
    [intakeId, input.lead.locationId, JSON.stringify(input.raw ?? {})],
  );
  await db.query(
    `insert into lead_ad_attribution
       (lead_id, location_id, provider, source, campaign_id, campaign_name, adset_id, ad_id, form_id,
        utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid, gbraid, wbraid, fbclid, fbc, fbp)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
     on conflict (lead_id) do update set
       provider = excluded.provider,
       source = excluded.source,
       campaign_id = coalesce(excluded.campaign_id, lead_ad_attribution.campaign_id),
       campaign_name = coalesce(excluded.campaign_name, lead_ad_attribution.campaign_name),
       adset_id = coalesce(excluded.adset_id, lead_ad_attribution.adset_id),
       ad_id = coalesce(excluded.ad_id, lead_ad_attribution.ad_id),
       form_id = coalesce(excluded.form_id, lead_ad_attribution.form_id),
       utm_source = coalesce(excluded.utm_source, lead_ad_attribution.utm_source),
       utm_medium = coalesce(excluded.utm_medium, lead_ad_attribution.utm_medium),
       utm_campaign = coalesce(excluded.utm_campaign, lead_ad_attribution.utm_campaign),
       utm_content = coalesce(excluded.utm_content, lead_ad_attribution.utm_content),
       utm_term = coalesce(excluded.utm_term, lead_ad_attribution.utm_term),
       gclid = coalesce(excluded.gclid, lead_ad_attribution.gclid),
       gbraid = coalesce(excluded.gbraid, lead_ad_attribution.gbraid),
       wbraid = coalesce(excluded.wbraid, lead_ad_attribution.wbraid),
       fbclid = coalesce(excluded.fbclid, lead_ad_attribution.fbclid),
       fbc = coalesce(excluded.fbc, lead_ad_attribution.fbc),
       fbp = coalesce(excluded.fbp, lead_ad_attribution.fbp),
       updated_at = now()`,
    [
      leadId, input.lead.locationId, input.attr.provider, input.attr.source,
      input.attr.campaignId, input.attr.campaignName, input.attr.adsetId, input.attr.adId, input.attr.formId,
      input.attr.utmSource, input.attr.utmMedium, input.attr.utmCampaign, input.attr.utmContent, input.attr.utmTerm,
      input.attr.gclid, input.attr.gbraid, input.attr.wbraid, input.attr.fbclid, input.attr.fbc, input.attr.fbp,
    ],
  );

  if (status === 'created') {
    const fetchImpl = input.fetchImpl || (globalThis.fetch as unknown as FetchLike);
    if (adsConversionsEnabled(env)) {
      try {
        await queueAdStage(db, {
          leadId,
          locationId: input.lead.locationId,
          stage: 'lead',
          actionSource: input.actionSource,
          email: input.lead.email,
          phone: input.lead.phone,
        });
      } catch (err) {
        if (err instanceof CrmError) throw err;
      }
    }
    if (adsSlackEnabled(env)) {
      const school = SCHOOL_LABEL[input.lead.locationId] || input.lead.locationId;
      const campaign = input.attr.campaignName || input.attr.campaignId || 'unspecified campaign';
      const label = input.attr.source === 'google_ad' ? 'Google' : input.attr.source === 'meta_ad' ? 'Meta' : 'Ad';
      try {
        await postSlackAdAlert(env, fetchImpl, `New ${label} lead at ${school}. Campaign: ${campaign}. Open Leads in the CRM.`);
      } catch {
        /* a Slack miss must not fail the lead or the webhook ack */
      }
    }
    if (on(env.ADS_AUTOMATION_ENROLL_ENABLED)) {
      try {
        const deliver = on(env.AUTOMATION_DELIVERY_ENABLED) && env.RESEND_API_KEY;
        await fireAutomation(db, {
          trigger: 'new_lead',
          locationId: input.lead.locationId,
          leadId,
          source: input.attr.source,
          context: { guardian_name: input.lead.guardianName, first_name: input.lead.childName || input.lead.guardianName },
        }, deliver ? { env, emailSender: resendSender({ apiKey: env.RESEND_API_KEY as string, fetch: fetchImpl as unknown as typeof fetch }) } : { env });
      } catch {
        /* missing automation settings must not fail the lead */
      }
    }
  }

  return { leadId, status, created: status === 'created' };
}

export function slackTextHasContact(text: string): boolean {
  return /@/.test(text) || /\d{10,}/.test(text);
}

export async function postSlackAdAlert(env: AdsEnv, fetchImpl: FetchLike, text: string): Promise<boolean> {
  if (!adsSlackEnabled(env)) return false;
  const url = String(env.SLACK_ADS_WEBHOOK_SECRET || '').trim();
  if (!url) return false;
  await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  return true;
}

export type ConversionEvent = {
  platform: 'meta' | 'google';
  eventName: string;
  eventId: string;
  payload: Record<string, unknown>;
};

export function googleDateTime(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+00:00`;
}

/**
 * Build the queued conversion bodies. Email and phone are hashes only.
 * action_source is system_generated for ad forms and website for a site booking.
 */
export function conversionEvents(input: {
  leadId: string;
  stage: 'lead' | 'trial' | 'enrolled';
  email?: string | null;
  phone?: string | null;
  valueCents?: number | null;
  actionSource: 'system_generated' | 'website';
  gclid?: string | null;
  gbraid?: string | null;
  wbraid?: string | null;
  fbc?: string | null;
  fbp?: string | null;
  eventTime: number;
  pixelId?: string | null;
  customerId?: string | null;
  leadActionId?: string | null;
  trialActionId?: string | null;
  enrollActionId?: string | null;
  /** The id the web page gave its own ad event, so the ad account counts the two as one. */
  sharedEventId?: string | null;
}): ConversionEvent[] {
  const em = hashEmail(input.email);
  const ph = hashPhone(input.phone);
  const userData: Record<string, unknown> = {};
  if (em) userData.em = [em];
  if (ph) userData.ph = [ph];
  if (input.fbc) userData.fbc = input.fbc;
  if (input.fbp) userData.fbp = input.fbp;
  const dollars = Math.round(Number(input.valueCents || 0)) / 100;
  const metaNames = input.stage === 'lead' ? ['Lead'] : input.stage === 'trial' ? ['Schedule'] : ['Purchase', 'Subscribe'];
  const googleName = input.stage === 'lead' ? 'lead' : input.stage === 'trial' ? 'trial' : 'enroll';
  const googleAction = input.stage === 'lead' ? input.leadActionId : input.stage === 'trial' ? input.trialActionId : input.enrollActionId;
  const out: ConversionEvent[] = [];
  for (const name of metaNames) {
    const eventId = `meta:${name}:${input.sharedEventId || input.leadId}`;
    const data: Record<string, unknown> = {
      event_name: name,
      event_time: input.eventTime,
      event_id: input.sharedEventId || eventId,
      action_source: input.actionSource,
      user_data: userData,
    };
    if (name === 'Purchase' || name === 'Subscribe') data.custom_data = { currency: 'USD', value: dollars };
    out.push({
      platform: 'meta',
      eventName: name,
      eventId,
      payload: { pixelId: input.pixelId || null, data: [data] },
    });
  }
  const click = input.gclid || input.gbraid || input.wbraid || null;
  const eventId = `google:${googleName}:${input.sharedEventId || input.leadId}`;
  const conversion: Record<string, unknown> = {
    conversionAction: googleAction && input.customerId ? `customers/${input.customerId}/conversionActions/${googleAction}` : null,
    conversionDateTime: googleDateTime(input.eventTime),
    conversionValue: input.stage === 'enrolled' ? dollars : 0,
    currencyCode: 'USD',
    orderId: eventId,
  };
  if (input.gclid) conversion.gclid = input.gclid;
  else if (input.gbraid) conversion.gbraid = input.gbraid;
  else if (input.wbraid) conversion.wbraid = input.wbraid;
  if (em) conversion.userIdentifiers = [{ hashedEmail: em }];
  out.push({
    platform: 'google',
    eventName: googleName,
    eventId,
    payload: {
      customerId: input.customerId || null,
      actionId: googleAction || null,
      hasClick: Boolean(click),
      hasEmail: Boolean(em),
      body: { conversions: [conversion], partialFailure: true },
    },
  });
  return out;
}

export async function queueAdStage(db: Sql, input: {
  leadId: string;
  locationId: string;
  stage: 'lead' | 'trial' | 'enrolled';
  actionSource: 'system_generated' | 'website';
  email?: string | null;
  phone?: string | null;
  valueCents?: number | null;
  sharedEventId?: string | null;
}): Promise<number> {
  const lead = await db.query(`select email, phone, source from leads where id = $1`, [input.leadId]);
  const row = lead.rows[0] as { email?: string | null; phone?: string | null; source?: string | null } | undefined;
  const attr = await db.query(`select * from lead_ad_attribution where lead_id = $1`, [input.leadId]);
  const a = attr.rows[0] as Record<string, string | null> | undefined;
  const source = String(row?.source || a?.source || '');
  if (!a && !['meta_ad', 'google_ad', 'facebook', 'website', 'website_form', 'join_page'].includes(source)) return 0;
  const settings = await db.query(`select * from ad_school_settings where location_id = $1`, [input.locationId]);
  const cfg = settings.rows[0] as Record<string, string | number | null> | undefined;
  const value = input.valueCents ?? (input.stage === 'enrolled' ? Number(cfg?.enroll_value_cents || 0) : 0);
  const events = conversionEvents({
    leadId: input.leadId,
    stage: input.stage,
    email: input.email ?? row?.email,
    phone: input.phone ?? row?.phone,
    valueCents: value,
    actionSource: input.actionSource,
    gclid: a?.gclid,
    gbraid: a?.gbraid,
    wbraid: a?.wbraid,
    fbc: a?.fbc,
    fbp: a?.fbp,
    eventTime: Math.floor(Date.now() / 1000),
    pixelId: cfg?.meta_pixel_id == null ? null : String(cfg.meta_pixel_id),
    customerId: cfg?.google_customer_id == null ? null : String(cfg.google_customer_id),
    leadActionId: cfg?.google_lead_action_id == null ? null : String(cfg.google_lead_action_id),
    trialActionId: cfg?.google_trial_action_id == null ? null : String(cfg.google_trial_action_id),
    enrollActionId: cfg?.google_enroll_action_id == null ? null : String(cfg.google_enroll_action_id),
    sharedEventId: input.sharedEventId,
  });
  let n = 0;
  for (const event of events) {
    const saved = await db.query(
      `insert into ad_conversion_queue (lead_id, location_id, platform, event_name, event_id, payload)
       values ($1,$2,$3,$4,$5,$6::jsonb)
       on conflict (platform, event_id) do nothing
       returning id`,
      [input.leadId, input.locationId, event.platform, event.eventName, event.eventId, JSON.stringify(event.payload)],
    );
    if (saved.rowCount) n += 1;
  }
  return n;
}

function retryDelayMs(attempts: number): number {
  const minutes = Math.min(60, 2 ** Math.max(1, attempts));
  return minutes * 60 * 1000;
}

export async function flushAdConversions(db: Sql, env: AdsEnv, fetchImpl: FetchLike): Promise<{ sent: number; held: number; failed: number; skipped: number }> {
  const due = await db.query(
    `select id, platform, event_name, event_id, attempts, payload
     from ad_conversion_queue
     where status in ('pending', 'retry') and next_attempt_at <= now() and attempts < 5
     order by created_at
     limit 25`,
  );
  let sent = 0;
  let held = 0;
  let failed = 0;
  let skipped = 0;
  for (const row of due.rows as Array<{ id: string; platform: string; attempts: number; payload: Record<string, unknown> | string }>) {
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) as Record<string, unknown> : row.payload;
    const platformOn = row.platform === 'meta' ? metaCapiEnabled(env) : googleAdsUploadEnabled(env);
    if (!platformOn) { held += 1; continue; }
    try {
      const result = await sendConversion(env, fetchImpl, row.platform, payload);
      if (result === 'skipped') {
        await db.query(`update ad_conversion_queue set status = 'skipped', last_error = 'missing_config' where id = $1`, [row.id]);
        skipped += 1;
        continue;
      }
      await db.query(`update ad_conversion_queue set status = 'sent', attempts = attempts + 1, last_error = null where id = $1`, [row.id]);
      sent += 1;
    } catch {
      const attempts = Number(row.attempts || 0) + 1;
      const status = attempts >= 5 ? 'failed' : 'retry';
      const next = new Date(Date.now() + retryDelayMs(attempts)).toISOString();
      await db.query(
        `update ad_conversion_queue set status = $2, attempts = $3, next_attempt_at = $4::timestamptz, last_error = 'send_failed' where id = $1`,
        [row.id, status, attempts, next],
      );
      if (status === 'failed') failed += 1;
      else held += 1;
    }
  }
  return { sent, held, failed, skipped };
}

async function sendConversion(env: AdsEnv, fetchImpl: FetchLike, platform: string, payload: Record<string, unknown>): Promise<'sent' | 'skipped'> {
  if (platform === 'meta') {
    const pixel = clean(payload.pixelId, 32);
    const token = String(env.META_CAPI_ACCESS_TOKEN || '').trim();
    const data = payload.data;
    if (!pixel || !token || !Array.isArray(data)) return 'skipped';
    const user = (data[0] as Record<string, unknown> | undefined)?.user_data as Record<string, unknown> | undefined;
    if (!user || (!user.em && !user.ph && !user.fbc && !user.fbp)) return 'skipped';
    const res = await fetchImpl(`https://graph.facebook.com/v21.0/${encodeURIComponent(pixel)}/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ data }),
    });
    if (!res.ok) throw new CrmError(502, 'meta_capi', 'Meta did not accept the event.');
    return 'sent';
  }
  const customer = clean(payload.customerId, 20).replace(/\D/g, '');
  const token = String(env.GOOGLE_ADS_ACCESS_TOKEN || '').trim();
  const developer = String(env.GOOGLE_ADS_DEVELOPER_TOKEN || '').trim();
  const body = payload.body as Record<string, unknown> | undefined;
  const hasClick = payload.hasClick === true;
  const hasEmail = payload.hasEmail === true;
  if (!customer || !token || !developer || !body || (!hasClick && !hasEmail)) return 'skipped';
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'developer-token': developer,
    'content-type': 'application/json',
  };
  const login = String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '').replace(/\D/g, '');
  if (login) headers['login-customer-id'] = login;
  const res = await fetchImpl(`https://googleads.googleapis.com/v18/customers/${customer}:uploadClickConversions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new CrmError(502, 'google_ads', 'Google Ads did not accept the conversion.');
  return 'sent';
}

async function schoolForPageOrFields(db: Sql, bag: Record<string, string>, explicit: unknown, pageId: string | null): Promise<string | null> {
  return schoolFromFields(bag, explicit) || await pageSchool(db, pageId);
}

function mappedLead(bagSource: unknown, locationId: string, formId: string | null, pageId: string | null): Normalized {
  return mapFacebookLead({
    field_data: bagSource,
    locationId,
    form_id: formId,
    page_id: pageId,
  });
}

export async function ingestMetaEntry(input: {
  pool: Sql;
  env: AdsEnv;
  entry: { leadgenId: string | null; formId: string | null; pageId: string | null; fieldData: unknown; location: string | null };
  raw: unknown;
  fetchImpl?: FetchLike;
}): Promise<PersistResult> {
  if (!adsIntakeEnabled(input.env)) return { leadId: null, status: 'disabled', created: false };
  const externalId = clean(input.entry.leadgenId, 80);
  if (!externalId) return { leadId: null, status: 'ignored', created: false };
  const prior = await findIntake(input.pool, 'meta', externalId);
  if (prior?.lead_id && prior.status !== 'awaiting_fetch') {
    return { leadId: String(prior.lead_id), status: 'duplicate', created: false };
  }

  let fieldData = input.entry.fieldData;
  let formId = input.entry.formId;
  let campaignId: string | null = null;
  let campaignName: string | null = null;
  let adsetId: string | null = null;
  let adId: string | null = null;
  const bagNow = fieldBag(fieldData);
  const needsFetch = !Object.keys(bagNow).length;
  if (needsFetch) {
    if (!metaGraphFetchEnabled(input.env)) {
      await markAwaiting(input.pool, 'meta', externalId, input.raw);
      return { leadId: null, status: 'awaiting_fetch', created: false };
    }
    const token = metaPageToken(input.env, input.entry.pageId);
    const fetchImpl = input.fetchImpl || (globalThis.fetch as unknown as FetchLike);
    if (!token) {
      await markAwaiting(input.pool, 'meta', externalId, input.raw);
      return { leadId: null, status: 'awaiting_fetch', created: false };
    }
    const fetched = await fetchMetaLead(externalId, token, fetchImpl);
    fieldData = fetched.field_data;
    formId = formId || fetched.form_id;
    campaignId = fetched.campaign_id;
    campaignName = fetched.campaign_name;
    adsetId = fetched.adset_id;
    adId = fetched.ad_id;
  }
  const bag = fieldBag(fieldData);
  const locationId = await schoolForPageOrFields(input.pool, bag, input.entry.location, input.entry.pageId);
  if (!locationId) {
    await markAwaiting(input.pool, 'meta', externalId, input.raw);
    await input.pool.query(
      `update ad_intake_log set status = 'rejected', updated_at = now() where provider = 'meta' and external_id = $1`,
      [externalId],
    );
    return { leadId: null, status: 'rejected', created: false };
  }
  let lead: Normalized;
  try {
    lead = mappedLead(fieldData, locationId, formId, input.entry.pageId);
  } catch (err) {
    if (err instanceof CrmError) return { leadId: null, status: 'rejected', created: false };
    throw err;
  }
  const clicks = captureWebsiteAttribution(bag);
  const attr = attributionFrom({
    provider: 'meta',
    source: 'meta_ad',
    bag,
    formId,
    campaignId,
    campaignName,
    adsetId,
    adId,
    clicks,
  });
  return persistAdLead(input.pool, input.env, {
    provider: 'meta',
    externalId,
    lead,
    attr,
    raw: needsFetch ? { graph: true, field_data: fieldData, campaign_id: campaignId } : input.raw,
    actionSource: 'system_generated',
    fetchImpl: input.fetchImpl,
  });
}

export function isGoogleAdsWebhookPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'webhooks' && parts[2] === 'google-ads' && parts.length === 3;
}

export function isAdsIntakePath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'integrations' && parts[2] === 'ads' && parts[3] === 'intake' && parts.length === 4;
}

export function isAdsStaffPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'ads') return false;
  if (method === 'GET' && parts.length === 3 && (parts[2] === 'report' || parts[2] === 'settings')) return true;
  if (method === 'PUT' && parts.length === 3 && parts[2] === 'settings') return true;
  if (method === 'POST' && parts.length === 4 && parts[2] === 'conversions' && parts[3] === 'flush') return true;
  return false;
}

/** The ids of Meta and Google are 15 to 18 digits long, so the fields named "...Id" and "..._id" are left out. The rest is what people typed. */
function assertNoCard(body: Record<string, unknown>) {
  if (findCardPayload(Object.fromEntries(Object.entries(body || {}).filter(([key]) => !/(_id|Id)$/.test(key))))) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
}

export async function handleGoogleAdsWebhook(input: {
  method: string;
  parts: string[];
  body: Record<string, unknown>;
  pool: Sql;
  env: AdsEnv;
  fetchImpl?: FetchLike;
}): Promise<{ status: number; body: unknown } | null> {
  if (!isGoogleAdsWebhookPath(input.method, input.parts)) return null;
  if (!input.env.GOOGLE_ADS_WEBHOOK_KEY) return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  assertNoCard(input.body);
  const given = clean(input.body.google_key, 200);
  if (!verifyGoogleKey(given, input.env.GOOGLE_ADS_WEBHOOK_KEY)) {
    return { status: 401, body: { error: { code: 'bad_key', message: 'Key check failed.' } } };
  }
  if (!adsIntakeEnabled(input.env)) {
    return { status: 200, body: { enabled: false, disabled: true, persisted: false, received: 1, created: 0, charged: false } };
  }
  const externalId = clean(input.body.lead_id || input.body.leadId, 80);
  if (!externalId) return { status: 200, body: { received: 1, created: 0, status: 'rejected', charged: false } };
  const columns = googleColumnsToFieldData(input.body.user_column_data);
  const bag = fieldBag(columns);
  const locationId = schoolFromFields(bag, input.body.location || input.body.school);
  if (!locationId) return { status: 200, body: { received: 1, created: 0, status: 'rejected', charged: false } };
  let lead: Normalized;
  try { lead = mappedLead(columns, locationId, clean(input.body.form_id, 64) || null, null); }
  catch (err) {
    if (err instanceof CrmError) return { status: 200, body: { received: 1, created: 0, status: 'rejected', charged: false } };
    rethrowDb(err);
    throw err;
  }
  const attr = attributionFrom({
    provider: 'google',
    source: 'google_ad',
    bag,
    formId: clean(input.body.form_id, 64) || null,
    campaignId: clean(input.body.campaign_id, 64) || null,
    adsetId: clean(input.body.adgroup_id, 64) || null,
    adId: clean(input.body.creative_id, 64) || null,
    clicks: {
      gclid: clean(input.body.gcl_id || input.body.gclid, 200),
      gbraid: clean(input.body.gbraid, 200),
      wbraid: clean(input.body.wbraid, 200),
    },
  });
  const raw = { ...input.body };
  delete raw.google_key;
  const saved = await persistAdLead(input.pool, input.env, {
    provider: 'google',
    externalId,
    lead,
    attr,
    raw,
    actionSource: 'system_generated',
    fetchImpl: input.fetchImpl,
  });
  return { status: 200, body: { received: 1, created: saved.created ? 1 : 0, status: saved.status, leadId: saved.leadId, persisted: Boolean(saved.leadId), charged: false } };
}

function intakeAuthorized(actor: Actor | null, token: string | null | undefined, env: AdsEnv): boolean {
  const expected = String(env.ADS_INTAKE_TOKEN || '');
  if (token && expected && verifyGoogleKey(token, expected)) return true;
  if (actor) {
    try { assertStaff(actor); return true; } catch { return false; }
  }
  return false;
}

export async function handleAdsIntake(input: {
  method: string;
  parts: string[];
  body: Record<string, unknown>;
  pool: Sql;
  env: AdsEnv;
  actor: Actor | null;
  token?: string | null;
  fetchImpl?: FetchLike;
}): Promise<{ status: number; body: unknown } | null> {
  if (!isAdsIntakePath(input.method, input.parts)) return null;
  if (!intakeAuthorized(input.actor, input.token, input.env)) {
    return { status: 401, body: { error: { code: 'unauthorized', message: 'Sign in required.' } } };
  }
  assertNoCard(input.body);
  const locationId = resolveSchoolName(input.body.school || input.body.locationId || input.body.location);
  const name = clean(input.body.guardianName || input.body.name || input.body.full_name, 120);
  if (!locationId || !name) throw new CrmError(400, 'bad_lead', 'A school and a name are required.');
  if (!adsIntakeEnabled(input.env)) {
    return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, locationId } };
  }
  const email = clean(input.body.email, 200).toLowerCase() || null;
  const phone = clean(input.body.phone, 40) || null;
  const clicks = captureWebsiteAttribution(input.body);
  const externalId = clean(input.body.externalId || input.body.external_id, 80)
    || `json:${sha256Hex([locationId, email || '', phone10(phone), clean(input.body.formId, 40)].join('|')).slice(0, 40)}`;
  const source = ['meta_ad', 'google_ad', 'website_form', 'zapier'].includes(clean(input.body.source, 40))
    ? clean(input.body.source, 40)
    : 'website_form';
  const lead = mappedLead(
    [{ name: 'full_name', values: [name] }, { name: 'email', values: [email || ''] }, { name: 'phone', values: [phone || ''] }, { name: 'child_name', values: [clean(input.body.childName, 120)] }],
    locationId,
    clean(input.body.formId, 64) || null,
    null,
  );
  const attr = attributionFrom({
    provider: 'json',
    source,
    bag: clicks,
    formId: clean(input.body.formId, 64) || null,
    campaignId: clean(input.body.campaignId || input.body.campaign_id, 64) || null,
    campaignName: clean(input.body.campaign || input.body.campaignName, 120) || null,
    adsetId: clean(input.body.adsetId || input.body.adset_id, 64) || null,
    adId: clean(input.body.adId || input.body.ad_id, 64) || null,
    clicks,
  });
  const saved = await persistAdLead(input.pool, input.env, {
    provider: 'json',
    externalId,
    lead,
    attr,
    raw: input.body,
    actionSource: clicks.gclid || clicks.fbclid ? 'website' : 'system_generated',
    fetchImpl: input.fetchImpl,
  });
  return { status: saved.created ? 201 : 200, body: { leadId: saved.leadId, status: saved.status, persisted: Boolean(saved.leadId), charged: false } };
}

function scopeOf(actor: Actor, location: string | null): string[] | null {
  const loc = (location || '').trim();
  if (loc) {
    if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
    return [loc];
  }
  if (actor.role === 'admin') return null;
  return actor.locationIds.filter(id => isLocationId(id));
}

export async function handleAdsStaff(input: {
  method: string;
  parts: string[];
  search?: URLSearchParams;
  body: Record<string, unknown>;
  pool: Sql;
  env: AdsEnv;
  actor: Actor | null;
  fetchImpl?: FetchLike;
}): Promise<{ status: number; body: unknown } | null> {
  if (!isAdsStaffPath(input.method, input.parts)) return null;
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  assertNoCard(input.body);

  if (input.parts[2] === 'report' && input.method === 'GET') {
    const scope = scopeOf(input.actor, input.search?.get('locationId') || null);
    const rows = await input.pool.query(
      `select a.location_id, a.source,
              coalesce(nullif(a.campaign_name, ''), nullif(a.campaign_id, ''), '(none)') as campaign,
              count(*)::int as leads,
              count(*) filter (where l.pipeline_status in ('trial_booked', 'trial_attended', 'converted'))::int as trials,
              count(*) filter (where l.pipeline_status in ('trial_attended', 'converted'))::int as showed,
              count(*) filter (where l.pipeline_status = 'converted')::int as enrolled
       from lead_ad_attribution a
       join leads l on l.id = a.lead_id
       where ($1::text[] is null or a.location_id = any ($1::text[]))
       group by 1, 2, 3
       order by 1, 2, 3`,
      [scope],
    );
    return {
      status: 200,
      body: {
        rows: rows.rows.map(row => ({
          locationId: String(row.location_id),
          source: String(row.source),
          campaign: String(row.campaign),
          leads: Number(row.leads || 0),
          trials: Number(row.trials || 0),
          showed: Number(row.showed || 0),
          enrolled: Number(row.enrolled || 0),
        })),
        charged: false,
      },
    };
  }

  if (input.parts[2] === 'settings' && input.method === 'GET') {
    const scope = scopeOf(input.actor, input.search?.get('locationId') || null);
    const rows = await input.pool.query(
      `select location_id, meta_pixel_id, meta_page_id, google_customer_id,
              google_lead_action_id, google_trial_action_id, google_enroll_action_id, enroll_value_cents
       from ad_school_settings
       where ($1::text[] is null or location_id = any ($1::text[]))
       order by location_id`,
      [scope],
    );
    return { status: 200, body: { schools: LOCATION_IDS, rows: rows.rows, charged: false } };
  }

  if (input.parts[2] === 'settings' && input.method === 'PUT') {
    if (input.actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Admin only.');
    const locationId = resolveSchoolName(input.body.locationId || input.body.school);
    if (!locationId) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!on(input.env.ADS_SETTINGS_WRITE_ENABLED)) {
      return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, locationId } };
    }
    const digits = (value: unknown, max: number) => {
      const text = clean(value, max).replace(/\D/g, '');
      return text || null;
    };
    const value = input.body.enrollValueCents == null || input.body.enrollValueCents === ''
      ? null
      : Number(input.body.enrollValueCents);
    if (value != null && (!Number.isInteger(value) || value < 0 || value > 1000000)) {
      throw new CrmError(400, 'bad_value', 'Enrollment value must be cents.');
    }
    await input.pool.query(
      `insert into ad_school_settings
         (location_id, meta_pixel_id, meta_page_id, google_customer_id, google_lead_action_id,
          google_trial_action_id, google_enroll_action_id, enroll_value_cents, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8, now())
       on conflict (location_id) do update set
         meta_pixel_id = excluded.meta_pixel_id,
         meta_page_id = excluded.meta_page_id,
         google_customer_id = excluded.google_customer_id,
         google_lead_action_id = excluded.google_lead_action_id,
         google_trial_action_id = excluded.google_trial_action_id,
         google_enroll_action_id = excluded.google_enroll_action_id,
         enroll_value_cents = excluded.enroll_value_cents,
         updated_at = now()`,
      [
        locationId,
        digits(input.body.metaPixelId, 32),
        digits(input.body.metaPageId, 32),
        digits(input.body.googleCustomerId, 20),
        digits(input.body.googleLeadActionId, 20),
        digits(input.body.googleTrialActionId, 20),
        digits(input.body.googleEnrollActionId, 20),
        value,
      ],
    );
    return { status: 200, body: { persisted: true, locationId, charged: false } };
  }

  if (input.parts[2] === 'conversions') {
    if (input.actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Admin only.');
    const fetchImpl = input.fetchImpl || fetch;
    const result = await flushAdConversions(input.pool, input.env, fetchImpl);
    return { status: 200, body: { ...result, charged: false } };
  }
  return null;
}

/** Store click ids captured on a website trial or enroll. No network. */
export async function saveWebsiteAttribution(db: Sql, input: {
  leadId: string;
  locationId: string;
  attr: Record<string, string>;
}): Promise<void> {
  if (!hasAdClick(input.attr)) return;
  const clicks = input.attr;
  await db.query(
    `insert into lead_ad_attribution
       (lead_id, location_id, provider, source, campaign_id, campaign_name, utm_source, utm_medium, utm_campaign,
        utm_content, utm_term, gclid, gbraid, wbraid, fbclid, fbc, fbp)
     values ($1,$2,'website','website', $3, $4, $5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     on conflict (lead_id) do update set
       gclid = coalesce(excluded.gclid, lead_ad_attribution.gclid),
       gbraid = coalesce(excluded.gbraid, lead_ad_attribution.gbraid),
       wbraid = coalesce(excluded.wbraid, lead_ad_attribution.wbraid),
       fbclid = coalesce(excluded.fbclid, lead_ad_attribution.fbclid),
       fbc = coalesce(excluded.fbc, lead_ad_attribution.fbc),
       fbp = coalesce(excluded.fbp, lead_ad_attribution.fbp),
       utm_source = coalesce(excluded.utm_source, lead_ad_attribution.utm_source),
       utm_medium = coalesce(excluded.utm_medium, lead_ad_attribution.utm_medium),
       utm_campaign = coalesce(excluded.utm_campaign, lead_ad_attribution.utm_campaign),
       utm_content = coalesce(excluded.utm_content, lead_ad_attribution.utm_content),
       utm_term = coalesce(excluded.utm_term, lead_ad_attribution.utm_term),
       updated_at = now()`,
    [
      input.leadId, input.locationId, clicks.utm_campaign || null, clicks.utm_campaign || null,
      clicks.utm_source || null, clicks.utm_medium || null, clicks.utm_campaign || null, clicks.utm_content || null, clicks.utm_term || null,
      clicks.gclid || null, clicks.gbraid || null, clicks.wbraid || null, clicks.fbclid || null, clicks.fbc || null, clicks.fbp || null,
    ],
  );
}

export function payloadHasRawEmail(value: unknown): boolean {
  return JSON.stringify(value).includes('@');
}
