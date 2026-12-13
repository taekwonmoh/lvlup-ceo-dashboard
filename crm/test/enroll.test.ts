import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

await import('../ui/enroll.js');

const E = (globalThis as typeof globalThis & {
  CrmEnroll: {
    quote: (sel: Record<string, unknown>) => { dueCents: number; baseCents: number; discountCents: number; every: string; trial?: boolean };
    discountsFor: (school: string) => Array<{ id: string }>;
  };
}).CrmEnroll;

test('a Go Ninja offering applies the cross-brand LVLUP-member discount', () => {
  // Movement Academy (ages 5-7) is a $139 8-week session.
  const full = E.quote({ path: 'new', school: 'goninjaW', plan: 'ma57', discount: 'none', start: '2027-01-11' });
  assert.equal(full.baseCents, 13900);
  assert.equal(full.dueCents, 13900);
  assert.equal(full.every, 'session');

  const member = E.quote({ path: 'new', school: 'goninjaW', plan: 'ma57', discount: 'lvmember', start: '2027-01-11' });
  assert.equal(member.discountCents, 1390); // 10% off (sample rate)
  assert.equal(member.dueCents, 12510);
});

test('the cross-brand discount only applies at Go Ninja, and the discount list is brand-aware', () => {
  // Selecting the Go-Ninja-only discount on an LVLUP school is a no-op.
  const lvlup = E.quote({ path: 'new', school: 'waunakee', plan: 'standard', discount: 'lvmember', start: '2027-01-11' });
  assert.equal(lvlup.discountCents, 0);
  assert.equal(lvlup.dueCents, 18900);

  // Go Ninja schools offer the cross-brand rate; LVLUP schools offer the family rates.
  assert.deepEqual(E.discountsFor('goninjaW').map((d) => d.id), ['none', 'lvmember', 'promo']);
  assert.deepEqual(E.discountsFor('waunakee').map((d) => d.id), ['none', 'fam30', 'fam50', 'promo']);
});

test('a free trial is always $0', () => {
  const trial = E.quote({ path: 'trial', school: 'goninjaW', plan: 'ma57', discount: 'lvmember', start: '2027-01-11' });
  assert.equal(trial.trial, true);
  assert.equal(trial.dueCents, 0);
});

const desk = E as typeof E & {
  matchMembers: (rows: Array<{ id: string; name: string; familyName?: string }>, query: string, limit?: number) => Array<{ id: string }>;
  previewMembers: () => Array<{ id: string; name: string; role?: string }>;
  applyMemberPick: (state: Record<string, unknown>, hit: Record<string, unknown>) => Record<string, string>;
  upgradeNeedsMember: (sel: { path?: string; memberId?: string }) => boolean;
  normalizeHit: (row: Record<string, unknown>) => { id: string; name: string; rank: string } | null;
};

test('upgrade search matches a name, caps at 10, and ignores a one-letter query', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    id: 'm' + i,
    name: i === 0 ? 'Riley Sample' : 'Nia Sample ' + i,
    familyName: 'Sample',
  }));
  assert.equal(desk.matchMembers(rows, 'r', 10).length, 0);
  const hits = desk.matchMembers(rows, 'sample', 10);
  assert.equal(hits.length, 10);
  assert.equal(hits[0].id, 'm0');
  assert.equal(desk.matchMembers(rows, 'Riley', 10).length, 1);
});

test('picking a member fills school, family name, and the member id', () => {
  const next = desk.applyMemberPick(
    { path: 'upgrade', school: 'verona', plan: 'standard', family: '', discount: 'fam30', handoff: 'phone' },
    { id: 'mem-1', familyId: 'fam-1', familyName: 'Sample', locationId: 'waunakee', name: 'Riley Sample', membership: 'Core', rank: 'Yellow' },
  );
  assert.equal(next.memberId, 'mem-1');
  assert.equal(next.familyId, 'fam-1');
  assert.equal(next.school, 'waunakee');
  assert.equal(next.family, 'Sample');
  assert.equal(next.plan, 'adp');
  assert.equal(next.discount, 'none');
  assert.equal(next.handoff, '');
  assert.match(next.memberMeta, /Waunakee/);
  assert.match(next.memberMeta, /Core/);
  assert.match(next.memberMeta, /Yellow/);
  assert.equal(desk.upgradeNeedsMember({ path: 'upgrade' }), true);
  assert.equal(desk.upgradeNeedsMember({ path: 'upgrade', memberId: 'mem-1' }), false);
  assert.equal(desk.upgradeNeedsMember({ path: 'new' }), false);
});

