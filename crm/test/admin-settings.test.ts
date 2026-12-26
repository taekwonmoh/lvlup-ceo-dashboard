/**
 * Admin / Settings — staff access & roles, locations, and the program taxonomy.
 * DB-free and network-free (an injected in-memory pg mock that mutates its rows).
 *
 * Proves:
 *   - Every endpoint is ADMIN-ONLY: a non-admin (staff) is refused 403 on reads
 *     and writes alike; an admin is allowed.
 *   - Staff CRUD maps fields correctly: add writes email + firebase_role + dash_role
 *     + can_finance + home school + school-scope grants; edit merges a patch and can
 *     replace the scope; a new login defaults to firebase_role 'staff'; delete
 *     deactivates (reversible), it does not drop the record.
 *   - A location edit can only touch one of the canonical six — a non-canonical id
 *     is refused (404) and nothing is invented; name + active are editable.
 *   - With ADMIN_SETTINGS_WRITE_ENABLED off every write returns disabled (503) and
 *     persists NOTHING (no row added / changed, no grant written).
 *   - The programs view surfaces the fixed taxonomy and links to the plan catalog
 *     for pricing — it never exposes a second pricing model.
 *   - NOTHING charges: no charge / gateway / invoice SQL is ever issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adminSettingsWriteEnabled,
  createStaff,
  deactivateStaff,
  handleAdminSettings,
  isAdminSettingsPath,
  listLocations,
  listPrograms,
  listStaff,
  updateLocation,
  updateStaff,
} from '../src/admin-settings.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const OFF = { ADMIN_SETTINGS_WRITE_ENABLED: '0' };
const ON = { ADMIN_SETTINGS_WRITE_ENABLED: '1' };

const ADMIN: Actor = {
  role: 'admin', email: 'owner@example.com', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: Math.floor(Date.now() / 1000) + 3600,
};
const STAFF: Actor = {
  role: 'staff', email: 'lead@example.com', locationIds: ['waunakee'], familyIds: [],
  memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600,
};

type Row = Record<string, any>;

const CANON_LOCATIONS: Row[] = [
  { id: 'waunakee', brand: 'lvlup', name: 'Waunakee', active: true, timezone: 'America/Chicago' },
  { id: 'eastmad', brand: 'lvlup', name: 'East Madison', active: true, timezone: 'America/Chicago' },
  { id: 'verona', brand: 'lvlup', name: 'Verona', active: true, timezone: 'America/Chicago' },
  { id: 'deforest', brand: 'lvlup', name: 'DeForest', active: true, timezone: 'America/Chicago' },
  { id: 'goninjaW', brand: 'goninja', name: 'Go Ninja Waunakee', active: true, timezone: 'America/Chicago' },
  { id: 'goninjaV', brand: 'goninja', name: 'Go Ninja Verona', active: true, timezone: 'America/Chicago' },
];

/** Any marker that would mean a charge, a gateway call, or a draft — never allowed. */
function chargeOrGatewayMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|createtransactionrequest|\bcharge\b|into invoices|into charges|into billing/i.test(s));
}

