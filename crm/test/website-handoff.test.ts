import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrmError } from '../src/errors.ts';
import { AUTHNET_SANDBOX_ENDPOINT } from '../src/authorize.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql } from '../src/query.ts';
import {
  PREPAID_OFFERS,
  SESSION_LINKS,
  WEBSITE_LINK_CHANGES,
  handleFinanceSnapshot,
  handleWebsiteHandoff,
  partyWidget,
  publicSchedule,
} from '../src/website-handoff.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const approved = JSON.parse(readFileSync(join(root, 'fixtures/authnet/approved.json'), 'utf8'));
const contactScheme = new RegExp(['t', 'e', 'l', ':'].join('') + '|' + ['s', 'm', 's', ':'].join(''), 'i');

function memoryPool(): Sql & { calls: Array<{ text: string; params?: unknown[] }> } {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  return {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      if (/returning id/i.test(text)) return { rows: [{ id: '11111111-1111-4111-8111-111111111111' }], rowCount: 1 };
      if (/website_finance_snapshot/i.test(text)) {
        return { rows: [{ location_id: 'waunakee', expected_billing_cents: 100, collected_cents: 80, pending_cents: 20, paying_members: 2, is_partial: true, as_of: '2026-12-09' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

const secret = 'test-secret';
const feed = 'feed-token-sample';

async function handoff(path: string, init: { method?: string; body?: Record<string, unknown>; env?: Record<string, string>; search?: string; token?: string; fetchImpl?: typeof fetch; pool?: Sql | null } = {}) {
  const url = new URL('http://localhost' + path + (init.search || ''));
  return handleWebsiteHandoff({
    method: init.method || 'GET',
    parts: url.pathname.split('/').filter(Boolean),
    search: url.searchParams,
    body: init.body || {},
    env: init.env || {},
    pool: init.pool,
    tokenSecret: secret,
    allowLocalTokens: true,
    rosterToken: init.token,
    fetchImpl: init.fetchImpl,
  });
}

test('flags default off and the schedule stays unpublished', async () => {
  const res = await handoff('/v1/public/schedule?school=eastmadison&week=2026-12-07');
  const body = res.body as { disabled: boolean; address: string; sessions: unknown[]; hours: { fri: string; sat: string; sun: string } };
  assert.equal(body.disabled, true);
  assert.equal(body.address, 'Madison, WI 53718');
  assert.deepEqual(body.sessions, []);
  assert.equal(body.hours.fri, 'Closed');
  assert.equal(body.hours.sat, '9:00 AM–1:00 PM');
  assert.equal(body.hours.sun, 'Closed');
  const live = publicSchedule({ school: 'waunakee', week: '2026-12-07', enabled: true });
  assert.equal(live.hours.fri, '3:00–7:30 PM');
  assert.ok(live.sessions.some(row => row.date === '2026-12-11'));
  const forest = publicSchedule({ school: 'deforest', week: '2026-12-07', enabled: true });
  assert.equal(forest.hours.sat, 'Closed');
  assert.equal(forest.sessions.some(row => row.date === '2026-12-12'), false);
});

test('print schedule is HTML only when its flag is on', async () => {
  const dark = await handoff('/v1/public/schedule/print?school=goninjaW&week=2026-12-07');
  assert.equal(dark.text, undefined);
  assert.equal((dark.body as { disabled: boolean }).disabled, true);
  const lit = await handoff('/v1/public/schedule/print?school=goninjaW&week=2026-12-07', { env: { PUBLIC_PRINT_SCHEDULE_ENABLED: '1' } });
  assert.match(lit.text || '', /Ninja kids/);
  assert.equal(contactScheme.test(lit.text || ''), false);
  assert.match(lit.text || '', /9:00 AM–1:00 PM/);
});

test('prepaid catalog keeps the public product urls and includes belt tests', async () => {
  assert.equal(PREPAID_OFFERS.length, 19);
  const res = await handoff('/v1/public/prepaid?school=waunakee');
  const body = res.body as { disabled: boolean; note: string; offers: Array<{ productId: string; beltTestFeeCents: number; includesBeltTests: boolean }> };
  assert.equal(body.disabled, true);
  assert.match(body.note, /includes all belt tests/);
  assert.equal(body.offers.every(row => row.includesBeltTests && row.beltTestFeeCents === 0), true);
  const ids = new Set(body.offers.map(row => row.productId));
  assert.equal(ids.has('149477'), true);
  assert.equal(ids.has('148936'), true);
});

test('shop and prepaid checkout stays on the sandbox and does nothing while the flag is off', async () => {
  let called = 0;
  const fetchImpl: typeof fetch = async () => { called += 1; return new Response('{}'); };
  const dark = await handoff('/v1/public/prepaid/checkout', {
    method: 'POST',
    env: { AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1', PUBLIC_SHOP_ENABLED: '0' },
    fetchImpl,
    body: { school: 'waunakee', productId: '149477', email: 'pat@example.test', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'tok_sandbox_sample_value_ok' } },
  });
  assert.equal((dark.body as { charged: boolean; persisted: boolean }).charged, false);
  assert.equal((dark.body as { persisted: boolean }).persisted, false);
  assert.equal(called, 0);

  await assert.rejects(
    () => handoff('/v1/public/shop/checkout', {
      method: 'POST',
      env: { PUBLIC_SHOP_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_API_LOGIN_ID: 'login', AUTHORIZENET_TRANSACTION_KEY: 'key' },
      pool: memoryPool(),
      fetchImpl,
      body: { school: 'waunakee', slug: 'water-bottle', email: 'pat@example.test', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'tok_sandbox_sample_value_ok' } },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'live_disabled',
  );
  assert.equal(called, 0);
});

test('an enabled sandbox checkout posts an Accept.js token and not a card', async () => {
  let url = '';
  let payload = '';
  const fetchImpl: typeof fetch = async (input, init) => {
    url = String(input);
    payload = String(init?.body || '');
    return new Response(JSON.stringify(approved), { status: 200 });
  };
  const pool = memoryPool();
  const res = await handoff('/v1/public/shop/checkout', {
    method: 'POST',
    env: {
      PUBLIC_SHOP_ENABLED: '1',
      AUTHORIZENET_MODE: 'sandbox',
      AUTHORIZENET_API_LOGIN_ID: 'sandbox-login',
      AUTHORIZENET_TRANSACTION_KEY: 'sandbox-key',
    },
    pool,
    fetchImpl,
    body: { school: 'verona', slug: 'water-bottle', qty: 2, email: 'pat@example.test', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'tok_sandbox_sample_value_ok' } },
  });
  const body = res.body as { charged: boolean; sandbox: boolean; transactionId: string; quote: { amountCents: number } };
  assert.equal(res.status, 201);
  assert.equal(body.charged, true);
  assert.equal(body.sandbox, true);
  assert.equal(body.transactionId, '40056789012');
  assert.equal(body.quote.amountCents, 2400);
  assert.equal(url, AUTHNET_SANDBOX_ENDPOINT);
  assert.match(payload, /opaqueData/);
  assert.equal(payload.includes('cardNumber'), false);
  assert.equal(JSON.stringify(body).includes('accountNumber'), false);
  assert.match(pool.calls.map(call => call.text).join('\n'), /website_checkout_intents/);
});

test('party widgets map the members-page gym ids and prices', async () => {
  const wau = await handoff('/v1/public/party-widgets?gym=D8gKq');
  const ver = partyWidget('leQdd', true);
  assert.equal((wau.body as { locationId: string; priceCents: number; bookable: boolean }).locationId, 'goninjaW');
  assert.equal((wau.body as { priceCents: number }).priceCents, 29900);
  assert.equal((wau.body as { bookable: boolean }).bookable, false);
  assert.equal(ver.locationId, 'goninjaV');
  assert.equal(ver.priceCents, 27900);
  assert.equal(ver.bookable, true);
  await assert.rejects(() => handoff('/v1/public/party-widgets?gym=nope'), (err: unknown) => err instanceof CrmError && err.status === 404);
});

test('session ids from the invitational rows resolve to event slugs', async () => {
  const res = await handoff('/v1/public/sessions/1721243', { env: { PUBLIC_SESSION_LINKS_ENABLED: '1' } });
  const body = res.body as { slug: string; school: string; crmPath: string; bookable: boolean };
  assert.equal(body.slug, 'lvlup-invitational-november-2026');
  assert.equal(body.school, 'waunakee');
  assert.equal(body.crmPath, '/events/lvlup-invitational-november-2026?school=waunakee');
  assert.equal(body.bookable, true);
  assert.equal(SESSION_LINKS.length, 6);
  const dark = await handoff('/v1/public/sessions/1721585');
  assert.equal((dark.body as { bookable: boolean; school: string }).bookable, false);
  assert.equal((dark.body as { school: string }).school, 'verona');
});

test('the contact form drops phone fields and writes only when enabled', async () => {
  const dark = await handoff('/v1/public/contact', {
    method: 'POST',
    pool: memoryPool(),
    body: { school: 'verona', name: 'Jordan Sample', email: 'jordan.sample@example.test', message: 'A question about class.' },
  });
  assert.equal((dark.body as { persisted: boolean }).persisted, false);
  await assert.rejects(
    () => handoff('/v1/public/contact', { method: 'POST', body: { school: 'verona', name: 'Jordan Sample', email: 'jordan.sample@example.test', message: 'Hi', phone: '555' } }),
    (err: unknown) => err instanceof CrmError && err.code === 'contact_not_allowed',
  );
  const pool = memoryPool();
  const lit = await handoff('/v1/public/contact', {
    method: 'POST',
    env: { PUBLIC_CONTACT_ENABLED: '1' },
    pool,
    body: { school: 'eastmad', name: 'Jordan Sample', email: 'jordan.sample@example.test', message: 'Hello from the members page.' },
  });
  assert.equal(lit.status, 201);
  assert.match(pool.calls.map(call => call.text).join('\n'), /website_contact_messages/);
});

test('the roster feed refuses a live project and a phone column', async () => {
  await assert.rejects(
    () => handoff('/v1/integrations/roster-feed', {
      method: 'POST',
      token: feed,
      env: { ROSTER_FEED_TOKEN: feed, ROSTER_FEED_ENABLED: '1', DATABASE_URL: 'postgres://db.xxyndswrierztzdbjvrd.supabase.co/postgres' },
      pool: memoryPool(),
      body: { school: 'waunakee', rows: [{ firstName: 'Riley', lastName: 'Sample', joined: '2026-01-02', status: 'active' }] },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'live_backend',
  );
  await assert.rejects(
    () => handoff('/v1/integrations/roster-feed', {
      method: 'POST',
      token: feed,
      env: { ROSTER_FEED_TOKEN: feed },
      body: { school: 'waunakee', csv: 'First Name,Last Name,Phone,Status\nRiley,Sample,555,active\n' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'contact_not_allowed',
  );
  const dark = await handoff('/v1/integrations/roster-feed', {
    method: 'POST',
    token: feed,
    env: { ROSTER_FEED_TOKEN: feed },
    pool: memoryPool(),
    body: { school: 'waunakee', note: 'Instructor note sample', rows: [{ firstName: 'Riley', lastName: 'Sample', joined: '2026-01-02', status: 'active' }] },
  });
  assert.equal((dark.body as { persisted: boolean; accepted: number }).persisted, false);
  assert.equal((dark.body as { accepted: number }).accepted, 1);
  const pool = memoryPool();
  const lit = await handoff('/v1/integrations/roster-feed', {
    method: 'POST',
    token: feed,
    env: { ROSTER_FEED_TOKEN: feed, ROSTER_FEED_ENABLED: '1' },
    pool,
    body: { school: 'waunakee', rows: [{ firstName: 'Riley', lastName: 'Sample', joined: '2026-01-02', status: 'active' }] },
  });
  assert.equal(lit.status, 201);
  assert.equal(JSON.stringify(lit.body).includes('Riley'), false);
  assert.match(pool.calls.map(call => call.text).join('\n'), /website_roster_rows/);
});

test('finance snapshot is staff-only and empty until the flag is on', async () => {
  const actor: Actor = { role: 'staff', email: 'fin@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9_000_000_000 };
  const desk: Actor = { ...actor, canFinance: false };
  const dark = await handleFinanceSnapshot({
    method: 'GET', parts: ['v1', 'finance', 'snapshot'], search: new URLSearchParams('month=2026-12'), actor, env: {}, pool: memoryPool(),
  });
  const darkBody = dark.body as { disabled: boolean; locations: Array<{ collected: number | null }>; liveGymdesk: boolean };
  assert.equal(darkBody.disabled, true);
  assert.equal(darkBody.liveGymdesk, false);
  assert.equal(darkBody.locations.every(row => row.collected == null), true);
  await assert.rejects(
    () => handleFinanceSnapshot({ method: 'GET', parts: ['v1', 'finance', 'snapshot'], search: new URLSearchParams('month=2026-12'), actor: desk, env: { FINANCE_SNAPSHOT_ENABLED: '1' } }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  const lit = await handleFinanceSnapshot({
    method: 'GET', parts: ['v1', 'finance', 'snapshot'], search: new URLSearchParams('month=2026-12'), actor, env: { FINANCE_SNAPSHOT_ENABLED: '1' }, pool: memoryPool(),
  });
  const waunakee = (lit.body as { locations: Array<{ locId: string; collected: number | null }> }).locations.find(row => row.locId === 'waunakee');
  assert.equal(waunakee?.collected, 80);
});

test('Go Ninja login and the playbook roster stay dark', async () => {
  const dark = await handoff('/v1/public/goninja/login/otp', { method: 'POST', body: { school: 'goninjaW', email: 'parent@example.test' } });
  assert.equal((dark.body as { disabled: boolean; previewCode?: string }).disabled, true);
  assert.equal((dark.body as { previewCode?: string }).previewCode, undefined);
  await assert.rejects(
    () => handoff('/v1/public/goninja/login/otp', { method: 'POST', env: { GONINJA_MEMBER_LOGIN_ENABLED: '1' }, body: { school: 'goninjaW', email: 'parent@gmail.com' } }),
    (err: unknown) => err instanceof CrmError && err.code === 'sandbox_only',
  );
  const otp = await handoff('/v1/public/goninja/login/otp', { method: 'POST', env: { GONINJA_MEMBER_LOGIN_ENABLED: '1' }, body: { school: 'goninjaV', email: 'parent@example.test' } });
  const code = (otp.body as { previewCode: string }).previewCode;
  const session = await handoff('/v1/public/goninja/login/session', { method: 'POST', env: { GONINJA_MEMBER_LOGIN_ENABLED: '1' }, body: { school: 'goninjaV', email: 'parent@example.test', code } });
  assert.equal(typeof (session.body as { token: string }).token, 'string');
  const roster = await handoff('/v1/public/party-playbook/roster?school=goninjaW');
  assert.equal((roster.body as { line: string | null }).line, null);
  const open = await handoff('/v1/public/party-playbook/roster?school=goninjaW', { env: { PARTY_PLAYBOOK_ROSTER_ENABLED: '1' } });
  assert.equal((open.body as { line: string; guests: Array<{ childLast: string }> }).line, 'Open the party roster.');
  assert.equal((open.body as { guests: Array<{ childLast: string }> }).guests[0].childLast, 'Sample');
});

test('the website link doc names every replacement', () => {
  const doc = readFileSync(join(root, '../docs/crm/WEBSITE-HANDOFF.md'), 'utf8');
  for (const change of WEBSITE_LINK_CHANGES) {
    assert.equal(doc.includes(change.flag), true, change.flag);
    assert.equal(doc.includes(change.toApi), true, change.toApi);
  }
  assert.match(doc, /149477/);
  assert.match(doc, /1721243/);
  assert.match(doc, /D8gKq/);
  assert.match(doc, /leQdd/);
  assert.equal(contactScheme.test(doc), false);
  const pages = ['schedule.html', 'schedule-print.html', 'shop.html', 'prepaid.html', 'party-widget.html', 'session.html', 'contact.html', 'roster-feed.html', 'finance-snapshot.html', 'goninja-login.html', 'party-playbook.html'];
  for (const page of pages) {
    const html = readFileSync(join(root, 'preview', page), 'utf8');
    assert.equal(contactScheme.test(html), false, page);
    assert.match(html, /website-handoff\.js/);
  }
});
