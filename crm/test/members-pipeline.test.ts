/**
 * Staff Members pipeline (members-pipeline). DB-free and network-free.
 *
 * Exercises listPipeline + the six transitions through an injected in-memory pg
 * mock that mutates its rows, so idempotency and illegal-transition rules are real:
 *   - listPipeline returns the right rows + per-bucket counts; a lead carries the
 *     lvlupma.com source badge; location scope is enforced; an unknown location and
 *     a non-staff actor are refused.
 *   - bookTrial / convert / hold / resume / cancel / reactivate each validate the
 *     move (illegal transition rejected), are idempotent, and move NO money —
 *     convert creates a member, hold stores reason + resume, cancel stores reason +
 *     date, reactivate clears them.
 *   - WRITE transitions refuse while the flag is off; a card/phone payload is
 *     rejected; and NO charge/gateway/billing SQL is ever issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bookTrial,
  cancelMember,
  convertTrial,
  handleMembersPipeline,
  isMembersPipelinePath,
  listPipeline,
  placeHold,
  reactivate,
  resumeHold,
} from '../src/members-pipeline.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const ON = { MEMBERS_PIPELINE_WRITE_ENABLED: '1' };
const OFF = { MEMBERS_PIPELINE_WRITE_ENABLED: '0' };

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, a billing write, or a sync. */
function chargeOrBillingMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|\bcharge\b|into invoices|into charges|into memberships\b|into holds\b|into cancellation_requests/i.test(s));
}

