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

/** The lead form of the Enroll sheet, with a server that says whether it keeps a date of birth. */
async function leadForm(birthDate: boolean | 'old') {
  const posts: Array<{ path: string; body: any }> = [];
  // No first class pages on this page, so there is no class list to draw again.
  const host: Record<string, any> = { innerHTML: '', querySelector: (sel: string) => (sel.includes('classId') ? null : { scrollTop: 0, scrollIntoView() {} }), remove() {} };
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
    today: '2027-01-15', schools: [{ id: 'waunakee', name: 'LVLUP Waunakee' }], reload() {},
    api(path: string, options?: { method?: string; body?: any }) {
      if (options?.method === 'POST') posts.push({ path, body: options.body });
      if (path === '/v1/leads/options') return Promise.resolve(birthDate === 'old' ? { ok: false, status: 404, body: { error: { code: 'not_found' } } } : { ok: true, status: 200, body: { birthDate, edit: false, merge: false } });
      const body = path === '/v1/enroll/new-lead' ? { persisted: true, leadId: 'l2', name: 'Ana Alder', trialOn: null } : { plans: [], requests: [] };
      return Promise.resolve({ ok: true, status: 200, body });
    },
  }, 'waunakee', '', 'trial');
  await settle();
  return { host, posts, tap, type };
}

test('Add a lead asks for the date of birth, optional, and sends the age worked out from it', async () => {
  const { host, posts, tap, type } = await leadForm(true);
  assert.match(host.innerHTML, /Date of birth <em>\(optional\)<\/em>[\s\S]{0,120}data-enl="birthDate" value="" type="date" max="2027-01-15"/);
  assert.doesNotMatch(host.innerHTML, /data-enl="age"/);
  type('s0.firstName', 'Ana');
  type('g.firstName', 'Pat');
  type('g.phone', '6085550101');
  type('birthDate', '2020-01-16');
  await tap('new-lead');
  assert.equal(posts[0].path, '/v1/enroll/new-lead');
  assert.equal(posts[0].body.birthDate, '2020-01-16');
  assert.equal(posts[0].body.age, '6', 'the day before the seventh birthday');
});

test('the date of birth can be left empty', async () => {
  const { posts, tap, type } = await leadForm(true);
  type('s0.firstName', 'Ana');
  await tap('new-lead');
  assert.deepEqual([posts[0].body.birthDate, posts[0].body.age], ['', '']);
});

test('with the switch off, and on a server from before it, the form asks for the age as before', async () => {
  for (const mode of [false, 'old'] as const) {
    const { host, posts, tap, type } = await leadForm(mode);
    assert.match(host.innerHTML, /Age <em>\(optional\)<\/em>[\s\S]{0,120}data-enl="age"/);
    assert.doesNotMatch(host.innerHTML, /data-enl="birthDate"/);
    type('s0.firstName', 'Ana');
    type('age', '7');
    await tap('new-lead');
    assert.deepEqual([posts[0].body.birthDate, posts[0].body.age], ['', '7']);
  }
});
