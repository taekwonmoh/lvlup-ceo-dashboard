/** The "Families to group" page: when its menu line shows, what it says before the button, and that one press sends what was shown. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const group = (key: string, level: string, over: Record<string, unknown> = {}) => ({
  key, level, familyIds: [key + '1', key + '2'], isNew: false, reasons: ['The same parent email is on both: dana@example.test.'], questions: [],
  families: [{ id: key + '1', parents: ['Dana Ash'], students: [{ id: 'a', name: key + ' <b>Ana', locationId: 'waunakee', current: true }] }, { id: key + '2', parents: ['Dana Ash'], students: [{ id: '', name: 'A student at Verona', locationId: 'verona', current: true }] }], ...over,
});
const check = (over: Record<string, unknown> = {}) => ({
  print: 'p1', canJoin: true, parents: ['Dana Ash'], payer: 'Dana Ash', notes: [], stops: [], cards: [], bills: [],
  logins: [{ name: 'Lee', email: 'lee@example.test', parent: true, before: ['Abe'], gains: ['Ana'], cards: true }], ...over,
});
function desk(answers: Record<string, unknown>) {
  const root: any = {};
  vm.runInNewContext(read('../ui/families-to-group.js'), { window: root });
  const page = root.CrmFamilyGroups;
  const sent: Array<{ path: string; body: any }> = [];
  const ctx = {
    esc: (value: unknown) => String(value ?? '').replace(/[&<>"]/g, one => `&#${one.charCodeAt(0)};`), live: true, school: 'all', render() {}, draw() {}, toast() {}, open() {},
    api: async (path: string, options?: any) => {
      sent.push({ path, body: options?.body });
      const name = path.split('/').pop()!;
      const answer = answers[name] as any;
      return answer?.error ? { ok: false, body: answer } : { ok: true, body: answer ?? {} };
    },
  };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
  return { page, ctx, sent, settle, html: () => page.page(ctx) as string, press: async (act: string, id = '') => { page.handle(act, { getAttribute: () => id }, ctx); await settle(); } };
}

test('the menu line needs the switch, and asking for it does not search for families', async () => {
  const d = desk({ 'family-groups?quick=1': { on: true } });
  assert.equal(d.page.on(), false);
  d.page.pull(d.ctx, false); await d.settle();
  assert.equal(d.page.on(), true);
  assert.deepEqual(d.sent.map(row => row.path), ['/v1/desk/family-groups?quick=1']);
  const staff = read('../ui/staff.js');
  assert.match(staff, /if \(id === 'family-groups'\) return !!window\.CrmFamilyGroups && window\.CrmFamilyGroups\.on\(\);/);
  assert.match(read('../ui/live-pages.js'), /'family-groups'/);
  const html = read('../index.html');
  for (const file of ['families-to-group.js', 'families-to-group.css']) assert.ok(html.includes(`./ui/${file}?v=`), file);
});

test('a saved link says that the page is off, and never talks about billing', async () => {
  const d = desk({ 'family-groups': { on: false } });
  assert.match(d.html(), /Looking for families\./);
  d.page.pull(d.ctx, true); await d.settle();
  assert.match(d.html(), /This page is switched off, or it is not on your login\./);
  assert.match(read('../ui/staff.js'), /if \(id === 'family-groups' && window\.CrmFamilyGroups\) return window\.CrmFamilyGroups\.page/);
});

test('one family: who would see more is said before the button, and the button sends what was shown', async () => {
  const d = desk({ 'family-groups': { on: true, groups: [group('A', 'likely')], joins: [], notFamily: [] }, check: check(), join: { state: 'joined' } });
  d.page.pull(d.ctx, true); await d.settle();
  await d.press('fg-tab', 'likely');
  await d.press('fg-pick', 'A');
  const html = d.html();
  assert.match(html, /Will now also see Ana: classes, bills, messages, and saved cards\./);
  assert.match(html, /Prices, bill dates, credits, and the card each bill uses stay the same\./);
  assert.equal(html.includes('<b>Ana'), false, 'names are escaped');
  assert.match(html, /data-act="fg-join">Group this family/);
  await d.press('fg-join');
  assert.deepEqual(JSON.parse(JSON.stringify(d.sent.find(row => row.path.endsWith('/join'))!.body)), { familyIds: ['A1', 'A2'], print: 'p1', asked: false });
});

test('something in the way, and a question, both keep the button off', async () => {
  const d = desk({ 'family-groups': { on: true, groups: [group('A', 'question', { questions: ['They have different parents.'] })], joins: [], notFamily: [] }, check: check() });
  d.page.pull(d.ctx, true); await d.settle();
  await d.press('fg-tab', 'question'); await d.press('fg-pick', 'A');
  assert.match(d.html(), /Ask the parents first[\s\S]*They have different parents/);
  assert.match(d.html(), /data-act="fg-join" disabled/);
  await d.press('fg-asked');
  assert.match(d.html(), /data-act="fg-join">/);
  const stopped = desk({ 'family-groups': { on: true, groups: [group('A', 'sure')], joins: [], notFamily: [] }, check: check({ canJoin: false, stops: [{ code: 'card', words: 'Two cards.' }] }) });
  stopped.page.pull(stopped.ctx, true); await stopped.settle();
  await stopped.press('fg-pick', 'A');
  assert.match(stopped.html(), /Not yet[\s\S]*Two cards\./);
  assert.match(stopped.html(), /data-act="fg-join" disabled/);
});

test('all the Sure ones: each is checked first, a tick taken off is left alone, and only Sure ones go', async () => {
  const d = desk({ 'family-groups': { on: true, groups: [group('A', 'sure'), group('B', 'sure'), group('C', 'likely')], joins: [], notFamily: [] }, check: check({ logins: [] }), join: { state: 'joined' } });
  d.page.pull(d.ctx, true); await d.settle();
  await d.press('fg-review');
  assert.equal(d.sent.filter(row => row.path.endsWith('/check')).length, 2);
  assert.match(d.html(), /Group 2 families/);
  await d.press('fg-review-tick', 'B');
  assert.equal(d.sent.some(row => row.path.endsWith('/join')), false, 'nothing before the button');
  await d.press('fg-review-go');
  const joins = d.sent.filter(row => row.path.endsWith('/join'));
  assert.deepEqual(joins.map(row => [row.body.familyIds[0], row.body.sureOnly]), [['A1', true]]);
});

test('all the Sure ones: a family whose check shows more on a sign-in is switched off with the reason', async () => {
  for (const more of [{ gains: ['Ana'] }, { gains: ['Ana'], parent: true, added: true }]) {
    const d = desk({ 'family-groups': { on: true, groups: [group('A', 'sure'), group('B', 'sure')], joins: [], notFamily: [] }, check: check({ logins: [{ name: 'Lee', email: 'lee@example.test', parent: false, before: ['Abe'], cards: false, ...more }] }), join: { state: 'joined' } });
    d.page.pull(d.ctx, true); await d.settle();
    await d.press('fg-review');
    assert.match(d.html(), /A sign-in would show more than it does now\. Open this family from the list\./);
    assert.match(d.html(), /aria-checked="false" data-act="fg-review-tick" data-id="A" disabled/);
    assert.match(d.html(), /data-act="fg-review-go" disabled>Nothing to group/);
    await d.press('fg-review-go');
    assert.equal(d.sent.some(row => row.path.endsWith('/join')), false);
  }
});

test('somebody with an added sign-in is named with what they will see, and the payment email is shown or said to be missing', async () => {
  const shown = async (over: Record<string, unknown>) => {
    const d = desk({ 'family-groups': { on: true, groups: [group('A', 'likely')], joins: [], notFamily: [] }, check: check(over) });
    d.page.pull(d.ctx, true); await d.settle();
    await d.press('fg-tab', 'likely'); await d.press('fg-pick', 'A');
    return d.html();
  };
  const html = await shown({ payerEmail: 'dana@example.test', logins: [{ name: 'Gran', email: 'gran@example.test', parent: true, added: true, before: ['Max'], gains: ['Ana'], cards: true }] });
  assert.match(html, /Gran<\/strong><span>gran@example\.test<\/span><span>Will now also see Ana: classes, bills, and saved cards\.<\/span><\/li>/);
  assert.match(html, /Payment emails go to Dana Ash, dana@example\.test\./);
  assert.match(await shown({ payerEmail: '' }), /Payment emails go to nobody\. No email on file for Dana Ash\./);
});
