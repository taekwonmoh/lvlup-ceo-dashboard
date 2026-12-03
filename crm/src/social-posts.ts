/**
 * Grok social-media posting pipeline — CRM side only (social-posts).
 *
 * The owner's idea: STAFF upload photos / videos → the CRM auto-hands them to a Grok
 * bot to EDIT → the Grok bot returns the edited content to Mike Moh (HQ/admin) for
 * APPROVAL → on approval it is POSTED / scheduled to social media. This module builds
 * ONLY the CRM side. The Grok agent and the actual social-network posting are Mike's
 * side and are OUT OF SCOPE.
 *
 * The state machine (migration 065 `social_submissions`):
 *
 *   uploaded → editing → pending_approval → approved → scheduled | posted
 *                                                    ↘ rejected
 *
 * GATING — the single most important property of this file:
 *   - `dispatchForEdit` and the post/schedule advance in `approve` are gated by
 *     `SOCIAL_POSTING_ENABLED` (default off). While off, a submission only advances
 *     through states that touch nothing external: NO Grok dispatch leaves the Worker
 *     and NOTHING is posted to any social network.
 *   - This module imports NO HTTP client and no `fetch` — there is no outbound code
 *     path at all, so reaching an external host (Grok, a social network) is impossible
 *     regardless of the flag. Enabling the flag changes only which internal state is
 *     recorded; the real dispatch + posting stay Mike's side.
 *   - The signed Grok edit job is produced with local HMAC (mirroring
 *     `authnet-webhook.ts`): the job is signed and QUEUED, never sent. The inbound
 *     callback from the Grok bot is verified the same way — constant-time HMAC over the
 *     raw body, keyed by `SOCIAL_GROK_SIGNING_KEY` — before any state change.
 *
 * Media is stored as a REFERENCE (a storage path / opaque key), never the bytes —
 * the same concept the dashboard uses with taskPhotos/content/{empId} + a
 * ceo/contentSubmissions row, modelled here with the CRM's own tables.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { withTx } from './query.ts';
import { findCardPayload } from './card-guard.ts';
import type { Actor } from './auth.ts';

// ---------------------------------------------------------------------------
// Env + gating.
// ---------------------------------------------------------------------------

/** The env this feature reads. The gate is off (`!== '1'`) by default. */
export type SocialPostingEnv = {
  /** Dispatch-for-edit + post/schedule. Off ('0') ⇒ no Grok dispatch, no posting. */
  SOCIAL_POSTING_ENABLED?: string;
  /** HMAC key the Grok edit job is signed with and the callback is verified against.
   *  Absent ⇒ the callback route is disabled (404) and a dispatched job is unsigned. */
  SOCIAL_GROK_SIGNING_KEY?: string;
};

/** True only when the posting pipeline is explicitly enabled. */
export function socialPostingEnabled(env?: SocialPostingEnv | null): boolean {
  return env?.SOCIAL_POSTING_ENABLED === '1';
}

export type Brand = 'lvlup' | 'goninja';
export type SubmissionStatus =
  | 'uploaded'
  | 'editing'
  | 'pending_approval'
  | 'approved'
  | 'scheduled'
  | 'posted'
  | 'rejected';

// ---------------------------------------------------------------------------
// Signing (mirrors authnet-webhook.ts: local HMAC, constant-time verify).
// ---------------------------------------------------------------------------

/** Lower-cased header name the Grok bot signs its callback body with. */
export const GROK_SIGNATURE_HEADER = 'x-grok-signature';

/** Sign a string body with HMAC-SHA256 → lowercase hex. Returns '' without a key. */
export function signBody(body: string, key: string | null | undefined): string {
  if (!key) return '';
  return createHmac('sha256', key).update(body, 'utf8').digest('hex');
}

/**
 * Constant-time, case-insensitive hex equality. A length mismatch short-circuits — a
 * SHA-256 hex digest is always 64 chars, so a length check only leaks a malformed header.
 */
