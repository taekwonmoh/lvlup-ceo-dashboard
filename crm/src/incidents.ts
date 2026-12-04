/**
 * Incident reports (incidents backend).
 *
 * The old HQ dashboard lets a staffer LOG an injury / behavior incident against a student
 * and track its follow-up; the CRM has no equivalent. This module fills that gap with a
 * staff-logged incident record LINKED to a member (it REUSES member identity — every
 * incident references members (id) — rather than re-inventing it), plus an optional
 * follow-up log.
 *
 *   - IDENTITY / SCOPE: `loadMember` + `assertCanReadMember` (household.ts) are the SAME
 *     scoped member load the rest of the CRM uses. An incident takes the member's own
 *     location, and every read/write refuses a member outside the actor's locations
 *     (admins see every school). Staff / admin only — a guardian or member actor is refused.
 *   - GATING: WRITES (create an incident, update follow-up status, add a follow-up note,
 *     flip guardian-notified) are held behind `INCIDENTS_ENABLED` (default '0'): while off
 *     they return { disabled: true } and persist NOTHING. Reads stay available.
 *   - NO MONEY, NO SEND: an incident is a record. This module imports no send client and no
 *     gateway; nothing here charges a card, calls a gateway, or puts a message on the wire.
 *     `guardian_notified` is a RECORD that a notification happened out-of-band — setting it
 *     sends nothing.
 *
 * DB-free testable: every function takes a minimal `Sql`, so an in-memory query mock stands
 * in for Postgres (see test/incidents.test.ts).
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { rethrowDb, isUuid, assertUuid } from './query.ts';
import { assertStaff, type Actor } from './auth.ts';
import { loadMember, assertCanReadMember } from './household.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';

export type DispatchResult = { status: number; body: unknown };

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

export type IncidentsEnv = {
  INCIDENTS_ENABLED?: string;
};

/** The feature write gate. OFF ⇒ incidents cannot be created or updated (reads still work). */
export function incidentsEnabled(env: IncidentsEnv | undefined): boolean {
  return env?.INCIDENTS_ENABLED === '1';
}

const DISABLED_BODY = {
  disabled: true as const,
  reason: 'Incident reports are off. INCIDENTS_ENABLED=1 is required to write an incident.',
  saved: false as const,
  charged: false as const,
  sent: false as const,
};

// ---------------------------------------------------------------------------
// Field validation
// ---------------------------------------------------------------------------

export type IncidentType = 'injury' | 'behavior' | 'other';
const TYPES: readonly IncidentType[] = ['injury', 'behavior', 'other'];

export type IncidentSeverity = 'low' | 'medium' | 'high';
const SEVERITIES: readonly IncidentSeverity[] = ['low', 'medium', 'high'];

export type FollowUpStatus = 'open' | 'resolved';
const FOLLOW_UP_STATUSES: readonly FollowUpStatus[] = ['open', 'resolved'];

const DESCRIPTION_MAX = 4000;
const ACTION_MAX = 4000;
const NOTE_MAX = 2000;

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function assertType(raw: unknown): IncidentType {
  const t = String(raw ?? '').trim();
  if (!TYPES.includes(t as IncidentType)) {
    throw new CrmError(400, 'bad_type', `type must be one of ${TYPES.join(', ')}.`);
  }
  return t as IncidentType;
}

function assertSeverity(raw: unknown): IncidentSeverity {
  if (raw == null || raw === '') return 'low';
  const s = String(raw).trim();
  if (!SEVERITIES.includes(s as IncidentSeverity)) {
    throw new CrmError(400, 'bad_severity', `severity must be one of ${SEVERITIES.join(', ')}.`);
  }
  return s as IncidentSeverity;
}

function assertFollowUpStatus(raw: unknown): FollowUpStatus {
  const s = String(raw ?? '').trim();
  if (!FOLLOW_UP_STATUSES.includes(s as FollowUpStatus)) {
    throw new CrmError(400, 'bad_status', `follow_up_status must be one of ${FOLLOW_UP_STATUSES.join(', ')}.`);
  }
  return s as FollowUpStatus;
}

