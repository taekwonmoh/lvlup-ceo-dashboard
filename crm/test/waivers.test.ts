import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signToken } from '../src/auth.ts';
import { handleWaivers } from '../src/waiver-routes.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

await import('../ui/waivers.js');

const api = (globalThis as typeof globalThis & { CrmWaivers: WaiverApi }).CrmWaivers;

type Person = { id: string; first: string; last: string; age?: number; role?: string; school?: string; program?: string; planId?: string; tag?: string };
type Item = { templateCode: string; title: string; versionId: string; signedVersion?: number };
type Pack = { missing: Item[]; resign: Item[]; satisfied: Item[]; required: Item[]; enforced: boolean; persisted: boolean; prompt: boolean };
type RecordRow = {
  id: string;
  templateCode: string;
  versionId: string;
  participantId: string;
  signerGroupId: string;
  documentHash: string;
  minor: boolean;
  guardianName: string;
  html: string;
  signatureImage: string;
  ip: string;
  dryRun: boolean;
};
type WaiverApi = {
  seed: () => { templates: Array<{ code: string; optional?: boolean }>; rules: unknown[]; signatures: unknown[] };
  sha256: (value: string) => string;
  personById: (id: string) => Person;
  contextForPerson: (person: Person) => Record<string, unknown>;
  requiredWaivers: (context: Record<string, unknown>, state?: unknown) => Pack;
  partyWaivers: (role: string, locationId: string, state?: unknown) => Pack;
  planTypesOf: (person: Person) => string[];
  eventTypeOf: (value: string) => string;
  hashDocument: (version: { id: string; body: string; sections: unknown[] }, fields: Record<string, string>) => string;
  currentVersion: (template: { versions: unknown[] }) => { id: string; body: string; sections: Array<{ id: string; mark: string; title: string; body: string }>; number: number };
  templateByCode: (code: string, state?: unknown) => { code: string; versions: unknown[]; perSubject?: boolean };
  mergeFields: (context: Record<string, unknown>) => Record<string, string>;
  signGroup: (input: Record<string, unknown>, state?: unknown) => { signerGroupId: string; records: RecordRow[]; persisted: boolean; enforced: boolean };
  publishVersion: (state: unknown, code: string, input: Record<string, unknown>) => { state: { templates: unknown[]; signatures: Array<Record<string, unknown>> }; version: { number: number; requireResign: boolean } };
  setOverride: (state: unknown, spec: Record<string, unknown>) => unknown;
  toggleCell: (state: unknown, spec: Record<string, unknown>) => unknown;
  cellOn: (state: unknown, kind: string, type: string, code: string, locationId: string, brand: string) => boolean;
  CONSENT: string;
};

const state = () => api.seed();

function child(id: string, name: string, templateCode: string, minor = true) {
  const [first, last] = name.split(' ');
  return {
    participant: { id, name, first, last, age: minor ? 9 : 30, minor },
    templateCode,
    initials: { risk: 'JS', event_risk: 'JS', guest_risk: 'JS', fit_risk: 'JS', trial_risk: 'JS' },
    checks: { medical: true, rules: true, event_rules: true, guest_pick: true, fit_health: true, trial_once: true, photo_ok: true },
    subjectKind: 'membership',
    subjectId: id,
    locationId: 'goninjaW',
    brand: 'goninja',
  };
}

function sign(extra: Record<string, unknown> = {}) {
  return api.signGroup({
    guardianName: 'Jordan Sample',
    relationship: 'Parent',
    method: 'typed',
    signature: 'Jordan Sample',
    consent: true,
    signedAt: '2026-12-01T18:00:00.000Z',
    ip: '203.0.113.10',
    userAgent: 'sample',
    children: [child('avery', 'Avery Sample', 'goninja_membership')],
    ...extra,
  }, state());
}

