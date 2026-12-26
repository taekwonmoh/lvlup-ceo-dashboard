/**
 * HTTP adapter for the Go Ninja party flow.
 * The booking row keeps a flow_json snapshot so guests, tips, and the activity
 * log survive a reload. Slot status is updated on the slot row itself.
 * Abandoned holds expire after 15 minutes on read and before hold/book checks.
 * Sends stay off unless outbound is live. Live Authorize.net is refused.
 */
import { canSeeLocation, moneyRefused, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { canSeeStatements } from './family-scope.ts';
import { assertPublicWriteLimits, type PublicGuardEnv } from './public-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import {
  addPartyTip,
  assignPartyStaff,
  cancelGuestRsvp,
  createMemoryStore,
  decidePartyChange,
  editChildName,
  editGuestRsvp,
  expireAbandonedHolds,
  holdPartySlot,
  hostPartySnapshot,
  mergeRosterGuests,
  payAndOpenRsvp,
  printableHeadcount,
  publicRsvpPage,
  refundPartyBooking,
  requestPartyChange,
  savePartyDetails,
  staffRoster,
  submitGuestRsvp,
  type FlowBooking,
  type FlowChange,
  type FlowSlot,
  type PartyFlowEnv,
  type PartyStore,
} from './party-flow.ts';

type Queryable = Sql | SqlPool;

/** Party times one email can hold at once before paying. */
const OPEN_HOLDS = 2;

const inTx = <T>(db: Queryable, fn: (client: Sql) => Promise<T>): Promise<T> => 'connect' in db ? withTx(db as SqlPool, fn) : fn(db as Sql);

async function q(db: Queryable, sql: string, params: unknown[] = []) {
  return db.query(sql, params);
}

/**
 * node-pg returns timestamptz columns as JS Date. String(date) is a locale
 * stamp Postgres rejects on write-back. Keep ISO-8601 for held_at and any
 * other timestamp that later lands in a timestamptz parameter.
 */
export function toIsoTimestamp(value: unknown): string | undefined {
  if (value == null || value === '') return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const fromNumber = new Date(value);
    return Number.isNaN(fromNumber.getTime()) ? undefined : fromNumber.toISOString();
  }
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d{4}-\d{2}-\d{2}T/.test(text) && Number.isFinite(Date.parse(text))) return text;
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

function staffOnly(actor?: { role?: string } | null) {
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff')) {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
}

/** One statement, so a hold is canceled and its time opens together or not at all. */
export async function expireHeldSlots(db: Queryable) {
  await q(db,
    `with lapsed as (
       update party_bookings b
          set status = 'canceled', flow_state = 'canceled', held_at = null,
              flow_json = b.flow_json || jsonb_build_object('state', 'canceled', 'heldAt', '')
        where b.flow_json is not null
          and b.payment_status = 'unpaid'
          and coalesce(b.flow_state, 'booked') = 'booked'
          and b.status not in ('cancelled', 'canceled')
          and (b.held_at is null or b.held_at < now() - interval '15 minutes')
     )
     update party_slots s
        set status = 'open', held_at = null
      where s.status = 'held'
        and (
          s.held_at is null
          or s.held_at < now() - interval '15 minutes'
        )
        and not exists (
          select 1 from party_bookings b
           where b.slot_id = s.id
             and b.payment_status = 'paid'
             and coalesce(b.status, 'booked') not in ('cancelled', 'canceled')
             and coalesce(b.flow_state, 'booked') <> 'canceled'
        )`);
}

