/**
 * Desk enrollment helpers for an existing lead, and texting the handoff link.
 *
 * Search stays in lead-search.ts and never returns a phone or email.
 * This module loads those contact fields only when a staff member has already
 * picked a lead (or a member) and is sending the link, or when the family's
 * own page opens a signed handoff token.
 *
 * Trials reuse bookTrial. MEMBERS_PIPELINE_WRITE_ENABLED is not changed here. Texting reuses deliverOutbound,
 * so SMS_DELIVERY_ENABLED and OUTBOUND_MODE (including redirect) apply unchanged.
 * Nothing here charges a card.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { chicagoToday } from './dates.ts';
import { nameParts, saveEnrollmentRequest } from './enroll-household.ts';
import { introCredit, introDollars, introMaybe, introSetting } from './intro-credit.ts';
import { bookTrial, membersPipelineWriteEnabled, type MembersPipelineEnv } from './members-pipeline.ts';
import { birthDay } from './public-enroll.ts';
import { assertUuid, isUuid, type Sql, type SqlPool } from './query.ts';
import { maskRecipient, normalizeDeliveryAddress } from './parked-access.ts';
import { isValidE164, type SmsSender } from './sms-send.ts';
import { dbOutboundLog, type OutboundLog } from './outbound-log.ts';
import { isSuppressed } from './message-suppressions.ts';
import type { Queryable } from './message-suppressions.ts';
import {
  deliverOutbound,
  outboundIdempotencyKey,
  recipientKey,
  smsChannelEnabled,
  type OutboundDeps,
  type OutboundEnv,
} from './outbound.ts';
import { schoolSender, smsIdentityForSchool } from './school-senders.ts';
import { twilioSender } from './sms-twilio.ts';
import { assertNoPhoneText } from './names.ts';

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TEXT_LIMIT = 5;
const TEXT_WINDOW_MS = 60_000;

type DeskEnv = MembersPipelineEnv & OutboundEnv & {
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
};

type Claims = {
  leadId: string;
  path: 'new' | 'trial';
  school: string;
  plan: string;
  start: string;
  family: string;
  exp: number;
};

const buckets = new Map<string, number[]>();

export function resetEnrollTextRate(): void {
  buckets.clear();
}

export function assertEnrollTextRate(email: string, nowMs: number): void {
  const key = String(email || '').trim().toLowerCase();
  const recent = (buckets.get(key) || []).filter(t => t > nowMs - TEXT_WINDOW_MS);
  if (recent.length >= TEXT_LIMIT) {
    throw new CrmError(429, 'rate_limited', 'Wait a minute before texting another link.');
  }
  recent.push(nowMs);
  buckets.set(key, recent);
}

function staffActor(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function deskPath(value: unknown): 'new' | 'trial' {
  return value === 'trial' ? 'trial' : 'new';
}

function dateOrToday(value: unknown): string {
  const text = String(value ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : chicagoToday();
}

/** Short text. Go Ninja schools name Go Ninja. LVLUP schools name LVLUP Martial Arts. */
export function enrollLinkText(locationId: string, url: string): string {
  const school = schoolSender(locationId);
  const who = school && school.brand === 'goninja' ? 'Go Ninja' : 'LVLUP Martial Arts';
  return `${who}: here's your link to finish signing up: ${url}`;
}

export function assertEnrollUrl(raw: unknown): string {
  let url: URL;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    throw new CrmError(400, 'bad_link', 'That link is not an enrollment page.');
  }
  const host = url.hostname.toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1';
  if (url.protocol === 'http:' && !local) {
    throw new CrmError(400, 'bad_link', 'That link is not an enrollment page.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CrmError(400, 'bad_link', 'That link is not an enrollment page.');
  }
  const allowed = local
    || host === 'staff.lvlupma.com'
    || host.endsWith('.lvlupma.com')
    || host.endsWith('.workers.dev');
  if (!allowed || !/\/enroll\.html$/.test(url.pathname)) {
    throw new CrmError(400, 'bad_link', 'That link is not an enrollment page.');
  }
  const full = url.toString();
  if (full.length > 2000) throw new CrmError(400, 'bad_link', 'That link is too long.');
  const scheme = ['t', 'e', 'l'].join('') + ':';
  const textScheme = ['s', 'm', 's'].join('') + ':';
  if (full.toLowerCase().includes(scheme) || full.toLowerCase().includes(textScheme)) {
    throw new CrmError(400, 'bad_link', 'That link is not an enrollment page.');
  }
  return full;
}

