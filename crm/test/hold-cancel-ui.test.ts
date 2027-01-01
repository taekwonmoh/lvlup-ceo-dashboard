/** Holds & cancellations on the staff desk, and the same rows on Today. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(root, '../ui/scheduled-cancel.js'), 'utf8');
const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const studio = readFileSync(join(root, '../ui/studio-ops.js'), 'utf8');

function load() {
  const window: Record<string, unknown> = {};
  vm.runInNewContext(src, { window });
  return window.CrmScheduledCancel as {
    sampleQueue: () => Array<Record<string, unknown>>;
    pageHtml: (input: { esc: (value: string) => string; upcoming: unknown[]; queue: unknown[] }) => string;
    todayHtml: (input: { esc: (value: string) => string; queue: unknown[] }) => string;
  };
}

const esc = (value: string) => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));

test('the staff list shows holds to approve, cancels to review, and an undo for a form cancel', () => {
  const ui = load();
  const html = ui.pageHtml({ esc, upcoming: [], queue: ui.sampleQueue() });
  assert.match(html, /Holds &amp; cancellations/);
  assert.match(html, /Approve hold/);
  assert.match(html, /Decline/);
  assert.match(html, /Undo cancel/);
  assert.match(html, /Jordan Sample/);
  assert.match(html, /Alex Sample/);
  assert.match(html, /Sam Sample/);
  assert.equal(html.includes(['t', 'e', 'l'].join('') + ':'), false);
});

test('Today lists a new request and an auto-processed cancel', () => {
  const ui = load();
  const html = ui.todayHtml({ esc, queue: ui.sampleQueue() });
  assert.match(html, /Holds &amp; cancellations/);
  assert.match(html, /asked to hold/);
  assert.match(html, /was cancelled/);
  assert.match(html, /#cancels/);
});

test('the desk loads the queue on Today and can take a form cancel back', () => {
  assert.match(staff, /holdCancelTodayHtml/);
  assert.match(staff, /cancel-withdraw/);
  assert.match(staff, /\/withdraw/);
  assert.match(studio, /Holds & cancellations/);
  assert.match(staff, /cancelsLive\(\) \? \[\] : window\.CrmScheduledCancel\.sampleQueue\(\)/);
  assert.match(staff, /item\.hash === '#cancels' \? 'cancels'/);
  assert.match(staff, /hash === '#cancels'/);
  assert.match(staff, /loadCancelQueue/);
  assert.equal(staff.includes("uiLib.api('/v1/scheduled-cancellations')") && staff.slice(staff.indexOf('function holdCancelTodayHtml'), staff.indexOf('function withdrawCancelRequest')).includes('scheduled-cancellations'), false);
});
