/**
 * Live door check-in capture (ops-checkin).
 *
 * Records a MEMBER's (student's) arrival at the door in real time, so attendance
 * is captured live instead of only migrated. This is student/member attendance,
 * explicitly NOT the #clock staff timeclock, and separate from the shipped
 * session `attendance` table (which staff fill from a class roster). The live
 * row lands in the `checkins` table (migration 040).
 *
 * Shipped dark behind CHECKIN_ENABLED (default '0'). With the flag off the
 * recorder is inert: it returns a disabled response BEFORE any database work, so
 * nothing is written. Nothing here charges, calls the network, or touches
 * billing: it never writes memberships and never sets first_checkin_at. The
 * billing-starts-on-first-check-in anchor still reads memberships.first_checkin_at
 * exactly as today; a later, separately gated ops-firstcheckin step is what will
 * wire the anchor to read live check-ins.
 *
 * QR/kiosk flow: the endpoint takes a member IDENTIFIER (the CRM member id, or a
 * member code / QR token that maps to members.firebase_student_key) and resolves
 * the member and their membership SERVER-SIDE. It never trusts a client-supplied
 * membership status. The kiosk runs under a front-desk staff session (same model
 * as the shipped kiosk_sessions), so the recorder is staff-authenticated and
 * school-scoped.
 */
import { ORDINARY_CLASS } from './attendance-days.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { doorNote } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { moveAnchorOffVisit } from './first-checkin-anchor.ts';
import { holdBlocksVisit, membershipFrozenOn, staffOverrideRequested } from './hold-gate.ts';
import { waiverGate, type WaiverEnforcementEnv } from './waiver-enforcement.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';

export type DoorCheckinEnv = { CHECKIN_ENABLED?: string };

const SOURCES = new Set(['kiosk', 'qr', 'manual', 'staff']);

export function isCheckinPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'checkins' && parts.length === 2;
}

export function isUndoCheckinPath(method: string, parts: string[]): boolean {
  return method === 'DELETE' && parts[0] === 'v1' && parts[1] === 'checkins' && parts.length === 3;
}

/** The flag is on only for the exact string '1'. Any other value stays off. */
export function checkinEnabled(env: DoorCheckinEnv | undefined): boolean {
  return env?.CHECKIN_ENABLED === '1';
}

type ResolvedMember = { id: string; familyId: string | null; locationId: string };

/**
 * Resolve the member from the client-supplied identifier, server-side. Accepts a
 * CRM member UUID (memberId) or a member code / QR token (memberToken | code |
 * memberKey) that maps to members.firebase_student_key. Returns null when the
 * identifier does not resolve to a real member — the caller rejects it.
 */
export async function resolveCheckinMember(pool: SqlPool, body: Record<string, unknown>): Promise<ResolvedMember | null> {
  const rawId = body.memberId == null ? '' : String(body.memberId).trim();
  if (rawId) {
    const id = assertUuid(rawId);
    const row = await pool.query(`select id, family_id, location_id from members where id = $1`, [id]);
    if (!row.rowCount) return null;
    return { id: String(row.rows[0].id), familyId: row.rows[0].family_id ? String(row.rows[0].family_id) : null, locationId: String(row.rows[0].location_id) };
  }
  const token = [body.memberToken, body.code, body.memberKey]
    .map(v => (v == null ? '' : String(v).trim()))
    .find(v => v.length > 0) || '';
  if (!token) throw new CrmError(400, 'no_member', 'Send a memberId or a member code.');
  const row = await pool.query(`select id, family_id, location_id from members where firebase_student_key = $1`, [token]);
  if (!row.rowCount) return null;
  return { id: String(row.rows[0].id), familyId: row.rows[0].family_id ? String(row.rows[0].family_id) : null, locationId: String(row.rows[0].location_id) };
}

const IN_THE_DOOR = ['active', 'trial', 'past_due'];

/**
 * True when the member has an active-enough membership that reaches this school,
 * by the membership's home location or an explicit cross-location grant. Trial
 * and past_due still get in the door; cancelled/hold/pending_cancel do not.
 */
export function hasActiveMembershipAt(pool: SqlPool, memberId: string, locationId: string): Promise<boolean> {
  return hasMembershipAt(pool, memberId, locationId, IN_THE_DOOR);
}

/** SQL that is true when this member has a membership in one of these statuses that reaches this school. */
function membershipReaches(member: string, location: string, statuses: string): string {
  return `exists (
       select 1
       from membership_members mm
       join memberships ms on ms.id = mm.membership_id
       left join membership_location_access a
         on a.membership_id = ms.id and a.location_id = ${location}
       where mm.member_id = ${member}
         and ms.status::text = any (${statuses})
         and (ms.location_id = ${location} or a.location_id = ${location})
     )`;
}

