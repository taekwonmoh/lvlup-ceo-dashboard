/* Time off: ask for days, my requests and my days left. Managers answer, see who is off in a month, and owners and
 * operations see everybody's days. Paid days are written down in the same place as in the classic dashboard. */
(function (root) {
  var R = root.CrmClockRules;
  var desk = root.CrmShiftDesk;
  var STATUS = { pending: 'Waiting for an answer', approved: 'Approved', denied: 'Not approved' };
  var open = null;

  function days(n) { return R.dayCount(n) + (Number(n) === 1 ? ' day' : ' days'); }
  function kind(row) { return row.type === 'pto' ? 'Paid' : 'Unpaid'; }
  function dates(k, row) { return row.start === (row.end || row.start) ? R.dayWords(row.start, k.today()) : R.dayWords(row.start, k.today()) + ' to ' + R.dayWords(row.end, k.today()); }
  function find(k, id) { return R.timeOff(k.d()).filter(function (row) { return row.id === id; })[0] || null; }

  /** The time off of the staff on this side of the CRM. */
  function ofSide(k) { return R.timeOff(k.d()).filter(function (row) { return k.here(R.person(k.d(), row.empId)); }); }

  /* ---- Ask ---- */

  /** `me` asks for themselves. With `forWho` a manager writes down time off for anybody, and it is approved at once. */
  function askDialog(k, me, forWho) {
    var one = me ? R.person(k.d(), me) : {};
    open = { me: me, manager: !!forWho };
    k.ask({ title: forWho ? 'Write down time off' : 'Ask for time off', html: '<div class="sft-form">' +
      (forWho ? k.field('Who', k.select('empId', k.people(R.schedStaff(k.d()), me, 'Pick a person'), me || '', ' data-first')) + '<span class="sft-gap"></span>' : '') +
      k.field('First day', k.input('start', 'date', '', (forWho ? '' : ' data-first') + ' data-set="offdates"')) + k.field('Last day', k.input('end', 'date', '', ' data-set="offdates"')) +
      (forWho || one.fullTime ? k.field('Kind', k.select('type', [['unpaid', 'Unpaid'], ['pto', 'Paid time off']], 'unpaid'), forWho ? 'Paid counts for full-time staff only.' : '') : '') +
      k.field('Note', '<input id="sft-note" name="note" type="text" maxlength="300">') + '</div>' +
      '<p class="sft-hint" id="sft-off-count" aria-live="polite">' + (!forWho && !one.fullTime ? 'Unpaid. Paid time off is for full-time staff.' : '') + '</p>' +
      '<p class="sft-wrong" role="alert" hidden></p>' + k.acts([k.button('close', 'Cancel'), k.button('ask-yes', forWho ? 'Save as approved' : 'Send the request', {}, 'primary')]) });
  }
  /** Says how many days it is, and what is planned on them, while somebody picks. */
  function count(k) {
    var row = k.form();
    var end = root.document.getElementById('sft-end');
    if (R.isDay(row.start) && !row.end) { end.value = row.end = row.start; }
    var box = root.document.getElementById('sft-off-count');
    if (!box || !R.isDay(row.start) || !R.isDay(row.end) || row.end < row.start) return;
    var who = open.manager ? row.empId : open.me;
    var shifts = who ? planned(k, who, row.start, row.end, !open.manager) : [];
    box.textContent = days(R.daysIn(row.start, row.end)) + ', every day of the week counted.' + (shifts.length ? ' ' + (open.manager ? 'They have' : 'You have') + ' shifts: ' + shifts.join(', ') + '.' : '');
  }
  function planned(k, id, from, to, postedOnly) {
    var out = [];
    R.range(from, to).forEach(function (on) { (postedOnly ? R.posted(k.d(), id, on) : R.planned(k.d(), id, on)).forEach(function (shift) { out.push(R.dayWords(on) + ' ' + root.CrmShiftParts.times(shift)); }); });
    return out;
  }

  /* ---- The page ---- */

  function balance(k, one) {
    var p = R.pto(k.d(), one, k.today());
    return { p: p, words: p.allot ? days(Math.max(0, p.left)) + ' left of ' + R.dayCount(p.allot) + (p.left < 0 ? ', ' + days(-p.left) + ' too many' : '') : 'No paid days set' };
  }
  function mineHtml(k, me) {
    var one = R.person(k.d(), me);
    var mine = R.timeOff(k.d()).filter(function (row) { return row.empId === me; }).sort(function (a, b) { return b.start.localeCompare(a.start); });
    var html = '<section class="card sft-card"><h2>My days</h2>';
    if (one.fullTime) {
      var b = balance(k, one);
      html += '<p class="sft-left"><b>' + R.dayCount(Math.max(0, b.p.left)) + '</b> paid ' + (b.p.left === 1 ? 'day' : 'days') + ' left</p><p class="quiet">' + k.esc(R.dayCount(b.p.used) + ' of ' + R.dayCount(b.p.allot) + ' used. The count starts again on ' + R.dayWords(b.p.end, k.today())) + '.</p>';
    } else html += '<p class="quiet">Your time off is unpaid. Paid time off is for full-time staff.</p>';
    html += '<h3>My requests</h3>' + (mine.length ? '<ul class="sft-rows">' + mine.slice(0, k.s.past ? 200 : 6).map(function (row) {
      return '<li class="sft-row"><div><strong>' + k.esc(dates(k, row)) + '</strong><span>' + days(row.days || R.daysIn(row.start, row.end)) + ', ' + kind(row).toLowerCase() + (row.note ? '. ' + k.esc(row.note) : '') + '</span></div><span class="sft-tag is-' + row.status + '">' + (STATUS[row.status] || STATUS.pending) + '</span>' +
        (row.status === 'pending' ? k.button('ask-stop', 'Take back', { id: 'sft-tb-' + row.id, off: row.id }) : '') + '</li>';
    }).join('') + '</ul>' + (mine.length > 6 && !k.s.past ? k.button('set', 'Show all ' + mine.length, { set: 'past', value: '1' }) : '') : '<p class="quiet">You have not asked for time off.</p>');
    return html + '</section>';
  }
  function waiting(k) {
    var rows = ofSide(k).filter(function (row) { return row.status === 'pending'; }).sort(function (a, b) { return a.start.localeCompare(b.start); });
    return '<section class="card sft-card"><h2>Waiting for an answer</h2>' + (rows.length ? '<ul class="sft-rows">' + rows.map(function (row) {
      var one = R.person(k.d(), row.empId);
      var also = clash(k, row);
      var shifts = planned(k, row.empId, row.start, row.end || row.start);
      return '<li class="sft-row tall"><div><strong>' + k.esc(R.nameOf(k.d(), row.empId)) + '</strong><span>' + k.esc(dates(k, row)) + '. ' + days(row.days || R.daysIn(row.start, row.end)) + ', ' + kind(row).toLowerCase() + (row.type === 'pto' ? ' (' + k.esc(balance(k, one).words) + ')' : '') + '</span>' +
        (row.note ? '<span>' + k.esc(row.note) + '</span>' : '') + (shifts.length ? '<span class="sft-warned">Has shifts: ' + k.esc(shifts.slice(0, 6).join(', ')) + (shifts.length > 6 ? ' and ' + (shifts.length - 6) + ' more' : '') + '</span>' : '') +
        (also.length ? '<span class="sft-warned">Also off then: ' + k.esc(also.join(', ')) + '</span>' : '') + '<small>Asked ' + k.esc(row.reqAt ? k.when(row.reqAt) : '') + '</small></div>' +
        k.acts([k.button('off-way', 'Do not approve', { id: 'sft-no-' + row.id, off: row.id, way: 'denied' }), k.button('off-way', 'Approve', { id: 'sft-ok-' + row.id, off: row.id, way: 'approved' }, 'primary')]) + '</li>';
    }).join('') + '</ul>' : '<p class="quiet">Every request has an answer.</p>') + '</section>';
  }
  function clash(k, row) {
    var names = {};
    ofSide(k).forEach(function (one) { if (one.status === 'approved' && one.empId !== row.empId && one.start <= (row.end || row.start) && (one.end || one.start) >= row.start) names[R.nameOf(k.d(), one.empId)] = true; });
    return Object.keys(names);
  }
  function monthHtml(k) {
    var month = k.s.month || k.today().slice(0, 7);
    var first = month + '-01';
    var next = R.addDays(first, 32).slice(0, 7);
    var before = R.addDays(first, -1).slice(0, 7);
    var last = R.addDays(next + '-01', -1);
    var from = R.monday(first);
    var to = R.addDays(R.monday(last), 6);
    var name = R.MON[Number(month.slice(5)) - 1] + ' ' + month.slice(0, 4);
    var all = ofSide(k).filter(function (row) { return row.status !== 'denied' && row.start <= to && (row.end || row.start) >= from; });
    return '<section class="card sft-card"><h2>Who is off</h2><div class="sft-week"><button type="button" class="sft-arrow" id="sft-m-back" data-act="sft-set" data-set="month" data-value="' + before + '" aria-label="The month before">' + k.arrow('left') + '</button><strong>' + name + '</strong><button type="button" class="sft-arrow" id="sft-m-next" data-act="sft-set" data-set="month" data-value="' + next + '" aria-label="The month after">' + k.arrow('right') + '</button></div>' +
      '<div class="sft-month"><div class="names" aria-hidden="true">' + ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (word) { return '<span>' + word + '</span>'; }).join('') + '</div>' + R.range(from, to).map(function (on) {
        var free = R.holiday(k.d(), on);
        var here = all.filter(function (row) { return on >= row.start && on <= (row.end || row.start); });
        if (on.slice(0, 7) !== month) return '<div class="out"></div>';
        return '<div class="' + (on === k.today() ? 'now' : '') + (here.length || free ? '' : ' none') + '"><b><i>' + R.DOW[R.dow(on)] + ' </i>' + Number(on.slice(8)) + '</b>' + (free ? '<small>' + k.esc(free) + '</small>' : '') + here.map(function (row) {
          return '<button type="button" class="' + (row.status === 'approved' ? 'yes' : 'ask') + '" id="sft-c-' + k.esc(row.id) + '-' + on + '" data-act="sft-off-open" data-id="' + k.esc(row.id) + '">' + k.esc(R.nameOf(k.d(), row.empId)) + (row.status === 'approved' ? '' : ' asked') + '</button>';
        }).join('') + '</div>';
      }).join('') + '</div>' + (all.length ? '' : '<p class="sft-key">Nobody is off this month.</p>') + '</section>';
  }
  function everybody(k) {
    var rows = R.staff(k.d()).filter(function (one) { return one.fullTime && k.here(one); });
    return '<section class="card sft-card"><h2>Paid days of full-time staff</h2>' + (rows.length ? '<ul class="sft-rows">' + rows.map(function (one) {
      var b = balance(k, one);
      return '<li class="sft-row"><div><strong>' + k.esc(R.label(one)) + '</strong><span>' + k.esc(b.words) + (b.p.allot ? ', until ' + k.esc(R.dayWords(R.addDays(b.p.end, -1), k.today())) : '') + '</span></div>' + k.button('days', 'See the days', { id: 'sft-d-' + one.id, who: one.id }) + '</li>';
    }).join('') + '</ul>' : '<p class="quiet">Nobody is marked full-time.</p>') + '</section>';
  }
  function holidaysHtml(k) {
    return '<section class="card sft-card"><h2>Paid holidays</h2><ul class="sft-plain">' + R.nextHolidays(k.d(), k.today(), 6).map(function (row) { return '<li><b>' + k.esc(R.dayWords(row.day, k.today())) + '</b> ' + k.esc(row.name) + '</li>'; }).join('') + '</ul></section>';
  }
  function pageHtml(k) {
    var who = k.who();
    var boss = k.may('decide');
    return '<div class="sft-head"><h1>Time off</h1>' + k.acts([boss ? k.button('give', 'Write down time off', { id: 'sft-give' }) : '', who.me ? k.button('ask', 'Ask for time off', { id: 'sft-ask' }, 'primary') : '']) + '</div>' +
      (who.me ? '' : root.CrmShiftParts.unlinked(k)) + (boss ? waiting(k) : '') +
      '<div class="sft-two">' + (who.me ? mineHtml(k, who.me) : '') + holidaysHtml(k) + '</div>' + (boss ? monthHtml(k) : '') + (k.may('hours') ? everybody(k) : '');
  }

  /* ---- One request, from the page or from a striped day in the schedule ---- */

  function one(k, row, spot) {
    var me = k.who().me;
    var boss = k.may('decide');
    open = { id: row.id, spot: spot };
    var html = '<p><b>' + k.esc(dates(k, row)) + '</b><br>' + days(row.days || R.daysIn(row.start, row.end)) + ', ' + kind(row).toLowerCase() + '. ' + (STATUS[row.status] || STATUS.pending) + '.</p>' + (row.note ? '<p>' + k.esc(row.note) + '</p>' : '') +
      '<p class="quiet">' + (row.reqVia === 'schedule' ? 'Written down by a manager' : 'Asked') + (row.reqAt ? ' ' + k.esc(k.when(row.reqAt)) : '') + (row.decidedAt && row.reqVia !== 'schedule' ? '. Answered ' + k.esc(k.when(row.decidedAt)) : '') + '</p>' +
      (row.ptoLogged && boss ? '<p class="sft-hint">' + days(row.days || 1) + ' are counted as paid. Remove or Do not approve gives them back.</p>' : '');
    var may = spot && R.canAdd(k.d(), k.who(), spot.id, '');
    html += k.acts([boss ? k.button('off-drop', 'Remove', { off: row.id }, 'bad') : '', boss && row.status !== 'denied' ? k.button('off-way', 'Do not approve', { off: row.id, way: 'denied' }) : '', boss && row.status !== 'approved' ? k.button('off-way', 'Approve', { off: row.id, way: 'approved' }, 'primary') : '', may ? k.button('off-anyway', 'Add a shift anyway') : '', k.button('close', 'Close')]);
    k.ask({ title: R.nameOf(k.d(), row.empId) + (row.empId === me ? ' (you)' : ''), html: html });
  }

  function decided(k, row, way) {
    var name = R.nameOf(k.d(), row.empId);
    if (way !== 'approved') return name + ' does not have ' + dates(k, row) + ' off.' + (row.ptoLogged ? ' The paid days are given back.' : '');
    return name + ' has ' + dates(k, row) + ' off.' + (row.type === 'pto' && !row.ptoLogged ? ' ' + days(row.days || 1) + ' counted as paid.' : '');
  }
  var acts = {
    ask: function (el, k) { askDialog(k, k.who().me, false); },
    give: function (el, k) { if (k.may('decide')) askDialog(k, '', true); },
    'ask-yes': function (el, k) {
      var row = k.form();
      row.empId = open.manager ? row.empId : open.me;
      var bad = R.askWrong(row);
      if (bad) return k.wrong(bad);
      var one = R.person(k.d(), row.empId);
      if (open.manager && row.type === 'pto' && !one.fullTime) return k.wrong(R.label(one) + ' is not marked full-time, so this can only be unpaid.');
      if (open.manager) k.save(R.giveOff(k.d(), row, k.S.now()), R.label(one) + ' has ' + dates(k, row) + ' off.');
      else k.save(R.askOff(k.d(), row, k.ctx().kiosk ? 'kiosk' : 'dash', k.S.now()), 'Sent. The answer shows here under My requests.');
    },
    'ask-stop': function (el, k) {
      var row = find(k, el.getAttribute('data-off'));
      if (!row || row.status !== 'pending' || row.empId !== k.who().me) { k.draw(); return; }
      k.save(R.dropOff(row), 'Taken back: ' + dates(k, row) + '.');
    },
    'off-open': function (el, k) {
      var row = find(k, el.getAttribute('data-id'));
      if (row) one(k, row, el.getAttribute('data-day') ? { id: el.getAttribute('data-who'), day: el.getAttribute('data-day') } : null);
    },
    'off-way': function (el, k) {
      var row = find(k, el.getAttribute('data-off'));
      if (!row || !k.may('decide')) { k.close(); k.draw(); return; }
      var way = el.getAttribute('data-way');
      k.save(R.decideOff(row, way, k.S.now()), decided(k, row, way));
    },
    'off-drop': function (el, k) {
      var row = find(k, el.getAttribute('data-off'));
      if (row && k.may('decide')) k.save(R.dropOff(row), 'Removed: ' + R.nameOf(k.d(), row.empId) + ', ' + dates(k, row) + '.' + (row.ptoLogged ? ' The paid days are given back.' : ''));
    },
    'off-anyway': function (el, k) {
      var spot = open.spot;
      k.close();
      desk.handle('sft-add', { getAttribute: function (key) { return key === 'data-who' ? spot.id : spot.day; } });
    },
    /** From Add to the schedule, with Time off picked. */
    'off-save': function (el, k) {
      var row = desk.shiftRow(k);
      var ask = { empId: row.id, start: row.offStart, end: row.offEnd, type: row.type, note: row.note };
      var bad = R.askWrong(ask);
      if (bad) return k.wrong(bad);
      if (!k.may('decide')) return;
      k.save(R.giveOff(k.d(), ask, k.S.now()), R.nameOf(k.d(), row.id) + ' has ' + dates(k, ask) + ' off.');
    },
    days: function (el, k) { daysDialog(k, el.getAttribute('data-who')); },
    'days-add': function (el, k) {
      var form = k.form();
      var n = Number(form.days);
      if (!R.isDay(form.date) || !(n > 0) || n > 60) return k.wrong('Fill in a day and how many paid days.');
      k.save(R.addPto(open.id, form.date, n, form.note, k.S.now()), days(n) + ' written down for ' + R.nameOf(k.d(), open.id) + '.');
    },
    'days-drop': function (el, k) {
      var eid = el.getAttribute('data-eid');
      var row = R.ptoRows(k.d(), open.id).filter(function (one) { return one.eid === eid; })[0];
      var changes = {};
      changes['pto/' + open.id + '/' + eid] = null;
      // Without this the request would still say its days are counted.
      if (row && row.fromRequest && find(k, row.fromRequest)) changes['timeoff/' + row.fromRequest + '/ptoLogged'] = null;
      k.save(changes, 'Taken off the list.');
    },
  };

  function daysDialog(k, id) {
    if (!k.may('hours')) return;
    var one = R.person(k.d(), id);
    var b = balance(k, one);
    open = { id: id };
    k.ask({ title: 'Paid days: ' + R.label(one), html: '<p>' + k.esc(b.words) + '. ' + k.esc(k.span(b.p.start, R.addDays(b.p.end, -1))) + '.</p>' +
      '<ul class="sft-rows">' + (R.ptoRows(k.d(), id).map(function (row) {
        return '<li class="sft-row' + (row.date < b.p.start || row.date >= b.p.end ? ' old' : '') + '"><div><strong>' + k.esc(R.dayWords(row.date, k.today())) + ', ' + days(row.days) + '</strong><span>' + k.esc(row.note || '') + '</span></div>' + k.button('days-drop', 'Take off', { eid: row.eid }) + '</li>';
      }).join('') || '<li class="quiet">No paid days written down.</li>') + '</ul>' +
      '<h3>Write down paid days</h3><div class="sft-form">' + k.field('Day', k.input('date', 'date', k.today())) + k.field('How many', k.input('days', 'number', '1', ' min="0.5" max="60" step="0.5"')) + k.field('Note', '<input id="sft-note" name="note" type="text" maxlength="200">') + '</div><p class="sft-wrong" role="alert" hidden></p>' +
      k.acts([k.button('close', 'Close'), k.button('days-add', 'Write down', {}, 'primary')]) });
  }

  desk.add('time-off', { html: pageHtml, acts: acts, sets: { offdates: function (value, k) { count(k); } } });
  root.CrmTimeOffParts = { mineHtml: mineHtml, holidaysHtml: holidaysHtml, dates: dates, days: days, kind: kind, STATUS: STATUS };
})(typeof window !== 'undefined' ? window : globalThis);
