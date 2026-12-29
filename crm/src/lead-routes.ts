/**
 * The lead pages of the staff CRM, behind /v1/leads. Each handler checks the school and the side
 * of the login itself. See lead-profile.ts for what one lead shows.
 */
import type { Actor } from './auth.ts';
import { addLeadNote, editLead, isLeadId, readLeadProfile } from './lead-profile.ts';
import { assertStaff } from './auth.ts';
import { CrmError } from './errors.ts';
import { leadColumns, leadSwitch } from './lead-switch.ts';
import { leadEvents, upcomingFirstClasses } from './lead-lists.ts';
import { mergeLeads, possibleDuplicates } from './lead-duplicates.ts';
import type { SqlPool } from './query.ts';

type Result = { status: number; body: Record<string, unknown> };

export function isLeadPagePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'leads') return false;
  if (isLeadId(parts[2])) {
    if (parts.length === 3) return method === 'GET' || method === 'PATCH';
    return parts.length === 4 && method === 'POST' && parts[3] === 'notes';
  }
  if (parts.length === 3 && method === 'GET') return ['options', 'events', 'first-classes', 'duplicates'].includes(parts[2]);
  if (parts.length === 3 && method === 'POST') return parts[2] === 'merge';
  return false;
}

export async function handleLeadPage(ctx: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool;
}): Promise<Result> {
  const { method, parts, search, actor, body, pool } = ctx;
  if (parts[2] === 'options') return leadOptions(pool, actor);
  if (parts[2] === 'events') return leadEvents(pool, actor, search);
  if (parts[2] === 'first-classes') return upcomingFirstClasses(pool, actor, search);
  if (parts[2] === 'duplicates') return possibleDuplicates(pool, actor, search);
  if (parts[2] === 'merge') return mergeLeads(pool, actor, body, search);
  if (parts.length === 3 && method === 'GET') return readLeadProfile(pool, actor, parts[2], search);
  if (parts.length === 3 && method === 'PATCH') return editLead(pool, actor, parts[2], body, search);
  if (parts[3] === 'notes') return addLeadNote(pool, actor, parts[2], body, search);
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}

/** GET /v1/leads/options: which of the lead switches are on, so a form asks only for what will be saved. */
async function leadOptions(pool: SqlPool, actor: Actor | null): Promise<Result> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const has = await leadColumns(pool);
  return { status: 200, body: {
    birthDate: has && await leadSwitch(pool, 'lead_birth_date'),
    edit: has && await leadSwitch(pool, 'lead_profile_edit'),
    merge: has && await leadSwitch(pool, 'lead_merge'),
  } };
}
