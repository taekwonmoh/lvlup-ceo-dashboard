/* Payments to fix on the live desk: one card for each family with a declined payment, an expired
   card, or tuition that waits for an answer. It was two pages, Failed payments and Card rescue,
   and both old links open it. "Try again" puts a bill back in the next morning run. "Charge now"
   is for an owner: it opens the Billing run page's own question and sends its own request, so
   there is one way to charge a bill. Nothing here charges a card or sends anything by itself,
   and each message is what the server answered. */
(function (root) {
  var failed = null; // { key, state: 'loading' | 'ready' | 'error', body, message }
  var rescue = null;
  var form = null; // the open question on a card: { id, kind: 'note' | 'paid' | 'resolve' | 'close' | 'link', link }
  var more = {}; // the cards whose More is open
  var folds = {};
  var busy = false;

  function messageOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function day(iso) {
    return iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) : '';
  }
  function schoolName(ctx, id) { var row = ctx.school(id); return (row && row.name) || id; }
  function btn(act, label, id, extra) {
    return '<button type="button" class="big' + (extra || '') + '" data-act="' + act + '" data-id="' + id + '"' + (busy ? ' disabled' : '') + '>' + label + '</button>';
  }
  function profile(ctx, id, name, at) { return id ? '<button type="button" class="big" data-act="open-member" data-id="' + ctx.esc(id) + '" data-name="' + ctx.esc(name || '') + '" data-school="' + ctx.esc(at || '') + '">Open profile</button>' : ''; }
  function scopeOf(ctx) { return ctx.schoolId ? ctx.schoolId() : 'all'; }
  function count(n, one, many) { return Number(n).toLocaleString('en-US') + ' ' + (n === 1 ? one : many || one + 's'); }

  /** Loads once for each sign-in. A failed load waits for "Try again". */
  function fetchList(ctx, old, path, field, set) {
    var key = String((ctx.token && ctx.token()) || '') + '|' + path;
    if (old && old.key === key) return old;
    var mine = { key: key, state: 'loading', body: null, message: '' };
    set(mine);
    ctx.api(path).then(function (res) {
      var ok = !!(res && res.ok && res.body && Array.isArray(res.body[field]));
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : messageOf(res, 'This list did not load.');
      ctx.render();
    });
    return mine;
  }
  function loadFailed(ctx) { return fetchList(ctx, failed, '/v1/billing/failed-payments', 'payments', function (next) { failed = next; }); }
  function loadRescue(ctx) { return fetchList(ctx, rescue, '/v1/billing/card-rescue?school=all', 'cases', function (next) { rescue = next; }); }

  /** Forget what was loaded, so the page asks again when it is drawn. */
  function reload() { failed = null; rescue = null; }

  function waiting(ctx, list) {
    if (list.state === 'loading') return '<p class="quiet" role="status">Loading.</p>';
    return '<p class="note" role="alert">' + ctx.esc(list.message) + ' <button type="button" class="textbtn" data-act="fp-reload">Try again</button></p>';
  }

  /** What the bank answered, in words for a phone call. Anything else is shown as it came. */
  var PLAIN = {
    'this transaction has been declined.': 'The bank said no to this card. It did not say why.',
    'declined.': 'The bank said no to this card. It did not say why.',
    'the credit card has expired.': 'The card has expired.',
    'the credit card number is invalid.': 'The card number is not right any more.',
  };
  function plain(text) { return PLAIN[String(text || '').trim().toLowerCase()] || text || ''; }
  function phoneText(phone) {
    var digits = String(phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    return digits.length === 10 ? '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6) : String(phone || '');
  }

  /** An older server sends no cards. Its rows are put together by family here. */
  function cardsOf(body, cases) {
    if (Array.isArray(body.cards)) return body.cards;
    var by = {};
    var order = [];
    function add(key, row, group) {
      if (!by[key]) { by[key] = { key: key, familyId: row.familyId || null, memberId: row.memberId, names: row.memberName, locationId: row.locationId, locationIds: [], group: group, owedCents: 0, paymentIds: [], unclearCount: 0, cases: [], contact: null }; order.push(by[key]); }
      if (by[key].names.split(', ').indexOf(row.memberName) < 0) by[key].names += ', ' + row.memberName;
      if (by[key].locationIds.indexOf(row.locationId) < 0) by[key].locationIds.push(row.locationId);
      return by[key];
    }
    body.payments.forEach(function (row) { add(row.familyId || row.id, row, row.kind === 'waiting' ? 'look' : 'declined').paymentIds.push(row.id); });
    cases.forEach(function (row) {
      var bill = body.payments.filter(function (one) { return one.memberId === row.memberId && (!one.rescueId || one.rescueId === row.id); })[0];
      if (bill) { bill.rescueId = row.id; if (bill.followupNote == null) bill.followupNote = row.followupNote; }
      else add('case:' + row.id, row, 'declined').cases.push({ id: row.id, amountCents: row.amountCents, declinedOn: row.declinedOn, reason: row.declineReason, followupNote: row.followupNote, memberName: row.memberName, locationId: row.locationId, memberId: row.memberId });
    });
    body.expired.forEach(function (row) { if (!by[row.familyId]) add(row.familyId, row, 'expired'); });
    return order;
  }

  function questionHtml(ctx, id) {
    if (!form || form.id !== id) return '';
    var key = ctx.esc(id);
    var node = document.getElementById('fp-note-' + id);
    if (form.kind === 'link') return '<div class="note"><label>Copy this link and send it to the family<input id="fp-link" readonly value="' + ctx.esc(form.link) + '"></label>' + btn('fp-form-close', 'Done', key) + '</div>';
    if (form.kind === 'note') return '<div class="note"><label>What happened, or who you talked to<input id="fp-note-' + key + '" maxlength="1000" value="' + ctx.esc(node ? node.value : '') + '"></label><div class="profile-actions">' + btn('fp-note-save', 'Save note', key, ' primary') + btn('fp-form-close', 'Cancel', key) + '</div></div>';
    var ask = {
      paid: ['Was this really paid?', ctx.mayCash === false ? 'Use this after a card or bank payment went through. If the family paid by cash or check, ask an owner.' : 'The bill is closed and nothing tries to collect it again. This does not record any money.', 'fp-paid-yes', 'Yes, it is paid'],
      resolve: ['Stop following up on this?', 'It leaves this list and is not tried again by itself. The family still owes it.', 'fp-resolve-yes', 'Yes, stop'],
      close: ['Mark this resolved?', 'It leaves this list. This does not record any money, and nothing is charged.', 'fp-close-yes', 'Yes, it is resolved'],
    }[form.kind];
    return '<div class="note"><p><strong>' + ask[0] + '</strong> ' + ask[1] + '</p><div class="profile-actions">' + btn(ask[2], ask[3], key, ' primary') + btn('fp-form-close', 'Cancel', key) + '</div></div>';
  }

  /** The card link, the note, and the two ways to be done with it. They belong to the follow-up of one bill. */
  function actsHtml(ctx, bill, links, extra) {
    var id = ctx.esc(bill.rescueId || bill.id);
    var open = more[bill.id] === true;
    // Only when the server offered it, which it does for a login that may charge and a bill that can be charged now.
    var offer = bill.chargeNow && bill.chargeNow.totalCents && root.CrmBillingRun && root.CrmBillingRun.askCharge ? bill.chargeNow : null;
    var theirs = !!(offer && bill.gymdeskShows);
    var acts = (offer ? btn('fp-charge', theirs ? 'Charge it here, ' + ctx.esc(ctx.money(offer.totalCents)) : 'Charge ' + ctx.esc(ctx.money(offer.totalCents)) + ' now', ctx.esc(bill.id), theirs ? '' : ' primary') : '') +
      (bill.canRetry ? btn(bill.kind === 'share' ? 'fp-share-retry' : 'fp-retry', 'Try again with the next run', ctx.esc(bill.id), offer && !theirs ? '' : ' primary') : bill.rescue && bill.rescue.canRetry ? btn('fp-rescue-retry', 'Try again with the next run', id, offer && !theirs ? '' : ' primary') : '') +
      (bill.rescueId && links.save && links.send ? btn('fp-send', 'Send card link', id) : '') + (bill.rescueId && links.save ? btn('fp-link', 'Copy card link', id) : '') +
      (bill.rescueId ? btn('fp-note', 'Add a note', id) : '');
    var done = !links.close ? '' : bill.rescueId ? btn('fp-paid', 'Mark paid', id) + btn('fp-resolve', 'Stop following up', id) : '';
    if (links.close && bill.kind === 'old') done += btn('fp-close', 'Mark resolved', ctx.esc(bill.id));
    if (!acts && !done && !extra) return '';
    return '<div class="profile-actions">' + acts + (extra || '') + (done ? '<button type="button" class="big" data-act="fp-more" data-id="' + ctx.esc(bill.id) + '" aria-expanded="' + open + '">' + (open ? 'Less' : 'More') + '</button>' : '') + '</div>' +
      (open && done ? '<div class="profile-actions fp-done">' + done + '</div>' : '') + questionHtml(ctx, bill.rescueId || bill.id) + (bill.kind === 'old' && bill.rescueId ? questionHtml(ctx, bill.id) : '');
  }

  function billHtml(ctx, bill, links, one, open) {
    var esc = ctx.esc;
    var facts = [one ? '' : bill.memberName, bill.payerName ? bill.payerName + '’s share' : '', bill.planName, bill.dueOn ? (bill.kind === 'old' || bill.kind === 'case' ? 'declined ' : 'due ') + day(bill.dueOn) : '', bill.attempt ? 'tried ' + (bill.attempt === 1 ? 'once' : Number(bill.attempt) + ' times') : ''].filter(Boolean).join(' · ');
    var link = bill.rescue && (bill.rescue.cardUpdatedAt ? 'New card saved' : bill.rescue.linkOpened ? 'They opened the card link' : bill.rescue.linkSent ? 'Card link sent' : '');
    facts = facts.charAt(0).toUpperCase() + facts.slice(1);
    var next = [bill.nextText, link].filter(Boolean).join(' · ');
    return '<div class="fp-bill">' + (one ? '' : '<div class="split"><strong>' + esc(facts) + '</strong><strong class="tabular">' + (bill.amountCents == null ? '' : esc(ctx.money(bill.amountCents))) + '</strong></div>') +
      (one && facts ? '<div class="meta">' + esc(facts) + '</div>' : '') +
      '<p>' + esc(plain(bill.reason)) + '</p>' + (bill.note && bill.note !== bill.reason ? '<p class="meta">' + esc(bill.note) + '</p>' : '') +
      (next ? '<p class="fp-next">' + (/^next\b/i.test(next) ? '' : '<span class="meta">Next</span> ') + esc(next) + '</p>' : '') +
      (bill.followupNote ? '<p class="fp-note"><span class="meta">Last note</span> ' + esc(bill.followupNote) + '</p>' : '') + actsHtml(ctx, bill, links, open) + '</div>';
  }

  /** The parent who pays, with the number to call. Text opens a message for you to write, sent from the school's own number. */
  function contactHtml(ctx, card) {
    var esc = ctx.esc;
    var who = card.contact;
    if (!who || !(who.phone || who.email)) return '';
    var student = card.bills.filter(function (bill) { return bill.memberId === card.memberId; })[0];
    var text = who.phone && !who.noTexts && card.memberId && ctx.can && ctx.can('messaging');
    return '<div class="fp-contact"><div><strong>' + esc(who.name || 'Parent') + '</strong><div class="meta">' + esc([phoneText(who.phone), who.phone ? '' : who.email].filter(Boolean).join(' · ')) + (who.noTexts ? ' · asked not to be texted' : '') + '</div></div>' +
      (text ? '<div class="fp-reach"><button type="button" class="big" data-act="compose-member" data-id="' + esc(card.memberId) + '" data-name="' + esc((student && student.memberName) || card.names) + '" data-channel="text" aria-label="Text ' + esc(who.name || 'the parent') + '">Text</button></div>' : '') + '</div>';
  }

  function cardHtml(ctx, card, links) {
    var esc = ctx.esc;
    var bills = card.bills;
    // What is owed, so the cards add up to Past due. A bill that may be paid already shows its amount and is not owed.
    var owed = bills.reduce(function (sum, bill) { return sum + (bill.owedCents || 0); }, 0);
    var total = owed || bills.reduce(function (sum, bill) { return sum + (bill.amountCents || 0); }, 0);
    var at = scopeOf(ctx) === 'all' ? card.locationIds.map(function (id) { return schoolName(ctx, id); }).join(', ') : '';
    var one = bills.length === 1;
    return '<article class="card fp-card" data-family="' + esc(card.key) + '"><div class="split"><strong class="fp-names">' + esc(card.names) + '</strong><strong class="tabular fp-total">' + (total ? esc(ctx.money(total)) : '') + '</strong></div>' +
      '<div class="meta">' + esc([at, bills.length > 1 ? count(bills.length, 'payment') : '', !owed && total && bills.some(function (bill) { return bill.owedCents != null; }) ? 'not counted in past due' : owed && bills.some(function (bill) { return bill.amountCents && !bill.owedCents; }) ? 'the amount is what is past due' : ''].filter(Boolean).join(' · ')) + '</div>' + contactHtml(ctx, card) +
      (card.unclearCount ? '<p>' + (card.unclearCount === 1 ? 'A charge has' : count(card.unclearCount, 'charge') + ' have') + ' no clear answer. ' + (card.unclearCount === 1 ? 'It is' : 'They are') + ' at the top of this page, under Charges to check.</p>' : '') +
      (bills.length ? bills.map(function (bill, at) { return billHtml(ctx, bill, links, one, at === bills.length - 1 ? profile(ctx, bill.memberId || card.memberId, bill.memberName, bill.locationId) : ''); }).join('')
        : (card.expired ? '<p>Every saved card is past its date, so the next payment will fail. Ask for a new card.</p>' : '') + '<div class="profile-actions">' + profile(ctx, card.memberId, card.names, card.locationId) + '</div>') + '</article>';
  }

  var GROUPS = [
    ['declined', 'Declined', 'A card or bank account said no. Call these families first.'],
    ['expired', 'Card expired', 'Nothing has failed yet. They need a new card before the next payment.'],
    ['look', 'Needs a look', 'Somebody has to answer a question before the CRM bills these. An owner answers them under Billing, Billing run.'],
  ];

  function fold(ctx, id, title, inside) {
    var on = folds[id] === true;
    return '<section class="br-fold"><button type="button" class="br-fold-head" data-act="fp-fold" data-id="' + id + '" aria-expanded="' + on + '"><span>' + ctx.esc(title) + '</span><span aria-hidden="true">' + (on ? '▴' : '▾') + '</span></button>' + (on ? '<div class="br-fold-body">' + inside() + '</div>' : '') + '</section>';
  }

  /** Every family once, for the school at the top. Today counts the same cards. */
  function fixHtml(ctx) {
    var list = loadFailed(ctx);
    var extra = loadRescue(ctx);
    if (list.state !== 'ready') return waiting(ctx, list);
    var esc = ctx.esc;
    var scope = scopeOf(ctx);
    var body = list.body;
    var cases = extra.state === 'ready' ? extra.body.cases : [];
    // An older server does not say who may close one. It checks by itself.
    var links = { close: body.mayClose !== false, save: extra.state === 'ready' && extra.body.canSaveCard, send: extra.state === 'ready' && extra.body.canSend };
    var here = function (row) { return scope === 'all' || row.locationId === scope; };
    var byId = {};
    body.payments.forEach(function (row) { byId[row.id] = row; });
    var rescues = {};
    cases.forEach(function (row) { rescues[row.id] = row; });
    // Shares of a split bill are in their own list above this one, when that list loaded.
    var apart = !!root.CrmSplitUnpaid && root.CrmSplitUnpaid.lists();
    var elsewhere = function (row) { return apart && !!row && row.kind === 'share'; };
    var cards = cardsOf(body, cases).filter(function (card) {
      if (elsewhere(byId[card.paymentIds[0]]) && !card.unclearCount && !(card.cases || []).length && card.group !== 'expired' && card.paymentIds.every(function (id) { return elsewhere(byId[id]); })) return false;
      return scope === 'all' || card.locationIds.indexOf(scope) >= 0;
    }).map(function (card) {
      var bills = card.paymentIds.map(function (id) { return byId[id]; }).filter(function (row) { return row && !elsewhere(row); }).concat((card.cases || []).map(function (open) {
        return { id: open.id, kind: 'case', memberId: open.memberId, memberName: open.memberName, locationId: open.locationId, planName: '', dueOn: open.declinedOn, amountCents: open.amountCents, reason: open.reason, attempt: 0, nextText: (rescues[open.id] || {}).retryLabel || '', note: null, canRetry: false, owedCents: 0, rescueId: open.id, followupNote: open.followupNote };
      })).filter(here).map(function (bill) { return Object.assign({}, bill, { rescue: rescues[bill.rescueId] }); });
      return Object.assign({}, card, { bills: bills, expired: card.group === 'expired' || (!bills.length && !card.unclearCount), group: !bills.length && !card.unclearCount ? 'expired' : card.group });
    });
    var owed = 0;
    cards.forEach(function (card) { card.bills.forEach(function (bill) { owed += bill.owedCents || 0; }); });
    var disputed = body.payments.filter(function (row) { return row.disputed && here(row); });
    var gymdesk = (body.gymdesk || []).filter(here);
    var html = '<div class="br-page fp-page">' + (body.chargingOn ? '' : '<div class="note" role="note">Automatic billing is off, so nothing is tried again by itself.</div>') +
      (cards.length ? '<p class="fp-sum"><strong>' + count(cards.length, 'family', 'families') + '</strong>' + (owed ? ' · <strong class="tabular">' + esc(ctx.money(owed)) + '</strong> past due' : '') + '</p>' : '<p class="quiet">' + (body.payments.some(function (row) { return elsewhere(row) && here(row); }) ? 'No other failed payments.' : 'Nobody has a payment to fix.') + '</p>') +
      (extra.state === 'error' && body.payments.some(function (row) { return row.rescueId; }) ? '<p class="note" role="alert">Card links did not load. <button type="button" class="textbtn" data-act="fp-reload">Try again</button></p>' : '') +
      (extra.state === 'ready' && cards.some(function (card) { return card.bills.some(function (bill) { return bill.rescueId; }); })
        ? (!links.save ? '<p class="meta">To save a new card, open the family\'s profile and add it there. Then try the payment again from here.</p>' : links.send ? '' : '<div class="note" role="note">The CRM cannot text or email these links right now. Copy the link and send it yourself.</div>') : '');
    GROUPS.forEach(function (group) {
      var mine = cards.filter(function (card) { return card.group === group[0]; });
      if (mine.length) html += '<h2>' + group[1] + ' (' + mine.length.toLocaleString('en-US') + ')</h2><p class="meta">' + group[2] + '</p>' + mine.map(function (card) { return cardHtml(ctx, card, links); }).join('');
    });
    if (disputed.length) html += fold(ctx, 'disputed', 'With the bank (' + disputed.length + ')', function () {
      return '<p class="meta">The cardholder disputed these. Answer them in Authorize.net. They are not in the count above.</p>' + disputed.map(function (row) { return '<div class="card">' + billHtml(ctx, row, links, false, profile(ctx, row.memberId, row.memberName, row.locationId)) + '</div>'; }).join('');
    });
    if (gymdesk.length) html += fold(ctx, 'gymdesk', 'GymDesk could not collect (' + gymdesk.length + ', ' + ctx.money(gymdesk.reduce(function (sum, row) { return sum + row.amountCents; }, 0)) + ')', function () {
      return '<p class="meta">From the last 60 days, with no payment since. The CRM does not bill these and they are not in Past due, because GymDesk does not say which ones somebody let go. Call the family if it is still owed, and record what they pay.</p>' + gymdesk.map(function (row) {
        return '<div class="br-line"><strong>' + esc(row.memberName) + '</strong><span class="meta">' + esc([ctx.money(row.amountCents), row.description, 'tried ' + day(row.failedOn), scope === 'all' ? schoolName(ctx, row.locationId) : ''].filter(Boolean).join(' · ')) + '</span>' +
          (row.memberId ? '<button type="button" class="textbtn" data-act="open-member" data-id="' + esc(row.memberId) + '" data-name="' + esc(row.memberName) + '" data-school="' + esc(row.locationId) + '">Open profile</button>' : '') + '</div>';
      }).join('');
    });
    return html + '</div>';
  }

  function post(ctx, path, body, done) {
    busy = true;
    ctx.render();
    ctx.api('/v1/billing/' + path, { method: 'POST', body: body }).then(function (res) {
      busy = false;
      if (res && res.ok && res.body) done(res.body);
      else ctx.toast('bad', messageOf(res, 'No answer came back. Load the page again to see what was saved.'));
      ctx.render();
    });
  }

  function sentText(body) {
    if (body.disabled) return ['bad', 'Texts and emails are off. Nothing was sent.'];
    var how = [['email', 'email'], ['text', 'text']].filter(function (pair) { return body[pair[0]] && body[pair[0]].status === 'sent'; }).map(function (pair) { return pair[1]; });
    if (how.length) return ['ok', 'The link was sent by ' + how.join(' and ') + '.'];
    if (body.sent) return ['ok', 'This link was already sent.'];
    return ['bad', 'The link was not sent. Copy it and send it yourself.'];
  }

  function handle(act, el, ctx) {
    if (act.slice(0, 3) !== 'fp-') return false;
    if (busy) return true;
    var id = el.getAttribute('data-id') || '';
    var one = 'card-rescue/' + encodeURIComponent(id);
    var close = function (text) { return function () { form = null; reload(); ctx.toast('ok', text); }; };
    var queued = function (body) { reload(); ctx.toast(body.billingEnabled ? 'ok' : 'bad', body.message); };
    if (act === 'fp-reload') { reload(); ctx.render(); }
    else if (act === 'fp-more') { more[id] = !more[id]; form = null; ctx.render(); }
    else if (act === 'fp-fold') { folds[id] = !folds[id]; ctx.render(); }
    else if (act === 'fp-charge') {
      var bill = failed && failed.body ? failed.body.payments.filter(function (row) { return row.id === id; })[0] : null;
      // The bill as the Billing run question reads it. It sends back the amount, the card, and what GymDesk showed.
      if (bill && bill.chargeNow && root.CrmBillingRun && root.CrmBillingRun.askCharge) {
        root.CrmBillingRun.askCharge(ctx, { id: bill.id, memberNames: bill.memberName, locationId: bill.locationId, dueOn: bill.dueOn, chargeNow: bill.chargeNow, gymdeskShows: bill.gymdeskShows || null, gymdeskPaid: bill.gymdeskPaid || [], reasonText: bill.reason, note: bill.note });
      }
    }
    else if (act === 'fp-retry') post(ctx, 'failed-payments/' + encodeURIComponent(id) + '/retry', {}, queued);
    else if (act === 'fp-close-yes') post(ctx, 'failed-payments/' + encodeURIComponent(id) + '/resolve', {}, close('Marked resolved.'));
    else if (act === 'fp-share-retry') {
      busy = true;
      ctx.render();
      ctx.api('/v1/billing/shares/' + encodeURIComponent(id) + '/retry', { method: 'POST', body: {} }).then(function (res) {
        busy = false;
        if (res && res.ok && res.body) queued(res.body);
        else ctx.toast('bad', messageOf(res, 'No answer came back. Load the page again to see what was saved.'));
        ctx.render();
      });
    }
    else if (act === 'fp-rescue-retry') post(ctx, one + '/retry', {}, queued);
    else if (act === 'fp-link') {
      post(ctx, one + '/link', {}, function (body) { form = { id: id, kind: 'link', link: (body.link && (body.link.url || body.link.path)) || '' }; });
    } else if (act === 'fp-send') {
      post(ctx, one + '/send', {}, function (body) { var said = sentText(body); reload(); ctx.toast(said[0], said[1]); });
    } else if (act === 'fp-note' || act === 'fp-paid' || act === 'fp-resolve' || act === 'fp-close') { form = { id: id, kind: act.slice(3) }; ctx.render(); }
    else if (act === 'fp-form-close') { form = null; ctx.render(); }
    else if (act === 'fp-note-save') {
      var node = document.getElementById('fp-note-' + id);
      if (!node || !node.value.trim()) ctx.toast('bad', 'Write the note first.');
      else post(ctx, one + '/note', { note: node.value.trim() }, close('Note saved.'));
    } else if (act === 'fp-paid-yes') post(ctx, one + '/resolve', { paid: true }, close('Marked paid. It will not be tried again.'));
    else if (act === 'fp-resolve-yes') post(ctx, one + '/resolve', { paid: false }, close('Taken off this list.'));
    return true;
  }

  root.CrmFailedDesk = { fixHtml: fixHtml, reload: reload, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
