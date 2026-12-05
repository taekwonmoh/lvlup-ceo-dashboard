/**
 * Parked test-copy gate. CRM_PARKED=1 limits the Worker to an allowlist.
 * Missing or any other value is not parked, so the sandbox Worker is unchanged.
 */
import type { Actor } from './auth.ts';

export type ParkedEnv = {
  CRM_PARKED?: string;
  CRM_PARKED_ALLOWLIST?: string;
};

export function isParked(env: ParkedEnv | null | undefined): boolean {
  return env?.CRM_PARKED === '1';
}

/** Comma-separated emails and phone numbers. Blank pieces are dropped. */
export function parkedAllowlist(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of String(raw || '').split(',')) {
    const value = part.trim().toLowerCase();
    if (value) out.add(value);
  }
  return out;
}

export function parkedRequestOpen(method: string, pathname: string): boolean {
  if (method.toUpperCase() === 'OPTIONS') return true;
  return method.toUpperCase() === 'GET' && pathname === '/v1/health';
}

/** Admin or staff whose email is on the list. Guardian, member, and everyone else are refused. */
export function parkedActorAllowed(actor: Pick<Actor, 'role' | 'email'> | null | undefined, allow: ReadonlySet<string>): boolean {
  if (!actor) return false;
  if (actor.role !== 'admin' && actor.role !== 'staff') return false;
  const email = String(actor.email || '').trim().toLowerCase();
  return email.length > 0 && allow.has(email);
}

/**
 * When the copy is parked, email and SMS may go only to an allowlisted address.
 * When it is not parked, the recipient is not restricted here.
 */
export function parkedDeliveryAllowed(env: ParkedEnv | null | undefined, address: string): boolean {
  if (!isParked(env)) return true;
  const target = String(address || '').trim().toLowerCase();
  return target.length > 0 && parkedAllowlist(env?.CRM_PARKED_ALLOWLIST).has(target);
}
