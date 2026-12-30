/**
 * Per-school sender identity for the six academies.
 *
 * Email defaults are placeholder mailboxes on a sending subdomain. They are not
 * secrets. A verified address in RESEND_FROM_<SCHOOL> replaces the placeholder.
 * SMS numbers are never stored here. A school sends through its brand Messaging
 * Service (LVLUP or Go Ninja), then the shared service. An empty SID means the
 * send must not go out.
 */
import { isLocationId } from './automations.ts';

export type SchoolId = 'waunakee' | 'eastmad' | 'verona' | 'deforest' | 'goninjaW' | 'goninjaV';

export type SchoolSender = {
  id: SchoolId;
  brand: 'lvlup' | 'goninja';
  name: string;
  /** Placeholder From mailbox. Replaced when the matching env var is set. */
  fromEmail: string;
  envKey: string;
};

export const SCHOOL_SENDERS: readonly SchoolSender[] = [
  { id: 'waunakee', brand: 'lvlup', name: 'LVLUP Waunakee', fromEmail: 'waunakee@mail.lvlupma.com', envKey: 'WAUNAKEE' },
  { id: 'eastmad', brand: 'lvlup', name: 'LVLUP East Madison', fromEmail: 'eastmad@mail.lvlupma.com', envKey: 'EASTMAD' },
  { id: 'verona', brand: 'lvlup', name: 'LVLUP Verona', fromEmail: 'verona@mail.lvlupma.com', envKey: 'VERONA' },
  { id: 'deforest', brand: 'lvlup', name: 'LVLUP DeForest', fromEmail: 'deforest@mail.lvlupma.com', envKey: 'DEFOREST' },
  { id: 'goninjaW', brand: 'goninja', name: 'Go Ninja Waunakee', fromEmail: 'waunakee@mail.goninjama.com', envKey: 'GONINJAW' },
  { id: 'goninjaV', brand: 'goninja', name: 'Go Ninja Verona', fromEmail: 'verona@mail.goninjama.com', envKey: 'GONINJAV' },
];

export function schoolSender(locationId: string): SchoolSender | null {
  if (!isLocationId(locationId)) return null;
  return SCHOOL_SENDERS.find(school => school.id === locationId) || null;
}

/** The number families call. The same ones as on lvlupma.com and goninja.net. */
const SCHOOL_PHONES: Record<string, string> = {
  waunakee: '(608) 850-7094', eastmad: '(608) 400-0048', verona: '(608) 497-8118', deforest: '(608) 571-1990',
  goninjaW: '(608) 602-4300', goninjaV: '(608) 602-4300',
};
export const schoolPhone = (locationId: string): string | null => SCHOOL_PHONES[locationId] || null;

/** The public pages never say to call. The four LVLUP schools share one text number, so say which school. */
export const LVLUP_TEXTS = '(608) 200-2480';
export const GONINJA_TEXTS = '(608) 200-5253';
export function textTheSchool(locationId: string | null): string {
  const school = locationId ? schoolSender(locationId) : null;
  return school ? `text ${school.brand === 'goninja' ? GONINJA_TEXTS : LVLUP_TEXTS} and say it is for ${school.name}` : 'ask your school';
}

function readEnv(env: object | undefined, key: string): string {
  if (!env) return '';
  const value = (env as Record<string, unknown>)[key];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Display From for a school. RESEND_FROM_<SCHOOL> wins (WAUNAKEE, EASTMAD,
 * VERONA, DEFOREST, GONINJAW, GONINJAV), then the brand, then the shared
 * address, then this school's own placeholder mailbox.
 */
export function emailFromForSchool(env: object | undefined, locationId: string): string {
  const school = schoolSender(locationId);
  if (!school) return '';
  const override = readEnv(env, `RESEND_FROM_${school.envKey}`);
  if (override) return override;
  const brand = school.brand === 'goninja' ? readEnv(env, 'RESEND_FROM_GONINJA') : readEnv(env, 'RESEND_FROM_LVLUP');
  if (brand) return brand;
  const shared = readEnv(env, 'RESEND_FROM');
  // One address for everybody may carry the LVLUP name. A Go Ninja family never sees that one.
  if (shared && school.brand === 'goninja') return `${school.name} <${shared.replace(/^.*<([^<>]+)>\s*$/, '$1')}>`;
  if (shared) return shared;
  return `${school.name} <${school.fromEmail}>`;
}

/**
 * Where replies to that school should land. RESEND_REPLY_TO_<SCHOOL> wins.
 * When it is unset, replies use the same address the message was sent from.
 */
export function emailReplyToForSchool(env: object | undefined, locationId: string): string {
  const school = schoolSender(locationId);
  if (!school) return '';
  const override = readEnv(env, `RESEND_REPLY_TO_${school.envKey}`);
  if (override) return override;
  return emailFromForSchool(env, locationId);
}

/**
 * A reply to this school's email lands where somebody reads it. False for the placeholder addresses
 * above, which receive no mail, and for a no-reply. Then the email gives the phone number instead.
 */
export function replyReachesSchool(env: object | undefined, locationId: string): boolean {
  // The CRM gets a copy of every reply, once incoming email is set up.
  if (inboundEmailDomain(env)) return true;
  const address = emailReplyToForSchool(env, locationId).replace(/^.*<([^<>]+)>\s*$/, '$1').trim().toLowerCase();
  const domain = address.split('@')[1] || '';
  return !!domain && !/^(no|do-?not)-?reply@/.test(address) && !SCHOOL_SENDERS.some(school => school.fromEmail.endsWith(`@${domain}`));
}

/**
 * The address families are told to write to about holds and cancelling: the one staff typed in
 * Settings, or the school's own reply address when that is set up. Never the address mail is
 * only sent from, a brand address, or a no-reply: a cancellation sent there could go unread.
 * Null when the school has none.
 */
export function familyContactEmail(env: object | undefined, locationId: string, saved?: Record<string, unknown> | null): string | null {
  const school = schoolSender(locationId);
  if (!school) return null;
  for (const value of [saved?.familyEmail, readEnv(env, `RESEND_REPLY_TO_${school.envKey}`)]) {
    const address = String(value || '').replace(/^.*<([^<>]+)>\s*$/, '$1').trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(address) && !/^(no|do-?not)-?reply@/.test(address)) return address;
  }
  return null;
}

