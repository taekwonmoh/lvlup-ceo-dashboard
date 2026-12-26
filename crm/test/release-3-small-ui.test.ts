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
