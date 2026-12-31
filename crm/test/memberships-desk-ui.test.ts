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
  // The page is open, so its group, Money, is open too.
  assert.match(desk.html(), /id="menu-more-money"[^>]*aria-expanded="true"/);
  assert.match(desk.html(), /class="big[^"]*primary[^"]*" data-act="tab" data-tab="memberships"[^>]*>(?:(?!<\/button>).)*Memberships/);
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

/* ---- everybody in a membership ---- */

const who = (id: string, name: string, over = {}) => ({ id, name, notes: [], ...over });
const PLACED = {
  sorts: true, members: 8, choices: [{ key: 'adp', name: 'ADP' }, { key: 'standard', name: 'Standard <b>' }],
  cards: [
    { key: 'standard', name: 'Standard <b>', members: 4, sale: [{ planId: 'a', members: 2, people: [who('m1', 'Ana Alder'), who('m2', '<img src=x>', { byHand: true, notes: ['Also Boxing <i>'] })] }, { planId: 'b', members: 0, people: [] }],
      other: [{ pays: [{ cents: 15000, interval: 'monthly', words: 'a month' }], names: ['Old Rate', 'Older Rate'], members: 1, people: [who('m3', 'Cal Cedar')], planId: 'c' },
        { pays: [{ cents: 17000, interval: 'monthly', words: 'a month' }], names: ['Loose Rate'], members: 1, people: [who('m4', 'Dee Dogwood')] }] },
    { key: 'adp', name: 'ADP', members: 0, sale: [], other: [] },
  ],
  notPlaced: [
    { key: '', name: '', members: 3, people: [who('n1', 'Eli Elm', { notes: ['No bill here'], suggestion: { category: 'adp', name: 'ADP', on: 'Jun 3, 2026', from: 'ADP Old', sure: true } }),
      who('n2', 'Fay Fir', { suggestion: { category: 'standard', name: 'Standard <b>', on: 'Jun 3, 2024', from: 'Old Rate', sure: false } }), who('n3', 'Gus Ginkgo')] },
    { key: 'extra', name: 'Extra', members: 1, people: [who('n4', 'Hal Hazel')] },
  ],
  byName: [{ name: 'Odd Name', category: 'adp', categoryName: 'ADP' }],
};
const placed = (over: { can?: object; placement?: object; write?: any; list?: any } = {}) => boot({
  list: over.list || (() => ok({ locationId: 'waunakee', plans: PLANS, can: { change: true, oldPrices: true, ...over.can }, placement: { ...PLACED, ...over.placement } })),
  write: over.write || (() => ok({ saved: true, placed: 1 })),
});

/** The parts of a real page the tiny DOM leaves out: what is open, and where the keyboard is. */
function onPage(desk: ReturnType<typeof boot>, opts: { folds?: Record<string, boolean> } = {}) {
  const doc = desk.context.document as any;
  const inner = doc.getElementById;
  const at = { focus: '' };
  doc.querySelectorAll = (sel: string) => !sel.includes('data-fold') ? [] : Object.entries(opts.folds || {}).map(([key, open]) => ({ open, getAttribute: (name: string) => (name === 'data-fold' ? key : 'waunakee') }));
  doc.getElementById = (id: string) => {
    const tag = new RegExp('<[a-z0-9]+ [^>]*id="' + id + '"[^>]*>').exec(desk.html())?.[0];
    return !tag || !id.startsWith('set-plan-') ? inner(id) : { id, disabled: / disabled/.test(tag), focus() { at.focus = id; doc.activeElement = { id }; } };
  };
  // Drawing again puts the keyboard back on the page body, like a browser does.
  const app = inner('app');
  let html = app.innerHTML;
  doc.activeElement = doc.body;
  Object.defineProperty(app, 'innerHTML', { get: () => html, set(value: string) { html = value; at.focus = ''; doc.activeElement = doc.body; } });
  return at;
}

test('each membership shows its members, who pays each price, and the old prices closed under it', async () => {
  const desk = placed();
  await desk.settle();
  const html = desk.html();
  assert.match(html, /<strong>8 students have a membership<\/strong> at this school, counting students on hold\. 4 are in a membership below, and <button[^>]*>4 are not placed yet/);
  assert.match(html, /<h3 [^>]*>Standard &lt;b&gt;<\/h3><strong>4 members<\/strong>/);
  assert.match(html, /\$200\.00<\/strong><span>every 4 weeks<\/span><details class="mem-names"[^>]*><summary>2 members pay this<\/summary>/);
  assert.match(html, /\$1,100\.00[\s\S]*?Nobody pays this yet/);
  assert.match(html, /<details class="set-more"[^>]*"other:standard"><summary>Other prices members pay \(2 prices, 2 members\)/, 'closed');
  assert.match(html, /\$150\.00 a month<\/strong><span>1 member<\/span><span class="set-help">Old Rate, Older Rate/);
  assert.match(html, /Placed by hand · Also Boxing &lt;i&gt;/);
  assert.doesNotMatch(html, /<img src=x>|Boxing <i>|Standard <b>/);
  assert.doesNotMatch(html, /Old prices still in use/);
  assert.match(html, /Old prices nobody is on \(1\)/);
});