/** The domain Resend receives replies on. Empty until incoming email is set up. */
export function inboundEmailDomain(env: object | undefined): string {
  const domain = readEnv(env, 'INBOUND_EMAIL_DOMAIN').toLowerCase();
  // Both settings are needed to file a reply, so an address is never offered without them.
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) && readEnv(env, 'RESEND_WEBHOOK_SECRET') ? domain : '';
}

/** Reply-To for a school: its own inbox, plus the CRM when incoming email is set up. */
export function emailReplyTargets(env: object | undefined, locationId: string): string[] {
  const school = schoolSender(locationId);
  const domain = inboundEmailDomain(env);
  const inbox = emailReplyToForSchool(env, locationId);
  return [inbox, school && domain ? `${school.id.toLowerCase()}@${domain}` : ''].filter(Boolean);
}

/** The four LVLUP school inboxes, and the East Madison spelling families actually write to. */
const SCHOOL_INBOX: Record<string, SchoolId> = {
  'waunakee@lvlupma.com': 'waunakee',
  'eastmadison@lvlupma.com': 'eastmad',
  'eastmad@lvlupma.com': 'eastmad',
  'verona@lvlupma.com': 'verona',
  'deforest@lvlupma.com': 'deforest',
};

export function schoolForInboundEmail(env: object | undefined, address: string): string | null {
  const clean = address.trim().toLowerCase();
  if (SCHOOL_INBOX[clean]) return SCHOOL_INBOX[clean];
  const [name, domain] = clean.split('@');
  if (!domain || domain !== inboundEmailDomain(env)) return null;
  if (name === 'eastmadison') return 'eastmad';
  return SCHOOL_SENDERS.find(school => school.id.toLowerCase() === name)?.id || null;
}

/** The brand whose Messaging Service a text came in on, or null when it is not one of ours. */
export function brandForMessagingService(env: object | undefined, sid: string): 'lvlup' | 'goninja' | null {
  if (!sid) return null;
  const brands = new Set(SCHOOL_SENDERS.filter(school => smsIdentityForSchool(env, school.id).messagingServiceSid === sid).map(school => school.brand));
  return brands.size === 1 ? [...brands][0] : null;
}

/**
 * The brand whose own number a text was sent to, for a text that does not say which Messaging Service it
 * came in on. Read from the same settings the sender uses. Null when the number is not one of ours, or
 * when both brands are set to the same number.
 */
export function brandForNumber(env: object | undefined, to: string): 'lvlup' | 'goninja' | null {
  const key = String(to || '').replace(/\D/g, '').slice(-10);
  if (key.length !== 10) return null;
  const brands = new Set(SCHOOL_SENDERS.filter(school => smsIdentityForSchool(env, school.id).from.replace(/\D/g, '').slice(-10) === key).map(school => school.brand));
  return brands.size === 1 ? [...brands][0] : null;
}

export type SmsIdentity = {
  messagingServiceSid: string;
  from: string;
};

/**
 * SMS identity for a school. The brand is chosen the same way email picks
 * RESEND_FROM_<SCHOOL>: Waunakee, East Madison, Verona, and DeForest are LVLUP
 * (`TWILIO_MESSAGING_SERVICE_LVLUP`); Go Ninja Waunakee and Go Ninja Verona are
 * Go Ninja (`TWILIO_MESSAGING_SERVICE_GONINJA`). A per-school
 * `TWILIO_MESSAGING_SERVICE_SID_<SCHOOL>` still wins, matching a school From
 * override. The shared `TWILIO_MESSAGING_SERVICE_SID` is the fallback when the
 * brand var is unset. Empty strings mean "not configured" — this module never
 * invents a number, and outbound SMS does not send a From in place of a service.
 */
export function smsIdentityForSchool(env: object | undefined, locationId: string): SmsIdentity {
  const school = schoolSender(locationId);
  if (!school) return { messagingServiceSid: '', from: '' };
  const brandService = school.brand === 'goninja'
    ? readEnv(env, 'TWILIO_MESSAGING_SERVICE_GONINJA') || readEnv(env, 'TWILIO_MESSAGING_SERVICE_SID_GONINJA')
    : readEnv(env, 'TWILIO_MESSAGING_SERVICE_LVLUP') || readEnv(env, 'TWILIO_MESSAGING_SERVICE_SID_LVLUP');
  const messagingServiceSid = readEnv(env, `TWILIO_MESSAGING_SERVICE_SID_${school.envKey}`)
    || brandService
    || readEnv(env, 'TWILIO_MESSAGING_SERVICE_SID');
  const brandFrom = school.brand === 'goninja' ? 'TWILIO_FROM_GONINJA' : 'TWILIO_FROM_LVLUP';
  const from = readEnv(env, `TWILIO_FROM_${school.envKey}`) || readEnv(env, brandFrom);
  return { messagingServiceSid, from };
}
