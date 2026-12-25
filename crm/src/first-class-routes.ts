/**
 * Routes for free first classes.
 *
 * Public, called by the website's own function and never by the browser. No answer holds a name,
 * phone, email, lead id, booking id, or member id, and none says whether a family is known:
 *   GET  /v1/public/first-classes/schools
 *   GET  /v1/public/first-classes?school=
 *   POST /v1/public/first-classes/book | ask | mine | mine/move | mine/cancel | mine/waiver
 *
 * Staff, by school: /v1/first-classes/... (see handleFirstClassStaff).
 */
import '../ui/waivers.js';
import type { Actor } from './auth.ts';
import { chicagoToday, dayLabel } from './dates.ts';
import { CrmError } from './errors.ts';
import {
  bookAtDesk, calledFirstClass, cancelFirstClass, closeRequest, confirmFirstClass, firstClassDesk, markFirstClass, moveFirstClass, notRealFirstClass, openForStaff, readSeriesMark, setSeriesMark, type Mark,
} from './first-class-desk.ts';
import { previewGymdesk, saveGymdesk } from './first-class-gymdesk.ts';
import { confirmationOn, confirmationSent, sendChange, sendConfirmation, type FirstClassMessageEnv, type Told } from './first-class-messages.ts';
import { readFirstClassSettings, saveFirstClassSettings } from './first-class-settings.ts';
import {
  FIRST_CLASS_PLACES, ageNumber, askForTime, assertNotFlooded, bookingFromToken, bookOnline, cancelByLink, findByKey, firstClassSettings, formStamp, formStampOk, linkedBooking, linksReady, linkToken, moveByLink,
  openClasses, publicClass, readForm, schoolsOn, showLink, tooMany, type Booked,
} from './first-class.ts';
import { isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { joinName, splitName } from './names.ts';
import { assertRateLimit, WEBSITE_PROXY_IP, type PublicGuardEnv } from './public-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { storeSignedRecords } from './waiver-routes.ts';
import { isExampleText, loadWaiverText } from './waiver-text.ts';

export type FirstClassRouteEnv = FirstClassMessageEnv & PublicGuardEnv;
type Row = Record<string, any>;
type Answer = { status: number; body: unknown };

// --- public -----------------------------------------------------------------------------

export function isPublicFirstClassPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'first-classes';
}

const DAY = 86_400;
/** The visitor's own address, as the website passes it on. It can only add a limit, never lift one. */
async function limitVisitor(pool: Sql, env: PublicGuardEnv, ctx: { clientIp?: string; visitor?: string }, endpoint: string, ten: number, day?: number): Promise<void> {
  const direct = String(ctx.clientIp || '').trim();
  for (const ip of new Set([direct === WEBSITE_PROXY_IP ? '' : direct, String(ctx.visitor || '').trim().slice(0, 60)])) {
    if (!ip) continue;
    await assertRateLimit(pool, env, { ip, endpoint: `first-class:${endpoint}`, limit: ten, windowSec: 600 });
    if (day) await assertRateLimit(pool, env, { ip, endpoint: `first-class:${endpoint}:day`, limit: day, windowSec: DAY });
  }
}

export async function handleFirstClassPublic(ctx: {
  method: string; parts: string[]; search: URLSearchParams; body: Row; pool: SqlPool; env: FirstClassRouteEnv; clientIp?: string; visitor?: string; userAgent?: string; now?: Date;
}): Promise<Answer> {
  try {
    return await answer(ctx, ctx.now || new Date());
  } catch (err) {
    // The page shows `message` as it is, and `field` and `student` say where to put it.
    const known = err instanceof CrmError ? err : null;
    if (!known) throw err;
    const busy = known.code === 'rate_limited' ? tooMany() : known;
    return { status: busy.status, body: { error: busy.code, message: busy.message, ...pickWhere(busy.details) } };
  }
}
const pickWhere = (details: Row | undefined) => ({
  ...(typeof details?.field === 'string' ? { field: details.field } : {}), ...(typeof details?.student === 'number' ? { student: details.student } : {}),
});

