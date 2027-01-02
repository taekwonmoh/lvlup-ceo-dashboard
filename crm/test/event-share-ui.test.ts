/** The link staff copy for an event is the server's, or there is none. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { EVENT, full, ok } from './live-desk-fixtures.ts';
import { openDesk } from './live-desk-harness.ts';

const URL = 'https://lvlupma.com/events/winter-clinic-2027-01-20';
/** The price note is only for an event that is not over. Keep the clinic ahead of today. */
const DAY = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
const ROW = {
  id: EVENT, title: 'Winter Clinic', name: 'Winter Clinic', type: 'clinic', eventType: 'clinic', date: DAY, endDate: DAY, time: '', locationId: 'waunakee', brand: 'lvlup',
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
  for (const [more, how] of [[{ slug: '', publicUrl: '' }, /No link yet\. Open this event and save it to get one\./], [{ published: false, publicUrl: '' }, /No link yet\. Publish this event to get one\./]] as const) {
    for (const page of [await desk(more), await desk(more, false)]) {
      assert.match(page.text(), how);
      assert.doesNotMatch(page.html(), /lvlupma\.com\/events|goninja\.net\/events|data-act="copy-event-link"|class="event-qr"/);
    }
  }
});

test('a Go Ninja camp that goninja.net sells says so, a free event warns, and a members event says so', async () => {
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

const BLANK = { memberPriceCents: null, nonMemberPriceCents: null, pays: { member: null, guest: null }, noPrice: ['member', 'guest'] };
test('an event with no price says so on the list and on its page, and is made free with one button and one question', async () => {
  for (const focus of [false, true]) {
    const page = await desk(BLANK, focus);
    assert.match(page.text(), /No price set\. Families cannot sign up yet\./);
    assert.doesNotMatch(page.text(), /Free online/);
    const asked: string[] = [];
    let answer = false;
    (page.context as any).confirm = (words: string) => { asked.push(words); return answer; };
    await page.tap('event-free', 'Make it free');
    assert.deepEqual([asked, page.sent.length], [['Make Winter Clinic free? Families can then sign up and pay nothing.'], 0]);
    answer = true;
    await page.tap('event-free', 'Make it free');
    assert.deepEqual([page.sent.at(-1)!.method, page.sent.at(-1)!.path, page.sent.at(-1)!.body], ['PATCH', '/v1/events/admin/' + EVENT, { free: true }]);
  }
});

test('one blank price says who pays what, or who cannot sign up, and a set price says nothing', async () => {
  assert.match((await desk({ nonMemberPriceCents: null, pays: { member: 5000, guest: 5000 }, noPrice: [] })).text(), /No guest price set\. Guests pay \$50\.00\./);
  assert.match((await desk({ memberPriceCents: 0, nonMemberPriceCents: null, pays: { member: 0, guest: null }, noPrice: ['guest'] })).text(), /No guest price set\. Guests cannot sign up yet\./);
  assert.doesNotMatch((await desk({ memberPriceCents: 0, nonMemberPriceCents: null, pays: { member: 0, guest: null }, noPrice: ['guest'], membersOnly: true, audience: 'members' })).text(), /price set/i);
  for (const cents of [0, 5000]) assert.doesNotMatch((await desk({ memberPriceCents: cents, nonMemberPriceCents: cents, pays: { member: cents, guest: cents }, noPrice: [] })).text(), /No (guest |member )?price set/);
  assert.doesNotMatch((await desk({ ...BLANK, date: '2026-01-20', endDate: '2026-01-20' }, false)).html(), /data-act="event-free"/);
});

test('the editor shows a blank price as blank, warns, and saves it as blank, not as 0', async () => {
  const page = await desk(BLANK);
  await page.click('event-edit', { 'data-id': EVENT });
  assert.match(page.html(), /id="event-member-price" inputmode="decimal" placeholder="Not set" value=""/);
  assert.match(page.html(), /id="event-price-note"[^>]*>.*No price set\. Families cannot sign up yet\..*data-act="event-price-free"/);
  const doc = page.context.document as any;
  const find = doc.querySelector;
  Object.assign(page.fields, { 'event-name': 'Winter Clinic', 'event-date': '2027-01-20', 'event-type': 'clinic', 'event-location': 'waunakee' });
  for (const [typed, want] of [['', null], ['0', 0], ['0.00', 0], ['45', 4500], ['$1,045.50', 104550]] as const) {
    doc.querySelector = (selector: string) => (selector === '.event-editor' ? {} : find(selector));
    Object.assign(page.fields, { 'event-member-price': typed, 'event-guest-price': typed });
    await page.click('event-save');
    const body = page.sent.at(-1)!.body;
    assert.deepEqual([body.memberPriceCents, body.nonMemberPriceCents], [want, want], typed);
    await page.click('event-edit', { 'data-id': EVENT });
  }
});

test('the member app shows why there is no sign-up instead of a price and a button, and a spot already held stays', () => {
  const file = readFileSync(new globalThis.URL('../ui/member.js', import.meta.url), 'utf8');
  const part = file.slice(file.indexOf('  function eventPriceLabel('), file.indexOf('  function eventSignup(who, event) {'));
  const start = file.indexOf('  function eventSignup(who, event) {');
  const signup = file.slice(start, file.indexOf('\n  }\n', start) + 5);
  const kids = [{ id: 'k1', first: 'Riley' }];
  const make = new Function('rules', 'store', 'esc', 'studentsForEvent', 'eventSignedFor', 'whoIsComingEvent', 'eventWaiverPrompt', part + signup + 'return { label: eventPriceLabel, signup: eventSignup };');
  const app = (held: boolean) => make({ priceLabel: (cents: number) => '$' + cents / 100 }, { eventSignups: held ? [{ eventId: 'e', personId: 'k1' }] : [], personId: 'k1' }, String, () => kids, () => held, () => '', () => '');
  const shut = { id: 'e', memberPriceCents: 0, signupNote: 'Sign-up opens soon' };
  assert.equal(app(false).label(shut), 'Sign-up opens soon');
  assert.equal(app(false).signup(kids[0], shut), '<div class="note">Sign-up opens soon</div>');
  assert.match(app(true).signup(kids[0], shut), /Riley is signed up\./);
  assert.equal(app(false).label({ ...shut, signupNote: '' }), 'Included');
});

test('a tournament with prices of its own never says that a price is missing: not by the link, not after a copy, and not in the editor', async () => {
  const own = { ...BLANK, type: 'tournament', eventType: 'tournament', tournamentOn: true, tournamentOpen: true, tournamentVisitors: true };
  const MISSING = /until a price is set|No price set|cannot sign up yet|data-act="event-(price-)?free"/;
  const page = await desk(own);
  assert.match(page.html(), /data-act="copy-event-link"/);
  assert.doesNotMatch(page.html(), MISSING);
  (page.context.navigator as any).clipboard = { writeText: async () => {} };
  await page.tap('copy-event-link', 'Copy link');
  assert.match(page.text(), /Link copied\./);
  assert.doesNotMatch(page.html(), MISSING);
  await page.click('event-edit', { 'data-id': EVENT });
  assert.match(page.html(), /id="event-member-price"/);
  assert.doesNotMatch(page.html(), MISSING);
  assert.match((await desk({ ...own, tournamentOpen: false })).text(), /Tournament sign-up is off\. Families are told to call the school\./);
  assert.match((await desk({ ...own, tournamentVisitors: false })).text(), /LVLUP students only\. They sign in to the member app\./);
  assert.match((await desk({ ...own, tournamentAta: true })).text(), /Out of our region\. Families register on the ATA site\./);
  assert.match((await desk({ ...own, tournamentOn: false })).text(), /No price set\. Families cannot sign up yet\./, 'an ordinary event still says it');
});
