/**
 * One-time waiver signing with a drawn mark or typed initials.
 *
 * The switch is crm_feature_flags.waiver_easy_sign and stays off. While it is off,
 * booking and the older signing screens stay as they are. Waiver enforcement stays
 * a separate pause. Nothing here sends a message.
 *
 * A trial signature covers the trial waiver only. The membership waiver adds
 * membership terms, so a trial signature is never treated as agreement to those terms.
 */
import '../ui/waivers.js';
import type { Actor } from './auth.ts';
import { canSeeLocation } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { brandForLocation } from './events.ts';
import { payerOf } from './payer-scope.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { storeSignedRecords } from './waiver-routes.ts';
import { isExampleText, loadWaiverText, type WaiverTemplate } from './waiver-text.ts';

const CONSENT = 'I agree that this electronic signature is the same as a handwritten signature under the federal ESIGN Act and the Uniform Electronic Transactions Act (UETA). I can ask the school for a paper copy.';
const INITIALS = /^[A-Za-z]{2,4}$/;
const POINTS_MIN = 8;

type Engine = {
  plainWaiver: (version: unknown, fields: Record<string, string>) => string;
  hashDocument: (version: unknown, fields: Record<string, string>) => string;
  mergeFields: (context: Record<string, unknown>) => Record<string, string>;
  renderMarkup: (source: string, fields: Record<string, string>) => string;
};

export type EasySignature = {
  method: 'drawn' | 'initials';
  points?: unknown;
  initials?: unknown;
  versionId?: unknown;
};

function engine(): Engine {
  const lib = (globalThis as { CrmWaivers?: Engine }).CrmWaivers;
  if (!lib) throw new CrmError(500, 'waivers_missing', 'Waiver library did not load.');
  return lib;
}

export async function easySignEnabled(db: Sql): Promise<boolean> {
  try {
    const row = (await db.query(`select enabled from crm_feature_flags where key = 'waiver_easy_sign'`)).rows[0];
    return row?.enabled === true;
  } catch {
    return false;
  }
}

