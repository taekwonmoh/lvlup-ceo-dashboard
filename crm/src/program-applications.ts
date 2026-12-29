/**
 * ADP and Tiger Leaders forms from lvlupma.com. The website's own server calls this, never a browser.
 *
 *   POST /v1/public/website/program-application    Authorization: Bearer <secret>
 *   GET  /v1/public/website/adp-items              no secret. What the two free items are worth today.
 *
 * The secret is the one the website names door uses (web-names.ts): this side has only its SHA-256 in
 * web_doors, so there is no new Worker secret. Off until crm_feature_flags.adp_auto_orders and
 * shop_discounts are both on.
 *
 * The door saves the form and makes two waiting items, a uniform and a Dragon combat weapon. It puts
 * nothing on Orders, charges nothing, moves no stock and sends nothing. It keeps the key, the program,
 * the school, the name part of the applicant box, the email, the size, the name for the back and the
 * weapon size. An age, a birth date, a phone number, a rank and the pay note are never saved.
 *
 * Every form it takes gets the same answer, { ok: true, taken: true }, whoever the family is, so the
 * answer never says who is a member.
 *
 * Tiger Leaders is not offered at DeForest. The door still takes such a form with the same answer: a
 * refusal here would only send the website back to its old Inventory rows, and the school a parent
 * ticks is not always the student's school. The form is refused where it counts: nothing is ever
 * approved or ordered for it (adp-orders.ts, by the student's home school), and the staff card says
 * why. The public read carries the sentence for families, so the page can say it before a form is sent.
 */
import { createHash } from 'node:crypto';
import { adpOff, adpOn, ADP_SYSTEM, priceUniform, readSettings, sameAnswers, TIGER_LEADERS_NOT_AT, uniformSizes, weaponItems, WORDS } from './adp-orders.ts';
import { LVLUP_SCHOOLS } from './class-access.ts';
import { CrmError } from './errors.ts';
import { refuseCards } from './gn-access.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { assertRateLimit, type PublicGuardEnv } from './public-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { readPrices } from './shop-custom.ts';
import { mayEnter } from './web-names.ts';
import { boxes, REQUEST_KEY, tidyLine } from './web-leads.ts';

type Answer = { status: number; body: Record<string, unknown> };
type Db = Pick<Sql, 'query'>;
type Input = {
  method: string; parts: string[]; body: () => Promise<Record<string, unknown>>; pool: SqlPool; env: PublicGuardEnv;
  authorization?: string; clientIp?: string;
};

/** The two paths of this file. Everything else under /v1/public/website stays with web-names.ts. */
export function isAdpPublicPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'public' || parts[2] !== 'website' || parts.length !== 4) return false;
  return (method === 'POST' && parts[3] === 'program-application') || (method === 'GET' && parts[3] === 'adp-items');
}

const TAKEN: Answer['body'] = { ok: true, taken: true };
const bad = (code: string, message: string) => new CrmError(400, code, message);
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/i;

export type Form = {
  key: string; program: 'adp' | 'tiger-leaders'; school: string | null; applicantName: string; email: string;
  size: string; nameOnUniform: string; weaponSize: 'youth' | 'adult' | null;
};

/**
 * The form, from its shape alone. Nothing here asks the database, so a refusal never says anything
 * about a family. Any field that is not read here is dropped.
 */
