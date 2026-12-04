/**
 * Automated milestone Google-review asks + a reputation summary (review-automation backend).
 *
 * Two things the "Reviews & reputation" gap still needs on top of the staff-composed
 * review-request campaign shipped in review-requests.ts (#215):
 *
 *   1. AUTOMATED asks after a member MILESTONE — a first check-in, and a belt test /
 *      promotion — instead of a staffer composing a campaign by hand each time.
 *   2. A simple REPUTATION VIEW — how many members were asked / sent / clicked /
 *      reviewed over a window, per location.
 *
 * This is INTEGRATION, not a new send path. The ask itself is created through the SAME
 * review-request campaign path (`createReviewCampaign`, review-requests.ts): it resolves
 * the one member, builds the ask with THEIR location's Google review link, honors the
 * consent / hard-suppression store, and RECORDS a preview. This module adds only:
 *
 *   - a per-(location, milestone) CONFIG the admin manages (which milestones are on, the
 *     delay, the channel) — `review_milestone_config`. Ships DISABLED everywhere (dark),
 *     so no auto-ask fires until an admin turns one on, and that write is held behind
 *     `REVIEW_REQUESTS_ENABLED` exactly like setting a review link.
 *   - a provenance row per fired ask — `review_milestone_asks` — linking the milestone +
 *     the member + the scheduled time (milestone time + the configured delay) to the
 *     review-request campaign that recorded it.
 *   - `reputationSummary`, a read-only roll-up over `review_request_recipients` (the same
 *     rows the staff campaigns write), scoped to the actor's locations.
 *
 * GATING: nothing here sends while the feature is gated off, and nothing EVER charges.
 *   - Turning a milestone on is held behind `REVIEW_REQUESTS_ENABLED`; reads stay open.
 *   - A fired milestone ask RESOLVES + RECORDS a PREVIEW through the review-request path
 *     and SENDS/QUEUES NOTHING. A real send needs BOTH `REVIEW_REQUESTS_ENABLED` and
 *     `AUTOMATION_DELIVERY_ENABLED` on AND a send loop this build does not ship. This
 *     module imports no send client, so nothing can leave the Worker regardless.
 *
 * DB-free testable: every function takes a minimal `Sql`/`SqlPool`, so an in-memory query
 * mock stands in for Postgres (see test/review-automation.test.ts).
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { rethrowDb, isUuid } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { platformRoleOf, seesAllSchools } from './scope.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import {
  createReviewCampaign,
  reviewRequestsEnabled,
  reviewSendEnabled,
  type ReviewRequestsEnv,
  type ReviewChannel,
} from './review-requests.ts';

export type DispatchResult = { status: number; body: unknown };

// Reuse the review-requests env/gates — one flag family for the whole feature.
export type ReviewAutomationEnv = ReviewRequestsEnv;

// ---------------------------------------------------------------------------
// Milestones
// ---------------------------------------------------------------------------

/**
 * The milestones that can auto-fire a review ask. `first_checkin` = a member's first door
 * check-in; `belt_test` = a belt test / promotion. These are the two the owner named; a
 * new milestone is an additive catalog entry + a check-constraint value, not a rewrite.
 */
export const MILESTONES = [
  { key: 'first_checkin', label: 'After first check-in', defaultDelayHours: 24 },
  { key: 'belt_test', label: 'After belt test / promotion', defaultDelayHours: 48 },
] as const;

export type MilestoneKey = (typeof MILESTONES)[number]['key'];
const MILESTONE_KEYS: readonly string[] = MILESTONES.map(m => m.key);
const MILESTONE_BY_KEY = new Map(MILESTONES.map(m => [m.key, m]));

function isMilestoneKey(value: unknown): value is MilestoneKey {
  return typeof value === 'string' && MILESTONE_KEYS.includes(value);
}

const DELAY_MAX_HOURS = 8760; // one year — the config check-constraint's ceiling.

function assertMilestone(raw: unknown): MilestoneKey {
  if (!isMilestoneKey(raw)) {
    throw new CrmError(400, 'bad_milestone', `milestone must be one of ${MILESTONE_KEYS.join(', ')}.`);
  }
  return raw;
}

function assertKnownLocation(raw: unknown): string {
  const loc = String(raw ?? '').trim();
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  return loc;
}

const CHANNELS: readonly ReviewChannel[] = ['email', 'sms', 'in_app'];

