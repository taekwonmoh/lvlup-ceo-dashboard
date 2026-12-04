/**
 * Google-review request campaigns (review-requests backend).
 *
 * The owner wants a STAFF-side way to push a prompt to SPECIFIC members, a saved GROUP,
 * or ALL members asking them to leave a GOOGLE review. This is mostly INTEGRATION — it
 * reuses the pieces that already exist rather than re-building them:
 *
 *   - RECIPIENTS: `resolveSelection` (bulk-actions.ts) turns a selection
 *       { memberIds[] | basketId | groupId | audienceQuery }
 *     into the SAME scoped member set the bulk-email picker resolves, and the `all`
 *     branch here unions `resolveRecipients` (audience.ts) over the actor's visible
 *     locations. Every path refuses a member outside the actor's locations.
 *   - CONSENT: the shared hard-suppression store (message-suppressions.ts) — an email
 *     already lives in `resolveRecipients`' willSend/suppressed split; an SMS number is
 *     checked with `isSuppressed(db, 'sms', ...)`. A suppressed recipient is never asked.
 *   - DELIVERY: there is NO live send path here (mirroring audience.ts `sendBroadcast`).
 *     A campaign RESOLVES the set, builds each member's ask with THEIR location's Google
 *     review link, and RECORDS the campaign + per-recipient rows as a PREVIEW. It
 *     SENDS/QUEUES NOTHING. A real send would need BOTH `REVIEW_REQUESTS_ENABLED` and
 *     `AUTOMATION_DELIVERY_ENABLED` on AND a send loop this build does not ship; this
 *     module imports no send client, so nothing can leave the Worker regardless.
 *
 * Nothing in this module charges a card, calls a gateway, or moves money.
 *
 * DB-free testable: every function takes a minimal `Sql`/`SqlPool`, so an in-memory
 * query mock stands in for Postgres (see test/review-requests.test.ts).
 */
import { randomUUID } from 'node:crypto';
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { rethrowDb, isUuid, withTx } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { platformRoleOf, seesAllSchools } from './scope.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import {
  resolveRecipients,
  brandForLocation,
  type ResolvedRecipients,
  type RecipientLine,
  type Brand,
} from './audience.ts';
import { resolveSelection, type Selection, type ResolvedSelection } from './bulk-actions.ts';
import { resolveRecipient } from './automation-run.ts';
import { isSuppressed } from './message-suppressions.ts';

export type DispatchResult = { status: number; body: unknown };

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

export type ReviewRequestsEnv = {
  REVIEW_REQUESTS_ENABLED?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
};

/** The feature write gate. OFF ⇒ a review link cannot be set (reads still work). */
export function reviewRequestsEnabled(env: ReviewRequestsEnv | undefined): boolean {
  return env?.REVIEW_REQUESTS_ENABLED === '1';
}

function deliveryEnabled(env: ReviewRequestsEnv | undefined): boolean {
  return env?.AUTOMATION_DELIVERY_ENABLED === '1';
}

/** A real send needs BOTH gates on. This build ships both off, so this is always false. */
export function reviewSendEnabled(env: ReviewRequestsEnv | undefined): boolean {
  return reviewRequestsEnabled(env) && deliveryEnabled(env);
}

// ---------------------------------------------------------------------------
// Review-link config (per-location Google review URL)
// ---------------------------------------------------------------------------

const URL_MAX = 2000;

function assertAdmin(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Admin only.');
  return actor;
}

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function assertReviewLinkUrl(raw: unknown): string {
  const url = String(raw ?? '').trim();
  if (!url) throw new CrmError(400, 'bad_url', 'Provide a Google review URL.');
  if (url.length > URL_MAX) throw new CrmError(400, 'bad_url', 'That URL is too long.');
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { throw new CrmError(400, 'bad_url', 'That is not a valid URL.'); }
  if (parsed.protocol !== 'https:') {
    throw new CrmError(400, 'bad_url', 'Use an https review link.');
  }
  return url;
}

function assertKnownLocation(raw: unknown): string {
  const loc = String(raw ?? '').trim();
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  return loc;
}

