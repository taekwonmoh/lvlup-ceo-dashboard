/**
 * Profile edit API.
 *
 * Every action still runs through the sample engine for the preview (demo mode,
 * sample ids, or a flag that is off). When a real member uuid is edited and the
 * matching write flag is on, the `edit` action additionally PERSISTS the scalar
 * members columns + a profile_audit row via applyRealProfileEdit — gated, scoped
 * to the real actor, and never charging or calling an outside service. Household,
 * contact, tag, note, and photo edits stay preview-only here.
 */
import '../lib/profile-edit.js';
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { SqlPool } from './query.ts';
import { applyRealProfileEdit } from './profile-edit-apply.ts';
import { applyRealHouseholdOp } from './profile-household-apply.ts';

type ProfileEnv = {
  PROFILE_EDIT_ENABLED?: string;
  MEMBER_SELF_EDIT_ENABLED?: string;
};

type ProfileResult = {
  ok: boolean;
  status: number;
  code?: string;
  message?: string;
  book?: unknown;
  [key: string]: unknown;
};

type ProfileLib = {
  apply: (action: string, input: Record<string, unknown>) => ProfileResult;
  flags: () => { PROFILE_EDIT_ENABLED: boolean; MEMBER_SELF_EDIT_ENABLED: boolean };
};

const lib = (globalThis as typeof globalThis & { ProfileEdit: ProfileLib }).ProfileEdit;

export function profileFlags() {
  return { profileEdit: '0' as const, memberSelfEdit: '0' as const };
}

export function isProfilePath(method: string, parts: string[]) {
  if (parts[0] !== 'v1' || parts[1] !== 'profile') return false;
  if (parts[2] === 'history') return method === 'GET';
  return method === 'POST' && (parts[2] === 'edit' || parts[2] === 'household' || parts[2] === 'family');
}

function profileRole(actor: Actor) {
  if (actor.role === 'admin' || actor.platformRole === 'owner' || actor.platformRole === 'school_lead') return 'lead';
  if (actor.role === 'guardian' || actor.role === 'member' || actor.platformRole === 'family') return 'parent';
  return 'instructor';
}

function sampleName(actor: Actor, role: string) {
  const email = String(actor.email || '').toLowerCase();
  if (email === 'jordan.sample@example.com' || email === 'jordan.sample@example.test') return 'Jordan Sample';
  if (email === 'alex.sample@example.com' || email === 'alex.sample@example.test') return 'Alex Sample';
  return role === 'parent' ? 'Parent sample' : 'Staff sample';
}

function safeEmail(email: string, role: string) {
  const value = String(email || '').toLowerCase();
  if (value.endsWith('@example.com') || value.endsWith('@example.test')) return value;
  return role === 'parent' ? 'parent@example.com' : 'staff@example.com';
}

function envelope(result: ProfileResult) {
  const body: Record<string, unknown> = {};
  Object.keys(result).forEach((key) => {
    if (key === 'book' || key === 'ok') return;
    body[key] = result[key];
  });
  body.dryRun = true;
  body.persisted = false;
  body.enabled = false;
  body.charged = false;
  body.flags = lib.flags();
  body.configuredProfileEdit = false;
  body.configuredMemberSelfEdit = false;
  if (!result.ok) {
    return {
      status: result.status || 400,
      body: {
        error: { code: result.code || 'bad_profile', message: result.message || 'Check the profile fields.' },
        ...body,
      },
    };
  }
  return { status: result.status || 200, body };
}

