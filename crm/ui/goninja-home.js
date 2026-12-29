/* Today on the Go Ninja side: a camp of today first, who comes to After School, today's party, what needs a look, and
 * what is coming up. It asks each list once and shares the answer with that list's own page. */
(function (root) {
  var FEW = 8; // of each on this page: not here yet, and here. The After School page has everybody.

  function kit() { return root.CrmGnKid; }
  function addDays(date, n) { return new Date(Date.parse(date + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
  function count(list) { return (list || []).length; }

  function partiesOn(ctx) { return !!root.CrmPartyDesk && root.CrmPartyDesk.mine(ctx.parties); }
  /** Today and the next seven days, one answer for each location. */
  function boards(ctx) {
    if (!partiesOn(ctx)) return [];
    return ctx.locations.map(function (id) { return { id: id, row: kit().ask(ctx, 'board|' + id + '|' + ctx.today, '/v1/parties/board?locationId=' + id + '&from=' + ctx.today + '&to=' + addDays(ctx.today, 7), 'times') }; });
  }
  function booked(list) {
    var out = [];
    list.forEach(function (one) { ((one.row.body && one.row.body.times) || []).forEach(function (time) { if (time.state === 'booked' && time.party) out.push(Object.assign({ place: one.id }, time)); }); });
    return out.sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
  }

  function stat(ctx, hash, number, words) {
    return '<button type="button" class="gn-stat" data-act="gh-go" data-hash="' + hash + '"><b>' + (number == null ? '<span aria-hidden="true">…</span><span class="gn-sr">Loading</span>' : number) + '</b><span>' + words + '</span></button>';
  }
  function row(lead, title, words, button) {
    return '<li>' + (lead ? '<strong class="gn-lead">' + lead + '</strong>' : '') + '<div class="gn-row-words"><strong>' + title + '</strong>' + (words ? '<span class="gn-quiet">' + words + '</span>' : '') + '</div>' + (button || '') + '</li>';
  }
  function open(ctx, attrs, hidden) { return kit().button(ctx, 'gh-go', 'Open<span class="gn-sr"> ' + ctx.esc(hidden) + '</span>', attrs, 'gn-in'); }
  function section(title, html, link) { return '<section class="gn-card"><div class="gn-card-head"><h2>' + title + '</h2>' + (link || '') + '</div>' + html + '</section>'; }
  function wait(words) { return '<p class="quiet" role="status">' + words + '</p>'; }
  function nameOf(ctx, party) { return ctx.esc(party.childName || 'Birthday child'); }

  /* ---- a camp or a night of today ---- */
  function dates(sessions) { return ((sessions && sessions.body && sessions.body.sessions) || []).filter(function (s) { return s.status === 'on'; }); }
  function isToday(ctx, s) { return (s.days || []).some(function (day) { return day.on === ctx.today; }); }
  function isNight(s) { return s.kind === 'parent_night_out'; }
  /** A Movement Academy class meets once a week for months. Only its class days are "today", and only its start is "coming up". */
  function isWeekly(s) { return s.kind === 'movement_academy'; }
  function tabOf(kind) { return kind === 'parent_night_out' ? 'nights' : kind === 'movement_academy' ? 'academy' : 'camps'; }
  function hashOf(s) { return '#' + tabOf(s.kind) + '/' + s.id; }
  /** One card for each. Camps come before After School, and tonight comes after it. A night that is over
   *  is first while somebody waits for a parent. */
  function runningHtml(ctx, sessions, tonight) {
    var k = kit();
    return dates(sessions).filter(function (s) { return tonight ? isNight(s) && isToday(ctx, s) : s.late || (isToday(ctx, s) && !isNight(s)); }).sort(function (a, b) { return (b.late ? 1 : 0) - (a.late ? 1 : 0); }).map(function (s) {
      var place = ctx.locations.length > 1 ? ' · ' + ctx.side.name(s.locationId) : '';
      var here = s.here || { in: 0, pickedUp: 0 };
      var todo = s.taken - here.in - here.pickedUp;
      var words = s.late ? k.plural(s.late, 'kid is', 'kids are') + ' still here' + place
        : root.CrmCampsDesk.times({ days: s.days.filter(function (day) { return day.on === ctx.today; }) }) + place;
      return section(ctx.esc(s.name) + (s.late ? ', last night' : ' today'), (s.late ? '' : '<p class="gn-now"><strong>' + k.plural(s.taken, 'kid') + ' signed up</strong>' + (s.taken ? '<span>' + here.in + ' here now · ' + here.pickedUp + ' picked up' + (todo > 0 ? ' · ' + todo + ' not here yet' : '') + '</span>' : '') + '</p>') +
        '<p class="gn-quiet">' + words + '</p>' + k.button(ctx, 'gh-go', (s.late ? 'Open the list' : 'Open the list and check in') + '<span class="gn-sr"> ' + ctx.esc(s.name) + '</span>', { 'data-hash': hashOf(s), id: 'gh-now-' + s.id }, 'big primary'));
    }).join('');
  }

  function kidsHtml(ctx, answer) {
    var k = kit();
    var desk = root.CrmAfterSchool;
    var all = k.button(ctx, 'gh-go', 'See all', { 'data-hash': '#afterschool', id: 'gh-all' }, 'textbtn');
    if (answer.state === 'error') return section('After School', k.errorHtml(ctx, answer.message, 'gh-retry'));
    if (!answer.body) return section('After School', wait('Loading the list.') + '<div class="gn-wait" aria-hidden="true"><i></i><i></i><i></i></div>');
    var today = answer.body.kids.filter(function (kid) { return !kid.startsLater && (kid.comesToday || kid.visit); });
    // First who is not here yet, then who is waiting for a parent. A child who is checked in or picked up
    // stays on the same line with Undo, so a second press never lands on the next child.
    var todo = today.filter(function (kid) { return !kid.visit; });
    var here = today.filter(function (kid) { return kid.visit && !kid.visit.leftAt; });
    var list = k.steady('home', ctx.today, todo.slice(0, FEW).concat(here.slice(0, FEW)), today, function (kid) { return kid.memberId; });
    var gone = today.filter(function (kid) { return kid.visit && kid.visit.leftAt && list.indexOf(kid) < 0; }).length;
    var html = list.map(function (kid) {
      return '<li><div class="gn-row-words"><strong class="gn-name">' + ctx.esc(k.titled(kid)) + '</strong>' + k.pickupHtml(ctx, kid) + k.allergyHtml(ctx, kid) + k.noteHtml(ctx, kid) + '</div>' + k.visitHtml(ctx, kid, desk.how(ctx, answer.body, kid)) + '</li>';
    }).join('');
    return section('After School' + (ctx.locations.length > 1 ? ' in Waunakee' : ''), (html ? '<ul class="gn-rows">' + html + '</ul>' : '<p class="gn-quiet">' + (gone ? 'Everybody was picked up.' : answer.body.camp ? 'No After School today.' : 'Nobody comes today.') + '</p>') +
      (today.length - gone > list.length ? k.button(ctx, 'gh-go', 'See all ' + today.length + ' kids', { 'data-hash': '#afterschool' }, 'big') : '') + (gone && html ? '<p class="gn-quiet">' + k.plural(gone, 'kid') + ' picked up already.</p>' : '') + (today.length ? desk.breaksHtml(ctx) : ''), all);
  }

  function partyHtml(ctx, list, parties) {
    var k = kit();
    var bad = list.filter(function (one) { return one.row.state === 'error'; })[0];
    if (bad) return section('Today’s party', k.errorHtml(ctx, bad.row.message, 'gh-retry'));
    if (list.some(function (one) { return !one.row.body; })) return section('Today’s party', wait('Loading the parties.'));
    var today = parties.filter(function (time) { return time.date === ctx.today; });
    return section(today.length > 1 ? 'Today’s parties' : 'Today’s party', today.length ? '<ul class="gn-rows">' + today.map(function (time) {
      var p = time.party;
      return row(k.clock(time.time), nameOf(ctx, p) + (p.childAge ? ' turns ' + ctx.esc(p.childAge) : ''), [(p.children != null ? p.children + ' of ' + p.maxChildren + ' kids' : ''), p.waiversSigned != null ? k.plural(p.waiversSigned, 'waiver') + ' signed' : '', list.length > 1 ? ctx.side.name(time.place) : ''].filter(Boolean).join(' · '),
        open(ctx, { 'data-party': p.id }, nameOf(ctx, p)));
    }).join('') + '</ul>' : '<p class="gn-quiet">No party today.</p>');
  }

  /** Each line says what is wrong in words, and has one button. */
  function lookHtml(ctx, after, list, parties, sessions) {
    var k = kit();
    var rows = [];
    var camps = root.CrmGnBooking ? root.CrmGnBooking.todayRows(ctx) : [];
    camps.slice(0, camps.length > 4 ? 3 : 4).forEach(function (one) { rows.push(row('', ctx.esc(one.title), ctx.esc(one.words), open(ctx, { 'data-hash': one.hash }, one.title))); });
    if (camps.length > 4) rows.push(row('', 'And ' + (camps.length - 3) + ' more about camps and nights', '', open(ctx, { 'data-hash': '#camps' }, 'Camps')));
    if (root.CrmPartyDesk && root.CrmPartyDesk.pending()) rows.push(row('', 'A party payment has no answer yet', 'Do not charge again. Open the party board.', open(ctx, { 'data-hash': '#parties' }, 'the party board')));
    list.forEach(function (one) {
      var a = (one.row.body && one.row.body.attention) || {};
      var n = count(a.paidWithoutTime) + count(a.beingChecked) + count(a.needsCheck) + count(a.refundsOwed);
      if (n) rows.push(row('', k.plural(n, 'party needs', 'parties need') + ' a look', ctx.side.name(one.id), open(ctx, { 'data-hash': '#parties' }, 'the party board')));
    });
    list.forEach(function (one) {
      var n = count(one.row.body && one.row.body.notFinished);
      if (n) rows.push(row('', k.plural(n, 'party was', 'parties were') + ' not finished online', ctx.side.name(one.id) + '. Call them.', open(ctx, { 'data-hash': '#parties' }, 'the party board')));
    });
    parties.filter(function (time) { return time.party.waiversMissing > 0 && time.date <= addDays(ctx.today, 3); }).forEach(function (time) {
      rows.push(row('', k.plural(time.party.waiversMissing, 'party guest has', 'party guests have') + ' no waiver', nameOf(ctx, time.party) + '’s party, ' + (time.date === ctx.today ? 'today' : k.dayText(time.date, { weekday: 'long' })), open(ctx, { 'data-party': time.party.id }, nameOf(ctx, time.party))));
    });
    (root.CrmAfterSchoolSpots ? root.CrmAfterSchoolSpots.lookRows(after && after.body) : []).forEach(function (one) { rows.push(row('', one[0], one[1], open(ctx, { 'data-hash': '#afterschool' }, 'After School'))); });
    ((after && after.body && after.body.kids) || []).filter(function (kid) { return kid.tuition && kid.tuition.declined; }).forEach(function (kid) {
      rows.push(row('', ctx.esc(k.fullName(kid)) + '’s card was declined', 'After School' + (kid.tuition.weeklyCents != null ? ', ' + ctx.money(kid.tuition.weeklyCents) : ''), open(ctx, { 'data-member': kid.memberId }, k.fullName(kid))));
    });
    // A class is looked at before it starts. After that it is not here week after week: its list says the same.
    dates(sessions).filter(function (s) { return s.to >= ctx.today && s.from <= addDays(ctx.today, 7) && (!isWeekly(s) || s.from >= ctx.today); }).forEach(function (s) {
      var words = ctx.esc(s.name) + ', ' + root.CrmCampsDesk.dates(s) + (ctx.locations.length > 1 ? ', ' + ctx.side.name(s.locationId) : '');
      var hash = hashOf(s);
      if (s.taken > s.spots) rows.push(row('', s.taken + ' kids for ' + s.spots + ' spots', words + '. Sign-up is closed.', open(ctx, { 'data-hash': hash }, s.name)));
      if (s.missing && s.missing.allergies > 0) rows.push(row('', k.plural(s.missing.allergies, 'kid has', 'kids have') + ' nothing on file about allergies', words, open(ctx, { 'data-hash': hash }, s.name)));
    });
    return rows.length ? section('Needs a look', '<ul class="gn-rows">' + rows.join('') + '</ul>') : '';
  }

  /** Families who asked something on goninja.net. */
  function asksHtml(ctx) {
    return root.CrmWebAsks && ctx.web ? root.CrmWebAsks.todayHtml(ctx.web, function (html) { return section('Asked on the website', html); }) : '';
  }

  /** Where camps are off, nobody may think that there are none: the sign-ups are still only in GymDesk. */
  function campsOffHtml(ctx) {
    var ready = (ctx.side.sides() || {}).camps || [];
    var off = ctx.locations.filter(function (id) { return ready.indexOf(id) < 0; });
    return off.length ? '<p class="gn-quiet">Camps, no-school days and Parent Night Out' + (off.length < ctx.locations.length ? ' in ' + ctx.side.name(off[0]) : '') + ' are not in the CRM yet. Look in GymDesk.</p>' : '';
  }

  function nextHtml(ctx, list, parties, sessions) {
    var k = kit();
    var rows = [];
    var by = {};
    parties.filter(function (time) { return time.date > ctx.today; }).forEach(function (time) { (by[time.date] = by[time.date] || []).push(time); });
    Object.keys(by).sort().slice(0, 3).forEach(function (date) {
      rows.push([date, row(k.dayText(date, { weekday: 'short' }), k.plural(by[date].length, 'party', 'parties'), by[date].map(function (time) { return k.clock(time.time); }).join(', '), open(ctx, { 'data-hash': '#parties' }, 'the parties'))]);
    });
    // Classes that start on one day are one line, so they do not push the next camp or night off the list.
    var starts = {};
    dates(sessions).filter(function (s) { return isWeekly(s) && s.from > ctx.today; }).forEach(function (s) { (starts[s.from + '|' + s.locationId] = starts[s.from + '|' + s.locationId] || []).push(s); });
    Object.keys(starts).sort().slice(0, 2).forEach(function (key) {
      var group = starts[key];
      var taken = group.reduce(function (sum, s) { return sum + s.taken; }, 0);
      rows.push([group[0].from, row(k.dayText(group[0].from), group.length > 1 ? 'Movement Academy: ' + group.length + ' classes start' : ctx.esc(group[0].name) + ' starts', taken + ' signed up' + (ctx.locations.length > 1 ? ' · ' + ctx.side.name(group[0].locationId) : ''),
        open(ctx, { 'data-hash': group.length > 1 ? '#academy' : hashOf(group[0]) }, group.length > 1 ? 'Movement Academy' : group[0].name))]);
    });
    dates(sessions).filter(function (s) { return !isWeekly(s) && s.to >= ctx.today && !isToday(ctx, s); }).slice(0, 4).forEach(function (s) {
      rows.push([s.from, row(k.dayText(s.from), ctx.esc(s.name), s.taken + ' signed up · ' + (s.signUp === 'open' ? k.plural(s.left, 'spot') + ' left' : ctx.esc(s.signUp === 'full' ? 'Full' : 'Sign-up is closed')) + (ctx.locations.length > 1 ? ' · ' + ctx.side.name(s.locationId) : ''),
        open(ctx, { 'data-hash': hashOf(s) }, s.name))]);
    });
    if (sessions && sessions.state === 'error') return section('Coming up', k.errorHtml(ctx, sessions.message, 'gh-retry'));
    if (sessions && !sessions.body) return section('Coming up', wait('Loading the dates.'));
    rows.sort(function (a, b) { return a[0].localeCompare(b[0]); });
    var none = list.some(function (one) { return !one.row.body && one.row.state !== 'error'; }) ? 'Loading.' : sessions ? 'Nothing in the next days.' : list.length ? 'No party in the next 7 days.' : '';
    return section('Coming up', (rows.length ? '<ul class="gn-rows">' + rows.map(function (one) { return one[1]; }).join('') + '</ul>' : none ? wait(none) : '') + campsOffHtml(ctx));
  }

  function page(ctx) {
    var k = kit();
    var after = root.CrmAfterSchool && root.CrmAfterSchool.on(ctx) ? root.CrmAfterSchool.data(ctx) : null;
    var sessions = root.CrmCampsDesk && root.CrmCampsDesk.on(ctx) ? root.CrmCampsDesk.data(ctx) : null;
    var list = boards(ctx);
    var parties = booked(list);
    var loaded = !list.some(function (one) { return !one.row.body; });
    var today = parties.filter(function (time) { return time.date === ctx.today; }).length;
    // A camp of today comes before everything else. Without one it is the next night, or the next camp, at every location that has it that day.
    var now = dates(sessions).filter(function (s) { return isToday(ctx, s); });
    var next = dates(sessions).filter(function (s) { return !isWeekly(s) && s.to >= ctx.today && !isToday(ctx, s); });
    var first = next.filter(isNight)[0] || next[0];
    // A class of today does not hide the next night or camp.
    var nights = now.some(function (s) { return !isWeekly(s); }) ? now.filter(isNight) : next.filter(function (s) { return s.from === first.from && s.kind === first.kind; });
    var kids = after && after.body ? root.CrmAfterSchool.counts(after.body.kids).today : after && after.state === 'error' ? '?' : null;
    var signedUp = function (s) { return stat(ctx, hashOf(s), s.taken, 'Signed up for ' + ctx.esc(s.name) + ', ' + (isToday(ctx, s) ? 'today' : k.dayText(s.from)) + (ctx.locations.length > 1 ? ' · ' + ctx.side.name(s.locationId) : '')); };
    var noSchool = !!(after && after.body && after.body.camp) && !kids;
    var stats = now.filter(function (s) { return !isNight(s); }).map(signedUp).join('') + (after && !noSchool ? stat(ctx, '#afterschool', kids, 'After-school ' + (kids === 1 ? 'kid' : 'kids') + ' today') : '') +
      (list.length ? stat(ctx, '#parties', loaded ? today : list.some(function (one) { return one.row.state === 'error'; }) ? '?' : null, today === 1 ? 'Party today' : 'Parties today') : '') +
      nights.map(signedUp).join('') +
      stat(ctx, '#messages', ctx.unread, (ctx.unread === 1 ? 'Message to answer' : 'Messages to answer') + (ctx.unread && ctx.scope !== 'all' && ctx.side.schools([]).length > 1 ? ' at both locations' : ''));
    var running = runningHtml(ctx, sessions), tonight = runningHtml(ctx, sessions, true);
    var numbers = root.CrmStudio && root.CrmStudio.ninjaTrendsHtml ? root.CrmStudio.ninjaTrendsHtml({ esc: ctx.esc, ui: ctx.ui, locations: ctx.locations }) : '';
    return '<div class="gn-head"><div><h1>' + k.dayText(ctx.today, { weekday: 'long', month: 'long', day: 'numeric' }) + '</h1><p class="lede">Go Ninja ' + ctx.locations.map(ctx.side.name).join(' and ') + '</p></div>' +
      (ctx.mayEnroll || mayBook(ctx) ? '<div class="gn-head-acts">' + (ctx.mayEnroll ? '<button type="button" class="big" data-act="open-enroll">Enroll a child</button>' : '') + (mayBook(ctx) ? k.button(ctx, 'gc-open', 'Book a camp for a family', { id: 'gc-open' }, 'big primary') : '') + '</div>' : '') + '</div>' +
      numbers +
      '<div class="gn-stats">' + stats + '</div><div class="gn-home' + (after ? '' : ' one') + '">' + (after ? '<div>' + running + kidsHtml(ctx, after) + tonight + '</div>' : '') + '<div>' + (after ? '' : running + tonight) + (list.length ? partyHtml(ctx, list, parties) : '') + asksHtml(ctx) + lookHtml(ctx, after, list, parties, sessions) + nextHtml(ctx, list, parties, sessions) + '</div></div>' + (ctx.side.signOutHtml ? ctx.side.signOutHtml(ctx) : '');
  }

  function mayBook(ctx) { return !!(root.CrmGnBooking && root.CrmGnCaller && root.CrmGnBooking.mayBook(ctx)); }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('gh-') !== 0) return false;
    if (act === 'gh-retry') { kit().stale('after|'); kit().stale('sessions|'); kit().stale('board|'); kit().stale('booking|'); ctx.render(); return true; }
    var member = el.getAttribute('data-member');
    var party = el.getAttribute('data-party');
    if (member) { ctx.openMember(member); ctx.render(); return true; }
    if (party) { openParty(ctx, party); return true; }
    ctx.go(el.getAttribute('data-hash'));
    return true;
  }

  /** A child in Find: opens the list the child is on, at that child. Nobody is checked in from Find. */
  function openFound(ctx, id) {
    var one = ctx.side.foundHit(id);
    if (!one) return;
    if (ctx.scope !== 'all' && ctx.scope !== one.locationId) { ctx.side.to(one.locationId); ctx.moved(true); }
    if (one.partyId) { openParty(ctx, one.partyId); return; }
    if (root.CrmAfterSchool) root.CrmAfterSchool.reset();
    ctx.go(one.where === 'after_school' ? '#afterschool' : '#' + tabOf(one.kind) + '/' + one.sessionId);
    kit().seek(ctx, one.memberId || one.kidId);
    ctx.render();
  }
  function openParty(ctx, party) {
    ctx.go('#parties');
    root.CrmPartyDesk.handle('pd-party', { getAttribute: function (name) { return name === 'data-id' ? party : null; } }, ctx.parties);
  }

  root.CrmGoNinjaHome = { page: page, openFound: openFound, handle: handle, onInput: function () { return false; }, reset: function () {} };
})(typeof window !== 'undefined' ? window : globalThis);
