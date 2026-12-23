import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRanksCell } from '../src/gymdesk-export.ts';
import { parseGymdeskRankLine } from '../src/gymdesk-rank-line.ts';
import { rankProgramCode } from '../src/import-job.ts';
import { currentRankOrder } from '../src/current-rank.ts';
import { RANKS, programByCode } from '../src/ranks.ts';
import {
  RANK_REFRESH_SOURCE,
  RANK_REFRESH_TEST_REF,
  applyRankRefresh,
  assertRefreshProject,
  handleBlackBeltCard,
  handleRankRefresh,
  planRankRefresh,
  projectRefFromDatabaseUrl,
  rankRefreshEnabled,
  resolveGymdeskBelt,
  type CrmRankMember,
  type RankSourceMember,
} from '../src/rank-refresh.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { signToken } from '../src/auth.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MEMBER = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';

function line(belt: string, program: string, date = '6/1/2026', ages = ''): string {
  const age = ages ? ` ${ages}` : '';
  return `${belt} - ${program}${age} [${date}]`;
}

function member(partial: Partial<RankSourceMember> & Pick<RankSourceMember, 'gymdeskId' | 'ranksCell'>): RankSourceMember {
  return {
    locationId: 'waunakee',
    exportStatus: 'active',
    ...partial,
  };
}

function match(id: string, status = 'active', rankLabel: string | null = null, programLabel: string | null = null): CrmRankMember {
  return { id, status, locationId: 'waunakee', rankLabel, programLabel };
}

test('the Ranks column keeps the belt and the program suffix', () => {
  const cell = [
    line('Green - Decided', 'Taekwondo', '12/9/2026', '(Ages 8-Adult)'),
    line('Recruit', 'Movement Academy', '1/2/2026'),
    line('Red / Black', 'Taekwondo', '6/1/2025', '(Ages 8-Adult)'),
    'White - Taekwondo',
  ].join('\n');
  const parsed = parseRanksCell('42', cell, 2);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].rank, 'Green - Decided');
  assert.equal(parsed.rows[0].program, 'taekwondo');
  assert.equal(parsed.rows[0].awardedOn, '2026-12-09');
  assert.equal(parsed.rows[1].rank, 'Recruit');
  assert.equal(parsed.rows[1].program, 'movement academy');
  assert.equal(parsed.rows[2].rank, 'Red / Black');
  assert.equal(parsed.rejected.length, 1);
  assert.equal(parsed.rejected[0].reason, 'missing_rank');
});

test('every school program resolves, and a leadership line is not a rank', () => {
  const cases: [string, string, string | null][] = [
    [line('White', 'Taekwondo', '1/2/2024', '(Ages 8-Adult)'), 'songahm.white', null],
    [line('Green - Recommended', 'Taekwondo', '1/2/2024', '(Ages 8-Adult)'), 'songahm.green_recommended', null],
    [line('Green - Decided', 'Taekwondo', '2/2/2024', '(Ages 8-Adult)'), 'songahm.green_decided', null],
    [line('Tiger White Belt', 'Tigers', '1/2/2024', '(Ages 5-7)'), 'tiger.white', null],
    [line('White', 'Mini Tigers', '1/2/2024', '(Ages 3-4)'), 'mini_tiger.white', null],
    [line('Yellow Solid', 'MPK Ranks', '1/2/2024'), 'mpk.yellow', null],
    [line('Level 1 - Connector', 'LVLUP Legacy', '1/2/2024'), 'legacy.l1', null],
    [line('Red Collar', 'ATA Instructor Certification', '1/2/2024'), 'ata_instructor.red_collar', null],
    [line('Recruit', 'Movement Academy', '1/2/2024'), 'goninja.recruit', null],
    [line('Completed', 'Movement Academy', '3/2/2024'), 'goninja.completed', null],
    [line('9th Grade White Belt', 'Athlete Development Program', '1/2/2024', '(Ages 8-Adult)'), 'songahm.white', null],
    [line('White Belt', 'Taekwondo', '1/2/2024', '(Ages 8-Adult)'), 'songahm.white', null],
  ];
  for (const [text, canonical] of cases) {
    const parsed = parseGymdeskRankLine(text);
    assert.equal(parsed.ok, true, text);
    if (!parsed.ok) continue;
    assert.equal(resolveGymdeskBelt(parsed.programCode, parsed.belt)?.canonicalId, canonical, text);
  }
  const leaders = parseGymdeskRankLine(line('Captain', 'Tiger Leadership Team', '1/2/2024'));
  assert.equal(leaders.ok && leaders.recordOnly, true);
  const spaced = parseGymdeskRankLine('Recruit  - Movement Academy [1/2/2026]');
  assert.equal(spaced.ok && spaced.belt, 'Recruit');
  assert.equal(spaced.ok && resolveGymdeskBelt(spaced.programCode, spaced.belt)?.canonicalId, 'goninja.recruit');
});

