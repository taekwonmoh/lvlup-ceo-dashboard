/**
 * profile-edit persistence: the real write path behind the profile editor.
 *
 * The profile engine only ever validated against its sample book; this applies a
 * validated single-member `edit` to the real members row + a profile_audit trail.
 * DB-free: a recording mock pool stands in for Postgres, so every gate, scope,
 * and role rule is asserted without a database. Validation itself is the shared
 * engine (reused, not reimplemented), so the role matrix is covered here too.
 *
 * Safety properties:
 *   * A sample (non-uuid) member returns null — caller keeps the preview path.
 *   * Flag off is inert: it validates and reports changes but issues no write.
 *   * School scope (staff) and family scope (self) are enforced before any write.
 *   * Only scalar members columns persist; the rest are reported, never charged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { applyRealProfileEdit } from '../src/profile-edit-apply.ts';

const UUID = '0a1a4e57-42d4-4391-8f64-e07779d0efee';

function memberRow(over: Record<string, unknown> = {}) {
  return {
    id: UUID, family_id: 'fam-1111-1111-1111-111111111111', location_id: 'waunakee',
    first_name: 'Jules', last_name: 'Reyes', preferred_name: '', birth_date: '2015-05-01',
    gender: '', email: '', address_line1: '', address_city: '', address_region: '', address_postal: '',
    brand: 'LVLUP', program_label: 'Taekwondo', rank_label: 'White', belt_size: '', uniform_size: '',
    started_on: '2025-01-01', medical_notes: '', email_opt_in: false, sms_opt_in: false, ...over,
  };
}

/** Records every SQL statement; returns the member row for the members SELECT. */
function mockPool(row: Record<string, unknown> | null = memberRow()): SqlPool & { calls: string[] } {
  const calls: string[] = [];
  const run = async (text: string) => {
    calls.push(text);
    if (/from members where id/i.test(text)) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: (t: string) => run(t), release() {} } as unknown as Sql;
  const pool = { calls, query: (t: string) => run(t), connect: async () => client };
  return pool as unknown as SqlPool & { calls: string[] };
}

const lead: Actor = { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], canFinance: true } as unknown as Actor;
const instructor: Actor = { role: 'staff', platformRole: 'front_desk', email: 'bryan@lvlupma.com', locationIds: ['waunakee'], familyIds: [] } as unknown as Actor;
const parent: Actor = { role: 'member', email: 'jordan@example.com', locationIds: [], familyIds: ['fam-1111-1111-1111-111111111111'] } as unknown as Actor;

const envOff = {};
const envStaffOn = { PROFILE_EDIT_ENABLED: '1' };
const envSelfOn = { MEMBER_SELF_EDIT_ENABLED: '1' };

test('a sample (non-uuid) member returns null so the caller previews', async () => {
  const pool = mockPool();
  const out = await applyRealProfileEdit({ pool, actor: lead, env: envStaffOn, body: { memberId: 'riley', patch: { medicalNotes: 'x' } } });
  assert.equal(out, null);
  assert.equal(pool.calls.length, 0);
});

test('flag OFF validates and reports changes but writes nothing', async () => {
  const pool = mockPool();
  const out = await applyRealProfileEdit({ pool, actor: instructor, env: envOff, body: { memberId: UUID, patch: { medicalNotes: 'Peanut allergy', emailOptIn: true }, today: '2026-12-05' } });
  assert.equal(out!.persisted, false);
  assert.equal(out!.enabled, false);
  assert.deepEqual(out!.changedFields.sort(), ['emailOptIn', 'medicalNotes']);
  assert.ok(pool.calls.some(c => /from members/i.test(c)));        // read to validate
  assert.ok(!pool.calls.some(c => /update members/i.test(c)));     // but no write
  assert.ok(!pool.calls.some(c => /insert into profile_audit/i.test(c)));
});

test('flag ON persists the scalar columns and writes an audit row', async () => {
  const pool = mockPool();
  const out = await applyRealProfileEdit({ pool, actor: instructor, env: envStaffOn, body: { memberId: UUID, patch: { medicalNotes: 'Peanut allergy', emailOptIn: true }, today: '2026-12-05' } });
  assert.equal(out!.persisted, true);
  assert.equal(out!.enabled, true);
  assert.ok(pool.calls.some(c => /update members set/i.test(c)));
  assert.ok(pool.calls.some(c => /insert into profile_audit/i.test(c)));
});

