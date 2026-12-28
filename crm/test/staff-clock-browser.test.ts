/** The staff schedule, time off, hours, and the clock in a real Chrome. Runs wherever Chrome is. Everything is
 * invented, Firebase is a pretend one inside the page, and the browser can reach only this machine.
 * CLOCK_SHOTS=folder saves pictures there. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { browser, CHROME } from './staff-clock-page.ts';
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
  await b.until(`/#today|^$/.test(location.hash) || !!document.querySelector('.rail-label')`);
  await b.pause(500);
  assert.equal(await b.run(`document.querySelectorAll('[data-tab="staff-schedule"], [data-tab="time-off"], .sft').length`), 0);
  assert.equal(await b.run(`[...document.querySelectorAll('.rail-label')].some(one => /My shift/i.test(one.textContent))`), false);
  assert.equal(await b.run(`document.querySelector('.railbtn[href*="clock"]').getAttribute('href')`), '/#clock');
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

test('front desk reads the posted week, asks for time off, and cannot open the rest', { skip }, async () => {
  await open('#my-schedule', { who: DESK });
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.railbtn')].map(one => one.dataset.tab).filter(one => ['my-schedule','time-off','staff-schedule','hours'].includes(one))`), ['my-schedule', 'time-off']);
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
    if (name === 'phone') { await who('tc_blake'); assert.ok(await wide()); await shot('clock-phone-me'); }
  }
  await b.open({ hash: '#staff-schedule', tree, width: 1440, at: NOW, side: { list: ['lvlup', 'goninja', 'both'], start: 'goninja', lvlup: ['waunakee', 'eastmad', 'verona', 'deforest'], goninja: ['goninjaW', 'goninjaV'], camps: [], afterSchool: [] } });
  await b.until(`document.documentElement.getAttribute('data-side') === 'goninja' && !!document.querySelector('.sft-grid')`);
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.sft-chips .chip')].map(one => one.textContent)`), ['All', 'Waunakee', 'Verona']);
  assert.equal(await b.run(`document.querySelectorAll('.railbtn[data-tab="staff-schedule"]').length`), 1);
  await shot('goninja-staff-schedule');
  await b.open({ hash: '#staff-schedule', tree, width: 820, height: 1180, touch: true, at: NOW, who: LEAD });
  await b.until(`!!document.querySelector('.sft-grid')`);
  assert.deepEqual(await b.run(`[...document.querySelectorAll('.rail .railbtn')].map(one => one.innerText.trim()).slice(-4)`), ['Clock', 'My shifts', 'Time off', 'Staff']);
});
