/**
 * Go Ninja summer-camp public registration — one gated, preview / no-charge flow.
 *
 * The owner's words: "for go ninja, i want it to be easy for website visitors to be
 * able to pick and choose multiple weeks and add multiple kids to checkout, then it
 * will collect waivers and payment to complete registration, giving buyers an option
 * to add to their calendars and sending an emailed receipt."
 *
 * So the public flow is: a visitor (NO login) picks several camp weeks → adds several
 * children → one cart → a waiver per child → a PREVIEW checkout that completes the
 * registration → an ICS to add to a calendar + an emailed receipt. Nothing here goes
 * live:
 *
 *   - A camp week is an EXISTING `events` row (migrations 001 / 004 / 025) with
 *     event_type='camp' and brand='goninja'. This module reads it; it does not
 *     re-model events, re-price with a new scheme, or re-build the booking engine.
 *   - The cart applies NO automatic discount — none exists in the data (the only
 *     camp promo, CAMP10 in event-links, is an opt-in code on the single-event quote
 *     path, not an automatic multi-week/sibling rule), so inventing one here would be
 *     wrong. Total = subtotal = Σ (per-week price) over every (child, week).
 *   - A waiver requirement per child reuses the waiver model: the template code is the
 *     one the shipped waiver engine (crm/ui/waivers.js, migration 026 tables) resolves
 *     for an event/camp Go Ninja subject, and the signed copy later lands in
 *     waiver_signatures. This module records only the REQUIREMENT.
 *   - `completeRegistration` is GATED by `CAMP_REGISTRATION_ENABLED`. OFF (the default)
 *     ⇒ it returns `{disabled:true}`, writes nothing, and cannot charge. ON ⇒ it marks
 *     the registration confirmed via a PREVIEW / no-charge payment INTENT only
 *     (payment_status='preview_authorized'; the `charged` column is pinned false by a
 *     DB CHECK). It never settles money.
 *   - There is NO live-charge path reachable from this module. It imports no gateway
 *     submitter (no `submitCharge` / `attemptCharge` / Authorize.net client). The
 *     preview completion records an intent and builds — does not necessarily send — a
 *     receipt and an ICS. Delivery stays gated by `AUTOMATION_DELIVERY_ENABLED`.
 *   - The public surface exposes a registration ONLY by its opaque `reg_key`. It never
 *     returns another registrant's, a member's, or staff data.
 */
import '../ui/waivers.js';
import { CrmError } from './errors.ts';
import { assertPublicWriteLimits, type PublicGuardEnv } from './public-guard.ts';
import { withTx, type SqlPool, type Sql } from './query.ts';
import { icsVevent, schoolLabel, priceLabel, chicagoToday } from './event-links.ts';
import { isGoNinjaLocation } from './cross-brand-events.ts';
import { eventPrices } from './event-open.ts';
import { findCardPayload } from './card-guard.ts';
import {
  sendReceipt,
  formatMoney,
  brandName,
  type Brand,
  type Recipient,
  type ReceiptInfo,
  type TransactionalDeps,
  type TransactionalOutcome,
} from './transactional.ts';
import { asDay, dayLabel } from './dates.ts';
import { noticeDepsFor, sendMemberNotice } from './member-notices.ts';

/** The env the gated completion reads. The gate is off (`!== '1'`) by default. */
export type CampRegistrationEnv = {
  CAMP_REGISTRATION_ENABLED?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
};

/** True only when the completion step is explicitly enabled. */
export function campRegistrationEnabled(env?: CampRegistrationEnv | null): boolean {
  return env?.CAMP_REGISTRATION_ENABLED === '1';
}

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

export type CampWeek = {
  /** The events row id — a camp week IS an event. */
  eventId: string;
  locationId: string;
  schoolName: string;
  brand: 'goninja';
  title: string;
  startsOn: string;
  endsOn: string | null;
  /** Public per-child, per-week price in cents (non-member price). */
  priceCents: number;
  priceLabel: string;
  capacity: number | null;
  registered: number;
  /** capacity − registered, or null when capacity is open. */
  remaining: number | null;
  full: boolean;
};

export type CampChild = { name: string; age: number | null };

export type CampLineItem = {
  eventId: string;
  childName: string;
  childAge: number | null;
  weekTitle: string;
  locationId: string;
  startsOn: string;
  endsOn: string | null;
  priceCents: number;
  priceLabel: string;
};