function schoolName(locationId: string): string {
  return ({ waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona' } as Record<string, string>)[locationId] || 'School';
}

function membershipCode(locationId: string): string {
  return brandForLocation(locationId) === 'goninja' ? 'goninja_membership' : 'lvlup_membership';
}

async function currentTemplate(db: Sql, locationId: string, code: string): Promise<WaiverTemplate | null> {
  const found = (await loadWaiverText(db, locationId)).find(row => row.code === code) || null;
  if (!found || isExampleText(found)) return null;
  return found;
}

async function signedCurrent(db: Sql, participantId: string, template: WaiverTemplate): Promise<boolean> {
  const version = template.versions.at(-1)!;
  const row = await db.query(
    `select 1 from waiver_signed_records where participant_id = $1 and template_code = $2 and version_id = $3 limit 1`,
    [participantId, template.code, version.id],
  );
  return !!row.rowCount;
}

function readMark(input: EasySignature): { method: 'drawn' | 'initials'; drawnSignature: string; initials: string } {
  const initials = String(input.initials || '').trim();
  const points = Array.isArray(input.points) ? input.points : [];
  const wantsInitials = input.method === 'initials' || (input.method !== 'drawn' && INITIALS.test(initials) && points.length < POINTS_MIN);
  if (wantsInitials) {
    if (!INITIALS.test(initials)) throw new CrmError(400, 'initials_required', 'Type your initials, or draw a signature.');
    return { method: 'initials', drawnSignature: 'initials:' + initials.toUpperCase(), initials: initials.toUpperCase() };
  }
  if (points.length < POINTS_MIN) throw new CrmError(400, 'signature_required', 'Draw a signature, or type your initials.');
  const clean = points.slice(0, 400).map(point => {
    const pair = Array.isArray(point) ? point : [];
    const x = Math.round(Number(pair[0]));
    const y = Math.round(Number(pair[1]));
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 2000 || y > 400) {
      throw new CrmError(400, 'bad_signature', 'The drawn signature is not valid.');
    }
    return [x, y] as [number, number];
  });
  return { method: 'drawn', drawnSignature: 'drawn:' + clean.map(point => point[0] + ',' + point[1]).join(' '), initials: '' };
}

function fillWaiver(template: WaiverTemplate, fields: Record<string, string>): string {
  return engine().plainWaiver(template.versions.at(-1)!, fields);
}

export function easyWaiverView(template: WaiverTemplate, opts: {
  locationId: string; participantName: string; guardianName: string; hideNames?: boolean; minor: boolean;
}) {
  const version = template.versions.at(-1)!;
  const lib = engine();
  const fields = lib.mergeFields({
    participant: { name: opts.hideNames ? (opts.minor ? 'the student' : 'the person signing') : opts.participantName },
    guardianName: opts.hideNames ? (opts.minor ? 'the parent or guardian signing below' : 'the person signing below') : opts.guardianName,
    locationId: opts.locationId,
    brand: brandForLocation(opts.locationId),
    date: chicagoToday(),
  });
  return {
    code: template.code,
    title: template.title,
    versionId: version.id,
    versionNumber: version.number,
    bodyHtml: lib.renderMarkup(version.body, fields),
    sections: version.sections.map(row => ({ title: row.title, bodyHtml: lib.renderMarkup(row.body, fields) })),
    consent: CONSENT,
    signerName: opts.hideNames ? '' : opts.guardianName,
    school: schoolName(opts.locationId),
  };
}

type PersonSign = {
  participantId: string;
  participantName: string;
  minor: boolean;
  guardianName: string;
  relationship: string;
  locationId: string;
  template: WaiverTemplate;
  subjectKind: string;
  subjectId: string;
};

async function storeEasy(db: Sql, people: PersonSign[], mark: ReturnType<typeof readMark>, meta: { ip?: string; userAgent?: string }) {
  const lib = engine();
  const signedAt = new Date().toISOString();
  const group = 'easy-' + signedAt.slice(0, 19).replace(/[-:T]/g, '');
  const records = people.map(person => {
    const version = person.template.versions.at(-1)!;
    const fields = lib.mergeFields({
      participant: { name: person.participantName },
      guardianName: person.guardianName,
      locationId: person.locationId,
      brand: brandForLocation(person.locationId),
      date: chicagoToday(),
    });
    const signedText = fillWaiver(person.template, fields);
    return {
      id: 'easy-' + person.participantId.replace(/-/g, '') + '-' + version.id.replace(/[^a-z0-9]/gi, '').slice(-12),
      templateCode: person.template.code,
      versionId: version.id,
      versionNumber: version.number,
      signedText,
      participantId: person.participantId,
      participantName: person.participantName,
      minor: person.minor,
      typedName: person.guardianName,
      drawnSignature: mark.drawnSignature,
      relationship: person.minor ? person.relationship : '',
      guardianName: person.minor ? person.guardianName : '',
      signedAt,
      documentHash: lib.hashDocument({ ...version, body: signedText, sections: [] }, { participant_name: '', guardian_name: '', date: '', school: '', brand: '' }),
      consentText: CONSENT,
      signerGroupId: group,
      subjectKind: person.subjectKind,
      subjectId: person.subjectId,
      signatureMethod: mark.method,
      signerInitials: mark.initials,
    };
  });
  // hashDocument hashes plainWaiver(version). Rebuild the hash from the exact stored text.
  for (const record of records) {
    record.documentHash = (await import('node:crypto')).createHash('sha256').update(record.signedText).digest('hex');
  }
  const sealed = await storeSignedRecords(db, records, { ip: meta.ip || '127.0.0.1', userAgent: meta.userAgent || 'unknown' });
  for (const record of records) {
    await db.query(
      `update waiver_signed_records
          set signature_method = $2, signer_initials = $3
        where id = $1`,
      [record.id, record.signatureMethod, record.signerInitials],
    );
  }
  return sealed;
}

function ageYears(birth: string | null, today: string): number | null {
  if (!birth || !/^\d{4}-\d{2}-\d{2}$/.test(birth)) return null;
  const [y, m, d] = birth.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  let age = ty - y;
  if (tm < m || (tm === m && td < d)) age -= 1;
  return age;
}

/** Who signs. Where two parents each pay their own part, it is the one who is here, and never the other one. */
async function guardianOf(db: Sql, familyId: string, actor: Actor): Promise<string> {
  const mine = await payerOf(db, actor, familyId);
  if (mine.split) {
    const self = mine.selfId ? (await db.query(`select first_name, last_name from guardians where id = $1`, [mine.selfId])).rows[0] : null;
    return self ? [self.first_name, self.last_name].filter(Boolean).join(' ') : '';
  }
  const row = (await db.query(
    `select g.first_name, g.last_name from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = $1 order by gf.role = 'payer' desc, g.first_name limit 1`,
    [familyId],
  )).rows[0];
  return row ? [row.first_name, row.last_name].filter(Boolean).join(' ') : '';
}

export async function familyWaiverStatus(pool: SqlPool, actor: Actor) {
  if (actor.role !== 'guardian' && actor.role !== 'member') throw new CrmError(403, 'forbidden', 'Sign in to your family account.');
  const on = await easySignEnabled(pool);
  const members = (await pool.query(
    `select id, family_id, first_name, last_name, birth_date::text as birth_date, location_id
       from members
      where family_id = any($1::uuid[]) and ($2::uuid is null or id = $2)
      order by first_name`,
    [actor.familyIds, actor.role === 'member' ? actor.memberId : null],
  )).rows;
  const students = [];
  for (const member of members) {
    const locationId = String(member.location_id);
    const template = await currentTemplate(pool, locationId, membershipCode(locationId));
    const signed = template ? await signedCurrent(pool, String(member.id), template) : true;
    const guardianName = await guardianOf(pool, String(member.family_id), actor);
    const minor = (ageYears(member.birth_date, chicagoToday()) ?? 0) < 18;
    students.push({
      memberId: String(member.id),
      firstName: String(member.first_name),
      lastName: String(member.last_name || ''),
      locationId,
      needsSign: on && !!template && !signed,
      signed: !!template && signed,
      waiver: on && template && !signed ? easyWaiverView(template, {
        locationId, participantName: `${member.first_name} ${member.last_name || ''}`.trim(), guardianName: guardianName || 'Parent', minor,
      }) : null,
      signerName: guardianName,
      minor,
    });
  }
  return { on, students, sends: false };
}

export async function signFamilyWaivers(pool: SqlPool, actor: Actor, body: Record<string, unknown>, meta: { ip?: string; userAgent?: string }) {
  if (!(await easySignEnabled(pool))) throw new CrmError(409, 'waiver_off', 'Waiver signing is not turned on.');
  if (actor.role !== 'guardian' && actor.role !== 'member') throw new CrmError(403, 'forbidden', 'Sign in to your family account.');
  const ids = (Array.isArray(body.memberIds) ? body.memberIds : []).map(id => assertUuid(String(id)));
  if (!ids.length) throw new CrmError(400, 'bad_sign', 'Choose who is signing.');
  const mark = readMark(body as EasySignature);
  await withTx(pool, async db => {
    const people: PersonSign[] = [];
    for (const id of ids) {
      const member = (await db.query(
        `select id, family_id, first_name, last_name, birth_date::text as birth_date, location_id from members where id = $1 for update`,
        [id],
      )).rows[0];
      if (!member || !actor.familyIds.includes(String(member.family_id))) throw new CrmError(404, 'not_found', 'Not found.');
      if (actor.role === 'member' && actor.memberId !== id) throw new CrmError(404, 'not_found', 'Not found.');
      const locationId = String(member.location_id);
      const template = await currentTemplate(db, locationId, membershipCode(locationId));
      if (!template) throw new CrmError(409, 'example_text', 'The school’s waiver is not ready yet.');
      if (body.versionId && body.versionId !== template.versions.at(-1)!.id) throw new CrmError(409, 'text_changed', 'The waiver wording changed. Open it again before signing.');
      if (await signedCurrent(db, id, template)) continue;
      const guardianName = (await guardianOf(db, String(member.family_id), actor)) || String(body.signerName || '').trim();
      if (guardianName.split(' ').filter(Boolean).length < 2) throw new CrmError(400, 'guardian_required', 'The parent or guardian name is missing from the family record.');
      const minor = (ageYears(member.birth_date, chicagoToday()) ?? 0) < 18;
      const participantName = `${member.first_name} ${member.last_name || ''}`.trim();
      people.push({
        participantId: id,
        participantName,
        minor,
        guardianName: minor ? guardianName : participantName,
        relationship: 'Parent',
        locationId,
        template,
        subjectKind: 'membership',
        subjectId: id,
      });
    }
    if (!people.length) return;
    await storeEasy(db, people, mark, meta);
  });
  return { persisted: true, sends: false };
}

/** Members who still need the current membership waiver. Empty while the switch is off. */
export async function membersNeedingEasyWaiver(db: Sql, memberIds: string[]): Promise<string[]> {
  if (!(await easySignEnabled(db)) || !memberIds.length) return [];
  const missing: string[] = [];
  for (const id of memberIds) {
    const member = (await db.query(`select location_id from members where id = $1`, [id])).rows[0];
    if (!member) continue;
    const template = await currentTemplate(db, String(member.location_id), membershipCode(String(member.location_id)));
    if (template && !(await signedCurrent(db, id, template))) missing.push(id);
  }
  return missing;
}

export async function trialWaiverNeeded(db: Sql, locationId: string, leads: Array<{ id: string }>): Promise<boolean> {
  if (!(await easySignEnabled(db))) return false;
  const template = await currentTemplate(db, locationId, 'trial_class');
  if (!template) return false;
  for (const lead of leads) {
    if (!(await signedCurrent(db, lead.id, template))) return true;
  }
  return leads.length === 0;
}

export async function publicTrialWaiver(db: Sql, locationId: string) {
  if (!(await easySignEnabled(db))) return { on: false, sign: false };
  const template = await currentTemplate(db, locationId, 'trial_class');
  if (!template) return { on: true, sign: false, ready: false };
  return {
    on: true,
    sign: true,
    ready: true,
    waiver: easyWaiverView(template, { locationId, participantName: '', guardianName: '', hideNames: true, minor: true }),
  };
}

export async function signTrialLeads(db: Sql, input: {
  locationId: string;
  leads: Array<{ id: string; name: string; minor: boolean }>;
  guardianName: string;
  signature: EasySignature;
  ip?: string;
  userAgent?: string;
}) {
  const template = await currentTemplate(db, input.locationId, 'trial_class');
  if (!template) throw new CrmError(409, 'example_text', 'You can sign the waiver when you arrive.');
  if (input.signature.versionId && input.signature.versionId !== template.versions.at(-1)!.id) {
    throw new CrmError(409, 'text_changed', 'The waiver wording changed. Read it again before signing.');
  }
  const mark = readMark(input.signature);
  const people: PersonSign[] = [];
  for (const lead of input.leads) {
    if (await signedCurrent(db, lead.id, template)) continue;
    people.push({
      participantId: lead.id,
      participantName: lead.name,
      minor: lead.minor,
      guardianName: input.guardianName,
      relationship: 'Parent',
      locationId: input.locationId,
      template,
      subjectKind: 'trial',
      subjectId: lead.id,
    });
  }
  if (!people.length) return;
  await storeEasy(db, people, mark, { ip: input.ip, userAgent: input.userAgent });
  for (const person of people) {
    const [first, ...rest] = person.guardianName.split(' ');
    await db.query(
      `insert into lead_waivers (lead_id, waiver_version, signer_name, signed_on, minor, first_name, last_name, guardian_first_name, guardian_last_name, signature_data, signed_by_guardian_name)
       values ($1, $2, $3, $4::date, $5, $6, nullif($7, ''), $8, $9, $10, $11)`,
      [person.participantId, person.template.versions.at(-1)!.id, person.guardianName, chicagoToday(), person.minor, person.participantName.split(' ')[0], person.participantName.split(' ').slice(1).join(' '), person.minor ? first : null, person.minor ? rest.join(' ') : null, mark.drawnSignature, person.minor ? person.guardianName : null],
    );
  }
}

export async function matchedTrialLeads(db: Sql, locationId: string, email: string, phone: string, students: Array<{ first: string }>) {
  const rows = (await db.query(
    `select id, first_name, child_name from leads
      where location_id = $1 and lower(email) = $2 and phone = $3 and pipeline_status not in ('lost', 'converted')`,
    [locationId, email, phone],
  )).rows;
  return students.map(student => {
    const found = rows.find(row => String(row.first_name || row.child_name || '').toLowerCase().startsWith(student.first.toLowerCase()));
    return found ? { id: String(found.id) } : null;
  });
}

export function isFamilyWaiverPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'waivers') return false;
  if (method === 'GET' && parts.length === 3) return true;
  if (method === 'POST' && parts.length === 4 && parts[3] === 'sign') return true;
  if (method === 'GET' && parts.length === 5 && parts[3] === 'signed') return true;
  return false;
}

