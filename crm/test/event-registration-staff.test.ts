/**
 * Staff event roster — add a member or a walk-in guest, cancel a spot, read the roster.
 * Proves: the path matcher claims only the roster/register/cancel routes and never
 * /v1/events/admin; staff guard (null → 401, member → 403); pricing picks member vs
 * non-member vs tier; a paid spot yields the right POS line (events / gn_events) and a
 * free spot yields none; full / forced → waitlisted; card payloads refused; the
 * EVENT_REGISTRATION_ENABLED gate drafts-only while off and persists while on
 * (incrementing events.registered); cancel releases a seated spot; every response is
 * charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isEventRegistrationPath,
  buildRegistrationDraft,
  eventRegistrationEnabled,
  handleEventRegistration,
  type RegisterInput,
} from '../src/event-registration-staff.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import type { PublicEvent } from '../src/events-public.ts';

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: ['waunakee', 'eastmad', 'verona'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const MEMBER_UUID = '11111111-1111-4111-8111-111111111111';
const EVENT_UUID = '22222222-2222-4222-8222-222222222222';
const REG_UUID = '33333333-3333-4333-8333-333333333333';

function event(over: Partial<PublicEvent> = {}): PublicEvent {
  return {
    id: EVENT_UUID,
    slug: 'winter-camp',
    name: 'Winter Camp',
    brand: 'lvlup',
    locationId: 'waunakee',
    eventType: 'camp',
    startsOn: '2026-12-20',
    endsOn: '2026-12-22',
    startTime: null,
    endTime: null,
    description: null,
    capacity: 20,
    registered: 5,
    memberPriceCents: 6000,
    nonMemberPriceCents: 9000,
    published: true,
    tiers: [],
    spotsDisplay: 'precise',
    customFields: [],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Path matcher.
// ---------------------------------------------------------------------------

test('path matcher claims roster/register/cancel but never events-admin or the list', () => {
  assert.equal(isEventRegistrationPath(['v1', 'events', EVENT_UUID, 'roster']), true);
  assert.equal(isEventRegistrationPath(['v1', 'events', EVENT_UUID, 'register']), true);
  assert.equal(isEventRegistrationPath(['v1', 'events', EVENT_UUID, 'registrations', REG_UUID, 'cancel']), true);
  assert.equal(isEventRegistrationPath(['v1', 'events', 'registrations', REG_UUID, 'move']), true);
  assert.equal(isEventRegistrationPath(['v1', 'events', 'registrations', REG_UUID, 'targets']), true);
  assert.equal(isEventRegistrationPath(['v1', 'events', 'admin']), false);
  assert.equal(isEventRegistrationPath(['v1', 'events', 'admin', EVENT_UUID]), false);
  assert.equal(isEventRegistrationPath(['v1', 'events']), false);
  assert.equal(isEventRegistrationPath(['v1', 'events', EVENT_UUID]), false);
});

// ---------------------------------------------------------------------------
// Pricing / draft (pure).
// ---------------------------------------------------------------------------

test('a member spot prices at the member rate; a guest at the non-member rate', () => {
  const m = buildRegistrationDraft(event(), { memberId: MEMBER_UUID });
  assert.equal(m.buyer, 'member');
  assert.equal(m.priceCents, 6000);
  assert.equal(m.status, 'registered');
  assert.equal(m.posLine?.category, 'events');
  assert.equal(m.posLine?.amountCents, 6000);
  assert.equal(m.charged, false);

  const g = buildRegistrationDraft(event(), { guest: { name: 'Pat Walkin', age: 8 } });
  assert.equal(g.buyer, 'guest');
  assert.equal(g.priceCents, 9000);
  assert.equal(g.attendee.kind, 'guest');
  assert.equal(g.posLine?.description, 'Winter Camp — Pat Walkin');
});

test('a Go Ninja paid spot books to gn_events; a free spot yields no POS line', () => {
  const gn = buildRegistrationDraft(event({ brand: 'goninja' }), { memberId: MEMBER_UUID });
  assert.equal(gn.posLine?.category, 'gn_events');

  const free = buildRegistrationDraft(event({ memberPriceCents: 0, nonMemberPriceCents: 0 }), { guest: { name: 'Free Spot' } });
  assert.equal(free.priceCents, 0);
  assert.equal(free.posLine, null);
});

test('a price tier overrides the base price', () => {
  const ev = event({ tiers: [{ id: 'tier-vip', name: 'VIP', amountCents: 15000, memberOnly: false, capacity: null, sort: 0 }] });
  const d = buildRegistrationDraft(ev, { memberId: MEMBER_UUID, tierId: 'tier-vip' });
  assert.equal(d.priceCents, 15000);
  assert.equal(d.tierId, 'tier-vip');
});

test('a full event, or a forced waitlist, waitlists the spot', () => {
  const full = buildRegistrationDraft(event({ capacity: 5, registered: 5 }), { memberId: MEMBER_UUID });
  assert.equal(full.status, 'waitlisted');
  const forced = buildRegistrationDraft(event(), { memberId: MEMBER_UUID, waitlist: true });
  assert.equal(forced.status, 'waitlisted');
});

test('bad input is rejected: both attendee kinds, neither, a bad guest, a card payload', () => {
  const bad = (input: RegisterInput) => assert.throws(() => buildRegistrationDraft(event(), input), (e: unknown) => e instanceof CrmError);
  bad({ memberId: MEMBER_UUID, guest: { name: 'Pat Walkin' } });
  bad({});
  bad({ guest: { name: 'x' } }); // too short
  bad({ guest: { name: 'Pat Walkin', email: 'not-an-email' } });
  bad({ memberId: MEMBER_UUID, cardNumber: ['4111', '1111', '1111', '1111'].join('') } as RegisterInput);
});

// ---------------------------------------------------------------------------
// Handler — with a small fake pool.
// ---------------------------------------------------------------------------

type QueryResult = { rows: Record<string, unknown>[]; rowCount?: number };

function fakePool(opts: { registrations?: Record<string, unknown>[]; priorStatus?: string } = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    connect: async () => ({ query: pool.query, release() {} }),
    async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
      calls.push({ sql, params });
      const s = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (s.includes('registration-eligibility')) {
        return {
          rows: [{
            member_id: String(params[0]),
            family_id: '44444444-4444-4444-8444-444444444444',
            location_id: 'waunakee',
            member_status: 'trial',
            memberships: [],
            profiles: [],
            obligations: [],
          }],
          rowCount: 1,
        };
      }
      if (s.startsWith('select id, slug, name') && s.includes('from events where id')) {
        return { rows: [{
          id: EVENT_UUID, slug: 'winter-camp', name: 'Winter Camp', brand: 'lvlup', location_id: 'waunakee',
          event_type: 'camp', starts_on: '2026-12-20', ends_on: '2026-12-22', start_time: null, end_time: null,
          description: null, capacity: 20, registered: 5, member_price_cents: 6000, non_member_price_cents: 9000,
          published: true, spots_display: 'precise', custom_fields: null,
        }] };
      }
      if (s.includes('from event_price_tiers')) return { rows: [] };
      if (s.includes('from event_registrations er')) return { rows: opts.registrations ?? [] };
      if (s.startsWith('select family_id, location_id from members')) {
        return { rows: [{ family_id: '44444444-4444-4444-8444-444444444444', location_id: 'waunakee' }] };
      }
      if (s.startsWith('select 1 from event_registrations')) return { rows: [] };
      if (s.startsWith('insert into leads')) return { rows: [{ id: 'lead-1' }] };
      if (s.startsWith('insert into event_registrations')) return { rows: [{ id: REG_UUID }] };
      if (s.startsWith('update events set registered')) return { rows: [], rowCount: 1 };
      if (s.startsWith('select status from event_registrations where id')) {
        return { rows: opts.priorStatus ? [{ status: opts.priorStatus }] : [] };
      }
      if (s.startsWith('update event_registrations set status')) return { rows: [], rowCount: 1 };
      return { rows: [] };
    },
  };
  return { pool: pool as unknown as Parameters<typeof handleEventRegistration>[0]['pool'], calls };
}

test('a null actor is refused before any work; a member is forbidden', async () => {
  const { pool } = fakePool();
  await assert.rejects(
    handleEventRegistration({ method: 'GET', parts: ['v1', 'events', EVENT_UUID, 'roster'], actor: null, body: {}, pool, env: {} }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  await assert.rejects(
    handleEventRegistration({ method: 'GET', parts: ['v1', 'events', EVENT_UUID, 'roster'], actor: actor('member'), body: {}, pool, env: {} }),
    (e: unknown) => e instanceof CrmError && e.code === 'forbidden',
  );
});

test('the roster read is available even while the write gate is off', async () => {
  const { pool } = fakePool({ registrations: [
    { id: REG_UUID, status: 'registered', member_id: MEMBER_UUID, lead_id: null, m_first: 'Sam', m_last: 'Lee', l_name: null },
    { id: 'reg-2', status: 'waitlisted', member_id: null, lead_id: 'lead-9', m_first: null, m_last: null, l_name: 'Pat Walkin' },
  ] });
  const res = await handleEventRegistration({ method: 'GET', parts: ['v1', 'events', EVENT_UUID, 'roster'], actor: actor('staff'), body: {}, pool, env: {} });
  assert.equal(res.status, 200);
  const b = res.body as any;
  assert.equal(b.enabled, false);
  assert.equal(b.capacity, 20);
  assert.equal(b.spotsLeft, 15);
  assert.equal(b.attendees.length, 2);
  assert.equal(b.attendees[0].name, 'Sam Lee');
  assert.equal(b.attendees[1].kind, 'lead');
  assert.equal(b.attendees[1].name, 'Pat Walkin');
  assert.equal(b.attendees[0].rank_label, null);
  assert.equal(b.attendees[0].home_location_id, null);
  assert.equal(b.active.length, 2);
  assert.equal(b.cancelled.length, 0);
  assert.equal(b.charged, false);
});

test('the roster read adds rank, home school, sign-up time, and splits cancelled rows', async () => {
  const { pool } = fakePool({ registrations: [
    { id: REG_UUID, status: 'registered', member_id: MEMBER_UUID, lead_id: null, family_id: '44444444-4444-4444-8444-444444444444', registered_at: '2026-12-01T15:00:00.000Z', m_first: 'Sam', m_last: 'Lee', m_rank: 'Green', m_location: 'waunakee', l_name: null },
    { id: 'reg-2', status: 'waitlisted', member_id: null, lead_id: 'lead-9', family_id: null, registered_at: '2026-12-02T15:00:00.000Z', m_first: null, m_last: null, m_rank: null, m_location: null, l_name: 'Pat Walkin' },
    { id: 'reg-3', status: 'cancelled', member_id: null, lead_id: 'lead-8', family_id: null, registered_at: '2026-11-20T15:00:00.000Z', m_first: null, m_last: null, m_rank: null, m_location: null, l_name: 'Website signup' },
  ] });
  const res = await handleEventRegistration({ method: 'GET', parts: ['v1', 'events', EVENT_UUID, 'roster'], actor: actor('staff'), body: {}, pool, env: {} });
  const b = res.body as any;
  assert.equal(b.attendees[0].rank_label, 'Green');
  assert.equal(b.attendees[0].home_location_id, 'waunakee');
  assert.equal(b.attendees[0].registered_at, '2026-12-01T15:00:00.000Z');
  assert.equal(b.attendees[0].kind, 'member');
  assert.equal(b.attendees[2].name, 'Guest (name not imported)');
  assert.equal(b.attendees[2].kind, 'lead');
  assert.equal(b.attendees[2].rank_label, null);
  assert.equal(b.attendees[2].home_location_id, null);
  assert.deepEqual(b.active.map((row: { id: string }) => row.id), [REG_UUID, 'reg-2']);
  assert.deepEqual(b.cancelled.map((row: { name: string }) => row.name), ['Guest (name not imported)']);
  assert.equal(b.attendees.length, 3);
});

test('register drafts-only while the gate is off (persists nothing)', async () => {
  const { pool, calls } = fakePool();
  const res = await handleEventRegistration({
    method: 'POST', parts: ['v1', 'events', EVENT_UUID, 'register'], actor: actor('staff'),
    body: { memberId: MEMBER_UUID }, pool, env: {},
  });
  assert.equal(res.status, 200);
  const b = res.body as any;
  assert.equal(b.disabled, true);
  assert.equal(b.persisted, false);
  assert.equal(b.charged, false);
  assert.equal(b.draft.priceCents, 6000);
  // No INSERT / UPDATE ran — only the event + tier reads.
  assert.equal(calls.some(c => /insert|update/i.test(c.sql)), false);
});

test('register persists while the gate is on and increments events.registered', async () => {
  const { pool, calls } = fakePool();
  const res = await handleEventRegistration({
    method: 'POST', parts: ['v1', 'events', EVENT_UUID, 'register'], actor: actor('admin'),
    body: { memberId: MEMBER_UUID }, pool, env: { EVENT_REGISTRATION_ENABLED: '1' },
  });
  assert.equal(res.status, 201);
  const b = res.body as any;
  assert.equal(b.persisted, true);
  assert.equal(b.charged, false);
  assert.equal(b.registrationId, REG_UUID);
  assert.equal(b.posLine.category, 'events');
  assert.equal(calls.some(c => /insert into event_registrations/i.test(c.sql)), true);
  assert.equal(calls.some(c => /update events set registered/i.test(c.sql)), true);
});

test('a walk-in guest is recorded as a lead when the gate is on', async () => {
  const { pool, calls } = fakePool();
  const res = await handleEventRegistration({
    method: 'POST', parts: ['v1', 'events', EVENT_UUID, 'register'], actor: actor('staff'),
    body: { guest: { name: 'Pat Walkin', email: 'pat@example.test', age: 8 } }, pool, env: { EVENT_REGISTRATION_ENABLED: '1' },
  });
  assert.equal((res.body as any).persisted, true);
  assert.equal(calls.some(c => /insert into leads/i.test(c.sql)), true);
});

test('cancel releases a seated spot (gate on) and no-ops while off', async () => {
  const off = fakePool({ priorStatus: 'registered' });
  const resOff = await handleEventRegistration({
    method: 'POST', parts: ['v1', 'events', EVENT_UUID, 'registrations', REG_UUID, 'cancel'], actor: actor('staff'),
    body: {}, pool: off.pool, env: {},
  });
  assert.equal((resOff.body as any).disabled, true);
  assert.equal(off.calls.some(c => /update event_registrations set status/i.test(c.sql)), false);

  const on = fakePool({ priorStatus: 'registered' });
  const resOn = await handleEventRegistration({
    method: 'POST', parts: ['v1', 'events', EVENT_UUID, 'registrations', REG_UUID, 'cancel'], actor: actor('admin'),
    body: {}, pool: on.pool, env: { EVENT_REGISTRATION_ENABLED: '1' },
  });
  assert.equal((resOn.body as any).cancelled, true);
  assert.equal(on.calls.some(c => /update event_registrations set status/i.test(c.sql)), true);
  assert.equal(on.calls.some(c => /greatest\(coalesce\(registered/i.test(c.sql)), true);
});

test('the enabled helper only trips on the exact "1"', () => {
  assert.equal(eventRegistrationEnabled({ EVENT_REGISTRATION_ENABLED: '1' }), true);
  assert.equal(eventRegistrationEnabled({ EVENT_REGISTRATION_ENABLED: '0' }), false);
  assert.equal(eventRegistrationEnabled({}), false);
  assert.equal(eventRegistrationEnabled(undefined), false);
});

// ---------------------------------------------------------------------------
// Move / transfer. Same registration id, no charge, no refund.
// ---------------------------------------------------------------------------

const TARGET_UUID = '55555555-5555-4555-8555-555555555555';
const INVOICE_UUID = '66666666-6666-4666-8666-666666666666';

type MoveState = {
  eventId?: string;
  status?: string;
  memberId?: string | null;
  leadId?: string | null;
  duplicate?: boolean;
  targetCapacity?: number | null;
  targetRegistered?: number;
  targetMemberPrice?: number;
  targetCancelled?: boolean;
  targetStarts?: string;
  email?: string | null;
};

function movePool(state: MoveState = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const sourceId = EVENT_UUID;
  const reg = {
    id: REG_UUID,
    event_id: state.eventId || sourceId,
    member_id: state.memberId === undefined ? MEMBER_UUID : state.memberId,
    lead_id: state.leadId || null,
    family_id: '44444444-4444-4444-8444-444444444444',
    status: state.status || 'registered',
    invoice_id: INVOICE_UUID,
    checkout_id: '77777777-7777-4777-8777-777777777777',
  };
  const source = {
    id: sourceId, name: 'Winter Camp', location_id: 'waunakee',
    starts_on: '2027-06-01', ends_on: '2027-06-03', capacity: 20, registered: 5,
    member_price_cents: 6000, non_member_price_cents: 9000, cancelled_at: null,
  };
  const target = {
    id: TARGET_UUID, name: 'Spring Clinic', location_id: 'verona',
    starts_on: state.targetStarts || '2027-06-10', ends_on: state.targetStarts || '2027-06-10',
    capacity: state.targetCapacity === undefined ? 20 : state.targetCapacity,
    registered: state.targetRegistered === undefined ? 2 : state.targetRegistered,
    member_price_cents: state.targetMemberPrice === undefined ? 8000 : state.targetMemberPrice,
    non_member_price_cents: 9000,
    cancelled_at: state.targetCancelled ? '2026-12-01' : null,
  };
  async function query(sql: string, params: unknown[] = []) {
    calls.push({ sql, params });
    const s = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (s === 'begin' || s === 'commit' || s === 'rollback') return { rows: [], rowCount: 0 };
    if (s.startsWith('select id, event_id')) return { rows: [reg], rowCount: 1 };
    if (s.includes('from events') && s.includes('where id = $1')) {
      const row = [source, target].find(item => item.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('select 1 from event_registrations')) {
      return { rows: state.duplicate ? [{ '?column?': 1 }] : [], rowCount: state.duplicate ? 1 : 0 };
    }
    if (s.startsWith('update event_registrations')) {
      reg.event_id = String(params[0]);
      reg.status = String(params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('greatest(coalesce(registered')) return { rows: [], rowCount: 1 };
    if (s.includes('coalesce(registered, 0) + 1')) return { rows: [], rowCount: 1 };
    if (s.startsWith('insert into audit_log')) return { rows: [], rowCount: 1 };
    if (s.includes('from guardians')) return { rows: state.email ? [{ email: state.email }] : [], rowCount: state.email ? 1 : 0 };
    if (s.includes('from outbound_message_log')) return { rows: [], rowCount: 0 };
    if (s.startsWith('insert into outbound_message_log')) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }
  const client = { query, release() {} };
  const pool = {
    query,
    async connect() { return client; },
  };
  return { pool: pool as unknown as Parameters<typeof handleEventRegistration>[0]['pool'], calls };
}

function moveCall(
  pool: ReturnType<typeof movePool>['pool'],
  body: Record<string, unknown>,
  who: Actor | null = actor('staff'),
  env: Record<string, string> = { EVENT_REGISTRATION_ENABLED: '1' },
) {
  return handleEventRegistration({
    method: 'POST',
    parts: ['v1', 'events', 'registrations', REG_UUID, 'move'],
    actor: who,
    body,
    pool,
    env,
  });
}

test('a move keeps the registration id, carries the invoice, and does not charge', async () => {
  const { pool, calls } = movePool();
  const res = await moveCall(pool, { targetEventId: TARGET_UUID });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.persisted, true);
  assert.equal(body.charged, false);
  assert.equal(body.registrationId, REG_UUID);
  assert.equal(body.fromEventId, EVENT_UUID);
  assert.equal(body.toEventId, TARGET_UUID);
  assert.equal(body.priceDeltaCents, 2000);
  assert.match(body.priceNote, /higher/);
  assert.match(body.priceNote, /Nothing was charged or refunded/);
  assert.equal(body.invoiceId, INVOICE_UUID);
  assert.equal(body.notice.sent, false);
  assert.equal(body.notice.status, 'disabled');
  const update = calls.find(c => /update event_registrations/i.test(c.sql));
  assert.ok(update);
  assert.equal(/invoice/i.test(update.sql), false);
  assert.equal(update.params[0], TARGET_UUID);
  assert.equal(calls.some(c => /insert into audit_log/i.test(c.sql) && /registration_moved/.test(c.sql)), true);
  assert.equal(calls.some(c => /insert into (charges|invoices|refunds)/i.test(c.sql)), false);
  assert.equal(calls.some(c => /outbound_message_log/i.test(c.sql)), false);
});

test('a full event blocks the move until staff confirm an override', async () => {
  const blocked = movePool({ targetCapacity: 2, targetRegistered: 2, targetMemberPrice: 6000 });
  await assert.rejects(
    moveCall(blocked.pool, { targetEventId: TARGET_UUID }),
    (e: unknown) => e instanceof CrmError && e.code === 'event_full',
  );
  assert.equal(blocked.calls.some(c => /update event_registrations/i.test(c.sql)), false);

  const allowed = movePool({ targetCapacity: 2, targetRegistered: 2, targetMemberPrice: 6000 });
  const res = await moveCall(allowed.pool, { targetEventId: TARGET_UUID, override: true });
  const body = res.body as any;
  assert.equal(body.persisted, true);
  assert.equal(body.charged, false);
  assert.equal(body.capacityOverride, true);
  assert.equal(body.status, 'registered');
  assert.match(body.priceNote, /full event/);
});

test('a student already registered for the target event cannot be moved there', async () => {
  const { pool, calls } = movePool({ duplicate: true });
  await assert.rejects(
    moveCall(pool, { targetEventId: TARGET_UUID }),
    (e: unknown) => e instanceof CrmError && e.code === 'already_registered',
  );
  assert.equal(calls.some(c => /update event_registrations/i.test(c.sql)), false);
});

test('moving a registration onto the same event is refused', async () => {
  const { pool, calls } = movePool();
  await assert.rejects(
    moveCall(pool, { targetEventId: EVENT_UUID }),
    (e: unknown) => e instanceof CrmError && e.code === 'same_event',
  );
  assert.equal(calls.some(c => /update event_registrations/i.test(c.sql)), false);
});

test('a move requires a staff actor', async () => {
  const { pool } = movePool();
  await assert.rejects(
    moveCall(pool, { targetEventId: TARGET_UUID }, null),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  await assert.rejects(
    moveCall(pool, { targetEventId: TARGET_UUID }, actor('member')),
    (e: unknown) => e instanceof CrmError && e.code === 'forbidden' && (e as CrmError).status === 403,
  );
  await assert.rejects(
    moveCall(pool, { targetEventId: TARGET_UUID }, actor('guardian')),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('a move notice goes through the outbound guard and is not sent by default', async () => {
  const { pool, calls } = movePool({ email: 'family@example.test' });
  const res = await moveCall(pool, { targetEventId: TARGET_UUID }, actor('admin'), {
    EVENT_REGISTRATION_ENABLED: '1',
    AUTOMATION_DELIVERY_ENABLED: '1',
    EMAIL_DELIVERY_ENABLED: '1',
  });
  const body = res.body as any;
  assert.equal(body.persisted, true);
  assert.equal(body.charged, false);
  assert.equal(body.notice.sent, false);
  assert.equal(body.notice.status, 'dropped');
  assert.equal(calls.some(c => /insert into outbound_message_log/i.test(c.sql)), true);
  assert.equal(calls.some(c => /api\.resend\.com|authorize\.net/i.test(c.sql)), false);
});

test('transfer targets list upcoming events with capacity and the home school first', async () => {
  const pool = {
    async query(sql: string) {
      const s = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (s.includes('from event_registrations er')) {
        return { rows: [{ event_id: EVENT_UUID, location_id: 'waunakee' }], rowCount: 1 };
      }
      if (s.includes('cancelled_at is null')) {
        return {
          rows: [
            { id: TARGET_UUID, name: 'Open mat', location_id: 'waunakee', starts_on: '2027-06-20', ends_on: '2027-06-20', capacity: 8, registered: 8, member_price_cents: 0, non_member_price_cents: 0 },
            { id: INVOICE_UUID, name: 'Clinic', location_id: 'verona', starts_on: '2027-06-01', ends_on: '2027-06-01', capacity: 10, registered: 1, member_price_cents: 4000, non_member_price_cents: 5000 },
          ],
          rowCount: 2,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    async connect() { return this; },
  };
  const res = await handleEventRegistration({
    method: 'GET',
    parts: ['v1', 'events', 'registrations', REG_UUID, 'targets'],
    actor: actor('staff'),
    body: {},
    pool: pool as unknown as Parameters<typeof handleEventRegistration>[0]['pool'],
    env: {},
  });
  const body = res.body as any;
  assert.equal(body.charged, false);
  assert.equal(body.targets[0].name, 'Open mat');
  assert.equal(body.targets[0].sameSchool, true);
  assert.equal(body.targets[0].full, true);
  assert.equal(body.targets[0].locationName, 'Waunakee');
  assert.equal(body.targets[1].full, false);
  assert.equal(body.targets[1].spotsLeft, 9);
  assert.equal(body.targets[1].locationName, 'Verona');
});

test('the staff roster shows Move beside Cancel and titles the dialog Transfer Registration', () => {
  const js = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../ui/staff.js'), 'utf8');
  assert.match(js, /data-act="roster-move"/);
  assert.match(js, />Move</);
  assert.match(js, /data-act="roster-cancel"[^\n]*'Cancel'\) \+ '<\/button>'/);
  assert.match(js, /Transfer Registration/);
  assert.match(js, /\/v1\/events\/registrations\//);
  assert.match(js, /\/v1\/events\/' \+ encodeURIComponent\(eventId\) \+ '\/roster/);
  assert.match(js, /Live mode never uses this/);
  assert.match(js, /rosterUsesLiveApi/);
  assert.match(js, /Cancelled \(/);
  const link = new RegExp('\\b(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):', 'i');
  assert.equal(link.test(js), false);
});
