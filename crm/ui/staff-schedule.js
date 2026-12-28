/* Staff schedule: who works when. A week or a day, by school. Add, change, copy, drag, copy last week, post.
 * And My schedule: the posted shifts of the person who is signed in, shifts to cover, and the posted team week. */
(function (root) {
  var R = root.CrmClockRules;
  var desk = root.CrmShiftDesk;
  var esc = null;

  /* ---- What both pages show ---- */

  function times(shift) { return R.shortTime(shift.start) + ' – ' + R.shortTime(shift.end); }
  function place(id) { return R.place(id).short || 'No school'; }
  function shiftWords(shift) { return times(shift) + ', ' + place(shift.loc) + (shift.role ? ', ' + shift.role : ''); }
  /** A shift in the grid. `more` makes it a button. */
  function block(shift, more, notes) {
    var inside = '<strong>' + esc(times(shift)) + '</strong><span>' + esc(place(shift.loc)) + '</span>' + (shift.role ? '<em>' + esc(shift.role) + '</em>' : '') + (notes || '');
    var cls = 'sft-shift at-' + esc(shift.loc || 'none') + (more && more.fresh ? ' fresh' : '');
    return more && more.id ? '<button type="button" class="' + cls + '" id="' + esc(more.id) + '" data-act="sft-shift" data-drag="' + esc(more.key) + '" data-key="' + esc(more.key) + '" aria-label="' + esc(more.words) + '">' + inside + '</button>' : '<div class="' + cls + '">' + inside + '</div>';
  }
  function offBlock(off, conflict, more) {
    var words = R.offWords(off.items);
    var inside = '<strong>Time off</strong><span>' + words + '</span>' + (conflict ? '<em>Also has a shift</em>' : '');
    return more ? '<button type="button" class="sft-away' + (conflict ? ' conflict' : '') + '" data-act="sft-off-open" data-id="' + esc(off.items[0].id) + '" data-who="' + esc(more.id) + '" data-day="' + more.day + '" aria-label="' + esc(more.name + ', time off, ' + words + ', ' + R.dayWords(more.day) + (conflict ? '. Also has a shift.' : '')) + '">' + inside + '</button>' : '<div class="sft-away">' + inside + '</div>';
  }
  function dayHead(k, day) {
    var free = R.holiday(k.d(), day);
    return '<span>' + R.DOW[R.dow(day)] + '</span> <b>' + R.monthDay(day) + '</b>' + (free ? '<small>' + esc(free) + '</small>' : '');
  }
  function onSide(k, shift) { return k.ctx().side === 'both' || !shift.loc || k.schools().some(function (row) { return row.id === shift.loc; }); }

  /* ---- Staff schedule ---- */

  function week(k) { return k.s.week || R.monday(k.today()); }
  function pick(k) {
    if (k.s.loc) return k.s.loc;
    var at = k.ctx().scope;
    var led = k.who().role === 'lead' ? k.who().schools : [];
    return k.schools().some(function (row) { return row.id === at; }) ? at : led.length === 1 && k.schools().some(function (row) { return row.id === led[0]; }) ? led[0] : 'all';
  }
  function day(k) { var days = R.week(week(k)); return days.indexOf(k.s.day) >= 0 ? k.s.day : days.indexOf(k.today()) >= 0 ? k.today() : days[0]; }
  function view(k) { return k.s.view || (k.phone() ? 'day' : 'week'); }

  function cell(k, one, on, look) {
    var d = k.d();
    var who = look.who;
    var shifts = R.planned(d, one.id, on).filter(function (shift) { return look.locs ? look.locs.indexOf(shift.loc) >= 0 : onSide(k, shift); });
    var off = R.offOn(d, one.id, on);
    var name = R.label(one);
    var html = '';
    if (off && off.kind === 'approved') html += offBlock(off, R.planned(d, one.id, on).length > 0, { id: one.id, day: on, name: name });
    shifts.forEach(function (shift) {
      var fresh = (look.posted[one.id] || []).indexOf(R.sig(on, shift)) < 0;
      var key = [one.id, on, shift.sid].join('|');
      var words = name + ', ' + R.dayWords(on) + ', ' + shiftWords(shift) + (fresh ? '. Not posted yet.' : '');
      html += block(shift, R.canEdit(d, who, shift.loc, one.id) ? { id: 'sft-s-' + shift.sid, key: key, words: words, fresh: fresh } : { fresh: fresh });
    });
    if (off && off.kind === 'pending') html += '<button type="button" class="sft-asked" data-act="sft-off-open" data-id="' + esc(off.items[0].id) + '" data-who="' + esc(one.id) + '" data-day="' + on + '">Asked for the day off</button>';
    if (!(off && off.kind === 'approved') && R.canAdd(d, who, one.id, look.loc === 'all' ? '' : look.loc)) html += '<button type="button" class="sft-add" id="sft-a-' + esc(one.id) + '-' + on + '" data-act="sft-add" data-who="' + esc(one.id) + '" data-day="' + on + '" aria-label="Add a shift for ' + esc(name) + ', ' + R.dayWords(on) + '">+</button>';
    return html;
  }

  function look(k) {
    var rec = R.postedWeek(k.d(), week(k));
    var snap = (rec && rec.snap) || {};
    var posted = {};
    Object.keys(snap).forEach(function (id) { posted[id] = Object.keys(snap[id] || {}).map(function (key) { return snap[id][key]; }); });
    return { loc: pick(k), locs: pick(k) === 'all' ? k.locs('all') : [pick(k)], posted: posted, rec: rec, who: k.who() };
  }

  function weekGrid(k, at) {
    var days = R.week(week(k));
    var rows = R.rows(k.d(), days, at.locs);
    if (!rows.length) return '<div class="note">Nobody works at ' + esc(R.place(at.loc).name) + ' yet. Pick All, add a shift there for somebody, and they show here.</div>';
    return '<div class="sft-scroll" data-scroll="grid"><table class="sft-grid"><thead><tr><th scope="col" class="who">Name</th>' +
      days.map(function (on) { return '<th scope="col" class="' + (on === k.today() ? 'now' : '') + (R.holiday(k.d(), on) ? ' free' : '') + '">' + dayHead(k, on) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      rows.map(function (one) {
        var mins = R.weekMins(k.d(), one.id, days);
        return '<tr><th scope="row" class="who"><strong>' + esc(R.label(one)) + '</strong><span class="' + (mins > 2400 ? 'over' : '') + '">' + R.hours(mins) + (mins > 2400 ? ', over 40' : '') + '</span></th>' +
          days.map(function (on) { return '<td data-cell="' + esc(one.id) + '|' + on + '"' + (on === k.today() ? ' class="now"' : '') + '><div>' + cell(k, one, on, at) + '</div></td>'; }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>';
  }
  /** One day. On a phone a list, on a wider screen the hours of the day from left to right. */
  function dayGrid(k, at) {
    var days = R.week(week(k));
    var on = day(k);
    var rows = R.rows(k.d(), days, at.locs);
    if (at.locs) rows = R.schedStaff(k.d()).filter(function (one) { var off = R.offOn(k.d(), one.id, on); return rows.some(function (row) { return row.id === one.id; }) || (off && off.kind === 'approved'); });
    function busy(one) { return R.planned(k.d(), one.id, on).some(function (shift) { return !at.locs || at.locs.indexOf(shift.loc) >= 0; }) ? 0 : 1; }
    rows = rows.slice().sort(function (a, b) { return busy(a) - busy(b); });
    var wide = !k.phone();
    return '<div class="sft-days" role="group" aria-label="Day" data-scroll="days">' + days.map(function (one) {
      return '<button type="button" id="sft-day-' + one + '" class="' + (one === on ? 'on' : '') + (one === k.today() ? ' now' : '') + '" data-act="sft-set" data-set="day" data-value="' + one + '" aria-pressed="' + (one === on) + '">' + dayHead(k, one) + '</button>';
    }).join('') + '</div>' +
      (wide ? '<div class="sft-ruler" aria-hidden="true"><span></span><div>' + [6, 8, 10, 12, 14, 16, 18, 20, 22].map(function (h) { return '<i style="left:' + pos(h * 60) + '%">' + R.shortTime(h + ':00') + '</i>'; }).join('') + '</div></div>' : '') +
      '<ul class="sft-day' + (wide ? ' wide' : '') + '">' + rows.map(function (one) {
        return '<li><div class="who"><strong>' + esc(R.label(one)) + '</strong><span>' + R.hours(R.weekMins(k.d(), one.id, days)) + ' this week</span></div>' +
          (wide ? '<div class="sft-line" aria-hidden="true">' + R.planned(k.d(), one.id, on).filter(function (shift) { return !at.locs || at.locs.indexOf(shift.loc) >= 0; }).map(function (shift) {
            var from = pos(mins(shift.start));
            return '<i class="at-' + esc(shift.loc) + '" style="left:' + from + '%;width:' + Math.max(2, Math.min(100, pos(mins(shift.start) + R.shiftMins(shift))) - from) + '%"></i>';
          }).join('') + '</div>' : '') +
          '<div class="sft-cell" data-cell="' + esc(one.id) + '|' + on + '">' + cell(k, one, on, at) + '</div></li>';
      }).join('') + '</ul>';
  }
  function mins(time) { var at = R.padTime(time).split(':'); return Number(at[0]) * 60 + Number(at[1]) || 0; }
  function pos(at) { return Math.round(Math.max(0, Math.min(100, (at - 360) / 10.2)) * 10) / 10; } // 6 AM to 11 PM

  function status(k, at) {
    var many = R.unposted(k.d(), week(k)).length;
    var may = k.may('post');
    if (!at.rec) return '<p class="sft-state wait"><b>Not posted yet.</b> Staff do not see this week' + (may ? ' until you post it.' : ' until an owner or operations posts it.') + '</p>';
    var when = 'Posted ' + esc(k.when(at.rec.publishedAt)) + '.';
    return many ? '<p class="sft-state wait"><b>' + (many === 1 ? 'Shifts of 1 person' : 'Shifts of ' + many + ' people') + ' changed since it was posted.</b> Staff still see the old week. ' + when + '</p>' : '<p class="sft-state">' + when + ' Staff see this week as it is here.</p>';
  }

  /** A lead answers for the school of the shift: the one it was offered at, and the one it is at now. */
  function mayAnswer(d, who, trade) {
    var shift = R.tradeShift(d, trade);
    return R.canEdit(d, who, trade.loc, trade.empId) && (!shift || R.canEdit(d, who, shift.loc, trade.empId));
  }
  function asksHtml(k) {
    var d = k.d();
    var who = k.who();
    var waiting = R.trades(d).filter(function (row) { return row.status === 'covered' && onSide(k, row) && mayAnswer(d, who, row); });
    var off = R.timeOff(d).filter(function (row) { return row.status === 'pending' && k.here(R.person(d, row.empId)); }).length;
    if (!waiting.length && !off) return '';
    return '<div class="sft-waits">' + waiting.map(function (row) {
      var shift = R.tradeShift(d, row);
      return '<div class="sft-row"><div><strong>' + esc(R.nameOf(d, row.coverBy)) + ' can work for ' + esc(R.nameOf(d, row.empId)) + '</strong><span>' + esc(R.dayWords(row.dateKey, k.today()) + ', ' + shiftWords(row)) + (row.reason ? '. Reason: ' + esc(row.reason) : '') + '</span>' +
        (shift && shift.moved ? '<span class="sft-warned">The shift was changed after that. It is now ' + esc(shiftWords(shift)) + '. Ask ' + esc(R.nameOf(d, row.coverBy)) + ' if they can work it like this. Say yes gives them the shift as it is now.</span>' : '') + '</div>' +
        k.acts([k.button('trade', 'Look for somebody else', { id: 'sft-tn-' + row.id, trade: row.id, way: 'open' }), k.button('trade', 'Say yes', { id: 'sft-ty-' + row.id, trade: row.id, way: 'approved' }, 'primary')]) + '</div>';
    }).join('') + (off ? '<button type="button" class="sft-link" data-act="tab" data-tab="time-off">' + (off === 1 ? '1 time off request is' : off + ' time off requests are') + ' waiting for an answer</button>' : '') + '</div>';
  }

  function schedulePage(k) {
    esc = k.esc;
    var at = look(k);
    var setup = k.may('setup') && desk.setup;
    return '<div class="sft-head"><h1>Staff schedule</h1>' + k.acts([setup ? k.button('setup', 'People and setup', { id: 'sft-setup' }) : '', k.button('copy', 'Copy last week', { id: 'sft-copy' }), k.may('post') ? k.button('post', 'Post this week', { id: 'sft-post' }, 'primary') : '']) + '</div>' +
      asksHtml(k) +
      '<div class="sft-bar">' + k.weekBar('week', week(k)) + k.choice('view', [['week', 'Week'], ['day', 'Day']], view(k), 'Show') + '</div>' + k.chips('loc', pick(k)) + status(k, at) +
      (view(k) === 'week' ? weekGrid(k, at) : dayGrid(k, at)) +
      '<p class="sft-key"><span class="sft-dash"></span> Dashed: not posted yet. <span class="sft-hatch"></span> Striped: approved time off. ' + (k.phone() ? 'Tap a shift to change it.' : 'Drag a shift to another day or person, or press it to change it.') + '</p>';
  }

  /* ---- Add or change a shift ---- */

  function schoolRows(k, id, loc) {
    var at = R.scope(k.d(), k.who());
    var all = k.schools();
    var mineToo = at && at.self && at.self === id;
    var rows = all.filter(function (row) { return !at || mineToo || at.locs.indexOf(row.id) >= 0; });
    if (loc && !rows.some(function (row) { return row.id === loc; })) rows = rows.concat([R.place(loc)]);
    return rows.map(function (row) { return [row.id, row.name]; });
  }
  function roles(k) {
    var seen = {};
    var all = k.d().schedule || {};
    Object.keys(all).forEach(function (id) { Object.keys(all[id] || {}).slice(-30).forEach(function (on) { R.planned(k.d(), id, on).forEach(function (shift) { if (shift.role) seen[shift.role] = (seen[shift.role] || 0) + 1; }); }); });
    return Object.keys(seen).sort(function (a, b) { return seen[b] - seen[a]; }).slice(0, 12);
  }
  /** `was` is the shift as it stands, or null. `row` is what the boxes show. */
  function shiftDialog(k, was, row, keepIt) {
    var d = k.d();
    var there = R.planned(d, row.id, row.day).filter(function (shift) { return !was || shift.sid !== was.sid; });
    var off = R.offOn(d, row.id, row.day);
    var one = R.person(d, row.id);
    var isOff = row.mode === 'off';
    var monday = R.monday(row.day);
    var free = R.week(monday).filter(function (on) { return on !== row.day && R.isOff(d, row.id, on); });
    var days = (row.also || []).filter(function (on) { return free.indexOf(on) < 0; });
    var body = !was && k.may('decide') ? k.choice('mode', [['shift', 'Shift'], ['off', 'Time off']], isOff ? 'off' : 'shift', 'What to add') : '';
    body += '<div class="sft-form">' + k.field('Who', k.select('id', k.people(R.schedStaff(d).filter(function (each) { return each.id === row.id || R.canAdd(d, k.who(), each.id, ''); }), row.id), row.id, ' data-set="form"'));
    if (isOff) {
      body += offFields(k, row, one) + '</div>';
    } else {
      body += k.field('Day', k.input('day', 'date', row.day, ' data-set="form"')) +
        k.field('Start', k.input('start', 'time', row.start, ' step="300" data-first')) + k.field('End', k.input('end', 'time', row.end, ' step="300"')) +
        k.field('School', k.select('loc', schoolRows(k, row.id, row.loc), row.loc)) +
        k.field('What they do, if you want to say it', '<input id="sft-role" name="role" type="text" maxlength="60" list="sft-roles" value="' + k.esc(row.role) + '">') +
        '<datalist id="sft-roles">' + roles(k).map(function (word) { return '<option value="' + k.esc(word) + '">'; }).join('') + '</datalist></div>' +
        (off ? '<p class="sft-warn">' + k.esc(R.label(one)) + (off.kind === 'approved' ? ' has approved time off (' + R.offWords(off.items) + ') on this day.' : ' asked for this day off. Nobody answered yet.') + '</p>' : '') +
        (there.length ? '<p class="sft-hint">Already on this day: ' + k.esc(there.map(shiftWords).join('. ')) + '.</p>' : '') +
        '<fieldset class="sft-also"><legend>The same shift on more days this week</legend>' + R.week(monday).map(function (on) {
          var off = free.indexOf(on) >= 0;
          return '<label><input type="checkbox" name="also" value="' + on + '"' + (on === row.day ? ' disabled checked' : off ? ' disabled' : days.indexOf(on) >= 0 ? ' checked' : '') + '><span' + (off ? ' class="off"' : '') + '>' + R.DOW[R.dow(on)] + (off ? '<small>Time off</small>' : '') + '</span></label>';
        }).join('') + '</fieldset>' + (free.length ? '<p class="sft-hint">' + k.esc(R.label(one) + ' has approved time off on ' + dayList(free)) + '. To add a shift there anyway, press that day in the schedule.</p>' : '');
    }
    body += '<p class="sft-wrong" role="alert" hidden></p>' + k.acts([was ? k.button('shift-drop', 'Delete', {}, 'bad') : '', was ? k.button('shift-copy', 'Make a copy') : k.button('close', 'Cancel'), k.button(isOff ? 'off-save' : 'shift-save', 'Save', {}, 'primary')]);
    open = { was: was, row: row };
    k.ask({ title: was ? 'Change the shift' : 'Add to the schedule', html: body }, keepIt);
  }
  function dayList(list) { return list.map(function (on) { return R.dayWords(on); }).join(' and '); }
  /** The shift as it was when its box opened, against the shift now. Words when somebody else changed or deleted it, or ''. */
  function moved(k, was) {
    var shift = R.planned(k.d(), was.id, was.day).filter(function (row) { return row.sid === was.sid; })[0];
    if (!shift) return 'Somebody deleted or moved this shift while it was open. Close this and look again.';
    return R.sig(was.day, shift) === was.as ? '' : 'Somebody changed this shift while it was open. It is now ' + shiftWords(shift) + '. Close this and look again.';
  }
  var open = null;
  function offFields(k, row, one) {
    return '<span class="sft-gap"></span>' + k.field('First day', k.input('start', 'date', row.offStart || row.day)) + k.field('Last day', k.input('end', 'date', row.offEnd || row.day)) +
      (one.fullTime ? k.field('Kind', k.select('type', [['unpaid', 'Unpaid'], ['pto', 'Paid time off']], row.type || 'unpaid')) : '<p class="sft-hint">Unpaid. Paid time off is for full-time staff.</p>') +
      k.field('Note', '<input id="sft-note" name="note" type="text" maxlength="300" value="' + k.esc(row.note || '') + '">');
  }
  function readShift(k) {
    var form = k.form();
    var row = Object.assign({}, open.row, form);
    if (open.row.mode === 'off') { row.offStart = form.start; row.offEnd = form.end; row.start = open.row.start; row.end = open.row.end; row.day = open.row.day; }
    return row;
  }

  var acts = {
    add: function (el, k) {
      var at = R.scope(k.d(), k.who());
      var id = el.getAttribute('data-who');
      var one = R.person(k.d(), id);
      var picked = pick(k);
      var list = schoolRows(k, id, '').map(function (row) { return row[0]; });
      var loc = picked !== 'all' ? picked : at && at.locs.length && !(at.self === id) ? at.locs[0] : one.loc;
      shiftDialog(k, null, { id: id, day: el.getAttribute('data-day'), start: '16:00', end: '19:00', loc: list.indexOf(loc) >= 0 ? loc : list[0] || 'waunakee', role: '' });
    },
    shift: function (el, k) {
      var key = el.getAttribute('data-key').split('|');
      var shift = R.planned(k.d(), key[0], key[1]).filter(function (row) { return row.sid === key[2]; })[0];
      if (!shift) { k.draw(); return; }
      shiftDialog(k, { id: key[0], day: key[1], sid: key[2], loc: shift.loc, as: R.sig(key[1], shift) }, { id: key[0], day: key[1], start: R.padTime(shift.start), end: R.padTime(shift.end), loc: shift.loc || 'waunakee', role: shift.role || '' });
    },
    'shift-save': function (el, k) {
      var row = readShift(k);
      var who = k.who();
      var was = open.was;
      if (!R.isDay(row.day)) return k.wrong('Pick a day.');
      if (!R.isTime(row.start) || !R.isTime(row.end)) return k.wrong('Fill in a start and an end.');
      if (row.start === row.end) return k.wrong('The end is the same as the start.');
      if (!R.canEdit(k.d(), who, row.loc, row.id)) return k.wrong('Your login changes shifts at ' + (who.schools.map(place).join(', ') || 'no school') + '. Pick one of those schools.');
      if (was && moved(k, was)) return k.wrong(moved(k, was));
      if (was && !R.canEdit(k.d(), who, was.loc, was.id)) return k.wrong('Your login cannot change this shift.');
      var now = k.S.now();
      var changes = R.saveShift(row, was, now);
      var more = (row.also || []).filter(function (on) { return on !== row.day; });
      // Approved while this box was open. The box is drawn again with those days closed.
      var free = more.filter(function (on) { return R.isOff(k.d(), row.id, on); });
      if (free.length) { shiftDialog(k, was, row, true); return k.wrong(R.nameOf(k.d(), row.id) + ' has approved time off on ' + dayList(free) + ' now. Nothing is saved yet. Press Save to save the other days.'); }
      more.forEach(function (on, i) { Object.assign(changes, R.saveShift(Object.assign({}, row, { day: on }), null, now + i + 1)); });
      k.save(changes, R.nameOf(k.d(), row.id) + ', ' + R.dayWords(row.day) + (more.length ? ' and ' + more.length + ' more ' + (more.length === 1 ? 'day' : 'days') : '') + ', ' + times(row) + '. Staff see it when the week is posted.');
    },
    'shift-drop': function (el, k) {
      var row = open.row;
      if (!R.canEdit(k.d(), k.who(), open.was.loc, open.was.id)) return k.wrong('Your login cannot delete this shift.');
      if (moved(k, open.was)) return k.wrong(moved(k, open.was));
      k.save(R.dropShift(open.was), 'Deleted: ' + R.nameOf(k.d(), row.id) + ', ' + R.dayWords(row.day) + ', ' + times(row) + '.');
    },
    'shift-copy': function (el, k) { var row = readShift(k); row.also = []; shiftDialog(k, null, row); },
    copy: function (el, k) { copyDialog(k, pick(k)); },
    'copy-yes': function (el, k) {
      var all = !!el.getAttribute('data-all');
      var got = R.copyWeek(k.d(), k.who(), week(k), copied.locs, k.S.now(), !all);
      // Somebody else copied, added or changed shifts, or approved time off, while this box was open.
      if (seenIn(got) !== copied.was) { copyDialog(k, copied.at, true); return; }
      if (!all) got.many -= got.off.length;
      k.save(got.save, (got.many === 1 ? '1 shift' : got.many + ' shifts') + ' copied. Staff see them when the week is posted.');
    },
    post: function (el, k) {
      if (!k.may('post')) return;
      var ids = R.unposted(k.d(), week(k));
      var some = ids.length;
      k.ask({ title: 'Post ' + k.span(week(k), R.addDays(week(k), 6)), html:
        '<p>Staff see all schools of this week as it is now' + (some ? ', with changes for ' + k.esc(ids.map(function (id) { return R.nameOf(k.d(), id); }).join(', ')) : '. Nothing changed since the last time') + '.</p>' +
        k.field('A note for staff, if you want', '<textarea id="sft-note" name="note" rows="3" maxlength="500"></textarea>') +
        '<p class="sft-hint">Telling means a line on the clock and on My schedule for a week, and a message in Slack.</p>' +
        '<div class="sft-stack">' + (some ? k.button('post-yes', 'Post, and tell the ' + (some === 1 ? '1 person' : some + ' people') + ' with changes', { tell: 'affected' }, 'primary') : '') + k.button('post-yes', 'Post, and tell everybody', { tell: 'all' }, some ? '' : 'primary') + k.button('post-yes', 'Post, and tell nobody', { tell: 'none' }) + k.button('close', 'Cancel') + '</div>' });
    },
    'post-yes': function (el, k) {
      if (!k.may('post')) return;
      var tell = el.getAttribute('data-tell');
      var got = R.post(k.d(), week(k), tell, k.form().note, k.S.now());
      var words = 'Posted ' + k.span(week(k), R.addDays(week(k), 6)) + '.';
      k.save(got.save, got.slack ? '' : words + ' Nobody was told.').then(function (ok) {
        if (!ok || !got.slack) return;
        k.S.slack(got.slack).then(function (res) {
          var missed = (res.missed || []).length ? ' Not on Slack: ' + res.missed.join(', ') + '.' : '';
          k.toast(res.ok ? 'ok' : 'bad', words + (res.ok ? (tell === 'all' ? ' The team was told in Slack.' : ' Told in Slack: ' + (res.sent === 1 ? '1 person.' : (res.sent || 0) + ' people.') + missed) : ' The line on the clock is up, but nothing went to Slack: ' + res.why + '.'));
        });
      });
    },
    trade: function (el, k) {
      var row = R.trades(k.d()).filter(function (one) { return one.id === el.getAttribute('data-trade'); })[0];
      if (!row || row.status !== 'covered') return;
      if (!mayAnswer(k.d(), k.who(), row)) { k.toast('bad', 'Your login cannot answer this.'); return; }
      var shift = R.tradeShift(k.d(), row);
      var way = el.getAttribute('data-way');
      var changes = R.decideTrade(k.d(), row, way, k.S.now());
      if (!changes) { k.toast('bad', 'That shift is not on the schedule any more, so it was not moved. Press Look for somebody else, or leave it.'); return; }
      k.save(changes, way === 'approved' ? R.nameOf(k.d(), row.coverBy) + ' now works ' + R.dayWords(row.dateKey) + ', ' + times(shift) + '. Post the week so everybody sees it.' : 'The shift is open again for somebody else.');
    },
  };
  /* ---- Copy last week ---- */

  var copied = null; // the open box: the school, and what it said about both weeks
  function seenIn(got) { return JSON.stringify([got.many, got.there, got.off]); }
  function copyDialog(k, at, again) {
    var locs = at === 'all' ? k.locs('all') : [at];
    var got = R.copyWeek(k.d(), k.who(), week(k), locs, k.S.now());
    var where = at === 'all' ? '' : ' at ' + R.place(at).name;
    if (!got.many) { if (again) k.close(); k.toast('bad', 'There are no shifts' + where + ' in the week before.'); return; }
    copied = { at: at, locs: locs, was: seenIn(got) };
    var rest = got.many - got.off.length;
    var who = got.off.map(function (row) { return R.nameOf(k.d(), row.id) + ', ' + R.dayWords(row.day); }).filter(function (one, i, all) { return all.indexOf(one) === i; });
    k.ask({ title: 'Copy last week', html: '<p>' + (got.many === 1 ? '1 shift' : got.many + ' shifts') + k.esc(where) + ' from ' + k.esc(k.span(R.addDays(week(k), -7), R.addDays(week(k), -1))) + ' will be added to ' + k.esc(k.span(week(k), R.addDays(week(k), 6))) + '.</p>' +
      (got.there ? '<p class="sft-warn">This week already has ' + (got.there === 1 ? '1 shift' : got.there + ' shifts') + k.esc(where) + '. They stay, so some may be there twice.</p>' : '') +
      (who.length ? '<p class="sft-warn">' + (got.off.length === 1 ? '1 of these shifts is' : got.off.length + ' of these shifts are') + ' on approved time off: ' + k.esc(who.slice(0, 8).join('. ')) + (who.length > 8 ? '. And ' + (who.length - 8) + ' more' : '') + '.</p>' : '') +
      '<p class="sft-wrong" role="alert"' + (again ? '' : ' hidden') + '>' + (again ? 'Somebody else changed the schedule while this was open. Nothing is copied yet. Look at the numbers again.' : '') + '</p>' +
      k.acts([k.button('close', 'Cancel')].concat(who.length ? [k.button('copy-yes', 'Copy all ' + got.many, { all: 1 }), rest ? k.button('copy-yes', 'Copy the other ' + rest, {}, 'primary') : ''] : [k.button('copy-yes', 'Copy ' + (got.many === 1 ? '1 shift' : got.many + ' shifts'), {}, 'primary')])) }, again);
  }

  var sets = {
    mode: function (value, k) { var row = readShift(k); row.mode = value; shiftDialog(k, null, row, true); },
    form: function (value, k) { var row = readShift(k); if (!R.isDay(row.day)) return; shiftDialog(k, open.was, row, true); },
    week: function (value, k) { k.s.week = value; k.s.day = ''; k.draw(); },
  };
  desk.shiftDialog = shiftDialog;
  desk.shiftRow = function (k) { return readShift(k); };
  desk.add('staff-schedule', { html: schedulePage, acts: acts, sets: sets });

  /* ---- Drag a shift: a mouse at once, a finger after holding it a moment ---- */

  root.CrmShiftDrag = function (page, k) {
    var from = null;
    var ghost = null;
    var over = null;
    function at(x, y) { var one = root.document.elementFromPoint(x, y); return one && one.closest ? one.closest('[data-cell]') : null; }
    function stop() {
      if (from) root.clearTimeout(from.timer);
      if (ghost) ghost.remove();
      if (over) over.classList.remove('over');
      root.document.body.classList.remove('sft-dragging');
      from = ghost = over = null;
    }
    function lift(x, y) {
      ghost = from.node.cloneNode(true);
      ghost.removeAttribute('id');
      ghost.className += ' sft-ghost';
      ghost.style.width = from.node.offsetWidth + 'px';
      root.document.body.appendChild(ghost);
      root.document.body.classList.add('sft-dragging');
      move(x, y);
    }
    function move(x, y) {
      ghost.style.transform = 'translate(' + (x - from.dx) + 'px,' + (y - from.dy) + 'px)';
      var next = at(x, y);
      if (next !== over) { if (over) over.classList.remove('over'); over = next; if (over) over.classList.add('over'); }
      var wide = page.querySelector('.sft-scroll');
      if (wide) { var box = wide.getBoundingClientRect(); if (x > box.right - 40) wide.scrollLeft += 12; else if (x < box.left + 160) wide.scrollLeft -= 12; }
    }
    page.addEventListener('pointerdown', function (event) {
      var node = event.target.closest && event.target.closest('[data-drag]');
      if (!node || event.button > 0) return;
      stop();
      var box = node.getBoundingClientRect();
      from = { node: node, key: node.getAttribute('data-drag'), x: event.clientX, y: event.clientY, dx: event.clientX - box.left, dy: event.clientY - box.top, touch: event.pointerType === 'touch', pointer: event.pointerId };
      if (from.touch) from.timer = root.setTimeout(function () { if (from) lift(from.x, from.y); }, 380);
    });
    root.addEventListener('pointermove', function (event) {
      if (!from || event.pointerId !== from.pointer) return;
      if (ghost) { move(event.clientX, event.clientY); return; }
      if (Math.hypot(event.clientX - from.x, event.clientY - from.y) < 7) return;
      if (from.touch) stop(); else lift(event.clientX, event.clientY);
    });
    root.addEventListener('pointerup', function (event) {
      if (!from || event.pointerId !== from.pointer) return;
      var key = from.key.split('|');
      var to = ghost && over ? over.getAttribute('data-cell').split('|') : null;
      var moved = !!ghost;
      stop();
      if (moved) swallow();
      if (!to || (to[0] === key[0] && to[1] === key[1])) return;
      drop(k, { id: key[0], day: key[1], sid: key[2] }, to[0], to[1]);
    });
    root.addEventListener('pointercancel', stop);
    root.addEventListener('keydown', function (event) { if (event.key === 'Escape' && ghost) { stop(); swallow(); } });
    // While a finger holds a shift, the page does not scroll and no menu opens.
    page.addEventListener('touchmove', function (event) { if (ghost) event.preventDefault(); }, { passive: false });
    page.addEventListener('contextmenu', function (event) { if (from && from.touch) event.preventDefault(); });
    /** Letting go is not a press on what is under it. */
    function swallow() {
      function eat(event) { event.stopPropagation(); event.preventDefault(); }
      root.addEventListener('click', eat, { capture: true, once: true });
      root.setTimeout(function () { root.removeEventListener('click', eat, true); }, 60);
    }
  };
  function drop(k, was, id, on) {
    var d = k.d();
    var shift = R.planned(d, was.id, was.day).filter(function (row) { return row.sid === was.sid; })[0];
    if (!shift) return;
    if (!R.canEdit(d, k.who(), shift.loc, was.id) || !R.canEdit(d, k.who(), shift.loc, id)) { k.toast('bad', 'Your login cannot move that shift there.'); return; }
    var off = R.offOn(d, id, on);
    k.save(R.saveShift(Object.assign({}, shift, { id: id, day: on }), was, k.S.now()), R.nameOf(d, id) + ' now has ' + R.dayWords(on) + ', ' + times(shift) + '.' + (off && off.kind === 'approved' ? ' They have approved time off that day.' : ''));
  }
  desk.drop = drop;

  /* ---- My schedule ---- */

  /** Where it is kept that somebody pressed OK. A CRM page is of one login. Many people share the clock, so there each has their own. */
  function seenKey(k, ts, me) { return 'tcNoticeSeen_' + ts + (k.ctx().kiosk ? '_' + me : ''); }
  function noticeHtml(k, me) {
    var row = R.notice(k.d(), k.S.now());
    if (!row || (row.mode === 'affected' && Object.keys(row.affected || {}).map(function (key) { return row.affected[key]; }).indexOf(me) < 0)) return '';
    try { if (root.localStorage.getItem(seenKey(k, row.ts, me))) return ''; } catch (err) { /* private mode */ }
    return '<div class="note sft-new" role="status"><p><b>The schedule for ' + k.esc(row.weekKey ? k.span(row.weekKey, R.addDays(row.weekKey, 6)) : row.label) + ' is up' + (row.mode === 'affected' ? ', and your shifts changed' : '') + '.</b>' + (row.note ? ' ' + k.esc(row.note) : '') + '</p>' + k.button('seen', 'OK', { ts: row.ts }) + '</div>';
  }
  function team(k) {
    var d = k.d();
    var from = k.s.teamWeek || R.monday(k.today());
    var days = R.week(from);
    var picked = k.s.team || (k.schools().some(function (row) { return row.id === k.ctx().scope; }) ? k.ctx().scope : 'all');
    var locs = picked === 'all' ? k.locs('all') : [picked];
    var rec = R.postedWeek(d, from);
    var rows = rec ? R.postedRows(d, days, locs) : [];
    function put(one, on) {
      var off = R.offOn(d, one.id, on);
      return (off && off.kind === 'approved' ? offBlock(off, false) : '') + R.posted(d, one.id, on).filter(function (shift) { return !locs || locs.indexOf(shift.loc) >= 0; }).map(function (shift) { return block(shift); }).join('');
    }
    var html = '<section class="card sft-card"><h2>The team</h2><div class="sft-bar">' + k.weekBar('teamWeek', from) + '</div>' + k.chips('team', picked);
    if (!rec) return html + '<p class="quiet">This week is not posted yet.</p></section>';
    if (!rows.length) return html + '<p class="quiet">Nobody is posted here this week.</p></section>';
    if (k.phone()) {
      return html + days.map(function (on) {
        var here = rows.map(function (one) { return [one, put(one, on)]; }).filter(function (row) { return row[1]; });
        return '<div class="sft-teamday' + (on === k.today() ? ' now' : '') + '"><h3>' + dayHead(k, on) + '</h3>' + (here.length ? here.map(function (row) { return '<div class="sft-teamrow"><strong>' + k.esc(R.label(row[0])) + '</strong><div>' + row[1] + '</div></div>'; }).join('') : '<p class="quiet">Nobody</p>') + '</div>';
      }).join('') + '</section>';
    }
    return html + '<div class="sft-scroll" data-scroll="team"><table class="sft-grid read"><thead><tr><th scope="col" class="who">Name</th>' + days.map(function (on) { return '<th scope="col"' + (on === k.today() ? ' class="now"' : '') + '>' + dayHead(k, on) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      rows.map(function (one) { return '<tr><th scope="row" class="who"><strong>' + k.esc(R.label(one)) + '</strong><span>' + R.hours(R.postedMins(d, one.id, days)) + '</span></th>' + days.map(function (on) { return '<td' + (on === k.today() ? ' class="now"' : '') + '><div>' + put(one, on) + '</div></td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div></section>';
  }
  /** The next two weeks of one person, posted shifts only. The clock shows the same list. */
  function myDays(k, me, give) {
    var d = k.d();
    var days = R.range(k.today(), R.addDays(k.today(), 13));
    var rows = days.map(function (on) {
      var off = R.offOn(d, me, on);
      var free = R.holiday(d, on);
      var able = R.offerable(d, me, on);
      var shifts = R.posted(d, me, on).map(function (shift) {
        var hit = able.filter(function (row) { return R.sig(on, row) === R.sig(on, shift); })[0];
        var asked = R.trades(d).filter(function (row) { return row.empId === me && row.dateKey === on && row.start === shift.start && row.loc === shift.loc && (row.status === 'open' || row.status === 'covered'); })[0];
        return '<div class="sft-mine at-' + k.esc(shift.loc) + '"><div><strong>' + k.esc(times(shift)) + '</strong><span>' + k.esc(R.place(shift.loc).name + (shift.role ? ', ' + shift.role : '')) + '</span></div>' +
          (asked ? '<span class="sft-tag">' + (asked.status === 'open' ? 'Waiting for somebody to take it' : k.esc(R.nameOf(d, asked.coverBy)) + ' can take it. A manager says yes or no') + '</span>' : hit && give ? k.button('offer', 'I cannot work this', { id: 'sft-o-' + hit.sid, who: me, day: on, sid: hit.sid }) : '') + '</div>';
      }).join('');
      if (!shifts && !(off && off.kind === 'approved') && !free) return '';
      return '<li><div class="sft-date"><b>' + k.esc(on === k.today() ? 'Today' : R.dayWords(on, k.today())) + '</b>' + (free ? '<small>' + k.esc(free) + '</small>' : '') + '</div><div>' + (off && off.kind === 'approved' ? offBlock(off, !!shifts) : '') + shifts + '</div></li>';
    }).join('');
    return rows ? '<ul class="sft-list">' + rows + '</ul>' : '<p class="quiet">No shifts are posted for you in the next two weeks.</p>';
  }
  /** Shifts of others that need somebody, and my own that I gave up. */
  function covers(k, me) {
    var d = k.d();
    var open = R.trades(d).filter(function (row) { return row.dateKey >= k.today() && (row.status === 'open' || (row.status === 'covered' && (row.empId === me || row.coverBy === me))); }).sort(function (a, b) { return a.dateKey.localeCompare(b.dateKey) || (a.start || '').localeCompare(b.start || ''); });
    if (!open.length) return '<p class="quiet">Nobody is looking for cover now.</p>';
    return '<ul class="sft-rows">' + open.map(function (row) {
      var own = row.empId === me;
      return '<li class="sft-row"><div><strong>' + k.esc(R.dayWords(row.dateKey, k.today()) + ', ' + times(row)) + '</strong><span>' + k.esc(R.place(row.loc).name) + ', ' + (own ? 'your shift' : 'for ' + k.esc(R.nameOf(d, row.empId))) + (row.reason ? '. ' + k.esc(row.reason) : '') + '</span></div>' +
        (own ? k.button('offer-stop', 'Keep my shift', { id: 'sft-k-' + row.id, trade: row.id }) : row.status === 'open' ? k.button('take', 'I can work this', { id: 'sft-c-' + row.id, trade: row.id }, 'primary') : '<span class="sft-tag">You offered to work this. A manager says yes or no</span>') + '</li>';
    }).join('') + '</ul>';
  }
  function myPage(k) {
    esc = k.esc;
    var me = k.who().me;
    var head = '<div class="sft-head"><h1>My schedule</h1>' + k.acts(['<a class="big" href="' + desk.CLOCK + '" target="_blank" rel="noopener">Clock in or out</a>']) + '</div>';
    if (!me) return head + unlinked(k) + team(k);
    var from = R.monday(k.today());
    return head + noticeHtml(k, me) + '<div class="sft-two"><section class="card sft-card"><h2>My shifts</h2><p class="sft-sums"><span><b>' + R.hours(R.postedMins(k.d(), me, R.week(from))) + '</b> this week</span><span><b>' + R.hours(R.postedMins(k.d(), me, R.week(R.addDays(from, 7)))) + '</b> next week</span></p>' + myDays(k, me, true) + '</section>' +
      '<section class="card sft-card"><h2>Can you cover?</h2>' + covers(k, me) + '</section></div>' + team(k);
  }
  function unlinked(k) {
    return '<div class="note" role="note">Your login is not linked to a name on the staff clock, so your own shifts and days are not here. ' + (k.may('setup') ? 'Open Staff schedule, People and setup, and write your email next to your name.' : 'Ask an owner to write your email (' + k.esc(k.who().email) + ') next to your name on the clock.') + '</div>';
  }

  desk.add('my-schedule', { html: myPage, acts: {
    seen: function (el, k) { try { root.localStorage.setItem(seenKey(k, el.getAttribute('data-ts'), k.who().me), '1'); } catch (err) { /* private mode */ } k.draw(); },
    offer: function (el, k) {
      var on = el.getAttribute('data-day');
      var shift = R.offerable(k.d(), el.getAttribute('data-who'), on).filter(function (row) { return row.sid === el.getAttribute('data-sid'); })[0];
      if (!shift) { k.draw(); return; }
      open = { id: el.getAttribute('data-who'), day: on, shift: shift };
      k.ask({ title: 'Ask somebody to cover', html: '<p>' + k.esc(R.dayWords(on, k.today()) + ', ' + times(shift) + ', ' + R.place(shift.loc).name) + '</p><p class="sft-hint">Everybody sees that this shift needs somebody. It stays your shift until a manager says yes to the person who takes it.</p>' +
        k.field('Why, if you want to say it', '<input id="sft-reason" name="reason" type="text" maxlength="200" data-first>') + k.acts([k.button('close', 'Cancel'), k.button('offer-yes', 'Ask for cover', {}, 'primary')]) });
    },
    'offer-yes': function (el, k) { k.save(R.offer(open.id, open.day, open.shift, k.form().reason, k.S.now()), 'Everybody sees now that this shift needs somebody.'); },
    'offer-stop': function (el, k) {
      var row = R.trades(k.d()).filter(function (one) { return one.id === el.getAttribute('data-trade'); })[0];
      if (row && row.empId === k.who().me) k.save(R.dropTrade(row.id), 'You keep the shift.');
    },
    take: function (el, k) {
      var me = k.who().me;
      var row = R.trades(k.d()).filter(function (one) { return one.id === el.getAttribute('data-trade'); })[0];
      if (!me || !row || row.status !== 'open' || row.empId === me) { k.draw(); return; }
      open = { trade: row };
      var there = R.planned(k.d(), me, row.dateKey);
      k.ask({ title: 'Work this shift?', html: '<p>' + k.esc(R.dayWords(row.dateKey, k.today()) + ', ' + times(row) + ', ' + R.place(row.loc).name + ', for ' + R.nameOf(k.d(), row.empId)) + '</p>' + (there.length ? '<p class="sft-warn">You already work that day: ' + k.esc(there.map(shiftWords).join('. ')) + '.</p>' : '') + '<p class="sft-hint">A manager has to say yes first. Then it is on your schedule.</p>' + k.acts([k.button('close', 'Cancel'), k.button('take-yes', 'I can work this', {}, 'primary')]) });
    },
    'take-yes': function (el, k) {
      var now = R.trades(k.d()).filter(function (one) { return one.id === open.trade.id; })[0];
      if (!now || now.status !== 'open') { k.close(); k.toast('bad', 'Somebody else took that shift first.'); return; }
      k.save(R.cover(now.id, k.who().me, k.S.now()), 'Thank you. A manager will say yes or no.');
    },
  } });

  root.CrmShiftParts = { times: times, place: place, shiftWords: shiftWords, block: block, offBlock: offBlock, myDays: myDays, covers: covers, team: team, unlinked: unlinked, noticeHtml: noticeHtml, use: function (fn) { esc = fn; } };
})(typeof window !== 'undefined' ? window : globalThis);
