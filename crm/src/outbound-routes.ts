/**
 * Staff routes for the gated outbound path.
 * GET  /v1/outbound/status
 * POST /v1/outbound/messages
 * POST /v1/outbound/flush
 *
 * Flags off: status reports 0 and a send records `disabled` with no network.
 * Responses never include a sign-in code, an API key, or a rendered body.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { isUuid, type Sql } from './query.ts';
import { dropStaleTexts } from './first-class-messages.ts';
import { resendSender } from './email-resend.ts';
import { twilioSender } from './sms-twilio.ts';
import { isValidE164 } from './sms-send.ts';
import { isValidEmail } from './email-send.ts';
import { dbOutboundLog } from './outbound-log.ts';
import type { Queryable } from './message-suppressions.ts';
import { isSuppressed } from './message-suppressions.ts';
import { planDelivery } from './parked-access.ts';
import {
  deliverOutbound,
  emailChannelEnabled,
  flushDeferred,
  outboundRestricted,
  quietWindow,
  smsChannelEnabled,
  type OutboundDeps,
  type OutboundEnv,
} from './outbound.ts';
import { paymentFailedPlan, OUTBOUND_KINDS, type OutboundKind, type TemplateFields } from './outbound-templates.ts';
import { SCHOOL_SENDERS, emailFromForSchool, smsIdentityForSchool } from './school-senders.ts';

export function isOutboundPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'outbound') return false;
  if (method === 'GET' && parts.length === 3 && parts[2] === 'status') return true;
  if (method === 'POST' && parts.length === 3 && (parts[2] === 'messages' || parts[2] === 'flush')) return true;
  return false;
}

function staff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function clockLabel(minutes: number): string {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function providers(env: OutboundEnv): OutboundDeps {
  const key = String((env as { RESEND_API_KEY?: string }).RESEND_API_KEY || '').trim();
  const sid = String((env as { TWILIO_ACCOUNT_SID?: string }).TWILIO_ACCOUNT_SID || '').trim();
  const token = String((env as { TWILIO_AUTH_TOKEN?: string }).TWILIO_AUTH_TOKEN || '').trim();
  return {
    ...(key ? { emailSender: resendSender({ apiKey: key }) } : {}),
    ...(sid && token ? { smsSender: twilioSender({ accountSid: sid, authToken: token }) } : {}),
  };
}

function statusBody(env: OutboundEnv) {
  const window = quietWindow(env);
  return {
    emailDelivery: emailChannelEnabled(env) ? '1' : '0',
    smsDelivery: smsChannelEnabled(env) ? '1' : '0',
    outboundMode: env.OUTBOUND_MODE === 'live' ? 'live' : env.OUTBOUND_MODE === 'redirect' ? 'redirect' : 'test',
    parked: env.CRM_PARKED === '1',
    restricted: outboundRestricted(env),
    quietHours: {
      start: clockLabel(window.start),
      end: clockLabel(window.end),
      timeZone: 'America/Chicago',
    },
    resendConfigured: Boolean(String((env as { RESEND_API_KEY?: string }).RESEND_API_KEY || '').trim()),
    twilioConfigured: Boolean(
      String((env as { TWILIO_ACCOUNT_SID?: string }).TWILIO_ACCOUNT_SID || '').trim()
      && String((env as { TWILIO_AUTH_TOKEN?: string }).TWILIO_AUTH_TOKEN || '').trim(),
    ),
    schools: SCHOOL_SENDERS.map(school => {
      const sms = smsIdentityForSchool(env, school.id);
      return {
        id: school.id,
        name: school.name,
        brand: school.brand,
        emailFrom: emailFromForSchool(env, school.id),
        smsReady: Boolean(sms.messagingServiceSid),
      };
    }),
    sent: false,
  };
}

function str(value: unknown, max = 200): string {
  return String(value ?? '').trim().slice(0, max);
}

function kindOf(value: unknown): OutboundKind {
  const kind = str(value, 40);
  if (!(OUTBOUND_KINDS as readonly string[]).includes(kind)) {
    throw new CrmError(400, 'bad_kind', 'Unknown message kind.');
  }
  return kind as OutboundKind;
}

export async function handleOutbound(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  env: OutboundEnv;
  pool: Queryable;
  now?: Date;
}): Promise<{ status: number; body: unknown }> {
  const who = staff(input.actor);
  const env = input.env || {};
  if (input.method === 'GET') {
    return { status: 200, body: statusBody(env) };
  }
  const log = dbOutboundLog(input.pool);
  const deps: OutboundDeps = {
    ...providers(env),
    log,
    checkSuppressed: (channel, address) => isSuppressed(input.pool, channel, address),
  };
  if (input.parts[2] === 'flush') {
    const now = input.now || new Date();
    await dropStaleTexts(input.pool as Sql, log, now);
    const counts = await flushDeferred(env, deps, now);
    return { status: 200, body: { ...counts, sent: counts.flushed > 0 } };
  }

  for (const key of Object.keys(input.body)) {
    if (/phone|sms|^tel$/i.test(key)) {
      throw new CrmError(400, 'contact_not_allowed', 'Send a recipient on the to field.');
    }
  }
  const kind = kindOf(input.body.kind);
  const channel = str(input.body.channel, 8);
  if (channel !== 'email' && channel !== 'sms') throw new CrmError(400, 'bad_channel', 'Channel must be email or sms.');
  const locationId = str(input.body.locationId, 40);
  if (!canSeeLocation(who, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const to = str(input.body.to, 160);
  if (channel === 'email' && !isValidEmail(to)) throw new CrmError(400, 'bad_recipient', 'A valid email address is required.');
  if (channel === 'sms' && !isValidE164(to)) throw new CrmError(400, 'bad_recipient', 'A valid recipient is required.');
  if (kind === 'staff_2fa' && channel === 'email' && to.toLowerCase() !== String(who.email || '').toLowerCase()) {
    throw new CrmError(403, 'forbidden', 'A sign-in code is sent only to the signed-in staff address.');
  }
  // SMS codes stay on the outbound allowlist until a staff mobile lives on the login.
  // Redirect mode may send the code to the redirect number instead.
  if (kind === 'staff_2fa' && channel === 'sms') {
    const plan = planDelivery(
      { ...env, OUTBOUND_MODE: env.OUTBOUND_MODE === 'redirect' ? 'redirect' : 'test', CRM_PARKED: '1' },
      'sms',
      to,
    );
    if (plan.action === 'drop') {
      throw new CrmError(403, 'forbidden', 'A texted sign-in code stays on the outbound allowlist.');
    }
  }
  const memberRaw = input.body.memberId == null || input.body.memberId === '' ? null : str(input.body.memberId, 80);
  if (memberRaw && !isUuid(memberRaw)) throw new CrmError(400, 'bad_member', 'memberId must be a uuid.');

  const fields: TemplateFields = {};
  const schoolName = SCHOOL_SENDERS.find(school => school.id === locationId)?.name;
  if (schoolName) fields.schoolName = schoolName;
  if (input.body.amountCents != null && input.body.amountCents !== '') {
    const amount = Number(input.body.amountCents);
    if (!Number.isFinite(amount)) throw new CrmError(400, 'bad_amount', 'Amount is not a number.');
    fields.amountCents = Math.round(amount);
  }
  if (input.body.on) fields.on = str(input.body.on, 10);
  if (input.body.invoiceNumber) fields.invoiceNumber = str(input.body.invoiceNumber, 80);
  if (input.body.className) fields.className = str(input.body.className, 120);
  if (input.body.whenLabel) fields.whenLabel = str(input.body.whenLabel, 120);
  if (kind === 'payment_failed') {
    const declinedOn = str(input.body.declinedOn || input.body.on, 10);
    const retries = Number(input.body.automaticRetries ?? 0);
    const plan = paymentFailedPlan(env, declinedOn, Number.isFinite(retries) ? retries : 0);
    fields.exhausted = plan.exhausted;
    fields.retryOn = plan.retryOn;
    fields.delayDays = plan.delayDays;
    if (!fields.on) fields.on = declinedOn;
  }
  if (kind === 'staff_2fa') {
    const code = str(input.body.code, 12).toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) throw new CrmError(400, 'bad_code', 'A sign-in code is 6 letters or digits.');
    fields.code = code;
  }

  const idempotencyKey = str(input.body.idempotencyKey, 160)
    || (kind === 'staff_2fa'
      ? `staff_2fa:${to.toLowerCase()}:${Math.floor((input.now || new Date()).getTime() / 60000)}`
      : `${kind}:${locationId}:${channel}:${str(input.body.invoiceNumber || input.body.whenLabel || to, 80)}`);

  const delivered = await deliverOutbound(env, {
    kind,
    channel,
    locationId,
    to,
    idempotencyKey,
    memberId: memberRaw,
    optedOut: input.body.optedOut === true,
    fields,
    now: input.now,
  }, deps);

  const clientError = delivered.reason === 'phone_not_accepted' || delivered.reason === 'bad_template' || delivered.reason === 'bad_sender';
  return {
    status: clientError ? 400 : delivered.status === 'failed' ? 502 : 200,
    body: {
      status: delivered.status,
      kind: delivered.kind,
      channel: delivered.channel,
      reason: delivered.reason,
      providerMessageId: delivered.providerMessageId,
      sent: delivered.sent,
      notBefore: delivered.notBefore,
    },
  };
}
