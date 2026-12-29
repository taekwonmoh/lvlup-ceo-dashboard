/*
 * Pay for an event on its public link, with no login.
 *
 * The card goes from this page straight to Authorize.net (Accept.js), which gives back a token
 * that works once. Only the token is sent to the CRM. The server prices it, holds the spot, and
 * charges. This page says "paid" only when the server does.
 *
 * One press of Pay has one key, saved in this tab before anything is sent. If the answer is lost,
 * the page asks what happened to that key, and pressing Pay again uses the same key, so the card
 * is never charged twice.
 */
(function (root) {
  // Card details are typed here, so an API named in the link is never trusted.
  var APIS = ['https://lvlup-crm-api-prod.mike-moh.workers.dev', 'https://lvlup-crm-api.mike-moh.workers.dev'];
  // This page never says to call. The four LVLUP schools share one text number, so say which school.
  var SCHOOLS = { waunakee: 'LVLUP Waunakee', eastmad: 'LVLUP East Madison', verona: 'LVLUP Verona', deforest: 'LVLUP DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona' };

  function trusted(api) { return APIS.indexOf(api) >= 0 || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(api); }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
  function el(id) { return document.getElementById(id); }
  function typed(id) { var node = el(id); return node ? String(node.value || '').trim() : ''; }

  function textSchool(locationId) {
    var name = SCHOOLS[locationId];
    if (!name) return 'ask your school';
    return 'text ' + (locationId.indexOf('goninja') === 0 ? '(608) 200-5253' : '(608) 200-2480') + ' and say it is for ' + name;
  }

  // Who is coming, one box for each child. The free form and the pay form both use these.
  // way: { pre: what the ids start with, act: the attribute its buttons use, name, age, max }
  function kidId(way, what, i) { return way.pre + what + (i ? '-' + (i + 1) : ''); }
  function kidRows(kids, way) {
    var many = kids.length > 1;
    return kids.map(function (kid, i) {
      var name = kidId(way, 'child', i);
      var age = kidId(way, 'age', i);
      var boxes = '<label for="' + name + '">' + (many ? 'Name' : way.name) + '<input id="' + name + '" autocomplete="off" maxlength="60" value="' + esc(kid.name) + '"></label>' +
        '<label for="' + age + '"><span>' + (many ? 'Age' : way.age) + '</span><input id="' + age + '" inputmode="numeric" maxlength="2" autocomplete="off" value="' + esc(kid.age) + '"></label>';
      return many ? '<fieldset class="kid"><legend>Child ' + (i + 1) + '</legend>' + boxes + '<button type="button" class="text" ' + way.act + '="drop-child" data-i="' + i + '">Take child ' + (i + 1) + ' off</button></fieldset>' : boxes;
    }).join('') + (kids.length < way.max ? '<button type="button" class="big" ' + way.act + '="add-child">Add another child</button>'
      : way.max > 1 ? '<p class="quiet">One sign-up can bring ' + way.max + ' children. Sign up the others after this one.</p>' : '');
  }
  /** What is typed now. A box that is not on the page keeps what it had. */
  function readKids(kids, way) {
    return kids.map(function (kid, i) {
      return el(kidId(way, 'child', i)) ? { name: typed(kidId(way, 'child', i)).replace(/\s+/g, ' '), age: typed(kidId(way, 'age', i)) } : kid;
    });
  }
  /** Several children each need a name and an age, and nobody is listed twice. */
  function kidProblem(kids, way) {
    if (kids.length < 2) return null;
    for (var i = 0; i < kids.length; i += 1) {
      if (kids[i].name.length < 2) return { text: 'Enter the name of child ' + (i + 1) + '.', at: kidId(way, 'child', i) };
      if (!/^\d{1,2}$/.test(kids[i].age) || Number(kids[i].age) < 2) return { text: 'Enter the age of child ' + (i + 1) + '.', at: kidId(way, 'age', i) };
      for (var j = 0; j < i; j += 1) {
        if (kids[j].name.toLowerCase() === kids[i].name.toLowerCase()) return { text: kids[i].name + ' is listed twice. Add a last name if they are two children.', at: kidId(way, 'child', i) };
      }
    }
    return null;
  }

  function newKey() {
    var bytes = new Uint8Array(18);
    root.crypto.getRandomValues(bytes);
    return Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function loadAccept(environment) {
    return new Promise(function (resolve, reject) {
      if (root.CrmAcceptReady) { resolve(root.CrmAcceptReady); return; }
      var script = document.createElement('script');
      script.src = environment === 'live' ? 'https://js.authorize.net/v1/Accept.js' : 'https://jstest.authorize.net/v1/Accept.js';
      script.charset = 'utf-8';
      script.onload = function () {
        // Accept.js loads a second script. Until that one is in, dispatchData only returns an error.
        var stub = root.Accept && root.Accept.dispatchData;
        var tries = 0;
        (function check() {
          if (root.Accept && root.Accept.dispatchData !== stub) { root.CrmAcceptReady = root.Accept; resolve(root.Accept); return; }
          if ((tries += 1) > 100) { reject(new Error('The card form did not load.')); return; }
          setTimeout(check, 100);
        })();
      };
      script.onerror = function () { reject(new Error('The card form did not load.')); };
      document.head.appendChild(script);
    });
  }

  /** What was typed for a tournament before Back, by event. Never the card, and gone when the page is closed. */
  var drafts = {};

  /** The card as Accept.js wants it, or what is wrong with it. `pre` is what the ids of the boxes start with. */
  function readCard(pre) {
    pre = pre || 'ep-';
    var number = typed(pre + 'pan').replace(/[ -]/g, '');
    var date = typed(pre + 'exp').match(/^(\d{1,2})\s*\/?\s*(\d{2}|\d{4})$/);
    var month = date ? ('0' + date[1]).slice(-2) : '';
    var year = date ? (date[2].length === 2 ? '20' + date[2] : date[2]) : '';
    if (!/^\d{12,19}$/.test(number)) return { problem: 'Enter the card number.', at: pre + 'pan' };
    if (!date || Number(month) < 1 || Number(month) > 12) return { problem: 'Enter the expiration date as MM/YY.', at: pre + 'exp' };
    if (!/^\d{3,4}$/.test(typed(pre + 'cvv'))) return { problem: 'Enter the security code.', at: pre + 'cvv' };
    if (!/^\d{5}(-\d{4})?$/.test(typed(pre + 'zip'))) return { problem: 'Enter the billing ZIP code.', at: pre + 'zip' };
    return { card: { cardNumber: number, month: month, year: year, cardCode: typed(pre + 'cvv'), zip: typed(pre + 'zip') } };
  }

  /** The card, straight to Authorize.net. What comes back works once. */
  function cardToken(card, config) {
    return loadAccept(config.environment).then(function (Accept) {
      return new Promise(function (resolve, reject) {
        Accept.dispatchData({ authData: { clientKey: config.clientKey, apiLoginID: config.apiLoginId }, cardData: card }, function (out) {
          if (out && out.messages && out.messages.resultCode === 'Ok' && out.opaqueData) { resolve(out.opaqueData); return; }
          var first = out && out.messages && out.messages.message && out.messages.message[0];
          var code = first ? first.code : '';
          reject(new Error({ E_WC_05: 'That card number is not right.', E_WC_06: 'The expiration date is not right.', E_WC_07: 'The expiration date is not right.', E_WC_08: 'The card has expired.', E_WC_15: 'The security code is not right.' }[code] || 'The card could not be read. Check it and try again.'));
        });
      });
    });
  }

  /**
   * ctx: { app, api, model, when, school, note, fieldsHtml(), readFields(), missingField(), answers(), calendar() or null, back(), waitlist() }
   * Returns false when this page may not take a card.
   */
  function open(ctx) {
    if (!trusted(ctx.api)) return false;
    var m = ctx.model;
    var base = ctx.api + '/v1/public/events/' + encodeURIComponent(m.slug);
    var saved = 'eventPay:' + m.slug;
    var st = { tierId: '', promo: '', quote: null, config: null, busy: false, error: '', key: '', view: 'loading', polls: 0, noPrice: '', short: 0, who: {}, kids: [{ name: '', age: '' }] };
    var way = { pre: 'ep-', act: 'data-ep', name: 'Name', age: 'Age <span class="meta">(optional)</span>', max: m.maxChildren || 1 };
    var tiers = (m.tiers || []).filter(function (tier) { return !tier.memberOnly; });
    var turn = 0;
    var WHO = ['ep-name', 'ep-email', 'ep-phone', 'ep-born', 'ep-school'];
    // A tournament has a price for each person, from the belt and the events. The server works it out.
    var tourney = m.tournament || null;
    st.pick = blankPick();
    if (drafts[m.slug]) { Object.assign(st, drafts[m.slug]); st.pick = Object.assign(blankPick(), st.pick, { view: null }); }
    function blankPick() { return { rank: '', group: '', events: [], package: false, size: '', view: null }; }
    function groupOf() { return st.pick.view && st.pick.view.groups.filter(function (one) { return one.key === st.pick.group; })[0]; }
    function dayWords(day) { return day ? new Date(day + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : ''; }
    /** The belt decides the group. What was checked stays when this group may enter it too. */
    function settle() {
      var view = st.pick.view, had = view.groups.some(function (one) { return one.key === st.pick.group; });
      if (!had || (st.pick.moved && view.suggested)) st.pick.group = view.suggested || '';
      st.pick.moved = false;
      keepShared();
    }
    function keepShared() {
      var view = st.pick.view, group = groupOf();
      st.pick.events = group ? st.pick.events.filter(function (one) { return group.included.concat(group.extras).indexOf(one) >= 0; }) : [];
      if (!group || !view.package || group.packageCents == null) st.pick.package = false;
    }
    /** Said before the total, because it is not in the price of the event. */
    function feeWords(view, group) {
      var fee = view.fee;
      if (!fee || (fee.when === 'extras' && group.extras.every(function (key) { return group.addOn && group.addOn.events.indexOf(key) >= 0; }))) return '';
      // One for each person, with the first event. More events, or a change later, never add a second one.
      return '<p class="meta">' + (fee.when === 'extras' ? (fee.per === 'event' ? 'Each extra event also adds a ' : 'With one or more extra events there is also one ') : fee.per === 'event' ? 'Each event also adds a ' : 'Each person pays one ') +
        money(fee.cents) + ' ' + esc(fee.name.replace(/^[A-Z](?=[a-z])/, function (first) { return first.toLowerCase(); })) + (fee.when !== 'extras' && fee.per !== 'event' ? '. It is added once, with the first event.' : '.') + (fee.keep ? ' It is not refundable.' : '') + '</p>';
    }
    function entryOf() { return { group: st.pick.group, events: st.pick.events, package: st.pick.package, jerseySize: st.pick.size || null }; }

    function remember(key) { st.key = key; try { key ? sessionStorage.setItem(saved, key) : sessionStorage.removeItem(saved); } catch (err) { /* private mode */ } }
    function remembered() { try { return sessionStorage.getItem(saved) || ''; } catch (err) { return ''; } }

    var UNREACHED = 'We could not reach the school to see if your payment went through. Do not pay again yet.';

    /** null when no answer came back at all. */
    function call(path, body) {
      return fetch(base + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers: { accept: 'application/json' } })
        .then(function (res) { return res.json().then(function (json) { return { status: res.status, body: json || {} }; }); })
        .catch(function () { return null; });
    }
    function said(res, fallback) { return (res && res.body.error && res.body.error.message) || fallback; }
    /** Nothing came back, or the server fell over. Either way, what happened is not known. */
    function silent(res) { return !res || res.status >= 500; }

    function page(inner) {
      ctx.app.innerHTML = '<article class="event-page" data-step="pay" data-live="1"><div class="event-body">' + inner + '</div></article>';
    }

    function priceHtml() {
      var q = st.quote;
      if (st.noPrice) return '<p class="note" role="alert">' + st.noPrice + '</p><button type="button" class="big" data-ep="price">Try again</button>';
      if (st.short) return '<p class="note" role="alert">Only ' + (st.short === 1 ? '1 spot is' : st.short + ' spots are') + ' left. Take a child off to sign up.</p>';
      if (!q && tourney && !st.asking) return '<p class="quiet" role="status">' + (!st.pick.rank ? 'Pick the belt to see the events.' : st.pick.wants || 'Check the events to see the total.') + '</p>';
      if (!q) return '<p class="quiet" role="status">' + (tiers.length && !st.tierId ? 'Choose a price option to see the total.' : 'Getting the price…') + '</p>';
      return '<dl class="ep-lines">' + priceLines(q, m.title) +
        (q.discountCents ? '<dt>' + esc(q.promoLabel || 'Promo code') + '</dt><dd>−' + money(q.discountCents) + '</dd>' : '') +
        (q.feeCents ? '<dt>Card fee</dt><dd>' + money(q.feeCents) + '</dd>' : '') +
        '<dt class="ep-total">Total</dt><dd class="ep-total">' + money(q.totalCents) + '</dd></dl>' +
        (q.promoError ? '<p class="note">' + esc(q.promoError) + '</p>' : '');
    }
    /** One line for each part of a tournament price. Everything else is one line. */
    function priceLines(q, name) {
      var n = (q.people || []).length;
      var entry = n && q.people[0].entry;
      return entry ? entry.lines.map(function (line, i) { return '<dt>' + esc(line.label) + (i ? '' : coversHtml(entry)) + '</dt><dd>' + money(line.cents) + '</dd>'; }).join('')
        : '<dt>' + esc(q.tierName || name) + (n > 1 ? ', ' + n + ' children at ' + money(q.people[0].listCents) + ' each' : '') + '</dt><dd>' + money(q.subtotalCents) + '</dd>';
    }
    /** What the first line is for. Every extra event has a line of its own. */
    function coversHtml(entry) {
      var own = (entry.eventNames || []).filter(function (name) {
        return !entry.lines.some(function (line) { return line.label === 'Extra event: ' + name || line.label === 'Extra event: ' + name + ', both dates' || (/^Add-on: /.test(line.label) && line.label.replace(/^Add-on: |, both dates$/g, '').split(', ').indexOf(name) >= 0); });
      });
      var words = [own.length ? 'For ' + own.join(', ') + '.' : '', entry.jerseySize ? 'Jersey: ' + entry.jerseySize + '.' : ''].filter(Boolean).join(' ');
      return words ? '<small>' + esc(words) + '</small>' : '';
    }
    /** The events this belt may enter. */
    function picksHtml() {
      var view = st.pick.view;
      if (!view) return '';
      var group = view.groups.filter(function (one) { return one.key === st.pick.group; })[0];
      if (!view.groups.length) return '<p class="note">There is no group for this belt in this tournament. You can ' + textSchool(m.locationId) + '.</p>';
      return (view.groups.length > 1 || !group ? '<label for="ep-group">Group<select id="ep-group"><option value="">Choose…</option>' + view.groups.map(function (one) {
        return '<option value="' + esc(one.key) + '"' + (one === group ? ' selected' : '') + '>' + esc(one.name) + ', ' + money(one.oneCents) + '</option>';
      }).join('') + '</select></label>' : '<p class="meta">' + esc(group.name) + ', ' + money(group.oneCents) + '</p>') +
        (!group ? '' : '<fieldset class="ep-events"><legend>Events</legend>' + view.events.filter(function (event) { return group.included.concat(group.extras).indexOf(event.key) >= 0; }).map(function (event) {
          var extra = group.extras.indexOf(event.key) >= 0;
          return '<label class="check"><input type="checkbox" data-ep-event="' + esc(event.key) + '"' + (st.pick.events.indexOf(event.key) >= 0 ? ' checked' : '') + '><span>' + esc(event.name) + ' <span class="meta">' + (!extra ? 'In the price' : group.addOn && group.addOn.events.indexOf(event.key) >= 0 ? 'Add-on, ' + money(st.pick.package ? group.addOn.packageCents : group.addOn.oneCents) + ' for one or all' : '+' + money(st.pick.package ? view.extraPackageCents : view.extraCents)) + '</span></span></label>';
        }).join('') + '</fieldset>' + feeWords(view, group) +
        (view.package && group.packageCents != null ? '<label class="check"><input type="checkbox" id="ep-package"' + (st.pick.package ? ' checked' : '') + '><span>' + esc(view.package.name) + ', ' + money(group.packageCents) + ' <span class="meta">Also signs you up for ' + esc(view.package.otherDate.name) + (view.package.otherDate.startsOn ? ' on ' + esc(dayWords(view.package.otherDate.startsOn)) : '') + (view.package.jersey ? '. Free jersey' : '') + '. No refund after the first tournament.</span></span></label>' : '') +
        (st.pick.package && view.package && view.package.jersey ? '<label for="ep-size">Jersey size<select id="ep-size"><option value="">Choose…</option>' + view.package.sizes.map(function (one) { return '<option' + (one === st.pick.size ? ' selected' : '') + '>' + esc(one) + '</option>'; }).join('') + '</select></label>' : ''));
    }
    function whoHtml() {
      if (!tourney) return '';
      return '<label for="ep-born">Birth date<input id="ep-born" type="date"' + kept('ep-born') + '></label>' +
        '<label for="ep-school">Martial arts school<input id="ep-school" maxlength="80" autocomplete="off"' + kept('ep-school') + '></label>' +
        '<label for="ep-rank">Belt<select id="ep-rank"><option value="">Choose…</option>' + (tourney.belts || []).map(function (one) {
          return '<option value="' + esc(one.key) + '"' + (one.key === st.pick.rank ? ' selected' : '') + '>' + esc(one.name) + '</option>';
        }).join('') + '</select></label><div id="ep-picks">' + picksHtml() + '</div>';
    }
    function drawPicks(focus) {
      var box = el('ep-picks');
      if (box) box.innerHTML = picksHtml();
      var node = focus && document.querySelector(focus);
      if (node) node.focus();
    }
    function payLabel() {
      if (st.busy) return 'Paying… keep this page open';
      return !st.quote ? 'Pay' : st.quote.totalCents ? 'Pay ' + money(st.quote.totalCents) : 'Sign up';
    }
    /** Only the price, the message, and the button change, so a typed card is never copied out of its boxes. */
    function refresh() {
      if (st.view !== 'form') return;
      el('ep-price').innerHTML = priceHtml();
      var now = el('ep-now');
      if (now) { now.hidden = !st.quote; now.textContent = st.quote ? 'Total ' + money(st.quote.totalCents) : ''; }
      el('ep-card').hidden = !!st.quote && !st.quote.totalCents;
      el('ep-error').innerHTML = st.error ? '<p class="note" role="alert">' + st.error + '</p>' : '';
      var button = el('ep-pay');
      button.textContent = payLabel();
      button.disabled = st.busy || !st.quote || !!st.quote.promoError;
    }
    function problem(html, at) {
      st.busy = false;
      st.error = html;
      refresh();
      var node = (at && el(at)) || el('ep-error');
      if (!node) return;
      if (at) node.focus(); else node.scrollIntoView({ block: 'center' });
    }

    function tierHtml() {
      return tiers.length ? '<label for="ep-tier">Price option<select id="ep-tier"><option value="">Choose…</option>' + tiers.map(function (tier) {
        return '<option value="' + esc(tier.id) + '"' + (tier.id === st.tierId ? ' selected' : '') + '>' + esc(tier.name) + ', ' + money(tier.amountCents) + '</option>';
      }).join('') + '</select></label>' : '';
    }
    /** Staff can change the options while this page is open. The server always sends today's. */
    function useTiers(next) {
      if (!Array.isArray(next)) return;
      var same = JSON.stringify(next.map(line)) === JSON.stringify(tiers.map(line));
      function line(tier) { return [tier.id, tier.name, Number(tier.amountCents)]; }
      if (same) return;
      tiers = next;
      if (!tiers.some(function (tier) { return tier.id === st.tierId; })) st.tierId = '';
      var box = el('ep-tiers');
      if (box) box.innerHTML = tierHtml();
    }

    function loadPrice() {
      var mine = (turn += 1);
      st.quote = null;
      st.noPrice = '';
      st.short = 0;
      refresh();
      if (tiers.length && !st.tierId) return Promise.resolve();
      var asks = { tierId: st.tierId || null, promoCode: st.promo || null, people: st.kids.length > 1 ? st.kids.length : undefined };
      if (tourney) {
        var group = st.pick.view && st.pick.view.groups.filter(function (one) { return one.key === st.pick.group; })[0];
        st.pick.wants = group && st.pick.events.length && st.pick.package && st.pick.view.package.jersey && !st.pick.size ? 'Choose a jersey size to see the total.' : '';
        if (st.pick.rank) asks.rank = st.pick.rank;
        if (group && st.pick.events.length && !st.pick.wants) asks.entry = entryOf();
        else if (st.pick.view) { st.asking = false; refresh(); return Promise.resolve(); }
        st.asking = !!st.pick.rank;
        refresh();
      }
      return call('/pay-quote', asks).then(function (res) {
        if (mine !== turn) return;
        st.asking = false;
        if (silent(res)) { st.noPrice = 'We could not reach the school, so there is no price yet. Check your connection.'; refresh(); return; }
        useTiers(res.body.tiers);
        if (res.status !== 200) {
          problem(esc(said(res, 'The price could not be loaded.')));
          // Every option was taken out: there is one price now.
          if (res.body.tiers && !tiers.length) return loadPrice();
          return;
        }
        if (res.body.full) { full(); return; }
        if (res.body.short) { st.short = Number(res.body.short); refresh(); return; }
        if (tourney && res.body.tournament) {
          var first = !st.pick.view;
          st.pick.view = res.body.tournament;
          if (first) {
            settle();
            drawPicks();
            // Something was checked before Back, or before another belt was picked.
            if (st.pick.events.length) return loadPrice();
          }
        }
        st.quote = res.body.quote;
        refresh();
      });
    }

    /** What they typed, so a payment that did not go through does not make them start over. Never the card. */
    function keepWho() { st.kids = readKids(st.kids, way); WHO.forEach(function (id) { if (el(id)) st.who[id] = typed(id); }); }
    function kept(id) { return ' value="' + esc(st.who[id] || '') + '"'; }

    /** Say something on the form, going back to it first when another page is up. */
    function backToForm(html) {
      if (st.view === 'form') { problem(html); return Promise.resolve(); }
      if (!st.config) return begin(html);
      form();
      problem(html);
      return loadPrice();
    }

    function form() {
      st.view = 'form';
      page('<button type="button" class="text" data-ep="back">Back</button><h1>Sign up and pay</h1>' +
        '<p class="when">' + esc(m.title) + '</p><p class="meta">' + esc(ctx.when) + '</p><p class="where">' + esc(ctx.school) + '</p>' +
        (ctx.note ? '<p class="note" role="status">' + esc(ctx.note) + '</p>' : '') +
        '<div id="ep-tiers">' + tierHtml() + '</div>' +
        '<h2>' + (tourney ? 'Who is competing' : 'Who is coming') + '</h2>' +
        '<div id="ep-kids">' + (tourney ? '<label for="ep-child">Name<input id="ep-child" autocomplete="off" maxlength="60" value="' + esc(st.kids[0].name) + '"></label>' : kidRows(st.kids, way)) + '</div>' +
        whoHtml() +
        ctx.fieldsHtml() +
        '<h2>Parent or guardian</h2>' +
        '<label for="ep-name">Your name<input id="ep-name" autocomplete="name" maxlength="60"' + kept('ep-name') + '></label>' +
        '<label for="ep-email">Email<input id="ep-email" type="email" autocomplete="email"' + kept('ep-email') + '></label>' +
        '<label for="ep-phone"><span>Phone <span class="meta">(optional)</span></span><input id="ep-phone" type="tel" autocomplete="tel"' + kept('ep-phone') + '></label>' +
        (tourney ? '<p id="ep-now" class="ep-now" aria-hidden="true" hidden></p>' : '') +
        '<h2>Payment</h2>' +
        '<label for="ep-promo"><span>Promo code <span class="meta">(optional)</span></span><span class="ep-promo"><input id="ep-promo" autocomplete="off" maxlength="40" value="' + esc(st.promo) + '"><button type="button" class="big" data-ep="promo">Apply</button></span></label>' +
        '<div id="ep-price" aria-live="polite"></div>' +
        '<div id="ep-card"><label for="ep-pan">Card number<input id="ep-pan" inputmode="numeric" autocomplete="cc-number" maxlength="23"></label>' +
        '<div class="ep-row"><label for="ep-exp">Expires<input id="ep-exp" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7"></label>' +
        '<label for="ep-cvv">Security code<input id="ep-cvv" inputmode="numeric" autocomplete="cc-csc" maxlength="4"></label>' +
        '<label for="ep-zip">Billing ZIP<input id="ep-zip" inputmode="numeric" autocomplete="postal-code" maxlength="10"></label></div>' +
        '<p class="quiet">Your card goes straight to our card processor, Authorize.net. The school never sees or keeps the number.</p></div>' +
        '<div id="ep-error"></div>' +
        '<button type="button" class="big primary" id="ep-pay" data-ep="pay"></button>' +
        '<p class="quiet">' + (tourney ? 'LVLUP students sign up in the member app.' : 'Members can sign up at the member price in the member app.') + ' Questions? You can ' + textSchool(m.locationId) + '.</p>');
      refresh();
    }

    function pay() {
      if (st.busy || !st.quote) return;
      ctx.readFields();
      keepWho();
      if (st.kids.length === 1 && st.kids[0].name.length < 2) { problem('Enter the name of the person who is ' + (tourney ? 'competing.' : 'coming.'), 'ep-child'); return; }
      if (tourney && !typed('ep-born')) { problem('Enter the birth date.', 'ep-born'); return; }
      if (tourney && typed('ep-school').length < 2) { problem('Enter the martial arts school.', 'ep-school'); return; }
      var kid = tourney ? null : kidProblem(st.kids, way);
      if (kid) { problem(esc(kid.text), kid.at); return; }
      var missing = ctx.missingField();
      if (missing) { problem(esc(missing) + ' is needed.'); return; }
      if (typed('ep-name').length < 2) { problem('Enter your name.', 'ep-name'); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(typed('ep-email'))) { problem('Enter your email address.', 'ep-email'); return; }
      if (typed('ep-promo').toLowerCase() !== st.promo.toLowerCase()) { applyPromo(); return; }
      var free = !st.quote.totalCents;
      var read = free ? {} : readCard();
      if (read.problem) { problem(read.problem, read.at); return; }
      var total = st.quote.totalCents;
      st.busy = true;
      st.error = '';
      refresh();
      (free ? Promise.resolve(null) : token(read.card)).then(function (opaqueData) {
        // Saved before it is sent, so a lost answer can be looked up.
        if (!st.key) remember(newKey());
        return call('/pay', {
          key: st.key, expectedTotalCents: total, name: typed('ep-name'), email: typed('ep-email'), phone: typed('ep-phone'),
          child: st.kids[0].name, age: st.kids[0].age, children: st.kids.length > 1 ? st.kids : undefined, tierId: st.tierId || null, promoCode: st.promo || null, formData: ctx.answers(), opaqueData: opaqueData,
          birthDate: tourney ? typed('ep-born') : undefined, school: tourney ? typed('ep-school') : undefined, rank: tourney ? st.pick.rank : undefined, entry: tourney ? entryOf() : undefined,
        }).then(function (res) { return res && res.status < 500 ? answered(res) : lookUp(); });
      }, function (err) { problem(esc(err.message) + ' Nothing was charged.'); });
    }

    function token(card) { return cardToken(card, st.config); }

    function answered(res) {
      var body = res.body;
      if (body.status === 'paid') { done(body); return; }
      if (body.status === 'checking') { checking(body.message); return; }
      // A clear no. The next press is a new payment.
      remember('');
      if (body.error && body.error.code === 'event_full') {
        if (st.kids.length < 2) { full(); return; }
        // There may be room for some of them. The price says so, or that it is full.
        backToForm(esc(said(res, '')));
        loadPrice();
        return;
      }
      if (body.quote) st.quote = body.quote;
      useTiers(body.tiers);
      backToForm(esc(said(res, 'That did not go through. Nothing was charged.')));
      if (body.tiers) loadPrice();
    }

    /** The answer never came. Ask what happened before anybody presses Pay again. */
    function lookUp() {
      return call('/orders/' + st.key).then(function (res) {
        if (st.view === 'left') return;
        if (res && res.body.status) { answered(res); return; }
        if (res && res.status === 404) { backToForm('The connection dropped before we got an answer. Press Pay again. You will not be charged twice.'); return; }
        checking(UNREACHED);
      });
    }

    function checking(message) {
      if (st.view === 'form') keepWho();
      st.view = 'checking';
      st.busy = false;
      page('<h1>Your payment is being checked</h1><p class="when">' + esc(m.title) + '</p><p class="note" role="status">' + esc(message) + '</p>' +
        '<p>This page looks again by itself. You can also ' + textSchool(m.locationId) + '.</p>' +
        '<button type="button" class="big primary" data-ep="look">Check again</button><button type="button" class="big" data-ep="back">Back to the event</button>');
      if ((st.polls += 1) <= 8) setTimeout(function () { if (st.view === 'checking' && st.key) lookUp(); }, 5000);
    }

    // What the server says happened to the email. Nothing when it does not say.
    function mailed(mail) {
      if (!mail) return '';
      if (mail.status === 'sent') return mail.to && mail.to.length ? 'We sent an email to ' + mail.to.join(' and ') + '.' : 'We sent an email about it.';
      if (mail.status === 'later') return 'The email about it did not go out yet. We will try again.';
      return mail.status === 'bounced' ? 'Your email address does not work, so no email was sent.' : '';
    }

    function done(body) {
      st.view = 'done';
      delete drafts[m.slug];
      var r = body.receipt;
      page('<div role="status"><p class="kicker">' + (body.charged ? 'Paid' : 'Signed up') + '</p><h1>' + esc(r.people.map(function (p) { return p.name; }).join(', ')) + (r.people.length === 1 ? ' is' : ' are') + ' signed up</h1></div>' +
        '<p class="when">' + esc(r.eventName) + '</p><p>' + esc(ctx.when) + '</p><p class="where">' + esc(ctx.school) + '</p>' +
        (r.people.length === 1 && r.people[0].entry ? '<p>' + esc(r.people[0].entry.eventNames.join(', ')) + '</p>' : '') +
        (r.secondDate ? '<p>Also signed up for ' + esc(r.secondDate.name) + (r.secondDate.startsOn ? ' on ' + esc(dayWords(r.secondDate.startsOn)) : '') + '.' + (r.people[0].entry && r.people[0].entry.jerseySize ? ' Free jersey: ' + esc(r.people[0].entry.jerseySize) + '.' : '') + '</p>' : '') +
        '<h2>Receipt</h2><dl class="ep-lines">' + (r.people.length > 1 ? r.people.map(function (p) { return '<dt>' + esc(p.name) + '</dt><dd>' + money(p.amountCents) + '</dd>'; }).join('') : priceLines(r, r.eventName)) +
        (r.discountCents ? '<dt>' + esc(r.promoLabel || 'Promo code') + '</dt><dd>−' + money(r.discountCents) + '</dd>' : '') +
        (r.feeCents ? '<dt>Card fee</dt><dd>' + money(r.feeCents) + '</dd>' : '') +
        '<dt class="ep-total">' + (body.charged ? 'Total paid' : 'Total') + '</dt><dd class="ep-total">' + money(r.totalCents) + '</dd></dl>' +
        '<p class="meta">' + [r.methodLabel, r.paidOn ? new Date(r.paidOn + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '', 'Receipt ' + r.invoiceNumber].filter(Boolean).map(esc).join(' · ') + '</p>' +
        (mailed(body.confirmation) ? '<p>' + esc(mailed(body.confirmation)) + '</p>' : '') +
        '<p class="quiet">Keep a copy: print this page or take a picture of it. To cancel, ' + textSchool(m.locationId) + '.</p>' +
        '<button type="button" class="big primary" data-ep="print">Print or save</button>' +
        (ctx.calendar ? '<button type="button" class="big" data-ep="calendar">Add to calendar</button>' : '') +
        '<button type="button" class="big" data-ep="another">Sign up someone else</button>');
    }

    function full() {
      st.view = 'full';
      page('<h1>This event is full</h1><p class="when">' + esc(m.title) + '</p><p>Nothing was charged. You can join the waitlist, which is free, and the school will contact you if a spot opens.</p>' +
        '<button type="button" class="big primary" data-ep="waitlist">Join the waitlist</button><button type="button" class="big" data-ep="back">Back to the event</button>');
    }

    function applyPromo() { st.promo = typed('ep-promo'); st.error = ''; loadPrice(); }

    /** `html` is what to say on the form once it is up. */
    function begin(html) {
      st.view = 'loading';
      page('<h1>Loading…</h1>');
      return call('/pay-config').then(function (res) {
        if (st.view === 'left') return;
        if (silent(res)) {
          st.view = 'offline';
          st.say = html || '';
          page('<button type="button" class="text" data-ep="back">Back</button><h1>We could not reach the school</h1>' +
            '<p role="status">' + (st.key ? '' : 'Nothing was charged. ') + 'Check your connection and try again, or ' + textSchool(m.locationId) + '.</p><button type="button" class="big primary" data-ep="again">Try again</button>');
          return;
        }
        if (!res.body.ready) {
          st.view = 'closed';
          page('<button type="button" class="text" data-ep="back">Back</button><h1>Paying online is not available</h1>' + (html ? '<p class="note" role="alert">' + html + '</p>' : '') + '<p>To sign up, ' + textSchool(m.locationId) + '.</p>');
          return;
        }
        st.config = res.body;
        form();
        if (html) problem(html);
        return loadPrice();
      });
    }

    /** Only the boxes for the children are drawn again, so a typed card stays where it is. */
    function kidsNow(next, at) {
      if (st.busy) return;
      st.kids = next;
      st.error = '';
      el('ep-kids').innerHTML = kidRows(st.kids, way);
      var box = el(kidId(way, 'child', at));
      if (box) box.focus();
      loadPrice();
    }

    ctx.app.onclick = function (evt) {
      var node = evt.target.closest('[data-ep]');
      if (!node || node.disabled) return;
      var act = node.getAttribute('data-ep');
      if (act === 'pay') pay();
      else if (act === 'promo') applyPromo();
      else if (act === 'add-child') { keepWho(); kidsNow(st.kids.concat([{ name: '', age: '' }]), st.kids.length); }
      else if (act === 'drop-child') { keepWho(); kidsNow(st.kids.filter(function (_, i) { return i !== Number(node.getAttribute('data-i')); }), 0); }
      else if (act === 'look') { st.polls = 0; lookUp(); }
      else if (act === 'price') loadPrice();
      else if (act === 'again') begin(st.say);
      else if (act === 'print') root.print();
      else if (act === 'calendar') ctx.calendar();
      else if (act === 'another') { remember(''); st.promo = ''; st.tierId = ''; st.error = ''; st.who = {}; st.kids = [{ name: '', age: '' }]; st.pick = blankPick(); begin(); }
      else if (act === 'back' && !st.busy) {
        if (tourney && st.view === 'form') { keepWho(); st.promo = typed('ep-promo'); ctx.readFields(); }
        if (tourney) drafts[m.slug] = { who: st.who, kids: st.kids, pick: st.pick, tierId: st.tierId, promo: st.promo };
        st.view = 'left';
        ctx.back();
      }
      else if (act === 'waitlist') ctx.waitlist();
    };
    ctx.app.onchange = function (evt) {
      if (evt.target.id === 'ep-tier') { st.tierId = evt.target.value; st.error = ''; loadPrice(); }
      if (!tourney) return;
      var event = evt.target.getAttribute('data-ep-event');
      if (evt.target.id === 'ep-rank') { st.pick.rank = evt.target.value; st.pick.view = null; st.pick.moved = true; drawPicks(); }
      else if (evt.target.id === 'ep-group') { st.pick.group = evt.target.value; keepShared(); drawPicks('#ep-group'); }
      else if (evt.target.id === 'ep-package') { st.pick.package = evt.target.checked; drawPicks('#ep-package'); }
      else if (evt.target.id === 'ep-size') st.pick.size = evt.target.value;
      else if (event) st.pick.events = st.pick.events.filter(function (one) { return one !== event; }).concat(evt.target.checked ? [event] : []);
      else return;
      st.error = '';
      loadPrice();
    };

    // Coming back to a payment that was already sent from this tab.
    st.key = remembered();
    if (!st.key) { begin(); return true; }
    page('<h1>Loading…</h1>');
    lookBack();
    return true;

    function lookBack() {
      call('/orders/' + st.key).then(function (res) {
        if (res && res.body.status) { answered(res); return; }
        // Only a clear "no such payment" lets go of the key.
        if (!res || res.status !== 404) { checking(UNREACHED); return; }
        remember('');
        begin();
      });
    }
  }

  root.CrmEventPay = { open: open, newKey: newKey, readCard: readCard, cardToken: cardToken, trusted: trusted, textSchool: textSchool, kidRows: kidRows, readKids: readKids, kidProblem: kidProblem, pending: function (slug) { try { return !!sessionStorage.getItem('eventPay:' + slug); } catch (err) { return false; } } };
})(typeof globalThis !== 'undefined' ? globalThis : this);
