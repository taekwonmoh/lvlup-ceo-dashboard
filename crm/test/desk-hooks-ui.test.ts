/** Pages of the desk that live in their own files are used when they are there, and missed by nobody when they are not. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDesk } from './live-desk-harness.ts';
import { ANA, CLASS, full, ok } from './live-desk-fixtures.ts';

const owner = (path: string) => path === '/v1/staff/me' ? ok({ email: 'kim@example.test', name: 'Kim', role: 'admin', locationIds: [], allSchools: true, canFinance: true, access: { revenue: true, billing: true, pos: true, messaging: true, events: true, settings: true } })
  : path === '/v1/me' ? ok({ role: 'admin', platformRole: 'owner', email: 'kim@example.test', locationIds: [], canFinance: true }) : undefined;
const open = (hash: string, width = 1280, as = owner) => openDesk(hash, full, call => as(call.path), width);
const redraw = (page: Awaited<ReturnType<typeof open>>, hash: string) => page.click('tab', { 'data-tab': hash });

test('the class list file draws the list in a class, on Today, and gets its own taps', async () => {
  const page = await openDesk('#today', full, () => undefined, 820, '17:20');
  assert.match(page.html(), /class="ci-row"/, 'without it, the list that is there now');
  const taps: string[] = []; const changed: string[] = []; let asked: any;
  (page.context as any).CrmClassList = {
    html: (cls: any, ctx: any) => { asked = ctx; return `<p>LIST ${cls.id} ${ctx.where} ${ctx.isOpen(cls.id)}</p>`; },
    handle: (act: string) => act.startsWith('cl-') && !!taps.push(act), changed: (id: string) => changed.push(id),
  };
  await redraw(page, 'today');
  assert.match(page.html(), new RegExp(`LIST ${CLASS} today true`));
  assert.doesNotMatch(page.html(), /class="ci-row"/);
  await page.click('class-open', { 'data-id': CLASS });
  assert.match(page.html(), new RegExp(`LIST ${CLASS} sheet true`));
  await page.click('cl-note', {});
  assert.deepEqual(taps, ['cl-note']);
  asked.checkIn.changed(ANA);
  assert.deepEqual(changed, [ANA]);
  for (const key of ['ui', 'esc', 'api', 'render', 'rules', 'school', 'today', 'now', 'can', 'openMember', 'openLead', 'toast']) assert.ok(key in asked, key);
});

test('the members file takes the place of the list, and its view is in the address', async () => {
  const page = await open('#members');
  assert.match(page.html(), /id="people-q"/);
  const typed: string[] = [];
  (page.context as any).CrmMembersList = {
    html: (ctx: any) => `<p>TABLE [${ctx.view}] ${ctx.beside}</p>`,
    handle: (act: string, el: any, ctx: any) => { if (act !== 'ml-view') return false; ctx.setView(el.getAttribute('data-view')); return true; },
    onInput: (target: any) => target.id === 'ml-q' && !!typed.push(target.value),
  };
  await redraw(page, 'people');
  assert.match(page.html(), /TABLE \[\] false/);
  assert.doesNotMatch(page.html(), /id="people-q"/);
  const depth = page.depth();
  await page.click('ml-view', { 'data-view': 'card-problem' });
  assert.equal(page.where(), '#members/card-problem');
  assert.equal(page.depth(), depth, 'a filter is not a step for Back');
  assert.match(page.html(), /TABLE \[card-problem\]/);
  page.typeInto('ml-q', 'Ana');
  assert.deepEqual(typed, ['Ana']);
  await page.click('open', { 'data-id': ANA });
  assert.equal(page.where(), '#member/' + ANA);
  page.back();
  await page.settle();
  assert.equal(page.where(), '#members/card-problem');
  assert.match(page.html(), /TABLE \[card-problem\]/);
});

test('the numbers file adds a page, a menu entry, and the morning card, for a login that sees revenue', async () => {
  const page = await open('#today');
  (page.context as any).CrmOwnerNumbers = undefined;
  await redraw(page, 'today');
  assert.doesNotMatch(page.html(), /How we are doing/);
  const mine = { html: () => '<p>DOING</p>', morningHtml: () => '<p>MORNING</p>', billingTiles: () => '', reload() {}, handle: () => false };
  (page.context as any).CrmOwnerNumbers = mine;
  await redraw(page, 'today');
  assert.ok(page.html().indexOf('MORNING') > 0 && page.html().indexOf('MORNING') < page.html().indexOf('Vital Stats'));
  assert.match(page.html(), /data-hash="#doing"/);
  await page.click('cmd-go', { 'data-kind': 'page', 'data-tab': 'money', 'data-hash': '#doing', 'data-money': 'doing' });
  assert.equal(page.where(), '#doing');
  assert.match(page.html(), /DOING/);
  const desk = await open('#today', 1280, path => path === '/v1/staff/me' ? ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false, canFinance: false, access: { revenue: false, billing: true, pos: true } }) : undefined);
  (desk.context as any).CrmOwnerNumbers = mine;
  await redraw(desk, 'today');
  assert.doesNotMatch(desk.html(), /MORNING|How we are doing/);
});

test('a link to a page whose file is not there opens Billing', async () => {
  const page = await open('#doing');
  (page.context as any).CrmOwnerNumbers = undefined;
  await redraw(page, 'today');
  page.go('#doing');
  await page.settle();
  assert.match(page.html(), /<h1>Billing<\/h1>/);
});

test('every screen opens with each new file missing', async () => {
  for (const file of ['CrmMemberTop', 'CrmClassList', 'CrmMembersList', 'CrmPosCard', 'CrmOwnerNumbers']) {
    const page = await open('#today');
    (page.context as any)[file] = undefined;
    for (const tab of ['today', 'people', 'schedule', 'events', 'pos', 'money']) await redraw(page, tab);
    await redraw(page, 'people');
    await page.click('open', { 'data-id': ANA });
    assert.match(page.text(), /Ana Alder/, file);
    await page.click('close');
    await page.click('class-open', { 'data-id': CLASS });
    assert.match(page.html(), /roster-sheet/, file);
  }
});
