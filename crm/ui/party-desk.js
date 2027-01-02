/* Go Ninja birthday parties on the staff page: the board of open, booked, and closed times,
   booking for a family that calls, one party with its guests, moving, canceling, and the switch
   for booking on the website. Everything comes from /v1/parties, and the server checks each
   press again. The card goes from this page straight to Authorize.net. One press of the payment
   button has one key, saved in this tab before it is sent, so a lost answer is looked up and
   never charged twice. */
(function (root) {
  var SCHOOLS = ['goninjaW', 'goninjaV'];
  var LENGTH = 105;
  var SAVED = 'partyPay';
  var CARD = ['pd-pan', 'pd-exp', 'pd-cvv', 'pd-zip'];
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var COPIED = 'Copied. Send it to the family yourself. The CRM sends nothing.';
  var UNREACHED = 'We could not reach the CRM to see if this payment went through. Do not charge again yet.';
  var CHECKING = 'This payment is being checked. Do not charge again.';
  var S = fresh();

  function fresh() { return { loc: '', month: '', view: 'board', id: '', tab: 'party', cache: {}, note: null, sheet: null, book: null, panel: false, waiver: null, started: false }; }
  /** Another person may be next on this iPad, so nothing that was read or typed stays. An answer still on its way is dropped. */
  function reset() { S = fresh(); }

  function signedIn(ctx) { return ctx.live && ctx.api && ctx.token ? String(ctx.token() || '') : ''; }
  function said(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function codeOf(res) { return (res && res.body && res.body.error && res.body.error.code) || ''; }
  /** Nothing came back, or the server fell over. Either way, what happened is not known. */
  function silent(res) { return !res || !res.status || res.status >= 500; }
  function el(id) { return document.getElementById(id); }
  function typed(id) { var node = el(id); return node ? String(node.value || '').trim() : ''; }

  /* Dates are the words the server sent, so they are never moved to another time zone. */
  function dayText(date, how) { return date ? new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, how || { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })) : ''; }
  function addDays(date, n) { return new Date(Date.parse(date + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
  function clock(time) { var part = String(time || '').split(':'); var hour = Number(part[0]); return part[1] ? (hour % 12 || 12) + ':' + part[1] + (hour < 12 ? ' AM' : ' PM') : ''; }
  function endOf(time) { var part = String(time || '').split(':'); var at = Number(part[0]) * 60 + Number(part[1]) + LENGTH; return part[1] && at < 1440 ? ('0' + Math.floor(at / 60)).slice(-2) + ':' + ('0' + at % 60).slice(-2) : ''; }
  function span(row) { return clock(row.time) + (row.end ? ' to ' + clock(row.end) : ''); }
  function when(row) { return dayText(row.date) + ', ' + span(row); }
  function today() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  function nowTime() { return new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()); }
  function over(row) { return row.date < today() || (row.date === today() && row.time <= nowTime()); }
  function stamp(iso) { var at = new Date(iso); return isNaN(at) ? '' : at.toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
  function monthOf(date) { return date.slice(0, 7); }
  function shift(month, n) { var part = month.split('-'); return new Date(Date.UTC(Number(part[0]), Number(part[1]) - 1 + n, 1)).toISOString().slice(0, 7); }
  function lastDay(month) { return addDays(shift(month, 1) + '-01', -1); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many || one + 's'); }
  function aged(name, age) { return (name || 'Birthday child') + (age ? ', ' + age : ''); }
  function newKey() {
    var bytes = root.crypto.getRandomValues(new Uint8Array(18));
    return Array.prototype.map.call(bytes, function (byte) { return ('0' + byte.toString(16)).slice(-2); }).join('');
  }

  /** The Go Ninja locations of this login, or null while the page does not know yet. */
  function mine(ctx) {
    if (!ctx.known) return null;
    return SCHOOLS.filter(function (id) { return !ctx.allowed || ctx.allowed.indexOf(id) >= 0; });
  }
  function name(ctx, id) { var school = ctx.school(id); return (school && school.name) || id; }

  /** Reads once, keeps the answer a minute, and leaves the old one on screen while it reads again. */
  function ask(ctx, key, path, list) {
    var had = S.cache[key];
    if (had && (had.busy || had.state === 'error' || had.state === 'old' || Date.now() - had.at < 60000)) return had;
    var row = { at: Date.now(), busy: true, state: had && had.body ? 'ready' : 'loading', body: had ? had.body : null, message: '' };
    S.cache[key] = row;
    ctx.api(path).then(function (res) {
      if (S.cache[key] !== row) return;
      row.busy = false;
      row.at = Date.now();
      // An answer without its list is not one this page can show, so it never takes Today down with it.
      var strange = res && res.ok && (!res.body || (list && !Array.isArray(res.body[list])));
      if (res && res.ok && !strange) { row.state = 'ready'; row.body = res.body; row.body.may = row.body.may || {}; }
      else {
        row.state = strange || (res && (res.status === 404 || res.status === 410)) ? 'old' : 'error';
        row.body = null;
        row.message = res && res.status === 401 ? 'You are signed out. Sign in again to see the parties.' : silent(res) ? '' : said(res, '');
      }
      ctx.render();
    });
    return row;
  }
  /** Read these again the next time they are drawn. */
  function stale() { Object.keys(S.cache).forEach(function (key) { S.cache[key].at = 0; S.cache[key].busy = false; }); }
  function forget(key) { delete S.cache[key]; }

  function boardOf(ctx, loc, from, to, key) { return ask(ctx, key || 'board|' + loc + '|' + from, '/v1/parties/board?locationId=' + loc + '&from=' + from + '&to=' + to, 'times'); }
  function monthBoard(ctx) { return boardOf(ctx, S.loc, S.month + '-01', lastDay(S.month)); }
  function party(ctx, id) { return ask(ctx, 'party|' + id, '/v1/parties/bookings/' + encodeURIComponent(id)); }
  function checklist(ctx, id) { return ask(ctx, 'check|' + id, '/v1/parties/bookings/' + encodeURIComponent(id) + '/checklist'); }
  function keepCheck(id, body) { S.cache['check|' + id] = { at: Date.now(), busy: false, state: 'ready', body: body, message: '' }; }

  function button(ctx, act, label, attrs, cls) {
    return '<button type="button" class="' + (cls || 'big') + '" data-act="' + act + '"' + Object.keys(attrs || {}).map(function (at) {
      return attrs[at] === true ? ' ' + at : attrs[at] === false || attrs[at] == null ? '' : ' ' + at + '="' + ctx.esc(attrs[at]) + '"';
    }).join('') + '>' + ctx.esc(label) + '</button>';
  }
  /** The words about a wrong box stand under that box, where the person is looking. */
  function wrong(ctx, id) { return S.view === 'book' && S.book && S.book.error && S.book.at === id ? '<span class="pd-wrong" role="alert">' + ctx.esc(S.book.error) + '</span>' : ''; }
  function input(ctx, id, label, value, more) { return '<label for="' + id + '">' + ctx.esc(label) + '<input id="' + id + '" value="' + ctx.esc(value == null ? '' : value) + '" ' + (more || 'autocomplete="off"') + '>' + wrong(ctx, id) + '</label>'; }
  function alertHtml(ctx, text) { return text ? '<p class="note" role="alert">' + ctx.esc(text) + '</p>' : ''; }
  function noteHtml(ctx) { return S.note ? '<div class="pd-flash ' + S.note.tone + '" role="' + (S.note.tone === 'bad' ? 'alert' : 'status') + '">' + ctx.esc(S.note.text) + '</div>' : ''; }
  function failedHtml(ctx, row, what) {
    return '<div class="card"><p role="alert">' + ctx.esc(row.message || what + ' did not load. Check the connection.') + '</p>' + button(ctx, 'pd-retry', 'Try again') + '</div>';
  }
  function contacts(ctx, row) {
    // The number is plain text. A link would text from the person's own phone, and the CRM would never see it.
    var ten = String(row.hostPhone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    var phone = ten.length === 10 ? '(' + ten.slice(0, 3) + ') ' + ten.slice(3, 6) + '-' + ten.slice(6) : row.hostPhone;
    var html = (phone ? '<span class="pd-phone">Phone: ' + ctx.esc(phone) + '</span>' : '') +
      (row.hostEmail ? '<a href="mailto:' + ctx.esc(encodeURIComponent(row.hostEmail).replace(/%40/g, '@')) + '">' + ctx.esc(row.hostEmail) + '</a>' : '');
    return html ? '<div class="pd-links">' + html + '</div>' : '';
  }

  /* ---- Today card ---- */

  function attentionCount(body) {
    var a = body.attention || {};
    return ['paidWithoutTime', 'beingChecked', 'needsCheck', 'refundsOwed'].reduce(function (sum, list) { return sum + (a[list] || []).length; }, 0);
  }

  /** The next 60 days of the locations on screen. Empty for a login with no Go Ninja location. */
  function card(ctx) {
    var ids = (mine(ctx) || []).filter(ctx.inView);
    if (!signedIn(ctx) || !ids.length) return '';
    var from = today();
    var rows = ids.map(function (id) { return boardOf(ctx, id, from, addDays(from, 60), 'card|' + id); });
    if (rows.some(function (row) { return row.state === 'old'; })) return '';
    var bad = rows.filter(function (row) { return row.state === 'error'; })[0];
    if (bad) return '<div class="card"><strong>Parties</strong><p role="alert">' + ctx.esc(bad.message || 'The parties did not load. Check the connection.') + '</p>' + button(ctx, 'pd-retry', 'Try again') + '</div>';
    if (rows.some(function (row) { return !row.body; })) return '<div class="card"><strong>Parties</strong><p class="meta" role="status">Loading parties.</p></div>';
    var booked = [];
    var look = 0;
    rows.forEach(function (row, index) {
      look += attentionCount(row.body) + (row.body.notFinished || []).length;
      row.body.times.forEach(function (time) { if (time.state === 'booked') booked.push(Object.assign({ locationId: ids[index] }, time)); });
    });
    booked.sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
    var next = booked[0];
    return '<button type="button" class="card party-card pd-card" data-act="party-list"><strong>Parties</strong><span>' + plural(booked.length, 'party', 'parties') + ' booked in the next 60 days</span>' +
      (next ? '<span class="meta">Next: ' + ctx.esc([next.party ? aged(next.party.childName, next.party.childAge) : '', dayText(next.date, { weekday: 'short', month: 'short', day: 'numeric' }) + ', ' + clock(next.time), ids.length > 1 ? name(ctx, next.locationId) : ''].filter(Boolean).join(' · ')) + '</span>' : '') +
      (look ? '<span class="pd-look">' + (look === 1 ? '1 thing needs a look' : look + ' things need a look') + '</span>' : '') +
      (pending() ? '<span class="pd-look">A party payment has no answer yet</span>' : '') + '</button>';
  }

  /* ---- Board ---- */

  function attentionHtml(ctx, body) {
    var esc = ctx.esc;
    var a = body.attention || {};
    if (!attentionCount(body)) return '';
    function line(title, facts, more) { return '<div class="pd-need"><strong>' + esc(title) + '</strong><div class="meta">' + esc(facts.filter(Boolean).join(' · ')) + '</div>' + (more || '') + '</div>'; }
    return '<section class="card pd-attn"><h2>Needs a look</h2>' +
      (a.paidWithoutTime || []).map(function (row) {
        return line('Paid, but without a party time: ' + row.childName, [row.hostName, (row.totalCents == null ? 'Paid ' : ctx.money(row.totalCents) + ' paid ') + dayText(row.paidOn, { month: 'short', day: 'numeric' }), row.wanted ? 'Wanted ' + dayText(row.wanted.date) + ', ' + clock(row.wanted.time) : '', 'Party number ' + row.invoiceNumber],
          contacts(ctx, row) + (body.may.move ? button(ctx, 'pd-give', 'Give it a time', { 'data-id': row.orderId }) : '<p class="meta">Ask an owner or manager to give it a time.</p>'));
      }).join('') +
      (a.beingChecked || []).map(function (row) {
        return line('A payment is being checked', [row.hostName, dayText(row.date) + ', ' + clock(row.time), 'Party number ' + row.invoiceNumber, 'Since ' + stamp(row.since)],
          '<p class="meta">Do not charge again. The time is kept until there is an answer.</p>' + (ctx.can('billing') || ctx.can('revenue') ? button(ctx, 'tab', 'Open Charges to check', { 'data-tab': 'money' }) : ''));
      }).join('') +
      (a.needsCheck || []).map(function (row) { return line('Check this party: ' + row.childName, [dayText(row.date) + ', ' + clock(row.time), row.reason], button(ctx, 'pd-party', 'Open the party', { 'data-id': row.id })); }).join('') +
      (a.refundsOwed || []).map(function (row) { return line('Still to give back: ' + ctx.money(row.refundCents), [row.childName, 'Canceled party, ' + dayText(row.date)], button(ctx, 'pd-party', 'Open the party', { 'data-id': row.id })); }).join('') + '</section>';
  }

  /** Pressed Pay on goninja.net and did not get the party. Only while its switch is on. Nobody was sent anything. */
  var WHY = { declined: 'The card was declined', time_taken: 'Somebody else had just taken the time', other: 'The payment did not go through' };
  function notFinishedHtml(ctx, body) {
    var rows = body.notFinished || [];
    if (!rows.length) return '';
    return '<section class="card pd-attn pd-unfinished"><h2>Not finished</h2><p class="meta">These families pressed Pay on goninja.net and do not have a party. Nothing was sent to them. Call and offer to book it.</p>' + rows.map(function (row) {
      var bad = S.called && S.called.id === row.id ? S.called : {};
      return '<div class="pd-need"><strong>Call ' + ctx.esc(row.name) + '</strong><div class="meta">' + ctx.esc([row.wanted ? 'Wanted ' + dayText(row.wanted.date) + ', ' + clock(row.wanted.time) : '', WHY[row.why] || WHY.other, row.tries > 1 ? row.tries + ' tries' : '', stamp(row.triedAt)].filter(Boolean).join(' · ')) + '</div>' +
        contacts(ctx, { hostPhone: row.phone, hostEmail: row.email }) + alertHtml(ctx, bad.error) + '<div class="fc-acts">' + button(ctx, 'pd-called', bad.busy ? 'Saving' : 'Called', { 'data-id': row.id, disabled: !!bad.busy, 'aria-label': 'Called ' + row.name }) + '</div></div>';
    }).join('') + '</section>';
  }
  function called(ctx, id) {
    if (S.called && S.called.busy) return;
    var now = S.called = { id: id, busy: true, error: '' };
    ctx.render();
    ctx.api('/v1/parties/unfinished/' + encodeURIComponent(id) + '/called', { method: 'POST', body: {} }).then(function (res) {
      if (S.called !== now) return;
      S.called = res && res.ok ? null : { id: id, busy: false, error: silent(res) ? 'The CRM did not answer. We do not know if this was saved. Press Called again.' : said(res, 'This was not saved.') };
      if (res && res.ok) { stale(); flash('Taken off the list.'); }
      ctx.render();
    });
  }

  function tile(ctx, row, may) {
    var esc = ctx.esc;
    var p = row.party;
    var past = over(row);
    var words = row.state === 'booked' && p ? '<strong>' + esc(aged(p.childName, p.childAge)) + '</strong><span class="meta">' + esc(p.children + ' of ' + p.maxChildren + ' children') + '</span>' +
        (p.paid === 'gymdesk' ? '<span class="meta">Paid in GymDesk</span>' : p.paid === 'outside' ? '<span class="meta">Paid another way</span>' : '') + (p.needsCheck ? '<span class="pd-look">Check this party</span>' : '')
      : row.state === 'open' ? '<span>' + (past ? 'Not booked' : 'Open') + '</span>'
        : row.state === 'checking' ? '<span>Payment being checked</span>'
          : '<span>Closed</span>' + (row.reason === 'gymdesk' ? '<span class="meta">By GymDesk</span>' : '') + (row.note ? '<span class="meta">' + esc(row.note) + '</span>' : '');
    var inside = '<span class="pd-at">' + esc(clock(row.time)) + '</span>' + words;
    var cls = 'pd-time ' + (row.state === 'open' && past ? 'past' : row.state);
    if (row.state === 'booked' && p) return '<button type="button" class="' + cls + '" data-act="pd-party" data-id="' + esc(p.id) + '">' + inside + '</button>';
    if (past || (!may.times && (row.state === 'closed' || !may.book))) return '<div class="' + cls + '">' + inside + '</div>';
    return '<button type="button" class="' + cls + '" data-act="pd-time" data-id="' + esc(row.slotId) + '">' + inside + '</button>';
  }

  /** One column for each day of the week that has party times, so three wide columns instead of seven. */
  function calendarHtml(ctx, body) {
    var by = {};
    var used = {};
    body.times.forEach(function (row) { (by[row.date] = by[row.date] || []).push(row); used[new Date(row.date + 'T12:00:00Z').getUTCDay()] = true; });
    var days = [1, 2, 3, 4, 5, 6, 0].filter(function (day) { return used[day]; });
    if (!days.length) return '<div class="card pd-none"><p>No party times in ' + ctx.esc(dayText(S.month + '-01', { month: 'long', year: 'numeric' })) + '.</p>' + (body.may.times ? '<p class="meta">Press Add times to make some.</p>' : '') + '</div>';
    var html = '';
    for (var date = S.month + '-01', last = lastDay(S.month); date <= last; date = addDays(date, 1)) {
      var at = days.indexOf(new Date(date + 'T12:00:00Z').getUTCDay());
      if (at < 0) continue;
      if (!html && at) html = '<div class="pd-gap" style="grid-column:span ' + at + '"></div>';
      var rows = (by[date] || []).slice().sort(function (a, b) { return a.time.localeCompare(b.time); });
      html += '<section class="pd-day' + (rows.length ? '' : ' empty') + (date === body.today ? ' now' : '') + '" aria-label="' + ctx.esc(dayText(date)) + '"><h3>' + ctx.esc(dayText(date, { weekday: 'short', month: 'short', day: 'numeric' })) + (date === body.today ? ' <span class="badge">Today</span>' : '') + '</h3>' +
        (rows.length ? rows.map(function (row) { return tile(ctx, row, body.may); }).join('') : '<p class="meta">No party times</p>') + '</section>';
    }
    return '<div class="pd-days" style="--pd-days:' + days.length + '">' + html + '</div>';
  }

  function switchHtml(ctx, may) {
    if (!may.times && !may.settings) return '';
    var esc = ctx.esc;
    var row = ask(ctx, 'settings|' + S.loc, '/v1/parties/settings/' + S.loc);
    var s = row.body;
    var html = '<section class="card pd-switch"><button type="button" class="pd-fold" data-act="pd-panel" aria-expanded="' + (S.panel ? 'true' : 'false') + '"><strong>Booking on the website</strong><span class="badge' + (s && s.bookingOn ? ' ok' : '') + '">' + (s ? s.bookingOn ? 'On' : 'Off' : row.state === 'loading' ? 'Loading' : 'Did not load') + '</span></button>';
    if (!S.panel) return html + '</section>';
    if (!s) return html + (row.state === 'loading' ? '<p class="meta" role="status">Loading.</p>' : '<p role="alert">' + esc(row.message || 'This did not load.') + '</p>' + button(ctx, 'pd-retry', 'Try again')) + '</section>';
    var fee = s.cardFee || {};
    var facts = [
      ['Open times ahead', String(s.openTimes)], ['Price', s.priceCents ? ctx.money(s.priceCents) : 'No price'],
      ['Card fee', fee.passThrough ? (fee.percentBps / 100) + '%' + (fee.fixedCents ? ' and ' + ctx.money(fee.fixedCents) : '') + ', paid by the family' : 'Not added'],
      ['Families book', 'At least ' + s.minDaysOnline + ' days ahead'], ['Closer than that, by the desk', ctx.money(s.lateFeeCents) + ' more'],
      ['Canceled ' + s.fullRefundDays + ' or more days ahead', 'Everything is given back'], ['Canceled later', ctx.money(s.cancelFeeCents) + ' is kept'],
    ];
    html += '<dl class="pd-facts">' + facts.map(function (fact) { return '<dt>' + esc(fact[0]) + '</dt><dd>' + esc(fact[1]) + '</dd>'; }).join('') + '</dl>';
    if (!may.outside) return html + '<p class="meta">Only an owner can change this.</p></section>';
    html += !s.bookingOn && !s.canTurnOn && s.whyNot ? '<p class="note">' + esc(s.whyNot) + '</p>' : '';
    html += button(ctx, 'pd-switch', s.bookingOn ? 'Turn off' : 'Turn on', { 'data-on': s.bookingOn ? '0' : '1' }, s.bookingOn ? 'big' : 'big primary');
    var text = S.waiver && S.waiver.loc === S.loc ? S.waiver.text : s.waiverText || '';
    return html + '<label for="pd-w-text">Waiver for guests<textarea id="pd-w-text" rows="5" maxlength="40000">' + esc(text) + '</textarea></label><p class="meta">Paste the exact words of your waiver. Leave it empty and families sign at the desk.' + (s.waiverVersion ? ' Now in use: ' + esc(s.waiverVersion) + '.' : '') + '</p>' +
      (S.waiver && S.waiver.error ? alertHtml(ctx, S.waiver.error) : '') + button(ctx, 'pd-waiver', S.waiver && S.waiver.busy ? 'Saving' : 'Save the waiver', { disabled: !!(S.waiver && S.waiver.busy) }) + '</section>';
  }

  function boardHtml(ctx, ids) {
    var esc = ctx.esc;
    var row = monthBoard(ctx);
    var html = '<header class="pd-head"><h1>Parties</h1>' + (ids.length > 1 ? '<div class="pd-tabs" role="group" aria-label="Location">' + ids.map(function (id) {
      return button(ctx, 'pd-loc', name(ctx, id).replace(/^Go Ninja /, ''), { 'data-id': id, 'aria-pressed': id === S.loc ? 'true' : 'false' }, 'chip' + (id === S.loc ? ' on' : ''));
    }).join('') + '</div>' : '<p class="lede">' + esc(name(ctx, S.loc)) + '</p>') + '</header>' + noteHtml(ctx);
    if (pending()) html += '<div class="card pd-attn"><strong>A party payment from this page has no answer yet.</strong>' + button(ctx, 'pd-resume', 'See what happened') + '</div>';
    if (row.state === 'old') return html + '<div class="card"><p role="status">The party board is not ready yet.</p></div>';
    var nav = '<div class="pd-month"><button type="button" class="chip" data-act="pd-month" data-n="-1" aria-label="Month before">&lsaquo;</button><h2 aria-live="polite">' + esc(dayText(S.month + '-01', { month: 'long', year: 'numeric' })) + '</h2>' +
      '<button type="button" class="chip" data-act="pd-month" data-n="1" aria-label="Next month">&rsaquo;</button>' + (S.month !== monthOf(today()) ? button(ctx, 'pd-month', 'This month', { 'data-n': '0' }, 'chip') : '') +
      (row.body && row.body.may.times ? button(ctx, 'pd-add', 'Add times', null, 'chip pd-add') : '') + '</div>';
    if (row.state === 'error') return html + nav + failedHtml(ctx, row, 'The party board');
    if (!row.body) return html + nav + '<p class="quiet" role="status">Loading party times.</p>';
    return html + attentionHtml(ctx, row.body) + notFinishedHtml(ctx, row.body) + nav + calendarHtml(ctx, row.body) + switchHtml(ctx, row.body.may);
  }

  /* ---- One party ---- */

  function paidText(ctx, p) {
    if (p.paid === 'gymdesk') return 'Paid in GymDesk';
    if (p.paid === 'outside') return 'Paid another way' + (p.outsideNote ? ': ' + p.outsideNote : '');
    var pay = p.payment;
    return pay ? 'Paid ' + ctx.money(pay.totalCents) + (pay.methodLabel ? ' by ' + pay.methodLabel : '') + (pay.paidOn ? ' on ' + dayText(pay.paidOn, { month: 'short', day: 'numeric', year: 'numeric' }) : '') + ', invoice ' + pay.invoiceNumber : 'Paid by card';
  }
  function givenBack(p) { return (p.payment && p.payment.refundedCents) || 0; }
  function childText(child) { return child ? [child.first, child.last].filter(Boolean).join(' ') + (child.age ? ', ' + child.age : ', age not known') : ''; }
  function linkRow(ctx, id, label, hint, url, more) {
    return '<div class="pd-link' + (more ? ' more' : '') + '"><label for="' + id + '">' + ctx.esc(label) + '<input id="' + id + '" readonly value="' + ctx.esc(url) + '"></label>' + button(ctx, 'pd-copy', 'Copy', { 'data-from': id, 'aria-label': 'Copy ' + label.toLowerCase() }) + (more || '') + '<p class="meta">' + ctx.esc(hint) + '</p></div>';
  }

  /* ---- The QR code of the guest link ---- */

  /** Only for the guests of a party that is still to come. The host link is the family's own key, so it is never made into a picture to post. */
  function qrLink(p) {
    var link = (p && p.status === 'booked' && !over(p) && p.guestLink) || '';
    return link && link !== p.hostLink && !/\/(h\/|party-host)/i.test(link) ? link : '';
  }
  function partyTitle(p) { return ((p.child && p.child.first) || 'Birthday child') + (p.secondChild && p.secondChild.first ? ' and ' + p.secondChild.first : '') + '’s party'; }
  /** The share sheet of an iPhone or iPad has Save Image. On Android it may only have apps to send to, so that and a computer get a file. An iPad says it is a Macintosh. */
  function shares(file) {
    var nav = root.navigator;
    try { return !!(nav && nav.share && nav.canShare && /iPhone|iPad|iPod|Macintosh/.test(nav.userAgent) && root.matchMedia && root.matchMedia('(pointer: coarse)').matches && nav.canShare({ files: [file] })); } catch (err) { return false; }
  }

  function openQr(ctx) {
    var p = current();
    var link = qrLink(p);
    if (!link) return;
    // Only what the guest page says: first names, day, time, and place.
    var about = { link: link, title: partyTitle(p), date: p.date, lines: [dayText(p.date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }), span(p), name(ctx, p.locationId)] };
    var picture = '';
    try { picture = root.GnQr.poster(document.createElement('canvas'), about).toDataURL('image/png'); } catch (err) { /* the sheet says so */ }
    openSheet(ctx, 'qr', { link: link, title: about.title, picture: picture, file: picture && root.GnQr.fileName(about) });
  }
  function saveQr(ctx, s) {
    var bytes = Uint8Array.from(root.atob(s.picture.split(',')[1]), function (letter) { return letter.charCodeAt(0); });
    var file = new root.File([bytes], s.file, { type: 'image/png' });
    function download() {
      var link = document.createElement('a');
      var url = root.URL.createObjectURL(file);
      link.href = url;
      link.download = s.file;
      document.body.appendChild(link);
      link.click();
      link.remove();
      root.setTimeout(function () { root.URL.revokeObjectURL(url); }, 60000);
    }
    if (!shares(file)) { download(); return; }
    // Closing the share sheet is not a problem to report.
    root.navigator.share({ files: [file] }).catch(function (err) { if (!err || err.name !== 'AbortError') download(); });
  }

  /** What is still to give back on a canceled card party. The board knows what the payment history shows. */
  function owed(ctx, p) {
    if (p.status !== 'canceled' || p.paid !== 'card' || !p.payment) return null;
    var board = monthBoard(ctx);
    return board.body ? ((board.body.attention && board.body.attention.refundsOwed) || []).filter(function (row) { return row.id === p.id; })[0] || null : null;
  }

  function guestHtml(ctx, g, may) {
    var esc = ctx.esc;
    return '<li><div><strong>' + esc([g.first, g.last].filter(Boolean).join(' ')) + (g.age !== '' && g.age != null ? ', ' + esc(g.age) : '') + '</strong>' + (g.isBirthdayChild ? ' <span class="badge">Birthday child</span>' : '') + (g.toddler ? ' <span class="badge">Under 4, not counted</span>' : '') +
      '<div class="meta">' + esc([g.parentName, g.parentPhone, g.parentEmail].filter(Boolean).join(' · ')) + '</div>' + (g.allergyNote ? '<div class="pd-allergy">Allergies: ' + esc(g.allergyNote) + '</div>' : '') + (g.deskNote ? '<div class="pd-allergy">' + (g.deskNoteForAnother ? 'This note was written for ' + esc(g.deskNoteFor) + ', not for ' + esc([g.first, g.last].filter(Boolean).join(' ')) + ': ' : 'Note from the desk' + (g.deskNoteFor ? ' for ' + esc(g.deskNoteFor) : '') + ': ') + esc(g.deskNote) + '</div>' : '') +
      (g.gymdeskName ? '<div class="meta">Was on the list as ' + esc(g.gymdeskName) + '.</div>' : '') + (g.askAbout ? '<div class="meta">Nobody answered for this child on the new link yet. The same email answered for ' + esc(g.askAbout) + '. Ask the family if this is the same child or one more.</div>' : '') +
      (g.sameNameAnswered ? '<div class="meta">Nobody answered for this child with the email GymDesk has. Somebody answered for a child of this name with another email. Ask the family. If it is the same child, take one line off.</div>' : '') +
      '<div class="meta">' + (g.waiver === 'signed' ? 'Waiver signed' + (g.waiverSigner ? ' by ' + esc(g.waiverSigner) : '') : 'Waiver: sign at the desk') + '</div></div>' + (may ? button(ctx, 'pd-guest', 'Change', { 'data-id': g.id, 'aria-label': 'Change ' + g.first }, 'textbtn') : '') + '</li>';
  }

  function partyHtml(ctx) {
    var esc = ctx.esc;
    var row = party(ctx, S.id);
    var back = button(ctx, 'pd-board', 'Back to the board', null, 'textbtn pd-back');
    if (row.state === 'old') return back + '<div class="card"><p role="alert">This party was not found.</p></div>';
    if (row.state === 'error') return back + noteHtml(ctx) + failedHtml(ctx, row, 'This party');
    if (!row.body) return back + '<p class="quiet" role="status">Loading the party.</p>';
    var p = row.body;
    var may = p.may || {};
    var live = p.status === 'booked';
    var coming = (p.guests || []).filter(function (g) { return g.status !== 'cancelled' && g.status !== 'canceled'; });
    var give = owed(ctx, p);
    var html = back + noteHtml(ctx) + '<header class="pd-head"><h1>' + esc(partyTitle(p)) + '</h1>' + (live ? '' : '<span class="badge bad">Canceled</span>') + '</header>' +
      '<p class="pd-when">' + esc(when(p)) + '</p><p class="meta">' + esc(name(ctx, p.locationId)) + '</p>';
    if (p.needsCheck) html += '<section class="card pd-attn"><h2>Check this party</h2><p>' + esc(p.needsCheckReason || 'Something about this party is not certain.') + '</p>' + (may.book ? button(ctx, 'pd-right', 'It is right', { disabled: !!S.busy }) : '') + '</section>';
    if (give) {
      html += '<section class="card pd-attn"><h2>Still to give back: ' + esc(ctx.money(give.refundCents)) + '</h2>' + (givenBack(p) ? '<p class="meta">' + esc(ctx.money(givenBack(p))) + ' was already given back.</p>' : '') + (give.canRefund ? (givenBack(p) ? '' : '<p class="meta">Nothing was given back yet.</p>') + button(ctx, 'pd-refund', 'Refund ' + ctx.money(give.refundCents) + ' now', { 'data-ref': give.paymentRef, 'data-cents': give.refundCents, disabled: !!S.busy }, 'big primary')
        : '<p>' + esc(give.refundNote || 'Ask an owner or manager to refund ' + ctx.money(give.refundCents) + '.') + '</p>') + '</section>';
    }
    if (p.allergies || p.notes) html += '<section class="card pd-care">' + (p.allergies ? '<p><strong>Allergies</strong> ' + esc(p.allergies) + '</p>' : '') + (p.notes ? '<p><strong>Notes</strong> ' + esc(p.notes) + '</p>' : '') + '</section>';
    html += '<div class="pd-cols"><section class="card"><h2>The party</h2><dl class="pd-facts"><dt>Birthday child</dt><dd>' + esc(childText(p.child)) + '</dd>' + (p.secondChild ? '<dt>Second birthday child</dt><dd>' + esc(childText(p.secondChild)) + '</dd>' : '') +
      (p.hostName ? '<dt>Booked by</dt><dd>' + esc(p.hostName) + '</dd>' : '') + (p.paid ? '<dt>Payment</dt><dd>' + esc(paidText(ctx, p)) + '</dd>' : '') + (givenBack(p) ? '<dt>Given back</dt><dd>' + esc(ctx.money(givenBack(p))) + '</dd>' : '') +
      (p.childrenExpected ? '<dt>Children they expect</dt><dd>' + esc(p.childrenExpected) + '</dd>' : '') + '<dt>Children on the list</dt><dd>' + esc(p.counted) + ' of 25</dd>' +
      (p.extraDueAtPartyCents ? '<dt>Due at the party</dt><dd>' + esc(ctx.money(p.extraDueAtPartyCents) + ' for ' + plural(p.extraChildren, 'child', 'children') + ' above 20') + '<div class="meta">Before you ask for it, look for a child who is on the list twice.</div></dd>' : '') + '</dl>' + contacts(ctx, p) +
      (live && (may.book || may.move || may.cancel) ? '<div class="pd-acts">' + (may.book ? button(ctx, 'pd-edit', 'Edit details') : '') + (may.move ? button(ctx, 'pd-move', 'Move') : '') + (may.cancel ? button(ctx, 'pd-cancel', 'Cancel the party', null, 'big danger') : '') + '</div>' : '') + '</section>';
    if (p.guestLink || p.hostLink) {
      html += '<section class="card"><h2>Links to give the family</h2>' + (live ? '' : '<p class="meta">Both links now say that the party is canceled.</p>') +
        (p.guestLink ? linkRow(ctx, 'pd-guest-link', 'Guest link', 'Guests say who is coming here.', p.guestLink, qrLink(p) ? button(ctx, 'pd-qr', 'QR code') : '') : '') + (p.hostLink ? linkRow(ctx, 'pd-host-link', 'Host link', 'Only for the family that booked. It shows the guest list.', p.hostLink) : '') + '</section>';
    }
    html += '</div>';
    var check = checklist(ctx, p.id);
    var checkOn = check.body && check.body.on === true;
    if (checkOn) {
      html += '<div class="pd-tabs pcl-tabs" role="group" aria-label="Party page">' +
        button(ctx, 'pd-tab', 'Party', { 'data-tab': 'party', 'aria-pressed': S.tab !== 'checklist' ? 'true' : 'false' }, 'chip' + (S.tab !== 'checklist' ? ' on' : '')) +
        button(ctx, 'pd-tab', 'Checklist', { 'data-tab': 'checklist', 'aria-pressed': S.tab === 'checklist' ? 'true' : 'false' }, 'chip' + (S.tab === 'checklist' ? ' on' : '')) +
        '</div>';
    }
    if (checkOn && S.tab === 'checklist') {
      html += (root.CrmPartyChecklist ? root.CrmPartyChecklist.html(ctx, check.body, !live) : '<p class="quiet">The checklist did not load.</p>');
      return html;
    }
    html += '<section class="card"><div class="split"><h2>Guests (' + coming.length + ')</h2>' + (live && may.book ? button(ctx, 'pd-guest', 'Add a guest', { 'data-id': '' }, 'chip') : '') + '</div>' +
      (p.birthdayWaiver === 'needed' || p.birthdayWaiver === 'at_desk' ? '<p class="meta">Waiver of the birthday child: ' + (p.birthdayWaiver === 'needed' ? 'not signed yet' : 'sign at the desk') + '</p>' : p.birthdayWaiver === 'signed' ? '<p class="meta">Waiver of the birthday child: signed</p>' : '') +
      (coming.length ? '<ul class="pd-guests">' + coming.map(function (g) { return guestHtml(ctx, g, live && may.book); }).join('') + '</ul>' : '<p class="quiet">Nobody is on the list yet.</p>') + '</section>';
    if ((p.history || []).length) html += '<section class="card"><h2>What happened</h2><ul class="pd-history">' + p.history.map(function (h) { return '<li>' + esc(h.text) + '<div class="meta">' + esc([stamp(h.at), h.by].filter(Boolean).join(' · ')) + '</div></li>'; }).join('') + '</ul></section>';
    return html;
  }

  /* ---- Book for a family that calls ---- */

  function pending() { try { return JSON.parse(root.sessionStorage.getItem(SAVED) || 'null'); } catch (err) { return null; } }
  /** Only the key and the time. Never a name, never the card. */
  function remember(b) {
    try { if (b) root.sessionStorage.setItem(SAVED, JSON.stringify({ key: b.key, locationId: b.loc, slot: { slotId: b.slot.slotId, date: b.slot.date, time: b.slot.time, end: b.slot.end } })); else root.sessionStorage.removeItem(SAVED); } catch (err) { /* private mode */ }
  }

  function startBook(ctx, slot) {
    S.book = { loc: S.loc, slot: slot, d: { children: '20' }, second: false, waive: false, how: 'card', quote: null, noPrice: '', key: '', sent: false, step: 'form', busy: false, error: '', message: '', polls: 0, clearCard: false, pick: false };
    S.view = 'book';
    S.sheet = null;
    price(ctx);
  }

  function price(ctx) {
    var b = S.book;
    var turn = b.turn = (b.turn || 0) + 1;
    b.quote = null;
    b.noPrice = '';
    return ctx.api('/v1/parties/quote', { method: 'POST', body: { slotId: b.slot.slotId, waiveLateFee: b.waive } }).then(function (res) {
      if (S.book !== b || b.turn !== turn) return;
      if (res && res.ok && res.body && res.body.totalCents != null) b.quote = res.body;
      else if (codeOf(res) === 'slot_taken') { b.pick = true; b.error = said(res, 'Somebody just booked that time. Nothing was charged.'); }
      else b.noPrice = silent(res) ? 'The price did not load. Check the connection.' : said(res, 'The price did not load.');
      ctx.render();
    });
  }

  function priceHtml(ctx, b) {
    var q = b.quote;
    if (b.noPrice) return '<p class="note" role="alert">' + ctx.esc(b.noPrice) + '</p>' + button(ctx, 'pd-price', 'Try again');
    if (!q) return b.pick ? '' : '<p class="quiet" role="status">Getting the price.</p>';
    var outside = b.how === 'outside';
    return '<dl class="pd-facts pd-total"><dt>Birthday party</dt><dd>' + ctx.esc(ctx.money(q.partyCents)) + '</dd>' + (q.lateFeeCents ? '<dt>Booked less than 14 days ahead</dt><dd>' + ctx.esc(ctx.money(q.lateFeeCents)) + '</dd>' : '') +
      (q.taxCents ? '<dt>Tax</dt><dd>' + ctx.esc(ctx.money(q.taxCents)) + '</dd>' : '') + (q.cardFeeCents && !outside ? '<dt>Card fee</dt><dd>' + ctx.esc(ctx.money(q.cardFeeCents)) + '</dd>' : '') +
      (outside ? '' : '<dt><strong>Total</strong></dt><dd><strong>' + ctx.esc(ctx.money(q.totalCents)) + '</strong></dd>') + '</dl>';
  }

  /** Open times at this location, a month under each heading. */
  function openTimes(ctx, id, chosen, except) {
    var from = today();
    var row = boardOf(ctx, S.loc, from, addDays(from, 400), 'open|' + S.loc);
    if (row.state === 'error' || row.state === 'old') return '<p class="note" role="alert">The open times did not load.</p>' + button(ctx, 'pd-retry', 'Try again');
    if (!row.body) return '<p class="quiet" role="status">Loading the open times.</p>';
    var groups = {};
    row.body.times.forEach(function (time) { if (time.state === 'open' && time.slotId !== except && !over(time)) (groups[monthOf(time.date)] = groups[monthOf(time.date)] || []).push(time); });
    var months = Object.keys(groups).sort();
    if (!months.length) return '<p class="note">There is no open time at this location.</p>';
    return '<label for="' + id + '">New time<select id="' + id + '"><option value="">Choose a time</option>' + months.map(function (month) {
      return '<optgroup label="' + ctx.esc(dayText(month + '-01', { month: 'long', year: 'numeric' })) + '">' + groups[month].map(function (time) {
        return '<option value="' + ctx.esc(time.slotId) + '"' + (time.slotId === chosen ? ' selected' : '') + '>' + ctx.esc(dayText(time.date, { weekday: 'short', month: 'short', day: 'numeric' }) + ', ' + clock(time.time)) + '</option>';
      }).join('') + '</optgroup>';
    }).join('') + '</select></label>';
  }
  function openTime(slotId) { var row = S.cache['open|' + S.loc]; return ((row && row.body && row.body.times) || []).filter(function (time) { return time.slotId === slotId && time.state === 'open'; })[0]; }

  function bookHtml(ctx) {
    var esc = ctx.esc;
    var b = S.book;
    var may = (monthBoard(ctx).body || {}).may || {};
    if (b.step === 'checking') {
      return '<h1>' + (b.looking ? 'Looking for the answer' : 'This payment is being checked') + '</h1><p class="pd-when">' + esc(when(b.slot)) + '</p><p class="note" role="status">' + esc(b.message || CHECKING) + '</p>' +
        (b.looking ? '' : '<p class="meta">This page looks again by itself.</p><div class="pipe-actions">' + button(ctx, 'pd-look', 'Check again', { disabled: b.busy }, 'big primary') + button(ctx, 'pd-leave', 'Back to the board') + '</div>');
    }
    if (b.step === 'done') return '<h1>Paid</h1>' + '<p class="note" role="status">' + esc(b.message) + '</p>' + button(ctx, 'pd-leave', 'Back to the board', null, 'big primary');
    var off = b.busy ? ' disabled' : '';
    function field(key, label, more) { return input(ctx, 'pd-b-' + key, label, b.d[key], (more || 'autocomplete="off" maxlength="60"') + off); }
    var cfg = b.how === 'card' && may.takeCard !== false ? ask(ctx, 'pay|' + b.loc, '/v1/parties/pay-config?locationId=' + b.loc) : null;
    var ready = cfg && cfg.body && cfg.body.ready;
    var pay = b.how === 'outside' ? '<label for="pd-b-outsideNote">How was it paid?<input id="pd-b-outsideNote" maxlength="200" autocomplete="off" value="' + esc(b.d.outsideNote || '') + '"' + off + '>' + wrong(ctx, 'pd-b-outsideNote') + '</label><p class="note">This marks the party as paid. It is not counted as CRM income.</p>'
      : may.takeCard === false ? '<p class="note">Your login cannot take a card. An owner can turn that on in Settings, Staff access.</p>'
        : !cfg.body ? cfg.state === 'loading' ? '<p class="quiet" role="status">Loading the card form.</p>' : '<p class="note" role="alert">' + esc(cfg.message || 'The card form did not load.') + '</p>' + button(ctx, 'pd-retry', 'Try again')
          : !ready ? '<p class="note" role="alert">' + esc(cfg.body.message || 'Cards cannot be taken at this location right now.') + '</p>'
            : '<label for="pd-pan">Card number<input id="pd-pan" inputmode="numeric" autocomplete="off" maxlength="23"' + off + '>' + wrong(ctx, 'pd-pan') + '</label><div class="pd-three"><label for="pd-exp">Expires<input id="pd-exp" inputmode="numeric" autocomplete="off" placeholder="MM/YY" maxlength="7"' + off + '>' + wrong(ctx, 'pd-exp') + '</label>' +
              '<label for="pd-cvv">Security code<input id="pd-cvv" inputmode="numeric" autocomplete="off" maxlength="4"' + off + '>' + wrong(ctx, 'pd-cvv') + '</label><label for="pd-zip">Billing ZIP<input id="pd-zip" inputmode="numeric" autocomplete="off" maxlength="10"' + off + '>' + wrong(ctx, 'pd-zip') + '</label></div><p class="meta">The card goes straight to Authorize.net. The number is never saved here.</p>';
    var can = !b.busy && !b.pick && (b.how === 'outside' || (ready && b.quote));
    return button(ctx, 'pd-leave', 'Back to the board', { disabled: b.busy }, 'textbtn pd-back') + '<h1>Book a party</h1><p class="pd-when">' + esc(when(b.slot)) + '</p><p class="meta">' + esc(name(ctx, b.loc)) + '</p>' + (S.top && S.top !== b.loc ? '<p class="note" role="status">This party is for ' + esc(name(ctx, b.loc)) + '. To book at ' + esc(name(ctx, S.top)) + ', go back to the board first.</p>' : '') +
      (b.pick ? '<section class="card pd-attn">' + alertHtml(ctx, b.error) + '<p class="meta">What you typed stays. Choose another time.</p>' + openTimes(ctx, 'pd-b-slot', '', b.slot.slotId) + '</section>' : '') +
      '<div class="pd-cols"><section class="card pd-form"><h2>Who is booking</h2>' + field('hostName', 'Name', 'autocomplete="off" maxlength="80"') + field('hostPhone', 'Phone', 'type="tel" inputmode="tel" autocomplete="off" maxlength="30"') + field('hostEmail', 'Email', 'type="email" autocomplete="off" maxlength="120"') +
      '<p class="meta">No email? Enter contact@letsgoninja.com.</p><h2>Birthday child</h2><div class="pd-three">' + field('childFirst', 'First name') + field('childLast', 'Last name') + field('childAge', 'Age they turn', 'inputmode="numeric" autocomplete="off" maxlength="2"') + '</div>' +
      '<label class="pd-tick"><input type="checkbox" id="pd-b-second"' + (b.second ? ' checked' : '') + off + '> A second birthday child</label>' +
      (b.second ? '<div class="pd-three">' + field('child2First', 'First name') + field('child2Last', 'Last name') + field('child2Age', 'Age they turn', 'inputmode="numeric" autocomplete="off" maxlength="2"') + '</div>' : '') +
      field('children', 'How many children', 'inputmode="numeric" autocomplete="off" maxlength="2"') + '<p class="meta">With the birthday child, up to 25. Adults do not count. 20 are included. Each child above 20 is $5 at the party.</p>' +
      '<label for="pd-b-allergies">Allergies<textarea id="pd-b-allergies" rows="2" maxlength="500"' + off + '>' + esc(b.d.allergies || '') + '</textarea></label><label for="pd-b-notes">Notes<textarea id="pd-b-notes" rows="2" maxlength="1000"' + off + '>' + esc(b.d.notes || '') + '</textarea></label></section>' +
      '<section class="card pd-form"><h2>Payment</h2>' + (may.outside ? '<div class="pd-tabs" role="group" aria-label="How it is paid">' + [['card', 'Card'], ['outside', 'Paid another way']].map(function (how) { return button(ctx, 'pd-how', how[1], { 'data-how': how[0], 'aria-pressed': b.how === how[0] ? 'true' : 'false', disabled: b.busy }, 'chip' + (b.how === how[0] ? ' on' : '')); }).join('') + '</div>' : '') +
      '<div aria-live="polite">' + priceHtml(ctx, b) + '</div>' + (may.times && (b.waive || (b.quote && b.quote.lateFeeCents)) ? '<label class="pd-tick"><input type="checkbox" id="pd-b-waive"' + (b.waive ? ' checked' : '') + off + '> Leave off the $50</label>' : '') + pay +
      (b.pick ? '' : '<div id="pd-error" tabindex="-1">' + (b.at ? '' : alertHtml(ctx, b.error)) + '</div>') +
      button(ctx, 'pd-pay', b.busy ? 'Working. Keep this page open' : b.how === 'outside' ? 'Book as paid' : 'Take ' + (b.quote ? ctx.money(b.quote.totalCents) : 'the payment'), { disabled: !can }, 'big primary') + '</section></div>';
  }

  function problem(ctx, text, at) {
    S.book.busy = false;
    S.book.error = text;
    S.book.at = at || '';
    ctx.render();
    if (S.book) S.book.clearCard = false;
    var node = el(at || 'pd-error');
    if (node && node.focus) node.focus();
  }

  function child(d, key) { return { first: String(d[key + 'First'] || '').trim(), last: String(d[key + 'Last'] || '').trim(), age: String(d[key + 'Age'] || '').trim() ? Number(d[key + 'Age']) : null }; }

  /** What is wrong with the form, as [words, box], or null. */
  function formProblem(b) {
    var d = b.d;
    function text(key) { return String(d[key] || '').trim(); }
    if (text('hostName').length < 2) return ['Enter the name of the person who is booking.', 'pd-b-hostName'];
    if (text('hostPhone').replace(/\D/g, '').length < 10) return ['Enter a phone number with the area code.', 'pd-b-hostPhone'];
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text('hostEmail'))) return ['Enter an email address.', 'pd-b-hostEmail'];
    var kids = b.second ? ['child', 'child2'] : ['child'];
    for (var i = 0; i < kids.length; i += 1) {
      if (!text(kids[i] + 'First')) return ['Enter the first name of the birthday child.', 'pd-b-' + kids[i] + 'First'];
      if (!text(kids[i] + 'Last')) return ['Enter the last name of the birthday child.', 'pd-b-' + kids[i] + 'Last'];
      if (!/^\d{1,2}$/.test(text(kids[i] + 'Age')) || Number(text(kids[i] + 'Age')) < 4 || Number(text(kids[i] + 'Age')) > 17) return ['The age must be from 4 to 17.', 'pd-b-' + kids[i] + 'Age'];
    }
    if (!/^\d{1,2}$/.test(text('children')) || Number(text('children')) < kids.length || Number(text('children')) > 25) return ['Enter how many children, up to 25.', 'pd-b-children'];
    if (b.how === 'outside' && text('outsideNote').length < 3) return ['Write how it was paid, like "Paid at the desk by check".', 'pd-b-outsideNote'];
    return null;
  }

  function readCard() {
    var number = typed('pd-pan').replace(/[ -]/g, '');
    var date = typed('pd-exp').match(/^(\d{1,2})\s*\/?\s*(\d{2}|\d{4})$/);
    var month = date ? ('0' + date[1]).slice(-2) : '';
    if (!/^\d{12,19}$/.test(number)) return { problem: ['Enter the card number.', 'pd-pan'] };
    if (!date || Number(month) < 1 || Number(month) > 12) return { problem: ['Enter the expiration date as MM/YY.', 'pd-exp'] };
    if (!/^\d{3,4}$/.test(typed('pd-cvv'))) return { problem: ['Enter the security code.', 'pd-cvv'] };
    if (!/^\d{5}(-\d{4})?$/.test(typed('pd-zip'))) return { problem: ['Enter the billing ZIP code.', 'pd-zip'] };
    return { card: { cardNumber: number, month: month, year: date[2].length === 2 ? '20' + date[2] : date[2], cardCode: typed('pd-cvv'), zip: typed('pd-zip') } };
  }

  /** The card for a token that works once. The keys are those of this location, never another one's. */
  function token(ctx, config, cardData) {
    return ctx.loadAccept(config.environment).then(function (Accept) {
      return new Promise(function (resolve, reject) {
        Accept.dispatchData({ authData: { clientKey: config.clientKey, apiLoginID: config.apiLoginId }, cardData: cardData }, function (out) {
          if (out && out.messages && out.messages.resultCode === 'Ok' && out.opaqueData) { resolve({ dataDescriptor: out.opaqueData.dataDescriptor, dataValue: out.opaqueData.dataValue }); return; }
          var first = out && out.messages && out.messages.message && out.messages.message[0];
          reject(new Error({ E_WC_05: 'That card number is not right.', E_WC_06: 'The expiration date is not right.', E_WC_07: 'The expiration date is not right.', E_WC_08: 'The card has expired.', E_WC_15: 'The security code is not right.' }[first ? first.code : ''] || 'The card could not be read. Check it and try again.'));
        });
      });
    });
  }

  function pay(ctx) {
    var b = S.book;
    if (!b || b.busy || b.pick || b.step !== 'form') return;
    var bad = formProblem(b);
    var outside = b.how === 'outside';
    var read = !bad && !outside ? readCard() : {};
    bad = bad || read.problem;
    if (bad) { problem(ctx, bad[0], bad[1]); return; }
    if (!outside && !b.quote) return;
    var config = !outside && S.cache['pay|' + b.loc].body;
    var d = b.d;
    var body = {
      slotId: b.slot.slotId, host: { name: d.hostName.trim(), email: d.hostEmail.trim(), phone: d.hostPhone.trim() }, child: child(d, 'child'), secondChild: b.second ? child(d, 'child2') : null,
      allergies: String(d.allergies || '').trim(), notes: String(d.notes || '').trim(), childrenExpected: Number(d.children),
    };
    if (outside) Object.assign(body, { pay: 'outside', outsideNote: d.outsideNote.trim() });
    else Object.assign(body, { pay: 'card', expectedTotalCents: b.quote.totalCents, waiveLateFee: b.waive });
    b.busy = true;
    b.error = '';
    ctx.render();
    (outside ? Promise.resolve(null) : token(ctx, config, read.card)).then(function (opaqueData) {
      if (opaqueData) body.opaqueData = opaqueData;
      // Saved before it is sent, so a lost answer can be looked up.
      if (!b.key) b.key = newKey();
      body.key = b.key;
      if (!outside) remember(b);
      return ctx.api('/v1/parties/bookings', { method: 'POST', body: body }).then(function (res) { answered(ctx, b, res); });
    }, function (err) { if (S.book === b) problem(ctx, err.message + ' Nothing was charged.'); });
  }

  function letGo(b) { b.key = ''; b.sent = false; b.refusal = null; remember(null); }

  function answered(ctx, b, res) {
    if (S.book !== b) return;
    var body = (res && res.body) || {};
    if (body.status === 'paid') { paid(ctx, b, body); return; }
    if (body.status === 'checking') { b.known = true; checking(ctx, b, CHECKING + (body.invoiceNumber ? ' Party number ' + body.invoiceNumber + '.' : '')); return; }
    if (body.status === 'declined') {
      letGo(b);
      b.clearCard = true;
      b.step = 'form';
      problem(ctx, said(res, 'The card was declined.') + (/nothing was charged/i.test(said(res, '')) ? '' : ' Nothing was charged.'), 'pd-pan');
      return;
    }
    if (b.how === 'outside' && silent(res)) { b.sent = true; problem(ctx, 'The connection dropped. Press the button again. It will not book twice.'); return; }
    // Being refused for another reason says nothing about a first try that had no answer.
    if (b.how === 'card' && (silent(res) || b.sent || codeOf(res) === 'key_in_use')) { b.sent = true; b.refusal = silent(res) ? null : res; lookUp(ctx, b); return; }
    refusedNow(ctx, b, res);
  }

  function refusedNow(ctx, b, res) {
    letGo(b);
    b.step = 'form';
    b.busy = false;
    var code = codeOf(res);
    if (code === 'slot_taken') {
      b.pick = true;
      b.error = said(res, 'Somebody just booked that time. Nothing was charged.');
      stale();
      ctx.render();
      return;
    }
    if (res && res.body && res.body.quote) b.quote = res.body.quote;
    else if (code === 'total_changed') price(ctx);
    problem(ctx, said(res, 'That did not go through. Nothing was charged.'));
  }

  /** The answer never came. Ask what happened before anybody presses the button again. */
  function lookUp(ctx, b, again) {
    return ctx.api('/v1/parties/orders/' + encodeURIComponent(b.key)).then(function (res) {
      if (S.book !== b) return;
      if (res && res.body && res.body.status) { answered(ctx, b, res); return; }
      if (!res || res.status !== 404) { checking(ctx, b, silent(res) ? UNREACHED : said(res, UNREACHED)); return; }
      // The first request may still be on its way, so one "no such payment" is asked twice.
      if (!again) { root.setTimeout(function () { if (S.book === b) lookUp(ctx, b, true); }, 3000); return; }
      b.looking = false;
      if (b.refusal) { refusedNow(ctx, b, b.refusal); return; }
      b.step = 'form';
      problem(ctx, b.back ? 'That payment did not arrive. Nothing was charged. Fill in the form again to book this time.' : 'The connection dropped before there was an answer. Nothing was charged so far. Press the button again. The card is not charged twice.');
      if (!b.quote) price(ctx);
    });
  }

  function checking(ctx, b, message) {
    b.step = 'checking';
    b.busy = false;
    b.looking = false;
    b.message = message;
    ctx.render();
    if ((b.polls += 1) <= 12) root.setTimeout(function () { if (S.book === b && b.step === 'checking') lookUp(ctx, b, true); }, 5000);
  }

  function paid(ctx, b, body) {
    var sure = body.confirmation || {};
    remember(null);
    stale();
    S.book = null;
    if (body.bookingId && !sure.needsCall) {
      S.view = 'party';
      S.id = body.bookingId;
      forget('party|' + S.id);
      S.note = { tone: 'ok', text: 'The party is booked' + (b.how === 'outside' ? ' and marked as paid.' : ' and paid.' + (sure.invoiceNumber ? ' Party number ' + sure.invoiceNumber + '.' : '')) + ' Copy the two links for the family.' };
    } else {
      S.view = 'board';
      S.note = sure.needsCall ? { tone: 'bad', text: 'The payment went through, but this time is no longer free. It is under Needs a look. Give it another time.' } : { tone: 'ok', text: 'The party is booked and paid.' };
    }
    ctx.render();
    if (root.scrollTo) root.scrollTo(0, 0);
  }

  /** Back on a page that sent a payment before it was loaded again. */
  function resume(ctx) {
    var saved = pending();
    if (!saved || !saved.key || !saved.slot) return false;
    S.loc = saved.locationId;
    S.month = monthOf(saved.slot.date);
    S.view = 'book';
    S.book = { loc: saved.locationId, slot: saved.slot, d: { children: '20' }, second: false, waive: false, how: 'card', quote: null, noPrice: '', key: saved.key, sent: true, back: true, step: 'checking', looking: true, busy: true, error: '', message: 'Asking what happened to the payment. Do not charge again.', polls: 0 };
    lookUp(ctx, S.book);
    return true;
  }

  /* ---- Sheets ---- */

  function openSheet(ctx, kind, data) { S.note = null; S.sheet = Object.assign({ kind: kind, f: {}, busy: false, error: '' }, data || {}); ctx.render(); }
  function slotOnBoard(ctx, id) { var row = monthBoard(ctx); return ((row.body && row.body.times) || []).filter(function (time) { return time.slotId === id; })[0]; }
  function wentWrong(res) { return silent(res) ? 'The connection dropped. Close this and look at the board to see if it was saved.' : said(res, 'That was not saved.'); }

  /** One press sends one request. On success the board and the party are read again. */
  function save(ctx, path, options, done) {
    var sheet = S.sheet;
    if (!sheet || sheet.busy) return;
    sheet.busy = true;
    sheet.error = '';
    ctx.render();
    var mineNow = S;
    ctx.api(path, options).then(function (res) {
      if (S !== mineNow) return;
      sheet.busy = false;
      stale();
      if (res && res.ok) {
        if (S.sheet === sheet) S.sheet = null;
        done(res.body || {}, sheet);
      } else if (codeOf(res) === 'changed') {
        if (S.sheet === sheet) S.sheet = null;
        forget('party|' + S.id);
        S.note = { tone: 'bad', text: 'Somebody else just changed this party. Nothing was saved. This is how it is now.' };
      } else sheet.error = wentWrong(res);
      ctx.render();
    });
  }
  function keepParty(body) { if (body && body.id) S.cache['party|' + body.id] = { at: Date.now(), busy: false, state: 'ready', body: body, message: '' }; }
  function flash(text, tone) { S.note = { tone: tone || 'ok', text: text }; }
  function current() { var row = S.cache['party|' + S.id]; return row && row.body; }

  function choice(ctx, sheet, label) {
    return '<fieldset class="pd-choice"><legend>' + ctx.esc(label) + '</legend>' + [['open', 'Open the old time for others'], ['closed', 'Keep it closed']].map(function (row) {
      return '<label class="pd-tick"><input type="radio" name="pd-old" id="pd-s-old-' + row[0] + '" value="' + row[0] + '"' + (sheet.f.old === row[0] ? ' checked' : '') + '> ' + row[1] + '</label>';
    }).join('') + '</fieldset>';
  }

  function sheetBody(ctx, s) {
    var esc = ctx.esc;
    var f = s.f;
    var close = button(ctx, 'pd-close', s.kind === 'canceled' || s.kind === 'qr' ? 'Close' : 'Not now', { disabled: s.busy }, 'ghost');
    function acts(html) { return alertHtml(ctx, s.error) + '<div class="pipe-actions">' + html + close + '</div>'; }
    function field(key, label, more) { return input(ctx, 'pd-s-' + key, label, f[key], more || 'autocomplete="off" maxlength="60"'); }
    var may = (monthBoard(ctx).body || {}).may || {};
    if (s.kind === 'time') {
      var t = s.slot;
      var head = ['Party time', '<p class="lede">' + esc(when(t)) + '<br>' + esc(name(ctx, S.loc)) + '</p>'];
      if (t.state === 'checking') return [head[0], head[1] + '<p>A payment for this time is being checked. Do not book it. It is kept until there is an answer.</p>' + acts('')];
      if (t.state === 'closed') return [head[0], head[1] + '<p>This time is closed.' + (t.reason === 'gymdesk' ? ' GymDesk has it.' : '') + '</p>' + (t.note ? '<p class="meta">' + esc(t.note) + '</p>' : '') +
        (may.times && t.reason === 'gymdesk' ? '<p>Look in GymDesk first. If nothing is there, you can open it, or keep it closed so that another time close to it can be opened.</p>' : '') +
        acts(may.times ? button(ctx, 'pd-time-open', s.busy ? 'Saving' : 'Open it again', { disabled: s.busy }, 'big primary') + (t.reason === 'gymdesk' ? button(ctx, 'pd-time-close', 'Nothing is there', { disabled: s.busy }) : '') : '')];
      return [head[0], head[1] + (may.book ? button(ctx, 'pd-book', 'Book this time', { disabled: s.busy }, 'big primary') : '') + (may.times ? '<div class="pd-close">' + field('note', 'Why is it closed? (optional)', 'maxlength="200" autocomplete="off"') + button(ctx, 'pd-time-close', s.busy ? 'Closing' : 'Close this time', { disabled: s.busy }) + '</div>' : '') + acts('')];
    }
    if (s.kind === 'add') {
      var weekly = f.how === 'week';
      var end = endOf(f.time);
      var html = '<div class="pd-tabs" role="group" aria-label="How often">' + [['once', 'One time'], ['week', 'Every week']].map(function (row) { return button(ctx, 'pd-add-how', row[1], { 'data-how': row[0], 'aria-pressed': f.how === row[0] ? 'true' : 'false', disabled: s.busy }, 'chip' + (f.how === row[0] ? ' on' : '')); }).join('') + '</div>' +
        (weekly ? '<label for="pd-s-weekday">Day<select id="pd-s-weekday">' + DAYS.map(function (day, i) { return '<option value="' + i + '"' + (Number(f.weekday) === i ? ' selected' : '') + '>' + day + '</option>'; }).join('') + '</select></label>' : field('date', 'Date', 'type="date" min="' + today() + '"')) +
        field('time', 'Start', 'type="time" step="900"') + '<p class="meta" id="pd-end">' + esc(end ? 'Ends at ' + clock(end) + '. A party is 1 hour 45 minutes.' : 'A party is 1 hour 45 minutes.') + '</p>' +
        (weekly ? '<div class="pd-two">' + field('from', 'From', 'type="date" min="' + today() + '"') + field('to', 'To', 'type="date" min="' + today() + '" max="' + addDays(today(), 400) + '"') + '</div>' : '');
      if (weekly && s.preview) {
        var skipped = s.preview.skipped || [];
        var near = s.preview.nextToClosed || [];
        var crossed = skipped.filter(function (row) { return row.why === 'overlaps'; });
        html += '<div class="note" role="status">This adds ' + plural(s.preview.added, 'time') + '.' + (skipped.length ? ' ' + skipped.length + (skipped.length === 1 ? ' is' : ' are') + ' skipped because ' + (skipped.length === 1 ? 'it is' : 'they are') + ' closed or already there' + (crossed.length ? ', or overlap another time' : '') + '.' : '') + '</div>' +
          (skipped.length ? '<p class="meta">Skipped: ' + esc(skipped.slice(0, 12).map(function (row) { return dayText(row.date, { month: 'short', day: 'numeric' }); }).join(', ') + (skipped.length > 12 ? ', and ' + (skipped.length - 12) + ' more' : '')) + '</p>' : '') +
          (near.length ? '<p class="meta">Look first: on ' + esc(near.slice(0, 12).map(function (day) { return dayText(day, { month: 'short', day: 'numeric' }); }).join(', ') + (near.length > 12 ? ', and ' + (near.length - 12) + ' more' : '')) + ', this time overlaps one that is closed. If nobody can have a party then, close the new time after you add it.</p>' : '');
      }
      return ['Add times', html + acts(!weekly ? button(ctx, 'pd-add-once', s.busy ? 'Adding' : 'Add this time', { disabled: s.busy }, 'big primary')
        : !s.preview ? button(ctx, 'pd-add-look', s.busy ? 'Looking' : 'See what it adds', { disabled: s.busy }, 'big primary') : button(ctx, 'pd-add-week', s.busy ? 'Adding' : 'Add ' + plural(s.preview.added, 'time'), { disabled: s.busy || !s.preview.added }, 'big primary'))];
    }
    if (s.kind === 'edit') {
      return ['Edit details', field('hostName', 'Booked by', 'autocomplete="off" maxlength="80"') + field('hostPhone', 'Phone', 'type="tel" autocomplete="off" maxlength="30"') + field('hostEmail', 'Email', 'type="email" autocomplete="off" maxlength="120"') +
        '<h3>Birthday child</h3><div class="pd-three">' + field('childFirst', 'First name') + field('childLast', 'Last name') + field('childAge', 'Age', 'inputmode="numeric" autocomplete="off" maxlength="2"') + '</div><h3>Second birthday child</h3><p class="meta">Leave empty when there is only one.</p><div class="pd-three">' +
        field('child2First', 'First name') + field('child2Last', 'Last name') + field('child2Age', 'Age', 'inputmode="numeric" autocomplete="off" maxlength="2"') + '</div>' + field('children', 'How many children', 'inputmode="numeric" autocomplete="off" maxlength="2"') +
        '<label for="pd-s-allergies">Allergies<textarea id="pd-s-allergies" rows="2" maxlength="500">' + esc(f.allergies) + '</textarea></label><label for="pd-s-notes">Notes<textarea id="pd-s-notes" rows="2" maxlength="1000">' + esc(f.notes) + '</textarea></label>' +
        acts(button(ctx, 'pd-edit-save', s.busy ? 'Saving' : 'Save', { disabled: s.busy }, 'big primary'))];
    }
    if (s.kind === 'guest') {
      if (s.remove) return ['Take off the list', '<p>Take ' + esc(f.first) + ' off the guest list?</p>' + (s.answeredWith.length ? '<p>The same answer on the guest page also has ' + esc(s.answeredWith.join(', ')) + '. If the family that booked does not know them, take off the whole answer.' + (s.gymdesk ? ' A child who was on the list from GymDesk stays on it, the way GymDesk had it.' : '') + '</p>' : '') +
        acts(button(ctx, 'pd-guest-gone', s.busy ? 'Saving' : 'Take off ' + (s.answeredWith.length ? 'only ' + f.first : 'the list'), { disabled: s.busy }, 'big danger') + (s.answeredWith.length ? button(ctx, 'pd-guest-all', 'Take off the whole answer, ' + plural(s.answeredWith.length + 1, 'child', 'children'), { disabled: s.busy }, 'big danger') : ''))];
      return [s.id ? 'Change this guest' : 'Add a guest', '<div class="pd-three">' + field('first', 'First name') + field('last', 'Last name') + field('age', 'Age', 'inputmode="numeric" autocomplete="off" maxlength="2"') + '</div><p class="meta">A child under 4 does not count toward the 25.</p>' +
        field('parentName', 'Parent', 'autocomplete="off" maxlength="80"') + field('parentPhone', 'Phone (optional)', 'type="tel" autocomplete="off" maxlength="30"') + field('parentEmail', 'Email (optional)', 'type="email" autocomplete="off" maxlength="120"') + (s.wrote ? '<p class="meta">The family wrote: ' + esc(s.wrote) + '</p>' : '') +
        field('deskNote', 'Allergies or a note from the desk', 'autocomplete="off" maxlength="1200"') +
        (s.noteFor ? '<fieldset class="pd-choice"><legend>Who is this note about? It was written for ' + esc(s.noteFor) + '.</legend>' + [['before', s.noteFor], ['child', 'The child on this line']].map(function (row) { return '<label class="pd-tick"><input type="radio" name="pd-about" id="pd-s-about-' + row[0] + '" value="' + row[0] + '"' + (f.about === row[0] ? ' checked' : '') + '> ' + esc(row[1]) + '</label>'; }).join('') + '</fieldset>' : '') + '<p class="meta">Only staff read this. The family cannot see it or clear it.</p>' +
        acts(button(ctx, 'pd-guest-save', s.busy ? 'Saving' : 'Save', { disabled: s.busy }, 'big primary') + (s.id ? button(ctx, 'pd-guest-off', 'Take off the list', { disabled: s.busy }) : ''))];
    }
    if (s.kind === 'qr') {
      if (!s.picture) return ['QR code for guests', '<p role="alert">The QR code could not be made here. Copy the guest link instead.</p>' + acts('')];
      return ['QR code for guests', '<p class="meta">The family can post or print it. Guests scan it to say who is coming.</p><img class="pd-qr" src="' + esc(s.picture) + '" alt="' + esc('QR code for ' + s.title + '. It opens ' + s.link) + '">' +
        '<p class="meta">The picture is large enough to print. On a phone or iPad you can also press and hold it to save it.</p>' + acts(button(ctx, 'pd-qr-save', 'Save', null, 'big primary'))];
    }
    if (s.kind === 'move' || s.kind === 'give') {
      return [s.kind === 'move' ? 'Move the party' : 'Give the party a time', '<p class="lede">' + esc(s.about) + '</p>' + openTimes(ctx, 'pd-s-slot', f.slot) + (s.kind === 'move' ? choice(ctx, s, 'What happens to ' + dayText(s.was.date, { month: 'short', day: 'numeric' }) + ', ' + clock(s.was.time) + '?') + '<p class="meta">The links, the payment, and the guests stay. The CRM tells nobody, so tell the family yourself.</p>' : '') +
        acts(button(ctx, s.kind === 'move' ? 'pd-move-save' : 'pd-give-save', s.busy ? 'Saving' : s.kind === 'move' ? 'Move the party' : 'Book this time', { disabled: s.busy }, 'big primary'))];
    }
    if (s.kind === 'cancel') {
      // Money may have gone back in Transactions since this party was opened, so the newest answer is shown.
      var preview = (current() || {}).cancelPreview || s.preview;
      return ['Cancel the party', '<p class="lede">' + esc(s.about) + '</p>' + (preview ? '<p class="note">' + esc(preview.text) + '</p>' : '') + field('reason', 'Why is it canceled?', 'autocomplete="off" maxlength="200"') + choice(ctx, s, 'What happens to the time?') + '<p class="meta">' + (preview && preview.refundCents ? 'This does not give any money back yet. ' : '') + 'The CRM tells nobody, so tell the family yourself.</p>' +
        acts(button(ctx, 'pd-cancel-save', s.busy ? 'Canceling' : 'Cancel this party', { disabled: s.busy }, 'big danger'))];
    }
    if (s.kind === 'canceled') {
      return ['The party is canceled', '<p role="status">' + esc(s.text) + '</p>' + (s.paymentRef && s.cents ? s.canRefund ? '' : '<p>' + esc(s.refundNote || 'Ask an owner or manager to refund ' + ctx.money(s.cents) + '.') + '</p>' : '') +
        acts(s.paymentRef && s.cents && s.canRefund ? button(ctx, 'pd-refund', 'Refund ' + ctx.money(s.cents) + ' now', { 'data-ref': s.paymentRef, 'data-cents': s.cents, disabled: s.busy }, 'big primary') : '')];
    }
    if (s.kind === 'switch') {
      return [s.on ? 'Turn on booking' : 'Turn off booking', '<p>' + (s.on ? 'Families can book and pay for ' + esc(name(ctx, S.loc)) + ' parties on the website. Turn on?' : 'Families can no longer book on the website. Parties already booked stay booked. Guest links keep working.') + '</p>' +
        acts(button(ctx, 'pd-switch-save', s.busy ? 'Saving' : s.on ? 'Turn on' : 'Turn off', { disabled: s.busy }, 'big primary'))];
    }
    return ['', ''];
  }

  /** Drawn after the page, like the refund window. */
  function dialog(ctx) {
    if (!S.sheet || !signedIn(ctx) || !ctx.shown) return '';
    var body = sheetBody(ctx, S.sheet);
    return '<div class="sheet pd-sheet"><button type="button" class="sheet-back" data-act="pd-close" aria-label="Close"' + (S.sheet.busy ? ' disabled' : '') + '></button><div class="panel" role="dialog" aria-modal="true" aria-label="' + ctx.esc(body[0]) + '"><h2>' + ctx.esc(body[0]) + '</h2>' + body[1] + '</div></div>';
  }

  /* ---- The page ---- */

  /** On the Go Ninja side the location at the top decides, so times are never added at another one than it says.
   *  Returns the locations to choose from here: both, or only that one. */
  function follow(ctx, ids) {
    var top = ids.indexOf(ctx.place) >= 0 ? ctx.place : '';
    var pressed = S.top !== undefined && S.top !== top;
    S.top = top;
    if (!top) return ids;
    // Another location was pressed while a party of the old one was open.
    if (pressed && S.view === 'party' && (current() || {}).locationId !== top) { S.view = 'board'; S.id = ''; S.sheet = null; S.note = null; }
    // A booking keeps its own location: what was typed, the price and the bank account belong to it.
    if (S.view !== 'board') return ids;
    if (S.loc !== top) { S.loc = top; S.waiver = null; if (S.sheet && !S.sheet.busy) S.sheet = null; if (pressed) S.note = null; }
    return [top];
  }

  function page(ctx) {
    if (!signedIn(ctx)) return '<h1>Parties</h1><div class="card"><p>Sign in to see the parties.</p></div>';
    var ids = mine(ctx);
    if (!ids) return '<h1>Parties</h1><p class="quiet" role="status">Loading.</p>';
    if (!ids.length) return '<h1>Parties</h1><div class="card"><p>Your login has no Go Ninja location.</p></div>';
    if (!S.started) {
      S.started = true;
      if (!resume(ctx)) S.month = monthOf(today());
    }
    if (ids.indexOf(S.loc) < 0) S.loc = ids.indexOf(ctx.schoolId()) >= 0 ? ctx.schoolId() : ids[0];
    // A LVLUP school is chosen at the top: the calendar opens on the Go Ninja location in the same town.
    // Only when that school changes, so a location tapped here stays, and never under an open party or booking.
    var near = ids.indexOf(ctx.near) >= 0 ? ctx.near : '';
    if (near !== (S.near || '')) {
      S.near = near;
      if (near && S.view === 'board' && S.loc !== near) { S.loc = near; S.waiver = null; if (S.sheet && !S.sheet.busy) S.sheet = null; }
    }
    ids = follow(ctx, ids);
    return '<div class="pd">' + (S.view === 'book' && S.book ? bookHtml(ctx) : S.view === 'party' && S.id ? partyHtml(ctx) : boardHtml(ctx, ids)) + '</div>';
  }

  /** Opened from Today, More, or a link. A payment with no answer is not walked away from. */
  function open() { if (!(S.book && (S.book.busy || S.book.step === 'checking'))) { S.view = 'board'; S.book = null; } S.sheet = null; S.note = null; }

  function go(ctx, view, id) { S.view = view; S.id = id || ''; S.tab = 'party'; S.note = null; S.sheet = null; S.book = null; ctx.render(); if (root.scrollTo) root.scrollTo(0, 0); }

  function copy(ctx, id) {
    var node = el(id);
    if (!node) return;
    function byHand() { node.focus(); if (node.select) node.select(); ctx.toast('bad', 'Copying did not work here. The link is selected, so copy it yourself.'); }
    if (!root.navigator || !root.navigator.clipboard || !root.navigator.clipboard.writeText) { byHand(); return; }
    root.navigator.clipboard.writeText(node.value).then(function () { ctx.toast('ok', COPIED); }, byHand);
  }

  function refund(ctx, ref, cents) {
    var p = current();
    if (S.busy || !p || !p.payment || !root.CrmTransactions) return;
    S.busy = true;
    ctx.render();
    var mineNow = S;
    var about = { paymentRef: ref, invoiceNumber: p.payment.invoiceNumber, locationId: p.locationId, amountCents: cents, reason: 'Party canceled' };
    // More may have gone back since this page was read. Then the refund window does not open.
    if (p.cancelPreview && typeof p.cancelPreview.wentBackCents === 'number') about.wentBackCents = p.cancelPreview.wentBackCents;
    root.CrmTransactions.openRefund(ctx, about).then(function (problem) {
      if (S !== mineNow) return;
      S.busy = false;
      if (problem) { S.note = { tone: 'bad', text: problem }; stale(); } // what is owed is read again
      S.sheet = null;
      ctx.render();
    });
  }

  function splitKids(f) {
    var two = child(f, 'child2');
    var one = child(f, 'child');
    return { one: one, two: two.first || two.last || two.age != null ? two : null };
  }

  function saveEdit(ctx) {
    var s = S.sheet;
    var p = current();
    if (!p || s.busy) return;
    var f = s.f;
    var body = { version: p.version };
    function changed(key, value, was) { if (String(value == null ? '' : value).trim() !== String(was == null ? '' : was)) body[key] = typeof value === 'string' ? value.trim() : value; }
    changed('hostName', f.hostName, p.hostName);
    changed('hostPhone', f.hostPhone, p.hostPhone);
    changed('hostEmail', f.hostEmail, p.hostEmail);
    changed('allergies', f.allergies, p.allergies);
    changed('notes', f.notes, p.notes);
    if (String(f.children).trim() !== String(p.childrenExpected == null ? '' : p.childrenExpected)) {
      if (!/^\d{1,2}$/.test(String(f.children).trim()) || Number(f.children) < 1 || Number(f.children) > 25) { s.error = 'Enter how many children, up to 25.'; ctx.render(); return; }
      body.childrenExpected = Number(f.children);
    }
    var kids = splitKids(f);
    var was = splitKids(kidFields(p));
    if (JSON.stringify(kids.one) !== JSON.stringify(was.one)) body.child = kids.one;
    if (JSON.stringify(kids.two) !== JSON.stringify(was.two)) body.secondChild = kids.two;
    if (Object.keys(body).length === 1) { S.sheet = null; ctx.render(); return; }
    save(ctx, '/v1/parties/bookings/' + p.id, { method: 'PATCH', body: body }, function (next) { keepParty(next); flash('Saved.'); });
  }
  function kidFields(p) {
    var one = p.child || {};
    var two = p.secondChild || {};
    return { childFirst: one.first || '', childLast: one.last || '', childAge: one.age == null ? '' : String(one.age), child2First: two.first || '', child2Last: two.last || '', child2Age: two.age == null ? '' : String(two.age) };
  }

  function saveGuest(ctx, remove, whole) {
    var s = S.sheet;
    var p = current();
    if (!p || s.busy) return;
    var f = s.f;
    var body = whole ? { remove: true, wholeAnswer: true } : { remove: true };
    if (!remove) {
      if (!String(f.first || '').trim() || !String(f.last || '').trim()) { s.error = 'Enter the first and last name.'; ctx.render(); return; }
      // A guest from GymDesk may have no age.
      var none = s.id && s.noAge && !String(f.age || '').trim();
      if (!none && (!/^\d{1,2}$/.test(String(f.age || '').trim()) || Number(f.age) > 17)) { s.error = 'Enter the age, from 0 to 17.'; ctx.render(); return; }
      if (!String(f.parentName || '').trim()) { s.error = 'Enter the name of a parent.'; ctx.render(); return; }
      body = { first: f.first.trim(), last: String(f.last || '').trim(), age: none ? null : Number(f.age), parentName: String(f.parentName || '').trim(), parentEmail: String(f.parentEmail || '').trim() || null, parentPhone: String(f.parentPhone || '').trim() || null, deskNote: String(f.deskNote || '').trim() };
      if (s.noteFor) body.deskNoteAbout = f.about;
    }
    save(ctx, '/v1/parties/bookings/' + p.id + '/guests' + (s.id ? '/' + encodeURIComponent(s.id) : ''), { method: s.id ? 'PATCH' : 'POST', body: body }, function () { flash(remove ? 'Taken off the list.' : s.id ? 'Saved.' : 'Added to the list.'); });
  }

  function handle(act, node, ctx) {
    // The refund window closed. What is still to give back may be different now.
    if (act === 'tx-refund-close') { stale(); return false; }
    if (act.indexOf('pd-') !== 0 && act.indexOf('pcl-') !== 0) return false;
    if (!signedIn(ctx)) return true;
    var at = function (key) { return node.getAttribute(key) || ''; };
    var s = S.sheet;
    var p = current();
    if (act === 'pd-retry') { Object.keys(S.cache).forEach(function (key) { if (S.cache[key].state === 'error' || S.cache[key].state === 'old') forget(key); }); ctx.render(); return true; }
    if (act === 'pd-loc') { S.loc = at('data-id'); S.waiver = null; S.note = null; ctx.render(); return true; }
    if (act === 'pd-month') { var n = Number(at('data-n')); S.month = n ? shift(S.month, n) : monthOf(today()); S.note = null; ctx.render(); return true; }
    if (act === 'pd-called') { called(ctx, at('data-id')); return true; }
    if (act === 'pd-panel') { S.panel = !S.panel; ctx.render(); return true; }
    if (act === 'pd-resume') { resume(ctx); ctx.render(); return true; }
    if (act === 'pd-board') { go(ctx, 'board'); return true; }
    if (act === 'pd-party') { go(ctx, 'party', at('data-id')); return true; }
    if (act === 'pd-tab') { S.tab = at('data-tab') === 'checklist' ? 'checklist' : 'party'; ctx.render(); return true; }
    if (act.indexOf('pcl-') === 0) { checkAct(act, node, ctx); return true; }
    if (act === 'pd-copy') { copy(ctx, at('data-from')); return true; }
    if (act === 'pd-qr') { openQr(ctx); return true; }
    if (act === 'pd-qr-save') { if (s && s.kind === 'qr' && s.picture) saveQr(ctx, s); return true; }
    if (act === 'pd-close') { if (s && !s.busy) { S.sheet = null; ctx.render(); } return true; }

    if (act === 'pd-time') { var slot = slotOnBoard(ctx, at('data-id')); if (slot) openSheet(ctx, 'time', { slot: slot }); return true; }
    if (act === 'pd-book' && s) { startBook(ctx, s.slot); ctx.render(); if (root.scrollTo) root.scrollTo(0, 0); return true; }
    if (act === 'pd-time-close' && s) { save(ctx, '/v1/parties/times/' + s.slot.slotId + '/close', { method: 'POST', body: { note: String(s.f.note || '').trim() } }, function () { flash('Closed: ' + when(s.slot) + '.'); }); return true; }
    if (act === 'pd-time-open' && s) { save(ctx, '/v1/parties/times/' + s.slot.slotId + '/open', { method: 'POST', body: {} }, function () { flash('Open again: ' + when(s.slot) + '.'); }); return true; }

    if (act === 'pd-add') { openSheet(ctx, 'add', { preview: null, f: { how: 'once', weekday: '6', date: '', time: '', from: today(), to: '' } }); return true; }
    if (act === 'pd-add-how' && s) { s.f.how = at('data-how'); s.preview = null; s.error = ''; ctx.render(); return true; }
    if ((act === 'pd-add-once' || act === 'pd-add-look' || act === 'pd-add-week') && s) {
      var f = s.f;
      var once = act === 'pd-add-once';
      if (!endOf(f.time) || (once ? !f.date : !f.from || !f.to || f.to < f.from)) { s.error = once ? 'Choose a date and a start time.' : 'Choose a start time, and a first and last date.'; ctx.render(); return true; }
      if (once) save(ctx, '/v1/parties/times', { method: 'POST', body: { locationId: S.loc, date: f.date, time: f.time } }, function () { S.month = monthOf(f.date); flash('Added: ' + when({ date: f.date, time: f.time, end: endOf(f.time) }) + '.'); });
      else {
        var look = act === 'pd-add-look';
        save(ctx, '/v1/parties/times/weekly', { method: 'POST', body: { locationId: S.loc, weekday: Number(f.weekday), time: f.time, from: f.from, to: f.to, preview: look } }, function (body, sheet) {
          if (look) { sheet.preview = body; S.sheet = sheet; } else flash(plural(body.added, 'time') + ' added.');
        });
      }
      return true;
    }

    if (act === 'pd-switch') { openSheet(ctx, 'switch', { on: at('data-on') === '1' }); return true; }
    if (act === 'pd-switch-save' && s) { save(ctx, '/v1/parties/settings/' + S.loc, { method: 'PUT', body: { bookingOn: s.on } }, function () { flash(s.on ? 'Booking on the website is on.' : 'Booking on the website is off.'); }); return true; }
    if (act === 'pd-waiver') {
      var loc = S.loc;
      var draft = S.waiver && S.waiver.loc === loc ? S.waiver : null;
      if (!draft || draft.busy) { if (!draft) ctx.toast('ok', 'Nothing changed.'); return true; }
      draft.busy = true;
      draft.error = '';
      ctx.render();
      var waiverOf = S;
      ctx.api('/v1/parties/settings/' + loc, { method: 'PUT', body: { waiverText: draft.text.trim() ? draft.text : '' } }).then(function (res) {
        if (S !== waiverOf) return;
        draft.busy = false;
        stale();
        if (res && res.ok) { if (S.waiver === draft) S.waiver = null; ctx.toast('ok', draft.text.trim() ? 'The waiver is saved.' : 'The waiver is empty. Families sign at the desk.'); } else draft.error = silent(res) ? 'The connection dropped. Press Save again.' : said(res, 'That was not saved.');
        ctx.render();
      });
      return true;
    }

    var b = S.book;
    if (act === 'pd-how' && b) { b.how = at('data-how'); b.error = ''; ctx.render(); return true; }
    if (act === 'pd-price' && b) { price(ctx); ctx.render(); return true; }
    if (act === 'pd-pay') { pay(ctx); return true; }
    if (act === 'pd-look' && b && !b.busy) { b.busy = true; b.polls = 0; ctx.render(); lookUp(ctx, b, true); return true; }
    if (act === 'pd-leave' && b && !b.busy) {
      // The CRM knows a payment it is checking, so the board shows it. One it never answered for stays in this tab.
      if (b.step === 'form' || b.known) remember(null);
      stale();
      go(ctx, 'board');
      return true;
    }

    if (act === 'pd-give') {
      var need = ((monthBoard(ctx).body || {}).attention || {}).paidWithoutTime || [];
      var order = need.filter(function (row) { return row.orderId === at('data-id'); })[0];
      if (order) openSheet(ctx, 'give', { id: order.orderId, about: order.childName + ', booked by ' + order.hostName });
      return true;
    }
    if (act === 'pd-give-save' && s) {
      if (!s.f.slot) { s.error = 'Choose a time.'; ctx.render(); return true; }
      save(ctx, '/v1/parties/orders/' + encodeURIComponent(s.id) + '/time', { method: 'POST', body: { slotId: s.f.slot } }, function (body) { keepParty(body); if (body.id) { S.view = 'party'; S.id = body.id; } flash('The party has its time now. Tell the family.'); });
      return true;
    }
    if (act === 'pd-refund') { refund(ctx, at('data-ref'), Number(at('data-cents'))); return true; }
    if (!p) { if (s) { s.error = 'The party did not load. Close this and open it again.'; ctx.render(); } return true; }
    if (act === 'pd-right') {
      if (S.busy) return true;
      S.busy = true;
      ctx.render();
      var rightOf = S;
      ctx.api('/v1/parties/bookings/' + p.id, { method: 'PATCH', body: { version: p.version, clearNeedsCheck: true } }).then(function (res) {
        if (S !== rightOf) return;
        S.busy = false;
        stale();
        if (res && res.ok) { keepParty(res.body); flash('Saved. This party is right.'); } else S.note = { tone: 'bad', text: codeOf(res) === 'changed' ? 'Somebody else just changed this party. Look at it again.' : wentWrong(res) };
        ctx.render();
      });
      return true;
    }
    if (act === 'pd-edit') { openSheet(ctx, 'edit', { f: Object.assign({ hostName: p.hostName || '', hostPhone: p.hostPhone || '', hostEmail: p.hostEmail || '', allergies: p.allergies || '', notes: p.notes || '', children: p.childrenExpected == null ? '' : String(p.childrenExpected) }, kidFields(p)) }); return true; }
    if (act === 'pd-edit-save' && s) { saveEdit(ctx); return true; }
    if (act === 'pd-guest') {
      var guest = (p.guests || []).filter(function (row) { return row.id === at('data-id'); })[0];
      openSheet(ctx, 'guest', { id: guest ? guest.id : '', noAge: !!guest && !String(guest.age == null ? '' : guest.age), wrote: guest ? guest.allergyNote || '' : '', answeredWith: (guest && guest.answeredWith) || [], gymdesk: p.paid === 'gymdesk', noteFor: guest && guest.deskNoteForAnother ? guest.deskNoteFor : '', f: guest ? { first: guest.first || '', last: guest.last || '', age: guest.age == null ? '' : String(guest.age), parentName: guest.parentName || '', parentPhone: guest.parentPhone || '', parentEmail: guest.parentEmail || '', deskNote: guest.deskNote || '', about: 'before' } : {} });
      return true;
    }
    if (act === 'pd-guest-save' && s) { saveGuest(ctx, false); return true; }
    if (act === 'pd-guest-off' && s) { s.remove = true; ctx.render(); return true; }
    if (act === 'pd-guest-gone' && s) { saveGuest(ctx, true); return true; }
    if (act === 'pd-guest-all' && s) { saveGuest(ctx, true, true); return true; }
    if (act === 'pd-move') { forget('open|' + S.loc); S.loc = p.locationId; openSheet(ctx, 'move', { about: p.child.first + ', now ' + when(p), was: p }); return true; }
    if (act === 'pd-move-save' && s) {
      if (!s.f.slot || !s.f.old) { s.error = !s.f.slot ? 'Choose the new time.' : 'Choose what happens to the old time.'; ctx.render(); return true; }
      save(ctx, '/v1/parties/bookings/' + p.id + '/move', { method: 'POST', body: { version: p.version, slotId: s.f.slot, oldTime: s.f.old } }, function (body) { keepParty(body); flash('Moved to ' + when(body) + '. ' + (body.oldTimeNote ? body.oldTimeNote + ' ' : '') + 'Tell the family.'); });
      return true;
    }
    if (act === 'pd-cancel') { S.cache['party|' + p.id].at = 0; openSheet(ctx, 'cancel', { about: p.child.first + ', ' + when(p), preview: p.cancelPreview }); return true; }
    if (act === 'pd-cancel-save' && s) {
      if (String(s.f.reason || '').trim().length < 3 || !s.f.old) { s.error = !s.f.old && String(s.f.reason || '').trim().length >= 3 ? 'Choose what happens to the time.' : 'Write why it is canceled.'; ctx.render(); return true; }
      save(ctx, '/v1/parties/bookings/' + p.id + '/cancel', { method: 'POST', body: { version: p.version, reason: s.f.reason.trim(), oldTime: s.f.old, feeCents: null } }, function (body) {
        keepParty(body.booking);
        S.sheet = { kind: 'canceled', f: {}, busy: false, error: '', text: body.text, cents: body.refundCents, paymentRef: body.paymentRef, canRefund: body.canRefund, refundNote: body.refundNote };
      });
      return true;
    }
    return true;
  }

  /** Keeps what is typed, so a redraw loses nothing. The card is never kept here. */
  function onInput(target, ctx) {
    var id = target.id || '';
    if (id.indexOf('pcl-') === 0) {
      var p = current();
      var kit = root.CrmPartyChecklist;
      if (!p || !kit) return true;
      if (id === 'pcl-last-party') {
        checkAct('pcl-last', { getAttribute: function () { return target.checked ? '1' : '0'; } }, ctx);
      } else if (id === 'pcl-incident-on') {
        var row = S.cache['check|' + p.id];
        if (row && row.body) { row.body.incident = Object.assign({}, row.body.incident || {}, { occurred: !!target.checked }); ctx.render(); }
      }
      return true;
    }
    if (id.indexOf('pd-') !== 0) return false;
    var b = S.book;
    var s = S.sheet;
    if (id === 'pd-w-text') { S.waiver = { loc: S.loc, text: target.value, busy: false, error: '' }; return true; }
    if (id.indexOf('pd-b-') === 0 && b) {
      var key = id.slice(5);
      if (key === 'second') { b.second = target.checked; ctx.render(); }
      else if (key === 'waive') { b.waive = target.checked; price(ctx); ctx.render(); }
      else if (key === 'slot') {
        var time = openTime(target.value);
        if (time) { b.slot = time; b.pick = false; b.error = ''; price(ctx); ctx.render(); }
      } else b.d[key] = target.value;
      return true;
    }
    if (id.indexOf('pd-s-about-') === 0 && s) { s.f.about = target.value; return true; }
    if (id.indexOf('pd-s-old-') === 0 && s) { s.f.old = target.value; return true; }
    if (id.indexOf('pd-s-') === 0 && s) {
      s.f[id.slice(5)] = target.value;
      if (s.kind !== 'add') return true;
      var end = el('pd-end');
      if (id === 'pd-s-time' && end) end.textContent = endOf(target.value) ? 'Ends at ' + clock(endOf(target.value)) + '. A party is 1 hour 45 minutes.' : 'A party is 1 hour 45 minutes.';
      // What was looked up belongs to the old answers.
      if (s.preview) { s.preview = null; ctx.render(); }
      return true;
    }
    return true;
  }

  function checkAct(act, node, ctx) {
    var p = current();
    var kit = root.CrmPartyChecklist;
    if (!p || !kit || S.busy) return;
    var n = node.getAttribute('data-n') || '';
    var path = '/v1/parties/bookings/' + encodeURIComponent(p.id) + '/checklist';
    var send = function (method, url, body, done) {
      S.busy = true;
      ctx.api(url, { method: method, body: body }).then(function (res) {
        S.busy = false;
        if (res && res.ok && res.body) { keepCheck(p.id, res.body); if (done) done(res.body); }
        else flash((res && res.body && res.body.error && res.body.error.message) || 'The checklist did not save.', 'bad');
        ctx.render();
      });
    };
    if (act === 'pcl-initial') {
      var extra = kit.fieldValue('pcl-extra-' + n);
      var note = kit.fieldValue('pcl-note-' + n);
      send('POST', path + '/steps/' + encodeURIComponent(n), { extra: extra || undefined, note: note || undefined });
      return;
    }
    if (act === 'pcl-undo') { send('POST', path + '/steps/' + encodeURIComponent(n) + '/undo', {}); return; }
    if (act === 'pcl-save-note') { send('PATCH', path + '/steps/' + encodeURIComponent(n), { note: kit.fieldValue('pcl-note-' + n) }); return; }
    if (act === 'pcl-skip-photo') { send('PATCH', path, { photoSkipped: true }); return; }
    if (act === 'pcl-complete') { send('POST', path + '/complete', {}, function () { flash('Checklist complete.'); }); return; }
    if (act === 'pcl-save-fields') {
      send('PATCH', path, { tip: kit.fieldValue('pcl-tip'), suppliesLow: kit.fieldValue('pcl-supplies'), incident: kit.incidentFromPage() });
      return;
    }
    if (act === 'pcl-last') { send('PATCH', path, { lastParty: node.getAttribute('data-on') === '1' }); }
  }

  /** A redraw replaces every box. The typed card stays in the boxes, in this page only. */
  function keep() {
    var active = document.activeElement;
    var focus = active && active.id && (active.id.indexOf('pd-') === 0 || active.id.indexOf('pcl-') === 0) ? active.id : '';
    var rows = CARD.map(function (id) { var node = el(id); return node && node.value ? [id, node.value] : null; }).filter(Boolean);
    if (!focus && !rows.length) return null;
    var from = null;
    try { from = focus ? [active.selectionStart, active.selectionEnd] : null; } catch (err) { /* this kind of box has none */ }
    return { focus: focus, from: from, rows: rows };
  }
  function restore(kept) {
    if (!S.book || !S.book.clearCard) kept.rows.forEach(function (row) { var node = el(row[0]); if (node) node.value = row[1]; });
    var node = kept.focus && el(kept.focus);
    if (!node) return;
    node.focus({ preventScroll: true });
    if (kept.from && kept.from[0] != null) { try { node.setSelectionRange(kept.from[0], kept.from[1]); } catch (err) { /* number, date, and email boxes */ } }
  }

  root.CrmPartyDesk = {
    page: page, card: card, dialog: dialog, handle: handle, onInput: onInput, keep: keep, restore: restore, open: open, reset: reset,
    pending: function () { return !!pending(); },
    /** The refund window canceled a party, so what this page has is read again. */
    changed: stale,
    /** Does this login have a Go Ninja location? The menu asks before it shows Parties. */
    mine: function (ctx) { return (mine(ctx) || []).length > 0; },
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
