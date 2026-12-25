/**
 * Belt-testing event management (src/belt-testing.ts). The belt-order report is pure; the
 * handler is DB-free via a stateful mock pool. Proves: staff guard + school scope; the
 * BELT_TESTING_ENABLED write gate (off ⇒ disabled, nothing written); create event / add
 * student / score+paid / promote; anti-double-promotion (a second promote is 409); the
 * belt-order counts; and charged:false throughout (nothing charges).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { handleTestingEvents, isTestingEventsPath, beltTestingEnabled, beltOrderReport } from '../src/belt-testing.ts';
import { testingRegistrationGate, TESTING_MIN_CLASSES } from '../src/eligibility.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MEMBER = '00000000-0000-4000-8000-0000000000aa';
const OTHER = '00000000-0000-4000-8000-0000000000bb';

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool() {
  const events: Record<string, any>[] = [];
  const regs: Record<string, any>[] = [];
  const members: Record<string, string> = { [MEMBER]: 'waunakee', [OTHER]: 'verona' };
  let seq = 0;
  let classCount = 20; // default: comfortably over the 12-class minimum
  let lastPromotion: string | null = null;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const api: any = {
    _events: events, _regs: regs,
    setClasses: (n: number) => { classCount = n; },
    setLastPromotion: (d: string | null) => { lastPromotion = d; },
    query: async (sql: string, params: unknown[] = []) => {
      if (/left join lateral/i.test(sql)) return { rows: [{ rank_label: 'White', program_label: 'Taekwondo', event_id: null }], rowCount: 1 };
      // Testing class gate: last promotion + classes-since count.
      if (/from member_rank_events/i.test(sql)) return { rows: [{ d: lastPromotion }], rowCount: 1 };
      if (/from bookings b/i.test(sql) && /counts_toward_rank/i.test(sql)) return { rows: [{ n: classCount }], rowCount: 1 };
      if (/^\s*insert into testing_events/i.test(sql)) { const [name, test_on, location_id, price_cents] = params as any[]; const r = { id: uid(), name, test_on, held_on: test_on, location_id, price_cents, status: 'planned' }; events.push(r); return { rows: [r], rowCount: 1 }; }
      if (/from testing_events where id/i.test(sql)) { const e = events.find(x => x.id === params[0]); return { rows: e ? [e] : [], rowCount: e ? 1 : 0 }; }
      if (/from testing_events/i.test(sql)) { const scope = params.find(p => Array.isArray(p)) as string[] | undefined; const out = scope ? events.filter(e => scope.includes(e.location_id)) : events; return { rows: out, rowCount: out.length }; }
      if (/select id, location_id from members where id/i.test(sql)) { const loc = members[params[0] as string]; return { rows: loc ? [{ id: params[0], location_id: loc }] : [], rowCount: loc ? 1 : 0 }; }
      if (/^\s*insert into testing_registrations/i.test(sql)) {
        const [event_id, member_id, next_rank, classes_at_registration, under_min_override] = params as any[];
        let r = regs.find(x => x.testing_event_id === event_id && x.member_id === member_id);
        if (r) { if (next_rank) r.next_rank = next_rank; r.status = 'registered'; r.classes_at_registration = classes_at_registration; r.under_min_override = under_min_override; }
        else { r = { id: uid(), testing_event_id: event_id, member_id, next_rank, score: null, paid: false, nominated: false, promoted: false, status: 'registered', classes_at_registration, under_min_override, first_name: 'Test', last_name: 'Student' }; regs.push(r); }
        return { rows: [r], rowCount: 1 };
      }
      if (/from testing_registrations r join members m/i.test(sql)) { const rows = regs.filter(r => r.testing_event_id === params[0]); return { rows, rowCount: rows.length }; }
      if (/select id, member_id, next_rank, status, promoted from testing_registrations where id/i.test(sql)) { const r = regs.find(x => x.id === params[0] && x.testing_event_id === params[1]); return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 }; }
      if (/^\s*update testing_registrations set/i.test(sql)) {
        const r = regs.find(x => x.id === params[0]); if (!r) return { rows: [], rowCount: 0 };
        // Apply each `col = $N` to the matching param, skipping the WHERE key (id).
        for (const mm of sql.matchAll(/(\w+) = \$(\d+)/g)) {
          const col = mm[1]; const pi = Number(mm[2]) - 1;
          if (col !== 'id') r[col] = params[pi];
        }
        return { rows: [], rowCount: 1 };
      }
      // The promotion itself is proven against Postgres in promote-db.test.ts.
      if (/from members where id = \$1 for update/i.test(sql)) return { rows: [{ location_id: members[params[0] as string] }], rowCount: 1 };
      if (/from ranks where canonical_id/i.test(sql)) return { rows: [{ id: 'rank-1', name: 'Yellow' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  api.connect = async () => ({ query: api.query, release() {} });
  return api as SqlPool & { _events: any[]; _regs: any[]; setClasses: (n: number) => void; setLastPromotion: (d: string | null) => void };
}

test('path + flag helpers', () => {
  assert.equal(isTestingEventsPath('POST', ['v1', 'testing-events']), true);
  assert.equal(isTestingEventsPath('GET', ['v1', 'testing-events', 'x', 'belt-order']), true);
  assert.equal(isTestingEventsPath('PATCH', ['v1', 'testing-events', 'x', 'registrations', 'y']), true);
  assert.equal(beltTestingEnabled({ BELT_TESTING_ENABLED: '1' }), true);
});

test('beltOrderReport counts registered by next rank, most first', () => {
  const report = beltOrderReport([
    { nextRank: 'Yellow', status: 'registered' }, { nextRank: 'Yellow', status: 'registered' },
    { nextRank: 'Orange', status: 'registered' }, { nextRank: null, status: 'registered' },
    { nextRank: 'Yellow', status: 'withdrawn' }, // ignored
  ]);
  assert.deepEqual(report, [{ nextRank: 'Yellow', count: 2 }, { nextRank: 'Orange', count: 1 }, { nextRank: 'Unassigned', count: 1 }]);
});

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('member'), body: {}, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('create event gated off (disabled) then on; scope enforced', async () => {
  const p = pool() as any;
  const off = await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'), body: { name: 'Spring test', testOn: '2026-06-20', locationId: 'waunakee' }, pool: p, env: { BELT_TESTING_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal(p._events.length, 0);

  const on = await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'), body: { name: 'Spring test', testOn: '2026-06-20', locationId: 'waunakee', priceCents: 4000 }, pool: p, env: { BELT_TESTING_ENABLED: '1' } });
  assert.equal((on.body as any).persisted, true);
  assert.equal((on.body as any).charged, false);
  assert.equal(p._events.length, 1);

  // Staff cannot create for another school.
  await assert.rejects(
    () => handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('staff', ['waunakee']), body: { name: 'X', testOn: '2026-06-20', locationId: 'verona' }, pool: p, env: { BELT_TESTING_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('add student, score + paid, promote once (anti-double), belt-order', async () => {
  const p = pool() as any;
  const ev = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'), body: { name: 'T', testOn: '2026-06-20', locationId: 'waunakee' }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  const eid = ev.event.id;

  const reg = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events', eid, 'registrations'], actor: actor('admin'), body: { memberId: MEMBER, nextRank: 'Yellow' }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  const rid = reg.registration.id;
  assert.equal(p._regs.length, 1);

  // Score + paid.
  const scored = (await handleTestingEvents({ method: 'PATCH', parts: ['v1', 'testing-events', eid, 'registrations', rid], actor: actor('admin'), body: { score: 95, paid: true }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  assert.equal(scored.registration.score, 95);
  assert.equal(scored.registration.paid, true);

  // Promote once.
  const promoted = (await handleTestingEvents({ method: 'PATCH', parts: ['v1', 'testing-events', eid, 'registrations', rid], actor: actor('admin'), body: { promoted: true }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  assert.equal(promoted.registration.promoted, true);

  // A second promote is refused (anti-double-promotion).
  await assert.rejects(
    () => handleTestingEvents({ method: 'PATCH', parts: ['v1', 'testing-events', eid, 'registrations', rid], actor: actor('admin'), body: { promoted: true }, pool: p, env: { BELT_TESTING_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 409,
  );

  // Belt-order report.
  const order = (await handleTestingEvents({ method: 'GET', parts: ['v1', 'testing-events', eid, 'belt-order'], actor: actor('admin'), body: {}, pool: p, env: {} })).body as any;
  assert.deepEqual(order.beltOrder, [{ nextRank: 'Yellow', count: 1 }]);
  assert.equal(order.charged, false);
});

test('testingRegistrationGate: pure floor + override logic', () => {
  assert.equal(TESTING_MIN_CLASSES, 12);
  // At or over the floor is allowed, not overridden.
  assert.deepEqual(testingRegistrationGate({ classesAttended: 12 }), { allowed: true, classesAttended: 12, classesRequired: 12, overridden: false, reason: undefined });
  // Under the floor is blocked with a reason.
  const under = testingRegistrationGate({ classesAttended: 5 });
  assert.equal(under.allowed, false);
  assert.match(under.reason || '', /5 of 12/);
  // A staff override lifts the block and is flagged for logging.
  assert.deepEqual(testingRegistrationGate({ classesAttended: 5, override: true, canOverride: true }), { allowed: true, classesAttended: 5, classesRequired: 12, overridden: true, reason: undefined });
  // An override from someone who may not override does nothing.
  assert.equal(testingRegistrationGate({ classesAttended: 5, override: true, canOverride: false }).allowed, false);
});

test('registration is blocked under the class minimum, and nothing is written', async () => {
  const p = pool() as any;
  p.setClasses(8); // under 12
  const ev = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'), body: { name: 'T', testOn: '2026-06-20', locationId: 'waunakee' }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  await assert.rejects(
    () => handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events', ev.event.id, 'registrations'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { BELT_TESTING_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 409 && e.code === 'not_enough_classes',
  );
  assert.equal(p._regs.length, 0, 'no registration row is written when the gate blocks');
});

test('an admin can override the class minimum, and the override is logged', async () => {
  const p = pool() as any;
  p.setClasses(3);
  const ev = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'), body: { name: 'T', testOn: '2026-06-20', locationId: 'waunakee' }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  const res = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events', ev.event.id, 'registrations'], actor: actor('admin'), body: { memberId: MEMBER, override: true }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  assert.equal(res.overridden, true);
  assert.equal(res.classesAttended, 3);
  assert.equal(res.classesRequired, 12);
  assert.equal(p._regs.length, 1);
  assert.equal(p._regs[0].under_min_override, true);
  assert.equal(p._regs[0].classes_at_registration, 3);
  assert.equal(res.registration.underMinOverride, true);
});

test('a front-desk staffer cannot override the class minimum', async () => {
  const p = pool() as any;
  p.setClasses(4);
  const ev = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'), body: { name: 'T', testOn: '2026-06-20', locationId: 'waunakee' }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  const deskStaff: Actor = { role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 } as unknown as Actor;
  await assert.rejects(
    () => handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events', ev.event.id, 'registrations'], actor: deskStaff, body: { memberId: MEMBER, override: true }, pool: p, env: { BELT_TESTING_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 409 && e.code === 'not_enough_classes',
  );
  assert.equal(p._regs.length, 0);
});

test('a bad score is rejected', async () => {
  const p = pool() as any;
  const ev = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'), body: { name: 'T', testOn: '2026-06-20', locationId: 'waunakee' }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  const eid = ev.event.id;
  const reg = (await handleTestingEvents({ method: 'POST', parts: ['v1', 'testing-events', eid, 'registrations'], actor: actor('admin'), body: { memberId: MEMBER }, pool: p, env: { BELT_TESTING_ENABLED: '1' } })).body as any;
  await assert.rejects(
    () => handleTestingEvents({ method: 'PATCH', parts: ['v1', 'testing-events', eid, 'registrations', reg.registration.id], actor: actor('admin'), body: { score: 200 }, pool: p, env: { BELT_TESTING_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('staff UI exposes the testing-events page', () => {
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(js, /beltTestingView\(\)/);
  assert.match(js, /\/v1\/testing-events/);
  assert.match(js, /act === 'bt-create'/);
  assert.match(js, /act === 'bt-promote'/);
  assert.doesNotMatch(js, /BELT_TESTING_ENABLED=0/);
});

test('migration 103 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/103_belt_testing.sql'), 'utf8');
  // 103 EXTENDS the core testing_events / testing_registrations tables (already RLS-on).
  assert.match(sql, /alter table testing_events add column if not exists name/i);
  assert.match(sql, /alter table testing_registrations add column if not exists promoted/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/delete from/i.test(sql), false);
});
