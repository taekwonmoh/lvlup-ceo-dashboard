/**
 * Go Ninja camp registration (camp-registration). DB-free and network-free.
 *
 * Proves the one public, preview / no-charge flow end to end:
 *   - listCampWeeks surfaces only PUBLISHED, FUTURE Go Ninja summer-camp weeks with a
 *     price + remaining capacity (never an unpublished, past, or LVLUP week).
 *   - priceCart is pure: one line item per (child, week), subtotal = Σ prices, and
 *     total = subtotal with NO invented discount.
 *   - startRegistration records one item per (child, week) + one waiver per child, and
 *     is idempotent on the client reg key (a re-submit adds nothing).
 *   - completeRegistration is GATED: with the flag OFF it returns {disabled:true},
 *     writes nothing, and cannot charge; with it ON it confirms via a PREVIEW payment
 *     INTENT only — never a settled charge, and no live-charge SQL is ever issued.
 *   - the ICS has one VEVENT per booked week; the receipt is BUILT but not sent.
 *   - the public endpoints expose a registration only by its opaque reg key and never
 *     another registrant's / member / staff data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listCampWeeks,
  priceCart,
  startRegistration,
  completeRegistration,
  loadRegistration,
  registrationCalendar,
  registrationReceipt,
  deliverRegistrationReceipt,
  campWaiverTemplateCodes,
  campRegistrationEnabled,
  cleanChildren,
  isCampRegistrationPath,
  handleCampRegistration,
  type CampWeek,
  type CampChild,
} from '../src/camp-registration.ts';
import type { SqlPool, Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(readFileSync(join(root, 'fixtures', 'goninja-camp-weeks.json'), 'utf8'));
const EVENTS: Array<Record<string, any>> = fixture.events;
const ASOF = '2026-12-03';

// ===========================================================================
// In-memory pg mock. Seeds the events fixture (read-only) and backs the three
// camp tables. A forbidden-SQL guard trips on any live-charge / gateway path.
// ===========================================================================

type RegRow = {
  id: string; reg_key: string; client_key: string | null; brand: string; location_id: string | null;
  contact_name: string; contact_email: string; subtotal_cents: number; total_cents: number;
  status: string; payment_status: string; charged: boolean; confirmed_at: string | null;
};
type ItemRow = { id: string; registration_id: string; event_id: string; child_name: string; child_age: number | null; week_label: string | null; starts_on: string | null; ends_on: string | null; price_cents: number };
type WaiverRow = { id: string; registration_id: string; child_name: string; template_code: string; status: string; signature_id: string | null };

type MockState = {
  regs: RegRow[];
  items: ItemRow[];
  waivers: WaiverRow[];
  forbiddenSql: number;
  insertedCharged: boolean;
};

function makePool(): { pool: SqlPool; state: MockState } {
  let seq = 0;
  const state: MockState = { regs: [], items: [], waivers: [], forbiddenSql: 0, insertedCharged: false };
  const id = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const run = async (text: string, params: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();

    // Guard: no live charge / gateway / foreign-registration SQL may ever run.
    if (/\bauthorize\b|submitcharge|gateway|event_registrations|charged\s*=\s*true|\bbilling\b|opaquedata|transactionkey|refundtransaction/.test(sql)) {
      state.forbiddenSql++;
      return { rows: [], rowCount: 0 };
    }

    // --- events (read-only) ---
    if (sql.startsWith('select id, location_id, name, starts_on, ends_on, capacity, registered')) {
      const [brand, asOf] = params as [string, string];
      const rows = EVENTS.filter(e =>
        e.brand === brand && e.event_type === 'camp' && e.published === true &&
        String(e.ends_on || e.starts_on) >= String(asOf),
      ).sort((a, b) => String(a.starts_on).localeCompare(String(b.starts_on)));
      return { rows, rowCount: rows.length };
    }

    // --- camp_registrations ---
    if (sql.startsWith('select id, reg_key, brand, location_id') && sql.includes('where client_key =')) {
      const [key] = params as [string];
      const row = state.regs.find(r => r.client_key === key);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('select id, reg_key, brand, location_id') && sql.includes('where reg_key =')) {
      const [key] = params as [string];
      const row = state.regs.find(r => r.reg_key === key);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('insert into camp_registrations')) {
      const [reg_key, client_key, location_id, contact_name, contact_email, subtotal_cents, total_cents] = params as any[];
      const rid = id();
      state.regs.push({
        id: rid, reg_key, client_key: client_key ?? null, brand: 'goninja', location_id,
        contact_name, contact_email, subtotal_cents, total_cents,
        status: 'pending', payment_status: 'none', charged: false, confirmed_at: null,
      });
      return { rows: [{ id: rid }], rowCount: 1 };
    }
    if (sql.startsWith('update camp_registrations set status = \'confirmed\'')) {
      const [rid] = params as [string];
      const row = state.regs.find(r => r.id === rid && r.status === 'pending');
      if (row) { row.status = 'confirmed'; row.payment_status = 'preview_authorized'; row.confirmed_at = '2026-12-03T00:00:00Z'; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // --- camp_registration_items ---
    if (sql.startsWith('insert into camp_registration_items')) {
      const [registration_id, event_id, child_name, child_age, week_label, starts_on, ends_on, price_cents] = params as any[];
      const dup = state.items.some(i => i.registration_id === registration_id && i.event_id === event_id && i.child_name === child_name);
      if (!dup) state.items.push({ id: id(), registration_id, event_id, child_name, child_age, week_label, starts_on, ends_on, price_cents });
      return { rows: [], rowCount: dup ? 0 : 1 };
    }
    if (sql.startsWith('select event_id, child_name, child_age')) {
      const [rid] = params as [string];
      const rows = state.items.filter(i => i.registration_id === rid)
        .sort((a, b) => String(a.starts_on).localeCompare(String(b.starts_on)) || a.child_name.localeCompare(b.child_name));
      return { rows, rowCount: rows.length };
    }

    // --- camp_registration_waivers ---
    if (sql.startsWith('insert into camp_registration_waivers')) {
      const [registration_id, child_name, template_code] = params as any[];
      const dup = state.waivers.some(w => w.registration_id === registration_id && w.child_name === child_name && w.template_code === template_code);
      if (!dup) state.waivers.push({ id: id(), registration_id, child_name, template_code, status: 'needed', signature_id: null });
      return { rows: [], rowCount: dup ? 0 : 1 };
    }
    if (sql.startsWith('select child_name, template_code, status')) {
      const [rid] = params as [string];
      const rows = state.waivers.filter(w => w.registration_id === rid)
        .sort((a, b) => a.child_name.localeCompare(b.child_name) || a.template_code.localeCompare(b.template_code));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes('public_rate_events') || /^(begin|commit|rollback)$/.test(sql)) return { rows: [], rowCount: 0 };
    throw new Error('unexpected SQL: ' + sql);
  };

  const pool: SqlPool = {
    query: run as SqlPool['query'],
    connect: async () => ({ query: run as SqlPool['query'], release() {} }),
  };
  return { pool, state };
}

const CONTACT = { name: 'Jordan Sample', email: 'jordan.sample@example.test' };
const KIDS: CampChild[] = [{ name: 'Riley Sample', age: 8 }, { name: 'Avery Sample', age: 7 }];

async function pickWeeks(pool: Sql, ids: string[]): Promise<CampWeek[]> {
  const weeks = await listCampWeeks(pool, { brand: 'goninja', asOf: ASOF });
  return ids.map(x => weeks.find(w => w.eventId === x)!).filter(Boolean);
}

// ===========================================================================
// listCampWeeks
// ===========================================================================

test('listCampWeeks returns only published, future Go Ninja camp weeks with price + remaining', async () => {
  const { pool } = makePool();
  const weeks = await listCampWeeks(pool, { brand: 'GO NINJA', asOf: ASOF });
  const ids = weeks.map(w => w.eventId).sort();
  assert.deepEqual(ids, [
    '11111111-1111-4111-8111-000000000001',
    '11111111-1111-4111-8111-000000000002',
    '11111111-1111-4111-8111-000000000003',
    '11111111-1111-4111-8111-000000000004',
  ], 'no unpublished (week 5), no past (week 6), no LVLUP (week 7)');

  const w1 = weeks.find(w => w.eventId.endsWith('001'))!;
  assert.equal(w1.brand, 'goninja');
  assert.equal(w1.locationId, 'goninjaW');
  assert.equal(w1.priceCents, 17900);
  assert.equal(w1.capacity, 24);
  assert.equal(w1.registered, 6);
  assert.equal(w1.remaining, 18);
  assert.equal(w1.full, false);

  const full = weeks.find(w => w.eventId.endsWith('004'))!;
  assert.equal(full.remaining, 0);
  assert.equal(full.full, true);
});

// ===========================================================================
// priceCart (pure)
// ===========================================================================

test('priceCart builds one line item per (child, week) and totals with no invented discount', async () => {
  const { pool } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001', '11111111-1111-4111-8111-000000000003']);
  const cart = priceCart({ weeks, children: KIDS });

  assert.equal(cart.weekCount, 2);
  assert.equal(cart.childCount, 2);
  assert.equal(cart.lineItems.length, 4, '2 weeks × 2 kids');
  assert.equal(cart.subtotalCents, 17900 + 17900 + 18900 + 18900);
  assert.equal(cart.totalCents, cart.subtotalCents, 'total equals subtotal — no automatic discount');
  assert.equal(cart.discountCents, 0);

  // every (child, week) pairing is present exactly once
  const pairs = cart.lineItems.map(li => li.childName + '@' + li.eventId).sort();
  assert.equal(new Set(pairs).size, 4);
});

test('priceCart rejects an empty cart and a non-Go-Ninja week', async () => {
  const { pool } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001']);
  assert.throws(() => priceCart({ weeks: [], children: KIDS }), (e: unknown) => e instanceof CrmError && e.code === 'no_weeks');
  assert.throws(() => priceCart({ weeks, children: [] }), (e: unknown) => e instanceof CrmError && e.code === 'no_children');
  const lvlup = { ...weeks[0], brand: 'lvlup' as unknown as 'goninja', locationId: 'waunakee' };
  assert.throws(() => priceCart({ weeks: [lvlup], children: KIDS }), (e: unknown) => e instanceof CrmError && e.code === 'not_goninja');
});

test('cleanChildren validates names and ages and requires at least one child', () => {
  assert.deepEqual(cleanChildren([{ name: 'Riley Sample', age: 8 }]), [{ name: 'Riley Sample', age: 8 }]);
  assert.throws(() => cleanChildren([]), (e: unknown) => e instanceof CrmError && e.code === 'no_children');
  assert.throws(() => cleanChildren([{ name: 'Kid', age: 2 }]), (e: unknown) => e instanceof CrmError && e.code === 'bad_age');
  assert.throws(() => cleanChildren([{ name: 'a@b.com', age: 8 }]), (e: unknown) => e instanceof CrmError && e.code === 'bad_name');
});

// ===========================================================================
// campWaiverTemplateCodes (waiver model reuse)
// ===========================================================================

test('campWaiverTemplateCodes resolves the Go Ninja camp waiver from the shipped engine', () => {
  const codes = campWaiverTemplateCodes('goninjaW');
  assert.ok(codes.length >= 1);
  assert.ok(codes.includes('event_tournament'), 'the event/camp rule resolves the event waiver template');
});

// ===========================================================================
// startRegistration
// ===========================================================================

test('startRegistration records one item per (child, week) + a waiver per child', async () => {
  const { pool, state } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001', '11111111-1111-4111-8111-000000000003']);
  const cart = priceCart({ weeks, children: KIDS });
  const res = await startRegistration(pool, cart, { ...CONTACT, clientKey: 'cart-abc' });

  assert.equal(res.status, 'pending');
  assert.equal(res.charged, false);
  assert.equal(res.reused, false);
  assert.ok(res.regKey.startsWith('camp_'));
  assert.equal(res.totalCents, cart.totalCents);

  assert.equal(state.items.length, 4, 'one item per (child, week)');
  assert.equal(state.waivers.length, 2, 'one waiver per child, not per week');
  assert.equal(res.waiversNeeded.length, 2);
  assert.ok(res.waiversNeeded.every(w => w.status === 'needed' && w.templateCode));
  const children = new Set(state.waivers.map(w => w.child_name));
  assert.deepEqual([...children].sort(), ['Avery Sample', 'Riley Sample']);

  // No registration row can claim a charge.
  assert.ok(state.regs.every(r => r.charged === false && r.payment_status === 'none'));
  assert.equal(state.forbiddenSql, 0);
});

test('startRegistration is idempotent on the client reg key', async () => {
  const { pool, state } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001', '11111111-1111-4111-8111-000000000003']);
  const cart = priceCart({ weeks, children: KIDS });

  const first = await startRegistration(pool, cart, { ...CONTACT, clientKey: 'same-key' });
  const second = await startRegistration(pool, cart, { ...CONTACT, clientKey: 'same-key' });

  assert.equal(second.reused, true);
  assert.equal(second.regKey, first.regKey, 'same registration returned');
  assert.equal(state.regs.length, 1, 'no duplicate registration');
  assert.equal(state.items.length, 4, 'no duplicate items');
  assert.equal(state.waivers.length, 2, 'no duplicate waivers');
});

// ===========================================================================
// completeRegistration — the gate
// ===========================================================================

test('completeRegistration is disabled + writes nothing + cannot charge when the flag is off', async () => {
  const { pool, state } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001']);
  const cart = priceCart({ weeks, children: KIDS });
  const started = await startRegistration(pool, cart, { ...CONTACT, clientKey: 'k1' });

  for (const env of [undefined, {}, { CAMP_REGISTRATION_ENABLED: '0' }, { CAMP_REGISTRATION_ENABLED: 'true' }]) {
    const res = await completeRegistration(pool, env as any, started.regKey);
    assert.equal((res as any).disabled, true);
    assert.equal((res as any).charged, false);
    assert.equal((res as any).persisted, false);
  }
  // Nothing was confirmed, nothing charged, no forbidden SQL reached.
  assert.ok(state.regs.every(r => r.status === 'pending' && r.charged === false && r.payment_status === 'none'));
  assert.equal(state.forbiddenSql, 0);
});

test('completeRegistration confirms via a PREVIEW no-charge intent when the flag is on', async () => {
  const { pool, state } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001', '11111111-1111-4111-8111-000000000003']);
  const cart = priceCart({ weeks, children: KIDS });
  const started = await startRegistration(pool, cart, { ...CONTACT, clientKey: 'k2' });

  const res = await completeRegistration(pool, { CAMP_REGISTRATION_ENABLED: '1' }, started.regKey, { on: ASOF });
  assert.equal((res as any).disabled, false);
  assert.equal((res as any).status, 'confirmed');
  assert.equal((res as any).mode, 'preview');
  assert.equal((res as any).charged, false);
  assert.deepEqual((res as any).paymentIntent, { status: 'preview_authorized', amountCents: cart.totalCents, charged: false, settled: false });

  const row = state.regs.find(r => r.reg_key === started.regKey)!;
  assert.equal(row.status, 'confirmed');
  assert.equal(row.payment_status, 'preview_authorized');
  assert.equal(row.charged, false, 'the charged column is never set true');
  assert.equal(state.forbiddenSql, 0, 'no live-charge / gateway SQL reachable');

  // Idempotent: a second complete does not re-confirm or charge.
  const again = await completeRegistration(pool, { CAMP_REGISTRATION_ENABLED: '1' }, started.regKey, { on: ASOF });
  assert.equal((again as any).status, 'confirmed');
  assert.equal(state.regs.filter(r => r.reg_key === started.regKey).length, 1);
});

test('completeRegistration builds the receipt + ICS but delivery stays gated off', async () => {
  const { pool } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001', '11111111-1111-4111-8111-000000000003']);
  const cart = priceCart({ weeks, children: KIDS });
  const started = await startRegistration(pool, cart, { ...CONTACT, clientKey: 'k3' });
  const res: any = await completeRegistration(pool, { CAMP_REGISTRATION_ENABLED: '1' }, started.regKey, { on: ASOF });

  // ICS: one VEVENT per booked WEEK (2), not per (child, week) line (4).
  const vevents = (res.calendar.match(/BEGIN:VEVENT/g) || []).length;
  assert.equal(vevents, 2);
  assert.match(res.calendar, /BEGIN:VCALENDAR/);
  assert.match(res.calendar, /Nothing was charged/);

  // Receipt built (one line per item), but completion never sends.
  assert.equal(res.receipt.charged, false);
  assert.equal(res.receipt.amountCents, cart.totalCents);
  assert.equal(res.receipt.lines.length, 4);
  assert.equal(res.delivery.sent, false);
  assert.equal(res.delivery.enabled, false);
});

test('deliverRegistrationReceipt is gated off: returns disabled and sends nothing', async () => {
  const { pool } = makePool();
  const weeks = await pickWeeks(pool, ['11111111-1111-4111-8111-000000000001']);
  const cart = priceCart({ weeks, children: KIDS });
  const started = await startRegistration(pool, cart, { ...CONTACT, clientKey: 'k4' });
  const loaded = (await loadRegistration(pool, started.regKey))!;

  let sent = 0;
  const outcome = await deliverRegistrationReceipt(
    { env: {}, emailSender: async () => { sent++; return { providerMessageId: 'x' }; } } as any,
    loaded,
    ASOF,
  );
  assert.equal(outcome.status, 'disabled');
  assert.equal(sent, 0, 'no email put on the wire while delivery is gated off');
});

// ===========================================================================
// Public routes — opaque reg key only, no foreign / member / staff data
// ===========================================================================

test('isCampRegistrationPath matches only the public camps surface', () => {
  assert.equal(isCampRegistrationPath(['v1', 'public', 'camps', 'goninja']), true);
  assert.equal(isCampRegistrationPath(['v1', 'public', 'camps', 'register']), true);
  assert.equal(isCampRegistrationPath(['v1', 'public', 'events']), false);
  assert.equal(isCampRegistrationPath(['v1', 'members']), false);
});

test('GET /v1/public/camps/goninja lists weeks and stays available with the gate off', async () => {
  const { pool } = makePool();
  const res: any = await handleCampRegistration({
    method: 'GET', parts: ['v1', 'public', 'camps', 'goninja'],
    search: new URLSearchParams({ asOf: ASOF }), body: {}, env: {}, pool,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.enabled, false);
  assert.equal(res.body.charges, false);
  assert.equal(res.body.weeks.length, 4);
});

test('POST register → complete → ICS + receipt, all by opaque reg key', async () => {
  const { pool, state } = makePool();
  const reg: any = await handleCampRegistration({
    method: 'POST', parts: ['v1', 'public', 'camps', 'register'],
    search: new URLSearchParams(), env: { CAMP_REGISTRATION_ENABLED: '1' }, pool,
    body: {
      weeks: ['11111111-1111-4111-8111-000000000001', '11111111-1111-4111-8111-000000000003'],
      children: KIDS, contact: CONTACT, clientKey: 'route-1',
    },
  });
  assert.equal(reg.status, 201);
  const regKey = reg.body.registration.regKey as string;
  assert.ok(regKey.startsWith('camp_'));
  assert.equal(reg.body.registration.waiversNeeded.length, 2);
  assert.equal(reg.body.charges, false);

  // Complete (gated on here).
  const complete: any = await handleCampRegistration({
    method: 'POST', parts: ['v1', 'public', 'camps', 'register', regKey, 'complete'],
    search: new URLSearchParams({ asOf: ASOF }), env: { CAMP_REGISTRATION_ENABLED: '1' }, pool, body: {},
  });
  assert.equal(complete.body.status, 'confirmed');
  assert.equal(complete.body.charged, false);

  // ICS endpoint returns text/calendar.
  const ics: any = await handleCampRegistration({
    method: 'GET', parts: ['v1', 'public', 'camps', 'register', regKey, 'calendar.ics'],
    search: new URLSearchParams(), env: {}, pool, body: {},
  });
  assert.equal(ics.contentType, 'text/calendar; charset=utf-8');
  assert.equal((ics.text.match(/BEGIN:VEVENT/g) || []).length, 2);

  // Receipt endpoint returns the built payload.
  const receipt: any = await handleCampRegistration({
    method: 'GET', parts: ['v1', 'public', 'camps', 'register', regKey, 'receipt'],
    search: new URLSearchParams({ asOf: ASOF }), env: {}, pool, body: {},
  });
  assert.equal(receipt.body.receipt.invoiceNumber, regKey);
  assert.equal(receipt.body.receipt.charged, false);
  assert.equal(state.forbiddenSql, 0);
});

test('a registration is reachable only by its own opaque reg key', async () => {
  const { pool } = makePool();
  // An unknown / guessed key exposes nothing.
  assert.equal(await loadRegistration(pool, 'camp_doesnotexist'), null);
  for (const tail of ['calendar.ics', 'receipt']) {
    await assert.rejects(
      () => handleCampRegistration({
        method: 'GET', parts: ['v1', 'public', 'camps', 'register', 'camp_nope', tail],
        search: new URLSearchParams(), env: {}, pool, body: {},
      }),
      (e: unknown) => e instanceof CrmError && e.status === 404,
    );
  }
  // There is no route that lists registrations, and an unknown verb/path 404s.
  await assert.rejects(
    () => handleCampRegistration({
      method: 'GET', parts: ['v1', 'public', 'camps', 'register'],
      search: new URLSearchParams(), env: {}, pool, body: {},
    }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('register refuses a card payload and a phone field', async () => {
  const { pool } = makePool();
  const base = {
    weeks: ['11111111-1111-4111-8111-000000000001'], children: KIDS, contact: CONTACT,
  };
  await assert.rejects(
    () => handleCampRegistration({
      method: 'POST', parts: ['v1', 'public', 'camps', 'register'],
      search: new URLSearchParams(), env: {}, pool,
      body: { ...base, cardNumber: 'sandbox-token-value' },
    }),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_accepted',
  );
  await assert.rejects(
    () => handleCampRegistration({
      method: 'POST', parts: ['v1', 'public', 'camps', 'register'],
      search: new URLSearchParams(), env: {}, pool,
      body: { ...base, contact: { ...CONTACT, phone: '555' } },
    }),
    (e: unknown) => e instanceof CrmError && e.code === 'phone_not_accepted',
  );
});

test('register rejects a full week and an unknown week', async () => {
  const { pool } = makePool();
  await assert.rejects(
    () => handleCampRegistration({
      method: 'POST', parts: ['v1', 'public', 'camps', 'register'],
      search: new URLSearchParams(), env: {}, pool,
      body: { weeks: ['11111111-1111-4111-8111-000000000004'], children: KIDS, contact: CONTACT },
    }),
    (e: unknown) => e instanceof CrmError && e.code === 'week_full',
  );
  await assert.rejects(
    () => handleCampRegistration({
      method: 'POST', parts: ['v1', 'public', 'camps', 'register'],
      search: new URLSearchParams(), env: {}, pool,
      body: { weeks: ['11111111-1111-4111-8111-000000000005'], children: KIDS, contact: CONTACT },
    }),
    (e: unknown) => e instanceof CrmError && e.code === 'week_not_found',
  );
});

test('campRegistrationEnabled is strict about the flag', () => {
  assert.equal(campRegistrationEnabled({ CAMP_REGISTRATION_ENABLED: '1' }), true);
  assert.equal(campRegistrationEnabled({ CAMP_REGISTRATION_ENABLED: '0' }), false);
  assert.equal(campRegistrationEnabled({}), false);
  assert.equal(campRegistrationEnabled(null), false);
});
