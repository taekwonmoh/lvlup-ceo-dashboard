/** New Message on the live desk: leads and trials in the search, marked, while the switch is on. Invented people, a stubbed server. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { full, ok } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const ROSTER = [{ id: id(1), firstName: 'Skyla', lastName: 'Alder', locationId: 'waunakee', status: 'trial' }];
const FOUND = [
  { id: id(1), kind: 'student', name: 'Skyla Alder', locationId: 'waunakee', status: 'trial', rank: '', parent: '' },
  { id: id(2), kind: 'lead', name: 'Sky Lee', locationId: 'waunakee', status: 'new', rank: null, parent: 'Robin Lee' },
  { id: id(3), kind: 'lead', name: 'Skip Moss', locationId: 'verona', status: 'trial_booked', rank: null, parent: 'Jo Moss' },
  { id: id(4), kind: 'lead', name: 'Skeet Oak', locationId: 'goninjaW', status: 'new', rank: null, parent: 'Max Oak' },
];

/** What GET /v1/leads/:id answers for one lead, as much as the profile needs to draw its Message button. */
const leadPage = (stage: string) => ({
  lead: { id: id(2), locationId: 'waunakee', school: 'LVLUP Waunakee', side: 'lvlup', stage, stageLabel: stage === 'new' ? 'New lead' : 'First class booked', name: 'Sky Lee', unnamed: false,
    studentName: 'Sky Lee', studentFirst: 'Sky', studentLast: 'Lee', parentName: 'Robin Lee', parentFirst: 'Robin', parentLast: 'Lee', birthDate: null, age: 7, ageFrom: 'typed', ageText: null,
    email: 'robin.lee@example.test', secondaryEmail: null, phone: '+16085550177', source: 'lvlupma.com', sourceLabel: 'lvlupma.com', sourceGroup: 'website', createdAt: '2027-01-02T16:00:00.000Z', created: 'Sat, Jan 2 at 10:00 AM',
    trialOn: null, memberId: null, mergedInto: null, mergedFrom: [] },
  tags: [], notes: [], firstClass: null, requests: [], history: [], messages: [], can: { contact: true, edit: false, note: false, message: true },
});

