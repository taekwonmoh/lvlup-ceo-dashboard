/**
 * Grok social-posting pipeline (social-posts). DB-free and network-free.
 *
 * Exercises the whole CRM-side pipeline through an injected in-memory pg mock that
 * mutates its rows, so idempotency and the gating are real:
 *   - createSubmission records `uploaded` with a media REFERENCE (never bytes);
 *     non-staff, a bad brand, inline bytes, and an empty media list are refused.
 *   - with the flag OFF, dispatchForEdit advances uploaded → editing and queues a
 *     signed job, and performs NO outbound (a throwing global fetch is asserted never
 *     called); it is idempotent.
 *   - a bad-signature callback is rejected (401) and changes nothing; a valid callback
 *     advances editing → pending_approval and is idempotent.
 *   - only MM/admin can approve (staff / guardian / null are refused); approve with the
 *     flag OFF stops at `approved` and never posts (no fetch, no posting path reached);
 *     reject records a reason.
 *   - NO charge / gateway / billing SQL is ever issued.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  approve,
  createSubmission,
  dispatchForEdit,
  handleSocial,
  handleSocialCallback,
  isSocialCallbackPath,
  isSocialPath,
  listSubmissions,
  recordEditCallback,
  signBody,
} from '../src/social-posts.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const KEY = 'test-grok-signing-key';
const ON = { SOCIAL_POSTING_ENABLED: '1', SOCIAL_GROK_SIGNING_KEY: KEY };
const OFF = { SOCIAL_POSTING_ENABLED: '0', SOCIAL_GROK_SIGNING_KEY: KEY };
const OFF_NO_KEY = { SOCIAL_POSTING_ENABLED: '0' };

type Row = Record<string, any>;

// --- a throwing fetch, installed globally, to prove NOTHING reaches the network. ---
let fetchCalls = 0;
const realFetch = globalThis.fetch;
beforeEach(() => {
  fetchCalls = 0;
  (globalThis as any).fetch = (...args: unknown[]) => {
    fetchCalls += 1;
    throw new Error('outbound fetch must never happen while gated: ' + String(args[0]));
  };
});
afterEach(() => {
  (globalThis as any).fetch = realFetch;
});

/** Any marker that would mean a charge, a gateway call, or a billing write. */
function chargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|\bcharge\b|into invoices|into charges|into memberships\b/i.test(s));
}

