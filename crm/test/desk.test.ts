import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { signToken } from '../src/auth.ts';
import { deskSheet, payPeriod, phaseProgress } from '../src/desk.ts';
import { sandboxPreviewCode } from '../src/sandbox-auth.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const SECRET = 'desk-test-secret';

function token(role: 'admin' | 'staff' | 'guardian', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'],
    familyIds: role === 'guardian' ? ['fam'] : [],
    memberId: null,
    canFinance: role === 'admin',
    platformRole: role === 'guardian' ? 'family' : 'front_desk',
    ...extra,
  }, SECRET);
}

function flags(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    QBO_ENABLED: '0',
    AUTOMATION_DELIVERY_ENABLED: '0',
    PUSH_DELIVERY_ENABLED: '0',
    WEBHOOK_DELIVERY_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
    ...extra,
  };
}

async function call(path: string, env: CrmWorkerEnv, init: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: init.method || 'GET',
    headers: {
      ...(init.token ? { authorization: 'Bearer ' + init.token } : {}),
      'content-type': 'application/json',
    },
    body: init.body == null ? undefined : JSON.stringify(init.body),
  }), env, undefined, { pool: null });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}

test('each school has opening, mid-shift, and closing sheets', () => {
  const sheet = deskSheet('goninjaV');
  assert.equal(sheet.charges, false);
  assert.equal(sheet.qbo, '0');
  assert.deepEqual(sheet.phases.map(phase => phase.title), ['Opening', 'Mid-Shift', 'Closing']);
  for (const phase of sheet.phases) {
    assert.equal(sheet.tasks.filter(task => task.phase === phase.id).length, 6);
  }
  const opening = sheet.tasks.filter(task => task.phase === 'opening').map(task => task.id);
  const progress = phaseProgress(sheet.tasks, opening.slice(0, 4));
  assert.equal(progress[0].label, '4 of 6 complete');
  assert.equal(progress[1].label, '0 of 6 complete');
  assert.throws(() => deskSheet('eastmadison'), /Pick a school/);
});

test('pay period splits the month and payroll csv stays a dry run', () => {
  assert.deepEqual(payPeriod('2026-11-27'), { start: '2026-11-16', end: '2026-11-30' });
  assert.deepEqual(payPeriod('2026-11-03'), { start: '2026-11-01', end: '2026-11-15' });
  const root = dirname(fileURLToPath(import.meta.url));
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const pool = readFileSync(join(root, '../ui/task-pool.json'), 'utf8');
  for (const title of ['Open the school', 'Bathroom photo', 'Take out all LVLUP garbage', 'Deep sanitize', 'Book a party']) {
    assert.ok(pool.includes(title), title);
  }
  assert.match(js, /Daily, Weekly, Monthly, and Cycle/);
  assert.match(js, /Log what I did/);
  assert.match(js, /My Shift/);
  // My Shift leads with the clock, then the checklist (what to do), then the
  // downtime time-plan. An instructor lands on clock-in + their checklist.
  assert.match(js, /clock \+ sheetHtml\(\) \+ productivityHtml\(suggestion\)/);
  assert.equal(js.includes('Unlock the front door and turn on the lights'), false);
});

