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
 * Testing cycles: Mike said 5 per year. The curriculum calendar in cycles.ts
 * is still six 8-week cycles, and cycle 6 is kept. No confirmed list of five
 * dates is in the repo, so a cycle boundary does not move the counter until
 * those dates are confirmed.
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
  var REQUIREMENTS = {
    'songahm.red_black': {
      nextRank: '1st Degree Black Belt',
      tournaments: ['LVLUP in-school tournament'],
      notes: null,
    },
    'songahm.bb1': {
      nextRank: '2nd Degree Black Belt',
      tournaments: ['Class B+ x1', 'Class C (in-school) x1', 'Champion division'],
      notes: null,
    },
    'songahm.bb2': {
      nextRank: '3rd Degree Black Belt',
      tournaments: ['Class B+ ATA x1', 'Class C x2', 'Champion division'],
      notes: null,
    },
    'songahm.bb3': {
      nextRank: '4th Degree Black Belt',
      tournaments: ['Class AA (Nationals/Worlds) x1', 'Class C+ x2'],
      notes: null,
    },
    'songahm.bb4': {
      nextRank: '5th Degree Black Belt',
      tournaments: [],
      notes: 'Set with the instructor. No coded requirements.',
    },
  };

  var THEMES = [
    ['Discipline', 'Do the right thing even when it is hard.'],
    ['Belief', 'Believe you can, then train like it.'],
    ['Communication', 'Say it clearly and listen all the way.'],
    ['Respect', 'Respect yourself, your partners, and the school.'],
    ['Self-Esteem', 'Know your worth and keep growing.'],
    ['Honesty', 'Tell the truth and own the work.'],
  ];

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

  function requirementFor(id) {
    return REQUIREMENTS[id] || null;
  }

  function tournamentNote(id) {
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
    var counted = !!(started && onOrAfter);
    var reason = !started ? 'no_rank_start' : (onOrAfter ? 'recorded' : 'before_rank_start');
    var req = requirementFor(student.canonicalId);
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
        matchedRequirement: null,
        classSet: false,
        divisionSet: false,
        requirementLabels: req ? req.tournaments.slice() : [],
        note: counted || reason === 'before_rank_start' || reason === 'no_rank_start'
          ? (reason === 'recorded' ? tournamentNote(student.canonicalId) : (reason === 'before_rank_start'
            ? 'This tournament is before the rank-start date, so it does not count.'
            : 'No rank-start date is on file, so this tournament does not count.'))
          : tournamentNote(student.canonicalId),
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

  function effectiveProgressSince(input) {
    var confirmed = input.confirmedCycleStarts || null;
    var cycle = null;
    if (confirmed && confirmed.length && resetsOnTestingCycle(input.canonicalId)) {
      cycle = latestOnOrBefore(confirmed, input.asOf);
    }
    var rankSince = input.rankEventSince || null;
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

  function testingCycleSchedule() {
    var cycles = curriculumCycles();
    var cycle6 = null;
    cycles.forEach(function (row) {
      if (row.cycleNo === 6 && row.startOn === '2026-10-19') cycle6 = row;
    });
    return {
      statedPerYear: 5,
      confirmed: false,
      confirmedStarts: null,
      curriculumPerYear: 6,
      curriculumCount: cycles.length,
      curriculum: cycles,
      curriculumCycle6TestOn: cycle6 ? cycle6.testOn : null,
      participationCycle6TestOn: '2026-12-14',
      note: 'Mike said 5 testing cycles per year. The curriculum calendar still has six 8-week cycles, and cycle 6 is kept. No list of five testing dates is in the repo, so color-belt attendance does not reset on a cycle boundary until those dates are confirmed. Curriculum themes are unchanged. The participation report lists Cycle 6 on 2026-12-14. The curriculum belt test for that cycle is 2026-12-12.',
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
        return '<label class="checkline"><input type="checkbox" data-attend="1" data-person="' + esc(row.id) + '"' + (on ? ' checked' : '') + '>' +
          esc(row.first + ' ' + row.last) + ' <span class="meta">' + esc(view.rankLabel) + (school ? ' · ' + esc(school) : '') + ' · ' + (on ? 'Attended' : 'Registered, not attended') + '</span></label>';
      }).join('');
      rows = '<fieldset class="rank-attendance" id="event-attendance"><legend>Who attended</legend>' +
        '<p class="meta">Checked students were checked in. An unchecked name is only registered. A registration alone does not rank anyone up and does not record a tournament.</p>' +
        rows + '</fieldset>';
    }
    return '<fieldset class="rank-toggles" id="event-rank-toggles"><legend>Rank and tournaments</legend>' +
      '<label class="checkline"><input id="event-rank-advancement" type="checkbox"' + (rankOn ? ' checked' : '') + '>Rank advancement event</label>' +
      '<p class="meta">Students who attended move up one rank. Their promotion attendance starts over on this date. Earlier check-ins stay on the record. Running it again does not move them a second time.</p>' +
      '<label class="checkline"><input id="event-tournament" type="checkbox"' + (tourneyOn ? ' checked' : '') + '>Tournament</label>' +
      '<p class="meta">A black belt who was checked in gets one tournament credit toward the requirement already on their rank. This does not change a rank and does not reset attendance. Class and division are not on the event yet, so the credit is not matched to a ladder line.</p>' +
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

  function cycleCardHtml(esc) {
    var schedule = testingCycleSchedule();
    var rows = schedule.curriculum.filter(function (row) {
      return row.startOn >= '2026-01-01' && row.startOn <= '2026-12-14';
    }).map(function (row) {
      return '<li><strong>Cycle ' + row.cycleNo + ' · ' + esc(row.theme) + '</strong> <span class="meta">starts ' + esc(row.startOn) + ' · belt test ' + esc(row.testOn) + '</span></li>';
    }).join('');
    return '<section class="card" id="testing-cycle-card"><h2>Testing cycles</h2>' +
      '<p>Mike said 5 testing cycles a year. This curriculum calendar still has 6 cycles, and cycle 6 stays. The five testing dates are not confirmed, so color-belt attendance does not reset on a cycle boundary yet.</p>' +
      '<p class="meta">Color belts for that reset, once the dates are confirmed: Mini Tigers, Tigers, Songahm color belts, and Red/Black. Degree black belts keep their promotion attendance across a cycle. Check-in rows are not deleted.</p>' +
      '<ul class="cycle-list">' + rows + '</ul>' +
      '<p class="meta">Date mismatch: the curriculum belt test for cycle 6 is ' + esc(schedule.curriculumCycle6TestOn) + '. The participation report lists Cycle 6 on ' + esc(schedule.participationCycle6TestOn) + '.</p>' +
      '<p class="meta">Dates are the curriculum calendar. They are not edited here.</p></section>';
  }

  function privateLessonHtml(esc, setting) {
    var parsed = privateLessonClasses(setting);
    var shown = String(parsed.value);
    var label = parsed.placeholder
      ? 'Placeholder: 1 class per private lesson until a staff member sets it.'
      : 'One private lesson counts as ' + parsed.value + ' class attendance' + (parsed.value === 1 ? '' : 's') + '.';
    return '<section class="card" id="private-lesson-credit"><h2>Private lessons</h2>' +
      '<p>' + esc(label) + '</p>' +
      '<label>Classes one private lesson is worth<input id="private-lesson-classes" inputmode="decimal" placeholder="1" value="' + esc(shown) + '"></label>' +
      '<p class="meta" id="private-lesson-preview">A regular class still counts as its own credit. Preview only. This number is not saved to the studio database.</p></section>';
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
