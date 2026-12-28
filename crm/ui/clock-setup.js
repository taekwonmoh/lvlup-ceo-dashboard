/* People and setup, for owners: who is on the clock, their school, their paid days and their PIN, which shifts a
 * school lead may change, holidays, and where the clock works. Each thing is saved in the classic place and shape. */
(function (root) {
  var R = root.CrmClockRules;
  var desk = root.CrmShiftDesk;
  var open = null;
  desk.setup = true;

  function home(k) {
    var d = k.d();
    k.ask({ title: 'People and setup', wide: true, html:
      '<div class="sft-acts">' + k.button('setup-scopes', 'Who changes which shifts') + k.button('setup-days', 'Holidays') + k.button('setup-places', 'Where the clock works') + k.button('person', 'Add a person', { who: '' }, 'primary') + '</div>' +
      '<ul class="sft-rows">' + R.staff(d).map(function (one) {
        var off = R.schedStaff(d).every(function (row) { return row.id !== one.id; });
        return '<li class="sft-row"><div><strong>' + k.esc(R.label(one)) + '</strong><span>' + [one.loc ? k.esc(R.place(one.loc).name) : 'No home school', one.fullTime ? 'Full-time' : 'Part-time', one.scheduleOnly ? 'Does not clock in' : '', off ? 'Not on the schedule' : '', one.email ? '' : '<b class="sft-warned">No email, so their login is not linked</b>', (d.pins || {})[one.id] || one.scheduleOnly ? '' : 'No PIN yet'].filter(Boolean).join('. ') + '</span></div>' + k.button('person', 'Change', { who: one.id }) + '</li>';
      }).join('') + '</ul>' });
  }

  function person(k, id) {
    var one = R.person(k.d(), id);
    open = { id: id };
    var also = one.schedLocs || [];
    k.ask({ title: id ? R.label(one) : 'Add a person', wide: true, html: '<div class="sft-form">' +
      k.field('First and last name', k.input('name', 'text', one.name || '', ' maxlength="80" data-first')) + k.field('Google email', k.input('email', 'email', one.email || '', ' maxlength="120" autocomplete="off"'), 'The one they sign in with here. It links their login to their shifts.') +
      k.field('Home school', k.select('loc', [['', 'None']].concat(R.LOCS.map(function (row) { return [row.id, row.name]; })), one.loc || '')) + k.field(id ? 'New PIN, 4 digits' : 'PIN, 4 digits', k.input('pin', 'text', '', ' inputmode="numeric" maxlength="4" autocomplete="off"'), id && (k.d().pins || {})[id] ? 'Leave it empty to keep the PIN.' : 'Leave it empty and they choose one the first time they clock in.') + '</div>' +
      '<fieldset class="sft-checks"><legend><b>On the schedule of</b></legend>' + R.LOCS.map(function (row) { return check(k, 'schools', row.id, row.name, also.indexOf(row.id) >= 0 || (one.schedAll && !R.isNinja(row.id))); }).join('') + '</fieldset>' +
      '<fieldset class="sft-checks"><legend><b>Kind of work</b></legend>' + check(k, 'flags', 'fullTime', 'Full-time', one.fullTime) + check(k, 'flags', 'scheduleOnly', 'On the schedule, but does not clock in', one.scheduleOnly) + '</fieldset>' +
      '<h3>Paid days, full-time only</h3><div class="sft-form">' + k.field('Paid days in a year', k.input('ptoDays', 'number', one.ptoDays == null ? '' : one.ptoDays, ' min="0" max="60" step="0.5"')) + k.field('In the first year', k.input('ptoFirstYearDays', 'number', one.ptoFirstYearDays == null ? '' : one.ptoFirstYearDays, ' min="0" max="60" step="0.5"')) +
      k.field('First day of work', k.input('hireDate', 'date', one.hireDate || '')) + k.field('The year starts on', k.input('ptoAnchor', 'text', one.ptoAnchor || '01-01', ' maxlength="5" placeholder="01-01"'), 'Month and day, like 08-01') + '</div>' +
      '<h3>Slack</h3><div class="sft-form">' + k.field('Slack ID', k.input('slackId', 'text', one.slackId || '', ' maxlength="30"')) + '</div>' + check(k, 'flags', 'slackReminders', 'Send reminders in Slack', one.slackReminders) +
      '<p class="sft-wrong" role="alert" hidden></p>' + k.acts([id ? k.button('person-gone', 'Take off the clock', {}, 'bad') : '', k.button('setup', 'Back'), k.button('person-save', 'Save', {}, 'primary')]) });
  }
  function check(k, name, value, words, on) { return '<label class="sft-check"><input type="checkbox" name="' + name + '" value="' + value + '"' + (on ? ' checked' : '') + '><span>' + k.esc(words) + '</span></label>'; }

  function number(text) { var n = parseFloat(text); return isNaN(n) || n <= 0 ? null : n; }
  /** Only what is different from now is saved, so a page that is open longer does not undo somebody else's change. */
  function changes(k, form) {
    var id = open.id || R.newId('tc_', k.S.now());
    var was = R.person(k.d(), open.id);
    var ninja = R.NINJA;
    var all = R.LVLUP.every(function (loc) { return form.schools.indexOf(loc) >= 0; });
    var next = {
      name: form.name.trim(), email: form.email.trim().toLowerCase() || null, loc: form.loc || null,
      fullTime: form.flags.indexOf('fullTime') >= 0 || null, scheduleOnly: form.flags.indexOf('scheduleOnly') >= 0 || null, slackReminders: form.flags.indexOf('slackReminders') >= 0 || null,
      ptoDays: number(form.ptoDays), ptoFirstYearDays: number(form.ptoFirstYearDays), hireDate: form.hireDate || null, ptoAnchor: form.ptoAnchor.trim() === '01-01' ? null : form.ptoAnchor.trim() || null, slackId: form.slackId.trim() || null,
      schedAll: all || null, schedLocs: form.schools.filter(function (loc) { return !all || ninja.indexOf(loc) >= 0; }),
    };
    if (!next.schedLocs.length) next.schedLocs = null;
    if (!open.id) { var row = {}; Object.keys(next).forEach(function (key) { if (next[key] !== null) row[key] = next[key]; }); var add = {}; add['staff/' + id] = row; return { id: id, save: add, next: next }; }
    var out = {};
    Object.keys(next).forEach(function (key) {
      var before = was[key] == null || was[key] === '' || was[key] === false ? null : was[key];
      if (JSON.stringify(before) !== JSON.stringify(next[key])) out['staff/' + id + '/' + key] = next[key];
    });
    return { id: id, save: out, next: next };
  }

  function scopes(k) {
    var all = k.d().schedulers || {};
    k.ask({ title: 'Who changes which shifts', wide: true, html: '<p class="sft-hint">Owners and operations change all shifts. A school lead changes the shifts of the schools on their login, and their own. Write somebody down here only when that must be different.</p><ul class="sft-rows">' +
      (Object.keys(all).map(function (key) { var row = all[key] || {}; return '<li class="sft-row"><div><strong>' + k.esc(row.email || key.replace(/,/g, '.')) + '</strong><span>' + k.esc((row.locs || []).map(function (loc) { return R.place(loc).short; }).concat(row.self ? ['their own shifts'] : []).join(', ')) + '</span></div>' + k.button('scope-gone', 'Take away', { key: key }) + '</li>'; }).join('') || '<li class="quiet">Nobody is written down here.</li>') + '</ul>' +
      '<h3>Write somebody down</h3><div class="sft-form">' + k.field('Google email', k.input('email', 'email', '', ' autocomplete="off"')) + '</div><fieldset class="sft-checks">' + R.LOCS.map(function (row) { return check(k, 'schools', row.id, row.name, false); }).join('') + check(k, 'own', 'self', 'Their own shifts everywhere', true) + '</fieldset><p class="sft-wrong" role="alert" hidden></p>' + k.acts([k.button('setup', 'Back'), k.button('scope-save', 'Save', {}, 'primary')]) });
  }
  function days(k) {
    k.ask({ title: 'Holidays', html: '<p class="sft-hint">These show on the schedule, on Time off and on the clock. The first nine are in the work agreement. You can hide one, or add a day.</p><ul class="sft-rows">' + R.holidayList(k.d(), k.today()).map(function (row) {
      return '<li class="sft-row' + (row.hidden ? ' old' : '') + '"><div><strong>' + k.esc(row.name) + '</strong><span>' + k.esc(R.dayWords(row.day, k.today())) + (row.hidden ? '. Hidden' : '') + '</span></div>' + k.button('holiday', row.own ? 'Take away' : row.hidden ? 'Show' : 'Hide', { day: row.day, way: row.own || row.hidden ? 'clear' : 'hide' }) + '</li>';
    }).join('') + '</ul><h3>Add a day</h3><div class="sft-form">' + k.field('Day', k.input('day', 'date', '')) + k.field('Name', k.input('name', 'text', '', ' maxlength="60"')) + '</div><p class="sft-wrong" role="alert" hidden></p>' + k.acts([k.button('setup', 'Back'), k.button('holiday-add', 'Add', {}, 'primary')]) });
  }
  function places(k) {
    var all = k.d().config || {};
    k.ask({ title: 'Where the clock works', html: '<p class="sft-hint">Staff can clock in only near a place in this list. Stand in the school with this device and press Set it here. The map to move a point by hand is in the classic dashboard, Schedule, Setup.</p><ul class="sft-rows">' + R.LOCS.map(function (row) {
      var at = all[row.id];
      return '<li class="sft-row"><div><strong>' + k.esc(row.name) + '</strong><span>' + (at ? 'Set. Within ' + (at.radiusM || 150) + ' meters' + (at.setAt ? ', since ' + k.esc(k.when(at.setAt)) : '') : 'Not set') + '</span></div>' + k.button('place', 'Set it here', { loc: row.id }) + '</li>';
    }).join('') + '</ul><p class="sft-wrong" role="alert" hidden></p>' + k.acts([k.button('setup', 'Back')]) });
  }
  function after(k, changes, words, then) { k.save(changes, words); then(k); }

  desk.add('', { acts: {
    setup: function (el, k) { if (k.may('setup')) home(k); },
    'setup-scopes': function (el, k) { if (k.may('setup')) scopes(k); },
    'setup-days': function (el, k) { if (k.may('setup')) days(k); },
    'setup-places': function (el, k) { if (k.may('setup')) places(k); },
    person: function (el, k) { if (k.may('setup')) person(k, el.getAttribute('data-who')); },
    'person-save': function (el, k) {
      if (!k.may('setup')) return;
      var form = k.form();
      if (!form.name.trim()) return k.wrong('Fill in a name.');
      if (form.email.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email.trim())) return k.wrong('That email is not complete.');
      var twin = form.email.trim() && R.staff(k.d()).filter(function (one) { return one.id !== open.id && String(one.email || '').trim().toLowerCase() === form.email.trim().toLowerCase(); })[0];
      if (twin) return k.wrong(R.label(twin) + ' has that email already.');
      if (form.pin && !/^\d{4}$/.test(form.pin)) return k.wrong('A PIN is 4 digits.');
      if (form.ptoAnchor.trim() && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(form.ptoAnchor.trim())) return k.wrong('Write the start of the year as month and day, like 08-01.');
      var got = changes(k, form);
      (form.pin ? R.pinHash(form.pin) : Promise.resolve('')).then(function (hash) { if (hash) got.save['pins/' + got.id] = hash; after(k, got.save, 'Saved: ' + got.next.name + '.', home); });
    },
    'person-gone': function (el, k) {
      if (!k.may('setup')) return;
      if (!open.sure) { open.sure = true; el.textContent = 'Yes, take them off'; k.wrong('Their name, their settings and their PIN are deleted, and their shifts are not shown any more. Their hours and time off stay in the records. Press once more to do it.'); return; }
      var out = {};
      out['staff/' + open.id] = null;
      out['pins/' + open.id] = null;
      after(k, out, R.nameOf(k.d(), open.id) + ' is off the clock.', home);
    },
    'scope-save': function (el, k) {
      var form = k.form();
      var email = form.email.trim().toLowerCase();
      if (!k.may('setup')) return;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return k.wrong('Fill in the email they sign in with.');
      if (!form.schools.length && !form.own.length) return k.wrong('Pick a school, or their own shifts.');
      var out = {};
      out['schedulers/' + R.emailKey(email)] = { email: email, locs: form.schools, self: form.own.length > 0, setAt: k.S.now() };
      after(k, out, 'Saved: ' + email + '.', scopes);
    },
    'scope-gone': function (el, k) { var out = {}; out['schedulers/' + el.getAttribute('data-key')] = null; if (k.may('setup')) after(k, out, 'Taken away. The schools on their login count again.', scopes); },
    holiday: function (el, k) { var out = {}; out['holidays/' + el.getAttribute('data-day')] = el.getAttribute('data-way') === 'hide' ? { off: true } : null; if (k.may('setup')) after(k, out, 'Holidays saved.', days); },
    'holiday-add': function (el, k) {
      var form = k.form();
      if (!k.may('setup')) return;
      if (!R.isDay(form.day) || !form.name.trim()) return k.wrong('Fill in a day and a name.');
      var out = {};
      out['holidays/' + form.day] = { name: form.name.trim() };
      after(k, out, 'Added: ' + form.name.trim() + '.', days);
    },
    place: function (el, k) {
      var loc = el.getAttribute('data-loc');
      if (!k.may('setup')) return;
      if (!root.navigator.geolocation) return k.wrong('This device does not say where it is.');
      k.wrong('Looking where this device is.');
      root.navigator.geolocation.getCurrentPosition(function (pos) {
        var acc = Math.round(pos.coords.accuracy || 0);
        if (acc > 100) return k.wrong('This device is only sure within ' + acc + ' meters. That is not exact enough. Try it with a phone near a window.');
        var was = (k.d().config || {})[loc] || {};
        var out = {};
        out['config/' + loc] = { lat: pos.coords.latitude, lng: pos.coords.longitude, radiusM: was.radiusM || 150, label: was.label || R.place(loc).short, setAt: k.S.now() };
        after(k, out, R.place(loc).name + ' is set to this spot.', places);
      }, function () { k.wrong('This device did not say where it is. Allow location for this page, then try again.'); }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
    },
  } });
})(typeof window !== 'undefined' ? window : globalThis);