async function waiverReady(db: Sql): Promise<'ready' | 'at_school'> {
  const found = (await loadWaiverText(db)).find(row => row.code === 'trial_class');
  return found && !isExampleText(found) ? 'ready' : 'at_school';
}

async function answer(ctx: Parameters<typeof handleFirstClassPublic>[0], now: Date): Promise<Answer> {
  const { method, parts, body, pool, env } = ctx;
  const [, , , action, step] = parts;
  if (method === 'GET' && action === 'schools' && parts.length === 4) return { status: 200, body: { on: linksReady(env) ? await schoolsOn(pool) : [] } };
  if (method === 'GET' && parts.length === 3) {
    const school = ctx.search.get('school') || '';
    if (!isFirstClassSchool(school) || !linksReady(env) || !(await schoolsOn(pool)).includes(school)) return { status: 200, body: { on: false, classes: [] } };
    return { status: 200, body: { school, on: true, form: formStamp(env, now), classes: (await openClasses(pool, school, now)).map(publicClass) } };
  }
  if (method !== 'POST') throw new CrmError(405, 'method', 'Method not allowed.');
  if ((action === 'book' || action === 'ask') && parts.length === 4) {
    if (!linksReady(env)) throw new CrmError(409, 'school_off', 'Booking moved. Pick your time again.');
    if (String(body.website ?? '').trim() || !formStampOk(env, body.form, now)) throw new CrmError(400, 'press_again', 'That did not go through. Press the button again.');
    const form = readForm(body, { classes: action === 'book' });
    if (action === 'ask') {
      await limitVisitor(pool, env, ctx, 'ask', 6, 12);
      await assertRateLimit(pool, env, { ip: form.locationId, endpoint: 'first-class:ask:school', limit: 60, windowSec: 3600 });
      await assertRateLimit(pool, env, { ip: form.parent.phone, endpoint: 'first-class:ask:phone', limit: 4, windowSec: DAY });
      await askForTime(pool, form);
      return { status: 200, body: { ok: true } };
    }
    // The same press again gets its answer whatever the limits say: the class is already booked.
    const before = await findByKey(pool, form.key);
    if (!before) {
      await limitVisitor(pool, env, ctx, 'book', 6, 12);
      await assertNotFlooded(pool, form);
    }
    return { status: 200, body: await bookedAnswer(pool, env, before || await bookOnline(pool, env, form, now), now) };
  }
  if (action !== 'mine') throw new CrmError(404, 'not_found', 'Not found.');
  await limitVisitor(pool, env, ctx, 'mine', 30);
  const bookingId = bookingFromToken(env, body.link);
  if (!step && parts.length === 4) return { status: 200, body: await showLink(pool, bookingId, now) };
  if (parts.length !== 5) throw new CrmError(404, 'not_found', 'Not found.');
  if (step === 'move') {
    const { changed } = await moveByLink(pool, bookingId, body.classId, now);
    const told = changed ? await sendChange(pool, env, bookingId, 'moved', now) : { email: false, text: false };
    return { status: 200, body: { ok: true, told, ...await showLink(pool, bookingId, now) } };
  }
  if (step === 'cancel') {
    const { changed } = await cancelByLink(pool, bookingId, now);
    const told = changed ? await sendChange(pool, env, bookingId, 'canceled', now) : { email: false, text: false };
    return { status: 200, body: { ok: true, told, ...await showLink(pool, bookingId, now) } };
  }
  if (step === 'waiver') return { status: 200, body: await waiver(pool, bookingId, ctx, now) };
  throw new CrmError(404, 'not_found', 'Not found.');
}

