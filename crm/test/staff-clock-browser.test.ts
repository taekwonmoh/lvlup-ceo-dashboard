/** The staff schedule, time off, hours, and the clock in a real Chrome. Runs wherever Chrome is. Everything is
 * invented, Firebase is a pretend one inside the page, and the browser can reach only this machine.
 * CLOCK_SHOTS=folder saves pictures there. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { browser, CHROME } from './staff-clock-page.ts';
import { classic } from './classic-clock.ts';
import { sampleClock } from './staff-clock-sample.ts';

const R = (globalThis as any).CrmClockRules;
const skip = CHROME ? false : 'Chrome is not on this machine';
const SHOTS = process.env.CLOCK_SHOTS || '';
const NOW = R.msAt('2027-01-13', '17:20'); // a Wednesday
const MON = '2027-01-11';
const LEAD = { platformRole: 'school_lead', rec: { role: 'staff', dashRole: 'lead', schools: { waunakee: true } } };
const DESK = { platformRole: 'front_desk', rec: { role: 'staff', dashRole: 'frontdesk' } };
let b: Awaited<ReturnType<typeof browser>>;
let tree: any;

before(async () => { if (skip) return; tree = await sampleClock(NOW); b = await browser(); });
after(async () => {
  if (skip || !b) return;
  await b.close();
  assert.deepEqual(b.errors, [], 'no page error in the whole run');
  assert.deepEqual(b.outside.filter(url => !url.startsWith('https://www.gstatic.com/firebasejs/')), [], 'nothing outside this machine, but the Firebase scripts where a test left them out (and they cannot be reached)');
});
const open = (hash: string, more: any = {}) => b.open({ hash, tree, width: 1440, at: NOW, ...more }).then(() => b.until(more.ready || `!!document.querySelector('#sft-page, .sft h1')?.textContent && !/Loading/.test(document.querySelector('.sft').innerText)`));
const cell = (id: string, day: string) => `[data-cell="${id}|${day}"]`;
const shifts = async (id: string, day: string) => Object.values((await b.tree()).schedule[id]?.[day] || {}) as any[];
const shot = async (name: string) => { if (SHOTS) await b.pause(450); if (SHOTS) await b.shot(join(SHOTS, name + '.png'), !/dialog|clock/.test(name)); };
const wide = () => b.run('document.documentElement.scrollWidth <= innerWidth');

test('with the switch off, the menu, the clock link and the pages are as before', { skip }, async () => {
  await b.open({ hash: '#staff-schedule', tree, width: 1440, at: NOW, on: false });
  await b.until(`/#today|^$/.test(location.hash) || !!document.querySelector('.rail .railbtn')`);
  await b.pause(500);
  assert.equal(await b.run(`document.querySelectorAll('[data-tab="staff-schedule"], [data-tab="time-off"], .sft').length`), 0);
  assert.equal(await b.run(`[...document.querySelectorAll('.rail-label')].some(one => /My shift/i.test(one.textContent))`), false);
  // The menu has one Staff row. Its page has the clock link, and the scheduler of the classic dashboard next to it.
  assert.deepEqual(await b.run(`[document.querySelectorAll('.rail .railbtn[data-tab="staff"]').length, document.querySelectorAll('.rail a').length]`), [1, 0]);
  await b.tap('.rail .railbtn[data-tab="staff"]');
  await b.until(`location.hash === '#staff' && !!document.querySelector('.staff-way')`);
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.staff-way')].map(one => [one.getAttribute('href'), one.target, one.querySelector('strong').textContent])`), [['/#clock', '_blank', 'Clock in or out'], ['/classic.html#schedule', '_blank', 'Staff schedule']]);
  assert.equal(await b.run('window.__clock.writes.length'), 0);
});

test('an owner adds a shift on two days, changes it, copies it, and deletes it', { skip }, async () => {
  await open('#staff-schedule');
  await b.tap(cell('tc_blake', '2027-01-15') + ' .sft-add');
  await b.fill('#sft-start', '15:00');
  await b.fill('#sft-end', '18:30');
  // Something else is saved, and the whole CRM draws again, while the box is open.
  await b.run(`window.firebase.database().ref('ceo/timeclock/holidays/2027-01-16').set({ name: 'Staff day' })`);
  await b.run(`window.dispatchEvent(new Event('hashchange'))`);
  await b.until(`/Staff day/.test(document.querySelector('.sft-grid').innerText)`);
  assert.deepEqual(await b.run(`[document.querySelector('#sft-start').value, document.querySelector('#sft-end').value]`), ['15:00', '18:30']);
  await b.fill('#sft-loc', 'eastmad');
  await b.tap('.sft-also input[value="2027-01-16"]');
  await shot('dialog-desktop-add-shift');
  await b.press('Save', '.sft-panel');
  await b.until(`!document.querySelector('.sft-panel') && document.querySelector('${cell('tc_blake', '2027-01-15')}').innerText.includes('3p')`);
  for (const day of ['2027-01-15', '2027-01-16']) assert.deepEqual(await shifts('tc_blake', day), [{ start: '15:00', end: '18:30', loc: 'eastmad' }]);
  await b.tap(cell('tc_blake', '2027-01-15') + ' .sft-shift');
  await b.fill('#sft-role', 'Helper');
  await b.fill('#sft-id', 'tc_casey');
  assert.equal(await b.run(`document.querySelector('#sft-role').value`), 'Helper');
  await b.press('Save', '.sft-panel');
  await b.pause(100);
  assert.deepEqual(await shifts('tc_blake', '2027-01-15'), []);
  assert.ok((await shifts('tc_casey', '2027-01-15')).some(row => row.role === 'Helper'));
  await b.tap(cell('tc_blake', '2027-01-16') + ' .sft-shift');
  await b.fill('#sft-end', '15:00');
  await b.press('Save', '.sft-panel');
  assert.match(await b.text('.sft-wrong'), /same as the start/);
  await b.press('Delete', '.sft-panel');
  assert.deepEqual(await shifts('tc_blake', '2027-01-16'), []);
});

test('a shift is dragged to another person and day, and a press still opens it', { skip }, async () => {
  await open('#staff-schedule');
  const spot = (sel: string) => b.run(`(() => { const box = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [box.x + box.width / 2, box.y + 12]; })()`);
  const from = await spot(cell('tc_blake', MON) + ' .sft-shift');
  const to = await spot(cell('tc_avery', '2027-01-12'));
  const mouse = (type: string, at: number[]) => b.send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', buttons: 1, clickCount: 1 });
  await mouse('mousePressed', from);
  await mouse('mouseMoved', [from[0] + 20, from[1] + 5]);
  await mouse('mouseMoved', to);
  assert.equal(await b.run(`!!document.querySelector('.sft-ghost') && document.querySelector('${cell('tc_avery', '2027-01-12')}').classList.contains('over')`), true);
  await mouse('mouseReleased', to);
  await b.pause(150);
  assert.deepEqual(await shifts('tc_blake', MON), []);
  assert.deepEqual(await shifts('tc_avery', '2027-01-12'), [{ start: '16:00', end: '20:15', loc: 'verona' }]);
  assert.equal(await b.run(`!!document.querySelector('.sft-panel, .sft-ghost')`), false);
  await b.tap(cell('tc_avery', '2027-01-12') + ' .sft-shift');
  assert.match(await b.text('.sft-panel h2'), /Change the shift/);
});

test('a finger holds a shift and moves it on an iPad, and a quick swipe only scrolls', { skip }, async () => {
  await open('#staff-schedule', { width: 820, height: 1180, touch: true });
  await b.run(`document.querySelector('${cell('tc_blake', MON)}').scrollIntoView({ block: 'center' })`);
  const spot = (sel: string) => b.run(`(() => { const box = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + 14 }; })()`);
  const from = await spot(cell('tc_blake', MON) + ' .sft-shift');
  const to = await spot(cell('tc_blake', '2027-01-16'));
  const touch = (type: string, at?: any) => b.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
  await touch('touchStart', from); await touch('touchMove', { x: from.x + 40, y: from.y }); await touch('touchEnd');
  await b.pause(500);
  assert.equal((await shifts('tc_blake', MON)).length, 1);
  await touch('touchStart', from);
  await b.pause(450);
  await touch('touchMove', { x: from.x + 60, y: from.y + 4 });
  await touch('touchMove', to);
  await touch('touchEnd');
  await b.pause(200);
  assert.equal((await shifts('tc_blake', MON)).length, 0);
  assert.equal((await shifts('tc_blake', '2027-01-16')).length, 1);
});

test('copy last week: somebody else copied while the box was open', { skip }, async () => {
  await open('#staff-schedule');
  await b.tap('[data-set="week"][data-value="2027-01-18"]');
  await b.until(`/Jan 18/.test(document.querySelector('.sft-week').innerText)`);
  await b.press('Copy last week');
  assert.doesNotMatch(await b.text('.sft-panel'), /already has/);
  const page = classic(await b.tree(), NOW);
  page.run('state.tcWeekOffset = 1; tcCopyLastWeek()');
  await b.run(`window.__clock.tree.ceo.timeclock = ${JSON.stringify(page.tree)}; window.__tell()`);
  const monday = async () => (await shifts('tc_kim', '2027-01-18')).length;
  assert.equal(await monday(), 1);
  await b.press('Copy 30 shifts', '.sft-panel');
  assert.match(await b.text('.sft-panel'), /This week already has 30 shifts\. They stay, so some may be there twice.*Somebody else changed the schedule while this was open\. Nothing is copied yet/s);
  assert.equal(await monday(), 1, 'nothing is saved');
  await shot('dialog-desktop-copy-changed');
  await b.press('Cancel', '.sft-panel');
  assert.equal(await monday(), 1);
  // Somebody who wants it all the same presses once more.
  await b.press('Copy last week');
  await b.press('Copy 30 shifts', '.sft-panel');
  await b.pause(100);
  assert.equal(await monday(), 2);
});

test('without the list of special cases a CRM page shows no schedule to post', { skip }, async () => {
  await open('#staff-schedule');
  await b.run('delete window.LvlupClockPeople; CrmShiftDesk.draw()');
  assert.match(await b.text('.sft'), /A part of this page did not load\. Reload the page/);
  assert.equal(await b.run(`document.querySelectorAll('.sft button').length`), 0);
});

test('copy last week, then post: staff see it, and Slack gets the same words as from classic', { skip }, async () => {
  await open('#staff-schedule');
  await b.tap('[data-set="week"][data-value="2027-01-18"]');
  await b.until(`/Not posted yet/.test(document.querySelector('.sft-state').innerText)`);
  await b.press('Copy last week');
  await b.press('Copy 30 shifts', '.sft-panel');
  await b.pause(100);
  assert.equal(Object.values((await b.tree()).schedule).flatMap((one: any) => Object.keys(one).filter(day => day >= '2027-01-18').flatMap(day => Object.keys(one[day]))).length, 30);
  await b.press('Post this week');
  await b.fill('#sft-note', 'Snow plan');
  await shot('dialog-desktop-post');
  await b.press('Post, and tell everybody');
  await b.until(`window.sent.length === 1 && /told in Slack/.test(document.body.innerText)`);
  const [url, body] = await b.run('window.sent[0]');
  assert.equal(url, 'https://slack.example.test/notify-schedule');
  assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['affectedIds', 'mode', 'note', 'secret', 'weekLabel']);
  assert.equal(JSON.parse(body).weekLabel, '1/18–1/24');
  const saved = await b.tree();
  assert.equal(saved.notices.scheduleUpdated.note, 'Snow plan');
  assert.ok(saved.schedulePublished['2027-01-18'].snap.tc_kim.length);
  assert.match(await b.text('.sft-state'), /Staff see this week as it is here/);
});

test('time off from the schedule: striped, no plus, and Add a shift anyway', { skip }, async () => {
  await open('#staff-schedule');
  await b.tap(cell('tc_drew', '2027-01-15') + ' .sft-add');
  await b.press('Time off', '.sft-panel');
  await b.fill('#sft-type', 'pto');
  await b.fill('#sft-note', 'Trip');
  await b.press('Save', '.sft-panel');
  await b.until(`!!document.querySelector('${cell('tc_drew', '2027-01-15')} .sft-away')`);
  const saved = await b.tree();
  const row: any = Object.values(saved.timeoff).find((one: any) => one.note === 'Trip');
  assert.equal(saved.pto.tc_drew[row.ptoLogged].days, 1);
  assert.equal(await b.run(`!!document.querySelector('${cell('tc_drew', '2027-01-15')} .sft-add')`), false);
  await b.tap(cell('tc_drew', '2027-01-15') + ' .sft-away');
  await b.press('Add a shift anyway', '.sft-panel');
  assert.match(await b.text('.sft-panel'), /has approved time off \(PTO\) on this day/);
  await b.press('Save', '.sft-panel');
  await b.until(`/Also has a shift/.test(document.querySelector('${cell('tc_drew', '2027-01-15')}').innerText)`);
});

test('somebody covers a shift and a manager says yes', { skip }, async () => {
  await open('#staff-schedule');
  await b.press('Say yes');
  await b.pause(100);
  assert.ok((await shifts('tc_casey', '2027-01-13')).some(row => row.start === '16:00' && row.end === '19:30' && row.role === 'Front desk'));
  assert.equal((await shifts('tc_gray', '2027-01-13')).length, 0);
  await open('#my-schedule');
  await b.press('I can work this');
  await b.press('I can work this', '.sft-panel');
  await b.pause(100);
  assert.equal((await b.tree()).trades.tr_b.coverBy, 'tc_kim');
  await b.press('I cannot work this');
  await b.fill('#sft-reason', 'Dentist');
  await b.press('Ask for cover', '.sft-panel');
  await b.until(`/Waiting for somebody to take it/.test(document.querySelector('.sft').innerText)`);
});

test('a school lead changes their own school and themselves only, and does not post', { skip }, async () => {
  await open('#staff-schedule', { who: LEAD });
  assert.equal(await b.run(`document.querySelector('.sft-chips .on').textContent`), 'Waunakee');
  assert.equal(await b.run(`[...document.querySelectorAll('.sft-head button')].map(one => one.textContent).join()`), 'Copy last week');
  assert.equal(await b.run(`!!document.querySelector('.railbtn[data-tab="hours"]')`), false);
  await b.tap('[data-set="loc"][data-value="all"]');
  assert.equal(await b.run(`document.querySelectorAll('${cell('tc_blake', MON)} button.sft-shift').length`), 0, 'Verona is not theirs');
  assert.equal(await b.run(`document.querySelectorAll('${cell('tc_blake', MON)} .sft-shift').length`), 1);
  assert.equal(await b.run(`document.querySelectorAll('${cell('tc_gray', MON)} button.sft-shift').length`), 1);
  assert.equal(await b.run(`document.querySelectorAll('${cell('tc_kim', '2027-01-16')} button.sft-shift').length`), 1, 'their own shift at another school');
  await b.tap(cell('tc_blake', MON) + ' .sft-add');
  assert.deepEqual(await b.run(`[...document.querySelectorAll('#sft-loc option')].map(one => one.value)`), ['waunakee']);
});

test('a school lead with no schools on their login changes nobody else, and one with a school does', { skip }, async () => {
  const lead = (ids: string[]) => ({ platformRole: 'school_lead', rec: { role: 'staff', dashRole: 'lead' }, more: { locationIds: ids }, staffMe: { allSchools: false, locationIds: ids } });
  for (const [ids, verona, waunakee] of [[[], 0, 0], [['waunakee'], 0, 1], [['verona'], 1, 0]] as [string[], number, number][]) {
    await open('#staff-schedule', { who: lead(ids) });
    await b.tap('[data-set="loc"][data-value="all"]');
    await b.pause(100);
    const buttons = (id: string, day = MON) => b.run(`document.querySelectorAll('${cell(id, day)} button.sft-shift').length`);
    assert.deepEqual([await buttons('tc_blake'), await buttons('tc_gray'), await buttons('tc_kim', '2027-01-16')], [verona, waunakee, 1], ids.join() || 'no schools');
  }
});

test('the answer to a cover, and Delete, ask who is pressing', { skip }, async () => {
  await open('#my-schedule', { who: DESK });
  const before = JSON.stringify(await b.tree());
  await b.run(`CrmShiftDesk.handle('sft-trade', { getAttribute: key => ({ 'data-trade': 'tr_a', 'data-way': 'approved' })[key] || null })`);
  await b.pause(80);
  assert.equal(JSON.stringify(await b.tree()), before);
  // A lead whose login loses the school while the box is open.
  await open('#staff-schedule', { who: LEAD });
  await b.tap(cell('tc_gray', MON) + ' .sft-shift');
  await b.run(`window.firebase.database().ref('ceo/timeclock/schedulers/kim@example,test').set({ locs: ['verona'], self: false })`);
  await b.press('Delete', '.sft-panel');
  assert.match(await b.text('.sft-wrong'), /cannot delete this shift/);
  assert.equal((await shifts('tc_gray', MON)).length, 1);
});

test('a cover for a shift that was changed: the page says so, and yes gives the shift as it is now', { skip }, async () => {
  await open('#staff-schedule');
  const sid = Object.keys((await b.tree()).schedule.tc_gray['2027-01-13'])[0];
  await b.run(`window.firebase.database().ref('ceo/timeclock/schedule/tc_gray/2027-01-13/${sid}/start').set('12:00')`);
  await b.until(`/The shift was changed after that. It is now 12p – 7:30p/.test(document.querySelector('.sft-waits').innerText)`);
  await shot('desktop-cover-changed');
  await b.press('Say yes');
  await b.pause(100);
  assert.ok((await shifts('tc_casey', '2027-01-13')).some(row => row.start === '12:00' && row.end === '19:30' && row.role === 'Front desk'));
  assert.equal((await shifts('tc_gray', '2027-01-13')).length, 0);
});

test('two people have the same shift open: the second one is told, and nothing is lost', { skip }, async () => {
  await open('#staff-schedule');
  const change = (value: string) => b.run(`window.firebase.database().ref('ceo/timeclock/schedule/tc_blake/${MON}').set(${value})`);
  const sid = Object.keys((await b.tree()).schedule.tc_blake[MON])[0];
  await b.tap(cell('tc_blake', MON) + ' .sft-shift');
  await change(`{ ${sid}: { start: '10:00', end: '12:00', loc: 'eastmad' } }`);
  await b.fill('#sft-role', 'Helper');
  for (const button of ['Save', 'Delete']) {
    await b.press(button, '.sft-panel');
    assert.match(await b.text('.sft-wrong'), /Somebody changed this shift while it was open. It is now 10a – 12p, East Madison/, button);
    assert.deepEqual(await shifts('tc_blake', MON), [{ start: '10:00', end: '12:00', loc: 'eastmad' }]);
  }
  await change('null');
  for (const button of ['Save', 'Delete']) { await b.press(button, '.sft-panel'); assert.match(await b.text('.sft-wrong'), /deleted or moved this shift/); }
  assert.doesNotMatch(await b.text(), /Deleted: Blake/);
});

test('days with approved time off cannot be ticked, and Copy last week says who is off', { skip }, async () => {
  await open('#staff-schedule');
  await b.tap(cell('tc_avery', '2027-01-12') + ' .sft-add');
  const off = () => b.run(`[...document.querySelectorAll('.sft-also input')].filter(one => one.disabled && !one.checked).map(one => one.value)`);
  assert.deepEqual(await off(), ['2027-01-14', '2027-01-15']);
  assert.match(await b.text('.sft-panel'), /Avery Oak has approved time off on Thu, Jan 14 and Fri, Jan 15\. To add a shift there anyway, press that day in the schedule/);
  await b.tap('.sft-also input[value="2027-01-15"]');
  await shot('dialog-desktop-more-days-time-off');
  // A day that is ticked is approved while the box is open.
  await b.tap('.sft-also input[value="2027-01-16"]');
  await b.run(`window.firebase.database().ref('ceo/timeclock/timeoff/to_n').set({ empId: 'tc_avery', start: '2027-01-16', end: '2027-01-16', days: 1, type: 'unpaid', status: 'approved' })`);
  await b.press('Save', '.sft-panel');
  assert.match(await b.text('.sft-wrong'), /approved time off on Sat, Jan 16 now\. Nothing is saved yet/);
  assert.equal((await shifts('tc_avery', '2027-01-12')).length, 0);
  await b.press('Save', '.sft-panel');
  await b.until(`!document.querySelector('.sft-panel')`);
  assert.deepEqual([(await shifts('tc_avery', '2027-01-12')).length, (await shifts('tc_avery', '2027-01-16')).length], [1, 0]);
  // Another person is picked: their free days are open.
  await b.tap(cell('tc_avery', '2027-01-12') + ' .sft-shift');
  await b.fill('#sft-id', 'tc_casey');
  assert.deepEqual(await off(), []);
  await b.press('Cancel', '.sft-panel').catch(() => b.tap('.sft-x'));
  await open('#staff-schedule');
  const many = Object.values((await b.tree()).schedule).flatMap((one: any) => Object.keys(one['2027-01-15'] || {})).length;
  await b.press('Copy last week');
  assert.match(await b.text('.sft-panel'), /1 of these shifts is on approved time off: Avery Oak, Fri, Jan 15\./);
  await shot('dialog-desktop-copy-time-off');
  await b.press('Copy the other 27', '.sft-panel');
  await b.pause(100);
  const now = await b.tree();
  assert.equal(Object.keys(now.schedule.tc_avery['2027-01-15'] || {}).length, Object.keys(tree.schedule.tc_avery['2027-01-15'] || {}).length, 'nothing new on the day off');
  assert.ok(Object.values(now.schedule).flatMap((one: any) => Object.keys(one['2027-01-15'] || {})).length > many - 1);
});

test('front desk reads the posted week, asks for time off, and cannot open the rest', { skip }, async () => {
  await open('#my-schedule', { who: DESK });
  // The shift pages are behind the one Staff row of the menu, and listed above each of them.
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.staff-ways-tabs [data-tab]')].map(one => one.dataset.tab)`), ['my-schedule', 'time-off']);
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.rail .railbtn')].map(one => one.dataset.tab).filter(one => ['my-schedule','time-off','staff-schedule','hours','staff'].includes(one))`), ['staff']);
  assert.equal(await b.run(`document.querySelector('.rail .railbtn[data-tab="staff"]').getAttribute('aria-current')`), 'page');
  assert.equal(await b.run(`document.querySelectorAll('button.sft-shift, .sft-add').length`), 0);
  assert.doesNotMatch(await b.text('.sft-grid'), /9a – 12p/, 'a shift that is not posted is not shown');
  for (const hash of ['#staff-schedule', '#hours']) { await open(hash, { who: DESK }); assert.match(await b.text('.sft'), /cannot open this page/); }
  await open('#time-off', { who: DESK });
  assert.equal(await b.run(`/Who is off|Waiting for an answer\\n|Write down/.test(document.querySelector('.sft-head').innerText)`), false);
  await b.press('Ask for time off');
  await b.fill('#sft-start', '2027-02-05');
  await b.fill('#sft-end', '2027-02-08');
  assert.match(await b.text('#sft-off-count'), /4 days, every day of the week counted/);
  await b.fill('#sft-type', 'pto');
  await b.press('Send the request', '.sft-panel');
  await b.pause(100);
  const row: any = Object.values((await b.tree()).timeoff).find((one: any) => one.start === '2027-02-05');
  assert.deepEqual([row.empId, row.days, row.type, row.status, row.reqVia], ['tc_kim', 4, 'pto', 'pending', 'dash']);
  await b.press('Take back');
  await b.pause(100);
  assert.equal(Object.values((await b.tree()).timeoff).length, 5 - 0);
});

const SIDES = { list: ['lvlup', 'goninja', 'both'], lvlup: ['waunakee', 'eastmad', 'verona', 'deforest'], goninja: ['goninjaW', 'goninjaV'], camps: [], afterSchool: [] };

test('each side counts and lists the time off of its own staff, and somebody who works at both is on both', { skip }, async () => {
  const both = JSON.parse(JSON.stringify(tree));
  both.staff.tc_drew.fullTime = both.staff.tc_kim.fullTime = true;
  const seen = async (start: string, given = both) => {
    const side = { ...SIDES, start };
    await b.open({ hash: '#staff-schedule', tree: given, width: 1440, at: NOW, side });
    await b.until(`!!document.querySelector('.sft-grid')`);
    const count = await b.run(`document.querySelector('.sft-link[data-tab="time-off"]')?.textContent || ''`);
    await b.open({ hash: '#time-off', tree: given, width: 1440, at: NOW, side });
    await b.until(`/Who is off/.test(document.querySelector('.sft')?.innerText || '')`);
    await shot(`${start}-time-off`);
    const names = (find: string) => b.run(`[...new Set([...document.querySelectorAll('${find}')].map(one => one.textContent.replace(/ asked$/, '')))].sort()`);
    return { count, waiting: await names('[id^="sft-ok-"]') && await b.run(`[...document.querySelectorAll('[id^="sft-ok-"]')].map(one => one.id.slice(7)).sort()`), month: await names('.sft-month button'), paid: await b.run(`[...document.querySelectorAll('[id^="sft-d-"]')].map(one => one.id.slice(6)).sort()`) };
  };
  const all = await seen('both');
  const [lvlup, goninja] = [await seen('lvlup'), await seen('goninja')];
  assert.deepEqual([all.waiting, lvlup.waiting, goninja.waiting], [['to_b', 'to_c', 'to_d'], ['to_b', 'to_d'], ['to_c']]);
  assert.deepEqual([all.count, lvlup.count, goninja.count], ['3 time off requests are waiting for an answer', '2 time off requests are waiting for an answer', '1 time off request is waiting for an answer']);
  assert.deepEqual([...lvlup.month, ...goninja.month].sort(), all.month, 'nobody is lost, and nobody is on the wrong side');
  assert.equal(goninja.month.length, 1);
  assert.ok(goninja.paid.includes('tc_drew') && !goninja.paid.includes('tc_kim') && lvlup.paid.includes('tc_kim') && !lvlup.paid.includes('tc_drew'), JSON.stringify([lvlup.paid, goninja.paid]));
  both.staff.tc_drew.schedLocs = ['verona'];
  assert.deepEqual([(await seen('lvlup', both)).waiting, (await seen('goninja', both)).waiting], [['to_b', 'to_c', 'to_d'], ['to_c']]);
  const nobody = JSON.parse(JSON.stringify(tree));
  delete nobody.staff.tc_blake.loc;
  assert.deepEqual([(await seen('lvlup', nobody)).waiting, (await seen('goninja', nobody)).waiting], [['to_b', 'to_d'], ['to_b', 'to_c']], 'no home school yet: both see the request');
});

/** The narrow menu of an iPad: which words are cut, below or at the side. */
const CUT = `[...document.querySelectorAll('.rail > button, .rail > a')].filter(one => one.offsetParent).filter(one => {
  const box = one.getBoundingClientRect();
  return [...one.querySelectorAll('span:not(.nav-ico):not(.nav-badge)')].filter(word => word.textContent && word.offsetParent && !word.closest('.nav-badge')).some(word => {
    const at = word.getBoundingClientRect();
    return at.bottom > box.bottom + 1 || at.top < box.top - 1 || at.right > box.right + 1 || word.scrollWidth > word.clientWidth + 1 && word.clientWidth > 0 || at.height < 0.8 * parseFloat(getComputedStyle(word).fontSize) || word.clientHeight > 0 && word.scrollHeight > word.clientHeight + 2;
  });
}).map(one => one.innerText.trim() + ' ' + Math.round(one.getBoundingClientRect().height))`;

