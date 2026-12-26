/** The Memberships page on the live desk, against a stubbed API. Invented prices. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const PAYS: Record<string, string> = { every_4_weeks: 'every 4 weeks', every_6_months: 'every 6 months, paid up front', monthly: 'a month' };
const plan = (id: string, group: string, interval: string, priceCents: number, over = {}) => ({
  id, version: 'v-' + id, name: group, group, pays: PAYS[interval], interval, priceCents, amountCents: priceCents, active: true, offered: true, publicSale: false,
  program: 'taekwondo', programName: 'Taekwondo', members: 0, ...over,
});
const PLANS = [
  plan('a', 'Standard <b>', 'every_4_weeks', 20000, { members: 3 }), plan('b', 'Standard <b>', 'every_6_months', 110000, { publicSale: true }),
  plan('c', 'Old Rate', 'monthly', 15000, { offered: false, members: 41 }), plan('d', 'Dusty Rate', 'monthly', 9000, { offered: false }),
];
const OWNER = { allSchools: true, role: 'admin', email: 's@example.test', canEnroll: true };

function boot(opts: { intro?: object; saveIntro?: (body: any) => Reply; change?: boolean; me?: object; plans?: object[]; write?: (path: string, body: any) => Reply | Promise<Reply>; list?: () => Reply; width?: number } = {}) {
  const sent: { path: string; body: any }[] = [];
  const desk = bootDesk('#memberships', (path, body, method) => {
    if (path === '/v1/staff/me') return ok(opts.me || OWNER);
    if (path === '/v1/me/prefs') return ok({ home_school: 'waunakee' });
    if (path === '/v1/enroll/memberships') return opts.list ? opts.list() : ok({ locationId: 'waunakee', plans: opts.plans || PLANS, ...(opts.intro ? { introCredit: opts.intro } : {}), can: { change: opts.change !== false, oldPrices: true } });
    if (path === '/v1/enroll/intro-credit') { sent.push({ path, body }); return opts.saveIntro ? opts.saveIntro(body) : ok({ introCredit: { on: body.on, amountCents: body.amountCents } }); }
    if (method !== 'GET' && path.startsWith('/v1/settings/')) { sent.push({ path, body }); return opts.write ? opts.write(path, body) : ok({ plan: { name: 'Standard <b>', publicSale: body.changes.publicSale === true }, keptMembers: 3 }); }
    return ok({});
  }, opts.width);
  const set = (key: string, value: string | boolean) => desk.type('mem-field', { 'data-key': key }, value);
  return { ...desk, sent, set };
}

test('ways to pay sit together, old prices are closed with counts, and names are escaped', async () => {
  const desk = boot();
  await desk.settle();
  const html = desk.html();
  assert.equal(desk.count('/v1/enroll/memberships'), 1, 'asked once');
  assert.equal(html.match(/class="card set-card mem-group"/g)!.length, 1);
  assert.match(html, /\$200\.00<\/strong><span>every 4 weeks/);
  assert.match(html, /\$1,100\.00<\/strong><span>every 6 months, paid up front/);
  assert.match(html, /Standard &lt;b&gt;/);
  assert.doesNotMatch(html, /Standard <b>/);
  assert.match(html, /<details class="set-more"><summary>Old prices still in use \(1 price, 41 members\)/);
  assert.match(html, /Old prices nobody is on \(1\)/);
  assert.match(html, /data-act="open-enroll"/);
  assert.match(html, /data-act="tab" data-tab="memberships" aria-current="page"/, 'it is in the menu');
});

test('someone who only enrolls sees the list and no way to change it, and an instructor does not get the page in the menu', async () => {
  const desk = boot({ change: false, me: { allSchools: false, role: 'staff', locationIds: ['waunakee'], email: 'd@example.test', canEnroll: true } });
  await desk.settle();
  assert.match(desk.html(), /\$200\.00/);
  assert.doesNotMatch(desk.html(), /data-act="mem-(edit|web|stop)"/);
  assert.match(desk.html(), /data-act="open-enroll"/);
  const coach = boot({ me: { allSchools: false, role: 'staff', locationIds: ['waunakee'], email: 'c@example.test', canEnroll: false }, list: () => ({ status: 403, body: { error: { message: 'The front desk or a school lead enrolls students.' } } }) });
  await coach.settle();
  assert.doesNotMatch(coach.html(), /data-tab="memberships"/);
  assert.doesNotMatch(coach.html(), /\$200\.00/);
  assert.match(coach.html(), /Your login does not enroll students/, 'a saved link says why');
});

test('a price change says who keeps the old one, and says saved only after the server does', async () => {
  let answer: (reply: Reply) => void = () => {};
  const desk = boot({ write: () => new Promise<Reply>(resolve => { answer = resolve; }) });
  await desk.settle();
  desk.click('mem-edit', { 'data-id': 'a' });
  assert.match(desk.html(), /people who join from now on\. The 3 members on it now keep what they have\./);
  desk.set('priceCents', '210.00');
  desk.click('mem-save');
  desk.click('mem-save');
  await desk.settle();
  assert.deepEqual(desk.sent, [{ path: '/v1/settings/waunakee/plans/a', body: { version: 'v-a', changes: { priceCents: 21000 } } }], 'one save for two taps');
  assert.match(desk.html(), /Saving…/);
  assert.doesNotMatch(desk.html(), / saved\./);
  answer(ok({ plan: { name: 'Standard <b>' }, keptMembers: 3 }));
  await desk.settle();
  assert.match(desk.html(), /saved\. 3 members on the old price keep it\./);
});

test('stopping a sale takes two taps, an old price goes up for sale on purpose, and a refusal is shown', async () => {
  const desk = boot({ plans: [PLANS[0], PLANS[2]], write: () => ({ status: 409, body: { error: { message: 'Someone else changed these settings.' } } }) });
  await desk.settle();
  desk.click('mem-edit', { 'data-id': 'a' });
  desk.click('mem-stop');
  assert.equal(desk.sent.length, 0);
  assert.match(desk.html(), /The 3 members on it keep it and keep paying\. You can put it back up for sale later, further down this page\. It is the last one for sale here/);
  desk.click('mem-stop');
  await desk.settle();
  assert.deepEqual(desk.sent[0].body.changes, { offered: false });
  assert.match(desk.html(), /Someone else changed these settings\./);
  assert.doesNotMatch(desk.html(), /no longer for sale/);
  desk.click('mem-close');
  desk.click('mem-edit', { 'data-id': 'c' });
  desk.click('mem-save');
  await desk.settle();
  assert.deepEqual(desk.sent[1], { path: '/v1/settings/waunakee/plans/c', body: { version: 'v-c', changes: { offered: true } } });
  desk.click('mem-close');
  desk.click('mem-web', { 'data-id': 'a' });
  await desk.settle();
  assert.deepEqual(desk.sent[2].body.changes, { publicSale: true });
});

test('a school with nothing marked says the form still lists old prices, and a failed load can be tried again', async () => {
  const none = boot({ plans: [PLANS[2]] });
  await none.settle();
  assert.match(none.html(), /Nothing is marked for sale at this school yet, so the enrollment form lists the old prices\./);
  const down = boot({ list: () => ({ status: 500, body: {} }) });
  await down.settle();
  assert.match(down.html(), /data-act="mem-retry"/);
  assert.equal(down.count('/v1/enroll/memberships'), 1);
});

test('the phone menu has it under More', async () => {
  const desk = boot({ width: 390 });
  await desk.settle();
  desk.click('more');
  assert.match(desk.html(), /class="big primary" data-act="tab" data-tab="memberships">Memberships/);
});

test('the enrollment list has one heading per membership and escapes names', () => {
  const desk = boot();
  const html = (desk.context.CrmEnrollLive as any).optionsHtml(PLANS.map(row => ({ ...row, planId: row.id })), 'b');
  assert.deepEqual(html.match(/<optgroup label="[^"]*"/g), ['<optgroup label="Standard &lt;b&gt;"', '<optgroup label="Old Rate"', '<optgroup label="Dusty Rate"']);
  assert.match(html, /<option value="b" selected>Standard &lt;b&gt;, \$1,100\.00 every 6 months, paid up front/);
});

test('a stopped membership can be put back, one-time items stay off the page, and prices take commas', async () => {
  const desk = boot({ plans: [PLANS[0], plan('s', 'Stopped One', 'every_4_weeks', 19000, { offered: false, active: false }), plan('t', 'Demo Team', 'prepaid_term', 25000, { offered: false })] });
  await desk.settle();
  assert.match(desk.html(), /Stopped \(1\)<\/summary>[\s\S]*Stopped One[\s\S]*Put up for sale/);
  assert.doesNotMatch(desk.html(), /Demo Team/);
  desk.click('mem-edit', { 'data-id': 's' });
  desk.set('priceCents', '1,10');
  desk.click('mem-save');
  assert.match(desk.html(), /Price: enter dollars, like 1100 or 1100\.50\./);
  desk.set('priceCents', '$1,100.00');
  desk.click('mem-save');
  await desk.settle();
  assert.deepEqual(desk.sent[0].body.changes, { priceCents: 110000, offered: true });
});

test('a saved change shows at once, and the buttons wait for the new list', async () => {
  let lists = 0;
  let answer: (reply: Reply) => void = () => {};
  const body = { locationId: 'waunakee', plans: PLANS.map(row => ({ ...row })), can: { change: true, oldPrices: true } };
  const desk = boot({ list: (() => (++lists === 1 ? ok(body) : new Promise<Reply>(resolve => { answer = resolve; }))) as any, write: () => ok({ plan: { ...PLANS[0], publicSale: true, version: 'v2' } }) });
  await desk.settle();
  desk.click('mem-web', { 'data-id': 'a' });
  await desk.settle();
  assert.match(desk.html(), /aria-label="Take Standard &lt;b&gt; off the website"/);
  desk.click('mem-web', { 'data-id': 'a' });
  await desk.settle();
  assert.equal(desk.sent.length, 1, 'a tap before the list is back does nothing');
  answer(ok(body));
  await desk.settle();
  desk.click('mem-web', { 'data-id': 'b' });
  await desk.settle();
  assert.equal(desk.sent.length, 2);
});

const INTRO = { on: true, amountCents: 10000, months: [{ month: '2026-12', students: 5, amountCents: 30000, canceled: 2 }, { month: '2026-11', students: 1, amountCents: 10000, canceled: 0 }] };
const textOf = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('the same-day intro credit: what was given by month, never called income, and saved with the amount', async () => {
  const desk = boot({ intro: { ...INTRO } });
  await desk.settle();
  assert.match(textOf(desk.html()), /Same-day intro credit New Taekwondo students who enroll the same day as their intro class get this much off their first payment\. Fitboxing does not get it\. A change is for new enrollments only\./);
  assert.match(textOf(desk.html()), /Month Students Amount Dec 2026 5 2 canceled \$300\.00 Nov 2026 1 \$100\.00 Not income\./);
  const flip = (key: string, value: string | boolean) => desk.type('mem-intro-field', { 'data-key': key }, value);
  desk.click('mem-intro-save');
  assert.match(desk.html(), /Nothing was changed\./);
  flip('amountCents', '75');
  desk.click('mem-intro-save');
  desk.click('mem-intro-save');
  await desk.settle();
  assert.deepEqual(desk.sent, [{ path: '/v1/enroll/intro-credit', body: { locationId: 'waunakee', on: true, amountCents: 7500 } }], 'one save for two taps');
  assert.match(desk.html(), /Saved\. New students get \$75\.00 off at/);
  flip('on', false);
  desk.click('mem-intro-save');
  await desk.settle();
  assert.deepEqual(desk.sent[1].body, { locationId: 'waunakee', on: false, amountCents: 7500 });
});

test('a login that cannot change prices reads the intro credit, and a refusal is shown', async () => {
  const reader = boot({ intro: { ...INTRO, months: [] }, change: false });
  await reader.settle();
  assert.match(textOf(reader.html()), /On\. \$100\.00 off\. None given in the last 12 months\./);
  assert.doesNotMatch(reader.html(), /mem-intro-(save|field)/);
  const desk = boot({ intro: { ...INTRO }, saveIntro: () => ({ status: 400, body: { error: { message: 'Enter an amount from $1 to $500.' } } }) });
  await desk.settle();
  desk.type('mem-intro-field', { 'data-key': 'amountCents' }, '900');
  desk.click('mem-intro-save');
  await desk.settle();
  assert.match(desk.html(), /Enter an amount from \$1 to \$500\./);
  assert.doesNotMatch(desk.html(), /Saved\./);
});
