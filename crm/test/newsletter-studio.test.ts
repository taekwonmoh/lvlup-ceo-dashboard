/**
 * Newsletter studio. Synthetic families only. The mail sender is a mock.
 * Nothing is sent to Resend, Firebase, or GymDesk.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleNewsletters, deliverNewsletterBatch } from '../src/newsletter-studio.ts';
import { samplePng } from '../src/photo-bytes.ts';
import { suppress } from '../src/message-suppressions.ts';
import { stopNewsletters } from '../src/newsletter-optouts.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_newsletter_studio';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAM_A, FAM_B, PLAN, KID_A, KID_B, KID_C, LEAD] = [1, 2, 3, 4, 5, 6, 7].map(uuid);

let pool: pg.Pool;
const sent: { to: string; html?: string; text?: string; headers?: Record<string, string>; attachments?: { contentId?: string; content: string }[] }[] = [];

const env = {
  AUTHORIZENET_MODE: 'sandbox',
  CRM_TOKEN_SECRET: SECRET,
  CRM_ALLOW_LOCAL_TOKENS: '1',
  EMAIL_DELIVERY_ENABLED: '1',
  OUTBOUND_MODE: 'test',
  OUTBOUND_ALLOWED_RECIPIENTS: 'pat@example.test,sam@example.test,lee@example.test,staff@example.test',
} as CrmWorkerEnv;

const staff = () => signToken({
  role: 'admin', platformRole: 'owner', email: 'staff@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false,
} as never, SECRET);

const leadStaff = () => signToken({
  role: 'staff', platformRole: 'school_lead', email: 'lead@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false,
} as never, SECRET);

function deps() {
  return {
    emailSender: async (msg: { to: string; html?: string; text?: string; headers?: Record<string, string>; attachments?: { contentId?: string; content: string }[] }) => {
      sent.push(msg);
      return { providerMessageId: 'msg-' + sent.length };
    },
  };
}

async function call(method: string, parts: string[], body: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return handleNewsletters({
    method,
    parts,
    actor: extra.actor as never || {
      role: 'admin', email: 'staff@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, platformRole: 'owner',
    },
    body,
    env,
    pool,
    deps: deps(),
    now: extra.now as Date | undefined,
    rawBody: extra.rawBody as Uint8Array | undefined,
    contentType: extra.contentType as string | undefined,
    authorization: extra.authorization as string | undefined,
  });
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1), ($2)`, [FAM_A, FAM_B]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'verona', 'Standard', 'taekwondo', 100, 'monthly')`, [PLAN]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, birth_date, status) values
      ($1, $4, 'verona', 'Ava', 'Example', '2016-05-01', 'active'),
      ($2, $4, 'verona', 'Sam', 'Example', '2018-05-01', 'active'),
      ($3, $5, 'waunakee', 'Lee', 'Sample', '2015-05-01', 'active')`,
    [KID_A, KID_B, KID_C, FAM_A, FAM_B],
  );
  const g1 = (await pool.query(`insert into guardians (email, first_name, last_name) values ('pat@example.test', 'Pat', 'Parent') returning id`)).rows[0].id;
  const g2 = (await pool.query(`insert into guardians (email, first_name, last_name) values ('lee@example.test', 'Lee', 'Parent') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer'), ($3, $4, 'payer')`, [FAM_A, g1, FAM_B, g2]);
  for (const id of [KID_A, KID_B]) {
    const membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'verona', $2, 'active', '2026-01-01', '2026-01-01') returning id`, [FAM_A, PLAN])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, id]);
  }
  await pool.query(
    `insert into leads (id, location_id, guardian_name, email, child_name, source, first_name, last_name)
     values ($1, 'verona', 'Sam Lead', 'sam@example.test', 'Riley Lead', 'web', 'Riley', 'Lead')`,
    [LEAD],
  );
});

after(async () => { await pool.end(); });

test('the studio stays off until the switch is on', async () => {
  const flag = (await pool.query(`select enabled from crm_feature_flags where key = 'newsletter_studio'`)).rows[0];
  assert.equal(flag.enabled, false);
  const waiver = (await pool.query(`select enabled from crm_feature_flags where key = 'waiver_easy_sign'`)).rows[0];
  assert.equal(waiver.enabled, false);
  await assert.rejects(() => call('GET', ['v1', 'newsletters']), (err: { code?: string }) => err.code === 'newsletter_studio_off');
  const status = await call('GET', ['v1', 'newsletters', 'status']);
  assert.equal(status.body && (status.body as { on: boolean }).on, false);
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/newsletters', {
    headers: { authorization: 'Bearer ' + staff() },
  }), { ...env, CRM_ALLOW_LOCAL_TOKENS: '1' }, undefined, { pool });
  assert.equal(res.status, 409);
});

test('image upload, delivered cid content, audience dedupe, send, and duplicate prevention', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'newsletter_studio'`);
  const png = samplePng({ width: 32, height: 24 });
  const uploaded = await call('PUT', ['v1', 'newsletters', 'images'], {}, { rawBody: new Uint8Array(png), contentType: 'image/png' });
  assert.equal(uploaded.status, 200);
  const imageId = (uploaded.body as { id: string }).id;
  const created = await call('POST', ['v1', 'newsletters'], {
    brand: 'lvlup',
    subject: 'Spring news',
    html: `<h1>Hello</h1><p>Hi {first}</p><img src="/v1/newsletters/images/${imageId}" alt="Class photo" width="320">`,
    audience: { locationIds: ['verona'], includeMembers: true, includeLeads: true },
  });
  const draft = (created.body as { draft: { id: string } }).draft;
  const preview = await call('POST', ['v1', 'newsletters', draft.id, 'preview'], {
    audience: { locationIds: ['verona'], includeMembers: true, includeLeads: true },
  });
  assert.equal((preview.body as { recipientCount: number }).recipientCount, 2);
  assert.match(String((preview.body as { html: string }).html), /data:image\/png;base64,/);
  assert.doesNotMatch(String((preview.body as { html: string }).html), /cid:/);
  // The preview is a real family's email, so its stop link must not work for whoever is looking.
  assert.doesNotMatch(String((preview.body as { html: string }).html), /unsubscribe\?t=/);
  assert.match(String((preview.body as { html: string }).html), /<a href="#"[^>]*>Unsubscribe from newsletters<\/a>/);
  sent.length = 0;
  const queued = await call('POST', ['v1', 'newsletters', draft.id, 'send'], {
    confirm: true,
    audience: { locationIds: ['verona'], includeMembers: true, includeLeads: true },
  });
  assert.equal(queued.status, 200);
  assert.equal(sent.length, 2);
  assert.equal(new Set(sent.map(row => row.to)).size, 2);
  for (const row of sent) {
    assert.match(String(row.html), /cid:nl-/);
    assert.match(String(row.html), /cid:brand-lvlup/);
    assert.ok((row.attachments || []).some(file => file.contentId && file.contentId.startsWith('nl-')));
    assert.ok((row.attachments || []).some(file => file.contentId === 'brand-lvlup'));
    // One link, in the page, in the plain text, and behind the mail app's own Unsubscribe button.
    const link = /^<(https:\/\/lvlup-crm-api\.mike-moh\.workers\.dev\/v1\/unsubscribe\?t=[^>]+)>$/.exec(row.headers!['List-Unsubscribe'])![1];
    assert.equal(row.headers!['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.equal(row.html!.includes(`href="${link}"`) && row.text!.endsWith(link), true);
  }
  const sendId = (queued.body as { send: { send_id: string; id: string } }).send;
  const again = await deliverNewsletterBatch({ pool, env, deps: deps(), sendRowId: sendId.id });
  assert.equal(again.sent, 0);
  assert.equal(sent.length, 2);
});

test('a school lead cannot email another school, and unsubscribed addresses stay held', async () => {
  await suppress(pool, 'email', 'pat@example.test', 'email_unsubscribe');
  await assert.rejects(
    () => call('POST', ['v1', 'newsletters'], { brand: 'lvlup' }, { actor: {
      role: 'staff', email: 'lead@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false, platformRole: 'school_lead',
    } }).then(async created => {
      const id = (created.body as { draft: { id: string } }).draft.id;
      return call('POST', ['v1', 'newsletters', id, 'preview'], {
        audience: { locationIds: ['waunakee'], includeMembers: true },
      }, { actor: {
        role: 'staff', email: 'lead@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false, platformRole: 'school_lead',
      } });
    }),
    (err: { status?: number; code?: string }) => err.status === 404 || err.code === 'not_found',
  );
  const created = await call('POST', ['v1', 'newsletters'], {
    brand: 'lvlup', subject: 'Hello', html: '<p>Hi {first}</p>',
    audience: { locationIds: ['verona'], includeMembers: true },
  });
  const id = (created.body as { draft: { id: string } }).draft.id;
  const preview = await call('POST', ['v1', 'newsletters', id, 'preview'], {
    audience: { locationIds: ['verona'], includeMembers: true },
  });
  assert.equal((preview.body as { recipientCount: number }).recipientCount, 0);
  assert.ok(((preview.body as { held: { reason: string }[] }).held || []).some(row => row.reason === 'opted_out'));
});

test('a scheduled newsletter stays locked until the schedule is canceled, and a due one sends once', async () => {
  await pool.query(`delete from message_suppressions where address = 'pat@example.test'`);
  const created = await call('POST', ['v1', 'newsletters'], {
    brand: 'goninja', subject: 'Later', html: '<p>Hi {first}</p>',
    audience: { locationIds: ['verona'], includeMembers: true },
  });
  const id = (created.body as { draft: { id: string } }).draft.id;
  const future = await call('POST', ['v1', 'newsletters', id, 'schedule'], {
    confirm: true,
    scheduledLocal: '2027-01-15T09:00',
    audience: { locationIds: ['verona'], includeMembers: true },
  }, { now: new Date('2026-12-27T12:00:00Z') });
  assert.equal((future.body as { scheduled: boolean }).scheduled, true);
  await assert.rejects(
    () => call('PATCH', ['v1', 'newsletters', id], { subject: 'Later still' }),
    (err: { code?: string }) => err.code === 'scheduled_locked',
  );
  const moved = await call('POST', ['v1', 'newsletters', id, 'reschedule'], { scheduledLocal: '2027-01-16T10:30' }, { now: new Date('2026-12-27T12:00:00Z') });
  assert.equal(moved.status, 200);
  const when = (await pool.query(`select scheduled_local from newsletter_studio_drafts where id = $1`, [id])).rows[0];
  assert.equal(when.scheduled_local, '2027-01-16T10:30');
  await call('POST', ['v1', 'newsletters', id, 'cancel']);
  const canceled = (await pool.query(`select status from newsletter_studio_sends where draft_id = $1`, [id])).rows[0];
  assert.equal(canceled.status, 'canceled');
  const unlocked = (await pool.query(`select status from newsletter_studio_drafts where id = $1`, [id])).rows[0];
  assert.equal(unlocked.status, 'draft');

  const second = await call('POST', ['v1', 'newsletters'], {
    brand: 'lvlup', subject: 'Due', html: '<p>Hi {first}</p>',
    audience: { locationIds: ['verona'], includeMembers: true },
  });
  const dueId = (second.body as { draft: { id: string } }).draft.id;
  await call('POST', ['v1', 'newsletters', dueId, 'schedule'], {
    confirm: true,
    scheduledLocal: '2026-12-27T08:00',
    audience: { locationIds: ['verona'], includeMembers: true },
  }, { now: new Date('2026-12-27T12:00:00Z') }).catch(() => null);
  // A time already past is refused. Queue it as due by writing the schedule in Chicago, then run the timer path.
  await pool.query(`update newsletter_studio_drafts set status = 'draft' where id = $1`, [dueId]);
  const scheduled = await call('POST', ['v1', 'newsletters', dueId, 'schedule'], {
    confirm: true,
    scheduledLocal: '2026-12-28T09:00',
    audience: { locationIds: ['verona'], includeMembers: true },
  }, { now: new Date('2026-12-27T12:00:00Z') });
  assert.equal(scheduled.status, 200);
  await pool.query(`update newsletter_studio_sends set scheduled_at = $2, status = 'scheduled' where draft_id = $1`, [dueId, '2026-12-27T11:00:00Z']);
  sent.length = 0;
  const ran = await deliverNewsletterBatch({ pool, env, deps: deps(), now: new Date('2026-12-27T12:00:00Z') });
  assert.ok(ran.sent >= 1);
  const firstCount = sent.length;
  await deliverNewsletterBatch({ pool, env, deps: deps(), now: new Date('2026-12-27T12:05:00Z') });
  assert.equal(sent.length, firstCount);
});

test('a bot can prepare a draft and cannot send it', async () => {
  await pool.query(`
    create table if not exists crm_bot_credentials (
      id uuid primary key default gen_random_uuid(),
      name text not null,
      token_prefix text not null,
      token_hash text not null unique,
      location_ids text[] not null,
      scopes text[] not null,
      expires_at timestamptz,
      revoked_at timestamptz,
      created_by text not null,
      created_at timestamptz not null default now(),
      last_used_at timestamptz
    )
  `);
  await pool.query(`
    insert into crm_feature_flags (key, enabled, note) values ('bot_access', false, 'Bot access stays off.')
    on conflict (key) do nothing
  `);
  const token = 'lvlupbot_' + 'a'.repeat(40);
  const hash = (await import('node:crypto')).createHash('sha256').update(token).digest('hex');
  await pool.query(`update crm_feature_flags set enabled = true where key = 'bot_access'`);
  await pool.query(
    `insert into crm_bot_credentials (name, token_prefix, token_hash, location_ids, scopes, created_by)
     values ('Desk bot', $1, $2, array['verona'], array['messages.draft'], 'staff@example.test')`,
    [token.slice(0, 16), hash],
  );
  const created = await handleNewsletters({
    method: 'POST',
    parts: ['v1', 'newsletters'],
    actor: null,
    authorization: 'Bearer ' + token,
    body: { brand: 'lvlup', subject: 'Bot draft', html: '<p>Hi {first}</p>' },
    env,
    pool,
  });
  assert.equal(created.status, 200);
  const id = (created.body as { draft: { id: string; botPrepared: boolean } }).draft;
  assert.equal(id.botPrepared, true);
  await assert.rejects(
    () => handleNewsletters({
      method: 'POST',
      parts: ['v1', 'newsletters', id.id, 'send'],
      actor: null,
      authorization: 'Bearer ' + token,
      body: { confirm: true },
      env,
      pool,
    }),
    (err: { code?: string }) => err.code === 'bot_cannot_send',
  );
});

test('a saved group is not added to every member, and enrolled leads stay out by default', async () => {
  const group = (await pool.query(
    `insert into member_groups (name, location_id, kind, created_by) values ('Tuesday', 'verona', 'static', 'staff@example.test') returning id`,
  )).rows[0].id;
  await pool.query(`insert into member_group_members (group_id, member_id) values ($1, $2)`, [group, KID_A]);
  const created = await call('POST', ['v1', 'newsletters'], {
    brand: 'lvlup', subject: 'Group', html: '<p>Hi {first}</p>',
    audience: { locationIds: ['verona', 'waunakee'], groupIds: [group], includeMembers: false, includeLeads: false },
  });
  const id = (created.body as { draft: { id: string } }).draft.id;
  const preview = await call('POST', ['v1', 'newsletters', id, 'preview'], {
    audience: { locationIds: ['verona', 'waunakee'], groupIds: [group], includeMembers: false, includeLeads: false },
  });
  const count = (preview.body as { recipientCount: number }).recipientCount;
  assert.equal(count, 1);
  await pool.query(`update leads set status = 'enrolled' where id = $1`, [LEAD]);
  const leads = await call('POST', ['v1', 'newsletters', id, 'preview'], {
    audience: { locationIds: ['verona'], includeMembers: false, includeLeads: true, presets: [] },
  });
  assert.equal((leads.body as { recipientCount: number }).recipientCount, 0);
});

test('a send without an unsubscribe address is refused, and a missing studio table does not break a bounce', async () => {
  const created = await call('POST', ['v1', 'newsletters'], {
    brand: 'lvlup', subject: 'Hello', html: '<p>Hi {first}</p>',
    audience: { locationIds: ['verona'], includeMembers: true },
  });
  const id = (created.body as { draft: { id: string } }).draft.id;
  // Nothing to sign the link with, so it could not work.
  const bare = { ...env, CRM_TOKEN_SECRET: '' };
  await assert.rejects(
    () => handleNewsletters({
      method: 'POST', parts: ['v1', 'newsletters', id, 'send'], actor: {
        role: 'admin', email: 'staff@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, platformRole: 'owner',
      } as never, body: { confirm: true, audience: { locationIds: ['verona'], includeMembers: true } }, env: bare, pool, deps: deps(),
    }),
    (err: { code?: string }) => err.code === 'unsubscribe_required',
  );
  const { recordNewsletterProviderEvent } = await import('../src/newsletter-studio.ts');
  await pool.query(`alter table newsletter_studio_recipients rename to newsletter_studio_recipients_hold`);
  await assert.rejects(() => recordNewsletterProviderEvent(pool, 'email.bounced', { email_id: 'missing' }));
  await pool.query(`alter table newsletter_studio_recipients_hold rename to newsletter_studio_recipients`);
});

test('somebody who says no after a newsletter is scheduled does not get it', async () => {
  const audience = { locationIds: ['waunakee'], includeMembers: true };
  const id = ((await call('POST', ['v1', 'newsletters'], { brand: 'lvlup', subject: 'Later', html: '<p>Hi {first}</p>', audience })).body as { draft: { id: string } }).draft.id;
  const now = new Date('2026-12-28T18:00:00Z');
  await call('POST', ['v1', 'newsletters', id, 'schedule'], { confirm: true, audience, scheduledLocal: '2026-12-29T09:00' }, { now });
  await stopNewsletters(pool, 'lee@example.test', 'reply');
  sent.length = 0;
  await deliverNewsletterBatch({ pool, env, deps: deps(), now: new Date('2026-12-29T16:00:00Z') });
  assert.equal(sent.length, 0);
  assert.deepEqual((await pool.query(`select status, reason from newsletter_studio_recipients where email = 'lee@example.test'`)).rows, [{ status: 'held', reason: 'opted_out' }]);
  await pool.query(`delete from newsletter_optouts`);
});

test('audience filters, readable names, and inactive members', async () => {
  await pool.query(`update members set status = 'inactive' where id = any($1::uuid[])`, [[KID_A, KID_B]]);
  const created = await call('POST', ['v1', 'newsletters'], {
    brand: 'lvlup', subject: 'Filters', html: '<p>Hi {first}</p>',
    audience: { locationIds: ['verona'], presets: ['active_taekwondo'], includeMembers: false, includeLeads: false, programs: ['taekwondo'] },
  });
  const id = (created.body as { draft: { id: string } }).draft.id;
  const filtered = await call('POST', ['v1', 'newsletters', id, 'preview'], {
    audience: { locationIds: ['verona'], presets: ['active_taekwondo'], includeMembers: false, includeLeads: false, programs: ['taekwondo'] },
  });
  const summary = (filtered.body as { summary: { presets: string[]; schools: string[] }; recipientCount: number });
  assert.deepEqual(summary.summary.presets, ['Active Taekwondo students']);
  assert.deepEqual(summary.summary.schools, ['Verona']);
  assert.equal(summary.recipientCount, 0);
  await pool.query(`update members set status = 'active' where id = any($1::uuid[])`, [[KID_A, KID_B]]);
  const membersOnly = await call('POST', ['v1', 'newsletters', id, 'preview'], {
    audience: { locationIds: ['verona'], presets: [], includeMembers: true, includeLeads: false },
  });
  assert.ok((membersOnly.body as { recipientCount: number }).recipientCount >= 1);
  const leadsOnly = await call('POST', ['v1', 'newsletters', id, 'preview'], {
    audience: { locationIds: ['verona'], presets: [], includeMembers: false, includeLeads: true, leadStatuses: ['new'] },
  });
  const leadSummary = (leadsOnly.body as { summary: { leadStatuses: string[] } }).summary;
  assert.deepEqual(leadSummary.leadStatuses, ['New']);
});

test('the picture of the email comes back without counting anybody, and the count is its own answer', async () => {
  const audience = { locationIds: ['verona'], includeMembers: true, includeLeads: true };
  const created = await call('POST', ['v1', 'newsletters'], { brand: 'lvlup', subject: 'Picture first', html: '<p>Hi {first}, see you at class.</p>', audience });
  const id = (created.body as { draft: { id: string } }).draft.id;
  // Every query the picture needs is written down. None of them may look at a family.
  const asked: string[] = [];
  const watched = { query: (text: string, params?: unknown[]) => { asked.push(text); return pool.query(text, params); }, connect: () => pool.connect() };
  const picture = await handleNewsletters({
    method: 'POST', parts: ['v1', 'newsletters', id, 'preview'], body: { pictureOnly: true, audience, html: '<p>Hi {first}, new words.</p>' }, env, pool: watched as never, deps: deps(),
    actor: { role: 'admin', email: 'staff@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, platformRole: 'owner' } as never,
  });
  const shown = picture.body as Record<string, unknown>;
  assert.equal(picture.status, 200);
  assert.equal(shown.pictureOnly, true);
  assert.equal(shown.subject, 'Picture first');
  assert.match(String(shown.html), /Hi Alex, new words\./, 'a made-up name, and the words on the page now');
  assert.match(String(shown.html), /<a href="#"[^>]*>Unsubscribe from newsletters<\/a>/);
  for (const key of ['recipientCount', 'familyCount', 'held', 'summary', 'sample']) assert.equal(key in shown, false, key);
  assert.ok(asked.length > 0 && asked.length <= 6, String(asked.length));
  for (const text of asked) assert.doesNotMatch(text, /\b(members|guardians|guardian_families|leads|message_suppressions|newsletter_optouts|notification_preferences|message_choices|family_logins|member_groups)\b/, text);

  // The other call counts as it always did, and still carries a picture.
  const count = await call('POST', ['v1', 'newsletters', id, 'preview'], { audience });
  const counted = count.body as { recipientCount: number; summary: { ready: number }; html: string; subject: string };
  assert.equal(typeof counted.recipientCount, 'number');
  assert.equal(counted.summary.ready, counted.recipientCount);
  assert.equal(counted.subject, 'Picture first');
  assert.match(counted.html, /see you at class/);

  // The picture is still only for a school this login can open.
  await assert.rejects(
    () => call('POST', ['v1', 'newsletters', id, 'preview'], { pictureOnly: true, audience: { locationIds: ['waunakee'] } }, {
      actor: { role: 'staff', platformRole: 'school_lead', email: 'staff@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false },
    }),
    (err: { status?: number }) => err.status === 404,
  );
});

test('a test goes to the staff member who pressed the button, and the answer says where it went', async () => {
  const created = await call('POST', ['v1', 'newsletters'], { brand: 'lvlup', subject: 'Try me', html: '<p>Hi {first}</p>', audience: { locationIds: ['verona'], includeMembers: true } });
  const id = (created.body as { draft: { id: string } }).draft.id;
  sent.length = 0;
  const went = await call('POST', ['v1', 'newsletters', id, 'test']);
  assert.deepEqual(went.body, { sent: true, status: 'sent', reason: null, to: 'staff@example.test' });
  assert.deepEqual(sent.map(row => row.to), ['staff@example.test']);

  // Test mode lets only listed addresses through. The answer says so in plain words, and nothing goes out.
  sent.length = 0;
  const held = await call('POST', ['v1', 'newsletters', id, 'test'], {}, {
    actor: { role: 'admin', platformRole: 'owner', email: 'desk@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false },
  });
  const why = held.body as { sent: boolean; to: string; message: string };
  assert.equal(why.sent, false);
  assert.equal(why.to, 'desk@example.test');
  assert.equal(why.message, 'Email is in test mode, and your address is not on the test list. Nothing was sent.');
  assert.equal(sent.length, 0);

  // A copy that sends every email to one test inbox: the answer names that inbox, because that is where the test is.
  sent.length = 0;
  const moved = await handleNewsletters({
    method: 'POST', parts: ['v1', 'newsletters', id, 'test'], body: {}, pool, deps: deps(),
    env: { ...env, OUTBOUND_MODE: 'redirect', OUTBOUND_REDIRECT_EMAIL: 'Inbox@example.test', OUTBOUND_ALLOWED_RECIPIENTS: 'inbox@example.test' } as never,
    actor: { role: 'admin', platformRole: 'owner', email: 'desk@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false } as never,
  });
  assert.deepEqual(sent.map(row => row.to), ['inbox@example.test']);
  assert.deepEqual(moved.body, { sent: true, status: 'sent', reason: null, to: 'inbox@example.test', redirected: true });

  // The test inbox is not set: nothing goes out, and no inbox is named as if it had.
  sent.length = 0;
  const nowhere = await handleNewsletters({
    method: 'POST', parts: ['v1', 'newsletters', id, 'test'], body: {}, pool, deps: deps(),
    env: { ...env, OUTBOUND_MODE: 'redirect', OUTBOUND_REDIRECT_EMAIL: '', OUTBOUND_ALLOWED_RECIPIENTS: 'inbox@example.test' } as never,
    actor: { role: 'admin', platformRole: 'owner', email: 'desk@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false } as never,
  });
  const lost = nowhere.body as { sent: boolean; to: string; redirected?: boolean };
  assert.equal(lost.sent, false);
  assert.equal(lost.to, 'desk@example.test');
  assert.equal('redirected' in lost, false);
  assert.equal(sent.length, 0);
});

test('rerunning the waiver migration keeps newsletter_studio', async () => {
  const sql = await (await import('node:fs/promises')).readFile(new URL('../migrations/241_waiver_easy_sign.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  const row = (await pool.query(`select key from crm_feature_flags where key = 'newsletter_studio'`)).rows[0];
  assert.equal(row.key, 'newsletter_studio');
});

test('migration 250 keeps a feature flag that another migration already added', async () => {
  await pool.query(`insert into crm_feature_flags (key, enabled, note) values ('first_class_followups', false, 'off') on conflict (key) do nothing`);
  const sql = await (await import('node:fs/promises')).readFile(new URL('../migrations/250_newsletter_studio.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  const kept = (await pool.query(`select enabled from crm_feature_flags where key = 'first_class_followups'`)).rows[0];
  assert.equal(kept.enabled, false);
  const studio = (await pool.query(`select enabled from crm_feature_flags where key = 'newsletter_studio'`)).rows[0];
  assert.equal(studio.enabled, true);
});
