/* Staff studio tools. Demo data lives in this file. Live mode posts the same actions to /v1/studio. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CrmStudio = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var CATALOG = JSON.parse('{"passPct":70,"feeModel":"included_2027","beltTestFeeCents":0,"schools":[{"id":"waunakee","brand":"lvlup","name":"LVLUP Waunakee","short":"Waunakee","qr":"WAUNAKEE","active":140,"trials":6,"attendance":18,"collectedCents":2400000,"draftsCents":800000},{"id":"verona","brand":"lvlup","name":"LVLUP Verona","short":"Verona","qr":"VERONA","active":110,"trials":5,"attendance":13,"collectedCents":1900000,"draftsCents":600000},{"id":"eastmad","brand":"lvlup","name":"LVLUP East Madison","short":"East Madison","qr":"EASTMAD","active":90,"trials":4,"attendance":11,"collectedCents":1600000,"draftsCents":500000},{"id":"deforest","brand":"lvlup","name":"LVLUP DeForest","short":"DeForest","qr":"DEFOREST","active":70,"trials":2,"attendance":8,"collectedCents":900000,"draftsCents":300000},{"id":"goninjaW","brand":"goninja","name":"Go Ninja Waunakee","short":"Go Ninja Waunakee","qr":"GNW","active":48,"trials":3,"attendance":7,"collectedCents":420000,"draftsCents":80000},{"id":"goninjaV","brand":"goninja","name":"Go Ninja Verona","short":"Go Ninja Verona","qr":"GNV","active":36,"trials":2,"attendance":5,"collectedCents":300000,"draftsCents":70000}],"people":[{"id":"morgan","first":"Morgan","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Yellow","school":"waunakee","plan":"Core","classes":24,"classesNeed":24,"rankAwardedOn":"2026-08-15","daysNeed":60,"lastCheckIn":"2026-11-26","stripes":0,"stripesNeed":3},{"id":"riley","first":"Riley","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Yellow","school":"waunakee","plan":"Core","classes":22,"classesNeed":24,"rankAwardedOn":"2026-09-01","daysNeed":60,"lastCheckIn":"2026-11-26","stripes":2,"stripesNeed":3},{"id":"parker","first":"Parker","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Orange","school":"waunakee","plan":"Core","classes":8,"classesNeed":24,"rankAwardedOn":"2026-11-01","daysNeed":60,"lastCheckIn":"2026-11-18","stripes":0,"stripesNeed":3},{"id":"rowan","first":"Rowan","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Camo","school":"waunakee","plan":"Core","classes":10,"classesNeed":24,"rankAwardedOn":"2026-10-01","daysNeed":60,"lastCheckIn":"2026-11-05","stripes":1,"stripesNeed":3},{"id":"casey","first":"Casey","last":"Sample","role":"lead","status":"lead","program":"Taekwondo","belt":"New","school":"waunakee","plan":"Trial","classes":1,"classesNeed":8,"rankAwardedOn":"2026-11-20","daysNeed":30,"lastCheckIn":"2026-11-25","stripes":0,"stripesNeed":1},{"id":"harper","first":"Harper","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Green","school":"eastmad","plan":"Core","classes":24,"classesNeed":24,"rankAwardedOn":"2026-08-01","daysNeed":60,"lastCheckIn":"2026-11-27","stripes":1,"stripesNeed":3},{"id":"finley","first":"Finley","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"White","school":"eastmad","plan":"Core","classes":4,"classesNeed":16,"rankAwardedOn":"2026-10-20","daysNeed":45,"lastCheckIn":"2026-11-12","stripes":0,"stripesNeed":3},{"id":"sage","first":"Sage","last":"Sample","role":"lead","status":"lead","program":"Taekwondo","belt":"New","school":"eastmad","plan":"Trial","classes":0,"classesNeed":8,"rankAwardedOn":"2026-11-24","daysNeed":30,"lastCheckIn":"2026-11-26","stripes":0,"stripesNeed":1},{"id":"blake","first":"Blake","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Red","school":"verona","plan":"ADP","classes":30,"classesNeed":30,"rankAwardedOn":"2026-07-15","daysNeed":90,"lastCheckIn":"2026-11-24","stripes":0,"stripesNeed":1},{"id":"reese","first":"Reese","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Yellow","school":"verona","plan":"Core","classes":22,"classesNeed":24,"rankAwardedOn":"2026-09-10","daysNeed":60,"lastCheckIn":"2026-11-08","stripes":2,"stripesNeed":3},{"id":"elliot","first":"Elliot","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Orange","school":"verona","plan":"Core","classes":12,"classesNeed":24,"rankAwardedOn":"2026-10-01","daysNeed":60,"lastCheckIn":"2026-11-20","stripes":1,"stripesNeed":3},{"id":"hayden","first":"Hayden","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Camo","school":"deforest","plan":"Core","classes":24,"classesNeed":24,"rankAwardedOn":"2026-09-01","daysNeed":60,"lastCheckIn":"2026-11-25","stripes":0,"stripesNeed":3},{"id":"quinn","first":"Quinn","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Green","school":"deforest","plan":"Core","classes":23,"classesNeed":24,"rankAwardedOn":"2026-08-28","daysNeed":60,"lastCheckIn":"2026-11-04","stripes":1,"stripesNeed":3},{"id":"drew","first":"Drew","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"White","school":"deforest","plan":"Core","classes":6,"classesNeed":16,"rankAwardedOn":"2026-11-10","daysNeed":45,"lastCheckIn":"2026-11-19","stripes":0,"stripesNeed":3},{"id":"logan","first":"Logan","last":"Sample","role":"lead","status":"lead","program":"Taekwondo","belt":"New","school":"deforest","plan":"Trial","classes":1,"classesNeed":8,"rankAwardedOn":"2026-11-22","daysNeed":30,"lastCheckIn":"2026-11-22","stripes":0,"stripesNeed":1},{"id":"robin","first":"Robin","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"Yellow","school":"goninjaW","plan":"Movement","classes":12,"classesNeed":12,"rankAwardedOn":"2026-09-01","daysNeed":45,"lastCheckIn":"2026-11-26","stripes":0,"stripesNeed":2},{"id":"avery","first":"Avery","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"White","school":"goninjaW","plan":"Movement","classes":6,"classesNeed":12,"rankAwardedOn":"2026-10-15","daysNeed":45,"lastCheckIn":"2026-11-10","stripes":1,"stripesNeed":2},{"id":"cameron","first":"Cameron","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"Yellow","school":"goninjaW","plan":"Movement","classes":10,"classesNeed":12,"rankAwardedOn":"2026-10-01","daysNeed":45,"lastCheckIn":"2026-11-25","stripes":1,"stripesNeed":2},{"id":"noah","first":"Noah","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"White","school":"goninjaW","plan":"Movement","classes":3,"classesNeed":12,"rankAwardedOn":"2026-11-01","daysNeed":45,"lastCheckIn":"2026-11-06","stripes":0,"stripesNeed":2},{"id":"taylor","first":"Taylor","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"Orange","school":"goninjaV","plan":"Movement","classes":12,"classesNeed":12,"rankAwardedOn":"2026-08-01","daysNeed":45,"lastCheckIn":"2026-11-21","stripes":0,"stripesNeed":2},{"id":"jamie","first":"Jamie","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"White","school":"goninjaV","plan":"Movement","classes":7,"classesNeed":12,"rankAwardedOn":"2026-10-20","daysNeed":45,"lastCheckIn":"2026-11-13","stripes":0,"stripesNeed":2},{"id":"skyler","first":"Skyler","last":"Sample","role":"lead","status":"lead","program":"Go Ninja","belt":"New","school":"goninjaV","plan":"Trial","classes":1,"classesNeed":8,"rankAwardedOn":"2026-11-18","daysNeed":30,"lastCheckIn":"2026-11-18","stripes":0,"stripesNeed":1}],"quizzes":[{"id":"white-korean","program":"Taekwondo","belt":"White","cycle":"Respect","title":"White belt Korean counts","questions":[{"id":"wk1","prompt":"What is the Korean word for belt?","choices":["Dobok","Ti","Dojang"],"answer":1},{"id":"wk2","prompt":"Which word means three?","choices":["Hana","Dul","Set"],"answer":2},{"id":"wk3","prompt":"What is the training hall called?","choices":["Dojang","Dobok","Charyeot"],"answer":0}]},{"id":"yellow-stances","program":"Taekwondo","belt":"Yellow","cycle":"Foundation","title":"Yellow belt stances and blocks","questions":[{"id":"ys1","prompt":"What is the walking stance called?","choices":["Ap kubi","Ap chagi","Sonnal"],"answer":0},{"id":"ys2","prompt":"What is a low block called?","choices":["Eolgul makki","Arae makki","Dollyo chagi"],"answer":1},{"id":"ys3","prompt":"Which command means attention?","choices":["Kyungye","Baro","Charyeot"],"answer":2}]},{"id":"ninja-safety","program":"Go Ninja","belt":"White","cycle":"Balance","title":"Go Ninja floor safety","questions":[{"id":"ns1","prompt":"What do you do before you climb?","choices":["Look at the coach","Run at the wall","Close your eyes"],"answer":0},{"id":"ns2","prompt":"Grip socks are for which floor?","choices":["The parking lot","The ninja floor","The lobby tile"],"answer":1},{"id":"ns3","prompt":"Where does a spotter stand?","choices":["In the lobby","On the beam","Beside the athlete"],"answer":2}]}],"attempts":[{"id":"att-riley-white","personId":"riley","quizId":"white-korean","scorePct":100,"passed":true,"takenOn":"2026-11-12"},{"id":"att-riley-yellow","personId":"riley","quizId":"yellow-stances","scorePct":67,"passed":false,"takenOn":"2026-11-20"},{"id":"att-morgan-white","personId":"morgan","quizId":"white-korean","scorePct":100,"passed":true,"takenOn":"2026-11-18"},{"id":"att-harper-yellow","personId":"harper","quizId":"yellow-stances","scorePct":100,"passed":true,"takenOn":"2026-11-21"},{"id":"att-avery-ninja","personId":"avery","quizId":"ninja-safety","scorePct":100,"passed":true,"takenOn":"2026-11-11"},{"id":"att-noah-ninja","personId":"noah","quizId":"ninja-safety","scorePct":33,"passed":false,"takenOn":"2026-11-05"}]}');
  var PEOPLE = {};
  CATALOG.people.forEach(function (person) { PEOPLE[person.id] = person; });
  var SCHOOLS = {};
  CATALOG.schools.forEach(function (school) { SCHOOLS[school.id] = school; });

  function daysBetween(from, to) {
    var a = Date.parse(from + 'T00:00:00Z');
    var b = Date.parse(to + 'T00:00:00Z');
    if (isNaN(a) || isNaN(b)) return 0;
    return Math.round((b - a) / 86400000);
  }

  function addDays(iso, count) {
    return new Date(Date.parse(iso + 'T00:00:00Z') + count * 86400000).toISOString().slice(0, 10);
  }

  function students() {
    return CATALOG.people.filter(function (person) { return person.role === 'student' && person.status === 'active'; });
  }

  function testingReadiness(person, asOf) {
    var daysInRank = Math.max(0, daysBetween(person.rankAwardedOn, asOf));
    var classGap = Math.max(0, person.classesNeed - person.classes);
    var dayGap = Math.max(0, person.daysNeed - daysInRank);
    var band = classGap === 0 && dayGap === 0 ? 'ready' : classGap <= 3 && dayGap <= 14 ? 'almost' : 'needs_classes';
    return {
      band: band,
      classesAttended: person.classes,
      classesRequired: person.classesNeed,
      daysInRank: daysInRank,
      daysRequired: person.daysNeed,
      classGap: classGap,
      dayGap: dayGap,
      beltTestFeeCents: 0,
      feeModel: 'included_2027',
      feeLabel: 'Included with tuition',
    };
  }

  function missBand(daysOut) {
    if (daysOut >= 21) return '21';
    if (daysOut >= 14) return '14';
    if (daysOut >= 7) return '7';
    return null;
  }

  function hidden(person, asOf, states) {
    var state = states[person.id];
    if (!state || state.status === 'open') return false;
    if (state.status === 'resolved') return true;
    return !!(state.snoozeUntil && state.snoozeUntil >= asOf);
  }

  function personCard(person, asOf) {
    var school = SCHOOLS[person.school];
    return {
      id: person.id,
      first: person.first,
      last: person.last,
      role: person.role,
      status: person.status,
      program: person.program,
      belt: person.belt,
      plan: person.plan,
      school: person.school,
      locationName: school ? school.name : person.school,
      lastCheckIn: person.lastCheckIn,
      daysOut: Math.max(0, daysBetween(person.lastCheckIn, asOf)),
      stripes: person.stripes,
      stripesNeed: person.stripesNeed,
    };
  }

  function ownerPulse(asOf, states) {
    states = states || {};
    var schools = CATALOG.schools.map(function (school) {
      var rows = students().filter(function (person) { return person.school === school.id && !hidden(person, asOf, states); });
      return {
        locationId: school.id,
        name: school.name,
        short: school.short,
        brand: school.brand,
        activeMembers: school.active,
        trialsThisWeek: school.trials,
        missedClassRisk: rows.filter(function (person) { return missBand(daysBetween(person.lastCheckIn, asOf)); }).length,
        readyToTest: rows.filter(function (person) { return testingReadiness(person, asOf).band === 'ready'; }).length,
        attendanceToday: school.attendance,
        mtdCollectedCents: school.collectedCents,
        mtdDraftsCents: school.draftsCents,
        beltTestFeeCents: 0,
        feeModel: 'included_2027',
        feeLabel: 'Included with tuition',
      };
    });
    return {
      asOf: asOf,
      charges: false,
      sends: false,
      sent: false,
      beltTestFeeCents: 0,
      feeModel: 'included_2027',
      feeLabel: 'Included with tuition',
      schools: schools,
    };
  }

  function retentionQueue(asOf, states) {
    states = states || {};
    var bands = [
      { id: '21', title: '21+ days', tone: 'urgent' },
      { id: '14', title: '14+ days', tone: 'soon' },
      { id: '7', title: '7+ days', tone: 'watch' },
    ];
    var groups = bands.map(function (band) {
      var rows = students().filter(function (person) { return !hidden(person, asOf, states); }).map(function (person) {
        return { person: person, daysOut: daysBetween(person.lastCheckIn, asOf) };
      }).filter(function (row) { return missBand(row.daysOut) === band.id; }).sort(function (a, b) {
        return b.daysOut - a.daysOut || a.person.first.localeCompare(b.person.first);
      });
      var schools = CATALOG.schools.map(function (school) {
        return {
          locationId: school.id,
          name: school.name,
          people: rows.filter(function (row) { return row.person.school === school.id; }).map(function (row) {
            var card = personCard(row.person, asOf);
            card.band = band.id;
            card.daysOut = row.daysOut;
            return card;
          }),
        };
      }).filter(function (school) { return school.people.length; });
      return { id: band.id, title: band.title, tone: band.tone, count: rows.length, schools: schools };
    });
    return {
      asOf: asOf,
      charges: false,
      sends: false,
      sent: false,
      total: groups.reduce(function (sum, group) { return sum + group.count; }, 0),
      template: 'We miss you',
      groups: groups,
    };
  }

  function testingBoard(asOf, marks) {
    marks = marks || {};
    var bands = [
      { id: 'ready', title: 'Ready' },
      { id: 'almost', title: 'Almost Ready' },
      { id: 'needs_classes', title: 'Needs Classes' },
    ];
    var scored = students().map(function (person) {
      var card = personCard(person, asOf);
      var ready = testingReadiness(person, asOf);
      Object.keys(ready).forEach(function (key) { card[key] = ready[key]; });
      card.roster = marks[person.id] || '';
      return card;
    });
    return {
      asOf: asOf,
      charges: false,
      sends: false,
      sent: false,
      beltTestFeeCents: 0,
      feeModel: 'included_2027',
      feeLabel: 'Included with tuition',
      bands: bands.map(function (band) {
        return { id: band.id, title: band.title, people: scored.filter(function (person) { return person.band === band.id; }) };
      }),
    };
  }

  function quizBoard(extraQuestions, extraAttempts) {
    extraQuestions = extraQuestions || [];
    extraAttempts = extraAttempts || [];
    var quizzes = CATALOG.quizzes.map(function (quiz) {
      return {
        id: quiz.id,
        program: quiz.program,
        belt: quiz.belt,
        cycle: quiz.cycle,
        title: quiz.title,
        questions: quiz.questions.concat(extraQuestions.filter(function (question) { return question.id.indexOf(quiz.id + '-') === 0; })),
      };
    });
    var attempts = CATALOG.attempts.concat(extraAttempts).map(function (attempt) {
      var person = PEOPLE[attempt.personId];
      var quiz = CATALOG.quizzes.filter(function (row) { return row.id === attempt.quizId; })[0];
      return {
        id: attempt.id,
        personId: attempt.personId,
        quizId: attempt.quizId,
        scorePct: attempt.scorePct,
        passed: attempt.passed,
        takenOn: attempt.takenOn,
        personName: person ? person.first + ' ' + person.last : attempt.personId,
        quizTitle: quiz ? quiz.title : attempt.quizId,
        belt: quiz ? quiz.belt : '',
        program: quiz ? quiz.program : '',
      };
    });
    return {
      charges: false,
      sends: false,
      sent: false,
      passPct: CATALOG.passPct,
      beltTestFeeCents: 0,
      feeModel: 'included_2027',
      feeLabel: 'Included with tuition',
      quizzes: quizzes,
      attempts: attempts,
    };
  }

  function scoreAttempt(quizId, answers, extra) {
    var quiz = CATALOG.quizzes.filter(function (row) { return row.id === quizId; })[0];
    if (!quiz) return null;
    var questions = quiz.questions.concat((extra || []).filter(function (question) { return question.id.indexOf(quiz.id + '-') === 0; }));
    var correct = 0;
    for (var i = 0; i < questions.length; i++) if (answers[i] === questions[i].answer) correct++;
    var scorePct = Math.round((correct / questions.length) * 100);
    return { quizId: quizId, scorePct: scorePct, passed: scorePct >= CATALOG.passPct, correct: correct, total: questions.length, passPct: CATALOG.passPct, charges: false, sends: false, sent: false };
  }

  function draftBody(channel, person, locationName, note) {
    if (channel === 'sms') {
      return { templateId: 'miss_you_sms', body: 'We miss you at ' + locationName + '. ' + person.first + ', your next class is waiting whenever you are ready.' };
    }
    if (channel === 'email') {
      return { templateId: 'miss_you_email', body: 'Subject: We miss you at ' + locationName + '\n\nHi ' + person.first + ', we miss you at class. Your spot is saved. This note is a draft and was not sent.' };
    }
    if (channel === 'call') {
      return { templateId: 'call_log', body: 'Call logged for ' + person.first + ' ' + person.last + ' at ' + locationName + '. Nothing was dialed.' };
    }
    return { templateId: 'quick_note', body: String(note || '').replace(/\s+/g, ' ').trim() };
  }

  function bag(store) {
    if (!store.studio || typeof store.studio !== 'object') {
      store.studio = { retention: {}, marks: {}, drafts: [], attempts: [], questions: [], scans: [], signupAdds: {} };
    }
    var studio = store.studio;
    studio.retention = studio.retention || {};
    studio.marks = studio.marks || {};
    studio.drafts = studio.drafts || [];
    studio.attempts = studio.attempts || [];
    studio.questions = studio.questions || [];
    studio.scans = studio.scans || [];
    studio.signupAdds = studio.signupAdds || {};
    return studio;
  }

  function flatMarks(store) {
    var marks = {};
    var raw = bag(store).marks;
    Object.keys(raw).forEach(function (id) {
      var row = raw[id] || {};
      marks[id] = row.roster ? 'roster' : row.invite ? 'invite' : '';
    });
    return marks;
  }

  function model(ctx) {
    var asOf = ctx.asOf;
    var studio = bag(ctx.store);
    var local = {
      pulse: ownerPulse(asOf, studio.retention),
      retention: retentionQueue(asOf, studio.retention),
      testing: testingBoard(asOf, flatMarks(ctx.store)),
      quizzes: quizBoard(studio.questions, studio.attempts),
    };
    if (ctx.live && ctx.ui.remoteStudio && ctx.ui.remoteStudio.pulse) {
      local.pulse = ctx.ui.remoteStudio.pulse;
      if (ctx.ui.remoteStudio.quizzes) local.quizzes.attempts = ctx.ui.remoteStudio.quizzes.attempts.concat(studio.attempts);
    }
    return local;
  }

  function dollars(cents) {
    return '$' + Math.round(cents / 100).toLocaleString('en-US');
  }

  function inScope(schoolId, scope) {
    return !scope || scope === 'all' || scope === schoolId;
  }

  var MONTH_GOALS = { waunakee: 3200000, verona: 2500000, eastmad: 2100000, deforest: 1400000, goninjaW: 600000, goninjaV: 450000 };

  function scopeNow(ctx) {
    var lib = window.LvlupSchoolHome;
    var allowed = ctx.ui.allowedSchools || null;
    var options = lib ? lib.schoolsForStaff(allowed) : [{ id: 'all', name: 'All Schools' }];
    var stored = ctx.store.schoolScope || 'all';
    var scope = lib ? lib.resolveSchoolScope(stored, options) : stored;
    return { lib: lib, allowed: allowed, scope: scope || 'all' };
  }

  function moneyText(cents) {
    var lib = window.LvlupSchoolHome;
    if (lib) return lib.formatTuition(cents);
    return dollars(cents);
  }

  function tuitionBars(esc, series) {
    var max = series.months.reduce(function (n, month) { return Math.max(n, month.scheduledCents); }, 0) || 1;
    return series.months.map(function (month) {
      var width = Math.max(month.scheduledCents ? 4 : 0, Math.round((month.scheduledCents / max) * 100));
      return '<div class="tuition-row' + (month.current ? ' on' : '') + '" title="' + esc(month.chargeCount + ' charges · ' + month.memberCount + ' members') + '">' +
        '<span class="tuition-month">' + esc(month.label) + '</span>' +
        '<span class="tuition-bar" aria-hidden="true"><i style="width:' + width + '%"></i></span>' +
        '<span class="tuition-amt">' + esc(moneyText(month.scheduledCents)) + '</span>' +
        '<span class="tuition-meta">' + month.chargeCount + ' · ' + month.memberCount + '</span></div>';
    }).join('');
  }

  // The 12-month outlook is collapsed by default — the current month's number shows
  // in the headline above, so the long bar list does not need to be open to read.
  function tuitionMonths(esc, series) {
    return '<details class="tuition-months"><summary>12-month outlook <span class="meta">· charges · members</span></summary>' +
      tuitionBars(esc, series) + '</details>';
  }

  var LOC_SHORT = { waunakee: 'Waunakee', verona: 'Verona', eastmad: 'E. Madison', deforest: 'DeForest', goninjaW: 'GN Waun.', goninjaV: 'GN Verona' };

  function compactMoney(cents) {
    var d = (cents || 0) / 100;
    if (d >= 1000) return '$' + (d / 1000).toFixed(d >= 10000 ? 0 : 1) + 'k';
    return '$' + Math.round(d);
  }

  // Per-location revenue for each of the trailing 13 months, so every school can be
  // read side by side month to month. Reuses the same seeded trend rows as Vital Stats.
  function locationRevenueMatrix() {
    var book = trendAnchorBook();
    var ids = TREND_ORDER.filter(function (id) { return book.anchors[id] != null; });
    if (!ids.length) return { ids: [], months: [], colMax: {} };
    var keys = trendKeysEnding(book.month, 13);
    var bySchool = {};
    ids.forEach(function (id) { bySchool[id] = trendSchoolRows(id, book.anchors[id], keys); });
    var template = bySchool[ids[0]];
    var colMax = {};
    ids.forEach(function (id) {
      colMax[id] = bySchool[id].reduce(function (n, r) { return Math.max(n, r.revenueCents); }, 0) || 1;
    });
    var months = template.map(function (r, i) {
      var locs = ids.map(function (id) { return { id: id, cents: bySchool[id][i].revenueCents }; });
      var total = locs.reduce(function (s, l) { return s + l.cents; }, 0);
      return { key: r.key, label: r.label, yearLabel: r.yearLabel, current: i === template.length - 1, locs: locs, total: total };
    });
    months.reverse(); // newest month first
    return { ids: ids, months: months, colMax: colMax };
  }

  // A compact comparison table: rows are months (newest first), columns are schools,
  // so you can scan one school down a column or compare all schools across a row. Each
  // cell is lightly shaded by that school's own busiest month. Collapsed by default.
  function locationCompareCard(ctx) {
    var esc = ctx.esc;
    var m = locationRevenueMatrix();
    if (!m.ids.length || !m.months.length) return '';
    var head = '<tr><th class="lc-month">Month</th>' +
      m.ids.map(function (id) { return '<th>' + esc(LOC_SHORT[id] || id) + '</th>'; }).join('') +
      '<th class="lc-total">Total</th></tr>';
    var body = m.months.map(function (month) {
      var cells = month.locs.map(function (loc) {
        var ratio = Math.max(0, Math.min(1, loc.cents / (m.colMax[loc.id] || 1)));
        var shade = 'background:rgba(37,99,235,' + (0.06 + ratio * 0.20).toFixed(3) + ')';
        return '<td class="tabular" style="' + shade + '" data-label="' + esc(LOC_SHORT[loc.id] || loc.id) + '">' + esc(compactMoney(loc.cents)) + '</td>';
      }).join('');
      return '<tr' + (month.current ? ' class="lc-now"' : '') + '><th class="lc-month" scope="row">' + esc(month.yearLabel) +
        (month.current ? ' <span class="lc-tag">now</span>' : '') + '</th>' + cells +
        '<td class="tabular lc-total">' + esc(compactMoney(month.total)) + '</td></tr>';
    }).join('');
    return '<details class="card loc-compare"><summary><span>Revenue by location</span><span class="meta">· every school, month by month</span></summary>' +
      '<p class="meta">Sample monthly revenue per school, newest month first. Compare one school down a column or all schools across a row. Nothing here is charged.</p>' +
      '<div class="loc-compare-wrap"><table class="loc-compare-table"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div></details>';
  }

  function tuitionCard(ctx, report, scope) {
    var esc = ctx.esc;
    if (!report) return '';
    var primary = report.lvlup || report.goninja;
    if (!primary) {
      return '<section class="card tuition-check" aria-label="Monthly Tuition Check"><h2>Monthly Tuition Check</h2><p class="quiet">No tuition is scheduled for this login.</p></section>';
    }
    var separate = report.lvlup && report.goninja ? report.goninja : null;
    var heading = primary.brand === 'lvlup' && scope === 'all' ? 'LVLUP Martial Arts' : primary.label;
    var now = primary.current;
    var body = '<section class="card tuition-check" aria-label="Monthly Tuition Check"><h2>Monthly Tuition Check</h2>' +
      '<p class="tuition-kicker">' + esc(heading) + '</p>' +
      '<p class="tuition-now">' + esc(moneyText(now.scheduledCents)) + '</p>' +
      '<p class="meta">Scheduled this month · ' + now.chargeCount + ' charges · ' + now.memberCount + ' members</p>' +
      '<p class="meta">Tuition and membership drafts only. Belt testing is included. Pro shop, events, camps, parties, fees, and processing fees are left out.</p>' +
      tuitionMonths(esc, primary);
    if (separate && separate.current) {
      body += '<h3 class="tuition-split">Go Ninja, shown separately</h3>' +
        '<p class="tuition-now small">' + esc(moneyText(separate.current.scheduledCents)) + '</p>' +
        '<p class="meta">Not included in the LVLUP number. ' + separate.current.chargeCount + ' charges · ' + separate.current.memberCount + ' members this month.</p>' +
        tuitionMonths(esc, separate);
    }
    return body + '</section>';
  }

  /* Sample month series for Vital Stats. The latest active-student count is the
     Nov 30, 2026 snapshot. Every earlier month, and all revenue, is seeded so a
     reload draws the same line. Nothing here calls the desk API. */
  var TREND_ARM = { waunakee: 21000, verona: 20000, eastmad: 18000, deforest: 16500, goninjaW: 8900, goninjaV: 8500 };
  var TREND_ORDER = ['waunakee', 'verona', 'eastmad', 'deforest', 'goninjaW', 'goninjaV'];
  var TREND_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function trendHash(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function trendRng(seed) {
    var state = seed >>> 0;
    return function () {
      state = (state + 0x6D2B79F5) >>> 0;
      var t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function trendRound1(n) {
    return Math.round(Number(n) * 10) / 10;
  }

  function trendMonthMeta(key) {
    var year = Number(key.slice(0, 4));
    var month = Number(key.slice(5, 7));
    var label = TREND_MONTHS[month - 1] || key;
    return { key: key, label: label, yearLabel: label + ' ' + year, month: month, year: year };
  }

  function trendKeysEnding(endKey, count) {
    var year = Number(endKey.slice(0, 4));
    var month = Number(endKey.slice(5, 7));
    var keys = [];
    for (var i = count - 1; i >= 0; i--) {
      var dt = new Date(Date.UTC(year, month - 1 - i, 1));
      keys.push(dt.getUTCFullYear() + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0'));
    }
    return keys;
  }

  function trendAnchorBook() {
    var config = typeof globalThis !== 'undefined' ? globalThis.CRM_GYMDESK_COUNTS : null;
    if (config && config.schools) {
      var anchors = {};
      TREND_ORDER.forEach(function (id) {
        var school = config.schools[id];
        if (!school || !school.active) return;
        var total = 0;
        Object.keys(school.active).forEach(function (key) { total += Number(school.active[key]) || 0; });
        if (total > 0) anchors[id] = total;
      });
      if (Object.keys(anchors).length) {
        return {
          anchors: anchors,
          month: String(config.asOf || '2026-11-30').slice(0, 7),
          source: 'gymdesk-counts-2026-11-30',
          realActive: true,
        };
      }
    }
    var fallback = {};
    CATALOG.schools.forEach(function (school) { fallback[school.id] = school.active; });
    return { anchors: fallback, month: '2026-11', source: 'studio-catalog', realActive: false };
  }

  function trendNetRate(id, key) {
    var rng = trendRng(trendHash(id + '|net|' + key));
    var month = Number(key.slice(5, 7));
    if (month === 6 || month === 7) return -0.006 - rng() * 0.014;
    if (month === 8) return -0.004 + rng() * 0.006;
    if (month === 9 || month === 10) return 0.01 + rng() * 0.012;
    return 0.003 + rng() * 0.01;
  }

  function trendAttrition(id, key) {
    var rng = trendRng(trendHash(id + '|attr|' + key));
    var month = Number(key.slice(5, 7));
    var spike = 3 + (trendHash(id + '|spike') % 5);
    if (month === spike) return 0.036 + rng() * 0.014;
    return 0.016 + rng() * 0.016;
  }

  function trendFinish(row) {
    var base = row.activeStudents + row.cancels;
    row.attritionPct = base ? trendRound1((row.cancels / base) * 100) : 0;
    row.conversionPct = row.trials ? trendRound1((row.newEnrollments / row.trials) * 100) : 0;
    return row;
  }

  function trendSchoolRows(id, anchor, keys) {
    var active = new Array(keys.length);
    active[keys.length - 1] = anchor;
    for (var i = keys.length - 2; i >= 0; i--) {
      var prev = Math.round(active[i + 1] / (1 + trendNetRate(id, keys[i + 1])));
      active[i] = prev > 0 ? prev : 1;
    }
    var rows = [];
    for (var m = 1; m < keys.length; m++) {
      var key = keys[m];
      var end = active[m];
      var start = active[m - 1];
      var target = trendAttrition(id, key);
      var cancels = Math.max(0, Math.round((target * end) / (1 - target)));
      var neu = end - start + cancels;
      if (neu < 0) {
        cancels = Math.max(0, start - end);
        neu = end - start + cancels;
      }
      if (neu < 1) {
        var bump = 1 + Math.floor(trendRng(trendHash(id + '|bump|' + key))() * 3);
        neu += bump;
        cancels += bump;
      }
      var convRng = trendRng(trendHash(id + '|conv|' + key));
      var conv = 0.52 + convRng() * 0.22 + Math.min(0.08, (m / keys.length) * 0.08);
      if (conv > 0.82) conv = 0.82;
      var trials = Math.max(neu, Math.round(neu / conv) || neu);
      if (trials === neu) trials += 1;
      var revRng = trendRng(trendHash(id + '|rev|' + key));
      var monthNum = Number(key.slice(5, 7));
      var camp = monthNum >= 6 && monthNum <= 8 ? 1.08 + revRng() * 0.14 : 1;
      var revenueCents = Math.round((end * (TREND_ARM[id] || 15000) * (0.96 + revRng() * 0.08) * camp) / 100) * 100;
      var meta = trendMonthMeta(key);
      rows.push({
        key: meta.key,
        label: meta.label,
        yearLabel: meta.yearLabel,
        activeStudents: end,
        revenueCents: revenueCents,
        newEnrollments: neu,
        cancels: cancels,
        trials: trials,
      });
    }
    return rows;
  }

  function vitalSeries(scope, locationIds) {
    var book = trendAnchorBook();
    var ids = TREND_ORDER.filter(function (id) {
      if (book.anchors[id] == null) return false;
      if (locationIds && locationIds.length && locationIds.indexOf(id) < 0) return false;
      if (scope && scope !== 'all' && scope !== id) return false;
      return true;
    });
    var keys = trendKeysEnding(book.month, 13);
    var bySchool = ids.map(function (id) { return trendSchoolRows(id, book.anchors[id], keys); });
    var months = [];
    if (bySchool.length) {
      for (var i = 0; i < bySchool[0].length; i++) {
        var summed = {
          key: bySchool[0][i].key,
          label: bySchool[0][i].label,
          yearLabel: bySchool[0][i].yearLabel,
          activeStudents: 0,
          revenueCents: 0,
          newEnrollments: 0,
          cancels: 0,
          trials: 0,
        };
        bySchool.forEach(function (rows) {
          summed.activeStudents += rows[i].activeStudents;
          summed.revenueCents += rows[i].revenueCents;
          summed.newEnrollments += rows[i].newEnrollments;
          summed.cancels += rows[i].cancels;
          summed.trials += rows[i].trials;
        });
        months.push(trendFinish(summed));
      }
    }
    return {
      sample: true,
      live: false,
      label: 'Sample trend data',
      anchorMonth: book.month,
      anchorSource: book.source,
      activeAnchored: book.realActive,
      beltTestFeeCents: 0,
      feeModel: 'included_2027',
      feeLabel: 'Included with tuition',
      charges: false,
      sends: false,
      scope: !scope || scope === 'all' || ids.length !== 1 ? 'all' : ids[0],
      locationIds: ids,
      months: months,
    };
  }

  /** What families paid beside a revenue number. An API from before this was added sends nothing, and then only Revenue shows. */
  function collectedOf(row) {
    var parts = row && row.collected;
    var whole = parts && ['taxCents', 'feeCents', 'totalCents', 'refundedCents'].every(function (key) { return typeof parts[key] === 'number' && isFinite(parts[key]); });
    return whole ? parts : null;
  }

  function collectedPartsHtml(esc, row) {
    var parts = collectedOf(row);
    if (!parts) return '';
    // Cents on every line, so they can be added up by eye.
    function exact(cents) { return (cents < 0 ? '-$' : '$') + (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
    function line(label, cents, cls) { return '<div' + (cls ? ' class="' + cls + '"' : '') + '><dt>' + label + '</dt><dd>' + esc(exact(cents)) + '</dd></div>'; }
    return '<dl class="vital-parts">' + line('Revenue', row.revenueCents) + line('Sales tax', parts.taxCents) + line('Card fees', parts.feeCents) +
      line('Total collected', parts.totalCents, 'sum') + line('Refunds already taken off', parts.refundedCents, 'off') + '</dl>' +
      '<p class="vital-parts-note">Revenue is what was sold, before sales tax and card fees. Total collected is what families paid. Compare that one with the Overview in GymDesk.</p>';
  }

  function trendSvg(kind, rows, pick, tall) {
    var w = 300;
    var h = tall ? 148 : 58;
    var n = rows.length || 1;
    var slot = w / n;
    var values = rows.map(pick);
    var max = 0;
    values.forEach(function (value) { if (value > max) max = value; });
    var ink = kind === 'line-ink' ? '#06090f' : '#2563eb';
    var topPad = tall ? 26 : 4;
    var body = '';
    if (kind === 'bar' || kind === 'paired') {
      var peak = 0;
      rows.forEach(function (row) {
        var primary = kind === 'paired' ? row.newEnrollments : pick(row);
        if (primary > peak) peak = primary;
        if (kind === 'paired' && row.cancels > peak) peak = row.cancels;
      });
      peak = peak * 1.08 || 1;
      var base = h - 1.5;
      var room = base - topPad;
      rows.forEach(function (row, i) {
        var primary = kind === 'paired' ? row.newEnrollments : pick(row);
        var bh = primary > 0 ? Math.max(2, (primary / peak) * room) : 0;
        var bw = slot * (kind === 'paired' ? 0.3 : 0.58);
        var gap = kind === 'paired' ? slot * 0.08 : 0;
        var pairW = kind === 'paired' ? bw * 2 + gap : bw;
        var x = i * slot + (slot - pairW) / 2;
        var y = base - bh;
        var fill = i === rows.length - 1 && kind === 'bar' ? '#1e40af' : ink;
        body += '<rect x="' + trendRound1(x) + '" y="' + trendRound1(y) + '" width="' + trendRound1(bw) + '" height="' + trendRound1(bh) + '" rx="1.5" fill="' + fill + '"></rect>';
        if (kind === 'paired') {
          var ch = row.cancels > 0 ? Math.max(2, (row.cancels / peak) * room) : 0;
          body += '<rect x="' + trendRound1(x + bw + gap) + '" y="' + trendRound1(base - ch) + '" width="' + trendRound1(bw) + '" height="' + trendRound1(ch) + '" rx="1.5" fill="#06090f"></rect>';
        }
      });
    } else {
      var min = values[0];
      values.forEach(function (value) { if (value < min) min = value; });
      if (min === max) max = min + 1;
      var span = max - min;
      var lo = Math.max(0, min - span * 0.22);
      var hi = max + span * 0.18;
      if (hi === lo) hi = lo + 1;
      var coords = values.map(function (value, i) {
        return { x: (i + 0.5) * slot, y: topPad + (1 - (value - lo) / (hi - lo)) * (h - topPad - 6) };
      });
      var line = coords.map(function (pt, i) { return (i ? 'L' : 'M') + trendRound1(pt.x) + ' ' + trendRound1(pt.y); }).join('');
      var area = line + 'L' + trendRound1(coords[coords.length - 1].x) + ' ' + (h - 1) + 'L' + trendRound1(coords[0].x) + ' ' + (h - 1) + 'Z';
      var wash = kind === 'line-ink' ? 'rgba(6,9,15,0.08)' : 'rgba(37,99,235,0.16)';
      body += '<path d="' + area + '" fill="' + wash + '"></path><path d="' + line + '" fill="none" stroke="' + ink + '" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>';
      if (!tall) {
        coords.forEach(function (pt, i) {
          var hot = i === coords.length - 1;
          body += '<circle cx="' + trendRound1(pt.x) + '" cy="' + trendRound1(pt.y) + '" r="' + (hot ? 3.5 : 2.4) + '" fill="' + (hot ? ink : '#fff') + '" stroke="' + ink + '" stroke-width="1.5"></circle>';
        });
      }
    }
    var fit = tall ? 'none' : 'xMidYMid meet';
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="' + fit + '" aria-hidden="true">' + body + '</svg>';
  }

  function trendDelta(esc, current, prior, goodDir) {
    if (prior == null || !isFinite(prior) || !isFinite(current)) return '';
    var diff = current - prior;
    var dir = diff > 0.0001 ? 'up' : diff < -0.0001 ? 'down' : 'flat';
    var tone = dir === 'flat' ? 'flat' : dir === goodDir ? 'good' : 'bad';
    var pct = prior === 0 ? null : trendRound1((diff / Math.abs(prior)) * 100);
    var text = dir === 'flat' ? 'No change' : pct == null ? (dir === 'down' ? 'Down' : 'Up') : Math.abs(pct).toFixed(1) + '%';
    var spoken = dir === 'flat' ? 'No change from the prior month' : (dir === 'up' ? 'Up ' : 'Down ') + (pct == null ? '' : text + ' ') + 'from the prior month';
    if (goodDir === 'down') spoken += '. Lower is better';
    var icon = dir === 'flat'
      ? '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"></path></svg>'
      : '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="' + (dir === 'up' ? 'M6 2.2 10.2 8.2H1.8Z' : 'M6 9.8 1.8 3.8h8.4Z') + '" fill="currentColor"></path></svg>';
    return '<span class="vital-delta ' + tone + '" title="' + esc(spoken) + '">' + icon + '<span>' + esc(text) + '</span></span>';
  }

  /** The schools this revenue covers, when payments are off at some of this login's schools. */
  function revenueOnly(body) {
    var here = (body && body.revenueSchools) || [];
    return here.length ? ', ' + here.map(function (id) { return (SCHOOLS[id] && SCHOOLS[id].short) || id; }).join(' and ') + ' only' : '';
  }

  function vitalTrendsHtml(ctx, schools) {
    var esc = ctx.esc;
    var ids = (schools || []).map(function (school) { return school.locationId; }).filter(Boolean);
    if (!ids.length) return '';
    var scope = ids.length === 1 ? ids[0] : 'all';
    var deskLive = ctx.liveDesk === true || (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true);
    var liveToday = deskLive && ctx.ui && ctx.ui.crmToday ? ctx.ui.crmToday : null;
    var series = deskLive
      ? { sample: false, live: true, label: 'Live trend data', activeAnchored: false, months: (liveToday && liveToday.months) || [] }
      : vitalSeries(scope, ids);
    if (!series.months.length) return deskLive ? '<p class="quiet">' + (ctx.ui && ctx.ui.crmTodayError ? 'Trends did not load.' : liveToday ? 'No trends yet.' : 'Loading trends…') + '</p>' : '';
    var range = ctx.ui && ctx.ui.vitalRange === 12 ? 12 : 6;
    var rows = series.months.slice(-range);
    // The server leaves money out for a login without the revenue right.
    var noMoney = !!liveToday && liveToday.revenueCents == null;
    var openId = ctx.ui && ctx.ui.vitalOpen || '';
    var place = ids.length === 1 ? ((SCHOOLS[ids[0]] && SCHOOLS[ids[0]].short) || ids[0]) : 'All schools';
    var activeLine = liveToday
      ? (ids.length === 1
        ? (noMoney ? 'Active students at ' : 'Active students and revenue at ') + place + ' come from the live CRM.'
        : (noMoney ? 'Active students' : 'Active students and revenue') + ' across all schools come from the live CRM.')
      : (series.activeAnchored
        ? (ids.length === 1
          ? 'November 2026 active students at ' + place + ' match the Nov 30, 2026 count snapshot.'
          : 'November 2026 active students across all schools match the Nov 30, 2026 count snapshot.')
        : 'Active students use the sandbox roster.');
    var metrics = [
      { id: 'revenue', title: 'Total revenue' + revenueOnly(liveToday), sample: !liveToday, kind: 'bar', good: 'up', pick: function (row) { return row.revenueCents; }, text: function (row) { return moneyText(row.revenueCents); }, tip: function (row) { return moneyText(row.revenueCents); } },
      { id: 'students', title: 'Active students', kind: 'line', good: 'up', pick: function (row) { return row.activeStudents; }, text: function (row) { return String(row.activeStudents); }, tip: function (row) { return String(row.activeStudents) + ' students'; } },
      { id: 'attrition', title: 'Attrition rate', kind: 'line-ink', good: 'down', pick: function (row) { return row.attritionPct; }, text: function (row) { return trendRound1(row.attritionPct).toFixed(1) + '%'; }, tip: function (row) { return trendRound1(row.attritionPct).toFixed(1) + '% attrition'; } },
      { id: 'flow', title: 'New enrollments vs cancels', kind: 'paired', good: 'up', pick: function (row) { return row.newEnrollments; }, text: function (row) { return String(row.newEnrollments); }, tip: function (row) { return row.newEnrollments + ' new, ' + row.cancels + ' cancels'; } },
      { id: 'conversion', title: liveToday ? 'Trials who became members' : 'Trial-to-member conversion', kind: 'line', good: 'up', pick: function (row) { return row.conversionPct; }, text: function (row) { return trendRound1(row.conversionPct).toFixed(1) + '%'; }, tip: function (row) { return trendRound1(row.conversionPct).toFixed(1) + '% converted'; } },
    ].filter(function (metric) { return metric.id !== 'revenue' || !noMoney; });
    function monthOf(row) { return row.yearLabel || trendMonthMeta(row.key).yearLabel; }
    var cards = metrics.map(function (metric) {
      var last = rows[rows.length - 1];
      var prior = rows.length > 1 ? rows[rows.length - 2] : null;
      var open = openId === metric.id;
      var chosenKey = ctx.ui && ctx.ui.vitalPoint;
      var chosen = rows.filter(function (row) { return row.key === chosenKey; })[0] || last;
      var flowExtra = metric.id === 'flow' ? '<span class="vital-aside">' + last.cancels + ' cancels</span>' : '';
      var sampleMark = metric.sample ? '<em>Sample</em>' : '';
      var legend = metric.kind === 'paired' ? '<span class="vital-legend"><i class="new"></i>New <i class="cancel"></i>Cancels</span>' : '';
      var took = metric.id === 'revenue' ? collectedOf(last) : null;
      var expand = '';
      if (open) {
        var parts = metric.id === 'revenue' ? collectedPartsHtml(esc, chosen) : '';
        var hits = rows.map(function (row) {
          var on = row.key === chosen.key ? ' on' : '';
          return '<button type="button" class="' + on.trim() + '" data-act="vital-point" data-id="' + metric.id + '" data-month="' + esc(row.key) + '" data-value="' + esc(metric.tip(row)) + '" aria-label="' + esc(monthOf(row) + ', ' + metric.tip(row)) + '" aria-pressed="' + (on ? 'true' : 'false') + '"></button>';
        }).join('');
        var axis = rows.map(function (row) { return '<span>' + esc(row.label) + '</span>'; }).join('');
        expand = '<div class="vital-expand"><div class="vital-plot">' + trendSvg(metric.kind, rows, metric.pick, true) +
          '<div class="vital-hits" style="--n:' + rows.length + '">' + hits + '</div></div>' +
          '<div class="vital-axis" style="--n:' + rows.length + '">' + axis + '</div>' +
          legend +
          '<p class="vital-readout">' + esc(monthOf(chosen)) + (parts ? '' : ' · ' + esc(metric.tip(chosen))) + '</p>' + parts + '</div>';
      }
      // Hover (pointer devices): each bar / point carries its month and exact value
      // in a small tooltip right on the chart — no second chart. The hit columns are
      // evenly spaced to line up with trendSvg's slots. Tap-to-expand still serves touch.
      var sparkHits = rows.map(function (row) {
        return '<span class="vital-hit"><span class="vital-tip">' + esc(row.label) + ' · ' + esc(metric.tip(row)) + '</span></span>';
      }).join('');
      var spark = '<span class="vital-spark">' + trendSvg(metric.kind, rows, metric.pick, false) +
        '<span class="spark-hits" style="--n:' + rows.length + '" aria-hidden="true">' + sparkHits + '</span></span>';
      return '<article class="vital-card' + (open ? ' open' : '') + (metric.kind === 'line-ink' ? ' ink' : '') + '" data-metric="' + metric.id + '">' +
        '<button type="button" class="vital-card-hit" data-act="vital-card" data-id="' + metric.id + '" aria-expanded="' + (open ? 'true' : 'false') + '">' +
        '<span class="vital-k">' + esc(metric.title) + sampleMark + '</span>' +
        '<span class="vital-top"><strong>' + esc(metric.text(last)) + '</strong>' + flowExtra +
        (prior ? trendDelta(esc, metric.pick(last), metric.pick(prior), metric.good) : '') + '</span>' +
        (took ? '<span class="vital-also">Total collected <b>' + esc(moneyText(took.totalCents)) + '</b></span>' : '') +
        (open ? '' : spark + legend) +
        '<span class="vital-hint"><span class="vital-hint-tap">' + (open ? 'Tap to close' : 'Tap for months') + '</span><span class="vital-hint-hover">Hover a bar for its month</span></span></button>' +
        expand + '</article>';
    }).join('');
    var sixOn = range === 6;
    return '<div class="vital-tools"><div class="segment vital-range" role="group" aria-label="Trend range">' +
      '<button type="button" class="' + (sixOn ? 'on' : '') + '" data-act="vital-range" data-months="6" aria-pressed="' + (sixOn ? 'true' : 'false') + '">6 mo</button>' +
      '<button type="button" class="' + (sixOn ? '' : 'on') + '" data-act="vital-range" data-months="12" aria-pressed="' + (sixOn ? 'false' : 'true') + '">12 mo</button></div>' +
      '<p class="vital-sample"><strong>' + esc(series.label) + '.</strong> ' + esc(activeLine) + (liveToday ? '' : ' Revenue, attrition, enrollments, cancels, trial conversion, and every month before November are sample and stay the same on every visit. Revenue history is sample. Belt testing is included with tuition.') + '</p></div>' +
      '<div class="vital-trends" data-range="' + range + '">' + cards + '</div>';
  }

  /** Go Ninja Today: revenue by month, and After School kids or parties when the answer has them. */
  function ninjaTrendsHtml(ctx) {
    var esc = ctx.esc;
    var liveToday = ctx.ui && ctx.ui.crmToday ? ctx.ui.crmToday : null;
    if (ctx.ui && ctx.ui.crmTodayError) return '<section class="pulse vital gn-numbers" aria-label="Go Ninja numbers"><p class="quiet">Trends did not load.</p></section>';
    if (!liveToday) return '';
    var months = Array.isArray(liveToday.months) ? liveToday.months : [];
    if (!months.length) return '';
    var noMoney = liveToday.revenueCents == null;
    var range = ctx.ui && ctx.ui.vitalRange === 12 ? 12 : 6;
    var rows = months.slice(-range);
    var openId = ctx.ui && ctx.ui.vitalOpen || '';
    var ids = ctx.locations || [];
    var place = ids.length === 1 ? ((SCHOOLS[ids[0]] && SCHOOLS[ids[0]].short) || ids[0]) : 'Both locations';
    function finite(value) { return typeof value === 'number' && isFinite(value); }
    function monthOf(row) { return row.yearLabel || trendMonthMeta(row.key).yearLabel; }
    function labelOf(row) { return row.label && row.label.length > 2 ? row.label : trendMonthMeta(row.key).label; }
    var metrics = [];
    if (!noMoney && rows.every(function (row) { return finite(row.revenueCents); })) {
      metrics.push({ id: 'revenue', title: 'Total revenue' + revenueOnly(liveToday), kind: 'bar', good: 'up', pick: function (row) { return row.revenueCents; }, text: function (row) { return moneyText(row.revenueCents); }, tip: function (row) { return moneyText(row.revenueCents); } });
    }
    if (rows.every(function (row) { return finite(row.afterSchoolKids); })) {
      metrics.push({ id: 'afterschool', title: 'After School kids', kind: 'line', good: 'up', pick: function (row) { return row.afterSchoolKids; }, text: function (row) { return String(row.afterSchoolKids); }, tip: function (row) { return String(row.afterSchoolKids) + ' kids'; } });
    }
    if (rows.every(function (row) { return finite(row.parties); })) {
      metrics.push({ id: 'parties', title: 'Parties', kind: 'line-ink', good: 'up', pick: function (row) { return row.parties; }, text: function (row) { return String(row.parties); }, tip: function (row) { return String(row.parties) + (row.parties === 1 ? ' party' : ' parties'); } });
    }
    if (!metrics.length) return '';
    var cards = metrics.map(function (metric) {
      var last = rows[rows.length - 1];
      var prior = rows.length > 1 ? rows[rows.length - 2] : null;
      var open = openId === metric.id;
      var chosenKey = ctx.ui && ctx.ui.vitalPoint;
      var chosen = rows.filter(function (row) { return row.key === chosenKey; })[0] || last;
      var took = metric.id === 'revenue' ? collectedOf(last) : null;
      var expand = '';
      if (open) {
        var parts = metric.id === 'revenue' ? collectedPartsHtml(esc, chosen) : '';
        var hits = rows.map(function (row) {
          var on = row.key === chosen.key ? ' on' : '';
          return '<button type="button" class="' + on.trim() + '" data-act="vital-point" data-id="' + metric.id + '" data-month="' + esc(row.key) + '" data-value="' + esc(metric.tip(row)) + '" aria-label="' + esc(monthOf(row) + ', ' + metric.tip(row)) + '" aria-pressed="' + (on ? 'true' : 'false') + '"></button>';
        }).join('');
        var axis = rows.map(function (row) { return '<span>' + esc(labelOf(row)) + '</span>'; }).join('');
        expand = '<div class="vital-expand"><div class="vital-plot">' + trendSvg(metric.kind, rows, metric.pick, true) +
          '<div class="vital-hits" style="--n:' + rows.length + '">' + hits + '</div></div>' +
          '<div class="vital-axis" style="--n:' + rows.length + '">' + axis + '</div>' +
          '<p class="vital-readout">' + esc(monthOf(chosen)) + (parts ? '' : ' · ' + esc(metric.tip(chosen))) + '</p>' + parts + '</div>';
      }
      var sparkHits = rows.map(function (row) {
        return '<span class="vital-hit"><span class="vital-tip">' + esc(labelOf(row)) + ' · ' + esc(metric.tip(row)) + '</span></span>';
      }).join('');
      var spark = '<span class="vital-spark">' + trendSvg(metric.kind, rows, metric.pick, false) +
        '<span class="spark-hits" style="--n:' + rows.length + '" aria-hidden="true">' + sparkHits + '</span></span>';
      return '<article class="vital-card' + (open ? ' open' : '') + (metric.kind === 'line-ink' ? ' ink' : '') + '" data-metric="' + metric.id + '">' +
        '<button type="button" class="vital-card-hit" data-act="vital-card" data-id="' + metric.id + '" aria-expanded="' + (open ? 'true' : 'false') + '">' +
        '<span class="vital-k">' + esc(metric.title) + '</span>' +
        '<span class="vital-top"><strong>' + esc(metric.text(last)) + '</strong>' +
        (prior ? trendDelta(esc, metric.pick(last), metric.pick(prior), metric.good) : '') + '</span>' +
        (took ? '<span class="vital-also">Total collected <b>' + esc(moneyText(took.totalCents)) + '</b></span>' : '') +
        (open ? '' : spark) +
        '<span class="vital-hint"><span class="vital-hint-tap">' + (open ? 'Tap to close' : 'Tap for months') + '</span><span class="vital-hint-hover">Hover a bar for its month</span></span></button>' +
        expand + '</article>';
    }).join('');
    var sixOn = range === 6;
    var tookNow = !noMoney ? collectedOf(liveToday) : null;
    var tile = noMoney || !finite(liveToday.revenueCents) ? '' : '<div class="kpis vital-kpis vital-today"><div class="kpi"><span>' + esc('Revenue this month' + revenueOnly(liveToday)) + '</span><strong>' + esc(moneyText(liveToday.revenueCents)) + '</strong>' +
      (tookNow ? '<span class="kpi-also">Total collected ' + esc(moneyText(tookNow.totalCents)) + '</span>' : '') + '</div></div>';
    return '<section class="pulse vital gn-numbers" aria-label="Go Ninja numbers"><div class="pulse-head"><h2>Numbers</h2><p class="meta">' + esc(place) + '. Revenue and the lists come from the live CRM.</p></div>' +
      '<div class="vital-feature"><div class="vital-tools"><div class="segment vital-range" role="group" aria-label="Trend range">' +
      '<button type="button" class="' + (sixOn ? 'on' : '') + '" data-act="vital-range" data-months="6" aria-pressed="' + (sixOn ? 'true' : 'false') + '">6 mo</button>' +
      '<button type="button" class="' + (sixOn ? '' : 'on') + '" data-act="vital-range" data-months="12" aria-pressed="' + (sixOn ? 'false' : 'true') + '">12 mo</button></div>' +
      '<p class="vital-sample"><strong>Live trend data.</strong> ' + esc((noMoney ? 'The lists' : 'Revenue and the lists') + ' at ' + place + ' come from the live CRM.') + '</p></div>' +
      '<div class="vital-trends" data-range="' + range + '">' + cards + '</div>' + tile + '</div></section>';
  }

  function pulseHtml(ctx) {
    var esc = ctx.esc;
    var picked = scopeNow(ctx);
    var pulse = model(ctx).pulse;
    var schools = pulse.schools.filter(function (school) {
      if (picked.allowed && picked.allowed.length && picked.allowed.indexOf(school.locationId) < 0) return false;
      return picked.scope === 'all' || school.locationId === picked.scope;
    });
    function sum(pick) {
      return schools.reduce(function (total, school) { return total + pick(school); }, 0);
    }
    var report = null;
    var remote = ctx.ui.remoteTuition;
    var deskLive = ctx.liveDesk === true || (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true);
    if (ctx.live && remote && remote.charges === false && remote.locationId === picked.scope) report = remote;
    else if (!deskLive && picked.lib) {
      report = picked.lib.demoReport({
        locationId: picked.scope,
        months: 12,
        asOf: ctx.asOf,
        allowedLocationIds: picked.allowed,
      });
    }
    var growth = typeof globalThis !== 'undefined' ? globalThis.LvlupGrowth : null;
    var gp = null;
    if (growth) {
      var cells = ctx.growthCells && ctx.growthCells.length ? ctx.growthCells : (deskLive ? [] : growth.demoCells());
      try { gp = growth.pulseReport(picked.scope, '2026-11', cells); } catch (err) { gp = null; }
    }
    var collected = sum(function (school) { return school.mtdCollectedCents; });
    var goal = schools.reduce(function (total, school) { return total + (MONTH_GOALS[school.locationId] || 0); }, 0);
    var remaining = 0;
    if (report) {
      (report.schools || []).forEach(function (school) {
        if (school.current) remaining += school.current.remainingCents;
      });
    }
    var projected = picked.lib ? picked.lib.projectMonth(collected, remaining) : collected;
    var title = picked.scope === 'all' ? 'All Schools' : ((schools[0] && (schools[0].short || schools[0].name)) || 'School');
    function tile(value, label, also) {
      return '<div class="kpi"><span>' + esc(label) + '</span><strong>' + esc(value) + '</strong>' + (also ? '<span class="kpi-also">' + esc(also) + '</span>' : '') + '</div>';
    }
    var metricTiles = '';
    if (gp && gp.rollup) {
      metricTiles = '<div class="kpi" data-metric="attrition"><span>Attrition</span><strong>' + esc(growth.formatPct(gp.rollup.attritionPct)) + '</strong></div>' +
        '<div class="kpi" data-metric="cac"><span>Blended CAC</span><strong>' + esc(growth.formatMoney(gp.rollup.blendedCacCents)) + '</strong></div>';
    }
    // Active headcount uses the same Nov 30 snapshot as the Active students trend
    // (trendAnchorBook). The studio catalog's active field is a different sample
    // and must not appear beside that trend.
    var anchors = trendAnchorBook().anchors;
    function membersOf(school) {
      var anchored = anchors[school.locationId];
      return anchored == null ? school.activeMembers : anchored;
    }
    var liveToday = deskLive && ctx.ui && ctx.ui.crmToday ? ctx.ui.crmToday : null;
    var crm = liveToday || (ctx.ui && ctx.ui.crmVitals && ctx.ui.crmVitals.enabled ? ctx.ui.crmVitals : null);
    var missingLive = deskLive && !liveToday;
    var revenueLabel = ((crm || deskLive) ? 'Revenue this month' : 'Collected') + revenueOnly(crm);
    var revenueValue = crm && crm.revenueCents != null ? crm.revenueCents : (deskLive ? null : collected);
    var memberValue = crm ? crm.headcount : (deskLive ? null : sum(membersOf));
    var trialsValue = liveToday ? liveToday.trialsThisWeek : (deskLive ? null : sum(function (school) { return school.trialsThisWeek; }));
    var attendanceValue = liveToday ? liveToday.attendanceToday : (deskLive ? null : sum(function (school) { return school.attendanceToday; }));
    var noMoney = !!liveToday && liveToday.revenueCents == null;
    // Without today's answer for this school the tile is a dash, so nothing goes under it.
    var took = !missingLive && crm && crm.revenueCents != null ? collectedOf(crm) : null;
    var trialsTile = tile(missingLive || trialsValue == null ? '—' : String(trialsValue), 'Trials this week');
    // On the live desk the number opens the list of first classes that are coming. Go Ninja has no first classes.
    if (deskLive && schools.some(function (school) { return !/^goninja/.test(school.locationId || ''); })) trialsTile = trialsTile.replace('<div class="kpi">', '<a class="kpi" href="#first-classes">').replace(/<\/div>$/, '</a>');
    var tiles = (noMoney ? '' : tile(missingLive || (crm && crm.revenueCents == null) || revenueValue == null ? '—' : moneyText(revenueValue), revenueLabel, took ? 'Total collected ' + moneyText(took.totalCents) : '')) +
      tile(missingLive || memberValue == null ? '—' : String(memberValue), 'Active members') +
      trialsTile +
      tile(missingLive || attendanceValue == null ? '—' : String(attendanceValue), 'Attendance today') +
      (deskLive ? '' : tile(moneyText(projected), 'Projected') + tile(goal ? moneyText(goal) : '—', 'Month goal')) +
      (deskLive ? '' : metricTiles);
    var breakdown = '';
    if (picked.scope === 'all' && schools.length > 1) {
      var body = schools.map(function (school) {
        var tuition = 0;
        if (report) {
          var found = (report.schools || []).filter(function (row) { return row.locationId === school.locationId; })[0];
          if (found && found.current) tuition = found.current.scheduledCents;
        }
        var liveSchool = liveToday && liveToday.schools ? liveToday.schools.filter(function (row) { return row.locationId === school.locationId; })[0] : null;
        return '<tr><td data-label="School"><button type="button" data-act="school-pick" data-id="' + esc(school.locationId) + '">' + esc(school.short || school.name) + '</button></td>' +
          '<td data-label="Members">' + (deskLive ? (liveSchool ? liveSchool.members : (liveToday ? 0 : '—')) : membersOf(school)) + '</td>' +
          (deskLive ? '' : '<td data-label="Collected">' + esc(moneyText(school.mtdCollectedCents)) + '</td>' +
          '<td data-label="Tuition">' + esc(moneyText(tuition)) + '</td>' +
          '<td data-label="Goal">' + esc(moneyText(MONTH_GOALS[school.locationId] || 0)) + '</td>') + '</tr>';
      }).join('');
      breakdown = '<h3>By school</h3><div class="school-break-wrap"><table class="school-break"><thead><tr><th>School</th><th>Members</th>' + (deskLive ? '' : '<th>Collected</th><th>Tuition</th><th>Goal</th>') + '</tr></thead><tbody>' + body + '</tbody></table></div>';
    }
    var empty = schools.length ? '' : '<p class="quiet">No school is assigned to this login.</p>';
    var sourceNote = deskLive
      ? (noMoney ? 'Active members, classes,' : 'Revenue, active members, classes,') + ' check-ins, and leads are from the live CRM.'
      : (crm
        ? 'Revenue and active members are from CRM invoices and memberships, not a GymDesk snapshot.'
        : 'Sandbox totals. Belt testing is included with tuition.');
    var chargeNote = deskLive ? '' : ' Nothing was sent or charged.';
    var projectedNote = deskLive ? '' : '<p class="meta">Projected is collected plus 96% of tuition still ahead this month.</p>';
    return '<section class="pulse vital" aria-label="Vital Stats"><div class="pulse-head"><h2>Vital Stats</h2><p class="meta">' + esc(title) + '. ' + esc(sourceNote) + chargeNote + '</p></div>' +
      empty + '<div class="vital-feature">' + vitalTrendsHtml(ctx, schools) + '<p class="vital-today-kicker">Today</p><div class="kpis vital-kpis vital-today">' + tiles + '</div>' + projectedNote + '</div>' + (ctx.afterToday || '') + (deskLive ? '' : tuitionCard(ctx, report, picked.scope) + locationCompareCard(ctx)) + breakdown + '</section>';
  }

  function switcher(ctx) {
    var esc = ctx.esc;
    var views = [['members', 'Members'], ['cancels', 'Holds & cancellations'], ['camp', 'Camp'], ['academy', 'Academy'], ['leads', 'Leads'], ['photos', 'Photos'], ['referrals', 'Referrals'], ['map', 'Map'], ['funnel', 'Funnel'], ['belttest', 'Testing events'], ['metrics', 'Metrics'], ['retention', 'Retention'], ['testing', 'Testing'], ['report', 'Report'], ['quizzes', 'Quizzes'], ['growth', 'Growth']];
    if (globalThis.CrmLivePages) views = views.filter(function (view) { return globalThis.CrmLivePages.ready('people', view[0]); });
    var current = views[0];
    var chips = views.map(function (view) {
      var on = ctx.ui.peopleView === view[0];
      if (on) current = view;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" role="menuitem" data-act="people-view" data-view="' + view[0] + '">' + esc(view[1]) + '</button>';
    }).join('');
    // A native <details> dropdown: the picker collapses the people views into one button, and it
    // re-closes automatically on re-render (the markup is replaced after a pick). The buttons
    // keep their existing data-act="people-view" wiring.
    return '<details class="people-switch"><summary class="people-switch-btn"><span class="ps-current">' + esc(current[1]) + '</span><span class="ps-chev" aria-hidden="true">▾</span></summary>' +
      '<div class="people-switch-menu" role="menu" aria-label="People views">' + chips + '</div></details>';
  }

  /** `extra` is a button between the name and the message bubble. Only the member list passes one. */
  function line(ctx, row, act, meta, extra) {
    var esc = ctx.esc;
    var id = esc(row.id);
    var name = esc(row.first + ' ' + row.last);
    var face = row.avatarUrl
      ? '<img class="face" alt="" src="' + esc(row.avatarUrl) + '">'
      : '<span class="face">' + esc(String(row.first || '?').slice(0, 1)) + '</span>';
    var frame = ctx.beltFrame ? ctx.beltFrame(row) : '';
    var bars = ctx.degreeBars ? ctx.degreeBars(row) : '';
    return '<div class="roster-line"><button type="button" class="rowbtn roster-row" data-act="' + act + '" data-id="' + id + '" data-quick-for="' + id + '">' +
      '<span class="avatar' + (frame ? ' ' + frame : '') + '">' + face + bars + '</span>' +
      '<span><strong>' + name + '</strong><span class="meta">' + meta + '</span></span></button>' + (extra || '') +
      (deskLive() && ctx.ui && ctx.ui.access && ctx.ui.access.messaging !== true ? ''
        : (deskLive() ? '<button type="button" class="iconbtn" data-act="compose-member" data-channel="text" data-id="' + id + '" aria-label="Text ' + name + '">'
          : '<button type="button" class="iconbtn" data-act="quick" data-id="' + id + '" aria-label="Quick actions for ' + name + '">') + ctx.icon('message') + '</button>') + '</div>';
  }

  function deskLive() {
    return typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true;
  }

  function lookup(id) {
    if (deskLive()) return null;
    var person = PEOPLE[id];
    if (!person) return null;
    var school = SCHOOLS[person.school];
    return {
      id: person.id,
      first: person.first,
      last: person.last,
      role: person.role,
      program: person.program,
      belt: person.belt,
      school: person.school,
      plan: person.plan,
      planCents: person.plan === 'Trial' ? 0 : person.program === 'Go Ninja' ? 8900 : person.plan === 'Legacy' ? 34900 : person.plan === 'ADP' ? 27900 : 20900,
      status: person.status,
      tag: person.status === 'lead' ? 'Trial' : 'Active',
      soldBy: 'Alex Sample',
      card: 'ok',
      note: person.first + ' trains at ' + (school ? school.name : 'the studio') + '.',
      stripes: person.stripes,
      stripesNeed: person.stripesNeed,
      classes: person.classes,
      classesNeed: person.classesNeed,
      lastCheckIn: person.lastCheckIn,
    };
  }

  function merged(preview) {
    var seen = {};
    var rows = (preview || []).filter(function (row) { return row && row.role !== 'parent'; }).map(function (row) {
      seen[row.id] = true;
      if (deskLive()) return row;
      var extra = PEOPLE[row.id];
      if (!extra) return row;
      return Object.assign({}, row, {
        lastCheckIn: extra.lastCheckIn,
        classes: extra.classes,
        classesNeed: extra.classesNeed,
        rankAwardedOn: extra.rankAwardedOn,
        daysNeed: extra.daysNeed,
        program: extra.program,
        belt: extra.belt,
      });
    });
    if (deskLive()) return rows;
    CATALOG.people.forEach(function (person) {
      if (seen[person.id]) return;
      rows.push(lookup(person.id));
    });
    return rows;
  }

  function scoped(rows, scope) {
    if (!scope || scope === 'all') return rows;
    return rows.filter(function (row) { return row.school === scope; });
  }

  function retentionHtml(ctx) {
    var esc = ctx.esc;
    var board = model(ctx).retention;
    var scope = ctx.ui.listScope || 'all';
    var blocks = board.groups.map(function (group) {
      var schools = group.schools.filter(function (school) { return inScope(school.locationId, scope); });
      var count = schools.reduce(function (sum, school) { return sum + school.people.length; }, 0);
      var body = schools.length ? schools.map(function (school) {
        return '<h3>' + esc(school.name) + '</h3>' + school.people.map(function (person) {
          return line(ctx, person, 'open', esc(person.daysOut + ' days out · ' + person.belt + ' · ' + person.program)) +
            '<div class="action-row">' +
            '<button type="button" class="big primary" data-act="retain-miss" data-id="' + esc(person.id) + '">We miss you</button>' +
            '<button type="button" class="big" data-act="log-call" data-id="' + esc(person.id) + '">Log call</button>' +
            '<button type="button" class="big" data-act="retain-snooze" data-id="' + esc(person.id) + '">Snooze 7 days</button>' +
            '<button type="button" class="big" data-act="retain-resolve" data-id="' + esc(person.id) + '">Resolved</button></div>';
        }).join('');
      }).join('') : '<p class="quiet">No one in this band.</p>';
      var countLabel = count === 1 ? '1 student' : count + ' students';
      return '<section class="band band-' + group.tone + '"><h2>' + esc(group.title) + '</h2><p class="meta">' + countLabel + '</p>' + body + '</section>';
    }).join('');
    return '<h1>Miss you</h1><p class="lede">Active students who have not checked in for 7, 14, or 21 days. The check-in is a draft. Nothing is sent.</p>' + blocks;
  }

  /* LVLUP schools only. Go Ninja does not follow the testing cycles. */
  var TEST_SCHOOLS = [
    { id: 'waunakee', name: 'LVLUP Waunakee', active: 140 },
    { id: 'verona', name: 'LVLUP Verona', active: 110 },
    { id: 'eastmad', name: 'LVLUP East Madison', active: 90 },
    { id: 'deforest', name: 'LVLUP DeForest', active: 70 },
  ];
  var SIGNUP_WEEKS = [
    { id: 'w4', title: '4 weeks out' },
    { id: 'w3', title: '3 weeks out' },
    { id: 'w2', title: '2 weeks out' },
    { id: 'w1', title: '1 week out' },
    { id: 'test', title: 'Test week' },
  ];
  var SIGNED = {
    waunakee: { w4: 28, w3: 42, w2: 63, w1: 84, test: 98 },
    verona: { w4: 18, w3: 30, w2: 48, w1: 66, test: 77 },
    eastmad: { w4: 12, w3: 22, w2: 36, w1: 49, test: 58 },
    deforest: { w4: 8, w3: 14, w2: 21, w1: 28, test: 35 },
  };
  var COMPLETED = [
    { id: '2026-c5', name: 'Cycle 5', tested: { waunakee: 91, verona: 70, eastmad: 52, deforest: 31 } },
    { id: '2026-c4', name: 'Cycle 4', tested: { waunakee: 84, verona: 64, eastmad: 48, deforest: 28 } },
    { id: '2026-c3', name: 'Cycle 3', tested: { waunakee: 78, verona: 60, eastmad: 44, deforest: 25 } },
  ];

  function pct(part, whole) {
    if (!whole) return 0;
    return Math.round((part / whole) * 100);
  }

  /** The cycle whose belt test is today or next, or null when none is on the list. Dates live in ui/cycles.js. */
  function upcomingTest(asOf) { return globalThis.CrmCycles.nextTest(asOf); }

  function daysToTest(asOf) {
    return Math.round((Date.parse(upcomingTest(asOf).testFrom + 'T00:00:00Z') - Date.parse(asOf + 'T00:00:00Z')) / 86400000);
  }

  function checkpoint(asOf) {
    if (!upcomingTest(asOf)) return null;
    var days = daysToTest(asOf);
    if (days <= 0) return 'test';
    if (days <= 7) return 'w1';
    if (days <= 14) return 'w2';
    if (days <= 21) return 'w3';
    return 'w4';
  }

  function signupBoard(asOf, store) {
    var adds = store ? bag(store).signupAdds : {};
    var current = checkpoint(asOf);
    var currentIndex = -1;
    SIGNUP_WEEKS.forEach(function (week, index) { if (week.id === current) currentIndex = index; });
    var weeks = SIGNUP_WEEKS.map(function (week, index) {
      var open = index <= currentIndex;
      var schools = TEST_SCHOOLS.map(function (school) {
        var count = open ? SIGNED[school.id][week.id] : 0;
        if (open && week.id === current) count += adds[school.id] || 0;
        count = Math.min(school.active, Math.max(0, count));
        return { locationId: school.id, name: school.name, active: school.active, count: count, percent: open ? pct(count, school.active) : 0 };
      });
      var active = schools.reduce(function (sum, row) { return sum + row.active; }, 0);
      var count = schools.reduce(function (sum, row) { return sum + row.count; }, 0);
      return { id: week.id, title: week.title, open: open, current: week.id === current, active: active, count: count, percent: open ? pct(count, active) : 0, schools: schools };
    });
    var now = weeks[Math.max(0, currentIndex)];
    return { current: current, weeks: weeks, schools: now.schools, total: { active: now.active, count: now.count, percent: now.percent } };
  }

  function signupPct(locationId, asOf, store) {
    var board = signupBoard(asOf, store);
    var row = board.schools.filter(function (school) { return school.locationId === locationId; })[0];
    return row ? row.percent : board.total.percent;
  }

  function meter(percent) {
    return '<div class="bar" aria-hidden="true"><span style="width:' + Math.max(0, Math.min(100, percent)) + '%"></span></div>';
  }

  function signupHtml(ctx) {
    var esc = ctx.esc;
    var test = upcomingTest(ctx.asOf);
    if (!test) return '<section class="signup"><h2>Sign-up countdown</h2><p class="lede">The next test days are not set yet.</p></section>';
    var board = signupBoard(ctx.asOf, ctx.store);
    var now = board.weeks.filter(function (week) { return week.current; })[0];
    var prior = null;
    board.weeks.forEach(function (week, index) { if (week.current && index > 0) prior = board.weeks[index - 1]; });
    var ramp = prior && prior.open ? '<p class="meta">Week over week: ' + prior.percent + '% to ' + now.percent + '% (' + (now.percent - prior.percent >= 0 ? '+' : '') + (now.percent - prior.percent) + ' points).</p>' : '';
    var schools = board.schools.map(function (school) {
      return '<div class="signup-row"><div class="split"><strong>' + esc(school.name) + '</strong><span class="tabular">' + school.count + ' / ' + school.active + ' = ' + school.percent + '%</span></div>' + meter(school.percent) + '</div>';
    }).join('');
    var weeks = board.weeks.map(function (week) {
      var label = week.open ? week.count + ' / ' + week.active + ' = ' + week.percent + '%' : 'Not yet';
      return '<div class="signup-row' + (week.current ? ' on' : '') + '"><div class="split"><strong>' + esc(week.title) + (week.current ? ' · now' : '') + '</strong><span>' + esc(label) + '</span></div>' + (week.open ? meter(week.percent) : '') + '</div>';
    }).join('');
    return '<section class="signup"><h2>Sign-up countdown · Cycle ' + test.cycleNo + ' · ' + esc(test.theme) + '</h2><p class="lede">Belt test ' + esc(globalThis.CrmCycles.testLabel(test)) + '. ' + (daysToTest(ctx.asOf) > 28 ? 'The countdown starts 4 weeks before the test' : esc(now.title)) + '. Signed up / active students. Included with tuition.</p>' +
      '<div class="card"><div class="split"><strong>All schools</strong><span class="tabular">' + board.total.count + ' / ' + board.total.active + ' = ' + board.total.percent + '%</span></div>' + meter(board.total.percent) + ramp + '</div>' +
      schools + '<h3>Ramp</h3>' + weeks + '</section>';
  }

  function testDay(cycleId) { return globalThis.CrmCycles.byId(cycleId).testOn; }

  function cycleReport(cycleId) {
    var cycle = COMPLETED.filter(function (row) { return row.id === cycleId; })[0] || COMPLETED[0];
    var schools = TEST_SCHOOLS.map(function (school) {
      var tested = cycle.tested[school.id];
      return { locationId: school.id, name: school.name, active: school.active, tested: tested, percent: pct(tested, school.active) };
    });
    var active = schools.reduce(function (sum, row) { return sum + row.active; }, 0);
    var tested = schools.reduce(function (sum, row) { return sum + row.tested; }, 0);
    return { id: cycle.id, name: cycle.name, testOn: testDay(cycle.id), schools: schools, total: { active: active, tested: tested, percent: pct(tested, active) } };
  }

  function reportCsv(cycleId) {
    var report = cycleReport(cycleId);
    var lines = ['Cycle,Test date,School,Active students,Tested,Percent'];
    report.schools.forEach(function (school) {
      lines.push([report.name, report.testOn, school.name, school.active, school.tested, school.percent].join(','));
    });
    lines.push([report.name, report.testOn, 'All schools', report.total.active, report.total.tested, report.total.percent].join(','));
    return lines.join('\n') + '\n';
  }

  function downloadReport(csv, cycleId) {
    if (!globalThis.document) return;
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = 'testing-participation-' + (cycleId || 'cycle') + '.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function reportHtml(ctx) {
    var esc = ctx.esc;
    var cycleId = ctx.ui.reportCycle || '2026-c5';
    var compareId = ctx.ui.reportCompare || '2026-c4';
    var primary = cycleReport(cycleId);
    var compare = compareId && compareId !== cycleId ? cycleReport(compareId) : null;
    function options(selected) {
      return COMPLETED.map(function (cycle) {
        return '<option value="' + esc(cycle.id) + '"' + (cycle.id === selected ? ' selected' : '') + '>' + esc(cycle.name + ' · ' + testDay(cycle.id)) + '</option>';
      }).join('');
    }
    function column(report) {
      return '<article class="card"><h3>' + esc(report.name) + '</h3><p class="meta">Test date ' + esc(report.testOn) + ' · Included with tuition</p>' +
        '<div class="split"><strong>All schools</strong><span class="tabular">' + report.total.tested + ' / ' + report.total.active + ' = ' + report.total.percent + '%</span></div>' + meter(report.total.percent) +
        report.schools.map(function (school) {
          return '<div class="signup-row"><div class="split"><strong>' + esc(school.name) + '</strong><span class="tabular">' + school.tested + ' / ' + school.active + ' = ' + school.percent + '%</span></div>' + meter(school.percent) + '</div>';
        }).join('') + '</article>';
    }
    return '<h1>Post-cycle report</h1><p class="lede">Share of each school that tested. Included with tuition.</p>' +
      '<div class="fee-grid"><label>Cycle<select id="report-cycle">' + options(primary.id) + '</select></label>' +
      '<label>Compare<select id="report-compare"><option value="">None</option>' + options(compare ? compare.id : '') + '</select></label></div>' +
      '<button type="button" class="big" data-act="report-apply">Show report</button>' +
      '<button type="button" class="big primary" data-act="report-csv" data-id="' + esc(primary.id) + '">Download CSV</button>' +
      '<div class="fee-pair">' + column(primary) + (compare ? column(compare) : '') + '</div>';
  }

  function testingHtml(ctx) {
    var esc = ctx.esc;
    var board = model(ctx).testing;
    var scope = ctx.ui.listScope || 'all';
    var marks = bag(ctx.store).marks;
    var bands = board.bands.map(function (band) {
      var people = band.people.filter(function (person) { return inScope(person.school, scope); });
      var rows = people.length ? people.map(function (person) {
        var mark = marks[person.id] || {};
        var badge = mark.roster ? '<span class="badge ok">On the roster</span>' : mark.invite ? '<span class="badge">Invite drafted</span>' : '';
        var gap = person.band === 'ready'
          ? 'Classes and time in rank are both met'
          : person.classGap + ' classes left · ' + person.dayGap + ' days left';
        return line(ctx, person, 'open', esc(person.belt + ' · ' + person.classesAttended + ' of ' + person.classesRequired + ' classes · ' + gap)) +
          '<div class="action-row">' + badge +
          '<button type="button" class="big primary" data-act="test-invite" data-id="' + esc(person.id) + '">Send Testing Invite</button>' +
          '<button type="button" class="big" data-act="test-roster" data-id="' + esc(person.id) + '">Add to roster</button></div>';
      }).join('') : '<p class="quiet">No one in this band.</p>';
      return '<section class="band"><h2>' + esc(band.title) + '</h2><p class="meta">' + people.length + '</p>' + rows + '</section>';
    }).join('');
    return '<h1>Ready to test</h1><p class="lede">Belt testing is included with tuition. Invites are drafts and are not sent.</p>' +
      '<p class="fee-note">Included with tuition</p>' + signupHtml(ctx) + bands;
  }

  function quizzesHtml(ctx) {
    var esc = ctx.esc;
    var board = model(ctx).quizzes;
    var openId = ctx.ui.quizId || board.quizzes[0].id;
    var quiz = board.quizzes.filter(function (row) { return row.id === openId; })[0] || board.quizzes[0];
    var scope = ctx.ui.listScope || 'all';
    var roster = students().filter(function (person) { return inScope(person.school, scope); });
    var chosen = ctx.ui.quizPerson || (roster[0] && roster[0].id) || '';
    var list = board.quizzes.map(function (row) {
      var on = row.id === quiz.id ? ' on' : '';
      return '<button type="button" class="chip' + on + '" data-act="quiz-open" data-id="' + esc(row.id) + '">' + esc(row.belt + ' · ' + row.cycle) + '</button>';
    }).join('');
    var questions = quiz.questions.map(function (question, index) {
      var choices = question.choices.map(function (choice, choiceIndex) {
        var picked = ctx.ui.quizAnswers && ctx.ui.quizAnswers[question.id] === choiceIndex;
        return '<button type="button" class="choice' + (picked ? ' on' : '') + '" data-act="quiz-choice" data-qid="' + esc(question.id) + '" data-choice="' + choiceIndex + '">' + esc(choice) + '</button>';
      }).join('');
      return '<fieldset class="quiz-q"><legend>' + (index + 1) + '. ' + esc(question.prompt) + '</legend>' + choices + '</fieldset>';
    }).join('');
    var options = roster.map(function (person) {
      return '<option value="' + esc(person.id) + '"' + (person.id === chosen ? ' selected' : '') + '>' + esc(person.first + ' ' + person.last) + '</option>';
    }).join('');
    var attempts = board.attempts.filter(function (row) {
      var person = PEOPLE[row.personId];
      return person && inScope(person.school, scope);
    }).map(function (row) {
      return '<div class="card quiz-score"><strong>' + esc(row.personName) + '</strong><div class="meta">' + esc(row.quizTitle) + ' · ' + esc(row.takenOn) + '</div>' +
        '<span class="badge' + (row.passed ? ' ok' : '') + '">' + (row.passed ? 'Passed' : 'Not yet') + ' · ' + esc(String(row.scorePct)) + '%</span></div>';
    }).join('');
    return '<h1>Curriculum quizzes</h1><p class="lede">Belt knowledge and terminology for the current cycle. A pass is ' + esc(String(board.passPct)) + '% or better. Rank readiness stays on Testing.</p>' +
      '<div class="chips">' + list + '</div>' +
      '<article class="card quiz-card"><h2>' + esc(quiz.title) + '</h2><p class="meta">' + esc(quiz.program + ' · ' + quiz.belt + ' · ' + quiz.cycle) + '</p>' +
      questions +
      '<label>Student<select id="quiz-person">' + options + '</select></label>' +
      '<button type="button" class="big primary" data-act="quiz-score" data-id="' + esc(quiz.id) + '">Save score</button></article>' +
      '<h2>Add a question</h2><div class="card stack"><label>Question<input id="quiz-prompt" placeholder="What does charyeot mean?"></label>' +
      '<label>Choice A<input id="quiz-a" placeholder="Attention"></label><label>Choice B<input id="quiz-b" placeholder="Bow"></label>' +
      '<label>Correct choice<select id="quiz-answer"><option value="0">Choice A</option><option value="1">Choice B</option></select></label>' +
      '<button type="button" class="big" data-act="quiz-add" data-id="' + esc(quiz.id) + '">Add question</button></div>' +
      '<h2>Scores</h2>' + (attempts || '<p class="quiet">No scores for this school yet.</p>');
  }

  function bubbleHtml(ctx) {
    if (!ctx.ui.quickId) return '';
    var person = PEOPLE[ctx.ui.quickId] || null;
    var preview = (ctx.preview || []).filter(function (row) { return row.id === ctx.ui.quickId; })[0];
    var row = person || preview;
    if (!row) return '';
    var esc = ctx.esc;
    var school = SCHOOLS[row.school];
    var last = person ? person.lastCheckIn : 'this week';
    return '<div class="quick-pop" role="dialog" aria-label="Quick actions" data-for="' + esc(row.id) + '">' +
      '<div class="split"><strong>' + esc(row.first + ' ' + row.last) + '</strong><button type="button" class="ghost" data-act="quick-close">Close</button></div>' +
      '<p class="meta">' + esc((row.belt || 'Student') + ' · ' + (row.program || 'Class') + (school ? ' · ' + school.name : '')) + '</p>' +
      '<p class="meta">Last check-in ' + esc(last) + '</p>' +
      '<div class="stack">' +
      '<button type="button" class="big primary" data-act="draft-sms" data-id="' + esc(row.id) + '">Draft SMS</button>' +
      '<button type="button" class="big" data-act="draft-email" data-id="' + esc(row.id) + '">Draft Email</button>' +
      '<button type="button" class="big" data-act="log-call" data-id="' + esc(row.id) + '">Log Call</button>' +
      '<label>Quick note<textarea id="quick-note" rows="3" placeholder="Left a note at the desk."></textarea></label>' +
      '<button type="button" class="big" data-act="save-note" data-id="' + esc(row.id) + '">Save note</button>' +
      '</div><p class="meta">Drafts stay in the CRM. Nothing is sent.</p></div>';
  }

  function placeQuick() {
    if (!globalThis.document) return;
    var pop = document.querySelector('.quick-pop');
    if (!pop) return;
    var id = pop.getAttribute('data-for');
    var anchor = document.querySelector('.iconbtn[data-id="' + id + '"]');
    if (!anchor) return;
    var rect = anchor.getBoundingClientRect();
    var width = pop.offsetWidth;
    var header = 56;
    var footer = window.innerWidth < 900 ? 96 : 16;
    var room = window.innerHeight - header - footer;
    pop.style.maxHeight = room + 'px';
    var height = Math.min(pop.offsetHeight, room);
    var left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    var top = rect.bottom + 8;
    if (top + height > window.innerHeight - footer) top = rect.top - height - 8;
    if (top < header) top = header;
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }

  function personOf(id) {
    return PEOPLE[id] || null;
  }

  function post(ctx, path, body) {
    if (!ctx.live || !ctx.api) return Promise.resolve({ demo: true, ok: false });
    return ctx.api(path, { method: 'POST', body: body });
  }

  function wrote(ctx, res, text) {
    ctx.ui.holdScroll = true;
    if (!ctx.live || !res || res.demo) {
      ctx.toast('ok', text);
      return;
    }
    if (res.offline || !res.ok) ctx.toast('ok', 'Saved on this device. The sandbox did not take it. Nothing was sent.');
    else ctx.toast('ok', text);
  }

  function rememberDraft(ctx, person, channel, draft) {
    bag(ctx.store).drafts.unshift({
      id: 'draft-' + Date.now(),
      personKey: person.id,
      locationId: person.school,
      channel: channel,
      body: draft.body,
      templateId: draft.templateId,
      sent: false,
      charged: false,
    });
    ctx.save();
  }

  function handle(act, el, ctx) {
    var id = el.getAttribute('data-id');
    if (act === 'vital-range') {
      ctx.ui.vitalRange = el.getAttribute('data-months') === '12' ? 12 : 6;
      ctx.ui.vitalPoint = '';
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'vital-card') {
      ctx.ui.vitalOpen = ctx.ui.vitalOpen === id ? '' : id;
      ctx.ui.vitalPoint = '';
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'vital-point') {
      ctx.ui.vitalOpen = id || ctx.ui.vitalOpen;
      ctx.ui.vitalPoint = el.getAttribute('data-month') || '';
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'report-apply') {
      var cycle = (document.getElementById('report-cycle') || {}).value || '2026-c5';
      var compare = (document.getElementById('report-compare') || {}).value || '';
      ctx.ui.reportCycle = cycle;
      ctx.ui.reportCompare = compare;
      ctx.render();
      return true;
    }
    if (act === 'report-csv') {
      var cycle = el.getAttribute('data-id') || '2026-c5';
      downloadReport(reportCsv(cycle), cycle);
      if (ctx.live && ctx.api) ctx.api('/v1/studio/testing-report.csv?cycle=' + encodeURIComponent(cycle));
      ctx.toast('ok', 'CSV saved on this device. Included with tuition.');
      return true;
    }
    if (act === 'people-view') {
      ctx.ui.peopleView = el.getAttribute('data-view') || 'members';
      ctx.ui.quickId = '';
      if (ctx.ui.peopleView === 'referrals') history.replaceState(null, '', '#referrals');
      else if (ctx.ui.peopleView === 'photos') history.replaceState(null, '', '#photos');
      else if (ctx.ui.peopleView === 'metrics') history.replaceState(null, '', '#metrics');
      else if (ctx.ui.peopleView === 'camp') history.replaceState(null, '', '#camp');
      else if (ctx.ui.peopleView === 'academy') history.replaceState(null, '', '#academy');
      else if (ctx.ui.peopleView === 'members') history.replaceState(null, '', '#members');
      else if (ctx.ui.peopleView === 'cancels') history.replaceState(null, '', '#cancels');
      ctx.render();
      return true;
    }
    if (act === 'list-scope') {
      var scope = el.getAttribute('data-id') || 'all';
      ctx.ui.listScope = scope;
      ctx.store.schoolScope = scope;
      if (scope !== 'all') ctx.store.staffSchool = scope;
      try { localStorage.setItem('lvlupStaffSchoolScope', scope); } catch (err) { /* private mode */ }
      ctx.save();
      ctx.render();
      return true;
    }
    if (act === 'pulse-school') {
      ctx.store.staffSchool = id;
      ctx.store.schoolScope = id;
      ctx.ui.listScope = id;
      try { localStorage.setItem('lvlupStaffSchoolScope', id); } catch (err) { /* private mode */ }
      ctx.ui.holdScroll = true;
      ctx.save();
      ctx.toast('ok', (SCHOOLS[id] ? SCHOOLS[id].name : 'That school') + ' is on the desk.');
      return true;
    }
    if (act === 'pulse-jump') {
      ctx.store.staffSchool = id;
      ctx.store.schoolScope = id;
      ctx.ui.listScope = id;
      try { localStorage.setItem('lvlupStaffSchoolScope', id); } catch (err) { /* private mode */ }
      ctx.ui.tab = 'people';
      ctx.ui.peopleView = el.getAttribute('data-to') || 'members';
      ctx.ui.quickId = '';
      ctx.save();
      ctx.render();
      return true;
    }
    if (act === 'quick') {
      ctx.ui.quickId = ctx.ui.quickId === id ? '' : id;
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'quick-close') {
      ctx.ui.quickId = '';
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'draft-sms' || act === 'draft-email' || act === 'log-call' || act === 'save-note') {
      var person = personOf(id);
      if (!person) return false;
      var school = SCHOOLS[person.school];
      var channel = act === 'draft-sms' ? 'sms' : act === 'draft-email' ? 'email' : act === 'log-call' ? 'call' : 'note';
      var note = '';
      if (channel === 'note' && globalThis.document) {
        var box = document.getElementById('quick-note');
        note = box ? box.value : '';
        if (note.replace(/\s+/g, ' ').trim().length < 2) {
          ctx.toast('bad', 'Write a short note.');
          return true;
        }
      }
      var draft = draftBody(channel, person, school.name, note);
      if (channel === 'note' && draft.body.length < 2) {
        ctx.toast('bad', 'Write a short note.');
        return true;
      }
      rememberDraft(ctx, person, channel, draft);
      var label = channel === 'sms' ? 'SMS draft saved.' : channel === 'email' ? 'Email draft saved.' : channel === 'call' ? 'Call logged.' : 'Note saved.';
      post(ctx, '/v1/studio/outreach', { personKey: person.id, locationId: person.school, channel: channel, note: draft.body, asOf: ctx.asOf }).then(function (res) {
        wrote(ctx, res, label + ' Nothing was sent.');
      });
      return true;
    }
    if (act === 'retain-miss' || act === 'retain-snooze' || act === 'retain-resolve') {
      var student = personOf(id);
      if (!student) return false;
      var studio = bag(ctx.store);
      var where = SCHOOLS[student.school].name;
      if (act === 'retain-miss') {
        var miss = draftBody('sms', student, where);
        rememberDraft(ctx, student, 'sms', miss);
        post(ctx, '/v1/studio/retention', { personKey: student.id, locationId: student.school, action: 'miss_you', asOf: ctx.asOf }).then(function (res) {
          wrote(ctx, res, 'We miss you draft saved for ' + student.first + '. Nothing was sent.');
        });
        return true;
      }
      if (act === 'retain-snooze') studio.retention[student.id] = { status: 'snoozed', snoozeUntil: addDays(ctx.asOf, 7) };
      else studio.retention[student.id] = { status: 'resolved' };
      ctx.save();
      post(ctx, '/v1/studio/retention', {
        personKey: student.id,
        locationId: student.school,
        action: act === 'retain-snooze' ? 'snooze' : 'resolved',
        asOf: ctx.asOf,
      }).then(function (res) {
        wrote(ctx, res, act === 'retain-snooze' ? student.first + ' is snoozed for 7 days.' : student.first + ' is marked resolved.');
      });
      return true;
    }
    if (act === 'test-invite' || act === 'test-roster') {
      var athlete = personOf(id);
      if (!athlete || athlete.role !== 'student') return false;
      var marks = bag(ctx.store).marks;
      marks[athlete.id] = marks[athlete.id] || {};
      var action = act === 'test-invite' ? 'invite' : 'roster';
      marks[athlete.id][action] = true;
      if (action === 'invite') {
        var invite = draftBody('email', athlete, SCHOOLS[athlete.school].name);
        invite.templateId = 'testing_invite';
        invite.body = athlete.first + ' is ready to test at ' + SCHOOLS[athlete.school].name + '. Belt testing is included with tuition. This invite was saved as a draft and was not sent.';
        rememberDraft(ctx, athlete, 'email', invite);
      } else {
        var adds = bag(ctx.store).signupAdds;
        adds[athlete.school] = (adds[athlete.school] || 0) + 1;
        ctx.save();
      }
      post(ctx, '/v1/studio/testing', { personKey: athlete.id, locationId: athlete.school, action: action, asOf: ctx.asOf }).then(function (res) {
        wrote(ctx, res, action === 'invite'
          ? 'Testing invite drafted for ' + athlete.first + '. Included with tuition. Nothing was sent.'
          : athlete.first + ' is on the testing roster. Included with tuition.');
      });
      return true;
    }
    if (act === 'quiz-open') {
      ctx.ui.quizId = id;
      ctx.ui.quizAnswers = {};
      ctx.render();
      return true;
    }
    if (act === 'quiz-choice') {
      ctx.ui.quizAnswers = ctx.ui.quizAnswers || {};
      ctx.ui.quizAnswers[el.getAttribute('data-qid')] = Number(el.getAttribute('data-choice'));
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'quiz-score') {
      var quiz = CATALOG.quizzes.filter(function (row) { return row.id === id; })[0];
      var extras = bag(ctx.store).questions;
      var questions = quiz.questions.concat(extras.filter(function (question) { return question.id.indexOf(quiz.id + '-') === 0; }));
      var answers = questions.map(function (question) { return (ctx.ui.quizAnswers || {})[question.id]; });
      if (answers.some(function (choice) { return choice == null; })) {
        ctx.toast('bad', 'Answer every question.');
        return true;
      }
      var who = (document.getElementById('quiz-person') || {}).value || ctx.ui.quizPerson;
      if (!PEOPLE[who]) {
        ctx.toast('bad', 'Pick a student.');
        return true;
      }
      var scored = scoreAttempt(id, answers, extras);
      bag(ctx.store).attempts.unshift({ id: 'local-' + Date.now(), personId: who, quizId: id, scorePct: scored.scorePct, passed: scored.passed, takenOn: ctx.asOf });
      ctx.ui.quizPerson = who;
      ctx.save();
      post(ctx, '/v1/studio/quizzes', { action: 'attempt', quizId: id, personKey: who, answers: answers, asOf: ctx.asOf }).then(function (res) {
        wrote(ctx, res, PEOPLE[who].first + (scored.passed ? ' passed' : ' did not pass yet') + ' with ' + scored.scorePct + '%.');
      });
      return true;
    }
    if (act === 'quiz-add') {
      var prompt = ((document.getElementById('quiz-prompt') || {}).value || '').replace(/\s+/g, ' ').trim();
      var choiceA = ((document.getElementById('quiz-a') || {}).value || '').replace(/\s+/g, ' ').trim();
      var choiceB = ((document.getElementById('quiz-b') || {}).value || '').replace(/\s+/g, ' ').trim();
      if (prompt.length < 2 || choiceA.length < 2 || choiceB.length < 2) {
        ctx.toast('bad', 'Write a short question and two choices.');
        return true;
      }
      if (/tel:|sms:/i.test(prompt + choiceA + choiceB)) {
        ctx.toast('bad', 'Leave phone numbers off this form.');
        return true;
      }
      var answer = Number((document.getElementById('quiz-answer') || {}).value || 0) === 1 ? 1 : 0;
      var qid = id + '-' + String(Date.now()).slice(-8);
      bag(ctx.store).questions.push({ id: qid, prompt: prompt, choices: [choiceA, choiceB], answer: answer });
      ctx.ui.quizId = id;
      ctx.save();
      post(ctx, '/v1/studio/quizzes', { action: 'question', quizId: id, prompt: prompt, choiceA: choiceA, choiceB: choiceB, answer: answer }).then(function (res) {
        wrote(ctx, res, 'Question added for instructors.');
      });
      return true;
    }
    return false;
  }

  return {
    ownerPulse: ownerPulse,
    retentionQueue: retentionQueue,
    testingBoard: testingBoard,
    quizBoard: quizBoard,
    scoreAttempt: scoreAttempt,
    testingReadiness: testingReadiness,
    pulseHtml: pulseHtml,
    ninjaTrendsHtml: ninjaTrendsHtml,
    vitalSeries: vitalSeries,
    switcher: switcher,
    line: line,
    retentionHtml: retentionHtml,
    testingHtml: testingHtml,
    reportHtml: reportHtml,
    signupBoard: signupBoard,
    reportCsv: reportCsv,
    quizzesHtml: quizzesHtml,
    bubbleHtml: bubbleHtml,
    placeQuick: placeQuick,
    lookup: lookup,
    merged: merged,
    scoped: scoped,
    handle: handle,
    schools: CATALOG.schools,
  };
});
