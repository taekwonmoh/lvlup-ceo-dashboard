/**
 * The newsletter page: the picture of the email shows before the count, a count that fails can be
 * tried again, and "Send a test to me" says where the test went. The real page script, a tiny DOM,
 * and answers the test hands out one by one. Nothing reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const DRAFT = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
type Reply = { ok: boolean; status: number; body: any; offline?: boolean };
const ok = (body: unknown): Reply => ({ ok: true, status: 200, body });
const no = (status: number, message: string): Reply => ({ ok: false, status, body: { error: { message } } });
const draftRow = (id: string, subject: string) => ({ id, brand: 'lvlup', subject, html: '<p>Hi {first}</p>', status: 'draft', audience: { locationIds: ['verona'], includeMembers: true } });
const COUNT = ok({
  recipientCount: 42, held: [], html: '<p>Hi Riley</p>',
  summary: { ready: 42, held: 3, schools: ['Verona'], presets: [], groups: 0, members: true, leads: false, programs: [], ranks: [], leadStatuses: [] },
});

/** The page with one draft open. Preview and test answers wait until the test lets them go. */
async function open() {
  const nodes: Record<string, any> = {};
  for (const id of ['nl-count', 'nl-preview', 'nl-test-note']) nodes[id] = { id, innerHTML: '', textContent: '', className: '', srcdoc: '' };
  const button = { disabled: false, textContent: 'Send a test to me' };
  const timers: Array<(() => void) | null> = [];
  const waiting: Array<{ path: string; body: any; answer: (reply: Reply) => void }> = [];
  const toasts: string[] = [];
  let drawn = 0;
  const context = createContext({
    console,
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: (id: number) => { timers[id - 1] = null; },
    document: {
      getElementById: (id: string) => nodes[id] || null,
      querySelector: (sel: string) => (sel === '[data-nl="test"]' ? button : null),
      querySelectorAll: () => [],
      body: { contains: () => false },
    },
  }) as any;
  runInContext(readFileSync(new URL('../ui/newsletter-studio.js', import.meta.url), 'utf8'), context);
  const studio = context.CrmNewsletterStudio;
  const ctx = {
    live: true,
    schools: [{ id: 'verona' }],
    render() { drawn += 1; },
    toast(_tone: string, text: string) { toasts.push(text); },
    api(path: string, opts: { method?: string; body?: any } = {}): Promise<Reply> {
      const method = opts.method || 'GET';
      if (path === '/v1/newsletters/status') return Promise.resolve(ok({ on: true }));
      if (path === '/v1/newsletters' && method === 'GET') return Promise.resolve(ok({ drafts: [draftRow(DRAFT, 'Spring news'), draftRow(OTHER, 'Summer news')] }));
      if (path === '/v1/newsletters/templates') return Promise.resolve(ok({ starters: [], templates: [] }));
      if (path === '/v1/newsletters/history') return Promise.resolve(ok({ sends: [] }));
      if (path === '/v1/newsletters/audience/options') return Promise.resolve(ok({ schools: [{ id: 'verona', name: 'Verona' }], programs: [], ranks: [], groups: [], presets: [], leadStatuses: [] }));
      if (method === 'PATCH') return Promise.resolve(ok({ draft: draftRow(path.split('/').pop()!, 'Spring news') }));
      if (method === 'GET') return Promise.resolve(ok({ draft: draftRow(path.split('/').pop()!, 'Summer news') }));
      return new Promise(resolve => { waiting.push({ path, body: opts.body, answer: resolve }); });
    },
  };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  await studio.pull(ctx);
  return {
    nodes, button, toasts, waiting, studio, ctx, settle,
    drawn: () => drawn,
    html: () => String(studio.html(ctx)),
    /** A press on a button of the page. It does not wait for the server. */
    async press(act: string, attrs: Record<string, string> = {}) {
      studio.handle(ctx, { getAttribute: (name: string) => (name === 'data-nl' ? act : attrs[name] ?? null) });
      await settle();
    },
    /** The call that is still waiting for this path, picture or count. */
    call(end: string, pictureOnly?: boolean) {
      const found = waiting.filter(row => row.path.endsWith(end) && (pictureOnly === undefined || (row.body.pictureOnly === true) === pictureOnly));
      return found[found.length - 1];
    },
    /** The clock runs out on every wait the page has started. */
    async tooLong() { for (const fn of timers.splice(0)) fn?.(); await settle(); },
  };
}

