/** The public event page on the shared link, run against a stand-in page and a stand-in CRM. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = ['ui/rules.js', 'ui/preview-data.js', 'ui/event-pay.js', 'ui/event-page.js'].map(name => new vm.Script(readFileSync(join(root, name), 'utf8'), { filename: name }));
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
const EVENT = {
  slug: 'camp', name: 'Spring Camp', brand: 'lvlup', locationId: 'waunakee', eventType: 'camp', startsOn: '2027-03-22', endsOn: '2027-03-22', startTime: '18:30', endTime: '20:00',
  description: '', capacity: 10, registered: 1, memberPriceCents: 5000, nonMemberPriceCents: 6500, tiers: [], customFields: [], spotsDisplay: 'precise', audience: 'public', payment: { online: true },
};
const TIER = (id: string, name: string, amountCents: number, memberOnly = false) => ({ id, name, amountCents, memberOnly });

async function page(event: Record<string, unknown>, book: () => unknown = () => ({}), memory: Record<string, string> = {}, refused: { status: number; body: unknown } | null = null, slug = 'camp') {
  let now: Record<string, unknown> = { ...EVENT, ...event };
  const typed: Record<string, string> = { guardian: 'Kim Sample', child: 'Casey Sample', age: '9', email: 'kim@example.test' };
  const on: Record<string, (evt: unknown) => void> = {};
  const saved: Blob[] = [];
  const look: Record<string, string> = {};
  const sent: any[] = [];
  const app: any = { innerHTML: '', addEventListener: (kind: string, fn: (evt: unknown) => void) => { on[kind] = fn; } };
  const node = (id: string) => ({ get value() { return typed[id] ?? ''; }, set value(text: string) { typed[id] = text; }, innerHTML: '', textContent: '', focus() {}, scrollIntoView() {} });
  const nodes: Record<string, any> = {};
  const world: any = {
    URLSearchParams, Intl, Blob, console, setTimeout: () => 0, scrollTo() {}, crypto: globalThis.crypto,
    location: { search: `?slug=${slug}`, hostname: 'staff.lvlupma.com' },
    URL: { createObjectURL: (file: Blob) => { saved.push(file); return 'blob:x'; } },
    sessionStorage: { getItem: (k: string) => memory[k] ?? null, setItem: (k: string, v: string) => { memory[k] = v; }, removeItem: (k: string) => { delete memory[k]; } },
    document: {
      getElementById: (id: string) => (id === 'app' ? app : app.innerHTML.includes(`id="${id}"`) ? (nodes[id] ??= node(id)) : null),
      querySelectorAll: () => [], createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {}, setAttribute: (name: string, value: string) => { look[name] = value; } },
    },
    fetch: async (url: string, options?: { body?: string }) => {
      if (options?.body) sent.push(JSON.parse(options.body));
      const path = url.split(`/v1/public/events/${slug}`)[1];
      if (path === '' && refused) return { ok: false, status: refused.status, json: async () => refused.body };
      const body = path === '' ? { event: now } : path === '/book' ? book() : path === '/pay-config' ? { ready: true } : path === '/quote' ? { quote: { totalCents: 0 } }
        : path === '/pay-quote' ? { quote: { subtotalCents: 6500, feeCents: 0, discountCents: 0, totalCents: 6500 } } : null;
      if (!body) return { ok: false, status: 404, json: async () => ({ error: {} }) };
      return { ok: true, status: 200, json: async () => body };
    },
  };
  world.window = world.globalThis = world;
  vm.createContext(world);
  for (const file of files) file.runInContext(world);
  await settle();
  const press = async (act: string, i = '') => { on.click({ target: { closest: () => ({ getAttribute: (name: string) => (name === 'data-i' ? i : act) }) } }); await settle(); };
  return {
    look, sent, typed, press, text: () => app.innerHTML.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ') as string, html: () => app.innerHTML as string,
    calendar: async () => { await press('calendar'); return saved.at(-1)!.text(); },
    change: (next: Record<string, unknown>) => { now = { ...now, ...next }; },
  };
}
const priceOf = async (event: Record<string, unknown>) => /class="price">([^<]*)</.exec((await page(event)).html())?.[1];

test('the date is on the event, the pay page, and the calendar file', async () => {
  const p = await page({});
  assert.match(p.text(), /Mon, Mar 22 · 6:30 PM/);
  await p.press('pay-live');
  assert.match(p.text(), /Sign up and pay Spring Camp Mon, Mar 22 · 6:30 PM/);
  const free = await page({ memberPriceCents: 0, nonMemberPriceCents: 0, payment: { online: false } }, () => ({ booking: { status: 'registered' }, persisted: true }));
  await free.press('book');
  await free.press('guest-next');
  assert.match(free.text(), /registered Spring Camp Mon, Mar 22 · 6:30 PM/);
  assert.match(await free.calendar(), /DTSTART;TZID=America\/Chicago:20270322T183000\r\nDTEND;TZID=America\/Chicago:20270322T200000/);
});

test('the page shows the picture the event has, and the drawn one only when it has none', async () => {
  const own = 'https://firebasestorage.googleapis.com/v0/b/sample/o/events%2Fcamp.jpg?alt=media&token=abc';
  assert.match((await page({ photoUrl: own })).html(), /class="own-photo">.*class="event-banner-img" alt="" src="https:\/\/firebasestorage[^"]*camp\.jpg\?alt=media&amp;token=abc"/);
  for (const photoUrl of [null, '', 'javascript:alert(1)']) assert.match((await page({ photoUrl })).html(), /src="[^"]*images\/event-banners\/[a-z-]+\.svg"/);
});

test('no start time is said out loud, never guessed, and the calendar entry is all day', async () => {
  const p = await page({ startTime: null, endTime: null, endsOn: '2027-03-31', memberPriceCents: 0, nonMemberPriceCents: 0, payment: { online: false } }, () => ({ booking: { status: 'registered' }, persisted: true }));
  assert.match(p.text(), /Mon, Mar 22 – Wed, Mar 31 · Time to be announced/);
  assert.doesNotMatch(p.text(), /9:00/);
  await p.press('book');
  await p.press('guest-next');
  assert.match(await p.calendar(), /DTSTART;VALUE=DATE:20270322\r\nDTEND;VALUE=DATE:20270401/);
  assert.match((await page({ startsOn: null, endsOn: null })).text(), /Date to be announced/);
});

test('an event priced by options shows those prices, and says Free only when every one is', async () => {
  const base = { memberPriceCents: 0, nonMemberPriceCents: 0 };
  assert.equal(await priceOf({ ...base, tiers: [TIER('a', 'Half', 6500), TIER('b', 'Full', 9000), TIER('c', 'Team', 1000, true)] }), 'From $65.00');
  assert.equal(await priceOf({ ...base, tiers: [TIER('a', 'Half', 6500)] }), '$65.00');
  assert.equal(await priceOf({ ...base, tiers: [TIER('a', 'Watch', 0), TIER('b', 'Full', 9000)] }), 'Free to $90.00');
  assert.equal(await priceOf({ tiers: [TIER('a', 'Watch', 0)] }), 'Free');
  assert.equal(await priceOf({ ...base }), 'Free');
  const call = await page({ ...base, tiers: [TIER('a', 'Half', 6500)], payment: { online: false } });
  assert.match(call.text(), /To sign up and pay for this event, text \(608\) 200-2480 and say it is for LVLUP Waunakee/);
});

test('a members event sends people to the member app and never to a guest form', async () => {
  const p = await page({ audience: 'members', payment: { online: false } });
  assert.match(p.text(), /\$50\.00.*This event is for members\. Sign up in the member app/);
  assert.doesNotMatch(p.html(), /data-act="(book|pay-live)"/);
});

test('a spot that opened while someone was joining the waitlist goes straight to paying', async () => {
  const p = await page({ registered: 10 }, () => ({ error: { code: 'spots_open', message: 'There is room now. Pay to sign up. Nothing was booked.' } }));
  await p.press('book');
  assert.match(p.text(), /Join the waitlist/);
  p.change({ registered: 9 });
  await p.press('guest-next');
  assert.match(p.text(), /Sign up and pay.*There is room now\. Pay to sign up/);
  const back = await page({ registered: 10 });
  await back.press('book');
  back.change({ registered: 9 });
  await back.press('back');
  assert.match(back.html(), /data-act="pay-live"/, 'going back reads the event again');
});

test('someone whose payment is still being checked sees it, even if the school has stopped online payment', async () => {
  const p = await page({ payment: { online: false } }, undefined, { 'eventPay:camp': 'c'.repeat(36) });
  assert.doesNotMatch(p.text(), /To sign up and pay for this event/);
  assert.match(p.text(), /Sign up and pay|not available/);
});

const FREE = { memberPriceCents: 0, nonMemberPriceCents: 0, payment: { online: false } };
test('a Go Ninja event is Go Ninja by its school: its colors and its logo, and LVLUP nowhere', async () => {
  for (const event of [{ locationId: 'goninjaW', brand: 'lvlup' }, { locationId: 'goninjaV', brand: 'goninja', ...FREE }]) {
    const p = await page({ ...event, publicUrl: 'https://lvlupma.com/events/camp', name: 'Obstacle Race' }, () => ({ booking: { status: 'registered' }, persisted: true }));
    assert.equal(p.look['data-brand'], 'goninja');
    assert.match(p.html(), /goninja-logo-white\.png/);
    assert.doesNotMatch(p.html(), /lvlup/i);
    assert.doesNotMatch(p.text(), /\bcall\b/i);
  }
  const p = await page({ locationId: 'goninjaV', publicUrl: 'https://lvlupma.com/events/camp', ...FREE });
  assert.doesNotMatch(await p.calendar(), /lvlup/i);
  assert.equal((await page({ brand: 'goninja' })).look['data-brand'], 'lvlup');
  const css = readFileSync(join(root, 'ui/event-page.css'), 'utf8');
  assert.match(css, /data-brand="goninja"\] \.event-page \.event-banner-img\[src\*="images\/event-banners\/"\]/);
});

test('a canceled event says canceled, and an unknown link never shows a made-up event', async () => {
  const off = await page({}, undefined, {}, { status: 409, body: { error: { code: 'cancelled', message: 'This event was canceled.' } } });
  assert.match(off.text(), /This event was canceled/);
  const camp = await page({}, undefined, {}, { status: 409, body: { error: { code: 'book_on_goninja', message: 'This one is booked on goninja.net.' } } });
  assert.match(camp.text(), /Book this one on goninja\.net It cannot be booked on this page/);
  // The slug of a practice event, on the page schools share.
  const gone = await page({}, undefined, {}, { status: 404, body: { error: { code: 'not_found' } } }, 'parents-night-out-2026-12-04');
  assert.match(gone.text(), /This event is not open Check the link, or ask your school for a new one/);
  assert.doesNotMatch(gone.text(), /Preview only|Parents|\bcall\b/i);
});

test('several children on a free event are sent together, and the page says what each one got', async () => {
  const answer = { booking: { status: 'waitlisted', children: [{ name: 'Casey Sample', status: 'registered' }, { name: 'Drew Sample', status: 'waitlisted' }] }, persisted: true };
  const p = await page({ ...FREE, maxChildren: 6 }, () => answer);
  await p.press('book');
  await p.press('add-child');
  await p.press('guest-next');
  assert.match(p.text(), /Enter the name of child 2\./);
  Object.assign(p.typed, { 'child-2': 'Drew Sample', 'age-2': '6' });
  await p.press('guest-next');
  const booked = p.sent.at(-1);
  assert.deepEqual(booked.children, [{ name: 'Casey Sample', age: '9' }, { name: 'Drew Sample', age: '6' }]);
  assert.match(p.text(), /Casey Sample · Registered Drew Sample · Waitlist/);
  const one = await page({ ...FREE, maxChildren: 6 }, () => ({ booking: { status: 'registered' }, persisted: true }));
  await one.press('book');
  await one.press('add-child');
  await one.press('drop-child', '1');
  await one.press('guest-next');
  assert.deepEqual([one.sent.at(-1).child, 'children' in one.sent.at(-1)], ['Casey Sample', false]);
});

test('with no price the page says sign-up opens soon, never Free, and has no button', async () => {
  const blank = { memberPriceCents: null, nonMemberPriceCents: null, priceSet: false, payment: { online: false } };
  const p = await page(blank);
  assert.equal(/class="price">([^<]*)</.exec(p.html())?.[1], 'Sign-up opens soon');
  assert.doesNotMatch(p.text(), /\bFree\b|\$0/);
  assert.doesNotMatch(p.html(), /data-act="(book|pay-live)"/);
  assert.equal(await priceOf({ memberPriceCents: 0, nonMemberPriceCents: 0, priceSet: true, payment: { online: false } }), 'Free');
});

test('when the price is taken out while somebody signs up, they are told and nothing is said to be booked', async () => {
  const p = await page(FREE, () => ({ error: { code: 'price_not_set', message: 'Sign-up is not open yet. The price is not set. Nothing was booked.' } }));
  await p.press('book');
  p.change({ memberPriceCents: null, nonMemberPriceCents: null, priceSet: false });
  await p.press('guest-next');
  assert.match(p.text(), /Sign-up opens soon/);
  assert.doesNotMatch(p.text(), /registered/i);
});

test('sign-up days are kept on the page', async () => {
  for (const [days, words] of [[{ registrationOpensOn: '2999-01-01' }, /open/i], [{ registrationClosesOn: '2020-01-01' }, /closed/i]] as const) {
    const p = await page({ ...FREE, ...days });
    assert.match(p.text(), words);
    assert.doesNotMatch(p.html(), /data-act="book"(?![^>]*disabled)/);
  }
});
