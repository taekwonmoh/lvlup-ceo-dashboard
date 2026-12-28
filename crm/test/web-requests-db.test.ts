/** Requests from goninja.net and lvlupma.com, through the Worker. Real Postgres, invented people, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { askStamp, handleGnAsk, TEXT_WORDS } from '../src/gn-ask.ts';
import { listPipeline } from '../src/members-pipeline.ts';
import { handleWebRequests } from '../src/web-requests.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { closeGn, coach, day, front, lvlup, openGn, owner, pool, verona } from './gn-desk.ts';

/** A test card number, put together here so that no file holds one. */
const SPACED = ('4' + '1'.repeat(15)).replace(/(\d{4})(?=\d)/g, '$1 ');
const SECRET = 'only-for-tests-only-for-tests-only-for-tests';
const env = { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '0', FIREBASE_PROJECT_ID: 'test', CRM_TOKEN_SECRET: 'token-secret-for-tests-0123456789' } as unknown as CrmWorkerEnv;
const ASK = '/v1/public/go-ninja/ask', NAME = '/v1/public/website/name', SITE = 'https://goninja.net';

type Reply = { status: number; body: any; headers: Headers };
let ip = 0;
async function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, over: Record<string, string> = {}): Promise<Reply> {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': `203.0.113.${(ip % 200) + 1}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { ...env, ...over }, undefined, { pool });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}
let n = 0;
const key = () => `ask-press-${String(++n).padStart(8, '0')}`;
const stamp = () => askStamp(env as any, new Date(Date.now() - 60_000));
const form = (over: Record<string, unknown> = {}) => ({
  key: key(), form: stamp(), website: '', locationId: 'goninjaW', kind: 'camp', about: 'June 14 to 18', name: 'Jordan Sample', phone: '608-555-0123', email: 'Jordan@Example.test', childAge: '8', message: 'Is there a bus?', texts: false, ...over,
});
const ask = (over: Record<string, unknown> = {}, headers: Record<string, string> = {}) => { ip += 1; return send('POST', ASK, form(over), { origin: SITE, ...headers }); };
const code = (reply: Reply) => [reply.status, reply.body?.error?.code, reply.body?.field];
const leads = async () => (await pool.query(`select * from leads order by created_at, id`)).rows;
const requests = async () => (await pool.query(`select *, group_on::text as group_on from web_requests order by created_at, id`)).rows;
const turn = (name: string, on = true) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [name, on]);
const staff = async (who: typeof owner, method: string, path: string): Promise<{ status: number; body: any }> => {
  const url = new URL('http://x/v1/web-requests' + path);
  try { return await handleWebRequests({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: who, pool: pool as any }); } catch (err: any) { return { status: err.status, body: { error: { code: err.code } } }; }
};
const pipeline = async (who: typeof owner, more = {}) => (await listPipeline(pool as any, who, { status: 'leads', ...more })).body as any;

before(async () => {
  await openGn('crm_web_requests');
  await pool.query(`insert into web_doors (name, secret_sha256) values ('lvlupma.com', $1)`, [createHash('sha256').update(SECRET).digest('hex')]);
});
after(closeGn);
beforeEach(async () => {
  for (const table of ['web_requests', 'lead_ad_attribution', 'leads', 'public_rate_events']) await pool.query(`delete from ${table}`);
  await turn('goninja_ask'); await turn('website_names');
});

// --- the Ask form ------------------------------------------------------------------------------------

test('every switch starts off, and off means nothing is saved', async () => {
  const sql = readFileSync(new URL('../migrations/262_web_requests.sql', import.meta.url), 'utf8');
  for (const name of ['goninja_ask', 'website_names', 'order_sources', 'party_unfinished', 'party_news']) assert.match(sql, new RegExp(`\\('${name}', false,`));
  await turn('goninja_ask', false);
  assert.deepEqual((await send('GET', `${ASK}/form`, undefined, { origin: SITE })).body, { on: false });
  const off = await ask();
  assert.deepEqual(code(off), [409, 'off', undefined]);
  assert.equal(off.body.ok, false);
  assert.match(off.body.error.message, /Nothing was sent\. Text \(608\) 200-5253, call \(608\) 602-4300, or email contact@letsgoninja\.com\./);
  assert.deepEqual([(await leads()).length, (await requests()).length], [0, 0]);
  // Without the secret of the form stamp there is no form.
  await turn('goninja_ask');
  assert.deepEqual((await send('GET', `${ASK}/form`, undefined, { origin: SITE }, { CRM_TOKEN_SECRET: '' })).body, { on: false });
});