/** Every page that has a switch of its own is on. */
const FULL_MENU = { '/v1/desk/family-requests': { on: true, requests: [], emails: [] }, '/v1/desk/family-groups': { on: true }, '/v1/family-referrals/settings': { on: true } };

test('the narrow menu of an iPad shows every word, however many pages there are', { skip }, async () => {
  for (const [width, height] of [[820, 1180], [768, 1024], [1180, 820], [1024, 768]]) for (const start of ['lvlup', 'goninja', 'both']) {
    await b.open({ hash: '#staff-schedule', tree, width, height, touch: true, at: NOW, side: { ...SIDES, start }, answers: FULL_MENU });
    await b.until(`!!document.querySelector('.sft-grid')${start === 'goninja' ? '' : ` && !!document.querySelector('.rail [data-group="people"]')`}`);
    const at = `${start} at ${width} by ${height}`;
    if (width > 1000) { await b.tap('.rail-toggle'); await b.pause(300); }
    // Every group open, so the menu is as long as it can be.
    await b.run(`(async () => { for (let i = 0; i < 4; i += 1) { const one = document.querySelector('.rail [data-act="menu-group"][aria-expanded="false"]'); if (!one) break; one.click(); await new Promise(done => setTimeout(done, 200)); } })()`);
    if (start !== 'goninja') await b.until(`['family-requests', 'family-groups', 'referrals'].every(id => document.querySelector('.rail [data-tab="' + id + '"]'))`);
    // The Go Ninja menu lost four rows: the clock and the shift pages are one Staff row now.
    const count = await b.run(`document.querySelectorAll('.rail button, .rail a').length`);
    assert.ok(count > (start === 'goninja' ? 5 : 14), at + ': ' + count);
    await shot(`dialog-ipad-menu-${start}-${width}`);
    assert.deepEqual(await b.run(CUT), [], at);
    // The menu scrolls instead, and the last button can be reached.
    assert.ok(await b.run(`(() => { const rail = document.querySelector('.rail'); rail.scrollTop = 99999; const last = [...rail.querySelectorAll('button, a')].filter(one => one.offsetParent).pop().getBoundingClientRect(); return last.bottom <= innerHeight + 1; })()`), at);
    // One Staff row in each menu. The clock and the four shift pages are listed above the page.
    assert.deepEqual(await b.run(`[...document.querySelectorAll('.rail .railbtn')].map(one => one.innerText.trim()).filter(one => /Clock|shifts|Time off|Staff|Hours/.test(one))`), ['Staff'], at);
    assert.deepEqual(await b.run(`[...document.querySelectorAll('.staff-ways-tabs .chip')].map(one => one.innerText.trim())`), ['Clock in or out', 'My schedule', 'Time off', 'Staff schedule', 'Hours'], at);
    await b.tap('.rail-toggle');
    await b.pause(300);
    assert.deepEqual(await b.run(CUT), [], 'open, ' + at);
    if (start === 'goninja') assert.match(await b.run(`document.querySelector('.rail').innerText`), /Staff/, at);
  }
});

