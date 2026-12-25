/* The next tuition payment on a live profile, and changing its price. The price is the one
   the morning billing run charges, so a change is confirmed, needs a reason, and is only
   called saved when POST /v1/admin/billing/schedules/:id/price says so. */
(function (root) {
  var STOPPED = { cancelled: 'This membership is cancelled, so it is not billed.', hold: 'On hold, so it is not billed until the hold ends.' };
  var edit = null; // { memberId, confirm, cents, reason, message, busy }

  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? node.value : saved;
  }
  function centsOf(text) {
    var cleaned = String(text == null ? '' : text).replace(/[$,\s]/g, '');
    return /^\d+(\.\d{1,2})?$/.test(cleaned) ? Math.round(Number(cleaned) * 100) : null;
  }
  function day(iso) {
    return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }

  function onceText(ctx, once, dueOn) {
    if (!once) return '';
    if (once.skip) return 'Staff skipped the ' + day(dueOn) + ' payment.';
    return 'The next payment only: ' + [once.amountCents == null ? '' : ctx.money(once.amountCents), once.dueOn ? 'on ' + day(once.dueOn) : ''].filter(Boolean).join(' ') + '.';
  }

  var NO_BILL = {
    two_schedules: 'This member has two billing schedules. Neither is charged here until an owner stops one under Billing, Billing run.',
    unavailable: 'The next payment did not load. Close this profile and open it again.',
  };

  /** A one-time skip or amount wins over the new price for that one payment. */
  function onceFirst(once) { return !!once && (once.skip || once.amountCents != null); }

  function html(ctx, who, desk) {
    var esc = ctx.esc;
    var head = '<h2>Upcoming payment</h2><div class="card">';
    if (!desk) return head + '<p class="quiet">Loading.</p></div>';
    if (desk.canSeeMoney === false) return '';
    var next = desk.upcoming;
    if (next && NO_BILL[next.noBill]) return head + '<p class="note">' + NO_BILL[next.noBill] + '</p></div>';
    if (!next || !next.scheduleId) return head + '<p class="quiet">No automatic payment is set up' + (next && next.amountCents ? '. The plan costs ' + esc(ctx.money(next.amountCents)) : '') + '.</p></div>';
    var mine = edit && edit.memberId === who.id && next.canChangePrice ? edit : null;
    var off = mine && mine.busy ? ' disabled' : '';
    var alert = mine && mine.message ? '<p class="note" role="alert">' + esc(mine.message) + '</p>' : '';
    if (mine && mine.confirm) {
      return head + '<p><strong>Change ' + esc(ctx.money(next.amountCents)) + ' to ' + esc(ctx.money(mine.cents)) + (!next.nextBillOn ? '' : (onceFirst(next.onlyNext) ? ' after the ' : ' from the ') + esc(day(next.nextBillOn)) + (onceFirst(next.onlyNext) ? ' payment' : ' payment on')) + '?</strong></p>' +
        (next.onlyNext ? '<p class="note">' + esc(onceText(ctx, next.onlyNext, next.nextBillOn)) + (onceFirst(next.onlyNext) ? ' The new price starts with the payment after it.' : '') + '</p>' : '') +
        '<p class="meta">' + esc(mine.reason) + '</p><p class="meta">Every payment after that uses the new price' + (onceFirst(next.onlyNext) ? '.' : ' too.') + ' A card fee is added if the school passes it on. Nothing is charged now.</p>' + gymdesk(next) + alert +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="up-save"' + off + '>' + (mine.busy ? 'Saving…' : 'Change the price') + '</button><button type="button" class="big" data-act="up-edit" data-id="' + esc(who.id) + '"' + off + '>Back</button></div></div>';
    }
    if (mine) {
      return head + '<label>New price, in dollars<input id="up-amount" inputmode="decimal" autocomplete="off" value="' + esc(typed('up-amount', (mine.cents / 100).toFixed(2))) + '"></label>' +
        '<label>Why?<input id="up-reason" maxlength="300" autocomplete="off" value="' + esc(typed('up-reason', mine.reason)) + '"></label>' + alert +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="up-next">Next</button><button type="button" class="big" data-act="up-cancel">Cancel</button></div></div>';
    }
    return head + '<div class="split"><div><div class="meta">' + esc([next.planName, next.nextBillOn ? 'due ' + day(next.nextBillOn) : ''].filter(Boolean).join(' · ')) + '</div><strong>' + esc(ctx.money(next.amountCents)) + '</strong></div>' +
      (next.canChangePrice ? '<button type="button" class="ghost" data-act="up-edit" data-id="' + esc(who.id) + '">Change price</button>' : '') + '</div>' +
      (STOPPED[next.membershipStatus] ? '<p class="note">' + STOPPED[next.membershipStatus] + '</p>' : '') +
      (next.onlyNext ? '<p class="meta">' + esc(onceText(ctx, next.onlyNext, next.nextBillOn)) + '</p>' : '') +
      (next.gymdeskCollects ? '<p class="meta">GymDesk collects this payment for now.</p>'
        : next.paidAtDesk ? '<p class="meta">This payment is already recorded as paid.</p>'
        : next.deskCollects && !STOPPED[next.membershipStatus] ? '<p class="note">Nobody collects this by itself yet. Take it at the desk.</p>' : '') + '</div>';
  }

  function gymdesk(next) {
    return next.gymdeskCollects ? '<p class="note">GymDesk still collects the next payment. Change the price in GymDesk too, or the family pays the old one.</p>' : '';
  }

  function save(ctx, next) {
    var mine = edit;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/admin/billing/schedules/' + encodeURIComponent(next.scheduleId) + '/price', {
      method: 'POST', body: { amountCents: mine.cents, expectedCents: next.amountCents, reason: mine.reason, confirm: true },
    }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body) {
        if (edit === mine) edit = null;
        next.amountCents = res.body.amountCents;
        next.nextBillOn = res.body.nextBillOn;
        ctx.toast('ok', 'The new price is saved. Nothing was charged.');
        ctx.memberChanged(mine.memberId);
        return;
      }
      mine.message = (res && res.body && res.body.error && res.body.error.message) || 'No answer came back. Open the profile again to see which price is saved.';
      if (!res || !res.status || res.status === 409 || res.status >= 500) ctx.memberChanged(mine.memberId);
      ctx.render();
    });
  }

  /** `desk` is the profile that is open now. */
  function handle(act, el, ctx, desk) {
    if (act.slice(0, 3) !== 'up-') return false;
    var next = desk && desk.upcoming;
    if ((edit && edit.busy) || !next || !next.canChangePrice) return true;
    if (act === 'up-edit') {
      var id = el.getAttribute('data-id');
      var again = edit && edit.memberId === id ? edit : null;
      edit = { memberId: id, confirm: false, cents: again ? again.cents : next.amountCents, reason: again ? again.reason : '', message: '', busy: false };
    } else if (act === 'up-cancel') edit = null;
    else if (act === 'up-next' && edit) {
      var cents = centsOf(typed('up-amount', ''));
      edit.reason = String(typed('up-reason', '')).trim();
      edit.message = !cents ? 'Enter the price in dollars and cents.' : cents === next.amountCents ? 'That is already the price.' : !edit.reason ? 'Say why the price changes.' : '';
      if (cents) edit.cents = cents;
      edit.confirm = !edit.message;
    } else if (act === 'up-save' && edit && edit.confirm) { save(ctx, next); return true; }
    ctx.render();
    return true;
  }

  root.CrmUpcomingPayment = { html: html, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
