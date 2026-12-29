/**
 * Newsletters by a bot key. Invented families only. The mail sender is a fake: nothing leaves this machine.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { BOT_SCOPES, type BotActor } from '../src/bot-auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleBotNewsletters } from '../src/newsletter-bot.ts';
import { decideBotSend } from '../src/newsletter-bot-approval.ts';
import { stopNewsletters } from '../src/newsletter-optouts.ts';
import { sanitizeNewsletterHtml } from '../src/newsletter-sanitize.ts';
import { handleNewsletters } from '../src/newsletter-studio.ts';
import { samplePng } from '../src/photo-bytes.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';
import { OLD_DRAFTS } from './fixtures/newsletter-old-drafts.ts';

const NAME = 'crm_nl_agents';
const SECRET = 'test-only-secret';
const OWNER = 'owner@example.test';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAM_A, FAM_B, FAM_C, PLAN, KID_A, KID_B, KID_C, KID_D, LEAD] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(uuid);
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
const WAVE = '\u{1F44B}\u{1F3FD}';
const FLAG = '\u{1F1FA}\u{1F1F8}';

let pool: pg.Pool;
type Mail = { to: string; subject?: string; html?: string; text?: string; headers?: Record<string, string>; attachments?: { contentId?: string; content: string }[] };
const sent: Mail[] = [];

const env = {
  AUTHORIZENET_MODE: 'sandbox',
  CRM_TOKEN_SECRET: SECRET,
  CRM_ALLOW_LOCAL_TOKENS: '1',
  EMAIL_DELIVERY_ENABLED: '1',
  OUTBOUND_MODE: 'test',
  OUTBOUND_ALLOWED_RECIPIENTS: `pat@example.test,lee@example.test,sam@example.test,robin@example.test,${OWNER}`,
} as CrmWorkerEnv;

const deps = () => ({
  emailSender: async (msg: Mail) => { sent.push(msg); return { providerMessageId: 'msg-' + sent.length }; },
});

const owner = { role: 'admin', email: OWNER, locationIds: [], familyIds: [], memberId: null, canFinance: false, platformRole: 'owner' } as never;

const keys: Record<string, { token: string; bot: BotActor }> = {};
async function makeKey(name: string, schools: string[], scopes: string[]) {
  const token = 'lvlupbot_' + createHash('sha256').update(name).digest('hex');
  const row = (await pool.query(
    `insert into crm_bot_credentials (name, token_prefix, token_hash, location_ids, scopes, created_by)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [name, token.slice(0, 16), createHash('sha256').update(token).digest('hex'), schools, scopes, OWNER],
  )).rows[0];
  keys[name] = { token, bot: { id: String(row.id), name, locationIds: schools, scopes: scopes as never, email: 'bot:' + name } };
}

type Answer = { status: number; body: any };
async function bot(name: string, method: string, path: string, body: Record<string, unknown> = {}, extra: { rawBody?: Uint8Array; contentType?: string } = {}): Promise<Answer> {
  const [pathname, query] = path.split('?');
  try {
    return await handleBotNewsletters({
      method, parts: pathname.split('/').filter(Boolean), search: new URLSearchParams(query || ''), bot: keys[name].bot, body, pool, env, deps: deps(), ...extra,
    }) as Answer;
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    if (!e.status || !e.code) throw err;
    return { status: e.status, body: { error: { code: e.code, message: e.message } } };
  }
}
async function studio(method: string, path: string, body: Record<string, unknown> = {}): Promise<Answer> {
  return await handleNewsletters({ method, parts: path.split('/').filter(Boolean), actor: owner, body, env, pool, deps: deps() }) as Answer;
}
/** The staff pages, as one login. A refusal comes back as its answer, the way the Worker gives it. */
async function staffAs(actor: unknown, method: string, path: string, body: Record<string, unknown> = {}): Promise<Answer> {
  try {
    return await handleNewsletters({ method, parts: path.split('/').filter(Boolean), actor: actor as never, body, env, pool, deps: deps() }) as Answer;
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    if (!e.status || !e.code) throw err;
    return { status: e.status, body: { error: { code: e.code, message: e.message } } };
  }
}
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const audit = async (action: string) => (await pool.query(`select count(*)::int as n from crm_bot_audit where action = $1`, [action])).rows[0].n as number;
const stored = async (id: string) => (await pool.query(`select * from newsletter_studio_drafts where id = $1`, [id])).rows[0];

const VERONA = { locationIds: ['verona'], includeMembers: true, includeLeads: true };
let banner = '';
let small = '';

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1), ($2), ($3)`, [FAM_A, FAM_B, FAM_C]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'verona', 'Standard', 'taekwondo', 100, 'monthly')`, [PLAN]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, birth_date, status) values
      ($1, $5, 'verona', 'Ava', 'Sample', '2016-05-01', 'active'),
      ($2, $6, 'verona', 'Noor', 'Madeup', '2017-05-01', 'active'),
      ($3, $7, 'waunakee', 'Kit', 'Invented', '2015-05-01', 'active'),
      ($4, $7, 'goninjaW', 'Jo', 'Invented', '2015-05-01', 'active')`,
    [KID_A, KID_B, KID_C, KID_D, FAM_A, FAM_B, FAM_C],
  );
  const guardian = async (email: string, first: string, family: string) => {
    const id = (await pool.query(`insert into guardians (email, first_name, last_name) values ($1, $2, 'Parent') returning id`, [email, first])).rows[0].id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, id]);
  };
  await guardian('pat@example.test', 'Pat', FAM_A);
  await guardian('robin@example.test', 'Robin', FAM_B);
  await guardian('lee@example.test', 'Lee', FAM_C);
  for (const [kid, family] of [[KID_A, FAM_A], [KID_B, FAM_B]]) {
    const membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'verona', $2, 'active', '2026-01-01', '2026-01-01') returning id`, [family, PLAN])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, kid]);
  }
  await pool.query(
    `insert into leads (id, location_id, guardian_name, email, child_name, source, first_name, last_name)
     values ($1, 'verona', 'Sam Lead', 'sam@example.test', 'Riley Lead', 'web', 'Riley', 'Lead')`,
    [LEAD],
  );
  await makeKey('Scribe', ['verona'], ['messages.draft']);
  await makeKey('Herald', ['verona', 'waunakee', 'goninjaW'], ['messages.draft', 'newsletter.test', 'newsletter.send']);
  await makeKey('Reader', ['verona'], ['inbox.read']);
});

after(async () => { await pool.end(); });