test('the library seeds seven templates and keeps a signed copy on its version', () => {
  const seeded = state();
  assert.deepEqual(seeded.templates.map(row => row.code), [
    'lvlup_membership',
    'goninja_membership',
    'event_tournament',
    'party_guest',
    'fitboxing_adult',
    'photo_release',
    'trial_class',
  ]);
  assert.equal(seeded.templates.filter(row => row.optional).map(row => row.code).join(), 'photo_release');
  const riley = api.requiredWaivers(api.contextForPerson(api.personById('riley')), seeded);
  assert.deepEqual(riley.satisfied.map(row => row.templateCode), ['lvlup_membership']);
  assert.equal(riley.missing.length, 0);
  assert.equal(riley.enforced, false);
  const parker = api.requiredWaivers(api.contextForPerson(api.personById('parker')), seeded);
  assert.equal(parker.resign[0].templateCode, 'lvlup_membership');
  assert.equal(parker.resign[0].signedVersion, 1);
  assert.equal(parker.resign[0].versionId, 'lvlup_membership-v2');
  const avery = api.requiredWaivers(api.contextForPerson(api.personById('avery')), seeded);
  assert.deepEqual(avery.missing.map(row => row.templateCode), ['goninja_membership']);
});

test('rules attach waivers by membership, event, and party type', () => {
  const seeded = state();
  function codes(context: Record<string, unknown>) {
    return api.requiredWaivers(context, seeded).required.map(row => row.templateCode);
  }
  const person = { id: 'sample', name: 'Sample Student', age: 10, minor: true };
  assert.deepEqual(codes({ kind: 'membership', planTypes: ['tkd'], locationId: 'waunakee', subjectKind: 'membership', subjectId: 'sample', participant: person }), ['lvlup_membership']);
  assert.deepEqual(codes({ kind: 'membership', planTypes: ['goninja'], locationId: 'goninjaW', brand: 'goninja', subjectKind: 'membership', subjectId: 'sample', participant: person }), ['goninja_membership']);
  assert.deepEqual(codes({ kind: 'membership', planTypes: ['fitboxing'], locationId: 'waunakee', brand: 'lvlup', subjectKind: 'membership', subjectId: 'sample', participant: { ...person, age: 30, minor: false } }), ['fitboxing_adult']);
  assert.deepEqual(codes({ kind: 'membership', planTypes: ['mini_tigers'], locationId: 'eastmad', subjectKind: 'membership', subjectId: 'sample', participant: person }), ['lvlup_membership']);
  assert.deepEqual(codes({ kind: 'membership', planTypes: ['trial'], locationId: 'waunakee', subjectKind: 'membership', subjectId: 'sample', participant: person }), ['trial_class']);
  for (const eventType of ['tournament', 'seminar', 'camp', 'belt_test', 'parents_night_out', 'clinic']) {
    assert.deepEqual(codes({ kind: 'event', eventType, locationId: 'verona', subjectKind: 'event', subjectId: 'evt-' + eventType, participant: person }), ['event_tournament'], eventType);
  }
  assert.equal(api.eventTypeOf('Summer Camp'), 'camp');
  assert.equal(api.eventTypeOf("Parents' Night Out"), 'parents_night_out');
  assert.deepEqual(api.partyWaivers('guest', 'goninjaV', seeded).required.map(row => row.templateCode), ['party_guest']);
  assert.deepEqual(api.partyWaivers('host', 'goninjaW', seeded).required.map(row => row.templateCode), ['goninja_membership']);
  assert.deepEqual(codes({ kind: 'party', partyRole: 'host', locationId: 'waunakee', brand: 'lvlup', subjectKind: 'party', subjectId: 'party-1', participant: person }), ['lvlup_membership']);
  assert.deepEqual(codes({ documentCode: 'birthday_waiver_host', locationId: 'goninjaW', subjectKind: 'party', subjectId: 'party-1', participant: person }), ['goninja_membership']);
  assert.deepEqual(codes({ documentCode: 'birthday_waiver_guest', locationId: 'goninjaV', subjectKind: 'party', subjectId: 'party-9', participant: person }), ['party_guest']);
  assert.deepEqual(api.planTypesOf(api.personById('casey')), ['trial']);
  const checkin = api.requiredWaivers({ ...api.contextForPerson(api.personById('avery')), kind: 'checkin' }, seeded);
  assert.deepEqual(checkin.missing.map(row => row.templateCode), ['goninja_membership']);
  assert.equal(codes({ kind: 'membership', planTypes: ['tkd'], locationId: 'waunakee', subjectKind: 'membership', subjectId: 'sample', participant: person }).includes('photo_release'), false);
});

