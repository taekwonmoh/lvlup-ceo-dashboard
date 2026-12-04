/**
 * Plan-catalog admin — the WRITE side of the plan model conversion-enroll READS.
 *
 * conversion-enroll.ts (migration 066) gives a converting trial a picker over the
 * existing `plans` table: program -> frequency/access -> term -> [tier if 2x/week]
 * -> optional one-time team add-on, still exactly ONE tuition charge per student.
 * That flow only READS the catalog. This module is the owner's place to BUILD it:
 * create / edit / activate / deactivate the membership PLANS and the team /
 * membership ADD-ONS the picker draws from.
 *
 * THE MODEL (unchanged — this is the authoring side of the same taxonomy):
 *   - A membership plan = program + FREQUENCY (2x_week | unlimited) + TIER
 *     (none | adp | legacy | tiger_leaders) at ONE monthly rate (amount_cents).
 *       * 2x_week is the standard track and the ONLY one that may carry a tier.
 *       * unlimited deliberately excludes the ADP / Legacy specialty classes, so
 *         it can never carry a tier.
 *       * A tier is a RATE, not a second charge; and only the martial-arts track
 *         carries one (never Go Ninja, never Mini Tigers).
 *   - TERM is monthly or prepaid_12mo (12 months up front, -15%). amount_cents is
 *     always the MONTHLY rate; the prepaid lump is round(12 * rate * 0.85),
 *     overridable by an admin (prepaid_amount_cents). Shared with conversion-enroll
 *     via prepaidTwelveMonthCents so the two never drift.
 *   - TEAM add-ons (Competition / Demo / Fight) are a SEPARATE one-time per-season
 *     charge, never a second tuition rate. Any other extra is a membership add-on.
 *
 * NEVER CHARGES. Editing the catalog is a record operation only: no function here
 * submits a charge, calls a gateway, or schedules a draft. conversion-enroll stays
 * the only place a plan turns into a (gated, non-charging) billing INTENT.
 *
 * ACCESS + GATING:
 *   - READS (listPlans / listAddons) are staff-scoped: any signed-in staff/admin may
 *     list the catalog for the schools they can see (admins see every school).
 *   - WRITES (create / update / activate / delete) are ADMIN-ONLY and gated behind
 *     PLAN_CATALOG_WRITE_ENABLED (default '0'). While the flag is off every write
 *     returns a disabled result and persists NOTHING. A non-admin is refused (403)
 *     regardless of the flag.
 */
import { assertStaff, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { prepaidTwelveMonthCents } from './conversion-enroll.ts';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, type SqlPool } from './query.ts';

export type PlanCatalogEnv = { PLAN_CATALOG_WRITE_ENABLED?: string };

/** Catalog WRITES are on only for the exact string '1'. Reads never need the flag. */
export function planCatalogWriteEnabled(env: PlanCatalogEnv | undefined): boolean {
  return env?.PLAN_CATALOG_WRITE_ENABLED === '1';
}

type DispatchResult = { status: number; body: unknown };

/** The gated-off result: the write path is dark and nothing is persisted. */
function disabledResult(): DispatchResult {
  return {
    status: 503,
    body: { error: { code: 'plan_catalog_disabled', message: 'Plan-catalog editing is not enabled.' } },
  };
}

// ===========================================================================
// Taxonomy + validation.
// ===========================================================================

const PROGRAMS = new Set(['taekwondo', 'mini_tigers', 'tigers', 'leadership', 'goninja']);
const FREQUENCIES = new Set(['2x_week', 'unlimited']);
/** Tier codes stored on a plan; 'none' at the API means "no tier" (null column). */
const TIERS = new Set(['none', 'adp', 'legacy', 'tiger_leaders']);
const TERMS = new Set(['monthly', 'prepaid_12mo']);
/** The martial-arts track that may carry an ADP / Legacy / Tiger-Leaders tier. */
const TIER_PROGRAMS = new Set(['taekwondo', 'tigers', 'leadership']);
/** Plan recurring cadences the catalog creates on (conversion-enroll lists both). */
const CADENCES = new Set(['monthly', 'every_4_weeks']);