function makeMock(seed: Row[] = []) {
  const subs: Row[] = seed.map(r => ({ ...r }));
  const events: Row[] = [];
  const approvals: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    if (q.startsWith('insert into social_submissions')) {
      const id = uuid();
      const row: Row = {
        id,
        brand: params[0],
        uploader: params[1],
        media_ref: params[2],
        media_refs: JSON.parse(String(params[3])),
        edited_media_ref: null,
        caption: params[4] ?? null,
        note: params[5] ?? null,
        status: 'uploaded',
        schedule_at: null,
        created_at: new Date(Date.now() + seq).toISOString(),
        updated_at: new Date().toISOString(),
      };
      subs.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (q.startsWith('insert into social_submission_events')) {
      events.push({ submission_id: params[0], event: params[1], detail: params[2] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into social_submission_approvals')) {
      approvals.push({ submission_id: params[0], reviewer: params[1], raw: sql, params });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('select') && q.includes('from social_submissions where id =')) {
      const row = subs.find(r => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('select') && q.includes('from social_submissions')) {
      // list: optional status/brand filters are passed positionally.
      let rows = subs.slice();
      for (const p of params) rows = rows.filter(r => r.status === p || r.brand === p);
      rows = rows.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }
    if (q.startsWith('update social_submissions')) {
      const row = subs.find(r => r.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      if (q.includes("set status = 'editing'")) {
        if (row.status !== 'uploaded') return { rows: [], rowCount: 0 };
        row.status = 'editing';
      } else if (q.includes("set status = 'pending_approval'")) {
        if (row.status !== 'editing') return { rows: [], rowCount: 0 };
        row.status = 'pending_approval';
        row.edited_media_ref = params[1];
      } else if (q.includes("set status = 'rejected'")) {
        row.status = 'rejected';
      } else if (q.includes("set status = 'approved'")) {
        row.status = 'approved';
        row.schedule_at = params[1] ?? null;
      } else if (q.includes('set status = $2')) {
        row.status = params[1];
      }
      row.updated_at = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, subs, events, approvals, seenSql };
}

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['f1'], memberId: null, canFinance: false, exp: 9999999999 };
}

async function seededSubmission(mock: ReturnType<typeof makeMock>) {
  return createSubmission(mock.pool, { actor: staff(), brand: 'lvlup', mediaRefs: ['taskPhotos/content/lead/a.jpg'], caption: 'Great class', note: 'Belt test win' });
}

// ===========================================================================
// path matchers
// ===========================================================================

test('isSocialPath / isSocialCallbackPath match only their own routes', () => {
  assert.equal(isSocialPath('GET', ['v1', 'social', 'submissions']), true);
  assert.equal(isSocialPath('POST', ['v1', 'social', 'submissions']), true);
  assert.equal(isSocialPath('POST', ['v1', 'social', 'submissions', 'id', 'dispatch']), true);
  assert.equal(isSocialPath('POST', ['v1', 'social', 'submissions', 'id', 'approve']), true);
  assert.equal(isSocialPath('POST', ['v1', 'social', 'submissions', 'id', 'delete']), false);
  assert.equal(isSocialPath('POST', ['v1', 'social', 'callback']), false);
  assert.equal(isSocialCallbackPath('POST', ['v1', 'social', 'callback']), true);
  assert.equal(isSocialCallbackPath('GET', ['v1', 'social', 'callback']), false);
});

// ===========================================================================
// createSubmission
// ===========================================================================

test('createSubmission records uploaded with a media reference (not bytes)', async () => {
  const mock = makeMock();
  const view = await seededSubmission(mock);
  assert.equal(view.status, 'uploaded');
  assert.equal(view.brand, 'lvlup');
  assert.equal(view.uploader, 'lead@lvlupma.com');
  assert.deepEqual(view.mediaRefs, ['taskPhotos/content/lead/a.jpg']);
  assert.equal(view.mediaRef, 'taskPhotos/content/lead/a.jpg');
  assert.equal(view.posted, false);
  assert.equal(mock.subs.length, 1);
  assert.equal(mock.events.filter(e => e.event === 'uploaded').length, 1);
  assert.equal(chargeMarkers(mock.seenSql), false);
});

test('createSubmission: a non-staff actor is refused', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => createSubmission(mock.pool, { actor: guardian(), brand: 'lvlup', mediaRefs: ['a'] }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('createSubmission: an unknown brand is refused', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => createSubmission(mock.pool, { actor: staff(), brand: 'karate', mediaRefs: ['a'] }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_brand',
  );
});

test('createSubmission: inline media bytes are refused (reference only)', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => createSubmission(mock.pool, { actor: staff(), brand: 'goninja', mediaRefs: ['data:image/png;base64,AAAA'] }),
    (e: unknown) => e instanceof CrmError && e.code === 'media_bytes_not_accepted',
  );
});

test('createSubmission: an empty media list is refused', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => createSubmission(mock.pool, { actor: staff(), brand: 'lvlup', mediaRefs: [] }),
    (e: unknown) => e instanceof CrmError && e.code === 'no_media',
  );
});

// ===========================================================================
// dispatchForEdit — gated, no outbound
// ===========================================================================

test('dispatchForEdit OFF: advances to editing, queues a signed job, and sends NOTHING', async () => {
  const mock = makeMock();
  const sub = await seededSubmission(mock);
  const res = await dispatchForEdit(mock.pool, OFF, sub.id);
  assert.equal(res.status, 'editing');
  assert.equal(res.enabled, false);
  assert.equal(res.dispatched, false);
  assert.equal(res.signed, true); // key present → the queued job carries an HMAC
  assert.equal(mock.subs[0].status, 'editing');
  const queued = mock.events.filter(e => e.event === 'dispatch_queued');
  assert.equal(queued.length, 1);
  assert.match(queued[0].detail, /"outbound":false/);
  // The crux: no outbound fetch was ever reachable.
  assert.equal(fetchCalls, 0);
  assert.equal(chargeMarkers(mock.seenSql), false);
});

test('dispatchForEdit OFF without a signing key: still advances, job is unsigned, no outbound', async () => {
  const mock = makeMock();
  const sub = await seededSubmission(mock);
  const res = await dispatchForEdit(mock.pool, OFF_NO_KEY, sub.id);
  assert.equal(res.status, 'editing');
  assert.equal(res.signed, false);
  assert.equal(fetchCalls, 0);
});

test('dispatchForEdit is idempotent: a second dispatch re-queues nothing', async () => {
  const mock = makeMock();
  const sub = await seededSubmission(mock);
  await dispatchForEdit(mock.pool, OFF, sub.id);
  const again = await dispatchForEdit(mock.pool, OFF, sub.id);
  assert.equal(again.status, 'editing');
  assert.equal(mock.events.filter(e => e.event === 'dispatch_queued').length, 1);
});