test('an owner approves time off, and taking it away gives the paid days back', { skip }, async () => {
  await open('#time-off');
  assert.match(await b.text('.sft'), /Has shifts: Thu, Jan 14 4p – 8:15p/);
  await b.tap('#sft-ok-to_c');
  await b.until(`/4 days left of 8/.test(document.querySelector('.sft').innerText)`);
  const row = (await b.tree()).timeoff.to_c;
  assert.equal((await b.tree()).pto.tc_drew[row.ptoLogged].days, 4);
  await b.tap('[data-act="sft-off-open"][data-id="to_c"]');
  await shot('dialog-desktop-time-off');
  await b.press('Remove', '.sft-panel');
  await b.until(`/8 days left of 8/.test(document.querySelector('.sft').innerText)`);
  assert.deepEqual((await b.tree()).pto.tc_drew, {});
});

test('two managers approve the same request: the paid days count once', { skip }, async () => {
  await open('#time-off');
  // The other one answered, and this page has not heard of it.
  await b.run(`(() => { const all = window.__clock.tree.ceo.timeclock; const save = CrmClockRules.decideOff(Object.assign({ id: 'to_c' }, all.timeoff.to_c), 'approved', Date.now() - 3000); for (const [at, value] of Object.entries(save)) { const keys = at.split('/'); const last = keys.pop(); keys.reduce((node, key) => node[key] = node[key] || {}, all)[last] = value; } })()`);
  await b.tap('#sft-ok-to_c');
  await b.until(`/4 days left of 8/.test(document.querySelector('.sft').innerText)`);
  assert.deepEqual(Object.values((await b.tree()).pto.tc_drew).map((row: any) => row.days), [4]);
});