test('a school or brand override and a per-item toggle win', () => {
  let seeded = state();
  seeded.rules.push({
    id: 'clinic-verona-off',
    kind: 'event',
    type: 'clinic',
    templateCode: 'event_tournament',
    locationId: 'verona',
    brand: '',
    required: false,
  });
  const verona = api.requiredWaivers({ kind: 'event', eventType: 'clinic', locationId: 'verona', subjectKind: 'event', subjectId: 'clinic-v', participant: { id: 'sample', name: 'Sample Student', age: 10 } }, seeded);
  const waunakee = api.requiredWaivers({ kind: 'event', eventType: 'clinic', locationId: 'waunakee', subjectKind: 'event', subjectId: 'clinic-w', participant: { id: 'sample', name: 'Sample Student', age: 10 } }, seeded);
  assert.equal(verona.required.length, 0);
  assert.equal(waunakee.required[0].templateCode, 'event_tournament');
  assert.equal(api.cellOn(seeded, 'party', 'host', 'lvlup_membership', '', 'lvlup'), true);
  assert.equal(api.cellOn(seeded, 'party', 'host', 'goninja_membership', '', 'lvlup'), false);
  const removed = api.setOverride(seeded, { subjectKind: 'membership', subjectId: 'avery', templateCode: 'goninja_membership', mode: 'remove' });
  const afterRemove = api.requiredWaivers(api.contextForPerson(api.personById('avery')), removed);
  assert.equal(afterRemove.missing.length, 0);
  const added = api.setOverride(seeded, { subjectKind: 'membership', subjectId: 'riley', templateCode: 'photo_release', mode: 'add' });
  const afterAdd = api.requiredWaivers(api.contextForPerson(api.personById('riley')), added);
  assert.equal(afterAdd.missing.some(row => row.templateCode === 'photo_release'), true);
  const toggled = api.toggleCell(seeded, { kind: 'event', type: 'seminar', templateCode: 'event_tournament', locationId: 'eastmad', brand: '' });
  assert.equal(api.cellOn(toggled, 'event', 'seminar', 'event_tournament', 'eastmad', ''), false);
  assert.equal(api.cellOn(toggled, 'event', 'seminar', 'event_tournament', 'verona', ''), true);
});

test('an event signature does not carry to the next event, and a membership signature does', () => {
  const seeded = state();
  seeded.signatures.push({
    templateCode: 'event_tournament',
    versionId: 'event_tournament-v1',
    versionNumber: 1,
    participantId: 'riley',
    subjectId: 'winter',
  });
  const same = api.requiredWaivers({ kind: 'event', eventType: 'tournament', locationId: 'eastmad', subjectKind: 'event', subjectId: 'winter', participant: { id: 'riley', name: 'Riley Sample', age: 10 } }, seeded);
  const next = api.requiredWaivers({ kind: 'event', eventType: 'tournament', locationId: 'eastmad', subjectKind: 'event', subjectId: 'spring', participant: { id: 'riley', name: 'Riley Sample', age: 10 } }, seeded);
  assert.equal(same.missing.length, 0);
  assert.equal(next.missing[0].templateCode, 'event_tournament');
  const host = api.requiredWaivers({ kind: 'party', partyRole: 'host', locationId: 'waunakee', brand: 'lvlup', subjectKind: 'party', subjectId: 'party-2', participant: { id: 'riley', name: 'Riley Sample', age: 10 } }, seeded);
  assert.equal(host.satisfied[0].templateCode, 'lvlup_membership');
});