test('preview classes fill open hours and the sample clock-in is relative', () => {
  const root = dirname(fileURLToPath(import.meta.url));
  const sandbox: { CrmRules?: any; CRM_PREVIEW?: any; CrmUi?: any } = {};
  (sandbox as any).globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(root, '../ui/rules.js'), 'utf8'), sandbox);
  vm.runInNewContext(readFileSync(join(root, '../ui/class-scheduler.js'), 'utf8'), sandbox);
  vm.runInNewContext(readFileSync(join(root, '../ui/preview-data.js'), 'utf8'), sandbox);
  vm.runInNewContext(readFileSync(join(root, '../ui/portal.js'), 'utf8'), sandbox);
  const rules = sandbox.CrmRules;
  const monday = '2026-11-30';
  const classes = rules.classesForWeek(monday);
  const schools = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  const on = (date: string, locationId: string) => classes.filter((row: any) => row.date === date && row.locationId === locationId);
  for (const school of schools) assert.ok(on(monday, school).length >= 6, school);
  assert.ok(on('2026-12-04', 'waunakee').length > 0);
  for (const school of schools.filter(id => id !== 'waunakee')) assert.equal(on('2026-12-04', school).length, 0, school);
  assert.equal(on('2026-12-05', 'deforest').length, 0);
  assert.ok(on('2026-12-05', 'goninjaV').length > 0);
  assert.equal(classes.some((row: any) => row.date === '2026-12-06'), false);
  assert.equal(classes.every((row: any) => {
    const window = rules.schoolOpen(row.locationId, row.date);
    const start = rules.minutesOf(row.time);
    return window && start >= window.start && start + row.dur <= window.end;
  }), true);
  // Sample bookings only land on a class that actually runs that day. Monday of the
  // pinned week has one class for every sample student (8 seats, at least 2 waitlist).
  // A Friday such as 2026-12-04 only has Waunakee, so seed() is smaller that day.
  function sampleCount(day: string) {
    const week = rules.classesForWeek(rules.mondayOf(day));
    const find = (locationId: string, title: string) => week.find((row: any) => row.date === day && row.locationId === locationId && row.title === title);
    const slots = [
      ['booked', find('waunakee', 'Beginners')],
      ['waitlist', find('waunakee', 'Tigers')],
      ['booked', find('deforest', 'Beginners')],
      ['booked', find('verona', 'Tigers')],
      ['waitlist', find('verona', 'Legacy') || find('verona', 'Black belt class')],
      ['booked', find('eastmad', 'Mini Tigers')],
      ['booked', find('goninjaW', 'Junior Ninjas')],
      ['waitlist', find('goninjaV', 'Little Ninjas')],
    ].filter(row => row[1]);
    return {
      total: slots.length,
      waitlist: slots.filter(row => row[0] === 'waitlist').length,
    };
  }
  const mondaySample = sampleCount(monday);
  assert.equal(mondaySample.total, 8);
  assert.ok(mondaySample.waitlist >= 2);
  const seeded = sandbox.CrmUi.seed();
  const todaySample = sampleCount(rules.chicagoToday());
  assert.equal(seeded.bookings.length, todaySample.total);
  assert.equal(seeded.bookings.filter((row: any) => row.status === 'waitlist').length, todaySample.waitlist);
  assert.equal(seeded.bookings.every((row: any) => row.source === 'member'), true);
  const ageHours = (Date.now() - Date.parse(seeded.desk.punch.inAt)) / 3600000;
  assert.ok(ageHours > 2 && ageHours < 4, String(ageHours));
  assert.equal(seeded.desk.punch.demo, true);
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(staff, /class="timegrid"/);
  assert.match(staff, /classes/);
  const member = readFileSync(join(root, '../ui/member.js'), 'utf8');
  assert.match(member, /class="sample-tag">⚠ Sample price/); // upgrade tiers flag the placeholder rate with the shared sample marker
});

