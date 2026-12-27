/** The published waiver wording, newest version last, in the shape the signing engine reads. */
import type { Sql } from './query.ts';

export type WaiverSection = { id: string; title: string; mark: string; body: string };
export type WaiverVersion = { id: string; number: number; requireResign: boolean; published: true; body: string; sections: WaiverSection[]; locationId: string | null };
export type WaiverTemplate = { code: string; title: string; brand: string; optional: boolean; versions: WaiverVersion[] };
export type WaiverSchoolText = {
  locationId: string;
  versionId: string;
  versionNumber: number;
  body: string;
  sections: WaiverSection[];
  sample: boolean;
  own: boolean;
};

export const WAIVER_TEXT_MAX = 20000;
export const SCHOOL_WAIVER_CODES = ['trial_class', 'lvlup_membership'] as const;
export const LVLUP_WAIVER_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'] as const;

const EXAMPLE = /^sample [a-z ]*waiver for|\bthis (?:is the |adult )?sample\b|not a live waiver/i;

export function isSchoolWaiver(code: string): boolean {
  return (SCHOOL_WAIVER_CODES as readonly string[]).includes(code);
}

export function isLvlupWaiverSchool(locationId: string): boolean {
  return (LVLUP_WAIVER_SCHOOLS as readonly string[]).includes(locationId);
}

/** The wording the CRM came with. Nobody should sign it as the school's waiver. */
export function isExampleText(template: WaiverTemplate): boolean {
  const version = template.versions.at(-1)!;
  return EXAMPLE.test(version.body.trim());
}

function versionOf(row: Record<string, unknown>): WaiverVersion {
  return {
    id: String(row.id), number: Number(row.version_number), requireResign: row.require_resign === true, published: true,
    body: String(row.body), sections: (row.sections || []) as WaiverSection[],
    locationId: row.location_id == null || row.location_id === '' ? null : String(row.location_id),
  };
}

/** Versions a school signs: its own published wording when it has some, otherwise the shared wording. */
export function versionsForSchool(versions: WaiverVersion[], locationId: string | null | undefined): WaiverVersion[] {
  const shared = versions.filter(row => !row.locationId);
  if (!locationId) return shared;
  const own = versions.filter(row => row.locationId === locationId);
  return own.length ? own : shared;
}

export function currentSchoolVersion(versions: WaiverVersion[], locationId: string | null | undefined): WaiverVersion | null {
  const rows = versionsForSchool(versions, locationId);
  return rows.length ? rows[rows.length - 1] : null;
}

async function publishedRows(db: Sql): Promise<Record<string, unknown>[]> {
  return (await db.query(
    `select t.code, t.title, t.brand, t.optional, v.id, v.version_number, v.require_resign, v.body, v.sections, v.location_id
       from waiver_templates t join waiver_template_versions v on v.template_code = t.code and v.published
      order by t.title, v.location_id nulls first, v.version_number`,
  )).rows;
}

function templatesFrom(rows: Record<string, unknown>[], locationId?: string | null): WaiverTemplate[] {
  const byCode = new Map<string, WaiverTemplate>();
  for (const row of rows) {
    const code = String(row.code);
    if (!byCode.has(code)) byCode.set(code, { code, title: String(row.title), brand: String(row.brand), optional: row.optional === true, versions: [] });
    byCode.get(code)!.versions.push(versionOf(row));
  }
  return [...byCode.values()].map(template => ({
    ...template,
    versions: locationId === undefined ? template.versions.filter(row => !row.locationId) : versionsForSchool(template.versions, locationId),
  })).filter(template => template.versions.length);
}

/** Shared wording only, unless a school is named. A named school gets its own wording, or the shared wording. */
export async function loadWaiverText(db: Sql, locationId?: string | null): Promise<WaiverTemplate[]> {
  return templatesFrom(await publishedRows(db), locationId);
}

/** Every published version, shared and per school, for the owner's editor. */
export async function loadWaiverLibrary(db: Sql): Promise<WaiverTemplate[]> {
  const rows = await publishedRows(db);
  const byCode = new Map<string, WaiverTemplate>();
  for (const row of rows) {
    const code = String(row.code);
    if (!byCode.has(code)) byCode.set(code, { code, title: String(row.title), brand: String(row.brand), optional: row.optional === true, versions: [] });
    byCode.get(code)!.versions.push(versionOf(row));
  }
  return [...byCode.values()];
}

export function schoolTexts(template: WaiverTemplate): WaiverSchoolText[] {
  if (!isSchoolWaiver(template.code)) return [];
  return LVLUP_WAIVER_SCHOOLS.map(locationId => {
    const own = template.versions.filter(row => row.locationId === locationId);
    const version = (own.length ? own : template.versions.filter(row => !row.locationId)).at(-1)!;
    return {
      locationId,
      versionId: version.id,
      versionNumber: version.number,
      body: version.body,
      sections: version.sections,
      sample: EXAMPLE.test(version.body.trim()),
      own: own.length > 0,
    };
  });
}
