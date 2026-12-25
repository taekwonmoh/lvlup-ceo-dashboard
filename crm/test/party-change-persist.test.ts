/**
 * Regression: host cancel/reschedule requests must land in party_change_requests
 * and reload on the next request. Staff approve used to 404 because persist
 * never wrote store.changes and loadPartyStore never read them back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { handlePartyFlowHttp, loadPartyStore } from '../src/party-flow-http.ts';
import type { FlowBooking } from '../src/party-flow.ts';

const SECRET = 'party-change-persist-secret';
const TOKEN = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-token-sample' };
const HOST = {
  hostName: 'Jordan Sample',
  hostEmail: 'jordan.sample@example.test',
  hostPhone: ['555', '010', '0100'].join(''),
};
const SLOT_SAT = '11111111-1111-4111-8111-111111111111';
const SLOT_SUN = '22222222-2222-4222-8222-222222222222';
const BOOKING_UUID = '33333333-3333-4333-8333-333333333333';

type SlotRow = {
  id: string;
  location_id: string;
  date: string;
  time: string;
  end_time: string;
  status: string;
  held_at: Date | null;
};

type BookingRow = {
  id: string;
  booking_key: string;
  slot_id: string;
  location_id: string;
  flow_json: FlowBooking | null;
  payment_status: string;
  status: string;
  flow_state: string;
  held_at: Date | null;
};

type ChangeRow = {
  id: string;
  booking_id: string;
  kind: string;
  to_slot_id: string | null;
  status: string;
  refund_mode: string;
  automatic_refund: boolean;
  created_at: Date;
};

function pgTimestamptz(value: unknown): Date | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw Object.assign(new Error('invalid input syntax for type timestamp with time zone'), { code: '22007' });
    }
    return value;
  }
  const text = String(value);
  if (/GMT|Coordinated Universal Time|\(.*Time\)/.test(text) || !/^\d{4}-\d{2}-\d{2}[T ]/.test(text)) {
    throw Object.assign(
      new Error('invalid input syntax for type timestamp with time zone: "' + text + '"'),
      { code: '22007' },
    );
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw Object.assign(
      new Error('invalid input syntax for type timestamp with time zone: "' + text + '"'),
      { code: '22007' },
    );
  }
  return new Date(parsed);
}

function memoryPartyDb() {
  const slots: SlotRow[] = [
    {
      id: SLOT_SAT,
      location_id: 'goninjaV',
      date: '2027-05-15',
      time: '10:45',
      end_time: '12:30',
      status: 'open',
      held_at: null,
    },
    {
      id: SLOT_SUN,
      location_id: 'goninjaV',
      date: '2027-05-16',
      time: '13:00',
      end_time: '14:45',
      status: 'open',
      held_at: null,
    },
  ];
  const bookings: BookingRow[] = [];
  const changes: ChangeRow[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    const text = String(sql);
    if (/public_rate_events/.test(text) || /^(begin|commit|rollback)$/i.test(text)) return { rows: [], rowCount: 0 };
    if (/update party_slots s/.test(text) && /held_at = null/.test(text)) {
      const cutoff = Date.now() - 15 * 60 * 1000;
      for (const slot of slots) {
        if (slot.status !== 'held') continue;
        const stale = slot.held_at == null || slot.held_at.getTime() < cutoff;
        const paid = bookings.some(row => row.slot_id === slot.id && row.payment_status === 'paid' && row.status !== 'canceled' && row.flow_state !== 'canceled');
        if (stale && !paid) {
          slot.status = 'open';
          slot.held_at = null;
        }
      }
      return { rows: [], rowCount: slots.length };
    }
    if (/from party_slots/.test(text) && /held_at/.test(text)) {
      const locationId = String(params[0] || '');
      return {
        rows: slots
          .filter(row => !locationId || row.location_id === locationId)
          .map(row => ({
            id: row.id,
            location_id: row.location_id,
            date: row.date,
            time: row.time,
            end_time: row.end_time,
            status: row.status,
            held_at: row.held_at,
          })),
        rowCount: slots.length,
      };
    }
    if (/select id, booking_key, flow_json from party_bookings/.test(text)) {
      const locationId = String(params[0] || '');
      return {
        rows: bookings
          .filter(row => row.flow_json && (!locationId || row.location_id === locationId))
          .map(row => ({ id: row.id, booking_key: row.booking_key, flow_json: row.flow_json })),
        rowCount: bookings.length,
      };
    }
    if (/from party_change_requests/.test(text)) {
      const locationId = String(params[0] || '');
      return {
        rows: changes
          .filter(row => {
            const booking = bookings.find(item => item.id === row.booking_id);
            return booking && (!locationId || booking.location_id === locationId);
          })
          .map(row => {
            const booking = bookings.find(item => item.id === row.booking_id);
            return {
              id: row.id,
              booking_id: row.booking_id,
              kind: row.kind,
              to_slot_id: row.to_slot_id,
              status: row.status,
              refund_mode: row.refund_mode,
              automatic_refund: row.automatic_refund,
              created_at: row.created_at,
              booking_key: booking?.booking_key || '',
            };
          }),
        rowCount: changes.length,
      };
    }
    if (/select id from party_bookings where booking_key/.test(text)) {
      const booking = bookings.find(row => row.booking_key === String(params[0]));
      return { rows: booking ? [{ id: booking.id }] : [], rowCount: booking ? 1 : 0 };
    }
    if (/insert into party_change_requests/.test(text)) {
      const id = String(params[0]);
      const existing = changes.find(row => row.id === id);
      const created = pgTimestamptz(params[6]) || new Date();
      if (existing) {
        existing.kind = String(params[2]);
        existing.to_slot_id = params[3] == null || params[3] === '' ? null : String(params[3]);
        existing.status = String(params[4]);
        existing.refund_mode = String(params[5]);
        existing.automatic_refund = false;
      } else {
        changes.push({
          id,
          booking_id: String(params[1]),
          kind: String(params[2]),
          to_slot_id: params[3] == null || params[3] === '' ? null : String(params[3]),
          status: String(params[4]),
          refund_mode: String(params[5]),
          automatic_refund: false,
          created_at: created,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (/update party_slots set status = \$2, held_at = \$3/.test(text)) {
      const slot = slots.find(row => row.id === String(params[0]));
      if (slot) {
        slot.status = String(params[1]);
        slot.held_at = pgTimestamptz(params[2]);
      }
      return { rows: [], rowCount: slot ? 1 : 0 };
    }
    if (/insert into party_bookings/.test(text)) {
      const flow = JSON.parse(String(params[6])) as FlowBooking;
      bookings.push({
        id: BOOKING_UUID,
        booking_key: String(params[5]),
        slot_id: String(params[0]),
        location_id: String(params[1]),
        flow_json: flow,
        payment_status: 'unpaid',
        status: 'booked',
        flow_state: 'booked',
        held_at: new Date(),
      });
      return { rows: [{ id: BOOKING_UUID }], rowCount: 1 };
    }
    if (/update party_slots set status = 'held', held_at = now\(\)/.test(text)) {
      const slot = slots.find(row => row.id === String(params[0]) && row.status === 'open');
      if (slot) {
        slot.status = 'held';
        slot.held_at = new Date();
      }
      return { rows: [], rowCount: slot ? 1 : 0 };
    }
    if (/update party_bookings set flow_json/.test(text)) {
      const booking = bookings.find(row => row.booking_key === String(params[0]));
      if (booking) {
        booking.flow_json = JSON.parse(String(params[1])) as FlowBooking;
        booking.flow_state = String(params[2]);
        booking.payment_status = String(params[3]);
        booking.held_at = pgTimestamptz(params[16]);
        booking.status = String(params[19] || booking.status);
        booking.slot_id = booking.flow_json.slotId;
      }
      return { rows: [], rowCount: booking ? 1 : 0 };
    }
    if (/join party_rsvps/.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error('unexpected SQL in party change persist mock: ' + text.slice(0, 160));
  };

  return { query, slots, bookings, changes };
}

async function call(
  db: ReturnType<typeof memoryPartyDb>,
  method: string,
  parts: string[],
  body: Record<string, unknown> = {},
  actor?: { role?: string } | null,
) {
  try {
    const result = await handlePartyFlowHttp({
      method,
      parts,
      body,
      search: new URLSearchParams(),
      env: { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, BILLING_CHARGES_ENABLED: '0' },
      pool: db as never,
      actor,
    });
    if (!result) throw new Error('party flow path was not handled');
    return result;
  } catch (err) {
    if (err instanceof CrmError) {
      return { status: err.status, body: { error: { code: err.code, message: err.message } } };
    }
    throw err;
  }
}

async function paidParty(db: ReturnType<typeof memoryPartyDb>, slotId: string) {
  const held = await call(db, 'POST', ['v1', 'public', 'party-booking', 'hold'], {
    locationId: 'goninjaV',
    slotId,
    ...HOST,
  });
  assert.equal(held.status, 201);
  const bookingKey = (held.body as { bookingKey: string }).bookingKey;
  const details = await call(db, 'POST', ['v1', 'public', 'party-booking', 'book', bookingKey, 'details'], {
    childFirst: 'Riley',
    childLast: 'Sample',
    childAge: '8',
    guestCount: 12,
  });
  assert.equal(details.status, 200);
  const paid = await call(db, 'POST', ['v1', 'public', 'party-booking', 'book', bookingKey, 'pay'], {
    opaqueData: TOKEN,
  });
  assert.equal(paid.status, 200);
  const hostToken = (paid.body as { hostLink: string }).hostLink.replace(/^\/host\//, '');
  return { bookingKey, hostToken };
}

test('cancel change requests persist across reload and staff approve succeeds', async () => {
  const db = memoryPartyDb();
  const { hostToken } = await paidParty(db, SLOT_SAT);
  assert.equal(db.slots[0].status, 'closed');

  const requested = await call(db, 'POST', ['v1', 'public', 'party-booking', 'host', hostToken, 'change'], { kind: 'cancel' });
  assert.equal(requested.status, 200);
  const change = (requested.body as { change: { id: string; status: string; kind: string } }).change;
  assert.equal(change.kind, 'cancel');
  assert.equal(change.status, 'pending');
  assert.equal(db.changes.length, 1);
  assert.equal(db.changes[0].id, change.id);
  assert.equal(db.changes[0].status, 'pending');
  assert.equal(db.changes[0].kind, 'cancel');
  assert.equal(db.changes[0].booking_id, BOOKING_UUID);
  assert.equal(db.changes[0].created_at instanceof Date, true);

  const reloaded = await loadPartyStore(db as never, '');
  assert.equal(reloaded.changes.length, 1);
  assert.equal(reloaded.changes[0].id, change.id);
  assert.equal(reloaded.changes[0].status, 'pending');
  assert.equal(reloaded.changes[0].kind, 'cancel');
  assert.equal(typeof reloaded.changes[0].createdAt, 'string');
  assert.equal(String(reloaded.changes[0].createdAt).includes('GMT'), false);

  const approved = await call(
    db,
    'POST',
    ['v1', 'parties', 'change-requests', change.id, 'approve'],
    {},
    { role: 'staff' },
  );
  assert.equal(approved.status, 200);
  assert.notEqual(approved.status, 404);
  assert.equal((approved.body as { change: { status: string } }).change.status, 'approved');
  assert.equal(db.changes[0].status, 'approved');
  assert.equal(db.bookings[0].status, 'canceled');
  assert.equal(db.bookings[0].flow_state, 'canceled');
  assert.equal(db.slots.find(row => row.id === SLOT_SAT)?.status, 'open');
  assert.equal(db.slots.find(row => row.id === SLOT_SAT)?.held_at, null);

  const after = await loadPartyStore(db as never, '');
  assert.equal(after.changes[0].status, 'approved');
  assert.equal(after.bookings[0].state, 'canceled');
});

test('a reschedule change request persists across reload', async () => {
  const db = memoryPartyDb();
  const { hostToken } = await paidParty(db, SLOT_SAT);

  const requested = await call(db, 'POST', ['v1', 'public', 'party-booking', 'host', hostToken, 'change'], {
    kind: 'reschedule',
    slotId: SLOT_SUN,
  });
  assert.equal(requested.status, 200);
  const change = (requested.body as { change: { id: string; status: string; kind: string; toSlotId: string } }).change;
  assert.equal(change.kind, 'reschedule');
  assert.equal(change.status, 'pending');
  assert.equal(change.toSlotId, SLOT_SUN);
  assert.equal(db.changes.length, 1);
  assert.equal(db.changes[0].kind, 'reschedule');
  assert.equal(db.changes[0].to_slot_id, SLOT_SUN);
  assert.equal(db.changes[0].status, 'pending');
  assert.equal(db.changes[0].created_at instanceof Date, true);

  const reloaded = await loadPartyStore(db as never, '');
  assert.equal(reloaded.changes.length, 1);
  assert.equal(reloaded.changes[0].id, change.id);
  assert.equal(reloaded.changes[0].kind, 'reschedule');
  assert.equal(reloaded.changes[0].toSlotId, SLOT_SUN);
  assert.equal(reloaded.changes[0].status, 'pending');
});
