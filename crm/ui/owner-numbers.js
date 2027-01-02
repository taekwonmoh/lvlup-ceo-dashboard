/* How we are doing, the morning card, and the four numbers on Billing.
   Every number comes from the server: GET /v1/financials/summary?view=doing, and the billing
   day's own totals. Nothing is added up here that the server already answered, and nothing on
   these screens charges a card or sends a message. */
(function (root) {
  var RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['month', 'This month'], ['last', 'Last month'], ['year', 'This year']];
  var SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var range = 'month';
  var cells = {}; // name -> { key, at, state: 'loading' | 'ready' | 'error', body, message }
  var sheet = null; // { kind: 'joined' | 'left' | 'students' | 'coming' | 'member' | 'run' | 'next', id, all }
  var FRESH = 60000;
  var SHOWN = 60;

  function signedIn(ctx) { return ctx.live && ctx.api && ctx.token ? String(ctx.token() || '') : ''; }
  function day(iso, how) { return iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, how || { month: 'short', day: 'numeric' })) : ''; }
  function count(n, one, many) { return n.toLocaleString('en-US') + ' ' + (n === 1 ? one : many || one + 's'); }
  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); }
  function clock(iso) {
    return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
  }
  function addDays(iso, days) { return new Date(Date.parse(iso + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10); }
  /** "Dec 1-25", or "Dec 28 to Jan 3". */
  function span(days, year) {
    var tail = year ? ', ' + days.through.slice(0, 4) : '';
    if (days.from === days.through) return day(days.from) + tail;
    return (days.from.slice(0, 7) === days.through.slice(0, 7) ? day(days.from) + '-' + Number(days.through.slice(8, 10)) : day(days.from) + ' to ' + day(days.through)) + tail;
  }
  function picked(ctx) {
    var id = ctx.schoolId ? ctx.schoolId() : 'all';
    return SCHOOLS.indexOf(id) >= 0 ? id : '';
  }

  /** The last answer stays on screen while it is asked for again. A failed one waits for "Try again". */
  function load(ctx, name, path, still) {
    var key = signedIn(ctx) + '|' + path;
    var had = cells[name];
    if (had && had.key === key && (had.state !== 'ready' || had.busy || Date.now() - had.at < FRESH)) return had;
    var mine = cells[name] = { key: key, at: Date.now(), state: had && had.key === key ? 'ready' : 'loading', busy: true, body: had && had.key === key ? had.body : null, message: '' };
    ctx.api(path).then(function (res) {
      if (cells[name] !== mine) return;
      var ok = !!(res && res.ok && res.body && (!still || still(res.body)));
      mine.busy = false;
      mine.at = Date.now();
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.refused = !!(res && res.status === 403);
      // An older server answers the plain summary, which has no rows.
      mine.message = ok ? '' : (res && res.ok) ? 'This page needs the newest version of the CRM. Try again in a few minutes.' : (res && res.body && res.body.error && res.body.error.message) || 'These numbers did not load.';
      ctx.render();
    });
    return mine;
  }

  function again(ctx, cell, name) {
    return cell.state === 'loading' ? '<p class="quiet" role="status">Loading.</p>'
      : '<p class="note" role="alert">' + ctx.esc(cell.message) + ' <button type="button" class="textbtn" data-act="on-again" data-name="' + name + '">Try again</button></p>';
  }

  /* ---- How we are doing ---- */

  function change(now, then) {
    var less = now < then;
    var by = then ? Math.round(Math.abs(now - then) / Math.abs(then) * 100) : null;
    if (now === then) return { tone: '', text: 'The same' };
    return { tone: less ? 'down' : 'up', text: by === null ? 'Up from nothing' : by === 0 ? (less ? 'Down' : 'Up') + ' under 1%' : (less ? 'Down ' : 'Up ') + by.toLocaleString('en-US') + '%' };
  }

  function names(ctx, ids) { return ids.map(function (id) { var row = ctx.school(id); return (row && row.name) || id; }).join(', '); }

  /** Today is not over, so it has no full day beside it. Early on the first of a month or on a Monday the longer ranges are only today, too. */
  function onlyToday(view) { return view.now.from === view.now.through && view.now.through === view.today; }

  function comparedHtml(ctx, view, row, field, label) {
    var esc = ctx.esc;
    var with_ = row[field];
    if (!with_) return '<div class="on-cell on-vs" data-label="' + esc(label) + '"><strong class="on-none">No data</strong></div>';
    var moved = onlyToday(view) ? null : change(with_.againstCents, with_.totalCents);
    return '<div class="on-cell on-vs" data-label="' + esc(label) + '"><strong class="tabular">' + esc(ctx.money(with_.totalCents)) + '</strong>' +
      (moved ? '<span class="on-move ' + moved.tone + '">' + esc(moved.text) + '</span>' : '<span class="on-small">whole day</span>') +
      (with_.missing.length ? '<span class="on-small">Without ' + esc(names(ctx, with_.missing)) + '</span>' : '') + '</div>';
  }

  function tap(ctx, kind, row, value, label) {
    return '<div class="on-cell" data-label="' + ctx.esc(label) + '"><button type="button" class="on-num tabular" data-act="on-open" data-kind="' + kind + '" data-id="' + ctx.esc(row.id) + '" aria-label="' + ctx.esc(row.name + ', ' + label + ': ' + value) + '">' + ctx.esc(value) + '</button></div>';
  }

  function rowHtml(ctx, view, row, most) {
    var esc = ctx.esc;
    var month = day(view.toCome.through, { month: 'long' });
    return '<div class="on-row on-' + row.kind + '">' +
      '<div class="on-name"><strong>' + esc(row.name) + '</strong></div>' +
      '<div class="on-cell on-money" data-label="Total collected"><button type="button" class="on-num on-big tabular" data-act="on-open" data-kind="money" data-id="' + esc(row.id) + '" aria-label="' + esc(row.name + ', Total collected: ' + ctx.money(row.totalCents)) + '">' + esc(ctx.money(row.totalCents)) + '</button>' +
        '<span class="on-small">' + esc(ctx.money(row.revenueCents)) + ' revenue</span>' +
        (row.kind === 'school' && most ? '<span class="on-bar" aria-hidden="true"><i style="width:' + Math.max(0, Math.round(row.totalCents / most * 100)) + '%"></i></span>' : '') + '</div>' +
      (view.before ? comparedHtml(ctx, view, row, 'before', view.range === 'week' ? 'Week before' : view.before.from === view.before.through ? 'Day before' : 'Month before') : '') +
      comparedHtml(ctx, view, row, 'lastYear', 'Last year') +
      (row.goalCents ? '<div class="on-cell on-vs" data-label="Goal"><strong class="tabular">' + esc(ctx.money(row.goalCents)) + '</strong><span class="on-small">' + Math.round(row.revenueCents / row.goalCents * 100) + '% there</span></div>' : '') +
      tap(ctx, 'students', row, row.students.toLocaleString('en-US'), 'Students now') +
      tap(ctx, 'joined', row, row.joined.toLocaleString('en-US'), 'Joined') +
      tap(ctx, 'left', row, row.left.toLocaleString('en-US'), 'Left') +
      (row.revenuePerMemberCents === null ? '' : tap(ctx, 'member', row, ctx.money(row.revenuePerMemberCents), 'Revenue per member')) +
      tap(ctx, 'coming', row, ctx.money(row.toComeCents), 'Still to come in ' + month) + '</div>';
  }

  function tableHtml(ctx, view) {
    var esc = ctx.esc;
    var rows = view.schools.concat(view.groups);
    var most = view.schools.reduce(function (n, row) { return Math.max(n, row.totalCents); }, 0);
    var member = rows.some(function (row) { return row.revenuePerMemberCents !== null; });
    var goal = rows.some(function (row) { return row.goalCents; });
    var heads = ['', 'Total collected'].concat(view.before ? [view.range === 'week' ? 'Week before' : view.before.from === view.before.through ? 'Day before' : 'Month before'] : [], ['Last year'], goal ? ['Goal'] : [], ['Students now', 'Joined', 'Left'], member ? ['Revenue per member'] : [], ['Still to come']);
    var by = {};
    view.groups.forEach(function (row) { by[row.id] = row; });
    var brand = function (prefix) { return view.schools.filter(function (row) { return (row.id.indexOf('goninja') === 0) === (prefix === 'goninja'); }); };
    // Everything first, because it is the answer. Then each brand under its own schools.
    var order = (by.all ? [by.all] : []).concat(brand('lvlup'), by.lvlup || [], brand('goninja'), by.goninja || []);
    return '<div class="on-table" style="--on-cols:' + (heads.length - 2) + '"><div class="on-heads" aria-hidden="true">' + heads.map(function (text) { return '<span>' + esc(text) + '</span>'; }).join('') + '</div>' +
      order.map(function (row) { return rowHtml(ctx, view, row, most); }).join('') + '</div>';
  }

  function whenHtml(ctx, view) {
    var beside = [];
    if (view.before) beside.push(span(view.before, view.before.from.slice(0, 4) !== view.now.from.slice(0, 4)));
    beside.push(span(view.lastYear, true));
    if (onlyToday(view)) return '<p class="on-when"><strong>' + ctx.esc(span(view.now)) + ', so far today.</strong> Beside it: the whole of ' + ctx.esc(beside.join(' and of ')) + '.</p>';
    return '<p class="on-when"><strong>' + ctx.esc(span(view.now)) + '</strong>, against ' + ctx.esc(beside.join(' and ')) + '.</p>';
  }

  /** Where the list a number opens cannot add up to it, by how much and why. */
  function gapsHtml(ctx, view) {
    var lines = view.schools.filter(function (row) { return row.listedCents != null && row.listedCents !== row.totalCents; }).map(function (row) {
      var old = row.unlisted || { count: 0, cents: 0 };
      var more = row.listedCents - (row.totalCents - old.cents);
      return '<li><strong>' + ctx.esc(row.name) + '</strong> shows ' + ctx.esc(ctx.money(row.listedCents)) + ' in its list. ' + ctx.esc([
        old.count ? count(old.count, 'older GymDesk shop sale') + ', ' + ctx.money(old.cents) + ', ' + (old.count === 1 ? 'is' : 'are') + ' in the number above and cannot be listed.' : '',
        more > 0 ? ctx.money(more) + ' of GymDesk shop payments with no order is in the list and not in the number above.' : more < 0 ? ctx.money(-more) + ' more is in the number above and not in the list.' : '',
      ].filter(Boolean).join(' ')) + '</li>';
    });
    return lines.length ? '<div class="on-gaps"><p>GymDesk did not match all of its shop sales with a payment, so the list a number opens has a different total here:</p><ul>' + lines.join('') + '</ul></div>' : '';
  }

  function doingPath(ctx, more) {
    var school = picked(ctx);
    return '/v1/financials/summary?view=doing&' + more + (school ? '&scope=' + school : '');
  }

  function html(ctx) {
    var out = '<div class="on-page"><h1>How we are doing</h1>';
    if (!signedIn(ctx)) return out + '<p class="quiet">Sign in to see this.</p></div>';
    out += '<div class="chips on-ranges" role="group" aria-label="Which days">' + RANGES.map(function (row) {
      return '<button type="button" class="chip' + (range === row[0] ? ' on' : '') + '" data-act="on-range" data-range="' + row[0] + '" aria-pressed="' + (range === row[0]) + '">' + row[1] + '</button>';
    }).join('') + '</div>';
    var cell = load(ctx, 'doing', doingPath(ctx, 'range=' + range), function (body) { return body.view === 'doing' && Array.isArray(body.schools); });
    if (cell.state !== 'ready') return out + again(ctx, cell, 'doing') + '</div>';
    var view = cell.body;
    if (!view.schools.length) return out + '<p class="quiet">This login has no school yet.</p></div>';
    var notes = ['Total collected is what families paid, with sales tax and card fees, after refunds. Revenue is before tax and fees.'];
    if (view.schools.concat(view.groups).some(function (row) { return row.revenuePerMemberCents !== null; })) notes.push('Revenue per member is all revenue ' + (view.range === 'month' ? 'so far this month' : 'last month') + ', divided by the students who pay now.');
    if (view.schools.some(function (row) { return !row.lastYear; })) notes.push('No data means the CRM has no payments from that school that far back.');
    notes.push('Students on hold are not under Students now. A student who gave notice is, until the last day.');
    notes.push('A new plan for a student who is already here is not counted under Joined.');
    if (view.schools.length > 1) notes.push(TWICE);
    if (view.goalsSet === false) notes.push('There is no goal here, because goals are not kept in the CRM.');
    return out + whenHtml(ctx, view) + tableHtml(ctx, view) + gapsHtml(ctx, view) +
      '<details class="on-notes"><summary>What these numbers mean</summary><ul><li>' + notes.map(ctx.esc).join('</li><li>') + '</li></ul></details>' + sheetHtml(ctx, view) + '</div>';
  }

  var TWICE = 'A student at two schools is counted at both, so all schools together can be more than Today says.';

  function findRow(view, id) { return view.schools.concat(view.groups).filter(function (row) { return row.id === id; })[0]; }

  function personHtml(ctx, person, facts, amount) {
    var esc = ctx.esc;
    var inside = '<span class="on-person-name"><strong>' + esc(person.name) + '</strong><span class="meta">' + esc(facts.filter(Boolean).join(' · ')) + '</span></span>' + (amount ? '<strong class="tabular">' + esc(amount) + '</strong>' : '');
    return person.memberId ? '<button type="button" class="on-person" data-act="open-member" data-id="' + esc(person.memberId) + '" data-name="' + esc(person.name) + '" data-school="' + esc(person.locationId) + '">' + inside + '</button>' : '<div class="on-person">' + inside + '</div>';
  }

  function sheetHtml(ctx, view) {
    if (!sheet) return '';
    var row = findRow(view, sheet.id);
    if (!row) return '';
    var esc = ctx.esc;
    var many = row.locationIds.length > 1;
    var title = '';
    var total = '';
    var lead = '';
    var list = [];
    var wait = '';
    var here = function (person) { return row.locationIds.indexOf(person.locationId) >= 0; };
    if (sheet.kind === 'joined' || sheet.kind === 'left') {
      title = sheet.kind === 'joined' ? 'Joined' : 'Left';
      list = view.people[sheet.kind].filter(here);
      total = count(list.length, 'student') + ', ' + span(view.now);
      lead = sheet.kind === 'joined' && many ? TWICE : '';
    } else {
      var name = sheet.kind === 'coming' ? 'coming' : 'students';
      var cell = load(ctx, name, doingPath(ctx, 'list=' + name), function (body) { return Array.isArray(body.rows); });
      if (cell.state !== 'ready') wait = again(ctx, cell, name);
      else list = cell.body.rows.filter(here);
      if (sheet.kind === 'coming') {
        title = 'Still to come';
        var cents = list.reduce(function (sum, bill) { return sum + bill.cents; }, 0);
        total = wait ? '' : ctx.money(cents) + ', ' + count(list.length, 'payment');
        var before = list.filter(function (bill) { return bill.before; }).length;
        var unsure = row.locationIds.reduce(function (n, id) { return n + (((cell.body || {}).unsure || {})[id] || 0); }, 0);
        lead = 'Tuition not paid yet and due by ' + day(view.toCome.through) + ', before card fees. Holds, credits, end dates, and planned plan changes are taken into account. ' +
          (before ? count(before, 'payment was', 'payments were') + ' due before today. A card is charged by the next run, and cash or a check is taken at the desk. ' : '') +
          (unsure ? count(unsure, 'more bill waits', 'more bills wait') + ' for an answer first and ' + (unsure === 1 ? 'is' : 'are') + ' not in this amount. ' : '') + 'A payment that failed is under Past due, not here.';
      } else if (sheet.kind === 'member') {
        title = 'Revenue per member';
        list = list.filter(function (person) { return person.pays; });
        total = ctx.money(row.revenuePerMemberCents);
        lead = ctx.money(row.revenueCents) + ' revenue divided by ' + count(row.paying, 'student') + ' who pay' + (row.paying === 1 ? 's' : '') + ' now.' + (row.paying < row.students ? ' ' + count(row.students - row.paying, 'student') + (row.students - row.paying === 1 ? ' trains' : ' train') + ' for free or prepaid and ' + (row.students - row.paying === 1 ? 'is' : 'are') + ' not counted.' : '');
      } else {
        title = 'Students now';
        total = wait ? '' : count(list.length, 'student');
        lead = 'Everybody who trains now. Students on hold are not counted. A student who gave notice is counted until the last day.' + (many ? ' ' + TWICE : '');
      }
    }
    var shown = sheet.all ? list : list.slice(0, SHOWN);
    return sheetBox(ctx, title, row.name, total, lead,
      (wait || (shown.length ? shown.map(function (person) {
        return personHtml(ctx, person, [person.on ? (person.before ? 'was due ' : '') + day(person.on) : '', many ? names(ctx, [person.locationId]) : '', person.plan], person.cents ? ctx.money(person.cents) : '');
      }).join('') : '<p class="quiet">Nobody.</p>')) +
      (list.length > shown.length ? '<button type="button" class="big" data-act="on-all">Show all ' + list.length.toLocaleString('en-US') + '</button>' : ''));
  }

  function sheetBox(ctx, title, place, total, lead, inside) {
    var esc = ctx.esc;
    return '<div class="sheet"><button type="button" class="sheet-back" data-act="on-close" aria-label="Close"></button><div class="panel on-sheet" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
      '<h2>' + esc(title) + '</h2><p class="lede">' + esc(place) + (total ? ' · <strong>' + esc(total) + '</strong>' : '') + '</p>' + (lead ? '<p class="meta">' + esc(lead) + '</p>' : '') +
      inside + '<div class="pipe-actions"><button type="button" class="ghost" data-act="on-close">Close</button></div></div></div>';
  }

  /** Goes to a page by its link. The same link twice still has to open it. */
  function visit(hash) {
    if (root.location.hash === hash) root.dispatchEvent(new root.Event('hashchange'));
    else root.location.hash = hash;
  }

  function openMoney(row, days) {
    if (!root.CrmTransactions || !root.CrmTransactions.show) return;
    root.CrmTransactions.show({ from: days.from, to: days.through, place: row.id === 'all' ? '' : row.id, placeName: row.id === 'all' ? '' : row.name });
    visit('#transactions');
  }

  /* ---- This morning ---- */

  function isMorning(run) { return run.mode === 'live' && run.triggeredBy === 'cron'; }

  function runLines(ctx, id) { return load(ctx, 'run', '/v1/admin/billing/runs/' + encodeURIComponent(id), function (body) { return Array.isArray(body.lines); }); }
  function dayLines(ctx) { return load(ctx, 'day', '/v1/admin/billing/runs/today', function (body) { return Array.isArray(body.lines); }); }

  /** The day's totals for one school, when a school is picked. */
  function dayAtSchool(day, school) {
    if (!school) return day;
    var empty = { chargedCount: 0, chargedCents: 0, declinedCount: 0, errorCount: 0, unconfirmedCount: 0, leftoverCount: 0 };
    return Object.assign({}, empty, (day.schools && day.schools[school]) || {}, { runDate: day.runDate, laterRuns: day.laterRuns, going: day.going });
  }

  /** The run's record for one school, when a school is picked and the run was for more of them. */
  function atSchool(ctx, run, school, many) {
    if (!school || !many) return run;
    var one = runLines(ctx, run.id);
    if (one.state === 'error') return { failed: true };
    if (one.state !== 'ready') return null;
    var mine = { chargedCount: 0, chargedCents: 0, declinedCount: 0, errorCount: 0, unconfirmedCount: 0, leftoverCount: 0, runDate: run.runDate, finishedAt: run.finishedAt };
    one.body.lines.forEach(function (line) {
      if (line.locationId !== school) return;
      var field = { charged: 'chargedCount', declined: 'declinedCount', error: 'errorCount', unconfirmed: 'unconfirmedCount', leftover: 'leftoverCount' }[line.status];
      if (field) mine[field] += 1;
      if (line.status === 'charged') mine.chargedCents += line.totalCents;
    });
    return mine;
  }

  function firstStart(view, school) {
    return view.schools.filter(function (row) { return row.on && !row.paused && row.startOn && (!school || row.locationId === school); }).map(function (row) { return row.startOn; }).sort()[0] || '';
  }

  function link(act, label, more) { return '<button type="button" class="textbtn" data-act="' + act + '"' + (more || '') + '>' + label + '</button>'; }

  /** What the last morning run did, and what the next one will do.
      The Billing run page gives what it has already loaded, and says itself when billing is off or a run stopped. */
  function morningHtml(ctx, given) {
    if (!signedIn(ctx)) return '';
    var esc = ctx.esc;
    var config = given ? given.config : load(ctx, 'config', '/v1/admin/billing/config', function (body) { return !!body.nextRun; });
    var runs = given ? given.runs : load(ctx, 'runs', '/v1/admin/billing/runs?limit=30', function (body) { return Array.isArray(body.runs); });
    var box = function (inside, tone) { return '<section class="card on-morning' + (tone ? ' ' + tone : '') + '" aria-label="This morning">' + inside + '</section>'; };
    if ((given && runs.state !== 'ready') || config.refused || runs.refused) return '';
    if (config.state === 'error' || runs.state === 'error') return box('<p>The morning run could not be read. ' + link('on-again', 'Try again', ' data-name="morning"') + '</p>', 'bad');
    if (config.state === 'loading' || runs.state === 'loading') return box('<p class="quiet" role="status">Looking up this morning.</p>');
    var view = config.body;
    var school = picked(ctx) || (view.schools.length === 1 ? view.schools[0].locationId : '');
    var preview = given ? given.next : load(ctx, 'next', '/v1/admin/billing/preview?on=' + view.nextRun.on + (school ? '&location=' + school : ''), function (body) { return !!body.totals; });
    var run = (runs.body.runs || []).filter(isMorning)[0];
    var dayRun = runs.body.today && runs.body.today.runDate === today() ? runs.body.today : null;
    var now = today();
    var dayRun = runs.body.today && runs.body.today.runDate === now ? runs.body.today : null;
    var stops = (runs.body.stopped || []).filter(function (stop) { return !school || !stop.locationId || stop.locationId === school; });
    var said = !!given;
    var start = firstStart(view, school);
    var parts = [];
    var bad = false;
    var when = '';
    var next = '';
    stops.forEach(function (stop) {
      bad = true;
      if (said) return;
      var left = stop.notReached;
      if (dayRun && stop.runDate === now) left = school ? dayAtSchool(dayRun, school).leftoverCount : dayRun.leftoverCount;
      parts.push('<p class="on-alert" role="alert"><strong>The ' + (stop.triggeredBy === 'cron' ? 'morning run' : 'run') + ' on ' + esc(day(stop.runDate)) + ' stopped early' + (stop.locationId ? ' at ' + esc(names(ctx, [stop.locationId])) : '') + '.</strong> ' + esc(stop.text) +
        (left ? ' ' + esc(count(left, 'payment was', 'payments were')) + ' not reached.' + (stop.turnedOff ? (left === 1 ? ' It is' : ' They are') + ' not charged until billing is turned on again.' : (left === 1 ? ' It waits' : ' They wait') + ' for the next run.') : '') + '</p>');
    });
    var on = view.chargingOn && !!start;
    // The run of today is late a quarter of an hour after its time.
    var due = on && start <= now && view.nextRun.on > now && Date.now() - (Date.parse(view.nextRun.at) - 86400000) > 15 * 60000;
    var paused = view.schools.filter(function (row) { return row.paused && (!school || row.locationId === school); });
    if (!on && said) { /* the page says so right under this */ }
    else if (!on && view.chargingOn && paused.length) parts.push('<p><strong>Payments are paused at ' + esc(names(ctx, paused.map(function (row) { return row.locationId; }))) + '.</strong> Nobody is charged there.</p>');
    else if (!on) parts.push('<p><strong>Automatic billing is off' + (school && view.schools.length > 1 && view.chargingOn ? ' at ' + esc(names(ctx, [school])) : '') + '.</strong> Nobody is charged by itself.</p>');
    else if (due && (!run || run.runDate < now)) {
      bad = true;
      parts.push('<p class="on-alert" role="alert"><strong>This morning’s run did not start.</strong> Nobody was charged by itself today. What was due waits for the next run.</p>');
    } else if (!run && !dayRun && !stops.length) parts.push('<p>The first run is on <strong>' + esc(day(start > view.nextRun.on ? start : view.nextRun.on, { weekday: 'long', month: 'long', day: 'numeric' })) + '</strong>.</p>');
    if (dayRun || run) {
      var did = dayRun ? dayAtSchool(dayRun, school) : atSchool(ctx, run, school, view.schools.length > 1);
      when = dayRun ? (dayRun.laterRuns ? 'Today' : 'This morning') : run.runDate === now ? 'This morning' : day(run.runDate, { weekday: 'long', month: 'short', day: 'numeric' });
      if (!did) parts.push('<p class="quiet" role="status">Looking up this morning.</p>');
      else if (did.failed) parts.push('<p>' + esc(when) + ': what the run did at ' + esc(names(ctx, [school])) + ' could not be read. ' + link('on-again', 'Try again', ' data-name="run"') + '</p>');
      else {
        var also = [];
        var continuing = !!(dayRun && dayRun.continuing && (!school || (did.leftoverCount || dayRun.leftoverCount)));
        if (did.errorCount) also.push(count(did.errorCount, 'did not go through', 'did not go through'));
        if (did.unconfirmedCount) also.push(did.unconfirmedCount + (did.unconfirmedCount === 1 ? ' has' : ' have') + ' no clear answer');
        if (continuing) also.push((did.leftoverCount || dayRun.leftoverCount) + ((did.leftoverCount || dayRun.leftoverCount) === 1 ? ' is' : ' are') + ' still to charge. The run is continuing');
        else if (did.leftoverCount && !stops.length) also.push(did.leftoverCount + (did.leftoverCount === 1 ? ' waits' : ' wait') + ' for the next run');
        var finished = dayRun ? dayRun.finishedAt : run && run.finishedAt;
        var going = dayRun ? dayRun.going : run && !run.finishedAt;
        parts.push('<div class="on-did"><p class="on-did-line"><span class="on-did-when">' + esc(when) + ':</span> <strong>' + esc(did.chargedCount.toLocaleString('en-US')) + ' paid, <span class="tabular">' + esc(ctx.money(did.chargedCents)) + '</span>.</strong> ' +
          (did.declinedCount ? '<strong class="on-declined">' + did.declinedCount.toLocaleString('en-US') + ' declined.</strong>' : 'None declined.') + (also.length ? ' ' + esc(also.join(', ')) + '.' : '') +
          (going ? ' It is still going.' : continuing ? '' : finished ? ' Finished at ' + esc(clock(finished)) + '.' : '') + '</p>' +
          '<div class="on-links">' + (did.chargedCount ? link('on-run', 'See who paid') : '') + (did.declinedCount || did.errorCount ? link('on-fix', 'See payments to fix') : '') + '</div></div>');
      }
    }
    if (on) {
      next = view.nextRun.on === addDays(now, 1) ? 'Tomorrow' : view.nextRun.on === now ? 'Later this morning' : day(view.nextRun.on, { weekday: 'long', month: 'short', day: 'numeric' });
      if (preview.state === 'error') parts.push(said ? '' : '<p>' + esc(next) + ' could not be worked out. ' + link('on-again', 'Try again', ' data-name="next"') + '</p>');
      else if (preview.state === 'loading') parts.push('<p class="quiet" role="status">Working out the next run.</p>');
      else {
        var ready = preview.body.totals;
        var n = ready.readyCount == null ? ready.chargeCount : ready.readyCount;
        var cents = ready.readyCents == null ? ready.totalCents : ready.readyCents;
        parts.push('<div class="on-did"><p class="on-did-line"><span class="on-did-when">' + esc(next) + ':</span> <strong>' + (n ? esc(count(n, 'payment')) + ', <span class="tabular">' + esc(ctx.money(cents)) + '</span>' : 'nobody is due') + '.</strong></p>' +
          (n && Array.isArray(preview.body.lines) ? '<div class="on-links">' + link('on-next', 'Show who') + '</div>' : '') + '</div>');
      }
    }
    var over = sheet && sheet.kind === 'run' && (dayRun || run) ? (dayRun ? daySheet(ctx, school, when, dayRun) : runSheet(ctx, run, school, when)) : sheet && sheet.kind === 'next' && next && preview.state === 'ready' ? nextSheet(ctx, preview.body, school, next) : '';
    return parts.join('') ? box(parts.join(''), bad ? 'bad' : '') + over : '';
  }

  function placeOf(ctx, school) { return school ? names(ctx, [school]) : 'All your schools'; }
  function centsOf(lines) { return lines.reduce(function (sum, line) { return sum + line.totalCents; }, 0); }
  function byName(a, b) { return String(a.memberNames).localeCompare(String(b.memberNames)); }

  function linesHtml(ctx, lines, school, facts) {
    return lines.sort(byName).map(function (line) {
      return personHtml(ctx, { memberId: line.memberId || null, name: line.memberNames || 'Member not known', locationId: line.locationId }, [school ? '' : names(ctx, [line.locationId])].concat(facts(line)), ctx.money(line.totalCents));
    }).join('');
  }

  /** Everybody the run charged, first, and then the ones it could not. The same bills the card counts. */
  function runSheet(ctx, run, school, when) {
    var one = runLines(ctx, run.id);
    if (one.state !== 'ready') return sheetBox(ctx, when, placeOf(ctx, school), '', '', again(ctx, one, 'run'));
    return linesSheet(ctx, one.body.lines, school, when, false);
  }

  /** Everybody charged today, including a later run, a single charge, and a retry. */
  function daySheet(ctx, school, when, dayRun) {
    var one = dayLines(ctx);
    if (one.state !== 'ready') return sheetBox(ctx, when, placeOf(ctx, school), '', '', again(ctx, one, 'day'));
    return linesSheet(ctx, one.body.lines, school, when, !!(dayRun && dayRun.continuing));
  }

  function linesSheet(ctx, lines, school, when, continuing) {
    var mine = lines.filter(function (line) { return !school || line.locationId === school; });
    var of = function (status) { return mine.filter(function (line) { return line.status === status; }); };
    var paid = of('charged');
    return sheetBox(ctx, when, placeOf(ctx, school), count(paid.length, 'payment') + ', ' + ctx.money(centsOf(paid)), 'With card fees.',
      [['Paid', paid], ['Declined', of('declined')], ['Did not go through', of('error')], ['No clear answer yet', of('unconfirmed')], [continuing ? 'Still to charge' : 'Waits for the next run', of('leftover')]].map(function (group) {
        return group[1].length ? '<h3 class="on-group">' + group[0] + ' (' + group[1].length.toLocaleString('en-US') + ')</h3>' + linesHtml(ctx, group[1], school, function (line) { return [line.status === 'charged' ? '' : line.reasonText]; }) : '';
      }).join(''));
  }

  function nextSheet(ctx, body, school, next) {
    var due = body.lines.filter(function (line) { return line.action === 'charge' && !line.blockedBy; });
    return sheetBox(ctx, next, placeOf(ctx, school), count(due.length, 'payment') + ', ' + ctx.money(centsOf(due)), 'Charged by the morning run, with card fees. Nothing is charged from here.',
      linesHtml(ctx, due, school, function (line) { return [line.planName, line.kind === 'retry' ? 'trying again' : '', line.method ? line.method.label : '']; }) +
      '<button type="button" class="big" data-act="on-billing-run">Open Billing run</button>');
  }

  /* ---- The four numbers on Billing ---- */

  /** Drawn from the summary Billing already has. A number the CRM does not have gets no box. */
  function billingTiles(ctx, summary) {
    var tiles = (summary && summary.tiles) || {};
    var esc = ctx.esc;
    var asOf = String(summary.asOf || '');
    var lastKey = asOf.slice(5, 7) === '01' ? (Number(asOf.slice(0, 4)) - 1) + '-12' : asOf.slice(0, 5) + ('0' + (Number(asOf.slice(5, 7)) - 1)).slice(-2);
    var last = (summary.months || []).filter(function (row) { return row.key === lastKey; })[0];
    function tile(label, cents, note, act) {
      var inside = '<span class="meta">' + esc(label) + '</span><span class="price">' + esc(ctx.money(cents)) + '</span>' + (note ? '<span class="on-small">' + esc(note) + '</span>' : '');
      return act ? '<button type="button" class="card on-tile" data-act="' + act + '">' + inside + '</button>' : '<div class="card on-tile">' + inside + '</div>';
    }
    var tax = tiles.salesTax && tiles.cardFees ? tiles.collected.cents + tiles.salesTax.cents + tiles.cardFees.cents : null;
    var due = tiles.pastDue || {};
    var coming = tiles.stillExpected || {};
    return '<div class="tiles money-tiles on-tiles">' +
      tile('Revenue this month', tiles.collected.cents, tax === null ? '' : 'Total collected ' + ctx.money(tax), 'on-month') +
      (last ? tile('Revenue last month', last.collectedCents, day(lastKey + '-01', { month: 'long' })) : '') +
      tile('Still to come', coming.cents || 0, coming.through ? count(coming.count, 'payment') + ' by ' + day(coming.through) + (coming.beforeCount ? ', ' + coming.beforeCount.toLocaleString('en-US') + (coming.beforeCount === 1 ? ' was' : ' were') + ' due before today' : '') +
        (coming.unsureCount ? '. ' + count(coming.unsureCount, 'more waits', 'more wait') + ' for an answer' : '') : 'Tuition due by the end of the month', 'on-coming') +
      // A summary from an older server has no count, and its families are from every year.
      tile('Past due', due.cents || 0, due.count == null ? '' : due.count === 0 ? (coming.beforeCount ? count(coming.beforeCount, 'late payment is', 'late payments are') + ' under Still to come' : coming.unsureCount ? 'Nothing is past due' : 'Nobody owes a payment') : due.families ? count(due.families, 'family', 'families') + ', ' + count(due.count, 'payment') : due.count ? count(due.count, 'payment') : '', 'on-fix') + '</div>' +
      (due.gymdesk && due.gymdesk.count ? '<p class="meta on-gym">Not in Past due: ' + esc(count(due.gymdesk.count, 'payment') + ' GymDesk could not collect in the last 60 days, ' + ctx.money(due.gymdesk.cents)) + '. ' + link('on-fix', 'See them') + '</p>' : '') +
      (sheet && sheet.id === 'billing' ? sheetHtml(ctx, { schools: [{ id: 'billing', name: picked(ctx) ? names(ctx, [picked(ctx)]) : 'All your schools', locationIds: SCHOOLS }], groups: [], toCome: { from: coming.from || asOf, through: coming.through || asOf } }) : '');
  }

  function handle(act, el, ctx) {
    if (act.slice(0, 3) !== 'on-') return false;
    var id = el.getAttribute('data-id') || '';
    if (act === 'on-range') { range = el.getAttribute('data-range') || 'month'; sheet = null; ctx.render(); return true; }
    if (act === 'on-again') {
      var name = el.getAttribute('data-name');
      if (name === 'morning') ['config', 'runs', 'run', 'day', 'next'].forEach(function (one) { delete cells[one]; }); else delete cells[name];
      ctx.render();
      return true;
    }
    if (act === 'on-close') { sheet = null; ctx.render(); return true; }
    if (act === 'on-all') { if (sheet) sheet.all = true; ctx.render(); return true; }
    if (act === 'on-open') {
      var kind = el.getAttribute('data-kind');
      var view = cells.doing && cells.doing.body;
      var row = view && findRow(view, id);
      if (!row) return true;
      if (kind === 'money') { openMoney(row, view.now); return true; }
      sheet = { kind: kind, id: id, all: false };
      ctx.render();
      return true;
    }
    if (act === 'on-month') { openMoney({ id: 'all' }, { from: today().slice(0, 8) + '01', through: today() }); return true; }
    if (act === 'on-coming') { sheet = { kind: 'coming', id: 'billing', all: false }; ctx.render(); return true; }
    if (act === 'on-fix') { visit('#failed-payments'); return true; }
    if (act === 'on-next' || act === 'on-run') { sheet = { kind: act.slice(3), id: '', all: false }; ctx.render(); return true; }
    if (act === 'on-billing-run') { sheet = null; visit('#billing-run'); return true; }
    return true;
  }

  root.CrmOwnerNumbers = {
    html: html, morningHtml: morningHtml, billingTiles: billingTiles, handle: handle,
    /** Somebody changed the billing switches or ran billing, so the card is read again. */
    reload: function () { ['config', 'runs', 'run', 'day', 'next'].forEach(function (name) { delete cells[name]; }); },
  };
})(typeof window !== 'undefined' ? window : globalThis);