export async function loadPartyStore(db: Queryable, locationId = ''): Promise<PartyStore> {
  await expireHeldSlots(db);
  const slots = await q(db,
    `select id, location_id, to_char(starts_at at time zone 'America/Chicago', 'YYYY-MM-DD') as date,
            to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') as time,
            to_char(ends_at at time zone 'America/Chicago', 'HH24:MI') as end_time, status,
            held_at
       from party_slots
      where ($1 = '' or location_id = $1)`,
    [locationId]);
  const bookings = await q(db,
    `select id, booking_key, flow_json from party_bookings
      where flow_json is not null and ($1 = '' or location_id = $1)`,
    [locationId]);
  const store = createMemoryStore((slots.rows || []).map(row => ({
    id: String(row.id),
    locationId: String(row.location_id),
    date: String(row.date),
    time: String(row.time),
    end: String(row.end_time || ''),
    status: (row.status === 'held' || row.status === 'closed' || row.status === 'inactive' ? row.status : 'open') as FlowSlot['status'],
    heldAt: toIsoTimestamp(row.held_at),
  })));
  const flowIdByBookingKey = new Map<string, string>();
  const flowIdByDbId = new Map<string, string>();
  for (const row of bookings.rows || []) {
    const booking = row.flow_json as FlowBooking;
    if (booking && booking.bookingKey) {
      const heldAt = toIsoTimestamp(booking.heldAt);
      if (heldAt) booking.heldAt = heldAt;
      store.bookings.push(booking);
      flowIdByBookingKey.set(String(booking.bookingKey), booking.id);
      if (row.id) flowIdByDbId.set(String(row.id), booking.id);
    }
    if (booking?.shortAlias) store.aliases.add(booking.shortAlias);
  }
  const changes = await q(db,
    `select c.id, c.booking_id, c.kind, c.to_slot_id, c.status, c.refund_mode, c.automatic_refund, c.created_at,
            b.booking_key
       from party_change_requests c
       join party_bookings b on b.id = c.booking_id
      where ($1 = '' or b.location_id = $1)`,
    [locationId]);
  for (const row of changes.rows || []) {
    const bookingId = flowIdByDbId.get(String(row.booking_id))
      || flowIdByBookingKey.get(String(row.booking_key || ''));
    if (!bookingId) continue;
    const kind = row.kind === 'cancel' ? 'cancel' : 'reschedule';
    const status = row.status === 'approved' || row.status === 'denied' ? row.status : 'pending';
    const change: FlowChange = {
      id: String(row.id),
      bookingId,
      kind,
      toSlotId: row.to_slot_id ? String(row.to_slot_id) : '',
      status,
      automaticRefund: false,
      refundMode: 'staff_approval',
      createdAt: toIsoTimestamp(row.created_at),
    };
    store.changes.push(change);
  }
  expireAbandonedHolds(store);
  return store;
}

type SlotState = Pick<FlowSlot, 'status' | 'heldAt'>;
const slotStates = (store: PartyStore) => new Map<string, SlotState>(store.slots.map(slot => [slot.id, { status: slot.status, heldAt: slot.heldAt }]));

/** Only the times this request changed. Writing the rest back would undo a hold somebody else just made. */
async function persistSlots(db: Queryable, store: PartyStore, before: Map<string, SlotState>) {
  for (const slot of store.slots) {
    const was = before.get(slot.id);
    if (was && was.status === slot.status && was.heldAt === slot.heldAt) continue;
    await q(db, `update party_slots set status = $2, held_at = $3 where id = $1`, [slot.id, slot.status, toIsoTimestamp(slot.heldAt) || null]);
  }
}

async function persist(db: Queryable, store: PartyStore, booking: FlowBooking) {
  const slot = store.slots.find(row => row.id === booking.slotId);
  if (slot) {
    await q(db, `update party_slots set status = $2, held_at = $3 where id = $1`, [slot.id, slot.status, toIsoTimestamp(slot.heldAt) || null]);
  }
  await q(db,
    `update party_bookings set flow_json = $2::jsonb, flow_state = $3, payment_status = $4,
            child_name = $5, child_age = $6, host_email = $7, public_url = $8, short_url = $9,
            short_alias = $10, short_status = $11, sandbox_txn_id = $12, slug = $13,
            assigned_staff_name = $14, details_complete = $15, host_phone = $16, held_at = $17,
            refund_status = $18, refund_txn_id = $19, status = $20, slot_id = $21
      where booking_key = $1`,
    [
      booking.bookingKey, JSON.stringify(booking), persistedFlowState(booking.state),
      booking.paymentStatus === 'refunded' ? 'paid' : booking.paymentStatus,
      (booking.childFirst + ' ' + booking.childLast).trim(), booking.childAge, booking.hostEmail,
      booking.publicUrl || null, booking.shortUrl, booking.shortAlias || null, booking.shortStatus || null,
      booking.sandboxTxnId || null, booking.slug || null, booking.assignedStaffName, Boolean(booking.childFirst),
      booking.hostPhone || '', toIsoTimestamp(booking.heldAt) || null, booking.refundStatus || '', booking.refundTxnId || null,
      booking.state === 'canceled' ? 'canceled' : 'booked', booking.slotId,
    ]);
  await persistChanges(db, store);
}

