/**
 * Grokbot -> ATA belt-testing promotion hook (CRM side only).
 *
 * The owner's ask: after a belt testing, a button in the CRM activates one of
 * their Grok agents to process the promotion(s) on atamartialarts.com. The CRM
 * side is exactly two pieces, and nothing more:
 *
 *   1. EMIT a SIGNED JOB describing the promotion(s): for each promoted student —
 *      member id, name, from_rank -> to_rank, test date, location, and the ATA
 *      membership number (migration 051 `members.ata_membership_number`). The
 *      payload is canonicalized and signed with an HMAC (the same construction
 *      style as the inbound Authorize.net webhook in src/authnet-webhook.ts). The
 *      build + sign step is PURE and testable with no network.
 *   2. Expose a STATUS CALLBACK the agent calls back with progress/result. The
 *      callback is verified by its HMAC signature over the raw body (NOT a user
 *      session) and is idempotent on the agent's `callbackId`.
 *
 * The AGENT and the ATA automation are Mike's side and OUT OF SCOPE. This module
 * builds and records; it does not drive atamartialarts.com.
 *
 * Posture — gated OFF, no outbound while off:
 *   - `GROK_ATA_ENABLED` defaults to '0'. With it OFF, `emitPromotionJob` RECORDS
 *     the job as `queued` and returns. It performs NO outbound dispatch. This
 *     module imports NO HTTP client / fetch wrapper, so there is no code path from
 *     an emit to an external host while the flag is off. The ON (future) path is
 *     the ONLY place a dispatch could happen, and even then it calls an injected
 *     `dispatch` dependency — never a hard-coded live URL — so tests never hit a
 *     real endpoint.
 *   - A job is a RECORD. Nothing here charges a card, calls a gateway, moves money,
 *     writes a membership, or reconciles billing. There are no money fields.
 *   - The signing secret (`GROK_ATA_SIGNING_SECRET`) is required to sign/verify.
 *     Absent ⇒ emit is `grok_ata_unconfigured` (503) and the callback route is
 *     disabled (404), mirroring the authnet webhook's "no key ⇒ dark" posture. The
 *     secret is never echoed in a response (its env name ends in SECRET ⇒ redacted).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import {
  nextRank,
  normalizeSystem,
  rankByKey,
  rankIndex,
  type BeltSystem,
} from './rank.ts';

// ===========================================================================
// Env gate
// ===========================================================================

export type GrokAtaEnv = {
  /** Default '0'. On ('1') lets the emit path request a dispatch (via an injected
   *  dependency) and turns no outbound call on by itself. Off records `queued`. */
  GROK_ATA_ENABLED?: string;
  /** HMAC signing secret for the emitted job and the inbound callback. Absent ⇒
   *  emit is unconfigured and the callback route is disabled. Never echoed. */
  GROK_ATA_SIGNING_SECRET?: string;
} | null | undefined;

/** True only when the dispatch path is explicitly enabled. */
export function grokAtaEnabled(env: GrokAtaEnv): boolean {
  return !!env && env.GROK_ATA_ENABLED === '1';
}

// ===========================================================================
// Signing — HMAC-SHA256 over the canonical payload (authnet-webhook style)
// ===========================================================================

