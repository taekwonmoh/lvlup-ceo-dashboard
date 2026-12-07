'use strict';

/**
 * Class scheduler for the sandbox preview and the dry-run API.
 * Recurrence, membership gates, booking limits, and rank credits.
 * Sample names only. No charges, no messages, and no live writes.
 */
(function (root) {
  var SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
  var NINJA = ['goninjaW', 'goninjaV'];
  var LEADS = {
    waunakee: 'Alex Sample',
    eastmad: 'Sam Preview',
    verona: 'Alex Sample',
    deforest: 'Sam Preview',
    goninjaW: 'Alex Sample',
    goninjaV: 'Sam Preview',
  };
  var PROGRAMS = [
    ['songahm', 'Taekwondo'],
    ['mini_tiger', 'Mini Tigers'],
    ['tiger', 'Tigers'],
    ['athlete_development', 'Athlete Development'],
    ['fitboxing', 'Fitboxing'],
    ['legacy', 'Legacy'],
    ['competition', 'Competition team'],
    ['goninja', 'Go Ninja'],
  ];
  // Which membership PLANS may book each class category. The source of truth for booking
  // eligibility — a class of a given program admits exactly these plans (plus age/active).
  //   - Mini Tigers / Tigers classes: only that plan.
  //   - Taekwondo: Standard (and Core) + the ADP / Legacy upgrades.
  //   - Athlete Development: only ADP and Legacy.
  //   - Legacy: only Legacy.
  //   - Fitboxing: Fitboxing (1x/2x) plus ADP and Legacy.
  // (Go Ninja / Competition keep their own single plan.)
  var CLASS_ELIGIBLE_PLANS = {
    songahm: ['core', 'standard', 'adp', 'legacy'],
    mini_tiger: ['mini-1x'],
    tiger: ['tigers-2x'],
    athlete_development: ['adp', 'legacy'],
    fitboxing: ['fitboxing', 'fitboxing-2x', 'adp', 'legacy'],
    legacy: ['legacy'],
    competition: ['competition'],
    goninja: ['movement'],
  };
  function classProgramOf(row) { return (row && (row.creditProgram || (row.programs || [])[0])) || ''; }
  function eligiblePlansForProgram(program) { return CLASS_ELIGIBLE_PLANS[program] || null; }
  var PLANS = [
    ['core', 'Core'],
    ['standard', 'Standard'],
    ['mini-1x', 'Mini Tigers 1X'],
    ['tigers-2x', 'Tigers 2X'],
    ['adp', 'Athlete Development'],
    ['legacy', 'Legacy'],
    ['fitboxing', 'Fitboxing'],
    ['fitboxing-2x', 'Fitboxing 2X'],
    ['competition', 'Competition team'],
    ['movement', 'Movement'],
    ['trial', 'Trial'],
  ];
  // One switch. A Legacy membership can book Athlete Development classes.
  var LEGACY_INCLUDES_ADP = true;
  var TAEKWONDO_PROGRAMS = ['songahm', 'mini_tiger', 'tiger'];
  var TAEKWONDO_PLANS = ['core', 'standard', 'mini-1x', 'tigers-2x', 'adp', 'legacy'];
  var PLAN_LIMITS = [
    { planId: 'mini-1x', period: 'week', max: 1 },
    { planId: 'tigers-2x', period: 'week', max: 2 },
    { planId: 'fitboxing', period: 'week', max: 1 },
    { planId: 'fitboxing-2x', period: 'week', max: 2 },
  ];
  var RANK_RULES = [
    { program: 'mini_tiger', rankId: 'white', minCredits: 12, minDays: 60 },
    { program: 'tiger', rankId: 'white', minCredits: 12, minDays: 60 },
    { program: 'songahm', rankId: 'yellow', minCredits: 24, minDays: 90 },
    { program: 'songahm', rankId: 'green', minCredits: 24, minDays: 90 },
    { program: 'songahm', rankId: 'black', minCredits: 36, minDays: 120 },
    { program: 'goninja', rankId: 'white', minCredits: 12, minDays: 60 },
  ];
  var PROFILES = {
    riley: { program: 'songahm', rankId: 'yellow', credits: 18, started: '2024-09-03', promoted: '2025-06-16', trial: false },
    parker: { program: 'mini_tiger', rankId: 'white', credits: 4, started: '2026-02-05', promoted: '2026-02-05', trial: false },
    casey: { program: 'tiger', rankId: 'white', credits: 1, started: '2026-11-01', promoted: '2026-11-01', trial: true },
    avery: { program: 'goninja', rankId: 'white', credits: 6, started: '2025-01-08', promoted: '2025-01-08', trial: false },
    skyler: { program: 'songahm', rankId: 'black', credits: 36, started: '2019-03-01', promoted: '2026-01-15', trial: false },
    blake: { program: 'songahm', rankId: 'green', credits: 14, started: '2025-04-02', promoted: '2026-06-01', trial: false },
    quinn: { program: 'songahm', rankId: 'green', credits: 20, started: '2023-11-02', promoted: '2026-06-16', trial: false },
    morgan: { program: 'goninja', rankId: 'white', credits: 5, started: '2025-08-12', promoted: '2025-08-12', trial: false },
  };
  var PATCH_KEYS = ['title', 'startLocal', 'durationMin', 'room', 'instructors', 'capacity', 'waitlistSize', 'ageMin', 'ageMax', 'creditWeight', 'creditProgram', 'feeMode', 'priceCents', 'dropInCents', 'bookOpenHours', 'bookCloseMin', 'cancelCutoffMin', 'rankRange', 'programs', 'planIds', 'access', 'gateLabel', 'kind', 'weekdays', 'endsOn', 'visibility', 'weekOfMonth'];

  // Live schedule bridge. The backend class_templates.program is a fixed enum
  // (taekwondo, mini_tigers, tigers, leadership, goninja). The sandbox has a
  // richer program list; four map 1:1, and fitboxing/competition have no live
  // equivalent yet — those stay sandbox-only (liveProgramOf returns null, and a
  // save tells the user). leadership shows as Taekwondo in the builder.
  var LIVE_PROGRAM = { songahm: 'taekwondo', mini_tiger: 'mini_tigers', tiger: 'tigers', goninja: 'goninja' };
  var SANDBOX_PROGRAM = { taekwondo: 'songahm', mini_tigers: 'mini_tiger', tigers: 'tiger', goninja: 'goninja', leadership: 'songahm' };

  function liveProgramOf(code) {
    return Object.prototype.hasOwnProperty.call(LIVE_PROGRAM, String(code)) ? LIVE_PROGRAM[String(code)] : null;
  }
  function sandboxProgramOf(programEnum) {
    return SANDBOX_PROGRAM[String(programEnum)] || 'songahm';
  }

  function fail(message) { throw new Error(message); }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  function addDays(iso, days) {
    var parts = String(iso).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  function weekdayOf(iso) {
    return new Date(String(iso) + 'T12:00:00Z').getUTCDay();
  }

  function mondayOf(iso) {
    var day = weekdayOf(iso);
    return addDays(iso, day === 0 ? -6 : 1 - day);
  }

  function minutes(hhmm) {
    var bits = String(hhmm || '0:00').split(':');
    return Number(bits[0]) * 60 + Number(bits[1] || 0);
  }

  function fromMinutes(total) {
    var h = Math.floor(total / 60);
    var m = total % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
  }

  function weekOfMonth(iso) {
    return Math.floor((Number(String(iso).slice(8, 10)) - 1) / 7) + 1;
  }

  function daysBetween(from, to) {
    var a = Date.parse(from + 'T00:00:00Z');
    var b = Date.parse(to + 'T00:00:00Z');
    return Math.round((b - a) / 86400000);
  }

  function openHours(locationId, iso) {
    var day = weekdayOf(iso);
    if (day === 0) return null;
    if (day >= 1 && day <= 4) return { start: '14:00', end: '20:30' };
    if (day === 5) return locationId === 'waunakee' ? { start: '15:00', end: '19:30' } : null;
    if (day === 6) return locationId === 'deforest' ? null : { start: '09:00', end: '13:00' };
    return null;
  }

  function fitsHours(locationId, iso, startLocal, durationMin) {
    var window = openHours(locationId, iso);
    if (!window) return false;
    var start = minutes(startLocal);
    var end = start + Number(durationMin);
    return start >= minutes(window.start) && end <= minutes(window.end);
  }

  function cleanText(value, label, max) {
    var text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (/tel:/i.test(text) || /sms:/i.test(text)) fail(label + ' cannot include a phone link.');
    if (text.length > max) fail(label + ' is too long.');
    return text;
  }

  function brandProgram(code) {
    return code === 'goninja' ? 'Go Ninja' : 'Taekwondo';
  }

  function tierPlans(tier, legacyIncludesAdp) {
    if (tier === 'adp') return ['adp'].concat(legacyIncludesAdp ? ['legacy'] : []);
    if (tier === 'legacy') return ['legacy'];
    return [];
  }

  function tierLabel(tier) {
    if (tier === 'adp') {
      return LEGACY_INCLUDES_ADP ? 'Athlete Development · ADP and Legacy' : 'Athlete Development';
    }
    if (tier === 'legacy') return 'Legacy membership';
    if (tier === 'standard') return 'Standard · any active Taekwondo membership';
    return '';
  }

  function planName(id) {
    var hit = PLANS.filter(function (row) { return row[0] === id; })[0];
    return hit ? hit[1] : id;
  }

  function gateText(series) {
    if (series.gateLabel) return series.gateLabel;
    if (series.access === 'plan') return series.planIds.map(planName).join(' or ') || 'Selected plans';
    if (series.access === 'both') return 'Plan and program';
    var names = (series.programs || []).map(function (code) {
      var hit = PROGRAMS.filter(function (row) { return row[0] === code; })[0];
      return hit ? hit[1] : code;
    });
    return names.join(', ') || 'Any membership';
  }

  function series(partial) {
    var row = {
      id: partial.id,
      originId: partial.originId || partial.id,
      locationId: partial.locationId,
      title: partial.title,
      program: partial.program || brandProgram(partial.programCode),
      programCode: partial.programCode,
      programs: partial.programs || [partial.programCode],
      planIds: partial.planIds || [],
      access: partial.access || 'program',
      gateLabel: partial.gateLabel || '',
      weekdays: partial.weekdays,
      weekOfMonth: partial.weekOfMonth || null,
      startLocal: partial.startLocal,
      durationMin: partial.durationMin,
      startsOn: partial.startsOn || '2026-01-05',
      endsOn: partial.endsOn || null,
      room: partial.room || 'Mat',
      instructors: partial.instructors || [LEADS[partial.locationId] || 'Alex Sample'],
      capacity: partial.capacity,
      waitlistSize: partial.waitlistSize == null ? 4 : partial.waitlistSize,
      ageMin: partial.ageMin == null ? null : partial.ageMin,
      ageMax: partial.ageMax == null ? null : partial.ageMax,
      rankRange: partial.rankRange || '',
      creditWeight: partial.creditWeight == null ? 1 : partial.creditWeight,
      creditProgram: partial.creditProgram === undefined ? partial.programCode : partial.creditProgram,
      feeMode: partial.feeMode || 'free',
      priceCents: partial.priceCents || 0,
      dropInCents: partial.dropInCents == null ? null : partial.dropInCents,
      bookOpenHours: partial.bookOpenHours == null ? 168 : partial.bookOpenHours,
      bookCloseMin: partial.bookCloseMin == null ? 0 : partial.bookCloseMin,
      cancelCutoffMin: partial.cancelCutoffMin == null ? 120 : partial.cancelCutoffMin,
      kind: partial.kind || 'class',
      belts: partial.belts || 'color',
      seedBooked: partial.seedBooked || 0,
      visibility: partial.visibility || 'members',
      tier: partial.tier || null,
      active: partial.active !== false,
    };
    if (!row.gateLabel && row.tier) row.gateLabel = tierLabel(row.tier);
    row.gateLabel = row.gateLabel || gateText(row);
    return row;
  }

  function lvlupDaily(locationId, spec) {
    if (spec.skip && spec.skip.indexOf(locationId) >= 0) return null;
    return series({
      id: locationId + '-' + spec.id,
      locationId: locationId,
      title: spec.title,
      programCode: spec.programCode,
      programs: spec.programs || [spec.programCode],
      planIds: spec.planIds || [],
      access: spec.access || 'program',
      gateLabel: spec.gateLabel || '',
      weekdays: spec.weekdays || [1, 2, 3, 4, 5],
      weekOfMonth: spec.weekOfMonth || null,
      startLocal: spec.start,
      durationMin: spec.dur,
      room: spec.room || 'Mat',
      capacity: spec.capacity,
      waitlistSize: spec.waitlistSize == null ? 4 : spec.waitlistSize,
      ageMin: spec.ageMin,
      ageMax: spec.ageMax,
      rankRange: spec.rankRange || '',
      creditWeight: spec.credit,
      creditProgram: spec.creditProgram,
      feeMode: spec.feeMode || 'free',
      priceCents: spec.priceCents || 0,
      dropInCents: spec.dropInCents == null ? 2500 : spec.dropInCents,
      kind: spec.kind || 'class',
      belts: spec.belts || 'color',
      seedBooked: spec.booked || 0,
      visibility: spec.visibility || 'members',
      tier: spec.tier || 'standard',
      instructors: [LEADS[locationId]],
    });
  }

  var LVLUP_DAILY = [
    { id: 'mini', title: 'Mini Tigers', programCode: 'mini_tiger', start: '14:00', dur: 45, capacity: 12, booked: 8, ageMin: 3, ageMax: 4, credit: 1, skip: ['deforest'], room: 'Mat A' },
    { id: 'tigers', title: 'Tigers', programCode: 'tiger', start: '15:00', dur: 45, capacity: 16, booked: 12, ageMin: 5, ageMax: 7, credit: 1, room: 'Mat A' },
    { id: 'beginners', title: 'Beginners', programCode: 'songahm', start: '16:00', dur: 50, capacity: 20, booked: 14, ageMin: 8, ageMax: 12, credit: 1, rankRange: 'White through green', room: 'Mat B' },
    { id: 'intermediate', title: 'Intermediate', programCode: 'songahm', start: '16:30', dur: 45, capacity: 18, booked: 11, ageMin: 8, ageMax: 17, credit: 1, room: 'Mat B' },
    { id: 'adult', title: 'Adult', programCode: 'songahm', start: '17:00', dur: 60, capacity: 14, booked: 7, ageMin: 18, ageMax: null, credit: 1, room: 'Mat A' },
    { id: 'forms', title: 'Forms', programCode: 'songahm', start: '18:30', dur: 60, capacity: 16, booked: 9, ageMin: 8, ageMax: null, credit: 1, room: 'Mat B' },
    { id: 'adp', title: 'Athlete Development', programCode: 'songahm', tier: 'adp', start: '19:15', dur: 60, capacity: 12, booked: 5, ageMin: null, ageMax: null, credit: 1, creditProgram: 'songahm', room: 'Mat A', weekdays: [1, 2, 3, 4] },
    { id: 'legacy', title: 'Legacy', programCode: 'songahm', tier: 'legacy', start: '19:15', dur: 60, capacity: 12, booked: 4, ageMin: null, ageMax: null, credit: 1, creditProgram: 'songahm', room: 'Mat B', weekdays: [1, 2, 3, 4] },
  ];

  var LVLUP_SAT = [
    { id: 'sat-mini', title: 'Mini Tigers', programCode: 'mini_tiger', start: '09:00', dur: 45, capacity: 12, booked: 8, ageMin: 3, ageMax: 4, credit: 1, skip: ['deforest'], weekdays: [6], room: 'Mat A' },
    { id: 'sat-tigers', title: 'Tigers', programCode: 'tiger', start: '10:00', dur: 50, capacity: 16, booked: 11, ageMin: 5, ageMax: 7, credit: 1, weekdays: [6], room: 'Mat A' },
    { id: 'sat-beginners', title: 'Beginners', programCode: 'songahm', start: '11:00', dur: 55, capacity: 20, booked: 13, ageMin: 8, ageMax: 12, credit: 1, weekdays: [6], room: 'Mat B' },
    { id: 'sat-double', title: 'Double session', programCode: 'songahm', start: '12:00', dur: 60, capacity: 16, booked: 6, ageMin: 8, ageMax: null, credit: 2, weekdays: [6], gateLabel: 'Standard · 2 rank credits', room: 'Mat B' },
  ];

  var NINJA_DAILY = [
    { id: 'little', title: 'Little Ninjas', start: '14:00', dur: 45, capacity: 12, booked: 8 },
    { id: 'junior', title: 'Junior Ninjas', start: '15:00', dur: 50, capacity: 14, booked: 10 },
    { id: 'obstacle', title: 'Obstacle Ninjas', start: '16:00', dur: 55, capacity: 12, booked: 7 },
    { id: 'training', title: 'Ninja training', start: '17:00', dur: 60, capacity: 16, booked: 11 },
    { id: 'open', title: 'Open mat', start: '18:15', dur: 60, capacity: 18, booked: 6, credit: 0.5 },
    { id: 'advanced', title: 'Advanced ninjas', start: '19:15', dur: 60, capacity: 12, booked: 5 },
  ];

  var NINJA_SAT = [
    { id: 'sat-little', title: 'Little Ninjas', start: '09:00', dur: 45, capacity: 12, booked: 7 },
    { id: 'sat-junior', title: 'Junior Ninjas', start: '10:00', dur: 50, capacity: 14, booked: 9 },
    { id: 'sat-obstacle', title: 'Obstacle Ninjas', start: '11:00', dur: 55, capacity: 12, booked: 6 },
    { id: 'sat-open', title: 'Open gym', start: '12:00', dur: 50, capacity: 16, booked: 4, credit: 0.5 },
  ];

  function sampleSeries() {
    var rows = [];
    function push(row) { if (row) rows.push(row); }
    LVLUP.forEach(function (locationId) {
      LVLUP_DAILY.forEach(function (spec) { push(lvlupDaily(locationId, spec)); });
      LVLUP_SAT.forEach(function (spec) { push(lvlupDaily(locationId, spec)); });
      push(lvlupDaily(locationId, {
        id: 'private', title: 'Private lesson', programCode: 'songahm', start: '20:00', dur: 30,
        capacity: 1, booked: 0, ageMin: null, ageMax: null, credit: 1, weekdays: [3],
        feeMode: 'charge_everyone', priceCents: 4000, dropInCents: 4000, kind: 'private',
        visibility: 'staff', gateLabel: 'Staff books this private', room: 'Private room', waitlistSize: 0,
      }));
      push(lvlupDaily(locationId, {
        id: 'test-ranks', title: 'All ranks belt test', programCode: 'songahm', start: '09:00', dur: 90,
        capacity: 40, booked: 12, ageMin: 8, ageMax: null, credit: 0, weekdays: [6], weekOfMonth: 1,
        kind: 'belt_test', feeMode: 'free', dropInCents: null, gateLabel: 'All ranks except Tigers · included with tuition', room: 'Mat',
      }));
      push(lvlupDaily(locationId, {
        id: 'test-tigers', title: 'Tigers belt test', programCode: 'tiger', start: '10:30', dur: 60,
        capacity: 24, booked: 8, ageMin: 5, ageMax: 7, credit: 0, weekdays: [6], weekOfMonth: 1,
        kind: 'belt_test', feeMode: 'free', dropInCents: null, gateLabel: 'Tigers · included with tuition', room: 'Mat',
      }));
    });
    push(series({
      id: 'waunakee-fitboxing',
      locationId: 'waunakee',
      title: 'Fitboxing',
      programCode: 'fitboxing',
      programs: ['fitboxing'],
      planIds: ['fitboxing', 'fitboxing-2x'],
      access: 'plan',
      gateLabel: 'Fitboxing plan only',
      weekdays: [1, 2, 3, 4, 5],
      startLocal: '18:30',
      durationMin: 60,
      room: 'Bags',
      capacity: 12,
      ageMin: null,
      ageMax: null,
      creditWeight: 0,
      creditProgram: null,
      dropInCents: 2000,
      seedBooked: 6,
      instructors: ['Alex Sample'],
    }));
    push(series({
      id: 'waunakee-competition',
      locationId: 'waunakee',
      title: 'Competition team',
      programCode: 'competition',
      programs: ['competition'],
      planIds: ['competition'],
      access: 'either',
      gateLabel: 'Competition team',
      weekdays: [2, 4],
      startLocal: '19:15',
      durationMin: 60,
      room: 'Mat B',
      capacity: 16,
      creditWeight: 1,
      creditProgram: 'songahm',
      seedBooked: 8,
      instructors: ['Alex Sample'],
    }));
    push(series({
      id: 'waunakee-seminar',
      locationId: 'waunakee',
      title: 'Seminar',
      programCode: 'songahm',
      programs: ['songahm'],
      access: 'program',
      gateLabel: 'Seminar · 0 rank credits',
      weekdays: [6],
      weekOfMonth: 3,
      startLocal: '11:00',
      durationMin: 60,
      room: 'Mat',
      capacity: 30,
      ageMin: 8,
      creditWeight: 0,
      creditProgram: null,
      kind: 'seminar',
      seedBooked: 4,
      instructors: ['Sam Preview'],
    }));
    NINJA.forEach(function (locationId) {
      NINJA_DAILY.forEach(function (spec) {
        push(series({
          id: locationId + '-' + spec.id,
          locationId: locationId,
          title: spec.title,
          programCode: 'goninja',
          programs: ['goninja'],
          access: 'program',
          weekdays: [1, 2, 3, 4, 5],
          startLocal: spec.start,
          durationMin: spec.dur,
          capacity: spec.capacity,
          creditWeight: spec.credit == null ? 1 : spec.credit,
          seedBooked: locationId === 'goninjaV' && spec.id === 'little' ? spec.capacity : spec.booked,
          instructors: [LEADS[locationId]],
          room: 'Ninja floor',
        }));
      });
      NINJA_SAT.forEach(function (spec) {
        push(series({
          id: locationId + '-' + spec.id,
          locationId: locationId,
          title: spec.title,
          programCode: 'goninja',
          programs: ['goninja'],
          access: 'program',
          weekdays: [6],
          startLocal: spec.start,
          durationMin: spec.dur,
          capacity: spec.capacity,
          creditWeight: spec.credit == null ? 1 : spec.credit,
          seedBooked: spec.booked,
          instructors: [LEADS[locationId]],
          room: 'Ninja floor',
        }));
      });
    });
    LVLUP.forEach(function (locationId) {
      if (locationId === 'waunakee') {
        var tigers = rows.filter(function (row) { return row.id === 'waunakee-tigers'; })[0];
        if (tigers) tigers.seedBooked = tigers.capacity;
      }
      if (locationId === 'verona') {
        var legacyClass = rows.filter(function (row) { return row.id === 'verona-legacy'; })[0];
        if (legacyClass) legacyClass.seedBooked = legacyClass.capacity;
      }
    });
    return rows;
  }

  function occursOn(row, iso) {
    if (!row || row.active === false) return false;
    if (row.startsOn && iso < row.startsOn) return false;
    if (row.endsOn && iso > row.endsOn) return false;
    if ((row.weekdays || []).indexOf(weekdayOf(iso)) < 0) return false;
    if (row.weekOfMonth && weekOfMonth(iso) !== Number(row.weekOfMonth)) return false;
    return fitsHours(row.locationId, iso, row.startLocal, row.durationMin);
  }

  function occurrenceFrom(row, iso) {
    var origin = row.originId || row.id;
    return {
      id: origin + ':' + iso,
      seriesId: row.id,
      originId: origin,
      locationId: row.locationId,
      title: row.title,
      program: row.program,
      programCode: row.programCode,
      programs: row.programs.slice(),
      planIds: row.planIds.slice(),
      access: row.access,
      gateLabel: row.gateLabel,
      date: iso,
      startLocal: row.startLocal,
      endLocal: fromMinutes(minutes(row.startLocal) + Number(row.durationMin)),
      durationMin: row.durationMin,
      room: row.room,
      instructors: row.instructors.slice(),
      substitute: null,
      capacity: row.capacity,
      waitlistSize: row.waitlistSize,
      ageMin: row.ageMin,
      ageMax: row.ageMax,
      rankRange: row.rankRange,
      creditWeight: row.creditWeight,
      creditProgram: row.creditProgram,
      feeMode: row.feeMode,
      priceCents: row.priceCents,
      dropInCents: row.dropInCents,
      bookOpenHours: row.bookOpenHours,
      bookCloseMin: row.bookCloseMin,
      cancelCutoffMin: row.cancelCutoffMin,
      kind: row.kind,
      belts: row.belts,
      seedBooked: row.seedBooked,
      visibility: row.visibility,
      tier: row.tier || null,
      status: 'scheduled',
      bookingsPolicy: null,
      detached: false,
    };
  }

  function overlay(occ, patch) {
    var next = clone(occ);
    PATCH_KEYS.forEach(function (key) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined) next[key] = patch[key];
    });
    if (patch && patch.substitute) {
      next.substitute = patch.substitute;
      next.instructors = [patch.substitute];
    }
    next.endLocal = fromMinutes(minutes(next.startLocal) + Number(next.durationMin));
    next.detached = true;
    next.id = next.originId + ':' + next.date;
    return next;
  }

  function closureFor(occ, closures) {
    var hits = (closures || []).filter(function (row) {
      if (row.date !== occ.date) return false;
      if (row.locationId && row.locationId !== occ.locationId) return false;
      if (row.originId && row.originId !== occ.originId) return false;
      return true;
    });
    return hits.length ? hits[hits.length - 1] : null;
  }

  function generate(seriesList, oneOffs, closures, from, through) {
    var out = [];
    var cursor = from;
    while (cursor <= through) {
      (seriesList || []).forEach(function (row) {
        if (!occursOn(row, cursor)) return;
        var occ = occurrenceFrom(row, cursor);
        var edits = (oneOffs || []).filter(function (edit) {
          return edit.originId === occ.originId && edit.date === cursor;
        });
        if (edits.length) occ = overlay(occ, edits[edits.length - 1].patch || {});
        var closed = closureFor(occ, closures);
        if (closed) {
          occ.status = 'cancelled';
          occ.bookingsPolicy = closed.bookings === 'cancel' ? 'cancel' : 'keep';
          occ.cancelReason = closed.reason || '';
        }
        out.push(occ);
      });
      cursor = addDays(cursor, 1);
    }
    return out;
  }

  function mergeSeries(row, patch) {
    var next = clone(row);
    PATCH_KEYS.forEach(function (key) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined) next[key] = patch[key];
    });
    return next;
  }

  function applyFuture(seriesList, edit) {
    var out = [];
    (seriesList || []).forEach(function (row) {
      var origin = row.originId || row.id;
      if (origin !== edit.originId) {
        out.push(row);
        return;
      }
      if (row.endsOn && row.endsOn < edit.date) {
        out.push(row);
        return;
      }
      if (row.startsOn && edit.date <= row.startsOn) {
        out.push(mergeSeries(row, edit.patch || {}));
        return;
      }
      var prev = clone(row);
      prev.endsOn = addDays(edit.date, -1);
      var next = mergeSeries(row, edit.patch || {});
      next.id = origin + '@' + edit.date;
      next.originId = origin;
      next.startsOn = edit.date;
      if (!(prev.startsOn && prev.endsOn && prev.endsOn < prev.startsOn)) out.push(prev);
      out.push(next);
    });
    return out;
  }

  function emptyState() {
    return { oneOffs: [], closures: [], seriesPatches: [], customSeries: [], checkins: [], liveSeries: null };
  }

  function ensureState(state) {
    var bag = state || emptyState();
    bag.oneOffs = bag.oneOffs || [];
    bag.closures = bag.closures || [];
    bag.seriesPatches = bag.seriesPatches || [];
    bag.customSeries = bag.customSeries || [];
    bag.checkins = bag.checkins || [];
    if (bag.liveSeries === undefined) bag.liveSeries = null;
    return bag;
  }

  function materializeSeries(state) {
    var bag = ensureState(state);
    // In live mode the builder shows real templates loaded from the backend
    // (bag.liveSeries). Until that load runs, or in the sandbox, it shows the
    // sample series. customSeries holds unsaved sandbox drafts and is additive.
    var base = bag.liveSeries ? bag.liveSeries.slice() : sampleSeries();
    var rows = base.concat(bag.customSeries || []);
    var patches = bag.seriesPatches.slice().sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date));
    });
    patches.forEach(function (edit) { rows = applyFuture(rows, edit); });
    return rows.filter(function (row) { return row.active !== false; });
  }

  function currentState() {
    return ensureState(root.CrmScheduler && root.CrmScheduler._state);
  }

  function weekClasses(monday) {
    var bag = currentState();
    var sessions = generate(materializeSeries(bag), bag.oneOffs, bag.closures, monday, addDays(monday, 6));
    return sessions.map(toPreview);
  }

  function toPreview(occ) {
    var lead = occ.substitute || (occ.instructors && occ.instructors[0]) || 'Alex Sample';
    return {
      id: occ.id,
      originId: occ.originId,
      seriesId: occ.seriesId,
      date: occ.date,
      time: occ.startLocal,
      dur: occ.durationMin,
      title: occ.title,
      program: occ.program,
      programCode: occ.programCode,
      programs: occ.programs,
      planIds: occ.planIds,
      access: occ.access,
      gateLabel: occ.gateLabel,
      belts: occ.belts,
      locationId: occ.locationId,
      capacity: occ.capacity,
      booked: occ.seedBooked,
      status: occ.status || 'scheduled',
      cancelReason: occ.cancelReason || '',
      instructor: lead,
      instructors: occ.instructors,
      substitute: occ.substitute,
      waitlistSize: occ.waitlistSize,
      waitlist: occ.waitlistSize,
      creditWeight: occ.creditWeight,
      creditProgram: occ.creditProgram,
      ageMin: occ.ageMin,
      ageMax: occ.ageMax,
      feeMode: occ.feeMode,
      priceCents: occ.priceCents,
      dropInCents: occ.dropInCents,
      bookOpenHours: occ.bookOpenHours,
      bookCloseMin: occ.bookCloseMin,
      cancelCutoffMin: occ.cancelCutoffMin,
      kind: occ.kind,
      room: occ.room,
      rankRange: occ.rankRange,
      status: occ.status,
      bookingsPolicy: occ.bookingsPolicy,
      detached: occ.detached,
      visibility: occ.visibility,
      tier: occ.tier || null,
      endLocal: occ.endLocal,
    };
  }

  function sessionsOn(date, state) {
    var bag = ensureState(state || currentState());
    return generate(materializeSeries(bag), bag.oneOffs, bag.closures, date, date).map(toPreview);
  }

  function dayClosed(locationId, iso, state) {
    var bag = ensureState(state || currentState());
    return bag.closures.some(function (row) {
      return row.date === iso && !row.originId && (!row.locationId || row.locationId === locationId);
    });
  }

  function memberPrograms(person) {
    if (!person) return [];
    if (person.programCodes && person.programCodes.length) return person.programCodes.slice();
    if (person.programCode) return [person.programCode];
    if (person.program === 'Go Ninja') return ['goninja'];
    if (person.program === 'Taekwondo') return ['songahm'];
    return [];
  }

  function isTrial(person) {
    if (!person) return false;
    return person.kind === 'trial' || person.role === 'lead' || person.status === 'lead' || person.tag === 'Trial';
  }

  function ageOk(person, row) {
    if (person.age == null || person.age === '') return true;
    var age = Number(person.age);
    if (row.ageMin != null && age < Number(row.ageMin)) return false;
    if (row.ageMax != null && age > Number(row.ageMax)) return false;
    return true;
  }

  function activeTaekwondo(person) {
  if (!person || person.role === 'parent' || isTrial(person)) return false;
  if (person.status && person.status !== 'active') return false;
  var programs = memberPrograms(person);
  if (programs.some(function (code) { return TAEKWONDO_PROGRAMS.indexOf(code) >= 0; })) return true;
  return TAEKWONDO_PLANS.indexOf(person.planId || '') >= 0;
}

