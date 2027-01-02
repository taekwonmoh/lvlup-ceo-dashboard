/** Student search with All Schools picked, against a real database: everybody is found, and nobody past the wall. Invented families only. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { presetAccess } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_search_all_schools';
const SECRET = 'test-only-secret';
let pool: pg.Pool;
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

const login = (schools: string[], over: Record<string, unknown> = {}) => signToken({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: schools, familyIds: [], memberId: null, canFinance: false, access: presetAccess('front_desk'), ...over,
} as never, SECRET);
const OWNER = login([], { role: 'admin', platformRole: 'owner', email: 'owner@example.test', canFinance: true, access: presetAccess('owner') });
/** An owner login that was narrowed to one school. */
const NARROW = login(['verona'], { role: 'admin', platformRole: 'owner', email: 'part@example.test', access: presetAccess('owner') });

async function get(path: string, token = OWNER) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, { headers: { authorization: 'Bearer ' + token } }),
    { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as CrmWorkerEnv, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const search = async (q: string, more = '&find=1&limit=25', token = OWNER) => {
  const res = await get('/v1/members/search?q=' + encodeURIComponent(q) + more, token);
  assert.equal(res.status, 200, q);
  return res.json as { members: any[]; more?: boolean };
};
const names = async (q: string, more?: string, token?: string) => (await search(q, more, token)).members.map(row => row.name as string);

let next = 100;
async function family(school: string, children: Array<[string, string, Record<string, unknown>?]>, parents: Array<Record<string, unknown>> = []) {
  const id = uuid(next += 1);
  await pool.query(`insert into families (id, display_name) values ($1, $2)`, [id, null]);
  for (const [first, last, over = {}] of children) {
    const row = { id: uuid(next += 1), family_id: id, location_id: school, first_name: first, last_name: last, status: 'active', ...over } as Record<string, unknown>;
    const keys = Object.keys(row);
    await pool.query(`insert into members (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')})`, keys.map(key => row[key]));
  }
  for (const [i, parent] of parents.entries()) {
    const row = { id: uuid(next += 1), ...parent } as Record<string, unknown>;
    const keys = Object.keys(row);
    await pool.query(`insert into guardians (${keys.join(', ')}) values (${keys.map((_, k) => '$' + (k + 1)).join(', ')})`, keys.map(key => row[key]));
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, $3)`, [id, row.id, i ? 'contact' : 'payer']);
  }
  return id;
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:${process.env.PGPORT || 5432}/${NAME}` });
  await migrate(pool);
  const rio = await family('verona', [['José Ángel', 'Río Vega']], [
    { first_name: 'Marta', last_name: 'Río', email: 'm.rio@example.test', phone: '(608) 555-0111' },
    { first_name: 'Luis', last_name: 'Oak', email: 'luis.oak@example.test', phone: '608.555.0112', phone_2: '608-555-0113', email_2: 'oakshop@example.test' },
  ]);
  await pool.query(`insert into member_contacts (family_id, kind, first_name, last_name, phone) values ($1, 'emergency', 'Gran', 'Elm', '608 555 0114')`, [rio]);
  await family('goninjaV', [['Mei-Lin', "O'Fern"]], [{ first_name: 'Kai', last_name: 'Fern', email: 'kai@example.test', phone: null }]);
  await family('deforest', [['Ana Belle', 'Stone', { preferred_name: 'Bitsy', status: 'hold' }]]);
  await family('waunakee', [['Tess', 'Stone', { status: 'cancelled' }]]);
  // Forty children at one school whose parent is called what somebody else's child is called.
  for (let i = 0; i < 40; i += 1) await family('eastmad', [['Kid', 'Aa' + String(i).padStart(2, '0')]], [{ first_name: 'Robin', last_name: 'Grove', email: `robin${i}@example.test`, phone: null }]);
  await family('waunakee', [['Robin', 'Zed']]);
  // More Go Ninja children with one name than one answer holds, and one at LVLUP who is last in the alphabet.
  for (let i = 0; i < 40; i += 1) await family('goninjaW', [['Sky', 'Bb' + String(i).padStart(2, '0')]]);
  await family('deforest', [['Sky', 'Zimmer']]);
});
after(async () => { if (pool) await pool.end(); });

test('All Schools finds a student at any school, however the name is typed', async () => {
  for (const q of ['José', 'jose', 'Jose Rio', 'rio vega', 'Río Vega, José', 'vega, jose', 'Vega Jose', 'jose  vega', ' jose angel rio ']) assert.deepEqual(await names(q), ['José Ángel Río Vega'], q);
  for (const q of ["O'Fern", 'O’Fern', 'ofern', 'mei lin', 'Mei-Lin', 'fern, mei', 'ofern mei']) assert.deepEqual(await names(q), ["Mei-Lin O'Fern"], q);
  for (const q of ['ana stone', 'Stone, Ana', 'bitsy', 'bitsy stone', 'belle stone']) assert.deepEqual(await names(q), ['Ana Belle Stone'], q);
});

