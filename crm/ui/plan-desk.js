/* Payment plans on a live member profile, and the plan payments that are due.
   A plan is a list of dates and amounts. Nothing collects it: a person takes each payment
   here, sees the total first, and the server charges the saved card once. */
(function (root) {
  var plans = {}; // member id → { state: 'loading' | 'ready' | 'error', rows, enabled, canTake }
  var due = null; // { key, at, state, rows }
  var form = null; // { memberId, paymentId, step: 'pick' | 'total' | 'done' | 'close', outcome, method, category, quote, message, busy }
  var draft = null; // { memberId, total, count, cadence, start, schedule, message, busy }

  var CATEGORIES = {
    lvlup: [['tuition', 'Tuition'], ['events', 'Event'], ['tournaments', 'Tournament'], ['private_lessons', 'Private lessons'], ['lvlup_parties', 'Birthday party']],
    goninja: [['gn_classes', 'Classes'], ['gn_after_school', 'After school'], ['gn_summer_camp', 'Summer camp'], ['gn_events', 'Event'], ['gn_parties', 'Birthday party']],
  };
  var CADENCES = [['monthly', 'Monthly'], ['biweekly', '2 weeks'], ['weekly', 'Weekly']];

  function signedIn(ctx) { return ctx.live && ctx.api && ctx.token ? String(ctx.token() || '') : ''; }
  function messageOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function today() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date()); }
  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? node.value : saved;
  }
  function select(esc, id, rows, value) {
    return '<select id="' + id + '">' + rows.map(function (row) { return '<option value="' + esc(row[0]) + '"' + (row[0] === value ? ' selected' : '') + '>' + esc(row[1]) + '</option>'; }).join('') + '</select>';
  }

  function load(ctx, memberId) {
    if (plans[memberId]) return;
    var mine = plans[memberId] = { state: 'loading', rows: [], enabled: false, canTake: false };
    ctx.api('/v1/installment-plans?memberId=' + encodeURIComponent(memberId)).then(function (res) {
      var ok = res && res.ok && res.body && Array.isArray(res.body.plans);
      mine.state = ok ? 'ready' : 'error';
      mine.rows = ok ? res.body.plans : [];
      mine.enabled = ok && res.body.enabled === true;
      mine.canTake = ok && res.body.canTake === true;
      ctx.render();
    });
  }

  function formHtml(ctx, who, methods, row) {
    var esc = ctx.esc;
    var off = form.busy ? ' disabled' : '';
    var note = form.message ? '<p class="note" role="alert">' + esc(form.message) + '</p>' : '';
    var cancel = '<button type="button" class="textbtn" data-act="plan-take-close"' + off + '>' + (form.step === 'done' ? 'Close' : 'Cancel') + '</button>';
    if (form.step === 'done') return note + '<div class="profile-actions">' + cancel + '</div>';
    if (form.step === 'close') {
      var paid = form.outcome === 'paid';
      return '<p><strong>' + esc('Mark ' + ctx.money(row.amountCents) + ', due ' + row.dueDate + ', as ' + (paid ? 'paid another way' : 'not owed') + '?') + '</strong></p>' +
        '<p class="meta">' + (paid ? 'Use this only if the family already paid it in cash, by check, or some other way.' : 'The family will not be asked for this money.') + '</p>' + note +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="plan-close-send"' + off + '>' + (form.busy ? 'Saving…' : paid ? 'Mark as paid' : 'Mark as not owed') + '</button>' + cancel + '</div>';
    }
    if (form.step === 'total') {
      var priced = form.quote.priced;
      return '<p><strong>Charge ' + esc(ctx.money(priced.totalCents)) + ' to ' + esc(form.quote.methodLabel) + '?</strong></p>' +
        (priced.feeCents ? '<p class="meta">Includes a card fee of ' + esc(ctx.money(priced.feeCents)) + '.</p>' : '') + note +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="plan-take-send"' + off + '>' + (form.busy ? 'Charging…' : form.twin ? 'We checked. Charge ' + esc(ctx.money(priced.totalCents)) + ' again' : 'Charge now') + '</button>' + cancel + '</div>';
    }
    if (!methods.length) return '<p class="note">This family has no saved card or bank account. ' + (ctx.mayCash === false ? 'Add one above.' : 'Add one above, or take cash or a check and mark this payment as paid.') + '</p><div class="profile-actions">' + cancel + '</div>';
    var brand = /^goninja/.test(who.locationId || '') ? 'goninja' : 'lvlup';
    var chosen = methods.filter(function (row) { return row.isDefault; });
    return '<label>Charge' + select(esc, 'plan-take-method', methods.map(function (row) { return [row.id, row.label]; }), typed('plan-take-method', chosen.length === 1 ? chosen[0].id : '')) + '</label>' +
      '<label>What it is for' + select(esc, 'plan-take-category', [['', 'Choose']].concat(CATEGORIES[brand]), typed('plan-take-category', '')) + '</label>' + note +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="plan-take-quote"' + off + '>' + (form.busy ? 'Working it out…' : 'See the total') + '</button>' + cancel + '</div>';
  }

  function paymentHtml(ctx, who, methods, row, count, canTake) {
    var esc = ctx.esc;
    var state = row.status === 'paid' ? 'Paid' + (row.paidOn ? ' ' + row.paidOn : '') + (row.returned ? ' · some or all was given back' : '')
      : row.status === 'skipped' ? 'Not owed' : (row.dueDate < today() ? 'Late. Was due ' : 'Due ') + row.dueDate;
    var html = '<div class="split"><span>' + row.seq + ' of ' + count + ' <span class="meta">' + esc(state) + '</span></span><strong>' + esc(ctx.money(row.amountCents)) + '</strong></div>';
    function button(act, label) { return '<button type="button" class="chip" data-act="' + act + '" data-id="' + esc(row.id) + '" data-member="' + esc(who.id) + '">' + label + '</button>'; }
    if (!mayBill(ctx)) return html;
    if (row.status !== 'scheduled') return html + (row.closedByHand && (row.status === 'paid' ? ctx.mayCash !== false : canTake) ? '<div class="chips">' + button('plan-reopen', 'Undo') + '</div>' : '');
    if (form && form.paymentId === row.id) return html + formHtml(ctx, who, methods, row);
    return html + '<div class="chips">' + (canTake ? button('plan-take', 'Take this payment') : '') + (ctx.mayCash === false ? '' : button('plan-paid', 'Paid another way')) + (canTake ? button('plan-not-owed', 'Not owed') : '') + '</div>';
  }

  function builderHtml(ctx, who) {
    var esc = ctx.esc;
    if (!draft || draft.memberId !== who.id) return '<button type="button" class="big" data-act="plan-new" data-id="' + esc(who.id) + '">Make a payment plan</button>';
    var off = draft.busy ? ' disabled' : '';
    var note = draft.message ? '<p class="note" role="alert">' + esc(draft.message) + '</p>' : '';
    var cancel = '<button type="button" class="textbtn" data-act="plan-new-close"' + off + '>Cancel</button>';
    if (draft.schedule) {
      return '<div class="plan-preview">' + draft.schedule.map(function (row) {
        return '<div class="split"><span class="meta">' + esc(row.dueDate) + '</span><strong>' + esc(ctx.money(row.amountCents)) + '</strong></div>';
      }).join('') + '</div>' + note + '<div class="profile-actions"><button type="button" class="big primary" data-act="plan-new-save"' + off + '>Save this plan</button>' + cancel + '</div>';
    }
    return '<div class="plan-fields"><label>Total $<input id="plan-new-total" inputmode="decimal" autocomplete="off" value="' + esc(typed('plan-new-total', draft.total)) + '"></label>' +
      '<label>Payments<input id="plan-new-count" inputmode="numeric" autocomplete="off" value="' + esc(typed('plan-new-count', draft.count)) + '"></label>' +
      '<label>How often' + select(esc, 'plan-new-cadence', CADENCES, typed('plan-new-cadence', draft.cadence)) + '</label>' +
      '<label>First payment<input id="plan-new-start" type="date" value="' + esc(typed('plan-new-start', draft.start)) + '"></label></div>' + note +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="plan-new-preview"' + off + '>See the payments</button>' + cancel + '</div>';
  }

  /** Taking, closing, and making plans need the billing switch. Reading them does not. */
  function mayBill(ctx) { return ctx.mayBill !== false; }

  /** Nothing at all for a member with no plan at a CRM where plans are turned off. */
  function html(ctx, who, methods) {
    if (!signedIn(ctx)) return '';
    load(ctx, who.id);
    var mine = plans[who.id];
    if (mine.state === 'loading') return '';
    if (mine.state === 'error') return '<div class="card"><div class="meta">Payment plans</div><p class="note">The plans did not load. <button type="button" class="textbtn" data-act="plan-reload" data-id="' + ctx.esc(who.id) + '">Try again</button></p></div>';
    if (!mine.rows.length && !(mine.enabled && mayBill(ctx))) return '';
    return '<div class="card plan-build"><div class="meta">Payment plans</div>' +
      '<p class="note">A plan does not charge anyone by itself. Someone has to take each payment here when it is due.' + (mine.canTake ? '' : ' Only an owner or a school lead can charge the card.') + '</p>' +
      mine.rows.map(function (plan) {
        return '<div class="card plan-card"><strong>' + ctx.esc(ctx.money(plan.totalCents)) + (plan.note ? ' · ' + ctx.esc(plan.note) : '') + '</strong>' +
          (plan.status === 'cancelled' ? '<p class="meta">Canceled</p>' : plan.payments.map(function (row) { return paymentHtml(ctx, who, methods || [], row, plan.payments.length, mine.canTake); }).join('')) + '</div>';
      }).join('') + (mine.enabled && mayBill(ctx) ? builderHtml(ctx, who) : '') + '</div>';
  }

  function dueHtml(ctx) {
    var key = signedIn(ctx);
    if (!key) return '';
    if (!due || due.key !== key || Date.now() - due.at > 60000) {
      var mine = { key: key, at: Date.now(), rows: due && due.key === key ? due.rows : [] };
      due = mine;
      ctx.api('/v1/installment-plans/due').then(function (res) {
        if (due !== mine) return;
        mine.rows = res && res.ok && res.body && Array.isArray(res.body.payments) ? res.body.payments : [];
        ctx.render();
      });
    }
    if (!due.rows.length) return '';
    var esc = ctx.esc;
    return '<section><h2>Plan payments to take</h2><p class="meta">Payment plans do not charge by themselves. Open the member to take each one.</p>' + due.rows.map(function (row) {
      var school = ctx.school(row.locationId);
      return '<div class="card"><div class="split"><strong>' + esc(row.memberName) + '</strong><strong>' + esc(ctx.money(row.amountCents)) + '</strong></div>' +
        '<div class="meta">' + esc([(row.late ? 'Late. Was due ' : 'Due ') + row.dueDate, 'Payment ' + row.seq + ' of ' + row.payments, (school && school.name) || row.locationId].join(' · ')) + '</div>' +
        '<button type="button" class="textbtn" data-act="open" data-id="' + esc(row.memberId) + '">Open profile</button></div>';
    }).join('') + '</section>';
  }

  function take(ctx, quote) {
    var mine = form;
    if (mine.busy) return;
    if (quote) {
      mine.method = typed('plan-take-method', mine.method);
      mine.category = typed('plan-take-category', mine.category);
    }
    mine.busy = true;
    mine.message = '';
    ctx.render();
    var body = { paymentMethodId: mine.method, category: mine.category };
    if (quote) body.quote = true; else body.expectedTotalCents = mine.quote.priced.totalCents;
    // Set only when the button just tapped said "We checked".
    if (!quote && mine.twin) body.checkedInvoice = mine.twin;
    mine.twin = '';
    ctx.api('/v1/installment-plans/payments/' + encodeURIComponent(mine.paymentId) + '/take', { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      var answer = (res && res.body) || {};
      if (quote) {
        if (res && res.ok && answer.priced) { mine.step = 'total'; mine.quote = answer; }
        else mine.message = messageOf(res, 'The total did not load. Try again.');
      } else if (res && res.ok && answer.charged === true) {
        form = null;
        delete plans[mine.memberId];
        due = null;
        ctx.toast('ok', ctx.money(answer.priced ? answer.priced.totalCents : answer.totalCents) + ' was charged to ' + answer.methodLabel + '.' + (answer.receiptEmail === 'sent' ? ' The receipt was emailed.' : answer.receiptEmail === 'part_sent' ? ' One parent did not get the receipt email. The CRM tries again tomorrow morning.' : ['no_email', 'bounced', 'not_sent'].indexOf(answer.receiptEmail) >= 0 ? ' The receipt was not emailed. Send it from Payment history.' : ''));
        if (ctx.memberChanged) ctx.memberChanged(mine.memberId);
      } else if (res && res.ok) {
        mine.step = 'done';
        mine.message = 'Card charges are turned off. Nothing was charged.';
      } else if (res && res.status === 409 && answer.error && answer.error.code === 'earlier_charge_unclear' && answer.earlierInvoice) {
        mine.twin = String(answer.earlierInvoice);
        mine.message = answer.error.message;
      } else if (res && res.status >= 400 && res.status < 500) {
        mine.step = 'pick';
        mine.message = messageOf(res, 'Nothing was charged.');
      } else {
        // The server keeps one charge number per plan payment, so this can never charge twice.
        mine.step = 'done';
        mine.message = messageOf(res, 'The connection dropped, so it may or may not have gone through. Reload the page and look at this plan before you try again.');
      }
      ctx.render();
    });
  }

  function close(ctx) {
    var mine = form;
    if (mine.busy) return;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/installment-plans/payments/' + encodeURIComponent(mine.paymentId) + '/close', { method: 'POST', body: { outcome: mine.outcome } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.closed) {
        form = null;
        delete plans[mine.memberId];
        due = null;
        ctx.toast('ok', mine.outcome === 'paid' ? 'Marked as paid. If it was cash or a check, record it above too.' : 'Marked as not owed.');
      } else mine.message = messageOf(res, 'The connection dropped, so this may not be saved. Press the button again.');
      ctx.render();
    });
  }

  function reopen(ctx, id, memberId) {
    ctx.api('/v1/installment-plans/payments/' + encodeURIComponent(id) + '/reopen', { method: 'POST', body: {} }).then(function (res) {
      var ok = res && res.ok && res.body && res.body.reopened;
      if (ok) { delete plans[memberId]; due = null; }
      ctx.toast(ok ? 'ok' : 'bad', ok ? 'This payment is open again.' : messageOf(res, 'The connection dropped, so this may not be saved. Reload the page to check.'));
      ctx.render();
    });
  }

  function openForm(ctx, el, step, outcome) {
    if (form && form.busy) return;
    form = { memberId: el.getAttribute('data-member'), paymentId: el.getAttribute('data-id'), step: step, outcome: outcome, method: '', category: '', quote: null, twin: '', message: '', busy: false };
    ctx.render();
  }

  function build(ctx, save) {
    var mine = draft;
    if (mine.busy) return;
    if (!save) {
      mine.total = typed('plan-new-total', mine.total);
      mine.count = typed('plan-new-count', mine.count);
      mine.cadence = typed('plan-new-cadence', mine.cadence);
      mine.start = typed('plan-new-start', mine.start);
    }
    var totalCents = Math.round(Number(String(mine.total).replace(/[$,\s]/g, '')) * 100);
    mine.message = totalCents > 0 ? '' : 'Enter the total.';
    if (!mine.message) mine.busy = true;
    ctx.render();
    if (mine.message) return;
    var body = { memberId: mine.memberId, totalCents: totalCents, count: Number(mine.count), cadence: mine.cadence, startDate: mine.start || undefined };
    ctx.api('/v1/installment-plans' + (save ? '' : '/preview'), { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      if (!save && res && res.ok && res.body && res.body.schedule) mine.schedule = res.body.schedule;
      else if (save && res && res.ok && res.body && res.body.persisted) {
        draft = null;
        delete plans[mine.memberId];
        ctx.toast('ok', 'Plan saved. Nothing is charged until someone takes a payment.');
      } else {
        mine.schedule = null;
        mine.message = messageOf(res, 'That was not saved. Try again.');
      }
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (!signedIn(ctx)) return false;
    var id = el.getAttribute('data-id');
    if (act === 'plan-take') { openForm(ctx, el, 'pick', ''); return true; }
    if (act === 'plan-paid') { openForm(ctx, el, 'close', 'paid'); return true; }
    if (act === 'plan-not-owed') { openForm(ctx, el, 'close', 'not_owed'); return true; }
    if (act === 'plan-reopen') { reopen(ctx, id, el.getAttribute('data-member')); return true; }
    if (form && act === 'plan-close-send') { close(ctx); return true; }
    if (act === 'plan-reload') { delete plans[id]; ctx.render(); return true; }
    if (act === 'plan-new') { draft = { memberId: id, total: '', count: '3', cadence: 'monthly', start: today(), schedule: null, message: '', busy: false }; ctx.render(); return true; }
    if (form && act === 'plan-take-quote') { take(ctx, true); return true; }
    if (form && act === 'plan-take-send') { take(ctx, false); return true; }
    if (form && act === 'plan-take-close') { if (form.step === 'done') { delete plans[form.memberId]; due = null; } form = null; ctx.render(); return true; }
    if (draft && act === 'plan-new-preview') { build(ctx, false); return true; }
    if (draft && act === 'plan-new-save') { build(ctx, true); return true; }
    if (draft && act === 'plan-new-close') { draft = null; ctx.render(); return true; }
    return false;
  }

  root.CrmPlanDesk = { html: html, dueHtml: dueHtml, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
