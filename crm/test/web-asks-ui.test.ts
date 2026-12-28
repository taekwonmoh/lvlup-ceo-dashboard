/** Families who wrote on the websites: Today on both sides, a lead, the parties page, and where sales came from. Invented answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { full, ok, TODAY } from './live-desk-fixtures.ts';
import { ninja, no } from './gn-pages-fixtures.ts';
import vm from 'node:vm';
import { bootDesk, openDesk, type Reply } from './live-desk-harness.ts';

const ask = (n: number, over: Record<string, unknown> = {}) => ({
  id: 'ask-' + n, leadId: 'lead-' + n, locationId: 'goninjaW', source: 'goninja.net', what: 'Asked on goninja.net', about: 'Camp: June 14 to 18', message: 'Is there a <b>bus</b>?', name: 'Jordan Sample', phone: '(608) 555-0123', email: 'jordan@example.test',
  childAge: '8', groupSize: null, groupOn: null, texts: true, needsCall: true, called: false, at: TODAY + 'T21:05:00.000Z', ...over,
});
const CHAT = ask(2, { locationId: 'waunakee', source: 'chat', what: 'Website chat', about: '', message: 'What time is class?', name: 'Dana Example', phone: '', email: 'dana@example.test', childAge: '', texts: false });
const LIST = '/v1/web-requests', SOURCES = '/v1/web-requests/sources';
const today = (answer: (path: string, method: string) => Reply | undefined) => openDesk('#today', full, call => answer(call.path, call.method));

test('off, before the update, and for an instructor: nothing on the page', async () => {
  const plain = await today(() => undefined);
  for (const answer of [ok({ calls: [] }), no(404, 'not_found', 'Not found.'), no(403, 'forbidden', 'No.')]) {
    const page = await today(path => (path === LIST ? answer : undefined));
    assert.equal(page.html(), plain.html());
    assert.ok(!page.html().includes('wr-'));
  }
  const coach = await today(path => (path === '/v1/me' ? ok({ ...(full(path).body as object), platformRole: 'coach' }) : path === LIST ? ok({ calls: [ask(1)] }) : undefined));
  assert.equal(coach.count(LIST), 0);
});

test('Today says who to call and what they asked, with the phone as plain text, and Called takes it off', async () => {
  const saves: string[] = [];
  const page = await today((path, method) => { if (path === LIST) return ok({ calls: [ask(1), CHAT] }); if (method === 'POST' && path.startsWith(LIST)) { saves.push(path); return ok({ ok: true }); } });
  const text = page.text();
  for (const words of ['Call Jordan Sample: (608) 555-0123', 'Asked on goninja.net · Camp: June 14 to 18', 'Child is 8', 'Is there a &lt;b&gt;bus&lt;/b&gt;?', 'Texts are OK', 'Write to Dana Example: dana@example.test', 'Website chat', 'What time is class?']) assert.ok(text.includes(words), words);
  assert.ok(!/href="(?:tel|sms):/.test(page.html()));
  await page.tap('wr-called', 'Jordan Sample');
  assert.deepEqual(saves, [LIST + '/ask-1/called']);
  assert.match(page.html(), /Called<\/span><button type="button" class="textbtn" data-act="wr-undo" data-id="ask-1"/);
  await page.tap('wr-undo', 'Jordan Sample');
  assert.equal(saves[1], LIST + '/ask-1/not-called');
  assert.match(page.html(), /data-act="wr-called" data-id="ask-1"/);
  await page.tap('wr-called', 'Answered');
  assert.equal(saves[2], LIST + '/ask-2/called');
});

test('a page with more than one location says which one, and a page of one does not', async () => {
  const two = [ask(1, { locationId: 'waunakee', source: 'chat', what: 'Website chat' }), ask(2, { locationId: 'verona', source: 'chat', what: 'Website chat', name: 'Lee Example' })];
  const card = (html: string, name: string) => html.split('<li class="fc-task wr-ask">').find(one => one.includes(name))!.replace(/<[^>]*>/g, ' ');
  const page = await today(path => (path === LIST ? ok({ calls: two }) : undefined));
  assert.match(card(page.html(), 'Jordan Sample'), /Waunakee · Website chat/);
  assert.match(card(page.html(), 'Lee Example'), /Verona · Website chat/);
  const gn = async (goninja: string, calls: unknown[]) => {
    const S = ninja({}), desk = bootDesk('#today', (path, body, method = 'GET', query = new URLSearchParams()) => (path === LIST ? ok({ calls }) : S.answer(path, body, method, query)), 1360, '', { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja }) });
    await desk.settle();
    return desk.html();
  };
  const both = await gn('all', [ask(1), ask(2, { locationId: 'goninjaV', name: 'Lee Example' })]);
  assert.match(card(both, 'Jordan Sample'), /Go Ninja Waunakee · Asked on goninja\.net/);
  assert.match(card(both, 'Lee Example'), /Go Ninja Verona · Asked on goninja\.net/);
  assert.ok(!card(await gn('goninjaW', [ask(1)]), 'Jordan Sample').includes('Go Ninja Waunakee'));
});

test('the CRM is down: nothing new on the page, unless a switch was seen on', async () => {
  const later = (page: { context: any }) => vm.runInContext('{ const was = Date.now; Date.now = () => was() + 61000; }', page.context);
  const DOWN: Reply = { status: 503, body: null };
  for (const [hash, path, on, off, words] of [
    ['#today', LIST, { on: true, calls: [] }, { on: false, calls: [] }, /The families who wrote on the website did not load\./], ['#today', LIST, { calls: [ask(1)] }, { calls: [] }, /The families who wrote on the website did not load\./],
    ['#ads', SOURCES, { on: true, days: 90, rows: [] }, { on: false }, /This table did not load\./],
  ] as const) {
    const open = async (first: Reply) => {
      let answer = first;
      const page = await openDesk(hash, full, call => (call.path === path ? answer : undefined));
      answer = DOWN; later(page); page.go('#shop'); await page.settle(); page.go(hash); await page.settle();
      assert.ok(page.count(path) >= 2, 'it was asked again');
      return page;
    };
    assert.match((await open(ok(on))).html(), words, path);
    for (const never of [DOWN, ok(off)]) { const text = (await open(never)).html(); assert.ok(!words.test(text) && !text.includes('wr-retry'), path + ' ' + never.status + (/.{200}(?:did not load|wr-retry).{80}/.exec(text) || '')); }
  }
});

test('no answer is said in words, and one press is one save', async () => {
  let give!: (reply: Reply) => void;
  const page = bootDesk('#today', (path, _body, method) => (path === LIST ? ok({ calls: [ask(1)] }) : method === 'POST' && path.startsWith(LIST) ? new Promise<Reply>(resolve => { give = resolve; }) : full(path)), 1280);
  await page.settle();
  page.click('wr-called', { 'data-id': 'ask-1' }); page.click('wr-called', { 'data-id': 'ask-1' });
  await page.settle();
  assert.equal(page.count(LIST + '/ask-1/called'), 1);
  assert.match(page.html(), /data-act="wr-called" data-id="ask-1" disabled>Saving/);
  give({ status: 503, body: null }); await page.settle();
  assert.match(page.html(), /We do not know if this was saved\. Press the button again\./);
});

test('more than five are behind one button', async () => {
  const page = await today(path => (path === LIST ? ok({ calls: Array.from({ length: 7 }, (_, n) => ask(n + 1)) }) : undefined));
  assert.equal((page.html().match(/data-act="wr-called"/g) || []).length, 5);
  await page.tap('wr-all', 'Show all 7');
  assert.equal((page.html().match(/data-act="wr-called"/g) || []).length, 7);
});

test('a lead shows what was asked, the message, and whether texts are OK', async () => {
  const lead = { id: 'lead-1', kind: 'lead', name: 'Jordan Sample', guardianName: 'Jordan Sample', locationId: 'waunakee', source: 'chat', sourceBadge: 'Website chat', pipelineStatus: 'new' };
  const show = async (row: Record<string, unknown>) => openDesk('#pipeline', full, call => (call.path === '/v1/members/pipeline' ? ok({ status: 'leads', counts: { leads: 1 }, rows: [row], live: true, sample: false }) : undefined));
  const page = await show({ ...lead, asks: [ask(1, { locationId: 'waunakee', texts: false }), ask(2, { needsCall: false, message: '', about: 'tigers' })] });
  const text = page.text();
  for (const words of ['Camp: June 14 to 18', 'bus', '(608) 555-0123', 'Do not text: they did not say yes to it', 'Texts are OK', 'tigers']) assert.ok(text.includes(words), words + text.slice(-800));
  assert.equal((page.html().match(/data-act="wr-called"/g) || []).length, 1);
  assert.ok(!(await show(lead)).html().includes('wr-'));
});

test('the Ads page has the table of sources only while its switch is on, and money only for the money side', async () => {
  const rows = [{ source: 'meta', label: 'Facebook and Instagram', requests: 3, parties: 1, camps: 2, moneyCents: 123456 }, { source: 'website', label: 'Website, no ad', requests: 1, parties: 0, camps: 0, moneyCents: 0 }];
  const asked: string[] = [];
  const open = (body: unknown) => openDesk('#ads', full, (call, query) => { if (call.path !== SOURCES) return undefined; asked.push(String(query.get('days'))); return ok(body); });
  const page = await open({ on: true, days: 90, rows });
  for (const words of ['Where Go Ninja sales came from', 'Facebook and Instagram 3 1 2 $1,234.56', 'Website, no ad']) assert.ok(page.text().includes(words), words + page.text().slice(-900));
  await page.tap('wr-days', '30 days');
  assert.deepEqual(asked, ['90', '30']);
  const desk = await open({ on: true, days: 90, rows: rows.map(({ moneyCents, ...row }) => row) });
  assert.ok(desk.text().includes('Facebook and Instagram 3 1 2') && !desk.text().includes('$1,234'));
  assert.ok(!(await open({ on: false })).text().includes('Where Go Ninja sales came from'));
});

test('Go Ninja: Today has the families who asked and the parties not finished, and the parties page lists them', async () => {
  const late = { id: 'late-1', name: 'Casey Example', phone: '(608) 555-0144', email: 'casey@example.test', wanted: { date: TODAY, time: '13:00' }, why: 'declined', tries: 2, triedAt: TODAY + 'T20:00:00.000Z' };
  const boot = async (hash: string, more: Record<string, unknown>) => {
    const S = ninja({});
    const posts: string[] = [];
    let list: unknown[] = [late];
    const desk = bootDesk(hash, (path: string, body: any, method = 'GET', query = new URLSearchParams()) => {
      if (path === LIST) return ok({ calls: more.calls || [] });
      if (path === SOURCES) return ok({ on: true, days: 90, rows: [{ source: 'google', label: 'Google', requests: 1, parties: 2, camps: 0 }] });
      if (path.startsWith('/v1/parties/unfinished/')) { posts.push(path); list = []; return ok({ ok: true }); }
      const reply = S.answer(path, body, method, query);
      if (path === '/v1/parties/board' && more.late) return ok({ locationId: 'goninjaW', school: 'Waunakee', bookingOn: true, today: TODAY, may: { times: false, book: true }, times: [], attention: {}, ...(reply.status === 200 ? reply.body : {}), notFinished: list });
      return reply;
    }, 1360, '', { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) });
    await desk.settle();
    return { desk, posts, text: () => desk.html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') };
  };
  const page = await boot('#today', { calls: [ask(1), CHAT], late: true });
  for (const words of ['Asked on the website', 'Call Jordan Sample', '1 party was not finished online']) assert.ok(page.text().includes(words), words + page.text().slice(0, 1500));
  assert.ok(!page.text().includes('Dana Example'), 'an LVLUP family is not on the Go Ninja side');
  page.desk.click('gh-go', { 'data-hash': '#parties' }); await page.desk.settle();
  for (const words of ['Not finished', 'Call Casey Example', 'The card was declined', '2 tries', 'Phone: (608) 555-0144', 'Nothing was sent to them.']) assert.ok(page.text().includes(words), words + page.text().slice(0, 1500));
  page.desk.click('pd-called', { 'data-id': 'late-1' }); await page.desk.settle();
  assert.deepEqual(page.posts, ['/v1/parties/unfinished/late-1/called']);
  assert.ok(!page.text().includes('Casey Example') && page.text().includes('Taken off the list.'));
  const leads = await boot('#leads', {});
  assert.ok(leads.text().includes('Where Go Ninja sales came from') && leads.text().includes('Google 1 2 0'), leads.text().slice(-900));
  const plain = await boot('#today', {});
  assert.ok(!/Asked on the website|not finished online/.test(plain.text()));
});