/** Hex HMAC-SHA256 of the canonical string under the secret. */
export function signPayload(canonical: string, secret: string): string {
  return createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

/**
 * Constant-time, case-insensitive hex equality. Both sides lower-cased, then
 * compared with `timingSafeEqual`. A length mismatch short-circuits (a SHA-256 hex
 * digest is always 64 chars, so the only thing a length check can leak is a
 * wrong-shaped signature). Mirrors `hexEqualConstantTime` in authnet-webhook.ts.
 */
function hexEqualConstantTime(a: string, b: string): boolean {
  const left = Buffer.from(String(a).toLowerCase(), 'utf8');
  const right = Buffer.from(String(b).toLowerCase(), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Verify a provided signature against the canonical body. Tolerates a `sha256=`
 * prefix (any case). Returns false — never throws — on a missing secret, missing
 * signature, or any mismatch, so a caller treats "unverifiable" and "wrong"
 * identically. The compare is constant-time.
 */
export function verifySignature(
  canonical: string,
  signature: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  if (!secret) return false;
  if (!signature) return false;
  const provided = String(signature).replace(/^sha256=/i, '').trim();
  if (!provided) return false;
  const expected = signPayload(canonical, secret);
  return hexEqualConstantTime(provided, expected);
}

// ===========================================================================
// The signed job payload
// ===========================================================================

export const JOB_VERSION = 1;
export const JOB_KIND = 'ata_belt_promotion';

/** One promoted student in the emitted job. */
export type PromotionSubject = {
  memberId: string;
  name: string;
  location: string;
  beltSystem: BeltSystem;
  fromRank: { key: string; name: string } | null;
  toRank: { key: string; name: string };
  /** The member's ATA membership number (migration 051), or null if not on file. */
  ataMembershipNumber: string | null;
};

/** The canonical promotion job payload (the thing that gets signed). */
export type PromotionJobPayload = {
  version: number;
  kind: string;
  testingCycleId: string | null;
  testDate: string;
  issuedAt: string;
  actor: string | null;
  subjects: PromotionSubject[];
};

/** The built job: the payload, its canonical serialization, and the signature. */
export type BuiltPromotionJob = {
  payload: PromotionJobPayload;
  canonical: string;
  signature: string;
};

/**
 * Canonical serialization used for signing: the object is constructed here with a
 * fixed key order, and each subject likewise, so `JSON.stringify` is deterministic.
 * (Documented: we never sign an arbitrary externally-ordered object.)
 */
export function canonicalizeJob(payload: PromotionJobPayload): string {
  return JSON.stringify({
    version: payload.version,
    kind: payload.kind,
    testingCycleId: payload.testingCycleId,
    testDate: payload.testDate,
    issuedAt: payload.issuedAt,
    actor: payload.actor,
    subjects: payload.subjects.map(s => ({
      memberId: s.memberId,
      name: s.name,
      location: s.location,
      beltSystem: s.beltSystem,
      fromRank: s.fromRank ? { key: s.fromRank.key, name: s.fromRank.name } : null,
      toRank: { key: s.toRank.key, name: s.toRank.name },
      ataMembershipNumber: s.ataMembershipNumber,
    })),
  });
}

// ===========================================================================
// Loading promotable students
// ===========================================================================

type PromotableRow = {
  id: string;
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  location_id: string;
  ata_membership_number: string | null;
  belt_system: string;
  verified_rank_key: string;
};

function displayName(row: PromotableRow): string {
  const first = (row.preferred_name && row.preferred_name.trim()) || row.first_name || '';
  return `${first} ${row.last_name || ''}`.trim();
}

/**
 * Load each member with a belt status and turn them into a promotion subject: the
 * promotion is from the VERIFIED current rank to the next rank UP the ladder. A
 * member already at the top of their ladder, or with no belt status, cannot be
 * promoted and is skipped (its id is reported back so the caller can surface it).
 */
async function loadSubjects(
  pool: Sql,
  memberIds: string[],
  scope: string[] | null,
): Promise<{ subjects: PromotionSubject[]; skipped: Array<{ memberId: string; reason: string }> }> {
  const subjects: PromotionSubject[] = [];
  const skipped: Array<{ memberId: string; reason: string }> = [];
  if (!memberIds.length) return { subjects, skipped };

  const { rows } = await pool.query(
    `select m.id, m.first_name, m.last_name, m.preferred_name, m.location_id,
            m.ata_membership_number,
            s.belt_system, s.verified_rank_key
       from members m
       join member_belt_status s on s.member_id = m.id
      where m.id = any($1::uuid[])`,
    [memberIds],
  );
  const byId = new Map<string, PromotableRow>();
  for (const r of rows as PromotableRow[]) byId.set(r.id, r);

  for (const memberId of memberIds) {
    const row = byId.get(memberId);
    if (!row) { skipped.push({ memberId, reason: 'no_belt_status' }); continue; }
    if (scope != null && !scope.includes(row.location_id)) {
      skipped.push({ memberId, reason: 'out_of_scope' });
      continue;
    }
    const system = normalizeSystem(row.belt_system);
    if (!system) { skipped.push({ memberId, reason: 'bad_belt_system' }); continue; }
    const fromIdx = rankIndex(system, row.verified_rank_key);
    if (fromIdx < 0) { skipped.push({ memberId, reason: 'unknown_rank' }); continue; }
    const to = nextRank(system, fromIdx);
    if (!to) { skipped.push({ memberId, reason: 'top_of_ladder' }); continue; }
    const from = rankByKey(system, row.verified_rank_key);
    subjects.push({
      memberId: row.id,
      name: displayName(row),
      location: row.location_id,
      beltSystem: system,
      fromRank: from ? { key: from.key, name: from.name } : null,
      toRank: { key: to.key, name: to.name },
      ataMembershipNumber: row.ata_membership_number ?? null,
    });
  }
  return { subjects, skipped };
}

/** The test date + id for a testing cycle, or null when not found. */
async function loadCycleDate(pool: Sql, cycleId: string): Promise<string | null> {
  const { rows } = await pool.query(
    `select test_on from testing_cycles where id = $1`,
    [cycleId],
  );
  if (!rows.length) return null;
  const d = rows[0].test_on;
  // pg hands a date back as a Date or a 'YYYY-MM-DD' string depending on the driver.
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

// ===========================================================================
// buildPromotionJob — pure build + sign (DB read for the students; no network)
// ===========================================================================

export type BuildInput = {
  testingCycleId?: string | null;
  studentIds?: string[];
  actor: Actor;
  /** Override the issued-at clock (tests pass a fixed instant for determinism). */
  now?: Date;
};

/**
 * Build and sign a promotion job. Resolves each student to a from->to rank and
 * their ATA number, canonicalizes the payload with a fixed key order, and signs it
 * with HMAC-SHA256 under `GROK_ATA_SIGNING_SECRET`. Pure of any network — the only
 * I/O is reading the members/belt rows.
 *
 * Requires at least one promotable subject; otherwise `409 no_promotable_subjects`
 * (with the skipped reasons). Requires the signing secret; otherwise
 * `503 grok_ata_unconfigured`.
 */
export async function buildPromotionJob(
  pool: SqlPool,
  env: GrokAtaEnv,
  input: BuildInput,
): Promise<{ built: BuiltPromotionJob; skipped: Array<{ memberId: string; reason: string }> }> {
  const secret = env?.GROK_ATA_SIGNING_SECRET;
  if (!secret) {
    throw new CrmError(503, 'grok_ata_unconfigured', 'The Grok/ATA signing secret is not configured.');
  }

  const cycleId = input.testingCycleId ? String(input.testingCycleId).trim() : null;
  const ids = (input.studentIds ?? []).map(id => assertUuid(String(id)));
  if (!cycleId && !ids.length) {
    throw new CrmError(400, 'no_subjects', 'Provide testingCycleId or studentIds.');
  }
  // Admins see every location; staff are limited to their own.
  const scope = input.actor.role === 'admin' ? null : input.actor.locationIds;

  let testDate = chicagoToday(input.now || new Date());
  if (cycleId) {
    const d = await loadCycleDate(pool, cycleId);
    if (!d) throw new CrmError(404, 'cycle_not_found', 'That testing cycle is not on file.');
    testDate = d;
  }

  const { subjects, skipped } = await loadSubjects(pool, ids, scope);
  if (!subjects.length) {
    throw new CrmError(409, 'no_promotable_subjects', 'No promotable students were found for this job.');
  }

  const payload: PromotionJobPayload = {
    version: JOB_VERSION,
    kind: JOB_KIND,
    testingCycleId: cycleId,
    testDate,
    issuedAt: (input.now || new Date()).toISOString(),
    actor: input.actor.email ?? null,
    subjects,
  };
  const canonical = canonicalizeJob(payload);
  const signature = signPayload(canonical, secret);
  return { built: { payload, canonical, signature }, skipped };
}

// ===========================================================================
// emitPromotionJob — gated. OFF ⇒ record queued, no outbound.
// ===========================================================================

/**
 * An injected dispatch dependency. The ON (future) path calls this to hand the
 * signed job to the agent. It is NEVER called while the flag is off, and the
 * default (none) means there is no reachable outbound at all. Tests inject a spy
 * to assert it is not called when gated off.
 */
export type DispatchFn = (built: BuiltPromotionJob) => Promise<{ accepted: boolean; detail?: unknown }>;

export type EmitDeps = { dispatch?: DispatchFn };

export type EmitResult = {
  jobId: string;
  status: string;
  dispatched: boolean;
  subjectCount: number;
};

/**
 * Record and (only when enabled) dispatch a built job.
 *
 * OFF (default): insert the job as `queued`, its subjects, and an `emit` event,
 * then return `{ dispatched: false }`. NO outbound dispatch is attempted; the
 * injected `dispatch` dependency is not touched. This module imports no HTTP
 * client, so no external host is reachable from here.
 *
 * ON: after recording, request the dispatch through the injected `dispatch` dep (if
 * provided) and mark the job `dispatched`. With no `dispatch` dep wired (the
 * repo ships none — the agent side is out of scope), the ON path still records the
 * job and marks it `dispatched` WITHOUT any network call. Either way, no live URL
 * is ever contacted from this code.
 */
export async function emitPromotionJob(
  pool: SqlPool,
  env: GrokAtaEnv,
  built: BuiltPromotionJob,
  deps: EmitDeps = {},
): Promise<EmitResult> {
  const digest = createHmac('sha256', 'digest').update(built.canonical, 'utf8').digest('hex');
  let jobId = '';
  try {
    await withTx(pool, async (client: Sql) => {
      const ins = await client.query(
        `insert into grok_ata_jobs
           (testing_cycle_id, test_date, status, subject_count, payload_digest, signature, actor)
         values ($1, $2, 'queued', $3, $4, $5, $6)
         returning id`,
        [
          built.payload.testingCycleId,
          built.payload.testDate,
          built.payload.subjects.length,
          digest,
          built.signature,
          built.payload.actor,
        ],
      );
      jobId = String(ins.rows[0].id);
      for (const s of built.payload.subjects) {
        await client.query(
          `insert into grok_ata_job_subjects
             (job_id, member_id, belt_system, from_rank_key, to_rank_key, outcome)
           values ($1, $2, $3, $4, $5, 'pending')
           on conflict (job_id, member_id) do nothing`,
          [jobId, s.memberId, s.beltSystem, s.fromRank ? s.fromRank.key : null, s.toRank.key],
        );
      }
      await client.query(
        `insert into grok_ata_job_events (job_id, kind, status, detail)
         values ($1, 'emit', 'queued', $2::jsonb)`,
        [jobId, JSON.stringify({ subjectCount: built.payload.subjects.length })],
      );
    });
  } catch (err) {
    rethrowDb(err);
  }

  // GATE: with the flag off, we are done — queued, no outbound, ever.
  if (!grokAtaEnabled(env)) {
    return { jobId, status: 'queued', dispatched: false, subjectCount: built.payload.subjects.length };
  }

  // ON (future): request the dispatch through the injected dependency (if any) and
  // mark the job dispatched. No hard-coded URL is contacted from this module.
  let detail: unknown = { note: 'dispatch_requested' };
  if (deps.dispatch) {
    const out = await deps.dispatch(built);
    detail = { accepted: out.accepted, detail: out.detail ?? null };
  }
  try {
    await withTx(pool, async (client: Sql) => {
      await client.query(
        `update grok_ata_jobs set status = 'dispatched', dispatched_at = now(), updated_at = now()
         where id = $1`,
        [jobId],
      );
      await client.query(
        `insert into grok_ata_job_events (job_id, kind, status, detail)
         values ($1, 'dispatch', 'dispatched', $2::jsonb)`,
        [jobId, JSON.stringify(detail)],
      );
    });
  } catch (err) {
    rethrowDb(err);
  }
  return { jobId, status: 'dispatched', dispatched: true, subjectCount: built.payload.subjects.length };
}

// ===========================================================================
// recordCallback — verify the agent's signed status callback, idempotently apply
// ===========================================================================

/** The subset of a callback body we act on. */
export type CallbackBody = {
  callbackId: string;
  status: string;
  subjects?: Array<{ memberId: string; outcome: string; note?: string }>;
  result?: unknown;
};

/** The job statuses an agent callback may move a job to. */
const CALLBACK_STATUSES = new Set(['acknowledged', 'succeeded', 'partial', 'failed', 'error']);
const SUBJECT_OUTCOMES = new Set(['pending', 'succeeded', 'failed', 'skipped']);

export type CallbackResult = {
  jobId: string;
  status: string;
  applied: boolean;
  duplicate: boolean;
};

/**
 * Verify and apply a signed status callback from the agent.
 *
 * The signature is checked over the RAW body with `GROK_ATA_SIGNING_SECRET`
 * BEFORE anything is parsed or written — an invalid/unsigned callback throws
 * `401 bad_signature` and changes nothing. The callback is idempotent on
 * `callbackId` (migration 063 `grok_ata_job_events.callback_id` UNIQUE): a
 * redelivered callback is a no-op that returns the job's current status.
 */
export async function recordCallback(
  pool: SqlPool,
  env: GrokAtaEnv,
  jobId: string,
  rawBody: string,
  signature: string | null | undefined,
): Promise<CallbackResult> {
  const secret = env?.GROK_ATA_SIGNING_SECRET;
  if (!secret) throw new CrmError(404, 'not_found', 'Not found.');

  // Verify over the raw body, constant-time, before any parse or write.
  if (!verifySignature(rawBody, signature, secret)) {
    throw new CrmError(401, 'bad_signature', 'Invalid callback signature.');
  }

  const id = assertUuid(jobId);

  let data: unknown;
  try { data = JSON.parse(rawBody); }
  catch { throw new CrmError(400, 'bad_callback', 'Callback body is not JSON.'); }
  // Defensive: a status callback never carries a card or account number.
  if (data && typeof data === 'object') {
    const cardHit = findCardPayload(data as Record<string, unknown>);
    if (cardHit) throw new CrmError(400, 'card_payload_rejected', 'Do not send card or account numbers here.');
  }
  const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const callbackId = typeof obj.callbackId === 'string' ? obj.callbackId.trim() : '';
  const status = typeof obj.status === 'string' ? obj.status.trim() : '';
  if (!callbackId) throw new CrmError(400, 'bad_callback', 'callbackId is required.');
  if (!CALLBACK_STATUSES.has(status)) throw new CrmError(400, 'bad_callback_status', 'Unknown callback status.');

  const body: CallbackBody = {
    callbackId,
    status,
    subjects: Array.isArray(obj.subjects)
      ? (obj.subjects as Array<Record<string, unknown>>).map(s => ({
          memberId: String(s.memberId ?? ''),
          outcome: String(s.outcome ?? ''),
          note: s.note == null ? undefined : String(s.note).slice(0, 500),
        }))
      : undefined,
    result: obj.result,
  };

  let found = false;
  let stored = false;
  let currentStatus = status;
  try {
    await withTx(pool, async (client: Sql) => {
      const job = await client.query(`select id, status from grok_ata_jobs where id = $1`, [id]);
      if (!job.rowCount) return; // found stays false → 404 below
      found = true;
      currentStatus = String(job.rows[0].status);

      // Idempotency gate: a seen callbackId turns the insert into a skip.
      const ev = await client.query(
        `insert into grok_ata_job_events (job_id, kind, status, callback_id, detail)
         values ($1, 'callback', $2, $3, $4::jsonb)
         on conflict (callback_id) do nothing
         returning id`,
        [id, status, callbackId, JSON.stringify({ status, result: body.result ?? null })],
      );
      stored = (ev.rowCount ?? 0) > 0;
      if (!stored) return; // duplicate delivery → no state change

      await client.query(
        `update grok_ata_jobs
           set status = $2, result = $3::jsonb, last_callback_at = now(), updated_at = now()
         where id = $1`,
        [id, status, body.result == null ? null : JSON.stringify(body.result)],
      );
      currentStatus = status;

      for (const s of body.subjects ?? []) {
        if (!s.memberId || !SUBJECT_OUTCOMES.has(s.outcome)) continue;
        await client.query(
          `update grok_ata_job_subjects
             set outcome = $3, outcome_note = $4
           where job_id = $1 and member_id = $2`,
          [id, s.memberId, s.outcome, s.note ?? null],
        );
      }
    });
  } catch (err) {
    rethrowDb(err);
  }

  if (!found) throw new CrmError(404, 'not_found', 'Not found.');
  return { jobId: id, status: currentStatus, applied: stored, duplicate: !stored };
}

// ===========================================================================
// getJob — staff-scoped status read
// ===========================================================================

type DispatchResult = { status: number; body: unknown };

export async function getJob(pool: SqlPool, actor: Actor, jobId: string): Promise<DispatchResult> {
  assertStaff(actor);
  const id = assertUuid(jobId);
  const jobRes = await pool.query(
    `select id, testing_cycle_id, test_date, status, subject_count,
            payload_digest, signature, actor, created_at, updated_at,
            dispatched_at, last_callback_at, result
       from grok_ata_jobs where id = $1`,
    [id],
  );
  if (!jobRes.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const job = jobRes.rows[0] as Record<string, any>;

  const subRes = await pool.query(
    `select s.member_id, s.belt_system, s.from_rank_key, s.to_rank_key, s.outcome,
            s.outcome_note, m.location_id
       from grok_ata_job_subjects s
       join members m on m.id = s.member_id
      where s.job_id = $1
      order by s.member_id`,
    [id],
  );
  const subjects = subRes.rows as Array<Record<string, any>>;
  // Location scope: a non-admin staff member only sees a job that touches one of
  // their locations. (Admins see all.)
  if (actor.role !== 'admin') {
    const visible = subjects.some(s => canSeeLocation(actor, s.location_id));
    if (subjects.length && !visible) throw new CrmError(404, 'not_found', 'Not found.');
  }

  return {
    status: 200,
    body: {
      id: job.id,
      testingCycleId: job.testing_cycle_id,
      testDate: job.test_date instanceof Date ? job.test_date.toISOString().slice(0, 10) : job.test_date,
      status: job.status,
      subjectCount: Number(job.subject_count),
      payloadDigest: job.payload_digest,
      signature: job.signature,
      actor: job.actor,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      dispatchedAt: job.dispatched_at,
      lastCallbackAt: job.last_callback_at,
      result: job.result ?? null,
      subjects: subjects.map(s => ({
        memberId: s.member_id,
        location: s.location_id,
        beltSystem: s.belt_system,
        fromRank: s.from_rank_key,
        toRank: s.to_rank_key,
        outcome: s.outcome,
        outcomeNote: s.outcome_note,
      })),
    },
  };
}

// ===========================================================================
// promote — staff/admin emit endpoint (build + emit, gated)
// ===========================================================================

export async function promote(
  pool: SqlPool,
  actor: Actor,
  body: Record<string, unknown>,
  env: GrokAtaEnv,
  deps: EmitDeps = {},
): Promise<DispatchResult> {
  assertStaff(actor);
  // Defensive: a promotion request never carries a card or account number.
  const cardHit = findCardPayload(body);
  if (cardHit) throw new CrmError(400, 'card_payload_rejected', 'Do not send card or account numbers here.');

  const studentIds = Array.isArray(body.studentIds)
    ? (body.studentIds as unknown[]).map(v => String(v))
    : Array.isArray(body.student_ids)
      ? (body.student_ids as unknown[]).map(v => String(v))
      : [];
  const testingCycleId = body.testingCycleId != null ? String(body.testingCycleId)
    : body.testing_cycle_id != null ? String(body.testing_cycle_id)
      : null;

  const { built, skipped } = await buildPromotionJob(pool, env, {
    testingCycleId,
    studentIds,
    actor,
  });
  const emit = await emitPromotionJob(pool, env, built, deps);

  return {
    status: 201,
    body: {
      jobId: emit.jobId,
      status: emit.status,
      dispatched: emit.dispatched,
      enabled: grokAtaEnabled(env),
      subjectCount: emit.subjectCount,
      signature: built.signature,
      testDate: built.payload.testDate,
      subjects: built.payload.subjects.map(s => ({
        memberId: s.memberId,
        name: s.name,
        location: s.location,
        beltSystem: s.beltSystem,
        fromRank: s.fromRank,
        toRank: s.toRank,
        // Whether an ATA number was present, NOT the value — the value rode in the
        // signed payload; the response does not re-expose it.
        hasAtaNumber: s.ataMembershipNumber != null,
      })),
      skipped,
    },
  };
}

// ===========================================================================
// Routing
// ===========================================================================

/** The signed, session-less callback route (verified by HMAC, like the webhooks). */
export function isGrokAtaCallbackPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'grok-ata' && parts[2] === 'callback';
}

/** The staff/admin-scoped emit + status routes. */
export function isGrokAtaStaffPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'grok-ata') return false;
  // POST /v1/grok-ata/promote
  if (method === 'POST' && parts.length === 3 && parts[2] === 'promote') return true;
  // GET /v1/grok-ata/jobs/:id
  if (method === 'GET' && parts.length === 4 && parts[2] === 'jobs') return true;
  return false;
}

export type CallbackResponse = { status: number; body: unknown };

/**
 * Handle `POST /v1/grok-ata/callback`. Session-less: the agent authenticates by
 * signing the body. Disabled (404) without the signing secret. The job id rides in
 * the body as `jobId`. The signature header is `X-Grok-Signature` (passed in).
 */
export async function handleGrokAtaCallback(input: {
  method: string;
  parts: string[];
  rawBody: string;
  signature: string | null | undefined;
  env: GrokAtaEnv;
  pool: SqlPool;
}): Promise<CallbackResponse | null> {
  if (!isGrokAtaCallbackPath(input.method, input.parts)) return null;
  const secret = input.env?.GROK_ATA_SIGNING_SECRET;
  if (!secret) {
    // Not configured ⇒ the route does not exist as far as the outside world knows.
    return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  }
  // Verify the signature over the RAW body, constant-time, BEFORE parsing — an
  // unsigned/invalid caller learns nothing (mirrors the authnet webhook ordering).
  if (!verifySignature(input.rawBody, input.signature, secret)) {
    return { status: 401, body: { error: { code: 'bad_signature', message: 'Invalid callback signature.' } } };
  }
  // The job id is in the (now verified) body.
  let jobId = '';
  try {
    const parsed = JSON.parse(input.rawBody || '{}');
    if (parsed && typeof parsed === 'object' && typeof parsed.jobId === 'string') jobId = parsed.jobId;
  } catch { /* recordCallback re-parses and 400s on bad JSON */ }
  if (!jobId) {
    return { status: 400, body: { error: { code: 'bad_callback', message: 'jobId is required.' } } };
  }
  try {
    const result = await recordCallback(input.pool, input.env, jobId, input.rawBody, input.signature);
    return {
      status: 200,
      body: { ok: true, jobId: result.jobId, status: result.status, applied: result.applied, duplicate: result.duplicate },
    };
  } catch (err) {
    if (err instanceof CrmError) {
      return { status: err.status, body: { error: { code: err.code, message: err.message } } };
    }
    throw err;
  }
}

export async function handleGrokAtaStaff(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: GrokAtaEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const { method, parts } = ctx;
  if (method === 'GET' && parts[2] === 'jobs') {
    return getJob(ctx.pool, ctx.actor, parts[3]);
  }
  // POST /v1/grok-ata/promote
  return promote(ctx.pool, ctx.actor, ctx.body, ctx.env);
}