test('hours: another start on a punch over midnight moves the end, with a star, and a change by somebody else is not undone', { skip }, async () => {
  const over = JSON.parse(JSON.stringify(tree));
  over.entries.tc_blake['2027-01-11'] = { e_9: { inAt: R.msAt('2027-01-11', '20:00'), outAt: R.msAt('2027-01-12', '15:00'), inOk: true, outOk: true } };
  await open('#hours', { tree: over });
  await b.tap('#sft-h-tc_blake-2027-01-11');
  await b.fill('#sft-in0', '08:00');
  await b.press('Save', '.sft-panel');
  await b.until(`document.querySelector('#sft-h-tc_blake-2027-01-11').textContent === '7h*'`);
  await shot('desktop-hours-corrected');
  await b.tap('#sft-h-tc_blake-2027-01-11');
  await b.fill('#sft-in0', '16:00');
  await b.press('Save', '.sft-panel');
  assert.match(await b.text('.sft-wrong'), /From 4:00 PM to 3:00 PM would be 23h\. Look at both times again/);
  await shot('dialog-desktop-time-card-wrong');
  await b.tap('.sft-x');
  // The person clocks out while their card is open.
  await b.tap('#sft-h-tc_gray-2027-01-13');
  const eid = Object.keys(over.entries.tc_gray['2027-01-13'])[0];
  await b.run(`window.firebase.database().ref('ceo/timeclock/entries/tc_gray/2027-01-13/${eid}/outAt').set(${NOW})`);
  await b.fill('#sft-in0', '15:50');
  await b.press('Save', '.sft-panel');
  assert.match(await b.text('.sft-wrong'), /This day changed while it was open/);
  assert.equal((await today('tc_gray'))[0].outAt, NOW);
});