function makeMock(seed: { staff?: Row[]; grants?: Row[]; locations?: Row[]; plans?: Row[] } = {}) {
  const staff: Row[] = (seed.staff ?? []).map(r => ({ ...r }));
  const grants: Row[] = (seed.grants ?? []).map(r => ({ ...r }));
  const locations: Row[] = (seed.locations ?? CANON_LOCATIONS).map(r => ({ ...r }));
  const plans: Row[] = (seed.plans ?? []).map(r => ({ ...r }));
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');

  function staffAgg(row: Row): Row {
    const schools = grants.filter(g => g.staff_id === row.id).map(g => g.location_id);
    return {
      id: row.id, email: row.email, name: row.name ?? null, firebase_role: row.firebase_role,
      dash_role: row.dash_role, can_finance: row.can_finance, active: row.active,
      home_location_id: row.home_location_id ?? null, schools,
      access_preset: row.access_preset ?? null,
      access_revenue: row.access_revenue, access_billing: row.access_billing,
      access_payroll: row.access_payroll, access_reports: row.access_reports,
      access_pos: row.access_pos, access_events: row.access_events,
      access_messaging: row.access_messaging, access_settings: row.access_settings,
    };
  }

  const client: Sql = {
    query: async (sql: string, params: unknown[] = []) => {
      seenSql.push(sql);
      const q = sql.toLowerCase().trim();
      if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

      // --- staff reads (list + load) ---
      if (q.includes('from staff_users s')) {
        if (q.includes('where s.id = $1')) {
          const row = staff.find(s => s.id === params[0]);
          return { rows: row ? [staffAgg(row)] : [], rowCount: row ? 1 : 0 };
        }
        const rows = staff.slice()
          .sort((a, b) => (b.active === a.active ? String(a.email).localeCompare(String(b.email)) : (a.active ? -1 : 1)))
          .map(staffAgg);
        return { rows, rowCount: rows.length };
      }
      if (q.includes('insert into staff_users')) {
        const [email, name, frole, drole, fin, active, home, preset, rev, bill, pay, rep, pos, ev, msg, settings] = params as any[];
        if (staff.some(s => s.email === email)) { const e: any = new Error('dup'); e.code = '23505'; throw e; }
        const id = uuid();
        staff.push({
          id, email, name, firebase_role: frole, dash_role: drole, can_finance: fin, active, home_location_id: home,
          access_preset: preset ?? null, access_revenue: rev, access_billing: bill, access_payroll: pay,
          access_reports: rep, access_pos: pos, access_events: ev, access_messaging: msg, access_settings: settings,
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (q.includes('update staff_users')) {
        if (q.includes('set active = false')) {
          const row = staff.find(s => s.id === params[0]);
          if (row) row.active = false;
          return { rows: [], rowCount: row ? 1 : 0 };
        }
        const [id, name, frole, drole, fin, active, home, preset, rev, bill, pay, rep, pos, ev, msg, settings] = params as any[];
        const row = staff.find(s => s.id === id);
        if (row) Object.assign(row, {
          name, firebase_role: frole, dash_role: drole, can_finance: fin, active, home_location_id: home,
          access_preset: preset ?? null, access_revenue: rev, access_billing: bill, access_payroll: pay,
          access_reports: rep, access_pos: pos, access_events: ev, access_messaging: msg, access_settings: settings,
        });
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (q.includes('delete from staff_location_grants')) {
        const id = params[0];
        for (let i = grants.length - 1; i >= 0; i--) if (grants[i].staff_id === id) grants.splice(i, 1);
        return { rows: [], rowCount: 0 };
      }
      if (q.includes('insert into staff_location_grants')) {
        const [sid, loc] = params as any[];
        if (!grants.some(g => g.staff_id === sid && g.location_id === loc)) grants.push({ staff_id: sid, location_id: loc });
        return { rows: [], rowCount: 1 };
      }

      // This pretend database has no column for payments per school, as before migration 190.
      if (q.includes('from pg_attribute')) return { rows: [], rowCount: 0 };

      // --- locations ---
      if (q.includes('from locations')) {
        if (q.includes('where id = $1')) {
          const row = locations.find(l => l.id === params[0]);
          return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
        }
        const rows = locations.slice().map(l => ({ ...l }));
        return { rows, rowCount: rows.length };
      }
      if (q.includes('update locations')) {
        const [id, name, active] = params as any[];
        const row = locations.find(l => l.id === id);
        if (row) { row.name = name; row.active = active; }
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }

      // --- programs: per-program active-plan counts ---
      if (q.includes('from plans group by program')) {
        const by: Record<string, { total: number; active: number }> = {};
        plans.forEach(p => {
          by[p.program] = by[p.program] || { total: 0, active: 0 };
          by[p.program].total++;
          if (p.active !== false) by[p.program].active++;
        });
        const rows = Object.keys(by).map(program => ({ program, total: by[program].total, active: by[program].active }));
        return { rows, rowCount: rows.length };
      }

      if (q.includes('pg_advisory_xact_lock') || q.includes('insert into school_settings_history')) return { rows: [], rowCount: 0 };

      throw new Error('unexpected sql: ' + sql);
    },
    release() { /* no-op */ },
  };
  const pool = { ...client, connect: async () => client } as unknown as SqlPool;
  return { pool, staff, grants, locations, plans, seenSql };
}

// ===========================================================================
// Flag + path matcher.
// ===========================================================================

test('adminSettingsWriteEnabled is true only for the exact string "1"', () => {
  assert.equal(adminSettingsWriteEnabled(OFF), false);
  assert.equal(adminSettingsWriteEnabled(ON), true);
  assert.equal(adminSettingsWriteEnabled({ ADMIN_SETTINGS_WRITE_ENABLED: 'true' }), false);
  assert.equal(adminSettingsWriteEnabled(undefined), false);
});

test('isAdminSettingsPath matches the admin surface only', () => {
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'staff']), true);
  assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', 'staff']), true);
  assert.equal(isAdminSettingsPath('PATCH', ['v1', 'admin', 'staff', 'id']), true);
  assert.equal(isAdminSettingsPath('DELETE', ['v1', 'admin', 'staff', 'id']), true);
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'locations']), true);
  assert.equal(isAdminSettingsPath('PATCH', ['v1', 'admin', 'locations', 'waunakee']), true);
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'programs']), true);
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'bookings', 'waunakee']), true);
  assert.equal(isAdminSettingsPath('PATCH', ['v1', 'admin', 'bookings', 'waunakee']), true);
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'membership', 'verona']), true);
  assert.equal(isAdminSettingsPath('PATCH', ['v1', 'admin', 'membership', 'verona']), true);
  assert.equal(isAdminSettingsPath('GET', ['v1', 'admin', 'bookings']), false);
  assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', 'bookings', 'waunakee']), false);
  assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', 'membership', 'waunakee']), false);
  // Not matched: a write to the whole collection with no id, or a program write.
  assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', 'locations']), false);
  assert.equal(isAdminSettingsPath('POST', ['v1', 'admin', 'programs']), false);
  assert.equal(isAdminSettingsPath('GET', ['v1', 'plan-catalog', 'plans']), false);
  assert.equal(isAdminSettingsPath('GET', ['v1', 'members']), false);
});

