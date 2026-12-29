/* Free first classes on the live desk: who is coming today, who came, the families to call,
 * and the list of open classes to pick from. Nothing is called saved until the server answers. */
(function (root) {
  var LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
  var HERE_FROM = 2 * 3600000;
  var state = { data: null, error: '', scope: '', asked: 0, all: false, more: '', ask: null, first: null, others: null, busy: '', note: null, focus: '', holdEmail: '' };
  var pick = null; // { key, mode, leadId, bookingId, locationId, requestId, name, classes, error, classId, warn, first }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function here(school) { return LVLUP.indexOf(school) >= 0; }
  function clock(iso) { return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(new Date(iso)); }
  function phone(raw) {
    var d = String(raw || '').replace(/\D/g, '').slice(-10);
    return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : String(raw || '');
  }
  function said(res, fallback) { return res.offline ? 'The CRM did not answer. ' + fallback : (res.body && res.body.error && res.body.error.message) || fallback; }
  function button(act, label, attrs, cls) {
    return '<button type="button" class="' + (cls || 'big') + '" data-act="' + act + '"' + (attrs || '') + (state.busy ? ' disabled' : '') + '>' + label + '</button>';
  }

  /** Draws, then puts the keyboard back on what replaced the button that was pressed. */
  function draw(ctx) {
    ctx.ui.holdScroll = true;
    var want = state.focus;
    state.focus = '';
    if (want) spot = want;
    ctx.render();
    if (want) refocus();
  }

  /** The page is drawn again whenever a list arrives, which drops the keyboard. This puts it back, unless the person moved on. */
  var spot = '';
  function refocus() {
    var doc = root.document;
    if (!spot || (doc.activeElement && doc.activeElement !== doc.body)) return;
    // The same booking can be on Today and in an open class. The one on top is drawn last.
    var nodes = root.document.querySelectorAll('[data-fc-spot="' + spot + '"]');
    var node = nodes[nodes.length - 1];
    if (node) node.focus({ preventScroll: true });
  }
  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('focusin', function (event) { spot = (event.target.getAttribute && event.target.getAttribute('data-fc-spot')) || ''; });
  }

  function load(ctx) {
    var scope = ctx.scope || 'all';
    if (state.scope !== scope) { state.data = null; state.all = false; }
    state.scope = scope;
    // An answer still on its way for the school before is dropped, also when this school is not asked.
    if (scope !== 'all' && !here(scope)) { state.asked += 1; state.data = null; state.error = ''; return Promise.resolve(); }
    var asked = ++state.asked;
    return ctx.api('/v1/first-classes/desk?locationId=' + encodeURIComponent(scope)).then(function (res) {
      if (asked !== state.asked) return;
      if (res.ok && res.body && res.body.today) { state.data = res.body; state.error = ''; }
      else { state.data = null; state.error = said(res, 'First classes did not load.'); }
      draw(ctx);
    });
  }

  /** The quiet refresh. It leaves the page alone while somebody is in the middle of something. */
  function poll(ctx) {
    var el = root.document.activeElement;
    var typing = el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    var scope = ctx.scope || 'all';
    if (pick || state.ask || state.first || state.others || state.busy || typing || !state.data || (scope !== 'all' && !here(scope))) return;
    var asked = ++state.asked;
    ctx.api('/v1/first-classes/desk?locationId=' + encodeURIComponent(scope)).then(function (res) {
      if (asked !== state.asked || pick || state.ask || state.first || state.others || state.busy || !(res.ok && res.body && res.body.today)) return;
      var same = function (d) { return JSON.stringify([d.today, d.unmarked, d.tasks]); };
      if (same(res.body) === same(state.data)) return;
      state.data = res.body;
      draw(ctx);
    });
  }

  /* ---- one family ---- */

  /** Safe to put on the page as it is. */
  function contact(row) {
    return [row.parent, phone(row.phone), row.email].filter(Boolean).map(esc).join(' · ');
  }

  /** The buttons for one booking. Used on Today, on a class list, and on a lead. */
  function marks(row, opts) {
    var at = new Date(row.startsAt).getTime();
    var now = Date.now();
    var id = ' data-id="' + esc(row.bookingId) + '" data-at="' + esc(row.startsAt) + '" data-name="' + esc(row.first || row.name) + '"';
    var name = '<span class="sr-only"> ' + esc(row.name) + '</span>';
    if (row.mark) {
      return '<div class="fc-acts"><span class="' + (row.mark === 'here' ? 'ci-in' : 'fc-missed') + '" tabindex="-1" data-fc-spot="' + esc(row.bookingId) + '">' + (row.mark === 'here' ? 'Here' : row.onCallList ? 'Did not come. On the call list.' : 'Did not come.') + '</span>' +
        (row.enrolled ? '<span class="badge ok">Enrolled</span>' : button('fc-undo', 'Undo' + name, id, 'textbtn') +
          (row.mark === 'here' && opts.desk ? button('fc-enroll', 'Enroll now' + name, ' data-id="' + esc(row.leadId) + '"', 'big primary') : '')) + '</div>';
    }
    if (row.enrolled) return '<div class="fc-acts"><span class="badge ok">Enrolled</span></div>';
    var early = now < at - HERE_FROM;
    var flat = opts.flat && early; // nothing else to press yet, so nothing is tucked away
    var open = flat || state.more === row.bookingId;
    return '<div class="fc-acts" tabindex="-1" data-fc-spot="' + esc(row.bookingId) + '">' + (early ? '' : button('fc-here', 'Here' + name, id, 'big primary')) +
      (now >= at ? button('fc-absent', 'Did not come' + name, id) : '') +
      (opts.desk && !flat ? button('fc-more', (open ? 'Less' : 'More') + name, ' data-id="' + esc(row.bookingId) + '" aria-expanded="' + open + '"', 'textbtn') : '') +
      (open && opts.desk ? '<span class="fc-more">' + (now < at ? button('fc-move', 'Move', id + ' data-lead="' + esc(row.leadId) + '" data-school="' + esc(row.locationId) + '"') : '') +
        button('fc-ask', 'Cancel class', id + ' data-ask="cancel"') + button('fc-ask', 'Not real', id + ' data-ask="not-real"') + '</span>' : '') + '</div>' + askHtml(row.bookingId) + pickerHtml('b:' + row.bookingId);
  }

  /** An older class nobody marked is asked about before today's, on a row or while picking a class. */
  function firstHtml(first) {
    return '<div class="card fc-ask" role="group"><p tabindex="-1" data-fc-spot="first">' + esc(first.message) + '</p><div class="fc-acts">' + button('fc-first', 'Yes, they came', ' data-mark="here"', 'big primary') + button('fc-first', 'No', ' data-mark="absent"') + button('fc-first-no', 'Never mind', '', 'textbtn') + '</div></div>';
  }

  function askHtml(id) {
    if (state.first && state.first.row.id === id) return firstHtml(state.first);
    var a = state.ask;
    if (!a || a.id !== id) return '';
    var cancel = a.what === 'cancel';
    return '<div class="card fc-ask" role="group"><p tabindex="-1" data-fc-spot="ask">' + (cancel ? 'Cancel ' + esc(a.name) + '’s class on ' + esc(a.when) + '?' : 'Take ' + esc(a.name) + ' off the list? This is for a test or a made-up name. The family’s link stops working.') + '</p>' +
      '<div class="fc-acts">' + button('fc-sure', cancel ? 'Cancel the class' : 'Take off the list', '', 'big danger') + button('fc-ask-no', 'Keep it') + '</div></div>';
  }

  function noteHtml(id) { return state.note && state.note.id === id ? '<p class="info-error" role="alert">' + esc(state.note.text) + '</p>' : ''; }

  /** An email or phone typed online for a blank on an older lead. It is saved only when staff say it is theirs. */
  function typedHtml(row) {
    var t = row.typed;
    if (!t) return '';
    var what = [t.email, phone(t.phone)].filter(Boolean).join(' and ');
    var spot = 'typed-' + t.requestId + row.leadId;
    var attrs = ' data-id="' + esc(t.requestId) + '" data-lead="' + esc(row.leadId) + '" data-name="' + esc(row.first || row.name) + '"';
    var name = '<span class="sr-only"> for ' + esc(row.name) + '</span>';
    return '<div class="card fc-ask fc-typed" role="group"><p tabindex="-1" data-fc-spot="' + esc(spot) + '">Typed online' + (t.by ? ' by ' + esc(t.by) : '') + ': <strong>' + esc(what) + '</strong> It is not saved for ' + esc(row.first || row.name) + ' yet. Ask the family. Is it theirs?</p>' + noteHtml(spot) +
      '<div class="fc-acts">' + button('fc-theirs', 'Yes, save it' + name, attrs) + button('fc-not-theirs', 'No' + name, attrs) + '</div></div>';
  }

  function details(row) {
    return typedHtml(row) + (row.waiver ? '' : '<span class="badge">Waiver not signed</span>') +
      (row.flags || []).map(function (flag) { return '<span class="badge fc-flag">' + esc(flag) + '</span>'; }).join('') +
      (row.note ? '<span class="meta">Note: ' + esc(row.note) + '</span>' : '');
  }

  function rowHtml(row, ctx, full) {
    var desk = !!(state.data && state.data.canBook);
    return '<li class="fc-row"><span class="fc-time">' + esc(full ? row.when : clock(row.startsAt)) + '</span><div class="fc-body"><strong>' + esc(row.name + (row.age ? ', ' + row.age : '')) + '</strong>' +
      '<span class="meta">' + esc([row.program, ctx.scope === 'all' ? ctx.school(row.locationId).name : ''].filter(Boolean).join(' · ')) + '</span>' +
      (contact(row) ? '<span class="meta">' + contact(row) + '</span>' : '') + details(row) + noteHtml(row.bookingId) + marks(row, { desk: desk }) + '</div></li>';
  }

  /* ---- Today ---- */

  function todayHtml(ctx) {
    if (state.error) return '<div class="note" role="alert"><p>' + esc(state.error) + '</p>' + button('fc-retry', 'Try again') + '</div>';
    var d = state.data;
    if (!d || !(d.today.length || d.unmarked.length)) return '';
    return '<section class="card fc-card" aria-labelledby="fc-title"><div class="split"><h2 id="fc-title">First classes today</h2>' + (d.canBook ? button('fc-walkin', '+ Walk-in', '', 'textbtn') : '') + '</div>' +
      (d.today.length ? '<ul class="fc-list">' + d.today.map(function (row) { return rowHtml(row, ctx, false); }).join('') + '</ul>' : '<p class="quiet">None today.</p>') +
      (d.unmarked.length ? '<h3>Not marked yet</h3><ul class="fc-list">' + d.unmarked.map(function (row) { return rowHtml(row, ctx, true); }).join('') + '</ul>' : '') + '</section>';
  }

  function names(people) {
    var list = people.map(function (p) { return p.name; });
    return list.length > 1 ? list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1] : list[0];
  }
  var TELL = 'Call them or text them. Nobody has told them yet. Then press I told them.';
  var TOLD = ['back_on', 'promoted', 'school_moved'];
  function callText(t) { return t.call && t.calls ? 'Call ' + t.call + ' of ' + t.calls + '.' : ''; }
  function taskWords(t) {
    var p = t.people[0];
    var many = t.people.length > 1;
    var different = many && t.people.some(function (row) { return row.when !== p.when; });
    if (t.kind === 'new') return ['New first class booked: ' + (different ? t.people.map(function (row) { return row.name + ', ' + row.when; }).join('; ') : names(t.people) + ', ' + p.when), 'Call or text to confirm.'];
    if (t.kind === 'moved') return ['The family moved ' + p.name + ' to ' + p.when + '.', ''];
    // These three stay here until somebody presses "I told them". A text or an email sent from another page does not close them.
    if (t.kind === 'back_on') return ['The class is back on: ' + p.name + ', ' + p.when + '. They may think it is canceled.', 'Call them or text them. Then press I told them.'];
    if (t.kind === 'promoted') return ['A spot opened: ' + p.name + ' was on the waiting list and is now booked for ' + p.when + '.', TELL];
    if (t.kind === 'school_moved') return ['The class time changed: ' + p.name + ' is now booked for ' + p.when + '.', TELL];
    if (t.kind === 'enrolled') return ['Already enrolled: ' + p.name + ' still has a free class on ' + p.when + '.', 'If they do not need it, cancel it. Another family can have the spot.'];
    if (t.kind === 'came') return ['Call ' + p.name + ': came to a first class ' + p.when + ' and has not joined yet.', 'Ask how it went and help them join. ' + callText(t)];
    if (t.kind === 'missed') return ['Call back: ' + p.name + ' did not come ' + p.when + '.', callText(t)];
    if (t.kind === 'canceled') return ['Call back: ' + p.name + ' canceled ' + p.when + '.', ''];
    // This one closes by itself when the canceled class is emailed and texted from the Schedule and the message reaches
    // this family. While it is here, no message of ours has reached them.
    if (t.kind === 'school_canceled') return ['Call back: we canceled ' + p.name + '’s class on ' + p.when + '.', 'Nobody has told them yet.'];
    if (t.kind === 'ask') return ['Asked for a time: ' + names(t.people) + (p.age ? ', age ' + t.people.map(function (row) { return row.age; }).join(', ') : '') + '.', [t.askedFor || '', t.call > 1 ? callText(t) : ''].filter(Boolean).join(' ')];
    return ['Started but did not book: ' + names(t.people) + '.', 'The time they picked was taken.' + (t.call > 1 ? ' ' + callText(t) : '')];
  }

  function stopBody(el) { return el.getAttribute('data-stop') === '1' ? { stop: true } : {}; }
  /** "Done" brings the call back on its next day. "No more calls" ends them. */
  function doneButtons(t) {
    var act = t.requestId ? 'fc-done' : 'fc-called';
    return button(act, 'Done', ' data-id="' + esc(t.id) + '"') + (t.call ? button(act, 'No more calls', ' data-id="' + esc(t.id) + '" data-stop="1"', 'textbtn') : '');
  }

  function taskHtml(t, ctx) {
    var words = taskWords(t);
    var p = t.people[0];
    var acts = t.kind === 'new' ? button('fc-confirm', 'Confirmed', ' data-id="' + esc(t.id) + '"', 'big primary')
      : TOLD.indexOf(t.kind) >= 0 ? button('fc-confirm', 'I told them', ' data-id="' + esc(t.id) + '"', 'big primary')
      : t.kind === 'moved' ? button('fc-confirm', 'Got it', ' data-id="' + esc(t.id) + '"')
      : t.kind === 'enrolled' ? button('fc-ask', 'Cancel this class', ' data-id="' + esc(t.id) + '" data-at="' + esc(p.startsAt) + '" data-name="' + esc(p.first || p.name) + '" data-ask="cancel" data-task="1"') +
        button('fc-keep', 'They are still coming', ' data-id="' + esc(t.id) + '" data-name="' + esc(p.first || p.name) + '"')
      : t.kind === 'came' ? button('fc-enroll', 'Enroll now', ' data-id="' + esc(p.leadId) + '"', 'big primary') + doneButtons(t)
      : t.people.map(function (person) {
        return button('fc-book', t.requestId ? 'Book a class' + (t.people.length > 1 ? ' for ' + esc(person.first) : '') : 'Book a new time',
          ' data-key="t:' + esc(t.id + person.leadId) + '" data-lead="' + esc(person.leadId) + '" data-school="' + esc(t.locationId) + '" data-name="' + esc(person.first || person.name) + '"' + (t.requestId ? ' data-request="' + esc(t.requestId) + '"' : ''), 'big primary');
      }).join('') + doneButtons(t);
    return '<li class="fc-task"><strong>' + esc(words[0]) + '</strong>' + (words[1] ? '<span class="meta">' + esc(words[1]) + '</span>' : '') +
      '<span class="meta">' + [contact(p), p.texts ? 'Texts are OK' : '', ctx.scope === 'all' ? esc(ctx.school(t.locationId).name) : ''].filter(Boolean).join(' · ') + '</span>' +
      (p.note ? '<span class="meta">Note: ' + esc(p.note) + '</span>' : '') + (p.flags || []).map(function (flag) { return '<span class="badge fc-flag">' + esc(flag) + '</span>'; }).join('') + t.people.map(typedHtml).join('') + noteHtml(t.id) +
      '<div class="fc-acts">' + acts + '</div>' + (t.kind === 'enrolled' ? askHtml(t.id) : '') + t.people.map(function (person) { return pickerHtml('t:' + t.id + person.leadId); }).join('') + '</li>';
  }

  /** After "Not real": the other bookings that may be from the same person. */
  function othersHtml() {
    var o = state.others;
    if (!o) return '';
    return '<div class="card fc-ask" role="group" aria-labelledby="fc-others"><p id="fc-others" tabindex="-1" data-fc-spot="others">Are these made up too? The ticked ones came from the same visitor, phone or email. The others were booked within the same hour.</p>' + noteHtml('others') +
      '<ul class="fc-list">' + o.rows.map(function (row) {
        return '<li><label class="fc-other"><input type="checkbox" data-act="fc-other" data-id="' + esc(row.bookingId) + '"' + (o.picked[row.bookingId] ? ' checked' : '') + '> <span>' + esc(row.name + ', ' + row.when) + '</span></label></li>';
      }).join('') + '</ul><div class="fc-acts">' + button('fc-others', 'Take the ticked ones off', '', 'big danger') + button('fc-others-no', 'Leave them') + '</div></div>';
  }

  /** Rows for "What needs you", or '' when there is nothing. */
  function holdHtml(ctx) {
    if (!(state.data && state.data.canBook && state.data.followupsOn) || !ctx.scope || ctx.scope === 'all') return '';
    var holds = state.data.holds || [];
    var list = holds.length ? '<ul class="fc-list">' + holds.map(function (row) {
      return '<li class="fc-row"><div class="fc-body"><strong>' + esc(row.family_email) + '</strong><span class="meta">' + esc(row.location_id || '') + '</span></div></li>';
    }).join('') + '</ul>' : '<p class="quiet">No holds at this school.</p>';
    var owner = ctx.owner ? button('fc-hold-auto', 'Release automatic hold', '', 'textbtn') : '';
    return '<section class="card fc-card"><h2>GymDesk follow-up hold</h2>' +
      '<p class="meta">Hold a family that GymDesk is still following up. Attendance and program tags still record. CRM follow-up messages stay off for that email.</p>' +
      list +
      '<label>Family email<input id="fc-hold-email" type="email" maxlength="200" placeholder="family@example.test" value="' + esc(state.holdEmail) + '"></label>' +
      '<div class="fc-acts">' + button('fc-hold', 'Hold this family') + button('fc-hold-clear', 'Release hold', '', 'textbtn') + owner + '</div></section>';
  }

  function tasksHtml(ctx) {
    var tasks = (state.data && state.data.tasks) || [];
    var hold = holdHtml(ctx);
    var credits = (state.data && state.data.introFollowUps) || [];
    var creditHtml = credits.length ? '<ul class="fc-list fc-tasks" aria-label="Intro credits to confirm">' + credits.map(function (row) {
      return '<li class="fc-task"><strong>Confirm the intro credit for ' + esc(row.childName || 'this student') + '</strong><span class="meta">' + esc(row.reconcile ? 'Payment needs reconciliation' : 'Enrolled online') + (ctx.scope === 'all' ? ' · ' + esc(ctx.school(row.school).name) : '') + '</span></li>';
    }).join('') + '</ul>' : '';
    if (!tasks.length) return hold + othersHtml() + creditHtml;
    var shown = state.all ? tasks : tasks.slice(0, 5);
    return hold + othersHtml() + creditHtml + '<ul class="fc-list fc-tasks" tabindex="-1" data-fc-spot="tasks" aria-label="First class families to call">' + shown.map(function (t) { return taskHtml(t, ctx); }).join('') + '</ul>' +
      (tasks.length > 5 ? button('fc-all', state.all ? 'Show fewer' : 'Show all ' + tasks.length, '', 'textbtn') : '');
  }

  /* ---- picking a class ---- */

  function optionText(row) { return row.when + ' · ' + row.label + ' · ' + (row.full ? 'Full, ' + row.taken + ' of ' + row.spots : row.spots - row.taken + (row.spots - row.taken === 1 ? ' spot' : ' spots')); }
  /** Classes that fit the age first, the others under their own heading. */
  function optionsHtml(classes, picked, blank) {
    var line = function (row) { return '<option value="' + esc(row.id) + '"' + (row.id === picked ? ' selected' : '') + '>' + esc(optionText(row)) + '</option>'; };
    var fits = classes.filter(function (row) { return row.fits; });
    var others = classes.filter(function (row) { return !row.fits; });
    return '<option value="">' + esc(blank) + '</option>' + fits.map(line).join('') + (others.length ? '<optgroup label="Other ages">' + others.map(line).join('') + '</optgroup>' : '');
  }
  /** What to say about a class before booking it, so the second press is a decision. */
  function warning(row, name) {
    if (!row) return '';
    if (row.full) return 'This class is full, ' + row.taken + ' of ' + row.spots + '.';
    return row.fits ? '' : row.label + '. ' + (name || 'This student') + ' is a different age.';
  }

  function openPicker(ctx, want) {
    pick = Object.assign({ classes: null, error: '', classId: '', first: null }, want);
    state.focus = 'pick';
    var mine = pick;
    ctx.api('/v1/first-classes/open?locationId=' + encodeURIComponent(want.locationId) + '&leadId=' + encodeURIComponent(want.leadId)).then(function (res) {
      if (pick !== mine) return;
      if (res.ok && res.body && res.body.classes) pick.classes = res.body.classes;
      else pick.error = said(res, 'The classes did not load. Close this and try again.');
      state.focus = 'pick';
      draw(ctx);
    });
    draw(ctx);
  }

  function pickerHtml(key) {
    if (!pick || pick.key !== key) return '';
    var row = (pick.classes || []).filter(function (item) { return item.id === pick.classId; })[0];
    var warn = warning(row, pick.name);
    if (pick.first) return firstHtml(pick.first);
    return '<div class="card fc-pick"><label>' + (pick.mode === 'move' ? 'Move ' + esc(pick.name) + ' to' : 'First class for ' + esc(pick.name)) +
      (pick.classes ? '<select id="fc-class" data-fc="classId" data-fc-spot="pick">' + optionsHtml(pick.classes, pick.classId, 'Pick a class') + '</select>' : '<span class="meta" tabindex="-1" data-fc-spot="pick">' + (pick.error ? '' : 'Loading classes…') + '</span>') + '</label>' +
      (pick.classes && !pick.classes.length ? '<p>There are no first classes in the next 4 weeks. Add one in Schedule.</p>' : '') +
      (warn ? '<p class="fc-warn" role="status">' + esc(warn) + '</p>' : '') + (pick.error ? '<p class="info-error" role="alert">' + esc(pick.error) + '</p>' : '') +
      '<div class="fc-acts">' + button('fc-go', state.busy ? 'Saving…' : warn ? (pick.mode === 'move' ? 'Move anyway' : 'Book anyway') : pick.mode === 'move' ? 'Move' : 'Book', '', 'big primary') + button('fc-close', 'Never mind', '', 'textbtn') + '</div></div>';
  }

  function onInput(target, ctx) {
    if (target && target.id === 'fc-hold-email') { state.holdEmail = String(target.value || ''); return true; }
    if (state.others && target && target.getAttribute && target.getAttribute('data-act') === 'fc-other') { state.others.picked[target.getAttribute('data-id')] = target.checked; return true; }
    if (!pick || !target || !target.getAttribute || target.getAttribute('data-fc') !== 'classId') return false;
    if (pick.classId === target.value) return true;
    pick.classId = target.value;
    pick.error = '';
    state.focus = 'pick';
    draw(ctx);
    return true;
  }

  function toldText(told) {
    if (!told) return '';
    return told.email && told.text ? ' The family got an email and a text.' : told.email ? ' The family got an email.' : told.text ? ' The family got a text.' : '';
  }

  /* ---- doing ---- */

  function post(ctx, path, body, done, spot) {
    if (state.busy) return true;
    state.busy = path;
    state.note = null;
    state.focus = '';
    draw(ctx);
    ctx.api('/v1/first-classes/' + path, { method: 'POST', body: body || {} }).then(function (res) {
      state.busy = '';
      var good = res.ok && res.body && res.body.ok;
      if (good) done(res.body);
      else if (!(spot && spot.failed && spot.failed(res))) {
        state.note = { id: spot && spot.id, text: said(res, 'That did not save. Try again.') };
        if (!spot || !spot.id) ctx.toast('bad', state.note.text);
      }
      // A list that was out of date is why most of these fail, so it is read again either way.
      if (spot && spot.focus) state.focus = spot.focus;
      if (ctx.changed) ctx.changed();
      load(ctx);
      draw(ctx);
    });
    return true;
  }

  function go(ctx) {
    var row = (pick.classes || []).filter(function (item) { return item.id === pick.classId; })[0];
    if (!row) { pick.error = 'Pick a class.'; state.focus = 'pick'; draw(ctx); return true; }
    var mine = pick;
    var move = pick.mode === 'move';
    var body = { classId: row.id, overFull: row.full, anyAge: !row.fits };
    if (!move) { body.leadId = pick.leadId; if (pick.requestId) body.requestId = pick.requestId; }
    pick.error = '';
    return post(ctx, move ? encodeURIComponent(pick.bookingId) + '/move' : 'book', body, function (saved) {
      pick = null;
      ctx.toast('ok', mine.name + ' is booked for ' + (saved.when || row.when) + '.' + toldText(saved.told));
    }, {
      focus: move ? mine.bookingId : 'tasks',
      failed: function (res) {
        var error = (res.body && res.body.error) || {};
        if (error.code === 'mark_first' && res.body.mark) { mine.first = Object.assign({ message: error.message }, res.body.mark); state.focus = 'first'; return true; }
        mine.error = said(res, 'That did not save. Try again.');
        state.focus = 'pick';
        // Somebody took a spot meanwhile. Show the counts as they are now.
        if (error.code === 'full' && row) { row.full = true; row.taken = Math.max(row.taken, row.spots); mine.error = ''; }
        return true;
      },
    });
  }

  function mark(ctx, how, row) {
    state.first = null;
    return post(ctx, encodeURIComponent(row.id) + '/' + how, { startsAt: row.at }, function (saved) {
      ctx.toast('ok', how === 'undo' ? 'Undone. ' + row.name + ' is not marked.' : saved.mark === 'here' ? row.name + ' is marked here.' : row.name + ' did not come. They are on the call list.');
    }, {
      id: row.id, focus: row.id,
      failed: function (res) {
        var error = (res.body && res.body.error) || {};
        if (error.code !== 'mark_first' || !res.body.mark) return false;
        state.first = Object.assign({ message: error.message, row: row }, res.body.mark);
        state.ask = null;
        this.focus = 'first';
        return true;
      },
    });
  }

  /** ctx: { ui, api, render, toast, scope, school, enroll(leadId), book(here), changed() }. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('fc-') !== 0) return false;
    var id = el.getAttribute('data-id') || '';
    var at = el.getAttribute('data-at') || '';
    var name = el.getAttribute('data-name') || '';
    if (act === 'fc-retry') { state.error = ''; load(ctx); draw(ctx); return true; }
    if (act === 'fc-all') { state.all = !state.all; draw(ctx); return true; }
    if (act === 'fc-more') { state.more = state.more === id ? '' : id; state.ask = null; state.focus = id; draw(ctx); return true; }
    if (act === 'fc-walkin' || act === 'fc-new') { ctx.book(act === 'fc-walkin'); return true; }
    if (act === 'fc-enroll') { ctx.enroll(id); return true; }
    if (act === 'fc-here' || act === 'fc-absent' || act === 'fc-undo') return mark(ctx, act.slice(3), { id: id, at: at, name: name });
    if (act === 'fc-ask') { state.ask = { id: id, what: el.getAttribute('data-ask'), name: name, when: words(at), task: el.getAttribute('data-task') === '1' }; pick = null; state.focus = 'ask'; draw(ctx); return true; }
    if (act === 'fc-ask-no') { state.focus = state.ask ? state.ask.id : ''; state.ask = null; draw(ctx); return true; }
    if (act === 'fc-sure' && state.ask) {
      var asked = state.ask;
      var spot = { id: asked.id, focus: asked.task ? 'tasks' : '' };
      return post(ctx, encodeURIComponent(asked.id) + '/' + asked.what, {}, function (saved) {
        state.ask = null;
        state.more = '';
        if (saved.others && saved.others.length) {
          state.others = { id: asked.id, rows: saved.others, picked: {} };
          // The ones from the same visitor, phone, or email are ticked. The rest only came in around the same time.
          saved.others.forEach(function (row) { state.others.picked[row.bookingId] = !!row.same; });
          spot.focus = 'others';
        }
        ctx.toast('ok', asked.what === 'cancel' ? asked.name + '’s class is canceled.' + toldText(saved.told) : asked.name + ' is off the list.');
      }, spot);
    }
    if (act === 'fc-others-no') { state.others = null; draw(ctx); return true; }
    if (act === 'fc-other') return true; // the box is read as it changes
    if (act === 'fc-others' && state.others) {
      var also = state.others.rows.map(function (row) { return row.bookingId; }).filter(function (one) { return state.others.picked[one]; });
      if (!also.length) { state.others = null; draw(ctx); return true; }
      return post(ctx, encodeURIComponent(also[0]) + '/not-real', { also: also.slice(1) }, function (saved) {
        state.others = null;
        ctx.toast('ok', saved.removed + (saved.removed === 1 ? ' booking is' : ' bookings are') + ' off the list.');
      }, { id: 'others', focus: 'tasks' });
    }
    if (act === 'fc-confirm' || act === 'fc-called') return post(ctx, encodeURIComponent(id) + '/' + act.slice(3), stopBody(el), function () { ctx.toast('ok', stopBody(el).stop ? 'No more calls for this family.' : 'Done.'); }, { id: id, focus: 'tasks' });
    if (act === 'fc-keep') return post(ctx, encodeURIComponent(id) + '/called', { stop: true }, function () { ctx.toast('ok', name + ' keeps the class.'); }, { id: id, focus: 'tasks' });
    if (act === 'fc-theirs' || act === 'fc-not-theirs') {
      var yes = act === 'fc-theirs';
      var lead = el.getAttribute('data-lead') || '';
      return post(ctx, 'requests/' + encodeURIComponent(id) + '/contact', { leadId: lead, theirs: yes }, function (saved) {
        ctx.toast('ok', saved.saved ? 'Saved for ' + name + '.' : yes ? 'Somebody already answered this.' : 'Not saved. Nothing more is sent to it.');
      }, { id: 'typed-' + id + lead, focus: 'typed-' + id + lead });
    }
    if (act === 'fc-done') return post(ctx, 'requests/' + encodeURIComponent(id) + '/done', stopBody(el), function () { ctx.toast('ok', stopBody(el).stop ? 'No more calls for this family.' : 'Done.'); }, { id: id, focus: 'tasks' });
    if (act === 'fc-book' || act === 'fc-move') {
      state.ask = null;
      openPicker(ctx, {
        key: el.getAttribute('data-key') || 'b:' + id, mode: act === 'fc-move' ? 'move' : 'book', leadId: el.getAttribute('data-lead'), bookingId: id, locationId: el.getAttribute('data-school'),
        requestId: el.getAttribute('data-request') || '', name: name,
      });
      return true;
    }
    if (act === 'fc-hold' || act === 'fc-hold-clear' || act === 'fc-hold-auto') {
      var email = String(state.holdEmail || (root.document.getElementById('fc-hold-email') || {}).value || '').trim();
      if (!email) { ctx.toast('bad', 'Type the family email.'); return true; }
      state.holdEmail = email;
      state.busy = act;
      draw(ctx);
      var body = { locationId: ctx.scope, email: email, clear: act === 'fc-hold-clear', releaseAutomatic: act === 'fc-hold-auto' };
      return ctx.api('/v1/first-classes/holds', { method: 'POST', body: body }).then(function (res) {
        state.busy = '';
        if (!res.ok) { ctx.toast('bad', said(res, 'The hold did not save.')); draw(ctx); return; }
        if (act === 'fc-hold-clear' && !(res.body && res.body.cleared)) ctx.toast('bad', 'No hold was released.');
        else ctx.toast('ok', act === 'fc-hold-clear' ? 'Hold released.' : act === 'fc-hold-auto' ? 'Automatic hold released. Old messages stay stopped.' : 'This family stays with GymDesk follow-ups.');
        if (act !== 'fc-hold-clear' || (res.body && res.body.cleared)) state.holdEmail = '';
        load(ctx);
      });
    }
    if (act === 'fc-close') { pick = null; draw(ctx); return true; }
    if (act === 'fc-go' && pick) return go(ctx);
    if (act === 'fc-first-no') { state.focus = state.first ? state.first.row.id : 'pick'; state.first = null; if (pick) pick = null; draw(ctx); return true; }
    if (act === 'fc-first' && state.first) {
      var first = state.first;
      // Then the press they made in the first place. Its own toast says how it went.
      return post(ctx, encodeURIComponent(first.bookingId) + '/' + el.getAttribute('data-mark'), { startsAt: first.startsAt }, function () { mark(ctx, 'here', first.row); }, { id: first.row.id, focus: first.row.id });
    }
    if (act === 'fc-first' && pick && pick.first) {
      var mine = pick;
      return post(ctx, encodeURIComponent(mine.first.bookingId) + '/' + el.getAttribute('data-mark'), { startsAt: mine.first.startsAt }, function () { mine.first = null; ctx.toast('ok', 'Marked. Now book the new class.'); }, { id: '', focus: 'pick' });
    }
    return true;
  }
  function words(iso) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(iso)) + ' at ' + clock(iso);
  }

  /* ---- on other screens ---- */

  /** One line on a class list. `row` is a roster row that carries a mark. */
  function rosterHtml(row, locationId, desk) {
    var name = [row.firstName, row.lastName].filter(Boolean).join(' ') || 'Student';
    var line = { bookingId: row.id, leadId: row.leadId, locationId: locationId, name: name, first: row.firstName, startsAt: row.startsAt, mark: row.mark, enrolled: row.enrolled };
    return '<div class="ci-row fc-roster"><span class="ci-who"><strong>' + esc(name + (row.age ? ', ' + row.age : '')) + '</strong> <span class="badge">First class</span></span>' + (details(row) ? '<div class="fc-notes">' + details(row) + '</div>' : '') + noteHtml(row.id) + (row.canceled || row.status === 'waitlist' ? '' : marks(line, { desk: desk })) + '</div>';
  }

  /** What a lead on the pipeline shows and can do, for an LVLUP school. */
  function leadHtml(lead, desk) {
    var b = lead.firstClass;
    var key = 'l:' + lead.id;
    var row = b && { bookingId: b.bookingId, leadId: lead.id, locationId: lead.locationId, name: lead.name, first: lead.name.split(' ')[0], startsAt: b.startsAt, mark: b.mark, enrolled: false };
    var coming = b && !b.mark;
    return (b ? '<span class="meta fc-lead-when">First class ' + esc(b.when) + '</span>' + noteHtml(b.bookingId) + marks(row, { desk: desk, flat: true }) : '') +
      (!coming && desk ? '<div class="fc-acts">' + button('fc-book', b && b.mark === 'here' ? 'Book another class' : b ? 'Book a new time' : 'Book a first class', ' data-key="' + esc(key) + '" data-lead="' + esc(lead.id) + '" data-school="' + esc(lead.locationId) + '" data-name="' + esc(lead.name.split(' ')[0]) + '"') + '</div>' + pickerHtml(key) : '');
  }

  root.CrmFirstClass = {
    here: here, refocus: refocus, load: load, poll: poll, todayHtml: todayHtml, tasksHtml: tasksHtml, handle: handle, onInput: onInput, rosterHtml: rosterHtml, leadHtml: leadHtml, optionsHtml: optionsHtml, warning: warning, toldText: toldText, phone: phone,
    canBook: function () { return !!(state.data && state.data.canBook); },
    state: state,
  };
})(typeof window !== 'undefined' ? window : globalThis);