test('an older API without categories still gets the old list', async () => {
  const desk = boot();
  await desk.settle();
  assert.match(desk.html(), /Old prices still in use \(1 price, 41 members\)/);
  assert.doesNotMatch(desk.html(), /Not placed yet|data-act="mem-move"/);
});

test('one student is moved by hand, only after a choice, and can go back to what the name says', async () => {
  const desk = placed();
  await desk.settle();
  desk.click('mem-move', { 'data-id': 'm3' });
  assert.match(desk.html(), /<select id="set-plan-move"/);
  assert.doesNotMatch(desk.html(), /Let the plan name decide/);
  desk.click('mem-place');
  assert.match(desk.html(), /Pick a membership first\./);
  assert.equal(desk.sent.length, 0);
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  desk.click('mem-place');
  await desk.settle();
  assert.deepEqual(desk.sent, [{ path: '/v1/settings/waunakee/placements', body: { members: [{ memberId: 'm3', category: 'adp', was: 'standard' }] } }], 'one save for two taps');
  assert.doesNotMatch(desk.html(), /<select id="set-plan-move"/);
  assert.match(desk.html(), /Now in ADP\. What they pay is the same\./);
  assert.equal(desk.count('/v1/enroll/memberships'), 2, 'the list is read again');
  desk.click('mem-move', { 'data-id': 'm2', 'data-hand': '1' });
  assert.match(desk.html(), /Let the plan name decide/);
  desk.type('mem-to', {}, 'auto');
  desk.click('mem-place');
  await desk.settle();
  assert.deepEqual(desk.sent[1].body, { members: [{ memberId: 'm2', category: null, was: 'standard' }] });
});

test('a whole row: a real name is kept as a rule, and a row without a name is only these students', async () => {
  const desk = placed();
  await desk.settle();
  for (const [row, to] of [['extra', 'standard'], ['', 'adp']]) {
    desk.click('mem-row', { 'data-id': row });
    desk.type('mem-to', {}, to);
    desk.click('mem-place');
    await desk.settle();
  }
  desk.click('mem-unname', { 'data-name': 'Odd Name', 'data-to': 'adp' });
  await desk.settle();
  assert.deepEqual(desk.sent.map(row => row.body), [
    { name: 'Extra', category: 'standard', was: null }, { whole: true, members: ['n1', 'n2', 'n3'].map(memberId => ({ memberId, category: 'adp', was: null })) }, { name: 'Odd Name', category: null, was: 'adp' },
  ]);
});

test('one press accepts only the sure suggestions, and an unsure one says to check it', async () => {
  const desk = placed();
  await desk.settle();
  assert.match(desk.html(), /The latest paid tuition of 1 student says it: 1 in ADP\./);
  assert.match(desk.html(), /Last paid tuition: Old Rate, Jun 3, 2024\. Check this one first/);
  desk.click('mem-sure');
  await desk.settle();
  desk.click('mem-say', { 'data-id': 'n2', 'data-to': 'standard' });
  await desk.settle();
  assert.deepEqual(desk.sent.map(row => row.body), [{ suggested: true, members: [{ memberId: 'n1', category: 'adp' }] }, { members: [{ memberId: 'n2', category: 'standard', was: null }] }]);
});

test('a refused move says why and stays open', async () => {
  const desk = placed({ write: () => ({ status: 400, body: { error: { message: 'Pick a membership from the list.' } } }) });
  await desk.settle();
  desk.click('mem-move', { 'data-id': 'm3' });
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  await desk.settle();
  assert.match(desk.html(), /role="alert">Pick a membership from the list\.<\/p>/);
  assert.doesNotMatch(desk.html(), /Now in ADP/);
});

test('a part that is open stays open when the page is drawn again, however it was opened', async () => {
  const desk = placed();
  await desk.settle();
  // No tap: Find in page opens a part by itself.
  onPage(desk, { folds: { 'other:standard': true } });
  desk.click('mem-move', { 'data-id': 'm3' });
  assert.match(desk.html(), /<details class="set-more" data-school="waunakee" data-fold="other:standard" open><summary>/);
});

