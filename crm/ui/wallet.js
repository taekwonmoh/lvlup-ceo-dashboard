/**
 * Saved cards and bank accounts on a member profile: list, remove, edit, make default.
 * Adding one stays in staff.js, next to the secure card form.
 * The server decides what may be removed and writes the warnings. Nothing here charges.
 */
(function (root) {
  'use strict';

  var MONTHS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];

  function expiry(c) {
    if (!c.expMonth || !c.expYear) return '';
    return ('0' + c.expMonth).slice(-2) + '/' + String(c.expYear).slice(-2);
  }
  function button(esc, act, id, text) {
    return '<button type="button" class="wallet-act" data-act="' + act + '" data-id="' + esc(id) + '">' + text + '</button>';
  }

  /** drafts: 'gymdesk' when GymDesk still charges this family, 'none' when nothing here is charged by itself yet. */
  function listHtml(esc, cards, drafts, readOnly) {
    if (!cards.length) return '<p class="quiet">No payment methods on file.</p>';
    // The GymDesk import marked every method Default. More than one mark means nobody has chosen.
    // Two payers each have their own Default.
    var marks = {};
    cards.forEach(function (c) { var whose = c.owner ? c.owner.guardianId : ''; if (c.isDefault) marks[whose] = (marks[whose] || 0) + 1; });
    var twice = function (c) { return marks[c.owner ? c.owner.guardianId : ''] > 1; };
    var undecided = Object.keys(marks).some(function (whose) { return marks[whose] > 1; });
    return (undecided && !readOnly ? '<p class="note">More than one method is marked Default. Tap Make default on the one to charge.</p>' : '') +
      '<div class="wallet-list">' + cards.map(function (c) {
        var isDefault = c.isDefault && !twice(c);
        var exp = expiry(c);
        return '<div class="wallet-row"><div class="wallet-what"><strong>' + esc(c.label || 'Card on file') + '</strong>' +
          (c.owner ? '<span class="badge">' + esc(c.owner.name) + '</span>' : '') +
          (exp ? (c.expired ? '<span class="badge bad">Expired ' + exp + '</span>' : '<span class="meta">Expires ' + exp + '</span>') : '') +
          (isDefault ? '<span class="badge ok">Default</span>' : '') +
          (c.shared ? '<span class="badge is-shared">Shared from another family</span>' : c.otherFamilies ? '<span class="badge is-shared">Shared with another family</span>' : '') +
          (c.usedAt && c.usedAt.length ? '<span class="meta">Also pays for ' + esc(c.usedAt.join(' and ')) + '</span>' : '') +
          (c.borrowed ? '<span class="meta">Used here because no card at Go Ninja works. Change it at that school.</span>' : '') +
          '</div>' + (readOnly || c.borrowed ? '' : '<div class="wallet-acts">' +
          (isDefault || c.expired ? '' : button(esc, 'wallet-default', c.id, 'Make default')) +
          (c.editable ? button(esc, 'wallet-edit', c.id, 'Edit') : '') +
          button(esc, 'wallet-remove', c.id, 'Remove') + '</div>') + '</div>';
      }).join('') + '</div>' +
      (readOnly ? '' : drafts === 'gymdesk' ? '<p class="meta">GymDesk still drafts tuition. Changes here do not change what GymDesk charges.</p>'
        : drafts === 'none' ? '<p class="meta">Tuition is not charged to a saved card or bank account by itself yet.</p>' : '');
  }

  function removeBody(esc, sheet) {
    var ask = sheet.ask;
    var must = ask.code === 'choose_replacement';
    return (ask.warnings || []).map(function (line) { return '<p class="wallet-warn">' + esc(line) + '</p>'; }).join('') +
      (must ? '<fieldset class="wallet-choices"><legend>Use this for tuition instead</legend>' + ask.choices.map(function (c) {
        return '<label><input type="radio" name="wallet-next" value="' + esc(c.id) + '"> ' + esc(c.label) + '</label>';
      }).join('') + '</fieldset>' : '');
  }
  function editBody(esc, sheet) {
    var c = sheet.card, year = new Date().getFullYear(), years = c.expYear && c.expYear < year ? [c.expYear] : [];
    for (var y = year; y <= year + 20; y += 1) years.push(y);
    function option(value, on) { return '<option value="' + value + '"' + (on ? ' selected' : '') + '>' + value + '</option>'; }
    return (sheet.note ? '<p class="wallet-warn" role="alert">' + esc(sheet.note) + '</p>' : '') + '<p class="lede">To change the card number, add the new card and remove this one.</p>' +
      '<div class="wallet-pair"><label>Expires, month<select id="wallet-month"><option value="">Month</option>' + MONTHS.map(function (m) { return option(m, Number(m) === c.expMonth); }).join('') + '</select></label>' +
      '<label>Year<select id="wallet-year"><option value="">Year</option>' + years.map(function (n) { return option(n, n === c.expYear); }).join('') + '</select></label></div>' +
      '<p class="meta">Billing address. Leave a box empty to keep what is saved.</p>' +
      '<div class="wallet-pair"><label>First name<input id="wallet-firstName" maxlength="50" autocomplete="off"></label><label>Last name<input id="wallet-lastName" maxlength="50" autocomplete="off"></label></div>' +
      '<label>Street<input id="wallet-address" maxlength="60" autocomplete="off"></label>' +
      '<div class="wallet-pair"><label>City<input id="wallet-city" maxlength="40" autocomplete="off"></label><label>State<input id="wallet-state" maxlength="40" autocomplete="off"></label></div>' +
      '<label>ZIP<input id="wallet-zip" maxlength="20" inputmode="numeric" autocomplete="off"></label>';
  }

  function sheetHtml(esc, ui, memberId) {
    var sheet = ui.walletSheet;
    if (!sheet || sheet.memberId !== memberId) return '';
    var edit = sheet.kind === 'edit';
    var title = edit ? 'Edit ' + (sheet.card.label || 'card') : sheet.ask.message;
    return '<div class="sheet wallet-sheet"><button type="button" class="sheet-back" data-act="wallet-close" aria-label="Close"></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><h2>' + esc(title) + '</h2>' +
      (edit ? editBody(esc, sheet) : removeBody(esc, sheet)) +
      '<p class="bad" id="wallet-error" role="alert">' + esc(sheet.error || '') + '</p>' +
      '<button type="button" class="big ' + (edit ? 'primary' : 'wallet-danger') + '" data-act="' + (edit ? 'wallet-edit-save' : 'wallet-remove-yes') + '">' + (edit ? 'Save' : 'Remove it') + '</button>' +
      '<button type="button" class="big" data-act="wallet-close">' + (edit ? 'Cancel' : 'Keep it') + '</button></div></div>';
  }

  function messageOf(res, fallback) {
    if (res.offline) return 'The connection dropped. Close this, refresh the page, and check before you try again.';
    return (res.body && res.body.error && res.body.error.message) || fallback;
  }
  function field(id) {
    var el = document.getElementById('wallet-' + id);
    return el ? String(el.value || '').trim() : '';
  }

  /** Handles every wallet button. ctx: { ui, api, render, toast, memberId, cards, reload } */
  function click(act, el, ctx) {
    if (act.indexOf('wallet-') !== 0) return false;
    var ui = ctx.ui, sheet = ui.walletSheet;
    function draw() { ui.holdScroll = true; ctx.render(); }
    function url(id) { return '/v1/payment-methods/' + encodeURIComponent(id); }
    // Errors go straight into the sheet, so what was typed stays.
    function fail(text) {
      ui.walletBusy = false;
      var line = document.getElementById('wallet-error'), go = document.querySelector('.wallet-sheet .big');
      if (go) go.disabled = false;
      if (line) { line.textContent = text; line.scrollIntoView({ block: 'nearest' }); } else ctx.toast('bad', text);
    }
    function send(path, options, done) {
      if (ui.walletBusy) return;
      ui.walletBusy = true;
      var go = document.querySelector('.wallet-sheet .big');
      if (go) go.disabled = true;
      ctx.api(path, options).then(function (res) {
        if (res.ok && res.body && res.body.disabled) { fail('Payment methods cannot be changed right now. Nothing was changed.'); return; }
        if (!res.ok || !res.body) { fail(messageOf(res, 'That did not go through. Nothing was changed.')); return; }
        ui.walletBusy = false;
        done(res.body);
      }).catch(function () { fail(messageOf({ offline: true })); });
    }
    function changed(text) {
      ui.walletSheet = null;
      ctx.toast('ok', text);
      ctx.reload();
      draw();
    }

    if (act === 'wallet-close') { ui.walletSheet = null; draw(); return true; }
    var id = el.getAttribute('data-id');
    if (act === 'wallet-default') {
      send(url(id) + '/default', { method: 'POST', body: { memberId: ctx.memberId } }, function () { changed('Default payment method changed.'); });
      return true;
    }
    if (act === 'wallet-edit') {
      var card = ctx.cards.filter(function (c) { return c.id === id; })[0];
      if (card) { ui.walletSheet = { kind: 'edit', memberId: ctx.memberId, card: card }; draw(); }
      return true;
    }
    if (act === 'wallet-edit-save' && sheet) {
      var body = { memberId: ctx.memberId, billing: {} };
      var month = Number(field('month')), year = Number(field('year'));
      // Send the date only when it was changed, so an address fix cannot be refused over an old date.
      if (month !== (sheet.card.expMonth || 0) || year !== (sheet.card.expYear || 0)) { body.expMonth = month; body.expYear = year; }
      ['firstName', 'lastName', 'address', 'city', 'state', 'zip'].forEach(function (key) { if (field(key)) body.billing[key] = field(key); });
      send(url(sheet.card.id), { method: 'PATCH', body: body }, function () { changed('Card updated. Nothing was charged.'); });
      return true;
    }
    if (act === 'wallet-remove') {
      // Only a question, so never a DELETE: an older server treats that as the removal itself.
      send(url(id) + '/removal?memberId=' + encodeURIComponent(ctx.memberId || ''), {}, function (res) {
        if (!res.code || !res.message) { fail('That did not go through. Nothing was changed.'); return; }
        ui.walletSheet = { kind: 'remove', memberId: ctx.memberId, id: id, ask: res };
        draw();
      });
      return true;
    }
    if (act === 'wallet-remove-yes' && sheet) {
      var next = document.querySelector('input[name="wallet-next"]:checked');
      if (sheet.ask.code === 'choose_replacement' && !next) { fail('Choose which one to use for tuition.'); return true; }
      send(url(sheet.id) + '/remove', { method: 'POST', body: { memberId: ctx.memberId, replacementId: next ? next.value : null } }, function (res) {
        if (res.removed) { changed('Payment method removed.' + (res.next ? ' The default is ' + res.next + '.' : '')); return; }
        if (!res.code || !res.message) { fail(messageOf({ offline: true })); return; }
        // Something changed in between. Show the new question instead.
        ui.walletSheet = { kind: 'remove', memberId: ctx.memberId, id: sheet.id, ask: res };
        draw();
      });
      return true;
    }
    return true;
  }

  root.CrmWallet = { listHtml: listHtml, sheetHtml: sheetHtml, click: click };
}(typeof window !== 'undefined' ? window : globalThis));
