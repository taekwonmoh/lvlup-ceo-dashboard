/**
 * The chosen school is in the address, as ?school=verona before the #page, so staff can send a
 * coworker a link to one school. It survives a reload, Back and every #page. A school the login
 * cannot open gives way to its own, and nothing is said about it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { full } from './live-desk-fixtures.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const picked = (html: string) => /<select id="school-scope">[\s\S]*?<option value="([^"]+)" selected>/.exec(html)?.[1];
const pick = (desk: ReturnType<typeof bootDesk>, school: string) => desk.click('school-pick', { 'data-id': school });

type World = { schools?: string[] | null; home?: string; saved?: Record<string, string> };
/** Anything on the page that says the numbers or the classes of a school could not be read. */
const trouble = (html: string) => /could not be loaded|Classes did not load|First classes did not load|Not found/.test(html);
/** A desk, and every question it asked with the school it was asked for. */
function desk(address: string, world: World = {}) {
  const asked: string[] = [];
  const saves: string[] = [];
  const page = bootDesk(address, (path, body, method, query) => {
    asked.push(path + '|' + (query?.get('locationId') || ''));
    if (path === '/v1/me/prefs' && method === 'PATCH') { saves.push(body.home_school); return ok({ home_school: body.home_school }); }
    if (path === '/v1/me/prefs') return ok({ home_school: world.home || '' });
    if (path === '/v1/staff/me' && world.schools) return ok({ ...(full(path).body as object), allSchools: false, locationIds: world.schools });
    // The server refuses a school that is not on the login.
    const school = query?.get('locationId');
    if (school && school !== 'all' && world.schools && !world.schools.includes(school)) return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
    if (path === '/v1/first-classes/desk') return ok({ today: [], unmarked: [], tasks: [], canBook: false });
    return full(path);
  }, 1180, '10:00', world.saved || {});
  return { page, asked, saves };
}

test('the address carries the chosen school, and follows the picker without adding a step to Back', async () => {
  const { page, saves } = desk('#today');
  await page.settle();
  assert.equal(page.query(), '?school=all');
  assert.equal(page.where(), '#today');
  const depth = page.depth();
  pick(page, 'verona');
  await page.settle();
  assert.equal(page.query(), '?school=verona');
  assert.equal(page.where(), '#today', 'the page stays');
  assert.equal(page.depth(), depth, 'picking a school is not a step');
  assert.deepEqual(saves, ['verona']);
});

test('a link to one school opens that school, over the saved one and the one this device remembers', async () => {
  const { page, asked, saves } = desk('?school=verona#today', { home: 'waunakee', saved: { lvlupStaffSchoolScope: 'eastmad' } });
  await page.settle();
  assert.equal(picked(page.html()), 'verona');
  assert.equal(page.query(), '?school=verona');
  assert.ok(asked.includes('/v1/desk/today|verona'));
  assert.equal(asked.some(row => row.startsWith('/v1/desk/today|') && row !== '/v1/desk/today|verona'), false, 'nothing was asked for another school first');
  assert.deepEqual(saves, [], 'opening a link does not change the school saved for the login');
  assert.equal((page.context.localStorage as any).getItem('lvlupStaffSchoolScope'), 'eastmad', 'or the one this device remembers');
});

test('the school stays through the #pages, a reload, and Back', async () => {
  const { page } = desk('?school=verona#today');
  await page.settle();
  for (const hash of ['#schedule', '#events', '#members', '#settings-tax', '#floor']) {
    page.go(hash);
    await page.settle();
    assert.equal(page.query(), '?school=verona', hash);
    assert.equal(picked(page.html()), 'verona', hash);
  }
  // A reload is the same address opened again.
  const again = desk(page.query() + '#schedule').page;
  await again.settle();
  assert.equal(picked(again.html()), 'verona');
  assert.equal(again.where(), '#schedule');

  // Waunakee is picked on a later page. Back goes to the page before, and the picked school stays.
  pick(page, 'waunakee');
  await page.settle();
  assert.equal(page.query(), '?school=waunakee');
  const here = page.where();
  page.back();
  await page.settle();
  assert.notEqual(page.where(), here, 'Back went to the page before');
  assert.equal(picked(page.html()), 'waunakee', 'a picked school stays picked');
  assert.equal(page.query(), '?school=waunakee', 'and the address says the same');
  page.forward();
  await page.settle();
  assert.equal(page.where(), here);
  assert.equal(page.query(), '?school=waunakee');
});

