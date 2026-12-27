import { readFileSync } from 'node:fs';
/**
 * Per-person access switches. Presets prefill; each switch stays editable.
 * Enforcement runs only when the actor carries an access object (the lookup
 * flag is on and a staff row exists). CRM_PARKED allowlist behavior is covered
 * in parked-allowlist-auth.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertFinance, type Actor } from '../src/auth.ts';
import { LOCATION_IDS } from '../src/automations.ts';
import { CrmError } from '../src/errors.ts';
import {
  actorFromStaffRow,
  assertRouteAccess,
  assertSwitch,
  capabilityForRoute,
  claimsFromAccess,
  isOwnerActor,
  presetAccess,
  staffAccessLookupEnabled,
} from '../src/staff-access.ts';

const exp = Math.floor(Date.now() / 1000) + 3600;

function actor(over: Partial<Actor> = {}): Actor {
  return {
    role: 'staff',
    email: 'desk@example.com',
    locationIds: ['verona'],
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp,
    ...over,
  };
}

test('front desk preset is the full desk and not the owner books', () => {
  const access = presetAccess('front_desk');
  assert.equal(access.billing, true);
  assert.equal(access.pos, true);
  assert.equal(access.events, true);
  assert.equal(access.messaging, true);
  assert.equal(access.revenue, false);
  assert.equal(access.payroll, false);
  assert.equal(access.reports, false);
  assert.equal(access.settings, false);
});

test('presets prefill and a later switch edit is kept', () => {
  const access = presetAccess('front_desk');
  access.revenue = true;
  access.pos = false;
  assert.equal(access.revenue, true);
  assert.equal(access.pos, false);
  assert.equal(access.billing, true);
  assert.deepEqual(presetAccess('owner'), {
    revenue: true, billing: true, payroll: true, reports: true,
    pos: true, events: true, messaging: true, settings: true,
  });
  const manager = presetAccess('manager');
  assert.equal(manager.settings, false);
  assert.equal(manager.revenue, true);
  assert.deepEqual(presetAccess('instructor'), {
    revenue: false, billing: false, payroll: false, reports: false,
    pos: false, events: false, messaging: false, settings: false,
  });
});

test('a staff row becomes an actor whose switches limit schools and money', () => {
  const wide = actorFromStaffRow({
    email: 'Owner@example.com',
    active: true,
    firebase_role: 'admin',
    dash_role: 'admin',
    can_finance: true,
    access_preset: 'owner',
    access_revenue: true,
    access_billing: true,
    access_payroll: true,
    access_reports: true,
    access_pos: true,
    access_events: true,
    access_messaging: true,
    access_settings: true,
    schools: [],
  }, exp);
  assert.equal(wide.role, 'admin');
  assert.equal(wide.email, 'owner@example.com');
  assert.equal(wide.canFinance, true);
  assert.deepEqual(wide.locationIds, []);

  const desk = actorFromStaffRow({
    email: 'desk@example.com',
    active: true,
    firebase_role: 'staff',
    dash_role: 'frontdesk',
    access_preset: 'front_desk',
    access_revenue: false,
    access_billing: true,
    access_payroll: false,
    access_reports: false,
    access_pos: true,
    access_events: true,
    access_messaging: true,
    access_settings: false,
    schools: ['verona'],
  }, exp);
  assert.equal(desk.role, 'staff');
  assert.equal(desk.platformRole, 'front_desk');
  assert.equal(desk.canFinance, false);
  assert.deepEqual(desk.locationIds, ['verona']);
  assert.equal(desk.access?.pos, true);
  assert.equal(desk.access?.revenue, false);

  const scopedOwner = actorFromStaffRow({
    email: 'lead@example.com',
    active: true,
    firebase_role: 'admin',
    access_preset: 'owner',
    access_revenue: true,
    access_billing: true,
    access_payroll: true,
    access_reports: true,
    access_pos: true,
    access_events: true,
    access_messaging: true,
    access_settings: true,
    schools: ['waunakee'],
  }, exp);
  assert.equal(scopedOwner.role, 'staff');
  assert.deepEqual(scopedOwner.locationIds, ['waunakee']);

  const inactive = actorFromStaffRow({
    email: 'old@example.com',
    active: false,
    access_preset: 'owner',
    access_settings: true,
    schools: [],
  }, exp);
  assert.equal(inactive.role, 'member');
  assert.equal(inactive.access, undefined);
});

test('an owner with every school listed loads like an owner with none listed', () => {
  const load = (over: object) => actorFromStaffRow({ email: 'owner@example.com', active: true, firebase_role: 'admin', dash_role: 'admin', access_preset: 'owner', access_settings: true, access_revenue: true, ...over }, exp);
  const every = [...LOCATION_IDS];
  const wide = load({ schools: [] });
  assert.deepEqual(load({ schools: every }), wide);
  assert.deepEqual(load({ schools: [...every].reverse() }), wide);
  assert.deepEqual([wide.role, wide.platformRole, wide.locationIds, isOwnerActor(wide)], ['admin', 'owner', [], true]);
  // A login saved before the switches existed.
  const old = { access_preset: null, access_settings: null, access_revenue: null };
  assert.deepEqual(load({ ...old, schools: every }), load({ ...old, schools: [] }));
  assert.equal(load({ ...old, schools: every }).role, 'admin');
  // The saved switches still decide.
  const limited = load({ schools: every, access_revenue: false });
  assert.deepEqual([limited.role, limited.access?.revenue, limited.access?.settings, limited.access?.payroll], ['admin', false, true, false]);
  assert.throws(() => assertFinance(limited), { status: 403 });

  // All but one school is still a limit, and a turned-off owner gets nothing.
  const most = load({ schools: every.slice(1) });
  assert.deepEqual([most.role, most.platformRole, most.locationIds], ['staff', 'school_lead', every.slice(1)]);
  assert.equal(load({ schools: every, active: false }).role, 'member');

  for (const [preset, platformRole] of [['manager', 'school_lead'], ['front_desk', 'front_desk'], ['instructor', 'coach']]) {
    for (const firebase_role of ['staff', 'admin']) {
      const other = load({ access_preset: preset, firebase_role, schools: every });
      assert.deepEqual([other.role, other.platformRole, other.locationIds], ['staff', platformRole, every], preset);
    }
  }
});

test('adding a school needs a step for the owners first', () => {
  // Before you change this list, read the note above LOCATION_IDS. An owner who lists all the
  // old schools stops being an owner of every school until the new one is on their login too.
  assert.deepEqual([...LOCATION_IDS], ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']);
});

test('claimsFromAccess agrees with the login the Worker builds', () => {
  for (const preset of ['owner', 'manager', 'front_desk'] as const) {
    for (const schools of [[], ['verona'], [...LOCATION_IDS]]) {
      const claim = claimsFromAccess({ access: presetAccess(preset), schools, preset });
      const login = actorFromStaffRow({
        email: 'someone@example.com', active: true, firebase_role: preset === 'owner' ? 'admin' : 'staff', access_preset: preset, schools,
      }, exp);
      assert.deepEqual([claim.role, claim.platformRole, claim.schools || []], [login.role, login.platformRole, login.locationIds], preset + ' ' + schools.length);
    }
  }
});

test('switches are enforced only when the actor carries them', () => {
  const legacy = actor({ role: 'admin', canFinance: true });
  assert.doesNotThrow(() => assertSwitch(legacy, 'payroll'));
  assert.doesNotThrow(() => assertFinance(legacy));
  assert.equal(capabilityForRoute('POST', ['v1', 'account-adjustments']), 'billing');
  assert.equal(capabilityForRoute('GET', ['v1', 'reports', 'attendance']), 'reports');
  assert.equal(capabilityForRoute('GET', ['v1', 'me']), null);
  assert.doesNotThrow(() => assertRouteAccess('GET', ['v1', 'me'], legacy));

  const desk = actor({
    access: presetAccess('front_desk'),
  });
  assert.throws(() => assertSwitch(desk, 'revenue'), (err: unknown) => err instanceof CrmError && err.status === 403);
  assert.throws(() => assertFinance(desk), (err: unknown) => err instanceof CrmError && err.status === 403);
  assert.throws(() => assertSwitch(desk, 'payroll'), (err: unknown) => err instanceof CrmError && err.status === 403);
  assert.doesNotThrow(() => assertSwitch(desk, 'pos'));
  assert.doesNotThrow(() => assertSwitch(desk, 'events'));
  assert.doesNotThrow(() => assertRouteAccess('GET', ['v1', 'events', 'admin'], desk));
  assert.doesNotThrow(() => assertRouteAccess('PATCH', ['v1', 'events', 'admin', 'evt'], desk));
  const noEvents = actor({ access: { ...presetAccess('front_desk'), events: false } });
  assert.throws(
    () => assertRouteAccess('PATCH', ['v1', 'events', 'admin', 'evt'], noEvents),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('an edited switch overrides the preset on the route gate', () => {
  const access = presetAccess('instructor');
  access.events = true;
  const coach = actor({ access, platformRole: 'coach' });
  assert.throws(() => assertSwitch(coach, 'pos'), (err: unknown) => err instanceof CrmError);
  assert.doesNotThrow(() => assertSwitch(coach, 'events'));
});

test('lookup flag is on only for the exact string 1', () => {
  assert.equal(staffAccessLookupEnabled(undefined), false);
  assert.equal(staffAccessLookupEnabled({ STAFF_ACCESS_LOOKUP_ENABLED: '0' }), false);
  assert.equal(staffAccessLookupEnabled({ STAFF_ACCESS_LOOKUP_ENABLED: 'true' }), false);
  assert.equal(staffAccessLookupEnabled({ STAFF_ACCESS_LOOKUP_ENABLED: '1' }), true);
});

test('the Classic dashboard link has no end date', () => {
  // Tasks, the staff schedule, time off and inventory still live in the classic dashboard.
  const page = readFileSync(new URL('../ui/staff.js', import.meta.url), 'utf8');
  const start = page.indexOf('function classicDashLink()');
  assert.ok(start > 0, 'classicDashLink is in staff.js');
  const body = page.slice(start, page.indexOf('\n  }', start));
  assert.match(body, /href="\/classic\.html#home">Classic dashboard</);
  assert.doesNotMatch(body, /Date\.|return ''/, 'no date turns the link off');
});

test('claimsFromAccess does not put a role the browser picked into the claim helper', () => {
  const claim = claimsFromAccess({
    access: presetAccess('front_desk'),
    schools: ['verona'],
    preset: 'front_desk',
  });
  assert.equal(claim.role, 'staff');
  assert.equal(claim.finance, false);
  assert.deepEqual(claim.schools, ['verona']);
  const owner = claimsFromAccess({
    access: presetAccess('owner'),
    schools: [],
    preset: 'owner',
  });
  assert.equal(owner.role, 'admin');
  assert.equal(owner.finance, true);
  assert.equal(owner.schools, undefined);
});
