/**
 * Quick Compose + unified Messages hub. staff.js is a DOM IIFE, so these
 * lock the persistent chrome, sheet wiring, member/class prefill, and
 * backward-compatible Messages hashes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const js = read('../ui/staff.js');
const css = read('../ui/portal.css');
const tokens = read('../ui/tokens.css');
const html = read('../preview/staff.html');
const profile = read('../ui/profile-edit.js');

test('tokens and staff preview keep the Apple/Google compose colors', () => {
  assert.match(tokens, /--compose:\s*#0058f8/);
  assert.match(html, /ui\/tokens\.css/);
  assert.match(html, /ui\/staff\.js/);
  assert.match(css, /--compose,\s*#0058f8/);
});

test('Quick Compose stays on every Staff Desk screen with a 44px target', () => {
  assert.match(js, /function composeFab\(/);
  assert.match(js, /function composeHeaderBtn\(/);
  assert.match(js, /composeFab\(\) \+ moreSheet/);
  assert.match(js, /classic \+ composeHeaderBtn\(\) \+ gear/);
  assert.match(js, /data-act="compose-open"/);
  assert.match(js, />Compose</);
  assert.match(js, />New Message</);
  assert.match(css, /\.compose-fab \{[^}]*min-height:\s*48px/s);
  assert.match(css, /@media \(max-width: 960px\)/);
  assert.match(css, /@media \(min-width: 961px\)/);
  assert.match(css, /bottom:\s*calc\(96px \+ env\(safe-area-inset-bottom/);
});

test('Quick Compose opens and closes as a sheet or drawer', () => {
  assert.match(js, /function openQuickCompose\(/);
  assert.match(js, /function closeQuickCompose\(/);
  assert.match(js, /function composeSheet\(/);
  assert.match(js, /data-act="compose-close"/);
  assert.match(js, /ui\.composeOpen = true/);
  assert.match(js, /ui\.composeOpen = false/);
  assert.match(js, /key === 'Escape'/);
  assert.match(js, /key === 'c' \|\| key === 'C'/);
  assert.match(css, /compose-sheet/);
  assert.match(css, /\.compose-sheet \.sheet-back/);
  assert.match(js, /if \(!ui\.audChannel\) ui\.audChannel = 'sms'/);
  assert.match(css, /animation: compose-up/);
  assert.match(css, /animation: compose-in/);
});

test('channel toggle reuses the existing audience composer', () => {
  assert.match(js, /function composeFormHtml\(/);
  assert.match(js, /data-act="aud-channel" data-channel="sms">Text \(SMS\)</);
  assert.match(js, /data-act="aud-channel" data-channel="email">Email</);
  assert.match(js, /if \(act === 'aud-channel'\)/);
  assert.match(js, /maxlength="480"/);
  assert.match(js, /\{first\}/);
  assert.match(js, /data-act="compose-template"/);
  assert.match(js, /data-act="aud-basket-clear"/);
  assert.match(js, /Recipients · /);
  assert.match(js, /data-act="msg-send"/);
  assert.match(js, /function messageSend\(/);
  assert.match(js, /Delivery is off — nothing was sent/);
  assert.match(js, /\/v1\/audience\/resolve/);
});

test('member and class shortcuts prefill Quick Compose', () => {
  assert.match(js, /data-act="compose-member"/);
  assert.match(js, /data-act="compose-class"/);
  assert.match(js, /function classRecipientRows\(/);
  assert.match(js, /replace: true/);
  assert.match(profile, /data-act="compose-member"/);
  assert.match(profile, />Text</);
  assert.match(profile, />Email</);
  assert.match(js, /classComposeActions\(cls\)/);
  assert.match(js, /memberComposeActions\(who\)/);
});

test('Messages is one hub with All messages, Conversations, Compose, and System emails', () => {
  assert.match(js, /tabBtn\('compose', 'Compose'\)/);
  assert.match(js, /tabBtn\('family', 'Conversations'/);
  assert.match(js, /tabBtn\('history', 'All messages'\)/);
  assert.match(js, /tabBtn\('system', 'System emails'\)/);
  assert.match(js, /hash === '#inbox' \|\| hash === '#messages'/);
  assert.match(js, /hash === '#compose' \|\| hash === '#audience'/);
  assert.match(js, /pv === 'audience'/);
  assert.match(js, /openMessagesHub\('compose'\)/);
  assert.match(js, /\['inbox', 'Messages'/);
  assert.equal(js.includes('Family messages'), false);
});

test('compose UI does not add phone or sms links', () => {
  const blob = js + css + html + profile;
  const link = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i');
  assert.equal(link.test(blob), false);
});
