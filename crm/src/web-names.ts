/**
 * Names from lvlupma.com: the chat, the parent guide, and the booking form it shows while the CRM
 * does not answer. The website's own server calls this, never a browser.
 *
 *   POST /v1/public/website/name    Authorization: Bearer <secret>
 *
 * The website keeps the secret in its Cloudflare settings. This side has only its SHA-256, in
 * web_doors, so it needs no new Worker secret. No secret on file: everybody gets 401.
 * The guide makes a lead. The chat and the booking form also make a call on Today. Sends nothing.
 */
import { createHash } from 'node:crypto';
import { phone10, resolveSchoolName } from './ads-leads.ts';
import { CrmError } from './errors.ts';
import { isFirstClassSchool } from './first-class-titles.ts';
import { lockFamily } from './first-class.ts';
import { refuseCards } from './gn-access.ts';
import { safeEqual } from './photo-sign.ts';
import { assertRateLimit, type PublicGuardEnv } from './public-guard.ts';
import { withTx, type SqlPool } from './query.ts';
import { boxes, pressSaved, readTags, REQUEST_KEY, saveWebRequest, tidyLine, type WebRequest } from './web-leads.ts';
import { webSwitch } from './web-switch.ts';

type Answer = { status: number; body: Record<string, unknown> };
type Input = { method: string; parts: string[]; body: () => Promise<Record<string, unknown>>; pool: SqlPool; env: PublicGuardEnv; authorization?: string };

export const isWebNamePath = (parts: string[]): boolean => parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'website';

const SOURCES = ['chat', 'free-guide', 'booking-backup'] as const;
const bad = (code: string, message: string) => new CrmError(400, code, message);
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/i;

export async function mayEnter(pool: SqlPool, authorization: string | undefined): Promise<boolean> {
  const secret = /^Bearer ([\x21-\x7e]{32,200})$/.exec(String(authorization || ''))?.[1];
  if (!secret) return false;
  let kept = '';
  try { kept = String((await pool.query(`select secret_sha256 from web_doors where name = 'lvlupma.com'`)).rows[0]?.secret_sha256 || ''); } catch { return false; }
  return /^[0-9a-f]{64}$/.test(kept) && safeEqual(createHash('sha256').update(secret).digest('hex'), kept);
}

/** The website checked the form already. Here a wrong phone or email is left out, and one of the two has to be there. */
export function readWebName(body: Record<string, unknown>): WebRequest {
  const { key, utm, ...typed } = body;
  if (!REQUEST_KEY.test(String(key ?? ''))) throw bad('bad_key', 'key: 16 to 64 letters, digits, - or _.');
  const source = SOURCES.find(one => one === body.source);
  if (!source) throw bad('bad_source', `source: ${SOURCES.join(', ')}.`);
  const locationId = resolveSchoolName(body.school);
  if (!locationId || !isFirstClassSchool(locationId)) throw bad('bad_school', 'school: Waunakee, East Madison, Verona or DeForest.');
  try { refuseCards(typed); } catch { throw bad('card_not_allowed', 'Card numbers are not accepted here.'); }
  const typedEmail = tidyLine(body.email, 200).toLowerCase(), digits = phone10(tidyLine(body.phone, 40));
  const email = typedEmail.length <= 160 && EMAIL.test(typedEmail) ? typedEmail : '';
  if (!email && !digits) throw bad('no_contact', 'A phone or an email is needed.');
  const about = [body.maybe === true ? 'They may be booked already. Look first' : '', tidyLine(body.program, 40), tidyLine(body.preferred, 100)].filter(Boolean).join('. ').slice(0, 160);
  return {
    key: String(key), locationId, source, about, message: tidyLine(body.message, 500), name: tidyLine(body.name, 120) || 'No name given', email,
    phone: digits && `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`, childName: tidyLine(body.childName, 80), childAge: tidyLine(body.childAge, 20),
    // Without the words the family saw there is nothing to keep, so it does not count as a yes.
    texts: body.texts === true && !!tidyLine(body.consentWords, 1000), consentWords: tidyLine(body.consentWords, 1000), attr: readTags(body), needsCall: source !== 'free-guide',
  };
}

export async function handleWebName(input: Input): Promise<Answer> {
  const { pool, env } = input;
  try {
    if (input.method !== 'POST' || input.parts.length !== 4 || input.parts[3] !== 'name') throw new CrmError(404, 'not_found', 'Not found.');
    if (!await mayEnter(pool, input.authorization)) throw new CrmError(401, 'unauthorized', 'Wrong or missing secret.');
    if (!await webSwitch(pool, 'website_names')) throw new CrmError(409, 'off', 'The switch website_names is off. Nothing was saved.');
    const ask = readWebName(boxes(await input.body()));
    await withTx(pool, async db => {
      if (await pressSaved(db, ask.key)) return;
      await lockFamily(db, ask.locationId, ask);
      for (const [ip, endpoint, limit, windowSec] of [[phone10(ask.phone), 'web-name:phone', 6, 86_400], [ask.email, 'web-name:email', 6, 86_400], [ask.source, 'web-name:source', 120, 3600]] as const) {
        await assertRateLimit(db, env, { ip, endpoint, limit, windowSec });
      }
      await saveWebRequest(db, ask);
    });
    return { status: 200, body: { ok: true } };
  } catch (err) {
    if (!(err instanceof CrmError)) throw err;
    return { status: err.status, body: { ok: false, error: { code: err.code, message: err.message } } };
  }
}