async function bookedAnswer(pool: SqlPool, env: FirstClassRouteEnv, booked: Booked, now: Date): Promise<Row> {
  const ids = booked.classes.map(row => row.bookingId);
  let told: Told;
  if (booked.again) {
    const log = await confirmationSent(pool, env, ids);
    // The first try may have stopped after saving and before sending.
    const saved = (await pool.query(`select created_at < now() - interval '20 seconds' as settled from first_class_requests where id = $1`, [booked.requestId])).rows[0];
    told = log.tried || !saved?.settled ? log : await sendConfirmation(pool, env, ids, now);
  } else told = await sendConfirmation(pool, env, ids, now);
  return {
    ok: true, again: booked.again, event: booked.event,
    classes: booked.classes.map((row, student) => ({ student, startsAt: row.startsAt, endsAt: row.endsAt, program: row.program, link: linkToken(env, row.bookingId) })),
    told: { email: told.email, text: told.text }, waiver: await waiverReady(pool),
  };
}

type SignEngine = { signGroup: (input: Row, state: Row) => { records: Array<Record<string, unknown>> }; DESK_CONSENT: string };

/** First call: the wording. Second call, with a signature: signs it. The student comes from the booking. */
async function waiver(pool: SqlPool, bookingId: string, ctx: { body: Row; clientIp?: string; visitor?: string; userAgent?: string }, now: Date): Promise<Row> {
  const { body } = ctx;
  const booking = await linkedBooking(pool, bookingId, now);
  if (booking.state !== 'booked') throw new CrmError(409, 'over', 'This class has started or was canceled. You can sign at the school.');
  const templates = await loadWaiverText(pool);
  const template = templates.find(row => row.code === 'trial_class');
  if (!template || isExampleText(template)) throw new CrmError(409, 'example_text', 'You can sign the waiver when you arrive.');
  const version = template.versions.at(-1)!;
  const engine = (globalThis as { CrmWaivers?: SignEngine }).CrmWaivers!;
  const minor = (booking.years ?? 0) < 18;
  if (body.points === undefined) {
    // A name is never sent out, so the wording says who is meant. What is stored has the names in it.
    const words: Record<string, string> = {
      participant_name: minor ? 'the student booked for this class' : 'the person booked for this class', guardian_name: minor ? 'the parent or guardian signing below' : 'the person signing below',
      date: dayLabel(chicagoToday(now)), school: FIRST_CLASS_PLACES[booking.locationId as FirstClassSchool].name, brand: 'LVLUP',
    };
    const fill = (text: string) => text.replace(/\{(\w+)\}/g, (whole, key) => words[key] ?? whole);
    return { title: template.title, version: version.id, body: fill(version.body), sections: version.sections.map(row => ({ id: row.id, title: row.title, mark: row.mark, body: fill(row.body) })), consent: engine.DESK_CONSENT, minor };
  }
  if (body.version !== version.id) throw new CrmError(409, 'text_changed', 'The waiver wording changed. Read it again before signing.');
  const signer = splitName(joinName(String(body.first ?? ''), String(body.last ?? '')));
  const signerName = joinName(signer.firstName, signer.lastName);
  if (!signer.firstName || !signer.lastName) throw new CrmError(400, 'bad_name', 'Enter your first and last name.', { field: 'name' });
  const today = chicagoToday(now);
  // A name typed as one word is allowed for a child, and is what the waiver then says.
  const participant = minor ? booking.childName : signerName;
  let records: Array<Record<string, unknown>>;
  try {
    records = engine.signGroup({
      guardianName: signerName, relationship: body.relationship || 'Parent', typedName: signerName, method: 'drawn', points: body.points, consent: body.consent === true,
      userAgent: ctx.userAgent, signedAt: now.toISOString(), date: today, locationId: booking.locationId, brand: 'lvlup',
      // The words shown above. Without this the record keeps the preview's "sample text" line.
      desk: true,
      children: [{ participant: { id: booking.leadId, name: participant, minor, age: minor ? booking.years ?? 0 : 18 }, templateCode: 'trial_class', initials: body.initials, checks: body.checks, subjectKind: 'trial', subjectId: booking.leadId }],
    }, { templates, rules: [], overrides: [], signatures: [] }).records;
  } catch (err) {
    if (err instanceof Error && 'code' in err) throw new CrmError(400, String(err.code), err.message);
    throw err;
  }
  await withTx(pool, async db => {
    await db.query(`select id from leads where id = $1 for update`, [booking.leadId]);
    if (await signed(db, booking.leadId)) return;
    await storeSignedRecords(db, records, { ip: ctx.visitor || ctx.clientIp, userAgent: ctx.userAgent });
    const child = splitName(participant);
    await db.query(
      `insert into lead_waivers (lead_id, waiver_version, signer_name, signed_on, minor, first_name, last_name, guardian_first_name, guardian_last_name, signature_data, signed_by_guardian_name)
       values ($1, $2, $3, $4::date, $5, $6, nullif($7, ''), $8, $9, $10, $11)`,
      [booking.leadId, version.id, signerName, today, minor, child.firstName, child.lastName, minor ? signer.firstName : null, minor ? signer.lastName : null, String(records[0].signatureData || ''), minor ? signerName : null],
    );
  });
  return { ok: true, signed: true };
}

