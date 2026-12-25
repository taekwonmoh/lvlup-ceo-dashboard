/* Check-in on the live desk: Find, a profile, a class list, and the door desk. The server is
 * asked first, and the screen says "In at 4:32 PM" only after it answers. */
(function (root) {
  var here = {};      // member id -> { at } for today
  var hereOn = '';    // the day `here` is about
  var busy = {};      // member id -> true while the server is asked
  var card = null;    // { memberId, name, tone, text, action, sessionId, school, checkinId }
  var door = { q: '', hits: null, state: '', seq: 0 };

  var STATUS = { hold: 'on hold', cancelled: 'canceled' };

  function clock(iso) {
    var when = new Date(iso || NaN);
    if (isNaN(when.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(when);
  }

  /** GymDesk imports and class list marks say who came, not when. */
  function inText(at) { return clock(at) ? 'In at ' + clock(at) : 'Came today'; }

  function draw(ctx) { ctx.ui.holdScroll = true; ctx.render(); }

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

  /** Today's check-ins from the server, so a second person at the desk sees them too. */
  function seed(pack, today) {
    if (hereOn !== today) { here = {}; hereOn = today; }
    ((pack && pack.recentCheckins) || []).forEach(function (row) {
      if (row.date === today && row.memberId && !here[row.memberId]) here[row.memberId] = { at: row.at };
    });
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

  /** who: { id, name, school }. A class sends its own id and school. */
  function start(ctx, who, opts) {
    opts = opts || {};
    if (!who || !who.id || busy[who.id]) return;
    busy[who.id] = true;
    card = null;
    draw(ctx);
    var body = { memberId: who.id, locationId: who.school, source: 'staff' };
    if (opts.sessionId) body.sessionId = opts.sessionId;
    if (opts.anyway) body.checkinOverride = true;
    ctx.api('/v1/checkins', { method: 'POST', body: body }).then(function (res) {
      delete busy[who.id];
      card = { memberId: who.id, name: who.name, school: who.school, sessionId: opts.sessionId || '' };
      var saved = res.ok && res.body && (res.body.result === 'recorded' || res.body.result === 'duplicate');
      if (!saved) {
        var why = reasonFor(res, who.name, ctx.school(who.school).name);
        card.tone = 'bad'; card.text = why.text; card.action = why.action || '';
        draw(ctx);
        return;
      }
      here[who.id] = { at: res.body.checkedInAt };
      card.tone = 'ok';
      card.checkinId = res.body.id || '';
      card.text = res.body.result === 'recorded' ? inText(res.body.checkedInAt) : 'Already in at ' + clock(res.body.checkedInAt);
      card.action = res.body.result === 'recorded' && card.checkinId ? 'undo' : '';
      card.note = res.body.accessNote || '';
      draw(ctx);
      ctx.changed(who.id);
    });
  }

  function undo(ctx) {
    if (!card || !card.checkinId || busy[card.memberId]) return;
    var was = card;
    busy[was.memberId] = true;
    draw(ctx);
    ctx.api('/v1/checkins/' + encodeURIComponent(was.checkinId), { method: 'DELETE' }).then(function (res) {
      delete busy[was.memberId];
      if (!res.ok) {
        card = { memberId: was.memberId, name: was.name, tone: 'bad', text: res.offline ? 'The CRM did not answer. Try Undo again.' : 'That was not undone. ' + was.name + ' is still checked in.', action: 'undo', checkinId: was.checkinId };
        draw(ctx);
        return;
      }
      delete here[was.memberId];
      card = { memberId: was.memberId, name: was.name, tone: 'ok', text: 'Check-in removed.', action: '' };
      draw(ctx);
      ctx.changed(was.memberId);
    });
  }

  function attrs(esc, who, sessionId) {
    return ' data-id="' + esc(who.id) + '" data-name="' + esc(who.name) + '" data-school="' + esc(who.school) + '"' + (sessionId ? ' data-session="' + esc(sessionId) + '"' : '');
  }

  /** The result. Every version names the student. */
  function cardHtml(esc) {
    if (!card) return '';
    var act = card.action === 'undo' ? '<button type="button" class="textbtn" data-act="ci-undo">Undo</button>'
      : card.action === 'again' ? '<button type="button" class="textbtn" data-act="ci-go"' + attrs(esc, { id: card.memberId, name: card.name, school: card.school }, card.sessionId) + '>Try again</button>'
      : card.action === 'anyway' ? '<button type="button" class="textbtn" data-act="ci-anyway"' + attrs(esc, { id: card.memberId, name: card.name, school: card.school }, card.sessionId) + '>Check in anyway</button>' : '';
    return '<div class="ci-card ' + card.tone + '" role="' + (card.tone === 'bad' ? 'alert"><span>' : 'status"><span><strong>' + esc(card.name) + '</strong> ') + esc(card.text) + (card.note ? '<span class="ci-note">' + esc(card.note) + '</span>' : '') + '</span>' +
      '<span class="ci-acts">' + act + '<button type="button" class="textbtn" data-act="ci-close">Close</button></span></div>';
  }

  /** One button that turns into the time once the person is in. inAt is a time the page already knows. */
  function buttonHtml(esc, who, opts) {
    opts = opts || {};
    if (opts.inAt || here[who.id]) return '<span class="ci-in">' + esc(inText(opts.inAt || here[who.id].at)) + '</span>';
    return '<button type="button" class="' + (opts.cls || 'chip') + '" data-act="ci-go"' + attrs(esc, who, opts.sessionId) + (busy[who.id] ? ' disabled' : '') + '>' + (busy[who.id] ? 'Checking in…' : 'Check in') + '</button>';
  }

  function find(ctx) {
    var q = door.q.trim();
    door.seq += 1;
    var seq = door.seq;
    if (q.length < 2) { door.hits = null; door.state = ''; drawTyping(ctx); return; }
    door.state = 'loading';
    drawTyping(ctx);
    ctx.api('/v1/members/search?q=' + encodeURIComponent(q) + '&limit=10').then(function (res) {
      if (seq !== door.seq) return;
      var ok = res.ok && res.body && Array.isArray(res.body.members);
      door.state = ok ? 'ready' : 'error';
      door.hits = ok ? res.body.members : null;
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
    }
    var arrivals = (ctx.today && ctx.today.recentCheckins) || [];
    var list = arrivals.filter(function (row) { return row.date === ctx.todayOn; }).map(function (row) {
      var name = (row.firstName + ' ' + row.lastName).trim();
      return '<div class="ci-row"><button type="button" class="ci-who" data-act="ci-profile" data-id="' + esc(row.memberId) + '" data-name="' + esc(name) + '"><strong>' + esc(name) + '</strong><span class="meta">' + esc([row.className, ctx.school(row.locationId).name].filter(Boolean).join(' · ')) + '</span></button>' +
        '<span class="ci-in">' + esc(inText(row.at)) + '</span></div>';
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
    else if (act === 'ci-undo') undo(ctx);
    else if (act === 'ci-close') { card = null; draw(ctx); }
    else if (act === 'ci-find') find(ctx);
    else if (act === 'ci-profile') ctx.openMember(who.id, el);
    return true;
  }

  root.CrmCheckIn = {
    start: start, seed: seed, clock: clock, handle: handle, onInput: onInput,
    cardHtml: cardHtml, buttonHtml: buttonHtml, doorHtml: doorHtml,
  };
})(typeof window !== 'undefined' ? window : globalThis);
