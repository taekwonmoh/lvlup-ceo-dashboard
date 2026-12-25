/** The Enroll sheet: a lead gets a trial date only when somebody picked one. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('switching Enroll to a lead leaves the trial date empty, and a found lead is not booked without one', async () => {
  const posts: Array<{ path: string; body: any }> = [];
  const host: Record<string, any> = { innerHTML: '', querySelector: () => ({ scrollTop: 0, scrollIntoView() {} }), remove() {} };
  const context: Record<string, any> = {
    console, setTimeout, clearTimeout,
    document: { getElementById: () => host, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
  };
  context.window = context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('../ui/enroll-live.js', import.meta.url), 'utf8'), context);
  const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
  const tap = async (act: string, id = '') => {
    const el = { getAttribute: (name: string) => (name === 'data-enl-act' ? act : name === 'data-id' ? id : null) };
    host.onclick({ target: { classList: { contains: () => false }, closest: () => el } });
    await settle();
  };
  const type = (key: string, value: string) => host.oninput({ target: { value, getAttribute: () => key } });
  context.CrmEnrollLive.open({
    today: '2026-12-24', schools: [{ id: 'waunakee', name: 'LVLUP Waunakee' }], reload() {},
    api(path: string, options?: { method?: string; body?: any }) {
      if (options?.method === 'POST') posts.push({ path, body: options.body });
      const body = path.startsWith('/v1/enroll/lead/') ? { leadId: 'l1', guardian: { firstName: 'Pat', lastName: 'Alder', email: '', phone: '' }, students: [{ firstName: 'Ana', lastName: 'Alder' }] }
        : path === '/v1/enroll/new-lead' ? { persisted: true, leadId: 'l2', name: 'Ana Alder', trialOn: null } : { plans: [], requests: [] };
      return Promise.resolve({ ok: true, status: 200, body });
    },
  }, 'waunakee', '');
  await settle();
  await tap('kind', 'trial');
  assert.match(host.innerHTML, /data-enl="trialOn" value=""/);
  type('s0.firstName', 'Ana');
  await tap('new-lead');
  assert.equal(posts[0].path, '/v1/enroll/new-lead');
  assert.equal(posts[0].body.trialOn, '');
  assert.match(host.innerHTML, /Ana Alder is in Leads\./);

  await tap('again');
  await tap('lead-pick', 'l1');
  await tap('trial');
  assert.match(host.innerHTML, /Pick the trial date\./);
  assert.equal(posts.length, 1);
});
