import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_referral_bonus_test';
const SECRET = 'dev-only-secret';
process.env.CRM_TOKEN_SECRET = SECRET;
process.env.AUTHORIZENET_MODE = 'sandbox';
process.env.BILLING_CHARGES_ENABLED = '0';
process.env.AUTOMATION_DELIVERY_ENABLED = '0';
process.env.PUSH_DELIVERY_ENABLED = '0';
process.env.WEBHOOK_DELIVERY_ENABLED = '0';
process.env.QBO_ENABLED = '0';

let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

function token(role: 'admin' | 'staff' | 'guardian', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: ['waunakee'],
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
  return { status: res.status, json };
}

async function seedFamily(name: string, locationId = 'waunakee') {
  const family = await pool.query(`insert into families (display_name) values ($1) returning id`, [name + ' Sample']);
  const guardian = await pool.query(
    `insert into guardians (email, first_name, last_name) values ($1, $2, 'Sample') returning id`,
    [name.toLowerCase().replace(/[^a-z]/g, '') + '.sample@example.test', name],
  );
  await pool.query(
    `insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`,
    [family.rows[0].id, guardian.rows[0].id],
  );
  const member = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status)
     values ($1, $2, $3, 'Sample', 'active') returning id`,
    [family.rows[0].id, locationId, name],
  );
  return {
    familyId: family.rows[0].id as string,
    memberId: member.rows[0].id as string,
    email: name.toLowerCase().replace(/[^a-z]/g, '') + '.sample@example.test',
  };
}

async function tuitionMembership(familyId: string, on: string, cents: number) {
  const plan = await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval)
     values ('waunakee', 'Core sample', 'taekwondo', $1, 'every_4_weeks') returning id`,
    [cents],
  );
  const membership = await pool.query(
    `insert into memberships
       (family_id, location_id, plan_id, status, biller, prepaid, started_on, anchor_on, next_bill_on)
     values ($1, 'waunakee', $2, 'active', 'lvlup', false, $3, $3, $3)
     returning id`,
    [familyId, plan.rows[0].id, on],
  );
  return membership.rows[0].id as string;
}