test('the picture shows as soon as it comes, and the count says it is still counting', async () => {
  const page = await open();
  await page.press('preview', { 'data-mode': 'phone' });
  assert.equal(page.waiting.length, 2, 'two calls: one for the picture, one for the count');
  assert.equal(page.call('/preview', true).body.pictureOnly, true);
  assert.equal('pictureOnly' in page.call('/preview', false).body, false);
  assert.deepEqual(page.call('/preview', true).body.audience, page.call('/preview', false).body.audience);
  assert.equal(page.nodes['nl-count'].innerHTML, 'Counting who gets this…');
  assert.equal(page.nodes['nl-preview'].srcdoc, '');

  page.call('/preview', true).answer(ok({ pictureOnly: true, html: '<p>Hi Alex</p>', subject: 'Spring news' }));
  await page.settle();
  assert.equal(page.nodes['nl-preview'].srcdoc, '<p>Hi Alex</p>', 'the picture did not wait for the count');
  assert.equal(page.nodes['nl-preview'].className, 'nl-preview-frame phone');
  assert.equal(page.nodes['nl-count'].innerHTML, 'Counting who gets this…');
  assert.match(page.html(), /id="nl-count" role="status">Counting who gets this…<\/p>/, 'and it still says so when the page is drawn again');

  page.call('/preview', false).answer(COUNT);
  await page.settle();
  assert.match(page.nodes['nl-count'].innerHTML, /^42 addresses at Verona\. Families that share an email are counted once\. 3 held back\./);
  assert.equal(page.nodes['nl-preview'].srcdoc, '<p>Hi Alex</p>', 'the picture stays as it was');
  assert.deepEqual(page.toasts, []);
});

test('a count that fails says so with a way to try again, and the picture stays', async () => {
  const page = await open();
  await page.press('preview', { 'data-mode': 'desktop' });
  page.call('/preview', true).answer(ok({ pictureOnly: true, html: '<p>Hi Alex</p>', subject: 'Spring news' }));
  page.call('/preview', false).answer({ ok: false, status: 0, body: null, offline: true });
  await page.settle();
  assert.equal(page.nodes['nl-count'].innerHTML, 'Could not count who gets this. Try again. <button type="button" class="nl-quiet" data-nl="count">Count again</button>');
  assert.equal(page.nodes['nl-preview'].srcdoc, '<p>Hi Alex</p>');
  assert.match(page.html(), /Could not count who gets this\. Try again\. <button type="button" class="nl-quiet" data-nl="count">Count again<\/button>/);

  // Trying again counts again. The picture is asked for again too, and it is the same made-up family.
  page.waiting.length = 0;
  await page.press('count');
  assert.equal(page.waiting.length, 2);
  assert.equal(page.nodes['nl-count'].innerHTML, 'Counting who gets this…');
  assert.equal(page.nodes['nl-preview'].srcdoc, '<p>Hi Alex</p>', 'the picture is still there while it counts');
  page.call('/preview', false).answer(COUNT);
  await page.settle();
  assert.match(page.nodes['nl-count'].innerHTML, /^42 addresses at Verona\./);
  assert.equal(page.nodes['nl-preview'].srcdoc, '<p>Hi Alex</p>', 'a real family is not swapped in when the count comes');
});

test('a count that takes too long stops waiting, and a late answer is still shown', async () => {
  const page = await open();
  await page.press('preview', { 'data-mode': 'desktop' });
  page.call('/preview', true).answer(ok({ pictureOnly: true, html: '<p>Hi Alex</p>', subject: 'Spring news' }));
  await page.tooLong();
  assert.match(page.nodes['nl-count'].innerHTML, /^Could not count who gets this\. Try again\. <button/);
  assert.equal(page.nodes['nl-preview'].srcdoc, '<p>Hi Alex</p>');
  page.call('/preview', false).answer(COUNT);
  await page.settle();
  assert.match(page.nodes['nl-count'].innerHTML, /^42 addresses at Verona\./);
});

