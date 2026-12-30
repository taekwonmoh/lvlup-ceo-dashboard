/* The price sheet: what everything costs at one school, for staff to read at the desk.
 *
 * Every amount comes from GET /v1/desk/price-sheet. Nothing is typed here and nothing is worked out
 * here, so the page cannot say another price than the one that is charged. It saves nothing.
 * Off until the switch `price_sheet` is on: then it is in the menu of both sides. Clicks start with `ps-`.
 *
 * window.CrmPriceSheet: on(), page(ctx), handle(act, el, ctx), reset().
 * ctx: esc, api, render, live, scope() (a school id or 'all'), schools() ([{ id, name }]). */
(function (root) {
  'use strict';

  var S = fresh();
  function fresh() { return { sheets: {}, pick: '' }; }
  function reset() { S = fresh(); }
  function on() { return !!root.CrmTools && root.CrmTools.flag('price_sheet'); }

  /* ---- words ---- */
  function usd(cents) {
    var n = Number(cents) || 0;
    return '$' + (n / 100).toLocaleString('en-US', { minimumFractionDigits: n % 100 ? 2 : 0, maximumFractionDigits: 2 });
  }
  function pct(bps) { return (Math.round(bps) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%'; }
  function day(iso) { return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : ''; }
  function nth(n) { return n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'); }
  function percent(n) { return (Math.round(n * 10) / 10).toLocaleString('en-US') + '%'; }

  /* ---- loading ---- */
  function schoolOf(ctx) {
    var scope = ctx.scope();
    var list = ctx.schools().filter(function (row) { return row.id && row.id !== 'all'; });
    if (scope && scope !== 'all') return { id: scope, list: list, choose: false };
    var id = list.some(function (row) { return row.id === S.pick; }) ? S.pick : (list[0] ? list[0].id : '');
    return { id: id, list: list, choose: list.length > 1 };
  }
  function load(ctx, id) {
    if (!id || S.sheets[id] || !ctx.live) return;
    var mine = S;
    S.sheets[id] = { state: 'loading' };
    ctx.api('/v1/desk/price-sheet?locationId=' + encodeURIComponent(id)).then(function (res) {
      if (S !== mine) return;
      S.sheets[id] = res.ok && res.body && (res.body.lvlup || res.body.goninja)
        ? { state: 'ok', body: res.body }
        : { state: 'bad', words: res.offline ? 'The CRM did not answer.' : (res.body && res.body.error && res.body.error.message) || 'The price sheet could not be loaded.' };
      ctx.render();
    });
  }

  /* ---- pieces ---- */
  function page(ctx) {
    var esc = ctx.esc;
    var at = schoolOf(ctx);
    load(ctx, at.id);
    var sheet = S.sheets[at.id];
    var name = (at.list.filter(function (row) { return row.id === at.id; })[0] || {}).name || (sheet && sheet.body && sheet.body.school) || '';
    var chips = at.choose ? '<div class="ps-schools" role="group" aria-label="School">' + at.list.map(function (row) {
      return '<button type="button" class="chip' + (row.id === at.id ? ' on' : '') + '" data-act="ps-school" data-id="' + esc(row.id) + '" aria-pressed="' + (row.id === at.id) + '">' + esc(row.name) + '</button>';
    }).join('') + '</div>' : '';
    var head = '<header class="ps-head"><h1>Price sheet</h1><p class="ps-sub">' + (name ? esc(name) : 'Pick a school') +
      (sheet && sheet.state === 'ok' ? ' · Prices on ' + esc(day(sheet.body.asOf)) : '') + '</p>' + chips + '</header>';
    var body;
    if (!at.id) body = '<p class="quiet">No school on this login.</p>';
    else if (!sheet || sheet.state === 'loading') body = '<p class="quiet" role="status">Loading.</p>';
    else if (sheet.state === 'bad') body = '<div class="note" role="alert">' + esc(sheet.words) + ' <button type="button" class="textbtn" data-act="ps-again">Try again</button></div>';
    else body = sheet.body.goninja ? ninjaHtml(esc, sheet.body.goninja) : lvlupHtml(esc, sheet.body.lvlup);
    return '<div class="ps-page">' + head + body + '</div>';
  }

  function offHtml(esc, off) {
    if (!off) return '';
    return '<span class="ps-off">' + esc(percent(off.percent)) + ' off</span><span class="ps-fine">Saves ' + esc(usd(off.cents)) + '</span>';
  }
  function list(esc, items) {
    return items && items.length ? '<ul class="ps-incl">' + items.map(function (one) { return '<li>' + esc(one) + '</li>'; }).join('') + '</ul>' : '';
  }
  /** Rows of "name ...... price" for a membership that is not in the Standard grid. */
  function waysRows(esc, membership) {
    return membership.ways.map(function (way) {
      return '<div class="ps-row"><span class="ps-what">' + esc(way.pays.replace(/^./, function (c) { return c.toUpperCase(); })) + '</span><span class="ps-amt"><strong>' + esc(usd(way.cents)) + '</strong>' + offHtml(esc, way.off) + '</span></div>';
    }).join('');
  }
  function card(title, inner, cls) { return '<section class="ps-card' + (cls ? ' ' + cls : '') + '">' + (title ? '<h3>' + title + '</h3>' : '') + inner + '</section>'; }

  function standardHtml(esc, standard) {
    if (!standard.sizes.length) return card('Standard', '<p class="quiet">No Standard membership is for sale at this school.</p>');
    var head = '<tr><th scope="col"><span class="ps-hide">How to pay</span></th>' + standard.sizes.map(function (size) {
      return '<th scope="col">' + esc(size.name) + (size.perWeek ? '<span class="ps-fine">' + esc(size.perWeek === 1 ? '1 class a week' : size.perWeek + ' classes a week') + '</span>' : '') + '</th>';
    }).join('') + '</tr>';
    var rows = standard.ways.map(function (way) {
      return '<tr><th scope="row">' + esc(way.name) + '</th>' + way.cells.map(function (cell) {
        if (!cell.length) return '<td class="ps-none">Not sold</td>';
        return '<td>' + cell.map(function (one) { return '<strong class="ps-price">' + esc(usd(one.cents)) + '</strong>' + offHtml(esc, one.off); }).join('<br>') + '</td>';
      }).join('') + '</tr>';
    }).join('');
    var incl = standard.sizes[0].includes.filter(function (one) { return !/a week$|weekly limit$/.test(one); });
    return card('Standard', '<div class="ps-scroll"><table class="ps-grid ps-cols-' + standard.sizes.length + '"><thead>' + head + '</thead><tbody>' + rows + '</tbody></table></div>' +
      (incl.length ? '<p class="ps-foot">' + esc(incl.join('. ')) + '.</p>' : ''), 'ps-wide');
  }

  function upgradeHtml(esc, up) {
    var then = up.add
      ? '<div class="ps-row"><span class="ps-what">Every 4 weeks</span><span class="ps-amt"><strong>Their price + ' + esc(usd(up.add.fourWeekCents)) + '</strong></span></div>' +
        '<div class="ps-row"><span class="ps-what">Monthly</span><span class="ps-amt"><strong>Their price + ' + esc(usd(up.add.monthlyCents)) + '</strong></span></div>'
      : '<div class="ps-row"><span class="ps-what">Every 4 weeks</span><span class="ps-amt"><strong>' + esc(usd(up.fourWeekCents)) + '</strong></span></div>' +
        (up.monthlyCents != null ? '<div class="ps-row"><span class="ps-what">Monthly<span class="ps-fine">A student on a grandfathered monthly plan</span></span><span class="ps-amt"><strong>' + esc(usd(up.monthlyCents)) + '</strong></span></div>' : '');
    var offWords = up.staffOffMaxCents ? 'Any staff can take up to ' + usd(up.staffOffMaxCents) + ' off the fee. More than that: an owner.' : 'Only an owner can take money off the fee.';
    var promos = up.promos.map(function (promo) {
      var parts = [];
      if (promo.feeOffCents) parts.push(usd(promo.feeOffCents) + ' off the fee');
      if (promo.billsAtOldPrice) parts.push(promo.billsAtOldPrice + (promo.billsAtOldPrice === 1 ? ' more bill' : ' more bills') + ' at the old price');
      return '<p class="ps-promo"><span class="ps-tag">Promotion</span> <strong>' + esc(promo.name) + '</strong>' + (parts.length ? ': ' + esc(parts.join(', ')) : '') + (promo.until ? ' · through ' + esc(day(promo.until)) : '') + '</p>';
    }).join('');
    var sale = up.forSale.map(function (one) {
      return '<p class="ps-fine ps-new">New student: ' + one.ways.map(function (way) { return '<strong>' + esc(usd(way.cents)) + '</strong> ' + esc(way.pays); }).join(' · ') + '</p>';
    }).join('');
    return card(esc(up.name),
      '<div class="ps-row ps-fee"><span class="ps-what">Upgrade fee, one time</span><span class="ps-amt"><strong>' + esc(usd(up.feeCents)) + '</strong></span></div>' +
      '<p class="ps-label">Tuition after the upgrade</p>' + then + promos + list(esc, up.includes) + sale + '<p class="ps-fine">' + esc(offWords) + '</p>');
  }

  function feeHtml(esc, fee) {
    if (!fee) return '';
    var words = !fee.added ? 'No fee is added.' :
      'Card: ' + pct(fee.cardBps) + (fee.cardFixedCents ? ' + ' + usd(fee.cardFixedCents) : '') + ' is added. Bank account: ' + pct(fee.bankBps) + (fee.bankFixedCents ? ' + ' + usd(fee.bankFixedCents) : '') + ' is added.';
    return card('Card and bank fee', '<p>' + esc(words) + '</p>');
  }
  function checksHtml(esc, checks) {
    return checks && checks.length ? '<section class="ps-card ps-checks ps-wide" role="note"><h3>For owners: these do not match</h3><ul>' + checks.map(function (one) { return '<li>' + esc(one) + '</li>'; }).join('') + '</ul></section>' : '';
  }

  function lvlupHtml(esc, s) {
    var others = s.miniTigers.concat(s.other).map(function (one) { return card(esc(one.name), waysRows(esc, one) + list(esc, one.includes)); }).join('');
    var family = s.familyDiscount
      ? '<p><strong class="ps-price">' + esc(s.familyDiscount.percentOff + '% off') + '</strong></p><p>Tuition of the ' + esc(nth(s.familyDiscount.fromMember)) + ' family member, and each one after.</p>'
      : '<p class="quiet">No family discount is saved for this school. Ask an owner.</p>';
    var intro = s.introCredit && s.introCredit.on
      ? '<p><strong class="ps-price">' + esc(usd(s.introCredit.cents)) + ' off</strong></p><p>The first tuition payment, when a new student joins on the day of their intro class. Once for each new student.</p>'
      : '<p class="quiet">Off at this school.</p>';
    var extras = s.extras.map(function (one) { return card(esc(one.name), waysRows(esc, one) + list(esc, one.includes)); }).join('');
    var tests = s.events.filter(function (one) { return one.kind === 'belt_test'; });
    var tournaments = s.events.filter(function (one) { return one.kind === 'tournament'; });
    var eventRow = function (one) {
      var price = one.cents != null ? usd(one.cents) : one.entryFromCents != null ? 'From ' + usd(one.entryFromCents) : 'No price saved';
      return '<div class="ps-row"><span class="ps-what">' + esc(one.name) + '<span class="ps-fine">' + esc(day(one.on)) + '</span></span><span class="ps-amt"><strong>' + esc(price) + '</strong>' +
        (one.fee ? '<span class="ps-fine">+ ' + esc(usd(one.fee.cents)) + ' ' + esc(one.fee.name) + '</span>' : '') + '</span></div>';
    };
    var testing = card('Belt testing', tests.length ? tests.map(eventRow).join('') : '<p class="quiet">No test with a price is on the calendar.</p>');
    var ata = s.ataFee ? '<p class="ps-fine">' + esc(s.ataFee.name) + ': ' + esc(usd(s.ataFee.cents)) + (s.ataFee.once ? ' for each person, once, at ATA tournaments LVLUP does not run.' : '.') + (s.ataFee.kept ? ' Not refundable.' : '') + ' None at LVLUP’s own tournaments.</p>' : '';
    var tourn = card('Tournaments', (tournaments.length ? tournaments.map(eventRow).join('') : '<p class="quiet">No tournament is open on the calendar.</p>') + ata);
    return '<h2>Memberships</h2><div class="ps-cards">' + standardHtml(esc, s.standard) + others + '</div>' +
      '<h2>Upgrades</h2><div class="ps-cards ps-three">' + s.upgrades.map(function (up) { return upgradeHtml(esc, up); }).join('') + '</div>' +
      (s.tigerLeaderToAdp ? '<p class="ps-under">A Tiger Leader who moves to Athlete Development: their price + ' + esc(usd(s.tigerLeaderToAdp.fourWeekCents)) + '.</p>' : '') +
      ((s.standard && s.standard.sizes || []).some(function (size) { return size.perWeek === 3; }) ? '<p class="ps-under">A Standard 3x student who upgrades pays the same after the upgrade as a Standard 2x student.</p>' : '') +
      '<h2>Discounts and credits</h2><div class="ps-cards">' + card('Family discount', family) + card(esc(s.introCredit ? s.introCredit.name : 'Same-day intro credit'), intro) + '</div>' +
      '<h2>Other fees and add-ons</h2><div class="ps-cards">' + extras + testing + tourn + feeHtml(esc, s.cardFee) + '</div>' +
      checksHtml(esc, s.checks);
  }

  function ninjaHtml(esc, s) {
    var programs = s.programs.map(function (program) {
      var rows = program.lines.map(function (line) {
        var lower = line.todayCents < line.fullCents;
        var what = program.kind === 'movement_academy' ? line.names[0] : line.count === 1 ? line.names[0] : line.count + (program.kind === 'summer_week' ? ' weeks' : ' dates');
        return '<div class="ps-row"><span class="ps-what">' + esc(what) + '<span class="ps-fine">' + esc(line.when) + ' · ' + esc(line.ages) + '</span></span><span class="ps-amt">' +
          (lower ? '<strong>' + esc(usd(line.todayCents)) + '</strong><span class="ps-fine">today · full price ' + esc(usd(line.fullCents)) + '</span>' : '<strong>' + esc(usd(line.fullCents)) + '</strong>') +
          (line.afterSchoolCents != null ? '<span class="ps-fine">After School students ' + esc(usd(line.afterSchoolCents)) + '</span>' : '') + '</span></div>';
      }).join('');
      var early = program.early && program.lines.length ? '<p class="ps-promo"><span class="ps-tag">Early price</span> ' + esc(program.early.words) + '</p>' : '';
      var none = !program.lines.length ? '<p class="quiet">' + (program.dates ? 'No price is saved for the coming dates.' : 'No coming dates.') + '</p>' : '';
      return card(esc(program.name), early + rows + none + (program.unpriced && program.lines.length ? '<p class="ps-fine">' + program.unpriced + ' more with no price saved.</p>' : ''));
    }).join('');
    var school = s.afterSchool
      ? '<div class="ps-row"><span class="ps-what">Each week</span><span class="ps-amt"><strong>' + esc(usd(s.afterSchool.weeklyCents)) + '</strong></span></div>' +
        '<div class="ps-row"><span class="ps-what">LVLUP member</span><span class="ps-amt"><strong>' + esc(usd(s.afterSchool.lvlupMemberCents)) + '</strong></span></div>' +
        '<div class="ps-row"><span class="ps-what">Brother or sister</span><span class="ps-amt"><strong>' + esc(usd(s.afterSchool.siblingCents)) + '</strong></span></div>' +
        (s.afterSchool.bothCents !== s.afterSchool.siblingCents ? '<div class="ps-row"><span class="ps-what">Both</span><span class="ps-amt"><strong>' + esc(usd(s.afterSchool.bothCents)) + '</strong></span></div>' : '') +
        '<div class="ps-row"><span class="ps-what">Sign-up fee, one time</span><span class="ps-amt"><strong>' + esc(usd(s.afterSchool.signupFeeCents)) + '</strong></span></div>' +
        '<p class="ps-fine">' + esc(s.afterSchool.spots) + ' spots. School year ends ' + esc(day(s.afterSchool.lastDay)) + '.</p>'
      : '<p class="quiet">Not at this location.</p>';
    var p = s.party;
    var party = p
      ? '<div class="ps-row"><span class="ps-what">Ninja Party<span class="ps-fine">' + esc(p.minutes) + ' minutes · ' + esc(p.includedChildren) + ' children</span></span><span class="ps-amt"><strong>' + esc(usd(p.cents)) + '</strong></span></div>' +
        '<div class="ps-row"><span class="ps-what">Each extra child<span class="ps-fine">Up to ' + esc(p.maxChildren) + ' in all</span></span><span class="ps-amt"><strong>' + esc(usd(p.extraChildCents)) + '</strong></span></div>' +
        (p.lateFeeCents ? '<div class="ps-row"><span class="ps-what">Booked less than ' + esc(p.lateDays) + ' days ahead</span><span class="ps-amt"><strong>+ ' + esc(usd(p.lateFeeCents)) + '</strong></span></div>' : '') +
        (p.cancelFeeCents != null ? '<p class="ps-fine">Canceled ' + esc(p.fullRefundDays) + ' or more days before: everything back. Later: a ' + esc(usd(p.cancelFeeCents)) + ' fee.</p>' : '')
      : '<p class="quiet">No party price is saved for this location.</p>';
    return '<h2>Camps and classes</h2><div class="ps-cards">' + programs + '</div>' +
      '<h2>After School and parties</h2><div class="ps-cards">' + card('After School', school) + card('Birthday parties', party) + feeHtml(esc, s.cardFee) + '</div>' +
      (s.refundDays != null ? '<p class="ps-under">Summer camp: money back up to ' + esc(s.refundDays) + ' days before the week starts.</p>' : '') +
      checksHtml(esc, s.checks);
  }

  function handle(act, el, ctx) {
    if (act === 'ps-school') { S.pick = el.getAttribute('data-id') || ''; ctx.render(); return true; }
    if (act === 'ps-again') { delete S.sheets[schoolOf(ctx).id]; ctx.render(); return true; }
    return false;
  }

  root.CrmPriceSheet = { on: on, page: page, handle: handle, reset: reset };
})(typeof window !== 'undefined' ? window : globalThis);
