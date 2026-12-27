/** Every staff search box while All Schools is picked, and while one school is. Invented people, a stubbed server. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { full, ok, TODAY } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';
import { nameWords } from '../src/gn-words.ts';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
const LVLUP = SCHOOLS.slice(0, 4);
type Row = { id: string; firstName: string; lastName: string; locationId: string; status: string };
const kid = (n: number, firstName: string, lastName: string, locationId: string, status = 'active'): Row => ({ id: id(n), firstName, lastName, locationId, status });
/** Forty at East Madison, who all come before the ones people look for. */
const CROWD = Array.from({ length: 40 }, (_, i) => kid(100 + i, 'Kid' + (10 + i), 'Aster', 'eastmad'));
const ROSTER = [...CROWD, kid(1, 'José', 'Río Vega', 'verona'), kid(2, 'Madison', 'Zest', 'deforest'), kid(3, 'Mei-Lin', 'Oak', 'goninjaV')];
const hit = (row: Row, more = {}) => ({ id: row.id, kind: 'student', name: row.firstName + ' ' + row.lastName, locationId: row.locationId, status: row.status, rank: '', parent: '', ...more });
const LUIS = hit(kid(9, 'Nia', 'Stone', 'verona'), { parent: 'Luis Alder' });

async function desk(hash: string, o: { places?: string[]; found?: object[]; more?: boolean; roster?: Row[]; list?: object[]; sides?: object; width?: number; also?: (call: Sent, query: URLSearchParams) => Reply | undefined } = {}) {
  const places = o.places || SCHOOLS;
  const all = places.length === SCHOOLS.length;
  const asked: URLSearchParams[] = [];
  const me = { role: all ? 'admin' : 'staff', platformRole: all ? 'owner' : 'front_desk', email: 'kim@example.test', name: 'Kim Ortega', locationIds: all ? [] : places, allSchools: all, canFinance: all, moneySchools: all ? null : places,
    access: { revenue: true, billing: true, payroll: false, reports: true, pos: true, events: true, messaging: true, settings: all } };
  const page = await openDesk(hash, full, (call: Sent, query) => {
    const first = o.also?.(call, query);
    if (first) return first;
    if (call.path === '/v1/me' || call.path === '/v1/staff/me') return ok({ ...me, ...(o.sides ? { sides: o.sides } : {}) });
    if (call.path === '/v1/members') return ok({ members: o.roster || ROSTER });
    if (call.path === '/v1/desk/members-list') return ok({ today: TODAY, seesMoney: false, canDownload: false, canceled: 0, charges: false, members: o.list || [] });
    if (call.path === '/v1/members/search') {
      asked.push(query);
      const at = query.get('locationId');
      // What the server does with the school. The rest of the rule is in search-all-schools-db.test.ts.
      return ok({ members: (o.found || []).filter((row: any) => !at || row.locationId === at), more: !!o.more });
    }
    return undefined;
  }, o.width || 1280);
  const type = async (box: string, words: string) => { page.typeInto(box, words); await page.settle(); };
  const pick = async (school: string) => { page.fire('change', { target: { id: 'school-scope', value: school, getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } }); await page.settle(); };
  const find = async (words: string) => { page.click('cmd-open'); await type('cmd-q', words); };
  const last = () => asked[asked.length - 1];
  return { ...page, type, pick, find, last, asked };
}

test('Find: a name in any order, without its accent, or with a comma, and the school beside it', async () => {
  const page = await desk('#today');
  for (const words of ['jose rio', 'Río Vega, José', 'vega jose']) {
    await page.find(words);
    assert.match(page.text(), /José Río Vega[^]{0,60}Verona/, words);
  }
  await page.find('mei lin');
  assert.match(page.text(), /Mei-Lin Oak[^]{0,60}Go Ninja Verona/);
  assert.deepEqual([page.last().get('locationId'), page.last().get('find'), page.last().get('limit')], [null, '1', '25']);
});

test('Find and Message: a child called Madison comes before everybody at East Madison', async () => {
  const page = await desk('#today');
  await page.find('madison');
  assert.match(/class="cmd-list"[^]*?data-kind="member"[^]*?<\/button>/.exec(page.html())![0], /Madison Zest/);
  const message = await desk('#messages');
  await message.type('aud-query', 'madison');
  assert.match(message.text(), /Madison Zest/);
  assert.match(message.text(), /More students match\. Type more of the name\./);
});

test('Message: All Schools finds a child by a parent the page does not know, and says which school', async () => {
  const page = await desk('#messages', { found: [LUIS] });
  await page.type('aud-query', 'luis alder');
  assert.equal(page.last().get('locationId'), null);
  assert.match(page.text(), /Nia Stone[^]{0,60}Verona/);
});

