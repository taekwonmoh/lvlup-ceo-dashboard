/**
 * The lead pages of the staff CRM, behind /v1/leads. Each handler checks the school and the side
 * of the login itself. See lead-profile.ts for what one lead shows.
 */
import type { Actor } from './auth.ts';
import { addLeadNote, editLead, isLeadId, readLeadProfile } from './lead-profile.ts';
import type { SqlPool } from './query.ts';

type Result = { status: number; body: Record<string, unknown> };

export function isLeadPagePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'leads') return false;
  if (isLeadId(parts[2])) {
    if (parts.length === 3) return method === 'GET' || method === 'PATCH';
    return parts.length === 4 && method === 'POST' && parts[3] === 'notes';
  }
  return false;
}

export async function handleLeadPage(ctx: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool;
}): Promise<Result> {
  const { method, parts, search, actor, body, pool } = ctx;
  if (parts.length === 3 && method === 'GET') return readLeadProfile(pool, actor, parts[2], search);
  if (parts.length === 3 && method === 'PATCH') return editLead(pool, actor, parts[2], body, search);
  if (parts[3] === 'notes') return addLeadNote(pool, actor, parts[2], body, search);
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}