/** hasActiveMembershipAt for a whole list of bookings at once. */
export const activeMembershipSql = (member: string, location: string) => membershipReaches(member, location, `array['${IN_THE_DOOR.join("', '")}']`);

async function hasMembershipAt(pool: SqlPool, memberId: string, locationId: string, statuses: string[]): Promise<boolean> {
  const row = await pool.query(
    `select ${membershipReaches('$1', '$2', '$3::text[]')} as ok`,
    [memberId, locationId, statuses],
  );
  return row.rows[0]?.ok === true;
}

/** A family that gave notice still pays and still comes, through the last day. GymDesk may say the student was on hold when they gave it. */
async function leavingAt(pool: SqlPool, memberId: string, locationId: string, on: string): Promise<{ here: boolean; onHold: boolean }> {
  const row = (await pool.query(
    `/* hold-window */ select count(*)::int as leaving, coalesce(bool_or(m.status = 'hold'), false) as on_hold
       from membership_members mm
       join memberships ms on ms.id = mm.membership_id
       join members m on m.id = mm.member_id
      where mm.member_id = $1 and ms.status = 'pending_cancel' and (ms.ends_on is null or ms.ends_on >= $3::date)
        and (ms.location_id = $2 or exists (select 1 from membership_location_access a where a.membership_id = ms.id and a.location_id = $2))`,
    [memberId, locationId, on],
  )).rows[0];
  return { here: Number(row?.leaving) > 0, onHold: row?.on_hold === true };
}

export type VisitRefusalCode = 'inactive_membership' | 'membership_frozen' | 'waiver_required';

/**
 * Why this student may not check in at this school on this day, or null. The front desk, the
 * kiosk, and the automatic check-in all ask here, so none is stricter or looser than another.
 *
 * A known member with no membership reaching this school is refused, not silently recorded. A
 * student on hold is turned away unless staff say to let them in. A hold brought over from
 * GymDesk is only a membership status, with no row in holds. The waiver step is inert and
 * query-free while WAIVER_ENFORCEMENT_ENABLED is off.
 */
export async function visitRefusal(
  db: Sql, env: WaiverEnforcementEnv, visit: { memberId: string; locationId: string; on: string; staffOverride: boolean },
): Promise<CrmError | null> {
  const pool = db as SqlPool;
  let heldByStatus = false;
  if (!await hasActiveMembershipAt(pool, visit.memberId, visit.locationId)) {
    const leaving = await leavingAt(pool, visit.memberId, visit.locationId, visit.on);
    heldByStatus = leaving.onHold || await hasMembershipAt(pool, visit.memberId, visit.locationId, ['hold']);
    if (!heldByStatus && !leaving.here) return new CrmError(409, 'inactive_membership', 'That membership is not active at this school.');
  }
  const frozen = await membershipFrozenOn(pool, visit.memberId, visit.on, visit.locationId);
  if (holdBlocksVisit({ ...frozen, frozen: frozen.frozen || heldByStatus }, visit.staffOverride)) {
    return new CrmError(409, 'membership_frozen', 'That membership is on hold and cannot check in.');
  }
  const gate = await waiverGate(pool, env, visit.memberId);
  if (gate.enforced && !gate.allow) {
    return new CrmError(409, 'waiver_required', gate.reason || 'A required waiver is not signed for this member.');
  }
  return null;
}

/**
 * Record a live door check-in. Returns one of:
 *   recorded  — a new row was written.
 *   duplicate — the same member already punched this session/day; no new row.
 * Rejections (unknown member, no membership, bad location/session) throw CrmError.
 */
