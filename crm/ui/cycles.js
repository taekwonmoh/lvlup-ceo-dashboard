'use strict';

/**
 * The one list of LVLUP cycle dates. Everything else in the CRM reads it:
 *   crm/src/cycles.ts          active cycle, weeks, days until the test, videos
 *   crm/ui/rank-events.js      testing cycle card, attendance restart
 *   crm/ui/rules.js            life skill shown to staff and families
 *   crm/ui + src/productivity  week of the LVLUP cycle task sheet
 *   crm/ui/studio-ops.js + src/testing-participation.ts   test sign-up countdown
 *   crm/ui/member.js + src/rank.ts   next belt test shown to families
 * To change a date, change it here. The curriculum_cycles table is a copy
 * (migration 192). A test fails if the table and this list differ.
 *
 * 2027 was confirmed by the owner on Dec 25, 2026: five cycles, 9 to 11 weeks
 * each, with the belt test on the last Friday and Saturday. A cycle stays the
 * current one until the next one starts, so there is never a day without one.
 *
 * Weeks run Monday to Sunday. Discipline starts on a Saturday, so that weekend
 * is part of its week 1.
 *
 * Go Ninja does not follow these cycles.
 *
 * Keep these in step: Firebase ceo/cycles (staff dashboard and Legacy page) and
 * the cycle list in the lvlupma.com members app.
 */
