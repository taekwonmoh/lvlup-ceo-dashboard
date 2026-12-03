/**
 * Explicit January 1, 2027 amount per membership.
 *
 * The approved amount is stored on membership_jan1_amounts. It is not copied
 * onto the plan, the membership, or GymDesk's next draft. A preview reports
 * before (the stored GymDesk draft when there is one, otherwise the current
 * plan amount) and after (the approved amount). Saving does not change a price
 * and does not charge.
 */
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, type SqlPool } from './query.ts';

export const JAN1_EFFECTIVE_ON = '2027-01-01';

const MAX_CENTS = 25_000_000;

export type Jan1LineInput = {
  membershipId: string;
  locationId: string;
  /** Plan amount the CRM already stores. Not written back. */
  currentAmountCents: number;
  /** GymDesk's next draft, when the caller has one. Separate from the approved amount. */
  gymdeskDraftCents: number | null;
  /** Explicit approved Jan 1 amount, or null when none is stored yet. */
  approvedAmountCents: number | null;
  approver?: string | null;
};

export type Jan1PreviewLine = {
  membershipId: string;
  locationId: string;
  effectiveOn: typeof JAN1_EFFECTIVE_ON;
  currentAmountCents: number;
  gymdeskDraftCents: number | null;
  approvedAmountCents: number | null;
  /** GymDesk draft when present, otherwise the current plan amount. */
  beforeCents: number;
  beforeSource: 'gymdesk_draft' | 'current_amount';
  /** The approved amount. Null until one is stored. */
  afterCents: number | null;
  differs: boolean;
  approver: string | null;
  /** This preview never writes the plan or the membership amount. */
  appliedToMembership: false;
  pricesChanged: false;
};

export type Jan1Preview = {
  effectiveOn: typeof JAN1_EFFECTIVE_ON;
  lines: Jan1PreviewLine[];
  differCount: number;
  missingApprovedCount: number;
  appliedToMembership: false;
  pricesChanged: false;
};

function cents(value: unknown, code: string, label: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_CENTS) {
    throw new CrmError(400, code, `${label} must be a whole number of cents from 0 to ${MAX_CENTS}.`);
  }
  return n;
}

function optionalCents(value: unknown, code: string, label: string): number | null {
  if (value == null || value === '') return null;
  return cents(value, code, label);
}

/** Before/after preview. Pure: no database and no price write. */
export function previewJan1Amounts(lines: Jan1LineInput[]): Jan1Preview {
  const out: Jan1PreviewLine[] = lines.map(line => {
    const hasDraft = line.gymdeskDraftCents != null;
    const beforeCents = hasDraft ? line.gymdeskDraftCents! : line.currentAmountCents;
    const afterCents = line.approvedAmountCents;
    return {
      membershipId: line.membershipId,
      locationId: line.locationId,
      effectiveOn: JAN1_EFFECTIVE_ON,
      currentAmountCents: line.currentAmountCents,
      gymdeskDraftCents: line.gymdeskDraftCents,
      approvedAmountCents: afterCents,
      beforeCents,
      beforeSource: hasDraft ? 'gymdesk_draft' : 'current_amount',
      afterCents,
      differs: afterCents != null && afterCents !== beforeCents,
      approver: line.approver ?? null,
      appliedToMembership: false,
      pricesChanged: false,
    };
  });
  return {
    effectiveOn: JAN1_EFFECTIVE_ON,
    lines: out,
    differCount: out.filter(line => line.differs).length,
    missingApprovedCount: out.filter(line => line.approvedAmountCents == null).length,
    appliedToMembership: false,
    pricesChanged: false,
  };
}

function assertNoCard(body: unknown) {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  }
}

function assertNote(note: string | null) {
  if (note == null) return;
  if (note.length > 500) throw new CrmError(400, 'note_too_long', 'note must be at most 500 characters.');
  if (/tel:|sms:/i.test(note)) throw new CrmError(400, 'bad_note', 'note cannot contain a tel or sms link.');
}

type StoredMembership = {
  id: string;
  location_id: string;
  plan_amount_cents: number;
  gymdesk_draft_cents: number | null;
  approved_by: string | null;
};

const MEMBERSHIP_SELECT =
  `select m.id, m.location_id, p.amount_cents as plan_amount_cents,
          j.gymdesk_draft_cents, j.approved_by
   from memberships m
   join plans p on p.id = m.plan_id
   left join membership_jan1_amounts j
     on j.membership_id = m.id and j.effective_on = date '2027-01-01'
   where m.id = $1`;

async function loadMembership(pool: SqlPool, membershipId: string): Promise<StoredMembership | null> {
  const res = await pool.query(MEMBERSHIP_SELECT, [membershipId]);
  if (!res.rowCount) return null;
  const row = res.rows[0];
  return {
    id: String(row.id),
    location_id: String(row.location_id),
    plan_amount_cents: Number(row.plan_amount_cents),
    gymdesk_draft_cents: row.gymdesk_draft_cents == null ? null : Number(row.gymdesk_draft_cents),
    approved_by: row.approved_by == null ? null : String(row.approved_by),
  };
}

function requireFinanceLocation(actor: Actor | null, locationId: string) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(actor);
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
}

export function isJan1AmountPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing' || parts[2] !== 'jan1-amounts') return false;
  if (parts.length === 3 && (method === 'GET' || method === 'POST')) return true;
  if (parts.length === 4 && parts[3] === 'preview' && method === 'POST') return true;
  return false;
}

