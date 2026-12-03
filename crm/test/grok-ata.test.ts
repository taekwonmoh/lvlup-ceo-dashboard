/**
 * Grokbot -> ATA belt-testing promotion hook (grok-ata). DB-free and network-free.
 *
 * Covers the whole CRM side and its gate:
 *   - SIGNING is deterministic and verifiable: the same canonical payload + secret
 *     give the same HMAC; verifySignature accepts the right one (with/without the
 *     `sha256=` prefix) and rejects a wrong one, a missing one, and a missing secret.
 *   - buildPromotionJob resolves each promoted student to from->to rank + their ATA
 *     number (fake `ATA-TEST-0001` placeholders), skips a top-of-ladder member,
 *     requires the signing secret, and signs the canonical payload.
 *   - With the flag OFF, emit RECORDS the job as `queued` and performs NO outbound —
 *     an injected dispatch spy is never called, and the module source imports no
 *     HTTP client at all (an external host is unreachable while off).
 *   - With the flag ON, emit marks the job `dispatched` and calls the injected
 *     dispatch dependency (never a live URL).
 *   - A callback with a BAD signature is rejected (401) and changes nothing; a valid
 *     callback updates the job status + per-subject outcomes; a redelivered
 *     callbackId is an idempotent no-op.
 *   - Emit is staff/admin-scoped: a guardian is 403, a null actor is 401.
 * Nothing here charges a card, calls a gateway, or moves money.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildPromotionJob,
  canonicalizeJob,
  emitPromotionJob,
  getJob,
  handleGrokAtaCallback,
  handleGrokAtaStaff,
  isGrokAtaCallbackPath,
  isGrokAtaStaffPath,
  promote,
  recordCallback,
  signPayload,
  verifySignature,
  type PromotionJobPayload,
} from '../src/grok-ata.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const SECRET = 'grok-ata-test-signing-secret-0001';
const ON = { GROK_ATA_ENABLED: '1', GROK_ATA_SIGNING_SECRET: SECRET };
const OFF = { GROK_ATA_ENABLED: '0', GROK_ATA_SIGNING_SECRET: SECRET };
const NO_SECRET = { GROK_ATA_ENABLED: '0' };

const M1 = '00000000-0000-4000-8000-000000000001';
const M2 = '00000000-0000-4000-8000-000000000002';
const TOP = '00000000-0000-4000-8000-000000000003';

function adminActor(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staffActor(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'instructor@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardianActor(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['fam1'], memberId: null, canFinance: false, exp: 9999999999 };
}

// ===========================================================================
// Part A — pure signing + canonicalization + routing
// ===========================================================================

test('signPayload is deterministic and verifySignature round-trips', () => {
  const a = signPayload('hello world', SECRET);
  const b = signPayload('hello world', SECRET);
  assert.equal(a, b);
  assert.equal(a.length, 64); // sha256 hex
  assert.equal(verifySignature('hello world', a, SECRET), true);
  // tolerant of the sha256= prefix (any case)
  assert.equal(verifySignature('hello world', 'sha256=' + a, SECRET), true);
  assert.equal(verifySignature('hello world', 'SHA256=' + a.toUpperCase(), SECRET), true);
  // wrong body, wrong secret, missing sig, missing secret all reject
  assert.equal(verifySignature('hello worlds', a, SECRET), false);
  assert.equal(verifySignature('hello world', a, 'other-secret'), false);
  assert.equal(verifySignature('hello world', '', SECRET), false);
  assert.equal(verifySignature('hello world', a, ''), false);
  assert.equal(verifySignature('hello world', a, undefined), false);
});

test('canonicalizeJob is stable regardless of subject object spread order', () => {
  const payload: PromotionJobPayload = {
    version: 1,
    kind: 'ata_belt_promotion',
    testingCycleId: '2026-c6',
    testDate: '2026-12-14',
    issuedAt: '2026-12-03T00:00:00.000Z',
    actor: 'instructor@lvlupma.com',
    subjects: [{
      memberId: M1, name: 'Ada L', location: 'waunakee', beltSystem: 'taekwondo',
      fromRank: { key: 'white', name: 'White' }, toRank: { key: 'orange', name: 'Orange' },
      ataMembershipNumber: 'ATA-TEST-0001',
    }],
  };
  const c1 = canonicalizeJob(payload);
  // same payload rebuilt with keys in a different source order → same canonical form
  const reordered: PromotionJobPayload = {
    subjects: payload.subjects.map(s => ({
      ataMembershipNumber: s.ataMembershipNumber, toRank: s.toRank, fromRank: s.fromRank,
      beltSystem: s.beltSystem, location: s.location, name: s.name, memberId: s.memberId,
    })) as any,
    actor: payload.actor, issuedAt: payload.issuedAt, testDate: payload.testDate,
    testingCycleId: payload.testingCycleId, kind: payload.kind, version: payload.version,
  };
  assert.equal(canonicalizeJob(reordered), c1);
  assert.equal(signPayload(c1, SECRET), signPayload(canonicalizeJob(reordered), SECRET));
});

test('routing matches only the grok-ata routes', () => {
  assert.equal(isGrokAtaCallbackPath('POST', ['v1', 'grok-ata', 'callback']), true);
  assert.equal(isGrokAtaCallbackPath('GET', ['v1', 'grok-ata', 'callback']), false);
  assert.equal(isGrokAtaStaffPath('POST', ['v1', 'grok-ata', 'promote']), true);
  assert.equal(isGrokAtaStaffPath('GET', ['v1', 'grok-ata', 'jobs', 'j1']), true);
  assert.equal(isGrokAtaStaffPath('POST', ['v1', 'grok-ata', 'jobs', 'j1']), false);
  assert.equal(isGrokAtaStaffPath('POST', ['v1', 'grok-ata', 'callback']), false);
  assert.equal(isGrokAtaStaffPath('GET', ['v1', 'members', 'abc']), false);
});

test('the grok-ata module imports no HTTP client (no outbound reachable from source)', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/grok-ata.ts', import.meta.url)), 'utf8');
  assert.ok(!/\bfetch\s*\(/.test(src), 'must not call fetch(');
  assert.ok(!/from ['"](node:)?https?['"]/.test(src), 'must not import http/https');
  assert.ok(!/\b(undici|axios|got|node-fetch)\b/.test(src), 'must not import an HTTP client lib');
  assert.ok(!/XMLHttpRequest|WebSocket/.test(src), 'must not open a socket');
});

// ===========================================================================
// Part B — handlers through an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

function makeMock() {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-9000-' + String(++seq).padStart(12, '0');
  const members = new Map<string, Row>();
  const beltStatus = new Map<string, Row>();
  const cycles = new Map<string, string>();
  const jobs = new Map<string, Row>();
  const subjects: Row[] = [];
  const events: Row[] = [];
  const seenSql: string[] = [];
  const empty = { rows: [] as Row[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;

    // --- loadSubjects ---
    if (q.includes('from members m') && q.includes('join member_belt_status s')) {
      const ids = (params[0] as string[]) || [];
      const rows = ids.filter(id => members.has(id) && beltStatus.has(id)).map(id => {
        const m = members.get(id)!;
        const s = beltStatus.get(id)!;
        return { id, ...m, belt_system: s.belt_system, verified_rank_key: s.verified_rank_key };
      });
      return { rows, rowCount: rows.length };
    }
    // --- loadCycleDate ---
    if (q.includes('from testing_cycles where id =')) {
      const d = cycles.get(String(params[0]));
      return d ? { rows: [{ test_on: d }], rowCount: 1 } : empty;
    }
    // --- insert job ---
    if (q.startsWith('insert into grok_ata_jobs')) {
      const id = uuid();
      jobs.set(id, {
        id, testing_cycle_id: params[0], test_date: params[1], status: 'queued',
        subject_count: params[2], payload_digest: params[3], signature: params[4], actor: params[5],
        created_at: 't', updated_at: 't', dispatched_at: null, last_callback_at: null, result: null,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    // --- insert subject ---
    if (q.startsWith('insert into grok_ata_job_subjects')) {
      const [job_id, member_id, belt_system, from_rank_key, to_rank_key] = params as any[];
      if (!subjects.some(r => r.job_id === job_id && r.member_id === member_id)) {
        subjects.push({ job_id, member_id, belt_system, from_rank_key, to_rank_key, outcome: 'pending', outcome_note: null });
      }
      return empty;
    }
    // --- insert event (emit / dispatch) ---
    if (q.startsWith('insert into grok_ata_job_events') && !q.includes('on conflict')) {
      events.push({ job_id: params[0] });
      return empty;
    }
    // --- insert event (callback, idempotent on callback_id) ---
    if (q.startsWith('insert into grok_ata_job_events') && q.includes('on conflict (callback_id)')) {
      const [job_id, status, callback_id] = params as any[];
      if (events.some(e => e.callback_id === callback_id)) return { rows: [], rowCount: 0 };
      events.push({ job_id, status, callback_id });
      return { rows: [{ id: uuid() }], rowCount: 1 };
    }
    // --- update job → dispatched ---
    if (q.includes("update grok_ata_jobs set status = 'dispatched'")) {
      const j = jobs.get(String(params[0]));
      if (j) { j.status = 'dispatched'; j.dispatched_at = 't'; }
      return empty;
    }
    // --- update job status from callback ---
    if (q.includes('update grok_ata_jobs') && q.includes('set status = $2')) {
      const j = jobs.get(String(params[0]));
      if (j) { j.status = params[1]; j.result = params[2]; j.last_callback_at = 't'; }
      return empty;
    }
    // --- update subject outcome ---
    if (q.startsWith('update grok_ata_job_subjects')) {
      const [job_id, member_id, outcome, note] = params as any[];
      const r = subjects.find(x => x.job_id === job_id && x.member_id === member_id);
      if (r) { r.outcome = outcome; r.outcome_note = note; }
      return empty;
    }
    // --- recordCallback job load ---
    if (q.includes('select id, status from grok_ata_jobs')) {
      const j = jobs.get(String(params[0]));
      return j ? { rows: [{ id: j.id, status: j.status }], rowCount: 1 } : empty;
    }
    // --- getJob job load ---
    if (q.includes('from grok_ata_jobs where id =') && q.includes('payload_digest')) {
      const j = jobs.get(String(params[0]));
      return j ? { rows: [{ ...j }], rowCount: 1 } : empty;
    }
    // --- getJob subjects ---
    if (q.includes('from grok_ata_job_subjects s') && q.includes('join members m')) {
      const rows = subjects.filter(r => r.job_id === String(params[0])).map(r => ({
        member_id: r.member_id, belt_system: r.belt_system, from_rank_key: r.from_rank_key,
        to_rank_key: r.to_rank_key, outcome: r.outcome, outcome_note: r.outcome_note,
        location_id: members.get(r.member_id)?.location_id ?? 'waunakee',
      }));
      return { rows, rowCount: rows.length };
    }
    throw new Error('unexpected SQL: ' + sql);
  };

  const client = { query, release() {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, members, beltStatus, cycles, jobs, subjects, events, seenSql };
}

/** Marker for any charge/gateway/billing SQL — must never appear. */
function chargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|refundtransaction|intuit|\bcharge\b|into invoices|into memberships\b/i.test(s));
}