async function trialSession(title: string) {
  const starts = new Date(Date.now() + 5 * 86400000).toISOString();
  const session = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, trial_open, trial_program, age_min, age_max)
     values ('waunakee', $1, $2, $3, 8, 'scheduled', true, 'tigers', 4, 12) returning id`,
    [title, starts, new Date(Date.now() + 5 * 86400000 + 3600000).toISOString()],
  );
  return session.rows[0].id as string;
}

before(async () => {
  bootstrapDatabase('crm_referral_bonus_test');
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  await pool.query(`update first_class_settings set booking_on = true where location_id = 'waunakee'`);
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

test('ref on the trial and enroll forms attributes a code and blocks self and duplicate families', async () => {
  const admin = token('admin', { locationIds: ['waunakee', 'verona'] });
  const referrer = await seedFamily('Jordan');
  const code = await api('POST', '/v1/me/referral', token('guardian', {
    platformRole: 'family',
    familyIds: [referrer.familyId],
    memberId: referrer.memberId,
    locationIds: [],
  }));
  assert.equal(code.status, 201, JSON.stringify(code.json));
  assert.match(code.json.shareUrl, /\?ref=/);
  const session = await trialSession('Referral trial');
  const trial = await api('POST', '/v1/public/trials?ref=' + code.json.code, undefined, {
    sessionId: session,
    guardianName: 'Parker Sample',
    email: 'parker.sample@example.test',
    childName: 'Rowan Sample',
    childAge: '8',
    source: 'website',
  });
  assert.equal(trial.status, 201, JSON.stringify(trial.json));
  assert.equal(trial.json.referral.status, 'trial_booked');
  const again = await api('POST', '/v1/public/trials?ref=' + code.json.code, undefined, {
    sessionId: session,
    guardianName: 'Parker Sample',
    email: 'parker.sample@example.test',
    childName: 'Robin Sample',
    childAge: '8',
  });
  // The class is booked either way. A code this family already used is not counted twice.
  assert.equal(again.status, 201);
  assert.equal(again.json.referral, null);
  const self = await api('POST', '/v1/public/enroll?ref=' + code.json.code, undefined, {
    locationId: 'waunakee',
    guardianName: 'Jordan Sample',
    email: referrer.email,
    childName: 'Jordan Sample',
    childAge: '10',
    source: 'website',
  });
  assert.equal(self.status, 422);
  assert.equal(self.json.error.code, 'self_referral');
  const enroll = await api('POST', '/v1/public/enroll', undefined, {
    locationId: 'waunakee',
    guardianName: 'Quinn Sample',
    email: 'quinn.sample@example.test',
    childName: 'Drew Sample',
    childAge: '7',
    ref: code.json.code,
  });
  assert.equal(enroll.status, 201, JSON.stringify(enroll.json));
  assert.equal(enroll.json.referral.status, 'lead');
  assert.equal(enroll.json.charged, false);
  const found = await api('GET', '/v1/referrals/referrers?locationId=waunakee&q=Jor', admin);
  assert.equal(found.status, 200, JSON.stringify(found.json));
  assert.equal(found.json.referrers[0].name, 'Jordan Sample');
  assert.equal('email' in found.json.referrers[0], false);
  const staffLead = await api('POST', '/v1/referrals/leads', admin, {
    locationId: 'waunakee',
    referrerMemberId: referrer.memberId,
    guardianName: 'Blake Sample',
    email: 'blake.sample@example.test',
    childName: 'Skye Sample',
    childAge: '9',
  });
  assert.equal(staffLead.status, 201, JSON.stringify(staffLead.json));
  assert.equal(staffLead.json.referral.status, 'lead');
  assert.equal(staffLead.json.sent, false);
  const verona = token('staff', { platformRole: 'school_lead', locationIds: ['verona'] });
  const hidden = await api('GET', '/v1/referrals/summary?locationId=waunakee&month=2026-11', verona);
  assert.equal(hidden.status, 404);
});

test('the first successful tuition draft confirms the referral and the next draft is a bonus month', async () => {
  const admin = token('admin');
  const referrer = await seedFamily('Riley');
  const minted = await api('POST', '/v1/referrals/codes', admin, {
    familyId: referrer.familyId,
    memberId: referrer.memberId,
    locationId: 'waunakee',
  });
  const session = await trialSession('Bonus trial');
  const trial = await api('POST', '/v1/public/trials', undefined, {
    sessionId: session,
    guardianName: 'Avery Sample',
    email: 'avery.friend@example.test',
    childName: 'Casey Sample',
    childAge: '8',
    referralCode: minted.json.code,
  });
  assert.equal(trial.status, 201, JSON.stringify(trial.json));
  const lead = token('staff', { platformRole: 'school_lead', locationIds: ['waunakee'] });
  const converted = await api('POST', '/v1/leads/' + trial.json.leadId + '/convert', lead);
  assert.equal(converted.status, 200, JSON.stringify(converted.json));
  assert.equal(converted.json.referral.status, 'converted');
  const referredMembership = await tuitionMembership(converted.json.familyId, '2026-12-01', 5000);
  const referrerMembership = await tuitionMembership(referrer.familyId, '2026-12-08', 6000);
  const draft = await api('POST', '/v1/billing/drafts', admin, {
    membershipId: referredMembership,
    on: '2026-12-01',
  });
  assert.equal(draft.json.charged, false);
  assert.equal(draft.json.submitted, false);
  assert.equal(draft.json.action, 'charge', JSON.stringify(draft.json));
  assert.equal(draft.json.bonusMonths[0].status, 'rewarded');
  assert.equal(draft.json.bonusMonths[0].months, 1);
  assert.equal(draft.json.bonusMonths[0].notice.sent, false);
  assert.equal(draft.json.invoice.totalCents, 5000);
  const waived = await api('POST', '/v1/billing/drafts', admin, {
    membershipId: referrerMembership,
    on: '2026-12-08',
  });
  assert.equal(waived.json.charged, false);
  assert.equal(waived.json.invoice.totalCents, 0);
  const bonusLine = waived.json.invoice.lines.find((line: { description: string }) => line.description === 'Referral bonus month');
  assert.ok(bonusLine, JSON.stringify(waived.json.invoice.lines));
  assert.equal(bonusLine.kind, 'referral_bonus');
  const shop = await api('POST', '/v1/billing/events', admin, {
    type: 'tuition_draft_succeeded',
    membershipId: referrerMembership,
    kind: 'pro_shop',
    on: '2026-12-08',
  });
  assert.equal(shop.json.skipped, 'pro_shop');
  assert.equal(shop.json.charged, false);
  const next = await api('POST', '/v1/billing/drafts', admin, {
    membershipId: referrerMembership,
    on: '2027-01-05',
  });
  assert.equal(next.json.invoice.totalCents, 6000);
  assert.equal(next.json.invoice.lines.some((line: { description: string }) => line.description === 'Referral bonus month'), false);
  const schedule = await api('GET', '/v1/memberships/' + referrerMembership + '/upcoming?asOf=2027-01-06&count=1', admin);
  assert.equal(schedule.json.charged, false);
  assert.equal(schedule.json.payments[0].label, 'Tuition');
  const card = await api('GET', '/v1/me/referral', token('guardian', {
    platformRole: 'family',
    familyIds: [referrer.familyId],
    locationIds: [],
  }));
  assert.equal(card.status, 200, JSON.stringify(card.json));
  assert.equal(card.json.code, minted.json.code);
  assert.equal(card.json.bonusMonths.earned, 1);
  assert.equal(card.json.bonusMonths.applied, 1);
  assert.equal(card.json.sent, false);
  assert.equal('referrerFamilyId' in (card.json.referrals[0] || {}), false);
  const rewards = await api('GET', '/v1/me/referral/rewards', token('guardian', {
    platformRole: 'family',
    familyIds: [referrer.familyId],
    locationIds: [],
  }));
  assert.equal(rewards.json.rewards[0].status, 'applied');
  assert.equal(rewards.json.rewards[0].label, 'Referral bonus month');
  const audits = await pool.query(
    `select action from audit_log where entity_type = 'referral' and entity_id = $1 order by at`,
    [draft.json.bonusMonths[0].referralId],
  );
  assert.ok(audits.rows.some(row => String(row.action).startsWith('referral_status_')));
  const reversed = await api('POST', '/v1/referrals/' + draft.json.bonusMonths[0].referralId, admin, {
    action: 'reverse',
    reason: 'Friend cancelled in the sandbox',
    on: '2026-12-08',
  });
  assert.equal(reversed.status, 200, JSON.stringify(reversed.json));
  assert.equal(reversed.json.status, 'rejected');
  assert.equal(reversed.json.charged, false);
  const restored = await pool.query(`select total_cents from invoices where id = $1`, [waived.json.invoice.id]);
  assert.equal(restored.rows[0].total_cents, 6000);
  const lineGone = await pool.query(
    `select count(*)::int as n from invoice_lines where invoice_id = $1 and description = 'Referral bonus month'`,
    [waived.json.invoice.id],
  );
  assert.equal(lineGone.rows[0].n, 0);
});

test('a cancel inside the wait window reverses the bonus and one outside does not', async () => {
  const admin = token('admin');
  await pool.query(
    `update referral_programs set confirm_wait_days = 7, yearly_cap = 1 where location_id = 'waunakee'`,
  );
  const referrer = await seedFamily('Morgan');
  const code = await api('POST', '/v1/referrals/codes', admin, {
    familyId: referrer.familyId,
    locationId: 'waunakee',
  });
  async function book(email: string, child: string) {
    const session = await trialSession(child);
    const trial = await api('POST', '/v1/public/trials?ref=' + code.json.code, undefined, {
      sessionId: session,
      guardianName: child + ' Guardian',
      email,
      childName: child,
      childAge: '8',
    });
    assert.equal(trial.status, 201, JSON.stringify(trial.json));
    const lead = token('staff', { platformRole: 'school_lead', locationIds: ['waunakee'] });
    const converted = await api('POST', '/v1/leads/' + trial.json.leadId + '/convert', lead);
    assert.equal(converted.status, 200, JSON.stringify(converted.json));
    const membershipId = await tuitionMembership(converted.json.familyId, '2026-12-01', 4000);
    const draft = await api('POST', '/v1/billing/drafts', admin, { membershipId, on: '2026-12-01' });
    assert.equal(draft.json.charged, false, JSON.stringify(draft.json));
    return { membershipId, familyId: converted.json.familyId as string, draft };
  }
  const first = await book('sage.sample@example.test', 'Sage Sample');
  assert.equal(first.draft.json.bonusMonths[0].status, 'confirmed');
  assert.equal(first.draft.json.bonusMonths[0].months, 1);
  assert.equal(first.draft.json.bonusMonths[0].reversibleUntil, '2026-12-08');
  const second = await book('remy.sample@example.test', 'Remy Sample');
  assert.equal(second.draft.json.bonusMonths[0].capped, true);
  assert.equal(second.draft.json.bonusMonths[0].months, 0);
  const early = await api('POST', '/v1/billing/events', admin, {
    type: 'membership_cancelled',
    membershipId: first.membershipId,
    on: '2026-12-05',
    reason: 'Cancelled inside the window',
  });
  assert.equal(early.json.charged, false);
  assert.equal(early.json.reversed[0].status, 'rejected');
  const rewards = await pool.query(
    `select rw.status from referral_rewards rw
     join referrals r on r.id = rw.referral_id
     where r.referred_family_id = $1`,
    [first.familyId],
  );
  assert.equal(rewards.rows[0].status, 'reversed');
  await pool.query(`update referral_programs set yearly_cap = null where location_id = 'waunakee'`);
  const third = await book('noor.sample@example.test', 'Noor Sample');
  assert.equal(third.draft.json.bonusMonths[0].status, 'confirmed');
  const late = await api('POST', '/v1/billing/events', admin, {
    type: 'tuition_refunded',
    membershipId: third.membershipId,
    on: '2026-12-20',
    reason: 'Refund after the window',
  });
  assert.equal(late.json.reversed.length, 0);
  const still = await pool.query(`select status from referrals where id = $1`, [third.draft.json.bonusMonths[0].referralId]);
  assert.equal(still.rows[0].status, 'confirmed');
  const approved = await api('POST', '/v1/referrals/' + third.draft.json.bonusMonths[0].referralId, admin, {
    action: 'approve',
    reason: 'Staff confirmed the sandbox referral',
    on: '2026-12-20',
  });
  assert.equal(approved.json.charged, false);
  assert.equal(approved.json.notice.sent, false);
  // Referrals are created at "now", so the summary month is the current month —
  // not a hardcoded one (which breaks the moment the calendar rolls over).
  const now = new Date();
  const thisMonth = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  const summary = await api('GET', '/v1/referrals/summary?locationId=waunakee&month=' + thisMonth, admin);
  assert.equal(summary.status, 200, JSON.stringify(summary.json));
  assert.ok(summary.json.referralsThisMonth >= 1);
  await pool.query(`update referral_programs set confirm_wait_days = 0 where location_id = 'waunakee'`);
});