test('the page gets the form, and Send makes one lead, one request, and one call', async () => {
  const page = await send('GET', `${ASK}/form`, undefined, { origin: SITE });
  assert.deepEqual([page.status, page.body.on, page.body.textWords, page.headers.get('access-control-allow-origin')], [200, true, TEXT_WORDS, SITE]);
  assert.equal((await send('OPTIONS', ASK, undefined, { origin: SITE, 'access-control-request-method': 'POST' })).headers.get('access-control-allow-origin'), SITE);
  const sent = await ask({ utm: { utm_source: 'facebook', utm_campaign: 'camp', fbclid: 'abc', nope: 'x' } });
  assert.deepEqual([sent.status, sent.body, sent.headers.get('access-control-allow-origin')], [200, { ok: true }, SITE]);
  const [lead, ...more] = await leads(), [row] = await requests();
  assert.equal(more.length, 0);
  assert.deepEqual([lead.location_id, lead.source, lead.guardian_name, lead.phone, lead.email, lead.child_name, lead.child_age, lead.pipeline_status, lead.text_consent_at, lead.text_consent_words],
    ['goninjaW', 'goninja.net', 'Jordan Sample', '(608) 555-0123', 'jordan@example.test', null, '8', 'new', null, null]);
  assert.deepEqual(lead.utm, { utm_source: 'facebook', utm_campaign: 'camp', fbclid: 'abc' });
  assert.match(lead.note, /^\w{3} \d+: Asked on goninja\.net$/); // what they wrote is in the request
  assert.deepEqual([row.lead_id, row.about, row.message, row.texts, row.needs_call, row.handled_at], [lead.id, 'Camp: June 14 to 18', 'Is there a bus?', false, true, null]);
  assert.equal((await pool.query(`select 1 from message_outbox`).catch(() => ({ rowCount: 0 }))).rowCount, 0);
});

test('only goninja.net can send it, and only for the two Go Ninja locations', async () => {
  for (const origin of ['https://lvlupma.com', 'https://goninja.net.example.com', 'http://goninja.net', 'null', '']) assert.deepEqual(code(await ask({}, { origin })), [403, 'wrong_site', undefined], origin);
  assert.equal((await ask({}, { origin: 'http://localhost:8080' })).status, 200);
  for (const locationId of ['waunakee', 'verona', 'eastmad', 'goninja', '', null, ['goninjaW', 'x']]) assert.deepEqual(code(await ask({ locationId })), [400, 'bad_location', 'locationId'], String(locationId));
  for (const [method, path] of [['GET', ASK], ['POST', `${ASK}/form`], ['POST', '/v1/public/go-ninja/x'], ['DELETE', ASK]]) assert.equal((await send(method, path, method === 'GET' ? undefined : {}, { origin: SITE })).status, 404, path);
  assert.equal((await leads()).length, 1);
});

test('each box is checked, and the answer says which one', async () => {
  for (const [over, why, field] of [
    [{ name: '' }, 'bad_name', 'name'], [{ name: 'call 608-555-0123' }, 'bad_name', 'name'], [{ phone: '' }, 'bad_phone', 'phone'], [{ phone: '555-0123' }, 'bad_phone', 'phone'], [{ email: '' }, 'bad_email', 'email'], [{ email: 'jordan@' }, 'bad_email', 'email'],
    [{ email: `${'a'.repeat(170)}@example.test` }, 'bad_email', 'email'], [{ childAge: '40' }, 'bad_childAge', 'childAge'], [{ childAge: 'eight' }, 'bad_childAge', 'childAge'], [{ message: 'x'.repeat(301) }, 'too_long', 'message'],
    [{ kind: 'group', groupSize: '0' }, 'bad_groupSize', 'groupSize'], [{ kind: 'group', groupDate: day(-1) }, 'bad_groupDate', 'groupDate'], [{ kind: 'group', groupDate: '2027-02-30' }, 'bad_groupDate', 'groupDate'],
    [{ key: 'short' }, 'bad_key', undefined], [{ message: 'my card is ' + SPACED }, 'card_not_allowed', undefined],
  ] as const) assert.deepEqual(code(await ask(over)), [400, why, field], JSON.stringify(over).slice(0, 80));
  assert.equal((await leads()).length, 0);
  // What nobody has to fill in. A group has a size and a date and no child's age.
  assert.equal((await ask({ childAge: '', message: '', about: '', kind: 'whatever' })).status, 200);
  assert.equal((await ask({ kind: 'group', about: 'Scouts', groupSize: 24, groupDate: day(30), childAge: '9', phone: '608-555-0155', email: 'pat@example.test' })).status, 200);
  const [plain, group] = await requests();
  assert.deepEqual([plain.about, plain.message, plain.child_age], ['Go Ninja', null, null]);
  assert.deepEqual([group.about, group.group_size, group.group_on, group.child_age], ['Group event: Scouts', 24, day(30), null]);
});

