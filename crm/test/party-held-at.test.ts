/**
 * Regression: node-pg returns timestamptz as a JS Date. loadPartyStore must
 * serialize that instant as ISO-8601 so a later hold/details/pay/rsvp/host
 * write does not 500 with invalid timestamp syntax.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { handlePartyFlowHttp, toIsoTimestamp } from '../src/party-flow-http.ts';
import type { FlowBooking } from '../src/party-flow.ts';

const SECRET = 'party-held-at-secret';
const TOKEN = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-token-sample' };
const HOST = { hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostPhone: '5550100100' };
const SLOT_ID = 'sl-held-at';

type SlotRow = {
  id: string;
  location_id: string;
  date: string;
  time: string;
  end_time: string;
  status: string;
  held_at: Date | null;
  starts_at: Date;
  ends_at: Date;
  created_at: Date;
};

type BookingRow = {
  booking_key: string;
  slot_id: string;
  location_id: string;
  flow_json: FlowBooking | null;
  payment_status: string;
  status: string;
  flow_state: string;
  held_at: Date | null;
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
  const starts = new Date('2027-05-15T15:45:00.000Z');
  const ends = new Date('2027-05-15T17:30:00.000Z');
  const created = new Date('2027-05-01T12:00:00.000Z');
  const slots: SlotRow[] = [{
    id: SLOT_ID,
    location_id: 'goninjaV',
    date: '2027-05-15',
    time: '10:45',
    end_time: '12:30',
    status: 'open',
    held_at: null,
    starts_at: starts,
    ends_at: ends,
    created_at: created,
  }];
  const bookings: BookingRow[] = [];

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
            starts_at: row.starts_at,
            ends_at: row.ends_at,
            created_at: row.created_at,
          })),
        rowCount: slots.length,
      };
    }
    if (/select id, booking_key, flow_json from party_bookings/.test(text)) {
      const locationId = String(params[0] || '');
      return {
        rows: bookings
          .filter(row => row.flow_json && (!locationId || row.location_id === locationId))
          .map(row => ({ id: 'bk-1', booking_key: row.booking_key, flow_json: row.flow_json })),
        rowCount: bookings.length,
      };
    }
    if (/from party_change_requests/.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    if (/select id from party_bookings where booking_key/.test(text)) {
      const booking = bookings.find(row => row.booking_key === String(params[0]));
      return { rows: booking ? [{ id: 'bk-1' }] : [], rowCount: booking ? 1 : 0 };
    }
    if (/insert into party_change_requests/.test(text)) {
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
        booking_key: String(params[5]),
        slot_id: String(params[0]),
        location_id: String(params[1]),
        flow_json: flow,
        payment_status: 'unpaid',
        status: 'booked',
        flow_state: 'booked',
        held_at: new Date(),
      });
      return { rows: [{ id: 'bk-1' }], rowCount: 1 };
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
      }
      return { rows: [], rowCount: booking ? 1 : 0 };
    }
    if (/join party_rsvps/.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error('unexpected SQL in party held_at mock: ' + text.slice(0, 120));
  };

  return { query, slots, bookings };
}

async function call(
  db: ReturnType<typeof memoryPartyDb>,
  method: string,
  parts: string[],
  body: Record<string, unknown> = {},
) {
  try {
    const result = await handlePartyFlowHttp({
      method,
      parts,
      body,
      search: new URLSearchParams(),
      env: { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, BILLING_CHARGES_ENABLED: '0' },
      pool: db as never,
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

test('toIsoTimestamp serializes Date and ISO values without a locale stamp', () => {
  const instant = new Date('2026-12-22T18:41:27.000Z');
  assert.equal(toIsoTimestamp(instant), '2026-12-22T18:41:27.000Z');
  assert.equal(toIsoTimestamp('2026-12-22T18:41:27.000Z'), '2026-12-22T18:41:27.000Z');
  assert.equal(toIsoTimestamp(''), undefined);
  assert.equal(toIsoTimestamp(null), undefined);
  assert.equal(String(instant).includes('GMT'), true);
  assert.equal(toIsoTimestamp(String(instant))?.includes('GMT'), false);
});

test('Date held_at from the DB layer does not 500 the public party booking flow', async () => {
  const db = memoryPartyDb();
  assert.equal(db.slots[0].starts_at instanceof Date, true);
  assert.equal(db.slots[0].ends_at instanceof Date, true);
  assert.equal(db.slots[0].created_at instanceof Date, true);

  const held = await call(db, 'POST', ['v1', 'public', 'party-booking', 'hold'], {
    locationId: 'goninjaV',
    slotId: SLOT_ID,
    ...HOST,
  });
  assert.equal(held.status, 201);
  const bookingKey = (held.body as { bookingKey: string }).bookingKey;
  assert.equal(db.slots[0].held_at instanceof Date, true);

  const again = await call(db, 'POST', ['v1', 'public', 'party-booking', 'hold'], {
    locationId: 'goninjaV',
    slotId: SLOT_ID,
    hostName: 'Riley Sample',
    hostEmail: 'riley.sample@example.test',
    hostPhone: '5550100100',
  });
  assert.equal(again.status, 409);
  assert.notEqual(again.status, 500);
  assert.equal((again.body as { error: { code: string } }).error.code, 'slot_taken');
  assert.equal(db.slots[0].held_at instanceof Date, true);
  assert.equal(String(db.slots[0].held_at).includes('invalid input syntax'), false);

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
  const payBody = paid.body as { hostLink: string; shareUrl: string };
  const hostToken = payBody.hostLink.replace(/^\/host\//, '');
  const slug = db.bookings[0].flow_json?.slug || '';
  assert.equal(Boolean(slug), true);
  assert.equal(Boolean(hostToken), true);

  const rsvp = await call(db, 'GET', ['v1', 'public', 'party-booking', 'rsvp', slug]);
  assert.equal(rsvp.status, 200);
  assert.equal((rsvp.body as { party: { childFirst: string } }).party.childFirst, 'Riley');

  const host = await call(db, 'GET', ['v1', 'public', 'party-booking', 'host', hostToken]);
  assert.equal(host.status, 200);
  assert.equal((host.body as { host: { headcount: number } }).host.headcount, 1);

  const stored = db.bookings[0].flow_json;
  assert.equal(stored?.messages[0]?.text.includes('https://drive.google.com/file/d/1JPCpdfl21qi1rNHj__8EYjV3h9IHda1M/view?usp=drivesdk'), true);
  assert.equal(stored?.messages[0]?.text.includes('20% discount on Go Ninja merchandise'), true);
});
