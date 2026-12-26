/**
 * Waivers for real members: who still needs one, signing at the desk, the owner's switches,
 * and the school's own wording. A signature is stored with the exact text that was on the
 * screen, and nothing is called signed until that row is written.
 */
import '../ui/waivers.js';
import { assertAdmin, assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { evaluateCoverage, loadCoverageInput, type MemberCoverage } from './waiver-coverage.ts';
import { loadWaiverSettings, waiverEnforcementEnabled, waiverStatusBlocks } from './waiver-enforcement.ts';
import { storeSignedRecords, type WaiverEnv } from './waiver-routes.ts';
import { loadMembershipSignatures } from './waiver-signatures.ts';
import {
  WAIVER_TEXT_MAX, isExampleText, isLvlupWaiverSchool, isSchoolWaiver, loadWaiverLibrary, loadWaiverText,
  schoolTexts, type WaiverTemplate, type WaiverVersion,
} from './waiver-text.ts';

type SignEngine = {
  isMinor: (person: Record<string, unknown>) => boolean;
  signGroup: (input: Record<string, unknown>, state: Record<string, unknown>) => { records: Array<Record<string, unknown>> };
};

const CONTACT = /(?:tel|sms):|(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/i;

export function isMemberWaiverPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'waivers') return false;
  if (parts[2] === 'missing') return method === 'GET' && parts.length === 3;
  if (parts[2] === 'settings') return (method === 'GET' || method === 'PUT') && parts.length === 3;
  if (parts[2] === 'text') return (method === 'GET' && parts.length === 3) || (method === 'PUT' && parts.length === 4);
  if (parts[2] === 'member' && parts[3]) return (method === 'GET' && parts.length === 4) || (method === 'POST' && parts.length === 5 && parts[4] === 'sign');
  return false;
}

export async function handleMemberWaivers(input: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor; body: Record<string, any>;
  env: WaiverEnv; pool: SqlPool; clientIp?: string;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, body, pool, env } = input;
  assertStaff(actor);
  try {
    if (parts[2] === 'missing') return await missingList(pool, actor, env, input.search.get('locationId') || '');
    if (parts[2] === 'settings') return method === 'GET' ? await readSettings(pool, env) : await saveSettings(pool, actor, env, body);
    if (parts[2] === 'text') return method === 'GET' ? { status: 200, body: { templates: (await loadWaiverLibrary(pool)).map(textView), textMax: WAIVER_TEXT_MAX } } : await publishText(pool, actor, parts[3], body);
    const memberId = assertUuid(parts[3]);
    if (method === 'GET') return await memberView(pool, actor, env, memberId);
    return await signAtDesk(pool, actor, memberId, body, input.clientIp);
  } catch (err) {
    rethrowDb(err);
  }
}

async function readSettings(pool: Sql, env: WaiverEnv) {
  const settings = await loadWaiverSettings(pool);
  return { status: 200, body: { ...settings, checking: waiverEnforcementEnabled(env) && !settings.paused } };
}