export async function recordCheckin(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>, env: DoorCheckinEnv & WaiverEnforcementEnv) {
  // Flag-off path is inert: refuse before any database work so nothing is written.
  if (!checkinEnabled(env)) {
    return { status: 503, body: { error: { code: 'checkin_disabled', message: 'Door check-in is not enabled.' } } };
  }
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);

  const locationId = body.locationId == null ? '' : String(body.locationId).trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');

  const source = body.source == null ? 'kiosk' : String(body.source).trim();
  if (!SOURCES.has(source)) throw new CrmError(400, 'bad_source', 'source must be kiosk, qr, manual, or staff.');

  const member = await resolveCheckinMember(pool, body);
  if (!member) throw new CrmError(404, 'unknown_member', 'That member is not recognized.');

  const refused = await visitRefusal(pool, env, { memberId: member.id, locationId, on: chicagoToday(), staffOverride: staffOverrideRequested(body) });
  if (refused) throw refused;

  // Optional class the arrival is for. Must belong to this school when given.
  let sessionId: string | null = null;
  if (body.sessionId != null && String(body.sessionId).trim() !== '') {
    sessionId = assertUuid(String(body.sessionId).trim());
    const session = await pool.query(`select location_id from class_sessions where id = $1`, [sessionId]);
    if (!session.rowCount || String(session.rows[0].location_id) !== locationId) throw new CrmError(404, 'not_found', 'Not found.');
  }
  const program = body.program == null || String(body.program).trim() === '' ? null : String(body.program).trim();

  const checkinOn = chicagoToday();
  // Deterministic idempotency guard: one punch per member per session, or per
  // member per school per day for a plain door punch.
  const dedupeKey = sessionId ? `sess:${member.id}:${sessionId}` : `day:${member.id}:${locationId}:${checkinOn}`;

  const inserted = await pool.query(
    `insert into checkins (member_id, family_id, location_id, checkin_on, source, class_session_id, program, dedupe_key)
     values ($1, $2, $3, $4::date, $5, $6, $7, $8)
     on conflict (dedupe_key) do nothing
     returning id, checked_in_at`,
    [member.id, member.familyId, locationId, checkinOn, source, sessionId, program, dedupeKey],
  );

  // Nobody is turned away for the number of classes. Staff see a note.
  const accessNote = await doorNote(pool, locationId, member.id, sessionId, checkinOn);
  const note = accessNote ? { accessNote } : {};
  if (inserted.rowCount) {
    return {
      status: 201,
      body: {
        result: 'recorded',
        id: String(inserted.rows[0].id),
        memberId: member.id,
        locationId,
        checkinOn,
        source,
        sessionId,
        checkedInAt: inserted.rows[0].checked_in_at,
        // Explicit: a door check-in records attendance only. It never charges and
        // never changes the billing anchor in this step.
        charged: false,
        ...note,
      },
    };
  }

  // Already punched: idempotent no-op. Surface the existing row, no new write.
  const existing = await pool.query(
    `select id, checked_in_at from checkins where dedupe_key = $1`,
    [dedupeKey],
  );
  return {
    status: 200,
    body: {
      result: 'duplicate',
      id: existing.rowCount ? String(existing.rows[0].id) : null,
      memberId: member.id,
      locationId,
      checkinOn,
      source,
      sessionId,
      checkedInAt: existing.rowCount ? existing.rows[0].checked_in_at : null,
      charged: false,
      ...note,
    },
  };
}

/**
 * Take back today's check-in, for the wrong brother or a double tap. A check-in from an
 * earlier day stays: rank progress and the billing start may already have used it.
 *
 * The first check-in can start a membership's billing (first-checkin-anchor.ts). That
 * start is taken back too, see moveAnchorOffVisit.
 */
export async function undoCheckin(pool: SqlPool, actor: Actor | null, checkinId: string, env: DoorCheckinEnv) {
  if (!checkinEnabled(env)) {
    return { status: 503, body: { error: { code: 'checkin_disabled', message: 'Door check-in is not enabled.' } } };
  }
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const id = assertUuid(checkinId);
  return withTx(pool, async client => {
    const found = await client.query(
      `select member_id, location_id, class_session_id, checkin_on::text as checkin_on from checkins where id = $1 for update`, [id],
    );
    const row = found.rows[0];
    if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'That check-in is no longer there.');
    if (row.checkin_on !== chicagoToday()) throw new CrmError(409, 'not_today', "Only today's check-ins can be undone.");
    await client.query(`delete from checkins where id = $1`, [id]);
    // Staff took it back after class started, so the automatic check-in leaves this student alone and
    // the class does not count: a reason the system gave still stands, and anyone else did not come.
    if (row.class_session_id) {
      await client.query(
        `update bookings b set auto_checkin_at = now(),
                status = case when b.status = 'booked' and b.auto_checkin_note is null and ${ORDINARY_CLASS} then 'no_show' else b.status end
           from class_sessions s
          where s.id = b.session_id and s.starts_at <= now() and b.session_id = $1 and b.member_id = $2`,
        [row.class_session_id, row.member_id],
      );
    }
    await moveAnchorOffVisit(client, String(row.member_id), String(row.checkin_on));
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id) values ($1, 'checkin.undo', 'member', $2)`,
      [actor.email, row.member_id],
    );
    return { status: 200, body: { undone: true, id, memberId: String(row.member_id) } };
  });
}
