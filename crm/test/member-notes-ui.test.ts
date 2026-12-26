/**
 * Member profile Notes section. staff.js is a DOM app, so this locks the
 * section the drawer renders and the actions it sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
const css = readFileSync(join(root, '../ui/portal.css'), 'utf8');

test('the profile drawer has a Notes section with add, edit, pin, and delete', () => {
  assert.match(js, /<h2 id="part-notes">Notes<\/h2>/);
  assert.match(js, /Imported from GymDesk/);
  assert.match(js, /data-act="note-add"/);
  assert.match(js, /data-act="note-save"/);
  assert.match(js, /data-act="note-pin"/);
  assert.match(js, /data-act="note-delete"/);
  assert.match(js, /data-act="note-edit"/);
  assert.match(js, /\/notes'/);
  assert.match(js, /originalNotedOn/);
  assert.match(js, /row\.source === 'gymdesk_import'/);
  assert.match(js, /A profile can have at most 3 pinned notes/);
  const stamp = js.slice(js.indexOf('function noteStamp'), js.indexOf('function noteAuthor'));
  assert.match(stamp, /row\.source === 'gymdesk_import'/);
  assert.match(stamp, /return row\.originalNotedOn \|\| ''/);
  assert.equal(stamp.includes('joined'), false);
  const order = js.slice(js.indexOf('function orderedNotes'), js.indexOf('var NOTE_PLACEHOLDERS'));
  assert.match(order, /a\.pinned/);
  assert.match(order, /localeCompare/);
  assert.match(js, /method: 'PATCH'/);
  assert.match(js, /deleted: true/);
  assert.match(css, /\.member-note \.note-body/);
  assert.match(css, /white-space:\s*pre-wrap/);
});
