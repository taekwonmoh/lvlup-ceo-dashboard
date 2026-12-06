/**
 * AI booking concierge ("Sensei"). An AI front desk that answers an inbound lead, qualifies
 * them, offers a trial booking link, and AUTO-PAUSES the moment a human staffer replies so
 * it never talks over your team. Configurable identity, tone, active hours and a follow-up
 * cap.
 *
 *   GET  /v1/concierge/config?location=   — read a school's config (staff)
 *   PUT  /v1/concierge/config             — upsert config; GATED
 *   POST /v1/concierge/handle             — ingest an inbound message → decision + draft reply
 *
 * The handle route is a PREVIEW while CONCIERGE_ENABLED is off (the shipped state): it
 * computes what the concierge WOULD do and drafts a reply, but PERSISTS NOTHING and SENDS
 * NOTHING. With the gate on it records thread state (pause, follow-up count, timestamps).
 * It never sends over a carrier here — delivery is a separate, gated layer — and the reply
 * text is a deterministic template; a live LLM is a certified go-live swap. Nothing charges.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';

export type ConciergeEnv = { CONCIERGE_ENABLED?: string };

export function conciergeEnabled(env: ConciergeEnv | undefined): boolean {
  return env?.CONCIERGE_ENABLED === '1';
}

export function isConciergeConfigPath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'PUT') && parts[0] === 'v1' && parts[1] === 'concierge' && parts[2] === 'config' && parts.length === 3;
}
export function isConciergeHandlePath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'concierge' && parts[2] === 'handle' && parts.length === 3;
}

// ---------------------------------------------------------------------------
// Pure decision + drafting (unit-testable, no DB)
// ---------------------------------------------------------------------------

export type ActiveHours = { always?: boolean; start?: string; end?: string };
export type ConciergeConfig = {
  enabled: boolean; channels: string[]; identity: string | null; tone: string;
  activeHours: ActiveHours; followupCap: number; bookingLink: string | null; offer: string | null;
};
export type ThreadState = {
  status: 'active' | 'paused' | 'closed';
  programInterest: string | null;
  followupCount: number;
  lastStaffReplyAt: string | null;
  lastBotReplyAt: string | null;
};
export type Decision = { action: 'reply' | 'pause' | 'skip'; reason: string };

/** True when HH:MM `now` is within the configured window (always-on config is always true). */
export function withinActiveHours(hours: ActiveHours, nowHHMM: string): boolean {
  if (!hours || hours.always) return true;
  const start = hours.start || '00:00';
  const end = hours.end || '23:59';
  if (!/^\d{2}:\d{2}$/.test(nowHHMM)) return true;
  // Simple same-day window (start <= now < end). Overnight windows fall back to open.
  if (start <= end) return nowHHMM >= start && nowHHMM < end;
  return true;
}

/** Whether a human replied after the concierge's last message (→ hand the thread over). */
export function staffTookOver(thread: ThreadState): boolean {
  if (!thread.lastStaffReplyAt) return false;
  if (!thread.lastBotReplyAt) return true;
  return new Date(thread.lastStaffReplyAt).getTime() > new Date(thread.lastBotReplyAt).getTime();
}

/** What the concierge should do with an inbound message. Pure. */
export function conciergeDecision(input: { config: ConciergeConfig; thread: ThreadState; nowHHMM: string }): Decision {
  const { config, thread } = input;
  if (!config.enabled) return { action: 'skip', reason: 'concierge_off_for_school' };
  if (thread.status === 'paused') return { action: 'skip', reason: 'thread_paused' };
  if (thread.status === 'closed') return { action: 'skip', reason: 'thread_closed' };
  if (staffTookOver(thread)) return { action: 'pause', reason: 'staff_took_over' };
  if (!withinActiveHours(config.activeHours, input.nowHHMM)) return { action: 'skip', reason: 'outside_active_hours' };
  if (thread.followupCount >= config.followupCap) return { action: 'skip', reason: 'followup_cap_reached' };
  return { action: 'reply', reason: 'ok' };
}

const PROGRAM_KEYWORDS: Array<[RegExp, string]> = [
  [/mini|preschool|3\s*year|4\s*year/i, 'Mini Tigers'],
  [/tiger/i, 'Tigers'],
  [/ninja/i, 'Go Ninja'],
  [/fit|box/i, 'Fitboxing'],
  [/taekwondo|tkd|karate|martial/i, 'Taekwondo'],
];

