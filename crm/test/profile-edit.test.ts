import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { signToken } from '../src/auth.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

await import('../lib/household-discounts.js');
await import('../lib/profile-edit.js');
await import('../ui/profile-edit.js');

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'profile-edit-test-secret';
const scheme = ['t', 'e', 'l', ':'].join('');
const digits = '1'.repeat(7);

type Apply = (action: string, input: Record<string, unknown>) => {
  ok: boolean;
  status: number;
  code?: string;
  message?: string;
  persisted: boolean;
  dryRun: boolean;
  enabled: boolean;
  charged: boolean;
  removed?: boolean;
  matches?: Array<{ id: string }>;
  member?: { staffNotes?: string; medicalNotes?: string; firstName?: string; age?: number | null; preferredName?: string };
  audit?: Array<{ field: string; changedByParent: boolean; from: string; to: string }>;
  history?: Array<{ changedByParent: boolean; field: string }>;
  quote?: { discountCents: number; children: Array<{ childKey: string; rank: number; name?: string; dueCents?: number; siblingLabel?: string }> };
  book?: { members: Array<{ id: string; householdId: string; unlinkedAt: string }>; households: Array<{ id: string; archivedAt: string }> };
};

const PE = (globalThis as typeof globalThis & {
  ProfileEdit: {
    apply: Apply;
    flags: () => { PROFILE_EDIT_ENABLED: boolean; MEMBER_SELF_EDIT_ENABLED: boolean };
    ageYears: (dob: string, today: string) => number;
    sampleBook: () => { members: Array<{ id: string }>; households: Array<{ id: string }> };
    MATCH_MESSAGE: string;
  };
}).ProfileEdit;

const UI = (globalThis as typeof globalThis & {
  CrmProfile: {
    screen: (ui: Record<string, unknown>) => string;
    parentScreen: (person: { id: string }, ui: Record<string, unknown>) => string;
    reset: () => void;
    handle: (act: string, el: { getAttribute: (name: string) => string }, ctx: { ui: Record<string, unknown>; render?: () => void }) => boolean;
  };
}).CrmProfile;

const lead = { name: 'Alex Sample', role: 'lead' };
const instructor = { name: 'Sam Preview', role: 'instructor' };
const parent = { name: 'Jordan Sample', role: 'parent', familyIds: ['hh_sample'] };
const when = { today: '2026-12-01', at: '2026-12-01T15:00:00.000Z' };

function flags(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
    PROFILE_EDIT_ENABLED: '0',
    MEMBER_SELF_EDIT_ENABLED: '0',
    ...extra,
  };
}

function token(role: 'admin' | 'staff' | 'guardian', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role === 'guardian' ? 'jordan.sample@example.com' : 'alex.sample@example.com',
    locationIds: ['waunakee', 'goninjaW'],
    familyIds: role === 'guardian' ? ['hh_sample'] : [],
    memberId: null,
    canFinance: false,
    ...extra,
  }, SECRET);
}

function throwingPool(): pg.Pool {
  const boom = () => { throw new Error('postgres should not be used'); };
  return { query: boom, connect: boom } as unknown as pg.Pool;
}

async function call(path: string, init: { method?: string; token?: string; body?: unknown; env?: Partial<CrmWorkerEnv> } = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: init.method || 'GET',
    headers: {
      ...(init.token ? { authorization: 'Bearer ' + init.token } : {}),
      'content-type': 'application/json',
    },
    body: init.body == null ? undefined : JSON.stringify(init.body),
  }), flags(init.env), undefined, { pool: throwingPool() });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {}, text };
}

