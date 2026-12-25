import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { signToken } from '../src/auth.ts';
import {
  STAFF,
  TASKS,
  WEEKLY_TARGET,
  QUICK_MINUTES,
  award,
  claimKey,
  freshState,
  managerWeek,
  mondayOf,
  paceLabel,
  recommend,
  scorePoints,
  seedAwards,
  taskById,
  taskVisible,
  weekHistory,
  weeklyScore,
  type ProdTask,
} from '../src/productivity.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'productivity-test-secret';

function loadJs() {
  const sandbox: { CrmProductivity?: typeof import('../src/productivity.ts') } = {};
  (sandbox as { globalThis?: unknown }).globalThis = sandbox;
  vm.runInNewContext(readFileSync(join(root, '../ui/task-pool-data.js'), 'utf8'), sandbox);
  vm.runInNewContext(readFileSync(join(root, '../ui/cycles.js'), 'utf8'), sandbox);
  vm.runInNewContext(readFileSync(join(root, '../ui/productivity.js'), 'utf8'), sandbox);
  const lib = sandbox.CrmProductivity;
  if (!lib) throw new Error('preview productivity script did not load');
  return lib;
}

function token(role: 'admin' | 'staff' | 'guardian') {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'],
    familyIds: role === 'guardian' ? ['fam'] : [],
    memberId: null,
    canFinance: role === 'admin',
    platformRole: role === 'guardian' ? 'family' : 'front_desk',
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
    PRODUCTIVITY_ENABLED: '0',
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

test('points scale with minutes and value, and a repeat in the period earns nothing', () => {
  const open = taskById('opening');
  assert.ok(open);
  const onTime = scorePoints(open, '2026-11-30', '2026-11-30');
  const late = scorePoints(open, '2026-12-01', '2026-11-30');
  assert.equal(onTime.base, 8);
  assert.equal(onTime.timing, 'on_time');
  assert.equal(onTime.points, 10);
  assert.equal(late.timing, 'overdue');
  assert.equal(late.points, 7);
  assert.ok(onTime.points > onTime.base && onTime.base > late.points);

  const claims: Record<string, { points: number }> = {};
  const first = award({ task: open, staffId: 'st-alex', onDate: '2026-11-30', claims });
  assert.equal(first.repeat, false);
  assert.equal(first.points, 10);
  claims[first.claimKey] = { points: first.points };
  const again = award({ task: open, staffId: 'st-alex', onDate: '2026-11-30', claims });
  assert.equal(again.points, 0);
  assert.equal(again.repeat, true);
  assert.equal(again.claimKey, claimKey('st-alex', 'opening', '2026-11-30'));
  const nextDay = award({ task: open, staffId: 'st-alex', onDate: '2026-12-01', claims });
  assert.equal(nextDay.repeat, false);
  assert.equal(nextDay.points, 10);

  const onceTask = task({ id: 'once-trial', minutes: 12, weight: 4, cadence: 'once', dueOffset: -2, weightKey: 'trial', category: 'outreach' });
  const once = award({ task: onceTask, staffId: 'st-alex', onDate: '2026-11-30', claims: {} });
  assert.equal(once.timing, 'overdue');
  assert.equal(once.periodKey, 'once');
  const held = { [once.claimKey]: { points: once.points } };
  const nextWeek = award({ task: onceTask, staffId: 'st-alex', onDate: '2026-12-07', claims: held });
  assert.equal(nextWeek.points, 0);
  assert.equal(nextWeek.repeat, true);
});

test('the plan ranks pressing high-value work and stays inside the minutes', () => {
  const twenty = recommend({
    tasks: TASKS,
    role: 'lead',
    school: 'waunakee',
    minutes: 20,
    onDate: '2026-11-30',
    skip: [],
  });
  assert.equal(twenty.planned, 20);
  assert.deepEqual(twenty.tasks.map(row => row.id), ['cc_w1_outreach', 'ph_bathroom']);
  assert.equal(twenty.tasks[0].category, 'outreach');
  assert.match(twenty.tasks[0].reason, /at risk/);
  assert.equal(twenty.tasks.some(row => row.category === 'owner'), false);
  assert.ok(twenty.tasks[0].rank >= twenty.tasks[twenty.tasks.length - 1].rank);

  const twoHours = recommend({ tasks: TASKS, role: 'lead', school: 'waunakee', minutes: 120, onDate: '2026-11-30', skip: [] });
  assert.ok(twoHours.planned <= 120);
  assert.ok(twoHours.tasks.length > 1);
  assert.equal(twoHours.tasks.some(row => row.category === 'owner'), false);
  assert.ok(twoHours.tasks.every((row, index, list) => index === 0 || row.rank <= list[index - 1].rank));

  const packed = recommend({
    tasks: [
      task({ id: 'a', minutes: 10, weight: 5 }),
      task({ id: 'b', minutes: 9, weight: 4 }),
      task({ id: 'c', minutes: 9, weight: 4 }),
    ],
    role: 'lead',
    school: 'waunakee',
    minutes: 18,
    onDate: '2026-11-30',
  });
  assert.deepEqual(packed.tasks.map(row => row.id), ['a']);
  assert.equal(packed.planned, 10);

  const dueFirst = recommend({
    tasks: [
      task({ id: 'later', minutes: 10, weight: 2, dueOffset: 3 }),
      task({ id: 'today', minutes: 10, weight: 2, dueOffset: 0 }),
    ],
    role: 'lead',
    school: 'waunakee',
    minutes: 10,
    onDate: '2026-11-30',
  });
  assert.deepEqual(dueFirst.tasks.map(row => row.id), ['today']);

  const lateClean = recommend({
    tasks: [
      task({ id: 'mats', minutes: 10, weight: 3, weightKey: 'cleaning', category: 'cleaning', cadence: 'weekly' }),
      task({ id: 'post', minutes: 10, weight: 2, weightKey: 'social', category: 'social', cadence: 'daily', dueOffset: 0 }),
    ],
    role: 'lead',
    school: 'waunakee',
    minutes: 10,
    onDate: '2026-12-04',
  });
  assert.deepEqual(lateClean.tasks.map(row => row.id), ['mats']);
});

test('role and school filter the list, and owner work stays out', () => {
  const desk = recommend({ tasks: TASKS, role: 'frontdesk', school: 'verona', minutes: 180, onDate: '2026-11-30', skip: [] });
  const ids = desk.tasks.map(row => row.id);
  assert.equal(ids.includes('ph_floor'), false);
  assert.equal(ids.includes('fd_dust_proshop'), false);
  assert.equal(ids.includes('gn_opening'), false);
  assert.ok(ids.includes('fd_messages') || ids.includes('fd_lobby') || ids.includes('bday_report'));
  assert.equal(desk.tasks.some(row => row.category === 'owner'), false);
  assert.equal(taskVisible(taskById('ph_floor') as ProdTask, 'frontdesk', 'verona'), false);
  assert.equal(taskVisible(taskById('ph_floor') as ProdTask, 'admin', 'verona'), true);
  assert.equal(taskVisible(taskById('supplies') as ProdTask, 'lead', 'waunakee'), false);
  for (const row of desk.tasks) assert.equal(taskVisible(taskById(row.id) as ProdTask, 'frontdesk', 'verona'), true);
});

test('a few minutes choices never overflow, for every role and school', () => {
  const schools = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  const roles = ['lead', 'instructor', 'frontdesk', 'ops', 'admin'];
  for (const minutes of [10, 20, 30, 60, 90, 120, 180, 45]) {
    for (const role of roles) {
      for (const school of schools) {
        const plan = recommend({ tasks: TASKS, role, school, minutes, onDate: '2026-11-27', skip: [] });
        assert.ok(plan.planned <= minutes, role + ' ' + school + ' ' + minutes);
        assert.equal(plan.tasks.reduce((sum, row) => sum + row.minutes, 0), plan.planned);
      }
    }
  }
});

test('seeded sample staff have four weeks and one target-met week', () => {
  assert.equal(WEEKLY_TARGET, 500);
  assert.deepEqual(QUICK_MINUTES, [10, 20, 30, 60, 90, 120, 180]);
  assert.deepEqual(STAFF.map(person => person.name), ['Alex Moss', 'Ellis Park', 'Rowan Blake', 'Harper Quinn', 'Micah Lane']);
  const today = '2026-11-30';
  const awards = seedAwards(today);
  const keys = awards.map(row => row.staffId + '|' + row.taskId + '|' + row.periodKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(awards.some(row => row.onDate > today), false);
  const start = mondayOf(today);
  const strong = weeklyScore(awards, 'st-alex', addDays(start, -14));
  assert.ok(strong >= WEEKLY_TARGET, String(strong));
  for (const person of STAFF) {
    const history = weekHistory(awards, person.id, today);
    assert.equal(history.length, 4);
    assert.ok(history.every(row => row.points > 0), person.id + ' ' + JSON.stringify(history));
  }
  const alex = weekHistory(awards, 'st-alex', today);
  assert.ok(alex.some(row => row.label === 'Target met'));
  assert.equal(paceLabel(0), 'Fresh start');
  const team = managerWeek(STAFF, awards, today);
  assert.equal(team.length, 5);
  assert.equal(team.some(row => Object.prototype.hasOwnProperty.call(row, 'rank')), false);
  assert.ok(team[0].points >= team[team.length - 1].points);
  const state = freshState(today);
  assert.equal(state.v, 1);
  assert.equal(state.staffId, 'st-alex');
  assert.equal(state.minutes, 90);
  assert.equal(state.awards.length, awards.length);
  const wednesday = seedAwards('2026-12-02');
  assert.equal(wednesday.some(row => row.onDate > '2026-12-02'), false);
});

test('the preview script matches the scorer and the recommender', () => {
  const lib = loadJs() as any;
  const same = (value: unknown) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(same(lib.TASKS), TASKS);
  assert.deepEqual(same(lib.STAFF), STAFF);
  assert.equal(lib.WEEKLY_TARGET, WEEKLY_TARGET);
  const cases = [
    { role: 'lead', school: 'waunakee', minutes: 20, onDate: '2026-11-30', skip: [] as string[] },
    { role: 'lead', school: 'waunakee', minutes: 90, onDate: '2026-11-30', skip: ['opening|2026-11-30', 'ph_bathroom|2026-11-30', 'ph_floor|2026-11-30'] },
    { role: 'instructor', school: 'eastmad', minutes: 180, onDate: '2026-12-02', skip: [] as string[] },
    { role: 'frontdesk', school: 'verona', minutes: 45, onDate: '2026-11-27', skip: [] as string[] },
  ];
  for (const item of cases) {
    assert.deepEqual(same(lib.recommend({ ...item, tasks: TASKS })), recommend({ ...item, tasks: TASKS }));
  }
  assert.deepEqual(same(lib.seedAwards('2026-11-30')), seedAwards('2026-11-30'));
  assert.deepEqual(same(lib.freshState('2026-12-02')), freshState('2026-12-02'));
  const open = taskById('opening');
  assert.deepEqual(same(lib.scorePoints(open, '2026-11-30', '2026-11-30')), scorePoints(open as ProdTask, '2026-11-30', '2026-11-30'));
  assert.equal(lib.CATEGORY_WEIGHTS.atRisk, 5);
  assert.equal(lib.CATEGORY_WEIGHTS.upgrades, 5);
  assert.ok(lib.CATEGORY_WEIGHTS.trial > lib.CATEGORY_WEIGHTS.cleaning);
  assert.ok(lib.CATEGORY_WEIGHTS.cleaning > lib.CATEGORY_WEIGHTS.social);
  assert.ok(lib.CATEGORY_WEIGHTS.social > lib.CATEGORY_WEIGHTS.other);
});

test('the tasks screen offers the picker and stores points on the sample studio', () => {
  const html = readFileSync(join(root, '../preview/staff.html'), 'utf8');
  const js = readFileSync(join(root, '../ui/productivity.js'), 'utf8');
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const portal = readFileSync(join(root, '../ui/portal.js'), 'utf8');
  assert.match(html, /productivity\.js/);
  assert.match(js, /QUICK_MINUTES = \[10, 20, 30, 60, 90, 120, 180\]/);
  for (const label of ['Custom minutes', 'I have time', 'How the week is going']) {
    assert.ok(js.includes(label), label);
  }
  assert.match(staff, /applyProductivity/);
  assert.match(staff, /productivityHtml/);
  assert.match(portal, /'productivity'/);
  const lib = loadJs() as any;
  const htmlOut = lib.panelHtml({
    esc: (value: unknown) => String(value ?? ''),
    state: lib.freshState('2026-11-30'),
    today: '2026-11-30',
    school: 'waunakee',
    schoolName: () => 'Waunakee',
  });
  assert.match(htmlOut, /id="have-time"/);
  assert.match(htmlOut, /id="week-score"/);
  assert.match(htmlOut, /cat-chip/);
  for (const label of ['10 min', '20 min', '30 min', '1 hour', '90 min', '2 hours', '3 hours']) {
    assert.ok(htmlOut.includes(label), label);
  }
  assert.match(htmlOut, /of 500/);
  assert.equal(htmlOut.includes('tel:'), false);
});

test('the productivity route is a dry run and the flag stays off', async () => {
  const wrangler = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"PRODUCTIVITY_ENABLED": "0"/);
  const source = readFileSync(join(root, '../src/productivity.ts'), 'utf8');
  assert.equal(source.includes('xxyndswrierztzdbjvrd'), false);
  assert.equal(source.includes('firebaseio.com'), false);

  const env = flags();
  const open = await call('/v1/desk/productivity?locationId=waunakee&minutes=20&role=lead&asOf=2026-11-30', env);
  assert.equal(open.status, 401);

  const family = await call('/v1/desk/productivity?locationId=waunakee', env, { token: token('guardian') });
  assert.equal(family.status, 403);

  const sheet = await call('/v1/desk/productivity?locationId=waunakee&minutes=20&role=lead&asOf=2026-11-30', env, { token: token('staff') });
  assert.equal(sheet.status, 200);
  assert.equal(sheet.json.enabled, false);
  assert.equal(sheet.json.persisted, false);
  assert.equal(sheet.json.stored, false);
  assert.equal(sheet.json.charges, false);
  assert.equal(sheet.json.qbo, '0');
  assert.equal(sheet.json.weeklyTarget, 500);
  assert.deepEqual(sheet.json.recommendation.tasks.map((row: { id: string }) => row.id), ['cc_w1_outreach', 'ph_bathroom']);
  assert.equal(sheet.json.recommendation.tasks.some((row: { category: string }) => row.category === 'owner'), false);
  assert.equal(sheet.json.formula.rank, 'urgency * weight / minutes');
  assert.equal(sheet.json.formula.weights.atRisk, 5);
  assert.equal(/postgres(?:ql)?:\/\//i.test(sheet.text), false);

  const badSchool = await call('/v1/desk/productivity?locationId=eastmadison', env, { token: token('staff') });
  assert.equal(badSchool.status, 400);

  const preview = await call('/v1/desk/productivity', env, {
    method: 'POST',
    token: token('staff'),
    body: { action: 'preview-award', locationId: 'waunakee', taskId: 'opening', staffId: 'st-alex', onDate: '2026-11-30' },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.points, 10);
  assert.equal(preview.json.repeat, false);
  assert.equal(preview.json.persisted, false);
  assert.equal(preview.json.enabled, false);
  assert.equal(preview.json.charges, false);

  const flagged = await call('/v1/desk/productivity', flags({ PRODUCTIVITY_ENABLED: '1' }), {
    method: 'POST',
    token: token('admin'),
    body: { action: 'preview-award', locationId: 'verona', taskId: 'ph_bathroom', staffId: 'st-rowan', onDate: '2026-11-30' },
  });
  assert.equal(flagged.json.enabled, true);
  assert.equal(flagged.json.persisted, false);
  assert.equal(flagged.json.stored, false);
  assert.equal(flagged.json.charges, false);

  const phone = await call('/v1/desk/productivity', env, {
    method: 'POST',
    token: token('staff'),
    body: { action: 'preview-award', locationId: 'waunakee', taskId: 'opening', staffId: 'st-alex', onDate: '2026-11-30', phone: '555' },
  });
  assert.equal(phone.status, 400);
});

function task(partial: Partial<ProdTask> & { id: string; minutes: number; weight: number }): ProdTask {
  return {
    title: partial.id,
    category: 'other',
    weightKey: 'other',
    phase: 'daily',
    list: 'daily',
    priority: 1,
    cadence: 'once',
    roles: null,
    school: null,
    brand: null,
    dueOffset: -1,
    weekdays: null,
    everyWeeks: null,
    from: null,
    cycleWeek: null,
    signal: null,
    ownerKind: null,
    source: 'test',
    ...partial,
  };
}

function addDays(iso: string, days: number) {
  const parts = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}
