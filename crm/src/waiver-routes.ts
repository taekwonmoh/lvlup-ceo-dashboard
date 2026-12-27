/**
 * Waiver routes.
 *
 * The in-memory engine still previews every signature. Two stores sit behind
 * flags that default off:
 *   WAIVER_SIGN_PERSIST_ENABLED writes waiver_signatures with dry_run=true.
 *     That table's check keeps those rows as previews.
 *   WAIVER_BINDING_ENABLED writes waiver_signed_records with dry_run=false:
 *     exact text, typed name, drawn signature, relationship, time, IP,
 *     user agent, hashes, and the PDF. No pool means the route refuses
 *     instead of pretending the signature was saved.
 * WAIVER_ENFORCEMENT_ENABLED stays off. Nothing here sends a message or
 * blocks a booking, and nothing here opens a live database on its own.
 */
import '../ui/waivers.js';
import type { Actor } from './auth.ts';
import { assertStaff, canSeeLocation } from './auth.ts';
import { CrmError } from './errors.ts';
import { LOCATION_IDS } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { assertPublicWriteLimits, type PublicGuardEnv } from './public-guard.ts';
import { rethrowDb, type Sql, type SqlPool } from './query.ts';
import { isOwnerActor } from './staff-access.ts';
import { isExampleText, loadWaiverText } from './waiver-text.ts';
import {
  bindingEnabled,
  bindingIp,
  renderWaiverPdf,
  sealBindingRecord,
  validateImportAttachment,
  type BindingRecord,
  type BindingSource,
} from './waiver-record.ts';

export type WaiverEnv = {
  WAIVER_ENFORCEMENT_ENABLED?: string;
  WAIVER_SIGN_PERSIST_ENABLED?: string;
  WAIVER_BINDING_ENABLED?: string;
};

/** Persist each engine signature record as a dry_run row. Idempotent on id. */
async function persistSignatures(pool: SqlPool, records: Array<Record<string, unknown>>): Promise<number> {
  let written = 0;
  for (const r of records) {
    // The engine always sets dry_run true + a sample/doc IP + consent true, which
    // the waiver_signatures CHECKs require. We pass those values straight through
    // rather than inventing binding ones, so the preview guard can never be
    // violated from here.
    const res = await pool.query(
      `insert into waiver_signatures (
         id, template_code, version_id, version_number, subject_kind, subject_id,
         participant_id, participant_name, minor, guardian_name, relationship, method,
         signature_data, initials, checks, consent_accepted, consent_text, signed_at,
         ip_address, user_agent, document_hash, signer_group_id, html_record, dry_run
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23, true)
       on conflict (id) do nothing
       returning id`,
      [
        String(r.id), String(r.templateCode), String(r.versionId), Number(r.versionNumber),
        String(r.subjectKind), String(r.subjectId), String(r.participantId), String(r.participantName),
        r.minor === true, String(r.guardianName || ''), String(r.relationship || ''), String(r.method),
        String(r.signatureData || ''), JSON.stringify(r.initials || {}), JSON.stringify(r.checks || {}),
        r.consentAccepted === true, String(r.consentText || ''), String(r.signedAt),
        String(r.ip || 'sample'), String(r.userAgent || 'sample'), String(r.documentHash || ''),
        String(r.signerGroupId || ''), r.html == null ? null : String(r.html),
      ],
    );
    written += res.rowCount || 0;
  }
  return written;
}

async function persistBinding(
  pool: Sql,
  sealed: Array<{ record: BindingRecord; pdfBytes: Uint8Array }>,
): Promise<number> {
  let written = 0;
  for (const item of sealed) {
    const r = item.record;
    const method = r.drawnSignature.startsWith('initials:') ? 'initials' : 'drawn';
    const initials = method === 'initials' ? r.drawnSignature.slice(9) : '';
    const res = await pool.query(
      `insert into waiver_signed_records (
         id, template_code, version_id, version_number, signed_text,
         participant_id, participant_name, minor, typed_name, drawn_signature,
         relationship, guardian_name, signed_at, ip_address, user_agent,
         document_hash, record_hash, consent_text, consent_accepted,
         pdf_sha256, pdf_bytes, signer_group_id, subject_kind, subject_id, dry_run,
         signature_method, signer_initials
       ) values (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,true,$19,$20,$21,$22,$23,false,$24,$25
       )
       on conflict (id) do nothing
       returning id`,
      [
        r.id, r.templateCode, r.versionId, r.versionNumber, r.signedText,
        r.participantId, r.participantName, r.minor, r.typedName, r.drawnSignature,
        r.relationship, r.guardianName, r.signedAt, r.ip, r.userAgent,
        r.documentHash, r.recordHash, r.consentText,
        r.pdfSha256, Buffer.from(item.pdfBytes), r.signerGroupId, r.subjectKind, r.subjectId,
        method, initials,
      ],
    );
    written += res.rowCount || 0;
  }
  return written;
}

