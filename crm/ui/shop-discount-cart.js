/*
 * Pro Shop discounts at the register: the Discount button on a cart line, the sheet that lists
 * what fits, the Owed chips, the promo code box, and the price of the cart as the server works
 * it out.
 *
 * The server decides every price and every discount (crm/src/shop-discount-store.ts). This page
 * sends the items, the counts, the sizes, and which discount goes on which line. It never sends
 * a price for a shop item or an amount for a rule. For a discount typed by hand it sends what
 * was typed (a percent, or dollars to take off), and the server caps it.
 *
 * While the switch shop_discounts is off the server answers { on: false }. on() is then false,
 * the page is not drawn again, and nothing else is asked until another person signs in. The
 * register in pos-desk.js is then the page it was before this file.
 *
 * pos-desk.js lends `shop` (discountShop there): the cart, its lines, the school, the student,
 * and the applied code. The sale itself stays in pos-desk.js. Every tap here starts with
 * pos-dc- and every box id starts with pos-dc-. The promo box keeps its id pos-promo.
 */
(function (root) {
  var QUICK = ['Damaged item', 'Staff uniform', 'Make it right', 'Prize'];
  var KINDS = [['percent', 'Percent'], ['amount', 'Dollars'], ['free', 'Free']];
  var MANUAL_NAMES = { percent: 'Discount', amount: 'Discount', free: 'Free item' };
  var GIFT_CARDS = 'Gift Cards';
  var CODE = /^[A-Z0-9]{3,24}$/;
  // The same sentence the server says to a login that is not on the list of who may give by hand.
  var HAND_ONLY = 'Only a person on the list "Who may give by hand and take back" can do this. An owner changes that list on Inventory.';

  /** What the server said about the switch for the person signed in. `on` is null until it answers. */
  var known = { who: '', on: null };
  /** The answer of GET /v1/pro-shop/discounts for one school and one student: { key, state, at, memberId, body }. */
  var list = null;
  /** The rules of the school that answered last, kept while the next student's answer is on its way. */
  var shelfRules = { school: '', rules: [], mayManual: false, freeEmailOn: false };
  /** The price of the cart with its discounts: { key, state: 'loading' | 'ready' | 'error', body, message, lost }. */
  var asked = null;
  /** The open sheet: { index, kind, reason, percent, amount, over, message } for a line, or { owed: ruleId } for a size. */
  var sheet = null;
  /** The owed discount that waits for the custom uniform being built: { ruleId, name }. */
  var pending = null;
  var codeNote = '';
  /** What the next drawing of the sheet does with the cursor: 'open', 'kind', 'note', or ''. */
  var want = '';
  /** The cart line whose button gets the cursor back once its sheet is closed. Null when none waits. */
  var backTo = null;
  var keysOn = false;

  function person(ctx) {
    var raw = ctx && typeof ctx.token === 'function' ? String(ctx.token() || '') : '';
    var part = raw.split('.')[1];
    if (!part || typeof root.atob !== 'function') return raw;
    try {
      var claims = JSON.parse(root.atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      return String((claims && (claims.email || claims.sub)) || raw);
    } catch (err) { return raw; }
  }
  function plain(value) { return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase(); }
  function reasonOf(value) { return String(value == null ? '' : value).replace(/\s+/g, ' ').trim(); }
  function said(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function thing(line) { return line.name + (line.variant ? ' · ' + line.variant : ''); }
  function pieces(count) { return count + (count === 1 ? ' item' : ' items'); }

  /** The sale is over, or it is another person's. Nothing picked or typed stays. */
  function saleOver() {
    asked = null;
    sheet = null;
    pending = null;
    codeNote = '';
    want = '';
    backTo = null;
  }

  function reset() {
    saleOver();
    known = { who: '', on: null };
    list = null;
    shelfRules = { school: '', rules: [], mayManual: false, freeEmailOn: false };
  }

  /** A sale with a discount was finished, or something was taken back. What a student is owed is read again. */
  function changed() {
    list = null;
    asked = null;
  }

  /**
   * Asked once per person, school and student. An answer of "off" stands until another person signs in,
   * and the page is not drawn again for it.
   */
  function load(ctx, schoolId, memberId) {
    if (!ctx || !ctx.live || !ctx.api) return;
    var who = person(ctx);
    if (known.who !== who) { reset(); known.who = who; }
    if (!who || known.on === false || !schoolId) return;
    var key = who + '|' + schoolId + '|' + (memberId || '');
    // A try that failed is made again after a minute.
    if (list && list.key === key && !(list.state === 'error' && Date.now() - list.at > 60000)) return;
    var mine = { key: key, state: 'loading', at: Date.now(), memberId: memberId || '', body: null };
    list = mine;
    (function ask(withStudent) {
      var path = '/v1/pro-shop/discounts?locationId=' + encodeURIComponent(schoolId) + (withStudent ? '&memberId=' + encodeURIComponent(memberId) : '');
      ctx.api(path).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
        if (list !== mine) return;
        var body = res.ok && res.body;
        if (body && body.on === false) { known.on = false; list = null; return; }
        if (body && body.on === true && Array.isArray(body.rules)) {
          known.on = true;
          listenForKeys();
          mine.state = 'ready';
          mine.body = body;
          shelfRules = { school: schoolId, rules: body.rules, mayManual: body.mayManual === true, freeEmailOn: body.freeEmailOn === true };
          if (ctx.render) ctx.render();
          return;
        }
        // A student this login cannot look up: the rules are read without what the student is owed.
        if (withStudent && res.status === 404) { ask(false); return; }
        // A CRM from before discounts has no such list. That is the same as off.
        if (res.status === 404) { known.on = false; list = null; return; }
        mine.state = 'error';
        mine.at = Date.now();
      });
    })(!!memberId);
  }

  /** True only after the server said discounts are on for the person signed in. */
  function on(ctx, schoolId, memberId) {
    load(ctx, schoolId, memberId);
    return known.on === true && known.who === person(ctx);
  }

  function rules(shop) { return shelfRules.school === shop.schoolId ? shelfRules.rules : []; }
  /** This login is on the list of who may give by hand: a discount with no rule, and one more after a limit is used up. */
  function mayManual(shop) { return shelfRules.school === shop.schoolId && shelfRules.mayManual; }
  /** The server's answer for this very school and student, or null while another one is on its way. */
  function answer(shop) {
    return list && list.state === 'ready' && list.body && list.key === known.who + '|' + shop.schoolId + '|' + (shop.memberId || '') ? list.body : null;
  }
  /** The limit of this rule is used up, in all or for this student, as far as the server said for this student. */
  function usedUp(shop, rule) {
    var body = answer(shop);
    return !!body && Array.isArray(body.usedUp) && body.usedUp.indexOf(rule.id) >= 0;
  }
  function ruleOf(shop, id) { return rules(shop).filter(function (rule) { return rule.id === id; })[0] || null; }
  function freeEmailOn() { return shelfRules.freeEmailOn; }

  /** The same test as covers() on the server, with what the page knows. The server checks again. */
  function fits(rule, line, shop) {
    if (!line || !line.sku || line.gone || !line.priceCents) return false;
    var item = line.made ? null : shop.item(line.itemId);
    if (!line.made && (!item || item.category === GIFT_CARDS)) return false;
    if (rule.appliesTo === 'all') return rule.kind !== 'comp';
    return (rule.targets || []).some(function (target) {
      if (target.target === 'custom') return !!line.made;
      if (line.made) return false;
      if (target.target === 'category') return rule.kind !== 'comp' && !!target.category && target.category === item.category;
      if (target.target === 'group') return rule.kind !== 'comp' && !!target.productGroup && target.productGroup === item.productGroup;
      if (target.target === 'item') return target.itemId === item.id;
      return target.itemId === item.id && plain(target.variant) === plain(line.variant);
    });
  }

  function fitting(shop, index) {
    var line = shop.lines[index];
    return rules(shop).filter(function (rule) { return fits(rule, line, shop); });
  }

  /** A line that can take a discount at all: a shop item or a custom item with a price. Never a gift card. */
  function discountable(shop, index) {
    var line = shop.lines[index];
    if (!line || !line.sku || line.gone || !line.priceCents) return false;
    if (line.made) return true;
    var item = shop.item(line.itemId);
    return !!item && item.category !== GIFT_CARDS;
  }

  /* ---- what is sent ---- */

  /** Which discount goes on which line. `line` is the place in the cart, which is also the place in the stock list. */
  function asks(shop) {
    var out = [];
    shop.cart.forEach(function (line, index) {
      var picked = line.discount;
      if (!picked) return;
      var ask = { line: index };
      if (picked.ruleId) ask.ruleId = picked.ruleId;
      else ask.manual = picked.manual;
      if (picked.reason) ask.reason = picked.reason;
      if (picked.overLimit) ask.overLimit = true;
      out.push(ask);
    });
    return out;
  }

  /** Every cart line with no price on it. The description is the one the payment lines carry. */
  function saleLines(shop) {
    return shop.lines.map(function (line, index) {
      return { refId: line.sku || '', description: thing(line), qty: line.qty, variant: line.variant || '', stockLine: index };
    });
  }

  /**
   * The server's price for this cart, or null when it has no discount and no code (the register then
   * adds it up itself, as before). Asked once per cart. While a payment has no answer the last price stays.
   */
  function price(ctx, shop) {
    var picked = asks(shop);
    // Nothing to ask about. An earlier answer is for a cart that is no longer this one.
    if (!picked.length && !shop.code) { asked = null; return null; }
    if (shop.frozen && asked) return asked;
    var body = { locationId: shop.schoolId, lines: saleLines(shop), discounts: picked };
    if (shop.memberId) body.memberId = shop.memberId;
    if (shop.saleKey) body.saleKey = shop.saleKey;
    if (shop.code) body.promoCode = shop.code;
    var key = known.who + '|' + JSON.stringify(body);
    if (asked && asked.key === key) return asked;
    var mine = { key: key, state: 'loading', body: null, message: '', lost: false };
    asked = mine;
    if (!shop.schoolId || body.lines.some(function (line) { return !line.refId; })) {
      mine.state = 'error';
      mine.message = shop.schoolId ? 'Remove the item that is no longer in the shop first. Nothing was charged.' : 'Choose the school making the sale first.';
      return mine;
    }
    ctx.api('/v1/pro-shop/discounts/quote', { method: 'POST', body: body }).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      if (asked !== mine) return;
      var answer = res.ok && res.body;
      if (answer && answer.on === true && Array.isArray(answer.lines) && answer.lines.length === body.lines.length && Number.isInteger(answer.totalCents)) {
        mine.state = 'ready';
        mine.body = answer;
      } else {
        mine.state = 'error';
        mine.lost = !res.status || res.offline === true || res.status >= 500;
        mine.message = mine.lost ? 'The price with the discount did not load. Check the connection. Nothing was charged.'
          : said(res, 'This discount cannot be used. Nothing was charged.');
        // A limit was used up since the list was read, or this login was taken off the list of who may give
        // by hand. The list is read again, so the sheet offers only what the server will take.
        var code = res.body && res.body.error && res.body.error.code;
        if (code === 'discount_used' || code === 'forbidden') list = null;
      }
      if (ctx.render) ctx.render();
    });
    return mine;
  }

  /**
   * What the sale sends, read at the tap: { lines, discounts, promoCode, active, body }. `body` is the
   * server's price, or null for a cart with no discount. { problem } when the sale cannot start yet.
   */
  function forSale(ctx, shop) {
    var typed = String(shop.typedCode || '').trim().toUpperCase();
    if (typed && typed !== shop.code) return { problem: 'Tap Apply to use the promo code, or clear the box. Nothing was charged.' };
    var quote = price(ctx, shop);
    var out = { lines: saleLines(shop), discounts: asks(shop), promoCode: shop.code || '', active: !!quote, body: null };
    if (!quote) return out;
    if (quote.state === 'loading') return { problem: 'The price with the discount is still loading. Try again in a moment. Nothing was charged.' };
    if (quote.state !== 'ready') return { problem: quote.message };
    out.body = quote.body;
    return out;
  }

  /* ---- what is drawn ---- */

  /** Under a cart line: the discount on it, or the button to pick one. */
  function lineHtml(ctx, shop, index) {
    var esc = ctx.esc;
    var line = shop.lines[index];
    var picked = shop.cart[index] && shop.cart[index].discount;
    var quote = asked && asked.state === 'ready' && asked.body.lines[index] ? asked.body.lines[index] : null;
    var given = quote && quote.discount && quote.offCents ? quote : null;
    if (picked || given) {
      var name = (given && given.discount.name) || picked.name;
      var words = given ? name + ' −' + ctx.money(given.offCents) + '. Now ' + ctx.money(given.paidCents) + '.' : name + '.';
      return '<div class="sdc-on"><span>' + esc(words) + '</span>' +
        (picked && !shop.frozen ? '<button type="button" class="textbtn" data-act="pos-dc-remove" data-index="' + index + '" aria-label="Remove the discount on ' + esc(thing(line)) + '">Remove discount</button>' : '') + '</div>';
    }
    if (shop.frozen || !discountable(shop, index) || (!mayManual(shop) && !fitting(shop, index).length)) return '';
    return '<button type="button" class="textbtn sdc-open" data-act="pos-dc-open" data-index="' + index + '" aria-label="Discount for ' + esc(thing(line)) + '">Discount</button>';
  }

  /** What this student still has coming, when the server said so for this very student. */
  function owedRows(shop) {
    if (!list || list.state !== 'ready' || !shop.memberId || list.memberId !== shop.memberId || !Array.isArray(list.body.owed)) return [];
    return list.body.owed.filter(function (row) {
      return !shop.cart.some(function (line) { return line.discount && line.discount.ruleId === row.ruleId; });
    });
  }

  function owedHtml(ctx, shop) {
    var rows = owedRows(shop);
    if (!rows.length || shop.frozen) return '';
    return '<div class="sdc-owed" role="group" aria-label="Owed to this student"><strong>Owed</strong>' + rows.map(function (row) {
      return '<button type="button" class="chip" data-act="pos-dc-owed" data-id="' + ctx.esc(row.ruleId) + '">' + ctx.esc(row.name) + '</button>';
    }).join('') + '</div>';
  }

  /** The promo code box. The code counts once Apply is tapped, and the server says what it takes off. */
  function codeHtml(ctx, shop) {
    var esc = ctx.esc;
    if (shop.frozen) return shop.code ? '<p class="meta">Promo code ' + esc(shop.code) + '.</p>' : '';
    return '<div class="sdc-code"><label>Promo code<input id="pos-promo" value="' + esc(shop.typedCode || '') + '" placeholder="Optional" autocomplete="off" autocapitalize="characters"></label>' +
      '<button type="button" class="big" data-act="pos-dc-code">Apply</button></div>' +
      (codeNote ? '<p class="note" role="status">' + esc(codeNote) + '</p>' : '') +
      // "Is on" only once the server has priced the cart with it.
      (shop.code ? '<p class="meta">Promo code ' + esc(shop.code) + (asked && asked.state === 'ready' ? ' is on.' : '.') + ' <button type="button" class="textbtn" data-act="pos-dc-code-off">Remove code</button></p>' : '');
  }

  /** Under the items while the server's price is not there: what is going on, and a way to ask again. */
  function waitHtml(ctx, quote) {
    if (!quote || quote.state === 'ready') return '';
    if (quote.state === 'loading') return '<p class="meta" role="status">Working out the price.</p>';
    return '<p class="note" role="alert">' + ctx.esc(quote.message) + '</p>' +
      (quote.lost ? '<button type="button" class="big" data-act="pos-dc-again">Try again</button>' : '');
  }

  /** Every size the owed item can be rung up in at this school. */
  function owedChoices(shop, row) {
    var out = [];
    var seen = {};
    function put(itemId, variant, label) {
      var item = shop.item(itemId);
      var key = itemId + '|' + plain(variant);
      if (!item || item.active === false || seen[key]) return;
      seen[key] = true;
      out.push({ itemId: itemId, variant: variant, name: item.name, label: label || variant, left: shop.left(item) });
    }
    var all = shop.choices();
    (row.targets || []).forEach(function (target) {
      if (target.target !== 'item' && target.target !== 'variant') return;
      var mine = all.filter(function (one) { return one.itemId === target.itemId && (target.target === 'item' || plain(one.variant) === plain(target.variant)); });
      mine.forEach(function (one) { put(one.itemId, one.variant, one.label); });
      // The register shows another row for this size. The rule names this one, so this one is rung up.
      if (!mine.length && target.target === 'variant') put(target.itemId, target.variant, target.variant);
      if (!mine.length && target.target === 'item') {
        var sizes = shop.sizes(target.itemId);
        if (!sizes.length) put(target.itemId, '', '');
        sizes.forEach(function (size) { put(target.itemId, size, size); });
      }
    });
    return out;
  }

  function owedMade(row) { return (row.targets || []).some(function (target) { return target.target === 'custom'; }); }

  /**
   * The free combat weapon comes in a Youth and an Adult size. Age 12 or under gets Youth, 13 and over
   * Adult. Staff still pick the size. This line only says which one fits, when the CRM knows the age.
   */
  function sizeHint(ctx, shop, row) {
    var body = answer(shop);
    var member = body && body.member;
    if (row.systemKey !== 'adp_weapon' || !member || !Number.isInteger(member.age)) return '';
    var who = member.firstName || 'This student';
    return '<p class="sdc-hint" role="note">' + ctx.esc(who + ' is ' + member.age + '. ' + (member.age <= 12 ? 'Age 12 or under gets the Youth size.' : 'Age 13 and over gets the Adult size.')) + '</p>';
  }

  /* ---- the sheet on the screen: where it is scrolled, where the cursor is, and the keyboard ---- */

  function panelNow() { return typeof document !== 'undefined' && document.querySelector ? document.querySelector('.sdc-panel') : null; }
  function focusOn(el) {
    if (!el || !el.focus) return;
    try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); }
  }
  function show(el) { if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' }); }
  function tabStops(panel) {
    return [].slice.call(panel.querySelectorAll('button, input, select, textarea, [href]')).filter(function (el) { return !el.disabled && el.getAttribute('tabindex') !== '-1'; });
  }

  function lineButton(index) {
    return document.querySelector('[data-act="pos-dc-open"][data-index="' + index + '"], [data-act="pos-dc-remove"][data-index="' + index + '"]');
  }
  /** The buttons in the cart that keep the cursor when the page is drawn again. */
  var STAY = ['pos-dc-open', 'pos-dc-remove', 'pos-dc-code', 'pos-dc-code-off'];
  /** The same button after the page was drawn again, or the one that took its place. */
  function cartControl(stay) {
    if (stay.index != null && stay.index !== '') return lineButton(stay.index);
    return document.querySelector('[data-act=' + JSON.stringify(stay.act) + ']') || document.querySelector('[data-act="pos-dc-code"]');
  }

  /**
   * staff.js draws the whole page again on every tap. The sheet stays where it was scrolled, the
   * cursor stays on what was tapped, a new box or a note is brought into view, and a closed sheet
   * hands the cursor back to the line it came from. Runs right after the page is drawn.
   */
  function keepSheet() {
    if (typeof document === 'undefined' || !document.querySelector) return;
    var before = panelNow();
    var y = before ? before.scrollTop : 0;
    var active = before && before.contains(document.activeElement) ? document.activeElement : null;
    var mark = active ? { box: active.id || '', act: active.getAttribute('data-act') || '', id: active.getAttribute('data-id') || '' } : null;
    // The cursor is on one of this file's own buttons in the cart: a line's discount button, or Apply.
    // Never a box to type in: putting the cursor back in one would bring the keyboard up on an iPad.
    var at = active ? null : document.activeElement;
    var atAct = at && at.getAttribute ? at.getAttribute('data-act') || '' : '';
    var stay = STAY.indexOf(atAct) >= 0 ? { act: atAct, index: at.getAttribute('data-index') } : null;
    var todo = want;
    var line = backTo;
    want = '';
    backTo = null;
    if (!sheet && line == null && !stay) return;
    Promise.resolve().then(function () {
      var panel = panelNow();
      if (!panel) {
        // Closed. The cursor goes back to the line's own button.
        if (line != null && document.querySelector) { focusOn(lineButton(line)); return; }
        // The page was drawn again, for the server's price or after a tap. The cursor stays where it was,
        // unless the person has moved it since.
        if (stay && (!document.activeElement || document.activeElement === document.body)) focusOn(cartControl(stay));
        return;
      }
      if (y) panel.scrollTop = y;
      if (todo === 'open') { panel.scrollTop = 0; focusOn(panel); return; }
      if (todo === 'note') {
        var alert = panel.querySelector('[role="alert"]');
        if (alert) { show(alert); return; }
      }
      if (todo === 'kind') {
        // The box that was just added, and the button under it, are below what was on the screen.
        var box = panel.querySelector('#pos-dc-percent, #pos-dc-amount');
        var use = panel.querySelector('[data-act="pos-dc-manual"]');
        show(use);
        focusOn(box || use);
        return;
      }
      if (!mark || panel.contains(document.activeElement)) return;
      var again = mark.box ? document.getElementById(mark.box) : null;
      if (!again && mark.act) {
        again = [].slice.call(panel.querySelectorAll('[data-act]')).filter(function (el) { return el.getAttribute('data-act') === mark.act && (el.getAttribute('data-id') || '') === mark.id; })[0];
      }
      focusOn(again || panel);
    });
  }

  /** Escape closes the sheet, Tab stays inside it, and Enter in the promo code box is Apply. Set up once, only when discounts are on. */
  function onKey(event) {
    var key = event && event.key;
    var target = event && event.target;
    if (key === 'Enter' && target && target.id === 'pos-promo') {
      var apply = document.querySelector('[data-act="pos-dc-code"]');
      if (apply) { event.preventDefault(); apply.click(); }
      return;
    }
    var panel = sheet ? panelNow() : null;
    if (!panel) return;
    if (key === 'Escape') {
      var close = panel.querySelector('[data-act="pos-dc-close"]');
      if (close) { event.preventDefault(); close.click(); }
      return;
    }
    if (key !== 'Tab') return;
    var stops = tabStops(panel);
    if (!stops.length) { event.preventDefault(); focusOn(panel); return; }
    var first = stops[0];
    var last = stops[stops.length - 1];
    var at = document.activeElement;
    if (!panel.contains(at) || at === panel) { event.preventDefault(); focusOn(event.shiftKey ? last : first); }
    else if (event.shiftKey && at === first) { event.preventDefault(); focusOn(last); }
    else if (!event.shiftKey && at === last) { event.preventDefault(); focusOn(first); }
  }

  function listenForKeys() {
    if (keysOn || typeof document === 'undefined' || !document.addEventListener) return;
    keysOn = true;
    document.addEventListener('keydown', onKey);
  }

  function sheetHead(title) {
    return '<div class="sdc-head"><h2>' + title + '</h2><button type="button" class="big" data-act="pos-dc-close">Close</button></div>';
  }

  function wrap(label, inner) {
    return '<div class="sdc-sheet" role="dialog" aria-modal="true" aria-label="' + label + '"><button type="button" class="sdc-back" data-act="pos-dc-close" aria-label="Close"></button>' +
      '<div class="sdc-panel" tabindex="-1">' + inner + '</div></div>';
  }

  /** Over the cart, so the charge button stays where it is. */
  function sheetHtml(ctx, shop) {
    keepSheet();
    if (!sheet || shop.frozen) return '';
    var esc = ctx.esc;
    if (sheet.owed) {
      var row = (list && list.body && list.body.owed || []).filter(function (one) { return one.ruleId === sheet.owed; })[0];
      if (!row) { sheet = null; return ''; }
      var sizes = owedChoices(shop, row);
      return wrap('Pick the size', sheetHead('Pick the size') + '<p class="meta">' + esc(row.name + (row.words ? '. ' + row.words : '')) + '</p>' + sizeHint(ctx, shop, row) +
        '<div class="sdc-rules">' + sizes.map(function (one, at) {
        return '<button type="button" class="pos-saved-row" data-act="pos-dc-pick" data-id="' + esc(row.ruleId) + '" data-at="' + at + '"><strong>' + esc(one.name + (one.label ? ' · ' + one.label : '')) + '</strong>' +
          (one.left === 0 ? '<span class="meta">None here. It goes on Orders to be ordered.</span>' : '') + '</button>';
      }).join('') + (owedMade(row) && shop.mayMake ? '<button type="button" class="pos-saved-row" data-act="pos-dc-make" data-id="' + esc(row.ruleId) + '"><strong>Custom uniform or belt</strong></button>' : '') + '</div>');
    }
    var line = shop.lines[sheet.index];
    if (!line || !discountable(shop, sheet.index)) { sheet = null; return ''; }
    var list0 = fitting(shop, sheet.index);
    var boss = mayManual(shop);
    // Only a rule whose limit is used up can be given again, and only by a login on the list of who may give by hand.
    var spent = list0.filter(function (rule) { return usedUp(shop, rule); });
    if (!spent.length) sheet.over = false;
    var wantsReason = boss || list0.some(function (rule) { return rule.reasonRequired; });
    // The free weapon may also be given here, on a size that is already in the cart. The same line says which size fits.
    var weapon = list0.filter(function (rule) { return rule.systemKey === 'adp_weapon'; })[0];
    var html = sheetHead('Discount') + '<p class="meta">' + esc(thing(line) + (line.qty > 1 ? ' × ' + line.qty : '') + ' · ' + ctx.money(line.priceCents * line.qty)) + '</p>' +
      (weapon ? sizeHint(ctx, shop, weapon) : '') +
      (sheet.message ? '<p class="note" role="alert">' + esc(sheet.message) + '</p>' : '');
    html += list0.length ? '<div class="sdc-rules">' + list0.map(function (rule) {
      var needs = rule.needsStudent && !shop.memberId;
      var gone = !needs && spent.indexOf(rule) >= 0;
      return '<button type="button" class="pos-saved-row" data-act="pos-dc-rule" data-id="' + esc(rule.id) + '"' + (needs || (gone && !boss) ? ' disabled' : '') + '><strong>' + esc(rule.name) + '</strong>' +
        '<span class="meta">' + esc(needs ? 'Pick the student first.' : rule.words + (rule.reasonRequired ? ' Needs a reason.' : '') + (gone ? ' The limit is used up.' : '')) + '</span></button>';
    }).join('') + '</div>' : '<p class="meta">' + (boss ? 'No discount on the list covers this item.' : 'No discount covers this item. Ask an owner or a discount manager.') + '</p>';
    if (boss && spent.length) {
      html += '<label class="sdc-check"><input type="checkbox" id="pos-dc-over"' + (sheet.over ? ' checked' : '') + '> Give it even when the limit is used up. This needs a reason.</label>';
    }
    if (wantsReason) {
      html += '<label>Reason<input id="pos-dc-reason" maxlength="200" autocomplete="off" value="' + esc(sheet.reason) + '" placeholder="' + (boss ? 'Why it is given' : 'Why') + '"></label>';
    }
    if (boss) {
      html += '<div class="chips sdc-quick" role="group" aria-label="Quick reasons">' + QUICK.map(function (text) {
        var chosen = sheet.reason === text;
        return '<button type="button" class="chip' + (chosen ? ' on' : '') + '" data-act="pos-dc-quick" data-id="' + esc(text) + '" aria-pressed="' + (chosen ? 'true' : 'false') + '">' + esc(text) + '</button>';
      }).join('') + '</div>' +
        '<h3>Other discount</h3><div class="chips sdc-kinds" role="group" aria-label="Other discount">' + KINDS.map(function (pair) {
          var picked = sheet.kind === pair[0];
          return '<button type="button" class="chip' + (picked ? ' on' : '') + '" data-act="pos-dc-kind" data-id="' + pair[0] + '" aria-pressed="' + (picked ? 'true' : 'false') + '">' + pair[1] + '</button>';
        }).join('') + '</div>' +
        (sheet.kind === 'percent' ? '<label>Percent off, 1 to 99<input id="pos-dc-percent" inputmode="numeric" maxlength="2" autocomplete="off" value="' + esc(sheet.percent) + '"></label>' : '') +
        (sheet.kind === 'amount' ? '<label>Dollars off<input id="pos-dc-amount" inputmode="decimal" maxlength="8" autocomplete="off" value="' + esc(sheet.amount) + '" placeholder="5.00"></label>' : '') +
        (sheet.kind === 'free' ? '<p class="meta">This item will be free. The retail price stays on record.</p>' : '') +
        (sheet.kind ? '<button type="button" class="big primary" data-act="pos-dc-manual">Use this discount</button>' : '');
    }
    return wrap('Discount', html);
  }

  /* ---- taps ---- */

  /** "5" or "5.50" as cents, or null. */
  function centsOf(text) {
    var m = /^\$?\s*(\d{1,4})(?:\.(\d{1,2}))?$/.exec(String(text == null ? '' : text).trim());
    return m ? Number(m[1]) * 100 + Number(((m[2] || '') + '00').slice(0, 2)) : null;
  }

  function note(text) { sheet.message = text; want = 'note'; }

  /** Put a rule on a line. A line with more pieces than the rule covers is split, so the rest is a line of its own. */
  function useRule(shop, index, rule) {
    var line = shop.cart[index];
    var reason = reasonOf(sheet.reason);
    var spent = usedUp(shop, rule);
    var over = !!sheet.over && spent && mayManual(shop);
    if (rule.needsStudent && !shop.memberId) return note('Pick the student first. Nothing was changed.');
    if (spent && !mayManual(shop)) return note('The limit of ' + rule.name + ' is used up. ' + HAND_ONLY + ' Nothing was changed.');
    if (spent && !over) return note('The limit of ' + rule.name + ' is used up. To give one more, tick the box under the list and type a reason.');
    if ((rule.reasonRequired || over) && (reason.length < 3 || reason.length > 200)) {
      return note(over ? 'Type a reason of 3 to 200 letters to give another one.' : 'Type a reason of 3 to 200 letters for ' + rule.name + '.');
    }
    var keep = line.qty;
    if (rule.piecesPerUse != null) {
      var others = shop.cart.reduce(function (sum, one, at) { return sum + (at !== index && one.discount && one.discount.ruleId === rule.id ? one.qty : 0); }, 0);
      var room = rule.piecesPerUse - others;
      if (room < 1) return note(rule.name + ' covers ' + pieces(rule.piecesPerUse) + ' in a sale. Remove it from the other line.');
      keep = Math.min(keep, room);
    }
    if (keep < line.qty) {
      shop.cart.splice(index + 1, 0, { itemId: line.itemId, variant: line.variant, qty: line.qty - keep });
      line.qty = keep;
    }
    line.discount = { ruleId: rule.id, name: rule.name };
    if (reason) line.discount.reason = reason;
    if (over) line.discount.overLimit = true;
    sheet = null;
    shop.changed();
  }

  function useManual(shop, index) {
    var reason = reasonOf(sheet.reason);
    var manual = { kind: sheet.kind };
    if (!mayManual(shop)) return note(HAND_ONLY + ' Nothing was changed.');
    if (sheet.kind === 'percent') {
      var percent = Number(String(sheet.percent).trim());
      if (!/^\d{1,2}$/.test(String(sheet.percent).trim()) || percent < 1 || percent > 99) return note('Type a percent from 1 to 99, or choose Free.');
      manual.percent = percent;
    } else if (sheet.kind === 'amount') {
      var cents = centsOf(sheet.amount);
      if (!cents) return note('Type how many dollars to take off.');
      manual.amountCents = cents;
    } else if (sheet.kind !== 'free') return note('Choose Percent, Dollars, or Free.');
    if (reason.length < 3 || reason.length > 200) return note('Type a reason of 3 to 200 letters.');
    shop.cart[index].discount = { manual: manual, name: MANUAL_NAMES[sheet.kind], reason: reason };
    sheet = null;
    shop.changed();
  }

  function owedTap(ctx, shop, ruleId) {
    var row = owedRows(shop).filter(function (one) { return one.ruleId === ruleId; })[0];
    if (!row) return;
    var sizes = owedChoices(shop, row);
    var made = owedMade(row) && shop.mayMake;
    if (!sizes.length && made) { pending = { ruleId: row.ruleId, name: row.name }; shop.openCustom(); return; }
    if (!sizes.length) {
      ctx.toast('bad', owedMade(row) ? 'Custom uniforms are not on at this school, so this cannot be rung up here.' : 'Nothing this covers is sold at this school now. Ask a discount manager.');
      return;
    }
    if (sizes.length === 1 && !made) { shop.add(sizes[0].itemId, sizes[0].variant, { ruleId: row.ruleId, name: row.name }); return; }
    sheet = { owed: row.ruleId };
  }

  function applyCode(shop) {
    var typed = String(shop.typedCode || '').trim().toUpperCase();
    codeNote = '';
    if (typed && !CODE.test(typed)) { codeNote = 'A promo code is 3 to 24 letters and numbers. Nothing was changed.'; return; }
    shop.setCode(typed);
    shop.changed();
  }

  function handle(act, el, ctx, shop) {
    if (!act || act.indexOf('pos-dc-') !== 0) return false;
    if (shop.frozen) return true;
    var id = (el && el.getAttribute && el.getAttribute('data-id')) || '';
    var index = Number(el && el.getAttribute ? el.getAttribute('data-index') : NaN);
    var was = sheet && !sheet.owed ? sheet.index : null;
    if (act === 'pos-dc-open') {
      if (discountable(shop, index)) { sheet = { index: index, kind: '', reason: '', percent: '', amount: '', over: false, message: '' }; want = 'open'; }
    } else if (act === 'pos-dc-close') sheet = null;
    else if (act === 'pos-dc-remove') {
      if (shop.cart[index] && shop.cart[index].discount) { delete shop.cart[index].discount; shop.changed(); }
    } else if (act === 'pos-dc-again') asked = null;
    else if (act === 'pos-dc-code') applyCode(shop);
    else if (act === 'pos-dc-code-off') { codeNote = ''; shop.setCode(''); shop.clearTyped(); shop.changed(); }
    else if (act === 'pos-dc-owed') { owedTap(ctx, shop, id); if (sheet && sheet.owed) want = 'open'; }
    else if (act === 'pos-dc-pick' || act === 'pos-dc-make') {
      var owed = owedRows(shop).filter(function (one) { return one.ruleId === id; })[0];
      var pick = owed && act === 'pos-dc-pick' ? owedChoices(shop, owed)[Number(el.getAttribute('data-at'))] : null;
      sheet = null;
      if (pick) shop.add(pick.itemId, pick.variant, { ruleId: owed.ruleId, name: owed.name });
      else if (owed && act === 'pos-dc-make' && shop.mayMake) { pending = { ruleId: owed.ruleId, name: owed.name }; shop.openCustom(); }
    } else if (!sheet || sheet.owed || !shop.cart[sheet.index]) return true;
    else if (act === 'pos-dc-kind') { sheet.kind = id; sheet.message = ''; want = 'kind'; }
    else if (act === 'pos-dc-quick') {
      sheet.reason = id;
      var box = typeof document !== 'undefined' && document.getElementById ? document.getElementById('pos-dc-reason') : null;
      if (box) box.value = id;
    } else if (act === 'pos-dc-rule') {
      var rule = fitting(shop, sheet.index).filter(function (one) { return one.id === id; })[0];
      if (rule) useRule(shop, sheet.index, rule);
    } else if (act === 'pos-dc-manual') useManual(shop, sheet.index);
    // The sheet of a line was closed, by Close or by a discount that went on. The cursor goes back to that line.
    if (was != null && !sheet) backTo = was;
    if (ctx && ctx.render) ctx.render();
    return true;
  }

  /** What is typed in the sheet is kept, so a redraw does not wipe it. Never draws the page again. */
  function onInput(target) {
    var id = target && target.id ? String(target.id) : '';
    if (id.indexOf('pos-dc-') !== 0) return false;
    if (!sheet || sheet.owed) return false;
    if (id === 'pos-dc-reason') sheet.reason = String(target.value || '');
    else if (id === 'pos-dc-percent') sheet.percent = String(target.value || '');
    else if (id === 'pos-dc-amount') sheet.amount = String(target.value || '');
    else if (id === 'pos-dc-over') sheet.over = !!target.checked;
    return false;
  }

  /** The owed discount for the custom item that was just built, once. */
  function takePending() {
    var mine = pending;
    pending = null;
    return mine;
  }

  /** The custom form was closed without an item, so nothing waits for one. */
  function dropPending() { pending = null; }

  root.CrmShopDiscountCart = {
    on: on, price: price, forSale: forSale, lineHtml: lineHtml, owedHtml: owedHtml, codeHtml: codeHtml, waitHtml: waitHtml, sheetHtml: sheetHtml,
    handle: handle, onInput: onInput, takePending: takePending, dropPending: dropPending, saleOver: saleOver, changed: changed, reset: reset,
    freeEmailOn: freeEmailOn, fits: fits,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
