/**
 * "View as family": staff see what a parent sees and can change nothing.
 * Real database, the real router, invented people.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { signToken, type Actor } from '../src/auth.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { storeVaultedProfile } from '../src/payment-link.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_view_as';
const SECRET = 'test-only-secret';
const crm = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = { CRM_TOKEN_SECRET: SECRET, CARD_ON_FILE_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox' };
let pool: pg.Pool;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
});
after(async () => { await pool?.end(); });

const call = async (method: string, path: string, token: string, body: unknown = {}, more: { pool?: unknown; portal?: boolean; origin?: string } = {}) => {
  const res = await dispatchCrm({
    method, url: new URL('https://crm.example.test' + path), authorization: `Bearer ${token}`,
    readBody: async () => JSON.stringify(body), pool: (more.pool || pool) as pg.Pool, env: env as never,
    tokenSecret: SECRET, allowLocalTokens: true, portalHeader: more.portal ? 'members' : '', origin: more.origin,
  });
  return { status: res.status, body: res.body as any };
};
const signed = (extra: Partial<Actor>) => signToken({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, ...extra }, SECRET);
const DESK = signed({});
const OWNER = signed({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true });

async function family(kids: [string, string][], guardians: [string, 'payer' | 'contact'][]) {
  const id = randomUUID();
  await pool.query(`insert into families (id) values ($1)`, [id]);
  const members: string[] = [];
  for (const [first, school] of kids) {
    const member = randomUUID();
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, $3, $4, 'Birch', 'active')`, [member, id, school, first]);
    members.push(member);
  }
  for (const [email, role] of guardians) {
    const g = (await pool.query(`insert into guardians (email, first_name, last_name) values ($1, $2, 'Birch') on conflict (email) do update set email = excluded.email returning id`, [email, email.split('.')[0]])).rows[0].id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, $3)`, [id, g, role]);
  }
  return { id, members };
}
const open = async (memberId: string, token = DESK) => {
  const res = await call('POST', '/v1/desk/view-as', token, { memberId });
  return { ...res, token: String(res.body.url || '').split('#viewas=')[1] || '' };
};

test('the view is the paying parent’s own login, never the staff person’s', async () => {
  const one = await family([['Ada', 'waunakee']], [['zoe.contact@example.test', 'contact'], ['ann.payer@example.test', 'payer']]);
  const two = await family([['Bix', 'waunakee']], [['ann.payer@example.test', 'payer']]);
  const seen = await open(one.members[0]);
  assert.equal(seen.status, 201);
  assert.match(seen.body.url, /^https:\/\/lvlupma\.com\/members#viewas=va_[A-Za-z0-9_-]{32}$/);
  assert.deepEqual([seen.body.viewing, seen.body.canSignIn], ['ann Birch', true]);
  const me = (await call('GET', '/v1/me', seen.token)).body;
  const real = (await lookupParentByEmail(pool, 'ann.payer@example.test'))!;
  assert.deepEqual([me.role, me.email, me.familyIds.sort(), me.memberId, me.platformRole], [real.role, 'ann.payer@example.test', real.familyIds.sort(), real.memberId, 'family']);
  assert.deepEqual(me.familyIds.sort(), [one.id, two.id].sort());
  assert.deepEqual([me.locationIds, me.canFinance, me.access], [[], false, undefined]);
  assert.deepEqual([me.viewAs.name, me.viewAs.partial, me.viewAs.staffEmail], ['ann Birch', false, 'desk@example.test']);
  const list = (await call('GET', '/v1/members', seen.token)).body.members;
  assert.deepEqual(list.map((m: any) => m.id).sort(), [...one.members, ...two.members].sort());
  // The token itself is not kept, and the look is on record.
  const kept = JSON.stringify((await pool.query(`select * from view_as_sessions`)).rows) + JSON.stringify((await pool.query(`select * from audit_log`)).rows);
  assert.ok(!kept.includes(seen.token));
  assert.equal((await pool.query(`select 1 from audit_log where action = 'view_as_member' and entity_id = $1 and actor_email = 'desk@example.test'`, [one.members[0]])).rowCount, 1);
});

test('no email on file: only that family, and staff are told nobody can sign in', async () => {
  const f = await family([['Cy', 'waunakee']], [['gymdesk+hh-1@placeholder.invalid', 'payer']]);
  const seen = await open(f.members[0]);
  assert.deepEqual([seen.body.canSignIn, seen.body.viewing], [false, "Cy Birch's family"]);
  const me = (await call('GET', '/v1/me', seen.token)).body;
  assert.deepEqual([me.email, me.familyIds, me.viewAs.canSignIn], ['', [f.id], false]);
  assert.equal((await call('GET', '/v1/me/payment-methods', seen.token)).status, 200);
});

test('a student with their own login is shown as that student, who has no payment methods page', async () => {
  const f = await family([['Dov', 'waunakee'], ['Eve', 'waunakee']], []);
  await pool.query(`update members set email = 'dov.adult@example.test' where id = $1`, [f.members[0]]);
  const seen = await open(f.members[0]);
  const me = (await call('GET', '/v1/me', seen.token)).body;
  assert.deepEqual([me.role, me.memberId], ['member', f.members[0]]);
  assert.deepEqual((await call('GET', '/v1/members', seen.token)).body.members.map((m: any) => m.id), [f.members[0]]);
  assert.equal((await call('GET', '/v1/me/payment-methods', seen.token)).status, 403);
});

test('only staff of that school can open one', async () => {
  const f = await family([['Fen', 'verona']], [['fen.parent@example.test', 'payer']]);
  assert.equal((await open(f.members[0])).status, 404);
  assert.equal((await open(f.members[0], OWNER)).status, 201);
  assert.equal((await open(f.members[0], signed({ role: 'guardian', locationIds: [], familyIds: [f.id] }))).status, 403);
  assert.equal((await open('not-an-id')).status, 400);
  const view = await open(f.members[0], OWNER);
  assert.equal((await call('POST', '/v1/desk/view-as', view.token, { memberId: f.members[0] })).status, 403, 'a view cannot open another view');
});

test('children, schools and billing the staff person may not see are left out', async () => {
  const f = await family([['Gil', 'waunakee'], ['Hana', 'verona']], [['gil.parent@example.test', 'payer']]);
  const away = await family([['Ira', 'eastmad']], [['gil.parent@example.test', 'payer']]);
  await storeVaultedProfile(pool, { merchantLocationId: 'waunakee', familyId: f.id, customerProfileId: '93000001', paymentProfileId: '83000001', methodType: 'card', last4: '1111', brand: 'Visa' });
  await storeVaultedProfile(pool, { merchantLocationId: 'verona', familyId: f.id, customerProfileId: '93000002', paymentProfileId: '83000002', methodType: 'card', last4: '2222', brand: 'Visa' });
  const [gil, hana] = f.members;
  const { token } = await open(gil);
  const me = (await call('GET', '/v1/me', token)).body;
  assert.deepEqual([me.familyIds, me.viewAs.partial], [[f.id], true]);
  assert.deepEqual((await call('GET', '/v1/members', token)).body.members.map((m: any) => m.id), [gil]);
  assert.deepEqual((await call('GET', `/v1/families/${f.id}`, token)).body.members.map((m: any) => m.id), [gil]);
  assert.equal((await call('GET', `/v1/families/${away.id}`, token)).status, 404);
  assert.equal((await call('GET', `/v1/members/${hana}`, token)).status, 404);
  assert.equal((await call('GET', `/v1/me/members/${hana}/journey`, token)).status, 404);
  assert.equal((await call('GET', `/v1/me/photos?memberId=${hana}`, token)).status, 404);
  assert.equal((await call('GET', '/v1/me/billing', token)).body.error.code, 'view_partial');
  assert.deepEqual((await call('GET', '/v1/me/payment-methods', token)).body.methods.map((m: any) => m.last4), ['1111']);
  for (const path of ['/v1/members', `/v1/families/${f.id}`, '/v1/me/payment-methods', '/v1/family/schedule', '/v1/family/events', '/v1/family/reservations', '/v1/me/photos', '/v1/me/photo-consent']) {
    const text = JSON.stringify((await call('GET', path, token)).body);
    assert.ok(!text.includes(hana) && !text.includes('Hana') && !text.includes(away.members[0]), path);
  }
  // The owner sees all of it.
  const all = await open(gil, OWNER);
  assert.equal((await call('GET', '/v1/members', all.token)).body.members.length, 3);
  assert.equal((await call('GET', '/v1/me/billing', all.token)).status, 200);

  // A staff person without the billing switch gets the view without money.
  const access = { revenue: false, billing: false, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false };
  const coach = await open(gil, signed({ access }));
  for (const path of ['/v1/me/billing', '/v1/me/payment-methods']) assert.equal((await call('GET', path, coach.token)).body.error.code, 'view_partial');
  // An instructor login with no switches cannot open billing anywhere else, so not here either.
  const instructor = await open(gil, signed({ platformRole: 'coach' }));
  for (const path of ['/v1/me/billing', '/v1/me/payment-methods']) assert.equal((await call('GET', path, instructor.token)).body.error.code, 'view_partial');
});

test('expired, ended, altered and made-up tokens are refused', async () => {
  const f = await family([['Jo', 'waunakee']], [['jo.parent@example.test', 'payer']]);
  const a = await open(f.members[0]), b = await open(f.members[0]);
  assert.equal((await call('GET', '/v1/me', a.token)).status, 200);
  assert.deepEqual((await call('POST', '/v1/view-as/end', a.token)).body, { ended: true });
  await pool.query(`update view_as_sessions set expires_at = now() - interval '1 second' where ended_at is null`);
  const altered = b.token.slice(0, -1) + (b.token.endsWith('A') ? 'B' : 'A');
  for (const token of [a.token, b.token, altered, 'va_x', 'va_' + 'A'.repeat(32), `va_' or 1=1`]) {
    const res = await call('GET', '/v1/members', token);
    assert.deepEqual([res.status, res.body.error?.code], [401, 'view_ended'], token.slice(0, 6));
  }
});

/** Every /v1 path written anywhere in the source or the API document, with real-looking ids. */
function everyPath(): string[] {
  const files = ['src', 'worker/src', 'ui'].flatMap(dir => readdirSync(join(crm, dir)).filter(f => /\.(ts|js)$/.test(f)).map(f => join(crm, dir, f)));
  const found = new Set<string>();
  for (const file of files) for (const m of readFileSync(file, 'utf8').matchAll(/\/v1(?:\/(?:[a-z0-9-]+|:[A-Za-z]+|\{[A-Za-z]+\}|\$\{[A-Za-z.]+\}))+/g)) found.add(m[0]);
  for (const m of readFileSync(join(crm, '../docs/crm/api/openapi.yaml'), 'utf8').matchAll(/^ {2}(\/[^:\s]+):/gm)) found.add('/v1' + m[1]);
  return [...found].map(path => path.replace(/:[A-Za-z]+|\$?\{[A-Za-z.]+\}/g, '00000000-0000-4000-8000-000000000001')).sort();
}

