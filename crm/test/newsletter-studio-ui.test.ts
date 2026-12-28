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

/*
 * From here on: answers that come late. The whole page is drawn the way the staff shell draws it.
 * The page is asked for its HTML while the old boxes are still on screen, then the boxes are
 * replaced and bound. A small made-up server keeps the newsletters, and a call the test names
 * waits until the test lets it go.
 */
const THIRD = '00000000-0000-4000-8000-0000000000d3';
const at = (id: string) => '/v1/newsletters/' + id;
const plain = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const copy = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
type Row = { id: string; brand: string; subject: string; html: string; status: string; audience: Record<string, unknown> };
type Held = { method: string; path: string; body: any; answer: (reply: Reply) => void; go: () => void };
const shelf = (): Row[] => [
  { id: DRAFT, brand: 'lvlup', subject: 'Spring news', html: '<p>Spring words</p>', status: 'draft', audience: { locationIds: ['verona'], includeMembers: true } },
  { id: OTHER, brand: 'lvlup', subject: 'Summer news', html: '<p>Summer words</p>', status: 'draft', audience: { locationIds: ['verona'], includeMembers: true } },
  { id: THIRD, brand: 'lvlup', subject: 'Autumn news', html: '<p>Autumn words</p>', status: 'draft', audience: { locationIds: ['verona'], includeMembers: true } },
];

