/**
 * SmartPages custom registration fields — the field SCHEMA on an event and the validator
 * for the answers a public registration page collects. Both are PURE (no DB, no I/O) so
 * they are unit-testable and shared by the events-admin writer, the public read, and the
 * family-booking preview. Nothing here persists or charges — answers are validated and
 * echoed back only (event registration is preview-only).
 */
import { CrmError } from './errors.ts';

export type FieldType = 'text' | 'select' | 'date' | 'number';
export type CustomField = {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  options?: string[];
};

const MAX_FIELDS = 20;
const TYPES: readonly FieldType[] = ['text', 'select', 'date', 'number'];
const KEY_RE = /^[a-z0-9_]{1,40}$/;
const BAD_LINK = /(tel|sms):/i;

function str(v: unknown): string {
  return v == null ? '' : String(v);
}

/**
 * Normalize an event's custom-field schema from client input. Throws on a malformed
 * field. Returns a clean array (at most MAX_FIELDS) with de-duplicated keys.
 */
export function normalizeCustomFields(value: unknown): CustomField[] {
  if (value == null || value === '') return [];
  if (!Array.isArray(value)) throw new CrmError(400, 'bad_fields', 'Custom fields must be a list.');
  if (value.length > MAX_FIELDS) throw new CrmError(400, 'too_many_fields', `At most ${MAX_FIELDS} custom fields.`);
  const out: CustomField[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') throw new CrmError(400, 'bad_fields', 'Each field is an object.');
    const r = raw as Record<string, unknown>;
    const key = str(r.key).trim().toLowerCase();
    if (!KEY_RE.test(key)) throw new CrmError(400, 'bad_field_key', 'A field key is lowercase letters, numbers, or underscores (1–40).');
    if (seen.has(key)) throw new CrmError(400, 'dup_field_key', `Duplicate field key "${key}".`);
    seen.add(key);
    const label = str(r.label).trim().slice(0, 60);
    if (!label || BAD_LINK.test(label)) throw new CrmError(400, 'bad_field_label', 'Give each field a label (no links).');
    const type = TYPES.includes(str(r.type).trim() as FieldType) ? (str(r.type).trim() as FieldType) : 'text';
    const required = r.required === true || r.required === 'true';
    let options: string[] | undefined;
    if (type === 'select') {
      const rawOpts = Array.isArray(r.options) ? r.options : [];
      options = rawOpts.map(o => str(o).trim()).filter(Boolean).slice(0, 20).map(o => o.slice(0, 60));
      if (!options.length) throw new CrmError(400, 'bad_field_options', `The dropdown "${label}" needs at least one option.`);
    }
    out.push(options ? { key, label, type, required, options } : { key, label, type, required });
  }
  return out;
}

/**
 * Validate the ANSWERS a registrant submitted against the event's field schema. Returns a
 * clean { key: value } map holding only known, non-empty answers. Throws when a required
 * field is missing or an answer is the wrong shape. Pure — nothing is stored.
 */
export function validateEventFormData(fields: CustomField[], answers: unknown): Record<string, string> {
  const given = (answers && typeof answers === 'object' && !Array.isArray(answers)) ? answers as Record<string, unknown> : {};
  const clean: Record<string, string> = {};
  for (const field of fields) {
    const rawVal = str(given[field.key]).trim();
    if (!rawVal) {
      if (field.required) throw new CrmError(400, 'field_required', `"${field.label}" is required.`);
      continue;
    }
    if (field.type === 'select') {
      if (!(field.options || []).includes(rawVal)) throw new CrmError(400, 'bad_field_value', `Pick a valid option for "${field.label}".`);
    } else if (field.type === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawVal) || Number.isNaN(new Date(rawVal + 'T00:00:00Z').getTime())) {
        throw new CrmError(400, 'bad_field_value', `"${field.label}" must be a date (yyyy-mm-dd).`);
      }
    } else if (field.type === 'number') {
      if (!Number.isFinite(Number(rawVal))) throw new CrmError(400, 'bad_field_value', `"${field.label}" must be a number.`);
    }
    if (BAD_LINK.test(rawVal)) throw new CrmError(400, 'bad_field_value', `"${field.label}" has a disallowed link.`);
    clean[field.key] = rawVal.slice(0, 500);
  }
  return clean;
}

/** Parse a stored custom_fields jsonb value (already an array) into typed fields, lenient. */
export function readCustomFields(value: unknown): CustomField[] {
  if (!Array.isArray(value)) return [];
  try { return normalizeCustomFields(value); } catch { return []; }
}