async function signed(db: Sql, leadId: string): Promise<boolean> {
  return !!(await db.query(`select 1 from lead_waivers where lead_id = $1 and coalesce(signature_data, '') <> '' limit 1`, [leadId])).rowCount;
}

// --- the older trial route, for the four LVLUP schools -------------------------------------

/** GET /v1/public/trials for a school on this page: nothing unless its switch is on. */
export async function trialsList(pool: Sql, env: FirstClassRouteEnv, locationId: string, age: number, now = new Date()): Promise<Answer> {
  const on = linksReady(env) && (await schoolsOn(pool)).some(school => school === locationId);
  const rows = on ? (await openClasses(pool, locationId, now)).filter(row => (row.ageMin == null || age >= row.ageMin) && (row.ageMax == null || age <= row.ageMax)) : [];
  return { status: 200, body: { sessions: rows.map(row => ({ id: row.id, title: row.title, starts_at: row.startsAt, capacity: row.capacity, age_min: row.ageMin, age_max: row.ageMax })) } };
}

/** The booking behind POST /v1/public/trials. Same rules and same tables as the new page, so a referral link cannot make a double. */
export async function trialsBook(pool: SqlPool, env: FirstClassRouteEnv, input: { locationId: string; body: Row; attribution: Record<string, string>; referral: string | null; key: string }, now = new Date()): Promise<Booked> {
  if (!isFirstClassSchool(input.locationId) || !linksReady(env) || !(await firstClassSettings(pool, input.locationId)).on) throw new CrmError(409, 'school_off', 'This school books free classes another way. Go to lvlupma.com/book.');
  const { body } = input;
  const parent = splitName(String(body.guardianName || ''));
  const child = splitName(String(body.childName || ''));
  const years = ageNumber(String(body.childAge ?? '').replace(/[^0-9].*$/, ''));
  if (years == null) throw new CrmError(400, 'bad_age', 'Enter the student’s age.');
  if (!child.firstName || !parent.firstName) throw new CrmError(400, 'bad_lead', 'Guardian and child names are required.');
  const phone = /\d{10}/.test(String(body.phone || '').replace(/\D/g, '')) ? String(body.phone) : '';
  return bookOnline(pool, env, {
    key: input.key, locationId: input.locationId, parent: { first: parent.firstName, last: parent.lastName, email: String(body.email || '').trim().toLowerCase(), phone },
    students: [{ self: false, first: child.firstName, last: child.lastName, age: years >= 18 ? '18+' : String(years), years, classId: String(body.sessionId).toLowerCase() }],
    note: '', texts: false, askedFor: '', from: { ...input.attribution, ...(input.referral ? { referral: input.referral } : {}) },
  }, now);
}

// --- staff ------------------------------------------------------------------------------------

export function isFirstClassStaffPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'first-classes';
}