async function persistChanges(db: Queryable, store: PartyStore) {
  for (const change of store.changes) {
    const booking = store.bookings.find(row => row.id === change.bookingId);
    if (!booking) continue;
    const found = await q(db, `select id from party_bookings where booking_key = $1`, [booking.bookingKey]);
    const bookingUuid = found.rows[0]?.id;
    if (!bookingUuid) continue;
    await q(db,
      `insert into party_change_requests
         (id, booking_id, kind, to_slot_id, status, refund_mode, automatic_refund, created_at)
       values ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, false, coalesce($7::timestamptz, now()))
       on conflict (id) do update set
         kind = excluded.kind,
         to_slot_id = excluded.to_slot_id,
         status = excluded.status,
         refund_mode = excluded.refund_mode,
         automatic_refund = false`,
      [
        change.id,
        String(bookingUuid),
        change.kind,
        change.toSlotId || null,
        change.status,
        change.refundMode || 'staff_approval',
        toIsoTimestamp(change.createdAt) || null,
      ]);
  }
}

function persistedFlowState(state: FlowBooking['state']): string {
  if (state === 'rsvp_open' || state === 'paid' || state === 'canceled') return state;
  return 'booked';
}

async function rosterFromDb(db: Queryable, store: PartyStore, locationId: string, date: string) {
  const roster = staffRoster(store, locationId, date);
  try {
    const rows = await q(db,
      `select b.booking_key, r.child_first, r.child_last, r.child_age, r.waiver_accepted, r.status, r.parent_name
         from party_bookings b
         join party_rsvps r on r.booking_id = b.id
        where ($1 = '' or b.location_id = $1)`,
      [locationId]);
    for (const party of roster.parties) {
      const booking = store.bookings.find(row => row.bookingKey === party.bookingKey);
      if (!booking) continue;
      const extra = (rows.rows || []).filter(row => String(row.booking_key) === party.bookingKey);
      booking.guests = mergeRosterGuests(booking, extra as never);
    }
    return staffRoster(store, locationId, date);
  } catch {
    return roster;
  }
}

export function isStaffPartyFlowPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'parties') return false;
  if (parts[2] === 'roster') return method === 'GET';
  if (parts[2] === 'bookings' && parts[3] && parts[4] === 'refund' && method === 'POST') return true;
  if (parts[2] === 'bookings' && parts[3] && parts[4] === 'staff' && method === 'POST') return true;
  if (parts[2] === 'bookings' && parts[3] && parts[4] === 'child-name' && method === 'POST') return true;
  if (parts[2] === 'change-requests' && parts[3] && (parts[4] === 'approve' || parts[4] === 'deny') && method === 'POST') return true;
  if (parts[2] === 'waivers' && method === 'GET') return true;
  return false;
}