export function readForm(body: Record<string, unknown>): Form {
  const { key, ...typed } = body;
  if (typeof key !== 'string' || !REQUEST_KEY.test(key)) throw bad('bad_key', 'key: 16 to 64 letters, digits, - or _.');
  const program = body.program === 'adp' || body.program === 'tiger-leaders' ? body.program : null;
  if (!program) throw bad('bad_program', 'program: adp or tiger-leaders.');
  const school = body.school == null ? '' : body.school;
  if (typeof school !== 'string' || (school !== '' && !(LVLUP_SCHOOLS as readonly string[]).includes(school))) throw bad('bad_school', 'school: waunakee, eastmad, verona, deforest, or empty.');
  // The key is a made number and is checked by its own shape. One with no letter in it could be a typed number, so it is read too.
  try { refuseCards(/[A-Za-z]/.test(key) ? typed : body); } catch { throw bad('card_not_allowed', 'Card numbers are not accepted here.'); }
  // Only the name part of the box: the text before the first comma or digit.
  const applicantName = tidyLine(tidyLine(body.applicant, 400).split(/[,0-9]/)[0], 80);
  if (!applicantName) throw bad('bad_name', 'applicant: the name of the student.');
  const email = tidyLine(body.email, 200).toLowerCase();
  if (email.length > 120 || !EMAIL.test(email)) throw bad('bad_email', 'email: one address of at most 120 letters.');
  return {
    key, program, school: school || null, applicantName, email, size: tidyLine(body.size, 8), nameOnUniform: tidyLine(body.nameOnUniform, 60),
    weaponSize: body.weaponSize === 'youth' || body.weaponSize === 'adult' ? body.weaponSize : null,
  };
}

/** Lower case, accents and punctuation off, one space between words. */
export function nameLetters(raw: unknown): string {
  return String(raw ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’‘`.]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The student's first name and last name are both whole words in the applicant name. */
export function nameFits(applicantName: string, first: unknown, last: unknown): boolean {
  const all = ` ${nameLetters(applicantName)} `;
  const one = nameLetters(first), two = nameLetters(last);
  return !!one && !!two && all.includes(` ${one} `) && all.includes(` ${two} `);
}

export type FamilyStudent = { id: string; first: string; last: string; name: string; locationId: string };

/**
 * The current students at the four LVLUP schools whose family has this email: a parent's email, a
 * parent's second email, or a student's own. The family is found the way the family sign-in finds it,
 * so "either email" stays one rule. Go Ninja students are never offered.
 */
export async function familyStudents(db: Db, email: string): Promise<FamilyStudent[]> {
  const found = await lookupParentByEmail(db as Sql, email);
  if (!found?.familyIds.length) return [];
  const rows = (await db.query(
    `select m.id::text as id, m.first_name, m.last_name, m.location_id
       from members m
      where m.family_id = any($1::uuid[]) and m.location_id = any($2::text[]) and m.status::text in ('trial', 'active', 'hold')
      order by m.last_name, m.first_name, m.id`, [found.familyIds, [...LVLUP_SCHOOLS]])).rows;
  return rows.map(row => ({
    id: String(row.id), first: String(row.first_name || ''), last: String(row.last_name || ''),
    name: `${row.first_name || ''} ${row.last_name || ''}`.trim(), locationId: String(row.location_id),
  }));
}

/** Exactly one student of the family has this name: that one. None or several: null, and staff pick. */
export async function matchStudent(db: Db, email: string, applicantName: string): Promise<FamilyStudent | null> {
  const fits = (await familyStudents(db, email)).filter(student => nameFits(applicantName, student.first, student.last));
  return fits.length === 1 ? fits[0] : null;
}

const lock = (db: Db, what: string) => db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [what]);

/** Save one form. Safe to send again: the same key changes nothing. */
async function takeForm(pool: SqlPool, env: PublicGuardEnv, form: Form): Promise<void> {
  await withTx(pool, async (db) => {
    // Two forms for one family never run side by side.
    await lock(db, `adp-form:${form.email}`);
    if ((await db.query(`select 1 from program_applications where request_key = $1`, [form.key])).rowCount) return;
    const mailKey = createHash('sha256').update(form.email).digest('hex');
    for (const [ip, endpoint, limit, windowSec] of [[mailKey, 'adp-form:email', 6, 86_400], ['door', 'adp-form:door', 120, 3600]] as const) {
      await assertRateLimit(db as Sql, env, { ip, endpoint, limit, windowSec });
    }
    const student = await matchStudent(db, form.email, form.applicantName);
    // The same lock placing takes, so a form and an order for one student never cross.
    if (student) await lock(db, `adp-items:${student.id}`);
    const id = String((await db.query(
      `insert into program_applications (request_key, program, location_id, applicant_name, email, uniform_size, name_on_uniform, weapon_size_form, member_id, matched_by, matched_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $9::uuid is not null then now() end) returning id::text as id`,
      [form.key, form.program, form.school, form.applicantName, form.email, form.size, form.nameOnUniform, form.weaponSize, student?.id || null, student ? 'auto' : null])).rows[0].id);

    // An earlier form of the same student that still has an item on it.
    const earlier = (await db.query(
      `select a.id::text as id, a.uniform_size, a.name_on_uniform, a.weapon_size_form,
              exists (select 1 from adp_free_items i where i.application_id = a.id and i.state = 'waiting') as waits
         from program_applications a
        where a.id <> $1 and a.same_as is null
          and (($2::uuid is not null and a.member_id = $2::uuid) or ($2::uuid is null and a.member_id is null and a.email = $3 and lower(a.applicant_name) = lower($4)))
          and exists (select 1 from adp_free_items i where i.application_id = a.id and i.state <> 'declined')
        order by a.received_at, a.id limit 1`, [id, student?.id || null, form.email, form.applicantName])).rows[0];
    if (!earlier) {
      await db.query(`insert into adp_free_items (application_id, item) values ($1, 'uniform'), ($1, 'weapon')`, [id]);
    } else {
      // Same answers while it still waits: sent twice. Nothing on it still waits: nothing new is ordered. Else staff pick one.
      const same = sameAnswers(earlier, { uniform_size: form.size, name_on_uniform: form.nameOnUniform, weapon_size_form: form.weaponSize });
      const settled = !earlier.waits ? 'system:late' : same ? 'system:same' : null;
      await db.query(
        `update program_applications set same_as = $2, settled_at = case when $3::text is not null then now() end, settled_by = $3 where id = $1`, [id, earlier.id, settled]);
    }
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'adp_application', 'program_application', $2, $3, $4::jsonb)`,
      [ADP_SYSTEM, id, student?.locationId || form.school, JSON.stringify({ program: form.program })]);
  });
}

