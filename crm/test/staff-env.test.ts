import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));

type MetaEl = {
  name: string;
  content: string;
  setAttribute: (key: string, value: string) => void;
  getAttribute: (key: string) => string;
};

function robotsDocument() {
  const metas: MetaEl[] = [];
  return {
    head: { appendChild(node: MetaEl) { metas.push(node); } },
    querySelector(sel: string) {
      if (sel !== 'meta[name="robots"]') return null;
      return metas.find(meta => meta.name === 'robots') || null;
    },
    createElement(tag: string): MetaEl {
      const el: MetaEl = {
        name: '',
        content: '',
        setAttribute(key: string, value: string) {
          if (key === 'name') el.name = value;
          if (key === 'content') el.content = value;
        },
        getAttribute(key: string) {
          if (key === 'name') return el.name;
          if (key === 'content') return el.content;
          return '';
        },
      };
      void tag;
      return el;
    },
  };
}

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
    document: robotsDocument(),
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
    location: { search: string; href: string };
    localStorage: { getItem: (key: string) => string | null };
    document: { querySelector: (sel: string) => { getAttribute: (key: string) => string } | null };
    CrmUi: {
      header: (mode: string) => string;
      dataMode: () => string;
      setDataMode: (mode: string) => void;
      liveApi: () => string;
      environment: () => { name: string; api: string; banner: boolean; sample: boolean; noindex?: boolean; testApi?: string };
    };
    CrmStaffEnv: {
      SANDBOX_ORIGIN: string;
      PROD_ORIGIN: string;
      SAMPLE_TEST_ORIGIN: string;
      TEST_API_KEY: string;
      permitted: (origin: string) => boolean;
      testApi: () => string;
      applyTestApiQuery: () => void;
      clearTestApi: () => void;
    };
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

test('?testApi saves an https workers.dev origin and keeps the TEST COPY banner', () => {
  const page = boot('?testApi=' + encodeURIComponent('https://Copy.Workers.Dev/v1/health?x=1'));
  assert.equal(page.localStorage.getItem(page.CrmStaffEnv.TEST_API_KEY), 'https://copy.workers.dev');
  assert.equal(page.CrmUi.dataMode(), 'demo');
  assert.equal(page.CrmUi.environment().sample, true);
  assert.equal(page.CrmUi.environment().banner, true);
  assert.equal(page.CrmUi.environment().noindex, true);
  assert.equal(page.CrmUi.header('staff').includes('TEST COPY'), true);
  assert.equal(page.document.querySelector('meta[name="robots"]')?.getAttribute('content'), 'noindex');

  page.CrmUi.setDataMode('live');
  assert.equal(page.CrmUi.liveApi(), 'https://copy.workers.dev');
  assert.equal(page.CrmUi.environment().name, 'test');
  assert.equal(page.CrmUi.header('staff').includes('TEST COPY'), true);

  page.location.search = '';
  page.CrmStaffEnv.applyTestApiQuery();
  assert.equal(page.CrmUi.liveApi(), 'https://copy.workers.dev');

  page.location.search = '?testApi=' + encodeURIComponent('https://evil.example');
  page.CrmStaffEnv.applyTestApiQuery();
  assert.equal(page.CrmStaffEnv.testApi(), 'https://copy.workers.dev');

  page.location.search = '?testApi=';
  page.CrmStaffEnv.applyTestApiQuery();
  assert.equal(page.CrmStaffEnv.testApi(), '');
  page.CrmUi.setDataMode('demo');
  assert.equal(page.CrmUi.header('staff').includes('TEST COPY'), false);
  page.CrmUi.setDataMode('live');
  assert.equal(page.CrmUi.liveApi(), page.CrmStaffEnv.SANDBOX_ORIGIN);
});

test('testApi rejects hosts that are not an https workers.dev origin', () => {
  const rejected = [
    'http://copy.workers.dev',
    'https://evil.example',
    'https://copy.workers.dev.evil.example',
    'https://evilworkers.dev',
    'https://user:pass@copy.workers.dev',
    'https://workers.dev',
    'https://copy.workers.dev:8443',
  ];
  for (const bad of rejected) {
    const page = boot('?testApi=' + encodeURIComponent(bad));
    page.CrmUi.setDataMode('live');
    assert.equal(page.CrmStaffEnv.testApi(), '', bad);
    assert.equal(page.CrmUi.liveApi(), page.CrmStaffEnv.SANDBOX_ORIGIN, bad);
    assert.equal(page.CrmStaffEnv.permitted(bad), false, bad);
  }

  const viaApi = boot('?api=' + encodeURIComponent('https://other.workers.dev'));
  viaApi.CrmUi.setDataMode('live');
  assert.equal(viaApi.CrmUi.liveApi(), viaApi.CrmStaffEnv.SANDBOX_ORIGIN);
  assert.equal(viaApi.CrmStaffEnv.permitted('https://other.workers.dev'), false);
});

test('?testApi=clear removes a saved workers.dev origin', () => {
  const page = boot('?testApi=' + encodeURIComponent('https://copy.workers.dev'));
  assert.equal(page.CrmStaffEnv.testApi(), 'https://copy.workers.dev');
  page.CrmStaffEnv.clearTestApi();
  assert.equal(page.CrmStaffEnv.testApi(), '');

  page.location.search = '?testApi=' + encodeURIComponent('https://copy.workers.dev');
  page.CrmStaffEnv.applyTestApiQuery();
  assert.equal(page.CrmStaffEnv.testApi(), 'https://copy.workers.dev');
  page.location.search = '?testApi=clear';
  page.CrmStaffEnv.applyTestApiQuery();
  assert.equal(page.CrmStaffEnv.testApi(), '');
});

test('staff and member previews load the environment switch before the portal', () => {
  for (const file of ['../preview/staff.html', '../preview/member.html', '../index.html']) {
    const html = readFileSync(join(root, file), 'utf8');
    const env = html.indexOf('staff-env.js');
    const portal = html.indexOf('portal.js');
    assert.ok(env > 0 && portal > env, file);
  }
});

test('production origin is allowlisted and the live desk resolves to it', () => {
  const page = boot();
  assert.equal(page.CrmStaffEnv.permitted('https://lvlup-crm-api-prod.mike-moh.workers.dev'), true);
  assert.equal(page.CrmStaffEnv.PROD_ORIGIN, 'https://lvlup-crm-api-prod.mike-moh.workers.dev');
});