test('a reason the server gives is said as it is, and nothing a server sends becomes part of the page', async () => {
  const page = await open();
  await page.press('count');
  page.call('/preview', true).answer(no(403, 'This login cannot email leads. <b>x</b>'));
  page.call('/preview', false).answer(no(403, 'This login cannot email leads. <b>x</b>'));
  await page.settle();
  assert.equal(page.nodes['nl-count'].innerHTML, 'This login cannot email leads. &lt;b&gt;x&lt;/b&gt; Could not count who gets this. Try again. <button type="button" class="nl-quiet" data-nl="count">Count again</button>');
  assert.equal(page.nodes['nl-preview'].srcdoc, '');
  assert.deepEqual(page.toasts, []);
});

test('when the picture cannot be drawn on its own, the one in the count answer is used', async () => {
  const page = await open();
  await page.press('preview', { 'data-mode': 'desktop' });
  page.call('/preview', false).answer(COUNT);
  await page.settle();
  assert.equal(page.nodes['nl-preview'].srcdoc, '', 'the count came first, and the picture is still on its way');
  page.call('/preview', true).answer({ ok: false, status: 0, body: null, offline: true });
  await page.settle();
  assert.equal(page.nodes['nl-preview'].srcdoc, '<p>Hi Riley</p>');
  assert.match(page.nodes['nl-count'].innerHTML, /^42 addresses/);
});

test('an answer for a newsletter that is no longer open is thrown away', async () => {
  const page = await open();
  await page.press('preview', { 'data-mode': 'desktop' });
  const [picture, count] = [page.call('/preview', true), page.call('/preview', false)];
  await page.press('open', { 'data-id': OTHER });
  picture.answer(ok({ pictureOnly: true, html: '<p>Old</p>', subject: 'Spring news' }));
  count.answer(COUNT);
  await page.settle();
  assert.equal(page.nodes['nl-preview'].srcdoc, '');
  assert.equal(page.nodes['nl-count'].innerHTML, 'Counting who gets this…', 'nothing was written by the old answers');
  assert.doesNotMatch(page.html(), /Counting who gets this|42 addresses at/, 'and the page for the other newsletter shows neither');
});

test('Send a test to me says where it went, and two presses send one test', async () => {
  const page = await open();
  await page.press('test');
  assert.equal(page.button.disabled, true);
  assert.equal(page.button.textContent, 'Sending the test…');
  assert.match(page.html(), /data-nl="test" disabled>Sending the test…<\/button>/);
  await page.press('test');
  await page.press('test');
  assert.equal(page.waiting.filter(row => row.path.endsWith('/test')).length, 1, 'one test, however often the button is pressed');

  page.call('/test').answer(ok({ sent: true, status: 'sent', reason: null, to: 'riley.sample@example.test' }));
  await page.settle();
  assert.equal(page.nodes['nl-test-note'].textContent, 'Test sent to riley.sample@example.test. Check your inbox.');
  assert.equal(page.button.disabled, false);
  assert.equal(page.button.textContent, 'Send a test to me');
  assert.match(page.html(), /<p class="nl-note" id="nl-test-note" role="status">Test sent to riley\.sample@example\.test\. Check your inbox\.<\/p>/);
  assert.match(page.html(), /data-nl="test">Send a test to me<\/button>/);

  // After it is done the button works again.
  await page.press('test');
  assert.equal(page.waiting.filter(row => row.path.endsWith('/test')).length, 2);
  assert.equal(page.nodes['nl-test-note'].textContent, '', 'the old note is gone while the new test is on its way');
});

test('a test that did not go out says why, in the words of the server', async () => {
  for (const [reply, words] of [
    [no(409, 'Email delivery is off. Nothing was sent.'), 'Email delivery is off. Nothing was sent.'],
    [ok({ sent: false, status: 'dropped', reason: 'allowlist', to: 'riley.sample@example.test', message: 'Email is in test mode, and your address is not on the test list. Nothing was sent.' }), 'Email is in test mode, and your address is not on the test list. Nothing was sent.'],
    [ok({ sent: false, status: 'failed', reason: 'send_error' }), 'The test did not send.'],
    [{ ok: false, status: 0, body: null, offline: true }, 'The test did not send. Check your connection and try again.'],
    [no(400, '<img src=x onerror=1>'), '<img src=x onerror=1>'],
  ] as Array<[Reply, string]>) {
    const page = await open();
    await page.press('test');
    page.call('/test').answer(reply);
    await page.settle();
    assert.equal(page.nodes['nl-test-note'].textContent, words);
    assert.equal(page.button.disabled, false);
    assert.doesNotMatch(page.html(), /<img src=x/, 'it is written as words, never as part of the page');
  }
});

