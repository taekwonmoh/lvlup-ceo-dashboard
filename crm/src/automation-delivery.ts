/**
 * The activation seam for live automation delivery.
 *
 * `deliveryDepsFromEnv(env)` turns a Worker/process env into the
 * `AutomationDeliveryDeps` that `fireAutomation` (in `automation-run.ts`) takes. It
 * is the ONE place that binds the provider adapters (`resendSender` / `twilioSender`)
 * to the engine, so the engine itself stays provider-agnostic.
 *
 * It is deliberately NOT wired into a route yet. Turning delivery on is a two-part,
 * deliberate flip:
 *   1. Mike provisions the secrets and flips `AUTOMATION_DELIVERY_ENABLED=1`.
 *   2. A route swaps `fireDryRun(db, input)` for
 *      `fireAutomation(db, input, deliveryDepsFromEnv(env))`.
 * Until BOTH happen, every step stays a dry-run row and nothing reaches a provider —
 * a sender is only built when its secret is present, and even then the shared gate
 * (checked inside `sendEmail` / `sendSms`) is the last line of defence.
 */
import { resendSender } from './email-resend.ts';
import { twilioSender } from './sms-twilio.ts';
import type { AutomationDeliveryDeps, AutomationDeliveryEnv } from './automation-run.ts';

export type DeliveryEnv = AutomationDeliveryEnv & {
  RESEND_API_KEY?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_MESSAGING_SERVICE_SID?: string;
};

/**
 * Build the delivery deps from env. An email sender is included only when a Resend
 * key is present; an SMS sender only when the Twilio account SID + auth token are
 * present. A missing secret means that channel simply stays a dry-run — never an
 * error, never a half-configured send.
 */
export function deliveryDepsFromEnv(env: DeliveryEnv | undefined): AutomationDeliveryDeps {
  const deps: AutomationDeliveryDeps = { env };
  if (env?.RESEND_API_KEY && String(env.RESEND_API_KEY).trim()) {
    deps.emailSender = resendSender({ apiKey: String(env.RESEND_API_KEY).trim() });
  }
  if (
    env?.TWILIO_ACCOUNT_SID && String(env.TWILIO_ACCOUNT_SID).trim() &&
    env?.TWILIO_AUTH_TOKEN && String(env.TWILIO_AUTH_TOKEN).trim()
  ) {
    deps.smsSender = twilioSender({
      accountSid: String(env.TWILIO_ACCOUNT_SID).trim(),
      authToken: String(env.TWILIO_AUTH_TOKEN).trim(),
      ...(env.TWILIO_MESSAGING_SERVICE_SID ? { messagingServiceSid: String(env.TWILIO_MESSAGING_SERVICE_SID).trim() } : {}),
    });
  }
  return deps;
}