test('every write on every route is refused before any route runs, and so is every page not on the list', async () => {
  const f = await family([['Kai', 'waunakee']], [['kai.parent@example.test', 'payer']]);
  const { token } = await open(f.members[0], OWNER);
  const paths = [...new Set([...everyPath(), '/v1/nothing-here', '/v1/me/payment-methods/accept-config'])];
  assert.ok(paths.length > 300, `found ${paths.length} paths`);
  let queries: string[] = [];
  const watched = { query: (sql: string, params: unknown[]) => { queries.push(sql); return pool.query(sql, params); }, connect: () => { throw new Error('a route ran'); } };
  const allowed: string[] = [];
  for (const path of paths) {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      if (method === 'POST' && path === '/v1/view-as/end') continue;
      queries = [];
      const res = await call(method, path, token, { memberId: f.members[0] }, { pool: method === 'GET' ? pool : watched });
      if (method === 'GET' && res.body?.error?.code !== 'view_only') { allowed.push(path); continue; }
      assert.deepEqual([res.status, res.body.error.code], [403, 'view_only'], `${method} ${path}`);
      if (method !== 'GET') assert.equal(queries.length, 1, `${method} ${path} only looks up the view`);
    }
  }
  // The pages a view may open, written out so that widening it takes a deliberate change here.
  const shape = (path: string) => path.replace(/00000000-0000-4000-8000-000000000001/g, ':id');
  const expected = [
    '/v1/classes', '/v1/events', '/v1/families/:id', '/v1/family/contacts', '/v1/family/events', '/v1/family/events/:id/roster', '/v1/family/links',
    '/v1/family/private-lessons', '/v1/family/reservations', '/v1/family/schedule', '/v1/family/schedule/:id/roster', '/v1/health', '/v1/me',
    '/v1/me/billing', '/v1/me/holds', '/v1/me/members/:id/avatar', '/v1/me/members/:id/journey', '/v1/me/messages', '/v1/me/payment-methods', '/v1/me/photo-consent', '/v1/me/photos',
    '/v1/me/photos/file', '/v1/me/receipts', '/v1/me/referral', '/v1/members', '/v1/members/:id', '/v1/members/:id/black-belt', '/v1/members/:id/rank', '/v1/members/:id/resources',
    '/v1/pro-shop/items', '/v1/rank-progress', '/v1/referrals/invites', '/v1/shop/catalog',
  ];
  const extra = allowed.map(shape).filter(path => !expected.includes(path) && !/^\/v1\/(members|families)\/[a-z-]+$/.test(path));
  assert.deepEqual(extra, []);
});