/** Freeze each signature with its text, time and address, and write it. */
export async function storeSignedRecords(db: Sql, records: Array<Record<string, unknown>>, from: { ip: unknown; userAgent: unknown }) {
  const ip = bindingIp(from.ip);
  const userAgent = String(from.userAgent || 'unknown');
  const sealed = records.map(row => sealBindingRecord(sourceFrom(row), { ip, userAgent }));
  await persistBinding(db, sealed);
  return sealed;
}

function sourceFrom(row: Record<string, unknown>): BindingSource {
  return {
    id: String(row.id || ''),
    templateCode: String(row.templateCode || ''),
    versionId: String(row.versionId || ''),
    versionNumber: Number(row.versionNumber || 0),
    signedText: String(row.signedText || ''),
    participantId: String(row.participantId || ''),
    participantName: String(row.participantName || ''),
    minor: row.minor === true,
    typedName: String(row.typedName || ''),
    drawnSignature: String(row.drawnSignature || ''),
    relationship: String(row.relationship || ''),
    guardianName: String(row.guardianName || ''),
    signedAt: String(row.signedAt || ''),
    documentHash: String(row.documentHash || ''),
    consentText: String(row.consentText || ''),
    signerGroupId: String(row.signerGroupId || ''),
    subjectKind: String(row.subjectKind || 'membership'),
    subjectId: String(row.subjectId || row.participantId || ''),
  };
}

