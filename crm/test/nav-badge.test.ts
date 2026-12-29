/** Side-menu counts: a wide row keeps the icon and puts the count on the right. The phone bar and the narrow iPad strip keep the count on the icon. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootDesk } from './live-desk-harness.ts';
import { full } from './live-desk-fixtures.ts';
import { ninja } from './gn-pages-fixtures.ts';

const NINJA = { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) };

async function boot(hash: string, answer: (path: string, body?: any, method?: string, query?: URLSearchParams) => any, width: number, saved: Record<string, string> = {}) {
  const desk = bootDesk(hash, answer, width, '', saved);
  await desk.settle();
  return desk.html();
}

function railButton(html: string, attr: string) {
  const found = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((row) => row[0]).filter((row) => row.includes(attr) && row.includes('railbtn'));
  assert.ok(found.length, attr);
  return found[0];
}

test('a wide LVLUP menu keeps the Members icon, and the leads count is on Leads only', async () => {
  const html = await boot('#members', full, 1360);
  const members = railButton(html, 'data-tab="people"');
  // Leads has its own row right under Members. The same number on both rows read as a count of members.
  assert.match(members, /<span class="nav-ico"><svg[\s\S]*?<\/svg><\/span><span>Members<\/span><\/button>/);
  assert.doesNotMatch(members, /nav-badge/);
  const leads = railButton(html, 'data-stage="leads"');
  assert.match(leads, /<span>Leads<\/span><span class="nav-badge">/);
});

test('a phone keeps the Members count on the icon in the bottom bar', async () => {
  const html = await boot('#members', full, 375);
  const bar = /class="[^"]*staff-tabs[\s\S]*?<\/nav>/.exec(html)?.[0] || html;
  const members = [...bar.matchAll(/<button\b[^>]*data-tab="people"[^>]*>[\s\S]*?<\/button>/g)].map((row) => row[0])[0];
  assert.ok(members, 'Members is in the phone bar');
  assert.match(members, /<span class="nav-ico"><svg[\s\S]*?<\/svg><span class="nav-badge">/);
});

test('a wide Go Ninja menu puts the Messages count on the right of the row', async () => {
  const html = await boot('#today', ninja().answer, 1360, NINJA);
  const messages = railButton(html, 'data-tab="inbox"');
  assert.match(messages, /<span class="nav-ico"><svg[\s\S]*?<\/svg><\/span><span>Messages<\/span><span class="nav-badge">3<\/span>/);
});

test('the side-menu count rule leaves the phone bar and the icon badge rules in place', () => {
  const css = readFileSync(new URL('../ui/portal.css', import.meta.url), 'utf8');
  const side = readFileSync(new URL('../ui/side.js', import.meta.url), 'utf8');
  assert.match(css, /body\[data-app="staff"\] \.rail \.railbtn > \.nav-badge \{[^}]*margin-left:\s*auto/s);
  assert.match(css, /@media \(min-width: 1181px\) \{\s*body\[data-app="staff"\] \.rail \.railbtn:not\(\.rail-sub\) > \.nav-badge \{ margin-right: 8px; \}/);
  assert.match(css, /\.nav-ico \.nav-badge \{[^}]*position:\s*absolute/s);
  assert.match(side, /onIcon \? mark : ''/);
  assert.match(side, /where === 'bottom'/);
});