async function snapshot() {
  const tables = (await pool.query(`select quote_ident(schemaname) || '.' || quote_ident(tablename) as t from pg_tables where schemaname in ('public', 'crm_private') order by 1`)).rows;
  const out: Record<string, string> = {};
  for (const { t } of tables) out[t] = (await pool.query(`select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as v from ${t} x`)).rows[0].v;
  return out;
}

test('opening every page of the view writes nothing at all', async () => {
  const f = await family([['Lux', 'waunakee']], [['lux.parent@example.test', 'payer']]);
  // A card with no last four: a real parent's visit would look it up and save it.
  await storeVaultedProfile(pool, { merchantLocationId: 'waunakee', familyId: f.id, customerProfileId: '93000009', paymentProfileId: '83000009', methodType: 'card' });
  const { token } = await open(f.members[0], OWNER);
  const id = f.members[0];
  // On, so the two pages behind these switches answer for real. The parent has a calendar link, which a view must not show.
  await pool.query(`update crm_feature_flags set enabled = true where key in ('family_logins', 'message_choices', 'family_links')`);
  await pool.query(
    `insert into family_calendar_links (email, nonce, token_hash) values ('lux.parent@example.test', repeat('n', 32), repeat('a', 64))`);
  const beforeAll = await snapshot();
  const broken: string[] = [];
  for (const path of [
    '/v1/me', '/v1/me/billing', '/v1/me/holds', '/v1/me/payment-methods', '/v1/me/receipts', '/v1/me/referral', '/v1/me/photos', '/v1/me/photo-consent',
    `/v1/me/members/${id}/avatar`, `/v1/me/members/${id}/journey`, '/v1/members', `/v1/members/${id}`, `/v1/members/${id}/rank`,
    `/v1/members/${id}/resources`, `/v1/members/${id}/black-belt`, `/v1/families/${f.id}`, '/v1/family/schedule', '/v1/family/reservations',
    '/v1/family/events', '/v1/family/private-lessons', '/v1/family/contacts', '/v1/referrals/invites', '/v1/events', '/v1/pro-shop/items', '/v1/shop/catalog',
    '/v1/me/messages', '/v1/family/links',
  ]) {
    const res = await call('GET', path, token);
    if (res.status >= 500) broken.push(`${path} ${res.status} ${JSON.stringify(res.body)}`);
  }
  assert.deepEqual(broken, []);
  assert.deepEqual(await snapshot(), beforeAll);
  const messages = await call('GET', '/v1/me/messages', token);
  assert.deepEqual([messages.status, messages.body.calendar.on, messages.body.calendar.link], [200, true, '']);
  assert.equal((await call('GET', '/v1/family/links', token)).status, 200);
  await pool.query(`update crm_feature_flags set enabled = false where key in ('family_logins', 'message_choices', 'family_links')`);
});

