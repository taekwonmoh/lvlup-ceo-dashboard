/**
 * Homepage school selector. All Schools is the combined view.
 * A restricted login only sees its own schools.
 */

export const SCHOOL_SCOPE_KEY = 'lvlupStaffSchoolScope';

export const SCHOOL_LIST = [
  { id: 'waunakee', name: 'Waunakee', brand: 'lvlup' as const },
  { id: 'verona', name: 'Verona', brand: 'lvlup' as const },
  { id: 'eastmad', name: 'East Madison', brand: 'lvlup' as const },
  { id: 'deforest', name: 'DeForest', brand: 'lvlup' as const },
  { id: 'goninjaW', name: 'Go Ninja Waunakee', brand: 'goninja' as const },
  { id: 'goninjaV', name: 'Go Ninja Verona', brand: 'goninja' as const },
];

export type SchoolId = (typeof SCHOOL_LIST)[number]['id'];
export type SchoolOption = { id: 'all' | SchoolId; name: string; brand: 'all' | 'lvlup' | 'goninja' };

const IDS = new Set(SCHOOL_LIST.map(school => school.id));

export function isSchoolId(value: string): value is SchoolId {
  return IDS.has(value as SchoolId);
}

/** null allowed means every school. An empty list means this login has none. */
export function schoolsForStaff(allowed: string[] | null | undefined): SchoolOption[] {
  const visible = allowed == null
    ? SCHOOL_LIST
    : SCHOOL_LIST.filter(school => allowed.includes(school.id));
  if (!visible.length) return [];
  if (visible.length === 1) return visible.map(school => ({ ...school }));
  return [{ id: 'all', name: 'All Schools', brand: 'all' }, ...visible.map(school => ({ ...school }))];
}

/** Last pick wins when it is still on the list. Otherwise the first option. */
export function resolveSchoolScope(stored: string | null | undefined, options: Array<{ id: string }>): string {
  if (stored && options.some(option => option.id === stored)) return stored;
  return options[0] ? options[0].id : '';
}

export function parseHomeSchool(
  value: unknown,
  allowed: string[] | null,
): { ok: true; value: string | null } | { ok: false; error: 'bad' | 'forbidden' } {
  if (value == null || value === '') return { ok: true, value: null };
  const text = String(value);
  if (text === 'all') return { ok: true, value: 'all' };
  if (!isSchoolId(text)) return { ok: false, error: 'bad' };
  if (allowed != null && !allowed.includes(text)) return { ok: false, error: 'forbidden' };
  return { ok: true, value: text };
}
