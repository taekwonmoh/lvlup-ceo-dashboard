/**
 * Member-portal rank + referral share URL.
 * Mocked SQL only. Does not touch a live database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signToken } from '../src/auth.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { loadPortalRanks } from '../src/member-portal-rank.ts';
import { shareLink } from '../src/referral-bonus.ts';

const SECRET = 'test-only-secret';
const FAMILY = '00000000-0000-4000-8000-00000000f001';
const LEGACY = '00000000-0000-4000-8000-00000000a001';
const BELT = '00000000-0000-4000-8000-00000000a002';
const NONE = '00000000-0000-4000-8000-00000000a003';

type Row = Record<string, unknown>;

function token(role: 'guardian' | 'member' | 'staff', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: role === 'staff' ? ['waunakee'] : [],
    familyIds: role === 'staff' ? [] : [FAMILY],
    memberId: role === 'member' ? LEGACY : null,
    canFinance: false,
    ...extra,
  }, SECRET);
}

function mockPool(seed: {
  ranks?: Record<string, { rank_label?: string | null; events?: Row[]; status?: Row | null; legacy?: Row | null }>;
  referralCode?: string | null;
  referrals?: Row[];
}) {
  const members: Record<string, Row> = {
    [LEGACY]: {
      id: LEGACY, family_id: FAMILY, location_id: 'waunakee', first_name: 'Ada', last_name: 'Sample',
      status: 'active', plan_name: 'Legacy', ata_membership_number: 'hidden-ata', gymdesk_member_id: 'hidden-gd',
    },
    [BELT]: {
      id: BELT, family_id: FAMILY, location_id: 'waunakee', first_name: 'Ben', last_name: 'Sample',
      status: 'active', plan_name: 'Core', ata_membership_number: 'hidden-ata', gymdesk_member_id: 'hidden-gd',
    },
    [NONE]: {
      id: NONE, family_id: FAMILY, location_id: 'waunakee', first_name: 'Cam', last_name: 'Sample',
      status: 'active', plan_name: 'Core', ata_membership_number: 'hidden-ata', gymdesk_member_id: 'hidden-gd',
    },
  };
  const ranks = seed.ranks || {};

  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
    const empty = { rows: [] as Row[], rowCount: 0 };

    if (q.includes('from families where id')) {
      return { rows: [{ id: FAMILY, display_name: 'Sample Family' }], rowCount: 1 };
    }
    if (q.includes('from guardian_families')) return empty;
    if (q.includes('from members where family_id')) {
      return {
        rows: Object.values(members).map(row => ({
          id: row.id, location_id: row.location_id, first_name: row.first_name, last_name: row.last_name, status: row.status,
        })),
        rowCount: 3,
      };
    }
    if (q.includes('from members m') && q.includes('where m.id')) {
      const row = members[String(params[0])];
      return row ? { rows: [{ ...row }], rowCount: 1 } : empty;
    }
    if (q.includes('rank_label') && q.includes('from members')) {
      const ids = (params[0] as string[]) || [];
      const rows = ids.map(id => ({
        id,
        rank_label: ranks[id]?.rank_label ?? null,
        location_id: members[id]?.location_id ?? null,
      }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from member_belt_status') && q.includes('any(')) {
      const ids = (params[0] as string[]) || [];
      const rows = ids.map(id => ranks[id]?.status).filter(Boolean) as Row[];
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from member_belt_status where member_id')) {
      const status = ranks[String(params[0])]?.status;
      return status ? { rows: [status], rowCount: 1 } : empty;
    }
    if (q.includes('from member_rank_events')) {
      const ids = (params[0] as string[]) || [];
      const rows = ids.flatMap(id => (ranks[id]?.events || []).map(event => ({ member_id: id, ...event })));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from legacy_progress')) {
      const ids = Array.isArray(params[0]) ? params[0] as string[] : [String(params[0])];
      const rows = ids.map(id => ranks[id]?.legacy).filter(Boolean).map(row => ({ ...row })) as Row[];
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members where id =')) {
      const id = String(params[0]);
      const row = members[id];
      return row ? { rows: [{ id, family_id: row.family_id, location_id: row.location_id }], rowCount: 1 } : empty;
    }
    if (q.includes('from rank_change_requests')) return empty;
    if (q.includes('from black_belt_progress') || q.includes('from black_belt')) return empty;
    if (q.includes('from referral_codes')) {
      return seed.referralCode
        ? { rows: [{ code: seed.referralCode, member_id: null, location_id: 'waunakee' }], rowCount: 1 }
        : empty;
    }
    if (q.includes('from referrals')) {
      const rows = seed.referrals || [];
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from referral_rewards')) return empty;
    if (q.includes('from locations')) return { rows: [{ location_id: 'waunakee' }], rowCount: 1 };
    return empty;
  };

  return { query, connect: async () => ({ query, release() {} }) };
}

async function call(path: string, pool: ReturnType<typeof mockPool>, role: 'guardian' | 'member' = 'guardian') {
  return dispatchCrm({
    method: 'GET',
    url: new URL('https://crm.test' + path),
    authorization: 'Bearer ' + token(role),
    readBody: async () => '',
    pool: pool as never,
    env: {
      AUTHORIZENET_MODE: 'sandbox',
      BILLING_CHARGES_ENABLED: '0',
      AUTOMATION_DELIVERY_ENABLED: '0',
      PUSH_DELIVERY_ENABLED: '0',
      WEBHOOK_DELIVERY_ENABLED: '0',
      QBO_ENABLED: '0',
    },
    tokenSecret: SECRET,
    allowLocalTokens: true,
  });
}

const LEGACY_SEED = {
  rank_label: '3rd Degree Black Belt',
  events: [
    { program_code: 'legacy', name: 'Level 4 - Drill Leader', canonical_id: 'legacy.l4', awarded_on: '2026-06-01', created_at: '2026-06-01' },
    { program_code: 'songahm', name: '3rd Degree Black Belt', canonical_id: 'songahm.bb3', awarded_on: '2026-05-01', created_at: '2026-05-01' },
  ],
  status: null,
  legacy: { member_id: LEGACY, level: 4, collar_key: 'rb', belt_label: '3rd Degree Black Belt', level_dates: {} },
};

const BELT_SEED = {
  rank_label: 'Camo - Recommended',
  events: [
    { program_code: 'songahm', name: 'Camo - Recommended', canonical_id: 'songahm.camo_recommended', awarded_on: '2026-04-01', created_at: '2026-04-01' },
  ],
  status: null,
  legacy: null,
};

test('shareLink returns the public booking URL', () => {
  assert.equal(shareLink('ab12cd34').shareUrl, 'https://lvlupma.com/book?ref=AB12CD34');
});

test('portal ranks: Songahm belt plus Legacy level and collar, belt only, and no rank', async () => {
  const pool = mockPool({
    ranks: {
      [LEGACY]: LEGACY_SEED,
      [BELT]: BELT_SEED,
      [NONE]: { rank_label: null, events: [], status: null, legacy: null },
    },
  });

  const resolved = await loadPortalRanks(pool as never, [LEGACY, BELT, NONE]);
  assert.equal(resolved.get(LEGACY)?.rankName, '3rd Degree Black Belt');
  assert.equal(resolved.get(LEGACY)?.legacyLevel, 'Level 4 - Drill Leader');
  assert.equal(resolved.get(LEGACY)?.collarLevel, 'Red/Black Collar');
  assert.equal(resolved.get(BELT)?.rankName, 'Camo - Recommended');
  assert.equal(resolved.get(BELT)?.legacyLevel, null);
  assert.equal(resolved.get(BELT)?.collarLevel, null);
  assert.equal(resolved.get(NONE)?.rankName, null);
  assert.equal(resolved.get(NONE)?.beltRank, null);

  const list = await call('/v1/members', pool);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const people = (list.body as { members: Row[] }).members;
  const ada = people.find(row => row.id === LEGACY)!;
  const ben = people.find(row => row.id === BELT)!;
  const cam = people.find(row => row.id === NONE)!;
  assert.equal(ada.rankName, '3rd Degree Black Belt');
  assert.equal(ada.beltRank, '3rd Degree Black Belt');
  assert.equal(ada.legacyLevel, 'Level 4 - Drill Leader');
  assert.equal(ada.collarLevel, 'Red/Black Collar');
  assert.equal(ben.rankName, 'Camo - Recommended');
  assert.equal(ben.legacyLevel, null);
  assert.equal(cam.rankName, null);
  assert.equal(cam.beltRank, null);
  assert.notEqual(cam.rankName, 'White');
  const payload = JSON.stringify(list.body);
  assert.equal(payload.includes('hidden-ata'), false);
  assert.equal(payload.includes('hidden-gd'), false);
  assert.equal(payload.includes('ataMembershipNumber'), false);
  assert.equal(payload.includes('gymdeskMemberId'), false);

  const legacyRank = await call('/v1/members/' + LEGACY + '/rank', pool);
  assert.equal(legacyRank.status, 200, JSON.stringify(legacyRank.body));
  const legacyBody = legacyRank.body as Row;
  assert.equal(legacyBody.rankName, '3rd Degree Black Belt');
  assert.equal(legacyBody.beltRank, '3rd Degree Black Belt');
  assert.equal(legacyBody.legacyLevel, 'Level 4 - Drill Leader');
  assert.equal(legacyBody.collarLevel, 'Red/Black Collar');
  assert.equal((legacyBody.verified as Row).name, '3rd Degree Black Belt');

  const beltRank = await call('/v1/members/' + BELT + '/rank', pool);
  assert.equal((beltRank.body as Row).rankName, 'Camo - Recommended');
  assert.equal((beltRank.body as Row).legacyLevel, null);

  const noneRank = await call('/v1/members/' + NONE + '/rank', pool);
  const noneBody = noneRank.body as Row;
  assert.equal(noneBody.rankName, null);
  assert.equal(noneBody.beltRank, null);
  assert.equal(noneBody.verified, null);
  assert.notEqual(noneBody.rankName, 'White');
  assert.equal(JSON.stringify(noneBody).includes('White'), false);
});

test('GET /v1/me/referral shows no link and no names: the link is on /v1/me/referral-link, while it is on', async () => {
  const withCode = mockPool({ referralCode: 'FRIEND7K', referrals: [] });
  const card = await call('/v1/me/referral', withCode);
  assert.equal(card.status, 200, JSON.stringify(card.body));
  const body = card.body as Row;
  assert.equal(body.shareUrl, null);
  assert.equal(JSON.stringify(body).includes('FRIEND7K'), false);
  assert.deepEqual(body.referrals, []);
  assert.equal(JSON.stringify(body).includes('Skyler'), false);

  const noCode = mockPool({ referralCode: null, referrals: [] });
  const empty = await call('/v1/me/referral', noCode);
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.equal((empty.body as Row).shareUrl, null);
  assert.deepEqual((empty.body as Row).referrals, []);
});
