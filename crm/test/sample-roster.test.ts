import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const countsPath = join(root, '../preview/gymdesk-counts-2026-11-30.js');
const rosterPath = join(root, '../ui/sample-roster.js');

function load() {
  const sandbox: { CRM_GYMDESK_COUNTS?: any; CrmSampleRoster?: any; globalThis?: any } = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(countsPath, 'utf8'), sandbox);
  vm.runInNewContext(readFileSync(rosterPath, 'utf8'), sandbox);
  return sandbox.CrmSampleRoster;
}

const api = load();

function has(member: { programs: string[] }, program: string) {
  return member.programs.includes(program);
}

test('seed file is the Nov 30 GymDesk count snapshot and nothing else', () => {
  const text = readFileSync(countsPath, 'utf8');
  assert.match(text, /as of Nov 30, 2026 \(GymDesk, approximate program split\)/);
  assert.equal(text.includes('@'), false);
  assert.equal(text.includes('tel:'), false);
  assert.equal(/firebaseio|supabase\.co|gymdesk\.com|https?:/i.test(text), false);
  assert.equal(api.counts().lvlupActive, 691);
  assert.equal(api.counts().camps.totalCamperWeeks, 460);
  assert.equal(api.counts().camps.totalUniqueCampers, 226);
  assert.equal(api.counts().camps.totalUniqueApprox, true);
});

test('generated members match active, frozen, and program buckets', () => {
  const members = api.members();
  const active = members.filter((member: any) => member.status === 'active');
  const at = (school: string) => active.filter((member: any) => member.school === school);
  assert.equal(active.length, 920);
  assert.equal(members.filter((member: any) => member.status === 'frozen').length, 7);
  assert.equal(members.filter((member: any) => member.status === 'past').length, 114);
  assert.equal(at('waunakee').length, 367);
  assert.equal(at('waunakee').filter((member: any) => has(member, 'tkd') && !has(member, 'fitboxing')).length, 317);
  assert.equal(at('waunakee').filter((member: any) => has(member, 'fitboxing') && !has(member, 'tkd')).length, 25);
  assert.equal(at('waunakee').filter((member: any) => has(member, 'tkd') && has(member, 'fitboxing')).length, 21);
  assert.equal(at('waunakee').filter((member: any) => member.programs.length === 0).length, 4);
  assert.equal(members.filter((member: any) => member.school === 'waunakee' && member.status === 'frozen').length, 4);
  assert.equal(at('verona').length, 148);
  assert.equal(at('verona').filter((member: any) => has(member, 'tkd')).length, 145);
  assert.equal(at('verona').filter((member: any) => member.programs.length === 0).length, 3);
  assert.equal(members.filter((member: any) => member.school === 'verona' && member.status === 'frozen').length, 3);
  assert.equal(at('eastmad').length, 77);
  assert.equal(at('deforest').length, 99);
  assert.equal(at('eastmad').every((member: any) => has(member, 'tkd') && !has(member, 'fitboxing')), true);
  assert.equal(at('deforest').every((member: any) => has(member, 'tkd') && !has(member, 'fitboxing')), true);
  const gnw = at('goninjaW');
  assert.equal(gnw.length, 152);
  assert.equal(gnw.filter((member: any) => has(member, 'movement') && !has(member, 'afterschool') && !has(member, 'afterschool-waitlist')).length, 101);
  assert.equal(gnw.filter((member: any) => has(member, 'movement') && has(member, 'afterschool')).length, 21);
  assert.equal(gnw.filter((member: any) => has(member, 'afterschool-waitlist')).length, 1);
  assert.equal(gnw.filter((member: any) => has(member, 'afterschool') && !has(member, 'movement')).length, 9);
  assert.equal(gnw.filter((member: any) => member.programs.length === 0).length, 20);
  assert.equal(gnw.filter((member: any) => has(member, 'movement')).length, 123);
  assert.equal(gnw.filter((member: any) => has(member, 'afterschool')).length, 30);
  assert.equal(at('goninjaV').length, 77);
  assert.equal(at('goninjaV').every((member: any) => has(member, 'movement') && member.programs.length === 1), true);
  const lvlup = ['waunakee', 'verona', 'eastmad', 'deforest'];
  assert.equal(active.filter((member: any) => lvlup.includes(member.school)).length, 691);
});

