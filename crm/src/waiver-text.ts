/** The published waiver wording, newest version last, in the shape the signing engine reads. */
import type { Sql } from './query.ts';

export type WaiverSection = { id: string; title: string; mark: string; body: string };
export type WaiverVersion = { id: string; number: number; requireResign: boolean; published: true; body: string; sections: WaiverSection[]; locationId?: string | null };
export type WaiverTemplate = { code: string; title: string; brand: string; optional: boolean; versions: WaiverVersion[] };

const EXAMPLE = /^sample [a-z ]*waiver for|\bthis (?:is the |adult )?sample\b|not a live waiver/i;

/** The wording the CRM came with. Nobody should sign it as the school's waiver. */
export function isExampleText(template: WaiverTemplate): boolean {
  const version = template.versions.at(-1)!;
  return EXAMPLE.test(version.body.trim());
}

function versionsForSchool(versions: WaiverVersion[], locationId: string | null | undefined): WaiverVersion[] {
  const shared = versions.filter(row => !row.locationId);
  if (!locationId) return shared.length ? shared : versions;
  const own = versions.filter(row => row.locationId === locationId);
  return own.length ? own : shared;
}

/**
 * Shared wording only, unless a school is named.
 * A named school gets its own published wording, or the shared wording.
 * Same contract as the per-school waiver lookup in pull request 423.
 */
export async function loadWaiverText(db: Sql, locationId?: string | null): Promise<WaiverTemplate[]> {
  let rows: Record<string, unknown>[];
  try {
    rows = (await db.query(
      `select t.code, t.title, t.brand, t.optional, v.id, v.version_number, v.require_resign, v.body, v.sections, v.location_id
         from waiver_templates t join waiver_template_versions v on v.template_code = t.code and v.published
        order by t.title, v.location_id nulls first, v.version_number`,
    )).rows;
  } catch {
    rows = (await db.query(
      `select t.code, t.title, t.brand, t.optional, v.id, v.version_number, v.require_resign, v.body, v.sections
         from waiver_templates t join waiver_template_versions v on v.template_code = t.code and v.published
        order by t.title, v.version_number`,
    )).rows;
  }
  const byCode = new Map<string, WaiverTemplate>();
  for (const row of rows) {
    const code = String(row.code);
    if (!byCode.has(code)) byCode.set(code, { code, title: String(row.title), brand: String(row.brand), optional: row.optional === true, versions: [] });
    byCode.get(code)!.versions.push({
      id: String(row.id), number: Number(row.version_number), requireResign: row.require_resign === true, published: true,
      body: String(row.body), sections: (row.sections || []) as WaiverSection[],
      locationId: row.location_id == null || row.location_id === '' ? null : String(row.location_id),
    });
  }
  return [...byCode.values()].map(template => ({
    ...template,
    versions: locationId === undefined ? template.versions.filter(row => !row.locationId) : versionsForSchool(template.versions, locationId),
  })).filter(template => template.versions.length);
}
