/**
 * iPad staff desk layout. Source checks: staff.js is a DOM app.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const ipad = readFileSync(join(root, '../ui/ipad.css'), 'utf8');
const staffHtml = readFileSync(join(root, '../preview/staff.html'), 'utf8');
const memberHtml = readFileSync(join(root, '../preview/member.html'), 'utf8');
const portal = readFileSync(join(root, '../ui/portal.css'), 'utf8');

test('staff and member previews load the iPad stylesheet after the shared shell', () => {
  assert.match(staffHtml, /ipad\.css/);
  assert.match(memberHtml, /ipad\.css/);
  assert.ok(staffHtml.indexOf('portal.css') < staffHtml.indexOf('ipad.css'));
  assert.ok(memberHtml.indexOf('member.css') < memberHtml.indexOf('ipad.css'));
});

test('iPad tier is 768 to 1180 and keeps phone tabs plus desktop rail', () => {
  assert.match(ipad, /@media \(min-width: 768px\) and \(max-width: 1180px\)/);
  assert.match(ipad, /width: 88px/);
  assert.match(ipad, /width: 208px/);
  assert.match(ipad, /staff-tabs \{\s*display: none;/);
  assert.match(portal, /grid-template-columns:\s*repeat\(5, minmax\(0, 1fr\)\)/);
  assert.match(js, /var BOTTOM = \['today', 'people', 'schedule', 'events'\]/);
  assert.match(portal, /@media \(min-width: 901px\)/);
  assert.match(portal, /@media \(min-width: 1181px\)/);
});

test('iPad rail covers the front-desk primary views and can expand', () => {
  assert.match(js, /function ipadRailNav\(\)/);
  // The iPad draws the one menu table: the rows that are always there, then the three groups.
  assert.match(js, /var MENU_TOP = \['today', 'schedule', 'inbox', 'staff', 'shift'\]/);
  assert.match(js, /\['people', 'People', 'users', \['people', 'leads', /);
  assert.match(js, /\['programs', 'Programs', 'star', \['events', 'parties', 'private-lessons', /);
  assert.match(js, /\['money', 'Money', 'card', \['memberships', 'prices', 'pos', 'floor', 'money', 'doing'\]\]/);
  assert.match(js, /return menuHtml\(railIsExpanded\(\) \? 'full' : 'short'\)/);
  assert.match(js, /\['today', 'Today', 'home', 'Today', 'desk'\]/);
  assert.match(js, /\['schedule', 'Schedule', 'schedule', 'Schedule', 'desk'\]/);
  assert.match(js, /\['people', 'Members', 'users', 'Members', 'people'\]/);
  assert.match(js, /title: 'Leads', short: 'Leads', icon: 'leads'/);
  assert.match(js, /\['events', 'Events', 'events', 'Events', 'people'\]/);
  assert.match(js, /\['inbox', 'Messages', 'message', 'Messages', 'people'\]/);
  assert.match(js, /\['pos', 'Pro Shop', 'bag', 'Shop', 'shop'\]/);
  assert.match(js, /data-act="rail-toggle"/);
  assert.match(js, /is-expanded/);
  assert.match(js, /is-collapsed/);
  // In the narrow strip a count sits on the icon, for Leads as for every other row.
  assert.match(js, /attrs: ' data-act="member-stage" data-stage="leads"', count: pipelineCounts\(\)\.leads/);
  assert.match(js, /item\.attrs \+ here \+ '>' \+\s*'<span class="nav-ico">' \+ uiLib\.icon\(item\.icon\) \+ \(onIcon \? count : ''\)/);
  assert.match(ipad, /\.railbtn > span:not\(\.nav-ico\):not\(\.nav-badge\)/);
});

test('iPad landscape uses master-detail for members and the class roster', () => {
  assert.match(js, /members-split/);
  assert.match(js, /sched-split/);
  assert.match(js, /function classRosterPane\(\)/);
  assert.match(js, /function peopleSplit\(/);
  assert.match(ipad, /minmax\(280px, 340px\)/);
  assert.match(ipad, /min\(480px, calc\(100% - 72px\)\)/);
});