async function saveSettings(pool: SqlPool, actor: Actor, env: WaiverEnv, body: Record<string, any>) {
  assertAdmin(actor);
  if (typeof body.paused !== 'boolean' || typeof body.acceptOlder !== 'boolean') throw new CrmError(400, 'bad_settings', 'Choose yes or no for each setting.');
  await withTx(pool, async client => {
    const before = await loadWaiverSettings(client);
    await client.query(
      `insert into waiver_settings (id, paused, accept_older, updated_by, updated_at) values (true, $1, $2, $3, now())
       on conflict (id) do update set paused = excluded.paused, accept_older = excluded.accept_older, updated_by = excluded.updated_by, updated_at = now()`,
      [body.paused, body.acceptOlder, actor.email || null],
    );
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, detail) values ($1, 'waiver_settings_saved', 'waiver_settings', $2::jsonb)`,
      [actor.email || null, JSON.stringify({ before, after: { paused: body.paused, acceptOlder: body.acceptOlder } })],
    );
  });
  return await readSettings(pool, env);
}

async function missingList(pool: SqlPool, actor: Actor, env: WaiverEnv, locationId: string) {
  if (locationId && !canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const [settings, input] = await Promise.all([loadWaiverSettings(pool), loadCoverageInput(pool, locationId || null, null)]);
  input.members = input.members.filter(row => canSeeLocation(actor, row.locationId));
  const report = evaluateCoverage(input);
  const open = report.members.filter(row => row.status === 'missing' || row.status === 'needs_resign');
  const names = new Map((await pool.query(
    `select id, first_name, last_name from members where id = any($1::uuid[])`, [open.map(row => row.memberId)],
  )).rows.map(row => [String(row.id), { firstName: String(row.first_name), lastName: String(row.last_name) }]));
  const last = new Map<string, string>();
  for (const row of input.signatures as Array<{ memberId: string; signedOn?: string | null }>) {
    if (row.signedOn && row.signedOn > (last.get(row.memberId) || '')) last.set(row.memberId, row.signedOn);
  }
  return {
    status: 200,
    body: {
      active: report.counts.total,
      signed: report.counts.covered,
      checking: waiverEnforcementEnabled(env) && !settings.paused,
      settings,
      members: open.map(row => ({
        memberId: row.memberId, ...names.get(row.memberId)!, locationId: row.locationId,
        older: row.status === 'needs_resign', lastSignedOn: last.get(row.memberId) || null,
        blocked: waiverStatusBlocks(row.status, settings),
      })).sort((a, b) => (a.lastName + a.firstName).localeCompare(b.lastName + b.firstName)),
    },
  };
}

async function visibleMember(db: Sql, actor: Actor, memberId: string, lock = false) {
  const row = (await db.query(
    `select id, first_name, last_name, birth_date::text as birth_date, location_id, family_id from members where id = $1${lock ? ' for update' : ''}`,
    [memberId],
  )).rows[0];
  if (!row || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

function signView(template: WaiverTemplate) {
  const version = template.versions.at(-1)!;
  return {
    code: template.code, title: template.title, brand: template.brand, versionId: version.id, versionNumber: version.number, body: version.body, sections: version.sections,
    sample: isExampleText(template),
  };
}

function textView(template: WaiverTemplate) {
  const shared = template.versions.filter(row => !row.locationId);
  const version = (shared.length ? shared : template.versions).at(-1)!;
  const view = {
    code: template.code, title: template.title, brand: template.brand, versionId: version.id, versionNumber: version.number, body: version.body, sections: version.sections,
    sample: isExampleText({ ...template, versions: shared.length ? shared : template.versions }),
    perSchool: isSchoolWaiver(template.code),
  };
  return isSchoolWaiver(template.code) ? { ...view, schools: schoolTexts(template) } : view;
}

async function coverageOf(db: Sql, memberId: string): Promise<{ coverage: MemberCoverage | null; signed: Awaited<ReturnType<typeof loadMembershipSignatures>> }> {
  const input = await loadCoverageInput(db, null, null, memberId);
  return { coverage: evaluateCoverage(input).members[0] || null, signed: input.signatures as Awaited<ReturnType<typeof loadMembershipSignatures>> };
}

const isOpen = (status: string) => status === 'missing' || status === 'needs_resign';

async function memberView(pool: SqlPool, actor: Actor, env: WaiverEnv, memberId: string) {
  const member = await visibleMember(pool, actor, memberId);
  const [settings, { coverage, signed }, templates, guardians] = [
    await loadWaiverSettings(pool),
    await coverageOf(pool, memberId),
    await loadWaiverText(pool, String(member.location_id)),
    (await pool.query(
      `select g.first_name, g.last_name from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1 order by gf.role = 'payer' desc, g.first_name`,
      [member.family_id],
    )).rows,
  ];
  const status = coverage?.status || 'not_applicable';
  return {
    status: 200,
    body: {
      member: { id: memberId, firstName: member.first_name, lastName: member.last_name, birthDate: member.birth_date, locationId: member.location_id },
      today: chicagoToday(),
      status,
      blocked: waiverEnforcementEnabled(env) && !settings.paused && waiverStatusBlocks(status, settings),
      guardians: guardians.map(row => [row.first_name, row.last_name].filter(Boolean).join(' ')).filter(Boolean),
      needs: (coverage?.templates || []).filter(row => isOpen(row.status)).flatMap(row => templates.filter(t => t.code === row.templateCode).map(signView)),
      signed: signed.map(row => ({
        title: templates.find(t => t.code === row.templateCode)?.title || 'Waiver', signedOn: row.signedOn, recordId: row.recordId,
      })).sort((a, b) => String(b.signedOn).localeCompare(String(a.signedOn))),
    },
  };
}

/** The student, the school, and who counts as a child all come from the server, not the tablet. */
async function signAtDesk(pool: SqlPool, actor: Actor, memberId: string, body: Record<string, any>, clientIp?: string) {
  const engine = (globalThis as { CrmWaivers?: SignEngine }).CrmWaivers!;
  const today = chicagoToday();
  await withTx(pool, async client => {
    const member = await visibleMember(client, actor, memberId, true);
    const { coverage } = await coverageOf(client, memberId);
    const due = (coverage?.templates || []).filter(row => isOpen(row.status));
    if (!due.length) throw new CrmError(409, 'already_signed', 'This waiver is already signed.');
    const templates = await loadWaiverText(client, String(member.location_id));
    if (due.some(row => templates.some(t => t.code === row.templateCode && isExampleText(t)))) {
      throw new CrmError(409, 'example_text', 'Ask the owner to add the school’s waiver first. Nothing was signed.');
    }
    const seen = body.versions && typeof body.versions === 'object' ? body.versions : {};
    for (const row of due) {
      if (seen[row.templateCode] !== row.currentVersionId) throw new CrmError(409, 'text_changed', 'The waiver wording changed. Open it again before signing.');
    }
    const person = { birthDate: member.birth_date || '', today, minor: body.adult !== true };
    const minor = engine.isMinor(person);
    let records: Array<Record<string, unknown>>;
    try {
      records = engine.signGroup({
        guardianName: body.guardianName, relationship: body.relationship, typedName: body.typedName, method: 'drawn', points: body.points,
        consent: body.consent === true, userAgent: body.userAgent, signedAt: new Date().toISOString(), date: today, desk: true,
        locationId: member.location_id, brand: coverage!.brand,
        children: due.map(row => ({
          participant: { id: memberId, name: `${member.first_name} ${member.last_name}`, ...person, minor },
          templateCode: row.templateCode, initials: body.initials?.[row.templateCode], checks: body.checks?.[row.templateCode],
          subjectKind: 'membership', subjectId: memberId,
        })),
      }, { templates, rules: [], overrides: [], signatures: [] }).records;
    } catch (err) {
      if (err instanceof Error && 'code' in err) throw new CrmError(400, String(err.code), err.message);
      throw err;
    }
    await storeSignedRecords(client, records, { ip: clientIp, userAgent: body.userAgent });
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'waiver_signed_at_desk', 'member', $2, $3)`,
      [actor.email || null, memberId, member.location_id],
    );
  });
  return { status: 201, body: { persisted: true } };
}