test('staff scope: a member outside the actor schools is refused before any write', async () => {
  const pool = mockPool(memberRow({ location_id: 'verona' }));
  await assert.rejects(
    () => applyRealProfileEdit({ pool, actor: instructor, env: envStaffOn, body: { memberId: UUID, patch: { medicalNotes: 'x' } } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.ok(!pool.calls.some(c => /update members/i.test(c)));
});

test('self scope: a member outside the actor family is refused', async () => {
  const pool = mockPool(memberRow({ family_id: 'other-fam' }));
  await assert.rejects(
    () => applyRealProfileEdit({ pool, actor: parent, env: envSelfOn, body: { memberId: UUID, patch: { medicalNotes: 'x' } } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('role matrix is reused: an instructor cannot edit a lead-only field', async () => {
  const pool = mockPool();
  await assert.rejects(
    () => applyRealProfileEdit({ pool, actor: instructor, env: envStaffOn, body: { memberId: UUID, patch: { firstName: 'Nope' } } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.ok(!pool.calls.some(c => /update members/i.test(c)));
});

test('a lead may edit a name field, and it persists when the flag is on', async () => {
  const pool = mockPool();
  const out = await applyRealProfileEdit({ pool, actor: lead, env: envStaffOn, body: { memberId: UUID, patch: { firstName: 'Julian' }, today: '2026-12-05' } });
  assert.equal(out!.persisted, true);
  assert.deepEqual(out!.changedFields, ['firstName']);
  assert.ok(pool.calls.some(c => /update members set/i.test(c)));
});

test('staff note persists to member_notes (staff only), gated', async () => {
  // Gated OFF: reported, not written.
  const off = mockPool();
  const o1 = await applyRealProfileEdit({ pool: off, actor: instructor, env: envOff, body: { memberId: UUID, patch: { staffNotes: 'Prefers mornings' }, today: '2026-12-05' } });
  assert.equal(o1!.persisted, false);
  assert.ok(o1!.unpersistedFields.includes('staffNotes'));
  assert.ok(!off.calls.some(c => /insert into member_notes/i.test(c)));
  // Gated ON: a member_notes row is written and staffNotes is a changed field.
  const on = mockPool();
  const o2 = await applyRealProfileEdit({ pool: on, actor: instructor, env: envStaffOn, body: { memberId: UUID, patch: { staffNotes: 'Prefers mornings' }, today: '2026-12-05' } });
  assert.equal(o2!.persisted, true);
  assert.ok(o2!.changedFields.includes('staffNotes'));
  assert.ok(on.calls.some(c => /insert into member_notes/i.test(c)));
});

test('a parent self-edit cannot write a staff note (role matrix refuses it)', async () => {
  const on = mockPool();
  await assert.rejects(
    () => applyRealProfileEdit({ pool: on, actor: parent, env: envSelfOn, body: { memberId: UUID, patch: { staffNotes: 'secret' }, today: '2026-12-05' } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.ok(!on.calls.some(c => /insert into member_notes/i.test(c)));
});

test('emergency contacts persist to member_contacts (replace), gated', async () => {
  const body = { memberId: UUID, patch: { medicalNotes: 'ok' }, contacts: [{ name: 'Pat Guardian', relationship: 'Aunt', phone: 'sample' }], today: '2026-12-05' };
  // Gated OFF: reported, not written.
  const off = mockPool();
  const o1 = await applyRealProfileEdit({ pool: off, actor: instructor, env: envOff, body });
  assert.equal(o1!.persisted, false);
  assert.ok(o1!.unpersistedFields.includes('contacts'));
  assert.ok(!off.calls.some(c => /insert into member_contacts/i.test(c)));
  // Gated ON: delete + insert, and contacts is a changed field.
  const on = mockPool();
  const o2 = await applyRealProfileEdit({ pool: on, actor: instructor, env: envStaffOn, body });
  assert.equal(o2!.persisted, true);
  assert.ok(o2!.changedFields.includes('contacts'));
  assert.ok(on.calls.some(c => /delete from member_contacts/i.test(c)));
  assert.ok(on.calls.some(c => /insert into member_contacts/i.test(c)));
});

const TAG_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** Mock pool that also answers the tags-validation SELECT with one in-scope tag. */
function tagPool(tagLoc: string | null = null): SqlPool & { calls: string[] } {
  const calls: string[] = [];
  const run = async (text: string) => {
    calls.push(text);
    if (/from members where id/i.test(text)) return { rows: [memberRow()], rowCount: 1 };
    if (/from tags where id/i.test(text)) return { rows: [{ id: TAG_UUID, location_id: tagLoc }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: (t: string) => run(t), release() {} } as unknown as Sql;
  const pool = { calls, query: (t: string) => run(t), connect: async () => client };
  return pool as unknown as SqlPool & { calls: string[] };
}

test('photo reference persists to members.photo_storage_path (lead only), gated', async () => {
  // Gated OFF: reported, not written.
  const off = mockPool();
  const o1 = await applyRealProfileEdit({ pool: off, actor: lead, env: envOff, body: { memberId: UUID, patch: { photo: 'member-avatars/jules.jpg' }, today: '2026-12-05' } });
  assert.equal(o1!.persisted, false);
  assert.ok(o1!.unpersistedFields.includes('photo'));
  assert.ok(!off.calls.some(c => /photo_storage_path/i.test(c)));
  // Gated ON: the photo column is written and photo is a changed field.
  const on = mockPool();
  const o2 = await applyRealProfileEdit({ pool: on, actor: lead, env: envStaffOn, body: { memberId: UUID, patch: { photo: 'member-avatars/jules.jpg' }, today: '2026-12-05' } });
  assert.equal(o2!.persisted, true);
  assert.ok(o2!.changedFields.includes('photo'));
  assert.ok(on.calls.some(c => /update members set photo_storage_path/i.test(c)));
});

test('a public-URL photo is rejected (storage path only)', async () => {
  const pool = mockPool();
  await assert.rejects(
    () => applyRealProfileEdit({ pool, actor: lead, env: envStaffOn, body: { memberId: UUID, patch: { photo: 'https://evil.example/x.jpg' } } }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_photo',
  );
  assert.ok(!pool.calls.some(c => /update members set photo_storage_path/i.test(c)));
});

test('an instructor cannot set a photo (lead-only field, engine refuses)', async () => {
  const pool = mockPool();
  await assert.rejects(
    () => applyRealProfileEdit({ pool, actor: instructor, env: envStaffOn, body: { memberId: UUID, patch: { photo: 'member-avatars/x.jpg' } } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('tags replace the staff tag set in entity_tags (lead only), gated', async () => {
  // Gated OFF: reported, not written.
  const off = tagPool();
  const o1 = await applyRealProfileEdit({ pool: off, actor: lead, env: envOff, body: { memberId: UUID, patch: { tags: [TAG_UUID] }, today: '2026-12-05' } });
  assert.equal(o1!.persisted, false);
  assert.ok(o1!.unpersistedFields.includes('tags'));
  assert.ok(!off.calls.some(c => /insert into entity_tags/i.test(c)));
  // Gated ON: staff tags are replaced (delete stale + insert missing).
  const on = tagPool();
  const o2 = await applyRealProfileEdit({ pool: on, actor: lead, env: envStaffOn, body: { memberId: UUID, patch: { tags: [TAG_UUID] }, today: '2026-12-05' } });
  assert.equal(o2!.persisted, true);
  assert.ok(o2!.changedFields.includes('tags'));
  assert.ok(on.calls.some(c => /delete from entity_tags where member_id/i.test(c)));
  assert.ok(on.calls.some(c => /insert into entity_tags/i.test(c)));
});

test('an unknown or non-uuid tag is rejected before any write', async () => {
  // Non-uuid.
  const p1 = tagPool();
  await assert.rejects(
    () => applyRealProfileEdit({ pool: p1, actor: lead, env: envStaffOn, body: { memberId: UUID, patch: { tags: ['not-a-uuid'] } } }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_tag',
  );
  // A uuid the tags table does not return (unknown/archived): members-only pool answers [] for tags.
  const p2 = mockPool();
  await assert.rejects(
    () => applyRealProfileEdit({ pool: p2, actor: lead, env: envStaffOn, body: { memberId: UUID, patch: { tags: [TAG_UUID] } } }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_tag',
  );
  assert.ok(!p2.calls.some(c => /insert into entity_tags/i.test(c)));
});

test('a tag outside the actor schools is refused for non-admin staff', async () => {
  // A school_lead scoped to waunakee; the tag belongs to verona.
  const schoolLead: Actor = { role: 'staff', platformRole: 'school_lead', email: 'joey@lvlupma.com', locationIds: ['waunakee'], familyIds: [] } as unknown as Actor;
  const pool = tagPool('verona');
  await assert.rejects(
    () => applyRealProfileEdit({ pool, actor: schoolLead, env: envStaffOn, body: { memberId: UUID, patch: { tags: [TAG_UUID] } } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});
