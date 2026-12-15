/**
 * Legacy Path curriculum from the members-site portal (legacy.html).
 * Nine jobs. Collars, lowest to highest: Red, Red/Black, Black/Red/Black, Black.
 * Black is earned by finishing level 9. Levels 7–9 wear Black/Red/Black until then.
 * The portal has no school field. It runs at Waunakee.
 */

export const LEGACY_HOME_SCHOOL = 'waunakee';

export type LegacyCollar = { key: string; name: string; earnedAt: number };

/** Lowest to highest, as stored in the portal. */
export const LEGACY_COLLARS: LegacyCollar[] = [
  { key: 'red', name: 'Red Collar', earnedAt: 0 },
  { key: 'rb', name: 'Red/Black Collar', earnedAt: 3 },
  { key: 'brb', name: 'Black/Red/Black Collar', earnedAt: 6 },
  { key: 'black', name: 'Black Collar', earnedAt: 9 },
];

export type LegacyLevel = { level: number; job: string };

export const LEGACY_LEVELS: LegacyLevel[] = [
  { level: 1, job: 'Connector' },
  { level: 2, job: 'Greeter' },
  { level: 3, job: 'Line Leader' },
  { level: 4, job: 'Partner Coach' },
  { level: 5, job: 'Warm-Up Leader' },
  { level: 6, job: 'Drill Leader' },
  { level: 7, job: 'New Student Buddy' },
  { level: 8, job: 'Station Coach' },
  { level: 9, job: 'Class Teacher' },
];

const COLLAR_BY_STORED: Record<number, string> = { 0: 'red', 1: 'rb', 2: 'brb', 3: 'black' };

export function collarKeyForLevel(level: number, finishedNinth: boolean): string | null {
  if (finishedNinth) return 'black';
  if (level >= 7) return 'brb';
  if (level >= 4) return 'rb';
  if (level >= 1) return 'red';
  return null;
}

export function collarFromStored(collarLevel: number | null): string | null {
  if (collarLevel == null) return null;
  return COLLAR_BY_STORED[collarLevel] || null;
}

export function collarName(key: string | null): string {
  return LEGACY_COLLARS.find(row => row.key === key)?.name || 'Unassigned';
}

export function levelJob(level: number | null): string {
  if (level == null) return 'Unassigned';
  return LEGACY_LEVELS.find(row => row.level === level)?.job || 'Unassigned';
}

/** Highest collar first, then Unassigned. Levels run 9 down to 1, then Unassigned. */
export function legacyGroups<T extends { level: number | null; collarKey: string | null }>(rows: T[]): {
  levels: { level: number | null; job: string; rows: T[] }[];
  collars: { key: string | null; name: string; rows: T[] }[];
} {
  const levels = [];
  for (let n = 9; n >= 1; n--) {
    levels.push({ level: n, job: levelJob(n), rows: rows.filter(row => row.level === n) });
  }
  levels.push({ level: null, job: 'Unassigned', rows: rows.filter(row => row.level == null) });
  const collars: { key: string | null; name: string; rows: T[] }[] = [...LEGACY_COLLARS].reverse().map(collar => ({
    key: collar.key,
    name: collar.name,
    rows: rows.filter(row => row.collarKey === collar.key),
  }));
  collars.push({ key: null, name: 'Unassigned', rows: rows.filter(row => !row.collarKey) });
  return { levels, collars };
}
