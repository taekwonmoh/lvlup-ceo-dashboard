/**
 * Incoming texts and emails that were filed under nobody.
 *
 * The matching gaps: a lead who writes by email, a lead who writes to one school, a number on file with an
 * extension, a number on a second contact, a number two families share, and a text that does not say which
 * service it came in on. Then the Not matched list, and the save that attaches a sender to a student or a lead
 * (behind the message_attach switch). Real Postgres, invented people. Nothing is sent from this file.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { handleComms } from '../src/comms-routes.ts';
import { handleConversations, isConversationPath } from '../src/conversations.ts';
import { matchSender, recordInbound } from '../src/inbound-match.ts';
import { leadMessages } from '../src/lead-messages.ts';
import { migrate, migrationsDir } from '../src/migrate.ts';
import type { Sql } from '../src/query.ts';
import { brandForNumber } from '../src/school-senders.ts';
import { handleTwilioInbound } from '../src/sms-inbound.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_msgb_match';
let pool: pg.Pool;
const ids: Record<string, string> = {};
let n = 0;

const actor = (role: 'admin' | 'staff', locationIds: string[]): Actor => ({ role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 });
const OWNER = actor('admin', []);
const DESK = actor('staff', ['waunakee']);
const VERONA = actor('staff', ['verona']);
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const incoming = (channel: 'sms' | 'email', from: string, body: string, schools: string[]) => recordInbound(pool, { channel, from, body, providerMessageId: 'msg-' + (n += 1), schools });
const stored = async (from: string) => (await pool.query(`select id, location_id, member_id, lead_id, contact_name, contact_relation, body from inbound_messages where lower(from_address) = lower($1) order by received_at, id`, [from])).rows;
const history = async (who: Actor, query: string) => ((await handleComms({
  method: 'GET', parts: ['v1', 'messages', 'history'], search: new URLSearchParams(query), actor: who, body: {}, pool: pool as any, env: {} as NodeJS.ProcessEnv,
}))!.body as { items: Record<string, any>[] }).items;
async function talk(method: string, path: string, who: Actor, body: Record<string, unknown> = {}) {
  const parts = ('v1/messages/conversations' + path).split('/').filter(Boolean);
  assert.ok(isConversationPath(method, parts), path);
  try {
    const res = await handleConversations({ method, parts, search: new URLSearchParams(), actor: who, body, env: {}, pool: pool as unknown as Sql });
    return { status: res.status, body: res.body as Record<string, any> };
  } catch (err) {
    const e = err as { status?: number; code?: string };
    if (!e.status) throw err;
    return { status: e.status, body: { code: e.code } as Record<string, any> };
  }
}

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  const family = async (name: string) => (await pool.query(`insert into families (display_name) values ($1) returning id`, [name])).rows[0].id as string;
  const student = async (key: string, fam: string, school: string, first: string, last: string, status = 'active') => {
    ids[key] = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, $2, $3, $4, $5::member_status) returning id`, [fam, school, first, last, status])).rows[0].id;
  };
  const parent = async (fam: string, first: string, last: string, phone: string | null, extra: Record<string, string> = {}) => {
    const id = (await pool.query(`insert into guardians (email, first_name, last_name, phone, phone_2) values ($1, $2, $3, $4, $5) returning id`, [extra.email || `${first}.${last}@example.test`.toLowerCase(), first, last, phone, extra.phone2 || null])).rows[0].id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [fam, id]);
  };
  const birch = await family('Birch family');
  await student('ivy', birch, 'waunakee', 'Ivy', 'Birch');
  await parent(birch, 'Dana', 'Birch', '608-555-0181 ext 4', { phone2: '(608) 555-0182' });
  await pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, relationship, phone) values ($1, $2, 'other', 'Gale', 'Birch', 'Grandparent', '608.555.0183')`, [birch, ids.ivy]);
  // Two families share one number: one student trains, the other left.
  const elm = await family('Elm family');
  await student('gone', elm, 'waunakee', 'Otto', 'Elm', 'cancelled');
  await parent(elm, 'Remy', 'Elm', '6085550184');
  const fir = await family('Fir family');
  await student('here', fir, 'waunakee', 'Wren', 'Fir');
  await parent(fir, 'Remy', 'Fir', '+1 608 555 0184');
  const ash = await family('Ash family');
  await student('farKid', ash, 'verona', 'Lark', 'Ash');
  await parent(ash, 'Jo', 'Ash', '6085550185');
  const lead = async (key: string, school: string, guardian: string, child: string, phone: string | null, email: string | null) => {
    ids[key] = (await pool.query(`insert into leads (location_id, guardian_name, child_name, phone, email, pipeline_status) values ($1, $2, $3, $4, $5, 'new') returning id`, [school, guardian, child, phone, email])).rows[0].id;
  };
  await lead('lead', 'waunakee', 'Robin Lee', 'Sky Lee', '608-555-0186', 'robin.lee@example.test');
  await lead('farLead', 'verona', 'Pat Moss', 'Kit Moss', '608-555-0187', 'pat.moss@example.test');
});

after(async () => { await pool?.end(); });

test('a lead who writes by email, or to one school, is named as a lead', async () => {
  const LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
  // An email is addressed to one school. Before, only a text to a brand's number looked for a lead.
  assert.deepEqual(await matchSender(pool, 'email', 'Robin.Lee@example.test', ['waunakee']), { memberId: null, name: 'Robin Lee', relation: 'Lead', leadId: ids.lead, locationId: 'waunakee' });
  assert.deepEqual(await matchSender(pool, 'sms', '+16085550186', ['waunakee']), { memberId: null, name: 'Robin Lee', relation: 'Lead', leadId: ids.lead, locationId: 'waunakee' });
  // A text to the brand's number already found them, and still does.
  assert.deepEqual(await matchSender(pool, 'sms', '+16085550186', LVLUP), { memberId: null, name: 'Robin Lee', relation: 'Lead', leadId: ids.lead, locationId: 'waunakee' });
  // An email with no school yet takes the lead's school.
  assert.deepEqual(await matchSender(pool, 'email', 'pat.moss@example.test', []), { memberId: null, name: 'Pat Moss', relation: 'Lead', leadId: ids.farLead, locationId: 'verona' });
  // A lead at another school is not named at this one.
  assert.deepEqual(await matchSender(pool, 'email', 'pat.moss@example.test', ['waunakee']), { memberId: null, name: null, relation: null, leadId: null, locationId: 'waunakee' });
  // The name is kept on the message. The link to the lead is kept only while message_leads is on.
  await incoming('email', 'robin.lee@example.test', 'Is the trial still on?', ['waunakee']);
  await flag('message_leads', true);
  await incoming('email', 'robin.lee@example.test', 'Thank you.', ['waunakee']);
  await flag('message_leads', false);
  assert.deepEqual((await stored('robin.lee@example.test')).map(row => [row.contact_name, row.contact_relation, row.lead_id]), [['Robin Lee', 'Lead', null], ['Robin Lee', 'Lead', ids.lead]]);
});

test('a number is matched with an extension, on a second line, and on a second contact', async () => {
  const LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
  const named = async (from: string) => { const m = await matchSender(pool, 'sms', from, LVLUP); return [m.memberId, m.name, m.relation, m.locationId]; };
  assert.deepEqual(await named('+16085550181'), [ids.ivy, 'Dana Birch', 'Parent', 'waunakee'], 'on file as "608-555-0181 ext 4"');
  assert.deepEqual(await named('+16085550182'), [ids.ivy, 'Dana Birch', 'Parent', 'waunakee'], 'the second number of a parent');
  assert.deepEqual(await named('+16085550183'), [ids.ivy, 'Gale Birch', 'Grandparent', 'waunakee'], 'a second contact of the family');
  // The extension is not a number of its own, and a wrong number matches nobody.
  assert.deepEqual(await named('+16085550188'), [null, null, null, null]);
});

test('a number two families share goes to the student who trains, and a family of another school keeps its school', async () => {
  const LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
  const shared = await matchSender(pool, 'sms', '+16085550184', LVLUP);
  assert.deepEqual([shared.memberId, shared.name, shared.locationId], [ids.here, 'Remy Fir', 'waunakee']);
  const far = await matchSender(pool, 'sms', '+16085550185', LVLUP);
  assert.deepEqual([far.memberId, far.locationId], [ids.farKid, 'verona']);
});

test('a text that does not name its service is filed by the number it was sent to', async () => {
  const env = { TWILIO_AUTH_TOKEN: 'test-token', TWILIO_MESSAGING_SERVICE_LVLUP: 'MGlvlup', TWILIO_MESSAGING_SERVICE_GONINJA: 'MGninja', TWILIO_FROM_LVLUP: '+16085550190', TWILIO_FROM_GONINJA: '(608) 555-0191' };
  assert.equal(brandForNumber(env, '+16085550190'), 'lvlup');
  assert.equal(brandForNumber(env, '6085550191'), 'goninja');
  assert.equal(brandForNumber(env, '+16085550192'), null, 'not one of ours');
  assert.equal(brandForNumber({ TWILIO_FROM_LVLUP: '+16085550190', TWILIO_FROM_GONINJA: '+16085550190' }, '+16085550190'), null, 'both brands on one number says nothing');
  assert.equal(brandForNumber({}, '+16085550190'), null);
  const text = async (params: Record<string, string>) => {
    const url = 'https://api.example.test/v1/webhooks/twilio-inbound';
    const signature = createHmac('sha1', env.TWILIO_AUTH_TOKEN).update(url + Object.keys(params).sort().map(key => key + params[key]).join('')).digest('base64');
    return handleTwilioInbound({ method: 'POST', parts: ['v1', 'webhooks', 'twilio-inbound'], rawBody: new URLSearchParams(params).toString(), requestUrl: url, signature, env, pool });
  };
  // A stranger, no service named: with the number we still know the brand, so staff are told which number it was.
  assert.equal((await text({ From: '+16085550193', Body: 'How much is a class?', MessageSid: 'SMa1', To: '+16085550190' }))?.status, 200);
  assert.match((await stored('+16085550193'))[0].body, /\[Sent to the LVLUP number\.\]$/);
  // And a text that names the school is filed there.
  assert.equal((await text({ From: '+16085550194', Body: 'Hi! I have a question about LVLUP Verona.', MessageSid: 'SMa2', To: '+16085550190' }))?.status, 200);
  assert.equal((await stored('+16085550194'))[0].location_id, 'verona');
  // Neither the service nor the number is ours: it is kept, with no school and no note, as before.
  assert.equal((await text({ From: '+16085550195', Body: 'Hello?', MessageSid: 'SMa3', To: '+16085550192' }))?.status, 200);
  assert.deepEqual((await stored('+16085550195')).map(row => [row.location_id, row.body]), [[null, 'Hello?']]);
});

test('Not matched lists what came in with nobody on file, or with no school yet', async () => {
  await incoming('sms', '+16085550196', 'Do you have a class tonight?', ['waunakee']);
  await incoming('sms', '+16085550181', 'Ivy is sick today.', ['waunakee']);
  const all = await history(OWNER, 'direction=received&limit=200');
  const loose = await history(OWNER, 'direction=received&unmatched=1&limit=200');
  assert.ok(all.length > loose.length);
  assert.ok(loose.every(it => it.unmatched === true && it.direction === 'received'));
  // Three strangers with no school or a school they named, and one at the school they wrote to.
  assert.deepEqual(loose.map(it => it.from).sort(), ['+16085550193', '+16085550194', '+16085550195', '+16085550196']);
  assert.ok(all.filter(it => !it.unmatched).some(it => it.party === 'Dana Birch'));
  assert.ok(all.filter(it => !it.unmatched).some(it => it.party === 'Robin Lee'), 'a lead is matched');
  // A school login sees the stranger at its school. A message with no school stays with the owners.
  assert.deepEqual((await history(DESK, 'direction=received&unmatched=1&limit=200')).map(it => it.from), ['+16085550196']);
  assert.deepEqual((await history(VERONA, 'direction=received&unmatched=1&limit=200')).map(it => it.from), ['+16085550194']);
  // Sent rows are never in this list.
  assert.deepEqual(await history(OWNER, 'direction=sent&unmatched=1&limit=200'), []);
});

test('attaching is refused while the switch is off', async () => {
  const [row] = await stored('+16085550196');
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'message_attach'`)).rows[0].enabled, false, 'the switch starts off');
  assert.equal((await talk('POST', `/in_${row.id}/person`, DESK, { memberId: ids.here })).status, 404);
  assert.equal((await stored('+16085550196'))[0].member_id, null);
});

test('with the switch on, staff attach a stranger to a student, and the conversation is theirs from then on', async () => {
  await flag('message_attach', true);
  await incoming('sms', '+16085550196', 'It is for Wren.', ['waunakee']);
  const [row] = await stored('+16085550196');
  const id = `in_${row.id}`;
  assert.deepEqual((await talk('POST', `/${id}/person`, DESK, {})).body.code, 'bad_person');
  assert.deepEqual((await talk('POST', `/${id}/person`, DESK, { memberId: ids.here, leadId: ids.lead })).body.code, 'bad_person');
  assert.equal((await talk('POST', `/${id}/person`, DESK, { memberId: ids.farKid })).status, 404, 'a student this login cannot open');
  assert.equal((await talk('POST', `/${id}/person`, OWNER, { memberId: ids.farKid })).body.code, 'other_school');
  assert.equal((await talk('POST', `/${id}/person`, VERONA, { memberId: ids.farKid })).status, 404, 'a conversation this login cannot read');
  const done = await talk('POST', `/${id}/person`, DESK, { memberId: ids.here });
  assert.deepEqual([done.status, done.body], [200, { attached: 2, memberId: ids.here, locationId: 'waunakee' }]);
  assert.deepEqual((await stored('+16085550196')).map(r => [r.member_id, r.location_id]), [[ids.here, 'waunakee'], [ids.here, 'waunakee']]);
  const open = await talk('GET', `/${id}`, DESK);
  assert.deepEqual([open.body.conversation.memberId, open.body.conversation.student, open.body.conversation.relation], [ids.here, 'Wren Fir', 'Contact']);
  assert.equal((await history(DESK, 'direction=received&unmatched=1')).length, 0);
  assert.equal((await talk('POST', `/${id}/person`, DESK, { memberId: ids.ivy })).body.code, 'has_person', 'it is not moved to somebody else');
  const log = (await pool.query(`select actor_email, action from audit_log where action like 'conversation_%'`)).rows;
  assert.deepEqual(log, [{ actor_email: 'staff@example.test', action: 'conversation_member' }]);
  // Somebody we already know is left alone.
  const [known] = await stored('+16085550181');
  assert.equal((await talk('POST', `/in_${known.id}/person`, DESK, { memberId: ids.here })).body.code, 'has_person');
  assert.equal((await stored('+16085550181'))[0].member_id, ids.ivy);
});

test('a message with no school takes the school of the lead it is attached to, unless it came in on the other number', async () => {
  // Two texts from a stranger to the LVLUP number, and one to the Go Ninja number. None names a school.
  await incoming('sms', '+16085550197', 'Hello, is this the school?', ['waunakee', 'eastmad', 'verona', 'deforest']);
  await incoming('sms', '+16085550197', 'We came by last week.', ['waunakee', 'eastmad', 'verona', 'deforest']);
  await incoming('sms', '+16085550197', 'Also about the ninja party.', ['goninjaW', 'goninjaV']);
  const rows = await stored('+16085550197');
  assert.deepEqual(rows.map(row => row.location_id), [null, null, null]);
  assert.equal((await talk('POST', `/in_${rows[0].id}/person`, DESK, { leadId: ids.lead })).status, 404, 'only a login with every school reads a message with no school');
  const done = await talk('POST', `/in_${rows[0].id}/person`, OWNER, { leadId: ids.lead });
  assert.deepEqual([done.status, done.body], [200, { attached: 3, leadId: ids.lead, locationId: 'waunakee' }]);
  const after = await stored('+16085550197');
  assert.deepEqual(after.map(row => [row.lead_id, row.contact_name, row.contact_relation, row.location_id]), [
    [ids.lead, 'Robin Lee', 'Lead', 'waunakee'], [ids.lead, 'Robin Lee', 'Lead', 'waunakee'], [ids.lead, 'Robin Lee', 'Lead', null],
  ]);
  // The lead profile reads them by lead. Only the school that has them shows them.
  await flag('message_leads', true);
  const mine = await leadMessages(pool, ids.lead);
  assert.ok(mine.filter(msg => msg.direction === 'received' && msg.address === '+16085550197').length >= 2);
  await flag('message_leads', false);
  // A lead who became a student is found as that student, not as a lead.
  await pool.query(`update leads set converted_member_id = $1 where id = $2`, [ids.farKid, ids.farLead]);
  await incoming('sms', '+16085550198', 'Verona please.', ['verona']);
  const [v] = await stored('+16085550198');
  assert.equal((await talk('POST', `/in_${v.id}/person`, OWNER, { leadId: ids.farLead })).status, 404);
  await pool.query(`update leads set converted_member_id = null where id = $1`, [ids.farLead]);
});

test('a lead that was merged into another one is skipped, and the lead that was kept is found', async () => {
  const LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
  const make = async (guardian: string, child: string, phone: string, email: string, daysAgo: number) => String((await pool.query(
    `insert into leads (location_id, guardian_name, child_name, phone, email, pipeline_status, created_at) values ('waunakee', $1, $2, $3, $4, 'new', now() - make_interval(days => $5)) returning id`,
    [guardian, child, phone, email, daysAgo])).rows[0].id);
  // Two leads for one family, the same phone and email. The newer one was merged into the older one.
  const kept = await make('Toni Reed', 'Ari Reed', '608-555-0171', 'toni.reed@example.test', 9);
  const away = await make('Toni Reed', 'Ari Reed', '(608) 555-0171', 'toni.reed@example.test', 1);
  const who = async (channel: 'sms' | 'email', from: string) => { const m = await matchSender(pool, channel, from, LVLUP); return [m.leadId, m.name, m.relation, m.locationId]; };
  // Before the merge the newest lead is the one named.
  assert.deepEqual(await who('sms', '+16085550171'), [away, 'Toni Reed', 'Lead', 'waunakee']);
  await pool.query(`update leads set merged_into_id = $2, merged_at = now(), merged_by = 'owner@example.test', pipeline_status = 'lost', status = 'cold' where id = $1`, [away, kept]);
  assert.deepEqual(await who('sms', '+16085550171'), [kept, 'Toni Reed', 'Lead', 'waunakee']);
  assert.deepEqual(await who('email', 'toni.reed@example.test'), [kept, 'Toni Reed', 'Lead', 'waunakee']);
  // The message is kept with the lead that was kept, never with the one that went away.
  await flag('message_leads', true);
  await incoming('sms', '+16085550171', 'Can we come Thursday?', LVLUP);
  await flag('message_leads', false);
  assert.deepEqual((await stored('+16085550171')).map(row => [row.lead_id, row.contact_name, row.contact_relation, row.location_id]), [[kept, 'Toni Reed', 'Lead', 'waunakee']]);
  // A lead that went away with a number the kept lead does not have is not named. Nobody opens that lead any more.
  const lone = await make('Uri Stone', 'Bo Stone', '608-555-0172', 'uri.stone@example.test', 2);
  await pool.query(`update leads set merged_into_id = $2, merged_at = now(), merged_by = 'owner@example.test', pipeline_status = 'lost', status = 'cold' where id = $1`, [lone, kept]);
  assert.deepEqual(await who('sms', '+16085550172'), [null, null, null, null]);
  assert.deepEqual(await who('email', 'uri.stone@example.test'), [null, null, null, null]);
});

test('288 and its undo can each run twice, and the undo leaves what was attached', async () => {
  const up = await readFile(`${migrationsDir}/288_message_attach.sql`, 'utf8');
  const down = await readFile(`${migrationsDir}/undo/288_message_attach.sql`, 'utf8');
  const others = async () => (await pool.query(`select key from crm_feature_flags where key <> 'message_attach' order by key`)).rows.map(row => row.key);
  const before = await others();
  await pool.query(up); await pool.query(up);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'message_attach'`)).rows[0].enabled, true, 'running it again does not turn it off');
  await pool.query(down); await pool.query(down);
  assert.equal((await pool.query(`select 1 from crm_feature_flags where key = 'message_attach'`)).rowCount, 0);
  assert.deepEqual(await others(), before);
  assert.equal((await stored('+16085550196'))[0].member_id, ids.here);
  const [row] = await stored('+16085550195');
  assert.equal((await talk('POST', `/in_${row.id}/person`, OWNER, { memberId: ids.here })).status, 404, 'with the switch gone the save is refused');
  await pool.query(up);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'message_attach'`)).rows[0].enabled, false, 'it comes back off');
});