test('flags stay off and a profile edit is a dry run', () => {
  assert.equal(PE.flags().PROFILE_EDIT_ENABLED, false);
  assert.equal(PE.flags().MEMBER_SELF_EDIT_ENABLED, false);
  assert.equal(PE.ageYears('2016-03-02', '2026-12-01'), 10);
  const saved = PE.apply('edit', {
    ...when,
    actor: lead,
    memberId: 'riley',
    patch: { preferredName: 'Rye', medicalNotes: 'Sample allergy note.' },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.persisted, false);
  assert.equal(saved.dryRun, true);
  assert.equal(saved.enabled, false);
  assert.equal(saved.charged, false);
  assert.equal(saved.member?.preferredName, 'Rye');
  assert.equal(saved.audit?.length, 2);
  assert.equal(saved.book?.members.find((row) => row.id === 'riley')?.householdId, 'hh_sample');
});

test('validation rejects a bad email, a bad date of birth, and phone text', () => {
  const email = PE.apply('edit', { ...when, actor: lead, memberId: 'riley', patch: { email: 'not-an-email' } });
  assert.equal(email.code, 'bad_email');
  const future = PE.apply('edit', { ...when, actor: lead, memberId: 'riley', patch: { dob: '2027-01-02' } });
  assert.equal(future.code, 'bad_dob');
  const fakeDay = PE.apply('edit', { ...when, actor: lead, memberId: 'riley', patch: { dob: '2016-02-31' } });
  assert.equal(fakeDay.code, 'bad_dob');
  const missing = PE.apply('edit', { ...when, actor: lead, memberId: 'riley', patch: { firstName: ' ' } });
  assert.equal(missing.code, 'required');
  const linked = PE.apply('edit', { ...when, actor: lead, memberId: 'riley', patch: { medicalNotes: 'see ' + scheme + 'sample' } });
  assert.equal(linked.ok, false);
  const numbered = PE.apply('edit', { ...when, actor: lead, memberId: 'riley', patch: { staffNotes: digits } });
  assert.equal(numbered.code, 'unsafe_text');
});

test('instructors edit contact and notes, and only a lead moves a household', () => {
  const note = PE.apply('edit', { ...when, actor: instructor, memberId: 'riley', patch: { medicalNotes: 'Instructor sample note.', staffNotes: 'Internal sample.' } });
  assert.equal(note.ok, true);
  assert.equal(note.audit?.some((row) => row.field === 'staffNotes'), true);
  const name = PE.apply('edit', { ...when, actor: instructor, memberId: 'riley', patch: { firstName: 'Riley' } });
  assert.equal(name.status, 403);
  const moved = PE.apply('move', { ...when, actor: instructor, memberId: 'remy', householdId: 'hh_sample' });
  assert.equal(moved.status, 403);
  const billing = PE.apply('billing', { ...when, actor: instructor, memberId: 'jordan', householdId: 'hh_sample' });
  assert.equal(billing.status, 403);
  const leadMove = PE.apply('move', { ...when, actor: lead, memberId: 'remy', householdId: 'hh_sample' });
  assert.equal(leadMove.ok, true);
  assert.equal(leadMove.persisted, false);
  assert.equal(leadMove.quote?.discountCents, 1390); // 10% of the $139 Movement Academy session (shared price source)
  assert.equal(leadMove.quote?.children.find((row) => row.childKey === 'avery')?.rank, 1);
  assert.equal(leadMove.quote?.children.find((row) => row.childKey === 'remy')?.rank, 2);
});

test('a 3rd LVLUP child discounts automatically at that child’s school rate', () => {
  // hh_sample has Riley (Waunakee) and Parker (East Madison) — two LVLUP kids, so no family discount yet.
  const base = PE.apply('quote', { ...when, actor: lead, householdId: 'hh_sample' });
  assert.equal(base.quote?.discountCents, 0);

  // A 3rd LVLUP child at Verona saves 50%.
  const verona = PE.apply('add-member', { ...when, actor: lead, householdId: 'hh_sample', person: { kind: 'child', firstName: 'Quinn', lastName: 'Sample', dob: '2017-05-05', locationId: 'verona' } });
  assert.equal(verona.ok, true);
  assert.equal(verona.persisted, false);
  assert.equal(verona.charged, false);
  assert.equal(verona.quote?.discountCents, 8950); // 50% of the $179 sample tuition
  const quinn = verona.quote?.children.find((row) => row.name === 'Quinn Sample');
  assert.equal(quinn?.dueCents, 8950);
  assert.match(String(quinn?.siblingLabel), /50% off/);

  // A 3rd LVLUP child at Waunakee saves 30%.
  const waunakee = PE.apply('add-member', { ...when, actor: lead, householdId: 'hh_sample', person: { kind: 'child', firstName: 'Rowan', lastName: 'Sample', dob: '2017-05-05', locationId: 'waunakee' } });
  assert.equal(waunakee.quote?.discountCents, 5370); // 30% of $179
});

test('unlink and merge archive membership and keep every person', () => {
  const sample = PE.sampleBook();
  const count = sample.members.length;
  const households = sample.households.length;
  const ask = PE.apply('unlink', { ...when, actor: lead, memberId: 'parker' });
  assert.equal(ask.code, 'needs_confirm');
  assert.equal(ask.book, undefined);
  const removed = PE.apply('unlink', { ...when, actor: lead, memberId: 'parker', confirm: true });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, false);
  assert.equal(removed.book?.members.length, count);
  assert.equal(removed.book?.members.find((row) => row.id === 'parker')?.householdId, '');
  assert.ok(removed.book?.members.find((row) => row.id === 'parker')?.unlinkedAt);
  const mergeAsk = PE.apply('merge', { ...when, actor: lead, sourceId: 'hh_preview', targetId: 'hh_sample' });
  assert.equal(mergeAsk.code, 'needs_confirm');
  const merged = PE.apply('merge', { ...when, actor: lead, sourceId: 'hh_preview', targetId: 'hh_sample', confirm: true });
  assert.equal(merged.book?.households.length, households);
  assert.ok(merged.book?.households.find((row) => row.id === 'hh_preview')?.archivedAt);
  assert.equal(merged.book?.members.length, count);
});