test('desk routes require staff and never charge or export to QuickBooks', async () => {
  const env = flags();
  const open = await call('/v1/desk/tasks?locationId=waunakee', env);
  assert.equal(open.status, 401);

  const family = await call('/v1/desk/tasks?locationId=eastmad', env, { token: token('guardian') });
  assert.equal(family.status, 403);

  const sheet = await call('/v1/desk/tasks?locationId=verona', env, { token: token('staff') });
  assert.equal(sheet.status, 200);
  assert.equal(sheet.json.charges, false);
  assert.equal(sheet.json.qbo, '0');
  assert.equal(sheet.json.tasks.length, 18);

  const done = await call('/v1/desk/tasks', env, {
    method: 'POST',
    token: token('staff'),
    body: { action: 'complete', locationId: 'verona', taskId: 'open-door', initials: 'am' },
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.done, true);
  assert.equal(done.json.initials, 'AM');
  assert.equal(done.json.charges, false);

  const extra = await call('/v1/desk/tasks', env, {
    method: 'POST',
    token: token('staff'),
    body: { action: 'add', locationId: 'deforest', phase: 'mid', title: 'Sweep the entry mat', initials: 'BG' },
  });
  assert.equal(extra.status, 201);
  assert.equal(extra.json.oneOff, true);
  assert.equal(extra.json.persisted, false);
  assert.equal(extra.json.charges, false);

  const phone = await call('/v1/desk/tasks', env, {
    method: 'POST',
    token: token('staff'),
    body: { action: 'add', locationId: 'waunakee', phase: 'opening', title: 'Call the desk', initials: 'AM', phone: '555' },
  });
  assert.equal(phone.status, 400);

  const clocked = await call('/v1/desk/clock', env, {
    method: 'POST',
    token: token('staff'),
    body: { action: 'in', locationId: 'goninjaW', initials: 'MS', at: '2026-11-27T14:00:00.000Z' },
  });
  assert.equal(clocked.status, 200);
  assert.equal(clocked.json.charges, false);
  assert.equal(clocked.json.qbo, '0');
  assert.equal(clocked.json.punch.outAt, null);

  const broke = await call('/v1/desk/clock', env, {
    method: 'POST',
    token: token('staff'),
    body: {
      action: 'break_start',
      locationId: 'goninjaW',
      initials: 'MS',
      at: '2026-11-27T16:00:00.000Z',
      punch: clocked.json.punch,
    },
  });
  assert.equal(broke.status, 200);
  assert.equal(broke.json.punch.onBreak, true);

  const back = await call('/v1/desk/clock', env, {
    method: 'POST',
    token: token('staff'),
    body: {
      action: 'break_end',
      locationId: 'goninjaW',
      initials: 'MS',
      at: '2026-11-27T16:15:00.000Z',
      punch: broke.json.punch,
    },
  });
  assert.equal(back.json.punch.onBreak, false);
  assert.equal(back.json.punch.breakMinutes, 15);

  const out = await call('/v1/desk/clock', env, {
    method: 'POST',
    token: token('staff'),
    body: {
      action: 'out',
      locationId: 'goninjaW',
      initials: 'MS',
      at: '2026-11-27T18:00:00.000Z',
      punch: back.json.punch,
    },
  });
  assert.equal(out.json.punch.outAt != null, true);
  assert.equal(out.json.minutes, 225);

  const payroll = await call('/v1/desk/payroll/preview', env, {
    method: 'POST',
    token: token('staff'),
    body: {
      locationId: 'goninjaW',
      asOf: '2026-11-27',
      rows: [{
        date: '2026-11-27',
        initials: 'MS',
        locationId: 'goninjaW',
        inAt: '2026-11-27T14:00:00.000Z',
        outAt: '2026-11-27T18:00:00.000Z',
        breakMinutes: 15,
      }],
    },
  });
  assert.equal(payroll.status, 200);
  assert.equal(payroll.json.submitted, false);
  assert.equal(payroll.json.charged, false);
  assert.equal(payroll.json.qbo, '0');
  assert.equal(payroll.json.dryRun, true);
  assert.match(payroll.json.csv, /Date,Initials,School/);
  assert.match(payroll.json.csv, /Go Ninja Waunakee/);
  assert.match(payroll.json.csv, /QuickBooks was not updated/);
  assert.equal(payroll.json.csv.includes('tel:'), false);
  assert.equal(payroll.json.rows[0].hours, '3.75');

  const blocked = await call('/v1/desk/payroll/preview', flags({ QBO_ENABLED: '1' }), {
    method: 'POST',
    token: token('staff'),
    body: { locationId: 'waunakee', asOf: '2026-11-27', rows: [] },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error.code, 'qbo_network_disabled');
});

test('sandbox otp does not send mail and does not unlock routes unless sessions are allowed', async () => {
  const locked = flags({ CRM_ALLOW_LOCAL_TOKENS: '0' });
  const otp = await call('/v1/auth/otp', locked, { method: 'POST', body: { email: 'Riley.Sample@example.test' } });
  assert.equal(otp.status, 200);
  assert.equal(otp.json.sent, false);
  assert.equal(otp.json.delivery, '0');
  assert.equal(otp.json.charges, false);
  assert.equal(otp.json.previewCode, sandboxPreviewCode('riley.sample@example.test', SECRET));
  assert.equal(otp.json.token, undefined);

  const refused = await call('/v1/auth/session', locked, {
    method: 'POST',
    body: { email: 'riley.sample@example.test', code: otp.json.previewCode, desk: false },
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error.code, 'sessions_disabled');
  assert.equal(refused.json.token, undefined);

  const still = await call('/v1/members', locked, { token: token('staff') });
  assert.equal(still.status, 401);

  const session = await call('/v1/auth/session', flags(), {
    method: 'POST',
    body: { email: 'riley.sample@example.test', code: otp.json.previewCode, desk: true },
  });
  assert.equal(session.status, 200);
  assert.equal(session.json.charges, false);
  assert.equal(session.json.sent, false);
  assert.equal(session.json.delivery, '0');
  assert.equal(session.json.role, 'staff');

  const me = await call('/v1/me', flags(), { token: session.json.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.email, 'riley.sample@example.test');
  assert.equal(me.json.canFinance, false);

  const family = await call('/v1/auth/session', flags(), {
    method: 'POST',
    body: { email: 'jordan.sample@example.test', code: sandboxPreviewCode('jordan.sample@example.test', SECRET) },
  });
  assert.equal(family.json.role, 'guardian');

  const bad = await call('/v1/auth/otp', flags({ AUTHORIZENET_MODE: 'live' }), {
    method: 'POST',
    body: { email: 'jordan.sample@example.test' },
  });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.error.code, 'bad_mode');
});