test('sample search skips parents and does not keep contact fields', () => {
  (globalThis as { CRM_PREVIEW?: unknown }).CRM_PREVIEW = {
    family: [
      { id: 'riley', first: 'Riley', last: 'Sample', role: 'student', school: 'waunakee', plan: 'Core', belt: 'Yellow' },
      { id: 'jordan', first: 'Jordan', last: 'Sample', role: 'parent', school: 'waunakee', plan: 'Family account', belt: 'Guardian' },
    ],
    rosterExtra: [],
  };
  const rows = desk.previewMembers();
  assert.deepEqual(rows.map((row) => row.id), ['riley']);
  const hit = desk.normalizeHit({ id: 'ada', firstName: 'Ada', lastName: 'Sample', planName: 'Core', note: 'desk' });
  assert.equal(hit && hit.name, 'Ada Sample');
  assert.equal(hit && 'note' in hit, false);
});

test('picking a lead fills school and family name and keeps the lead id', () => {
  const deskLead = E as typeof E & {
    applyLeadPick: (state: Record<string, unknown>, hit: Record<string, unknown>) => Record<string, string>;
    suggestLead: (hits: Array<Record<string, string>>, family: string, school: string, pickedId: string) => { name: string } | null;
    normalizeLead: (row: Record<string, unknown>) => Record<string, unknown> | null;
    matchLeads: (rows: Array<Record<string, string>>, query: string, limit?: number) => Array<{ id: string }>;
    textStatus: (res: { status?: number; body?: Record<string, unknown> }) => { text: string; bad: boolean };
  };
  const next = deskLead.applyLeadPick(
    { path: 'new', school: 'verona', plan: 'standard', family: '', discount: 'fam30', handoff: 'phone' },
    { id: '00000000-0000-4000-8000-0000000000c1', familyName: 'Cole', guardianName: 'Jordan Cole', locationId: 'waunakee', name: 'Avery Cole', source: 'Website', stage: 'New' },
  );
  assert.equal(next.leadId, '00000000-0000-4000-8000-0000000000c1');
  assert.equal(next.school, 'waunakee');
  assert.equal(next.family, 'Cole');
  assert.equal(next.handoff, '');
  assert.match(next.leadMeta, /Waunakee/);
  assert.match(next.leadMeta, /Website/);
  const suggestion = deskLead.suggestLead(
    [{ id: '00000000-0000-4000-8000-0000000000c1', name: 'Avery Cole', familyName: 'Cole', guardianName: 'Jordan Cole', locationId: 'waunakee' }],
    'Cole',
    'waunakee',
    '',
  );
  assert.equal(suggestion && suggestion.name, 'Avery Cole');
  assert.equal(deskLead.suggestLead(
    [{ id: 'x', name: 'Avery Cole', familyName: 'Cole', guardianName: 'Jordan Cole', locationId: 'verona' }],
    'Cole',
    'waunakee',
    '',
  ), null);
  const cleaned = deskLead.normalizeLead({ id: '00000000-0000-4000-8000-0000000000c1', name: 'Avery Cole', phone: '+15555550100', email: 'avery@example.test' });
  assert.equal(cleaned && 'phone' in cleaned, false);
  assert.equal(cleaned && 'email' in cleaned, false);
  assert.equal(deskLead.matchLeads([{ id: 'a', name: 'Avery Cole', familyName: 'Cole' }], 'c', 10).length, 0);
  assert.equal(deskLead.textStatus({ status: 200, body: { sent: true, status: 'sent' } }).text, 'Link texted');
  assert.equal(deskLead.textStatus({ status: 200, body: { disabled: true, status: 'disabled' } }).text, 'Texting is turned off');
});

test('enroll fields force dark text and the date input cannot overflow', () => {
  const root = dirname(fileURLToPath(import.meta.url));
  const css = readFileSync(join(root, '../ui/enroll.css'), 'utf8');
  const portal = readFileSync(join(root, '../ui/portal.css'), 'utf8');
  const js = readFileSync(join(root, '../ui/enroll.js'), 'utf8');
  assert.match(css, /-webkit-text-fill-color:\s*#10131c/);
  assert.match(css, /min-width:\s*0/);
  assert.match(css, /-webkit-appearance:\s*none/);
  assert.match(css, /input\[type="date"\]/);
  assert.match(portal, /-webkit-text-fill-color:\s*var\(--fg\)/);
  assert.match(portal, /-webkit-appearance:\s*none/);
  assert.match(js, /\/v1\/members\/search\?q=/);
  assert.match(js, /\/v1\/leads\/search\?q=/);
  assert.match(js, /MEMBER_SEARCH_MS = 250/);
  assert.match(js, /Text them the link/);
  assert.match(js, /Copy link/);
  assert.match(js, /Possible existing lead:/);
  assert.match(js, /\/v1\/enroll\/text-link/);
  assert.match(js, /\/v1\/enroll\/from-lead/);
});