test('signing records the version, hash, guardian, and one group for two children', () => {
  const seeded = state();
  const template = api.templateByCode('goninja_membership', seeded);
  const version = api.currentVersion(template);
  const fields = api.mergeFields({
    participant: { name: 'Avery Sample', minor: true },
    guardianName: 'Jordan Sample',
    locationId: 'goninjaW',
    brand: 'goninja',
    date: '2026-12-01',
  });
  assert.match(version.body, /\{participant_name\}/);
  assert.equal(fields.participant_name, 'Avery Sample');
  assert.equal(fields.school, 'Go Ninja Waunakee');
  const hash = api.hashDocument(version, fields);
  assert.equal(api.sha256('abc'), createHash('sha256').update('abc').digest('hex'));
  assert.equal(hash.length, 64);
  const plain = [version.id, version.body].concat(version.sections.map(section => section.id + ':' + section.title + '\n' + section.body)).join('\n');
  const merged = ['participant_name', 'guardian_name', 'date', 'school', 'brand'].reduce((text, key) => text.replaceAll('{' + key + '}', fields[key]), plain);
  assert.equal(hash, api.sha256(merged));
  const one = sign();
  assert.equal(one.records[0].versionId, 'goninja_membership-v1');
  assert.equal(one.records[0].documentHash, api.hashDocument(version, fields));
  assert.match(one.records[0].html, /goninja_membership-v1/);
  assert.match(one.records[0].html, /Avery Sample/);
  assert.doesNotMatch(one.records[0].html, /tel:|sms:/i);
  assert.match(one.records[0].html, /not legal advice/i);
  assert.equal(one.persisted, false);
  assert.equal(one.enforced, false);
  assert.equal(one.records[0].ip, '203.0.113.10');
  const both = api.signGroup({
    guardianName: 'Jordan Sample',
    relationship: 'Parent',
    method: 'drawn',
    points: [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 16]],
    consent: true,
    signedAt: '2026-12-01T18:04:00.000Z',
    children: [
      child('avery', 'Avery Sample', 'goninja_membership'),
      child('parker', 'Parker Sample', 'lvlup_membership'),
    ],
  }, seeded);
  assert.equal(both.records.length, 2);
  assert.equal(both.records[0].signerGroupId, both.records[1].signerGroupId);
  assert.notEqual(both.records[0].documentHash, both.records[1].documentHash);
  assert.match(both.records[0].html, /<svg/);
  assert.match(both.records[0].signatureImage, /^<svg/);
  assert.throws(() => api.signGroup({
    guardianName: 'Jordan Sample',
    relationship: 'Parent',
    method: 'drawn',
    points: [[1, 1], [2, 2]],
    consent: true,
    signedAt: '2026-12-01T18:04:00.000Z',
    children: [child('avery', 'Avery Sample', 'goninja_membership')],
  }, seeded), /Draw a signature/);
});

test('a signature is refused without consent, initials, or a guardian', () => {
  assert.throws(() => sign({ consent: false }), /electronic-signature/);
  assert.throws(() => sign({ guardianName: 'Jordan' }), /first and last/);
  assert.throws(() => sign({ relationship: 'Cousin' }), /related/);
  assert.throws(() => sign({ children: [{ ...child('avery', 'Avery Sample', 'goninja_membership'), initials: { risk: '' } }] }), /Initial/);
  assert.throws(() => sign({ children: [{ ...child('avery', 'Avery Sample', 'goninja_membership'), checks: { medical: false, rules: true } }] }), /Check/);
  assert.throws(() => sign({ signature: 'Jordan tel: home' }), /phone number/);
  assert.throws(() => sign({ method: 'drawn', points: [[1, 1]] }), /Draw a signature/);
  const adult = api.signGroup({
    method: 'typed',
    signature: 'Skyler Sample',
    consent: true,
    signedAt: '2026-12-01T18:10:00.000Z',
    children: [child('skyler', 'Skyler Sample', 'fitboxing_adult', false)],
  }, state());
  assert.equal(adult.records[0].minor, false);
  assert.equal(adult.records[0].guardianName, '');
  const published = api.publishVersion(state(), 'photo_release', {
    body: 'Optional release for {participant_name}. No phone.',
    requireResign: false,
    sections: [{ id: 'photo_ok', title: 'Media', mark: 'checkbox', body: 'Optional permission for {participant_name}.' }],
  });
  assert.equal(published.version.number, 2);
  assert.equal(published.version.requireResign, false);
  assert.throws(() => api.publishVersion(state(), 'photo_release', {
    body: 'Call tel: the desk',
    sections: [],
  }), /phone number/);
});

test('a version bump asks for a new signature only when that version says so', () => {
  const seeded = state();
  const quiet = api.publishVersion(seeded, 'goninja_membership', {
    body: 'Updated Go Ninja waiver for {participant_name} at {school}.',
    requireResign: false,
    sections: api.currentVersion(api.templateByCode('goninja_membership', seeded)).sections,
  });
  quiet.state.signatures = seeded.signatures.concat([{
    templateCode: 'goninja_membership',
    versionId: 'goninja_membership-v1',
    versionNumber: 1,
    participantId: 'avery',
    subjectId: 'avery',
  }]) as Array<Record<string, unknown>>;
  const kept = api.requiredWaivers(api.contextForPerson(api.personById('avery')), quiet.state);
  assert.equal(kept.missing.length, 0);
  assert.equal(kept.resign.length, 0);
});

