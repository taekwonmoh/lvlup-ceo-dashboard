/**
 * Public "join" landing pages — cold lead capture from the website.
 *
 * A prospect who found LVLUP / Go Ninja online opens a per-school join page
 * (joinwaunakee, joineastmadison, joinverona, …) and submits their interest. That becomes
 * a CRM lead with source 'join_page' so it enters the pipeline like any other lead and the
 * front desk follows up. No account, no booking, no payment — this only records interest.
 *
 *   POST /v1/public/join   — PUBLIC (no auth); GATED by JOIN_PAGES_ENABLED.
 *     { school, name, email?, phone?, childName?, childAge?, interest?, utm? }
 *     While off (the shipped state) it validates + echoes and writes NOTHING
 *     ({ disabled: true, persisted: false }). While on it inserts the lead.
 *
 * It is a public, unauthenticated write, so it is gated OFF by default; turning it on for
 * real needs edge abuse protection (rate limit / captcha) as a separate certified step.
 * Nothing here charges or sends. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { assertRateLimit, assertCaptcha, type PublicGuardEnv } from './public-guard.ts';

export type JoinPagesEnv = { JOIN_PAGES_ENABLED?: string };

export function joinPagesEnabled(env: JoinPagesEnv | undefined): boolean {
  return env?.JOIN_PAGES_ENABLED === '1';
}

export function isPublicJoinPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'join' && parts.length === 3;
}

export type JoinLead = {
  locationId: string; guardianName: string;
  email: string | null; phone: string | null;
  childName: string | null; childAge: string | null; interest: string | null;
};

function clean(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}
function noLink(s: string, label: string): string {
  if (/(?:tel|sms):/i.test(s)) throw new CrmError(400, 'bad_value', `${label} may not contain a contact-scheme link.`);
  return s;
}

/** Validate + normalize a public join submission. Pure — no DB. */
export function normalizeJoinLead(payload: Record<string, unknown>): JoinLead {
  if (findCardPayload(payload)) throw new CrmError(400, 'card_not_allowed', 'A join form takes no card details.');
  const locationId = clean(payload.school ?? payload.locationId ?? payload.location, 40);
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  const guardianName = noLink(clean(payload.name ?? payload.guardianName ?? payload.parentName, 120), 'Name');
  if (!guardianName) throw new CrmError(400, 'no_name', 'Please enter your name.');
  const email = clean(payload.email, 200).toLowerCase() || null;
  const phoneDigits = clean(payload.phone, 40).replace(/[^\d+]/g, '');
  const phone = phoneDigits.length >= 7 ? phoneDigits.slice(0, 20) : null;
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Please enter a valid email.');
  if (!email && !phone) throw new CrmError(400, 'no_contact', 'Please add an email or phone so we can reach you.');
  return {
    locationId, guardianName, email, phone,
    childName: noLink(clean(payload.childName ?? payload.student, 120), 'Child name') || null,
    childAge: clean(payload.childAge ?? payload.age, 20) || null,
    interest: noLink(clean(payload.interest ?? payload.program, 80), 'Interest') || null,
  };
}

function cleanUtm(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const key = clean(k, 40);
      if (/^utm_[a-z]+$/.test(key)) out[key] = clean(v, 120);
    }
  }
  return out;
}

export async function handlePublicJoin(input: {
  body: Record<string, unknown>;
  pool: Sql;
  env: JoinPagesEnv & PublicGuardEnv;
  clientIp?: string;
}): Promise<{ status: number; body: unknown }> {
  // Rate-limit + CAPTCHA this public, unauthenticated write before anything else.
  await assertRateLimit(input.pool, input.env, { ip: String(input.clientIp || ''), endpoint: 'join' });
  await assertCaptcha(input.env, String((input.body.turnstileToken ?? input.body.captchaToken) || ''), String(input.clientIp || ''));
  const lead = normalizeJoinLead(input.body);
  const enabled = joinPagesEnabled(input.env);

  const echo = {
    locationId: lead.locationId, guardianName: lead.guardianName,
    email: lead.email, phone: lead.phone, childName: lead.childName,
    childAge: lead.childAge, interest: lead.interest, source: 'join_page' as const,
  };

  if (!enabled) {
    return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, lead: echo, charged: false as const } };
  }

  let leadId = '';
  try {
    const utm = { source: 'join_page', interest: lead.interest, ...cleanUtm(input.body.utm) };
    leadId = String((await input.pool.query(
      `insert into leads (location_id, guardian_name, phone, email, child_name, child_age, source, status, pipeline_status, utm)
       values ($1,$2,$3,$4,$5,$6,'join_page','new','new',$7::jsonb) returning id`,
      [lead.locationId, lead.guardianName, lead.phone, lead.email, lead.childName, lead.childAge, JSON.stringify(utm)],
    )).rows[0].id);
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 201, body: { leadId, enabled: true as const, persisted: true as const, lead: echo, charged: false as const } };
}
