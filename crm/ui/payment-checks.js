/* Two small live panels for card payments.
   Charges to check: card charges with no clear answer, and old ones the payment history is
   missing, for staff to look up in Authorize.net.
   Emailed receipts: which schools email a receipt after a register sale or one-time charge.
   Neither one charges a card. */
(function (root) {
  var charges = null; // { key, at, state: 'loading' | 'ready' | 'error' | 'hidden', rows }
  var receipts = null; // { key, state, rows, emailOn }
  var openKey = '';
  var busy = false;
  var formNote = '';

  function schoolName(id) {
    var school = root.CrmUi && root.CrmUi.school(id);
    return (school && school.name) || id;
  }

  function signedInKey(ctx) {
    return ctx.live && ctx.api && ctx.token ? String(ctx.token() || '') : '';
  }

  function loadCharges(ctx) {
    var key = signedInKey(ctx);
    var same = charges && charges.key === key;
    // A charge can become unclear at any time, so a list over a minute old is read again.
    if (same && Date.now() - charges.at < 60000) return;
    var mine = { key: key, at: Date.now(), state: same ? charges.state : 'loading', rows: same ? charges.rows : [] };
    charges = mine;
    ctx.api('/v1/billing/charges-to-check').then(function (res) {
      if (charges !== mine) return;
      var ok = res && res.ok && res.body && Array.isArray(res.body.charges);
      mine.state = ok ? 'ready' : res && res.status === 403 ? 'hidden' : 'error';
      mine.rows = ok ? res.body.charges : [];
      ctx.render();
    });
  }

  function whenText(iso) {
    return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function actions(ctx, row) {
    var esc = ctx.esc;
    var off = busy ? ' disabled' : '';
    function button(act, label, primary) {
      return '<button type="button" class="big' + (primary ? ' primary' : '') + '" data-act="' + act + '" data-key="' + esc(row.key) + '"' + off + '>' + label + '</button>';
    }
    if (row.kind === 'tuition') return '<p class="meta">This is a tuition charge from the daily billing run. Do not charge this family again until someone has looked it up.</p>';
    if (!row.canSettle) return '<p class="meta">Tell the owner or school lead what you find.</p>';
    if (openKey !== row.key) return button('check-open', 'I looked it up');
    var note = formNote ? '<p class="note" role="alert">' + esc(formNote) + '</p>' : '';
    var cancel = '<button type="button" class="textbtn" data-act="check-close">Cancel</button></div>';
    if (row.kind === 'not_saved') {
      return note + '<div class="profile-actions">' + button('check-add', 'Add to payment history', true) + button('check-leave-out', 'Leave it out') + cancel;
    }
    // Drawing the page again must not lose what was typed for this charge.
    var field = document.getElementById('check-charge-id');
    var typed = field && field.getAttribute('data-key') === row.key ? field.value : '';
    return '<label>Transaction ID from Authorize.net<input id="check-charge-id" data-key="' + esc(row.key) + '" value="' + esc(typed) + '" inputmode="numeric" autocomplete="off"></label>' + note +
      '<div class="profile-actions">' + button('check-charged', 'It was charged', true) + button('check-not-charged', 'It was not charged') + cancel;
  }

  function chargeRow(ctx, row) {
    var esc = ctx.esc;
    var facts = [whenText(row.chargedAt), schoolName(row.locationId), row.methodLabel, row.description].filter(Boolean).join(' · ');
    var find = row.invoiceNumber ? 'Invoice number ' + row.invoiceNumber : 'Look for this amount and date in Authorize.net.';
    if (row.transactionId) find = 'Transaction ID ' + row.transactionId + ' · ' + find;
    var why = row.kind === 'not_saved'
      ? 'This card was charged, but the payment is not in the payment history. Add it only if it was a real payment that was not refunded or voided.'
      : row.reason || '';
    return '<div class="card"><div class="split"><strong>' + esc(row.memberName || 'Member not known') + '</strong><strong>' + esc(ctx.money(row.amountCents)) + '</strong></div>' +
      '<div class="meta">' + esc(facts) + '</div><div class="meta">' + esc(find) + '</div>' +
      (why ? '<p class="meta">' + esc(why) + '</p>' : '') + actions(ctx, row) + '</div>';
  }

  /** Empty unless there is something to look at, so the page stays quiet on a normal day. */
  function chargesHtml(ctx) {
    if (!signedInKey(ctx)) return '';
    loadCharges(ctx);
    if (charges.state === 'error') {
      return '<section><h2>Charges to check</h2><p class="note">This list did not load. <button type="button" class="textbtn" data-act="check-reload">Try again</button></p></section>';
    }
    if (!charges.rows.length) return '';
    return '<section><h2>Charges to check</h2><p class="meta">These card charges need a person to look them up in Authorize.net. Do not charge the card again until you have.</p>' +
      charges.rows.map(function (row) { return chargeRow(ctx, row); }).join('') + '</section>';
  }

  function settle(ctx, key, outcome) {
    var field = document.getElementById('check-charge-id');
    var transactionId = field ? field.value.trim() : '';
    if (outcome === 'charged' && !/^\d{6,20}$/.test(transactionId)) {
      formNote = 'Enter the transaction ID from Authorize.net. It is all numbers.';
      ctx.render();
      return;
    }
    busy = true;
    formNote = '';
    ctx.render();
    ctx.api('/v1/billing/charges-to-check/' + encodeURIComponent(key), {
      method: 'POST', body: outcome === 'charged' ? { outcome: outcome, transactionId: transactionId } : { outcome: outcome },
    }).then(function (res) {
      busy = false;
      if (res && res.ok && res.body && res.body.settled) {
        openKey = '';
        charges = null;
        ctx.toast('ok', res.body.recorded ? 'Saved. The payment is now in the payment history.' : res.body.charged ? 'Left out of the payment history.' : 'Marked as not charged.');
        ctx.render();
        return;
      }
      formNote = (res && res.body && res.body.error && res.body.error.message) || 'That was not saved. Try again.';
      ctx.render();
    });
  }

  function loadReceipts(ctx) {
    var key = signedInKey(ctx);
    if (receipts && receipts.key === key) return;
    receipts = { key: key, state: 'loading', rows: [] };
    ctx.api('/v1/billing/receipt-settings').then(function (res) {
      if (receipts.key !== key) return;
      var ok = res && res.ok && res.body && Array.isArray(res.body.schools);
      receipts = { key: key, state: ok ? 'ready' : 'hidden', rows: ok ? res.body.schools : [], emailOn: ok && res.body.emailOn === true };
      ctx.render();
    });
  }

  function receiptsHtml(ctx) {
    var esc = ctx.esc;
    if (!signedInKey(ctx)) return '';
    loadReceipts(ctx);
    if (!receipts.rows.length) return '';
    return '<section class="fee-panel"><h2>Register receipts by email</h2>' +
      '<p class="lede">When this is on, the paying parent gets an emailed receipt after a register sale or a one-time charge.</p>' +
      (receipts.emailOn ? '' : '<p class="note">Receipt emails are off for every school right now, so nothing is sent yet.</p>') + '<div class="fee-matrix">' +
      receipts.rows.map(function (row) {
        return '<div class="fee-row"><strong>' + esc(schoolName(row.locationId)) + '</strong>' +
          '<button type="button" class="chip' + (row.emailReceipts ? ' on' : '') + '" data-act="receipt-toggle" data-id="' + esc(row.locationId) + '" aria-pressed="' + (row.emailReceipts ? 'true' : 'false') + '"' + (busy ? ' disabled' : '') + '>' + (row.emailReceipts ? 'On' : 'Off') + '</button></div>';
      }).join('') + '</div></section>';
  }

  function toggleReceipt(ctx, id) {
    var row = receipts.rows.filter(function (school) { return school.locationId === id; })[0];
    if (!row) return;
    busy = true;
    ctx.render();
    ctx.api('/v1/billing/receipt-settings', { method: 'PUT', body: { locationId: id, emailReceipts: !row.emailReceipts } }).then(function (res) {
      busy = false;
      if (res && res.ok && res.body && Array.isArray(res.body.schools)) {
        receipts.rows = res.body.schools;
        ctx.toast('ok', 'Saved.');
      } else ctx.toast('bad', (res && res.body && res.body.error && res.body.error.message) || 'That was not saved. Try again.');
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    var key = el.getAttribute('data-key') || '';
    if (act === 'check-open') { openKey = key; formNote = ''; ctx.render(); return true; }
    if (act === 'check-close') { openKey = ''; formNote = ''; ctx.render(); return true; }
    if (act === 'check-reload') { charges = null; ctx.render(); return true; }
    var outcome = { 'check-charged': 'charged', 'check-not-charged': 'not_charged', 'check-add': 'add', 'check-leave-out': 'leave_out' }[act];
    if (outcome) {
      if (!busy) settle(ctx, key, outcome);
      return true;
    }
    if (act === 'receipt-toggle') { if (!busy) toggleReceipt(ctx, el.getAttribute('data-id') || ''); return true; }
    return false;
  }

  root.CrmPaymentChecks = { chargesHtml: chargesHtml, receiptsHtml: receiptsHtml, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