test('migration 292: three switches, all off, a preview line, and it can run twice', async () => {
  const rows = (await pool.query(`select key, enabled from crm_feature_flags where key like 'newsletter_%' order by key`)).rows;
  assert.deepEqual(rows, [
    { key: 'newsletter_bot', enabled: false },
    { key: 'newsletter_bot_send', enabled: false },
    { key: 'newsletter_rich_editor', enabled: false },
    { key: 'newsletter_studio', enabled: false },
  ]);
  const before = (await pool.query(`select key, enabled from crm_feature_flags order by key`)).rows;
  const sql = readFileSync(new URL('../migrations/292_newsletter_agents.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  assert.deepEqual((await pool.query(`select key, enabled from crm_feature_flags order by key`)).rows, before);
  const column = (await pool.query(`select column_default, is_nullable from information_schema.columns where table_name = 'newsletter_studio_drafts' and column_name = 'preheader'`)).rows[0];
  assert.deepEqual(column, { column_default: `''::text`, is_nullable: 'NO' });
  // A switch that is turned on stays on when the file runs again.
  await flag('newsletter_rich_editor', true);
  await pool.query(sql);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'newsletter_rich_editor'`)).rows[0].enabled, true);
  await flag('newsletter_rich_editor', false);
  assert.ok(BOT_SCOPES.includes('newsletter.test') && BOT_SCOPES.includes('newsletter.send'));
});

test('everything is refused until bot access, the studio and the bot switch are all on', async () => {
  // Bot access itself is off: the key is not even read.
  const closed = await handleWorkerRequest(new Request('https://crm.test/v1/bot/newsletters', { headers: { authorization: 'Bearer ' + keys.Scribe.token } }), env, undefined, { pool });
  assert.equal(closed.status, 409);
  assert.equal((await closed.json() as any).error.code, 'bot_access_off');
  await flag('bot_access', true);
  assert.equal((await bot('Scribe', 'GET', '/v1/bot/newsletters')).body.error.code, 'newsletter_studio_off');
  await flag('newsletter_studio', true);
  const off = await bot('Scribe', 'GET', '/v1/bot/newsletters');
  assert.equal(off.status, 409);
  assert.equal(off.body.error.code, 'newsletter_bot_off');
  assert.match(off.body.error.message, /The owner turns them on with the switch newsletter_bot/);
  for (const [method, path] of [['POST', '/v1/bot/newsletters'], ['GET', '/v1/bot/newsletters/' + uuid(50)], ['POST', `/v1/bot/newsletters/${uuid(50)}/preview`], ['POST', `/v1/bot/newsletters/${uuid(50)}/test`], ['POST', `/v1/bot/newsletters/${uuid(50)}/send`], ['PUT', '/v1/bot/newsletters/images']]) {
    assert.equal((await bot('Herald', method, path, { confirm: true })).body.error.code, 'newsletter_bot_off', method + ' ' + path);
  }
  // The one thing a key can read while it is off: that it is off.
  const about = await bot('Scribe', 'GET', '/v1/bot/newsletters/about');
  assert.equal(about.body.on, false);
  assert.deepEqual(about.body.key, { name: 'Scribe', schools: ['verona'], brands: ['lvlup'], canDraft: false, canTest: false, canSendToFamilies: false, canAskToSend: false, sendNeedsOwnerApproval: true });
  // A key without the draft action gets nothing at all.
  assert.equal((await bot('Reader', 'GET', '/v1/bot/newsletters/about')).body.error.code, 'bot_scope');
  assert.equal((await pool.query(`select count(*)::int as n from newsletter_studio_drafts`)).rows[0].n, 0);
  assert.equal(sent.length, 0);

  await flag('newsletter_bot', true);
  const on = (await bot('Herald', 'GET', '/v1/bot/newsletters/about')).body;
  assert.equal(on.on, true);
  assert.deepEqual(on.key, { name: 'Herald', schools: ['verona', 'waunakee', 'goninjaW'], brands: ['lvlup', 'goninja'], canDraft: true, canTest: true, canSendToFamilies: false, canAskToSend: false, sendNeedsOwnerApproval: true });
  assert.equal(on.version, 1);
  assert.deepEqual(on.blocks, ['banner', 'heading', 'text', 'list', 'image', 'button', 'divider', 'spacer', 'html']);
  assert.deepEqual(on.fonts, ['system', 'arial', 'georgia', 'times', 'trebuchet', 'verdana', 'mono']);
  assert.equal(on.limits.columnWidth, 600);
  assert.equal(on.limits.imageMaxBytes, 2 * 1024 * 1024);
});

test('a picture is uploaded as bytes through the Worker, and a wrong file is refused in plain words', async () => {
  const put = async (name: string, bytes: Uint8Array | string, type: string) => {
    const res = await handleWorkerRequest(new Request('https://crm.test/v1/bot/newsletters/images', {
      method: 'PUT', headers: { authorization: 'Bearer ' + keys[name].token, 'content-type': type }, body: bytes as BodyInit,
    }), env, undefined, { pool });
    return { status: res.status, body: await res.json() as any };
  };
  const wide = await put('Scribe', new Uint8Array(samplePng({ width: 1200, height: 400 })), 'image/png');
  assert.equal(wide.status, 200);
  assert.deepEqual({ width: wide.body.width, height: wide.body.height, advice: wide.body.advice }, { width: 1200, height: 400, advice: [] });
  banner = wide.body.imageId;
  const little = await put('Scribe', new Uint8Array(samplePng({ width: 300, height: 400 })), 'image/png');
  small = little.body.imageId;
  assert.match(little.body.advice[0], /300 pixels wide\. As a banner it would be stretched/);
  assert.match(little.body.advice[1], /This picture is tall/);
  assert.equal((await pool.query(`select created_by from newsletter_studio_images where id = $1`, [banner])).rows[0].created_by, 'bot:Scribe');
  const gif = await put('Scribe', 'GIF89a not a picture', 'image/gif');
  assert.equal(gif.status, 400);
  assert.equal(gif.body.error.message, 'Use a JPEG, PNG, or WebP image.');
  const fake = await put('Scribe', '<script>alert(1)</script>', 'image/png');
  assert.equal(fake.status, 400);
  const none = await put('Reader', new Uint8Array(samplePng({ width: 20, height: 20 })), 'image/png');
  assert.equal(none.body.error.code, 'bot_scope');
  // A bot key still opens no staff route, and a staff login opens no bot route.
  const staffRoute = await handleWorkerRequest(new Request('https://crm.test/v1/members', { headers: { authorization: 'Bearer ' + keys.Scribe.token } }), env, undefined, { pool });
  assert.equal(staffRoute.status, 403);
  const person = signToken(owner, SECRET);
  const botRoute = await handleWorkerRequest(new Request('https://crm.test/v1/bot/newsletters', { headers: { authorization: 'Bearer ' + person } }), env, undefined, { pool });
  assert.equal(botRoute.status, 401);
  assert.equal(await audit('bot_newsletter_image'), 2);
});

let made = '';
const BLOCKS = () => [
  { type: 'banner', imageId: banner, alt: 'Students in uniform, kicking' },
  { type: 'heading', text: `Spring camp ${FAMILY}`, level: 1, align: 'center', font: 'georgia' },
  { type: 'text', text: `Hi {first} ${WAVE}, camp is <b>back</b> and <i>bigger</i>. ${FLAG}` },
  { type: 'list', style: 'bullet', items: ['Three days', 'Bring <u>water</u> \u{1F4A7}'] },
  { type: 'image', imageId: small, alt: 'A board break', width: 240, align: 'left' },
  { type: 'button', label: 'Save a spot', url: 'https://example.test/camp', align: 'center' },
];

test('a bot writes a newsletter as blocks, and a person opens the very same draft in the studio', async () => {
  const created = await bot('Scribe', 'POST', '/v1/bot/newsletters', {
    version: 1, subject: `Spring camp is back \u{1F389} ${FAMILY}`, preheader: `Three days of kicks ${WAVE}`, audience: VERONA, blocks: BLOCKS(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const mine = created.body.newsletter;
  made = mine.id;
  assert.equal(created.body.sent, false);
  assert.deepEqual({ brand: mine.brand, status: mine.status, canEdit: mine.canEdit, version: mine.version }, { brand: 'lvlup', status: 'draft', canEdit: true, version: 1 });
  assert.equal(mine.subject, `Spring camp is back \u{1F389} ${FAMILY}`);
  assert.equal(mine.preheader, `Three days of kicks ${WAVE}`);
  assert.deepEqual(mine.audience.locationIds, ['verona']);
  assert.deepEqual(mine.blocks.map((block: { type: string }) => block.type), ['banner', 'heading', 'text', 'list', 'image', 'button']);
  const row = await stored(made);
  assert.equal(row.created_by, 'bot:Scribe');
  assert.equal(row.bot_prepared, true);
  assert.equal(sanitizeNewsletterHtml(row.html), row.html);
  assert.ok(row.html.includes(`width="240" data-nl-image="${small}" style="display:block;width:240px;max-width:100%;height:auto;margin-left:0;margin-right:auto"`));
  assert.ok(row.html.includes(`Hi {first} ${WAVE}, camp is <b>back</b>`));

  // The owner sees it in the studio list, marked as made by a bot, with the same HTML.
  const list = await studio('GET', '/v1/newsletters');
  const seen = list.body.drafts.find((draft: { id: string }) => draft.id === made);
  assert.equal(seen.botPrepared, true);
  assert.equal(seen.html, row.html);
  assert.equal(seen.preheader, `Three days of kicks ${WAVE}`);

  // The editor switch is off, and the person can still read the bot's preview line, change it and take it out.
  assert.equal((await studio('PATCH', '/v1/newsletters/' + made, { preheader: 'Changed by a person' })).body.draft.preheader, 'Changed by a person');
  assert.equal((await studio('PATCH', '/v1/newsletters/' + made, { preheader: `Three days of kicks ${WAVE}` })).body.draft.preheader, `Three days of kicks ${WAVE}`);

  // The person changes it by hand: a table from the HTML view, and their own picture.
  const theirs = (await handleNewsletters({ method: 'PUT', parts: ['v1', 'newsletters', 'images'], actor: owner, body: {}, env, pool, rawBody: new Uint8Array(samplePng({ width: 64, height: 64 })), contentType: 'image/png' })).body as { id: string };
  const table = '<table><tbody><tr><td>Mon</td><td>5 pm</td></tr></tbody></table>';
  const oldPicture = `<p><img src="/v1/newsletters/images/${theirs.id}" alt="Our lobby" width="320"></p>`;
  const edited = await studio('PATCH', '/v1/newsletters/' + made, { html: row.html + table + oldPicture + '<p>See you soon, Coach</p>', subject: 'Spring camp is back' });
  assert.equal(edited.status, 200);
  const afterPerson = (await stored(made)).html as string;

  // The bot reads what the person left: its own blocks, the person's parts as html, the new last line as text.
  const read = (await bot('Scribe', 'GET', '/v1/bot/newsletters/' + made)).body.newsletter;
  assert.equal(read.subject, 'Spring camp is back');
  assert.deepEqual(read.blocks.map((block: { type: string }) => block.type), ['banner', 'heading', 'text', 'list', 'image', 'button', 'html', 'text']);
  assert.equal(read.blocks[6].html, sanitizeNewsletterHtml(table + oldPicture));
  // It changes one line and sends everything back. Only that line moves.
  read.blocks[7] = { type: 'text', text: 'See you on the mat, Coach \u{1F94B}' };
  const saved = await bot('Scribe', 'PATCH', '/v1/bot/newsletters/' + made, { version: 1, blocks: read.blocks });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const afterBot = (await stored(made)).html as string;
  assert.equal(afterBot, afterPerson.replace('<p>See you soon, Coach</p>', '<p>See you on the mat, Coach \u{1F94B}</p>'));
  assert.equal((await stored(made)).subject, 'Spring camp is back', 'what was left out stays');
  assert.equal((await stored(made)).preheader, `Three days of kicks ${WAVE}`);
  // The same blocks again: not a letter changes.
  await bot('Scribe', 'PATCH', '/v1/bot/newsletters/' + made, { version: 1, blocks: (await bot('Scribe', 'GET', '/v1/bot/newsletters/' + made)).body.newsletter.blocks });
  assert.equal((await stored(made)).html, afterBot);
  assert.ok(await audit('bot_newsletter_create') === 1 && await audit('bot_newsletter_save') === 2 && await audit('bot_newsletter_read') >= 2);
});

test('an old newsletter read and saved by a bot is the same newsletter', async () => {
  for (const old of OLD_DRAFTS) {
    const html = sanitizeNewsletterHtml(old.html);
    const id = (await pool.query(
      `insert into newsletter_studio_drafts (created_by, brand, subject, html, audience) values ('bot:Scribe', 'lvlup', 'Old', $1, $2::jsonb) returning id`,
      [html, JSON.stringify({ locationIds: ['verona'], includeMembers: true })],
    )).rows[0].id;
    const read = (await bot('Scribe', 'GET', '/v1/bot/newsletters/' + id)).body.newsletter;
    const saved = await bot('Scribe', 'PATCH', '/v1/bot/newsletters/' + id, { version: 1, blocks: read.blocks });
    assert.equal(saved.status, 200, old.name + ' ' + JSON.stringify(saved.body));
    assert.equal((await stored(id)).html, html, old.name);
    await pool.query(`delete from newsletter_studio_drafts where id = $1`, [id]);
  }
});

test('what is wrong comes back as a list a model can act on, and nothing is saved', async () => {
  const count = async () => (await pool.query(`select count(*)::int as n from newsletter_studio_drafts`)).rows[0].n;
  const had = await count();
  const refused = await bot('Scribe', 'POST', '/v1/bot/newsletters', {
    version: 1, subject: '', audience: { locationIds: ['waunakee'], memberIds: [KID_C] },
    blocks: [{ type: 'image', imageId: uuid(999), alt: 'Nobody uploaded this' }, { type: 'text', text: '<div>Hi</div>' }],
  });
  // The pictures are looked up once the rest is right.
  const unknown = await bot('Scribe', 'POST', '/v1/bot/newsletters', { version: 1, subject: 'Hi', blocks: [{ type: 'image', imageId: uuid(999), alt: 'Nobody uploaded this' }] });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error.message, /No picture uploaded by this key has this id\. Upload the picture with PUT \/v1\/bot\/newsletters\/images/);
  assert.equal(unknown.body.error.problems[0].at, 'blocks[0].imageId');
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'bad_newsletter');
  assert.match(refused.body.error.message, /The newsletter has 4 problems\. Fix each one and send it again\./);
  const at = (place: string) => refused.body.error.problems.find((row: { at: string }) => row.at === place)?.problem || '';
  assert.match(at('subject'), /"subject" is missing/);
  assert.match(at('blocks[1].text'), /The tag <div> cannot be used here/);
  assert.match(at('audience.memberIds'), /A bot cannot pick single people/);
  assert.match(at('audience.locationIds'), /"waunakee" is not one of this key's schools\. Its schools are verona\./);
  // One problem alone is the message itself.
  const one = await bot('Scribe', 'POST', '/v1/bot/newsletters', { version: 1, subject: 'Hi', blocks: [{ type: 'text', text: 'Call 608-555-0100' }] });
  assert.match(one.body.error.message, /cannot include a phone number/);
  // The Worker gives the same list.
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/bot/newsletters', {
    method: 'POST', headers: { authorization: 'Bearer ' + keys.Scribe.token, 'content-type': 'application/json' },
    body: JSON.stringify({ subject: 'Hi', blocks: [{ type: 'paragraph', text: 'Hi' }] }),
  }), env, undefined, { pool });
  assert.equal(res.status, 400);
  const body = await res.json() as any;
  assert.deepEqual(body.error.problems.map((row: { at: string }) => row.at), ['version', 'blocks[0].type']);
  // A picture another key or a person uploaded cannot be put into a new newsletter.
  const theirs = (await pool.query(`select id::text as id from newsletter_studio_images where created_by = $1 limit 1`, [OWNER])).rows[0].id;
  const borrowed = await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'lvlup', subject: 'Hi', blocks: [{ type: 'banner', imageId: banner, alt: 'Not mine' }, { type: 'image', imageId: theirs, alt: 'Not mine either' }] });
  assert.deepEqual(borrowed.body.error.problems.map((row: { at: string }) => row.at), ['blocks[0].imageId', 'blocks[1].imageId']);
  // An update is checked the same way and leaves the newsletter as it was.
  const before = (await stored(made)).html;
  const patch = await bot('Scribe', 'PATCH', '/v1/bot/newsletters/' + made, { version: 1, blocks: [{ type: 'html', html: '<p>Hi</p><img src="https://tracker.example.test/pixel.gif">' }] });
  assert.match(patch.body.error.problems[0].problem, /can only show pictures that were uploaded/);
  assert.equal((await stored(made)).html, before);
  assert.equal(await count(), had);
});

test('a key works in its own schools and on its own side, and sees only its own newsletters', async () => {
  // One side only: the side can be left out. Two sides: it must be said.
  const both = await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, subject: 'Hi', blocks: [{ type: 'text', text: 'Hi' }] });
  assert.match(both.body.error.problems[0].problem, /Say which side this newsletter is for/);
  const wrongSide = await bot('Scribe', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'goninja', subject: 'Hi', blocks: [{ type: 'text', text: 'Hi' }] });
  assert.match(wrongSide.body.error.problems[0].problem, /This key has no Go Ninja school/);
  // A Go Ninja newsletter cannot go to an LVLUP school, even one the key has.
  const mixed = await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'goninja', subject: 'Hi', audience: { locationIds: ['goninjaW', 'verona'], includeMembers: true }, blocks: [{ type: 'text', text: 'Hi' }] });
  assert.match(mixed.body.error.problems[0].problem, /Verona is not a Go Ninja school\. A Go Ninja newsletter goes to goninjaW only\./);
  const ninja = await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'goninja', subject: 'Open gym', blocks: [{ type: 'text', text: 'Hi {first}' }] });
  assert.equal(ninja.status, 200, JSON.stringify(ninja.body));
  assert.deepEqual(ninja.body.newsletter.audience.locationIds, ['goninjaW'], 'with no schools named, the key\'s schools of that side');
  // Turning it into an LVLUP newsletter moves the audience to that side too.
  const turned = await bot('Herald', 'PATCH', '/v1/bot/newsletters/' + ninja.body.newsletter.id, { version: 1, brand: 'lvlup' });
  assert.deepEqual(turned.body.newsletter.audience.locationIds, ['waunakee', 'verona']);
  const lvlup = await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'lvlup', subject: 'Hi', blocks: [{ type: 'text', text: 'Hi' }] });
  assert.deepEqual(lvlup.body.newsletter.audience.locationIds, ['waunakee', 'verona']);
  assert.deepEqual(lvlup.body.newsletter.audience.presets, ['active_taekwondo']);

  // Each key lists its own. The other key's, and a person's, are not there.
  const personal = (await studio('POST', '/v1/newsletters', { brand: 'lvlup', subject: 'By a person', html: '<p>Hi</p>' })).body.draft.id;
  const scribe = (await bot('Scribe', 'GET', '/v1/bot/newsletters')).body.newsletters.map((row: { id: string }) => row.id);
  assert.deepEqual(scribe, [made]);
  const herald = (await bot('Herald', 'GET', '/v1/bot/newsletters')).body.newsletters.map((row: { id: string }) => row.id);
  assert.equal(herald.length, 2);
  for (const id of [made, personal]) {
    for (const [method, path] of [['GET', ''], ['PATCH', ''], ['POST', '/preview'], ['POST', '/test'], ['POST', '/send']]) {
      const res = await bot('Herald', method, `/v1/bot/newsletters/${id}${path}`, { version: 1, subject: 'Mine now', confirm: true });
      assert.equal(res.status, 404, `${method} ${path}`);
    }
  }
  assert.equal((await stored(made)).subject, 'Spring camp is back');
  // If a person points the audience at a school the key does not have, the key cannot preview, test or send it.
  await pool.query(`update newsletter_studio_drafts set audience = $2::jsonb where id = $1`, [made, JSON.stringify({ locationIds: ['verona', 'waunakee'], includeMembers: true })]);
  const outside = await bot('Scribe', 'POST', `/v1/bot/newsletters/${made}/preview`);
  assert.equal(outside.status, 400);
  assert.match(outside.body.error.problems[0].problem, /The audience names Waunakee, which is not a LVLUP school of this key/);
  await pool.query(`update newsletter_studio_drafts set audience = $2::jsonb where id = $1`, [made, JSON.stringify(VERONA)]);
  const options = await bot('Scribe', 'GET', '/v1/bot/newsletters/audience/options?locationIds=verona');
  assert.equal(options.status, 200);
  assert.equal((await bot('Scribe', 'GET', '/v1/bot/newsletters/audience/options?locationIds=waunakee')).status, 404);
});

let hash = '';
test('the preview is the email as it will be sent, with counts and no family in it', async () => {
  const preview = await bot('Scribe', 'POST', `/v1/bot/newsletters/${made}/preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const body = preview.body;
  hash = body.previewHash;
  assert.match(hash, /^[0-9a-f]{32}$/);
  assert.equal(body.sent, false);
  assert.deepEqual({ recipientCount: body.recipientCount, familyCount: body.familyCount, schools: body.schools }, { recipientCount: 3, familyCount: 2, schools: ['verona'] });
  assert.equal(body.sampleReader, 'Alex Example');
  // The width of each picture, the list, the font and the emoji, as a mail program gets them.
  assert.match(body.html, /<img src="cid:nl-[0-9a-f]+" alt="Students in uniform, kicking" width="600" data-nl-image="[0-9a-f-]+" style="display:block;width:100%;max-width:600px;height:auto;margin-left:auto;margin-right:auto">/);
  assert.match(body.html, /<img src="cid:nl-[0-9a-f]+" alt="A board break" width="240" data-nl-image="[0-9a-f-]+" style="display:block;width:240px;max-width:100%;height:auto;margin-left:0;margin-right:auto">/);
  assert.ok(body.html.includes(`<h1 style="text-align:center;font-family:Georgia, Times New Roman, Times, serif">Spring camp ${FAMILY}</h1>`));
  assert.ok(body.html.includes(`<ul style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Three days</li><li style="margin:0 0 6px 0">Bring <u>water</u> \u{1F4A7}</li></ul>`));
  assert.ok(body.html.includes(`<p>Hi Alex ${WAVE}, camp is <b>back</b> and <i>bigger</i>. ${FLAG}</p>`));
  assert.ok(body.html.includes(`>Three days of kicks ${WAVE}&#847;`), 'the preview line');
  assert.match(body.html, /<a class="nl-btn" href="https:\/\/example\.test\/camp" style="[^"]+">Save a spot<\/a>/);
  assert.ok(body.text.includes(`Hi Alex ${WAVE}, camp is back and bigger. ${FLAG}`));
  assert.ok(body.text.includes('Three days\nBring water \u{1F4A7}'));
  assert.equal(body.images.length, 3);
  assert.ok(body.images.every((row: { cid: string }) => body.html.includes('cid:' + row.cid)));
  // No name, address or id of a family, and no link that would unsubscribe somebody.
  assert.doesNotMatch(JSON.stringify(body), /Pat|Robin|Sam Lead|Riley|Ava|Noor|example\.test"|pat@|robin@|sam@|unsubscribe\?t=/);
  assert.match(body.html, /<a href="#"[^>]*>Unsubscribe from newsletters<\/a>/);
  assert.ok(body.advice.some((line: string) => /made by a person in the studio and come back as html blocks/.test(line)));
  assert.equal(sent.length, 0, 'a preview sends nothing');
  const logged = (await pool.query(`select detail from crm_bot_audit where action = 'bot_newsletter_preview' and entity_id = $1 order by at desc limit 1`, [made])).rows[0].detail;
  assert.deepEqual(logged, { hash, recipientCount: 3 });
  // Somebody who said no is counted as held, by reason only.
  await stopNewsletters(pool, 'robin@example.test', 'link');
  const again = (await bot('Scribe', 'POST', `/v1/bot/newsletters/${made}/preview`)).body;
  assert.equal(again.recipientCount, 2);
  assert.equal(again.held.reduce((sum: number, row: { count: number }) => sum + row.count, 0) >= 1, true);
  assert.ok(again.held.every((row: Record<string, unknown>) => Object.keys(row).join() === 'reason,count'));
  assert.equal(again.previewHash, hash, 'the same words for the same audience are the same preview');
});

test('a test copy goes to the person who made the key, and to nobody else', async () => {
  const noScope = await bot('Scribe', 'POST', `/v1/bot/newsletters/${made}/test`, { to: 'pat@example.test' });
  assert.equal(noScope.status, 403);
  assert.equal(noScope.body.error.code, 'bot_scope');
  assert.equal(sent.length, 0);
  // Herald may test. It gets its own copy of the newsletter to try with.
  const mine = (await bot('Herald', 'POST', '/v1/bot/newsletters', {
    version: 1, brand: 'lvlup', subject: `Belt test week \u{1F94B} ${FAMILY}`, preheader: `Dates inside ${FLAG}`, audience: VERONA,
    blocks: [{ type: 'heading', text: 'Belt test week' }, { type: 'text', text: `Hi {first} ${WAVE}` }, { type: 'list', style: 'number', items: ['Thursday', 'Friday'] }],
  })).body.newsletter.id;
  const tested = await bot('Herald', 'POST', `/v1/bot/newsletters/${mine}/test`, { to: 'pat@example.test', email: 'pat@example.test', recipients: ['pat@example.test'] });
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.deepEqual(tested.body, { sent: true, status: 'sent', to: 'the owner of this key', sentToFamilies: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, OWNER, 'whatever address the bot names, the test goes to the owner of the key');
  assert.ok(sent[0].subject!.endsWith(`[Test] Belt test week \u{1F94B} ${FAMILY}`), sent[0].subject);
  assert.ok(sent[0].html!.includes(`<p>Hi Alex ${WAVE}</p>`));
  assert.ok(sent[0].html!.includes(`>Dates inside ${FLAG}&#847;`));
  assert.ok(sent[0].html!.includes('<ol style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Thursday</li>'));
  assert.equal((await stored(mine)).status, 'draft', 'a test does not send the newsletter');
  assert.equal(await audit('bot_newsletter_test'), 1);
  // The owner no longer works here: no test.
  await pool.query(`insert into staff_users (email, name, active) values ($1, 'Owner Example', false)`, [OWNER]);
  const gone = await bot('Herald', 'POST', `/v1/bot/newsletters/${mine}/test`);
  assert.equal(gone.body.error.code, 'no_test_address');
  await pool.query(`update staff_users set active = true where email = $1`, [OWNER]);
  // Email delivery off: said plainly, nothing sent.
  const quiet = await handleBotNewsletters({ method: 'POST', parts: ['v1', 'bot', 'newsletters', mine, 'test'], search: new URLSearchParams(), bot: keys.Herald.bot, body: {}, pool, env: { ...env, EMAIL_DELIVERY_ENABLED: '0' }, deps: deps() }).catch(err => err);
  assert.equal(quiet.code, 'delivery_off');
  assert.equal(sent.length, 1);
  await pool.query(`delete from newsletter_studio_drafts where id = $1`, [mine]);
});

test('a bot cannot send to families while the switch is off, whatever the key may do', async () => {
  sent.length = 0;
  for (const name of ['Scribe', 'Herald']) {
    const refused = await bot(name, 'POST', `/v1/bot/newsletters/${made}/send`, { confirm: true, previewHash: hash, recipientCount: 2 });
    if (name === 'Herald') { assert.equal(refused.status, 404); continue; }
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, 'bot_cannot_send');
    assert.equal(refused.body.error.message, 'A bot cannot send a newsletter to families. Nothing was sent. A person opens it in the newsletter studio and sends it.');
  }
  // Herald has the send action on its key, and is still refused.
  const own = (await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'lvlup', subject: 'Hi', audience: VERONA, blocks: [{ type: 'text', text: 'Hi {first}' }] })).body.newsletter.id;
  const preview = (await bot('Herald', 'POST', `/v1/bot/newsletters/${own}/preview`)).body;
  const refused = await bot('Herald', 'POST', `/v1/bot/newsletters/${own}/send`, { confirm: true, previewHash: preview.previewHash, recipientCount: preview.recipientCount });
  assert.equal(refused.body.error.code, 'bot_cannot_send');
  assert.equal(sent.length, 0);
  assert.equal((await stored(own)).status, 'draft');
  assert.equal((await pool.query(`select count(*)::int as n from newsletter_studio_sends`)).rows[0].n, 0);
  assert.equal(await audit('bot_newsletter_send_refused'), 2);
  assert.equal((await bot('Herald', 'GET', '/v1/bot/newsletters/about')).body.key.canSendToFamilies, false);
  // The studio's own routes still refuse a bot key too.
  await assert.rejects(
    () => handleNewsletters({ method: 'POST', parts: ['v1', 'newsletters', own, 'send'], actor: null, authorization: 'Bearer ' + keys.Herald.token, body: { confirm: true }, env, pool, deps: deps() }),
    (err: { code?: string }) => err.code === 'bot_cannot_send',
  );
  await pool.query(`delete from newsletter_studio_drafts where id = $1`, [own]);
});

test('with the switch on, a send call only asks, and an owner approves that exact newsletter before anything goes to families', async () => {
  await flag('newsletter_bot_send', true);
  sent.length = 0;
  // Scribe has no send action.
  assert.equal((await bot('Scribe', 'POST', `/v1/bot/newsletters/${made}/send`, { confirm: true, previewHash: hash, recipientCount: 2 })).body.error.code, 'bot_scope');
  const id = (await bot('Herald', 'POST', '/v1/bot/newsletters', {
    version: 1, brand: 'lvlup', subject: `Camp starts Monday \u{1F389}`, preheader: 'What to bring', audience: VERONA,
    blocks: [{ type: 'banner', imageId: (await uploadFor('Herald', 1200, 400)), alt: 'Camp banner' }, { type: 'text', text: `Hi {first} ${FAMILY}` }, { type: 'list', items: ['Water', 'Uniform'] }],
  })).body.newsletter.id;
  const may = (await bot('Herald', 'GET', '/v1/bot/newsletters/about')).body.key;
  assert.deepEqual([may.canSendToFamilies, may.canAskToSend, may.sendNeedsOwnerApproval], [false, true, true], 'a key never sends by itself');
  assert.equal((await bot('Scribe', 'GET', '/v1/bot/newsletters/about')).body.key.canAskToSend, false);
  const send = (body: Record<string, unknown>) => bot('Herald', 'POST', `/v1/bot/newsletters/${id}/send`, body);
  assert.equal((await send({})).body.error.code, 'confirm_required');
  // Never previewed.
  assert.equal((await send({ confirm: true, previewHash: 'x', recipientCount: 2 })).body.error.code, 'preview_required');
  const first = (await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/preview`)).body;
  assert.equal(first.recipientCount, 2);
  // Previewed, but the mark is not given, or is another one.
  assert.equal((await send({ confirm: true, recipientCount: 2 })).body.error.code, 'preview_required');
  assert.equal((await send({ confirm: true, previewHash: hash, recipientCount: 2 })).body.error.code, 'preview_required');
  // Changed after the preview, by the bot or by a person: preview again.
  await bot('Herald', 'PATCH', `/v1/bot/newsletters/${id}`, { version: 1, subject: 'Camp starts Monday' });
  const stale = await send({ confirm: true, previewHash: first.previewHash, recipientCount: 2 });
  assert.equal(stale.body.error.code, 'preview_required');
  assert.match(stale.body.error.message, /Any change after a preview needs a new preview/);
  const second = (await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/preview`)).body;
  assert.notEqual(second.previewHash, first.previewHash);
  // The number of people is not the number that was previewed.
  const wrong = await send({ confirm: true, previewHash: second.previewHash, recipientCount: 3 });
  assert.equal(wrong.body.error.code, 'audience_changed');
  assert.match(wrong.body.error.message, /The audience is 2 people now/);
  assert.equal(sent.length, 0);
  assert.equal((await stored(id)).status, 'draft');

  // The bot asks, twice at once as a retry does. Nothing goes to anybody, and the newsletter is still a draft.
  const [asked, twin] = await Promise.all([
    send({ confirm: true, previewHash: second.previewHash, recipientCount: 2 }),
    send({ confirm: true, previewHash: second.previewHash, recipientCount: 2 }),
  ]);
  for (const answer of [asked, twin]) {
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    assert.deepEqual(
      { queued: answer.body.queued, waiting: answer.body.waitingForApproval, recipientCount: answer.body.recipientCount, sentToFamilies: answer.body.sentToFamilies },
      { queued: false, waiting: true, recipientCount: 2, sentToFamilies: false },
    );
    assert.match(answer.body.message, /^Nothing was sent\. An owner has to approve this exact newsletter in the newsletter studio\./);
  }
  const sends = async () => (await pool.query(`select count(*)::int as n from newsletter_studio_sends where draft_id = $1`, [id])).rows[0].n as number;
  assert.deepEqual([sent.length, await sends(), (await stored(id)).status, (await stored(id)).send_id], [0, 0, 'draft', null]);
  assert.equal(await audit('bot_newsletter_send'), 0, 'nothing is written down as sent');
  // The same ask again is the same ask: nothing more is written.
  const asks = await audit('bot_newsletter_send_asked');
  const again = await send({ confirm: true, previewHash: second.previewHash, recipientCount: 2 });
  assert.equal(await audit('bot_newsletter_send_asked'), asks);
  const read = async () => (await bot('Herald', 'GET', `/v1/bot/newsletters/${id}`)).body;
  assert.equal((await read()).sendRequest.state, 'waiting');

  // A bot key can never approve: not on the staff route, not through the Worker, not on a route of its own.
  const ok = { confirm: true, requestId: again.body.requestId, hash: second.previewHash, recipientCount: 2 };
  await assert.rejects(
    () => handleNewsletters({ method: 'POST', parts: ['v1', 'newsletters', id, 'bot-send', 'approve'], actor: null, authorization: 'Bearer ' + keys.Herald.token, body: ok, env, pool, deps: deps() }),
    (err: { code?: string; message?: string }) => err.code === 'bot_cannot_approve' && err.message === 'A bot key cannot approve a send. An owner approves it in the newsletter studio.',
  );
  const byWorker = await handleWorkerRequest(new Request(`https://crm.test/v1/newsletters/${id}/bot-send/approve`, {
    method: 'POST', headers: { authorization: 'Bearer ' + keys.Herald.token, 'content-type': 'application/json' }, body: JSON.stringify(ok),
  }), env, undefined, { pool });
  assert.equal(byWorker.status, 403);
  assert.equal((await byWorker.json() as any).error.code, 'bot_cannot_approve');
  assert.equal((await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/approve`, ok)).body.error.code, 'bot_scope');
  assert.equal((await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/bot-send/approve`, ok)).body.error.code, 'bot_scope');
  // Nor a call that is dressed as a login but carries a bot's name.
  const dressed = { ...(owner as any), email: 'bot:Herald' };
  const asItIs = await stored(id);
  await assert.rejects(
    () => decideBotSend({ pool: pool as never, actor: dressed, byBot: false, draft: asItIs, what: 'approve', body: ok, queue: async () => { throw new Error('must not send'); } }),
    (err: { code?: string }) => err.code === 'bot_cannot_approve',
  );
  // Nor a person who is not an owner of every school: a school lead, or an owner login kept to some schools.
  const lead = { role: 'admin', email: 'lead@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, platformRole: 'school_lead' };
  const partOwner = { ...(owner as any), email: 'part@example.test', locationIds: ['verona'], access: {} };
  for (const who of [lead, partOwner]) {
    const no = await staffAs(who, 'POST', `/v1/newsletters/${id}/bot-send/approve`, ok);
    assert.deepEqual([no.status, no.body.error.code, no.body.error.message], [403, 'owner_only', 'Only an owner can approve a newsletter that a bot asks to send.']);
    assert.equal((await staffAs(who, 'GET', `/v1/newsletters/${id}/bot-send`)).body.request, null, 'and is not shown the ask');
    assert.equal((await staffAs(who, 'POST', `/v1/newsletters/${id}/bot-send/decline`, ok)).body.error.code, 'owner_only');
  }
  assert.deepEqual([sent.length, await sends()], [0, 0]);

  // The owner sees it in the list and on the newsletter, with the number it goes to now.
  const approve = (body: Record<string, unknown>) => staffAs(owner, 'POST', `/v1/newsletters/${id}/bot-send/approve`, body);
  const card = async () => (await staffAs(owner, 'GET', `/v1/newsletters/${id}/bot-send`)).body.request;
  const listed = async () => (await studio('GET', '/v1/newsletters')).body.drafts.find((row: { id: string }) => row.id === id);
  assert.equal((await listed()).botAsksToSend, true);
  const shown = await card();
  assert.deepEqual(
    { id: shown.id, bot: shown.bot, state: shown.state, hash: shown.hash, askedCount: shown.askedCount, recipientCount: shown.recipientCount, schools: shown.schools },
    { id: again.body.requestId, bot: 'Herald', state: 'waiting', hash: second.previewHash, askedCount: 2, recipientCount: 2, schools: ['Verona'] },
  );
  assert.match(shown.asked, /^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d+,? (at )?\d+:\d\d [AP]M$/);
  // The tap must be for this ask, this newsletter and this number of people, and must say yes.
  assert.equal((await approve({ ...ok, requestId: uuid(77) })).body.error.code, 'no_request');
  assert.equal((await approve({ ...ok, confirm: false })).body.error.code, 'confirm_required');
  assert.equal((await approve({ ...ok, hash: first.previewHash })).body.error.code, 'changed_since_request');
  const off = await approve({ ...ok, recipientCount: 3 });
  assert.equal(off.body.error.code, 'audience_changed');
  assert.match(off.body.error.message, /goes to 2 addresses now/);
  assert.deepEqual([sent.length, await sends(), (await stored(id)).status], [0, 0, 'draft']);

  // A changed newsletter needs a new approval. The owner changes one word after the bot asked.
  await studio('PATCH', '/v1/newsletters/' + id, { subject: 'Camp starts Tuesday' });
  const changed = await card();
  assert.equal(changed.state, 'changed');
  assert.match(changed.words, /^This newsletter was changed after the bot asked\./);
  assert.equal(changed.hash, undefined, 'there is nothing to approve');
  const stale2 = await approve(ok);
  assert.deepEqual([stale2.status, stale2.body.error.code], [409, 'changed_since_request']);
  assert.equal((await read()).sendRequest.state, 'changed');
  assert.deepEqual([sent.length, await sends()], [0, 0]);
  // The bot changes it too, and is told the ask no longer fits. It previews and asks again.
  const patched = await bot('Herald', 'PATCH', `/v1/bot/newsletters/${id}`, { version: 1, subject: 'Camp starts Monday at 9' });
  assert.equal(patched.body.sendRequest.state, 'changed');
  // Put back word for word, it is the newsletter the bot asked about again, and the ask fits it again.
  assert.equal((await bot('Herald', 'PATCH', `/v1/bot/newsletters/${id}`, { version: 1, subject: 'Camp starts Monday' })).body.sendRequest.state, 'waiting');
  assert.equal((await card()).state, 'waiting');
  await bot('Herald', 'PATCH', `/v1/bot/newsletters/${id}`, { version: 1, audience: { locationIds: ['verona'], includeMembers: true } });
  assert.equal((await card()).state, 'changed', 'who it goes to is part of what is approved');
  await bot('Herald', 'PATCH', `/v1/bot/newsletters/${id}`, { version: 1, audience: VERONA, preheader: 'Bring water' });
  assert.equal((await card()).state, 'changed', 'and so is the preview line');
  const third = (await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/preview`)).body;
  const asked2 = await send({ confirm: true, previewHash: third.previewHash, recipientCount: 2 });
  assert.equal(asked2.status, 202);
  assert.notEqual(asked2.body.requestId, again.body.requestId);
  assert.equal((await approve(ok)).body.error.code, 'no_request', 'the old ask cannot be approved any more');

  // The owner says no. Nothing is sent, and the ask is gone from the studio.
  const no = await staffAs(owner, 'POST', `/v1/newsletters/${id}/bot-send/decline`, { requestId: asked2.body.requestId });
  assert.deepEqual(no.body, { declined: true, sent: false });
  assert.equal(await card(), null);
  assert.equal((await listed()).botAsksToSend, undefined);
  assert.equal((await read()).sendRequest.state, 'declined');
  const yes2 = { confirm: true, requestId: asked2.body.requestId, hash: third.previewHash, recipientCount: 2 };
  assert.equal((await approve(yes2)).body.error.code, 'no_request', 'a no cannot be turned into a yes: the bot has to ask again');
  assert.deepEqual([sent.length, await sends()], [0, 0]);

  // The bot asks again. With the switch turned off, or the key turned off, the ask cannot be approved.
  const asked3 = await send({ confirm: true, previewHash: third.previewHash, recipientCount: 2 });
  const yes = { confirm: true, requestId: asked3.body.requestId, hash: third.previewHash, recipientCount: 2 };
  await flag('newsletter_bot_send', false);
  assert.equal((await card()).state, 'switch_off');
  assert.equal((await approve(yes)).body.error.code, 'cannot_approve');
  await flag('newsletter_bot_send', true);
  await pool.query(`update crm_bot_credentials set revoked_at = now() where id = $1`, [keys.Herald.bot.id]);
  assert.equal((await card()).state, 'key_off');
  assert.equal((await approve(yes)).body.error.code, 'cannot_approve');
  await pool.query(`update crm_bot_credentials set revoked_at = null where id = $1`, [keys.Herald.bot.id]);
  assert.deepEqual([sent.length, await sends()], [0, 0]);

  // The owner approves, with two taps at once: one send, one copy for each address.
  const [done, tap] = await Promise.all([approve(yes), approve(yes)]);
  assert.ok(tap.status === 200 || tap.body.error.code === 'already_sent', JSON.stringify(tap.body));
  assert.equal(await sends(), 1);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual({ approved: done.body.approved, queued: done.body.queued, recipientCount: done.body.recipientCount }, { approved: true, queued: true, recipientCount: 2 });
  // The other tap may still be handing over an address while this one counts what is left.
  assert.ok(done.body.remaining >= 0 && done.body.remaining <= 2);
  assert.equal((await pool.query(`select count(*)::int as n from newsletter_studio_recipients r join newsletter_studio_sends s on s.id = r.send_row_id where s.draft_id = $1 and r.status in ('pending', 'sending')`, [id])).rows[0].n, 0, 'nothing is left to send');
  // The studio's own send path: the one who said no is held, each email has its own unsubscribe link, and the send is in the history.
  assert.deepEqual(sent.map(row => row.to).sort(), ['pat@example.test', 'sam@example.test']);
  for (const mail of sent) {
    assert.ok(mail.subject!.endsWith('Camp starts Monday'), mail.subject);
    assert.match(mail.headers!['List-Unsubscribe'], /\/v1\/unsubscribe\?t=/);
    assert.match(mail.html!, /<img src="cid:nl-[0-9a-f]+" alt="Camp banner" width="600" /);
    assert.ok(mail.html!.includes('>Bring water&#847;'), 'the newsletter that was approved, not the one first asked about');
    assert.ok(mail.html!.includes(FAMILY));
    assert.ok((mail.attachments || []).some(file => file.contentId?.startsWith('nl-')));
  }
  assert.ok(sent.find(row => row.to === 'pat@example.test')!.html!.includes(`<p>Hi Pat ${FAMILY}</p>`) || sent.find(row => row.to === 'pat@example.test')!.html!.includes(`<p>Hi Ava ${FAMILY}</p>`));
  const history = (await pool.query(`select created_by, recipient_count, held_count, status from newsletter_studio_sends where draft_id = $1`, [id])).rows[0];
  assert.equal(history.created_by, 'bot:Herald');
  assert.equal(history.recipient_count, 2);
  assert.ok(history.held_count >= 1);
  const held = (await pool.query(`select status, reason from newsletter_studio_recipients where email = 'robin@example.test'`)).rows[0];
  assert.equal(held.status, 'held');
  assert.equal((await stored(id)).status, 'sent');
  // It is on record who approved it, once, and which ask and which newsletter it was.
  const yesRows = (await pool.query(`select actor_email, detail from audit_log where action = 'newsletter_bot_send_approved' and entity_id = $1`, [id])).rows;
  assert.equal(yesRows.length, 1);
  assert.deepEqual([yesRows[0].actor_email, yesRows[0].detail.requestId, yesRows[0].detail.hash, yesRows[0].detail.bot, yesRows[0].detail.recipientCount], [OWNER, asked3.body.requestId, third.previewHash, 'Herald', 2]);
  const sentRows = (await pool.query(`select detail from crm_bot_audit where action = 'bot_newsletter_send' and entity_id = $1`, [id])).rows;
  assert.equal(sentRows.length, 1);
  assert.equal(sentRows[0].detail.approvedBy, OWNER);
  // The owner sees it in the studio history, and the bot reads that it was approved.
  assert.ok((await studio('GET', '/v1/newsletters/history')).body.sends.some((row: { draft_id: string }) => row.draft_id === id));
  const after = await read();
  assert.deepEqual([after.newsletter.status, after.sendRequest.state], ['sent', 'approved']);
  assert.equal(await card(), null);
  // It cannot be sent twice, asked for again, or changed afterwards.
  assert.equal((await approve(yes)).body.error.code, 'already_sent');
  assert.equal((await send({ confirm: true, previewHash: third.previewHash, recipientCount: 2 })).body.error.code, 'already_sent');
  assert.equal((await bot('Herald', 'PATCH', `/v1/bot/newsletters/${id}`, { version: 1, subject: 'Again' })).body.error.code, 'not_editable');
  assert.equal(sent.length, 2);
  await flag('newsletter_bot_send', false);
  assert.equal((await send({ confirm: true, previewHash: third.previewHash, recipientCount: 2 })).body.error.code, 'bot_cannot_send');
});

test('an owner can still send a bot\'s newsletter the usual way, and then the ask is closed', async () => {
  await flag('newsletter_bot_send', true);
  sent.length = 0;
  const id = (await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'lvlup', subject: 'Belt test Friday', audience: VERONA, blocks: [{ type: 'text', text: 'Hi {first}' }] })).body.newsletter.id;
  const preview = (await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/preview`)).body;
  const asked = await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/send`, { confirm: true, previewHash: preview.previewHash, recipientCount: preview.recipientCount });
  assert.equal(asked.status, 202);
  assert.equal(sent.length, 0);
  // The owner presses Send in the studio. That is a person sending, as before.
  const went = await studio('POST', `/v1/newsletters/${id}/send`, { confirm: true });
  assert.equal(went.body.queued, true);
  assert.deepEqual(sent.map(row => row.to).sort(), ['pat@example.test', 'sam@example.test']);
  assert.equal((await staffAs(owner, 'GET', `/v1/newsletters/${id}/bot-send`)).body.request, null);
  assert.equal((await bot('Herald', 'GET', `/v1/bot/newsletters/${id}`)).body.sendRequest.state, 'closed');
  const late = await staffAs(owner, 'POST', `/v1/newsletters/${id}/bot-send/approve`, { confirm: true, requestId: asked.body.requestId, hash: preview.previewHash, recipientCount: preview.recipientCount });
  assert.equal(late.body.error.code, 'already_sent');
  assert.equal(sent.length, 2, 'not a second time');
  // The person sent it, so it does not count as one of the key's own sends.
  assert.equal((await pool.query(`select count(*)::int as n from crm_bot_audit where action = 'bot_newsletter_send' and entity_id = $1`, [id])).rows[0].n, 0);
  await flag('newsletter_bot_send', false);
});

async function uploadFor(name: string, width: number, height: number): Promise<string> {
  const res = await bot(name, 'PUT', '/v1/bot/newsletters/images', {}, { rawBody: new Uint8Array(samplePng({ width, height })), contentType: 'image/png' });
  return res.body.imageId;
}

test('one key can only do so much in a day', async () => {
  await flag('newsletter_bot_send', true);
  const about = (await bot('Herald', 'GET', '/v1/bot/newsletters/about')).body;
  assert.deepEqual(about.limits.in24Hours, { pictures: 40, newsletters: 30, tests: 20, sends: 2, sendRequests: 6 });
  const id = (await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'lvlup', subject: 'Limits', audience: VERONA, blocks: [{ type: 'text', text: 'Hi {first}' }] })).body.newsletter.id;
  const preview = (await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/preview`)).body;
  const log = (action: string, times: number) => pool.query(
    `insert into crm_bot_audit (bot_id, bot_name, action, entity_type, entity_id) select $1, 'Herald', $2, 'newsletter_draft', $3 from generate_series(1, $4)`,
    [keys.Herald.bot.id, action, id, times],
  );
  sent.length = 0;
  // Sends to families: one was approved in a test before, so one more today makes two. A third is not even asked for.
  await log('bot_newsletter_send', 1);
  const ask = () => bot('Herald', 'POST', `/v1/bot/newsletters/${id}/send`, { confirm: true, previewHash: preview.previewHash, recipientCount: preview.recipientCount });
  const send = await ask();
  assert.equal(send.status, 429);
  assert.equal(send.body.error.code, 'bot_day_limit');
  assert.match(send.body.error.message, /sent \d newsletters to families in the last 24 hours, and 2 is the most\. A person can send this one from the studio\./);
  assert.equal((await stored(id)).status, 'draft');
  // Asks: a key that keeps asking is stopped, so the owner's studio does not fill with them.
  await pool.query(`update crm_bot_audit set at = now() - interval '25 hours' where bot_id = $1 and action = 'bot_newsletter_send'`, [keys.Herald.bot.id]);
  await pool.query(`update crm_bot_audit set at = now() - interval '25 hours' where bot_id = $1 and action = 'bot_newsletter_send_asked'`, [keys.Herald.bot.id]);
  await log('bot_newsletter_send_asked', 6);
  const nagging = await ask();
  assert.equal(nagging.status, 429);
  assert.match(nagging.body.error.message, /asked an owner to send a newsletter 6 times in the last 24 hours, and 6 is the most\. Wait for the owner's answer\./);
  await pool.query(`delete from crm_bot_audit where bot_id = $1 and action = 'bot_newsletter_send_asked' and entity_id = $2 and detail = '{}'::jsonb`, [keys.Herald.bot.id, id]);
  assert.equal((await ask()).status, 202, 'under the limit again, the key may ask');
  assert.equal(sent.length, 0);
  // Tests to the owner.
  await log('bot_newsletter_test', 20);
  const tested = await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/test`);
  assert.equal(tested.status, 429);
  assert.match(tested.body.error.message, /20 is the most\. Use the preview to check the newsletter, or wait\./);
  assert.equal(sent.length, 0);
  // Pictures.
  await pool.query(
    `insert into newsletter_studio_images (created_by, content_type, bytes, byte_size, width, height) select 'bot:Herald', 'image/png', '\\x00'::bytea, 1, 1, 1 from generate_series(1, 40)`,
  );
  const upload = await bot('Herald', 'PUT', '/v1/bot/newsletters/images', {}, { rawBody: new Uint8Array(samplePng({ width: 10, height: 10 })), contentType: 'image/png' });
  assert.equal(upload.status, 429);
  assert.match(upload.body.error.message, /40 is the most\. Use a picture that is already uploaded, or wait\./);
  // Newsletters.
  await pool.query(
    `insert into newsletter_studio_drafts (created_by, brand, subject, html, audience) select 'bot:Herald', 'lvlup', 'Filler', '<p>Hi</p>', '{}'::jsonb from generate_series(1, 30)`,
  );
  const more = await bot('Herald', 'POST', '/v1/bot/newsletters', { version: 1, brand: 'lvlup', subject: 'One too many', blocks: [{ type: 'text', text: 'Hi' }] });
  assert.equal(more.status, 429);
  assert.match(more.body.error.message, /30 is the most\. Change one it already made with PATCH, or wait\./);
  // The other key is not held back by this one, and reading and changing still work.
  assert.equal((await bot('Scribe', 'POST', `/v1/bot/newsletters/${made}/preview`)).status, 200);
  assert.equal((await bot('Herald', 'PATCH', `/v1/bot/newsletters/${id}`, { version: 1, subject: 'Still fine' })).status, 200);
  // Yesterday's do not count.
  await pool.query(`update crm_bot_audit set at = now() - interval '25 hours' where bot_id = $1 and action = 'bot_newsletter_test'`, [keys.Herald.bot.id]);
  assert.equal((await bot('Herald', 'POST', `/v1/bot/newsletters/${id}/test`)).body.sent, true);
  await pool.query(`delete from newsletter_studio_drafts where created_by = 'bot:Herald' and subject = 'Filler'`);
  await flag('newsletter_bot_send', false);
});

test('the preview line in the studio: not saved while the editor switch is off, saved and sent while it is on', async () => {
  const id = (await studio('POST', '/v1/newsletters', { brand: 'lvlup', subject: `Hello ${FAMILY} \u{1F389}`, html: `<p>Hi {first} ${WAVE}</p>`, audience: VERONA })).body.draft.id;
  assert.equal((await studio('GET', '/v1/newsletters/status')).body.rich, false);
  const off = await studio('PATCH', '/v1/newsletters/' + id, { preheader: 'Not kept' });
  assert.equal(off.body.draft.preheader, '');
  await flag('newsletter_rich_editor', true);
  assert.equal((await studio('GET', '/v1/newsletters/status')).body.rich, true);
  await assert.rejects(() => studio('PATCH', '/v1/newsletters/' + id, { preheader: 'Hi {first}' }), (err: { code?: string }) => err.code === 'bad_preheader');
  const on = await studio('PATCH', '/v1/newsletters/' + id, { preheader: `Open gym is back ${FLAG}` });
  assert.equal(on.body.draft.preheader, `Open gym is back ${FLAG}`);
  assert.equal(on.body.draft.subject, `Hello ${FAMILY} \u{1F389}`, 'emoji in the subject are kept whole');
  assert.equal(on.body.draft.html, `<p>Hi {first} ${WAVE}</p>`);
  const copy = (await studio('POST', `/v1/newsletters/${id}/duplicate`)).body.draft;
  assert.equal(copy.preheader, `Open gym is back ${FLAG}`);
  sent.length = 0;
  const tested = await studio('POST', `/v1/newsletters/${id}/test`);
  assert.equal(tested.body.sent, true);
  assert.equal(sent[0].to, OWNER);
  assert.ok(sent[0].subject!.endsWith(`[Test] Hello ${FAMILY} \u{1F389}`), sent[0].subject);
  assert.ok(sent[0].html!.includes(`>Open gym is back ${FLAG}&#847;`));
  assert.ok(sent[0].html!.includes(`<p>Hi Alex ${WAVE}</p>`));
  await flag('newsletter_rich_editor', false);
});

