/**
 * Automated milestone Google-review asks + the reputation summary (review-automation
 * backend). DB-free and network-free — an in-memory pg mock stands in for Postgres. No path
 * here puts a message on the wire or writes a charge: a fired milestone ask RESOLVES +
 * RECORDS a preview through the review-request campaign path and sends/queues NOTHING.
 *
 * What is proven:
 *   - a first-check-in milestone fires a PENDING review ask via review-requests (a campaign
 *     + recipient row are recorded; the milestone provenance row carries the scheduled time)
 *     and NOTHING is sent/charged.
 *   - a belt-test milestone fires the same way.
 *   - a milestone that is OFF (the default while the feature ships dark) records nothing.
 *   - milestone config is admin-only AND the write is gated behind REVIEW_REQUESTS_ENABLED.
 *   - the reputation summary counts asked / sent / clicked / reviewed, scoped to the actor's
 *     locations (a school outside scope is refused; a staffer sees only their own schools).
 *   - nothing charges a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  fireMilestoneReviewAsk,
  getMilestoneConfig,
  setMilestoneConfig,
  reputationSummary,
  isReviewAutomationPath,
  MILESTONES,
  type ReviewAutomationEnv,
} from '../src/review-automation.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// Shipped build = both off. REVIEW_ON lets an admin configure a milestone; delivery stays
// off so a fired ask still only previews.
const OFF: ReviewAutomationEnv = { REVIEW_REQUESTS_ENABLED: '0', AUTOMATION_DELIVERY_ENABLED: '0' };
const REVIEW_ON: ReviewAutomationEnv = { REVIEW_REQUESTS_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '0' };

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
const WAU_URL = 'https://search.google.com/local/writereview?placeid=WAUNAKEEPLACE';
const VER_URL = 'https://search.google.com/local/writereview?placeid=VERONAPLACE';

type Row = Record<string, any>;
type Seed = {
  members?: Row[];
  guardians?: Record<string, Row>;
  reviewLinks?: Row[];
  milestoneConfig?: Row[];
  /** Pre-seed review_request_recipients directly (for the reputation read). */
  recipients?: Row[];
  suppressed?: string[];
};

