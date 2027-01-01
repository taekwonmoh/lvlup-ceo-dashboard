/**
 * Members menu opens the leads pipeline. Source checks: staff.js is a DOM app.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const css = readFileSync(join(root, '../ui/portal.css'), 'utf8');

test('Members exposes Leads in the rail, the More menu, and a three-way switch', () => {
  assert.match(js, /function memberStageSwitch\(\)/);
  assert.match(js, /aria-label="Members"/);
  assert.match(js, /data-stage="leads"/);
  assert.match(js, /btn\('trials', 'Trials'/);
  assert.match(js, /btn\('members', 'Members'/);
  // Leads is a row of the People group, right after Members, in the side menu and in More.
  assert.match(js, /\['people', 'People', 'users', \['people', 'leads', /);
  assert.match(js, /title: 'Leads', short: 'Leads', icon: 'leads', attrs: ' data-act="member-stage" data-stage="leads"'/);
  assert.match(js, /menuHtml\('big', \['today', 'schedule'\]\)/);
  assert.match(js, /nav-badge/);
  assert.match(js, /Members pipeline/);
});

test('nav count badges sit on the icon in the phone bar, and on the right of a wide side-menu row', () => {
  assert.match(js, /<span class="nav-ico">' \+ uiLib\.icon\(tab\[2\]\) \+ \(onIcon \? badge : ''\)/);
  assert.match(js, /onIcon \? '' : badge/);
  assert.match(css, /\.nav-ico[^{]*\{[^}]*position:\s*relative/s);
  assert.match(css, /\.nav-ico \.nav-badge \{[^}]*position:\s*absolute/s);
  assert.match(css, /\.railbtn \.nav-ico \{[^}]*margin-right:\s*10px/s);
  assert.match(css, /\.rail \.railbtn > \.nav-badge \{[^}]*margin-left:\s*auto/s);
  assert.match(css, /\.rail \.railbtn:not\(\.rail-sub\) > \.nav-badge \{ margin-right: 8px; \}/);
  assert.doesNotMatch(css, /\.navbtn \.nav-badge \{[^}]*right:\s*6px/);
  assert.match(js, /data-stage="leads"[\s\S]*?<span class="nav-ico">' \+ uiLib\.icon\(item\.icon\) \+ \(onIcon \? count : ''\)/);
  assert.match(js, /\(onIcon \? '' : count\) \+ '<\/button>'/);
});

test('#leads opens the pipeline on the leads bucket', () => {
  assert.match(js, /stage === 'trials' \? '#trials' : '#leads'/);
  assert.match(js, /ui\.pipelineBucket = stageOf\(location\.hash\)/);
  assert.match(js, /ui\.pipelineBucket = stageOf\(hash\)/);
  assert.match(js, /openMemberStage\(item\.hash === '#trials' \? 'trials' : 'leads'\)/);
});

test('the phone stage switch is three columns and the bottom bar stays five tabs', () => {
  assert.match(css, /\.member-stage \{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.member-stage \{[^}]*repeat\(3, minmax\(0, 1fr\)\)/s);
  assert.match(css, /\.member-stage button \{[^}]*white-space:\s*nowrap/s);
  assert.match(css, /grid-template-columns:\s*repeat\(5, minmax\(0, 1fr\)\)/);
  assert.match(js, /var BOTTOM = \['today', 'people', 'schedule', 'events'\]/);
});