test('the undo file stops while a switch is on or a preview line is saved, then takes 292 away', async () => {
  const undo = readFileSync(new URL('../migrations/undo/292_newsletter_agents.sql', import.meta.url), 'utf8');
  await assert.rejects(() => pool.query(undo), /Turn off newsletter_rich_editor, newsletter_bot and newsletter_bot_send first/);
  await flag('newsletter_bot', false);
  await assert.rejects(() => pool.query(undo), /A newsletter has a preview line/);
  const drafts = (await pool.query(`select count(*)::int as n from newsletter_studio_drafts`)).rows[0].n;
  await pool.query(`update newsletter_studio_drafts set preheader = ''`);
  const others = (await pool.query(`select key, enabled from crm_feature_flags where key not in ('newsletter_rich_editor', 'newsletter_bot', 'newsletter_bot_send') order by key`)).rows;
  await pool.query(undo);
  await pool.query(undo);
  assert.deepEqual((await pool.query(`select key, enabled from crm_feature_flags order by key`)).rows, others);
  assert.equal((await pool.query(`select count(*)::int as n from information_schema.columns where table_name = 'newsletter_studio_drafts' and column_name = 'preheader'`)).rows[0].n, 0);
  assert.equal((await pool.query(`select count(*)::int as n from newsletter_studio_drafts`)).rows[0].n, drafts, 'every newsletter stays');
  await assert.rejects(() => pool.query(`insert into crm_feature_flags (key, enabled, note) values ('newsletter_bot', false, 'x')`), /crm_feature_flags_key_check/);
  // Without 292 the studio still works, and the bot routes say they are off.
  assert.equal((await studio('GET', '/v1/newsletters')).status, 200);
  assert.deepEqual((await studio('GET', '/v1/newsletters/status')).body, { on: true, rich: false });
  assert.equal((await bot('Scribe', 'GET', '/v1/bot/newsletters')).body.error.code, 'newsletter_bot_off');
  // And 292 goes back on.
  await pool.query(readFileSync(new URL('../migrations/292_newsletter_agents.sql', import.meta.url), 'utf8'));
  assert.equal((await pool.query(`select count(*)::int as n from crm_feature_flags where key in ('newsletter_rich_editor', 'newsletter_bot', 'newsletter_bot_send') and not enabled`)).rows[0].n, 3);
});
