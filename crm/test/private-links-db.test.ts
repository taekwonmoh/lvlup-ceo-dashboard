/**
 * The message log, a conversation, a lead's messages and the automation log never hand a private
 * link to a staff page. The stored words stay as they were. Real Postgres, invented people and links.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { handleComms } from '../src/comms-routes.ts';
import { handleConversations } from '../src/conversations.ts';
import { handleLeadMessages } from '../src/lead-messages.ts';
import type { Sql } from '../src/query.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_msgb_links';
const CODE = 'q7Zk2mVx9LpR4tYw8NcB3hJd';
const CARD = `https://staff.example.test/crm/preview/card-update.html?t=${CODE}`;
const SPLIT = `https://staff.example.test/crm/preview/split-setup.html#t=${CODE}`;
const HOST = `https://ninja.example.test/party-host#${CODE}`;
const SENT = `Hi Lee, update the card here: ${CARD}`;
const REPLY = `It says the link is old. This one? ${CARD}`;
const TO_LEAD = `Your share is set up here: ${SPLIT}`;
const STEP = `Your party page: ${HOST}`;
const NUMBER = '+16085550161';
const LEAD_NUMBER = '+16085550162';

let pool: pg.Pool;
let nia = '';
let lead = '';
const actor = (more: Record<string, unknown>) => ({ role: 'staff', email: 'kim@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...more }) as unknown as Actor;
const LOGINS: [string, Actor][] = [
  ['owner', actor({ role: 'admin', locationIds: [], canFinance: true })],
  ['school lead', actor({ platformRole: 'school_lead' })],
  ['front desk', actor({ platformRole: 'front_desk' })],
  ['coach', actor({ platformRole: 'coach' })],
  ['ops', actor({ platformRole: 'ops' })],
];
const ENV = { OUTBOUND_MODE: 'live' } as Record<string, string>;

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'message_leads'`);
  const family = (await pool.query(`insert into families (display_name) values ('Stone family') returning id`)).rows[0].id;
  const parent = (await pool.query(`insert into guardians (email, first_name, last_name, phone) values ('lee.stone@example.test', 'Lee', 'Stone', '608-555-0161') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, parent]);
  nia = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Nia', 'Stone', 'active') returning id`, [family])).rows[0].id;
  lead = (await pool.query(`insert into leads (location_id, guardian_name, child_name, phone, email, pipeline_status) values ('waunakee', 'Robin Lee', 'Sky Lee', '608-555-0162', 'robin@example.test', 'new') returning id`)).rows[0].id;
  await pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, member_id, preview, payload, created_at)
     values ('broadcast', 'sms', 'waunakee', 'sent', 'staff-message:a:1', $1, $2, $3::jsonb, now() - interval '3 hours')`,
    [nia, SENT.slice(0, 240), JSON.stringify({ to: NUMBER, text: SENT })],
  );
  await pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, lead_id, preview, payload, created_at)
     values ('broadcast', 'sms', 'waunakee', 'sent', 'staff-message:b:1', $1, $2, $3::jsonb, now() - interval '2 hours')`,
    [lead, TO_LEAD.slice(0, 240), JSON.stringify({ to: LEAD_NUMBER, text: TO_LEAD })],
  );
  await pool.query(
    `insert into inbound_messages (channel, from_address, body, location_id, member_id, provider_message_id, received_at)
     values ('sms', $1, $2, 'waunakee', $3, 'SMin1', now() - interval '1 hour')`,
    [NUMBER, REPLY, nia],
  );
  const wf = (await pool.query(`select id from automation_workflows order by code limit 1`)).rows[0].id;
  const step = (await pool.query(`select id from automation_steps where workflow_id = $1 order by sort_order limit 1`, [wf])).rows[0].id;
  const enrollment = (await pool.query(`insert into automation_enrollments (workflow_id, location_id, status) values ($1, 'waunakee', 'active') returning id`, [wf])).rows[0].id;
  await pool.query(
    `insert into automation_step_runs (enrollment_id, step_id, status, rendered) values ($1, $2, 'sent', $3::jsonb)`,
    [enrollment, step, JSON.stringify({ channel: 'email', subject: 'Your party', body: STEP })],
  );
});

after(async () => { await pool?.end(); });

const comms = async (path: string, who: Actor) => {
  const url = new URL('https://x.test/v1/' + path);
  return (await handleComms({ method: 'GET', parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: who, body: {}, pool: pool as any, env: ENV as NodeJS.ProcessEnv }))!.body as Record<string, any>;
};
const talk = async (path: string, who: Actor) => {
  const url = new URL('https://x.test/v1/messages/conversations' + path);
  return (await handleConversations({ method: 'GET', parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: who, body: {}, env: ENV, pool: pool as unknown as Sql, deps: {}, now: new Date() })).body as Record<string, any>;
};

for (const [name, who] of LOGINS) {
  test(`${name}: All messages shows the start of each link and never the rest`, async () => {
    const all = await comms('messages/history?dir=all', who);
    const words = JSON.stringify(all);
    assert.doesNotMatch(words, new RegExp(CODE), 'no code from any link');
    assert.match(words, /card-update\.html \(link hidden\)/);
    assert.match(words, /split-setup\.html \(link hidden\)/);
    assert.match(words, /party-host \(link hidden\)/);
    assert.ok(all.items.length >= 4, 'the staff text, the lead text, the reply and the automation are all listed');
  });

  test(`${name}: a conversation, and the list of conversations, hide them too`, async () => {
    const list = await talk('?filter=all', who);
    assert.doesNotMatch(JSON.stringify(list), new RegExp(CODE));
    const one = (list.conversations as Record<string, any>[]).find(row => row.address === NUMBER);
    assert.ok(one, 'the family conversation is listed');
    const open = await talk('/' + one!.id, who);
    assert.doesNotMatch(JSON.stringify(open), new RegExp(CODE));
    assert.match(JSON.stringify(open), /Hi Lee, update the card here: https:\/\/staff\.example\.test\/crm\/preview\/card-update\.html \(link hidden\)/);
    assert.match(JSON.stringify(open), /This one\? https:\/\/staff\.example\.test\/crm\/preview\/card-update\.html \(link hidden\)/);
  });
}

test('a lead\'s messages and the automation log hide them for every login that can open them', async () => {
  for (const [name, who] of LOGINS) {
    if (name !== 'coach') {
      const res = (await handleLeadMessages({ parts: ['v1', 'messages', 'leads', lead], actor: who, pool: pool as unknown as Sql })).body as Record<string, any>;
      assert.equal(res.messages.length, 1, name);
      assert.equal(res.messages[0].body, 'Your share is set up here: https://staff.example.test/crm/preview/split-setup.html (link hidden)', name);
    }
    // A login that may not open the automation log gets nothing at all.
    const runs = await comms('automations/runs', who).catch(() => null);
    if (name === 'owner') assert.equal(runs?.runs.length, 1, 'the owner reads the automation log');
    if (runs) {
      assert.doesNotMatch(JSON.stringify(runs), new RegExp(CODE), name);
      if (runs.runs.length) assert.match(JSON.stringify(runs), /party-host \(link hidden\)/, name);
    }
  }
});

test('what is stored is not changed', async () => {
  assert.deepEqual((await pool.query(`select payload->>'text' as text from outbound_message_log order by created_at`)).rows.map(row => row.text), [SENT, TO_LEAD]);
  assert.equal((await pool.query(`select body from inbound_messages`)).rows[0].body, REPLY);
  assert.equal((await pool.query(`select rendered->>'body' as body from automation_step_runs`)).rows[0].body, STEP);
});