test('waiver routes stay dry-run without a database', async () => {
  const secret = 'waiver-test-secret';
  const staff = signToken({
    role: 'admin',
    email: 'admin@example.test',
    locationIds: ['waunakee', 'goninjaW'],
    familyIds: [],
    memberId: null,
    canFinance: true,
  }, secret);
  await assert.rejects(() => handleWaivers({ method: 'GET', parts: ['v1', 'waivers', 'templates'], actor: null, body: {} }), /Sign in/);
  const templates = await handleWaivers({
    method: 'GET',
    parts: ['v1', 'waivers', 'templates'],
    actor: { role: 'admin', email: 'admin@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9_999_999_999 },
    body: {},
  });
  const listed = templates.body as { enabled: boolean; persisted: boolean; enforced: boolean; sends: boolean; templates: Array<{ code: string }> };
  assert.equal(templates.status, 200);
  assert.equal(listed.enabled, false);
  assert.equal(listed.persisted, false);
  assert.equal(listed.enforced, false);
  assert.equal(listed.sends, false);
  assert.equal(listed.templates.length, 7);
  const required = await handleWaivers({
    method: 'POST',
    parts: ['v1', 'public', 'waivers', 'required'],
    actor: null,
    body: { documentCode: 'birthday_waiver_guest', locationId: 'goninjaW', subjectKind: 'party', subjectId: 'party-1', participant: { id: 'guest-sample', name: 'Guest Sample', age: 9 } },
    public: true,
  });
  const pack = required.body as Pack;
  assert.equal(required.status, 200);
  assert.deepEqual(pack.required.map(row => row.templateCode), ['party_guest']);
  assert.equal(pack.enforced, false);
  const signed = await handleWaivers({
    method: 'POST',
    parts: ['v1', 'public', 'waivers', 'sign'],
    actor: null,
    body: {
      guardianName: 'Jordan Sample',
      relationship: 'Parent',
      method: 'typed',
      signature: 'Jordan Sample',
      consent: true,
      signedAt: '2026-12-01T18:30:00.000Z',
      ip: '10.1.1.1',
      children: [child('avery', 'Avery Sample', 'goninja_membership')],
    },
    public: true,
    env: { WAIVER_ENFORCEMENT_ENABLED: '1' },
  });
  const signedBody = signed.body as { persisted: boolean; enforced: boolean; records: RecordRow[] };
  assert.equal(signedBody.persisted, false);
  assert.equal(signedBody.enforced, false);
  assert.equal(signedBody.records[0].ip, 'sample');
  const docs = await handleWaivers({
    method: 'GET',
    parts: ['v1', 'public', 'waivers', 'documents'],
    actor: null,
    body: {},
    search: new URLSearchParams('memberId=avery'),
    public: true,
  });
  assert.equal(docs.status, 200);
  const again = await handleWaivers({
    method: 'GET',
    parts: ['v1', 'waivers', 'templates'],
    actor: { role: 'admin', email: 'admin@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9_999_999_999 },
    body: {},
  });
  const fresh = again.body as { templates: Array<{ code: string; versionNumber: number }> };
  assert.equal(fresh.templates.find(row => row.code === 'goninja_membership')?.versionNumber, 1);
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../migrations/026_waivers.sql'), 'utf8');
  for (const code of ['lvlup_membership', 'goninja_membership', 'event_tournament', 'party_guest', 'fitboxing_adult', 'photo_release', 'trial_class']) {
    assert.match(sql, new RegExp(code));
  }
  assert.match(sql, /birthday_waiver_guest/);
  assert.match(sql, /require_resign/);
  assert.match(sql, /Do not apply/);
  assert.match(sql, /xxyndswrierztzdbjvrd/);
  const env: CrmWorkerEnv = {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    WAIVER_ENFORCEMENT_ENABLED: '1',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: secret,
  };
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/waivers/rules', {
    headers: { authorization: 'Bearer ' + staff },
  }), env, undefined, { pool: null });
  assert.equal(res.status, 200);
  const json = await res.json() as { enforced: boolean; persisted: boolean; rules: unknown[] };
  assert.equal(json.enforced, false);
  assert.equal(json.persisted, false);
  assert.equal(json.rules.length, 14);
  const health = await handleWorkerRequest(new Request('https://crm.test/v1/health'), env, undefined, { pool: null });
  const healthBody = await health.json() as { waiverEnforcement: string };
  assert.equal(healthBody.waiverEnforcement, '0');
});
