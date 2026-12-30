/* Camps, Parent Night Out and Movement Academy on the Go Ninja side: every date with its number of spots, the roster,
 * add a child by hand, and a roster to print. The number is changed right where it is shown.
 * Nobody is ever removed by a lower number. Money, prices and the website are in gn-booking.js, and
 * "Book for a family" is in gn-caller.js. Both show only when the server knows about booking. */
(function (root) {
  var KIND = { summer_week: 'Camp week', no_school_day: 'No-school day', parent_night_out: 'Parent Night Out', movement_academy: 'Movement Academy class' };
  var WEEKDAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
  var MOST_CLASSES = 16; // the same as the server's
  /** A Movement Academy class: one date that meets once a week, with its own ages, price and number of spots. */
  function weekly(s) { return !!s && s.kind === 'movement_academy'; }
  function academy(ctx) { return ctx.kinds.indexOf('movement_academy') >= 0; }
  /** The page of a kind of date: #camps, #nights or #academy. */
  function tabOf(kind) { return kind === 'parent_night_out' ? 'nights' : kind === 'movement_academy' ? 'academy' : 'camps'; }
  function agesOf(s) { return { min: s.minAge == null ? null : s.minAge, max: s.maxAge == null ? null : s.maxAge }; }
  /** "Ages 5 to 6", or that nobody set them. The spaces do not break, so a narrow card keeps the ages together. */
  function agesText(s) { var words = kit().agesWords(agesOf(s)); return words ? words.replace(/^a/, 'A').replace(/ /g, '\u00a0') : 'Ages not set'; }
  /** "6:00 PM to 6:30 PM · Ages 5 to 6". A class whose name starts with those ages already says them once. */
  function classLine(s) {
    var plain = function (words) { return String(words).toLowerCase().replace(/\s*[-–]\s*|\s+to\s+/g, '-').replace(/\s+/g, ' ').trim(); };
    var name = plain(s.name), ages = plain(agesText(s));
    return times(s) + (name.indexOf(ages) === 0 && !/\d/.test(name.charAt(ages.length)) ? '' : ' · ' + agesText(s));
  }
  var PAID = { not_paid: 'Not paid yet', gymdesk: 'Paid in GymDesk', other: 'Paid another way' };
  var PAID_WORDS = Object.assign({ card: 'Paid by card', credit: 'With a free credit' }, PAID); // nobody chooses "by card" or a credit. The payment does that
  var boxes = {};    // the number box of one date, while it is open or just saved
  var onDay = {};    // the day of a camp that is on screen
  var more = {};     // on a phone: the rows that show everything
  var sheet = null;  // add a child, change a sign-up, add a date, cancel a date
  var opener = '';
  var timer = 0;
  var printing = ''; // the date whose list is read again before it is printed
  var weekPages = null; // { id, read, days }: the list of each day of one week, read just now for the paper
  var weekBad = '';  // the date whose week could not be read, so nothing was printed
  var past = false;  // the dates that are over, open or not
  var oldPrint = ''; // the date whose list could not be read again

  function kit() { return root.CrmGnKid; }
  function esc(ctx, words) { return ctx.esc(words); }
  function desk() { return root.CrmGnBooking; }
  function booking(ctx) { return desk() && desk().ready(ctx) ? desk() : null; }
  function site(ctx, s) { return booking(ctx) ? desk().siteHtml(ctx, s) : ''; }

  /* ---- reading ---- */
  function listKey(ctx) { return 'sessions|' + ctx.scope; }
  /** Every date from today on, for the locations on screen. Today uses the same answer. */
  function data(ctx) {
    var q = ctx.side.query().concat(ctx.scope !== 'all' ? ['locationId=' + encodeURIComponent(ctx.scope)] : []);
    return kit().ask(ctx, listKey(ctx), '/v1/goninja/sessions?' + q.join('&'), 'sessions');
  }
  function on(ctx) { var list = (ctx.side.sides() || {}).camps || []; return ctx.locations.some(function (id) { return list.indexOf(id) >= 0; }); }
  function rosterKey(id) { return 'roster|' + id + '|' + (onDay[id] || ''); }
  function roster(ctx, id) { var day = onDay[id]; return kit().ask(ctx, rosterKey(id), '/v1/goninja/sessions/' + encodeURIComponent(id) + (day ? '?on=' + day : ''), 'kids'); }
  function put(session) {
    if (!session) return;
    kit().each('sessions|', function (body) { body.sessions = body.sessions.map(function (row) { return row.id === session.id ? session : row; }); });
    kit().each('roster|' + session.id + '|', function (body) { body.session = session; });
  }
  function daysFrom(on, n) { return new Date(Date.parse(on + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
  /** The dates of the last 60 days, for somebody who may give a child another date after the first one is over. */
  function pastHtml(ctx) {
    var k = kit();
    var from = daysFrom(ctx.today, -60);
    if (!past) return '<div class="gn-more">' + k.button(ctx, 'cd-past', '<span aria-hidden="true">+</span> Dates that are over', { id: 'cd-past', 'aria-expanded': 'false' }, 'gn-more-btn') + '</div>';
    var row = k.ask(ctx, 'past|' + ctx.scope, '/v1/goninja/sessions?' + ctx.side.query().concat(ctx.scope !== 'all' ? ['locationId=' + encodeURIComponent(ctx.scope)] : [], ['from=' + from, 'to=' + daysFrom(ctx.today, -1)]).join('&'), 'sessions');
    var list = row.body ? row.body.sessions.filter(function (s) { return ctx.kinds.indexOf(s.kind) >= 0 && s.to < ctx.today; }).reverse() : [];
    return '<div class="gn-more">' + k.button(ctx, 'cd-past', '<span aria-hidden="true">−</span> Dates that are over', { id: 'cd-past', 'aria-expanded': 'true' }, 'gn-more-btn') +
      (row.state === 'error' ? k.errorHtml(ctx, row.message, 'cd-past-again') : !row.body ? '<p class="quiet" role="status">Loading the dates.</p>' : list.length ? '<ul class="gn-lines">' + list.map(function (s) {
        return '<li><span class="gn-row-words"><strong>' + esc(ctx, s.name) + '</strong><span class="gn-quiet">' + dates(s) + (ctx.locations.length > 1 ? ' · ' + ctx.side.name(s.locationId) : '') + ' · ' + k.plural(s.taken, 'kid') + '</span></span>' + k.button(ctx, 'cd-open', 'Open the list<span class="gn-sr"> of ' + esc(ctx, s.name + ', ' + dates(s)) + '</span>', { 'data-id': s.id, 'data-kind': s.kind }, 'textbtn') + '</li>';
      }).join('') + '</ul>' : '<p class="quiet">No dates in the last 60 days.</p>') + '</div>';
  }
  function reread(id) { kit().stale('sessions|'); kit().stale('past|'); kit().stale('roster|' + id + '|'); }

  /* ---- words ---- */
  function dates(s, long) {
    var k = kit();
    var how = long ? { weekday: 'long', month: 'long', day: 'numeric' } : { month: 'short', day: 'numeric' };
    if (s.from === s.to) return k.dayText(s.from, long ? how : { weekday: 'short', month: 'short', day: 'numeric' });
    var month = { month: long ? 'long' : 'short', day: 'numeric' };
    var range = k.dayText(s.from, month) + ' – ' + (s.from.slice(0, 7) === s.to.slice(0, 7) ? k.dayText(s.to, { day: 'numeric' }) : k.dayText(s.to, month));
    if (!weekly(s)) return range;
    // "Mondays, Jan 11 – Mar 1 (8 classes)", so nobody reads a class as eight weeks in a row.
    var list = s.days || [];
    var day = list.length ? new Date(list[0].on + 'T12:00:00Z').getUTCDay() : -1;
    var same = list.every(function (one) { return new Date(one.on + 'T12:00:00Z').getUTCDay() === day; });
    return (same && list.length > 1 ? WEEKDAYS[day] + ', ' : '') + range + ' (' + k.plural(list.length, 'class', 'classes').replace(' ', '\u00a0') + ')';
  }
  function times(s) {
    var day = (s.days || [])[0] || {};
    return timeSet(s) ? kit().clock(day.start) + ' to ' + kit().clock(day.end) : day.start ? 'Starts at ' + kit().clock(day.start) + '. The end is not set yet' : 'Time not set yet';
  }
  function timeSet(s) { var day = (s.days || [])[0] || {}; return !!(day.start && day.end); }
  /** The same words as the server's, for a number that is not saved yet. */
  function wordsFor(taken, spots) {
    if (taken > spots) return kit().plural(taken, 'kid') + (taken === 1 ? ' is' : ' are') + ' signed up. Nobody is removed. Sign-up is closed.';
    return taken === spots ? 'Full. Sign-up is closed.' : '';
  }
  function wordsHtml(ctx, s) {
    var shut = s.signUp !== 'open';
    return '<p class="gn-words' + (shut ? ' shut' : '') + '">' + (shut ? ctx.icon('alert') : '') + '<span>' + esc(ctx, s.words) + '</span></p>';
  }
  function missingHtml(ctx, s) {
    var m = s.missing || {};
    var list = [[m.allergies, 'allergies'], [m.pickup, 'pickup'], [m.waiver, 'waiver']].filter(function (row) { return row[0] > 0; });
    return list.length ? '<p class="gn-quiet">Nothing on file yet: ' + list.map(function (row) { return row[1] + ' for ' + kit().plural(row[0], 'kid'); }).join(', ') + '</p>' : '';
  }

  /* ---- the number of spots ----
   * `at` is where the box is: "l" on a list, "r" on a roster. Each has its own box. */
  function spotsHtml(ctx, s, at) {
    var key = at + '-' + s.id;
    var box = boxes[key];
    var share = s.spots > 0 ? Math.min(100, Math.round(s.taken / s.spots * 100)) : 100;
    var bar = '<span class="gn-bar" aria-hidden="true"><i style="width:' + share + '%"></i></span>';
    var fixed = s.status !== 'on' || s.to < ctx.today;
    if (box && box.open && !fixed) {
      var typed = /^\d+$/.test(box.text.trim()) ? Number(box.text) : null;
      var warn = typed != null && typed <= 500 ? wordsFor(s.taken, typed) : '';
      return '<div class="gn-spots-box"><label for="cd-spots-' + key + '">Number of spots<span class="gn-sr"> for ' + esc(ctx, s.name + ', ' + dates(s)) + '</span></label>' +
        '<div class="gn-spots-row"><input id="cd-spots-' + key + '" data-select data-fresh type="text" inputmode="numeric" pattern="[0-9]*" maxlength="3" autocomplete="off" enterkeyhint="done" value="' + esc(ctx, box.text) + '" aria-describedby="cd-warn-' + key + '">' +
        kit().button(ctx, 'cd-save', box.saving ? 'Saving' : 'Save', { id: 'cd-save-' + key, 'data-key': key, disabled: box.saving }, 'big primary') + kit().button(ctx, 'cd-cancel', 'Cancel', { 'data-key': key, disabled: box.saving }, 'big') + '</div>' +
        '<div id="cd-warn-' + key + '" aria-live="polite">' + (warn ? '<p class="gn-words shut">' + ctx.icon('alert') + '<span>' + warn + '</span></p>' : '') + '</div>' +
        (box.bad ? '<p class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + esc(ctx, box.bad) + '</span></p>' : '') + '</div>';
    }
    var words = '<b>' + s.taken + ' of ' + s.spots + '</b> kids';
    return '<div class="gn-spots-shown">' + (fixed ? '<span class="gn-spots still">' + words + '</span>'
      : '<button type="button" class="gn-spots" id="cd-n-' + key + '" data-act="cd-spots" data-key="' + key + '" data-id="' + s.id + '" aria-label="' + s.taken + ' of ' + s.spots + ' kids. Change the number of spots for ' + esc(ctx, s.name + ', ' + dates(s)) + '"><span>' + words + '</span><span class="gn-change">Change</span></button>') +
      bar + wordsHtml(ctx, s) + (booking(ctx) ? desk().keptHtml(s) : '') + (box && box.done ? '<p class="gn-done" role="status">' + ctx.icon('check') + '<span>' + esc(ctx, box.done) + '</span></p>' : '') + '</div>';
  }
  function changed(change) { return 'Changed from ' + change.from + ' to ' + change.to + ' by ' + change.by + ', ' + kit().clockOf(change.at) + '.'; }
  function sessionOf(ctx, id) {
    var found = null;
    kit().each('sessions|', function (body) { body.sessions.forEach(function (row) { if (row.id === id) found = row; }); });
    kit().each('roster|' + id + '|', function (body) { if (body.session.id === id) found = body.session; });
    return found;
  }
  function saveSpots(ctx, key) {
    var box = boxes[key];
    if (!box || box.saving) return;
    var text = box.text.trim();
    if (!/^\d+$/.test(text) || Number(text) > 500) { box.bad = 'Type a whole number from 0 to 500.'; ctx.side.focusOn('cd-spots-' + key); ctx.render(); return; }
    var next = Number(text);
    if (next === box.was && !box.unsure) { delete boxes[key]; ctx.side.focusOn('cd-n-' + key, true); ctx.render(); return; }
    box.saving = true;
    box.bad = '';
    ctx.render();
    kit().send(ctx, '/v1/goninja/sessions/' + encodeURIComponent(box.id) + '/spots', { method: 'POST', body: { was: box.was, spots: next } }).then(function (res) {
      if (boxes[key] !== box) return;
      box.saving = false;
      if (res && res.ok && res.body && res.body.session) {
        put(res.body.session);
        kit().each('roster|' + box.id + '|', function (body) { if (res.body.change) body.changes = [res.body.change].concat(body.changes || []); });
        boxes[key] = { id: box.id, open: false, done: res.body.change ? changed(res.body.change) : 'Saved. The number is ' + res.body.session.spots + '.' };
        ctx.side.focusOn('cd-n-' + key, true);
      } else if (kit().silent(res)) {
        box.unsure = true;
        box.bad = kit().UNSURE + ' Press Save again. It will not save twice.';
        ctx.side.focusOn('cd-spots-' + key);
      } else {
        // Somebody else changed it first. What was typed stays, and the next Save is against the new number.
        if (kit().codeOf(res) === 'changed' && res.body.session) { put(res.body.session); box.was = res.body.session.spots; box.unsure = false; }
        else if (res.body && res.body.session) put(res.body.session);
        box.bad = kit().said(res, 'This was not saved. Try again.');
        ctx.side.focusOn('cd-spots-' + key);
      }
      ctx.render();
    });
  }

  /* ---- the list ---- */
  function titleButton(ctx, s, words, open) {
    return '<button type="button" class="gn-name" id="cd-open-' + s.id + '" data-act="cd-open" data-id="' + s.id + '" data-kind="' + s.kind + '"' + (open ? ' aria-current="true"' : '') + '>' + words + '</button>';
  }
  function card(ctx, s, open, both) {
    return '<li class="gn-week' + (open ? ' on' : '') + (s.status !== 'on' ? ' off' : '') + '">' + titleButton(ctx, s, esc(ctx, s.name), open) +
      '<span class="gn-quiet">' + dates(s) + (both ? ' · ' + ctx.side.name(s.locationId) : '') + '</span>' +
      (weekly(s) ? '<span class="gn-quiet">' + esc(ctx, classLine(s)) + '</span>' : '') + site(ctx, s) + spotsHtml(ctx, s, 'l') +
      kit().button(ctx, 'cd-open', 'Open the list<span class="gn-sr"> of ' + esc(ctx, s.name + ', ' + dates(s)) + '</span>', { 'data-id': s.id, 'data-kind': s.kind }, 'textbtn') + '</li>';
  }
  function campList(ctx, sessions, openId) {
    var both = ctx.locations.length > 1;
    return ctx.locations.map(function (place) {
      // What comes first is first, so nobody scrolls past the summer to reach tomorrow's camp.
      var kinds = sessions.filter(function (s) { return s.locationId === place; }).map(function (s) { return s.kind; });
      return kinds.filter(function (kind, i) { return kinds.indexOf(kind) === i; }).map(function (kind) {
        var list = sessions.filter(function (s) { return s.locationId === place && s.kind === kind; });
        return '<section class="gn-group"><h2>' + (both ? ctx.side.name(place) + ': ' : '') + (kind === 'summer_week' ? 'camp weeks' : kind === 'movement_academy' ? 'classes' : 'no-school days').replace(/^./, function (first) { return both ? first : first.toUpperCase(); }) + '</h2><ul class="gn-weeks">' +
          list.map(function (s) { return card(ctx, s, s.id === openId, false); }).join('') + '</ul></section>';
      }).join('');
    }).join('');
  }
  function nightList(ctx, sessions, openId) {
    var both = ctx.locations.length > 1;
    return '<section class="gn-card gn-next"><h2>' + (sessions.length > 1 ? 'All dates' : 'Dates') + '</h2><ul class="gn-dates">' + sessions.map(function (s) {
      return '<li class="' + (s.id === openId ? 'on' : '') + '"><div class="gn-date">' + titleButton(ctx, s, dates(s), s.id === openId) + '<span class="gn-quiet">' + times(s) + (both ? ' · ' + ctx.side.name(s.locationId) : '') + '</span>' + site(ctx, s) + '</div>' + spotsHtml(ctx, s, 'l') + '</li>';
    }).join('') + '</ul></section>';
  }

  /** Too narrow for the list beside or above a roster: one of them at a time. */
  function narrow() { return !!root.matchMedia && !root.matchMedia('(min-width: 900px)').matches; }

  function page(ctx) {
    var k = kit();
    var night = ctx.kinds.indexOf('parent_night_out') >= 0;
    var classes = academy(ctx);
    var name = night ? 'Parent Night Out' : classes ? 'Movement Academy' : 'Camps';
    var where = ctx.locations.map(ctx.side.name).join(' and ');
    if (!on(ctx)) return '<div class="gn-head"><div><h1>' + name + '</h1></div></div><div class="gn-empty"><p>' + name + (night || classes ? ' is' : ' are') + ' not turned on for ' + where + ' yet.</p></div>';
    if (ctx.ui.gnOpen === 'book' && root.CrmGnCaller && desk()) return root.CrmGnCaller.page(ctx);
    var row = data(ctx);
    var openId = ctx.ui.gnOpen || '';
    var body = row.body;
    var head = '<div class="gn-head' + (openId ? ' behind' : '') + '"><div><h1>' + name + '</h1><p class="lede"' + (body ? '' : ' role="status"') + '>' + where + (body || row.state === 'error' ? '' : classes ? '. Loading the classes.' : '. Loading the dates.') + '</p></div>' +
      (body && (body.may.addDate || caller(ctx)) ? '<div class="gn-head-acts">' + (body.may.addDate ? k.button(ctx, 'cd-date', classes ? 'Add a class' : 'Add a date', { id: 'cd-date' }, caller(ctx) ? 'big' : 'big primary') : '') + (caller(ctx) ? k.button(ctx, 'gc-open', 'Book for a family', { id: 'gc-open' }, 'big primary') : '') + '</div>' : '') + '</div>' + (row.message && body ? '<p class="gn-old" role="status">' + esc(ctx, row.message) + '</p>' : '');
    if (row.state === 'error') return head + k.errorHtml(ctx, row.message, 'cd-retry');
    if (!body) return head + '<div class="gn-wait" aria-hidden="true"><i></i><i></i><i></i></div>';
    if (booking(ctx)) head += '<div class="gn-booking' + (openId ? ' behind' : '') + '">' + desk().lookHtml(ctx) + (desk().creditsHtml && !classes ? desk().creditsHtml(ctx, night) : '') + desk().panelHtml(ctx) + '</div>';
    var sessions = body.sessions.filter(function (s) { return ctx.kinds.indexOf(s.kind) >= 0; });
    var after = booking(ctx) && body.may.addDate && !openId ? pastHtml(ctx) : '';
    if (!sessions.length && !openId) return head + '<div class="gn-empty"><p><strong>' + (classes ? 'No classes yet.' : 'No dates yet.') + '</strong></p><p>' + (classes ? (body.may.addDate ? 'Press Add a class. A class meets once a week, and has its own ages, price and number of spots.' : 'An owner or a manager adds the classes.')
      : body.may.addDate ? 'Press Add a date. Every date starts with 40 spots.' : 'An owner or a manager adds the dates.') + '</p></div>' + after;
    // The next date is open already, as long as there is room for it beside or under the list.
    // Tonight's children come before the other dates on every screen.
    var wide = !narrow();
    var first = sessions.filter(function (s) { return s.status === 'on'; })[0];
    var shown = openId || (first && (wide || (night && (first.from === ctx.today || first.late))) ? first.id : '');
    var open = shown ? rosterHtml(ctx, shown, night, !!openId) : '';
    var tonight = night && shown && sessions.some(function (s) { return s.id === shown && (s.from === ctx.today || s.late); });
    return head + '<div class="gn-camps' + (night ? ' nights' : '') + (tonight ? ' tonight' : '') + (openId ? ' chosen' : '') + '">' + (night ? open + '<div class="gn-list">' + nightList(ctx, sessions, shown) + '</div>' : '<div class="gn-list">' + campList(ctx, sessions, shown) + '</div>' + open) + '</div>' + after;
  }

  function caller(ctx) { return !!(booking(ctx) && root.CrmGnCaller && desk().mayBook(ctx)); }

  /* ---- one roster ---- */
  function how(ctx, body, row) {
    return { program: 'session', spotId: row.spotId, canCheckIn: body.canCheckIn === true, canPickUp: body.canPickUp, changed: function (visit) {
      // The list may have been read again meanwhile, so the child is looked up in the one on the screen.
      body = kit().kept(rosterKey(body.session.id)) || body;
      body.kids.forEach(function (one) { if (one.spotId === row.spotId) one.kid.visit = visit; });
      var rows = body.kids.map(function (one) { return one.kid.visit; }).filter(Boolean);
      // After midnight: who of last night is still here.
      if (body.session.late && !body.session.here) put(Object.assign({}, body.session, { late: rows.filter(function (v) { return !v.leftAt; }).length }));
      if (body.session.here) put(Object.assign({}, body.session, { here: { in: rows.filter(function (v) { return !v.leftAt; }).length, pickedUp: rows.filter(function (v) { return v.leftAt; }).length } }));
    } };
  }
  /** Each location is another company, so a waiver signed for one does not count at the other. */
  function waiverElsewhere(ctx, kid) {
    var at = kid.waiver && kid.waiver.at;
    var other = Object.keys(kid.waivers || {}).filter(function (id) { return at && id !== at && kid.waivers[id].on; })[0];
    return other ? 'Signed for ' + ctx.side.name(other) + ', not for ' + ctx.side.name(at) : '';
  }
  function waiverHtml(ctx, kid, cell) {
    var w = kid.waiver || {};
    return w.on ? '<span class="gn-tag ok">' + ctx.icon('check') + (cell ? 'Signed ' : 'Waiver signed ') + kit().dayText(w.on) + '</span>' : '<span class="gn-tag warn">' + ctx.icon('alert') + (cell ? '' : 'Waiver: ') + esc(ctx, kit().waiverTold(kid) || w.note || waiverElsewhere(ctx, kid) || 'Nothing on file') + '</span>';
  }
  function paidHtml(ctx, row) {
    var paid = row.paid;
    if (!paid) return '';
    if (paid.how === 'card' && desk()) return desk().paidHtml(ctx, row);
    return '<span>' + (PAID_WORDS[paid.how] || 'Not paid yet') + (paid.cents != null && paid.how !== 'not_paid' ? ', ' + ctx.money(paid.cents) : '') + '</span>' + (paid.note ? '<span class="gn-quiet">' + esc(ctx, paid.note) + '</span>' : '');
  }
  function asksHtml(ctx, row) { return row.payment && row.payment.asked ? '<span class="gn-tag warn">' + ctx.icon('alert') + 'Asks to move</span>' : ''; }
  function childActs(ctx, body, row, table) {
    var name = '<span class="gn-sr"> ' + esc(ctx, kit().fullName(row.kid)) + '</span>';
    return '<span class="gn-acts">' + kit().sameButton(ctx, row.kid, body.may, row.spotId) + (booking(ctx) && desk().askButton ? desk().askButton(ctx, row.kid, name) : '') + (body.may.facts ? kit().button(ctx, 'cd-facts', 'Edit' + name, { id: 'cd-facts-' + row.spotId, 'data-id': row.spotId }, 'textbtn') : '') +
      (body.may.addKid ? kit().button(ctx, 'cd-spot', 'Sign-up' + name, { id: 'cd-spot-' + row.spotId, 'data-id': row.spotId }, 'textbtn') : '') +
      (table ? kit().button(ctx, 'cd-more', (more[row.spotId] ? 'Less' : row.paid ? 'Waiver, paid' : 'Waiver') + name, { id: 'cd-more-' + row.spotId, 'data-id': row.spotId, 'aria-expanded': more[row.spotId] ? 'true' : 'false' }, 'textbtn gn-extra-btn') : '') + '</span>';
  }
  function cell(label, html, cls) { return '<td role="cell" class="' + (cls || '') + '"><span class="gn-th" aria-hidden="true">' + label + '</span><div>' + html + '</div></td>'; }
  function nameHtml(ctx, kid) {
    var name = esc(ctx, kit().fullName(kid));
    return (kid.memberId ? '<button type="button" class="gn-name"' + kit().foundId(kid) + ' data-act="cd-member" data-id="' + esc(ctx, kid.memberId) + '">' + name + '</button>' : '<strong class="gn-name"' + kit().foundId(kid) + '>' + name + '</strong>');
  }
  function kidsTable(ctx, body) {
    var k = kit();
    var paid = body.kids.some(function (row) { return row.paid; });
    var visits = body.canCheckIn || body.kids.some(function (row) { return row.kid.visit; });
    var heads = ['Child', 'Parent', 'Getting here', 'Who can pick up', 'Allergies and medical', 'Waiver'].concat(paid ? ['Paid'] : [], visits ? ['Check in'] : []);
    return '<div class="gn-table-wrap"><table class="gn-table" role="table"><thead role="rowgroup"><tr role="row">' + heads.map(function (head) { return '<th role="columnheader" scope="col">' + head + '</th>'; }).join('') + '</tr></thead><tbody role="rowgroup">' + body.kids.map(function (row) {
      var kid = row.kid;
      var born = kid.birthDate ? k.dayText(kid.birthDate, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
      return '<tr role="row"' + (more[row.spotId] ? ' class="open"' : '') + '><td role="cell" class="who"><div>' + nameHtml(ctx, kid) + '<span class="gn-quiet">' + (kid.age != null ? 'Age ' + esc(ctx, kid.age) : 'Age: ' + k.NOTHING) + (born ? ' · ' + esc(ctx, born) : '') + '</span>' + asksHtml(ctx, row) + childActs(ctx, body, row, true) + '</div></td>' +
        cell('Parent', k.parentContactHtml(ctx, kid), 'wide') +
        cell('Getting here', (row.arrives || kid.arrives ? esc(ctx, row.arrives || kid.arrives) : '<span class="gn-missing">Not set yet</span>') + (row.note ? '<span class="gn-quiet">' + esc(ctx, row.note) + '</span>' : ''), 'wide') +
        cell('Who can pick up', k.pickupHtml(ctx, kid, true), 'wide') + cell('Allergies and medical', k.allergyHtml(ctx, kid, true) + k.noteHtml(ctx, kid), 'care') + cell('Waiver', waiverHtml(ctx, kid, true), 'extra') + (paid ? cell('Paid', paidHtml(ctx, row), 'extra') : '') +
        (visits ? '<td role="cell" class="act"><div>' + k.visitHtml(ctx, kid, how(ctx, body, row)) + '</div></td>' : '') + '</tr>';
    }).join('') + '</tbody></table></div>';
  }
  function kidsRows(ctx, body) {
    var k = kit();
    return '<ul class="gn-rows">' + body.kids.map(function (row) {
      var kid = row.kid;
      return '<li><div class="gn-row-words"><strong class="gn-name"' + k.foundId(kid) + '>' + esc(ctx, k.titled(kid)) + '</strong>' + (kid.birthDate || kid.age != null ? '<span class="gn-quiet">' + (kid.birthDate ? k.dayText(kid.birthDate, { month: 'short', day: 'numeric', year: 'numeric' }) : '') + (kid.age != null ? (kid.birthDate ? ' · ' : '') + 'Age ' + kid.age : '') + '</span>' : '') + k.parentContactHtml(ctx, kid) + k.pickupHtml(ctx, kid) + k.allergyHtml(ctx, kid) + k.noteHtml(ctx, kid) + '<span class="gn-line">' + waiverHtml(ctx, kid) + (row.paid ? '<span class="gn-quiet">' + (PAID_WORDS[row.paid.how] || 'Not paid yet') + (row.paid.cents != null && row.paid.how !== 'not_paid' ? ', ' + ctx.money(row.paid.cents) : '') + '</span>' : '') + asksHtml(ctx, row) + '</span>' +
        (row.note ? '<span class="gn-quiet">' + esc(ctx, row.note) + '</span>' : '') + childActs(ctx, body, row) + '</div>' + k.visitHtml(ctx, kid, how(ctx, body, row)) + '</li>';
    }).join('') + '</ul>';
  }
  function rosterHtml(ctx, id, night, chosen) {
    var k = kit();
    var row = roster(ctx, id);
    var body = row.body;
    var classes = academy(ctx);
    var back = chosen ? '<button type="button" class="textbtn gn-back" data-act="cd-back" data-kind="' + tabOf(ctx.kinds[0]) + '">' + (night ? 'All dates' : classes ? 'All classes' : 'All camps') + '</button>' : '';
    if (row.state === 'error') return '<section class="gn-card gn-roster">' + back + k.errorHtml(ctx, row.message, 'cd-retry') + '</section>';
    if (!body) return '<section class="gn-card gn-roster">' + back + '<p class="quiet" role="status">Loading the list.</p><div class="gn-wait" aria-hidden="true"><i></i><i></i></div></section>';
    var s = body.session;
    var days = (s.days || []);
    var canceled = s.status !== 'on';
    var add = body.may.addKid && !canceled && s.to >= ctx.today;
    // A missing time is asked for at the top. A time that is there is changed at the bottom, away from Check in.
    var editDate = body.may.editDate && !canceled && s.to >= ctx.today ? k.button(ctx, 'cd-edit', !timeSet(s) ? 'Set the time' : weekly(s) ? 'Change the name, time or ages' : 'Change the name or time', { id: 'cd-edit' }, 'textbtn') : '';
    return '<section class="gn-card gn-roster" aria-labelledby="cd-title">' + back + '<div class="gn-roster-head"><div><h2 id="cd-title" tabindex="-1">' + (night ? k.dayText(s.from, { weekday: 'long', month: 'long', day: 'numeric' }) : esc(ctx, s.name) + ' · ' + dates(s, true)) + '</h2>' +
      '<p class="gn-quiet">' + (weekly(s) ? esc(ctx, classLine(s)) : times(s)) + ' · ' + ctx.side.name(s.locationId) + (s.here ? ' · ' + s.here.in + ' here now · ' + s.here.pickedUp + ' picked up' : s.late ? ' · ' + k.plural(s.late, 'kid is', 'kids are') + ' still here' : '') + '</p>' +
      (timeSet(s) ? '' : editDate) + '</div>' +
      '<div class="gn-head-acts">' + (body.kids.length ? k.button(ctx, 'cd-print', printing === s.id ? 'Getting the list' : 'Export / Print roster (PDF)', { id: 'cd-print', 'data-id': s.id, disabled: !!printing }, 'big') : '') + (days.length > 1 ? k.button(ctx, 'cd-print-week', printing === s.id + ':week' ? 'Getting every day' : 'Print the whole week', { id: 'cd-print-week', 'data-id': s.id, disabled: !!printing }, 'big') : '') + (add ? k.button(ctx, 'cd-add', 'Add a child', { id: 'cd-add', disabled: s.signUp !== 'open' }, caller(ctx) ? 'big' : 'big primary') : '') + (add && chosen && caller(ctx) ? k.button(ctx, 'gc-open', 'Book for a family', { id: 'gc-open-r', 'data-id': s.id }, 'big primary gn-narrow') : '') + '</div></div>' +
      (row.message ? '<p class="gn-old" role="status">' + esc(ctx, row.message) + '</p>' : '') +
      (oldPrint === s.id ? '<div class="gn-old" role="alert" id="cd-old" tabindex="-1"><p>The CRM did not answer. The list on this screen is from ' + k.clockOf(new Date(row.read).toISOString()) + '. A child added after that is not on it.</p>' + k.button(ctx, 'cd-print-old', 'Print it anyway', {}, 'big') + '</div>' : '') +
      (weekBad === s.id ? '<div class="gn-old" role="alert" id="cd-week-bad" tabindex="-1"><p>Nothing was printed. The CRM did not give the list of every day, and a week with a wrong day is worse than no paper. Try again, or print one day.</p></div>' : '') + site(ctx, s) + (booking(ctx) ? desk().dateActsHtml(ctx, s, body.may) : '') + spotsHtml(ctx, s, 'r') + missingHtml(ctx, s) +
      (days.length > 1 ? '<div class="gn-seg days" role="group" aria-label="Day">' + days.map(function (day) {
        var pressed = day.on === body.on;
        return '<button type="button" id="cd-day-' + day.on + '" data-act="cd-day" data-id="' + s.id + '" data-on="' + day.on + '" class="' + (pressed ? 'on' : '') + '" aria-pressed="' + pressed + '">' + (weekly(s) ? k.dayText(day.on, { month: 'short', day: 'numeric' }) : k.dayText(day.on, { weekday: 'short' }) + ' ' + Number(day.on.slice(8))) + (day.on === ctx.today ? '<span class="gn-sr"> today</span>' : '') + '</button>';
      }).join('') + '</div>' : '') +
      (body.kids.length ? (night ? kidsRows(ctx, body) : kidsTable(ctx, body)) + (!body.canCheckIn && !canceled && body.on > ctx.today ? '<p class="gn-quiet">Check in opens on the day.</p>' : '') : '<div class="gn-empty"><p><strong>Nobody is signed up yet.</strong></p></div>') +
      (body.off && body.off.length ? '<div class="gn-more">' + k.button(ctx, 'cd-more', '<span aria-hidden="true">' + (more['off-' + s.id] ? '−' : '+') + '</span> Taken off the list (' + body.off.length + ')', { id: 'cd-off-list', 'data-id': 'off-' + s.id, 'aria-expanded': more['off-' + s.id] ? 'true' : 'false' }, 'gn-more-btn') + '<ul class="gn-offs"' + (more['off-' + s.id] ? '' : ' hidden') + '>' + body.off.map(function (one) { return '<li>' + esc(ctx, one.name) + ': ' + esc(ctx, one.reason) + '. ' + esc(ctx, one.by) + ', ' + k.dayText(k.dayOf(one.at)) + ' ' + k.clockOf(one.at) + (one.refund && !one.credit ? '. ' + backWords(ctx, one.refund) : '') + (booking(ctx) && desk().creditWords ? desk().creditWords(one) : '') + '.' + (booking(ctx) && desk().backButtons ? desk().backButtons(ctx, one, s) : '') + '</li>'; }).join('') + '</ul></div>' : '') +
      (body.changes && body.changes.length ? '<details class="gn-more"><summary>Changes to the number (' + body.changes.length + ')</summary><ul>' + body.changes.map(function (one) { return '<li>From ' + one.from + ' to ' + one.to + '. ' + esc(ctx, one.by) + ', ' + k.dayText(k.dayOf(one.at)) + ' ' + k.clockOf(one.at) + '</li>'; }).join('') + '</ul></details>' : '') +
      (timeSet(s) ? editDate : '') + (body.may.cancelDate && !canceled && !s.taken && s.to >= ctx.today ? k.button(ctx, 'cd-stop', weekly(s) ? 'Cancel this class' : 'Cancel this date', { id: 'cd-stop' }, 'textbtn') : '') + '</section>' + printHtml(ctx, body, row.read, weekPages && weekPages.id === s.id ? weekPages : null);
  }

  /** What happened to the money of a child who was taken off. */
  function backWords(ctx, refund) {
    var left = refund.dueCents - refund.wentBackCents;
    return [refund.wentBackCents > 0 ? ctx.money(refund.wentBackCents) + ' was given back' : '', left > 0 ? ctx.money(left) + ' still goes back. See Needs a look' : ''].filter(Boolean).join('. ') || 'No money went back';
  }

  /**
   * Paper. Every allergy and every missing fact is a word, so it reads the same in black and white.
   * "In" and "Out, with whom" are empty: staff write them by hand at the door. `week` has the list
   * of each day as the CRM gave it for that day, one page a day. Without it this is the day on screen.
   */
  function printHtml(ctx, body, read, week) {
    var k = kit();
    var plain = function (list, word) { return (list || []).filter(function (p) { return p.name; }).map(function (p) { return [p.name + (word || p.relation ? ' (' + (word || p.relation) + ')' : '') + (p.barred ? ', may NOT pick up' : p.toldNot ? ', named online as may NOT pick up' : p.askId ? ', look at a photo ID' : ''), String(p.phone || '').replace(/ /g, '\u00a0').replace(/-/g, '\u2011')].filter(Boolean).join(' '); }); };
    var lines = function (list) { return list.map(function (one) { return esc(ctx, one); }).join('<br>'); };
    // A parent has a name, a phone and an email. The email is a line of its own, so the phone stays easy to find.
    var parents = function (kid) { return [].concat.apply([], k.sureParents(kid).filter(function (p) { return p.name; }).map(function (p) { return plain([p], 'parent').concat(p.email ? [p.email] : []); })); };
    var page = function (one, readAt) {
      var s = one.session;
      return '<section class="gn-print-page"><h1>Go Ninja ' + ctx.side.name(s.locationId) + ': ' + esc(ctx, s.name) + '</h1><p>' + (days(s) > 1 ? dates(s, true) + '. List for ' : '') + k.dayText(one.on, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) + '. ' + times(s) + '. ' + k.plural(one.kids.length, 'kid') + ' on this list. This list was read ' + (readAt ? k.dayText(k.dayOf(new Date(readAt).toISOString())) + ' at ' + k.clockOf(new Date(readAt).toISOString()) : 'before') + '.</p>' +
        (one.kids.length ? '<table><thead><tr><th>Child</th><th>Allergies and medical</th><th>Who else can pick up</th><th>Parent and emergency phone</th><th>Getting here</th><th>In</th><th>Out, with whom</th></tr></thead><tbody>' + one.kids.map(function (row) {
          var kid = row.kid;
          var pain = (kid.allergies || []).map(function (a) { return a.text; }).filter(Boolean).join('. ');
          var who = plain((kid.pickup || []).filter(function (p) { return !p.barred; }));
          var no = k.notNames(kid);
          var more = k.alsoSaid(kid);
          var twins = more.allergies.length || more.mayNot.length ? '<br><strong>CHECK: ' + esc(ctx, k.otherName(kid).replace(/^Another/, 'another').replace(/,$/, '')) + (more.allergies.length ? '. ALLERGY: ' + esc(ctx, more.allergies.join('. ')) : '') + (more.mayNot.length ? '. May NOT be picked up by ' + esc(ctx, more.mayNot.join(', ')) : '') + '. Ask if it is the same child.</strong>' : '';
          var typed = k.toldMedical(kid);
          var medical = (kid.medicalNotes ? '<br><strong>MEDICAL: ' + esc(ctx, kid.medicalNotes) + '</strong>' : '') + typed.map(function (words) { return '<br>NOT CONFIRMED, typed online. MEDICAL: ' + esc(ctx, words) + '. Call the parent on file first.'; }).join('');
          // Medical notes are not an answer about allergies, so "nothing on file" stays next to them.
          var allergy = pain ? '<strong>ALLERGY: ' + esc(ctx, pain) + '</strong>' : kid.noAllergiesOn ? 'No allergies. A parent told us on ' + k.dayText(String(kid.noAllergiesOn).slice(0, 10)) + '.' : (medical ? 'Allergies: ' : '') + k.NOTHING;
          var born = kid.birthDate ? '<br>Born ' + k.dayText(kid.birthDate, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
          return '<tr><td><strong>' + esc(ctx, k.fullName(kid)) + '</strong>' + born + (kid.age != null ? '<br>Age ' + esc(ctx, kid.age) : '') + [kid.note, row.note].filter(Boolean).map(function (words) { return '<br>Note: ' + esc(ctx, words).replace(/\n+/g, '<br>'); }).join('') + '</td><td>' + allergy + medical + twins + '</td><td>' +
            (who.length ? lines(who) : k.NOTHING) + (no.length ? '<br><strong>May NOT pick up: ' + esc(ctx, no.join(', ')) + '</strong>' : '') + (kid.told || []).map(function (told) { var words = k.toldWords(told, true); return words ? '<br>NOT CONFIRMED, typed online: ' + esc(ctx, words) + ((told.mayNot || []).length ? '. Ask a manager first.' : '. Call the parent on file first.') : ''; }).join('') + (k.twinNot(kid).length ? '<br>NOT CONFIRMED, typed online: ' + esc(ctx, k.twinWords(kid)) : '') + '</td><td>' + (lines(parents(kid).concat(plain(kid.emergency))) || k.NOTHING) + '</td><td>' + (esc(ctx, row.arrives || kid.arrives || '') || 'Not set yet') + '</td><td></td><td></td></tr>';
        }).join('') + '</tbody></table>' : '<p><strong>Nobody is signed up for this day.</strong></p>') + '</section>';
    };
    return '<section class="gn-print" aria-hidden="true">' + (week ? week.days.map(function (one) { return page(one, week.read); }).join('') : page(body, read)) + '</section>';
  }
  function days(s) { return (s.days || []).length; }

  /* ---- sheets ---- */
  function openSheet(ctx, next, from, first) { sheet = next; opener = from || ''; ctx.side.focusOn(first || 'gk-title'); ctx.render(); }
  function closeSheet(ctx) { if (opener) ctx.side.focusOn(opener, true); sheet = null; opener = ''; root.clearTimeout(timer); }
  function blankChild() {
    return { first: '', last: '', birthDate: '', age: '', parentName: '', parentPhone: '', parentEmail: '', allergies: '', noAllergies: false, medicalNotes: '', pickup: [], mayNot: [], days: [], arrives: '', paidHow: 'not_paid', paid: '', paidNote: '', note: '' };
  }
  function wrongHtml(ctx, bad, now) { return bad ? '<div class="gn-wrong box" id="gk-bad" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + esc(ctx, bad) + (now ? '<br><strong>Now on file</strong><br>' + esc(ctx, now).replace(/\n/g, '<br>') : '') + '</span></div>' : ''; }
  function paidFields(ctx, v, other) {
    return '<div class="gn-two paid"><label for="cd-f-paidHow">Paid?<select id="cd-f-paidHow" data-fresh>' + Object.keys(PAID).filter(function (id) { return id !== 'other' || other || v.paidHow === 'other'; }).map(function (id) { return '<option value="' + id + '"' + (v.paidHow === id ? ' selected' : '') + '>' + PAID[id] + '</option>'; }).join('') + '</select></label>' +
      (v.paidHow === 'not_paid' ? '' : box(ctx, 'paid', 'How much, in dollars', v.paid, ' type="text" inputmode="decimal" maxlength="9"')) + '</div>' +
      (v.paidHow === 'not_paid' ? '' : box(ctx, 'paidNote', v.paidHow === 'other' ? 'How was it paid?' : 'Note about the payment', v.paidNote)) + '<p class="gn-quiet">This is only a note. No card is charged here.</p>';
  }
  function box(ctx, id, label, value, attrs) { return '<label for="cd-f-' + id + '">' + label + '<input id="cd-f-' + id + '" data-fresh autocomplete="off" value="' + esc(ctx, value) + '"' + (attrs || ' maxlength="200"') + '></label>'; }
  function foot(ctx, act, label, mayGoBack) {
    if (sheet.leave) return kit().leaveHtml(ctx, 'cd-leave');
    return '<div class="gn-foot">' + kit().button(ctx, mayGoBack ? 'cd-find-back' : 'cd-close', mayGoBack ? 'Back' : 'Close', { disabled: sheet.busy }, 'big') + kit().button(ctx, act, sheet.busy ? 'Saving' : label, { disabled: sheet.busy }, 'big primary') + '</div>';
  }

  function youngWords(ctx) {
    var kid = sheet.kid || sheet.values;
    var s = sessionOf(ctx, sheet.id);
    return kit().youngWords(String(kid.first || '').trim(), kid.birthDate, kid.age, s ? s.from : ctx.today, weekly(s) ? agesOf(s) : null, s && s.kind === 'summer_week' ? 6 : 7);
  }
  function youngHtml(ctx) { return '<p class="gn-quiet" id="cd-young" aria-live="polite">' + esc(ctx, youngWords(ctx)) + '</p>'; }
  function addBody(ctx) {
    var k = kit();
    var v = sheet.values;
    if (sheet.step === 'find') {
      return '<label for="cd-find">Child’s name<input id="cd-find" data-fresh type="search" autocomplete="off" maxlength="80" placeholder="First or last name" value="' + esc(ctx, sheet.q) + '"></label>' + (caller(ctx) ? '<p class="gn-quiet">Paying by card now? ' + kit().button(ctx, 'cd-caller', 'Book for a family', {}, 'textbtn') + '</p>' : '') +
        '<div aria-live="polite">' + (sheet.findBad ? '<p class="gn-wrong">' + ctx.icon('alert') + '<span>' + esc(ctx, sheet.findBad) + '</span></p>' : sheet.finding ? '<p class="gn-quiet">Looking.</p>' : sheet.q.trim().length < 2 ? '<p class="gn-quiet">Type at least two letters. Students and kids from other camps show here.</p>' : sheet.hits && !sheet.hits.length ? '<p class="gn-quiet">Nobody with this name yet.</p>' : '') +
        (sheet.hits && sheet.hits.length ? '<div class="gn-people">' + sheet.hits.map(function (kid, index) {
          return k.button(ctx, 'cd-use', '<strong>' + esc(ctx, k.titled(kid)) + '</strong><span>' + esc(ctx, [kid.parentName ? 'Parent: ' + kid.parentName : '', kid.school].filter(Boolean).join(' · ')) + '</span>', { 'data-at': index }, 'gn-person');
        }).join('') + '</div>' : '') + '</div>' + k.button(ctx, 'cd-new', 'A new child', { id: 'cd-new' }, 'big');
    }
    var same = sheet.onList && sheet.onList.length ? '<div class="gn-people">' + sheet.onList.map(function (kid, index) {
      return k.button(ctx, 'cd-one', '<strong>Same child. Put them together</strong><span>' + esc(ctx, [k.titled(kid), ((kid.parents || [])[0] || {}).name || kid.parentName].filter(Boolean).join(' · ')) + ' is on the list already</span>', { 'data-at': index, disabled: !sheet.may.same }, 'gn-person');
    }).join('') + (sheet.may.same ? '' : '<p class="gn-quiet">Ask the front desk to put them together.</p>') + k.button(ctx, 'cd-add-other', 'Two children with one name. Add this one too', {}, 'big') + '</div>'
      : sheet.same && sheet.same.length ? '<div class="gn-people">' + sheet.same.map(function (kid, index) {
      return k.button(ctx, 'cd-same', '<strong>Use ' + esc(ctx, k.titled(kid)) + '</strong><span>' + esc(ctx, [((kid.parents || [])[0] || {}).name || kid.parentName, ((kid.parents || [])[0] || {}).phone].filter(Boolean).join(' · ')) + '</span>', { 'data-at': index }, 'gn-person');
    }).join('') + k.button(ctx, 'cd-add-other', 'This is another child. Add a new one', {}, 'big') + '</div>' : '';
    var fresh = !sheet.kid;
    return wrongHtml(ctx, sheet.bad) + same +
      (fresh ? '<section class="gn-part"><h3>Child and parent</h3><div class="gn-two">' + box(ctx, 'first', 'First name', v.first, ' maxlength="80"') + box(ctx, 'last', 'Last name', v.last, ' maxlength="80"') + '</div><div class="gn-two">' + box(ctx, 'birthDate', 'Birthday', v.birthDate, ' type="date"') + box(ctx, 'age', 'Or age', v.age, ' type="text" inputmode="numeric" maxlength="2"') + '</div>' + youngHtml(ctx) +
        box(ctx, 'parentName', 'Parent’s name', v.parentName, ' maxlength="120"') + '<div class="gn-two">' + box(ctx, 'parentPhone', 'Parent’s phone', v.parentPhone, ' type="tel" inputmode="tel" maxlength="40"') + box(ctx, 'parentEmail', 'Parent’s email', v.parentEmail, ' type="email" inputmode="email" maxlength="200"') + '</div></section>' +
        '<section class="gn-part"><h3>Allergies and medical</h3><label for="cd-f-allergies">What must we know?<textarea id="cd-f-allergies" data-fresh rows="2" maxlength="500"' + (v.noAllergies ? ' disabled' : '') + '>' + esc(ctx, v.allergies) + '</textarea></label><label class="gn-tick"><input type="checkbox" id="cd-f-noAllergies" data-fresh' + (v.noAllergies ? ' checked' : '') + '> No allergies. A parent told us today.</label><label for="cd-f-medicalNotes">Dietary restrictions, medications, or other medical notes (optional)<textarea id="cd-f-medicalNotes" data-fresh rows="2" maxlength="1000">' + esc(ctx, v.medicalNotes || '') + '</textarea></label></section>' +
        '<section class="gn-part"><h3>Who else can pick up?</h3><div class="gn-two">' + box(ctx, 'who', 'Name', v.who || '', ' maxlength="120"') + box(ctx, 'whoPhone', 'Phone', v.whoPhone || '', ' type="tel" inputmode="tel" maxlength="40"') + '</div><p class="gn-quiet">More people can be added later with Edit.</p></section>' : '') +
      (fresh ? '' : youngHtml(ctx)) + '<section class="gn-part"><h3>This sign-up</h3>' + box(ctx, 'arrives', 'Getting here', v.arrives, ' maxlength="120" placeholder="Dropped off, bus"') + (sheet.may.paid === false ? '' : paidFields(ctx, v, sheet.may.paidOther)) + box(ctx, 'note', 'Note', v.note) + '</section>' + foot(ctx, 'cd-add-save', 'Add ' + (fresh ? 'this child' : esc(ctx, sheet.kid.first)), true);
  }
  function cents(words) {
    var text = String(words || '').replace(/[$,\s]/g, '');
    if (!text) return null;
    return /^\d{1,6}(\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : NaN;
  }
  function stopWith(ctx, words) { sheet.bad = words; ctx.side.focusOn('gk-bad'); ctx.render(); }
  function saveAdd(ctx, sameChildOk) {
    var mine = sheet;
    var v = mine.values;
    if (mine.busy) return;
    var money = v.paidHow === 'not_paid' ? null : cents(v.paid);
    if (money !== null && isNaN(money)) { stopWith(ctx, 'Type the amount like 70 or 70.50.'); return; }
    var body = { key: mine.key, arrives: v.arrives.trim(), paidHow: v.paidHow, paidCents: money, paidNote: v.paidHow === 'not_paid' ? '' : v.paidNote.trim(), note: v.note.trim() };
    // Without payments at this location there is no Paid box, and nothing about it is sent. The sign-up starts as not paid yet.
    if (mine.may.paid === false) { delete body.paidHow; delete body.paidCents; delete body.paidNote; }
    if (mine.kid) { if (mine.kid.kidId) body.kidId = mine.kid.kidId; else body.memberId = mine.kid.memberId; }
    else {
      if (!v.first.trim() || !v.last.trim()) { stopWith(ctx, 'Type the child’s first and last name.'); return; }
      if (!v.parentName.trim() || !v.parentPhone.trim()) { stopWith(ctx, 'Type a parent’s name and phone.'); return; }
      if (!v.birthDate && !/^\d{1,2}$/.test(v.age.trim())) { stopWith(ctx, 'Type the birthday or the age.'); return; }
      body['new'] = { first: v.first.trim(), last: v.last.trim(), parentName: v.parentName.trim(), parentPhone: v.parentPhone.trim() };
      if (v.birthDate) body['new'].birthDate = v.birthDate; else body['new'].age = Number(v.age);
      if (v.parentEmail.trim()) body['new'].parentEmail = v.parentEmail.trim();
      body.facts = {};
      if (v.noAllergies) body.facts.noAllergies = true; else if (v.allergies.trim()) body.facts.allergies = v.allergies.trim();
      if ((v.medicalNotes || '').trim()) body.facts.medicalNotes = v.medicalNotes.trim();
      if ((v.who || '').trim()) body.facts.pickup = [{ name: v.who.trim(), phone: (v.whoPhone || '').trim(), relation: '' }];
      if (!Object.keys(body.facts).length) delete body.facts;
    }
    if (sameChildOk) body.sameChildOk = true;
    mine.busy = true;
    mine.bad = '';
    mine.same = mine.onList = null;
    ctx.render();
    kit().send(ctx, '/v1/goninja/sessions/' + encodeURIComponent(mine.id) + '/kids', { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      if (res && res.body && res.body.session) put(res.body.session);
      if (res && res.ok && res.body && res.body.row) {
        kit().each('roster|' + mine.id + '|', function (list) {
          if (!list.kids.some(function (row) { return row.spotId === res.body.row.spotId; })) list.kids = list.kids.concat([res.body.row]).sort(function (a, b) { return kit().fullName(a.kid).localeCompare(kit().fullName(b.kid)); });
        });
        reread(mine.id);
        if (sheet === mine) closeSheet(ctx);
        ctx.toast('ok', kit().fullName(res.body.row.kid) + ' is on the list.');
        return;
      }
      if (kit().codeOf(res) === 'same_child') mine.same = res.body.kids || [];
      if (kit().codeOf(res) === 'same_on_list') mine.onList = res.body.kids || [];
      mine.bad = kit().silent(res) ? kit().UNSURE + ' Press Add again. It will not save twice.' : kit().said(res, 'This was not saved. Try again.');
      if (sheet === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }
  function look(ctx) {
    var mine = sheet;
    var q = mine.q.trim();
    root.clearTimeout(timer);
    mine.findBad = '';
    if (q.length < 2) { mine.hits = null; mine.finding = false; ctx.render(); return; }
    mine.finding = true;
    ctx.render();
    timer = root.setTimeout(function () {
      ctx.api('/v1/goninja/kids?q=' + encodeURIComponent(q) + '&locationId=' + encodeURIComponent(mine.place)).then(function (res) {
        if (sheet !== mine || mine.q.trim() !== q) return;
        mine.finding = false;
        mine.hits = res && res.ok && res.body ? res.body.kids || [] : null;
        if (!mine.hits) mine.findBad = kit().silent(res) ? 'The CRM did not answer. Type again to look once more.' : kit().said(res, 'This did not load.');
        ctx.render();
      });
    }, 250);
  }

  function spotValues(row) { var paid = row.paid || {}; return { arrives: row.arrives || '', note: row.note || '', paidHow: paid.how || 'not_paid', paid: paid.cents == null ? '' : (paid.cents / 100).toFixed(2), paidNote: paid.note || '' }; }
  function spotBody(ctx) {
    var v = sheet.values;
    if (sheet.step === 'off') {
      return wrongHtml(ctx, sheet.bad, sheet.now) + '<p>This takes the child off this list. It does not give money back and does not tell the family.' + (sheet.may.paid === false ? ' What was paid is not on your login. If money goes back, an owner sees it under Needs a look.' : '') + '</p>' + box(ctx, 'reason', 'Why?', v.reason || '', ' maxlength="200"') + foot(ctx, 'cd-off-save', 'Take off the list');
    }
    var card = byCard(sheet.row);
    var s = sessionOf(ctx, sheet.id);
    return wrongHtml(ctx, sheet.bad, sheet.now) + (card && desk() ? desk().paymentHtml(ctx, sheet.row) : sheet.row.rule ? '<p class="gn-rule' + (sheet.row.rule.credit ? ' ask' : '') + '"><strong>' + (sheet.row.paid && sheet.row.paid.how === 'credit' ? 'Booked with a free credit' : 'If you take ' + esc(ctx, sheet.row.kid.first || 'this child') + ' off now') + '</strong>' + esc(ctx, sheet.row.rule.words) + '</p>' : '') +
      '<div class="gn-row-acts">' + (sheet.may.website !== undefined && desk() && s && (sheet.row.canMove === undefined ? s.to >= ctx.today : sheet.row.canMove) ? kit().button(ctx, 'cd-move', 'Move to another date', { id: 'cd-move', disabled: sheet.busy }, 'big') : '') + kit().button(ctx, 'cd-off', 'Take off this list', { id: 'cd-off', disabled: sheet.busy }, 'big') + (card && desk() && desk().partButton ? desk().partButton(ctx, sheet.row, sheet.may) : '') + '</div>' +
      '<section class="gn-part"><h3>Parent or guardian</h3>' + kit().parentContactHtml(ctx, sheet.row.kid) + (sheet.row.kid.birthDate ? '<p class="gn-quiet">Date of birth: ' + kit().dayText(sheet.row.kid.birthDate, { month: 'long', day: 'numeric', year: 'numeric' }) + (sheet.row.kid.age != null ? ' · Age ' + sheet.row.kid.age : '') + '</p>' : '') + (sheet.row.kid.medicalNotes ? '<p><strong>Medical:</strong> ' + esc(ctx, sheet.row.kid.medicalNotes) + '</p>' : '') + '</section>' +
      '<section class="gn-part">' + box(ctx, 'arrives', 'Getting here', v.arrives, ' maxlength="120"') + (sheet.row.paid && !fixedPay(sheet.row) ? paidFields(ctx, v, sheet.may.paidOther) : '') + box(ctx, 'note', 'Note', v.note) + '</section>' +
      (card && sheet.row.payment && sheet.row.payment.familyLink && desk() ? '<section class="gn-part">' + desk().linkHtml(ctx, sheet.row.payment.familyLink) + '</section>' : '') + foot(ctx, 'cd-spot-save', 'Save');
  }
  function byCard(row) { return !!(row.paid && row.paid.how === 'card'); }
  /** By card or with a free credit: how it was paid is not changed by hand. */
  function fixedPay(row) { return byCard(row) || !!(row.paid && row.paid.how === 'credit'); }
  /** Somebody else saved this sign-up first. What was typed here stays, every other box takes what is on file now, and the words say what they changed. */
  function meet(ctx, mine, row) {
    var was = mine.base;
    var next = spotValues(row);
    var paidWords = function (v) { return v.paidHow === 'not_paid' ? PAID.not_paid : [PAID_WORDS[v.paidHow], v.paid ? ctx.money(cents(v.paid)) : '', v.paidNote].filter(Boolean).join(', '); };
    mine.now = [['Getting here', ['arrives']], ['Note', ['note']], ['Paid', ['paidHow', 'paid', 'paidNote']]].map(function (part) {
      var differs = function (a, b) { return part[1].some(function (key) { return String(a[key]).trim() !== String(b[key]).trim(); }); };
      if (!differs(mine.values, was)) part[1].forEach(function (key) { mine.values[key] = next[key]; });
      return differs(was, next) ? part[0] + ': ' + (part[0] === 'Paid' ? paidWords(next) : next[part[1][0]] || kit().NOTHING) : '';
    }).filter(Boolean).join('\n');
    mine.row = row;
    mine.base = next;
  }
  function spotChanges() {
    var v = sheet.values;
    var b = sheet.base;
    var out = {};
    ['arrives', 'note'].forEach(function (key) { if (v[key].trim() !== b[key].trim()) out[key] = v[key].trim(); });
    if (sheet.row.paid && !fixedPay(sheet.row) && (v.paidHow !== b.paidHow || v.paid !== b.paid || v.paidNote !== b.paidNote)) {
      out.paidHow = v.paidHow;
      out.paidCents = v.paidHow === 'not_paid' ? null : cents(v.paid);
      out.paidNote = v.paidHow === 'not_paid' ? '' : v.paidNote.trim();
    }
    return out;
  }
  function putRow(id, row) { kit().each('roster|' + id + '|', function (body) { body.kids = body.kids.map(function (one) { return one.spotId === row.spotId ? Object.assign({}, row, { kid: Object.assign({}, row.kid, { visit: one.kid.visit }) }) : one; }); }); }
  function saveSpot(ctx, off) {
    var mine = sheet;
    if (mine.busy) return;
    var body = off ? { reason: (mine.values.reason || '').trim() } : spotChanges();
    if (off && body.reason.length < 3) { stopWith(ctx, 'Type why, in a few words.'); return; }
    if (!off && !Object.keys(body).length) { closeSheet(ctx); ctx.render(); return; }
    if (body.paidCents !== undefined && body.paidCents !== null && isNaN(body.paidCents)) { stopWith(ctx, 'Type the amount like 70 or 70.50.'); return; }
    mine.busy = true;
    mine.bad = mine.now = '';
    ctx.render();
    kit().send(ctx, '/v1/goninja/spots/' + encodeURIComponent(mine.row.spotId) + (off ? '/remove' : ''), { method: off ? 'POST' : 'PATCH', body: Object.assign({ version: mine.row.version }, body) }).then(function (res) {
      mine.busy = false;
      if (res && res.body && res.body.session) put(res.body.session);
      if (res && res.ok && res.body) {
        if (res.body.row) putRow(mine.id, res.body.row);
        if (off) kit().each('roster|' + mine.id + '|', function (list) { list.kids = list.kids.filter(function (row) { return row.spotId !== mine.row.spotId; }); });
        reread(mine.id);
        if (sheet === mine) closeSheet(ctx);
        ctx.toast('ok', off ? kit().fullName(mine.row.kid) + ' is off this list.' : 'Saved.');
        return;
      }
      if (kit().codeOf(res) === 'changed' && res.body.row) { meet(ctx, mine, res.body.row); putRow(mine.id, res.body.row); reread(mine.id); }
      mine.bad = kit().silent(res) ? kit().UNSURE + ' Close this, look at the list, and try again.' : kit().said(res, 'This was not saved. Try again.');
      if (sheet === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }

  function placeBox(ctx, v) {
    var places = ((ctx.side.sides() || {}).camps || []).filter(function (id) { return ctx.side.holds(id); });
    return '<label for="cd-f-place">Location<select id="cd-f-place" data-fresh>' + (v.place ? '' : '<option value="">Choose a location</option>') + places.map(function (id) { return '<option value="' + id + '"' + (v.place === id ? ' selected' : '') + '>' + ctx.side.name(id) + '</option>'; }).join('') + '</select></label>';
  }
  function agesBoxes(ctx, v) {
    return '<div class="gn-two">' + box(ctx, 'minAge', 'Youngest age', v.minAge, ' type="text" inputmode="numeric" pattern="[0-9]*" maxlength="2"') + box(ctx, 'maxAge', 'Oldest age', v.maxAge, ' type="text" inputmode="numeric" pattern="[0-9]*" maxlength="2"') + '</div>';
  }
  /** A class: the first day, how many weeks, the time, the ages, how many fit, and what it costs. */
  function classBody(ctx) {
    var v = sheet.values;
    var list = v.from && /^\d+$/.test(String(v.weeks).trim()) ? daysOf(v) : [];
    var last = list.length ? list[list.length - 1].on : '';
    return wrongHtml(ctx, sheet.bad) + placeBox(ctx, v) + box(ctx, 'name', 'Name, as families read it', v.name, ' maxlength="80" placeholder="Ages 5 to 6, Mondays"') +
      '<div class="gn-two">' + box(ctx, 'from', 'First class', v.from, ' type="date"') + box(ctx, 'weeks', 'How many weeks', v.weeks, ' type="text" inputmode="numeric" pattern="[0-9]*" maxlength="2"') + '</div>' +
      '<p class="gn-quiet" id="cd-class-days" aria-live="polite">' + (last ? 'It meets every week on the same weekday. The last class is ' + kit().dayText(last, { weekday: 'long', month: 'long', day: 'numeric' }) + '.' : 'It meets every week on the same weekday.') + '</p>' +
      '<div class="gn-two">' + box(ctx, 'start', 'Starts', v.start, ' type="time"') + box(ctx, 'end', 'Ends', v.end, ' type="time"') + '</div>' + agesBoxes(ctx, v) +
      '<div class="gn-two">' + box(ctx, 'spots', 'Number of spots', v.spots, ' type="text" inputmode="numeric" pattern="[0-9]*" maxlength="3"') + (sheet.mayPrice && (!v.place || sheet.mayPrice.indexOf(v.place) >= 0) ? box(ctx, 'price', 'Price for all its classes, in dollars', v.price, ' type="text" inputmode="decimal" maxlength="9"') : '') + '</div>' +
      '<p class="gn-quiet">The website refuses a child outside the ages. The desk can still add one. The class starts closed for the website: open it when it is ready.</p>' + foot(ctx, 'cd-date-save', 'Add the class');
  }
  function dateBody(ctx) {
    var v = sheet.values;
    var places = ((ctx.side.sides() || {}).camps || []).filter(function (id) { return ctx.side.holds(id); });
    if (sheet.academy) return classBody(ctx);
    return wrongHtml(ctx, sheet.bad) +
      (sheet.night ? '' : '<label for="cd-f-kind">What is it?<select id="cd-f-kind" data-fresh><option value="summer_week"' + (v.kind === 'summer_week' ? ' selected' : '') + '>Camp week</option><option value="no_school_day"' + (v.kind === 'no_school_day' ? ' selected' : '') + '>No-school day</option></select></label>') +
      '<label for="cd-f-place">Location<select id="cd-f-place" data-fresh>' + (v.place ? '' : '<option value="">Choose a location</option>') + places.map(function (id) { return '<option value="' + id + '"' + (v.place === id ? ' selected' : '') + '>' + ctx.side.name(id) + '</option>'; }).join('') + '</select></label>' +
      box(ctx, 'name', 'Name', v.name, ' maxlength="80"') + '<div class="gn-two">' + box(ctx, 'from', v.kind === 'summer_week' ? 'First day' : 'Day', v.from, ' type="date"') + (v.kind === 'parent_night_out' ? '' : box(ctx, 'to', 'Last day', v.to, ' type="date"')) + '</div>' +
      '<div class="gn-two">' + box(ctx, 'start', 'Starts', v.start, ' type="time"') + box(ctx, 'end', 'Ends', v.end, ' type="time"') + '</div><p class="gn-quiet">It starts with 40 spots. Press the number on the date to change it.' + (v.kind === 'summer_week' ? ' Saturdays and Sundays are left out.' : '') + '</p>' + foot(ctx, 'cd-date-save', 'Add the date');
  }
  function daysOf(v) {
    var out = [];
    // A class: the same weekday, once a week.
    if (v.kind === 'movement_academy') {
      for (var week = 0, first = Date.parse(v.from + 'T12:00:00Z'); week < Math.min(Number(v.weeks) || 0, MOST_CLASSES + 1); week += 1) out.push({ on: new Date(first + week * 7 * 86400000).toISOString().slice(0, 10), start: v.start || null, end: v.end || null });
      return out;
    }
    var last = v.kind === 'parent_night_out' ? v.from : v.to || v.from;
    for (var at = Date.parse(v.from + 'T12:00:00Z'), n = 0; new Date(at).toISOString().slice(0, 10) <= last && n < 40; at += 86400000, n += 1) {
      var week = new Date(at).getUTCDay();
      if (v.kind !== 'summer_week' || (week > 0 && week < 6)) out.push({ on: new Date(at).toISOString().slice(0, 10), start: v.start || null, end: v.end || null });
    }
    return out;
  }
  function saveDate(ctx) {
    var mine = sheet;
    var v = mine.values;
    if (mine.busy) return;
    if (!v.place) { stopWith(ctx, 'Choose a location.'); return; }
    if (!v.name.trim()) { stopWith(ctx, 'Type a name.'); return; }
    if (!v.from) { stopWith(ctx, 'Choose the day.'); return; }
    if (v.to && v.to < v.from && v.kind !== 'parent_night_out') { stopWith(ctx, 'The last day is before the first day.'); return; }
    var list = daysOf(v);
    var more = {};
    if (mine.academy) {
      var whole = function (text) { return /^\d+$/.test(String(text).trim()) ? Number(text) : null; };
      if (!list.length || list.length > MOST_CLASSES) { stopWith(ctx, 'Type how many weeks, from 1 to ' + MOST_CLASSES + '.'); return; }
      if (!v.start || !v.end) { stopWith(ctx, 'Type when the class starts and when it ends.'); return; }
      if (v.end <= v.start) { stopWith(ctx, 'It ends before it starts. Look at AM and PM.'); return; }
      if ((String(v.minAge).trim() && whole(v.minAge) == null) || (String(v.maxAge).trim() && whole(v.maxAge) == null)) { stopWith(ctx, 'Type the ages as numbers, such as 5 and 6.'); return; }
      if (whole(v.minAge) != null && whole(v.maxAge) != null && whole(v.maxAge) < whole(v.minAge)) { stopWith(ctx, 'The oldest age is below the youngest age.'); return; }
      if (whole(v.spots) == null) { stopWith(ctx, 'Type how many children fit in this class.'); return; }
      var price = mine.mayPrice && mine.mayPrice.indexOf(v.place) >= 0 ? cents(v.price) : null;
      if (price !== null && !(price > 0)) { stopWith(ctx, 'Type the price in dollars, such as 139.'); return; }
      more = { minAge: whole(v.minAge), maxAge: whole(v.maxAge), spots: whole(v.spots) };
      if (price !== null) more.priceCents = price;
    }
    else if (!list.length || list.length > 10) { stopWith(ctx, list.length ? 'One date can have up to 10 days. Add two dates instead.' : 'These days are all on a weekend.'); return; }
    mine.busy = true;
    mine.bad = '';
    ctx.render();
    kit().send(ctx, '/v1/goninja/sessions', { method: 'POST', body: Object.assign({ key: mine.key, locationId: v.place, kind: v.kind, name: v.name.trim(), days: list }, more) }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.session) {
        var s = res.body.session;
        kit().each('sessions|', function (body, key) { if (!body.sessions.some(function (row) { return row.id === s.id; }) && (key === 'sessions|all' || key === 'sessions|' + s.locationId)) body.sessions = body.sessions.concat([s]).sort(function (a, b) { return a.from.localeCompare(b.from); }); });
        kit().stale('sessions|');
        if (sheet === mine) closeSheet(ctx);
        ctx.go('#' + tabOf(s.kind) + '/' + s.id);
        return;
      }
      mine.bad = kit().silent(res) ? kit().UNSURE + (mine.academy ? ' Press Add the class again. It will not save twice.' : ' Press Add the date again. It will not save twice.') : kit().said(res, 'This was not saved. Try again.');
      if (sheet === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }
  /** The name and the hours of a date that is there already. The days stay. */
  function editBody(ctx) {
    var v = sheet.values;
    return wrongHtml(ctx, sheet.bad) + box(ctx, 'name', 'Name', v.name, ' maxlength="80"') + '<div class="gn-two">' + box(ctx, 'start', 'Starts', v.start, ' type="time"') + box(ctx, 'end', 'Ends', v.end, ' type="time"') + '</div>' +
      (sheet.weekly ? agesBoxes(ctx, v) + '<p class="gn-quiet">Every class gets the same time. The website refuses a child outside the ages. The desk can still add one.</p>'
        : sheet.was.days.length > 1 ? '<p class="gn-quiet">Every day of this date gets the same time.</p>' : '') + foot(ctx, 'cd-edit-save', 'Save');
  }
  function editOf(s) {
    var day = (s.days || [])[0] || {};
    return Object.assign({ name: s.name, start: day.start || '', end: day.end || '' }, weekly(s) ? { minAge: s.minAge == null ? '' : String(s.minAge), maxAge: s.maxAge == null ? '' : String(s.maxAge) } : {});
  }
  function saveEdit(ctx) {
    var mine = sheet;
    var v = mine.values;
    if (mine.busy) return;
    if (!v.name.trim()) { stopWith(ctx, 'Type a name.'); return; }
    if (!v.start !== !v.end) { stopWith(ctx, 'Type when it starts and when it ends.'); return; }
    if (v.start && v.end <= v.start) { stopWith(ctx, 'It ends before it starts. Look at AM and PM.'); return; }
    var ages = {};
    if (mine.weekly) {
      var age = function (text) { return String(text).trim() === '' ? null : /^\d+$/.test(String(text).trim()) ? Number(text) : NaN; };
      ages = { minAge: age(v.minAge), maxAge: age(v.maxAge) };
      if (isNaN(ages.minAge) || isNaN(ages.maxAge)) { stopWith(ctx, 'Type the ages as numbers, such as 5 and 6.'); return; }
      if (ages.minAge != null && ages.maxAge != null && ages.maxAge < ages.minAge) { stopWith(ctx, 'The oldest age is below the youngest age.'); return; }
    }
    mine.busy = true;
    mine.bad = '';
    ctx.render();
    kit().send(ctx, '/v1/goninja/sessions/' + encodeURIComponent(mine.id), { method: 'PATCH', body: Object.assign({ was: mine.was, name: v.name.trim(), start: v.start || null, end: v.end || null }, ages) }).then(function (res) {
      mine.busy = false;
      if (res && res.body && res.body.session) put(res.body.session);
      if (res && res.ok && res.body && res.body.session) { reread(mine.id); if (sheet === mine) closeSheet(ctx); ctx.toast('ok', 'Saved.'); return; }
      mine.bad = kit().silent(res) ? kit().UNSURE + ' Press Save again. It will not save twice.' : kit().said(res, 'This was not saved. Try again.');
      if (kit().codeOf(res) === 'changed' && res.body.session) {
        // What was typed stays. The next Save is against what the other person saved, so say what that is.
        mine.was = { name: res.body.session.name, days: res.body.session.days };
        mine.bad = 'Somebody changed this to "' + res.body.session.name + '", ' + times(res.body.session) + ' just now. Press Save again to use yours.';
      }
      if (sheet === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }
  /** Reads the list again first, so the paper is never from before the last child was added. */
  function printList(ctx, id) {
    if (printing) return;
    printing = id;
    oldPrint = weekBad = '';
    weekPages = null;
    ctx.render();
    kit().again(ctx, rosterKey(id)).then(function (said) {
      printing = '';
      if (!said.ok) { oldPrint = id; ctx.side.focusOn('cd-old', 'show'); ctx.render(); return; }
      ctx.render();
      root.print();
    });
  }
  /**
   * The whole week: the list of every day is asked for by itself, because who comes, how they get
   * here and the notes differ by day. One day that does not come back, or is not the day that was
   * asked for, and nothing is printed: no page ever has the list of another day.
   */
  function printWeek(ctx, id) {
    var row = roster(ctx, id);
    var asked = row.body ? (row.body.session.days || []).map(function (day) { return day.on; }) : [];
    if (printing || asked.length < 2) return;
    var failed = function () { printing = ''; weekPages = null; weekBad = id; ctx.side.focusOn('cd-week-bad', 'show'); ctx.render(); };
    printing = id + ':week';
    oldPrint = weekBad = '';
    weekPages = null;
    ctx.render();
    Promise.all(asked.map(function (on) { return ctx.api('/v1/goninja/sessions/' + encodeURIComponent(id) + '?on=' + on); })).then(function (all) {
      var good = all.every(function (res, n) { return res && res.ok && res.body && Array.isArray(res.body.kids) && res.body.on === asked[n] && res.body.session && res.body.session.id === id; });
      if (!good) { failed(); return; }
      printing = '';
      weekPages = { id: id, read: Date.now(), days: all.map(function (res) { return res.body; }) };
      ctx.render();
      // Once it is printed, the paper is the day on screen again: a later Print from the browser menu is never an older week.
      var done = function () { root.removeEventListener('afterprint', done); if (weekPages && weekPages.id === id) { weekPages = null; ctx.render(); } };
      if (root.addEventListener && root.removeEventListener) root.addEventListener('afterprint', done);
      root.print();
    }, failed);
  }
  /** Who was taken off this date before gets everything back too. */
  function canceledWords(body) {
    return ['This date is canceled.', body.creditsBack ? kit().plural(body.creditsBack, 'free credit is', 'free credits are') + ' open again.' : '', body.toLookAt ? kit().plural(body.toLookAt, 'payment needs', 'payments need') + ' an answer under Needs a look.' : ''].filter(Boolean).join(' ');
  }
  function saveStop(ctx) {
    var mine = sheet;
    var reason = (mine.values.reason || '').trim();
    if (mine.busy) return;
    if (reason.length < 3) { stopWith(ctx, 'Type why, in a few words.'); return; }
    mine.busy = true;
    mine.bad = '';
    ctx.render();
    kit().send(ctx, '/v1/goninja/sessions/' + encodeURIComponent(mine.id) + '/cancel', { method: 'POST', body: { reason: reason } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.session) { put(res.body.session); reread(mine.id); if (sheet === mine) closeSheet(ctx); ctx.toast('ok', canceledWords(res.body)); return; }
      mine.bad = kit().silent(res) ? kit().UNSURE + ' Close this and look at the date.' : kit().said(res, 'This was not saved. Try again.');
      if (sheet === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }

  function dialog(ctx) {
    if (!sheet) return '';
    var k = kit();
    var s = sheet.id ? sessionOf(ctx, sheet.id) : null;
    var on = s ? '<p class="gn-quiet">' + esc(ctx, s.name) + ', ' + dates(s) + ', ' + ctx.side.name(s.locationId) + '</p>' : '';
    if (sheet.kind === 'add') return k.sheetHtml(ctx, sheet.kid ? 'Add ' + esc(ctx, k.titled(sheet.kid)) : sheet.step === 'find' ? 'Add a child' : 'A new child', on + addBody(ctx), 'cd-close', sheet.step !== 'find');
    if (sheet.kind === 'spot') return k.sheetHtml(ctx, (sheet.step === 'off' ? 'Take off ' : '') + esc(ctx, k.titled(sheet.row.kid)), on + spotBody(ctx), 'cd-close');
    if (sheet.kind === 'edit') return k.sheetHtml(ctx, sheet.weekly ? 'Change the name, time or ages' : 'Change the name or time', on + editBody(ctx), 'cd-close');
    if (sheet.kind === 'date') return k.sheetHtml(ctx, sheet.night ? 'Add a Parent Night Out' : sheet.academy ? 'Add a class' : 'Add a date', dateBody(ctx), 'cd-close');
    return k.sheetHtml(ctx, weekly(s) ? 'Cancel this class?' : 'Cancel this date?', on + wrongHtml(ctx, sheet.bad) + box(ctx, 'reason', 'Why?', sheet.values.reason || '', ' maxlength="200"') + foot(ctx, 'cd-stop-save', weekly(s) ? 'Cancel this class' : 'Cancel this date'), 'cd-close');
  }

  /** Another date for this child, or off the list with what the refund rule says. gn-booking.js has both. */
  function away(ctx, what) {
    var row = sheet.row;
    var about = desk().aboutRow(row, sessionOf(ctx, sheet.id), sheet.may);
    var from = opener;
    sheet = null;
    opener = '';
    desk()[what](ctx, about, from);
  }
  function dropRow(id, spotId) { kit().each('roster|' + id + '|', function (list) { list.kids = list.kids.filter(function (row) { return row.spotId !== spotId; }); }); }

  /* ---- taps ---- */
  function openRow(ctx, id) { var body = opened(ctx); return body ? body.kids.filter(function (row) { return row.spotId === id; })[0] : null; }
  /** The roster on the screen. */
  function opened(ctx) {
    var id = ctx.ui.gnOpen;
    if (id === 'book') return null;
    if (!id) { var list = (data(ctx).body || { sessions: [] }).sessions.filter(function (s) { return ctx.kinds.indexOf(s.kind) >= 0 && s.status === 'on'; })[0]; id = list && list.id; }
    return id ? roster(ctx, id).body : null;
  }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('cd-') !== 0) return false;
    if (act !== 'cd-print-week') { weekPages = null; weekBad = ''; }
    var key = el.getAttribute('data-key');
    var id = el.getAttribute('data-id');
    var body;
    var row;
    if (act === 'cd-spots') {
      var s = sessionOf(ctx, id);
      if (!s) return true;
      boxes = {}; // one box at a time, so a half typed number is never left behind
      boxes[key] = { id: id, open: true, text: String(s.spots), was: s.spots, saving: false, bad: '', done: '', unsure: false };
      ctx.side.focusOn('cd-spots-' + key);
    }
    else if (act === 'cd-save') { saveSpots(ctx, key); return true; }
    else if (act === 'cd-cancel') { delete boxes[key]; ctx.side.focusOn('cd-n-' + key, true); }
    else if (act === 'cd-retry') { kit().stale('sessions|'); kit().stale('roster|'); }
    else if (act === 'cd-open') { ctx.go('#' + tabOf(el.getAttribute('data-kind')) + '/' + id); return true; }
    else if (act === 'cd-back') { ctx.side.focusOn('cd-open-' + ctx.ui.gnOpen, 'show'); ctx.go('#' + el.getAttribute('data-kind')); return true; }
    else if (act === 'cd-more') more[id] = !more[id];
    else if (act === 'cd-day') onDay[id] = el.getAttribute('data-on');
    else if (act === 'cd-member') ctx.openMember(id);
    else if (act === 'cd-print') { printList(ctx, id); return true; }
    else if (act === 'cd-print-week') { printWeek(ctx, id); return true; }
    else if (act === 'cd-print-old') { oldPrint = ''; ctx.render(); root.print(); return true; }
    else if (act === 'cd-facts') {
      body = opened(ctx);
      row = openRow(ctx, id);
      if (row) kit().openForm(ctx, row.kid, { memberId: row.kid.memberId, may: body.may, days: false, changed: function (fresh) {
        kit().each('roster|' + body.session.id + '|', function (list) { list.kids.forEach(function (one) { if (one.spotId === row.spotId) one.kid = Object.assign({}, fresh, { visit: one.kid.visit }); }); });
        reread(body.session.id);
      } }, el.id);
      return true;
    }
    else if (act === 'cd-add') {
      body = opened(ctx);
      if (body) { openSheet(ctx, { kind: 'add', step: 'find', id: body.session.id, place: body.session.locationId, may: body.may, key: kit().newKey(), q: '', hits: null, finding: false, values: blankChild(), kid: null, bad: '', busy: false }, el.id, 'cd-find'); }
      return true;
    }
    else if (act === 'cd-use' || act === 'cd-same') {
      sheet.kid = (act === 'cd-use' ? sheet.hits : sheet.same)[Number(el.getAttribute('data-at'))];
      sheet.step = 'form'; sheet.same = sheet.onList = null; sheet.bad = ''; sheet.key = kit().newKey();
      ctx.side.focusOn('gk-title');
    }
    else if (act === 'cd-new') {
      var words = sheet.q.trim().split(/\s+/);
      if (!sheet.values.first && words[0]) { sheet.values.first = words[0]; sheet.values.last = sheet.values.last || words.slice(1).join(' '); }
      sheet.step = 'form'; sheet.kid = null; sheet.bad = ''; sheet.onList = null;
      ctx.side.focusOn('cd-f-first');
    }
    else if (act === 'cd-find-back') { sheet.step = 'find'; sheet.kid = null; sheet.bad = ''; sheet.same = sheet.onList = null; ctx.side.focusOn('cd-find'); }
    else if (act === 'cd-one') {
      var both = [sheet.kid, sheet.onList[Number(el.getAttribute('data-at'))]];
      closeSheet(ctx);
      kit().askPair(ctx, both[0], both[1], 'cd-add');
      return true;
    }
    else if (act === 'cd-add-save' || act === 'cd-add-other') { saveAdd(ctx, act === 'cd-add-other'); return true; }
    else if (act === 'cd-spot') {
      body = opened(ctx);
      row = openRow(ctx, id);
      if (row) openSheet(ctx, { kind: 'spot', step: '', id: body.session.id, may: body.may, row: row, values: spotValues(row), base: spotValues(row), bad: '', busy: false }, el.id);
      return true;
    }
    else if (act === 'cd-spot-save') { saveSpot(ctx, false); return true; }
    else if (act === 'cd-past') past = !past;
    else if (act === 'cd-past-again') kit().stale('past|');
    else if (act === 'cd-move') { away(ctx, 'openMove'); return true; }
    else if (act === 'cd-part') { away(ctx, 'openPart'); return true; }
    else if (act === 'cd-caller') { var at = sheet.id; closeSheet(ctx); root.CrmGnCaller.start(ctx, { sessionId: at }); return true; }
    else if (act === 'cd-off' && desk() && (byCard(sheet.row) && sheet.row.payment || sheet.row.rule)) { away(ctx, 'openOff'); return true; }
    else if (act === 'cd-off') { sheet.step = 'off'; sheet.bad = ''; ctx.side.focusOn('cd-f-reason'); }
    else if (act === 'cd-off-save') { saveSpot(ctx, true); return true; }
    else if (act === 'cd-date') {
      var night = ctx.kinds.indexOf('parent_night_out') >= 0;
      var listed = data(ctx).body;
      if (academy(ctx)) openSheet(ctx, { kind: 'date', academy: true, mayPrice: listed && (listed.may.price || []).length ? listed.may.price : null, key: kit().newKey(), bad: '', busy: false, values: { kind: 'movement_academy', place: ctx.scope === 'all' ? '' : ctx.scope, name: '', from: '', weeks: '8', start: '', end: '', minAge: '', maxAge: '', spots: '10', price: '' } }, el.id);
      else openSheet(ctx, { kind: 'date', night: night, key: kit().newKey(), bad: '', busy: false, values: { kind: night ? 'parent_night_out' : 'summer_week', place: ctx.scope === 'all' ? '' : ctx.scope, name: night ? 'Parent Night Out' : '', from: '', to: '', start: '', end: '' } }, el.id);
      return true;
    }
    else if (act === 'cd-date-save') { saveDate(ctx); return true; }
    else if (act === 'cd-edit') {
      body = opened(ctx);
      if (body) openSheet(ctx, { kind: 'edit', id: body.session.id, weekly: weekly(body.session), was: { name: body.session.name, days: body.session.days }, values: editOf(body.session), bad: '', busy: false }, el.id, timeSet(body.session) ? 'cd-f-name' : 'cd-f-start');
      return true;
    }
    else if (act === 'cd-edit-save') { saveEdit(ctx); return true; }
    else if (act === 'cd-stop') { body = opened(ctx); if (body) openSheet(ctx, { kind: 'stop', id: body.session.id, values: { reason: '' }, bad: '', busy: false }, el.id, 'cd-f-reason'); return true; }
    else if (act === 'cd-stop-save') { saveStop(ctx); return true; }
    else if (act === 'cd-close') {
      if (!sheet || sheet.busy) return true;
      // X, Escape and Back do not answer "What you typed is not saved". Only its own two buttons do.
      if (sheet.touched && sheet.step !== 'find') { sheet.leave = true; ctx.side.focusOn('cd-leave-no'); } else closeSheet(ctx);
    }
    else if (act === 'cd-leave') { if (el.getAttribute('data-yes')) closeSheet(ctx); else { sheet.leave = false; kit().keepTyping(ctx); } }
    ctx.render();
    return true;
  }

  function onInput(target, ctx) {
    var id = String(target.id || '');
    if (id.indexOf('cd-spots-') === 0) {
      var box = boxes[id.slice(9)];
      if (!box) return true;
      box.text = target.value;
      box.bad = '';
      ctx.render(); // the words under the box follow what is typed
      return true;
    }
    if (id === 'cd-find' && sheet) { sheet.q = target.value; look(ctx); return true; }
    if (id.indexOf('cd-f-') !== 0 || !sheet) return false;
    var name = id.slice(5);
    sheet.values[name] = target.type === 'checkbox' ? target.checked : target.value;
    sheet.touched = true;
    if (name === 'noAllergies' || name === 'paidHow') ctx.render();
    var young = root.document.getElementById && root.document.getElementById('cd-young');
    if (young) young.textContent = youngWords(ctx);
    if (sheet.academy && (name === 'from' || name === 'weeks')) ctx.render(); // the last class follows what is typed
    if (name === 'kind') { sheet.values.name = sheet.values.name || (target.value === 'no_school_day' ? 'No School Day Camp' : ''); ctx.render(); }
    if (name === 'from' && !sheet.values.to && sheet.values.kind === 'summer_week' && target.value) {
      sheet.values.to = new Date(Date.parse(target.value + 'T12:00:00Z') + 4 * 86400000).toISOString().slice(0, 10);
      ctx.render();
    }
    return true;
  }
  /** True while something is typed that was not saved. */
  function dirty() { return !!(sheet && sheet.touched && sheet.step !== 'find') || Object.keys(boxes).some(function (key) { return boxes[key].open && boxes[key].text !== String(boxes[key].was); }); }
  function reset() { past = false; boxes = {}; onDay = {}; printing = oldPrint = weekBad = ''; weekPages = null; sheet = null; opener = ''; if (root.clearTimeout) root.clearTimeout(timer); }

  /** Enter saves the number, Escape puts the old one back. */
  if (root.document && root.document.addEventListener) root.document.addEventListener('keydown', function (event) {
    var id = String((event.target && event.target.id) || '');
    if (id.indexOf('cd-spots-') !== 0 || (event.key !== 'Enter' && event.key !== 'Escape')) return;
    event.preventDefault();
    var row = event.target.closest('.gn-spots-box');
    var next = row && row.querySelector(event.key === 'Enter' ? '[data-act="cd-save"]' : '[data-act="cd-cancel"]');
    if (next) next.click();
  });

  root.CrmCampsDesk = {
    page: page, data: data, on: on, dialog: dialog, handle: handle, onInput: onInput, reset: reset, dirty: dirty, dates: dates, times: times, agesOf: agesOf, classLine: classLine, spotsHtml: spotsHtml, wordsHtml: wordsHtml, KIND: KIND,
    // for gn-booking.js and gn-caller.js
    find: sessionOf, put: put, putRow: putRow, dropRow: dropRow,
  };
})(typeof window !== 'undefined' ? window : globalThis);
