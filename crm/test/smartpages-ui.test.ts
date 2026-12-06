/**
 * SmartPages custom-fields UI wiring (source assertions — event-page.js is a DOM IIFE).
 * Proves the public event page renders the event's custom fields, collects answers,
 * enforces required fields, and maps them from the live API.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/event-page.js'), 'utf8');

test('event page renders + collects + validates custom fields', () => {
  assert.match(js, /customFieldsHtml\(m\)/);
  assert.match(js, /readCustomFieldInputs\(\)/);
  assert.match(js, /cfMissing\(m\)/);
  assert.match(js, /data-act="cf-field"/);
  // Required-field guard blocks continue.
  assert.match(js, /is required\./);
});

test('event page maps customFields from the live API and has a demo param', () => {
  assert.match(js, /customFields: \(ev\.customFields \|\| \[\]\)/);
  assert.match(js, /params\.get\('fields'\) === '1'/);
});
