/* Upgrade payments on a live member profile, the ones that are due, and the step downs that wait for a manager.
   An upgrade payment is a row the server keeps. Nothing collects it: a person sees the total first, then presses.
   This file never sends an amount, a category or a key. The server builds the charge and adds the card or bank fee. */
(function (root) {
  var seen = {}; // member id → { upgrades, methods }: what the card last drew, so a tap finds its row
  var form = null; // { memberId, upgradeId, dueId, step: 'method' | 'total' | 'close' | 'promo' | 'said', outcome, method, quote, twin, again, message, busy }
  var years = {}; // membership id → { state: 'loading' | 'ready' | 'none', memberId, year, open, message, busy }
  var whose = ''; // The sign-in the answers in `years` were given to
  var due = null; // { key, at, dues, stepDowns }
  var down = null; // A step down being finished: { id, row, plans, failed, message, busy, feeOpen }

  var OFFS = [5000, 7500, 10000];
  var CHECK = 'Look it up under Charges to check. Then press Check again.';

  function signedIn(ctx) { return ctx.live && ctx.api && ctx.token ? String(ctx.token() || '') : ''; }
  function messageOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function codeOf(res) { return (res && res.body && res.body.error && res.body.error.code) || ''; }
  function day(iso) { return iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : ''; }
  function rhythm(pays) { return String(pays || '').split(',')[0].trim(); }
  function centsOf(text) {
    var typed = String(text || '').trim();
    if (!/^\$?\s*(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(typed)) return null;
    return Math.round(Number(typed.replace(/[$,\s]/g, '')) * 100);
  }
  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? node.value : saved;
  }
  function note(ctx, text) { return text ? '<p class="note" role="alert">' + ctx.esc(text) + '</p>' : ''; }
  function path(mine) { return '/v1/upgrades/' + encodeURIComponent(mine.upgradeId) + '/dues/' + encodeURIComponent(mine.dueId); }
  function changed(ctx, memberId) {
    due = null;
    Object.keys(years).forEach(function (key) { if (years[key].memberId === memberId) delete years[key]; });
    if (ctx.memberChanged) ctx.memberChanged(memberId);
  }
  /** One answer about a year in full for each membership as it is now. A new plan asks again. */
  function yearKey(row) { return row.id + ' ' + (row.planName || ''); }
  function find(memberId, upgradeId, dueId) {
    var rows = (seen[memberId] && seen[memberId].upgrades) || [];
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i].upgradeId !== upgradeId) continue;
      var dues = rows[i].dues || [];
      for (var j = 0; j < dues.length; j += 1) if (dues[j].dueId === dueId) return { upgrade: rows[i], due: dues[j] };
    }
    return null;
  }
  function open(row) { return row.state === 'due' || row.state === 'charging'; }
  function chargeWord(row) { return row.kind === 'fee' ? 'Charge fee' : row.kind === 'year' ? 'Charge the year' : 'Charge'; }

  /** The words of one payment: what it is, how much, and where it stands. */
  function words(ctx, row) {
    var check = row.kind === 'background_check';
    var state = row.state === 'paid' ? (check ? 'Done.' : row.paidOn ? 'Paid on ' + day(row.paidOn) + '.' : 'Paid another way.')
      : row.state === 'paid_elsewhere' ? (check ? 'Done.' : 'Paid another way.')
      : row.state === 'not_owed' ? 'Not owed.'
      : 'Due ' + day(row.dueOn) + '.' + (row.late ? ' Late.' : '');
    return row.label + '. ' + ctx.money(row.amountCents) + '. ' + state;
  }
  /** Why this login cannot charge it, in the words staff read. */
  function whyNot(row) {
    return row.why === 'role' ? 'A school lead or an owner charges this.'
      : row.why === 'not_yet' ? 'This is due on ' + day(row.dueOn) + '.'
      : row.why === 'year_too_early' ? (row.nextBillOn ? 'A bill at the old price is due on ' + day(row.nextBillOn) + '. Take the year payment after that bill.' : 'A bill at the old price is due first. Take the year payment after that bill.')
      : row.why === 'ended' ? 'This student is not in this program now. This is not charged here. An owner closes it.'
      : row.why === 'year_out_of_date' ? 'The bill for ' + day(row.coversFrom) + ' was already charged. This year payment is out of date. Ask an owner.'
      : row.why === 'reminder' ? 'It is not charged here.' : '';
  }
  function button(ctx, act, label, row, memberId, cls, extra) {
    return '<button type="button" class="' + (cls || 'chip') + '" data-act="' + act + '" data-up="' + ctx.esc(row.upgradeId) + '" data-id="' + ctx.esc(row.dueId) + '" data-member="' + ctx.esc(memberId) + '"' + (extra || '') +
      (form && form.busy ? ' disabled' : '') + '>' + label + '</button>';
  }
  function notNow(ctx, label) { return '<button type="button" class="textbtn" data-act="ud-close"' + (form.busy ? ' disabled' : '') + '>' + (label || 'Not now') + '</button>'; }
  /** The same promotion question as in Change membership, read when Save is pressed. */
  function promoFields(ctx, fee) {
    var esc = ctx.esc;
    var now = String(fee.discountCents || 0);
    var picked = typed('ud-off', OFFS.indexOf(Number(now)) >= 0 || now === '0' ? now : 'other');
    return '<label>Is there a promotion on the fee?<select id="ud-off">' + [['0', 'No']].concat(OFFS.filter(function (cents) { return cents <= fee.listCents; }).map(function (cents) { return [String(cents), ctx.money(cents) + ' off']; }), [['other', 'Other amount']]).map(function (row) {
      return '<option value="' + row[0] + '"' + (row[0] === picked ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('') + '</select></label>' +
      '<label>Other amount<input id="ud-off-other" inputmode="decimal" autocomplete="off" value="' + esc(typed('ud-off-other', picked === 'other' && fee.discountCents ? (fee.discountCents / 100).toFixed(2) : '')) + '"></label>' +
      '<label>Name the promotion<input id="ud-off-note" maxlength="200" autocomplete="off" value="' + esc(typed('ud-off-note', fee.discountNote || '')) + '"></label>';
  }

  /** The panel under a payment while somebody is working on it. */
  function panelHtml(ctx, up, row, methods) {
    var esc = ctx.esc;
    var off = form.busy ? ' disabled' : '';
    if (form.step === 'method') {
      return note(ctx, form.message) + '<div class="chips">' + methods.map(function (method) {
        return '<button type="button" class="chip" data-act="ud-method" data-method="' + esc(method.id) + '"' + off + '>' + esc(method.label) + '</button>';
      }).join('') + '</div><div class="profile-actions">' + notNow(ctx) + '</div>';
    }
    if (form.step === 'total' && !form.quote) return '<p class="meta">Working it out…</p>';
    if (form.step === 'total') {
      var priced = form.quote.priced;
      var total = ctx.money(priced.totalCents);
      var line = function (label, cents) { return '<div class="split"><span>' + label + '</span><strong>' + esc(ctx.money(cents)) + '</strong></div>'; };
      return line('Amount', priced.listCents == null ? row.amountCents : priced.listCents) + line(priced.method === 'bank' ? 'Bank fee' : 'Card fee', priced.feeCents || 0) + line('Total', priced.totalCents) +
        '<p>' + esc('This charges ' + form.quote.methodLabel + '.') + '</p>' +
        // What the server wants read before the press: a fee already taken at the register, and the approval to check.
        (Array.isArray(form.quote.notes) ? form.quote.notes : []).map(function (text) { return '<p class="note">' + esc(text) + '</p>'; }).join('') + note(ctx, form.message) +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="ud-send"' + off + '>' + (form.busy ? (form.again ? 'Checking…' : 'Charging…') : form.twin ? 'We checked. Charge ' + esc(total) + ' again' : form.again ? 'Check again' : 'Charge ' + esc(total)) + '</button>' + notNow(ctx) + '</div>';
    }
    if (form.step === 'close') {
      return '<label>' + (form.outcome === 'not_owed' ? 'Say why it is not owed.' : 'Say how it was paid.') + '<input id="ud-note" maxlength="300" autocomplete="off" value="' + esc(typed('ud-note', '')) + '"></label>' + note(ctx, form.message) +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="ud-close-send"' + off + '>' + (form.busy ? 'Saving…' : 'Save') + '</button>' + notNow(ctx) + '</div>';
    }
    if (form.step === 'promo') {
      return promoFields(ctx, up.fee || {}) + note(ctx, form.message) +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="ud-promo-send"' + off + '>' + (form.busy ? 'Saving…' : 'Save') + '</button>' + notNow(ctx) + '</div>';
    }
    return '';
  }

  function dueHtmlRow(ctx, who, desk, up, row, methods) {
    var esc = ctx.esc;
    var mine = form && form.memberId === who.id && form.upgradeId === row.upgradeId && form.dueId === row.dueId ? form : null;
    var html = '<p><strong>' + esc(words(ctx, row)) + '</strong></p>' +
      (row.kind === 'year' && row.coversFrom && open(row) ? '<p class="meta">' + esc('This covers the bills from ' + day(row.coversFrom) + ' through ' + day(row.coversThrough) + '.') + '</p>' : '');
    if (!open(row)) return html;
    if (mine && mine.step !== 'said') return html + panelHtml(ctx, up, row, methods);
    var say = mine ? note(ctx, mine.message) : '';
    var chips = '';
    if (row.state === 'charging') {
      html += (mine ? '' : '<p class="note">' + esc(CHECK) + '</p>') + say;
      chips = row.canTake ? button(ctx, 'ud-take', 'Check again', row, who.id) : '';
      return html + (row.canTake || !whyNot(row) ? '' : '<p class="meta">' + esc(whyNot(row)) + '</p>') + (chips ? '<div class="chips">' + chips + '</div>' : '');
    }
    html += (row.canTake || !whyNot(row) ? '' : '<p class="meta">' + esc(whyNot(row)) + '</p>') + say;
    if (row.canTake) chips += button(ctx, 'ud-take', chargeWord(row), row, who.id);
    if (row.kind === 'background_check' && (ctx.owner || (desk && desk.canSetPrice))) chips += button(ctx, 'ud-done', 'Mark done', row, who.id);
    if (row.kind === 'fee' && up.fee && up.fee.canChangeDiscount) chips += button(ctx, 'ud-promo', 'Change the promotion', row, who.id);
    if (ctx.owner) chips += (row.kind === 'background_check' ? '' : button(ctx, 'ud-paid', 'Paid another way', row, who.id)) + button(ctx, 'ud-not-owed', 'Not owed', row, who.id);
    return html + (chips ? '<div class="chips">' + chips + '</div>' : '');
  }

  /** A year in full for a student who is already in ADP. The server says whether it is offered. Nothing is asked for anybody else. */
  function loadYear(ctx, who, row) {
    if (years[yearKey(row)]) return;
    var mine = years[yearKey(row)] = { state: 'loading', memberId: who.id, membershipId: row.id, year: null, open: false, message: '', busy: false };
    ctx.api('/v1/memberships/' + encodeURIComponent(row.id) + '/upgrade-year', { method: 'POST', body: { preview: true } }).then(function (res) {
      var body = res && res.ok && res.body ? res.body : null;
      var year = body && (body.year || body);
      mine.state = year && year.offered !== false && typeof year.lumpCents === 'number' && typeof year.eachCents === 'number' ? 'ready' : 'none';
      mine.year = mine.state === 'ready' ? year : null;
      if (mine.state === 'ready') ctx.render();
    });
  }
  function yearHtml(ctx, key) {
    var mine = years[key];
    if (!mine || mine.state !== 'ready') return '';
    var esc = ctx.esc;
    var year = mine.year;
    var id = ' data-id="' + esc(key) + '"';
    var off = mine.busy ? ' disabled' : '';
    if (!mine.open) return note(ctx, mine.message) + '<div class="chips"><button type="button" class="chip" data-act="ud-year"' + id + '>Pay a year in full</button></div>';
    return '<p>' + esc('One year is ' + year.payments + ' payments of ' + ctx.money(year.eachCents) + '. That is ' + ctx.money(year.fullCents) + '. Less 15 percent it is ' + ctx.money(year.lumpCents) + '. The family saves ' + ctx.money(year.savesCents) + '.') + '</p>' +
      '<p>' + esc('It covers the bills from ' + day(year.from) + ' through ' + day(year.through) + '. The next bill after that is on ' + day(year.nextBillOn) + '.') + '</p>' +
      '<p class="meta">The card fee is added when it is charged. A school lead or an owner presses Charge the year.</p>' + note(ctx, mine.message) +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="ud-year-send"' + id + off + '>' + (mine.busy ? 'Saving…' : 'Add the year payment') + '</button>' +
      '<button type="button" class="textbtn" data-act="ud-year-close"' + id + off + '>Not now</button></div>';
  }

  /** The Upgrade payments card on a profile. Nothing at all while the server sends no upgradeFlow, which is how it says the switch is off. */
  function html(ctx, who, methods, desk) {
    if (!signedIn(ctx) || !who) return '';
    var flow = desk && desk.upgradeFlow;
    if (!flow || !Array.isArray(flow.upgrades)) { delete seen[who.id]; if (form && form.memberId === who.id) form = null; return ''; }
    if (whose !== signedIn(ctx)) { whose = signedIn(ctx); years = {}; }
    var upgrades = flow.upgrades.filter(function (up) { return !!up; });
    seen[who.id] = { upgrades: upgrades, methods: methods || [] };
    if (form && form.memberId === who.id && !find(who.id, form.upgradeId, form.dueId)) form = null;
    var esc = ctx.esc;
    var cards = upgrades.map(function (up) {
      var rows = (up.dues || []).filter(function (row) { return row.state !== 'cancelled' && (up.state !== 'cancelled' || !open(row)); });
      if (!rows.length) return '';
      return '<div class="card plan-card"><strong>' + esc(up.programName || 'Upgrade') + '</strong>' + (up.memberId && up.memberId !== who.id && up.memberName ? ' <span class="meta">' + esc(up.memberName) + '</span>' : '') + rows.map(function (row) { return dueHtmlRow(ctx, who, desk, up, row, methods || []); }).join('') + '</div>';
    }).join('');
    // A year in full is only for a manager, on a membership they may change, with no year payment open already.
    var waits = upgrades.some(function (up) { return up.state !== 'cancelled' && (up.dues || []).some(function (row) { return row.kind === 'year' && open(row); }); });
    var year = '';
    if (desk.canSetPrice && !waits) {
      (desk.memberships || []).forEach(function (row) {
        if (!row.canChange || row.changeOn) return;
        loadYear(ctx, who, row);
        year += yearHtml(ctx, yearKey(row));
      });
    }
    if (!cards && !year) return '';
    return '<div class="card plan-build"><div class="meta">Upgrade payments</div>' + cards + year + '</div>';
  }

  /** On the floor desk: upgrade payments that are due, and step downs a manager has to finish. Nothing on a 404, which is the switch being off. */
  function dueHtml(ctx) {
    var key = signedIn(ctx);
    if (!key) return '';
    var scope = ctx.schoolId ? String(ctx.schoolId() || '') : '';
    key += ' ' + scope;
    if (!due || due.key !== key || Date.now() - due.at > 60000) {
      var mine = { key: key, at: Date.now(), dues: due && due.key === key ? due.dues : [], stepDowns: due && due.key === key ? due.stepDowns : [] };
      due = mine;
      ctx.api('/v1/upgrades/due' + (scope && scope !== 'all' ? '?locationId=' + encodeURIComponent(scope) : '')).then(function (res) {
        if (due !== mine) return;
        var body = res && res.ok && res.body ? res.body : {};
        mine.dues = Array.isArray(body.dues) ? body.dues : [];
        mine.stepDowns = Array.isArray(body.stepDowns) ? body.stepDowns : [];
        ctx.render();
      });
    }
    var esc = ctx.esc;
    var place = function (id) { var school = ctx.school ? ctx.school(id) : null; return (school && school.name) || id || ''; };
    var take = !due.dues.length ? '' : '<section><h2>Upgrade payments to take</h2>' + due.dues.map(function (row) {
      return '<div class="card"><strong>' + esc(row.memberName || 'Member') + '</strong>' +
        '<p>' + esc(words(ctx, row)) + '</p>' + (row.state === 'charging' ? '<p class="note">' + esc(CHECK) + '</p>' : '') +
        '<div class="meta">' + esc([row.programName, place(row.locationId)].filter(Boolean).join(' · ')) + '</div>' +
        '<button type="button" class="textbtn" data-act="open" data-id="' + esc(row.memberId) + '">Open profile</button></div>';
    }).join('') + '</section>';
    if (down && !due.stepDowns.some(function (row) { return row.id === down.id; })) down = null;
    var steps = !due.stepDowns.length ? '' : '<section><h2>Step downs to finish</h2>' + due.stepDowns.map(function (row) {
      var mine = down && down.id === row.id ? down : null;
      var off = mine && mine.busy ? ' disabled' : '';
      var card = '<div class="card"><p><strong>' + esc((row.memberName || 'A student') + ' asked to step down to the standard membership. It starts with the bill on ' + day(row.onDate) + '.') + '</strong></p>' +
        (row.late ? '<p class="note">That day has passed. The family still pays the higher price.</p>' : '') +
        '<div class="meta">' + esc([row.planName, row.nowCents == null ? '' : ctx.money(row.nowCents) + (rhythm(row.pays) ? ' ' + rhythm(row.pays) : ''), place(row.locationId)].filter(Boolean).join(' · ')) + '</div>';
      // An upgrade fee that is not paid: the server says who decides, in its own words. Only an owner is offered the form.
      var fee = row.unpaidFee || null;
      var profile = '<button type="button" class="textbtn" data-act="open" data-id="' + esc(row.memberId) + '">Open profile</button>';
      if (fee) card += '<p class="note">' + esc(fee.message || 'The upgrade fee is not paid. An owner decides what happens to it.') + '</p>';
      // Only a manager sets the plan and the price. Everybody else sees who does.
      if (row.canFinish === false) return card + (fee ? profile : '<p class="meta">A manager sets the plan and the price of a step down.</p>') + '</div>';
      if (!mine) return card + '<div class="chips"><button type="button" class="chip" data-act="ud-down" data-id="' + esc(row.id) + '">Set the plan and price</button></div>' + (fee ? profile : '') + '</div>';
      var options = mine.plans ? (root.CrmEnrollLive ? root.CrmEnrollLive.optionsHtml(mine.plans, typed('ud-down-plan', ''))
        : mine.plans.map(function (plan) { return '<option value="' + esc(plan.planId) + '"' + (plan.planId === typed('ud-down-plan', '') ? ' selected' : '') + '>' + esc(plan.name) + '</option>'; }).join('')) : '';
      return card + '<label>Standard plan<select id="ud-down-plan"><option value="">' + (mine.plans ? 'Pick one' : mine.failed ? 'Could not load memberships' : 'Loading…') + '</option>' + options + '</select></label>' +
        '<label>Price<input id="ud-down-price" inputmode="decimal" autocomplete="off" value="' + esc(typed('ud-down-price', '')) + '"></label>' +
        (fee ? '<label style="flex-direction:row;align-items:center;gap:10px;min-height:44px;font-size:inherit;color:inherit;font-weight:650">' +
          '<input type="checkbox" style="width:24px;height:24px;min-height:24px;flex:none" data-act="ud-down-fee"' + (mine.feeOpen ? ' checked' : '') + off + '> <span>' +
          esc(fee.tick || 'Leave the fee open. It stays on the list of upgrade payments.') + '</span></label>' : '') + note(ctx, mine.message) +
        '<div class="profile-actions"><button type="button" class="big primary" data-act="ud-down-send"' + off + '>' + (mine.busy ? 'Saving…' : 'Save step down') + '</button>' +
        '<button type="button" class="textbtn" data-act="ud-down-close"' + off + '>Not now</button></div></div>';
    }).join('') + '</section>';
    return take + steps;
  }

  /** Asks the server for the total. Nothing is charged by it. */
  function quote(ctx) {
    var mine = form;
    mine.step = 'total';
    mine.quote = null;
    mine.twin = '';
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api(path(mine) + '/take', { method: 'POST', body: { quote: true, paymentMethodId: mine.method } }).then(function (res) {
      if (form !== mine) return;
      mine.busy = false;
      var answer = (res && res.body) || {};
      if (res && res.ok && answer.priced && typeof answer.priced.totalCents === 'number') mine.quote = answer;
      else { mine.step = 'said'; mine.message = messageOf(res, 'The total did not load. Try again.'); if (res && res.status === 404) changed(ctx, mine.memberId); }
      ctx.render();
    });
  }

  /** The press. It sends who pays and the total that was on the screen, and nothing else. */
  function press(ctx) {
    var mine = form;
    if (mine.busy || !mine.quote) return;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    var body = { paymentMethodId: mine.method, expectedTotalCents: mine.quote.priced.totalCents };
    // Set only when the button just tapped said "We checked".
    if (mine.twin) body.checkedInvoice = mine.twin;
    mine.twin = '';
    ctx.api(path(mine) + '/take', { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      var answer = (res && res.body) || {};
      if (res && res.ok && answer.charged === true) {
        if (form === mine) form = null;
        ctx.toast('ok', 'Charged ' + ctx.money(answer.priced && typeof answer.priced.totalCents === 'number' ? answer.priced.totalCents : mine.quote.priced.totalCents) + ' to ' + (answer.methodLabel || mine.quote.methodLabel) + '.');
        changed(ctx, mine.memberId);
      } else if (res && res.ok) {
        mine.step = 'said';
        mine.message = 'Card charging is turned off. Nothing was charged.';
      } else if (res && res.status === 409 && codeOf(res) === 'earlier_charge_unclear' && answer.earlierInvoice) {
        mine.twin = String(answer.earlierInvoice);
        mine.message = answer.error.message;
      } else if (!res || res.offline || !res.status || res.status >= 500 || codeOf(res) === 'charge_unconfirmed') {
        // Nobody knows yet whether it went through. The server keeps one charge number for it, so Check again can never charge twice.
        mine.step = 'said';
        mine.message = [messageOf(res, ''), CHECK].filter(Boolean).join(' ');
        changed(ctx, mine.memberId);
      } else {
        // Declined, or refused before any charge. The server's sentence is shown as it comes.
        mine.step = 'said';
        mine.message = messageOf(res, 'Nothing was charged.');
        changed(ctx, mine.memberId);
      }
      ctx.render();
    });
  }

  function closeDue(ctx) {
    var mine = form;
    if (mine.busy) return;
    var words = String(typed('ud-note', '')).trim();
    if (!words) { mine.message = mine.outcome === 'not_owed' ? 'Say why it is not owed.' : 'Say how it was paid.'; ctx.render(); return; }
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api(path(mine) + '/close', { method: 'POST', body: { outcome: mine.outcome, note: words } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok) { if (form === mine) form = null; changed(ctx, mine.memberId); }
      else mine.message = messageOf(res, 'The connection dropped, so this may not be saved. Press the button again.');
      ctx.render();
    });
  }

  function savePromo(ctx) {
    var mine = form;
    if (mine.busy) return;
    var picked = String(typed('ud-off', '0'));
    var cents = picked === 'other' ? centsOf(typed('ud-off-other', '')) : Number(picked) || 0;
    var words = String(typed('ud-off-note', '')).trim();
    mine.message = cents === null ? 'Enter the money off like 50 or 62.50.' : cents > 0 && !words ? 'Name the promotion for the money off.' : '';
    if (mine.message) { ctx.render(); return; }
    mine.busy = true;
    ctx.render();
    ctx.api('/v1/upgrades/' + encodeURIComponent(mine.upgradeId) + '/fee-discount', { method: 'POST', body: { discountCents: cents, note: words } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok) {
        if (form === mine) form = null;
        var fee = res.body && res.body.upgrade && res.body.upgrade.fee;
        if (fee && typeof fee.dueCents === 'number') ctx.toast('ok', 'Fee after the promotion is ' + ctx.money(fee.dueCents) + '.');
        changed(ctx, mine.memberId);
      } else mine.message = messageOf(res, 'The connection dropped, so this may not be saved. Press the button again.');
      ctx.render();
    });
  }

  function saveYear(ctx, key) {
    var mine = years[key];
    if (!mine || mine.state !== 'ready' || mine.busy) return;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/memberships/' + encodeURIComponent(mine.membershipId) + '/upgrade-year', { method: 'POST', body: { expectedLumpCents: mine.year.lumpCents } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok) changed(ctx, mine.memberId);
      // The amount is no longer the one on the screen. Nothing was saved, and the new amount is asked for.
      else if (res && res.status === 409 && codeOf(res) === 'changed') { delete years[key]; ctx.toast('bad', messageOf(res, 'That was not saved. Try again.')); }
      else mine.message = messageOf(res, 'That was not saved. Try again.');
      ctx.render();
    });
  }

  function openDown(ctx, id) {
    var row = ((due && due.stepDowns) || []).filter(function (one) { return one.id === id; })[0];
    if (!row || row.canFinish === false) return;
    var mine = down = { id: id, row: row, plans: null, failed: false, message: '', busy: false, feeOpen: false };
    ctx.render();
    ctx.api('/v1/enroll/plans?locationId=' + encodeURIComponent(row.locationId)).then(function (res) {
      if (down !== mine) return;
      if (res && res.ok && res.body && Array.isArray(res.body.plans)) mine.plans = res.body.plans; else mine.failed = true;
      ctx.render();
    });
  }
  function saveDown(ctx) {
    var mine = down;
    if (!mine || mine.busy) return;
    var planId = String(typed('ud-down-plan', ''));
    var cents = centsOf(typed('ud-down-price', ''));
    // The card as it is drawn now: the list may have been read again since the form was opened.
    var shown = ((due && due.stepDowns) || []).filter(function (one) { return one.id === mine.id; })[0] || mine.row;
    var fee = shown.unpaidFee || null;
    mine.message = !planId ? 'Pick the new membership.' : cents === null || cents <= 0 ? 'Enter the agreed price like 120 or 120.50.'
      : fee && !mine.feeOpen ? 'Tick the box to leave the unpaid fee open. Or take it or close it on the profile first.' : '';
    if (mine.message) { ctx.render(); return; }
    mine.busy = true;
    ctx.render();
    var send = { method: 'POST', body: { toPlanId: planId, amountCents: cents } };
    // The owner's answer about the fee that was on the card.
    if (fee) send.body.unpaidFee = { dueId: fee.dueId, decision: 'stays_open' };
    ctx.api('/v1/upgrades/step-downs/' + encodeURIComponent(mine.id) + '/finish', send).then(function (res) {
      mine.busy = false;
      if (res && res.ok) {
        var on = (res.body && (res.body.onDate || res.body.effectiveOn)) || mine.row.onDate;
        if (down === mine) down = null;
        due = null;
        ctx.toast('ok', 'Saved. ' + (mine.row.memberName || 'The student') + ' steps down on ' + day(on) + '.');
      } else {
        mine.message = messageOf(res, 'That was not saved. Try again.');
        // The fee changed since the card was drawn: the list is read again, so the card says what is true now.
        if (codeOf(res) === 'fee_unpaid') { mine.feeOpen = false; if (due) due.at = 0; }
      }
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('ud-') !== 0) return false;
    if (!signedIn(ctx)) return true;
    var id = el.getAttribute('data-id');
    if (act === 'ud-year' || act === 'ud-year-close') { if (years[id] && !years[id].busy) { years[id].open = act === 'ud-year'; years[id].message = ''; ctx.render(); } return true; }
    if (act === 'ud-year-send') { saveYear(ctx, id); return true; }
    if (act === 'ud-down') { if (!(down && down.busy)) openDown(ctx, id); return true; }
    if (act === 'ud-down-close') { if (down && !down.busy) { down = null; ctx.render(); } return true; }
    if (act === 'ud-down-fee') { if (down && !down.busy) { down.feeOpen = el.checked === true; ctx.render(); } return true; }
    if (act === 'ud-down-send') { saveDown(ctx); return true; }
    if (form && form.busy) return true;
    if (act === 'ud-take' || act === 'ud-paid' || act === 'ud-not-owed' || act === 'ud-done' || act === 'ud-promo') {
      var memberId = el.getAttribute('data-member');
      var found = find(memberId, el.getAttribute('data-up'), id);
      if (!found || !open(found.due)) return true;
      form = { memberId: memberId, upgradeId: found.upgrade.upgradeId, dueId: found.due.dueId, step: 'close', outcome: '', method: '', quote: null, twin: '', again: found.due.state === 'charging', message: '', busy: false };
      if (act === 'ud-paid') form.outcome = 'paid_elsewhere';
      else if (act === 'ud-not-owed') form.outcome = 'not_owed';
      else if (act === 'ud-done') form.outcome = 'done';
      else if (act === 'ud-promo') form.step = 'promo';
      else {
        // One saved card or bank account is used as it is. With more than one, staff pick which. The total names it before the press.
        var methods = seen[memberId].methods;
        if (!found.due.canTake) { form = null; return true; }
        if (!methods.length) { form.step = 'said'; form.message = 'No card or bank account is saved for this family. Add one first.'; }
        else if (methods.length === 1) { form.method = methods[0].id; quote(ctx); return true; }
        else form.step = 'method';
      }
      ctx.render();
      return true;
    }
    if (!form) return true;
    if (act === 'ud-method') { form.method = el.getAttribute('data-method') || ''; if (form.method) quote(ctx); return true; }
    if (act === 'ud-send') { press(ctx); return true; }
    if (act === 'ud-close-send') { closeDue(ctx); return true; }
    if (act === 'ud-promo-send') { savePromo(ctx); return true; }
    if (act === 'ud-close') { form = null; ctx.render(); return true; }
    return true;
  }

  root.CrmUpgradeDesk = { html: html, dueHtml: dueHtml, handle: handle, reset: function () { seen = {}; form = null; years = {}; due = null; down = null; } };
})(typeof globalThis !== 'undefined' ? globalThis : window);