function seed(db: ReturnType<typeof makeMock>) {
  db.members.set(M1, { first_name: 'Ada', last_name: 'Lee', preferred_name: null, location_id: 'waunakee', ata_membership_number: 'ATA-TEST-0001' });
  db.members.set(M2, { first_name: 'Ben', last_name: 'Ng', preferred_name: 'Benny', location_id: 'verona', ata_membership_number: 'ATA-TEST-0002' });
  db.members.set(TOP, { first_name: 'Max', last_name: 'Top', preferred_name: null, location_id: 'waunakee', ata_membership_number: 'ATA-TEST-0003' });
  db.beltStatus.set(M1, { belt_system: 'taekwondo', verified_rank_key: 'white' });  // → orange
  db.beltStatus.set(M2, { belt_system: 'tigers', verified_rank_key: 'turtle' });     // → tiger
  db.beltStatus.set(TOP, { belt_system: 'mini_tigers', verified_rank_key: 'star_red' }); // top of ladder
  db.cycles.set('2026-c6', '2026-12-14');
}

test('buildPromotionJob: each subject carries from->to rank + ATA number; signs the payload', async () => {
  const db = makeMock(); seed(db);
  const { built, skipped } = await buildPromotionJob(db.pool, OFF, {
    testingCycleId: '2026-c6', studentIds: [M1, M2], actor: adminActor(),
  });
  assert.equal(skipped.length, 0);
  assert.equal(built.payload.testDate, '2026-12-14');
  assert.equal(built.payload.subjects.length, 2);

  const ada = built.payload.subjects.find(s => s.memberId === M1)!;
  assert.equal(ada.name, 'Ada Lee');
  assert.deepEqual(ada.fromRank, { key: 'white', name: 'White' });
  assert.deepEqual(ada.toRank, { key: 'orange', name: 'Orange' });
  assert.equal(ada.ataMembershipNumber, 'ATA-TEST-0001');

  const ben = built.payload.subjects.find(s => s.memberId === M2)!;
  assert.equal(ben.name, 'Benny Ng'); // preferred name wins
  assert.equal(ben.fromRank!.key, 'turtle');
  assert.equal(ben.toRank.key, 'tiger');

  // the signature verifies against the canonical payload
  assert.equal(verifySignature(built.canonical, built.signature, SECRET), true);
  assert.equal(built.canonical, canonicalizeJob(built.payload));
});

