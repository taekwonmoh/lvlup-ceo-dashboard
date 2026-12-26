/** What the live desk shows for a hostile name, a list that did not load, and a login without billing. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleStaffContacts } from '../src/family-contacts.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true };
const ok = (body: unknown): Reply => ({ status: 200, body });
const HEALTH = { ok: true, charges: true, staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' };
const boot = (hash: string, replies: Record<string, Reply | (() => Reply)>) => bootDesk(hash, path => {
  if (path === '/v1/me') return ok(OWNER);
  if (path === '/v1/health') return replies[path] as Reply || ok(HEALTH);
  const reply = replies[path];
  return typeof reply === 'function' ? reply() : reply || ok({});
});

test('a contact name with code in it is shown as text in the inbox', async () => {
  const bad = '<img src=x onerror=alert(1)>';
  const desk = boot('#messages', {
    '/v1/messages/threads': ok({ threads: [{ id: 't1', family_name: 'Birch family', subject: 'Schedule', location_id: 'waunakee', status: 'open', staff_unread_count: 1 }] }),
    '/v1/messages/threads/t1': ok({ thread: { id: 't1' }, messages: [], destinations: { ['sms']: [{ name: bad, address: bad }], email: [{ name: bad, address: bad }] } }),
  });
  await desk.settle();
  desk.click('inbox-view', { 'data-view': 'family' });
  await desk.settle();
  desk.click('thread-open', { 'data-id': 't1' });
  await desk.settle();
  for (const channel of ['sms', 'email']) {
    desk.click('reply-channel', { 'data-channel': channel });
    assert.match(desk.html(), /Goes right away to &lt;img/);
    assert.doesNotMatch(desk.html(), /<img src=x/);
  }
});

test('a contact name cannot be saved with code in it', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const saved: string[] = [];
  const pool = { query: async (sql: string) => { if (/insert|update/i.test(sql)) saved.push(sql); return { rows: [{ id, family_id: id, location_id: 'waunakee', n: 0 }], rowCount: 1 }; }, connect: async () => ({ query: pool.query, release() {} }) } as any;
  await assert.rejects(handleStaffContacts({
    method: 'POST', parts: ['v1', 'desk', 'members', id, 'contacts'], actor: { ...OWNER, exp: 9e9 }, pool, env: {},
    body: { firstName: '<img src=x onerror=alert(1)>', lastName: 'Sample', relationship: 'Dad', phone: '608 555 0100' },
  } as any), (err: any) => err.status === 400 && err.code === 'bad_name');
  assert.deepEqual(saved, []);
});

test('Billing and Transactions do not say charges are off while they are on', async () => {
  for (const hash of ['#billing', '#transactions']) {
    const on = boot(hash, {});
    await on.settle();
    assert.doesNotMatch(on.html(), /charges are off|charges are turned off/i, hash);
  }
  const off = boot('#billing', { '/v1/health': ok({ ...HEALTH, charges: false }) });
  await off.settle();
  assert.match(off.html(), /Card charges are turned off right now/);
});

test('a party board that did not load says so, and Try again asks once more', async () => {
  let answer: Reply = { status: 500, body: { error: { code: 'internal_error', message: 'x' } } };
  const desk = boot('#today', { '/v1/staff/me': ok({ ...OWNER, allSchools: true }), '/v1/parties/board': () => answer });
  await desk.settle();
  desk.click('party-list');
  await desk.settle();
  assert.match(desk.html(), /The party board did not load\./);
  assert.doesNotMatch(desk.html(), /No part(y|ies)/);
  answer = ok({ locationId: 'goninjaW', school: 'Waunakee', bookingOn: false, today: '2027-01-02', may: {}, times: [], attention: { needsCheck: [{ id: 'p1', childName: 'Riley', date: '2027-01-09', time: '13:00', reason: '' }] } });
  desk.click('pd-retry');
  await desk.settle();
  assert.match(desk.html(), /Check this party: Riley/);
  assert.doesNotMatch(desk.html(), /did not load/);
});