test('an old price can still be put up for sale, from its own row or as a new membership', async () => {
  const desk = placed({ write: () => ok({ plan: { name: 'Old Rate' } }) });
  await desk.settle();
  assert.match(desk.html(), /data-act="mem-edit" data-id="c" data-cents="15000"/);
  desk.click('mem-edit', { 'data-id': 'c' });
  desk.click('mem-save');
  await desk.settle();
  assert.deepEqual(desk.sent[0], { path: '/v1/settings/waunakee/plans/c', body: { version: 'v-c', changes: { offered: true } } });
  desk.click('mem-edit', { 'data-id': '', 'data-cents': '17000', 'data-interval': 'monthly', 'data-name': 'Loose Rate', 'data-program': 'taekwondo' });
  desk.click('mem-save');
  await desk.settle();
  assert.equal(desk.sent[1].path, '/v1/settings/waunakee/plans');
  assert.deepEqual([desk.sent[1].body.changes.name, desk.sent[1].body.changes.priceCents, desk.sent[1].body.changes.interval], ['Loose Rate', 17000, 'monthly']);
});

test('a login without money rights sees names and counts, no old prices and no way to move anybody', async () => {
  const desk = placed({ can: { change: false, oldPrices: false }, placement: { cards: [{ key: 'standard', name: 'Standard', members: 3, sale: [{ planId: 'a', members: 2 }], people: [who('m1', 'Ana Alder'), who('m2', 'Ben Birch'), who('m3', 'Cal Cedar')] }], byName: [] } });
  await desk.settle();
  const html = desk.html();
  assert.match(html, /2 members pay this/);
  assert.match(html, /1 member pays another price\./);
  assert.match(html, /Names \(3\)/);
  assert.doesNotMatch(html, /data-act="mem-(move|row|sure|say|edit|unname)"|Other prices members pay|Old prices/);
  assert.match(html, /A login with Settings and Revenue access can place them\./);
});

test('Go Ninja shows what people are on and nothing to sort', async () => {
  const desk = placed({ placement: { sorts: false, members: 3, choices: [], cards: [{ key: 'own:after school', name: 'After School', members: 1, sale: [], other: [{ pays: [{ cents: 30000, interval: 'monthly', words: 'a month' }], names: ['After School'], members: 1, people: [who('g1', 'Ivy Ivywood')] }] }],
    notPlaced: [{ key: '', name: '', members: 2, people: [who('g2', 'Jon Juniper'), who('g3', 'Kai Koa')] }], byName: [] } });
  await desk.settle();
  assert.match(desk.html(), /Go Ninja is sold by the session, so there is nothing to sort\./);
  assert.doesNotMatch(desk.html(), /data-act="mem-(move|row|sure|say)"|Not placed yet|not placed yet/);
});

test('the keyboard keeps its place after Move, Save, Cancel, and a whole row', async () => {
  const desk = placed({ write: () => ok({ saved: true, placed: 3, memberIds: ['n1', 'n2', 'n3'], kept: 0, gone: 0 }) });
  await desk.settle();
  const at = onPage(desk);
  desk.click('mem-move', { 'data-id': 'm1' });
  assert.equal(at.focus, 'set-plan-move');
  desk.click('mem-place');
  assert.equal(at.focus, 'set-plan-move', 'nothing picked yet');
  desk.click('mem-stay');
  assert.equal(at.focus, 'set-plan-mv-m1', 'the button that opened it');
  desk.click('mem-move', { 'data-id': 'm1' });
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  await desk.settle();
  assert.equal(at.focus, 'set-plan-who-m2', 'the next name in the list, also after the list came back');
  desk.click('mem-move', { 'data-id': 'm3' });
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  await desk.settle();
  assert.equal(at.focus, 'set-plan-card-adp', 'the last name in a list goes to where they went');
  desk.click('mem-row', { 'data-id': '' });
  assert.equal(at.focus, 'set-plan-move');
  desk.click('mem-stay');
  assert.equal(at.focus, 'set-plan-all-');
  desk.click('mem-row', { 'data-id': '' });
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  await desk.settle();
  assert.equal(at.focus, 'set-plan-undo');
});