test('hours: a forgotten clock-out, a correction, and payroll', { skip }, async () => {
  await open('#hours');
  await b.fill('[data-set="fix"]', '19:10');
  await b.press('Save');
  await b.until(`!/Forgotten clock-outs/.test(document.querySelector('.sft').innerText)`);
  const fixed: any = Object.values((await b.tree()).entries.tc_finley['2027-01-12'])[0];
  assert.deepEqual([fixed.outAt, fixed.manualBy, fixed.missedFix], [R.msAt('2027-01-12', '19:10'), 'manager', true]);
  await b.tap('#sft-h-tc_blake-2027-01-11');
  await b.fill('#sft-out0', '21:15');
  await shot('dialog-desktop-time-card');
  await b.press('Save', '.sft-panel');
  await b.pause(100);
  assert.equal((Object.values((await b.tree()).entries.tc_blake['2027-01-11'])[0] as any).outAt, R.msAt('2027-01-11', '21:15'));
  await b.press('Payroll');
  const text = await b.text('.sft-hours');
  const rows = R.pay(await b.tree(), MON, '2027-01-17');
  for (const row of rows) assert.ok(text.includes((row.mins / 60).toFixed(2)), row.name);
  assert.ok(text.includes((rows.reduce((sum: number, row: any) => sum + row.mins, 0) / 60).toFixed(2)));
});

test('people and setup: only what changed is saved', { skip }, async () => {
  await open('#staff-schedule');
  await b.press('People and setup');
  await b.tap('[data-act="sft-person"][data-who="tc_blake"]');
  await b.fill('#sft-email', 'Blake@Example.test');
  await b.fill('#sft-pin', '4321');
  await b.press('Save', '.sft-panel');
  await b.until(`/People and setup/.test(document.querySelector('#sft-title')?.textContent || '')`);
  const saved = await b.tree();
  assert.deepEqual(saved.staff.tc_blake, { ...tree.staff.tc_blake, email: 'blake@example.test' });
  assert.equal(saved.pins.tc_blake, await R.pinHash('4321'));
  await shot('dialog-desktop-people');
});

test('no internet on a CRM page: it says so, and the change goes when it is back', { skip }, async () => {
  await open('#staff-schedule');
  await b.run('window.__down(true)');
  await b.pause(5200);
  await b.tap(cell('tc_emery', MON) + ' .sft-add');
  await b.press('Save', '.sft-panel');
  await b.until(`/No internet/.test(document.querySelector('.sft').innerText) && /4p – 7p/.test(document.querySelector('${cell('tc_emery', MON)}').innerText)`);
  assert.equal(await b.run('CrmShiftDesk.unsaved()'), true);
  await b.run('window.__down(false)');
  await b.until(`!/No internet/.test(document.querySelector('.sft').innerText) && !CrmShiftDesk.unsaved()`);
});

/* ---- The clock ---- */

const HERE = { latitude: 40.0002, longitude: -75.0001, accuracy: 12 };
const clock = async (more: any = {}) => { await b.open({ path: '/crm/clock.html', tree, width: 820, height: 1180, touch: true, at: NOW, ...more }); await b.until(more.ready || `!!document.querySelector('.ck-name')`); };
const pin = async (digits: string) => { for (const one of digits) await b.tap(`.ck-pad [data-key="${one}"]`); await b.pause(60); };
const who = async (id: string) => { await b.tap(`.ck-name[data-id="${id}"]`); await pin('1234'); await b.until(`!!document.querySelector('.ck-big')`); };
const today = async (id: string) => Object.values((await b.tree()).entries[id]?.['2027-01-13'] || {}) as any[];

test('the clock: a wrong PIN, in, and out, with nobody signed in', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', HERE);
  await clock();
  await shot('clock-ipad-names');
  await b.tap('.ck-name[data-id="tc_blake"]');
  await shot('clock-ipad-pin');
  await pin('9999');
  await b.until(`/not the right PIN/.test(document.body.innerText)`);
  await pin('1234');
  await b.until(`!!document.querySelector('.ck-big')`);
  await shot('clock-ipad-me');
  await b.tap('.ck-big');
  await b.until(`/Blake, you are clocked in/.test(document.body.innerText)`);
  await shot('clock-ipad-done');
  assert.deepEqual((await today('tc_blake')).map(row => [row.inOk, row.inLoc, row.inAcc]), [[true, 'waunakee', 12]]);
  assert.equal(await b.run(`localStorage.getItem('lvlupClockWaiting')`), '[]');
  await who('tc_blake');
  assert.equal(await b.text('.ck-big'), 'Clock out');
  await b.tap('.ck-big');
  await b.until(`/you are clocked out/.test(document.body.innerText)`);
  assert.ok((await today('tc_blake'))[0].outAt);
});

