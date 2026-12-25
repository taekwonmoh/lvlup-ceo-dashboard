/**
 * Google-review request campaigns (review-requests backend). DB-free and network-free —
 * an in-memory pg mock stands in for Postgres. No path here puts a message on the wire or
 * writes a charge; while the feature is gated the campaign RESOLVES + RECORDS a preview
 * and sends/queues NOTHING.
 *
 * What is proven:
 *   - createReviewCampaign resolves SPECIFIC members, a saved GROUP, and ALL — each scoped
 *     to the actor's locations (a member outside scope is refused).
 *   - each member's ask uses THEIR location's Google review link.
 *   - consent/suppressed recipients are excluded (email suppression + SMS suppression).
 *   - gated OFF (the shipped build): the campaign previews — status 'previewed', dry_run
 *     true, every built recipient 'requested', and NOTHING is sent/queued (asserted on the
 *     issued SQL: no send/charge marker, no live gateway call).
 *   - a location with no configured link skips its members (no_review_link).
 *   - review-link config is admin-only AND gated (non-admin refused; set refused while off;
 *     stored while on).
 *   - nothing charges a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createReviewCampaign,
  setReviewLink,
  listReviewLinks,
  campaignStatus,
  recordReviewEvent,
  isReviewRequestsPath,
  reviewSendEnabled,
  type ReviewRequestsEnv,
} from '../src/review-requests.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// Gated build = both off. REVIEW_ON lets an admin store a link; delivery stays off so a
// campaign still only previews.
const OFF: ReviewRequestsEnv = { REVIEW_REQUESTS_ENABLED: '0', AUTOMATION_DELIVERY_ENABLED: '0' };
const REVIEW_ON: ReviewRequestsEnv = { REVIEW_REQUESTS_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '0' };

function admin(locs = ['waunakee', 'verona', 'goninjaW']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardianActor(): Actor {
  return { role: 'guardian', email: 'parent@x.com', locationIds: [], familyIds: ['fam-1'], memberId: null, canFinance: false, exp: 9999999999 };
}

const M_WAU = '00000000-0000-4000-9000-000000000001';
const M_VER = '00000000-0000-4000-9000-000000000002';
const M_WAU2 = '00000000-0000-4000-9000-000000000003';
const GID = '00000000-0000-4000-8000-0000000000c1';

// A real Google "write a review" link — an https URL. No phone-link substrings anywhere.
const WAU_URL = 'https://search.google.com/local/writereview?placeid=WAUNAKEEPLACE';
const VER_URL = 'https://search.google.com/local/writereview?placeid=VERONAPLACE';

type Row = Record<string, any>;

type Seed = {
  members?: Row[];
  guardians?: Record<string, Row>;
  reviewLinks?: Row[];
  groups?: Row[];
  groupMembers?: Row[];
  /** Normalized `${channel}|${address}` keys that are hard-suppressed. */
  suppressed?: string[];
};