function publicLink(row: Record<string, any>) {
  return {
    locationId: String(row.location_id),
    url: row.url == null ? null : String(row.url),
    updatedBy: row.updated_by == null ? null : String(row.updated_by),
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

/**
 * List the per-location Google review links. Admin-only (links are HQ config). Returns a
 * row for EVERY canonical location, with `url: null` where none is configured yet, so the
 * admin console can show the gaps. Reads work regardless of the gate.
 */
export async function listReviewLinks(pool: Sql, actor: Actor | null): Promise<DispatchResult> {
  assertAdmin(actor);
  let rows: Record<string, any>[] = [];
  try {
    rows = (await pool.query(
      `select location_id, url, updated_by, updated_at from review_links`,
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  const byLoc = new Map(rows.map(r => [String(r.location_id), r]));
  const links = LOCATION_IDS.map(loc => {
    const row = byLoc.get(loc);
    return row ? publicLink(row) : { locationId: loc, url: null, updatedBy: null, updatedAt: null };
  });
  return { status: 200, body: { links, sent: false } };
}

/**
 * Set (upsert) the Google review URL for one location. Admin-only AND held behind
 * `REVIEW_REQUESTS_ENABLED` — a link is config, not a send, but it is still a gated write
 * so the feature ships dark. Stores a plain https URL; no address, no member data.
 */
export async function setReviewLink(
  pool: Sql,
  env: ReviewRequestsEnv | undefined,
  input: { actor: Actor | null; locationId: unknown; url: unknown },
): Promise<DispatchResult> {
  const actor = assertAdmin(input.actor);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A review link stores no payment data.');
  }
  if (!reviewRequestsEnabled(env)) {
    throw new CrmError(403, 'review_requests_disabled', 'Review requests are off. REVIEW_REQUESTS_ENABLED=1 is required to set a link.');
  }
  const locationId = assertKnownLocation(input.locationId);
  const url = assertReviewLinkUrl(input.url);
  let row: Record<string, any> | undefined;
  try {
    row = (await pool.query(
      `insert into review_links (location_id, url, updated_by, updated_at)
       values ($1, $2, $3, now())
       on conflict (location_id) do update
         set url = excluded.url, updated_by = excluded.updated_by, updated_at = now()
       returning location_id, url, updated_by, updated_at`,
      [locationId, url, actor.email],
    )).rows[0];
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { link: publicLink(row!), sent: false } };
}

/** Load the configured review links for a set of locations into a Map (missing ⇒ absent). */
async function reviewLinkMap(db: Sql, locations: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const clean = [...new Set(locations.filter(isLocationId))];
  if (clean.length === 0) return out;
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select location_id, url from review_links where location_id = any($1::text[])`,
      [clean],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  for (const r of rows) {
    if (r.url != null) out.set(String(r.location_id), String(r.url));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The ask text
// ---------------------------------------------------------------------------

const MESSAGE_MAX = 1000;
const DEFAULT_ASK: Record<Brand, string> = {
  lvlup: 'Thanks for training with LVLUP Martial Arts! If you have a moment, we\'d love a quick Google review:',
  goninja: 'Thanks for being part of Go Ninja! If you have a moment, we\'d love a quick Google review:',
};

function readMessage(raw: unknown): string | null {
  if (raw == null) return null;
  const msg = String(raw).trim();
  if (!msg) return null;
  if (msg.length > MESSAGE_MAX) throw new CrmError(400, 'bad_message', `Keep the message under ${MESSAGE_MAX} characters.`);
  return msg;
}

/** Build one recipient's ask: the custom (or per-brand default) lead-in + their link. */
function buildAsk(message: string | null, locationId: string, url: string): string {
  const lead = message ?? DEFAULT_ASK[brandForLocation(locationId)];
  return `${lead} ${url}`;
}

// ---------------------------------------------------------------------------
// Audience resolution (reusing the shared scoped resolver)
// ---------------------------------------------------------------------------

export type ReviewAudience = {
  memberIds?: unknown;
  basketId?: unknown;
  groupId?: unknown;
  audienceQuery?: unknown;
  all?: unknown;
};

export type ReviewAudienceKind = ResolvedSelection['kind'] | 'all';

type ResolvedReviewAudience = {
  kind: ReviewAudienceKind;
  memberIds: string[];
  /** Email willSend/suppressed lines (from the shared resolver). Empty for a pure
   *  non-email resolve, but populated whenever the resolver ran. */
  willSend: RecipientLine[];
  suppressed: RecipientLine[];
};

/** The locations this actor may target for an `all` send. */
function allScopeLocations(actor: Actor): string[] {
  if (seesAllSchools(platformRoleOf(actor))) return [...LOCATION_IDS];
  return actor.locationIds.filter(isLocationId);
}

function usesAll(audience: ReviewAudience): boolean {
  const v = audience.all;
  if (v === true) return true;
  if (typeof v === 'string') return v === '1' || v.toLowerCase() === 'true' || v.toLowerCase() === 'all';
  return false;
}

/**
 * Resolve a review audience to a scoped member set + the shared resolver's email lines.
 * `all` unions `resolveRecipients` over the actor's visible locations (active members);
 * every other kind delegates to `resolveSelection`, which is the bulk-email picker's own
 * scoped resolution. Exactly one kind may be given alongside `all`.
 */
async function resolveReviewAudience(
  pool: SqlPool,
  actor: Actor,
  audience: ReviewAudience,
): Promise<ResolvedReviewAudience> {
  if (findCardPayload(audience as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. An audience carries no payment data.');
  }
  const all = usesAll(audience);
  const hasSelection =
    (Array.isArray(audience.memberIds) && audience.memberIds.length > 0) ||
    (audience.basketId != null && String(audience.basketId).trim() !== '') ||
    (audience.groupId != null && String(audience.groupId).trim() !== '') ||
    audience.audienceQuery != null;

  if (all && hasSelection) {
    throw new CrmError(400, 'ambiguous_selection', 'Provide either `all` or one selection, not both.');
  }

  if (all) {
    const locations = allScopeLocations(actor);
    const seenMember = new Set<string>();
    const memberIds: string[] = [];
    const willSend: RecipientLine[] = [];
    const suppressed: RecipientLine[] = [];
    const seenAddr = new Set<string>();
    for (const location of locations) {
      const resolved = await resolveRecipients(pool, actor, { filter: { location, status: 'active' } });
      for (const id of resolved.memberIds) {
        if (!seenMember.has(id)) { seenMember.add(id); memberIds.push(id); }
      }
      // De-dupe addresses across the per-location unions, too (one ask per address).
      for (const line of resolved.willSend) {
        const key = line.email.trim().toLowerCase();
        if (!seenAddr.has(key)) { seenAddr.add(key); willSend.push(line); }
      }
      for (const line of resolved.suppressed) {
        const key = line.email.trim().toLowerCase();
        if (!seenAddr.has(key)) { seenAddr.add(key); suppressed.push(line); }
      }
    }
    return { kind: 'all', memberIds, willSend, suppressed };
  }

  const selection: Selection = {
    memberIds: audience.memberIds,
    basketId: audience.basketId,
    groupId: audience.groupId,
    audienceQuery: audience.audienceQuery,
  };
  const resolved = await resolveSelection(pool, actor, selection);
  const recipients: ResolvedRecipients | null = resolved.recipients;
  return {
    kind: resolved.kind,
    memberIds: resolved.memberIds,
    willSend: recipients?.willSend ?? [],
    suppressed: recipients?.suppressed ?? [],
  };
}

export type MemberInfo = { locationId: string; familyId: string | null };

/** member_id → { location, family } for a scoped set (ids already in scope via the resolver). */
async function memberInfoMap(db: Sql, ids: string[]): Promise<Map<string, MemberInfo>> {
  const out = new Map<string, MemberInfo>();
  const clean = [...new Set(ids)].filter(isUuid);
  if (clean.length === 0) return out;
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select id, location_id, family_id from members where id = any($1::uuid[])`,
      [clean],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  for (const r of rows) {
    out.set(String(r.id), {
      locationId: String(r.location_id),
      familyId: r.family_id == null ? null : String(r.family_id),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Campaign
// ---------------------------------------------------------------------------

export type ReviewChannel = 'email' | 'sms' | 'in_app';
const CHANNELS: readonly ReviewChannel[] = ['email', 'sms', 'in_app'];

export type RecipientPlan = {
  memberId: string | null;
  locationId: string | null;
  address: string | null;
  status: 'requested' | 'skipped';
  skipReason?: string;
  ask: string | null;
};

type CampaignPlan = {
  kind: ReviewAudienceKind;
  recipients: RecipientPlan[];
  resolvedMembers: number;
};

/** memberId → { willSend emails, suppressed emails } from the shared resolver's lines. */
function emailsByMember(resolved: ResolvedReviewAudience): Map<string, { willSend: string[]; suppressed: string[] }> {
  const map = new Map<string, { willSend: string[]; suppressed: string[] }>();
  const bump = (memberId: string | null, key: 'willSend' | 'suppressed', email: string) => {
    if (!memberId) return;
    const cur = map.get(memberId) ?? { willSend: [], suppressed: [] };
    cur[key].push(email);
    map.set(memberId, cur);
  };
  for (const line of resolved.willSend) bump(line.memberId, 'willSend', line.email);
  for (const line of resolved.suppressed) bump(line.memberId, 'suppressed', line.email);
  return map;
}

/**
 * Build the per-recipient plan for a channel — ONE row per resolved member (mirroring the
 * bulk-action dispatcher's per-member outcomes). A member whose location has no configured
 * review link is always skipped `no_review_link` — there is nothing to ask for. Then:
 *   - email: a member with a consent-clear address is `requested`; a member whose only
 *     address is hard-suppressed is `suppressed`; one with no deliverable address is
 *     `no_recipient`. (The willSend/suppressed split comes from the shared resolver, so a
 *     STOP/unsubscribe is honored identically to the bulk-email picker.)
 *   - sms channel: the member's phone is resolved payer-first (shared `resolveRecipient`)
 *     and checked against the SMS hard-suppression store; no phone ⇒ `no_recipient`.
 *   - in_app: every linked member is asked (no address, no suppression store).
 */
async function planRecipients(
  pool: Sql,
  channel: ReviewChannel,
  resolved: ResolvedReviewAudience,
  infoByMember: Map<string, MemberInfo>,
  links: Map<string, string>,
  message: string | null,
): Promise<RecipientPlan[]> {
  const out: RecipientPlan[] = [];
  const emailMap = channel === 'email' ? emailsByMember(resolved) : null;

  for (const memberId of resolved.memberIds) {
    const info = infoByMember.get(memberId) ?? null;
    const location = info?.locationId ?? null;
    const url = location ? (links.get(location) ?? null) : null;

    if (!location) {
      out.push({ memberId, locationId: null, address: null, status: 'skipped', skipReason: 'no_location', ask: null });
      continue;
    }
    if (!url) {
      out.push({ memberId, locationId: location, address: null, status: 'skipped', skipReason: 'no_review_link', ask: null });
      continue;
    }

    if (channel === 'email') {
      const addrs = emailMap!.get(memberId) ?? { willSend: [], suppressed: [] };
      if (addrs.willSend.length > 0) {
        out.push({ memberId, locationId: location, address: addrs.willSend[0], status: 'requested', ask: buildAsk(message, location, url) });
      } else if (addrs.suppressed.length > 0) {
        out.push({ memberId, locationId: location, address: addrs.suppressed[0], status: 'skipped', skipReason: 'suppressed', ask: null });
      } else {
        out.push({ memberId, locationId: location, address: null, status: 'skipped', skipReason: 'no_recipient', ask: null });
      }
      continue;
    }

    if (channel === 'sms') {
      let phone: string | null = null;
      try {
        phone = await resolveRecipient(
          pool, 'sms',
          { trigger: 'review_request', memberId, locationId: location, familyId: info?.familyId ?? null },
          info?.familyId ?? null,
        );
      } catch (err) {
        rethrowDb(err);
      }
      if (!phone) {
        out.push({ memberId, locationId: location, address: null, status: 'skipped', skipReason: 'no_recipient', ask: null });
      } else if (await isSuppressed(pool, 'sms', phone)) {
        out.push({ memberId, locationId: location, address: phone, status: 'skipped', skipReason: 'suppressed', ask: null });
      } else {
        out.push({ memberId, locationId: location, address: phone, status: 'requested', ask: buildAsk(message, location, url) });
      }
      continue;
    }

    // in_app — no address, no suppression store (an in-product prompt the member sees).
    out.push({ memberId, locationId: location, address: null, status: 'requested', ask: buildAsk(message, location, url) });
  }
  return out;
}

function rollUp(recipients: RecipientPlan[]) {
  let requested = 0, skipped = 0;
  const skipReasons: Record<string, number> = {};
  for (const r of recipients) {
    if (r.status === 'requested') requested += 1;
    else {
      skipped += 1;
      const reason = r.skipReason ?? 'skipped';
      skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
    }
  }
  return { requested, skipped, skipReasons };
}

/**
 * Create a review-request campaign. RESOLVES the scoped audience, builds each member's ask
 * with THEIR location's Google review link (honoring consent/suppressions), and RECORDS
 * the campaign + its per-recipient rows as a PREVIEW. It SENDS/QUEUES NOTHING: this build
 * has no live send path (a real send needs both gates on AND a send loop that is not
 * shipped here), so `sent`/`queued` are always false and `charged` is always false.
 * Staff-scoped; the resolver refuses any member outside the actor's locations.
 */
export async function createReviewCampaign(
  pool: SqlPool,
  env: ReviewRequestsEnv | undefined,
  input: { actor: Actor | null; audience: ReviewAudience; channel: unknown; message?: unknown },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A review request never charges.');
  }
  const channel = String(input.channel ?? '').trim() as ReviewChannel;
  if (!CHANNELS.includes(channel)) {
    throw new CrmError(400, 'bad_channel', `channel must be one of ${CHANNELS.join(', ')}.`);
  }
  const message = readMessage(input.message);
  const audience = (input.audience && typeof input.audience === 'object') ? input.audience : {};

  const resolved = await resolveReviewAudience(pool, actor, audience);
  const infoByMember = await memberInfoMap(pool, resolved.memberIds);
  const locations = [...new Set([...infoByMember.values()].map(i => i.locationId))];
  const links = await reviewLinkMap(pool, locations);

  const recipients = await planRecipients(pool, channel, resolved, infoByMember, links, message);
  const counts = rollUp(recipients);
  const sendOn = reviewSendEnabled(env); // false in this build ⇒ pure preview, nothing sent

  const audienceSnapshot = {
    kind: resolved.kind,
    members: resolved.memberIds.length,
    requested: counts.requested,
    skipped: counts.skipped,
  };

  let campaign: Record<string, any> | null = null;
  try {
    campaign = await withTx(pool, async client => {
      const ins = await client.query(
        `insert into review_requests
           (created_by, channel, audience_json, message, recipient_count, status, dry_run, delivery_enabled)
         values ($1, $2, $3::jsonb, $4, $5, 'previewed', true, $6)
         returning id, created_by, channel, audience_json, message, recipient_count,
                   status, dry_run, delivery_enabled, created_at, updated_at`,
        [actor.email, channel, JSON.stringify(audienceSnapshot), message, recipients.length, sendOn],
      );
      const created = ins.rows[0];
      for (const r of recipients) {
        await client.query(
          `insert into review_request_recipients
             (campaign_id, member_id, location_id, channel, ask, address, status, skip_reason, click_token)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [created.id, r.memberId, r.locationId, channel, r.ask, r.address,
            r.status, r.skipReason ?? null, r.status === 'requested' ? randomUUID() : null],
        );
      }
      return created;
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 201,
    body: {
      campaign: publicCampaign(campaign!),
      counts: {
        resolved: resolved.memberIds.length,
        recipients: recipients.length,
        requested: counts.requested,
        skipped: counts.skipped,
        skipReasons: counts.skipReasons,
      },
      sample: recipients.slice(0, 25).map(publicPlan),
      gates: {
        reviewRequestsEnabled: reviewRequestsEnabled(env),
        deliveryEnabled: deliveryEnabled(env),
        sendEnabled: sendOn,
      },
      dryRun: true as const,
      sent: false as const,
      queued: false as const,
      charged: false as const,
    },
  };
}

function publicPlan(r: RecipientPlan) {
  return {
    memberId: r.memberId,
    locationId: r.locationId,
    status: r.status,
    skipReason: r.skipReason ?? null,
    ask: r.ask,
    address: r.address,
  };
}

function publicCampaign(row: Record<string, any>) {
  return {
    id: String(row.id),
    createdBy: row.created_by == null ? null : String(row.created_by),
    channel: String(row.channel),
    audience: row.audience_json ?? {},
    message: row.message == null ? null : String(row.message),
    recipientCount: Number(row.recipient_count ?? 0),
    status: String(row.status),
    dryRun: row.dry_run !== false,
    deliveryEnabled: row.delivery_enabled === true,
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

// ---------------------------------------------------------------------------
// Campaign status
// ---------------------------------------------------------------------------

function publicRecipient(row: Record<string, any>) {
  return {
    id: String(row.id),
    memberId: row.member_id == null ? null : String(row.member_id),
    locationId: row.location_id == null ? null : String(row.location_id),
    channel: String(row.channel),
    status: String(row.status),
    skipReason: row.skip_reason == null ? null : String(row.skip_reason),
    ask: row.ask == null ? null : String(row.ask),
    address: row.address == null ? null : String(row.address),
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

/**
 * One campaign with its per-recipient statuses (requested / skipped / sent / clicked /
 * reviewed) and a roll-up. Staff-scoped: a staffer reads a campaign they created; an
 * admin reads any. Reads only; records and sends nothing.
 */
export async function campaignStatus(
  pool: Sql,
  input: { actor: Actor | null; id: string },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  if (!isUuid(input.id)) throw new CrmError(400, 'bad_id', 'Use a uuid.');
  let campaign: Record<string, any> | undefined;
  let recipients: Record<string, any>[] = [];
  try {
    campaign = (await pool.query(
      `select id, created_by, channel, audience_json, message, recipient_count,
              status, dry_run, delivery_enabled, created_at, updated_at
         from review_requests where id = $1`,
      [input.id],
    )).rows[0];
    if (!campaign) throw new CrmError(404, 'not_found', 'Not found.');
    if (actor.role !== 'admin' && String(campaign.created_by) !== actor.email) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    recipients = (await pool.query(
      `select id, member_id, location_id, channel, ask, address, status, skip_reason,
              created_at, updated_at
         from review_request_recipients where campaign_id = $1
        order by created_at, id`,
      [input.id],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }

  const byStatus: Record<string, number> = {};
  for (const r of recipients) {
    const s = String(r.status);
    byStatus[s] = (byStatus[s] ?? 0) + 1;
  }

  return {
    status: 200,
    body: {
      campaign: publicCampaign(campaign!),
      recipients: recipients.map(publicRecipient),
      counts: { total: recipients.length, byStatus },
      sent: false,
    },
  };
}

/**
 * The optional click/review callback: mark a recipient (by its opaque `click_token`)
 * 'clicked' or 'reviewed'. This is how a follow-up redirect link records that a member
 * acted, without exposing the member id. It records a status only — it sends nothing and
 * charges nothing. Returns whether a recipient matched the token.
 *
 * Not wired to a public route in this build (the redirect endpoint is a follow-up); it is
 * exported so that endpoint — and the tests — can drive it.
 */
export async function recordReviewEvent(
  pool: Sql,
  input: { token: unknown; event: 'clicked' | 'reviewed' },
): Promise<DispatchResult> {
  const token = String(input.token ?? '').trim();
  const event = input.event;
  if (!token) throw new CrmError(400, 'bad_token', 'A tracking token is required.');
  if (event !== 'clicked' && event !== 'reviewed') {
    throw new CrmError(400, 'bad_event', 'event must be clicked or reviewed.');
  }
  let rowCount = 0;
  try {
    // Only advance a recipient that was actually requested/clicked — never a skipped one,
    // and never backwards from 'reviewed' to 'clicked'.
    const allowedFrom = event === 'reviewed'
      ? ['requested', 'sent', 'clicked']
      : ['requested', 'sent'];
    const res = await pool.query(
      `update review_request_recipients
          set status = $2, updated_at = now()
        where click_token = $1 and status = any($3::text[])`,
      [token, event, allowedFrom],
    );
    rowCount = res.rowCount ?? 0;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { matched: rowCount > 0, event, sent: false } };
}

// ---------------------------------------------------------------------------
// HTTP dispatch
// ---------------------------------------------------------------------------

/**
 * Routes (staff/admin-scoped):
 *   GET  /v1/reviews/links            → listReviewLinks   (admin)
 *   PUT  /v1/reviews/links            → setReviewLink     (admin, gated)
 *   POST /v1/reviews/campaigns        → createReviewCampaign (staff; preview, no send)
 *   GET  /v1/reviews/campaigns/:id    → campaignStatus    (staff/admin)
 */
export function isReviewRequestsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'reviews') return false;
  if (parts[2] === 'links' && parts.length === 3) return method === 'GET' || method === 'PUT';
  if (parts[2] === 'campaigns' && parts.length === 3) return method === 'POST';
  if (parts[2] === 'campaigns' && parts.length === 4) return method === 'GET';
  return false;
}

export async function handleReviewRequests(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env?: ReviewRequestsEnv;
}): Promise<DispatchResult> {
  const { method, parts, actor, body, pool, env } = ctx;
  if (parts[2] === 'links' && parts.length === 3) {
    if (method === 'GET') return await listReviewLinks(pool, actor);
    return await setReviewLink(pool, env, { actor, locationId: body.locationId, url: body.url });
  }
  if (parts[2] === 'campaigns' && parts.length === 3 && method === 'POST') {
    const audience = (body.audience && typeof body.audience === 'object')
      ? body.audience as ReviewAudience
      : { memberIds: body.memberIds, basketId: body.basketId, groupId: body.groupId, audienceQuery: body.audienceQuery, all: body.all };
    return await createReviewCampaign(pool, env, {
      actor,
      audience,
      channel: body.channel,
      message: body.message,
    });
  }
  if (parts[2] === 'campaigns' && parts.length === 4 && method === 'GET') {
    return await campaignStatus(pool, { actor, id: parts[3] });
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
