import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { onlineTrial } from './book-online.ts';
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
  const family = token('guardian', { platformRole: 'family', familyIds: [referrer.familyId], memberId: referrer.memberId, locationIds: [] });
  // The family's own link moved to /v1/me/referral-link, behind the owner's switch.
  assert.equal((await api('POST', '/v1/me/referral', family)).json.error.code, 'moved');
  assert.equal((await api('POST', '/v1/referrals/codes', family, { familyId: referrer.familyId })).status, 404);
  const code = await api('POST', '/v1/referrals/codes', admin, { familyId: referrer.familyId, locationId: 'waunakee' });
  assert.equal(code.status, 201, JSON.stringify(code.json));
  assert.match(code.json.shareUrl, /\?ref=/);
  const session = await trialSession('Referral trial');
  const trial = await onlineTrial(pool, 'waunakee', {
    referralCode: code.json.code,
    sessionId: session,
    guardianName: 'Parker Sample',
    email: 'parker.sample@example.test',
    childName: 'Rowan Sample',
    childAge: '8',
  });
  assert.equal(trial.referral, 'trial_booked');
  const again = await onlineTrial(pool, 'waunakee', {
    referralCode: code.json.code,
    sessionId: session,
    guardianName: 'Parker Sample',
    email: 'parker.sample@example.test',
    childName: 'Robin Sample',
    childAge: '8',
  });
  // The class is booked either way. A code this family already used is not counted twice.
  assert.equal(again.referral, null);
  const self = await api('POST', '/v1/public/enroll?ref=' + code.json.code, undefined, {
    locationId: 'waunakee',
    guardianName: 'Jordan Sample',
    email: referrer.email,
    childName: 'Jordan Sample',
    childAge: '10',
    source: 'website',
  });
  // A code that does not count never stops a form.
  assert.equal(self.status, 201, JSON.stringify(self.json));
  assert.equal('referral' in self.json, false);
  const wrong = await api('POST', '/v1/public/enroll?ref=NOPE1234', undefined, { locationId: 'waunakee', guardianName: 'Lee Sample', email: 'lee.sample@example.test', childName: 'Ari Sample', childAge: '9' });
  assert.equal(wrong.status, 201, JSON.stringify(wrong.json));
  assert.equal('referral' in wrong.json, false);
  const enroll = await api('POST', '/v1/public/enroll', undefined, {
    locationId: 'waunakee',
    guardianName: 'Quinn Sample',
    email: 'quinn.sample@example.test',
    childName: 'Drew Sample',
    childAge: '7',
    ref: code.json.code,
  });
  assert.equal(enroll.status, 201, JSON.stringify(enroll.json));
  // It is kept, and the answer says nothing about the code.
  assert.equal('referral' in enroll.json, false);
  assert.deepEqual((await pool.query('select status from referrals where referred_lead_id = any($1::uuid[])', [[self, wrong, enroll].map(one => one.json.leadId)])).rows, [{ status: 'lead' }]);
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

test('a tuition draft earns nothing any more, and an old bonus month lowers no bill', async () => {
  const admin = token('admin');
  const referrer = await seedFamily('Riley');
  const minted = await api('POST', '/v1/referrals/codes', admin, { familyId: referrer.familyId, memberId: referrer.memberId, locationId: 'waunakee' });
  const trial = await onlineTrial(pool, 'waunakee', {
    sessionId: await trialSession('Bonus trial'), guardianName: 'Avery Sample', email: 'avery.friend@example.test', childName: 'Casey Sample', childAge: '8', referralCode: minted.json.code,
  });
  // Even a dollar amount somebody set long ago, for the moment a lead becomes a member.
  await pool.query(`update referral_program_rules set referrer_credit_cents = 5000, new_family_credit_cents = 2500, trigger_condition = 'trial_converted', active = true`);
  const lead = token('staff', { platformRole: 'school_lead', locationIds: ['waunakee'] });
  const converted = await api('POST', '/v1/leads/' + trial.leadId + '/convert', lead);
  assert.equal(converted.status, 200, JSON.stringify(converted.json));
  assert.equal(converted.json.referral.status, 'converted');
  const referredMembership = await tuitionMembership(converted.json.familyId, '2026-12-01', 5000);
  const referrerMembership = await tuitionMembership(referrer.familyId, '2026-12-08', 6000);
  const draft = await api('POST', '/v1/billing/drafts', admin, { membershipId: referredMembership, on: '2026-12-01' });
  assert.equal(draft.json.action, 'charge', JSON.stringify(draft.json));
  assert.deepEqual([draft.json.referralRewards, draft.json.bonusMonths, draft.json.invoice.totalCents], [[], [], 5000]);
  const made = await pool.query(`select (select count(*)::int from tuition_credits where reason = 'referral_reward') as credits, (select count(*)::int from referral_rewards) as months`);
  assert.deepEqual(made.rows[0], { credits: 0, months: 0 });

  // A bonus month from before: it can be read and canceled, and no bill gets it.
  const referral = (await pool.query(`select id from referrals where referrer_family_id = $1`, [referrer.familyId])).rows[0].id;
  await pool.query(`insert into referral_rewards (referral_id, referrer_family_id, location_id, month_index, status) values ($1, $2, 'waunakee', 1, 'pending')`, [referral, referrer.familyId]);
  const next = await api('POST', '/v1/billing/drafts', admin, { membershipId: referrerMembership, on: '2026-12-08' });
  assert.equal(next.json.invoice.totalCents, 6000);
  const schedule = await api('GET', '/v1/memberships/' + referrerMembership + '/upcoming?asOf=2026-12-09&count=1', admin);
  assert.deepEqual([schedule.json.payments[0].label, schedule.json.payments[0].amountCents, schedule.json.payments[0].bonus], ['Tuition', 6000, false]);

  const family = token('guardian', { platformRole: 'family', familyIds: [referrer.familyId], locationIds: [] });
  const card = await api('GET', '/v1/me/referral', family);
  assert.equal(card.status, 200, JSON.stringify(card.json));
  // No link, and the friend is not named.
  assert.deepEqual([card.json.code, card.json.shareUrl, card.json.referrals[0].friendName, card.json.sent], [null, null, 'A friend', false]);
  assert.doesNotMatch(JSON.stringify(card.json), /Casey|Avery|avery/);
  assert.equal((await api('GET', '/v1/me/referral/rewards', family)).json.rewards.length, 1);

  for (const action of ['approve', 'override']) {
    const moved = await api('POST', '/v1/referrals/' + referral, admin, { action, status: 'rewarded', reason: 'Trying the old button' });
    assert.deepEqual([moved.status, moved.json.error.message], [409, 'This moved to Family referrals. Nothing was changed.']);
  }
  const rule = await api('POST', '/v1/referrals/rules', admin, { locationId: 'waunakee', triggerCondition: 'trial_converted', referrerCreditCents: 100, newFamilyCreditCents: 0 });
  assert.equal(rule.json.error.code, 'moved');
  const reversed = await api('POST', '/v1/referrals/' + referral, admin, { action: 'reverse', reason: 'Friend cancelled in the sandbox', on: '2026-12-08' });
  assert.equal(reversed.status, 200, JSON.stringify(reversed.json));
  assert.equal(reversed.json.charged ?? false, false);
  const now = new Date();
  const summary = await api('GET', '/v1/referrals/summary?locationId=waunakee&month=' + now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0'), admin);
  assert.equal(summary.status, 200, JSON.stringify(summary.json));
  assert.ok(summary.json.referralsThisMonth >= 1);
});
