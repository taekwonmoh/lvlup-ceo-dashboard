/** Find and the top of a student's page, against a real database. Made-up families only. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_find_student';
const SECRET = 'test-only-secret';
let pool: pg.Pool;
const today = chicagoToday();
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, FAR_FAMILY, PARENT, PLAN] = [1, 2, 3, 4].map(uuid);
const [ANA, ABE, GONE, FAR] = [11, 12, 13, 14].map(uuid);
const [LEAD, LOST, FAR_LEAD] = [21, 22, 23].map(uuid);
const years = (n: number) => String(Number(today.slice(0, 4)) - n) + '-01-01';

/** access: null is a front desk login; billing true or false is one with switches. */
function login(schools = ['waunakee'], billing?: boolean) {
  return signToken({
    role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: schools, familyIds: [], memberId: null, canFinance: false,
    ...(billing == null ? {} : { access: { revenue: false, billing, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false } }),
  } as never, SECRET);
}
async function get(path: string, token = login()) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, { headers: { authorization: 'Bearer ' + token } }),
    { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as CrmWorkerEnv, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id, display_name) values ($1, 'Alder family'), ($2, 'Birch family')`, [FAMILY, FAR_FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 15900, 'monthly')`, [PLAN]);
  for (const [id, family, school, first, last, born, status] of [
    [ANA, FAMILY, 'waunakee', 'Ana', 'Alder', years(10), 'active'], [ABE, FAMILY, 'waunakee', 'Abe', 'Alder', years(7), 'active'],
    [GONE, FAMILY, 'waunakee', 'Gus', 'Alder', years(15), 'cancelled'], [FAR, FAR_FAMILY, 'verona', 'Alda', 'Birch', years(9), 'active'],
  ]) await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, birth_date, status) values ($1, $2, $3, $4, $5, $6, $7)`, [id, family, school, first, last, born, status]);
  await pool.query(`insert into guardians (id, email, first_name, last_name, phone) values ($1, 'pat@example.test', 'Pat', 'Parent', '(608) 555-0142')`, [PARENT]);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [FAMILY, PARENT]);
  await pool.query(`insert into leads (id, location_id, guardian_name, child_name, child_age, phone, email, source, pipeline_status) values
    ($1, 'waunakee', 'Lee Fox', 'Alice Fox', '6', '608-555-0177', 'lee@example.test', 'website', 'new'),
    ($2, 'waunakee', 'Lost Fox', 'Alina Fox', '6', '608-555-0178', 'lost@example.test', 'website', 'lost'),
    ($3, 'verona', 'Far Fox', 'Alex Fox', '6', '608-555-0179', 'far@example.test', 'website', 'new')`, [LEAD, LOST, FAR_LEAD]);
});
after(async () => { await pool.end(); });

const names = async (q: string, token?: string, more = '&find=1&limit=25') => {
  const res = await get('/v1/members/search?q=' + encodeURIComponent(q) + more, token);
  assert.equal(res.status, 200);
  return res.json.members as any[];
};

test('a parent’s name and the last four digits of their phone find the student, and no contact is sent back', async () => {
  for (const q of ['pat parent', '0142', '(608) 555-0142']) {
    const rows = await names(q);
    assert.deepEqual(rows.map(row => row.name), ['Abe Alder', 'Ana Alder', 'Gus Alder'], q);
    assert.deepEqual([rows[1].age, rows[1].parent, rows[1].kind, rows[2].status], [10, 'Pat Parent', 'student', 'cancelled']);
    assert.doesNotMatch(JSON.stringify(rows), /555-0142|6085550142|@|phone|email|birth/i);
    assert.equal(rows.some(row => 'phone' in row || 'email' in row || 'birthDate' in row), false);
  }
  const lead = await names('0177');
  assert.deepEqual([lead[0].name, lead[0].kind, lead[0].age, lead[0].parent, lead.length], ['Alice Fox', 'lead', 6, 'Lee Fox', 1]);
  assert.equal(lead[0].id, LEAD);
  assert.doesNotMatch(JSON.stringify(lead), /555-0177|6085550177|@/);
  assert.equal('phone' in lead[0] || 'email' in lead[0], false);
});

test('current students come first, then leads, then students who left', async () => {
  assert.deepEqual((await names('al')).map(row => row.name), ['Abe Alder', 'Ana Alder', 'Alice Fox', 'Gus Alder']);
});

test('a one-school login never gets a person from another school', async () => {
  assert.deepEqual((await names('birch')), []);
  assert.deepEqual((await names('far fox')), []);
  assert.deepEqual((await names('birch', login(['waunakee', 'verona']))).map(row => row.name), ['Alda Birch']);
  assert.deepEqual(await names('birch', undefined, '&find=1&locationId=verona'), []);
  assert.deepEqual((await names('al', login(['waunakee', 'verona']), '&locationId=verona')).map(row => row.name), ['Alda Birch']);
});

test('every other search still gets current students only', async () => {
  const rows = await names('al', undefined, '&limit=25');
  assert.deepEqual(rows.map(row => row.name), ['Abe Alder', 'Ana Alder']);
  assert.equal('age' in rows[0], false);
});

test('more leads than fit are sent as far as Find shows them, so it can say there are more', async () => {
  await pool.query(`insert into leads (location_id, guardian_name, child_name, source, pipeline_status) select 'waunakee', 'Rae Wolf' || g, 'Robin Wolf' || g, 'website', 'new' from generate_series(1, 30) g`);
  assert.equal((await names('robin wolf')).length, 25);
  assert.equal((await names('robin wolf', undefined, '&find=1&limit=5')).length, 5);
});
