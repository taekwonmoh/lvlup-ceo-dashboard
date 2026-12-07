/**
 * Public join pages (src/join-pages.ts): cold-lead capture. The normalizer is pure; the
 * handler is DB-free via a mock pool. Proves: validation (school, name, contact, card-guard,
 * contact-scheme links); the JOIN_PAGES_ENABLED gate (off ⇒ disabled, no lead written);
 * an enabled submit inserts a lead with source 'join_page'; and nothing charges. Also the
 * public page module (ui/join.js) registers + posts to the right endpoint and never asks
 * for a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { normalizeJoinLead, handlePublicJoin, isPublicJoinPath, joinPagesEnabled } from '../src/join-pages.ts';

const root = dirname(fileURLToPath(import.meta.url));

function pool() {
  const leads: Record<string, any>[] = [];
  const api: any = {
    _leads: leads,
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into leads/i.test(sql)) { const id = '00000000-0000-4000-8000-000000000001'; leads.push({ id, location_id: params[0], source: 'join_page', guardian_name: params[1] }); return { rows: [{ id }], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    },
  };
  return api as Sql & { _leads: any[] };
}

test('path + flag helpers', () => {
  assert.equal(isPublicJoinPath('POST', ['v1', 'public', 'join']), true);
  assert.equal(isPublicJoinPath('GET', ['v1', 'public', 'join']), false);
  assert.equal(joinPagesEnabled({ JOIN_PAGES_ENABLED: '1' }), true);
  assert.equal(joinPagesEnabled({ JOIN_PAGES_ENABLED: '0' }), false);
});

test('normalizer validates school, name, and contact', () => {
  const ok = normalizeJoinLead({ school: 'waunakee', name: 'Pat Parent', email: 'PAT@Example.com', childName: 'Kid', childAge: '7', interest: 'Taekwondo' });
  assert.equal(ok.locationId, 'waunakee');
  assert.equal(ok.email, 'pat@example.com'); // lower-cased
  assert.equal(ok.childName, 'Kid');
  assert.throws(() => normalizeJoinLead({ name: 'Pat', email: 'p@e.com' }), (e: unknown) => e instanceof CrmError && e.code === 'bad_location');
  assert.throws(() => normalizeJoinLead({ school: 'waunakee', email: 'p@e.com' }), (e: unknown) => e instanceof CrmError && e.code === 'no_name');
  assert.throws(() => normalizeJoinLead({ school: 'waunakee', name: 'Pat' }), (e: unknown) => e instanceof CrmError && e.code === 'no_contact');
  assert.throws(() => normalizeJoinLead({ school: 'waunakee', name: 'Pat', email: 'notanemail' }), (e: unknown) => e instanceof CrmError && e.code === 'bad_email');
});

test('phone-only contact is accepted', () => {
  const lead = normalizeJoinLead({ school: 'goninjaW', name: 'Sam', phone: '(608) 555-1234' });
  assert.equal(lead.phone, '6085551234');
  assert.equal(lead.email, null);
});

test('a card payload or contact-scheme link is refused', () => {
  const testCard = '4111' + '1111' + '1111' + '1111';
  assert.throws(() => normalizeJoinLead({ school: 'waunakee', name: 'Pat', email: 'p@e.com', interest: testCard }), (e: unknown) => e instanceof CrmError && e.status === 400);
  assert.throws(() => normalizeJoinLead({ school: 'waunakee', name: 'call ' + 'tel' + ':5551212', email: 'p@e.com' }), (e: unknown) => e instanceof CrmError && e.code === 'bad_value');
});

test('gated off: disabled, no lead written', async () => {
  const p = pool();
  const res = await handlePublicJoin({ body: { school: 'waunakee', name: 'Pat Parent', email: 'p@e.com' }, pool: p, env: { JOIN_PAGES_ENABLED: '0' } });
  const body = res.body as { disabled: boolean; persisted: boolean; charged: boolean; lead: { source: string } };
  assert.equal(body.disabled, true);
  assert.equal(body.persisted, false);
  assert.equal(body.charged, false);
  assert.equal(body.lead.source, 'join_page');
  assert.equal(p._leads.length, 0);
});

test('enabled: inserts a lead with source join_page; never charges', async () => {
  const p = pool();
  const res = await handlePublicJoin({ body: { school: 'verona', name: 'Pat Parent', email: 'p@e.com', interest: 'ADP', utm: { utm_source: 'google', bogus: 'x' } }, pool: p, env: { JOIN_PAGES_ENABLED: '1' } });
  const body = res.body as { persisted: boolean; leadId: string; charged: boolean };
  assert.equal(body.persisted, true);
  assert.ok(body.leadId);
  assert.equal(body.charged, false);
  assert.equal(p._leads.length, 1);
  assert.equal(p._leads[0].source, 'join_page');
  assert.equal(p._leads[0].location_id, 'verona');
});

test('the public page posts to /v1/public/join and never collects a card', () => {
  const js = readFileSync(join(root, '../ui/join.js'), 'utf8');
  assert.match(js, /\/v1\/public\/join/);
  assert.match(js, /CrmJoin/);
  assert.match(js, /joinwaunakee|eastmadison|SLUGS/);
  assert.ok(!/card number|cardNumber|cvv|card_number/i.test(js), 'the join page must not collect card data');
});