export async function handlePartyFlowHttp(input: {
  method: string;
  parts: string[];
  body: Record<string, unknown>;
  search: URLSearchParams;
  env: PartyFlowEnv;
  pool: Queryable;
  actor?: { role?: string } | null;
  clientIp?: string;
}): Promise<{ status: number; body: unknown; text?: string; contentType?: string } | null> {
  const { method, parts, body, search, env, pool } = input;
  const secret = env.CRM_TOKEN_SECRET || '';
  const isHold = method === 'POST' && parts[3] === 'hold';
  const isDetails = method === 'POST' && parts[3] === 'book' && parts[5] === 'details';
  const isPay = method === 'POST' && parts[3] === 'book' && parts[5] === 'pay';
  const isRsvp = parts[3] === 'rsvp' && parts[4];
  const isHost = parts[3] === 'host' && parts[4];
  const isRoster = method === 'GET' && parts[1] === 'parties' && parts[2] === 'roster';
  const isStaffFlow = isStaffPartyFlowPath(method, parts);
  if (!isHold && !isDetails && !isPay && !isRsvp && !isHost && !isRoster && !isStaffFlow) return null;

  if (isRoster || (method === 'GET' && parts[1] === 'parties' && parts[2] === 'waivers')) {
    staffOnly(input.actor);
    const store = await loadPartyStore(pool, search.get('locationId') || '');
    const school = search.get('locationId') || '';
    const found = await rosterFromDb(pool, store, school, search.get('date') || '');
    const who = input.actor as Actor;
    // What a party paid shows only to a login with the money side at that school.
    const roster = canSeeLocation(who, school) && canSeeStatements(who, school) ? found
      : { ...found, parties: found.parties.map(row => ({ ...row, paidCents: null as unknown as number, partyPriceCents: null as unknown as number })) };
    if (parts[2] === 'waivers' || parts[3] === 'sheet') {
      return { status: 200, body: parts[2] === 'waivers' ? roster : null, text: parts[3] === 'sheet' || parts[2] === 'waivers' ? printableHeadcount(roster) : undefined, contentType: 'text/plain; charset=utf-8' };
    }
    return { status: 200, body: roster };
  }

  if (isStaffFlow) {
    staffOnly(input.actor);
    const store = await loadPartyStore(pool, '');
    if (parts[2] === 'bookings' && parts[4] === 'staff') {
      const booking = assignPartyStaff(store, parts[3], String(body.staffName || ''), body.staffId ? String(body.staffId) : null);
      await persist(pool, store, booking);
      return { status: 200, body: { assignedStaffName: booking.assignedStaffName, charged: false, sent: false } };
    }
    if (parts[2] === 'bookings' && parts[4] === 'child-name') {
      const booking = editChildName(store, parts[3], String(body.childFirst || body.childName || ''));
      await persist(pool, store, booking);
      return { status: 200, body: { childFirst: booking.childFirst, slug: booking.slug, shortAlias: booking.shortAlias, charged: false, sent: false } };
    }
    if (parts[2] === 'bookings' && parts[4] === 'refund') {
      const booking = store.bookings.find(row => row.bookingKey === parts[3] || row.id === parts[3]);
      const who = input.actor as Actor;
      if (booking && !canSeeLocation(who, booking.locationId)) throw new CrmError(404, 'not_found', 'Booking not found.');
      if (booking && !canSeeStatements(who, booking.locationId)) throw moneyRefused(booking.locationId);
      const refund = await refundPartyBooking(store, env, parts[3]);
      await persist(pool, store, refund.booking);
      return { status: 200, body: { refundStatus: refund.refundStatus, refundTxnId: refund.refundTxnId, charged: false, sent: false } };
    }
    if (parts[2] === 'change-requests' && (parts[4] === 'approve' || parts[4] === 'deny')) {
      const before = slotStates(store);
      const change = await decidePartyChange(store, env, parts[3], parts[4] === 'approve' ? 'approved' : 'denied');
      const booking = store.bookings.find(row => row.id === change.bookingId);
      if (booking) await persist(pool, store, booking);
      else await persistChanges(pool, store);
      await persistSlots(pool, store, before);
      return { status: 200, body: { change, charged: false, sent: false } };
    }
  }

  if (isHold) {
    const locationId = String(body.locationId || '');
    const email = String(body.hostEmail || '').trim().toLowerCase();
    await assertPublicWriteLimits(pool as Sql, env as PublicGuardEnv, { endpoint: 'party_hold', ip: input.clientIp, perIp: 6, email, target: 'all', perTarget: 60 });
    const store = await loadPartyStore(pool, locationId);
    if (store.bookings.filter(row => row.heldAt && row.state === 'booked' && row.hostEmail === email).length >= OPEN_HOLDS) {
      throw new CrmError(409, 'too_many_holds', 'You are already holding two party times. Finish one, or wait 15 minutes.');
    }
    const booking = holdPartySlot(store, {
      slotId: String(body.slotId || ''),
      hostName: String(body.hostName || ''),
      hostEmail: String(body.hostEmail || ''),
      hostPhone: String(body.hostPhone || body.phone || ''),
    });
    await inTx(pool, async db => {
      await q(db,
        `insert into party_bookings
         (slot_id, location_id, host_name, host_email, child_name, child_age, guest_count, status, payment_status, access_key_hash, booking_key, flow_state, flow_json, charged, host_phone, held_at)
       values ($1, $2, $3, $4, '', '', 1, 'booked', 'unpaid', $5, $6, 'booked', $7::jsonb, false, $8, now())
       returning id`,
        [booking.slotId, booking.locationId, booking.hostFirst + ' ' + booking.hostLast, booking.hostEmail, booking.bookingKey, booking.bookingKey, JSON.stringify(booking), booking.hostPhone]);
      const held = await q(db, `update party_slots set status = 'held', held_at = now() where id = $1 and status = 'open'`, [booking.slotId]);
      if (!held.rowCount) throw new CrmError(409, 'slot_taken', 'That party time was just taken.');
    }).catch(err => {
      if ((err as { code?: string }).code === '23505') throw new CrmError(409, 'slot_taken', 'That party time was just taken.');
      throw err;
    });
    return { status: 201, body: { bookingKey: booking.bookingKey, state: 'booked', holdMinutes: 15, charged: false, sent: false } };
  }

  const store = await loadPartyStore(pool, '');
  if (isDetails) {
    const booking = savePartyDetails(store, parts[4], body);
    await persist(pool, store, booking);
    return { status: 200, body: { bookingKey: booking.bookingKey, state: booking.state, childFirst: booking.childFirst, twinFirst: booking.twinFirst, charged: false, sent: false } };
  }
  if (isPay) {
    const result = await payAndOpenRsvp(store, env, parts[4], body, { secret });
    await persist(pool, store, result.booking);
    return { status: 200, body: { states: result.states, shareUrl: result.shareUrl, hostLink: result.booking.hostToken ? '/host/' + result.booking.hostToken : '', shortStatus: result.booking.shortStatus, charged: false, sent: false } };
  }
  if (isRsvp && method === 'GET') {
    return { status: 200, body: { party: publicRsvpPage(store, parts[4]), charged: false, sent: false } };
  }
  if (isRsvp && method === 'POST' && parts[5] && parts[6] === 'cancel') {
    const saved = cancelGuestRsvp(store, parts[4], parts[5]);
    const booking = store.bookings.find(row => row.slug === parts[4]);
    if (booking) await persist(pool, store, booking);
    return { status: 200, body: { cancelled: true, spotsLeft: saved.spotsLeft, charged: false, sent: false } };
  }
  if (isRsvp && method === 'POST' && parts[5]) {
    const guest = editGuestRsvp(store, parts[4], parts[5], body);
    const booking = store.bookings.find(row => row.slug === parts[4]);
    if (booking) await persist(pool, store, booking);
    return { status: 200, body: { guestToken: guest.token, childFirst: guest.childFirst, charged: false, sent: false } };
  }
  if (isRsvp && method === 'POST') {
    const saved = submitGuestRsvp(store, parts[4], body);
    const booking = store.bookings.find(row => row.slug === parts[4]);
    if (booking) await persist(pool, store, booking);
    return { status: 200, body: { leadId: saved.leadId, guestToken: saved.guestToken, member: false, message: saved.message, charged: false, sent: false } };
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
    staffOnly(input.actor);
    const bookingKey = String(body.bookingKey || '');
    const booking = assignPartyStaff(store, bookingKey, String(body.staffName || ''), body.staffId ? String(body.staffId) : null);
    await persist(pool, store, booking);
    return { status: 200, body: { assignedStaffName: booking.assignedStaffName, charged: false, sent: false } };
  }
  if (isHost && method === 'POST' && parts[5] === 'change') {
    const change = requestPartyChange(store, parts[4], secret, body);
    const booking = store.bookings.find(row => row.id === change.bookingId);
    if (booking) await persist(pool, store, booking);
    else await persistChanges(pool, store);
    return { status: 200, body: { change, charged: false, sent: false } };
  }
  return null;
}
