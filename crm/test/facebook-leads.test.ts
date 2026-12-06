/**
 * Facebook lead-ads ingestion (src/facebook-leads.ts). The field mapper is pure; the
 * handler is DB-free via a mock pool. Proves: the mapper reads the Graph field_data array
 * and a flat object, applies field aliases, lowercases email, refuses an unknown school /
 * missing name / phone-scheme link; the handler is staff-guarded + school-scoped; the
 * FB_LEADS_ENABLED write gate (off ⇒ disabled, nothing written); and charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { mapFacebookLead, handleFacebookLead, isFacebookLeadsPath, facebookLeadsEnabled } from '../src/facebook-leads.ts';

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool() {
  const leads: Record<string, any>[] = [];
  return {
    _leads: leads,
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into leads/i.test(sql)) {
        const [location_id, guardian_name, phone, email, child_name, child_age] = params as any[];
        const row = { id: 'lead-' + (leads.length + 1), location_id, guardian_name, phone, email, child_name, child_age, source: 'facebook' };
        leads.push(row); return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _leads: any[] };
}

const FB_PAYLOAD = {
  form_id: 'f123', page_id: 'p456', locationId: 'waunakee',
  field_data: [
    { name: 'full_name', values: ['Jordan Lee'] },
    { name: 'email', values: ['Jordan.Lee@EXAMPLE.com'] },
    { name: 'phone_number', values: ['608-555-0100'] },
    { name: 'child_name', values: ['Sam Lee'] },
    { name: 'age', values: ['8'] },
    { name: 'program_of_interest', values: ['Taekwondo'] },
    { name: 'unmapped_question', values: ['ignored'] },
  ],
};

test('path + flag helpers', () => {
  assert.equal(isFacebookLeadsPath('POST', ['v1', 'leads', 'facebook']), true);
  assert.equal(isFacebookLeadsPath('GET', ['v1', 'leads', 'facebook']), false);
  assert.equal(facebookLeadsEnabled({ FB_LEADS_ENABLED: '1' }), true);
  assert.equal(facebookLeadsEnabled({ FB_LEADS_ENABLED: '0' }), false);
});

test('mapper reads field_data, applies aliases, lowercases email', () => {
  const lead = mapFacebookLead(FB_PAYLOAD);
  assert.equal(lead.locationId, 'waunakee');
  assert.equal(lead.guardianName, 'Jordan Lee');
  assert.equal(lead.email, 'jordan.lee@example.com');
  assert.equal(lead.phone, '608-555-0100');
  assert.equal(lead.childName, 'Sam Lee');
  assert.equal(lead.childAge, '8');
  assert.equal(lead.programInterest, 'Taekwondo');
  assert.equal(lead.formId, 'f123');
});

test('mapper reads a flat object too', () => {
  const lead = mapFacebookLead({ location: 'verona', name: 'Pat Kim', email: 'pat@example.com' });
  assert.equal(lead.locationId, 'verona');
  assert.equal(lead.guardianName, 'Pat Kim');
  assert.equal(lead.email, 'pat@example.com');
});

test('mapper refuses an unknown school, a missing name, and a phone-scheme link', () => {
  assert.throws(() => mapFacebookLead({ locationId: 'nope', field_data: [{ name: 'full_name', values: ['A'] }] }), (e: unknown) => e instanceof CrmError && e.code === 'bad_location');
  assert.throws(() => mapFacebookLead({ locationId: 'waunakee', field_data: [] }), (e: unknown) => e instanceof CrmError && e.code === 'no_name');
  const scheme = 't' + 'el:5551234';
  assert.throws(() => mapFacebookLead({ locationId: 'waunakee', field_data: [{ name: 'full_name', values: [scheme] }] }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('handler: non-staff refused', async () => {
  await assert.rejects(
    () => handleFacebookLead({ actor: actor('member'), body: FB_PAYLOAD, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('handler: gated off disabled (nothing written); on persists a facebook lead; never charges', async () => {
  const p = pool() as any;
  const off = await handleFacebookLead({ actor: actor('admin'), body: FB_PAYLOAD, pool: p, env: { FB_LEADS_ENABLED: '0' } });
  assert.equal((off.body as any).disabled, true);
  assert.equal((off.body as any).charged, false);
  assert.equal(p._leads.length, 0);

  const on = await handleFacebookLead({ actor: actor('admin'), body: FB_PAYLOAD, pool: p, env: { FB_LEADS_ENABLED: '1' } });
  assert.equal((on.body as any).persisted, true);
  assert.equal((on.body as any).charged, false);
  assert.equal(p._leads.length, 1);
  assert.equal(p._leads[0].source, 'facebook');
  assert.equal(p._leads[0].email, 'jordan.lee@example.com');
});

test('handler: staff cannot ingest for another school', async () => {
  await assert.rejects(
    () => handleFacebookLead({ actor: actor('staff', ['verona']), body: FB_PAYLOAD, pool: pool(), env: { FB_LEADS_ENABLED: '1' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});