test('a test answer that comes after another newsletter is opened is not written under that one', async () => {
  const page = await open();
  await page.press('test');
  const first = page.call('/test');
  assert.ok(first.path.includes(DRAFT));
  await page.press('open', { 'data-id': OTHER });
  assert.match(page.html(), /data-nl="test">Send a test to me<\/button>/, 'the other newsletter has its own button, and it is free');

  // The other newsletter can have a test of its own while the first is still on its way.
  await page.press('test');
  const second = page.call('/test');
  assert.ok(second.path.includes(OTHER));
  assert.match(page.html(), /data-nl="test" disabled>Sending the test…<\/button>/);

  first.answer(ok({ sent: true, status: 'sent', reason: null, to: 'riley.sample@example.test' }));
  await page.settle();
  assert.equal(page.nodes['nl-test-note'].textContent, '', 'nothing is written under the newsletter that is open now');
  assert.doesNotMatch(page.html(), /Test sent to/);
  assert.match(page.html(), /data-nl="test" disabled>Sending the test…<\/button>/, 'its own test is still on its way');
  assert.deepEqual(page.toasts, ['“Spring news”: Test sent to riley.sample@example.test. Check your inbox.'], 'the answer is still told, with the name of the newsletter it was for');

  second.answer(no(409, 'Email delivery is off. Nothing was sent.'));
  await page.settle();
  assert.equal(page.nodes['nl-test-note'].textContent, 'Email delivery is off. Nothing was sent.');
  assert.equal(page.button.disabled, false);
  assert.equal(page.toasts.length, 1);
});

test('back on a newsletter whose test is still on its way, the button waits and the answer is shown there', async () => {
  const page = await open();
  await page.press('test');
  const first = page.call('/test');
  await page.press('open', { 'data-id': OTHER });
  await page.press('open', { 'data-id': DRAFT });
  assert.match(page.html(), /data-nl="test" disabled>Sending the test…<\/button>/);
  await page.press('test');
  assert.equal(page.waiting.filter(row => row.path.endsWith('/test')).length, 1, 'still one test for this newsletter');
  first.answer(ok({ sent: true, status: 'sent', reason: null, to: 'riley.sample@example.test' }));
  await page.settle();
  assert.equal(page.nodes['nl-test-note'].textContent, 'Test sent to riley.sample@example.test. Check your inbox.');
  assert.deepEqual(page.toasts, []);
});

test('a test that went to the shared test inbox says so', async () => {
  const page = await open();
  await page.press('test');
  page.call('/test').answer(ok({ sent: true, status: 'sent', reason: null, to: 'inbox@example.test', redirected: true }));
  await page.settle();
  assert.equal(page.nodes['nl-test-note'].textContent, 'Test sent to inbox@example.test, the test inbox. Check that inbox.');
});

test('the count and the send question of one newsletter do not show on the next one', async () => {
  const page = await open();
  await page.press('count');
  page.call('/preview', true).answer(ok({ pictureOnly: true, html: '<p>Hi Alex</p>', subject: 'Spring news' }));
  page.call('/preview', false).answer(COUNT);
  await page.settle();
  assert.match(page.html(), /id="nl-count" role="status">42 addresses at Verona\./);
  await page.press('ask-send');
  page.call('/preview', false).answer(COUNT);
  await page.settle();
  assert.match(page.html(), /Send this newsletter to 42 addresses\?/);

  await page.press('open', { 'data-id': OTHER });
  assert.doesNotMatch(page.html(), /42 addresses|3 held back|Send this newsletter to/, 'the other newsletter has not been counted yet');
  assert.match(page.html(), /id="nl-count" role="status"><\/p>/);
});