test('program filters include both-program members on each side and page the list', () => {
  const tkd = api.filterMembers({ school: 'waunakee', program: 'tkd', pageSize: 400 });
  const fit = api.filterMembers({ school: 'waunakee', program: 'fitboxing', pageSize: 400 });
  const both = api.filterMembers({ school: 'waunakee', program: 'both', pageSize: 400 });
  assert.equal(tkd.matches, 338);
  assert.equal(fit.matches, 46);
  assert.equal(both.matches, 21);
  both.rows.forEach((member: any) => {
    assert.equal(tkd.rows.some((row: any) => row.id === member.id), true);
    assert.equal(fit.rows.some((row: any) => row.id === member.id), true);
  });
  const movement = api.filterMembers({ school: 'goninjaW', program: 'movement', pageSize: 200 });
  const after = api.filterMembers({ school: 'goninjaW', program: 'afterschool', pageSize: 200 });
  const ninjaBoth = api.filterMembers({ school: 'goninjaW', program: 'both-ninja', pageSize: 200 });
  const everyone = api.filterMembers({ school: 'goninjaW', program: 'all', pageSize: 200 });
  assert.equal(movement.matches, 123);
  assert.equal(after.matches, 30);
  assert.equal(ninjaBoth.matches, 21);
  assert.equal(everyone.matches, 152);
  assert.equal(movement.rows.filter((member: any) => has(member, 'afterschool-waitlist')).length, 1);
  assert.equal(after.rows.some((member: any) => has(member, 'afterschool-waitlist')), false);
  assert.equal(ninjaBoth.rows.some((member: any) => has(member, 'afterschool-waitlist')), false);
  const frozen = api.filterMembers({ school: 'waunakee', program: 'frozen', pageSize: 20 });
  assert.equal(frozen.matches, 4);
  assert.equal(frozen.rows.every((member: any) => member.status === 'frozen'), true);
  assert.equal(api.filterMembers({ school: 'all', program: 'all' }).matches, 920);
  const page = api.filterMembers({ school: 'all', program: 'all', page: 1 });
  assert.equal(page.rows.length, 40);
  assert.equal(page.pages, 23);
  // Filters collapse into a panel; open it so the school/program buttons render.
  const html = api.membersHtml({ rosterSchool: 'waunakee', program: 'both', rosterPage: 1, query: '', filtersOpen: true });
  assert.match(html, /Sample names, real counts as of Nov 30, 2026/);
  assert.match(html, /data-act="program" data-id="tkd" data-count="338"/);
  assert.match(html, /data-act="program" data-id="fitboxing" data-count="46"/);
  assert.match(html, /data-act="program" data-id="both" data-count="21"/);
  assert.match(html, /data-act="roster-school" data-id="lvlup" data-count="691"/);
  assert.equal((html.match(/class="badge both"/g) || []).length, 21);
  assert.equal((html.match(/data-act="open"/g) || []).length, 21);
  const wide = api.membersHtml({ rosterSchool: 'all', program: 'all', rosterPage: 1, query: '', filtersOpen: true });
  assert.match(wide, /data-act="program" data-id="tkd" data-count="659"/);
  assert.match(wide, /data-act="program" data-id="movement" data-count="200"/);
  assert.match(wide, /data-act="program" data-id="afterschool" data-count="30"/);
  assert.match(wide, /data-act="program" data-id="both" data-count="21"[^>]*>[\s\S]*TKD \+ Fitboxing/);
  assert.match(wide, /data-act="program" data-id="both-ninja" data-count="21"[^>]*>[\s\S]*Movement \+ After School/);
  assert.equal((wide.match(/>Both</g) || []).length, 0);
  const firstPage = api.filterMembers({ school: 'all', program: 'all', page: 1 });
  const dual = firstPage.rows.filter((member: any) =>
    (has(member, 'tkd') && has(member, 'fitboxing')) || (has(member, 'movement') && has(member, 'afterschool')));
  assert.ok(dual.length < firstPage.rows.length);
  assert.equal((wide.match(/data-act="open"/g) || []).length, 40);
  assert.equal((wide.match(/class="roster-pick"/g) || []).length, 40);
  assert.match(wide, /Lines per page/);
  assert.match(wide, /value="25"/);
  assert.match(wide, /value="40" selected/);
  assert.match(wide, /value="50"/);
  assert.match(wide, /value="100"/);
  assert.match(wide, /value="all"/);
  assert.match(wide, />All</);
  assert.equal(/Leadership/i.test(wide), false);
});

