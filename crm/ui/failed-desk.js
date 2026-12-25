/* Failed payments and Card rescue on the live desk. Both show the bills of the daily billing
   run. "Try again" puts a bill back in the next morning run; nothing on these pages charges
   a card, and each message is what the server answered. */
(function (root) {
  var failed = null; // { key, state: 'loading' | 'ready' | 'error', body, message }
  var rescue = null;
  var school = 'all';
  var form = null; // the open question on a rescue row: { id, kind: 'note' | 'paid' | 'resolve' | 'link', link }
  var busy = false;

  function messageOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function day(iso) {
    return iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) : '';
  }
  function schoolName(ctx, id) { var row = ctx.school(id); return (row && row.name) || id; }
  function btn(act, label, id, extra) {
    return '<button type="button" class="big' + (extra || '') + '" data-act="' + act + '" data-id="' + id + '"' + (busy ? ' disabled' : '') + '>' + label + '</button>';
  }
  function profile(ctx, id) { return id ? '<button type="button" class="big" data-act="open" data-id="' + ctx.esc(id) + '">Open profile</button>' : ''; }
  function inScope(ctx, row) {
    var scope = ctx.schoolId ? ctx.schoolId() : 'all';
    return scope === 'all' || row.locationId === scope;
  }

  /** Loads once for each sign-in. A failed load waits for "Try again". */
  function fetchList(ctx, old, path, field, set) {
    var key = String((ctx.token && ctx.token()) || '') + '|' + path;
    if (old && old.key === key) return old;
    var mine = { key: key, state: 'loading', body: null, message: '' };
    set(mine);
    ctx.api(path).then(function (res) {
      var ok = !!(res && res.ok && res.body && Array.isArray(res.body[field]));
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : messageOf(res, 'This list did not load.');
      ctx.render();
    });
    return mine;
  }
  function loadFailed(ctx) { return fetchList(ctx, failed, '/v1/billing/failed-payments', 'payments', function (next) { failed = next; }); }
  function loadRescue(ctx) { return fetchList(ctx, rescue, '/v1/billing/card-rescue?school=' + encodeURIComponent(school), 'cases', function (next) { rescue = next; }); }

  /** Forget what was loaded, so the page asks again when it is drawn. */
  function reload() { failed = null; rescue = null; }

  function waiting(ctx, list) {
    if (list.state === 'loading') return '<p class="quiet" role="status">Loading.</p>';
    return '<p class="note" role="alert">' + ctx.esc(list.message) + ' <button type="button" class="textbtn" data-act="fp-reload">Try again</button></p>';
  }

  function paymentHtml(ctx, row) {
    var esc = ctx.esc;
    return '<div class="card"><div class="split"><strong>' + esc(row.memberName) + '</strong><strong class="tabular">' + (row.amountCents == null ? '' : esc(ctx.money(row.amountCents))) + '</strong></div>' +
      '<div class="meta">' + esc([row.payerName ? row.payerName + '’s share' : '', schoolName(ctx, row.locationId), row.planName, row.dueOn ? (row.kind === 'old' ? 'failed ' : 'due ') + day(row.dueOn) : ''].filter(Boolean).join(' · ')) + '</div>' +
      '<p>' + esc(row.reason) + '</p>' + (row.note && row.note !== row.reason ? '<p class="meta">' + esc(row.note) + '</p>' : '') +
      '<div class="meta">' + esc(row.nextText) + (row.attempt ? ' · Tried ' + (row.attempt === 1 ? 'once' : Number(row.attempt) + ' times') : '') + '</div>' +
      '<div class="profile-actions">' + (row.canRetry ? btn(row.kind === 'share' ? 'fp-share-retry' : 'fp-retry', 'Try again with the next run', esc(row.id), ' primary') : '') +
      (row.kind === 'old' ? btn('fp-close', 'Mark resolved', esc(row.id)) : '') + profile(ctx, row.memberId) + '</div></div>';
  }

  function failedHtml(ctx) {
    var list = loadFailed(ctx);
    if (list.state !== 'ready') return waiting(ctx, list);
    // Shares of a split bill are in their own list above this one, when that list loaded.
    var apart = !!root.CrmSplitUnpaid && root.CrmSplitUnpaid.lists();
    var payments = list.body.payments.filter(function (row) { return inScope(ctx, row) && !(apart && row.kind === 'share'); });
    var hidden = apart && list.body.payments.some(function (row) { return row.kind === 'share' && inScope(ctx, row); });
    var expired = list.body.expired.filter(function (row) { return inScope(ctx, row); });
    return '<div class="br-page">' + (list.body.chargingOn ? '' : '<div class="note" role="note">Automatic billing is off, so nothing is tried again by itself.</div>') +
      (payments.length ? payments.map(function (row) { return paymentHtml(ctx, row); }).join('') +
        (payments.some(function (row) { return row.kind !== 'old'; }) ? '<p class="meta">An owner can charge or close these under Billing, Billing run.</p>' : '') : '<p class="quiet">' + (hidden ? 'No other failed payments.' : 'No failed payments.') + '</p>') +
      (expired.length ? '<h2>Expired cards</h2><p class="meta">No saved card works any more, so the next payment will fail.</p>' + expired.map(function (row) {
        return '<div class="card"><strong>' + ctx.esc(row.memberName) + '</strong><div class="meta">' + ctx.esc([row.payerName ? row.payerName + '’s card' : '', schoolName(ctx, row.locationId)].filter(Boolean).join(' · ')) + '</div><div class="profile-actions">' + profile(ctx, row.memberId) + '</div></div>';
      }).join('') : '') + '</div>';
  }

  function formHtml(ctx, row) {
    if (!form || form.id !== row.id) return '';
    var id = ctx.esc(row.id);
    var node = document.getElementById('fp-note-' + row.id);
    if (form.kind === 'link') return '<label>Copy this link and send it to the family<input id="fp-link" readonly value="' + ctx.esc(form.link) + '"></label>' + btn('fp-form-close', 'Done', id);
    if (form.kind === 'note') return '<label>Follow-up note<input id="fp-note-' + id + '" maxlength="1000" value="' + ctx.esc(node ? node.value : '') + '"></label><div class="profile-actions">' + btn('fp-note-save', 'Save note', id, ' primary') + btn('fp-form-close', 'Cancel', id) + '</div>';
    var paid = form.kind === 'paid';
    return '<div class="note"><p><strong>' + (paid ? 'Was this really paid?' : 'Stop following up on this?') + '</strong> ' +
      (paid ? 'The bill is closed and nothing tries to collect it again. This does not record any money.' : 'It leaves this list and is not tried again by itself. The family still owes it.') + '</p>' +
      '<div class="profile-actions">' + btn(paid ? 'fp-paid-yes' : 'fp-resolve-yes', paid ? 'Yes, it is paid' : 'Yes, stop', id, ' primary') + btn('fp-form-close', 'Cancel', id) + '</div></div>';
  }

  /** `links.save`: a family can save a card from the link. `links.send`: the CRM can send it. */
  function rescueRow(ctx, row, links) {
    var esc = ctx.esc;
    var id = esc(row.id);
    return '<div class="card rescue-row"><div class="split"><strong>' + esc(row.memberName || 'Family') + '</strong><strong class="tabular">' + (row.amountCents == null ? '' : esc(ctx.money(row.amountCents))) + '</strong></div>' +
      '<div class="meta">' + esc([row.schoolName || row.locationId, row.declinedOn ? 'declined ' + day(row.declinedOn) : '', row.declineReason].filter(Boolean).join(' · ')) + '</div>' +
      '<div class="meta">' + esc([row.retryLabel, row.cardUpdatedAt ? 'New card saved' : !links.save && !row.linkSent ? '' : 'Link ' + (row.linkOpened ? 'opened' : row.linkSent ? 'sent' : 'not sent')].filter(Boolean).join(' · ')) + '</div>' +
      (row.followupNote ? '<p class="meta">Note: ' + esc(row.followupNote) + '</p>' : '') +
      '<div class="profile-actions">' + (row.canRetry ? btn('fp-rescue-retry', 'Try again with the next run', id, ' primary') : '') +
      (links.save ? btn('fp-link', 'Copy card link', id) : '') + (links.save && links.send ? btn('fp-send', 'Send card link', id) : '') + btn('fp-note', 'Add a note', id) +
      btn('fp-paid', 'Mark paid', id) + btn('fp-resolve', 'Stop following up', id) + profile(ctx, row.memberId) + '</div>' + formHtml(ctx, row) + '</div>';
  }

  function rescueHtml(ctx) {
    var list = loadRescue(ctx);
    if (list.state !== 'ready') return waiting(ctx, list);
    var body = list.body;
    var chips = (body.schools.length > 1 ? [{ id: 'all', name: 'All Schools' }] : []).concat(body.schools).map(function (item) {
      var on = school === item.id || body.schools.length === 1;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="fp-school" data-id="' + ctx.esc(item.id) + '" aria-pressed="' + on + '">' + ctx.esc(item.name) + '</button>';
    }).join('');
    return '<div class="chips" aria-label="Schools">' + chips + '</div>' +
      (!body.canSaveCard ? '<p class="meta">To save a new card, open the family\'s profile and add it there. Then try the payment again from here.</p>' : body.canSend ? '' : '<div class="note" role="note">The CRM cannot text or email these links right now. Copy the link and send it yourself.</div>') +
      (body.cases.map(function (row) { return rescueRow(ctx, row, { save: body.canSaveCard, send: body.canSend }); }).join('') || '<p class="quiet">No declined cards to follow up on.</p>');
  }

  function post(ctx, path, body, done) {
    busy = true;
    ctx.render();
    ctx.api('/v1/billing/' + path, { method: 'POST', body: body }).then(function (res) {
      busy = false;
      if (res && res.ok && res.body) done(res.body);
      else ctx.toast('bad', messageOf(res, 'No answer came back. Load the page again to see what was saved.'));
      ctx.render();
    });
  }

  function sentText(body) {
    if (body.disabled) return ['bad', 'Texts and emails are off. Nothing was sent.'];
    var how = [['email', 'email'], ['text', 'text']].filter(function (pair) { return body[pair[0]] && body[pair[0]].status === 'sent'; }).map(function (pair) { return pair[1]; });
    if (how.length) return ['ok', 'The link was sent by ' + how.join(' and ') + '.'];
    if (body.sent) return ['ok', 'This link was already sent.'];
    return ['bad', 'The link was not sent. Copy it and send it yourself.'];
  }

  function handle(act, el, ctx) {
    if (act.slice(0, 3) !== 'fp-') return false;
    if (busy) return true;
    var id = el.getAttribute('data-id') || '';
    var one = 'card-rescue/' + encodeURIComponent(id);
    var close = function (text) { return function () { form = null; reload(); ctx.toast('ok', text); }; };
    var queued = function (body) { reload(); ctx.toast(body.billingEnabled ? 'ok' : 'bad', body.message); };
    if (act === 'fp-reload') { school = 'all'; reload(); ctx.render(); }
    else if (act === 'fp-school') { school = id || 'all'; form = null; ctx.render(); }
    else if (act === 'fp-retry') post(ctx, 'failed-payments/' + encodeURIComponent(id) + '/retry', {}, queued);
    else if (act === 'fp-share-retry') {
      busy = true;
      ctx.render();
      ctx.api('/v1/billing/shares/' + encodeURIComponent(id) + '/retry', { method: 'POST', body: {} }).then(function (res) {
        busy = false;
        if (res && res.ok && res.body) queued(res.body);
        else ctx.toast('bad', messageOf(res, 'No answer came back. Load the page again to see what was saved.'));
        ctx.render();
      });
    } else if (act === 'fp-close') post(ctx, 'failed-payments/' + encodeURIComponent(id) + '/resolve', {}, close('Marked resolved.'));
    else if (act === 'fp-rescue-retry') post(ctx, one + '/retry', {}, queued);
    else if (act === 'fp-link') {
      post(ctx, one + '/link', {}, function (body) { form = { id: id, kind: 'link', link: (body.link && (body.link.url || body.link.path)) || '' }; });
    } else if (act === 'fp-send') {
      post(ctx, one + '/send', {}, function (body) { var said = sentText(body); reload(); ctx.toast(said[0], said[1]); });
    } else if (act === 'fp-note' || act === 'fp-paid' || act === 'fp-resolve') { form = { id: id, kind: act.slice(3) }; ctx.render(); }
    else if (act === 'fp-form-close') { form = null; ctx.render(); }
    else if (act === 'fp-note-save') {
      var node = document.getElementById('fp-note-' + id);
      if (!node || !node.value.trim()) ctx.toast('bad', 'Write the note first.');
      else post(ctx, one + '/note', { note: node.value.trim() }, close('Note saved.'));
    } else if (act === 'fp-paid-yes') post(ctx, one + '/resolve', { paid: true }, close('Marked paid. It will not be tried again.'));
    else if (act === 'fp-resolve-yes') post(ctx, one + '/resolve', { paid: false }, close('Taken off this list.'));
    return true;
  }

  root.CrmFailedDesk = { failedHtml: failedHtml, rescueHtml: rescueHtml, reload: reload, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
