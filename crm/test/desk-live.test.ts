import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deskEvents,
  deskLeads,
  deskSessions,
  deskToday,
  handleDeskLive,
  isDeskLivePath,
} from '../src/desk-live.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';

const admin: Actor = {
  role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: 9_999_999_999,
};

function pool(handler: (sql: string, params?: unknown[]) => Record<string, unknown>[]) {
  const seen: string[] = [];
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      seen.push(sql);
      return { rows: handler(sql, params), rowCount: 1 };
    },
  };
  return { db: db as unknown as SqlPool, seen };
}

test('live desk paths cover today, events, leads, and sessions', () => {
  assert.equal(isDeskLivePath('GET', ['v1', 'desk', 'today']), true);
  assert.equal(isDeskLivePath('GET', ['v1', 'desk', 'events']), true);
  assert.equal(isDeskLivePath('GET', ['v1', 'desk', 'leads']), true);
  assert.equal(isDeskLivePath('GET', ['v1', 'schedule', 'sessions']), true);
  assert.equal(isDeskLivePath('GET', ['v1', 'schedule', 'sessions', 'abc', 'roster']), true);
  assert.equal(isDeskLivePath('POST', ['v1', 'desk', 'today']), false);
});

test('today totals come from CRM tables and stay zero when history is empty', async () => {
  const { db, seen } = pool((sql) => {
    if (sql.includes('from memberships') && sql.includes('headcount')) return [{ headcount: 12 }];
    if (sql.includes('from imported_payments') && !sql.includes('from imported_pro_shop_sales') && sql.includes('sum(')) {
      if (!sql.includes("= 'paid'")) throw new Error('revenue must count paid rows only');
      return [{ month: '2026-12', cents: 4500, tax_cents: 0, total_cents: 4635, refunded_cents: 200 }];
    }
    if (sql.includes('from imported_pro_shop_sales') && sql.includes('sum(cents)')) {
      if (!sql.includes("= 'paid'")) throw new Error('pro shop revenue must count paid rows only');
      return [];
    }
    if (sql.includes('from charges')) return [];
    if (sql.includes('from class_sessions')) return [{ n: 3 }];
    if (sql.includes('from imported_checkins') && sql.includes('count(distinct v.member_id)')) return [{ n: 2 }];
    if (sql.includes('from leads') && sql.includes("pipeline_status = 'new'")) return [{ n: 4 }];
    if (sql.includes('from imported_leads') && sql.includes('count(*)')) return [{ n: 1 }];
    if (sql.includes('from leads') && sql.includes('trial_booked')) return [{ n: 2 }];
    if (sql.includes('group by m.location_id')) return [{ location_id: 'waunakee', members: 12 }];
    return [];
  });
  const res = await deskToday(db, admin, new URLSearchParams('asOf=2026-12-23'));
  const body = res.body as {
    sample: boolean; source: string; headcount: number; revenueCents: number; collected: unknown;
    classesToday: number; attendanceToday: number; leads: number; months: Array<{ revenueCents: number }>;
  };
  assert.equal(body.sample, false);
  assert.equal(body.source, 'crm');
  assert.equal(body.headcount, 12);
  assert.equal(body.revenueCents, 4500);
  assert.deepEqual(body.collected, { taxCents: 0, feeCents: 135, totalCents: 4635, refundedCents: 200 });
  assert.equal(body.classesToday, 3);
  assert.equal(body.attendanceToday, 2);
  assert.equal(body.leads, 5);
  assert.equal(body.months.length, 12);
  assert.equal(seen.every(sql => !/\binsert\b|\bupdate\b|\bdelete\b/i.test(sql)), true);
  assert.equal(JSON.stringify(body).includes('Sample'), false);
  assert.equal(JSON.stringify(body).includes('Sandbox'), false);
});

