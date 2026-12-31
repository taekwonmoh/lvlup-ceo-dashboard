/* Family accounts, for staff.
 *   - "Family requests" (People menu): two accounts a family asked to join, an adult who wants to
 *     leave one, and a new sign-in whose email somebody else already uses.
 *   - On a student's profile: bring another student's account into this one, with the same checks.
 * The server says what stands in the way and holds every rule. This page never moves money. The menu
 * line shows only while the switches are on. */
(function (root) {
  var SCHOOLS = { waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona' };
  var state = { data: null, error: '', busy: '', confirm: '' };

  function on() { return !!(state.data && state.data.on); }
  /** The school chosen at the top of the CRM. A request shows where one of its students is, so a join between two schools shows at both. */
  var inView = null;
  function here(list) { return !inView || (list || []).some(function (row) { return row && inView(row.locationId); }); }
  function requestsHere() { return state.data.requests.filter(function (row) { return here([row.student].concat((row.family && row.family.students) || [], row.alsoMoving || [])); }); }
  function emailsHere() { return state.data.emails.filter(function (row) { return here(row.students); }); }
  function count() { return on() ? requestsHere().length + emailsHere().length : 0; }
  function day(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1] + ' ' + Number(m[3]) : '';
  }
  function names(list) { return (list || []).map(function (row) { return row.name; }).join(', '); }
  function said(res, fallback) {
    var error = res.body && res.body.error;
    return res.offline ? 'The CRM did not answer. Nothing changed.' : ((error && error.message) || fallback);
  }

  function pull(ctx) {
    if (ctx.inView) inView = ctx.inView;
    if (!ctx.live) return;
    var was = JSON.stringify([state.data, state.error]);
    ctx.api('/v1/desk/family-requests').then(function (res) {
      if (res.ok && res.body && Array.isArray(res.body.requests)) state.data = res.body; else state.error = said(res, 'Family requests did not load.');
      // Nothing new, nothing drawn: somebody may be typing on another page.
      if (was !== JSON.stringify([state.data, state.error])) ctx.render();
    });
  }

  function wayHtml(esc, way) {
    if (!way || !way.length) return '<p class="fr-ok">Nothing is in the way.</p>';
    return '<ul class="fr-way">' + way.map(function (row) {
      return '<li class="' + (row.blocks ? 'stop' : 'look') + '"><strong>' + (row.blocks ? 'Settle first' : 'Check') + '</strong> ' + esc(row.words) + '</li>';
    }).join('') + '</ul>';
  }

  function student(esc, row) {
    return '<div class="fr-one"><button type="button" class="textbtn" data-act="fr-open" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button><span class="meta">' + esc(SCHOOLS[row.locationId] || '') + (row.adult ? ' · adult' : '') + '</span></div>';
  }

  /** A name and the address behind it, so it is plain who asked and who said yes. */
  function people(esc, list) {
    return (list || []).filter(Boolean).map(function (row) { return '<div class="fr-one">' + (row.name ? esc(row.name) + ' <span class="meta">' + esc(row.email) + '</span>' : esc(row.email)) + '</div>'; }).join('');
  }

  function requestHtml(esc, row, canDecide) {
    var leave = row.kind === 'leave';
    var busy = state.busy === row.id;
    var family = names(row.family.students) || 'no students';
    var acts = !canDecide ? '<p class="meta">An owner or a school lead finishes this.</p>'
      : state.confirm === row.id
        ? '<div class="fr-confirm"><p>' + (leave ? esc(row.student.name) + ' gets an account of their own.' : 'The two accounts become one. No price, bill date, or card changes.') + '</p><div class="fr-acts">' +
          '<button type="button" class="big primary" data-act="fr-join-yes" data-id="' + esc(row.id) + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Working…' : leave ? 'Yes, separate them' : 'Yes, join them') + '</button><button type="button" class="big" data-act="fr-confirm-no">Not now</button></div></div>'
        : '<div class="fr-acts"><button type="button" class="big primary" data-act="fr-join" data-id="' + esc(row.id) + '"' + (row.canJoin && !busy ? '' : ' disabled') + '>' + (leave ? 'Separate' : 'Join') + '</button>' +
          '<button type="button" class="big" data-act="fr-decline" data-id="' + esc(row.id) + '"' + (busy ? ' disabled' : '') + '>Decline</button></div>';
    return '<article class="card fr-card"><header><h3>' + (leave ? esc(row.student.name) + ' wants to leave this account' : 'Bring ' + esc(row.student.name) + ' onto ' + esc(row.family.name) + '’s account') + '</h3>' +
      '<span class="meta">Asked ' + esc(day(row.askedOn)) + (row.startedBy === 'staff' ? ' by staff' : '') + '</span></header>' +
      '<dl class="fr-who"><div><dt>Student</dt><dd>' + student(esc, row.student) + '</dd></div>' +
      '<div><dt>' + (leave ? 'Leaves behind' : 'Joins') + '</dt><dd>' + (row.family.students.length ? row.family.students.map(function (one) { return student(esc, one); }).join('') : esc(family)) + '</dd></div>' +
      (row.alsoMoving.length ? '<div><dt>Also comes along</dt><dd>' + row.alsoMoving.map(function (one) { return student(esc, one); }).join('') + '</dd></div>' : '') +
      '<div><dt>Asked by</dt><dd>' + (people(esc, [row.askedBy]) || 'Staff') + '</dd></div>' +
      '<div><dt>Said yes</dt><dd>' + (people(esc, row.saidYes) || 'Nobody yet') + '</dd></div>' +
      ((row.contactsThatStay || []).length ? '<div><dt>Contacts that stay behind</dt><dd>' + esc(row.contactsThatStay.join(', ')) + '</dd></div>' : '') + '</dl>' +
      wayHtml(esc, row.inTheWay) + acts + '</article>';
  }

  function emailHtml(esc, row, canDecide) {
    var busy = state.busy === row.contactId;
    var also = names(row.alsoUsedBy);
    if (row.usedElsewhere) also = [also, row.usedElsewhere + ' more at a school you cannot open'].filter(Boolean).join(', ');
    return '<article class="card fr-card"><header><h3>' + esc(row.name) + ' cannot sign in yet</h3><span class="meta">Asked ' + esc(day(row.askedOn)) + '</span></header>' +
      '<p>' + esc(names(row.students)) + '’s family gave <strong>' + esc(row.email) + '</strong>' + (row.relationship ? ' (' + esc(row.relationship) + ')' : '') + ' a sign-in. That email is already used' + (also ? ' on the account of <strong>' + esc(also) + '</strong>' : ' somewhere else, or by a staff login') + '.</p>' +
      '<p class="meta">The family only sees “Waiting for their first sign-in”. Call them. Allow it only when it really is the same person.</p>' +
      (canDecide ? '<div class="fr-acts"><button type="button" class="big primary" data-act="fr-allow" data-id="' + esc(row.contactId) + '"' + (busy ? ' disabled' : '') + '>Same person, allow it</button>' +
        '<button type="button" class="big" data-act="fr-refuse" data-id="' + esc(row.contactId) + '"' + (busy ? ' disabled' : '') + '>Take the sign-in off</button></div>' : '<p class="meta">An owner or a school lead finishes this.</p>') + '</article>';
  }

  var MAIL = {
    login_invite: 'The email that says they were added', newsletter_invite: 'The question about newsletters', login_added: 'The note that somebody was added', login_removed: 'The note that somebody was removed',
    link_approve: 'The question to join two accounts', link_joined: 'The note that two accounts are one now',
  };

  /** Emails that never went out, so staff can tell the person themselves. */
  function unsentHtml(esc, rows) {
    if (!rows || !rows.length) return '';
    return '<section class="card fr-card"><header><h3>Emails that did not go out</h3><span class="meta">Last two weeks</span></header><p class="meta">Tell these people in person.</p>' + rows.map(function (row) {
      return '<div class="fr-one fr-unsent"><strong>' + esc(row.to) + '</strong><span class="meta">' + esc([MAIL[row.kind] || 'An email', (row.family || []).join(', '), day(row.on), row.why === 'gave_up' ? 'tried for two days' : 'this address does not take our emails'].filter(Boolean).join(' · ')) + '</span>' +
        (row.memberId ? '<button type="button" class="textbtn" data-act="fr-open" data-id="' + esc(row.memberId) + '">Open profile</button>' : '') + '</div>';
    }).join('') + '</section>';
  }

  function page(ctx) {
    var esc = ctx.esc;
    var top = '<div class="page-head"><h1>Family requests</h1></div>';
    if (!state.data) return top + (state.error ? '<p class="info-error" role="alert">' + esc(state.error) + '</p><button type="button" class="big" data-act="fr-retry">Try again</button>' : '<p class="quiet">Loading family requests.</p>');
    if (!state.data.on) return top + '<p class="quiet">Family requests are switched off.</p>';
    if (ctx.inView) inView = ctx.inView;
    var rows = requestsHere().map(function (row) { return requestHtml(esc, row, state.data.canDecide); })
      .concat(emailsHere().map(function (row) { return emailHtml(esc, row, state.data.canDecide); }));
    var unsent = (state.data.unsent || []).filter(function (row) { return !row.locationId || here([row]); });
    return '<section class="fr-page">' + top + '<p class="lede">Two accounts join by themselves when no money is attached. The rest waits here for you.</p>' +
      (state.error ? '<p class="info-error" role="alert">' + esc(state.error) + '</p>' : '') +
      (rows.length ? rows.join('') : '<div class="card"><p>Nothing needs you right now.</p></div>') + unsentHtml(esc, unsent) + '</section>';
  }

  /** ctx: { esc, live, api, render, toast, open }. Returns true when it handled the click. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('fr-') !== 0) return false;
    var id = el.getAttribute('data-id') || '';
    function send(path, options, good) {
      if (state.busy) return;
      state.busy = id; state.error = '';
      ctx.render();
      ctx.api(path, options).then(function (res) {
        state.busy = ''; state.confirm = '';
        if (res.ok) ctx.toast('ok', good); else { state.error = said(res, 'That did not save.'); ctx.render(); }
        pull(ctx);
      });
    }
    if (act === 'fr-retry') { state.error = ''; pull(ctx); ctx.render(); return true; }
    if (act === 'fr-open') { ctx.open(id); return true; }
    if (act === 'fr-join') { state.confirm = id; state.error = ''; ctx.render(); return true; }
    if (act === 'fr-confirm-no') { state.confirm = ''; ctx.render(); return true; }
    if (act === 'fr-join-yes') { send('/v1/desk/family-requests/' + encodeURIComponent(id) + '/join', { method: 'POST', body: {} }, 'Done. No price, bill date, or card changed.'); return true; }
    if (act === 'fr-decline') { send('/v1/desk/family-requests/' + encodeURIComponent(id) + '/decline', { method: 'POST', body: {} }, 'Declined. Nothing changed, and nobody was emailed.'); return true; }
    var row = ((state.data && state.data.emails) || []).filter(function (one) { return one.contactId === id; })[0];
    if (!row) return true;
    var path = '/v1/desk/members/' + encodeURIComponent(row.memberId) + '/contacts/' + encodeURIComponent(id) + '/access';
    if (act === 'fr-allow') send(path, { method: 'PUT', body: { allow: true } }, row.name + ' can sign in now.');
    if (act === 'fr-refuse') send(path, { method: 'PUT', body: { signIn: false, newsletters: false } }, 'The sign-in was taken off.');
    return true;
  }

  // ---- On a student's profile -------------------------------------------------------------------

  var join = { memberId: '', open: false, q: '', rows: null, pick: null, check: null, busy: false, error: '' };
  function fresh(memberId, open) { join = { memberId: memberId, open: open, q: '', rows: null, pick: null, check: null, busy: false, error: '' }; }

  function joinHtml(esc, pack) {
    if (!pack.familyAccounts || !pack.familyAccounts.links || !pack.familyAccounts.canChange) return '';
    if (join.memberId !== pack.memberId || !join.open) return '<button type="button" class="big fj-start" data-act="fj-start" data-id="' + esc(pack.memberId) + '">Bring in a family member</button>';
    var body;
    if (join.check) {
      var c = join.check;
      body = '<p><strong>' + esc(c.student.name) + '</strong>' + (c.alsoMoving.length ? ' and ' + esc(names(c.alsoMoving)) : '') + ' would come onto this account.</p>' + wayHtml(esc, c.inTheWay) +
        (c.asksFirst ? '<p class="meta">' + esc(c.student.name) + ' is an adult, so we email them first. Nothing changes until they say yes.</p>'
          : c.canJoin ? '<p class="meta">No price, bill date, or card changes. The other account closes.</p>' : '<p class="meta">You can put it on the Family requests page now and finish it when this is settled.</p>') +
        '<div class="info-form-acts"><button type="button" class="big primary" data-act="fj-yes"' + (join.busy ? ' disabled' : '') + '>' + (join.busy ? 'Working…' : c.asksFirst ? 'Email them' : c.canJoin ? 'Join the accounts' : 'Put it on the list') + '</button>' +
        '<button type="button" class="big" data-act="fj-back">Back</button></div>';
    } else {
      body = '<label>Student’s name<span class="fj-find"><input id="fj-q" data-fj="q" maxlength="80" autocomplete="off" value="' + esc(join.q) + '"><button type="button" class="big primary" data-act="fj-find"' + (join.busy ? ' disabled' : '') + '>Find</button></span></label>' +
        (join.rows ? (join.rows.length ? '<div class="fj-rows">' + join.rows.map(function (row) {
          return '<button type="button" class="big" data-act="fj-pick" data-id="' + esc(row.id) + '">' + esc(row.name) + '<span class="meta">' + esc([SCHOOLS[row.locationId], row.parent].filter(Boolean).join(' · ')) + '</span></button>';
        }).join('') + '</div>' : '<p class="quiet">Nobody found on another account.</p>') : '') +
        '<div class="info-form-acts"><button type="button" class="big" data-act="fj-close">Cancel</button></div>';
    }
    return '<div class="card info-form fj"><h3>Bring in a family member</h3><p class="meta">For somebody who already trains here on another account.</p>' + body + (join.error ? '<p class="info-error" role="alert">' + esc(join.error) + '</p>' : '') + '</div>';
  }

  function joinInput(target) {
    if (!target || !target.getAttribute || target.getAttribute('data-fj') !== 'q') return false;
    join.q = target.value;
    return true;
  }

  /** ctx: { ui, api, render, toast, pack, reload }. */
  function joinHandle(act, el, ctx) {
    if (String(act || '').indexOf('fj-') !== 0) return false;
    var here = ctx.ui.drawer;
    var pack = ctx.pack(here);
    function draw() { ctx.ui.holdScroll = true; ctx.render(); }
    function call(path, options, done) {
      if (join.busy) return;
      join.busy = true; join.error = '';
      draw();
      var mine = join;
      ctx.api(path, options).then(function (res) {
        if (mine !== join) return;
        join.busy = false;
        if (!res.ok) join.error = said(res, 'That did not work.'); else done(res.body || {});
        draw();
      });
    }
    if (act === 'fj-start') { fresh(el.getAttribute('data-id'), true); draw(); return true; }
    if (act === 'fj-close') { fresh('', false); draw(); return true; }
    if (act === 'fj-back') { join.check = null; join.error = ''; draw(); return true; }
    if (act === 'fj-find') {
      var box = root.document && root.document.getElementById('fj-q');
      if (box) join.q = box.value;
      if (join.q.trim().length < 2) { join.error = 'Type a name first.'; draw(); return true; }
      call('/v1/members/search?q=' + encodeURIComponent(join.q.trim()) + '&limit=10', {}, function (body) {
        var family = ((pack && pack.family && pack.family.members) || []).map(function (row) { return row.id; });
        join.rows = (body.members || []).filter(function (row) { return row.id !== here && family.indexOf(row.id) < 0; });
      });
      return true;
    }
    var path = '/v1/desk/members/' + encodeURIComponent(here) + '/family-join';
    if (act === 'fj-pick') {
      join.pick = el.getAttribute('data-id');
      call(path, { method: 'POST', body: { studentId: join.pick } }, function (body) { join.check = body; });
      return true;
    }
    if (act === 'fj-yes') {
      call(path, { method: 'POST', body: { studentId: join.pick, confirm: true } }, function (body) {
        var name = body.student.name;
        fresh('', false);
        ctx.toast('ok', body.state === 'joined' ? name + ' is on this account now.' : body.state === 'asked' ? 'We will email ' + name + '. Nothing changed yet.' : 'It is on the Family requests page.');
        if (body.state === 'joined') ctx.reload(here);
        pull(ctx.requests);
      });
    }
    return true;
  }

  root.CrmFamilyRequests = { state: state, on: on, count: count, pull: pull, page: page, handle: handle, joinHtml: joinHtml, joinInput: joinInput, joinHandle: joinHandle };
})(typeof window !== 'undefined' ? window : globalThis);