test('buildPromotionJob skips a top-of-ladder member and 409s when nothing is promotable', async () => {
  const db = makeMock(); seed(db);
  // Only the top-of-ladder member → no promotable subject.
  await assert.rejects(
    () => buildPromotionJob(db.pool, OFF, { studentIds: [TOP], actor: adminActor() }),
    (e: unknown) => e instanceof CrmError && e.status === 409 && e.code === 'no_promotable_subjects',
  );
  // Mixed: TOP is skipped, M1 promoted.
  const { built, skipped } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1, TOP], actor: adminActor() });
  assert.equal(built.payload.subjects.length, 1);
  assert.deepEqual(skipped, [{ memberId: TOP, reason: 'top_of_ladder' }]);
});

test('buildPromotionJob requires the signing secret (503 unconfigured)', async () => {
  const db = makeMock(); seed(db);
  await assert.rejects(
    () => buildPromotionJob(db.pool, NO_SECRET, { studentIds: [M1], actor: adminActor() }),
    (e: unknown) => e instanceof CrmError && e.status === 503 && e.code === 'grok_ata_unconfigured',
  );
});

test('buildPromotionJob scopes a non-admin staff actor to their own locations', async () => {
  const db = makeMock(); seed(db);
  // Staff at waunakee only: M2 (verona) is out of scope and skipped.
  const { built, skipped } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1, M2], actor: staffActor(['waunakee']) });
  assert.equal(built.payload.subjects.length, 1);
  assert.equal(built.payload.subjects[0].memberId, M1);
  assert.deepEqual(skipped, [{ memberId: M2, reason: 'out_of_scope' }]);
});

