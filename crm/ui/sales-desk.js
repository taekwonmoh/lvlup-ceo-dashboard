/* Pro Shop → Sales: what was sold, the day's totals for closing the till, and one sale up
   close with its receipt, refunds, and exchanges. Money and stock are changed by the server
   (/v1/pro-shop/sales). This page only says something happened when the server says so. */
(function (root) {
  var PAGE = 25;
  var filters = { from: '', to: '', method: '', q: '', offset: 0 };
  var list = null; // { key, at, state: 'loading' | 'ready' | 'error', busy, body, message }
  var till = null; // { key, at, state, body, message }
  var tillDay = '';
  var opened = null; // { ref, state, sale, message }
  /** The open form: { kind: 'refund' | 'exchange' | 'email', key, step: 'edit' | 'confirm' | 'done' | 'unclear', values, busy, unsure, message }. */
  var form = null;
  /**
   * A free sale, or the discounts of a paid sale, as the discount record has it:
   * { key, back, state, body, message, said, form, mailing, mailKey }. Only opened from something the
   * server sends while discount rules are on, so with that switch off this is never used.
   */
  var record = null;

  var HOW = { cash: 'Cash', check: 'Checks', card: 'Cards', bank: 'Bank accounts' };
  var BACK = { refund: 'Refund', exchange: 'Exchange', void: 'Canceled before it settled', return: 'Returned by the bank', chargeback: 'Card dispute' };

  function messageOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  /** What is typed on the page now. The page is drawn again while people type. */
  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? node.value : saved;
  }
  function newKey() {
    var bytes = root.crypto.getRandomValues(new Uint8Array(16));
    return Array.prototype.map.call(bytes, function (byte) { return ('0' + byte.toString(16)).slice(-2); }).join('');
  }
  function today() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }
  function token(ctx) { return ctx.token ? String(ctx.token() || '') : ''; }
  function scope(ctx) {
    var id = ctx.schoolId ? ctx.schoolId() : 'all';
    return id && id !== 'all' ? id : '';
  }
  function thing(row) { return row.name + (row.variant ? ' · ' + row.variant : ''); }
  function count(qty) { return qty > 1 ? ' × ' + qty : ''; }

  /** An order a family paid in the members app. Its pieces wait on Orders until they are picked up. */
  function fromApp(sale) { return /^app:/.test(String((sale && sale.saleKey) || '')); }
  /** A piece of an app order the family has not picked up yet. Every refund of one asks what happens to the pickup. */
  function waits(sale, piece) { return fromApp(sale) && piece.owed > 0; }
  /** How many of the chosen pieces were in the family's hands, so they can come back to the shelf. */
  function handedBack(sale, picks) {
    return sale.held.reduce(function (sum, piece) { var back = picks[piece.id] || 0; return sum + back - Math.min(back, piece.owed || 0); }, 0);
  }
  function firstName(sale) { return String(sale.buyerName || '').trim().split(/\s+/)[0] || 'The family'; }

  /** Read something once per question. An answer over a minute old is read again and stays on screen meanwhile. */
  function read(ctx, held, path, fallback, valid, put) {
    var key = token(ctx) + '|' + path;
    var same = held && held.key === key;
    if (same && Date.now() - held.at < 60000) return held;
    var mine = { key: key, at: Date.now(), state: same && held.body ? 'ready' : 'loading', busy: true, body: same ? held.body : null, message: '' };
    put(mine);
    ctx.api(path).then(function (res) {
      if (mine !== list && mine !== till) return;
      var ok = res && res.ok && res.body && valid(res.body);
      mine.busy = false;
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : messageOf(res, fallback);
      ctx.render();
    });
    return mine;
  }

  function changed() {
    if (list) list.at = 0;
    if (till) till.at = 0;
  }

  /** `pick`: open Refund items on this sale as soon as it has loaded. See openRefund. */
  function loadSale(ctx, ref, pick) {
    var mine = { ref: ref, state: 'loading', sale: opened && opened.ref === ref ? opened.sale : null, message: '' };
    opened = mine;
    ctx.api('/v1/pro-shop/sales/' + encodeURIComponent(ref)).then(function (res) {
      if (opened !== mine) return;
      mine.sale = res && res.ok && res.body && res.body.sale ? res.body.sale : null;
      mine.state = mine.sale ? 'ready' : 'error';
      mine.message = mine.sale ? '' : messageOf(res, 'This sale did not load.');
      if (pick && mine.sale) startRefund(mine.sale, pick);
      ctx.render();
    });
  }

  /* ---- a free sale, and the discounts of a sale (only while the server sends them) ---- */

  var ORDER_WORDS = { needs_ordering: 'Needs ordering', ordered: 'Ordered', received: 'Received', ready_for_pickup: 'Ready for pickup', picked_up: 'Picked up', canceled: 'Canceled' };
  var MAILED = { sent: 'The family was emailed about it.', no_address: 'No email was sent. This family has no email address on file.', failed: 'The email about it did not go out.' };

  function sentence(text) { return String(text || '').replace(/[.\s]+$/, '') + '.'; }

  function loadRecord(ctx, key, back) {
    var same = record && record.key === key;
    var mine = { key: key, back: back || '', state: 'loading', body: same ? record.body : null, message: '', said: same ? record.said : '', form: null, mailing: false, mailKey: '' };
    record = mine;
    ctx.api('/v1/pro-shop/discounts/sales/' + encodeURIComponent(key)).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      if (record !== mine) return;
      var ok = res.ok && res.body && res.body.on === true && res.body.sale && Array.isArray(res.body.uses);
      mine.body = ok ? res.body : null;
      mine.state = ok ? 'ready' : 'error';
      mine.message = ok ? '' : messageOf(res, 'This sale did not load.');
      ctx.render();
    });
  }

  /** Open a free or discounted sale by its sale number, from the list or from the discount report. */
  function openFree(ctx, saleKey) {
    if (!saleKey) return;
    opened = null;
    form = null;
    loadRecord(ctx, String(saleKey), '');
    if (root.scrollTo) root.scrollTo(0, 0);
    ctx.render();
  }

  /** Under a row of the list: what came off, why, and whether it was taken back. */
  function discountLine(ctx, row) {
    var disc = row.discount;
    if (!disc) return row.discountNote ? '<div class="meta">' + ctx.esc(row.discountNote) + '</div>' : '';
    var names = (disc.discountNames || []).join(', ');
    var said = [
      names ? names + (disc.discountCents ? ' −' + ctx.money(disc.discountCents) : '') + '.' : 'Free sale on record.',
      row.method === 'free' && disc.retailCents ? 'Retail ' + ctx.money(disc.retailCents) + '.' : '',
      (disc.discountReasons || []).length ? 'Reason: ' + disc.discountReasons.map(sentence).join(' ') : '',
      disc.takenBack ? 'Taken back.' : '',
    ].filter(Boolean).join(' ');
    return '<div class="meta">' + ctx.esc(said) + '</div>';
  }

  function liveUses() { return record && record.body ? record.body.uses.filter(function (use) { return use.status === 'applied'; }) : []; }

  function readTake() {
    var f = record.form;
    f.reason = typed('pos-free-reason', f.reason);
    var box = document.getElementById('pos-free-stock');
    if (box) f.restock = box.checked;
    liveUses().forEach(function (use) {
      var tick = document.getElementById('pos-free-line-' + use.stockLine);
      if (tick) f.lines[use.stockLine] = tick.checked;
    });
  }

  function takeFormHtml(ctx) {
    var esc = ctx.esc;
    var f = record.form;
    var live = liveUses();
    readTake();
    var off = f.busy ? ' disabled' : '';
    return '<section class="card inv-form sale-form" aria-label="Take back"><h2>Take back</h2>' +
      (live.length > 1 ? live.map(function (use) {
        return '<label class="check-row"><input type="checkbox" id="pos-free-line-' + use.stockLine + '"' + (f.lines[use.stockLine] ? ' checked' : '') + off + '> ' + esc(thing({ name: use.itemName, variant: use.variant }) + count(use.qty)) + '</label>';
      }).join('') : '<p>' + esc(thing({ name: live[0].itemName, variant: live[0].variant }) + count(live[0].qty)) + '</p>') +
      '<label class="check-row"><input type="checkbox" id="pos-free-stock"' + (f.restock ? ' checked' : '') + off + '> Put it back on the shelf</label>' +
      '<p class="meta">Tick this when the item is back in the shop and can be sold. Leave it off if it is worn or damaged. An item still on Orders comes off Orders instead.</p>' +
      (live.some(function (use) { return use.paidCents > 0; }) ? '<p class="meta">On an item that was paid for, this only takes the discount off the record. No money moves. To return the item, use Refund.</p>' : '') +
      '<label>Reason<input id="pos-free-reason" maxlength="200" autocomplete="off" value="' + esc(f.reason) + '"' + off + '></label>' +
      (f.message ? '<p class="note" role="alert">' + esc(f.message) + '</p>' : '') +
      '<div class="pipe-actions"><button type="button" class="big primary" data-act="pos-sales-free-send"' + off + '>' + (f.busy ? 'Saving…' : 'Take it back') + '</button>' +
      '<button type="button" class="ghost" data-act="pos-sales-free-cancel"' + off + '>' + (f.unsure ? 'Close' : 'Cancel') + '</button></div></section>';
  }

  function recordHtml(ctx, shop) {
    var esc = ctx.esc;
    var busy = (record.form && record.form.busy) || record.mailing;
    var back = '<button type="button" class="textbtn" data-act="pos-sales-free-back"' + (busy ? ' disabled' : '') + '>' + (record.back ? 'Back to the sale' : 'Back to sales') + '</button>';
    if (!record.body) {
      return back + (record.state === 'loading' ? '<p class="quiet" role="status">Loading the sale.</p>'
        : '<p class="note" role="alert">' + esc(record.message) + ' <button type="button" class="textbtn" data-act="pos-sales-free-again">Try again</button></p>');
    }
    var sale = record.body.sale;
    var uses = record.body.uses;
    var free = sale.totalCents === 0;
    var live = liveUses();
    function row(label, text, strong) {
      var tag = strong ? 'strong' : 'span';
      return '<div class="split"><' + tag + '>' + esc(label) + '</' + tag + '><' + tag + ' class="tabular">' + esc(text) + '</' + tag + '></div>';
    }
    var html = back + '<article class="card pos-receipt" aria-label="Discount record"><h2>' + (free ? 'Free sale' : 'Discounts on this sale') + '</h2>' +
      '<p>' + esc([sale.studentName || sale.buyerName, shop.schoolName(sale.locationId)].filter(Boolean).join(' · ')) + '</p>' +
      '<p class="meta">' + esc(shop.showWhen(sale.createdAt)) + '</p>' +
      uses.map(function (use) {
        return '<div class="split sdc-record-row"><span>' + esc(thing({ name: use.itemName, variant: use.variant }) + count(use.qty)) +
          '<div class="meta">' + esc(use.ruleName + ' −' + ctx.money(use.offCents) + '. Now ' + ctx.money(use.paidCents) + '.' + (use.reason ? ' Reason: ' + sentence(use.reason) : '')) + '</div>' +
          (use.status === 'void' ? '<div class="meta">' + esc('Taken back.' + (use.voidReason ? ' ' + sentence(use.voidReason) : '')) + '</div>' : use.status === 'held' ? '<div class="meta">Waiting for the payment.</div>' : '') +
          (use.orderStatus && ORDER_WORDS[use.orderStatus] ? '<div class="meta">On Orders: ' + esc(ORDER_WORDS[use.orderStatus]) + '.</div>' : '') +
          '</span><span class="tabular">' + esc(ctx.money(use.listCents)) + '</span></div>';
      }).join('') +
      row('Retail', ctx.money(sale.listCents)) + (sale.offCents ? row('Discounts', '−' + ctx.money(sale.offCents)) : '') + (sale.taxCents ? row('Sales tax', ctx.money(sale.taxCents)) : '') + row('Total', ctx.money(sale.totalCents), true) +
      (free && MAILED[sale.emailStatus] ? '<p class="meta">' + esc(MAILED[sale.emailStatus]) + '</p>' : '') + '</article>' +
      (record.said ? '<p class="note" role="status">' + esc(record.said) + '</p>' : '');
    if (record.form && live.length) return html + takeFormHtml(ctx);
    record.form = null;
    var off = record.state === 'ready' && !busy ? '' : ' disabled';
    return html + '<div class="event-actions">' +
      (record.body.mayTakeBack && live.length ? '<button type="button" class="big" data-act="pos-sales-free-take"' + off + '>Take back</button>' : '') +
      (free && sale.status === 'done' && MAILED[sale.emailStatus] ? '<button type="button" class="big" data-act="pos-sales-free-mail"' + off + '>' + (record.mailing ? 'Sending…' : 'Email the family again') + '</button>' : '') + '</div>' +
      (!record.body.mayTakeBack && live.length ? '<p class="meta">Only a person on the list "Who may give by hand and take back" can take this back. An owner changes that list on Inventory.</p>' : '');
  }

  function sendTakeBack(ctx, shop) {
    var mine = record;
    var f = mine.form;
    if (!f || f.busy) return;
    readTake();
    var live = liveUses();
    var picked = live.filter(function (use) { return live.length === 1 || f.lines[use.stockLine]; });
    var reason = String(f.reason || '').replace(/\s+/g, ' ').trim();
    f.message = !picked.length ? 'Choose what to take back.' : reason.length < 3 || reason.length > 200 ? 'Type a reason of 3 to 200 letters.' : '';
    if (f.message) { ctx.render(); return; }
    f.busy = true;
    ctx.render();
    ctx.api('/v1/pro-shop/discounts/sales/' + encodeURIComponent(mine.key) + '/void', { method: 'POST', body: {
      reason: reason, restock: f.restock === true, stockLines: picked.map(function (use) { return use.stockLine; }),
    } }).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      f.busy = false;
      if (res.ok && res.body && res.body.on === true) {
        // The server says what happened to each piece.
        mine.said = res.body.message || 'Taken back.';
        changed();
        shop.stockChanged();
        if (shop.discountsChanged) shop.discountsChanged();
        if (record === mine) loadRecord(ctx, mine.key, mine.back);
      } else if (res.status === 403) {
        // This login is no longer on the list of who may take back. The record is read again, so the button goes.
        mine.said = messageOf(res, 'Nothing was changed.');
        if (shop.discountsChanged) shop.discountsChanged();
        if (record === mine) loadRecord(ctx, mine.key, mine.back);
      } else if (res.status >= 400 && res.status < 500) {
        f.unsure = false;
        f.message = messageOf(res, 'Nothing was changed.');
      } else {
        f.unsure = true;
        f.message = 'The connection dropped, so this may or may not be taken back. Tap the button again. It will not happen twice.';
      }
      ctx.render();
    });
  }

  function mailAgain(ctx) {
    var mine = record;
    if (mine.mailing) return;
    mine.mailing = true;
    mine.said = '';
    mine.mailKey = mine.mailKey || newKey();
    ctx.render();
    ctx.api('/v1/pro-shop/discounts/sales/' + encodeURIComponent(mine.key) + '/email', { method: 'POST', body: { sendKey: mine.mailKey } }).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      mine.mailing = false;
      if (res.ok && res.body && res.body.on === true) {
        // A clear answer. The next send is a new one.
        mine.mailKey = '';
        mine.said = res.body.message || '';
        if (record === mine && res.body.email === 'sent') { var said = mine.said; loadRecord(ctx, mine.key, mine.back); record.said = said; }
      } else {
        mine.said = res.status >= 400 && res.status < 500 ? messageOf(res, 'Nothing was sent.')
          : 'The connection dropped, so the email may or may not have gone out. Tap the button again. It will not be sent twice.';
      }
      ctx.render();
    });
  }

  function recordHandle(act, el, ctx, shop) {
    if (act === 'pos-sales-free') {
      form = null;
      loadRecord(ctx, el.getAttribute('data-key') || '', el.getAttribute('data-ref') || '');
      if (root.scrollTo) root.scrollTo(0, 0);
    } else if (!record || (record.form && record.form.busy) || record.mailing) return true;
    else if (act === 'pos-sales-free-back') {
      // Something may have been taken back, so the sale it came from is read again.
      var ref = record.back;
      record = null;
      if (ref && opened && opened.ref === ref) loadSale(ctx, ref);
    }
    else if (act === 'pos-sales-free-again') loadRecord(ctx, record.key, record.back);
    else if (act === 'pos-sales-free-take') {
      if (record.state === 'ready' && record.body && record.body.mayTakeBack && liveUses().length) {
        var lines = {};
        liveUses().forEach(function (use) { lines[use.stockLine] = true; });
        record.said = '';
        record.form = { reason: '', restock: false, lines: lines, busy: false, unsure: false, message: '' };
      }
    }
    else if (act === 'pos-sales-free-cancel') {
      var unsure = record.form && record.form.unsure;
      record.form = null;
      if (unsure) { changed(); loadRecord(ctx, record.key, record.back); }
    }
    else if (act === 'pos-sales-free-send') { sendTakeBack(ctx, shop); return true; }
    else if (act === 'pos-sales-free-mail') { mailAgain(ctx); return true; }
    ctx.render();
    return true;
  }

  function tillHtml(ctx, shop) {
    var esc = ctx.esc;
    var day = tillDay || today();
    var params = new URLSearchParams({ day: day });
    if (scope(ctx)) params.set('locationId', scope(ctx));
    read(ctx, till, '/v1/pro-shop/sales/till?' + params.toString(), 'The totals did not load.', function (body) { return Array.isArray(body.types); }, function (next) { till = next; });
    var head = '<div class="split"><h2>Close the till</h2><label class="till-day">Day<input id="pos-till-day" type="date" max="' + today() + '" value="' + esc(typed('pos-till-day', day)) + '"></label></div>' +
      '<p class="meta">' + esc(scope(ctx) ? shop.schoolName(scope(ctx)) : 'All your schools together. Pick one school at the top to close its till.') + '</p>';
    var body = '';
    if (till.state === 'loading') body = '<p class="quiet" role="status">Adding up the day.</p>';
    else if (till.state === 'error') body = '<p class="note" role="alert">' + esc(till.message) + ' <button type="button" class="textbtn" data-act="pos-sales-reload">Try again</button></p>';
    else {
      body = '<div class="till-grid">' + till.body.types.map(function (row) {
        var facts = [row.sales + (row.sales === 1 ? ' sale' : ' sales') + ' ' + ctx.money(row.soldCents)];
        if (row.refundedCents) facts.push('Given back ' + ctx.money(row.refundedCents));
        if (row.otherCents) facts.push((row.otherCents > 0 ? 'Other payments ' : 'Other money given back ') + ctx.money(Math.abs(row.otherCents)));
        return '<div class="till-type"><span class="meta">' + esc(HOW[row.method]) + '</span><strong class="tabular">' + esc(ctx.money(row.netCents)) + '</strong>' +
          facts.map(function (fact) { return '<span class="meta">' + esc(fact) + '</span>'; }).join('') + '</div>';
      }).join('') + '</div>' +
        '<p class="meta">Count the cash and checks against these. Money already in the drawer when the day began is not included.' +
        (till.body.types.some(function (row) { return row.otherCents; }) ? ' Other payments are cash and checks taken outside the register, such as tuition.' : '') + '</p>';
    }
    return '<section class="card" aria-label="Close the till">' + head + body + '</section>';
  }

  function listQuery(ctx) {
    // Another school's list starts at its first page.
    if (filters.school !== scope(ctx)) { filters.school = scope(ctx); filters.offset = 0; }
    var params = new URLSearchParams();
    ['from', 'to', 'method', 'q'].forEach(function (name) { if (filters[name]) params.set(name, filters[name]); });
    if (scope(ctx)) params.set('locationId', scope(ctx));
    params.set('limit', String(PAGE));
    params.set('offset', String(filters.offset));
    return params.toString();
  }

  function filterHtml(ctx) {
    var esc = ctx.esc;
    function field(name, label, type) {
      return '<label>' + label + '<input id="pos-sales-' + name + '" type="' + type + '" value="' + esc(typed('pos-sales-' + name, filters[name])) + '" autocomplete="off"></label>';
    }
    var picked = typed('pos-sales-method', filters.method);
    return '<div class="card tx-filters"><div class="tx-filter-grid">' + field('from', 'From', 'date') + field('to', 'To', 'date') +
      '<label>Paid with<select id="pos-sales-method">' + [['', 'Anything'], ['cash', 'Cash'], ['check', 'Check'], ['card', 'Card'], ['bank', 'Bank account'], ['free', 'No charge'], ['gymdesk', 'GymDesk sales']].map(function (row) {
        return '<option value="' + row[0] + '"' + (picked === row[0] ? ' selected' : '') + '>' + row[1] + '</option>';
      }).join('') + '</select></label>' + field('q', 'Buyer, item, or last four', 'search') + '</div>' +
      '<div class="tx-filter-actions"><button type="button" class="big primary" data-act="pos-sales-filter">Search</button>' +
      '<button type="button" class="textbtn" data-act="pos-sales-clear">Clear</button></div></div>';
  }

  function rowHtml(ctx, shop, row) {
    var esc = ctx.esc;
    var gymdesk = row.source !== 'crm';
    var label = String(row.methodLabel || (gymdesk ? 'GymDesk' : ''));
    if (row.last4 && label.indexOf(row.last4) < 0) label += ' ending ' + row.last4;
    if (row.payerName) label += ', paid by ' + row.payerName;
    var facts = [shop.showWhen(row.soldOn), shop.schoolName(row.locationId), label, row.soldBy ? 'Sold by ' + row.soldBy : ''].filter(Boolean).join(' · ');
    var more = [row.taxCents ? 'Sales tax ' + ctx.money(row.taxCents) : '', !row.refundedCents ? '' : row.refundedCents >= row.totalCents ? 'Refunded' : 'Partly refunded (' + ctx.money(row.refundedCents) + ' given back)',
      gymdesk && row.status && row.status !== 'paid' ? row.status.charAt(0).toUpperCase() + row.status.slice(1) : ''].filter(Boolean).join(' · ');
    var total = row.totalCents == null ? row.amountCents : row.totalCents;
    return '<div class="card tx-live"><div class="split"><strong>' + esc([row.buyerName, row.itemName].filter(Boolean).join(' · ')) + '</strong><strong class="tabular">' + esc(ctx.money(total || 0)) + '</strong></div>' +
      '<div class="meta">' + esc(facts) + '</div>' + (more ? '<div class="meta">' + esc(more) + '</div>' : '') + discountLine(ctx, row) +
      (row.waitingCents ? '<p class="note">' + esc(row.waitingNote || 'A refund of ' + ctx.money(row.waitingCents) + ' has no clear answer yet.') + '</p>' : '') +
      (row.paymentRef ? '<button type="button" class="textbtn" data-act="pos-sales-open" data-ref="' + esc(row.paymentRef) + '">Open sale</button>'
        // A free sale has no payment to open. Its discount record is what there is to see.
        : row.discount && row.discount.saleKey ? '<button type="button" class="textbtn" data-act="pos-sales-free" data-key="' + esc(row.discount.saleKey) + '">Open sale</button>' : '') + '</div>';
  }

  function listHtml(ctx, shop) {
    var esc = ctx.esc;
    read(ctx, list, '/v1/pro-shop/sales?' + listQuery(ctx), 'The sales did not load.', function (body) { return Array.isArray(body.sales); }, function (next) { list = next; });
    var html = '<h2>Sales</h2><p class="meta">Register sales, and sales brought over from GymDesk.</p>' + filterHtml(ctx);
    if (list.state === 'loading') return html + '<p class="quiet" role="status">Loading sales.</p>';
    if (list.state === 'error') return html + '<p class="note" role="alert">' + esc(list.message) + ' <button type="button" class="textbtn" data-act="pos-sales-reload">Try again</button></p>';
    var body = list.body;
    html += (body.openReturns || []).map(function (row) {
      return '<div class="note pos-open-sale"><div><strong>Refund to finish.</strong> ' + esc(row.items) + ' · ' + esc(shop.schoolName(row.locationId)) + '. ' +
        (row.gaveBack ? 'The money went back, but the stock did not update.' : !row.amountCents ? 'The stock did not update.' : row.unclear ? esc(ctx.money(row.amountCents)) + ' may or may not have gone back. Settle it under Billing, Charges to check.'
          : 'No money is recorded as given back yet. Open the sale to check it.') +
        '</div><button type="button" class="textbtn" data-act="pos-sales-open" data-ref="' + esc(row.paymentRef) + '">Open sale</button></div>';
    }).join('');
    html += '<p class="meta">' + esc(Number(body.total).toLocaleString('en-US')) + (body.total === 1 ? ' sale' : ' sales') +
      (body.totalCents == null ? '' : ' · ' + esc(ctx.money(body.totalCents)) + ' before refunds') + (list.busy ? ' · Checking for new sales' : '') + '</p>';
    html += body.sales.length ? body.sales.map(function (row) { return rowHtml(ctx, shop, row); }).join('') : '<p class="empty-state">No sales match.</p>';
    if (body.total > PAGE) {
      var last = filters.offset + body.sales.length;
      html += '<div class="tx-summary"><button type="button" class="big" data-act="pos-sales-page" data-offset="' + Math.max(0, filters.offset - PAGE) + '"' + (filters.offset ? '' : ' disabled') + '>Newer</button>' +
        '<span class="meta">' + (filters.offset + 1) + ' to ' + last + ' of ' + esc(Number(body.total).toLocaleString('en-US')) + '</span>' +
        '<button type="button" class="big" data-act="pos-sales-page" data-offset="' + (filters.offset + PAGE) + '"' + (last < body.total ? '' : ' disabled') + '>Older</button></div>';
    }
    return html;
  }

  function receiptHtml(ctx, shop, sale) {
    var esc = ctx.esc;
    function row(label, cents, strong) {
      var tag = strong ? 'strong' : 'span';
      return '<div class="split"><' + tag + '>' + esc(label) + '</' + tag + '><' + tag + ' class="tabular">' + esc(ctx.money(cents)) + '</' + tag + '></div>';
    }
    var label = sale.methodLabel + (sale.last4 && sale.methodLabel.indexOf(sale.last4) < 0 ? ' ending ' + sale.last4 : '') + (sale.payerName ? ', paid by ' + sale.payerName : '');
    // Cash and checks are saved with a note that repeats the items.
    var names = sale.lines.map(function (line) { return line.description + count(line.qty); }).join(', ');
    var given = sale.totalCents - sale.leftCents - sale.waitingCents;
    return '<article class="card pos-receipt" aria-label="Receipt"><h2>Receipt ' + esc(sale.receiptNumber) + '</h2>' +
      '<p>' + esc([sale.buyerName, shop.schoolName(sale.locationId), label].join(' · ')) + '</p>' +
      '<p class="meta">' + esc(shop.showWhen(sale.soldOn) + (sale.soldBy ? ' · Sold by ' + sale.soldBy : '')) + '</p>' +
      sale.lines.map(function (line) {
        return row(line.description + count(line.qty), line.amountCents) +
          (line.discountName ? '<div class="meta">' + esc(line.discountName + ' −' + ctx.money(line.discountCents) + '. Was ' + ctx.money(line.wasCents) + '.') + '</div>' : '');
      }).join('') +
      (sale.taxCents ? row('Sales tax', sale.taxCents) : '') + (sale.feeCents ? row('Card fee', sale.feeCents) : '') + row('Total', sale.totalCents, true) +
      (sale.taxCents == null ? '<p class="meta">The sales tax on this sale was not saved apart from the price.</p>' : '') +
      (given ? row('Given back', -given) : '') +
      (sale.waitingCents ? '<p class="note">' + esc(sale.waitingNote || 'A refund of ' + ctx.money(sale.waitingCents) + ' has no clear answer yet. Settle it under Billing, Charges to check.') + '</p>' : '') +
      (sale.note && sale.note !== names.slice(0, 300) ? '<p class="meta">' + esc(sale.note) + '</p>' : '') + '</article>';
  }

  function historyHtml(ctx, shop, sale) {
    if (!sale.returns.length) return '';
    var esc = ctx.esc;
    return '<section class="card" aria-label="Returns"><h2>Returns</h2>' + sale.returns.map(function (row) {
      var what = [row.items, row.newItem ? 'swapped for ' + row.newItem : '', row.items ? (row.keptPickup ? 'the family still picks it up' : row.offOrders ? 'came off Orders' : row.restock ? 'put back in stock' : 'not put back in stock') : ''].filter(Boolean).join(', ');
      return '<div class="split"><span><strong>' + esc(BACK[row.kind] || row.kind) + (row.status === 'open' ? ' (not finished)' : '') + '</strong><div class="meta">' +
        esc([shop.showWhen(row.on), row.by, what].filter(Boolean).join(' · ')) + '</div></span>' + (row.amountCents ? '<strong class="tabular">' + esc(ctx.money(row.amountCents)) + '</strong>' : '') + '</div>';
    }).join('') + '</section>';
  }

  /** The price and tax of what is chosen, worked out the way the server does. The server checks it again. */
  function refundCents(sale, picks) {
    var units = {};
    sale.held.forEach(function (piece) { if (picks[piece.id]) units[piece.lineNo] = (units[piece.lineNo] || 0) + picks[piece.id]; });
    var cents = Object.keys(units).reduce(function (sum, lineNo) {
      var line = sale.lines.filter(function (row) { return row.lineNo === Number(lineNo); })[0];
      var part = function (qty) { return Math.floor(line.totalCents * qty / line.qty); };
      return sum + part(line.refundedQty + units[lineNo]) - part(line.refundedQty);
    }, 0);
    return Math.min(cents, sale.leftCents);
  }

  function readRefund(sale) {
    var values = form.values;
    sale.held.forEach(function (piece, index) {
      values.picks[piece.id] = Number(typed('pos-back-qty-' + index, values.picks[piece.id] || 0));
      ['cancel', 'keep'].forEach(function (answer) {
        var node = document.getElementById('pos-back-order-' + index + '-' + answer);
        if (node && node.checked) values.orders[piece.id] = answer;
      });
    });
    values.reason = typed('pos-back-reason', values.reason).trim();
    var box = document.getElementById('pos-back-stock');
    if (box) values.restock = box.checked;
  }

  function stockBox(sale, values) {
    // Nothing of an app order can come back while all of it still waits for pickup.
    if (fromApp(sale) && !sale.held.some(function (piece) { return piece.qty > (piece.owed || 0); })) return '';
    return '<label class="check-row"><input type="checkbox" id="pos-back-stock"' + (values.restock ? ' checked' : '') + '> Put what came back on the shelf</label>' +
      '<p class="meta">' + (sale.stockSaved === false ? 'The CRM has no stock record for this sale. Turn this on only if the piece was counted off the shelf when it sold. ' : '') +
      'Leave this off if it is worn or damaged. ' + (fromApp(sale) ? 'This is only for pieces the family already picked up.' : 'Pieces still on Orders come off Orders instead.') + '</p>';
  }

  /** Every refund of an app order asks: the family has not picked this piece up, so does the pickup stay? */
  function pickupHtml(ctx, sale, piece, index, values) {
    if (!waits(sale, piece) || !values.picks[piece.id]) return '';
    var name = 'pos-back-order-' + index;
    function choice(answer, text) {
      return '<label class="check-row"><input type="radio" name="' + name + '" id="' + name + '-' + answer + '" value="' + answer + '"' + (values.orders[piece.id] === answer ? ' checked' : '') + '> ' + text + '</label>';
    }
    return '<div role="radiogroup" aria-labelledby="' + name + '-ask"><p id="' + name + '-ask"><strong>' + ctx.esc(firstName(sale)) + ' has not picked this up yet. What happens to the pickup?</strong></p>' +
      choice('cancel', 'Cancel the pickup. It stays on the shelf to sell.') + choice('keep', 'Keep the pickup. The family still gets it.') + '</div>';
  }

  /** What was answered for the chosen pieces of an app order that still wait for pickup. */
  function pickupAnswers(sale, values) {
    var out = { cancel: [], keep: [] };
    sale.held.forEach(function (piece) {
      var back = values.picks[piece.id] || 0;
      if (back && waits(sale, piece)) out[values.orders[piece.id] === 'keep' ? 'keep' : 'cancel'].push(thing(piece) + count(Math.min(back, piece.owed)));
    });
    return out;
  }

  /** What happens to the pieces. One still on Orders never reached the family, so nothing is shelved. */
  function shelfText(sale, values) {
    if (fromApp(sale)) {
      var said = pickupAnswers(sale, values);
      var one = said.cancel.length + said.keep.length === 1;
      return (!said.cancel.length ? '' : one ? 'The pickup is canceled. It stays on the shelf to sell. ' : 'Pickup canceled: ' + said.cancel.join(', ') + '. It stays on the shelf to sell. ') +
        (!said.keep.length ? '' : one ? 'The pickup is kept. The family still gets it. ' : 'Pickup kept: ' + said.keep.join(', ') + '. The family still gets it. ') +
        (!handedBack(sale, values.picks) ? '' : values.restock ? 'What came back goes on the shelf. ' : 'What came back does not go on the shelf. ');
    }
    var owed = 0;
    var handed = 0;
    sale.held.forEach(function (piece) {
      var back = values.picks[piece.id] || 0;
      var waiting = Math.min(back, piece.owed || 0);
      owed += waiting;
      handed += back - waiting;
    });
    if (!handed) return 'It comes off Orders. Nothing goes back on the shelf. ';
    return (owed ? owed + (owed === 1 ? ' comes' : ' come') + ' off Orders. ' : '') + (values.restock ? (owed ? 'The rest goes back on the shelf. ' : 'They go back on the shelf. ') : 'They do not go back on the shelf. ');
  }

  function alertHtml(ctx) { return form.message ? '<p class="note" role="alert">' + ctx.esc(form.message) + '</p>' : ''; }

  function buttons(act, label, busyLabel, extra) {
    return '<div class="pipe-actions"><button type="button" class="big primary" data-act="' + act + '"' + (form.busy ? ' disabled' : '') + '>' + (form.busy ? busyLabel : label) + '</button>' + (extra || '') +
      '<button type="button" class="ghost" data-act="pos-sales-close"' + (form.busy ? ' disabled' : '') + '>' + (form.unsure ? 'Close' : 'Cancel') + '</button></div>';
  }

  function refundHtml(ctx, sale) {
    var esc = ctx.esc;
    var values = form.values;
    if (form.step === 'edit') {
      readRefund(sale);
      return '<h2>Refund items</h2>' + sale.held.map(function (piece, index) {
        var opts = '';
        for (var qty = 0; qty <= piece.qty; qty += 1) opts += '<option value="' + qty + '"' + (values.picks[piece.id] === qty ? ' selected' : '') + '>' + qty + '</option>';
        return '<div class="split"><span>' + esc(thing(piece)) + (piece.owed ? '<div class="meta">' + piece.owed + (fromApp(sale) ? ' not picked up yet' : ' still on Orders') + '</div>' : '') + '</span>' +
          '<label class="back-qty">' + (waits(sale, piece) ? 'Refund' : 'Came back') + '<select id="pos-back-qty-' + index + '">' + opts + '</select></label></div>' + pickupHtml(ctx, sale, piece, index, values);
      }).join('') + stockBox(sale, values) +
        '<label>Reason<input id="pos-back-reason" maxlength="200" autocomplete="off" value="' + esc(values.reason) + '"></label>' + alertHtml(ctx) + buttons('pos-sales-review', 'Next', '');
    }
    var byHand = sale.method === 'cash' || sale.method === 'check';
    var amount = ctx.money(values.cents);
    var names = sale.held.filter(function (piece) { return values.picks[piece.id]; }).map(function (piece) { return thing(piece) + count(values.picks[piece.id]); }).join(', ');
    return '<h2>Refund items</h2><p><strong>' + esc(!values.cents ? 'Record these as returned?' : byHand ? 'Record ' + amount + ' given back?' : 'Give back ' + amount + ' to ' + (sale.payerName ? sale.payerName + '’s ' : '') + sale.methodLabel + '?') + '</strong></p>' +
      '<p class="meta">' + esc(names + '. ' + shelfText(sale, values) + values.reason) + '</p>' +
      (!values.cents ? '<p class="meta">The money for this sale was already given back, so none moves now.</p>' : byHand ? '<p class="meta">This only records it. Hand over the money yourself.</p>'
        : values.cents === sale.totalCents ? '<p class="meta">If the sale has not settled yet, the charge is canceled instead.</p>' : '') + alertHtml(ctx) +
      buttons('pos-sales-refund', !values.cents ? 'Record return' : byHand ? 'Record it' : 'Refund now', 'Sending…',
        // Once it was sent and not answered, a changed request would be a second refund.
        form.unsure ? '' : '<button type="button" class="ghost" data-act="pos-sales-back"' + (form.busy ? ' disabled' : '') + '>Back</button>');
  }

  function priceOf(sale, piece) {
    if (piece.priceCents != null) return piece.priceCents;
    var line = sale.lines.filter(function (row) { return row.lineNo === piece.lineNo; })[0];
    return Math.round(line.amountCents / line.qty);
  }

  function readExchange(sale) {
    var values = form.values;
    if (form.busy || form.unsure) return;
    var from = typed('pos-swap-from', values.from);
    if (from !== values.from) { values.from = from; values.qty = 1; values.to = ''; }
    else {
      values.qty = Number(typed('pos-swap-qty', values.qty)) || 1;
      values.to = typed('pos-swap-to', values.to);
    }
    var box = document.getElementById('pos-back-stock');
    if (box) values.restock = box.checked;
  }

  function exchangeHtml(ctx, shop, sale) {
    var esc = ctx.esc;
    readExchange(sale);
    var values = form.values;
    var lock = form.busy || form.unsure ? ' disabled' : '';
    var piece = sale.held.filter(function (row) { return row.id === values.from; })[0] || sale.held[0];
    values.from = piece.id;
    var price = priceOf(sale, piece);
    var choices = shop.choices(sale.locationId).filter(function (row) { return row.priceCents === price && !(row.itemId === piece.itemId && row.variant === piece.variant); });
    var qty = '';
    for (var n = 1; n <= piece.qty; n += 1) qty += '<option' + (values.qty === n ? ' selected' : '') + '>' + n + '</option>';
    return '<h2>Exchange an item</h2><div class="inv-grid"><label>They bring back<select id="pos-swap-from"' + lock + '>' + sale.held.map(function (row) {
      return '<option value="' + esc(row.id) + '"' + (row.id === values.from ? ' selected' : '') + '>' + esc(thing(row)) + '</option>';
    }).join('') + '</select></label><label>How many<select id="pos-swap-qty"' + lock + '>' + qty + '</select></label></div>' +
      '<label>They take<select id="pos-swap-to"' + lock + '><option value="">Choose one</option>' + choices.map(function (row) {
        var key = row.itemId + '|' + row.variant;
        return '<option value="' + esc(key) + '"' + (key === values.to ? ' selected' : '') + '>' + esc(thing(row) + (row.here == null ? '' : ' (' + row.here + ' here)')) + '</option>';
      }).join('') + '</select></label>' +
      '<p class="meta">Items at the same price, ' + esc(ctx.money(price)) + ', are listed. For a different price, refund the old item, then ring up the new one. If the shelf is out, the new item goes on Orders.</p>' +
      stockBox(sale, values) + alertHtml(ctx) + buttons('pos-sales-exchange', 'Exchange', 'Saving…');
  }

  function emailHtml(ctx) {
    form.values.email = typed('pos-mail-to', form.values.email);
    return '<h2>Email the receipt</h2><label>Send to<input id="pos-mail-to" type="email" maxlength="120" autocomplete="off" value="' + ctx.esc(form.values.email) + '"></label>' + alertHtml(ctx) +
      buttons('pos-sales-email', 'Send receipt', 'Sending…');
  }

  function saleHtml(ctx, shop) {
    var esc = ctx.esc;
    var back = '<button type="button" class="textbtn" data-act="pos-sales-list"' + (form && form.busy ? ' disabled' : '') + '>Back to sales</button>';
    var sale = opened.sale;
    if (!sale) {
      return back + (opened.state === 'loading' ? '<p class="quiet" role="status">Loading the sale.</p>'
        : '<p class="note" role="alert">' + esc(opened.message) + ' <button type="button" class="textbtn" data-act="pos-sales-open" data-ref="' + esc(opened.ref) + '">Try again</button></p>');
    }
    var html = back + receiptHtml(ctx, shop, sale);
    var ready = opened.state === 'ready';
    // Someone else returned everything while this form was open.
    if (form && form.step === 'edit' && form.kind !== 'email' && !sale.held.length) form = null;
    if (form) {
      var body = form.step === 'done' || form.step === 'unclear'
        ? alertHtml(ctx) + '<div class="pipe-actions">' + (form.kind === 'refund' && form.step === 'done' ? '<button type="button" class="big" data-act="pos-sales-again">Ring up another item</button>' : '') +
          '<button type="button" class="ghost" data-act="pos-sales-close">Close</button></div>'
        : form.kind === 'refund' ? refundHtml(ctx, sale) : form.kind === 'exchange' ? exchangeHtml(ctx, shop, sale) : emailHtml(ctx);
      return html + '<section class="card inv-form sale-form" aria-label="' + (form.kind === 'refund' ? 'Refund' : form.kind === 'exchange' ? 'Exchange' : 'Email receipt') + '">' + body + '</section>' + historyHtml(ctx, shop, sale);
    }
    var off = ready ? '' : ' disabled';
    html += (sale.stockWaiting ? '<p class="note">Stock did not change for this sale yet. It is listed under Sales to finish.</p>' : '') +
      '<div class="event-actions">' +
      (sale.canEmail ? '<button type="button" class="big" data-act="pos-sales-form" data-kind="email"' + off + '>Email receipt</button>' : '') +
      (sale.held.length && sale.canRefund ? '<button type="button" class="big" data-act="pos-sales-form" data-kind="refund"' + off + '>' + (sale.leftCents ? 'Refund items' : 'Return items to the shelf') + '</button>' : '') +
      (sale.held.length && sale.leftCents ? '<button type="button" class="big" data-act="pos-sales-form" data-kind="exchange"' + off + '>Exchange an item</button>' : '') +
      (sale.discounts && sale.discounts.length && sale.saleKey ? '<button type="button" class="big" data-act="pos-sales-free" data-key="' + esc(sale.saleKey) + '" data-ref="' + esc(sale.paymentRef) + '"' + off + '>Discounts on this sale</button>' : '') + '</div>' +
      ((sale.held.length || (sale.itemsSaved === false && sale.leftCents)) && sale.refundNote ? '<p class="meta">' + esc(sale.refundNote) + '</p>' : '') +
      (sale.held.some(function (piece) { return piece.owed; }) ? '<p class="meta">' + (fromApp(sale) ? 'Not picked up yet: ' : 'Still on Orders: ') + esc(sale.held.filter(function (piece) { return piece.owed; }).map(function (piece) { return thing(piece) + count(piece.owed); }).join(', ')) + '.</p>' : '');
    return html + historyHtml(ctx, shop, sale);
  }

  /** shop: what the Pro Shop page lends this one. See salesPage in pos-desk.js. */
  function page(ctx, shop) {
    if (record) return '<section class="pos-sales" aria-label="Discount record">' + recordHtml(ctx, shop) + '</section>';
    if (opened) return '<section class="pos-sales" aria-label="Sale">' + saleHtml(ctx, shop) + '</section>';
    return '<section class="pos-sales" aria-label="Sales">' + shop.unfinishedHtml() + tillHtml(ctx, shop) + listHtml(ctx, shop) + '</section>';
  }

  function review(ctx) {
    var sale = opened.sale;
    readRefund(sale);
    var values = form.values;
    var any = sale.held.some(function (piece) { return values.picks[piece.id]; });
    var noAnswer = sale.held.some(function (piece) { return values.picks[piece.id] && waits(sale, piece) && !values.orders[piece.id]; });
    values.cents = refundCents(sale, values.picks);
    form.message = !any ? (fromApp(sale) ? 'Choose what to refund.' : 'Choose what came back.') : noAnswer ? 'Choose what happens to the pickup first. Nothing was given back.' : !values.reason ? 'Enter a reason.' : '';
    if (!form.message) form.step = 'confirm';
    ctx.render();
  }

  /** These say the first try never happened either. Any other refusal says nothing about it. */
  var CLEAR = ['refund_refused', 'request_reused', 'amount_changed', 'already_returned', 'bad_qty', 'already_refunded', 'price_differs', 'item_not_found', 'bad_variant', 'same_item', 'not_settled', 'refunds_off', 'ask_order'];

  /** Send the open form. The same request number goes again after a dropped connection, so nothing happens twice. */
  function send(ctx, shop, path, body, done) {
    if (form.busy) return;
    var mine = form;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/pro-shop/sales/' + encodeURIComponent(opened.ref) + path, { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      var answer = (res && res.body) || {};
      var code = answer.error && answer.error.code;
      var refused = res && res.status >= 400 && res.status < 500;
      if (res && res.ok && done(answer)) mine.step = 'done';
      else if (code === 'refund_unconfirmed' || code === 'already_voided') {
        mine.step = 'unclear';
        mine.message = answer.error.message;
        if (root.CrmPaymentChecks) root.CrmPaymentChecks.readAgain();
      }
      else if (refused && (!mine.unsure || CLEAR.indexOf(code) >= 0)) {
        // A clear no. The next try is a new request.
        mine.unsure = false;
        mine.step = 'edit';
        mine.key = newKey();
        mine.message = messageOf(res, 'Nothing was changed.');
        if (code === 'amount_changed' || code === 'already_returned') { mine.values.picks = {}; loadSale(ctx, opened.ref); }
        // The piece turned out to wait for pickup, so the sale is read again and the question is drawn.
        if (code === 'ask_order') loadSale(ctx, opened.ref);
      } else {
        mine.unsure = true;
        mine.message = refused
          ? messageOf(res, 'That did not work.') + ' The first try may still have gone through. Press the button again to find out. It will not happen twice.'
          : 'The connection dropped, so it may or may not have gone through. Press the button again to find out. It will not happen twice.';
      }
      if (mine.step === 'done' || mine.step === 'unclear') {
        changed();
        shop.stockChanged();
        loadSale(ctx, opened.ref);
      }
      ctx.render();
    });
  }

  function sendRefund(ctx, shop) {
    var sale = opened.sale;
    var mine = form;
    var said = fromApp(sale) ? pickupAnswers(sale, mine.values) : { cancel: [], keep: [] };
    send(ctx, shop, '/refund', {
      // Pieces of an app order that were never picked up cannot come back to the shelf.
      returnKey: form.key, expectedCents: form.values.cents, restock: fromApp(sale) ? form.values.restock && handedBack(sale, mine.values.picks) > 0 : form.values.restock,
      reason: form.values.reason, confirm: true,
      lines: sale.held.filter(function (piece) { return mine.values.picks[piece.id]; }).map(function (piece) {
        var line = { from: piece.id, qty: mine.values.picks[piece.id] };
        if (waits(sale, piece) && mine.values.orders[piece.id]) line.order = mine.values.orders[piece.id];
        return line;
      }),
    }, function (body) {
      if (!Number.isInteger(body.amountCents)) return false;
      var amount = ctx.money(body.amountCents);
      var how = body.refund && body.refund.type;
      mine.message = (how === 'recorded' ? amount + ' is recorded as given back. Hand it over now.' : how === 'void' ? 'The ' + amount + ' charge was canceled before it settled.'
        : how ? amount + ' was refunded. It can take a few days to reach the card or bank account.' : 'The return is recorded.') +
        (body.refund && body.refund.recorded === false ? ' The payment history is still catching up. Do not refund it again.' : '') +
        (body.refund && body.refund.receipt === 'sent' ? (how === 'void' ? ' An email about it was sent.' : ' A receipt was emailed.') : body.refund && body.refund.receipt === 'part_sent' ? ' One parent did not get the receipt email. The CRM tries again tomorrow morning.' : body.refund && body.refund.receipt === 'sending' ? ' The receipt email is still going out.' : body.refund && ['no_email', 'bounced', 'not_sent'].indexOf(body.refund.receipt) >= 0 ? ' No receipt was emailed, so tell the family yourself.' : '') +
        (body.stockDone ? (said.cancel.length ? ' The pickup is canceled.' : '') + (said.keep.length ? ' The family still picks it up.' : '')
          : ' The stock did not update. Open this sale again to finish it. Do not refund it again.');
      return true;
    });
  }

  function sendExchange(ctx, shop) {
    readExchange(opened.sale);
    var mine = form;
    var to = form.values.to.split('|');
    if (!form.values.to) { form.message = 'Choose what they take.'; ctx.render(); return; }
    send(ctx, shop, '/exchange', {
      returnKey: form.key, from: form.values.from, qty: form.values.qty, toItemId: to[0], toVariant: to.slice(1).join('|'), restock: form.values.restock,
    }, function (body) {
      if (body.exchanged !== true) return false;
      mine.message = 'Exchanged. The stock is updated.' + (body.toOrder ? ' The shelf was out, so ' + body.toOrder + ' went on Orders.' : '');
      return true;
    });
  }

  function sendEmail(ctx) {
    if (form.busy) return;
    var mine = form;
    mine.values.email = typed('pos-mail-to', mine.values.email).trim();
    if (!mine.values.email) { mine.message = 'Enter an email address.'; ctx.render(); return; }
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/pro-shop/sales/' + encodeURIComponent(opened.ref) + '/receipt', { method: 'POST', body: { sendKey: mine.key, email: mine.values.email } }).then(function (res) {
      mine.busy = false;
      var status = res && res.ok && res.body && res.body.receipt;
      if (status === 'sent') {
        mine.step = 'done';
        mine.message = 'The receipt was emailed to ' + mine.values.email + '.';
      } else {
        mine.message = status === 'off' ? 'Receipt emails are turned off. Nothing was sent.'
          : status === 'bounced' ? 'Email to that address comes back. Enter a different one.'
          : status === 'sending' ? 'The receipt is being sent right now. Look for it in a minute before you send another.'
          : status ? 'The receipt did not go out. Check the address and try again.'
            : messageOf(res, 'The connection dropped, so the receipt may or may not have gone out.');
      }
      ctx.render();
    });
  }

  function openForm(kind) {
    var sale = opened.sale;
    var first = sale.held[0];
    var picks = {};
    // One item is what came back. With several, staff say which.
    if (sale.held.length === 1 && first.qty === 1) picks[first.id] = 1;
    form = {
      kind: kind, key: newKey(), step: 'edit', busy: false, unsure: false, message: '',
      values: kind === 'email' ? { email: sale.email || '' } : { picks: picks, orders: {}, restock: sale.stockSaved !== false, reason: '', from: first.id, qty: 1, to: '', cents: 0 },
    };
  }

  /** Refund items, opened with one piece chosen and its pickup answer set. Nothing opens for a login that cannot refund. */
  function startRefund(sale, pick) {
    if (!sale.held.length || !sale.canRefund) return;
    // The piece is named by its line of the payment, or by its line on Orders: 'sale:<sale number>:<place from 0>'.
    var lineNo = Number(pick.lineNo) || (pick.orderKey ? Number(String(pick.orderKey).split(':').pop()) + 1 : 0);
    var piece = sale.held.filter(function (row) { return row.id === String(lineNo); })[0];
    openForm('refund');
    form.values.picks = {};
    if (!piece) return;
    form.values.picks[piece.id] = Math.min(piece.qty, piece.owed || piece.qty);
    if (waits(sale, piece)) form.values.orders[piece.id] = pick.order === 'keep' ? 'keep' : 'cancel';
  }

  /**
   * For "Refund and cancel" on Pro Shop, Orders: opens the sale of this payment with Refund items ready.
   * pick: { lineNo | orderKey, order: 'cancel' | 'keep' }. The caller shows the Sales tab. Nothing is sent
   * until staff go through the two steps of the form.
   */
  function openRefund(ctx, paymentRef, pick) {
    form = null;
    // A discount record left open would cover the sale, and the refund form with it.
    record = null;
    loadSale(ctx, paymentRef, pick || null);
    if (root.scrollTo) root.scrollTo(0, 0);
  }

  function handle(act, el, ctx, shop) {
    if (act.indexOf('pos-sales-free') === 0) return recordHandle(act, el, ctx, shop);
    if (record) return true;
    if (act === 'pos-sales-filter' || act === 'pos-sales-clear') {
      ['from', 'to', 'method', 'q'].forEach(function (name) {
        var node = document.getElementById('pos-sales-' + name);
        if (act === 'pos-sales-clear' && node) node.value = '';
        filters[name] = node ? node.value.trim() : '';
      });
      if (filters.from && filters.to && filters.to < filters.from) { ctx.toast('bad', 'The last date is before the first date.'); return true; }
      filters.offset = 0;
      changed();
    } else if (act === 'pos-sales-page') {
      filters.offset = Number(el.getAttribute('data-offset')) || 0;
    } else if (act === 'pos-sales-reload') {
      if (list && list.state === 'error') list = null;
      if (till && till.state === 'error') till = null;
    } else if (act === 'pos-sales-open') {
      form = null;
      loadSale(ctx, el.getAttribute('data-ref'));
      if (root.scrollTo) root.scrollTo(0, 0);
    } else if (!opened || (form && form.busy)) return true;
    else if (act === 'pos-sales-list') { opened = null; form = null; }
    else if (act === 'pos-sales-form') { if (opened.state === 'ready') openForm(el.getAttribute('data-kind')); }
    else if (!form) return true;
    else if (act === 'pos-sales-close') {
      if (form.unsure) { changed(); loadSale(ctx, opened.ref); }
      form = null;
    }
    else if (act === 'pos-sales-back') { form.step = 'edit'; form.message = ''; }
    else if (act === 'pos-sales-review') { review(ctx); return true; }
    else if (act === 'pos-sales-refund') { sendRefund(ctx, shop); return true; }
    else if (act === 'pos-sales-exchange') { sendExchange(ctx, shop); return true; }
    else if (act === 'pos-sales-email') { sendEmail(ctx); return true; }
    else if (act === 'pos-sales-again') { shop.sellTo(opened.sale); opened = null; form = null; }
    ctx.render();
    return true;
  }

  /** True when the page has to be drawn again for this change. */
  function onInput(target) {
    if (target.id === 'pos-till-day') { if (target.value) tillDay = target.value; return !!target.value; }
    // On an app order the pickup question shows under a piece once it is chosen.
    if (/^pos-back-qty-\d+$/.test(target.id || '')) return !!(opened && opened.sale && form && form.kind === 'refund' && form.step === 'edit' && fromApp(opened.sale));
    return target.id === 'pos-swap-from';
  }

  function reset() {
    filters = { from: '', to: '', method: '', q: '', offset: 0 };
    list = till = opened = form = record = null;
    tillDay = '';
  }

  /** True while the record of one free or discounted sale is the page. */
  function recordOpen() { return !!record; }

  root.CrmSalesDesk = { page: page, handle: handle, onInput: onInput, changed: changed, reset: reset, openRefund: openRefund, openFree: openFree, recordOpen: recordOpen };
})(typeof globalThis !== 'undefined' ? globalThis : window);