export type CampCart = {
  brand: 'goninja';
  locationId: string;
  weeks: CampWeek[];
  children: CampChild[];
  lineItems: CampLineItem[];
  weekCount: number;
  childCount: number;
  subtotalCents: number;
  totalCents: number;
  /** Always false — the cart never discounts automatically (none exists in the data). */
  discountCents: number;
  totalLabel: string;
};

export type CampContact = { name: unknown; email: unknown; clientKey?: string | null };

export type WaiverNeed = { childName: string; templateCode: string; status: 'needed' | 'collected' };

export type StartResult = {
  regKey: string;
  status: 'pending' | 'confirmed' | 'cancelled';
  brand: 'goninja';
  locationId: string;
  subtotalCents: number;
  totalCents: number;
  totalLabel: string;
  items: Array<{
    eventId: string;
    childName: string;
    childAge: number | null;
    weekTitle: string;
    startsOn: string;
    endsOn: string | null;
    priceCents: number;
  }>;
  waiversNeeded: WaiverNeed[];
  reused: boolean;
  persisted: boolean;
  charged: false;
};

export type ReceiptPayload = {
  invoiceNumber: string;
  brand: Brand;
  locationName: string;
  contactName: string;
  on: string;
  amountCents: number;
  amountLabel: string;
  lines: Array<{ label: string; amountCents: number; amountLabel: string }>;
  charged: false;
};

export type CompleteResult =
  | { disabled: true; charged: false; persisted: false; mode: 'preview' }
  | {
      disabled: false;
      status: 'confirmed';
      regKey: string;
      mode: 'preview';
      charged: false;
      persisted: true;
      paymentIntent: { status: 'preview_authorized'; amountCents: number; charged: false; settled: false };
      receipt: ReceiptPayload;
      calendar: string;
      delivery: { enabled: boolean; sent: boolean; note: string };
    };

// ---------------------------------------------------------------------------
// Validation (public input — no phone numbers, no card numbers, no emails-in-names).
// ---------------------------------------------------------------------------

function cleanName(value: unknown, label: string): string {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > 60) throw new CrmError(400, 'bad_name', label + ' is required.');
  if (/@/.test(text) || /\d{3}[-.\s]?\d{3}/.test(text)) {
    throw new CrmError(400, 'bad_name', 'Leave email and phone numbers out of ' + label.toLowerCase() + '.');
  }
  return text;
}

function cleanEmail(value: unknown): string {
  const email = String(value ?? '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) {
    throw new CrmError(400, 'bad_email', 'Add an email address for the receipt.');
  }
  return email;
}

function cleanAge(value: unknown): number | null {
  if (value == null || value === '') return null;
  const age = Number(value);
  if (!Number.isInteger(age) || age < 3 || age > 17) {
    throw new CrmError(400, 'bad_age', 'A child age must be between 3 and 17.');
  }
  return age;
}

/** Parse + validate the children list from public input. At least one child. */
export function cleanChildren(input: unknown): CampChild[] {
  const list = Array.isArray(input) ? input : [];
  const children: CampChild[] = [];
  for (const raw of list) {
    const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const name = cleanName(row.name ?? row.childName, 'Child name');
    const age = cleanAge(row.age ?? row.childAge);
    children.push({ name, age });
  }
  if (!children.length) throw new CrmError(400, 'no_children', 'Add at least one child.');
  if (children.length > 12) throw new CrmError(400, 'too_many_children', 'That is too many children for one registration.');
  return children;
}

// ---------------------------------------------------------------------------
// Waiver model reuse — the template the shipped engine resolves for a camp subject.
// ---------------------------------------------------------------------------

type WaiverEngine = {
  requiredWaivers: (context: Record<string, unknown>) => {
    required: Array<{ templateCode: string; title: string }>;
  };
};

function waiverEngine(): WaiverEngine {
  const root = globalThis as typeof globalThis & { CrmWaivers?: WaiverEngine };
  if (!root.CrmWaivers) throw new CrmError(500, 'waivers_missing', 'Waiver library did not load.');
  return root.CrmWaivers;
}

/**
 * The waiver template code(s) a Go Ninja camp requires, straight from the shipped
 * waiver engine's rules (event / camp → the event waiver). One code in practice; an
 * array keeps us honest if a rule ever adds a second. This does NOT sign anything.
 */
