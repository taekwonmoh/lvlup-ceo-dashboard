/**
 * The class titles that mean "a free first class", as the schools write them today.
 * Migration 188 has the same rows, and test/first-class-migration.test.ts compares them.
 * The importer uses this only for a series or class it has not seen before. After that the
 * mark on the class is what counts, so staff can change it.
 */

/** Schools where families book a free class online. Go Ninja has its own trial path. */
export const FIRST_CLASS_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'] as const;
export type FirstClassSchool = typeof FIRST_CLASS_SCHOOLS[number];

export function isFirstClassSchool(value: unknown): value is FirstClassSchool {
  return (FIRST_CLASS_SCHOOLS as readonly string[]).includes(String(value));
}

export const FIRST_CLASS_PROGRAMS = {
  mini_tigers: 'Mini Tigers',
  tigers: 'Tigers',
  beginners: 'Beginners',
  teens: 'Teens and adults',
  adults: 'Adults',
  fitboxing: 'Fitboxing',
} as const;
export type FirstClassProgram = keyof typeof FIRST_CLASS_PROGRAMS;

export function isFirstClassProgram(value: unknown): value is FirstClassProgram {
  return typeof value === 'string' && Object.hasOwn(FIRST_CLASS_PROGRAMS, value);
}

export type FirstClassTitle = { title: string; program: FirstClassProgram; ageMin: number; ageMax: number | null };

export const FIRST_CLASS_TITLES: readonly FirstClassTitle[] = [
  { title: '1st class - tigers', program: 'tigers', ageMin: 5, ageMax: 7 },
  { title: 'first class - tigers', program: 'tigers', ageMin: 5, ageMax: 7 },
  { title: 'first class: tigers (ages 4-7)', program: 'tigers', ageMin: 4, ageMax: 7 },
  { title: 'first class: mini-tigers (ages 3-4)', program: 'mini_tigers', ageMin: 3, ageMax: 4 },
  { title: 'first class: beginners (ages 8+)', program: 'beginners', ageMin: 8, ageMax: null },
  { title: 'first class - ages 8+', program: 'beginners', ageMin: 8, ageMax: null },
  { title: 'first class - beginners', program: 'beginners', ageMin: 8, ageMax: null },
  { title: 'first class : ages 8 - adult', program: 'beginners', ageMin: 8, ageMax: null },
  { title: '1st class : ages 8 - adult', program: 'beginners', ageMin: 8, ageMax: null },
  { title: '1st class : teen/adults (13+)', program: 'teens', ageMin: 13, ageMax: null },
  { title: 'first class - adults (18+)', program: 'adults', ageMin: 18, ageMax: null },
  { title: 'trial class - fitboxing', program: 'fitboxing', ageMin: 18, ageMax: null },
];

export function firstClassTitle(title: unknown): FirstClassTitle | null {
  const key = String(title ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return FIRST_CLASS_TITLES.find(row => row.title === key) ?? null;
}

/** "Tigers, ages 5 to 7" or "Beginners, ages 8 and up". */
export function firstClassLabel(program: unknown, ageMin: number | null, ageMax: number | null): string {
  const name = isFirstClassProgram(program) ? FIRST_CLASS_PROGRAMS[program] : 'First class';
  if (ageMin == null) return name;
  return `${name}, ages ${ageMin} ${ageMax == null ? 'and up' : `to ${ageMax}`}`;
}