test('today revenue adds paid pro shop sales to what GymDesk payments really took', async () => {
  const { db, seen } = pool((sql) => {
    if (sql.includes('from memberships') && sql.includes('headcount')) return [{ headcount: 12 }];
    if (sql.includes('from imported_payments') && !sql.includes('from imported_pro_shop_sales') && sql.includes('sum(')) {
      if (!sql.includes("= 'paid'")) throw new Error('payments must be paid');
      if (!sql.includes("not like '%referral%'")) throw new Error('referral rewards must stay out');
      if (!sql.includes("not like '%skip%'")) throw new Error('skipped invoices must stay out');
      if (!sql.includes("'retail'")) throw new Error('shop-kind payments must stay out of imported_payments');
      // GymDesk's amount is the list price, so what was paid comes from the total less the fee and tax.
      if (!/total_cents - coalesce\(\S+fee_cents, 0\) - coalesce\(\S+tax_cents, 0\)/.test(sql)) throw new Error('payments must be what was paid, before tax and fee');
      return [{ month: '2026-12', cents: 4500, tax_cents: 0, total_cents: 4635, refunded_cents: 0 }];
    }
    if (sql.includes('from imported_pro_shop_sales') && sql.includes('sum(cents)')) {
      if (!sql.includes("= 'paid'")) throw new Error('pro shop must be paid');
      if (!sql.includes('sold_on')) throw new Error('pro shop uses sold_on');
      if (!/from imported_pro_shop_sales s\s+where [^;]*s\.replaced_by_order_id is null/.test(sql)) throw new Error('an older shop row counts only until a full order replaces it');
      if (!sql.includes('from imported_shop_orders')) throw new Error('full shop orders must count');
      return [{ month: '2026-12', cents: 1200, tax_cents: 66, total_cents: 1266, refunded_cents: 0 }];
    }
    if (sql.includes('from charges')) {
      return [{ month: '2026-12', cents: 300 }];
    }
    if (sql.includes('from class_sessions')) return [{ n: 0 }];
    if (sql.includes('from imported_checkins') && sql.includes('count(*)')) return [{ n: 0 }];
    if (sql.includes('from leads') && sql.includes("pipeline_status = 'new'")) return [{ n: 0 }];
    if (sql.includes('from imported_leads') && sql.includes('count(*)')) return [{ n: 0 }];
    if (sql.includes('from leads') && sql.includes('trial_booked')) return [{ n: 0 }];
    if (sql.includes('group by m.location_id')) return [{ location_id: 'waunakee', members: 12 }];
    return [];
  });
  const res = await deskToday(db, admin, new URLSearchParams('asOf=2026-12-23'));
  const body = res.body as { revenueCents: number; collected: unknown; months: Array<{ key: string; revenueCents: number }> };
  assert.equal(body.revenueCents, 6000);
  // A CRM invoice charge has no tax or fee, so it is in both for the same amount.
  assert.deepEqual(body.collected, { taxCents: 66, feeCents: 135, totalCents: 6201, refundedCents: 0 });
  assert.equal(seen.filter(sql => sql.includes('sum(cents)') && sql.includes('from imported_payments ip')).length, 1, 'one pass over the payments');
  const december = body.months.find(row => row.key === '2026-12');
  assert.equal(december?.revenueCents, 6000);
  assert.equal(seen.some(sql => sql.includes('from imported_pro_shop_sales')), true);
  assert.equal(seen.some(sql => sql.includes('from pro_shop_orders')), false);
  assert.equal(seen.some(sql => /status.*=.*'(skipped|unpaid|canceled)'/.test(sql) && sql.includes('sum(')), false);
});

test('sessions, events, and leads read live tables', async () => {
  const { db } = pool((sql) => {
    if (sql.includes('from class_sessions')) {
      return [{
        id: '11111111-1111-4111-8111-111111111111',
        location_id: 'waunakee',
        title: 'Beginners',
        starts_at: '2026-12-23T22:00:00.000Z',
        ends_at: '2026-12-23T22:50:00.000Z',
        capacity: 16,
        status: 'scheduled',
        instructor: 'Coach',
        booked: 4,
      }];
    }
    if (sql.includes('from events')) {
      return [{
        id: '22222222-2222-4222-8222-222222222222',
        location_id: 'goninjaW',
        name: 'Gala',
        event_type: 'party',
        starts_on: '2026-12-31',
        ends_on: '2026-12-31',
        start_time: '18:00',
        featured: true,
        registered: 10,
        capacity: 10,
        all_schools: true,
        published: true,
      }];
    }
    if (sql.includes('from imported_leads') && sql.includes('count(*)')) return [{ n: 1 }];
    if (sql.includes('from leads') && sql.includes('count(*)')) return [{ n: 1 }];
    if (sql.includes('from imported_leads')) {
      return [{ gymdesk_lead_id: 'imp-1', location_id: 'verona', child_name: 'Imported', source: 'gymdesk', status: 'new', trial_on: null }];
    }
    if (sql.includes('from leads')) {
      return [{ id: '33333333-3333-4333-8333-333333333333', location_id: 'verona', pipeline_status: 'new', child_name: 'Lead', first_name: 'Lead', last_name: '', source: 'website', trial_on: null }];
    }
    return [];
  });
  const sessions = await deskSessions(db, admin, new URLSearchParams('from=2026-12-23&through=2026-12-23'));
  const events = await deskEvents(db, admin, new URLSearchParams());
  const leads = await deskLeads(db, admin, new URLSearchParams());
  assert.equal((sessions.body as { sessions: unknown[] }).sessions.length, 1);
  assert.equal((events.body as { events: Array<{ featured: boolean; allSchools: boolean }> }).events[0].featured, true);
  assert.equal((events.body as { events: Array<{ allSchools: boolean }> }).events[0].allSchools, true);
  assert.equal((leads.body as { leads: unknown[] }).leads.length, 2);
  assert.equal((leads.body as { total: number }).total, 2);
  const routed = await handleDeskLive({
    method: 'GET',
    parts: ['v1', 'desk', 'today'],
    search: new URLSearchParams('asOf=2026-12-23'),
    actor: admin,
    pool: db,
  });
  assert.equal(routed.status, 200);
});