function pdfBytesOf(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return new Uint8Array(Buffer.from(value, 'latin1'));
  throw new CrmError(404, 'pdf_unavailable', 'That signed copy has no PDF.');
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * A signature that names a real student counts as that student's waiver. Only that family's own
 * login, or staff at the student's school, may send one. Everyone else signs by name.
 */
function namedSchools(body: Record<string, unknown>): string[] {
  const rows = [body, ...(Array.isArray(body.children) ? body.children : [])];
  return [...new Set(rows.flatMap(row => {
    const child = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    return [child.locationId, child.location_id];
  }).map(id => String(id ?? '').trim()).filter(Boolean))];
}

function signIds(body: Record<string, unknown>): string[] {
  const rows = [body, ...(Array.isArray(body.children) ? body.children : [])];
  return [...new Set(rows.flatMap(row => {
    const child = (row && typeof row === 'object' ? row : {}) as Record<string, any>;
    return [child.id, child.subjectId, child.memberId, child.leadId, child.bookingId, child.participantId, child.participant?.id, child.link];
  }).map(id => String(id ?? '').trim().toLowerCase()).filter(id => UUID.test(id)))];
}

/** The school comes from the member, lead, booking, or signed link. A browser school is never the source. */
async function schoolForSign(pool: SqlPool, body: Record<string, unknown>): Promise<string | null> {
  const ids = signIds(body);
  const schools = new Set<string>();
  if (ids.length) {
    const found = (await pool.query(
      `select location_id from members where id = any($1::uuid[])
       union
       select location_id from leads where id = any($1::uuid[])
       union
       select s.location_id from bookings b join class_sessions s on s.id = b.session_id where b.id = any($1::uuid[])`,
      [ids],
    )).rows;
    for (const row of found) if (row.location_id) schools.add(String(row.location_id));
  }
  if (schools.size > 1) throw new CrmError(400, 'bad_school', 'Sign one school at a time.');
  const trusted = schools.size === 1 ? [...schools][0] : null;
  const named = namedSchools(body);
  if (named.length > 1 || (named.length === 1 && named[0] !== trusted)) {
    throw new CrmError(409, 'school_mismatch', 'That waiver is for a different school. Open it again before signing.');
  }
  return trusted;
}

function assertCurrentVersions(body: Record<string, unknown>, templates: Array<{ code: string; versions: Array<{ id: string }> }>) {
  const asked: Array<{ code: string; versionId: string }> = [];
  if (body.versionId) asked.push({ code: String(body.templateCode || ''), versionId: String(body.versionId) });
  if (body.versions && typeof body.versions === 'object') {
    for (const [code, versionId] of Object.entries(body.versions as Record<string, unknown>)) asked.push({ code, versionId: String(versionId || '') });
  }
  for (const row of Array.isArray(body.children) ? body.children : []) {
    const child = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    if (child.versionId || child.version) asked.push({ code: String(child.templateCode || ''), versionId: String(child.versionId || child.version || '') });
  }
  for (const row of asked) {
    const current = templates.find(template => template.code === row.code)?.versions.at(-1)?.id;
    if (!row.versionId || !current || row.versionId !== current) {
      throw new CrmError(409, 'text_changed', 'The waiver wording changed. Open it again before signing.');
    }
  }
}

async function assertMaySignFor(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>): Promise<void> {
  const people = [body, ...(Array.isArray(body.children) ? body.children : [])].flatMap(row => {
    const child = (row && typeof row === 'object' ? row : {}) as Record<string, any>;
    return [child.id, child.subjectId, child.memberId, child.participantId, child.participant?.id];
  }).map(id => String(id ?? '').trim().toLowerCase()).filter(id => UUID.test(id));
  if (!people.length) return;
  const found = (await pool.query(`select family_id::text as family_id, location_id from members where id = any($1::uuid[])`, [[...new Set(people)]])).rows;
  const staff = actor?.role === 'staff' || actor?.role === 'admin';
  const mine = (row: Record<string, unknown>) => !!actor && (staff ? canSeeLocation(actor, String(row.location_id)) : actor.familyIds.includes(String(row.family_id)));
  if (!found.every(mine)) throw new CrmError(403, 'sign_in_to_sign', 'Sign in to your family’s account to sign for this student, or sign at the front desk. Nothing was signed.');
}

type SignatureOverlay = {
  id?: string;
  template_code?: string;
  version_id?: string;
  version_number?: number;
  participant_id?: string;
  subject_id?: string;
  subject_kind?: string;
};

async function bindingOverlays(pool: SqlPool | undefined, env: WaiverEnv | undefined): Promise<SignatureOverlay[]> {
  if (!bindingEnabled(env) || !pool) return [];
  const res = await pool.query(
    `select id, template_code, version_id, version_number, participant_id, subject_id, subject_kind
       from waiver_signed_records`,
  );
  return res.rows as SignatureOverlay[];
}

function applyOverlays(state: WaiverState, rows: SignatureOverlay[]): WaiverState {
  for (const row of rows) {
    state.signatures.push({
      id: row.id,
      templateCode: row.template_code,
      versionId: row.version_id,
      versionNumber: Number(row.version_number || 0),
      participantId: row.participant_id,
      subjectId: row.subject_id,
      subjectKind: row.subject_kind || 'membership',
    });
  }
  return state;
}

type WaiverEngine = {
  FLAGS: Record<string, unknown>;
  seed: () => WaiverState;
  people: () => Array<{ id: string; first: string; last: string; role: string }>;
  personById: (id: string) => Record<string, unknown> | null;
  templateByCode: (code: string, state?: WaiverState) => Record<string, unknown> | null;
  currentVersion: (template: Record<string, unknown>) => Record<string, unknown> | null;
  requiredWaivers: (context: Record<string, unknown>, state?: WaiverState) => Record<string, unknown>;
  partyWaivers: (role: string, locationId: string, state?: WaiverState) => Record<string, unknown>;
  contextForPerson: (person: Record<string, unknown>) => Record<string, unknown>;
  documentsFor: (person: Record<string, unknown>, household: unknown[], state?: WaiverState) => Record<string, unknown>;
  signGroup: (input: Record<string, unknown>, state?: WaiverState) => { records: Array<Record<string, unknown>> };
  publishVersion: (state: WaiverState, code: string, input: Record<string, unknown>) => { version: { id: string; number: number } };
  memberWaiverStatus: (person: Record<string, unknown>, state?: WaiverState) => { status: string; missing: unknown[]; resign: unknown[]; satisfied: unknown[] };
  outstandingPeople: (state?: WaiverState) => Array<{ id: string; name: string; school: string; status: string; detail: string }>;
  toggleCell: (state: WaiverState, spec: Record<string, unknown>) => WaiverState;
  CONSENT: string;
};

type WaiverState = {
  templates: unknown[];
  rules: unknown[];
  overrides: unknown[];
  signatures: unknown[];
};

function engine(): WaiverEngine {
  const root = globalThis as typeof globalThis & { CrmWaivers?: WaiverEngine };
  if (!root.CrmWaivers) throw new CrmError(500, 'waivers_missing', 'Waiver library did not load.');
  return root.CrmWaivers;
}

function fail(err: unknown): never {
  if (err instanceof CrmError) throw err;
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code || '') : '';
  const message = err instanceof Error ? err.message : 'Waiver request failed.';
  // The waiver library's own codes are lowercase words and its messages are for people. Anything else is the database.
  if (/^[a-z][a-z_]*$/.test(code)) throw new CrmError(400, code, message);
  if (code) {
    console.error('waiver request failed', code);
    throw new CrmError(500, 'waiver_failed', 'That did not work. Try again in a minute.');
  }
  throw err instanceof Error ? err : new CrmError(400, 'bad_waiver', message);
}