test('adding a family reports a possible match and can open the existing person', () => {
  const dup = PE.apply('add-family', {
    ...when,
    actor: instructor,
    parent: { firstName: 'Jordan', lastName: 'Sample', email: 'jordan.sample@example.com', locationId: 'waunakee', brand: 'LVLUP' },
    children: [{ firstName: 'Riley', lastName: 'Sample', dob: '2016-03-02', locationId: 'waunakee', brand: 'LVLUP' }],
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.message, 'possible match, open existing');
  assert.equal(dup.message, PE.MATCH_MESSAGE);
  assert.equal(dup.matches?.some((row) => row.id === 'riley'), true);
  assert.equal(dup.matches?.some((row) => row.id === 'jordan'), true);
  const created = PE.apply('add-family', {
    ...when,
    actor: lead,
    parent: { firstName: 'Nova', lastName: 'Preview', email: 'nova.preview@example.com', locationId: 'verona', brand: 'LVLUP' },
    children: [{ firstName: 'Jules', lastName: 'Preview', dob: '2019-04-04', locationId: 'verona', brand: 'LVLUP' }],
  });
  assert.equal(created.ok, true);
  assert.equal(created.persisted, false);
  assert.equal(created.book?.members.some((row) => row.id === 'jordan'), true);
});

test('a parent edits medical notes and cannot see staff notes', () => {
  const hidden = PE.apply('view', { ...when, actor: parent, memberId: 'riley', audience: 'parent' });
  assert.equal(hidden.member?.staffNotes, undefined);
  const spoof = PE.apply('view', { ...when, actor: parent, memberId: 'avery', audience: 'staff' });
  assert.equal(spoof.member?.staffNotes, undefined);
  assert.equal(JSON.stringify(spoof).includes('Cross-brand'), false);
  const staffAvery = PE.apply('view', { ...when, actor: instructor, memberId: 'avery' });
  assert.match(staffAvery.member?.staffNotes || '', /Cross-brand/);
  assert.equal(hidden.history?.some((row) => row.changedByParent), true);
  assert.equal(hidden.history?.some((row) => row.field === 'staffNotes'), false);
  const saved = PE.apply('edit', { ...when, actor: parent, memberId: 'riley', patch: { medicalNotes: 'Parent sample note.' } });
  assert.equal(saved.ok, true);
  assert.equal(saved.audit?.[0].changedByParent, true);
  assert.equal(saved.member?.staffNotes, undefined);
  const blocked = PE.apply('edit', { ...when, actor: parent, memberId: 'riley', patch: { rank: 'Black' } });
  assert.equal(blocked.status, 403);
  const other = PE.apply('edit', { ...when, actor: parent, memberId: 'remy', patch: { medicalNotes: 'Nope.' } });
  assert.equal(other.status, 404);
});

test('the profile API never touches Postgres and stays disabled', async () => {
  const health = await call('/v1/health');
  assert.equal(health.json.profileEdit, '0');
  assert.equal(health.json.memberSelfEdit, '0');
  assert.equal(health.json.charges, false);

  const coach = await call('/v1/profile/edit', {
    method: 'POST',
    token: token('staff', { platformRole: 'coach' }),
    body: { memberId: 'riley', patch: { medicalNotes: 'Coach sample note.' }, today: '2026-12-01', at: '2026-12-01T15:00:00.000Z' },
    env: { PROFILE_EDIT_ENABLED: '1' },
  });
  assert.equal(coach.status, 200);
  assert.equal(coach.json.persisted, false);
  assert.equal(coach.json.enabled, false);
  assert.equal(coach.json.dryRun, true);
  assert.equal(coach.json.charged, false);
  assert.equal(coach.json.configuredProfileEdit, true);
  assert.equal(coach.json.book, undefined);
  assert.equal(coach.json.member.medicalNotes, 'Coach sample note.');
  assert.equal(coach.text.includes(scheme), false);

  const move = await call('/v1/profile/household', {
    method: 'POST',
    token: token('staff', { platformRole: 'coach' }),
    body: { op: 'move', memberId: 'remy', householdId: 'hh_sample' },
  });
  assert.equal(move.status, 403);

  const leadEdit = await call('/v1/profile/edit', {
    method: 'POST',
    token: token('staff', { platformRole: 'school_lead' }),
    body: { memberId: 'riley', patch: { firstName: 'Rilee' }, today: '2026-12-01', at: '2026-12-01T15:00:00.000Z' },
  });
  assert.equal(leadEdit.status, 200);
  assert.equal(leadEdit.json.member.firstName, 'Rilee');
  assert.equal(leadEdit.json.persisted, false);

  const history = await call('/v1/profile/history?memberId=riley', { token: token('staff', { platformRole: 'school_lead' }) });
  assert.equal(history.status, 200);
  assert.equal(history.json.history.some((row: { changedByParent: boolean }) => row.changedByParent), true);

  const self = await call('/v1/profile/edit', {
    method: 'POST',
    token: token('guardian', { platformRole: 'family' }),
    body: { memberId: 'riley', patch: { medicalNotes: 'Family sample note.' }, today: '2026-12-01', at: '2026-12-01T18:00:00.000Z' },
  });
  assert.equal(self.status, 200);
  assert.equal(self.json.audit[0].changedByParent, true);
  assert.equal(self.json.member.staffNotes, undefined);
  assert.equal(self.text.includes('Cross-brand'), false);
  assert.equal(self.text.includes('Prefers the left side'), false);

  const avery = await call('/v1/profile/history?memberId=avery', { token: token('guardian', { platformRole: 'family' }) });
  assert.equal(avery.status, 200);
  assert.equal(avery.json.member.staffNotes, undefined);
  assert.equal(avery.text.includes('Cross-brand'), false);
});

test('preview screens show edit, household, add family, and parent self-edit', () => {
  UI.reset();
  const edit = UI.screen({ profileScreen: 'edit', profileId: 'riley', profileRole: 'lead', profileKids: 1 });
  assert.match(edit, /id="profile-editor"/);
  assert.match(edit, />Save</);
  assert.match(edit, />Cancel</);
  assert.match(edit, /Staff notes/);
  assert.match(edit, /Internal\. Never shown to members or parents\./);
  assert.match(edit, /Date of birth/);
  const household = UI.screen({ profileScreen: 'household', profileId: 'riley', profileRole: 'lead' });
  assert.match(household, /Make billing contact/);
  assert.match(household, /Household discount/);
  assert.match(household, /Can pick up/);
  assert.match(household, /Gets email/);
  const locked = UI.screen({ profileScreen: 'household', profileId: 'riley', profileRole: 'instructor' });
  assert.match(locked, /Only a lead or owner can change the billing contact, merge households, or move someone\./);
  assert.equal(locked.includes('Make billing contact'), false);
  const add = UI.screen({ profileScreen: 'add', profileRole: 'lead', profileKids: 1 });
  assert.match(add, /Add a family/);
  assert.match(add, /Child 1/);
  const parent = UI.parentScreen({ id: 'riley' }, {});
  assert.match(parent, /Family profile/);
  assert.match(parent, /Medical notes/);
  assert.match(parent, /changed by parent/);
  assert.equal(parent.includes('Staff notes'), false);
  assert.equal(parent.includes('Prefers the left side'), false);
  const parentAvery = UI.parentScreen({ id: 'avery' }, {});
  assert.equal(parentAvery.includes('Cross-brand'), false);
  assert.equal(parentAvery.includes('Staff notes'), false);
  const view = UI.screen({ profileId: 'riley', profileRole: 'lead' });
  assert.match(view, /aria-label="Family"/);
  assert.match(view, /Sample family/);
  assert.match(view, /Jordan Sample/);
  assert.match(view, /data-act="profile-open" data-id="avery"/);
  assert.match(view, /Link to a family/);
  assert.match(view, /Create a new family/);
  assert.match(view, /Remove from family/);
  const lockedView = UI.screen({ profileId: 'riley', profileRole: 'instructor' });
  assert.match(lockedView, /Only a lead or owner can link this profile to a family/);
  assert.equal(lockedView.includes('Create a new family'), false);
  const files = ['../ui/profile-edit.js', '../ui/profile-edit.css', '../preview/staff.html', '../preview/member.html']
    .map((file) => readFileSync(join(root, file), 'utf8')).join('\n');
  assert.equal(files.includes(scheme), false);
  assert.equal(/sms:/i.test(files), false);
  assert.equal(/\d{3}-\d{3}-\d{4}/.test(files), false);
});

test('profile family section can link, create, and remove in the sample book', () => {
  UI.reset();
  const ui: Record<string, unknown> = { profileId: 'riley', profileRole: 'lead', profileScreen: 'view' };
  const ctx = { ui, render() {} };
  const button = (attrs: Record<string, string>) => ({ getAttribute: (name: string) => attrs[name] || '' });
  assert.equal(UI.handle('profile-family-link', button({ 'data-household': 'hh_preview' }), ctx), true);
  const moved = UI.screen(ui);
  assert.match(moved, /Preview household/);
  assert.match(moved, /data-act="profile-open" data-id="remy"/);
  UI.reset();
  ui.profileId = 'riley';
  assert.equal(UI.handle('profile-family-create', button({}), ctx), true);
  const created = UI.screen(ui);
  assert.match(created, /Riley Sample family/);
  assert.match(created, /No other members in this family/);
  UI.reset();
  ui.profileId = 'riley';
  assert.equal(UI.handle('profile-family-remove', button({ 'data-id': 'riley' }), ctx), true);
  assert.match(UI.screen(ui), /Confirm remove/);
  assert.equal(UI.handle('profile-unlink-confirm', button({ 'data-id': 'riley' }), ctx), true);
  assert.match(UI.screen(ui), /Not in a family yet/);
  UI.reset();
});

test('the profile migration is shared and does not delete members', () => {
  const local = readFileSync(join(root, '../migrations/026_profile_editing.sql'), 'utf8');
  const dated = readFileSync(join(root, '../supabase/migrations/20261201000026_profile_editing.sql'), 'utf8');
  const copy = readFileSync(join(root, '../supabase/migrations/026_profile_editing.sql'), 'utf8');
  assert.equal(dated, local);
  assert.equal(copy, local);
  assert.match(local, /crm_feature_flags/);
  assert.match(local, /household_memberships/);
  assert.match(local, /profile_audit/);
  assert.match(local, /changed_by_parent/);
  assert.match(local, /unlinked_at/);
  assert.match(local, /household_delete_locked/);
  assert.match(local, /audit_is_append_only/);
  assert.equal(/delete\s+from\s+members/i.test(local), false);
  assert.match(local, /profile_edit', false/);
  assert.match(local, /member_self_edit', false/);
});
