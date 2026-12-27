/**
 * Per-person staff access switches.
 *
 * Presets (Owner, Manager, Instructor, Front desk) only prefill the switches.
 * Each switch stays editable. The Worker enforces the saved switches when
 * STAFF_ACCESS_LOOKUP_ENABLED is exactly "1" and a staff_users row exists.
 * Until that flag is on, a token with no `access` object keeps today's
 * role and finance behavior.
 *
 * This module does not mint Firebase claims and does not call Firebase.
 */
import type { Actor, Role } from './auth.ts';
import { assertFinance, assertStaff, canSeeLocation, moneyReaches, moneyRefused } from './auth.ts';
import { listsEverySchool } from './automations.ts';
import { CrmError } from './errors.ts';
import { moneyRule } from './money-routes.ts';
import { platformRoleOf, type PlatformRole } from './scope.ts';

export const ACCESS_KEYS = [
  'revenue',
  'billing',
  'payroll',
  'reports',
  'pos',
  'events',
  'messaging',
  'settings',
] as const;

/** The switches that are about money. A person can have them at one school and not another. */
export const MONEY_KEYS = ['revenue', 'billing', 'payroll', 'reports', 'pos'] as const;

export type AccessKey = (typeof ACCESS_KEYS)[number];

export type StaffAccessMap = Record<AccessKey, boolean>;

export const PRESET_IDS = ['owner', 'manager', 'instructor', 'front_desk'] as const;

export type AccessPreset = (typeof PRESET_IDS)[number];

export const ACCESS_LABELS: Record<AccessKey, { label: string; note: string }> = {
  revenue: { label: 'Revenue and financials', note: 'Today’s revenue and the finance pages.' },
  billing: { label: 'Payments and billing', note: 'Take payments and see billing. Refunds need a manager or the owner.' },
  payroll: { label: 'Payroll and time clock admin', note: 'Timesheets, rates, and the payroll export.' },
  reports: { label: 'Reports', note: 'School reports beyond the front desk.' },
  pos: { label: 'Pro shop and POS', note: 'The register and shop stock.' },
  events: { label: 'Events editing', note: 'Create and edit events. Viewing stays open.' },
  messaging: { label: 'Messaging and automations', note: 'Send messages and edit automations.' },
  settings: { label: 'Settings and admin', note: 'This staff access screen and school settings.' },
};

export const PRESET_LABELS: Record<AccessPreset, string> = {
  owner: 'Owner',
  manager: 'Manager',
  instructor: 'Instructor',
  front_desk: 'Front desk',
};

const ALL_ON = (): StaffAccessMap => ({
  revenue: true,
  billing: true,
  payroll: true,
  reports: true,
  pos: true,
  events: true,
  messaging: true,
  settings: true,
});

const NONE = (): StaffAccessMap => ({
  revenue: false,
  billing: false,
  payroll: false,
  reports: false,
  pos: false,
  events: false,
  messaging: false,
  settings: false,
});

/** Front desk is the full desk: payments, the register, events, and messages. */
export function presetAccess(preset: AccessPreset): StaffAccessMap {
  if (preset === 'owner') return ALL_ON();
  if (preset === 'manager') return { ...ALL_ON(), settings: false };
  if (preset === 'front_desk') {
    return {
      ...NONE(),
      billing: true,
      pos: true,
      events: true,
      messaging: true,
    };
  }
  return NONE();
}

export function isAccessPreset(value: string): value is AccessPreset {
  return (PRESET_IDS as readonly string[]).includes(value);
}

export function emptyAccess(): StaffAccessMap {
  return NONE();
}

export function accessFromUnknown(value: unknown, fallback: StaffAccessMap): StaffAccessMap {
  if (value == null) return { ...fallback };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new CrmError(400, 'bad_access', 'access must be a set of switches.');
  }
  const raw = value as Record<string, unknown>;
  const out: StaffAccessMap = { ...fallback };
  for (const key of ACCESS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) out[key] = raw[key] === true;
  }
  return out;
}

