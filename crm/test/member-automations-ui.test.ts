/** Settings, Automations, and the tasks on Today, drawn from invented answers. No network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { GROUPS, MESSAGES } from '../src/member-automation-words.ts';

const code = (name: string) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const el = (attrs: Record<string, string>, checked = false) => ({ getAttribute: (name: string) => attrs[name] ?? null, checked });
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const BAD = '<img src=x onerror=alert(1)>';

function page(answers: Record<string, any>) {
  const calls: Array<{ path: string; method: string; body: any }> = [];
  const said: string[][] = [];
  const window: any = { document: { activeElement: null, getElementById: () => null, addEventListener() {} } };
  const context = vm.createContext({ window, Date, JSON, Object, String, Number, Array, setTimeout, encodeURIComponent });
  for (const name of ['first-class.js', 'member-automations.js', 'settings-desk.js', 'live-home.js']) vm.runInContext(code(name), context);
  const ctx: any = {
    ui: { tab: 'people', peopleView: 'settings' }, scope: 'verona', render() {}, toast: (...args: string[]) => said.push(args), school: (id: string) => ({ name: id }), esc: (value: unknown) => String(value ?? ''),
    async api(path: string, options: any = {}) {
      calls.push({ path, method: options.method || 'GET', body: options.body && JSON.parse(JSON.stringify(options.body)) });
      const key = Object.keys(answers).find(item => path.startsWith(item));
      return { ok: !!key, status: key ? 200 : 404, body: key ? answers[key] : { error: { message: 'Not found.' } } };
    },
  };
  return { mau: window.CrmMemberAutomations, ctx, calls, said };
}
const settings = (over = {}) => ({
  version: 4, canChange: true, master: { on: false }, on: false, gymdeskOff: null, sender: '', sending: { email: true, text: true, test: false, answers: true },
  groups: GROUPS.map(key => ({ key, name: key, on: false, messages: MESSAGES.filter(def => def.group === key).map(def => ({ key: def.key, name: def.name, when: def.when })) })), ...over,
});

test('it starts off, and the first list is the test list', async () => {
  const p = page({ '/v1/member-automations/settings/verona': settings(), '/v1/member-automations/preview/verona': { on: true, pretend: true, rows: [{ day: '2027-01-11', memberId: 'm1', name: BAD, message: 'Welcome', group: 'gear', why: BAD, maybe: '', channel: 'email' }], stopped: [], sent: [] } });
  p.mau.html(p.ctx, 'verona'); await tick();
  const html = p.mau.html(p.ctx, 'verona');
  assert.match(html, /Nothing goes out now/);
  assert.equal(html.includes('checked'), false);
  assert.equal(p.calls[1].path, '/v1/member-automations/preview/verona?since=90');
  assert.match(html, /Nobody gets anything from this list/);
  assert.equal(html.includes(BAD), false);
  // The school cannot be turned on while GymDesk still sends.
  assert.match(html, /id="set-mau-on"[^>]* disabled/);
  assert.match(p.mau.html(p.ctx, 'goninjaW'), /Go Ninja gets none/);
});

test('a group turns on only after “I read them”', async () => {
  const p = page({ '/v1/member-automations/settings/verona': settings() });
  p.mau.html(p.ctx, 'verona'); await tick();
  p.mau.change(el({ 'data-act': 'mau-group', 'data-key': 'gear' }, true), p.ctx, 'verona', true);
  assert.equal(p.calls.filter(call => call.method === 'PATCH').length, 0);
  assert.match(p.mau.html(p.ctx, 'verona'), /Did you read every message below\?/);
  p.mau.handle('mau-read', el({ 'data-key': 'gear' }), p.ctx, 'verona'); await tick();
  assert.deepEqual(p.calls.find(call => call.method === 'PATCH')!.body, { version: 4, groups: { gear: true }, read: true });
});

test('somebody who may not change it sees no working switch', async () => {
  const p = page({ '/v1/member-automations/settings/verona': settings({ canChange: false }) });
  p.mau.html(p.ctx, 'verona'); await tick();
  const switches = p.mau.html(p.ctx, 'verona').match(/<input type="checkbox"[^>]*>/g)!;
  assert.equal(switches.length, 9);
  assert.ok(switches.every((one: string) => one.includes(' disabled')));
});

test('the page says what off and on does, what is not offered here, and what nobody knows', async () => {
  const groups = settings().groups.map(group => ({ ...group, on: true, at: '2027-01-04T17:00:00Z', messages: group.messages.map(row => ({ ...row, off: row.key === 'tiger_leaders' })) }));
  const row = (name: string, status: string) => ({ name, day: '2027-01-09', message: 'Welcome', channel: 'email', status, answer: '', words: '' });
  const p = page({
    '/v1/member-automations/settings/verona': settings({ master: { on: true, at: '2027-01-04T17:00:00Z' }, on: true, onAt: '2027-01-04T17:00:00Z', gymdeskOff: { at: '2027-01-04T17:00:00Z' }, groups }),
    '/v1/member-automations/preview/verona': { on: true, pretend: false, rows: [], stopped: [], sent: [row('Ava', 'sent'), row('Bea', 'unknown'), row('Cal', 'failed'), row('Dee', 'sending')] },
  });
  p.mau.html(p.ctx, 'verona'); await tick();
  const html: string = p.mau.html(p.ctx, 'verona');
  assert.match(html, /Turning this off stops every school at once\. Students already on their path will not start again/);
  assert.equal(html.split('Not offered at this school, so it never goes out here.').length, 2);
  const said = (name: string) => html.split(`<strong>${name}</strong>`)[1].split('</li>')[0];
  assert.doesNotMatch(said('Ava'), /Did not go|know/);
  assert.match(said('Bea'), /We do not know if it went/);
  assert.match(said('Cal'), /Did not go/);
  assert.match(said('Dee'), /Going out now/);
});

test('the tasks are on Today, and a button closes one', async () => {
  const p = page({ '/v1/member-automations/tasks/t1': { ok: true }, '/v1/member-automations/tasks': { tasks: [{ id: 't1', memberId: 'm1', name: BAD, locationId: 'verona', kind: 'gear', title: BAD, detail: BAD, buttons: [['has_gear', 'Has gear']] }] } });
  p.ctx.ui.tab = 'today';
  assert.equal(p.mau.tasksHtml(p.ctx), '');
  p.mau.loadTasks(p.ctx); await tick();
  const html = p.mau.tasksHtml(p.ctx);
  assert.match(html, /Has gear/);
  assert.equal(html.includes(BAD), false);
  p.mau.handleTask('mau-task', el({ 'data-id': 't1', 'data-do': 'has_gear' }), p.ctx); await tick();
  assert.deepEqual(p.calls.at(-1), { path: '/v1/member-automations/tasks/t1', method: 'POST', body: { action: 'has_gear' } });
  assert.equal(p.mau.tasksHtml(p.ctx), '');
});
