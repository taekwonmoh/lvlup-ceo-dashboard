/**
 * The newsletter page, when a bot asked for a newsletter to be sent: the owner sees who asked and how
 * many addresses it goes to, and nothing is sent until they approve it and say yes once more on the page.
 * The real page script, a tiny DOM, and answers the test hands out. Nothing reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const DRAFT = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const ASK = '00000000-0000-4000-8000-0000000000a1';
type Reply = { ok: boolean; status: number; body: any; offline?: boolean };
const ok = (body: unknown): Reply => ({ ok: true, status: 200, body });
const no = (status: number, code: string, message: string): Reply => ({ ok: false, status, body: { error: { code, message } } });
const draftRow = (id: string, subject: string, more: Record<string, unknown> = {}) => ({
  id, brand: 'lvlup', subject, html: '<p>Hi {first}</p>', status: 'draft', audience: { locationIds: ['verona'], includeMembers: true }, ...more,
});
const WAITING = { id: ASK, bot: 'Herald', asked: 'Tue, Dec 29 at 4:10 PM', askedCount: 42, state: 'waiting', words: '', hash: 'abc123', recipientCount: 42, familyCount: 30, heldCount: 3, schools: ['Verona'] };
const CHANGED = { id: ASK, bot: 'Herald', asked: 'Tue, Dec 29 at 4:10 PM', askedCount: 42, state: 'changed', words: 'This newsletter was changed after the bot asked. An approval is for the exact newsletter the bot asked about, so this one cannot be approved. Send it yourself with Send, or have the bot ask again.' };

/** The page with a bot's draft open. `request` is what the server says about the ask, and can be swapped. */
async function open(first: unknown, decide: (path: string, body: any) => Reply = () => ok({ approved: true, queued: true, recipientCount: 42, remaining: 0 })) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const toasts: string[] = [];
  const box = { request: first, asked: true, sent: false };
  const context = createContext({
    console,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], body: { contains: () => false } },
  }) as any;
  const script = readFileSync(new URL('../ui/newsletter-studio.js', import.meta.url), 'utf8');
  runInContext(script, context);
  const studio = context.CrmNewsletterStudio;
  const ctx = {
    live: true,
    schools: [{ id: 'verona' }],
    render() { /* the test reads the page when it wants to */ },
    toast(_tone: string, text: string) { toasts.push(text); },
    api(path: string, opts: { method?: string; body?: any } = {}): Promise<Reply> {
      const method = opts.method || 'GET';
      // Copied, because what the page hands over was made inside its own little world.
      if (method !== 'GET') calls.push({ method, path, body: JSON.parse(JSON.stringify(opts.body ?? null)) });
      if (path === '/v1/newsletters/status') return Promise.resolve(ok({ on: true }));
      if (path === '/v1/newsletters' && method === 'GET') {
        const mine = box.sent ? draftRow(DRAFT, 'Camp starts Monday', { botPrepared: true, status: 'sent' }) : draftRow(DRAFT, 'Camp starts Monday', { botPrepared: true, ...(box.asked ? { botAsksToSend: true } : {}) });
        return Promise.resolve(ok({ drafts: [mine, draftRow(OTHER, 'Summer news')] }));
      }
      if (path === '/v1/newsletters/templates') return Promise.resolve(ok({ starters: [], templates: [] }));
      if (path === '/v1/newsletters/history') return Promise.resolve(ok({ sends: [] }));
      if (path === '/v1/newsletters/audience/options') return Promise.resolve(ok({ schools: [{ id: 'verona', name: 'Verona' }], programs: [], ranks: [], groups: [], presets: [], leadStatuses: [] }));
      if (path === `/v1/newsletters/${DRAFT}/bot-send`) return Promise.resolve(ok({ request: box.request }));
      if (path.includes('/bot-send/')) {
        const reply = decide(path, opts.body);
        if (reply.ok) { box.request = null; box.asked = false; box.sent = path.endsWith('/approve'); }
        return Promise.resolve(reply);
      }
      if (method === 'PATCH') return Promise.resolve(ok({ draft: draftRow(DRAFT, 'Camp starts Monday', { botPrepared: true }) }));
      return Promise.resolve(ok({ draft: draftRow(path.split('/').pop()!, 'Summer news') }));
    },
  };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  await studio.pull(ctx);
  await settle();
  const html = () => String(studio.html(ctx));
  return {
    box, calls, toasts, script, settle, html,
    /** The words of the box at the top, without the tags. */
    ask: () => (/<div class="nl-confirm nl-bot-ask" id="nl-bot-ask">([\s\S]*?)<\/div>/.exec(html()) || ['', ''])[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    async press(act: string) {
      studio.handle(ctx, { getAttribute: (name: string) => (name === 'data-nl' ? act : null) });
      await settle();
    },
  };
}

