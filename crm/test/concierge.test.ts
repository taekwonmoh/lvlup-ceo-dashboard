/**
 * AI booking concierge (src/concierge.ts). The decision + drafting logic is pure; the
 * config/handle endpoints are DB-free via a mock pool. Proves: active-hours + auto-pause-
 * on-staff-reply + follow-up-cap decision rules; the deterministic draft (greet vs offer);
 * staff guard + school scope; the CONCIERGE_ENABLED gate (handle is a preview that persists
 * nothing while off; config PUT disabled while off); and nothing ever sends or charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import {
  withinActiveHours, staffTookOver, conciergeDecision, detectProgram, draftConciergeReply,
  handleConciergeConfig, handleConciergeHandle, isConciergeConfigPath, isConciergeHandlePath,
  conciergeEnabled, type ConciergeConfig, type ThreadState,
} from '../src/concierge.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const CONFIG: ConciergeConfig = { enabled: true, channels: ['sms'], identity: null, tone: 'friendly', activeHours: { always: true }, followupCap: 3, bookingLink: 'https://book/x', offer: 'Two free weeks!' };
const THREAD: ThreadState = { status: 'active', programInterest: null, followupCount: 0, lastStaffReplyAt: null, lastBotReplyAt: null };

test('path + flag helpers', () => {
  assert.equal(isConciergeConfigPath('GET', ['v1', 'concierge', 'config']), true);
  assert.equal(isConciergeConfigPath('PUT', ['v1', 'concierge', 'config']), true);
  assert.equal(isConciergeHandlePath('POST', ['v1', 'concierge', 'handle']), true);
  assert.equal(conciergeEnabled({ CONCIERGE_ENABLED: '1' }), true);
});

test('active hours', () => {
  assert.equal(withinActiveHours({ always: true }, '03:00'), true);
  assert.equal(withinActiveHours({ start: '09:00', end: '21:00' }, '10:00'), true);
  assert.equal(withinActiveHours({ start: '09:00', end: '21:00' }, '22:00'), false);
});

test('staffTookOver: human reply after the last bot message', () => {
  assert.equal(staffTookOver(THREAD), false);
  assert.equal(staffTookOver({ ...THREAD, lastStaffReplyAt: '2026-06-15T10:00:00Z' }), true);
  assert.equal(staffTookOver({ ...THREAD, lastBotReplyAt: '2026-06-15T10:05:00Z', lastStaffReplyAt: '2026-06-15T10:00:00Z' }), false);
  assert.equal(staffTookOver({ ...THREAD, lastBotReplyAt: '2026-06-15T10:00:00Z', lastStaffReplyAt: '2026-06-15T10:05:00Z' }), true);
});

test('decision: reply, pause on takeover, and the skips', () => {
  assert.deepEqual(conciergeDecision({ config: CONFIG, thread: THREAD, nowHHMM: '10:00' }).action, 'reply');
  assert.deepEqual(conciergeDecision({ config: { ...CONFIG, enabled: false }, thread: THREAD, nowHHMM: '10:00' }), { action: 'skip', reason: 'concierge_off_for_school' });
  assert.deepEqual(conciergeDecision({ config: CONFIG, thread: { ...THREAD, status: 'paused' }, nowHHMM: '10:00' }).reason, 'thread_paused');
  assert.deepEqual(conciergeDecision({ config: CONFIG, thread: { ...THREAD, lastStaffReplyAt: '2026-06-15T10:00:00Z' }, nowHHMM: '10:00' }), { action: 'pause', reason: 'staff_took_over' });
  assert.deepEqual(conciergeDecision({ config: { ...CONFIG, activeHours: { start: '09:00', end: '12:00' } }, thread: THREAD, nowHHMM: '22:00' }).reason, 'outside_active_hours');
  assert.deepEqual(conciergeDecision({ config: CONFIG, thread: { ...THREAD, followupCount: 3 }, nowHHMM: '10:00' }).reason, 'followup_cap_reached');
});

test('program detection + draft (greet vs offer)', () => {
  assert.equal(detectProgram('Do you have taekwondo for my son?'), 'Taekwondo');
  assert.equal(detectProgram('interested in your tiger cubs class'), 'Tigers');
  assert.equal(detectProgram('just saying hi'), null);
  const greet = draftConciergeReply({ config: CONFIG, thread: THREAD, inboundText: 'hi there' });
  assert.match(greet, /Which program/);
  const offer = draftConciergeReply({ config: CONFIG, thread: THREAD, inboundText: 'taekwondo please' });
  assert.match(offer, /Taekwondo/);
  assert.match(offer, /https:\/\/book\/x/);
  assert.match(offer, /Two free weeks!/);
});

// ---- endpoints (mock pool) ----

function pool() {
  const config: Record<string, any>[] = [];
  const threads: Record<string, any>[] = [];
  return {
    _config: config, _threads: threads,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from concierge_config where location_id/i.test(sql)) { const c = config.find(x => x.location_id === params[0]); return { rows: c ? [c] : [], rowCount: c ? 1 : 0 }; }
      if (/^\s*insert into concierge_config/i.test(sql)) {
        const [location_id, enabled, channels, identity, tone, active_hours, followup_cap, booking_link, offer] = params as any[];
        let c = config.find(x => x.location_id === location_id);
        const vals = { location_id, enabled, channels, identity, tone, active_hours: JSON.parse(active_hours), followup_cap, booking_link, offer };
        if (c) Object.assign(c, vals); else { c = vals; config.push(c); }
        return { rows: [c], rowCount: 1 };
      }
      if (/from concierge_threads where location_id/i.test(sql)) { const t = threads.find(x => x.location_id === params[0] && x.contact_key === params[1]); return { rows: t ? [t] : [], rowCount: t ? 1 : 0 }; }
      if (/^\s*insert into concierge_threads/i.test(sql)) { threads.push({ id: 't' + (threads.length + 1), location_id: params[0], contact_key: params[1], status: params[2], program_interest: params[3], followup_count: params[4] }); return { rows: [], rowCount: 1 }; }
      if (/^\s*update concierge_threads/i.test(sql)) { const t = threads.find(x => x.id === params[0]); if (t) { t.status = params[1]; t.followup_count = (t.followup_count || 0) + (params[3] || 0); } return { rows: [], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _config: any[]; _threads: any[] };
}

test('config: GET default; PUT gated off (disabled) then on (persists)', async () => {
  const p = pool() as any;
  const got = await handleConciergeConfig({ method: 'GET', search: new URLSearchParams({ location: 'waunakee' }), actor: actor('admin'), body: {}, pool: p, env: {} });
  assert.equal((got.body as any).config.enabled, false); // default

  const off = await handleConciergeConfig({ method: 'PUT', actor: actor('admin'), body: { locationId: 'waunakee', enabled: true }, pool: p, env: { CONCIERGE_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal(p._config.length, 0);

  const on = await handleConciergeConfig({ method: 'PUT', actor: actor('admin'), body: { locationId: 'waunakee', enabled: true, followupCap: 2, bookingLink: 'https://b/x' }, pool: p, env: { CONCIERGE_ENABLED: '1' } });
  assert.equal((on.body as any).persisted, true);
  assert.equal((on.body as any).charged, false);
  assert.equal(p._config.length, 1);
});

test('handle: preview drafts a reply but persists/sends nothing while gated off', async () => {
  const p = pool() as any;
  p._config.push({ location_id: 'waunakee', enabled: true, channels: ['sms'], identity: null, tone: 'friendly', active_hours: { always: true }, followup_cap: 3, booking_link: 'https://b/x', offer: null });
  const res = await handleConciergeHandle({ actor: actor('admin'), body: { locationId: 'waunakee', channel: 'sms', from: '+16085550100', body: 'do you have taekwondo?' }, pool: p, env: { CONCIERGE_ENABLED: '0' } });
  const b = res.body as any;
  assert.equal(b.action, 'reply');
  assert.match(b.draft, /Taekwondo/);
  assert.equal(b.sent, false);
  assert.equal(b.persisted, false);
  assert.equal(b.charged, false);
  assert.equal(p._threads.length, 0); // nothing persisted in preview
});

test('handle: gated on records thread state (and never sends)', async () => {
  const p = pool() as any;
  p._config.push({ location_id: 'waunakee', enabled: true, channels: ['sms'], identity: null, tone: 'friendly', active_hours: { always: true }, followup_cap: 3, booking_link: 'https://b/x', offer: null });
  const res = await handleConciergeHandle({ actor: actor('admin'), body: { locationId: 'waunakee', channel: 'sms', from: '+16085550100', body: 'taekwondo please' }, pool: p, env: { CONCIERGE_ENABLED: '1' } });
  assert.equal((res.body as any).sent, false);
  assert.equal((res.body as any).persisted, true);
  assert.equal(p._threads.length, 1);
  assert.equal(p._threads[0].followup_count, 1);
});

test('non-staff refused; cross-school blocked', async () => {
  await assert.rejects(
    () => handleConciergeConfig({ method: 'GET', search: new URLSearchParams({ location: 'waunakee' }), actor: actor('member'), body: {}, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
  await assert.rejects(
    () => handleConciergeHandle({ actor: actor('staff', ['verona']), body: { locationId: 'waunakee', channel: 'sms', from: '+1', body: 'hi' }, pool: pool(), env: { CONCIERGE_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('staff UI exposes the Sensei admin + tester', () => {
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(js, /adminSenseiTab\(\)/);
  assert.match(js, /\/v1\/concierge\/config/);
  assert.match(js, /\/v1\/concierge\/handle/);
  assert.match(js, /act === 'sn-save'/);
  assert.match(js, /act === 'sn-test-run'/);
  assert.match(js, /CONCIERGE_ENABLED=0/);
});

test('migration 104 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/104_concierge.sql'), 'utf8');
  assert.match(sql, /create table if not exists concierge_config/i);
  assert.match(sql, /create table if not exists concierge_threads/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
});