function offline(body: Record<string, unknown>) {
  return { ...body, ...engine().FLAGS };
}

function requireStaff(actor: Actor | null) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

export function isPublicWaiverPath(method: string, parts: string[]) {
  if (parts[0] !== 'v1' || parts[1] !== 'public' || parts[2] !== 'waivers') return false;
  if (method === 'POST' && parts.length === 4 && (parts[3] === 'required' || parts[3] === 'sign')) return true;
  if (method === 'GET' && parts.length === 4 && parts[3] === 'documents') return true;
  if (method === 'GET' && parts.length === 5 && parts[3] === 'signed') return true;
  return false;
}

export function isWaiverPath(method: string, parts: string[]) {
  if (parts[0] !== 'v1' || parts[1] !== 'waivers') return false;
  if (method === 'GET' && parts.length === 3 && (parts[2] === 'templates' || parts[2] === 'rules' || parts[2] === 'documents' || parts[2] === 'outstanding' || parts[2] === 'status' || parts[2] === 'imports')) return true;
  if (method === 'GET' && parts.length === 4 && parts[2] === 'templates') return true;
  if (method === 'GET' && parts.length === 4 && parts[2] === 'signed') return true;
  if (method === 'POST' && parts.length === 3 && (parts[2] === 'templates' || parts[2] === 'required' || parts[2] === 'sign' || parts[2] === 'imports')) return true;
  if ((method === 'PATCH' || method === 'POST') && parts.length === 4 && parts[2] === 'templates') return true;
  if (method === 'PUT' && parts.length === 3 && parts[2] === 'rules') return true;
  return false;
}

function summary(template: Record<string, unknown>, api: WaiverEngine) {
  const version = api.currentVersion(template) || {};
  return {
    code: template.code,
    title: template.title,
    brand: template.brand,
    optional: template.optional === true,
    perSubject: template.perSubject === true,
    documentCodes: template.documentCodes || [],
    versionId: version.id || '',
    versionNumber: version.number || 0,
    requireResign: version.requireResign === true,
  };
}

