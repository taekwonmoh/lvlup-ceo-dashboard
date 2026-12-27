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
  bookAtDesk, calledFirstClass, cancelFirstClass, closeRequest, confirmFirstClass, deskAt, firstClassDesk, markFirstClass, moveFirstClass, notRealFirstClass, openForStaff, readSeriesMark, saveTypedContact, setSeriesMark, type Mark,
} from './first-class-desk.ts';
import { previewGymdesk, saveGymdesk } from './first-class-gymdesk.ts';
import { afterFirstClassBooked, clearFollowupHold, followupsAreOn, listFollowupHolds, placeFollowupHold, releaseAutomaticHold } from './first-class-followups.ts';
import { schoolsFor } from './first-class-desk.ts';
import { confirmationOn, confirmationSent, sendChange, sendConfirmation, type FirstClassMessageEnv, type Told } from './first-class-messages.ts';
import { noticeDepsFor } from './member-notices.ts';
import { readFirstClassSettings, saveFirstClassSettings } from './first-class-settings.ts';
import {
  FIRST_CLASS_PLACES, askForTime, bookingFromToken, bookOnline, cancelByLink, formStamp, formStampOk, linkedBooking, linksReady, linkToken, moveByLink,
  openClasses, publicClass, readForm, repeatOf, schoolsOn, showLink, tooMany, visitorKey, type Booked,
} from './first-class.ts';
import { isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { joinName, splitName } from './names.ts';
import { assertRateLimit, WEBSITE_PROXY_IP, type PublicGuardEnv } from './public-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { storeSignedRecords } from './waiver-routes.ts';
import { isExampleText, loadWaiverText } from './waiver-text.ts';
import {
  easySignEnabled, matchedTrialLeads, publicTrialWaiver, signTrialLeads, trialWaiverNeeded,
} from './waiver-easy.ts';

export type FirstClassRouteEnv = FirstClassMessageEnv & PublicGuardEnv;
type Row = Record<string, any>;
type Answer = { status: number; body: unknown };

// --- public -----------------------------------------------------------------------------

export function isPublicFirstClassPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'first-classes';
}

const DAY = 86_400;
type Caller = { clientIp?: string; visitor?: string };
/**
 * Who is asking: the caller's own address, and the one the website passes on. Any Worker can send
 * that header, so it only ever adds a limit. A call through the website's address that does not say
 * who is behind it shares one small limit with every other call like it.
 */
function callers({ clientIp, visitor }: Caller): string[] {
  const direct = String(clientIp || '').trim();
  const passed = String(visitor || '').trim().slice(0, 60);
  const out = [...new Set([direct === WEBSITE_PROXY_IP ? '' : direct, passed])].filter(Boolean);
  return out.length || !direct ? out : ['unknown visitor'];
}
async function limitVisitor(pool: Sql, env: PublicGuardEnv, ctx: Caller, endpoint: string, ten: number, day?: number): Promise<void> {
  for (const ip of callers(ctx)) {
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
  ...(details?.waiver ? { waiver: details.waiver } : {}),
});

async function requireTrialSignature(pool: SqlPool, form: { locationId: string; parent: { email: string; phone: string }; students: Array<{ first: string }> }, body: Row) {
  const matched = (await matchedTrialLeads(pool, form.locationId, form.parent.email, form.parent.phone, form.students)).filter((row): row is { id: string } => !!row);
  const already = matched.length === form.students.length && !(await trialWaiverNeeded(pool, form.locationId, matched));
  if (already) return;
  const pack = await publicTrialWaiver(pool, form.locationId);
  if (!pack.ready) return;
  const signed = body.signature && typeof body.signature === 'object' ? body.signature as Row : body;
  const hasMark = (Array.isArray(signed.points) && signed.points.length >= 8) || /^[A-Za-z]{2,4}$/.test(String(signed.initials || ''));
  if (!hasMark) throw new CrmError(409, 'waiver_required', 'Sign the waiver before booking. Nothing you typed was lost.', { waiver: pack.waiver });
}