/**
 * GET  desk?locationId=            open?locationId=&leadId=      settings/:school     series/:templateId
 * POST :id/here|absent|undo        any staff of that school
 * POST :id/confirm|called|move|cancel|not-real, book, requests/:id/done, gymdesk/preview|save     the desk
 * PATCH series/:templateId         whoever may change the schedule
 * PATCH settings/:school           the owner
 */
export async function handleFirstClassStaff(ctx: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Row; pool: SqlPool; env: FirstClassRouteEnv; now?: Date;
}): Promise<Answer> {
  const { method, parts, actor, body, pool, env } = ctx;
  const now = ctx.now || new Date();
  const [, , head, id, action] = parts;
  const ok = (value: unknown): Answer => ({ status: 200, body: value });
  try {
    if (method === 'GET' && parts.length === 3 && head === 'desk') return ok(await firstClassDesk(pool, actor, ctx.search.get('locationId') || '', now));
    if (method === 'GET' && parts.length === 3 && head === 'open') {
      const school = ctx.search.get('locationId') || '';
      const open = await openForStaff(pool, actor, school, ctx.search.get('leadId') || '', now);
      return ok({ ...open, confirms: isFirstClassSchool(school) ? await confirmationOn(pool, env, school) : { email: false, text: false } });
    }
    if (head === 'settings' && id && parts.length === 4) {
      if (method === 'GET') return ok(await readFirstClassSettings(pool, actor, env, id, now));
      if (method === 'PATCH') return ok(await saveFirstClassSettings(pool, actor, env, id, body, now));
    }
    if (head === 'series' && id && parts.length === 4) {
      if (method === 'GET') return ok(await readSeriesMark(pool, actor, id));
      if (method === 'PATCH') return ok(await setSeriesMark(pool, actor, id, body));
    }
    if (method === 'POST' && head === 'gymdesk' && parts.length === 4) {
      if (id === 'preview') return ok(await previewGymdesk(pool, actor, body, now));
      if (id === 'save') return ok(await saveGymdesk(pool, actor, body, now));
    }
    if (method === 'POST' && head === 'requests' && id && action === 'done' && parts.length === 5) return ok(await closeRequest(pool, actor, id));
    if (method === 'POST' && head === 'book' && parts.length === 3) {
      const out = await bookAtDesk(pool, actor, body, now);
      const told = !out.mark && new Date(out.startsAt) > now && out.kind !== 'same' ? await sendConfirmation(pool, env, [out.bookingId], now) : { email: false, text: false };
      return ok({ ...out, told });
    }
    if (method === 'POST' && parts.length === 4) {
      // Here the id comes first: /v1/first-classes/:id/here
      const booking = head;
      if (id === 'here' || id === 'absent' || id === 'undo') return ok(await markFirstClass(pool, actor, booking, id as Mark, body, now));
      if (id === 'confirm') return ok(await confirmFirstClass(pool, actor, booking));
      if (id === 'called') return ok(await calledFirstClass(pool, actor, booking));
      if (id === 'not-real') return ok(await notRealFirstClass(pool, actor, booking));
      if (id === 'move') {
        const out = await moveFirstClass(pool, actor, booking, body, now);
        const told = out.moved === undefined ? { email: false, text: false } : out.moved ? await sendChange(pool, env, out.bookingId, 'moved', now) : await sendConfirmation(pool, env, [out.bookingId], now);
        return ok({ ...out, told });
      }
      if (id === 'cancel') {
        const out = await cancelFirstClass(pool, actor, booking, body, now);
        return ok({ ...out, told: out.changed ? await sendChange(pool, env, booking, 'canceled', now) : { email: false, text: false } });
      }
    }
  } catch (err) {
    // The desk needs to know which class to mark first, or where the family went.
    if (err instanceof CrmError && err.code === 'mark_first') return { status: 409, body: { error: { code: err.code, message: err.message }, mark: err.details } };
    throw err;
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
