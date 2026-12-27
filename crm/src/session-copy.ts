/**
 * Copy selected class sessions to other schools as one-off sessions.
 * Preview first. Never deletes or overwrites. Does not copy bookings.
 * LVLUP and Go Ninja stay separate unless allowCrossBrand is true.
 *
 * POST /v1/schedule/sessions/copy/preview
 * POST /v1/schedule/sessions/copy
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { assertUuid, withTx, type SqlPool } from './query.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function isSessionCopyPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'schedule' && parts[2] === 'sessions' && parts[3] === 'copy'
    && (parts.length === 4 || (parts.length === 5 && parts[4] === 'preview'));
}

function brandOf(locationId: string): 'goninja' | 'lvlup' {
  return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'lvlup';
}

/** Chicago wall time on a calendar day, kept across a daylight-saving change. */
export function chicagoLocal(day: string, hhmm: string): Date {
  let utc = Date.parse(`${day}T${hhmm}:00Z`);
  for (let i = 0; i < 4; i += 1) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(utc));
    const get = (type: string) => parts.find(part => part.type === type)?.value || '';
    const shownDay = `${get('year')}-${get('month')}-${get('day')}`;
    const shownTime = `${get('hour')}:${get('minute')}`;
    const wanted = Date.parse(`${day}T${hhmm}:00Z`);
    const got = Date.parse(`${shownDay}T${shownTime}:00Z`);
    if (wanted === got) break;
    utc += wanted - got;
  }
  return new Date(utc);
}

function staff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

type PlanRow = {
  sourceSessionId: string;
  sourceLocationId: string;
  targetLocationId: string;
  title: string;
  startsAt: string;
  endsAt: string;
  on: string;
  action: 'copy' | 'skip_duplicate' | 'skip_exists';
  reason: string | null;
};

async function plan(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<PlanRow[]> {
  const sessionIds = [...new Set((Array.isArray(body.sessionIds) ? body.sessionIds : []).map(id => String(id ?? '').trim()))];
  if (!sessionIds.length) throw new CrmError(400, 'bad_session', 'Pick at least one session.');
  sessionIds.forEach(id => assertUuid(id));
  const targets = [...new Set((Array.isArray(body.toLocationIds) ? body.toLocationIds : []).map(id => String(id ?? '').trim()))];
  if (!targets.length || targets.some(id => !isLocationId(id))) throw new CrmError(400, 'bad_location', 'Pick the schools to copy to.');
  const dates = (body.dates && typeof body.dates === 'object' ? body.dates : {}) as Record<string, string>;
  const allowCross = body.allowCrossBrand === true;
  const sessions = (await pool.query(
    `select id, location_id, title, starts_at, ends_at, capacity, status, program, waitlist_capacity,
            age_min, age_max, session_kind, fee_mode, price_cents, drop_in_cents
       from class_sessions where id = any($1::uuid[])`,
    [sessionIds],
  )).rows;
  if (sessions.length !== sessionIds.length) throw new CrmError(404, 'not_found', 'Not found.');
  const rows: PlanRow[] = [];
  for (const session of sessions) {
    const from = String(session.location_id);
    if (!canSeeLocation(actor, from)) throw new CrmError(404, 'not_found', 'Not found.');
    if (session.status === 'cancelled') throw new CrmError(409, 'canceled', 'A canceled session cannot be copied.');
    for (const to of targets) {
      if (!canSeeLocation(actor, to)) throw new CrmError(404, 'not_found', 'Not found.');
      if (to === from) continue;
      if (!allowCross && brandOf(from) !== brandOf(to)) {
        throw new CrmError(400, 'other_brand', 'Keep LVLUP and Go Ninja separate unless you choose both.');
      }
      const on = dates[String(session.id)] || dates[to] || '';
      let starts = new Date(session.starts_at);
      let ends = new Date(session.ends_at);
      if (on) {
        if (!DAY.test(on)) throw new CrmError(400, 'bad_date', 'Dates must be YYYY-MM-DD.');
        const time = starts.toLocaleTimeString('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hour12: false });
        const length = ends.getTime() - starts.getTime();
        starts = chicagoLocal(on, time);
        ends = new Date(starts.getTime() + length);
      }
      const exists = await pool.query(
        `select 1 from class_sessions
          where location_id = $1 and title = $2 and starts_at = $3 and status = 'scheduled' limit 1`,
        [to, session.title, starts.toISOString()],
      );
      const copied = await pool.query(
        `select 1 from crm_session_copies
          where source_session_id = $1 and target_location_id = $2 and target_starts_at = $3 limit 1`,
        [session.id, to, starts.toISOString()],
      );
      const skip = copied.rowCount ? 'skip_duplicate' : exists.rowCount ? 'skip_exists' : 'copy';
      rows.push({
        sourceSessionId: String(session.id),
        sourceLocationId: from,
        targetLocationId: to,
        title: String(session.title),
        startsAt: starts.toISOString(),
        endsAt: ends.toISOString(),
        on: on || new Date(session.starts_at).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }),
        action: skip,
        reason: skip === 'copy' ? null : skip === 'skip_duplicate' ? 'Already copied.' : 'A class with that name and time is already there.',
      });
    }
  }
  return rows;
}

export async function handleSessionCopy(input: {
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  if (!(await featureOn(input.pool, 'session_copy'))) {
    throw new CrmError(409, 'session_copy_off', 'Copying selected sessions is off.');
  }
  const actor = staff(input.actor);
  const rows = await plan(input.pool, actor, input.body);
  const preview = input.parts[4] === 'preview' || input.body.confirm !== true;
  if (preview) {
    return { status: 200, body: { preview: true, persisted: false, copies: rows, wouldCopy: rows.filter(row => row.action === 'copy').length } };
  }
  const created: { sourceSessionId: string; targetSessionId: string; targetLocationId: string }[] = [];
  await withTx(input.pool, async db => {
    for (const row of rows.filter(item => item.action === 'copy')) {
      const source = (await db.query(`select * from class_sessions where id = $1`, [row.sourceSessionId])).rows[0];
      const inserted = await db.query(
        `insert into class_sessions
           (template_id, location_id, title, starts_at, ends_at, capacity, status, program, waitlist_capacity,
            age_min, age_max, occurrence_on, session_kind, fee_mode, price_cents, drop_in_cents, desk_edited_at)
         values (null, $1, $2, $3, $4, $5, 'scheduled', $6, $7, $8, $9, $10::date, $11, $12, $13, $14, now())
         returning id`,
        [row.targetLocationId, source.title, row.startsAt, row.endsAt, source.capacity, source.program, source.waitlist_capacity || 0,
          source.age_min, source.age_max, row.on, source.session_kind, source.fee_mode, source.price_cents, source.drop_in_cents],
      );
      const targetId = String(inserted.rows[0].id);
      await db.query(
        `insert into crm_session_copies (source_session_id, target_session_id, source_location_id, target_location_id, target_starts_at, created_by)
         values ($1, $2, $3, $4, $5, $6)`,
        [row.sourceSessionId, targetId, row.sourceLocationId, row.targetLocationId, row.startsAt, actor.email],
      );
      created.push({ sourceSessionId: row.sourceSessionId, targetSessionId: targetId, targetLocationId: row.targetLocationId });
    }
  });
  await input.pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id) values ($1, 'session_copy', 'class_session', $2)`,
    [actor.email, created[0]?.targetSessionId || null],
  );
  return { status: 200, body: { preview: false, persisted: true, copied: created.length, created, skipped: rows.filter(row => row.action !== 'copy') } };
}