export type StoredAccessRow = {
  can_finance?: boolean | null;
  dash_role?: string | null;
  firebase_role?: string | null;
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

function storedFlag(value: boolean | null | undefined): boolean | null {
  if (value === true || value === false) return value;
  return null;
}

/**
 * The schools of a grant row `g` where the money side is on. A missing column (before
 * migration 190) reads as on, which is how it was.
 */
export const MONEY_SCHOOLS_SQL =
  `coalesce(array_agg(g.location_id) filter (where g.location_id is not null and coalesce((to_jsonb(g)->>'money_access')::boolean, true)), '{}')`;

/** Rows saved before the switches existed fall back to the old tier. */
export function accessFromStored(row: StoredAccessRow): { preset: AccessPreset | null; access: StaffAccessMap } {
  const flags = [
    row.access_revenue, row.access_billing, row.access_payroll, row.access_reports,
    row.access_pos, row.access_events, row.access_messaging, row.access_settings,
  ];
  const hasStored = row.access_preset != null || flags.some(flag => flag === true || flag === false);
  if (!hasStored) {
    const preset = inferPreset(row.firebase_role, row.dash_role);
    const access = presetAccess(preset);
    if (row.can_finance === true) access.revenue = true;
    if (row.can_finance === false && preset !== 'owner') access.revenue = false;
    return { preset, access };
  }
  const preset = row.access_preset && isAccessPreset(row.access_preset) ? row.access_preset : null;
  return {
    preset,
    access: {
      revenue: storedFlag(row.access_revenue) === true,
      billing: storedFlag(row.access_billing) === true,
      payroll: storedFlag(row.access_payroll) === true,
      reports: storedFlag(row.access_reports) === true,
      pos: storedFlag(row.access_pos) === true,
      events: storedFlag(row.access_events) === true,
      messaging: storedFlag(row.access_messaging) === true,
      settings: storedFlag(row.access_settings) === true,
    },
  };
}

export function inferPreset(role: unknown, dashRole: unknown): AccessPreset {
  const firebase = String(role || '').trim().toLowerCase();
  const dash = String(dashRole || '').trim().toLowerCase();
  if (firebase === 'admin' || dash === 'admin') return 'owner';
  if (dash === 'lead' || dash === 'ops') return 'manager';
  return 'front_desk';
}

export function dashRoleForPreset(preset: AccessPreset): 'admin' | 'lead' | 'ops' | 'frontdesk' {
  if (preset === 'owner') return 'admin';
  if (preset === 'manager') return 'lead';
  if (preset === 'instructor') return 'ops';
  return 'frontdesk';
}

export function firebaseRoleForPreset(preset: AccessPreset): 'admin' | 'staff' {
  return preset === 'owner' ? 'admin' : 'staff';
}

/**
 * An owner of every school. An owner with no school listed has them all, and so does an
 * owner with every school listed. Listing only some limits that owner. Another role stays
 * that role, even with every school listed.
 */
export function isOwnerWide(row: { preset: AccessPreset | null; firebaseRole?: string | null; schools: string[] }): boolean {
  if (!row.schools.length) return row.preset === 'owner' || row.firebaseRole === 'admin';
  return listsEverySchool(row.schools) && (row.preset === 'owner' || (!row.preset && row.firebaseRole === 'admin'));
}

/** Build the actor the Worker uses after a staff_users lookup. */
export function actorFromStaffRow(row: StoredAccessRow & {
  email: string;
  active?: boolean | null;
  schools?: string[] | null;
  /** Of those schools, the ones where the money side is on. Missing means every one. */
  money_schools?: string[] | null;
}, exp: number): Actor {
  const email = String(row.email || '').trim().toLowerCase();
  if (row.active === false) {
    return {
      role: 'member',
      email,
      locationIds: [],
      familyIds: [],
      memberId: null,
      canFinance: false,
      platformRole: 'family',
      exp,
    };
  }
  const { preset, access } = accessFromStored(row);
  const schools = Array.isArray(row.schools) ? row.schools.map(String).filter(Boolean) : [];
  const ownerWide = isOwnerWide({ preset, firebaseRole: row.firebase_role, schools });
  const role: Role = ownerWide ? 'admin' : 'staff';
  let platformRole: PlatformRole = 'school_lead';
  if (role === 'admin') platformRole = 'owner';
  else if (preset === 'front_desk') platformRole = 'front_desk';
  else if (preset === 'instructor') platformRole = 'coach';
  else if (preset === 'manager') platformRole = 'school_lead';
  const money = ownerWide || !Array.isArray(row.money_schools)
    ? null
    : schools.filter(id => row.money_schools!.map(String).includes(id));
  const limited = money !== null && money.length < schools.length;
  // Money at none of their schools is the same as having the money switches off.
  if (limited && !money.length) for (const key of MONEY_KEYS) access[key] = false;
  return {
    role,
    email,
    locationIds: ownerWide ? [] : schools,
    familyIds: [],
    memberId: null,
    canFinance: access.revenue === true,
    platformRole,
    ...(role === 'staff' && !preset ? { roleAssumed: true } : {}),
    access,
    ...(limited ? { moneySchools: money } : {}),
    exp,
  };
}

/** Owner's rule: a school lead, an owner, or an admin closes a declined payment. The front desk and instructors follow up on it. */
export const mayCloseDeclined = (actor: Actor): boolean => actor.role === 'admin' || (actor.platformRole !== 'front_desk' && actor.platformRole !== 'coach');
export function assertMayCloseDeclined(actor: Actor): void {
  if (!mayCloseDeclined(actor)) throw new CrmError(403, 'forbidden', 'Only a school lead or an owner can close a declined payment. Add a note, and ask them.');
}

const SWITCH_FALLBACK: Record<AccessKey, 'finance' | 'staff'> = {
  revenue: 'finance',
  billing: 'finance',
  payroll: 'finance',
  reports: 'finance',
  pos: 'staff',
  events: 'staff',
  messaging: 'staff',
  settings: 'staff',
};

/**
 * When the actor has switches, that switch is required.
 * When it does not, money switches keep the old finance gate and the rest
 * stay open to any staff login.
 */
export function assertSwitch(actor: Actor, key: AccessKey): void {
  assertStaff(actor);
  if (!actor.access) {
    if (SWITCH_FALLBACK[key] === 'finance') {
      if (actor.role !== 'admin' && !actor.canFinance) {
        throw new CrmError(403, 'forbidden', 'Finance access required.');
      }
    }
    return;
  }
  if (actor.access[key] !== true) {
    throw new CrmError(403, 'forbidden', ACCESS_LABELS[key].label + ' access required.');
  }
}

/** Without switches, only an admin has the settings right. */
export function canEditSettings(actor: Actor): boolean {
  if (actor.role !== 'admin' && actor.role !== 'staff') return false;
  return actor.access ? actor.access.settings === true : actor.role === 'admin';
}

/** An owner login: every school. A login limited to some schools carries the staff role. */
export function isOwnerActor(actor: Actor): boolean {
  return actor.role === 'admin' && !(actor.access && actor.locationIds.length);
}

/**
 * The one check every settings read and write makes. `locationId` null means every
 * school, which only an owner may touch. Money settings also need the revenue right.
 */
export function assertSettingsAccess(actor: Actor | null, locationId: string | null, opts: { money?: boolean } = {}): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (!canEditSettings(actor)) throw new CrmError(403, 'forbidden', 'Settings access required.');
  if (locationId ? !canSeeLocation(actor, locationId) : !isOwnerActor(actor)) {
    throw new CrmError(403, 'forbidden', 'That school is not on this login.');
  }
  if (opts.money) {
    assertFinance(actor);
    if (locationId && !moneyReaches(actor, locationId)) throw moneyRefused(locationId);
  }
  return actor;
}

