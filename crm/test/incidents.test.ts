/**
 * Incident reports (incidents backend). DB-free and network-free — an in-memory pg mock
 * stands in for Postgres. An incident is a record: no path here charges a card, calls a
 * gateway, or puts a message on the wire, and while the feature is gated every write
 * persists NOTHING.
 *
 * What is proven:
 *   - createIncident maps the fields (type / severity / occurredAt / description /
 *     actionTaken / guardianNotified) and LINKS to a member, taking the member's own
 *     location.
 *   - list is scoped to the actor's locations: a staffer cannot read another location's
 *     incidents (by location → 404; by a member outside scope → 404).
 *   - a follow-up update (status + note) works and records a follow-up row.
 *   - gated OFF (the shipped build): create / update return { disabled: true } and write
 *     NOTHING (asserted on the issued SQL — no insert/update ever runs).
 *   - staff/admin only (a guardian / member / null actor is refused).
 *   - nothing charges a card (no charge/gateway SQL on any path; responses say
 *     charged:false).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createIncident,
  listIncidents,
  getIncident,
  updateIncident,
  isIncidentsPath,
  handleIncidents,
  incidentsEnabled,
  type IncidentsEnv,
} from '../src/incidents.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const OFF: IncidentsEnv = { INCIDENTS_ENABLED: '0' };
const ON: IncidentsEnv = { INCIDENTS_ENABLED: '1' };

function admin(locs = ['waunakee', 'verona']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardianActor(): Actor {
  return { role: 'guardian', email: 'parent@x.com', locationIds: [], familyIds: ['fam-1'], memberId: null, canFinance: false, exp: 9999999999 };
}
function memberActor(): Actor {
  return { role: 'member', email: 'kid@x.com', locationIds: [], familyIds: ['fam-1'], memberId: 'm', canFinance: false, exp: 9999999999 };
}

const M_WAU = '00000000-0000-4000-9000-000000000001';
const M_VER = '00000000-0000-4000-9000-000000000002';
const FAM = '00000000-0000-4000-8000-0000000000f1';

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, or a settled transaction. */
function chargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|intuit|createtransactionrequest|\bcharge\b|into charges|into invoices|submitcharge/i.test(s));
}