function makeMock(seed: Seed = {}) {
  const members = new Map((seed.members ?? []).map(m => [String(m.id), m]));
  const guardians = seed.guardians ?? {};
  const reviewLinks = new Map((seed.reviewLinks ?? []).map(r => [String(r.location_id), { ...r }]));
  const milestoneConfig = new Map((seed.milestoneConfig ?? []).map(c => [`${c.location_id}|${c.milestone}`, { ...c }]));
  const suppressed = new Set((seed.suppressed ?? []).map(s => s.toLowerCase()));
  const campaigns: Row[] = [];
  const recipients: Row[] = [...(seed.recipients ?? [])];
  const milestoneAsks: Row[] = [];
  const seenSql: string[] = [];
  let seq = 0;

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // ---- review_milestone_config ----
    if (q.startsWith('select location_id, milestone, enabled, delay_hours, channel, updated_by, updated_at')) {
      if (q.includes('where location_id')) {
        const row = milestoneConfig.get(`${params[0]}|${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      const rows = [...milestoneConfig.values()];
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('insert into review_milestone_config')) {
      const [location_id, milestone, enabled, delay_hours, channel, updated_by] = params as any[];
      const row = { location_id, milestone, enabled, delay_hours, channel, updated_by, updated_at: '2026-12-04T00:00:00Z' };
      milestoneConfig.set(`${location_id}|${milestone}`, row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('insert into review_milestone_asks')) {
      const [milestone, member_id, location_id, channel, scheduled_for, campaign_id, created_by] = params as any[];
      const row = { id: randomUUID(), milestone, member_id, location_id, channel, scheduled_for, campaign_id, created_by, created_at: '2026-12-04T00:00:00Z' };
      milestoneAsks.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // ---- reputation roll-up (must precede the campaign-scoped recipient read) ----
    if (q.includes('from review_request_recipients') && q.includes('group by location_id')) {
      const locs = (params[0] as string[]) ?? [];
      const from = params[1] as string | null;
      const to = params[2] as string | null;
      const byLoc = new Map<string, any>();
      for (const r of recipients) {
        const loc = String(r.location_id);
        if (!locs.includes(loc)) continue;
        const ts = String(r.created_at ?? '');
        if (from && ts < from) continue;
        if (to && ts >= to) continue;
        const acc = byLoc.get(loc) ?? { location_id: loc, asked: 0, sent: 0, clicked: 0, reviewed: 0, skipped: 0 };
        const s = String(r.status);
        if (['requested', 'sent', 'clicked', 'reviewed'].includes(s)) acc.asked += 1;
        if (['sent', 'clicked', 'reviewed'].includes(s)) acc.sent += 1;
        if (['clicked', 'reviewed'].includes(s)) acc.clicked += 1;
        if (s === 'reviewed') acc.reviewed += 1;
        if (s === 'skipped') acc.skipped += 1;
        byLoc.set(loc, acc);
      }
      const rows = [...byLoc.values()];
      return { rows, rowCount: rows.length };
    }

    // ---- review-request campaign path (createReviewCampaign) ----
    // resolveRecipients includeIds member load
    if (q.includes('from members m') && q.includes('m.id = any($1::uuid[])') && q.includes('null::text as program')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean).map(m => ({
        member_id: m!.id, family_id: m!.family_id ?? null, location_id: m!.location_id,
        birth_date: m!.birth_date ?? null, status: m!.status ?? 'active',
        program: null, rank_id: null, rank_name: null, rank_canonical: null,
      }));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('select id, location_id, family_id from members where id = any')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean).map(m => ({ id: m!.id, location_id: m!.location_id, family_id: m!.family_id ?? null }));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('select location_id, url from review_links where location_id = any')) {
      const locs = (params[0] as string[]) ?? [];
      const rows = locs.map(l => reviewLinks.get(l)).filter(Boolean).map(r => ({ location_id: r!.location_id, url: r!.url }));
      return { rows, rowCount: rows.length };
    }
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
        id: `rcpt-${++seq}`, campaign_id, member_id, location_id, channel, ask, address,
        status, skip_reason, click_token, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z',
      };
      recipients.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (/payment_splits|payer_payment_methods/.test(q)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected SQL: ' + q.slice(0, 100));
  };

  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return { pool, seenSql, campaigns, recipients, milestoneAsks, milestoneConfig };
}

/** Any marker that would mean a charge, a gateway/send call, or a sync. */
function sendOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|resend|intuit|\bcharge\b|twilio|email_broadcast/i.test(s));
}

function baseSeed(): Seed {
  return {
    members: [
      { id: M_WAU, location_id: 'waunakee', family_id: 'fam-wau', status: 'active' },
      { id: M_VER, location_id: 'verona', family_id: 'fam-ver', status: 'active' },
    ],
    guardians: {
      'fam-wau': { email: 'wau@x.com', phone: '6085550001', secondary_email: null },
      'fam-ver': { email: 'ver@x.com', phone: '6085550003', secondary_email: null },
    },
    reviewLinks: [
      { location_id: 'waunakee', url: WAU_URL, updated_by: 'mike@lvlupma.com', updated_at: '2026-12-01T00:00:00Z' },
      { location_id: 'verona', url: VER_URL, updated_by: 'mike@lvlupma.com', updated_at: '2026-12-01T00:00:00Z' },
    ],
  };
}

test('first check-in milestone fires a pending review ask via review-requests; records, sends nothing', async () => {
  const { pool, seenSql, campaigns, recipients, milestoneAsks } = makeMock(baseSeed());
  // Admin turns the first-check-in auto-ask ON (gated write needs REVIEW_REQUESTS_ENABLED).
  const cfg = await setMilestoneConfig(pool, REVIEW_ON, { actor: admin(), locationId: 'waunakee', milestone: 'first_checkin', enabled: true, delayHours: 24, channel: 'in_app' });
  assert.equal((cfg.body as any).config.enabled, true);

  // The event fires (gate OFF at fire time ⇒ still a pure preview, nothing sent).
  const res = await fireMilestoneReviewAsk(pool, OFF, { milestone: 'first_checkin', memberId: M_WAU, locationId: 'waunakee', occurredAt: '2026-12-04T12:00:00Z' });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.recorded, true);
  assert.equal(body.sent, false);
  assert.equal(body.queued, false);
  assert.equal(body.charged, false);
  assert.equal(body.dryRun, true);
  assert.equal(body.pending, true);
  assert.equal(body.counts.requested, 1);
  assert.equal(body.ask.milestone, 'first_checkin');
  // Delay made concrete: 12:00 + 24h = next day 12:00.
  assert.equal(body.ask.scheduledFor, '2026-12-05T12:00:00.000Z');

  // A review-request campaign + recipient row were RECORDED, with THIS member's review link.
  assert.equal(campaigns.length, 1);
  assert.equal(recipients.length, 1);
  assert.equal(recipients[0].member_id, M_WAU);
  assert.equal(recipients[0].status, 'requested');
  assert.ok(recipients[0].ask.includes(WAU_URL));
  // A milestone provenance row links the ask to the campaign.
  assert.equal(milestoneAsks.length, 1);
  assert.equal(milestoneAsks[0].campaign_id, campaigns[0].id);
  assert.equal(milestoneAsks[0].milestone, 'first_checkin');
  // Nothing sent, nothing charged.
  assert.equal(sendOrChargeMarkers(seenSql), false);
});

test('belt-test milestone fires a pending review ask too', async () => {
  const { pool, campaigns, recipients, milestoneAsks } = makeMock(baseSeed());
  await setMilestoneConfig(pool, REVIEW_ON, { actor: admin(), locationId: 'verona', milestone: 'belt_test', enabled: true, channel: 'in_app' });
  const res = await fireMilestoneReviewAsk(pool, OFF, { milestone: 'belt_test', memberId: M_VER, locationId: 'verona' });
  const body = res.body as any;
  assert.equal(body.recorded, true);
  assert.equal(body.counts.requested, 1);
  assert.equal(body.sent, false);
  assert.equal(campaigns.length, 1);
  assert.ok(recipients[0].ask.includes(VER_URL));
  assert.equal(milestoneAsks[0].milestone, 'belt_test');
});

test('a milestone that is OFF (the dark default) records nothing', async () => {
  const { pool, campaigns, recipients, milestoneAsks } = makeMock(baseSeed());
  const res = await fireMilestoneReviewAsk(pool, OFF, { milestone: 'first_checkin', memberId: M_WAU, locationId: 'waunakee' });
  const body = res.body as any;
  assert.equal(res.status, 200);
  assert.equal(body.recorded, false);
  assert.equal(body.reason, 'milestone_unconfigured');
  assert.equal(body.sent, false);
  assert.equal(body.charged, false);
  // Truly nothing written.
  assert.equal(campaigns.length, 0);
  assert.equal(recipients.length, 0);
  assert.equal(milestoneAsks.length, 0);
});

test('an explicitly-disabled milestone also records nothing', async () => {
  const seed = baseSeed();
  seed.milestoneConfig = [{ location_id: 'waunakee', milestone: 'first_checkin', enabled: false, delay_hours: 24, channel: 'in_app', updated_by: 'mike@lvlupma.com', updated_at: null }];
  const { pool, milestoneAsks } = makeMock(seed);
  const res = await fireMilestoneReviewAsk(pool, OFF, { milestone: 'first_checkin', memberId: M_WAU, locationId: 'waunakee' });
  assert.equal((res.body as any).recorded, false);
  assert.equal((res.body as any).reason, 'milestone_disabled');
  assert.equal(milestoneAsks.length, 0);
});

test('milestone config is admin-only AND the write is gated', async () => {
  // non-admin staff → forbidden to read the config grid
  {
    const { pool } = makeMock(baseSeed());
    await assert.rejects(
      () => getMilestoneConfig(pool, staff()),
      (err: unknown) => err instanceof CrmError && err.status === 403,
    );
  }
  // admin, gate OFF → write refused
  {
    const { pool } = makeMock(baseSeed());
    await assert.rejects(
      () => setMilestoneConfig(pool, OFF, { actor: admin(), locationId: 'waunakee', milestone: 'first_checkin', enabled: true }),
      (err: unknown) => err instanceof CrmError && err.status === 403 && err.code === 'review_requests_disabled',
    );
  }
  // admin, gate ON → stored; the grid then shows every location × milestone
  {
    const { pool, milestoneConfig } = makeMock(baseSeed());
    const saved = await setMilestoneConfig(pool, REVIEW_ON, { actor: admin(), locationId: 'waunakee', milestone: 'belt_test', enabled: true, delayHours: 72, channel: 'email' });
    assert.equal((saved.body as any).config.enabled, true);
    assert.equal((saved.body as any).config.delayHours, 72);
    assert.equal(milestoneConfig.get('waunakee|belt_test')!.enabled, true);
    const grid = await getMilestoneConfig(pool, admin());
    const gridBody = grid.body as any;
    // 6 locations × 2 milestones = 12 rows; defaults are disabled.
    assert.equal(gridBody.config.length, 12);
    const wauBelt = gridBody.config.find((c: any) => c.locationId === 'waunakee' && c.milestone === 'belt_test');
    assert.equal(wauBelt.enabled, true);
    const verFirst = gridBody.config.find((c: any) => c.locationId === 'verona' && c.milestone === 'first_checkin');
    assert.equal(verFirst.enabled, false);
    assert.equal(verFirst.configured, false);
  }
});

test('setMilestoneConfig rejects a bad milestone / delay and a non-admin', async () => {
  const { pool } = makeMock(baseSeed());
  await assert.rejects(
    () => setMilestoneConfig(pool, REVIEW_ON, { actor: admin(), locationId: 'waunakee', milestone: 'graduation', enabled: true }),
    (err: unknown) => err instanceof CrmError && err.status === 400 && err.code === 'bad_milestone',
  );
  await assert.rejects(
    () => setMilestoneConfig(pool, REVIEW_ON, { actor: admin(), locationId: 'waunakee', milestone: 'first_checkin', enabled: true, delayHours: -5 }),
    (err: unknown) => err instanceof CrmError && err.status === 400 && err.code === 'bad_delay',
  );
  await assert.rejects(
    () => setMilestoneConfig(pool, REVIEW_ON, { actor: staff(), locationId: 'waunakee', milestone: 'first_checkin', enabled: true }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('reputation summary counts asked/sent/clicked/reviewed, scoped to the actor locations', async () => {
  const seed = baseSeed();
  // Hand-seed recipient rows across two schools with a spread of statuses.
  seed.recipients = [
    // waunakee: 4 asked, of which 3 sent, 2 clicked, 1 reviewed; 1 skipped (not asked).
    { id: 'w1', campaign_id: 'c', member_id: M_WAU, location_id: 'waunakee', status: 'requested', created_at: '2026-12-02T00:00:00Z' },
    { id: 'w2', campaign_id: 'c', member_id: M_WAU, location_id: 'waunakee', status: 'sent', created_at: '2026-12-02T00:00:00Z' },
    { id: 'w3', campaign_id: 'c', member_id: M_WAU, location_id: 'waunakee', status: 'clicked', created_at: '2026-12-02T00:00:00Z' },
    { id: 'w4', campaign_id: 'c', member_id: M_WAU, location_id: 'waunakee', status: 'reviewed', created_at: '2026-12-02T00:00:00Z' },
    { id: 'w5', campaign_id: 'c', member_id: M_WAU, location_id: 'waunakee', status: 'skipped', created_at: '2026-12-02T00:00:00Z' },
    // verona: 1 reviewed — outside a waunakee-only staffer's scope.
    { id: 'v1', campaign_id: 'c', member_id: M_VER, location_id: 'verona', status: 'reviewed', created_at: '2026-12-02T00:00:00Z' },
  ];
  const { pool } = makeMock(seed);

  // Admin sees both schools.
  const all = await reputationSummary(pool, { actor: admin() });
  const allBody = all.body as any;
  assert.equal(allBody.sent, false);
  const wau = allBody.locations.find((l: any) => l.locationId === 'waunakee');
  assert.deepEqual(
    { asked: wau.asked, sent: wau.sent, clicked: wau.clicked, reviewed: wau.reviewed, skipped: wau.skipped },
    { asked: 4, sent: 3, clicked: 2, reviewed: 1, skipped: 1 },
  );
  assert.equal(wau.reviewRate, 25); // 1/4
  assert.equal(allBody.totals.reviewed, 2); // waunakee 1 + verona 1

  // A waunakee-only staffer sees only waunakee — verona's review is NOT counted.
  const scoped = await reputationSummary(pool, { actor: staff(['waunakee']) });
  const scopedBody = scoped.body as any;
  assert.equal(scopedBody.locations.length, 1);
  assert.equal(scopedBody.locations[0].locationId, 'waunakee');
  assert.equal(scopedBody.totals.reviewed, 1);

  // A location filter outside the staffer's scope is refused.
  await assert.rejects(
    () => reputationSummary(pool, { actor: staff(['waunakee']), locationId: 'verona' }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('reputation summary honors the [from, to) window', async () => {
  const seed = baseSeed();
  seed.recipients = [
    { id: 'a', campaign_id: 'c', member_id: M_WAU, location_id: 'waunakee', status: 'reviewed', created_at: '2026-11-01T00:00:00Z' },
    { id: 'b', campaign_id: 'c', member_id: M_WAU, location_id: 'waunakee', status: 'reviewed', created_at: '2026-12-02T00:00:00Z' },
  ];
  const { pool } = makeMock(seed);
  const res = await reputationSummary(pool, { actor: admin(['waunakee']), from: '2026-12-01T00:00:00Z', to: '2026-12-31T00:00:00Z' });
  const body = res.body as any;
  assert.equal(body.totals.reviewed, 1); // only the December row is inside the window
  assert.equal(body.window.from, '2026-12-01T00:00:00.000Z');
});

test('reputation summary is staff-only', async () => {
  const { pool } = makeMock(baseSeed());
  await assert.rejects(
    () => reputationSummary(pool, { actor: guardianActor() }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('fireMilestoneReviewAsk validates its inputs', async () => {
  const { pool } = makeMock(baseSeed());
  await assert.rejects(
    () => fireMilestoneReviewAsk(pool, OFF, { milestone: 'first_checkin', memberId: 'not-a-uuid', locationId: 'waunakee' }),
    (err: unknown) => err instanceof CrmError && err.status === 400 && err.code === 'bad_id',
  );
  await assert.rejects(
    () => fireMilestoneReviewAsk(pool, OFF, { milestone: 'first_checkin' as any, memberId: M_WAU, locationId: 'nowhere' }),
    (err: unknown) => err instanceof CrmError && err.status === 400 && err.code === 'bad_location',
  );
});

test('the milestone catalog + route matcher', () => {
  assert.deepEqual(MILESTONES.map(m => m.key), ['first_checkin', 'belt_test']);
  assert.equal(isReviewAutomationPath('GET', ['v1', 'reviews', 'milestones']), true);
  assert.equal(isReviewAutomationPath('PUT', ['v1', 'reviews', 'milestones']), true);
  assert.equal(isReviewAutomationPath('GET', ['v1', 'reviews', 'reputation']), true);
  assert.equal(isReviewAutomationPath('POST', ['v1', 'reviews', 'reputation']), false);
  // The review-requests links/campaigns routes stay with that module, not this one.
  assert.equal(isReviewAutomationPath('GET', ['v1', 'reviews', 'links']), false);
  assert.equal(isReviewAutomationPath('POST', ['v1', 'reviews', 'campaigns']), false);
});