async function publishText(pool: SqlPool, actor: Actor, code: string, body: Record<string, any>) {
  assertAdmin(actor);
  const text = String(body.body || '').trim();
  if (text.length < 40 || text.length > WAIVER_TEXT_MAX) throw new CrmError(400, 'bad_text', 'The waiver needs between 40 and 20,000 characters.');
  const locationId = body.locationId == null || body.locationId === '' ? null : String(body.locationId);
  if (locationId && (!isSchoolWaiver(code) || !isLvlupWaiverSchool(locationId))) {
    throw new CrmError(400, 'bad_school', 'Only a LVLUP school can have its own trial or membership wording.');
  }
  const saved = await withTx(pool, async client => {
    await client.query(`select code from waiver_templates where code = $1 for update`, [code]);
    const library = (await loadWaiverLibrary(client)).find(row => row.code === code);
    if (!library) throw new CrmError(404, 'not_found', 'Not found.');
    const scoped = locationId
      ? library.versions.filter(row => row.locationId === locationId)
      : library.versions.filter(row => !row.locationId);
    const fallback = library.versions.filter(row => !row.locationId);
    const now = (scoped.length ? scoped : fallback).at(-1);
    if (!now) throw new CrmError(404, 'not_found', 'Not found.');
    if (body.versionId !== now.id) throw new CrmError(409, 'text_changed', 'Someone else changed this waiver. Open it again.');
    const sections = now.sections.map(row => ({ ...row, body: String(body.sections?.[row.id] ?? row.body).trim() }));
    if (sections.some(row => row.body.length < 8 || row.body.length > WAIVER_TEXT_MAX)) throw new CrmError(400, 'bad_text', 'Every section needs its wording.');
    if (CONTACT.test([text, ...sections.map(row => row.body)].join('\n'))) throw new CrmError(400, 'phone_not_accepted', 'A waiver cannot include a phone number.');
    const number = (scoped.at(-1)?.number || 0) + 1;
    const next: WaiverVersion = {
      id: locationId ? `${code}-${locationId}-v${number}` : `${code}-v${number}`,
      number, requireResign: body.requireResign === true, published: true, body: text, sections, locationId,
    };
    await client.query(
      `insert into waiver_template_versions (id, template_code, version_number, body, sections, require_resign, published, location_id) values ($1, $2, $3, $4, $5::jsonb, $6, true, $7)`,
      [next.id, code, next.number, next.body, JSON.stringify(sections), next.requireResign, locationId],
    );
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, detail) values ($1, 'waiver_text_published', 'waiver_template', $2::jsonb)`,
      [actor.email || null, JSON.stringify({ version: next.id, locationId })],
    );
    return textView({ ...library, versions: [...library.versions, next] });
  });
  return { status: 201, body: { persisted: true, template: saved } };
}