function makeMock(seed: { leads?: Row[]; members?: Row[] } = {}) {
  const leads: Row[] = (seed.leads ?? []).map(r => ({ ...r }));
  const members: Row[] = (seed.members ?? []).map(r => ({ ...r }));
  const families: Row[] = [];
  const guardians: Row[] = [];
  const guardianFamilies: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const inScope = (row: Row, scope: string[] | null) => scope == null || scope.includes(row.location_id);

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // --- counts ---
    if (q.includes('from leads') && q.includes("filter (where pipeline_status = 'new')")) {
      const scope = params[0] as string[] | null;
      const s = leads.filter(r => inScope(r, scope));
      return {
        rows: [{
          leads: s.filter(r => r.pipeline_status === 'new').length,
          trials: s.filter(r => ['trial_booked', 'trial_attended'].includes(r.pipeline_status)).length,
        }],
        rowCount: 1,
      };
    }
    if (q.includes('from members') && q.includes("filter (where status = 'active')")) {
      const scope = params[0] as string[] | null;
      const s = members.filter(r => inScope(r, scope));
      return {
        rows: [{
          active: s.filter(r => r.status === 'active').length,
          hold: s.filter(r => r.status === 'hold').length,
          canceled: s.filter(r => r.status === 'cancelled').length,
        }],
        rowCount: 1,
      };
    }

    // --- bucket rows ---
    if (q.includes('from leads') && q.includes('pipeline_status = any')) {
      const [scope, statusList, like] = params as [string[] | null, string[], string | null];
      let rows = leads.filter(r => inScope(r, scope) && statusList.includes(r.pipeline_status));
      if (like) {
        const n = String(like).replace(/[%\\]/g, '').toLowerCase();
        rows = rows.filter(r => [r.guardian_name, r.first_name, r.last_name, r.child_name, r.email]
          .some(v => String(v || '').toLowerCase().includes(n)));
      }
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }
    if (q.includes('from members m') && q.includes('left join membership_members')) {
      const [scope, status, like] = params as [string[] | null, string, string | null];
      let rows = members.filter(r => inScope(r, scope) && r.status === status);
      if (like) {
        const n = String(like).replace(/[%\\]/g, '').toLowerCase();
        rows = rows.filter(r => [r.first_name, r.last_name].some(v => String(v || '').toLowerCase().includes(n)));
      }
      return { rows: rows.map(r => ({ plan_name: null, ...r })), rowCount: rows.length };
    }

    // --- single-row loads ---
    if (q.includes('from leads where id =')) {
      const row = leads.find(r => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('select') && q.includes('from members where id =')) {
      const row = members.find(r => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }

    // --- writes ---
    if (q.startsWith("update leads set pipeline_status = 'trial_booked'")) {
      const row = leads.find(r => r.id === params[0])!;
      row.pipeline_status = 'trial_booked';
      row.trial_on = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('select id from guardians where email')) {
      const g = guardians.find(x => x.email === params[0]);
      return { rows: g ? [{ id: g.id }] : [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('insert into guardians')) {
      const id = uuid();
      guardians.push({ id, email: params[0], first_name: params[1], last_name: params[2] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into families')) {
      const id = uuid();
      families.push({ id, display_name: params[0] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith('insert into guardian_families')) {
      guardianFamilies.push({ family_id: params[0], guardian_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('insert into members')) {
      const id = uuid();
      members.push({
        id, family_id: params[0], location_id: params[1], first_name: params[2], last_name: params[3],
        status: 'active', program_label: null, rank_label: null,
        hold_reason: null, hold_resume_on: null, cancel_reason: null, canceled_on: null, status_changed_at: 'now',
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith("update leads set pipeline_status = 'converted'")) {
      const row = leads.find(r => r.id === params[0])!;
      row.pipeline_status = 'converted';
      row.converted_member_id = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('update members') && q.includes("status = 'hold'")) {
      const row = members.find(r => r.id === params[0])!;
      Object.assign(row, { status: 'hold', hold_reason: params[1], hold_resume_on: params[2], cancel_reason: null, canceled_on: null, status_changed_at: 'now' });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('update members') && q.includes("status = 'active', hold_reason = null")) {
      const row = members.find(r => r.id === params[0])!;
      Object.assign(row, { status: 'active', hold_reason: null, hold_resume_on: null, status_changed_at: 'now' });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('update members') && q.includes("status = 'cancelled'")) {
      const row = members.find(r => r.id === params[0])!;
      Object.assign(row, { status: 'cancelled', cancel_reason: params[1], canceled_on: params[2], hold_reason: null, hold_resume_on: null, status_changed_at: 'now' });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('update members') && q.includes("status = 'active', cancel_reason = null")) {
      const row = members.find(r => r.id === params[0])!;
      Object.assign(row, { status: 'active', cancel_reason: null, canceled_on: null, status_changed_at: 'now' });
      return { rows: [], rowCount: 1 };
    }

    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, leads, members, seenSql };
}

function admin(locs = ['waunakee', 'verona', 'goninjaW']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['f1'], memberId: null, canFinance: false, exp: 9999999999 };
}

const LEAD_ID = '00000000-0000-4000-9000-000000000001';
const MEMBER_ID = '00000000-0000-4000-9000-000000000002';

function fullSeed() {
  return {
    leads: [
      { id: LEAD_ID, location_id: 'waunakee', pipeline_status: 'new', guardian_name: 'Pat Smith', first_name: 'Kid', last_name: 'Smith', child_name: 'Kid Smith', child_age: '7', email: 'pat@example.com', source: 'form:waunakee-trial', trial_on: null, created_at: '2026-12-01T10:00:00Z', converted_member_id: null },
      { id: '00000000-0000-4000-9000-0000000000a1', location_id: 'waunakee', pipeline_status: 'trial_booked', guardian_name: 'Lee Jones', first_name: 'Sam', last_name: 'Jones', child_name: 'Sam Jones', child_age: '9', email: 'lee@example.com', source: 'lvlupma.com', trial_on: '2026-12-05', created_at: '2026-11-28T10:00:00Z', converted_member_id: null },
      { id: '00000000-0000-4000-9000-0000000000a2', location_id: 'verona', pipeline_status: 'new', guardian_name: 'Other School', first_name: 'Nope', last_name: 'Nope', child_name: null, child_age: null, email: 'o@example.com', source: 'form:verona', trial_on: null, created_at: '2026-11-20T10:00:00Z', converted_member_id: null },
    ],
    members: [
      { id: MEMBER_ID, family_id: 'fam-1', location_id: 'waunakee', first_name: 'Active', last_name: 'One', status: 'active', program_label: 'Taekwondo', rank_label: 'White', hold_reason: null, hold_resume_on: null, cancel_reason: null, canceled_on: null, status_changed_at: null },
      { id: '00000000-0000-4000-9000-0000000000b1', family_id: 'fam-2', location_id: 'waunakee', first_name: 'Held', last_name: 'Two', status: 'hold', program_label: 'Taekwondo', rank_label: 'Orange', hold_reason: 'injury', hold_resume_on: '2027-01-10', cancel_reason: null, canceled_on: null, status_changed_at: null },
      { id: '00000000-0000-4000-9000-0000000000b2', family_id: 'fam-3', location_id: 'verona', first_name: 'Gone', last_name: 'Three', status: 'cancelled', program_label: 'Taekwondo', rank_label: 'White', hold_reason: null, hold_resume_on: null, cancel_reason: 'moved away', canceled_on: '2026-10-01', status_changed_at: null },
    ],
  };
}

// ===========================================================================
// isMembersPipelinePath
// ===========================================================================

test('isMembersPipelinePath matches the pipeline routes only', () => {
  assert.equal(isMembersPipelinePath('GET', ['v1', 'members', 'pipeline']), true);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline', 'book-trial']), true);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline', 'convert']), true);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline', 'hold']), true);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline', 'resume']), true);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline', 'cancel']), true);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline', 'reactivate']), true);
  // Does not steal the generic member routes or accept junk actions
  assert.equal(isMembersPipelinePath('GET', ['v1', 'members']), false);
  assert.equal(isMembersPipelinePath('GET', ['v1', 'members', 'some-uuid']), false);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline']), false);
  assert.equal(isMembersPipelinePath('GET', ['v1', 'members', 'pipeline', 'convert']), false);
  assert.equal(isMembersPipelinePath('POST', ['v1', 'members', 'pipeline', 'delete']), false);
});

// ===========================================================================
// listPipeline — rows, counts, badges, scope
// ===========================================================================

test('listPipeline: leads bucket + counts, with the lvlupma.com source badge', async () => {
  const mock = makeMock(fullSeed());
  const res = await listPipeline(mock.pool, admin(), { status: 'leads' });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.deepEqual(body.counts, { leads: 2, trials: 1, active: 1, hold: 1, canceled: 1 });
  assert.equal(body.readOnly, true);
  assert.equal(body.live, false);
  assert.equal(body.rows.length, 2);
  for (const row of body.rows) {
    assert.equal(row.kind, 'lead');
    assert.equal(row.sourceBadge, 'lvlupma.com');
  }
  assert.equal(chargeOrBillingMarkers(mock.seenSql), false);
});

test('listPipeline: trials bucket lists booked/attended leads with the trial date', async () => {
  const mock = makeMock(fullSeed());
  const body = (await listPipeline(mock.pool, admin(), { status: 'trials' })).body as any;
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].name, 'Sam Jones');
  assert.equal(body.rows[0].trialOn, '2026-12-05');
});

