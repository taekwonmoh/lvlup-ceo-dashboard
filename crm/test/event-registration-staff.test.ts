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
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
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
  assert.equal(b.attendees[1].kind, 'guest');
  assert.equal(b.attendees[1].name, 'Pat Walkin');
  assert.equal(b.charged, false);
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
