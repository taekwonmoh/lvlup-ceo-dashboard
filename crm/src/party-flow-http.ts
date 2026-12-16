/**
 * HTTP adapter for the Go Ninja party flow.
 * The booking row keeps a flow_json snapshot so guests, tips, and the activity
 * log survive a reload. Slot status is updated on the slot row itself.
 * Sends stay off. Live Authorize.net is refused by the engine.
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import {
  addPartyTip,
  assignPartyStaff,
  createMemoryStore,
  holdPartySlot,
  hostPartySnapshot,
  payAndOpenRsvp,
  printableHeadcount,
  publicRsvpPage,
  requestPartyChange,
  savePartyDetails,
  staffRoster,
  submitGuestRsvp,
  type FlowBooking,
  type FlowSlot,
  type PartyFlowEnv,
  type PartyStore,
} from './party-flow.ts';

type Queryable = Sql | SqlPool;

async function q(db: Queryable, sql: string, params: unknown[] = []) {
  return db.query(sql, params);
}

export async function loadPartyStore(db: Queryable, locationId = ''): Promise<PartyStore> {
  const slots = await q(db,
    `select id, location_id, to_char(starts_at at time zone 'America/Chicago', 'YYYY-MM-DD') as date,
            to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') as time,
            to_char(ends_at at time zone 'America/Chicago', 'HH24:MI') as end_time, status
       from party_slots
      where ($1 = '' or location_id = $1)`,
    [locationId]);
  const bookings = await q(db,
    `select booking_key, flow_json from party_bookings
      where flow_json is not null and ($1 = '' or location_id = $1)`,
    [locationId]);
  const store = createMemoryStore((slots.rows || []).map(row => ({
    id: String(row.id),
    locationId: String(row.location_id),
    date: String(row.date),
    time: String(row.time),
    end: String(row.end_time || ''),
    status: (row.status === 'held' || row.status === 'closed' ? row.status : 'open') as FlowSlot['status'],
  })));
  for (const row of bookings.rows || []) {
    const booking = row.flow_json as FlowBooking;
    if (booking && booking.bookingKey) store.bookings.push(booking);
    if (booking?.shortAlias) store.aliases.add(booking.shortAlias);
  }
  return store;
}

async function persist(db: Queryable, store: PartyStore, booking: FlowBooking) {
  const slot = store.slots.find(row => row.id === booking.slotId);
  if (slot) {
    await q(db, `update party_slots set status = $2 where id = $1`, [slot.id, slot.status]);
  }
  await q(db,
    `update party_bookings set flow_json = $2::jsonb, flow_state = $3, payment_status = $4,
            child_name = $5, child_age = $6, host_email = $7, public_url = $8, short_url = $9,
            short_alias = $10, short_status = $11, sandbox_txn_id = $12, slug = $13,
            assigned_staff_name = $14, details_complete = $15
      where booking_key = $1`,
    [
      booking.bookingKey, JSON.stringify(booking), booking.state, booking.paymentStatus,
      (booking.childFirst + ' ' + booking.childLast).trim(), booking.childAge, booking.hostEmail,
      booking.publicUrl || null, booking.shortUrl, booking.shortAlias || null, booking.shortStatus || null,
      booking.sandboxTxnId || null, booking.slug || null, booking.assignedStaffName, Boolean(booking.childFirst),
    ]);
}

export async function handlePartyFlowHttp(input: {
  method: string;
  parts: string[];
  body: Record<string, unknown>;
  search: URLSearchParams;
  env: PartyFlowEnv;
  pool: Queryable;
  actor?: { role?: string } | null;
}): Promise<{ status: number; body: unknown; text?: string; contentType?: string } | null> {
  const { method, parts, body, search, env, pool } = input;
  const secret = env.CRM_TOKEN_SECRET || '';
  const isHold = method === 'POST' && parts[3] === 'hold';
  const isDetails = method === 'POST' && parts[3] === 'book' && parts[5] === 'details';
  const isPay = method === 'POST' && parts[3] === 'book' && parts[5] === 'pay';
  const isRsvp = parts[3] === 'rsvp' && parts[4];
  const isHost = parts[3] === 'host' && parts[4];
  const isRoster = method === 'GET' && parts[1] === 'parties' && parts[2] === 'roster';
  if (!isHold && !isDetails && !isPay && !isRsvp && !isHost && !isRoster) return null;

  if (isRoster) {
    if (!input.actor || (input.actor.role !== 'admin' && input.actor.role !== 'staff')) {
      throw new CrmError(403, 'forbidden', 'Staff only.');
    }
    const store = await loadPartyStore(pool, search.get('locationId') || '');
    const roster = staffRoster(store, search.get('locationId') || '', search.get('date') || '');
    if (parts[3] === 'sheet') {
      return { status: 200, body: null, text: printableHeadcount(roster), contentType: 'text/plain; charset=utf-8' };
    }
    return { status: 200, body: roster };
  }

  if (isHold) {
    const locationId = String(body.locationId || '');
    const store = await loadPartyStore(pool, locationId);
    const booking = holdPartySlot(store, {
      slotId: String(body.slotId || ''),
      hostName: String(body.hostName || ''),
      hostEmail: String(body.hostEmail || ''),
    });
    const inserted = await q(pool,
      `insert into party_bookings
         (slot_id, location_id, host_name, host_email, child_name, child_age, guest_count, status, payment_status, access_key_hash, booking_key, flow_state, flow_json, charged)
       values ($1, $2, $3, $4, '', '', 1, 'booked', 'unpaid', $5, $6, 'booked', $7::jsonb, false)
       returning id`,
      [booking.slotId, booking.locationId, booking.hostFirst + ' ' + booking.hostLast, booking.hostEmail, booking.bookingKey, booking.bookingKey, JSON.stringify(booking)]);
    void inserted;
    await q(pool, `update party_slots set status = 'held' where id = $1 and status = 'open'`, [booking.slotId]);
    return { status: 201, body: { bookingKey: booking.bookingKey, state: 'booked', charged: false, sent: false } };
  }

  const store = await loadPartyStore(pool, '');
  if (isDetails) {
    const booking = savePartyDetails(store, parts[4], body);
    await persist(pool, store, booking);
    return { status: 200, body: { bookingKey: booking.bookingKey, state: booking.state, childFirst: booking.childFirst, charged: false, sent: false } };
  }
  if (isPay) {
    const result = await payAndOpenRsvp(store, env, parts[4], body, { secret });
    await persist(pool, store, result.booking);
    return { status: 200, body: { states: result.states, shareUrl: result.shareUrl, shortStatus: result.booking.shortStatus, charged: false, sent: false } };
  }
  if (isRsvp && method === 'GET') {
    return { status: 200, body: { party: publicRsvpPage(store, parts[4]), charged: false, sent: false } };
  }
  if (isRsvp && method === 'POST') {
    const saved = submitGuestRsvp(store, parts[4], body);
    const booking = store.bookings.find(row => row.slug === parts[4]);
    if (booking) await persist(pool, store, booking);
    return { status: 200, body: { leadId: saved.leadId, member: false, message: saved.message, charged: false, sent: false } };
  }
  if (isHost && method === 'GET' && parts.length === 5) {
    return { status: 200, body: { host: hostPartySnapshot(store, parts[4], secret), charged: false, sent: false } };
  }
  if (isHost && method === 'POST' && parts[5] === 'tip') {
    const tip = addPartyTip(store, parts[4], secret, body);
    const booking = store.bookings.find(row => row.hostToken === parts[4]);
    if (booking) await persist(pool, store, booking);
    return { status: 200, body: { tip, charged: false, sent: false } };
  }
  if (isHost && method === 'POST' && parts[5] === 'staff') {
    const bookingKey = String(body.bookingKey || '');
    const booking = assignPartyStaff(store, bookingKey, String(body.staffName || ''), body.staffId ? String(body.staffId) : null);
    await persist(pool, store, booking);
    return { status: 200, body: { assignedStaffName: booking.assignedStaffName, charged: false, sent: false } };
  }
  if (isHost && method === 'POST' && parts[5] === 'change') {
    const change = requestPartyChange(store, parts[4], secret, body);
    const booking = store.bookings.find(row => row.id === change.bookingId);
    if (booking) await persist(pool, store, booking);
    return { status: 200, body: { change, charged: false, sent: false } };
  }
  return null;
}