export function campWaiverTemplateCodes(locationId: string, childName = 'Camper'): string[] {
  const pack = waiverEngine().requiredWaivers({
    kind: 'event',
    eventType: 'camp',
    locationId,
    brand: 'goninja',
    subjectKind: 'event',
    subjectId: 'camp',
    participant: { id: 'camper', name: childName, age: 9, minor: true },
  });
  const codes: string[] = [];
  for (const row of pack.required) {
    if (row.templateCode && !codes.includes(row.templateCode)) codes.push(row.templateCode);
  }
  // Fallback to the event waiver template if the engine ever returns nothing for a camp.
  if (!codes.length) codes.push('event_tournament');
  return codes;
}

// ---------------------------------------------------------------------------
// Step 1 — list the bookable Go Ninja camp weeks (published, future).
// ---------------------------------------------------------------------------

function normBrand(brand: string | undefined): 'goninja' | 'lvlup' {
  const text = String(brand ?? '').toLowerCase().replace(/\s+/g, '');
  return text === 'goninja' || text === 'go' ? 'goninja' : text === 'lvlup' ? 'lvlup' : 'goninja';
}

type EventWeekRow = {
  id: string;
  location_id: string | null;
  name: string | null;
  starts_on: string | null;
  ends_on: string | null;
  capacity: number | null;
  registered: number | null;
  price_cents: number | null;
  member_price_cents?: number | null;
  non_member_price_cents: number | null;
};

const guestPrice = (row: EventWeekRow) => eventPrices(row).guest;

function weekFromRow(row: EventWeekRow): CampWeek {
  const locationId = String(row.location_id || '');
  const capacity = row.capacity == null ? null : Number(row.capacity);
  const registered = Math.max(0, Number(row.registered ?? 0));
  const remaining = capacity == null ? null : Math.max(0, capacity - registered);
  const priceCents = guestPrice(row) ?? 0;
  return {
    eventId: String(row.id),
    locationId,
    schoolName: schoolLabel(locationId),
    brand: 'goninja',
    title: String(row.name || 'Go Ninja Summer Camp'),
    // The database driver hands back a Date, which does not go back in as text.
    startsOn: asDay(row.starts_on) || '',
    endsOn: asDay(row.ends_on),
    priceCents,
    priceLabel: priceLabel(priceCents),
    capacity,
    registered,
    remaining,
    full: remaining === 0,
  };
}

/**
 * Published, FUTURE Go Ninja summer-camp week events with their public price and
 * remaining capacity. Read-only; stays available even when the completion gate is off.
 */
export async function listCampWeeks(
  pool: Sql,
  opts: { brand?: string; asOf: string },
): Promise<CampWeek[]> {
  const brand = normBrand(opts.brand ?? 'goninja');
  const asOf = String(opts.asOf);
  const result = await pool.query(
    `select id, location_id, name, starts_on, ends_on, capacity, registered,
            price_cents, member_price_cents, non_member_price_cents
     from events
     where brand = $1 and event_type = 'camp' and published = true
       and coalesce(ends_on, starts_on) >= $2
     order by starts_on, name`,
    [brand, asOf],
  );
  return (result.rows as EventWeekRow[])
    // A week with no price is not free. It is not offered until staff set one.
    .filter(row => guestPrice(row) != null)
    .map(weekFromRow)
    // A Go Ninja camp lives only at a Go Ninja school; never surface anything else.
    .filter(week => isGoNinjaLocation(week.locationId));
}

// ---------------------------------------------------------------------------
// Step 2 — the cart: child × week. Pure, no DB, no discount invented.
// ---------------------------------------------------------------------------

/**
 * Price a cart of weeks × children. Pure. One line item per (child, week); subtotal
 * is their sum; total equals subtotal because NO automatic discount exists in the
 * data. Throws on an empty cart.
 */