test('dispatchForEdit ON: advances the same way and STILL performs no outbound', async () => {
  const mock = makeMock();
  const sub = await seededSubmission(mock);
  const res = await dispatchForEdit(mock.pool, ON, sub.id);
  assert.equal(res.status, 'editing');
  assert.equal(res.enabled, true);
  assert.equal(res.dispatched, false);
  assert.equal(fetchCalls, 0);
});

// ===========================================================================
// recordEditCallback — signed, idempotent
// ===========================================================================

async function editing(mock: ReturnType<typeof makeMock>) {
  const sub = await seededSubmission(mock);
  await dispatchForEdit(mock.pool, OFF, sub.id);
  return sub.id;
}

test('recordEditCallback: a bad signature is rejected and changes nothing', async () => {
  const mock = makeMock();
  const id = await editing(mock);
  const body = JSON.stringify({ submissionId: id, editedMediaRef: 'edited/a.jpg' });
  await assert.rejects(
    () => recordEditCallback(mock.pool, OFF, body, 'sha256=deadbeef'),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_signature',
  );
  assert.equal(mock.subs[0].status, 'editing');
  assert.equal(mock.subs[0].edited_media_ref, null);
  assert.equal(fetchCalls, 0);
});

test('recordEditCallback: an unsigned callback is rejected', async () => {
  const mock = makeMock();
  const id = await editing(mock);
  const body = JSON.stringify({ submissionId: id, editedMediaRef: 'edited/a.jpg' });
  await assert.rejects(
    () => recordEditCallback(mock.pool, OFF, body, null),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_signature',
  );
});

test('recordEditCallback: a valid signature advances to pending_approval, idempotently', async () => {
  const mock = makeMock();
  const id = await editing(mock);
  const body = JSON.stringify({ submissionId: id, editedMediaRef: 'edited/a.jpg' });
  const sig = signBody(body, KEY);
  const res = await recordEditCallback(mock.pool, OFF, body, 'sha256=' + sig);
  assert.equal(res.status, 'pending_approval');
  assert.equal(res.advanced, true);
  assert.equal(res.editedMediaRef, 'edited/a.jpg');
  assert.equal(mock.subs[0].status, 'pending_approval');
  assert.equal(mock.subs[0].edited_media_ref, 'edited/a.jpg');

  // A redelivered valid callback is a no-op.
  const again = await recordEditCallback(mock.pool, OFF, body, sig);
  assert.equal(again.status, 'pending_approval');
  assert.equal(again.advanced, false);
  assert.equal(again.duplicate, true);
});

test('recordEditCallback: inline edited bytes are rejected after the signature passes', async () => {
  const mock = makeMock();
  const id = await editing(mock);
  const body = JSON.stringify({ submissionId: id, editedMediaRef: 'data:image/png;base64,AAAA' });
  const sig = signBody(body, KEY);
  await assert.rejects(
    () => recordEditCallback(mock.pool, OFF, body, sig),
    (e: unknown) => e instanceof CrmError && e.code === 'media_bytes_not_accepted',
  );
});

test('handleSocialCallback: disabled (404) without a signing key', async () => {
  const mock = makeMock();
  const res = await handleSocialCallback({
    method: 'POST', parts: ['v1', 'social', 'callback'], rawBody: '{}', signature: 'x',
    env: OFF_NO_KEY, pool: mock.pool,
  });
  assert.equal(res?.status, 404);
});

// ===========================================================================
// approve — MM/admin only, gated post/schedule
// ===========================================================================

async function pending(mock: ReturnType<typeof makeMock>) {
  const id = await editing(mock);
  const body = JSON.stringify({ submissionId: id, editedMediaRef: 'edited/a.jpg' });
  await recordEditCallback(mock.pool, OFF, body, signBody(body, KEY));
  return id;
}

