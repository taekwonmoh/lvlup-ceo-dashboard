/**
 * What the page asks the server when somebody picks another school. Lists that are asked for every
 * school at once are not asked again, and nothing is asked that the page on screen does not draw.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { full, ok, TODAY } from './live-desk-fixtures.ts';

const RADAR = { rows: [], summary: { all: 0, urgent: 0, warning: 0, newMember: 0, holdReturn: 0, snoozed: 0, away: 0, noClass: 0, bySchool: [] }, asOf: TODAY, thresholds: {}, delivery: { email: '0', sms: '0' }, charged: false };

function desk(hash: string, radarFails = () => false) {
  const asked: string[] = [];
  const page = bootDesk(hash, (path, _body, method): Reply => {
    asked.push((method || 'GET') + ' ' + path);
    if (path === '/v1/retention-radar') return radarFails() ? { status: 500, body: {} } : ok(RADAR);
    if (path === '/v1/desk/family-requests') return ok({ requests: [], emails: [] });
    if (path === '/v1/desk/family-groups') return ok({ on: false });
    if (path === '/v1/family-holds') return ok({ holds: [] });
    return full(path);
  }, 1180, '10:00');
  return { page, asked, since: (from: number) => asked.slice(from) };
}

test('picking a school asks only for what belongs to the school, each thing once', async () => {
  const { page, asked, since } = desk('#today');
  await page.settle();
  for (const path of ['/v1/retention-radar', '/v1/desk/family-requests', '/v1/desk/family-groups']) assert.equal(asked.filter(row => row === 'GET ' + path).length, 1, path + ' at sign-in');

  let from = asked.length;
  page.click('school-pick', { 'data-id': 'waunakee' });
  await page.settle();
  let now = since(from);
  assert.deepEqual(now.filter((row, at) => now.indexOf(row) !== at), [], 'nothing twice');
  for (const path of ['/v1/retention-radar', '/v1/desk/family-requests', '/v1/desk/family-groups', '/v1/family-holds']) assert.ok(!now.includes('GET ' + path), path + ' is not asked again');
  for (const path of ['/v1/desk/today', '/v1/schedule/sessions', '/v1/first-classes/desk', '/v1/members/pipeline']) assert.ok(now.includes('GET ' + path), path + ' is the school\'s own');
  assert.ok(now.length <= 10, 'ten at most, and it was fourteen: ' + now.length);

  // The lists that were not asked again are still on the page.
  assert.doesNotMatch(page.html(), /The list of quiet students did not load/);

  from = asked.length;
  page.click('school-pick', { 'data-id': 'verona' });
  await page.settle();
  now = since(from);
  assert.ok(!now.includes('GET /v1/retention-radar'));
});

test('a list that did not load is asked for again on the next pick', async () => {
  let fails = true;
  const { page, asked, since } = desk('#today', () => fails);
  await page.settle();
  fails = false;
  const from = asked.length;
  page.click('school-pick', { 'data-id': 'waunakee' });
  await page.settle();
  assert.ok(since(from).includes('GET /v1/retention-radar'));
});

test('the page of a list still asks when a school is picked on it', async () => {
  const { page, asked, since } = desk('#radar');
  await page.settle();
  const from = asked.length;
  page.click('school-pick', { 'data-id': 'waunakee' });
  await page.settle();
  assert.ok(since(from).includes('GET /v1/retention-radar'), 'Retention Radar is on screen');
});

test('the holds list is asked for on the Leads page, where it is drawn', async () => {
  const { page, asked, since } = desk('#today');
  await page.settle();
  assert.ok(!asked.includes('GET /v1/family-holds'), 'not for the count in the menu');
  const from = asked.length;
  page.click('member-stage', { 'data-stage': 'leads' });
  await page.settle();
  assert.ok(since(from).includes('GET /v1/family-holds'));
});