test('listPipeline: member buckets carry hold reason/resume and cancel reason/date', async () => {
  const mock = makeMock(fullSeed());
  const active = (await listPipeline(mock.pool, admin(), { status: 'active' })).body as any;
  assert.equal(active.rows.length, 1);
  assert.equal(active.rows[0].kind, 'member');
  assert.equal(active.rows[0].programLabel, 'Taekwondo');

  const hold = (await listPipeline(mock.pool, admin(), { status: 'hold' })).body as any;
  assert.equal(hold.rows[0].holdReason, 'injury');
  assert.equal(hold.rows[0].holdResumeOn, '2027-01-10');

  const canceled = (await listPipeline(mock.pool, admin(), { status: 'canceled' })).body as any;
  assert.equal(canceled.rows[0].cancelReason, 'moved away');
  assert.equal(canceled.rows[0].canceledOn, '2026-10-01');
});

test('listPipeline: a scoped staff only sees its own school', async () => {
  const mock = makeMock(fullSeed());
  const body = (await listPipeline(mock.pool, staff(['waunakee']), { status: 'leads' })).body as any;
  // The verona lead is out of scope -> only the one waunakee 'new' lead.
  assert.equal(body.counts.leads, 1);
  assert.equal(body.counts.canceled, 0); // the only cancelled member is at verona
  assert.equal(body.rows.length, 1);
});

test('listPipeline: a search term filters the rows', async () => {
  const mock = makeMock(fullSeed());
  const body = (await listPipeline(mock.pool, admin(), { status: 'leads', q: 'pat' })).body as any;
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].guardianName, 'Pat Smith');
});

