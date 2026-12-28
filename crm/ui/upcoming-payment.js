/* The next tuition payment on a live profile, changing its price, and credits.
   The price is the one the morning billing run charges, so a change is confirmed, needs a
   reason, and is only called saved when POST /v1/admin/billing/schedules/:id/price says so.
   A credit never changes the price. GET and POST /v1/tuition-credits say what each payment
   comes to with it, and those amounts are shown before anything is added. */
(function (root) {
  var STOPPED = { cancelled: 'This membership is cancelled, so it is not billed.', hold: 'On hold, so it is not billed until the hold ends.' };
  var edit = null; // { memberId, confirm, cents, reason, keepLater, message, busy }

  var credits = {}; // by member: { state: 'loading' | 'ready' | 'hidden' | 'error', body, message }
  var add = null; // { memberId, cents, choice, reason, effect, key, message, busy }
  var cancel = null; // { memberId, id, reason, message, busy }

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

  function laterText(ctx, next) { return next.later ? 'The price changes to ' + ctx.money(next.later.cents) + ' on ' + day(next.later.on) + '.' : ''; }

  var NO_BILL = {
    two_schedules: 'This member has two billing schedules. Neither is charged here until an owner stops one under Billing, Billing run.',
    plan_replaced: 'GymDesk changed this student’s plan, so there are two here. Neither is charged until an owner picks the right one under Billing, Billing run.',
    unavailable: 'The next payment did not load. Close this profile and open it again.',
  };

  /** A one-time skip or amount wins over the new price for that one payment. */
  function onceFirst(once) { return !!once && (once.skip || once.amountCents != null); }

  function html(ctx, who, desk) { return payment(ctx, who, desk) + (desk ? creditsHtml(ctx, who, desk) : ''); }

  function payment(ctx, who, desk) {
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
        '<p class="meta">' + esc(mine.reason) + '</p><p class="meta">' + (next.later && mine.keepLater ? 'Payments use the new price until ' + esc(day(next.later.on)) + ', then ' + esc(ctx.money(next.later.cents)) + ' as already planned.'
          : 'Every payment after that uses the new price' + (onceFirst(next.onlyNext) ? '.' : ' too.') + (next.later ? ' The change to ' + esc(ctx.money(next.later.cents)) + ' on ' + esc(day(next.later.on)) + ' is canceled.' : '')) + ' A card fee is added if the school passes it on. Nothing is charged now.</p>' + gymdesk(next) + alert +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="up-save"' + off + '>' + (mine.busy ? 'Saving…' : 'Change the price') + '</button><button type="button" class="big" data-act="up-edit" data-id="' + esc(who.id) + '"' + off + '>Back</button></div></div>';
    }
    if (mine) {
      return head + '<label>New price, in dollars<input id="up-amount" inputmode="decimal" autocomplete="off" value="' + esc(typed('up-amount', (mine.cents / 100).toFixed(2))) + '"></label>' +
        '<label>Why?<input id="up-reason" maxlength="300" autocomplete="off" value="' + esc(typed('up-reason', mine.reason)) + '"></label>' +
        (next.later ? '<label>' + esc(laterText(ctx, next)) + ' What about that change?<select id="up-later"><option value="keep"' + (typed('up-later', mine.keepLater ? 'keep' : 'drop') === 'keep' ? ' selected' : '') + '>Keep it. The price typed here is only until then.</option>' +
          '<option value="drop"' + (typed('up-later', mine.keepLater ? 'keep' : 'drop') === 'drop' ? ' selected' : '') + '>Cancel it. The price typed here stays.</option></select></label>' : '') + alert +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="up-next">Next</button><button type="button" class="big" data-act="up-cancel">Cancel</button></div></div>';
    }
    var due = nextPayment(who, next);
    var split = root.CrmSplitPay && root.CrmSplitPay.onBill ? root.CrmSplitPay.onBill(who.id, next.nextBillOn) : null;
    return head + '<div class="split"><div><div class="meta">' + esc([next.planName, next.nextBillOn ? 'due ' + day(next.nextBillOn) : ''].filter(Boolean).join(' · ')) + '</div><strong>' + (split && split.waiting ? 'Not billed until you choose who pays' : esc(ctx.money(next.amountCents))) + '</strong>' +
      (split && split.names ? '<div class="meta">' + esc('split between ' + split.names.join(' and ')) + '</div>' : '') + '</div>' +
      (next.canChangePrice ? '<button type="button" class="ghost" data-act="up-edit" data-id="' + esc(who.id) + '">Change price</button>' : '') + '</div>' +
      (due && due.creditCents && due.chargedHere !== false && !next.deskCollects && !next.gymdeskCollects && !(split && split.waiting) ? sums(ctx, due, freeLabel(who, due)) : '') +
      (STOPPED[next.membershipStatus] ? '<p class="note">' + STOPPED[next.membershipStatus] + '</p>' : '') +
      (next.onlyNext ? '<p class="meta">' + esc(onceText(ctx, next.onlyNext, next.nextBillOn)) + '</p>' : '') +
      (next.later ? '<p class="meta">' + esc(laterText(ctx, next)) + '</p>' : '') +
      (next.gymdeskCollects ? gymdeskTakes(ctx, who)
        : next.paidAtDesk ? '<p class="meta">This payment is already recorded as paid.</p>' + (STOPPED[next.membershipStatus] ? '' : next.deskAhead ? aheadHtml(ctx, who, next.deskAhead) : next.deskOpen ? stuckHtml(ctx, next.deskOpen) : '')
        : (next.deskCollects || next.deskBill) && !STOPPED[next.membershipStatus] ? deskHtml(ctx, who, next, due) : '') + '</div>';
  }

  function sumsOf(ctx, rows) { return rows.map(function (row) { return ctx.money(row.cents) + ' on ' + day(row.on); }).join(' and '); }
  /** A payment that may be for this month. Whoever takes another one has asked about it first. */
  function lookText(ctx, bill) {
    return bill && bill.look && bill.look.length ? '<p class="note" role="alert">Look first: ' + ctx.esc(sumsOf(ctx, bill.look)) + ' was already paid and may be for this payment. Take another one only if that was for something else. An owner can say what it was for under Billing, Billing run.</p>' : '';
  }
  function takeButton(ctx, who, bill, text) {
    return ctx.mayTake ? '<div class="profile-actions"><button type="button" class="big' + (bill.look && bill.look.length ? '' : ' primary') + '" data-act="take-bill" data-id="' + ctx.esc(who.id) + '">' + ctx.esc(text) + '</button></div>' : '';
  }

  /** The oldest payment only the desk can take. */
  function deskHtml(ctx, who, next, due) {
    var esc = ctx.esc;
    var open = next.deskOpen;
    var older = !!open && open.dueOn !== next.nextBillOn;
    var may = next.deskBill && ctx.mayTake;
    return (!older && next.lastPaidOn ? '<p class="meta">The ' + esc(day(next.lastPaidOn)) + ' payment is paid.</p>' : '') +
      '<p class="note">' + (older ? 'The ' + esc(day(open.dueOn)) + ' payment is still owed' + (next.deskBill ? ': ' + esc(ctx.money(next.deskBill.amountCents)) : '') + '. ' : 'Nobody collects this by itself yet. ') +
      (open && open.paidCents ? esc(ctx.money(open.paidCents)) + ' of it is paid' + (next.deskBill ? ', and ' + esc(ctx.money(next.deskBill.amountCents)) + ' is left' : '') + '. ' : '') +
      (open && open.why ? esc(open.why) : may ? 'Take it here.' : 'Take it at the desk.') +
      (due && due.creditCents ? ' The credit is not used on a payment taken at the desk. It waits for the first payment charged here.' : '') + '</p>' + lookText(ctx, open) +
      (may ? takeButton(ctx, who, open || {}, open && open.look && open.look.length ? 'It was for something else. Take this payment' : open && open.paidCents ? 'Take the rest' : 'Take this payment') : '');
  }

  /** This payment is in, and the family wants to pay the one after it now too. */
  function aheadHtml(ctx, who, bill) {
    return '<p class="meta">The next one is ' + ctx.esc(ctx.money(bill.amountCents)) + ', due ' + ctx.esc(day(bill.dueOn)) + '.</p>' + lookText(ctx, bill) + takeButton(ctx, who, bill, 'Take the ' + day(bill.dueOn) + ' payment now');
  }

  /** A later payment was taken here too, and something has to be answered before the desk takes any more. */
  function stuckHtml(ctx, open) {
    return '<p class="note">The ' + ctx.esc(day(open.dueOn)) + ' payment cannot be taken here now. ' + ctx.esc(open.why || '') + '</p>';
  }

  function gymdesk(next) {
    return next.gymdeskCollects ? '<p class="note">GymDesk still collects the next payment. Change the price in GymDesk too, or the family pays the old one.</p>' : '';
  }

  /** A credit here does not reach GymDesk. Lowering it there too would give the family the credit twice. */
  function gymdeskTakes(ctx, who) {
    var got = credits[who.id];
    var left = got && got.body ? got.body.leftCents : 0;
    return !left ? '<p class="meta">GymDesk collects this payment for now.</p>'
      : '<p class="note">GymDesk collects this payment for now and takes the full price. The ' + ctx.esc(ctx.money(left)) + ' credit waits for the first payment charged here. To give it sooner, lower the payment in GymDesk and cancel the credit here.</p>';
  }

  // ---- Credits ----------------------------------------------------------------

  /** The next payment on this profile's plan, with any credit on it. */
  function nextPayment(who, next) {
    var got = credits[who.id];
    if (!got || !got.body || !next) return null;
    return got.body.payments.filter(function (row) { return row.scheduleId === next.scheduleId && !row.waiting; })[0] || null;
  }

  function line(ctx, label, amount, strong) {
    var tag = strong ? 'strong' : 'span';
    return '<div class="split up-sum"><' + tag + '>' + ctx.esc(label) + '</' + tag + '><' + tag + ' class="tabular">' + ctx.esc(amount) + '</' + tag + '></div>';
  }

  /** "Referral: free payment" when that is what covers this bill. */
  function freeLabel(who, due) {
    var rows = credits[who.id].body.credits.filter(function (row) { return row.kind === 'referral_reward' && row.owner === 'payment' && row.dueOn === due.dueOn && row.note === KIND.referral_reward; });
    return rows.length && rows.reduce(function (sum, row) { return sum + row.remainingCents; }, 0) >= due.creditCents ? KIND.referral_reward : '';
  }

  /** Normal price, the credit, and what will be charged. */
  function sums(ctx, row, label) {
    return '<div class="up-sums">' + line(ctx, 'Normal price', ctx.money(row.priceCents)) +
      (row.oncePriceCents == null ? '' : line(ctx, 'Price this time', ctx.money(row.oncePriceCents))) +
      line(ctx, label || 'Credit', '−' + ctx.money(row.creditCents)) +
      (row.feeCents ? line(ctx, 'Card fee', ctx.money(row.feeCents)) : '') +
      line(ctx, row.totalCents ? 'Will be charged' : 'Nothing will be charged', ctx.money(row.totalCents), true) + '</div>';
  }

  function schoolName(ctx, id) { var school = ctx.school ? ctx.school(id) : null; return (school && school.name) || id; }

  function choiceText(ctx, body, row) {
    var many = body.choices.some(function (other) { return other.locationId !== row.locationId; });
    var at = many ? ' at ' + schoolName(ctx, row.locationId) : '';
    if (row.appliesTo === 'student') return body.firstName + '’s next payments' + at + ', until it is used up';
    if (row.appliesTo === 'family') return 'Any payment for ' + row.names.join(', ') + at + ', until it is used up';
    var pay = body.payments.filter(function (item) { return item.scheduleId === row.scheduleId && item.dueOn === row.dueOn; })[0] || {};
    return 'Only the ' + day(row.dueOn) + ' payment, ' + ctx.money(row.mostCents) + ([pay.planName, pay.waiting ? 'not paid yet' : ''].some(Boolean) ? ' (' + [pay.planName, pay.waiting ? 'not paid yet' : ''].filter(Boolean).join(', ') + ')' : '');
  }

  var OWNER = { payment: 'Only the ', student: '’s payments', family: 'The whole family’s payments' };
  var CREDIT_STATUS = { unused: 'Not used yet', partly_used: 'Partly used', used: 'Used', canceled: 'Canceled', expired: 'Expired' };
  var KIND = { referral_reward: 'Referral: free payment', promo: 'Promotion', refund_credit: 'Refund', adjustment: 'Adjustment' };

  function ownerText(body, row) {
    return row.owner === 'payment' ? OWNER.payment + day(row.dueOn) + ' payment' : row.owner === 'student' ? body.firstName + OWNER.student : OWNER.family;
  }

  function eventText(ctx, event) {
    var bill = event.billDate ? [event.memberNames, day(event.billDate)].filter(Boolean).join(', ') : '';
    var what = event.action === 'issued' ? 'Added ' + ctx.money(event.cents) : event.action === 'applied' ? ctx.money(event.cents) + ' used on the ' + bill + ' payment'
      : event.action === 'returned' ? ctx.money(event.cents) + ' given back from the ' + bill + ' payment' : event.action === 'voided' ? 'Canceled ' + ctx.money(event.cents) : 'Changed by ' + ctx.money(event.cents);
    return [day(event.on), what, event.by, event.action === 'issued' ? '' : event.note].filter(Boolean).join(' · ');
  }

  function creditRow(ctx, who, body, row) {
    var esc = ctx.esc;
    var mine = cancel && cancel.memberId === who.id && cancel.id === row.id ? cancel : null;
    var off = mine && mine.busy ? ' disabled' : '';
    var left = row.remainingCents && row.remainingCents !== row.amountCents ? ctx.money(row.remainingCents) + ' of ' + ctx.money(row.amountCents) + ' left' : CREDIT_STATUS[row.status];
    return '<div class="card up-credit"><div class="split"><strong>' + esc(ownerText(body, row)) + '</strong><strong class="tabular">' + esc(ctx.money(row.amountCents)) + '</strong></div>' +
      '<div class="meta">' + esc([left, row.note || KIND[row.kind] || '', row.expiresOn ? 'ends ' + day(row.expiresOn) : ''].filter(Boolean).join(' · ')) + '</div>' +
      '<details><summary>History</summary>' + row.events.map(function (event) { return '<div class="meta">' + esc(eventText(ctx, event)) + '</div>'; }).join('') + '</details>' +
      (mine ? '<label>Why cancel ' + esc(ctx.money(row.remainingCents)) + '?<input id="uc-why" maxlength="300" autocomplete="off" value="' + esc(typed('uc-why', mine.reason)) + '"></label>' +
        (mine.message ? '<p class="note" role="alert">' + esc(mine.message) + '</p>' : '') +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="uc-cancel-save"' + off + '>' + (mine.busy ? 'Canceling…' : 'Cancel the credit') + '</button><button type="button" class="big" data-act="uc-cancel-close"' + off + '>Keep it</button></div>'
        : row.canCancel ? '<button type="button" class="textbtn" data-act="uc-cancel" data-id="' + esc(row.id) + '" data-member="' + esc(who.id) + '">Cancel this credit</button>' : '') + '</div>';
  }

  function addHtml(ctx, body) {
    var esc = ctx.esc;
    var off = add.busy ? ' disabled' : '';
    var alert = add.message ? '<p class="note" role="alert">' + esc(add.message) + '</p>' : '';
    var at = function (ids) { return esc(ids.map(function (id) { return schoolName(ctx, id); }).join(' and ')); };
    var gymdesk = (body.gymdeskCollects.length ? '<p class="note">GymDesk still collects some payments at ' + at(body.gymdeskCollects) + '. A credit added here does not change those. GymDesk still takes the full price. The credit waits for the first payment charged here.</p>' : '') +
      ((body.deskCollects || []).length ? '<p class="note">The desk takes some payments by hand at ' + at(body.deskCollects) + '. A credit added here is not used on those. It waits for the first payment charged here.</p>' : '');
    if (add.effect) {
      var rows = add.effect.lowered;
      return '<div class="card"><p><strong>Add a ' + esc(ctx.money(add.cents)) + ' credit?</strong></p><p class="meta">' + esc([choiceText(ctx, body, add.choice), add.reason].join(' · ')) + '</p>' +
        rows.map(function (row) { return '<div class="meta">' + esc([row.memberNames, row.planName, 'due ' + day(row.dueOn)].filter(Boolean).join(' · ')) + '</div>' + sums(ctx, row); }).join('') +
        (add.effect.laterCents ? '<p class="meta">' + esc(ctx.money(add.effect.laterCents)) + (rows.length ? ' stays on the account for payments after that.' : ' waits on the account for the first payment charged here.') + '</p>' : rows.length ? '<p class="meta">Payments after that are back to the normal price.</p>' : '') +
        '<p class="meta">The normal price does not change. Nothing is charged now.</p>' + gymdesk + alert +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="uc-save"' + off + '>' + (add.busy ? 'Adding…' : 'Add the credit') + '</button><button type="button" class="big" data-act="uc-back"' + off + '>Back</button></div></div>';
    }
    var chosen = typed('uc-choice', String(body.choices.indexOf(add.choice) < 0 ? 0 : body.choices.indexOf(add.choice)));
    return '<div class="card"><label>Credit, in dollars<input id="uc-amount" inputmode="decimal" autocomplete="off" value="' + esc(typed('uc-amount', add.cents ? (add.cents / 100).toFixed(2) : '')) + '"></label>' +
      '<label>Use it for<select id="uc-choice">' + body.choices.map(function (row, index) {
        return '<option value="' + index + '"' + (String(index) === chosen ? ' selected' : '') + '>' + esc(choiceText(ctx, body, row)) + '</option>';
      }).join('') + '</select></label>' +
      '<label>Why? Only staff see this.<input id="uc-reason" maxlength="300" autocomplete="off" value="' + esc(typed('uc-reason', add.reason)) + '"></label>' + gymdesk + alert +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="uc-next"' + off + '>' + (add.busy ? 'Checking…' : 'Next') + '</button><button type="button" class="big" data-act="uc-close"' + off + '>Close</button></div></div>';
  }

  function creditsHtml(ctx, who, desk) {
    var got = credits[who.id];
    if (!got || got.state === 'hidden' || (desk.upcoming && desk.upcoming.noBill === 'unavailable')) return '';
    var head = '<h2>Tuition credits</h2>';
    if (got.state === 'error' && !got.body) return head + '<p class="note">' + ctx.esc(got.message) + ' <button type="button" class="textbtn" data-act="uc-reload" data-member="' + ctx.esc(who.id) + '">Try again</button></p>';
    if (!got.body) return head + '<p class="quiet">Loading credits.</p>';
    var body = got.body;
    var open = body.credits.filter(function (row) { return row.canCancel; });
    var past = body.credits.filter(function (row) { return !row.canCancel; });
    var adding = add && add.memberId === who.id;
    return head + (adding ? addHtml(ctx, body) : (body.credits.length ? '' : '<p class="quiet">No credits. A credit takes money off a tuition payment and leaves the price alone.</p>') +
        (body.choices.length ? '<button type="button" class="big" data-act="uc-add" data-member="' + ctx.esc(who.id) + '">Add a credit</button>' : '')) +
      open.map(function (row) { return creditRow(ctx, who, body, row); }).join('') +
      (past.length ? '<details class="up-past"><summary>Used and canceled credits (' + past.length + ')</summary>' + past.map(function (row) { return creditRow(ctx, who, body, row); }).join('') + '</details>' : '');
  }

  /** Read again each time the profile is. A login without billing access gets no credits section. */
  function load(ctx, memberId) {
    if (ctx.mayBill === false) { credits[memberId] = { state: 'hidden', body: null, message: '' }; return Promise.resolve(); }
    var before = credits[memberId];
    var mine = credits[memberId] = { state: 'loading', body: before ? before.body : null, message: '' };
    return ctx.api('/v1/tuition-credits?memberId=' + encodeURIComponent(memberId)).then(function (res) {
      if (credits[memberId] !== mine) return;
      if (res && res.ok && res.body && Array.isArray(res.body.payments)) keep(memberId, res.body);
      else if (res && res.status === 403) credits[memberId] = { state: 'hidden', body: null, message: '' };
      else credits[memberId] = { state: 'error', body: mine.body, message: 'The credits did not load.' };
      ctx.render();
    });
  }

  function keep(memberId, body) {
    // The choices are new objects, so the one being looked at is found again.
    if (add && add.memberId === memberId && add.choice) add.choice = sameChoice(body, add.choice) || null;
    if (add && add.memberId === memberId && add.effect && !add.choice) add.effect = null;
    credits[memberId] = { state: 'ready', body: body, message: '' };
  }

  function sameChoice(body, want) {
    return body.choices.filter(function (row) {
      return row.appliesTo === want.appliesTo && row.locationId === want.locationId && row.scheduleId === want.scheduleId && row.dueOn === want.dueOn;
    })[0];
  }

  function refusal(res) { return (res && res.body && res.body.error && res.body.error.message) || 'No answer came back. Open the profile again to see what was saved.'; }

  function sendCredit(ctx, confirm) {
    var mine = add;
    var choice = mine.choice;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    var body = { memberId: mine.memberId, appliesTo: choice.appliesTo, locationId: choice.locationId, scheduleId: choice.scheduleId, dueOn: choice.dueOn, amountCents: mine.cents, reason: mine.reason };
    if (confirm) {
      body.confirm = true;
      body.requestKey = mine.key;
      body.expectedCents = mine.effect.lowered.length ? mine.effect.lowered[0].totalCents : null;
    }
    ctx.api('/v1/tuition-credits', { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      var ok = res && res.ok && res.body;
      if (ok && confirm && res.body.added) {
        if (add === mine) add = null;
        keep(mine.memberId, res.body);
        ctx.toast('ok', 'The credit is added. Nothing was charged.');
      } else if (ok && !confirm) {
        mine.effect = res.body;
      } else {
        mine.message = refusal(res);
        // The amounts are out of date. The same key is kept, so trying again cannot add it twice.
        if (res && res.status === 409) { mine.effect = null; load(ctx, mine.memberId); }
      }
      ctx.render();
    });
  }

  function sendCancel(ctx) {
    var mine = cancel;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/tuition-credits/' + encodeURIComponent(mine.id) + '/cancel', { method: 'POST', body: { reason: mine.reason } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok) {
        if (cancel === mine) cancel = null;
        ctx.toast('ok', 'The credit is canceled.');
      } else mine.message = refusal(res);
      load(ctx, mine.memberId);
      ctx.render();
    });
  }

  function handleCredit(act, el, ctx) {
    var id = el.getAttribute('data-member');
    if ((add && add.busy) || (cancel && cancel.busy)) return;
    if (act === 'uc-reload') { load(ctx, id); }
    else if (act === 'uc-add') { cancel = null; add = { memberId: id, cents: 0, choice: null, reason: '', effect: null, key: '', message: '', busy: false }; }
    else if (act === 'uc-close') add = null;
    else if (act === 'uc-back' && add) { add.effect = null; add.message = ''; }
    else if (act === 'uc-next' && add) {
      var body = credits[add.memberId].body;
      var cents = centsOf(typed('uc-amount', ''));
      add.reason = String(typed('uc-reason', '')).trim();
      add.choice = body.choices[Number(typed('uc-choice', '0'))] || body.choices[0];
      add.cents = cents || 0;
      add.message = !cents ? 'Enter the credit in dollars and cents.' : !add.reason ? 'Say why.' : '';
      add.key = add.key || root.crypto.randomUUID();
      if (!add.message) return sendCredit(ctx, false);
    } else if (act === 'uc-save' && add && add.effect) return sendCredit(ctx, true);
    else if (act === 'uc-cancel') cancel = { memberId: id, id: el.getAttribute('data-id'), reason: '', message: '', busy: false };
    else if (act === 'uc-cancel-close') cancel = null;
    else if (act === 'uc-cancel-save' && cancel) {
      cancel.reason = String(typed('uc-why', '')).trim();
      if (cancel.reason) return sendCancel(ctx);
      cancel.message = 'Say why.';
    }
    ctx.render();
  }

  function save(ctx, next) {
    var mine = edit;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    var body = { amountCents: mine.cents, expectedCents: next.amountCents, reason: mine.reason, confirm: true };
    if (next.later) body.keepLater = mine.keepLater;
    ctx.api('/v1/admin/billing/schedules/' + encodeURIComponent(next.scheduleId) + '/price', {
      method: 'POST', body: body,
    }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body) {
        if (edit === mine) edit = null;
        next.amountCents = res.body.amountCents;
        next.nextBillOn = res.body.nextBillOn;
        next.later = res.body.later || null;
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
    if (act.slice(0, 3) === 'uc-') { handleCredit(act, el, ctx); return true; }
    if (act.slice(0, 3) !== 'up-') return false;
    var next = desk && desk.upcoming;
    if ((edit && edit.busy) || !next || !next.canChangePrice) return true;
    if (act === 'up-edit') {
      var id = el.getAttribute('data-id');
      var again = edit && edit.memberId === id ? edit : null;
      edit = { memberId: id, confirm: false, cents: again ? again.cents : next.amountCents, reason: again ? again.reason : '', keepLater: again ? again.keepLater : true, message: '', busy: false };
    } else if (act === 'up-cancel') edit = null;
    else if (act === 'up-next' && edit) {
      var cents = centsOf(typed('up-amount', ''));
      edit.reason = String(typed('up-reason', '')).trim();
      edit.keepLater = !!next.later && typed('up-later', 'keep') === 'keep';
      edit.message = !cents ? 'Enter the price in dollars and cents.' : cents === next.amountCents && (!next.later || edit.keepLater) ? 'That is already the price.' : !edit.reason ? 'Say why the price changes.' : '';
      if (cents) edit.cents = cents;
      edit.confirm = !edit.message;
    } else if (act === 'up-save' && edit && edit.confirm) { save(ctx, next); return true; }
    ctx.render();
    return true;
  }

  /** What the register is opened with for the next payment, or null. */
  function toTake(who, name, desk) {
    var next = desk && desk.upcoming;
    var bill = next && (next.deskBill || next.deskAhead);
    if (!bill) return null;
    var about = next.deskBill ? next.deskOpen || {} : bill;
    var dueOn = about.dueOn || next.nextBillOn;
    var id = { scheduleId: next.scheduleId, dueOn: dueOn };
    // The button said which payment to look at first.
    if (about.look && about.look.length) id.looked = true;
    return {
      id: id, title: 'Tuition payment', desc: (next.planName || 'Tuition') + ', due ' + day(dueOn) + (about.paidCents ? ', the rest' : ''), who: name, memberId: who.id,
      cents: bill.amountCents, fixed: true, cardFeeCents: bill.cardFeeCents, bankFeeCents: bill.bankFeeCents,
      category: String(bill.locationId).indexOf('goninja') === 0 ? 'gn_classes' : 'tuition', locationId: bill.locationId,
    };
  }

  root.CrmUpcomingPayment = {
    toTake: toTake, html: html, handle: handle, load: load };
})(typeof globalThis !== 'undefined' ? globalThis : window);
