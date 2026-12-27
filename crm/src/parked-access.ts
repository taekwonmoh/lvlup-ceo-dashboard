/**
 * Parked test-copy gate. CRM_PARKED=1 limits the Worker to an allowlist.
 * Missing or any other value is not parked, so the sandbox Worker is unchanged.
 *
 * Outbound delivery uses a second list, OUTBOUND_ALLOWED_RECIPIENTS. It is not
 * the admin login list. Email and SMS both ask deliveryAllowed() before a
 * provider is called. An empty list denies every recipient while the copy is
 * parked or OUTBOUND_MODE is anything other than live.
 */
import type { Actor } from './auth.ts';

export type ParkedEnv = {
  CRM_PARKED?: string;
  CRM_PARKED_ALLOWLIST?: string;
};

export type DeliveryGuardEnv = ParkedEnv & {
  /** `live` is unrestricted when the copy is not parked. Anything else, including unset, is restricted. */
  OUTBOUND_MODE?: string;
  /** Comma-separated emails and phones. Not the admin login list. Empty denies all while restricted. */
  OUTBOUND_ALLOWED_RECIPIENTS?: string;
  OUTBOUND_REDIRECT_EMAIL?: string;
  OUTBOUND_REDIRECT_PHONE?: string;
};

export function isParked(env: ParkedEnv | null | undefined): boolean {
  return env?.CRM_PARKED === '1';
}

/** Opt-in token inside CRM_PARKED_ALLOWLIST. Default off. Not a Worker binding. */
export const PUBLIC_PARTY_PARKED_TOKEN = 'public-party';
/** Same idea for the free first class pages on lvlupma.com. */
export const PUBLIC_FIRST_CLASS_PARKED_TOKEN = 'public-first-class';

/** Comma-separated emails and phone numbers. Blank pieces are dropped. */
export function parkedAllowlist(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of String(raw || '').split(',')) {
    const value = part.trim().toLowerCase();
    if (value) out.add(value);
  }
  return out;
}

/** Staff login list. Path tokens such as public-party are not emails. */
export function parkedStaffAllowlist(raw: string | undefined): Set<string> {
  const out = parkedAllowlist(raw);
  out.delete(PUBLIC_PARTY_PARKED_TOKEN);
  out.delete(PUBLIC_FIRST_CLASS_PARKED_TOKEN);
  for (const value of [...out]) {
    if (value.startsWith('/') || value.startsWith('path:')) out.delete(value);
  }
  return out;
}

export function publicPartyParkedOpen(env: ParkedEnv | null | undefined): boolean {
  return isParked(env) && parkedAllowlist(env?.CRM_PARKED_ALLOWLIST).has(PUBLIC_PARTY_PARKED_TOKEN);
}

export function publicFirstClassParkedOpen(env: ParkedEnv | null | undefined, pathname: string): boolean {
  return (pathname === '/v1/public/first-classes' || pathname.startsWith('/v1/public/first-classes/'))
    && isParked(env) && parkedAllowlist(env?.CRM_PARKED_ALLOWLIST).has(PUBLIC_FIRST_CLASS_PARKED_TOKEN);
}

/** Public party booking, RSVP, and host paths. Staff /v1/parties routes stay closed. */
export function publicPartyPath(pathname: string): boolean {
  return pathname === '/v1/public/party-booking'
    || pathname.startsWith('/v1/public/party-booking/')
    || pathname === '/v1/public/parties'
    || pathname.startsWith('/v1/public/parties/')
    || pathname === '/v1/public/party-host'
    || pathname.startsWith('/v1/public/party-host/');
}

/**
 * Paths that answer while CRM_PARKED=1 without an allowlisted staff user.
 * Health and CORS preflight stay open. The three ads intake paths stay open
 * so Meta and Google can deliver leads; each one still checks its own secret
 * or flag and returns 404 or {disabled:true} when that gate is off.
 * Public party paths stay closed unless CRM_PARKED_ALLOWLIST contains the
 * public-party token, and the free first class paths unless it contains the
 * public-first-class token. Both are opt-in and neither is a new Worker binding.
 */