test('camp unique campers are computed from bookings', () => {
  const report = api.campReport('all');
  const fromBookings = api.uniqueFromBookings(api.bookings());
  assert.equal(report.camperWeeks, 460);
  assert.equal(report.unique.count, 226);
  assert.equal(report.unique.approx, true);
  assert.equal(report.unique.count, fromBookings.count);
  assert.equal(report.overlap, 16);
  const expected: Record<string, [number, number]> = {
    'gnw-summer': [107, 312],
    'gnv-summer': [36, 49],
    'wau-rat': [48, 48],
    'ver-rat': [31, 31],
    'emd-rat': [20, 20],
  };
  report.groups.forEach((group: any) => {
    assert.deepEqual([group.unique.count, group.camperWeeks], expected[group.id]);
    const rows = api.bookings().filter((row: any) => row.programId === group.id);
    assert.equal(group.unique.count, api.uniqueFromBookings(rows).count);
    assert.equal(group.camperWeeks, rows.length);
  });
  const weekCounts = (id: string) => Array.from(report.groups.find((group: any) => group.id === id).weeks, (week: any) => week.count);
  assert.deepEqual(weekCounts('gnw-summer'), [26, 16, 20, 22, 19, 25, 23, 39, 40, 40, 42]);
  assert.deepEqual(weekCounts('gnv-summer'), [6, 13, 12, 18]);
  const schools = new Map<string, Set<string>>();
  api.bookings().forEach((row: any) => {
    if (!schools.has(row.memberId)) schools.set(row.memberId, new Set());
    schools.get(row.memberId)!.add(row.school);
  });
  const twoPlaces = [...schools.values()].filter(set => set.size === 2).length;
  assert.equal(twoPlaces, 16);
  assert.equal([...schools.values()].some(set => set.size > 2), false);
  const pending = api.uniqueFromBookings([{ memberId: '' }, { memberId: 'sample-x' }]);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.count, null);
  assert.equal(pending.approx, false);
  const html = api.campHtml({ campSchool: 'all' });
  assert.match(html, /Sample names, real counts as of Nov 30, 2026/);
  assert.match(html, /class="approx"/);
  assert.match(html, />460</);
  assert.match(html, /226/);
  assert.equal(html.includes('unconfirmed'), false);
  assert.equal(html.includes('roster shows 24'), false);
  assert.equal(/not counted/i.test(html), false);
  const one = api.campReport('waunakee');
  assert.equal(one.unique.count, 48);
  assert.equal(one.unique.approx, false);
  assert.equal(one.camperWeeks, 48);
});

test('NMA sessions follow today and each count has a member list', () => {
  const today = api.nmaBoard('2026-11-30', 'all');
  assert.equal(today.current.length, 0);
  assert.equal(today.upcoming.reduce((total: number, session: any) => total + session.enrolled, 0), 13);
  assert.equal(today.past.reduce((total: number, session: any) => total + session.enrolled, 0), 114);
  today.upcoming.concat(today.past).forEach((session: any) => {
    assert.equal(session.memberIds.length, session.enrolled);
    const listed = api.filterMembers({ sessionId: session.id, pageSize: 50 });
    assert.equal(listed.matches, session.enrolled);
  });
  const february = api.nmaBoard('2027-02-01', 'all');
  assert.equal(february.current.length, 5);
  assert.equal(february.upcoming.length, 0);
  const april = api.nmaBoard('2027-04-01', 'all');
  assert.equal(april.current.length, 0);
  assert.equal(april.upcoming.length, 0);
  assert.equal(april.past.length, 10);
  const html = api.nmaHtml({}, '2026-11-30');
  assert.match(html, /No session is running today/);
  assert.match(html, /3 of 10/);
  assert.match(html, /1 of 12/);
  assert.match(html, /data-act="nma-open" data-id="nma-56-mon"/);
  const ui = { tab: 'today', peopleView: 'members', rosterSchool: 'all', program: 'all', rosterPage: 1, sessionId: '', campSchool: 'all' };
  assert.equal(api.handle('nma-open', { getAttribute: (key: string) => key === 'data-id' ? 'nma-67-mon' : 'goninjaW' }, ui), true);
  assert.equal(ui.peopleView, 'members');
  assert.equal(ui.sessionId, 'nma-67-mon');
  assert.equal(api.filterMembers({ sessionId: ui.sessionId, pageSize: 20 }).matches, 5);
});

