/* Staff studio tools. Demo data lives in this file. Live mode posts the same actions to /v1/studio. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CrmStudio = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var CATALOG = JSON.parse('{"passPct":70,"feeModel":"included_2027","beltTestFeeCents":0,"schools":[{"id":"waunakee","brand":"lvlup","name":"LVLUP Waunakee","short":"Waunakee","qr":"WAUNAKEE","active":140,"trials":6,"attendance":18,"collectedCents":2400000,"draftsCents":800000},{"id":"verona","brand":"lvlup","name":"LVLUP Verona","short":"Verona","qr":"VERONA","active":110,"trials":5,"attendance":13,"collectedCents":1900000,"draftsCents":600000},{"id":"eastmad","brand":"lvlup","name":"LVLUP East Madison","short":"East Madison","qr":"EASTMAD","active":90,"trials":4,"attendance":11,"collectedCents":1600000,"draftsCents":500000},{"id":"deforest","brand":"lvlup","name":"LVLUP DeForest","short":"DeForest","qr":"DEFOREST","active":70,"trials":2,"attendance":8,"collectedCents":900000,"draftsCents":300000},{"id":"goninjaW","brand":"goninja","name":"Go Ninja Waunakee","short":"Go Ninja Waunakee","qr":"GNW","active":48,"trials":3,"attendance":7,"collectedCents":420000,"draftsCents":80000},{"id":"goninjaV","brand":"goninja","name":"Go Ninja Verona","short":"Go Ninja Verona","qr":"GNV","active":36,"trials":2,"attendance":5,"collectedCents":300000,"draftsCents":70000}],"people":[{"id":"morgan","first":"Morgan","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Yellow","school":"waunakee","plan":"Core","classes":24,"classesNeed":24,"rankAwardedOn":"2026-08-15","daysNeed":60,"lastCheckIn":"2026-11-26","stripes":0,"stripesNeed":3},{"id":"riley","first":"Riley","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Yellow","school":"waunakee","plan":"Core","classes":22,"classesNeed":24,"rankAwardedOn":"2026-09-01","daysNeed":60,"lastCheckIn":"2026-11-26","stripes":2,"stripesNeed":3},{"id":"parker","first":"Parker","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Orange","school":"waunakee","plan":"Core","classes":8,"classesNeed":24,"rankAwardedOn":"2026-11-01","daysNeed":60,"lastCheckIn":"2026-11-18","stripes":0,"stripesNeed":3},{"id":"rowan","first":"Rowan","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Camo","school":"waunakee","plan":"Core","classes":10,"classesNeed":24,"rankAwardedOn":"2026-10-01","daysNeed":60,"lastCheckIn":"2026-11-05","stripes":1,"stripesNeed":3},{"id":"casey","first":"Casey","last":"Sample","role":"lead","status":"lead","program":"Taekwondo","belt":"New","school":"waunakee","plan":"Trial","classes":1,"classesNeed":8,"rankAwardedOn":"2026-11-20","daysNeed":30,"lastCheckIn":"2026-11-25","stripes":0,"stripesNeed":1},{"id":"harper","first":"Harper","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Green","school":"eastmad","plan":"Core","classes":24,"classesNeed":24,"rankAwardedOn":"2026-08-01","daysNeed":60,"lastCheckIn":"2026-11-27","stripes":1,"stripesNeed":3},{"id":"finley","first":"Finley","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"White","school":"eastmad","plan":"Core","classes":4,"classesNeed":16,"rankAwardedOn":"2026-10-20","daysNeed":45,"lastCheckIn":"2026-11-12","stripes":0,"stripesNeed":3},{"id":"sage","first":"Sage","last":"Sample","role":"lead","status":"lead","program":"Taekwondo","belt":"New","school":"eastmad","plan":"Trial","classes":0,"classesNeed":8,"rankAwardedOn":"2026-11-24","daysNeed":30,"lastCheckIn":"2026-11-26","stripes":0,"stripesNeed":1},{"id":"blake","first":"Blake","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Red","school":"verona","plan":"Leadership","classes":30,"classesNeed":30,"rankAwardedOn":"2026-07-15","daysNeed":90,"lastCheckIn":"2026-11-24","stripes":0,"stripesNeed":1},{"id":"reese","first":"Reese","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Yellow","school":"verona","plan":"Core","classes":22,"classesNeed":24,"rankAwardedOn":"2026-09-10","daysNeed":60,"lastCheckIn":"2026-11-08","stripes":2,"stripesNeed":3},{"id":"elliot","first":"Elliot","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Orange","school":"verona","plan":"Core","classes":12,"classesNeed":24,"rankAwardedOn":"2026-10-01","daysNeed":60,"lastCheckIn":"2026-11-20","stripes":1,"stripesNeed":3},{"id":"hayden","first":"Hayden","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Camo","school":"deforest","plan":"Core","classes":24,"classesNeed":24,"rankAwardedOn":"2026-09-01","daysNeed":60,"lastCheckIn":"2026-11-25","stripes":0,"stripesNeed":3},{"id":"quinn","first":"Quinn","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"Green","school":"deforest","plan":"Core","classes":23,"classesNeed":24,"rankAwardedOn":"2026-08-28","daysNeed":60,"lastCheckIn":"2026-11-04","stripes":1,"stripesNeed":3},{"id":"drew","first":"Drew","last":"Sample","role":"student","status":"active","program":"Taekwondo","belt":"White","school":"deforest","plan":"Core","classes":6,"classesNeed":16,"rankAwardedOn":"2026-11-10","daysNeed":45,"lastCheckIn":"2026-11-19","stripes":0,"stripesNeed":3},{"id":"logan","first":"Logan","last":"Sample","role":"lead","status":"lead","program":"Taekwondo","belt":"New","school":"deforest","plan":"Trial","classes":1,"classesNeed":8,"rankAwardedOn":"2026-11-22","daysNeed":30,"lastCheckIn":"2026-11-22","stripes":0,"stripesNeed":1},{"id":"robin","first":"Robin","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"Yellow","school":"goninjaW","plan":"Movement","classes":12,"classesNeed":12,"rankAwardedOn":"2026-09-01","daysNeed":45,"lastCheckIn":"2026-11-26","stripes":0,"stripesNeed":2},{"id":"avery","first":"Avery","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"White","school":"goninjaW","plan":"Movement","classes":6,"classesNeed":12,"rankAwardedOn":"2026-10-15","daysNeed":45,"lastCheckIn":"2026-11-10","stripes":1,"stripesNeed":2},{"id":"cameron","first":"Cameron","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"Yellow","school":"goninjaW","plan":"Movement","classes":10,"classesNeed":12,"rankAwardedOn":"2026-10-01","daysNeed":45,"lastCheckIn":"2026-11-25","stripes":1,"stripesNeed":2},{"id":"noah","first":"Noah","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"White","school":"goninjaW","plan":"Movement","classes":3,"classesNeed":12,"rankAwardedOn":"2026-11-01","daysNeed":45,"lastCheckIn":"2026-11-06","stripes":0,"stripesNeed":2},{"id":"taylor","first":"Taylor","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"Orange","school":"goninjaV","plan":"Movement","classes":12,"classesNeed":12,"rankAwardedOn":"2026-08-01","daysNeed":45,"lastCheckIn":"2026-11-21","stripes":0,"stripesNeed":2},{"id":"jamie","first":"Jamie","last":"Sample","role":"student","status":"active","program":"Go Ninja","belt":"White","school":"goninjaV","plan":"Movement","classes":7,"classesNeed":12,"rankAwardedOn":"2026-10-20","daysNeed":45,"lastCheckIn":"2026-11-13","stripes":0,"stripesNeed":2},{"id":"skyler","first":"Skyler","last":"Sample","role":"lead","status":"lead","program":"Go Ninja","belt":"New","school":"goninjaV","plan":"Trial","classes":1,"classesNeed":8,"rankAwardedOn":"2026-11-18","daysNeed":30,"lastCheckIn":"2026-11-18","stripes":0,"stripesNeed":1}],"quizzes":[{"id":"white-korean","program":"Taekwondo","belt":"White","cycle":"Respect","title":"White belt Korean counts","questions":[{"id":"wk1","prompt":"What is the Korean word for belt?","choices":["Dobok","Ti","Dojang"],"answer":1},{"id":"wk2","prompt":"Which word means three?","choices":["Hana","Dul","Set"],"answer":2},{"id":"wk3","prompt":"What is the training hall called?","choices":["Dojang","Dobok","Charyeot"],"answer":0}]},{"id":"yellow-stances","program":"Taekwondo","belt":"Yellow","cycle":"Foundation","title":"Yellow belt stances and blocks","questions":[{"id":"ys1","prompt":"What is the walking stance called?","choices":["Ap kubi","Ap chagi","Sonnal"],"answer":0},{"id":"ys2","prompt":"What is a low block called?","choices":["Eolgul makki","Arae makki","Dollyo chagi"],"answer":1},{"id":"ys3","prompt":"Which command means attention?","choices":["Kyungye","Baro","Charyeot"],"answer":2}]},{"id":"ninja-safety","program":"Go Ninja","belt":"White","cycle":"Balance","title":"Go Ninja floor safety","questions":[{"id":"ns1","prompt":"What do you do before you climb?","choices":["Look at the coach","Run at the wall","Close your eyes"],"answer":0},{"id":"ns2","prompt":"Grip socks are for which floor?","choices":["The parking lot","The ninja floor","The lobby tile"],"answer":1},{"id":"ns3","prompt":"Where does a spotter stand?","choices":["In the lobby","On the beam","Beside the athlete"],"answer":2}]}],"attempts":[{"id":"att-riley-white","personId":"riley","quizId":"white-korean","scorePct":100,"passed":true,"takenOn":"2026-11-12"},{"id":"att-riley-yellow","personId":"riley","quizId":"yellow-stances","scorePct":67,"passed":false,"takenOn":"2026-11-20"},{"id":"att-morgan-white","personId":"morgan","quizId":"white-korean","scorePct":100,"passed":true,"takenOn":"2026-11-18"},{"id":"att-harper-yellow","personId":"harper","quizId":"yellow-stances","scorePct":100,"passed":true,"takenOn":"2026-11-21"},{"id":"att-avery-ninja","personId":"avery","quizId":"ninja-safety","scorePct":100,"passed":true,"takenOn":"2026-11-11"},{"id":"att-noah-ninja","personId":"noah","quizId":"ninja-safety","scorePct":33,"passed":false,"takenOn":"2026-11-05"}]}');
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

  function qrPayload(kind, locationId) {
    var school = SCHOOLS[locationId];
    if (!school) return '';
    var tag = kind === 'trial' ? 'TRIAL' : kind === 'checkin' ? 'CHECKIN' : 'CHECKOUT';
    return 'LVLUP:' + tag + ':' + school.qr + ':DEMO';
  }

  function qrBoard(locationId) {
    var school = SCHOOLS[locationId] || CATALOG.schools[0];
    var codes = [
      { kind: 'trial', title: 'Walk-In Trial', detail: 'Lobby sign-up code. It saves a trial interest. It does not send a message.' },
      { kind: 'checkin', title: 'Fast Class Check-In', detail: 'Class check-in code for the front desk. It does not store a phone number.' },
      { kind: 'checkout', title: 'Pro Shop and Event Checkout', detail: 'Parent checkout preview. Nothing is charged.' },
    ];
    return {
      locationId: school.id,
      locationName: school.name,
      charges: false,
      sends: false,
      sent: false,
      codes: codes.map(function (code) {
        return {
          kind: code.kind,
          title: code.title,
          detail: code.detail,
          payload: qrPayload(code.kind, school.id),
          charged: false,
          sent: false,
        };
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
      qr: qrBoard(ctx.schoolId),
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
      return '<div class="tuition-row' + (month.current ? ' on' : '') + '">' +
        '<span class="tuition-month">' + esc(month.label) + '</span>' +
        '<span class="tuition-bar" aria-hidden="true"><i style="width:' + width + '%"></i></span>' +
        '<span class="tuition-amt">' + esc(moneyText(month.scheduledCents)) + '</span>' +
        '<span class="tuition-meta">' + month.chargeCount + ' charges · ' + month.memberCount + ' members</span></div>';
    }).join('');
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
      tuitionBars(esc, primary);
    if (separate && separate.current) {
      body += '<h3 class="tuition-split">Go Ninja, shown separately</h3>' +
        '<p class="tuition-now small">' + esc(moneyText(separate.current.scheduledCents)) + '</p>' +
        '<p class="meta">Not included in the LVLUP number. ' + separate.current.chargeCount + ' charges · ' + separate.current.memberCount + ' members this month.</p>' +
        tuitionBars(esc, separate);
    }
    return body + '</section>';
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
    if (ctx.live && remote && remote.charges === false && remote.locationId === picked.scope) report = remote;
    else if (picked.lib) {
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
      var cells = ctx.growthCells && ctx.growthCells.length ? ctx.growthCells : growth.demoCells();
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
    var goninjaInView = schools.some(function (school) { return school.brand === 'goninja'; });
    var lvlupInView = schools.some(function (school) { return school.brand !== 'goninja'; });
    var logos = '';
    if (lvlupInView || !goninjaInView) logos += '<img class="pulse-logo" src="../../images/lvlup-logo.png" alt="LVLUP Martial Arts">';
    if (goninjaInView) logos += '<img class="pulse-logo" src="../../images/goninja-logo.png" alt="Go Ninja">';
    function tile(value, label) {
      return '<div class="kpi"><span>' + esc(label) + '</span><strong>' + esc(value) + '</strong></div>';
    }
    var metricTiles = '';
    if (gp && gp.rollup) {
      metricTiles = '<div class="kpi" data-metric="attrition"><span>Attrition</span><strong>' + esc(growth.formatPct(gp.rollup.attritionPct)) + '</strong></div>' +
        '<div class="kpi" data-metric="cac"><span>Blended CAC</span><strong>' + esc(growth.formatMoney(gp.rollup.blendedCacCents)) + '</strong></div>';
    }
    var tiles = tile(String(sum(function (school) { return school.activeMembers; })), 'Active members') +
      tile(String(sum(function (school) { return school.trialsThisWeek; })), 'Trials this week') +
      tile(String(sum(function (school) { return school.attendanceToday; })), 'Attendance today') +
      tile(moneyText(collected), 'Collected') +
      tile(moneyText(projected), 'Projected') +
      tile(goal ? moneyText(goal) : '—', 'Month goal') +
      metricTiles;
    var breakdown = '';
    if (picked.scope === 'all' && schools.length > 1) {
      var body = schools.map(function (school) {
        var tuition = 0;
        if (report) {
          var found = (report.schools || []).filter(function (row) { return row.locationId === school.locationId; })[0];
          if (found && found.current) tuition = found.current.scheduledCents;
        }
        return '<tr><td data-label="School"><button type="button" data-act="school-pick" data-id="' + esc(school.locationId) + '">' + esc(school.short || school.name) + '</button></td>' +
          '<td data-label="Members">' + school.activeMembers + '</td>' +
          '<td data-label="Collected">' + esc(moneyText(school.mtdCollectedCents)) + '</td>' +
          '<td data-label="Tuition">' + esc(moneyText(tuition)) + '</td>' +
          '<td data-label="Goal">' + esc(moneyText(MONTH_GOALS[school.locationId] || 0)) + '</td></tr>';
      }).join('');
      breakdown = '<h3>By school</h3><div class="school-break-wrap"><table class="school-break"><thead><tr><th>School</th><th>Members</th><th>Collected</th><th>Tuition</th><th>Goal</th></tr></thead><tbody>' + body + '</tbody></table></div>';
    }
    var empty = schools.length ? '' : '<p class="quiet">No school is assigned to this login.</p>';
    return '<section class="pulse vital" aria-label="Vital Stats"><div class="pulse-head"><div class="vital-brand">' + logos + '</div><h2>Vital Stats</h2><p class="meta">' + esc(title) + '. Sandbox totals. Belt testing is included with tuition. Nothing was sent or charged.</p></div>' +
      empty + '<div class="kpis vital-kpis">' + tiles + '</div><p class="meta">Projected is collected plus 96% of tuition still ahead this month.</p>' + tuitionCard(ctx, report, picked.scope) + breakdown + '</section>';
  }

  function switcher(ctx) {
    var esc = ctx.esc;
    var views = [['members', 'Members'], ['camp', 'Camp'], ['academy', 'Academy'], ['leads', 'Leads'], ['photos', 'Photos'], ['referrals', 'Referrals'], ['metrics', 'Metrics'], ['retention', 'Retention'], ['testing', 'Testing'], ['report', 'Report'], ['quizzes', 'Quizzes'], ['growth', 'Growth']];
    var chips = views.map(function (view) {
      var on = ctx.ui.peopleView === view[0] ? ' on' : '';
      return '<button type="button" class="chip' + on + '" data-act="people-view" data-view="' + view[0] + '">' + esc(view[1]) + '</button>';
    }).join('');
    return '<div class="chips" aria-label="People">' + chips + '</div>';
  }

  function line(ctx, row, act, meta) {
    var esc = ctx.esc;
    var id = esc(row.id);
    var name = esc(row.first + ' ' + row.last);
    var face = row.avatarUrl
      ? '<img class="face" alt="" src="' + esc(row.avatarUrl) + '">'
      : '<span class="face">' + esc(String(row.first || '?').slice(0, 1)) + '</span>';
    return '<div class="roster-line"><button type="button" class="rowbtn roster-row" data-act="' + act + '" data-id="' + id + '" data-quick-for="' + id + '">' +
      '<span class="avatar">' + face + '</span>' +
      '<span><strong>' + name + '</strong><span class="meta">' + meta + '</span></span></button>' +
      '<button type="button" class="iconbtn" data-act="quick" data-id="' + id + '" aria-label="Quick actions for ' + name + '">' + ctx.icon('message') + '</button></div>';
  }

  function lookup(id) {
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
      planCents: person.plan === 'Trial' ? 0 : person.program === 'Go Ninja' ? 8900 : person.plan === 'Leadership' ? 29900 : 20900,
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
    var rows = (preview || []).filter(function (row) { return row.role !== 'parent'; }).map(function (row) {
      seen[row.id] = true;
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

  var TEST_SCHOOLS = [
    { id: 'waunakee', name: 'LVLUP Waunakee', active: 140 },
    { id: 'verona', name: 'LVLUP Verona', active: 110 },
    { id: 'eastmad', name: 'LVLUP East Madison', active: 90 },
    { id: 'deforest', name: 'LVLUP DeForest', active: 70 },
    { id: 'goninjaW', name: 'Go Ninja Waunakee', active: 48 },
    { id: 'goninjaV', name: 'Go Ninja Verona', active: 36 },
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
    goninjaW: { w4: 14, w3: 18, w2: 24, w1: 29, test: 34 },
    goninjaV: { w4: 6, w3: 10, w2: 14, w1: 18, test: 22 },
  };
  var COMPLETED = [
    { id: '2026-c5', name: 'Cycle 5', testOn: '2026-10-19', tested: { waunakee: 91, verona: 70, eastmad: 52, deforest: 31, goninjaW: 30, goninjaV: 19 } },
    { id: '2026-c4', name: 'Cycle 4', testOn: '2026-08-17', tested: { waunakee: 84, verona: 64, eastmad: 48, deforest: 28, goninjaW: 26, goninjaV: 16 } },
    { id: '2026-c3', name: 'Cycle 3', testOn: '2026-06-15', tested: { waunakee: 78, verona: 60, eastmad: 44, deforest: 25, goninjaW: 22, goninjaV: 14 } },
  ];

  function pct(part, whole) {
    if (!whole) return 0;
    return Math.round((part / whole) * 100);
  }

  function checkpoint(asOf) {
    var days = Math.round((Date.parse('2026-12-14T00:00:00Z') - Date.parse(asOf + 'T00:00:00Z')) / 86400000);
    if (days <= 0) return 'test';
    if (days <= 7) return 'w1';
    if (days <= 14) return 'w2';
    if (days <= 21) return 'w3';
    return 'w4';
  }

  function signupBoard(asOf, store) {
    var adds = store ? bag(store).signupAdds : {};
    var current = checkpoint(asOf);
    var currentIndex = 0;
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
    return { current: current, weeks: weeks, schools: weeks[currentIndex].schools, total: { active: weeks[currentIndex].active, count: weeks[currentIndex].count, percent: weeks[currentIndex].percent } };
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
    return '<section class="signup"><h2>Sign-up countdown · Cycle 6</h2><p class="lede">Test week of Dec 14. ' + esc(now.title) + '. Signed up / active students. Included with tuition.</p>' +
      '<div class="card"><div class="split"><strong>All schools</strong><span class="tabular">' + board.total.count + ' / ' + board.total.active + ' = ' + board.total.percent + '%</span></div>' + meter(board.total.percent) + ramp + '</div>' +
      schools + '<h3>Ramp</h3>' + weeks + '</section>';
  }

  function cycleReport(cycleId) {
    var cycle = COMPLETED.filter(function (row) { return row.id === cycleId; })[0] || COMPLETED[0];
    var schools = TEST_SCHOOLS.map(function (school) {
      var tested = cycle.tested[school.id];
      return { locationId: school.id, name: school.name, active: school.active, tested: tested, percent: pct(tested, school.active) };
    });
    var active = schools.reduce(function (sum, row) { return sum + row.active; }, 0);
    var tested = schools.reduce(function (sum, row) { return sum + row.tested; }, 0);
    return { id: cycle.id, name: cycle.name, testOn: cycle.testOn, schools: schools, total: { active: active, tested: tested, percent: pct(tested, active) } };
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
        return '<option value="' + esc(cycle.id) + '"' + (cycle.id === selected ? ' selected' : '') + '>' + esc(cycle.name + ' · ' + cycle.testOn) + '</option>';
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

  function lobbyHtml(ctx) {
    var esc = ctx.esc;
    var board = qrBoard(ctx.schoolId);
    var qr = globalThis.CrmQr;
    var cards = board.codes.map(function (code) {
      var picture = qr ? qr.svg(code.payload, code.title + ' for ' + board.locationName) : '';
      return '<article class="qr-card"><h2>' + esc(code.title) + '</h2><p>' + esc(code.detail) + '</p>' +
        '<div class="qr-frame">' + picture + '</div>' +
        '<p class="meta">' + esc(code.payload) + '</p>' +
        '<button type="button" class="big primary" data-act="qr-scan" data-payload="' + esc(code.payload) + '">Simulate scan</button></article>';
    }).join('');
    var result = ctx.ui.qrResult ? '<div class="note">' + esc(ctx.ui.qrResult) + '</div>' : '';
    return '<section class="lobby"><h2>Lobby QR</h2><p class="lede">' + esc(board.locationName) + '. Codes stay in the building. Checkout does not charge a card.</p>' +
      '<div class="qr-grid">' + cards + '</div>' +
      '<h2>Staff lookup</h2><label>Paste a lobby code<input id="qr-code" autocomplete="off" placeholder="LVLUP:CHECKIN:WAUNAKEE:DEMO"></label>' +
      '<button type="button" class="big" data-act="qr-lookup">Look up code</button>' + result + '</section>';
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
    if (act === 'qr-scan' || act === 'qr-lookup') {
      var payload = act === 'qr-scan' ? el.getAttribute('data-payload') : ((document.getElementById('qr-code') || {}).value || '');
      var text = String(payload || '').trim().toUpperCase();
      var match = /^LVLUP:(TRIAL|CHECKIN|CHECKOUT):(WAUNAKEE|EASTMAD|VERONA|DEFOREST|GNW|GNV):DEMO$/.exec(text);
      if (!match) {
        ctx.toast('bad', 'That code is not a lobby code.');
        return true;
      }
      var kind = match[1] === 'TRIAL' ? 'trial' : match[1] === 'CHECKIN' ? 'checkin' : 'checkout';
      var place = CATALOG.schools.filter(function (school) { return school.qr === match[2]; })[0];
      var message = kind === 'trial'
        ? 'Trial interest saved for ' + place.name + '. No message was sent.'
        : kind === 'checkin'
          ? 'Class check-in recorded for ' + place.name + '. No card was used.'
          : 'Pro Shop and event checkout preview for ' + place.name + '. Nothing was charged.';
      bag(ctx.store).scans.unshift({ payload: text, kind: kind, charged: false });
      ctx.ui.qrResult = message;
      ctx.save();
      post(ctx, '/v1/studio/qr/scan', { payload: text }).then(function (res) {
        wrote(ctx, res, message);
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
    qrBoard: qrBoard,
    quizBoard: quizBoard,
    scoreAttempt: scoreAttempt,
    testingReadiness: testingReadiness,
    pulseHtml: pulseHtml,
    switcher: switcher,
    line: line,
    retentionHtml: retentionHtml,
    testingHtml: testingHtml,
    reportHtml: reportHtml,
    signupBoard: signupBoard,
    reportCsv: reportCsv,
    lobbyHtml: lobbyHtml,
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
