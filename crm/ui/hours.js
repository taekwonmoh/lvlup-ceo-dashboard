/* Hours: forgotten clock-outs, time sheets by week, corrections, and the payroll view with the file for the
 * bookkeeper. The numbers come from the punches of the staff clock and are the same as in the classic dashboard. */
(function (root) {
  var R = root.CrmClockRules;
  var desk = root.CrmShiftDesk;
  var open = null;
  var fix = {};   // times somebody is typing for a forgotten clock-out

  /** A school lead, if they are let in here, sees the people of their schools. Owners and operations see everybody. */
  function sees(k, one) {
    var at = R.scope(k.d(), k.who());
    return k.may('hours') && (!at || (!!one.loc && at.locs.indexOf(one.loc) >= 0));
  }
  function onSide(k, one) { return !one.loc || k.ctx().side === 'both' || k.schools().some(function (row) { return row.id === one.loc; }); }
  function clean(mins) { return (mins / 60).toFixed(2); }

  function missedHtml(k) {
    var rows = R.missed(k.d(), k.S.now()).filter(function (row) { var one = R.person(k.d(), row.id); return sees(k, one) && onSide(k, one); });
    if (!rows.length) return '';
    return '<section class="card sft-card"><h2>Forgotten clock-outs</h2><p class="quiet">These hours count as zero until there is an end time. Ask the person when they left.</p><ul class="sft-rows">' + rows.map(function (row) {
      var key = row.id + '|' + row.day + '|' + row.eid;
      return '<li class="sft-row"><div><strong>' + k.esc(R.nameOf(k.d(), row.id)) + '</strong><span>' + k.esc(R.dayWords(row.day, k.today())) + ', in at ' + R.timeOf(row.inAt) + '</span></div>' +
        '<label class="sft-field sft-inline"><span>Left at</span><input type="time" id="sft-fix-' + k.esc(row.eid) + '" data-set="fix" data-key="' + k.esc(key) + '" value="' + k.esc(fix[key] || '') + '"></label>' + k.button('fix', 'Save', { id: 'sft-fs-' + row.eid, key: key }, 'primary') + '</li>';
    }).join('') + '</ul></section>';
  }

  function week(k) { return k.s.hoursWeek || R.monday(k.today()); }
  function sheet(k) {
    var days = R.week(week(k));
    var people = R.clockStaff(k.d()).filter(function (one) { return sees(k, one) && onSide(k, one); });
    var all = 0;
    var body = people.map(function (one) {
      var sum = 0;
      var cells = days.map(function (on) {
        var at = R.dayHours(k.d(), one.id, on);
        sum += at.mins;
        var star = at.away || at.manual || at.twice;
        var mark = (at.open ? ' open' : '') + (star ? ' mark' : '');
        var lost = at.open && R.missed(k.d(), k.S.now()).some(function (row) { return row.id === one.id && row.day === on; });
        var words = at.open ? (at.mins ? R.hours(at.mins) + ', ' : '') + (lost ? 'no end' : at.mins ? 'in now' : 'In now') : at.mins ? R.hours(at.mins) : '-';
        return '<td><button type="button" class="' + mark + (words === '-' ? ' none' : '') + '" id="sft-h-' + k.esc(one.id) + '-' + on + '" data-act="sft-card" data-who="' + k.esc(one.id) + '" data-day="' + on + '" aria-label="' + k.esc(R.label(one) + ', ' + R.dayWords(on) + ', ' + (words === '-' ? 'no hours' : words) + (at.away ? ', away from school' : '') + (at.manual ? ', time typed by hand' : '') + (at.twice ? ', two punches at the same time' : '')) + '">' + words + (star ? '*' : '') + '</button></td>';
      }).join('');
      all += sum;
      var off = R.ptoDays(k.d(), one.id, days[0], days[6]);
      return '<tr><th scope="row">' + k.esc(R.label(one)) + '</th>' + cells + '<td><b>' + clean(sum) + '</b></td><td>' + (off ? R.dayCount(off) : '') + '</td></tr>';
    }).join('');
    return '<div class="sft-bar">' + k.weekBar('hoursWeek', week(k)) + '</div><div class="sft-scroll" data-scroll="hours"><table class="sft-hours"><thead><tr><th scope="col">Name</th>' + days.map(function (on) { return '<th scope="col">' + R.DOW[R.dow(on)] + ' ' + R.monthDay(on) + '</th>'; }).join('') + '<th scope="col">Hours</th><th scope="col">Paid days off</th></tr></thead><tbody>' + body +
      '<tr class="sum"><th scope="row">Everybody</th>' + days.map(function (on) { return '<td>' + (R.hours(people.reduce(function (n, one) { return n + R.dayHours(k.d(), one.id, on).mins; }, 0))) + '</td>'; }).join('') + '<td>' + clean(all) + '</td><td></td></tr></tbody></table></div>' +
      '<p class="sft-key">Press a day to see or correct it. A star means: clocked away from school, a time typed by hand, or two punches at the same time, which count twice until one is taken away.</p>';
  }

  function presets(k) {
    var now = k.today();
    var from = R.monday(now);
    return { 'this': [from, R.addDays(from, 6)], last: [R.addDays(from, -7), R.addDays(from, -1)], two: [R.addDays(from, -14), R.addDays(from, -1)], month: [now.slice(0, 8) + '01', now] };
  }
  function span(k) { var at = presets(k)['this']; return [k.s.from || at[0], k.s.to || at[1]]; }
  function payroll(k) {
    var at = span(k);
    var now = Object.keys(presets(k)).filter(function (key) { return presets(k)[key].join() === at.join(); })[0] || '';
    var head = '<div class="sft-bar">' + k.choice('period', [['this', 'This week'], ['last', 'Last week'], ['two', 'Last 2 weeks'], ['month', 'This month']], now, 'Days') +
      '<div class="sft-range">' + '<label class="sft-field"><span>From</span><input type="date" id="sft-from" data-set="from" value="' + at[0] + '"></label><label class="sft-field"><span>To</span><input type="date" id="sft-to" data-set="to" value="' + at[1] + '"></label></div></div>';
    if (!R.isDay(at[0]) || !R.isDay(at[1]) || at[1] < at[0]) return head + '<div class="note" role="alert">The last day is before the first day.</div>';
    var rows = R.pay(k.d(), at[0], at[1]).filter(function (row) { return (row.gone ? k.may('hours') && k.who().role !== 'lead' : sees(k, row)) && onSide(k, row); });
    if (!rows.length) return head + '<p class="quiet">Nobody clocked in on these days.</p>';
    var total = 0;
    var body = R.LOCS.map(function (row) { return row.id; }).concat(['']).map(function (loc) {
      var here = rows.filter(function (row) { return (row.loc || '') === loc; });
      if (!here.length) return '';
      var sum = here.reduce(function (n, row) { return n + row.mins; }, 0);
      total += sum;
      return '<tr class="place"><th scope="colgroup" colspan="5">' + k.esc(loc ? R.place(loc).name : 'No school') + '</th></tr>' + here.map(function (row) {
        var off = R.ptoDays(k.d(), row.id, at[0], at[1]);
        var open = 0; var marks = 0;
        row.days.forEach(function (day) { day.punches.forEach(function (one) { if (one.open) open += 1; if (one.away || one.manual) marks += 1; }); });
        return '<tr><th scope="row">' + k.esc(row.gone ? row.name : R.label(R.person(k.d(), row.id))) + '</th><td><b>' + clean(row.mins) + '</b></td><td>' + row.days.length + '</td><td>' + (off ? R.dayCount(off) : '') + '</td><td>' + [open ? '<span class="open">' + open + ' without an end</span>' : '', marks ? '<span class="mark">' + marks + ' to look at</span>' : '', row.twice ? '<span class="mark">' + row.twice + ' at the same time, counted twice</span>' : ''].filter(Boolean).join(', ') + '</td></tr>';
      }).join('') + '<tr class="sum"><th scope="row">' + k.esc(loc ? R.place(loc).name : 'No school') + ' together</th><td>' + clean(sum) + '</td><td></td><td></td><td></td></tr>';
    }).join('');
    return head + '<div class="sft-scroll" data-scroll="pay"><table class="sft-hours pay"><thead><tr><th scope="col">Name</th><th scope="col">Hours</th><th scope="col">Days worked</th><th scope="col">Paid days off</th><th scope="col">Look at</th></tr></thead><tbody>' + body + '<tr class="sum"><th scope="row">Everybody</th><td>' + clean(total) + '</td><td></td><td></td><td></td></tr></tbody></table></div>' +
      (k.ctx().side === 'both' && k.who().role !== 'lead' ? '<div class="sft-acts sft-file">' + k.button('copy-file', 'Copy for a sheet', { id: 'sft-copyfile' }) + k.button('file', 'Save the file', { id: 'sft-file' }, 'primary') + '</div>' : '<p class="sft-key">The file for the bookkeeper has everybody in it. An owner or operations saves it with both sides on the screen.</p>') +
      '<p class="sft-key">Hours only. There is no pay rate in here. A punch without an end counts as zero.</p>';
  }

  function pageHtml(k) {
    return '<div class="sft-head"><h1>Hours</h1>' + k.choice('hours', [['sheet', 'Time sheets'], ['pay', 'Payroll']], k.s.hours, 'Show') + '</div>' + missedHtml(k) + (k.s.hours === 'pay' ? payroll(k) : sheet(k));
  }

  /* ---- One day of one person ---- */

  function now(k, id, on) { return JSON.stringify(R.card(k.d(), id, on)); }
  function card(k, id, on, rows, keepIt) {
    var one = R.person(k.d(), id);
    // `was` is the day as it stood when the box opened, to see whether somebody else changed it meanwhile.
    open = { id: id, day: on, rows: rows, was: keepIt ? open.was : now(k, id, on) };
    k.ask({ title: R.label(one) + ', ' + R.dayWords(on, k.today()), html: (rows.length ? '' : '<p class="quiet">No hours on this day.</p>') + rows.map(function (row, i) {
      return '<div class="sft-card-row' + (row.gone ? ' gone' : '') + '">' + k.field('In', k.input('in' + i, 'time', row.in, row.gone ? ' disabled' : '')) + k.field('Out', k.input('out' + i, 'time', row.out, row.gone ? ' disabled' : '')) + k.button('card-gone', row.gone ? 'Keep' : 'Delete', { at: i }) +
        '<small>' + [row.eid ? '' : 'New', row.eid && !row.out ? 'No end yet' : '', row.wrongClock ? 'The device had the wrong time' : row.away ? 'Away from school' : '', row.twice ? 'At the same time as another one, so it counts twice' : '', row.manual ? 'Typed by hand' : ''].filter(Boolean).join('. ') + '</small></div>';
    }).join('') + '<p class="sft-hint">An end before the start is after midnight. A changed end gets a star.</p><p class="sft-wrong" role="alert" hidden></p>' + k.acts([k.button('card-add', 'Add a line'), k.button('close', 'Cancel'), k.button('card-save', 'Save', {}, 'primary')]) }, keepIt);
  }
  function typed(k) {
    var form = k.form();
    return open.rows.map(function (row, i) { return Object.assign({}, row, form['in' + i] == null ? {} : { in: form['in' + i], out: form['out' + i] }); });
  }

  function saveFile(k) {
    var at = span(k);
    var name = 'hours ' + at[0] + ' to ' + at[1] + '.csv';
    var link = root.document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['\ufeff' + R.csv(k.d(), at[0], at[1])], { type: 'text/csv' }));
    link.download = name;
    link.click();
    root.setTimeout(function () { URL.revokeObjectURL(link.href); }, 5000);
  }

  desk.add('hours', { html: pageHtml, acts: {
    fix: function (el, k) {
      var key = el.getAttribute('data-key');
      var at = key.split('|');
      var row = R.missed(k.d(), k.S.now()).filter(function (one) { return one.id === at[0] && one.eid === at[2]; })[0];
      if (!row || !sees(k, R.person(k.d(), at[0]))) { k.draw(); return; }
      var end = R.endAt(at[1], row.inAt, fix[key]);
      if (!end) { k.toast('bad', 'Fill in the time ' + R.nameOf(k.d(), at[0]) + ' left.'); return; }
      if (end - row.inAt > R.MISSED_HOURS * 3600000 || end > k.S.now()) { k.toast('bad', 'That is not possible: it would be ' + R.hours(Math.round((end - row.inAt) / 60000)) + '. Look at the time again.'); return; }
      delete fix[key];
      k.save(R.fillOut(at[0], at[1], at[2], end, 'manager', k.S.now()), R.nameOf(k.d(), at[0]) + ' worked ' + R.hours(Math.round((end - row.inAt) / 60000)) + ' on ' + R.dayWords(at[1], k.today()) + '.');
    },
    card: function (el, k) { var id = el.getAttribute('data-who'); if (!sees(k, R.person(k.d(), id))) return; card(k, id, el.getAttribute('data-day'), R.card(k.d(), id, el.getAttribute('data-day'))); },
    'card-add': function (el, k) { card(k, open.id, open.day, typed(k).concat([{ in: '', out: '' }]), true); },
    'card-gone': function (el, k) { var rows = typed(k); var i = Number(el.getAttribute('data-at')); if (rows[i].eid) rows[i].gone = !rows[i].gone; else rows.splice(i, 1); card(k, open.id, open.day, rows, true); },
    'card-save': function (el, k) {
      if (now(k, open.id, open.day) !== open.was) return k.wrong('This day changed while it was open: a new punch, or somebody else corrected it. Close this and look again.');
      var got = R.saveCard(k.d(), open.id, open.day, typed(k), k.S.now());
      if (got.wrong) return k.wrong(got.wrong);
      k.save(got.save, 'Saved: ' + R.nameOf(k.d(), open.id) + ', ' + R.dayWords(open.day, k.today()) + '.');
    },
    file: function (el, k) { saveFile(k); },
    'copy-file': function (el, k) { var at = span(k); root.navigator.clipboard.writeText(R.csv(k.d(), at[0], at[1], '\t')).then(function () { k.toast('ok', 'Copied. Paste it into a sheet.'); }, function () { k.toast('bad', 'This browser did not copy it. Use Save the file.'); }); },
  }, sets: {
    fix: function () { /* read below, with the key */ },
    period: function (value, k) { var at = presets(k)[value]; k.s.from = at[0]; k.s.to = at[1]; k.draw(); },
  } });
  // Each box has its own key, so the value is kept while others change the page.
  root.document && root.document.addEventListener && root.document.addEventListener('input', function (event) { var key = event.target && event.target.getAttribute && event.target.getAttribute('data-set') === 'fix' && event.target.getAttribute('data-key'); if (key) fix[key] = event.target.value; }, true);
})(typeof window !== 'undefined' ? window : globalThis);