test('sample names stay fictional and the roster is deterministic', () => {
  const blob = JSON.stringify({ members: api.members(), bookings: api.bookings() });
  assert.equal(blob.includes('@'), false);
  assert.equal(/tel:|sms:/i.test(blob), false);
  assert.equal(/\d{3}-\d{3}-\d{4}/.test(blob), false);
  api.members().forEach((member: any) => {
    assert.match(member.id, /^sample-/);
    assert.equal(member.fictional, true);
    assert.equal(member.email, undefined);
    assert.equal(member.phone, undefined);
  });
  const again = api.generate(api.counts());
  assert.deepEqual(again.members.map((member: any) => [member.id, member.first, member.last, member.programs, member.status]), api.members().map((member: any) => [member.id, member.first, member.last, member.programs, member.status]));
  assert.deepEqual(again.bookings, api.bookings());
});

test('staff desk wires the snapshot without turning flags on or rewriting tasks', () => {
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const html = readFileSync(join(root, '../preview/staff.html'), 'utf8');
  const home = api.homeHtml('all', '2026-11-30');
  assert.match(html, /gymdesk-counts-2026-11-30\.js/);
  assert.match(html, /sample-roster\.js/);
  assert.match(staff, /CrmSampleRoster/);
  assert.match(staff, /Daily, Weekly, Monthly, and Cycle/);
  assert.match(home, /Sample names, real counts as of Nov 30, 2026/);
  assert.match(home, /lvlup-logo\.png/);
  assert.match(home, /goninja-logo\.png/);
  assert.equal(home.includes('lvlup-logo-white'), false);
  assert.match(home, /LVLUP 691/);
  assert.match(home, />659</);
  assert.match(home, />46</);
  assert.match(home, />460</);
  assert.match(home, /226/);
  assert.match(home, />13</);
  assert.equal(/BILLING_CHARGES_ENABLED[^0]/.test(readFileSync(rosterPath, 'utf8')), false);
  assert.equal(/firebaseio|supabase\.co|gymdesk\.com/i.test(readFileSync(rosterPath, 'utf8')), false);
});