const sameName = (a: unknown, b: unknown) => String(a ?? '').trim().replace(/\s+/g, ' ').toLowerCase() === String(b ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * A signed copy for one login. Where two people pay, or did, the name, the text, and the signature are
 * only for whoever signed: the parent with that name, or an adult student. Everybody else reads that it
 * is signed, and on which day.
 */
async function signedFor(db: Sql, actor: Actor, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const scope = await payerOf(db, actor, String(row.family_id));
  if (!scope.split) return row;
  const adult = actor.role === 'member' && row.minor === false && actor.memberId === String(row.participant_id);
  const me = scope.selfId ? await guardianOf(db, String(row.family_id), actor) : '';
  if (adult || (me && sameName(me, row.typed_name))) return row;
  return { id: row.id, participant_id: row.participant_id, participant_name: row.participant_name, signed_on: chicagoToday(new Date(row.signed_at as string)) };
}

export async function handleFamilyWaivers(input: {
  method: string; parts: string[]; actor: Actor; body: Record<string, unknown>; pool: SqlPool; clientIp?: string; userAgent?: string;
}) {
  try {
    if (input.method === 'GET' && input.parts.length === 3) return { status: 200, body: await familyWaiverStatus(input.pool, input.actor) };
    if (input.method === 'POST') {
      return { status: 201, body: await signFamilyWaivers(input.pool, input.actor, input.body, { ip: input.clientIp, userAgent: input.userAgent }) };
    }
    const id = input.parts[4];
    const row = (await input.pool.query(
      `select r.id, r.participant_id, r.participant_name, r.typed_name, r.signed_text, r.signed_at, r.version_id, r.signature_method, r.signer_initials, r.drawn_signature, r.photo_opt_out, r.minor, m.family_id
         from waiver_signed_records r join members m on m.id::text = r.participant_id
        where r.id = $1`,
      [id],
    )).rows[0];
    if (!row || !input.actor.familyIds.includes(String(row.family_id))) throw new CrmError(404, 'not_found', 'Not found.');
    const { minor: _minor, ...signature } = await signedFor(input.pool, input.actor, row);
    return { status: 200, body: { signature, persisted: true } };
  } catch (err) {
    rethrowDb(err);
  }
}

export async function staffSignedCopy(pool: Sql, actor: Actor, id: string) {
  const row = (await pool.query(
    `select r.*, m.location_id as member_location, l.location_id as lead_location
       from waiver_signed_records r
       left join members m on m.id::text = r.participant_id
       left join leads l on l.id::text = r.participant_id
      where r.id = $1`,
    [id],
  )).rows[0];
  if (!row) return null;
  const school = row.member_location || row.lead_location;
  if (school && !canSeeLocation(actor, String(school))) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

export { CONSENT as EASY_CONSENT };