export async function handleProfileEdit(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  env: ProfileEnv;
  pool?: SqlPool;
}) {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');

  // Real persistence path: a single-member `edit` of a real member uuid. When
  // the write flag is off this still validates and reports what would change
  // (persisted:false); when on it writes the scalar columns + audit. A sample id
  // returns null here and falls through to the preview engine below.
  if (input.parts[2] === 'edit' && input.method === 'POST' && input.pool) {
    const outcome = await applyRealProfileEdit({ pool: input.pool, actor: input.actor, env: input.env, body: input.body });
    if (outcome) {
      return {
        status: 200,
        body: {
          ok: true,
          dryRun: !outcome.persisted,
          persisted: outcome.persisted,
          enabled: outcome.enabled,
          charged: false,
          memberId: outcome.memberId,
          changedFields: outcome.changedFields,
          unpersistedFields: outcome.unpersistedFields,
          flags: lib.flags(),
          configuredProfileEdit: input.env.PROFILE_EDIT_ENABLED === '1',
          configuredMemberSelfEdit: input.env.MEMBER_SELF_EDIT_ENABLED === '1',
        },
      };
    }
  }
  const configuredProfileEdit = input.env.PROFILE_EDIT_ENABLED === '1';
  const configuredMemberSelfEdit = input.env.MEMBER_SELF_EDIT_ENABLED === '1';
  const role = profileRole(input.actor);
  const actor = {
    name: sampleName(input.actor, role),
    role,
    email: safeEmail(input.actor.email, role),
    familyIds: input.actor.familyIds || [],
  };
  const today = typeof input.body.today === 'string' ? input.body.today : '2026-12-01';
  const at = typeof input.body.at === 'string' ? input.body.at : '2026-12-01T15:00:00.000Z';
  const shared = { actor, today, at };
  const head = input.parts[2];
  const payload = {
    ...shared,
    memberId: input.body.memberId,
    householdId: input.body.householdId,
    sourceId: input.body.sourceId,
    targetId: input.body.targetId,
    confirm: input.body.confirm === true,
    person: input.body.person,
    guardian: input.body.guardian,
    canPickup: input.body.canPickup,
    getsEmail: input.body.getsEmail,
    contacts: input.body.contacts,
    patch: input.body.patch,
    parent: input.body.parent,
    children: input.body.children,
  };
  let result: ProfileResult;
  if (head === 'history') {
    result = lib.apply('history', { ...shared, memberId: input.search.get('memberId') || '' });
  } else if (head === 'edit') {
    result = lib.apply('edit', payload);
  } else if (head === 'family') {
    result = lib.apply('add-family', payload);
  } else {
    const op = String(input.body.op || 'quote');
    const allowed = ['quote', 'add-member', 'link', 'move', 'unlink', 'billing', 'adults', 'merge', 'contacts'];
    if (!allowed.includes(op)) throw new CrmError(404, 'unknown_action', 'That profile action is not available.');
    // Real persistence path for household move/merge of real (uuid) households. When the
    // write flag is off this validates and reports what would change (persisted:false);
    // when on it reassigns members.family_id + archives a merged source. Sample ids return
    // null here and fall through to the preview engine below.
    if ((op === 'move' || op === 'merge') && input.pool) {
      const outcome = await applyRealHouseholdOp({ pool: input.pool, actor: input.actor, env: input.env, op, body: input.body });
      if (outcome) {
        return {
          status: 200,
          body: {
            ok: true, op: outcome.op,
            dryRun: !outcome.persisted, persisted: outcome.persisted, enabled: outcome.enabled, charged: false,
            memberId: outcome.memberId, sourceFamilyId: outcome.sourceFamilyId, targetFamilyId: outcome.targetFamilyId,
            movedMembers: outcome.movedMembers, archivedSource: outcome.archivedSource,
            flags: lib.flags(),
            configuredProfileEdit: input.env.PROFILE_EDIT_ENABLED === '1',
            configuredMemberSelfEdit: input.env.MEMBER_SELF_EDIT_ENABLED === '1',
          },
        };
      }
    }
    result = lib.apply(op, payload);
  }
  const response = envelope(result);
  response.body.configuredProfileEdit = configuredProfileEdit;
  response.body.configuredMemberSelfEdit = configuredMemberSelfEdit;
  response.body.enabled = false;
  response.body.persisted = false;
  return response;
}
