/**
 * Live desk Compose and KPI boot. After preview-data.js left /crm/, Compose
 * must open from the live catalog, and a Google Firebase token must load Today.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

function bootLiveCatalog() {
  const store = new Map<string, string>();
  const memory = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const context: Record<string, unknown> = {
    CRM_LIVE_DESK: true,
    sessionStorage: memory,
    localStorage: memory,
    console,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read('../ui/live-desk-data.js'), context, { filename: 'live-desk-data.js' });
  return context as {
    CRM_PREVIEW: {
      schools: Array<{ id: string }>;
      family: unknown[];
      templates: Array<{ id: string; name: string; body: string }>;
      emailCodes: Array<{ code: string }>;
      financials: { categories: Array<{ cents: number }>; soldBy: unknown[] };
    };
  };
}

test('live desk catalog keeps Compose templates and empty live roster', () => {
  const page = bootLiveCatalog();
  assert.equal(page.CRM_PREVIEW.family.length, 0);
  assert.equal(page.CRM_PREVIEW.schools.length, 6);
  assert.ok(page.CRM_PREVIEW.templates.length >= 1);
  assert.ok(page.CRM_PREVIEW.templates.every((row) => row.id && row.name && row.body));
  assert.ok(page.CRM_PREVIEW.emailCodes.length >= 1);
  assert.ok(page.CRM_PREVIEW.financials.categories.length >= 1);
  assert.equal(JSON.stringify(page.CRM_PREVIEW).includes('Sample'), false);
  assert.match(read('../ui/live-desk-data.js'), /profileFamilyHtml: function \(who, ui\)/);
});

test('Compose opens on the live desk without reading a missing preview templates list', () => {
  const staff = read('../ui/staff.js');
  const html = read('../index.html');
  const css = read('../ui/portal.css');
  assert.match(html, /src="\.\/ui\/live-desk-data\.js\?v=20270105-release3-signup-email3"/);
  assert.equal(html.includes('preview-data.js'), false);
  assert.match(staff, /function previewRows\(/);
  assert.match(staff, /previewRows\('templates'\)/);
  assert.equal(staff.includes('data.templates.map'), false);
  assert.equal(staff.includes('data.templates.filter'), false);
  assert.match(staff, /data-act="compose-open"/);
  assert.match(staff, /function openQuickCompose\(/);
  assert.match(staff, /function composeSheet\(/);
  assert.match(staff, /Outbound messaging is in test mode/);
  assert.match(staff, /this never emails or texts a family/);
  assert.match(css, /\.compose-fab \{[^}]*min-height:\s*48px/s);
  assert.match(css, /\.compose-fab \{[^}]*z-index:\s*45/s);
  assert.match(css, /\.compose-fab \{[^}]*pointer-events:\s*auto/s);
});

test('signed-in live desk loads Today KPIs from a Firebase token', () => {
  const staff = read('../ui/staff.js');
  const portal = read('../ui/portal.js');
  assert.match(portal, /sessionStorage\.getItem\(FB_KEY\) \|\| sessionStorage\.getItem\(TOKEN_KEY\)/);
  assert.match(staff, /function liveSignedIn\(/);
  assert.match(staff, /if \(!liveDesk\(\) \|\| !liveSignedIn\(\)\) \{ ui\.crmToday = null; ui\.crmTodayError = ''; return; \}/);
  assert.match(staff, /\/v1\/desk\/today\?/);
  assert.match(staff, /if \(!liveSignedIn\(\)\) return;/);
  assert.match(staff, /ui\.outboundMode = res\.body\.outboundMode/);
  assert.equal(staff.includes("if (!liveDesk() || !uiLib.token()) { ui.crmToday = null; return; }"), false);
});

test('live Compose and KPI sources do not add phone or sms links', () => {
  const blob = read('../ui/staff.js') + read('../ui/live-desk-data.js') + read('../ui/portal.js') + read('../index.html');
  const link = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i');
  assert.equal(link.test(blob), false);
  assert.match(read('../index.html'), /background: #ffffff/);
});