function tierAllows(person, tier, legacyIncludesAdp) {
  if (!tier) return null;
  if (tier === 'standard') return activeTaekwondo(person);
  var plans = tierPlans(tier, legacyIncludesAdp);
  return activeTaekwondo(person) && plans.indexOf(person.planId || '') >= 0;
}

function accessOk(person, row) {
  if (row.tier) return tierAllows(person, row.tier, LEGACY_INCLUDES_ADP) === true;
  var plan = person.planId || '';
  // Category booking matrix: a class in a known program admits exactly the plans allowed for
  // that category (mini→mini, tigers→tigers, Standard/ADP/Legacy→taekwondo, ADP/Legacy→athlete
  // development, Legacy→legacy, Fitboxing/ADP/Legacy→fitboxing). An explicit per-class planIds
  // (staff override) wins. Enforced only when the member has a known plan, so a member with no
  // plan on file falls back to the program gate below rather than being blocked from everything.
  var allowed = CLASS_ELIGIBLE_PLANS[classProgramOf(row)];
  if (allowed && plan) {
    var list = (row.planIds && row.planIds.length) ? row.planIds : allowed;
    return list.indexOf(plan) >= 0;
  }
  var programs = memberPrograms(person);
  var programOk = (row.programs || []).some(function (code) { return programs.indexOf(code) >= 0; });
  var planOk = (row.planIds || []).indexOf(plan) >= 0;
  var access = row.access || 'either';
  if (access === 'plan') return planOk;
  if (access === 'both') return programOk && planOk;
  if (access === 'program') return programOk || (!(row.programs || []).length && !(row.planIds || []).length);
  if (!(row.programs || []).length && !(row.planIds || []).length) return true;
  return programOk || planOk;
}

  function eligible(person, row) {
    if (!person || person.role === 'parent') return false;
    if (!ageOk(person, row)) return false;
    return accessOk(person, row);
  }

  function memberCanSee(person, row) {
    if (!person || person.role === 'parent') return false;
    if (!row || row.status === 'cancelled') return false;
    if (row.visibility === 'staff') return false;
    if (isTrial(person) && row.access === 'plan') return false;
    return eligible(person, row);
  }

  function consumesLimit(row) {
    return row && row.kind !== 'belt_test' && row.kind !== 'seminar';
  }

  function limitStatus(input) {
    var limits = (input.limits || PLAN_LIMITS).filter(function (row) { return row.planId === input.planId; });
    if (!limits.length) return { ok: true, used: 0, max: null, period: null };
    var rule = limits[0];
    var start = rule.period === 'week' ? mondayOf(input.classDate) : String(input.classDate).slice(0, 8) + '01';
    var end = rule.period === 'week' ? addDays(start, 6) : String(input.classDate).slice(0, 8) + '31';
    var used = (input.bookings || []).filter(function (row) {
      if (!row || row.counts === false) return false;
      if (row.status !== 'booked' && row.status !== 'late_cancel' && row.status !== 'no_show') return false;
      return row.date >= start && row.date <= end;
    }).length;
    return { ok: used < rule.max, used: used, max: rule.max, period: rule.period };
  }

  function projectBookings(bookings, byId, personId) {
    return (bookings || []).filter(function (row) { return row.personId === personId; }).map(function (row) {
      var cls = byId[row.classId];
      return {
        date: cls ? cls.date : (row.date || ''),
        status: row.status,
        counts: cls ? consumesLimit(cls) : row.counts !== false,
        classId: row.classId,
      };
    }).filter(function (row) { return row.date; });
  }

  function priceFor(person, row, allowed) {
    if (row.feeMode === 'charge_everyone') return Number(row.priceCents) || 0;
    if (!allowed) return row.dropInCents == null ? (Number(row.priceCents) || 0) : Number(row.dropInCents);
    return 0;
  }

  function windowState(input) {
    var start = new Date(input.sessionDate + 'T' + input.startLocal + ':00');
    var now = new Date(input.now);
    var open = new Date(start.getTime() - Number(input.openHours || 0) * 3600000);
    var close = new Date(start.getTime() - Number(input.closeMin || 0) * 60000);
    if (now < open) return { bookable: false, reason: 'too_early' };
    if (now > close) return { bookable: false, reason: 'closed' };
    return { bookable: true, reason: 'ok' };
  }

  function cancelTiming(input) {
    var start = new Date(input.sessionDate + 'T' + input.startLocal + ':00');
    var now = new Date(input.now);
    var cutoff = new Date(start.getTime() - Number(input.cutoffMin || 0) * 60000);
    return { timing: now <= cutoff ? 'on_time' : 'late' };
  }

  function evaluateBooking(input) {
    var person = input.person;
    var session = input.session;
    var sessions = input.sessions || [session];
    var byId = {};
    sessions.forEach(function (row) { if (row && row.id) byId[row.id] = row; });
    var allowed = eligible(person, session);
    if (input.staff && input.staff.override) {
      var reason = cleanText(input.staff.reason, 'Reason', 200);
      if (reason.length < 3) return { ok: false, code: 'override_reason', message: 'Add a short reason for the override.' };
      return {
        ok: true,
        code: 'override',
        message: 'Staff override saved.',
        priceCents: priceFor(person, session, allowed),
        countsTowardRank: false,
        overrideReason: reason,
      };
    }
    if (!memberCanSee(person, session)) {
      return { ok: false, code: 'gated', message: 'This membership cannot book that class.' };
    }
    var window = windowState({
      now: input.now,
      sessionDate: session.date,
      startLocal: session.time || session.startLocal,
      openHours: session.bookOpenHours,
      closeMin: session.bookCloseMin,
    });
    if (!window.bookable) {
      return {
        ok: false,
        code: window.reason,
        message: window.reason === 'too_early' ? 'Booking is not open yet.' : 'Booking is closed for this class.',
      };
    }
    var projected = projectBookings(input.bookings, byId, person.id);
    var already = projected.some(function (row) {
      return row.classId === session.id && row.status === 'booked';
    });
    var limit = limitStatus({
      planId: person.planId,
      limits: input.limits || PLAN_LIMITS,
      bookings: projected.filter(function (row) { return row.classId !== session.id; }),
      classDate: session.date,
    });
    if (!already && consumesLimit(session) && !limit.ok) {
      var noun = limit.max === 1 ? 'class' : 'classes';
      return {
        ok: false,
        code: 'limit',
        message: 'This plan allows ' + limit.max + ' ' + noun + ' per ' + limit.period + '.',
        limit: limit,
      };
    }
    if (!already && !input.waitlist && Number(session.capacity) > 0) {
      var extra = (input.bookings || []).filter(function (row) {
        return row.classId === session.id && row.status === 'booked';
      }).length;
      if (Number(session.booked || 0) + extra >= Number(session.capacity)) {
        return { ok: false, code: 'full', message: 'This class is full.', limit: limit };
      }
    }
    return {
      ok: true,
      code: already ? 'already' : 'ok',
      message: already ? 'Already booked.' : 'Booked.',
      priceCents: priceFor(person, session, true),
      countsTowardRank: !isTrial(person) && Number(session.creditWeight) > 0,
      limit: limit,
    };
  }

  function rankRule(program, rankId) {
    return RANK_RULES.filter(function (row) {
      return row.program === program && row.rankId === rankId;
    })[0] || null;
  }

  function rankCredits(visits, targetProgram) {
    var total = 0;
    (visits || []).forEach(function (row) {
      if (!row || row.status !== 'present') return;
      if (row.trial) return;
      if (!row.membershipStartedOn || row.date < row.membershipStartedOn) return;
      var weight = Number(row.weight);
      if (!Number.isFinite(weight) || weight <= 0) return;
      if (row.creditProgram) {
        if (row.creditProgram !== targetProgram) return;
      } else if (row.program !== targetProgram) return;
      total += weight;
    });
    return Math.round(total * 100) / 100;
  }

  function rankProgress(input) {
    var credits = Math.round(Number(input.credits) * 100) / 100;
    var minCredits = Number(input.minCredits);
    var days = Math.max(0, daysBetween(input.lastPromotionOn, input.asOf));
    var minDays = Number(input.minDays);
    var creditsShort = Math.max(0, Math.round((minCredits - credits) * 100) / 100);
    var daysShort = Math.max(0, minDays - days);
    var creditPct = minCredits <= 0 ? 100 : Math.max(0, Math.min(100, Math.round((credits / minCredits) * 100)));
    var dayPct = minDays <= 0 ? 100 : Math.max(0, Math.min(100, Math.round((days / minDays) * 100)));
    return {
      ready: creditsShort === 0 && daysShort === 0,
      credits: credits,
      minCredits: minCredits,
      creditPct: creditPct,
      days: days,
      minDays: minDays,
      dayPct: dayPct,
      creditsShort: creditsShort,
      daysShort: daysShort,
    };
  }

  function canonicalForProgress(person, known) {
    var events = root.CrmRankEvents;
    if (!events || !events.effectiveProgressSince) return null;
    if (person && person.canonicalId) return person.canonicalId;
    var program = (person && person.programCode) || (known && known.program) || '';
    if (!program && person && person.program === 'Go Ninja') program = 'goninja';
    if (!program || program === 'goninja' || program === 'legacy' || program === 'ata_instructor') return null;
    if (events.canonicalForPerson) {
      var mapped = events.canonicalForPerson({
        programCode: program,
        rankKey: (person && person.rankKey) || '',
        rankId: (person && person.rankId) || (known && known.rankId) || '',
        belt: (person && person.belt) || '',
      });
      if (mapped) return mapped;
    }
    var rankId = (person && person.rankId) || (known && known.rankId) || '';
    if (program !== 'songahm' && program !== 'mini_tiger' && program !== 'tiger') return null;
    var table = {
      yellow: 'songahm.yellow',
      green: 'songahm.green_recommended',
      black: 'songahm.bb1',
      red_black: 'songahm.red_black',
      white: program === 'mini_tiger' ? 'mini_tiger.white' : (program === 'tiger' ? 'tiger.white' : 'songahm.white'),
    };
    return table[rankId] || null;
  }

  /** Monday the color-belt attendance counter restarts, when a confirmed cycle has begun. */
  function cycleAttendanceReset(person, asOf, known) {
    var events = root.CrmRankEvents;
    if (!events || !events.effectiveProgressSince) return null;
    var canonical = canonicalForProgress(person, known);
    if (!canonical) return null;
    var rankSince = person && person.progressSince ? person.progressSince : null;
    var boundary = events.effectiveProgressSince({
      canonicalId: canonical,
      asOf: asOf,
      rankEventSince: rankSince,
    });
    if (!boundary || !boundary.cycleApplied || !boundary.since) return null;
    if (rankSince && rankSince >= boundary.since) return null;
    return boundary.since;
  }

  function progressFor(person, asOf) {
    var known = person && PROFILES[person.id];
    var reset = !!(person && person.progressSince);
    var cycleOn = cycleAttendanceReset(person, asOf, known);
    var program = known ? known.program : ((person && person.programCode) || (person && person.program === 'Go Ninja' ? 'goninja' : 'songahm'));
    var rankId = known ? known.rankId : ((person && person.rankId) || 'white');
    var rule = rankRule(program, rankId) || { program: program, rankId: rankId, minCredits: Number(person && person.classesNeed) || 24, minDays: 90 };
    var started = known ? known.started : (person && person.membershipStartedOn) || null;
    var promoted = reset ? person.progressSince : (known ? known.promoted : ((person && person.lastPromotionOn) || asOf));
    var trial = reset ? false : (known ? known.trial : isTrial(person));
    var wanted = reset ? (Number(person.classesSinceReset) || 0) : (known ? known.credits : Number(person && person.classes) || 0);
    if (cycleOn) wanted = (person && person.progressSince === cycleOn) ? (Number(person.classesSinceReset) || 0) : 0;
    var visits = [];
    if (trial) {
      visits.push({ date: asOf, weight: 1, program: program, creditProgram: program, trial: true, membershipStartedOn: started, status: 'present' });
    }
    if (started && !trial) {
      visits.push({ date: addDays(started, -3), weight: 1, program: program, creditProgram: program, trial: false, membershipStartedOn: started, status: 'present' });
      var i;
      for (i = 0; i < wanted; i++) {
        visits.push({ date: addDays(started, 7 + i), weight: 1, program: program, creditProgram: program, trial: false, membershipStartedOn: started, status: 'present' });
      }
    }
    var credits = rankCredits(visits, program);
    var progress = rankProgress({
      credits: credits,
      minCredits: rule.minCredits,
      lastPromotionOn: promoted || asOf,
      minDays: rule.minDays,
      asOf: asOf,
    });
    progress.program = program;
    progress.rankId = rankId;
    progress.belt = person && person.belt ? person.belt : rankId;
    progress.cycleResetOn = cycleOn;
    return progress;
  }

  function readyPeople(people, asOf) {
    return (people || []).filter(function (person) {
      if (!person || person.role === 'parent' || isTrial(person)) return false;
      return progressFor(person, asOf).ready;
    }).map(function (person) {
      return { person: person, progress: progressFor(person, asOf) };
    });
  }

  function promoteWaitlist(rows) {
    var wait = (rows || []).filter(function (row) { return row.status === 'waitlist'; }).slice().sort(function (a, b) {
      var byTime = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      return byTime || String(a.id).localeCompare(String(b.id));
    });
    if (!wait.length) return { promotedId: null, rows: rows || [] };
    var id = wait[0].id;
    return {
      promotedId: id,
      rows: (rows || []).map(function (row) {
        if (row.id !== id) return row;
        var next = clone(row);
        next.status = 'booked';
        next.promoted = true;
        return next;
      }),
    };
  }

  function checkInDecision(input) {
    if (input.already) return { ok: false, reason: 'Already checked in.' };
    if (input.requireBooking && !input.booked) return { ok: false, reason: 'This class needs a booking before check-in.' };
    if (input.source !== 'kiosk' && input.source !== 'roster') return { ok: false, reason: 'Check in from the kiosk or the roster.' };
    return { ok: true, reason: null, source: input.source };
  }

  function closureNeedsPrompt(count) {
    return Number(count) > 0;
  }

  function cleanSeries(input) {
    var title = cleanText(input.title, 'Title', 80);
    if (!title) fail('Add a class name.');
    if (SCHOOLS.indexOf(input.locationId) < 0) fail('Pick a school.');
    var code = String(input.programCode || '');
    if (!PROGRAMS.some(function (row) { return row[0] === code; })) fail('Pick a program.');
    var days = (input.weekdays || []).map(Number).filter(function (day, index, list) {
      return day >= 0 && day <= 6 && list.indexOf(day) === index;
    });
    if (!days.length) fail('Pick at least one day.');
    if (!/^\d{2}:\d{2}$/.test(String(input.startLocal || ''))) fail('Use a start time like 16:00.');
    var duration = Number(input.durationMin);
    if (!Number.isFinite(duration) || duration < 15 || duration > 240) fail('Duration must be between 15 and 240 minutes.');
    var capacity = input.kind === 'private' ? 1 : Number(input.capacity);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 80) fail('Capacity must be a whole number from 1 to 80.');
    var credit = Number(input.creditWeight);
    if (!Number.isFinite(credit) || credit < 0 || credit > 10) fail('Class credits must be from 0 to 10.');
    var access = input.access || 'program';
    if (['program', 'plan', 'either', 'both'].indexOf(access) < 0) fail('Pick who can book.');
    var feeMode = input.feeMode || 'free';
    if (['free', 'charge_everyone', 'members_free'].indexOf(feeMode) < 0) fail('Pick a fee.');
    var startsOn = String(input.startsOn || '');
    var endsOn = input.endsOn ? String(input.endsOn) : null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startsOn)) fail('Pick a start date.');
    if (endsOn && (!/^\d{4}-\d{2}-\d{2}$/.test(endsOn) || endsOn < startsOn)) fail('The end date has to be on or after the start date.');
    var instructors = (input.instructors || []).map(function (name) { return cleanText(name, 'Instructor', 40); }).filter(Boolean);
    if (!instructors.length) instructors = ['Alex Sample'];
    instructors.forEach(function (name) {
      if (name !== 'Alex Sample' && name !== 'Sam Preview') fail('Use a sample instructor.');
    });
    return series({
      id: input.id || ('custom-' + Math.random().toString(36).slice(2, 10)),
      originId: input.originId || input.id,
      locationId: input.locationId,
      title: title,
      programCode: code,
      programs: (input.programs && input.programs.length) ? input.programs.slice() : [code],
      planIds: (input.planIds || []).slice(),
      access: access,
      gateLabel: cleanText(input.gateLabel || '', 'Gate label', 80),
      weekdays: days,
      weekOfMonth: input.weekOfMonth ? Number(input.weekOfMonth) : null,
      startLocal: input.startLocal,
      durationMin: duration,
      startsOn: startsOn,
      endsOn: endsOn,
      room: cleanText(input.room || 'Mat', 'Room', 40) || 'Mat',
      instructors: instructors,
      capacity: capacity,
      waitlistSize: Math.max(0, Number(input.waitlistSize) || 0),
      ageMin: input.ageMin === '' || input.ageMin == null ? null : Number(input.ageMin),
      ageMax: input.ageMax === '' || input.ageMax == null ? null : Number(input.ageMax),
      rankRange: cleanText(input.rankRange || '', 'Rank range', 60),
      creditWeight: credit,
      creditProgram: input.creditProgram ? String(input.creditProgram) : (credit > 0 ? code : null),
      feeMode: feeMode,
      priceCents: Math.max(0, Math.round(Number(input.priceCents) || 0)),
      dropInCents: input.dropInCents === '' || input.dropInCents == null ? null : Math.max(0, Math.round(Number(input.dropInCents))),
      bookOpenHours: Math.max(0, Number(input.bookOpenHours) || 0),
      bookCloseMin: Math.max(0, Number(input.bookCloseMin) || 0),
      cancelCutoffMin: Math.max(0, Number(input.cancelCutoffMin) || 0),
      kind: input.kind || 'class',
      belts: input.belts || 'color',
      seedBooked: 0,
      visibility: input.visibility || 'members',
    });
  }

  function dollars(cents) {
    var n = Math.max(0, Math.round(Number(cents) || 0));
    return '$' + (n / 100).toFixed(2);
  }

  function creditLabel(weight) {
    var n = Number(weight);
    if (!Number.isFinite(n) || n === 0) return '0 rank credits';
    if (n === 1) return '1 rank credit';
    return String(n) + ' rank credits';
  }

  function progressHtml(person, asOf, esc) {
    if (!person || person.role === 'parent') return '';
    var bar = progressFor(person, asOf);
    var creditsLeft = bar.creditsShort > 0 ? (esc(bar.creditsShort) + ' class credit' + (bar.creditsShort == 1 ? '' : 's')) : '';
    var daysLeft = bar.daysShort > 0 ? (esc(bar.daysShort) + ' day' + (bar.daysShort == 1 ? '' : 's')) : '';
    var still = [creditsLeft, daysLeft].filter(Boolean).join(' and ');
    var ready = bar.ready ? '<p class="note">Ready to test. Belt testing is included with tuition.</p>' : '<p class="meta">' + (still ? still + ' still to go.' : 'Almost there.') + '</p>';
    // Avoid the "533 of 90 days" look once the minimum is met.
    var daysLine = bar.days >= bar.minDays ? '<p class="meta">✓ Time-in-rank met (' + esc(bar.minDays) + '-day minimum)</p>' : '<p class="meta">' + esc(bar.days) + ' of ' + esc(bar.minDays) + ' days since the last promotion</p>';
    var creditNote = bar.cycleResetOn
      ? '<p class="meta">Promotion attendance restarted on ' + esc(bar.cycleResetOn) + '. Earlier check-ins stay on the record.</p>'
      : '<p class="meta">Credits start when the membership starts. A trial class does not count.</p>';
    return '<article class="card rank-progress" data-ready="' + (bar.ready ? 'yes' : 'no') + '"><h3>' + esc(bar.belt) + ' belt</h3><p>' + esc(bar.credits) + ' of ' + esc(bar.minCredits) + ' class credits toward the next belt</p><div class="bar" role="progressbar" aria-label="Class credits toward the next belt" aria-valuenow="' + esc(bar.credits) + '" aria-valuemin="0" aria-valuemax="' + esc(bar.minCredits) + '"><span style="width:' + bar.creditPct + '%"></span></div>' + daysLine + ready + creditNote + '</article>';
  }

  function readyHtml(people, asOf, esc, inView) {
    var rows = readyPeople(people, asOf).filter(function (row) {
      return !inView || inView(row.person.school);
    });
    var list = rows.length ? rows.map(function (row) {
      return '<button type="button" class="rowbtn" data-act="open" data-id="' + esc(row.person.id) + '"><span><strong>' + esc(row.person.first + ' ' + row.person.last) + '</strong><span class="meta">' + esc(row.person.belt) + ' belt · ' + esc(row.progress.credits) + ' of ' + esc(row.progress.minCredits) + ' credits</span></span></button>';
    }).join('') : '<p class="quiet">Nobody in this school is ready on the sample credits.</p>';
    return '<section class="card" id="ready-to-test"><h2>Ready to test</h2><p class="meta">Included with tuition. Sample credits from membership start.</p>' + list + '</section>';
  }

  function field(label, inner) {
    return '<label>' + label + inner + '</label>';
  }

  function panelHtml(ctx) {
    var esc = ctx.esc;
    var ui = ctx.ui;
    var open = ui.schedOpen || '';
    var tools = '<div class="chips" aria-label="Schedule manager"><button type="button" class="chip' + (open === 'new' || open === 'edit' ? ' on' : '') + '" data-act="sched-new">New recurring class</button><button type="button" class="chip' + (open === 'exceptions' ? ' on' : '') + '" data-act="sched-exceptions">Cancel classes</button><button type="button" class="chip' + (open === 'copy' ? ' on' : '') + '" data-act="sched-copy">Copy from school</button></div>';
    if (open === 'exceptions') return tools + exceptionsHtml(ctx);
    if (open === 'copy') return tools + copyHtml(ctx);
    if (open === 'new' || open === 'edit') return tools + formHtml(ctx);
    var bag = ensureState(ctx.store.scheduleState);
    var mine = materializeSeries(bag).filter(function (row) {
      return row.locationId === ctx.schoolId && row.id.indexOf('@') < 0;
    });
    var list = mine.slice(0, 8).map(function (row) {
      return '<button type="button" class="rowbtn" data-act="sched-edit-series" data-origin="' + esc(row.originId) + '"><span><strong>' + esc(row.title) + '</strong><span class="meta">' + esc(row.startLocal) + ' · ' + esc(row.gateLabel) + ' · ' + esc(creditLabel(row.creditWeight)) + '</span></span></button>';
    }).join('');
    var count = mine.length;
    var noun = count === 1 ? ' template' : ' templates';
    var source = ctx.live ? ' Live schedule.' : ' Sample schedule only.';
    return tools + '<section class="card sched-manager" id="sched-manager"><h2>Recurring classes</h2><p class="meta">' + esc(String(count)) + noun + ' at this school.' + source + '</p>' + list + '</section>';
  }

  function formHtml(ctx) {
    var esc = ctx.esc;
    var draft = ctx.ui.schedDraft || {};
    var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(function (label, index) {
      var on = (draft.weekdays || []).indexOf(index) >= 0;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="sched-weekday" data-day="' + index + '">' + label + '</button>';
    }).join('');
    var locPicks = (draft.locationIds && draft.locationIds.length) ? draft.locationIds : [draft.locationId].filter(Boolean);
    var schools = SCHOOLS.map(function (id) {
      var on = locPicks.indexOf(id) >= 0;
      return '<label class="checkline"><input type="checkbox" data-loc="' + id + '"' + (on ? ' checked' : '') + (draft.originId && id !== draft.locationId ? ' disabled' : '') + '>' + esc(id) + '</label>';
    }).join('');
    var programs = PROGRAMS.map(function (row) {
      return '<option value="' + row[0] + '"' + (draft.programCode === row[0] ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('');
    var plans = PLANS.map(function (row) {
      var on = (draft.planIds || []).indexOf(row[0]) >= 0;
      return '<label class="checkline"><input type="checkbox" data-plan="' + row[0] + '"' + (on ? ' checked' : '') + '>' + esc(row[1]) + '</label>';
    }).join('');
    var scope = draft.originId
      ? '<div class="chips"><button type="button" class="chip' + (draft.scope !== 'future' ? ' on' : '') + '" data-act="sched-scope" data-scope="one">This day</button><button type="button" class="chip' + (draft.scope === 'future' ? ' on' : '') + '" data-act="sched-scope" data-scope="future">All future</button></div>'
      : '';
    return '<form class="card sched-form" id="sched-form" data-sched="manager"><h2>' + (draft.originId ? 'Edit class' : 'New recurring class') + '</h2>' +
      scope +
      field('Name', '<input id="sch-title" value="' + esc(draft.title || '') + '">') +
      '<fieldset><legend>Schools' + (draft.originId ? '' : ' <span class="meta">— add to one or several</span>') + '</legend>' + schools + '</fieldset>' +
      field('Program', '<select id="sch-program">' + programs + '</select>') +
      field('Who can book', '<select id="sch-access"><option value="program"' + (draft.access === 'program' ? ' selected' : '') + '>This program</option><option value="plan"' + (draft.access === 'plan' ? ' selected' : '') + '>Selected plans</option><option value="either"' + (draft.access === 'either' ? ' selected' : '') + '>Program or plan</option><option value="both"' + (draft.access === 'both' ? ' selected' : '') + '>Program and plan</option></select>') +
      '<fieldset><legend>Plans</legend>' + plans + '</fieldset>' +
      '<div class="chips" aria-label="Days">' + days + '</div>' +
      field('Start time', '<input id="sch-time" value="' + esc(draft.startLocal || '16:00') + '">') +
      field('Duration, minutes', '<input id="sch-dur" inputmode="numeric" value="' + esc(draft.durationMin || 50) + '">') +
      field('Starts on', '<input id="sch-start" value="' + esc(draft.startsOn || '') + '">') +
      field('Ends on', '<input id="sch-end" placeholder="Open ended" value="' + esc(draft.endsOn || '') + '">') +
      field('Room', '<input id="sch-room" value="' + esc(draft.room || 'Mat') + '">') +
      field('Instructor', '<select id="sch-instructor"><option' + ((draft.instructors || [])[0] !== 'Sam Preview' ? ' selected' : '') + '>Alex Sample</option><option' + ((draft.instructors || [])[0] === 'Sam Preview' ? ' selected' : '') + '>Sam Preview</option></select>') +
      field('Capacity', '<input id="sch-capacity" inputmode="numeric" value="' + esc(draft.capacity || 16) + '">') +
      field('Waitlist size', '<input id="sch-wait" inputmode="numeric" value="' + esc(draft.waitlistSize == null ? 4 : draft.waitlistSize) + '">') +
      field('Youngest age', '<input id="sch-age-min" inputmode="numeric" value="' + esc(draft.ageMin == null ? '' : draft.ageMin) + '">') +
      field('Oldest age', '<input id="sch-age-max" inputmode="numeric" value="' + esc(draft.ageMax == null ? '' : draft.ageMax) + '">') +
      field('Rank range', '<input id="sch-rank" value="' + esc(draft.rankRange || '') + '">') +
      field('Credits per check-in', '<input id="sch-credit" inputmode="decimal" value="' + esc(draft.creditWeight == null ? 1 : draft.creditWeight) + '">') +
      field('Fee', '<select id="sch-fee"><option value="free"' + (draft.feeMode !== 'charge_everyone' ? ' selected' : '') + '>Free booking</option><option value="charge_everyone"' + (draft.feeMode === 'charge_everyone' ? ' selected' : '') + '>Charge everyone</option></select>') +
      field('Price, dollars', '<input id="sch-price" inputmode="decimal" value="' + esc(((draft.priceCents || 0) / 100).toFixed(2)) + '">') +
      field('Drop-in, dollars', '<input id="sch-drop" inputmode="decimal" placeholder="No drop-in" value="' + esc(draft.dropInCents == null ? '' : (draft.dropInCents / 100).toFixed(2)) + '">') +
      field('Booking opens, hours before', '<input id="sch-open" inputmode="numeric" value="' + esc(draft.bookOpenHours == null ? 168 : draft.bookOpenHours) + '">') +
      field('Booking closes, minutes before start', '<input id="sch-close" inputmode="numeric" value="' + esc(draft.bookCloseMin || 0) + '">') +
      field('Cancel cutoff, minutes before start', '<input id="sch-cancel" inputmode="numeric" value="' + esc(draft.cancelCutoffMin == null ? 120 : draft.cancelCutoffMin) + '">') +
      field('Kind', '<select id="sch-kind"><option value="class">Class</option><option value="private"' + (draft.kind === 'private' ? ' selected' : '') + '>Private</option><option value="belt_test"' + (draft.kind === 'belt_test' ? ' selected' : '') + '>Belt test</option><option value="seminar"' + (draft.kind === 'seminar' ? ' selected' : '') + '>Seminar</option><option value="open_mat"' + (draft.kind === 'open_mat' ? ' selected' : '') + '>Open mat</option></select>') +
      '<button type="button" class="big primary" data-act="sched-save">Save class</button><button type="button" class="big" data-act="sched-close">Close</button></form>';
  }

  var CANCEL_REASONS = ['Holiday break', 'Tournament weekend', 'Weather', 'Instructor unavailable', 'Facility closed', 'Special event'];

  function cancelReasonValue(ui) {
    var pick = ui.cancelReason || CANCEL_REASONS[0];
    return pick === 'Other' ? String(ui.cancelReasonText || '').trim() : pick;
  }

  // "Cancel classes": pick a date, tick the classes to cancel (or all), give a reason members
  // will see, and cancel. Replaces the blank month grid with a day + class list.
  function exceptionsHtml(ctx) {
    var esc = ctx.esc;
    var ui = ctx.ui;
    var bag = ensureState(ctx.store.scheduleState);
    var date = ui.cancelDate || ctx.asOf;
    var rows = sessionsOn(date, bag).filter(function (row) { return !ctx.inView || ctx.inView(row.locationId); });
    rows.sort(function (a, b) { return String(a.time).localeCompare(String(b.time)); });
    var picks = ui.cancelPicks || {};
    var closedFor = function (row) {
      return (bag.closures || []).filter(function (c) {
        return c.date === date && (!c.locationId || c.locationId === row.locationId) && (c.originId === row.originId || (!c.originId));
      })[0] || null;
    };
    var openRows = rows.filter(function (r) { return !closedFor(r); });
    var cancelledRows = rows.filter(function (r) { return !!closedFor(r); });
    var pickedCount = openRows.filter(function (r) { return picks[r.originId]; }).length;
    var allOn = openRows.length && pickedCount === openRows.length;

    var pretty = (function () { try { return new Date(date + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }); } catch (e) { return date; } })();

    var header = '<div class="cc-daybar">' +
      '<button type="button" class="cc-day-nav" data-act="sched-cancel-step" data-step="-1" aria-label="Previous day">‹</button>' +
      '<label class="cc-day-field"><span>' + esc(pretty) + '</span><input type="date" id="cancel-date" value="' + esc(date) + '"></label>' +
      '<button type="button" class="cc-day-nav" data-act="sched-cancel-step" data-step="1" aria-label="Next day">›</button></div>';

    var list = '';
    if (!openRows.length && !cancelledRows.length) {
      list = '<p class="cc-empty">No classes scheduled on this day.</p>';
    } else {
      if (openRows.length) {
        list += '<label class="cc-row cc-all"><input type="checkbox" data-act="sched-cancel-all"' + (allOn ? ' checked' : '') + '><span><strong>Select all ' + openRows.length + ' classes</strong></span></label>';
        list += openRows.map(function (r) {
          return '<label class="cc-row"><input type="checkbox" data-act="sched-cancel-pick" data-id="' + esc(r.originId) + '"' + (picks[r.originId] ? ' checked' : '') + '>' +
            '<span><strong>' + esc(r.time) + ' · ' + esc(r.title) + '</strong><span class="meta">' + (Number(r.booked) || 0) + ' booked' + (ctx.inView && (ctx.store.schoolScope === 'all') ? ' · ' + esc(r.locationId) : '') + '</span></span></label>';
        }).join('');
      }
      if (cancelledRows.length) {
        list += '<div class="cc-cancelled"><div class="cc-cancelled-k">Cancelled on this day</div>' + cancelledRows.map(function (r) {
          var c = closedFor(r);
          return '<div class="cc-row cc-done"><span><strong>' + esc(r.time) + ' · ' + esc(r.title) + '</strong><span class="meta">Cancelled' + (c && c.reason ? ' · ' + esc(c.reason) : '') + '</span></span>' +
            '<button type="button" class="textbtn" data-act="sched-cancel-restore" data-id="' + esc(r.originId) + '" data-date="' + esc(date) + '">Restore</button></div>';
        }).join('') + '</div>';
      }
    }

    var reasonOpts = CANCEL_REASONS.concat(['Other']).map(function (r) {
      return '<option value="' + esc(r) + '"' + ((ui.cancelReason || CANCEL_REASONS[0]) === r ? ' selected' : '') + '>' + esc(r) + '</option>';
    }).join('');
    var reasonBox = '<div class="cc-reason"><label class="cc-field"><span>Reason members see</span><select id="cancel-reason">' + reasonOpts + '</select></label>' +
      ((ui.cancelReason === 'Other') ? '<label class="cc-field"><span>Custom reason</span><input id="cancel-reason-text" value="' + esc(ui.cancelReasonText || '') + '" placeholder="e.g. Instructor training"></label>' : '') + '</div>';

    var action = '<button type="button" class="big primary" data-act="sched-cancel-do"' + (pickedCount ? '' : ' disabled') + '>' + (pickedCount ? 'Cancel ' + pickedCount + ' class' + (pickedCount === 1 ? '' : 'es') : 'Pick classes to cancel') + '</button>';

    return '<section class="card" id="sched-exceptions"><h2>Cancel classes</h2>' +
      '<p class="meta">Pick a day, choose the classes to cancel, and give a reason members will see. Nothing is emailed in the sandbox.</p>' +
      header + '<div class="cc-list">' + list + '</div>' + (openRows.length ? reasonBox + action : '') + '</section>';
  }

  var DOW_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  // Copy a school's recurring classes onto another school (GymDesk-style migrate).
  function copyHtml(ctx) {
    var esc = ctx.esc;
    var ui = ctx.ui;
    var bag = ensureState(ctx.store.scheduleState);
    var from = ui.copyFrom || '';
    var to = ui.copyTo || ((ctx.store.schoolScope && ctx.store.schoolScope !== 'all') ? ctx.store.schoolScope : '');
    var options = function (sel) {
      return '<option value="">Pick a school</option>' + SCHOOLS.map(function (s) { return '<option value="' + s + '"' + (sel === s ? ' selected' : '') + '>' + esc(s) + '</option>'; }).join('');
    };
    var src = from ? materializeSeries(bag).filter(function (r) { return r.locationId === from; }) : [];
    var body = '';
    if (from && to && from === to) {
      body = '<p class="cc-empty">Pick a different school to copy to.</p>';
    } else if (from && to) {
      if (!src.length) body = '<p class="cc-empty">' + esc(from) + ' has no classes to copy.</p>';
      else body = '<div class="cc-list">' + src.map(function (r) {
        return '<div class="cc-row cc-done"><span><strong>' + esc(r.title) + '</strong><span class="meta">' + esc((r.weekdays || []).map(function (d) { return DOW_NAMES[d] || d; }).join(' ')) + ' · ' + esc(r.startLocal) + '</span></span></div>';
      }).join('') + '</div>' +
        '<button type="button" class="big primary" data-act="sched-copy-do">Copy ' + src.length + ' class' + (src.length === 1 ? '' : 'es') + ' to ' + esc(to) + '</button>';
    } else {
      body = '<p class="cc-empty">Choose a school to copy from and a school to copy to.</p>';
    }
    return '<section class="card" id="sched-copy"><h2>Copy classes from another school</h2>' +
      '<p class="meta">Duplicate a school’s recurring classes onto another school — the fast way to stand up a new location. School settings (booking, membership, billing) are migrated from Admin · Settings. Nothing is emailed in the sandbox.</p>' +
      '<div class="cc-reason"><label class="cc-field"><span>Copy from</span><select id="copy-from">' + options(from) + '</select></label>' +
      '<label class="cc-field"><span>Copy to</span><select id="copy-to">' + options(to) + '</select></label></div>' + body + '</section>';
  }

  function rosterExtra(cls, ctx) {
    var esc = ctx.esc;
    if (!cls || !cls.originId) return '';
    var bag = ensureState(ctx.store.scheduleState);
    var checks = bag.checkins.filter(function (row) { return row.classId === cls.id; });
    var checked = checks.length ? '<p class="note">Checked in from the ' + esc(checks[checks.length - 1].source) + '. This preview does not write the live attendance log.</p>' : '';
    var cancelled = cls.status === 'cancelled'
      ? '<p class="note">Cancelled. Bookings were ' + (cls.bookingsPolicy === 'cancel' ? 'cancelled too' : 'kept') + '.</p>'
      : '';
    var fee = cls.feeMode === 'charge_everyone' ? dollars(cls.priceCents) + ' for everyone' : 'Free for members' + (cls.dropInCents == null ? '' : ' · drop-in ' + dollars(cls.dropInCents));
    var people = (ctx.preview || []).filter(function (person) {
      return person.role !== 'parent' && person.school === cls.locationId && !memberCanSee(person, cls);
    }).slice(0, 6);
    var options = people.map(function (person) {
      return '<option value="' + esc(person.id) + '">' + esc(person.first + ' ' + person.last) + '</option>';
    }).join('');
    var override = options
      ? field('Book someone outside this gate', '<select id="override-person">' + options + '</select>') + field('Reason', '<input id="override-reason" placeholder="One-time visit">') + '<button type="button" class="big" data-act="sched-override" data-id="' + esc(cls.id) + '">Staff override</button>'
      : '';
    return '<div class="card sched-session"><p class="meta">' + esc(cls.gateLabel) + '</p><p>' + esc(creditLabel(cls.creditWeight)) + ' · ' + esc(fee) + '</p><p class="meta">' + esc(cls.room || 'Mat') + ' · ' + esc((cls.instructors || [cls.instructor]).join(', ')) + (cls.substitute ? ' · substitute' : '') + '</p>' +
      cancelled + checked +
      '<label>Substitute<select id="sched-sub"><option value="">No change</option><option>Alex Sample</option><option>Sam Preview</option></select></label>' +
      '<button type="button" class="big" data-act="sched-sub" data-id="' + esc(cls.id) + '">Save substitute</button>' +
      '<button type="button" class="big" data-act="sched-checkin" data-source="roster" data-id="' + esc(cls.id) + '">Roster check-in</button>' +
      '<button type="button" class="big" data-act="sched-checkin" data-source="kiosk" data-id="' + esc(cls.id) + '">Kiosk check-in</button>' +
      '<button type="button" class="big" data-act="sched-edit-one" data-id="' + esc(cls.id) + '">Edit this day</button>' +
      '<button type="button" class="big" data-act="sched-edit-future" data-id="' + esc(cls.id) + '">Edit all future</button>' +
      (cls.status === 'cancelled' ? '' : '<button type="button" class="big" data-act="sched-cancel-ask" data-id="' + esc(cls.id) + '">Cancel this class</button>') +
      override + '</div>';
  }

  function blankDraft(schoolId, today) {
    return {
      title: '',
      locationId: schoolId || 'waunakee',
      programCode: 'songahm',
      programs: ['songahm'],
      planIds: [],
      access: 'program',
      weekdays: [1, 2, 3, 4],
      startLocal: '16:00',
      durationMin: 50,
      startsOn: today,
      endsOn: '',
      room: 'Mat',
      instructors: ['Alex Sample'],
      capacity: 16,
      waitlistSize: 4,
      ageMin: '',
      ageMax: '',
      rankRange: '',
      creditWeight: 1,
      feeMode: 'free',
      priceCents: 0,
      dropInCents: 2500,
      bookOpenHours: 168,
      bookCloseMin: 0,
      cancelCutoffMin: 120,
      kind: 'class',
      scope: 'future',
    };
  }

  function draftFromSeries(row, date, scope) {
    var draft = clone(row);
    draft.scope = scope;
    draft.date = date;
    draft.endsOn = row.endsOn || '';
    return draft;
  }

  function readForm(draft) {
    function val(id) {
      var node = document.getElementById(id);
      return node ? node.value : '';
    }
    var next = clone(draft || {});
    next.title = val('sch-title');
    next.locationIds = Array.prototype.map.call(document.querySelectorAll('[data-loc]:checked'), function (n) { return n.getAttribute('data-loc'); });
    next.locationId = next.locationIds[0] || next.locationId;
    next.programCode = val('sch-program') || next.programCode;
    next.programs = [next.programCode];
    next.access = val('sch-access') || next.access;
    next.planIds = Array.prototype.map.call(document.querySelectorAll('[data-plan]:checked'), function (node) {
      return node.getAttribute('data-plan');
    });
    next.startLocal = val('sch-time');
    next.durationMin = Number(val('sch-dur'));
    next.startsOn = val('sch-start');
    next.endsOn = val('sch-end');
    next.room = val('sch-room');
    next.instructors = [val('sch-instructor') || 'Alex Sample'];
    next.capacity = Number(val('sch-capacity'));
    next.waitlistSize = Number(val('sch-wait'));
    next.ageMin = val('sch-age-min');
    next.ageMax = val('sch-age-max');
    next.rankRange = val('sch-rank');
    next.creditWeight = Number(val('sch-credit'));
    next.feeMode = val('sch-fee') || 'free';
    next.priceCents = Math.round(Number(val('sch-price') || 0) * 100);
    next.dropInCents = val('sch-drop') === '' ? null : Math.round(Number(val('sch-drop')) * 100);
    next.bookOpenHours = Number(val('sch-open'));
    next.bookCloseMin = Number(val('sch-close'));
    next.cancelCutoffMin = Number(val('sch-cancel'));
    next.kind = val('sch-kind') || 'class';
    return next;
  }

  function findSeries(originId, state) {
    return materializeSeries(state).filter(function (row) { return row.originId === originId || row.id === originId; })[0] || null;
  }

  // ---- Live schedule bridge: class_templates <-> sandbox series ----

  // A backend template row (snake_case) -> a sandbox series object. The real
  // template id is kept on `templateId` so edit/publish can address it.
  function templateToSeries(row) {
    var weekdays = (row.weekdays && row.weekdays.length) ? row.weekdays.map(Number) : [Number(row.weekday)];
    var built = series({
      id: 'tpl-' + row.id,
      originId: 'tpl-' + row.id,
      locationId: row.location_id,
      programCode: sandboxProgramOf(row.program),
      title: row.title,
      weekdays: weekdays,
      weekOfMonth: row.week_of_month == null ? null : Number(row.week_of_month),
      startLocal: row.start_local,
      durationMin: Number(row.duration_min),
      startsOn: row.starts_on || undefined,
      endsOn: row.ends_on || null,
      room: row.room || 'Mat',
      instructors: (row.instructors && row.instructors.length) ? row.instructors.slice() : undefined,
      capacity: Number(row.capacity),
      waitlistSize: row.waitlist_capacity == null ? 0 : Number(row.waitlist_capacity),
      ageMin: row.age_min == null ? null : Number(row.age_min),
      ageMax: row.age_max == null ? null : Number(row.age_max),
      rankRange: row.rank_range || '',
      creditWeight: row.credit_weight == null ? 1 : Number(row.credit_weight),
      creditProgram: row.credit_program ? sandboxProgramOf(row.credit_program) : null,
      feeMode: row.fee_mode || 'free',
      priceCents: row.price_cents == null ? 0 : Number(row.price_cents),
      dropInCents: row.drop_in_cents == null ? null : Number(row.drop_in_cents),
      bookOpenHours: row.book_open_hours == null ? 168 : Number(row.book_open_hours),
      bookCloseMin: row.book_close_min == null ? 0 : Number(row.book_close_min),
      cancelCutoffMin: row.cancel_cutoff_min == null ? 120 : Number(row.cancel_cutoff_min),
      kind: row.session_kind || 'class',
      planIds: (row.plan_codes && row.plan_codes.length) ? row.plan_codes.slice() : [],
      active: row.active !== false,
    });
    built.templateId = row.id;
    return built;
  }

  // A sandbox series -> the backend template body. Returns null when the
  // program has no live equivalent (fitboxing / competition).
  function seriesToTemplate(row) {
    var program = liveProgramOf(row.programCode);
    if (!program) return null;
    return {
      locationId: row.locationId,
      program: program,
      title: row.title,
      weekdays: (row.weekdays || []).slice(),
      startLocal: row.startLocal,
      durationMin: row.durationMin,
      capacity: row.capacity,
      waitlistCapacity: row.waitlistSize == null ? 0 : row.waitlistSize,
      instructors: (row.instructors || []).slice(),
      room: row.room || null,
      rankRange: row.rankRange || null,
      ageMin: row.ageMin == null ? null : row.ageMin,
      ageMax: row.ageMax == null ? null : row.ageMax,
      creditWeight: row.creditWeight == null ? 1 : row.creditWeight,
      creditProgram: liveProgramOf(row.creditProgram) || null,
      feeMode: row.feeMode || 'free',
      priceCents: row.priceCents || 0,
      dropInCents: row.dropInCents == null ? null : row.dropInCents,
      bookOpenHours: row.bookOpenHours == null ? 168 : row.bookOpenHours,
      bookCloseMin: row.bookCloseMin == null ? 0 : row.bookCloseMin,
      cancelCutoffMin: row.cancelCutoffMin == null ? 120 : row.cancelCutoffMin,
      sessionKind: row.kind || 'class',
      planCodes: (row.planIds || []).slice(),
      weekOfMonth: row.weekOfMonth || null,
      startsOn: row.startsOn || null,
      endsOn: row.endsOn || null,
      active: row.active !== false,
    };
  }

  // Load the live templates into the builder (bag.liveSeries) and re-render.
  // Safe to call in demo mode — ctx.api resolves inert and nothing changes.
  function reloadLive(ctx) {
    if (!ctx || !ctx.live || !ctx.api) return Promise.resolve(false);
    return ctx.api('/v1/schedule/templates').then(function (res) {
      if (!res || !res.ok || !res.body || !res.body.templates) return false;
      var bag = ensureState(ctx.store.scheduleState);
      bag.liveSeries = res.body.templates.map(templateToSeries);
      ctx.store.scheduleState = bag;
      if (ctx.save) ctx.save();
      if (ctx.render) ctx.render();
      return true;
    }).catch(function () { return false; });
  }

  // Create or update a template from a cleaned series, publish its window so
  // real class_sessions appear (the booking + check-in paths read those), then
  // reload. Gated: with SCHEDULE_BUILDER_ENABLED off the backend previews and
  // persists nothing, and the toast says so. Never charges, never sends.
  function saveLive(ctx, draft, saved, done) {
    var body = seriesToTemplate(saved);
    if (!body) {
      ctx.toast('bad', 'The live schedule has no "' + (saved.programCode || 'that') + '" program yet. Switch the program, or keep it in the sandbox.');
      return true;
    }
    var existingId = draft.templateId || (saved && saved.templateId) || null;
    var path = existingId ? '/v1/schedule/templates/' + encodeURIComponent(existingId) : '/v1/schedule/templates';
    var method = existingId ? 'PATCH' : 'POST';
    ctx.api(path, { method: method, body: body }).then(function (res) {
      if (!res || !res.ok || !res.body) {
        ctx.toast('bad', 'The live schedule did not accept that class.');
        return;
      }
      var persisted = res.body.persisted === true;
      var id = existingId || res.body.id;
      // Publish the recurrence window so sessions materialize. Default to eight
      // weeks when the class is open-ended.
      var from = saved.startsOn;
      var through = saved.endsOn || addDays(saved.startsOn, 56);
      function finishToast(pubPersisted) {
        if (!persisted) {
          ctx.toast('ok', 'Validated against the live schedule. Saving is gated off, so nothing was written.');
        } else {
          ctx.toast('ok', existingId ? 'Updated the live class and refreshed its sessions.' : 'Saved the class and scheduled its sessions.');
        }
        reloadLive(ctx);
      }
      if (id && from) {
        ctx.api('/v1/schedule/templates/' + encodeURIComponent(id) + '/publish', { method: 'POST', body: { from: from, through: through } })
          .then(function (pub) { finishToast(pub && pub.body && pub.body.persisted === true); })
          .catch(function () { finishToast(false); });
      } else {
        finishToast(false);
      }
    }).catch(function () {
      ctx.toast('bad', 'Could not reach the live schedule.');
    });
    ctx.render();
    return true;
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('sched') !== 0 && act.indexOf('closure-') !== 0) return false;
    var ui = ctx.ui;
    var store = ctx.store;
    var bag = ensureState(store.scheduleState);
    store.scheduleState = bag;
    function done(tone, text) {
      ctx.save();
      ctx.toast(tone, text);
    }
    if (act === 'sched-new') {
      ui.schedOpen = 'new';
      ui.schedDraft = blankDraft(ctx.schoolId, ctx.asOf || store.today);
      ctx.render();
      return true;
    }
    if (act === 'sched-exceptions') {
      ui.schedOpen = 'exceptions';
      ui.closureAsk = null;
      ctx.render();
      return true;
    }
    if (act === 'sched-copy') {
      ui.schedOpen = 'copy';
      ctx.render();
      return true;
    }
    if (act === 'sched-copy-do') {
      var cf = ui.copyFrom;
      var ct = ui.copyTo;
      if (!cf || !ct || cf === ct) { done('bad', 'Pick two different schools.'); return true; }
      var toCopy = materializeSeries(bag).filter(function (r) { return r.locationId === cf; });
      toCopy.forEach(function (r) {
        var copy = clone(r);
        copy.id = 'custom-' + Math.random().toString(36).slice(2, 10);
        copy.originId = copy.id;
        copy.locationId = ct;
        bag.customSeries.push(copy);
      });
      done('ok', 'Copied ' + toCopy.length + ' class' + (toCopy.length === 1 ? '' : 'es') + ' to ' + ct + '.');
      return true;
    }
    if (act === 'sched-close') {
      ui.schedOpen = '';
      ui.schedDraft = null;
      ctx.render();
      return true;
    }
    if (act === 'sched-weekday') {
      ui.schedDraft = readForm(ui.schedDraft || blankDraft(ctx.schoolId, store.today));
      var day = Number(el.getAttribute('data-day'));
      var days = (ui.schedDraft.weekdays || []).slice();
      var at = days.indexOf(day);
      if (at >= 0) days.splice(at, 1);
      else days.push(day);
      ui.schedDraft.weekdays = days.sort();
      ctx.render();
      return true;
    }
    if (act === 'sched-scope') {
      ui.schedDraft = readForm(ui.schedDraft || {});
      ui.schedDraft.scope = el.getAttribute('data-scope') === 'future' ? 'future' : 'one';
      ctx.render();
      return true;
    }
    if (act === 'sched-edit-series' || act === 'sched-edit-one' || act === 'sched-edit-future') {
      var origin = el.getAttribute('data-origin');
      var cls = null;
      if (!origin) {
        cls = (ctx.classById && ctx.classById(el.getAttribute('data-id'))) || null;
        origin = cls && cls.originId;
      }
      var row = findSeries(origin, bag);
      if (!row) {
        ctx.toast('bad', 'That class is not on the sample schedule.');
        return true;
      }
      var scope = act === 'sched-edit-one' ? 'one' : 'future';
      ui.schedOpen = 'edit';
      ui.schedDraft = draftFromSeries(row, cls ? cls.date : (row.startsOn || store.today), scope);
      ui.classOpen = '';
      ctx.render();
      return true;
    }
    if (act === 'sched-save') {
      try {
        var draft = readForm(ui.schedDraft || {});
        var saved = cleanSeries(draft);
        // Live mode: the builder is backed by real class_templates. Create or
        // update the template and publish its sessions through the backend
        // (gated: previews only while the flag is off). The sandbox in-memory
        // path below stays for demo mode.
        if (ctx.live && ctx.api) {
          ui.schedOpen = '';
          return saveLive(ctx, draft, saved, done);
        }
        if (!draft.originId) {
          // New class: create it at every school checked (add to one or several at once).
          var locs = (draft.locationIds && draft.locationIds.length) ? draft.locationIds : [saved.locationId];
          locs.forEach(function (loc) {
            var one = cleanSeries(Object.assign({}, draft, { locationId: loc, id: null, originId: null }));
            one.originId = one.id;
            bag.customSeries.push(one);
          });
          ui.schedOpen = '';
          done('ok', locs.length > 1 ? ('Added the class at ' + locs.length + ' schools.') : 'Saved the recurring class.');
          return true;
        } else if (draft.scope === 'one') {
          bag.oneOffs.push({ originId: draft.originId, date: draft.date, patch: saved });
        } else {
          bag.seriesPatches.push({ originId: draft.originId, date: draft.date || saved.startsOn, patch: saved });
        }
        ui.schedOpen = '';
        done('ok', draft.scope === 'one' ? 'Saved this day only.' : 'Saved the recurring class.');
      } catch (err) {
        ctx.toast('bad', err.message || 'Check the form.');
      }
      return true;
    }
    if (act === 'sched-sub') {
      var subCls = ctx.classById(el.getAttribute('data-id'));
      var select = document.getElementById('sched-sub');
      var name = select ? select.value : '';
      if (!subCls || !name) {
        ctx.toast('bad', 'Pick a substitute.');
        return true;
      }
      bag.oneOffs.push({ originId: subCls.originId, date: subCls.date, patch: { substitute: name } });
      done('ok', name + ' is covering this day.');
      return true;
    }
    if (act === 'sched-checkin') {
      var source = el.getAttribute('data-source') === 'kiosk' ? 'kiosk' : 'roster';
      var decision = checkInDecision({ source: source, booked: true, requireBooking: false, already: false });
      if (!decision.ok) {
        ctx.toast('bad', decision.reason);
        return true;
      }
      bag.checkins.push({ classId: el.getAttribute('data-id'), source: source, at: new Date().toISOString() });
      done('ok', source === 'kiosk' ? 'Checked in from the kiosk.' : 'Checked in from the roster.');
      return true;
    }
    if (act === 'sched-override') {
      var reasonNode = document.getElementById('override-reason');
      var personNode = document.getElementById('override-person');
      var whoId = personNode ? personNode.value : '';
      var who = (ctx.preview || []).filter(function (person) { return person.id === whoId; })[0];
      var target = ctx.classById(el.getAttribute('data-id'));
      if (!who || !target) {
        ctx.toast('bad', 'Pick a member.');
        return true;
      }
      var offer = evaluateBooking({
        person: who,
        session: target,
        bookings: store.bookings || [],
        sessions: [target],
        now: (store.today || target.date) + 'T12:00:00',
        staff: { override: true, reason: reasonNode ? reasonNode.value : '' },
      });
      if (!offer.ok) {
        ctx.toast('bad', offer.message);
        return true;
      }
      store.bookings = store.bookings || [];
      store.bookings.push({ classId: target.id, personId: who.id, status: 'booked', overrideReason: offer.overrideReason, source: 'staff' });
      done('ok', 'Booked with a staff override.');
      return true;
    }
    if (act === 'sched-cancel-ask') {
      var cancelCls = ctx.classById(el.getAttribute('data-id'));
      if (!cancelCls) return true;
      var named = (store.bookings || []).filter(function (row) {
        return row.classId === cancelCls.id && row.status === 'booked';
      }).length;
      var count = Number(cancelCls.booked || 0) + named;
      if (closureNeedsPrompt(count)) {
        ui.closureAsk = { date: cancelCls.date, originId: cancelCls.originId, locationId: cancelCls.locationId, count: count };
        ui.schedOpen = 'exceptions';
        ctx.render();
        return true;
      }
      bag.closures.push({ date: cancelCls.date, originId: cancelCls.originId, locationId: cancelCls.locationId, bookings: 'keep' });
      done('ok', 'Class cancelled. There were no bookings to change.');
      return true;
    }
    // --- Cancel classes panel ---
    if (act === 'sched-cancel-step') {
      ui.cancelDate = addDays(ui.cancelDate || ctx.asOf, Number(el.getAttribute('data-step')) || 1);
      ui.cancelPicks = {};
      ctx.render();
      return true;
    }
    if (act === 'sched-cancel-pick') {
      ui.cancelPicks = ui.cancelPicks || {};
      ui.cancelPicks[el.getAttribute('data-id')] = !!el.checked;
      ctx.render();
      return true;
    }
    if (act === 'sched-cancel-all') {
      var allDate = ui.cancelDate || ctx.asOf;
      ui.cancelPicks = {};
      if (el.checked) {
        sessionsOn(allDate, bag).filter(function (r) { return !ctx.inView || ctx.inView(r.locationId); }).forEach(function (r) {
          var isClosed = (bag.closures || []).some(function (c) { return c.date === allDate && (c.originId === r.originId || !c.originId) && (!c.locationId || c.locationId === r.locationId); });
          if (!isClosed) ui.cancelPicks[r.originId] = true;
        });
      }
      ctx.render();
      return true;
    }
    if (act === 'sched-cancel-do') {
      var cdDate = ui.cancelDate || ctx.asOf;
      var reason = cancelReasonValue(ui);
      var picks = ui.cancelPicks || {};
      var n = 0;
      sessionsOn(cdDate, bag).forEach(function (r) {
        if (!picks[r.originId]) return;
        bag.closures.push({ date: cdDate, originId: r.originId, locationId: r.locationId, bookings: 'cancel', reason: reason });
        n += 1;
      });
      ui.cancelPicks = {};
      done('ok', n ? ('Cancelled ' + n + ' class' + (n === 1 ? '' : 'es') + (reason ? ' — members see “' + reason + '”.' : '.')) : 'Pick at least one class.');
      return true;
    }
    if (act === 'sched-cancel-restore') {
      var rDate = el.getAttribute('data-date');
      var rId = el.getAttribute('data-id');
      bag.closures = bag.closures.filter(function (c) { return !(c.date === rDate && (c.originId === rId || !c.originId)); });
      done('ok', 'Restored the class.');
      return true;
    }
    if (act === 'sched-close-day') {
      var date = el.getAttribute('data-date');
      var rows = sessionsOn(date, bag).filter(function (row) {
        return !ctx.inView || ctx.inView(row.locationId);
      });
      var booked = rows.reduce(function (sum, row) { return sum + Number(row.booked || 0); }, 0);
      var place = (store.schoolScope || 'all') === 'all' ? '' : (store.schoolScope || ctx.schoolId);
      if (closureNeedsPrompt(booked)) {
        ui.closureAsk = { date: date, originId: '', locationId: place, count: booked };
        ctx.render();
        return true;
      }
      bag.closures.push({ date: date, originId: '', locationId: place, bookings: 'keep' });
      done('ok', 'Closed that day.');
      return true;
    }
    if (act === 'closure-keep' || act === 'closure-cancel') {
      var ask = ui.closureAsk;
      if (!ask) return true;
      bag.closures.push({
        date: ask.date,
        originId: ask.originId || '',
        locationId: ask.locationId || '',
        bookings: act === 'closure-cancel' ? 'cancel' : 'keep',
      });
      ui.closureAsk = null;
      done('ok', act === 'closure-cancel' ? 'Cancelled the class and the bookings.' : 'Cancelled the class and kept the bookings.');
      return true;
    }
    return false;
  }

  root.CrmScheduler = {
    schools: SCHOOLS,
    planLimits: PLAN_LIMITS,
    rankRules: RANK_RULES,
    profiles: PROFILES,
    sampleSeries: sampleSeries,
    LEGACY_INCLUDES_ADP: LEGACY_INCLUDES_ADP,
    tierPlans: tierPlans,
    tierAllows: tierAllows,
    openHours: openHours,
    fitsHours: fitsHours,
    occursOn: occursOn,
    generate: generate,
    applyFuture: applyFuture,
    emptyState: emptyState,
    ensureState: ensureState,
    materializeSeries: materializeSeries,
    weekClasses: weekClasses,
    sessionsOn: sessionsOn,
    dayClosed: dayClosed,
    memberCanSee: memberCanSee,
    eligible: eligible,
    evaluateBooking: evaluateBooking,
    limitStatus: limitStatus,
    rankCredits: rankCredits,
    rankProgress: rankProgress,
    progressFor: progressFor,
    readyPeople: readyPeople,
    windowState: windowState,
    cancelTiming: cancelTiming,
    promoteWaitlist: promoteWaitlist,
    checkInDecision: checkInDecision,
    closureNeedsPrompt: closureNeedsPrompt,
    cleanSeries: cleanSeries,
    templateToSeries: templateToSeries,
    seriesToTemplate: seriesToTemplate,
    liveProgramOf: liveProgramOf,
    sandboxProgramOf: sandboxProgramOf,
    reloadLive: reloadLive,
    creditLabel: creditLabel,
    dollars: dollars,
    progressHtml: progressHtml,
    readyHtml: readyHtml,
    panelHtml: panelHtml,
    rosterExtra: rosterExtra,
    handle: handle,
    eligiblePlansForProgram: eligiblePlansForProgram,
    // When the class program changes in the editor, default the Plans checkboxes to the plans
    // that may book that category (the booking matrix), so a new class is gated correctly out
    // of the box. Reads the current form first so no other typed input is lost.
    applyProgramDefault: function (ctx) {
      if (!ctx || !ctx.ui) return;
      ctx.ui.schedDraft = readForm(ctx.ui.schedDraft || {});
      var allowed = eligiblePlansForProgram(ctx.ui.schedDraft.programCode);
      if (allowed) { ctx.ui.schedDraft.planIds = allowed.slice(); ctx.ui.schedDraft.access = 'plan'; }
    },
    sampleRoster: function () {
    return [
      { id: 'riley', first: 'Riley', last: 'Sample', role: 'student', belt: 'Yellow', school: 'waunakee', programCode: 'songahm' },
      { id: 'skyler', first: 'Skyler', last: 'Sample', role: 'student', belt: 'Black', school: 'verona', programCode: 'songahm' },
      { id: 'parker', first: 'Parker', last: 'Sample', role: 'student', belt: 'White', school: 'eastmad', programCode: 'mini_tiger', planId: 'mini-1x', age: 4 },
      { id: 'casey', first: 'Casey', last: 'Sample', role: 'lead', tag: 'Trial', belt: 'New', school: 'waunakee', programCode: 'tiger', age: 6 },
    ];
  },
  use: function (state) { root.CrmScheduler._state = ensureState(state); },
    _state: null,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