test('Message: one school is searched alone, and when nobody is there the other schools are one tap away', async () => {
  const page = await desk('#messages', { found: [LUIS] });
  await page.pick('waunakee');
  await page.type('aud-query', 'luis');
  assert.equal(page.last().get('locationId'), 'waunakee');
  assert.doesNotMatch(page.text(), /Nia Stone/);
  assert.match(page.text(), /No student matches at Waunakee\./);
  await page.tap('aud-everywhere', 'Search all schools');
  await page.settle();
  assert.equal(page.last().get('locationId'), null);
  assert.match(page.text(), /Nia Stone[^]{0,60}Verona/);
  await page.type('aud-query', 'luisa');
  assert.equal(page.last().get('locationId'), 'waunakee', 'the next name starts at the picked school again');
});

test('Members: who is not in the open list is under it, with the school and the status', async () => {
  const page = await desk('#members', { found: [{ ...LUIS, status: 'hold' }, hit(kid(8, 'Kai', 'Alder', 'deforest', 'cancelled')), { ...LUIS, id: id(7), kind: 'lead', name: 'Lee Lead' }], more: true });
  await page.type('ml-q', 'alder');
  assert.deepEqual([page.last().get('locationId'), page.last().get('find')], [null, '1']);
  assert.match(page.text(), /Also found\s+Nia Stone On hold\s*Verona · Parent Luis Alder\s*Kai Alder Canceled\s*DeForest/);
  assert.match(page.text(), /More students match\. Type more of the name\./);
  assert.doesNotMatch(page.text(), /Lee Lead/);
  await page.click('open', { 'data-id': LUIS.id });
  await page.settle();
  assert.match(page.html(), /class="drawer"/, 'the page of a student the lists do not have opens');
});

test('Members: one school first, then Search all schools', async () => {
  const page = await desk('#members', { found: [LUIS] });
  await page.pick('waunakee');
  await page.type('ml-q', 'luis');
  assert.equal(page.last().get('locationId'), 'waunakee');
  assert.doesNotMatch(page.text(), /Nia Stone/);
  await page.tap('ml-wide', 'Search all schools');
  await page.settle();
  assert.match(page.text(), /Nia Stone Active\s*Verona/);
});

test('the wall: a one-school login never sees a row from another school, and is not offered one', async () => {
  // The server never sends these. If it did, the page still would not show them.
  const page = await desk('#members', { places: ['waunakee'], found: [LUIS] });
  await page.type('ml-q', 'luis');
  assert.doesNotMatch(page.text(), /Nia Stone|Search all schools/);
  await page.find('luis');
  assert.doesNotMatch(page.text(), /Nia Stone/);
  const message = await desk('#messages', { places: ['waunakee'], found: [LUIS] });
  await message.type('aud-query', 'luis');
  assert.doesNotMatch(message.text(), /Nia Stone|Search all schools/);
});

test('All Schools for a login with two schools is those two', async () => {
  const page = await desk('#messages', { places: ['waunakee', 'eastmad'], roster: CROWD, found: [LUIS, hit(kid(6, 'Uma', 'Stone', 'eastmad'), { parent: 'Luis Alder' })] });
  await page.type('aud-query', 'luis');
  assert.match(page.text(), /Uma Stone[^]{0,60}East Madison/);
  assert.doesNotMatch(page.text(), /Nia Stone/);
});

test('the shop finds a buyer at any school of the login, by a parent too, and says when a search failed', async () => {
  const page = await desk('#pos', { found: [LUIS], more: true });
  await page.click('pos-find');
  await page.type('pos-member-q', 'rio jose');
  assert.match(page.text(), /José Río Vega\s*Verona/);
  await page.type('pos-member-q', 'luis');
  assert.match(page.text(), /Nia Stone\s*Verona · Parent Luis Alder/);
  assert.match(page.text(), /More students match\. Type more of the name\./);
  assert.equal(page.last().get('locationId'), null);
});