(function (root) {
  /** cycleNo is also the video set in curriculum-catalog.ts. */
  var SKILLS = {
    1: { theme: 'Discipline', motto: 'Do the right thing even when it is hard.', videos: false },
    2: { theme: 'Belief', motto: 'Believe you can, then train like it.', videos: true },
    3: { theme: 'Communication', motto: 'Say it clearly and listen all the way.', videos: true },
    4: { theme: 'Respect', motto: 'Respect yourself, your partners, and the school.', videos: true },
    5: { theme: 'Self-Esteem', motto: 'Know your worth and keep growing.', videos: true },
    6: { theme: 'Honesty', motto: 'Tell the truth and own the work.', videos: true },
  };

  /** [year, cycle, start, first test day, last test day] */
  var ROWS = [
    [2026, 1, '2026-01-12', '2026-03-07', '2026-03-07'],
    [2026, 2, '2026-03-09', '2026-05-02', '2026-05-02'],
    [2026, 3, '2026-05-04', '2026-06-27', '2026-06-27'],
    [2026, 4, '2026-06-29', '2026-08-22', '2026-08-22'],
    [2026, 5, '2026-08-24', '2026-10-17', '2026-10-17'],
    [2026, 6, '2026-10-19', '2026-12-18', '2026-12-19'],
    [2027, 1, '2027-01-02', '2027-03-12', '2027-03-13'],
    [2027, 2, '2027-03-15', '2027-05-21', '2027-05-22'],
    [2027, 3, '2027-05-24', '2027-07-30', '2027-07-31'],
    [2027, 4, '2027-08-02', '2027-10-01', '2027-10-02'],
    [2027, 5, '2027-10-04', '2027-12-17', '2027-12-18'],
  ];
  /** The owner has set this start date and nothing else: no life skill, no test days. */
  var NEXT_START = '2027-12-20';

  var NOT_SET = 'Life skill not set yet';
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  function make(year, no, startOn, testFrom, testOn) {
    var skill = SKILLS[no] || {};
    return {
      id: no ? year + '-c' + no : null,
      year: year,
      cycleNo: no,
      theme: skill.theme || null,
      motto: skill.motto || null,
      videos: !!skill.videos,
      startOn: startOn,
      testFrom: testFrom,
      testOn: testOn,
    };
  }

  function copy(row) {
    var out = {};
    Object.keys(row).forEach(function (key) { out[key] = row[key]; });
    return out;
  }

  var CYCLES = ROWS.map(function (row) { return make(row[0], row[1], row[2], row[3], row[4]); });
  var CALENDAR = CYCLES.concat([make(null, null, NEXT_START, null, null)]);

  function dayNumber(iso) {
    var parts = String(iso).slice(0, 10).split('-').map(Number);
    return Math.round(Date.UTC(parts[0], parts[1] - 1, parts[2]) / 86400000);
  }

  function daysBetween(from, to) { return dayNumber(to) - dayNumber(from); }

  function addDays(iso, days) {
    return new Date((dayNumber(iso) + days) * 86400000).toISOString().slice(0, 10);
  }

  /** Monday of week 1. A Saturday or Sunday start belongs to the week that follows it. */
  function firstMonday(startOn) {
    var day = new Date(dayNumber(startOn) * 86400000).getUTCDay();
    if (day === 0) return addDays(startOn, 1);
    if (day === 6) return addDays(startOn, 2);
    return addDays(startOn, 1 - day);
  }

  function weekOf(row, iso) {
    return Math.max(1, Math.floor(daysBetween(firstMonday(row.startOn), iso) / 7) + 1);
  }

  function weeksIn(row) { return row.testOn ? weekOf(row, row.testOn) : null; }

  /**
   * The cycle on a date.
   * phase: 'training' before the test, 'test' on a test day, 'break' after the
   * test and before the next start, 'upcoming' before the first cycle on the list.
   * daysUntilTest is null when this cycle has no test ahead of it.
   */
  function at(iso) {
    var index = 0;
    CALENDAR.forEach(function (row, i) { if (row.startOn <= iso) index = i; });
    var row = CALENDAR[index];
    var next = CALENDAR[index + 1] || null;
    var weeks = weeksIn(row);
    var phase = iso < row.startOn ? 'upcoming'
      : !row.testOn || iso < row.testFrom ? 'training'
        : iso <= row.testOn ? 'test' : 'break';
    var week = weekOf(row, iso);
    if (weeks) week = Math.min(week, weeks);
    var out = copy(row);
    out.phase = phase;
    out.week = week;
    out.weeksInCycle = weeks;
    out.weeksRemaining = !weeks ? null : phase === 'break' ? 0 : weeks - week + 1;
    out.daysUntilTest = !row.testOn || phase === 'break' ? null : phase === 'test' ? 0 : daysBetween(iso, row.testFrom);
    out.nextStartOn = next ? next.startOn : null;
    out.nextTheme = next ? next.theme : null;
    out.daysUntilNextStart = next ? daysBetween(iso, next.startOn) : null;
    return out;
  }

  function byId(id) {
    var row = CYCLES.filter(function (item) { return item.id === id; })[0];
    return row ? copy(row) : null;
  }

  /** The cycle whose belt test is today or still ahead. Null after the last test on the list. */
  function nextTest(iso) {
    var row = CYCLES.filter(function (item) { return item.testOn >= iso; })[0];
    return row ? copy(row) : null;
  }

  /**
   * The belt test a student can take next. Ten classes are needed after a
   * promotion, about five weeks at two a week, so a student promoted less than
   * five weeks before a test waits for the one after it. Null when no test is on
   * the list for them.
   */
  function testFor(iso, promotedOn) {
    var ahead = CYCLES.filter(function (item) { return item.testOn >= iso; });
    var row = ahead[0];
    if (row && promotedOn && daysBetween(promotedOn, row.testFrom) < 35) row = ahead[1];
    return row ? copy(row) : null;
  }

  function theme(iso) { return at(iso).theme || NOT_SET; }

  function longDate(iso) {
    var parts = String(iso).split('-').map(Number);
    return MONTHS[parts[1] - 1] + ' ' + parts[2] + ', ' + parts[0];
  }

  /** "March 12-13, 2027", or one date for a one-day test. */
  function testLabel(row) {
    if (!row || !row.testOn) return 'Test days not set yet';
    if (row.testFrom === row.testOn) return longDate(row.testOn);
    var from = row.testFrom.split('-').map(Number);
    var to = row.testOn.split('-').map(Number);
    if (from[1] !== to[1]) return MONTHS[from[1] - 1] + ' ' + from[2] + ' to ' + longDate(row.testOn);
    return MONTHS[from[1] - 1] + ' ' + from[2] + '-' + to[2] + ', ' + to[0];
  }

  root.CrmCycles = {
    list: function () { return CYCLES.map(copy); },
    forYear: function (year) { return CYCLES.filter(function (row) { return row.year === year; }).map(copy); },
    nextStartOn: NEXT_START,
    at: at,
    byId: byId,
    nextTest: nextTest,
    testFor: testFor,
    daysBetween: daysBetween,
    theme: theme,
    testLabel: testLabel,
    longDate: longDate,
    firstMonday: firstMonday,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
