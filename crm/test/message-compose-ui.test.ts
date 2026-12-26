/**
 * Shared name-tag chips and Insert link picker on every staff composer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const js = read('../ui/staff.js');
const compose = read('../ui/message-compose.js');
const merge = read('../ui/message-merge.js');
const css = read('../ui/portal.css');
const html = read('../preview/staff.html');

test('staff preview loads the shared merge and compose modules', () => {
  assert.match(html, /ui\/message-merge\.js/);
  assert.match(html, /ui\/message-compose\.js/);
  assert.match(merge, /Participant first name/);
  assert.match(merge, /Member last name/);
  assert.match(merge, /Family last name/);
  assert.match(compose, /Insert link/);
  assert.match(compose, /data-act="compose-insert-tag"/);
  assert.match(compose, /Upcoming events/);
  assert.match(compose, /Membership plans/);
});

test('every staff composer uses the shared chips', () => {
  assert.match(js, /composeToolsHtml\('msg-body'/);
  assert.match(js, /composeToolsHtml\('staff-draft'/);
  assert.match(js, /composeToolsHtml\('review-message'/);
  assert.match(js, /function composePreviewHtml\(/);
  assert.match(js, /function insertComposeToken\(/);
  assert.match(js, /missingRecipients/);
  assert.equal(js.includes('{first} becomes each recipient'), false);
});

test('tag chips keep a 44px target and wrap', () => {
  assert.match(css, /\.compose-tags \{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /\.compose-tags \.chip,[\s\S]*min-height:\s*44px/);
  assert.match(css, /\.compose-link-row \{ min-height:\s*44px/);
});

test('event links point at the working preview page, not a branded 404', () => {
  assert.match(merge, /staff\.lvlupma\.com\/crm\/preview\/event\.html/);
  assert.equal(merge.includes('https://lvlupma.com/events/'), false);
  assert.doesNotMatch(merge, /gymdesk\.com/, 'the old sign-up pages are gone');
});