test('the hidden box, an old page, and a script that sends at once save nothing', async () => {
  assert.deepEqual((await ask({ website: 'https://spam.example' })).body, { ok: true });
  for (const at of [new Date(), new Date(Date.now() - 13 * 3_600_000), new Date(Date.now() + 60_000)]) assert.deepEqual(code(await ask({ form: askStamp(env as any, at) })), [400, 'press_again', undefined]);
  for (const bad of ['', null, 'x', `${Date.now() - 60_000}.made-up`, stamp() + '.x']) assert.deepEqual(code(await ask({ form: bad })), [400, 'press_again', undefined]);
  assert.deepEqual([(await leads()).length, (await requests()).length], [0, 0]);
});

test('a double press is one lead, also when both arrive at once and when the limit is reached', async () => {
  const one = form();
  const both = await Promise.all([1, 2, 3].map(() => send('POST', ASK, one, { origin: SITE })));
  assert.deepEqual(both.map(row => [row.status, row.body]), Array(3).fill([200, { ok: true }]));
  assert.deepEqual([(await leads()).length, (await requests()).length], [1, 1]);
  await pool.query(`insert into public_rate_events (bucket_key) select b.bucket_key from public_rate_events b cross join generate_series(1, 20)`);
  assert.deepEqual((await send('POST', ASK, one, { origin: SITE })).body, { ok: true });
});

test('the same phone or email within 30 days is a note on the open lead, and nothing on it is written over', async () => {
  await ask({ message: 'First question' });
  await ask({ email: 'other@example.test', message: 'Second question', name: 'Somebody Else' });
  await ask({ phone: '608-555-0199', message: 'Third question' });
  let rows = await leads();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].phone, rows[0].email, rows[0].guardian_name], ['(608) 555-0123', 'jordan@example.test', 'Jordan Sample']);
  assert.match(rows[0].note, /^\w{3} \d+: Asked on goninja\.net$/, 'one line for a day');
  assert.deepEqual((await requests()).map(row => row.message), ['First question', 'Second question', 'Third question']);
  assert.deepEqual((await requests()).map(row => [row.lead_id, row.email]), [[rows[0].id, 'jordan@example.test'], [rows[0].id, 'other@example.test'], [rows[0].id, 'jordan@example.test']]);
  // Another location, a lead that is closed, and one from long ago are new leads.
  await ask({ locationId: 'goninjaV' });
  await pool.query(`update leads set pipeline_status = 'lost' where location_id = 'goninjaW'`);
  await ask({ message: 'Back again' });
  assert.deepEqual((await leads()).map(row => row.location_id).sort(), ['goninjaV', 'goninjaW', 'goninjaW']);
  await pool.query(`update leads set created_at = now() - interval '31 days'`);
  await pool.query(`update web_requests set created_at = now() - interval '31 days'`);
  await pool.query(`delete from public_rate_events`);
  await ask({ message: 'Much later' });
  rows = await leads();
  assert.equal(rows.length, 4);
});

test('a note of the staff is never cut, whatever a website sends', async () => {
  const known = async (note: string) => {
    for (const table of ['web_requests', 'leads', 'public_rate_events']) await pool.query(`delete from ${table}`);
    await pool.query(`insert into leads (location_id, guardian_name, phone, email, source, note, pipeline_status) values ('goninjaW', 'Jordan Sample', '(608) 555-0123', 'jordan@example.test', 'website', $1, 'new')`, [note]);
    for (const letter of ['a', 'b', 'c']) assert.equal((await ask({ message: letter.repeat(300), about: letter.repeat(120) })).status, 200);
    assert.equal((await requests()).length, 3);
    return String((await leads())[0].note);
  };
  const own = 'STAFF NOTE: ' + 'Allergic to bees. '.repeat(30).trim();
  const note = await known(own);
  assert.ok(note.endsWith('\n' + own) && note.length < own.length + 60, note.slice(0, 80));
  // No room for the line: the note stays as it is.
  for (const long of ['x'.repeat(980), 'y'.repeat(1000)]) assert.equal(await known(long), long);
});