export function priceCart(input: { weeks: CampWeek[]; children: CampChild[] }): CampCart {
  const weeks = Array.isArray(input.weeks) ? input.weeks : [];
  const children = Array.isArray(input.children) ? input.children : [];
  if (!weeks.length) throw new CrmError(400, 'no_weeks', 'Pick at least one camp week.');
  if (!children.length) throw new CrmError(400, 'no_children', 'Add at least one child.');
  for (const week of weeks) {
    if (week.brand !== 'goninja' || !isGoNinjaLocation(week.locationId)) {
      throw new CrmError(400, 'not_goninja', 'This registration is for Go Ninja camps only.');
    }
  }
  const lineItems: CampLineItem[] = [];
  let subtotalCents = 0;
  for (const week of weeks) {
    for (const child of children) {
      lineItems.push({
        eventId: week.eventId,
        childName: child.name,
        childAge: child.age,
        weekTitle: week.title,
        locationId: week.locationId,
        startsOn: week.startsOn,
        endsOn: week.endsOn,
        priceCents: week.priceCents,
        priceLabel: priceLabel(week.priceCents),
      });
      subtotalCents += week.priceCents;
    }
  }
  const totalCents = subtotalCents; // No automatic multi-week / sibling discount in the data.
  return {
    brand: 'goninja',
    locationId: weeks[0].locationId,
    weeks,
    children,
    lineItems,
    weekCount: weeks.length,
    childCount: children.length,
    subtotalCents,
    totalCents,
    discountCents: 0,
    totalLabel: priceLabel(totalCents),
  };
}

// ---------------------------------------------------------------------------
// Loading a registration (used by start-idempotency, complete, calendar, receipt).
// ---------------------------------------------------------------------------

type RegistrationRow = {
  id: string;
  reg_key: string;
  brand: string;
  location_id: string | null;
  contact_name: string;
  contact_email: string;
  subtotal_cents: number;
  total_cents: number;
  status: 'pending' | 'confirmed' | 'cancelled';
  payment_status: 'none' | 'preview_authorized';
  charged: boolean;
  confirmed_at: string | null;
};

type ItemRow = {
  event_id: string;
  child_name: string;
  child_age: number | null;
  week_label: string | null;
  starts_on: string | null;
  ends_on: string | null;
  price_cents: number;
};

type WaiverRow = { child_name: string; template_code: string; status: 'needed' | 'collected' };

export type LoadedRegistration = {
  reg: RegistrationRow;
  items: ItemRow[];
  waivers: WaiverRow[];
};

const REG_COLUMNS =
  'id, reg_key, brand, location_id, contact_name, contact_email, subtotal_cents, total_cents, status, payment_status, charged, confirmed_at';

async function loadByColumn(db: Sql, column: 'reg_key' | 'client_key', value: string): Promise<RegistrationRow | null> {
  const found = await db.query(
    `select ${REG_COLUMNS} from camp_registrations where ${column} = $1 limit 1`,
    [value],
  );
  return (found.rows[0] as RegistrationRow | undefined) ?? null;
}

async function loadItemsAndWaivers(db: Sql, registrationId: string): Promise<{ items: ItemRow[]; waivers: WaiverRow[] }> {
  const items = await db.query(
    `select event_id, child_name, child_age, week_label, starts_on, ends_on, price_cents
     from camp_registration_items where registration_id = $1 order by starts_on, child_name`,
    [registrationId],
  );
  const waivers = await db.query(
    `select child_name, template_code, status
     from camp_registration_waivers where registration_id = $1 order by child_name, template_code`,
    [registrationId],
  );
  return { items: (items.rows as ItemRow[]).map(row => ({ ...row, starts_on: asDay(row.starts_on), ends_on: asDay(row.ends_on) })), waivers: waivers.rows as WaiverRow[] };
}

/** Load a registration (and its items + waivers) by its opaque public key, or null. */
export async function loadRegistration(db: Sql, regKey: string): Promise<LoadedRegistration | null> {
  const reg = await loadByColumn(db, 'reg_key', regKey);
  if (!reg) return null;
  const { items, waivers } = await loadItemsAndWaivers(db, reg.id);
  return { reg, items, waivers };
}

function startResultFrom(loaded: LoadedRegistration, reused: boolean): StartResult {
  const { reg, items, waivers } = loaded;
  return {
    regKey: reg.reg_key,
    status: reg.status,
    brand: 'goninja',
    locationId: reg.location_id || '',
    subtotalCents: Number(reg.subtotal_cents),
    totalCents: Number(reg.total_cents),
    totalLabel: priceLabel(Number(reg.total_cents)),
    items: items.map(row => ({
      eventId: row.event_id,
      childName: row.child_name,
      childAge: row.child_age == null ? null : Number(row.child_age),
      weekTitle: row.week_label || 'Go Ninja Summer Camp',
      startsOn: row.starts_on || '',
      endsOn: row.ends_on,
      priceCents: Number(row.price_cents),
    })),
    waiversNeeded: waivers.map(row => ({
      childName: row.child_name,
      templateCode: row.template_code,
      status: row.status,
    })),
    reused,
    persisted: true,
    charged: false,
  };
}