function hexEqualConstantTime(a: string, b: string): boolean {
  const left = Buffer.from(a.toLowerCase(), 'utf8');
  const right = Buffer.from(b.toLowerCase(), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Verify a callback signature over the raw body. Tolerates a `sha256=` prefix (any
 * case). Returns false — never throws — on a missing key, missing header, or mismatch,
 * so the caller treats "unverifiable" and "wrong" identically.
 */
export function verifyGrokSignature(
  rawBody: string,
  header: string | null | undefined,
  key: string | null | undefined,
): boolean {
  if (!key) return false;
  if (!header) return false;
  const provided = String(header).replace(/^sha256=/i, '').trim();
  if (!provided) return false;
  const expected = signBody(rawBody, key);
  if (!expected) return false;
  return hexEqualConstantTime(provided, expected);
}

/** The signed Grok edit job — QUEUED, never sent while gated. */
export type GrokEditJob = {
  submissionId: string;
  brand: Brand;
  mediaRefs: string[];
  caption: string | null;
  note: string | null;
  issuedAt: string;
};

/**
 * Build the canonical signed edit job: a deterministic JSON string + its HMAC. This is
 * the payload a future, Mike-side dispatcher WOULD hand to the Grok bot. Signing is
 * pure local crypto — it sends nothing.
 */
export function buildEditJob(job: GrokEditJob, key: string | null | undefined): { payload: string; signature: string; signed: boolean } {
  const payload = JSON.stringify(job);
  const signature = signBody(payload, key);
  return { payload, signature, signed: !!signature };
}

// ---------------------------------------------------------------------------
// Validation (staff input — no card numbers, no phone numbers, no raw bytes).
// ---------------------------------------------------------------------------

function normBrand(value: unknown): Brand {
  const text = String(value ?? '').toLowerCase().replace(/\s+/g, '');
  if (text === 'lvlup') return 'lvlup';
  if (text === 'goninja' || text === 'go') return 'goninja';
  throw new CrmError(400, 'bad_brand', "Brand must be 'lvlup' or 'goninja'.");
}

/** A media reference must be a non-empty string that is NOT inline bytes. */
function cleanMediaRef(value: unknown, index: number): string {
  const ref = String(value ?? '').trim();
  if (!ref) throw new CrmError(400, 'bad_media_ref', `Media reference #${index + 1} is empty.`);
  if (ref.length > 1024) throw new CrmError(400, 'bad_media_ref', `Media reference #${index + 1} is too long.`);
  if (/^data:/i.test(ref) || /;base64,/i.test(ref)) {
    throw new CrmError(400, 'media_bytes_not_accepted', 'Store a media reference, not the bytes.');
  }
  return ref;
}

/** Parse + validate the media reference list. At least one, at most 20. */
export function cleanMediaRefs(input: unknown): string[] {
  const list = Array.isArray(input) ? input : input == null ? [] : [input];
  const refs: string[] = [];
  list.forEach((raw, i) => {
    const ref = cleanMediaRef(raw, i);
    if (!refs.includes(ref)) refs.push(ref);
  });
  if (!refs.length) throw new CrmError(400, 'no_media', 'Add at least one photo or video reference.');
  if (refs.length > 20) throw new CrmError(400, 'too_many_media', 'That is too many media items for one submission.');
  return refs;
}

function cleanOptionalText(value: unknown, max: number, label: string): string | null {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > max) throw new CrmError(400, 'bad_text', `${label} is too long (max ${max}).`);
  return text;
}

/** Refuse a card payload anywhere in a staff body — this flow never takes a card. */
function assertNoCard(body: Record<string, unknown>): void {
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_accepted', 'Card numbers are not accepted here.');
  }
}

// ---------------------------------------------------------------------------
// Row shapes + view.
// ---------------------------------------------------------------------------

type SubmissionRow = {
  id: string;
  brand: Brand;
  uploader: string;
  media_ref: string;
  media_refs: unknown;
  edited_media_ref: string | null;
  caption: string | null;
  note: string | null;
  status: SubmissionStatus;
  schedule_at: string | null;
  created_at: string;
  updated_at: string;
};

export type SubmissionView = {
  id: string;
  brand: Brand;
  uploader: string;
  mediaRef: string;
  mediaRefs: string[];
  editedMediaRef: string | null;
  caption: string | null;
  note: string | null;
  status: SubmissionStatus;
  scheduleAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Always false in the CRM: nothing here ever posts to a social network. */
  posted: boolean;
};

const SUBMISSION_COLUMNS =
  'id, brand, uploader, media_ref, media_refs, edited_media_ref, caption, note, status, schedule_at, created_at, updated_at';