// ===========================================================================
// Admin-only (reads + writes).
// ===========================================================================

test('every endpoint is admin-only: a staff actor is refused 403', async () => {
  const { pool, seenSql } = makeMock({ staff: [], plans: [] });
  await assert.rejects(() => listStaff(pool, STAFF), (e: any) => e instanceof CrmError && e.status === 403);
  await assert.rejects(() => listLocations(pool, STAFF), (e: any) => e instanceof CrmError && e.status === 403);
  await assert.rejects(() => listPrograms(pool, STAFF), (e: any) => e instanceof CrmError && e.status === 403);
  await assert.rejects(
    () => createStaff(pool, STAFF, { email: 'x@example.com' }, ON),
    (e: any) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => updateLocation(pool, STAFF, 'waunakee', { active: false }, ON),
    (e: any) => e instanceof CrmError && e.status === 403,
  );
  // A non-admin never reaches a write even with the flag ON.
  assert.equal(chargeOrGatewayMarkers(seenSql), false);
});

test('a null actor is unauthorized (401)', async () => {
  const { pool } = makeMock();
  await assert.rejects(() => listStaff(pool, null), (e: any) => e instanceof CrmError && e.status === 401);
});

// ===========================================================================
// Staff CRUD — field mapping + scope.
// ===========================================================================