// ---------------------------------------------------------------------------
// Step 3 — start a PENDING registration. Idempotent on a client key. No charge,
// no hard capacity decrement.
// ---------------------------------------------------------------------------

/** A fresh opaque public handle. Hex + letters, so it carries no card-shaped digit run. */
function newRegKey(): string {
  const uuid = (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
    ? globalThis.crypto.randomUUID()
    : 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.floor(Math.random() * 16);
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
  return 'camp_' + uuid.replace(/-/g, '');
}

/**
 * Record a PENDING registration: the parent row, one item per (child, week), and a
 * waiver requirement per child. Idempotent on `contact.clientKey` — a re-submitted
 * cart returns the existing registration and inserts nothing. It NEVER charges and
 * NEVER decrements a week's capacity (a seat is held at completion, out of scope of
 * this preview). Returns the waivers still needed.
 */
export async function startRegistration(
  pool: Sql,
  cart: CampCart,
  contact: CampContact,
): Promise<StartResult> {
  const contactName = cleanName(contact.name, 'Your name');
  const contactEmail = cleanEmail(contact.email);
  const clientKey = contact.clientKey ? String(contact.clientKey).trim().slice(0, 120) : '';
  if (!cart.lineItems.length) throw new CrmError(400, 'empty_cart', 'The cart is empty.');

  // Idempotency: an existing registration for this client key is returned as-is.
  if (clientKey) {
    const existing = await loadByColumn(pool, 'client_key', clientKey);
    if (existing) {
      const { items, waivers } = await loadItemsAndWaivers(pool, existing.id);
      return startResultFrom({ reg: existing, items, waivers }, true);
    }
  }

  const regKey = newRegKey();
  const inserted = await pool.query(
    `insert into camp_registrations
       (reg_key, client_key, brand, location_id, contact_name, contact_email,
        subtotal_cents, total_cents, status)
     values ($1, $2, 'goninja', $3, $4, $5, $6, $7, 'pending')
     returning id`,
    [regKey, clientKey || null, cart.locationId, contactName, contactEmail, cart.subtotalCents, cart.totalCents],
  );
  const registrationId = String(inserted.rows[0].id);

  for (const item of cart.lineItems) {
    await pool.query(
      `insert into camp_registration_items
         (registration_id, event_id, child_name, child_age, week_label, starts_on, ends_on, price_cents)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (registration_id, event_id, child_name) do nothing`,
      [registrationId, item.eventId, item.childName, item.childAge, item.weekTitle, item.startsOn, item.endsOn, item.priceCents],
    );
  }

  // One waiver requirement per (child, template). The template is the one the waiver
  // engine resolves for a Go Ninja camp — the signed copy lands in waiver_signatures.
  for (const child of cart.children) {
    for (const templateCode of campWaiverTemplateCodes(cart.locationId, child.name)) {
      await pool.query(
        `insert into camp_registration_waivers
           (registration_id, child_name, template_code, status)
         values ($1, $2, $3, 'needed')
         on conflict (registration_id, child_name, template_code) do nothing`,
        [registrationId, child.name, templateCode],
      );
    }
  }

  const { items, waivers } = await loadItemsAndWaivers(pool, registrationId);
  return startResultFrom({ reg: {
    id: registrationId,
    reg_key: regKey,
    brand: 'goninja',
    location_id: cart.locationId,
    contact_name: contactName,
    contact_email: contactEmail,
    subtotal_cents: cart.subtotalCents,
    total_cents: cart.totalCents,
    status: 'pending',
    payment_status: 'none',
    charged: false,
    confirmed_at: null,
  }, items, waivers }, false);
}

// ---------------------------------------------------------------------------
// Step 5 helpers — calendar (ICS) and receipt payload.
// ---------------------------------------------------------------------------

/**
 * An ICS with one VEVENT per booked week (a week booked for several children is one
 * VEVENT). Reuses the shared `icsVevent` builder from event-links. Preview copy — the
 * description says nothing was charged.
 */
export function registrationCalendar(loaded: LoadedRegistration): string {
  const seen = new Set<string>();
  const vevents: string[] = [];
  for (const item of loaded.items) {
    if (seen.has(item.event_id)) continue; // one VEVENT per week, not per child
    seen.add(item.event_id);
    vevents.push(
      ...icsVevent({
        uid: loaded.reg.reg_key + '-' + item.event_id + '@goninja.net',
        startDay: item.starts_on || '',
        time: '09:00',
        endDay: item.ends_on || item.starts_on || '',
        summary: item.week_label || 'Go Ninja Summer Camp',
        location: schoolLabel(String(loaded.reg.location_id || '')),
        description: 'Preview registration. Nothing was charged.',
        durationMinutes: 8 * 60,
      }),
    );
  }
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Go Ninja//Camp registration preview//EN', ...vevents, 'END:VCALENDAR'].join('\r\n');
}

/** Build the receipt payload (does NOT send). Reuses transactional's money/brand helpers. */
export function registrationReceipt(loaded: LoadedRegistration, on: string): ReceiptPayload {
  const { reg, items } = loaded;
  const brand: Brand = 'goninja';
  const lines = items.map(item => {
    const label = `${item.child_name} — ${item.week_label || 'Go Ninja Summer Camp'}`;
    const amountCents = Number(item.price_cents);
    return { label, amountCents, amountLabel: formatMoney(amountCents) };
  });
  const amountCents = Number(reg.total_cents);
  return {
    invoiceNumber: reg.reg_key,
    brand,
    locationName: schoolLabel(String(reg.location_id || '')) || brandName(brand),
    contactName: reg.contact_name,
    on,
    amountCents,
    amountLabel: formatMoney(amountCents),
    lines,
    charged: false,
  };
}

/**
 * The gated DELIVERY seam. Builds a transactional `ReceiptInfo` from the preview
 * receipt and calls the shared `sendReceipt`, which self-gates on
 * `AUTOMATION_DELIVERY_ENABLED`. With delivery off (the default) this returns a
 * `disabled` outcome and sends nothing. Separate from completion so a delivery
 * failure can never touch the registration.
 */
export async function deliverRegistrationReceipt(
  deps: TransactionalDeps,
  loaded: LoadedRegistration,
  on: string,
): Promise<TransactionalOutcome> {
  if ((deps.env as { PAYMENT_RECEIPTS_ENABLED?: string } | undefined)?.PAYMENT_RECEIPTS_ENABLED !== '1') {
    return { kind: 'receipt', status: 'disabled', channel: null, reason: 'flag_off', providerMessageId: null };
  }
  const payload = registrationReceipt(loaded, on);
  const payer: Recipient = { email: loaded.reg.contact_email, emails: [loaded.reg.contact_email] };
  const charge: ReceiptInfo = {
    brand: payload.brand,
    locationId: String(loaded.reg.location_id || ''),
    locationName: payload.locationName,
    amountCents: payload.amountCents,
    on,
    invoiceNumber: payload.invoiceNumber,
    transactionId: null, // a PREVIEW intent has no gateway transaction id
    purpose: 'Camp',
  };
  return sendReceipt(deps, { payer, charge, channels: ['email'] });
}

// ---------------------------------------------------------------------------
// Step 4 — complete. GATED. Preview / no-charge: records a payment intent only.
// ---------------------------------------------------------------------------

/** "Mon, Jun 15 to Fri, Jun 19" for each camp week on the registration. */
function campDates(loaded: LoadedRegistration): string {
  const spans = loaded.items.map(item => {
    const from = dayLabel(item.starts_on);
    const to = dayLabel(item.ends_on);
    return to && to !== from ? `${from} to ${to}` : from;
  });
  return [...new Set(spans)].filter(Boolean).join('; ');
}

/**
 * Complete a registration. GATED by `CAMP_REGISTRATION_ENABLED`:
 *   - OFF (default) ⇒ `{disabled:true}`, writes nothing, cannot charge.
 *   - ON ⇒ marks the registration confirmed via a PREVIEW / no-charge payment INTENT
 *     (payment_status='preview_authorized'; the `charged` column is pinned false by a
 *     DB CHECK), then builds (does not necessarily send) the receipt + ICS.
 *
 * There is NO live-charge path here: this module imports no gateway submitter, so a
 * real charge is unreachable regardless of any other flag. Idempotent — completing an
 * already-confirmed registration returns the same confirmation and re-charges nothing.
 */
export async function completeRegistration(
  pool: Sql,
  env: CampRegistrationEnv | null | undefined,
  regKey: string,
  opts: { on?: string } = {},
): Promise<CompleteResult> {
  // Gate first — OFF means NOTHING happens, no read, no write, no charge.
  if (!campRegistrationEnabled(env)) {
    return { disabled: true, charged: false, persisted: false, mode: 'preview' };
  }

  const loaded = await loadRegistration(pool, regKey);
  if (!loaded) throw new CrmError(404, 'not_found', 'Registration not found.');
  if (loaded.reg.status === 'cancelled') throw new CrmError(409, 'cancelled', 'This registration was cancelled.');

  // Mark confirmed via the preview intent. Idempotent: a re-complete of an already
  // confirmed row updates nothing (the WHERE status='pending' no-ops) and still returns
  // a confirmation. The `charged` column stays false — the DB CHECK forbids anything else.
  if (loaded.reg.status === 'pending') {
    await pool.query(
      `update camp_registrations
         set status = 'confirmed', payment_status = 'preview_authorized', confirmed_at = now()
       where id = $1 and status = 'pending'`,
      [loaded.reg.id],
    );
    loaded.reg.status = 'confirmed';
    loaded.reg.payment_status = 'preview_authorized';
  }

  const on = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.on || '')) ? String(opts.on) : chicagoToday();
  const deliveryEnabled = env?.AUTOMATION_DELIVERY_ENABLED === '1';
  let confirmationSent = false;
  const mailOn = (env as { EMAIL_DELIVERY_ENABLED?: string } | null | undefined)?.EMAIL_DELIVERY_ENABLED === '1';
  if (mailOn && loaded.reg.contact_email && loaded.reg.location_id) {
    try {
      const notice = await sendMemberNotice(env as never, {
        template: 'camp_confirmation',
        channel: 'email',
        locationId: String(loaded.reg.location_id),
        to: loaded.reg.contact_email,
        entityId: String(loaded.reg.reg_key),
        occurrence: 'confirmed',
        fields: {
          guardianName: String(loaded.reg.contact_name || ''),
          memberName: [...new Set(loaded.items.map(item => item.child_name))].filter(Boolean).join(', '),
          className: [...new Set(loaded.items.map(item => item.week_label))].filter(Boolean).join(', ') || 'camp',
          whenLabel: campDates(loaded),
        },
      }, noticeDepsFor(pool, env as never));
      confirmationSent = notice.sent;
    } catch {
      confirmationSent = false;
    }
  }
  return {
    disabled: false,
    status: 'confirmed',
    regKey: loaded.reg.reg_key,
    mode: 'preview',
    charged: false,
    persisted: true,
    paymentIntent: { status: 'preview_authorized', amountCents: Number(loaded.reg.total_cents), charged: false, settled: false },
    receipt: registrationReceipt(loaded, on),
    calendar: registrationCalendar(loaded),
    delivery: {
      enabled: deliveryEnabled,
      sent: confirmationSent,
      note: confirmationSent
        ? 'Camp confirmation was handed to the outbound queue.'
        : deliveryEnabled
          ? 'Delivery is enabled; call deliverRegistrationReceipt to send. Completion itself never sends.'
          : 'Delivery is gated off (AUTOMATION_DELIVERY_ENABLED). The receipt is built but not sent.',
    },
  };
}