export function parkedRequestOpen(method: string, pathname: string, env?: ParkedEnv | null): boolean {
  const verb = method.toUpperCase();
  if (verb === 'OPTIONS') return true;
  if (verb === 'GET' && pathname === '/v1/health') return true;
  if ((verb === 'GET' || verb === 'POST') && pathname === '/v1/webhooks/facebook') return true;
  if (verb === 'POST' && pathname === '/v1/webhooks/google-ads') return true;
  if (verb === 'POST' && pathname === '/v1/integrations/ads/intake') return true;
  if ((verb === 'GET' || verb === 'POST') && publicPartyParkedOpen(env) && publicPartyPath(pathname)) return true;
  if ((verb === 'GET' || verb === 'POST') && publicFirstClassParkedOpen(env, pathname)) return true;
  return false;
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
 *
 * Login allowlist only. Message delivery uses deliveryAllowed() and
 * OUTBOUND_ALLOWED_RECIPIENTS, which is a different list.
 */
export function parkedDeliveryAllowed(env: ParkedEnv | null | undefined, address: string): boolean {
  if (!isParked(env)) return true;
  const target = String(address || '').trim().toLowerCase();
  return target.length > 0 && parkedAllowlist(env?.CRM_PARKED_ALLOWLIST).has(target);
}

const E164_RE = /^\+[1-9]\d{6,14}$/;
const FAMILY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when a message may leave this Worker only for OUTBOUND_ALLOWED_RECIPIENTS. */
export function deliveryRestricted(env: DeliveryGuardEnv | null | undefined): boolean {
  if (isParked(env)) return true;
  return String(env?.OUTBOUND_MODE || '').trim() !== 'live';
}

/**
 * Emails are lowercased. Phones become E.164: an already-valid number is kept,
 * a 10-digit number gains +1, and a leading-1 11-digit number gains +.
 * Anything else is empty and will not match the list.
 */
export function normalizeDeliveryAddress(raw: unknown): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('@')) return trimmed.toLowerCase();
  if (E164_RE.test(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  let candidate = '';
  if (digits.length === 10) candidate = '+1' + digits;
  else if (digits.length === 11 && digits.startsWith('1')) candidate = '+' + digits;
  return E164_RE.test(candidate) ? candidate : '';
}

/** Parsed OUTBOUND_ALLOWED_RECIPIENTS. Blank pieces and unusable phones are dropped. */
export function outboundAllowedRecipients(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of String(raw || '').split(',')) {
    const value = normalizeDeliveryAddress(part);
    if (value) out.add(value);
  }
  return out;
}

/**
 * The single delivery guard. Live and unparked: any recipient. Parked, or any
 * mode other than live: the normalized address must be on
 * OUTBOUND_ALLOWED_RECIPIENTS. An empty list denies every address.
 */
export function deliveryAllowed(env: DeliveryGuardEnv | null | undefined, address: string): boolean {
  if (!deliveryRestricted(env)) return true;
  const target = normalizeDeliveryAddress(address);
  if (!target) return false;
  const list = outboundAllowedRecipients(env?.OUTBOUND_ALLOWED_RECIPIENTS);
  if (list.size === 0) return false;
  return list.has(target);
}

/** j***@g***.com or ***-1234. Safe to store on the outbound log. */
export function maskRecipient(address: string): string {
  const raw = String(address || '').trim();
  if (!raw) return '***';
  if (raw.includes('@')) {
    const [local, domain = ''] = raw.toLowerCase().split('@');
    const dot = domain.indexOf('.');
    const host = dot === -1 ? domain : domain.slice(0, dot);
    const rest = dot === -1 ? '' : domain.slice(dot);
    return `${local.charAt(0) || '*'}***@${host.charAt(0) || '*'}***${rest}`;
  }
  const digits = raw.replace(/\D/g, '');
  const last4 = digits.slice(-4);
  return last4.length === 4 ? `***-${last4}` : '***-****';
}

