/**
 * Staff Members pipeline (members-pipeline).
 *
 * The real backend for the staff Members view: ONE pipeline that runs
 * Leads -> Trials -> Active / On Hold / Canceled, grouped exactly as the owner's
 * mock describes:
 *
 *   Pipeline  : Leads  (website prospects, not yet a trial)
 *               Trials (a prospect with a booked or attended trial)
 *   Members   : Active, On Hold, Canceled (enrolled students)
 *
 * It builds on the schema that already exists and adds no new table or enum
 * (migration 059 only annotates existing rows):
 *   - Leads + Trials live on the `leads` table via `leads.pipeline_status`
 *       ('new' | 'trial_booked' | 'trial_attended' | 'converted' | 'lost').
 *       The owner's shorthand maps on: new = Lead, trial_booked / trial_attended
 *       = Trial, converted = enrolled, lost = dropped. Leads come from the
 *       lvlupma.com website form (see forms.ts submitPublicForm), which is why a
 *       lead carries the "lvlupma.com" source badge.
 *   - Active / On Hold / Canceled are `members.status` active / hold / cancelled.
 *
 * READS are always available (staff + location scoped). The WRITE transitions
 * are gated OFF behind MEMBERS_PIPELINE_WRITE_ENABLED (default '0'): with the flag
 * off a transition returns a disabled response and writes NOTHING. A card / phone
 * payload is rejected defensively on every entry point, gate or no gate.
 *
 * NOTHING here moves money. Placing a hold, canceling, converting a trial — none
 * of it charges a card, calls the Authorize.net gateway, writes an invoice, or
 * reconciles billing. Suspending and resuming billing for an On Hold member is the
 * (gated-off) billing engine's job; this board only records the status, the reason,
 * and the date. The richer holds / cancellation_requests tables (the approval +
 * notice-period workflow) are intentionally left untouched.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { familyHoldsNowSql } from './family-hold-now.ts';
import { gymdeskStillCharges } from './billing-price.ts';
import { chicagoToday } from './dates.ts';
import { endMembership, ownMemberships, restartMembership } from './billing-schedule.ts';
import { cancelNote, markRateNotKept, membershipCancelDates } from './cancel-policy.ts';
import { syncPipelineHold } from './membership-lifecycle.ts';
import { keepMemberships, scheduleMemberCancel } from './scheduled-cancel.ts';
import { CrmError } from './errors.ts';
import { adsConversionsEnabled, queueAdStage, type AdsEnv } from './ads-leads.ts';
import { copyLeadWaivers, matchHousehold, nameParts, saveStudent } from './enroll-household.ts';
import { requestsOfLeads, type RequestView } from './web-leads.ts';
import { classOfLeads, moveBookedClass, worksTheDesk, type LeadClass } from './first-class-desk.ts';
import { isFirstClassSchool } from './first-class-titles.ts';
import { dropIntroCredit } from './intro-credit.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { SIDE_LOCATIONS, sideOf } from './brand-side.ts';
import { ageOn } from './lead-birth.ts';
import { isSourceFilter, sourceFilterSql, sourceLabel, sourceValues } from './lead-source.ts';
import { leadNames, stageSql } from './lead-stage.ts';
import { leadColumns } from './lead-switch.ts';

// ===========================================================================
// Flag — WRITES gated OFF by default. READS need no flag.
// ===========================================================================

export type MembersPipelineEnv = { MEMBERS_PIPELINE_WRITE_ENABLED?: string } & AdsEnv;

/** The write flag is on only for the exact string '1'. Any other value stays off. */
export function membersPipelineWriteEnabled(env: MembersPipelineEnv | undefined): boolean {
  return env?.MEMBERS_PIPELINE_WRITE_ENABLED === '1';
}

// ===========================================================================
// Buckets and the funnel status mapping.
// ===========================================================================

export type PipelineBucket = 'leads' | 'trials' | 'active' | 'hold' | 'canceled';
const BUCKETS: readonly PipelineBucket[] = ['leads', 'trials', 'active', 'hold', 'canceled'];

/** Hold reasons mirror the live hold_reason enum. Never a new value. */
const HOLD_REASONS = new Set(['injury', 'travel', 'financial', 'schedule', 'other']);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type DispatchResult = { status: number; body: unknown };

// ===========================================================================
// Defensive guards.
// ===========================================================================

/**
 * Reject a card number or a phone field anywhere in the body. The pipeline never
 * accepts either — it is a status board, not a payment or contact-capture path.
 */
function assertCleanPayload(body: Record<string, unknown>): void {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  for (const key of Object.keys(body || {})) {
    if (/phone|sms|^tel$/i.test(key)) {
      throw new CrmError(400, 'phone_not_accepted', 'This endpoint does not collect phone numbers.');
    }
  }
}

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

/** When writes are gated off, a transition returns this 503 and touches nothing. */
function disabledResult(): DispatchResult {
  return { status: 503, body: { error: { code: 'members_pipeline_disabled', message: 'Pipeline edits are not enabled.' } } };
}