const ADDON_KINDS = new Set(['team', 'membership']);
const TEAM_KINDS = new Set(['competition', 'demo', 'fight']);

const PROGRAM_LABEL: Record<string, string> = {
  taekwondo: 'Taekwondo',
  mini_tigers: 'Mini Tigers',
  tigers: 'Tigers',
  leadership: 'Leadership',
  goninja: 'Go Ninja',
};

function cleanString(value: unknown, field: string, max = 120): string {
  const s = String(value ?? '').trim();
  if (!s) throw new CrmError(400, 'bad_field', `${field} is required.`);
  if (s.length > max) throw new CrmError(400, 'bad_field', `${field} is too long.`);
  return s;
}

function cleanCents(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new CrmError(400, 'bad_amount', `${field} must be a non-negative whole number of cents.`);
  if (n > 100000000) throw new CrmError(400, 'bad_amount', `${field} is too large.`);
  return n;
}

function assertLocation(value: unknown): string {
  const loc = String(value ?? '').trim();
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  return loc;
}

/** Enforce the model: a tier only on 2x_week, and only on the martial-arts track. */
function validateFrequencyTier(program: string, frequency: string, tierCode: string): void {
  if (!FREQUENCIES.has(frequency)) throw new CrmError(400, 'bad_frequency', 'frequency must be 2x_week or unlimited.');
  if (!TIERS.has(tierCode)) throw new CrmError(400, 'bad_tier', 'tier must be none, adp, legacy, or tiger_leaders.');
  if (tierCode === 'none') return;
  if (frequency === 'unlimited') {
    throw new CrmError(400, 'bad_tier', 'Unlimited has no ADP / Legacy access — a tier is only valid on the 2x_week track.');
  }
  if (!TIER_PROGRAMS.has(program)) {
    throw new CrmError(400, 'bad_tier', `A ${PROGRAM_LABEL[program] || program} plan cannot carry an ADP / Legacy / Tiger-Leaders tier.`);
  }
}

// ===========================================================================
// Access helpers.
// ===========================================================================

/** Any signed-in staff/admin may read; returns the actor. */
function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

/** Catalog writes are admin-only — a non-admin is refused regardless of the flag. */
function requireAdmin(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Only an admin can edit the plan catalog.');
  return actor;
}

/** Location scope for a staff reader: null (every school) for an admin, else their schools. */
function readScope(actor: Actor): string[] | null {
  return actor.role === 'admin' ? null : actor.locationIds.slice();
}

// ===========================================================================
// Views.
// ===========================================================================

type PlanRow = {
  id: string;
  location_id: string;
  name: string;
  program: string;
  amount_cents: number | string;
  interval: string;
  active: boolean;
  membership_frequency: string | null;
  tier: string | null;
  billing_term: string | null;
  prepaid_amount_cents: number | string | null;
  brand?: string | null;
};

function planView(row: PlanRow) {
  const monthlyCents = Number(row.amount_cents);
  const prepaidCents = row.prepaid_amount_cents == null ? null : Number(row.prepaid_amount_cents);
  return {
    planId: String(row.id),
    locationId: String(row.location_id),
    brand: row.brand ? String(row.brand) : null,
    name: String(row.name),
    program: String(row.program),
    programLabel: PROGRAM_LABEL[String(row.program)] || String(row.program),
    frequency: row.membership_frequency ? String(row.membership_frequency) : null,
    tier: row.tier ? String(row.tier) : null,
    term: row.billing_term ? String(row.billing_term) : null,
    monthlyCents,
    amountCents: monthlyCents,
    prepaidAmountCents: prepaidCents,
    interval: String(row.interval),
    active: row.active !== false,
  };
}

type AddonRow = {
  id: string;
  location_id: string;
  name: string;
  kind: string;
  team_kind: string | null;
  amount_cents: number | string;
  one_time: boolean;
  active: boolean;
  brand?: string | null;
};