/** Daily billing, under /v1/admin/billing. Anything else there is a school's settings. */
const DAILY_BILLING = new Set(['preview', 'attention', 'preflight', 'first-run', 'membership-changes', 'config', 'run', 'runs', 'items', 'schedules', 'card-check']);

/** Which switch a route needs. Null means the route is not switch-gated. */
export function capabilityForRoute(method: string, parts: string[]): AccessKey | null {
  if (parts[0] !== 'v1') return null;
  const head = parts[1] || '';
  if (head === 'admin' && parts[2] === 'billing' && DAILY_BILLING.has(parts[3])) return 'revenue';
  // The automatic email list keeps its own check.
  if (head === 'admin' || (head === 'settings' && parts[2] !== 'system-emails')) return 'settings';
  if (method !== 'GET' && (head === 'tax-rates' || (head === 'households' && parts[2] === 'discount-rules'))) return 'settings';
  if (head === 'financials' || head === 'finance' || head === 'qbo' || head === 'accounting') return 'revenue';
  if (head === 'account-adjustments' || head === 'refunds') return 'billing';
  if (head === 'billing') return 'billing';
  if (head === 'payroll') return 'payroll';
  if (head === 'reports') return 'reports';
  if (head === 'pro-shop' || head === 'pos' || head === 'shop') return 'pos';
  if (head === 'events' && parts[2] === 'admin' && method !== 'GET') return 'events';
  if (head === 'automations' || head === 'outbound' || head === 'audience' || head === 'messages' || head === 'messaging' || head === 'newsletters') {
    if (method !== 'GET' && method !== 'HEAD') return 'messaging';
  }
  return null;
}