test('createStaff maps fields, writes grants, and defaults firebase_role to staff', async () => {
  const mock = makeMock({ staff: [] });
  const res = await createStaff(mock.pool, ADMIN, {
    email: 'Lead@Example.com',
    name: 'Sample Lead',
    dashRole: 'lead',
    homeSchool: 'waunakee',
    schools: ['waunakee', 'verona'],
  }, ON);
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.staff.email, 'lead@example.com'); // lowercased
  assert.equal(body.staff.firebaseRole, 'staff'); // default, not a dashboard tier
  assert.equal(body.staff.dashRole, 'lead');
  assert.equal(body.staff.dashRoleLabel, 'School Lead');
  assert.equal(body.staff.homeSchool, 'waunakee');
  assert.deepEqual(body.staff.schools.sort(), ['verona', 'waunakee']);
  assert.equal(body.charged, false);
  // Persisted: one staff row + two grants.
  assert.equal(mock.staff.length, 1);
  assert.equal(mock.grants.filter(g => g.location_id).length, 2);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('createStaff can make an admin login explicitly (firebase_role admin)', async () => {
  const mock = makeMock({ staff: [] });
  const res = await createStaff(mock.pool, ADMIN, { email: 'boss@example.com', role: 'admin', dashRole: 'admin' }, ON);
  assert.equal((res.body as any).staff.firebaseRole, 'admin');
  assert.equal((res.body as any).staff.dashRole, 'admin');
});

test('createStaff rejects a home school outside the login’s scope', async () => {
  const mock = makeMock({ staff: [] });
  await assert.rejects(
    () => createStaff(mock.pool, ADMIN, { email: 'z@example.com', schools: ['waunakee'], homeSchool: 'verona' }, ON),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'home_out_of_scope',
  );
  assert.equal(mock.staff.length, 0);
});

test('createStaff rejects a non-canonical school in scope', async () => {
  const mock = makeMock({ staff: [] });
  await assert.rejects(
    () => createStaff(mock.pool, ADMIN, { email: 'z@example.com', schools: ['eastmadison'] }, ON),
    (e: any) => e instanceof CrmError && e.status === 400 && e.code === 'bad_location',
  );
  assert.equal(mock.staff.length, 0);
});

test('createStaff rejects a bad dashRole and a bad email', async () => {
  const mock = makeMock({ staff: [] });
  await assert.rejects(
    () => createStaff(mock.pool, ADMIN, { email: 'ok@example.com', dashRole: 'superuser' }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_dash_role',
  );
  await assert.rejects(
    () => createStaff(mock.pool, ADMIN, { email: 'not-an-email' }, ON),
    (e: any) => e instanceof CrmError && e.code === 'bad_email',
  );
});

test('updateStaff merges a patch and replaces the school scope', async () => {
  const mock = makeMock({
    staff: [{ id: '00000000-0000-4000-8000-0000000000aa', email: 'a@example.com', name: 'A', firebase_role: 'staff', dash_role: 'frontdesk', can_finance: false, active: true, home_location_id: 'waunakee' }],
    grants: [{ staff_id: '00000000-0000-4000-8000-0000000000aa', location_id: 'waunakee' }],
  });
  const res = await updateStaff(mock.pool, ADMIN, '00000000-0000-4000-8000-0000000000aa', {
    dashRole: 'ops', canFinance: true, schools: ['eastmad', 'verona'], homeSchool: 'eastmad',
  }, ON);
  assert.equal(res.status, 200);
  const s = (res.body as any).staff;
  assert.equal(s.dashRole, 'ops');
  assert.equal(s.canFinance, true);
  assert.equal(s.homeSchool, 'eastmad');
  assert.deepEqual(s.schools.sort(), ['eastmad', 'verona']);
  // The name was untouched (not in the patch).
  assert.equal(s.name, 'A');
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('deactivateStaff flips active off and keeps the record (reversible)', async () => {
  const mock = makeMock({
    staff: [{ id: '00000000-0000-4000-8000-0000000000bb', email: 'b@example.com', firebase_role: 'staff', dash_role: 'frontdesk', can_finance: false, active: true, home_location_id: null }],
  });
  const res = await deactivateStaff(mock.pool, ADMIN, '00000000-0000-4000-8000-0000000000bb', ON);
  assert.equal(res.status, 200);
  assert.equal((res.body as any).staff.active, false);
  assert.equal((res.body as any).deactivated, true);
  assert.equal(mock.staff.length, 1); // kept, not deleted
  assert.equal(mock.staff[0].active, false);
});

test('createStaff front desk is the default and a switch can override the preset', async () => {
  const mock = makeMock({ staff: [] });
  const res = await createStaff(mock.pool, ADMIN, {
    email: 'desk@example.com',
    name: 'Avery Sample',
    preset: 'front_desk',
    schools: ['verona'],
    access: { revenue: true, pos: false },
  }, ON);
  assert.equal(res.status, 201);
  const staff = (res.body as any).staff;
  assert.equal(staff.preset, 'front_desk');
  assert.equal(staff.firebaseRole, 'staff');
  assert.equal(staff.access.revenue, true);
  assert.equal(staff.access.pos, false);
  assert.equal(staff.access.billing, true);
  assert.equal(staff.access.events, true);
  assert.equal(staff.access.messaging, true);
  assert.equal(staff.access.settings, false);
  assert.equal(staff.canFinance, true);
  assert.deepEqual(staff.schools, ['verona']);
});

test('settings switch opens the staff list; a staff login without it is refused', async () => {
  const mock = makeMock({ staff: [] });
  const allowed: Actor = {
    ...STAFF,
    access: {
      revenue: false, billing: true, payroll: false, reports: false,
      pos: true, events: true, messaging: true, settings: true,
    },
  };
  const res = await listStaff(mock.pool, allowed);
  assert.equal(res.status, 200);
  assert.equal((res.body as any).writeEnabled, false);
  assert.ok((res.body as any).presets.some((row: { code: string }) => row.code === 'front_desk'));
  const blocked: Actor = {
    ...STAFF,
    access: {
      revenue: false, billing: true, payroll: false, reports: false,
      pos: true, events: true, messaging: true, settings: false,
    },
  };
  await assert.rejects(() => listStaff(mock.pool, blocked), (err: any) => err instanceof CrmError && err.status === 403);
});

test('listStaff returns the dash-role menu and is read-only', async () => {
  const mock = makeMock({
    staff: [{ id: '00000000-0000-4000-8000-0000000000cc', email: 'c@example.com', firebase_role: 'admin', dash_role: 'admin', can_finance: true, active: true, home_location_id: null }],
  });
  const res = await listStaff(mock.pool, ADMIN);
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.staff.length, 1);
  assert.equal(body.writeEnabled, false);
  assert.ok(body.dashRoles.some((r: any) => r.code === 'frontdesk' && r.label === 'Front Desk'));
});

// ===========================================================================
// Locations — canonical only.
// ===========================================================================

test('updateLocation edits name + active for a canonical school', async () => {
  const mock = makeMock();
  const res = await updateLocation(mock.pool, ADMIN, 'waunakee', { name: 'Waunakee HQ', active: false }, ON);
  assert.equal(res.status, 200);
  assert.equal((res.body as any).location.name, 'Waunakee HQ');
  assert.equal((res.body as any).location.active, false);
  assert.equal(mock.locations.find(l => l.id === 'waunakee')!.name, 'Waunakee HQ');
});

test('updateLocation refuses a non-canonical id — nothing is invented', async () => {
  const mock = makeMock();
  const before = mock.locations.length;
  await assert.rejects(
    () => updateLocation(mock.pool, ADMIN, 'eastmadison', { name: 'Sneaky' }, ON),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
  await assert.rejects(
    () => updateLocation(mock.pool, ADMIN, 'newschool', { name: 'Nope', active: true }, ON),
    (e: any) => e instanceof CrmError && e.status === 404,
  );
  assert.equal(mock.locations.length, before); // no row added
});

test('listLocations returns the canonical six, read-only', async () => {
  const mock = makeMock();
  const res = await listLocations(mock.pool, ADMIN);
  assert.equal((res.body as any).locations.length, 6);
  assert.equal((res.body as any).writeEnabled, false);
});

// ===========================================================================
// Programs — taxonomy + plan-catalog link, no second pricing model.
// ===========================================================================

test('listPrograms surfaces the taxonomy and links to the plan catalog', async () => {
  const mock = makeMock({
    plans: [
      { id: 'p1', program: 'taekwondo', active: true },
      { id: 'p2', program: 'taekwondo', active: false },
      { id: 'p3', program: 'goninja', active: true },
    ],
  });
  const res = await listPrograms(mock.pool, ADMIN);
  const body = res.body as any;
  // 3 primary + Go Ninja + Mini Tigers + ADP (code stays leadership) = 5 taxonomy rows.
  assert.ok(body.programs.some((p: any) => p.code === 'taekwondo' && p.tierable === true));
  assert.ok(body.programs.some((p: any) => p.code === 'mini_tigers' && p.tierable === false));
  const adp = body.programs.find((p: any) => p.code === 'leadership');
  assert.equal(adp.label, 'ADP');
  assert.equal(adp.tierable, true);
  const tkd = body.programs.find((p: any) => p.code === 'taekwondo');
  assert.equal(tkd.activePlans, 1);
  assert.equal(tkd.totalPlans, 2);
  // Tiers + teams are listed; pricing is deferred to the catalog.
  assert.ok(body.tiers.some((t: any) => t.code === 'adp'));
  assert.ok(body.teams.some((t: any) => t.code === 'competition'));
  assert.equal(body.managedVia, 'plan-catalog');
  assert.equal(body.catalog.plans, '/v1/plan-catalog/plans');
  // No pricing fields are exposed here — no amount/price keys on a program row.
  assert.ok(!Object.keys(tkd).some(k => /amount|price|cents/i.test(k)));
});

// ===========================================================================
// Gating — writes disabled + persist nothing when the flag is off.
// ===========================================================================

test('with the flag OFF every write is disabled (503) and persists nothing', async () => {
  const mock = makeMock({
    staff: [{ id: '00000000-0000-4000-8000-0000000000dd', email: 'd@example.com', firebase_role: 'staff', dash_role: 'lead', can_finance: false, active: true, home_location_id: 'waunakee' }],
    grants: [{ staff_id: '00000000-0000-4000-8000-0000000000dd', location_id: 'waunakee' }],
  });

  const c = await createStaff(mock.pool, ADMIN, { email: 'new@example.com', dashRole: 'ops' }, OFF);
  assert.equal(c.status, 503);
  assert.equal((c.body as any).error.code, 'admin_settings_disabled');

  const u = await updateStaff(mock.pool, ADMIN, '00000000-0000-4000-8000-0000000000dd', { dashRole: 'ops' }, OFF);
  assert.equal(u.status, 503);

  const d = await deactivateStaff(mock.pool, ADMIN, '00000000-0000-4000-8000-0000000000dd', OFF);
  assert.equal(d.status, 503);

  const l = await updateLocation(mock.pool, ADMIN, 'waunakee', { active: false }, OFF);
  assert.equal(l.status, 503);

  // Nothing changed: still one staff row, still a lead, still one grant, school intact.
  assert.equal(mock.staff.length, 1);
  assert.equal(mock.staff[0].dash_role, 'lead');
  assert.equal(mock.staff[0].active, true);
  assert.equal(mock.grants.length, 1);
  assert.equal(mock.locations.find(l => l.id === 'waunakee')!.active, true);
  // No write SQL ran at all (no insert/update/delete reached the mock).
  assert.equal(mock.seenSql.some(s => /insert into|update |delete from/i.test(s)), false);
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});

test('reads still work with the flag OFF (admin)', async () => {
  const mock = makeMock({ staff: [], plans: [] });
  assert.equal((await listStaff(mock.pool, ADMIN)).status, 200);
  assert.equal((await listLocations(mock.pool, ADMIN)).status, 200);
  assert.equal((await listPrograms(mock.pool, ADMIN)).status, 200);
});

// ===========================================================================
// Dispatcher — routes map to the right handler and stay admin-only.
// ===========================================================================

test('handleAdminSettings dispatches reads and gated writes; 401 without an actor', async () => {
  const mock = makeMock({ staff: [], plans: [] });
  const ctx = (method: string, parts: string[], body: Row = {}) => ({
    method, parts, actor: ADMIN, body, pool: mock.pool, env: OFF,
  });

  assert.equal((await handleAdminSettings(ctx('GET', ['v1', 'admin', 'staff']))).status, 200);
  assert.equal((await handleAdminSettings(ctx('GET', ['v1', 'admin', 'locations']))).status, 200);
  assert.equal((await handleAdminSettings(ctx('GET', ['v1', 'admin', 'programs']))).status, 200);
  // A write with the flag OFF comes back disabled.
  assert.equal((await handleAdminSettings(ctx('POST', ['v1', 'admin', 'staff'], { email: 'q@example.com' }))).status, 503);

  await assert.rejects(
    () => handleAdminSettings({ method: 'GET', parts: ['v1', 'admin', 'staff'], actor: null, body: {}, pool: mock.pool, env: OFF }),
    (e: any) => e instanceof CrmError && e.status === 401,
  );
  assert.equal(chargeOrGatewayMarkers(mock.seenSql), false);
});
