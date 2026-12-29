/**
 * "Recipient not recorded" in All messages.
 *
 * Old rows: where the family record can say who it was for, the page shows that and says where it comes from.
 * New rows: while message_recipient_log is on, a receipt, an automation step and a held-back message keep
 * who they were for. Real Postgres, fake senders, invented people. No provider is called from this file.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { migrate, migrationsDir } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { fireAutomation, type AutomationInput } from '../src/automation-run.ts';
import { handleComms } from '../src/comms-routes.ts';
import type { EmailMessage } from '../src/email-send.ts';
import { deliverOutbound, flushDeferred } from '../src/outbound.ts';
import { dbOutboundLog } from '../src/outbound-log.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import { dbTransactionalStore, sendReceipt } from '../src/transactional.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_msgb_recips';
let pool: pg.Pool;
let nia = '';
let family = '';
let lead = '';

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 } as Actor;
const desk = (locationIds: string[]) => ({ role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 }) as unknown as Actor;
const history = async (actor: Actor = owner) => ((await handleComms({
  method: 'GET', parts: ['v1', 'messages', 'history'], search: new URLSearchParams('direction=sent&limit=200'), actor, body: {}, pool: pool as any, env: {} as NodeJS.ProcessEnv,
}))!.body as { items: Record<string, any>[] }).items;
const flag = (on: boolean) => pool.query(`update crm_feature_flags set enabled = $1 where key = 'message_recipient_log'`, [on]);
const TX_ON = {
  AUTOMATION_DELIVERY_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  QUIET_HOURS_START: '00:00', QUIET_HOURS_END: '00:00', RESEND_FROM_LVLUP: 'LVLUP <hello@example.test>', TWILIO_MESSAGING_SERVICE_SID: 'MGtest',
};
const receipt = (transactionId: string) => ({ brand: 'lvlup' as const, locationId: 'waunakee', locationName: 'Waunakee', amountCents: 100, on: '2026-12-02', invoiceNumber: 'inv-' + transactionId, transactionId, last4: 'XXXX0000' });
function senders() {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  return { emails, texts, emailSender: async (msg: EmailMessage) => { emails.push(msg); return { providerMessageId: 're_' + emails.length }; }, smsSender: async (msg: SmsMessage) => { texts.push(msg); return { providerMessageId: 'SM_' + texts.length }; } };
}

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  family = (await pool.query(`insert into families (display_name) values ('Stone family') returning id`)).rows[0].id;
  const parent = (await pool.query(`insert into guardians (email, first_name, last_name, phone) values ('lee.stone@example.test', 'Lee', 'Stone', '(608) 555-0171') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, parent]);
  nia = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Nia', 'Stone', 'active') returning id`, [family])).rows[0].id;
  lead = (await pool.query(`insert into leads (location_id, guardian_name, child_name, phone, email, pipeline_status) values ('waunakee', 'Robin Lee', 'Sky Lee', '608-555-0172', 'robin@example.test', 'new') returning id`)).rows[0].id;

  // Rows as they are stored today: none of them says where it went.
  await pool.query(
    `insert into transactional_messages (kind, channel, idempotency_key, location_id, invoice_number, status) values
       ('receipt', 'email', 'receipt:old-1', 'waunakee', 'inv-old-1', 'sent'),
       ('payment_failed', 'sms', 'failed:old-2', 'waunakee', 'inv-old-2', 'sent'),
       ('receipt', 'email', 'receipt:old-3', 'waunakee', 'inv-old-3', 'sent')`);
  await pool.query(
    `insert into member_activity (member_id, family_id, location_id, kind, summary, idempotency_key) values
       ($1, $2, 'waunakee', 'receipt', 'Receipt sent', 'receipt:old-1'),
       (null, $2, 'waunakee', 'payment_failed', 'Payment did not go through', 'failed:old-2')`, [nia, family]);
  const wf = (await pool.query(`select id from automation_workflows order by code limit 1`)).rows[0].id;
  const step = (await pool.query(`select id from automation_steps where workflow_id = $1 order by sort_order limit 1`, [wf])).rows[0].id;
  const forMember = (await pool.query(`insert into automation_enrollments (workflow_id, location_id, member_id, status) values ($1, 'waunakee', $2, 'active') returning id`, [wf, nia])).rows[0].id;
  const forLead = (await pool.query(`insert into automation_enrollments (workflow_id, location_id, lead_id, status) values ($1, 'waunakee', $2, 'active') returning id`, [wf, lead])).rows[0].id;
  await pool.query(
    `insert into automation_step_runs (enrollment_id, step_id, status, rendered) values
       ($1, $3, 'sent', '{"channel":"email","subject":"Welcome","body":"Old step to a student"}'),
       ($2, $3, 'sent', '{"channel":"sms","body":"Old step to a lead"}')`, [forMember, forLead, step]);
  await pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, reason, idempotency_key, member_id, preview) values
       ('class_reminder', 'email', 'waunakee', 'disabled', 'delivery_off', 'old-out-1', $1, 'Old reminder'),
       ('class_reminder', 'email', 'waunakee', 'disabled', 'delivery_off', 'old-out-2', null, 'Old reminder to nobody we know')`, [nia]);
  await pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, member_id, preview, payload) values
       ('class_reminder', 'email', 'waunakee', 'sent', 'old-out-3', $1, 'Kept', '{"to":"kept@example.test"}')`, [nia]);
});

after(async () => { await pool?.end(); });

test('an old receipt or notice shows the contact on the family record, and says it is from there', async () => {
  const items = await history();
  const by = (label: string, channel: string) => items.filter(it => it.subjectOrPreview === label && it.channel === channel);
  const linked = items.find(it => it.id.startsWith('tx:') && it.to === 'lee.stone@example.test');
  assert.deepEqual([linked?.party, linked?.recipientFrom], ['Nia Stone', 'family_record'], 'a receipt linked to a student');
  const text = items.find(it => it.id.startsWith('tx:') && it.channel === 'sms');
  assert.deepEqual([text?.party, text?.to, text?.recipientFrom], ['Stone family', '+16085550171', 'family_record'], 'a notice linked to the family only');
  const loose = items.filter(it => it.id.startsWith('tx:') && !it.to);
  assert.equal(loose.length, 1, 'a receipt with no link keeps the plain note');
  assert.deepEqual([loose[0].party, loose[0].recipientFrom], [null, undefined]);
  assert.ok(by('Payment receipt', 'email').length >= 1 || items.some(it => it.id.startsWith('tx:')), 'receipts are still listed');
});

test('an old automation step and an old held-back message do the same; a row that kept its address is left alone', async () => {
  const items = await history();
  const student = items.find(it => it.body === 'Old step to a student');
  assert.deepEqual([student?.party, student?.to, student?.recipientFrom], ['Nia Stone', 'lee.stone@example.test', 'family_record']);
  const toLead = items.find(it => it.body === 'Old step to a lead');
  assert.deepEqual([toLead?.party, toLead?.to, toLead?.recipientFrom], ['Sky Lee', '+16085550172', 'family_record']);
  const out = items.filter(it => it.id.startsWith('out:'));
  const kept = out.find(it => it.to === 'kept@example.test');
  assert.deepEqual([kept?.party, kept?.recipientFrom], ['Nia Stone', undefined], 'kept when it went: nothing to work out');
  const held = out.find(it => it.to === 'lee.stone@example.test');
  assert.deepEqual([held?.party, held?.recipientFrom, held?.status], ['Nia Stone', 'family_record', 'disabled']);
  assert.equal(out.filter(it => !it.to && !it.party).length, 1, 'no student and no address: the plain note stays');
});

test('a login at another school is given nobody from the family record', async () => {
  assert.equal((await history(desk(['verona']))).length, 0);
  const own = await history(desk(['waunakee']));
  assert.ok(own.some(it => it.recipientFrom === 'family_record' && it.party === 'Nia Stone'));
  // The student moved: the row stays at the school it was sent from, and their name is not given to it.
  await pool.query(`update members set location_id = 'verona' where id = $1`, [nia]);
  const after = await history(desk(['waunakee']));
  assert.equal(after.filter(it => it.recipientFrom === 'family_record' && it.id.startsWith('tx:')).length, 0);
  assert.doesNotMatch(JSON.stringify(after.filter(it => it.id.startsWith('tx:') || it.id.startsWith('auto:'))), /lee\.stone@example\.test/);
  await pool.query(`update members set location_id = 'waunakee' where id = $1`, [nia]);
});

test('with the switch off a new receipt keeps no address, as before', async () => {
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'message_recipient_log'`)).rows[0].enabled, false, 'the switch starts off');
  const s = senders();
  const out = await sendReceipt({ env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender, store: dbTransactionalStore(pool) }, { payer: { emails: ['lee.stone@example.test'] }, charge: receipt('txn_off') });
  assert.equal(out.status, 'sent');
  assert.equal(s.emails.length, 1);
  const row = (await pool.query(`select sent_to, status from transactional_messages where invoice_number = 'inv-txn_off'`)).rows[0];
  assert.deepEqual([row.status, row.sent_to], ['sent', null]);
  const log = dbOutboundLog(pool);
  await deliverOutbound({ ...TX_ON, EMAIL_DELIVERY_ENABLED: '0' }, { kind: 'class_reminder', channel: 'email', locationId: 'waunakee', to: 'off@example.test', idempotencyKey: 'off-1', fields: {} }, { log });
  assert.equal((await pool.query(`select payload from outbound_message_log where idempotency_key = 'off-1'`)).rows[0].payload, null);
});

test('with the switch on a receipt keeps every address it went to, and the page shows them as recorded', async () => {
  await flag(true);
  const s = senders();
  const out = await sendReceipt({ env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender, store: dbTransactionalStore(pool) }, { payer: { emails: ['lee.stone@example.test', 'second@example.test'], phone: '+16085550171' }, charge: receipt('txn_on') });
  assert.equal(out.status, 'sent');
  assert.deepEqual(s.emails.map(mail => mail.to).sort(), ['lee.stone@example.test', 'second@example.test'], 'what is sent, and to whom, is as before');
  assert.equal(s.texts.length, 0);
  const rows = (await pool.query(`select sent_to, status from transactional_messages where invoice_number = 'inv-txn_on'`)).rows;
  assert.equal(rows.length, 1, 'still one row for the receipt');
  assert.deepEqual([rows[0].status, [...rows[0].sent_to].sort()], ['sent', ['lee.stone@example.test', 'second@example.test']]);
  const item = (await history()).find(it => String(it.to || '').includes('second@example.test'));
  assert.equal(item?.to.split(', ').sort().join(' '), 'lee.stone@example.test second@example.test');
  assert.equal(item?.recipientFrom, undefined, 'recorded, not worked out');
  // The same receipt asked again sends nothing and changes nothing.
  const again = await sendReceipt({ env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender, store: dbTransactionalStore(pool) }, { payer: { emails: ['lee.stone@example.test', 'second@example.test'] }, charge: receipt('txn_on') });
  assert.equal(again.status, 'duplicate');
  assert.equal(s.emails.length, 2);
});

test('with the switch on a held-back message and a text that waited for morning keep who they were for', async () => {
  const log = dbOutboundLog(pool);
  const payload = async (key: string) => (await pool.query(`select status, payload, original_masked from outbound_message_log where idempotency_key = $1`, [key])).rows[0];
  await deliverOutbound({ ...TX_ON, EMAIL_DELIVERY_ENABLED: '0' }, { kind: 'class_reminder', channel: 'email', locationId: 'waunakee', to: 'off@example.test', idempotencyKey: 'on-1', fields: {} }, { log });
  assert.deepEqual(await payload('on-1'), { status: 'disabled', payload: { to: 'off@example.test' }, original_masked: null });
  await deliverOutbound(TX_ON, { kind: 'class_reminder', channel: 'email', locationId: 'waunakee', to: 'stopped@example.test', idempotencyKey: 'on-2', fields: {} }, { log, checkSuppressed: async () => true });
  assert.deepEqual(await payload('on-2'), { status: 'suppressed', payload: { to: 'stopped@example.test' }, original_masked: null });
  // A sign-in code never says where it went, and a test that was dropped does not either.
  await deliverOutbound({ ...TX_ON, SMS_DELIVERY_ENABLED: '0' }, { kind: 'staff_2fa', channel: 'sms', locationId: 'waunakee', to: '+16085550173', idempotencyKey: 'on-3', fields: { code: '000000' } }, { log });
  assert.equal((await payload('on-3')).payload, null);
  await deliverOutbound({ ...TX_ON, OUTBOUND_MODE: 'test' }, { kind: 'class_reminder', channel: 'email', locationId: 'waunakee', to: 'real@example.test', idempotencyKey: 'on-4', fields: {} }, { log });
  assert.equal((await payload('on-4'))?.payload ?? null, null);

  // A text written at night waits, then goes in the morning. The row used to lose its number then.
  const s = senders();
  const night = new Date('2026-12-25T05:30:00Z');
  const quiet = { ...TX_ON, QUIET_HOURS_START: '21:00', QUIET_HOURS_END: '08:00' };
  const waited = await deliverOutbound(quiet, { kind: 'class_reminder', channel: 'sms', locationId: 'waunakee', to: '+16085550174', idempotencyKey: 'on-5', fields: {}, renderedOverride: { subject: '', text: 'See you at five.', textBody: 'See you at five.' }, now: night }, { log, smsSender: s.smsSender });
  assert.equal(waited.status, 'deferred');
  await flushDeferred(quiet, { log, smsSender: s.smsSender }, new Date('2026-12-25T15:00:00Z'));
  assert.equal(s.texts.length, 1);
  assert.deepEqual(await payload('on-5'), { status: 'sent', payload: { to: '+16085550174' }, original_masked: null });
  await flag(false);
  const off = await deliverOutbound(quiet, { kind: 'class_reminder', channel: 'sms', locationId: 'waunakee', to: '+16085550175', idempotencyKey: 'on-6', fields: {}, renderedOverride: { subject: '', text: 'See you at six.', textBody: 'See you at six.' }, now: night }, { log, smsSender: s.smsSender });
  assert.equal(off.status, 'deferred');
  await flushDeferred(quiet, { log, smsSender: s.smsSender }, new Date('2026-12-25T15:00:00Z'));
  assert.deepEqual(await payload('on-6'), { status: 'sent', payload: null, original_masked: null }, 'switch off: nothing is kept, as before');
});

test('an automation step keeps who it was for only while the switch is on', async () => {
  // The engine against a small stand-in for the database, as test/secondary-email.test.ts does.
  const run = async (on: boolean) => {
    const saved: Record<string, unknown>[] = [];
    const query = async (text: string, params: unknown[] = []) => {
      const t = text.replace(/\s+/g, ' ').trim();
      if (t.includes('from crm_feature_flags')) return { rows: [{ enabled: on && params[0] === 'message_recipient_log' }], rowCount: 1 };
      if (t.includes('from location_automation_settings')) return { rows: [{ location_id: 'waunakee', review_url: '', programs: {}, toggles: {}, brand: 'lvlup', name: 'Waunakee' }], rowCount: 1 };
      if (t.includes('from automation_workflows order by category')) return { rows: [{ id: 'wf', code: 'onb', category: 'ONBOARD', brand: 'lvlup', name: 'Onb', trigger_type: 'membership_start', trigger_rules: {}, exit_conditions: [], marketing: false }], rowCount: 1 };
      if (t.includes('from automation_steps s join automation_workflows')) return { rows: [{ code: 'onb', step_key: 'e1', step_type: 'email', sort_order: 1, config: { subject: 'Hi', body: 'Welcome' }, next_step_key: null, branch_yes_key: null, branch_no_key: null }], rowCount: 1 };
      if (t.startsWith('insert into automation_enrollments')) return { rows: [{ id: 'enr-1' }], rowCount: 1 };
      if (t.includes('select id, step_key from automation_steps where workflow_id')) return { rows: [{ id: 'step-e1', step_key: 'e1' }], rowCount: 1 };
      if (t.includes('from automation_step_runs') && t.includes("status in ('sent'")) return { rows: [], rowCount: 0 };
      if (t.includes('from guardians g')) return { rows: [{ email: 'primary@example.test', phone: null, secondary_email: 'second@example.test' }], rowCount: 1 };
      if (t.includes('from message_suppressions')) return { rows: [], rowCount: 0 };
      if (t.includes('select family_id from members')) return { rows: [{ family_id: 'fam-1' }], rowCount: 1 };
      if (t.startsWith('insert into automation_step_runs')) { if (!t.includes("'dry_run', $3")) saved.push(JSON.parse(String(params[3]))); return { rows: [], rowCount: 0 }; }
      if (t.startsWith('update automation_enrollments set context')) return { rows: [], rowCount: 0 };
      if (/payment_splits|payer_payment_methods/.test(t)) return { rows: [], rowCount: 0 };
      throw new Error('unexpected query: ' + t.slice(0, 80));
    };
    const s = senders();
    const input: AutomationInput = { trigger: 'membership_start', locationId: 'waunakee', familyId: 'fam-1', memberId: 'mem-1' };
    const res = await fireAutomation({ query } as never, input, { env: { AUTOMATION_DELIVERY_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <hello@example.test>' }, emailSender: s.emailSender });
    assert.equal(res.sent, true);
    assert.equal(s.emails.length, 2, 'the same two emails go out either way');
    return saved[0];
  };
  assert.equal((await run(false)).to, undefined);
  assert.equal(String((await run(true)).to).split(', ').sort().join(' '), 'primary@example.test second@example.test');
});

test('287 and its undo can each run twice, and the undo leaves every other switch', async () => {
  const up = await readFile(`${migrationsDir}/287_message_recipient_log.sql`, 'utf8');
  const down = await readFile(`${migrationsDir}/undo/287_message_recipient_log.sql`, 'utf8');
  const state = async () => ({
    flags: (await pool.query(`select key from crm_feature_flags order by key`)).rows.map(row => row.key).filter((key: string) => key !== 'message_recipient_log'),
    has: (await pool.query(`select 1 from information_schema.columns where table_name = 'transactional_messages' and column_name = 'sent_to'`)).rowCount,
    flag: (await pool.query(`select 1 from crm_feature_flags where key = 'message_recipient_log'`)).rowCount,
  });
  const before = await state();
  await pool.query(up); await pool.query(up);
  assert.deepEqual(await state(), before);
  await pool.query(down); await pool.query(down);
  assert.deepEqual(await state(), { flags: before.flags, has: 0, flag: 0 });
  // With the column gone the page and a receipt still work.
  assert.ok((await history()).length > 0);
  const s = senders();
  assert.equal((await sendReceipt({ env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender, store: dbTransactionalStore(pool) }, { payer: { emails: ['lee.stone@example.test'] }, charge: receipt('txn_undone') })).status, 'sent');
  await pool.query(up);
  assert.deepEqual(await state(), before);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'message_recipient_log'`)).rows[0].enabled, false, 'it comes back off');
});
