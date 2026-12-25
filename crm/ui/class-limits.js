/* Settings, Memberships: "Limit classes by membership". The two lists are one for all four LVLUP
 * schools, the switch is for one school. A row marked "Please check" is a first guess. Nothing
 * counts as saved until the server answers with it. */
(function (root) {
  var GROUPS = [['standard', 'Standard'], ['adp', 'ADP'], ['legacy', 'Legacy'], ['tigers', 'Tiger Leaders'], ['competition', 'Competition Team add-on'], ['fitboxing', 'Fitboxing only'], ['other', 'Other'], ['fee', 'Fee, not a membership']];
  var KINDS = [['regular', 'Regular'], ['adp', 'ADP and Legacy'], ['legacy', 'LEGACY'], ['competition', 'Competition Team'], ['tigers', 'Tiger Leaders'], ['fitboxing', 'Fitboxing'], ['everybody', 'Everybody']];
  // Beside a membership. They say nothing about how many classes a week.
  var EXTRAS = { competition: 'Opens Competition Team classes. Changes nothing else.', fee: 'Gives no classes and limits nobody.' };
  var STATES = { guess: 'Please check', 'new': 'Not set yet' };

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function students(n) { return plural(n, 'student', 'students'); }

  function limits(sc) {
    if (!sc.limits) sc.limits = { status: '', error: '', body: null, plans: {}, classes: {}, preview: null, open: {}, busy: false, problem: '' };
    return sc.limits;
  }
  function path(sc, more) { return '/v1/settings/' + sc.id + '/class-access' + (more || ''); }
  function good(res) { return res.ok && res.body && Array.isArray(res.body.plans) && Array.isArray(res.body.classes); }

  function load(ctx, sc, kit) {
    var at = limits(sc);
    at.status = 'loading';
    ctx.api(path(sc)).then(function (res) {
      if (good(res)) { at.body = res.body; at.status = 'ready'; }
      else { at.status = 'error'; at.error = kit.problem(res, 'The class limits could not be loaded.'); }
      kit.redraw(ctx);
    });
  }

  function look(ctx, sc, kit) {
    var at = limits(sc);
    at.preview = { status: 'loading' };
    ctx.api(path(sc, '/preview')).then(function (res) {
      at.preview = res.ok && res.body && Array.isArray(res.body.students)
        ? { status: 'ready', body: res.body } : { status: 'error', error: kit.problem(res, 'The list of students could not be loaded.') };
      kit.redraw(ctx);
    });
  }

  /* ---- the values on the screen now ---- */

  function planNow(at, row) {
    var draft = at.plans[row.key] || {};
    return { group: 'group' in draft ? draft.group : row.group || '', perWeek: 'perWeek' in draft ? draft.perWeek : row.perWeek == null ? '' : String(row.perWeek) };
  }
  function classNow(at, row) {
    var draft = at.classes[row.key] || {};
    return { kind: 'kind' in draft ? draft.kind : row.kind || '', counts: 'counts' in draft ? draft.counts : row.counts };
  }
  function planChanged(at, row) {
    var now = planNow(at, row);
    return !!now.group && (now.group !== (row.group || '') || !EXTRAS[now.group] && now.perWeek.trim() !== (row.perWeek == null ? '' : String(row.perWeek)));
  }
  function classChanged(at, row) {
    var now = classNow(at, row);
    return !!now.kind && (now.kind !== (row.kind || '') || (now.kind === 'everybody' && now.counts !== row.counts));
  }
  function planBody(at, row) {
    var now = planNow(at, row);
    var typed = EXTRAS[now.group] ? '' : now.perWeek.trim();
    if (typed && !/^\d+$/.test(typed)) return { error: row.name + ': type how many classes a week, or leave it blank for no limit.' };
    return { key: row.key, group: now.group, perWeek: typed ? Number(typed) : null };
  }
  function classBody(at, row) {
    var now = classNow(at, row);
    return { key: row.key, kind: now.kind, counts: now.kind === 'everybody' ? now.counts : now.kind !== 'competition' };
  }
  function anyChanged(at) {
    return at.body.plans.some(function (row) { return planChanged(at, row); }) || at.body.classes.some(function (row) { return classChanged(at, row); });
  }

  /* ---- drawing ---- */

  function pick(ctx, list, row, key, value, options, label, off) {
    return '<select id="set-lim-' + list + '-' + key + '-' + ctx.esc(row.key) + '" data-act="lim-field" data-list="' + list + '" data-key="' + key + '" data-row="' + ctx.esc(row.key) + '" aria-label="' + ctx.esc(label) + '"' + off + '>' +
      (value ? '' : '<option value="" selected>Not set yet</option>') +
      options.map(function (option) { return '<option value="' + option[0] + '"' + (option[0] === value ? ' selected' : '') + '>' + option[1] + '</option>'; }).join('') + '</select>';
  }

  function head(ctx, at, list, row, name, meta) {
    var can = at.body.can.change && row.state === 'guess';
    return '<div class="lim-name"><strong>' + ctx.esc(name) + '</strong><span class="set-help">' + meta + '</span>' +
      (row.state === 'checked' ? '' : '<span class="lim-state">' + STATES[row.state] + (can ? ' <button type="button" class="textbtn" data-act="lim-right" data-list="' + list + '" data-row="' + ctx.esc(row.key) + '" aria-label="' + ctx.esc(name) + ' is right"' + (at.busy ? ' disabled' : '') + '>This is right</button>' : '') + '</span>') + '</div>';
  }

  function planHtml(ctx, at, row) {
    var now = planNow(at, row);
    var off = at.body.can.change ? '' : ' disabled';
    return '<li>' + head(ctx, at, 'plans', row, row.name, students(row.students)) +
      '<div class="lim-boxes">' + pick(ctx, 'plans', row, 'group', now.group, GROUPS, 'What ' + row.name + ' is', off) +
      (EXTRAS[now.group] ? '<span class="set-help">' + EXTRAS[now.group] + '</span></div></li>' : '<label>Classes a week<input id="set-lim-plans-perWeek-' + ctx.esc(row.key) + '" inputmode="numeric" placeholder="No limit" value="' + ctx.esc(now.perWeek) + '" data-act="lim-field" data-list="plans" data-key="perWeek" data-row="' + ctx.esc(row.key) + '" aria-label="Classes a week for ' + ctx.esc(row.name) + '"' + off + '></label></div></li>');
  }

  function classHtml(ctx, at, row) {
    var now = classNow(at, row);
    var off = at.body.can.change ? '' : ' disabled';
    return '<li>' + head(ctx, at, 'classes', row, row.title, plural(row.upcoming, 'class', 'classes') + ' in the next 14 days') +
      '<div class="lim-boxes">' + pick(ctx, 'classes', row, 'kind', now.kind, KINDS, 'What kind of class ' + row.title + ' is', off) +
      (now.kind === 'everybody' ? '<label class="lim-check"><input type="checkbox" id="set-lim-classes-counts-' + ctx.esc(row.key) + '" data-act="lim-field" data-list="classes" data-key="counts" data-row="' + ctx.esc(row.key) + '"' + (now.counts ? ' checked' : '') + off + '>Uses up one of the week’s classes</label>' : '') + '</div></li>';
  }

  function listHtml(ctx, at, list, title, help, rows, draw) {
    var guesses = rows.filter(function (row) { return row.state === 'guess'; }).length;
    var fresh = rows.filter(function (row) { return row.state === 'new'; }).length;
    var left = [guesses ? guesses + ' to check' : '', fresh ? fresh + ' not set yet' : ''].filter(Boolean).join(', ');
    return '<details class="set-more"' + (at.open[list] ? ' open' : '') + '><summary data-act="lim-open" data-list="' + list + '">' + title + ' (' + (left || 'all checked') + ')</summary>' +
      '<div class="card set-card"><p class="set-help">' + help + '</p>' +
      (guesses && at.body.can.change ? '<div class="set-bar"><button type="button" class="big" data-act="lim-all" data-list="' + list + '"' + (at.busy ? ' disabled' : '') + '>' + (guesses === 1 ? 'The one to check is right' : 'All ' + guesses + ' to check are right') + '</button></div>' : '') +
      '<ul class="set-list lim-list">' + (rows.map(draw).join('') || '<li><span>Nothing here yet.</span></li>') + '</ul></div></details>';
  }

  function previewHtml(ctx, sc, at) {
    var esc = ctx.esc;
    var pre = at.preview;
    if (!pre) return '';
    if (pre.status === 'loading') return '<p class="quiet">Looking at the next 14 days…</p>';
    if (pre.status === 'error') return '<p class="set-problem" role="alert">' + esc(pre.error) + '</p><button type="button" class="big" data-act="lim-look">Try again</button>';
    var body = pre.body;
    var n = body.counts;
    var on = at.body.on;
    var check = [body.toCheck.plans ? plural(body.toCheck.plans, 'membership', 'memberships') : '', body.toCheck.classes ? plural(body.toCheck.classes, 'class name', 'class names') : ''].filter(Boolean).join(' and ');
    var unset = [body.notSet.plans ? plural(body.notSet.plans, 'membership', 'memberships') : '', body.notSet.classes ? plural(body.notSet.classes, 'class name', 'class names') : ''].filter(Boolean).join(' and ');
    return '<div class="lim-preview" id="lim-preview"><h3>The next 14 days at ' + esc(ctx.school(sc.id)) + '</h3>' +
      '<p>' + students(n.booked) + ' booked. ' + (n.students ? students(n.students) + (on ? ' past what the membership gives' : ' would be stopped') + ': ' + n.pastLimit + ' with too many classes in a week, ' + n.closedClass + ' in a class the membership does not open.' : 'Nobody ' + (on ? 'is past what the membership gives.' : 'would be stopped.')) + '</p>' +
      (n.noPlanSet ? '<p class="set-help">' + n.noPlanSet + ' of them ' + (n.noPlanSet === 1 ? 'has' : 'have') + ' no limit, because there is no membership or it is not set yet.</p>' : '') +
      (body.shared && body.shared.length ? '<p class="set-note">These students share a membership with somebody else, and the billing does not say whose add-on it is, so both get it: ' + esc(body.shared.join(', ')) + '. Give each their own membership to fix it.</p>' : '') +
      (check ? '<p class="set-note">Still a first guess: ' + check + '. Check them below, because a wrong guess stops the wrong student.</p>' : '') +
      (unset ? '<p class="set-help">Not set yet: ' + unset + '. They limit nobody.</p>' : '') +
      (body.students.length ? '<ul class="set-list lim-names">' + body.students.map(function (row) {
        return '<li><span><strong>' + esc(row.name) + '</strong>' + row.seats.map(function (seat) {
          return '<span class="set-help">' + esc(seat.when) + ', ' + esc(seat.title) + '. ' + esc(seat.why) + '</span>';
        }).join('') + '</span></li>';
      }).join('') + '</ul>' : '') +
      (on ? '' : '<p class="set-help">They keep the classes they have. From then on, families cannot book past the limit, and staff are asked for a short reason.</p>' +
        (at.body.can.change ? '<div class="set-bar"><button type="button" class="big" data-act="lim-close">Not now</button><button type="button" class="big primary" data-act="lim-on"' + (at.busy ? ' disabled' : '') + '>' + (at.busy ? 'Turning on…' : 'Turn on at ' + esc(ctx.school(sc.id))) + '</button></div>' : '')) + '</div>';
  }

  function html(ctx, sc, kit) {
    var at = limits(sc);
    if (!at.status) load(ctx, sc, kit);
    var top = '<h3 id="lim-title">Limit classes by membership</h3>';
    if (at.status === 'error' && !at.body) return top + '<div class="card"><p>' + ctx.esc(at.error) + '</p><button type="button" class="big" data-act="lim-retry">Try again</button></div>';
    if (!at.body) return top + '<p class="quiet">Loading class limits…</p>';
    var on = at.body.on;
    var can = at.body.can.change;
    return top + '<div class="card set-card"><p><strong>' + (on ? 'On at ' : 'Off at ') + ctx.esc(ctx.school(sc.id)) + '.</strong> ' + (on ? 'Families cannot book past what their membership gives.' : 'Nobody is limited.') + '</p>' +
      '<p class="set-help">A week is Monday to Sunday. ADP and Legacy members have no weekly limit, and Fitboxing is free for them from age 18. LEGACY classes are only for Legacy members, Tiger Leaders classes only for Tiger Leaders, and Competition Team classes only for students with that add-on. A missed class counts, unless staff cancel that booking. To do that, open the class on the schedule. Nobody is turned away at the door. Staff see a note.</p>' +
      '<div class="set-bar">' + (on && can ? '<button type="button" class="big" data-act="lim-off"' + (at.busy ? ' disabled' : '') + '>Turn off</button>' : '') +
      '<button type="button" class="big" data-act="lim-look">' + (on ? 'See who is past the limit' : 'See who this would stop') + '</button></div>' + previewHtml(ctx, sc, at) + '</div>' +
      '<p class="set-help">These two lists are the same for all four LVLUP schools.' + (can ? '' : ' Only an owner can change them.') + '</p>' +
      listHtml(ctx, at, 'plans', 'What each membership gives', 'Leave the number blank for no limit. The Competition Team add-on only opens Competition Team classes. A membership that is not set yet has no limit.', at.body.plans, function (row) { return planHtml(ctx, at, row); }) +
      listHtml(ctx, at, 'classes', 'What kind each class is', 'A new class with the same name is the same kind. A class that is not set yet is open to everyone and does not use up a class.', at.body.classes, function (row) { return classHtml(ctx, at, row); }) +
      '<p class="set-problem" id="lim-problem" role="alert">' + ctx.esc(at.problem) + '</p>' +
      (can ? '<div class="set-bar"><button type="button" class="big" data-act="lim-undo"' + (anyChanged(at) && !at.busy ? '' : ' disabled') + '>Undo changes</button>' +
        '<button type="button" class="big primary" data-act="lim-save"' + (anyChanged(at) && !at.busy ? '' : ' disabled') + '>' + (at.busy ? 'Saving…' : 'Save the lists') + '</button></div>' : '');
  }

  /* ---- saving ---- */

  function sendRows(ctx, sc, kit, plans, classes) {
    var at = limits(sc);
    if (at.busy) return;
    var sentPlans = plans.map(function (row) { return planBody(at, row); });
    var wrong = sentPlans.filter(function (row) { return row.error; })[0];
    if (wrong) { at.problem = wrong.error; kit.redraw(ctx); return; }
    if (!plans.length && !classes.length) return;
    at.busy = true;
    at.problem = '';
    kit.redraw(ctx);
    ctx.api(path(sc), { method: 'PATCH', body: { version: at.body.version, plans: sentPlans, classes: classes.map(function (row) { return classBody(at, row); }) } }).then(function (res) {
      at.busy = false;
      if (good(res)) {
        at.body = res.body;
        plans.forEach(function (row) { delete at.plans[row.key]; });
        classes.forEach(function (row) { delete at.classes[row.key]; });
        // The names on the preview came from the old lists.
        if (at.preview) look(ctx, sc, kit);
        sc.history = null;
        ctx.toast('ok', 'Saved for all four LVLUP schools.');
      } else {
        at.problem = kit.problem(res, 'Nothing was saved.');
        if (res.status === 409 || res.offline) load(ctx, sc, kit);
      }
      kit.redraw(ctx);
    });
  }

  function turn(ctx, sc, kit, on) {
    var at = limits(sc);
    if (at.busy) return;
    at.busy = true;
    at.problem = '';
    kit.redraw(ctx);
    ctx.api(path(sc, '/switch'), { method: 'POST', body: on ? { on: true, seen: at.preview && at.preview.body ? at.preview.body.seen : '' } : { on: false } }).then(function (res) {
      at.busy = false;
      if (good(res)) {
        at.body = res.body;
        at.preview = null;
        sc.history = null;
        ctx.toast('ok', on ? 'Classes are limited by membership at ' + ctx.school(sc.id) + '.' : 'Nobody is limited at ' + ctx.school(sc.id) + ' now.');
      } else {
        at.problem = kit.problem(res, 'Nothing was changed.');
        if (res.status === 409) look(ctx, sc, kit);
        if (res.offline) load(ctx, sc, kit);
      }
      kit.redraw(ctx);
    });
  }

  /** Returns true when it handled the click. */
  function handle(act, el, ctx, sc, kit) {
    if (String(act || '').indexOf('lim-') !== 0) return false;
    if (act === 'lim-field' || !sc) return false;
    var at = limits(sc);
    var list = el.getAttribute('data-list');
    if (act === 'lim-retry') { load(ctx, sc, kit); kit.redraw(ctx); return true; }
    if (!at.body) return true;
    var rows = list ? at.body[list] : [];
    var send = function (picked) { sendRows(ctx, sc, kit, list === 'plans' ? picked : [], list === 'classes' ? picked : []); };
    if (act === 'lim-open') { at.open[list] = !at.open[list]; return false; }
    if (act === 'lim-look') { look(ctx, sc, kit); kit.redraw(ctx); }
    else if (act === 'lim-close') { at.preview = null; kit.redraw(ctx); }
    else if (act === 'lim-on') turn(ctx, sc, kit, true);
    else if (act === 'lim-off') turn(ctx, sc, kit, false);
    else if (act === 'lim-undo') { at.plans = {}; at.classes = {}; at.problem = ''; kit.redraw(ctx); }
    else if (act === 'lim-right') send(rows.filter(function (row) { return row.key === el.getAttribute('data-row'); }));
    else if (act === 'lim-all') send(rows.filter(function (row) { return row.state === 'guess'; }));
    else if (act === 'lim-save') {
      sendRows(ctx, sc, kit, at.body.plans.filter(function (row) { return planChanged(at, row); }), at.body.classes.filter(function (row) { return classChanged(at, row); }));
    }
    return true;
  }

  /** Typing keeps the cursor: only the two buttons at the bottom are touched. */
  function change(el, ctx, sc, kit, done) {
    if (!el.getAttribute || el.getAttribute('data-act') !== 'lim-field' || !sc || !limits(sc).body) return false;
    var at = limits(sc);
    var drafts = at[el.getAttribute('data-list')];
    var row = el.getAttribute('data-row');
    drafts[row] = drafts[row] || {};
    drafts[row][el.getAttribute('data-key')] = el.type === 'checkbox' ? el.checked : el.value;
    // Standard starts at two a week. A blank box would mean no limit.
    var plan = at.body.plans.filter(function (item) { return item.key === row; })[0];
    if (el.getAttribute('data-list') === 'plans' && drafts[row].group === 'standard' && plan && !plan.group && !('perWeek' in drafts[row])) drafts[row].perWeek = '2';
    if (done && (el.type === 'checkbox' || el.tagName === 'SELECT')) kit.redraw(ctx);
    else root.document.querySelectorAll('[data-act="lim-save"], [data-act="lim-undo"]').forEach(function (button) { button.disabled = !anyChanged(at); });
    return true;
  }

  root.CrmClassLimits = { html: html, handle: handle, change: change };
})(typeof window !== 'undefined' ? window : globalThis);