function toRefs(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(v => String(v));
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.map(v => String(v)) : []; }
    catch { return []; }
  }
  return [];
}

function viewOf(row: SubmissionRow): SubmissionView {
  return {
    id: String(row.id),
    brand: row.brand,
    uploader: row.uploader,
    mediaRef: row.media_ref,
    mediaRefs: toRefs(row.media_refs),
    editedMediaRef: row.edited_media_ref,
    caption: row.caption,
    note: row.note,
    status: row.status,
    scheduleAt: row.schedule_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    posted: false,
  };
}

async function loadSubmission(db: Sql, id: string): Promise<SubmissionRow | null> {
  const found = await db.query(
    `select ${SUBMISSION_COLUMNS} from social_submissions where id = $1 limit 1`,
    [id],
  );
  return (found.rows[0] as SubmissionRow | undefined) ?? null;
}

async function recordEvent(db: Sql, submissionId: string, event: string, detail: Record<string, unknown> = {}): Promise<void> {
  await db.query(
    `insert into social_submission_events (submission_id, event, detail) values ($1, $2, $3::jsonb)`,
    [submissionId, event, JSON.stringify(detail)],
  );
}

// ---------------------------------------------------------------------------
// 1 — createSubmission: staff upload entry. Records `uploaded`. No charge, no dispatch.
// ---------------------------------------------------------------------------

export type CreateInput = {
  actor: Actor;
  brand: unknown;
  mediaRefs: unknown;
  caption?: unknown;
  note?: unknown;
};

/**
 * Record a staff upload: a `social_submissions` row at status `uploaded` holding a
 * media REFERENCE (never the bytes), plus an `uploaded` event. Staff-scoped. It does
 * NOT dispatch to Grok and NOT post anything — that is `dispatchForEdit` / `approve`,
 * both gated.
 */
export async function createSubmission(pool: SqlPool, input: CreateInput): Promise<SubmissionView> {
  const actor = input.actor;
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff')) {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  const brand = normBrand(input.brand);
  const mediaRefs = cleanMediaRefs(input.mediaRefs);
  const caption = cleanOptionalText(input.caption, 2000, 'Caption');
  const note = cleanOptionalText(input.note, 1000, 'Note');
  const uploader = String(actor.email || '').trim().toLowerCase();
  if (!uploader) throw new CrmError(403, 'forbidden', 'Staff only.');

  return withTx(pool, async (db) => {
    const inserted = await db.query(
      `insert into social_submissions (brand, uploader, media_ref, media_refs, caption, note, status)
       values ($1, $2, $3, $4::jsonb, $5, $6, 'uploaded')
       returning ${SUBMISSION_COLUMNS}`,
      [brand, uploader, mediaRefs[0], JSON.stringify(mediaRefs), caption, note],
    );
    const row = inserted.rows[0] as SubmissionRow;
    await recordEvent(db, String(row.id), 'uploaded', { mediaCount: mediaRefs.length, brand });
    return viewOf(row);
  });
}

// ---------------------------------------------------------------------------
// 2 — dispatchForEdit: GATED. OFF ⇒ advance to `editing`, queue a signed job, NO HTTP.
// ---------------------------------------------------------------------------

export type DispatchResult = {
  id: string;
  status: SubmissionStatus;
  /** True when the flag is on; even then this module performs no outbound call. */
  enabled: boolean;
  /** Always false here: nothing is ever sent to Grok from the CRM. */
  dispatched: false;
  /** True when a signing key was present and the job carries an HMAC. */
  signed: boolean;
  note: string;
};

/**
 * Hand a submission off "to Grok to edit" — but safely. GATED by
 * `SOCIAL_POSTING_ENABLED`:
 *   - OFF (default) ⇒ advance `uploaded → editing` and record a dispatch_queued event
 *     carrying the signed (but un-sent) edit job. Performs NO outbound HTTP.
 *   - ON (future)  ⇒ the same local advance; this is where a Mike-side dispatcher
 *     WOULD pick up the queued signed job and hand it to the Grok bot. The actual
 *     outbound call is out of scope and unreachable from here (no HTTP client imported).
 *
 * Either way NOTHING leaves the Worker. Idempotent: a re-dispatch of a submission
 * already `editing` re-queues nothing and returns the same state.
 */
