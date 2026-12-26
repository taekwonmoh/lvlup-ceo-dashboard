/**
 * Binding waiver records. The flag defaults off. These tests use a mock pool
 * and the in-memory engine. They do not open Supabase, Firebase, or GymDesk.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { handleWaivers } from '../src/waiver-routes.ts';
import {
  sealBindingRecord,
  sha256Hex,
  validateImportAttachment,
  verifyBindingRecord,
  type BindingRecord,
  type BindingSource,
} from '../src/waiver-record.ts';
import { healthBody } from '../worker/src/app.ts';

await import('../ui/waivers.js');

type Person = { id: string; first: string; last: string; age?: number; role?: string; school?: string };
type Pack = { missing: Array<{ templateCode: string; versionId: string; signedVersion?: number }>; resign: Array<{ templateCode: string; versionId: string; signedVersion?: number; versionNumber?: number }>; satisfied: Array<{ templateCode: string }> };
type Engine = {
  seed: () => { signatures: Array<Record<string, unknown>>; templates: unknown[] };
  personById: (id: string) => Person;
  contextForPerson: (person: Person) => Record<string, unknown>;
  requiredWaivers: (context: Record<string, unknown>, state?: unknown) => Pack;
  signGroup: (input: Record<string, unknown>, state?: unknown) => { records: Array<Record<string, unknown>> };
  publishVersion: (state: unknown, code: string, input: Record<string, unknown>) => { state: { signatures: Array<Record<string, unknown>> }; version: { id: string; number: number; requireResign: boolean } };
  memberWaiverStatus: (person: Person, state?: unknown) => { status: string };
  outstandingPeople: (state?: unknown) => Array<{ id: string; status: string; name: string }>;
  profileCard: (person: Person, state: unknown, mode: string) => string;
  staffPage: (ctx: { ui: { waiverAdmin?: string; waiverSchool?: string; waiverBrand?: string } }) => string;
};

const api = (globalThis as typeof globalThis & { CrmWaivers: Engine }).CrmWaivers;

const staff: Actor = {
  role: 'admin',
  email: 'admin@example.test',
  locationIds: ['waunakee'],
  familyIds: [],
  memberId: null,
  canFinance: true,
  exp: 9_999_999_999,
};

function stroke(): number[][] {
  const points: number[][] = [];
  for (let i = 0; i < 12; i++) points.push([8 + i * 6, 30 + (i % 4) * 4]);
  return points;
}

function child(id: string, name: string, templateCode: string, minor: boolean, initials: Record<string, string>, checks: Record<string, boolean>) {
  const [first, last] = name.split(' ');
  return {
    participant: { id, name, first, last, age: minor ? 9 : 30, minor },
    templateCode,
    initials,
    checks,
    subjectKind: 'membership',
    subjectId: id,
    locationId: minor ? 'goninjaW' : 'verona',
    brand: minor ? 'goninja' : 'lvlup',
  };
}

function signInput(minor: boolean) {
  if (minor) {
    return {
      guardianName: 'Jordan Sample',
      relationship: 'Parent',
      method: 'drawn',
      typedName: 'Jordan Sample',
      points: stroke(),
      consent: true,
      signedAt: '2026-12-08T15:00:00.000Z',
      ip: '203.0.113.10',
      userAgent: 'TestWaiver/1.0',
      children: [child('avery', 'Avery Sample', 'goninja_membership', true, { risk: 'JS' }, { medical: true, rules: true })],
    };
  }
  return {
    method: 'drawn',
    typedName: 'Skyler Sample',
    points: stroke(),
    consent: true,
    signedAt: '2026-12-08T15:04:00.000Z',
    ip: '203.0.113.20',
    userAgent: 'TestWaiver/1.0',
    children: [child('skyler', 'Skyler Sample', 'fitboxing_adult', false, { fit_risk: 'SS' }, { fit_health: true })],
  };
}

function sealOne(minor: boolean, state?: unknown): { record: BindingRecord; pdfBytes: Uint8Array } {
  const signed = api.signGroup(signInput(minor), state || api.seed());
  const row = signed.records[0] as unknown as BindingSource;
  return sealBindingRecord(row, { ip: String(signInput(minor).ip), userAgent: 'TestWaiver/1.0' });
}

function mockPool(): SqlPool & { calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const run = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (/select location_id from members/i.test(sql)) return { rows: [{ location_id: 'verona' }], rowCount: 1 };
    if (/insert into waiver_signed_records/i.test(sql)) return { rows: [{ id: params[0] }], rowCount: 1 };
    if (/insert into member_waiver_imports/i.test(sql)) return { rows: [{ id: 'import-sample' }], rowCount: 1 };
    if (/from waiver_signed_records/i.test(sql)) {
      const saved = calls.find(call => /insert into waiver_signed_records/i.test(call.sql));
      if (!saved) return { rows: [], rowCount: 0 };
      const id = String(params[0] || '');
      if (id && id !== String(saved.params[0])) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          id: saved.params[0],
          pdf_bytes: saved.params[19],
          participant_name: saved.params[6],
          version_id: saved.params[2],
          record_hash: saved.params[16],
          document_hash: saved.params[15],
        }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };
  const pool = {
    calls,
    query: (sql: string, params?: unknown[]) => run(sql, params || []),
    connect: async () => ({ query: (sql: string, params?: unknown[]) => run(sql, params || []), release() {} } as unknown as Sql),
  };
  return pool as unknown as SqlPool & { calls: Array<{ sql: string; params: unknown[] }> };
}

test('flag off: a complete signature is still a dry run and writes nothing', async () => {
  const pool = mockPool();
  const res = await handleWaivers({
    method: 'POST',
    parts: ['v1', 'public', 'waivers', 'sign'],
    actor: null,
    body: signInput(true),
    public: true,
    env: {},
    pool,
  });
  const body = res.body as { persisted: boolean; dryRun: boolean; binding: boolean; records: Array<{ minor: boolean }> };
  assert.equal(body.persisted, false);
  assert.equal(body.dryRun, true);
  assert.equal(body.binding, false);
  assert.equal(body.records[0].minor, true);
  assert.equal(pool.calls.length, 0);
});

test('flag on without a database refuses instead of dropping the signature', async () => {
  await assert.rejects(
    () => handleWaivers({
      method: 'POST',
      parts: ['v1', 'public', 'waivers', 'sign'],
      actor: null,
      body: signInput(true),
      public: true,
      env: { WAIVER_BINDING_ENABLED: '1' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'database_unavailable',
  );
});

test('adult and minor signatures store both marks, the relationship, and a PDF', async () => {
  const adult = sealOne(false);
  assert.equal(adult.record.minor, false);
  assert.equal(adult.record.relationship, '');
  assert.equal(adult.record.typedName, 'Skyler Sample');
  assert.match(adult.record.drawnSignature, /^drawn:/);
  assert.equal(adult.record.dryRun, false);
  assert.equal(adult.record.ip, '203.0.113.20');
  assert.equal(adult.record.userAgent, 'TestWaiver/1.0');
  assert.equal(verifyBindingRecord(adult.record, adult.pdfBytes).ok, true);
  assert.equal(Buffer.from(adult.pdfBytes.subarray(0, 5)).toString('latin1'), '%PDF-');
  assert.match(Buffer.from(adult.pdfBytes).toString('latin1'), /%%EOF/);
  assert.match(Buffer.from(adult.pdfBytes).toString('latin1'), /Skyler Sample/);
  assert.match(Buffer.from(adult.pdfBytes).toString('latin1'), new RegExp(adult.record.recordHash));
  assert.match(Buffer.from(adult.pdfBytes).toString('latin1'), /fitboxing_adult/);

  const minor = sealOne(true);
  assert.equal(minor.record.minor, true);
  assert.equal(minor.record.relationship, 'Parent');
  assert.equal(minor.record.typedName, 'Jordan Sample');
  assert.equal(minor.record.guardianName, 'Jordan Sample');
  assert.equal(minor.record.participantName, 'Avery Sample');
  assert.match(minor.record.drawnSignature, /^drawn:/);
  assert.equal(verifyBindingRecord(minor.record, minor.pdfBytes).ok, true);
  const pdf = Buffer.from(minor.pdfBytes).toString('latin1');
  assert.match(pdf, /%PDF-/);
  assert.match(pdf, /Jordan Sample/);
  assert.match(pdf, /Avery Sample/);
  assert.match(pdf, /Parent/);
  assert.match(pdf, new RegExp(minor.record.recordHash));
  assert.match(pdf, new RegExp(minor.record.versionId));
});

test('the record hash fails when the text, the name, or the signature changes', () => {
  const { record, pdfBytes } = sealOne(true);
  assert.equal(sha256Hex(record.signedText), record.documentHash);
  const text = { ...record, signedText: record.signedText + ' ' };
  assert.equal(verifyBindingRecord(text).reason, 'document_hash');
  const name = { ...record, typedName: 'Jordan Samples' };
  assert.equal(verifyBindingRecord(name).reason, 'record_hash');
  const mark = { ...record, drawnSignature: record.drawnSignature + ' 1,1' };
  assert.equal(verifyBindingRecord(mark).reason, 'record_hash');
  const clock = { ...record, signedAt: '2026-12-09T15:00:00.000Z' };
  assert.equal(verifyBindingRecord(clock).reason, 'record_hash');
  const flipped = new Uint8Array(pdfBytes);
  flipped[flipped.length - 8] = flipped[flipped.length - 8] === 65 ? 66 : 65;
  assert.equal(verifyBindingRecord(record, flipped).reason, 'pdf_hash');
});

test('a new version can require a re-sign, and the old record still verifies', () => {
  const state = api.seed();
  const parker = api.personById('parker');
  assert.equal(api.memberWaiverStatus(parker, state).status, 'outdated');
  const signed = api.signGroup({
    guardianName: 'Jordan Sample',
    relationship: 'Guardian',
    method: 'drawn',
    typedName: 'Jordan Sample',
    points: stroke(),
    consent: true,
    signedAt: '2026-12-08T16:00:00.000Z',
    ip: '198.51.100.8',
    userAgent: 'TestWaiver/1.0',
    children: [child('parker', 'Parker Sample', 'lvlup_membership', true, { risk: 'JS' }, { medical: true, rules: true })],
  }, state);
  const sealed = sealBindingRecord(signed.records[0] as unknown as BindingSource, {
    ip: '198.51.100.8',
    userAgent: 'TestWaiver/1.0',
  });
  assert.equal(sealed.record.relationship, 'Guardian');
  assert.equal(sealed.record.versionId, 'lvlup_membership-v2');
  assert.equal(verifyBindingRecord(sealed.record, sealed.pdfBytes).ok, true);
  state.signatures.push(sealed.record as unknown as Record<string, unknown>);
  state.signatures = state.signatures.filter(row => !(row.participantId === 'parker' && row.versionNumber === 1));
  assert.equal(api.requiredWaivers(api.contextForPerson(parker), state).resign.length, 0);
  assert.equal(api.memberWaiverStatus(parker, state).status, 'current');

  const published = api.publishVersion(state, 'lvlup_membership', {
    body: 'Sample LVLUP membership waiver for {participant_name} at {school}. Version 3 asks for a new signature.',
    requireResign: true,
    sections: [],
  });
  assert.equal(published.version.requireResign, true);
  assert.equal(published.version.id, 'lvlup_membership-v3');
  const again = api.requiredWaivers(api.contextForPerson(parker), published.state);
  assert.equal(again.resign[0].versionId, 'lvlup_membership-v3');
  assert.equal(again.resign[0].signedVersion, 2);
  assert.equal(verifyBindingRecord(sealed.record, sealed.pdfBytes).ok, true);

  const resigned = api.signGroup({
    guardianName: 'Jordan Sample',
    relationship: 'Parent',
    method: 'drawn',
    typedName: 'Jordan Sample',
    points: stroke(),
    consent: true,
    signedAt: '2026-12-08T17:00:00.000Z',
    ip: '198.51.100.8',
    userAgent: 'TestWaiver/1.0',
    children: [child('parker', 'Parker Sample', 'lvlup_membership', true, {}, {})],
  }, published.state);
  const next = sealBindingRecord(resigned.records[0] as unknown as BindingSource, {
    ip: '198.51.100.8',
    userAgent: 'TestWaiver/1.0',
  });
  assert.equal(next.record.versionId, 'lvlup_membership-v3');
  assert.notEqual(next.record.documentHash, sealed.record.documentHash);
  assert.equal(verifyBindingRecord(sealed.record).ok, true);

  const quiet = api.publishVersion(api.seed(), 'lvlup_membership', {
    body: 'Sample LVLUP membership waiver for {participant_name} at {school}. Version 3 keeps the older signature.',
    requireResign: false,
    sections: [],
  });
  const riley = api.personById('riley');
  assert.equal(api.memberWaiverStatus(riley, quiet.state).status, 'current');
});

test('flag on writes a binding row and serves its PDF', async () => {
  const pool = mockPool();
  const res = await handleWaivers({
    method: 'POST',
    parts: ['v1', 'waivers', 'sign'],
    actor: staff,
    body: {
      ...signInput(false),
      children: [child('00000000-0000-4000-8000-000000000021', 'Skyler Sample', 'fitboxing_adult', false, { fit_risk: 'SS' }, { fit_health: true })],
    },
    clientIp: '203.0.113.9',
    env: { WAIVER_BINDING_ENABLED: '1', WAIVER_SIGN_PERSIST_ENABLED: '1' },
    pool,
  });
  const body = res.body as { persisted: boolean; dryRun: boolean; binding: boolean; pdfSha256: string; records: BindingRecord[] };
  assert.equal(body.persisted, true);
  assert.equal(body.dryRun, false);
  assert.equal(body.binding, true);
  assert.equal(body.records[0].minor, false);
  const insert = pool.calls.find(call => /insert into waiver_signed_records/i.test(call.sql));
  assert.ok(insert);
  assert.match(insert!.sql, /dry_run/i);
  assert.match(insert!.sql, /false/);
  assert.equal(/insert into waiver_signatures/i.test(pool.calls.map(call => call.sql).join('\n')), false);
  assert.equal(insert!.params[7], false);
  assert.equal(insert!.params[8], 'Skyler Sample');
  assert.match(String(insert!.params[9]), /^drawn:/);
  assert.equal(insert!.params[10], '');
  assert.equal(sha256Hex(String(insert!.params[4])), insert!.params[15]);
  const pdf = insert!.params[19] as Uint8Array;
  assert.equal(Buffer.from(pdf.subarray(0, 5)).toString('latin1'), '%PDF-');
  assert.match(Buffer.from(pdf).toString('latin1'), new RegExp(String(insert!.params[16])));
  assert.equal(body.pdfSha256, sha256Hex(pdf));
  assert.equal(JSON.stringify(insert!.params).includes('xxyndswrierztzdbjvrd'), false);

  const download = await handleWaivers({
    method: 'GET',
    parts: ['v1', 'waivers', 'signed', String(insert!.params[0])],
    actor: staff,
    body: {},
    search: new URLSearchParams('format=pdf'),
    env: { WAIVER_BINDING_ENABLED: '1' },
    pool,
  });
  assert.equal(download.contentType, 'application/pdf');
  assert.equal(Buffer.from(download.bytes || []).subarray(0, 5).toString('latin1'), '%PDF-');
});

test('staff see profile status and the missing or outdated list', async () => {
  const parker = api.personById('parker');
  const avery = api.personById('avery');
  const riley = api.personById('riley');
  assert.match(api.profileCard(parker, null, 'staff'), /Waiver outdated/);
  assert.match(api.profileCard(avery, null, 'staff'), /Waiver missing/);
  assert.match(api.profileCard(riley, null, 'staff'), /Waiver current/);
  assert.match(api.profileCard(avery, null, 'staff'), /Imported GymDesk PDFs/);
  const page = api.staffPage({ ui: { waiverAdmin: 'outstanding' } });
  assert.match(page, /Avery Sample/);
  assert.match(page, /Parker Sample/);
  assert.equal(page.includes('Riley Sample'), false);

  const list = await handleWaivers({
    method: 'GET',
    parts: ['v1', 'waivers', 'outstanding'],
    actor: staff,
    body: {},
    env: {},
  });
  const members = (list.body as { members: Array<{ id: string; status: string }>; dryRun: boolean }).members;
  assert.equal(members.find(row => row.id === 'avery')?.status, 'missing');
  assert.equal(members.find(row => row.id === 'parker')?.status, 'outdated');
  assert.equal(members.some(row => row.id === 'riley'), false);
  const status = await handleWaivers({
    method: 'GET',
    parts: ['v1', 'waivers', 'status'],
    actor: staff,
    body: {},
    search: new URLSearchParams('memberId=parker'),
    env: {},
  });
  assert.equal((status.body as { status: string; binding: boolean }).status, 'outdated');
  assert.equal((status.body as { binding: boolean }).binding, false);
});

test('imported GymDesk PDFs attach by archive key only when the flag is on', async () => {
  const good = validateImportAttachment({
    participantRef: 'avery',
    archiveKey: 'archive/waivers/sample-avery.pdf',
    locationId: 'goninjaW',
    templateCode: 'goninja_membership',
    signedOn: '2026-11-02',
  });
  assert.equal(good.memberId, null);
  assert.equal(good.archiveKey, 'archive/waivers/sample-avery.pdf');
  assert.throws(() => validateImportAttachment({ participantRef: 'avery', archiveKey: 'https://files.example/waiver.pdf' }), /archive key/i);
  assert.throws(() => validateImportAttachment({ participantRef: 'avery', archiveKey: '%PDF-sample' }), /archive key/i);

  const off = mockPool();
  const preview = await handleWaivers({
    method: 'POST',
    parts: ['v1', 'waivers', 'imports'],
    actor: staff,
    body: { participantRef: 'avery', archiveKey: 'archive/waivers/sample-avery.pdf' },
    env: {},
    pool: off,
  });
  assert.equal((preview.body as { saved: boolean; dryRun: boolean }).saved, false);
  assert.equal(off.calls.length, 0);

  const on = mockPool();
  const saved = await handleWaivers({
    method: 'POST',
    parts: ['v1', 'waivers', 'imports'],
    actor: staff,
    body: { participantRef: 'avery', archiveKey: 'archive/waivers/sample-avery.pdf', locationId: 'goninjaW' },
    env: { WAIVER_BINDING_ENABLED: '1' },
    pool: on,
  });
  assert.equal(saved.status, 201);
  assert.equal((saved.body as { saved: boolean; dryRun: boolean }).dryRun, false);
  const insert = on.calls.find(call => /member_waiver_imports/i.test(call.sql));
  assert.ok(insert);
  assert.equal(insert!.params[3], 'archive/waivers/sample-avery.pdf');
  assert.equal(JSON.stringify(insert!.params).includes('xxyndswrierztzdbjvrd'), false);
});

test('the binding migration stays in the repo and the flag defaults off', () => {
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../migrations/110_waiver_binding_records.sql'), 'utf8');
  assert.match(sql, /waiver_signed_records/);
  assert.match(sql, /member_waiver_imports/);
  assert.match(sql, /dry_run = false/);
  assert.match(sql, /Do not apply/);
  assert.match(sql, /xxyndswrierztzdbjvrd/);
  assert.equal(/postgres(ql)?:\/\//i.test(sql), false);
  const health = healthBody({} as never, { configured: false, via: 'none', connected: false });
  assert.equal(health.waiverBinding, '0');
  assert.equal(health.waiverEnforcement, '0');
  const wrangler = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../worker/wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"WAIVER_BINDING_ENABLED": "0"/);
});
