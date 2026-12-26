/* Settings, Free classes: the switch for one school, what is left to do before turning it on,
 * the messages with their exact words, and bringing in the bookings GymDesk already has.
 * Only the owner changes anything. The server checks that again. */
(function (root) {
  var schools = {};

  function state(id) {
    if (!schools[id]) schools[id] = { status: '', error: '', body: null, step: '', picks: {}, noEmail: false, open: {}, busy: false, problem: '', bookings: '', leads: '', plan: null };
    return schools[id];
  }
  function said(res, fallback) { return res.offline ? 'The CRM did not answer. ' + fallback : (res.body && res.body.error && res.body.error.message) || fallback; }
  function many(n, one, more) { return n + ' ' + (n === 1 ? one : more || one + 's'); }

  function draw(ctx, spot) {
    if (ctx.ui.tab !== 'people' || ctx.ui.peopleView !== 'settings') return;
    var doc = root.document;
    var focused = doc.activeElement && doc.activeElement.id;
    ctx.ui.holdScroll = true;
    ctx.render();
    var node = doc.getElementById(spot || (focused && focused.indexOf('set-fcs') === 0 ? focused : ''));
    if (node) { node.focus({ preventScroll: true }); if (spot) node.scrollIntoView({ block: 'nearest' }); }
  }

  function load(ctx, id) {
    var st = state(id);
    st.status = 'loading';
    ctx.api('/v1/first-classes/settings/' + id).then(function (res) {
      if (res.ok && res.body && res.body.messages) { st.body = res.body; st.status = 'ready'; st.error = ''; }
      else { st.status = 'error'; st.error = said(res, 'Free classes did not load.'); }
      draw(ctx);
    });
  }

  function button(st, act, label, cls, attrs) {
    return '<button type="button" class="big' + (cls ? ' ' + cls : '') + '" data-act="' + act + '"' + (attrs || '') + (st.busy ? ' disabled' : '') + '>' + label + '</button>';
  }

  /** Why a message that is on would still not reach anybody, or ''. */
  function holdBack(item, sending) {
    if (!item.approved) return 'These words are not approved yet, so this message does not go out.';
    if (sending.test) return ''; // said once above the list
    var email = !/_text$/.test(item.key);
    var text = !/_email$/.test(item.key);
    if ((!email || !sending.email) && (!text || !sending.text)) return 'Messages are not going out yet. This will start when sending is turned on.';
    if (item.timed && !sending.scheduled) return 'Timed messages are off for the whole CRM. This will start when they are turned on.';
    if (item.followUp && !sending.followUps) return 'Follow-up messages are off for the whole CRM. This will start when they are turned on.';
    if (email && text && !sending.text) return 'Texts are not going out yet, so families get the email only.';
    if (email && text && !sending.email) return 'Emails are not going out yet, so families get the text only.';
    return '';
  }

  /** Who still gets nothing when the confirmation email is on. The desk calls each new booking anyway. */
  function gapNote(st) {
    var mail = st.body.messages.filter(function (item) { return item.key === 'confirm_email'; })[0];
    var gaps = mail.samples.filter(function (sample) { return !sample.approved; }).map(function (sample) { return sample.about; });
    return gaps.length && mail.approved ? '<p class="set-help">The confirmation email is approved for one child. These bookings get no email yet: ' + gaps.join(', ') + '. They are on the call list on Today like every new booking.</p>' : '';
  }

  function testNote(st) { return st.body.sending.test ? '<p class="set-note">The CRM is in test mode, so none of these go to families yet.</p>' : ''; }

  function messageHtml(ctx, st, item, on, act) {
    var esc = ctx.esc;
    var held = holdBack(item, st.body.sending);
    var id = 'set-fcs-' + act + '-' + item.key;
    return '<li class="set-event"><label class="set-switch" for="' + id + '"><span>' + esc(item.name) + (item.key === 'confirm_email' ? ' <span class="badge">Recommended</span>' : '') + '<span class="set-help">' + esc(item.when) + '</span></span>' +
      '<input type="checkbox" role="switch" id="' + id + '" data-act="fcs-' + act + '" data-key="' + esc(item.key) + '"' + (on ? ' checked' : '') + (st.busy || !st.body.canChange || (!item.approved && !on) ? ' disabled' : '') + '></label>' +
      (held ? '<span class="set-note">' + esc(held) + '</span>' : '') +
      '<details class="fcs-words"' + (st.open[item.key] ? ' open' : '') + '><summary data-act="fcs-words" data-key="' + esc(item.key) + '">Read the words</summary>' + item.samples.map(function (sample) {
        return '<h4>' + esc(sample.about) + (item.approved && !sample.approved ? ' <span class="badge">Not approved, does not go out</span>' : '') + '</h4>' + (sample.subject ? '<p><strong>Subject: ' + esc(sample.subject) + '</strong></p>' : '') + '<p class="fcs-text">' + esc(sample.text) + '</p>';
      }).join('') + '</details></li>';
  }

  /* ---- what is left to do ---- */

  function checks(st) {
    var c = st.body.checks;
    var can = st.body.canChange;
    var rows = [
      { ok: c.spots > 0, stop: true, text: c.spots > 0 ? many(c.kinds.length, 'kind') + ' of first class marked, ' + many(c.spots, 'open spot') + ' in the next 4 weeks.' : 'No first class has an open spot in the next 4 weeks. Add the first classes in Schedule.', more: c.kinds.join('; '), go: c.spots > 0 ? '' : schedule() },
    ];
    var mail = st.body.messages.filter(function (item) { return item.key === 'confirm_email'; })[0];
    var goes = st.body.sending.email && !st.body.sending.test;
    var picked = st.step === 'on' ? st.picks.confirm_email === true : mail.on;
    rows.push({ ok: picked && goes, confirm: true, text: !goes ? 'The CRM is not sending emails right now, so families get no confirmation.' : picked ? 'The confirmation email is on.' : 'The confirmation email is off. ' + (st.body.on ? 'Families get nothing in writing.' : 'You pick it when you turn booking on.') });
    if (c.unread.length) {
      rows.push({ ok: false, text: (c.unread.length === 1 ? 'One class name sounds like a first class but is not marked, so families will not see it.' : c.unread.length + ' class names sound like first classes but are not marked, so families will not see them.'), more: c.unread.map(function (row) { return '“' + row.title + '” (' + many(row.classes, 'class', 'classes') + ')'; }).join(', '), go: schedule() });
    }
    rows.push({ ok: !!c.gymdeskChecked, text: c.gymdeskChecked ? 'GymDesk bookings brought in ' + day(c.gymdeskChecked.at) + '.' : 'Bring in the first classes already booked in GymDesk.', go: button(st, 'fcs-step', c.gymdeskChecked ? 'Bring in again' : 'Bring them in', '', ' data-step="gymdesk"') });
    rows.push({ ok: c.waiver, text: c.waiver ? 'The waiver is ready to sign online.' : 'The waiver is still sample wording, so families sign at the desk.', go: c.waiver ? '' : '<a class="big set-go" href="#waivers">Open waivers</a>' });
    rows.push({ ok: c.links, stop: true, text: c.links ? 'Private links to change or cancel a class work.' : 'Private links are not set up. Whoever runs the CRM has to do this first.' });
    rows.push({ ok: !!c.gymdeskClosed, text: c.gymdeskClosed ? 'First class booking is closed in GymDesk.' : 'Close first class booking in GymDesk, so nobody books in two places.', go: can ? button(st, 'fcs-closed', c.gymdeskClosed ? 'Not closed yet' : 'I closed it', '', ' data-on="' + (c.gymdeskClosed ? '' : '1') + '"') : '' });
    return rows;
  }
  function schedule() { return '<button type="button" class="big" data-act="tab" data-tab="schedule">Open Schedule</button>'; }
  function day(iso) { return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Chicago' }); }

  function checksHtml(ctx, st) {
    return '<div class="card set-card"><h3>' + (st.body.on ? 'What is done' : 'Before you turn it on') + '</h3><ul class="set-list fcs-checks">' + checks(st).map(function (row) {
      return '<li><span><span class="badge' + (row.ok ? ' ok' : row.stop ? ' bad' : '') + '">' + (row.ok ? 'Done' : row.stop ? 'Needed' : 'To do') + '</span> ' + ctx.esc(row.text) + (row.more ? '<span class="set-help">' + ctx.esc(row.more) + '</span>' : '') + '</span>' + (row.go || '') + '</li>';
    }).join('') + '</ul></div>';
  }

  /* ---- the steps ---- */

  function problemHtml(ctx, st) { return st.problem ? '<p class="set-problem" role="alert">' + ctx.esc(st.problem) + '</p>' : ''; }

  function onStep(ctx, st) {
    var mailRow = checks(st).filter(function (row) { return row.confirm; })[0];
    var left = checks(st).filter(function (row) { return !row.ok && !row.confirm; });
    var stopped = left.some(function (row) { return row.stop; });
    return '<div class="card set-card"><h3 id="set-fcs-step" tabindex="-1">Which messages should families get?</h3>' +
      '<p>Every message is off until you pick it. We recommend the booking confirmation. You can change these later.</p>' + testNote(st) + gapNote(st) + '<ul class="set-list">' +
      st.body.messages.map(function (item) { return messageHtml(ctx, st, item, st.picks[item.key] === true, 'pick'); }).join('') + '</ul>' +
      (left.length ? '<h3>Not done yet</h3><ul>' + left.map(function (row) { return '<li>' + ctx.esc(row.text) + '</li>'; }).join('') + '</ul>' + (stopped ? '' : '<p>You can turn it on anyway.</p>') : '') +
      (mailRow.ok ? '' : '<p class="set-note" role="status">' + ctx.esc(mailRow.text.replace(' You pick it when you turn booking on.', ' Families would get nothing in writing.')) + '</p><label class="checkline" for="set-fcs-noemail"><input type="checkbox" id="set-fcs-noemail" data-act="fcs-noemail"' + (st.noEmail ? ' checked' : '') + (st.busy ? ' disabled' : '') + '> Turn on booking without a confirmation email</label>') + problemHtml(ctx, st) +
      '<div class="set-bar">' + button(st, 'fcs-step', 'Not yet', '', ' data-step=""') + (stopped ? '' : button(st, 'fcs-on', st.busy ? 'Saving…' : left.length ? 'Turn on booking anyway' : 'Turn on booking', 'primary')) + '</div></div>';
  }

  function offStep(ctx, st) {
    var rows = st.body.bookedHere;
    return '<div class="card set-card"><h3 id="set-fcs-step" tabindex="-1">Turn off booking?</h3><p>New families will book in GymDesk again.' +
      (rows.length ? ' ' + (rows.length === 1 ? 'One student booked here keeps their class. Add them' : rows.length + ' students booked here keep their classes. Add them') + ' in GymDesk so the spots match. Their private links keep working.' : '') + '</p>' +
      (rows.length ? '<ul class="set-list">' + rows.map(function (row) { return '<li class="set-event"><span><strong>' + ctx.esc(row.name) + '</strong><span class="set-help">' + ctx.esc([row.parent, row.when].filter(Boolean).join(' · ')) + '</span></span></li>'; }).join('') + '</ul>' : '') + problemHtml(ctx, st) +
      '<div class="set-bar">' + button(st, 'fcs-off', st.busy ? 'Saving…' : 'Turn off booking', 'danger') + button(st, 'fcs-step', 'Keep it on', '', ' data-step=""') + '</div></div>';
  }

  var WORDS = { add: 'Add', cancel: 'Cancel here too', here: 'Already here', no_class: 'No class fits. Goes on the call list', asked: 'On the call list', no_name: 'No name', waiting: 'On the waitlist, left out', canceled_here: 'Canceled here', was_member: 'Was a member. Book by hand if this is a first class' };
  var CLOSED = { closed: ' · The lead is closed here. Saving opens it again', not_real: ' · Taken off here as not real. Check before saving' };

  function gymdeskStep(ctx, st) {
    var esc = ctx.esc;
    var p = st.plan;
    var box = function (key, label, help) {
      return '<label class="fcs-paste" for="set-fcs-' + key + '">' + label + '<span class="set-help">' + help + '</span></label><textarea id="set-fcs-' + key + '" data-act="fcs-text" data-key="' + key + '" rows="4" spellcheck="false">' + esc(st[key]) + '</textarea>' +
        '<label class="fcs-file">Or choose the file <input type="file" id="set-fcs-' + key + '-file" data-act="fcs-file" data-key="' + key + '" accept=".csv,.tsv,.txt,text/csv"></label>';
    };
    var out = '';
    if (p) {
      var ig = p.ignored;
      var left = [ig.members ? many(ig.members, 'member booking') : '', ig.otherClasses ? many(ig.otherClasses, 'booking') + ' in other classes' : '', ig.otherSchool ? ig.otherSchool + ' at another school' : '', ig.past ? ig.past + ' already started or over' : '', ig.canceled ? ig.canceled + ' canceled' : ''].filter(Boolean);
      out = '<div class="card set-card"><h3 id="set-fcs-plan" tabindex="-1">' + esc(many(p.add, 'first class', 'first classes') + ' to add, ' + p.here + ' already here' + (p.cancel ? ', ' + p.cancel + ' to cancel' : '') + (p.noClass ? ', ' + p.noClass + ' to call' : '') + (p.wasMember ? ', ' + p.wasMember + ' to decide' : '') + (p.canceledHere ? ', ' + p.canceledHere + ' canceled here' : '') + (p.noPhone ? ', ' + p.noPhone + ' with no phone' : '')) + '</h3>' +
        (left.length ? '<p class="set-help">Left out: ' + esc(left.join(', ')) + '.</p>' : '') + (p.unreadable ? '<p class="set-note">' + many(p.unreadable, 'line') + ' could not be read.</p>' : '') +
        '<ul class="set-list">' + p.rows.map(function (row) {
          return '<li class="set-event"><span><strong>' + esc(row.name || 'No name') + '</strong> <span class="badge' + (row.action === 'add' || row.action === 'here' ? ' ok' : '') + '">' + esc(WORDS[row.action] || row.action) + '</span><span class="set-help">' +
            esc([row.what, row.oldWhen ? 'now ' + row.when + ', booked in GymDesk for ' + row.oldWhen + '. Call them' : row.when, row.age ? 'age ' + row.age : '', row.parent, row.phone ? root.CrmFirstClass.phone(row.phone) : (row.action === 'add' ? 'no phone' : ''), row.email].filter(Boolean).join(' · ')) + (row.overFull ? ' · This class is over full in GymDesk' : '') + (CLOSED[row.closed] || '') + '</span></span></li>';
        }).join('') + '</ul></div>';
    }
    var work = p ? [p.add ? 'Add ' + p.add : '', p.noClass ? 'put ' + p.noClass + ' on the call list' : '', p.cancel ? 'cancel ' + p.cancel : ''].filter(Boolean).join(', ') : '';
    return '<div class="card set-card"><h3 id="set-fcs-step" tabindex="-1">Bring in GymDesk bookings</h3><p>Export the bookings from GymDesk, then paste them here or choose the file. Only first classes at this school that have not happened yet are added. Doing it twice adds nobody twice. No message is sent. If GymDesk still has an old class time, the student goes on the first class that fits that day and the desk is asked to call.</p>' +
      box('bookings', 'Bookings', 'The bookings export, with its first line.') + box('leads', 'Leads (optional)', 'The leads export. It adds phone numbers and emails.') + problemHtml(ctx, st) +
      '<div class="set-bar">' + button(st, 'fcs-step', 'Close', '', ' data-step=""') + button(st, 'fcs-preview', st.busy === 'preview' ? 'Checking…' : 'Check the list', p ? '' : 'primary') + '</div></div>' + out +
      (p ? '<div class="set-bar">' + button(st, 'fcs-save', st.busy === 'save' ? 'Saving…' : work ? work.charAt(0).toUpperCase() + work.slice(1) : 'Nothing to add. Mark as done', 'primary') + '</div>' : '');
  }

  /* ---- the page ---- */

  function html(ctx, id) {
    var esc = ctx.esc;
    if (!root.CrmFirstClass || !root.CrmFirstClass.here(id)) return '<div class="card set-card"><p>Free class booking is for the LVLUP schools. Go Ninja trials do not change.</p></div>';
    var st = state(id);
    if (!st.status) load(ctx, id);
    if (st.status === 'error') return '<div class="note" role="alert"><p>' + esc(st.error) + '</p><button type="button" class="big" data-act="fcs-retry">Try again</button></div>';
    if (!st.body) return '<p class="quiet">Loading…</p>';
    var b = st.body;
    var head = '<div class="card set-card"><div class="set-head"><h3>Families book free classes here</h3><span class="badge' + (b.on ? ' ok' : '') + '">' + (b.on ? 'On' : 'Off') + '</span></div>' +
      '<p>' + (b.on ? 'New families book on lvlupma.com and show up here right away.' + (b.onAt ? ' On since ' + esc(day(b.onAt)) + '.' : '') : 'Families book in GymDesk, as they do now.') + '</p>' +
      (b.on ? '<p class="set-help">The website shows this within a minute. <a href="https://lvlupma.com/book?location=' + (id === 'eastmad' ? 'east-madison' : encodeURIComponent(id)) + '" target="_blank" rel="noopener">See what families see</a>. If the times here are not there, tell whoever runs the CRM.</p>' : '') +
      (b.on && b.checks.gymdeskChecked && b.onAt && b.checks.gymdeskChecked.at < b.onAt ? '<p class="set-note">Bring in GymDesk bookings once more, for anyone who booked there just before you turned this on.</p>' : '') +
      (b.canChange ? (st.step === 'on' || st.step === 'off' ? '' : '<div class="set-bar">' + button(st, 'fcs-step', b.on ? 'Turn off' : 'Turn on', b.on ? '' : 'primary', ' id="set-fcs-turn" data-step="' + (b.on ? 'off' : 'on') + '"') + '</div>') : '<p class="set-help">Only the owner turns this on or off.</p>') + '</div>';
    if (st.step === 'on') return head + onStep(ctx, st);
    if (st.step === 'off') return head + offStep(ctx, st);
    if (st.step === 'gymdesk') return head + gymdeskStep(ctx, st);
    return head + problemHtml(ctx, st) + checksHtml(ctx, st) +
      '<div class="card set-card"><h3>Messages to families</h3><p class="set-help">' + (b.on ? 'Each one goes only to the parent who booked.' : 'You can pick these now or when you turn booking on. They also go out for classes booked at the desk.') + (b.canChange ? '' : ' Only the owner changes these.') + '</p>' + testNote(st) + gapNote(st) + '<ul class="set-list">' +
      b.messages.map(function (item) { return messageHtml(ctx, st, item, item.on, 'message'); }).join('') + '</ul></div>';
  }

  function save(ctx, id, body, words, after) {
    var st = state(id);
    if (st.busy) return;
    st.busy = 'save';
    st.problem = '';
    draw(ctx);
    ctx.api('/v1/first-classes/settings/' + id, { method: 'PATCH', body: Object.assign({ version: st.body.version }, body) }).then(function (res) {
      st.busy = false;
      if (res.ok && res.body && res.body.messages) {
        st.body = res.body;
        ctx.toast('ok', words);
        if (after) after(st);
        draw(ctx, after ? 'set-fcs-turn' : '');
        return;
      }
      st.problem = said(res, 'That was not saved. Try again.');
      // Somebody else changed it, so what is on the screen is old.
      if (res.body && res.body.error && res.body.error.code === 'changed') load(ctx, id);
      draw(ctx);
    });
  }

  function gymdesk(ctx, id, what) {
    var st = state(id);
    if (st.busy) return;
    if (!st.bookings.trim()) { st.problem = 'Paste the bookings or choose the file first.'; draw(ctx, 'set-fcs-bookings'); return; }
    st.busy = what;
    st.problem = '';
    draw(ctx);
    ctx.api('/v1/first-classes/gymdesk/' + what, { method: 'POST', body: { locationId: id, bookings: st.bookings, leads: st.leads } }).then(function (res) {
      st.busy = false;
      if (!(res.ok && res.body && Array.isArray(res.body.rows))) { st.problem = said(res, what === 'save' ? 'Nothing was saved. Try again.' : 'The list could not be checked. Try again.'); draw(ctx, 'set-fcs-step'); return; }
      if (what === 'preview') { st.plan = res.body; draw(ctx, 'set-fcs-plan'); return; }
      st.plan = null; st.bookings = ''; st.leads = ''; st.step = '';
      ctx.toast('ok', res.body.add || res.body.cancel || res.body.noClass ? many(res.body.add, 'first class', 'first classes') + ' added' + (res.body.newTime + res.body.noClass ? ', ' + (res.body.newTime + res.body.noClass) + ' to call on Today' : '') + (res.body.cancel ? ', ' + res.body.cancel + ' canceled' : '') + '. Nobody was sent a message.' : 'Everybody was already here.');
      load(ctx, id);
      draw(ctx, 'set-fcs-turn');
    });
  }

  /** The messages already on, so the step before "Turn on" shows them as they are. */
  function onNow(st) {
    var on = {};
    st.body.messages.forEach(function (item) { if (item.on) on[item.key] = true; });
    return on;
  }

  function handle(act, el, ctx, id) {
    if (String(act || '').indexOf('fcs-') !== 0) return false;
    if (/^fcs-(pick|noemail|message|text|file)$/.test(act)) return true; // handled as it changes
    var st = state(id);
    var word = el.getAttribute('data-key');
    if (act === 'fcs-words') { st.open[word] = !st.open[word]; return true; } // the browser opens it
    if (act === 'fcs-retry') { st.status = ''; draw(ctx); }
    else if (act === 'fcs-step') { st.step = el.getAttribute('data-step'); st.problem = ''; st.plan = null; st.noEmail = false; st.picks = st.step === 'on' ? onNow(st) : {}; draw(ctx, st.step ? 'set-fcs-step' : 'set-fcs-turn'); }
    else if (act === 'fcs-closed') save(ctx, id, { gymdeskClosed: el.getAttribute('data-on') === '1' }, 'Saved.');
    else if (act === 'fcs-on') save(ctx, id, { booking: true, anyway: true, noConfirmation: st.noEmail, messages: st.picks }, 'Booking is on. Families can book now.', function (s) { s.step = ''; s.picks = {}; });
    else if (act === 'fcs-off') save(ctx, id, { booking: false }, 'Booking is off. Families book in GymDesk again.', function (s) { s.step = ''; });
    else if (act === 'fcs-preview') gymdesk(ctx, id, 'preview');
    else if (act === 'fcs-save') gymdesk(ctx, id, 'save');
    return true;
  }

  function change(el, ctx, id, done) {
    var act = el.getAttribute && el.getAttribute('data-act');
    if (!/^fcs-(pick|noemail|message|text|file)$/.test(act || '')) return false;
    var st = state(id);
    var key = el.getAttribute('data-key');
    if (act === 'fcs-text') {
      if (st[key] === el.value) return true;
      st[key] = el.value;
      // The list on the screen was for the old text.
      if (st.plan) { st.plan = null; if (done) draw(ctx); }
      return true;
    }
    if (!done) return true;
    if (act === 'fcs-pick') { st.picks[key] = el.checked; if (key === 'confirm_email') draw(ctx); }
    else if (act === 'fcs-noemail') st.noEmail = el.checked;
    else if (act === 'fcs-message') {
      var messages = {};
      messages[key] = el.checked;
      var item = st.body.messages.filter(function (row) { return row.key === key; })[0];
      save(ctx, id, { messages: messages }, 'The message “' + item.name + '” is ' + (el.checked ? 'on.' : 'off.'));
    } else if (el.files && el.files[0]) {
      el.files[0].text().then(function (text) { st[key] = text; st.plan = null; draw(ctx); });
    }
    return true;
  }

  root.CrmFirstClassSettings = { html: html, handle: handle, change: change, open: function () { schools = {}; } };
})(typeof window !== 'undefined' ? window : globalThis);