/** The Verona register with one cap, and Nia, who only the server knows. `lost` is a student list that did not load. */
const CAP = { id: id(50), sku: 'cap', name: 'Cap', brand: 'lvlup', category: 'Apparel', priceCents: 1000, lowStockAt: 1, active: true, productGroup: null, variants: [], gymdeskProductId: '1', stockQty: 5, locations: [{ locationId: 'verona', qty: 5 }] };
async function shop(o: { cash?: boolean; lost?: boolean; cards?: object[] } = {}) {
  const cardsAsked: URLSearchParams[] = [];
  const page = await desk('#pos', { found: [LUIS], also: (call, query) => {
    if (call.path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim Ortega', role: 'admin', platformRole: 'owner', locationIds: [], allSchools: true, canFinance: true, canTakeCash: o.cash !== false, moneySchools: null });
    if (call.path === '/v1/members' && o.lost) return ok({ error: { message: 'No.' } }, 500);
    if (call.path === '/v1/shop/inventory') return ok({ items: [CAP], schools: SCHOOLS });
    if (call.path === '/v1/shop/promos') return ok({ promos: [] });
    if (call.path === '/v1/pos/categories') return ok({ categories: [], taxRateMilli: 5500 });
    if (call.path === '/v1/payment-methods') { cardsAsked.push(query); return ok({ methods: o.cards || [] }); }
    if (call.path === '/v1/pro-shop/sales/stock') return ok(call.body.action === 'finish' ? { done: true, items: [], queued: [] } : { saved: true });
    if (call.path === '/v1/pos/manual-payment') return ok({ persisted: true, paymentRef: id(61), taxCents: 55, totalCents: 1055 });
    if (call.path === '/v1/pos/charge') return ok({ charged: true, methodLabel: 'Visa ending 1111', invoiceNumber: 'pos1', paymentRef: id(62), taxCents: 55 });
    return undefined;
  } });
  const pickNia = async () => { await page.click('pos-find'); await page.type('pos-member-q', 'luis'); await page.tap('pos-member', 'Nia Stone'); await page.click('pos-school', { 'data-id': 'verona' }); await page.click('pos-add', { 'data-id': CAP.id }); };
  const buyers = () => page.posts('/v1/pro-shop/sales/stock').map(row => row.body.buyerName).filter(Boolean);
  return { ...page, pickNia, buyers, cardsAsked };
}
const VISA = { id: id(70), label: 'Visa ending 1111', methodType: 'card', expMonth: 8, expYear: 2099, isDefault: true };

test('cash from a student only the search found is saved to that student, also when the student list did not load', async () => {
  for (const lost of [false, true]) {
    const page = await shop({ lost });
    await page.pickNia();
    assert.match(page.text(), /Paying: Nia Stone Change/);
    // The next answer of the search no longer has Nia. The sale still does.
    await page.click('pos-find');
    await page.type('pos-member-q', 'zzz');
    await page.click('pos-find');
    assert.match(page.text(), /Paying: Nia Stone/);
    await page.tap('pos-pay', 'Cash');
    await page.click('pos-checkout');
    assert.equal(page.posts('/v1/pos/manual-payment').length, 1);
    assert.equal(page.posts('/v1/pos/manual-payment')[0].body.memberId, LUIS.id);
    assert.ok(page.buyers().length, 'the items are saved too');
    assert.deepEqual([...new Set(page.buyers())], ['Nia Stone']);
  }
});

test('a login without cash charges the saved card of a student only the search found', async () => {
  const page = await shop({ cash: false, cards: [VISA] });
  await page.pickNia();
  assert.deepEqual([page.cardsAsked[0].get('memberId'), page.cardsAsked[0].get('locationId')], [LUIS.id, 'verona']);
  assert.match(page.text(), /Paying: Nia Stone , Visa ending 1111/);
  await page.click('pos-checkout');
  const [sale] = page.posts('/v1/pos/charge');
  assert.deepEqual([sale.body.memberId, sale.body.paymentMethodId, sale.body.locationId], [LUIS.id, VISA.id, 'verona']);
});

test('Charge on the profile of a student only the search found keeps the student', async () => {
  const page = await shop({ cards: [VISA] });
  await page.find('luis');
  await page.click('cmd-go', { 'data-kind': 'member', 'data-id': LUIS.id });
  await page.click('profile-charge', { 'data-id': LUIS.id });
  assert.match(page.text(), /Paying: Nia Stone , Visa ending 1111/);
  assert.match(page.text(), /Sale for Nia Stone\./);
});

test('on the Go Ninja side the server is asked for that side only, so LVLUP never uses up the rows', async () => {
  const sides = { list: ['both', 'lvlup', 'goninja'], start: 'goninja', goninja: ['goninjaW', 'goninjaV'], lvlup: LVLUP, afterSchool: ['goninjaW'], camps: [] };
  const page = await desk('#today', { sides, found: [LUIS, hit(kid(5, 'Ty', 'Stone', 'goninjaV'), { parent: 'Luis Alder' })] });
  await page.find('luis');
  assert.equal(page.last().get('side'), 'goninja');
  assert.match(page.text(), /Ty Stone[^]{0,60}Go Ninja Verona/);
  assert.doesNotMatch(page.text(), /Nia Stone/);
});

test('the page and the server take a name apart the same way', async () => {
  const page = await desk('#today');
  for (const name of ['Río Vega, José', 'O’Fern', "O'Fern Jr.", 'Mei-Lin', 'Łucja Øst', 'Æsa Weiß', '李 小', '  ', '%', 'Dr. Ana  Belle III']) {
    assert.deepEqual([...(page.context.CrmUi as any).nameWords(name)], nameWords(name), name);
  }
});
