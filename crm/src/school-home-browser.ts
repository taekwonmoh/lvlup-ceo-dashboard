/**
 * Browser bundle entry for the staff preview. Demo numbers only.
 */
import { demoReport, formatTuition, projectMonth } from './scheduled-tuition.ts';
import { SCHOOL_LIST, SCHOOL_SCOPE_KEY, parseHomeSchool, resolveSchoolScope, schoolsForStaff } from './school-scope.ts';

const root = globalThis as typeof globalThis & { LvlupSchoolHome?: unknown };

root.LvlupSchoolHome = {
  SCHOOLS: SCHOOL_LIST,
  STORAGE_KEY: SCHOOL_SCOPE_KEY,
  schoolsForStaff,
  resolveSchoolScope,
  parseHomeSchool,
  demoReport,
  formatTuition,
  projectMonth,
};