/** Preview caller-supplied lines. Writes nothing. */
export function previewJan1Body(actor: Actor | null, body: Record<string, unknown>) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(actor);
  assertNoCard(body);
  const raw = body.lines;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) {
    throw new CrmError(400, 'bad_lines', 'lines must be 1 to 200 preview rows.');
  }
  const lines: Jan1LineInput[] = raw.map(item => {
    const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    assertNoCard(row);
    const locationId = String(row.locationId ?? row.location_id ?? '').trim();
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    const membershipId = assertUuid(String(row.membershipId ?? row.membership_id ?? ''));
    return {
      membershipId,
      locationId,
      currentAmountCents: cents(row.currentAmountCents ?? row.current_amount_cents, 'bad_amount', 'currentAmountCents'),
      gymdeskDraftCents: optionalCents(row.gymdeskDraftCents ?? row.gymdesk_draft_cents, 'bad_amount', 'gymdeskDraftCents'),
      approvedAmountCents: optionalCents(row.approvedAmountCents ?? row.approved_amount_cents, 'bad_amount', 'approvedAmountCents'),
      approver: null,
    };
  });
  return { status: 200, body: previewJan1Amounts(lines) };
}

/**
 * Store the approved Jan 1 amount. The plan amount is read for the preview and
 * is not updated. GymDesk's draft is stored beside the approved amount.
 */
export async function saveJan1Amount(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(actor);
  assertNoCard(body);
  const locationId = String(body.locationId ?? body.location_id ?? '').trim();
  requireFinanceLocation(actor, locationId);
  const membershipId = assertUuid(String(body.membershipId ?? body.membership_id ?? ''));
  const amountCents = cents(body.amountCents ?? body.amount_cents, 'bad_amount', 'amountCents');
  const draftProvided = 'gymdeskDraftCents' in body || 'gymdesk_draft_cents' in body;
  const draftIn = draftProvided
    ? optionalCents(body.gymdeskDraftCents ?? body.gymdesk_draft_cents, 'bad_amount', 'gymdeskDraftCents')
    : undefined;
  const noteRaw = body.note == null ? null : String(body.note).trim();
  const note = noteRaw ? noteRaw : null;
  assertNote(note);

  let stored: StoredMembership | null;
  try {
    stored = await loadMembership(pool, membershipId);
  } catch (err) {
    rethrowDb(err);
  }
  if (!stored || stored.location_id !== locationId) {
    throw new CrmError(404, 'unknown_membership', 'That membership is not recognized at this school.');
  }
  const gymdeskDraftCents = draftIn === undefined ? stored.gymdesk_draft_cents : draftIn;
  try {
    await pool.query(
      `insert into membership_jan1_amounts
         (membership_id, location_id, amount_cents, gymdesk_draft_cents, effective_on, note, approved_by, approved_at)
       values ($1, $2, $3, $4, date '2027-01-01', $5, $6, now())
       on conflict (membership_id, effective_on) do update set
         location_id = excluded.location_id,
         amount_cents = excluded.amount_cents,
         gymdesk_draft_cents = excluded.gymdesk_draft_cents,
         note = excluded.note,
         approved_by = excluded.approved_by,
         approved_at = now(),
         updated_at = now()`,
      [membershipId, locationId, amountCents, gymdeskDraftCents, note, actor.email],
    );
  } catch (err) {
    rethrowDb(err);
  }
  const preview = previewJan1Amounts([{
    membershipId,
    locationId,
    currentAmountCents: stored.plan_amount_cents,
    gymdeskDraftCents,
    approvedAmountCents: amountCents,
    approver: actor.email,
  }]);
  return { status: 200, body: preview };
}

/** Stored preview for one school. Reads the plan amount and the approved amount. Writes nothing. */
export async function listJan1Amounts(pool: SqlPool, actor: Actor | null, locationId: string) {
  requireFinanceLocation(actor, locationId);
  let res;
  try {
    res = await pool.query(
      `select m.id as membership_id, m.location_id, p.amount_cents as plan_amount_cents,
              j.amount_cents as approved_amount_cents, j.gymdesk_draft_cents, j.approved_by
       from memberships m
       join plans p on p.id = m.plan_id
       left join membership_jan1_amounts j
         on j.membership_id = m.id and j.effective_on = date '2027-01-01'
       where m.location_id = $1
       order by m.id
       limit 500`,
      [locationId],
    );
  } catch (err) {
    rethrowDb(err);
  }
  const lines: Jan1LineInput[] = res.rows.map(row => ({
    membershipId: String(row.membership_id),
    locationId: String(row.location_id),
    currentAmountCents: Number(row.plan_amount_cents),
    gymdeskDraftCents: row.gymdesk_draft_cents == null ? null : Number(row.gymdesk_draft_cents),
    approvedAmountCents: row.approved_amount_cents == null ? null : Number(row.approved_amount_cents),
    approver: row.approved_by == null ? null : String(row.approved_by),
  }));
  return { status: 200, body: previewJan1Amounts(lines) };
}

export async function handleJan1Amounts(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}) {
  if (ctx.parts.length === 4 && ctx.parts[3] === 'preview') {
    return previewJan1Body(ctx.actor, ctx.body);
  }
  if (ctx.method === 'GET') {
    const locationId = ctx.search.get('locationId') || ctx.search.get('location') || '';
    return listJan1Amounts(ctx.pool, ctx.actor, locationId);
  }
  return saveJan1Amount(ctx.pool, ctx.actor, ctx.body);
}
