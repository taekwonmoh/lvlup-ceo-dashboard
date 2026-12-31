/** The menus have one Staff row. While the CRM's own shift pages are off, its page has "Clock in or out" and, next to it,
 * "Staff schedule", which opens the classic scheduler. Both open as they did when they were two rows of the menu. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bootDesk } from './live-desk-harness.ts';
import { ninja } from './gn-pages-fixtures.ts';

const NINJA = { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) };
const clockThenSchedule = /href="\/#clock"[^>]*>(?:(?!<\/a>)[\s\S])*<\/a><a [^>]*href="\/classic\.html#schedule"/;
/** The Staff page: the clock, then the scheduler, each a link that opens in its own tab. */
const PAGE = /<h1>Staff<\/h1>[\s\S]*?<a class="staff-way" href="\/#clock" target="_blank" rel="noopener">(?:(?!<\/a>)[\s\S])*<strong>Clock in or out<\/strong>(?:(?!<\/a>)[\s\S])*<\/a><a class="staff-way" href="\/classic\.html#schedule" target="_blank" rel="noopener">(?:(?!<\/a>)[\s\S])*<strong>Staff schedule<\/strong>/;
const main = (html: string) => html.slice(html.indexOf('<main class="desk-main">'), html.indexOf('</main>'));
const outside = (html: string) => html.replace(main(html), '');
/** The Staff rows of the menus: one in the side menu (drawn at every width, and shown from an iPad up), and one in More while that is open. */
const staffRows = (html: string) => [...outside(html).matchAll(/<button type="button" class="(big|railbtn)[^"]*" data-act="tab" data-tab="staff"[^>]*>/g)].map((row) => row[1]);

async function boot(width: number, on: boolean, saved: Record<string, string> = {}, sides = false) {
  const S = ninja(sides ? {} : { sides: null });
  const answer = async (path: string, body?: any, method?: string, query?: URLSearchParams) => {
    const reply = await S.answer(path, body, method as string, query as URLSearchParams);
    if (path !== '/v1/crm-flags') return reply;
    return { status: 200, body: { flags: { ...(reply.body as any).flags, staff_schedule: on } } };
  };
  const desk = bootDesk('#today', answer, width, '', saved);
  await desk.settle();
  return desk;
}

test('switch off: the side menu has one Staff row, and Today links the scheduler next to the clock', async () => {
  const desk = await boot(1360, false);
  // Today keeps both buttons, one press from the first page.
  assert.match(main(desk.html()), clockThenSchedule);
  assert.match(main(desk.html()), /<a class="big" href="\/classic\.html#schedule"[^>]*>Staff schedule<\/a>/);
  // The menu had a row for each. Now it has one, and no link of its own to either.
  assert.deepEqual(staffRows(desk.html()), ['railbtn']);
  assert.doesNotMatch(outside(desk.html()), /classic\.html#schedule|href="\/#clock"|Clock in or out|Staff schedule/);
});

test('switch off: the Staff row opens one page with the clock and the scheduler, as they opened before', async () => {
  const desk = await boot(1360, false);
  desk.click('tab', { 'data-tab': 'staff' });
  await desk.settle();
  assert.equal(desk.where(), '#staff');
  assert.match(main(desk.html()), PAGE);
  assert.equal(main(desk.html()).match(/<a class="staff-way"/g)!.length, 2, 'the clock and the scheduler, and nothing else');
  assert.match(outside(desk.html()), /<button type="button" class="railbtn on" data-act="tab" data-tab="staff" aria-current="page">/);
  // A saved link and a typed address open the same page.
  const saved = await boot(1360, false);
  saved.go('#staff');
  assert.match(main(saved.html()), PAGE);
});

test('switch off: the phone menu and Find have it', async () => {
  const desk = await boot(390, false);
  desk.click('more');
  assert.deepEqual(staffRows(desk.html()), ['railbtn', 'big']);
  desk.click('tab', { 'data-tab': 'staff' });
  assert.match(main(desk.html()), PAGE);
  assert.doesNotMatch(desk.html(), /more-sheet/, 'the menu closes');
  desk.click('cmd-open');
  assert.match(desk.html(), /data-kind="staffsched"[\s\S]*?Staff schedule/);
});

test('switch off: Find opens the classic scheduler in a new tab', async () => {
  const desk = await boot(1360, false);
  const opened: unknown[][] = [];
  desk.context.open = (...args: unknown[]) => { opened.push(args); };
  desk.click('cmd-go', { 'data-kind': 'staffsched' });
  assert.deepEqual(opened, [['/classic.html#schedule', '_blank', 'noopener']]);
});

test('switch off: the Go Ninja side and the iPad have it', async () => {
  for (const width of [1360, 820, 390]) {
    const desk = await boot(width, false, NINJA, true);
    if (width === 390) desk.click('more');
    assert.deepEqual(staffRows(desk.html()), width === 390 ? ['railbtn', 'big'] : ['railbtn'], String(width));
    assert.doesNotMatch(outside(desk.html()), /Clock in or out/, 'one row, not two: ' + width);
    desk.click('tab', { 'data-tab': 'staff' });
    assert.match(main(desk.html()), PAGE, String(width));
    desk.click('cmd-open');
    assert.match(desk.html(), /data-kind="staffsched"/, 'Find ' + width);
  }
});

test('switch on: nothing links the classic scheduler', async () => {
  for (const [width, side] of [[1360, false], [390, false], [1360, true]] as const) {
    const desk = await boot(width, true, side ? NINJA : {}, side);
    assert.match(desk.html(), /data-tab="my-schedule"|data-tab="today"/);
    desk.click('more');
    assert.equal(desk.html().includes('classic.html#schedule'), false, String(width));
    assert.deepEqual(staffRows(desk.html()), ['railbtn', 'big'], 'one Staff row in each menu: ' + width);
    desk.click('cmd-open');
    assert.equal(desk.html().includes('staffsched'), false, 'Find ' + width);
    // The Staff page then has the CRM's own clock and shift pages.
    desk.click('tab', { 'data-tab': 'staff' });
    assert.match(main(desk.html()), /<a class="staff-way" href="clock\.html" target="_blank" rel="noopener">[\s\S]*?<button type="button" class="staff-way" data-act="tab" data-tab="my-schedule">[\s\S]*?data-tab="time-off"/, String(width));
    assert.equal(desk.html().includes('classic.html#schedule'), false, 'the Staff page: ' + width);
  }
});

test('classic.html opens Ops → Schedule for #schedule, and leaves the kiosk and every other address alone', () => {
  const page = readFileSync(new URL('../../classic.html', import.meta.url), 'utf8');
  const source = /function dashOpenHashSection\(\) \{[\s\S]*?\n\}/.exec(page)![0];
  const after = (hash: string) => {
    const box = { location: { hash }, state: { activeSection: 'home', opsSection: 'tasks' } };
    vm.runInNewContext(source + '\ndashOpenHashSection();', box);
    return [box.state.activeSection, box.state.opsSection];
  };
  assert.deepEqual(after('#schedule'), ['accountability', 'accountability']);
  for (const hash of ['', '#clock', '#tasks', '#home', '#schedules']) assert.deepEqual(after(hash), ['home', 'tasks'], hash);
  // Applied when the page opens and when the address changes, before the first draw.
  assert.match(page, /addEventListener\('hashchange', \(\) => \{ state\.tcSel = null; dashOpenHashSection\(\); render\(\); \}\);\ndashOpenHashSection\(\);\ninit\(\);/);
});
