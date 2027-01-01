/* LifeLinks for staff: nominations for LVLUP students, in place of the paper form. Review the ones that are
 * waiting (approve or decline), hand out the clips of the approved ones, read the history, and enter a
 * nomination at the desk.
 *
 * Everything comes from /v1/lifelinks (src/lifelinks.ts): the categories and their colours, the lists, the
 * counts, the limits, and what this login may do. Nothing is worked out here.
 * Off until the switch `lifelinks` is on: then it is in the LVLUP menu, under People. Clicks start with `lfl-`.
 * Nothing on this page charges anybody, gives a discount, or sends a message.
 *
 * window.CrmLifeLinks: on(), count(), pull(ctx, again), page(ctx), handle(act, el, ctx), reset().
 * ctx: esc, api, render, live, scope() (a school id or 'all'). */
(function (root) {
  'use strict';

  var COLORS = { gold: '#b7791f', green: '#2f9e44', red: '#e03131', purple: '#5f3dc4' };
  var S = fresh();
  var listening = false;
  var timer = null;
  function fresh() {
    return { view: 'waiting', top: null, topState: '', topScope: '', lists: {}, declining: '', adding: false, q: '', results: null, student: null, category: '', reason: '', said: '', bad: '', busy: false };
  }
  function reset() { S = fresh(); }
  function on() { return !!root.CrmTools && root.CrmTools.flag('lifelinks'); }
  /** How many nominations wait for an answer at the school on screen. 0 until the first answer is back. */
  function count() { return on() && S.top && S.top.counts ? Number(S.top.counts.waiting) || 0 : 0; }
  function day(iso) { return iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : ''; }
  function words(res, fallback) { return res.offline ? 'The CRM did not answer. Nothing was saved.' : (res.body && res.body.error && res.body.error.message) || fallback; }
  function scopeQuery(ctx, first) { var scope = ctx.scope(); return scope && scope !== 'all' ? (first ? '?' : '&') + 'locationId=' + encodeURIComponent(scope) : ''; }
  function category(key) { return ((S.top && S.top.categories) || []).filter(function (row) { return row.key === key; })[0] || { key: key, name: key, color: '', about: '' }; }
  function pill(esc, key) {
    var row = category(key);
    return '<span class="lfl-cat" style="--lfl:' + (COLORS[row.color] || '#6b7280') + '">' + esc(row.name) + '</span>';
  }

  /* ---- loading ---- */
  /** The counts for the menu and the page. `again` asks even when they are already there. */
  function pull(ctx, again) {
    if (!on() || !ctx.live) return;
    var scope = ctx.scope();
    if (S.topState === 'loading' || (S.topState && S.topScope === scope && !again)) return;
    var mine = S;
    S.topState = 'loading';
    S.topScope = scope;
    ctx.api('/v1/lifelinks' + scopeQuery(ctx, true)).then(function (res) {
      if (S !== mine) return;
      if (res.ok && res.body && res.body.categories) { S.top = res.body; S.topState = 'ok'; } else if (!S.top) { S.topState = 'bad'; S.bad = words(res, 'LifeLinks could not be loaded.'); } else S.topState = 'ok';
      // Another school was picked while this one was on its way.
      if (S.topScope !== ctx.scope()) { S.topState = ''; pull(ctx); return; }
      ctx.render();
    });
  }
  function loadList(ctx, again) {
    var key = S.view + '|' + ctx.scope();
    if (!ctx.live || (S.lists[key] && !again)) return;
    var mine = S;
    S.lists[key] = S.lists[key] || { state: 'loading', rows: [] };
    ctx.api('/v1/lifelinks/list?show=' + S.view + scopeQuery(ctx)).then(function (res) {
      if (S !== mine) return;
      S.lists[key] = res.ok && res.body ? { state: 'ok', rows: res.body.rows || [] } : { state: 'bad', rows: [], words: words(res, 'The list could not be loaded.') };
      if (res.ok && res.body && res.body.counts && S.top) S.top.counts = res.body.counts;
      ctx.render();
    });
  }
  function search(ctx) {
    var mine = S;
    var q = S.q.trim();
    if (q.length < 2) { S.results = null; paintResults(ctx); return; }
    ctx.api('/v1/lifelinks/students?q=' + encodeURIComponent(q) + scopeQuery(ctx)).then(function (res) {
      if (S !== mine || S.q.trim() !== q) return;
      S.results = res.ok && res.body ? res.body.students || [] : [];
      paintResults(ctx);
    });
  }
  /** Only the list under the box is drawn again, so the keyboard stays up while somebody types. */
  function paintResults(ctx) {
    var el = typeof document !== 'undefined' && document.querySelector('[data-lfl-results]');
    if (el) el.innerHTML = resultsHtml(ctx.esc); else ctx.render();
  }
  function post(ctx, path, body, done) {
    if (S.busy) return;
    var mine = S;
    S.busy = true;
    S.said = '';
    S.bad = '';
    ctx.render();
    ctx.api(path, { method: 'POST', body: body }).then(function (res) {
      if (S !== mine) return;
      S.busy = false;
      if (res.ok) { S.lists = {}; done(res.body || {}); pull(ctx, true); ctx.render(); } else { S.bad = words(res, 'That did not work. Nothing was saved.'); S.lists = {}; ctx.render(); }
    });
  }

  /* ---- pieces ---- */
  function tabs() {
    var c = (S.top && S.top.counts) || {};
    return '<div class="lfl-tabs" role="group" aria-label="LifeLinks">' + [['waiting', 'To review', c.waiting], ['clips', 'Clips to hand out', c.clips], ['history', 'History', 0]].map(function (tab) {
      return '<button type="button" class="chip' + (S.view === tab[0] && !S.adding ? ' on' : '') + '" data-act="lfl-view" data-id="' + tab[0] + '" aria-pressed="' + (S.view === tab[0] && !S.adding) + '">' + tab[1] + (tab[2] ? ' <b class="lfl-n">' + (tab[2] > 99 ? '99+' : tab[2]) + '</b>' : '') + '</button>';
    }).join('') + '<button type="button" class="chip lfl-add' + (S.adding ? ' on' : '') + '" data-act="lfl-add" aria-pressed="' + S.adding + '">+ Add a nomination</button></div>';
  }
  function from(esc, row) {
    return (row.from === 'desk' ? 'Entered at the desk' : 'From the family') + (row.by ? ' (' + esc(row.by) + ')' : '') + ' · ' + esc(day(row.sentOn));
  }
  function rowHtml(esc, row, can) {
    var acts = '';
    var more = '';
    if (S.view === 'waiting') {
      if (S.declining === row.id) {
        more = '<div class="lfl-form"><label for="lfl-why">Why not? Optional. Only staff read this.</label><input id="lfl-why" data-lfl-why maxlength="' + (S.top.noteMax || 300) + '">' +
          '<div class="lfl-acts"><button type="button" class="btn" data-act="lfl-decline-go" data-id="' + esc(row.id) + '"' + (S.busy ? ' disabled' : '') + '>Decline</button>' +
          '<button type="button" class="textbtn" data-act="lfl-decline-no">Keep it waiting</button></div>' +
          '<p class="lfl-fine">The family sees “Not this time”. No message is sent.</p></div>';
      } else if (can) {
        acts = '<div class="lfl-acts"><button type="button" class="btn primary" data-act="lfl-approve" data-id="' + esc(row.id) + '"' + (S.busy ? ' disabled' : '') + '>Approve</button>' +
          '<button type="button" class="textbtn" data-act="lfl-decline" data-id="' + esc(row.id) + '"' + (S.busy ? ' disabled' : '') + '>Decline</button></div>';
      }
    } else if (S.view === 'clips') {
      more = '<span class="lfl-who">Approved ' + esc(day(row.decidedOn)) + (row.decidedBy ? ' by ' + esc(row.decidedBy) : '') + '</span>';
      if (can) acts = '<div class="lfl-acts"><button type="button" class="btn primary" data-act="lfl-handed" data-id="' + esc(row.id) + '"' + (S.busy ? ' disabled' : '') + '>Clip handed out</button></div>';
    } else {
      more = row.status === 'declined'
        ? '<span class="lfl-state no">Declined</span><span class="lfl-who">Declined ' + esc(day(row.decidedOn)) + (row.decidedBy ? ' by ' + esc(row.decidedBy) : '') + (row.declineNote ? '. Staff note: ' + esc(row.declineNote) : '') + '</span>'
        : '<span class="lfl-state yes">Clip handed out</span><span class="lfl-who">Approved ' + esc(day(row.decidedOn)) + (row.decidedBy ? ' by ' + esc(row.decidedBy) : '') +
          ' · Handed out ' + esc(day(row.handedOn)) + (row.handedBy ? ' by ' + esc(row.handedBy) : '') + '</span>';
    }
    return '<div class="lfl-row"><div class="lfl-what">' + pill(esc, row.category) + '<strong>' + esc(row.student) + '</strong>' +
      '<span>' + esc(row.school) + ' · ' + from(esc, row) + '</span><blockquote>' + esc(row.reason) + '</blockquote>' + more + '</div>' + acts + '</div>';
  }
  function listHtml(ctx) {
    var esc = ctx.esc;
    loadList(ctx);
    var list = S.lists[S.view + '|' + ctx.scope()] || { state: 'loading', rows: [] };
    var can = !!S.top.canDecide;
    var body;
    if (list.state === 'loading') body = '<p class="quiet" role="status">Loading.</p>';
    else if (list.state === 'bad') body = '<div class="note" role="alert">' + esc(list.words) + '</div>';
    else if (!list.rows.length) body = '<p class="quiet">' + (S.view === 'waiting' ? 'No nomination is waiting.' : S.view === 'clips' ? 'No clip to hand out.' : 'Nothing yet. A nomination shows here after it is declined, or after its clip is handed out.') + '</p>';
    else body = list.rows.map(function (row) { return rowHtml(esc, row, can); }).join('');
    var fine = S.view === 'history' ? '' : can
      ? (S.view === 'waiting' ? 'Approve means the student gets a LifeLink clip for their belt. The family sees the answer in the app. No message is sent.' : 'Hand the clip to the student, then tap Clip handed out. The family sees “Clip received” in the app.')
      : 'An instructor, a school lead or an owner approves nominations and hands out the clips.';
    return '<section class="lfl-card">' + body + '</section>' + (fine ? '<p class="lfl-fine">' + fine + '</p>' : '');
  }
  function resultsHtml(esc) {
    if (!S.results) return S.q.trim().length ? '<p class="quiet">Type two letters or more.</p>' : '';
    if (!S.results.length) return '<p class="quiet">No LVLUP student with that name at your schools.</p>';
    return S.results.map(function (row) {
      return '<button type="button" class="lfl-found" data-act="lfl-student" data-id="' + esc(row.id) + '"><strong>' + esc(row.name) + '</strong><span>' + esc(row.school) + '</span></button>';
    }).join('');
  }
  function addHtml(ctx) {
    var esc = ctx.esc;
    if (!S.student) {
      return '<section class="lfl-card lfl-find"><h3>Add a nomination at the desk</h3><label for="lfl-q">Find the LVLUP student</label>' +
        '<input id="lfl-q" type="search" data-lfl-q autocomplete="off" placeholder="First or last name" value="' + esc(S.q) + '">' +
        '<div class="lfl-results" data-lfl-results aria-live="polite">' + resultsHtml(esc) + '</div></section>';
    }
    var max = S.top.reasonMax || 600;
    var picks = S.top.categories.map(function (row) {
      return '<button type="button" class="lfl-pick' + (S.category === row.key ? ' on' : '') + '" style="--lfl:' + (COLORS[row.color] || '#6b7280') + '" data-act="lfl-cat" data-id="' + esc(row.key) + '" aria-pressed="' + (S.category === row.key) + '"><strong>' + esc(row.name) + '</strong><span>' + esc(row.about) + '</span></button>';
    }).join('');
    return '<section class="lfl-card"><button type="button" class="textbtn" data-act="lfl-student-no">‹ Pick another student</button>' +
      '<h3>Nominate ' + esc(S.student.name) + '</h3><p class="lfl-sub">' + esc(S.student.school) + '</p>' +
      '<p class="lfl-label" id="lfl-cat-label">Category</p><div class="lfl-picks" role="group" aria-labelledby="lfl-cat-label">' + picks + '</div>' +
      '<div class="lfl-form"><label for="lfl-reason">Reason for nomination</label>' +
      '<textarea id="lfl-reason" data-lfl-reason rows="4" maxlength="' + max + '" placeholder="What did the student do?">' + esc(S.reason) + '</textarea>' +
      '<p class="lfl-fine">Up to ' + max + ' characters. The family can read it in the app.</p>' +
      '<button type="button" class="btn primary" data-act="lfl-send"' + (S.busy || !S.category ? ' disabled' : '') + '>' + (S.busy ? 'Saving…' : 'Save the nomination') + '</button>' +
      '<p class="lfl-fine">It waits under To review like one from a family. No message is sent.</p></div></section>';
  }

  function page(ctx) {
    start(ctx);
    pull(ctx);
    var esc = ctx.esc;
    var body;
    if (!ctx.live) body = '<p class="quiet">Sign in to see LifeLinks.</p>';
    else if (S.topState === 'bad') body = '<div class="note" role="alert">' + esc(S.bad) + ' <button type="button" class="textbtn" data-act="lfl-again">Try again</button></div>';
    else if (!S.top) body = '<p class="quiet" role="status">Loading.</p>';
    else if (!S.top.schools || !S.top.schools.length) body = '<p class="quiet">LifeLinks are for the LVLUP schools. Your login has none of them.</p>';
    else {
      body = tabs() + (S.said ? '<p class="lfl-said" role="status">' + esc(S.said) + '</p>' : '') + (S.bad ? '<div class="note" role="alert">' + esc(S.bad) + '</div>' : '') +
        (S.adding ? addHtml(ctx) : listHtml(ctx));
    }
    return '<div class="lfl-page"><header class="lfl-head"><img class="lfl-logo" src="./ui/lifelinks-logo.png" alt="LVLUP LifeLinks" width="162" height="55"><div><h1>LifeLinks</h1>' +
      '<p class="lfl-sub">Nominations for LVLUP students. An approved nomination earns a LifeLink clip for the belt.</p></div></header>' + body + '</div>';
  }

  /* ---- taps and typing ---- */
  var lastCtx = null;
  function start(ctx) {
    lastCtx = ctx;
    if (listening || typeof document === 'undefined') return;
    listening = true;
    document.addEventListener('input', function (event) {
      var el = event.target;
      if (!el || !el.getAttribute) return;
      // What is typed is kept, so drawing the page again (a category tap, a refusal) does not empty the box.
      if (el.getAttribute('data-lfl-reason') != null) { S.reason = el.value; return; }
      if (el.getAttribute('data-lfl-q') == null) return;
      S.q = el.value;
      clearTimeout(timer);
      timer = setTimeout(function () { if (lastCtx) search(lastCtx); }, 250);
    }, true);
  }
  function field(selector) { var el = typeof document !== 'undefined' && document.querySelector(selector); return el ? el.value : ''; }

  function handle(act, el, ctx) {
    if (act.indexOf('lfl-') !== 0) return false;
    var id = el.getAttribute('data-id') || '';
    if (act === 'lfl-again') { S.topState = ''; S.bad = ''; pull(ctx, true); ctx.render(); return true; }
    if (!S.top) return true;
    if (act === 'lfl-view') { S.view = id === 'clips' || id === 'history' ? id : 'waiting'; S.adding = false; S.declining = ''; S.said = ''; S.bad = ''; ctx.render(); return true; }
    if (act === 'lfl-add') { S.adding = !S.adding; S.student = null; S.category = ''; S.reason = ''; S.q = ''; S.results = null; S.declining = ''; S.said = ''; S.bad = ''; ctx.render(); return true; }
    if (act === 'lfl-student') {
      S.student = (S.results || []).filter(function (row) { return row.id === id; })[0] || null;
      S.category = '';
      S.reason = '';
      ctx.render();
      return true;
    }
    if (act === 'lfl-student-no') { S.student = null; S.category = ''; S.reason = ''; ctx.render(); return true; }
    if (act === 'lfl-cat') { S.reason = field('[data-lfl-reason]') || S.reason; S.category = id; ctx.render(); return true; }
    if (act === 'lfl-send' && S.student && S.category) {
      var who = S.student;
      S.reason = field('[data-lfl-reason]') || S.reason;
      post(ctx, '/v1/lifelinks', { memberId: who.id, category: S.category, reason: S.reason }, function () {
        S.adding = false; S.student = null; S.category = ''; S.reason = ''; S.q = ''; S.results = null; S.view = 'waiting';
        S.said = 'Saved. ' + who.name + '’s nomination is waiting under To review.';
      });
      return true;
    }
    if (act === 'lfl-decline') { S.declining = id; S.said = ''; S.bad = ''; ctx.render(); return true; }
    if (act === 'lfl-decline-no') { S.declining = ''; ctx.render(); return true; }
    if (act === 'lfl-approve') {
      post(ctx, '/v1/lifelinks/' + encodeURIComponent(id) + '/approve', {}, function () { S.said = 'Approved. The clip is under Clips to hand out.'; });
      return true;
    }
    if (act === 'lfl-decline-go') {
      post(ctx, '/v1/lifelinks/' + encodeURIComponent(id) + '/decline', { note: field('[data-lfl-why]') }, function () { S.declining = ''; S.said = 'Declined. The family sees “Not this time”.'; });
      return true;
    }
    if (act === 'lfl-handed') {
      post(ctx, '/v1/lifelinks/' + encodeURIComponent(id) + '/handed', {}, function () { S.said = 'Marked as handed out. The family sees “Clip received”.'; });
      return true;
    }
    return true;
  }

  root.CrmLifeLinks = { on: on, count: count, pull: pull, page: page, handle: handle, reset: reset };
})(typeof window !== 'undefined' ? window : globalThis);