/** Detect a program of interest from an inbound message, or null. Pure. */
export function detectProgram(text: string): string | null {
  for (const [re, label] of PROGRAM_KEYWORDS) if (re.test(text)) return label;
  return null;
}

/**
 * The reply the concierge would send. Deterministic template (a live LLM swaps in at
 * go-live): greet + qualify when the program is unknown, else confirm + offer the trial
 * booking link. Pure.
 */
export function draftConciergeReply(input: { config: ConciergeConfig; thread: ThreadState; inboundText: string }): string {
  const program = input.thread.programInterest || detectProgram(input.inboundText);
  const link = input.config.bookingLink;
  const offer = input.config.offer ? ` ${input.config.offer}` : '';
  if (!program) {
    return `Hi! Thanks for reaching out.${offer} Which program are you interested in — Taekwondo, Tigers, Mini Tigers, or Go Ninja? Happy to get you booked for a free intro.`;
  }
  if (link) {
    return `Great — ${program} is a wonderful choice!${offer} You can grab a free intro time here: ${link}. Let me know if you have any questions!`;
  }
  return `Great — ${program} is a wonderful choice!${offer} What day works best for a free intro? I'll get you on the schedule.`;
}

// ---------------------------------------------------------------------------
// DB-backed config + handle
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: ConciergeConfig = {
  enabled: false, channels: ['portal'], identity: null, tone: 'friendly',
  activeHours: { always: true }, followupCap: 3, bookingLink: null, offer: null,
};

function rowToConfig(r: Record<string, unknown> | undefined): ConciergeConfig {
  if (!r) return { ...DEFAULT_CONFIG };
  return {
    enabled: r.enabled === true,
    channels: Array.isArray(r.channels) ? r.channels.map(String) : ['portal'],
    identity: r.identity == null ? null : String(r.identity),
    tone: r.tone == null ? 'friendly' : String(r.tone),
    activeHours: (r.active_hours && typeof r.active_hours === 'object') ? r.active_hours as ActiveHours : { always: true },
    followupCap: Number(r.followup_cap) || 0,
    bookingLink: r.booking_link == null ? null : String(r.booking_link),
    offer: r.offer == null ? null : String(r.offer),
  };
}

async function loadConfig(pool: Sql, locationId: string): Promise<ConciergeConfig> {
  try {
    const r = (await pool.query(`select enabled, channels, identity, tone, active_hours, followup_cap, booking_link, offer from concierge_config where location_id = $1`, [locationId])).rows[0];
    return rowToConfig(r);
  } catch (err) { rethrowDb(err); return { ...DEFAULT_CONFIG }; }
}

function clean(v: unknown, max: number): string { return String(v == null ? '' : v).trim().slice(0, max); }
function nowHHMM(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  // Chicago wall-clock, 24h.
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(/^24/, '00');
  } catch { return d.toISOString().slice(11, 16); }
}

