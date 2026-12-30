/* Booking of camps, nights and Movement Academy classes, for staff: the switch for goninja.net, the prices, one date on or off
 * the website, what needs a look, and one paid child: what was paid, what goes back today, moving,
 * and taking off, and the free credits. "Book for a family" is in gn-caller.js.
 * No money moves here. Refund opens the ordinary refund window, and a person presses it there.
 * Everything waits until the server says `may.booking`, so this file also works with the Worker from before. */
(function (root) {
  var UNIT = { summer_week: 'week', no_school_day: 'day', parent_night_out: 'night', movement_academy: 'class' };
  /** The page of a kind of date. */
  function tabOf(kind) { return kind === 'parent_night_out' ? 'nights' : kind === 'movement_academy' ? 'academy' : 'camps'; }
  var COPIED = 'Copied. Send it to the family yourself. The CRM sends nothing.';
  var open = false;   // the panel with the switch and the prices
  var placeAt = '';   // the location in it, when both are on screen
  var sheet = null;
  var opener = '';
  var refunding = ''; // the refund window is being opened for this one
  var trouble = '';   // why it did not open
  var keeping = '';   // "still coming" is being saved for this one
  var opening = {};   // dates that are going on or off the website
  var wrong = {};     // what the server said about one
  var creditsOpen = false; // the list of free credits
  var CREDIT_KINDS = { no_school_day: true, parent_night_out: true };

  function kit() { return root.CrmGnKid; }
  function camps() { return root.CrmCampsDesk; }
  function enc(id) { return encodeURIComponent(id); }
  function short(date) { return kit().dayText(date, { month: 'short', day: 'numeric', year: 'numeric' }); }
  function hashOf(s) { return s.source === 'after_school' ? '#afterschool' : '#' + tabOf(s.kind) + '/' + (s.id || s.sessionId); }

  /* ---- reading ---- */
  function places(ctx) { var list = (ctx.side.sides() || {}).camps || []; return ctx.locations.filter(function (id) { return list.indexOf(id) >= 0; }); }
  /** The server knows about booking, and this login may see it. */
  function ready(ctx) { var body = camps() && camps().on(ctx) ? camps().data(ctx).body : null; return !!(body && body.may.booking); }
  function data(ctx, place) { return kit().ask(ctx, 'booking|' + place, '/v1/goninja/booking?locationId=' + enc(place), 'programs'); }
  function bodyOf(ctx, place) { return ready(ctx) ? data(ctx, place).body : null; }
  function put(body) { if (body && body.locationId) kit().each('booking|' + body.locationId, function (had) { Object.assign(had, body); }); }
  function putAttention(place, attention) { if (attention) kit().each('booking|' + place, function (had) { had.attention = attention; }); }
  function reread() { ['booking|', 'sessions|', 'roster|', 'kidspots|', 'credits'].forEach(kit().stale); }
  function program(body, kind) { return body ? body.programs.filter(function (row) { return row.kind === kind; })[0] || null : null; }
  /** Some location on the screen lets this login take a card for a caller. */
  function mayBook(ctx) { return ready(ctx) && places(ctx).some(function (id) { var body = data(ctx, id).body; return !!(body && body.may.book); }); }
  function datesOf(ctx, place, kind) {
    var body = camps().data(ctx).body;
    return ((body && body.sessions) || []).filter(function (s) { return s.locationId === place && (!kind || s.kind === kind) && s.status === 'on' && s.to >= ctx.today; });
  }

  /* ---- words ---- */
  function tag(ctx, tone, icon, words) { return '<span class="gn-tag ' + tone + '">' + (icon ? ctx.icon(icon) : '') + ctx.esc(words) + '</span>'; }
  function priceHtml(ctx, s) {
    // A login without payments at this location gets no price at all.
    if (s.listCents === undefined) return '';
    if (s.listCents == null) return tag(ctx, 'warn', 'alert', 'No price yet');
    return '<span class="gn-price">' + ctx.money(s.priceCents) + (s.priceCents < s.listCents ? ' <s class="gn-quiet"><span class="gn-sr">instead of </span>' + ctx.money(s.listCents) + '</s>' : '') + '</span>';
  }
  /** The website can still take a booking for this date. A class: until its first class starts. A server from before says nothing, and then it is until the day before. */
  function notBegun(ctx, s) { return typeof s.notBegun === 'boolean' ? s.notBegun : s.from > ctx.today; }
  /** On a date: is it on the website, and what does it cost today. */
  function siteHtml(ctx, s) {
    if (s.bookOpen === undefined || !ready(ctx) || s.status !== 'on' || s.to < ctx.today) return '';
    var one = program(bodyOf(ctx, s.locationId), s.kind);
    var words = !notBegun(ctx, s) ? '' : !s.bookOpen ? tag(ctx, '', '', 'Not on the website') : one && one.live ? tag(ctx, 'ok', 'check', 'On the website') : tag(ctx, '', '', 'Ready. The website is off');
    var price = priceHtml(ctx, s);
    return words || price ? '<p class="gn-site">' + words + price + '</p>' : '';
  }
  function keptHtml(s) { return s.checking ? '<p class="gn-quiet">' + (s.checking === 1 ? '1 of these spots is' : s.checking + ' of these spots are') + ' kept for a payment that is being checked.</p>' : ''; }
  function priceWords(ctx, prices) {
    return prices.map(function (row) { return ctx.money(row.cents) + (row.from ? ' from ' + short(row.from) : ''); }).join(', then ') || 'No price yet';
  }
  function earlyWords(ctx, early) {
    var rows = (early || []).map(function (step) { return step.percentOff + '% off through ' + short(step.until) + (step.until < ctx.today ? ' (ended)' : ''); });
    return rows.length ? rows.join(', then ') : 'None';
  }
  function facts(ctx, rows) { return '<dl class="gn-facts">' + rows.filter(Boolean).map(function (row) { return '<dt>' + row[0] + '</dt><dd>' + row[1] + '</dd>'; }).join('') + '</dl>'; }
  function box(ctx, id, label, value, attrs) { return '<label for="gb-f-' + id + '">' + label + '<input id="gb-f-' + id + '" data-fresh autocomplete="off" value="' + ctx.esc(value == null ? '' : value) + '"' + (attrs || ' maxlength="200"') + '></label>'; }
  function wrongHtml(ctx) { return sheet.bad ? '<div class="gn-wrong box" id="gk-bad" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + ctx.esc(sheet.bad) + '</span></div>' : ''; }
  function foot(ctx, act, label, tone) {
    if (sheet.leave) return kit().leaveHtml(ctx, 'gb-leave');
    return '<div class="gn-foot">' + kit().button(ctx, 'gb-close', 'Close', { disabled: sheet.busy }, 'big') + (act ? kit().button(ctx, act, sheet.busy ? 'Saving' : label, { disabled: sheet.busy || sheet.off }, 'big ' + (tone || 'primary')) : '') + '</div>';
  }
  function cents(words) {
    var text = String(words == null ? '' : words).replace(/[$,\s]/g, '');
    if (!text) return null;
    return /^\d{1,6}(\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : NaN;
  }
  function dollars(value) { return value == null ? '' : value % 100 ? (value / 100).toFixed(2) : String(value / 100); }

  /* ---- booking on goninja.net: the switch, the prices, the dates ---- */
  function panelHtml(ctx) {
    if (!ready(ctx)) return '';
    var k = kit();
    var ids = places(ctx);
    if (ids.indexOf(placeAt) < 0) placeAt = ids[0];
    var on = [], at = []; // the locations where it is on
    var known = true;
    var classes = ctx.kinds.indexOf('movement_academy') >= 0;
    ids.forEach(function (id) {
      var body = data(ctx, id).body;
      if (!body) known = false;
      ctx.kinds.forEach(function (kind) { var one = program(body, kind); if (one && one.on) { at.push(ctx.side.name(id)); on.push(one.name + (ids.length > 1 ? ' in ' + ctx.side.name(id) : '')); } });
    });
    // "Movement Academy in Waunakee and Verona", not the name once for each location.
    if (classes && on.length > 1) on = [on[0].replace(/ in .*$/, '') + ' in ' + at.join(' and ')];
    var html = '<section class="gn-card gn-net"><button type="button" class="gn-fold" id="gb-fold" data-act="gb-fold" aria-expanded="' + open + '"><span class="gn-row-words"><strong>Prices and booking on goninja.net</strong><span class="gn-quiet">' +
      (on.length ? 'Families can book ' + ctx.esc(on.length > 2 ? on.slice(0, -1).join(', ') + ' and ' + on[on.length - 1] : on.join(' and ')) : known ? 'Families cannot book here online yet' : 'Loading') + '</span></span>' + (known ? tag(ctx, on.length ? 'ok' : '', on.length ? 'check' : '', on.length ? 'On' : 'Off') : '') + '<span class="gn-arrow" aria-hidden="true">' + (open ? '−' : '+') + '</span></button>';
    if (!open) return html + '</section>';
    if (ids.length > 1) html += '<div class="gn-seg" role="group" aria-label="Location">' + ids.map(function (id) { return '<button type="button" id="gb-place-' + id + '" data-act="gb-place" data-id="' + id + '" class="' + (id === placeAt ? 'on' : '') + '" aria-pressed="' + (id === placeAt) + '">' + ctx.side.name(id) + '</button>'; }).join('') + '</div>';
    var row = data(ctx, placeAt);
    if (row.state === 'error') return html + k.errorHtml(ctx, row.message, 'gb-retry') + '</section>';
    if (!row.body) return html + '<p class="quiet" role="status">Loading.</p></section>';
    var body = row.body;
    html += ctx.kinds.map(function (kind) { return programHtml(ctx, body, program(body, kind)); }).join('');
    var fee = body.cardFee || {};
    return html + '<div class="gn-prog"><h3>The same for every ' + (classes ? 'class' : 'date') + '</h3>' + facts(ctx, [
      ['Money back', body.refundRules ? body.refundRules.map(function (rule) { return '<span class="gn-rule-of"><strong>' + ctx.esc(rule.name) + '</strong> ' + ctx.esc(rule.words) + '</span>'; }).join('') : ctx.esc(body.refundWords)],
      body.may.paid === false ? null : ['Card fee', fee.passThrough ? (fee.percentBps / 100) + '%' + (fee.fixedCents ? ' and ' + ctx.money(fee.fixedCents) : '') + ', paid by the family' : 'Not added'],
      ['Waiver', body.waiverVersion ? 'Families sign it online. Saved ' + short(String(body.waiverVersion).slice(0, 10)) + '.' : 'Not saved yet. Families sign at the front desk.'],
      body.bookEmail ? ['Booking email', body.bookEmail.on ? 'On. Whoever paid gets one email with the dates, the waiver step and the private page.' : 'Off. Families get only the card receipt.'] : null,
    ]) + (body.may.switches ? k.button(ctx, 'gb-waiver', body.waiverText ? 'Read or change the waiver' : 'Add the waiver', { id: 'gb-waiver' }, 'big') : '') + (body.may.switches && body.bookEmail ? k.button(ctx, 'gb-mail', 'Booking email', { id: 'gb-mail' }, 'big') : '') + '</div></section>';
  }

  function programHtml(ctx, body, one) {
    if (!one) return '';
    var k = kit();
    var list = datesOf(ctx, body.locationId, one.kind).filter(function (s) { return notBegun(ctx, s); });
    var student = one.prices.filter(function (row) { return row.afterSchoolCents != null; });
    var count = list.filter(function (s) { return s.bookOpen; }).length;
    return '<div class="gn-prog"><div class="gn-prog-head"><h3>' + ctx.esc(one.name) + '</h3>' + tag(ctx, one.live ? 'ok' : one.on ? 'warn' : '', one.live ? 'check' : one.on ? 'alert' : '', one.live ? 'On' : one.on ? 'On, but closed' : 'Off') + '</div>' +
      (one.whyNot && (one.on || body.may.switches) ? '<p class="gn-words' + (one.on ? ' shut' : '') + '"><span>' + ctx.esc(one.whyNot) + '</span></p>' : '') +
      (body.may.paid === false ? '' : one.ownPrices ? facts(ctx, [['Price', 'Each class has its own price. Open the class to change it. There is no early price.']]) : facts(ctx, [
        ['Price for each child', ctx.esc(priceWords(ctx, one.prices))],
        student.length ? ['Child in After School', ctx.esc(student.map(function (row) { return ctx.money(row.afterSchoolCents) + (row.from ? ' from ' + short(row.from) : ''); }).join(', then '))] : null,
        ['Early price', ctx.esc(earlyWords(ctx, one.early))],
      ])) +
      '<div class="gn-row-acts">' + (body.may.switches ? k.button(ctx, 'gb-switch', one.on ? 'Turn off' : 'Turn on', { id: 'gb-switch-' + one.kind, 'data-kind': one.kind, disabled: !one.on && !one.canTurnOn }, one.on ? 'big' : 'big primary') : '') +
      (body.may.prices && !one.ownPrices ? k.button(ctx, 'gb-prices', 'Change the prices', { id: 'gb-prices-' + one.kind, 'data-kind': one.kind }, 'big') : '') + '</div>' +
      (list.length ? '<p class="gn-quiet gn-count">' + count + ' of ' + list.length + (one.ownPrices ? (list.length === 1 ? ' class is' : ' classes are') : list.length === 1 ? ' date is' : ' dates are') + ' open for the website.' + (body.may.dates ? '' : ' An owner or a manager opens them.') + '</p>' : '<p class="gn-quiet">' + (one.ownPrices ? 'No classes yet.' : 'No dates yet.') + '</p>') +
      (body.may.dates && list.length ? '<ul class="gn-lines">' + list.map(function (s) {
        return '<li><span class="gn-row-words"><strong>' + ctx.esc(s.name) + '</strong><span class="gn-quiet">' + camps().dates(s) + (s.listCents === undefined ? '' : ' · ' + (s.listCents == null ? 'No price yet' : ctx.money(s.listCents))) + '</span>' + (wrong[s.id] ? '<span class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(wrong[s.id]) + '</span></span>' : '') + '</span>' + openButton(ctx, s, 'p') + '</li>';
      }).join('') + '</ul>' : '') + '</div>';
  }
  /** One press opens or closes one date. The tag beside it says what it is now. */
  function openButton(ctx, s, at) {
    var busy = !!opening[s.id];
    return '<button type="button" role="switch" aria-checked="' + !!s.bookOpen + '" class="gn-switch' + (s.bookOpen ? ' on' : '') + '" id="gb-open-' + at + '-' + s.id + '" data-act="gb-open" data-id="' + s.id + '" data-at="' + at + '"' + (busy ? ' disabled' : '') + '><i aria-hidden="true"></i><span>' + (busy ? 'Saving' : s.bookOpen ? 'Open' : 'Closed') + '<span class="gn-sr"> for booking on the website: ' + ctx.esc(s.name + ', ' + camps().dates(s)) + '</span></span></button>';
  }
  /** On the roster, for a manager. */
  function dateActsHtml(ctx, s, may) {
    if (!may.website || s.bookOpen === undefined || s.status !== 'on' || s.to < ctx.today || !ready(ctx)) return '';
    return '<div class="gn-dateacts">' + (notBegun(ctx, s) ? '<span class="gn-quiet">Website</span>' + openButton(ctx, s, 'r') : '') + (may.paid === false ? '' : kit().button(ctx, 'gb-date', 'Change the price', { id: 'gb-date', 'data-id': s.id }, 'textbtn')) + '</div>' +
      (wrong[s.id] ? '<p class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(wrong[s.id]) + '</span></p>' : '');
  }
  function setOpen(ctx, id, at) {
    var s = camps().find(ctx, id);
    if (!s || opening[id]) return;
    opening[id] = true;
    delete wrong[id];
    ctx.render();
    kit().send(ctx, '/v1/goninja/sessions/' + enc(id) + '/booking', { method: 'POST', body: { open: !s.bookOpen } }).then(function (res) {
      delete opening[id];
      if (res && res.body && res.body.session) camps().put(res.body.session);
      if (res && res.ok) kit().stale('booking|');
      else wrong[id] = kit().silent(res) ? kit().UNSURE + ' Press it again.' : kit().said(res, 'This was not saved. Try again.');
      ctx.side.focusOn('gb-open-' + at + '-' + id, true);
      ctx.render();
    });
  }

  /* ---- what needs a look ---- */
  /** One line for each thing, with the words for this page and for Today. */
  function needs(ctx) {
    if (!ready(ctx)) return [];
    var out = [];
    places(ctx).forEach(function (place) {
      var a = ((data(ctx, place).body || {}).attention) || {};
      var where = places(ctx).length > 1 ? ctx.side.name(place) : '';
      (a.withoutPlace || []).forEach(function (row) { out.push({ kind: 'place', place: place, row: row, id: row.itemId, title: row.child + ' was paid for and has no spot', words: ['Wanted ' + row.wanted, row.why, ctx.money(row.paidCents) + ' paid', where] }); });
      (a.movesAsked || []).forEach(function (row) { out.push({ kind: 'move', place: place, row: row, id: row.itemId, title: row.child + '’s family asks to move', words: ['Now on ' + row.from, row.to ? 'To ' + row.to.when + '. ' + row.to.words : 'No date chosen', where], quote: row.note }); });
      (a.told || []).forEach(function (row) { out.push({ kind: 'told', place: place, row: row, id: row.orderKidId, title: row.own ? 'There is another ' + row.child + ' on file' : 'Confirm what was typed online about ' + row.child, words: (row.own ? [(row.over ? 'Typed online by ' : row.source === 'after_school' ? 'Signed up online by ' : 'Paid online by ') + row.buyerName + ', ' + row.buyerPhone, (row.mayNot || []).length ? kit().toldWords({ mayNot: row.mayNot }) : '', 'Say first whether it is the same child'] : [row.buyerName + ' typed: ' + (kit().toldWords(row) || 'no allergies')]).concat(row.over ? [row.source === 'after_school' ? 'The child is not in After School any more. The name still needs an answer' : 'The date is over, or the child was taken off. The name still needs an answer'] : [], where) }); });
      (a.bookStops || []).forEach(function (row) { out.push({ kind: 'stop', place: place, row: row, id: row.id, title: 'Somebody tried to book ' + row.child + ' again online', words: [row.asked.join('. '), 'Typed by ' + [row.buyerName, row.buyerPhone, row.buyerEmail].filter(Boolean).join(', '), row.tries > 1 ? kit().plural(row.tries, 'try', 'tries') : '', kit().dayText(kit().dayOf(row.at)) + ', ' + kit().clockOf(row.at), where] }); });
      (a.moneyBack || []).forEach(function (row) { out.push({ kind: 'back', place: place, row: row, id: row.spotId, title: 'Is ' + row.child + ' still coming?', words: [String(row.words).replace(/ Is this child still coming\?$/, ''), ctx.money(row.wentBackCents), row.date, where] }); });
      (a.canceled || []).forEach(function (row) { out.push({ kind: 'canceled', place: place, row: row, id: row.spotId, title: 'We canceled a date ' + row.child + ' was taken off', words: [row.words, row.date, where] }); });
      (a.refundsOwed || []).forEach(function (row) { out.push({ kind: 'refund', place: place, row: row, id: row.spotId, title: 'Still to give back: ' + ctx.money(row.refundCents), words: [row.child + ' was taken off ' + row.date, row.buyerName, where] }); });
      (a.beingChecked || []).forEach(function (row) { out.push({ kind: 'check', place: place, row: row, id: row.orderId, title: 'A payment of ' + ctx.money(row.totalCents) + ' is being checked', words: [row.places.join('. '), row.buyerName, 'Since ' + kit().dayText(kit().dayOf(row.since)) + ', ' + kit().clockOf(row.since), where] }); });
    });
    return out;
  }
  function lineOf(one) { return one.words.filter(Boolean).map(function (words) { return String(words).replace(/\.$/, ''); }).join(' · '); }
  function lookHtml(ctx) {
    var k = kit();
    var list = needs(ctx);
    var late = root.CrmGnCaller && root.CrmGnCaller.pending();
    if (!list.length && !late && !trouble) return '';
    return '<section class="gn-card gn-look" aria-labelledby="gb-look"><h2 id="gb-look" tabindex="-1">Needs a look</h2>' +
      (trouble ? '<p class="gn-wrong" id="gb-trouble" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + ctx.esc(trouble) + '</span></p>' : '') + '<ul class="gn-rows">' +
      (late ? '<li><div class="gn-row-words"><strong>A payment from this page has no answer yet</strong><span class="gn-quiet">Do not charge again.</span></div>' + k.button(ctx, 'gb-late', 'See what happened', {}, 'gn-in') + '</li>' : '') +
      list.map(function (one) {
        var row = one.row;
        var acts = one.kind === 'place' ? k.button(ctx, 'gb-place-kid', 'Give a date', { id: 'gb-place-' + one.id, 'data-id': one.id, disabled: row.canGive === false }, 'gn-in') + (row.canRefund ? refundButton(ctx, one, row.paidCents, 'textbtn') : '')
          : one.kind === 'move' ? k.button(ctx, 'gb-asked', 'Move', { id: 'gb-asked-' + one.id, 'data-id': one.id }, 'gn-in') + k.button(ctx, 'gb-answer', 'No move', { id: 'gb-answer-' + one.id, 'data-id': one.id }, 'textbtn')
            : one.kind === 'refund' && row.canRefund ? refundButton(ctx, one, row.refundCents, 'gn-in')
              : one.kind === 'told' ? (row.own && row.pair ? k.button(ctx, 'gb-pair', 'Same child?', { id: 'gb-told-' + one.id, 'data-id': one.id }, 'gn-in') : row.own ? k.button(ctx, 'gb-list', 'Open the list', { id: 'gb-told-' + one.id, 'data-hash': hashOf(row), 'data-place': one.place, 'data-member': row.kidId }, 'gn-in') : k.button(ctx, 'gb-told', 'Answer', { id: 'gb-told-' + one.id, 'data-id': one.id }, 'gn-in'))
              : one.kind === 'stop' && row.closed === false ? k.button(ctx, 'gb-stop-open', keeping === one.id ? 'Saving' : 'OK, I read it', { id: 'gb-stop-open-' + one.id, 'data-id': one.id, disabled: !!keeping }, 'gn-in')
              : one.kind === 'stop' ? k.button(ctx, 'gb-stop-open', keeping === one.id ? 'Saving' : 'It was the family', { id: 'gb-stop-open-' + one.id, 'data-id': one.id, disabled: !!keeping }, 'gn-in') + k.button(ctx, 'gb-stop-shut', 'Not the family', { id: 'gb-stop-shut-' + one.id, 'data-id': one.id, disabled: !!keeping }, 'textbtn')
              : one.kind === 'canceled' && row.canGive ? k.button(ctx, 'gb-canceled', 'Answer', { id: 'gb-canceled-' + one.id, 'data-id': one.id }, 'gn-in')
              : one.kind === 'back' ? k.button(ctx, 'gb-keep', keeping === one.id ? 'Saving' : 'Keep', { id: 'gb-keep-' + one.id, 'data-id': one.id, disabled: !!keeping }, 'gn-in') + k.button(ctx, 'gb-off-back', 'Take off', { id: 'gb-off-back-' + one.id, 'data-id': one.id, disabled: !!keeping }, 'textbtn')
              : one.kind === 'check' && ctx.can && (ctx.can('billing') || ctx.can('revenue')) ? k.button(ctx, 'gb-checks', 'Open', { id: 'gb-checks-' + one.id }, 'gn-in') : '';
        var extra = row.waitingNote ? row.waitingNote : one.kind === 'canceled' && !row.canGive ? 'Ask an owner or a manager what goes back.' : one.kind === 'stop' && row.closed === false ? row.words + ' Whoever typed this was told to text us if it does not work.' : one.kind === 'stop' ? row.words + ' Call the parent on file, not the number typed here. “It was the family” lets them book online again now.' : one.kind === 'check' ? 'Do not charge again. The spot is kept until there is an answer.' : one.kind === 'refund' && !row.canRefund ? row.refundNote || 'Ask an owner or a manager to refund it.' : one.kind === 'place' && !row.canRefund && row.refundNote ? row.refundNote : '';
        return '<li><div class="gn-row-words"><strong>' + ctx.esc(one.title) + '</strong><span class="gn-quiet">' + ctx.esc(lineOf(one)) + '</span>' + (one.quote ? '<span class="gn-said">“' + ctx.esc(one.quote) + '”</span>' : '') +
          (row.buyerPhone && one.kind !== 'told' && one.kind !== 'stop' ? '<span class="gn-quiet">Call ' + ctx.esc(row.buyerName) + ': <strong class="gn-phone">' + ctx.esc(row.buyerPhone) + '</strong></span>' : '') + (extra ? '<span class="gn-quiet">' + ctx.esc(extra) + '</span>' : '') + '</div>' + (acts ? '<div class="gn-visit">' + acts + '</div>' : '') + '</li>';
      }).join('') + '</ul></section>';
  }
  function refundButton(ctx, one, amount, cls) { return kit().button(ctx, 'gb-refund', refunding === one.id ? 'Opening' : 'Refund ' + ctx.money(amount), { id: 'gb-refund-' + one.id, 'data-id': one.id, disabled: !!refunding }, cls); }
  function needOf(ctx, id) { return needs(ctx).filter(function (one) { return one.id === id; })[0] || null; }
  /** The same things for Today, each with the page it opens. */
  function todayRows(ctx) {
    return (root.CrmGnCaller && root.CrmGnCaller.pending() ? [{ title: 'A camp payment has no answer yet', words: 'Do not charge again.', hash: '#camps/book' }] : []).concat(needs(ctx).map(function (one) {
      return { title: one.title, words: lineOf(one), hash: one.row.source === 'after_school' ? '#afterschool' : '#' + tabOf(one.row.kind) };
    }));
  }

  /** The refund window of Billing, for this payment. Somebody presses it there. What is owed is asked
   *  again first, because somebody else may have given it back a moment ago. */
  function refund(ctx, id, place, reason) {
    if (refunding || !root.CrmTransactions || !root.CrmTransactions.openRefund) return;
    refunding = id;
    trouble = '';
    ctx.render();
    ctx.api('/v1/goninja/booking?locationId=' + enc(place)).then(function (res) {
      if (!res || !res.ok || !res.body) return kit().said(res, 'This did not load. Try again.');
      put(res.body);
      var one = needOf(ctx, id);
      if (!one || !one.row.canRefund) { reread(); return 'Nothing is owed for this any more. It was already given back, or the child is on a list again.'; }
      var most = one.kind === 'place' ? one.row.paidCents : one.row.refundCents;
      return root.CrmTransactions.openRefund(ctx, { locationId: place, paymentRef: one.row.paymentRef, invoiceNumber: one.row.invoiceNumber, itemId: one.row.itemId, amountCents: most, maxCents: most, reason: reason });
    }).then(function (problem) {
      refunding = '';
      trouble = problem || '';
      if (problem) ctx.side.focusOn('gb-trouble', 'show');
      ctx.render();
    });
  }
  /** A part goes back and the child stays on the list. The same window, and a person presses it there.
   *  The window works out the amount from the payment as it is then. This page may be old. */
  function givePart(ctx, part, place, reason) {
    if (refunding || !root.CrmTransactions || !root.CrmTransactions.openRefund) return;
    refunding = part.itemId;
    root.CrmTransactions.openRefund(ctx, { locationId: place, paymentRef: part.paymentRef, invoiceNumber: part.invoiceNumber, itemId: part.itemId, amountCents: part.cents, keepsSpot: true, keptFor: 'difference', reason: reason }).then(function (problem) {
      refunding = '';
      if (problem) ctx.toast('bad', problem);
      ctx.render();
    });
  }
  /** On the sign-up of a paid child, for an owner or a manager. An older API does not say that it can, and then nothing is offered. */
  function partButton(ctx, row, may) {
    var p = row.payment;
    return may && may.giveBackPart && p && p.paymentRef && p.cents - p.wentBackCents > 1 ? kit().button(ctx, 'cd-part', 'Give back a part', { id: 'cd-part' }, 'big') : '';
  }
  function openPart(ctx, about) {
    var p = about.payment;
    var open = p.difference ? p.difference.openCents || 0 : 0;
    givePart(ctx, { cents: open, itemId: p.itemId, paymentRef: p.paymentRef, invoiceNumber: p.invoiceNumber }, about.place, open ? 'The new week costs less'.replace('week', UNIT[about.program] || 'date') : '');
  }
  /** The refund window closed, so what is still owed may be different. */
  function refundClosed() { if (kit()) reread(); }

  /* ---- one child who was paid for by card ---- */
  /** In the column "Paid" of the list. */
  function paidHtml(ctx, row) {
    var p = row.payment;
    if (!p) return '<span>Paid by card' + (row.paid.cents != null ? ', ' + ctx.money(row.paid.cents) : '') + '</span>';
    return '<span>Paid by card, ' + ctx.money(p.cents) + '</span><span class="gn-quiet">' + ctx.esc(p.priceWords + (p.reason ? '. ' + p.reason : '')) + '</span>' +
      (p.wentBackCents ? '<span class="gn-quiet">' + ctx.money(p.wentBackCents) + ' was given back</span>' : '');
  }
  /** On top of the sign-up of this child. */
  function paymentHtml(ctx, row) {
    var p = row.payment;
    var esc = ctx.esc;
    if (!p) return '';
    return '<section class="gn-pay"><h3>Paid by card: ' + ctx.money(p.cents) + '</h3>' + facts(ctx, [
      ['When', short(p.paidOn) + ', ' + esc(p.methodLabel)],
      ['Price', esc(p.priceWords) + (p.reason ? '<span class="gn-quiet"> ' + esc(p.reason) + '</span>' : '')],
      ['Booked by', esc(p.buyerName) + '<br>' + esc([p.buyerPhone, p.buyerEmail].filter(Boolean).join(' · '))],
      ['Payment number', esc(p.invoiceNumber)],
      p.wentBackCents ? ['Given back', ctx.money(p.wentBackCents)] : null,
      p.difference ? ['Other price', esc(p.difference.words)] : null,
    ]) + '<p class="gn-rule' + (p.refund.all ? ' back' : p.refund.credit ? ' ask' : '') + '"><strong>If you take ' + esc(row.kid.first || 'this child') + ' off now</strong>' + esc(p.refund.words) + '</p>' +
      (p.asked ? '<p class="gn-rule ask"><strong>The family asks to move' + (p.asked.when ? ' to ' + esc(p.asked.when) : '') + '</strong>' + (p.asked.note ? '“' + esc(p.asked.note) + '”' : 'No note.') + '</p>' : '') + '</section>';
  }
  function linkHtml(ctx, link) {
    return '<div class="gn-link"><label for="gb-link">Private page of this family<input id="gb-link" data-fresh readonly value="' + ctx.esc(link) + '"></label>' + kit().button(ctx, 'gb-copy', 'Copy', { 'data-from': 'gb-link' }, 'big') + '</div><p class="gn-quiet">There they sign the waiver, add pickup people, and ask to move.</p>';
  }
  function copy(ctx, id) {
    var node = root.document.getElementById(id);
    if (!node) return;
    var byHand = function () { node.focus(); if (node.select) node.select(); ctx.toast('bad', 'Copying did not work here. The link is selected, so copy it yourself.'); };
    if (!root.navigator || !root.navigator.clipboard || !root.navigator.clipboard.writeText) { byHand(); return; }
    root.navigator.clipboard.writeText(node.value).then(function () { ctx.toast('ok', COPIED); }, byHand);
  }

  /* ---- sheets ---- */
  function openSheet(ctx, next, from, first) { sheet = Object.assign({ bad: '', busy: false, touched: false, leave: false }, next); opener = from || ''; ctx.side.focusOn(first || 'gk-title'); ctx.render(); }
  function closeSheet(ctx) { if (opener) ctx.side.focusOn(opener, true); sheet = null; opener = ''; }
  function stopWith(ctx, words) { sheet.bad = words; ctx.side.focusOn('gk-bad'); ctx.render(); }
  /** Sends, and shows what the server said when it was not saved. `done(body)` runs after it was. */
  function save(ctx, path, options, done, twice) {
    var mine = sheet;
    if (mine.busy) return;
    mine.busy = true;
    mine.bad = '';
    ctx.render();
    kit().send(ctx, path, options).then(function (res) {
      mine.busy = false;
      var body = (res && res.body) || {};
      if (body.session) camps().put(body.session);
      if (body.from) camps().put(body.from);
      if (res && res.ok) { done(body, mine); ctx.render(); return; }
      if (mine.refused) mine.refused(res, body);
      mine.bad = kit().silent(res) ? kit().UNSURE + (twice || ' Press Save again. It will not save twice.') : mine.bad || kit().said(res, 'This was not saved. Try again.');
      if (sheet === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }
  function shut(ctx, mine, words) { if (sheet === mine) closeSheet(ctx); if (words) ctx.toast('ok', words); }

  /** The dates a child can go to, as buttons. */
  function dateList(ctx, asked) {
    var list = datesOf(ctx, sheet.place, sheet.program).filter(function (s) { return s.id !== sheet.from; });
    if (asked) list = list.filter(function (s) { return s.id === asked; }).concat(list.filter(function (s) { return s.id !== asked; }));
    if (!list.length) return '<p class="gn-missing">There is no other date of this program at this location.</p>';
    return '<div class="gn-people" role="group" aria-label="Dates">' + list.map(function (s) {
      var full = s.signUp !== 'open';
      var on = sheet.to === s.id;
      return '<button type="button" class="gn-person gn-pick' + (on ? ' on' : '') + '" id="gb-to-' + s.id + '" data-act="gb-to" data-id="' + s.id + '" aria-pressed="' + on + '"' + (full || sheet.busy ? ' disabled' : '') + '><strong>' + ctx.esc(s.name) + '</strong><span>' + camps().dates(s) + ' · ' + (full ? 'Full' : kit().plural(s.left, 'spot') + ' left') + (s.listCents != null ? ' · ' + ctx.money(s.listCents) : '') + '</span>' +
        (s.id === asked ? '<span class="gn-tag warn">The family asks for this one</span>' : '') + (on ? '<span class="gn-pick-on">' + ctx.icon('check') + '</span>' : '') + '</button>';
    }).join('') + '</div>';
  }
  function picked(ctx) { return sheet.to ? camps().find(ctx, sheet.to) : null; }

  var BODY = {
    'switch': function (ctx) {
      var list = datesOf(ctx, sheet.place, sheet.program).filter(function (s) { return s.bookOpen && notBegun(ctx, s); });
      if (!sheet.on) return ['Turn ' + sheet.name + ' off?', '<p>Families can then no longer book it online for Go Ninja ' + ctx.side.name(sheet.place) + '. goninja.net says that booking is closed. Everybody who paid stays on the list.</p>' + wrongHtml(ctx) + foot(ctx, 'gb-switch-save', 'Turn off')];
      sheet.off = !sheet.sure;
      return ['Turn ' + sheet.name + ' on?', '<p>Families can then book and pay on goninja.net for Go Ninja ' + ctx.side.name(sheet.place) + '. These ' + (sheet.program === 'movement_academy' ? 'classes' : 'dates') + ' are open:</p><ul class="gn-lines">' + list.map(function (s) {
        return '<li><span class="gn-row-words"><strong>' + ctx.esc(s.name) + '</strong><span class="gn-quiet">' + camps().dates(s) + ' · ' + (s.listCents == null ? 'No price yet' : ctx.money(s.priceCents)) + '</span></span><strong>' + s.taken + ' of ' + s.spots + ' kids</strong></li>';
      }).join('') + '</ul><label class="gn-tick"><input type="checkbox" id="gb-f-sure" data-fresh' + (sheet.sure ? ' checked' : '') + '> The sign-ups from GymDesk are on these lists already. The numbers are right.</label>' + wrongHtml(ctx) + foot(ctx, 'gb-switch-save', 'Turn on')];
    },
    mail: function (ctx) {
      var mail = (bodyOf(ctx, sheet.place) || {}).bookEmail || {};
      sheet.off = !mail.on && !!mail.whyNot;
      return ['Booking email, ' + ctx.side.name(sheet.place), '<p>' + (mail.on ? 'It is on. Whoever pays for a camp or a night gets this email once.' : 'It is off. When you turn it on, whoever pays for a camp or a night from then on gets this email once.') + ' The card receipt is another email.</p>' +
        (mail.sample ? '<p class="gn-quiet">An example with made-up names. Subject: <strong>' + ctx.esc(mail.sample.subject) + '</strong></p><div class="gn-said" id="gb-mail-words" style="white-space:pre-wrap;font-style:normal">' + ctx.esc(mail.sample.text) + '</div>' : '') +
        (sheet.off ? '<p class="gn-missing">' + ctx.esc(mail.whyNot) + '</p>' : '') + wrongHtml(ctx) + foot(ctx, 'gb-mail-save', mail.on ? 'Turn off' : 'Turn on')];
    },
    prices: function (ctx) {
      var k = kit();
      var v = sheet.values;
      var student = sheet.program === 'no_school_day' && sheet.place === 'goninjaW' || v.prices.some(function (row) { return row.student; });
      return ['Prices of ' + sheet.name, '<p class="gn-quiet">Go Ninja ' + ctx.side.name(sheet.place) + '. A new price counts for new bookings only. Nobody who paid is charged more.</p>' + wrongHtml(ctx) +
        '<section class="gn-part"><h3>Price for each child, each ' + UNIT[sheet.program] + '</h3>' + v.prices.map(function (row, i) {
          return '<div class="gn-pricerow">' + (i ? box(ctx, 'prices-' + i + '-from', 'From this first day', row.from, ' type="date"') : '<p class="gn-any">Every date</p>') + box(ctx, 'prices-' + i + '-dollars', 'Price, dollars', row.dollars, ' type="text" inputmode="decimal" maxlength="9"') +
            (student ? box(ctx, 'prices-' + i + '-student', 'In After School', row.student, ' type="text" inputmode="decimal" maxlength="9"') : '') + (i ? k.button(ctx, 'gb-less', 'Remove', { 'data-list': 'prices', 'data-at': i }, 'textbtn') : '') + '</div>';
        }).join('') + k.button(ctx, 'gb-more', 'Another price from a later day', { 'data-list': 'prices', disabled: v.prices.length > 7 }, 'textbtn') + '</section>' +
        '<section class="gn-part"><h3>Early price</h3>' + v.early.map(function (row, i) {
          return '<div class="gn-pricerow">' + box(ctx, 'early-' + i + '-percent', 'Percent off', row.percent, ' type="text" inputmode="numeric" maxlength="2"') + box(ctx, 'early-' + i + '-until', 'Last day', row.until, ' type="date"') + k.button(ctx, 'gb-less', 'Remove', { 'data-list': 'early', 'data-at': i }, 'textbtn') + '</div>';
        }).join('') + (v.early.length ? '<p class="gn-quiet">The first one that has not ended counts. It ends at midnight.</p>' : '') + k.button(ctx, 'gb-more', 'Add an early price', { 'data-list': 'early', disabled: v.early.length > 7 }, 'textbtn') + '</section>' + foot(ctx, 'gb-prices-save', 'Save the prices')];
    },
    date: function (ctx) {
      var s = camps().find(ctx, sheet.id);
      var usual = sheet.own == null ? s.listCents : null;
      return ['Price of this date', '<p class="gn-quiet">' + ctx.esc(s.name) + ', ' + camps().dates(s) + ', ' + ctx.side.name(s.locationId) + '</p>' + wrongHtml(ctx) + box(ctx, 'dollars', 'Its own full price, dollars', sheet.values.dollars, ' type="text" inputmode="decimal" maxlength="9" placeholder="' + (usual != null ? ctx.esc(dollars(usual)) : '') + '"') +
        (s.kind === 'no_school_day' && s.locationId === 'goninjaW' || sheet.values.student ? box(ctx, 'student', 'For a child in After School, dollars', sheet.values.student, ' type="text" inputmode="decimal" maxlength="9"') : '') +
        '<p class="gn-quiet">Leave it empty for the usual price. An early price still takes its percent off. Nobody who paid is charged more.</p>' + foot(ctx, 'gb-date-save', 'Save')];
    },
    waiver: function (ctx) {
      return ['Waiver for families', '<p>Paste the exact words. Families sign these words from the moment you save. What was signed before stays as it was.</p>' + wrongHtml(ctx) + '<label for="gb-f-waiver">Waiver for Go Ninja ' + ctx.side.name(sheet.place) + '<textarea id="gb-f-waiver" data-fresh rows="12" maxlength="40000">' + ctx.esc(sheet.values.waiver) + '</textarea></label><p class="gn-quiet">Leave it empty, and families sign at the front desk.</p>' + foot(ctx, 'gb-waiver-save', 'Save the waiver')];
    },
    move: function (ctx) {
      var to = picked(ctx);
      var late = lateOf(sheet);
      return ['Move ' + ctx.esc(sheet.child), '<p>Now on ' + ctx.esc(sheet.now) + '. ' + (sheet.paid ? 'What was paid goes along. Nothing is charged or given back.' : '') + '</p>' + wrongHtml(ctx) + dateList(ctx, sheet.asked) +
        (to ? (late ? '<p class="gn-quiet">After this move there is no refund, because it is too late for one now.</p>' : '') + box(ctx, 'note', 'Note, if you like', sheet.values.note) : '') + (sheet.off = !to, foot(ctx, 'gb-move-save', to ? 'Move to ' + ctx.esc(to.name) : 'Choose a date'))];
    },
    /** A paid child who was taken off: on the same date again, or on another one. */
    back: function (ctx) {
      var to = sheet.other ? picked(ctx) : null;
      return [sheet.other ? 'Another date for ' + ctx.esc(sheet.child) : 'Put ' + ctx.esc(sheet.child) + ' back?', '<p>' + (sheet.other ? 'Was on ' : 'On ') + ctx.esc(sheet.now) + '. The card payment counts again. Nothing is charged.' + (sheet.owed ? ' The ' + ctx.money(sheet.owed) + ' is then not given back.' : '') + '</p>' + wrongHtml(ctx) + (sheet.other ? dateList(ctx, '') : '') +
        (!sheet.other || to ? box(ctx, 'note', 'Note, if you like', sheet.values.note) : '') + (sheet.off = sheet.gone || (sheet.other && !to), foot(ctx, 'gb-back-save', !sheet.other ? 'Put back' : to ? 'Put on ' + ctx.esc(to.name) : 'Choose a date'))];
    },
    /** What somebody typed on the website about a child we know. Only a parent on file can say if it is right. */
    told: function (ctx) {
      var row = sheet.row;
      var esc = ctx.esc;
      var name = function (list) { return list.map(function (who) { return who.name + (who.relation ? ' (' + who.relation + ')' : '') + (who.phone ? ', ' + who.phone : ''); }).join('. '); };
      var parts = [
        row.payer ? ['payer', row.payer.name + (row.source === 'after_school' ? ', who signed up, can pick up' : ', who paid, can pick up'), [row.payer.relation, row.payer.phone].filter(Boolean).join(', ')] : null,
        (row.pickup || []).length ? ['pickup', row.pickup.length > 1 ? 'These people can pick up' : 'This person can pick up', name(row.pickup) + ((row.tookOff || []).length ? '. Our staff took ' + row.tookOff.join(' and ') + ' off the list earlier' : '')] : null,
        (row.mayNot || []).length ? ['may_not', 'May NOT pick up: ' + row.mayNot.map(function (who) { return who.name; }).join(', '), row.mayNot.map(function (who) { return [who.note ? '“' + who.note + '”.' : '', who.parent ? who.name + ' is a parent on file. Ask an owner first, and look at the court paper.' : ''].filter(Boolean).join(' '); }).filter(Boolean).join('. ')] : null,
        row.emergency ? ['emergency', 'New emergency contact', [row.emergency.name, row.emergency.phone].filter(Boolean).join(', ')] : null,
        row.noAllergies ? ['no_allergies', 'No allergies', 'Nothing is on file now.'] : null,
        row.medical ? ['medical', 'Medical notes', '“' + row.medical + '”. Added to what is on file. Nothing is taken off.'] : null,
        row.waiver ? ['waiver', 'The waiver ' + row.waiver.signer + ' signed' + (row.waiver.where ? ' for ' + row.waiver.where : ''), 'Signed online on ' + short(row.waiver.on) + '. ' + row.waiver.signer + ' is not a parent on file, so the waiver is missing until you use this.'] : null,
      ].filter(Boolean);
      // A name that is set aside opens the door again, so it is saved what was checked, and with whom.
      var aside = (row.mayNot || []).length && !sheet.use.may_not;
      var calls = (row.parents || []).length;
      var some = parts.some(function (part) { return sheet.use[part[0]]; });
      sheet.off = false;
      if (sheet.leave) return ['About ' + esc(row.child), kit().leaveHtml(ctx, 'gb-leave')];
      return ['About ' + esc(row.child), '<p>' + esc(row.buyerName) + (row.source === 'after_school' ? ' signed up online and typed this.' : ' paid online and typed this.')  + ' Anybody can type a child’s name, so it does not count yet. Call a parent who is on file.</p>' +
        '<p class="gn-rule ask"><strong>Call</strong>' + ((row.parents || []).map(function (who) { return esc(who.name) + (who.phone ? ': <strong class="gn-phone">' + esc(who.phone) + '</strong>' : ': no phone on file'); }).join('<br>') || ((row.mayNot || []).some(function (who) { return who.parent; }) ? 'No other parent is on file. Ask a manager.' : 'No parent is on file. Look in GymDesk, or ask a manager.')) + '</p>' + wrongHtml(ctx) +
        '<fieldset class="gn-told-parts"><legend>What is right?</legend>' + parts.map(function (part) {
          return '<label class="gn-tick"><input type="checkbox" id="gb-f-use-' + part[0] + '" data-fresh' + (sheet.use[part[0]] ? ' checked' : '') + (sheet.busy ? ' disabled' : '') + '><span><strong>' + esc(part[1]) + '</strong>' + (part[2] ? '<span class="gn-quiet">' + esc(part[2]) + '</span>' : '') + '</span></label>';
        }).join('') + '</fieldset>' + (some ? '<label class="gn-tick gn-sure"><input type="checkbox" id="gb-f-asked" data-fresh' + (sheet.asked ? ' checked' : '') + '><span><strong>' + (calls ? 'I called a parent on file. The parent said yes.' : 'I asked a manager, and it is right.') + '</strong></span></label>' : '') +
        (aside ? '<div class="gn-checked"><strong>' + esc(row.mayNot.map(function (who) { return who.name; }).join(' and ')) + ' may pick up after all?</strong><p class="gn-quiet">Then write what you checked, and with whom. Both are saved.</p>' + box(ctx, 'what', 'What did you check?', sheet.values.what) + box(ctx, 'with', 'With whom?', sheet.values.with, ' maxlength="80"') + '</div>' : '') +
        '<div class="gn-foot">' + kit().button(ctx, 'gb-told-no', sheet.busy && !some ? 'Saving' : 'Use nothing', { disabled: sheet.busy || some }, 'big') + kit().button(ctx, 'gb-told-use', sheet.busy && some ? 'Saving' : 'Use what is checked', { disabled: sheet.busy || !some || !sheet.asked }, 'big primary') + '</div>'];
    },
    place: function (ctx) {
      var to = picked(ctx);
      return ['A date for ' + ctx.esc(sheet.child), '<p>' + ctx.esc(sheet.buyer) + ' paid for ' + ctx.esc(sheet.now) + ', and there was no spot left. Call the family first.</p>' + wrongHtml(ctx) + dateList(ctx, '') + (sheet.off = !to, foot(ctx, 'gb-place-save', to ? 'Put on ' + ctx.esc(to.name) : 'Choose a date'))];
    },
    answer: function (ctx) {
      return [ctx.esc(sheet.child) + ' does not move', '<p>Use this after you talked with the family. ' + ctx.esc(sheet.child) + ' stays on ' + ctx.esc(sheet.now) + '. The CRM sends nothing.</p>' + wrongHtml(ctx) + box(ctx, 'note', 'What did you agree on?', sheet.values.note) + foot(ctx, 'gb-answer-save', 'Done, no move')];
    },
    off: function (ctx) {
      var p = sheet.payment || { cents: 0, wentBackCents: 0, refund: sheet.rule };
      var left = Math.max(0, p.cents - p.wentBackCents);
      var all = p.refund.cents > 0;
      var credit = !!p.refund.credit;
      var amount = sheet.all ? left : p.refund.cents;
      var hours = CREDIT_KINDS[sheet.program];
      // A free credit that was used here comes back or it does not. There is nothing else to give.
      var used = sheet.how === 'credit';
      return ['Take off ' + ctx.esc(sheet.child), '<p class="gn-quiet">' + ctx.esc(sheet.now) + '</p>' + wrongHtml(ctx) + '<p class="gn-rule' + (all ? ' back' : credit ? ' ask' : '') + '"><strong>' + (all ? ctx.money(p.refund.cents) + ' goes back' : used ? (credit ? 'The free credit comes back' : 'The free credit is used') : credit ? 'No money, but one free credit' : 'No money goes back') + '</strong>' + ctx.esc(p.refund.words) + '</p>' +
        (!all && left && sheet.may.giveAllBack ? '<label class="gn-tick"><input type="checkbox" id="gb-f-all" data-fresh' + (sheet.all ? ' checked' : '') + '> Give everything back ' + (credit ? 'instead' : 'anyway') + ', ' + ctx.money(left) + '. For when we canceled.</label>' : '') +
        (!all && !credit && hours && sheet.may.giveAllBack && (used || left || (sheet.how !== 'card' && sheet.how !== 'credit')) ? '<label class="gn-tick"><input type="checkbox" id="gb-f-credit" data-fresh' + (sheet.credit ? ' checked' : '') + '> ' + (used ? 'Give the free credit back anyway.' : 'Give one free credit anyway, for another date.') + '</label>' : '') +
        (!all && !sheet.all && left && !hours ? '<p>The family can also move to another ' + (sheet.program === 'movement_academy' ? 'class' : 'date') + '.' + ' ' + kit().button(ctx, 'gb-off-move', 'Move instead', {}, 'textbtn') + '</p>' : '') + box(ctx, 'reason', 'Why?', sheet.values.reason) +
        (amount ? '<p class="gn-quiet">The refund is the next step. You press it there.</p>' : '') + foot(ctx, 'gb-off-save', amount ? 'Take off, then refund ' + ctx.money(amount) : 'Take off the list')];
    },
    /** Taken off by the usual rule, and then we canceled the date: everything goes back, or the family was asked. */
    canceled: function (ctx) {
      var row = sheet.row;
      var card = row.leftCents > 0;
      if (sheet.leave) return ['We canceled ' + ctx.esc(row.date), kit().leaveHtml(ctx, 'gb-leave')];
      return ['What goes back for ' + ctx.esc(row.child) + '?', '<p class="gn-quiet">' + ctx.esc(row.date) + '</p>' + wrongHtml(ctx) + '<p class="gn-rule' + (card ? ' back' : ' ask') + '"><strong>' + (card ? ctx.money(row.leftCents) + ' is still here' : row.paidHow === 'gymdesk' ? 'Paid in GymDesk' : 'Paid another way') + '</strong>' + ctx.esc(row.words) + '</p>' +
        '<p>We canceled, so the family gets everything back. ' + (card ? 'The refund is the next step.' : 'Give it back where it was paid first.') + ' The family can also have another date: open ' + (row.kind === 'parent_night_out' ? 'the night' : 'the date') + ', and look under Taken off the list.</p>' +
        '<div class="gn-foot">' + kit().button(ctx, 'gb-canceled-no', card ? 'Nothing goes back' : 'Done', { disabled: sheet.busy }, card ? 'big' : 'big primary') + (card ? kit().button(ctx, 'gb-canceled-yes', sheet.busy ? 'Saving' : 'Give back ' + ctx.money(row.leftCents), { disabled: sheet.busy }, 'big primary') : '') + '</div>'];
    },
    /** One free credit pays for one date, at either location. */
    credit: function (ctx) {
      var body = creditsRow(ctx).body;
      var one = creditOf(ctx, sheet.credit);
      var list = ((body && body.dates) || []).filter(function (day) { return one && day.kind === one.kind && day.sessionId !== one.fromSessionId; });
      var to = list.filter(function (day) { return day.sessionId === sheet.to; })[0];
      if (!one) return ['Use a free credit', '<p>' + (body ? 'This credit is used, or it ended.' : 'Loading.') + '</p>' + foot(ctx)];
      sheet.off = !to;
      return ['A free date for ' + ctx.esc(one.child), '<p>' + ctx.esc(one.words) + ' Nothing is charged, and there is no card fee.</p>' + wrongHtml(ctx) + (list.length ? '<div class="gn-people" role="group" aria-label="Dates">' + list.map(function (day) {
        var on = sheet.to === day.sessionId;
        return '<button type="button" class="gn-person gn-pick' + (on ? ' on' : '') + '" id="gb-to-' + day.sessionId + '" data-act="gb-to" data-id="' + day.sessionId + '" aria-pressed="' + on + '"' + (sheet.busy ? ' disabled' : '') + '><strong>' + ctx.esc(creditDay(day)) + ', ' + ctx.side.name(day.locationId) + '</strong><span>' + (day.name === one.program ? '' : ctx.esc(day.name) + ' · ') + kit().plural(day.left, 'spot') + ' left</span>' + (on ? '<span class="gn-pick-on">' + ctx.icon('check') + '</span>' : '') + '</button>';
      }).join('') + '</div>' : '<p class="gn-missing">There is no open date of this program now. The credit has no end date.</p>') + foot(ctx, 'gb-credit-save', to ? 'Put on ' + ctx.esc(creditDay(to)) : 'Choose a date')];
    },
    creditEnd: function (ctx) {
      var one = sheet.one;
      return ['End the credit of ' + ctx.esc(one.child) + '?', '<p>' + ctx.esc(one.words) + '</p>' + wrongHtml(ctx) + (one.itemId ? '<label class="gn-tick"><input type="checkbox" id="gb-f-money" data-fresh' + (sheet.money ? ' checked' : '') + '> Give the money back instead. The refund is the next step.</label>' : '<p class="gn-quiet">This date was not paid by card here. If money goes back, give it back where it was paid.</p>') +
        box(ctx, 'reason', 'Why?', sheet.values.reason) + foot(ctx, 'gb-credit-end-save', sheet.money ? 'End it, then refund' : 'End the credit')];
    },
    creditGive: function (ctx) {
      if (sheet.used) return ['Give the free credit back to ' + ctx.esc(sheet.child), '<p>' + ctx.esc(sheet.child) + ' was on ' + ctx.esc(sheet.now) + ' with a free credit, and it was used up. The same credit is then good again, for one other date of this program, at both locations.</p>' + wrongHtml(ctx) + box(ctx, 'reason', 'Why?', sheet.values.reason) + foot(ctx, 'gb-credit-give-save', 'Give the credit back')];
      return ['A free credit for ' + ctx.esc(sheet.child), '<p>Was on ' + ctx.esc(sheet.now) + '. The credit is good for one other date of the same program, at both locations. No money goes back then.</p>' + wrongHtml(ctx) + box(ctx, 'reason', 'Why?', sheet.values.reason) + foot(ctx, 'gb-credit-give-save', 'Give the credit')];
    },
    /** After a move, or after a child was taken off: what is left to do. */
    after: function (ctx) {
      var r = sheet.refund;
      return [ctx.esc(sheet.title), '<p class="gn-done" role="status">' + ctx.icon('check') + '<span>' + ctx.esc(sheet.words) + '</span></p>' + (sheet.more ? '<p class="gn-rule ask">' + ctx.esc(sheet.more) + '</p>' : '') +
        (r && r.cents && !r.canRefund ? '<p>' + ctx.esc(r.refundNote || 'Ask an owner or a manager to refund it. It stays under Needs a look.') + '</p>' : '') +
        (r && r.cents && r.canRefund ? '<p class="gn-quiet">Not now? It stays under Needs a look.</p>' : '') +
        (sheet.credit ? '<p class="gn-quiet">Not now? It stays under Free credits. The family can also use it on its private page.</p>' : '') +
        (sheet.part ? '<p class="gn-quiet">Not now? Open ' + ctx.esc(sheet.child) + ' on the list later and press Give back a part.</p>' : '') +
        '<div class="gn-foot">' + kit().button(ctx, 'gb-close', r && r.cents && r.canRefund || sheet.part || sheet.credit ? 'Later' : 'Done', {}, r && r.canRefund || sheet.part || sheet.credit ? 'big' : 'big primary') + (sheet.credit ? kit().button(ctx, 'gb-credit', 'Use the credit now', { id: 'gb-credit-now', 'data-id': sheet.credit }, 'big primary') : '') + (sheet.part ? kit().button(ctx, 'gb-part-now', 'Give back ' + ctx.money(sheet.part.cents), {}, 'big primary') : '') + (r && r.cents && r.canRefund ? kit().button(ctx, 'gb-refund-now', 'Refund ' + ctx.money(r.cents), {}, 'big primary') : '') + '</div>'];
    },
  };
  function dialog(ctx) {
    if (!sheet) return '';
    var said = BODY[sheet.what](ctx);
    return kit().sheetHtml(ctx, said[0], said[1], 'gb-close', sheet.what === 'prices' || sheet.what === 'waiver' || sheet.what === 'mail');
  }

  function openPrices(ctx, kind, from) {
    var body = bodyOf(ctx, placeAt);
    var one = program(body, kind);
    if (!one) return;
    var values = {
      prices: one.prices.map(function (row) { return { from: row.from || '', dollars: dollars(row.cents), student: dollars(row.afterSchoolCents) }; }),
      early: one.early.map(function (row) { return { percent: String(row.percentOff), until: row.until }; }),
    };
    if (!values.prices.length || values.prices[0].from) values.prices.unshift({ from: '', dollars: '', student: '' });
    openSheet(ctx, {
      what: 'prices', place: placeAt, program: kind, name: one.name, was: one.version, values: values,
      refused: function (res, said) {
        if (kit().codeOf(res) !== 'changed' || !said.version) return;
        this.was = said.version;
        this.bad = 'Somebody else changed these prices just now to: ' + priceWords(ctx, said.prices) + '. Early price: ' + earlyWords(ctx, said.early) + '. What you typed is still here. Save again to use yours.';
        kit().stale('booking|');
      },
    }, from);
  }
  function savePrices(ctx) {
    var v = sheet.values;
    var prices = [];
    var early = [];
    for (var i = 0; i < v.prices.length; i += 1) {
      var row = v.prices[i];
      var amount = cents(row.dollars);
      var student = cents(row.student);
      if (amount == null || isNaN(amount) || (student != null && isNaN(student))) { stopWith(ctx, 'Type every price like 299 or 299.50.'); return; }
      if (i && !row.from) { stopWith(ctx, 'Choose the first day of the later price.'); return; }
      prices.push({ from: i ? row.from : null, cents: amount, afterSchoolCents: student });
    }
    for (var j = 0; j < v.early.length; j += 1) {
      if (!/^[1-9]\d?$/.test(String(v.early[j].percent).trim()) || !v.early[j].until) { stopWith(ctx, 'An early price needs a percent, like 5, and its last day.'); return; }
      early.push({ until: v.early[j].until, percentOff: Number(v.early[j].percent) });
    }
    save(ctx, '/v1/goninja/prices', { method: 'PUT', body: { locationId: sheet.place, kind: sheet.program, was: sheet.was, prices: prices, early: early } }, function (body, mine) {
      put(body);
      kit().stale('sessions|');
      kit().stale('roster|');
      shut(ctx, mine, 'The new prices are saved.');
    }, ' Press Save the prices again.');
  }
  function saveDate(ctx) {
    var amount = cents(sheet.values.dollars);
    var student = cents(sheet.values.student);
    if ((amount != null && isNaN(amount)) || (student != null && isNaN(student))) { stopWith(ctx, 'Type the price like 299 or 299.50.'); return; }
    save(ctx, '/v1/goninja/sessions/' + enc(sheet.id) + '/price', { method: 'POST', body: { cents: amount, afterSchoolCents: student, was: { cents: sheet.own, afterSchoolCents: sheet.ownStudent } } }, function (body, mine) { shut(ctx, mine, 'The price is saved.'); });
  }

  /** `about`: { spotId, version, sessionId, child, now, place, program, paid, payment, asked, may } */
  function openMove(ctx, about, from) {
    var good = about.asked && datesOf(ctx, about.place, about.program).some(function (s) { return s.id === about.asked && s.signUp === 'open' && s.id !== about.sessionId; });
    openSheet(ctx, Object.assign({}, about, { what: 'move', from: about.sessionId, to: good ? about.asked : '', values: { note: '' }, bad: '', off: false, touched: false, refused: changedSpot(ctx) }), from);
  }
  function openOff(ctx, about, from) { openSheet(ctx, Object.assign({}, about, { what: 'off', all: false, credit: false, values: { reason: '' }, refused: changedSpot(ctx) }), from); }
  /** Summer Camp: after a move there is no refund any more. The server says it, and an older answer is read by its words. */
  function lateOf(about) {
    if (about.late !== undefined) return about.late;
    var p = about.payment;
    return p ? p.late !== undefined ? p.late : about.program === 'summer_week' && !p.refund.all && p.wentBackCents < p.cents : undefined;
  }
  /** What this window says about a move, so the server can say when that is not so any more. */
  function sawMove(about) {
    var p = about.payment;
    if (about.seen) return about.seen;
    return p && p.late !== undefined ? { wentBackCents: p.wentBackCents, late: p.late, askedAt: p.asked ? p.asked.at : null } : undefined;
  }
  /** Somebody else changed this sign-up. The next press is against what is there now. */
  function changedSpot(ctx) {
    return function (res, body) {
      if (kit().codeOf(res) !== 'changed') return;
      reread();
      if (!body.row) { this.off = true; this.bad = 'Somebody else took this child off or moved the child just now. Nothing was saved. Close this and look at the list.'; return; }
      camps().putRow(this.sessionId, body.row);
      this.version = body.row.version;
      this.payment = body.row.payment || this.payment;
      this.rule = body.row.rule || this.rule;
      // The window says what holds now, so what was ticked for the words before is not ticked any more.
      this.all = this.credit = false;
      this.late = this.seen = undefined;
      if (this.what === 'move') this.asked = this.payment && this.payment.asked ? this.payment.asked.sessionId : '';
    };
  }
  function aboutRow(row, s, may) {
    return { spotId: row.spotId, version: row.version, sessionId: s.id, child: kit().fullName(row.kid), now: s.name + ', ' + camps().dates(s), place: s.locationId, program: s.kind, paid: !!(row.paid && row.paid.how !== 'not_paid'), payment: row.payment || null, rule: row.rule || null, how: row.paid ? row.paid.how : '', asked: row.payment && row.payment.asked ? row.payment.asked.sessionId : '', may: may };
  }

  /** The new date has another price. A lower one can be given back right here, and the child stays on the list. */
  function afterMove(ctx, mine, body, title, words) {
    var d = body.difference;
    var pay = (body.row && body.row.payment) || null;
    var part = d.giveBackCents && pay ? { cents: d.giveBackCents, itemId: pay.itemId, paymentRef: pay.paymentRef, invoiceNumber: pay.invoiceNumber } : null;
    return { what: 'after', title: title, words: words, place: mine.place, child: mine.child, part: part, refund: null,
      more: d.words + (d.cents > 0 || d.giveBackCents === undefined ? ' Tell the family, and settle it if you agreed on that.' : part ? ' If you agreed to give it back, do it here. ' + mine.child + ' keeps the spot.' : ' Tell the family. An owner or a manager can give it back on this list, and ' + mine.child + ' keeps the spot.') };
  }
  function saveMove(ctx) {
    var mine = sheet;
    save(ctx, '/v1/goninja/spots/' + enc(mine.spotId) + '/move', { method: 'POST', body: { version: mine.version, sessionId: mine.to, note: mine.values.note.trim(), saw: sawMove(mine) } }, function (body) {
      camps().dropRow(mine.sessionId, mine.spotId);
      reread();
      var words = mine.child + ' is on ' + (body.session ? body.session.name + ', ' + camps().dates(body.session) : 'the new date') + ' now.';
      if (sheet !== mine) return;
      if (body.difference) sheet = afterMove(ctx, mine, body, 'Moved', words);
      else shut(ctx, mine, words + ' Tell the family. The CRM sends nothing.');
      ctx.side.focusOn('gk-title');
    }, ' Close this, look at the lists, and try again.');
  }
  /** What this window says the family gets. The clock goes on while it is open, and money can go back meanwhile. */
  function sawOff(about) {
    var p = about.payment || { cents: 0, wentBackCents: 0, refund: about.rule };
    if (!p.refund) return undefined;
    return about.all ? { cents: Math.max(0, p.cents - p.wentBackCents), credit: false } : about.credit ? { cents: 0, credit: true } : { cents: p.refund.cents || 0, credit: !!p.refund.credit };
  }
  function saveOff(ctx) {
    var mine = sheet;
    var reason = mine.values.reason.trim();
    if (reason.length < 3) { stopWith(ctx, 'Type why, in a few words.'); return; }
    save(ctx, '/v1/goninja/spots/' + enc(mine.spotId) + '/remove', { method: 'POST', body: Object.assign({ version: mine.version, reason: reason, saw: sawOff(mine) }, mine.all ? { giveBack: 'all' } : mine.credit ? { giveBack: 'credit' } : {}) }, function (body) {
      camps().dropRow(mine.sessionId, mine.spotId);
      reread();
      if (sheet !== mine) return;
      if (body.refund && body.refund.cents) {
        sheet = { what: 'after', title: mine.child + ' is off the list', words: 'The spot is free again.', more: body.refund.words, refund: body.refund, place: mine.place, spotId: mine.spotId, reason: reason };
        ctx.side.focusOn('gk-title');
      } else if (body.credit) {
        sheet = { what: 'after', title: mine.child + ' is off the list', words: 'The spot is free again.', more: (mine.how === 'credit' ? 'The free credit is there again. ' : 'No money goes back. ') + body.credit.words + ' It has no end date, and it is good at both locations. Tell the family. The CRM sends nothing.', refund: null, credit: body.credit.id, place: mine.place, child: mine.child };
        ctx.side.focusOn('gk-title');
      } else shut(ctx, mine, mine.child + ' is off this list. ' + ((body.refund && body.refund.words) || ''));
    }, ' Close this, look at the list, and try again.');
  }

  function saveTold(ctx, using) {
    var use = using ? Object.keys(sheet.use).filter(function (part) { return sheet.use[part]; }) : [];
    var what = String(sheet.values.what || '').trim(), who = String(sheet.values.with || '').trim();
    var names = (sheet.row.mayNot || []).map(function (one) { return one.name; });
    if (names.length && use.indexOf('may_not') < 0 && (what.length < 3 || who.length < 2)) { stopWith(ctx, 'Write what you checked about ' + names.join(' and ') + ', and with whom. Nothing was saved.'); return; }
    save(ctx, '/v1/goninja/told/' + enc(sheet.row.orderKidId), { method: 'POST', body: { version: sheet.row.version, use: use, asked: using && sheet.asked, checked: what || who ? { what: what, with: who } : undefined } }, function (body, mine) {
      reread();
      kit().stale('after|');
      shut(ctx, mine, using ? 'Saved for ' + mine.row.first + '.' : 'Nothing of it is used.');
    }, ' Close this and look again.');
    sheet.refused = function (res) { if (kit().codeOf(res) === 'changed') reread(); };
  }
  /** The money went back, and the child still comes. */
  function keep(ctx, id) {
    var one = needOf(ctx, id);
    if (!one || keeping) return;
    keeping = id;
    trouble = '';
    ctx.render();
    kit().send(ctx, '/v1/goninja/spots/' + enc(id) + '/keep', { method: 'POST', body: { version: one.row.version, wentBackCents: one.row.wentBackCents } }).then(function (res) {
      keeping = '';
      if (res && res.ok) { putAttention(one.place, res.body.attention); if (res.body.session) camps().put(res.body.session); kit().stale('roster|'); ctx.toast('ok', one.row.child + ' stays on the list.'); }
      else { trouble = kit().silent(res) ? kit().UNSURE + ' Press Keep again.' : kit().said(res, 'This was not saved. Try again.'); reread(); ctx.side.focusOn('gb-trouble', 'show'); }
      ctx.render();
    });
  }
  /** We canceled a date a child was taken off before. */
  function saveCanceled(ctx, give) {
    var row = sheet.row;
    save(ctx, '/v1/goninja/spots/' + enc(row.spotId) + '/canceled', { method: 'POST', body: { version: row.version, wentBackCents: row.wentBackCents, giveBack: give } }, function (body, mine) {
      putAttention(mine.place, body.attention);
      if (body.session) camps().put(body.session);
      kit().stale('roster|');
      if (sheet !== mine) return;
      if (body.refund && body.refund.cents) {
        sheet = { what: 'after', title: 'Give the money back', words: 'Written down for ' + row.child + '.', more: body.refund.words, refund: body.refund, place: mine.place, spotId: row.spotId, reason: 'We canceled this date' };
        ctx.side.focusOn('gk-title');
      } else shut(ctx, mine, 'Saved for ' + row.child + '.');
    }, ' Close this and look again.');
  }
  /** Somebody tried to book a child who is on the date already. */
  function answerStop(ctx, id, opens) {
    var one = needOf(ctx, id);
    if (!one || keeping) return;
    keeping = id;
    trouble = '';
    ctx.render();
    kit().send(ctx, '/v1/goninja/book-stops/' + enc(id), { method: 'POST', body: { open: opens } }).then(function (res) {
      keeping = '';
      if (res && res.ok) { putAttention(one.place, res.body.attention); ctx.toast('ok', opens ? 'Families can book ' + one.row.child + ' online again.' : 'Saved. The website books nothing for ' + one.row.child + ' until the 24 hours are over.'); }
      else { trouble = kit().silent(res) ? kit().UNSURE + ' Press the button again.' : kit().said(res, 'This was not saved. Try again.'); reread(); ctx.side.focusOn('gb-trouble', 'show'); }
      ctx.render();
    });
  }
  /** The same window from the After School list. That row has the child, and the answers of the child. */
  function openTold(ctx, kid, one, place, from) {
    var row = Object.assign({}, one, { child: kit().fullName(kid), first: kid.first, parents: (kid.parents || []).filter(function (who) { return !who.barred && !who.toldNot; }) });
    openSheet(ctx, { what: 'told', row: row, place: place, use: {}, asked: false, values: { what: '', with: '' } }, from);
  }
  /** On the list of a date, for a child with something typed online that nobody confirmed. */
  function askButton(ctx, kid, name) {
    var one = ready(ctx) ? (kid.told || []).filter(function (row) { return !row.own && needOf(ctx, row.orderKidId); })[0] : null;
    return one ? kit().button(ctx, 'gb-told', 'Confirm' + name, { id: 'gb-told-r-' + one.orderKidId, 'data-id': one.orderKidId }, 'textbtn') : '';
  }
  /* ---- free credits ---- */
  function creditsRow(ctx) { return ready(ctx) ? kit().ask(ctx, 'credits', '/v1/goninja/credits', 'credits') : {}; }
  function creditDay(day) { return camps().dates({ from: day.from, to: day.from, days: [], kind: day.kind }); }
  function creditOf(ctx, id) { var body = creditsRow(ctx).body; return ((body && body.credits) || []).filter(function (one) { return one.id === id; })[0] || null; }
  /** The open credits of one child, as Find gave it. */
  function creditsFor(ctx, kid) { var body = creditsRow(ctx).body; return ((body && body.credits) || []).filter(function (one) { return !one.moneyBack && (kid.kidId ? one.kidId === kid.kidId : !!kid.memberId && one.memberId === kid.memberId); }); }
  function useButton(ctx, one, at) { return one.moneyBack ? '' : kit().button(ctx, 'gb-credit', 'Use it<span class="gn-sr"> for ' + ctx.esc(one.child) + '</span>', { id: 'gb-credit-' + at + '-' + one.id, 'data-id': one.id }, 'gn-in'); }
  /** Who has a free date and has not used it. Shown only when somebody has one, or when it did not load. */
  function creditsHtml(ctx, night) {
    var body = creditsRow(ctx).body;
    var list = ((body && body.credits) || []).filter(function (one) { return (one.kind === 'parent_night_out') === !!night; });
    if (!list.length) return '';
    var html = '<section class="gn-card gn-net"><button type="button" class="gn-fold" id="gb-credits" data-act="gb-credits" aria-expanded="' + creditsOpen + '"><span class="gn-row-words"><strong>Free credits</strong><span class="gn-quiet">' + kit().plural(list.length, 'kid has', 'kids have') + ' one free date</span></span><span class="gn-arrow" aria-hidden="true">' + (creditsOpen ? '−' : '+') + '</span></button>';
    if (!creditsOpen) return html + '</section>';
    return html + '<ul class="gn-rows">' + list.map(function (one) {
      return '<li><div class="gn-row-words"><strong>' + ctx.esc(one.child) + '</strong><span class="gn-quiet">' + ctx.esc(one.words) + '</span><span class="gn-quiet">' + ctx.esc([one.why, kit().dayText(kit().dayOf(one.at))].join(', ')) + '</span>' + (one.buyerPhone ? '<span class="gn-quiet">Call ' + ctx.esc(one.buyerName) + ': <strong class="gn-phone">' + ctx.esc(one.buyerPhone) + '</strong></span>' : '') + '</div><div class="gn-visit">' + useButton(ctx, one, 'l') + (body.may.end ? kit().button(ctx, 'gb-credit-end', 'End it<span class="gn-sr"> for ' + ctx.esc(one.child) + '</span>', { id: 'gb-credit-end-' + one.id, 'data-id': one.id }, 'textbtn') : '') + '</div></li>';
    }).join('') + '</ul></section>';
  }
  function openCredit(ctx, id, from) { openSheet(ctx, { what: 'credit', credit: id, to: '', values: {}, refused: function (res) { if (kit().codeOf(res) !== 'full') this.to = ''; reread(); } }, from); }
  function saveCredit(ctx) {
    var mine = sheet;
    save(ctx, '/v1/goninja/credits/' + enc(mine.credit) + '/use', { method: 'POST', body: { sessionId: mine.to } }, function (body) {
      reread();
      shut(ctx, mine, (body.row ? kit().fullName(body.row.kid) : 'The child') + ' is on ' + (body.session ? body.session.name + ', ' + camps().dates(body.session) : 'the list') + ' now. Nothing was charged. Tell the family. The CRM sends nothing.');
    }, ' Press it again. A credit is used once.');
  }
  function needWhy(ctx) { var reason = sheet.values.reason.trim(); if (reason.length < 3) { stopWith(ctx, 'Type why, in a few words.'); return ''; } return reason; }
  function saveCreditEnd(ctx) {
    var mine = sheet;
    var reason = needWhy(ctx);
    if (!reason) return;
    save(ctx, '/v1/goninja/credits/' + enc(mine.one.id) + '/end', { method: 'POST', body: Object.assign({ reason: reason }, mine.money ? { money: true } : {}) }, function (body) {
      reread();
      if (sheet !== mine) return;
      if (body.refund && body.refund.cents) { sheet = { what: 'after', title: 'The credit ended', words: mine.one.child + ' has no free credit any more.', more: body.refund.words, refund: body.refund, place: mine.one.locationId, spotId: mine.one.fromSpotId, reason: reason }; ctx.side.focusOn('gk-title'); }
      else shut(ctx, mine, 'The credit of ' + mine.one.child + ' ended.');
    }, ' Close this and look again.');
  }
  function saveCreditGive(ctx) {
    var mine = sheet;
    var reason = needWhy(ctx);
    if (!reason) return;
    save(ctx, '/v1/goninja/credits', { method: 'POST', body: { spotId: mine.spotId, version: mine.version, reason: reason } }, function () { reread(); creditsOpen = true; shut(ctx, mine, mine.child + (mine.used ? ' has the free credit again.' : ' has one free credit now.') + ' Tell the family. The CRM sends nothing.'); }, ' Close this and look again.');
  }

  /** On the list of who was taken off. */
  function creditWords(one) { return one.usedCredit ? '. The free credit was used up' : !one.credit ? '' : one.credit.state === 'used' ? '. The free credit is used' : '. Has a free credit for another date'; }
  function backButtons(ctx, one, s) {
    if (!ready(ctx)) return '';
    var give = one.canGiveCredit ? kit().button(ctx, 'gb-credit-give', one.usedCredit ? 'Give the credit back' : 'Give a free credit', { id: 'gb-credit-give-' + one.spotId, 'data-id': one.spotId, 'data-used': one.usedCredit ? 'yes' : '', 'data-from': one.sessionId, 'data-name': one.name, 'data-version': one.version }, 'textbtn') : '';
    var use = one.credit && one.credit.state === 'open' && !one.credit.moneyBack ? kit().button(ctx, 'gb-credit', 'Use the free credit', { id: 'gb-credit-o-' + one.credit.id, 'data-id': one.credit.id }, 'textbtn') : '';
    if (!one.canPutBack) return give || use ? '<span class="gn-row-acts">' + use + give + '</span>' : '';
    // On a date that is over there is nothing to go back to. Another date is still possible.
    return '<span class="gn-row-acts">' + (s && s.to < ctx.today ? '' : kit().button(ctx, 'gb-back', 'Put back', { id: 'gb-back-' + one.spotId, 'data-id': one.spotId, 'data-from': one.sessionId }, 'textbtn')) + (one.credit || (one.canMoveBack === false) ? '' : kit().button(ctx, 'gb-back-move', 'Move to another date', { id: 'gb-backmove-' + one.spotId, 'data-id': one.spotId, 'data-from': one.sessionId }, 'textbtn')) + use + give + '</span>';
  }
  function openBack(ctx, sessionId, id, other, from) {
    var s = camps().find(ctx, sessionId);
    var one = null;
    kit().each('roster|', function (body) { if (body.session && body.session.id === sessionId) one = (body.off || []).filter(function (row) { return row.spotId === id; })[0] || one; });
    if (!s || !one) return;
    openSheet(ctx, { what: 'back', other: other, spotId: id, version: one.version, sessionId: sessionId, from: sessionId, to: '', child: one.name, now: s.name + ', ' + camps().dates(s), place: s.locationId, program: s.kind, owed: one.refund ? Math.max(0, one.refund.dueCents - one.refund.wentBackCents) : 0, values: { note: '' },
      refused: function (res) { if (/^(changed|refunded|not_paid)$/.test(kit().codeOf(res))) { this.gone = true; reread(); } } }, from);
  }
  function saveBack(ctx) {
    var mine = sheet;
    save(ctx, '/v1/goninja/spots/' + enc(mine.spotId) + '/back', { method: 'POST', body: Object.assign({ version: mine.version, note: mine.values.note.trim() }, mine.other ? { sessionId: mine.to } : {}) }, function (body) {
      reread();
      var words = mine.child + ' is on ' + (body.session ? body.session.name + ', ' + camps().dates(body.session) : 'the list') + ' again.';
      if (mine.other) words = words.replace(/ again\.$/, ' now.');
      if (sheet !== mine) return;
      if (body.difference) { sheet = afterMove(ctx, mine, body, 'On the list', words); ctx.side.focusOn('gk-title'); }
      else shut(ctx, mine, words + ' Tell the family. The CRM sends nothing.');
    }, ' Close this, look at the lists, and try again.');
  }

  /* ---- the student's page ---- */
  function studentHtml(ctx, memberId) {
    if (!memberId || !ready(ctx)) return '';
    var k = kit();
    var row = k.ask(ctx, 'kidspots|' + memberId, '/v1/goninja/kids/spots?memberId=' + enc(memberId), 'spots');
    var html = '<h2>Camps and Parent Night Out</h2><div class="card gn-kidspots">';
    if (row.state === 'error') return html + '<p>' + ctx.esc(row.message) + '</p>' + k.button(ctx, 'gb-kidspots', 'Try again', {}, 'big') + '</div>';
    if (!row.body) return html + '<p class="quiet" role="status">Loading.</p></div>';
    var list = row.body.spots;
    return html + (list.length ? '<ul class="gn-rows">' + list.map(function (one) {
      return '<li><div class="gn-row-words"><strong>' + ctx.esc(one.name) + '</strong><span class="gn-quiet">' + ctx.esc([one.when, ctx.side.name(one.locationId), one.over ? 'Over' : ''].filter(Boolean).join(' · ')) + '</span>' + (one.paid ? '<span class="gn-quiet">' + ctx.esc({ card: 'Paid by card', gymdesk: 'Paid in GymDesk', other: 'Paid another way', credit: 'With a free credit' }[one.paid.how] || 'Not paid yet') + (one.paid.cents != null && one.paid.how !== 'not_paid' ? ', ' + ctx.money(one.paid.cents) : '') + '</span>' : '') +
        (one.refund ? '<span class="gn-quiet">If taken off now: ' + ctx.esc(one.refund) + '</span>' : '') + (one.askedToMove ? tag(ctx, 'warn', 'alert', 'Asks to move') : '') + '</div>' + (one.over ? '' : k.button(ctx, 'gb-list', 'Open', { 'data-hash': hashOf(one), 'data-place': one.locationId, 'data-member': memberId }, 'gn-in')) + '</li>';
    }).join('') + '</ul>' : '<p class="quiet">Not signed up for a camp or a night.</p>') + ((row.body.credits || []).length ? '<ul class="gn-rows">' + row.body.credits.map(function (one) { return '<li><div class="gn-row-words"><strong>Free credit</strong><span class="gn-quiet">' + ctx.esc(one.words) + '</span></div>' + useButton(ctx, one, 's') + '</li>'; }).join('') + '</ul>' : '') + (root.CrmGnCaller && mayBook(ctx) ? k.button(ctx, 'gb-caller', 'Book a camp for this child', { 'data-member': memberId }, 'big') : '') + '</div>';
  }

  /* ---- taps ---- */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('gb-') !== 0) return false;
    var id = el.getAttribute('data-id');
    var kind = el.getAttribute('data-kind');
    var one;
    var s;
    if (act === 'gb-fold') open = !open;
    else if (act === 'gb-place') placeAt = id;
    else if (act === 'gb-retry') kit().stale('booking|');
    else if (act === 'gb-kidspots') kit().stale('kidspots|');
    else if (act === 'gb-late') { ctx.go('#camps/book'); return true; }
    else if (act === 'gb-checks') { ctx.go('#billing'); return true; }
    else if (act === 'gb-list') {
      var place = el.getAttribute('data-place');
      if (ctx.scope !== 'all' && ctx.scope !== place) { ctx.side.to(place); ctx.moved(true); }
      ctx.go(el.getAttribute('data-hash'));
      kit().seek(ctx, el.getAttribute('data-member'));
    }
    else if (act === 'gb-caller') { root.CrmGnCaller.start(ctx, { memberId: el.getAttribute('data-member') }); return true; }
    else if (act === 'gb-open') { setOpen(ctx, id, el.getAttribute('data-at')); return true; }
    else if (act === 'gb-switch') {
      one = program(bodyOf(ctx, placeAt), kind);
      if (one) openSheet(ctx, { what: 'switch', place: placeAt, program: kind, name: one.name, on: !one.on, sure: false }, el.id);
      return true;
    }
    else if (act === 'gb-switch-save') {
      if (sheet.on && !sheet.sure) return true;
      var on = {};
      on[sheet.program] = sheet.on;
      save(ctx, '/v1/goninja/booking', { method: 'PUT', body: { locationId: sheet.place, on: on } }, function (body, mine) { put(body); shut(ctx, mine, mine.name + ' is ' + (mine.on ? 'on. Families can book it on goninja.net.' : 'off on goninja.net.')); }, ' Press the button again.');
      return true;
    }
    else if (act === 'gb-prices') { openPrices(ctx, kind, el.id); return true; }
    else if (act === 'gb-more') { sheet.values[el.getAttribute('data-list')].push(el.getAttribute('data-list') === 'early' ? { percent: '', until: '' } : { from: '', dollars: '', student: '' }); sheet.touched = true; ctx.side.focusOn('gb-f-' + el.getAttribute('data-list') + '-' + (sheet.values[el.getAttribute('data-list')].length - 1) + (el.getAttribute('data-list') === 'early' ? '-percent' : '-from')); }
    else if (act === 'gb-less') { sheet.values[el.getAttribute('data-list')].splice(Number(el.getAttribute('data-at')), 1); sheet.touched = true; }
    else if (act === 'gb-prices-save') { savePrices(ctx); return true; }
    else if (act === 'gb-date') {
      s = camps().find(ctx, id);
      if (s) openSheet(ctx, { what: 'date', id: id, own: s.ownPriceCents, ownStudent: s.ownAfterSchoolCents, values: { dollars: dollars(s.ownPriceCents), student: dollars(s.ownAfterSchoolCents) },
        refused: function (res, body) { if (kit().codeOf(res) === 'changed' && body.session) { this.own = body.session.ownPriceCents; this.ownStudent = body.session.ownAfterSchoolCents; this.bad = 'Somebody else changed this price just now to ' + (this.own == null ? 'the usual price' : ctx.money(this.own)) + '. Save again to use yours.'; } } }, el.id, 'gb-f-dollars');
      return true;
    }
    else if (act === 'gb-date-save') { saveDate(ctx); return true; }
    else if (act === 'gb-waiver') { openSheet(ctx, { what: 'waiver', place: placeAt, values: { waiver: bodyOf(ctx, placeAt).waiverText || '' } }, el.id); return true; }
    else if (act === 'gb-waiver-save') {
      save(ctx, '/v1/goninja/booking', { method: 'PUT', body: { locationId: sheet.place, waiverText: sheet.values.waiver.trim() } }, function (body, mine) { put(body); shut(ctx, mine, body.waiverVersion ? 'The waiver is saved. Families sign these words now.' : 'Saved. Families sign at the front desk.'); });
      return true;
    }
    else if (act === 'gb-mail') { openSheet(ctx, { what: 'mail', place: placeAt, values: {} }, el.id); return true; }
    else if (act === 'gb-mail-save') {
      var mailOn = !((bodyOf(ctx, sheet.place) || {}).bookEmail || {}).on;
      save(ctx, '/v1/goninja/booking', { method: 'PUT', body: { locationId: sheet.place, emailOn: mailOn } }, function (body, mine) { put(body); shut(ctx, mine, mailOn ? 'The booking email is on.' : 'The booking email is off.'); }, ' Press the button again.');
      return true;
    }
    else if (act === 'gb-to') { sheet.to = id; sheet.touched = true; sheet.bad = ''; ctx.side.focusOn('gb-to-' + id, true); }
    else if (act === 'gb-asked') {
      one = needOf(ctx, id);
      if (one) openMove(ctx, { spotId: one.row.spotId, version: one.row.version, sessionId: one.row.sessionId, child: one.row.child, now: one.row.from, place: one.place, program: one.row.kind || (camps().find(ctx, one.row.sessionId) || {}).kind, paid: true, payment: null, late: one.row.late, seen: one.row.late === undefined ? undefined : { wentBackCents: one.row.wentBackCents, late: one.row.late, askedAt: one.row.at }, asked: one.row.to ? one.row.to.sessionId : '', may: {} }, el.id);
      return true;
    }
    else if (act === 'gb-move-save') { saveMove(ctx); return true; }
    else if (act === 'gb-answer') { one = needOf(ctx, id); if (one) openSheet(ctx, { what: 'answer', itemId: id, askedAt: one.row.at, place: one.place, child: one.row.child, now: one.row.from, values: { note: '' }, refused: function (res) { if (kit().codeOf(res) === 'changed') { this.off = true; reread(); } } }, el.id, 'gb-f-note'); return true; }
    else if (act === 'gb-canceled') { one = needOf(ctx, id); if (one) openSheet(ctx, { what: 'canceled', row: one.row, place: one.place, values: {}, refused: function (res) { if (kit().codeOf(res) === 'changed') reread(); } }, el.id); return true; }
    else if (act === 'gb-canceled-yes' || act === 'gb-canceled-no') { saveCanceled(ctx, act === 'gb-canceled-yes'); return true; }
    else if (act === 'gb-answer-save') {
      save(ctx, '/v1/goninja/moves/' + enc(sheet.itemId) + '/done', { method: 'POST', body: { note: sheet.values.note.trim(), askedAt: sheet.askedAt } }, function (body, mine) { putAttention(mine.place, body.attention); kit().stale('roster|'); shut(ctx, mine, 'Done. ' + mine.child + ' stays.'); });
      return true;
    }
    else if (act === 'gb-place-kid') { one = needOf(ctx, id); if (one) openSheet(ctx, { what: 'place', orderId: one.row.orderId, itemId: id, place: one.place, program: one.row.kind, child: one.row.child, now: one.row.wanted, buyer: one.row.buyerName, from: '', to: '', values: {} }, el.id); return true; }
    else if (act === 'gb-place-save') {
      save(ctx, '/v1/goninja/orders/' + enc(sheet.orderId) + '/place', { method: 'POST', body: { itemId: sheet.itemId, sessionId: sheet.to } }, function (body, mine) {
        putAttention(mine.place, body.attention);
        reread();
        var words = mine.child + ' is on ' + (body.session ? body.session.name : 'the list') + ' now.';
        if (sheet === mine && body.difference) { sheet = afterMove(ctx, mine, body, 'On the list', words); ctx.side.focusOn('gk-title'); } else shut(ctx, mine, words);
      }, ' Close this and look at the list.');
      return true;
    }
    else if (act === 'gb-credits') creditsOpen = !creditsOpen;
    else if (act === 'gb-credit') { openCredit(ctx, id, el.id === 'gb-credit-now' ? '' : el.id); return true; }
    else if (act === 'gb-credit-save') { if (sheet.to) saveCredit(ctx); return true; }
    else if (act === 'gb-credit-end') { one = creditOf(ctx, id); if (one) openSheet(ctx, { what: 'creditEnd', one: one, money: false, values: { reason: '' }, refused: function () { reread(); } }, el.id, 'gb-f-reason'); return true; }
    else if (act === 'gb-credit-end-save') { saveCreditEnd(ctx); return true; }
    else if (act === 'gb-credit-give') { s = camps().find(ctx, el.getAttribute('data-from')); if (s) openSheet(ctx, { what: 'creditGive', used: el.getAttribute('data-used') === 'yes', spotId: id, version: el.getAttribute('data-version'), child: el.getAttribute('data-name'), now: s.name + ', ' + camps().dates(s), values: { reason: '' }, refused: function () { reread(); } }, el.id, 'gb-f-reason'); return true; }
    else if (act === 'gb-credit-give-save') { saveCreditGive(ctx); return true; }
    else if (act === 'gb-off-move') { openMove(ctx, sheet, opener); return true; }
    else if (act === 'gb-off-save') { saveOff(ctx); return true; }
    else if (act === 'gb-refund') {
      one = needOf(ctx, id);
      if (one) refund(ctx, id, one.place, one.kind === 'place' ? 'No spot was left' : 'Taken off the list');
      return true;
    }
    else if (act === 'gb-refund-now') { var was = sheet; closeSheet(ctx); refund(ctx, was.spotId, was.place, was.reason); return true; }
    else if (act === 'gb-part-now') { var moved = sheet; closeSheet(ctx); givePart(ctx, moved.part, moved.place, 'The new date costs less'); return true; }
    else if (act === 'gb-told') { one = needOf(ctx, id); if (one) openSheet(ctx, { what: 'told', row: one.row, place: one.place, use: {}, asked: false, values: { what: '', with: '' } }, el.id); return true; }
    else if (act === 'gb-pair') { one = needOf(ctx, id); if (one && one.row.pair) kit().askPair(ctx, one.row.pair.one, one.row.pair.other, el.id, function () { reread(); }); return true; }
    else if (act === 'gb-stop-open' || act === 'gb-stop-shut') { answerStop(ctx, id, act === 'gb-stop-open'); return true; }
    else if (act === 'gb-told-use' || act === 'gb-told-no') { saveTold(ctx, act === 'gb-told-use'); return true; }
    else if (act === 'gb-keep') { keep(ctx, id); return true; }
    else if (act === 'gb-off-back') {
      one = needOf(ctx, id);
      if (one) openOff(ctx, { spotId: id, version: one.row.version, sessionId: one.row.sessionId, child: one.row.child, now: one.row.date, place: one.place, program: one.row.kind, paid: true, how: one.row.how, payment: { cents: one.row.paidCents, wentBackCents: one.row.wentBackCents, refund: one.row.refund || { cents: 0, all: false, words: ctx.money(one.row.wentBackCents) + ' went back already.' } }, may: {} }, el.id);
      return true;
    }
    else if (act === 'gb-back' || act === 'gb-back-move') { openBack(ctx, el.getAttribute('data-from'), id, act === 'gb-back-move', el.id); return true; }
    else if (act === 'gb-back-save') { saveBack(ctx); return true; }
    else if (act === 'gb-copy') { copy(ctx, el.getAttribute('data-from')); return true; }
    else if (act === 'gb-close') {
      if (!sheet || sheet.busy) return true;
      if (sheet.touched && !sheet.leave && sheet.what !== 'switch') { sheet.leave = true; ctx.side.focusOn('gb-leave-no'); } else closeSheet(ctx);
    }
    else if (act === 'gb-leave') { if (el.getAttribute('data-yes')) closeSheet(ctx); else sheet.leave = false; }
    ctx.render();
    return true;
  }
  function onInput(target, ctx) {
    var id = String(target.id || '');
    if (id.indexOf('gb-f-') !== 0 || !sheet) return false;
    var part = id.slice(5).split('-');
    if (part[0] === 'sure' || part[0] === 'all' || part[0] === 'credit' || part[0] === 'money') { sheet[part[0]] = target.checked; if (target.checked && part[0] === 'all') sheet.credit = false; if (target.checked && part[0] === 'credit') sheet.all = false; ctx.render(); return true; }
    if (part[0] === 'asked' || part[0] === 'use') { if (part[0] === 'asked') sheet.asked = target.checked; else { sheet.use[part[1]] = target.checked; if (!target.checked && !Object.keys(sheet.use).some(function (key) { return sheet.use[key]; })) sheet.asked = false; } sheet.touched = true; ctx.render(); return true; }
    if (part.length === 3) { if (sheet.values[part[0]][Number(part[1])]) sheet.values[part[0]][Number(part[1])][part[2]] = target.value; }
    else sheet.values[part[0]] = target.value;
    sheet.touched = true;
    return true;
  }
  function dirty() { return !!(sheet && sheet.touched); }
  function reset() { open = creditsOpen = false; placeAt = ''; sheet = null; opener = refunding = trouble = keeping = ''; opening = {}; wrong = {}; }

  root.CrmGnBooking = {
    ready: ready, data: data, bodyOf: bodyOf, places: places, program: program, mayBook: mayBook, datesOf: datesOf, siteHtml: siteHtml, keptHtml: keptHtml, panelHtml: panelHtml, dateActsHtml: dateActsHtml, lookHtml: lookHtml, creditsHtml: creditsHtml, creditWords: creditWords, creditsFor: creditsFor, todayRows: todayRows, paidHtml: paidHtml, paymentHtml: paymentHtml, linkHtml: linkHtml,
    openMove: openMove, openOff: openOff, openPart: openPart, partButton: partButton, askButton: askButton, openTold: openTold, backButtons: backButtons, aboutRow: aboutRow, studentHtml: studentHtml, refundClosed: refundClosed, copy: copy, facts: facts, reread: reread, dialog: dialog, handle: handle, onInput: onInput, dirty: dirty, reset: reset,
  };
})(typeof window !== 'undefined' ? window : globalThis);