async function saveTrialSignatures(pool: SqlPool, form: { locationId: string; parent: { first: string; last: string }; students: Array<{ first: string; last?: string; years?: number | null }> }, body: Row, booked: { classes: Array<{ leadId: string }> }, ctx: { clientIp?: string; visitor?: string; userAgent?: string }) {
  const signed = body.signature && typeof body.signature === 'object' ? body.signature as Row : body;
  const hasMark = (Array.isArray(signed.points) && signed.points.length >= 8) || /^[A-Za-z]{2,4}$/.test(String(signed.initials || ''));
  if (!hasMark) return;
  const leads = [];
  for (const [at, row] of booked.classes.entries()) {
    const student = form.students[at];
    leads.push({ id: row.leadId, name: [student?.first, student?.last].filter(Boolean).join(' ') || student?.first || 'Student', minor: (student?.years ?? 0) < 18 });
  }
  await signTrialLeads(pool, {
    locationId: form.locationId,
    leads,
    guardianName: `${form.parent.first} ${form.parent.last}`,
    signature: { method: signed.method === 'initials' ? 'initials' : 'drawn', points: signed.points, initials: signed.initials, versionId: signed.versionId || signed.version },
    ip: ctx.visitor || ctx.clientIp,
    userAgent: ctx.userAgent,
  });
}

async function waiverReady(db: Sql, locationId?: string | null): Promise<'ready' | 'at_school'> {
  const found = (await loadWaiverText(db, locationId)).find(row => row.code === 'trial_class');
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
  if (action === 'waiver' && parts.length === 4) {
    const school = String(body.school || '');
    if (!linksReady(env) || !isFirstClassSchool(school)) throw new CrmError(404, 'not_found', 'Not found.');
    await limitVisitor(pool, env, ctx, 'waiver', 20);
    return { status: 200, body: await publicTrialWaiver(pool, school) };
  }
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
    const before = await repeatOf(pool, form);
    const visitor = visitorKey(env, callers(ctx)[0] || '');
    if (!before) await limitVisitor(pool, env, ctx, 'book', 6, 12);
    if (await easySignEnabled(pool)) await requireTrialSignature(pool, form, body);
    const booked = before || await bookOnline(pool, env, form, now, visitor);
    if (await easySignEnabled(pool)) await saveTrialSignatures(pool, form, body, booked, ctx);
    for (const row of booked.classes) await afterFirstClassBooked(pool, row.leadId);
    return { status: 200, body: await bookedAnswer(pool, env, booked, now) };
  }
  if (action !== 'mine') throw new CrmError(404, 'not_found', 'Not found.');
  await limitVisitor(pool, env, ctx, 'mine', 30);
  const bookingId = bookingFromToken(env, body.link);
  if (!step && parts.length === 4) return { status: 200, body: await showLink(pool, bookingId, now) };
  if (parts.length !== 5) throw new CrmError(404, 'not_found', 'Not found.');
  if (step === 'move') {
    const { changed } = await moveByLink(pool, bookingId, body.classId, now);
    const lead = (await pool.query(`select lead_id from bookings where id = $1`, [bookingId])).rows[0];
    if (lead?.lead_id) await afterFirstClassBooked(pool, String(lead.lead_id));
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
  const tell = () => sendConfirmation(pool, env, ids, now, undefined, booked.requestId);
  let told: Told;
  if (booked.again) {
    const log = await confirmationSent(pool, env, ids, booked.requestId);
    // The first try may have stopped after saving and before sending.
    const saved = (await pool.query(`select created_at < now() - interval '20 seconds' as settled from first_class_requests where id = $1`, [booked.requestId])).rows[0];
    told = log.tried || !saved?.settled ? log : await tell();
  } else told = await tell();
  return {
    ok: true, again: booked.again, ...(booked.changed ? { changed: true } : {}), event: booked.event,
    classes: booked.classes.map((row, student) => ({ student, startsAt: row.startsAt, endsAt: row.endsAt, program: row.program, ...(row.was ? { was: row.was } : {}), link: linkToken(env, row.bookingId) })),
    told: { email: told.email, text: told.text }, waiver: await waiverReady(pool, (await pool.query(`select location_id from bookings b join class_sessions s on s.id = b.session_id where b.id = $1`, [ids[0]])).rows[0]?.location_id),
  };
}

