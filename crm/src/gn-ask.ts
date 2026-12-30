/**
 * "Ask Go Ninja" on goninja.net. No login.
 *
 *   GET  /v1/public/go-ninja/ask/form   { on, form, textWords }, or { on: false }
 *   POST /v1/public/go-ninja/ask        { ok: true }, or { ok: false, error: { code, message }, field }
 *
 * The answer is the same for a new family and a known one, and names nobody. It makes one lead, one
 * call on Today, and one email to the staff inbox of that location. Nothing is sent to the family.
 * The switch goninja_ask starts off. What the page sends is in docs/crm/WEB-REQUESTS.md.
 */
import { phone10 } from './ads-leads.ts';
import { deliveryDepsFromEnv, type DeliveryEnv } from './automation-delivery.ts';
import { chicagoToday, dayLabel } from './dates.ts';
import { sendEmail, type EmailSender } from './email-send.ts';
import { CrmError } from './errors.ts';
import { cleanEmail, cleanName } from './events-public.ts';
import { lockFamily } from './first-class.ts';
import { refuseCards } from './gn-access.ts';
import { isDay } from './gn-words.ts';
import { emailChannelEnabled } from './outbound.ts';
import { readPhone } from './party-book.ts';
import { PARTY_EMAIL, PARTY_PHONE, PARTY_TEXT } from './party-words.ts';
import { safeEqual, signParts } from './photo-sign.ts';
import { assertRateLimit, networkOf, type PublicGuardEnv } from './public-guard.ts';
import { withTx, type SqlPool } from './query.ts';
import { savedSettings } from './school-settings-read.ts';
import { emailFromForSchool, familyContactEmail, schoolSender } from './school-senders.ts';
import { boxes, pressSaved, readTags, REQUEST_KEY, saveWebRequest, tidyLine, type WebRequest } from './web-leads.ts';
import { webSwitch } from './web-switch.ts';

export type AskEnv = PublicGuardEnv & DeliveryEnv & { CRM_TOKEN_SECRET?: string };
type Answer = { status: number; body: Record<string, unknown> };
type Input = { method: string; parts: string[]; body: Record<string, unknown>; pool: SqlPool; env: AskEnv; origin?: string; clientIp?: string; emailSender?: EmailSender; now?: Date };

export const isGnAskPath = (parts: string[]): boolean => parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'go-ninja';

/** The words beside the box. The page shows what `form` answers, so what is saved is what was read. */
export const TEXT_WORDS = 'I agree to receive text messages from Go Ninja / LVLUP Martial Arts about classes, camps, parties, scheduling, billing and events. Message frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase.';
const REACH = `Text ${PARTY_TEXT}, call ${PARTY_PHONE}, or email ${PARTY_EMAIL}.`;
const KINDS: Record<string, string> = { camp: 'Camp', group: 'Group event', movement: 'Movement Academy', party: 'Birthday party', other: 'Go Ninja' };
const DAY = 86_400;