test('program labels map without sending an unknown program to Songahm', () => {
  assert.equal(rankProgramCode('Movement Academy'), 'goninja');
  assert.equal(rankProgramCode('MPK Ranks'), 'mpk');
  assert.equal(rankProgramCode('LVLUP Legacy'), 'legacy');
  assert.equal(rankProgramCode('ATA Instructor Certification'), 'ata_instructor');
  assert.equal(rankProgramCode('Athlete Development Program'), 'adp');
  assert.equal(rankProgramCode('Tiger Leadership Team'), 'tiger_leaders');
  assert.equal(rankProgramCode('nonsense'), 'songahm');
});

test('catalog names fit the member label columns', () => {
  for (const rank of RANKS) assert.ok(rank.name.length <= 40, rank.name);
  for (const program of ['songahm', 'tiger', 'mini_tiger', 'goninja', 'mpk', 'legacy', 'ata_instructor', 'adp']) {
    const name = programByCode(program)?.name || '';
    assert.ok(name.length > 0 && name.length <= 80, name);
  }
});

test('same-day awards pick the higher ladder position', () => {
  const matches = new Map([['42', match(MEMBER)]]);
  const plan = planRankRefresh({
    members: [member({
      gymdeskId: '42',
      ranksCell: [
        line('Green - Recommended', 'Taekwondo', '6/1/2026', '(Ages 8-Adult)'),
        line('Green - Decided', 'Taekwondo', '6/1/2026', '(Ages 8-Adult)'),
        line('Purple - Recommended', 'Taekwondo', '6/1/2026', '(Ages 8-Adult)'),
      ].join('\n'),
    })],
    matches,
  });
  assert.equal(plan.stopped, false);
  assert.equal(plan.awards.length, 3);
  assert.equal(plan.labels[0].rankLabel, 'Purple - Recommended');
  const decided = resolveGymdeskBelt('songahm', 'Green - Decided');
  const recommended = resolveGymdeskBelt('songahm', 'Green - Recommended');
  assert.ok(decided && recommended && decided.sortOrder > recommended.sortOrder);
});

test('an unresolved live label stops the apply, a former label does not', () => {
  const matches = new Map([
    ['42', match(MEMBER, 'active')],
    ['43', match(OTHER, 'cancelled')],
  ]);
  const live = planRankRefresh({
    members: [member({ gymdeskId: '42', ranksCell: line('Not A Belt', 'Taekwondo', '1/2/2026', '(Ages 8-Adult)') })],
    matches,
  });
  assert.equal(live.stopped, true);
  assert.equal(live.unresolved[0].label, 'Not A Belt');
  const waived = planRankRefresh({
    members: [member({ gymdeskId: '42', ranksCell: line('Not A Belt', 'Taekwondo', '1/2/2026', '(Ages 8-Adult)') })],
    matches,
    waived: ['not a belt'],
  });
  assert.equal(waived.stopped, false);
  const former = planRankRefresh({
    members: [member({
      gymdeskId: '43',
      exportStatus: 'former',
      ranksCell: line('Not A Belt', 'Taekwondo', '1/2/2026', '(Ages 8-Adult)'),
    })],
    matches,
  });
  assert.equal(former.stopped, false);
  assert.equal(former.skippedFormer, 1);
  assert.equal(former.awards.length, 0);
});

test('a live member who is not in the CRM is counted and not inserted', () => {
  const plan = planRankRefresh({
    members: [member({ gymdeskId: '44', ranksCell: line('White', 'Taekwondo', '1/2/2026', '(Ages 8-Adult)') })],
    matches: new Map(),
  });
  assert.equal(plan.memberNotInCrm, 1);
  assert.equal(plan.awards.length, 0);
  assert.equal(plan.stopped, false);
});