type SignEngine = { signGroup: (input: Row, state: Row) => { records: Array<Record<string, unknown>> }; DESK_CONSENT: string };

/** First call: the wording. Second call, with a signature: signs it. The student comes from the booking. */
async function waiver(pool: SqlPool, bookingId: string, ctx: { body: Row; clientIp?: string; visitor?: string; userAgent?: string }, now: Date): Promise<Row> {
  const { body } = ctx;
  const booking = await linkedBooking(pool, bookingId, now);
  if (booking.state !== 'booked') throw new CrmError(409, 'over', 'This class has started or was canceled. You can sign at the school.');
  const templates = await loadWaiverText(pool, booking.locationId);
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

// --- staff ------------------------------------------------------------------------------------

export function isFirstClassStaffPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'first-classes';
}

/**
 * GET  desk?locationId=            open?locationId=&leadId=      settings/:school     series/:templateId
 * POST :id/here|absent|undo        any staff of that school
 * POST :id/confirm|called|move|cancel|not-real, book, requests/:id/done|contact, gymdesk/preview|save     the desk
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
      const confirms = isFirstClassSchool(school) ? await confirmationOn(pool, env, school) : null;
      // What a child gets. Nobody 18 or older gets one: those words are not approved yet.
      return ok({ ...open, classes: open.classes.map(({ program, ...row }: Row) => ({ ...row, confirms: confirms ? confirms(program) : { email: false, text: false } })) });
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
    if (method === 'POST' && head === 'requests' && id && action === 'done' && parts.length === 5) return ok(await closeRequest(pool, actor, id, body, now));
    if (method === 'POST' && head === 'requests' && id && action === 'contact' && parts.length === 5) return ok(await saveTypedContact(pool, actor, id, body));
    if (head === 'holds' && parts.length === 3) {
      if (!await followupsAreOn(pool)) throw new CrmError(409, 'followups_off', 'First-class follow-ups are off.');
      const school = String(body.locationId || ctx.search.get('locationId') || '');
      const owner = actor?.platformRole === 'owner' || (actor?.role === 'admin' && !(actor.locationIds || []).length);
      if (method === 'GET') {
        if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
        if (school && school !== 'all') deskAt(actor, school);
        else if (!owner) throw new CrmError(403, 'forbidden', 'Pick a school.');
        const schools = school && school !== 'all' ? [school] : schoolsFor(actor, school || 'all');
        return ok({ holds: await listFollowupHolds(pool, schools) });
      }
      if (!school || school === 'all') throw new CrmError(400, 'bad_school', 'Pick a school.');
      const staff = deskAt(actor, school);
      if (method === 'POST' && body.releaseAutomatic === true) {
        if (!owner) throw new CrmError(403, 'forbidden', 'Only the owner can release automatic GymDesk suppression.');
        await releaseAutomaticHold(pool, body.email, school, staff.email || '');
        return ok({ released: true });
      }
      if (method === 'POST' && body.clear === true) return ok({ cleared: await clearFollowupHold(pool, body.email, school, staff.email || '') });
      if (method === 'POST') {
        await placeFollowupHold(pool, body.email, body.bookingId ? String(body.bookingId) : null, school, staff.email || '');
        return ok({ held: true });
      }
    }
    if (method === 'POST' && head === 'book' && parts.length === 3) {
      const out = await bookAtDesk(pool, actor, body, now, env);
      const told = !out.mark && new Date(out.startsAt) > now && out.kind !== 'same' ? await sendConfirmation(pool, env, [out.bookingId], now) : { email: false, text: false };
      return ok({ ...out, told });
    }
    if (method === 'POST' && parts.length === 4) {
      // Here the id comes first: /v1/first-classes/:id/here
      const booking = head;
      if (id === 'here' || id === 'absent' || id === 'undo') return ok(await markFirstClass(pool, actor, booking, id as Mark, body, now, env, 'staff', noticeDepsFor(pool, env)));
      if (id === 'confirm') return ok(await confirmFirstClass(pool, actor, booking));
      if (id === 'called') return ok(await calledFirstClass(pool, actor, booking, body, now));
      if (id === 'not-real') return ok(await notRealFirstClass(pool, actor, booking, body, now));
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