test('the owner sees who asked and how many it goes to, and nothing is sent before the second yes', async () => {
  const page = await open(WAITING);
  assert.match(page.html(), /Camp starts Monday<div class="nl-meta">draft · written by a bot · a bot asks to send this<\/div>/);
  assert.match(page.ask(), /^A bot asks to send this newsletter\. The key “Herald” asked on Tue, Dec 29 at 4:10 PM\. Nothing has been sent\. It goes to 42 addresses at Verona\. 3 are held back, as with any newsletter\./);
  assert.match(page.ask(), /Your yes is for this newsletter exactly as it is\. If you change anything, it cannot be approved/);
  assert.match(page.html(), /data-nl="bot-ask-approve">Approve and send<\/button> <button type="button" class="big" data-nl="bot-ask-no">No, do not send</);
  assert.doesNotMatch(page.html(), /data-nl="bot-ask-yes"/);

  // The first tap asks once more, on the page. Nothing has gone to the server but the reading of the ask.
  await page.press('bot-ask-approve');
  assert.match(page.ask(), /Send this newsletter to 42 addresses now\? Yes, send to 42 addresses Not yet$/);
  assert.deepEqual(page.calls.filter(row => row.path.includes('/bot-send/')), []);
  // Not yet: back to the first box, still nothing sent.
  await page.press('bot-ask-back');
  assert.doesNotMatch(page.html(), /data-nl="bot-ask-yes"/);
  assert.deepEqual(page.calls.filter(row => row.path.includes('/bot-send/')), []);

  // Yes: one call, for this ask, this newsletter and this number of addresses.
  await page.press('bot-ask-approve');
  await page.press('bot-ask-yes');
  assert.deepEqual(page.calls.filter(row => row.path.includes('/bot-send/')), [
    { method: 'POST', path: `/v1/newsletters/${DRAFT}/bot-send/approve`, body: { confirm: true, requestId: ASK, hash: 'abc123', recipientCount: 42 } },
  ]);
  assert.deepEqual(page.toasts, ['Approved. The newsletter is on its way to 42 addresses.']);
  assert.equal(page.ask(), '', 'the box is gone');
  assert.doesNotMatch(page.html(), /a bot asks to send this/);
});

test('a yes tap that was not asked for sends nothing', async () => {
  const page = await open(WAITING);
  // The second button is not on the page yet. A press that arrives anyway is ignored.
  await page.press('bot-ask-yes');
  assert.deepEqual(page.calls.filter(row => row.path.includes('/bot-send/')), []);
});

test('the number that changed since the bot asked is said, and a count of zero cannot be approved', async () => {
  const more = await open({ ...WAITING, recipientCount: 44 });
  assert.match(more.ask(), /It goes to 44 addresses at Verona\. 3 are held back, as with any newsletter\. It was 42 when the bot asked\./);
  const none = await open({ ...WAITING, recipientCount: 0, heldCount: 0 });
  assert.match(none.html(), /data-nl="bot-ask-approve" disabled>Approve and send</);
});

test('a newsletter that was changed after the bot asked cannot be approved, and No clears the ask', async () => {
  const page = await open(CHANGED, () => ok({ declined: true, sent: false }));
  assert.match(page.ask(), /Nothing has been sent\. This newsletter was changed after the bot asked\. An approval is for the exact newsletter the bot asked about, so this one cannot be approved\. Send it yourself with Send, or have the bot ask again\. No, do not send$/);
  assert.doesNotMatch(page.html(), /data-nl="bot-ask-approve"|data-nl="bot-ask-yes"/);
  await page.press('bot-ask-approve');
  await page.press('bot-ask-yes');
  assert.deepEqual(page.calls.filter(row => row.path.includes('/bot-send/')), [], 'there is no way to say yes');
  await page.press('bot-ask-no');
  assert.deepEqual(page.calls.filter(row => row.path.includes('/bot-send/')), [{ method: 'POST', path: `/v1/newsletters/${DRAFT}/bot-send/decline`, body: { requestId: ASK } }]);
  assert.deepEqual(page.toasts, ['You said no. Nothing was sent.']);
  assert.equal(page.ask(), '');
});

test('when the server refuses the yes, the page says why and shows the ask as it is now', async () => {
  const page = await open(WAITING, () => no(409, 'changed_since_request', 'This newsletter was changed a moment ago. Nothing was sent. Open it again.'));
  await page.press('bot-ask-approve');
  // Somebody changed the newsletter between the two taps.
  page.box.request = CHANGED;
  await page.press('bot-ask-yes');
  assert.match(page.ask(), /This newsletter was changed after the bot asked\..*This newsletter was changed a moment ago\. Nothing was sent\. Open it again\.$/);
  assert.doesNotMatch(page.html(), /data-nl="bot-ask-approve"|data-nl="bot-ask-yes"/);
  assert.deepEqual(page.toasts, []);
});

test('what was typed is saved before the question, and if that changed the newsletter there is no question', async () => {
  const page = await open(WAITING);
  // The save the page makes first changes the newsletter, so the server now says the ask no longer fits.
  page.box.request = CHANGED;
  await page.press('bot-ask-approve');
  assert.doesNotMatch(page.html(), /data-nl="bot-ask-yes"/);
  assert.match(page.ask(), /This newsletter was changed after the bot asked\./);
  assert.deepEqual(page.calls.filter(row => row.path.includes('/bot-send/')), []);
});

test('a login that is not an owner is given no ask, so the page has no box and no buttons', async () => {
  const page = await open(null);
  assert.equal(page.ask(), '');
  assert.doesNotMatch(page.html(), /data-nl="bot-ask-/);
});

test('the page asks on the page: it has no browser dialog', async () => {
  const page = await open(WAITING);
  assert.doesNotMatch(page.script, /\b(?:window|root)\.(?:confirm|alert|prompt)\(|(?<![.\w])(?:confirm|alert|prompt)\(/);
});
