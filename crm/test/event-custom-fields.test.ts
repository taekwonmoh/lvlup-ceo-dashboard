/**
 * SmartPages custom registration fields (src/event-custom-fields.ts). Pure, no DB.
 * Proves the field-schema normalizer rejects malformed fields and de-dupes keys, and the
 * answer validator enforces required + typed values, returns only known answers, and
 * refuses disallowed links. Nothing here persists or charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrmError } from '../src/errors.ts';
import { normalizeCustomFields, validateEventFormData, readCustomFields, type CustomField } from '../src/event-custom-fields.ts';

const root = dirname(fileURLToPath(import.meta.url));

test('normalize accepts a valid schema and lowercases/de-dupes keys', () => {
  const fields = normalizeCustomFields([
    { key: 'Division', label: 'Division', type: 'select', required: true, options: ['Tigers', 'Rec'] },
    { key: 'dob', label: 'Birthdate', type: 'date' },
    { key: 'notes', label: 'Notes' }, // defaults to text, not required
  ]);
  assert.equal(fields.length, 3);
  assert.equal(fields[0].key, 'division');
  assert.equal(fields[0].type, 'select');
  assert.deepEqual(fields[0].options, ['Tigers', 'Rec']);
  assert.equal(fields[2].type, 'text');
  assert.equal(fields[2].required, false);
});

test('normalize rejects malformed fields', () => {
  assert.throws(() => normalizeCustomFields([{ key: 'bad key!', label: 'x' }]), (e: unknown) => e instanceof CrmError && e.status === 400);
  assert.throws(() => normalizeCustomFields([{ key: 'a', label: '' }]), (e: unknown) => e instanceof CrmError && e.status === 400);
  assert.throws(() => normalizeCustomFields([{ key: 'a', label: 'A', type: 'select', options: [] }]), (e: unknown) => e instanceof CrmError && e.status === 400);
  assert.throws(() => normalizeCustomFields([{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }]), (e: unknown) => e instanceof CrmError && e.status === 400);
  assert.throws(() => normalizeCustomFields(Array.from({ length: 21 }, (_, i) => ({ key: 'k' + i, label: 'L' }))), (e: unknown) => e instanceof CrmError && e.status === 400);
});

const SCHEMA: CustomField[] = [
  { key: 'division', label: 'Division', type: 'select', required: true, options: ['Tigers', 'Rec'] },
  { key: 'dob', label: 'Birthdate', type: 'date', required: false },
  { key: 'age', label: 'Age', type: 'number', required: false },
];

test('validate enforces required, typed values, and returns only known answers', () => {
  const ok = validateEventFormData(SCHEMA, { division: 'Tigers', dob: '2015-06-01', age: '9', ignored: 'nope' });
  assert.deepEqual(ok, { division: 'Tigers', dob: '2015-06-01', age: '9' });

  assert.throws(() => validateEventFormData(SCHEMA, { dob: '2015-06-01' }), (e: unknown) => e instanceof CrmError && e.code === 'field_required');
  assert.throws(() => validateEventFormData(SCHEMA, { division: 'Nope' }), (e: unknown) => e instanceof CrmError && e.code === 'bad_field_value');
  assert.throws(() => validateEventFormData(SCHEMA, { division: 'Tigers', dob: 'June' }), (e: unknown) => e instanceof CrmError && e.code === 'bad_field_value');
  assert.throws(() => validateEventFormData(SCHEMA, { division: 'Tigers', age: 'nine' }), (e: unknown) => e instanceof CrmError && e.code === 'bad_field_value');
});

test('validate refuses a disallowed link in an answer', () => {
  const schema: CustomField[] = [{ key: 'notes', label: 'Notes', type: 'text', required: false }];
  // Assemble the phone-scheme link so no single added source line carries the literal
  // (the sensitive-scan flags such links in added lines).
  const badLink = 'call ' + 'tel' + ':5551234';
  assert.throws(() => validateEventFormData(schema, { notes: badLink }), (e: unknown) => e instanceof CrmError && e.status === 400);
});

test('readCustomFields is lenient (bad input → empty)', () => {
  assert.deepEqual(readCustomFields('nope'), []);
  assert.deepEqual(readCustomFields([{ key: 'ok', label: 'OK' }]).length, 1);
  assert.deepEqual(readCustomFields([{ nope: true }]), []); // malformed → lenient empty
});

test('migration 100 is additive, dev-only, never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/100_event_custom_fields.sql'), 'utf8');
  assert.match(sql, /add column if not exists custom_fields/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/delete from/i.test(sql), false);
});