function makeMock(seed: { members?: Row[]; incidents?: Row[]; followups?: Row[] } = {}) {
  const members = new Map((seed.members ?? []).map(m => [String(m.id), { ...m }]));
  const incidents: Row[] = (seed.incidents ?? []).map(r => ({ ...r }));
  const followups: Row[] = (seed.followups ?? []).map(r => ({ ...r }));
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-b000-' + String(++seq).padStart(12, '0');

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // loadMember (household.ts)
    if (q.startsWith('select id, family_id, location_id') && q.includes('from members where id = $1')) {
      const m = members.get(String(params[0]));
      return { rows: m ? [{ id: m.id, family_id: m.family_id, location_id: m.location_id, first_name: m.first_name ?? 'A', last_name: m.last_name ?? 'B', birth_date: null }] : [], rowCount: m ? 1 : 0 };
    }

    // loadScopedIncident / selects from incidents by id
    if (q.includes('from incidents where id = $1')) {
      const r = incidents.find(x => x.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }

    // listIncidents by member
    if (q.includes('from incidents where member_id = $1')) {
      const rows = incidents.filter(x => x.member_id === params[0]);
      return { rows, rowCount: rows.length };
    }

    // listIncidents by location
    if (q.includes('from incidents where location_id = $1')) {
      const rows = incidents.filter(x => x.location_id === params[0]);
      return { rows, rowCount: rows.length };
    }

    // createIncident insert
    if (q.startsWith('insert into incidents')) {
      const [member_id, location_id, type, severity, occurred_at, description, action_taken, guardian_notified, created_by] = params;
      const row: Row = {
        id: uuid(), member_id, location_id, type, severity, occurred_at,
        description, action_taken, follow_up_status: 'open', guardian_notified,
        created_by, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z',
      };
      incidents.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // updateIncident update
    if (q.startsWith('update incidents set')) {
      const r = incidents.find(x => x.id === params[0]);
      if (!r) return { rows: [], rowCount: 0 };
      // params[1..] follow the dynamic set order: status then guardian (when present).
      // Reconstruct from the SQL text.
      let p = 1;
      if (q.includes('follow_up_status = $')) { r.follow_up_status = params[p++]; }
      if (q.includes('guardian_notified = $')) { r.guardian_notified = params[p++]; }
      r.updated_at = '2026-12-04T01:00:00Z';
      return { rows: [r], rowCount: 1 };
    }

    // incident_followups insert
    if (q.startsWith('insert into incident_followups')) {
      const [incident_id, note, created_by] = params;
      followups.push({ id: uuid(), incident_id, note, created_by, created_at: '2026-12-04T01:00:00Z' });
      return { rows: [], rowCount: 1 };
    }

    // incident_followups select
    if (q.includes('from incident_followups where incident_id = $1')) {
      const rows = followups.filter(x => x.incident_id === params[0]);
      return { rows, rowCount: rows.length };
    }

    throw new Error('unexpected SQL in incidents mock: ' + sql);
  };

  return {
    db: { query } as unknown as Sql,
    seenSql,
    incidents,
    followups,
  };
}

function seededMembers(): Row[] {
  return [
    { id: M_WAU, family_id: FAM, location_id: 'waunakee' },
    { id: M_VER, family_id: FAM, location_id: 'verona' },
  ];
}

// ---------------------------------------------------------------------------

test('createIncident maps fields + links to a member, taking the member location', async () => {
  const mock = makeMock({ members: seededMembers() });
  const res = await createIncident(mock.db, ON, {
    actor: staff(),
    memberId: M_WAU,
    type: 'injury',
    severity: 'high',
    occurredAt: '2026-12-01T15:30:00Z',
    description: 'Sprained ankle during sparring.',
    actionTaken: 'Iced it, called parent.',
    guardianNotified: true,
  });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.saved, true);
  assert.equal(body.charged, false);
  assert.equal(body.sent, false);
  assert.equal(body.incident.memberId, M_WAU);
  assert.equal(body.incident.locationId, 'waunakee'); // the member's own school
  assert.equal(body.incident.type, 'injury');
  assert.equal(body.incident.severity, 'high');
  assert.equal(body.incident.description, 'Sprained ankle during sparring.');
  assert.equal(body.incident.actionTaken, 'Iced it, called parent.');
  assert.equal(body.incident.followUpStatus, 'open');
  assert.equal(body.incident.guardianNotified, true);
  assert.equal(body.incident.createdBy, 'lead@lvlupma.com');
  assert.equal(mock.incidents.length, 1);
  assert.ok(!chargeMarkers(mock.seenSql));
});

