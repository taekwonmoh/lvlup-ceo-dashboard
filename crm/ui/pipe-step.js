/* One step of the pipeline on the live desk: ask for the date or the reason first, then tell
 * the server, then say what it answered. A single tap never cancels or converts anyone. */
(function (root) {
  var HOLD = [['travel', 'Travel'], ['injury', 'Injury'], ['schedule', 'Schedule'], ['financial', 'Cost'], ['other', 'Other']];
  var STEPS = {
    'book-trial': { ask: 'Book a trial', go: 'Book trial', done: 'Trial booked.' },
    hold: { ask: 'Put this student on hold', go: 'Put on hold', done: 'On hold.' },
    resume: { ask: 'End the hold today', go: 'End hold', done: 'Off hold.' },
    cancel: { ask: 'Cancel this student', go: 'Cancel student', done: 'Canceled. This CRM will not bill them again.' },
    keep: { ask: 'Take the last day off, so they stay a member?', go: 'Keep the membership', done: 'They are staying. The last day was taken off.' },
    reactivate: { ask: 'Bring this student back', go: 'Bring back', done: 'Active again.' },
  };

  function longDay(iso) { return new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); }

  /** What the server answered, in words. A date is said only when it sent one. */
  function doneText(tx, body) {
    if (tx === 'cancel' && body.scheduled === true) {
      return (body.note || ('You can cancel anytime. Your membership stays active through ' + longDay(body.lastDay || body.canceledOn) + '. If you rejoin later, you\'ll join at the current rate.'));
    }
    if (tx === 'cancel' && body.note) return body.note + (body.gymdeskCharges ? ' GymDesk still does, so cancel them there too.' : '');
    if (tx === 'cancel' && body.sharedMembershipIds && body.sharedMembershipIds.length) return 'Canceled. A brother or sister is still on the same membership, so it goes on at the same price.';
    if (tx === 'keep') return STEPS[tx].done + (body.nextBillOn && body.status !== 'hold' ? ' Next payment ' + longDay(body.nextBillOn) + '.' : '');
    if (tx === 'hold') {
      return STEPS[tx].done + (body.nextBillOn ? ' Next payment ' + longDay(body.nextBillOn) + '.' : '') +
        (body.gymdeskCharges ? ' Put them on hold in GymDesk too, or it will still charge them.' : '');
    }
    if (tx === 'resume' || tx === 'reactivate') return STEPS[tx].done + (body.nextBillOn ? ' Next payment ' + longDay(body.nextBillOn) + '.' : ' No payment is scheduled for them.') +
      (tx === 'resume' && body.gymdeskCharges ? ' End the hold in GymDesk too, or it may not charge them.' : '');
    return STEPS[tx].done + (tx === 'cancel' && body.gymdeskCharges ? ' GymDesk still does, so cancel them there too.' : '');
  }

  function open(ui, tx, id, today) {
    if (!STEPS[tx] || !id) return;
    ui.pipeStep = { tx: tx, id: id, date: tx === 'cancel' || tx === 'book-trial' ? today : '', reason: '', busy: false, error: '' };
  }

  function dateField(esc, label, st, min) {
    return '<label>' + label + '<input id="ps-date" data-ps="date" type="date"' + (min ? ' min="' + esc(min) + '"' : '') + ' value="' + esc(st.date) + '"></label>';
  }

  function html(esc, ui, id, today) {
    var st = ui.pipeStep;
    if (!st || st.id !== id) return '';
    var step = STEPS[st.tx];
    var fields = '';
    if (st.tx === 'book-trial') fields = dateField(esc, 'Trial date', st, today);
    if (st.tx === 'hold') {
      fields = '<label>Reason<select id="ps-reason" data-ps="reason"><option value="">Choose one</option>' + HOLD.map(function (row) {
        return '<option value="' + row[0] + '"' + (st.reason === row[0] ? ' selected' : '') + '>' + row[1] + '</option>';
      }).join('') + '</select></label>' + dateField(esc, 'Back on (leave blank if unknown)', st, today);
    }
    if (st.tx === 'cancel') {
      var last = st.date || today;
      var pretty = longDay(last);
      fields = '<p class="meta">You can cancel anytime. Your membership stays active through ' + esc(pretty) + '. If you rejoin later, you\'ll join at the current rate.</p>' +
        dateField(esc, 'Last day', st, '') + '<label>Reason<input id="ps-reason" data-ps="reason" maxlength="500" autocomplete="off" value="' + esc(st.reason) + '"></label>';
    }
    return '<div class="card pipe-step"><strong>' + step.ask + '</strong>' + fields +
      (st.error ? '<p class="info-error" role="alert">' + esc(st.error) + '</p>' : '') +
      '<div class="pipe-actions"><button type="button" class="big primary" data-act="ps-go"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : step.go) + '</button>' +
      '<button type="button" class="big" data-act="ps-close">' + (st.tx === 'keep' ? 'Back' : 'Never mind') + '</button></div></div>';
  }

  function onInput(target, ui) {
    var key = target && target.getAttribute ? target.getAttribute('data-ps') : '';
    if (!key || !ui.pipeStep) return false;
    ui.pipeStep[key] = target.value;
    return true;
  }

  function problem(st) {
    if (st.tx === 'book-trial' && !st.date) return 'Pick the trial date.';
    if (st.tx === 'hold' && !st.reason) return 'Choose a reason.';
    if (st.tx === 'cancel' && !st.date) return 'Pick the last day.';
    if (st.tx === 'cancel' && !st.reason.trim()) return 'Write why they are leaving.';
    return '';
  }

  function bodyFor(st) {
    var body = st.tx === 'book-trial' ? { leadId: st.id } : { memberId: st.id };
    if (st.tx === 'book-trial') body.trialOn = st.date;
    if (st.tx === 'hold') { body.reason = st.reason; if (st.date) body.resumeOn = st.date; }
    if (st.tx === 'cancel') { body.reason = st.reason.trim(); body.canceledOn = st.date; }
    return body;
  }

  /** ctx: { ui, api, render, toast, reload }. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('ps-') !== 0) return false;
    var ui = ctx.ui;
    var st = ui.pipeStep;
    ui.holdScroll = true;
    if (act === 'ps-close') { ui.pipeStep = null; ctx.render(); return true; }
    if (act !== 'ps-go' || !st || st.busy) return true;
    ['date', 'reason'].forEach(function (key) {
      var node = root.document.getElementById('ps-' + key);
      if (node) st[key] = node.value;
    });
    st.error = problem(st);
    if (st.error) { ctx.render(); return true; }
    st.busy = true;
    ctx.render();
    ctx.api('/v1/members/pipeline/' + st.tx, { method: 'POST', body: bodyFor(st) }).then(function (res) {
      st.busy = false;
      ui.holdScroll = true;
      if (!res.ok) {
        var error = (res.body && res.body.error) || {};
        st.error = res.offline ? 'The CRM did not answer. Check this student before you try again.'
          : res.status === 503 ? 'Changing stages is turned off, so nothing was saved. Ask an administrator.'
          : (error.message || 'That did not save.');
        ctx.render();
        return;
      }
      if (ui.pipeStep === st) ui.pipeStep = null;
      if (st.tx === 'resume' && !(res.body && res.body.membershipActive === true)) ctx.toast('bad', 'The hold ended, but this student has no active membership. Set one up before they train.');
      else ctx.toast('ok', doneText(st.tx, res.body || {}));
      ctx.reload(st.id);
    });
    return true;
  }

  root.CrmPipeStep = { open: open, html: html, onInput: onInput, handle: handle };
})(typeof window !== 'undefined' ? window : globalThis);
