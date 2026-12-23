/**
 * Black belt midterm tracker: schema, family vs staff writes, point restart,
 * tournament counts, and the Red / Black checklist. Sample names only.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { evaluateBlackBelt } from '../src/black-belt-progression.ts';
import {
  midtermCountsTowardDegree,
  passMarkFor,
  tournamentCountsTowardDegree,
} from '../src/black-belt-tracker.ts';
import { parseBlackBeltExtras, extrasReport } from '../src/black-belt-extras-sync.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_bb_tracker_test';
const SECRET = 'dev-only-secret';
process.env.CRM_TOKEN_SECRET = SECRET;
process.env.AUTHORIZENET_MODE = 'sandbox';
process.env.BILLING_CHARGES_ENABLED = '0';

const root = dirname(fileURLToPath(import.meta.url));

let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

function token(role: 'admin' | 'staff' | 'guardian' | 'member', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: role === 'staff' ? ['waunakee'] : ['waunakee', 'verona'],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    ...extra,
  }, SECRET);
}

async function api(method: string, path: string, tok?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(tok ? { authorization: 'Bearer ' + tok } : {}),
      'content-type': 'application/json',
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json: json as Record<string, any> };
}

before(async () => {
  bootstrapDatabase('crm_bb_tracker_test');
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  grantCrmApp();
  const app = createApp(pool);
  const server = createServer((req, res) => { void app.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  base = 'http://127.0.0.1:' + port;
  close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});

after(async () => {
  if (close) await close();
  if (pool) await pool.end();
});

test('migration 163 adds tracker columns and tournament constraints', async () => {
  const sql = readFileSync(join(root, '../migrations/163_black_belt_tournaments_and_fields.sql'), 'utf8');
  assert.match(sql, /classes_done integer not null default 0/);
  const cols = await pool.query(
    `select column_name from information_schema.columns
      where table_name = 'black_belt_progress'
        and column_name in ('classes_done', 'registered', 'approved', 'tag', 'test_date', 'stripes', 'rank_start_on')
      order by column_name`,
  );
  assert.deepEqual(cols.rows.map(row => row.column_name), [
    'approved', 'classes_done', 'rank_start_on', 'registered', 'stripes', 'tag', 'test_date',
  ]);
  const idx = await pool.query(
    `select indexname from pg_indexes where tablename = 'black_belt_tournaments' order by indexname`,
  );
  const names = idx.rows.map(row => row.indexname);
  assert.equal(names.includes('black_belt_tournaments_member_firebase_uidx'), true);
  assert.equal(names.includes('black_belt_tournaments_member_date_idx'), true);
  const targets = await pool.query(
    `select canonical_id, midterm_points, grandfather_midterm_points, team_gate
       from degree_requirements
      where canonical_id in ('songahm.bb1', 'songahm.bb2', 'songahm.bb3')
      order by canonical_id`,
  );
  assert.deepEqual(targets.rows.map(row => [row.canonical_id, row.midterm_points, row.grandfather_midterm_points, row.team_gate]), [
    ['songahm.bb1', 36, 36, null],
    ['songahm.bb2', 75, 70, null],
    ['songahm.bb3', 115, 100, 'Legacy'],
  ]);
});

test('pass marks, degree restart, and tournament counting stay on the Dec 17 rules', () => {
  assert.equal(passMarkFor('songahm.red_black'), 7);
  assert.equal(passMarkFor('songahm.bb1'), 8);
  assert.equal(midtermCountsTowardDegree('2026-05-01', '2026-06-01'), false);
  assert.equal(midtermCountsTowardDegree('2026-06-01', '2026-06-01'), true);
  assert.equal(tournamentCountsTowardDegree({
    canonicalId: 'songahm.red_black',
    rankStartDate: '2026-01-01',
    eventDate: '2026-08-01',
    isInSchool: true,
    name: 'LVLUP Invitational',
  }), true);
  assert.equal(tournamentCountsTowardDegree({
    canonicalId: 'songahm.bb2',
    rankStartDate: '2026-06-01',
    eventDate: '2026-05-01',
    isChampion: true,
    division: 'champion',
  }), false);
  assert.equal(tournamentCountsTowardDegree({
    canonicalId: 'songahm.bb2',
    rankStartDate: '2026-06-01',
    eventDate: '2026-08-01',
    isChampion: true,
    division: 'champion',
  }), true);

  const restarted = evaluateBlackBelt({
    canonicalId: 'songahm.bb2',
    rankStartDate: '2026-06-01',
    asOf: '2027-01-15',
    progress: { midterms: [{ date: '2025-01-01', total: 40 }, { date: '2026-08-01', total: 5 }] },
  });
  assert.equal(restarted.priorPoints, 40);
  assert.equal(restarted.points, 5);
  assert.equal(restarted.pointsTarget, 70);
  assert.equal(restarted.grandfathered, true);

  const fresh = evaluateBlackBelt({
    canonicalId: 'songahm.bb3',
    rankStartDate: '2027-01-01',
    asOf: '2027-06-01',
    progress: { midterms: [{ date: '2027-03-01', total: 10 }] },
  });
  assert.equal(fresh.pointsTarget, 115);
  assert.equal(fresh.grandfathered, false);
});

test('staff and family auth, midterms, tournaments, and the Red / Black checklist', async () => {
  const family = await pool.query(`insert into families (display_name) values ('Sample household') returning id`);
  const other = await pool.query(`insert into families (display_name) values ('Other household') returning id`);
  const familyId = family.rows[0].id as string;
  const otherId = other.rows[0].id as string;
  const child = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status)
     values ($1, 'waunakee', 'Riley', 'Sample', 'active') returning id`,
    [familyId],
  );
  const away = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status)
     values ($1, 'verona', 'Avery', 'Sample', 'active') returning id`,
    [otherId],
  );
  const childId = child.rows[0].id as string;
  const awayId = away.rows[0].id as string;
  await pool.query(
    `insert into black_belt_progress (
       source_key, member_id, bb_rank, canonical_rank_id, rank_start_on, classes, stripes, source
     ) values ('bb_riley', $1, '2nd', 'songahm.bb2', '2026-01-15', 0, '{}'::jsonb, 'firebase')`,
    [childId],
  );
  await pool.query(
    `insert into member_belt_status (member_id, belt_system, verified_rank_key, verified_source)
     values ($1, 'taekwondo', 'bb2', 'staff')`,
    [childId],
  );

  const staff = token('staff', { locationIds: ['waunakee'] });
  const member = token('member', { familyIds: [familyId], memberId: childId });
  const outsider = token('member', { familyIds: [otherId], memberId: awayId });
  const guardian = token('guardian', { familyIds: [familyId] });

  const staffGet = await api('GET', '/v1/members/' + childId + '/black-belt', staff);
  assert.equal(staffGet.status, 200);
  assert.equal(staffGet.json.blackBelt.rank, '2nd');
  assert.equal(typeof staffGet.json.blackBelt.midterms, 'number');
  assert.equal(Array.isArray(staffGet.json.blackBelt.midtermScores), true);
  assert.equal(Array.isArray(staffGet.json.blackBelt.tournaments), true);

  const familyGet = await api('GET', '/v1/members/' + childId + '/black-belt', member);
  assert.equal(familyGet.status, 200);
  const rankGet = await api('GET', '/v1/members/' + childId + '/rank', guardian);
  assert.equal(rankGet.status, 200);
  assert.equal(rankGet.json.blackBelt.canonicalRankId, 'songahm.bb2');
  assert.equal((await api('GET', '/v1/members/' + childId + '/black-belt', outsider)).status, 404);
  assert.equal((await api('GET', '/v1/members/' + childId + '/rank', outsider)).status, 404);

  const memberMid = await api('POST', '/v1/members/' + childId + '/black-belt/midterms', member, {
    testDate: '2026-06-01', formScore: 3, weaponsScore: 1, sparringScore: 2,
  });
  assert.equal(memberMid.status, 403);

  const added = await api('POST', '/v1/members/' + childId + '/black-belt/midterms', staff, {
    testDate: '2026-06-01', formScore: 4, weaponsScore: 2, sparringScore: 2, notes: 'Sample midterm',
  });
  assert.equal(added.status, 201);
  assert.equal(added.json.midterm.totalScore, 8);
  assert.equal(added.json.midterm.passed, true);
  assert.equal(added.json.blackBelt.points, 8);
  assert.equal(added.json.blackBelt.pointsTarget, 70);
  const midtermId = added.json.midterm.id as string;

  const edited = await api('PATCH', '/v1/members/' + childId + '/black-belt/midterms/' + midtermId, staff, {
    formScore: 3, weaponsScore: 1, sparringScore: 2,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.blackBelt.points, 6);

  const prior = await api('POST', '/v1/members/' + childId + '/black-belt/midterms', staff, {
    testDate: '2025-06-01', totalScore: 9,
  });
  assert.equal(prior.status, 201);
  assert.equal(prior.json.blackBelt.points, 6);
  assert.equal(prior.json.blackBelt.priorPoints, 9);

  const removed = await api('DELETE', '/v1/members/' + childId + '/black-belt/midterms/' + midtermId, staff);
  assert.equal(removed.status, 200);
  assert.equal(removed.json.blackBelt.points, 0);
  const kept = await pool.query(`select superseded_at is not null as gone from black_belt_midterms where id = $1`, [midtermId]);
  assert.equal(kept.rows[0].gone, true);

  const memberTour = await api('POST', '/v1/members/' + childId + '/black-belt/tournaments', member, {
    eventDate: '2026-08-01', name: 'Sample Champion Open', division: 'champion', isChampion: true,
  });
  assert.equal(memberTour.status, 201);
  assert.equal(memberTour.json.blackBelt.tournamentsCount, 1);
  const tourId = memberTour.json.tournamentId as string;
  const goneTour = await api('DELETE', '/v1/members/' + childId + '/black-belt/tournaments/' + tourId, member);
  assert.equal(goneTour.status, 200);
  assert.equal(goneTour.json.blackBelt.tournamentsCount, 0);
  const tourKept = await pool.query(`select superseded_at is not null as gone from black_belt_tournaments where id = $1`, [tourId]);
  assert.equal(tourKept.rows[0].gone, true);

  const checklist = await api('PATCH', '/v1/members/' + childId + '/black-belt/checklist', member, {
    stripes: { blue: true, black: true, silver: false, gold: false },
    classesDone: 12,
    registered: true,
  });
  assert.equal(checklist.status, 200);
  assert.equal(checklist.json.blackBelt.classesDone, 12);
  assert.equal(checklist.json.blackBelt.registered, true);
  assert.equal(checklist.json.blackBelt.stripes.blue, 1);

  const blocked = await api('PATCH', '/v1/members/' + childId + '/black-belt/checklist', member, {
    approved: true, rank: '3rd', tag: 'Hold',
  });
  assert.equal(blocked.status, 403);

  const staffPatch = await api('PATCH', '/v1/members/' + childId + '/black-belt', staff, {
    approved: true, tag: 'Ready', testDate: '2026-12-12', classesDone: 14,
  });
  assert.equal(staffPatch.status, 200);
  assert.equal(staffPatch.json.blackBelt.approved, true);
  assert.equal(staffPatch.json.blackBelt.tag, 'Ready');
  assert.equal(staffPatch.json.blackBelt.testDate, '2026-12-12');

  const memberStaffPatch = await api('PATCH', '/v1/members/' + childId + '/black-belt', member, { approved: true });
  assert.equal(memberStaffPatch.status, 403);
});

test('the extras parser reads a board snapshot and the report stays non-PII', () => {
  const nodes = parseBlackBeltExtras({
    students: [{
      key: 'bb_sample',
      name: 'Riley Sample',
      bb: {
        rank: 'red-black',
        classesDone: 18,
        registered: true,
        approved: false,
        tag: 'Ready',
        testDate: '2026-12-12',
        stripes: { blue: true, black: 1, silver: 0, gold: 0 },
        tournaments: [{ date: '2026-08-01', name: 'LVLUP In-school', req: 'tourC', city: 'Waunakee' }],
        midterms: [{ date: '2026-06-01', form: 3, weapons: 1, spar: 2 }],
      },
    }],
  });
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].classesDone, 18);
  assert.equal(nodes[0].tournaments.length, 1);
  assert.equal(nodes[0].tournaments[0].isChampion, true);
  assert.equal(nodes[0].midterms[0].total, 6);
  const report = extrasReport({
    nodes: 1, linked: 1, reviewCount: 0, progress: 1,
    tournamentInserts: 1, tournamentUpdates: 0, midtermInserts: 1, unmatched: 0,
  }, false);
  const dumped = JSON.stringify(report);
  assert.equal(dumped.includes('Riley'), false);
  assert.equal(dumped.includes('@'), false);
  assert.equal(report.dryRun, true);
  const script = readFileSync(join(root, '../scripts/sync-firebase-black-belt-extras.mjs'), 'utf8');
  assert.match(script, /--apply/);
  assert.match(script, /Dry-run/);
});
