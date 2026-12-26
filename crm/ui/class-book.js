/* Booking a student into a class from their profile. The server decides; the screen says
 * "Booked" only after it answers, and asks for a reason only when the server wants one. */
(function (root) {
  var DAYS = 7;

  function state(ui, id) {
    if (!ui.classBook || ui.classBook.id !== id) ui.classBook = { id: id, session: '', reason: '', limit: '', needs: {}, busy: false, error: '', fix: '', done: '' };
    return ui.classBook;
  }

  /** Classes at this school this week that fit the student's age. An unknown age shows them all. */
  function open(ctx, who, age) {
    return (ctx.sessions || []).filter(function (row) {
      if (row.locationId !== who.school || row.status !== 'scheduled') return false;
      if (row.date < ctx.today || row.date > ctx.rules.addDays(ctx.today, DAYS)) return false;
      if (age != null && ((row.ageMin != null && age < row.ageMin) || (row.ageMax != null && age > row.ageMax))) return false;
      return row.date > ctx.today || row.time >= ctx.now;
    }).sort(function (a, b) { return (a.date + a.time + a.title).localeCompare(b.date + b.time + b.title); });
  }

  function label(ctx, row) { return ctx.rules.prettyTime(row.time) + ' ' + row.title; }

  function html(ctx, who, age) {
    var esc = ctx.esc;
    var st = state(ctx.ui, who.id);
    var head = '<h2>Book a class</h2>';
    if (ctx.error) return head + '<div class="note" role="alert"><p>' + esc(ctx.error) + '</p><button type="button" class="big" data-act="retry-sessions">Try again</button></div>';
    if (!ctx.sessions) return head + '<p class="quiet">Loading classes…</p>';
    var rows = open(ctx, who, age);
    if (!rows.length) return head + '<p class="quiet">No classes left for this student at this school in the next ' + DAYS + ' days.</p>';
    var days = {};
    rows.forEach(function (row) { (days[row.date] = days[row.date] || []).push(row); });
    var options = Object.keys(days).map(function (date) {
      return '<optgroup label="' + esc(ctx.rules.prettyDate(date)) + '">' + days[date].map(function (row) {
        var full = row.capacity && row.booked >= row.capacity;
        return '<option value="' + esc(row.id) + '"' + (st.session === row.id ? ' selected' : '') + '>' + esc(label(ctx, row) + (full ? ' (full, waitlist)' : '')) + '</option>';
      }).join('') + '</optgroup>';
    }).join('');
    return head + '<div class="card class-book"><label>Class<select id="cb-session" data-cb="session"><option value="">Choose a class</option>' + options + '</select></label>' +
      (st.needs.reason ? '<label>Reason for booking anyway<textarea id="cb-reason" data-cb="reason" rows="2" maxlength="500">' + esc(st.reason) + '</textarea></label>' : '') +
      (st.needs.limit ? '<label>Reason for the extra class<textarea id="cb-limit" data-cb="limit" rows="2" maxlength="200">' + esc(st.limit) + '</textarea></label>' : '') +
      (st.error ? '<p class="info-error" role="alert">' + esc(st.error) + '</p>' : '') +
      (st.done ? '<p class="ci-in" role="status">' + esc(st.done) + '</p>' : '') +
      (st.fix === 'card' && ctx.mayAddCard !== false ? '<button type="button" class="big" data-act="pm-add" data-id="' + esc(who.id) + '">Add a card</button>' : '') +
      '<button type="button" class="big primary" data-act="cb-book" data-id="' + esc(who.id) + '"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Booking…' : st.needs.hold || st.needs.reason || st.needs.limit ? 'Book anyway' : 'Book') + '</button></div>';
  }

  function onInput(target, ui) {
    var key = target && target.getAttribute ? target.getAttribute('data-cb') : '';
    var st = ui.classBook;
    if (!key || !st) return false;
    if (key === 'session' && st.session !== target.value) { st.needs = {}; st.fix = ''; st.error = ''; st.done = ''; st.reason = ''; st.limit = ''; }
    st[key] = target.value;
    return true;
  }

  /** The server names one problem at a time, so what was already accepted for this class is kept. */
  function refused(st, res) {
    var error = (res.body && res.body.error) || {};
    st.fix = '';
    if (res.offline) { st.error = 'The CRM did not answer. Check the class list before you try again.'; return; }
    if (error.code === 'override_reason_required') {
      st.needs.reason = true;
      // Where this login has no payments, the server's own words say nothing about them.
      st.error = /needs a look/.test(error.message || '') ? error.message : 'This family has a past-due balance or no card on file. Write a reason to book anyway.';
      return;
    }
    // The message says what the membership gives. Staff can still book this one class.
    if (error.code === 'class_access_reason') { st.needs.limit = true; st.error = error.message; return; }
    if (error.code === 'membership_frozen') { st.needs.hold = true; st.error = 'This membership is on hold. Nothing was booked.'; return; }
    if (error.code === 'no_payment_method') st.fix = 'card';
    st.error = (error.message || 'That did not save.') + ' Nothing was booked.';
  }

  /** ctx: { ui, api, render, sessions, today, now, rules, changed }. */
  function handle(act, el, ctx) {
    if (act !== 'cb-book') return false;
    var st = state(ctx.ui, el.getAttribute('data-id') || '');
    ['session', 'reason', 'limit'].forEach(function (key) {
      var node = root.document.getElementById('cb-' + key);
      if (node) st[key] = node.value;
    });
    function draw() { ctx.ui.holdScroll = true; ctx.render(); }
    if (st.busy) return true;
    st.done = '';
    if (!st.session) { st.error = 'Choose a class first.'; draw(); return true; }
    if (st.needs.reason && st.reason.trim().length < 8) { st.error = 'Write a reason, at least a few words.'; draw(); return true; }
    if (st.needs.limit && st.limit.trim().length < 3) { st.error = 'Write a short reason for the extra class.'; draw(); return true; }
    var row = (ctx.sessions || []).filter(function (item) { return item.id === st.session; })[0];
    var body = { memberId: st.id };
    if (st.needs.reason) body.overrideReason = st.reason.trim();
    if (st.needs.limit) body.accessReason = st.limit.trim();
    if (st.needs.hold) body.checkinOverride = true;
    st.busy = true; st.error = '';
    draw();
    ctx.api('/v1/sessions/' + encodeURIComponent(st.session) + '/bookings', { method: 'POST', body: body }).then(function (res) {
      st.busy = false;
      var saved = res.ok && res.body && res.body.bookings && res.body.bookings[0];
      if (!saved) { refused(st, res); draw(); return; }
      var when = row ? label(ctx, row) + ' on ' + ctx.rules.prettyDate(row.date) : 'that class';
      st.done = saved.status === 'waitlist' ? 'The class is full. On the waitlist for ' + when + '.' : 'Booked: ' + when + '.';
      st.session = ''; st.reason = ''; st.limit = ''; st.needs = {}; st.fix = '';
      draw();
      ctx.changed(st.id);
    });
    return true;
  }

  root.CrmClassBook = { html: html, onInput: onInput, handle: handle };
})(typeof window !== 'undefined' ? window : globalThis);
