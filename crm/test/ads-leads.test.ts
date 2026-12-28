/**
 * Ads lead intake. Signature, school mapping, dedupe, attribution, conversion
 * hashes, and flags-off (no network) are covered without a database and without
 * calling Meta, Google, Slack, or Resend.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { verifyFacebookSignature, handleFacebookWebhook } from '../src/facebook-webhook.ts';
import {
  captureWebsiteAttribution,
  conversionEvents,
  fetchMetaLead,
  flushAdConversions,
  handleAdsIntake,
  handleAdsStaff,
  handleGoogleAdsWebhook,
  hashEmail,
  hashPhone,
  hasAdClick,
  metaGraphFetchEnabled,
  payloadHasRawEmail,
  resolveSchoolName,
  sha256Hex,
  verifyGoogleKey,
  type FetchLike,
} from '../src/ads-leads.ts';

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'app-secret-123';
const PAGE = 'page-token-test';

function sign(body: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(body, 'utf8').digest('hex');
}

type Row = Record<string, unknown>;

function memory() {
  const leads: Row[] = [];
  const logs: Row[] = [];
  const payloads: Row[] = [];
  const sqls: string[] = [];
  let n = 0;
  const id = () => '00000000-0000-4000-8000-' + String(++n).padStart(12, '0');
  const query = async (sql: string, params: unknown[] = []) => {
    sqls.push(sql);
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.startsWith('select id, lead_id, status from ad_intake_log')) {
      const row = logs.find(r => r.provider === params[0] && r.external_id === params[1]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('select id, pipeline_status')) {
      const mail = String(params[1] || '');
      const phone = String(params[2] || '');
      const row = leads.find(r => r.location_id === params[0] && r.pipeline_status !== 'lost' && (
        (mail && String(r.email || '').toLowerCase() === mail) ||
        (phone && String(r.phone || '').replace(/\D/g, '').slice(-10) === phone)
      ));
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('select location_id from ad_school_settings')) return { rows: [], rowCount: 0 };
    if (q.startsWith('insert into leads')) {
      const row = {
        id: id(), location_id: params[0], guardian_name: params[1], phone: params[2], email: params[3],
        child_name: params[4], child_age: params[5], source: params[6], pipeline_status: 'new', utm: params[7],
      };
      leads.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('update leads')) {
      const row = leads.find(r => r.id === params[0]);
      if (row) {
        row.phone = row.phone || params[2];
        row.email = row.email || params[3];
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into ad_intake_log')) {
      const existing = logs.find(r => r.provider === params[0] && r.external_id === params[1]);
      if (params.length <= 2) {
        if (existing) {
          existing.status = 'awaiting_fetch';
          return { rows: [{ id: existing.id }], rowCount: 1 };
        }
        const row = { id: id(), provider: params[0], external_id: params[1], lead_id: null, status: 'awaiting_fetch', location_id: null };
        logs.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (existing) {
        existing.location_id = params[2];
        existing.lead_id = params[3];
        existing.status = params[4];
        return { rows: [{ id: existing.id }], rowCount: 1 };
      }
      const row = { id: id(), provider: params[0], external_id: params[1], location_id: params[2], lead_id: params[3], status: params[4] };
      logs.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (q.startsWith('update ad_intake_log set status = \'awaiting_fetch\'')) {
      const row = logs.find(r => r.id === params[0]);
      if (row) row.status = 'awaiting_fetch';
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('update ad_intake_log set location_id')) {
      const row = logs.find(r => r.id === params[0]);
      if (row) { row.location_id = params[1]; row.lead_id = params[2]; row.status = params[3]; }
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('update ad_intake_log set status = \'rejected\'')) {
      const row = logs.find(r => r.provider === 'meta' && r.external_id === params[0]);
      if (row) row.status = 'rejected';
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into ad_lead_payloads')) {
      payloads.push({ intake_id: params[0], location_id: params[1] ?? null, raw: JSON.parse(String(params[params.length - 1])) });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into lead_ad_attribution')) return { rows: [], rowCount: 1 };
    if (q.includes('from automation_workflows') || q.includes('from automation_steps') || q.includes('from location_automation_settings')) {
      if (q.includes('location_automation_settings')) {
        return { rows: [{ location_id: 'waunakee', review_url: '', programs: {}, toggles: {}, brand: 'lvlup', name: 'Waunakee' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  return { query, leads, logs, payloads, sqls, pool: { query } as unknown as Sql };
}

function fetcher(calls: { url: string; init?: { headers?: Record<string, string>; body?: string } }[], body: unknown, ok = true): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok, status: ok ? 200 : 500, text: async () => typeof body === 'string' ? body : JSON.stringify(body) };
  };
}

const metaFields = {
  id: 'lead-1',
  form_id: 'form-1',
  campaign_id: 'camp-1',
  campaign_name: 'summer-trial',
  adset_id: 'set-1',
  ad_id: 'ad-1',
  field_data: [
    { name: 'full_name', values: ['Jordan Cole'] },
    { name: 'email', values: ['jordan.cole@example.test'] },
    { name: 'phone_number', values: ['5555550100'] },
    { name: 'which_school', values: ['Waunakee'] },
  ],
};

test('signature rejects a bad header and accepts the hex digest', () => {
  const body = '{"ok":true}';
  assert.equal(verifyFacebookSignature(body, sign(body), SECRET), true);
  assert.equal(verifyFacebookSignature(body, 'sha256=deadbeef', SECRET), false);
  assert.equal(verifyFacebookSignature(body, sign(body), ''), false);
});

test('school labels from the lead form map onto the six schools', () => {
  assert.equal(resolveSchoolName('Waunakee'), 'waunakee');
  assert.equal(resolveSchoolName('East Madison'), 'eastmad');
  assert.equal(resolveSchoolName('Verona'), 'verona');
  assert.equal(resolveSchoolName('DeForest'), 'deforest');
  assert.equal(resolveSchoolName('Go Ninja Waunakee'), 'goninjaW');
  assert.equal(resolveSchoolName('Go Ninja Verona'), 'goninjaV');
  assert.equal(resolveSchoolName('somewhere else'), null);
});

test('website attribution keeps click ids and drops unknown keys', () => {
  const got = captureWebsiteAttribution({
    source: 'website',
    utm: { utm_source: 'google', utm_campaign: 'summer', bogus: 'x', source: 'fixture' },
    gclid: 'gclid-test',
    fbclid: 'fbclid-test',
    _fbp: 'fbp-test',
    _fbc: 'fbc-test',
  });
  assert.equal(got.utm_source, 'google');
  assert.equal(got.utm_campaign, 'summer');
  assert.equal(got.gclid, 'gclid-test');
  assert.equal(got.fbclid, 'fbclid-test');
  assert.equal(got.fbp, 'fbp-test');
  assert.equal(got.fbc, 'fbc-test');
  assert.equal(got.source, 'fixture');
  assert.equal('bogus' in got, false);
  assert.equal(hasAdClick(got), true);
});

test('conversion payloads hash email and phone and omit the raw address', () => {
  const email = 'jordan.cole@example.test';
  const events = conversionEvents({
    leadId: '00000000-0000-4000-8000-000000000001',
    stage: 'enrolled',
    email,
    phone: '5555550100',
    valueCents: 6000,
    actionSource: 'website',
    gclid: 'gclid-test',
    fbc: 'fbc-test',
    fbp: 'fbp-test',
    eventTime: 1765382400,
    pixelId: '111',
    customerId: '222',
    enrollActionId: '333',
  });
  const meta = events.filter(event => event.platform === 'meta').map(event => event.eventName);
  assert.deepEqual(meta, ['Purchase', 'Subscribe']);
  const purchase = events[0].payload.data as Record<string, unknown>[];
  assert.equal(purchase[0].action_source, 'website');
  assert.equal(purchase[0].event_id, events[0].eventId);
  const user = purchase[0].user_data as { em: string[]; ph: string[] };
  assert.equal(user.em[0], hashEmail(email));
  assert.equal(user.ph[0], hashPhone('5555550100'));
  assert.equal(user.em[0], sha256Hex(email));
  assert.equal(payloadHasRawEmail(events), false);
  const google = events.find(event => event.platform === 'google');
  const body = (google!.payload.body as { conversions: Record<string, unknown>[] }).conversions[0];
  assert.equal(body.gclid, 'gclid-test');
  assert.equal((body.userIdentifiers as { hashedEmail: string }[])[0].hashedEmail, hashEmail(email));
  assert.equal(payloadHasRawEmail(google), false);
});

test('flags off: a verified Meta notification does not fetch and does not write', async () => {
  const db = memory();
  const calls: { url: string }[] = [];
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { leadgen_id: 'lead-1', form_id: 'form-1', page_id: 'page-1' } }] }] });
  const res = await handleFacebookWebhook({
    method: 'POST',
    parts: ['v1', 'webhooks', 'facebook'],
    rawBody: raw,
    signature: sign(raw),
    pool: db.pool,
    env: { FB_APP_SECRET: SECRET, ADS_INTAKE_ENABLED: '0', META_GRAPH_FETCH_ENABLED: '0' },
    fetchImpl: fetcher(calls, metaFields),
  });
  assert.equal(res!.status, 200);
  assert.equal((res!.body as { created: number }).created, 0);
  assert.equal(calls.length, 0);
  assert.equal(db.leads.length, 0);
  assert.equal(metaGraphFetchEnabled({ META_GRAPH_FETCH_ENABLED: '0' }), false);
});

test('a bad signature never reaches Graph, even when the fetch flag is on', async () => {
  const db = memory();
  const calls: { url: string }[] = [];
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { leadgen_id: 'lead-1' } }] }] });
  const res = await handleFacebookWebhook({
    method: 'POST',
    parts: ['v1', 'webhooks', 'facebook'],
    rawBody: raw,
    signature: 'sha256=bad',
    pool: db.pool,
    env: { FB_APP_SECRET: SECRET, ADS_INTAKE_ENABLED: '1', META_GRAPH_FETCH_ENABLED: '1', META_PAGE_ACCESS_TOKEN: PAGE },
    fetchImpl: fetcher(calls, metaFields),
  });
  assert.equal(res!.status, 401);
  assert.equal(calls.length, 0);
});

test('Graph fetch stays off when the flag is 0 and the leadgen id is logged', async () => {
  const db = memory();
  const calls: { url: string }[] = [];
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { leadgen_id: 'lead-9', form_id: 'form-1', page_id: 'page-1' } }] }] });
  const res = await handleFacebookWebhook({
    method: 'POST',
    parts: ['v1', 'webhooks', 'facebook'],
    rawBody: raw,
    signature: sign(raw),
    pool: db.pool,
    env: { FB_APP_SECRET: SECRET, ADS_INTAKE_ENABLED: '1', META_GRAPH_FETCH_ENABLED: '0', META_PAGE_ACCESS_TOKEN: PAGE },
    fetchImpl: fetcher(calls, metaFields),
  });
  assert.equal((res!.body as { created: number }).created, 0);
  assert.equal(calls.length, 0);
  assert.equal(db.logs[0].status, 'awaiting_fetch');
  assert.equal(db.leads.length, 0);
});

test('Graph fetch maps the school, dedupes a second email, and hides the address from the ack', async () => {
  const db = memory();
  const calls: { url: string; init?: { headers?: Record<string, string> } }[] = [];
  const note = (id: string) => JSON.stringify({ entry: [{ changes: [{ value: { leadgen_id: id, page_id: 'page-1' } }] }] });
  const env = { FB_APP_SECRET: SECRET, ADS_INTAKE_ENABLED: '1', META_GRAPH_FETCH_ENABLED: '1', META_PAGE_ACCESS_TOKEN: PAGE, ADS_SLACK_ENABLED: '0', ADS_CONVERSIONS_ENABLED: '0' };
  const first = await handleFacebookWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'facebook'], rawBody: note('lead-1'), signature: sign(note('lead-1')),
    pool: db.pool, env, fetchImpl: fetcher(calls, metaFields),
  });
  assert.equal((first!.body as { created: number }).created, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v21\.0\/lead-1\?/);
  assert.equal(calls[0].url.includes(PAGE), false);
  assert.equal(calls[0].init?.headers?.authorization, `Bearer ${PAGE}`);
  assert.equal(db.leads[0].source, 'meta_ad');
  assert.equal(db.leads[0].location_id, 'waunakee');
  assert.equal(JSON.stringify(first!.body).includes('@'), false);

  const second = await handleFacebookWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'facebook'], rawBody: note('lead-2'), signature: sign(note('lead-2')),
    pool: db.pool, env, fetchImpl: fetcher(calls, metaFields),
  });
  assert.equal((second!.body as { created: number }).created, 0);
  assert.equal(db.leads.length, 1);
  assert.equal(db.logs.find(row => row.external_id === 'lead-2')?.status, 'updated');

  const again = await handleFacebookWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'facebook'], rawBody: note('lead-1'), signature: sign(note('lead-1')),
    pool: db.pool, env, fetchImpl: fetcher(calls, metaFields),
  });
  assert.equal((again!.body as { created: number }).created, 0);
  assert.equal(calls.length, 2);
  assert.equal(db.leads.length, 1);
});

test('google_key gates the lead form webhook and a flag of 0 writes nothing', async () => {
  const db = memory();
  const calls: { url: string }[] = [];
  const body = {
    lead_id: 'g-lead-1',
    google_key: 'hook-key',
    form_id: '10',
    campaign_id: '20',
    gcl_id: 'gclid-test',
    user_column_data: [
      { column_id: 'FULL_NAME', string_value: 'Sam Cho' },
      { column_id: 'EMAIL', string_value: 'sam.cho@example.test' },
      { column_id: 'PHONE_NUMBER', string_value: '5555550101' },
      { column_name: 'School', string_value: 'Verona' },
    ],
  };
  const missing = await handleGoogleAdsWebhook({ method: 'POST', parts: ['v1', 'webhooks', 'google-ads'], body, pool: db.pool, env: {}, fetchImpl: fetcher(calls, {}) });
  assert.equal(missing!.status, 404);
  const bad = await handleGoogleAdsWebhook({ method: 'POST', parts: ['v1', 'webhooks', 'google-ads'], body: { ...body, google_key: 'nope' }, pool: db.pool, env: { GOOGLE_ADS_WEBHOOK_KEY: 'hook-key' }, fetchImpl: fetcher(calls, {}) });
  assert.equal(bad!.status, 401);
  assert.equal(verifyGoogleKey('hook-key', 'other'), false);
  const off = await handleGoogleAdsWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'google-ads'], body, pool: db.pool,
    env: { GOOGLE_ADS_WEBHOOK_KEY: 'hook-key', ADS_INTAKE_ENABLED: '0' },
    fetchImpl: fetcher(calls, {}),
  });
  assert.equal((off!.body as { persisted: boolean }).persisted, false);
  assert.equal(db.leads.length, 0);
  assert.equal(calls.length, 0);
  const on = await handleGoogleAdsWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'google-ads'], body, pool: db.pool,
    env: { GOOGLE_ADS_WEBHOOK_KEY: 'hook-key', ADS_INTAKE_ENABLED: '1' },
    fetchImpl: fetcher(calls, {}),
  });
  assert.equal((on!.body as { created: number }).created, 1);
  assert.equal(db.leads[0].source, 'google_ad');
  assert.equal(db.leads[0].location_id, 'verona');
  assert.equal(JSON.stringify(db.payloads[0].raw).includes('hook-key'), false);
  assert.equal(calls.length, 0);
});

test('generic intake requires a token and writes nothing while the flag is off', async () => {
  const db = memory();
  const body = { school: 'eastmad', guardianName: 'Riley Cho', email: 'riley.parent@example.test', externalId: 'zap-1', gclid: 'gclid-test' };
  const open = await handleAdsIntake({
    method: 'POST', parts: ['v1', 'integrations', 'ads', 'intake'], body, pool: db.pool, env: { ADS_INTAKE_TOKEN: 'intake-token' }, actor: null, token: 'nope',
  });
  assert.equal(open!.status, 401);
  const off = await handleAdsIntake({
    method: 'POST', parts: ['v1', 'integrations', 'ads', 'intake'], body, pool: db.pool,
    env: { ADS_INTAKE_TOKEN: 'intake-token', ADS_INTAKE_ENABLED: '0' }, actor: null, token: 'intake-token',
  });
  assert.equal((off!.body as { persisted: boolean }).persisted, false);
  assert.equal(db.leads.length, 0);
  const on = await handleAdsIntake({
    method: 'POST', parts: ['v1', 'integrations', 'ads', 'intake'], body, pool: db.pool,
    env: { ADS_INTAKE_TOKEN: 'intake-token', ADS_INTAKE_ENABLED: '1', ADS_SLACK_ENABLED: '0' }, actor: null, token: 'intake-token',
  });
  assert.equal((on!.body as { persisted: boolean }).persisted, true);
  assert.equal(JSON.stringify(on!.body).includes('@'), false);
  assert.equal(db.leads.length, 1);
});

test('the long ids of Meta and Google are no card numbers, and a card number in a form is still refused', async () => {
  const id = '1202' + '1111'.repeat(3);
  const env = { GOOGLE_ADS_WEBHOOK_KEY: 'hook-key', ADS_INTAKE_TOKEN: 'intake-token', ADS_INTAKE_ENABLED: '1', ADS_SETTINGS_WRITE_ENABLED: '1' };
  const db = memory();
  const intake = (over: Record<string, unknown>) => handleAdsIntake({
    method: 'POST', parts: ['v1', 'integrations', 'ads', 'intake'], body: { school: 'verona', name: 'Pat Parent', email: 'pat.parent@example.test', ...over }, pool: db.pool, env, actor: null, token: 'intake-token',
  });
  assert.equal((await intake({ externalId: id, campaignId: id, adset_id: id }))!.status, 201);
  const google = (over: Record<string, unknown>) => handleGoogleAdsWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'google-ads'], pool: db.pool, env,
    body: { lead_id: 'g-2', google_key: 'hook-key', adgroup_id: 1202111111111, creative_id: id, user_column_data: [{ column_id: 'FULL_NAME', string_value: 'Sam Cho' }, { column_id: 'EMAIL', string_value: 'sam.cho@example.test' }, { column_name: 'School', string_value: 'Verona' }], ...over },
  });
  assert.equal((await google({}))!.status, 200);
  const kept: unknown[][] = [];
  const settings = (over: Record<string, unknown>) => handleAdsStaff({
    method: 'PUT', parts: ['v1', 'ads', 'settings'], body: { locationId: 'verona', metaPixelId: id, metaPageId: id, ...over },
    pool: { query: async (_sql: string, params: unknown[] = []) => { kept.push(params); return { rows: [], rowCount: 1 }; } } as unknown as Sql, env, actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null } as never,
  });
  assert.equal((await settings({}))!.status, 200);
  assert.deepEqual(kept[0].slice(0, 3), ['verona', id, id]);
  const card = '4111' + '1111'.repeat(3);
  await assert.rejects(() => intake({ childName: card }), /Card numbers/);
  await assert.rejects(() => google({ user_column_data: [{ column_id: 'FULL_NAME', string_value: card }] }), /Card numbers/);
  await assert.rejects(() => settings({ enrollValueCents: card }), /Card numbers/);
});

test('slack and conversion flush make no network call while their flags are 0', async () => {
  const calls: { url: string }[] = [];
  const fetchImpl = fetcher(calls, { ok: true });
  const db = memory();
  await handleAdsIntake({
    method: 'POST', parts: ['v1', 'integrations', 'ads', 'intake'],
    body: { school: 'deforest', name: 'Pat Parent', email: 'pat.parent@example.test', externalId: 'zap-2' },
    pool: db.pool,
    env: { ADS_INTAKE_TOKEN: 'intake-token', ADS_INTAKE_ENABLED: '1', ADS_SLACK_ENABLED: '0', ADS_CONVERSIONS_ENABLED: '0', META_CAPI_ENABLED: '0', GOOGLE_ADS_UPLOAD_ENABLED: '0' },
    actor: null,
    token: 'intake-token',
    fetchImpl,
  });
  assert.equal(calls.length, 0);
  assert.equal(db.sqls.some(sql => /automation_workflows/i.test(sql)), false);
  const queueDb = {
    query: async (sql: string) => {
      if (/from ad_conversion_queue/i.test(sql)) {
        return { rows: [{ id: 'q1', platform: 'meta', attempts: 0, payload: { pixelId: '111', data: [{ user_data: { em: ['abc'] } }] } }], rowCount: 1 };
      }
      throw new Error('unexpected ' + sql);
    },
  } as unknown as Sql;
  const flushed = await flushAdConversions(queueDb, { META_CAPI_ENABLED: '0', GOOGLE_ADS_UPLOAD_ENABLED: '0' }, fetchImpl);
  assert.equal(flushed.held, 1);
  assert.equal(flushed.sent, 0);
  assert.equal(calls.length, 0);
});

test('fetchMetaLead puts the token in the header, not the url', async () => {
  const calls: { url: string; init?: { headers?: Record<string, string> } }[] = [];
  const got = await fetchMetaLead('lead-1', PAGE, fetcher(calls, metaFields));
  assert.equal(got.campaign_name, 'summer-trial');
  assert.equal(calls[0].url.includes(PAGE), false);
  assert.match(calls[0].init?.headers?.authorization || '', /^Bearer /);
});

test('wrangler flags default to 0 and the staff board asks for the ads report', () => {
  const wrangler = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  for (const flag of ['ADS_INTAKE_ENABLED', 'META_GRAPH_FETCH_ENABLED', 'ADS_SLACK_ENABLED', 'ADS_CONVERSIONS_ENABLED', 'META_CAPI_ENABLED', 'GOOGLE_ADS_UPLOAD_ENABLED', 'ADS_SETTINGS_WRITE_ENABLED', 'ADS_AUTOMATION_ENROLL_ENABLED']) {
    assert.match(wrangler, new RegExp(`"${flag}": "0"`));
  }
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(staff, /data-act="pipe-source"/);
  assert.match(staff, /\/v1\/ads\/report/);
  assert.match(staff, /sourceBadge: 'Meta'/);
  const migration = readFileSync(join(root, '../migrations/133_ads_leads.sql'), 'utf8');
  assert.match(migration, /ad_lead_payloads/);
});