test('severity defaults to low; bad enum values are rejected', async () => {
  const mock = makeMock({ members: seededMembers() });
  const res = await createIncident(mock.db, ON, {
    actor: staff(), memberId: M_WAU, type: 'behavior', description: 'Disruptive in class.',
  });
  assert.equal((res.body as any).incident.severity, 'low');

  await assert.rejects(
    () => createIncident(mock.db, ON, { actor: staff(), memberId: M_WAU, type: 'bogus', description: 'x' }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
  await assert.rejects(
    () => createIncident(mock.db, ON, { actor: staff(), memberId: M_WAU, type: 'other', severity: 'critical', description: 'x' }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
  // A blank description is rejected.
  await assert.rejects(
    () => createIncident(mock.db, ON, { actor: staff(), memberId: M_WAU, type: 'other', description: '   ' }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('list by member is scoped — a staffer cannot read a member outside their locations', async () => {
  const mock = makeMock({ members: seededMembers(), incidents: [
    { id: '00000000-0000-4000-a000-000000000001', member_id: M_VER, location_id: 'verona', type: 'behavior', severity: 'low', occurred_at: '2026-12-02T00:00:00Z', description: 'x', action_taken: null, follow_up_status: 'open', guardian_notified: false, created_by: 'a', created_at: 'c', updated_at: 'c' },
  ] });
  // waunakee-only staffer cannot see a verona member's incidents.
  await assert.rejects(
    () => listIncidents(mock.db, { actor: staff(['waunakee']), memberId: M_VER }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // An admin can.
  const ok = await listIncidents(mock.db, { actor: admin(), memberId: M_VER });
  assert.equal((ok.body as any).count, 1);
});

test('list by location is scoped — a staffer cannot read another location, admin can', async () => {
  const mock = makeMock({ members: seededMembers(), incidents: [
    { id: '00000000-0000-4000-a000-000000000002', member_id: M_VER, location_id: 'verona', type: 'injury', severity: 'low', occurred_at: '2026-12-02T00:00:00Z', description: 'x', action_taken: null, follow_up_status: 'open', guardian_notified: false, created_by: 'a', created_at: 'c', updated_at: 'c' },
  ] });
  await assert.rejects(
    () => listIncidents(mock.db, { actor: staff(['waunakee']), locationId: 'verona' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  const ok = await listIncidents(mock.db, { actor: admin(), locationId: 'verona' });
  assert.equal((ok.body as any).count, 1);
  assert.equal((ok.body as any).incidents[0].locationId, 'verona');
  // An unknown school is a 400; providing neither / both filters is a 400.
  await assert.rejects(() => listIncidents(mock.db, { actor: admin(), locationId: 'eastmadison' }), (e: unknown) => e instanceof CrmError && e.status === 400);
  await assert.rejects(() => listIncidents(mock.db, { actor: admin() }), (e: unknown) => e instanceof CrmError && e.status === 400);
  await assert.rejects(() => listIncidents(mock.db, { actor: admin(), memberId: M_WAU, locationId: 'waunakee' }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('updateIncident sets status + guardian flag and records a follow-up note', async () => {
  const INC = '00000000-0000-4000-a000-000000000010';
  const mock = makeMock({
    members: seededMembers(),
    incidents: [{ id: INC, member_id: M_WAU, location_id: 'waunakee', type: 'injury', severity: 'low', occurred_at: '2026-12-02T00:00:00Z', description: 'x', action_taken: null, follow_up_status: 'open', guardian_notified: false, created_by: 'a', created_at: 'c', updated_at: 'c' }],
  });
  const res = await updateIncident(mock.db, ON, {
    actor: staff(), id: INC, followUpStatus: 'resolved', guardianNotified: true, note: 'Parent called back, all good.',
  });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.saved, true);
  assert.equal(body.charged, false);
  assert.equal(body.incident.followUpStatus, 'resolved');
  assert.equal(body.incident.guardianNotified, true);
  assert.equal(mock.followups.length, 1);
  assert.equal(mock.followups[0].note, 'Parent called back, all good.');
  assert.equal(mock.followups[0].created_by, 'lead@lvlupma.com');

  // getIncident returns the incident with its follow-ups.
  const got = await getIncident(mock.db, { actor: staff(), id: INC });
  assert.equal((got.body as any).incident.id, INC);
  assert.equal((got.body as any).followups.length, 1);

  // An empty update is a 400.
  await assert.rejects(
    () => updateIncident(mock.db, ON, { actor: staff(), id: INC }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('gated OFF: create + update return disabled and write NOTHING', async () => {
  const INC = '00000000-0000-4000-a000-000000000020';
  const mock = makeMock({
    members: seededMembers(),
    incidents: [{ id: INC, member_id: M_WAU, location_id: 'waunakee', type: 'injury', severity: 'low', occurred_at: '2026-12-02T00:00:00Z', description: 'x', action_taken: null, follow_up_status: 'open', guardian_notified: false, created_by: 'a', created_at: 'c', updated_at: 'c' }],
  });
  assert.equal(incidentsEnabled(OFF), false);

  const created = await createIncident(mock.db, OFF, { actor: staff(), memberId: M_WAU, type: 'injury', description: 'Twisted wrist.' });
  assert.equal((created.body as any).disabled, true);
  assert.equal((created.body as any).saved, false);
  assert.equal((created.body as any).charged, false);
  assert.equal(mock.incidents.length, 1); // only the seeded one — nothing inserted

  const updated = await updateIncident(mock.db, OFF, { actor: staff(), id: INC, followUpStatus: 'resolved', note: 'done' });
  assert.equal((updated.body as any).disabled, true);
  assert.equal(mock.followups.length, 0);
  assert.equal(mock.incidents.find(x => x.id === INC)!.follow_up_status, 'open'); // unchanged

  // No insert/update SQL was ever issued while off.
  assert.ok(!mock.seenSql.some(s => /insert into incidents|update incidents set|insert into incident_followups/i.test(s)));
  assert.ok(!chargeMarkers(mock.seenSql));
});

test('staff/admin only — a guardian, member, or null actor is refused', async () => {
  const mock = makeMock({ members: seededMembers() });
  for (const actor of [guardianActor(), memberActor(), null]) {
    await assert.rejects(
      () => createIncident(mock.db, ON, { actor, memberId: M_WAU, type: 'other', description: 'x' }),
      (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
    );
    await assert.rejects(
      () => listIncidents(mock.db, { actor, memberId: M_WAU }),
      (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
    );
  }
  // Nothing was written by any refused attempt.
  assert.equal(mock.incidents.length, 0);
});

test('a card-payload field is rejected on create (guard triggers on the key name)', async () => {
  const mock = makeMock({ members: seededMembers() });
  await assert.rejects(
    // `cvv` is a known card field name — the shared guard rejects it on the key alone,
    // so no card-like number ever appears in this source.
    () => createIncident(mock.db, ON, { actor: staff(), memberId: M_WAU, type: 'other', description: 'x', cvv: '000' } as any),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.incidents.length, 0);
});

test('route table + handler dispatch', async () => {
  assert.equal(isIncidentsPath('POST', ['v1', 'incidents']), true);
  assert.equal(isIncidentsPath('GET', ['v1', 'incidents']), true);
  assert.equal(isIncidentsPath('GET', ['v1', 'incidents', M_WAU]), true);
  assert.equal(isIncidentsPath('PATCH', ['v1', 'incidents', M_WAU]), true);
  assert.equal(isIncidentsPath('DELETE', ['v1', 'incidents', M_WAU]), false);
  assert.equal(isIncidentsPath('GET', ['v1', 'members']), false);

  const mock = makeMock({ members: seededMembers() });
  // POST via the handler
  const created = await handleIncidents({
    method: 'POST', parts: ['v1', 'incidents'], actor: staff(),
    body: { memberId: M_WAU, type: 'behavior', description: 'Pushed another student.' },
    db: mock.db, env: ON,
  });
  assert.equal(created.status, 201);
  const id = (created.body as any).incident.id;

  // GET list via query string
  const listed = await handleIncidents({
    method: 'GET', parts: ['v1', 'incidents'], search: new URLSearchParams({ member: M_WAU }),
    actor: staff(), body: {}, db: mock.db, env: ON,
  });
  assert.equal((listed.body as any).count, 1);

  // GET one
  const one = await handleIncidents({
    method: 'GET', parts: ['v1', 'incidents', id], actor: staff(), body: {}, db: mock.db, env: ON,
  });
  assert.equal((one.body as any).incident.id, id);

  // PATCH
  const patched = await handleIncidents({
    method: 'PATCH', parts: ['v1', 'incidents', id], actor: staff(),
    body: { follow_up_status: 'resolved' }, db: mock.db, env: ON,
  });
  assert.equal((patched.body as any).incident.followUpStatus, 'resolved');
});
