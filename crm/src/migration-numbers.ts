/**
 * Migration numbers in crm/migrations are applied by filename. A number may
 * appear on more than one file only when every file in that group is one of
 * the historical names below. Those files are already applied in some
 * databases, so they are not renamed. Any other shared number fails CI.
 */
export const GRANDFATHERED_DUPLICATE_FILES: Readonly<Record<string, readonly string[]>> = {
  '016': ['016_marketing_spend_attrition.sql', '016_studio_ops.sql'],
  '017': ['017_cross_brand_event_visibility.sql', '017_growth_desk.sql'],
  '025': ['025_class_scheduler.sql', '025_event_public_links.sql'],
  '026': ['026_party_rsvp.sql', '026_profile_editing.sql', '026_waivers.sql'],
};

const NUMBERED = /^(\d+)_.*\.sql$/;

export function migrationNumber(fileName: string): string | null {
  const match = NUMBERED.exec(fileName);
  return match ? match[1] : null;
}

/**
 * Names that introduce a duplicate migration number. Empty when the set is
 * only the grandfathered files (or unique numbers).
 */
export function newDuplicateMigrationFiles(fileNames: readonly string[]): string[] {
  const groups = new Map<string, string[]>();
  for (const name of fileNames) {
    const base = name.split('/').pop() || name;
    const num = migrationNumber(base);
    if (!num) continue;
    const list = groups.get(num) || [];
    list.push(base);
    groups.set(num, list);
  }
  const problems: string[] = [];
  for (const [num, files] of groups) {
    if (files.length < 2) continue;
    const allowed = new Set(GRANDFATHERED_DUPLICATE_FILES[num] || []);
    for (const file of files) {
      if (!allowed.has(file)) problems.push(file);
    }
  }
  return problems.sort();
}