function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

export function signEnrollToken(claims: Claims, secret: string): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

export function readEnrollToken(token: string, secret: string): Claims {
  const secretText = String(secret || '');
  if (!secretText) throw new CrmError(404, 'not_found', 'Not found.');
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new CrmError(404, 'not_found', 'Not found.');
  const expected = sign(parts[0], secretText);
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new CrmError(404, 'not_found', 'Not found.');
  let parsed: Claims;
  try {
    parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as Claims;
  } catch {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (!parsed || !isUuid(String(parsed.leadId || '')) || !Number.isFinite(parsed.exp)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (parsed.exp < Date.now()) throw new CrmError(410, 'link_expired', 'That enrollment link has expired.');
  return parsed;
}

function handoffActor(school: string): Actor {
  return {
    role: 'staff',
    email: 'enroll-link@invalid',
    locationIds: [school],
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

async function leadSchool(pool: Queryable, leadId: string): Promise<{ id: string; location_id: string; pipeline_status?: string } | null> {
  const found = await pool.query(
    `select id, location_id, pipeline_status from leads where id = $1`,
    [leadId],
  );
  const row = found.rows[0] as { id: string; location_id: string; pipeline_status?: string } | undefined;
  return row || null;
}

export async function issueEnrollLink(
  pool: Queryable,
  actor: Actor | null,
  body: Record<string, unknown>,
  secret: string,
): Promise<{ status: number; body: { token: string | null } }> {
  const who = staffActor(actor);
  const leadId = String(body.leadId || body.lead_id || '').trim();
  if (!isUuid(leadId)) throw new CrmError(400, 'bad_id', 'A lead id is required.');
  const row = await leadSchool(pool, leadId);
  if (!row || !canSeeLocation(who, String(row.location_id))) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  const school = String(body.school || row.location_id);
  if (school !== String(row.location_id) || !canSeeLocation(who, school)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (!secret) return { status: 200, body: { token: null } };
  const claims: Claims = {
    leadId,
    path: deskPath(body.path),
    school,
    plan: String(body.plan || '').slice(0, 40),
    start: dateOrToday(body.start),
    family: String(body.family || '').slice(0, 80),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  return { status: 200, body: { token: signEnrollToken(claims, secret) } };
}

function contactView(row: Record<string, unknown>, claims: Claims) {
  const child = String(row.child_name || '').trim()
    || [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  const parent = String(row.guardian_name || '').trim()
    || [row.guardian_first_name, row.guardian_last_name].filter(Boolean).join(' ').trim()
    || claims.family;
  return {
    child,
    parent,
    email: row.email == null ? '' : String(row.email),
    phone: row.phone == null ? '' : String(row.phone),
    school: claims.school,
    path: claims.path,
    plan: claims.plan,
    start: claims.start,
    family: parent || claims.family,
  };
}

export async function publicEnrollPrefill(
  pool: Queryable,
  token: string | null,
  secret: string,
): Promise<{ status: number; body: ReturnType<typeof contactView> }> {
  const claims = readEnrollToken(String(token || ''), secret);
  const found = await pool.query(
    `select id, location_id, guardian_name, guardian_first_name, guardian_last_name,
            first_name, last_name, child_name, email, phone
       from leads where id = $1`,
    [claims.leadId],
  );
  const row = found.rows[0] as Record<string, unknown> | undefined;
  if (!row || String(row.location_id) !== claims.school) throw new CrmError(404, 'not_found', 'Not found.');
  return { status: 200, body: contactView(row, claims) };
}

/** Put a lead on the trial list. A new membership goes through /v1/enroll/household, which needs a birthday and a plan. */
export async function enrollFromLead(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
): Promise<{ status: number; body: unknown }> {
  const who = staffActor(actor);
  const leadId = assertUuid(String(body.leadId || body.lead_id || ''));
  if (deskPath(body.path) !== 'trial') {
    throw new CrmError(400, 'enroll_form', 'Pick a membership and enter the student’s birthday to enroll.');
  }
  return bookTrial(pool, who, { leadId, trialOn: dateOrToday(body.trialOn ?? body.trial_on ?? body.start) }, env);
}

/**
 * The family finishing on their own phone. A trial is booked. A membership becomes a request
 * that the front desk finishes, because the page takes no payment and nobody has checked it.
 */
export async function publicEnrollComplete(
  pool: SqlPool,
  body: Record<string, unknown>,
  env: MembersPipelineEnv,
  secret: string,
): Promise<{ status: number; body: unknown }> {
  const claims = readEnrollToken(String(body.token || ''), secret);
  if (claims.path === 'trial') {
    return enrollFromLead(pool, handoffActor(claims.school), { leadId: claims.leadId, path: 'trial', trialOn: claims.start }, env);
  }
  if (!membersPipelineWriteEnabled(env)) throw new CrmError(503, 'members_pipeline_disabled', 'Please finish at the front desk.');
  const lead = await leadSchool(pool, claims.leadId);
  if (!lead || String(lead.location_id) !== claims.school) throw new CrmError(404, 'not_found', 'Not found.');
  if (lead.pipeline_status === 'converted') throw new CrmError(409, 'already_member', 'This sign-up is already finished.');
  const guardian = nameParts(body.parent);
  const child = nameParts(body.child);
  const email = String(body.email || '').trim().toLowerCase();
  if (!guardian.first || !guardian.last) throw new CrmError(400, 'bad_guardian', 'Enter your first and last name.');
  if (!child.first) throw new CrmError(400, 'bad_student', 'Enter the student’s name.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Enter a valid email.');
  await saveEnrollmentRequest(pool as unknown as Sql, {
    locationId: claims.school, planId: isUuid(claims.plan) ? claims.plan : null, term: 'monthly', leadId: claims.leadId,
    guardian: { ...guardian, email, phone: normalizeDeliveryAddress(body.phone) },
    child: { firstName: child.first, lastName: child.last || guardian.last, birthDate: birthDay(body.birthDate), age: '' },
  });
  const introWords = await introForLink(pool, { school: claims.school, plan: String(claims.plan || ''), leadId: claims.leadId, child });
  return { status: 201, body: { persisted: true, pending: true, ...(introWords ? { introWords } : {}), charged: false } };
}

/** The link names one lead, so only that lead can prove the class. What is typed on the page is never looked up. Nothing is given until staff finish it. */
async function introForLink(pool: SqlPool, input: { school: string; plan: string; leadId: string; child: { first: string; last: string } }): Promise<string> {
  const db = pool as unknown as Queryable;
  const setting = await introSetting(db, input.school);
  if (!setting.on) return '';
  const plan = isUuid(input.plan) ? (await pool.query(`select name, amount_cents from plans where id = $1`, [input.plan])).rows[0] : null;
  const answer = await introCredit(db, {
    locationId: input.school, planName: String(plan?.name || ''), amountCents: plan ? Number(plan.amount_cents) : 1, memberId: null, familyId: null, guardianEmail: '',
    child: { ...input.child, birthDate: null }, leadId: input.leadId, requestId: null, answer: null, who: 'parent', now: new Date(),
  });
  if (answer.code === 'free') return '';
  return answer.code === 'given' ? `Your intro class was today, so we will take ${introDollars(answer.creditCents)} off when we confirm it.` : introMaybe(setting.amountCents);
}

async function phoneOnLead(pool: Queryable, leadId: string, locationId: string): Promise<string> {
  const found = await pool.query(
    `select location_id, phone from leads where id = $1`,
    [leadId],
  );
  const row = found.rows[0] as { location_id?: string; phone?: string } | undefined;
  if (!row || String(row.location_id) !== locationId) throw new CrmError(404, 'not_found', 'Not found.');
  return normalizeDeliveryAddress(row.phone);
}

async function phoneOnMember(pool: Queryable, memberId: string, locationId: string): Promise<string> {
  const found = await pool.query(
    `select m.location_id, g.phone
       from members m
       join guardian_families gf on gf.family_id = m.family_id
       join guardians g on g.id = gf.guardian_id
      where m.id = $1
        and g.phone is not null
        and btrim(g.phone) <> ''
      order by case when gf.role = 'payer' then 0 else 1 end
      limit 1`,
    [memberId],
  );
  const row = found.rows[0] as { location_id?: string; phone?: string } | undefined;
  if (!row || String(row.location_id) !== locationId) throw new CrmError(404, 'not_found', 'Not found.');
  return normalizeDeliveryAddress(row.phone);
}

function providers(env: DeskEnv, override?: SmsSender): OutboundDeps {
  if (override) return { smsSender: override };
  const sid = String(env.TWILIO_ACCOUNT_SID || '').trim();
  const token = String(env.TWILIO_AUTH_TOKEN || '').trim();
  return sid && token ? { smsSender: twilioSender({ accountSid: sid, authToken: token }) } : {};
}

function maskingLog(inner: OutboundLog, masked: string): OutboundLog {
  return {
    findBlocking: (kind, channel, key) => inner.findBlocking(kind, channel, key),
    due: (nowIso) => inner.due(nowIso),
    markSent: (id, providerMessageId) => inner.markSent(id, providerMessageId),
    markFailed: (id, reason) => inner.markFailed(id, reason),
    markDropped: (id, reason) => inner.markDropped(id, reason),
    markSuppressed: (id) => inner.markSuppressed(id),
    claim: (id) => inner.claim(id),
    expire: (beforeIso) => inner.expire(beforeIso),
    async insert(entry) {
      // A deferred row keeps the recipient in its service-role payload so the
      // morning flush can still deliver. The masked column is what a log view shows.
      await inner.insert({
        ...entry,
        originalMasked: entry.originalMasked || masked,
      });
    },
  };
}

export async function textEnrollLink(
  pool: Queryable,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: DeskEnv,
  opts: { now?: Date; smsSender?: SmsSender; log?: OutboundLog } = {},
): Promise<{ status: number; body: { sent: boolean; disabled: boolean; status: string; reason: string | null } }> {
  const who = staffActor(actor);
  const locationId = String(body.locationId || body.school || '').trim();
  if (!canSeeLocation(who, locationId) || !schoolSender(locationId)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  const url = assertEnrollUrl(body.url);
  let to = normalizeDeliveryAddress(body.to);
  const leadId = String(body.leadId || '').trim();
  const memberId = String(body.memberId || '').trim();
  if (!to && leadId) {
    if (!isUuid(leadId)) throw new CrmError(400, 'bad_id', 'That lead was not found.');
    if (!canSeeLocation(who, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    to = await phoneOnLead(pool, leadId, locationId);
  } else if (!to && memberId) {
    if (!isUuid(memberId)) throw new CrmError(400, 'bad_id', 'That member was not found.');
    to = await phoneOnMember(pool, memberId, locationId);
  }
  if (leadId && isUuid(leadId) && body.to) {
    const row = await leadSchool(pool, leadId);
    if (!row || String(row.location_id) !== locationId || !canSeeLocation(who, String(row.location_id))) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
  }
  if (!to || !isValidE164(to)) {
    throw new CrmError(400, 'bad_recipient', 'Enter a mobile number.');
  }
  const now = opts.now || new Date();
  assertEnrollTextRate(who.email, now.getTime());
  const text = enrollLinkText(locationId, url);
  assertNoPhoneText(text, 'That link cannot be texted.');
  const masked = maskRecipient(to);
  const log = maskingLog(opts.log || dbOutboundLog(pool), masked);
  const deps: OutboundDeps = {
    ...providers(env, opts.smsSender),
    log,
    checkSuppressed: (channel, address) => isSuppressed(pool, channel, address),
  };
  const delivered = await deliverOutbound(env, {
    kind: 'automation',
    channel: 'sms',
    locationId,
    to,
    idempotencyKey: outboundIdempotencyKey('enroll-link', recipientKey(to), String(now.getTime())),
    memberId: memberId && isUuid(memberId) ? memberId : null,
    fields: {},
    renderedOverride: { subject: 'Enrollment link', text, textBody: text },
    now,
  }, deps);
  if (!smsIdentityForSchool(env, locationId).messagingServiceSid && delivered.reason === 'sms_sender_unset') {
    // Still a logged outcome. The response stays free of the recipient.
  }
  return {
    status: 200,
    body: {
      sent: delivered.sent,
      disabled: delivered.status === 'disabled' || !smsChannelEnabled(env),
      status: delivered.status,
      reason: delivered.reason,
    },
  };
}
