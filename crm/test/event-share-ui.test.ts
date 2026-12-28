/** The link staff copy for an event is the server's, or there is none. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EVENT, full, ok } from './live-desk-fixtures.ts';
import { openDesk } from './live-desk-harness.ts';

const URL = 'https://lvlupma.com/events/winter-clinic-2027-01-20';
const ROW = {
  id: EVENT, title: 'Winter Clinic', name: 'Winter Clinic', type: 'clinic', eventType: 'clinic', date: '2027-01-20', endDate: '2027-01-20', time: '', locationId: 'waunakee', brand: 'lvlup',
  capacity: 10, registered: 0, memberPriceCents: 5000, nonMemberPriceCents: 6500, tiers: [], published: true, slug: 'winter-clinic-2027-01-20', publicUrl: URL, audience: 'public', membersOnly: false, bookOnGoNinja: false,
};
const desk = async (more: Record<string, unknown> = {}, focus = true) => {
  const page = await openDesk('#events', path => (path === '/v1/desk/events' ? ok({ charges: false, payOnlineSchools: ['waunakee'], events: [{ ...ROW, ...more }] }) : full(path)),
    call => (call.method === 'PATCH' ? ok({ persisted: true, event: { published: true } }) : undefined));
  if (focus) await page.click('event-jump', { 'data-id': EVENT });
  return page;
};

test('the link is the one the server saved, and copying it copies that', async () => {
  const page = await desk();
  assert.match(page.html(), new RegExp(`data-act="copy-event-link" data-url="${URL}"`));
  assert.match(page.html(), /class="event-qr"/);
  assert.doesNotMatch(page.text(), /Free online|No link yet/);
  const copied: string[] = [];
  (page.context.navigator as any).clipboard = { writeText: async (text: string) => { copied.push(text); } };
  await page.tap('copy-event-link', 'Copy link');
  assert.deepEqual(copied, [URL]);
  assert.match(page.text(), /Link copied\./);
});

test('with no saved link nothing is made up: no address, no button, no code to scan', async () => {
  for (const more of [{ slug: '', publicUrl: '' }, { published: false, publicUrl: '' }]) {
    for (const page of [await desk(more), await desk(more, false)]) {
      assert.match(page.text(), /No link yet\. Publish this event to get one\./);
      assert.doesNotMatch(page.html(), /lvlupma\.com\/events|goninja\.net\/events|data-act="copy-event-link"|class="event-qr"/);
    }
  }
});

test('a Go Ninja camp says where it is booked, a free event warns, and a members event says so', async () => {
  const camp = await desk({ publicUrl: '', bookOnGoNinja: true, locationId: 'goninjaW', brand: 'goninja' });
  assert.match(camp.text(), /Families book this one on goninja\.net\./);
  assert.doesNotMatch(camp.html(), /data-act="copy-event-link"/);
  const FREE = /Free online: anyone with this link can sign up\./;
  assert.match((await desk({ nonMemberPriceCents: 0 })).text(), FREE);
  assert.match((await desk({ tiers: [{ id: 't1', name: 'Watch', amountCents: 0, memberOnly: false }] })).text(), FREE);
  assert.doesNotMatch((await desk({ nonMemberPriceCents: 0, tiers: [{ id: 't1', name: 'Half', amountCents: 3000, memberOnly: false }] })).text(), FREE);
  const members = await desk({ membersOnly: true, nonMemberPriceCents: 0 });
  assert.match(members.text(), /Members only\. Guests are told to sign in to the member app\./);
  assert.doesNotMatch(members.text(), FREE);
});

test('the editor has a Members only box that shows what is saved and is sent with the event', async () => {
  assert.match((await desk({ audience: 'members' })).html(), /id="event-members" type="checkbox" checked>Members only/);
  const page = await desk();
  assert.match(page.html(), /id="event-members" type="checkbox">Members only/);
  const doc = page.context.document as any;
  const [find, get] = [doc.querySelector, doc.getElementById];
  Object.assign(page.fields, { 'event-name': 'Winter Clinic', 'event-date': '2027-01-20', 'event-type': 'clinic', 'event-location': 'waunakee' });
  for (const [checked, audience] of [[true, 'members'], [false, 'public']] as const) {
    doc.querySelector = (selector: string) => (selector === '.event-editor' ? {} : find(selector));
    doc.getElementById = (id: string) => (id === 'event-members' ? { checked } : get(id));
    await page.click('event-jump', { 'data-id': EVENT });
    await page.click('event-save');
    assert.equal(page.sent.at(-1)!.body.audience, audience);
  }
});
