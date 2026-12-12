/* Per-class pulse. Sandbox preview only.
   PULSE_DELIVERY_ENABLED stays false. Nothing here emails, texts, or posts a public review.
   Sends and answers stay in the preview store in this browser. */
(function (root) {
  var PULSE_DELIVERY_ENABLED = false;
  var VERSION = 1;
  var INSTRUCTORS = ['Alex Sample', 'Sam Preview'];
  var ROSTER = [
    { id: 'riley', name: 'Riley Sample', school: 'waunakee', attended: 7 },
    { id: 'avery', name: 'Avery Sample', school: 'goninjaW', attended: 7 },
    { id: 'blake', name: 'Blake Sample', school: 'verona', attended: 14 },
    { id: 'skyler', name: 'Skyler Sample', school: 'verona', attended: 21 },
    { id: 'quinn', name: 'Quinn Sample', school: 'deforest', attended: 6 },
    { id: 'parker', name: 'Parker Sample', school: 'eastmad', attended: 4 },
    { id: 'morgan', name: 'Morgan Sample', school: 'goninjaV', attended: 3 },
    { id: 'casey', name: 'Casey Sample', school: 'waunakee', attended: 1 },
  ];

  var viewState = blankView();
  var draft = blankDraft();

  function blankView() {
    return { view: 'send', date: '', selected: {}, group: 'instructor' };
  }

  function blankDraft() {
    return { key: '', stars: 0, instructor: '', comment: '', error: '', thanks: null };
  }

  function resetView() {
    viewState = blankView();
    draft = blankDraft();
  }

  function daysBefore(iso, n) {
    var parts = String(iso || '2026-12-03').split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], (parts[1] || 1) - 1, parts[2] || 1));
    dt.setUTCDate(dt.getUTCDate() - Number(n || 0));
    return dt.toISOString().slice(0, 10);
  }

  function clampEveryN(value) {
    var n = Math.round(Number(value));
    if (!Number.isFinite(n)) return 7;
    if (n < 1) return 1;
    if (n > 30) return 30;
    return n;
  }

  function classesUntilDue(attended, everyN) {
    var n = clampEveryN(everyN);
    var count = Math.max(0, Math.floor(Number(attended) || 0));
    if (count > 0 && count % n === 0) return 0;
    return n - (count % n);
  }

  function isDue(attended, everyN, enabled, clearedAt) {
    if (!enabled) return false;
    var n = clampEveryN(everyN);
    var count = Math.floor(Number(attended) || 0);
    if (count <= 0 || count % n !== 0) return false;
    if (clearedAt != null && Number(clearedAt) === count) return false;
    return true;
  }

  function instructorOf(cls) {
    if (!cls) return INSTRUCTORS[0];
    if (cls.instructor) return cls.instructor;
    if (cls.instructors && cls.instructors[0]) return cls.instructors[0];
    return INSTRUCTORS[0];
  }

  function allowedInstructors(scheduled) {
    var list = INSTRUCTORS.slice();
    if (scheduled && list.indexOf(scheduled) < 0) list.unshift(scheduled);
    return list;
  }

  function sampleResponses(today) {
    function on(offset) { return daysBefore(today, offset); }
    return [
      { id: 'resp-blake', personId: 'blake', studentName: 'Blake Sample', stars: 5, instructor: 'Alex Sample', comment: 'Forms felt sharp today.', classId: 'sample-blake', classTitle: 'Intermediate', locationId: 'verona', date: on(1), time: '16:30', source: 'sample', sendId: '', at: on(1) + 'T22:00:00.000Z', deliveryEnabled: false },
      { id: 'resp-skyler', personId: 'skyler', studentName: 'Skyler Sample', stars: 4, instructor: 'Alex Sample', comment: '', classId: 'sample-skyler', classTitle: 'Adult', locationId: 'verona', date: on(3), time: '17:00', source: 'sample', sendId: '', at: on(3) + 'T22:30:00.000Z', deliveryEnabled: false },
      { id: 'resp-avery', personId: 'avery', studentName: 'Avery Sample', stars: 4, instructor: 'Alex Sample', comment: 'The obstacle was the best part.', classId: 'sample-avery', classTitle: 'Junior Ninjas', locationId: 'goninjaW', date: on(8), time: '15:00', source: 'sample', sendId: '', at: on(8) + 'T21:00:00.000Z', deliveryEnabled: false },
      { id: 'resp-quinn', personId: 'quinn', studentName: 'Quinn Sample', stars: 3, instructor: 'Sam Preview', comment: 'A little crowded on the mat.', classId: 'sample-quinn', classTitle: 'Beginners', locationId: 'deforest', date: on(2), time: '16:00', source: 'sample', sendId: '', at: on(2) + 'T21:30:00.000Z', deliveryEnabled: false },
      { id: 'resp-parker', personId: 'parker', studentName: 'Parker Sample', stars: 5, instructor: 'Sam Preview', comment: '', classId: 'sample-parker', classTitle: 'Mini Tigers', locationId: 'eastmad', date: on(4), time: '14:00', source: 'sample', sendId: '', at: on(4) + 'T20:00:00.000Z', deliveryEnabled: false },
      { id: 'resp-morgan', personId: 'morgan', studentName: 'Morgan Sample', stars: 4, instructor: 'Sam Preview', comment: 'Liked the balance drill.', classId: 'sample-morgan', classTitle: 'Little Ninjas', locationId: 'goninjaV', date: on(5), time: '14:00', source: 'sample', sendId: '', at: on(5) + 'T20:15:00.000Z', deliveryEnabled: false },
    ];
  }

  function seedState(today) {
    var counts = {};
    ROSTER.forEach(function (row) { counts[row.id] = row.attended; });
    return {
      version: VERSION,
      deliveryEnabled: false,
      routine: { enabled: true, everyN: 7 },
      counts: counts,
      cleared: { blake: 14, skyler: 21 },
      sends: [],
      responses: sampleResponses(today || '2026-12-03'),
    };
  }

  function ensure(store, today) {
    var day = today || '2026-12-03';
    if (!store.pulse || store.pulse.version !== VERSION) store.pulse = seedState(day);
    var state = store.pulse;
    state.deliveryEnabled = false;
    state.routine = state.routine || { enabled: true, everyN: 7 };
    state.routine.everyN = clampEveryN(state.routine.everyN);
    state.routine.enabled = !!state.routine.enabled;
    state.counts = state.counts || {};
    state.cleared = state.cleared || {};
    state.sends = Array.isArray(state.sends) ? state.sends : [];
    state.responses = Array.isArray(state.responses) ? state.responses : [];
    return state;
  }

  function rosterRow(id) {
    return ROSTER.filter(function (row) { return row.id === id; })[0] || null;
  }

  function attendedOf(state, personId) {
    if (state.counts && state.counts[personId] != null) return Math.floor(Number(state.counts[personId]) || 0);
    var row = rosterRow(personId);
    return row ? row.attended : 0;
  }

  function personName(person) {
    if (!person) return 'Sample student';
    if (person.name) return person.name;
    return ((person.first || '') + ' ' + (person.last || '')).trim() || 'Sample student';
  }

  function sessionFor(person, classes, bookings, today) {
    var school = (person && (person.school || person.locationId)) || 'waunakee';
    var booked = {};
    (bookings || []).forEach(function (row) {
      if (!row || row.personId !== person.id) return;
      if (row.status === 'waitlist' || row.status === 'cancelled') return;
      booked[row.classId] = true;
    });
    var rows = (classes || []).filter(function (cls) { return cls && cls.locationId === school; });
    var mine = rows.filter(function (cls) { return booked[cls.id]; });
    var pool = (mine.length ? mine : rows).slice().sort(function (a, b) {
      return (a.date + a.time).localeCompare(b.date + b.time);
    });
    var upcoming = pool.filter(function (cls) { return cls.date >= today; })[0];
    var chosen = upcoming || pool[pool.length - 1];
    if (chosen) {
      return {
        classId: chosen.id,
        date: chosen.date,
        time: chosen.time,
        title: chosen.title,
        locationId: chosen.locationId,
        instructor: instructorOf(chosen),
      };
    }
    var ninja = String(school).indexOf('goninja') === 0;
    return {
      classId: school + '-' + today + '-sample',
      date: today,
      time: '16:00',
      title: ninja ? 'Junior Ninjas' : 'Beginners',
      locationId: school,
      instructor: (school === 'eastmad' || school === 'deforest' || school === 'goninjaV') ? 'Sam Preview' : 'Alex Sample',
    };
  }

  function answeredSend(state, sendId, personId) {
    return (state.responses || []).some(function (row) {
      return row.sendId === sendId && row.personId === personId;
    });
  }

  function openSurvey(state, person, classes, bookings, today) {
    if (!state || !person || person.role === 'parent') return null;
    var manual = (state.sends || []).filter(function (send) {
      return send.mode === 'manual' && (send.studentIds || []).indexOf(person.id) >= 0 && !answeredSend(state, send.id, person.id);
    });
    if (manual.length) {
      var send = manual[manual.length - 1];
      return {
        key: send.id + ':' + person.id,
        source: 'manual',
        sendId: send.id,
        classId: send.classId,
        date: send.date,
        time: send.time,
        title: send.title,
        locationId: send.locationId,
        instructor: send.instructor || INSTRUCTORS[0],
      };
    }
    var count = attendedOf(state, person.id);
    var cleared = state.cleared ? state.cleared[person.id] : null;
    if (!isDue(count, state.routine.everyN, state.routine.enabled, cleared)) return null;
    var session = sessionFor(person, classes, bookings, today);
    return {
      key: 'routine:' + person.id + ':' + count,
      source: 'routine',
      sendId: '',
      classId: session.classId,
      date: session.date,
      time: session.time,
      title: session.title,
      locationId: session.locationId,
      instructor: session.instructor,
      attended: count,
    };
  }

  function recordManual(state, classes, bookings, people) {
    var created = [];
    var skipped = [];
    (classes || []).forEach(function (cls) {
      if (!cls || !cls.id) return;
      var already = (state.sends || []).some(function (row) { return row.classId === cls.id && row.mode === 'manual'; });
      if (already) { skipped.push(cls.id); return; }
      var students = (bookings || []).filter(function (row) {
        return row.classId === cls.id && row.status === 'booked';
      }).map(function (row) {
        var person = (people || []).filter(function (item) { return item.id === row.personId; })[0];
        return person ? { id: person.id, name: personName(person) } : null;
      }).filter(Boolean);
      state.sends.push({
        id: 'send-' + cls.id,
        classId: cls.id,
        date: cls.date,
        time: cls.time,
        title: cls.title,
        locationId: cls.locationId,
        instructor: instructorOf(cls),
        mode: 'manual',
        at: new Date().toISOString(),
        sent: false,
        deliveryEnabled: false,
        studentIds: students.map(function (row) { return row.id; }),
        studentNames: students.map(function (row) { return row.name; }),
      });
      created.push(cls.id);
    });
    state.deliveryEnabled = false;
    return { created: created, skipped: skipped, sent: false, deliveryEnabled: false };
  }

  function buildResponse(input) {
    var stars = Number(input && input.stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
      return { ok: false, message: 'Tap a star from 1 to 5.' };
    }
    var scheduled = input.scheduled || input.instructor;
    var allowed = allowedInstructors(scheduled);
    var instructor = String((input && input.instructor) || '').trim();
    if (allowed.indexOf(instructor) < 0) {
      return { ok: false, message: 'Choose the instructor.' };
    }
    var comment = String((input && input.comment) || '').replace(/\s+/g, ' ').trim();
    if (comment.length > 1000) comment = comment.slice(0, 1000);
    var attended = Math.floor(Number(input.attended) || 0);
    var clearCount = null;
    if (attended > 0 && (input.source === 'routine' || input.alsoDue)) clearCount = attended;
    return {
      ok: true,
      clearCount: clearCount,
      response: {
        id: 'resp-' + (input.personId || 'sample') + '-' + (input.classId || 'class'),
        personId: input.personId || '',
        studentName: input.studentName || 'Sample student',
        stars: stars,
        instructor: instructor,
        comment: comment,
        classId: input.classId || '',
        classTitle: input.classTitle || 'Class',
        locationId: input.locationId || '',
        date: input.date || '',
        time: input.time || '',
        source: input.source || 'manual',
        sendId: input.sendId || '',
        at: new Date().toISOString(),
        deliveryEnabled: false,
      },
    };
  }

  function averageStars(rows) {
    if (!rows || !rows.length) return null;
    var sum = 0;
    rows.forEach(function (row) { sum += Number(row.stars) || 0; });
    return Math.round((sum / rows.length) * 10) / 10;
  }

  function groupResponses(rows, by, schoolName) {
    var list = rows || [];
    if (by !== 'instructor' && by !== 'location') {
      return [{ key: 'all', title: 'All responses', rows: list.slice() }];
    }
    var map = {};
    var order = [];
    list.forEach(function (row) {
      var key = by === 'instructor' ? (row.instructor || 'Instructor') : (row.locationId || 'school');
      var title = by === 'instructor' ? key : (schoolName ? schoolName(key) : key);
      if (!map[key]) {
        map[key] = { key: key, title: title, rows: [] };
        order.push(key);
      }
      map[key].rows.push(row);
    });
    order.sort(function (a, b) { return map[a].title.localeCompare(map[b].title); });
    return order.map(function (key) { return map[key]; });
  }

  function ownsHash(hash) {
    return hash === '#pulse' || hash === '#pulse-send' || hash === '#pulse-routine' || hash === '#pulse-responses' || hash === '#class-pulse';
  }

  function openHash(hash) {
    if (hash === '#pulse-routine') viewState.view = 'routine';
    else if (hash === '#pulse-responses') viewState.view = 'responses';
    else if (ownsHash(hash)) viewState.view = 'send';
    return ownsHash(hash);
  }

  function hashFor(view) {
    if (view === 'routine') return '#pulse-routine';
    if (view === 'responses') return '#pulse-responses';
    return '#pulse';
  }

  function noteComment(value) {
    draft.comment = String(value || '');
  }

  function showDate(ctx, iso) {
    if (!iso) return '';
    return ctx.prettyDate ? ctx.prettyDate(iso) : iso;
  }

  function showTime(ctx, hhmm) {
    if (!hhmm) return '';
    return ctx.prettyTime ? ctx.prettyTime(hhmm) : hhmm;
  }

  function schoolLabel(ctx, id) {
    if (!id) return '';
    return ctx.schoolName ? ctx.schoolName(id) : id;
  }

  function banner(extra) {
    return '<p class="class-pulse-banner" role="status"><strong>Sample only.</strong> This stays in this browser. Nothing is emailed or texted.' + (extra ? ' ' + extra : '') + '</p>';
  }

  function starGlyphs(n) {
    var out = '';
    var i;
    for (i = 1; i <= 5; i++) out += i <= n ? '★' : '☆';
    return out;
  }

  function viewSwitch(active) {
    function btn(id, label) {
      var on = active === id;
      return '<button type="button" class="' + (on ? 'on' : '') + '" data-act="pulse-view" data-view="' + id + '" aria-selected="' + (on ? 'true' : 'false') + '">' + label + '</button>';
    }
    return '<div class="segment cols-3 class-pulse-views" role="tablist" aria-label="Class pulse">' +
      btn('send', 'Send') + btn('routine', 'Routine') + btn('responses', 'Responses') + '</div>';
  }

  function bookedNames(cls, ctx) {
    return (ctx.bookings || []).filter(function (row) {
      return row.classId === cls.id && row.status === 'booked';
    }).map(function (row) {
      var person = (ctx.people || []).filter(function (item) { return item.id === row.personId; })[0];
      return person ? personName(person) : '';
    }).filter(Boolean);
  }

  function sendHtml(ctx, state) {
    var esc = ctx.esc;
    var date = viewState.date || ctx.today;
    var classes = ctx.classesOn ? ctx.classesOn(date) : [];
    var picked = classes.filter(function (cls) { return viewState.selected[cls.id]; }).length;
    var list = classes.map(function (cls) {
      var on = !!viewState.selected[cls.id];
      var names = bookedNames(cls, ctx);
      var who = names.length ? names.join(', ') : 'No sample student is booked';
      return '<button type="button" class="class-pulse-class' + (on ? ' on' : '') + '" data-act="pulse-pick" data-id="' + esc(cls.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
        '<span class="class-pulse-check" aria-hidden="true">' + (on ? '✓' : '') + '</span>' +
        '<span><strong>' + esc(cls.title) + '</strong>' +
        '<small>' + esc(showTime(ctx, cls.time) + ' · ' + schoolLabel(ctx, cls.locationId) + ' · ' + instructorOf(cls)) + '</small>' +
        '<small>' + esc(who) + '</small></span></button>';
    }).join('');
    var empty = classes.length ? '' : '<p class="class-pulse-empty">No classes on ' + esc(showDate(ctx, date)) + ' for the schools in view.</p>';
    var tools = classes.length
      ? '<div class="class-pulse-tools"><button type="button" class="textbtn" data-act="pulse-select-all">Select all classes this day</button>' +
        '<button type="button" class="textbtn" data-act="pulse-select-none">Clear</button></div>'
      : '';
    var recent = (state.sends || []).filter(function (row) {
      return !ctx.inView || ctx.inView(row.locationId);
    }).slice().reverse().slice(0, 6);
    var saved = recent.length ? '<h2>Saved in this browser</h2><ul class="class-pulse-saved">' + recent.map(function (row) {
      var names = (row.studentNames || []).join(', ');
      return '<li><strong>' + esc(row.title) + '</strong><span>' + esc(showDate(ctx, row.date) + ' · ' + showTime(ctx, row.time) + ' · ' + schoolLabel(ctx, row.locationId)) + '</span>' +
        '<span>' + esc(row.instructor || '') + (names ? ' · ' + esc(names) : '') + '</span>' +
        '<em>Not sent</em></li>';
    }).join('') + '</ul>' : '';
    return '<div id="class-pulse-send"><h2>Send a class check</h2>' +
      '<p class="lede">Pick a day and the classes to ask about. Students booked in that class see the check in the member app.</p>' +
      '<div class="class-pulse-date">' +
      '<button type="button" class="big" data-act="pulse-day" data-shift="-1">Previous day</button>' +
      '<label>Day<input id="pulse-date" type="date" value="' + esc(date) + '"></label>' +
      '<button type="button" class="big" data-act="pulse-day" data-shift="1">Next day</button></div>' +
      '<p class="meta">' + esc(showDate(ctx, date)) + ' · ' + classes.length + (classes.length === 1 ? ' class' : ' classes') + ' · ' + picked + ' selected. The list follows the school menu.</p>' +
      tools + list + empty +
      '<button type="button" class="big primary" data-act="pulse-record">Record pulse for selected classes</button>' +
      '<p class="meta">Recording does not email or text anyone.</p>' + saved + '</div>';
  }

  function routineHtml(ctx, state) {
    var esc = ctx.esc;
    var every = state.routine.everyN;
    var on = !!state.routine.enabled;
    var rows = ROSTER.filter(function (row) { return !ctx.inView || ctx.inView(row.school); }).map(function (row) {
      var count = attendedOf(state, row.id);
      var left = classesUntilDue(count, every);
      var due = isDue(count, every, true, state.cleared[row.id]);
      var label = !on ? 'Routine off' : (due ? 'Due now' : ('In ' + left + (left === 1 ? ' class' : ' classes')));
      var attendedLabel = count === 1 ? '1 class attended' : count + ' classes attended';
      return '<li><strong>' + esc(row.name) + '</strong><span>' + esc(schoolLabel(ctx, row.school)) + ' · ' + esc(attendedLabel) + '</span>' +
        '<em class="class-pulse-badge' + (on && due ? '' : ' wait') + '">' + esc(label) + '</em></li>';
    }).join('');
    var marks = every + ', ' + (every * 2) + ', ' + (every * 3);
    return '<div id="class-pulse-routine"><h2>Every Nth class</h2>' +
      '<p class="lede">When the routine is on, a student is asked after every ' + esc(String(every)) + ' classes they attend. Class ' + esc(marks) + ', and so on.</p>' +
      '<div class="class-pulse-routine-row">' +
      '<button type="button" class="class-pulse-toggle' + (on ? ' on' : '') + '" id="pulse-routine-toggle" data-act="pulse-routine-toggle" aria-pressed="' + (on ? 'true' : 'false') + '">' +
      (on ? 'Routine is on' : 'Routine is off') + '</button>' +
      '<label class="class-pulse-n">Every <input id="pulse-every" type="number" min="1" max="30" step="1" inputmode="numeric" value="' + esc(String(every)) + '"> classes</label>' +
      '<button type="button" class="big" data-act="pulse-every-save">Save interval</button></div>' +
      '<p class="meta">' + (on
        ? 'Students who are due see the check in the member app. No message goes out.'
        : 'The routine is off. A class check appears only when you record one by hand. Nothing is sent either way.') + '</p>' +
      '<ul class="class-pulse-due">' + rows + '</ul>' +
      '<p class="meta">Attendance counts are sample data in this browser.</p></div>';
  }

  function responsesHtml(ctx, state) {
    var esc = ctx.esc;
    var rows = (state.responses || []).filter(function (row) {
      return !ctx.inView || ctx.inView(row.locationId);
    }).slice().sort(function (a, b) { return String(b.at || b.date).localeCompare(String(a.at || a.date)); });
    var group = viewState.group || 'all';
    function gbtn(id, label) {
      var on = group === id;
      return '<button type="button" class="' + (on ? 'on' : '') + '" data-act="pulse-group" data-group="' + id + '" aria-selected="' + (on ? 'true' : 'false') + '">' + label + '</button>';
    }
    var avg = averageStars(rows);
    var head = '<div id="class-pulse-responses"><h2>Responses</h2>' +
      '<p class="lede">Stars, instructor, class, school, date, and an optional note.' +
      (avg == null ? '' : ' Average ' + esc(String(avg)) + ' from ' + rows.length + (rows.length === 1 ? ' response.' : ' responses.')) + '</p>' +
      '<div class="segment cols-3" role="tablist" aria-label="Group responses">' +
      gbtn('all', 'All') + gbtn('instructor', 'By instructor') + gbtn('location', 'By location') + '</div>';
    if (!rows.length) return head + '<p class="class-pulse-empty">No responses for the schools in view yet.</p></div>';
    var groups = groupResponses(rows, group, function (id) { return schoolLabel(ctx, id); });
    var body = groups.map(function (bucket) {
      var bucketAvg = averageStars(bucket.rows);
      var title = group === 'all' ? 'Latest' : bucket.title;
      var cards = bucket.rows.map(function (row) {
        var note = row.comment ? esc(row.comment) : '<span class="muted">No comment</span>';
        return '<article class="card class-pulse-response"><p class="class-pulse-score" aria-label="' + row.stars + ' out of 5 stars">' + starGlyphs(row.stars) + '</p>' +
          '<h3>' + esc(row.studentName) + '</h3>' +
          '<p>' + esc(row.classTitle) + ' · ' + esc(schoolLabel(ctx, row.locationId)) + '</p>' +
          '<p class="meta">' + esc(showDate(ctx, row.date) + (row.time ? ' · ' + showTime(ctx, row.time) : '') + ' · ' + row.instructor) + '</p>' +
          '<p>' + note + '</p></article>';
      }).join('');
      return '<section class="class-pulse-group"><h2>' + esc(title) + (bucketAvg == null ? '' : ' · ' + esc(String(bucketAvg))) + '</h2>' + cards + '</section>';
    }).join('');
    return head + body + '</div>';
  }

  function touch(ctx) {
    var had = ctx.store.pulse && ctx.store.pulse.version === VERSION;
    var state = ensure(ctx.store, ctx.today);
    if (!had && ctx.save) ctx.save();
    return state;
  }

  function staffPage(ctx) {
    var state = touch(ctx);
    var view = viewState.view || 'send';
    var page = view === 'routine' ? routineHtml(ctx, state) : view === 'responses' ? responsesHtml(ctx, state) : sendHtml(ctx, state);
    return '<section class="class-pulse" id="class-pulse"><h1>Class feedback</h1>' +
      '<p class="lede">A five-second check after one class. How was class, who taught, and an optional note. It stays with the studio.</p>' +
      banner('It is not a public review.') + viewSwitch(view) + page + '</section>';
  }

  function memberForm(ctx, state, person, survey) {
    var esc = ctx.esc;
    if (draft.key !== survey.key) {
      draft.key = survey.key;
      draft.stars = 0;
      draft.instructor = survey.instructor;
      draft.comment = '';
      draft.error = '';
    }
    var stars = '';
    var s;
    for (s = 1; s <= 5; s++) {
      var on = draft.stars >= s && draft.stars > 0;
      stars += '<button type="button" class="' + (draft.stars >= s && draft.stars > 0 ? 'on' : '') + '" data-act="pulse-star" data-star="' + s + '" data-key="' + esc(survey.key) + '" aria-label="' + s + ' star' + (s === 1 ? '' : 's') + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + (on ? '★' : '☆') + '</button>';
    }
    var instructors = allowedInstructors(survey.instructor).map(function (name) {
      var selected = draft.instructor === name;
      var tag = name === survey.instructor ? ' · on the schedule' : '';
      return '<button type="button" class="' + (selected ? 'on' : '') + '" data-act="pulse-instructor" data-name="' + esc(name) + '" aria-pressed="' + (selected ? 'true' : 'false') + '">' + esc(name + tag) + '</button>';
    }).join('');
    var error = draft.error ? '<p class="class-pulse-error" role="alert">' + esc(draft.error) + '</p>' : '';
    return '<section class="class-pulse class-pulse-member" id="class-pulse"><h1>How was class?</h1>' +
      '<p class="lede">About five seconds. This stays with your school.</p>' +
      banner('It is not a public review.') +
      '<article class="card" id="class-pulse-form"><h3>' + esc(survey.title) + '</h3>' +
      '<p class="meta">' + esc(showDate(ctx, survey.date) + ' · ' + showTime(ctx, survey.time) + ' · ' + schoolLabel(ctx, survey.locationId)) + '</p>' +
      '<fieldset class="class-pulse-set"><legend>How was class?</legend><div class="class-pulse-stars" role="group" aria-label="Stars from 1 to 5">' + stars + '</div></fieldset>' +
      '<fieldset class="class-pulse-set"><legend>Who taught?</legend><div class="class-pulse-who" role="group">' + instructors + '</div></fieldset>' +
      '<label class="class-pulse-note">Anything we should know? <span>Optional</span>' +
      '<textarea id="pulse-comment" maxlength="1000" rows="2" placeholder="A note for your instructor">' + esc(draft.comment) + '</textarea></label>' +
      error +
      '<button type="button" class="big primary" data-act="pulse-submit">Save my check</button></article></section>';
  }

  function thanksHtml(ctx, info) {
    var esc = ctx.esc;
    return '<section class="class-pulse class-pulse-member" id="class-pulse"><h1>Thanks</h1>' +
      '<p class="lede">Saved for ' + esc(info.title || 'class') + '. Nothing was posted publicly.</p>' +
      banner() +
      '<article class="card"><p class="class-pulse-score" aria-label="' + info.stars + ' out of 5 stars">' + starGlyphs(info.stars) + '</p>' +
      '<p>Instructor: ' + esc(info.instructor) + '</p>' +
      (info.comment ? '<p>' + esc(info.comment) + '</p>' : '<p class="meta">No comment</p>') +
      '</article></section>';
  }

  function memberPage(ctx) {
    var person = ctx.person;
    var state = touch(ctx);
    if (!person || person.role === 'parent') {
      return '<section class="class-pulse class-pulse-member" id="class-pulse"><h1>How was class?</h1><p class="lede">Pick a student above. This check is for the person who took class.</p>' + banner('It is not a public review.') + '</section>';
    }
    var survey = openSurvey(state, person, ctx.classes, ctx.bookings, ctx.today);
    if (!survey) {
      if (draft.thanks && draft.thanks.personId === person.id) return thanksHtml(ctx, draft.thanks);
      var every = state.routine.everyN;
      var line = state.routine.enabled
        ? 'Your school asks after every ' + every + ' classes, or when the front desk records a class you took.'
        : 'The automatic check is off. A question shows up when the front desk records a class you took.';
      return '<section class="class-pulse class-pulse-member" id="class-pulse"><h1>How was class?</h1><p class="lede">No class check right now.</p><p>' + ctx.esc(line) + '</p>' + banner('It is not a public review.') + '</section>';
    }
    return memberForm(ctx, state, person, survey);
  }

  function homeCard(ctx) {
    if (!ctx || !ctx.person || ctx.person.role === 'parent') return '';
    var state = touch(ctx);
    var survey = openSurvey(state, ctx.person, ctx.classes, ctx.bookings, ctx.today);
    if (!survey) return '';
    return '<button type="button" class="card attn" id="class-pulse-home" data-act="tab" data-tab="pulse"><strong>How was class?</strong><span class="meta">Five seconds. Stars, your instructor, and an optional note.</span></button>';
  }

  function readValue(id) {
    if (typeof document === 'undefined') return '';
    var node = document.getElementById(id);
    return node ? node.value : '';
  }

  function captureComment() {
    if (typeof document === 'undefined') return;
    var node = document.getElementById('pulse-comment');
    if (node) draft.comment = node.value;
  }

  function onChange(event, ctx) {
    if (!event || !event.target) return false;
    if (event.target.id === 'pulse-date') {
      var next = event.target.value;
      if (/^\d{4}-\d{2}-\d{2}$/.test(next)) {
        viewState.date = next;
        viewState.selected = {};
        if (ctx.refresh) ctx.refresh();
      }
      return true;
    }
    return false;
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('pulse-') !== 0) return false;
    var state = ensure(ctx.store, ctx.today);
    if (act === 'pulse-view') {
      viewState.view = el.getAttribute('data-view') || 'send';
      if (ctx.replaceHash) ctx.replaceHash(hashFor(viewState.view));
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-group') {
      viewState.group = el.getAttribute('data-group') || 'all';
      if (ctx.holdScroll) ctx.holdScroll();
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-day') {
      var shift = Number(el.getAttribute('data-shift')) || 0;
      var base = viewState.date || ctx.today;
      viewState.date = ctx.addDays ? ctx.addDays(base, shift) : daysBefore(base, -shift);
      viewState.selected = {};
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-pick') {
      var id = el.getAttribute('data-id');
      if (id) viewState.selected[id] = !viewState.selected[id];
      if (ctx.holdScroll) ctx.holdScroll();
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-select-all') {
      var all = ctx.classesOn ? ctx.classesOn(viewState.date || ctx.today) : [];
      viewState.selected = {};
      all.forEach(function (cls) { viewState.selected[cls.id] = true; });
      if (ctx.holdScroll) ctx.holdScroll();
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-select-none') {
      viewState.selected = {};
      if (ctx.holdScroll) ctx.holdScroll();
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-record') {
      var chosen = (ctx.classesOn ? ctx.classesOn(viewState.date || ctx.today) : []).filter(function (cls) {
        return viewState.selected[cls.id];
      });
      if (!chosen.length) {
        ctx.toast('warn', 'Pick at least one class. Nothing was sent.');
        return true;
      }
      var result = recordManual(state, chosen, ctx.bookings, ctx.people);
      state.deliveryEnabled = false;
      if (ctx.save) ctx.save();
      viewState.selected = {};
      var n = result.created.length;
      var line = n
        ? 'Saved ' + n + (n === 1 ? ' class check' : ' class checks') + ' in this browser. Nothing was sent.'
        : 'Those classes were already saved. Nothing was sent.';
      ctx.toast('ok', line);
      return true;
    }
    if (act === 'pulse-routine-toggle') {
      state.routine.enabled = !state.routine.enabled;
      state.deliveryEnabled = false;
      if (ctx.save) ctx.save();
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-every-save') {
      var raw = readValue('pulse-every');
      state.routine.everyN = clampEveryN(raw);
      state.deliveryEnabled = false;
      if (ctx.save) ctx.save();
      ctx.toast('ok', 'Students are asked every ' + state.routine.everyN + ' classes. Nothing was sent.');
      return true;
    }
    if (act === 'pulse-star') {
      captureComment();
      draft.stars = Number(el.getAttribute('data-star')) || 0;
      draft.error = '';
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-instructor') {
      captureComment();
      draft.instructor = el.getAttribute('data-name') || draft.instructor;
      draft.error = '';
      ctx.refresh();
      return true;
    }
    if (act === 'pulse-submit') {
      var person = ctx.person;
      var survey = openSurvey(state, person, ctx.classes, ctx.bookings, ctx.today);
      if (!survey || !person) {
        ctx.toast('warn', 'That class check is already saved.');
        return true;
      }
      var comment = readValue('pulse-comment') || draft.comment;
      var count = attendedOf(state, person.id);
      var due = isDue(count, state.routine.everyN, state.routine.enabled, state.cleared[person.id]);
      var built = buildResponse({
        stars: draft.stars,
        instructor: draft.instructor || survey.instructor,
        scheduled: survey.instructor,
        comment: comment,
        personId: person.id,
        studentName: personName(person),
        classId: survey.classId,
        classTitle: survey.title,
        locationId: survey.locationId,
        date: survey.date,
        time: survey.time,
        source: survey.source,
        sendId: survey.sendId || '',
        attended: count,
        alsoDue: due,
      });
      if (!built.ok) {
        draft.error = built.message;
        ctx.refresh();
        return true;
      }
      state.responses = state.responses || [];
      state.responses.unshift(built.response);
      if (built.clearCount != null) state.cleared[person.id] = built.clearCount;
      state.deliveryEnabled = false;
      if (ctx.save) ctx.save();
      draft.thanks = {
        personId: person.id,
        stars: built.response.stars,
        instructor: built.response.instructor,
        title: built.response.classTitle,
        comment: built.response.comment,
      };
      draft.key = '';
      draft.stars = 0;
      draft.comment = '';
      draft.error = '';
      ctx.toast('ok', 'Saved. Nothing was sent or posted.');
      return true;
    }
    return false;
  }

  root.CrmPulse = {
    PULSE_DELIVERY_ENABLED: PULSE_DELIVERY_ENABLED,
    INSTRUCTORS: INSTRUCTORS,
    ROSTER: ROSTER,
    clampEveryN: clampEveryN,
    classesUntilDue: classesUntilDue,
    isDue: isDue,
    seedState: seedState,
    ensure: ensure,
    sessionFor: sessionFor,
    openSurvey: openSurvey,
    recordManual: recordManual,
    buildResponse: buildResponse,
    averageStars: averageStars,
    groupResponses: groupResponses,
    ownsHash: ownsHash,
    openHash: openHash,
    resetView: resetView,
    noteComment: noteComment,
    onChange: onChange,
    handle: handle,
    staffPage: staffPage,
    memberPage: memberPage,
    homeCard: homeCard,
  };
})(typeof window !== 'undefined' ? window : globalThis);
