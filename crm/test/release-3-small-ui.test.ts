/** Small things on the staff page: the free class link in a message, a damaged link, and the bottom bar on a phone. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANA, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { freeClassLinks } from '../src/message-merge.ts';

const access = Object.fromEntries(['revenue', 'billing', 'payroll', 'reports', 'pos', 'events', 'messaging', 'settings'].map(key => [key, true]));

async function desk(hash: string, me: Record<string, unknown> = {}, width = 1280, special: (path: string) => Reply | undefined = () => undefined) {
  const page = bootDesk(hash, path => {
    const reply = special(path);
    if (reply) return reply;
    if (path === '/v1/staff/me') return ok({ ...(full(path).body as object), access, ...me });
    return full(path);
  }, width);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  return { ...page, click };
}

test('a message can carry the school\'s own free class page once that school has it on, and only then', async () => {
  for (const [on, links] of [[undefined, []], [[], []], [['verona', 'eastmad'], ['verona', 'east-madison']]] as const) {
    const page = await desk('#messages', { freeClassSchools: on });
    await page.click('compose-open');
    await page.click('compose-link-open');
    assert.match(page.html(), /Insert link/);
    assert.deepEqual([...page.html().matchAll(/data-url="https:\/\/lvlupma\.com\/book\?location=([a-z-]+)"/g)].map(match => match[1]), links);
    assert.equal(/Free first class/.test(page.html()), links.length > 0);
    assert.doesNotMatch(page.html(), /data-url="[^"]*gymdesk/i);
  }
  assert.deepEqual(freeClassLinks(['eastmad'], () => 'LVLUP East Madison'), [{
    id: 'free-eastmad', group: 'free_class', name: 'Book a free first class', school: 'LVLUP East Madison', locationId: 'eastmad', url: 'https://lvlupma.com/book?location=east-madison', payOnline: false,
  }]);
});

test('a cut-off or damaged link to a student, class, event, or list still opens the page', async () => {
  for (const [hash, shows] of [['#member/%E0%A4%A', /Members/], ['#class/%E0%A4%A', /Schedule|Classes/], ['#event/%', /Events/], ['#members/%E0%A4%A', /Members/]] as const) {
    const page = await desk(hash);
    assert.match(page.html(), /class="(?:rail|nav)btn on"/, hash);
    assert.match(page.html(), shows, hash);
  }
  const page = await desk('#member/' + ANA);
  assert.match(page.html(), /Ana Alder/);
});

test('on a phone the Parties page lights More in the bottom bar, not Today', async () => {
  const lit = (html: string) => [...html.matchAll(/<button type="button" class="navbtn on"[^>]*data-(?:tab|act)="(\w+)"(?: data-tab="(\w+)")?/g)].map(match => match[2] || match[1]);
  assert.deepEqual(lit((await desk('#today', {}, 375)).html()), ['today']);
  const page = await desk('#parties', { locationIds: ['goninjaW'], allSchools: false }, 375, path => (path.startsWith('/v1/parties') ? ok({ locationId: 'goninjaW', school: 'Waunakee', bookingOn: false, today: '2027-01-05', may: {}, times: [], attention: { paidWithoutTime: [], beingChecked: [], needsCheck: [], refundsOwed: [] } }) : undefined));
  assert.match(page.html(), /Parties/);
  assert.deepEqual(lit(page.html()), ['more']);
});

const EVENT = '00000000-0000-4000-8000-0000000000e1';

test('a link to a class or an event that is gone says so and leaves no empty sheet', async () => {
  for (const [hash, says] of [['#class/00000000-0000-4000-8000-0000000000af', /That class did not open\. It may be over, removed/], ['#event/00000000-0000-4000-8000-0000000000ef', /That event did not open\. It may be removed/]] as const) {
    const page = await desk(hash);
    assert.match(page.html(), says);
    assert.doesNotMatch(page.html(), /roster-sheet|event-sheet/);
    assert.doesNotMatch(page.where(), /#class\/|#event\//);
  }
  const page = await desk('#event/' + EVENT);
  assert.match(page.html(), /event-sheet/);
  assert.doesNotMatch(page.html(), /did not open/);
});

test('an event that was changed and not saved asks before it closes, and Enter in a form never loads the page again', async () => {
  const page = await desk('#events');
  page.go('#event/' + EVENT);
  await page.settle();
  const asked: string[] = [];
  let answer = false;
  (page.context as any).confirm = (words: string) => { asked.push(words); return answer; };
  page.typeInto('event-blurb', 'Bring a water bottle', {}, '[data-event-editor]');
  await page.click('event-close');
  assert.match(page.html(), /event-sheet/);
  assert.equal(page.leaving(), true, 'the browser asks before a reload');
  page.back();
  await page.settle();
  assert.match(page.html(), /event-sheet/, 'Back asks too');
  assert.deepEqual(asked, Array(2).fill('Close without saving? What you typed will be gone.'));
  answer = true;
  await page.click('event-close');
  assert.doesNotMatch(page.html(), /event-sheet/);
  assert.equal(page.leaving(), false);
  assert.equal(page.submit(), true);
});

test('a note that was typed and not saved asks before a reload', async () => {
  const page = await desk('#member/' + ANA);
  assert.equal(page.leaving(), false);
  page.typeInto('note-add-body', 'Talk to Pat about the test', { 'data-note-for': ANA });
  assert.equal(page.leaving(), true);
});

test('a login with one school starts on that school, not on Waunakee', async () => {
  const page = await desk('#schedule', { platformRole: 'school_lead', locationIds: ['verona'], allSchools: false });
  assert.match(page.html(), /class="lede">Verona\. Tap a class/);
  await page.click('event-new');
  assert.match(page.html(), /id="event-location"[\s\S]*?<option value="verona" selected>/);
});