test('the ad saved on an older lead stays, and a lead without one gets the ad of the request', async () => {
  const ads = async () => (await pool.query(`select utm_source, utm_campaign, fbclid from lead_ad_attribution`)).rows;
  const id = (await pool.query(`insert into leads (location_id, guardian_name, phone, email, source, pipeline_status) values ('goninjaW', 'Jordan Sample', '(608) 555-0123', 'jordan@example.test', 'meta_ad', 'new') returning id`)).rows[0].id;
  await ask({ utm: { utm_source: 'spring', utm_campaign: 'first' } });
  assert.deepEqual(await ads(), [{ utm_source: 'spring', utm_campaign: 'first', fbclid: null }]);
  await pool.query(`update lead_ad_attribution set utm_source = 'facebook', utm_campaign = 'real-campaign' where lead_id = $1`, [id]);
  await ask({ utm: { utm_source: 'junk', utm_campaign: 'junk', fbclid: 'junk' } });
  assert.deepEqual(await ads(), [{ utm_source: 'facebook', utm_campaign: 'real-campaign', fbclid: null }]);
  assert.equal((await requests())[1].attr.utm_source, 'junk', 'the request has its own tags');
});

test('a tag cut in the middle of an emoji does not lose the request, and a body that is no form is a 400', async () => {
  const smile = '\u{1F600}';
  assert.equal((await ask({ utm: { utm_campaign: 'x'.repeat(199) + smile, utm_term: 'a\ud83d', utm_content: smile } })).status, 200);
  assert.deepEqual((await requests())[0].attr, { utm_campaign: 'x'.repeat(199), utm_term: 'a', utm_content: smile });
  assert.deepEqual((await leads())[0].utm, (await requests())[0].attr);
  assert.equal((await web({ message: 'x'.repeat(499) + smile, name: 'D'.repeat(119) + smile })).status, 200);
  assert.deepEqual([(await requests())[1].message, (await requests())[1].name], ['x'.repeat(499), 'D'.repeat(119)]);
  for (const body of [null, [], 'x', 5, true]) {
    assert.deepEqual(code(await send('POST', ASK, body, { origin: SITE })), [400, 'press_again', undefined], JSON.stringify(body));
    assert.deepEqual(code(await send('POST', NAME, body, { authorization: `Bearer ${SECRET}` })), [400, 'bad_key', undefined], JSON.stringify(body));
  }
});

test('the answer is the same for a new family and a known one', async () => {
  const fresh = await ask();
  const known = await ask();
  assert.deepEqual([fresh.status, fresh.body, [...fresh.headers.keys()]], [known.status, known.body, [...known.headers.keys()]]);
  assert.ok(!/lead|id|known/i.test(JSON.stringify(known.body)));
});

test('texts are OK only when the box is ticked, with the exact words, and only for the phone on the lead', async () => {
  await ask({ texts: 'true' });
  assert.equal((await leads())[0].text_consent_at, null);
  await ask({ texts: true, phone: '608-555-0177' }); // the same email, another phone
  assert.equal((await leads())[0].text_consent_at, null);
  assert.deepEqual((await requests()).map(row => [row.texts, row.consent_words]), [[false, null], [true, TEXT_WORDS]]);
  await ask({ texts: true });
  const [lead] = await leads();
  assert.ok(lead.text_consent_at instanceof Date);
  assert.equal(lead.text_consent_words, TEXT_WORDS);
});

