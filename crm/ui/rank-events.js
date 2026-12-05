'use strict';

/**
 * Rank-advancement events, tournament credits, testing-cycle attendance,
 * and the private-lesson class credit.
 *
 * Preview math only. This file does not charge, message, or write a database.
 * Belt names and the one-step order match crm/src/ranks.ts (Mini Tigers,
 * Tigers, Songahm color belts, Red/Black, black-belt degrees). A test checks
 * every step against nextBelt in journey.ts.
 *
 * Color belts for the cycle reset: Mini Tigers, Tigers, Songahm color belts,
 * and Red/Black. Their stripe system in the catalog is "sessions", "color_belt",
 * or "red_black" — not "degree". Degree black belts (1st–9th) do not reset on
 * a cycle boundary. Go Ninja, Legacy, and instructor collars are not on this rule.
 *
 * Testing cycles: Mike confirmed 5 for 2027. Each one starts the Monday after
 * the previous belt-test weekend. Color-belt promotion attendance resets on
 * those Mondays. The curriculum calendar in cycles.ts is still six 8-week
 * cycles, and cycle 6 is kept. 2026-12-14 is the 2027 curriculum-year start,
 * not a testing-cycle start.
 */
(function (root) {
  var JUMPS = {
    'mini_tiger.baron': 'tiger.white',
    'tiger.baron': 'songahm.white',
  };

  function add(program, rows) {
    var order = [];
    var byId = {};
    rows.forEach(function (row) {
      var rec = { id: row[0], name: row[1], program: program, stripe: row[2] };
      byId[rec.id] = rec;
      order.push(rec.id);
    });
    return { order: order, byId: byId };
  }

  var MINI = add('mini_tiger', [
    ['mini_tiger.white', 'White', 'sessions'],
    ['mini_tiger.ara', 'Ara the Turtle', 'sessions'],
    ['mini_tiger.orange', 'Orange', 'sessions'],
    ['mini_tiger.baeoh', 'Baeoh the Tiger', 'sessions'],
    ['mini_tiger.yellow', 'Yellow', 'sessions'],
    ['mini_tiger.cheeri', 'Cheeri the Cheetah', 'sessions'],
    ['mini_tiger.camo', 'Camo', 'sessions'],
    ['mini_tiger.raon', 'Raon the Lion', 'sessions'],
    ['mini_tiger.green', 'Green', 'sessions'],
    ['mini_tiger.suri', 'Suri the Eagle', 'sessions'],
    ['mini_tiger.purple', 'Purple', 'sessions'],
    ['mini_tiger.choa', 'Choa the Phoenix', 'sessions'],
    ['mini_tiger.blue', 'Blue', 'sessions'],
    ['mini_tiger.mir', 'Mir the Dragon', 'sessions'],
    ['mini_tiger.brown', 'Brown', 'sessions'],
    ['mini_tiger.narsha', 'Narsha the Snake', 'sessions'],
    ['mini_tiger.red', 'Red', 'sessions'],
    ['mini_tiger.baron', 'Baron the Panther', 'sessions'],
  ]);
  var TIGER = add('tiger', [
    ['tiger.white', 'White', 'sessions'],
    ['tiger.ara', 'Ara the Turtle', 'sessions'],
    ['tiger.orange', 'Orange', 'sessions'],
    ['tiger.baeoh', 'Baeoh the Tiger', 'sessions'],
    ['tiger.yellow', 'Yellow', 'sessions'],
    ['tiger.cheeri', 'Cheeri the Cheetah', 'sessions'],
    ['tiger.camo', 'Camo', 'sessions'],
    ['tiger.raon', 'Raon the Lion', 'sessions'],
    ['tiger.green', 'Green', 'sessions'],
    ['tiger.suri', 'Suri the Eagle', 'sessions'],
    ['tiger.purple', 'Purple', 'sessions'],
    ['tiger.choa', 'Choa the Phoenix', 'sessions'],
    ['tiger.blue', 'Blue', 'sessions'],
    ['tiger.mir', 'Mir the Dragon', 'sessions'],
    ['tiger.brown', 'Brown', 'sessions'],
    ['tiger.narsha', 'Narsha the Snake', 'sessions'],
    ['tiger.red', 'Red', 'sessions'],
    ['tiger.baron', 'Baron the Panther', 'sessions'],
  ]);
  var SONGAHM = add('songahm', [
    ['songahm.white', 'White', 'color_belt'],
    ['songahm.orange', 'Orange', 'color_belt'],
    ['songahm.yellow', 'Yellow', 'color_belt'],
    ['songahm.camo_recommended', 'Camo - Recommended', 'color_belt'],
    ['songahm.camo_decided', 'Camo - Decided', 'color_belt'],
    ['songahm.green_recommended', 'Green - Recommended', 'color_belt'],
    ['songahm.green_decided', 'Green - Decided', 'color_belt'],
    ['songahm.purple_recommended', 'Purple - Recommended', 'color_belt'],
    ['songahm.purple_decided', 'Purple - Decided', 'color_belt'],
    ['songahm.blue_recommended', 'Blue - Recommended', 'color_belt'],
    ['songahm.blue_decided', 'Blue - Decided', 'color_belt'],
    ['songahm.brown_recommended', 'Brown - Recommended', 'color_belt'],
    ['songahm.brown_decided', 'Brown - Decided', 'color_belt'],
    ['songahm.red_recommended', 'Red - Recommended', 'color_belt'],
    ['songahm.red_decided', 'Red - Decided', 'color_belt'],
    ['songahm.red_black', 'Red / Black', 'red_black'],
    ['songahm.bb1', '1st Degree Black Belt', 'degree'],
    ['songahm.bb2', '2nd Degree Black Belt', 'degree'],
    ['songahm.bb3', '3rd Degree Black Belt', 'degree'],
    ['songahm.bb4', '4th Degree Black Belt', 'degree'],
    ['songahm.bb5', '5th Degree Black Belt', 'degree'],
    ['songahm.bb6', '6th Degree Black Belt', 'degree'],
    ['songahm.bb7', '7th Degree Black Belt', 'degree'],
    ['songahm.bb8', '8th Degree Black Belt', 'degree'],
    ['songahm.bb9', '9th Degree Black Belt', 'degree'],
  ]);

  var RANKS = {};
  [MINI, TIGER, SONGAHM].forEach(function (block) {
    Object.keys(block.byId).forEach(function (id) { RANKS[id] = block.byId[id]; });
  });
  var ORDER = {
    mini_tiger: MINI.order,
    tiger: TIGER.order,
    songahm: SONGAHM.order,
  };

  /** Labels already on DEGREE_REQUIREMENTS. Counts are not invented here. */
  var CHAMPION_NOTE = 'All tournaments must be entered in the Champion (competitive) division — recreational does not count toward rank.';
  var INSTRUCTOR_NOTE = '5th Degree requirements are set with your instructor — keep training and earning midterm points';

  /** Members tracker BB_RANKS. Notes are shown and do not block eligibility. */
  var BLACK_BELT = {
    'songahm.red_black': {
      nextRank: '1st Degree Black Belt',
      pass: '7/10',
      notes: null,
      items: [
        { kind: 'classes', target: 32, label: 'Attend a minimum of 32 classes' },
        { kind: 'stripes', label: 'Earn 4 stripes' },
        { kind: 'tournament', key: 'in_school', target: 1, label: 'Compete in a LVLUP in-school tournament' },
        { kind: 'registered', label: 'Register for testing' },
      ],
    },
    'songahm.bb1': {
      nextRank: '2nd Degree Black Belt',
      pass: '8/10',
      notes: CHAMPION_NOTE,
      items: [
        { kind: 'years', target: 1, label: '1-year minimum time in rank' },
        { kind: 'points', target: 36, label: '36 midterm points' },
        { kind: 'note', label: CHAMPION_NOTE },
        { kind: 'tournament', key: 'tourB', target: 1, label: 'Class B+ tournament — Champion division' },
        { kind: 'tournament', key: 'tourC', target: 1, label: 'Class C (in-school) tournament — Champion division' },
      ],
    },
    'songahm.bb2': {
      nextRank: '3rd Degree Black Belt',
      pass: '8/10',
      notes: CHAMPION_NOTE,
      items: [
        { kind: 'years', target: 2, label: '2-year minimum time in rank' },
        { kind: 'points', target: 70, label: '70 midterm points' },
        { kind: 'note', label: CHAMPION_NOTE },
        { kind: 'tournament', key: 'tourB', target: 1, label: 'Class B+ ATA tournament — Champion division' },
        { kind: 'tournament', key: 'tourC', target: 2, label: 'Class C tournaments — Champion division' },
      ],
    },
    'songahm.bb3': {
      nextRank: '4th Degree Black Belt',
      pass: '8/10',
      notes: CHAMPION_NOTE,
      items: [
        { kind: 'team', label: 'Must be an Athlete Development or Legacy team member' },
        { kind: 'years', target: 3, label: '3-year minimum time in rank' },
        { kind: 'points', target: 100, label: '100 midterm points' },
        { kind: 'note', label: CHAMPION_NOTE },
        { kind: 'tournament', key: 'tourAA', target: 1, label: 'Class AA (Nationals) or World Championships — Champion division' },
        { kind: 'tournament', key: 'tourC', target: 2, label: 'Class C+ tournaments — Champion division' },
      ],
    },
    'songahm.bb4': {
      nextRank: '5th Degree Black Belt',
      pass: '8/10',
      notes: INSTRUCTOR_NOTE,
      items: [
        { kind: 'instructor', label: INSTRUCTOR_NOTE },
      ],
    },
  };

  var STRIPES = [
    { key: 'blue', label: 'Blue Stripe — Weapons Form' },
    { key: 'black', label: 'Black Stripe — Board Breaks' },
    { key: 'silver', label: 'Silver Stripe — Forms Mastery' },
    { key: 'gold', label: 'Gold Stripe — Sparring Proficiency' },
  ];

  function requirementFor(id) {
    var rule = BLACK_BELT[id];
    if (!rule) return null;
    return {
      nextRank: rule.nextRank,
      tournaments: rule.items.filter(function (item) { return item.kind === 'tournament'; }).map(function (item) { return item.label; }),
      notes: rule.notes,
    };
  }

  var THEMES = [
    ['Discipline', 'Do the right thing even when it is hard.'],
    ['Belief', 'Believe you can, then train like it.'],
    ['Communication', 'Say it clearly and listen all the way.'],
    ['Respect', 'Respect yourself, your partners, and the school.'],
    ['Self-Esteem', 'Know your worth and keep growing.'],
    ['Honesty', 'Tell the truth and own the work.'],
  ];

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  function longDate(iso) {
    var parts = String(iso || '').split('-');
    if (parts.length < 3) return String(iso || '');
    return MONTHS[Number(parts[1]) - 1] + ' ' + Number(parts[2]) + ', ' + parts[0];
  }

  function weekendLabel(friday, saturday) {
    var start = String(friday || '').split('-');
    var end = String(saturday || '').split('-');
    return MONTHS[Number(start[1]) - 1] + ' ' + Number(start[2]) + '-' + Number(end[2]) + ', ' + start[0];
  }

  /** Confirmed 2027 belt-test weekends. The cycle starts the following Monday.
   *  The first Monday is after the December 18-19, 2026 test, not 2026-12-14.
   */
  var TESTING_CYCLES = [
    { cycleNo: 1, startOn: '2026-12-21', testFriday: '2027-03-12', testSaturday: '2027-03-13' },
    { cycleNo: 2, startOn: '2027-03-15', testFriday: '2027-05-21', testSaturday: '2027-05-22' },
    { cycleNo: 3, startOn: '2027-05-24', testFriday: '2027-07-30', testSaturday: '2027-07-31' },
    { cycleNo: 4, startOn: '2027-08-02', testFriday: '2027-10-08', testSaturday: '2027-10-09' },
    { cycleNo: 5, startOn: '2027-10-11', testFriday: '2027-12-17', testSaturday: '2027-12-18' },
  ];
  /** Monday after Test 5/5. The next cycle's attendance window starts here. */
  var NEXT_TESTING_CYCLE_START = '2027-12-20';

  /** Same dates as cycles.ts. Six themes per curriculum year. Cycle 6 is kept. */
  var CURRICULUM = [
    ['2026-01-12', '2026-03-07'],
    ['2026-03-09', '2026-05-02'],
    ['2026-05-04', '2026-06-27'],
    ['2026-06-29', '2026-08-22'],
    ['2026-08-24', '2026-10-17'],
    ['2026-10-19', '2026-12-12'],
    ['2026-12-14', '2027-02-06'],
    ['2027-02-08', '2027-04-03'],
    ['2027-04-05', '2027-05-29'],
    ['2027-05-31', '2027-07-24'],
    ['2027-07-26', '2027-09-18'],
    ['2027-09-20', '2027-11-13'],
  ].map(function (row, i) {
    var theme = THEMES[i % 6];
    return {
      cycleNo: (i % 6) + 1,
      theme: theme[0],
      motto: theme[1],
      startOn: row[0],
      testOn: row[1],
    };
  });

  var PRIVATE_PLACEHOLDER = 1;

  function rankOf(id) {
    return RANKS[id] || null;
  }

  function rankName(id) {
    var rank = rankOf(id);
    return rank ? rank.name : '';
  }

  function programLabel(id) {
    if (!id) return '';
    if (id.indexOf('mini_tiger.') === 0) return 'Mini Tigers';
    if (id.indexOf('tiger.') === 0) return 'Tigers';
    if (id.indexOf('songahm.') === 0) return 'Songahm';
    return '';
  }

  function rankLabel(id) {
    var name = rankName(id);
    var prog = programLabel(id);
    if (!name) return '';
    return prog ? prog + ' · ' + name : name;
  }

  function nextCanonical(id) {
    if (!rankOf(id)) return null;
    if (JUMPS[id]) return JUMPS[id];
    var rank = rankOf(id);
    var order = ORDER[rank.program];
    var index = order.indexOf(id);
    if (index < 0 || index >= order.length - 1) return null;
    return order[index + 1];
  }

  /** Not a degree black belt, and on the Mini Tiger, Tiger, or Songahm ladder. */
  function resetsOnTestingCycle(id) {
    var rank = rankOf(id);
    if (!rank) return false;
    if (rank.stripe === 'degree') return false;
    return rank.program === 'mini_tiger' || rank.program === 'tiger' || rank.program === 'songahm';
  }

  function isDegreeBlackBelt(id) {
    var rank = rankOf(id);
    return !!(rank && rank.stripe === 'degree');
  }

  /** Red/Black and 1st–9th degree. Color belts are not on the competition ladder. */
  function countsTournamentCredit(id) {
    var rank = rankOf(id);
    if (!rank || rank.program !== 'songahm') return false;
    return rank.stripe === 'degree' || rank.stripe === 'red_black';
  }

  function checkedIn(attendance) {
    return attendance === 'attended' || attendance === 'checked_in' || attendance === 'present';
  }

  function absent(row) {
    return row.attendance === 'no_show' || row.attendance === 'absent' || row.testingStatus === 'no_show';
  }

  /** Attended, or a belt-test pass. A fail or a no-show does not promote. */
  function rankEligible(row) {
    if (absent(row)) return false;
    if (row.testingStatus === 'not_passed') return false;
    if (row.testingStatus === 'passed') return true;
    return checkedIn(row.attendance);
  }

  /** Tournament credit needs a check-in. A booking or a registration is not enough. */
  function tournamentEligible(row) {
    if (absent(row)) return false;
    return checkedIn(row.attendance);
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function addYears(iso, years) {
    var parts = String(iso || '').split('-');
    if (parts.length < 3) return '';
    return (Number(parts[0]) + years) + '-' + parts[1] + '-' + parts[2];
  }

  /** Legacy key "cycle" is weapons. A total-only row uses its total. */
  function midtermScore(row) {
    if (!row) return 0;
    if (row.total != null && row.total !== '') return Number(row.total) || 0;
    var weapons = row.weapons != null && row.weapons !== '' ? Number(row.weapons) : Number(row.cycle) || 0;
    return (Number(row.form) || 0) + weapons + (Number(row.spar) || 0);
  }

  function midtermPoints(rows) {
    return (rows || []).reduce(function (sum, row) { return sum + midtermScore(row); }, 0);
  }

  function tourChoices(canonicalId) {
    var rule = BLACK_BELT[canonicalId];
    if (!rule) return [];
    return rule.items.filter(function (item) { return item.kind === 'tournament'; }).map(function (item) {
      return { key: item.key, label: item.label };
    });
  }

  function countingTournaments(progress, rankStartedOn) {
    return ((progress && progress.tournaments) || []).filter(function (row) {
      if (!row || !row.date || !row.req) return false;
      if (rankStartedOn && row.date < rankStartedOn) return false;
      return row.division === 'champion';
    });
  }

  function blackBeltEligibility(input) {
    var id = input.canonicalId;
    var rule = BLACK_BELT[id];
    var progress = input.progress || {};
    if (!rule) {
      if (isDegreeBlackBelt(id)) {
        return {
          tracked: true,
          eligible: false,
          pass: null,
          points: midtermPoints(progress.midterms),
          pointsTarget: 0,
          items: [{ kind: 'instructor', label: 'No coded checklist for this degree.', met: false, detail: '' }],
          missing: ['No coded checklist for this degree.'],
        };
      }
      return { tracked: false, eligible: true, items: [], missing: [], points: 0, pointsTarget: 0 };
    }
    var points = midtermPoints(progress.midterms);
    var pointsTarget = 0;
    rule.items.forEach(function (item) { if (item.kind === 'points') pointsTarget = item.target; });
    var tours = countingTournaments(progress, input.rankStartedOn);
    var items = rule.items.map(function (item) {
      if (item.kind === 'note') return { kind: 'note', label: item.label, met: true, detail: '' };
      if (item.kind === 'instructor') return { kind: 'instructor', label: item.label, met: false, detail: 'No coded checklist.' };
      if (item.kind === 'classes') {
        var have = Number(progress.classes) || 0;
        return { kind: 'classes', label: item.label, met: have >= item.target, detail: have + ' of ' + item.target };
      }
      if (item.kind === 'stripes') {
        var stripes = progress.stripes || {};
        var earned = STRIPES.filter(function (stripe) { return stripes[stripe.key]; }).length;
        return { kind: 'stripes', label: item.label, met: earned >= 4, detail: earned + ' of 4', stripes: STRIPES.map(function (stripe) {
          return { key: stripe.key, label: stripe.label, met: !!stripes[stripe.key] };
        }) };
      }
      if (item.kind === 'registered') {
        return { kind: 'registered', label: item.label, met: progress.registered === true, detail: '' };
      }
      if (item.kind === 'team') {
        var team = String(progress.team || '').toLowerCase();
        var onTeam = team === 'adp' || team === 'legacy' || team === 'athlete development';
        return { kind: 'team', label: item.label, met: onTeam, detail: onTeam ? progress.team : 'Not on Athlete Development or Legacy' };
      }
      if (item.kind === 'years') {
        var due = input.rankStartedOn ? addYears(input.rankStartedOn, item.target) : '';
        var met = !!(input.rankStartedOn && input.asOf && input.asOf >= due);
        return { kind: 'years', label: item.label, met: met, detail: input.rankStartedOn ? 'In rank since ' + input.rankStartedOn : 'No rank-start date' };
      }
      if (item.kind === 'points') {
        return { kind: 'points', label: item.label, met: points >= item.target, detail: points + ' of ' + item.target };
      }
      if (item.kind === 'tournament') {
        var count = tours.filter(function (row) { return row.req === item.key; }).length;
        return { kind: 'tournament', key: item.key, label: item.label, met: count >= item.target, detail: count + ' of ' + item.target };
      }
      return { kind: item.kind, label: item.label, met: false, detail: '' };
    });
    var blocking = items.filter(function (item) { return item.kind !== 'note'; });
    var missing = blocking.filter(function (item) { return !item.met; }).map(function (item) { return item.label; });
    return {
      tracked: true,
      eligible: missing.length === 0,
      pass: rule.pass,
      points: points,
      pointsTarget: pointsTarget,
      items: items,
      missing: missing,
    };
  }

  function findPrior(rows, eventId, memberId) {
    var i;
    for (i = 0; i < (rows || []).length; i++) {
      if (rows[i].eventId === eventId && rows[i].memberId === memberId) return rows[i];
    }
    return null;
  }

  function applyRankOne(event, student, prior) {
    var visits = student.visits || [];
    if (!event.rankAdvancement) {
      return { changed: false, reason: 'not_rank_event', application: null, visits: visits };
    }
    if (!rankEligible(student)) {
      return { changed: false, reason: 'not_attended', application: null, visits: visits };
    }
    var existing = findPrior(prior, event.id, student.memberId);
    if (existing) {
      return { changed: false, reason: 'already_applied', application: existing, visits: visits };
    }
    if (!rankOf(student.canonicalId)) {
      return { changed: false, reason: 'no_rank', application: null, visits: visits };
    }
    var toId = nextCanonical(student.canonicalId);
    if (!toId) {
      return { changed: false, reason: 'top_of_ladder', application: null, visits: visits };
    }
    if (countsTournamentCredit(student.canonicalId)) {
      var gate = blackBeltEligibility({
        canonicalId: student.canonicalId,
        asOf: event.date,
        rankStartedOn: student.rankStartedOn,
        progress: student.blackBelt || {},
      });
      if (!gate.eligible) {
        return { changed: false, reason: 'not_eligible', application: null, visits: visits, eligibility: gate };
      }
    }
    return {
      changed: true,
      reason: 'advanced',
      visits: visits,
      application: {
        eventId: event.id,
        memberId: student.memberId,
        fromCanonicalId: student.canonicalId,
        toCanonicalId: toId,
        fromLabel: rankLabel(student.canonicalId),
        toLabel: rankLabel(toId),
        progressSince: event.date,
      },
    };
  }

  function tournamentNote(id, matched) {
    if (matched) {
      var choice = tourChoices(id).filter(function (row) { return row.key === matched; })[0];
      return choice ? 'Matched to ' + choice.label + '.' : 'Matched to ' + matched + '.';
    }
    var req = requirementFor(id);
    var unset = 'Recorded as a tournament credit. The event has no class (in-school, C, B+, or AA) and no division, so this credit is not matched to a ladder line yet.';
    if (req && req.tournaments && req.tournaments.length) return unset;
    if (req && req.notes) return req.notes;
    return 'No coded tournament requirement on this degree.';
  }

  function recordTournament(event, student, prior) {
    if (!event.tournament) return { changed: false, reason: 'not_tournament', credit: null };
    if (!tournamentEligible(student)) return { changed: false, reason: 'not_attended', credit: null };
    if (!countsTournamentCredit(student.canonicalId)) {
      return { changed: false, reason: 'not_black_belt', credit: null };
    }
    var existing = findPrior(prior, event.id, student.memberId);
    if (existing) return { changed: false, reason: 'already_recorded', credit: existing };
    var started = student.rankStartedOn || null;
    var onOrAfter = !!(started && event.date >= started);
    var reqKey = student.tournamentReq || '';
    var division = student.tournamentDivision || '';
    var recreational = division === 'recreational';
    var matched = (onOrAfter && !recreational && division === 'champion' && reqKey) ? reqKey : null;
    var counted = !!(onOrAfter && !recreational);
    var reason = !started ? 'no_rank_start' : (!onOrAfter ? 'before_rank_start' : (recreational ? 'recreational' : 'recorded'));
    var req = requirementFor(student.canonicalId);
    var note = recreational
      ? 'Recreational division does not count toward rank.'
      : (!onOrAfter
        ? (started ? 'This tournament is before the rank-start date, so it does not count.' : 'No rank-start date is on file, so this tournament does not count.')
        : tournamentNote(student.canonicalId, matched));
    return {
      changed: true,
      reason: reason,
      credit: {
        eventId: event.id,
        memberId: student.memberId,
        canonicalId: student.canonicalId,
        attendedOn: event.date,
        rankStartedOn: started,
        counted: counted,
        matchedRequirement: matched,
        classSet: !!reqKey,
        divisionSet: division === 'champion' || division === 'recreational',
        division: division || null,
        requirementLabels: req ? req.tournaments.slice() : [],
        note: note,
      },
    };
  }

  function applyEvent(input) {
    var event = input.event || {};
    var prior = input.prior || { ranks: [], tournaments: [] };
    var ranks = (prior.ranks || []).slice();
    var tournaments = (prior.tournaments || []).slice();
    var results = [];
    (input.students || []).forEach(function (student) {
      var rank = applyRankOne(event, student, ranks);
      if (rank.application && rank.changed) ranks.push(rank.application);
      var tourney = recordTournament(event, student, tournaments);
      if (tourney.credit && tourney.changed) tournaments.push(tourney.credit);
      results.push({
        memberId: student.memberId,
        rank: rank,
        tournament: tourney,
        visitsKept: (student.visits || []).length,
      });
    });
    return {
      ranks: ranks,
      tournaments: tournaments,
      results: results,
      persisted: false,
      charges: false,
    };
  }

  function promotionCredits(visits, options) {
    var opts = options || {};
    var since = opts.progressSince || null;
    var program = opts.program || null;
    var privateClasses = opts.privateLessonClasses == null ? PRIVATE_PLACEHOLDER : Number(opts.privateLessonClasses);
    var total = 0;
    (visits || []).forEach(function (row) {
      if (!row) return;
      if (row.status !== 'present' && row.status !== 'attended') return;
      if (row.trial) return;
      if (row.membershipStartedOn && row.date < row.membershipStartedOn) return;
      if (since && row.date < since) return;
      var creditProgram = row.creditProgram || row.program;
      if (creditProgram && program && creditProgram !== program) return;
      if (row.kind === 'private') {
        if (isFinite(privateClasses) && privateClasses > 0) total += privateClasses;
        return;
      }
      var weight = Number(row.weight);
      if (!isFinite(weight) || weight <= 0) return;
      total += weight;
    });
    return {
      credits: Math.round(total * 100) / 100,
      kept: (visits || []).length,
    };
  }

  function latestOnOrBefore(dates, asOf) {
    var best = null;
    (dates || []).forEach(function (day) {
      if (day && day <= asOf && (best == null || day > best)) best = day;
    });
    return best;
  }

  function confirmedCycleStartsOf(input) {
    var source = input || {};
    if (Object.prototype.hasOwnProperty.call(source, 'confirmedCycleStarts')) {
      return source.confirmedCycleStarts || null;
    }
    var schedule = testingCycleSchedule();
    return schedule.confirmed ? schedule.confirmedStarts : null;
  }

  function effectiveProgressSince(input) {
    var source = input || {};
    var confirmed = confirmedCycleStartsOf(source);
    var cycle = null;
    if (confirmed && confirmed.length && resetsOnTestingCycle(source.canonicalId)) {
      cycle = latestOnOrBefore(confirmed, source.asOf);
    }
    var rankSince = source.rankEventSince || null;
    var since = rankSince;
    if (cycle && (!since || cycle > since)) since = cycle;
    return {
      since: since,
      cycleApplied: !!cycle,
      rankEventApplied: !!rankSince,
      reason: confirmed && confirmed.length ? 'confirmed_dates' : 'testing_dates_unconfirmed',
    };
  }

  function curriculumCycles() {
    return CURRICULUM.map(function (row) {
      return {
        cycleNo: row.cycleNo,
        theme: row.theme,
        motto: row.motto,
        startOn: row.startOn,
        testOn: row.testOn,
      };
    });
  }

  function testingCycles() {
    return TESTING_CYCLES.map(function (row) {
      return {
        cycleNo: row.cycleNo,
        of: 5,
        label: row.cycleNo + '/5',
        startOn: row.startOn,
        testFriday: row.testFriday,
        testSaturday: row.testSaturday,
      };
    });
  }

  function testingCycleSchedule() {
    var cycles = curriculumCycles();
    var cycle6 = null;
    cycles.forEach(function (row) {
      if (row.cycleNo === 6 && row.startOn === '2026-10-19') cycle6 = row;
    });
    var testing = testingCycles();
    var starts = testing.map(function (row) { return row.startOn; });
    starts.push(NEXT_TESTING_CYCLE_START);
    return {
      statedPerYear: 5,
      confirmed: true,
      confirmedStarts: starts,
      testingCycles: testing,
      nextCycleStartOn: NEXT_TESTING_CYCLE_START,
      curriculumPerYear: 6,
      curriculumCount: cycles.length,
      curriculum: cycles,
      curriculumCycle6TestOn: cycle6 ? cycle6.testOn : null,
      participationCycle6TestOn: '2026-12-14',
      note: 'Mike confirmed 5 testing cycles for 2027. Each cycle starts the Monday after the previous test weekend. Color-belt promotion attendance resets on those Mondays and on the Monday the next cycle begins. Degree black belts do not reset. Go Ninja, Legacy, and instructor collars are not on this rule. Check-in history is kept. The curriculum calendar still has six 8-week cycles, and cycle 6 is kept. 2026-12-14 is the 2027 curriculum-year start, not a testing-cycle start. The participation report lists Cycle 6 on 2026-12-14. The curriculum belt test for that cycle is 2026-12-12.',
    };
  }

  function privateLessonClasses(setting) {
    if (setting == null || setting === '') {
      return { ok: true, value: PRIVATE_PLACEHOLDER, placeholder: true };
    }
    var n = Number(setting);
    if (!isFinite(n) || n < 0 || n > 20) {
      return { ok: false, value: PRIVATE_PLACEHOLDER, placeholder: true };
    }
    return { ok: true, value: Math.round(n * 100) / 100, placeholder: false };
  }

  function canonicalForPerson(person) {
    if (!person) return null;
    if (person.canonicalId && RANKS[person.canonicalId]) return person.canonicalId;
    var code = person.programCode || '';
    var key = String(person.rankKey || '');
    if (key === 'yellow') return 'songahm.yellow';
    if (key === 'orange' && code === 'songahm') return 'songahm.orange';
    if (key === 'green_recommended') return 'songahm.green_recommended';
    if (key === 'green_decided') return 'songahm.green_decided';
    if (key === 'camo_recommended') return 'songahm.camo_recommended';
    if (key === 'camo_decided') return 'songahm.camo_decided';
    if (key === 'red_black' || key === 'red/black') return 'songahm.red_black';
    if (/^bb[1-9]$/.test(key)) return 'songahm.' + key;
    if (key === 'turtle') return 'tiger.ara';
    if (key === 'white' || key === '') {
      if (code === 'mini_tiger') return 'mini_tiger.white';
      if (code === 'tiger') return 'tiger.white';
      if (code === 'songahm' && person.rankId === 'black') return 'songahm.bb1';
      if (code === 'songahm' && person.belt === 'Yellow') return 'songahm.yellow';
    }
    if (code === 'songahm' && person.rankId === 'black') return 'songahm.bb1';
    if (code === 'mini_tiger' && (person.belt === 'White' || !key)) return 'mini_tiger.white';
    return null;
  }

  function personView(person, ledger) {
    if (!person) return null;
    var canonical = canonicalForPerson(person);
    var started = person.lastPromotionOn || person.rankStartedOn || null;
    var fromId = canonical;
    var progressSince = null;
    var advanced = false;
    ((ledger && ledger.ranks) || []).forEach(function (row) {
      if (!row || row.memberId !== person.id) return;
      fromId = fromId || row.fromCanonicalId;
      canonical = row.toCanonicalId;
      progressSince = row.progressSince;
      started = row.progressSince;
      advanced = true;
    });
    var tournaments = ((ledger && ledger.tournaments) || []).filter(function (row) {
      return row && row.memberId === person.id;
    });
    var earlier = Number(person.classes) || 0;
    var profiles = root.CrmScheduler && root.CrmScheduler.profiles;
    if (profiles && profiles[person.id] && profiles[person.id].credits != null) {
      earlier = Number(profiles[person.id].credits) || 0;
    }
    return {
      canonicalId: canonical,
      rankName: canonical ? rankName(canonical) : (person.belt || ''),
      rankLabel: canonical ? rankLabel(canonical) : (person.belt || ''),
      fromLabel: fromId ? rankLabel(fromId) : (person.belt || ''),
      advanced: advanced,
      progressSince: progressSince,
      rankStartedOn: started,
      earlierClasses: earlier,
      tournaments: tournaments,
    };
  }

  function editorHtml(input) {
    var esc = input.esc;
    var rankOn = input.rankAdvancement === true;
    var tourneyOn = input.tournament === true;
    var attendance = input.attendance || {};
    var people = (input.people || []).filter(function (row) {
      return row && row.role !== 'parent' && canonicalForPerson(row);
    });
    var rows = '';
    if (rankOn || tourneyOn) {
      rows = people.map(function (row) {
        var view = personView(row, { ranks: [], tournaments: [] });
        var on = attendance[row.id] === 'attended' || attendance[row.id] === 'checked_in' || attendance[row.id] === 'present';
        var school = row.school || '';
        var canon = canonicalForPerson(row);
        var picks = (input.tourneyPicks && input.tourneyPicks[row.id]) || {};
        var tour = '';
        if (tourneyOn && countsTournamentCredit(canon)) {
          var options = tourChoices(canon).map(function (choice) {
            return '<option value="' + esc(choice.key) + '"' + (picks.req === choice.key ? ' selected' : '') + '>' + esc(choice.label) + '</option>';
          }).join('');
          tour = '<div class="event-grid"><label>Requirement<select data-tour-req="1" data-person="' + esc(row.id) + '"><option value="">Not matched yet</option>' + options + '</select></label>' +
            '<label>Division<select data-tour-div="1" data-person="' + esc(row.id) + '">' +
            '<option value="">Not set</option>' +
            '<option value="champion"' + (picks.division === 'champion' ? ' selected' : '') + '>Champion (competitive)</option>' +
            '<option value="recreational"' + (picks.division === 'recreational' ? ' selected' : '') + '>Recreational</option>' +
            '</select></label></div>';
        }
        return '<div class="bb-attend"><label class="checkline"><input type="checkbox" data-attend="1" data-person="' + esc(row.id) + '"' + (on ? ' checked' : '') + '>' +
          esc(row.first + ' ' + row.last) + ' <span class="meta">' + esc(view.rankLabel) + (school ? ' · ' + esc(school) : '') + ' · ' + (on ? 'Attended' : 'Registered, not attended') + '</span></label>' + tour + '</div>';
      }).join('');
      rows = '<fieldset class="rank-attendance" id="event-attendance"><legend>Who attended</legend>' +
        '<p class="meta">Checked students were checked in. An unchecked name is only registered. A registration alone does not rank anyone up and does not record a tournament.</p>' +
        rows + '</fieldset>';
    }
    return '<fieldset class="rank-toggles" id="event-rank-toggles"><legend>Rank and tournaments</legend>' +
      '<label class="checkline"><input id="event-rank-advancement" type="checkbox"' + (rankOn ? ' checked' : '') + '>Rank advancement event</label>' +
      '<p class="meta">Students who attended move up one rank. Their promotion attendance starts over on this date. Earlier check-ins stay on the record. Running it again does not move them a second time.</p>' +
      '<label class="checkline"><input id="event-tournament" type="checkbox"' + (tourneyOn ? ' checked' : '') + '>Tournament</label>' +
      '<p class="meta">A black belt who was checked in can log which requirement this tournament fulfills. Champion division counts. Recreational does not. This toggle does not change a rank and does not reset attendance. A rank-advancement event does not move a black belt who is missing a requirement.</p>' +
      '<p class="meta">Preview only. Nothing is written to the studio database.</p>' +
      rows + '</fieldset>';
  }

  function resultHtml(view, esc) {
    if (!view) return '';
    var parts = [];
    if (view.advanced && view.progressSince) {
      var earlier = view.earlierClasses === 1 ? '1 earlier check-in stays on the record.' : esc(view.earlierClasses) + ' earlier check-ins stay on the record.';
      parts.push('<p><strong>Rank advancement</strong></p>' +
        '<p>' + esc(view.fromLabel) + ' → ' + esc(view.rankLabel) + '</p>' +
        '<p>This move is from the rank-advancement toggle. Promotion attendance restarted on ' + esc(view.progressSince) + '. ' + earlier + '</p>');
    }
    (view.tournaments || []).forEach(function (row) {
      var state = row.counted ? 'Counts toward the competition requirement.' : 'Does not count.';
      var labels = (row.requirementLabels || []).join('; ');
      parts.push('<p><strong>Tournament</strong> · ' + esc(row.attendedOn) + '</p>' +
        '<p>This credit is from the tournament toggle. That toggle does not change a rank and does not reset attendance. ' + esc(state) + ' ' + esc(row.note) + (labels ? ' Requirement on file: ' + esc(labels) + '.' : '') + '</p>');
    });
    if (!parts.length) return '';
    return '<article class="card" id="rank-event-result">' + parts.join('') +
      '<p class="meta">Preview only. Nothing was written to the studio database.</p></article>';
  }

  function blackBeltPanelHtml(input) {
    var esc = input.esc;
    var gate = blackBeltEligibility({
      canonicalId: input.canonicalId,
      asOf: input.asOf,
      rankStartedOn: input.rankStartedOn,
      progress: input.progress || {},
    });
    if (!gate.tracked) return '';
    var progress = input.progress || {};
    var lines = (gate.items || []).map(function (item) {
      if (item.kind === 'note') return '<li class="meta">' + esc(item.label) + '</li>';
      var mark = item.met ? '✓' : '○';
      var extra = '';
      if (item.stripes) {
        extra = '<ul>' + item.stripes.map(function (stripe) {
          return '<li>' + (stripe.met ? '✓' : '○') + ' ' + esc(stripe.label) + '</li>';
        }).join('') + '</ul>';
      }
      return '<li>' + mark + ' ' + esc(item.label) + (item.detail ? ' <span class="meta">' + esc(item.detail) + '</span>' : '') + extra + '</li>';
    }).join('');
    var status = gate.eligible
      ? 'Eligible. A rank-advancement event can move this student one step.'
      : 'Not eligible. A rank-advancement event will not change this rank.';
    var current = rankLabel(input.canonicalId);
    var history = (progress.midterms || []).slice().sort(function (a, b) {
      return String(a.date || '').localeCompare(String(b.date || ''));
    }).map(function (row) {
      var split = row.total == null || row.total === '';
      var weapons = split ? (row.weapons != null && row.weapons !== '' ? Number(row.weapons) : Number(row.cycle) || 0) : null;
      var line = split
        ? 'Form ' + (Number(row.form) || 0) + '/4 · Weapons ' + weapons + '/2 · Sparring ' + (Number(row.spar) || 0) + '/4 · ' + midtermScore(row) + ' of 10'
        : 'Total only · ' + midtermScore(row) + ' of 10';
      return '<li><strong>' + esc(row.date || '') + '</strong> <span>' + esc(line) + '</span>' + (row.note ? ' <span class="meta">' + esc(row.note) + '</span>' : '') + '</li>';
    }).join('');
    var target = gate.pointsTarget ? ' of ' + esc(gate.pointsTarget) : '';
    var choices = tourChoices(input.canonicalId).map(function (choice) {
      return '<option value="' + esc(choice.key) + '">' + esc(choice.label) + '</option>';
    }).join('');
    var logged = countingTournaments(progress, input.rankStartedOn).map(function (row) {
      return '<li>' + esc(row.date) + ' · ' + esc(row.name || 'Tournament') + ' · ' + esc(row.req) + ' · Champion</li>';
    }).join('') || '<li class="meta">No Champion-division tournaments on or after the rank-start date.</li>';
    return '<section class="card" id="bb-midterm-profile"><h2>Midterm scores</h2>' +
      '<p class="meta">On this profile. An in-house evaluation, not a tournament and not the rank test. Form 0–4, Weapons 0–2, Sparring 0–4. Each score is out of 10 and adds to the running total. Preview only.</p>' +
      '<p><strong id="bb-running">' + esc(gate.points) + target + '</strong> running midterm points' + (gate.pointsTarget ? ' toward this rank' : '') + '</p>' +
      (history ? '<ul id="bb-midterm-history">' + history + '</ul>' : '<p class="meta">No midterms on this profile yet.</p>') +
      '<div class="event-grid"><label>Date<input id="bb-mt-date" type="date" value="' + esc(input.asOf || '') + '"></label>' +
      '<label>Form /4<input id="bb-mt-form" inputmode="numeric" value="0"></label>' +
      '<label>Weapons /2<input id="bb-mt-weapons" inputmode="numeric" value="0"></label>' +
      '<label>Sparring /4<input id="bb-mt-spar" inputmode="numeric" value="0"></label></div>' +
      '<p id="bb-mt-live">This midterm totals 0 of 10.</p>' +
      '<button type="button" class="big" data-act="bb-midterm-add" data-id="' + esc(input.personId) + '">Add midterm score</button></section>' +
      '<section class="card" id="bb-eligibility"><h2>Black belt eligibility</h2>' +
      '<p><strong>' + esc(current) + '</strong></p>' +
      '<p id="bb-eligibility-status">' + esc(status) + (gate.pass ? ' Pass score ' + esc(gate.pass) + '.' : '') + '</p>' +
      '<ul class="cycle-list">' + lines + '</ul>' +
      '<h3>Tournament log</h3><ul>' + logged + '</ul>' +
      (choices ? '<div class="event-grid"><label>Requirement<select id="bb-tour-req"><option value="">Choose</option>' + choices + '</select></label>' +
        '<label>Division<select id="bb-tour-div"><option value="champion">Champion (competitive)</option><option value="recreational">Recreational</option></select></label>' +
        '<label>Date<input id="bb-tour-date" type="date" value="' + esc(input.asOf || '') + '"></label>' +
        '<label>Name<input id="bb-tour-name" value="" placeholder="Sample tournament"></label>' +
        '<label>City<input id="bb-tour-city" value="" placeholder="Waunakee"></label></div>' +
        '<button type="button" class="big" data-act="bb-tour-add" data-id="' + esc(input.personId) + '">Add tournament</button>' : '') +
      '<p class="meta">Only Champion division on or after the rank-start date counts. Preview only. Nothing is written to the studio database.</p></section>';
  }

  function sampleBlackBeltProgress(id) {
    var samples = {
      skyler: { midterms: [{ date: '2025-10-18', total: 8, note: 'Older total-only row' }] },
      devon: {
        midterms: [
          { date: '2025-06-14', total: 7, note: 'Older total-only row' },
          { date: '2025-10-11', form: 2, weapons: 1, spar: 2 },
        ],
      },
      sloane: {
        team: 'legacy',
        midterms: [
          { date: '2024-05-04', total: 9, note: 'Older total-only row' },
          { date: '2024-10-19', form: 4, weapons: 2, spar: 3 },
          { date: '2025-03-08', form: 4, weapons: 2, spar: 4 },
          { date: '2025-08-16', form: 3, weapons: 1, spar: 4 },
        ],
      },
    };
    var seed = samples[id] || {};
    return {
      midterms: (seed.midterms || []).map(function (row) { return Object.assign({}, row); }),
      tournaments: [],
      stripes: {},
      registered: false,
      team: seed.team || '',
      classes: 0,
    };
  }

  function sortBlackBelts(rows, mode) {
    var list = (rows || []).slice();
    function nameKey(row) {
      return String(row.last || '').toLowerCase() + '\n' + String(row.first || '').toLowerCase();
    }
    list.sort(function (a, b) {
      if (mode === 'points-desc' || mode === 'points-asc') {
        var diff = (Number(a.points) || 0) - (Number(b.points) || 0);
        if (diff) return mode === 'points-desc' ? -diff : diff;
      }
      var an = nameKey(a);
      var bn = nameKey(b);
      if (an < bn) return -1;
      if (an > bn) return 1;
      return 0;
    });
    return list;
  }

  function blackBeltListHtml(input) {
    var esc = input.esc;
    var rows = input.rows || [];
    // Group by black-belt rank (Red/Black, then 1st–9th Degree), ordered by the
    // Songahm ladder; split each rank into its schools; highest points first.
    var order = ORDER.songahm || [];
    function rankIndex(canon) {
      var i = order.indexOf(canon);
      return i < 0 ? 999 : i;
    }
    var byRank = {};
    var rankSeen = [];
    rows.forEach(function (row) {
      var canon = row.rank || '';
      if (!byRank[canon]) { byRank[canon] = []; rankSeen.push(canon); }
      byRank[canon].push(row);
    });
    rankSeen.sort(function (a, b) { return rankIndex(a) - rankIndex(b); });
    var groups = rankSeen.map(function (canon) {
      var list = byRank[canon];
      var title = rankName(canon) || (list[0] && list[0].rankLabel) || 'Black belt';
      var bySchool = {};
      var schoolSeen = [];
      list.forEach(function (row) {
        var s = row.school || '—';
        if (!bySchool[s]) { bySchool[s] = []; schoolSeen.push(s); }
        bySchool[s].push(row);
      });
      schoolSeen.sort();
      var schoolBlocks = schoolSeen.map(function (s) {
        var people = sortBlackBelts(bySchool[s], 'points-desc');
        var rowsHtml = people.map(function (row) {
          return '<button type="button" class="rowbtn" data-act="open" data-id="' + esc(row.id) + '"><span><strong>' + esc(row.first + ' ' + row.last) + '</strong></span><strong>' + esc(row.points) + ' pts</strong></button>';
        }).join('');
        return '<div class="bb-school"><p class="bb-school-name">' + esc(s) + '</p><div class="stack">' + rowsHtml + '</div></div>';
      }).join('');
      return '<div class="bb-rank-group"><h3 class="bb-rank-title">' + esc(title) + ' <span class="bb-count">' + list.length + '</span></h3>' + schoolBlocks + '</div>';
    }).join('');
    return '<section class="card" id="black-belt-list"><h2>Black belt progress</h2>' +
      '<p class="meta">Grouped by rank, then by school. Each row shows the student\'s running midterm points. Sample names only. Preview only.</p>' +
      (groups || '<p class="quiet">No black belts in this preview.</p>') + '</section>';
  }

  function cycleCardHtml(esc) {
    var schedule = testingCycleSchedule();
    var testing = (schedule.testingCycles || []).map(function (row) {
      return '<li data-cycle="' + row.cycleNo + '" data-start="' + esc(row.startOn) + '" data-test-friday="' + esc(row.testFriday) + '" data-test-saturday="' + esc(row.testSaturday) + '"><strong>' + esc(row.label) + '</strong> <span class="meta">starts Monday, ' + esc(longDate(row.startOn)) + ' · test weekend Friday-Saturday, ' + esc(weekendLabel(row.testFriday, row.testSaturday)) + '</span></li>';
    }).join('');
    var curriculum = schedule.curriculum.filter(function (row) {
      return row.startOn >= '2026-01-12' && row.startOn < '2026-12-14';
    }).map(function (row) {
      return '<li data-curriculum="' + row.cycleNo + '"><strong>Cycle ' + row.cycleNo + ' · ' + esc(row.theme) + '</strong> <span class="meta">starts ' + esc(row.startOn) + ' · curriculum belt test ' + esc(row.testOn) + '</span></li>';
    }).join('');
    return '<section class="card" id="testing-cycle-card"><h2>Testing cycles</h2>' +
      '<p>Five testing cycles for 2027. Color-belt promotion attendance resets on each Monday start. Check-in history stays.</p>' +
      '<ul class="cycle-list" id="testing-cycle-list">' + testing + '</ul>' +
      '<p class="meta">The next testing cycle starts Monday, ' + esc(longDate(schedule.nextCycleStartOn)) + '.</p>' +
      '<p class="meta">Color belts on this reset: Mini Tigers, Tigers, Songahm color belts, and Red/Black. Degree black belts (1st through 9th) keep their promotion attendance across a cycle. Go Ninja, Legacy, and instructor collars are not on this rule.</p>' +
      '<h3>Curriculum calendar</h3>' +
      '<p class="meta">Six life-skill cycles: Discipline, Belief, Communication, Respect, Self-Esteem, and Honesty. This is the curriculum calendar, not the testing cycles. Cycle 6 stays.</p>' +
      '<ul class="cycle-list" id="curriculum-cycle-list">' + curriculum + '</ul>' +
      '<p class="meta">The 2027 curriculum year still starts Monday, December 14, 2026 (2026-12-14). That date is the curriculum calendar. It is not a testing-cycle start. The curriculum belt test for cycle 6 is ' + esc(schedule.curriculumCycle6TestOn) + '. The participation report lists Cycle 6 on ' + esc(schedule.participationCycle6TestOn) + '.</p>' +
      '<p class="meta">Preview only. Nothing is written to the studio database.</p></section>';
  }

  function privateLessonHtml(esc, setting, opts) {
    var parsed = privateLessonClasses(setting);
    var shown = String(parsed.value);
    var live = opts && opts.live;
    var label = parsed.placeholder
      ? 'Placeholder: 1 class per private lesson until a staff member sets it.'
      : 'One private lesson counts as ' + parsed.value + ' class attendance' + (parsed.value === 1 ? '' : 's') + '.';
    // The note tells the truth for the mode. In the sandbox it is preview-only.
    // In live mode the backend owns the value (PATCH /v1/rank-events/private-lesson),
    // which only persists once RANK_EVENT_APPLY_ENABLED is on — so until then a live
    // edit is still validated-but-not-saved.
    var note = live
      ? 'A regular class still counts as its own credit. Saved to the live studio when private-lesson editing is enabled; otherwise this is validated only.'
      : 'A regular class still counts as its own credit. Preview only. This number is not saved to the studio database.';
    return '<section class="card" id="private-lesson-credit"><h2>Private lessons</h2>' +
      '<p>' + esc(label) + '</p>' +
      '<label>Classes one private lesson is worth<input id="private-lesson-classes" inputmode="decimal" placeholder="1" value="' + esc(shown) + '"></label>' +
      '<p class="meta" id="private-lesson-preview">' + esc(note) + '</p></section>';
  }

  function eventBadges(row, esc) {
    var html = '';
    if (row && row.rankAdvancement) html += '<span class="badge portal">Rank advancement</span>';
    if (row && row.tournament) html += '<span class="badge portal">Tournament</span>';
    return html;
  }

  var api = {
    nextCanonical: nextCanonical,
    rankName: rankName,
    rankLabel: rankLabel,
    rankOf: rankOf,
    resetsOnTestingCycle: resetsOnTestingCycle,
    isDegreeBlackBelt: isDegreeBlackBelt,
    countsTournamentCredit: countsTournamentCredit,
    rankEligible: rankEligible,
    tournamentEligible: tournamentEligible,
    applyRankOne: applyRankOne,
    recordTournament: recordTournament,
    applyEvent: applyEvent,
    promotionCredits: promotionCredits,
    effectiveProgressSince: effectiveProgressSince,
    curriculumCycles: curriculumCycles,
    testingCycleSchedule: testingCycleSchedule,
    privateLessonClasses: privateLessonClasses,
    requirementFor: requirementFor,
    blackBeltEligibility: blackBeltEligibility,
    midtermScore: midtermScore,
    midtermPoints: midtermPoints,
    tourChoices: tourChoices,
    blackBeltPanelHtml: blackBeltPanelHtml,
    sampleBlackBeltProgress: sampleBlackBeltProgress,
    sortBlackBelts: sortBlackBelts,
    blackBeltListHtml: blackBeltListHtml,
    canonicalForPerson: canonicalForPerson,
    personView: personView,
    editorHtml: editorHtml,
    resultHtml: resultHtml,
    cycleCardHtml: cycleCardHtml,
    privateLessonHtml: privateLessonHtml,
    eventBadges: eventBadges,
    PRIVATE_LESSON_PLACEHOLDER: PRIVATE_PLACEHOLDER,
  };
  root.CrmRankEvents = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
