/* The list inside an open class: who is coming, what to know about each child, and one tap to check them in.
 * See HOOKS.md. The check-in itself, its result and Undo are check-in.js. This file never sends anything:
 * Text opens the CRM's message box with the person in it, and staff write and send there. */
(function (root) {
  var EVERY = 30000;   // a list on screen is read again this often
  var STILL = 60000;   // nobody touched the list for this long, so its rows may move to their places
  var CARDS = 600000;  // whose card needs a new one does not change by the minute
  var lists = {};      // class id -> what is known about it, and what somebody is doing in it
  var at = { box: null };

  var REFUSED = { membership_frozen: 'on hold', inactive_membership: 'no active membership at this school', waiver_required: 'needs to sign a waiver first', checkin_disabled: 'check-in is not turned on yet' };

  function byName(a, b) { return (a.firstName + ' ' + a.lastName).localeCompare(b.firstName + ' ' + b.lastName) || String(a.id).localeCompare(String(b.id)); }
  function nameOf(row) { return ((row.firstName || '') + ' ' + (row.lastName || '')).trim() || 'Student'; }
  function minutes(time) { return Number(String(time).slice(0, 2)) * 60 + Number(String(time).slice(3, 5)); }
  function people(n) { return n + (n === 1 ? ' student' : ' students'); }
  function isLead(row) { return !row.memberId; }
  function message(res, otherwise) { return res.offline ? 'The CRM did not answer. Look at the list, then try again.' : (res.body && res.body.error && res.body.error.message) || otherwise; }

  function draw(st) { if (st.ctx.isOpen(st.id)) st.ctx.render(); }

  /* ---- loading ---- */

  /** Only the newest answer counts, so a slow one never puts an undone check-in back. */
  function load(st, quiet) {
    var seq = st.seq += 1;
    st.at = Date.now();
    st.loading = true;
    var path = '/v1/schedule/sessions/' + encodeURIComponent(st.id) + '/roster';
    var ask = st.old ? st.ctx.api(path) : st.ctx.api('/v1/desk/class-list/' + encodeURIComponent(st.id)).then(function (res) {
      if (res.status !== 404) return res;
      // This page can be newer than the server for a few minutes. Then the plain list is here, as it was.
      return st.ctx.api(path).then(function (plain) { if (plain.ok) st.old = true; return plain; });
    });
    return ask.then(function (res) {
      if (seq !== st.seq) return;
      st.loading = false;
      var ok = res.ok && res.body && Array.isArray(res.body.roster);
      if (!ok) {
        // A list that is on screen stays when a later try does not answer.
        if (!st.data && !quiet) { st.error = res.offline ? 'The CRM did not answer. This list did not load.' : 'This list did not load.'; draw(st); }
        else if (!st.data) st.error = st.error || 'This list did not load.';
        return;
      }
      st.error = '';
      st.data = res.body;
      if (root.CrmCheckIn.notIn) res.body.roster.forEach(function (row) {
        if (row.memberId && !row.checkedInAt && !row.inThisClass) root.CrmCheckIn.notIn(row.memberId, st.id, st.at);
      });
      place(st, Date.now() - st.touched > STILL);
      draw(st);
      askCards(st);
    });
  }

  /** Asked beside the list, so the list never waits for it. */
  function askCards(st) {
    if (st.old || !st.ctx.can('billing') || Date.now() - st.cardsAt < CARDS) return;
    st.cardsAt = Date.now();
    st.ctx.api('/v1/desk/class-list/' + encodeURIComponent(st.id) + '?cards=1').then(function (res) {
      if (!res.ok || !res.body || !Array.isArray(res.body.roster)) { st.cardsAt = 0; return; }
      st.cards = {};
      res.body.roster.forEach(function (row) { if (row.cardProblem) st.cards[row.memberId] = row.cardProblem; });
      draw(st);
    });
  }

  function group(st, row) { return row.status === 'waitlist' ? 3 : isIn(st, row) ? 1 : row.status === 'no_show' ? 2 : 0; }

  /** To come first, then in. A row stays where it is while somebody works in the list, or the next tap
   * lands on the wrong child. A child who is added comes at the end, beside the box they were added with. */
  function place(st, again) {
    var rows = st.data.roster.slice().sort(function (a, b) { return group(st, a) - group(st, b) || byName(a, b); }).map(function (row) { return row.id; });
    if (again || !st.order) { st.order = rows; return; }
    st.order = st.order.filter(function (id) { return rows.indexOf(id) >= 0; });
    st.order = st.order.concat(rows.filter(function (id) { return st.order.indexOf(id) < 0; }));
  }

  function listFor(cls, ctx) {
    var st = lists[cls.id] = lists[cls.id] || { id: cls.id, seq: 0, at: 0, touched: Date.now(), cardsAt: 0, cards: {}, open: {}, undo: {}, refused: {}, q: '', hits: null, asked: 0 };
    st.cls = cls;
    st.ctx = ctx;
    // Opened again after a while: the rows that are there stay on screen until the new ones land.
    if (!st.loading && Date.now() - st.at > EVERY + 5000) load(st);
    return st;
  }

  function tick() {
    var doc = root.document;
    Object.keys(lists).forEach(function (id) {
      var st = lists[id];
      if (!st.ctx.isOpen(id)) { if (!st.rest || !st.rest.busy) delete lists[id]; return; }
      if (doc.hidden || st.loading || (st.rest && st.rest.busy) || /^(INPUT|TEXTAREA|SELECT)$/.test((doc.activeElement || {}).tagName || '') || (doc.activeElement || {}).isContentEditable) return;
      load(st, true);
    });
  }

  /** A check-in, an undo or a "Did not come" was saved somewhere. The count is right before the server is asked again. */
  function changed(memberId) {
    Object.keys(lists).forEach(function (id) {
      var st = lists[id];
      if (!st.data || !st.ctx.isOpen(id)) return;
      var hit = false;
      st.data.roster.forEach(function (row) {
        if (row.memberId !== memberId || root.CrmCheckIn.isIn(memberId)) return;
        row.inThisClass = false; row.checkedInAt = null; row.attendance = ''; hit = true;
      });
      delete st.refused[memberId];
      if (hit) draw(st);
      load(st, true);
    });
  }

  /* ---- what each row says ---- */

  function today(st) { return st.cls.date === st.ctx.today; }
  function isIn(st, row) {
    if (row.inThisClass) return true;
    if (isLead(row) || !today(st) || row.status === 'no_show') return false;
    return !!row.checkedInAt || root.CrmCheckIn.buttonHtml(st.ctx.esc, { id: row.memberId, name: '', school: '' }, { sessionId: st.id }).indexOf('<button') !== 0;
  }
  function toCome(st) { return st.data.roster.filter(function (row) { return row.status !== 'waitlist' && row.status !== 'no_show' && !isIn(st, row); }); }

  function countText(st) {
    var seats = st.data.roster.filter(function (row) { return row.status !== 'waitlist'; });
    var here = seats.filter(function (row) { return isIn(st, row); }).length;
    var absent = seats.filter(function (row) { return row.status === 'no_show' && !row.inThisClass; }).length;
    var rest = seats.length - here - absent;
    var over = st.cls.date < st.ctx.today || (today(st) && minutes(st.ctx.now) >= minutes(st.cls.time) + (Number(st.cls.dur) || 45));
    if (!over && st.cls.date > st.ctx.today) return seats.length + ' booked' + (st.cls.capacity ? ', room for ' + st.cls.capacity : '');
    return [here + ' in', rest || !over ? rest + (over ? ' not checked in' : ' to come') : '', absent ? absent + ' did not come' : ''].filter(Boolean).join(', ');
  }

  function mark(st, row, key, words, tone, more) {
    var esc = st.ctx.esc;
    if (!more) return '<span class="cl-mark ' + tone + '">' + esc(words) + '</span>';
    var on = st.open[row.id] === key;
    return '<button type="button" class="cl-mark ' + tone + '" data-act="cl-note" data-list="' + esc(st.id) + '" data-id="' + esc(row.id) + '" data-key="' + key + '" aria-expanded="' + on + '" aria-label="' + esc(words + ', ' + nameOf(row)) + '">' + esc(words) + '</button>';
  }

  function notes(row, st) {
    var m = row.marks || {};
    // Only a child in a free first class has these: what the family wrote, and the waiver to sign before the first kick.
    var lead = isLead(row) && row.startsAt;
    return [
      m.medical ? ['medical', 'Medical', 'warn', m.medical] : null,
      m.firstClass ? ['first', 'First class', 'new', ''] : null,
      m.birthday ? ['birthday', m.birthdayToday ? 'Birthday today' : 'Birthday', 'glad', m.birthday] : null,
      m.onHold ? ['hold', 'On hold', '', ''] : null,
      m.awayDays ? ['away', 'Away ' + m.awayDays + ' days', '', ''] : null,
      m.note || (lead && row.note) ? ['note', 'Note', '', m.note || row.note] : null,
      lead && row.enrolled ? ['enrolled', 'Enrolled', 'glad', ''] : null,
      lead && row.waiver === false ? ['waiver', 'Waiver not signed', 'warn', ''] : null,
    ].filter(Boolean);
  }

  /** Only where classes are limited by membership: a missed class counts until staff cancel the booking. */
  function missedHtml(st, row) {
    if (!row.missed) return '';
    var esc = st.ctx.esc;
    var ask = st.ctx.ui.missedAsk === row.id;
    var off = st.ctx.ui.missedBusy ? ' disabled' : '';
    return '<div class="ci-missed"><span>' + (ask ? 'Cancel this booking? Then it does not use up a class.' : 'It uses up a class of that week.') + '</span>' +
      (ask ? '<button type="button" class="textbtn" data-act="missed-cancel" data-id="' + esc(row.id) + '" aria-label="Yes, cancel the booking of ' + esc(nameOf(row)) + '"' + off + '>Yes, cancel it</button><button type="button" class="textbtn" data-act="missed-ask" data-id=""' + off + '>Keep it</button>'
        : '<button type="button" class="textbtn" data-act="missed-ask" data-id="' + esc(row.id) + '" aria-label="Cancel the booking of ' + esc(nameOf(row)) + '"' + off + '>Cancel booking</button>') + '</div>';
  }

  function button(st, act, label, extra, cls) {
    return '<button type="button" class="' + (cls || 'chip') + '" data-act="' + act + '" data-list="' + st.ctx.esc(st.id) + '"' + (extra || '') + '>' + label + '</button>';
  }

  /** What stands at the right of a student: the button, or the time, and under it what else staff can say. */
  function memberAction(st, row, who) {
    var esc = st.ctx.esc;
    var state = root.CrmCheckIn.rosterHtml(esc, who, row, { sessionId: st.id, today: today(st), canMark: st.data.canMark === true });
    var undo = st.undo[row.memberId];
    var said = state.note && (state.good || row.status === 'no_show') ? '<span class="' + (state.good ? 'ci-in' : 'cl-absent') + '">' + esc(state.note) + '</span>' : '';
    if (undo && state.good) return { html: '<span class="ci-acts">' + said + button(st, 'cl-undo', undo.busy ? 'Undoing…' : 'Undo', ' data-id="' + esc(row.memberId) + '" aria-label="Undo, ' + esc(who.name) + '"' + (undo.busy ? ' disabled' : ''), 'chip cl-quiet') + '</span>', why: '' };
    return { html: said ? '<span class="ci-acts">' + said + state.action + '</span>' : state.action, why: said ? '' : state.note || (st.refused[row.memberId] ? 'Not checked in: ' + st.refused[row.memberId] : '') };
  }

  /** A child from a free class. Nothing here opens the phone: the number is to read, and Text writes from the CRM. */
  function leadAction(st, row) {
    var esc = st.ctx.esc;
    var id = ' data-id="' + esc(row.id) + '"';
    var acts = [];
    var off = row.busy ? ' disabled' : '';
    var say = function (how, label, cls) { return button(st, 'cl-lead', label, id + ' data-how="' + how + '" aria-label="' + esc(label + ', ' + nameOf(row)) + '"' + off, cls); };
    var undo = row.enrolled ? '' : say('undo', 'Undo', 'chip cl-quiet');
    // Only a class that families book online can be marked this way. Elsewhere the desk just sees who to greet.
    if (row.startsAt && row.status !== 'waitlist' && !row.canceled) {
      var began = st.data.canMark === true || (today(st) && minutes(st.ctx.now) >= minutes(st.cls.time));
      if (row.inThisClass) acts.push('<span class="ci-in">Here</span>', undo);
      else if (row.status === 'no_show') acts.push('<span class="cl-absent">Did not come</span>', undo);
      else if (!row.enrolled && (began || (today(st) && minutes(st.ctx.now) >= minutes(st.cls.time) - 120))) {
        acts.push(say('here', 'Here'));
        if (began) acts.push(say('absent', 'Did not come', 'chip cl-quiet'));
      }
    } else if (row.inThisClass) acts.push('<span class="ci-in">Came</span>');
    acts = acts.filter(Boolean);
    return acts.length ? '<span class="ci-acts">' + acts.join('') + '</span>' : '';
  }

  /** An older class nobody marked is asked about before this one can be. */
  function firstHtml(st, row) {
    if (!row.first) return '';
    var id = ' data-id="' + st.ctx.esc(row.id) + '"' + (row.busy ? ' disabled' : '');
    return '<div class="note" role="group"><p>' + st.ctx.esc(row.first.message) + '</p><span class="ci-acts">' + button(st, 'cl-first', 'Yes, they came', id + ' data-how="here"') + button(st, 'cl-first', 'No', id + ' data-how="absent"') + button(st, 'cl-first', 'Never mind', id, 'textbtn') + '</span></div>';
  }

  function rowHtml(st, row) {
    var esc = st.ctx.esc;
    var name = nameOf(row);
    var lead = isLead(row);
    var who = { id: row.memberId, name: name, school: st.cls.locationId };
    var act = lead ? { html: leadAction(st, row), why: '' } : memberAction(st, row, who);
    var phone = row.phone ? (root.CrmMemberInfo ? root.CrmMemberInfo.address(row.phone) : row.phone) : '';
    // It comes a moment after the list, so it goes in a line that every row has: no row may grow under a finger.
    var card = !lead && st.ctx.can('billing') && st.cards[row.memberId];
    var about = lead ? [row.age ? 'Age ' + row.age : '', row.parent ? 'Parent ' + row.parent : ''] : [row.age ? 'Age ' + row.age : '', row.belt || row.program];
    var marks = notes(row, st);
    if (lead && !marks.length) marks.push(st.old ? ['trial', 'Trial', 'new', ''] : ['trial', 'Free class', 'new', '']);
    var open = marks.filter(function (one) { return one[3] && st.open[row.id] === one[0]; })[0];
    var inner = '<span class="cl-face" aria-hidden="true">' + esc(name.slice(0, 1).toUpperCase()) + '</span><span class="cl-name"><strong>' + esc(name) + '</strong><span class="meta">' + (card ? '<b class="cl-card">' + esc(card) + '</b>' : '') + esc((card ? [''] : []).concat(about.filter(Boolean)).join(' · ')) + '</span></span>';
    var face = lead && !st.data.canSeeLeads ? '<span class="ci-who">' + inner + '</span>'
      : '<button type="button" class="ci-who" data-act="' + (lead ? 'cl-openlead' : 'cl-open') + '" data-list="' + esc(st.id) + '" data-id="' + esc(lead ? row.id : row.memberId) + '" data-name="' + esc(name) + '" data-school="' + esc(row.school || st.cls.locationId) + '">' + inner + '</button>';
    var contact = lead && phone ? '<div class="cl-contact"><span>' + esc(phone) + '</span>' + (st.ctx.compose ? button(st, 'cl-text', 'Text', ' data-id="' + esc(row.id) + '" aria-label="Text ' + esc(row.parent || name) + '"', 'textbtn') : '') + (st.data.canSeeLeads ? button(st, 'cl-openlead', 'Open lead', ' data-id="' + esc(row.id) + '"', 'textbtn') : '') + (st.data.canSeeLeads && st.ctx.enroll && row.startsAt && row.inThisClass && !row.enrolled ? button(st, 'cl-enroll', 'Enroll now', ' data-id="' + esc(row.id) + '" aria-label="Enroll ' + esc(name) + '"', 'textbtn') : '') + '</div>' : '';
    return '<div class="cl-item" data-steady="' + esc(['cl', st.ctx.where, st.id, row.id].join('|')) + '"><div class="ci-row cl-row' + (marks.length ? ' has-marks' : '') + '">' + face +
      (marks.length ? '<span class="cl-marks">' + marks.map(function (one) { return mark(st, row, one[0], one[1], one[2], one[3]); }).join('') + '</span>' : '') +
      '<span class="cl-act">' + act.html + '</span></div>' +
      (act.why ? '<p class="ci-note cl-under">' + esc(act.why) + '</p>' : '') + (row.accessNote ? '<p class="ci-note cl-under">' + esc(row.accessNote) + '</p>' : '') + contact +
      (open ? '<p class="cl-open ' + open[2] + '"><strong>' + esc(open[1]) + '</strong> ' + esc(open[3]) + '</p>' : '') +
      firstHtml(st, row) + missedHtml(st, row) + (row.said ? '<p class="info-error" role="alert">' + esc(row.said) + '</p>' : '') + '</div>';
  }

  /* ---- check in the rest ---- */

  /** From 20 minutes before class. Never where the system checks the class in by itself. */
  function mayRest(st) {
    var now = minutes(st.ctx.now);
    var start = minutes(st.cls.time);
    return today(st) && !st.old && st.cls.status !== 'cancelled' && st.data.autoCheckin === false && now >= start - 20 && now < start + (Number(st.cls.dur) || 45) + 120;
  }
  /** A child on hold needs somebody to look at the membership first, so nobody checks them in by the way. */
  function onHold(row) { return !!(row.marks && row.marks.onHold); }
  function theRest(st) { return toCome(st).filter(function (row) { return !isLead(row) && row.status === 'booked' && !st.refused[row.memberId] && !onHold(row); }); }

  function restHtml(st) {
    var rest = st.rest;
    var esc = st.ctx.esc;
    if (rest && rest.busy) return '<p class="cl-rest" role="status">Checking in… ' + rest.done + ' of ' + rest.total + '</p>';
    if (rest && rest.ask) {
      var n = theRest(st).length;
      return '<div class="cl-rest" role="group" aria-label="Check in the rest"><span>Check in ' + people(n) + '? Only do this when they are all here.</span>' + button(st, 'cl-rest-yes', 'Yes, check in ' + n, '', 'chip on') + button(st, 'cl-rest-no', 'No') + '</div>';
    }
    var out = rest ? '<div class="cl-rest cl-said' + (rest.bad.length ? ' bad' : '') + '" role="' + (rest.bad.length ? 'alert' : 'status') + '"><span>' + (rest.good ? esc(people(rest.good) + ' checked in.') : '') +
      (rest.bad.length ? ' <strong>Not checked in:</strong> ' + esc(rest.bad.map(function (row) { return row.name + ' (' + row.why + ')'; }).join(', ') + '.') : '') + '</span>' + button(st, 'cl-rest-no', 'Close', '', 'textbtn') + '</div>' : '';
    return out || (mayRest(st) && theRest(st).length > 1 ? button(st, 'cl-rest', 'Check in the rest (' + theRest(st).length + ')') : '');
  }

  /** One check-in for each student, four at a time. The server decides about each one. */
  function checkRest(st) {
    var rows = theRest(st);
    if (!rows.length || (st.rest && st.rest.busy)) return;
    var rest = st.rest = { busy: true, done: 0, total: rows.length, good: 0, bad: toCome(st).filter(onHold).map(function (row) { return { name: nameOf(row), why: 'on hold' }; }) };
    var left = rows.slice();
    draw(st);
    function next() {
      var row = left.shift();
      if (!row) return Promise.resolve();
      return st.ctx.api('/v1/checkins', { method: 'POST', body: { memberId: row.memberId, locationId: st.cls.locationId, source: 'staff', sessionId: st.id } }).then(function (res) {
        var saved = res.ok && res.body && (res.body.result === 'recorded' || res.body.result === 'duplicate');
        rest.done += 1;
        if (saved) {
          rest.good += 1;
          row.inThisClass = true; row.checkedInAt = res.body.checkedInAt;
          if (res.body.result === 'recorded' && res.body.id) st.undo[row.memberId] = { id: res.body.id };
        } else {
          var error = (res.body && res.body.error) || {};
          var why = res.offline ? 'the CRM did not answer' : REFUSED[error.code] || String(error.message || 'that did not save').replace(/\.$/, '');
          st.refused[row.memberId] = why;
          rest.bad.push({ name: nameOf(row), why: why });
        }
        draw(st);
        return next();
      });
    }
    Promise.all([next(), next(), next(), next()]).then(function () {
      rest.busy = false;
      rest.bad.sort(function (a, b) { return a.name.localeCompare(b.name); });
      draw(st);
      // The rest of the desk hears about it once, not once for each student.
      st.ctx.checkIn.changed('several');
    });
  }

  function undoOne(st, memberId) {
    var one = st.undo[memberId];
    if (!one || one.busy) return;
    one.busy = true;
    draw(st);
    st.ctx.api('/v1/checkins/' + encodeURIComponent(one.id), { method: 'DELETE' }).then(function (res) {
      if (!res.ok) { one.busy = false; st.ctx.toast('bad', message(res, 'That was not undone.')); draw(st); return; }
      delete st.undo[memberId];
      st.data.roster.forEach(function (row) { if (row.memberId === memberId) { row.inThisClass = false; row.checkedInAt = null; row.attendance = ''; } });
      draw(st);
      st.ctx.checkIn.changed(memberId);
    });
  }

  /* ---- a walk-in ---- */

  function mayAdd(st) {
    if (st.old || st.cls.status === 'cancelled' || st.cls.date < st.ctx.today) return false;
    return !today(st) || minutes(st.ctx.now) < minutes(st.cls.time) + (Number(st.cls.dur) || 45);
  }

  function addHtml(st) {
    // Under the calendar the same list is a second time on the page, only to read.
    if (!mayAdd(st) || st.ctx.where === 'below') return '';
    var box = 'cl-q-' + st.ctx.where;
    var esc = st.ctx.esc;
    var body = '';
    if (st.hits === 'loading') body = '<p class="quiet">Looking…</p>';
    else if (st.hits === 'error') body = '<p class="quiet">The search did not load. Type again to retry.</p>';
    // The one a reason is asked for stands in the box above, with its own button.
    else if (st.hits) body = st.hits.filter(function (hit) { return !st.why || st.why.id !== hit.id; }).map(function (hit) {
      var row = st.data.roster.filter(function (one) { return one.memberId === hit.id && one.status !== 'no_show'; })[0];
      var about = [hit.rank, hit.locationId !== st.cls.locationId ? st.ctx.school(hit.locationId).name : '', hit.parent ? 'Parent ' + hit.parent : '', hit.status === 'hold' ? 'On hold' : hit.status === 'trial' ? 'Trial' : ''].filter(Boolean).join(' · ');
      var act = row ? (isIn(st, row) ? '<span class="ci-in">Already in</span>' : row.status === 'waitlist' || !today(st) ? '<span class="meta">Already on the list</span>' : root.CrmCheckIn.buttonHtml(esc, { id: hit.id, name: hit.name, school: st.cls.locationId }, { sessionId: st.id }))
        : button(st, 'cl-add', st.adding === hit.id ? 'Adding…' : today(st) ? 'Add and check in' : 'Add', ' data-id="' + esc(hit.id) + '" data-name="' + esc(hit.name) + '"' + (st.adding ? ' disabled' : ''));
      return '<div class="ci-row cl-hit"><button type="button" class="ci-who" data-act="cl-open" data-list="' + esc(st.id) + '" data-id="' + esc(hit.id) + '" data-name="' + esc(hit.name) + '" data-school="' + esc(hit.locationId) + '"><strong>' + esc(hit.name) + '</strong><span class="meta">' + esc(about) + '</span></button>' + act + '</div>';
    }).join('') || (st.why ? '' : st.wide ? '<p class="quiet">No student matches. Try the last name or a parent’s name.</p>' : '<p class="quiet">No student at this school matches. Try the last name or a parent’s name.</p>' +
      (st.ctx.manySchools ? button(st, 'cl-wide', 'Search all schools', '', 'big') : ''));
    if (Array.isArray(st.hits) && st.hits.length && st.more) body += '<p class="quiet">More students match. Type more of the name.</p>';
    return '<div class="cl-add"><label for="' + box + '">' + (today(st) ? 'Somebody is here who is not on the list?' : 'Add a student') + '</label><input id="' + box + '" type="search" autocomplete="off" placeholder="Type a name" data-list="' + esc(st.id) + '" data-caret="' + esc(st.id) + '" value="' + esc(st.q) + '">' +
      (st.why ? whyHtml(st) : '') +
      (st.addSaid ? '<div class="note" role="alert"><p>' + esc(st.addSaid.text) + '</p>' + button(st, 'cl-open', 'Open ' + esc(st.addSaid.name), ' data-id="' + esc(st.addSaid.id) + '" data-name="' + esc(st.addSaid.name) + '" data-school="' + esc(st.cls.locationId) + '"', 'textbtn') + '</div>' : '') + body + '</div>';
  }

  function search(st) {
    var q = st.q.trim();
    var asked = st.asked += 1;
    if (q.length < 2) { st.hits = null; draw(st); return; }
    if (!Array.isArray(st.hits)) st.hits = 'loading';
    draw(st);
    st.ctx.api('/v1/members/search?q=' + encodeURIComponent(q) + (st.wide ? '&limit=10' + (st.ctx.side ? '&side=' + st.ctx.side : '') : '&limit=10&locationId=' + encodeURIComponent(st.cls.locationId))).then(function (res) {
      if (asked !== st.asked) return;
      st.hits = res.ok && res.body && Array.isArray(res.body.members) ? res.body.members : 'error';
      st.more = Array.isArray(st.hits) && res.body.more === true;
      draw(st);
    });
  }

  /** The server books this student only with a reason. It keeps the reason with the booking, the same as on the student's page. */
  var REASONS = {
    class_access_reason: { field: 'accessReason', least: 3, most: 200, label: 'Reason for the extra class', short: 'Write a short reason first.' },
    override_reason_required: { field: 'overrideReason', least: 8, most: 500, label: 'Reason for adding them anyway', short: 'Write a reason, at least a few words.' },
  };
  function whyHtml(st) {
    var esc = st.ctx.esc;
    var why = st.why;
    var box = 'cl-why-' + st.ctx.where;
    return '<div class="note cl-why" role="group" aria-label="' + esc('Reason to add ' + why.name) + '"><p role="alert">' + esc(why.said || why.text) + '</p><label for="' + box + '">' + esc(REASONS[why.code].label) + '</label>' +
      '<input id="' + box + '" type="text" autocomplete="off" maxlength="' + REASONS[why.code].most + '" data-list="' + esc(st.id) + '" data-caret="' + esc('why ' + st.id) + '" value="' + esc(why.reasons[REASONS[why.code].field] || '') + '">' +
      '<div class="cl-why-acts">' + button(st, 'cl-why', st.adding ? 'Adding…' : 'Add anyway', st.adding ? ' disabled' : '', 'chip on') + button(st, 'cl-why-no', 'Do not add', st.adding ? ' disabled' : '') + '</div></div>';
  }

  /** Booked first. Only a seat that was saved is checked in, and a refused one says why in the server's words. */
  function add(st, id, name, reasons) {
    if (st.adding) return;
    st.adding = id;
    st.addSaid = null;
    if (!reasons) st.why = null;
    st.touched = Date.now();
    draw(st);
    st.ctx.api('/v1/sessions/' + encodeURIComponent(st.id) + '/bookings', { method: 'POST', body: Object.assign({ memberId: id }, reasons) }).then(function (res) {
      st.adding = '';
      var error = (res.body && res.body.error) || {};
      var seat = res.ok && res.body && res.body.bookings && res.body.bookings[0];
      if (!seat && REASONS[error.code]) {
        // It names one question at a time, so a reason that was given already is kept.
        st.why = { id: id, name: name, code: error.code, reasons: Object.assign({}, reasons), said: '',
          text: name + ' was not added. ' + (error.code === 'override_reason_required' ? 'This family has a past-due balance or no card on file.' : message(res, 'This class is not in the membership.').replace(name + ': ', '').replace(/ ?Write a short reason to book anyway\.?/, '')) };
        draw(st);
        return;
      }
      st.why = null;
      if (!seat && error.code !== 'already_booked') {
        st.addSaid = { id: id, name: name, text: name + ' was not added. ' + message(res, 'That did not save.') };
        draw(st);
        return;
      }
      st.q = ''; st.hits = null; st.asked += 1;
      if (seat && seat.status !== 'booked') st.addSaid = { id: id, name: name, text: 'This class is full. ' + name + ' is on the waitlist, and was not checked in.' };
      load(st, true).then(function () { draw(st); });
      if (today(st) && (!seat || seat.status === 'booked')) root.CrmCheckIn.start(st.ctx.checkIn, { id: id, name: name, school: st.cls.locationId }, { sessionId: st.id });
      else if (seat && seat.status === 'booked') st.ctx.toast('ok', name + ' is booked in this class.');
      draw(st);
    });
  }

  /* ---- a first class ---- */

  function markLead(st, row, how) {
    if (row.busy) return;
    row.busy = true; row.said = ''; row.first = null;
    draw(st);
    sendMark(st, row.id, how, row.startsAt || st.data.startsAt).then(function (res) {
      row.busy = false;
      var asks = (res.body && res.body.mark) || null;
      if (!res.ok && asks && res.body.error && res.body.error.code === 'mark_first') { row.first = Object.assign({ message: res.body.error.message, how: how }, asks); draw(st); return; }
      if (!res.ok) { row.said = message(res, 'That did not save. Try again.'); draw(st); return; }
      row.inThisClass = how === 'here';
      row.status = how === 'absent' ? 'no_show' : 'booked';
      draw(st);
      load(st, true);
      if (st.ctx.leadMarked) st.ctx.leadMarked();
    });
  }

  function sendMark(st, bookingId, how, startsAt) {
    return st.ctx.api('/v1/first-classes/' + encodeURIComponent(bookingId) + '/' + how, { method: 'POST', body: { startsAt: startsAt } });
  }

  /** The older class first, then the press they made in the first place. */
  function markOlder(st, row, how) {
    var first = row.first;
    if (!first || row.busy) return;
    if (!how) { row.first = null; draw(st); return; }
    row.busy = true; row.said = '';
    draw(st);
    sendMark(st, first.bookingId, how, first.startsAt).then(function (res) {
      row.busy = false;
      if (!res.ok) { row.said = message(res, 'That did not save. Try again.'); draw(st); return; }
      markLead(st, row, first.how);
    });
  }

  /* ---- the whole list ---- */

  function html(cls, ctx) {
    var esc = ctx.esc;
    var st = listFor(cls, ctx);
    if (!st.data) return '<div class="cl-list">' + (st.error ? '<div class="note" role="alert"><p>' + esc(st.error) + '</p>' + button(st, 'cl-again', 'Try again', '', 'big') + '</div>' : '<p class="quiet cl-wait">Loading the list…</p>') + '</div>';
    var rows = {};
    st.data.roster.forEach(function (row) { rows[row.id] = row; });
    var inOrder = st.order.map(function (id) { return rows[id]; }).filter(Boolean);
    var seats = inOrder.filter(function (row) { return row.status !== 'waitlist'; });
    var waiting = inOrder.filter(function (row) { return row.status === 'waitlist'; });
    var teacher = ctx.where === 'today' ? '' : st.data.instructor || cls.instructor || '';
    return '<div class="cl-list' + (st.data.canMark || Object.keys(st.undo).length ? ' marks-too' : '') + '"><div class="cl-head"><p><strong class="cl-count" role="status">' + esc(countText(st)) + '</strong>' + (teacher ? '<span class="meta">' + esc(teacher) + '</span>' : '') + '</p>' + restHtml(st) + '</div>' +
      (seats.length ? '<div class="cl-rows">' + seats.map(function (row) { return rowHtml(st, row); }).join('') + '</div>' : '<p class="quiet">No one is booked in this class yet.</p>') +
      (waiting.length ? '<h3>Waitlist</h3><div class="cl-rows">' + waiting.map(function (row) { return rowHtml(st, row); }).join('') + '</div>' : '') +
      addHtml(st) + '</div>';
  }

  function handle(act, el, ctx) {
    act = String(act || '');
    if (act.indexOf('cl-') !== 0) return false;
    var st = lists[el.getAttribute('data-list')];
    if (!st) return true;
    var id = el.getAttribute('data-id') || '';
    var row = st.data && st.data.roster.filter(function (one) { return one.id === id; })[0];
    st.touched = Date.now();
    if (act === 'cl-note') { var key = el.getAttribute('data-key'); st.open[id] = st.open[id] === key ? '' : key; draw(st); }
    else if (act === 'cl-open') ctx.openMember(id, el);
    else if (act === 'cl-openlead' && row) ctx.openLead({ id: row.leadId, name: nameOf(row), parent: row.parent, age: row.age, locationId: row.school || st.cls.locationId, status: row.leadStatus });
    else if (act === 'cl-text' && row && ctx.compose) ctx.compose({ channel: 'sms', replace: true, recipients: [{ memberId: row.leadId, name: nameOf(row) + (row.parent ? ' (parent ' + row.parent + ')' : '') }] });
    else if (act === 'cl-lead' && row) markLead(st, row, el.getAttribute('data-how'));
    else if (act === 'cl-first' && row) markOlder(st, row, el.getAttribute('data-how'));
    else if (act === 'cl-enroll' && row && st.ctx.enroll) st.ctx.enroll(row.leadId);
    else if (act === 'cl-again') { st.error = ''; load(st); draw(st); }
    else if (act === 'cl-rest') { st.rest = { ask: true }; draw(st); }
    else if (act === 'cl-rest-no') { st.rest = null; draw(st); }
    else if (act === 'cl-rest-yes') checkRest(st);
    else if (act === 'cl-undo') undoOne(st, id);
    else if (act === 'cl-wide') { st.wide = true; st.hits = null; search(st); }
    else if (act === 'cl-why-no') { st.why = null; draw(st); }
    else if (act === 'cl-why' && st.why) {
      var rule = REASONS[st.why.code];
      if (String(st.why.reasons[rule.field] || '').trim().length < rule.least) { st.why.said = rule.short; draw(st); }
      else { st.why.said = ''; st.why.reasons[rule.field] = st.why.reasons[rule.field].trim(); add(st, st.why.id, st.why.name, st.why.reasons); }
    }
    else if (act === 'cl-add') add(st, id, el.getAttribute('data-name') || 'This student');
    return true;
  }

  function onInput(target) {
    if (String((target && target.id) || '').indexOf('cl-why-') === 0) {
      var asks = lists[target.getAttribute('data-list')];
      if (asks && asks.why) { asks.why.reasons[REASONS[asks.why.code].field] = target.value; asks.touched = Date.now(); }
      return true;
    }
    if (String((target && target.id) || '').indexOf('cl-q-') !== 0) return false;
    var st = lists[target.getAttribute('data-list')];
    if (!st) return true;
    st.q = target.value;
    st.wide = false; // "Search all schools" counts for the words it was pressed for
    st.touched = Date.now();
    st.addSaid = null;
    st.why = null;
    clearTimeout(at.box);
    // Waits for the typing to stop for a moment, so a name is one question and not eight.
    at.box = setTimeout(function () { search(st); }, 200);
    if (!at.box) search(st);
    return true;
  }

  // A tap on Check in belongs to check-in.js. The rows still have to stay where they are after it.
  if (root.document && root.document.addEventListener) root.document.addEventListener('pointerdown', function (event) {
    var box = event.target && event.target.closest && event.target.closest('.cl-list');
    if (box) Object.keys(lists).forEach(function (id) { lists[id].touched = Date.now(); });
  });
  setInterval(tick, EVERY);

  root.CrmClassList = { html: html, handle: handle, onInput: onInput, changed: changed, tick: tick, reset: function () { lists = {}; } };
})(typeof window !== 'undefined' ? window : globalThis);
