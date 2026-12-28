/** Members as one table: lists with their counts, search, sorting, who is chosen, and the file. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';
import { ANA, BEN, full, ok, TODAY } from './live-desk-fixtures.ts';

type Row = Record<string, any>;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const day = (n: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const who = (n: number, firstName: string, over: Row = {}): Row => ({
  id: id(n), school: 'waunakee', firstName, lastName: 'Sample', age: 9, belt: 'Orange', beltOrder: 201, program: 'Taekwondo', plan: 'Standard', status: 'active', backOn: '', leavingOn: '', canceledOn: '',
  parent: 'Pat Sample', phone: '6085550101', email: 'pat@example.test', since: '2025-01-05', isNew: false, birthdayOn: '', lastClassOn: day(-2), awayDays: 0, classes30: 8, sinceBelt: 3, ...over,
});
const PEOPLE = [
  who(1, 'Ana', { lastClassOn: day(-20), awayDays: 20 }), who(2, 'Ben', { belt: 'White', beltOrder: 200, program: 'Tigers', birthdayOn: TODAY.slice(5), parent: 'Lee Birch', phone: '6085550177' }), who(3, 'Cal', { lastClassOn: '', isNew: true, classes30: 0 }),
  who(4, 'Dot', { status: 'hold', backOn: day(9) }), who(5, 'Eli', { status: 'trial', belt: '' }), who(6, 'Fay', { leavingOn: day(12) }),
];
const GONE = [who(7, 'Gus', { status: 'cancelled', canceledOn: '2026-10-01' })];
const money = (rows: Row[]) => rows.map((row, i) => ({ ...row, priceCents: i ? 16900 : 0, cadence: i === 1 ? 'every_4_weeks' : 'monthly', alsoPays: i === 2 ? [{ cents: 5000, cadence: 'yearly' }] : [], cardType: 'card', cardExpires: '2029-04' }));

async function members(more: Row = {}, special: (sent: Sent, query: URLSearchParams) => Reply | undefined = () => undefined, hash = '#members', access: Row = {}, width = 1440) {
  const page = await openDesk(hash, full, (call, query) => {
    const other = special(call, query);
    if (other) return other;
    const rights = { billing: true, pos: true, messaging: true, ...access };
    if (call.path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false, canFinance: false, access: rights });
    if (call.path === '/v1/me') return ok({ role: 'staff', platformRole: 'front_desk', email: 'kim@example.test', locationIds: ['waunakee'], access: rights });
    if (call.path !== '/v1/desk/members-list') return undefined;
    const body = { today: TODAY, seesMoney: false, canDownload: false, canceled: 1, charges: false, ...more };
    if (query.get('cards')) return ok({ cardProblems: { [id(1)]: 'Card expired' }, nextPayments: { [id(2)]: day(5) }, charges: false });
    return ok({ ...body, members: query.get('view') === 'canceled' ? (body.seesMoney ? money(GONE) : GONE) : body.seesMoney ? money(PEOPLE) : PEOPLE });
  }, width);
  const names = () => [...page.html().matchAll(/class="ml-name"[^>]*>(\w+)/g)].map(row => row[1]);
  const type = async (words: string) => { page.typeInto('ml-q', words); await page.settle(); };
  const pickIn = async (box: string, value: string) => { page.typeInto(box, value); await page.settle(); };
  return { page, names, type, pickIn };
}

test('students who were never in a class have their own list, and it is not there when there are none', async () => {
  const none = await members();
  assert.doesNotMatch(none.page.html(), /No class on record/);
  const { page, names } = await members({}, (call, query) => call.path === '/v1/desk/members-list' && !query.get('cards') && !query.get('view') ? ok({ today: TODAY, canceled: 0, members: [who(1, 'Ana'), who(2, 'Ben', { lastClassOn: '', noClass: true })] }) : undefined);
  await page.tap('ml-list', 'No class on record');
  assert.deepEqual(names(), ['Ben']);
  assert.equal(page.where(), '#members/no-class');
});

test('every number beside a list is the number of rows it opens', async () => {
  const { page, names } = await members({ seesMoney: true });
  const lists = [...page.html().matchAll(/data-act="ml-list" data-view="([^"]*)"[^>]*>([^<]*)<span class="ml-n">(\d+)</g)].map(row => [row[1], row[2].trim(), Number(row[3])] as const);
  assert.deepEqual(lists.map(row => row[1]), ['Active', 'Trial', 'On hold', 'Leaving', 'Canceled', 'Away 14 days', 'New this month', 'Birthday this month', 'Card problem']);
  for (const [view, words, n] of lists) {
    await page.click('ml-list', { 'data-view': view });
    assert.equal(names().length, n, words);
    assert.equal(page.where(), view ? '#members/' + view : '#members');
    assert.match(page.html(), new RegExp(`All ${n} shown`), words);
  }
});

test('the open list, the program and the belt are in the address, and a link to them opens the same rows', async () => {
  const { page, names, pickIn } = await members();
  await pickIn('ml-program', 'Tigers');
  assert.deepEqual(names(), ['Ben']);
  await pickIn('ml-belt', 'White');
  assert.equal(page.where(), '#members/~Tigers~White');
  assert.match(page.html(), /<option value="Tigers" selected>Tigers \(1\)/);
  const again = await members({}, undefined, '#members/away~Taekwondo');
  assert.deepEqual(again.names(), ['Ana']);
});

test('the search looks in the rows that are here: student, parent, and phone', async () => {
  const { page, names, type } = await members({}, call => call.path === '/v1/members/search' ? ok({ members: [], more: false }) : undefined);
  await type('birch');
  assert.deepEqual(names(), ['Ben']);
  await type('555-0177');
  assert.deepEqual(names(), ['Ben']);
  await type('dot');
  assert.deepEqual(names(), []);
  assert.match(page.text(), /Nobody in Active matches\. On hold has 1/);
  await page.tap('ml-list', 'On hold has 1');
  assert.deepEqual(names(), ['Dot']);
  for (const words of ['Birch, Lee', 'sample ben', 'pat', '1 (608) 555-0177']) { await page.tap('ml-list', 'Active'); await type(words); assert.ok(names().length, words); }
  await type('example');
  assert.deepEqual(names(), [], 'a word that is in every email address finds nobody');
});

test('sorted by last class, the ones who never came are at the end, both ways', async () => {
  const { page, names } = await members();
  await page.tap('ml-sort', 'Last class');
  assert.deepEqual(names(), ['Ben', 'Fay', 'Ana', 'Cal']);
  assert.match(page.html(), /ml-c-last" aria-sort="descending"/);
  await page.tap('ml-sort', 'Last class');
  assert.deepEqual(names(), ['Ana', 'Ben', 'Fay', 'Cal']);
  await page.tap('ml-sort', 'Belt');
  assert.equal(names()[0], 'Ben', 'belts go in their own order');
});

test('money is there only when the server sends it, and a student who trains for free costs $0.00', async () => {
  const plain = await members();
  assert.doesNotMatch(plain.page.html(), /data-key="price"|ml-c-card|\$/);
  assert.equal(plain.page.html().includes('data-view="card-problem"'), false);
  const { page } = await members({ seesMoney: true });
  assert.match(page.text(), /Ana Sample Away 20 days Card expired · Age 9/);
  assert.match(page.html(), /ml-c-card"><b class="ml-bad" title="Card expired, 04\/29">Expired</);
  assert.match(page.html(), /ml-c-price num">\$169\.00<span class="meta">\+ \$50\.00 \/ year</);
  assert.equal([...page.html().matchAll(/ml-c-next">([^<]+)</g)].length, 1, 'only the one who has a next payment shows a day');
  assert.match(page.html(), /ml-c-price num">\$0\.00</);
  assert.match(page.html(), /ml-c-price num">\$169\.00<span class="meta">4 weeks</);
});

test('a bill at a second school names the school, on the page and in the file', async () => {
  const rows = [who(1, 'Ana', { priceCents: 34400, cadence: 'monthly', alsoPays: [{ cents: 12000, cadence: 'every_4_weeks', school: 'verona' }] }), who(2, 'Ben', { priceCents: 12000, cadence: 'monthly', priceSchool: 'verona', alsoPays: [] })];
  const { page } = await members({}, (call, query) => call.path === '/v1/desk/members-list' && !query.get('cards') ? ok({ today: TODAY, seesMoney: true, members: rows, canceled: 0 }) : undefined);
  assert.match(page.html(), /ml-c-price num">\$344\.00<span class="meta">\+ \$120\.00 \/ 4 weeks<\/span><span class="meta ml-at">at Verona</);
  assert.match(page.html(), /ml-c-price num">\$120\.00<span class="meta ml-at">at Verona</);
  const file: string = (page.context as any).CrmMembersList.csv(rows);
  assert.match(file, /,344\.00,month,\$120\.00 \/ 4 weeks at Verona,/);
  assert.match(file, /,120\.00,month at Verona,,/);
});

test('a link that was cut off or damaged opens the plain list', async () => {
  for (const hash of ['#members/%E0%A4%A', '#members/%', '#members/away%2']) {
    const { page, names } = await members({}, undefined, hash);
    assert.equal(names().length, 4, hash);
    assert.match(page.html(), /data-view="" aria-pressed="true"/, hash);
  }
});

test('until the cards and the next payments are here the page says so, and a failed answer is not a list with nobody in it', async () => {
  const broken = (call: Sent, query: URLSearchParams) => call.path === '/v1/desk/members-list' && query.get('cards') ? { status: 500, body: {} } : undefined;
  const { page } = await members({ seesMoney: true, canDownload: true }, broken);
  assert.match(page.html(), /data-view="card-problem" aria-pressed="false">Card problem</, 'its button is there from the start');
  assert.match(page.html(), /ml-c-next"><span class="meta">Not loaded</);
  assert.match((page.context as any).CrmMembersList.csv(money([PEOPLE[1]])), /,month,,Not loaded,/);
  await page.click('ml-list', { 'data-view': 'card-problem' });
  assert.match(page.text(), /The cards did not load\. Try again/);
  const only = await members({ seesMoney: true }, (call, query) => call.path === '/v1/desk/members-list' && query.get('cards') ? ok({ cardProblems: {}, charges: false }) : undefined);
  assert.match(only.page.html(), /ml-c-next"><span class="meta">Not loaded</, 'the cards came, the days did not');
});

test('Text opens the message box with exactly the ones who are ticked, and sends nothing', async () => {
  const { page } = await members();
  assert.doesNotMatch(page.html(), /data-act="ml-write"/);
  await page.click('ml-pick', { 'data-id': id(1) });
  await page.click('ml-pick', { 'data-id': id(3) });
  await page.click('ml-pick', { 'data-id': id(2) });
  await page.click('ml-pick', { 'data-id': id(2) });
  assert.match(page.text(), /2 chosen Text Email Clear/);
  await page.tap('ml-write', 'Text');
  assert.deepEqual(((page.context as any).CrmUi && [...page.html().matchAll(/class="basket-chip">(\w+)/g)].map(row => row[1])), ['Ana', 'Cal']);
  assert.equal(page.sent.length, 0);
  const all = await members();
  await all.page.tap('ml-all', 'All 4 shown');
  await all.page.tap('ml-write', 'Email');
  assert.equal([...all.page.html().matchAll(/class="basket-chip"/g)].length, 4);
  assert.equal(all.page.sent.length, 0);
});

test('another list starts with nobody chosen, and a login that cannot send messages is not asked to choose', async () => {
  const { page } = await members();
  await page.tap('ml-all', 'All 4 shown');
  await page.click('ml-list', { 'data-view': 'away' });
  assert.doesNotMatch(page.text(), /chosen/);
  const quiet = await members({}, undefined, '#members', { messaging: false });
  await quiet.page.tap('ml-all', 'All 4 shown');
  assert.doesNotMatch(quiet.page.html(), /data-act="ml-write"/);
});

test('only an owner gets the file, and no cell in it can run as a formula', async () => {
  assert.doesNotMatch((await members()).page.html(), /ml-download/);
  const { page } = await members({ canDownload: true, seesMoney: true });
  assert.match(page.html(), /data-act="ml-download"/);
  const { csv, csvCell } = (page.context as any).CrmMembersList;
  assert.deepEqual(['=1+1', '+1', '-1', '@a', '\tx', 'Ann', 'a,b', 'say "hi"', null].map(csvCell), ["'=1+1", "'+1", "'-1", "'@a", "'\tx", 'Ann', '"a,b"', '"say ""hi"""', '']);
  const file: string = csv(money([who(8, '=HYPERLINK("http://bad")')]));
  assert.match(file, /\r\n"'=HYPERLINK\(""http:\/\/bad""\)",Sample,Waunakee,Active,9,/);
  assert.match(file, /,0\.00,month,,/);
});

test('60 rows are drawn first, and the rest when they are asked for', async () => {
  const many = Array.from({ length: 150 }, (_, i) => who(100 + i, 'Kid' + String(i).padStart(3, '0')));
  const { page, names } = await members({}, (call, query) => call.path === '/v1/desk/members-list' && !query.get('cards') ? ok({ today: TODAY, members: many, canceled: 0 }) : undefined);
  assert.equal(names().length, 60);
  assert.match(page.html(), /All 150 shown/);
  await page.tap('ml-more', 'Show more');
  assert.equal(names().length, 120);
  await page.tap('ml-more', 'Show more');
  assert.equal(names().length, 150);
  assert.doesNotMatch(page.html(), /ml-more/);
});

test('the ones who left are asked for when somebody opens that list', async () => {
  const views: string[] = [];
  const { page, names } = await members({}, (call, query) => { if (call.path === '/v1/desk/members-list') views.push(query.get('view') || query.get('cards') || 'now'); return undefined; });
  assert.deepEqual(views, ['now']);
  await page.tap('ml-list', 'Canceled');
  assert.deepEqual(views, ['now', 'canceled']);
  assert.deepEqual(names(), ['Gus']);
  assert.match(page.text(), /Gus Sample Left Oct 1/);
});

test('a row opens the student, and Back returns to the same list', async () => {
  const { page } = await members({}, undefined, '#members/away');
  await page.click('open', { 'data-id': ANA });
  assert.equal(page.where(), '#member/' + ANA);
  page.back();
  await page.settle();
  assert.equal(page.where(), '#members/away');
  assert.match(page.html(), /data-view="away" aria-pressed="true"/);
  assert.equal(ANA, id(1)); assert.equal(BEN, id(2));
});

test('an older server has no table, and Members is the list it was', async () => {
  const { page } = await members({}, call => call.path === '/v1/desk/members-list' ? { status: 404, body: { error: { code: 'not_found' } } } : undefined);
  assert.match(page.html(), /id="people-q"/);
  assert.match(page.text(), /Ana Alder/);
});

test('a list that does not load says so, and tries again', async () => {
  let broken = true;
  const { page, names } = await members({}, call => broken && call.path === '/v1/desk/members-list' ? { status: 500, body: {} } : undefined);
  assert.match(page.text(), /Members did not load\. Try again/);
  broken = false;
  await page.tap('ml-again', 'Try again');
  assert.equal(names().length, 4);
});
