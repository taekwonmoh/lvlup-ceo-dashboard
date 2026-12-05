import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));

function boot(search = '') {
  const store = new Map<string, string>();
  const memory = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const context: Record<string, unknown> = {
    location: { search, href: 'https://staff.lvlupma.com/crm/preview/staff.html' },
    sessionStorage: memory,
    localStorage: memory,
    URL,
    URLSearchParams,
    console,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(join(root, '../ui/staff-env.js'), 'utf8'), context, { filename: 'staff-env.js' });
  vm.runInContext(readFileSync(join(root, '../ui/portal.js'), 'utf8'), context, { filename: 'portal.js' });
  return context as {
    CrmUi: {
      header: (mode: string) => string;
      dataMode: () => string;
      setDataMode: (mode: string) => void;
      liveApi: () => string;
      environment: () => { name: string; api: string; banner: boolean; sample: boolean };
    };
    CrmStaffEnv: { SANDBOX_ORIGIN: string; SAMPLE_TEST_ORIGIN: string; permitted: (origin: string) => boolean };
  };
}

test('sample data stays the default and a non-sample host shows TEST COPY', () => {
  const preview = readFileSync(join(root, '../ui/preview-data.js'), 'utf8');
  const page = boot();
  assert.equal(page.CrmUi.dataMode(), 'demo');
  assert.equal(page.CrmUi.environment().sample, true);
  assert.equal(page.CrmUi.environment().banner, false);
  assert.equal(page.CrmUi.header('staff').includes('TEST COPY'), false);
  assert.equal(page.CrmUi.header('staff').includes('data-mode="demo"'), true);
  assert.match(preview, new RegExp(page.CrmStaffEnv.SANDBOX_ORIGIN.replace(/[.]/g, '\\.')));

  page.CrmUi.setDataMode('live');
  assert.equal(page.CrmUi.liveApi(), page.CrmStaffEnv.SANDBOX_ORIGIN);
  assert.equal(page.CrmUi.environment().name, 'sandbox');
  assert.equal(page.CrmUi.header('staff').includes('TEST COPY'), true);

  page.CrmUi.setDataMode('demo');
  assert.equal(page.CrmUi.header('member').includes('TEST COPY'), false);
});

test('only an allowlisted host can replace the sandbox API', () => {
  const blocked = boot('?api=https://evil.example/crm');
  blocked.CrmUi.setDataMode('live');
  assert.equal(blocked.CrmUi.liveApi(), blocked.CrmStaffEnv.SANDBOX_ORIGIN);
  assert.equal(blocked.CrmStaffEnv.permitted('https://evil.example'), false);

  const local = boot('?api=http://127.0.0.1:8787');
  local.CrmUi.setDataMode('live');
  assert.equal(local.CrmUi.liveApi(), 'http://127.0.0.1:8787');
  assert.equal(local.CrmUi.header('staff').includes('TEST COPY'), true);

  const sample = boot('?api=' + local.CrmStaffEnv.SAMPLE_TEST_ORIGIN);
  assert.equal(sample.CrmUi.environment().sample, true);
  assert.equal(sample.CrmUi.header('staff').includes('TEST COPY'), false);
  sample.CrmUi.setDataMode('live');
  assert.equal(sample.CrmUi.liveApi(), sample.CrmStaffEnv.SAMPLE_TEST_ORIGIN);
  assert.equal(sample.CrmUi.environment().name, 'test');
});

test('staff and member previews load the environment switch before the portal', () => {
  for (const file of ['../preview/staff.html', '../preview/member.html']) {
    const html = readFileSync(join(root, file), 'utf8');
    const env = html.indexOf('staff-env.js');
    const portal = html.indexOf('portal.js');
    assert.ok(env > 0 && portal > env, file);
  }
});