test('emit with the flag OFF records queued and performs NO outbound (dispatch spy untouched)', async () => {
  const db = makeMock(); seed(db);
  const { built } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1], actor: adminActor() });
  let dispatched = 0;
  const spy = async () => { dispatched++; return { accepted: true }; };

  const res = await emitPromotionJob(db.pool, OFF, built, { dispatch: spy });
  assert.equal(res.status, 'queued');
  assert.equal(res.dispatched, false);
  assert.equal(res.subjectCount, 1);
  assert.equal(dispatched, 0, 'dispatch must not be called while gated off');

  const job = db.jobs.get(res.jobId)!;
  assert.equal(job.status, 'queued');
  assert.equal(job.dispatched_at, null);
  assert.equal(db.subjects.filter(s => s.job_id === res.jobId).length, 1);
  assert.ok(!chargeMarkers(db.seenSql), 'no charge/gateway/billing SQL');
});

test('emit with the flag ON marks dispatched and calls the injected dispatch dep', async () => {
  const db = makeMock(); seed(db);
  const { built } = await buildPromotionJob(db.pool, ON, { studentIds: [M1], actor: adminActor() });
  const handed: string[] = [];
  const spy = async (b: typeof built) => { handed.push(b.signature); return { accepted: true, detail: 'ok' }; };

  const res = await emitPromotionJob(db.pool, ON, built, { dispatch: spy });
  assert.equal(res.status, 'dispatched');
  assert.equal(res.dispatched, true);
  assert.equal(handed.length, 1);
  assert.equal(handed[0], built.signature);
  assert.equal(db.jobs.get(res.jobId)!.status, 'dispatched');
});

test('callback: bad signature is rejected (401) and changes nothing', async () => {
  const db = makeMock(); seed(db);
  const { built } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1], actor: adminActor() });
  const { jobId } = await emitPromotionJob(db.pool, OFF, built);

  const body = JSON.stringify({ jobId, callbackId: 'cb-1', status: 'succeeded' });
  await assert.rejects(
    () => recordCallback(db.pool, OFF, jobId, body, 'sha256=deadbeef'),
    (e: unknown) => e instanceof CrmError && e.status === 401 && e.code === 'bad_signature',
  );
  assert.equal(db.jobs.get(jobId)!.status, 'queued', 'status unchanged after bad signature');
  assert.equal(db.events.some(e => e.callback_id === 'cb-1'), false, 'no event written');
});