test('the clock: away from school is refused for in and marked for out', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', { latitude: 40.1, longitude: -75, accuracy: 20 });
  await clock();
  await who('tc_blake');
  await b.tap('.ck-big');
  await b.until(`/You are 11.1 km from LVLUP Waunakee/.test(document.body.innerText)`);
  assert.equal((await today('tc_blake')).length, 0);
  await b.press('Done');
  await who('tc_gray');
  await b.tap('.ck-big');
  await b.until(`/you are clocked out/.test(document.body.innerText)`);
  assert.equal((await today('tc_gray'))[0].outOk, false);
});

/** Finding the place takes this long, and this is the answer. */
const slow = (ms: number, at: any) => b.run(`Object.getPrototypeOf(navigator.geolocation).getCurrentPosition = (ok, no) => setTimeout(() => ${at.code ? `no(${JSON.stringify(at)})` : `ok({ coords: ${JSON.stringify(at)} })`}, ${ms})`);
const AWAY = { latitude: 40.1, longitude: -75, accuracy: 20 };
const NOT_IN = /Blake, you are NOT clocked in/;

test('the clock: a no that comes after Done is a red box with the name, until somebody presses it', { skip }, async () => {
  await clock();
  await who('tc_blake');
  await slow(900, AWAY);
  await b.tap('.ck-big');
  assert.deepEqual(JSON.parse(await b.run(`localStorage.getItem('lvlupClockPressed')`)).map((row: any) => [row.id, row.way, row.at > 0]), [['tc_blake', 'in', true]], 'the press is on the device at once');
  await b.press('Done');
  assert.match(await b.text(), /Blake, please wait/);
  await shot('clock-ipad-wait');
  await b.until(`${NOT_IN}.test(document.body.innerText)`);
  assert.match(await b.text('.ck-done.no'), /You pressed at 5:20 PM\. You are 11\.1 km from LVLUP Waunakee/);
  assert.equal((await today('tc_blake')).length, 0);
  await shot('clock-ipad-not-clocked-in');
  await b.run('window.later += 600000');
  await b.pause(1200);
  assert.match(await b.text(), NOT_IN, 'it does not go away by itself');
  await b.tap('.ck-done.no');
  await b.until(`!${NOT_IN}.test(document.body.innerText)`);
  assert.equal(await b.run(`localStorage.getItem('lvlupClockPressed')`), '[]');
});

test('the clock: the answer for one person never touches the page of the next one', { skip }, async () => {
  await clock();
  await who('tc_blake');
  await slow(1500, AWAY);
  await b.tap('.ck-big');
  await b.press('Done');
  await who('tc_casey');
  await b.until(`localStorage.getItem('lvlupClockPressed').includes('away')`);
  assert.match(await b.text('.ck-me'), /Hi Casey/);
  assert.doesNotMatch(await b.text(), /km from|Blake/);
  await b.press('Done');
  assert.match(await b.text(), NOT_IN);
  // Blake reads it on their own page, tries again at school, and Casey stays on their page.
  await who('tc_blake');
  assert.match(await b.text('.ck-me'), NOT_IN);
  await slow(1500, HERE);
  await b.tap('.ck-big');
  await b.press('Done');
  await who('tc_casey');
  await b.until(`localStorage.getItem('lvlupClockPressed') === '[]'`);
  assert.match(await b.text('.ck-me'), /Hi Casey/);
  assert.equal((await today('tc_blake')).length, 1);
  await b.press('Done');
  assert.match(await b.text('.ck-name[data-id="tc_blake"]'), /In since 5:20 PM/);
  assert.doesNotMatch(await b.text(), NOT_IN, 'the old box is over once they are in');
});

test('the clock: a press survives a reload while the place is looked up', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', HERE);
  const cut = async (id: string) => { await clock(); await who(id); await slow(60000, HERE); await b.tap('.ck-big'); await b.run(`localStorage.setItem('pretend-tree', JSON.stringify(window.__clock.tree))`); };
  // At once again: it is finished, with the time of the press.
  await cut('tc_blake');
  await clock({ keep: true, at: NOW + 30000 });
  await b.until(`localStorage.getItem('lvlupClockPressed') === '[]' && localStorage.getItem('lvlupClockWaiting') === '[]'`);
  const [row] = await today('tc_blake');
  assert.ok(Math.abs(row.inAt - NOW) < 15000 && row.inOk);
  // An hour later: the person can be anywhere, so nothing is written, and the page says so.
  await cut('tc_blake');
  await clock({ keep: true, at: NOW + 3600000 });
  await b.until(`${NOT_IN}.test(document.body.innerText)`);
  assert.match(await b.text('.ck-done.no'), /The clock stopped before it was finished.*5:20 PM/s);
  assert.equal((await today('tc_blake')).length, 0);
  // A clock out counts, with the mark for a manager.
  await cut('tc_gray');
  await clock({ keep: true, at: NOW + 3600000 });
  await b.until(`localStorage.getItem('lvlupClockPressed') === '[]' && localStorage.getItem('lvlupClockWaiting') === '[]'`);
  const [out] = await today('tc_gray');
  assert.ok(Math.abs(out.outAt - NOW) < 15000);
  assert.equal(out.outOk, false);
});

test('the clock: OK on the schedule notice is for one person', { skip }, async () => {
  const two = { ...tree, notices: { scheduleUpdated: { ...tree.notices.scheduleUpdated, mode: 'affected', affected: ['tc_blake', 'tc_casey'] } } };
  await clock({ tree: two });
  const NEWS = /and your shifts changed/;
  await who('tc_blake');
  assert.match(await b.text(), NEWS);
  await b.press('OK');
  assert.doesNotMatch(await b.text(), NEWS);
  await b.press('Done');
  await who('tc_casey');
  assert.match(await b.text(), NEWS);
  await b.press('Done');
  await who('tc_blake');
  assert.doesNotMatch(await b.text(), NEWS);
  await b.press('Done');
  await who('tc_gray');
  assert.doesNotMatch(await b.text(), NEWS);
});

test('the clock without internet: a PIN it never saw, and a clock out that was not used', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', HERE);
  await clock();
  await who('tc_gray');
  await b.press('Done');
  assert.deepEqual(await b.run(`(copy => [Object.keys(copy.pins), JSON.stringify(copy).includes('@')])(JSON.parse(localStorage.getItem('lvlupClockCopy')))`), [['tc_gray'], false]);
  await b.run(`localStorage.setItem('pretend-tree', JSON.stringify(window.__clock.tree))`);
  await clock({ keep: true, down: true, noScripts: true, at: NOW + 1800000 });
  await b.pause(5500);
  await b.tap('.ck-name[data-id="tc_blake"]');
  await b.until(`/does not know your PIN\\. Write your time on paper/.test(document.body.innerText)`);
  assert.equal(await b.run(`document.querySelectorAll('.ck-pad').length`), 0, 'nobody can choose a new PIN for them');
  await b.press('Back');
  await who('tc_gray');
  await b.tap('.ck-big');
  await b.until(`/Gray, you are clocked out/.test(document.body.innerText)`);
  // On another device they were clocked out ten minutes before that.
  await b.run(`(() => { const all = JSON.parse(localStorage.getItem('pretend-tree')); Object.values(all.ceo.timeclock.entries.tc_gray['2027-01-13'])[0].outAt = ${NOW + 1200000}; localStorage.setItem('pretend-tree', JSON.stringify(all)); })()`);
  await clock({ keep: true, at: NOW + 1860000 });
  await b.until(`/Gray, your clock out at 5:50 PM was not used/.test(document.body.innerText)`);
  assert.match(await b.text('.ck-done.no'), /You were clocked out at 5:40 PM already/);
  await shot('clock-ipad-not-used');
  assert.equal((await today('tc_gray'))[0].outAt, NOW + 1200000);
  assert.equal(await b.run(`localStorage.getItem('lvlupClockWaiting')`), '[]');
});