export type DeliveryPlan = {
  action: 'send' | 'drop';
  reason: 'allowlist' | 'redirect_missing' | null;
  to: string;
  /** Prepended to subject and body. Empty when OUTBOUND_MODE is live. */
  prefix: string;
  originalMasked: string | null;
};

function testPrefix(mode: string, masked: string | null): string {
  if (mode === 'live') return '';
  if (mode === 'redirect' && masked) return `[TEST for ${masked}] `;
  return '[TEST] ';
}

/**
 * Decide where a message goes. Redirect rewrites every recipient to
 * OUTBOUND_REDIRECT_EMAIL or OUTBOUND_REDIRECT_PHONE. That target must itself
 * be on OUTBOUND_ALLOWED_RECIPIENTS. A missing or unlisted target is a drop.
 * Any mode other than live prefixes the message with [TEST].
 */
export function planDelivery(
  env: DeliveryGuardEnv | null | undefined,
  channel: 'email' | 'sms',
  to: string,
): DeliveryPlan {
  const mode = String(env?.OUTBOUND_MODE || '').trim();
  const original = String(to || '').trim();
  const masked = maskRecipient(original);
  if (mode === 'redirect') {
    const target = channel === 'email'
      ? String(env?.OUTBOUND_REDIRECT_EMAIL || '').trim()
      : String(env?.OUTBOUND_REDIRECT_PHONE || '').trim();
    if (!target || !deliveryAllowed(env, target)) {
      return { action: 'drop', reason: 'redirect_missing', to: original, prefix: '', originalMasked: masked };
    }
    return {
      action: 'send',
      reason: null,
      to: normalizeDeliveryAddress(target) || target.trim(),
      prefix: testPrefix('redirect', masked),
      originalMasked: masked,
    };
  }
  if (!deliveryAllowed(env, original)) {
    return { action: 'drop', reason: 'allowlist', to: original, prefix: '', originalMasked: null };
  }
  return {
    action: 'send',
    reason: null,
    to: normalizeDeliveryAddress(original) || original,
    prefix: testPrefix(mode, null),
    originalMasked: null,
  };
}

/** Add the test banner once. A second pass leaves an already-prefixed string alone. */
export function applyTestPrefix(value: string, prefix: string): string {
  if (!prefix) return value;
  if (value.startsWith('[TEST')) return value;
  return prefix + value;
}

export type ViewAsDecision =
  | { apply: false }
  | { apply: false; error: 'bad_family' }
  | { apply: true; familyId: string };

/**
 * Parked view-as-family. An allowlisted admin or staff member may pass a family
 * id. Anyone else, and any request while the copy is not parked, is unchanged.
 * A non-uuid from an eligible admin is refused so a typo is not silently ignored.
 */
export function viewAsFamilyDecision(
  env: ParkedEnv | null | undefined,
  actor: Pick<Actor, 'role' | 'email'> | null | undefined,
  raw: string | null | undefined,
): ViewAsDecision {
  if (!isParked(env)) return { apply: false };
  if (!parkedActorAllowed(actor, parkedStaffAllowlist(env?.CRM_PARKED_ALLOWLIST))) return { apply: false };
  const value = String(raw || '').trim();
  if (!value) return { apply: false };
  if (!FAMILY_ID_RE.test(value)) return { apply: false, error: 'bad_family' };
  return { apply: true, familyId: value.toLowerCase() };
}

/** Actor seen by member-portal routes while an eligible admin is viewing as a family. */
export function actorViewingAsFamily(actor: Actor, familyId: string): Actor {
  return {
    ...actor,
    role: 'guardian',
    familyIds: [familyId],
    memberId: null,
    canFinance: false,
    platformRole: 'family',
  };
}