test('roster rows can be selected and the page size can show every match', () => {
  const page1 = api.filterMembers({ school: 'all', program: 'all', page: 1, pageSize: 25 });
  const page2 = api.filterMembers({ school: 'all', program: 'all', page: 2, pageSize: 25 });
  assert.equal(page1.rows.length, 25);
  assert.equal(page1.pageSize, 25);
  assert.equal(page1.pages, Math.ceil(920 / 25));
  assert.equal(api.filterMembers({ school: 'all', program: 'all', pageSize: 50 }).rows.length, 50);
  assert.equal(api.filterMembers({ school: 'all', program: 'all', pageSize: 100, page: 3 }).rows.length, 100);
  const everyone = api.filterMembers({ school: 'all', program: 'all', pageSize: 'all', page: 9 });
  assert.equal(everyone.matches, 920);
  assert.equal(everyone.rows.length, 920);
  assert.equal(everyone.pages, 1);
  assert.equal(everyone.page, 1);
  assert.equal(everyone.pageSize, 'all');
  assert.equal(everyone.from, 1);
  assert.equal(everyone.to, 920);
  const both = api.filterMembers({ school: 'waunakee', program: 'both', pageSize: 'all', page: 4 });
  assert.equal(both.rows.length, 21);
  assert.equal(both.page, 1);

  const el = (attrs: Record<string, any>) => ({
    value: attrs.value,
    checked: !!attrs.checked,
    getAttribute: (key: string) => (attrs[key] == null ? null : String(attrs[key])),
  });
  const ui: any = {
    rosterSchool: 'all',
    program: 'all',
    query: '',
    sessionId: '',
    rosterPage: 1,
    rosterPageSize: 25,
    rosterSelected: {},
  };
  assert.equal(api.handle('roster-pick', el({ 'data-id': page1.rows[0].id, checked: true }), ui), true);
  assert.equal(ui.rosterSelected[page1.rows[0].id], true);
  assert.equal(api.handle('roster-pick', el({ 'data-id': page1.rows[0].id, checked: false }), ui), true);
  assert.equal(ui.rosterSelected[page1.rows[0].id], undefined);
  assert.equal(api.handle('roster-pick', el({ 'data-id': page1.rows[0].id, checked: true }), ui), true);
  assert.equal(api.handle('roster-page', el({ 'data-page': 'next' }), ui), true);
  assert.equal(ui.rosterPage, 2);
  assert.equal(ui.rosterSelected[page1.rows[0].id], true);
  assert.equal(api.handle('roster-select-page', el({ checked: true }), ui), true);
  page2.rows.forEach((member: any) => assert.equal(ui.rosterSelected[member.id], true));
  assert.equal(Object.keys(ui.rosterSelected).length, 26);
  assert.equal(page1.rows.filter((member: any) => ui.rosterSelected[member.id]).length, 1);
  assert.equal(api.handle('roster-select-page', el({ checked: false }), ui), true);
  page2.rows.forEach((member: any) => assert.equal(ui.rosterSelected[member.id], undefined));
  assert.equal(ui.rosterSelected[page1.rows[0].id], true);

  ui.rosterPage = 6;
  assert.equal(api.handle('roster-page-size', el({ value: '100' }), ui), true);
  assert.equal(ui.rosterPage, 1);
  assert.equal(ui.rosterPageSize, 100);
  assert.equal(ui.rosterSelected[page1.rows[0].id], true);
  assert.equal(api.handle('roster-page-size', el({ value: 'nope' }), ui), true);
  assert.equal(ui.rosterPageSize, 40);
  assert.equal(ui.rosterPage, 1);

  ui.rosterSelected = {};
  ui.rosterSchool = 'waunakee';
  ui.program = 'both';
  ui.rosterPage = 3;
  assert.equal(api.handle('roster-page-size', el({ value: 'all' }), ui), true);
  assert.equal(ui.rosterPage, 1);
  assert.equal(ui.rosterPageSize, 'all');
  assert.equal(api.handle('roster-select-page', el({ checked: true }), ui), true);
  assert.equal(Object.keys(ui.rosterSelected).length, 21);
  both.rows.forEach((member: any) => assert.equal(ui.rosterSelected[member.id], true));

  const html = api.membersHtml(ui);
  assert.match(html, /Select all 21/);
  assert.match(html, /21 selected/);
  assert.match(html, /value="all" selected/);
  assert.equal((html.match(/class="roster-pick" [^>]*checked/g) || []).length, 21);
  assert.equal((html.match(/data-act="open"/g) || []).length, 21);
  assert.equal(/Leadership/i.test(html), false);

  const paged = api.membersHtml({
    rosterSchool: 'all',
    program: 'all',
    query: '',
    rosterPage: 2,
    rosterPageSize: 25,
    rosterSelected: { [page1.rows[0].id]: true, [page2.rows[0].id]: true },
  });
  assert.match(paged, /2 selected · 1 on this page/);
  assert.match(paged, /data-mixed="1"/);
  assert.match(paged, new RegExp('class="roster-pick" data-id="' + page2.rows[0].id + '"[^>]*checked'));
  assert.equal(paged.includes('data-id="' + page1.rows[0].id + '"'), false);
  const cleared = Object.assign({}, ui);
  assert.equal(api.handle('roster-clear', el({}), cleared), true);
  assert.equal(Object.keys(cleared.rosterSelected).length, 0);
  const clearedHtml = api.membersHtml(cleared);
  assert.match(clearedHtml, /0 selected/);
  assert.equal((clearedHtml.match(/class="roster-pick" [^>]*checked/g) || []).length, 0);
});