/** Saved cards, credits, discounts, and the like, for logins with and without switches. */
function assertMoneyRoute(method: string, parts: string[], actor: Actor): void {
  const rule = moneyRule(method, parts);
  if (!rule || (actor.role !== 'staff' && actor.role !== 'admin')) return;
  const role = platformRoleOf(actor);
  if (role === 'coach' && !actor.access) throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
  if (actor.access && !rule.anyOf.some(key => actor.access?.[key] === true)) assertSwitch(actor, rule.anyOf[0]);
  if (rule.manager && role !== 'owner' && role !== 'school_lead' && role !== 'ops') {
    throw new CrmError(403, 'forbidden', 'Only an owner or a manager can do this.');
  }
}

export function assertRouteAccess(method: string, parts: string[], actor: Actor): void {
  assertMoneyRoute(method, parts, actor);
  const key = capabilityForRoute(method, parts);
  if (!key || !actor.access) return;
  assertSwitch(actor, key);
}

/** Coarse claim a blocking function may set. The Worker does not write this. */
export function claimsFromAccess(input: {
  access: StaffAccessMap;
  schools: string[];
  preset: AccessPreset | null;
}): { role: 'admin' | 'staff'; platformRole: string; schools?: string[]; finance: boolean } {
  const wide = isOwnerWide(input);
  return {
    // An admin claim opens every school, so an owner of only some schools does not get one.
    role: wide ? 'admin' : 'staff',
    platformRole: wide ? 'owner'
      : input.preset === 'front_desk' ? 'front_desk'
      : input.preset === 'instructor' ? 'coach'
      : input.preset === 'manager' ? 'school_lead'
      : 'school_lead',
    ...(wide ? {} : { schools: input.schools }),
    finance: input.access.revenue === true,
  };
}

/** Classic dashboard link stays through January 2027 (Chicago). */
export const CLASSIC_DASHBOARD_UNTIL_MS = Date.parse('2027-02-01T06:00:00.000Z');

export function classicDashboardOpen(nowMs: number): boolean {
  return nowMs < CLASSIC_DASHBOARD_UNTIL_MS;
}

export function staffAccessLookupEnabled(env: { STAFF_ACCESS_LOOKUP_ENABLED?: string } | undefined): boolean {
  return env?.STAFF_ACCESS_LOOKUP_ENABLED === '1';
}
