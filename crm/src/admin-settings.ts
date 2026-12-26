/**
 * Admin / Settings — the in-CRM place the owner manages, without a developer:
 *   1. STAFF ACCESS & ROLES — who may sign in, their dash tier + scope, their home
 *      school and school scope; add / edit / deactivate.
 *   2. LOCATIONS — the canonical six (display name, brand, active). A school's name
 *      and active flag are editable; its id is NOT — a non-canonical school can
 *      never be invented.
 *   3. PROGRAMS — the program / tier / team taxonomy, surfaced for management and
 *      LINKED to the plan catalog (migration 069 / plan-catalog.ts) where the
 *      actual pricing lives. This area never duplicates the pricing model.
 *
 * This is the CRM equivalent of the old dashboard's "Team Access". It does NOT
 * fork the staff / role / scope model: it reads and writes the existing
 * staff_users + staff_location_grants + locations tables (migration 001, extended
 * additively by migration 074 with locations.active and staff_users.home_location_id).
 *
 * ACCESS + GATING:
 *   - Every endpoint here is ADMIN-ONLY. A non-admin is refused 403 — reads
 *     included (the settings area is the owner's console, not a staff surface).
 *   - WRITES (create / edit / deactivate staff, edit a location) are additionally
 *     gated behind ADMIN_SETTINGS_WRITE_ENABLED (default '0'). While the flag is
 *     off every write returns a disabled result and persists NOTHING.
 *
 * NEVER CHARGES. Editing staff access, a school's name / active flag, or reading
 * the program taxonomy is a record operation only: no function here submits a
 * charge, calls a gateway, or schedules a draft. firebase_role is always kept to
 * 'admin' or 'staff' (never a dashboard tier), mirroring the members-site rules so
 * a dashboard edit can't break them.
 *
 * BOOKINGS, MEMBERSHIP, ATTENDANCE, BILLING, LEADS, SHOP, and EMAIL
 * (gymdesk-policy) are the same admin console, per school. GET returns the
 * Waunakee GymDesk sample. PATCH is behind the same write flag. Even when the
 * flag is on, those patches are not stored: there is no table, and the handlers
 * never touch the pool. Billing controls stay off. Class-template cutoffs stay
 * at 120 minutes. Delivery and charges stay off.
 */
import { assertStaff, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import {
  ACCESS_KEYS,
  ACCESS_LABELS,
  MONEY_KEYS,
  MONEY_SCHOOLS_SQL,
  PRESET_IDS,
  PRESET_LABELS,
  accessFromStored,
  accessFromUnknown,
  canEditSettings,
  dashRoleForPreset,
  firebaseRoleForPreset,
  inferPreset,
  isAccessPreset,
  isOwnerActor,
  isOwnerWide,
  presetAccess,
  staffAccessLookupEnabled,
  type AccessPreset,
  type StaffAccessMap,
} from './staff-access.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { CrmError } from './errors.ts';
import {
  applyAttendancePatch,
  applyBillingPatch,
  applyBookingPatch,
  applyEmailPatch,
  applyLeadPatch,
  applyMembershipPatch,
  applyShopPatch,
  attendanceSettings,
  billingSettings,
  bookingSettings,
  emailSettings,
  isGymLocationId,
  leadSettings,
  membershipSettings,
  shopSettings,
} from './gymdesk-policy.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { categoryTaxableDefault } from './tax.ts';

export type AdminSettingsEnv = { ADMIN_SETTINGS_WRITE_ENABLED?: string; STAFF_ACCESS_LOOKUP_ENABLED?: string };

/** Admin-settings WRITES are on only for the exact string '1'. */
export function adminSettingsWriteEnabled(env: AdminSettingsEnv | undefined): boolean {
  return env?.ADMIN_SETTINGS_WRITE_ENABLED === '1';
}

type DispatchResult = { status: number; body: unknown };

/** The gated-off result: the write path is dark and nothing is persisted. */
function disabledResult(): DispatchResult {
  return {
    status: 503,
    body: { error: { code: 'admin_settings_disabled', message: 'Admin settings editing is not enabled.' } },
  };
}

// ===========================================================================
// Taxonomy + validation.
// ===========================================================================

/** firebase_role mirrors staff.role: only admin or staff. Never a dashboard tier. */
const FIREBASE_ROLES = new Set(['admin', 'staff']);
/** Dashboard tiers (staff_tier enum, migration 001). */
const DASH_ROLES = new Set(['admin', 'lead', 'ops', 'frontdesk']);

const DASH_ROLE_LABEL: Record<string, string> = {
  admin: 'Admin',
  lead: 'School Lead',
  ops: 'Ops',
  frontdesk: 'Front Desk',
};

/**
 * The fixed program taxonomy: 3 primary programs, the tiers that change the
 * single tuition RATE on the 2x_week track, and the one-time per-season team
 * add-ons. Pricing / active for a concrete plan lives in the PLAN CATALOG — this
 * is only the shape, surfaced for management and linked there.
 */
const PROGRAM_TAXONOMY = {
  primary: [
    { code: 'taekwondo', label: 'Taekwondo', tierable: true },
    { code: 'mini_tigers', label: 'Mini Tigers', tierable: false },
    { code: 'tigers', label: 'Tigers', tierable: true },
    { code: 'leadership', label: 'ADP', tierable: true },
    { code: 'goninja', label: 'Go Ninja', tierable: false },
  ],
  // A tier is a RATE, not a second charge, and only on the 2x_week martial-arts track.
  tiers: [
    { code: 'adp', label: 'ADP' },
    { code: 'legacy', label: 'Legacy' },
    { code: 'tiger_leaders', label: 'Tiger Leaders' },
  ],
  // Teams are a SEPARATE one-time per-season add-on, never a tuition rate.
  teams: [
    { code: 'competition', label: 'Competition' },
    { code: 'demo', label: 'Demo' },
    { code: 'fight', label: 'Fight' },
  ],
} as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanEmail(value: unknown): string {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) throw new CrmError(400, 'bad_field', 'email is required.');
  if (s.length > 200 || !EMAIL_RE.test(s)) throw new CrmError(400, 'bad_email', 'Enter a valid email.');
  return s;
}

