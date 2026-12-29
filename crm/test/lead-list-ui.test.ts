/** The tools above the Leads and Trials lists on the live desk: search, sort and the source filters. Invented people. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { full, ok, stage } from './live-desk-fixtures.ts';
import { openDesk } from './live-desk-harness.ts';

const row = (id: string, name: string, over: Record<string, unknown> = {}) => ({ id, kind: 'lead', name, sourceBadge: 'lvlupma.com', pipelineStatus: 'new', source: 'lvlupma.com', locationId: 'waunakee', guardianName: 'Lee Fox', childAge: 7, trialOn: null, ...over });
const change = (id: string, value: string) => ({ target: { id, value, getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } });

async function desk(answer: (query: URLSearchParams) => unknown[]) {
  stage('leads');
  const asked: string[] = [];
  const page = await openDesk('#leads', full, (sent, query) => {
    if (sent.path !== '/v1/members/pipeline') return undefined;
    asked.push(query.toString());
    const rows = answer(query);
    return ok({ status: query.get('status'), readOnly: false, counts: { leads: 2, trials: 1, active: 0, hold: 0, canceled: 0 }, rows });
  });
  return { ...page, asked, last: () => new URLSearchParams(asked[asked.length - 1]) };
}

test('Leads has a search box and a sort list, and the server does the searching and the sorting', async () => {
  const page = await desk(query => (query.get('q') ? [row('l2', 'Zoe Fox')] : [row('l1', 'Nia Fox'), row('l2', 'Zoe Fox')]));
  assert.match(page.html(), /<input id="pipe-q" type="search"[^>]*placeholder="Name, parent, email or phone"/);
  assert.match(page.html(), /<select id="pipe-sort">[\s\S]*Newest first[\s\S]*Oldest first[\s\S]*Name[\s\S]*Next step/);
  assert.match(page.html(), /<a class="chip" href="#first-classes">First classes coming up<\/a><a class="chip" href="#lead-duplicates">Possible duplicates<\/a>/);
  page.typeInto('pipe-q', 'zoe');
  await page.settle();
  assert.equal(page.last().get('q'), 'zoe');
  assert.equal(page.last().get('status'), 'leads');
  assert.match(page.html(), /id="pipe-q"[^>]*value="zoe"/);
  assert.equal((page.html().match(/class="card pipe-card/g) || []).length, 1);
  assert.match(page.html(), /Zoe Fox/);
  page.fire('change', change('pipe-sort', 'next'));
  await page.settle();
  assert.equal(page.last().get('sort'), 'next');
  assert.equal(page.last().get('q'), 'zoe', 'the search stays while the order changes');
  assert.match(page.html(), /<option value="next" selected>Next step/);
});

test('a search with nobody in it says so in plain words', async () => {
  const page = await desk(query => (query.get('q') ? [] : [row('l1', 'Nia Fox')]));
  page.typeInto('pipe-q', 'nobody');
  await page.settle();
  assert.match(page.text(), /Nobody here matches\. Clear the search or pick All sources\./);
});

test('each source filter asks the server for its own leads, and only those rows are listed', async () => {
  const bySource: Record<string, unknown[]> = {
    meta: [row('m1', 'Mia Ad', { source: 'meta_ad', sourceBadge: 'Meta', pipelineStatus: 'trial_booked' })],
    google: [],
    website: [row('w1', 'Wes Web', { pipelineStatus: 'trial_booked' })],
    gymdesk: [row('g1', 'Gia Desk', { source: 'gymdesk_visitor', sourceBadge: 'GymDesk sign-up' })],
  };
  const page = await desk(query => bySource[query.get('source') || ''] || [row('m1', 'Mia Ad'), row('w1', 'Wes Web')]);
  stage('trials');
  await page.click('member-stage', { 'data-stage': 'trials' });
  assert.match(page.html(), /data-source="meta"[\s\S]*data-source="google"[\s\S]*data-source="website"[\s\S]*data-source="desk"[\s\S]*data-source="gymdesk"/);
  const shown = () => [...page.html().matchAll(/class="pipe-name"[^>]*><strong>([^<]+)</g)].map(hit => hit[1]);
  await page.click('pipe-source', { 'data-source': 'meta' });
  assert.equal(page.last().get('source'), 'meta');
  assert.deepEqual(shown(), ['Mia Ad']);
  await page.click('pipe-source', { 'data-source': 'google' });
  assert.deepEqual(shown(), []);
  await page.click('pipe-source', { 'data-source': 'website' });
  assert.deepEqual(shown(), ['Wes Web']);
  await page.click('pipe-source', { 'data-source': 'gymdesk' });
  assert.deepEqual(shown(), ['Gia Desk']);
  assert.match(page.html(), /class="badge origin">GymDesk sign-up</);
  assert.doesNotMatch(page.html(), />gymdesk_visitor</);
  stage('leads');
});

test('an answer that comes back late does not replace the list of what was typed after it', async () => {
  const page = await desk(query => [row('x', 'For ' + (query.get('q') || 'everyone'))]);
  page.typeInto('pipe-q', 'a');
  page.typeInto('pipe-q', 'ab');
  await page.settle();
  assert.match(page.html(), /For ab/);
  assert.doesNotMatch(page.html(), /For a</);
});
