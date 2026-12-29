/** The Leads and Trials lists on a real database: stage, counts, source filters, plain labels, search, sort, and the two sides. Invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceGroup, sourceLabel } from '../src/lead-source.ts';
import { leadNames } from '../src/lead-stage.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit;
const id: Record<string, string> = {};
const owner = () => kit.login('owner');
const desk = () => kit.login('front_desk', ['verona']);

async function lead(key: string, over: Record<string, unknown> = {}) {
  const row = {
    location_id: 'verona', guardian_name: `Parent ${key}`, first_name: key, last_name: 'Sample', child_name: `${key} Sample`, child_age: '7',
    email: `${key.toLowerCase()}@example.test`, phone: null, source: 'lvlupma.com', pipeline_status: 'new', created_at: '2027-01-05T15:00:00Z', ...over,
  } as Record<string, unknown>;
  const cols = Object.keys(row);
  id[key] = String((await kit.one(`insert into leads (${cols.join(', ')}) values (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).id);
  return id[key];
}
const list = async (query: string, token = owner()) => {
  const res = await kit.api('GET', '/v1/members/pipeline?' + query, undefined, token);
  assert.equal(res.status, 200, res.text);
  return res.json as { counts: { leads: number; trials: number }; rows: any[] };
};
const names = (rows: any[]) => rows.map(row => row.name);

before(async () => {
  kit = await firstClassKit('crm_lead_pipeline_test', []);
  await lead('Ann', { created_at: '2027-01-01T15:00:00Z', phone: '(608) 555-0111' });
  await lead('Bea', { created_at: '2027-01-02T15:00:00Z' }); // has a first class, and a stage nobody moved
  await lead('Cal', { pipeline_status: 'trial_booked', source: 'meta_ad', created_at: '2027-01-03T15:00:00Z', guardian_name: 'Robin Quill', guardian_first_name: 'Robin', guardian_last_name: 'Quill' });
  await lead('Dee', { pipeline_status: 'trial_booked', source: 'join_page', created_at: '2027-01-04T15:00:00Z' });
  await lead('Eli', { pipeline_status: 'trial_attended', source: 'google_ad', created_at: '2027-01-05T15:00:00Z' });
  await lead('Fay', { source: 'gymdesk_visitor', first_name: null, last_name: null, child_name: 'Website signup', guardian_name: 'Website signup', created_at: '2027-01-06T15:00:00Z' });
  await lead('Gus', { location_id: 'goninjaW', source: 'goninja.net', created_at: '2027-01-07T15:00:00Z' });
  await lead('Hal', { source: 'desk', created_at: '2027-01-08T15:00:00Z' });
  await lead('Ivy', { location_id: 'waunakee', source: 'gymdesk_lead', created_at: '2027-01-09T15:00:00Z' });
  const soon = await kit.klass({ hours: 20, title: 'Tigers' });
  const later = await kit.klass({ hours: 90, title: 'Tigers' });
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked'), ($3, 'trial', $4, 'booked')`, [later, id.Bea, soon, id.Dee]);
});
after(async () => { await kit?.pool.end(); });

test('every source has a plain label and a filter it belongs under', () => {
  const seen = ['lvlupma.com', '', 'website', 'form:verona-trial', 'web-chat', 'join_page', 'meta_ad', 'facebook', 'google_ads', 'desk', 'staff', 'walk-in', 'gymdesk_visitor', 'gymdesk_lead', 'referral', 'goninja.net', 'chat', 'free-guide', 'booking-backup', 'party guest', 'zapier', 'some_new_source'];
  for (const source of seen) {
    assert.doesNotMatch(sourceLabel(source), /_/, source);
    assert.ok(sourceLabel(source).length > 0, source);
  }
  assert.equal(sourceLabel('gymdesk_visitor'), 'GymDesk sign-up');
  assert.equal(sourceLabel('gymdesk_lead'), 'GymDesk lead');
  assert.equal(sourceLabel('some_new_source'), 'Some new source');
  assert.deepEqual(['join_page', 'form:x', 'meta_ad', 'google', 'desk', 'gymdesk_visitor', 'referral'].map(sourceGroup), ['website', 'website', 'meta', 'google', 'desk', 'gymdesk', 'referral']);
});

test('one name in both boxes is the student, and a placeholder is no name', () => {
  assert.deepEqual([leadNames({ child_name: 'Kit Doe', guardian_name: 'Kit Doe' }).student, leadNames({ child_name: 'Kit Doe', guardian_name: 'Kit Doe' }).parent], ['Kit Doe', '']);
  assert.equal(leadNames({ child_name: 'Website signup', guardian_name: 'Website Signup' }).unnamed, true);
  assert.equal(leadNames({ child_name: '', guardian_name: 'Pat Doe' }).parent, 'Pat Doe');
});

test('a lead with a first class booked is under Trials and not under Leads, and each count is the number of rows listed', async () => {
  const leads = await list('status=leads&side=lvlup');
  const trials = await list('status=trials&side=lvlup');
  assert.deepEqual(names(leads.rows).sort(), ['Ann Sample', 'Hal Sample', 'Ivy Sample', 'No name yet']);
  assert.deepEqual(names(trials.rows).sort(), ['Bea Sample', 'Cal Sample', 'Dee Sample', 'Eli Sample']);
  assert.equal(leads.counts.leads, leads.rows.length);
  assert.equal(trials.counts.trials, trials.rows.length);
  assert.equal(trials.rows.find(row => row.name === 'Bea Sample').pipelineStatus, 'trial_booked');
  const both = [...names(leads.rows), ...names(trials.rows)];
  assert.equal(new Set(both).size, both.length, 'nobody is in both lists');
});

test('the source filters each list their own leads, and a website trial is never under Meta', async () => {
  const of = async (source: string, status = 'trials') => names((await list(`status=${status}&side=lvlup&source=${source}`)).rows).sort();
  assert.deepEqual(await of('meta'), ['Cal Sample']);
  assert.deepEqual(await of('google'), ['Eli Sample']);
  assert.deepEqual(await of('website'), ['Bea Sample', 'Dee Sample']);
  assert.deepEqual(await of('desk', 'leads'), ['Hal Sample']);
  assert.deepEqual(await of('gymdesk', 'leads'), ['Ivy Sample', 'No name yet']);
  assert.deepEqual(await of('gymdesk'), []);
  assert.equal((await kit.api('GET', '/v1/members/pipeline?status=leads&source=nope', undefined, owner())).status, 400);
});

test('no badge is a raw code', async () => {
  const rows = [...(await list('status=leads')).rows, ...(await list('status=trials')).rows];
  const badges = Object.fromEntries(rows.map(row => [row.source, row.sourceBadge]));
  assert.deepEqual(badges, {
    'lvlupma.com': 'lvlupma.com', desk: 'Front desk', gymdesk_visitor: 'GymDesk sign-up', gymdesk_lead: 'GymDesk lead', 'goninja.net': 'goninja.net',
    meta_ad: 'Meta', join_page: 'Join page', google_ad: 'Google',
  });
  const fay = rows.find(row => row.id === id.Fay);
  assert.deepEqual([fay.name, fay.guardianName], ['No name yet', null]);
});

test('search finds a lead by student, parent, email and phone', async () => {
  const find = async (q: string, status = 'leads', token = owner()) => names((await list(`status=${status}&q=${encodeURIComponent(q)}`, token)).rows);
  assert.deepEqual(await find('ann sam'), ['Ann Sample']);
  assert.deepEqual(await find('robin quill', 'trials'), ['Cal Sample']);
  assert.deepEqual(await find('hal@example'), ['Hal Sample']);
  assert.deepEqual(await find('555-0111'), ['Ann Sample']);
  assert.deepEqual(await find('(608) 555 0111'), ['Ann Sample']);
  assert.deepEqual(await find('zzz'), []);
  const coach = kit.login('coach', ['verona']);
  assert.deepEqual(await find('5550111', 'leads', coach), [], 'a coach does not search contact details');
  assert.deepEqual(await find('hal@example', 'leads', coach), []);
  assert.deepEqual(await find('hal', 'leads', coach), ['Hal Sample']);
  // The count stays the size of the stage, so the tab does not change while somebody types.
  assert.equal((await list('status=leads&side=lvlup&q=ann')).counts.leads, 4);
});

test('sort by newest, oldest, name and next step', async () => {
  const order = async (sort: string, status = 'leads') => names((await list(`status=${status}&side=lvlup&sort=${sort}`)).rows);
  assert.deepEqual(await order('newest'), ['Ivy Sample', 'Hal Sample', 'No name yet', 'Ann Sample']);
  assert.deepEqual(await order('oldest'), ['Ann Sample', 'No name yet', 'Hal Sample', 'Ivy Sample']);
  assert.deepEqual(await order('name', 'trials'), ['Bea Sample', 'Cal Sample', 'Dee Sample', 'Eli Sample']);
  // The soonest first class first, then the ones with no class on the calendar, newest first.
  assert.deepEqual(await order('next', 'trials'), ['Dee Sample', 'Bea Sample', 'Eli Sample', 'Cal Sample']);
  assert.equal((await kit.api('GET', '/v1/members/pipeline?status=leads&sort=nope', undefined, owner())).status, 400);
});

test('LVLUP with every school chosen lists no Go Ninja lead, and the reverse', async () => {
  assert.equal(names((await list('status=leads&side=lvlup')).rows).includes('Gus Sample'), false);
  const ninja = await list('status=leads&side=goninja');
  assert.deepEqual(names(ninja.rows), ['Gus Sample']);
  assert.deepEqual(ninja.counts, { ...ninja.counts, leads: 1, trials: 0 });
  assert.equal((await kit.api('GET', '/v1/members/pipeline?status=leads&side=goninja&locationId=verona', undefined, owner())).status, 400);
  assert.deepEqual(names((await list('status=leads&side=lvlup', desk())).rows).sort(), ['Ann Sample', 'Hal Sample', 'No name yet'], 'a one-school login keeps its school');
  assert.deepEqual((await list('status=leads&side=goninja', desk())).rows, []);
});

test('a lead that was merged into another one is in no list and no count', async () => {
  await kit.pool.query(`update leads set merged_into_id = $2, merged_at = now(), merged_by = 'owner@example.test' where id = $1`, [id.Hal, id.Ann]);
  const leads = await list('status=leads&side=lvlup');
  assert.deepEqual(names(leads.rows).sort(), ['Ann Sample', 'Ivy Sample', 'No name yet']);
  assert.equal(leads.counts.leads, 3);
  await kit.pool.query(`update leads set merged_into_id = null, merged_at = null, merged_by = null where id = $1`, [id.Hal]);
});