test('a whole row can be taken back, only for the students it placed', async () => {
  let reply: any = { saved: true, placed: 2, memberIds: ['n1', 'n3'], kept: 1, gone: 0 };
  const desk = placed({ write: () => ok(reply) });
  await desk.settle();
  desk.click('mem-row', { 'data-id': '' });
  desk.type('mem-to', {}, 'standard');
  desk.click('mem-place');
  await desk.settle();
  assert.match(desk.html(), /2 students placed in Standard &lt;b&gt;\. What they pay is the same\. Somebody else already placed 1 student, and that was kept\./);
  assert.match(desk.html(), /mem-undo"><p>2 students placed in Standard &lt;b&gt;\.<\/p><button[^>]*data-act="mem-undo">Undo/);
  reply = { saved: true, placed: 2, memberIds: ['n1', 'n3'], kept: 0, gone: 0 };
  desk.click('mem-undo');
  await desk.settle();
  assert.deepEqual(desk.sent[1].body, { whole: true, members: ['n1', 'n3'].map(memberId => ({ memberId, category: null, was: 'standard' })) });
  assert.match(desk.html(), /2 students put back under Not placed yet\./);
  assert.doesNotMatch(desk.html(), /data-act="mem-undo"/);
  desk.click('mem-row', { 'data-id': 'extra' });
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  await desk.settle();
  desk.click('mem-undo');
  await desk.settle();
  assert.deepEqual(desk.sent[3].body, { name: 'Extra', category: null, was: 'adp' });
});

test('an open picker follows the new list, and closes when somebody else moved or removed the student', async () => {
  const people = [who('n1', 'Eli Elm'), who('n2', 'Fay Fir')];
  let row = people;
  const list = () => ok({ locationId: 'waunakee', plans: PLANS, can: { change: true, oldPrices: true }, placement: { ...PLACED, notPlaced: row.length ? [{ key: '', name: '', members: row.length, people: row }] : [] } });
  let write: any = () => ({ status: 503, body: { error: { message: 'Try again.' } } });
  const desk = placed({ list, write: () => write() });
  await desk.settle();
  desk.click('mem-row', { 'data-id': '' });
  assert.match(desk.html(), /Membership for all 2/);
  row = people.slice(1);
  desk.click('mem-retry');
  await desk.settle();
  assert.match(desk.html(), /Membership for all 1</);
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  await desk.settle();
  assert.deepEqual(desk.sent[0].body.members.map((one: any) => one.memberId), ['n2'], 'only who is shown now');
  assert.match(desk.html(), /<select id="set-plan-move"/, 'a refusal keeps the choice');
  desk.click('mem-stay');
  desk.click('mem-move', { 'data-id': 'n2' });
  desk.type('mem-to', {}, 'adp');
  write = () => ({ status: 409, body: { error: { code: 'moved_since', message: 'Somebody else already placed that student, so nothing was changed. The list shows it now.' } } });
  row = [];
  desk.click('mem-place');
  await desk.settle();
  assert.match(desk.html(), /Somebody else already placed that student/);
  assert.doesNotMatch(desk.html(), /<select id="set-plan-move"/);
});

test('when the list does not load again after a save, the message says so and the row is marked old', async () => {
  let lists = 0;
  const good = { locationId: 'waunakee', plans: PLANS, can: { change: true, oldPrices: true }, placement: PLACED };
  const desk = placed({ list: () => (++lists === 1 ? ok(good) : { status: 500, body: {} }) });
  await desk.settle();
  desk.click('mem-row', { 'data-id': 'extra' });
  desk.type('mem-to', {}, 'adp');
  desk.click('mem-place');
  await desk.settle();
  assert.match(desk.html(), /toast-float bad"[^>]*><span>Now in ADP\. What they pay is the same\. The list did not load again, so it still shows the old one\./);
  assert.match(desk.html(), /Not placed yet · 4 members<\/h2><\/div><p class="set-problem">[^<]*This list may be out of date\. <button[^>]*data-act="mem-retry"/);
});

test('two memberships for sale in one card show their names, and one does not repeat it', async () => {
  const one = placed();
  await one.settle();
  assert.doesNotMatch(one.html(), /mem-called/);
  const plans = [...PLANS, plan('e', 'Old Standard', 'every_4_weeks', 9900)];
  const cards = [{ ...PLACED.cards[0], sale: [{ planId: 'e', members: 0, people: [] }, ...PLACED.cards[0].sale] }];
  const two = placed({ list: () => ok({ locationId: 'waunakee', plans, can: { change: true, oldPrices: true }, placement: { ...PLACED, cards } }) });
  await two.settle();
  assert.deepEqual(two.html().match(/<span class="mem-called">[^<]*/g), ['<span class="mem-called">Old Standard', '<span class="mem-called">Standard &lt;b&gt;', '<span class="mem-called">Standard &lt;b&gt;']);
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