function makeMock(seed: Seed = {}) {
  const members = new Map((seed.members ?? []).map(m => [String(m.id), m]));
  const guardians = seed.guardians ?? {};
  const reviewLinks = new Map((seed.reviewLinks ?? []).map(r => [String(r.location_id), { ...r }]));
  const groups = new Map((seed.groups ?? []).map(g => [String(g.id), g]));
  const groupMembers = seed.groupMembers ?? [];
  const suppressed = new Set((seed.suppressed ?? []).map(s => s.toLowerCase()));
  const campaigns: Row[] = [];
  const recipients: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // resolveRecipients: includeIds member load
    if (q.includes('from members m') && q.includes('m.id = any($1::uuid[])') && q.includes('null::text as program')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean).map(m => ({
        member_id: m!.id, family_id: m!.family_id ?? null, location_id: m!.location_id,
        birth_date: m!.birth_date ?? null, status: m!.status ?? 'active',
        program: null, rank_id: null, rank_name: null, rank_canonical: null,
      }));
      return { rows, rowCount: rows.length };
    }

    // resolveRecipients: segment query (buildAudienceQuery) — all active members at a loc
    if (q.includes('from members m') && q.includes('prog.program as program') && q.includes('m.location_id =')) {
      const loc = String(params[0]);
      const rows = [...members.values()].filter(m => String(m.location_id) === loc && (m.status ?? 'active') === 'active').map(m => ({
        member_id: m.id, family_id: m.family_id ?? null, location_id: m.location_id,
        birth_date: m.birth_date ?? null, status: m.status ?? 'active',
        program: null, rank_id: null, rank_name: null, rank_canonical: null,
      }));
      return { rows, rowCount: rows.length };
    }

    // memberInfoMap
    if (q.startsWith('select id, location_id, family_id from members where id = any')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean).map(m => ({ id: m!.id, location_id: m!.location_id, family_id: m!.family_id ?? null }));
      return { rows, rowCount: rows.length };
    }

    // listReviewLinks (more specific — must precede reviewLinkMap)
    if (q.startsWith('select location_id, url, updated_by, updated_at from review_links')) {
      const rows = [...reviewLinks.values()];
      return { rows, rowCount: rows.length };
    }
    // reviewLinkMap
    if (q.startsWith('select location_id, url from review_links where location_id = any')) {
      const locs = (params[0] as string[]) ?? [];
      const rows = locs.map(l => reviewLinks.get(l)).filter(Boolean).map(r => ({ location_id: r!.location_id, url: r!.url }));
      return { rows, rowCount: rows.length };
    }
    // setReviewLink upsert
    if (q.startsWith('insert into review_links')) {
      const [loc, url, by] = params as [string, string, string];
      const row = { location_id: loc, url, updated_by: by, updated_at: '2026-12-04T00:00:00Z' };
      reviewLinks.set(loc, row);
      return { rows: [row], rowCount: 1 };
    }

    // email fan-out + suppression (resolveRecipients / resolveRecipient)
    if (q.includes('from guardians')) {
      const g = guardians[String(params[0])];
      return { rows: g ? [g] : [], rowCount: g ? 1 : 0 };
    }
    if (q.includes('from leads')) return { rows: [], rowCount: 0 };
    if (q.includes('from message_suppressions')) {
      const channel = String(params[0]);
      const addr = String(params[1]).toLowerCase();
      const hit = suppressed.has(`${channel}|${addr}`);
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    // group resolve (member-groups ownedGroup + groupMemberIds)
    if (q.startsWith('select id, created_by, location_id, brand, name, kind, rule_json')) {
      const g = groups.get(String(params[0]));
      return { rows: g ? [g] : [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('select member_id from member_group_members where group_id')) {
      const id = String(params[0]);
      const rows = groupMembers.filter(gm => String(gm.group_id) === id).map(gm => ({ member_id: gm.member_id }));
      return { rows, rowCount: rows.length };
    }

    // campaign insert
    if (q.startsWith('insert into review_requests')) {
      const [created_by, channel, audience_json, message, recipient_count, delivery_enabled] = params as any[];
      const row = {
        id: randomUUID(), created_by, channel, audience_json: JSON.parse(audience_json),
        message, recipient_count, status: 'previewed', dry_run: true, delivery_enabled,
        created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z',
      };
      campaigns.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('insert into review_request_recipients')) {
      const [campaign_id, member_id, location_id, channel, ask, address, status, skip_reason, click_token] = params as any[];
      const row = {
        id: `rcpt-${++seq}`, campaign_id, member_id, location_id, channel, ask, address, // seq keeps a stable ordering
        status, skip_reason, click_token, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z',
      };
      recipients.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // campaign reads
    if (q.includes('from review_requests where id')) {
      const row = campaigns.find(c => c.id === String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from review_request_recipients where campaign_id')) {
      const rows = recipients.filter(r => r.campaign_id === String(params[0]));
      return { rows, rowCount: rows.length };
    }

    // click/review callback
    if (q.startsWith('update review_request_recipients')) {
      const [token, status, allowed] = params as [string, string, string[]];
      let n = 0;
      for (const r of recipients) {
        if (r.click_token === token && allowed.includes(r.status)) { r.status = status; n += 1; }
      }
      return { rows: [], rowCount: n };
    }

    if (/payment_splits|payer_payment_methods/.test(q)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected SQL: ' + q.slice(0, 90));
  };

  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return { pool, seenSql, campaigns, recipients, reviewLinks };
}

/** Any marker that would mean a charge, a gateway/send call, or a sync. */
function sendOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|resend|intuit|\bcharge\b|twilio|email_broadcast/i.test(s));
}

function baseSeed(): Seed {
  return {
    members: [
      { id: M_WAU, location_id: 'waunakee', family_id: 'fam-wau', status: 'active' },
      { id: M_WAU2, location_id: 'waunakee', family_id: 'fam-wau2', status: 'active' },
      { id: M_VER, location_id: 'verona', family_id: 'fam-ver', status: 'active' },
    ],
    guardians: {
      'fam-wau': { email: 'wau@x.com', phone: '6085550001', secondary_email: null },
      'fam-wau2': { email: 'wau2@x.com', phone: '6085550002', secondary_email: null },
      'fam-ver': { email: 'ver@x.com', phone: '6085550003', secondary_email: null },
    },
    reviewLinks: [
      { location_id: 'waunakee', url: WAU_URL, updated_by: 'mike@lvlupma.com', updated_at: '2026-12-01T00:00:00Z' },
      { location_id: 'verona', url: VER_URL, updated_by: 'mike@lvlupma.com', updated_at: '2026-12-01T00:00:00Z' },
    ],
  };
}

test('specific members: each ask uses THEIR location review link; preview-only while gated', async () => {
  const { pool, seenSql, campaigns, recipients } = makeMock(baseSeed());
  const res = await createReviewCampaign(pool, OFF, {
    actor: admin(),
    audience: { memberIds: [M_WAU, M_VER] },
    channel: 'email',
  });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.sent, false);
  assert.equal(body.queued, false);
  assert.equal(body.charged, false);
  assert.equal(body.dryRun, true);
  assert.equal(body.campaign.status, 'previewed');
  assert.equal(body.campaign.dryRun, true);
  assert.equal(body.counts.requested, 2);
  // Each member's ask carries its own location's review URL.
  const wau = recipients.find(r => r.member_id === M_WAU)!;
  const ver = recipients.find(r => r.member_id === M_VER)!;
  assert.ok(wau.ask.includes(WAU_URL));
  assert.ok(ver.ask.includes(VER_URL));
  assert.equal(wau.status, 'requested');
  assert.equal(ver.status, 'requested');
  // Nothing sent or charged; a campaign + recipient rows WERE recorded.
  assert.equal(sendOrChargeMarkers(seenSql), false);
  assert.equal(campaigns.length, 1);
  assert.equal(recipients.length, 2);
});

test('a hand-picked member outside the actor\'s locations is refused', async () => {
  const { pool } = makeMock(baseSeed());
  await assert.rejects(
    () => createReviewCampaign(pool, OFF, { actor: staff(['waunakee']), audience: { memberIds: [M_VER] }, channel: 'email' }),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
});

test('group audience resolves to its static members', async () => {
  const seed = baseSeed();
  seed.groups = [{ id: GID, created_by: 'mike@lvlupma.com', location_id: 'waunakee', brand: null, name: 'G', kind: 'static', rule_json: null, created_at: null, updated_at: null }];
  seed.groupMembers = [{ group_id: GID, member_id: M_WAU }, { group_id: GID, member_id: M_WAU2 }];
  const { pool, recipients } = makeMock(seed);
  const res = await createReviewCampaign(pool, OFF, { actor: admin(), audience: { groupId: GID }, channel: 'in_app' });
  const body = res.body as any;
  assert.equal(body.counts.requested, 2);
  assert.ok(recipients.every(r => r.ask.includes(WAU_URL)));
});

test('all audience is scoped to the actor\'s own locations', async () => {
  const { pool, recipients } = makeMock(baseSeed());
  // staff sees only waunakee → ALL resolves to the two waunakee members, not verona.
  const res = await createReviewCampaign(pool, OFF, { actor: staff(['waunakee']), audience: { all: true }, channel: 'email' });
  const body = res.body as any;
  assert.equal(body.campaign.audience.kind, 'all');
  assert.equal(body.counts.requested, 2);
  const members = recipients.map(r => r.member_id).sort();
  assert.deepEqual(members, [M_WAU, M_WAU2].sort());
  assert.ok(recipients.every(r => r.location_id === 'waunakee'));
});

test('email: a hard-suppressed address is excluded (skipped, not asked)', async () => {
  const seed = baseSeed();
  seed.suppressed = ['email|wau@x.com'];
  const { pool, recipients } = makeMock(seed);
  const res = await createReviewCampaign(pool, OFF, { actor: admin(), audience: { memberIds: [M_WAU, M_WAU2] }, channel: 'email' });
  const body = res.body as any;
  assert.equal(body.counts.requested, 1);
  assert.equal(body.counts.skipped, 1);
  const suppressedRow = recipients.find(r => r.member_id === M_WAU)!;
  assert.equal(suppressedRow.status, 'skipped');
  assert.equal(suppressedRow.skip_reason, 'suppressed');
  assert.equal(suppressedRow.ask, null);
});

test('sms channel resolves phone payer-first and honors the SMS suppression store', async () => {
  const seed = baseSeed();
  // M_WAU2's number is STOP-suppressed; M_WAU's is clear.
  seed.suppressed = ['sms|+16085550002'];
  const { pool, recipients } = makeMock(seed);
  const res = await createReviewCampaign(pool, OFF, { actor: admin(), audience: { memberIds: [M_WAU, M_WAU2] }, channel: 'sms' });
  const body = res.body as any;
  assert.equal(body.counts.requested, 1);
  const clear = recipients.find(r => r.member_id === M_WAU)!;
  const stopped = recipients.find(r => r.member_id === M_WAU2)!;
  assert.equal(clear.status, 'requested');
  assert.equal(clear.address, '+16085550001');
  assert.ok(clear.ask.includes(WAU_URL));
  assert.equal(stopped.status, 'skipped');
  assert.equal(stopped.skip_reason, 'suppressed');
});

test('a member whose location has no configured link is skipped (no_review_link)', async () => {
  const seed = baseSeed();
  seed.reviewLinks = [{ location_id: 'waunakee', url: WAU_URL, updated_by: 'mike@lvlupma.com', updated_at: null }]; // verona has none
  const { pool, recipients } = makeMock(seed);
  const res = await createReviewCampaign(pool, OFF, { actor: admin(), audience: { memberIds: [M_WAU, M_VER] }, channel: 'in_app' });
  const body = res.body as any;
  assert.equal(body.counts.requested, 1);
  const ver = recipients.find(r => r.member_id === M_VER)!;
  assert.equal(ver.status, 'skipped');
  assert.equal(ver.skip_reason, 'no_review_link');
});

test('createReviewCampaign rejects a bad channel and a non-staff actor', async () => {
  const { pool } = makeMock(baseSeed());
  await assert.rejects(
    () => createReviewCampaign(pool, OFF, { actor: admin(), audience: { memberIds: [M_WAU] }, channel: 'carrier-pigeon' }),
    (err: unknown) => err instanceof CrmError && err.status === 400 && err.code === 'bad_channel',
  );
  await assert.rejects(
    () => createReviewCampaign(pool, OFF, { actor: guardianActor(), audience: { memberIds: [M_WAU] }, channel: 'email' }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('review-link config is admin-only AND gated', async () => {
  // non-admin staff → forbidden even to read
  {
    const { pool } = makeMock(baseSeed());
    await assert.rejects(
      () => listReviewLinks(pool, staff()),
      (err: unknown) => err instanceof CrmError && err.status === 403,
    );
    await assert.rejects(
      () => setReviewLink(pool, REVIEW_ON, { actor: staff(), locationId: 'waunakee', url: WAU_URL }),
      (err: unknown) => err instanceof CrmError && err.status === 403,
    );
  }
  // admin, gate OFF → write refused
  {
    const { pool } = makeMock({});
    await assert.rejects(
      () => setReviewLink(pool, OFF, { actor: admin(), locationId: 'waunakee', url: WAU_URL }),
      (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'review_requests_disabled',
    );
  }
  // admin, gate ON → stored; a non-https url is refused
  {
    const { pool, reviewLinks } = makeMock({});
    const res = await setReviewLink(pool, REVIEW_ON, { actor: admin(), locationId: 'waunakee', url: WAU_URL });
    assert.equal(res.status, 200);
    assert.equal((res.body as any).link.url, WAU_URL);
    assert.equal(reviewLinks.get('waunakee')!.url, WAU_URL);
    await assert.rejects(
      () => setReviewLink(pool, REVIEW_ON, { actor: admin(), locationId: 'waunakee', url: 'http://insecure.example.com' }),
      (err: unknown) => err instanceof CrmError && err.status === 400 && err.code === 'bad_url',
    );
  }
});

test('campaignStatus reads per-recipient statuses; click callback advances a requested row', async () => {
  const { pool } = makeMock(baseSeed());
  const created = await createReviewCampaign(pool, OFF, { actor: admin(), audience: { memberIds: [M_WAU] }, channel: 'in_app' });
  const id = (created.body as any).campaign.id;
  const status = await campaignStatus(pool, { actor: admin(), id });
  const body = status.body as any;
  assert.equal(body.counts.total, 1);
  assert.equal(body.counts.byStatus.requested, 1);
  assert.equal(body.recipients[0].status, 'requested');
  assert.equal(body.sent, false);
});

test('click/review callback flips a requested recipient and never sends', async () => {
  const { pool, recipients } = makeMock(baseSeed());
  await createReviewCampaign(pool, OFF, { actor: admin(), audience: { memberIds: [M_WAU] }, channel: 'email' });
  const token = recipients[0].click_token;
  const clicked = await recordReviewEvent(pool, { token, event: 'clicked' });
  assert.equal((clicked.body as any).matched, true);
  assert.equal((clicked.body as any).sent, false);
  assert.equal(recipients[0].status, 'clicked');
  const reviewed = await recordReviewEvent(pool, { token, event: 'reviewed' });
  assert.equal((reviewed.body as any).matched, true);
  assert.equal(recipients[0].status, 'reviewed');
});

test('reviewSendEnabled needs BOTH gates; isReviewRequestsPath matches the routes', () => {
  assert.equal(reviewSendEnabled(OFF), false);
  assert.equal(reviewSendEnabled(REVIEW_ON), false);
  assert.equal(reviewSendEnabled({ REVIEW_REQUESTS_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '1' }), true);
  assert.equal(isReviewRequestsPath('GET', ['v1', 'reviews', 'links']), true);
  assert.equal(isReviewRequestsPath('PUT', ['v1', 'reviews', 'links']), true);
  assert.equal(isReviewRequestsPath('POST', ['v1', 'reviews', 'campaigns']), true);
  assert.equal(isReviewRequestsPath('GET', ['v1', 'reviews', 'campaigns', 'abc']), true);
  assert.equal(isReviewRequestsPath('DELETE', ['v1', 'reviews', 'links']), false);
  assert.equal(isReviewRequestsPath('GET', ['v1', 'members']), false);
});
