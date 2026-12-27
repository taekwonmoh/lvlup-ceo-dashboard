/* Check-in on the live desk: Find, a profile, a class list, and the door desk. The server is
 * asked first, and the screen says "In at 4:32 PM" only after it answers. */
(function (root) {
  var here = {};      // member id -> { at } for today. One saved here also has `saved`, when the server said yes, and its school. One from
                      // the server has `seen`, when it was asked, and the class in `seenIn`
  var hereOn = '';    // the day `here` is about
  var busy = {};      // member id -> true while the server is asked
  var cards = [];     // the result bar: the newest check-in, or one for each child of "Check in all", and every one that failed.
                      // { memberId, name, tone ('wait', 'ok' or 'bad'), text, action, sessionId, school, checkinId }
  var LAGS = 90000;   // Today's own list can be up to a minute old when it comes from the database's memory
  var STAYS = 60000;  // a good result leaves by itself after a minute
  var leaving = null;
  var door = { q: '', hits: null, state: '', seq: 0 };

  var STATUS = { hold: 'on hold', cancelled: 'canceled' };

  function clock(iso) {
    var when = new Date(iso || NaN);
    if (isNaN(when.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(when);
  }

  /** GymDesk imports and class list marks say who came, not when. */
  function inText(at, bySystem) {
    if (bySystem) return 'Checked in by the system' + (clock(at) ? ' at ' + clock(at) : '');
    return clock(at) ? 'In at ' + clock(at) : 'Came today';
  }

  function draw(ctx) { ctx.ui.holdScroll = true; ctx.render(); leaveLater(); }

  /** Takes the bar off the page itself. Drawing the page again could wipe what somebody is typing. */
  function leaveLater() {
    clearTimeout(leaving);
    leaving = null;
    if (!cards.some(function (row) { return row.tone === 'ok'; })) return;
    leaving = setTimeout(function () {
      var bar = root.document && root.document.querySelector('.ci-bar');
      if (bar && bar.contains(root.document.activeElement)) { leaveLater(); return; }
      settle();
      if (bar && !cards.length) bar.remove();
      else if (bar) [].slice.call(bar.querySelectorAll('.ci-card.ok')).forEach(function (row) { row.remove(); });
    }, STAYS);
    if (leaving && leaving.unref) leaving.unref(); // the tests run without a browser
  }

  /** Good results are done with. One that failed stays until somebody closes it or it works. */
  function settle(exceptId) { cards = cards.filter(function (row) { return row.tone === 'bad' && row.memberId !== exceptId; }); }

  /** Someone at the desk is still typing when an answer lands. Leave the cursor where it was. */
  function drawTyping(ctx) {
    var box = root.document.activeElement;
    var caret = box && box.id === 'ci-q' ? box.selectionStart : -1;
    draw(ctx);
    var next = caret >= 0 ? root.document.getElementById('ci-q') : null;
    if (!next) return;
    next.focus();
    try { next.setSelectionRange(caret, caret); } catch (err) { /* older browsers */ }
  }

  /**
   * Today's check-ins from the server, so a second person at the desk sees them too. `asked` is when this
   * page asked, and `scope` the school it asked for, or 'all'.
   */
  function seed(pack, today, asked, scope) {
    if (hereOn !== today) { here = {}; hereOn = today; }
    var rows = (pack && pack.recentCheckins) || [];
    // Another desk may have pressed Undo or "Did not come" since. Only what was saved here just before this was asked, or after, is kept.
    Object.keys(here).forEach(function (id) {
      var mine = here[id];
      if (mine.saved && (!asked || mine.saved > asked - LAGS || (scope && scope !== 'all' && scope !== mine.school))) return;
      if (!rows.some(function (row) { return row.memberId === id; })) delete here[id];
    });
    rows.forEach(function (row) {
      if (row.date === today && row.memberId && !here[row.memberId]) here[row.memberId] = { at: row.at, bySystem: row.bySystem, seenIn: row.sessionId || '', seen: asked || 0 };
    });
  }

  /**
   * The class list, asked for after this page knew the child was in for this class (or at the door, on this page),
   * says the child is not in: another desk took it back.
   */
  function notIn(id, sessionId, asked) {
    var mine = here[id];
    if (!mine) return;
    if (mine.saved ? (!mine.sessionId || mine.sessionId === sessionId) && mine.saved < asked - 5000 : mine.seenIn === sessionId && mine.seen < asked) delete here[id];
  }

  function reasonFor(res, name, place) {
    var error = (res.body && res.body.error) || {};
    if (res.offline) return { text: 'The CRM did not answer. Try again to be sure ' + name + ' is checked in.', action: 'again' };
    if (error.code === 'checkin_disabled') return { text: 'Check-in is not turned on yet, so ' + name + ' was not checked in. Ask an administrator.' };
    if (error.code === 'inactive_membership') return { text: name + ' has no active membership at ' + place + '. Nothing was recorded.' };
    if (error.code === 'membership_frozen') return { text: name + '’s membership is on hold. Nothing was recorded.', action: 'anyway' };
    if (error.code === 'waiver_required') return { text: name + ' needs to sign a waiver first. Nothing was recorded.' };
    if (res.status === 401) return { text: 'Your sign-in ran out. Sign in again, then check ' + name + ' in.' };
    if (res.status === 403 || res.status === 404) return { text: name + ' could not be checked in with your login. Nothing was recorded.' };
    return { text: 'That did not save. ' + name + ' was not checked in.', action: 'again' };
  }

  function cardOf(id) { return cards.filter(function (row) { return row.memberId === id; })[0] || null; }
  /** One result for each student, in the order they came in. */
  function put(card) {
    var at = cards.map(function (row) { return row.memberId; }).indexOf(card.memberId);
    if (at < 0) cards.push(card); else cards[at] = card;
    return card;
  }

  /** who: { id, name, school }. A class sends its own id and school. `together` keeps the results of the others. */
  function start(ctx, who, opts) {
    opts = opts || {};
    if (!who || !who.id || busy[who.id]) return;
    busy[who.id] = true;
    if (!opts.together) settle(who.id);
    // The bar is there from the tap on, so nothing comes up under the next tap when the answer lands.
    put({ memberId: who.id, name: who.name, tone: 'wait', text: 'Checking in…' });
    draw(ctx);
    var body = { memberId: who.id, locationId: who.school, source: 'staff' };
    if (opts.sessionId) body.sessionId = opts.sessionId;
    if (opts.anyway) body.checkinOverride = true;
    ctx.api('/v1/checkins', { method: 'POST', body: body }).then(function (res) {
      delete busy[who.id];
      var card = { memberId: who.id, name: who.name, school: who.school, sessionId: opts.sessionId || '' };
      var saved = res.ok && res.body && (res.body.result === 'recorded' || res.body.result === 'duplicate');
      // Another student was tapped since. The time in the list says this one is in, and the bar is about the newest.
      if (!saved || cardOf(who.id)) put(card);
      if (!saved) {
        var why = reasonFor(res, who.name, ctx.school(who.school).name);
        card.tone = 'bad'; card.text = why.text; card.action = why.action || '';
        draw(ctx);
        return;
      }
      here[who.id] = { at: res.body.checkedInAt, sessionId: opts.sessionId || '', saved: Date.now(), school: who.school };
      card.tone = 'ok';
      card.checkinId = res.body.id || '';
      card.text = res.body.result === 'recorded' ? inText(res.body.checkedInAt) : 'Already in at ' + clock(res.body.checkedInAt);
      card.action = res.body.result === 'recorded' && card.checkinId ? 'undo' : '';
      card.note = res.body.accessNote || '';
      draw(ctx);
      ctx.changed(who.id);
    });
  }

  /** One request for each child. Each has its own answer and its own Undo. */
  function startAll(ctx, people) {
    settle();
    (people || []).filter(function (who) { return !busy[who.id]; }).forEach(function (who) { put({ memberId: who.id, name: who.name, tone: 'wait', text: 'Checking in…' }); });
    (people || []).forEach(function (who) { start(ctx, who, { together: true }); });
  }

  function undo(ctx, id) {
    var was = id ? cardOf(id) : cards[0];
    if (!was || !was.checkinId || busy[was.memberId]) return;
    busy[was.memberId] = true;
    draw(ctx);
    ctx.api('/v1/checkins/' + encodeURIComponent(was.checkinId), { method: 'DELETE' }).then(function (res) {
      delete busy[was.memberId];
      if (!res.ok) {
        put({ memberId: was.memberId, name: was.name, tone: 'bad', text: res.offline ? 'The CRM did not answer. Try Undo again.' : 'That was not undone. ' + was.name + ' is still checked in.', action: 'undo', checkinId: was.checkinId });
        draw(ctx);
        return;
      }
      delete here[was.memberId];
      put({ memberId: was.memberId, name: was.name, tone: 'ok', text: 'Check-in removed.', action: '' });
      draw(ctx);
      ctx.changed(was.memberId);
    });
  }

  function attrs(esc, who, sessionId) {
    return ' data-id="' + esc(who.id) + '" data-name="' + esc(who.name) + '" data-school="' + esc(who.school) + '"' + (sessionId ? ' data-session="' + esc(sessionId) + '"' : '');
  }

  /** The results, in a bar over the bottom of the screen. It takes no room in the page, so no list moves under a finger.
   * over: 'page', 'sheet' (a class, an event or a student is open) or 'find'. Every version names the student. */
  function barHtml(esc, over) {
    return cards.length ? '<div class="ci-bar" data-over="' + (over || 'page') + '">' + cards.map(function (card) { return oneCard(esc, card); }).join('') + '</div>' : '';
  }
  function oneCard(esc, card) {
    var act = card.action === 'undo' ? '<button type="button" class="textbtn" data-act="ci-undo" data-id="' + esc(card.memberId) + '"' + (busy[card.memberId] ? ' disabled' : '') + '>Undo</button>'
      : card.action === 'again' ? '<button type="button" class="textbtn" data-act="ci-go"' + attrs(esc, { id: card.memberId, name: card.name, school: card.school }, card.sessionId) + '>Try again</button>'
      : card.action === 'anyway' ? '<button type="button" class="textbtn" data-act="ci-anyway"' + attrs(esc, { id: card.memberId, name: card.name, school: card.school }, card.sessionId) + '>Check in anyway</button>'
      : card.action === 'mark-anyway' ? '<button type="button" class="textbtn" data-act="ci-mark" data-came="1" data-anyway="1" data-booking="' + esc(card.bookingId) + '"' + attrs(esc, { id: card.memberId, name: card.name, school: card.school }) + '>Check in anyway</button>' : '';
    return '<div class="ci-card ' + card.tone + '" role="' + (card.tone === 'bad' ? 'alert"><span>' : 'status"><span><strong>' + esc(card.name) + '</strong> ') + esc(card.text) + (card.note ? '<span class="ci-note">' + esc(card.note) + '</span>' : '') + '</span>' +
      '<span class="ci-acts">' + act + '<button type="button" class="textbtn" data-act="ci-close" data-id="' + esc(card.memberId) + '">Close</button></span></div>';
  }

  /** One button that turns into the time once the person is in. inAt is a time the page already knows. */
  function buttonHtml(esc, who, opts) {
    opts = opts || {};
    // In a class list, being in for an earlier class today is not being in for this one.
    var known = here[who.id] && (!opts.sessionId || here[who.id].sessionId === opts.sessionId) ? here[who.id] : null;
    if (opts.inAt || known) return '<span class="ci-in' + (!opts.inAt && known.bySystem ? ' by-system' : '') + '">' + esc(opts.inAt ? inText(opts.inAt) : inText(known.at, known.bySystem)) + '</span>';
    return '<button type="button" class="' + (opts.cls || 'chip') + '" data-act="ci-go"' + attrs(esc, who, opts.sessionId) + (busy[who.id] ? ' disabled' : '') + '>' + (busy[who.id] ? 'Checking in…' : 'Check in') + '</button>';
  }

  var WHY = {
    membership_frozen: 'membership is on hold', inactive_membership: 'no active membership at this school', waiver_required: 'needs to sign a waiver',
    moved_up: 'moved up from the waitlist after class started', booked_again: 'staff said “Did not come” before this booking',
  };

  function markHtml(esc, who, row, came, label) {
    return '<button type="button" class="chip" data-act="ci-mark" data-came="' + (came ? '1' : '') + '" data-booking="' + esc(row.id) + '"' + attrs(esc, who) +
      ' aria-label="' + esc(label + ', ' + who.name) + '"' + (busy[who.id] ? ' disabled' : '') + '>' + label + '</button>';
  }

  /** One booked student in a class list: what happened, and the one thing staff can do about it.
   * about: { sessionId, today, canMark }. canMark means class has started and this login may still say who came. */
  function rosterHtml(esc, who, row, about) {
    var booked = row.status !== 'waitlist';
    if (row.status === 'no_show' && !row.inThisClass) {
      return { note: 'Did not come', action: about.canMark ? markHtml(esc, who, row, true, 'Undo') : '' };
    }
    if (row.inThisClass) {
      return {
        note: inText(row.attendance && !row.checkedInAt ? '' : row.checkedInAt, row.bySystem).replace('Came today', 'Came'), good: true,
        action: about.canMark && booked ? markHtml(esc, who, row, false, 'Did not come') : '',
      };
    }
    var why = row.notInBecause ? 'Not checked in: ' + (WHY[row.notInBecause] || 'ask a school lead') : '';
    // A reservation counts once class has started, so staff can always say the student did not come.
    var absent = !why && about.canMark && row.status === 'booked' && (row.kind || 'member') === 'member' ? markHtml(esc, who, row, false, 'Did not come') : '';
    if (about.today) {
      var go = buttonHtml(esc, who, { sessionId: about.sessionId, inAt: row.checkedInAt });
      return { note: why, action: absent ? '<span class="ci-acts">' + go + absent + '</span>' : go };
    }
    if (row.checkedInAt) return { note: 'Came', good: true, action: absent };
    return { note: why, action: why && about.canMark ? markHtml(esc, who, row, true, 'Check in') : absent };
  }

  /** Staff say a booked student came or did not. One tap, and the list says so once the server answers. */
  function mark(ctx, who, bookingId, came, anyway) {
    if (!bookingId || busy[who.id]) return;
    busy[who.id] = true;
    settle(who.id);
    draw(ctx);
    ctx.api('/v1/schedule/bookings/' + encodeURIComponent(bookingId) + '/came', { method: 'POST', body: anyway ? { came: came, checkinOverride: true } : { came: came } }).then(function (res) {
      delete busy[who.id];
      if (res.ok) { delete here[who.id]; draw(ctx); ctx.changed(who.id); return; }
      var error = (res.body && res.body.error) || {};
      var card = put({ memberId: who.id, name: who.name, school: who.school, tone: 'bad', bookingId: bookingId });
      if (came && error.code in WHY) {
        var why = reasonFor(res, who.name, ctx.school(who.school).name);
        card.text = why.text;
        card.action = why.action ? 'mark-anyway' : '';
      } else card.text = res.offline ? 'The CRM did not answer. Try again to be sure it saved.' : res.status < 500 && error.message ? error.message : 'That did not save. Try again.';
      draw(ctx);
    });
  }

  /* ---- owners and leads: coming bookings the system would leave out. Only a list; nothing here saves. ---- */

  var ahead = null; // { students, days, more, error }
  var aheadOpen = false;
  var aheadAsked = 0;

  function loadAhead(ctx) {
    var asked = aheadAsked += 1;
    ctx.api('/v1/schedule/will-not-check-in').then(function (res) {
      if (asked !== aheadAsked) return;
      var ok = res.ok && res.body && Array.isArray(res.body.students);
      ahead = ok ? res.body : { students: [], error: res.offline ? 'The CRM did not answer.' : 'The list did not load.' };
      draw(ctx);
    });
  }

  function dayWord(on) { return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(on + 'T12:00:00Z')); }

  function aheadWhy(row) {
    var first = row.classes[0].on;
    if (row.reason === 'membership_frozen') {
      if (!row.lastDay) return 'Membership is on hold';
      return row.lastDay < first ? 'On hold now. The hold is set to end ' + dayWord(row.lastDay) + ', so make sure it has ended before class' : 'Membership is on hold through ' + dayWord(row.lastDay);
    }
    if (row.reason === 'inactive_membership') return row.lastDay ? 'Membership ends ' + dayWord(row.lastDay) + ', before this class' : 'No active membership at this school';
    return 'Needs to sign a waiver';
  }

  /** Under "What needs you". Empty while nothing is loaded, and when everyone booked can be checked in. */
  function aheadHtml(esc, school, scope) {
    if (!ahead) return '';
    if (ahead.error) return '<p class="quiet">Bookings that will not check in: ' + esc(ahead.error) + ' <button type="button" class="textbtn" data-act="ci-ahead-load">Try again</button></p>';
    var rows = ahead.students.filter(function (row) { return scope === 'all' || row.locationId === scope; });
    if (!rows.length) return '';
    var head = '<button type="button" class="rowbtn need-row" data-act="ci-ahead" aria-expanded="' + aheadOpen + '"><span><strong>Bookings that will not check in</strong><span class="meta">' +
      esc(rows.length + (rows.length === 1 ? ' student' : ' students') + ' in the next ' + ahead.days + ' days. ' + (aheadOpen ? 'Hide the list' : 'See who and why')) + '</span></span></button>';
    if (!aheadOpen) return head;
    return head + '<div class="card ci-ahead"><p class="meta">The system would not check these students in when class starts. Fix the membership first.</p>' + rows.map(function (row) {
      var next = row.classes[0];
      var more = row.classes.length - 1;
      return '<div class="ci-row"><button type="button" class="ci-who" data-act="ci-profile"' + attrs(esc, { id: row.memberId, name: row.name, school: row.locationId }) + '><strong>' + esc(row.name) + '</strong><span class="meta">' + esc(aheadWhy(row)) + '</span><span class="meta">' +
        esc([school(row.locationId).name, dayWord(next.on) + ', ' + clock(next.startsAt) + ', ' + next.title + (more ? ' and ' + more + ' more' : '')].join(' · ')) + '</span></button></div>';
    }).join('') + (ahead.more ? '<p class="quiet">There are more bookings than this list can show. The soonest are here.</p>' : '') + '</div>';
  }

  function find(ctx) {
    var q = door.q.trim();
    door.seq += 1;
    var seq = door.seq;
    if (q.length < 2) { door.hits = null; door.state = ''; drawTyping(ctx); return; }
    door.state = 'loading';
    drawTyping(ctx);
    ctx.api('/v1/members/search?q=' + encodeURIComponent(q) + '&limit=25').then(function (res) {
      if (seq !== door.seq) return;
      var ok = res.ok && res.body && Array.isArray(res.body.members);
      door.state = ok ? 'ready' : 'error';
      door.hits = ok ? res.body.members : null;
      door.more = ok && (res.body.more == null ? res.body.members.length >= 10 : res.body.more === true);
      drawTyping(ctx);
    });
  }

  function doorHtml(ctx) {
    var esc = ctx.esc;
    var body = '';
    if (door.state === 'loading') body = '<p class="quiet">Looking…</p>';
    else if (door.state === 'error') body = '<div class="note" role="alert"><p>The search did not load.</p><button type="button" class="big" data-act="ci-find">Try again</button></div>';
    else if (door.hits) {
      body = door.hits.map(function (hit) {
        var about = [hit.rank, ctx.school(hit.locationId).name, hit.parent ? 'Parent ' + hit.parent : '', hit.status && hit.status !== 'active' ? (STATUS[hit.status] || String(hit.status).replace('_', ' ')) : ''].filter(Boolean).join(' · ');
        return '<div class="ci-row"><button type="button" class="ci-who" data-act="ci-profile"' + attrs(esc, { id: hit.id, name: hit.name, school: hit.locationId }) + '><strong>' + esc(hit.name) + '</strong><span class="meta">' + esc(about) + '</span></button>' +
          buttonHtml(esc, { id: hit.id, name: hit.name, school: hit.locationId }) + '</div>';
      }).join('') || '<p class="empty-state"><strong>No one matches.</strong> Try the last name, a parent’s name, or a phone number.</p>';
      if (door.more) body += '<p class="quiet">More students match. Type more of the name.</p>';
    }
    var arrivals = (ctx.today && ctx.today.recentCheckins) || [];
    var list = arrivals.filter(function (row) { return row.date === ctx.todayOn; }).map(function (row) {
      var name = (row.firstName + ' ' + row.lastName).trim();
      return '<div class="ci-row"><button type="button" class="ci-who" data-act="ci-profile" data-id="' + esc(row.memberId) + '" data-name="' + esc(name) + '"><strong>' + esc(name) + '</strong><span class="meta">' + esc([row.className, ctx.school(row.locationId).name].filter(Boolean).join(' · ')) + '</span></button>' +
        '<span class="ci-in">' + esc(inText(row.at, row.bySystem)) + '</span></div>';
    }).join('');
    return '<h1>Door check-in</h1><p class="lede">Find the student, then tap Check in.</p>' +
      '<div class="card"><label for="ci-q">Student, parent, or phone number</label><input id="ci-q" type="search" autocomplete="off" value="' + esc(door.q) + '">' + body + '</div>' +
      '<h2>In today</h2>' + (ctx.todayError ? '<div class="note" role="alert"><p>' + esc(ctx.todayError) + '</p><button type="button" class="big" data-act="retry-today">Try again</button></div>'
        : !ctx.today ? '<p class="quiet">Loading…</p>' : (list || '<p class="quiet">No one has checked in yet today.</p>'));
  }

  function onInput(target, ctx) {
    if (!target || target.id !== 'ci-q') return false;
    door.q = target.value;
    find(ctx);
    return true;
  }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('ci-') !== 0) return false;
    var who = { id: el.getAttribute('data-id') || '', name: el.getAttribute('data-name') || 'This student', school: el.getAttribute('data-school') || '' };
    if (act === 'ci-go') start(ctx, who, { sessionId: el.getAttribute('data-session') || '' });
    else if (act === 'ci-anyway') start(ctx, who, { sessionId: el.getAttribute('data-session') || '', anyway: true });
    else if (act === 'ci-mark') mark(ctx, who, el.getAttribute('data-booking') || '', el.getAttribute('data-came') === '1', el.getAttribute('data-anyway') === '1');
    else if (act === 'ci-ahead') { aheadOpen = !aheadOpen; draw(ctx); if (aheadOpen) loadAhead(ctx); }
    else if (act === 'ci-ahead-load') loadAhead(ctx);
    else if (act === 'ci-undo') undo(ctx, el.getAttribute('data-id') || '');
    else if (act === 'ci-close') { var shut = el.getAttribute('data-id'); cards = cards.filter(function (row) { return !!shut && row.memberId !== shut; }); draw(ctx); }
    else if (act === 'ci-find') find(ctx);
    else if (act === 'ci-profile') ctx.openMember(who.id, el);
    return true;
  }

  root.CrmCheckIn = {
    start: start, startAll: startAll, isIn: function (id) { return !!here[id]; }, seed: seed, notIn: notIn, clock: clock, handle: handle, onInput: onInput,
    barHtml: barHtml, settle: function () { settle(); }, buttonHtml: buttonHtml, rosterHtml: rosterHtml, doorHtml: doorHtml, loadAhead: loadAhead, aheadHtml: aheadHtml,
  };

  // On a phone or iPad the keyboard lies over the bottom of the page. The bar sits on top of it.
  var view = root.visualViewport;
  if (view && root.document && view.addEventListener) view.addEventListener('resize', function () {
    var keys = view.scale > 1.01 ? 0 : Math.max(0, Math.round(root.innerHeight - view.height - view.offsetTop));
    root.document.documentElement.style.setProperty('--keyboard', keys + 'px');
  });
})(typeof window !== 'undefined' ? window : globalThis);