test('limits: 6 in 10 minutes and 12 a day from one place, 4 a day for one phone', async () => {
  const from = (i: number, address = '198.51.100.7') => send('POST', ASK, form({ phone: `608-555-1${String(i).padStart(3, '0')}`, email: `f${i}@example.test` }), { origin: SITE, 'cf-connecting-ip': address });
  const first = await Promise.all(Array.from({ length: 9 }, (_, i) => from(i)));
  assert.deepEqual(first.map(row => row.status).sort(), [200, 200, 200, 200, 200, 200, 429, 429, 429]);
  const no = first.find(row => row.status === 429)!;
  assert.deepEqual([no.body.error.code, /Nothing was sent/.test(no.body.error.message)], ['busy', true]);
  await pool.query(`update public_rate_events set created_at = now() - interval '11 minutes'`);
  for (let i = 10; i < 16; i += 1) assert.equal((await from(i)).status, 200);
  await pool.query(`update public_rate_events set created_at = now() - interval '11 minutes'`);
  assert.equal((await from(20)).status, 429);
  // One IPv6 line has very many addresses.
  await pool.query(`delete from public_rate_events`);
  const six = [];
  for (let i = 30; i < 38; i += 1) six.push((await from(i, `2001:db8:1:2::${i}`)).status);
  assert.deepEqual(six, [200, 200, 200, 200, 200, 200, 429, 429]);
  await pool.query(`delete from public_rate_events`);
  const same = [];
  for (let i = 0; i < 5; i += 1) same.push((await ask({ phone: '1 (608) 555-0123', email: `e${i}@example.test` })).status);
  assert.deepEqual(same, [200, 200, 200, 200, 429]);
});

test('one email to the staff inbox of that location, and none to the family', async () => {
  const mails: any[] = [];
  const on = { ...env, EMAIL_DELIVERY_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '0', OUTBOUND_MODE: 'live' } as any;
  const press = (over: Record<string, unknown>, sender: any = async (mail: any) => { mails.push(mail); return { providerMessageId: 'm1' }; }) =>
    handleGnAsk({ method: 'POST', parts: ['v1', 'public', 'go-ninja', 'ask'], body: form(over), pool: pool as any, env: on, origin: SITE, clientIp: '192.0.2.1', emailSender: sender });
  const twice = key();
  for (const _ of [1, 2]) assert.deepEqual((await press({ key: twice, texts: true })).body, { ok: true });
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'contact@letsgoninja.com');
  assert.equal(mails[0].subject, 'Go Ninja Waunakee: Jordan Sample asked about Camp: June 14 to 18');
  for (const word of ['Phone: (608) 555-0123', 'Texts are OK: yes', 'Is there a bus?', 'Nothing was sent to the family.']) assert.ok(mails[0].text.includes(word), word);
  // The address staff saved in Settings.
  await pool.query(`insert into school_settings (location_id, section, saved) values ('goninjaV', 'memberships', '{"familyEmail":"verona@example.test"}') on conflict (location_id, section) do update set saved = excluded.saved`);
  await press({ locationId: 'goninjaV' });
  assert.equal(mails[1].to, 'verona@example.test');
  // The email fails: the family is still saved and told so. With delivery off nothing is tried.
  assert.deepEqual((await press({ email: 'c@example.test', phone: '608-555-0144' }, async () => { throw new Error('down'); })).body, { ok: true });
  await ask({ email: 'd@example.test', phone: '608-555-0145' });
  assert.deepEqual([mails.length, (await requests()).length], [2, 4]);
});

// --- names from lvlupma.com ---------------------------------------------------------------------------

const web = (over: Record<string, unknown> = {}, secret: string | null = SECRET) => send('POST', NAME, { key: key(), source: 'chat', school: 'east-madison', name: 'Dana Example', email: 'dana@example.test', phone: '', message: 'What time is class?', ...over }, secret === null ? {} : { authorization: `Bearer ${secret}` });

test('without the right secret the website door is shut, whatever the switch says', async () => {
  for (const secret of [null, '', 'wrong', SECRET.slice(0, -1), SECRET + 'x', createHash('sha256').update(SECRET).digest('hex')]) {
    for (const on of [true, false]) { await turn('website_names', on); assert.deepEqual(code(await web({}, secret)).slice(0, 2), [401, 'unauthorized'], String(secret)); }
  }
  await pool.query(`update web_doors set name = name where false`);
  const kept = (await pool.query(`delete from web_doors returning *`)).rows[0];
  await turn('website_names');
  assert.equal((await web()).status, 401);
  await pool.query(`insert into web_doors (name, secret_sha256) values ($1, $2)`, [kept.name, kept.secret_sha256]);
  await turn('website_names', false);
  assert.deepEqual(code(await web()).slice(0, 2), [409, 'off']);
  assert.equal((await leads()).length, 0);
});