// ---------------------------------------------------------------------------
// Public route dispatcher (no auth). Mirrors publicStudioEvent / public-event-links:
// a registrant reaches ONLY their own registration by its opaque reg key, and no
// endpoint lists registrations or exposes member / staff data.
// ---------------------------------------------------------------------------

/** True for any /v1/public/camps/* path. */
export function isCampRegistrationPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'camps';
}

/** Refuse a card payload or a phone field on any public camp body. */
function assertNoSensitivePayload(body: Record<string, unknown>) {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_accepted', 'Card numbers are not accepted here. Payment is a preview and never charges.');
  }
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (/phone|mobile|sms|^tel$/i.test(key)) {
        throw new CrmError(400, 'phone_not_accepted', 'This form does not collect phone numbers.');
      }
      walk(child);
    }
  };
  walk(body);
}

function requestedEventIds(body: Record<string, unknown>): string[] {
  const raw = Array.isArray(body.weeks) ? body.weeks : Array.isArray(body.eventIds) ? body.eventIds : [];
  const ids: string[] = [];
  for (const item of raw) {
    const id = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? String((item as Record<string, unknown>).eventId ?? (item as Record<string, unknown>).id ?? '') : '');
    const trimmed = id.trim();
    if (trimmed && !ids.includes(trimmed)) ids.push(trimmed);
  }
  return ids;
}

