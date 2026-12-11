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