test('a parent’s name, email or phone finds the student, also the second parent, and none of it is sent back', async () => {
  for (const q of ['Marta Rio', 'rio, marta', 'Luis Oak', 'Oak, Luis', 'luis jose', 'm.rio@example.test', 'M.Rio@', 'luis.oak', 'oakshop@example.test', '555-0111', '(608) 555-0112', '+1 608 555 0113', '16085550112', '0114']) {
    const { members } = await search(q);
    assert.deepEqual(members.map(row => row.name), ['José Ángel Río Vega'], q);
    assert.equal(members[0].locationId, 'verona');
    assert.doesNotMatch(JSON.stringify(members), /555-011|608555011|@|phone|email|birth/i);
    assert.equal(members.some(row => 'phone' in row || 'email' in row || 'birthDate' in row), false);
  }
  // Every family has an address at the same place. Its name alone is not a match.
  assert.deepEqual(await names('example'), []);
});

test('a student whose own name matches is not pushed out by forty who match by a parent', async () => {
  for (const more of ['&find=1&limit=25', '&limit=10', '&limit=25', '']) {
    const res = await search('robin', more);
    assert.equal(res.members[0].name, 'Robin Zed', more);
    assert.equal(res.more, true, 'it says that there are more');
  }
  assert.equal((await search('robin zed')).more, false);
  assert.equal((await search('robin', '&limit=25')).members.length, 25, 'a page that asks for 25 gets 25');
});

test('a side is searched whole: the other side never uses up the rows', async () => {
  assert.deepEqual(await names('sky', '&find=1&limit=25&side=lvlup'), ['Sky Zimmer']);
  assert.equal((await names('sky', '&find=1&limit=25&side=goninja')).length, 25);
  assert.ok((await search('sky', '&find=1&limit=25&side=goninja')).members.every(row => row.locationId === 'goninjaW'));
  assert.deepEqual(await names('sky', '&side=goninja&locationId=deforest'), []);
  assert.equal((await get('/v1/members/search?q=sky&side=other')).status, 400);
});

test('the school of an event comes first, and the rest are still there', async () => {
  const rows = (await search('sky', '&limit=25&near=deforest')).members;
  assert.equal(rows[0].name, 'Sky Zimmer');
  assert.equal(rows.length, 25);
});

test('Find has students on hold and who left; the pickers have everybody but the ones who left', async () => {
  assert.deepEqual(await names('stone'), ['Ana Belle Stone', 'Tess Stone']);
  assert.deepEqual(await names('stone', '&limit=10'), ['Ana Belle Stone']);
});

test('the wall: a login gets the students of its own schools, whatever it asks for', async () => {
  const one = login(['waunakee']);
  const two = login(['waunakee', 'deforest']);
  for (const q of ['jose', 'marta rio', 'm.rio@example.test', '555-0111', 'mei', 'grove']) for (const more of ['&find=1&limit=25', '&limit=25', '&find=1&locationId=verona', '&find=1&near=verona', '&find=1&side=goninja', '&find=1&locationId=all']) {
    assert.deepEqual(await names(q, more, one), [], q + more);
    assert.deepEqual(await names(q, more, two), [], q + more);
  }
  assert.deepEqual(await names('stone', undefined, one), ['Tess Stone']);
  assert.deepEqual(await names('stone', undefined, two), ['Ana Belle Stone', 'Tess Stone'], 'All Schools is all of their schools');
  assert.deepEqual(await names('sky', undefined, two), ['Sky Zimmer']);
  assert.deepEqual(await names('jose', undefined, NARROW), ['José Ángel Río Vega']);
  assert.deepEqual(await names('mei', undefined, NARROW), []);
  // The whole list, which the pages also search in, keeps the same wall.
  const list = async (token: string) => [...new Set((await get('/v1/members?scope=staff', token)).json.members.map((row: any) => row.locationId))].sort();
  assert.deepEqual(await list(one), ['waunakee']);
  assert.deepEqual(await list(NARROW), ['verona'], 'an owner login narrowed to one school');
  assert.deepEqual(await list(OWNER), ['deforest', 'eastmad', 'goninjaV', 'goninjaW', 'verona', 'waunakee']);
});

test('signs with no letters match nobody, not everybody', async () => {
  for (const q of ['--', '((', "''", '%%', '__', ', ,']) assert.deepEqual(await names(q), [], q);
});

test('a camp child is found by last name first, and without the accent', async () => {
  await pool.query(`insert into crm_sides (open_to) values ('staff') on conflict (only_row) do update set open_to = 'staff'`);
  await pool.query(`insert into gn_settings (location_id, camps_on) values ('goninjaW', true) on conflict (location_id) do update set camps_on = true`);
  const kids = async (q: string, token = OWNER) => (await get('/v1/goninja/kids?locationId=goninjaW&q=' + encodeURIComponent(q), token)).json.kids.map((row: any) => row.first + ' ' + row.last);
  for (const q of ['jose', 'Vega, Jose', 'rio vega']) assert.deepEqual(await kids(q), ['José Ángel Río Vega'], q);
  assert.deepEqual(await kids('jose', login(['goninjaW'])), []);
});