test('a name with only an email is a lead; the chat and the backup form need a call, the guide does not', async () => {
  assert.deepEqual((await web()).body, { ok: true });
  assert.deepEqual((await web({ source: 'free-guide', school: 'Verona', name: 'Sam Example', email: '', phone: '+1 608 555 0166', program: 'tigers' })).body, { ok: true });
  assert.deepEqual((await web({ source: 'booking-backup', school: 'deforest', name: 'Lee Example', email: 'lee@example.test', phone: '608-555-0167', childName: 'Kai Example', childAge: '7', preferred: 'Tuesday 5 PM', maybe: true })).body, { ok: true });
  const rows = await leads();
  assert.deepEqual(rows.map(row => [row.location_id, row.source, row.email, row.phone, row.child_name, row.first_name]), [
    ['eastmad', 'chat', 'dana@example.test', null, null, null], ['verona', 'free-guide', null, '(608) 555-0166', null, null], ['deforest', 'booking-backup', 'lee@example.test', '(608) 555-0167', 'Kai Example', 'Kai']]);
  assert.deepEqual((await requests()).map(row => [row.source, row.needs_call, row.about]), [['chat', true, null], ['free-guide', false, 'tigers'], ['booking-backup', true, 'They may be booked already. Look first. Tuesday 5 PM']]);
  assert.deepEqual((await staff(owner, 'GET', '')).body.calls.map((row: any) => row.source), ['chat', 'booking-backup']);
});

test('the same person twice is one lead, and a wrong name is refused with the reason', async () => {
  const one = key();
  for (const over of [{ key: one }, { key: one }, { source: 'free-guide' }]) assert.equal((await web(over)).status, 200);
  assert.deepEqual([(await leads()).length, (await requests()).length], [1, 2]);
  for (const [over, why] of [[{ email: '', phone: '' }, 'no_contact'], [{ email: 'nope', phone: '12' }, 'no_contact'], [{ school: '' }, 'bad_school'], [{ school: 'Go Ninja Verona' }, 'bad_school'], [{ source: 'goninja.net' }, 'bad_source'], [{ key: '' }, 'bad_key'], [{ message: SPACED }, 'card_not_allowed']] as const) {
    assert.deepEqual(code(await web(over)).slice(0, 2), [400, why], why);
  }
  // A yes to texts counts only with the words the family saw.
  await web({ phone: '608-555-0188', email: 'new@example.test', texts: true });
  assert.equal((await leads())[1].text_consent_at, null);
  await web({ phone: '608-555-0188', email: 'new@example.test', texts: true, consentWords: 'I agree to texts.' });
  assert.equal((await leads())[1].text_consent_words, 'I agree to texts.');
});

// --- staff ------------------------------------------------------------------------------------------

test('staff see what was asked at their own locations only, and an instructor sees none of it', async () => {
  await ask({ texts: true });
  await ask({ locationId: 'goninjaV', phone: '608-555-0111', email: 'v@example.test' });
  await web();
  const calls = async (who: typeof owner, path = '') => { const { status, body } = await staff(who, 'GET', path); return status === 200 ? body.calls.map((row: any) => row.locationId).sort() : [status, body.error.code]; };
  assert.deepEqual(await calls(owner), ['eastmad', 'goninjaV', 'goninjaW']);
  assert.deepEqual(await calls(front), ['goninjaW']);
  assert.deepEqual(await calls(verona), ['goninjaV']);
  assert.deepEqual(await calls(lvlup), []);
  assert.deepEqual(await calls(lvlup, '?locationId=goninjaW'), [404, 'not_found']);
  assert.deepEqual(await calls(coach), [403, 'forbidden']);
  // `on` tells the page that somebody uses this, so it may say in words that the list did not load.
  assert.equal((await staff(lvlup, 'GET', '')).body.on, true);
  await turn('goninja_ask', false);
  assert.equal((await staff(lvlup, 'GET', '')).body.on, true);
  await turn('website_names', false);
  assert.equal((await staff(lvlup, 'GET', '')).body.on, false);
  // The Leads page.
  assert.equal((await pipeline(lvlup)).rows.length, 0);
  const [row] = (await pipeline(front)).rows;
  assert.deepEqual([row.sourceBadge, row.asks.length, row.asks[0].about, row.asks[0].message, row.asks[0].texts, row.asks[0].phone], ['goninja.net', 1, 'Camp: June 14 to 18', 'Is there a bus?', true, '(608) 555-0123']);
  assert.ok(!('asks' in (await pipeline(coach)).rows[0]));
  assert.equal((await pipeline(owner, { source: 'website' })).rows.length, 3);
  assert.equal((await pipeline(owner, { location: 'eastmad' })).rows[0].sourceBadge, 'Website chat');
  // A side of the switch is only a view: one brand, and never more than the login has.
  assert.deepEqual([...new Set(await calls(owner, '?locationId=all&side=goninja'))].every(id => /^goninja/.test(id as string)), true);
  assert.deepEqual([...new Set(await calls(owner, '?locationId=all&side=lvlup'))].some(id => /^goninja/.test(id as string)), false);
  assert.equal((await calls(owner, '?side=goninja')).length + (await calls(owner, '?side=lvlup')).length, (await calls(owner)).length);
  assert.deepEqual(await calls(owner, '?locationId=waunakee&side=goninja'), [400, 'bad_side']);
});