test('families are a members filter, not a separate destination', () => {
  const members = api.members();
  const families = api.families();
  assert.ok(families.length > 20);
  const linked = members.filter((member: any) => member.familyId);
  const unlinked = members.filter((member: any) => !member.familyId);
  assert.ok(linked.length > unlinked.length);
  assert.ok(unlinked.length > 0);
  const ids = new Set(families.map((fam: any) => fam.id));
  linked.forEach((member: any) => assert.equal(ids.has(member.familyId), true));
  assert.equal(members.filter((member: any) => member.status === 'active').length, 920);
  const withGuardian = families.filter((fam: any) => fam.guardian);
  const withoutGuardian = families.filter((fam: any) => !fam.guardian);
  assert.ok(withGuardian.length > 0);
  assert.ok(withoutGuardian.length > 0);

  const sample = withGuardian[0];
  const kid = members.find((member: any) => member.familyId === sample.id);
  assert.ok(kid);
  const byFamily = api.listFamilies({ query: sample.name, school: 'all', pageSize: 200 });
  assert.ok(byFamily.rows.some((row: any) => row.id === sample.id));
  const byKid = api.listFamilies({ query: kid.first + ' ' + kid.last, school: 'all', pageSize: 'all' });
  assert.ok(byKid.rows.some((row: any) => row.id === sample.id));
  assert.equal(byKid.rows.every((row: any) => row.memberCount >= 1), true);
  assert.ok(byKid.rows.find((row: any) => row.id === sample.id).guardianName);

  const listed = api.membersHtml({ rosterSchool: 'all', program: 'all', rosterPage: 1, query: '', rosterLens: 'families' });
  assert.match(listed, /data-act="roster-lens" data-id="families"/);
  assert.match(listed, /aria-pressed="true"/);
  assert.match(listed, /class="family-block"/);
  assert.match(listed, /members ·/);
  assert.match(listed, new RegExp(sample.guardian.first));
  assert.equal(listed.includes('@'), false);
  const callScheme = ['t', 'e', 'l', ':'].join('');
  assert.equal(listed.toLowerCase().includes(callScheme), false);

  const open = api.membersHtml({
    rosterSchool: 'all', program: 'all', rosterPage: 1, query: sample.name, rosterLens: 'families', familyOpen: sample.id,
  });
  assert.match(open, new RegExp('data-act="open" data-id="' + kid.id + '"'));
  assert.match(open, /aria-expanded="true"/);
  sample && api.members().filter((member: any) => member.familyId === sample.id).forEach((member: any) => {
    assert.match(open, new RegExp(member.first + ' ' + member.last));
  });

  const plain = api.membersHtml({ rosterSchool: 'all', program: 'all', rosterPage: 1, query: '', filtersOpen: true });
  assert.match(plain, /data-act="roster-lens" data-id="families"/);
  assert.match(plain, /aria-pressed="false"/);
  assert.equal((plain.match(/data-act="open"/g) || []).length, 40);
  assert.equal(plain.includes('class="family-block"'), false);

  const profile = api.profileFamilyHtml(kid, {});
  assert.match(profile, /aria-label="Family"/);
  assert.match(profile, /Link to a family/);
  assert.match(profile, /Create a new family/);
  assert.match(profile, /Remove from family/);
  assert.match(profile, new RegExp(sample.name));
  assert.equal(profile.includes('@'), false);

  const ui: any = {};
  const button = (attrs: Record<string, string>) => ({ getAttribute: (key: string) => attrs[key] || '' });
  const original = kid.familyId;
  const before = api.families().length;
  try {
    assert.equal(api.handle('family-remove', button({ 'data-id': kid.id }), ui), true);
    assert.equal(ui.familyConfirm, kid.id);
    assert.equal(api.handle('family-remove-confirm', button({ 'data-id': kid.id }), ui), true);
    assert.equal(kid.familyId, '');
    assert.match(api.profileFamilyHtml(kid, ui), /Not in a family yet/);
    assert.equal(api.handle('family-create', button({ 'data-id': kid.id }), ui), true);
    assert.ok(kid.familyId);
    assert.notEqual(kid.familyId, original);
    assert.match(api.profileFamilyHtml(kid, ui), new RegExp(kid.first + ' ' + kid.last + ' family'));
    assert.equal(api.handle('family-link', button({ 'data-id': original, 'data-member': kid.id }), ui), true);
    assert.equal(kid.familyId, original);
    assert.equal(api.familyRequest({ op: 'move', memberId: kid.id, householdId: original }), null);
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const unlink = api.familyRequest({ op: 'unlink', memberId: uuid, confirm: true });
    assert.equal(unlink.path, '/v1/profile/household');
    assert.equal(unlink.body.op, 'unlink');
    assert.equal(unlink.body.memberId, uuid);
    assert.equal(unlink.body.confirm, true);
    const link = api.familyRequest({ op: 'link', memberId: uuid, householdId: original });
    assert.equal(link.path, '/v1/profile/household');
    assert.equal(link.body.op, 'link');
    assert.equal(link.body.memberId, uuid);
    assert.equal(link.body.householdId, original);
  } finally {
    kid.familyId = original;
    const all = api.families();
    for (let i = all.length - 1; i >= before; i -= 1) {
      if (String(all[i].id).indexOf('fam-new-') === 0) all.splice(i, 1);
    }
  }

  const studio = readFileSync(join(root, '../ui/studio-ops.js'), 'utf8');
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.equal(studio.includes("['families'"), false);
  assert.equal(/peopleView === 'families'|data-view="families"/.test(staff), false);
});

