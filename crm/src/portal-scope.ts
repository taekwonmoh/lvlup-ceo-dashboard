/**
 * Tell a Members Portal call from a Staff CRM call.
 *
 * lvlupma.com/members reaches the Worker through `/api/crm-member/*`. That
 * proxy forwards the bearer token and the query string, and it does not
 * forward Origin or Referer. Staff CRM on staff.lvlupma.com calls the Worker
 * from the browser, so Origin is present. Staff pages also send `scope=staff`
 * so All Schools (`GET /v1/members` with no locationId) stays the staff roster.
 */
import type { Actor } from './auth.ts';
import { familyHouseholdActor } from './parent-identity.ts';

const STAFF_HOSTS = new Set(['staff.lvlupma.com']);
const MEMBER_HOSTS = new Set([
  'lvlupma.com',
  'www.lvlupma.com',
  'goninja.net',
  'www.goninja.net',
  'goninjama.com',
  'www.goninjama.com',
]);

export type PortalScopeInput = {
  origin?: string | null;
  referer?: string | null;
  portalHeader?: string | null;
  scope?: string | null;
};

function hostOf(value: string | null | undefined): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = raw.includes('://') ? new URL(raw) : new URL('https://' + raw);
    return url.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function hostsOf(input: PortalScopeInput): string[] {
  return [hostOf(input.origin), hostOf(input.referer)].filter(Boolean);
}

export function staffCrmRequest(input: PortalScopeInput): boolean {
  if (String(input.scope || '').trim().toLowerCase() === 'staff') return true;
  return hostsOf(input).some(host => STAFF_HOSTS.has(host));
}

export function membersPortalRequest(input: PortalScopeInput): boolean {
  if (String(input.scope || '').trim().toLowerCase() === 'family') return true;
  if (String(input.portalHeader || '').trim().toLowerCase() === 'members') return true;
  return hostsOf(input).some(host => MEMBER_HOSTS.has(host));
}

/**
 * Staff CRM keeps the school roster. A staff-parent on the Members Portal,
 * including a proxied call with no Origin, sees only their own family. The proxy sends
 * `X-CRM-Portal: members`, which wins over everything else: on the members site a staff
 * login with no family gets an empty list, never the school roster.
 */
export function familyScopedMemberList(actor: Actor, input: PortalScopeInput): boolean {
  if (actor.role === 'guardian' || actor.role === 'member') return true;
  if (String(input.portalHeader || '').trim().toLowerCase() === 'members') return true;
  if (!familyHouseholdActor(actor)) return false;
  if (staffCrmRequest(input)) return false;
  return true;
}

export function familySelfServicePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'family') return true;
  if (parts[1] !== 'me') return false;
  const head = parts[2] || '';
  return head === 'billing'
    || head === 'photos'
    || head === 'photo-consent'
    || head === 'members'
    || head === 'journey'
    || head === 'referral'
    || head === 'referral-link'
    || head === 'achievements'
    || head === 'lifelinks'
    || head === 'payment-methods'
    || head === 'split';
}

/** Family routes act as the household. Staff CRM routes keep the staff actor. */
export function actorForFamilySelfService(actor: Actor, method: string, parts: string[]): Actor {
  if (!familySelfServicePath(method, parts)) return actor;
  return familyHouseholdActor(actor) || actor;
}