const SITES = new Set(['https://goninja.net', 'https://www.goninja.net', 'https://letsgoninja.com', 'https://www.letsgoninja.com']);
const localSite = (origin: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

const no = (status: number, code: string, message: string, field?: string) => new CrmError(status, code, message, field ? { field } : undefined);
const at = <T>(field: string, read: () => T): T => {
  try { return read(); } catch (err) {
    if (err instanceof CrmError) throw no(err.status, err.code, err.message, field);
    throw err;
  }
};

// --- the form stamp: the page was opened first, and not by a script a moment ago ------------------

const sign = (env: AskEnv, time: string) => signParts(String(env.CRM_TOKEN_SECRET), ['gn-ask-form', time]);
export const askStamp = (env: AskEnv, now: Date): string => `${now.getTime()}.${sign(env, String(now.getTime()))}`;
function stampOk(env: AskEnv, stamp: unknown, now: Date): boolean {
  const [time, sig, extra] = String(stamp ?? '').slice(0, 200).split('.');
  if (!/^\d{13}$/.test(time || '') || !sig || extra !== undefined || !safeEqual(sig, sign(env, time))) return false;
  const age = now.getTime() - Number(time);
  return age >= 3_000 && age <= 12 * 3_600_000;
}

// --- what was typed --------------------------------------------------------------------------------

/** A number typed in a box, or null when it is empty. */
function whole(value: unknown, least: number, most: number, field: string, message: string): number | null {
  const text = tidyLine(value, 20);
  if (!text) return null;
  const n = Number(text);
  if (!Number.isInteger(n) || n < least || n > most) throw no(400, 'bad_' + field, message, field);
  return n;
}

export function readAsk(body: Record<string, unknown>, today: string): WebRequest {
  const { key, form, utm, ...typed } = body;
  if (!REQUEST_KEY.test(String(key ?? ''))) throw no(400, 'bad_key', 'Refresh the page and send it again. Nothing was sent.');
  const locationId = String(body.locationId ?? '');
  if (locationId !== 'goninjaW' && locationId !== 'goninjaV') throw no(400, 'bad_location', 'Choose Waunakee or Verona.', 'locationId');
  try { refuseCards(typed); } catch { throw no(400, 'card_not_allowed', 'Card numbers are not accepted here. Take the card number out.'); }
  const kind = Object.hasOwn(KINDS, String(body.kind)) ? String(body.kind) : 'other';
  const group = kind === 'group';
  const name = at('name', () => cleanName(body.name, 'Your name'));
  const phone = at('phone', () => readPhone(body.phone));
  const email = at('email', () => cleanEmail(body.email));
  if (email.length > 160) throw no(400, 'bad_email', 'Add an email address.', 'email');
  const age = group ? null : whole(body.childAge, 1, 17, 'childAge', 'Type the age in years, 1 to 17.');
  const groupSize = group ? whole(body.groupSize, 1, 500, 'groupSize', 'Type how many people, 1 to 500.') : null;
  const groupOn = group && tidyLine(body.groupDate, 20) ? String(body.groupDate).trim() : null;
  if (groupOn !== null && (!isDay(groupOn) || groupOn < today || groupOn > `${Number(today.slice(0, 4)) + 3}-12-31`)) throw no(400, 'bad_groupDate', 'Choose a date that is not over.', 'groupDate');
  const message = String(typeof body.message === 'string' ? body.message : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim();
  if (message.length > 300) throw no(400, 'too_long', 'Your message can be up to 300 letters.', 'message');
  const texts = body.texts === true;
  return {
    key: String(key), locationId, source: 'goninja.net', about: [KINDS[kind], tidyLine(body.about, 120)].filter(Boolean).join(': '), message, name, email, phone,
    childAge: age === null ? '' : String(age), groupSize, groupOn, texts, consentWords: texts ? TEXT_WORDS : '', attr: readTags(body), needsCall: true,
  };
}

// --- the staff inbox -------------------------------------------------------------------------------

/** The address staff saved in Settings, or the one on the website. A failure is only written to the log: the call is on Today. */
async function tellStaff(input: Input, ask: WebRequest, requestId: string): Promise<void> {
  const { pool, env } = input;
  if (!emailChannelEnabled(env)) return;
  try {
    const sender = input.emailSender || deliveryDepsFromEnv(env).emailSender;
    if (!sender) return;
    const to = familyContactEmail(env, ask.locationId, await savedSettings(pool, ask.locationId, 'memberships')) || PARTY_EMAIL;
    const place = schoolSender(ask.locationId)!.name;
    const lines = [
      `${ask.name} wrote to ${place} on goninja.net. Please call or text back.`, '',
      `Name: ${ask.name}`, `Phone: ${ask.phone}`, `Email: ${ask.email}`, `About: ${ask.about}`,
      ask.childAge && `Child’s age: ${ask.childAge}`, ask.groupSize && `Group size: ${ask.groupSize}`, ask.groupOn && `Date: ${dayLabel(ask.groupOn)}`,
      `Texts are OK: ${ask.texts ? 'yes' : 'no'}`, '', ask.message ? `They wrote:\n${ask.message}` : 'They did not write a message.', '',
      'It is in the CRM on Today and on the Leads page. Press Called there when it is done.', 'Nothing was sent to the family.',
    ].filter(line => line === '' || line);
    await sendEmail({ ...env, AUTOMATION_DELIVERY_ENABLED: '1' }, {
      to, from: emailFromForSchool(env, ask.locationId), subject: `${place}: ${ask.name} asked about ${ask.about}`.slice(0, 180), text: lines.join('\n'), kind: 'transactional', idempotencyKey: `gn-ask:${requestId}`,
    }, { sender });
  } catch (err) {
    console.error(JSON.stringify({ event: 'gn_ask_email_failed', requestId, code: err instanceof CrmError ? err.code : 'send_error' }));
  }
}

// --- the door --------------------------------------------------------------------------------------

const busy = () => no(429, 'busy', `We are getting a lot of messages right now. Nothing was sent. ${REACH}`);

async function save(input: Input, ask: WebRequest): Promise<string | null> {
  const { env } = input;
  const caller = networkOf(input.clientIp || '') || 'unknown';
  return withTx(input.pool, async db => {
    if (await pressSaved(db, ask.key)) return null;
    // Counted one at a time, so requests sent together cannot pass the count together.
    await db.query(`select pg_advisory_xact_lock(hashtext($1))`, [`gn-ask:${caller}`]);
    await lockFamily(db, ask.locationId, ask);
    for (const [ip, endpoint, limit, windowSec] of [
      [caller, 'gn-ask:ten', 6, 600], [caller, 'gn-ask:day', 12, DAY], [phone10(ask.phone), 'gn-ask:phone', 4, DAY], [ask.email, 'gn-ask:email', 4, DAY], [ask.locationId, 'gn-ask:location', 40, 3600],
    ] as const) await assertRateLimit(db, env, { ip, endpoint, limit, windowSec });
    return (await saveWebRequest(db, ask)).id;
  });
}

async function answer(input: Input): Promise<Answer> {
  const { method, parts, pool, env } = input, body = boxes(input.body);
  const now = input.now || new Date(), origin = String(input.origin || ''), path = parts.slice(3).join('/');
  if (!((method === 'GET' && path === 'ask/form') || (method === 'POST' && path === 'ask'))) throw no(404, 'not_found', 'Not found.');
  const on = !!env.CRM_TOKEN_SECRET && await webSwitch(pool, 'goninja_ask');
  if (method === 'GET') return { status: 200, body: on ? { on, form: askStamp(env, now), textWords: TEXT_WORDS } : { on } };
  if (!SITES.has(origin) && !localSite(origin)) throw no(403, 'wrong_site', 'This form works on goninja.net only. Nothing was sent.');
  if (!on) throw no(409, 'off', `This form is not open right now. Nothing was sent. ${REACH}`);
  if (tidyLine(body.website, 10)) return { status: 200, body: { ok: true } }; // the box nobody sees
  if (!stampOk(env, body.form, now)) throw no(400, 'press_again', 'That did not go through. Nothing was sent. Press Send again.');
  const ask = readAsk(body, chicagoToday(now));
  const id = await save(input, ask);
  if (id) await tellStaff(input, ask, id);
  return { status: 200, body: { ok: true } };
}

export async function handleGnAsk(input: Input): Promise<Answer> {
  try {
    return await answer(input);
  } catch (err) {
    if (!(err instanceof CrmError)) throw err;
    const known = err.code === 'rate_limited' ? busy() : err;
    return { status: known.status, body: { ok: false, error: { code: known.code, message: known.message }, ...(known.details?.field ? { field: known.details.field } : {}) } };
  }
}
