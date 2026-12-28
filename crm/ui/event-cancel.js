/* Taking somebody off an event, from its roster.
   Whoever paid nothing comes off at one press. When there is money, a small window asks about it first.
   GET  /v1/events/:id/registrations/:rid/cancel says what was paid and whether this login can refund it here.
   POST /v1/billing/payments/:ref/refund sends the money back, through CrmTransactions.sendRefund.
   POST /v1/events/:id/registrations/:rid/cancel takes them off.
   The money goes first. A refund that is refused then leaves everything as it was, and nobody loses a spot
   while their money is still here. When the second step fails, the window says so and asks only for that step. */
(function (root) {
  'use strict';

  var asking = '';   // the sign-up being looked at, before the window opens
  var S = null;      // { eventId, rid, name, look, step: 'ask' | 'unsure' | 'off' | 'done', key, reason, message, money, later, owed, busy }
  var lost = {};     // request numbers of refunds that got no answer, by sign-up

  function errorOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function path(eventId, rid) { return '/v1/events/' + encodeURIComponent(eventId) + '/registrations/' + encodeURIComponent(rid) + '/cancel'; }
  function day(iso) { return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) : ''; }
  function typedReason() {
    var node = document.getElementById('ec-reason');
    return node && !S.newWords ? node.value : S.reason;
  }

  /** "with Visa ending 1111", "in cash", "by check". */
  function how(label) {
    if (/^cash/i.test(label)) return ' in cash';
    if (/^check/i.test(label)) return ' by check';
    return !label ? '' : label === 'Card' ? ' with a card' : label === 'Bank account' ? ' from a bank account' : ' with ' + label;
  }

  var TO_REFUND = ' To give money back, open Transactions and refund the payment.';

  /** They were on one date of a tournament package, or paid a fee that stays. */
  function tournamentText(body) {
    return !body || !body.tournament ? '' : ' ' + body.tournament.text + (body.tournament.told && !body.told ? ' Someone who handles billing has a task about it.' : '');
  }

  /** What happened to the money when somebody came off, from the CRM's own numbers. */
  function moneyText(ctx, body) {
    // By the rule of the package nothing goes back, so nobody is sent to Transactions.
    if (body.tournament && body.tournament.held) return tournamentText(body);
    return paidText(ctx, body) + tournamentText(body);
  }
  function paidText(ctx, body) {
    if (body.told) {
      return (body.wentBack ? ' Their payment had already gone back.' : body.waiting && !body.keptCents ? ' Their refund is not finished yet.'
        : body.keptCents ? ' ' + ctx.money(body.keptCents) + ' was not refunded.' : ' Their payment was not refunded.') + ' Someone who handles billing has a task about it.' + (body.chargeNote ? ' ' + body.chargeNote : '');
    }
    if (!body.paid) return body.chargeNote ? ' ' + body.chargeNote : '';
    if (body.waitingNote) return ' ' + body.waitingNote;
    if (body.refunded) return ' Their payment was already refunded.' + (body.chargeNote ? ' ' + body.chargeNote : '');
    if (body.wentBack) {
      return body.paymentCents
        ? ' ' + ctx.wentBack(body).join(' and ') + '. There is nothing to refund.'
        : ' Their payment had already gone back, so there is nothing to refund. Someone who handles billing has a task about it.';
    }
    if (!body.leftCents) return ' They paid online, and it was not refunded. Someone who handles billing has a task about it.';
    // What went back on a payment for several people may be somebody else's.
    if (body.keptCents && body.keptCents === body.paidCents) return ' ' + ctx.money(body.paidCents) + ' was paid and has not been refunded.' + TO_REFUND;
    var shared = body.people > 1 ? ' for ' + body.people + ' people' : '';
    var back = [[body.refundedCents, 'refunded'], [body.returnedCents, 'returned by the bank'], [body.disputedCents, 'taken back in a card dispute']]
      .filter(function (row) { return row[0]; });
    return (back.length
      ? back.map(function (row) { return ' ' + ctx.money(row[0]) + ' of the ' + ctx.money(body.paymentCents) + ' payment' + shared + ' was ' + row[1] + '.'; }).join('')
      : ' ' + ctx.money(body.paidCents) + ' was paid and has not been refunded.') + TO_REFUND;
  }

  function look(ctx, eventId, rid) { return ctx.api(path(eventId, rid)); }
  /** Somebody moved them to another event while this page was open. */
  function movedOf(res) { return !!(res && res.status === 409 && errorCode(res) === 'moved'); }
  function errorCode(res) { return (res.body && res.body.error && res.body.error.code) || ''; }

  /** about: { eventId, rid, name } */
  function open(ctx, about) {
    if (asking || (S && S.busy)) return;
    asking = about.rid;
    ctx.render();
    look(ctx, about.eventId, about.rid).then(function (res) {
      asking = '';
      var body = (res && res.body) || {};
      // A server from before this window: take them off the way it always did.
      if (res && res.status === 405) { takeOffNow(ctx, about); return; }
      if (!res || res.offline || !res.status) { ctx.toast('bad', 'The CRM did not answer. Nobody was taken off. Try again.'); return; }
      if (!res.ok) {
        ctx.toast('bad', errorOf(res, 'That did not work. Nobody was taken off. Try again.'));
        if (res.status === 404 || movedOf(res)) ctx.rosterChanged(about.eventId);
        return;
      }
      if (body.enabled === false) { ctx.toast('bad', 'They were not removed. Event sign-ups are turned off in the CRM.'); return; }
      if (!body.ask) { takeOffNow(ctx, about); return; }
      if (!ctx.eventOpen(about.eventId)) { ctx.render(); return; }
      // Somebody looked, so an older try with no answer is not waited for any more. The CRM knows what became of it.
      if (lost[about.rid] && root.CrmVersion) root.CrmVersion.forget(lost[about.rid]);
      delete lost[about.rid];
      S = {
        eventId: about.eventId, rid: about.rid, name: body.name || about.name, look: body, step: 'ask', key: root.CrmTransactions.newKey(),
        reason: 'Not coming to ' + (body.eventName || 'the event'), message: '', money: '', later: false, owed: false, busy: '',
      };
      ctx.render();
    });
  }

  function takeOffNow(ctx, about) {
    asking = about.rid;
    ctx.api(path(about.eventId, about.rid), { method: 'POST', body: {} }).then(function (res) {
      asking = '';
      var body = (res && res.body) || {};
      if (!res || res.offline) ctx.toast('bad', 'The CRM did not answer. Check the roster to see if they were removed.');
      else if (!res.ok) ctx.toast('bad', errorOf(res, 'That was not saved. They are still on the roster. Try again.'));
      else if (!body.persisted) ctx.toast('bad', 'They were not removed. Event sign-ups are turned off in the CRM.');
      else ctx.toast('ok', 'Removed from the roster.' + moneyText(ctx, body));
      ctx.rosterChanged(about.eventId);
    });
  }

  function still(mine) { return mine.name + ' is still on the roster.'; }

  function refund(ctx) {
    var mine = S;
    if (mine.busy || !mine.look.refund || !mine.look.payment) return;
    if (mine.step === 'ask') mine.reason = typedReason().trim();
    if (!mine.reason) { mine.message = 'Enter a reason for the refund.'; ctx.render(); return; }
    mine.busy = 'refund';
    mine.message = '';
    ctx.render();
    root.CrmTransactions.sendRefund(ctx, {
      paymentRef: mine.look.payment.paymentRef, unsure: mine.step === 'unsure',
      // Only this person's part of a payment for several people.
      body: { amountCents: mine.look.refund.amountCents, reason: mine.reason, confirm: true, idempotencyKey: mine.key, registrationId: mine.rid, eventId: mine.eventId },
    }).then(function (out) {
      mine.busy = '';
      delete lost[mine.rid];
      if (out.state === 'done') { mine.money = out.message; takeOff(ctx, mine); return; }
      if (out.state === 'refused' || out.state === 'changed') { refused(ctx, mine, out); return; }
      mine.step = out.state === 'unsure' ? 'unsure' : 'off';
      if (out.state === 'unsure') lost[mine.rid] = mine.key;
      mine.message = out.message + ' ' + still(mine);
      ctx.render();
    });
  }

  /** A clear no: nothing moved. What can be chosen now is read again, because somebody else may have refunded it. */
  function refused(ctx, mine, out) {
    var people = mine.look.payment.people;
    mine.step = 'ask';
    mine.key = root.CrmTransactions.newKey();
    mine.owed = true;
    if (out.code === 'not_settled' && people > 1) {
      mine.later = true;
      mine.message = 'This payment is still going through, so one person’s part cannot go back yet. It usually can tomorrow. Nothing was refunded, and ' + still(mine) +
        ' If everybody on this payment is leaving, refund all of it today in Billing, under Transactions.';
    } else {
      if (out.code === 'not_settled') mine.later = true;
      mine.message = (out.message || 'Nothing was refunded.') + (out.code === 'moved' ? '' : ' ' + still(mine));
    }
    if (out.code === 'moved') mine.owed = false;
    mine.busy = 'look';
    ctx.render();
    look(ctx, mine.eventId, mine.rid).then(function (res) {
      // The question is asked again about the event they are on now.
      return movedOf(res) && moveTo(ctx, mine, res) ? look(ctx, mine.eventId, mine.rid) : res;
    }).then(function (res) {
      mine.busy = '';
      if (res && res.ok && res.body) {
        mine.look = res.body;
        // Another refund on this payment is a few seconds ahead. The window says so, and nothing has to be looked up.
        if (res.body.sending) { mine.message = ''; mine.owed = false; mine.later = false; }
      }
      else if (movedOf(res)) { mine.step = 'off'; mine.away = true; mine.message = out.message; }
      else if (res && res.status === 404) { mine.step = 'done'; mine.money = out.message; mine.message = ''; mine.gone = true; ctx.rosterChanged(mine.eventId); }
      ctx.render();
      mine.newWords = false;
    });
  }

  /** What was on its way a moment ago may be there now. Only reads. */
  function lookAgain(ctx) {
    var mine = S;
    if (mine.busy) return;
    mine.busy = 'look';
    mine.message = '';
    mine.later = false;
    ctx.render();
    look(ctx, mine.eventId, mine.rid).then(function (res) {
      return movedOf(res) && moveTo(ctx, mine, res) ? look(ctx, mine.eventId, mine.rid) : res;
    }).then(function (res) {
      mine.busy = '';
      if (res && res.ok && res.body) mine.look = res.body;
      else if (movedOf(res)) { mine.step = 'off'; mine.away = true; mine.message = errorOf(res, '') + ' Ask that school to take them off.'; }
      else if (res && res.status === 404) { mine.step = 'done'; mine.money = errorOf(res, 'They are not on this roster any more.'); mine.gone = true; ctx.rosterChanged(mine.eventId); }
      else mine.message = errorOf(res, 'The CRM did not answer. Try again.');
      ctx.render();
      mine.newWords = false;
    });
  }

  /** The window goes along to the event they are on now. False when this login may not open that one. */
  function moveTo(ctx, mine, res) {
    var to = res.body.movedTo;
    ctx.rosterChanged(mine.eventId);
    if (!to) return false;
    if (mine.reason === 'Not coming to ' + mine.look.eventName) {
      mine.reason = 'Not coming to ' + to.eventName;
      // The box on the page still has the old words until the window is drawn again.
      mine.newWords = true;
    }
    mine.eventId = to.eventId;
    mine.look.eventName = mine.now = to.eventName;
    return true;
  }

  function takeOff(ctx, mine) {
    if (mine.busy) return;
    mine.busy = 'off';
    if (!mine.money) mine.message = '';
    ctx.render();
    var owed = mine.owed && !mine.money && !!mine.look.payment && mine.look.payment.leftCents > 0;
    ctx.api(path(mine.eventId, mine.rid), { method: 'POST', body: owed ? { refundOwed: true } : {} }).then(function (res) {
      var body = (res && res.body) || {};
      // Not on it at all, so there is nothing left to take off.
      if (res && res.status === 404) return finish(null, errorOf(res, 'They are not on this roster any more.'));
      if (movedOf(res)) {
        if (!moveTo(ctx, mine, res)) mine.away = true;
        mine.step = 'off';
        return fail(errorOf(res, 'They were moved to another event.') + (mine.away ? ' Ask that school to take them off.' : ''));
      }
      if (!res || res.offline || !res.status || res.status >= 500) return fail('The CRM did not answer, so ' + mine.name + ' may still be on the roster. Press the button again to be sure.');
      if (!res.ok) return fail(errorOf(res, 'That was not saved.') + ' ' + still(mine));
      if (!body.persisted) return fail('Event sign-ups are turned off in the CRM. ' + still(mine));
      return finish(body);
    });

    function fail(text) {
      mine.busy = '';
      // The money is done, so the only thing left to press is taking them off.
      if (mine.money) mine.step = 'off';
      mine.message = text;
      ctx.render();
    }
    function finish(body, said) {
      mine.busy = '';
      mine.message = '';
      if (root.CrmPaymentChecks) root.CrmPaymentChecks.readAgain();
      if (mine.money) { mine.step = 'done'; mine.money += tournamentText(body); }
      else if (S === mine) { S = null; ctx.toast('ok', said || 'Removed from the roster.' + moneyText(ctx, body)); }
      ctx.rosterChanged(mine.eventId);
      ctx.render();
    }
  }

  function paidHtml(ctx) {
    var esc = ctx.esc;
    var paid = S.look.payment;
    if (!paid) return '';
    var html = '<p><strong>' + esc(S.name + ' paid ' + ctx.money(paid.amountCents)) + '</strong>' + esc(how(paid.methodLabel) + (paid.paidOn ? ' on ' + day(paid.paidOn) : '')) + '.</p>';
    if (paid.people > 1) html += '<p class="meta">It is their part of a ' + esc(ctx.money(paid.paymentCents)) + ' payment for ' + paid.people + ' people. Everybody else stays signed up and paid.</p>';
    var back = [['refundedCents', 'refunded'], ['returnedCents', 'returned by the bank'], ['disputedCents', 'taken back in a card dispute']].filter(function (row) { return paid[row[0]]; });
    if (back.length) html += '<p class="meta">' + back.map(function (row) { return (paid[row[0]] >= paid.amountCents ? 'All of it' : esc(ctx.money(paid[row[0]])) + ' of it') + ' was already ' + row[1] + '.'; }).join(' ') + '</p>';
    return html;
  }

  function askHtml(ctx) {
    var esc = ctx.esc;
    var paid = S.look.payment;
    var give = S.later ? null : S.look.refund;
    var wait = !give && S.look.sending;
    var off = S.busy ? ' disabled' : '';
    var html = paidHtml(ctx);
    if (S.message) html += '<p class="note" role="alert">' + esc(S.message) + '</p>';
    if (give) {
      html += '<label>Reason for the refund<input id="ec-reason" maxlength="200" autocomplete="off" value="' + esc(typedReason()) + '"' + off + '></label>' +
        // A tournament fee that stays. The amount on the button is already without it.
        (S.look.feeStays ? '<p class="meta">' + esc(S.look.feeStays + ' It stays at the school and is not in this refund.') + '</p>' : '') +
        '<p class="meta">' + (paid.byHand ? 'Hand over the money yourself. The refund only writes it down.'
          : esc('The refund goes back' + how(paid.methodLabel).replace(/^ (with|from) /, ' to ') + ' and can take a few days.')) + '</p>';
    } else if (!S.message && (S.look.why || !S.look.ask)) html += '<p>' + esc(S.look.why || 'Nothing was paid for this spot.') + '</p>';
    return html + '<div class="ec-acts">' +
      (give ? '<button type="button" class="big primary" data-act="ec-refund"' + off + '>' + (S.busy === 'refund' ? 'Refunding…' : 'Take off and refund ' + esc(ctx.money(give.amountCents))) + '</button>' : '') +
      (wait ? '<button type="button" class="big primary" data-act="ec-look"' + off + '>' + (S.busy === 'look' ? 'Looking…' : 'Look again') + '</button>' : '') +
      '<button type="button" class="big' + (give || wait ? '' : ' primary') + '" data-act="ec-off"' + off + '>' + (S.busy === 'off' ? 'Taking off…'
        : S.owed && paid && paid.leftCents ? 'Take off, refund later' : give ? 'Take off, keep the payment' : 'Take off the roster') + '</button>' +
      '<button type="button" class="ghost" data-act="ec-close"' + off + '>Keep on the roster</button></div>' +
      (S.owed && paid && paid.leftCents ? '<p class="meta">“Refund later” puts a note on Payments to fix, so the money is not forgotten.</p>'
        : give ? '<p class="meta">For a different amount, keep the payment, then refund it in Billing, under Transactions.</p>' : '');
  }

  function dialog(ctx) {
    if (!S) return '';
    var esc = ctx.esc;
    var off = S.busy ? ' disabled' : '';
    var title = S.step === 'done' ? (S.gone ? 'Not on the roster' : 'Taken off') : 'Take ' + S.name + ' off?';
    var close = '<button type="button" class="ghost" data-act="ec-close"' + off + '>Close</button>';
    var alert = S.message ? '<p class="note" role="alert">' + esc(S.message) + '</p>' : '';
    var body;
    if (S.step === 'ask') body = askHtml(ctx);
    else if (S.step === 'unsure') {
      body = paidHtml(ctx) + alert + '<div class="ec-acts"><button type="button" class="big primary" data-act="ec-refund"' + off + '>' + (S.busy ? 'Checking…' : 'Check the refund') + '</button>' + close + '</div>';
    } else if (S.step === 'off') {
      body = (S.money ? '<p role="status">' + esc(S.money) + '</p>' : '') + alert +
        '<div class="ec-acts">' + (S.away ? '' : '<button type="button" class="big primary" data-act="ec-off"' + off + '>' + (S.busy ? 'Taking off…' : S.now ? 'Take off ' + esc(S.now) : 'Take off the roster') + '</button>') + close + '</div>';
    } else {
      body = '<p role="status"><strong>' + esc(S.name + ' is off the roster.') + '</strong></p><p>' + esc(S.money) + '</p><div class="ec-acts">' + close.replace('ghost', 'big primary') + '</div>';
    }
    return '<div class="sheet ec-sheet"><button type="button" class="sheet-back" data-act="ec-close" aria-label="Close"' + off + '></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><h2>' + esc(title) + '</h2><p class="lede">' + esc(S.look.eventName) + '</p>' + body + '</div></div>';
  }

  function handle(act, el, ctx) {
    if (!S || act.indexOf('ec-') !== 0) return false;
    if (act === 'ec-refund') refund(ctx);
    else if (act === 'ec-off') takeOff(ctx, S);
    else if (act === 'ec-look') lookAgain(ctx);
    else if (act === 'ec-close') { if (!S.busy) { S = null; ctx.render(); } }
    else return false;
    return true;
  }

  root.CrmEventCancel = {
    open: open, dialog: dialog, handle: handle,
    /** The sign-up whose Cancel button was pressed and whose answer is on the way. One at a time. */
    asking: function () { return asking; },
    /** Another person signed in. */
    reset: function () { S = null; asking = ''; },
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
