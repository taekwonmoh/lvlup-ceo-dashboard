/* My lessons: an instructor's own bio, picture, rate and lesson times, at the top of Private Lessons.
 *
 * Everything comes from GET /v1/private-lessons/desk, which decides who the login is (the staff login
 * a manager linked to the instructor, never a name) and what blocks a time. This page only shows it.
 * Off until the switch `private_lessons_online` is on: then the panel is drawn above the instructor
 * cards. While it is off nothing here is drawn or asked for. Clicks start with `myl-`.
 *
 * window.CrmMyLessons: on(), panel(ctx), handle(act, el, ctx), reset().
 * ctx: esc, api, render, live, schoolName(id). */
(function (root) {
  'use strict';

  var S = fresh();
  function fresh() { return { state: '', body: null, words: '', from: '', pick: '', draft: null, add: null, note: '', bad: '', busy: '', ask: '', rule: null, clock: null }; }
  function reset() { S = fresh(); }
  // Either switch: instructors setting up (private_lesson_setup), or families booking in the app (private_lessons_online).
  function on() { return !!root.CrmTools && (root.CrmTools.flag('private_lessons_online') || root.CrmTools.flag('private_lesson_setup')); }

  /* ---- words ---- */
  function usd(cents) {
    var n = Number(cents) || 0;
    return '$' + (n / 100).toLocaleString('en-US', { minimumFractionDigits: n % 100 ? 2 : 0, maximumFractionDigits: 2 });
  }
  function dayOf(iso, how) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, how)); }
  function clock(text) {
    var m = /^(\d{1,2}):(\d{2})/.exec(String(text || ''));
    if (!m) return '';
    var h = Number(m[1]);
    return (h % 12 || 12) + ':' + m[2] + (h < 12 ? ' AM' : ' PM');
  }
  function plus(iso, days) { return new Date(Date.parse(iso + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10); }
  function words(res, otherwise) { return res.offline ? 'The CRM did not answer. Nothing was changed.' : (res.body && res.body.error && res.body.error.message) || otherwise; }

  /* ---- loading ---- */
  function load(ctx, quiet) {
    if (!ctx.live) return;
    var mine = S;
    if (!quiet) S.state = 'loading';
    var query = [];
    if (S.pick) query.push('instructorId=' + encodeURIComponent(S.pick));
    if (S.from) query.push('from=' + encodeURIComponent(S.from));
    ctx.api('/v1/private-lessons/desk' + (query.length ? '?' + query.join('&') : '')).then(function (res) {
      if (S !== mine) return;
      if (res.ok && res.body && res.body.on === true) {
        S.state = 'ok'; S.body = res.body; S.from = res.body.from;
        S.pick = res.body.instructor ? res.body.instructor.id : '';
        if (!S.draft || S.draft.id !== S.pick) S.draft = draftOf(res.body.instructor);
      } else if (res.ok && res.body && res.body.on === false) { S.state = 'off'; S.body = null; }
      else { S.state = 'bad'; S.words = words(res, 'Your lessons could not be loaded.'); }
      ctx.render();
    });
  }
  var SCHOOLS = [['waunakee', 'Waunakee'], ['eastmad', 'East Madison'], ['deforest', 'DeForest'], ['verona', 'Verona']];
  function draftOf(row) {
    if (!row) return null;
    return { id: row.id, title: row.title || '', bio: row.bio || '', rate: row.defaultPriceCents == null ? '' : String(row.defaultPriceCents / 100), length: String(row.defaultDurationMin || 30), schools: (row.locationIds || []).slice(), dirty: false };
  }

  /* ---- pieces ---- */
  function panel(ctx) {
    if (!on() || !ctx.live) return '';
    if (!S.state) load(ctx);
    if (S.state === 'off') return '';
    var esc = ctx.esc;
    if (S.state === 'bad') return '<section class="myl-panel"><div class="note" role="alert">' + esc(S.words) + ' <button type="button" class="textbtn" data-act="myl-again">Try again</button></div></section>';
    if (S.state !== 'ok' || !S.body) return '<section class="myl-panel"><p class="quiet" role="status">Loading your lessons.</p></section>';
    var body = S.body, who = body.instructor;
    if (!who) return '<section class="myl-panel"><h2 class="myl-h">My lessons</h2><div class="note" role="note">' + esc(notLinked(body)) + '</div></section>';
    var chips = body.instructors.length > 1 ? '<div class="myl-who" role="group" aria-label="Instructor">' + body.instructors.map(function (row) {
      return '<button type="button" class="chip' + (row.id === who.id ? ' on' : '') + '" data-act="myl-pick" data-id="' + esc(row.id) + '" aria-pressed="' + (row.id === who.id) + '">' +
        esc(row.displayName) + (row.own ? ' (me)' : '') + '</button>';
    }).join('') + '</div>' : '';
    return '<section class="myl-panel" aria-label="My lessons">' +
      '<h2 class="myl-h">' + (who.own ? 'My lessons' : 'Lessons with ' + esc(who.displayName)) + '</h2>' +
      (body.booking === false
        ? '<p class="myl-sub">Set up your lessons here. Families will see this picture, bio and rate in the app, and book and pay for the open times below.</p>' +
          '<div class="note myl-setup" role="note"><strong>Families do not see any of this yet.</strong> The times you add, and changes to your picture, bio, rate and schools, show to families when booking in the app is turned on. Until then they see what they saw before.</div>'
        : '<p class="myl-sub">Families see this picture, bio and rate in the app, and book and pay for the open times below.</p>') + chips +
      (S.note ? '<p class="myl-ok" role="status">' + esc(S.note) + '</p>' : '') +
      (S.bad && S.ask === 'top' ? '<p class="myl-bad" role="alert">' + esc(S.bad) + '</p>' : '') +
      '<div class="myl-cols">' + profile(esc, who) + '<div class="myl-main">' + week(esc, ctx, body, who) + blockedList(esc, ctx, body) + rule(esc, body) + '</div></div></section>';
  }

  function notLinked(body) {
    if (body.link === 'email_not_verified') return 'Your sign-in email is not verified by Google, so this login cannot be matched to an instructor. Sign out and sign in again with your Google account.';
    return 'This login is not linked to an instructor yet. An owner or your school lead links it: on this page, Edit on your instructor card, then choose your staff login. After that your bio, rate and lesson times show here.';
  }

  function profile(esc, who) {
    var d = S.draft || draftOf(who);
    var photo = who.photoUrl
      ? '<img class="myl-photo" src="' + esc(who.photoUrl) + '" alt="' + esc(who.displayName) + '">'
      : '<div class="myl-photo myl-nophoto" aria-hidden="true">' + esc(String(who.displayName || '?').split(/\s+/).map(function (w) { return w.charAt(0); }).join('').slice(0, 2).toUpperCase()) + '</div>';
    var lengths = [15, 20, 30, 45, 60, 90].map(function (n) { return '<option value="' + n + '"' + (String(n) === d.length ? ' selected' : '') + '>' + n + ' minutes</option>'; }).join('');
    return '<div class="myl-card myl-profile">' +
      '<div class="myl-photo-row">' + photo + '<div><p class="myl-name">' + esc(who.displayName) + '</p>' +
      '<label class="myl-file"><span class="textbtn">' + (S.busy === 'photo' ? 'Sending the picture' : who.photoUrl ? 'Change picture' : 'Add a picture') + '</span>' +
      '<input type="file" accept="image/jpeg,image/png,image/webp" data-myl-photo="' + esc(who.id) + '"' + (S.busy ? ' disabled' : '') + '></label>' +
      (who.hasUpload ? ' <button type="button" class="textbtn myl-quiet" data-act="myl-photo-off">Remove</button>' : '') +
      '<p class="myl-fine">JPEG, PNG or WebP. Families see it.</p></div></div>' +
      '<label class="myl-label" for="myl-title">Title</label><input id="myl-title" data-myl="title" type="text" maxlength="80" value="' + esc(d.title) + '" placeholder="Instructor">' +
      '<label class="myl-label" for="myl-bio">Bio</label><textarea id="myl-bio" data-myl="bio" rows="6" maxlength="2000" placeholder="What you teach and who you like to work with.">' + esc(d.bio) + '</textarea>' +
      '<div class="myl-two"><div><label class="myl-label" for="myl-rate">Rate for one lesson</label><div class="myl-money"><span>$</span><input id="myl-rate" data-myl="rate" type="number" inputmode="decimal" min="0" max="1000" step="1" value="' + esc(d.rate) + '"></div></div>' +
      '<div><label class="myl-label" for="myl-length">Lesson length</label><select id="myl-length" data-myl="length">' + lengths + '</select></div></div>' +
      '<fieldset class="myl-schools"><legend class="myl-label">Schools ' + (who.own ? 'I take' : 'for') + ' lessons at</legend>' +
      SCHOOLS.map(function (row) {
        return '<label class="myl-check"><input type="checkbox" data-myl-school="' + row[0] + '"' + ((d.schools || []).indexOf(row[0]) >= 0 ? ' checked' : '') + '> ' + row[1] + '</label>';
      }).join('') +
      '<p class="myl-fine">Turn a school off and your open times there are hidden from families until you turn it on again. Booked lessons stay.</p></fieldset>' +
      (S.bad && S.ask === 'profile' ? '<p class="myl-bad" role="alert">' + esc(S.bad) + '</p>' : '') +
      '<button type="button" class="big primary myl-save" data-act="myl-save"' + (S.busy ? ' disabled' : '') + '>' + (S.busy === 'save' ? 'Saving' : 'Save') + '</button>' +
      '<p class="myl-fine">A new rate is for lesson times you add from now on and for times with no price of their own.</p></div>';
  }

  function week(esc, ctx, body, who) {
    var days = body.days.map(function (iso) {
      var rows = [];
      var sched = body.schedule || { off: [], shifts: [] };
      var off = (sched.off || []).filter(function (o) { return o.day === iso; })[0];
      if (off) rows.push({ at: '', html: '<li class="myl-item myl-timeoff"><span class="myl-time">Time off</span><span class="myl-what">' + esc(off.words) + ' · approved on the staff schedule. No lessons this day.</span></li>' });
      (sched.shifts || []).forEach(function (h) { if (h.day === iso) rows.push({ at: h.startTime || '00', html: '<li class="myl-item myl-shift"><span class="myl-time">' + esc(clock(h.startTime) + ' to ' + clock(h.endTime)) + '</span><span class="myl-what">' + (who.own ? 'Your shift' : 'Shift') + (h.locationId ? ' · ' + esc(ctx.schoolName(h.locationId)) : '') + '</span></li>' }); });
      body.busy.forEach(function (b) { if (b.day === iso) rows.push({ at: b.allDay ? '00' : b.startTime, html: '<li class="myl-item ' + (b.info ? 'myl-info' : 'myl-busy') + '"><span class="myl-time">' + esc(b.allDay ? 'All day' : b.openEnd || !b.endTime ? clock(b.startTime) + ' on' : clock(b.startTime) + ' to ' + clock(b.endTime)) + '</span><span class="myl-what">' + (b.kind === 'class' ? 'Class' : 'Event') + ': ' + esc(b.title) + (who.locationIds.length > 1 ? ' · ' + esc(ctx.schoolName(b.locationId)) : '') + (b.info ? ' · lessons can still be booked' : '') + '</span></li>' }); });
      body.lessons.forEach(function (l) { if (l.day === iso) rows.push({ at: l.startTime || '99', html: lesson(esc, ctx, l, who) }); });
      rows.sort(function (a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : 0; });
      var past = iso < body.today;
      return '<div class="myl-day' + (iso === body.today ? ' myl-today' : '') + '"><h4><span>' + esc(dayOf(iso, { weekday: 'short' })) + '</span> ' + esc(dayOf(iso, { month: 'short', day: 'numeric' })) + '</h4>' +
        (rows.length ? '<ul class="myl-list">' + rows.map(function (r) { return r.html; }).join('') + '</ul>' : '<p class="myl-none">Nothing yet</p>') +
        (past || off || who.locationIds.every(function (loc) { return body.busy.some(function (b) { return b.day === iso && b.allDay && !b.info && b.locationId === loc; }); }) ? '' : '<button type="button" class="myl-addbtn" data-act="myl-add" data-day="' + esc(iso) + '">+ Add a time</button>') + '</div>';
    }).join('');
    return '<div class="myl-card"><div class="myl-weekhead"><h3>Week of ' + esc(dayOf(body.from, { month: 'long', day: 'numeric' })) + '</h3><div class="myl-nav">' +
      '<button type="button" class="chip" data-act="myl-week" data-to="' + esc(plus(body.from, -7)) + '">Earlier</button>' +
      '<button type="button" class="chip" data-act="myl-week" data-to="">This week</button>' +
      '<button type="button" class="chip" data-act="myl-week" data-to="' + esc(plus(body.from, 7)) + '">Later</button></div></div>' +
      '<p class="myl-key"><span><i class="myl-dot myl-dot-open"></i>Open</span><span><i class="myl-dot myl-dot-booked"></i>Booked</span><span><i class="myl-dot myl-dot-busy"></i>Class or event</span><span><i class="myl-dot myl-dot-shift"></i>Shift</span><span><i class="myl-dot myl-dot-timeoff"></i>Time off</span><span><i class="myl-dot myl-dot-blocked"></i>In the way</span></p>' +
      addForm(esc, ctx, body, who) + '<div class="myl-week">' + days + '</div>' + scheduleNote(esc, body, who) + '</div>';
  }

  function stamp(iso) { return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }

  /** How the lessons are tied to the staff schedule, and what to know when it cannot be read. */
  function scheduleNote(esc, body, who) {
    var sched = body.schedule;
    if (!sched) return '';
    var out = '';
    if (sched.failedAt) {
      out += '<p class="myl-bad" role="alert">' + esc(sched.readAt
        ? 'The staff schedule cannot be read right now. Time off approved by ' + stamp(sched.readAt) + ' still blocks lessons. Time off approved after that is not known here yet.'
        : 'The staff schedule has not been read yet, so approved time off does not block lessons. Tell the owner.') + '</p>';
    } else if (sched.shifts === null) {
      out += '<p class="myl-fine">Shifts could not be read just now. They are only shown here and block nothing.</p>';
    }
    var linked = !!sched.clockId;
    out += '<p class="myl-fine">' + esc(linked
      ? 'Staff schedule: ' + (sched.clockName || sched.clockId) + '. A day of approved time off takes no lessons. Shifts are shown here and block nothing. Time off and shifts are changed on the staff schedule, not here.'
      : sched.linked === 'many'
        ? 'Not connected to the staff schedule: more than one person on it has this login’s email. Approved time off does not block these lessons until a school lead or an owner chooses the person.'
        : 'Not connected to the staff schedule: nobody on it has this login’s email. Approved time off does not block these lessons until a school lead or an owner chooses the person.') + '</p>';
    if (who.manage && sched.people && sched.people.length) {
      var now = S.clock != null ? S.clock : (sched.linked === 'picked' ? sched.clockId : '');
      out += '<div class="myl-link"><label class="myl-label" for="myl-clock">On the staff schedule this instructor is</label><select id="myl-clock" data-myl-clock="1">' +
        '<option value="">Found by the staff login</option>' +
        sched.people.map(function (p) { return '<option value="' + esc(p.id) + '"' + (p.id === now ? ' selected' : '') + '>' + esc(p.name || p.id) + (p.locationId ? ' · ' + esc(p.locationId) : '') + '</option>'; }).join('') +
        '</select> <button type="button" class="big" data-act="myl-clock-save"' + (S.busy ? ' disabled' : '') + '>Save</button>' +
        (S.bad && S.ask === 'clock' ? '<p class="myl-bad" role="alert">' + esc(S.bad) + '</p>' : '') + '</div>';
    }
    return '<div class="myl-sched">' + out + '</div>';
  }

  function lesson(esc, ctx, l, who) {
    var blocked = l.blocks.length > 0;
    var kind = l.state === 'booked' ? 'booked' : blocked ? 'blocked' : 'open';
    // Setting up: families see none of the times added here, and nothing they can see is taken off from here.
    var setup = !!S.body && S.body.booking === false;
    var label = l.state === 'booked' ? 'Booked' + (l.student ? ': ' + l.student : '') : l.state === 'reserved' ? 'Reserved' + (l.student ? ': ' + l.student : '') : blocked ? (setup ? 'In the way' : 'Hidden from families') : setup && l.added ? 'Open · not shown yet' : 'Open';
    var asking = S.ask === 'off:' + l.id;
    var act = l.past || (setup && (!l.added || l.state === 'booked')) ? '' : asking
      ? '<div class="myl-confirm" role="alert"><p>' + esc(S.bad) + '</p><button type="button" class="chip on" data-act="myl-off-yes" data-id="' + esc(l.id) + '">Cancel the lesson</button> <button type="button" class="chip" data-act="myl-off-no">Keep it</button></div>'
      : '<button type="button" class="textbtn myl-quiet" data-act="myl-off" data-id="' + esc(l.id) + '"' + (S.busy ? ' disabled' : '') + '>' + (l.state === 'booked' ? 'Cancel lesson' : 'Take off') + '</button>';
    return '<li class="myl-item myl-' + kind + '"><span class="myl-time">' + esc(l.timeWords) + '</span><span class="myl-what">' + esc(label) +
      (l.priceCents != null ? ' · ' + esc(usd(l.priceCents)) : '') + (who.locationIds.length > 1 && l.hostLocationId ? ' · ' + esc(ctx.schoolName(l.hostLocationId)) : '') + '</span>' +
      (blocked ? '<span class="myl-why">' + esc(l.blocks[0]) + '</span>' : '') + act + '</li>';
  }

  function addForm(esc, ctx, body, who) {
    var a = S.add;
    if (!a) return '';
    var schools = who.locationIds.map(function (id) { return '<option value="' + esc(id) + '"' + (id === a.locationId ? ' selected' : '') + '>' + esc(ctx.schoolName(id)) + '</option>'; }).join('');
    var lengths = [15, 20, 30, 45, 60, 90].map(function (n) { return '<option value="' + n + '"' + (String(n) === String(a.length) ? ' selected' : '') + '>' + n + ' minutes</option>'; }).join('');
    var weeks = [1, 2, 3, 4, 6, 8, 12].map(function (n) { return '<option value="' + n + '"' + (String(n) === String(a.weeks) ? ' selected' : '') + '>' + (n === 1 ? 'Just this day' : 'Every week for ' + n + ' weeks') + '</option>'; }).join('');
    return '<div class="myl-addform" role="group" aria-label="Add a lesson time"><h4>Add a lesson time</h4><div class="myl-addgrid">' +
      '<div><label class="myl-label" for="myl-a-day">Day</label><input id="myl-a-day" data-myl-add="day" type="date" min="' + esc(body.today) + '" value="' + esc(a.day) + '"></div>' +
      '<div><label class="myl-label" for="myl-a-start">Start</label><input id="myl-a-start" data-myl-add="start" type="time" step="300" value="' + esc(a.start) + '"></div>' +
      '<div><label class="myl-label" for="myl-a-length">Length</label><select id="myl-a-length" data-myl-add="length">' + lengths + '</select></div>' +
      (who.locationIds.length > 1 ? '<div><label class="myl-label" for="myl-a-school">School</label><select id="myl-a-school" data-myl-add="locationId">' + schools + '</select></div>' : '') +
      '<div><label class="myl-label" for="myl-a-weeks">Repeat</label><select id="myl-a-weeks" data-myl-add="weeks">' + weeks + '</select></div></div>' +
      '<p class="myl-fine">A time cannot overlap a class or an event at the school, or another lesson of yours, or be on a day of approved time off. It can start right when a class ends.</p>' +
      (S.bad && S.ask === 'add' ? '<p class="myl-bad" role="alert">' + esc(S.bad) + '</p>' : '') +
      '<button type="button" class="big primary" data-act="myl-add-go"' + (S.busy ? ' disabled' : '') + '>' + (S.busy === 'add' ? 'Adding' : 'Add') + '</button> ' +
      '<button type="button" class="big" data-act="myl-add-no">Close</button></div>';
  }

  function blockedList(esc, ctx, body) {
    if (!body.blocked.length) return '';
    var many = body.instructors.length > 1;
    return '<div class="myl-card myl-warn"><h3>Lesson times that are in the way <span class="myl-n">' + body.blocked.length + '</span></h3>' +
      '<p class="myl-fine">These overlap a class, an event, or another lesson, or are on a day of approved time off. Open ones are hidden from families and cannot be booked. Booked ones are still on: move or cancel them with the family.</p><ul class="myl-list">' +
      body.blocked.map(function (l) {
        return '<li class="myl-item myl-' + (l.state === 'booked' ? 'booked' : 'blocked') + '"><span class="myl-time">' + esc(dayOf(l.day, { weekday: 'short', month: 'short', day: 'numeric' })) + ', ' + esc(l.timeWords) + '</span>' +
          '<span class="myl-what">' + (many ? esc(l.instructorName) + ' · ' : '') + (l.state === 'booked' ? 'Booked' + (l.student ? ': ' + esc(l.student) : '') : 'Open') + (l.hostLocationId ? ' · ' + esc(ctx.schoolName(l.hostLocationId)) : '') + '</span>' +
          '<span class="myl-why">' + esc(l.blocks[0]) + '</span>' +
          '<a class="textbtn myl-quiet" href="?event=' + encodeURIComponent(l.id) + '#private-lessons" data-act="myl-open" data-id="' + esc(l.id) + '">See the lesson</a></li>';
      }).join('') + '</ul></div>';
  }

  function rule(esc, body) {
    var r = S.rule;
    var edit = body.canSetRule ? (r
      ? '<div class="myl-two"><div><label class="myl-label" for="myl-r-hours">Hours before the lesson for a full refund</label><input id="myl-r-hours" data-myl-rule="hours" type="number" min="0" max="720" step="1" value="' + esc(r.hours) + '"></div>' +
        '<div><label class="myl-label" for="myl-r-days">Days a late lesson can move within</label><input id="myl-r-days" data-myl-rule="days" type="number" min="1" max="365" step="1" value="' + esc(r.days) + '"></div></div>' +
        (S.bad && S.ask === 'rule' ? '<p class="myl-bad" role="alert">' + esc(S.bad) + '</p>' : '') +
        '<button type="button" class="big primary" data-act="myl-rule-save"' + (S.busy ? ' disabled' : '') + '>Save the rule</button> <button type="button" class="big" data-act="myl-rule-no">Close</button>'
      : '<button type="button" class="textbtn" data-act="myl-rule">Change the hours or days</button>') : '';
    return '<div class="myl-card"><h3>What families are told before they pay</h3><ul class="myl-rule">' +
      body.rule.map(function (line) { return '<li>' + esc(line) + '</li>'; }).join('') + '</ul>' +
      '<p class="myl-fine">Staff who can refund can always refund or move a lesson from its sign-up.</p>' + edit + '</div>';
  }

  /* ---- doing ---- */
  function send(ctx, what, path, method, bodyOut, done) {
    if (S.busy) return;
    var mine = S;
    S.busy = what; S.bad = ''; S.note = '';
    ctx.render();
    ctx.api(path, { method: method, body: bodyOut }).then(function (res) {
      if (S !== mine) return;
      S.busy = '';
      done(res);
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('myl-') !== 0) return false;
    var who = S.body && S.body.instructor;
    if (act === 'myl-again') { S.state = ''; ctx.render(); return true; }
    if (act === 'myl-pick') { S.pick = el.getAttribute('data-id') || ''; S.add = null; S.clock = null; S.note = S.bad = S.ask = ''; load(ctx, true); return true; }
    if (act === 'myl-week') { S.from = el.getAttribute('data-to') || ''; S.note = ''; load(ctx, true); return true; }
    if (act === 'myl-open') return false; // a plain link to the lesson's own page
    if (!who) return true;
    if (act === 'myl-save') {
      var d = S.draft, cents = d.rate === '' ? null : Math.round(Number(d.rate) * 100);
      if (cents != null && !(cents >= 0)) { S.ask = 'profile'; S.bad = 'Enter the rate as a number.'; ctx.render(); return true; }
      if (!d.schools || !d.schools.length) { S.ask = 'profile'; S.bad = 'Keep at least one school.'; ctx.render(); return true; }
      S.ask = 'profile';
      send(ctx, 'save', '/v1/private-lessons/desk/instructors/' + who.id, 'PATCH', { title: d.title, bio: d.bio, defaultPriceCents: cents, defaultDurationMin: Number(d.length), locationIds: d.schools }, function (res) {
        if (res.ok) { S.note = 'Saved.'; S.ask = ''; S.draft = null; S.add = null; load(ctx, true); } else S.bad = words(res, 'That could not be saved.');
      });
      return true;
    }
    if (act === 'myl-photo-off') {
      S.ask = 'profile';
      send(ctx, 'photo', '/v1/private-lessons/desk/instructors/' + who.id + '/photo', 'DELETE', undefined, function (res) {
        if (res.ok) { S.note = 'The picture was removed.'; load(ctx, true); } else S.bad = words(res, 'The picture could not be removed.');
      });
      return true;
    }
    if (act === 'myl-add') {
      S.add = { day: el.getAttribute('data-day') || S.body.today, start: '16:00', length: String(who.defaultDurationMin || 30), locationId: who.locationIds[0] || '', weeks: '1' };
      S.bad = S.ask = S.note = ''; ctx.render(); return true;
    }
    if (act === 'myl-add-no') { S.add = null; S.bad = S.ask = ''; ctx.render(); return true; }
    if (act === 'myl-add-go') {
      var a = S.add;
      S.ask = 'add';
      send(ctx, 'add', '/v1/private-lessons/desk/slots', 'POST', { instructorId: who.id, locationId: a.locationId, day: a.day, startTime: a.start, durationMin: Number(a.length), weeks: Number(a.weeks) }, function (res) {
        if (res.ok) { S.note = res.body.message; S.add = null; S.ask = ''; load(ctx, true); } else S.bad = words(res, 'That time could not be added.');
      });
      return true;
    }
    if (act === 'myl-off' || act === 'myl-off-yes') {
      var id = el.getAttribute('data-id');
      send(ctx, 'off', '/v1/private-lessons/desk/slots/' + id + '/remove', 'POST', act === 'myl-off-yes' ? { booked: true } : {}, function (res) {
        if (res.ok) { S.note = res.body.message; S.ask = ''; load(ctx, true); }
        else if (res.body && res.body.error && res.body.error.code === 'lesson_booked') { S.ask = 'off:' + id; S.bad = res.body.error.message; }
        else { S.ask = 'top'; S.bad = words(res, 'That could not be taken off.'); }
      });
      return true;
    }
    if (act === 'myl-off-no') { S.ask = S.bad = ''; ctx.render(); return true; }
    if (act === 'myl-clock-save') {
      S.ask = 'clock';
      var chosen = S.clock != null ? S.clock : (S.body.schedule && S.body.schedule.linked === 'picked' ? S.body.schedule.clockId : '');
      send(ctx, 'clock', '/v1/private-lessons/desk/instructors/' + who.id + '/clock', 'PUT', { clockStaffId: chosen || null }, function (res) {
        if (res.ok) { S.note = 'Saved.'; S.ask = ''; S.clock = null; load(ctx, true); } else S.bad = words(res, 'That could not be saved.');
      });
      return true;
    }
    if (act === 'myl-rule') { S.rule = { hours: String(S.body.refundHours), days: String(S.body.moveDays) }; S.bad = ''; ctx.render(); return true; }
    if (act === 'myl-rule-no') { S.rule = null; S.bad = S.ask = ''; ctx.render(); return true; }
    if (act === 'myl-rule-save') {
      S.ask = 'rule';
      send(ctx, 'rule', '/v1/private-lessons/desk/settings', 'PUT', { refundHours: Number(S.rule.hours), moveDays: Number(S.rule.days) }, function (res) {
        if (res.ok) { S.note = 'The rule was saved.'; S.rule = null; S.ask = ''; load(ctx, true); } else S.bad = words(res, 'The rule could not be saved.');
      });
      return true;
    }
    return true;
  }

  /* ---- typing and the picture: kept as it is typed, so a redraw loses nothing ---- */
  function typed(event) {
    var el = event.target;
    if (!el || !el.getAttribute) return;
    var key = el.getAttribute('data-myl');
    if (key && S.draft) { S.draft[key] = el.value; S.draft.dirty = true; return; }
    key = el.getAttribute('data-myl-add');
    if (key && S.add) { S.add[key] = el.value; return; }
    if (el.getAttribute('data-myl-clock')) { S.clock = el.value; return; }
    key = el.getAttribute('data-myl-school');
    if (key && S.draft) {
      var at = (S.draft.schools || []).filter(function (id) { return id !== key; });
      if (el.checked) at.push(key);
      S.draft.schools = at; S.draft.dirty = true; return;
    }
    key = el.getAttribute('data-myl-rule');
    if (key && S.rule) S.rule[key] = el.value;
  }

  /** Upright, no longer than 1200 on its long side, and a JPEG: small, and without where it was taken. */
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        var scale = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
        var canvas = root.document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        var pen = canvas.getContext('2d');
        pen.fillStyle = '#ffffff';
        pen.fillRect(0, 0, canvas.width, canvas.height);
        pen.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob(function (blob) { if (blob) resolve(blob); else reject(new Error('no')); }, 'image/jpeg', 0.86);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('no')); };
      img.src = url;
    });
  }

  function picked(event) {
    var el = event.target;
    var id = el && el.getAttribute && el.getAttribute('data-myl-photo');
    if (!id || !el.files || !el.files[0] || S.busy) return;
    var file = el.files[0], ctx = S.ctx, mine = S;
    if (!ctx) return;
    S.busy = 'photo'; S.bad = ''; S.note = ''; S.ask = 'profile';
    ctx.render();
    var fail = function (text) { if (S !== mine) return; S.busy = ''; S.bad = text; ctx.render(); };
    shrink(file).then(function (blob) {
      var ui = root.CrmUi || {};
      var bearer = (ui.firebaseIdToken && ui.firebaseIdToken()) || (ui.token && ui.token()) || '';
      var headers = { 'content-type': 'image/jpeg' };
      if (bearer) headers.authorization = 'Bearer ' + bearer;
      return root.fetch((ui.liveApi ? ui.liveApi() : '') + '/v1/private-lessons/desk/instructors/' + id + '/photo', { method: 'PUT', headers: headers, body: blob })
        .then(function (res) { return res.json().catch(function () { return null; }).then(function (body) { return { ok: res.ok, body: body }; }); });
    }, function () { return { ok: false, body: { error: { message: 'That file is not a picture we can use. Use a JPEG, PNG, or WebP.' } } }; })
      .then(function (res) {
        if (S !== mine) return;
        if (!res.ok) { fail(words(res, 'The picture could not be saved.')); return; }
        S.busy = ''; S.note = 'The picture was saved.'; S.ask = '';
        load(ctx, true);
      }).catch(function () { fail('The CRM did not answer. The picture was not saved.'); });
  }

  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('input', typed);
    root.document.addEventListener('change', function (event) { typed(event); picked(event); });
  }

  root.CrmMyLessons = {
    on: on, reset: reset, handle: handle,
    panel: function (ctx) { S.ctx = ctx; return panel(ctx); },
    /** For tests and pictures of the page: draws from an answer of the desk without asking for one. */
    show: function (body) { S = fresh(); S.state = 'ok'; S.body = body; S.from = body.from; S.pick = body.instructor ? body.instructor.id : ''; S.draft = draftOf(body.instructor); },
  };
})(typeof window !== 'undefined' ? window : globalThis);
