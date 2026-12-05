/**
 * Waiver routes.
 *
 * Reads and the role checks run through the in-memory engine. SIGNING can now
 * PERSIST the engine's signature record to waiver_signatures when
 * WAIVER_SIGN_PERSIST_ENABLED is on. Those rows are written dry_run=true: the
 * table's CHECK (dry_run = true) is a deliberate preview guard, so these are
 * durable, queryable, auditable PREVIEW signatures — never binding. Making them
 * binding is a go-live step (relaxing that CHECK + certification) and is NOT
 * done here. No route sends a message or blocks a booking; WAIVER_ENFORCEMENT_ENABLED
 * stays off.
 */
import '../ui/waivers.js';
import type { Actor } from './auth.ts';
import { assertStaff } from './auth.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql, type SqlPool } from './query.ts';

export type WaiverEnv = { WAIVER_ENFORCEMENT_ENABLED?: string; WAIVER_SIGN_PERSIST_ENABLED?: string };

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
  if (code) throw new CrmError(400, code, message);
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
  if (method === 'GET' && parts.length === 3 && (parts[2] === 'templates' || parts[2] === 'rules' || parts[2] === 'documents')) return true;
  if (method === 'GET' && parts.length === 4 && parts[2] === 'templates') return true;
  if (method === 'GET' && parts.length === 5 && parts[2] === 'signed') return true;
  if (method === 'POST' && parts.length === 3 && (parts[2] === 'templates' || parts[2] === 'required' || parts[2] === 'sign')) return true;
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
  public?: boolean;
}): Promise<{ status: number; body: unknown; text?: string; contentType?: string }> {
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
      const pack = api.requiredWaivers(context, state);
      return { status: 200, body: offline(pack) };
    }
    if (input.method === 'POST' && head === 'sign') {
      const signed = api.signGroup(input.body, state);
      const record = signed.records[0] || {};
      // Gated persistence: write the engine's records as dry_run signatures.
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
        },
      };
    }
    if (input.method === 'GET' && head === 'documents') {
      const person = api.personById(memberId);
      if (!person) throw new CrmError(404, 'unknown_member', 'That sample member is not in this preview.');
      const household = person.role === 'parent' ? api.people() : [person];
      return { status: 200, body: offline({ memberId, documents: api.documentsFor(person, household, state) }) };
    }
    if (input.method === 'GET' && head === 'signed') {
      const id = input.parts[input.parts.length - 1];
      const record = (state.signatures as Array<Record<string, unknown>>).find(row => row.id === id);
      if (!record) throw new CrmError(404, 'unknown_signature', 'That signed copy is not in the sample library.');
      const template = api.templateByCode(String(record.templateCode), state);
      const version = template ? api.currentVersion(template) : null;
      const text = record.html ? String(record.html) : '';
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