async function desk(o: { on?: boolean; canEnroll?: boolean; hash?: string; stage?: string } = {}) {
  const asked: URLSearchParams[] = [];
  const me = { role: 'admin', platformRole: 'owner', email: 'kim@example.test', name: 'Kim Ortega', locationIds: [], allSchools: true, canFinance: true, moneySchools: null, canEnroll: o.canEnroll !== false,
    sides: { list: ['both', 'lvlup', 'goninja'], start: 'lvlup', goninja: ['goninjaW', 'goninjaV'], lvlup: ['waunakee', 'eastmad', 'verona', 'deforest'], afterSchool: ['goninjaW'], camps: [] },
    access: { revenue: true, billing: true, payroll: false, reports: true, pos: true, events: true, messaging: true, settings: true } };
  const page = await openDesk(o.hash || '#messages', full, (call: Sent, query): Reply | undefined => {
    if (call.path === '/v1/leads/' + id(2)) return ok(leadPage(o.stage || 'new'));
    if (call.path === '/v1/health') return ok({ staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
    if (call.path === '/v1/me' || call.path === '/v1/staff/me') return ok(me);
    if (call.path === '/v1/crm-flags') return ok({ flags: { message_leads: o.on !== false } });
    if (call.path === '/v1/members') return ok({ members: ROSTER });
    // The server keeps to the school and the side. Here every row comes back, so the page has to keep to them too.
    if (call.path === '/v1/members/search') { asked.push(query); return ok({ members: query.get('leads') === '1' ? FOUND : FOUND.slice(0, 1), more: false }); }
    if (call.path === '/v1/messages/send') {
      return ok({ channel: call.body.channel, readyIds: call.body.memberIds, held: [], batchSize: 20, deliveryOn: true, testMode: false, quietHours: false, sample: { name: 'Sky', subject: '', text: 'Hi' },
        recipients: call.body.memberIds.map((memberId: string) => ({ memberId, name: 'Sky', to: [{ address: '+16085550177', name: 'Robin Lee', relation: 'Parent', on: true }] })) });
    }
    return undefined;
  });
  const type = async (words: string) => { page.typeInto('aud-query', words); await page.settle(); };
  return { ...page, type, asked };
}

test('the search asks for leads, and each one is marked Lead or Trial with the school', async () => {
  const page = await desk();
  assert.match(page.text(), /Search students, leads and trials/);
  await page.type('sk');
  assert.equal(page.asked[page.asked.length - 1].get('leads'), '1');
  const row = (name: string) => new RegExp(`data-act="aud-basket"[^>]*data-name="${name}"[^>]*>[\\s\\S]*?</button>`).exec(page.html())![0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  assert.match(row('Sky Lee'), /Sky Lee Lead .*Waunakee/);
  assert.match(row('Skyla Alder'), /Skyla Alder Trial .*Waunakee/, 'a student on a trial is marked too');
  assert.deepEqual([page.asked[page.asked.length - 1].get('locationId'), page.asked[page.asked.length - 1].get('side')], ['waunakee', 'lvlup']);
  assert.doesNotMatch(page.html(), /data-name="Skip Moss"/, 'the page is on one school, so a lead of another school is not there');
  await page.click('aud-school', { 'data-id': 'verona' });
  assert.match(row('Skip Moss'), /Skip Moss Trial .*Verona/);
  assert.doesNotMatch(page.html(), /data-name="Skeet Oak"/, 'the LVLUP side shows no Go Ninja lead');
});

test('a picked lead stays marked, and the review sends the lead through the usual path', async () => {
  const page = await desk();
  await page.type('sky lee');
  await page.tap('aud-basket', 'Sky Lee');
  assert.match(page.text(), /Recipients · 1/);
  assert.match(/class="basket-chip">[\s\S]*?<\/span><\/span>|class="basket-chip">[\s\S]*?<\/button>/.exec(page.html())![0], /Sky Lee <span class="meta">Lead<\/span>/);
  assert.match(page.text(), /Review text to 1 person/);
  page.fields['msg-body'] = 'See you at five.';
  await page.click('msg-send');
  const post = page.posts('/v1/messages/send')[0];
  assert.deepEqual(post.body.memberIds, [id(2)]);
  assert.equal(post.body.confirm, undefined, 'the review sends nothing');
  assert.match(page.text(), /Text 1 family\?/);
});

const chip = (html: string) => (/class="basket-chip">[\s\S]*?<\/button>/.exec(html) || [''])[0];

test('Message on a lead\'s profile marks the recipient as a lead, like one picked from the search', async () => {
  const page = await desk({ hash: '#lead/' + id(2) });
  assert.match(page.html(), /data-act="lp-message"/);
  await page.click('lp-message');
  assert.match(page.text(), /Recipients · 1/);
  assert.match(chip(page.html()), /Sky Lee \(parent Robin Lee\) <span class="meta">Lead<\/span>/);
  assert.match(page.text(), /Review text to 1 person/, 'a lead is a person, not a student');
  assert.equal(page.posts('/v1/messages/send').length, 0, 'opening it sends nothing');
  page.fields['msg-body'] = 'See you at five.';
  await page.click('msg-send');
  assert.deepEqual(page.posts('/v1/messages/send')[0].body.memberIds, [id(2)], 'the lead goes through the usual path');
  // A lead with a first class is marked Trial, the word the search uses for that stage.
  const trial = await desk({ hash: '#lead/' + id(2), stage: 'trial_booked' });
  await trial.click('lp-message');
  assert.match(chip(trial.html()), /Sky Lee \(parent Robin Lee\) <span class="meta">Trial<\/span>/);
  // While leads cannot be messaged the chip is as it was: no mark is added.
  const off = await desk({ hash: '#lead/' + id(2), on: false });
  await off.click('lp-message');
  assert.match(chip(off.html()), /Sky Lee \(parent Robin Lee\)/);
  assert.doesNotMatch(chip(off.html()), /class="meta"/);
});

test('with the switch off, or for a login that does not work with leads, the box is as it was', async () => {
  for (const page of [await desk({ on: false }), await desk({ canEnroll: false })]) {
    assert.match(page.text(), /Search students /);
    assert.doesNotMatch(page.text(), /leads and trials/);
    await page.type('sk');
    assert.equal(page.asked[page.asked.length - 1].get('leads'), null);
    assert.doesNotMatch(page.html(), /class="badge">(Lead|Trial)</);
    assert.doesNotMatch(page.html(), /Sky Lee/);
  }
});