test('approve: only MM/admin may approve — staff, guardian, and null are refused', async () => {
  const mock = makeMock();
  const id = await pending(mock);
  for (const actor of [staff(), guardian()]) {
    await assert.rejects(
      () => approve(mock.pool, OFF, { actor, id, decision: 'approve' }),
      (e: unknown) => e instanceof CrmError && e.status === 403,
    );
  }
  await assert.rejects(
    () => approve(mock.pool, OFF, { actor: null, id, decision: 'approve' }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  assert.equal(mock.subs[0].status, 'pending_approval');
});

test('approve OFF: approve stops at approved and posts NOTHING', async () => {
  const mock = makeMock();
  const id = await pending(mock);
  const res = await approve(mock.pool, OFF, { actor: admin(), id, decision: 'approve' });
  assert.equal(res.status, 'approved');
  assert.equal(res.posted, false);
  assert.equal(res.enabled, false);
  assert.equal(mock.subs[0].status, 'approved');
  // No scheduled/posted state, no outbound, no charge.
  assert.equal(mock.events.some(e => e.event === 'posted' || e.event === 'scheduled'), false);
  assert.equal(fetchCalls, 0);
  assert.equal(chargeMarkers(mock.seenSql), false);
});

test('approve OFF: idempotent re-approve returns approved without a second decision', async () => {
  const mock = makeMock();
  const id = await pending(mock);
  await approve(mock.pool, OFF, { actor: admin(), id, decision: 'approve' });
  const again = await approve(mock.pool, OFF, { actor: admin(), id, decision: 'approve' });
  assert.equal(again.status, 'approved');
  assert.equal(mock.approvals.filter(a => a.submission_id === id).length, 1);
});

test('approve ON: records scheduled/posted intent but STILL posts nothing (no outbound)', async () => {
  const mock = makeMock();
  const id = await pending(mock);
  const res = await approve(mock.pool, ON, { actor: admin(), id, decision: 'approve', scheduleAt: '2027-01-15T18:00:00Z' });
  assert.equal(res.status, 'scheduled');
  assert.equal(res.posted, false);
  assert.equal(res.scheduleAt, '2027-01-15T18:00:00.000Z');
  assert.equal(mock.subs[0].status, 'scheduled');
  assert.equal(fetchCalls, 0);

  const mock2 = makeMock();
  const id2 = await pending(mock2);
  const res2 = await approve(mock2.pool, ON, { actor: admin(), id: id2, decision: 'approve' });
  assert.equal(res2.status, 'posted');
  assert.equal(res2.posted, false);
  assert.equal(fetchCalls, 0);
});

test('approve: reject records a reason and moves to rejected', async () => {
  const mock = makeMock();
  const id = await pending(mock);
  const res = await approve(mock.pool, OFF, { actor: admin(), id, decision: 'reject', reason: 'off-brand caption' });
  assert.equal(res.status, 'rejected');
  assert.equal(res.reason, 'off-brand caption');
  assert.equal(mock.subs[0].status, 'rejected');
  assert.equal(mock.approvals.filter(a => a.submission_id === id).length, 1);
});

test('approve: a reject without a reason is refused', async () => {
  const mock = makeMock();
  const id = await pending(mock);
  await assert.rejects(
    () => approve(mock.pool, OFF, { actor: admin(), id, decision: 'reject', reason: '  ' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_reason',
  );
});

// ===========================================================================
// listSubmissions + handleSocial dispatch
// ===========================================================================

test('listSubmissions: staff sees the queue; a guardian is refused', async () => {
  const mock = makeMock();
  await seededSubmission(mock);
  const rows = await listSubmissions(mock.pool, staff(), {});
  assert.equal(rows.length, 1);
  await assert.rejects(
    () => listSubmissions(mock.pool, guardian(), {}),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('handleSocial: create → dispatch → list via the dispatcher; refuses anon', async () => {
  const mock = makeMock();
  const created = await handleSocial({
    method: 'POST', parts: ['v1', 'social', 'submissions'], search: new URLSearchParams(),
    actor: staff(), body: { brand: 'goninja', mediaRefs: ['x/y.mp4'] }, env: OFF, pool: mock.pool,
  });
  assert.equal(created.status, 201);
  const id = (created.body as any).submission.id;

  const dispatched = await handleSocial({
    method: 'POST', parts: ['v1', 'social', 'submissions', id, 'dispatch'], search: new URLSearchParams(),
    actor: staff(), body: {}, env: OFF, pool: mock.pool,
  });
  assert.equal((dispatched.body as any).status, 'editing');

  const list = await handleSocial({
    method: 'GET', parts: ['v1', 'social', 'submissions'], search: new URLSearchParams(),
    actor: admin(), body: {}, env: OFF, pool: mock.pool,
  });
  assert.equal((list.body as any).submissions.length, 1);
  assert.equal((list.body as any).posts, false);

  await assert.rejects(
    () => handleSocial({
      method: 'GET', parts: ['v1', 'social', 'submissions'], search: new URLSearchParams(),
      actor: null, body: {}, env: OFF, pool: mock.pool,
    }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  assert.equal(fetchCalls, 0);
});
