/* Live payment history and refunds.
   Billing → Transactions and the member profile list the same rows, from
   GET /v1/billing/transactions. A refund is POST /v1/billing/payments/:ref/refund. The server
   works out what is left to give back and whether to refund or cancel the charge, and this
   page only says money went back when the server says so. */
(function (root) {
  var PAGE = 50;
  // It opens on this month. `days` is the button the dates came from, and empty when somebody typed them.
  var filters = { from: '', to: '', method: '', type: '', q: '', offset: 0, days: 'month', place: '', placeName: '', placeAt: '' };
  var DAYS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['month', 'This month'], ['last', 'Last month'], ['all', 'All dates']];
  var moreOpen = false;
  var list = null; // { key, at, state: 'loading' | 'ready' | 'error', busy, body, message }
  var pageShown = false;
  var refund = null; // { row, key, step: 'edit' | 'confirm' | 'refused' | 'done' | 'unclear', amount, reason, message, code, busy }
  var unanswered = {}; // refunds that were sent and not settled, by payment. Closing the window does not forget one.
  var mail = null; // { ref, about, key, email, message, busy, done }
  var controls = null; // { key, state, body, message }
  var savingControls = false;
  var history = null; // { key, state: 'loading' | 'ready' | 'hidden', open, detail: null | 'loading' | 'error' | report, body, message }

  var WENT_BACK = { refund: 'Refund', void: 'Canceled before it settled', return: 'Returned by the bank', chargeback: 'Card dispute' };
  var STATUS = { paid: 'Paid', approved: 'Paid', refunded: 'Refunded', partly_refunded: 'Partly refunded', declined: 'Declined', failed: 'Failed', void: 'Voided', voided: 'Voided' };
  var SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];

  function signedIn(ctx) { return ctx.live && ctx.api && ctx.token ? String(ctx.token() || '') : ''; }
  function messageOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function said(iso, how) { return iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC', year: 'numeric' }, how)) : ''; }
  function day(iso) { return said(iso, { month: 'short', day: 'numeric' }); }
  function month(key) { return said(key + '-01', { month: 'long' }); }
  function dollars(cents) { return (cents / 100).toFixed(2); }
  function centsOf(text) {
    var cleaned = String(text == null ? '' : text).replace(/[$,\s]/g, '');
    return /^\d+(\.\d{1,2})?$/.test(cleaned) ? Math.round(Number(cleaned) * 100) : null;
  }
  /** What is typed on the page now. The page is drawn again while people type. */
  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? node.value : saved;
  }
  function newKey() {
    var bytes = root.crypto.getRandomValues(new Uint8Array(16));
    return Array.prototype.map.call(bytes, function (byte) { return ('0' + byte.toString(16)).slice(-2); }).join('');
  }

  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); }
  function addDays(iso, days) { return new Date(Date.parse(iso + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10); }
  /** The first and last day of a button, on the school's calendar. */
  function datesOf(which) {
    var now = today();
    var first = now.slice(0, 8) + '01';
    if (which === 'today') return [now, now];
    if (which === 'yesterday') return [addDays(now, -1), addDays(now, -1)];
    if (which === 'week') return [addDays(now, -((new Date(now + 'T12:00:00Z').getUTCDay() + 6) % 7)), now];
    if (which === 'month') return [first, now];
    if (which === 'last') return [addDays(first, -1).slice(0, 8) + '01', addDays(first, -1)];
    return ['', ''];
  }
  /** A button's dates move with the calendar, so a page left open overnight is not a day behind. */
  function settleDates() {
    if (!filters.days) return;
    var dates = datesOf(filters.days);
    filters.from = dates[0];
    filters.to = dates[1];
  }
  /** What the filter holds now, in the boxes too. They keep what was typed while the page draws again. */
  function fill() {
    ['from', 'to', 'method', 'type', 'q'].forEach(function (name) {
      var node = document.getElementById('tx-' + name);
      if (node) node.value = filters[name];
    });
  }

  function query(ctx) {
    settleDates();
    var params = new URLSearchParams();
    ['from', 'to', 'method', 'type', 'q'].forEach(function (name) { if (filters[name]) params.set(name, filters[name]); });
    var school = ctx.schoolId ? ctx.schoolId() : 'all';
    // A school or brand another page asked for. Picking a school at the top ends it.
    if (filters.place && !filters.placeAt) filters.placeAt = school;
    if (filters.place && filters.placeAt !== school) filters.place = filters.placeName = filters.placeAt = '';
    if (filters.place === 'lvlup' || filters.place === 'goninja') params.set('brand', filters.place);
    else if (SCHOOLS.indexOf(filters.place || school) >= 0) params.set('locationId', filters.place || school);
    return params;
  }

  function load(ctx) {
    var params = query(ctx);
    params.set('limit', String(PAGE));
    params.set('offset', String(filters.offset));
    var key = signedIn(ctx) + '|' + params.toString();
    var same = list && list.key === key;
    // Someone may have been charged since, so a list over a minute old is read again.
    if (same && Date.now() - list.at < 60000) return;
    var rows = same ? list.body : null;
    var mine = { key: key, at: Date.now(), state: rows ? 'ready' : 'loading', busy: true, body: rows, message: '' };
    list = mine;
    ctx.api('/v1/billing/transactions?' + params.toString()).then(function (res) {
      if (list !== mine) return;
      var ok = res && res.ok && res.body && Array.isArray(res.body.transactions);
      mine.busy = false;
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : messageOf(res, 'The payments did not load.');
      ctx.render();
    });
  }

  var PROBLEMS = { gymdesk_only: 'In GymDesk, not in the CRM', crm_only: 'In the CRM, not in GymDesk', other_person: 'The same bill under two people', different: 'Not the same in both', old_shop_row: 'Older shop sale with no matching order' };
  var KINDS = { paid: 'Paid', refunded: 'Refunded', pending: 'Not paid yet', other: 'Declined or canceled' };

  function historyPath(ctx, detail) {
    var school = ctx.schoolId ? ctx.schoolId() : 'all';
    var params = new URLSearchParams();
    if (SCHOOLS.indexOf(school) >= 0) params.set('locationId', school);
    if (detail) params.set('detail', '1');
    return '/v1/billing/gymdesk-history?' + params.toString();
  }

  /** Only an owner or a manager gets an answer. Everyone else sees nothing here. */
  function loadHistory(ctx) {
    var key = signedIn(ctx) + '|' + historyPath(ctx);
    if (history && history.key === key) return;
    var mine = { key: key, state: 'loading', open: false, detail: null, body: null, message: '' };
    history = mine;
    ctx.api(historyPath(ctx)).then(function (res) {
      if (history !== mine) return;
      var ok = res && res.ok && res.body && Array.isArray(res.body.schools);
      mine.state = ok ? 'ready' : 'hidden';
      mine.body = ok ? res.body : null;
      ctx.render();
    });
  }

  function loadHistoryDetail(ctx) {
    var mine = history;
    mine.detail = 'loading';
    ctx.render();
    ctx.api(historyPath(ctx, true)).then(function (res) {
      if (history !== mine) return;
      var ok = res && res.ok && res.body && res.body.report;
      mine.detail = ok ? res.body.report : 'error';
      mine.message = ok ? '' : messageOf(res, 'The check did not load.');
      ctx.render();
    });
  }

  function schoolName(ctx, id) { var school = ctx.school(id); return (school && school.name) || id; }

  /** What is still missing for one school, in plain words. */
  function historyLine(ctx, row) {
    function since(name, part) { return part.from ? name + ' from ' + day(part.from) : 'no ' + name; }
    if (row.completeThrough) return 'GymDesk history loaded through ' + day(row.completeThrough) + ' (' + since('payments', row.payments) + ', ' + since('shop sales', row.shop) + ')';
    if (!row.payments && !row.shop) return 'GymDesk history has not been loaded yet';
    var bits = [];
    function early(name, part) {
      if (part.earlier) bits.push(part.from ? 'the file starts on ' + day(part.from) + ' and the CRM has ' + part.earlier + ' ' + name + ' from before that' : 'the file is empty and the CRM has ' + part.earlier + ' ' + name);
    }
    if (!row.payments) bits.push('the payments file is not loaded');
    else {
      if (row.payments.notLoaded) bits.push(row.payments.notLoaded + ' payments could not be read');
      early('payments', row.payments);
    }
    if (!row.shop) bits.push('the shop sales file is not loaded');
    else {
      if (row.shop.missingList) bits.push('the ' + row.shop.missingList + ' shop sales are not loaded');
      if (row.shop.notLoaded) bits.push(row.shop.notLoaded + ' shop sales could not be read');
      early('shop sales', row.shop);
    }
    return 'GymDesk history is not complete: ' + bits.join(', ');
  }

  function section(ctx, title, count, shown, note, rows) {
    return '<h3>' + title + ' (' + ctx.esc(count.toLocaleString('en-US')) + ')</h3>' + (note ? '<p class="meta">' + note + '</p>' : '') +
      (rows.length ? rows.join('') : '<p class="quiet">None.</p>') + (count > shown ? '<p class="meta">The first ' + shown + ' are shown.</p>' : '');
  }

  function detailHtml(ctx, report) {
    var esc = ctx.esc;
    function line(title, cents, facts, button) {
      return '<div class="tx-check"><div class="split"><strong>' + esc(title) + '</strong><span class="tabular">' + esc(cents) + '</span></div><div class="meta">' + esc(facts.filter(Boolean).join(' · ')) + '</div>' + (button || '') + '</div>';
    }
    /** What the CRM does not have, or lists only as an older sale, is looked for by the person's name. */
    function find(row) {
      var name = row.problem === 'gymdesk_only' || row.problem === 'old_shop_row';
      var q = name ? row.name : row.invoice || row.transactionId || row.name;
      return q ? '<button type="button" class="textbtn" data-act="tx-history-find" data-q="' + esc(q) + '">' + (name ? 'Find this person’s payments' : 'Find this payment') + '</button>' : '';
    }
    function refs(row) { return [row.invoice && (row.problem === 'old_shop_row' ? row.invoice : 'Invoice or order ' + row.invoice), row.transactionId && 'Transaction ' + row.transactionId]; }
    function side(count, cents, back) { return count.toLocaleString('en-US') + ' · ' + ctx.money(cents) + (back ? ' · ' + ctx.money(back) + ' given back' : ''); }
    var off = report.months.filter(function (row) { return !row.same; });
    var things = off.length + report.differenceCount + report.unattachedCount + report.noPaymentCount;
    return '<p><strong>' + (things ? esc(things.toLocaleString('en-US')) + (things === 1 ? ' thing' : ' things') + ' to check' : 'Nothing to check') + '</strong></p>' + section(ctx, 'Months that do not match', off.length, off.length, 'Checked ' + report.months.length + ' monthly totals. Paid, refunded, and not paid yet are counted apart.', off.map(function (row) {
      return line(month(row.month) + ' · ' + (row.list === 'shop' ? 'Shop' : 'Payments') + ' · ' + KINDS[row.kind], '', [schoolName(ctx, row.locationId), 'GymDesk ' + side(row.gymdeskCount, row.gymdeskCents, row.gymdeskRefundedCents), 'CRM ' + side(row.crmCount, row.crmCents, row.crmRefundedCents)]);
    })) + section(ctx, 'Payments and orders to check', report.differenceCount, report.differences.length, '', report.differences.map(function (row) {
      return line(row.name || 'No name', ctx.money(row.cents), [PROBLEMS[row.problem] || row.problem, day(row.day), schoolName(ctx, row.locationId)].concat(refs(row), row.problem === 'different' ? ['GymDesk says ' + row.status, 'CRM says ' + row.crmStatus + ' ' + ctx.money(row.crmCents)] : [row.status]), find(row));
    })) + section(ctx, 'Not attached to a student or family', report.unattachedCount, report.unattached.length, 'A matching name is not enough to attach one, so a person has to look.', report.unattached.map(function (row) {
      return line(row.name || 'No name', ctx.money(row.cents), [day(row.day), schoolName(ctx, row.locationId)].concat(refs(row), [row.status]), find(row));
    })) + section(ctx, 'Current students with no payment', report.noPaymentCount, report.noPayment.length, '', report.noPayment.map(function (row) {
      return line(row.name || 'No name', '', [schoolName(ctx, row.locationId), row.status === 'hold' ? 'On hold' : 'Active', row.familyPaid ? 'Someone else in the family has paid' : 'Nobody in the family has paid'], row.memberId ? '<button type="button" class="textbtn" data-act="open-member" data-id="' + esc(row.memberId) + '" data-name="' + esc(row.name) + '">Open student</button>' : '');
    }));
  }

  function historyHtml(ctx) {
    var esc = ctx.esc;
    loadHistory(ctx);
    if (history.state !== 'ready' || !history.body.schools.length) return '';
    var schools = history.body.schools;
    var loaded = schools.some(function (row) { return row.payments || row.shop; });
    var html = '<div class="card tx-history">' + schools.map(function (row) {
      return '<div>' + (schools.length > 1 ? '<strong>' + esc(schoolName(ctx, row.locationId)) + '</strong> ' : '') + esc(historyLine(ctx, row)) + '</div>';
    }).join('');
    if (loaded) html += '<button type="button" class="textbtn" data-act="tx-history" aria-expanded="' + (history.open ? 'true' : 'false') + '">' + (history.open ? 'Hide the check' : 'Check against GymDesk') + '</button>';
    if (history.open) {
      html += history.detail === 'loading' ? '<p class="quiet" role="status">Checking.</p>'
        : history.detail === 'error' ? '<p class="note" role="alert">' + esc(history.message) + ' <button type="button" class="textbtn" data-act="tx-history-again">Try again</button></p>'
          : detailHtml(ctx, history.detail);
    }
    return html + '</div>';
  }

  function statusText(ctx, row) {
    if (row.type === 'credit') return row.creditCents < 0 ? 'Given back' : 'No money moved';
    if (row.type !== 'payment') return WENT_BACK[row.type] || row.type;
    if (row.status === 'partly_refunded') return 'Partly refunded (' + ctx.money(row.refundedCents) + ' given back)';
    return STATUS[row.status] || row.status;
  }

  function parts(ctx, row) {
    var bits = [];
    if (row.taxCents) bits.push('Sales tax ' + ctx.money(row.taxCents));
    if (row.feeCents) bits.push('Card fee ' + ctx.money(row.feeCents));
    return bits.join(' · ');
  }

  /** A walk-in's note starts with their name, and the title already has it. */
  function noteText(row) {
    var note = String(row.note || '');
    var said = 'Walk-in: ' + String(row.memberName || '').replace(/ \(walk-in\)$/, '');
    if (!/ \(walk-in\)$/.test(row.memberName || '') || note.indexOf(said) !== 0) return note;
    return note.slice(said.length).replace(/^ \(([^()]*)\)/, 'Email $1').replace(/^\. /, '');
  }

  function rowHtml(ctx, row, index, where) {
    var esc = ctx.esc;
    var school = ctx.school(row.locationId);
    var facts = [day(row.paidOn), where === 'list' ? (school && school.name) || row.locationId : '', row.payerName ? (row.type === 'payment' ? 'paid by ' : 'paid back to ') + row.payerName : '', row.method, statusText(ctx, row)].filter(Boolean).join(' · ');
    var more = [parts(ctx, row), row.invoiceNumber ? 'Invoice ' + row.invoiceNumber : '', row.transactionId ? 'Transaction ' + row.transactionId : '', noteText(row),
      row.source === 'gymdesk' && row.type === 'payment' && (row.status === 'paid' || row.status === 'approved') ? 'Taken in GymDesk, so refund it there' : ''].filter(Boolean).join(' · ');
    var title = where === 'list' ? [row.memberName || 'No name', row.description || row.kind].filter(Boolean).join(' · ') : row.description || row.kind || 'Payment';
    // The day is the heading above the row.
    if (where === 'list') facts = facts.replace(day(row.paidOn) + ' · ', '');
    var name = where === 'list' && row.memberId
      ? '<button type="button" class="tx-who" data-act="open-member" data-id="' + esc(row.memberId) + '" data-name="' + esc(row.memberName) + '" data-school="' + esc(row.locationId) + '">' + esc(title) + '</button>' : '<strong>' + esc(title) + '</strong>';
    return '<div class="card tx-live"><div class="split">' + name + '<strong class="tabular' + (row.amountCents < 0 ? ' tx-neg' : '') + '">' + esc(ctx.money(row.type === 'credit' ? Math.abs(row.creditCents) : row.amountCents)) + '</strong></div>' +
      '<div class="meta">' + esc(facts) + '</div>' + (more ? '<div class="meta">' + esc(more) + '</div>' : '') +
      (row.waitingCents ? '<p class="note">' + esc(row.waitingNote || 'A refund of ' + ctx.money(row.waitingCents) + ' has no clear answer yet. It is listed under Charges to check.') + '</p>' : '') +
      (row.canRefund || row.canEmail ? '<div class="tx-acts">' : '') +
      (row.canRefund ? '<button type="button" class="textbtn" data-act="tx-refund" data-where="' + where + '" data-index="' + index + '" data-ref="' + esc(row.paymentRef) + '">Refund</button>' : '') +
      (row.canEmail ? '<button type="button" class="textbtn" data-act="tx-receipt" data-ref="' + esc(row.paymentRef) + '" data-about="' + esc([row.memberName, row.description || row.kind, day(row.paidOn), ctx.money(row.amountCents)].filter(Boolean).join(' · ')) + '">Email receipt</button>' : '') + (row.canRefund || row.canEmail ? '</div>' : '') + '</div>';
  }

  function receiptHtml(ctx) {
    var esc = ctx.esc;
    var off = mail.busy ? ' disabled' : '';
    return '<div class="sheet"><button type="button" class="sheet-back" data-act="tx-receipt-close" aria-label="Close"' + off + '></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="Email receipt"><h2>Email receipt</h2><p class="lede">' + esc(mail.about) + '</p>' +
      (mail.done ? '' : '<label>Send to<input id="tx-receipt-to" type="email" maxlength="120" autocomplete="off" value="' + esc(typed('tx-receipt-to', mail.email)) + '"></label>' +
        (mail.ask ? '' : '<p class="meta">Leave this empty to use the email on file.</p>')) +
      (mail.message ? '<p class="note" role="alert">' + esc(mail.message) + '</p>' : '') + '<div class="pipe-actions">' +
      (mail.done ? '' : '<button type="button" class="big primary" data-act="tx-receipt-send"' + off + '>' + (mail.busy ? 'Sending…' : 'Send receipt') + '</button>') +
      '<button type="button" class="ghost" data-act="tx-receipt-close"' + off + '>' + (mail.done ? 'Close' : 'Cancel') + '</button></div></div></div>';
  }

  function sendReceipt(ctx) {
    if (mail.busy) return;
    var mine = mail;
    mine.email = typed('tx-receipt-to', mine.email).trim();
    if (mine.ask && !mine.email) { mine.message = 'Enter an email address.'; ctx.render(); return; }
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/billing/payments/' + encodeURIComponent(mine.ref) + '/receipt', { method: 'POST', body: { sendKey: mine.key, email: mine.email } }).then(function (res) {
      var status = res && res.ok && res.body && res.body.receipt;
      mine.busy = false;
      mine.done = status === 'sent';
      mine.message = mine.done ? 'The receipt was emailed' + (mine.email ? ' to ' + mine.email : '') + '.'
        : status === 'off' ? 'Receipt emails are turned off. Nothing was sent.'
          : status === 'no_email' ? 'There is no email on file. Enter an address.'
            : status === 'bounced' ? 'Email to that address comes back. Enter a different one.'
              : status === 'sending' ? 'The receipt is being sent right now. Look for it in a minute before you send another.'
              : status ? 'The receipt did not go out. Check the address and try again.'
                : messageOf(res, 'The connection dropped, so the receipt may or may not have gone out.');
      ctx.render();
    });
  }

  function options(esc, name, rows) {
    return rows.map(function (row) { return '<option value="' + row[0] + '"' + (typed('tx-' + name, filters[name]) === row[0] ? ' selected' : '') + '>' + esc(row[1]) + '</option>'; }).join('');
  }

  function filterHtml(ctx) {
    var esc = ctx.esc;
    function field(name, label, type) {
      return '<label>' + label + '<input id="tx-' + name + '" type="' + type + '" value="' + esc(typed('tx-' + name, filters[name])) + '" autocomplete="off"></label>';
    }
    var more = moreOpen || !filters.days || !!filters.method || !!filters.type;
    return '<div class="chips tx-days" role="group" aria-label="Which days">' + DAYS.map(function (row) {
      return '<button type="button" class="chip' + (filters.days === row[0] ? ' on' : '') + '" data-act="tx-days" data-days="' + row[0] + '" aria-pressed="' + (filters.days === row[0]) + '">' + row[1] + '</button>';
    }).join('') + '</div>' +
      '<div class="card tx-filters">' + (filters.place ? '<p class="tx-place">Only <strong>' + esc(filters.placeName || filters.place) + '</strong> <button type="button" class="textbtn" data-act="tx-place-clear">Show all of them</button></p>' : '') +
      field('q', 'Name, item, amount, invoice, or transaction number', 'search') +
      (more ? '<div class="tx-filter-grid">' + field('from', 'From', 'date') + field('to', 'To', 'date') +
        '<label>Paid with<select id="tx-method">' + options(esc, 'method', [['', 'Anything'], ['card', 'Card'], ['bank', 'Bank account'], ['cash', 'Cash'], ['check', 'Check']]) + '</select></label>' +
        '<label>Show<select id="tx-type">' + options(esc, 'type', [['', 'Everything'], ['payment', 'Payments'], ['returned', 'Money given back']]) + '</select></label></div>' : '') +
      '<div class="tx-filter-actions"><button type="button" class="big primary" data-act="tx-live-filter">Search</button>' +
      (more ? '' : '<button type="button" class="textbtn" data-act="tx-more">Other dates and filters</button>') +
      '<button type="button" class="textbtn" data-act="tx-live-clear">Clear</button></div></div>';
  }

  function dayName(iso) {
    var now = today();
    return (iso === now ? 'Today, ' : iso === addDays(now, -1) ? 'Yesterday, ' : '') + new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: iso >= addDays(now, -1) ? undefined : 'long', month: 'short', day: 'numeric', year: iso.slice(0, 4) === now.slice(0, 4) ? undefined : 'numeric' });
  }

  /** The rows under a line for each day. The day's total is the whole day's, from the server, and an older server sends none. */
  function daysHtml(ctx, rows, days, field) {
    var esc = ctx.esc;
    var by = {};
    (days || []).forEach(function (row) { by[row.on] = row; });
    var last = '';
    return rows.map(function (row, index) {
      var head = '';
      if (row.paidOn !== last) {
        last = row.paidOn;
        var whole = by[row.paidOn];
        head = '<div class="tx-day"><h2>' + esc(dayName(row.paidOn)) + '</h2>' + (whole ? '<span class="meta">' + esc(whole.count.toLocaleString('en-US')) + (whole.count === 1 ? ' entry' : ' entries') + '</span><strong class="tabular' + (whole[field] < 0 ? ' tx-neg' : '') + '">' + esc(ctx.money(whole[field])) + '</strong>' : '') + '</div>';
      }
      return head + rowHtml(ctx, row, index, 'list');
    }).join('');
  }

  /** The rows stay on screen while they are read again. */
  function readAgain() {
    if (list) list.at = 0;
  }

  function page(ctx) {
    var esc = ctx.esc;
    pageShown = true;
    load(ctx);
    var body = list.body;
    var html = '<h1>Transactions</h1><p class="lede">Every payment and refund, from this CRM and from GymDesk.</p>' + filterHtml(ctx);
    loadHistory(ctx);
    if (list.state === 'loading') return html + '<p class="quiet" role="status">Loading payments.</p>';
    if (list.state === 'error') return html + '<p class="note" role="alert">' + esc(list.message) + ' <button type="button" class="textbtn" data-act="tx-live-reload">Try again</button></p>';
    var rows = body.transactions;
    var totals = body.totals;
    // Total collected needs the payments and the refunds, so only the list of everything has one.
    var only = { payment: ['Paid', 'paidCents'], returned: ['Given back', 'returnedCents'] }[filters.type];
    var sum = only || ['Total collected', 'netCents'];
    html += '<div class="tx-summary"><span class="meta">' + esc(body.count.toLocaleString('en-US')) + (body.count === 1 ? ' entry' : ' entries') +
      (totals && !only ? ' · Paid ' + esc(ctx.money(totals.paidCents)) + ' · Refunds taken off ' + esc(ctx.money(totals.returnedCents)) : '') + (list.busy ? ' · Checking for new payments' : '') + '</span>' +
      (totals ? '<div class="tx-sum-total"><span class="meta">' + sum[0] + '</span><strong class="tabular">' + esc(ctx.money(totals[sum[1]])) + '</strong></div>' : '') + '</div>';
    if (totals && !only) html += '<p class="meta">Total collected is what families paid in this list, with sales tax and card fees, after refunds. Referral rewards are listed but not added in. Revenue on Today is before tax and fees. Older GymDesk shop sales can make Today and How we are doing differ a little from this list.</p>';
    if (totals && filters.type === 'payment') html += '<p class="meta">Refunds are not taken off here. Show Everything to see Total collected.</p>';
    if (body.canExport && body.count) html += '<button type="button" class="textbtn" data-act="tx-live-csv">Download these as a spreadsheet</button>';
    html += rows.length ? daysHtml(ctx, rows, body.days, sum[1]) : '<p class="quiet">No payments match.</p>';
    if (body.count > PAGE) {
      html += '<div class="tx-summary"><button type="button" class="big" data-act="tx-live-page" data-offset="' + Math.max(0, filters.offset - PAGE) + '"' + (filters.offset ? '' : ' disabled') + '>Newer</button>' +
        '<span class="meta">' + (filters.offset + 1) + ' to ' + (filters.offset + rows.length) + ' of ' + esc(body.count.toLocaleString('en-US')) + '</span>' +
        '<button type="button" class="big" data-act="tx-live-page" data-offset="' + (filters.offset + PAGE) + '"' + (filters.offset + rows.length < body.count ? '' : ' disabled') + '>Older</button></div>';
    }
    // Whether GymDesk's history is all here. It is looked up now and then, so it is under the payments.
    return html + historyHtml(ctx);
  }

  var memberRows = [];
  /** The same rows on the member profile. */
  function memberHtml(ctx, rows) {
    memberRows = rows || [];
    if (!memberRows.length) return '<p class="quiet">No payments yet.</p>';
    return memberRows.slice(0, 12).map(function (row, index) { return rowHtml(ctx, row, index, 'member'); }).join('') +
      (memberRows.length > 12 ? '<p class="meta">Older payments are in Billing, under Transactions.</p>' : '');
  }

  /**
   * The same refund window, opened from another page for one payment. about: { paymentRef,
   * invoiceNumber, locationId, amountCents, reason }, and for a part that is owed for one thing in
   * the payment also { itemId, maxCents }: then no more than that goes back. The row is read from the payment history, so
   * what may be given back is always what the server says. `wentBackCents` is what the other page
   * believes went back so far: another number means that page is old. `keptFor` says what a part is
   * for, when the child keeps the spot. Resolves to '' or to what went wrong.
   */
  function openRefund(ctx, about) {
    return readRow(ctx, about).then(function (found) {
      if (found.problem) return found.problem;
      var row = found.row;
      if (openAgain(ctx, row)) return '';
      if (typeof about.wentBackCents === 'number' && about.wentBackCents !== goneOf(row)) return MEANWHILE;
      refund = { row: row, about: about, key: newKey(), step: 'edit', most: 0, itemId: '', amount: '', reason: about.reason || '', message: '', busy: false };
      var problem = fillRefund(ctx);
      if (problem) refund = null; else lookBooking(ctx);
      ctx.render();
      return problem;
    });
  }
  var MEANWHILE = 'Money went back on this payment meanwhile. Look at it again first. Nothing was sent.';
  /** What went back of the whole payment, or is on its way. */
  function goneOf(row) { return Math.max(0, row.amountCents - row.refundableCents); }
  /** What went back for what this window is about, as it was read. The server says no when that is not so any more. */
  function seenBack() { var part = partOf(refund.itemId); return part ? part.wentBackCents : goneOf(refund.row); }
  function readRow(ctx, about) {
    var params = new URLSearchParams();
    params.set('q', about.invoiceNumber || '');
    if (SCHOOLS.indexOf(about.locationId) >= 0) params.set('locationId', about.locationId);
    params.set('limit', String(PAGE));
    params.set('offset', '0');
    return ctx.api('/v1/billing/transactions?' + params.toString()).then(function (res) {
      if (!res || !res.ok || !res.body || !Array.isArray(res.body.transactions)) return { problem: messageOf(res, 'The payment did not load. Try again.') };
      var row = res.body.transactions.filter(function (item) { return item.paymentRef === about.paymentRef && item.type === 'payment'; })[0];
      if (!row) return { problem: 'This payment was not found in the payment history. Look for it in Billing, under Transactions.' };
      if (!row.canRefund) return { problem: row.waitingCents ? 'A refund of this payment has no clear answer yet. It is in Billing, under Charges to check.' : row.refundableCents ? 'This payment cannot be refunded here. Look at it in Billing, under Transactions.' : 'This whole payment was given back already.' };
      return { row: row };
    });
  }
  /** Amounts from the payment as it was just read, never from the page that opened the window. */
  function fillRefund(ctx) {
    var row = refund.row;
    var about = refund.about;
    refund.most = Math.min(about.maxCents || row.refundableCents, row.refundableCents);
    refund.itemId = about.itemId || '';
    refund.amount = about.amountCents ? dollars(Math.min(about.amountCents, refund.most)) : '';
    if (!about.itemId) pickCamp(ctx);
    var part = about.itemId && partOf(about.itemId);
    if (about.keepsSpot) {
      // Somebody took the child off just now, or an older API cannot do it yet.
      if (!mayKeep(part)) return part && part.credit ? 'This child has a free credit for the date, so no money goes back.' : 'A part of this cannot be given back right now. Look at the list again: the child may be off it.';
      choosePart(ctx, about.itemId);
      if (about.keptFor) {
        keptFor(about.keptFor, about.amountCents);
        if (about.keptFor !== refund.keptFor) refund.reason = ''; // the difference went back already, so this is something else
      }
      refund.keeps = true;
    } else if (part) {
      if (part.credit) return 'This child has a free credit for the date, so no money goes back. An owner or a manager can end the credit first, on the Camps page.';
      if (part.owedCents) refund.amount = dollars(Math.min(part.owedCents, refund.most));
    }
    return '';
  }
  /** Somebody gave money back while this window was open. It shows the payment as it is now. */
  function readAnew(ctx, words) {
    var mine = refund;
    mine.busy = true;
    return readRow(ctx, { paymentRef: mine.row.paymentRef, invoiceNumber: mine.row.invoiceNumber, locationId: mine.row.locationId }).then(function (found) {
      if (refund !== mine) return;
      mine.busy = false;
      var at = mine.part || mine.itemId;
      var problem = found.problem;
      if (found.row) {
        mine.row = found.row;
        if (mine.about) {
          problem = fillRefund(ctx);
          var why = document.getElementById('tx-refund-reason');
          if (why && mine.about.keptFor && mine.about.keptFor !== mine.keptFor) why.value = ''; // the reason was for what went back meanwhile
        }
        else { mine.most = mine.row.refundableCents; pickCamp(ctx); if (mine.choose && at) choosePart(ctx, at); }
        // How much of it still goes back is a new question.
        if (!campOf(mine.row)) mine.amount = '';
        setBox(mine.amount);
        lookBooking(ctx);
      }
      if (problem) mine.step = 'unclear';
      mine.message = problem ? words + ' ' + problem : words;
      ctx.render();
    });
  }
  function setBox(value) { var node = document.getElementById('tx-refund-amount'); if (node) node.value = value; }

  /* ---- a camp payment: every child on every date is a part of its own ----
   * An older API sends no parts. Then the window is as before. */
  function campOf(row) { return Array.isArray(row.camp) && row.camp.length ? row.camp : null; }
  function wentBack(parts) { return parts.reduce(function (sum, part) { return sum + part.wentBackCents; }, 0); }
  /** All of it at once: only a payment nobody touched, or what is left when nobody of it comes. */
  function mayAll(row) {
    var parts = campOf(row);
    return row.refundableCents === row.amountCents || !parts.some(function (part) { return part.state === 'on' && part.leftCents > 0; });
  }
  /** What may go back for one child. An owner or a manager may give more than is owed to a child who is off the list. */
  function mayGive(part) { return Math.max(part.owedCents, part.mayGiveCents || 0); }
  /** What may go back while the child stays on the list, less than what is left. Only an owner or a manager. */
  function mayKeep(part) { return part && part.state === 'on' ? part.mayKeepCents || 0 : 0; }
  /* ---- an event payment for two or more people: staff say who the money is for, and it comes off that person ----
   * A tournament always asks. Any other event asks when the payment says which part is whose.
   * An older API sends no people. Then the window is as before. */
  function peopleOf(row) { return !campOf(row) && Array.isArray(row.people) && row.people.length > 1 ? row.people : null; }
  function personOf(id) { return (peopleOf(refund.row) || []).filter(function (one) { return String(one.lineNo) === String(id); })[0]; }
  /** Not a tournament: the API says for each person if they are off the list. Then any amount can still be typed, as before. */
  function freeAmount(row) { var people = peopleOf(row); return !!people && people.some(function (one) { return typeof one.off === 'boolean'; }); }
  /** Nothing held back: then all of it, or all that is left, can go back at once. */
  function mayAllPeople(row) { return !peopleOf(row).some(function (one) { return one.held; }) && row.refundableCents > 0; }
  function choosePerson(id) {
    var one = personOf(id);
    refund.part = one ? String(one.lineNo) : id === 'all' ? 'all' : id === 'any' && freeAmount(refund.row) ? 'any' : '';
    refund.itemId = '';
    refund.most = one ? (one.held ? 0 : Math.min(one.leftCents, refund.row.refundableCents)) : refund.part ? refund.row.refundableCents : 0;
    // Another amount is something the person types.
    refund.amount = refund.most && refund.part !== 'any' ? dollars(refund.most) : '';
    refund.message = '';
    setBox(refund.amount);
  }
  function peopleHtml(ctx) {
    var people = peopleOf(refund.row);
    if (!people) return '';
    var esc = ctx.esc;
    var pick = function (id, html) { return '<button type="button" class="tx-part' + (refund.part === id ? ' on' : '') + '" data-act="tx-refund-part" data-id="' + esc(id) + '" aria-pressed="' + (refund.part === id) + '"' + (refund.busy ? ' disabled' : '') + '>' + html + '</button>'; };
    return '<p class="tx-parts-head"><strong>Who is this for?</strong></p><ul class="tx-parts">' + people.map(function (one) {
      var words = (one.off ? 'Off the list already. ' : '') + (one.wentBackCents ? ctx.money(one.wentBackCents) + ' went back already. ' : '') + (one.held ? 'A 2-tournament package cannot be refunded after the first tournament.' : one.leftCents ? ctx.money(one.leftCents) + ' is for this person.' : 'Nothing is left.');
      var line = '<span><strong>' + esc(one.name) + '</strong><span>' + esc(words) + '</span></span>';
      return '<li>' + (!one.held && one.leftCents ? pick(String(one.lineNo), line) : '<div class="tx-part still">' + line + '</div>') + '</li>';
    }).join('') + (mayAllPeople(refund.row) ? '<li>' + pick('all', '<span><strong>' + (refund.row.refundableCents < refund.row.amountCents ? 'All that is left' : 'The whole payment') + '</strong><span>' + esc(ctx.money(refund.row.refundableCents)) + '</span></span>') + '</li>' : '') +
      (freeAmount(refund.row) && refund.row.refundableCents > 0 ? '<li>' + pick('any', '<span><strong>Another amount</strong><span>Type the amount. The next step asks about each booking.</span></span>') + '</li>' : '') + '</ul>';
  }
  function partOf(id) { return (campOf(refund.row) || []).filter(function (one) { return one.itemId === id; })[0]; }
  /** What of a cheaper date is not given back yet. */
  function openPrice() { var part = partOf(refund.itemId); return part ? part.openDifferenceCents || 0 : 0; }
  /** Why a child who stays gets a part back. An early price goes along when the child moves again. A price difference is over then. */
  function keptFor(why, amount) {
    refund.keptFor = openPrice() ? why : 'price';
    refund.amount = refund.keptFor === 'difference' ? dollars(Math.min(openPrice(), refund.most)) : amount && why === 'price' ? dollars(Math.min(amount, refund.most)) : '';
    refund.message = '';
    setBox(refund.amount);
  }
  /** The child stays on the list. Then the person says so with a check of its own. */
  function isPartial() { return mayKeep(partOf(refund.itemId)) > 0; }
  /** The most is more than the rule says. The API hears that this was meant. */
  function isAnyway() {
    var part = partOf(refund.itemId);
    return !!part && !isPartial() && centsOf(refund.amount) > part.owedCents;
  }
  function choosePart(ctx, id) {
    if (peopleOf(refund.row)) { choosePerson(id); return; }
    var part = partOf(id);
    var keeps = mayKeep(part);
    refund.part = id;
    refund.keeps = false;
    refund.keptFor = keeps && !(part.openDifferenceCents > 0) ? 'price' : '';
    refund.itemId = part ? part.itemId : '';
    refund.most = part ? Math.min(keeps || mayGive(part), refund.row.refundableCents) : id === 'all' ? refund.row.refundableCents : 0;
    // How much of it is something the person has to say. The box starts empty then.
    refund.amount = refund.most && !keeps ? dollars(part && part.owedCents ? Math.min(part.owedCents, refund.most) : refund.most) : '';
    refund.message = '';
    // The box on the page still has the amount of the part before.
    setBox(refund.amount);
  }
  /** Opened from Billing, where nobody said yet which child it is for. */
  function pickCamp(ctx) {
    var people = peopleOf(refund.row);
    if (people) {
      var open = people.filter(function (one) { return !one.held && one.leftCents; });
      // One of them is off the list and the others still come: the money is most likely for the one who is off.
      var gone = open.filter(function (one) { return one.off; });
      var pre = open.length === 1 ? open[0] : gone.length === 1 && people.some(function (one) { return one.off === false; }) ? gone[0] : null;
      refund.choose = true;
      if (pre || !freeAmount(refund.row)) choosePerson(pre ? pre.lineNo : '');
      // Nobody stands out: the window opens as it always did, with what is left of the payment, and the person can still choose somebody.
      else { refund.part = 'any'; refund.itemId = ''; refund.most = refund.row.refundableCents; }
      return;
    }
    var parts = campOf(refund.row);
    if (!parts) return;
    var owed = parts.filter(function (part) { return part.owedCents > 0; });
    refund.choose = true;
    // One comes and one is off the list, or a part can go back for one who comes: a person says what it is. The whole payment is never the first choice then.
    var mixed = parts.some(function (part) { return part.state === 'on'; }) && parts.some(function (part) { return part.state !== 'on'; }) || parts.some(mayKeep);
    choosePart(ctx, owed.length === 1 ? owed[0].itemId : !owed.length && !mixed && mayAll(refund.row) ? 'all' : '');
  }
  function partWords(ctx, part) {
    var back = part.wentBackCents ? ctx.money(part.wentBackCents) + ' went back already. ' : '';
    if (part.credit) return back + (part.credit === 'used' ? 'Off the list. A free credit for another date was given, and it is used.' : 'Off the list, with a free credit for another date. An owner or a manager can end the credit on the Camps page. Then the money can go back.');
    if (part.owedCents) return back + (part.state === 'no_place' ? 'Paid, and never had a spot. ' : 'Off the list. ') + ctx.money(part.owedCents) + ' is still to give back.';
    if (part.state === 'on') return back + 'Still on the list. ' + ctx.money(part.leftCents) + ' is for this child.' + (mayKeep(part) ? ' You can give back a part, and the child keeps the spot.' : '');
    if (mayGive(part)) return back + 'Off the list. By the rule nothing goes back. You can still give back ' + ctx.money(mayGive(part)) + '.';
    return back + (part.leftCents ? 'Off the list. By the rule nothing goes back. Only an owner or a manager can change that.' : back ? '' : 'Off the list.');
  }
  function campHtml(ctx) {
    if (peopleOf(refund.row)) return peopleHtml(ctx);
    var parts = campOf(refund.row);
    if (!parts) return '';
    var esc = ctx.esc;
    var line = function (part) { return '<span><strong>' + esc(part.child) + '</strong><span>' + esc(part.date) + '</span><span>' + esc(partWords(ctx, part)) + '</span></span>'; };
    if (!refund.choose) return '<ul class="tx-parts">' + parts.filter(function (part) { return part.itemId === refund.itemId; }).map(function (part) { return '<li class="tx-part">' + line(part) + '</li>'; }).join('') + '</ul>';
    var pick = function (id, html) { return '<button type="button" class="tx-part' + (refund.part === id ? ' on' : '') + '" data-act="tx-refund-part" data-id="' + esc(id) + '" aria-pressed="' + (refund.part === id) + '"' + (refund.busy ? ' disabled' : '') + '>' + html + '</button>'; };
    var all = mayAll(refund.row);
    var choices = parts.some(function (part) { return mayGive(part) || mayKeep(part); });
    return (wentBack(parts) ? '<p class="note">' + esc(ctx.money(wentBack(parts))) + ' of this payment went back already.</p>' : '') +
      '<p class="tx-parts-head"><strong>' + (choices || all ? 'Which child is this for?' : 'Nothing can go back now') + '</strong></p><ul class="tx-parts">' + parts.map(function (part) { return '<li>' + (mayGive(part) || mayKeep(part) ? pick(part.itemId, line(part)) : '<div class="tx-part still">' + line(part) + '</div>') + '</li>'; }).join('') +
      (all && refund.row.refundableCents ? '<li>' + pick('all', '<span><strong>' + (wentBack(parts) ? 'All that is left' : 'The whole payment') + '</strong><span>' + esc(ctx.money(refund.row.refundableCents)) + '</span>' + (parts.some(function (part) { return part.state === 'on'; }) ? '<span>' + (booking() ? 'The next step asks if the kids stay on the list.' : 'The kids stay on the list until somebody takes them off. Camps asks about it under Needs a look.') + '</span>' : '') + '</span>') + '</li>' : '') + '</ul>' +
      (choices || all ? '' : '<p class="meta">To give back money for a child who is on the list, take the child off on the Camps page first. The refund is the next step there. An owner or a manager can also give back a part, and the child keeps the spot.</p>');
  }
  /** A cheaper date and a lower price are two things. Asked only when both are possible. */
  function whyHtml(ctx) {
    if (!isPartial() || !openPrice()) return '';
    var pick = function (why, title, words) { return '<li><button type="button" class="tx-part' + (refund.keptFor === why ? ' on' : '') + '" data-act="tx-refund-why" data-id="' + why + '" aria-pressed="' + (refund.keptFor === why) + '"><span><strong>' + title + '</strong><span>' + ctx.esc(words) + '</span></span></button></li>'; };
    return '<p class="tx-parts-head"><strong>What is it for?</strong></p><ul class="tx-parts">' + pick('difference', 'The new date costs less', ctx.money(openPrice()) + ' is not given back yet.') + pick('price', 'A lower price', 'Like the early price. It stays when the child moves to another date.') + '</ul>';
  }
  /** Said again on the last step, so nobody sends the same money twice. */
  function goneHtml(ctx, who) { return seenBack() ? '<p class="note" id="tx-refund-gone">' + ctx.esc(ctx.money(seenBack()) + ' already went back' + (who ? ' for ' + who.child : '') + '. This is on top of it.') + '</p>' : ''; }
  /** "The child keeps the spot", as a check of its own. */
  function keepsHtml(ctx) {
    var part = partOf(refund.itemId);
    return isPartial() ? '<button type="button" class="tx-keeps' + (refund.keeps ? ' on' : '') + '" role="checkbox" aria-checked="' + !!refund.keeps + '" id="tx-refund-keeps" data-act="tx-refund-keeps"><span class="tx-keeps-box" aria-hidden="true">' + (refund.keeps ? ctx.icon('check') : '') + '</span><span><strong>' + ctx.esc(part.child) + ' keeps the spot</strong><span>Stays on the list of ' + ctx.esc(part.date) + '.</span></span></button>' : '';
  }

  /** What happens to the booking after the refund: refund-booking.js. A page without it works as before. */
  function booking() { return root.CrmRefundBooking || null; }
  function lookBooking(ctx) { if (booking() && refund) booking().look(ctx, refund); }
  /** Everything that is left goes back, of the payment or of the one person it is for. */
  function isAll() { return centsOf(refund.amount) === (personOf(refund.part) ? refund.most : refund.row.refundableCents); }
  function asksBooking() { return !!booking() && booking().asks(refund); }

  /** The last refund of this payment again, when nobody knows what became of it or its booking is still to be canceled. False: there is none. */
  function openAgain(ctx, row) {
    var last = unanswered[row.paymentRef];
    if (!last) return false;
    refund = last;
    // The money went back. Only the cancel is left, and it is shown once more.
    if (refund.step === 'done') delete unanswered[row.paymentRef];
    else if (!refund.busy) {
      refund.step = 'confirm';
      refund.unsure = true;
      refund.message = 'The last refund of this payment never got a clear answer. Press the button to find out. If it did not go through, it is sent now. It will not refund twice.';
    }
    ctx.render();
    showSaid();
    return true;
  }

  /** What to do next, where the server's own words do not say it. */
  var NEXT = {
    status_unknown: 'Wait a minute, then try again. If it keeps happening, look the payment up in Authorize.net.',
    unauthorized: 'You are signed out. Reload the page and sign in, then open this payment again.',
    refund_refused: 'Look the payment up in Authorize.net before you try again.',
    '': 'Wait a minute, then try again.',
  };

  /** What it says at the top when the answer is about the payment, not about this refund. */
  var ENDS = {
    already_voided: 'There is nothing to refund.',
    refund_waiting: 'An earlier refund is not finished.',
    payment_changed: 'This payment just changed.',
    changed: 'This payment just changed.',
  };

  /** The answer to a refund, in a box nobody can miss. It takes the focus once, so it is read out and is in view on a phone. */
  function saidHtml(ctx, tone, title, text, next) {
    return '<div class="tx-said ' + tone + '" id="tx-refund-said" role="' + (tone === 'ok' ? 'status' : 'alert') + '" tabindex="-1">' + (title ? '<strong>' + ctx.esc(title) + '</strong>' : '') +
      '<p>' + ctx.esc(text) + '</p>' + [].concat(next || []).filter(Boolean).map(function (line) { return '<p>' + ctx.esc(line) + '</p>'; }).join('') + '</div>';
  }
  function showSaid() {
    var node = document.getElementById(refund && refund.step === 'edit' ? (refund.reasonWrong ? 'tx-refund-reason' : 'tx-refund-amount') : 'tx-refund-said');
    if (node && node.focus) node.focus();
  }

  /** Drawn on every staff page, after the page itself. */
  function dialog(ctx) {
    // A charge may be taken on another page, so the list is read again on the way back.
    if (!pageShown) readAgain();
    pageShown = false;
    if (mail && signedIn(ctx)) return receiptHtml(ctx);
    if (!refund || !signedIn(ctx)) return '';
    var esc = ctx.esc;
    var row = refund.row;
    var byHand = /^(cash|check)/i.test(row.method);
    var off = refund.busy ? ' disabled' : '';
    var close = '<button type="button" class="ghost" data-act="tx-refund-close"' + off + '>' + (refund.step === 'edit' || refund.step === 'confirm' ? 'Cancel' : 'Close') + '</button>';
    var body = '';
    if (refund.step === 'edit') {
      var none = refund.choose && !refund.part;
      var parts = refund.choose && (campOf(row) || peopleOf(row));
      // The message is beside the box it is about.
      var wrong = refund.message ? '<p class="tx-said bad" id="tx-refund-wrong" role="alert">' + esc(refund.message) + '</p>' : '';
      var about = ' aria-invalid="true" aria-describedby="tx-refund-wrong"';
      var amountWrong = wrong && !refund.reasonWrong;
      if (none) body = campHtml(ctx) + wrong + '<div class="pipe-actions">' + close + '</div>';
      else body = campHtml(ctx) + whyHtml(ctx) + '<label>Amount to give back<input id="tx-refund-amount" inputmode="decimal" autocomplete="off"' + (parts && refund.part === 'all' ? ' readonly' : '') + (amountWrong ? about : '') + ' value="' + esc(typed('tx-refund-amount', refund.amount)) + '"></label>' +
        (amountWrong ? wrong : '') +
        // The server knows better what is left than a row that was read before.
        (refund.code === 'refund_exceeds_original' ? '' : '<p class="meta">' + (isPartial() ? 'Less than what is left: up to ' : 'Up to ') + esc(ctx.money(refund.most)) + (row.taxCents ? ', sales tax included' : '') + '.</p>') + keepsHtml(ctx) +
        // A camp or a tournament payment says it at each person.
        (!campOf(row) && !peopleOf(row) && row.wentBackFor && row.wentBackFor.length ? '<p class="note">Already given back: ' + esc(row.wentBackFor.join('; ')) + '.</p>' : '') +
        '<label>Reason<input id="tx-refund-reason" maxlength="200" autocomplete="off"' + (wrong && !amountWrong ? about : '') + ' value="' + esc(typed('tx-refund-reason', refund.reason)) + '"></label>' + (amountWrong ? '' : wrong) +
        '<div class="pipe-actions"><button type="button" class="big primary" data-act="tx-refund-review">Next</button>' + close + '</div>';
    } else if (refund.step === 'confirm') {
      var forWho = partOf(refund.itemId);
      var person = personOf(refund.part);
      body = (refund.message ? saidHtml(ctx, 'warn', 'We do not know yet if it went through.', refund.message) : '') + '<p><strong>' + (byHand ? 'Record ' + esc(ctx.money(centsOf(refund.amount))) + ' given back?' : 'Give back ' + esc(ctx.money(centsOf(refund.amount))) + ' to ' + esc((row.payerName ? row.payerName + '’s ' : '') + row.method) + '?') + '</strong></p>' +
        (forWho ? '<p>For ' + esc(forWho.child) + ', ' + esc(forWho.date) + '.</p>' : person ? '<p>For ' + esc(person.name) + '.</p>' : '') + goneHtml(ctx, forWho) + (forWho && isAnyway() ? '<p class="note">By the rule ' + (forWho.owedCents ? 'only ' + esc(ctx.money(forWho.owedCents)) + ' goes' : 'nothing goes') + ' back for this child. You give it back anyway.</p>' : '') + (forWho && isPartial() ? '<p class="note">' + esc(forWho.child) + ' keeps the spot and stays on the list.</p>' : '') + '<p class="meta">' + esc(refund.reason) + '</p>' +
        (byHand ? '<p class="meta">This only records it. Hand over the money yourself.</p>'
          : centsOf(refund.amount) === row.amountCents ? '<p class="meta">If the payment has not settled yet, the charge is canceled instead.</p>' : '') +
        (booking() ? booking().askHtml(ctx, refund, centsOf(refund.amount), isAll()) : '') +
        '<div class="pipe-actions"><button type="button" class="big primary" data-act="tx-refund-send"' + (booking() && booking().waiting(refund) ? ' disabled' : off) + '>' + (refund.busy ? 'Sending…' : byHand ? 'Record it' : 'Refund now') + '</button>' +
        // Once it was sent and not answered, a changed amount would be a second refund.
        (refund.unsure ? close.replace('Cancel', 'Close') : '<button type="button" class="ghost" data-act="tx-refund-back"' + off + '>Back</button>') + '</div>';
    } else if (refund.step === 'refused') {
      body = saidHtml(ctx, 'bad', 'Nothing was refunded.', refund.message, [NEXT[refund.code], booking() && booking().untouched(refund, false)]) +
        '<div class="pipe-actions">' + (refund.reload ? '<button type="button" class="big primary" data-act="tx-refund-reload">Reload the page</button>'
          : refund.reasonWrong ? '<button type="button" class="big primary" data-act="tx-refund-back">Change the reason</button>'
            : '<button type="button" class="big primary" data-act="tx-refund-send">Try again</button>') + close + '</div>';
    } else {
      var party = refund.partyLeft ? 'The party is still on the calendar. Cancel it in Parties to open the time again.' : '';
      var trouble = refund.step === 'done' && !refund.canceling && booking() ? booking().trouble(refund) : null;
      if (refund.canceling) close = close.replace('tx-refund-close"', 'tx-refund-close" disabled');
      body = (refund.canceling ? saidHtml(ctx, 'ok', '', refund.message, 'Now the booking. Keep this open for a moment.')
        : trouble ? saidHtml(ctx, 'bad', trouble.title, refund.message, [trouble.text].concat(booking().results(ctx, refund), trouble.next))
        : refund.step === 'done' ? saidHtml(ctx, 'ok', '', refund.message, booking() && asksBooking() ? booking().results(ctx, refund) : party)
        : saidHtml(ctx, 'warn', ENDS[refund.code] || 'This refund is not finished.', refund.message, party || (booking() && booking().untouched(refund, refund.code === 'refund_unconfirmed')))) +
        '<div class="pipe-actions">' + (trouble ? '<button type="button" class="big primary" data-act="tx-refund-cancel">' + trouble.button + '</button>' : refund.partyLeft ? '<button type="button" class="big primary" data-act="party-list">Open Parties</button>' : '') + close + '</div>';
    }
    return '<div class="sheet tx-refund' + (campOf(row) || peopleOf(row) ? ' tx-camp' : '') + '"><button type="button" class="sheet-back" data-act="tx-refund-close" aria-label="Close"' + off + '></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="Refund"><h2>Refund</h2>' +
      '<p class="lede">' + esc([row.memberName, row.description || row.kind, day(row.paidOn), row.payerName ? 'paid by ' + row.payerName : '', ctx.money(row.amountCents)].filter(Boolean).join(' · ')) + '</p>' + body +
      (refund.step === 'edit' && !campOf(row) ? '<p class="meta">' + (asksBooking() ? 'If this is for an event or a party, the next step asks what happens to the booking.' : 'A refund does not cancel a membership, class, party, event, or shop order. Do that separately.') + (row.monthNote ? ' ' + esc(row.monthNote) : '') + '</p>' : '') + '</div></div>';
  }

  /** The step the refund window is on. While it is the same one, the window stays where it was read to. */
  function at() { return refund ? [refund.row.paymentRef, refund.step, refund.canceling ? 'canceling' : ''].join(' ') : ''; }

  function review(ctx) {
    refund.amount = typed('tx-refund-amount', refund.amount).trim();
    refund.reason = typed('tx-refund-reason', refund.reason).trim();
    var cents = centsOf(refund.amount);
    refund.message = !cents ? 'Enter an amount, like 21.10.'
      : cents > refund.most ? 'The most you can give back is ' + ctx.money(refund.most) + (isPartial() ? ' while the child keeps the spot. To give back all of it, take the child off the list first, on the Camps page.' : '.')
        : isPartial() && !refund.keptFor ? 'Choose what it is for: the new date costs less, or a lower price.'
        : refund.keptFor === 'difference' && isPartial() && cents > openPrice() ? 'Only ' + ctx.money(openPrice()) + ' of the price difference is not given back yet. For more, choose A lower price.'
        : !refund.reason ? 'Enter a reason.' : isPartial() && !refund.keeps ? 'Check the box: ' + partOf(refund.itemId).child + ' keeps the spot. To take the child off, use the Camps page.' : '';
    refund.reasonWrong = refund.message === 'Enter a reason.';
    refund.code = '';
    if (!refund.message) refund.step = 'confirm';
    ctx.render();
    if (refund.message) showSaid();
  }

  function doneText(ctx, body) {
    var amount = ctx.money(body.amountCents);
    var text = body.type === 'recorded' ? amount + ' is recorded as given back.'
      : body.type === 'void' ? 'The ' + amount + ' charge was canceled before it settled.'
        : amount + ' was refunded. It can take a few days to reach the card or bank account.';
    if (body.recorded === false) text += ' The payment history is still catching up. Do not refund it again.';
    if (body.receipt === 'sent') text += body.type === 'void' ? ' An email about it was sent.' : ' A receipt was emailed.';
    if (body.receipt === 'part_sent') text += ' One parent did not get the receipt email. The CRM tries again tomorrow morning.';
    if (body.receipt === 'sending') text += ' The receipt email is still going out.';
    if (body.receipt === 'no_email') text += ' There is no email on file, so tell the family yourself.';
    if (body.receipt === 'bounced') text += ' The email on file does not work, so tell the family yourself.';
    if (body.receipt === 'not_sent') text += ' The receipt email did not go out, so tell the family yourself.';
    return text;
  }

  /**
   * Sends one refund and says what became of it. Pressing again sends the same request number, so
   * it is never a second refund. job: { paymentRef, memberId, unsure, body }, and body goes to the CRM as it is.
   * Resolves to { state, message, code, body }. done: the money went back. gone: it was never taken.
   * refused: a clear no, so the next try needs a new number. changed: nothing was sent, because money went
   * back or may have since the page was read. unclear: a person has to look it up. unsure: no answer, so
   * the next press must send the same request.
   */
  function sendRefund(ctx, job) {
    return ctx.api('/v1/billing/payments/' + encodeURIComponent(job.paymentRef) + '/refund', { method: 'POST', body: job.body }).then(function (res) {
      var body = (res && res.body) || {};
      var code = (body.error && body.error.code) || '';
      var refused = res && res.status >= 400 && res.status < 500;
      var out = { code: code, body: body, state: 'unsure', message: messageOf(res, '') };
      if (res && res.ok && body.refunded === true) { out.state = 'done'; out.message = doneText(ctx, body); }
      // Nothing is left to give back, so there is no next try.
      else if (code === 'already_voided') out.state = 'gone';
      // Nothing was sent now, but other money went back or may have, so this is not a plain no.
      // After either of the first two no earlier try of this request can go out either: the server compares each one the same way.
      else if (code === 'payment_changed' || (code === 'changed' && job.unsure) || (code === 'refund_waiting' && !job.unsure)) out.state = 'changed';
      // A clear no.
      else if (refused && (!job.unsure || code === 'refund_refused' || code === 'request_reused')) out.state = 'refused';
      else if (res && res.status === 502 && code === 'refund_unconfirmed') out.state = 'unclear';
      // Being signed out, or refused for another reason, says nothing about the first try.
      else out.message = (refused ? messageOf(res, 'That did not work.') + ' The first try may still have gone through.' : 'The connection dropped, so it may or may not have gone through.') +
        ' Press the button again to find out. It will not refund twice.';
      if (out.state !== 'refused') {
        readAgain();
        if (root.CrmPaymentChecks) root.CrmPaymentChecks.readAgain();
        if (ctx.memberChanged && job.memberId) ctx.memberChanged(job.memberId);
      }
      return out;
    });
  }

  /** Only the cancel. The refund is done and is not sent again. */
  function cancelBooking(ctx, mine) {
    var last = unanswered[mine.row.paymentRef];
    booking().run(ctx, mine).then(function () {
      if (!mine.canceling && booking().trouble(mine)) unanswered[mine.row.paymentRef] = mine;
      else if (last === mine) delete unanswered[mine.row.paymentRef];
      mine.saidAt = Date.now();
      readAgain();
      if (root.CrmPaymentChecks) root.CrmPaymentChecks.readAgain();
      ctx.render();
      if (refund === mine) showSaid();
    });
  }

  /** The only refusals a different amount can fix, or for a camp or a tournament another person. */
  var AMOUNT = ['bad_amount', 'refund_exceeds_original', 'not_settled', 'changed', 'which_child', 'take_off_first', 'still_on_list', 'nothing_owed', 'already_back', 'has_credit', 'not_this_payment', 'pick_person', 'package_held', 'refund_exceeds_person'];

  function send(ctx) {
    if (refund.busy || (refund.step !== 'confirm' && refund.step !== 'refused')) return;
    var mine = refund;
    if (booking() && booking().problem(mine, isAll())) {
      ctx.render();
      var node = document.getElementById('rb-wrong');
      if (node && node.focus) node.focus();
      return;
    }
    mine.busy = true;
    mine.message = '';
    mine.step = 'confirm';
    unanswered[mine.row.paymentRef] = mine;
    // The same request number always goes with the same request, also after the payment was read again.
    mine.sent = mine.sent || Object.assign({ amountCents: centsOf(mine.amount), reason: mine.reason, confirm: true, idempotencyKey: mine.key }, mine.itemId ? { itemId: mine.itemId } : {}, personOf(mine.part) ? { lineNo: Number(mine.part) } : {}, isAnyway() ? { anyway: true } : {}, isPartial() && mine.keeps ? { keepsSpot: true, keptFor: mine.keptFor } : {}, { wentBackCents: seenBack() }, mine.part === 'all' ? { everybody: true } : {}, booking() ? booking().sent(mine, isAll()) : {});
    ctx.render();
    sendRefund(ctx, { paymentRef: mine.row.paymentRef, memberId: mine.row.memberId, unsure: mine.unsure, body: mine.sent }).then(function (out) {
      mine.busy = false;
      mine.code = out.code;
      mine.message = out.message;
      mine.unsure = out.state === 'unsure';
      if (out.state !== 'unsure' && out.state !== 'unclear') delete unanswered[mine.row.paymentRef];
      if (out.state === 'done') {
        mine.step = 'done';
        mine.unsaved = out.body.recorded === false;
        mine.partyLeft = !(booking() && booking().asks(mine)) && mine.row.partyBooked === true && out.body.remainingCents === 0;
        // The money is back, so now the booking, as it was chosen.
        if (booking()) cancelBooking(ctx, mine);
      } else if (out.state === 'refused') {
        // The next try is a new request.
        mine.sent = null;
        mine.key = newKey();
        mine.step = AMOUNT.indexOf(out.code) >= 0 ? 'edit' : 'refused';
        mine.message = out.message || 'The CRM did not say why.';
        mine.reasonWrong = out.code === 'card_not_allowed';
        mine.reload = out.body.reload === true;
        // What went back is another amount now, so the payment is read again and the person starts over.
        if (out.code === 'changed') { readAgain(); readAnew(ctx, mine.message); } else mine.saidAt = Date.now();
      } else if (out.state !== 'unsure') {
        mine.step = 'unclear';
        mine.partyLeft = out.state === 'gone' && mine.row.partyBooked === true;
      }
      ctx.render();
      if (refund === mine) showSaid();
    });
  }

  function csv(ctx) {
    var params = query(ctx);
    params.set('format', 'csv');
    var name = 'transactions.csv';
    root.fetch(root.CrmUi.liveApi() + '/v1/billing/transactions?' + params.toString(), { headers: { authorization: 'Bearer ' + ctx.token() } }).then(function (res) {
      if (!res.ok) return res.json().then(function (body) { throw new Error(messageOf({ body: body }, '')); });
      return res.text().then(function (text) {
        var url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
        var link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      });
    }).catch(function (err) { ctx.toast('bad', (err && err.message) || 'The file did not download. Try again.'); });
  }

  function loadControls(ctx) {
    var key = signedIn(ctx);
    if (controls && controls.key === key) return;
    var mine = { key: key, state: 'loading', body: null };
    controls = mine;
    ctx.api('/v1/billing/controls').then(function (res) {
      if (controls !== mine) return;
      mine.state = res && res.ok && res.body ? 'ready' : 'hidden';
      mine.body = mine.state === 'ready' ? res.body : null;
      ctx.render();
    });
  }

  function schoolOfAccount(ctx, account) {
    var id = { goninja_waunakee: 'goninjaW', goninja_verona: 'goninjaV' }[account] || account;
    var school = ctx.school(id);
    return (school && school.name) || account;
  }

  function controlsHtml(ctx) {
    var esc = ctx.esc;
    if (!signedIn(ctx)) return '';
    loadControls(ctx);
    if (controls.state !== 'ready') return '';
    var body = controls.body;
    function toggle(name, label, text) {
      return '<div class="fee-row"><div><strong>' + label + '</strong><div class="meta">' + text + '</div></div>' +
        '<button type="button" class="chip' + (body[name] ? ' on' : '') + '" data-act="tx-control" data-name="' + name + '" aria-pressed="' + (body[name] ? 'true' : 'false') + '"' + (savingControls || !body.canChange ? ' disabled' : '') + '>' + (body[name] ? 'On' : 'Off') + '</button></div>';
    }
    return '<section class="fee-panel"><h2>Refunds and returned payments</h2>' + (body.canChange ? '' : '<p class="meta">Only an owner can change these.</p>') + '<div class="fee-matrix">' +
      toggle('allowCardRefunds', 'Allow card refunds', 'Owners and managers can refund a card or bank payment from the payment history. An owner can always record a cash or check refund.') +
      (body.allowCardRefunds && !body.serverAllowsRefunds ? '<p class="note">Card refunds are still blocked on the server, so nobody can refund a card yet. Ask whoever runs the CRM to turn them on there.</p>' : '') +
      toggle('checkReturns', 'Check for returned payments', 'Once a day, look in Authorize.net for bank payments that were returned and card disputes. They go in the payment history with a note for staff. Nothing is charged again.') +
      (body.checkReturns ? body.returnProblems.map(function (row) {
        return '<p class="note">' + esc(schoolOfAccount(ctx, row.account)) + ' could not be checked. ' + esc(row.problem) + '</p>';
      }).join('') : '') + '</div></section>';
  }

  function toggleControl(ctx, name) {
    if (savingControls || !controls || !controls.body || !controls.body.canChange) return;
    var change = {};
    change[name] = !controls.body[name];
    savingControls = true;
    ctx.render();
    ctx.api('/v1/billing/controls', { method: 'PUT', body: change }).then(function (res) {
      savingControls = false;
      if (res && res.ok && res.body) {
        controls.body = res.body;
        readAgain();
        ctx.toast('ok', 'Saved.');
      } else ctx.toast('bad', messageOf(res, 'That was not saved. Try again.'));
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (!signedIn(ctx)) return false;
    if (act === 'tx-live-filter' || act === 'tx-live-clear') {
      var clear = act === 'tx-live-clear';
      var had = { from: filters.from, to: filters.to, q: filters.q };
      ['from', 'to', 'method', 'type', 'q'].forEach(function (name) {
        var node = document.getElementById('tx-' + name);
        if (clear || node) filters[name] = clear ? '' : node.value.trim();
      });
      if (clear) { filters.days = 'month'; filters.place = filters.placeName = filters.placeAt = ''; moreOpen = false; }
      else if (filters.from !== had.from || filters.to !== had.to) filters.days = '';
      // Somebody who looks for a name or an amount rarely knows the month. A button after the search narrows it again.
      else if (filters.days && filters.q && filters.q !== had.q) filters.days = 'all';
      settleDates();
      fill();
      if (filters.from && filters.to && filters.to < filters.from) { ctx.toast('bad', 'The last date is before the first date.'); return true; }
      filters.offset = 0;
      readAgain();
      ctx.render();
      return true;
    }
    if (act === 'tx-days') { filters.days = el.getAttribute('data-days') || 'month'; filters.offset = 0; settleDates(); fill(); ctx.render(); return true; }
    if (act === 'tx-more') { moreOpen = true; ctx.render(); return true; }
    if (act === 'tx-place-clear') { filters.place = filters.placeName = filters.placeAt = ''; filters.offset = 0; ctx.render(); return true; }
    if (act === 'tx-live-page') { filters.offset = Number(el.getAttribute('data-offset')) || 0; ctx.render(); root.scrollTo(0, 0); return true; }
    if (act === 'tx-live-reload') { list = null; ctx.render(); return true; }
    if (act === 'tx-live-csv') { csv(ctx); return true; }
    if (act === 'tx-history' || act === 'tx-history-again') {
      if (!history || history.state !== 'ready') return true;
      if (act === 'tx-history') history.open = !history.open;
      if (history.open && (!history.detail || history.detail === 'error')) loadHistoryDetail(ctx);
      else ctx.render();
      return true;
    }
    if (act === 'tx-history-find') {
      ['method', 'type'].forEach(function (name) { filters[name] = ''; });
      filters.q = el.getAttribute('data-q') || '';
      filters.days = 'all';
      settleDates();
      fill();
      filters.offset = 0;
      // The rows are at the top of the page, so the check folds away. It opens again where it was.
      if (history) history.open = false;
      readAgain();
      ctx.render();
      root.scrollTo(0, 0);
      return true;
    }
    if (act === 'tx-control') { toggleControl(ctx, el.getAttribute('data-name')); return true; }
    if (act === 'tx-refund') {
      var rows = el.getAttribute('data-where') === 'member' ? memberRows : (list && list.body && list.body.transactions) || [];
      var row = rows[Number(el.getAttribute('data-index'))];
      if (!row || row.paymentRef !== el.getAttribute('data-ref')) return true;
      if (openAgain(ctx, row)) return true;
      refund = { row: row, key: newKey(), step: 'edit', most: row.refundableCents, amount: dollars(row.refundableCents), reason: '', message: '', busy: false };
      pickCamp(ctx);
      lookBooking(ctx);
      ctx.render();
      return true;
    }
    if (act === 'tx-receipt') {
      mail = { ref: el.getAttribute('data-ref'), about: el.getAttribute('data-about') || '', ask: el.getAttribute('data-ask') === '1', key: newKey(), email: '', message: '', busy: false, done: false };
      ctx.render();
      return true;
    }
    if (mail && act === 'tx-receipt-send') { sendReceipt(ctx); return true; }
    if (mail && act === 'tx-receipt-close') { if (!mail.busy) { mail = null; ctx.render(); } return true; }
    if (!refund) return false;
    // The other half of a double press on Refund now. Its new button is in the same place, and nobody has read the answer yet.
    if (/^tx-refund-(send|back|review|reload|cancel)$/.test(act) && Date.now() - (refund.saidAt || 0) < 700) return true;
    if (act === 'tx-refund-part') { if (!refund.busy) { refund.reason = typed('tx-refund-reason', refund.reason); choosePart(ctx, el.getAttribute('data-id')); ctx.render(); } return true; }
    if (act === 'tx-refund-why') { if (!refund.busy) { refund.reason = typed('tx-refund-reason', refund.reason); keptFor(el.getAttribute('data-id')); ctx.render(); } return true; }
    if (act === 'tx-refund-keeps') { if (!refund.busy) { refund.amount = typed('tx-refund-amount', refund.amount); refund.reason = typed('tx-refund-reason', refund.reason); refund.keeps = !refund.keeps; ctx.render(); } return true; }
    if (act === 'tx-refund-review') { review(ctx); return true; }
    if (act === 'tx-refund-back') { if (!refund.busy) { var kept = refund.step === 'refused'; refund.step = 'edit'; refund.code = ''; if (!kept) refund.message = ''; ctx.render(); if (kept) showSaid(); } return true; }
    if (act === 'tx-refund-send') { send(ctx); return true; }
    if (act === 'tx-refund-cancel') { if (!refund.busy && !refund.canceling && refund.step === 'done') cancelBooking(ctx, refund); return true; }
    if (booking() && booking().handle(act, el, ctx, refund)) return true;
    if (act === 'tx-refund-close') { if (!refund.busy && !refund.canceling) { refund = null; ctx.render(); } return true; }
    if (act === 'tx-refund-reload') { root.location.reload(); return true; }
    // The page opens Parties. This window only gets out of the way.
    if (act === 'party-list' && !refund.busy) refund = null;
    return false;
  }

  /** Opens on the dates and the school another page is showing. The page itself is opened by its link. */
  function show(want) {
    filters = { from: want.from || '', to: want.to || '', method: want.method || '', type: want.type || '', q: '', offset: 0, days: '', place: want.place || '', placeName: want.placeName || '', placeAt: '' };
    DAYS.forEach(function (row) {
      var dates = datesOf(row[0]);
      if (!filters.days && dates[0] === filters.from && dates[1] === filters.to) filters.days = row[0];
    });
    moreOpen = false;
    fill();
  }

  root.CrmTransactions = { at: at, show: show, page: page, memberHtml: memberHtml, dialog: dialog, openRefund: openRefund, sendRefund: sendRefund, newKey: newKey, controlsHtml: controlsHtml, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
