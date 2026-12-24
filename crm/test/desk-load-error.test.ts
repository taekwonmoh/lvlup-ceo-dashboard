/**
 * Live desk load failures must not invent $0 / 0 tiles or an empty events list.
 * staff.js is a DOM IIFE, so the failure path is locked from source plus the
 * Vital Stats renderer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const studioSrc = readFileSync(join(root, '../ui/studio-ops.js'), 'utf8');
const css = readFileSync(join(root, '../ui/portal.css'), 'utf8');
const rules = readFileSync(join(root, '../ui/rules.js'), 'utf8');

await import(new URL('../ui/studio-ops.js', import.meta.url).href);

const studio = (globalThis as unknown as {
  CrmStudio: {
    pulseHtml: (ctx: {
      esc: (value: unknown) => string;
      store: { schoolScope: string };
      ui: Record<string, unknown>;
      asOf: string;
      liveDesk: boolean;
    }) => string;
  };
}).CrmStudio;

function esc(value: unknown) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

test('failed /v1/desk/today keeps last values and never stores fake zeroes', () => {
  const pull = staff.slice(staff.indexOf('function pullLiveToday()'), staff.indexOf('function pullLiveEvents()'));
  assert.match(pull, /\/v1\/desk\/today/);
  assert.match(pull, /ui\.crmTodayError/);
  assert.match(pull, /Vital Stats could not be loaded/);
  assert.equal(pull.includes('revenueCents: 0'), false);
  assert.equal(pull.includes('headcount: 0'), false);
  assert.equal(staff.includes("revenueCents: 0,\n          headcount: 0"), false);
  assert.match(staff, /data-act="retry-today"/);
  assert.match(staff, /act === 'retry-today'/);
  assert.match(staff, /deskLoadErrorHtml\(ui\.crmTodayError, 'retry-today'\)/);
});

test('failed /v1/desk/events shows retry instead of the empty-school copy', () => {
  const pull = staff.slice(staff.indexOf('function pullLiveEvents()'), staff.indexOf('function pullLiveSessions()'));
  assert.match(pull, /\/v1\/desk\/events/);
  assert.match(pull, /ui\.liveEventsError/);
  assert.match(pull, /Upcoming events could not be loaded/);
  assert.equal(pull.includes('ui.liveEvents = []'), false);
  assert.match(staff, /data-act="retry-events"/);
  assert.match(staff, /act === 'retry-events'/);
  const strip = staff.slice(staff.indexOf('function eventsStrip()'), staff.indexOf('function homeGreeting()'));
  assert.match(strip, /ui\.liveEventsError/);
  assert.match(strip, /retry-events/);
  assert.equal(strip.includes('No upcoming events for this school.'), false);
  assert.match(rules, /No upcoming events for this school/);
});

test('live Vital Stats shows em dashes when today has not loaded', () => {
  (globalThis as unknown as { window: typeof globalThis; CRM_LIVE_DESK: boolean }).window = globalThis;
  (globalThis as unknown as { CRM_LIVE_DESK: boolean }).CRM_LIVE_DESK = true;
  const html = studio.pulseHtml({
    esc,
    store: { schoolScope: 'all' },
    ui: { crmToday: null, crmTodayError: 'Vital Stats could not be loaded.' },
    asOf: '2026-12-23',
    liveDesk: true,
  });
  assert.match(html, />—</);
  assert.equal(html.includes('>$0<'), false);
  assert.equal(html.includes('>$0.00<'), false);
  assert.match(studioSrc, /missingLive/);
  delete (globalThis as unknown as { CRM_LIVE_DESK?: boolean }).CRM_LIVE_DESK;
});

test('retry notice uses the existing note style', () => {
  assert.match(css, /\.desk-load-error/);
  assert.match(staff, /class="note desk-load-error"/);
  assert.match(staff, />Retry</);
});