export async function dispatchForEdit(
  pool: SqlPool,
  env: SocialPostingEnv | null | undefined,
  id: string,
): Promise<DispatchResult> {
  const enabled = socialPostingEnabled(env);
  const key = env?.SOCIAL_GROK_SIGNING_KEY ?? null;

  return withTx(pool, async (db) => {
    const row = await loadSubmission(db, id);
    if (!row) throw new CrmError(404, 'not_found', 'Submission not found.');
    if (row.status === 'rejected') throw new CrmError(409, 'rejected', 'This submission was rejected.');

    // Idempotent: already in-flight or past editing → no re-queue.
    if (row.status !== 'uploaded') {
      return {
        id: String(row.id),
        status: row.status,
        enabled,
        dispatched: false,
        signed: false,
        note: 'Submission already left the uploaded state; nothing re-dispatched.',
      };
    }

    const job: GrokEditJob = {
      submissionId: String(row.id),
      brand: row.brand,
      mediaRefs: toRefs(row.media_refs),
      caption: row.caption,
      note: row.note,
      issuedAt: new Date().toISOString(),
    };
    const built = buildEditJob(job, key);

    await db.query(
      `update social_submissions set status = 'editing', updated_at = now() where id = $1 and status = 'uploaded'`,
      [String(row.id)],
    );
    // The signed job is QUEUED in the event log — never sent. No outbound call exists.
    await recordEvent(db, String(row.id), 'dispatch_queued', {
      signed: built.signed,
      signature: built.signature || null,
      job: built.payload,
      outbound: false,
      enabled,
    });

    return {
      id: String(row.id),
      status: 'editing',
      enabled,
      dispatched: false,
      signed: built.signed,
      note: enabled
        ? 'Posting is enabled: the signed edit job is queued for the (out-of-scope) Grok dispatcher. The CRM sends nothing itself.'
        : 'Posting is gated off (SOCIAL_POSTING_ENABLED). The signed edit job is queued but not dispatched; nothing left the Worker.',
    };
  });
}

// ---------------------------------------------------------------------------
// 3 — recordEditCallback: verify the Grok bot's signed callback → pending_approval.
// ---------------------------------------------------------------------------

export type CallbackResult = {
  id: string;
  status: SubmissionStatus;
  editedMediaRef: string | null;
  /** True when this callback was the first to advance the submission. */
  advanced: boolean;
  duplicate: boolean;
};

type ParsedCallback = { submissionId: string; editedMediaRef: string };

/**
 * Parse the callback body. Expects `{ submissionId, editedMediaRef }` — a REFERENCE to
 * the edited media, never bytes. Throws 400 on malformed input or inline bytes.
 */
export function parseCallbackBody(rawBody: string): ParsedCallback {
  let data: unknown;
  try { data = JSON.parse(rawBody); }
  catch { throw new CrmError(400, 'bad_callback', 'Callback body is not JSON.'); }
  if (!data || typeof data !== 'object') throw new CrmError(400, 'bad_callback', 'Callback body is not an object.');
  const obj = data as Record<string, unknown>;
  const submissionId = String(obj.submissionId ?? obj.id ?? '').trim();
  const editedRaw = obj.editedMediaRef ?? obj.editedRef ?? obj.mediaRef;
  if (!submissionId) throw new CrmError(400, 'bad_callback', 'Callback is missing submissionId.');
  const editedMediaRef = cleanMediaRef(editedRaw, 0);
  return { submissionId, editedMediaRef };
}

/**
 * Handle the Grok bot's signed callback with the edited media reference. The signature
 * is verified constant-time over the RAW body BEFORE anything is parsed or written; an
 * unsigned / invalid callback is rejected (401) and changes nothing. On success the
 * submission advances `editing → pending_approval`, stores the edited reference, and is
 * routed to Mike for approval. Idempotent: a repeated valid callback for an already
 * routed submission is a no-op.
 *
 * (Takes `env` for the signing key — the task's `(pool, id, body, signature)` plus the
 * key it must verify against, which lives in env like the authnet webhook's.)
 */
