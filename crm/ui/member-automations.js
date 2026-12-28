/* Settings, Automations: the switches, every message as the family sees it, and who gets what in
 * the next 14 days. And the tasks these messages put on Today for the lead of a school.
 * Only the owner changes a switch. The server checks that again. */
(function (root) {
  var schools = {};
  var tasks = { scope: '', rows: [], all: false, busy: '', problem: '' };

  function esc(value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function state(id) {
    if (!schools[id]) schools[id] = { status: '', error: '', body: null, busy: false, problem: '', ask: '', open: {}, words: {}, list: null, listError: '', since: null };
    return schools[id];
  }
  function said(res, fallback) { return res.offline ? 'The CRM did not answer. ' + fallback : (res.body && res.body.error && res.body.error.message) || fallback; }
  function day(iso) { return new Date(/^\d{4}-\d\d-\d\d$/.test(iso) ? iso + 'T18:00:00Z' : iso).toLocaleDateString('en-US', { weekday: /^\d{4}-\d\d-\d\d$/.test(iso) ? 'short' : undefined, month: 'short', day: 'numeric', timeZone: 'America/Chicago' }); }
  function button(act, label, attrs, cls, off) { return '<button type="button" class="' + (cls || 'big') + '" data-act="' + act + '"' + (attrs || '') + (off ? ' disabled' : '') + '>' + label + '</button>'; }

  function draw(ctx, spot) {
    if (ctx.ui.tab !== 'people' || ctx.ui.peopleView !== 'settings') return;
    var doc = root.document;
    var focused = doc.activeElement && doc.activeElement.id;
    ctx.ui.holdScroll = true;
    ctx.render();
    var node = doc.getElementById(spot || (focused && focused.indexOf('set-mau') === 0 ? focused : ''));
    if (node) { node.focus({ preventScroll: true }); if (spot) node.scrollIntoView({ block: 'nearest' }); }
  }

  function load(ctx, id) {
    var st = state(id);
    st.status = 'loading';
    ctx.api('/v1/member-automations/settings/' + id).then(function (res) {
      if (res.ok && res.body && res.body.groups) { st.body = res.body; st.status = 'ready'; st.error = ''; if (st.since === null) st.since = going(res.body) ? 0 : 90; loadList(ctx, id); }
      else { st.status = 'error'; st.error = said(res, 'Automatic messages did not load.'); }
      draw(ctx);
    });
  }
  function loadList(ctx, id) {
    var st = state(id);
    var since = st.since;
    ctx.api('/v1/member-automations/preview/' + id + (since ? '?since=' + since : '')).then(function (res) {
      if (since !== st.since) return;
      if (res.ok && res.body && res.body.rows) { st.list = res.body; st.listError = ''; } else st.listError = said(res, 'The list did not load.');
      draw(ctx);
    });
  }

  function going(b) { return b.master.on && b.on && b.groups.some(function (g) { return g.on && !g.changed; }); }

  function toggle(st, id, label, help, on, attrs, off) {
    return '<label class="set-switch" for="' + id + '"><span>' + label + (help ? '<span class="set-help">' + help + '</span>' : '') + '</span>' +
      '<input type="checkbox" role="switch" id="' + id + '" ' + attrs + (on ? ' checked' : '') + (off || st.busy || !st.body.canChange ? ' disabled' : '') + '></label>';
  }

  function switchesHtml(ctx, st, id) {
    var b = st.body;
    var name = esc(ctx.school(id).name || ctx.school(id));
    var goes = going(b) && !b.sender && b.sending.email && !b.sending.test;
    var notes = [
      b.sender, b.sending.test ? 'The CRM is in test mode, so nothing goes to families yet.' : !b.sending.email ? 'Automatic emails are off for the whole CRM. These start when they are turned on.' : '',
      b.sending.answers ? '' : 'Private links are not set up, so “How is it going?” does not go out.',
      b.noPrice ? 'The message about 6 months or a year waits. It needs one price for every 4 weeks, 6 months, and a year in Memberships.' : '',
      b.noGear ? 'No sparring gear set is for sale in the Pro Shop, so the gear messages point to Training &amp; Sparring.' : '',
    ].filter(Boolean);
    return '<div class="card set-card"><div class="set-head"><h3>Messages for new members, gear, and upgrades</h3><span class="badge' + (goes ? ' ok' : '') + '">' + (goes ? 'On' : 'Off') + '</span></div>' +
      '<p>' + (goes ? 'These go out by themselves, between 10 AM and 7 PM. A family gets one a day at most.' : 'Nothing goes out now.') + ' A reply, a hold, a cancellation, or a late payment stops them.</p>' +
      toggle(st, 'set-mau-master', 'Automatic messages at all four schools', b.master.on ? 'On since ' + day(b.master.at) + '. Turning this off stops every school at once. Students already on their path will not start again when you turn it back on.' : 'The main switch. Each school and each group has its own switch too.', b.master.on, 'data-act="mau-master"') +
      toggle(st, 'set-mau-gymdesk', 'GymDesk’s own messages are off for ' + name, b.gymdeskOff ? 'Checked ' + day(b.gymdeskOff.at) + (b.gymdeskOff.by ? ' by ' + esc(b.gymdeskOff.by) : '') + '.' : 'Turn them off in GymDesk first, so no family gets two.', !!b.gymdeskOff, 'data-act="mau-gymdesk"', b.on) +
      toggle(st, 'set-mau-on', 'Send at ' + name, b.on ? 'On since ' + day(b.onAt) + '. If you turn this off and on again, students already on their path will not start again.' : 'Only for students who join or earn a belt after this is on.', b.on, 'data-act="mau-on"', !b.on && (!b.gymdeskOff || !!b.sender)) +
      notes.map(function (note) { return '<p class="set-note">' + (note === b.sender ? esc(note) : note) + '</p>'; }).join('') +
      (st.problem ? '<p class="set-problem" role="alert">' + esc(st.problem) + '</p>' : '') + (b.canChange ? '' : '<p class="set-help">Only the owner changes these switches.</p>') + '</div>';
  }

  function wordsHtml(st, key) {
    var got = st.words[key];
    if (!st.open[key]) return '';
    if (!got) return '<p class="quiet">Loading…</p>';
    if (got.error || got.missing) return '<p class="set-note">' + esc(got.error || got.missing) + '</p>';
    return got.samples.map(function (sample) {
      return '<h4>' + esc(sample.about) + '</h4>' + (sample.html
        ? '<p><strong>' + esc(sample.subject) + '</strong></p><iframe class="mau-mail" title="' + esc(sample.about + ': ' + sample.subject) + '" sandbox="" loading="lazy" srcdoc="' + esc(sample.html) + '"></iframe>'
        : '<p class="fcs-text">' + esc(sample.text) + '</p>');
    }).join('');
  }

  function groupHtml(st, g) {
    var asking = st.ask === g.key;
    return '<div class="card set-card mau-group">' +
      toggle(st, 'set-mau-g-' + g.key, '<strong>' + esc(g.name) + '</strong>', g.on ? 'On since ' + day(g.at) + '.' : 'Off', g.on || asking, 'data-act="mau-group" data-key="' + g.key + '"') +
      (g.changed ? '<p class="set-note">The words changed since you read them, so nothing goes out.</p>' + button('mau-read', 'I read the new words', ' data-key="' + g.key + '"', 'big', st.busy || !st.body.canChange) : '') +
      (asking ? '<div class="mau-ask" role="group" aria-labelledby="set-mau-ask"><p id="set-mau-ask" tabindex="-1">Did you read every message below? They go out in these words.</p><div class="set-bar">' + button('mau-ask-no', 'Not yet') + button('mau-read', st.busy ? 'Saving…' : 'Yes, turn it on', ' data-key="' + g.key + '"', 'big primary', st.busy) + '</div></div>' : '') +
      '<ul class="set-list">' + g.messages.map(function (item) {
        return '<li class="set-event"><details class="fcs-words"' + (st.open[item.key] ? ' open' : '') + '><summary data-act="mau-words" data-key="' + item.key + '"><span class="mau-name">' + esc(item.name) + '</span><span class="set-help">' + (item.off ? 'Not offered at this school, so it never goes out here.' : esc(item.when)) + '</span></summary>' + wordsHtml(st, item.key) + '</details></li>';
      }).join('') + '</ul></div>';
  }

  function went(status) { return status === 'sent' ? '' : status === 'sending' ? ' · Going out now' : status === 'unknown' ? ' · We do not know if it went' : ' · Did not go'; }
  function who(row) { return '<button type="button" class="textbtn mau-who" data-act="open-member" data-id="' + esc(row.memberId) + '">' + esc(row.name) + '</button>'; }
  function listHtml(st) {
    var l = st.list;
    var head = '<div class="card set-card"><h3 id="set-mau-list" tabindex="-1">Who gets what in the next 14 days</h3>' +
      '<div class="mau-pick" role="group" aria-label="Which list">' + [[0, 'What will go out'], [90, 'As if it were on for 90 days']].map(function (row) {
        return '<button type="button" class="big' + (st.since === row[0] ? ' primary' : '') + '" data-act="mau-since" data-days="' + row[0] + '" aria-pressed="' + (st.since === row[0]) + '">' + row[1] + '</button>';
      }).join('') + '</div>';
    if (st.listError) return head + '<p class="set-note">' + esc(st.listError) + '</p></div>';
    if (!l) return head + '<p class="quiet">Loading…</p></div>';
    var last = '';
    var body = l.rows.map(function (row) {
      var line = (row.day !== last ? '<li class="mau-day"><h4>' + day(row.day) + '</h4></li>' : '') + '<li><span>' + who(row) + '<span class="set-help">' + esc(row.message) + (row.channel === 'sms' ? ', by text' : '') + '. ' + esc(row.why) + '.' + (row.maybe ? ' <em>' + esc(row.maybe) + '.</em>' : '') + '</span></span>' +
        '<span class="mau-acts">' + (row.group === 'gear' ? button('mau-gear', 'Has gear', ' data-id="' + esc(row.memberId) + '"', 'big', st.busy) : '') + button('mau-pause', 'Pause', ' data-id="' + esc(row.memberId) + '" data-on="1" aria-label="Pause messages to the family of ' + esc(row.name) + '"', 'big', st.busy) + '</span></li>';
      last = row.day;
      return line;
    }).join('');
    return head + '<p class="set-help">' + (l.pretend ? 'A test. Nobody gets anything from this list.' : 'Classes still to come can change this list.') + ' Pause stops every automatic message on this page for one family.</p>' +
      (body ? '<ul class="set-list mau-list">' + body + '</ul>' : '<p>' + (l.pretend || l.on ? 'Nobody in the next 14 days.' : 'Nobody. The switches are off.') + '</p>') + '</div>' +
      (l.stopped.length ? '<div class="card set-card"><h3>Gets nothing now, and why</h3><ul class="set-list">' + l.stopped.map(function (row) {
        return '<li><span>' + who(row) + '<span class="set-help">' + esc(row.why) + '</span></span>' + (row.paused ? button('mau-pause', 'Keep going', ' data-id="' + esc(row.memberId) + '" data-on=""', 'big', st.busy) : '') + '</li>';
      }).join('') + '</ul></div>' : '') +
      (l.sent.length ? '<div class="card set-card"><h3>Sent lately</h3><ul class="set-list">' + l.sent.map(function (row) {
        return '<li class="set-event"><span><strong>' + esc(row.name) + '</strong><span class="set-help">' + esc(row.message) + (row.channel === 'sms' ? ', by text' : '') + ' · ' + day(row.day) + went(row.status) + (row.answer ? ' · Answer: ' + esc(row.answer) : '') + (row.words ? ' “' + esc(row.words) + '”' : '') + '</span></span></li>';
      }).join('') + '</ul></div>' : '');
  }

  function html(ctx, id) {
    if (!root.CrmFirstClass || !root.CrmFirstClass.here(id)) return '<div class="card set-card"><p>Automatic member messages are for the LVLUP schools. Pick one school at the top. Go Ninja gets none.</p></div>';
    var st = state(id);
    if (!st.status) load(ctx, id);
    if (st.status === 'error') return '<div class="note" role="alert"><p>' + esc(st.error) + '</p>' + button('mau-retry', 'Try again') + '</div>';
    if (!st.body) return '<p class="quiet">Loading…</p>';
    return switchesHtml(ctx, st, id) + st.body.groups.map(function (g) { return groupHtml(st, g); }).join('') + listHtml(st);
  }

  function save(ctx, id, body, words) {
    var st = state(id);
    if (st.busy) return;
    st.busy = true;
    st.problem = '';
    draw(ctx);
    ctx.api('/v1/member-automations/settings/' + id, { method: 'PATCH', body: Object.assign({ version: st.body.version }, body) }).then(function (res) {
      st.busy = false;
      if (res.ok && res.body && res.body.groups) {
        st.body = res.body; st.ask = '';
        // The main switch is one for all schools, so what was read for the others is old.
        Object.keys(schools).forEach(function (key) { if (key !== id) delete schools[key]; });
        ctx.toast('ok', words);
        loadList(ctx, id);
      } else {
        st.problem = said(res, 'That was not saved. Try again.');
        if (res.body && res.body.error && res.body.error.code === 'changed') load(ctx, id);
      }
      draw(ctx);
    });
  }
  function family(ctx, id, what, memberId, on) {
    var st = state(id);
    if (st.busy) return;
    st.busy = true;
    draw(ctx);
    ctx.api('/v1/member-automations/' + what, { method: 'POST', body: { memberId: memberId, on: on } }).then(function (res) {
      st.busy = false;
      if (res.ok) { ctx.toast('ok', what === 'gear' ? 'No more gear reminders for this student.' : on ? 'Paused. This family gets no automatic messages from here.' : 'This family gets messages again.'); loadList(ctx, id); }
      else ctx.toast('error', said(res, 'That was not saved. Try again.'));
      draw(ctx, 'set-mau-list');
    });
  }

  function handle(act, el, ctx, id) {
    if (String(act || '').indexOf('mau-') !== 0 || act.indexOf('mau-task') === 0) return false;
    if (/^mau-(master|gymdesk|on|group)$/.test(act)) return true; // handled as it changes
    var st = state(id);
    var key = el.getAttribute('data-key');
    if (act === 'mau-words') {
      st.open[key] = !st.open[key]; // the browser opens it
      if (st.open[key] && !st.words[key]) {
        ctx.api('/v1/member-automations/words/' + id + '/' + key).then(function (res) { st.words[key] = res.ok && res.body ? res.body : { error: said(res, 'The words did not load. Close this and try again.') }; draw(ctx); if (st.words[key].error) delete st.words[key]; });
      }
      setTimeout(function () { draw(ctx); }, 0);
      return true;
    }
    if (act === 'mau-retry') { st.status = ''; draw(ctx); }
    else if (act === 'mau-ask-no') { st.ask = ''; draw(ctx); }
    else if (act === 'mau-read') { var groups = {}; groups[key] = true; save(ctx, id, { groups: groups, read: true }, 'This group is on.'); }
    else if (act === 'mau-since') { st.since = Number(el.getAttribute('data-days')); st.list = null; loadList(ctx, id); draw(ctx); }
    else if (act === 'mau-pause') family(ctx, id, 'pause', el.getAttribute('data-id'), el.getAttribute('data-on') === '1');
    else if (act === 'mau-gear') family(ctx, id, 'gear', el.getAttribute('data-id'), true);
    return true;
  }

  function change(el, ctx, id, done) {
    var act = el.getAttribute && el.getAttribute('data-act');
    if (!/^mau-(master|gymdesk|on|group)$/.test(act || '')) return false;
    if (!done) return true;
    var st = state(id);
    var on = el.checked;
    if (act === 'mau-master') save(ctx, id, { master: on }, on ? 'The main switch is on.' : 'Every automatic message on this page is off.');
    else if (act === 'mau-gymdesk') save(ctx, id, { gymdeskOff: on }, 'Saved.');
    else if (act === 'mau-on') save(ctx, id, { on: on }, on ? 'This school is on.' : 'This school is off.');
    else if (on) { st.ask = el.getAttribute('data-key'); draw(ctx, 'set-mau-ask'); }
    else { st.ask = ''; var groups = {}; groups[el.getAttribute('data-key')] = false; save(ctx, id, { groups: groups }, 'This group is off.'); }
    return true;
  }

  /* ---- Today ---- */

  function loadTasks(ctx) {
    var scope = ctx.scope || 'all';
    ctx.api('/v1/member-automations/tasks?locationId=' + encodeURIComponent(scope)).then(function (res) {
      var rows = res.ok && res.body && Array.isArray(res.body.tasks) ? res.body.tasks : tasks.scope === scope ? tasks.rows : [];
      var same = tasks.scope === scope && JSON.stringify(rows) === JSON.stringify(tasks.rows);
      tasks.rows = rows; tasks.scope = scope;
      if (!same && ctx.ui.tab === 'today') ctx.render();
    });
  }
  /** Rows for "What needs you", or '' when there is nothing. */
  function tasksHtml(ctx) {
    if (tasks.scope !== (ctx.scope || 'all') || !tasks.rows.length) return '';
    var shown = tasks.all ? tasks.rows : tasks.rows.slice(0, 5);
    return '<ul class="fc-list fc-tasks" aria-label="Members to look after">' + shown.map(function (t) {
      return '<li class="fc-task"><strong>' + esc(t.title) + '</strong><span class="meta">' + esc(t.detail) + '</span>' + (ctx.scope === 'all' ? '<span class="meta">' + esc(ctx.school(t.locationId).name) + '</span>' : '') +
        '<div class="fc-acts">' + t.buttons.map(function (b) { return button('mau-task', esc(b[1]), ' data-id="' + esc(t.id) + '" data-do="' + esc(b[0]) + '"', 'big', tasks.busy === t.id); }).join('') +
        button('mau-task', 'Done', ' data-id="' + esc(t.id) + '" data-do="done"', 'big', tasks.busy === t.id) + '<button type="button" class="textbtn" data-act="open-member" data-id="' + esc(t.memberId) + '">Open ' + esc(t.name) + '</button></div></li>';
    }).join('') + '</ul>' + (tasks.problem ? '<p class="set-problem" role="alert">' + esc(tasks.problem) + '</p>' : '') + (tasks.rows.length > 5 ? button('mau-task-all', tasks.all ? 'Show fewer' : 'Show all ' + tasks.rows.length, '', 'textbtn') : '');
  }
  function handleTask(act, el, ctx) {
    if (act === 'mau-task-all') { tasks.all = !tasks.all; ctx.render(); return true; }
    if (act !== 'mau-task') return false;
    var id = el.getAttribute('data-id');
    var what = el.getAttribute('data-do');
    if (tasks.busy) return true;
    tasks.busy = id; tasks.problem = '';
    ctx.render();
    ctx.api('/v1/member-automations/tasks/' + id, { method: 'POST', body: { action: what } }).then(function (res) {
      tasks.busy = '';
      if (res.ok) { tasks.rows = tasks.rows.filter(function (row) { return row.id !== id; }); ctx.toast('ok', { skip: 'Held back. No invitation goes out.', send: 'The invitation goes out soon.', has_gear: 'No more gear reminders.', keep_going: 'This family gets messages again.' }[what] || 'Done.'); }
      else tasks.problem = said(res, 'That was not saved. Try again.');
      ctx.render();
    });
    return true;
  }

  root.CrmMemberAutomations = { html: html, handle: handle, change: change, open: function () { schools = {}; }, tasksHtml: tasksHtml, loadTasks: loadTasks, handleTask: handleTask };
})(typeof window !== 'undefined' ? window : globalThis);