test('a link to a school the login cannot open falls back to its own, with no error on the page', async () => {
  const { page, asked } = desk('?school=verona#today', { schools: ['waunakee', 'eastmad'], home: 'eastmad' });
  await page.settle();
  assert.equal(picked(page.html()), 'eastmad', 'the school saved for this login');
  assert.equal(page.query(), '?school=eastmad');
  assert.ok(asked.includes('/v1/desk/today|eastmad'), 'today was asked again for the right school');
  assert.equal(trouble(page.html()), false);
});

test('with no saved school, a login with several schools falls back to All Schools, and one school to that school', async () => {
  const several = desk('?school=verona#today', { schools: ['waunakee', 'eastmad'] });
  await several.page.settle();
  assert.equal(picked(several.page.html()), 'all');
  assert.equal(several.page.query(), '?school=all');
  assert.equal(trouble(several.page.html()), false);

  const one = desk('?school=verona#today', { schools: ['waunakee'] });
  await one.page.settle();
  assert.equal(picked(one.page.html()), 'waunakee');
  assert.equal(one.page.query(), '?school=waunakee');
  assert.ok(one.asked.includes('/v1/desk/today|waunakee'));
  assert.equal(trouble(one.page.html()), false);
});

test('without a link the login opens as before: its saved school, or All Schools for a login with every school', async () => {
  const owner = desk('#today');
  await owner.page.settle();
  assert.equal(picked(owner.page.html()), 'all');
  const lead = desk('#today', { schools: ['waunakee', 'verona'], home: 'verona' });
  await lead.page.settle();
  assert.equal(picked(lead.page.html()), 'verona');
  assert.equal(lead.page.query(), '?school=verona');
  assert.deepEqual(lead.saves, []);
});

test('a word in the address that is not a school is ignored', async () => {
  const { page } = desk('?school=eastmadison&view=week#today', { home: 'waunakee' });
  await page.settle();
  assert.equal(picked(page.html()), 'waunakee');
  assert.equal(page.query(), '?school=waunakee&view=week', 'the rest of the query is kept');
});

test('a school this device remembered for another login is asked again for the right one', async () => {
  const { page, asked } = desk('#today', { schools: ['waunakee'], saved: { lvlupStaffSchoolScope: 'verona' } });
  await page.settle();
  assert.equal(picked(page.html()), 'waunakee');
  assert.ok(asked.includes('/v1/desk/today|waunakee'));
  assert.equal(trouble(page.html()), false);
});

test('on a side, the address names the location of that side and a link opens it', async () => {
  const { ninja } = await import('./gn-pages-fixtures.ts');
  const lvlup = { lvlupStaffSide: JSON.stringify({ side: 'lvlup', lvlup: 'waunakee' }) };
  const S = ninja();
  const page = bootDesk('#today', S.answer, 1360, '', lvlup);
  await page.settle();
  assert.equal(page.query(), '?school=waunakee');

  // A link to Verona, opened on a device that last looked at Waunakee.
  const T = ninja();
  const linked = bootDesk('?school=verona#today', T.answer, 1360, '', lvlup);
  await linked.settle();
  assert.equal(linked.query(), '?school=verona');
  assert.ok(T.calls.some((row: any) => row.path === '/v1/desk/today' && /locationId=verona/.test(row.query)), 'today was asked for Verona');

  // A link to a Go Ninja location opens the Go Ninja side.
  const U = ninja();
  const other = bootDesk('?school=goninjaV#today', U.answer, 1360, '', lvlup);
  await other.settle();
  assert.equal(other.query(), '?school=goninjaV');
  assert.equal(JSON.parse((other.context.localStorage as any).getItem('lvlupStaffSide')).side, 'goninja');
});
