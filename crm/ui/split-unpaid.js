/* Split bills with a share nobody has paid, oldest first, and split payments that wait for
   somebody to choose who pays. On Failed payments, Billing run, and the student's profile.
   GET /v1/billing/splits/unpaid and /tasks, POST /v1/billing/shares/:id/{record|charge|retry|stop|waive}.
   Only "Charge now" takes money, from that payer's own card, and what this page says about it
   is what the server answered. Nothing here emails or texts anybody. */
(function (root) {
  var cells = {}; // name: { key, state: 'loading' | 'ready' | 'error' | 'hidden', body, message }
  var shown = {}; // shares on the screen now, by id
  var ask = null; // { kind, share, amount, how, check, paidOn, note, key, message, done }
  var busy = false;

  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? String(node.value == null ? '' : node.value) : saved;
  }
  function centsOf(text) {
    var cleaned = String(text == null ? '' : text).replace(/[$,\s]/g, '');
    return /^\d+(\.\d{1,2})?$/.test(cleaned) ? Math.round(Number(cleaned) * 100) : null;
  }
  function day(iso) {
    return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }
  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); }
  function first(name) { return String(name || '').split(' ')[0] || 'This payer'; }
  function messageOf(res, otherwise) { return (res && res.body && res.body.error && res.body.error.message) || otherwise; }
  function schoolName(ctx, id) { var row = ctx.school ? ctx.school(id) : null; return (row && row.name) || id; }
  function btn(ctx, act, label, id, primary) {
    return '<button type="button" class="big' + (primary ? ' primary' : '') + '" data-act="' + act + '" data-id="' + ctx.esc(id) + '"' + (busy ? ' disabled' : '') + '>' + ctx.esc(label) + '</button>';
  }

  function load(ctx, name, field) {
    var school = ctx.schoolId ? ctx.schoolId() : 'all';
    var path = '/v1/billing/splits/' + name + (school && school !== 'all' ? '?location=' + encodeURIComponent(school) : '');
    var key = String((ctx.token && ctx.token()) || '') + '|' + path;
    if (cells[name] && cells[name].key === key) return cells[name];
    var mine = cells[name] = { key: key, state: 'loading', body: null, message: '' };
    ctx.api(path).then(function (res) {
      if (cells[name] !== mine) return;
      var ok = !!(res && res.ok && res.body && Array.isArray(res.body[field]));
      mine.state = ok ? 'ready' : res && (res.status === 403 || res.status === 404) ? 'hidden' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : messageOf(res, 'This list did not load.');
      ctx.render();
    });
    return mine;
  }

  /** Forget what was loaded, so the page asks again when it is drawn. */
  function reload() { cells = {}; }

  /** "Half paid. Pat paid $104.50. Lee owes $104.50." */
  function whoPaid(ctx, share) {
    var said = [share.billState + '.'];
    share.others.forEach(function (other) {
      if (other.paidCents > 0) said.push(first(other.name) + ' paid ' + ctx.money(other.paidCents) + '.');
      else if (other.waived) said.push(first(other.name) + '’s part is not owed.');
      else if (other.shareCents > 0) said.push(first(other.name) + ' has not paid yet.');
    });
    if (share.paidCents > 0) said.push(first(share.payerName) + ' paid ' + ctx.money(share.paidCents) + ' of ' + ctx.money(share.shareCents) + '.');
    return said.join(' ');
  }

  /** `can`: { recordByHand, chargeAndWaive, readOnly }. */
  function rowHtml(ctx, share, can, where) {
    var esc = ctx.esc;
    shown[share.id] = share;
    var acts = '';
    // Somebody paid something that may be for this share, so nothing is charged until staff answer.
    var wait = share.waiting;
    if (!can.readOnly && !share.checkKey) {
      acts = (can.recordByHand ? btn(ctx, 'su-record', 'Record a payment', share.id, true) : '') +
        (can.chargeAndWaive && share.chargeNow ? btn(ctx, 'su-charge', 'Charge ' + ctx.money(share.chargeNow.totalCents) + ' now', share.id) : '') +
        (can.chargeAndWaive && wait && wait.ifNot ? btn(ctx, 'su-charge', (wait.payments.every(function (row) { return row.otherPayer; }) ? 'It is not for this share. Charge ' : 'It is not for this bill. Charge ') + ctx.money(wait.ifNot.totalCents), share.id) : '') +
        (share.canQueue ? btn(ctx, 'su-retry', 'Try again with the next run', share.id) : '') +
        (share.retryOn && share.mode === 'auto' && !share.needsStaff ? btn(ctx, 'su-stop', 'Stop trying the card', share.id) : '') +
        (can.chargeAndWaive ? btn(ctx, 'su-waive', 'Not owed', share.id) : '');
    }
    if (where !== 'profile' && share.memberId) acts += btn(ctx, 'open', 'Open profile', share.memberId);
    return '<div class="card sp-card"><div class="split"><strong>' + esc(share.payerName + ' owes ' + ctx.money(share.leftCents)) + '</strong><span class="badge' + (share.daysLate > 0 && !share.agreeBy ? ' bad' : '') + '">' + esc(share.agreeBy ? (share.chargeNow ? 'Charged next morning' : 'Has until ' + day(share.agreeBy)) : share.daysLate > 0 ? share.daysLate + (share.daysLate === 1 ? ' day late' : ' days late') : 'Due today') + '</span></div>' +
      '<div class="meta">' + esc([share.memberNames, share.planName, 'bill of ' + day(share.dueOn) + ', ' + ctx.money(share.billCents), where === 'profile' ? '' : schoolName(ctx, share.locationId)].filter(Boolean).join(' · ')) + '</div>' +
      '<p>' + esc(whoPaid(ctx, share)) + '</p>' + (share.reasonText ? '<p class="meta">' + esc(share.reasonText + (share.retryOn && share.mode === 'auto' ? ' It is tried again on ' + day(share.retryOn) + '.' : '')) + '</p>' : '') +
      (share.checkKey ? '<p class="note">Invoice ' + esc(share.invoiceNumber) + '. Somebody has to answer this under Charges to check. Do not take this payment again before that.</p>' : '') +
      (wait ? '<div class="note sp-new">' + wait.payments.map(function (row, index) {
        return '<p>' + esc(row.text) + '</p>' + (can.readOnly || !can.recordByHand ? '' : btn(ctx, 'su-place', row.otherPayer ? (row.allLeft ? 'It is for this share. Put it here' : 'It paid the whole bill. Put it on this share too') : 'Yes. Put it on this bill', share.id).replace('data-act=', 'data-nth="' + index + '" data-act='));
      }).join('') + '</div>' : '') +
      (share.note ? '<p class="meta">' + esc(share.note) + '</p>' : '') + (acts ? '<div class="sp-acts">' + acts + '</div>' : '') + '</div>';
  }

  function rowsHtml(ctx, shares, can, where) { return shares.map(function (share) { return rowHtml(ctx, share, can, where); }).join(''); }

  function offNote(can) { return can.recordByHand ? '' : '<p class="note">' + (can.cashOff === false ? 'Only an owner records cash or a check.' : 'Recording cash and checks is turned off, so a payment by hand cannot be put on a share yet.') + '</p>'; }

  function familyHtml(ctx, memberId, body) {
    return '<h3>Shares not paid yet</h3>' + offNote(body.can) + rowsHtml(ctx, body.unpaid, body.can, 'profile');
  }

  function taskHtml(ctx, task) {
    return '<div class="card sp-card"><p>' + ctx.esc(task.text) + '</p>' + (task.endedOn ? '<p class="meta">' + (task.endedOn > today() ? 'Ends ' : 'Ended ') + ctx.esc(day(task.endedOn)) + '</p>' : '') +
      '<div class="sp-acts">' + btn(ctx, 'open', 'Open profile and choose', task.memberId, true) + '</div></div>';
  }

  /** Empty for a login without billing access, and on a normal day at a school with no split bills. */
  function pageHtml(ctx) {
    if (!ctx.live) return '';
    var tasks = load(ctx, 'tasks', 'tasks');
    var list = load(ctx, 'unpaid', 'shares');
    var again = function (cell) { return '<p class="note" role="alert">' + ctx.esc(cell.message) + ' <button type="button" class="textbtn" data-act="su-reload">Try again</button></p>'; };
    var html = '';
    if (tasks.state === 'error') html += '<h2>Choose who pays</h2>' + again(tasks);
    else if (tasks.body && tasks.body.tasks.length) html += '<h2>Choose who pays (' + tasks.body.tasks.length + ')</h2>' + tasks.body.tasks.map(function (task) { return taskHtml(ctx, task); }).join('');
    if (list.state === 'error') html += '<h2>Split bills not fully paid</h2>' + again(list);
    else if (list.body && list.body.shares.length) {
      html += '<h2>Split bills not fully paid (' + list.body.count + ')</h2><p class="meta">Oldest first. ' + ctx.esc(ctx.money(list.body.leftCents)) + ' is still owed. The other payer is not charged for any of it.</p>' + offNote(list.body) + rowsHtml(ctx, list.body.shares, list.body);
    }
    return html ? '<section class="sp-section">' + html + '</section>' : '';
  }

  /** True while this page shows the split shares itself, so the list under it leaves them out. */
  function lists() { return !!(cells.unpaid && cells.unpaid.state === 'ready'); }

  // ---- The questions ----------------------------------------------------------------

  function dialog(ctx) {
    if (!ask || !ctx.live) return '';
    var esc = ctx.esc;
    var share = ask.share;
    var name = first(share.payerName);
    var off = busy ? ' disabled' : '';
    var offer = share.chargeNow || (share.waiting && share.waiting.ifNot);
    var title = { record: 'Record a payment', charge: 'Charge this share now?', waive: 'Not owed?', stop: 'Stop trying the card?' }[ask.kind];
    var body = '';
    var go = '';
    if (ask.done) body = '<p role="status">' + esc(ask.done) + '</p>';
    else if (ask.kind === 'record') {
      body = '<fieldset><legend>How was it paid?</legend>' + [['cash', 'Cash'], ['check', 'Check']].map(function (row) {
        return '<label class="sp-choice"><input type="radio" name="su-how" data-act="su-how" data-value="' + row[0] + '"' + (ask.how === row[0] ? ' checked' : '') + off + '><span>' + row[1] + '</span></label>';
      }).join('') + '</fieldset>' +
        '<label>Amount<input id="su-amount" inputmode="decimal" autocomplete="off" value="' + esc(typed('su-amount', ask.amount)) + '"' + off + '></label><p class="meta">' + esc(name) + ' owes ' + esc(ctx.money(share.leftCents)) + ' on this bill.</p>' +
        (ask.how === 'check' ? '<label>Check number<input id="su-check" autocomplete="off" maxlength="40" value="' + esc(typed('su-check', ask.check)) + '"' + off + '></label>' : '') +
        '<label>Date received<input id="su-day" type="date" max="' + today() + '" value="' + esc(typed('su-day', ask.paidOn)) + '"' + off + '></label>' +
        '<label>Note (you can leave this empty)<input id="su-note" maxlength="300" autocomplete="off" value="' + esc(typed('su-note', ask.note)) + '"' + off + '></label>' +
        '<p class="meta">This records money you already have. It charges nobody, and it counts only for ' + esc(name) + '’s share.</p>';
      go = 'Record it';
    } else if (ask.kind === 'charge') {
      body = (share.waiting ? share.waiting.payments.map(function (row) { return '<p class="note">' + esc(row.text) + '</p>'; }).join('') + '<label class="sp-choice"><input type="checkbox" data-act="su-not"' + (ask.notFor ? ' checked' : '') + off + '><span>' + (share.waiting.payments.length === 1 ? (share.waiting.payments[0].otherPayer ? 'That payment is not for this share' : 'That payment is not for this bill') : 'None of these payments are for this bill') + '</span></label>' : '') + '<p><strong>Charge ' + esc(ctx.money(offer.totalCents)) + ' to ' + esc(name) + '’s ' + esc(offer.methodLabel) + '?</strong></p>' +
        (offer.feeCents ? '<p class="meta">' + esc(ctx.money(offer.tuitionCents) + ' + ' + ctx.money(offer.feeCents) + ' card fee') + '</p>' : '') + '<p class="meta">A real card is charged as soon as you press the button.</p>';
      go = 'Charge ' + ctx.money(offer.totalCents);
    } else if (ask.kind === 'waive') {
      body = '<p>Nobody will be asked for ' + esc(ctx.money(share.leftCents)) + '. The other payer does not owe it either. The next bill does not change.</p><label>Why? Only staff see this.<input id="su-note" maxlength="300" autocomplete="off" value="' + esc(typed('su-note', ask.note)) + '"' + off + '></label>';
      go = 'Not owed';
    } else {
      body = '<p>' + esc(name) + ' still owes ' + esc(ctx.money(share.leftCents)) + '. The card is not tried again for this bill, and staff collect it.</p>';
      go = 'Stop trying';
    }
    return '<div class="sheet sp-sheet"><button type="button" class="sheet-back" data-act="su-close" aria-label="Close"' + off + '></button><div class="panel" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><h2>' + esc(title) + '</h2>' +
      '<p class="lede">' + esc([share.payerName, share.memberNames, 'bill of ' + day(share.dueOn)].filter(Boolean).join(' · ')) + '</p>' + body + (ask.message ? '<p class="note" role="alert">' + esc(ask.message) + '</p>' : '') +
      '<div class="sp-acts sp-foot">' + (go && !ask.done ? '<button type="button" class="big primary" data-act="su-go"' + off + '>' + esc(busy ? 'Working…' : go) + '</button>' : '') +
      '<button type="button" class="big" data-act="su-close"' + off + '>' + (ask.done ? 'Close' : 'Cancel') + '</button></div></div></div>';
  }

  function keep() {
    if (!ask) return;
    ask.amount = typed('su-amount', ask.amount);
    ask.check = typed('su-check', ask.check);
    ask.paidOn = typed('su-day', ask.paidOn);
    ask.note = typed('su-note', ask.note);
  }

  function changed(ctx, share) {
    reload();
    if (root.CrmFailedDesk) root.CrmFailedDesk.reload();
    if (root.CrmBillingRun && root.CrmBillingRun.reload) root.CrmBillingRun.reload();
    if (share.memberId && ctx.memberChanged) ctx.memberChanged(share.memberId);
  }

  function send(ctx, share, action, body, done) {
    var mine = ask;
    busy = true;
    if (mine) mine.message = '';
    ctx.render();
    ctx.api('/v1/billing/shares/' + encodeURIComponent(share.id) + '/' + action, { method: 'POST', body: body }).then(function (res) {
      busy = false;
      if (res && res.ok && res.body) done(res.body);
      else {
        var lost = !res || !res.status || res.status >= 500;
        var said = messageOf(res, lost && action === 'record' ? 'No answer came back. Press the button again to find out. It will not be recorded twice.' : 'No answer came back. Look at this bill again before you do anything else.');
        if (mine) {
          // A charge nobody answered may still have gone through, so its button goes away.
          if (lost && action === 'charge') { mine.done = said; changed(ctx, share); } else mine.message = said;
        } else ctx.toast('bad', said);
        if (res && res.status === 409) changed(ctx, share);
      }
      ctx.render();
    });
  }

  /** The payment they already made goes on this share. Nothing is charged. */
  function place(ctx, share, payment) {
    busy = true;
    ctx.render();
    ctx.api('/v1/billing/splits/place-payment', { method: 'POST', body: { paymentRef: payment.ref, shareId: share.id } }).then(function (res) {
      busy = false;
      var ok = !!(res && res.ok);
      ctx.toast(ok ? 'ok' : 'bad', ok ? 'The payment is on ' + first(share.payerName) + '’s share. Nothing was charged.' : messageOf(res, 'No answer came back. Look at this bill again.'));
      changed(ctx, share);
      ctx.render();
    });
  }

  function go(ctx) {
    var mine = ask;
    var share = mine.share;
    var say = function (text) { mine.message = text; ctx.render(); };
    if (mine.kind === 'record') {
      var cents = centsOf(mine.amount);
      if (!cents) return say('Enter an amount, like 104.50.');
      if (cents > share.leftCents) return say(first(share.payerName) + ' owes ' + ctx.money(share.leftCents) + ' on this bill. Enter that or less.');
      var asked = { method: mine.how, amountCents: cents, paidOn: mine.paidOn, checkNumber: mine.how === 'check' ? mine.check.trim() : '', note: mine.note.trim() };
      var what = JSON.stringify(asked);
      if (!mine.press || mine.press.what !== what) mine.press = { what: what, key: root.crypto.randomUUID() };
      asked.requestKey = mine.press.key;
      return send(ctx, share, 'record', asked, function (body) {
        if (!body.persisted) { mine.message = body.message || 'Nothing was recorded.'; return; }
        ask = null;
        ctx.toast('ok', ctx.money(cents) + ' is recorded for ' + share.payerName + '.' + (body.leftCents ? ' ' + ctx.money(body.leftCents) + ' is left.' : ''));
        changed(ctx, share);
      });
    }
    if (mine.kind === 'charge') {
      if (share.waiting && !mine.notFor) return say('Tick the box first, or go back and put the payment on this bill.');
      var asks = { expectedCents: (share.chargeNow || share.waiting.ifNot).totalCents };
      if (share.waiting) asks.notFor = share.waiting.payments.map(function (row) { return row.ref; });
      return send(ctx, share, 'charge', asks, function (body) { mine.done = body.message; changed(ctx, share); });
    }
    if (mine.kind === 'waive' && !mine.note.trim()) return say('Say why.');
    return send(ctx, share, mine.kind, mine.kind === 'waive' ? { note: mine.note.trim() } : {}, function () {
      ask = null;
      ctx.toast('ok', mine.kind === 'waive' ? 'Saved. That share is not owed.' : 'Saved. The card is not tried again for this bill.');
      changed(ctx, share);
    });
  }

  function handle(act, el, ctx) {
    if (act.slice(0, 3) !== 'su-') return false;
    if (busy) return true;
    keep();
    var share = shown[el.getAttribute('data-id')];
    var kind = act.slice(3);
    if (act === 'su-reload') reload();
    else if (act === 'su-close') ask = null;
    else if (act === 'su-how' && ask) ask.how = el.getAttribute('data-value') === 'check' ? 'check' : 'cash';
    else if (act === 'su-not' && ask) ask.notFor = !ask.notFor;
    else if (act === 'su-place' && share && share.waiting) { place(ctx, share, share.waiting.payments[Number(el.getAttribute('data-nth')) || 0]); return true; }
    else if (act === 'su-go' && ask) { go(ctx); return true; }
    else if (act === 'su-retry' && share) { ask = null; send(ctx, share, 'retry', {}, function (body) { changed(ctx, share); ctx.toast(body.billingEnabled ? 'ok' : 'bad', body.message); }); return true; }
    else if (share && ['record', 'charge', 'waive', 'stop'].indexOf(kind) >= 0) {
      ask = { kind: kind, share: share, amount: (share.leftCents / 100).toFixed(2), how: 'cash', check: '', paidOn: today(), note: '', press: null, message: '', done: '' };
    }
    ctx.render();
    return true;
  }

  root.CrmSplitUnpaid = { pageHtml: pageHtml, familyHtml: familyHtml, rowsHtml: rowsHtml, dialog: dialog, handle: handle, reload: reload, lists: lists };
})(typeof globalThis !== 'undefined' ? globalThis : window);
