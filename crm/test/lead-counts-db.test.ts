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
  await lead('Cal', { pipeline_status: 'trial_booked' }); // marked as a trial, with no class and no date: nothing is coming
  await lead('Dan');
  await kit.pool.query(`update leads set merged_into_id = $2, merged_at = now(), merged_by = 'owner@example.test' where id = $1`, [id.Dan, id.Ann]);
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked')`, [await kit.klass({ hours: 30, title: 'Tigers' }), id.Bea]);
  const now = await today();
  assert.equal(now.leads - before.leads, 1, 'only Ann is a new lead');
  assert.equal(now.trialsThisWeek - before.trialsThisWeek, 1, 'Bea, whose first class is tomorrow');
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

test('Trials this week counts the trials of today and the six days after it, by the school\'s day', async () => {
  await kit.wipe();
  const trials = async (query: string) => (await today(query)).trialsThisWeek;
  const book = async (key: string, at: string, over: { school?: string; status?: string; klass?: string } = {}) => {
    const klass = await kit.klass({ at: new Date(at), school: over.school || 'verona', title: 'Tigers', status: over.klass || 'scheduled' });
    await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, $3)`, [klass, await lead(key, { location_id: over.school || 'verona' }), over.status || 'booked']);
  };
  // Today is Wednesday, March 10, 2027 in Chicago. The clocks change on March 14, so the last day is on summer time.
  const asOf = 'asOf=2027-03-10&side=lvlup';
  assert.equal(await trials(asOf), 0);
  await book('Yesterday', '2027-03-09T18:00:00-06:00');
  assert.equal(await trials(asOf), 0, 'a class before today is not coming');
  await book('Tonight', '2027-03-10T23:30:00-06:00'); // already March 11 in London
  await book('Morning', '2027-03-10T00:15:00-06:00');
  assert.equal(await trials(asOf), 2, 'today counts from its first minute to its last, by the school\'s clock');
  await book('LastDay', '2027-03-16T23:30:00-05:00'); // today + 6, late in the evening
  assert.equal(await trials(asOf), 3, 'the sixth day after today is in');
  await book('DaySeven', '2027-03-17T00:15:00-05:00'); // today + 7, just after midnight at the school
  assert.equal(await trials(asOf), 3, 'the seventh day after today is out');
  await book('Waiting', '2027-03-12T17:00:00-06:00', { status: 'waitlist' });
  assert.equal(await trials(asOf), 4, 'a place on the waiting list is on the list of first classes, so it counts');
  await book('Canceled', '2027-03-12T17:00:00-06:00', { status: 'cancelled' });
  await book('ClassOff', '2027-03-13T10:00:00-06:00', { klass: 'cancelled' });
  await book('Came', '2027-03-11T17:00:00-06:00', { status: 'no_show' });
  assert.equal(await trials(asOf), 4, 'a canceled booking, a canceled class and a missed class are not coming');
  // A lead that was merged into another one is counted once, as the lead that was kept.
  await book('Twin', '2027-03-12T18:00:00-06:00');
  assert.equal(await trials(asOf), 5);
  await kit.pool.query(`update leads set merged_into_id = $2, merged_at = now(), merged_by = 'owner@example.test' where id = $1`, [id.Twin, id.Tonight]);
  assert.equal(await trials(asOf), 4);
  // A trial with a date and no class (Book a trial on the Leads page) counts on its date, once.
  await lead('DateOnly', { pipeline_status: 'trial_booked', trial_on: '2027-03-15' });
  assert.equal(await trials(asOf), 5);
  await lead('DateLater', { pipeline_status: 'trial_booked', trial_on: '2027-03-17' });
  await lead('DateBefore', { pipeline_status: 'trial_booked', trial_on: '2027-03-09' });
  await lead('NoDate', { pipeline_status: 'trial_booked' });
  assert.equal(await trials(asOf), 5, 'a date outside the seven days, or no date at all, is not counted');
  // A lead whose class is in the seven days is counted by the class, not a second time by the date on the lead.
  await kit.pool.query(`update leads set pipeline_status = 'trial_booked', trial_on = '2027-03-10' where id = $1`, [id.Morning]);
  assert.equal(await trials(asOf), 5);
  // One school is its own number, and the other side has none of these.
  await book('Waunakee', '2027-03-11T17:00:00-06:00', { school: 'waunakee' });
  assert.equal(await trials(asOf), 6);
  assert.equal(await trials('asOf=2027-03-10&locationId=verona'), 5);
  assert.equal(await trials('asOf=2027-03-10&locationId=waunakee'), 1);
  assert.equal(await trials('asOf=2027-03-10&side=goninja'), 0);
  // The window moves with the day: a week later the class of the 17th and the trial dated the 17th are what is left.
  assert.equal(await trials('asOf=2027-03-17&side=lvlup'), 2);
});

test('the number on Today is the number the list of first classes gives for the next 7 days', async () => {
  await kit.wipe();
  const list = async (query = 'side=lvlup') => {
    const res = await kit.api('GET', '/v1/leads/first-classes?' + query, undefined, owner());
    assert.equal(res.status, 200, res.text);
    return res.json as any;
  };
  const book = async (key: string, hours: number, school = 'verona', status = 'booked') => kit.pool.query(
    `insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, $3)`, [await kit.klass({ hours, school, title: 'Tigers' }), await lead(key, { location_id: school }), status]);
  await book('Soon', 26);
  await book('Wait', 50, 'verona', 'waitlist');
  await book('Far', 24 * 12);
  await book('Off', 30, 'verona', 'cancelled');
  await book('West', 28, 'waunakee');
  const [all, verona] = [await list(), await list('side=lvlup&locationId=verona')];
  assert.deepEqual([all.rows.length, all.thisWeek, verona.thisWeek], [4, 3, 2]);
  assert.equal((await today('side=lvlup')).trialsThisWeek, all.thisWeek);
  assert.equal((await today('side=lvlup&locationId=verona')).trialsThisWeek, verona.thisWeek);
});
