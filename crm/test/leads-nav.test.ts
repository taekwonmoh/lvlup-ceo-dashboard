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
  assert.match(js, /railbtn rail-sub/);
  assert.match(js, /data-act="member-stage" data-stage="leads">Leads/);
  assert.match(js, /nav-badge/);
  assert.match(js, /Members pipeline/);
});

test('nav count badges sit on the icon, not the full-width tab cell', () => {
  assert.match(js, /<span class="nav-ico">' \+ uiLib\.icon\(tab\[2\]\) \+ badge/);
  assert.match(css, /\.nav-ico[^{]*\{[^}]*position:\s*relative/s);
  assert.match(css, /\.nav-ico \.nav-badge \{[^}]*position:\s*absolute/s);
  assert.match(css, /\.railbtn \.nav-ico \{[^}]*margin-right:\s*10px/s);
  assert.doesNotMatch(css, /\.navbtn \.nav-badge \{[^}]*right:\s*6px/);
  assert.match(js, /data-stage="leads"[\s\S]*?<span class="nav-ico">' \+ uiLib\.icon\(item\[2\]\) \+ countBadge/);
});

test('#leads opens the pipeline on the leads bucket', () => {
  assert.match(js, /location\.hash === '#leads'/);
  assert.match(js, /hash === '#leads'/);
  assert.match(js, /ui\.pipelineBucket = location\.hash === '#trials' \? 'trials' : 'leads'/);
  assert.match(js, /ui\.pipelineBucket = hash === '#trials' \? 'trials' : 'leads'/);
  assert.match(js, /openMemberStage\(item\.hash === '#trials' \? 'trials' : 'leads'\)/);
});

test('the phone stage switch is three columns and the bottom bar stays five tabs', () => {
  assert.match(css, /\.member-stage \{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.member-stage \{[^}]*repeat\(3, minmax\(0, 1fr\)\)/s);
  assert.match(css, /\.member-stage button \{[^}]*white-space:\s*nowrap/s);
  assert.match(css, /grid-template-columns:\s*repeat\(5, minmax\(0, 1fr\)\)/);
  assert.match(js, /var BOTTOM = \['today', 'people', 'schedule', 'events'\]/);
});