function requireText(raw: unknown, field: string, max: number): string {
  const v = String(raw ?? '').trim();
  if (!v) throw new CrmError(400, 'bad_text', `${field} is required.`);
  if (v.length > max) throw new CrmError(400, 'bad_text', `Keep ${field} under ${max} characters.`);
  return v;
}

function optionalText(raw: unknown, field: string, max: number): string | null {
  if (raw == null) return null;
  const v = String(raw).trim();
  if (!v) return null;
  if (v.length > max) throw new CrmError(400, 'bad_text', `Keep ${field} under ${max} characters.`);
  return v;
}

function readBool(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes';
  }
  return false;
}

/** Parse an optional occurred_at timestamp; default now. Rejects an unparseable value. */
function assertOccurredAt(raw: unknown): Date {
  if (raw == null || raw === '') return new Date();
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) {
    throw new CrmError(400, 'bad_date', 'occurredAt is not a valid timestamp.');
  }
  return d;
}

// ---------------------------------------------------------------------------
// Shapers
// ---------------------------------------------------------------------------

function publicIncident(row: Record<string, any>) {
  return {
    id: String(row.id),
    memberId: row.member_id == null ? null : String(row.member_id),
    locationId: row.location_id == null ? null : String(row.location_id),
    type: String(row.type),
    severity: String(row.severity),
    occurredAt: row.occurred_at ? String(row.occurred_at) : null,
    description: row.description == null ? null : String(row.description),
    actionTaken: row.action_taken == null ? null : String(row.action_taken),
    followUpStatus: String(row.follow_up_status),
    guardianNotified: row.guardian_notified === true,
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

function publicFollowup(row: Record<string, any>) {
  return {
    id: String(row.id),
    incidentId: row.incident_id == null ? null : String(row.incident_id),
    note: row.note == null ? null : String(row.note),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: row.created_at ? String(row.created_at) : null,
  };
}

// ---------------------------------------------------------------------------
// Load + scope an incident
// ---------------------------------------------------------------------------

/**
 * Load an incident and assert the actor may see it: the incident's member must be in the
 * actor's scope (admins see every school; a staffer only their locations). A guardian /
 * member actor is refused upstream (requireStaff). A member or incident the actor cannot
 * see returns 404.
 */
async function loadScopedIncident(db: Sql, actor: Actor, id: string): Promise<Record<string, any>> {
  assertUuid(id);
  let row: Record<string, any> | undefined;
  try {
    row = (await db.query(
      `select id, member_id, location_id, type, severity, occurred_at, description,
              action_taken, follow_up_status, guardian_notified, created_by,
              created_at, updated_at
         from incidents where id = $1`,
      [id],
    )).rows[0];
  } catch (err) {
    rethrowDb(err);
  }
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  // Scope by the member — the same scoped load the rest of the CRM uses.
  const member = await loadMember(db, String(row.member_id));
  assertCanReadMember(actor, member);
  return row;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Log an incident against a member. Staff/admin only AND gated behind INCIDENTS_ENABLED:
 * while off it returns { disabled: true } and writes nothing. The member is loaded with the
 * shared scoped loader, so a member outside the actor's locations is refused (404). The
 * incident takes the member's OWN location. Nothing here charges or sends.
 */
export async function createIncident(
  db: Sql,
  env: IncidentsEnv | undefined,
  input: {
    actor: Actor | null;
    memberId: unknown;
    type: unknown;
    severity?: unknown;
    occurredAt?: unknown;
    description: unknown;
    actionTaken?: unknown;
    guardianNotified?: unknown;
  },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. An incident stores no payment data.');
  }
  // Validate inputs BEFORE the gate so a bad request still 400s, but the scoped member load
  // and any write only happen when enabled.
  const memberId = assertUuid(String(input.memberId ?? '').trim());
  const type = assertType(input.type);
  const severity = assertSeverity(input.severity);
  const occurredAt = assertOccurredAt(input.occurredAt);
  const description = requireText(input.description, 'description', DESCRIPTION_MAX);
  const actionTaken = optionalText(input.actionTaken, 'actionTaken', ACTION_MAX);
  const guardianNotified = readBool(input.guardianNotified);

  // Scope check runs regardless of the gate so a forbidden member is a clean 404 either way.
  const member = await loadMember(db, memberId);
  assertCanReadMember(actor, member);

  if (!incidentsEnabled(env)) {
    return { status: 200, body: DISABLED_BODY };
  }

  let row: Record<string, any> | undefined;
  try {
    row = (await db.query(
      `insert into incidents
         (member_id, location_id, type, severity, occurred_at, description,
          action_taken, follow_up_status, guardian_notified, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, 'open', $8, $9)
       returning id, member_id, location_id, type, severity, occurred_at, description,
                 action_taken, follow_up_status, guardian_notified, created_by,
                 created_at, updated_at`,
      [member.id, member.location_id, type, severity, occurredAt.toISOString(),
        description, actionTaken, guardianNotified, actor.email],
    )).rows[0];
  } catch (err) {
    rethrowDb(err);
  }
  return {
    status: 201,
    body: { incident: publicIncident(row!), saved: true as const, charged: false as const, sent: false as const },
  };
}

// ---------------------------------------------------------------------------
// List (by member / by location, scoped)
// ---------------------------------------------------------------------------

/**
 * List incidents, scoped to the actor's locations. Exactly one filter:
 *   - member: incidents for one member (the member is scope-checked).
 *   - location: incidents at one school (refused if the actor cannot see it).
 * Admins see every school; a staffer only their locations. Reads only — needs no gate.
 */
export async function listIncidents(
  db: Sql,
  input: { actor: Actor | null; memberId?: unknown; locationId?: unknown },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  const memberId = input.memberId == null ? '' : String(input.memberId).trim();
  const locationId = input.locationId == null ? '' : String(input.locationId).trim();

  if (memberId && locationId) {
    throw new CrmError(400, 'ambiguous_filter', 'Provide either member or location, not both.');
  }
  if (!memberId && !locationId) {
    throw new CrmError(400, 'missing_filter', 'Provide a member or a location to list incidents.');
  }

  let rows: Record<string, any>[] = [];
  if (memberId) {
    // Scope by the member — refuses a member the actor cannot see.
    const member = await loadMember(db, memberId);
    assertCanReadMember(actor, member);
    try {
      rows = (await db.query(
        `select id, member_id, location_id, type, severity, occurred_at, description,
                action_taken, follow_up_status, guardian_notified, created_by,
                created_at, updated_at
           from incidents where member_id = $1
          order by occurred_at desc, id desc`,
        [member.id],
      )).rows;
    } catch (err) {
      rethrowDb(err);
    }
  } else {
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    // A staffer may only list a location they can see; an admin sees any.
    if (actor.role !== 'admin' && !actor.locationIds.includes(locationId)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    try {
      rows = (await db.query(
        `select id, member_id, location_id, type, severity, occurred_at, description,
                action_taken, follow_up_status, guardian_notified, created_by,
                created_at, updated_at
           from incidents where location_id = $1
          order by occurred_at desc, id desc`,
        [locationId],
      )).rows;
    } catch (err) {
      rethrowDb(err);
    }
  }

  return {
    status: 200,
    body: { incidents: rows.map(publicIncident), count: rows.length, sent: false },
  };
}

// ---------------------------------------------------------------------------
// Get one (with its follow-ups)
// ---------------------------------------------------------------------------

/** One incident with its follow-up notes. Staff/admin scoped by the incident's member. */
export async function getIncident(
  db: Sql,
  input: { actor: Actor | null; id: string },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  const incident = await loadScopedIncident(db, actor, input.id);
  let followups: Record<string, any>[] = [];
  try {
    followups = (await db.query(
      `select id, incident_id, note, created_by, created_at
         from incident_followups where incident_id = $1
        order by created_at, id`,
      [String(incident.id)],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  return {
    status: 200,
    body: { incident: publicIncident(incident), followups: followups.map(publicFollowup), sent: false },
  };
}

// ---------------------------------------------------------------------------
// Update (follow-up status / guardian-notified / add a follow-up note)
// ---------------------------------------------------------------------------

/**
 * Update an incident's follow-up: set follow_up_status (open | resolved), flip
 * guardian_notified (a RECORD only — nothing is sent), and/or add a follow-up note. At
 * least one of those must be provided. Staff/admin only AND gated behind INCIDENTS_ENABLED:
 * while off it returns { disabled: true } and writes nothing. Scoped by the incident's
 * member. Nothing here charges or sends.
 */
export async function updateIncident(
  db: Sql,
  env: IncidentsEnv | undefined,
  input: {
    actor: Actor | null;
    id: string;
    followUpStatus?: unknown;
    guardianNotified?: unknown;
    note?: unknown;
  },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. An incident stores no payment data.');
  }

  const hasStatus = input.followUpStatus != null && String(input.followUpStatus).trim() !== '';
  const hasGuardian = input.guardianNotified != null;
  const note = optionalText(input.note, 'note', NOTE_MAX);
  const hasNote = note != null;

  if (!hasStatus && !hasGuardian && !hasNote) {
    throw new CrmError(400, 'nothing_to_update', 'Provide a follow_up_status, guardianNotified, or a note.');
  }

  const status = hasStatus ? assertFollowUpStatus(input.followUpStatus) : null;
  const guardianNotified = hasGuardian ? readBool(input.guardianNotified) : null;

  // Scope check runs regardless of the gate — a forbidden incident is a clean 404 either way.
  const incident = await loadScopedIncident(db, actor, input.id);

  if (!incidentsEnabled(env)) {
    return { status: 200, body: DISABLED_BODY };
  }

  let updated: Record<string, any> = incident;
  try {
    if (status !== null || guardianNotified !== null) {
      const sets: string[] = [];
      const params: unknown[] = [String(incident.id)];
      if (status !== null) { params.push(status); sets.push(`follow_up_status = $${params.length}`); }
      if (guardianNotified !== null) { params.push(guardianNotified); sets.push(`guardian_notified = $${params.length}`); }
      updated = (await db.query(
        `update incidents set ${sets.join(', ')}, updated_at = now()
          where id = $1
         returning id, member_id, location_id, type, severity, occurred_at, description,
                   action_taken, follow_up_status, guardian_notified, created_by,
                   created_at, updated_at`,
        params,
      )).rows[0] ?? incident;
    }
    if (hasNote) {
      await db.query(
        `insert into incident_followups (incident_id, note, created_by)
         values ($1, $2, $3)`,
        [String(incident.id), note, actor.email],
      );
    }
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 200,
    body: { incident: publicIncident(updated), saved: true as const, charged: false as const, sent: false as const },
  };
}

// ---------------------------------------------------------------------------
// HTTP dispatch
// ---------------------------------------------------------------------------

/**
 * Routes (staff/admin-scoped):
 *   POST  /v1/incidents                 → createIncident  (staff; gated)
 *   GET   /v1/incidents?member=&location= → listIncidents (staff; scoped)
 *   GET   /v1/incidents/:id             → getIncident     (staff; scoped)
 *   PATCH /v1/incidents/:id             → updateIncident  (staff; gated)
 */
export function isIncidentsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'incidents') return false;
  if (parts.length === 2) return method === 'POST' || method === 'GET';
  if (parts.length === 3) return method === 'GET' || method === 'PATCH';
  return false;
}

export async function handleIncidents(ctx: {
  method: string;
  parts: string[];
  search?: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  db: Sql;
  env?: IncidentsEnv;
}): Promise<DispatchResult> {
  const { method, parts, search, actor, body, db, env } = ctx;

  if (parts.length === 2) {
    if (method === 'POST') {
      return await createIncident(db, env, {
        actor,
        memberId: body.memberId,
        type: body.type,
        severity: body.severity,
        occurredAt: body.occurredAt,
        description: body.description,
        actionTaken: body.actionTaken,
        guardianNotified: body.guardianNotified,
      });
    }
    // GET /v1/incidents?member=&location=
    return await listIncidents(db, {
      actor,
      memberId: search?.get('member') ?? body.memberId,
      locationId: search?.get('location') ?? body.locationId,
    });
  }

  if (parts.length === 3) {
    const id = parts[2];
    if (method === 'GET') return await getIncident(db, { actor, id });
    // PATCH
    return await updateIncident(db, env, {
      actor,
      id,
      followUpStatus: body.followUpStatus ?? body.follow_up_status,
      guardianNotified: body.guardianNotified,
      note: body.note,
    });
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}