function assertChannel(raw: unknown, fallback: ReviewChannel = 'in_app'): ReviewChannel {
  const c = String(raw ?? '').trim() || fallback;
  if (!(CHANNELS as readonly string[]).includes(c)) {
    throw new CrmError(400, 'bad_channel', `channel must be one of ${CHANNELS.join(', ')}.`);
  }
  return c as ReviewChannel;
}

function assertDelayHours(raw: unknown, fallback: number): number {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > DELAY_MAX_HOURS) {
    throw new CrmError(400, 'bad_delay', `delayHours must be a whole number of hours between 0 and ${DELAY_MAX_HOURS}.`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Access helpers
// ---------------------------------------------------------------------------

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

/** The locations a staff actor may read a reputation view for. */
function visibleLocations(actor: Actor): string[] {
  if (actor.role === 'admin' || seesAllSchools(platformRoleOf(actor))) return [...LOCATION_IDS];
  return actor.locationIds.filter(isLocationId);
}

// ---------------------------------------------------------------------------
// Milestone config (per location × milestone)
// ---------------------------------------------------------------------------

type ConfigRow = {
  location_id: string;
  milestone: string;
  enabled: boolean;
  delay_hours: number;
  channel: string;
  updated_by: string | null;
  updated_at: string | null;
};

function defaultConfig(location: string, milestone: MilestoneKey) {
  const def = MILESTONE_BY_KEY.get(milestone)!;
  return {
    locationId: location,
    milestone,
    label: def.label,
    enabled: false,
    delayHours: def.defaultDelayHours,
    channel: 'in_app' as ReviewChannel,
    updatedBy: null as string | null,
    updatedAt: null as string | null,
    configured: false,
  };
}

function configView(row: ConfigRow) {
  const def = MILESTONE_BY_KEY.get(row.milestone as MilestoneKey);
  return {
    locationId: String(row.location_id),
    milestone: String(row.milestone),
    label: def ? def.label : String(row.milestone),
    enabled: row.enabled === true,
    delayHours: Number(row.delay_hours ?? 0),
    channel: String(row.channel || 'in_app'),
    updatedBy: row.updated_by == null ? null : String(row.updated_by),
    updatedAt: row.updated_at ? String(row.updated_at) : null,
    configured: true,
  };
}

/**
 * List the per-(location, milestone) auto-ask config. Admin-only (it is HQ config).
 * Returns a row for EVERY canonical location × milestone, defaulting to disabled where no
 * row is stored yet, so the admin console shows the full grid. Reads work regardless of the
 * gate.
 */
export async function getMilestoneConfig(pool: Sql, actor: Actor | null): Promise<DispatchResult> {
  assertAdmin(actor);
  let rows: ConfigRow[] = [];
  try {
    rows = (await pool.query(
      `select location_id, milestone, enabled, delay_hours, channel, updated_by, updated_at
         from review_milestone_config`,
    )).rows as ConfigRow[];
  } catch (err) {
    rethrowDb(err);
  }
  const byKey = new Map(rows.map(r => [`${r.location_id}|${r.milestone}`, r]));
  const config: unknown[] = [];
  for (const loc of LOCATION_IDS) {
    for (const m of MILESTONES) {
      const row = byKey.get(`${loc}|${m.key}`);
      config.push(row ? configView(row) : defaultConfig(loc, m.key));
    }
  }
  return {
    status: 200,
    body: {
      config,
      milestones: MILESTONES.map(m => ({ key: m.key, label: m.label, defaultDelayHours: m.defaultDelayHours })),
      channels: CHANNELS,
      sent: false,
    },
  };
}

/**
 * Enable / disable a milestone's auto-ask for one school, and set its delay + channel.
 * Admin-only AND held behind `REVIEW_REQUESTS_ENABLED` — the config is dark until the
 * feature flag is on, so a milestone can never auto-fire in the shipped build. Stores no
 * address and no member data; it is config, not a send, and it never charges.
 */
export async function setMilestoneConfig(
  pool: Sql,
  env: ReviewAutomationEnv | undefined,
  input: { actor: Actor | null; locationId: unknown; milestone: unknown; enabled?: unknown; delayHours?: unknown; channel?: unknown },
): Promise<DispatchResult> {
  const actor = assertAdmin(input.actor);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Milestone config stores no payment data.');
  }
  if (!reviewRequestsEnabled(env)) {
    throw new CrmError(403, 'review_requests_disabled', 'Review requests are off. REVIEW_REQUESTS_ENABLED=1 is required to configure a milestone ask.');
  }
  const locationId = assertKnownLocation(input.locationId);
  const milestone = assertMilestone(input.milestone);
  const def = MILESTONE_BY_KEY.get(milestone)!;
  const enabled = input.enabled === true || input.enabled === 'true' || input.enabled === '1';
  const delayHours = assertDelayHours(input.delayHours, def.defaultDelayHours);
  const channel = assertChannel(input.channel, 'in_app');

  let row: ConfigRow | undefined;
  try {
    row = (await pool.query(
      `insert into review_milestone_config (location_id, milestone, enabled, delay_hours, channel, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict (location_id, milestone) do update
         set enabled = excluded.enabled, delay_hours = excluded.delay_hours, channel = excluded.channel,
             updated_by = excluded.updated_by, updated_at = now()
       returning location_id, milestone, enabled, delay_hours, channel, updated_by, updated_at`,
      [locationId, milestone, enabled, delayHours, channel, actor.email],
    )).rows[0] as ConfigRow;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { config: configView(row!), sent: false } };
}

// ---------------------------------------------------------------------------
// The milestone hook — auto-fire a review ask after a milestone
// ---------------------------------------------------------------------------

/**
 * A system actor the automation acts as when it creates the review-request campaign. It is
 * an admin (so the review-request resolver does not refuse the member on scope), with an
 * email-shaped identifier that is clearly not a person. It never signs a token or reaches a
 * route; it exists only to carry the member through `createReviewCampaign`.
 */
const SYSTEM_ACTOR_EMAIL = 'review-automation@system.lvlup';
function systemActor(): Actor {
  return {
    role: 'admin',
    email: SYSTEM_ACTOR_EMAIL,
    locationIds: [...LOCATION_IDS],
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 300,
  };
}

async function loadConfigRow(pool: Sql, locationId: string, milestone: MilestoneKey): Promise<ConfigRow | null> {
  let rows: ConfigRow[] = [];
  try {
    rows = (await pool.query(
      `select location_id, milestone, enabled, delay_hours, channel, updated_by, updated_at
         from review_milestone_config where location_id = $1 and milestone = $2`,
      [locationId, milestone],
    )).rows as ConfigRow[];
  } catch (err) {
    rethrowDb(err);
  }
  return rows[0] ?? null;
}

export type MilestoneEvent = {
  milestone: MilestoneKey;
  memberId: string;
  locationId: string;
  familyId?: string | null;
  /** The milestone time; the scheduled ask time is this + the configured delay. Defaults to now. */
  occurredAt?: string | Date | null;
};

/**
 * Fire the automated review ask for a member milestone. This is the hook the event sites
 * (door check-in / belt promotion) call — exported and DB-free so a follow-up can wire it
 * into those call sites (mirroring how review-requests left its click/review callback
 * unrouted). It:
 *   1. looks up the per-(location, milestone) config. If the milestone is OFF for that
 *      school (the default, and the only state while the feature ships dark), it records
 *      NOTHING and returns `recorded: false`.
 *   2. when the milestone is ON, creates a review-request campaign for that ONE member
 *      through `createReviewCampaign` — resolving the member, building the ask with THEIR
 *      location's Google review link, honoring consent / suppressions, and RECORDING a
 *      PREVIEW (the review-request path sends nothing).
 *   3. records a `review_milestone_asks` provenance row with the configured delay made
 *      concrete (`scheduled_for` = milestone time + delay) and a link to that campaign.
 *
 * It SENDS NOTHING and CHARGES NOTHING. `sent`/`charged` are always false.
 */
export async function fireMilestoneReviewAsk(
  pool: SqlPool,
  env: ReviewAutomationEnv | undefined,
  event: MilestoneEvent,
): Promise<DispatchResult> {
  const milestone = assertMilestone(event.milestone);
  const locationId = assertKnownLocation(event.locationId);
  const memberId = String(event.memberId ?? '').trim();
  if (!isUuid(memberId)) throw new CrmError(400, 'bad_id', 'A member uuid is required.');

  const gates = {
    reviewRequestsEnabled: reviewRequestsEnabled(env),
    sendEnabled: reviewSendEnabled(env), // false in this build ⇒ pure preview, nothing sent
  };

  const cfg = await loadConfigRow(pool, locationId, milestone);
  if (!cfg || cfg.enabled !== true) {
    // The milestone is off for this school — record nothing, fire nothing.
    return {
      status: 200,
      body: {
        recorded: false,
        reason: cfg ? 'milestone_disabled' : 'milestone_unconfigured',
        milestone, locationId, memberId,
        gates, sent: false as const, charged: false as const,
      },
    };
  }

  const channel = assertChannel(cfg.channel, 'in_app');
  const delayHours = Number(cfg.delay_hours ?? 0);
  const occurred = event.occurredAt ? new Date(event.occurredAt) : new Date();
  const base = Number.isNaN(occurred.getTime()) ? new Date() : occurred;
  const scheduledFor = new Date(base.getTime() + delayHours * 3600 * 1000).toISOString();

  // Reuse the review-request campaign path for the single member. It records a PREVIEW:
  // resolves the member (scoped by the system actor), builds the ask with the location's
  // review link, honors consent/suppressions, and sends nothing.
  const campaignRes = await createReviewCampaign(pool, env, {
    actor: systemActor(),
    audience: { memberIds: [memberId] },
    channel,
    message: null,
  });
  const campaignBody = campaignRes.body as {
    campaign?: { id?: string };
    counts?: { requested?: number; skipped?: number; skipReasons?: Record<string, number> };
  };
  const campaignId = campaignBody.campaign?.id ?? null;

  let askRow: Record<string, any> | undefined;
  try {
    askRow = (await pool.query(
      `insert into review_milestone_asks
         (milestone, member_id, location_id, channel, scheduled_for, campaign_id, created_by)
       values ($1, $2, $3, $4, $5::timestamptz, $6, $7)
       returning id, milestone, member_id, location_id, channel, scheduled_for, campaign_id, created_at`,
      [milestone, memberId, locationId, channel, scheduledFor, campaignId, SYSTEM_ACTOR_EMAIL],
    )).rows[0];
  } catch (err) {
    rethrowDb(err);
  }

  const requested = Number(campaignBody.counts?.requested ?? 0);
  return {
    status: 201,
    body: {
      recorded: true,
      ask: {
        id: askRow ? String(askRow.id) : null,
        milestone,
        memberId,
        locationId,
        channel,
        scheduledFor,
        delayHours,
        campaignId,
      },
      counts: {
        requested,
        skipped: Number(campaignBody.counts?.skipped ?? 0),
        skipReasons: campaignBody.counts?.skipReasons ?? {},
      },
      // A requested ask is a PENDING preview (nothing sent); a 0-requested ask was skipped
      // (e.g. no review link or a suppressed address) and is still recorded for the trail.
      pending: requested > 0,
      gates,
      dryRun: true as const,
      sent: false as const,
      queued: false as const,
      charged: false as const,
    },
  };
}

// ---------------------------------------------------------------------------
// Reputation summary (read-only)
// ---------------------------------------------------------------------------

type ReputationRow = {
  location_id: string | null;
  asked: number | string;
  sent: number | string;
  clicked: number | string;
  reviewed: number | string;
  skipped: number | string;
};

function toTime(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw new CrmError(400, 'bad_date', 'Use an ISO date/time for the window.');
  return d.toISOString();
}

/**
 * A simple reputation view: over an optional [from, to) window, per location, how many
 * review asks were ASKED / SENT / CLICKED / REVIEWED. It reads `review_request_recipients`
 * — the SAME rows every review ask (staff campaign or milestone) writes — so it is one
 * roll-up over the whole feature, not just the automated asks.
 *
 *   asked    = a recipient an ask was built for (requested | sent | clicked | reviewed)
 *   sent     = sent | clicked | reviewed
 *   clicked  = clicked | reviewed
 *   reviewed = reviewed
 *
 * Staff-scoped: the counts cover only the actor's visible locations (an admin / all-schools
 * role sees every school). A `locationId` filter must be inside that scope. Reads only;
 * records and sends nothing.
 */
export async function reputationSummary(
  pool: Sql,
  input: { actor: Actor | null; from?: unknown; to?: unknown; locationId?: unknown },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  let locations = visibleLocations(actor);

  const requested = input.locationId == null || String(input.locationId).trim() === ''
    ? null
    : assertKnownLocation(input.locationId);
  if (requested) {
    if (!canSeeLocation(actor, requested)) throw new CrmError(403, 'forbidden', 'That school is outside your scope.');
    locations = [requested];
  }

  const from = toTime(input.from);
  const to = toTime(input.to);

  const empty = { asked: 0, sent: 0, clicked: 0, reviewed: 0, skipped: 0 };
  if (locations.length === 0) {
    return {
      status: 200,
      body: { window: { from, to }, locations: [], totals: { ...empty }, sent: false },
    };
  }

  let rows: ReputationRow[] = [];
  try {
    rows = (await pool.query(
      `select location_id,
              count(*) filter (where status in ('requested','sent','clicked','reviewed')) as asked,
              count(*) filter (where status in ('sent','clicked','reviewed')) as sent,
              count(*) filter (where status in ('clicked','reviewed')) as clicked,
              count(*) filter (where status = 'reviewed') as reviewed,
              count(*) filter (where status = 'skipped') as skipped
         from review_request_recipients
        where location_id = any($1::text[])
          and ($2::timestamptz is null or created_at >= $2)
          and ($3::timestamptz is null or created_at < $3)
        group by location_id`,
      [locations, from, to],
    )).rows as ReputationRow[];
  } catch (err) {
    rethrowDb(err);
  }

  const byLoc = new Map(rows.map(r => [String(r.location_id), r]));
  const totals = { ...empty };
  const perLocation = locations.map(loc => {
    const r = byLoc.get(loc);
    const asked = Number(r?.asked ?? 0);
    const sent = Number(r?.sent ?? 0);
    const clicked = Number(r?.clicked ?? 0);
    const reviewed = Number(r?.reviewed ?? 0);
    const skipped = Number(r?.skipped ?? 0);
    totals.asked += asked; totals.sent += sent; totals.clicked += clicked;
    totals.reviewed += reviewed; totals.skipped += skipped;
    return {
      locationId: loc,
      asked, sent, clicked, reviewed, skipped,
      // Simple funnel rates (0 when nothing was asked), as whole-number percents.
      clickRate: asked > 0 ? Math.round((clicked / asked) * 100) : 0,
      reviewRate: asked > 0 ? Math.round((reviewed / asked) * 100) : 0,
    };
  });

  return {
    status: 200,
    body: {
      window: { from, to },
      locations: perLocation,
      totals: {
        ...totals,
        clickRate: totals.asked > 0 ? Math.round((totals.clicked / totals.asked) * 100) : 0,
        reviewRate: totals.asked > 0 ? Math.round((totals.reviewed / totals.asked) * 100) : 0,
      },
      sent: false,
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP dispatch
// ---------------------------------------------------------------------------

/**
 * Routes (staff/admin-scoped), siblings of the review-requests routes under /v1/reviews:
 *   GET  /v1/reviews/milestones   → getMilestoneConfig   (admin)
 *   PUT  /v1/reviews/milestones   → setMilestoneConfig   (admin, gated)
 *   GET  /v1/reviews/reputation   → reputationSummary    (staff; read-only)
 *
 * The automated-ask hook (`fireMilestoneReviewAsk`) is NOT routed here — it fires from the
 * milestone event sites, not a public endpoint (its wiring into door check-in / belt
 * promotion is a follow-up).
 */
export function isReviewAutomationPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'reviews') return false;
  if (parts[2] === 'milestones' && parts.length === 3) return method === 'GET' || method === 'PUT';
  if (parts[2] === 'reputation' && parts.length === 3) return method === 'GET';
  return false;
}

export async function handleReviewAutomation(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  query: URLSearchParams;
  pool: SqlPool;
  env?: ReviewAutomationEnv;
}): Promise<DispatchResult> {
  const { method, parts, actor, body, query, pool, env } = ctx;
  if (parts[2] === 'milestones' && parts.length === 3) {
    if (method === 'GET') return await getMilestoneConfig(pool, actor);
    return await setMilestoneConfig(pool, env, {
      actor,
      locationId: body.locationId,
      milestone: body.milestone,
      enabled: body.enabled,
      delayHours: body.delayHours ?? body.delay_hours,
      channel: body.channel,
    });
  }
  if (parts[2] === 'reputation' && parts.length === 3 && method === 'GET') {
    return await reputationSummary(pool, {
      actor,
      from: query.get('from'),
      to: query.get('to'),
      locationId: query.get('locationId') ?? query.get('location'),
    });
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
