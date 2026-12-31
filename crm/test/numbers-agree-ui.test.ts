/**
 * Numbers two pages show for the same thing read the same, and a number that counts something else
 * says so. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, openDesk, type Reply } from './live-desk-harness.ts';
import { full, ok, TODAY } from './live-desk-fixtures.ts';

const text = (html: string) => html.slice(html.indexOf('<main')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

/* ---- (a) away 14 days: Today and Retention Radar ---- */

const quiet = (n: number, name: string, over: Record<string, unknown> = {}) => ({ memberId: id(n), name, locationId: 'waunakee', schoolLabel: 'LVLUP Waunakee', program: 'Taekwondo', rank: 'Orange Belt', daysSince: 20, lastCheckinOn: '2026-12-01', risk: 'urgent', riskLabel: '14+ days absent', snoozed: false, template: { subject: 'We miss you', text: 'We have missed you in class.' }, ...over });
// Seven in the risk group "urgent": the page used to show that number. Six are away, by the rule Today uses, and two have no class on record.
const SUMMARY = { all: 9, urgent: 7, warning: 1, newMember: 1, holdReturn: 0, snoozed: 0, away: 6, noClass: 2, bySchool: [{ locationId: 'waunakee', label: 'LVLUP Waunakee', all: 9, urgent: 7, warning: 1, newMember: 1, holdReturn: 0, snoozed: 0, away: 6, noClass: 2 }] };
const radar = (path: string, query?: URLSearchParams): Reply | undefined => {
  if (path !== '/v1/retention-radar') return undefined;
  const bucket = query?.get('bucket') || 'all';
  const rows = bucket === 'no_class' ? [quiet(2, 'Bo Never', { lastCheckinOn: null, daysSince: 40, riskLabel: 'No class on record' })] : [quiet(1, 'Ana Quiet')];
  return ok({ rows, summary: SUMMARY, asOf: TODAY, thresholds: {}, charged: false });
};
const desk = (hash: string) => bootDesk(hash, (path, _body, _method, query) => radar(path, query) || full(path), 1180, '10:00');

test('Today and Retention Radar say the same number of students away 14 days or more', async () => {
  const today = desk('#today');
  await today.settle();
  assert.match(text(today.html()), /6 students have been away 14 days or more/);
  assert.match(text(today.html()), /2 students have no class on record/);

  const page = desk('#radar');
  await page.settle();
  const words = text(page.html());
  assert.match(words, /6 Away 14\+ days/);
  assert.match(words, /2 No class on record/);
  assert.doesNotMatch(words, /7 Away 14\+ days|7 14\+ days/, 'not the risk group, which counted other students');
  assert.match(page.html(), /data-act="rr-bucket" data-id="no_class">No Class On Record</);
});

test('the list of students with no class on record is asked for by its own name', async () => {
  const asked: string[] = [];
  const page = bootDesk('#radar', (path, _body, _method, query) => { if (path === '/v1/retention-radar') asked.push(query?.get('bucket') || ''); return radar(path, query) || full(path); }, 1180, '10:00');
  await page.settle();
  page.click('rr-bucket', { 'data-id': 'no_class' });
  await page.settle();
  assert.ok(asked.includes('no_class'));
  assert.match(text(page.html()), /Bo Never .*No class on record/);
});

/* ---- (c) active: the Members list and Today ---- */

const who = (n: number, firstName: string, over: Record<string, unknown> = {}) => ({
  id: id(n), school: 'waunakee', firstName, lastName: 'Sample', age: 9, belt: 'Orange', beltOrder: 201, program: 'Taekwondo', plan: 'Standard', status: 'active', backOn: '', leavingOn: '', canceledOn: '',
  parent: 'Pat Sample', phone: '6085550101', email: 'pat@example.test', since: '2025-01-05', isNew: false, birthdayOn: '', lastClassOn: TODAY, awayDays: 0, classes30: 8, sinceBelt: 3, training: true, ...over,
});
const PEOPLE = [
  who(1, 'Ana'), who(2, 'Ben'), who(3, 'Cal', { training: false, plan: '' }),          // active on file, no membership that trains today
  who(4, 'Dot', { status: 'trial' }),                                                    // the file says trial, and the membership is paid
  who(5, 'Eli', { status: 'trial', training: false }), who(6, 'Fay', { status: 'hold', training: undefined, backOn: TODAY }),
];
async function members(hash = '#members') {
  const page = await openDesk(hash, full, (call, query) => {
    if (call.path !== '/v1/desk/members-list') return undefined;
    if (query.get('cards')) return ok({ cardProblems: {}, nextPayments: {}, charges: false });
    return ok({ today: TODAY, seesMoney: false, canDownload: false, canceled: 0, charges: false, members: query.get('view') === 'canceled' ? [] : PEOPLE });
  }, 1440);
  const names = () => [...page.html().matchAll(/class="ml-name"[^>]*>(\w+)/g)].map(row => row[1]);
  const lists = () => Object.fromEntries([...page.html().matchAll(/data-act="ml-list" data-view="([^"]*)"[^>]*>([^<]*)<span class="ml-n">(\d+)</g)].map(row => [row[2].trim(), Number(row[3])]));
  return { page, names, lists };
}

test('Active on Members is who trains today, and an active file with no membership has its own list', async () => {
  const { page, names, lists } = await members();
  assert.deepEqual(names(), ['Ana', 'Ben', 'Dot']);
  assert.deepEqual([lists().Active, lists().Trial, lists()['On hold'], lists()['Not training now']], [3, 1, 1, 1]);
  await page.click('ml-list', { 'data-view': 'not-training' });
  assert.deepEqual(names(), ['Cal']);
  assert.equal(page.where(), '#members/not-training');
  await page.click('ml-list', { 'data-view': 'trial' });
  assert.deepEqual(names(), ['Eli']);
});

/* ---- (d) the Leads count in the side menu ---- */

test('the side menu shows the number of new leads on Leads only, not on Members too', async () => {
  for (const width of [1440, 1100]) {
    const page = bootDesk('#today', full, width);
    await page.settle();
    // Closed, the People group carries the count of the rows inside it.
    const shut = page.html().slice(0, page.html().indexOf('<main'));
    assert.match(shut, /data-group="people"[^>]*>(?:(?!<\/button>).)*<span class="nav-badge">\d+</s, 'People has the count while closed at ' + width);
    await page.click('menu-group', { 'data-group': 'people' });
    await page.settle();
    const html = page.html();
    const rail = html.slice(0, html.indexOf('<main'));
    const leads = /data-act="member-stage" data-stage="leads"[^>]*>(?:(?!<\/button>).)*<span class="nav-badge">(\d+)</s.exec(rail);
    assert.ok(leads, 'Leads has its count at ' + width);
    const membersButton = /<button type="button" class="railbtn[^"]*" data-act="tab" data-tab="people"[^>]*>((?:(?!<\/button>).)*)<\/button>/s.exec(rail);
    assert.ok(membersButton, 'Members is in the side menu at ' + width);
    assert.doesNotMatch(membersButton![1], /nav-badge/, 'no count on Members at ' + width);
  }
});

test('on a phone Leads has no button in the bar, so Members keeps the count', async () => {
  const page = bootDesk('#today', full, 390);
  await page.settle();
  assert.match(page.html(), /class="navbtn[^"]*" data-act="tab" data-tab="people"[^>]*><span class="nav-ico">(?:(?!<\/span><span>).)*<span class="nav-badge">\d+</s);
});
