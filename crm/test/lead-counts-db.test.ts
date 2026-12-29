/** Lead numbers on a real database: the Today counts, the share of trials who joined, and one person found once in Find. Invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit;
const id: Record<string, string> = {};
const owner = () => kit.login('owner');

async function lead(key: string, over: Record<string, unknown> = {}) {
  const row = {
    location_id: 'verona', guardian_name: `Parent ${key}`, first_name: key, last_name: 'Sample', child_name: `${key} Sample`,
    email: `${key.toLowerCase()}@example.test`, phone: null, source: 'lvlupma.com', pipeline_status: 'new', ...over,
  } as Record<string, unknown>;
  const cols = Object.keys(row);
  id[key] = String((await kit.one(`insert into leads (${cols.join(', ')}) values (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).id);
  return id[key];
}
/** A student in a family with one parent. */
async function student(first: string, email: string, over: { school?: string; started?: string; phone?: string } = {}) {
  const family = String((await kit.one(`insert into families (display_name) values ($1) returning id`, [`${first} family`])).id);
  const parent = String((await kit.one(`insert into guardians (email, first_name, last_name, phone) values ($1, 'Pat', 'Sample', $2) returning id`, [email, over.phone || null])).id);
  await kit.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, parent]);
  await kit.pool.query(`insert into members (family_id, location_id, first_name, last_name, status, started_on) values ($1, $2, $3, 'Sample', 'active', $4::date)`,
    [family, over.school || 'verona', first, over.started || null]);
}
const today = async (query = 'side=lvlup') => {
  const res = await kit.api('GET', '/v1/desk/today?' + query, undefined, owner());
  assert.equal(res.status, 200, res.text);
  return res.json as any;
};
const find = async (q: string, more = '') => {
  const res = await kit.api('GET', '/v1/members/search?find=1&limit=25&q=' + encodeURIComponent(q) + more, undefined, owner());
  assert.equal(res.status, 200, res.text);
  return (res.json.members as any[]).filter(row => row.kind === 'lead');
};

before(async () => {
  kit = await firstClassKit('crm_lead_counts_test', []);
});
after(async () => { await kit?.pool.end(); });

test('Today counts a lead with a first class as a trial and not as a lead, and a merged lead not at all', async () => {
  const before = await today();
  await lead('Ann');
  await lead('Bea'); // a first class on the books, and a stage nobody moved
  await lead('Cal', { pipeline_status: 'trial_booked' });
  await lead('Dan');
  await kit.pool.query(`update leads set merged_into_id = $2, merged_at = now(), merged_by = 'owner@example.test' where id = $1`, [id.Dan, id.Ann]);
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked')`, [await kit.klass({ hours: 30, title: 'Tigers' }), id.Bea]);
  const now = await today();
  assert.equal(now.leads - before.leads, 1, 'only Ann is a new lead');
  assert.equal(now.trialsThisWeek - before.trialsThisWeek, 2, 'Bea and Cal');
});

test('a trial whose family joined another way counts as joined, and a brother who was already a student does not', async () => {
  const month = (await kit.one(`select to_char((now() at time zone 'America/Chicago')::date, 'YYYY-MM') as m`)).m;
  const share = async () => (await today()).months.find((row: any) => row.key === month);
  const start = await share();
  assert.equal(start.trials, 2);
  assert.equal(start.conversionPct, 0);
  // Cal joined: a student with the same first name, in a family with the lead's email, who started after the lead came in.
  await student('Cal', 'CAL@example.test');
  // Bea's family already had a student, with another first name, since last year. Bea did not join.
  await student('Bo', 'bea@example.test', { started: '2025-03-01' });
  const one = await share();
  assert.deepEqual([one.trials, one.conversionPct], [2, 50]);
  // The same first name and email at another school is another school's student.
  await lead('Eve', { pipeline_status: 'trial_attended' });
  await student('Eve', 'eve@example.test', { school: 'waunakee' });
  const two = await share();
  assert.deepEqual([two.trials, two.conversionPct], [3, 33.3]);
  // A phone alone is enough when the first name is the same.
  await lead('Fox', { pipeline_status: 'trial_attended', email: null, phone: '608.555.0177' });
  await student('Fox', 'other@example.test', { phone: '(608) 555-0177' });
  const three = await share();
  assert.deepEqual([three.trials, three.conversionPct], [4, 50]);
  // Enrolling in the CRM marks the lead, and that still counts.
  await lead('Gil', { pipeline_status: 'converted' });
  assert.deepEqual([(await share()).trials, (await share()).conversionPct], [5, 60]);
});

test('one person who asked at three schools is one row in Find, and the row says where else', async () => {
  for (const school of ['waunakee', 'verona', 'deforest']) await lead('Hana' + school, { location_id: school, first_name: 'Hana', last_name: 'Quill', child_name: 'Hana Quill', guardian_name: 'Rory Quill', email: 'rory@example.test' });
  // The same name with another family's email is another person.
  await lead('HanaOther', { location_id: 'eastmad', first_name: 'Hana', last_name: 'Quill', child_name: 'Hana Quill', guardian_name: 'Sam Quill', email: 'sam@example.test' });
  const hits = await find('hana quill', '&near=verona');
  assert.deepEqual(hits.map(row => [row.locationId, [...row.alsoAt].sort()]), [['verona', ['deforest', 'waunakee']], ['eastmad', []]]);
  assert.equal(hits[0].id, id.Hanaverona);
  // Two leads at one school stay two rows, so staff can open either one.
  await lead('HanaTwin', { location_id: 'verona', first_name: 'Hana', last_name: 'Quill', child_name: 'Hana Quill', guardian_name: 'Rory Quill', email: 'rory@example.test' });
  assert.equal((await find('hana quill', '&near=verona')).filter(row => row.locationId === 'verona').length, 2);
});

test('Find shows the stage a lead is really in, and leaves out a merged lead', async () => {
  assert.deepEqual((await find('bea sample')).map(row => row.status), ['trial_booked']);
  assert.deepEqual(await find('dan sample'), []);
});
