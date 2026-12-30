/** While the CRM's own shift pages are off, "Staff schedule" sits next to "Clock in or out" and opens the classic scheduler. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bootDesk } from './live-desk-harness.ts';
import { ninja } from './gn-pages-fixtures.ts';

const NINJA = { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) };
const LINK = /<a class="(?:big|railbtn)" href="\/classic\.html#schedule" target="_blank" rel="noopener">/g;
const clockThenSchedule = /href="\/#clock"[^>]*>(?:(?!<\/a>)[\s\S])*<\/a><a [^>]*href="\/classic\.html#schedule"/;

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

test('switch off: the side menu and Today link the scheduler next to the clock', async () => {
  const desk = await boot(1360, false);
  assert.match(desk.html(), clockThenSchedule);
  assert.match(desk.html(), /<a class="railbtn" href="\/classic\.html#schedule"[^>]*>.*?<span>Staff schedule<\/span><\/a>/);
  assert.match(desk.html(), /<a class="big" href="\/classic\.html#schedule"[^>]*>Staff schedule<\/a>/);
});

test('switch off: the phone menu and Find have it', async () => {
  const desk = await boot(390, false);
  desk.click('more');
  assert.match(desk.html(), /<a class="big" href="\/classic\.html#schedule"[^>]*>(?:(?!<\/a>)[\s\S])*<span>Staff schedule<\/span><\/a>/);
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
    assert.match(desk.html(), LINK, String(width));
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
    desk.click('cmd-open');
    assert.equal(desk.html().includes('staffsched'), false, 'Find ' + width);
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
