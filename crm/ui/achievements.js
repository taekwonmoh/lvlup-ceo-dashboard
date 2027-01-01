/* Badges (LVLUP achievements) for staff: look up a student's badges, give or take back a character badge,
 * hand out the rewards that are owed, and (owners) say what a badge comes with.
 *
 * Everything comes from /v1/achievements (src/achievements.ts): which badges there are, their names and words,
 * who has what, and what this login may do. Nothing is worked out here. The pictures are ui/badge-art.js.
 * Off until the switch `achievements` is on: then it is in the LVLUP menu. Clicks start with `bg-`.
 * Nothing on this page charges anybody, gives a discount, or sends a message.
 *
 * window.CrmBadges: on(), page(ctx), handle(act, el, ctx), reset().
 * ctx: esc, api, render, live, scope() (a school id or 'all'). */
(function (root) {
  'use strict';

  var S = fresh();
  var listening = false;
  var timer = null;
  function fresh() {
    return { view: 'give', top: null, topState: '', q: '', results: null, student: null, studentState: '', pick: '', taking: '', show: 'owed', rewards: {}, said: '', bad: '', busy: false };
  }
  function reset() { S = fresh(); }
  function on() { return !!root.CrmTools && root.CrmTools.flag('achievements'); }
  function art(key, size) { return root.CrmBadgeArt ? root.CrmBadgeArt.svg(key, size) : ''; }
  function day(iso) { return iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : ''; }
  function words(res, fallback) { return res.offline ? 'The CRM did not answer. Nothing was saved.' : (res.body && res.body.error && res.body.error.message) || fallback; }
  function badge(key) { return ((S.top && S.top.badges) || []).filter(function (row) { return row.key === key; })[0] || { key: key, name: key, how: '', given: false, reward: {} }; }
  function scopeQuery(ctx) { var scope = ctx.scope(); return scope && scope !== 'all' ? '&locationId=' + encodeURIComponent(scope) : ''; }

  /* ---- loading ---- */
  function loadTop(ctx) {
    if (S.topState || !ctx.live) return;
    var mine = S;
    S.topState = 'loading';
    ctx.api('/v1/achievements').then(function (res) {
      if (S !== mine) return;
      if (res.ok && res.body && res.body.badges) { S.top = res.body; S.topState = 'ok'; } else { S.topState = 'bad'; S.bad = words(res, 'Badges could not be loaded.'); }
      ctx.render();
    });
  }
  function search(ctx) {
    var mine = S;
    var q = S.q.trim();
    if (q.length < 2) { S.results = null; paintResults(ctx); return; }
    ctx.api('/v1/achievements/students?q=' + encodeURIComponent(q) + scopeQuery(ctx)).then(function (res) {
      if (S !== mine || S.q.trim() !== q) return;
      S.results = res.ok && res.body ? res.body.students || [] : [];
      paintResults(ctx);
    });
  }
  /** Only the list under the box is drawn again, so the keyboard stays up while somebody types. */
  function paintResults(ctx) {
    var el = typeof document !== 'undefined' && document.querySelector('[data-bg-results]');
    if (el) el.innerHTML = resultsHtml(ctx.esc); else ctx.render();
  }
  function openStudent(ctx, id) {
    var mine = S;
    S.studentState = 'loading';
    S.pick = '';
    S.taking = '';
    ctx.render();
    return ctx.api('/v1/achievements/member/' + encodeURIComponent(id)).then(function (res) {
      if (S !== mine) return;
      if (res.ok && res.body && res.body.student) { S.student = res.body.student; S.studentState = 'ok'; } else { S.student = null; S.studentState = 'bad'; S.bad = words(res, 'This student could not be opened.'); }
      ctx.render();
    });
  }
  function loadRewards(ctx, again) {
    var key = S.show + '|' + ctx.scope();
    if (!ctx.live || (S.rewards[key] && !again)) return;
    var mine = S;
    S.rewards[key] = S.rewards[key] || { state: 'loading', rows: [] };
    ctx.api('/v1/achievements/rewards?show=' + S.show + scopeQuery(ctx)).then(function (res) {
      if (S !== mine) return;
      S.rewards[key] = res.ok && res.body ? { state: 'ok', rows: res.body.rows || [] } : { state: 'bad', rows: [], words: words(res, 'The list could not be loaded.') };
      ctx.render();
    });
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
      if (res.ok) done(res.body || {}); else { S.bad = words(res, 'That did not work. Nothing was saved.'); ctx.render(); }
    });
  }

  /* ---- pieces ---- */
  function tabs() {
    return '<div class="bg-tabs" role="group" aria-label="Badges">' + [['give', 'Students'], ['rewards', 'Rewards'], ['set', 'All badges']].map(function (tab) {
      return '<button type="button" class="chip' + (S.view === tab[0] ? ' on' : '') + '" data-act="bg-view" data-id="' + tab[0] + '" aria-pressed="' + (S.view === tab[0]) + '">' + tab[1] + '</button>';
    }).join('') + '</div>';
  }
  function resultsHtml(esc) {
    if (!S.results) return S.q.trim().length ? '<p class="quiet">Type two letters or more.</p>' : '';
    if (!S.results.length) return '<p class="quiet">No LVLUP student with that name at your schools.</p>';
    return S.results.map(function (row) {
      return '<button type="button" class="bg-found" data-act="bg-student" data-id="' + esc(row.id) + '"><strong>' + esc(row.name) + '</strong><span>' + esc(row.school) + '</span></button>';
    }).join('');
  }
  function gift(esc, reward) {
    if (!reward) return '';
    return '<span class="bg-gift' + (reward.handedOut ? ' done' : '') + '">' + (reward.handedOut ? 'Reward handed out' : 'Reward owed') + (reward.words ? ': ' + esc(reward.words) : '') + '</span>';
  }
  function studentHtml(esc) {
    var st = S.student;
    var canAward = !!(S.top && S.top.canAward);
    var has = {};
    st.earned.forEach(function (row) { has[row.key] = row; });
    var give = '';
    if (canAward) {
      var picks = S.top.badges.filter(function (row) { return row.given; }).map(function (row) {
        var mine = !!has[row.key];
        return '<button type="button" class="bg-pick' + (S.pick === row.key ? ' on' : '') + '" data-act="bg-pick" data-id="' + esc(row.key) + '" aria-pressed="' + (S.pick === row.key) + '"' + (mine ? ' disabled' : '') + '>' +
          art(row.key, 76) + '<strong>' + esc(row.name) + '</strong><span>' + (mine ? 'Has it' : esc(row.how.replace(/^Given by an instructor /, '').replace(/\.$/, ''))) + '</span></button>';
      }).join('');
      var form = S.pick ? '<div class="bg-form"><label for="bg-note">A few words about why (optional). The family sees this.</label>' +
        '<textarea id="bg-note" data-bg-note rows="2" maxlength="300" placeholder="Helped a new student find their spot in line."></textarea>' +
        '<button type="button" class="btn primary" data-act="bg-give"' + (S.busy ? ' disabled' : '') + '>' + (S.busy ? 'Saving…' : 'Give ' + esc(badge(S.pick).name) + ' to ' + esc(st.name.split(' ')[0])) + '</button>' +
        '<p class="bg-fine">It shows in the family’s app. No message is sent.</p></div>' : '';
      give = '<section class="bg-card"><h3>Give a character badge</h3><div class="bg-picks">' + picks + '</div>' + form + '</section>';
    } else {
      give = '<section class="bg-card"><h3>Character badges</h3><p class="quiet">An instructor, a school lead or an owner gives Respect, Leadership, Perseverance and Helping Hand.</p></section>';
    }
    var earned = st.earned.length ? st.earned.map(function (row) {
      var b = badge(row.key);
      var taking = S.taking === row.id;
      return '<div class="bg-row">' + art(row.key, 52) + '<div class="bg-what"><strong>' + esc(b.name) + '</strong>' +
        '<span>' + esc(day(row.earnedOn)) + (row.given ? ' · given by ' + esc(row.by || 'an instructor') : '') + '</span>' +
        (row.note ? '<em>“' + esc(row.note) + '”</em>' : '') + gift(esc, row.reward) +
        (taking ? '<div class="bg-form"><label for="bg-why">Why is it taken back? Kept with the record.</label><input id="bg-why" data-bg-why maxlength="300">' +
          '<div class="bg-acts"><button type="button" class="btn" data-act="bg-take-go" data-id="' + esc(row.id) + '"' + (S.busy ? ' disabled' : '') + '>Take it back</button>' +
          '<button type="button" class="textbtn" data-act="bg-take-no">Keep it</button></div></div>' : '') + '</div>' +
        (row.given && canAward && !taking ? '<button type="button" class="textbtn" data-act="bg-take" data-id="' + esc(row.id) + '">Take back</button>' : '') + '</div>';
    }).join('') : '<p class="quiet">No badge yet.</p>';
    var next = st.next.map(function (row) {
      var b = badge(row.key);
      return '<div class="bg-row bg-next">' + art(row.key, 44) + '<div class="bg-what"><strong>' + esc(b.name) + '</strong><span>' + esc(b.how) + (row.need > 1 ? ' ' + row.have + ' of ' + row.need + '.' : '') + '</span>' +
        (row.need > 1 ? '<div class="bg-bar"><i style="width:' + Math.round(row.have / row.need * 100) + '%"></i></div>' : '') + '</div></div>';
    }).join('');
    var n = st.numbers;
    return '<header class="bg-who"><button type="button" class="textbtn" data-act="bg-back">‹ Find another student</button><h2>' + esc(st.name) + '</h2>' +
      '<p class="bg-sub">' + esc(st.school) + ' · ' + st.earned.length + ' badge' + (st.earned.length === 1 ? '' : 's') + (n ? ' · ' + n.classes + ' classes · best run ' + n.bestStreak + ' weeks' : '') + '</p></header>' +
      '<div class="bg-cols">' + give + '<section class="bg-card"><h3>Badges earned</h3>' + earned + '</section>' + (next ? '<section class="bg-card"><h3>Next up</h3>' + next + '</section>' : '') + '</div>';
  }
  function giveHtml(ctx) {
    var esc = ctx.esc;
    if (S.studentState === 'loading') return '<p class="quiet" role="status">Loading.</p>';
    if (S.studentState === 'ok' && S.student) return studentHtml(esc);
    return '<section class="bg-card bg-find"><label for="bg-q">Find a LVLUP student</label>' +
      '<input id="bg-q" type="search" data-bg-q autocomplete="off" placeholder="First or last name" value="' + esc(S.q) + '">' +
      '<div class="bg-results" data-bg-results aria-live="polite">' + resultsHtml(esc) + '</div></section>';
  }
  function rewardsHtml(ctx) {
    var esc = ctx.esc;
    loadRewards(ctx);
    var list = S.rewards[S.show + '|' + ctx.scope()] || { state: 'loading', rows: [] };
    var anyOn = S.top.badges.some(function (row) { return row.reward && row.reward.on; });
    var chips = '<div class="bg-tabs" role="group" aria-label="Which rewards">' + [['owed', 'To hand out'], ['given', 'Handed out']].map(function (tab) {
      return '<button type="button" class="chip' + (S.show === tab[0] ? ' on' : '') + '" data-act="bg-show" data-id="' + tab[0] + '" aria-pressed="' + (S.show === tab[0]) + '">' + tab[1] + '</button>';
    }).join('') + '</div>';
    var body;
    if (list.state === 'loading') body = '<p class="quiet" role="status">Loading.</p>';
    else if (list.state === 'bad') body = '<div class="note" role="alert">' + esc(list.words) + '</div>';
    else if (!list.rows.length) {
      body = '<p class="quiet">' + (S.show === 'given' ? 'Nothing handed out yet.' : anyOn ? 'Nothing to hand out. A student shows here the day after they earn a badge that comes with a reward.' :
        'No badge comes with a reward yet.' + (S.top.canSetRewards ? ' Add one under All badges.' : ' An owner can add one under All badges.')) + '</p>';
    } else {
      body = list.rows.map(function (row) {
        return '<div class="bg-row">' + art(row.badgeKey, 48) + '<div class="bg-what"><strong>' + esc(row.student) + '</strong><span>' + esc(row.badge) + ' · earned ' + esc(day(row.earnedOn)) + ' · ' + esc(row.school) + '</span>' +
          '<span class="bg-gift' + (S.show === 'given' ? ' done' : '') + '">' + esc(row.reward || '') + '</span>' + (S.show === 'given' && row.on ? '<span>Handed out ' + esc(day(row.on)) + (row.by ? ' by ' + esc(row.by) : '') + '</span>' : '') + '</div>' +
          '<div class="bg-acts">' + (S.show === 'owed'
            ? '<button type="button" class="btn primary" data-act="bg-reward" data-id="' + esc(row.id) + '" data-state="given"' + (S.busy ? ' disabled' : '') + '>Handed out</button>' +
              '<button type="button" class="textbtn" data-act="bg-reward" data-id="' + esc(row.id) + '" data-state="skipped"' + (S.busy ? ' disabled' : '') + '>Not needed</button>'
            : '<button type="button" class="textbtn" data-act="bg-reward" data-id="' + esc(row.id) + '" data-state="owed"' + (S.busy ? ' disabled' : '') + '>Put back on the list</button>') + '</div></div>';
      }).join('');
    }
    return chips + '<section class="bg-card">' + body + '</section><p class="bg-fine">A reward is something the desk hands to the student. This page never changes a bill and never sends a message.</p>';
  }
  function setHtml(ctx) {
    var esc = ctx.esc;
    var can = !!S.top.canSetRewards;
    return '<p class="bg-sub">' + (can ? 'Write what a badge comes with and turn it on. Until then no badge has a reward.' : 'Every badge a LVLUP student can earn. An owner sets what a badge comes with.') + '</p>' +
      S.top.groups.map(function (group) {
        var rows = S.top.badges.filter(function (row) { return row.group === group.key; });
        if (!rows.length) return '';
        return '<section class="bg-card"><h3>' + esc(group.name) + '</h3>' + rows.map(function (row) {
          var r = row.reward || {};
          var edit = can ? '<div class="bg-set" data-bg-set="' + esc(row.key) + '">' +
            '<label>Reward<input data-bg-f="reward" maxlength="200" placeholder="Nothing" value="' + esc(r.reward || '') + '"></label>' +
            '<label class="bg-from">Only if earned on or after<input type="date" data-bg-f="fromDay" value="' + esc(r.fromDay || '') + '"></label>' +
            '<label class="bg-on"><input type="checkbox" data-bg-f="on"' + (r.on ? ' checked' : '') + '> On</label>' +
            '<button type="button" class="btn" data-act="bg-save" data-id="' + esc(row.key) + '"' + (S.busy ? ' disabled' : '') + '>Save</button></div>'
            : (r.on && r.reward ? '<span class="bg-gift">Reward: ' + esc(r.reward) + (r.fromDay ? ' (earned on or after ' + esc(day(r.fromDay)) + ')' : '') + '</span>' : '');
          return '<div class="bg-row">' + art(row.key, 56) + '<div class="bg-what"><strong>' + esc(row.name) + '</strong><span>' + esc(row.how) + '</span>' + edit + '</div></div>';
        }).join('') + '</section>';
      }).join('') +
      (can ? '<p class="bg-fine">Leave the date empty and every student who ever earned the badge is on the list to hand out. With a date, only badges earned from that day on.</p>' : '');
  }

  function page(ctx) {
    start(ctx);
    loadTop(ctx);
    var esc = ctx.esc;
    var body;
    if (!ctx.live) body = '<p class="quiet">Sign in to see badges.</p>';
    else if (S.topState === 'bad') body = '<div class="note" role="alert">' + esc(S.bad) + ' <button type="button" class="textbtn" data-act="bg-again">Try again</button></div>';
    else if (S.topState !== 'ok') body = '<p class="quiet" role="status">Loading.</p>';
    else {
      body = tabs() + (S.said ? '<p class="bg-said" role="status">' + esc(S.said) + '</p>' : '') + (S.bad ? '<div class="note" role="alert">' + esc(S.bad) + '</div>' : '') +
        (S.view === 'rewards' ? rewardsHtml(ctx) : S.view === 'set' ? setHtml(ctx) : giveHtml(ctx));
    }
    return '<div class="bg-page"><header class="bg-head"><h1>Badges</h1><p class="bg-sub">LVLUP achievements. Families see their own students’ badges in the app.</p></header>' + body + '</div>';
  }

  /* ---- taps and typing ---- */
  var lastCtx = null;
  function start(ctx) {
    lastCtx = ctx;
    if (listening || typeof document === 'undefined') return;
    listening = true;
    document.addEventListener('input', function (event) {
      var el = event.target;
      if (!el || !el.getAttribute || el.getAttribute('data-bg-q') == null) return;
      S.q = el.value;
      clearTimeout(timer);
      timer = setTimeout(function () { if (lastCtx) search(lastCtx); }, 250);
    }, true);
  }
  function field(selector) { var el = typeof document !== 'undefined' && document.querySelector(selector); return el ? el.value : ''; }

  function handle(act, el, ctx) {
    if (act.indexOf('bg-') !== 0) return false;
    var id = el.getAttribute('data-id') || '';
    if (act === 'bg-again') { S.topState = ''; S.bad = ''; ctx.render(); return true; }
    if (!S.top) return true;
    if (act === 'bg-view') { S.view = id; S.said = ''; S.bad = ''; ctx.render(); return true; }
    if (act === 'bg-show') { S.show = id === 'given' ? 'given' : 'owed'; ctx.render(); return true; }
    if (act === 'bg-student') { S.said = ''; S.bad = ''; openStudent(ctx, id); return true; }
    if (act === 'bg-back') { S.student = null; S.studentState = ''; S.pick = ''; S.taking = ''; S.said = ''; S.bad = ''; ctx.render(); return true; }
    if (act === 'bg-pick') { S.pick = S.pick === id ? '' : id; S.taking = ''; ctx.render(); return true; }
    if (act === 'bg-take') { S.taking = id; S.pick = ''; ctx.render(); return true; }
    if (act === 'bg-take-no') { S.taking = ''; ctx.render(); return true; }
    if (act === 'bg-give' && S.student && S.pick) {
      var given = badge(S.pick).name;
      var who = S.student;
      post(ctx, '/v1/achievements/award', { memberId: who.id, badgeKey: S.pick, note: field('[data-bg-note]') }, function () {
        openStudent(ctx, who.id).then(function () { S.said = who.name + ' has ' + given + '. It is in the family’s app now.'; ctx.render(); });
      });
      return true;
    }
    if (act === 'bg-take-go' && S.student) {
      var student = S.student;
      post(ctx, '/v1/achievements/' + encodeURIComponent(id) + '/remove', { reason: field('[data-bg-why]') }, function () {
        openStudent(ctx, student.id).then(function () { S.said = 'Taken back. The record of who gave it and why it was taken back is kept.'; ctx.render(); });
      });
      return true;
    }
    if (act === 'bg-reward') {
      var state = el.getAttribute('data-state');
      post(ctx, '/v1/achievements/' + encodeURIComponent(id) + '/reward', { state: state }, function () {
        S.rewards = {};
        S.said = state === 'given' ? 'Marked as handed out.' : state === 'skipped' ? 'Taken off the list.' : 'Back on the list to hand out.';
        ctx.render();
      });
      return true;
    }
    if (act === 'bg-save') {
      var box = typeof document !== 'undefined' && document.querySelector('[data-bg-set="' + id + '"]');
      if (!box) return true;
      var get = function (name) { return box.querySelector('[data-bg-f="' + name + '"]'); };
      post(ctx, '/v1/achievements/settings', { badgeKey: id, reward: get('reward').value, on: get('on').checked, fromDay: get('fromDay').value || null }, function (body) {
        if (body.badges) S.top = body;
        S.rewards = {};
        S.said = 'Saved. ' + badge(id).name + (get('on').checked ? ' comes with: ' + get('reward').value.trim() + '.' : ' has no reward.');
        ctx.render();
      });
      return true;
    }
    return true;
  }

  root.CrmBadges = { on: on, page: page, handle: handle, reset: reset };
})(typeof window !== 'undefined' ? window : globalThis);