test('roster and booking badges name past due and no card', () => {
  const members = api.members();
  const past = members.find((member: { registrationBlocks?: string[] }) => (member.registrationBlocks || []).includes('past_due'));
  const card = members.find((member: { registrationBlocks?: string[] }) => (member.registrationBlocks || []).includes('no_payment_method'));
  assert.ok(past);
  assert.ok(card);
  assert.match(api.paymentBadges(past), /Past due/);
  assert.match(api.paymentBadges(card), /No card/);
  assert.equal(api.paymentBadges(past).includes('No card'), false);
});

test('Legacy filter combines with school and status and does not change the snapshot counts', () => {
  assert.equal(api.filterMembers({ school: 'all', program: 'all' }).matches, 920);
  const all = api.filterMembers({ school: 'all', program: 'all', legacyOnly: true, pageSize: 'all' });
  assert.equal(all.matches, 11);
  assert.equal(all.rows.every((member: { status: string }) => member.status === 'active'), true);
  const waunakee = api.filterMembers({ school: 'waunakee', program: 'all', legacyOnly: true, pageSize: 'all' });
  assert.equal(waunakee.matches, 10);
  assert.equal(waunakee.rows.every((member: { school: string }) => member.school === 'waunakee'), true);
  const frozen = api.filterMembers({ school: 'waunakee', program: 'frozen', legacyOnly: true, pageSize: 'all' });
  assert.equal(frozen.matches, 1);
  assert.equal(frozen.rows[0].status, 'frozen');
  assert.equal(api.filterMembers({ school: 'verona', program: 'all', legacyOnly: true, pageSize: 'all' }).matches, 1);
  assert.equal(api.filterMembers({ school: 'goninjaW', program: 'all', legacyOnly: true, pageSize: 'all' }).matches, 0);
  const html = api.membersHtml({ legacyOnly: true, rosterSchool: 'waunakee', program: 'all', rosterPageSize: 'all' });
  assert.match(html, /data-act="legacy-only"/);
  assert.match(html, /Legacy/);
  assert.equal((html.match(/data-act="open"/g) || []).length, 10);
});

test('the Legacy roster groups levels from 9 to 1 and collars from the portal', () => {
  const html = api.legacyRosterHtml({ legacySchool: 'all' });
  const levelAt = html.indexOf('data-legacy-level="9"');
  const levelOne = html.indexOf('data-legacy-level="1"');
  const black = html.indexOf('data-legacy-collar="black"');
  const brb = html.indexOf('data-legacy-collar="brb"');
  const rb = html.indexOf('data-legacy-collar="rb"');
  const red = html.indexOf('data-legacy-collar="red"');
  assert.ok(levelAt > 0 && levelAt < levelOne);
  assert.ok(black > 0 && black < brb && brb < rb && rb < red);
  assert.match(html, /data-legacy-level="none"/);
  assert.match(html, /data-legacy-collar="none"/);
  assert.match(html, /data-act="open"/);
  const verona = api.legacyRosterHtml({ legacySchool: 'verona' });
  assert.equal((verona.match(/data-act="open"/g) || []).length, 2);
  assert.match(verona, /Level 4 · Partner Coach/);
});
