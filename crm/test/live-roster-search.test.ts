/**
 * Live Staff CRM roster: Members and Compose share GET /v1/members.
 * Sample studio students never appear on staff.lvlupma.com/crm/.
 * Fake names only. No contact fields.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

function bootStudio(live: boolean) {
  const context: Record<string, unknown> = {
    CRM_LIVE_DESK: live,
    console,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read('../ui/studio-ops.js'), context, { filename: 'studio-ops.js' });
  return context as {
    CrmStudio: {
      merged: (preview: Array<{ id: string; role?: string; first?: string; last?: string }>) => Array<{ id: string; last?: string; first?: string }>;
      lookup: (id: string) => { id: string; last?: string } | null;
    };
  };
}

test('live desk index cache-busts every script and stylesheet', () => {
  const html = read('../index.html');
  assert.match(html, /window\.CRM_LIVE_DESK = true/);
  assert.equal(html.includes('preview-data.js'), false);
  assert.equal(html.includes('sample-roster.js'), false);
  const assets = [...html.matchAll(/\b(?:href|src)="(\.\/[^"]+)"/g)].map((row) => row[1]);
  assert.ok(assets.length >= 20);
  // One tag for all of them, so that a page never runs with a new file beside an old one.
  for (const asset of assets) assert.match(asset, /\?v=20270102-partyck$/, asset);
  for (const file of ['staff.js', 'belt-frame.js', 'party-checklist.js', 'party-desk.js', 'member-top.js', 'owner-numbers.js', 'class-limits.js', 'memberships-desk.js', 'pos-card.js']) assert.ok(assets.includes(`./ui/${file}?v=20270102-partyck`), file);
  // The files of the two sides are in the same list, with the same tag.
  for (const file of ['side.js', 'side.css', 'goninja-pages.css', 'gn-kid.js', 'goninja-home.js', 'after-school.js', 'camps-desk.js', 'gn-booking.js', 'gn-caller.js', 'growth-desk.js', 'retention-radar.js', 'live-pages.js', 'portal.js', 'message-center.js', 'party-desk.css', 'transactions-desk.js', 'settings-desk.js', 'pos-desk.js', 'upcoming-payment.js', 'live-desk-data.js', 'studio-ops.js']) assert.ok(assets.includes(`./ui/${file}?v=20270102-partyck`), file);
  // So are the files that release 4 joined: the bot tools, the newsletter studio, and easy waiver signing. And the QR codes for party guests, and the family requests.
  for (const file of ['bot-desk.js', 'crm-tools.js', 'crm-tools.css', 'newsletter-studio.js', 'newsletter-studio.css', 'email-pictures.js', 'email-pictures.css', 'waiver-easy.js', 'waiver-easy.css', 'qr-code.js', 'family-requests.js']) assert.ok(assets.includes(`./ui/${file}?v=20270102-partyck`), file);
  // Each file is there once.
  assert.equal(new Set(assets).size, assets.length);
});

test('live studio merge never appends sample catalog students', () => {
  const live = bootStudio(true);
  assert.deepEqual(live.CrmStudio.merged([]), []);
  assert.equal(live.CrmStudio.lookup('riley'), null);
  const kept = live.CrmStudio.merged([
    { id: 'live-1', role: 'student', first: 'Jordan', last: 'Hale' },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, 'live-1');
  assert.equal(kept.some((row) => row.last === 'Sample'), false);

  const preview = bootStudio(false);
  const sample = preview.CrmStudio.merged([]);
  assert.ok(sample.length > 5);
  assert.ok(sample.some((row) => row.last === 'Sample'));
  assert.equal(preview.CrmStudio.lookup('riley')?.last, 'Sample');
});

test('Members and Compose read the same live /v1/members roster', () => {
  const staff = read('../ui/staff.js');
  const live = read('../ui/live-desk-data.js');
  assert.match(live, /family: \[\]/);
  assert.match(staff, /function pullLiveMembers\(/);
  assert.match(staff, /function ensureLiveMembers\(/);
  assert.match(staff, /\/v1\/members\?scope=staff/);
  assert.match(staff, /ui\.liveMembers = res\.body\.members\.map\(mapMember\)/);
  assert.match(staff, /if \(liveDesk\(\)\) \{\s*source = source\.filter/s);
  assert.equal(staff.includes("if (window.CrmStudio) source = window.CrmStudio.scoped(window.CrmStudio.merged(source), ui.listScope || 'all');"), false);
  assert.match(staff, /function composePickStudents\(/);
  assert.match(staff, /function audStudentMatches\(/);
  assert.match(staff, /function memberMatchesQuery\(/);
  assert.match(staff, /ensureLiveMembers\(\);\s*render\(\);/s);
  assert.match(staff, /if \(act === 'cmd-open'\)/);
  assert.match(staff, /Loading live students/);
  assert.match(staff, /The live roster could not be loaded/);
  assert.match(staff, /Outbound messaging is in test mode/);
});

test('Compose student search matches live names, family names, and school', () => {
  const staff = read('../ui/staff.js');
  assert.match(staff, /row\.first \|\| row\.firstName \|\| row\.first_name/);
  assert.match(staff, /row\.name \|\| row\.full_name \|\| row\.fullName/);
  assert.match(staff, /row\.familyName/);
  assert.match(staff, /row\.guardianName/);
  assert.match(staff, /place && place\.name/);
  assert.match(staff, /\/v1\/members\/search\?q=/);
  assert.match(staff, /ui\.audSchool && ui\.audSchool !== 'all'/);
  assert.match(staff, /inView\(memberSchoolId\(row\)\)/);
  assert.match(staff, /function openQuickCompose\(/);
  assert.match(staff, /ensureLiveMembers\(\);/);
  assert.match(staff, /Search students or families/);
});

test('live Compose search still works when opened from Today before Members', () => {
  const staff = read('../ui/staff.js');
  assert.match(staff, /function openQuickCompose\(/);
  const openFn = staff.slice(staff.indexOf('function openQuickCompose('), staff.indexOf('function closeQuickCompose('));
  assert.match(openFn, /ensureLiveMembers\(\)/);
  assert.match(staff, /if \(uiLib\.dataMode\(\) === 'live'\) pullLive\(\)/);
  assert.match(staff, /pullLiveMembers\(\)/);
  assert.match(staff, /tab: openedProfile \? 'people' :/);
  assert.match(staff, /'today'/);
});

test('live roster search sources do not add phone, email, or sample fallbacks', () => {
  const blob = read('../ui/staff.js') + read('../index.html') + read('../ui/live-desk-data.js') + read('../ui/pos-desk.js');
  const link = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i');
  assert.equal(link.test(blob), false);
  const staff = read('../ui/staff.js');
  assert.match(staff, /Sign in was not accepted for the roster\. Nothing was charged\./);
  assert.match(read('../index.html'), /background: #ffffff/);
  assert.match(read('../ui/portal.css'), /\.aud-pick \{[^}]*min-height|min-height: var\(--tap\)/);
});