test('on the members site a staff login with no family gets an empty list, never the roster', async () => {
  const kid = await family([['Mia', 'waunakee']], [['mia.parent@example.test', 'payer']]);
  for (const token of [DESK, OWNER]) {
    for (const query of ['', '?scope=staff', '?locationId=waunakee']) {
      assert.deepEqual((await call('GET', '/v1/members' + query, token, {}, { portal: true, origin: 'https://staff.lvlupma.com' })).body, { members: [] });
    }
    assert.ok((await call('GET', '/v1/members?scope=staff', token)).body.members.length > 0, 'the staff app still gets the roster');
  }
  const both = signed({ familyIds: [kid.id] });
  assert.deepEqual((await call('GET', '/v1/members', both, {}, { portal: true })).body.members.map((m: any) => m.id), kid.members);
});

test('the old sandbox-only card routes are gone', async () => {
  const f = await family([['Ned', 'waunakee']], [['ned.parent@example.test', 'payer']]);
  const parent = signed({ role: 'guardian', email: 'ned.parent@example.test', locationIds: [], familyIds: [f.id], platformRole: 'family' });
  assert.equal((await call('POST', '/v1/payment-profiles/accept', parent, { familyId: f.id, opaqueData: { dataDescriptor: 'x', dataValue: 'y' } })).status, 404);
  assert.equal((await call('GET', '/v1/me/payment-method', parent)).status, 404);
  assert.equal((await call('POST', '/v1/me/billing/card', parent, {})).status, 404);
  assert.equal((await call('GET', '/v1/me/payment-methods', parent)).status, 200);
});