export async function recordEditCallback(
  pool: SqlPool,
  env: SocialPostingEnv | null | undefined,
  rawBody: string,
  signature: string | null | undefined,
): Promise<CallbackResult> {
  const key = env?.SOCIAL_GROK_SIGNING_KEY ?? null;
  // Verify FIRST, over the raw body, before any parse or write.
  if (!verifyGrokSignature(rawBody, signature, key)) {
    throw new CrmError(401, 'bad_signature', 'Invalid callback signature.');
  }
  const parsed = parseCallbackBody(rawBody);

  return withTx(pool, async (db) => {
    const row = await loadSubmission(db, parsed.submissionId);
    if (!row) throw new CrmError(404, 'not_found', 'Submission not found.');
    if (row.status === 'rejected') throw new CrmError(409, 'rejected', 'This submission was rejected.');

    // Idempotent: already past editing → record nothing, return current state.
    if (row.status !== 'editing') {
      return {
        id: String(row.id),
        status: row.status,
        editedMediaRef: row.edited_media_ref,
        advanced: false,
        duplicate: true,
      };
    }

    await db.query(
      `update social_submissions
         set status = 'pending_approval', edited_media_ref = $2, updated_at = now()
       where id = $1 and status = 'editing'`,
      [String(row.id), parsed.editedMediaRef],
    );
    await recordEvent(db, String(row.id), 'callback_received', { editedMediaRef: parsed.editedMediaRef });
    await recordEvent(db, String(row.id), 'pending_approval', { routedTo: 'mm' });

    return {
      id: String(row.id),
      status: 'pending_approval',
      editedMediaRef: parsed.editedMediaRef,
      advanced: true,
      duplicate: false,
    };
  });
}

// ---------------------------------------------------------------------------
// 4 — approve: MM / admin only. approve → approved → (GATED) scheduled|posted; reject.
// ---------------------------------------------------------------------------

export type ApproveInput = {
  actor: Actor | null;
  id: string;
  decision: 'approve' | 'reject';
  reason?: unknown;
  scheduleAt?: unknown;
};

export type ApproveResult = {
  id: string;
  status: SubmissionStatus;
  decision: 'approve' | 'reject';
  scheduleAt: string | null;
  reason: string | null;
  /** True when the flag is on. Even on, this module posts nothing itself. */
  enabled: boolean;
  /** Always false: the CRM never posts to a social network. */
  posted: boolean;
  note: string;
};

/** Mike Moh / HQ admin only. Staff, guardian, member, and null are all rejected. */
function assertApprover(actor: Actor | null): void {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'admin') {
    throw new CrmError(403, 'forbidden', 'Only Mike / HQ can approve social posts.');
  }
}

function cleanScheduleAt(value: unknown): string | null {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  const when = new Date(text);
  if (Number.isNaN(when.getTime())) throw new CrmError(400, 'bad_schedule', 'scheduleAt is not a valid date/time.');
  return when.toISOString();
}

/**
 * Approve or reject a pending submission. MM/admin only.
 *   - reject ⇒ `rejected` with a required reason. Records the approval row + event.
 *   - approve ⇒ `approved`, then GATED by `SOCIAL_POSTING_ENABLED`:
 *       * OFF (default) ⇒ stays `approved`. Nothing is scheduled or posted.
 *       * ON (future)  ⇒ advances to `scheduled` (when a scheduleAt is given) or
 *         `posted` — a RECORD of intent only. The actual social-network post is
 *         out of scope and unreachable here (no social client imported).
 *
 * Idempotent on a terminal state: re-approving an already approved/scheduled/posted
 * submission, or re-rejecting a rejected one, returns the same state and writes no
 * second decision.
 */