function assertDate(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!DATE_RE.test(text)) throw new CrmError(400, 'bad_date', `${field} must be a YYYY-MM-DD date.`);
  return text;
}

/**
 * Resolve the location scope for a read. A named location must be canonical and
 * visible to the actor. With no location, an admin sees every school and other
 * staff see only their granted schools.
 *   returns null  -> no location filter (admin, all schools)
 *   returns [...]  -> restrict to these location ids (possibly empty)
 */
function resolveScope(actor: Actor, location: string | undefined): string[] | null {
  const loc = (location || '').trim();
  if (loc) {
    if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
    return [loc];
  }
  if (actor.role === 'admin') return null;
  return actor.locationIds.slice();
}

// ===========================================================================
// Row shaping.
// ===========================================================================

type LeadRow = {
  id: string;
  location_id: string;
  pipeline_status: string;
  guardian_name: string | null;
  first_name: string | null;
  last_name: string | null;
  child_name: string | null;
  child_age: string | null;
  email: string | null;
  source: string | null;
  trial_on: string | Date | null;
  created_at: string | Date | null;
  guardian_first_name?: string | null;
  guardian_last_name?: string | null;
  birth_date?: string | null;
};

function dateText(value: string | Date | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/** The badge on a lead card: where the lead came from, in plain words. One list for every page, in lead-source.ts. */
function sourceBadge(source: string | null): string {
  return sourceLabel(source);
}

/** The student, else the parent. A placeholder an import wrote, such as "Website signup", is not a name. */
function leadDisplayName(row: LeadRow): string {
  const child = String(row.child_name || '').trim();
  const names = leadNames(row);
  if (child && names.student) return child;
  return names.student || names.parent || 'No name yet';
}

/** `contact` is false for a coach, who gets no parent's email here, as on Today. */
function leadView(row: LeadRow, firstClass: LeadClass | null, contact: boolean, asks: RequestView[] = []) {
  return {
    kind: 'lead' as const,
    id: String(row.id),
    locationId: String(row.location_id),
    pipelineStatus: String(row.pipeline_status),
    name: leadDisplayName(row),
    // The parent only when it is another name than the student's: an import often wrote one name in both boxes.
    guardianName: leadNames(row).parent || null,
    childAge: row.birth_date && ageOn(String(row.birth_date)) !== null ? String(ageOn(String(row.birth_date))) : row.child_age ? String(row.child_age) : null,
    birthDate: row.birth_date ? String(row.birth_date) : null,
    email: contact && row.email ? String(row.email) : null,
    source: row.source ? String(row.source) : null,
    sourceBadge: sourceBadge(row.source),
    trialOn: dateText(row.trial_on),
    firstClass,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    // What the family wrote on a website. Only when there is something.
    ...(asks.length ? { asks } : {}),
  };
}

type MemberRow = {
  id: string;
  family_id: string;
  location_id: string;
  first_name: string;
  last_name: string;
  status: string;
  program_label: string | null;
  rank_label: string | null;
  plan_name: string | null;
  hold_reason: string | null;
  hold_resume_on: string | Date | null;
  cancel_reason: string | null;
  canceled_on: string | Date | null;
  status_changed_at: string | Date | null;
  /** Set when every membership they still have is already set to end. */
  cancels_on?: string | Date | null;
  /** On hold today because the family placed a hold. */
  family_hold?: boolean;
  family_back_on?: string | null;
};

function memberRowView(row: MemberRow) {
  return {
    kind: 'member' as const,
    id: String(row.id),
    familyId: String(row.family_id),
    locationId: String(row.location_id),
    status: row.family_hold ? 'hold' : String(row.status),
    /** The family placed this hold, so it is changed on their hold and not with Resume. */
    familyHold: row.family_hold === true,
    name: [row.first_name, row.last_name].map(s => String(s || '').trim()).filter(Boolean).join(' '),
    programLabel: row.program_label ? String(row.program_label) : null,
    rankLabel: row.rank_label ? String(row.rank_label) : null,
    planName: row.plan_name ? String(row.plan_name) : null,
    holdReason: row.hold_reason ? String(row.hold_reason) : null,
    holdResumeOn: dateText((row.family_hold ? row.family_back_on : row.hold_resume_on) ?? null),
    cancelReason: row.cancel_reason ? String(row.cancel_reason) : null,
    canceledOn: dateText(row.canceled_on),
    cancelsOn: dateText(row.cancels_on ?? null),
    statusChangedAt: row.status_changed_at instanceof Date ? row.status_changed_at.toISOString() : row.status_changed_at,
  };
}

/** A student whose family put them on hold is Active on file and on hold today. */
export const STATUS_TODAY = `case when m.status::text = 'active' and away.member_id is not null then 'hold' else m.status::text end`;

const MEMBER_STATUS_OF: Record<string, string> = { active: 'active', hold: 'hold', canceled: 'cancelled' };

// ===========================================================================
// listPipeline — rows for one bucket + per-bucket counts for the sub-nav.
// ===========================================================================

export async function listPipeline(
  pool: SqlPool,
  actor: Actor | null,
  opts: { status?: string; location?: string; q?: string; eventId?: string; eventMode?: string; source?: string; side?: string | null; sort?: string },
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  // A query string may ride in as an object on the search params; guard it too.
  assertCleanPayload(opts as Record<string, unknown>);

  const bucket = (opts.status || 'leads').trim() as PipelineBucket;
  if (!BUCKETS.includes(bucket)) throw new CrmError(400, 'bad_status', 'Unknown pipeline status.');

  // The page says which side it is on. A Go Ninja page never lists an LVLUP lead, and the reverse.
  const side = sideOf(opts.side ?? null);
  let scope = resolveScope(staff, opts.location);
  if (side) {
    const mine: readonly string[] = SIDE_LOCATIONS[side];
    if (scope && scope.length === 1 && opts.location && !mine.includes(scope[0])) throw new CrmError(400, 'bad_side', 'That location is not on this side.');
    scope = (scope ?? [...mine]).filter(id => mine.includes(id) && canSeeLocation(staff, id));
  }
  const q = String(opts.q || '').trim();
  const like = q ? `%${q.replace(/[%_]/g, m => '\\' + m)}%` : null;

  // Optional event-registration segment. When an eventId is given, restrict the
  // listed students to those who HAVE ('registered') or HAVE NOT ('not_registered')
  // an active (non-cancelled) registration for that ONE event. With no eventId the
  // list matches current behavior (all students). Like the `q` search, this filters
  // the listed ROWS only; the per-bucket count badges stay bucket totals. Events are
  // native to the CRM (`event_registrations` ties a member OR a lead to an event), so
  // the same filter works for the lead/trial buckets and the member buckets.
  let eventId = '';
  let eventMode: 'registered' | 'not_registered' = 'registered';
  if (opts.eventId != null && String(opts.eventId).trim() !== '') {
    eventId = assertUuid(String(opts.eventId).trim());
    const mode = String(opts.eventMode ?? 'registered').trim().toLowerCase();
    if (mode !== 'registered' && mode !== 'not_registered') {
      throw new CrmError(400, 'bad_event_mode', "eventMode must be 'registered' or 'not_registered'.");
    }
    eventMode = mode;
  }

  /**
   * The parameterized EXISTS clause for the event-registration segment, keyed on the
   * member (`m.id`) or lead (`leads.id`) column. `param` is the already-pushed eventId
   * placeholder. A `cancelled` registration does not count as registered, so
   * `not_registered` includes someone whose only registration for this event was
   * cancelled. Pure string assembly — no value is interpolated.
   */
  const eventClauseFor = (idExpr: string, col: 'member_id' | 'lead_id', param: string): string => {
    const exists =
      `exists (select 1 from event_registrations er
                where er.${col} = ${idExpr} and er.event_id = ${param}::uuid
                  and er.status <> 'cancelled')`;
    return eventMode === 'registered' ? exists : `not ${exists}`;
  };

  // Location filter shared by every query. $1 = scope array or null.
  const locParams: unknown[] = [scope];
  const locFilter = '($1::text[] is null or location_id = any ($1::text[]))';

  // --- per-bucket counts (sub-nav badges) ---
  // A lead with a first class on the books counts under Trials, also when its stored stage was never
  // moved (lead-stage.ts). A lead that was merged into another one is in neither list.
  const hasLeadColumns = await leadColumns(pool);
  const notMergedSql = hasLeadColumns ? ' and l.merged_into_id is null' : '';
  const STAGE = stageSql('l');
  const leadCounts = await pool.query(
    `select
       count(*) filter (where stage = 'new') as leads,
       count(*) filter (where stage in ('trial_booked', 'trial_attended')) as trials
     from (select ${STAGE} as stage from leads l
            where ($1::text[] is null or l.location_id = any ($1::text[]))${notMergedSql}) staged`,
    locParams,
  );
  const memberCounts = await pool.query(
    `select
       count(*) filter (where status = 'active') as active,
       count(*) filter (where status = 'hold') as hold,
       count(*) filter (where status = 'cancelled') as canceled
     from (select m.location_id, ${STATUS_TODAY} as status from members m left join ${familyHoldsNowSql('$2::date')} away on away.member_id = m.id) today
     where ${locFilter}`,
    [...locParams, chicagoToday()],
  );
  const counts = {
    leads: Number(leadCounts.rows[0]?.leads || 0),
    trials: Number(leadCounts.rows[0]?.trials || 0),
    active: Number(memberCounts.rows[0]?.active || 0),
    hold: Number(memberCounts.rows[0]?.hold || 0),
    canceled: Number(memberCounts.rows[0]?.canceled || 0),
  };

  // --- rows for the requested bucket ---
  let rows: unknown[];
  if (bucket === 'leads' || bucket === 'trials') {
    const statusList = bucket === 'leads' ? ['new'] : ['trial_booked', 'trial_attended'];
    const params: unknown[] = [scope, statusList, like];
    const contact = worksTheDesk(staff);
    let eventClause = '';
    if (eventId) {
      params.push(eventId);
      eventClause = `\n         and ${eventClauseFor('l.id', 'lead_id', '$' + params.length)}`;
    }
    const sourceKey = String(opts.source || '').trim().toLowerCase();
    let sourceClause = '';
    if (sourceKey) {
      if (!isSourceFilter(sourceKey)) throw new CrmError(400, 'bad_source', 'Unknown lead source filter.');
      params.push(sourceValues(sourceKey));
      sourceClause = `\n         and ${sourceFilterSql(sourceKey, 'l.source', '$' + params.length)}`;
    }
    // A phone number is found by its digits, however it was typed. Only for a login that sees contact details.
    const digits = q.replace(/\D/g, '');
    let phoneClause = '';
    if (contact && like && digits.length >= 3 && digits.length <= 11) {
      params.push(`%${digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits}%`);
      phoneClause = ` or regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g') like $${params.length}`;
    }
    const sortKey = String(opts.sort || '').trim().toLowerCase();
    const NEXT_AT = `(select min(ns.starts_at) from bookings nb join class_sessions ns on ns.id = nb.session_id
                       where nb.lead_id = l.id and nb.kind = 'trial' and nb.status = 'booked' and ns.status = 'scheduled' and ns.starts_at > now() - interval '1 day')`;
    const NAME = `lower(coalesce(nullif(btrim(l.child_name), ''), nullif(btrim(concat_ws(' ', l.first_name, l.last_name)), ''), l.guardian_name, ''))`;
    const ORDERS: Record<string, string> = {
      '': `coalesce(l.trial_on, (l.created_at at time zone 'America/Chicago')::date) desc nulls last, l.created_at desc`,
      newest: `l.created_at desc, l.id`,
      oldest: `l.created_at asc, l.id`,
      name: `${NAME}, l.created_at desc`,
      // The next thing on the calendar first: the soonest first class, then the leads nobody has booked yet, newest first.
      next: `${NEXT_AT} asc nulls last, l.trial_on asc nulls last, l.created_at desc`,
    };
    if (!Object.hasOwn(ORDERS, sortKey)) throw new CrmError(400, 'bad_sort', 'Unknown sort order.');
    const r = await pool.query(
      `select l.id, l.location_id, ${STAGE} as pipeline_status, l.guardian_name, l.first_name, l.last_name,
              l.child_name, l.child_age, l.email, l.source, l.trial_on, l.created_at, l.guardian_first_name, l.guardian_last_name${hasLeadColumns ? ', l.birth_date::text as birth_date' : ''}
       from leads l
       where ($1::text[] is null or l.location_id = any ($1::text[]))${notMergedSql}
         and ${STAGE} = any ($2::text[])
         and ($3::text is null
              or l.guardian_name ilike $3 or l.first_name ilike $3 or l.last_name ilike $3
              or l.child_name ilike $3 or concat_ws(' ', l.first_name, l.last_name) ilike $3
              or concat_ws(' ', l.guardian_first_name, l.guardian_last_name) ilike $3${contact ? ' or l.email ilike $3 or l.secondary_email ilike $3' : ''}${phoneClause})${sourceClause}${eventClause}
       order by ${ORDERS[sortKey]}
       limit 500`,
      params,
    );
    const found = r.rows as LeadRow[];
    const classes = await classOfLeads(pool, found.filter(row => isFirstClassSchool(row.location_id)).map(row => String(row.id)));
    const asks = contact ? await requestsOfLeads(pool, found.map(row => String(row.id))) : new Map<string, RequestView[]>();
    rows = found.map(row => leadView(row, classes.get(String(row.id)) || null, contact, asks.get(String(row.id))));
  } else {
    const memberStatus = MEMBER_STATUS_OF[bucket];
    const params: unknown[] = [scope, memberStatus, like, chicagoToday()];
    let eventClause = '';
    if (eventId) {
      params.push(eventId);
      eventClause = `\n         and ${eventClauseFor('m.id', 'member_id', '$' + params.length)}`;
    }
    const r = await pool.query(
      `select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.status,
              m.program_label, m.rank_label, m.hold_reason, m.hold_resume_on,
              m.cancel_reason, m.canceled_on, m.status_changed_at,
              m.status::text = 'active' and away.member_id is not null as family_hold, away.back_on as family_back_on,
              (select p.name from membership_members mm
                 join memberships ms on ms.id = mm.membership_id
                 join plans p on p.id = ms.plan_id
                where mm.member_id = m.id
                order by case when ms.status in ('active', 'past_due') then 0 else 1 end, ms.started_on desc nulls last
                limit 1) as plan_name,
              (select max(sc.effective_on)::text from membership_members mm
                 join memberships ms on ms.id = mm.membership_id and ms.status::text in ('trial', 'active', 'hold', 'past_due', 'pending_cancel')
                 left join scheduled_cancellations sc on sc.membership_id = ms.id and sc.status = 'scheduled'
                where mm.member_id = m.id
               having bool_and(sc.id is not null)) as cancels_on
       from members m
       left join ${familyHoldsNowSql('$4::date')} away on away.member_id = m.id
       where ($1::text[] is null or m.location_id = any ($1::text[]))
         and ${STATUS_TODAY} = $2
         and ($3::text is null or m.first_name ilike $3 or m.last_name ilike $3)${eventClause}
       order by m.last_name, m.first_name
       limit 5000`,
      params,
    );
    rows = (r.rows as MemberRow[]).map(memberRowView);
  }

  return {
    status: 200,
    body: {
      status: bucket,
      scope: scope === null ? null : scope,
      counts,
      rows,
      eventFilter: eventId ? { eventId, mode: eventMode } : null,
      readOnly: true,
      live: false,
    },
  };
}

// ===========================================================================
// Transitions. Each validates the move, is idempotent, and moves NO money.
// ===========================================================================

async function loadLeadForWrite(pool: SqlPool, actor: Actor, leadId: string): Promise<LeadRow & { converted_member_id: string | null }> {
  const id = assertUuid(leadId);
  const r = await pool.query(
    `select id, location_id, pipeline_status, guardian_name, guardian_first_name, guardian_last_name, first_name, last_name,
            child_name, child_age, email, phone, source, trial_on, created_at, converted_member_id
     from leads where id = $1`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = r.rows[0] as LeadRow & { converted_member_id: string | null };
  if (!canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

async function loadMemberForWrite(pool: SqlPool, actor: Actor, memberId: string): Promise<MemberRow> {
  const id = assertUuid(memberId);
  const r = await pool.query(
    `select id, family_id, location_id, first_name, last_name, status,
            program_label, rank_label, hold_reason, hold_resume_on,
            cancel_reason, canceled_on, status_changed_at
     from members where id = $1`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = r.rows[0] as MemberRow;
  if (!canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

/** POST /v1/members/pipeline/book-trial — a lead books a trial (new -> trial_booked). */
export async function bookTrial(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  if (!membersPipelineWriteEnabled(env)) return disabledResult();

  const row = await loadLeadForWrite(pool, staff, String(body.leadId ?? body.lead_id ?? ''));
  const trialOn = assertDate(body.trialOn ?? body.trial_on, 'trialOn');
  const current = String(row.pipeline_status);

  if (current !== 'new' && current !== 'trial_booked') {
    throw new CrmError(409, 'bad_transition', `A ${current} lead cannot book a trial.`);
  }
  const idempotent = current === 'trial_booked' && dateText(row.trial_on) === trialOn;
  // A lead with a real class gets the real class moved, or the roster and the lead would disagree.
  if (!idempotent) {
    const moved = await moveBookedClass(pool, staff, String(row.id), String(row.location_id), trialOn);
    if (moved) return { status: 200, body: { leadId: String(row.id), pipelineStatus: 'trial_booked', trialOn, idempotent: false, charged: false } };
  }
  if (!idempotent) {
    await pool.query(
      `update leads set pipeline_status = 'trial_booked', trial_on = $2::date where id = $1`,
      [row.id, trialOn],
    );
    if (adsConversionsEnabled(env)) {
      try {
        await queueAdStage(pool, {
          leadId: String(row.id),
          locationId: String(row.location_id),
          stage: 'trial',
          actionSource: 'system_generated',
          email: row.email,
        });
      } catch (err) {
        if (err instanceof CrmError) throw err;
      }
    }
  }
  return { status: 200, body: { leadId: String(row.id), pipelineStatus: 'trial_booked', trialOn, idempotent, charged: false } };
}

/**
 * A lead row carrying the fields the member-creation transaction needs. Both
 * `convertTrial` here and `convertWithPlan` (conversion-enroll.ts) build a member
 * from one of these, so the member-creation SQL lives in ONE place.
 */
export type ConvertibleLead = {
  id: string;
  location_id: string;
  first_name: string | null;
  last_name: string | null;
  child_name: string | null;
  guardian_name: string | null;
  guardian_first_name?: string | null;
  guardian_last_name?: string | null;
  email: string | null;
  phone?: string | null;
};

/**
 * Find or create the family + guardian + member for a converting lead and flip the lead
 * to `converted`, inside the caller's transaction, through the shared household
 * match (enroll-household.ts). This sets up NO billing and moves NO money — attaching a plan and setting
 * up (gated-off) recurring billing is conversion-enroll.ts's job. Returns the new
 * member id and its family id. The caller owns the transaction and idempotency (a
 * lead already `converted` should not reach here).
 */
export async function insertConvertedMember(client: Sql, row: ConvertibleLead): Promise<{ memberId: string; familyId: string; enrolledAt: string }> {
  const name = leadToMemberName(row);
  const parent = nameParts(row.guardian_name);
  const { familyId } = await matchHousehold(client, {
    first: String(row.guardian_first_name || '').trim() || parent.first,
    last: String(row.guardian_last_name || '').trim() || parent.last,
    email: String(row.email || '').trim(),
    phone: String(row.phone || ''),
  }, [name.first, name.last].join(' '));
  const { memberId, enrolledAt } = await saveStudent(client, familyId, String(row.location_id), { ...name, birthDate: null });
  await copyLeadWaivers(client, row.id, familyId, memberId, String(row.location_id));
  await client.query(
    `update leads set pipeline_status = 'converted', converted_member_id = $2 where id = $1`,
    [row.id, memberId],
  );
  return { memberId, familyId, enrolledAt };
}

export function leadToMemberName(row: ConvertibleLead): { first: string; last: string } {
  const first = String(row.first_name || '').trim();
  const last = String(row.last_name || '').trim();
  if (first) return { first, last: last || first };
  const child = String(row.child_name || '').trim();
  if (child) {
    const parts = child.split(/\s+/);
    return { first: parts[0], last: parts.slice(1).join(' ') || parts[0] };
  }
  const guardian = String(row.guardian_name || '').trim();
  if (guardian) {
    const parts = guardian.split(/\s+/);
    return { first: parts[0], last: parts.slice(1).join(' ') || parts[0] };
  }
  return { first: 'Member', last: 'Member' };
}

/** POST /v1/members/pipeline/convert — convert a trial into an active member. */
export async function convertTrial(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  if (!membersPipelineWriteEnabled(env)) return disabledResult();

  const row = await loadLeadForWrite(pool, staff, String(body.leadId ?? body.lead_id ?? ''));
  const current = String(row.pipeline_status);

  // Already converted -> idempotent return of the member it became.
  if (current === 'converted' && row.converted_member_id) {
    return {
      status: 200,
      body: { leadId: String(row.id), memberId: String(row.converted_member_id), pipelineStatus: 'converted', idempotent: true, charged: false },
    };
  }
  if (current !== 'trial_booked' && current !== 'trial_attended') {
    throw new CrmError(409, 'bad_transition', `A ${current} lead cannot be converted — book a trial first.`);
  }

  let memberId = '';
  try {
    memberId = (await withTx(pool, async (client: Sql) => insertConvertedMember(client, row))).memberId;
  } catch (err) {
    rethrowDb(err);
  }
  try {
    const { afterLeadEnrolled } = await import('./first-class-followups.ts');
    await afterLeadEnrolled(pool, String(row.id));
  } catch {
    /* the member is already saved */
  }
  if (adsConversionsEnabled(env)) {
    try {
      await queueAdStage(pool, {
        leadId: String(row.id),
        locationId: String(row.location_id),
        stage: 'enrolled',
        actionSource: 'system_generated',
        email: row.email,
      });
    } catch (err) {
      if (err instanceof CrmError) throw err;
    }
  }

  return {
    status: 201,
    body: { leadId: String(row.id), memberId, pipelineStatus: 'converted', idempotent: false, charged: false },
  };
}

/** POST /v1/members/pipeline/hold — place an active member On Hold. No billing change. */
export async function placeHold(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  if (!membersPipelineWriteEnabled(env)) return disabledResult();

  const row = await loadMemberForWrite(pool, staff, String(body.memberId ?? body.member_id ?? ''));
  const current = String(row.status);

  const reason = String(body.reason ?? '').trim().toLowerCase();
  if (!HOLD_REASONS.has(reason)) {
    throw new CrmError(400, 'bad_reason', 'reason must be injury, travel, financial, schedule, or other.');
  }
  const resumeOn = body.resumeOn == null && body.resume_on == null
    ? null
    : assertDate(body.resumeOn ?? body.resume_on, 'resumeOn');

  if (current !== 'active' && current !== 'hold') {
    throw new CrmError(409, 'bad_transition', `A ${current} member cannot be placed on hold.`);
  }
  const idempotent = current === 'hold'
    && String(row.hold_reason || '') === reason
    && dateText(row.hold_resume_on) === resumeOn;
  if (!idempotent) {
    // One transaction: a hold the school's limits refuse must not leave the member marked on hold.
    await withTx(pool, async client => {
      await client.query(
        `update members
         set status = 'hold', hold_reason = $2, hold_resume_on = $3::date,
             cancel_reason = null, canceled_on = null, status_changed_at = now()
         where id = $1`,
        [row.id, reason, resumeOn],
      );
      await syncPipelineHold(client, {
        memberId: String(row.id),
        actorEmail: staff.email,
        action: 'hold',
        reason,
        resumeOn,
        wasOnHold: current === 'hold',
        today: chicagoToday(),
      });
    });
  }
  return {
    status: 200,
    body: {
      memberId: String(row.id), status: 'hold', holdReason: reason, holdResumeOn: resumeOn, idempotent, charged: false,
      nextBillOn: resumeOn && await nextBillOn(pool, String(row.id)),
      gymdeskCharges: await gymdeskStillCharges(pool, { memberId: String(row.id) }),
    },
  };
}

/** POST /v1/members/pipeline/resume — resume an On Hold member (hold -> active). */
export async function resumeHold(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  if (!membersPipelineWriteEnabled(env)) return disabledResult();

  const row = await loadMemberForWrite(pool, staff, String(body.memberId ?? body.member_id ?? ''));
  const current = String(row.status);

  if (current === 'active') {
    const membershipActive = await hasActiveMembership(pool, String(row.id));
    return { status: 200, body: { memberId: String(row.id), status: 'active', membershipActive, nextBillOn: await nextBillOn(pool, String(row.id)), gymdeskCharges: await gymdeskStillCharges(pool, { memberId: String(row.id) }), idempotent: true, charged: false } };
  }
  if (current !== 'hold') {
    throw new CrmError(409, 'bad_transition', `A ${current} member is not on hold.`);
  }
  const membershipActive = await withTx(pool, async client => {
    await client.query(
      `update members
       set status = 'active', hold_reason = null, hold_resume_on = null, status_changed_at = now()
       where id = $1`,
      [row.id],
    );
    await syncPipelineHold(client, {
      memberId: String(row.id),
      actorEmail: staff.email,
      action: 'resume',
      wasOnHold: true,
      today: chicagoToday(),
    });
    return hasActiveMembership(client, String(row.id));
  });
  return { status: 200, body: { memberId: String(row.id), status: 'active', membershipActive, nextBillOn: await nextBillOn(pool, String(row.id)), gymdeskCharges: await gymdeskStillCharges(pool, { memberId: String(row.id) }), idempotent: false, charged: false } };
}

/** So the desk says "Off hold" only when the student can really train again. */
async function hasActiveMembership(db: Sql, memberId: string): Promise<boolean> {
  const found = await db.query(
    `/* hold-billing */
     select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id
      where mm.member_id = $1 and ms.status in ('active', 'trial', 'past_due', 'pending_cancel') limit 1`,
    [memberId],
  );
  return Boolean(found.rowCount);
}

/** The next payment date on file, so the desk is told it instead of being sent to look. */
async function nextBillOn(db: Sql, memberId: string): Promise<string | null> {
  const row = (await db.query(
    `/* hold-billing */
     select min(coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on))::text as next_on
       from imported_billing_schedules s join membership_members mm on mm.membership_id = s.membership_id
      where mm.member_id = $1 and s.schedule_status = 'active'
        and not exists (select 1 from scheduled_cancellations sc where sc.membership_id = s.membership_id and sc.status = 'scheduled'
                         and sc.effective_on <= coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on))`,
    [memberId],
  )).rows[0];
  return row?.next_on ? String(row.next_on) : null;
}

/** POST /v1/members/pipeline/cancel — cancel a member. Status + reason + date only. */
export async function cancelMember(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  if (!membersPipelineWriteEnabled(env)) return disabledResult();

  const row = await loadMemberForWrite(pool, staff, String(body.memberId ?? body.member_id ?? ''));
  const current = String(row.status);

  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new CrmError(400, 'bad_reason', 'A cancel reason is required.');
  if (reason.length > 500) throw new CrmError(400, 'bad_reason', 'The cancel reason is too long.');
  const todayForDefault = chicagoToday();
  let defaultLastDay = todayForDefault;
  let cancelNoteText = cancelNote(todayForDefault);
  try {
    const own = await ownMemberships(pool, String(row.id), ['trial', 'active', 'hold', 'past_due', 'pending_cancel']);
    if (own[0]) {
      const dates = await membershipCancelDates(pool, own[0], todayForDefault);
      if (dates.flexOrMonthly) defaultLastDay = dates.lastDay;
      cancelNoteText = cancelNote(defaultLastDay);
    }
  } catch {
    // The pipeline mock has no membership dates. The live desk always does.
  }
  const canceledOn = body.canceledOn == null && body.canceled_on == null
    ? defaultLastDay
    : assertDate(body.canceledOn ?? body.canceled_on, 'canceledOn');

  if (current === 'cancelled') {
    return {
      status: 200,
      body: { memberId: String(row.id), status: 'cancelled', cancelReason: row.cancel_reason ? String(row.cancel_reason) : reason, canceledOn: dateText(row.canceled_on) ?? canceledOn, idempotent: true, charged: false },
    };
  }
  if (current !== 'active' && current !== 'hold') {
    throw new CrmError(409, 'bad_transition', `A ${current} member cannot be canceled.`);
  }
  const today = chicagoToday();
  if (canceledOn > today) {
    const scheduled = await scheduleMemberCancel(pool, {
      memberId: String(row.id), locationId: String(row.location_id), effectiveOn: canceledOn, reason, actorEmail: staff.email, today,
    });
    if (!scheduled) throw new CrmError(409, 'no_membership', 'This member has no membership to end later. Cancel them on the day they leave.');
    return {
      status: 200,
      body: { memberId: String(row.id), status: current, scheduled: true, cancelReason: reason, canceledOn, lastDay: canceledOn, note: cancelNote(canceledOn), idempotent: false, charged: false },
    };
  }
  // Asked first: afterwards there is no plan left to ask about.
  const gymdeskCharges = await gymdeskStillCharges(pool, { memberId: String(row.id) });
  await withTx(pool, async client => {
    for (const membershipId of await ownMemberships(client, String(row.id), ['trial', 'active', 'hold', 'past_due', 'pending_cancel'])) {
      await endMembership(client, { membershipId, endsOn: canceledOn, today });
      await dropIntroCredit(client, { membershipId, by: staff.email });
      await markRateNotKept(client, membershipId);
    }
    await client.query(
      `update members
       set status = 'cancelled', cancel_reason = $2, canceled_on = $3::date,
           hold_reason = null, hold_resume_on = null, status_changed_at = now()
       where id = $1`,
      [row.id, reason, canceledOn],
    );
  });
  // Siblings on the same membership keep it, at the same price, until staff change it.
  const shared = await pool.query(
    `select ms.id from memberships ms join membership_members mm on mm.membership_id = ms.id
      where mm.member_id = $1 and ms.status::text in ('active', 'hold', 'past_due', 'pending_cancel')`,
    [row.id],
  );
  return {
    status: 200,
    body: {
      memberId: String(row.id), status: 'cancelled', cancelReason: reason, canceledOn, lastDay: canceledOn, note: cancelNoteText, idempotent: false, charged: false,
      sharedMembershipIds: shared.rows.map(item => String(item.id)),
      gymdeskCharges,
    },
  };
}

/** POST /v1/members/pipeline/keep — a last day was set and the student is staying. Uses the same switch that let the desk set it. */
export async function keepMember(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  if (!membersPipelineWriteEnabled(env)) return disabledResult();
  const row = await loadMemberForWrite(pool, staff, String(body.memberId ?? body.member_id ?? ''));
  await keepMemberships(pool, { memberId: String(row.id), actor: staff, today: chicagoToday() });
  return { status: 200, body: { memberId: String(row.id), status: String(row.status), kept: true, nextBillOn: await nextBillOn(pool, String(row.id)), charged: false } };
}

/** POST /v1/members/pipeline/reactivate — reactivate a canceled member (cancelled -> active). */
export async function reactivate(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  if (!membersPipelineWriteEnabled(env)) return disabledResult();

  const row = await loadMemberForWrite(pool, staff, String(body.memberId ?? body.member_id ?? ''));
  const current = String(row.status);

  if (current === 'active') {
    return { status: 200, body: { memberId: String(row.id), status: 'active', idempotent: true, charged: false } };
  }
  if (current !== 'cancelled') {
    throw new CrmError(409, 'bad_transition', `A ${current} member cannot be reactivated.`);
  }
  const nextBillOn = await withTx(pool, async client => {
    await client.query(
      `update members
       set status = 'active', cancel_reason = null, canceled_on = null, status_changed_at = now()
       where id = $1`,
      [row.id],
    );
    // Only the membership that ended last comes back, not every plan they ever had.
    const last = (await client.query(
      `select ms.id::text as id from memberships ms join membership_members mm on mm.membership_id = ms.id
        where mm.member_id = $1 and ms.status = 'cancelled'
          and not exists (select 1 from memberships o join membership_members om on om.membership_id = o.id
                           where om.member_id = $1 and o.status::text in ('active', 'past_due', 'hold', 'pending_cancel'))
        order by ms.ends_on desc nulls last, ms.started_on desc, ms.id limit 1`,
      [row.id],
    )).rows[0];
    return last ? restartMembership(client, { membershipId: last.id, today: chicagoToday() }) : null;
  });
  return { status: 200, body: { memberId: String(row.id), status: 'active', nextBillOn, idempotent: false, charged: false } };
}

// ===========================================================================
// Route — GET /v1/members/pipeline, POST /v1/members/pipeline/<action>.
// ===========================================================================

const ACTIONS: Record<string, (pool: SqlPool, actor: Actor | null, body: Record<string, unknown>, env: MembersPipelineEnv) => Promise<DispatchResult>> = {
  'book-trial': bookTrial,
  convert: convertTrial,
  hold: placeHold,
  resume: resumeHold,
  cancel: cancelMember,
  keep: keepMember,
  reactivate,
};

export function isMembersPipelinePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'members' || parts[2] !== 'pipeline') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 4) return method === 'POST' && parts[3] in ACTIONS;
  return false;
}

export async function handleMembersPipeline(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: MembersPipelineEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (ctx.parts.length === 3) {
    return listPipeline(ctx.pool, ctx.actor, {
      status: ctx.search.get('status') || undefined,
      location: ctx.search.get('locationId') || ctx.search.get('location') || undefined,
      q: ctx.search.get('q') || undefined,
      eventId: ctx.search.get('eventId') || undefined,
      eventMode: ctx.search.get('eventMode') || undefined,
      source: ctx.search.get('source') || undefined,
      side: ctx.search.get('side'),
      sort: ctx.search.get('sort') || undefined,
    });
  }
  const handler = ACTIONS[ctx.parts[3]];
  return handler(ctx.pool, ctx.actor, ctx.body, ctx.env);
}