function cleanName(value: unknown, required: boolean): string | null {
  const s = String(value ?? '').trim();
  if (!s) {
    if (required) throw new CrmError(400, 'bad_field', 'name is required.');
    return null;
  }
  if (s.length > 120) throw new CrmError(400, 'bad_field', 'name is too long.');
  return s;
}

function cleanFirebaseRole(value: unknown, fallback = 'staff'): string {
  const s = String(value ?? '').trim().toLowerCase() || fallback;
  if (!FIREBASE_ROLES.has(s)) throw new CrmError(400, 'bad_role', 'role must be admin or staff.');
  return s;
}

function cleanDashRole(value: unknown, fallback = 'frontdesk'): string {
  const s = String(value ?? '').trim().toLowerCase() || fallback;
  if (!DASH_ROLES.has(s)) throw new CrmError(400, 'bad_dash_role', 'dashRole must be admin, lead, ops, or frontdesk.');
  return s;
}

/** Parse a school-scope list; every entry must be one of the canonical six. */
function cleanSchools(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new CrmError(400, 'bad_schools', 'schools must be a list of school ids.');
  const out: string[] = [];
  for (const raw of value) {
    const id = String(raw ?? '').trim();
    if (!isLocationId(id)) throw new CrmError(400, 'bad_location', 'Unknown school in scope.');
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Home school: null, or one of the canonical six (and, if scope given, inside it). */
function cleanHomeSchool(value: unknown, schools: string[]): string | null {
  if (value == null || value === '') return null;
  const id = String(value).trim();
  if (!isLocationId(id)) throw new CrmError(400, 'bad_location', 'Unknown home school.');
  if (schools.length && !schools.includes(id)) {
    throw new CrmError(400, 'home_out_of_scope', 'The home school must be one of the login’s schools.');
  }
  return id;
}

// ===========================================================================
// Access helpers.
// ===========================================================================

/** The settings console needs the settings right — reads included. */
function requireAdmin(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!canEditSettings(actor)) throw new CrmError(403, 'forbidden', 'Settings access required.');
  return actor;
}

// ===========================================================================
// Staff — views + CRUD.
// ===========================================================================

type StaffRow = {
  id: string;
  email: string;
  name: string | null;
  firebase_role: string;
  dash_role: string;
  can_finance: boolean;
  active: boolean;
  home_location_id: string | null;
  schools?: string[] | null;
  /** The schools above where the money side is on (migration 190). */
  money_schools?: string[] | null;
  access_preset?: string | null;
  access_revenue?: boolean | null;
  access_billing?: boolean | null;
  access_payroll?: boolean | null;
  access_reports?: boolean | null;
  access_pos?: boolean | null;
  access_events?: boolean | null;
  access_messaging?: boolean | null;
  access_settings?: boolean | null;
};

function staffView(row: StaffRow) {
  const schools = Array.isArray(row.schools) ? row.schools.filter(Boolean).map(String) : [];
  const stored = accessFromStored(row);
  return {
    staffId: String(row.id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    firebaseRole: String(row.firebase_role),
    dashRole: String(row.dash_role),
    dashRoleLabel: DASH_ROLE_LABEL[String(row.dash_role)] || String(row.dash_role),
    canFinance: row.can_finance === true || stored.access.revenue === true,
    active: row.active !== false,
    homeSchool: row.home_location_id ? String(row.home_location_id) : null,
    schools,
    moneySchools: moneySchoolsOf(row),
    preset: stored.preset,
    presetLabel: stored.preset ? PRESET_LABELS[stored.preset] : null,
    access: stored.access,
  };
}

function presetMenu() {
  return PRESET_IDS.map(code => ({ code, label: PRESET_LABELS[code], access: presetAccess(code) }));
}

function accessMenu() {
  return ACCESS_KEYS.map(code => ({ code, label: ACCESS_LABELS[code].label, note: ACCESS_LABELS[code].note }));
}

/** The columns + grant aggregate every staff read returns. */
const STAFF_SELECT =
  `select s.id, s.email, s.name, s.firebase_role, s.dash_role, s.can_finance, s.active,
          s.home_location_id, s.access_preset,
          s.access_revenue, s.access_billing, s.access_payroll, s.access_reports,
          s.access_pos, s.access_events, s.access_messaging, s.access_settings,
          coalesce(array_agg(g.location_id) filter (where g.location_id is not null), '{}') as schools,
          ${MONEY_SCHOOLS_SQL} as money_schools
   from staff_users s
   left join staff_location_grants g on g.staff_id = s.id`;

/** GET /v1/admin/staff — admin-only list of staff logins + their switches. */
export async function listStaff(pool: SqlPool, actor: Actor | null, env?: AdminSettingsEnv): Promise<DispatchResult> {
  const staff = requireAdmin(actor);
  const writeEnabled = adminSettingsWriteEnabled(env);
  const r = await pool.query(
    `${STAFF_SELECT}
     group by s.id
     order by s.active desc, lower(s.email)`,
  );
  return {
    status: 200,
    body: {
      staff: (r.rows as StaffRow[])
        .filter(row => isOwnerActor(staff) || (!isOwnerLogin(row) && schoolsOf(row).some(id => canSeeLocation(staff, id))))
        .map(row => ({ ...staffView(row), canEdit: writeEnabled && !staffEditBlock(staff, row) })),
      dashRoles: Array.from(DASH_ROLES).map(code => ({ code, label: DASH_ROLE_LABEL[code] })),
      presets: presetMenu(),
      accessKeys: accessMenu(),
      schools: LOCATION_IDS.filter(id => canSeeLocation(staff, id)),
      canGrant: isOwnerActor(staff) ? ACCESS_KEYS.slice() : ACCESS_KEYS.filter(key => staff.access?.[key] === true),
      /** Where this login may turn payments on for somebody. */
      moneySchools: LOCATION_IDS.filter(id => moneyReaches(staff, id)),
      canAddOwner: isOwnerActor(staff),
      readOnly: !writeEnabled,
      writeEnabled,
      // Off, the Worker never reads this list: the claim on the person's sign-in decides.
      switchesEnforced: staffAccessLookupEnabled(env),
      live: false,
    },
  };
}

function schoolsOf(row: StaffRow): string[] {
  return Array.isArray(row.schools) ? row.schools.filter(Boolean).map(String) : [];
}

function moneySchoolsOf(row: StaffRow): string[] {
  const schools = schoolsOf(row);
  return Array.isArray(row.money_schools) ? schools.filter(id => row.money_schools!.map(String).includes(id)) : schools;
}

/** Owner in either column. Only an owner may change one of these. */
function isOwnerLogin(row: StaffRow): boolean {
  return row.firebase_role === 'admin' || row.dash_role === 'admin' || accessFromStored(row).preset === 'owner';
}

/** An owner who can open Settings for every school. The CRM always keeps one. */
function runsEverySchool(row: StaffRow): boolean {
  const { preset, access } = accessFromStored(row);
  return row.active !== false && access.settings
    && isOwnerWide({ preset, firebaseRole: row.firebase_role, schools: schoolsOf(row) });
}

/**
 * Why this login may not have, or be given, that row. Null when it may. An owner may
 * do anything; everyone else stays inside their own switches and schools.
 */
function staffEditBlock(actor: Actor, row: StaffRow): CrmError | null {
  if (isOwnerActor(actor)) return null;
  if (isOwnerLogin(row)) return new CrmError(403, 'owner_only', 'Only an owner can add or change an owner.');
  const access = accessFromStored(row).access;
  const extra = ACCESS_KEYS.find(key => access[key] && actor.access?.[key] !== true);
  if (extra) return new CrmError(403, 'more_access', `${ACCESS_LABELS[extra].label} is not on your own login, so you cannot give it or change someone who has it.`);
  const schools = schoolsOf(row);
  if (!schools.length) return new CrmError(403, 'school_required', 'Pick at least one of your schools for this person.');
  if (schools.some(id => !canSeeLocation(actor, id))) return new CrmError(403, 'other_school', 'This person works at a school that is not on your login.');
  if (MONEY_KEYS.some(key => access[key]) && moneySchoolsOf(row).some(id => !moneyReaches(actor, id))) {
    return new CrmError(403, 'more_access', 'Payments at one of these schools are not on your own login, so you cannot give them or change someone who has them.');
  }
  return null;
}

function assertStaffEdit(actor: Actor, row: StaffRow): void {
  const block = staffEditBlock(actor, row);
  if (block) throw block;
}

/** One staff change at a time, so two owners cannot remove each other in the same moment. */
async function lockStaffLogins(client: Sql): Promise<boolean> {
  await client.query(`select pg_advisory_xact_lock(hashtext('staff_logins'))`);
  return hasOwner(client);
}

async function hasOwner(client: Sql): Promise<boolean> {
  const r = await client.query(`${STAFF_SELECT} group by s.id`);
  return (r.rows as StaffRow[]).some(runsEverySchool);
}

/** What a history line shows about a login. */
function loginFacts(row: StaffRow): Record<string, unknown> {
  const view = staffView(row);
  return {
    name: view.name,
    active: view.active,
    preset: view.preset,
    role: view.firebaseRole,
    dashRole: view.dashRole,
    homeSchool: view.homeSchool,
    schools: view.schools.slice().sort(),
    'Payments at': view.moneySchools.slice().sort(),
    ...Object.fromEntries(ACCESS_KEYS.map(key => [ACCESS_LABELS[key].label, view.access[key]])),
  };
}

async function loadStaff(pool: Sql, staffId: string): Promise<StaffRow> {
  const id = assertUuid(staffId);
  const r = await pool.query(
    `${STAFF_SELECT}
     where s.id = $1
     group by s.id`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Staff member not found.');
  return r.rows[0] as StaffRow;
}

/** The schools where this person has the money side. Each must be one of their schools. */
function cleanMoneySchools(value: unknown, schools: string[]): string[] {
  const money = cleanSchools(value);
  if (money.some(id => !schools.includes(id))) throw new CrmError(400, 'money_out_of_scope', 'Payments can only be on at a school this person works at.');
  return money;
}

/**
 * Where payments are on when the caller does not say, the same as the staff screen: a
 * school they keep keeps its answer, a first school comes with its payments, and one added
 * after that starts without them.
 */
function moneyByDefault(schools: string[], home: string | null, before: StaffRow | null): string[] {
  const had = before ? schoolsOf(before) : [];
  const kept = schools.filter(id => had.includes(id));
  if (kept.length) return kept.filter(id => moneySchoolsOf(before!).includes(id));
  return schools.length ? [home || schools[0]] : [];
}

/** Replace a staff member's school-scope grants with exactly `schools`, with the money side on at `money`. */
async function writeGrants(client: Sql, staffId: string, schools: string[], money: string[], asked: boolean): Promise<void> {
  await client.query(`delete from staff_location_grants where staff_id = $1`, [staffId]);
  for (const loc of schools) {
    await client.query(
      `insert into staff_location_grants (staff_id, location_id) values ($1, $2)
       on conflict (staff_id, location_id) do nothing`,
      [staffId, loc],
    );
  }
  const off = schools.filter(id => !money.includes(id));
  if (!off.length) return;
  const ready = await client.query(
    `select 1 from pg_attribute where attrelid = 'staff_location_grants'::regclass and attname = 'money_access' and not attisdropped`);
  if (!ready.rowCount) {
    if (!asked) return;
    throw new CrmError(409, 'money_not_ready', 'Payments cannot be turned off at one school until the database update is in. Nothing was saved.');
  }
  await client.query(`update staff_location_grants set money_access = false where staff_id = $1 and location_id = any($2::text[])`, [staffId, off]);
}

export type CreateStaffInput = {
  email?: unknown;
  name?: unknown;
  role?: unknown;
  dashRole?: unknown;
  canFinance?: unknown;
  homeSchool?: unknown;
  schools?: unknown;
  /** The schools where payments, tuition, revenue, and reports show. Left out: see moneyByDefault. */
  moneySchools?: unknown;
  active?: unknown;
  preset?: unknown;
  access?: unknown;
};

function cleanPreset(value: unknown): AccessPreset | null {
  if (value == null || value === '') return null;
  const s = String(value).trim().toLowerCase();
  if (!isAccessPreset(s)) throw new CrmError(400, 'bad_preset', 'preset must be owner, manager, instructor, or front_desk.');
  return s;
}

function resolveNewAccess(input: CreateStaffInput): { preset: AccessPreset; access: StaffAccessMap; firebaseRole: string; dashRole: string } {
  const explicitPreset = cleanPreset(input.preset);
  const preset = explicitPreset || inferPreset(input.role, input.dashRole === undefined ? null : input.dashRole);
  let access = presetAccess(preset);
  if (input.access !== undefined) access = accessFromUnknown(input.access, access);
  if (input.canFinance !== undefined) access.revenue = input.canFinance === true;
  const firebaseRole = input.role === undefined
    ? firebaseRoleForPreset(preset)
    : cleanFirebaseRole(input.role, firebaseRoleForPreset(preset));
  const dashRole = input.dashRole === undefined
    ? dashRoleForPreset(preset)
    : cleanDashRole(input.dashRole, dashRoleForPreset(preset));
  return { preset, access, firebaseRole, dashRole };
}

const ACCESS_COLUMNS = [
  'access_preset', 'access_revenue', 'access_billing', 'access_payroll', 'access_reports',
  'access_pos', 'access_events', 'access_messaging', 'access_settings',
] as const;

function accessParams(preset: AccessPreset, access: StaffAccessMap): unknown[] {
  return [
    preset,
    access.revenue, access.billing, access.payroll, access.reports,
    access.pos, access.events, access.messaging, access.settings,
  ];
}

/** POST /v1/admin/staff — admin-only + gated. Adds a staff login. */
export async function createStaff(
  pool: SqlPool,
  actor: Actor | null,
  input: CreateStaffInput,
  env: AdminSettingsEnv,
): Promise<DispatchResult> {
  const editor = requireAdmin(actor);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();

  const email = cleanEmail(input.email);
  const name = cleanName(input.name, false);
  const resolved = resolveNewAccess(input);
  const canFinance = resolved.access.revenue === true;
  const schools = input.schools === undefined && resolved.preset === 'owner' ? [] : cleanSchools(input.schools);
  const homeSchool = cleanHomeSchool(input.homeSchool, schools);
  const moneySchools = input.moneySchools === undefined ? moneyByDefault(schools, homeSchool, null) : cleanMoneySchools(input.moneySchools, schools);
  const active = input.active === undefined ? true : input.active !== false;

  try {
    return await withTx(pool, async (client) => {
      await lockStaffLogins(client);
      const r = await client.query(
        `insert into staff_users (email, name, firebase_role, dash_role, can_finance, active, home_location_id,
            ${ACCESS_COLUMNS.join(', ')})
         values ($1, $2, $3, $4::staff_tier, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         returning id`,
        [email, name, resolved.firebaseRole, resolved.dashRole, canFinance, active, homeSchool, ...accessParams(resolved.preset, resolved.access)],
      );
      const staffId = String((r.rows[0] as { id: string }).id);
      await writeGrants(client, staffId, schools, moneySchools, input.moneySchools !== undefined);
      const row = await loadStaff(client, staffId);
      // Checked on the saved row, so what is judged is exactly what was written.
      assertStaffEdit(editor, row);
      await recordSettingsChange(client, { locationId: null, section: 'staff', subject: email, before: {}, after: loginFacts(row), by: editor.email });
      return { status: 201, body: { staff: staffView(row), charged: false, live: false } };
    });
  } catch (err) {
    rethrowDb(err);
  }
}

export type UpdateStaffInput = {
  name?: unknown;
  role?: unknown;
  dashRole?: unknown;
  canFinance?: unknown;
  homeSchool?: unknown;
  schools?: unknown;
  /** The schools where payments, tuition, revenue, and reports show. Left out: see moneyByDefault. */
  moneySchools?: unknown;
  active?: unknown;
  preset?: unknown;
  access?: unknown;
};

/** PATCH /v1/admin/staff/:id — admin-only + gated. Edits role / scope / schools. */
export async function updateStaff(
  pool: SqlPool,
  actor: Actor | null,
  staffId: string,
  input: UpdateStaffInput,
  env: AdminSettingsEnv,
): Promise<DispatchResult> {
  const editor = requireAdmin(actor);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();

  try {
    return await withTx(pool, async (client) => {
      const hadOwner = await lockStaffLogins(client);
      const existing = await loadStaff(client, staffId);
      assertStaffEdit(editor, existing);

      const name = input.name === undefined ? (existing.name ?? null) : cleanName(input.name, false);
      const stored = accessFromStored(existing);
      const preset = input.preset === undefined
        ? (stored.preset || inferPreset(existing.firebase_role, existing.dash_role))
        : (cleanPreset(input.preset) || stored.preset || 'front_desk');
      let access = input.preset === undefined ? stored.access : presetAccess(preset);
      if (input.access !== undefined) access = accessFromUnknown(input.access, access);
      if (input.canFinance !== undefined) access.revenue = input.canFinance === true;
      const firebaseRole = input.role === undefined
        ? (input.preset === undefined ? String(existing.firebase_role) : firebaseRoleForPreset(preset))
        : cleanFirebaseRole(input.role, existing.firebase_role);
      const dashRole = input.dashRole === undefined
        ? (input.preset === undefined ? String(existing.dash_role) : dashRoleForPreset(preset))
        : cleanDashRole(input.dashRole, existing.dash_role);
      const canFinance = access.revenue === true;
      const active = input.active === undefined ? existing.active !== false : input.active !== false;

      const schools = input.schools === undefined
        ? (Array.isArray(existing.schools) ? existing.schools.map(String) : [])
        : cleanSchools(input.schools);
      const homeSchool = input.homeSchool === undefined
        ? cleanHomeSchool(existing.home_location_id, schools)
        : cleanHomeSchool(input.homeSchool, schools);
      const moneySchools = input.moneySchools === undefined
        ? moneyByDefault(schools, homeSchool, existing)
        : cleanMoneySchools(input.moneySchools, schools);

      await client.query(
        `update staff_users
           set name = $2, firebase_role = $3, dash_role = $4::staff_tier,
               can_finance = $5, active = $6, home_location_id = $7,
               access_preset = $8,
               access_revenue = $9, access_billing = $10, access_payroll = $11, access_reports = $12,
               access_pos = $13, access_events = $14, access_messaging = $15, access_settings = $16
         where id = $1`,
        [existing.id, name, firebaseRole, dashRole, canFinance, active, homeSchool, ...accessParams(preset, access)],
      );
      if (input.schools !== undefined || input.moneySchools !== undefined) await writeGrants(client, String(existing.id), schools, moneySchools, input.moneySchools !== undefined);

      const row = await loadStaff(client, String(existing.id));
      assertStaffEdit(editor, row);
      const before = loginFacts(existing);
      const after = loginFacts(row);
      if (String(existing.email).toLowerCase() === editor.email.toLowerCase()) {
        const own = ({ name: _name, homeSchool: _home, ...rest }: Record<string, unknown>) => JSON.stringify(rest);
        if (own(before) !== own(after)) {
          throw new CrmError(403, 'own_access', 'You cannot change your own access. Ask another owner.');
        }
      }
      if (hadOwner && !await hasOwner(client)) {
        throw new CrmError(409, 'last_owner', 'This is the last owner who can open Settings for every school. Make someone else an owner first.');
      }
      await recordSettingsChange(client, { locationId: null, section: 'staff', subject: String(existing.email), before, after, by: editor.email });
      return { status: 200, body: { staff: staffView(row), charged: false, live: false } };
    });
  } catch (err) {
    rethrowDb(err);
  }
}

/**
 * DELETE /v1/admin/staff/:id — admin-only + gated. Deactivates the login (mirrors
 * the dashboard's "remove": access off, the record is kept). Reversible via PATCH.
 */
export async function deactivateStaff(
  pool: SqlPool,
  actor: Actor | null,
  staffId: string,
  env: AdminSettingsEnv,
): Promise<DispatchResult> {
  const res = await updateStaff(pool, actor, staffId, { active: false }, env);
  if (res.status !== 200) return res;
  return { status: 200, body: { ...res.body as Record<string, unknown>, deactivated: true } };
}

// ===========================================================================
// Locations — view + edit (name + active only; id is immutable / canonical).
// ===========================================================================

type LocationRow = {
  id: string;
  brand: string;
  name: string;
  active: boolean;
  timezone?: string | null;
};

function locationView(row: LocationRow) {
  return {
    locationId: String(row.id),
    brand: String(row.brand),
    name: String(row.name),
    active: row.active !== false,
    timezone: row.timezone ? String(row.timezone) : null,
  };
}

/** GET /v1/admin/locations — admin-only list of the canonical six. */
export async function listLocations(pool: SqlPool, actor: Actor | null): Promise<DispatchResult> {
  const staff = requireAdmin(actor);
  const r = await pool.query(
    `select id, brand, name, active, timezone from locations order by brand, name`,
  );
  return {
    status: 200,
    body: {
      locations: (r.rows as LocationRow[]).filter(row => canSeeLocation(staff, String(row.id))).map(locationView),
      readOnly: true,
      writeEnabled: false,
      live: false,
    },
  };
}

export type UpdateLocationInput = { name?: unknown; active?: unknown };

/**
 * PATCH /v1/admin/locations/:id — admin-only + gated. Edits the display name and
 * active flag of a canonical school. The id must be one of the six; a non-canonical
 * id is refused (404) so a school can never be invented here.
 */
export async function updateLocation(
  pool: SqlPool,
  actor: Actor | null,
  locationId: string,
  input: UpdateLocationInput,
  env: AdminSettingsEnv,
): Promise<DispatchResult> {
  const staff = requireAdmin(actor);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();

  const id = String(locationId ?? '').trim();
  if (!isLocationId(id)) throw new CrmError(404, 'not_found', 'Unknown school. Only the canonical schools can be edited.');
  if (!canSeeLocation(staff, id)) throw new CrmError(403, 'forbidden', 'That school is not on this login.');
  if (input.active !== undefined && !isOwnerActor(staff)) throw new CrmError(403, 'owner_only', 'Only an owner can open or close a school.');

  const r0 = await pool.query(`select id, brand, name, active, timezone from locations where id = $1`, [id]);
  if (!r0.rowCount) throw new CrmError(404, 'not_found', 'School not found.');
  const existing = r0.rows[0] as LocationRow;

  const name = input.name === undefined ? String(existing.name) : cleanName(input.name, true)!;
  const active = input.active === undefined ? existing.active !== false : input.active !== false;

  const r = await pool.query(
    `update locations set name = $2, active = $3 where id = $1
     returning id, brand, name, active, timezone`,
    [id, name, active],
  );
  return { status: 200, body: { location: locationView(r.rows[0] as LocationRow), charged: false, live: false } };
}

// ===========================================================================
// Programs — surface the taxonomy; link to the plan catalog for pricing.
// ===========================================================================

/**
 * GET /v1/admin/programs — admin-only. Surfaces the fixed program / tier / team
 * taxonomy and the per-program count of active plans (read from the plan catalog),
 * and points at /v1/plan-catalog for the actual pricing CRUD. There is NO second
 * pricing model here: names / rates / activation of a concrete plan are managed in
 * plan-catalog, and this view only links to it.
 */
export async function listPrograms(pool: SqlPool, actor: Actor | null): Promise<DispatchResult> {
  requireAdmin(actor);

  // Count active plans per program so the owner sees where the catalog is built out.
  let planCounts: Record<string, { active: number; total: number }> = {};
  try {
    const r = await pool.query(
      `select program::text as program,
              count(*)::int as total,
              count(*) filter (where active = true)::int as active
       from plans group by program`,
    );
    for (const row of r.rows as Array<{ program: string; total: number; active: number }>) {
      planCounts[String(row.program)] = { active: Number(row.active) || 0, total: Number(row.total) || 0 };
    }
  } catch {
    // The plans table should exist; if a counts read fails, surface the taxonomy anyway.
    planCounts = {};
  }

  const primary = PROGRAM_TAXONOMY.primary.map(p => ({
    code: p.code,
    label: p.label,
    tierable: p.tierable,
    activePlans: planCounts[p.code]?.active ?? 0,
    totalPlans: planCounts[p.code]?.total ?? 0,
  }));

  return {
    status: 200,
    body: {
      programs: primary,
      tiers: PROGRAM_TAXONOMY.tiers.map(t => ({ ...t })),
      teams: PROGRAM_TAXONOMY.teams.map(t => ({ ...t })),
      // A tier changes the single tuition rate on the 2x_week track; a team is a
      // separate one-time per-season add-on. Pricing is managed in the plan catalog.
      managedVia: 'plan-catalog',
      catalog: { plans: '/v1/plan-catalog/plans', addons: '/v1/plan-catalog/addons' },
      readOnly: true,
      writeEnabled: false,
      live: false,
    },
  };
}

// ===========================================================================
// Booking + membership policy. Sample reads. Writes are gated, and even a
// gated-on PATCH is not stored (no SQL, no table).
// ===========================================================================

function gymId(locationId: string): string {
  const id = String(locationId ?? '').trim();
  if (!isGymLocationId(id)) throw new CrmError(404, 'not_found', 'Unknown school.');
  return id;
}

function policyRead(settings: unknown, env: AdminSettingsEnv): DispatchResult {
  return {
    status: 200,
    body: {
      settings,
      writeEnabled: adminSettingsWriteEnabled(env),
      readOnly: true,
      persisted: false,
      charged: false,
      sent: false,
      live: false,
    },
  };
}

function policyEcho(settings: unknown): DispatchResult {
  return {
    status: 200,
    body: {
      settings,
      writeEnabled: true,
      readOnly: true,
      persisted: false,
      charged: false,
      sent: false,
      live: false,
    },
  };
}

/** GET /v1/admin/bookings/:locationId — admin-only sample policy. No database. */
export function listBookingSettings(actor: Actor | null, locationId: string, env: AdminSettingsEnv): DispatchResult {
  requireAdmin(actor);
  return policyRead(bookingSettings(gymId(locationId)), env);
}

/**
 * PATCH /v1/admin/bookings/:locationId — admin-only + gated. While the flag is
 * off, nothing is validated into a write. While it is on, the body is checked
 * and echoed, and still not stored.
 */
export function updateBookingSettings(
  actor: Actor | null,
  locationId: string,
  input: Record<string, unknown>,
  env: AdminSettingsEnv,
): DispatchResult {
  requireAdmin(actor);
  const id = gymId(locationId);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();
  return policyEcho(applyBookingPatch(id, input || {}));
}

/** GET /v1/admin/membership/:locationId — admin-only sample policy. No database. */
export function listMembershipSettings(actor: Actor | null, locationId: string, env: AdminSettingsEnv): DispatchResult {
  requireAdmin(actor);
  return policyRead(membershipSettings(gymId(locationId)), env);
}

/** PATCH /v1/admin/membership/:locationId — admin-only + gated. Not stored. */
export function updateMembershipSettings(
  actor: Actor | null,
  locationId: string,
  input: Record<string, unknown>,
  env: AdminSettingsEnv,
): DispatchResult {
  requireAdmin(actor);
  const id = gymId(locationId);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();
  return policyEcho(applyMembershipPatch(id, input || {}));
}

/** GET /v1/admin/attendance/:locationId — admin-only sample. No database. */
export function listAttendanceSettings(actor: Actor | null, locationId: string, env: AdminSettingsEnv): DispatchResult {
  requireAdmin(actor);
  return policyRead(attendanceSettings(gymId(locationId)), env);
}

/** PATCH /v1/admin/attendance/:locationId — gated echo, not stored. */
export function updateAttendanceSettings(
  actor: Actor | null,
  locationId: string,
  input: Record<string, unknown>,
  env: AdminSettingsEnv,
): DispatchResult {
  requireAdmin(actor);
  const id = gymId(locationId);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();
  return policyEcho(applyAttendancePatch(id, input || {}));
}

/** GET /v1/admin/billing/:locationId — admin-only sample. Controls stay off. */
export function listBillingSettings(actor: Actor | null, locationId: string, env: AdminSettingsEnv): DispatchResult {
  requireAdmin(actor);
  return policyRead(billingSettings(gymId(locationId)), env);
}

/** PATCH /v1/admin/billing/:locationId — gated. A change is refused. Not stored. */
export function updateBillingSettings(
  actor: Actor | null,
  locationId: string,
  input: Record<string, unknown>,
  env: AdminSettingsEnv,
): DispatchResult {
  requireAdmin(actor);
  const id = gymId(locationId);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();
  return policyEcho(applyBillingPatch(id, input || {}));
}

/** GET /v1/admin/leads/:locationId — admin-only sample sources. No database. */
export function listLeadSettings(actor: Actor | null, locationId: string, env: AdminSettingsEnv): DispatchResult {
  requireAdmin(actor);
  return policyRead(leadSettings(gymId(locationId)), env);
}

/** PATCH /v1/admin/leads/:locationId — gated echo. The source list is not stored. */
export function updateLeadSettings(
  actor: Actor | null,
  locationId: string,
  input: Record<string, unknown>,
  env: AdminSettingsEnv,
): DispatchResult {
  requireAdmin(actor);
  const id = gymId(locationId);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();
  return policyEcho(applyLeadPatch(id, input || {}));
}

/** GET /v1/admin/shop/:locationId — admin-only sample. No database. */
export function listShopSettings(actor: Actor | null, locationId: string, env: AdminSettingsEnv): DispatchResult {
  requireAdmin(actor);
  return policyRead(shopSettings(gymId(locationId)), env);
}

/** PATCH /v1/admin/shop/:locationId — gated echo, not stored. */
export function updateShopSettings(
  actor: Actor | null,
  locationId: string,
  input: Record<string, unknown>,
  env: AdminSettingsEnv,
): DispatchResult {
  requireAdmin(actor);
  const id = gymId(locationId);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();
  return policyEcho(applyShopPatch(id, input || {}));
}

/** GET /v1/admin/email/:locationId — admin-only sample. Delivery stays off. */
export function listEmailSettings(actor: Actor | null, locationId: string, env: AdminSettingsEnv): DispatchResult {
  requireAdmin(actor);
  return policyRead(emailSettings(gymId(locationId)), env);
}

/** PATCH /v1/admin/email/:locationId — gated echo, not stored. Nothing is sent. */
export function updateEmailSettings(
  actor: Actor | null,
  locationId: string,
  input: Record<string, unknown>,
  env: AdminSettingsEnv,
): DispatchResult {
  requireAdmin(actor);
  const id = gymId(locationId);
  if (!adminSettingsWriteEnabled(env)) return disabledResult();
  return policyEcho(applyEmailPatch(id, input || {}));
}

// ===========================================================================
// Sales tax — per-location tax_rates (migration 044). Admin-only; the write is
// gated behind ADMIN_SETTINGS_WRITE_ENABLED. This reuses the EXACT tax_rates
// columns — it adds no table and no second rate model. Taxability (tangible retail
// taxable, tuition/membership exempt) is surfaced READ-ONLY straight from
// src/tax.ts so this panel never forks the engine's category map. With no row for a
// school its effective rate is 0 ⇒ nothing is taxed. NEVER charges.
// ===========================================================================

type TaxRateRow = {
  location_id: string;
  rate_bps: number;
  jurisdiction: string | null;
  effective_on: string | Date;
  active: boolean;
};

/** An effective_on may come back from pg as a Date; normalize to YYYY-MM-DD. */
function dateOnly(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function taxRateView(locationId: string, row: TaxRateRow | undefined) {
  if (!row) {
    return { locationId, rateBps: 0, ratePercent: 0, jurisdiction: null, effectiveOn: null, active: false, configured: false };
  }
  const bps = Number(row.rate_bps) || 0;
  return {
    locationId,
    rateBps: bps,
    ratePercent: bps / 100,
    jurisdiction: row.jurisdiction ? String(row.jurisdiction) : null,
    effectiveOn: dateOnly(row.effective_on),
    active: row.active !== false,
    configured: true,
  };
}

/**
 * A representative set of item categories, labeled, with each one's DEFAULT
 * taxability read from the tax engine (src/tax.ts categoryTaxableDefault). This is
 * display-only reference for the owner — it does not drive any write, and it is the
 * single source (the receipt engine reads the same map), never a second list.
 */
const TAX_CATEGORY_REFERENCE: Array<{ category: string; label: string }> = [
  { category: 'membership', label: 'Membership / tuition' },
  { category: 'private-lesson', label: 'Private lessons' },
  { category: 'proshop', label: 'Pro shop / retail' },
  { category: 'uniform', label: 'Uniforms & gis' },
  { category: 'gear', label: 'Gear & equipment' },
  { category: 'merch', label: 'Merchandise' },
  { category: 'party', label: 'Birthday parties' },
  { category: 'camp', label: 'Camps & clinics' },
  { category: 'dropin', label: 'Drop-ins / open gym' },
  { category: 'belt-test', label: 'Belt testing' },
];

function taxCategoryReference() {
  return TAX_CATEGORY_REFERENCE.map(c => ({
    category: c.category,
    label: c.label,
    taxable: categoryTaxableDefault(c.category),
  }));
}

/**
 * GET /v1/admin/tax-rates — admin-only. The current active rate for each canonical
 * school (latest effective row), plus the read-only taxable-category reference. A
 * school with no row reads as 0% (tax inert until a rate is set).
 */
export async function listTaxRates(pool: SqlPool, actor: Actor | null, env: AdminSettingsEnv): Promise<DispatchResult> {
  requireAdmin(actor);
  const byLoc: Record<string, TaxRateRow> = {};
  try {
    const r = await pool.query(
      `select distinct on (location_id) location_id, rate_bps, jurisdiction, effective_on, active
       from tax_rates
       where active = true
       order by location_id, effective_on desc`,
    );
    for (const row of r.rows as TaxRateRow[]) byLoc[String(row.location_id)] = row;
  } catch (err) {
    rethrowDb(err);
  }
  const rates = LOCATION_IDS.map(id => taxRateView(id, byLoc[id]));
  return {
    status: 200,
    body: {
      rates,
      taxableCategories: taxCategoryReference(),
      note: 'A school with no rate row charges 0% — tax stays inert until finance staff set a rate. Tuition is exempt; tangible retail is taxable.',
      writeEnabled: adminSettingsWriteEnabled(env),
      readOnly: true,
      live: false,
      charged: false,
    },
  };
}

// ===========================================================================
// Routes.
//   GET    /v1/admin/staff              — list staff (admin)
//   POST   /v1/admin/staff              — add staff (admin + gated)
//   PATCH  /v1/admin/staff/:id          — edit staff (admin + gated)
//   DELETE /v1/admin/staff/:id          — deactivate staff (admin + gated)
//   GET    /v1/admin/locations          — list locations (admin)
//   PATCH  /v1/admin/locations/:id      — edit a location's name/active (admin + gated)
//   GET    /v1/admin/programs           — program taxonomy + plan-catalog links (admin)
//   GET    /v1/admin/tax-rates          — per-location sales-tax rates + taxable ref (admin)
//   GET    /v1/admin/bookings/:id       — sample booking policy (admin)
//   PATCH  /v1/admin/bookings/:id       — gated echo, not stored
//   GET    /v1/admin/membership/:id     — sample membership policy (admin)
//   PATCH  /v1/admin/membership/:id     — gated echo, not stored
//   GET    /v1/admin/attendance/:id     — sample attendance policy (admin)
//   PATCH  /v1/admin/attendance/:id     — gated echo, not stored
//   GET    /v1/admin/billing/:id        — sample billing policy, controls off
//   PATCH  /v1/admin/billing/:id        — gated, changes refused, not stored
//   GET    /v1/admin/leads/:id          — sample lead sources (admin)
//   PATCH  /v1/admin/leads/:id          — gated echo, list not stored
//   GET    /v1/admin/shop/:id           — sample pro shop (admin)
//   PATCH  /v1/admin/shop/:id           — gated echo, not stored
//   GET    /v1/admin/email/:id          — sample email prefs, delivery off
//   PATCH  /v1/admin/email/:id          — gated echo, not stored
// ===========================================================================

export function isAdminSettingsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'admin') return false;
  const kind = parts[2];
  if (kind === 'staff') {
    if (parts.length === 3) return method === 'GET' || method === 'POST';
    if (parts.length === 4) return method === 'PATCH' || method === 'DELETE';
    return false;
  }
  if (kind === 'locations') {
    if (parts.length === 3) return method === 'GET';
    if (parts.length === 4) return method === 'PATCH';
    return false;
  }
  if (kind === 'programs') {
    return parts.length === 3 && method === 'GET';
  }
  if (kind === 'tax-rates') {
    return parts.length === 3 && method === 'GET';
  }
  if (kind === 'billing' && (parts[3] === 'runs' || parts[3] === 'run')) return false;
  if (kind === 'bookings' || kind === 'membership' || kind === 'attendance' || kind === 'billing' || kind === 'leads' || kind === 'shop' || kind === 'email') {
    return parts.length === 4 && (method === 'GET' || method === 'PATCH');
  }
  return false;
}

export async function handleAdminSettings(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: AdminSettingsEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const kind = ctx.parts[2];
  const id = ctx.parts[3];
  const body = ctx.body || {};

  if (kind === 'staff') {
    if (ctx.method === 'GET') return listStaff(ctx.pool, ctx.actor, ctx.env);
    if (ctx.method === 'POST') return createStaff(ctx.pool, ctx.actor, body as CreateStaffInput, ctx.env);
    if (ctx.method === 'PATCH') return updateStaff(ctx.pool, ctx.actor, String(id), body as UpdateStaffInput, ctx.env);
    if (ctx.method === 'DELETE') return deactivateStaff(ctx.pool, ctx.actor, String(id), ctx.env);
  }

  if (kind === 'locations') {
    if (ctx.method === 'GET') return listLocations(ctx.pool, ctx.actor);
    if (ctx.method === 'PATCH') return updateLocation(ctx.pool, ctx.actor, String(id), body as UpdateLocationInput, ctx.env);
  }

  if (kind === 'programs') {
    if (ctx.method === 'GET') return listPrograms(ctx.pool, ctx.actor);
  }

  if (kind === 'tax-rates') {
    if (ctx.method === 'GET') return listTaxRates(ctx.pool, ctx.actor, ctx.env);
  }

  if (kind === 'bookings') {
    if (ctx.method === 'GET') return listBookingSettings(ctx.actor, String(id), ctx.env);
    if (ctx.method === 'PATCH') return updateBookingSettings(ctx.actor, String(id), body, ctx.env);
  }

  if (kind === 'membership') {
    if (ctx.method === 'GET') return listMembershipSettings(ctx.actor, String(id), ctx.env);
    if (ctx.method === 'PATCH') return updateMembershipSettings(ctx.actor, String(id), body, ctx.env);
  }

  if (kind === 'attendance') {
    if (ctx.method === 'GET') return listAttendanceSettings(ctx.actor, String(id), ctx.env);
    if (ctx.method === 'PATCH') return updateAttendanceSettings(ctx.actor, String(id), body, ctx.env);
  }

  if (kind === 'billing') {
    if (ctx.method === 'GET') return listBillingSettings(ctx.actor, String(id), ctx.env);
    if (ctx.method === 'PATCH') return updateBillingSettings(ctx.actor, String(id), body, ctx.env);
  }

  if (kind === 'leads') {
    if (ctx.method === 'GET') return listLeadSettings(ctx.actor, String(id), ctx.env);
    if (ctx.method === 'PATCH') return updateLeadSettings(ctx.actor, String(id), body, ctx.env);
  }

  if (kind === 'shop') {
    if (ctx.method === 'GET') return listShopSettings(ctx.actor, String(id), ctx.env);
    if (ctx.method === 'PATCH') return updateShopSettings(ctx.actor, String(id), body, ctx.env);
  }

  if (kind === 'email') {
    if (ctx.method === 'GET') return listEmailSettings(ctx.actor, String(id), ctx.env);
    if (ctx.method === 'PATCH') return updateEmailSettings(ctx.actor, String(id), body, ctx.env);
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}