export async function approve(
  pool: SqlPool,
  env: SocialPostingEnv | null | undefined,
  input: ApproveInput,
): Promise<ApproveResult> {
  assertApprover(input.actor);
  const reviewer = String(input.actor!.email || '').trim().toLowerCase();
  const enabled = socialPostingEnabled(env);
  const decision = input.decision;
  if (decision !== 'approve' && decision !== 'reject') {
    throw new CrmError(400, 'bad_decision', "Decision must be 'approve' or 'reject'.");
  }

  return withTx(pool, async (db) => {
    const row = await loadSubmission(db, input.id);
    if (!row) throw new CrmError(404, 'not_found', 'Submission not found.');

    if (decision === 'reject') {
      const reason = cleanOptionalText(input.reason, 1000, 'Reason');
      if (!reason) throw new CrmError(400, 'bad_reason', 'A rejection needs a reason.');
      if (row.status === 'rejected') {
        return { id: String(row.id), status: 'rejected', decision, scheduleAt: null, reason: null, enabled, posted: false, note: 'Already rejected.' };
      }
      await db.query(`update social_submissions set status = 'rejected', updated_at = now() where id = $1`, [String(row.id)]);
      await db.query(
        `insert into social_submission_approvals (submission_id, reviewer, decision, reason) values ($1, $2, 'reject', $3)`,
        [String(row.id), reviewer, reason],
      );
      await recordEvent(db, String(row.id), 'rejected', { reviewer, reason });
      return { id: String(row.id), status: 'rejected', decision, scheduleAt: null, reason, enabled, posted: false, note: 'Submission rejected.' };
    }

    // approve
    const scheduleAt = cleanScheduleAt(input.scheduleAt);

    // Idempotent on a terminal/approved state.
    if (row.status === 'approved' || row.status === 'scheduled' || row.status === 'posted') {
      return { id: String(row.id), status: row.status, decision, scheduleAt: row.schedule_at, reason: null, enabled, posted: false, note: 'Already approved.' };
    }
    if (row.status !== 'pending_approval') {
      throw new CrmError(409, 'bad_transition', 'Only a submission pending approval can be approved.');
    }

    // Always record the human decision = approved.
    await db.query(
      `update social_submissions set status = 'approved', schedule_at = $2, updated_at = now() where id = $1`,
      [String(row.id), scheduleAt],
    );
    await db.query(
      `insert into social_submission_approvals (submission_id, reviewer, decision, schedule_at) values ($1, $2, 'approve', $3)`,
      [String(row.id), reviewer, scheduleAt],
    );
    await recordEvent(db, String(row.id), 'approved', { reviewer, scheduleAt });

    // GATED post/schedule advance. OFF ⇒ stop at approved; nothing scheduled or posted.
    if (!enabled) {
      return {
        id: String(row.id),
        status: 'approved',
        decision,
        scheduleAt,
        reason: null,
        enabled,
        posted: false,
        note: 'Approved. Posting is gated off (SOCIAL_POSTING_ENABLED) — nothing was scheduled or posted.',
      };
    }

    // ON (future): record the intended scheduled/posted state. NO network post happens
    // here — the actual social-network posting is out of scope and unreachable (no
    // social client is imported).
    const nextStatus: SubmissionStatus = scheduleAt ? 'scheduled' : 'posted';
    await db.query(
      `update social_submissions set status = $2, updated_at = now() where id = $1`,
      [String(row.id), nextStatus],
    );
    await recordEvent(db, String(row.id), nextStatus, { reviewer, scheduleAt, outbound: false });
    return {
      id: String(row.id),
      status: nextStatus,
      decision,
      scheduleAt,
      reason: null,
      enabled,
      posted: false,
      note: nextStatus === 'scheduled'
        ? 'Approved and recorded as scheduled (intent only). The CRM posts nothing; real posting is out of scope.'
        : 'Approved and recorded as posted (intent only). The CRM posts nothing; real posting is out of scope.',
    };
  });
}

// ---------------------------------------------------------------------------
// 5 — queue listing (staff-scoped).
// ---------------------------------------------------------------------------

export type ListOpts = { status?: string; brand?: string };

/** List submissions, newest first, optionally filtered by status / brand. Staff-scoped. */
export async function listSubmissions(pool: SqlPool, actor: Actor | null, opts: ListOpts = {}): Promise<SubmissionView[]> {
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff')) {
    throw new CrmError(403, 'forbidden', 'Staff only.');
  }
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.status) {
    const status = String(opts.status);
    const ok: SubmissionStatus[] = ['uploaded', 'editing', 'pending_approval', 'approved', 'scheduled', 'posted', 'rejected'];
    if (!ok.includes(status as SubmissionStatus)) throw new CrmError(400, 'bad_status', 'Unknown status filter.');
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (opts.brand) {
    params.push(normBrand(opts.brand));
    where.push(`brand = $${params.length}`);
  }
  const clause = where.length ? `where ${where.join(' and ')}` : '';
  const result = await pool.query(
    `select ${SUBMISSION_COLUMNS} from social_submissions ${clause} order by created_at desc limit 200`,
    params,
  );
  return (result.rows as SubmissionRow[]).map(viewOf);
}