test('apply inserts once, updates only the two label columns, and does not remove rows', async () => {
  const matches = new Map([['42', match(MEMBER)]]);
  const plan = planRankRefresh({
    members: [member({ gymdeskId: '42', ranksCell: line('White', 'Taekwondo', '1/2/2026', '(Ages 8-Adult)') })],
    matches,
  });
  const sql: string[] = [];
  const client = {
    query: async (text: string) => {
      sql.push(text);
      if (/with rank as/i.test(text)) return { rows: [{ rank_found: 1, inserted: 1 }], rowCount: 1 };
      if (/update members/i.test(text)) return { rows: [], rowCount: 1 };
      if (/imported_rank_history/i.test(text)) return { rows: [], rowCount: 4 };
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
  };
  const pool = {
    query: client.query,
    connect: async () => client,
  } as unknown as SqlPool;
  const first = await applyRankRefresh(pool, plan);
  assert.equal(first.inserted, 1);
  assert.equal(first.labelsUpdated, 1);
  const joined = sql.join('\n');
  assert.match(joined, /insert into member_rank_events/i);
  assert.match(joined, /not exists/i);
  assert.match(joined, new RegExp(RANK_REFRESH_SOURCE));
  assert.match(joined, /set rank_label = \$2,\s+program_label = \$3/i);
  assert.equal(/\bdelete\s+from\b/i.test(joined), false);
  assert.equal(/\btruncate\b/i.test(joined), false);
  const memberUpdate = sql.find(text => /update members/i.test(text)) || '';
  assert.match(memberUpdate, /rank_label/);
  assert.match(memberUpdate, /program_label/);
  assert.equal(/email|phone|status/i.test(memberUpdate), false);

  sql.length = 0;
  client.query = async (text: string) => {
    sql.push(text);
    if (/with rank as/i.test(text)) return { rows: [{ rank_found: 1, inserted: 0 }], rowCount: 1 };
    if (/update members/i.test(text)) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  };
  const second = await applyRankRefresh(pool, { ...plan, labels: [] });
  assert.equal(second.inserted, 0);
  assert.equal(second.alreadyPresent, 1);
  assert.equal(second.labelsUpdated, 0);
});

test('the project ref must match, and production is refused unless allowed', () => {
  const testUrl = `postgres://postgres.${RANK_REFRESH_TEST_REF}@db.${RANK_REFRESH_TEST_REF}.supabase.co:5432/postgres`;
  assert.equal(projectRefFromDatabaseUrl(testUrl), RANK_REFRESH_TEST_REF);
  assert.equal(
    projectRefFromDatabaseUrl(`postgres://crm_owner.${RANK_REFRESH_TEST_REF}:secret@aws-0-us-east-1.pooler.supabase.com:6543/postgres`),
    RANK_REFRESH_TEST_REF,
  );
  assert.doesNotThrow(() => assertRefreshProject(RANK_REFRESH_TEST_REF, RANK_REFRESH_TEST_REF, false));
  assert.throws(() => assertRefreshProject(RANK_REFRESH_TEST_REF, 'someoneelse00000000', false));
  assert.throws(() => assertRefreshProject('ywyvprxxtbosdfsydhrg', 'ywyvprxxtbosdfsydhrg', false));
  assert.doesNotThrow(() => assertRefreshProject('ywyvprxxtbosdfsydhrg', 'ywyvprxxtbosdfsydhrg', true));
  assert.equal(rankRefreshEnabled(undefined), false);
  assert.equal(rankRefreshEnabled({ RANK_REFRESH_ENABLED: '0' }), false);
  assert.equal(rankRefreshEnabled({ RANK_REFRESH_ENABLED: '1' }), true);
});

test('current rank orders by date, then ladder position, then event id', () => {
  assert.equal(currentRankOrder('e', 'rk'), 'e.awarded_on desc, rk.sort_order desc, e.id desc');
  const platform = readFileSync(join(root, '../src/platform-api.ts'), 'utf8');
  const audience = readFileSync(join(root, '../src/audience.ts'), 'utf8');
  const search = readFileSync(join(root, '../src/member-search.ts'), 'utf8');
  assert.equal(platform.includes("currentRankOrder('e', 'rk')"), true);
  assert.equal(audience.includes("currentRankOrder('e', 'rk2')"), true);
  assert.equal(search.includes("currentRankOrder('e', 'r')"), true);
});

test('migration 142 adds the refresh source and the midterm tables', () => {
  const sql = readFileSync(join(root, '../migrations/142_rank_refresh_midterms.sql'), 'utf8');
  assert.match(sql, /gymdesk_refresh/);
  assert.match(sql, /black_belt_midterms/);
  assert.match(sql, /black_belt_progress/);
  assert.match(sql, /black_belt_link_review/);
  assert.equal(/\bdelete\s+from\b/i.test(sql), false);
  const wrangler = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  const example = readFileSync(join(root, '../worker/wrangler.production.jsonc.example'), 'utf8');
  assert.match(wrangler, /"RANK_REFRESH_ENABLED": "0"/);
  assert.match(example, /"RANK_REFRESH_ENABLED": "0"/);
});

test('the staff route stays off until the flag is exactly 1', async () => {
  const queries: string[] = [];
  const pool = {
    query: async (text: string) => {
      queries.push(text);
      return { rows: [], rowCount: 0 };
    },
    connect: async () => { throw new Error('connect unused'); },
  } as unknown as SqlPool;
  const off = await handleRankRefresh({
    actor: { role: 'admin', email: 'a@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 0 },
    body: { projectRef: RANK_REFRESH_TEST_REF, members: [] },
    pool,
    env: {},
  });
  assert.equal(off.status, 404);
  assert.equal(queries.length, 0);

  const dry = await handleRankRefresh({
    actor: { role: 'staff', email: 's@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 0 },
    body: {
      projectRef: RANK_REFRESH_TEST_REF,
      commit: false,
      members: [member({ gymdeskId: '42', ranksCell: line('White', 'Taekwondo', '1/2/2026', '(Ages 8-Adult)') })],
    },
    pool: {
      query: async () => ({
        rows: [{
          id: MEMBER, status: 'active', location_id: 'waunakee',
          rank_label: null, program_label: null, firebase_student_key: 'gymdesk_42',
        }],
        rowCount: 1,
      }),
      connect: async () => { throw new Error('dry run must not open a transaction'); },
    } as unknown as SqlPool,
    env: { RANK_REFRESH_ENABLED: '1', CRM_PROJECT_REF: RANK_REFRESH_TEST_REF },
  });
  assert.equal(dry.status, 200);
  const body = dry.body as { dryRun: boolean; written: boolean; stopped: boolean; awards: number };
  assert.equal(body.dryRun, true);
  assert.equal(body.written, false);
  assert.equal(body.stopped, false);
  assert.equal(body.awards, 1);
});

test('the worker route is 404 while the flag is unset', async () => {
  const secret = 'test-only-secret';
  const token = signToken({
    role: 'admin', email: 'admin@example.test', locationIds: ['waunakee'],
    familyIds: [], memberId: null, canFinance: true,
  }, secret);
  let queries = 0;
  const pool = {
    query: async () => { queries += 1; return { rows: [], rowCount: 0 }; },
    connect: async () => { throw new Error('unused'); },
  };
  const env = {
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: secret,
    HYPERDRIVE: { connectionString: `postgres://postgres.${RANK_REFRESH_TEST_REF}@db.${RANK_REFRESH_TEST_REF}.supabase.co:5432/postgres` },
  } as CrmWorkerEnv;
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/rank-refresh', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ projectRef: RANK_REFRESH_TEST_REF, members: [] }),
  }), env, undefined, { pool: pool as never });
  assert.equal(res.status, 404);
  assert.equal(queries, 0);
  const text = await res.text();
  assert.equal(text.includes(RANK_REFRESH_TEST_REF) && text.includes('postgres'), false);
});

test('the black belt card is empty when there is no row, and a member cannot read another family', async () => {
  const staff = { role: 'staff' as const, email: 's@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 0 };
  const pool = {
    query: async (text: string) => {
      if (/from members/i.test(text)) return { rows: [{ id: MEMBER, family_id: 'fam1', location_id: 'waunakee' }], rowCount: 1 };
      if (/black_belt/i.test(text)) return { rows: [], rowCount: 0 };
      throw new Error(text);
    },
  } as unknown as Sql;
  const card = await handleBlackBeltCard({ actor: staff, memberId: MEMBER, pool });
  assert.equal(card.status, 200);
  assert.deepEqual((card.body as { blackBelt: null }).blackBelt, null);
  const own = await handleBlackBeltCard({
    actor: { ...staff, role: 'member', memberId: MEMBER, familyIds: ['fam1'] },
    memberId: MEMBER,
    pool,
  });
  assert.equal(own.status, 200);
  await assert.rejects(
    () => handleBlackBeltCard({
      actor: { ...staff, role: 'member', memberId: '00000000-0000-4000-8000-0000000000a2', familyIds: ['fam2'] },
      memberId: MEMBER,
      pool,
    }),
    (err: unknown) => err instanceof Error && /Not found/.test(err.message),
  );
});
