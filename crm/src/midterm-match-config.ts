/**
 * Name-only exceptions for the black belt midterm matcher.
 *
 * Schools are canonical location ids. This file has no ATA numbers, GymDesk
 * member ids, membership labels, or contact fields. The script and
 * POST /v1/midterm-refresh both import this object.
 *
 * A school override replaces whatever school the tracker node has, including
 * a blank one. The roster name uses the same split as the tracker: the last
 * word is the surname. A first-name alias matches a tracker spelling to the
 * member spelling when the last name is the same. It does not run backwards.
 */
export type MidtermSchoolOverride = {
  name: string;
  school: string;
};

export type MidtermFirstNameAlias = {
  tracker: string;
  member: string;
  last: string;
};

export type MidtermMatchConfig = {
  /** Used when the tracker node has no school field. */
  defaultSchool: string;
  schoolOverrides: MidtermSchoolOverride[];
  firstNameAliases: MidtermFirstNameAlias[];
};

export const MIDTERM_MATCH_CONFIG: MidtermMatchConfig = {
  defaultSchool: 'waunakee',
  schoolOverrides: [
    { name: 'Heather Lee Nilles', school: 'verona' },
    { name: 'Mario Sanchez', school: 'verona' },
  ],
  firstNameAliases: [
    { tracker: 'Emily', member: 'Em', last: 'Smith' },
    { tracker: 'Andy', member: 'Andrew', last: 'Roszkowski' },
  ],
};