// ---------------------------------------------------------------------------
// Route matchers + handlers.
// ---------------------------------------------------------------------------

/** True for the signed Grok callback (public to the user-auth layer, HMAC-gated). */
export function isSocialCallbackPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'social' && parts[2] === 'callback' && parts.length === 3;
}

/** True for the staff/admin social routes (NOT the callback). */
export function isSocialPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'social' || parts[2] !== 'submissions') return false;
  if (method === 'GET' && parts.length === 3) return true;               // list queue
  if (method === 'POST' && parts.length === 3) return true;              // create
  if (method === 'POST' && parts.length === 5 && (parts[4] === 'dispatch' || parts[4] === 'approve')) return true;
  return false;
}

export type SocialResponse = { status: number; body: unknown };

/**
 * Handle `POST /v1/social/callback` — the Grok bot's signed callback.
 *
 * Disabled (404) without `SOCIAL_GROK_SIGNING_KEY`, same posture as the authnet
 * webhook. Otherwise verifies the HMAC over the raw body (401 on mismatch), advances to
 * pending_approval, and routes to MM. This is a webhook, not a session — it carries no
 * actor and is authenticated only by the signature.
 */
export async function handleSocialCallback(input: {
  method: string;
  parts: string[];
  rawBody: string;
  signature: string | null | undefined;
  env: SocialPostingEnv;
  pool: SqlPool;
}): Promise<SocialResponse | null> {
  if (!isSocialCallbackPath(input.method, input.parts)) return null;
  if (!input.env?.SOCIAL_GROK_SIGNING_KEY) {
    return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  }
  const result = await recordEditCallback(input.pool, input.env, input.rawBody, input.signature);
  return { status: 200, body: { ok: true, ...result } };
}

/**
 * Handle the staff/admin social routes:
 *   - POST /v1/social/submissions            (staff) create an upload entry
 *   - GET  /v1/social/submissions            (staff) list the queue
 *   - POST /v1/social/submissions/:id/dispatch  (staff) gated edit dispatch
 *   - POST /v1/social/submissions/:id/approve   (MM/admin) approve or reject
 */
export async function handleSocial(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  env: SocialPostingEnv;
  pool: SqlPool;
}): Promise<SocialResponse> {
  const { method, parts, search, actor, body, env, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');

  // GET /v1/social/submissions — queue (staff-scoped).
  if (method === 'GET' && parts.length === 3) {
    const rows = await listSubmissions(pool, actor, {
      status: search.get('status') || undefined,
      brand: search.get('brand') || undefined,
    });
    return { status: 200, body: { submissions: rows, enabled: socialPostingEnabled(env), posts: false } };
  }

  // POST /v1/social/submissions — create an upload entry (staff).
  if (method === 'POST' && parts.length === 3) {
    assertNoCard(body);
    const view = await createSubmission(pool, {
      actor,
      brand: body.brand,
      mediaRefs: body.mediaRefs ?? body.media ?? body.mediaRef,
      caption: body.caption,
      note: body.note ?? body.context,
    });
    return { status: 201, body: { submission: view, posts: false } };
  }

  const id = String(parts[3] || '');

  // POST /v1/social/submissions/:id/dispatch — gated edit dispatch (staff).
  if (method === 'POST' && parts.length === 5 && parts[4] === 'dispatch') {
    if (actor.role !== 'admin' && actor.role !== 'staff') throw new CrmError(403, 'forbidden', 'Staff only.');
    const result = await dispatchForEdit(pool, env, id);
    return { status: 200, body: result };
  }

  // POST /v1/social/submissions/:id/approve — MM/admin only.
  if (method === 'POST' && parts.length === 5 && parts[4] === 'approve') {
    assertNoCard(body);
    const result = await approve(pool, env, {
      actor,
      id,
      decision: (String(body.decision ?? 'approve') === 'reject' ? 'reject' : 'approve'),
      reason: body.reason,
      scheduleAt: body.scheduleAt,
    });
    return { status: 200, body: result };
  }

  throw new CrmError(404, 'not_found', 'Unknown social route.');
}