function addonView(row: AddonRow) {
  return {
    addonId: String(row.id),
    locationId: String(row.location_id),
    brand: row.brand ? String(row.brand) : null,
    name: String(row.name),
    kind: String(row.kind),
    teamKind: row.team_kind ? String(row.team_kind) : null,
    amountCents: Number(row.amount_cents),
    oneTime: row.one_time !== false,
    active: row.active !== false,
  };
}

// ===========================================================================
// Plans — CRUD.
// ===========================================================================

function brandFilter(brand: string | undefined): string | null {
  const b = String(brand || '').trim().toLowerCase();
  if (!b) return null;
  if (b !== 'lvlup' && b !== 'goninja') throw new CrmError(400, 'bad_brand', 'brand must be lvlup or goninja.');
  return b;
}

/** GET /v1/plan-catalog/plans — staff-scoped list of membership plans. READ-ONLY. */
export async function listPlans(
  pool: SqlPool,
  actor: Actor | null,
  opts: { brand?: string; locationId?: string; activeOnly?: boolean } = {},
): Promise<DispatchResult> {
  const reader = requireStaff(actor);
  const brand = brandFilter(opts.brand);
  const locationId = String(opts.locationId || '').trim();
  if (locationId && !isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const scope = readScope(reader);
  const activeOnly = opts.activeOnly === true;

  const r = await pool.query(
    `select p.id, p.location_id, p.name, p.program, p.amount_cents, p.interval, p.active,
            p.membership_frequency, p.tier, p.billing_term, p.prepaid_amount_cents, l.brand
     from plans p
     join locations l on l.id = p.location_id
     where ($1::text is null or l.brand = $1::text)
       and ($2::text is null or p.location_id = $2::text)
       and ($3::text[] is null or p.location_id = any ($3::text[]))
       and ($4::boolean = false or p.active = true)
     order by l.brand, p.program, p.amount_cents, p.name`,
    [brand, locationId || null, scope, activeOnly],
  );
  const plans = (r.rows as PlanRow[]).map(planView);
  return {
    status: 200,
    body: {
      brand,
      locationId: locationId || null,
      plans,
      // The catalog authors ONE tuition rate per student; term is the offered choice.
      oneRatePerStudent: true,
      readOnly: true,
      writeEnabled: false,
      live: false,
    },
  };
}

/** Resolve the derived/overridden prepaid lump for a monthly rate. Never charged. */
function prepaidFor(term: string, monthlyCents: number, override: unknown): number | null {
  if (term !== 'prepaid_12mo') return null;
  if (override === undefined || override === null || override === '') return prepaidTwelveMonthCents(monthlyCents);
  return cleanCents(override, 'prepaidAmountCents');
}

export type CreatePlanInput = {
  locationId?: unknown;
  program?: unknown;
  frequency?: unknown;
  tier?: unknown;
  term?: unknown;
  cadence?: unknown;
  amountCents?: unknown;
  prepaidAmountCents?: unknown;
  name?: unknown;
  active?: unknown;
};

/** POST /v1/plan-catalog/plans — admin-only + gated. Creates a membership plan. */
export async function createPlan(
  pool: SqlPool,
  actor: Actor | null,
  input: CreatePlanInput,
  env: PlanCatalogEnv,
): Promise<DispatchResult> {
  requireAdmin(actor);
  if (!planCatalogWriteEnabled(env)) return disabledResult();

  const locationId = assertLocation(input.locationId);
  const program = cleanString(input.program, 'program', 40);
  if (!PROGRAMS.has(program)) throw new CrmError(400, 'bad_program', 'Unknown program.');
  const frequency = String(input.frequency ?? '').trim();
  const tierCode = String(input.tier ?? 'none').trim() || 'none';
  validateFrequencyTier(program, frequency, tierCode);

  const term = String(input.term ?? 'monthly').trim() || 'monthly';
  if (!TERMS.has(term)) throw new CrmError(400, 'bad_term', 'term must be monthly or prepaid_12mo.');
  const cadence = String(input.cadence ?? 'monthly').trim() || 'monthly';
  if (!CADENCES.has(cadence)) throw new CrmError(400, 'bad_cadence', 'cadence must be monthly or every_4_weeks.');

  const name = cleanString(input.name, 'name');
  const amountCents = cleanCents(input.amountCents, 'amountCents');
  const prepaidAmountCents = prepaidFor(term, amountCents, input.prepaidAmountCents);
  const active = input.active === undefined ? true : input.active !== false;
  const tier = tierCode === 'none' ? null : tierCode;

  let row: PlanRow;
  try {
    const r = await pool.query(
      `insert into plans
         (location_id, name, program, amount_cents, interval, active,
          membership_frequency, tier, billing_term, prepaid_amount_cents)
       values ($1, $2, $3::program_code, $4, $5::plan_interval, $6, $7, $8, $9, $10)
       returning id, location_id, name, program, amount_cents, interval, active,
                 membership_frequency, tier, billing_term, prepaid_amount_cents`,
      [locationId, name, program, amountCents, cadence, active, frequency, tier, term, prepaidAmountCents],
    );
    row = r.rows[0] as PlanRow;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 201, body: { plan: planView(row!), charged: false, live: false } };
}

async function loadPlan(pool: SqlPool, planId: string): Promise<PlanRow> {
  const id = assertUuid(planId);
  const r = await pool.query(
    `select id, location_id, name, program, amount_cents, interval, active,
            membership_frequency, tier, billing_term, prepaid_amount_cents
     from plans where id = $1`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Plan not found.');
  return r.rows[0] as PlanRow;
}

export type UpdatePlanInput = {
  name?: unknown;
  frequency?: unknown;
  tier?: unknown;
  term?: unknown;
  amountCents?: unknown;
  prepaidAmountCents?: unknown;
  active?: unknown;
};

/** PATCH /v1/plan-catalog/plans/:id — admin-only + gated. Edits a plan in place. */
export async function updatePlan(
  pool: SqlPool,
  actor: Actor | null,
  planId: string,
  input: UpdatePlanInput,
  env: PlanCatalogEnv,
): Promise<DispatchResult> {
  requireAdmin(actor);
  if (!planCatalogWriteEnabled(env)) return disabledResult();

  const existing = await loadPlan(pool, planId);
  // Merge the patch onto the current row, then re-validate the whole combination.
  const program = String(existing.program);
  const name = input.name === undefined ? String(existing.name) : cleanString(input.name, 'name');
  const amountCents = input.amountCents === undefined ? Number(existing.amount_cents) : cleanCents(input.amountCents, 'amountCents');
  const frequency = input.frequency === undefined
    ? (existing.membership_frequency ? String(existing.membership_frequency) : '')
    : String(input.frequency ?? '').trim();
  const tierCode = input.tier === undefined
    ? (existing.tier ? String(existing.tier) : 'none')
    : (String(input.tier ?? 'none').trim() || 'none');
  validateFrequencyTier(program, frequency, tierCode);
  const tier = tierCode === 'none' ? null : tierCode;

  const term = input.term === undefined
    ? (existing.billing_term ? String(existing.billing_term) : 'monthly')
    : (String(input.term ?? 'monthly').trim() || 'monthly');
  if (!TERMS.has(term)) throw new CrmError(400, 'bad_term', 'term must be monthly or prepaid_12mo.');

  // Recompute the prepaid lump unless an explicit override is supplied; a monthly
  // term clears it. Never charged.
  const prepaidAmountCents = input.prepaidAmountCents === undefined
    ? prepaidFor(term, amountCents, undefined)
    : prepaidFor(term, amountCents, input.prepaidAmountCents);

  const active = input.active === undefined ? existing.active !== false : input.active !== false;

  let row: PlanRow;
  try {
    const r = await pool.query(
      `update plans
         set name = $2, amount_cents = $3, membership_frequency = $4, tier = $5,
             billing_term = $6, prepaid_amount_cents = $7, active = $8
       where id = $1
       returning id, location_id, name, program, amount_cents, interval, active,
                 membership_frequency, tier, billing_term, prepaid_amount_cents`,
      [existing.id, name, amountCents, frequency || null, tier, term, prepaidAmountCents, active],
    );
    row = r.rows[0] as PlanRow;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { plan: planView(row!), charged: false, live: false } };
}

/** Activate / deactivate a plan. Admin-only + gated. */
export async function setPlanActive(
  pool: SqlPool,
  actor: Actor | null,
  planId: string,
  active: boolean,
  env: PlanCatalogEnv,
): Promise<DispatchResult> {
  requireAdmin(actor);
  if (!planCatalogWriteEnabled(env)) return disabledResult();
  const existing = await loadPlan(pool, planId);
  const r = await pool.query(
    `update plans set active = $2 where id = $1
     returning id, location_id, name, program, amount_cents, interval, active,
               membership_frequency, tier, billing_term, prepaid_amount_cents`,
    [existing.id, active === true],
  );
  return { status: 200, body: { plan: planView(r.rows[0] as PlanRow), charged: false, live: false } };
}

/**
 * DELETE /v1/plan-catalog/plans/:id — admin-only + gated. Hard-deletes a plan that
 * nothing references; a plan in use is refused (409) so history stays intact —
 * deactivate it instead.
 */
export async function deletePlan(
  pool: SqlPool,
  actor: Actor | null,
  planId: string,
  env: PlanCatalogEnv,
): Promise<DispatchResult> {
  requireAdmin(actor);
  if (!planCatalogWriteEnabled(env)) return disabledResult();
  const existing = await loadPlan(pool, planId);

  const m = await pool.query(`select count(*)::int as refs from memberships where plan_id = $1`, [existing.id]);
  const e = await pool.query(
    `select count(*)::int as refs from conversion_enrollments where plan_id = $1 or $1::text = any (team_addon_plan_ids)`,
    [existing.id],
  );
  const refs = Number((m.rows[0] as any)?.refs || 0) + Number((e.rows[0] as any)?.refs || 0);
  if (refs > 0) {
    throw new CrmError(409, 'plan_in_use', 'That plan is in use — deactivate it instead of deleting.');
  }
  await pool.query(`delete from plans where id = $1`, [existing.id]);
  return { status: 200, body: { planId: String(existing.id), deleted: true, charged: false, live: false } };
}

// ===========================================================================
// Add-ons — CRUD.
// ===========================================================================

/** GET /v1/plan-catalog/addons — staff-scoped list of team + membership add-ons. */
export async function listAddons(
  pool: SqlPool,
  actor: Actor | null,
  opts: { brand?: string; locationId?: string; activeOnly?: boolean } = {},
): Promise<DispatchResult> {
  const reader = requireStaff(actor);
  const brand = brandFilter(opts.brand);
  const locationId = String(opts.locationId || '').trim();
  if (locationId && !isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const scope = readScope(reader);
  const activeOnly = opts.activeOnly === true;

  const r = await pool.query(
    `select a.id, a.location_id, a.name, a.kind, a.team_kind, a.amount_cents, a.one_time, a.active, l.brand
     from membership_addons a
     join locations l on l.id = a.location_id
     where ($1::text is null or l.brand = $1::text)
       and ($2::text is null or a.location_id = $2::text)
       and ($3::text[] is null or a.location_id = any ($3::text[]))
       and ($4::boolean = false or a.active = true)
     order by l.brand, a.kind, a.name`,
    [brand, locationId || null, scope, activeOnly],
  );
  const addons = (r.rows as AddonRow[]).map(addonView);
  return {
    status: 200,
    body: {
      brand,
      locationId: locationId || null,
      addons,
      teamAddons: addons.filter(a => a.kind === 'team'),
      readOnly: true,
      writeEnabled: false,
      live: false,
    },
  };
}

export type CreateAddonInput = {
  locationId?: unknown;
  name?: unknown;
  kind?: unknown;
  teamKind?: unknown;
  amountCents?: unknown;
  oneTime?: unknown;
  active?: unknown;
};

/** Validate kind/teamKind/oneTime coherence and return the resolved triple. */
function resolveAddonShape(kind: string, teamKindRaw: unknown, oneTimeRaw: unknown): { teamKind: string | null; oneTime: boolean } {
  if (!ADDON_KINDS.has(kind)) throw new CrmError(400, 'bad_kind', 'kind must be team or membership.');
  if (kind === 'team') {
    const teamKind = String(teamKindRaw ?? '').trim().toLowerCase();
    if (!TEAM_KINDS.has(teamKind)) {
      throw new CrmError(400, 'bad_team_kind', 'A team add-on must be competition, demo, or fight.');
    }
    // A team add-on is a one-time per-season charge — recurring is not allowed.
    if (oneTimeRaw === false) throw new CrmError(400, 'bad_one_time', 'A team add-on is a one-time per-season charge.');
    return { teamKind, oneTime: true };
  }
  // membership add-on: no team, may be recurring (default one-time).
  if (teamKindRaw !== undefined && teamKindRaw !== null && String(teamKindRaw).trim() !== '') {
    throw new CrmError(400, 'bad_team_kind', 'teamKind applies only to a team add-on.');
  }
  return { teamKind: null, oneTime: oneTimeRaw === undefined ? true : oneTimeRaw !== false };
}

/** POST /v1/plan-catalog/addons — admin-only + gated. Creates an add-on. */
export async function createAddon(
  pool: SqlPool,
  actor: Actor | null,
  input: CreateAddonInput,
  env: PlanCatalogEnv,
): Promise<DispatchResult> {
  requireAdmin(actor);
  if (!planCatalogWriteEnabled(env)) return disabledResult();

  const locationId = assertLocation(input.locationId);
  const name = cleanString(input.name, 'name');
  const kind = String(input.kind ?? '').trim().toLowerCase();
  const { teamKind, oneTime } = resolveAddonShape(kind, input.teamKind, input.oneTime);
  const amountCents = cleanCents(input.amountCents, 'amountCents');
  const active = input.active === undefined ? true : input.active !== false;

  let row: AddonRow;
  try {
    const r = await pool.query(
      `insert into membership_addons (location_id, name, kind, team_kind, amount_cents, one_time, active)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning id, location_id, name, kind, team_kind, amount_cents, one_time, active`,
      [locationId, name, kind, teamKind, amountCents, oneTime, active],
    );
    row = r.rows[0] as AddonRow;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 201, body: { addon: addonView(row!), charged: false, live: false } };
}

async function loadAddon(pool: SqlPool, addonId: string): Promise<AddonRow> {
  const id = assertUuid(addonId);
  const r = await pool.query(
    `select id, location_id, name, kind, team_kind, amount_cents, one_time, active
     from membership_addons where id = $1`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Add-on not found.');
  return r.rows[0] as AddonRow;
}

export type UpdateAddonInput = {
  name?: unknown;
  teamKind?: unknown;
  amountCents?: unknown;
  oneTime?: unknown;
  active?: unknown;
};

/** PATCH /v1/plan-catalog/addons/:id — admin-only + gated. The kind is immutable. */
export async function updateAddon(
  pool: SqlPool,
  actor: Actor | null,
  addonId: string,
  input: UpdateAddonInput,
  env: PlanCatalogEnv,
): Promise<DispatchResult> {
  requireAdmin(actor);
  if (!planCatalogWriteEnabled(env)) return disabledResult();

  const existing = await loadAddon(pool, addonId);
  const kind = String(existing.kind);
  const name = input.name === undefined ? String(existing.name) : cleanString(input.name, 'name');
  const amountCents = input.amountCents === undefined ? Number(existing.amount_cents) : cleanCents(input.amountCents, 'amountCents');
  const teamKindRaw = input.teamKind === undefined ? existing.team_kind : input.teamKind;
  const oneTimeRaw = input.oneTime === undefined ? existing.one_time : input.oneTime;
  const { teamKind, oneTime } = resolveAddonShape(kind, teamKindRaw, oneTimeRaw);
  const active = input.active === undefined ? existing.active !== false : input.active !== false;

  let row: AddonRow;
  try {
    const r = await pool.query(
      `update membership_addons
         set name = $2, team_kind = $3, amount_cents = $4, one_time = $5, active = $6, updated_at = now()
       where id = $1
       returning id, location_id, name, kind, team_kind, amount_cents, one_time, active`,
      [existing.id, name, teamKind, amountCents, oneTime, active],
    );
    row = r.rows[0] as AddonRow;
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { addon: addonView(row!), charged: false, live: false } };
}

/** Activate / deactivate an add-on. Admin-only + gated. */
export async function setAddonActive(
  pool: SqlPool,
  actor: Actor | null,
  addonId: string,
  active: boolean,
  env: PlanCatalogEnv,
): Promise<DispatchResult> {
  requireAdmin(actor);
  if (!planCatalogWriteEnabled(env)) return disabledResult();
  const existing = await loadAddon(pool, addonId);
  const r = await pool.query(
    `update membership_addons set active = $2, updated_at = now() where id = $1
     returning id, location_id, name, kind, team_kind, amount_cents, one_time, active`,
    [existing.id, active === true],
  );
  return { status: 200, body: { addon: addonView(r.rows[0] as AddonRow), charged: false, live: false } };
}

// ===========================================================================
// Routes.
//   GET    /v1/plan-catalog/plans            — list plans (staff)
//   POST   /v1/plan-catalog/plans            — create plan (admin + gated)
//   PATCH  /v1/plan-catalog/plans/:id        — edit plan (admin + gated)
//   DELETE /v1/plan-catalog/plans/:id        — delete plan (admin + gated)
//   GET    /v1/plan-catalog/addons           — list add-ons (staff)
//   POST   /v1/plan-catalog/addons           — create add-on (admin + gated)
//   PATCH  /v1/plan-catalog/addons/:id       — edit add-on (admin + gated)
//   DELETE /v1/plan-catalog/addons/:id       — deactivate add-on (admin + gated)
// ===========================================================================

export function isPlanCatalogPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'plan-catalog') return false;
  const kind = parts[2];
  if (kind !== 'plans' && kind !== 'addons') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (parts.length === 4) return method === 'PATCH' || method === 'DELETE';
  return false;
}

export async function handlePlanCatalog(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PlanCatalogEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const kind = ctx.parts[2];
  const id = ctx.parts[3];
  const body = ctx.body || {};
  const listOpts = {
    brand: ctx.search.get('brand') || undefined,
    locationId: ctx.search.get('locationId') || ctx.search.get('location') || undefined,
    activeOnly: ctx.search.get('active') === 'true',
  };

  if (kind === 'plans') {
    if (ctx.method === 'GET') return listPlans(ctx.pool, ctx.actor, listOpts);
    if (ctx.method === 'POST') return createPlan(ctx.pool, ctx.actor, body as CreatePlanInput, ctx.env);
    if (ctx.method === 'PATCH') {
      // A patch of only { active } toggles activation; any other patch edits the plan.
      if (Object.keys(body).length === 1 && 'active' in body) {
        return setPlanActive(ctx.pool, ctx.actor, String(id), body.active !== false, ctx.env);
      }
      return updatePlan(ctx.pool, ctx.actor, String(id), body as UpdatePlanInput, ctx.env);
    }
    if (ctx.method === 'DELETE') return deletePlan(ctx.pool, ctx.actor, String(id), ctx.env);
  }

  if (kind === 'addons') {
    if (ctx.method === 'GET') return listAddons(ctx.pool, ctx.actor, listOpts);
    if (ctx.method === 'POST') return createAddon(ctx.pool, ctx.actor, body as CreateAddonInput, ctx.env);
    if (ctx.method === 'PATCH') {
      if (Object.keys(body).length === 1 && 'active' in body) {
        return setAddonActive(ctx.pool, ctx.actor, String(id), body.active !== false, ctx.env);
      }
      return updateAddon(ctx.pool, ctx.actor, String(id), body as UpdateAddonInput, ctx.env);
    }
    if (ctx.method === 'DELETE') {
      // Delete deactivates an add-on (reversible), keeping any enrollment history intact.
      return setAddonActive(ctx.pool, ctx.actor, String(id), false, ctx.env);
    }
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}