async function desk(opts: { hold?: (method: string, path: string) => boolean; rows?: Row[] } = {}) {
  const rows = new Map((opts.rows || shelf()).map(row => [row.id, row]));
  const templates: any[] = [{ id: 't1', name: 'Belt test template', brand: 'lvlup', subject: 'Belt test news', html: '<p>Belt test words</p>' }];
  const made: any[] = [];
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const waiting: Held[] = [];
  const toasts: string[] = [];
  const timers = new Map<number, () => void>();
  const uploads: Array<{ answer: (reply: Reply) => void }> = [];
  let clock = 0;
  let nodes: Record<string, any> = {};
  let screen = '';
  let fresh = 0;

  /** The made-up server. It answers the way the real one does, as far as the page can tell. */
  function server(method: string, path: string, body: any): Reply {
    if (path === '/v1/newsletters/status') return ok({ on: true });
    if (path === '/v1/newsletters' && method === 'GET') return ok({ drafts: copy([...rows.values()]) });
    if (path === '/v1/newsletters/templates' && method === 'GET') return ok({ starters: [{ brand: 'lvlup', name: 'LVLUP starter', subject: 'Starter news', html: '<p>Starter words</p>' }], templates: copy(templates) });
    if (path === '/v1/newsletters/templates') { made.push(body); return ok({}); }
    if (path === '/v1/newsletters/history') return ok({ sends: [{ id: 's1', subject: 'Sent in March', status: 'sent', sent_count: 3 }, { id: 's2', subject: 'Sent in April', status: 'sent', sent_count: 4 }] });
    if (path.startsWith('/v1/newsletters/history/')) return ok({ recipients: [{ email: (path.endsWith('s1') ? 'riley' : 'jordan') + '.sample@example.test', status: 'sent' }] });
    if (path === '/v1/newsletters/audience/options') return ok({ schools: [{ id: 'verona', name: 'Verona' }, { id: 'waunakee', name: 'Waunakee' }], programs: [], ranks: [], groups: [], presets: [], leadStatuses: [] });
    const add = (from: { brand: string; subject: string; html: string; audience?: Record<string, unknown> }) => {
      fresh += 1;
      const row: Row = { id: `00000000-0000-4000-8000-00000000000${fresh}`, brand: from.brand, subject: from.subject, html: from.html, status: 'draft', audience: copy(from.audience || {}) };
      rows.set(row.id, row);
      return ok({ draft: copy(row) });
    };
    if (path === '/v1/newsletters') return add(body);
    const [id, verb] = path.slice('/v1/newsletters/'.length).split('/');
    const row = rows.get(id);
    if (!row) return no(404, 'Not found.');
    if (method === 'GET') return ok({ draft: copy(row) });
    if (method === 'PATCH') {
      if (row.status !== 'draft') return no(409, 'Cancel the schedule before editing this newsletter.');
      Object.assign(row, { subject: body.subject, html: body.html, brand: body.brand, audience: body.audience });
      return ok({ draft: copy(row), saved: true });
    }
    if (verb === 'duplicate') return add(row);
    if (verb === 'preview') return body.pictureOnly ? ok({ pictureOnly: true, html: '<p>Picture</p>', subject: row.subject }) : COUNT;
    if (verb === 'test') return ok({ sent: true, status: 'sent', reason: null, to: 'riley.sample@example.test' });
    if (verb === 'send') { row.status = 'sending'; return ok({ queued: true, remaining: 0 }); }
    if (verb === 'schedule') { row.status = 'scheduled'; return ok({ queued: true, scheduled: true, remaining: 0 }); }
    if (verb === 'continue') return ok({ remaining: 0 });
    if (verb === 'cancel') { row.status = 'draft'; return ok({ canceled: true }); }
    if (verb === 'reschedule') return ok({ rescheduled: true });
    if (verb === 'retry-uncertain') return ok({ retried: 1, reconciled: 2 });
    return no(404, 'Not found.');
  }

  const box = (id: string, more: Record<string, unknown> = {}) => {
    const on: Record<string, Array<(event: any) => void>> = {};
    return {
      id, value: '', innerHTML: '', textContent: '', className: '', srcdoc: '', checked: false, disabled: false, open: false, files: [] as unknown[],
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type: string, fn: (event: any) => void) { (on[type] ||= []).push(fn); },
      fire(type: string, event: any = {}) { for (const fn of on[type] || []) fn(event); },
      querySelectorAll: () => [], focus() {}, click() {},
      ...more,
    };
  };
  /** The boxes of the page that was just drawn, with what each one holds. */
  function boxes(html: string): Record<string, any> {
    const out: Record<string, any> = {};
    const attr = (id: string, name: string) => (html.match(new RegExp(`id="${id}"[^>]*\\s${name}="([^"]*)"`)) || [])[1];
    const inner = (id: string, tag: string) => (html.match(new RegExp(`<${tag}[^>]*id="${id}"[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1];
    const editor = html.match(/<div id="nl-editor" class="nl-editor" contenteditable="(true|false)">([\s\S]*?)<\/div><div class="nl-drop"/);
    if (editor) out['nl-editor'] = box('nl-editor', { innerHTML: editor[2] });
    const source = inner('nl-source', 'textarea');
    if (source !== undefined) out['nl-source'] = box('nl-source', { value: plain(source) });
    for (const id of ['nl-subject', 'nl-when', 'nl-dialog-value']) if (html.includes(`id="${id}"`)) out[id] = box(id, { value: plain(attr(id, 'value') || '') });
    for (const id of ['nl-members', 'nl-leads']) if (html.includes(`id="${id}"`)) out[id] = box(id, { checked: new RegExp(`id="${id}" type="checkbox" checked`).test(html) });
    for (const id of ['nl-program', 'nl-rank', 'nl-group', 'nl-drop', 'nl-file', 'nl-image-bar', 'nl-preview']) if (html.includes(`id="${id}"`)) out[id] = box(id);
    for (const id of ['nl-save', 'nl-test-note', 'nl-count']) if (html.includes(`id="${id}"`)) out[id] = box(id, { textContent: plain(inner(id, 'p') || ''), innerHTML: inner(id, 'p') || '' });
    return out;
  }

  const context = createContext({
    console,
    setTimeout: (fn: () => void) => { clock += 1; timers.set(clock, fn); return clock; },
    clearTimeout: (id: number) => { timers.delete(id); },
    document: {
      getElementById: (id: string) => nodes[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      execCommand: (cmd: string, _ui: boolean, value: string) => { if (cmd === 'insertHTML' && nodes['nl-editor']) nodes['nl-editor'].innerHTML += value; },
      body: { contains: () => false },
    },
    CrmEmailPictures: {
      prepare: (file: unknown) => Promise.resolve(file),
      put: () => new Promise<Reply>(resolve => { uploads.push({ answer: resolve }); }),
      get: () => Promise.resolve(''),
    },
  }) as any;
  runInContext(readFileSync(new URL('../ui/newsletter-studio.js', import.meta.url), 'utf8'), context);
  const studio = context.CrmNewsletterStudio;
  const page = {
    hold: opts.hold || (() => false),
    rows, calls, waiting, toasts, made, uploads, studio,
    ctx: {
      live: true,
      schools: [{ id: 'verona' }, { id: 'waunakee' }],
      /** As the shell does it: the HTML first, while the old boxes are on screen. Then the new boxes, then bind. */
      render() {
        screen = String(studio.html(page.ctx));
        nodes = boxes(screen);
        studio.bind(page.ctx);
      },
      toast(_tone: string, text: string) { toasts.push(text); },
      api(path: string, o: { method?: string; body?: any } = {}): Promise<Reply> {
        const method = o.method || 'GET';
        const body = copy(o.body);
        calls.push({ method, path, body });
        if (!page.hold(method, path)) return Promise.resolve(server(method, path, body));
        return new Promise(resolve => {
          const row: Held = {
            method, path, body,
            answer(reply) { waiting.splice(waiting.indexOf(row), 1); resolve(reply); },
            go() { row.answer(server(method, path, body)); },
          };
          waiting.push(row);
        });
      },
    },
    async settle() { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); },
    /** What is on screen now. */
    screen: () => screen,
    /** What the page would draw now. */
    html: () => String(studio.html(page.ctx)),
    box: (id: string) => nodes[id],
    subject: () => String(nodes['nl-subject']?.value),
    words: () => String(nodes['nl-editor']?.innerHTML),
    /** The newsletter whose row is marked as the open one. */
    openRow: () => (page.html().match(/class="on" data-nl="open" data-id="([^"]+)"/) || [])[1],
    saved: (id: string) => rows.get(id)!,
    sent: (method: string, end = '') => calls.filter(row => row.method === method && row.path.endsWith(end)),
    held: (method: string, end = '') => waiting.filter(row => row.method === method && row.path.endsWith(end)).pop()!,
    async press(act: string, attrs: Record<string, string> = {}) {
      studio.handle(page.ctx, { getAttribute: (name: string) => (name === 'data-nl' ? act : attrs[name] ?? null) });
      await page.settle();
    },
    /** Typing in the big box, and in the subject line. */
    async type(html: string) { nodes['nl-editor'].innerHTML = html; nodes['nl-editor'].fire('input'); await page.settle(); },
    async retitle(text: string) { nodes['nl-subject'].value = text; nodes['nl-subject'].fire('input'); await page.settle(); },
    /** Every wait the page has started runs out. */
    async later() { const due = [...timers.values()]; timers.clear(); for (const fn of due) fn(); await page.settle(); },
  };
  await studio.pull(page.ctx);
  return page;
}

test('another newsletter opens with its own subject and words, not the ones that were on screen', async () => {
  const page = await desk();
  assert.deepEqual([page.subject(), page.words()], ['Spring news', '<p>Spring words</p>']);
  await page.press('open', { 'data-id': OTHER });
  assert.equal(page.openRow(), OTHER);
  assert.deepEqual([page.subject(), page.words()], ['Summer news', '<p>Summer words</p>']);

  // What is typed now is saved to the newsletter that is open. The first one keeps its own.
  await page.type('<p>Summer words, and more</p>');
  await page.later();
  assert.deepEqual(page.sent('PATCH').map(row => row.path), [at(OTHER)]);
  assert.deepEqual([page.saved(OTHER).subject, page.saved(OTHER).html], ['Summer news', '<p>Summer words, and more</p>']);
  assert.deepEqual([page.saved(DRAFT).subject, page.saved(DRAFT).html], ['Spring news', '<p>Spring words</p>']);
});

test('a save that answers after another newsletter is opened leaves that one open, and no words cross over', async () => {
  const page = await desk({ hold: method => method === 'PATCH' });
  await page.type('<p>Spring words, and more</p>');
  await page.later();
  const first = page.held('PATCH');
  assert.equal(first.path, at(DRAFT));
  await page.press('open', { 'data-id': OTHER });
  first.go();
  await page.settle();
  assert.equal(page.openRow(), OTHER, 'the late answer did not bring the first newsletter back');
  assert.deepEqual([page.subject(), page.words()], ['Summer news', '<p>Summer words</p>']);
  assert.match(page.html(), /id="nl-save">Drafts save as you type\.<\/p>/, 'the saving note of the first one is not shown under the second');

  await page.retitle('Summer news, week two');
  await page.type('<p>Summer words, and more</p>');
  await page.later();
  const second = page.held('PATCH');
  assert.equal(second.path, at(OTHER), 'the next save goes to the newsletter that is open');
  assert.deepEqual([second.body.subject, second.body.html], ['Summer news, week two', '<p>Summer words, and more</p>']);
  second.go();
  await page.settle();
  assert.equal(page.sent('PATCH').length, 2);
  assert.deepEqual([page.saved(DRAFT).subject, page.saved(DRAFT).html], ['Spring news', '<p>Spring words, and more</p>']);
  assert.deepEqual([page.saved(OTHER).subject, page.saved(OTHER).html], ['Summer news, week two', '<p>Summer words, and more</p>']);
  assert.match(page.html(), /id="nl-save">Saved<\/p>/);
  assert.deepEqual(page.toasts, []);
});

test('a save that fails after another newsletter is opened is told with the name of the one it was for', async () => {
  const page = await desk({ hold: method => method === 'PATCH' });
  await page.type('<p>Spring words, and more</p>');
  await page.later();
  const first = page.held('PATCH');
  await page.press('open', { 'data-id': OTHER });
  first.answer({ ok: false, status: 0, body: null, offline: true });
  await page.settle();
  assert.equal(page.openRow(), OTHER);
  assert.doesNotMatch(page.html(), /Could not save/, 'nothing is written on the page of the other newsletter');
  assert.deepEqual(page.toasts, ['“Spring news”: Could not save.']);
});

test('a newsletter opened again while its save is on its way opens with what was saved', async () => {
  const page = await desk({ hold: method => method === 'PATCH' });
  await page.type('<p>Spring words, and more</p>');
  await page.later();
  const first = page.held('PATCH');
  await page.press('open', { 'data-id': OTHER });
  await page.press('open', { 'data-id': DRAFT });
  // It is not read while its save is still on its way: the server could answer with the words from before.
  assert.equal(page.sent('GET', DRAFT).length, 0);
  assert.equal(page.openRow(), OTHER);
  first.go();
  await page.settle();
  assert.equal(page.openRow(), DRAFT);
  assert.deepEqual([page.subject(), page.words()], ['Spring news', '<p>Spring words, and more</p>']);
  assert.deepEqual(page.toasts, []);

  // The same when the save was only started by leaving.
  const quick = await desk({ hold: method => method === 'PATCH' });
  await quick.type('<p>Spring words, and more</p>');
  await quick.press('open', { 'data-id': OTHER });
  await quick.press('open', { 'data-id': DRAFT });
  assert.equal(quick.openRow(), OTHER);
  quick.held('PATCH').go();
  await quick.settle();
  assert.deepEqual([quick.openRow(), quick.words()], [DRAFT, '<p>Spring words, and more</p>']);
  await quick.later();
  assert.equal(quick.sent('PATCH').length, 1, 'nothing is left to save');
});

test('words typed just before another newsletter is opened are saved to the one they were typed in', async () => {
  const page = await desk();
  await page.retitle('Spring news, week two');
  await page.type('<p>Spring words, and more</p>');
  // No wait here: the next press comes before the page has saved on its own.
  await page.press('open', { 'data-id': OTHER });
  assert.deepEqual([page.saved(DRAFT).subject, page.saved(DRAFT).html], ['Spring news, week two', '<p>Spring words, and more</p>']);
  assert.deepEqual([page.subject(), page.words()], ['Summer news', '<p>Summer words</p>']);
  // The wait that was started for the first one saves nothing into the second.
  await page.later();
  assert.deepEqual(page.sent('PATCH').map(row => row.path), [at(DRAFT)]);
  assert.deepEqual([page.saved(OTHER).subject, page.saved(OTHER).html], ['Summer news', '<p>Summer words</p>']);
});

test('two newsletters pressed one after the other: the one pressed last is open, whichever answer comes first', async () => {
  const page = await desk({ hold: (method, path) => method === 'GET' && /-0000000000d\d$/.test(path) });
  await page.press('open', { 'data-id': OTHER });
  await page.press('open', { 'data-id': THIRD });
  const [second, third] = [page.held('GET', OTHER), page.held('GET', THIRD)];
  third.go();
  await page.settle();
  assert.equal(page.openRow(), THIRD);
  second.go();
  await page.settle();
  assert.equal(page.openRow(), THIRD, 'the answer for the one pressed first came last, and it does not open');
  assert.deepEqual([page.subject(), page.words()], ['Autumn news', '<p>Autumn words</p>']);
});

test('a new newsletter, a copy, or one from a template that is made late does not take the place of the one opened since', async () => {
  for (const [act, attrs, end, note] of [
    ['new', { 'data-brand': 'lvlup' }, '/v1/newsletters', 'Your new newsletter is in Drafts.'],
    ['use-template', { 'data-id': 't1' }, '/v1/newsletters', 'Your new newsletter is in Drafts.'],
    ['duplicate', {}, '/duplicate', '“Spring news”: The copy is in Drafts.'],
  ] as Array<[string, Record<string, string>, string, string]>) {
    const page = await desk({ hold: (method, path) => method === 'POST' && path.endsWith(end) });
    await page.press(act, attrs);
    const making = page.held('POST', end);
    await page.press('open', { 'data-id': OTHER });
    making.go();
    await page.settle();
    assert.equal(page.openRow(), OTHER, act);
    assert.deepEqual([page.subject(), page.words()], ['Summer news', '<p>Summer words</p>'], act);
    assert.equal(page.rows.size, 4, 'it was made');
    assert.match(page.screen(), /data-id="00000000-0000-4000-8000-000000000001"/, 'and it is in the list of drafts');
    assert.deepEqual(page.toasts, [note]);
  }
});

test('a new newsletter opens with its own words, and what was typed in the one before is saved there first', async () => {
  for (const [act, attrs, subject, words] of [
    ['new', { 'data-brand': 'lvlup' }, 'Starter news', '<p>Starter words</p>'],
    ['use-template', { 'data-id': 't1' }, 'Belt test news', '<p>Belt test words</p>'],
    ['duplicate', {}, 'Spring news', '<p>Spring words</p>'],
  ] as Array<[string, Record<string, string>, string, string]>) {
    const page = await desk({ hold: (method, path) => method === 'POST' && !path.endsWith('/preview') });
    await page.press(act, attrs);
    // Typed while the new one is being made.
    await page.type('<p>Spring words, and more</p>');
    page.held('POST').go();
    await page.settle();
    const made = '00000000-0000-4000-8000-000000000001';
    assert.equal(page.openRow(), made, act);
    assert.deepEqual([page.subject(), page.words()], [subject, words], act);
    assert.equal(page.saved(DRAFT).html, '<p>Spring words, and more</p>', 'the words typed in the first one are saved to it');
    await page.later();
    assert.deepEqual([page.saved(made).subject, page.saved(made).html], [subject, words], 'and they are not written into the new one');
    assert.deepEqual(page.toasts, []);
  }
});

test('a preview asked for one newsletter is not asked of the next one', async () => {
  const page = await desk({ hold: (method, path) => method === 'PATCH' || path.endsWith('/preview') });
  await page.press('preview', { 'data-mode': 'desktop' });
  const saving = page.held('PATCH');
  assert.equal(saving.path, at(DRAFT));
  await page.press('open', { 'data-id': OTHER });
  saving.go();
  await page.settle();
  assert.deepEqual(page.sent('POST', '/preview'), [], 'the save came back after the newsletter was left: no picture and no count are asked for');
  assert.doesNotMatch(page.html(), /Counting who gets this/);
});

test('the send question of a newsletter that was left is not asked under another one', async () => {
  // The count comes back late.
  const late = await desk({ hold: (_method, path) => path.endsWith('/preview') });
  await late.press('ask-send');
  const counting = late.held('POST', '/preview');
  assert.ok(counting.path.startsWith(at(DRAFT)));
  await late.press('open', { 'data-id': OTHER });
  counting.go();
  await late.settle();
  assert.doesNotMatch(late.html(), /Send this newsletter to|Yes, send|42 addresses/);
  assert.equal(late.sent('POST', '/send').length, 0);

  // The save before the count comes back late: the other newsletter is not counted for a send nobody asked for.
  const early = await desk({ hold: method => method === 'PATCH' });
  await early.press('ask-schedule');
  const saving = early.held('PATCH');
  await early.press('open', { 'data-id': OTHER });
  saving.go();
  await early.settle();
  assert.deepEqual(early.sent('POST', '/preview'), []);
  assert.doesNotMatch(early.html(), /Send this newsletter to|Yes, send/);

  // Still on the same newsletter, the question is asked as before.
  const same = await desk();
  await same.press('ask-send');
  assert.match(same.html(), /Send this newsletter to 42 addresses\?/);
});

test('a send that goes on in steps keeps to its own newsletter after another one is opened', async () => {
  const page = await desk({ hold: (_method, path) => /\/(send|continue)$/.test(path) });
  await page.press('ask-send');
  await page.press('confirm-send');
  const sending = page.held('POST', '/send');
  assert.equal(sending.path, at(DRAFT) + '/send');
  await page.press('open', { 'data-id': OTHER });
  // The other newsletter has a send question of its own by now.
  await page.press('ask-send');
  assert.match(page.html(), /Send this newsletter to 42 addresses\?/);

  sending.answer(ok({ queued: true, remaining: 5 }));
  await page.settle();
  await page.later();
  const next = page.held('POST', '/continue');
  assert.equal(next.path, at(DRAFT) + '/continue', 'the next step is for the newsletter that is being sent');
  assert.equal(page.sent('POST', OTHER + '/continue').length, 0);
  next.answer(ok({ remaining: 0 }));
  await page.settle();
  assert.deepEqual(page.toasts, ['“Spring news”: Newsletter queued.']);
  assert.match(page.html(), /Send this newsletter to 42 addresses\?/, 'the question under the other newsletter is still there');
  assert.equal(page.openRow(), OTHER);
});

test('a send that stops moving says so once, after two steps that did not move', async () => {
  const page = await desk({ hold: (_method, path) => /\/(send|continue)$/.test(path) });
  await page.press('ask-send');
  await page.press('confirm-send');
  page.held('POST', '/send').answer(ok({ queued: true, remaining: 5 }));
  await page.settle();
  for (let i = 0; i < 2; i += 1) {
    await page.later();
    page.held('POST', '/continue').answer(ok({ remaining: 5 }));
    await page.settle();
  }
  assert.deepEqual(page.toasts, ['Sending paused because no further addresses went out. The timer will keep trying.']);
  assert.equal(page.sent('POST', '/continue').length, 2);
});

test('a schedule that is cancelled late does not unlock another scheduled newsletter', async () => {
  const scheduled = () => shelf().map(row => ({ ...row, status: row.id === THIRD ? 'draft' : 'scheduled' }));
  // The list of drafts waits too, so nothing but the answer itself can change the page.
  const page = await desk({ rows: scheduled() });
  page.hold = (method, path) => path.endsWith('/cancel') || (method === 'GET' && path === '/v1/newsletters');
  assert.match(page.html(), /This newsletter is scheduled\./);
  await page.press('cancel');
  const cancelling = page.held('POST', '/cancel');
  assert.equal(cancelling.path, at(DRAFT) + '/cancel');
  await page.press('open', { 'data-id': OTHER });
  assert.match(page.html(), /id="nl-editor" class="nl-editor" contenteditable="false"/);
  cancelling.go();
  await page.settle();
  assert.equal(page.openRow(), OTHER);
  assert.match(page.html(), /This newsletter is scheduled\./, 'the other newsletter is still scheduled');
  assert.match(page.html(), /id="nl-editor" class="nl-editor" contenteditable="false"/, 'and it still cannot be edited');

  // A cancel that the server refuses unlocks nothing.
  const refused = await desk({ rows: scheduled() });
  refused.hold = (method, path) => path.endsWith('/cancel') || (method === 'GET' && path === '/v1/newsletters');
  await refused.press('cancel');
  refused.held('POST', '/cancel').answer(no(409, 'Only a scheduled newsletter can be canceled.'));
  await refused.settle();
  assert.match(refused.html(), /id="nl-editor" class="nl-editor" contenteditable="false"/);

  // A cancel that works, on the newsletter that is open, unlocks it as before.
  const worked = await desk({ rows: scheduled() });
  worked.hold = (method, path) => path.endsWith('/cancel') || (method === 'GET' && path === '/v1/newsletters');
  await worked.press('cancel');
  worked.held('POST', '/cancel').go();
  await worked.settle();
  assert.match(worked.html(), /id="nl-editor" class="nl-editor" contenteditable="true"/);
});

test('a picture that finishes uploading after another newsletter is opened is not put into that one', async () => {
  const page = await desk();
  const drop = (file: unknown) => page.box('nl-drop').fire('drop', { preventDefault() {}, dataTransfer: { files: [file] } });
  drop({ name: 'spring.jpg' });
  await page.settle();
  assert.equal(page.uploads.length, 1);
  await page.press('open', { 'data-id': OTHER });
  page.uploads[0].answer(ok({ id: '11111111-1111-4111-8111-111111111111', url: '/v1/newsletters/images/11111111-1111-4111-8111-111111111111' }));
  await page.settle();
  await page.later();
  assert.equal(page.words(), '<p>Summer words</p>', 'the picture is not in the newsletter that is open now');
  assert.deepEqual(page.sent('PATCH'), [], 'and nothing is saved into it');
  assert.equal(page.saved(OTHER).html, '<p>Summer words</p>');
  assert.deepEqual(page.toasts, ['“Spring news”: The picture was not added, because another newsletter was opened. Open that newsletter and add it again.']);

  // An upload that fails late is told the same way, not written on the page of the other newsletter.
  drop({ name: 'summer.jpg' });
  await page.settle();
  await page.press('open', { 'data-id': THIRD });
  page.uploads[1].answer(no(413, 'That picture is too large.'));
  await page.settle();
  assert.doesNotMatch(page.html(), /That picture is too large/);
  assert.equal(page.toasts[1], '“Summer news”: That picture is too large.');

  // Still on the same newsletter, the picture goes in and is saved.
  drop({ name: 'autumn.jpg' });
  await page.settle();
  page.uploads[2].answer(ok({ id: '22222222-2222-4222-8222-222222222222', url: '/v1/newsletters/images/22222222-2222-4222-8222-222222222222' }));
  await page.settle();
  await page.later();
  assert.match(page.saved(THIRD).html, /^<p>Autumn words<\/p><img src="\/v1\/newsletters\/images\/22222222-2222-4222-8222-222222222222" alt="" width="480" align="center" data-nl-image="22222222-2222-4222-8222-222222222222">$/);
  assert.equal(page.toasts.length, 2);
});

test('a template is made from the newsletter it was asked for, also when its save comes back late', async () => {
  const page = await desk({ hold: method => method === 'PATCH' });
  await page.type('<p>Spring words, and more</p>');
  await page.press('save-template');
  page.box('nl-dialog-value').value = 'Spring template';
  await page.press('dialog-ok');
  const saving = page.held('PATCH');
  assert.equal(saving.path, at(DRAFT));
  await page.press('open', { 'data-id': OTHER });
  saving.go();
  await page.settle();
  assert.deepEqual(page.made, [{ name: 'Spring template', brand: 'lvlup', subject: 'Spring news', html: '<p>Spring words, and more</p>' }]);
});

test('a school chosen while a save is on its way is not undone by that save', async () => {
  const page = await desk({ hold: method => method === 'PATCH' });
  await page.type('<p>Spring words, and more</p>');
  await page.later();
  const first = page.held('PATCH');
  assert.deepEqual(first.body.audience.locationIds, ['verona']);
  await page.press('school', { 'data-id': 'waunakee' });
  first.go();
  await page.settle();
  assert.match(page.html(), /class="nl-chip on" data-nl="school" data-id="waunakee"/, 'the school is still chosen on the page');
  assert.match(page.html(), /id="nl-save">Saving…<\/p>/, 'and the page does not say it is saved yet');
  await page.later();
  const second = page.held('PATCH');
  assert.deepEqual(second.body.audience.locationIds, ['verona', 'waunakee'], 'and it is what the next save sends');
  second.go();
  await page.settle();
  assert.deepEqual(page.saved(DRAFT).audience.locationIds, ['verona', 'waunakee']);
  assert.match(page.html(), /id="nl-save">Saved<\/p>/);
});

test('sent history: the one pressed last is shown, and a closed one does not come back', async () => {
  const page = await desk({ hold: (_method, path) => path.startsWith('/v1/newsletters/history/') });
  await page.press('history', { 'data-id': 's1' });
  await page.press('history', { 'data-id': 's2' });
  const [march, april] = [page.held('GET', '/s1'), page.held('GET', '/s2')];
  april.go();
  await page.settle();
  march.go();
  await page.settle();
  assert.match(page.html(), /jordan\.sample@example\.test/);
  assert.doesNotMatch(page.html(), /riley\.sample@example\.test/);

  await page.press('history', { 'data-id': 's1' });
  const again = page.held('GET', '/s1');
  await page.press('history-close');
  again.go();
  await page.settle();
  assert.doesNotMatch(page.html(), /Sent history/);
});

test('answers about a newsletter that is no longer open say which one they are about', async () => {
  const rows = () => shelf().map(row => ({ ...row, status: row.id === DRAFT ? 'scheduled' : 'draft' }));
  const page = await desk({ rows: rows(), hold: (_method, path) => /\/(reschedule|retry-uncertain)$/.test(path) });
  page.box('nl-when').value = '2027-03-01T09:00';
  await page.press('reschedule');
  await page.press('retry-uncertain');
  await page.press('open', { 'data-id': OTHER });
  page.held('POST', '/reschedule').go();
  page.held('POST', '/retry-uncertain').go();
  await page.settle();
  assert.deepEqual(page.toasts, ['“Spring news”: Schedule time updated.', '“Spring news”: Retried 1. Already sent 2.']);
  assert.equal(page.openRow(), OTHER);

  // On the newsletter itself the words are as they were.
  const same = await desk({ rows: rows() });
  same.box('nl-when').value = '2027-03-01T09:00';
  await same.press('reschedule');
  assert.deepEqual(same.toasts, ['Schedule time updated.']);
});

test('a list of drafts that was asked for before a save does not undo what was saved since', async () => {
  const page = await desk();
  page.hold = (method, path) => method === 'GET' && path === '/v1/newsletters';
  const old = ok({ drafts: copy([...page.rows.values()]) });
  // The shell asks for the list again whenever the desk is opened.
  const pulling = page.studio.pull(page.ctx);
  await page.settle();
  await page.press('school', { 'data-id': 'waunakee' });
  await page.later();
  assert.deepEqual(page.saved(DRAFT).audience.locationIds, ['verona', 'waunakee']);
  page.held('GET', '/v1/newsletters').answer(old);
  await pulling;
  await page.settle();
  assert.match(page.screen(), /class="nl-chip on" data-nl="school" data-id="waunakee"/, 'the school chosen since is still chosen');
  await page.type('<p>Spring words, and more</p>');
  await page.later();
  assert.deepEqual(page.saved(DRAFT).audience.locationIds, ['verona', 'waunakee'], 'and the next save does not put the old audience back');

  // With no save in between, the list brings what the server has, as before.
  page.hold = () => false;
  page.saved(DRAFT).status = 'scheduled';
  await page.studio.pull(page.ctx);
  assert.match(page.screen(), /This newsletter is scheduled\./);
});

const PAUSED = 'Sending paused because no further addresses went out. The timer will keep trying.';
const steps = (_method: string, path: string) => /\/(send|schedule|continue)$/.test(path);

test('a second send counts its own steps, not those of the send before it', async () => {
  const page = await desk({ hold: steps });
  const send = async () => {
    await page.press('ask-send');
    await page.press('confirm-send');
    page.held('POST', '/send').answer(ok({ queued: true, remaining: 5 }));
    await page.settle();
    await page.later();
  };
  // The first send: five left, then none.
  await send();
  page.held('POST', '/continue').answer(ok({ remaining: 0 }));
  await page.settle();
  assert.deepEqual(page.toasts, ['Newsletter queued.']);

  // The next send also starts with five left. That is its first answer, not a step that did not move.
  await send();
  page.held('POST', '/continue').answer(ok({ remaining: 5 }));
  await page.settle();
  assert.deepEqual(page.toasts, ['Newsletter queued.'], 'one step that did not move is not a pause yet');
  await page.later();
  page.held('POST', '/continue').answer(ok({ remaining: 5 }));
  await page.settle();
  assert.deepEqual(page.toasts, ['Newsletter queued.', PAUSED]);
  assert.equal(page.sent('POST', '/continue').length, 3, 'one step for the first send, two for the second');
});

test('two newsletters sent at the same time each count their own steps', async () => {
  const page = await desk({ hold: steps });
  await page.press('ask-send');
  await page.press('confirm-send');
  await page.press('open', { 'data-id': OTHER });
  await page.press('ask-send');
  await page.press('confirm-send');
  // Both have five left. The same number in two sends is not one send standing still.
  page.held('POST', DRAFT + '/send').answer(ok({ queued: true, remaining: 5 }));
  page.held('POST', OTHER + '/send').answer(ok({ queued: true, remaining: 5 }));
  await page.settle();
  await page.later();
  page.held('POST', DRAFT + '/continue').answer(ok({ remaining: 5 }));
  await page.settle();
  await page.later();
  page.held('POST', OTHER + '/continue').answer(ok({ remaining: 5 }));
  await page.settle();
  await page.later();
  assert.deepEqual(page.toasts, [], 'each has had one step that did not move: neither is paused');

  // The first one goes on to the end. The other one does not move again, and only that one pauses.
  page.held('POST', DRAFT + '/continue').answer(ok({ remaining: 0 }));
  await page.settle();
  page.held('POST', OTHER + '/continue').answer(ok({ remaining: 5 }));
  await page.settle();
  assert.deepEqual(page.toasts, ['“Spring news”: Newsletter queued.', PAUSED]);
  await page.later();
  assert.deepEqual(page.waiting.filter(row => row.path.endsWith('/continue')), [], 'no further step is asked for');
});

test('a send that stops moving after another newsletter is opened says which one stopped', async () => {
  const page = await desk({ hold: steps });
  await page.press('ask-send');
  await page.press('confirm-send');
  page.held('POST', '/send').answer(ok({ queued: true, remaining: 5 }));
  await page.settle();
  await page.press('open', { 'data-id': OTHER });
  for (let i = 0; i < 2; i += 1) {
    await page.later();
    const next = page.held('POST', '/continue');
    assert.equal(next.path, at(DRAFT) + '/continue');
    next.answer(ok({ remaining: 5 }));
    await page.settle();
  }
  assert.deepEqual(page.toasts, ['“Spring news”: ' + PAUSED]);
  assert.equal(page.openRow(), OTHER);
});

test('the last note says scheduled or queued for the newsletter it is about, not for the button pressed since', async () => {
  // Scheduled, and then Send is pressed on another newsletter before the answer comes.
  const page = await desk({ hold: steps });
  await page.press('ask-schedule');
  page.box('nl-when').value = '2027-03-01T09:00';
  await page.press('confirm-send');
  const scheduling = page.held('POST', '/schedule');
  assert.equal(scheduling.path, at(DRAFT) + '/schedule');
  assert.equal(scheduling.body.scheduledLocal, '2027-03-01T09:00');
  await page.press('open', { 'data-id': OTHER });
  await page.press('ask-send');
  scheduling.answer(ok({ queued: true, scheduled: true, remaining: 0 }));
  await page.settle();
  assert.deepEqual(page.toasts, ['“Spring news”: Newsletter scheduled.']);

  // The other way round.
  const back = await desk({ hold: steps });
  await back.press('ask-send');
  await back.press('confirm-send');
  const sending = back.held('POST', '/send');
  await back.press('open', { 'data-id': OTHER });
  await back.press('ask-schedule');
  sending.answer(ok({ queued: true, remaining: 0 }));
  await back.settle();
  assert.deepEqual(back.toasts, ['“Spring news”: Newsletter queued.']);
});

test('a send question asked before a newsletter was left does not come up when it is opened again', async () => {
  const page = await desk({ hold: (_method, path) => path.endsWith('/preview') });
  await page.press('ask-send');
  const counting = page.held('POST', '/preview');
  assert.ok(counting.path.startsWith(at(DRAFT)));
  await page.press('open', { 'data-id': OTHER });
  await page.press('open', { 'data-id': DRAFT });
  assert.equal(page.openRow(), DRAFT);
  counting.go();
  await page.settle();
  assert.doesNotMatch(page.html(), /Send this newsletter to|Yes, send/, 'the staff member left and came back: the old question is not asked');

  // Pressed again now, it is asked.
  page.hold = () => false;
  await page.press('ask-send');
  assert.match(page.html(), /Send this newsletter to 42 addresses\?/);
});

test('a list of drafts does not take the place of what is on screen while a save is still on its way', async () => {
  const page = await desk({ hold: method => method === 'PATCH' });
  await page.type('<p>Spring words, and more</p>');
  await page.later();
  const first = page.held('PATCH');
  assert.equal(first.path, at(DRAFT));
  await page.press('open', { 'data-id': OTHER });
  // HTML view of the second newsletter, edited there, then a count: its save is on its way too.
  await page.press('source');
  page.box('nl-source').value = '<p>Summer words, edited in HTML view</p>';
  await page.press('count');
  const second = page.held('PATCH', OTHER);
  assert.equal(second.body.html, '<p>Summer words, edited in HTML view</p>');
  // The save of the first newsletter is answered. The save of the second one is still on its way.
  first.go();
  await page.settle();
  // The list still has the second newsletter as it was before its save.
  await page.studio.pull(page.ctx);
  await page.settle();
  assert.equal(page.openRow(), OTHER);
  assert.equal(page.box('nl-source')?.value, '<p>Summer words, edited in HTML view</p>', 'the HTML view and what was typed in it are still there');
  second.go();
  await page.settle();
  assert.equal(page.saved(OTHER).html, '<p>Summer words, edited in HTML view</p>');
  assert.equal(page.saved(DRAFT).html, '<p>Spring words, and more</p>');
});

test('words edited in HTML view are the words that are sent, scheduled, and made into a template', async () => {
  const edited = '<p>Edited in HTML view</p>';
  for (const [ask, end] of [['ask-send', '/send'], ['ask-schedule', '/schedule']]) {
    const page = await desk({ hold: steps });
    await page.press('source');
    page.box('nl-source').value = edited;
    await page.press(ask);
    assert.equal(page.saved(DRAFT).html, edited, 'the draft is saved with the edited words');
    await page.press('confirm-send');
    const sending = page.held('POST', end);
    assert.equal(sending.path, at(DRAFT) + end);
    assert.equal(sending.body.html, edited, ask + ': what goes out is what the draft holds');
    assert.equal(sending.body.subject, 'Spring news');
  }

  // Edited once more after the question came up: "Yes, send" sends what is in the box now.
  const again = await desk({ hold: steps });
  await again.press('source');
  again.box('nl-source').value = edited;
  await again.press('ask-send');
  again.box('nl-source').value = '<p>Edited twice in HTML view</p>';
  await again.press('confirm-send');
  assert.equal(again.held('POST', '/send').body.html, '<p>Edited twice in HTML view</p>');

  // Back in the editor, the words of the editor are sent, as before.
  const editor = await desk({ hold: steps });
  await editor.press('source');
  editor.box('nl-source').value = edited;
  await editor.press('source');
  assert.equal(editor.words(), edited);
  await editor.type('<p>Edited in HTML view, then in the editor</p>');
  await editor.press('ask-send');
  await editor.press('confirm-send');
  assert.equal(editor.held('POST', '/send').body.html, '<p>Edited in HTML view, then in the editor</p>');

  const page = await desk();
  await page.press('source');
  page.box('nl-source').value = edited;
  await page.press('save-template');
  page.box('nl-dialog-value').value = 'HTML view template';
  await page.press('dialog-ok');
  assert.deepEqual(page.made, [{ name: 'HTML view template', brand: 'lvlup', subject: 'Spring news', html: edited }]);
  assert.equal(page.saved(DRAFT).html, edited);
});

test('a change made while HTML view is open is saved once, and the page then says it is saved', async () => {
  const page = await desk();
  await page.press('source');
  page.box('nl-source').value = '<p>Edited in HTML view</p>';
  await page.press('school', { 'data-id': 'waunakee' });
  for (let i = 0; i < 4; i += 1) await page.later();
  assert.equal(page.sent('PATCH').length, 1, 'it does not go on saving the same words');
  assert.equal(page.saved(DRAFT).html, '<p>Edited in HTML view</p>');
  assert.deepEqual(page.saved(DRAFT).audience.locationIds, ['verona', 'waunakee']);
  assert.match(page.html(), /id="nl-save">Saved<\/p>/);
});