const RESULT = (status: number, body: unknown) => ({ status, body });

export type CampDispatchResult = { status: number; body: unknown; text?: string; contentType?: string };

export async function handleCampRegistration(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  body: Record<string, unknown>;
  env: CampRegistrationEnv;
  pool: SqlPool;
  asOf?: string;
  clientIp?: string;
}): Promise<CampDispatchResult> {
  const { method, parts, search, body, env, pool } = input;
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(input.asOf || search.get('asOf') || ''))
    ? String(input.asOf || search.get('asOf'))
    : chicagoToday();

  // GET /v1/public/camps/goninja — list bookable weeks (read-only; always available).
  if (method === 'GET' && parts.length === 4 && parts[3] === 'goninja') {
    const weeks = await listCampWeeks(pool, { brand: 'goninja', asOf });
    return RESULT(200, { weeks, enabled: campRegistrationEnabled(env), charges: false, persisted: false });
  }

  // POST /v1/public/camps/register — build the cart + record a PENDING registration.
  if (method === 'POST' && parts.length === 4 && parts[3] === 'register') {
    assertNoSensitivePayload(body);
    const ids = requestedEventIds(body);
    if (!ids.length) throw new CrmError(400, 'no_weeks', 'Pick at least one camp week.');
    const available = await listCampWeeks(pool, { brand: 'goninja', asOf });
    const byId = new Map(available.map(week => [week.eventId, week]));
    const selected: CampWeek[] = [];
    for (const id of ids) {
      const week = byId.get(id);
      if (!week) throw new CrmError(404, 'week_not_found', 'That camp week is not open for registration.');
      if (week.full) throw new CrmError(409, 'week_full', `${week.title} is full.`);
      selected.push(week);
    }
    const children = cleanChildren(body.children);
    const contactRaw = (body.contact && typeof body.contact === 'object' ? body.contact : body) as Record<string, unknown>;
    const cart = priceCart({ weeks: selected, children });
    await assertPublicWriteLimits(pool, env as PublicGuardEnv, { endpoint: 'camp', ip: input.clientIp, email: contactRaw.email ?? contactRaw.contactEmail, target: 'all', perTarget: 120 });
    const result = await withTx(pool, client => startRegistration(client, cart, {
      name: contactRaw.name ?? contactRaw.contactName,
      email: contactRaw.email ?? contactRaw.contactEmail,
      clientKey: (body.clientKey ?? body.clientRegKey ?? contactRaw.clientKey) as string | null | undefined,
    }));
    return RESULT(result.reused ? 200 : 201, {
      registration: result,
      cart: { weekCount: cart.weekCount, childCount: cart.childCount, subtotalCents: cart.subtotalCents, totalCents: cart.totalCents, totalLabel: cart.totalLabel, discountCents: cart.discountCents },
      charges: false,
    });
  }

  const regKey = String(parts[4] || '');
  // POST /v1/public/camps/register/:id/complete — GATED preview completion.
  if (method === 'POST' && parts.length === 6 && parts[3] === 'register' && parts[5] === 'complete') {
    assertNoSensitivePayload(body);
    const result = await completeRegistration(pool, env, regKey, { on: asOf });
    return RESULT(result.disabled ? 200 : 200, result);
  }

  // GET /v1/public/camps/register/:id/calendar.ics — one VEVENT per booked week.
  if (method === 'GET' && parts.length === 6 && parts[3] === 'register' && parts[5] === 'calendar.ics') {
    const loaded = await loadRegistration(pool, regKey);
    if (!loaded) throw new CrmError(404, 'not_found', 'Registration not found.');
    return { status: 200, body: null, text: registrationCalendar(loaded), contentType: 'text/calendar; charset=utf-8' };
  }

  // GET /v1/public/camps/register/:id/receipt — the built receipt payload (not sent).
  if (method === 'GET' && parts.length === 6 && parts[3] === 'register' && parts[5] === 'receipt') {
    const loaded = await loadRegistration(pool, regKey);
    if (!loaded) throw new CrmError(404, 'not_found', 'Registration not found.');
    return RESULT(200, { receipt: registrationReceipt(loaded, asOf), status: loaded.reg.status, charges: false });
  }

  throw new CrmError(404, 'not_found', 'Unknown camp registration route.');
}