export async function handleConciergeConfig(input: {
  method: string; search?: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: ConciergeEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = conciergeEnabled(input.env);

  if (input.method === 'GET') {
    const loc = clean(input.search?.get('location'), 40);
    if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Pass a valid school.');
    if (!canSeeLocation(input.actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
    return { status: 200, body: { config: await loadConfig(input.pool, loc), enabled, charged: false as const } };
  }

  // PUT — upsert (gated)
  const loc = clean(input.body.locationId ?? input.body.location, 40);
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Pass a valid school.');
  if (!canSeeLocation(input.actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  const followupCap = Math.max(0, Math.min(20, Math.round(Number(input.body.followupCap) || 0)));
  const channels = Array.isArray(input.body.channels) ? input.body.channels.map(c => clean(c, 20)).filter(Boolean).slice(0, 8) : ['portal'];
  const activeHours = (input.body.activeHours && typeof input.body.activeHours === 'object') ? input.body.activeHours : { always: true };

  if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };

  let saved: ConciergeConfig = { ...DEFAULT_CONFIG };
  try {
    const r = (await input.pool.query(
      `insert into concierge_config (location_id, enabled, channels, identity, tone, active_hours, followup_cap, booking_link, offer, updated_by)
       values ($1,$2,$3::text[],$4,$5,$6::jsonb,$7,$8,$9,$10)
       on conflict (location_id) do update set enabled=excluded.enabled, channels=excluded.channels, identity=excluded.identity,
         tone=excluded.tone, active_hours=excluded.active_hours, followup_cap=excluded.followup_cap, booking_link=excluded.booking_link,
         offer=excluded.offer, updated_by=excluded.updated_by, updated_at=now()
       returning enabled, channels, identity, tone, active_hours, followup_cap, booking_link, offer`,
      [loc, input.body.enabled === true, channels, clean(input.body.identity, 500) || null, clean(input.body.tone, 40) || 'friendly',
        JSON.stringify(activeHours), followupCap, clean(input.body.bookingLink, 300) || null, clean(input.body.offer, 300) || null, input.actor.email || null],
    )).rows[0];
    saved = rowToConfig(r);
  } catch (err) { rethrowDb(err); }
  return { status: 200, body: { config: saved, enabled: true as const, persisted: true as const, charged: false as const } };
}

export async function handleConciergeHandle(input: {
  actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: ConciergeEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = conciergeEnabled(input.env);
  const loc = clean(input.body.locationId ?? input.body.location, 40);
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Pass a valid school.');
  if (!canSeeLocation(input.actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  const channel = clean(input.body.channel, 20) || 'portal';
  const from = clean(input.body.from ?? input.body.fromAddress, 120);
  if (!from) throw new CrmError(400, 'no_from', 'A sender is required.');
  const text = clean(input.body.body ?? input.body.text, 4000);
  const contactKey = channel + ':' + from;

  const config = await loadConfig(input.pool, loc);

  // Load the thread state (or a fresh one). Staff-reply flag can be supplied for the preview.
  let thread: ThreadState = { status: 'active', programInterest: detectProgram(text), followupCount: 0, lastStaffReplyAt: null, lastBotReplyAt: null };
  let threadId: string | null = null;
  try {
    const r = (await input.pool.query(
      `select id, status, program_interest, followup_count, last_staff_reply_at, last_bot_reply_at from concierge_threads where location_id = $1 and contact_key = $2`,
      [loc, contactKey],
    )).rows[0];
    if (r) {
      threadId = String(r.id);
      thread = {
        status: (r.status === 'paused' || r.status === 'closed') ? r.status : 'active',
        programInterest: r.program_interest == null ? detectProgram(text) : String(r.program_interest),
        followupCount: Number(r.followup_count) || 0,
        lastStaffReplyAt: r.last_staff_reply_at ? String(r.last_staff_reply_at) : null,
        lastBotReplyAt: r.last_bot_reply_at ? String(r.last_bot_reply_at) : null,
      };
    }
  } catch (err) { rethrowDb(err); }
  // A caller may assert a staff reply just arrived (the live webhook sets this).
  if (input.body.staffReplied === true) thread.lastStaffReplyAt = new Date().toISOString();

  const decision = conciergeDecision({ config, thread, nowHHMM: nowHHMM(clean(input.body.now, 40) || undefined) });
  const draft = decision.action === 'reply' ? draftConciergeReply({ config, thread, inboundText: text }) : null;

  // PREVIEW: while the gate is off, persist nothing and send nothing.
  if (!enabled) {
    return { status: 200, body: { action: decision.action, reason: decision.reason, draft, enabled: false as const, persisted: false as const, sent: false as const, charged: false as const } };
  }

  // Gate on: record thread state. Still never sends over a carrier here (delivery is a
  // separate gated layer) — we record that the concierge replied / paused.
  try {
    const nextStatus = decision.action === 'pause' ? 'paused' : thread.status;
    const program = thread.programInterest || detectProgram(text);
    const bumpFollowup = decision.action === 'reply';
    if (threadId) {
      await input.pool.query(
        `update concierge_threads set status=$2, program_interest=$3,
           followup_count = followup_count + $4, last_bot_reply_at = case when $5 then now() else last_bot_reply_at end, updated_at = now()
         where id = $1`,
        [threadId, nextStatus, program, bumpFollowup ? 1 : 0, bumpFollowup],
      );
    } else {
      await input.pool.query(
        `insert into concierge_threads (location_id, contact_key, status, program_interest, followup_count, last_bot_reply_at)
         values ($1,$2,$3,$4,$5, case when $6 then now() else null end)`,
        [loc, contactKey, nextStatus, program, bumpFollowup ? 1 : 0, bumpFollowup],
      );
    }
  } catch (err) { rethrowDb(err); }

  return { status: 200, body: { action: decision.action, reason: decision.reason, draft, enabled: true as const, persisted: true as const, sent: false as const, charged: false as const } };
}