test('the clock without internet: it says so, keeps the punches over a reload, and sends each one once', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', HERE);
  await clock();
  await b.run(`localStorage.setItem('pretend-tree', JSON.stringify(window.__clock.tree)); window.__down(true)`);
  await b.pause(5500);
  await b.until(`/No internet/.test(document.body.innerText)`);
  await who('tc_blake');
  await shot('clock-ipad-offline');
  await b.tap('.ck-big');
  await b.until(`/Blake, you are clocked in/.test(document.body.innerText) && /1 punch is kept/.test(document.body.innerText)`);
  // The iPad starts again, still without internet and without the Firebase scripts.
  await clock({ keep: true, down: true, noScripts: true, at: NOW + 7200000 });
  await b.until(`/In since 5:2/.test(document.querySelector('.ck-name[data-id="tc_blake"]').innerText)`);
  await who('tc_blake');
  await b.tap('.ck-big');
  await b.until(`/you are clocked out/.test(document.body.innerText) && /2 punches are kept/.test(document.body.innerText)`);
  // And once more, with internet.
  await clock({ keep: true, at: NOW + 7260000 });
  await b.until(`localStorage.getItem('lvlupClockWaiting') === '[]'`);
  const rows = await today('tc_blake');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].outAt - rows[0].inAt > 7000000);
  assert.equal(await b.run(`window.__clock.writes.length`), 2);
  assert.doesNotMatch(await b.text(), /No internet|kept on this device/);
});

const keepTree = () => b.run(`localStorage.setItem('pretend-tree', JSON.stringify(window.__clock.tree))`);
const sentAll = `localStorage.getItem('lvlupClockWaiting') === '[]'`;

test('one person on a phone without internet and then on the iPad: one punch, and paid once', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', HERE);
  const PHONE = { width: 390, height: 844 };
  await clock(PHONE);
  await keepTree();
  const server = await b.run(`localStorage.getItem('pretend-tree')`);
  await b.run('window.__down(true)');
  await b.pause(5500);
  await who('tc_blake');
  await b.tap('.ck-big');
  await b.until(`/Blake, you are clocked in/.test(document.body.innerText)`);
  assert.equal(await b.run('window.__clock.writes.length'), 0, 'it is on the device only');
  const kept = await b.run(`localStorage.getItem('lvlupClockWaiting')`);
  // Five minutes later at the iPad, which has not heard of it.
  await b.run(`localStorage.setItem('pretend-tree', ${JSON.stringify(server)}); localStorage.setItem('lvlupClockWaiting', '[]')`);
  await clock({ keep: true, at: NOW + 300000 });
  await who('tc_blake');
  await b.tap('.ck-big');
  await b.until(`/you are clocked in/.test(document.body.innerText) && ${sentAll}`);
  await keepTree();
  // The phone has internet again.
  await b.run(`localStorage.setItem('lvlupClockWaiting', ${JSON.stringify(kept)})`);
  await clock({ ...PHONE, keep: true, at: NOW + 600000 });
  await b.until(sentAll);
  assert.deepEqual((await today('tc_blake')).map(row => [R.timeOf(row.inAt), row.outAt]), [['5:20 PM', undefined]]);
  await b.until(`/In since 5:20 PM/.test(document.querySelector('.ck-name[data-id="tc_blake"]').innerText)`);
  assert.doesNotMatch(await b.text(), /NOT clocked|was not used/);
  await keepTree();
  // One press on Clock out at the iPad is enough.
  await clock({ keep: true, at: NOW + 3 * 3600000 });
  await who('tc_blake');
  await b.tap('.ck-big');
  await b.until(`/you are clocked out/.test(document.body.innerText) && ${sentAll}`);
  assert.match(await b.text('.ck-name[data-id="tc_blake"]'), /Not in/);
  const hours = R.pay(await b.tree(), '2027-01-13', '2027-01-13').find((row: any) => row.id === 'tc_blake');
  assert.ok(Math.abs(hours.mins - 180) < 2, String(hours.mins));
  await keepTree();
  // The phone was in and out without internet in the same hours. Nothing is added, and the red box says it.
  const day = '2027-01-13';
  const late = ['in', 'out'].map((way, i) => { const at = NOW + 1200000 + i * 6600000; const place = `entries/tc_blake/${day}/e_phone`; return { id: 'tc_blake', day, eid: 'e_phone', way, at, raw: at, save: way === 'in' ? { [place]: { inAt: at, inOk: true } } : { [place + '/outAt']: at } }; });
  await b.run(`localStorage.setItem('lvlupClockWaiting', ${JSON.stringify(JSON.stringify(late))})`);
  await clock({ ...PHONE, keep: true, at: NOW + 3 * 3600000 + 600000 });
  await b.until(`/your clock in at 5:40 PM was not used/.test(document.body.innerText)`);
  assert.match(await b.text('.ck-done.no'), /on the clock from 5:20 PM to 8:20 PM already, from another device\. Your clock out at 7:30 PM was not added either/);
  assert.equal((await today('tc_blake')).length, 1);
  assert.ok(await wide());
  await shot('clock-phone-twice');
});

test('hours: two punches at the same time are marked, also when the old clock made them', { skip }, async () => {
  const two = JSON.parse(JSON.stringify(tree));
  two.entries.tc_blake['2027-01-13'] = { e_1: { inAt: NOW - 7200000, outAt: NOW - 60000, inOk: true, outOk: true }, e_2: { inAt: NOW - 7000000, outAt: NOW - 30000, inOk: true, outOk: true } };
  await open('#hours', { tree: two });
  assert.match(await b.text('#sft-h-tc_blake-2027-01-13'), /\*$/);
  assert.match(await b.run(`document.querySelector('#sft-h-tc_blake-2027-01-13').getAttribute('aria-label')`), /two punches at the same time/);
  await b.tap('#sft-h-tc_blake-2027-01-13');
  assert.match(await b.text('.sft-panel'), /At the same time as another one, so it counts twice/);
  await shot('dialog-desktop-time-card-twice');
  await b.tap('.sft-x');
  await b.press('Payroll');
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.sft-hours.pay tr')].filter(row => /at the same time/.test(row.innerText)).map(row => [row.querySelector('th').innerText, row.lastElementChild.innerText])`), [['Blake Pine', '2 at the same time, counted twice']]);
  await shot('desktop-payroll-twice');
});

test('a device with the wrong time, pressed before the connection is there', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', HERE);
  const OFF = 40 * 60000;
  // It was online before, so it knows how far it is off.
  await clock({ at: NOW - OFF, offset: OFF });
  await who('tc_blake');
  await b.press('Done');
  await keepTree();
  await clock({ keep: true, at: NOW - OFF, offset: OFF, down: true });
  assert.match(await b.text('#ck-time'), /5:2\d PM/);
  await who('tc_blake');
  await b.tap('.ck-big');
  await b.run('window.__down(false)');
  await b.until(`/you are clocked in/.test(document.body.innerText) && ${sentAll}`);
  const [row] = await today('tc_blake');
  assert.ok(Math.abs(row.inAt - NOW) < 20000, R.timeOf(row.inAt));
  assert.equal(row.inOk, true);
  // The time of the device was changed since then: the press is put right, and marked.
  await clock({ at: NOW });
  await who('tc_blake');
  await b.press('Done');
  await keepTree();
  await clock({ keep: true, at: NOW - OFF, offset: OFF, down: true });
  await who('tc_blake');
  await slow(400, HERE);
  await b.tap('.ck-big');
  await b.run('window.__down(false)');
  await b.until(`/you are clocked in/.test(document.body.innerText) && ${sentAll}`);
  assert.match(await b.text('.ck-done'), /5:2\d PM\. The time on this device was wrong, so a manager will look at it/);
  const [fixed] = await today('tc_blake');
  assert.ok(Math.abs(fixed.inAt - NOW) < 20000, R.timeOf(fixed.inAt));
  assert.deepEqual([fixed.inOk, fixed.inClock], [false, true]);
});

