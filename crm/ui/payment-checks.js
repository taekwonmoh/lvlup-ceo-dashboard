/* Two small live panels for card payments.
   Charges to check: card charges with no clear answer, for staff to look up in Authorize.net.
   Emailed receipts: which schools email a receipt after a register sale or one-time charge.
   Neither one charges a card. */
(function (root) {
  var charges = null; // { key, state: 'loading' | 'ready' | 'error', rows }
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
    if (charges && charges.key === key) return;
    charges = { key: key, state: 'loading', rows: [] };
    ctx.api('/v1/billing/charges-to-check').then(function (res) {
      if (charges.key !== key) return;
      if (res && res.ok && res.body && Array.isArray(res.body.charges)) charges = { key: key, state: 'ready', rows: res.body.charges };
      else charges = { key: key, state: res && res.status === 403 ? 'hidden' : 'error', rows: [] };
      ctx.render();
    });
  }

  function whenText(iso) {
    return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function chargeRow(ctx, row) {
    var esc = ctx.esc;
    var open = openKey === row.key;
    var facts = [whenText(row.chargedAt), schoolName(row.locationId), row.methodLabel, row.description].filter(Boolean).join(' · ');
    var find = row.invoiceNumber ? 'Invoice number ' + row.invoiceNumber : 'Look for this amount and date in Authorize.net.';
    return '<div class="card"><div class="split"><strong>' + esc(row.memberName || 'Member not known') + '</strong><strong>' + esc(ctx.money(row.amountCents)) + '</strong></div>' +
      '<div class="meta">' + esc(facts) + '</div><div class="meta">' + esc(find) + '</div>' +
      (!row.canSettle ? '<p class="meta">This is a tuition charge from the daily billing run. Tell the owner what you find.</p>'
        : open ? '<label>Transaction ID from Authorize.net<input id="check-charge-id" inputmode="numeric" autocomplete="off"></label>' +
          (formNote ? '<p class="note" role="alert">' + esc(formNote) + '</p>' : '') +
          '<div class="profile-actions"><button type="button" class="big primary" data-act="check-charged" data-key="' + esc(row.key) + '"' + (busy ? ' disabled' : '') + '>It was charged</button>' +
          '<button type="button" class="big" data-act="check-not-charged" data-key="' + esc(row.key) + '"' + (busy ? ' disabled' : '') + '>It was not charged</button>' +
          '<button type="button" class="textbtn" data-act="check-close">Cancel</button></div>'
        : '<button type="button" class="big" data-act="check-open" data-key="' + esc(row.key) + '">I looked it up</button>') +
      '</div>';
  }

  /** Empty unless there is something to look at, so the page stays quiet on a normal day. */
  function chargesHtml(ctx) {
    if (!signedInKey(ctx)) return '';
    loadCharges(ctx);
    if (charges.state === 'error') {
      return '<section><h2>Charges to check</h2><p class="note">This list did not load. <button type="button" class="textbtn" data-act="check-reload">Try again</button></p></section>';
    }
    if (!charges.rows.length) return '';
    return '<section><h2>Charges to check</h2><p class="meta">We did not get a clear answer for these cards. Look each one up in Authorize.net before you charge it again.</p>' +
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
        ctx.toast('ok', res.body.charged ? 'Saved. The payment is now in the payment history.' : 'Marked as not charged.');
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
    if (act === 'check-charged' || act === 'check-not-charged') {
      if (!busy) settle(ctx, key, act === 'check-charged' ? 'charged' : 'not_charged');
      return true;
    }
    if (act === 'receipt-toggle') { if (!busy) toggleReceipt(ctx, el.getAttribute('data-id') || ''); return true; }
    return false;
  }

  root.CrmPaymentChecks = { chargesHtml: chargesHtml, receiptsHtml: receiptsHtml, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
