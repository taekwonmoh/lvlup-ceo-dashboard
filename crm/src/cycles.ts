/** LVLUP cycles for the server. The dates live in crm/ui/cycles.js, the one list
 *  the staff pages, the family pages, and these routes share. Do not add dates here.
 *  Go Ninja does not follow these cycles.
 */
import '../ui/cycles.js';
import { chicagoToday } from './dates.ts';

export type Cycle = {
  id: string;
  year: number;
  cycleNo: number;
  theme: string;
  motto: string;
  /** False while no practice videos are posted for this life skill. */
  videos: boolean;
  startOn: string;
  /** First and last belt-test day. The same date for a one-day test. */
  testFrom: string;
  testOn: string;
};

/** The names and test days are null for a cycle the owner has only given a start date. */
export type ActiveCycle = {
  [K in keyof Cycle]: K extends 'startOn' ? string : K extends 'videos' ? boolean : Cycle[K] | null;
} & {
  phase: 'upcoming' | 'training' | 'test' | 'break';
  week: number;
  weeksInCycle: number | null;
  /** Counts this week. 0 after the test. */
  weeksRemaining: number | null;
  /** To the first test day. Null when this cycle has no test ahead of it. */
  daysUntilTest: number | null;
  nextStartOn: string | null;
  nextTheme: string | null;
  daysUntilNextStart: number | null;
};

type CycleBook = {
  list: () => Cycle[];
  nextStartOn: string;
  at: (iso: string) => ActiveCycle;
  byId: (id: string) => Cycle | null;
  nextTest: (iso: string) => Cycle | null;
  testFor: (iso: string, promotedOn?: string | null) => Cycle | null;
  daysBetween: (from: string, to: string) => number;
  testLabel: (row: Cycle | null) => string;
  firstMonday: (startOn: string) => string;
};

export const cycleBook = (globalThis as unknown as { CrmCycles: CycleBook }).CrmCycles;

export const CYCLES: Cycle[] = cycleBook.list();

export function activeCycle(asOf: string = chicagoToday()): ActiveCycle {
  return cycleBook.at(asOf);
}