test('listPipeline: an unknown location is refused', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => listPipeline(mock.pool, admin(), { status: 'leads', location: 'eastmadison' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

test('listPipeline: a scoped staff cannot name another school', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => listPipeline(mock.pool, staff(['waunakee']), { status: 'leads', location: 'verona' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('listPipeline: a non-staff actor is refused', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => listPipeline(mock.pool, guardian(), { status: 'leads' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('listPipeline: an unknown bucket is refused', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => listPipeline(mock.pool, admin(), { status: 'whatever' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_status',
  );
});

// ===========================================================================
// Gate + defensive guards
// ===========================================================================

test('writes refuse while the flag is off', async () => {
  const mock = makeMock(fullSeed());
  const res = await bookTrial(mock.pool, admin(), { leadId: LEAD_ID, trialOn: '2026-12-10' }, OFF);
  assert.equal(res.status, 503);
  assert.equal((res.body as any).error.code, 'members_pipeline_disabled');
  // nothing moved
  assert.equal(mock.leads[0].pipeline_status, 'new');
});

test('a card payload is rejected before any write, even with the gate on', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => placeHold(mock.pool, admin(), { memberId: MEMBER_ID, reason: 'injury', pan: 'opaque-card-token' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  await assert.rejects(
    () => cancelMember(mock.pool, admin(), { memberId: MEMBER_ID, reason: 'x', phone: 'do-not-collect' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'phone_not_accepted',
  );
  assert.equal(mock.members[0].status, 'active');
});

// ===========================================================================
// bookTrial
// ===========================================================================

test('bookTrial: new -> trial_booked, idempotent on re-book of the same date', async () => {
  const mock = makeMock(fullSeed());
  const first = await bookTrial(mock.pool, admin(), { leadId: LEAD_ID, trialOn: '2026-12-10' }, ON);
  assert.equal(first.status, 200);
  assert.equal((first.body as any).pipelineStatus, 'trial_booked');
  assert.equal((first.body as any).idempotent, false);
  assert.equal(mock.leads[0].pipeline_status, 'trial_booked');
  assert.equal(mock.leads[0].trial_on, '2026-12-10');

  const again = await bookTrial(mock.pool, admin(), { leadId: LEAD_ID, trialOn: '2026-12-10' }, ON);
  assert.equal((again.body as any).idempotent, true);
});

test('bookTrial: a converted lead cannot book a trial', async () => {
  const seed = fullSeed();
  seed.leads[0].pipeline_status = 'converted';
  const mock = makeMock(seed);
  await assert.rejects(
    () => bookTrial(mock.pool, admin(), { leadId: LEAD_ID, trialOn: '2026-12-10' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_transition',
  );
});

test('bookTrial: a staff that cannot see the lead school gets 404', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => bookTrial(mock.pool, staff(['verona']), { leadId: LEAD_ID, trialOn: '2026-12-10' }, ON),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// ===========================================================================
// convertTrial
// ===========================================================================

test('convertTrial: a booked trial becomes an active member; idempotent on repeat', async () => {
  const seed = fullSeed();
  seed.leads[0].pipeline_status = 'trial_booked';
  seed.leads[0].trial_on = '2026-12-05';
  const mock = makeMock(seed);
  const before = mock.members.length;

  const res = await convertTrial(mock.pool, admin(), { leadId: LEAD_ID }, ON);
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.pipelineStatus, 'converted');
  assert.ok(body.memberId);
  assert.equal(body.charged, false);
  assert.equal(mock.members.length, before + 1);
  const created = mock.members.find(m => m.id === body.memberId)!;
  assert.equal(created.status, 'active');
  assert.equal(created.location_id, 'waunakee');
  assert.equal(mock.leads[0].pipeline_status, 'converted');

  const again = await convertTrial(mock.pool, admin(), { leadId: LEAD_ID }, ON);
  assert.equal(again.status, 200);
  assert.equal((again.body as any).idempotent, true);
  assert.equal((again.body as any).memberId, body.memberId);
  assert.equal(mock.members.length, before + 1); // no second member
  assert.equal(chargeOrBillingMarkers(mock.seenSql), false);
});

test('convertTrial: a brand-new lead cannot be converted without a trial', async () => {
  const mock = makeMock(fullSeed()); // LEAD_ID is 'new'
  await assert.rejects(
    () => convertTrial(mock.pool, admin(), { leadId: LEAD_ID }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_transition',
  );
});

// ===========================================================================
// placeHold / resumeHold
// ===========================================================================

test('placeHold: active -> hold stores reason + resume; idempotent on repeat', async () => {
  const mock = makeMock(fullSeed());
  const res = await placeHold(mock.pool, admin(), { memberId: MEMBER_ID, reason: 'travel', resumeOn: '2027-02-01' }, ON);
  assert.equal(res.status, 200);
  assert.equal((res.body as any).status, 'hold');
  assert.equal((res.body as any).holdReason, 'travel');
  assert.equal((res.body as any).holdResumeOn, '2027-02-01');
  assert.equal(mock.members[0].status, 'hold');
  assert.equal(mock.members[0].hold_reason, 'travel');

  const again = await placeHold(mock.pool, admin(), { memberId: MEMBER_ID, reason: 'travel', resumeOn: '2027-02-01' }, ON);
  assert.equal((again.body as any).idempotent, true);
});

test('placeHold: an unknown reason is refused', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => placeHold(mock.pool, admin(), { memberId: MEMBER_ID, reason: 'bored' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_reason',
  );
});

test('placeHold: a cancelled member cannot be put on hold', async () => {
  const mock = makeMock(fullSeed());
  const cancelledId = '00000000-0000-4000-9000-0000000000b2';
  await assert.rejects(
    () => placeHold(mock.pool, admin(), { memberId: cancelledId, reason: 'injury' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_transition',
  );
});

test('resumeHold: hold -> active clears the hold fields; active is idempotent', async () => {
  const mock = makeMock(fullSeed());
  const heldId = '00000000-0000-4000-9000-0000000000b1';
  const res = await resumeHold(mock.pool, admin(), { memberId: heldId }, ON);
  assert.equal((res.body as any).status, 'active');
  assert.equal((res.body as any).idempotent, false);
  const row = mock.members.find(m => m.id === heldId)!;
  assert.equal(row.status, 'active');
  assert.equal(row.hold_reason, null);

  const again = await resumeHold(mock.pool, admin(), { memberId: heldId }, ON);
  assert.equal((again.body as any).idempotent, true);
});

// ===========================================================================
// cancelMember / reactivate
// ===========================================================================

test('cancelMember: active -> cancelled stores reason + date; idempotent on repeat', async () => {
  const mock = makeMock(fullSeed());
  const res = await cancelMember(mock.pool, admin(), { memberId: MEMBER_ID, reason: 'relocating', canceledOn: '2026-12-02' }, ON);
  assert.equal((res.body as any).status, 'cancelled');
  assert.equal((res.body as any).cancelReason, 'relocating');
  assert.equal((res.body as any).canceledOn, '2026-12-02');
  assert.equal(mock.members[0].status, 'cancelled');

  const again = await cancelMember(mock.pool, admin(), { memberId: MEMBER_ID, reason: 'relocating' }, ON);
  assert.equal((again.body as any).idempotent, true);
});

test('cancelMember: a reason is required', async () => {
  const mock = makeMock(fullSeed());
  await assert.rejects(
    () => cancelMember(mock.pool, admin(), { memberId: MEMBER_ID, reason: '  ' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_reason',
  );
});

test('reactivate: cancelled -> active clears the cancel fields; active is idempotent', async () => {
  const mock = makeMock(fullSeed());
  const cancelledId = '00000000-0000-4000-9000-0000000000b2';
  const res = await reactivate(mock.pool, admin(['verona']), { memberId: cancelledId }, ON);
  assert.equal((res.body as any).status, 'active');
  const row = mock.members.find(m => m.id === cancelledId)!;
  assert.equal(row.status, 'active');
  assert.equal(row.cancel_reason, null);

  const again = await reactivate(mock.pool, admin(['verona']), { memberId: cancelledId }, ON);
  assert.equal((again.body as any).idempotent, true);
});

test('reactivate: a member on hold cannot be reactivated (wrong transition)', async () => {
  const mock = makeMock(fullSeed());
  const heldId = '00000000-0000-4000-9000-0000000000b1';
  await assert.rejects(
    () => reactivate(mock.pool, admin(), { memberId: heldId }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_transition',
  );
});

// ===========================================================================
// handleMembersPipeline dispatch
// ===========================================================================

test('handleMembersPipeline: dispatches GET list and POST transitions; refuses anon', async () => {
  const mock = makeMock(fullSeed());
  const get = await handleMembersPipeline({
    method: 'GET', parts: ['v1', 'members', 'pipeline'],
    search: new URLSearchParams({ status: 'leads' }), actor: admin(), body: {}, pool: mock.pool, env: ON,
  });
  assert.equal(get.status, 200);

  const post = await handleMembersPipeline({
    method: 'POST', parts: ['v1', 'members', 'pipeline', 'book-trial'],
    search: new URLSearchParams(), actor: admin(), body: { leadId: LEAD_ID, trialOn: '2026-12-10' }, pool: mock.pool, env: ON,
  });
  assert.equal(post.status, 200);

  await assert.rejects(
    () => handleMembersPipeline({
      method: 'GET', parts: ['v1', 'members', 'pipeline'],
      search: new URLSearchParams(), actor: null, body: {}, pool: mock.pool, env: ON,
    }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});