test('callback: a valid signed callback updates status + subject outcome; redelivery is idempotent', async () => {
  const db = makeMock(); seed(db);
  const { built } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1], actor: adminActor() });
  const { jobId } = await emitPromotionJob(db.pool, OFF, built);

  const body = JSON.stringify({
    jobId, callbackId: 'cb-1', status: 'succeeded',
    subjects: [{ memberId: M1, outcome: 'succeeded', note: 'promoted on ATA' }],
    result: { ok: true },
  });
  const sig = signPayload(body, SECRET);

  const first = await recordCallback(db.pool, OFF, jobId, body, sig);
  assert.equal(first.applied, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.status, 'succeeded');
  assert.equal(db.jobs.get(jobId)!.status, 'succeeded');
  assert.equal(db.subjects.find(s => s.job_id === jobId && s.member_id === M1)!.outcome, 'succeeded');

  // Redelivery of the SAME callbackId: idempotent no-op.
  const again = await recordCallback(db.pool, OFF, jobId, body, sig);
  assert.equal(again.applied, false);
  assert.equal(again.duplicate, true);
  assert.equal(db.events.filter(e => e.callback_id === 'cb-1').length, 1);
});

test('callback: unknown status and unknown job are rejected', async () => {
  const db = makeMock(); seed(db);
  const { built } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1], actor: adminActor() });
  const { jobId } = await emitPromotionJob(db.pool, OFF, built);

  const bad = JSON.stringify({ jobId, callbackId: 'cb-x', status: 'bogus' });
  await assert.rejects(
    () => recordCallback(db.pool, OFF, jobId, bad, signPayload(bad, SECRET)),
    (e: unknown) => e instanceof CrmError && e.status === 400 && e.code === 'bad_callback_status',
  );
  const unknown = JSON.stringify({ jobId: M1, callbackId: 'cb-y', status: 'succeeded' });
  await assert.rejects(
    () => recordCallback(db.pool, OFF, M1, unknown, signPayload(unknown, SECRET)),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('handleGrokAtaCallback: 404 without the secret, 401 on bad signature, 200 on a valid one', async () => {
  const db = makeMock(); seed(db);
  const { built } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1], actor: adminActor() });
  const { jobId } = await emitPromotionJob(db.pool, OFF, built);
  const parts = ['v1', 'grok-ata', 'callback'];

  const noSecret = await handleGrokAtaCallback({ method: 'POST', parts, rawBody: '{}', signature: 'x', env: NO_SECRET, pool: db.pool });
  assert.equal(noSecret!.status, 404);

  const body = JSON.stringify({ jobId, callbackId: 'cb-h', status: 'acknowledged' });
  const badSig = await handleGrokAtaCallback({ method: 'POST', parts, rawBody: body, signature: 'nope', env: OFF, pool: db.pool });
  assert.equal(badSig!.status, 401);

  const ok = await handleGrokAtaCallback({ method: 'POST', parts, rawBody: body, signature: signPayload(body, SECRET), env: OFF, pool: db.pool });
  assert.equal(ok!.status, 200);
  assert.equal((ok!.body as any).status, 'acknowledged');
});

test('promote is staff/admin-scoped: guardian 403, null 401', async () => {
  const db = makeMock(); seed(db);
  await assert.rejects(
    () => promote(db.pool, guardianActor(), { studentIds: [M1] }, OFF),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => handleGrokAtaStaff({ method: 'POST', parts: ['v1', 'grok-ata', 'promote'], actor: null, body: { studentIds: [M1] }, pool: db.pool, env: OFF }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

test('promote end-to-end (OFF): 201, queued, signature present, ATA value not re-exposed', async () => {
  const db = makeMock(); seed(db);
  const res = await promote(db.pool, adminActor(), { studentIds: [M1], testingCycleId: '2026-c6' }, OFF);
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.status, 'queued');
  assert.equal(body.dispatched, false);
  assert.equal(body.enabled, false);
  assert.equal(body.subjectCount, 1);
  assert.equal(typeof body.signature, 'string');
  assert.equal(body.subjects[0].hasAtaNumber, true);
  assert.equal('ataMembershipNumber' in body.subjects[0], false, 'ATA value must not be echoed');
  assert.ok(!chargeMarkers(db.seenSql));
});

test('getJob returns the job + subjects and 404s an unknown id / out-of-scope staff', async () => {
  const db = makeMock(); seed(db);
  const { built } = await buildPromotionJob(db.pool, OFF, { studentIds: [M1], actor: adminActor() });
  const { jobId } = await emitPromotionJob(db.pool, OFF, built);

  const ok = await getJob(db.pool, adminActor(), jobId);
  assert.equal(ok.status, 200);
  assert.equal((ok.body as any).id, jobId);
  assert.equal((ok.body as any).subjects.length, 1);
  assert.equal((ok.body as any).subjects[0].toRank, 'orange');

  await assert.rejects(
    () => getJob(db.pool, adminActor(), M1),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // Staff at verona cannot see a waunakee-only job.
  await assert.rejects(
    () => getJob(db.pool, staffActor(['verona']), jobId),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});