test('the clock starts with the web server gone, from the copy on the device', { skip }, async () => {
  await b.send('Emulation.setGeolocationOverride', HERE);
  await clock();
  await who('tc_gray');
  await b.press('Done');
  await keepTree();
  // The page, its styles and its scripts are all kept, and only this page has a helper.
  await b.until(`caches.open('lvlup-staff-clock').then(box => box.keys()).then(keys => keys.length >= 12 && !!navigator.serviceWorker.controller)`);
  assert.deepEqual(await b.run(`navigator.serviceWorker.getRegistrations().then(all => all.map(one => new URL(one.scope).pathname))`), ['/crm/clock.html']);
  await b.stop();
  try {
    await clock({ keep: true, down: true, noScripts: true, at: NOW + 1800000 });
    assert.equal(await b.run(`getComputedStyle(document.querySelector('.ck-names')).display`), 'grid', 'with its styles');
    await b.pause(5500);
    await who('tc_gray');
    await shot('clock-ipad-start-offline');
    await b.tap('.ck-big');
    await b.until(`/Gray, you are clocked out/.test(document.body.innerText) && /1 punch is kept/.test(document.body.innerText)`);
  } finally { await b.start(); }
  await clock({ keep: true, at: NOW + 1860000 });
  await b.until(sentAll);
  assert.ok((await today('tc_gray'))[0].outAt);
  // The CRM is not behind the helper.
  await open('#my-schedule');
  assert.equal(await b.run('!!navigator.serviceWorker.controller'), false);
});

test('a new device without internet says one thing: write it on paper', { skip }, async () => {
  await clock({ width: 390, height: 844, down: true, noScripts: true, ready: `/this device has not opened the clock before/.test(document.body.innerText)` });
  const text = await b.text();
  assert.match(text, /write your time on paper and tell a manager/);
  assert.doesNotMatch(text, /You can clock in and out|is kept on this device/);
  await shot('clock-phone-new-offline');
});

test('the clock: a forgotten clock-out, a first PIN, and back to the names by itself', { skip }, async () => {
  await clock({ tree: { ...tree, pins: { ...tree.pins, tc_emery: null } } });
  await who('tc_finley');
  assert.match(await b.text('.ck-late'), /You forgot to clock out/);
  await b.fill('#ck-left', '19:15');
  await b.press('Save the time');
  await b.until(`/You worked 3.1h that day/.test(document.body.innerText)`);
  assert.equal((Object.values((await b.tree()).entries.tc_finley['2027-01-12'])[0] as any).manualBy, 'self');
  await b.run('window.later += 0');
  await b.press('Done');
  await b.tap('.ck-name[data-id="tc_emery"]');
  assert.match(await b.text('.ck-pin'), /Choose a PIN/);
  await pin('2468');
  assert.match(await b.text('.ck-pin'), /once more/);
  await pin('2468');
  await b.until(`!!document.querySelector('.ck-big')`);
  assert.equal((await b.tree()).pins.tc_emery, await R.pinHash('2468'));
  await b.press('Time off');
  await b.press('Ask for time off');
  await b.fill('#sft-start', '2027-02-05');
  await b.press('Send the request', '.sft-panel');
  await b.pause(100);
  assert.ok(Object.values((await b.tree()).timeoff).some((row: any) => row.empId === 'tc_emery' && row.reqVia === 'kiosk'));
  await b.run('window.later += 61000');
  await b.until(`!!document.querySelector('.ck-name')`);
});

test('every page fits a phone, an iPad both ways, and a computer', { skip }, async () => {
  const sizes: [string, number, number, boolean][] = [['phone', 390, 844, true], ['ipad', 820, 1180, true], ['ipad-wide', 1180, 820, true], ['desktop', 1440, 1000, false]];
  for (const [name, width, height, touch] of sizes) {
    for (const hash of ['my-schedule', 'time-off', 'staff-schedule', 'hours']) {
      await open('#' + hash, { width, height, touch });
      assert.ok(await wide(), `${hash} at ${width}`);
      const small = await b.run(`[...document.querySelectorAll('.sft button, .sft a')].filter(one => one.offsetParent && one.getBoundingClientRect().height < ${touch ? 38 : 28}).map(one => one.className + ' ' + one.textContent.slice(0, 20) + ' ' + one.getBoundingClientRect().height)`);
      assert.deepEqual(small.filter((one: string) => !/^(yes|ask|sft-away|sft-asked)/.test(one)), [], `${hash} at ${width}`);
      if (name !== 'ipad-wide' || hash === 'staff-schedule') await shot(`${name}-${hash}`);
      if (hash === 'hours') { await b.press('Payroll'); assert.ok(await wide()); assert.ok(await b.run(`(() => { const box = document.querySelector('.sft-hours .sum td').getBoundingClientRect(); return box.right <= innerWidth && box.width > 0; })()`), 'the hours are on the screen without scrolling'); await shot(`${name}-payroll`); }
      if (hash === 'staff-schedule') { await b.press(width < 768 ? 'Week' : 'Day'); assert.ok(await wide()); await shot(`${name}-staff-schedule-${width < 768 ? 'week' : 'day'}`); }
    }
    await clock({ width, height, touch });
    assert.ok(await wide(), 'clock at ' + width);
    if (name === 'phone' || name === 'desktop') await shot(`clock-${name}-names`);
    if (name === 'phone') {
      await who('tc_blake');
      assert.ok(await wide());
      await shot('clock-phone-me');
      await slow(300, AWAY);
      await b.tap('.ck-big');
      await b.press('Done');
      await b.until(`${NOT_IN}.test(document.body.innerText)`);
      assert.ok(await wide());
      await shot('clock-phone-not-clocked-in');
      await open('#staff-schedule', { width, height, touch });
      await b.tap('#sft-day-2027-01-12');
      await b.tap(cell('tc_avery', '2027-01-12') + ' .sft-add');
      assert.deepEqual(await b.run(`[...document.querySelectorAll('.sft-also span')].filter(one => one.scrollWidth > one.clientWidth + 1).map(one => one.textContent)`), [], 'the words fit in the days');
      await b.run(`document.querySelector('.sft-panel').scrollTop = 9999`);
      await shot('dialog-phone-more-days-time-off');
    }
  }
  await b.open({ hash: '#staff-schedule', tree, width: 1440, at: NOW, side: { list: ['lvlup', 'goninja', 'both'], start: 'goninja', lvlup: ['waunakee', 'eastmad', 'verona', 'deforest'], goninja: ['goninjaW', 'goninjaV'], camps: [], afterSchool: [] } });
  await b.until(`document.documentElement.getAttribute('data-side') === 'goninja' && !!document.querySelector('.sft-grid')`);
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.sft-chips .chip')].map(one => one.textContent)`), ['All', 'Waunakee', 'Verona']);
  assert.deepEqual(await b.run(`[document.querySelectorAll('.railbtn[data-tab="staff"][aria-current="page"]').length, document.querySelectorAll('.staff-ways-tabs [data-tab="staff-schedule"][aria-current="page"]').length]`), [1, 1]);
  await shot('goninja-staff-schedule');
  await b.open({ hash: '#staff-schedule', tree, width: 820, height: 1180, touch: true, at: NOW, who: LEAD });
  await b.until(`!!document.querySelector('.sft-grid')`);
  // A school lead has no Hours page.
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.staff-ways-tabs .chip')].map(one => one.innerText.trim())`), ['Clock in or out', 'My schedule', 'Time off', 'Staff schedule']);
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.rail .railbtn')].map(one => one.innerText.trim()).filter(one => /Clock|shifts|Time off|Staff|Hours/.test(one))`), ['Staff']);
});