export async function handleWaivers(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  search?: URLSearchParams;
  env?: WaiverEnv;
  pool?: SqlPool;
  clientIp?: string;
  public?: boolean;
}): Promise<{ status: number; body: unknown; text?: string; contentType?: string; bytes?: Uint8Array }> {
  const api = engine();
  const state = api.seed();
  const head = input.public ? input.parts[3] : input.parts[2];
  const memberId = String((input.search && input.search.get('memberId')) || input.body.memberId || '');
  try {
    if (!input.public) requireStaff(input.actor);
    if (input.method === 'GET' && head === 'templates' && input.parts.length === (input.public ? 4 : 3)) {
      const templates = (state.templates as Record<string, unknown>[]).map(row => summary(row, api));
      return { status: 200, body: offline({ templates }) };
    }
    if (input.method === 'GET' && head === 'templates') {
      const code = input.parts[input.public ? 4 : 3];
      const template = api.templateByCode(code, state);
      if (!template) throw new CrmError(404, 'unknown_template', 'That waiver is not in the library.');
      return { status: 200, body: offline({ template }) };
    }
    if (input.method === 'GET' && head === 'rules') {
      return { status: 200, body: offline({ rules: state.rules }) };
    }
    if (input.method === 'PUT' && head === 'rules') {
      const rules = Array.isArray(input.body.rules) ? input.body.rules : [];
      return { status: 200, body: offline({ rules, saved: false }) };
    }
    if ((input.method === 'POST' || input.method === 'PATCH') && head === 'templates' && input.parts.length >= 4) {
      const code = String(input.parts[3] || input.body.code || '');
      const published = api.publishVersion(state, code, input.body);
      return { status: 200, body: offline({ version: published.version, saved: false }) };
    }
    if (input.method === 'POST' && head === 'templates') {
      const code = String(input.body.code || '').trim();
      if (!/^[a-z][a-z0-9_]{1,40}$/.test(code)) throw new CrmError(400, 'bad_template', 'Use a short template code.');
      return { status: 200, body: offline({ template: { code, title: input.body.title || code }, saved: false }) };
    }
    if (input.method === 'POST' && head === 'required') {
      const context = (input.body.context && typeof input.body.context === 'object')
        ? input.body.context as Record<string, unknown>
        : input.body;
      if (bindingEnabled(input.env) && input.pool) {
        const locationId = await schoolForSign(input.pool, { ...input.body, ...context, children: context.participant ? [{ participant: context.participant, locationId: context.locationId }] : input.body.children }).catch(err => { throw rethrowDb(err); });
        const published = await loadWaiverText(input.pool, locationId).catch(err => { throw rethrowDb(err); });
        if (published.length) state.templates = published;
      }
      const pack = api.requiredWaivers(context, state);
      return { status: 200, body: offline(pack) };
    }
    if (input.method === 'POST' && head === 'sign') {
      // A family signs the wording the school published, not the built-in text.
      if (bindingEnabled(input.env) && input.pool) {
        const locationId = await schoolForSign(input.pool, input.body).catch(err => { throw rethrowDb(err); });
        const published = await loadWaiverText(input.pool, locationId).catch(err => { throw rethrowDb(err); });
        if (published.length) state.templates = published;
        const asked = (Array.isArray(input.body.children) ? input.body.children : []).map(row => String(row?.templateCode));
        if (published.some(row => asked.includes(row.code) && isExampleText(row))) {
          throw new CrmError(409, 'example_text', 'The school’s waiver is not ready yet. Call the school. Nothing was signed.');
        }
        if (published.length) assertCurrentVersions(input.body, published);
      }
      const stores = !!input.pool && (bindingEnabled(input.env) || input.env?.WAIVER_SIGN_PERSIST_ENABLED === '1');
      if (stores) {
        if (input.public) await assertPublicWriteLimits(input.pool!, input.env as PublicGuardEnv, { endpoint: 'waiver_sign', ip: input.clientIp, target: 'all', perTarget: 300 });
        await assertMaySignFor(input.pool!, input.actor, input.body);
      }
      // The time and the address are part of the record, so they come from here and not from the page.
      const signed = api.signGroup({ ...input.body, signedAt: new Date().toISOString(), date: chicagoToday(), ip: input.clientIp || '' }, state);
      const record = signed.records[0] || {};
      if (bindingEnabled(input.env)) {
        if (!input.pool) {
          throw new CrmError(503, 'database_unavailable', 'Waiver records are not saved because the database is not configured.');
        }
        const sealed = await storeSignedRecords(input.pool, signed.records, { ip: input.clientIp, userAgent: input.body.userAgent })
          .catch(err => { throw rethrowDb(err); });
        const first = sealed[0]?.record;
        return {
          status: 200,
          body: {
            signerGroupId: record.signerGroupId,
            records: sealed.map(item => item.record),
            html: record.html || '',
            persisted: true,
            dryRun: false,
            binding: true,
            enforced: false,
            sends: false,
            charges: false,
            pdfSha256: first?.pdfSha256 || '',
            pdfPath: first ? '/v1/waivers/signed/' + first.id + '?format=pdf' : '',
          },
        };
      }
      // Preview persistence: dry_run rows only. The binding flag above is the legal store.
      const persistOn = input.env?.WAIVER_SIGN_PERSIST_ENABLED === '1';
      let persisted = false;
      if (persistOn && input.pool) {
        try {
          await persistSignatures(input.pool, signed.records);
          persisted = true;
        } catch (err) { throw rethrowDb(err); }
      }
      return {
        status: 200,
        // offline() spreads the engine FLAGS (persisted:false among them), so set
        // our real persisted flag AFTER the spread or it gets clobbered.
        body: {
          ...offline({
            signerGroupId: record.signerGroupId,
            records: signed.records.map(row => ({ ...row, html: undefined })),
            html: record.html || '',
          }),
          persisted,
          dryRun: true,
          binding: false,
        },
      };
    }
    if (input.method === 'GET' && head === 'outstanding') {
      const overlays = await bindingOverlays(input.pool, input.env).catch(err => { throw rethrowDb(err); });
      const people = api.outstandingPeople(applyOverlays(state, overlays));
      const binding = bindingEnabled(input.env) && !!input.pool;
      return { status: 200, body: offline({ members: people, binding, dryRun: !binding }) };
    }
    if (input.method === 'GET' && head === 'status') {
      const person = api.personById(memberId);
      if (!person) throw new CrmError(404, 'unknown_member', 'That sample member is not in this preview.');
      const overlays = await bindingOverlays(input.pool, input.env).catch(err => { throw rethrowDb(err); });
      const view = api.memberWaiverStatus(person, applyOverlays(state, overlays));
      const binding = bindingEnabled(input.env) && !!input.pool;
      return {
        status: 200,
        body: offline({
          memberId,
          name: String(person.first || '') + ' ' + String(person.last || ''),
          status: view.status,
          missing: view.missing,
          resign: view.resign,
          satisfied: view.satisfied,
          binding,
          dryRun: !binding,
        }),
      };
    }
    if (input.method === 'GET' && head === 'imports') {
      if (!bindingEnabled(input.env) || !input.pool) {
        return { status: 200, body: offline({ imports: [], binding: false, dryRun: true }) };
      }
      const ref = String((input.search && input.search.get('memberId')) || '');
      try {
        const res = await input.pool.query(
          // The student's school when the copy has none. A copy with neither is for an owner.
          `select i.id, i.member_id, i.participant_ref, i.archive_key, i.content_sha256, i.label, i.signed_on, i.template_code, i.location_id
             from member_waiver_imports i left join members m on m.id = i.member_id
            where ($1 = '' or i.participant_ref = $1 or i.member_id::text = $1)
              and ($2::text[] is null or coalesce(m.location_id, i.location_id) = any($2::text[]))
            order by i.attached_at desc
            limit 50`,
          [ref, isOwnerActor(input.actor!) ? null : LOCATION_IDS.filter(id => canSeeLocation(input.actor!, id))],
        );
        return { status: 200, body: { imports: res.rows, binding: true, dryRun: false, enforced: false, sends: false } };
      } catch (err) { throw rethrowDb(err); }
    }
    if (input.method === 'POST' && head === 'imports') {
      const attachment = validateImportAttachment(input.body);
      if (!bindingEnabled(input.env)) {
        return { status: 200, body: offline({ attachment, saved: false, binding: false, dryRun: true }) };
      }
      if (!input.pool) {
        throw new CrmError(503, 'database_unavailable', 'Imported waivers are not saved because the database is not configured.');
      }
      const school = attachment.memberId
        ? (await input.pool.query(`select location_id from members where id = $1`, [attachment.memberId])).rows[0]?.location_id
        : attachment.locationId;
      if (!isOwnerActor(input.actor!) && !(school && canSeeLocation(input.actor!, String(school)))) {
        throw new CrmError(404, 'not_found', 'That student is not at a school on this login. Nothing was saved.');
      }
      try {
        const res = await input.pool.query(
          `insert into member_waiver_imports
             (member_id, location_id, participant_ref, source, archive_key, content_sha256, label, signed_on, template_code)
           values ($1, $2, $3, 'gymdesk', $4, $5, $6, $7, $8)
           returning id`,
          [
            attachment.memberId,
            attachment.locationId,
            attachment.memberId ? attachment.participantRef : attachment.participantRef,
            attachment.archiveKey,
            attachment.contentSha256,
            attachment.label,
            attachment.signedOn,
            attachment.templateCode,
          ],
        );
        return {
          status: 201,
          body: { id: res.rows[0]?.id || null, saved: true, binding: true, dryRun: false, enforced: false, sends: false },
        };
      } catch (err) { throw rethrowDb(err); }
    }
    if (input.method === 'GET' && head === 'documents') {
      const person = api.personById(memberId);
      if (!person) throw new CrmError(404, 'unknown_member', 'That sample member is not in this preview.');
      const household = person.role === 'parent' ? api.people() : [person];
      return { status: 200, body: offline({ memberId, documents: api.documentsFor(person, household, state) }) };
    }
    if (input.method === 'GET' && head === 'signed') {
      const id = input.parts[input.parts.length - 1];
      const wantPdf = !!(input.search && input.search.get('format') === 'pdf');
      if (!input.public && input.pool) {
        try {
          const stored = await input.pool.query(
            `select r.id, r.pdf_bytes, r.participant_name, r.version_id, r.record_hash, r.document_hash, r.minor, r.relationship, r.typed_name, r.signed_text, r.signed_at, r.signature_method, r.signer_initials, r.drawn_signature, r.photo_opt_out, coalesce(m.location_id, l.location_id) as location_id
               from waiver_signed_records r
               left join members m on m.id::text = r.participant_id
               left join leads l on l.id::text = r.participant_id
              where r.id = $1`,
            [id],
          );
          const row = stored.rows[0] as Record<string, unknown> | undefined;
          if (row?.location_id && !canSeeLocation(input.actor!, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
          if (row) {
            if (wantPdf) {
              const bytes = pdfBytesOf(row.pdf_bytes);
              return {
                status: 200,
                body: { id },
                bytes,
                contentType: 'application/pdf',
              };
            }
            return {
              status: 200,
              body: {
                signature: { ...row, pdf_bytes: undefined },
                binding: true,
                dryRun: false,
                enforced: false,
                persisted: true,
              },
            };
          }
        } catch (err) { throw rethrowDb(err); }
      }
      const record = (state.signatures as Array<Record<string, unknown>>).find(row => row.id === id);
      if (!record) throw new CrmError(404, 'unknown_signature', 'That signed copy is not in the sample library.');
      const template = api.templateByCode(String(record.templateCode), state);
      const version = template ? api.currentVersion(template) : null;
      const text = record.html ? String(record.html) : '';
      if (wantPdf && record.recordHash && record.signedText && record.drawnSignature && record.typedName) {
        const preview = {
          ...sourceFrom(record),
          ip: String(record.ip || '203.0.113.10'),
          userAgent: String(record.userAgent || 'unknown'),
          recordHash: String(record.recordHash),
          pdfSha256: '',
          dryRun: false as const,
          binding: true as const,
        };
        const bytes = renderWaiverPdf(preview);
        return { status: 200, body: { id }, bytes, contentType: 'application/pdf' };
      }
      if (wantPdf) throw new CrmError(404, 'pdf_unavailable', 'That preview copy has no PDF yet.');
      if (input.search && input.search.get('format') === 'html' && text) {
        return { status: 200, body: offline({ id }), text, contentType: 'text/html; charset=utf-8' };
      }
      return { status: 200, body: offline({ signature: record, versionId: version && version.id }) };
    }
    throw new CrmError(404, 'not_found', 'That waiver route is not in this preview.');
  } catch (err) {
    fail(err);
  }
}
