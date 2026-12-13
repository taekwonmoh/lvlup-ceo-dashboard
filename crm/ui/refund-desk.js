/* Staff refund dialog. Preview posts stay on this device. A live post uses
   POST /v1/billing/staff-refunds and does not call Authorize.net unless that
   flag and the charge flag are both on in the sandbox. */
(function (root) {
  var open = null;
  var step = 'edit';
  var amount = '';
  var reason = '';
  var note = '';
  var unsettled = false;
  var message = '';
  var history = {};

  function cents(text) {
    var cleaned = String(text == null ? '' : text).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
    var parts = cleaned.split('.');
    return Number(parts[0]) * 100 + Number((parts[1] || '').padEnd(2, '0').slice(0, 2));
  }

  function dollars(c) {
    return (Math.round(c) / 100).toFixed(2);
  }

  function remaining(payment) {
    var prior = history[payment.id] || [];
    var refunded = prior.reduce(function (sum, row) { return sum + row.amountCents; }, payment.refundedCents || 0);
    return Math.max(0, (payment.originalCents || 0) - refunded);
  }

  function start(payment) {
    open = payment;
    step = 'edit';
    amount = dollars(remaining(payment));
    reason = '';
    note = '';
    unsettled = false;
    message = '';
  }

  function validate(payment) {
    var left = remaining(payment);
    var amountCents = cents(amount);
    if (amountCents == null || amountCents <= 0) return { ok: false, message: 'Enter a refund amount.' };
    if (!String(reason || '').trim()) return { ok: false, message: 'A reason is required.' };
    if (unsettled) {
      if ((payment.refundedCents || 0) > 0 || (history[payment.id] || []).length) return { ok: false, message: 'A payment with a refund cannot be voided.' };
      if (amountCents !== payment.originalCents) return { ok: false, message: 'A void is the full unsettled amount.' };
    } else if (amountCents > left) {
      return { ok: false, message: 'That amount is more than the refundable balance.' };
    }
    return { ok: true, amountCents: amountCents, partial: amountCents < payment.originalCents && !unsettled };
  }

  function dialog(ctx) {
    if (!open) return '';
    var esc = ctx.esc;
    var money = ctx.money;
    var left = remaining(open);
    var rows = (history[open.id] || []).map(function (row) {
      return '<div class="meta">' + esc(row.kind) + ' · ' + esc(money(row.amountCents)) + ' · ' + esc(row.reason) + '</div>';
    }).join('');
    var form = step === 'confirm'
      ? '<p>Confirm ' + (unsettled ? 'a void of ' : 'a refund of ') + esc(money(cents(amount) || 0)) + '.</p>' +
        '<p class="meta">' + esc(reason) + (note ? ' · ' + esc(note) : '') + '</p>' +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="refund-confirm">Confirm</button>' +
        '<button type="button" class="big" data-act="refund-back">Back</button></div>'
      : '<label>Amount<input id="refund-amount" inputmode="decimal" value="' + esc(amount) + '"></label>' +
        '<p class="meta">Refundable balance ' + esc(money(left)) + '. Card ' + esc((open.cardBrand || 'Card') + (open.last4 ? ' ending ' + open.last4 : '')) + '.</p>' +
        '<label>Reason<input id="refund-reason" value="' + esc(reason) + '"></label>' +
        '<label>Note (optional)<input id="refund-note" value="' + esc(note) + '"></label>' +
        '<label class="mc-check"><input id="refund-unsettled" type="checkbox"' + (unsettled ? ' checked' : '') + '> Not settled yet — void the whole charge</label>' +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="refund-review">Review</button>' +
        '<button type="button" class="big" data-act="refund-close">Cancel</button></div>';
    return '<section class="card" id="staff-refund" aria-label="Refund"><h2>Refund</h2><p>' + esc(open.label || open.memo || 'Payment') + '</p>' +
      form + (message ? '<p class="meta">' + esc(message) + '</p>' : '') +
      (rows ? '<h3>Refund history</h3>' + rows : '') + '</section>';
  }

  function read() {
    function val(id) {
      var node = typeof document !== 'undefined' ? document.getElementById(id) : null;
      return node ? node.value : '';
    }
    var box = typeof document !== 'undefined' ? document.getElementById('refund-unsettled') : null;
    if (document.getElementById('refund-amount')) {
      amount = val('refund-amount');
      reason = val('refund-reason');
      note = val('refund-note');
      unsettled = !!(box && box.checked);
    }
  }

  function saveLocal(payment, built) {
    if (!history[payment.id]) history[payment.id] = [];
    history[payment.id].push({
      kind: unsettled ? 'Void' : (built.partial ? 'Partial refund' : 'Full refund'),
      amountCents: built.amountCents,
      reason: reason,
    });
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('refund-') !== 0) return false;
    if (act === 'refund-open') {
      var payment = {
        id: el.getAttribute('data-id') || '',
        label: el.getAttribute('data-label') || 'Payment',
        memo: el.getAttribute('data-label') || '',
        originalCents: Number(el.getAttribute('data-original') || 0),
        refundedCents: Number(el.getAttribute('data-refunded') || 0),
        transId: el.getAttribute('data-trans') || '8001001',
        invoice: el.getAttribute('data-invoice') || '',
        locationId: el.getAttribute('data-school') || 'waunakee',
        memberId: el.getAttribute('data-member') || '',
        cardBrand: el.getAttribute('data-brand') || 'Visa',
        last4: el.getAttribute('data-last4') || '4242',
      };
      start(payment);
      if (ctx.render) ctx.render();
      return true;
    }
    if (!open) return false;
    if (act === 'refund-close') { open = null; if (ctx.render) ctx.render(); return true; }
    if (act === 'refund-back') { step = 'edit'; if (ctx.render) ctx.render(); return true; }
    if (act === 'refund-review') {
      read();
      var built = validate(open);
      message = built.ok ? '' : built.message;
      if (built.ok) step = 'confirm';
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'refund-confirm') {
      read();
      var checked = validate(open);
      if (!checked.ok) { message = checked.message; step = 'edit'; if (ctx.render) ctx.render(); return true; }
      var payment = open;
      var body = {
        confirm: true,
        action: unsettled ? 'void' : 'refund',
        unsettled: unsettled,
        amountCents: checked.amountCents,
        originalAmountCents: payment.originalCents,
        alreadyRefundedCents: payment.originalCents - remaining(payment),
        originalTransId: payment.transId,
        originalInvoiceNumber: payment.invoice,
        reason: reason,
        note: note,
        locationId: payment.locationId,
        memberId: payment.memberId,
        cardBrand: payment.cardBrand,
        last4: payment.last4,
        idempotencyKey: 'staff-' + payment.id + '-' + checked.amountCents + '-' + (history[payment.id] || []).length,
      };
      if (ctx.live && ctx.api && payment.memberId && /^[0-9a-f-]{36}$/i.test(payment.memberId)) {
        ctx.api('/v1/billing/staff-refunds', { method: 'POST', body: body }).then(function (res) {
          var enabled = res.body && res.body.enabled;
          if (res.ok && enabled !== false) {
            saveLocal(payment, checked);
            message = unsettled ? 'Void saved.' : 'Refund saved.';
            step = 'edit';
            if (ctx.toast) ctx.toast('ok', message + ' Nothing else was charged.');
          } else if (res.ok && enabled === false) {
            message = 'Staff refunds are turned off. Nothing was refunded.';
            if (ctx.toast) ctx.toast('ok', message);
          } else if (ctx.toast) ctx.toast('bad', 'The refund was not saved. Nothing was refunded.');
          if (ctx.render) ctx.render();
        });
        return true;
      }
      saveLocal(payment, checked);
      message = (unsettled ? 'Void' : (checked.partial ? 'Partial refund' : 'Full refund')) + ' saved on this screen. The card was not refunded.';
      step = 'edit';
      amount = dollars(remaining(payment));
      if (ctx.toast) ctx.toast('ok', message);
      else if (ctx.render) ctx.render();
      return true;
    }
    return false;
  }

  function button(payment, esc) {
    var left = remaining(payment);
    if (left <= 0) return '<span class="meta">Refunded</span>';
    return '<button type="button" class="big" data-act="refund-open" data-id="' + esc(payment.id) + '" data-label="' + esc(payment.label) + '" data-original="' + payment.originalCents + '" data-refunded="' + (payment.originalCents - left) + '" data-trans="' + esc(payment.transId) + '" data-invoice="' + esc(payment.invoice || '') + '" data-school="' + esc(payment.locationId) + '" data-member="' + esc(payment.memberId || '') + '" data-brand="' + esc(payment.cardBrand || '') + '" data-last4="' + esc(payment.last4 || '') + '">Refund</button>';
  }

  function profilePayments(row, ctx) {
    var esc = ctx.esc;
    var payment = {
      id: 'profile-' + row.id,
      label: 'Tuition',
      originalCents: row.planCents || 18900,
      refundedCents: 0,
      transId: '8001001',
      invoice: 'TUITION',
      locationId: row.locationId || 'waunakee',
      memberId: row.id,
      cardBrand: 'Visa',
      last4: '4242',
    };
    var prior = history[payment.id] || [];
    var lines = prior.map(function (item) {
      return '<div class="meta">' + esc(item.kind) + ' · ' + esc(ctx.money(item.amountCents)) + ' · ' + esc(item.reason) + '</div>';
    }).join('');
    return '<h2>Payment history</h2><div class="card"><strong>' + esc(payment.label) + '</strong>' +
      '<div class="meta">' + esc(ctx.money(remaining(payment))) + ' refundable · ' + esc(payment.cardBrand) + ' ending ' + esc(payment.last4) + '</div>' +
      lines + button(payment, esc) + '</div>' + dialog(ctx);
  }

  if (typeof location !== 'undefined') {
    if (location.hash === '#transactions-refund' || location.hash === '#member-refund') {
      start({
        id: 'sample-tuition',
        label: 'Tuition',
        originalCents: 18900,
        refundedCents: 0,
        transId: '8001001',
        invoice: 'TUITION',
        locationId: 'waunakee',
        memberId: 'riley',
        cardBrand: 'Visa',
        last4: '4242',
      });
      if (location.hash === '#member-refund') step = 'confirm';
      amount = '50.00';
      reason = 'Class missed';
      note = 'Asked at the desk';
    }
  }

  root.CrmRefundDesk = {
    handle: handle,
    dialog: dialog,
    button: button,
    profilePayments: profilePayments,
    remaining: remaining,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