test('Called takes it off the list, a mistake puts it back, and nobody does it for another location', async () => {
  await ask();
  const [{ id }] = (await staff(front, 'GET', '')).body.calls;
  for (const who of [verona, lvlup]) assert.equal((await staff(who, 'POST', `/${id}/called`)).status, 404);
  assert.equal((await staff(coach, 'POST', `/${id}/called`)).status, 403);
  assert.equal((await staff(front, 'POST', `/${id}/called`)).status, 200);
  assert.equal((await staff(front, 'GET', '')).body.calls.length, 0);
  assert.equal((await requests())[0].handled_by, 'front@example.test');
  assert.equal((await staff(front, 'POST', `/${id}/not-called`)).status, 200);
  assert.equal((await staff(front, 'GET', '')).body.calls.length, 1);
  assert.equal((await staff(front, 'POST', '/not-an-id/called')).status, 404);
  await pool.query(`update leads set pipeline_status = 'lost'`);
  assert.equal((await staff(front, 'GET', '')).body.calls.length, 0);
});

// --- the migration -------------------------------------------------------------------------------------

test('262 runs twice, can be taken back and put on again, and without it every door is off', async () => {
  const read = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  const keys = async () => (await pool.query(`select key from crm_feature_flags order by key`)).rows.map(row => row.key);
  const check = async () => String((await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def).match(/'([a-z0-9_]+)'/g)!.sort().join();
  await ask();
  const was = [await keys(), await check(), await requests()];
  await pool.query(read('262_web_requests.sql'));
  assert.deepEqual([await keys(), await check(), await requests()], was, 'a second run changes nothing, and a switch that is on stays on');
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'goninja_ask'`)).rows[0].enabled, true);
  const undo = read('undo/262_web_requests.sql');
  await assert.rejects(pool.query(undo), /One of its switches is on/); await pool.query('rollback');
  await turn('goninja_ask', false); await turn('website_names', false);
  await assert.rejects(pool.query(undo), /families have sent requests/); await pool.query('rollback');
  await pool.query(`delete from web_requests`);
  await pool.query(undo);
  assert.equal((await keys()).length, was[0].length - 5);
  assert.ok((await check()).includes('newsletter_studio') && !(await check()).includes('goninja_ask'));
  // The new Worker on the old database.
  assert.deepEqual((await send('GET', `${ASK}/form`, undefined, { origin: SITE })).body, { on: false });
  assert.deepEqual([code(await ask())[0], (await web()).status, (await staff(owner, 'GET', '')).body, (await staff(owner, 'GET', '/sources')).body, (await pipeline(owner)).rows.length], [409, 401, { on: false, calls: [] }, { on: false }, 1]);
  await pool.query(undo); // again, with nothing left to take
  await pool.query(read('262_web_requests.sql'));
  assert.deepEqual([await keys(), await check()], [was[0], was[1]]);
  const safe = await pool.query(`select relname from pg_class where relname in ('web_requests', 'web_doors', 'party_unfinished') and relrowsecurity order by 1`);
  assert.equal(safe.rowCount, 3);
  assert.equal((await pool.query(`select 1 from crm_feature_flags where enabled and key in ('goninja_ask', 'website_names', 'order_sources', 'party_unfinished', 'party_news')`)).rowCount, 0);
});