/** What the website shows as the value of the two items. It tells nothing about a family, a student or stock. */
async function publicItems(pool: SqlPool): Promise<Answer['body']> {
  try {
    if (!await adpOn(pool)) return { on: false };
    const settings = await readSettings(pool);
    const prices = await readPrices(pool);
    let uniformCents: number | null = null;
    try { uniformCents = priceUniform(prices, settings, uniformSizes(prices, settings)[0] || '', '').priceCents; } catch { uniformCents = null; }
    const weapons = await weaponItems(pool, settings);
    return {
      // A Dragon that cannot be ordered now (not sold, no price) has no value to show. The page then leaves the value out.
      on: true, uniformCents, weaponYouthCents: weapons.youth?.usable ? weapons.youth.priceCents : null, weaponAdultCents: weapons.adult?.usable ? weapons.adult.priceCents : null,
      adidasExtraCents: settings.adidasExtraCents,
      // A fixed fact about the programs, the same for everybody: the page can say it before a family sends the form.
      notOffered: [{ program: 'tiger-leaders', school: TIGER_LEADERS_NOT_AT, message: WORDS.notOfferedFamily }],
    };
  } catch {
    return { on: false };
  }
}

export async function handleAdpPublic(input: Input): Promise<Answer> {
  const { pool, env } = input;
  try {
    if (!isAdpPublicPath(input.method, input.parts)) throw new CrmError(404, 'not_found', 'Not found.');
    if (input.method === 'GET') return { status: 200, body: await publicItems(pool) };
    if (!await mayEnter(pool, input.authorization)) throw new CrmError(401, 'unauthorized', 'Wrong or missing secret.');
    if (!await adpOn(pool)) throw adpOff();
    const form = readForm(boxes(await input.body()));
    try {
      await takeForm(pool, env, form);
    } catch (err) {
      // The same key came twice at once under two emails. The first one has it.
      if ((err as { code?: string })?.code !== '23505' || !/request_key/.test(String((err as { constraint?: string })?.constraint || (err as Error)?.message || ''))) throw err;
    }
    return { status: 200, body: { ...TAKEN } };
  } catch (err) {
    if (!(err instanceof CrmError)) throw err;
    return { status: err.status, body: { ok: false, error: { code: err.code, message: err.message } } };
  }
}
