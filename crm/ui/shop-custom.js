/*
 * Custom uniforms and belts: the order form, the family's payment, and the owner's price list.
 *
 * Every price comes from the server's list. The running total here is only so a family sees it
 * change. The server works it out again before anything is added to a cart or charged.
 *
 * The form keeps its own node. The page around it is drawn again on every tap, and mount() puts
 * the node back where the page left a <div data-shop-custom="name">, so nothing typed is lost.
 * The card boxes and the one-press-one-key rule are those of event-pay.js.
 */
(function (root) {
  var forms = {};
  var ids = 0;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
  /** "$199", and "$48.50" when there are cents. */
  function short(cents) { return money(cents).replace('.00', ''); }
  function day(value) {
    var date = new Date(String(value || '') + 'T12:00:00');
    return isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function said(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  /** Nothing came back, or the server fell over. What happened is not known. */
  function silent(res) { return !res || res.offline || !res.status || res.status >= 500; }

  /** Rows of one part of the price list, in order. */
  function rows(parts, product, part) {
    return (parts || []).filter(function (row) { return row.product === product && row.part === part && row.active !== false; });
  }
  function find(parts, product, part, code) { return rows(parts, product, part).filter(function (row) { return row.code === code; })[0] || null; }

  /** What is picked so far, in lines with prices. Keep the order of priceCustom in crm/src/shop-custom.ts. */
  function tally(parts, product, pick) {
    var lines = [];
    function line(label, row) { if (row) lines.push({ label: label, value: row.label, cents: row.priceCents }); }
    if (product === 'uniform') {
      var style = find(parts, product, 'style', pick.style);
      line('Uniform', style);
      if (style && style.white) line('Collar', find(parts, product, 'collar', pick.collar));
      line('Back lettering', find(parts, product, 'lettering', pick.lettering));
      line('Patches', find(parts, product, 'patch', pick.patch));
    } else {
      line('Belt', find(parts, product, 'base', 'belt'));
      line('Thread color', find(parts, product, 'thread', pick.thread));
      line('Rank patch', find(parts, product, 'rank', pick.rank));
    }
    return { lines: lines, cents: lines.reduce(function (sum, row) { return sum + row.cents; }, 0) };
  }

  /** Lines of an order: each choice, its price when it has one, and the totals when they are known. */
  function linesHtml(details, totals) {
    return '<dl class="sc-lines">' + details.map(function (row) {
      return '<div><dt>' + esc(row.label) + '<span>' + esc(row.value) + '</span></dt><dd>' + (row.cents == null ? '' : row.cents ? money(row.cents) : 'Included') + '</dd></div>';
    }).join('') + (totals ? '<div class="sc-sub"><dt>Price</dt><dd>' + money(totals.subtotalCents) + '</dd></div>' +
      '<div><dt>Sales tax' + (totals.taxRateMilli ? ' (' + Number((totals.taxRateMilli / 1000).toFixed(3)) + '%)' : '') + '</dt><dd>' + money(totals.taxCents) + '</dd></div>' +
      '<div class="sc-total"><dt>' + (totals.paid ? 'Total paid' : 'Total') + '</dt><dd>' + money(totals.totalCents) + '</dd></div>' : '') + '</dl>';
  }

  /**
   * ctx: {
   *   parts, wait, noReturns  from the server
   *   product                 'uniform' or 'belt'
   *   children, childId       the family's students, on the family page
   *   style, note             what a link already knows
   *   desk                    true at the register
   *   send(path, options)     → { status, body }, or null when no answer came
   *   add(item)               at the register: put it in the cart
   *   close(changed)
   * }
   */
  function open(name, ctx) {
    var pre = 'sc' + (ids += 1) + '-';
    var node = document.createElement('div');
    node.className = 'sc-form' + (ctx.desk ? ' sc-at-desk' : '');
    var kids = ctx.children || [];
    var st = {
      view: 'form', product: ctx.product || 'uniform', childId: ctx.childId || (kids.length === 1 ? kids[0].id : ''), busy: false, error: '', quote: null, config: null,
      methodId: '', key: '', polls: 0, timer: 0, missingSince: 0, told: '', agreed: false,
      pick: { style: ctx.style || '', size: ctx.size || '', collar: 'none', lettering: 'standard', champion: '', patch: 'none', thread: '', rank: 'none', beltSize: '', name: '', motto: '', ataNumber: '' },
    };
    var savedKey = 'shopCustomPay';
    /** How long a payment the server does not have yet is looked for. It can still be on its way after a reload. */
    var LOOK_MS = 25000;

    function box(what) { return node.querySelector('#' + pre + what); }
    function child() { return kids.filter(function (row) { return row.id === st.childId; })[0] || null; }
    function part(kind) { return rows(ctx.parts, st.product, kind); }

    /** One choice out of a few, as buttons a thumb can hit. */
    function choices(kind, title, help, wide) {
      var list = part(kind);
      return '<fieldset class="sc-set' + (wide ? ' wide' : '') + '"><legend>' + esc(title) + '</legend>' + (help ? '<p class="meta">' + esc(help) + '</p>' : '') + '<div class="sc-opts">' + list.map(function (row) {
        return '<label class="sc-opt"><input type="radio" name="' + pre + kind + '" id="' + pre + kind + '-' + esc(row.code) + '" data-pick="' + kind + '" value="' + esc(row.code) + '"' + (st.pick[kind] === row.code ? ' checked' : '') + '>' +
          '<span><strong>' + esc(row.label) + '</strong>' + (row.detail ? '<small>' + esc(row.detail) + '</small>' : '') + '</span>' +
          '<b>' + (row.priceCents ? (kind === 'style' ? '' : '+') + short(row.priceCents) : 'Included') + '</b></label>';
      }).join('') + '</div></fieldset>';
    }
    function text(field, title, help, max, area) {
      var id = pre + field;
      return '<label class="sc-text" for="' + id + '">' + title + (help ? '<small>' + esc(help) + '</small>' : '') +
        (area ? '<textarea id="' + id + '" data-pick="' + field + '" rows="3" maxlength="' + max + '">' + esc(st.pick[field]) + '</textarea>'
          : '<input id="' + id + '" data-pick="' + field + '" maxlength="' + max + '" autocomplete="off" value="' + esc(st.pick[field]) + '">') + '</label>';
    }
    var OPTIONAL = ' <span class="meta">(optional)</span>';

    function totalHtml() {
      var sum = tally(ctx.parts, st.product, st.pick);
      var ready = st.product === 'belt' || find(ctx.parts, 'uniform', 'style', st.pick.style);
      if (!ready) return '<p class="quiet">Choose a style to see the price.</p>';
      return '<dl class="sc-lines">' + sum.lines.map(function (row) {
        return '<div><dt>' + esc(row.label) + '<span>' + esc(row.value) + '</span></dt><dd>' + (row.cents ? money(row.cents) : 'Included') + '</dd></div>';
      }).join('') + '<div class="sc-total"><dt>Price before tax</dt><dd>' + money(sum.cents) + '</dd></div></dl>';
    }

    function kidHtml() {
      if (!kids.length) return '';
      var kid = child();
      return (kids.length > 1 ? '<fieldset class="sc-set"><legend>Who is it for?</legend><div class="sc-opts">' + kids.map(function (row) {
        return '<label class="sc-opt"><input type="radio" name="' + pre + 'child" id="' + pre + 'child-' + esc(row.id) + '" data-child="' + esc(row.id) + '"' + (row.id === st.childId ? ' checked' : '') + '><span><strong>' + esc(row.firstName) + '</strong><small>' + esc(row.schoolName) + '</small></span></label>';
      }).join('') + '</div></fieldset>' : '<p class="meta">For ' + esc(kids[0].firstName) + ', ' + esc(kids[0].schoolName) + '</p>') +
        (kid && kid.freeUniform && st.product === 'uniform' ? '<p class="note" role="note"><strong>A custom uniform comes free with a new ADP or Tiger Leaders membership.</strong> If ' + esc(kid.firstName) + ' has not had theirs yet, do not pay for it here. The front desk orders it at no charge.</p>' : '');
    }

    function formHtml() {
      var style = find(ctx.parts, 'uniform', 'style', st.pick.style);
      var fields;
      if (st.product === 'uniform') {
        fields = choices('style', 'Style') +
          '<label class="sc-text" for="' + pre + 'size">Size<small>' + (style ? 'Half sizes are only in the Flying Dragon.' : 'Choose a style first.') + '</small><select id="' + pre + 'size" data-pick="size"' + (style ? '' : ' disabled') + '><option value="">Choose…</option>' +
          ((style && style.sizes) || []).map(function (size) { return '<option' + (size === st.pick.size ? ' selected' : '') + '>' + esc(size) + '</option>'; }).join('') + '</select></label>' +
          (style && style.white ? choices('collar', 'Collar', 'Choose the team the student is on now.') : '') +
          choices('lettering', 'Back lettering') +
          (st.pick.lettering !== 'standard' ? text('champion', 'Champion details', 'The title, the year, and each event. All patches are for the same year and the same division.', 600, true) : '') +
          choices('patch', 'Extra patches', 'The LVLUP school patch comes on every uniform.');
      } else {
        fields = text('beltSize', 'Belt size', 'For example 4, or 280 cm. Not sure? Type the size of the belt worn now.', 40) +
          choices('thread', 'Thread color') + choices('rank', 'Rank patch');
      }
      return '<button type="button" class="textbtn sc-back" data-sc="close">‹ ' + (ctx.desk ? 'Back to the items' : 'Back to the shop') + '</button>' +
        (ctx.desk ? '<div class="chips sc-kinds">' + [['uniform', 'Uniform'], ['belt', 'Belt']].map(function (row) {
          return '<button type="button" class="chip' + (row[0] === st.product ? ' on' : '') + '" data-sc="kind" data-id="' + row[0] + '" aria-pressed="' + (row[0] === st.product) + '">' + row[1] + '</button>';
        }).join('') + '</div>' : '') +
        '<h1>' + (st.product === 'uniform' ? 'Custom uniform' : 'Custom belt') + '</h1>' +
        '<p class="lede">' + (ctx.desk ? 'Pick what the family wants. The price adds up as you go.' : 'Pick what you want and see the exact price. You pay for it here.') + '</p>' +
        '<div class="sc-cols"><div class="sc-fields">' + kidHtml() + fields +
        text('name', 'Name' + OPTIONAL, 'Type it exactly as it should look. It is sewn on just like this, capital letters too.', 60) +
        (st.product === 'belt' ? text('motto', 'Motto' + OPTIONAL, 'Type it exactly as it should look.', 200) : '') +
        text('ataNumber', 'ATA number' + OPTIONAL, '', 40) + '</div>' +
        '<aside class="sc-side"><div id="' + pre + 'total" aria-live="polite">' + totalHtml() + '</div>' +
        '<p class="meta">Takes about ' + esc(ctx.wait[st.product]) + '. ' + (ctx.desk ? 'Tell the family it cannot be returned or exchanged.' : esc(ctx.noReturns)) + '</p>' +
        '<div class="sc-bar">' + errorHtml() + '<strong id="' + pre + 'sum">' + sumText() + '</strong><button type="button" class="big primary" data-sc="next"' + (st.busy ? ' disabled' : '') + '>' + nextLabel() + '</button></div></aside></div>';
    }
    /** On a phone the price stays at the bottom while they choose. */
    function sumText() {
      var cents = tally(ctx.parts, st.product, st.pick).cents;
      return st.product === 'uniform' && !st.pick.style ? '' : money(cents) + ' <small>before tax</small>';
    }
    function nextLabel() { return st.busy ? 'One moment…' : ctx.desk ? 'Add to cart' : 'See the total and pay'; }
    function errorHtml() { return '<div class="sc-error">' + (st.error ? '<p class="note" role="alert">' + esc(st.error) + '</p>' : '') + '</div>'; }

    // The family's payment ------------------------------------------------------------------------

    function cardBoxes() {
      return '<div class="sc-card"><label for="' + pre + 'pan">Card number<input id="' + pre + 'pan" inputmode="numeric" autocomplete="cc-number" maxlength="23"></label>' +
        '<div class="sc-card-row"><label for="' + pre + 'exp">Expires<input id="' + pre + 'exp" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7"></label>' +
        '<label for="' + pre + 'cvv">Security code<input id="' + pre + 'cvv" inputmode="numeric" autocomplete="cc-csc" maxlength="4"></label>' +
        '<label for="' + pre + 'zip">Billing ZIP<input id="' + pre + 'zip" inputmode="numeric" autocomplete="postal-code" maxlength="10"></label></div>' +
        '<p class="meta">Your card goes straight to our card processor, Authorize.net. The school never sees or keeps the number.</p></div>';
    }
    function waysHtml() {
      var ways = st.quote.methods.slice();
      if (!ways.length) return st.config ? cardBoxes() : '<p class="note">Add a card on the Billing page first, then come back.</p>';
      return '<div class="sc-opts">' + ways.map(function (way) {
        return '<label class="sc-opt"><input type="radio" name="' + pre + 'way" data-way="' + esc(way.id) + '"' + (st.methodId === way.id ? ' checked' : '') + (way.expired ? ' disabled' : '') + '><span><strong>' + esc(way.label) + '</strong>' +
          (way.expired ? '<small>Expired</small>' : way.isDefault ? '<small>Your usual one</small>' : '') + '</span></label>';
      }).join('') + (st.config ? '<label class="sc-opt"><input type="radio" name="' + pre + 'way" data-way="new"' + (st.methodId === 'new' ? ' checked' : '') + '><span><strong>A different card</strong></span></label>' : '') + '</div>' +
        '<div id="' + pre + 'new">' + (st.methodId === 'new' ? cardBoxes() : '') + '</div>';
    }
    function payLabel() { return st.busy ? 'Paying… keep this page open' : 'Pay ' + money(st.quote.quote.totalCents); }

    function reviewHtml() {
      var q = st.quote;
      return '<button type="button" class="textbtn sc-back" data-sc="edit">‹ Change something</button><h1>Check your order</h1>' +
        '<p class="lede">' + esc(q.name) + ' for ' + esc((child() || {}).firstName) + ', ' + esc(q.schoolName) + '</p>' +
        '<div class="sc-cols"><div class="sc-fields">' + linesHtml(q.quote.details, q.quote) + '</div><aside class="sc-side">' +
        (q.payOnline
          ? '<h2>Pay with</h2><div id="' + pre + 'ways">' + waysHtml() + '</div><label class="sc-agree"><input type="checkbox" id="' + pre + 'agree"' + (st.agreed ? ' checked' : '') + '><span>' + esc(q.noReturns) + ' I checked the size, the spelling, and every choice.</span></label>' +
            errorHtml() + '<button type="button" class="big primary" id="' + pre + 'pay" data-sc="pay"' + (st.busy ? ' disabled' : '') + '>' + payLabel() + '</button>' +
            '<p class="meta">No card fee. The receipt with every choice is emailed to you. Pick it up at ' + esc(q.schoolName) + ' in about ' + esc(q.wait) + '.</p>'
          : '<p class="note" role="status">' + esc(q.message) + '</p><p class="meta">' + esc(q.noReturns) + '</p>') + '</aside></div>';
    }

    function doneHtml(body) {
      var o = body.order;
      var mail = body.receiptEmail;
      return '<div role="status"><h1>Paid. We have your order.</h1><p class="lede">' + esc(o.name) + (child() ? ' for ' + esc(child().firstName) : '') + '. It takes about ' + esc(body.wait) + '. You can follow it in the Pro Shop.</p></div>' +
        linesHtml(o.details, { subtotalCents: o.subtotalCents, taxCents: o.taxCents, totalCents: o.totalCents, paid: true }) +
        '<p class="meta">' + [o.methodLabel, day(o.paidOn), 'Receipt ' + o.invoiceNumber].filter(Boolean).map(esc).join(' · ') + '</p>' +
        (mail && mail.status === 'sent' ? '<p>We emailed the receipt' + (mail.to && mail.to.length ? ' to ' + esc(mail.to.join(' and ')) : '') + '.</p>' : '') +
        '<button type="button" class="big primary" data-sc="close">Back to the shop</button>';
    }

    var UNREACHED = 'We did not get an answer about your payment. Do not pay again yet.';
    function checkingHtml(message) {
      return '<h1>Your payment is being checked</h1><p class="note" role="status">' + esc(message) + '</p><p>This page looks again by itself.</p>' +
        '<button type="button" class="big primary" data-sc="look">Check again</button><button type="button" class="big" data-sc="close">Back to the shop</button>';
    }

    // ---------------------------------------------------------------------------------------------

    function show(view, html) {
      st.view = view;
      node.innerHTML = html;
    }
    function draw() {
      var focus = document.activeElement && node.contains(document.activeElement) ? document.activeElement.id : '';
      if (st.view === 'form') show('form', formHtml());
      else if (st.view === 'review') show('review', reviewHtml());
      if (focus) { var at = document.getElementById(focus); if (at) at.focus(); }
    }
    function top() { if (node.isConnected && node.scrollIntoView && (node.getBoundingClientRect().top < 0 || !ctx.desk)) node.scrollIntoView({ block: 'start' }); }
    /** Only the message and the button, so a typed card stays in its boxes. */
    function problem(message, at) {
      st.busy = false;
      st.error = message;
      var place = node.querySelector('.sc-error');
      if (place) place.innerHTML = message ? '<p class="note" role="alert">' + esc(message) + '</p>' : '';
      buttons();
      var target = (at && document.getElementById(at)) || place;
      if (message && target && target.focus && at) target.focus();
      else if (message && target && target.scrollIntoView) target.scrollIntoView({ block: 'nearest' });
    }
    function buttons() {
      var pay = box('pay');
      if (pay) { pay.disabled = st.busy; pay.textContent = payLabel(); }
      var next = node.querySelector('[data-sc="next"]');
      if (next) { next.disabled = st.busy; next.textContent = nextLabel(); }
    }

    /** The first thing still missing, and where it is. */
    function missing() {
      var p = st.pick;
      function first(kind) { return pre + kind + '-' + ((part(kind)[0] || {}).code || ''); }
      if (kids.length && !child()) return { text: 'Choose who it is for.', at: pre + 'child-' + kids[0].id };
      if (st.product === 'uniform') {
        if (!find(ctx.parts, 'uniform', 'style', p.style)) return { text: 'Choose a style.', at: first('style') };
        if (!p.size) return { text: 'Choose a size.', at: pre + 'size' };
        if (p.lettering !== 'standard' && !p.champion.trim()) return { text: 'Type the title, the year, and the events for the champion lettering.', at: pre + 'champion' };
      } else {
        if (!p.beltSize.trim()) return { text: 'Type the belt size.', at: pre + 'beltSize' };
        if (!p.thread) return { text: 'Choose a thread color.', at: first('thread') };
      }
      return null;
    }
    function order() { return { memberId: st.childId || undefined, product: st.product, choices: Object.assign({}, st.pick) }; }

    function next() {
      var gap = missing();
      if (gap) { problem(gap.text, gap.at); return; }
      st.busy = true;
      problemClear();
      if (ctx.desk) {
        ctx.send('/v1/pro-shop/custom', { method: 'POST', body: Object.assign(order(), { locationId: ctx.locationId }) }).then(function (res) {
          st.busy = false;
          if (res && res.status === 201 && res.body.item) { ctx.add(res.body.item); return; }
          problem(silent(res) ? 'No answer came back. Check the connection and try again.' : said(res, 'That could not be added.'));
        });
        return;
      }
      ctx.send('/v1/family/shop-custom/quote', { method: 'POST', body: order() }).then(function (res) {
        if (!res || res.status !== 200) { problem(silent(res) ? 'No answer came back. Check your connection and try again. Nothing was charged.' : said(res, 'The price could not be worked out.')); return; }
        st.quote = res.body;
        st.config = null;
        var usual = res.body.methods.filter(function (way) { return !way.expired; });
        st.methodId = ((usual.filter(function (way) { return way.isDefault; })[0] || usual[0]) || { id: 'new' }).id;
        return (res.body.payOnline ? ctx.send('/v1/family/shop-custom/config?school=' + encodeURIComponent(res.body.schoolId)) : Promise.resolve(null)).then(function (answer) {
          if (answer && answer.status === 200 && answer.body.ready) st.config = answer.body;
          st.busy = false;
          st.agreed = false;
          st.error = '';
          show('review', reviewHtml());
          top();
        });
      });
    }
    function problemClear() { st.error = ''; var place = node.querySelector('.sc-error'); if (place) place.innerHTML = ''; buttons(); }

    function remember(key) { st.key = key; try { key ? sessionStorage.setItem(savedKey, key) : sessionStorage.removeItem(savedKey); } catch (err) { /* private mode */ } }

    function pay() {
      if (st.busy || !st.quote) return;
      var cards = root.CrmEventPay;
      var typedCard = st.methodId === 'new';
      if (typedCard && !st.config) { problem('Add a card on the Billing page first, then come back.'); return; }
      var read = typedCard ? cards.readCard(pre) : {};
      if (read.problem) { problem(read.problem, read.at); return; }
      if (!box('agree').checked) { problem('Check the box above first.', pre + 'agree'); return; }
      st.busy = true;
      problemClear();
      (typedCard ? cards.cardToken(read.card, st.config) : Promise.resolve(null)).then(function (opaqueData) {
        // Saved before it is sent, so a lost answer can be looked up and a second press is the same payment.
        if (!st.key) remember(cards.newKey());
        return ctx.send('/v1/family/shop-custom/pay', { method: 'POST', body: Object.assign(order(), {
          key: st.key, agreed: true, expectedTotalCents: st.quote.quote.totalCents, methodId: typedCard ? undefined : st.methodId, opaqueData: opaqueData || undefined,
        }) }).then(function (res) { return silent(res) ? lookUp() : answered(res); });
      }, function (err) { problem(err.message + ' Nothing was charged.'); });
    }

    function answered(res) {
      var body = res.body || {};
      st.busy = false;
      if (body.status === 'paid') { remember(''); show('done', doneHtml(body)); st.changed = true; top(); return; }
      if (body.status === 'checking') { checking(body.message); return; }
      // A clear no. The next press is a new payment.
      remember('');
      if (body.quote) {
        // Only the lines. The message below draws the new total on the button, so a typed card stays in its boxes.
        st.quote.quote = body.quote;
        node.querySelector('.sc-fields').innerHTML = linesHtml(body.quote.details, body.quote);
      }
      if (st.view !== 'review') {
        st.error = said(res, 'That did not go through. Nothing was charged.');
        show('form', formHtml());
        return;
      }
      problem(said(res, 'That did not go through. Nothing was charged.'));
    }

    function lookUp() {
      var asked = st.key;
      clearTimeout(st.timer);
      return ctx.send('/v1/family/shop-custom/orders/' + asked).then(function (res) {
        // An older look that comes back after the answer did.
        if (st.key !== asked) return;
        if (res && res.body && res.body.status) { answered(res); return; }
        if (res && res.status === 404) {
          if (st.view === 'review') { problem('The connection dropped before we got an answer. Press Pay again. You will not be charged twice.'); return; }
          // This tab sent it, so "not here" can mean "not here yet". An empty form now could be paid a second time.
          st.missingSince = st.missingSince || Date.now();
          if (Date.now() - st.missingSince < LOOK_MS) { checking('We are looking for it now. This can take up to half a minute. Do not pay again.', 3000); return; }
          remember('');
          st.busy = false;
          st.error = 'No payment was found. Nothing was charged. You can order again.';
          show('form', formHtml());
          return;
        }
        checking(UNREACHED);
      });
    }
    /** `again` is how soon to look when the server does not have the payment yet. That ends by itself, so it is not counted. */
    function checking(message, again) {
      st.busy = false;
      // The shop says it too, once the family goes back there.
      st.changed = true;
      // Drawn once, so a screen reader hears it once and the buttons keep their place.
      if (st.view !== 'checking' || st.told !== message) show('checking', checkingHtml(message));
      st.told = message;
      clearTimeout(st.timer);
      if (again || (st.polls += 1) <= 8) st.timer = setTimeout(function () { if (st.view === 'checking' && st.key && forms[name] === self) lookUp(); }, again || 5000);
    }

    node.addEventListener('click', function (evt) {
      var button = evt.target.closest && evt.target.closest('[data-sc]');
      if (!button || button.disabled) return;
      evt.stopPropagation();
      var act = button.getAttribute('data-sc');
      if (act === 'next') next();
      else if (act === 'pay') pay();
      else if (act === 'kind' && !st.busy) { st.product = button.getAttribute('data-id'); st.error = ''; draw(); }
      else if (act === 'edit' && !st.busy) { st.error = ''; show('form', formHtml()); top(); }
      else if (act === 'look') { st.polls = 0; lookUp(); }
      else if (act === 'close' && !st.busy) { delete forms[name]; ctx.close(!!st.changed); }
    });
    function noted(evt) {
      var at = evt.target;
      if (at.getAttribute('data-child')) { st.childId = at.getAttribute('data-child'); draw(); return; }
      if (at.getAttribute('data-way')) { st.methodId = at.getAttribute('data-way'); var fresh = box('new'); if (fresh) fresh.innerHTML = st.methodId === 'new' ? cardBoxes() : ''; return; }
      if (at.id === pre + 'agree') { st.agreed = at.checked; return; }
      var kind = at.getAttribute('data-pick');
      if (!kind) return;
      st.pick[kind] = at.value;
      if (evt.type !== 'change') return;
      if (kind === 'style') {
        var style = find(ctx.parts, 'uniform', 'style', at.value);
        if (style && (style.sizes || []).indexOf(st.pick.size) < 0) st.pick.size = '';
        if (style && !style.white) st.pick.collar = 'none';
      }
      if (kind === 'style' || kind === 'lettering') draw();
      else { box('total').innerHTML = totalHtml(); box('sum').innerHTML = sumText(); }
    }
    node.addEventListener('input', noted);
    node.addEventListener('change', noted);

    var self = {
      node: node,
      paying: function () { return !!st.key || (st.view === 'review' && st.busy); },
    };
    forms[name] = self;
    // A payment this tab already sent comes first.
    if (!ctx.desk) { try { st.key = sessionStorage.getItem(savedKey) || ''; } catch (err) { st.key = ''; } }
    if (st.key) { show('checking', '<h1>Loading…</h1>'); lookUp(); } else { show('form', formHtml()); }
    return self;
  }

  /** Payments nobody has an answer about yet, at the very top of the shop. An older server does not send them. */
  function checkingCard(on) {
    return (on.checking || []).map(function (row) {
      return '<div class="sc-checking" role="status"><strong>Your payment is being checked. Do not pay again.</strong>' +
        '<span>' + [row.name + (row.firstName ? ' for ' + row.firstName : ''), row.totalCents == null ? '' : money(row.totalCents), day(row.orderedOn)].filter(Boolean).map(esc).join(' · ') + '</span></div>';
    }).join('');
  }

  /** What the family sees at the top of the shop. `on` is the answer of GET /v1/family/shop-custom. */
  function shopCard(on) {
    var from = Math.min.apply(null, rows(on.parts, 'uniform', 'style').map(function (row) { return row.priceCents; }));
    var belt = find(on.parts, 'belt', 'base', 'belt');
    // A family whose student left, or moved to Go Ninja, still follows what it paid for.
    return (!(on.children || []).length ? '' : '<section class="sc-shop" aria-label="Custom uniforms and belts"><div><h2>Custom uniforms and belts</h2><p>Pick every detail, see the exact price, and pay here.</p></div><div class="sc-doors">' +
      (isFinite(from) ? '<button type="button" class="sc-door" data-act="custom-open" data-id="uniform"><strong>Custom uniform</strong><span>From ' + short(from) + '</span></button>' : '') +
      (belt ? '<button type="button" class="sc-door" data-act="custom-open" data-id="belt"><strong>Custom belt</strong><span>' + short(belt.priceCents) + '</span></button>' : '') + '</div></section>') +
      ((on.orders || []).length ? '<section class="sc-mine" aria-label="Your custom orders"><h2>Your custom orders</h2>' + on.orders.map(function (row) {
        return '<details><summary><span><strong>' + esc(row.name) + (row.firstName ? ' for ' + esc(row.firstName) : '') + '</strong><small>' + esc(row.variant) + ' · ' + esc(day(row.orderedOn)) + '</small></span><b>' + esc(row.statusText) + '</b></summary>' + linesHtml(row.details) + '</details>';
      }).join('') + '</section>' : '');
  }

  // The owner's price list --------------------------------------------------------------------------

  var PART = { style: 'Uniform styles', collar: 'Collars', lettering: 'Back lettering', patch: 'Extra patches', base: 'Belt', thread: 'Thread colors', rank: 'Rank patches' };

  /** ctx: { list, send, saved(body), toast(kind, text) } */
  function prices(name, ctx) {
    var node = document.createElement('div');
    node.className = 'sc-prices';
    var list = ctx.list;
    function draw() {
      var last = '';
      node.innerHTML = '<p class="meta">These are the prices on the order form, at the register and on the family page. An order already paid does not change.</p>' + list.map(function (row, at) {
        var head = row.part === last ? '' : '<h4>' + esc(PART[row.part] || row.part) + '</h4>';
        last = row.part;
        var always = row.code === 'none' || row.code === 'standard' || row.part === 'base';
        return head + '<div class="sc-price" data-at="' + at + '"><span><strong>' + esc(row.label) + '</strong>' + (row.detail ? '<small>' + esc(row.detail) + '</small>' : '') + '</span>' +
          '<label>Price<input inputmode="decimal" value="' + (row.priceCents / 100).toFixed(2) + '" aria-label="Price of ' + esc(row.label) + '"></label>' +
          (always ? '<span class="meta">Always offered</span>' : '<label class="sc-on"><input type="checkbox"' + (row.active ? ' checked' : '') + '> Offered</label>') +
          '<button type="button" class="big" data-sc-save="' + at + '">Save</button></div>';
      }).join('');
    }
    node.addEventListener('click', function (evt) {
      var button = evt.target.closest && evt.target.closest('[data-sc-save]');
      if (!button) return;
      evt.stopPropagation();
      var row = list[Number(button.getAttribute('data-sc-save'))];
      var line = button.closest('.sc-price');
      var typedPrice = line.querySelector('input').value.replace(/[$,\s]/g, '');
      if (!/^\d{1,4}(\.\d{1,2})?$/.test(typedPrice)) { ctx.toast('bad', 'Enter a price in dollars.'); return; }
      var tick = line.querySelector('input[type="checkbox"]');
      button.disabled = true;
      ctx.send('/v1/pro-shop/custom/prices', { method: 'POST', body: { product: row.product, part: row.part, code: row.code, priceCents: Math.round(Number(typedPrice) * 100), active: tick ? tick.checked : true } }).then(function (res) {
        button.disabled = false;
        if (!res || !res.body || !res.body.saved) { ctx.toast('bad', silent(res) ? 'Not saved. Check the connection and try again.' : said(res, 'Not saved.')); return; }
        // Only this row, so a price being typed in another one stays.
        list = res.body.list;
        ctx.saved(res.body);
        ctx.toast('ok', row.label + ' is saved.');
      });
    });
    draw();
    forms[name] = { node: node };
  }

  /** Put every open form back in its place after the page was drawn again. */
  function mount(doc) {
    var hosts = doc && doc.querySelectorAll ? doc.querySelectorAll('[data-shop-custom]') : [];
    Array.prototype.forEach.call(hosts, function (host) {
      var form = forms[host.getAttribute('data-shop-custom')];
      if (form && form.node.parentNode !== host) { host.innerHTML = ''; host.appendChild(form.node); }
    });
  }

  root.CrmShopCustom = {
    open: open, prices: prices, mount: mount, shopCard: shopCard, checkingCard: checkingCard, linesHtml: linesHtml, tally: tally,
    isOpen: function (name) { return !!forms[name]; }, drop: function (name) { delete forms[name]; },
    /** Another file's node that also has to outlive a redraw. */
    keep: function (name, node) { forms[name] = { node: node }; },
    /** The open form has a payment on its way, or one with no answer yet. A new form in its place would hide that. */
    paying: function (name) { return !!(forms[name] && forms[name].paying && forms[name].paying()); },
    /** A payment from this tab whose answer never came. */
    pending: function () { try { return !!sessionStorage.getItem('shopCustomPay'); } catch (err) { return false; } },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
