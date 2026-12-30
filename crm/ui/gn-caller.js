/* Book for a family (the page was "Book for a caller"): a family on the phone, at the desk or who wrote to us,
 * one or more children, their dates, and the card.
 * The price comes from the server and is never worked out here. The card goes from this page straight
 * to Authorize.net. One press of the payment button has one key, kept in this tab before it is sent,
 * so a lost answer is looked up and a card is never charged twice. Only the key is kept, never a name
 * and never the card. */
(function (root) {
  var SAVED = 'campPay';
  var CHECKING = 'This payment is being checked. Do not charge again.';
  var UNREACHED = 'We could not reach the CRM to see if this payment went through. Do not charge again yet.';
  var KINDS = [['summer_week', 'Camp weeks'], ['no_school_day', 'No-school days'], ['parent_night_out', 'Night Out'], ['movement_academy', 'Movement Academy']];
  /** The page this one was opened from, and goes back to. */
  function tabName(ctx) { return ctx.ui.tab === 'nights' || ctx.ui.tab === 'academy' ? ctx.ui.tab : 'camps'; }
  function tabOf(kind) { return kind === 'parent_night_out' ? 'nights' : kind === 'movement_academy' ? 'academy' : 'camps'; }
  var B = null;    // the booking on this page. It stays while somebody looks at another page
  var timer = 0;

  function kit() { return root.CrmGnKid; }
  function camps() { return root.CrmCampsDesk; }
  function desk() { return root.CrmGnBooking; }
  function el(id) { return root.document.getElementById(id); }
  function text(value) { return String(value == null ? '' : value).trim(); }

  function pending() { try { return JSON.parse(root.sessionStorage.getItem(SAVED) || 'null'); } catch (err) { return null; } }
  function remember(b) { try { if (b) root.sessionStorage.setItem(SAVED, JSON.stringify({ key: b.key, locationId: b.place })); else root.sessionStorage.removeItem(SAVED); } catch (err) { /* private mode */ } }

  /** A booking of weekly classes says "class" where camps and nights say "date". */
  function classesOnly(ctx) {
    var kinds = [];
    B.kids.forEach(function (kid) { kid.dates.forEach(function (id) { var s = camps().find(ctx, id); if (s) kinds.push(s.kind); }); });
    return kinds.length ? kinds.every(function (kind) { return kind === 'movement_academy'; }) : B.tab === 'movement_academy';
  }
  function dateWord(ctx) { return classesOnly(ctx) ? 'class' : 'date'; }
  function newKid(n) { return { ref: 'k' + n, q: '', hits: null, finding: false, findBad: '', found: null, typed: false, more: false, v: { noAllergies: false }, dates: [] }; }
  function blank(ctx) {
    var ids = desk().places(ctx);
    return { place: ids.length === 1 ? ids[0] : '', tab: ctx.kinds[0], buyer: {}, kids: [newKid(1)], count: 1, special: null, told: false, way: 'phone', quote: null, pricing: false, noPrice: '', key: '', step: 'form', busy: false, error: '', at: '', cards: 1, polls: 0, turn: 0, sent: false, refusal: null, looking: false, back: false, done: null };
  }

  /** Opens the page. `first` may name a date or a student to start with. */
  function start(ctx, first) {
    if (!B || B.step === 'done') B = blank(ctx);
    if (B.step === 'form' && !B.busy) {
      var s = first.sessionId ? camps().find(ctx, first.sessionId) : null;
      if (s && !B.kids[0].dates.length && s.signUp === 'open' && (!B.place || B.place === s.locationId)) { B.place = s.locationId; B.tab = s.kind; B.kids[0].dates = [s.id]; }
      if (first.memberId) useStudent(ctx, first.memberId);
      price(ctx);
    }
    ctx.go('#' + tabName(ctx) + '/book');
  }
  /** From a student's page: the name comes from Find, like everywhere. */
  function useStudent(ctx, memberId) {
    var name = ctx.nameOf ? ctx.nameOf(memberId) : '';
    var kid = B.kids.filter(function (one) { return !one.found && !one.typed; })[0];
    if (!name || B.kids.some(function (one) { return one.found && one.found.memberId === memberId; })) return;
    if (!kid) { B.count += 1; kid = newKid(B.count); B.kids.push(kid); }
    onFile(kid, { memberId: memberId, kidId: null, first: name.split(' ')[0], last: name.split(' ').slice(1).join(' '), age: null, parentName: '', school: '' });
    kid.q = '';
  }
  /** What the parent said on the phone about this child. It does not depend on which name is on file. */
  var SAID = ['allergies', 'emergencyName', 'emergencyPhone', 'pickName', 'pickPhone', 'noName', 'noNote'];
  /**
   * This row is a child on file now. The name and the age come from the file. Everything else that was typed
   * stays, and its part is open, so the desk sees what goes along.
   */
  function onFile(kid, found) {
    kid.found = found;
    ['first', 'last', 'birthDate', 'age'].forEach(function (key) { delete kid.v[key]; });
    kid.more = !!kid.v.noAllergies || SAID.some(function (key) { return !!text(kid.v[key]); });
  }

  /* ---- the price ---- */
  function childBody(kid, complete) {
    var out = { ref: kid.ref, sessionIds: kid.dates.slice() };
    if (kid.found) { if (kid.found.kidId) out.kidId = kid.found.kidId; else out.memberId = kid.found.memberId; }
    else {
      if (complete || (text(kid.v.first) && text(kid.v.last))) { out.first = text(kid.v.first); out.last = text(kid.v.last); }
      if (kid.v.birthDate) out.birthDate = kid.v.birthDate; else if (/^\d{1,2}$/.test(text(kid.v.age))) out.age = Number(text(kid.v.age));
    }
    if (B.special) {
      var amount = Math.round(Number(text(B.special.dollars).replace(/[$,]/g, '')) * 100);
      // Only for the price on the page: the reason is asked for before anybody pays.
      var why = text(B.special.reason) || (complete ? '' : 'Not written yet');
      if (B.special.how === 'cents') { if (amount > 0) out.special = { cents: amount, reason: why }; }
      else if (/^\d{1,2}$/.test(text(B.special.percent)) && Number(B.special.percent) > 0) out.special = { percentOff: Number(B.special.percent), reason: why };
    }
    if (complete) {
      var care = {};
      if (kid.v.noAllergies) care.noAllergies = true; else if (text(kid.v.allergies)) care.allergies = text(kid.v.allergies);
      if (text(kid.v.emergencyName)) care.emergencyName = text(kid.v.emergencyName);
      if (text(kid.v.emergencyPhone)) care.emergencyPhone = text(kid.v.emergencyPhone);
      if (text(kid.v.pickName)) care.pickup = [{ name: text(kid.v.pickName), phone: text(kid.v.pickPhone), relation: '' }];
      if (text(kid.v.noName)) care.mayNot = [{ name: text(kid.v.noName), note: text(kid.v.noNote) }];
      if (Object.keys(care).length) out.care = care;
    }
    return out;
  }
  function body(complete) {
    return { locationId: B.place, buyer: { name: text(B.buyer.name), email: text(B.buyer.email), phone: text(B.buyer.phone) }, children: B.kids.filter(function (kid) { return complete || kid.dates.length; }).map(function (kid) { return childBody(kid, complete); }) };
  }
  function price(ctx, later) {
    var b = B;
    root.clearTimeout(timer);
    var turn = b.turn += 1;
    b.noPrice = '';
    if (!b.place || !b.kids.some(function (kid) { return kid.dates.length; })) { b.quote = null; b.pricing = false; return; }
    b.pricing = true;
    var ask = function () {
      ctx.api('/v1/goninja/orders/quote', { method: 'POST', body: body(false) }).then(function (res) {
        if (B !== b || b.turn !== turn) return;
        b.pricing = false;
        if (res && res.ok && res.body && res.body.totalCents != null) b.quote = res.body;
        else {
          b.quote = null;
          b.noPrice = kit().silent(res) ? 'The price did not load. Check the internet.' : kit().said(res, 'The price did not load.').replace(/ ?Nothing was charged\.( (?:Call|Text) us at [^.]*\.)?$/, '');
          if (kit().codeOf(res) === 'full' || kit().codeOf(res) === 'not_open') kit().stale('sessions|');
        }
        ctx.render();
      });
    };
    if (later) timer = root.setTimeout(ask, 500); else ask();
  }

  /* ---- the form ---- */
  function wrong(ctx, id) { return B.error && B.at === id ? '<span class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(B.error) + '</span></span>' : ''; }
  /** How the family reached us. It only changes the line under it. Nothing about it is sent or saved. */
  var WAYS = {
    phone: ['On the phone', 'They are on the phone. Read them the total before you take the card.'],
    desk: ['At the desk', 'They are here. Show them the total before you take the card.'],
    wrote: ['By email or text', 'Never ask for a card number by email or text. Call them for the card, or send them the booking link on goninja.net.']
  };
  function wayHtml(ctx) {
    return '<div class="gn-seg" role="group" aria-label="How they reached us">' + Object.keys(WAYS).map(function (way) {
      return '<button type="button" id="gc-way-' + way + '" data-act="gc-way" data-way="' + way + '" class="' + (way === B.way ? 'on' : '') + '" aria-pressed="' + (way === B.way) + '"' + (B.busy ? ' disabled' : '') + '>' + WAYS[way][0] + '</button>';
    }).join('') + '</div><p class="gn-quiet" id="gc-way-words">' + WAYS[B.way || 'phone'][1] + '</p>';
  }
  function box(ctx, id, label, value, attrs) {
    return '<label for="gc-' + id + '">' + label + '<input id="gc-' + id + '" data-fresh autocomplete="off" value="' + ctx.esc(value == null ? '' : value) + '"' + (attrs || ' maxlength="80"') + (B.busy ? ' disabled' : '') + '>' + wrong(ctx, 'gc-' + id) + '</label>';
  }
  function tick(ctx, id, on, words) { return '<label class="gn-tick"><input type="checkbox" id="gc-' + id + '" data-fresh' + (on ? ' checked' : '') + (B.busy ? ' disabled' : '') + '> <span>' + words + '</span></label>' + wrong(ctx, 'gc-' + id); }

  function kidHtml(ctx, kid, n) {
    var k = kit();
    var v = kid.v;
    var id = kid.ref + '-';
    var head = '<div class="gn-prog-head"><h2>' + (B.kids.length > 1 ? 'Child ' + (n + 1) : 'The child') + '</h2>' + (B.kids.length > 1 ? k.button(ctx, 'gc-drop', 'Remove<span class="gn-sr"> child ' + (n + 1) + '</span>', { 'data-ref': kid.ref, disabled: B.busy }, 'textbtn') : '') + '</div>';
    if (!kid.found && !kid.typed) {
      return '<section class="gn-card">' + head + '<label for="gc-' + id + 'find">Name<input id="gc-' + id + 'find" data-fresh type="search" autocomplete="off" maxlength="80" placeholder="First or last name" value="' + ctx.esc(kid.q) + '">' + wrong(ctx, 'gc-' + id + 'find') + '</label><div aria-live="polite">' +
        (kid.findBad ? '<p class="gn-wrong">' + ctx.icon('alert') + '<span>' + ctx.esc(kid.findBad) + '</span></p>' : kid.finding ? '<p class="gn-quiet">Looking.</p>' : kid.hits && !kid.hits.length ? '<p class="gn-quiet">Nobody with this name yet.</p>' : text(kid.q).length < 2 ? '<p class="gn-quiet">Students and kids from other camps show here.</p>' : '') +
        (kid.hits && kid.hits.length ? '<div class="gn-people">' + kid.hits.map(function (hit, i) {
          return k.button(ctx, 'gc-use', '<strong>' + ctx.esc(k.titled(hit)) + '</strong><span>' + ctx.esc([hit.parentName ? 'Parent: ' + hit.parentName : '', hit.school].filter(Boolean).join(' · ')) + '</span>', { 'data-ref': kid.ref, 'data-at': i }, 'gn-person');
        }).join('') + '</div>' : '') + '</div>' + k.button(ctx, 'gc-new', 'A new child', { id: 'gc-' + id + 'new', 'data-ref': kid.ref }, 'big') + '</section>';
    }
    var who = kid.found ? '<div class="gn-chosen"><span class="gn-row-words"><strong>' + ctx.esc(k.titled(kid.found)) + '</strong><span class="gn-quiet">' + ctx.esc(['On file', kid.found.parentName ? 'Parent: ' + kid.found.parentName : '', kid.found.school].filter(Boolean).join(' · ')) + '</span></span>' + k.button(ctx, 'gc-again', 'Change', { 'data-ref': kid.ref, disabled: B.busy }, 'textbtn') + '</div>'
      : '<div class="gn-two">' + box(ctx, id + 'first', 'First name', v.first, ' maxlength="40"') + box(ctx, id + 'last', 'Last name', v.last, ' maxlength="40"') + '</div><div class="gn-two">' + box(ctx, id + 'birthDate', 'Birthday', v.birthDate, ' type="date"') + box(ctx, id + 'age', 'Or age', v.age, ' type="text" inputmode="numeric" maxlength="2"') + '</div>' + k.button(ctx, 'gc-again', 'Look for a child on file', { 'data-ref': kid.ref, disabled: B.busy }, 'textbtn');
    var care = '<label for="gc-' + id + 'allergies">' + (kid.found ? 'A new allergy or medical note' : 'Allergies and medical') + '<textarea id="gc-' + id + 'allergies" data-fresh rows="2" maxlength="500"' + (v.noAllergies || B.busy ? ' disabled' : '') + '>' + ctx.esc(v.allergies || '') + '</textarea></label>' + (kid.found && !v.noAllergies ? '' : tick(ctx, id + 'noAllergies', v.noAllergies, 'The parent says: no allergies.')) +
      '<div class="gn-two">' + box(ctx, id + 'emergencyName', 'Emergency contact', v.emergencyName) + box(ctx, id + 'emergencyPhone', 'Their phone', v.emergencyPhone, ' type="tel" inputmode="tel" maxlength="30"') + '</div><div class="gn-two">' +
      box(ctx, id + 'pickName', 'Who else can pick up', v.pickName) + box(ctx, id + 'pickPhone', 'Their phone', v.pickPhone, ' type="tel" inputmode="tel" maxlength="30"') + '</div><div class="gn-two">' + box(ctx, id + 'noName', 'Who may NOT pick up <small>First and last name</small>', v.noName) + box(ctx, id + 'noNote', 'Why, if they say', v.noNote, ' maxlength="200"') + '</div>';
    return '<section class="gn-card">' + head + who + youngHtml(ctx, kid) + creditHtml(ctx, kid) + datesHtml(ctx, kid) + (kid.found && !kid.more ? k.button(ctx, 'gc-more', 'Add an allergy or a pickup person', { 'data-ref': kid.ref }, 'textbtn') : '<h3>Allergies and pickup</h3><p class="gn-quiet">' + (kid.found ? 'What is on file stays. This is added.' : 'No time right now? Leave it empty. The family gets a private page for it, and the list says “' + k.NOTHING + '” until then.') + '</p>' + care) + '</section>';
  }
  /** The first day this child is booked for, and how old the child is then. The desk may book a younger child: this only says so. */
  function youngWords(ctx, kid) {
    var chosen = kid.dates.map(function (id) { return camps().find(ctx, id); }).filter(Boolean).sort(function (a, b) { return a.from.localeCompare(b.from); });
    var say = function (from, ages, minAge) { return kit().youngWords(text(kid.found ? kid.found.first : kid.v.first), kid.found ? kid.found.birthDate : kid.v.birthDate, kid.found ? kid.found.age : kid.v.age, from, ages, minAge); };
    // A class has its own ages. Each one the child is outside of is said.
    var classes = chosen.filter(function (s) { return s.kind === 'movement_academy'; }).map(function (s) { return say(s.from, camps().agesOf(s)); }).filter(Boolean);
    var other = chosen.filter(function (s) { return s.kind !== 'movement_academy'; });
    // Summer Camp books from 6. A no-school day or a night in the same booking still needs 7.
    var floor = other.length && other.every(function (s) { return s.kind === 'summer_week'; }) ? 6 : 7;
    return [other.length || !chosen.length ? say(other.length ? other[0].from : ctx.today, null, floor) : ''].concat(classes).filter(function (words, i, all) { return words && all.indexOf(words) === i; }).join(' ');
  }
  function youngHtml(ctx, kid) { return '<p class="gn-quiet" id="gc-' + kid.ref + '-young" aria-live="polite">' + ctx.esc(youngWords(ctx, kid)) + '</p>'; }
  /** A child with a free credit needs no card for that date. */
  function creditHtml(ctx, kid) {
    return kid.found && desk().creditsFor ? desk().creditsFor(ctx, kid.found).map(function (one) {
      return '<p class="gn-rule ask"><strong>' + ctx.esc(kid.found.first) + ' has a free credit</strong>' + ctx.esc(one.words) + ' ' + kit().button(ctx, 'gb-credit', 'Use it, no card', { id: 'gb-credit-c-' + one.id, 'data-id': one.id }, 'textbtn') + '</p>';
    }).join('') : '';
  }
  function datesHtml(ctx, kid) {
    var row = camps().data(ctx);
    var classPage = tabName(ctx) === 'academy';
    if (!row.body) return row.state === 'error' ? kit().errorHtml(ctx, row.message, 'cd-retry') : '<p class="quiet" role="status">Loading the ' + (classPage ? 'classes' : 'dates') + '.</p>';
    var kinds = KINDS.filter(function (kind) { return desk().datesOf(ctx, B.place, kind[0]).length; });
    if (!kinds.length) return '<p class="gn-missing">There are no ' + (classPage ? 'classes' : 'dates') + ' at this location yet.</p>';
    if (!kinds.some(function (kind) { return kind[0] === B.tab; })) B.tab = kinds[0][0];
    var list = desk().datesOf(ctx, B.place, B.tab);
    var others = kid.dates.filter(function (id) { return !list.some(function (s) { return s.id === id; }); }).length;
    return '<h3 id="gc-' + kid.ref + '-dates" tabindex="-1">' + (B.tab === 'movement_academy' ? 'Classes' : 'Dates') + '</h3>' + wrong(ctx, 'gc-' + kid.ref + '-dates') + (kinds.length > 1 ? '<div class="gn-seg" role="group" aria-label="Program">' + kinds.map(function (kind) {
      return '<button type="button" id="gc-tab-' + kid.ref + '-' + kind[0] + '" data-act="gc-tab" data-kind="' + kind[0] + '" class="' + (kind[0] === B.tab ? 'on' : '') + '" aria-pressed="' + (kind[0] === B.tab) + '">' + kind[1] + '</button>';
    }).join('') + '</div>' : '') + '<div class="gn-ticks">' + list.map(function (s) {
      var on = kid.dates.indexOf(s.id) >= 0;
      var full = s.signUp !== 'open' && !on;
      return '<label class="gn-tick gn-date-tick' + (on ? ' on' : '') + (full ? ' full' : '') + '"><input type="checkbox" id="gc-' + kid.ref + '-date-' + s.id + '" data-fresh' + (on ? ' checked' : '') + (full || B.busy ? ' disabled' : '') + '><span class="gn-row-words"><strong>' + ctx.esc(s.name) + '</strong><span class="gn-quiet">' + camps().dates(s) + (s.kind === 'movement_academy' ? ' · ' + ctx.esc(camps().classLine(s)) : '') + ' · ' + (s.signUp === 'open' ? kit().plural(s.left, 'spot') + ' left' : 'Full') + (s.priceCents != null ? ' · ' + ctx.money(s.priceCents) : ' · No price yet') + '</span></span></label>';
    }).join('') + '</div>' + (others ? '<p class="gn-quiet">And ' + kit().plural(others, 'other date') + ' under another program. All of them are in the total.</p>' : '');
  }

  function specialHtml(ctx) {
    var may = (desk().bodyOf(ctx, B.place) || { may: {} }).may;
    var s = B.special;
    if (!s) return '<h2>Did we promise another price?</h2>' + kit().button(ctx, 'gc-special', 'Give a special price', { id: 'gc-special', disabled: B.busy }, 'textbtn');
    return '<div class="gn-special"><div class="gn-prog-head"><h2>Special price</h2>' + kit().button(ctx, 'gc-special-off', 'Take it away', { disabled: B.busy }, 'textbtn') + '</div>' +
      (may.special ? '<div class="gn-seg" role="group" aria-label="Kind of price"><button type="button" data-act="gc-how" data-how="percent" class="' + (s.how === 'percent' ? 'on' : '') + '" aria-pressed="' + (s.how === 'percent') + '">Percent off</button><button type="button" data-act="gc-how" data-how="cents" class="' + (s.how === 'cents' ? 'on' : '') + '" aria-pressed="' + (s.how === 'cents') + '">Dollars for each ' + dateWord(ctx) + '</button></div>' : '') +
      '<div class="gn-two">' + (s.how === 'cents' ? box(ctx, 's-dollars', 'Dollars', s.dollars, ' type="text" inputmode="decimal" maxlength="9"') : box(ctx, 's-percent', 'Percent off', s.percent, ' type="text" inputmode="numeric" maxlength="2"')) + '</div>' +
      box(ctx, 's-reason', 'Why?', s.reason, ' maxlength="200" placeholder="Emailed us on Dec 28"') + '<p class="gn-quiet">' + (may.special ? 'It comes off the full price and replaces the early price, for every child and ' + dateWord(ctx) + ' in this payment.' : 'You can give an early price to a family who asked for it in time, like 10% for an email by Dec 31. An owner or a manager gives any other price.') + ' The reason is kept with the booking.</p></div>';
  }
  function priceHtml(ctx) {
    var q = B.quote;
    if (B.noPrice) return '<p class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(B.noPrice) + '</span></p>' + kit().button(ctx, 'gc-price', 'Try again', {}, 'textbtn');
    if (!q) return '<p class="gn-quiet" role="status">' + (B.pricing ? 'Getting the price.' : 'Choose a ' + dateWord(ctx) + ', and the price shows here.') + '</p>';
    var names = {};
    B.kids.forEach(function (kid) { names[kid.ref] = kid.found ? kid.found.first : text(kid.v.first) || 'Child'; });
    return '<dl class="gn-bill' + (B.pricing ? ' old' : '') + '">' + q.lines.map(function (line) {
      return '<dt>' + ctx.esc(line.name) + '<span class="gn-quiet">' + ctx.esc([names[line.ref] || line.child, line.when, line.offWords].filter(Boolean).join(' · ')) + '</span></dt><dd>' + ctx.money(line.cents) + (line.offCents ? '<s class="gn-quiet">' + ctx.money(line.listCents) + '</s>' : '') + '</dd>';
    }).join('') + (q.cardFeeCents ? '<dt>Card fee</dt><dd>' + ctx.money(q.cardFeeCents) + '</dd>' : '') + '<dt class="sum">Total</dt><dd class="sum">' + ctx.money(q.totalCents) + '</dd></dl>';
  }
  /** What a family gets back, for the programs in this booking. All of them until a date is chosen. */
  function rulesHtml(ctx, body) {
    if (!body) return 'Loading.';
    if (!body.refundRules) return ctx.esc(body.refundWords);
    var kinds = {};
    B.kids.forEach(function (kid) { kid.dates.forEach(function (id) { var s = camps().find(ctx, id); if (s) kinds[s.kind] = true; }); });
    var some = body.refundRules.filter(function (rule) { return rule.kinds.some(function (kind) { return kinds[kind]; }); });
    if (some.length === 1) return ctx.esc(some[0].words);
    return (some.length ? some : body.refundRules).map(function (rule) { return '<span class="gn-rule-of"><strong>' + ctx.esc(rule.name) + '</strong> ' + ctx.esc(rule.words) + '</span>'; }).join('');
  }
  function payCfg(ctx) { return B.place ? kit().ask(ctx, 'pay|' + B.place, '/v1/goninja/pay-config?locationId=' + encodeURIComponent(B.place)) : null; }
  function cardHtml(ctx) {
    var cfg = payCfg(ctx);
    if (!cfg) return '';
    if (!cfg.body) return cfg.state === 'error' ? kit().errorHtml(ctx, cfg.message, 'gc-cfg') : '<p class="quiet" role="status">Loading the card form.</p>';
    if (!cfg.body.ready) return '<p class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(cfg.body.message || 'Cards cannot be taken at this location right now.') + '</span></p>';
    // The number in the id changes after a declined card, so the old card is never filled in again.
    var card = function (id, label, more) { return '<label for="gc-' + id + '-' + B.cards + '">' + label + '<input id="gc-' + id + '-' + B.cards + '" inputmode="numeric" autocomplete="off"' + more + (B.busy ? ' disabled' : '') + '>' + wrong(ctx, 'gc-' + id + '-' + B.cards) + '</label>'; };
    return card('pan', 'Card number', ' maxlength="23"') + '<div class="gn-three">' + card('exp', 'Expires', ' maxlength="7" placeholder="MM/YY"') + card('cvv', 'Security code', ' maxlength="4"') + card('zip', 'Billing ZIP', ' maxlength="10"') + '</div><p class="gn-quiet">The card goes straight to Authorize.net. The number is never saved here.</p>';
  }

  function page(ctx) {
    var k = kit();
    var name = tabName(ctx);
    var back = '<button type="button" class="textbtn gn-leave" data-act="gc-back" data-hash="#' + name + '"' + (B && B.busy ? ' disabled' : '') + '>' + (name === 'nights' ? 'Back to Parent Night Out' : name === 'academy' ? 'Back to Movement Academy' : 'Back to Camps') + '</button>';
    if (camps().data(ctx).state === 'error' && !B) return back + k.errorHtml(ctx, camps().data(ctx).message, 'cd-retry');
    if (!camps().data(ctx).body && !B) return back + '<p class="quiet" role="status">Loading.</p>';
    if (!B && !pending() && !desk().ready(ctx)) return back + '<div class="gn-empty"><p>Your login cannot book for a family.</p></div>';
    if (!B) B = blank(ctx);
    if (B.step === 'form' && !B.busy && !B.key && pending() && !B.looking) resume(ctx);
    // The location in the bar at the top is the location of the booking. It decides which bank account gets the money.
    if (B.step === 'form' && !B.busy && ctx.scope !== 'all' && B.place !== ctx.scope) setPlace(ctx, ctx.scope);
    if (B.step === 'checking') return checkingHtml(ctx, back);
    if (B.step === 'done') return doneHtml(ctx, back);
    var ids = desk().places(ctx);
    var first = B.place ? desk().data(ctx, B.place).body : null;
    if (first && !first.may.book) return back + '<div class="gn-empty"><p><strong>Your login cannot take a card.</strong></p><p>An owner can turn that on in Settings, Staff access.</p></div>';
    var title = '<div class="gn-head"><div><h1>Book for a family</h1><p class="lede">' + (B.place ? 'Go Ninja ' + ctx.side.name(B.place) : 'On the phone, at the desk, or by email or text. The family pays by card.') + '</p></div>' + (dirty() ? '<div class="gn-head-acts">' + k.button(ctx, 'gc-another', 'Start over', { disabled: B.busy }, 'big') + '</div>' : '') + '</div>';
    var where = ids.length > 1 ? '<section class="gn-card"><h2>Which location?</h2><div class="gn-seg wide" role="group" aria-label="Location">' + ids.map(function (id) { return '<button type="button" id="gc-place-' + id + '" data-act="gc-place" data-id="' + id + '" class="' + (id === B.place ? 'on' : '') + '" aria-pressed="' + (id === B.place) + '"' + (B.busy ? ' disabled' : '') + '>' + ctx.side.name(id) + '</button>'; }).join('') + '</div></section>' : '';
    if (!B.place) return back + title + where;
    var ready = B.quote && !B.pricing && !B.busy && payCfg(ctx) && (payCfg(ctx).body || {}).ready;
    return back + title + '<div class="gn-book gn-form"><div>' + where +
      B.kids.map(function (kid, n) { return kidHtml(ctx, kid, n); }).join('') + (B.kids.length < 6 ? k.button(ctx, 'gc-add', 'Add another child', { id: 'gc-add', disabled: B.busy }, 'big gn-add') : '') +
      '<section class="gn-card"><h2>Who is booking?</h2>' + wayHtml(ctx) + box(ctx, 'b-name', 'Parent’s name', B.buyer.name) + '<div class="gn-two">' + box(ctx, 'b-phone', 'Phone', B.buyer.phone, ' type="tel" inputmode="tel" maxlength="30"') + box(ctx, 'b-email', 'Email', B.buyer.email, ' type="email" inputmode="email" maxlength="120"') + '</div><p class="gn-quiet">No email? Type contact@letsgoninja.com. A child in After School gets that price by itself.</p></section><section class="gn-card">' + specialHtml(ctx) + '</section>' +
      '</div><aside class="gn-card gn-pay-card"><h2>Price and payment</h2><div aria-live="polite">' + priceHtml(ctx) + '</div>' +
      '<div class="gn-rule"><strong>Tell the family</strong>' + rulesHtml(ctx, first) + '</div>' + tick(ctx, 'told', B.told, 'I told them, and they agree.') + cardHtml(ctx) +
      '<div id="gc-error" tabindex="-1">' + (B.error && !B.at ? '<p class="gn-wrong box" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(B.error) + '</span></p>' : '') + '</div>' +
      k.button(ctx, 'gc-pay', B.busy ? 'Working. Keep this page open' : B.quote ? 'Take ' + ctx.money(B.quote.totalCents) : 'Take the payment', { id: 'gc-pay', disabled: !ready }, 'big primary gn-take') + '</aside></div>';
  }
  function checkingHtml(ctx, back) {
    return back + '<section class="gn-card gn-answer"><h1 id="gc-answer" tabindex="-1">' + (B.looking ? 'Looking for the answer' : 'This payment is being checked') + '</h1><p class="gn-rule ask" role="status">' + ctx.esc(B.message || CHECKING) + '</p>' +
      (B.looking ? '' : '<p class="gn-quiet">This page looks again by itself. The spots are kept until there is an answer. It is also under Needs a look on the ' + (tabName(ctx) === 'academy' ? 'Movement Academy' : 'Camps') + ' page.</p>' + kit().button(ctx, 'gc-look', 'Check again', { disabled: B.busy }, 'big primary')) + '</section>';
  }
  function doneHtml(ctx, back) {
    var c = B.done || {};
    var esc = ctx.esc;
    var kids = (c.children || []).map(function (kid) { return kid.first; });
    var first = ((c.children || [])[0] || {}).places || [];
    return back + '<section class="gn-card gn-answer"><h1 id="gc-answer" tabindex="-1">Paid' + (kids.length ? '. ' + esc(kids.join(' and ')) + (kids.length > 1 ? ' are' : ' is') + ' signed up' : '') + '</h1>' +
      (c.needsCall ? '<p class="gn-wrong box" role="alert">' + ctx.icon('alert') + '<span>' + esc(c.message || 'One ' + dateWord(ctx) + ' had no spot left. It is under Needs a look. Give it another ' + dateWord(ctx) + '.') + '</span></p>' : '') +
      '<dl class="gn-bill">' + (c.lines || []).map(function (line) { return '<dt>' + esc(line.label) + '</dt><dd>' + ctx.money(line.amountCents) + '</dd>'; }).join('') + '<dt class="sum">Paid by ' + esc(c.methodLabel || 'card') + '</dt><dd class="sum">' + ctx.money(c.totalCents) + '</dd></dl><p class="gn-quiet">Payment number ' + esc(c.invoiceNumber || '') + (c.receiptEmail ? '. The receipt goes to ' + esc(c.receiptEmail) : '') + '.</p>' +
      (c.familyLink ? '<div class="gn-form"><h2>Give the family their private page</h2>' + desk().linkHtml(ctx, c.familyLink) + '</div>' : '') +
      '<div class="gn-row-acts">' + kit().button(ctx, 'gc-another', 'Book another', {}, 'big primary') + (first[0] ? kit().button(ctx, 'gc-list', 'Open the list', { 'data-hash': '#' + tabOf(first[0].kind) + '/' + first[0].sessionId }, 'big') : '') + '</div></section>';
  }

  /* ---- paying ---- */
  function problem(ctx, words, at) {
    B.busy = false;
    B.error = words;
    B.at = at || '';
    ctx.side.focusOn(at || 'gc-error');
    ctx.render();
  }
  /** What is still missing, as [words, box], or null. */
  function formProblem() {
    for (var i = 0; i < B.kids.length; i += 1) {
      var kid = B.kids[i];
      var id = 'gc-' + kid.ref + '-';
      if (!kid.found && !kid.typed) return ['Choose the child, or press A new child.', id + 'find'];
      if (!kid.found) {
        if (!text(kid.v.first)) return ['Type the first name.', id + 'first'];
        if (!text(kid.v.last)) return ['Type the last name.', id + 'last'];
        if (!kid.v.birthDate && !/^\d{1,2}$/.test(text(kid.v.age))) return ['Type the birthday or the age.', id + 'birthDate'];
      }
      if (!kid.dates.length) return ['Choose at least one ' + (B.tab === 'movement_academy' ? 'class' : 'date') + '.', id + 'dates'];
      if (text(kid.v.noName) && kit().halfName(text(kid.v.noName))) return [kit().halfNameWords(text(kid.v.noName)), id + 'noName'];
      // A box that is filled in is never left out without a word.
      if (!text(kid.v.noName) && text(kid.v.noNote)) return ['Type the first and last name of who may NOT pick up, or clear the box next to it.', id + 'noName'];
      if (!text(kid.v.pickName) && text(kid.v.pickPhone)) return ['Type the name of who can pick up, or clear the phone number.', id + 'pickName'];
    }
    if (text(B.buyer.name).length < 2) return ['Type the name of the parent.', 'gc-b-name'];
    if (text(B.buyer.phone).replace(/\D/g, '').length < 10) return ['Type a phone number with the area code.', 'gc-b-phone'];
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text(B.buyer.email))) return ['Type an email address.', 'gc-b-email'];
    if (B.special) {
      if (B.special.how === 'cents' ? !/^\$?\d{1,4}(\.\d{1,2})?$/.test(text(B.special.dollars)) : !/^[1-9]\d?$/.test(text(B.special.percent))) return ['Type the special price.', B.special.how === 'cents' ? 'gc-s-dollars' : 'gc-s-percent'];
      if (text(B.special.reason).length < 3) return ['Write why, in a few words.', 'gc-s-reason'];
    }
    if (!B.told) return ['Tell the family when they get money back, and check the box.', 'gc-told'];
    return null;
  }
  function readCard() {
    var at = function (id) { return 'gc-' + id + '-' + B.cards; };
    var typed = function (id) { var node = el(at(id)); return node ? text(node.value) : ''; };
    var number = typed('pan').replace(/[ -]/g, '');
    var date = typed('exp').match(/^(\d{1,2})\s*\/?\s*(\d{2}|\d{4})$/);
    var month = date ? ('0' + date[1]).slice(-2) : '';
    if (!/^\d{12,19}$/.test(number)) return { problem: ['Type the card number.', at('pan')] };
    if (!date || Number(month) < 1 || Number(month) > 12) return { problem: ['Type the date as MM/YY.', at('exp')] };
    if (!/^\d{3,4}$/.test(typed('cvv'))) return { problem: ['Type the code.', at('cvv')] };
    if (!/^\d{5}(-\d{4})?$/.test(typed('zip'))) return { problem: ['Type the ZIP code.', at('zip')] };
    return { card: { cardNumber: number, month: month, year: date[2].length === 2 ? '20' + date[2] : date[2], cardCode: typed('cvv'), zip: typed('zip') } };
  }
  /** The card for a token that works once, with the keys of this location. */
  function token(ctx, config, cardData) {
    return ctx.parties.loadAccept(config.environment).then(function (Accept) {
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
    var b = B;
    if (!b || b.busy || b.step !== 'form' || !b.quote || b.pricing) return;
    var bad = formProblem();
    var read = bad ? {} : readCard();
    bad = bad || read.problem;
    if (bad) { problem(ctx, bad[0], bad[1]); return; }
    var config = payCfg(ctx).body;
    var send = Object.assign(body(true), { agreed: true, expectedTotalCents: b.quote.totalCents });
    b.busy = true;
    b.error = '';
    ctx.render();
    token(ctx, config, read.card).then(function (opaqueData) {
      if (B !== b) return;
      send.opaqueData = opaqueData;
      if (!b.key) b.key = kit().newKey();
      send.key = b.key;
      remember(b); // before it is sent, so a lost answer can be looked up
      return kit().send(ctx, '/v1/goninja/orders', { method: 'POST', body: send }).then(function (res) { answered(ctx, b, res); });
    }, function (err) { if (B === b) problem(ctx, err.message + ' Nothing was charged.'); });
  }
  function letGo(b) { b.key = ''; b.sent = false; b.refusal = null; remember(null); }

  function answered(ctx, b, res) {
    if (B !== b) return;
    var said = (res && res.body) || {};
    if (said.status === 'paid') {
      letGo(b);
      B = Object.assign(blank(ctx), { step: 'done', done: said.confirmation || {} });
      desk().reread();
      ctx.side.focusOn('gc-answer');
      ctx.render();
      if (root.scrollTo) root.scrollTo(0, 0);
      return;
    }
    if (said.status === 'checking') { checking(ctx, b, CHECKING + (said.invoiceNumber ? ' Payment number ' + said.invoiceNumber + '.' : '')); return; }
    if (said.status === 'declined') {
      letGo(b);
      b.cards += 1;
      b.step = 'form';
      // The words are for the family on the website. Here somebody at our desk reads them.
      var why = kit().said(res, 'The card was declined.').replace(/^Your card/, 'The card').replace(/,? or (?:call|text) us at \(\d{3}\) \d{3}-\d{4}/, '');
      if (!/(nothing was|not) charged/i.test(why)) why += ' Nothing was charged.';
      if (b.back) { b.back = false; problem(ctx, why); return; }
      problem(ctx, why, 'gc-pan-' + b.cards);
      return;
    }
    // Being refused for another reason says nothing about a first try that had no answer.
    if (kit().silent(res) || b.sent || kit().codeOf(res) === 'key_in_use') { b.sent = true; b.refusal = kit().silent(res) ? null : res; lookUp(ctx, b); return; }
    refusedNow(ctx, b, res);
  }
  function refusedNow(ctx, b, res) {
    var code = kit().codeOf(res);
    letGo(b);
    b.step = 'form';
    if (res.body && res.body.quote) b.quote = res.body.quote;
    if (code === 'full' || code === 'not_open' || code === 'already_on') { kit().stale('sessions|'); price(ctx); }
    problem(ctx, kit().said(res, 'That did not go through. Nothing was charged.'));
  }
  /** The answer never came. Ask what happened before anybody presses the button again. */
  function lookUp(ctx, b, again) {
    return ctx.api('/v1/goninja/orders/' + encodeURIComponent(b.key)).then(function (res) {
      if (B !== b) return;
      if (res && res.body && res.body.status) { b.looking = false; answered(ctx, b, res); return; }
      if (!res || res.status !== 404) { checking(ctx, b, UNREACHED); return; }
      // The first request may still be on its way, so one "no such payment" is asked twice.
      if (!again) { root.setTimeout(function () { if (B === b) lookUp(ctx, b, true); }, 3000); return; }
      b.looking = false;
      if (b.refusal) { refusedNow(ctx, b, b.refusal); return; }
      if (b.back) { letGo(b); b.back = false; b.step = 'form'; problem(ctx, 'That payment did not arrive. Nothing was charged. Fill in the form again.'); return; }
      b.step = 'form';
      problem(ctx, 'The connection dropped before there was an answer. Nothing was charged so far. Press the button again. The card is not charged twice.');
    });
  }
  function checking(ctx, b, message) {
    if (b.step !== 'checking' || b.looking) ctx.side.focusOn('gc-answer');
    b.step = 'checking';
    b.busy = b.looking = false;
    b.message = message;
    kit().stale('booking|');
    ctx.render();
    if ((b.polls += 1) <= 12) root.setTimeout(function () { if (B === b && b.step === 'checking') lookUp(ctx, b, true); }, 5000);
  }
  /** Back on a page that sent a payment before it was loaded again. */
  function resume(ctx) {
    var saved = pending();
    if (!saved || !saved.key) { remember(null); return; }
    Object.assign(B, { key: saved.key, place: saved.locationId || B.place, step: 'checking', looking: true, back: true, sent: true, message: 'One moment.' });
    lookUp(ctx, B);
  }

  function setPlace(ctx, id) {
    if (B.place === id) return;
    B.place = id;
    B.quote = null;
    B.error = B.noPrice = '';
    B.kids.forEach(function (kid) { kid.dates = []; });
  }
  function kidOf(ref) { return B.kids.filter(function (kid) { return kid.ref === ref; })[0]; }
  function look(ctx, kid) {
    var b = B;
    var q = text(kid.q);
    root.clearTimeout(kid.timer);
    kid.findBad = '';
    if (q.length < 2) { kid.hits = null; kid.finding = false; ctx.render(); return; }
    kid.finding = true;
    ctx.render();
    kid.timer = root.setTimeout(function () {
      ctx.api('/v1/goninja/kids?q=' + encodeURIComponent(q) + '&locationId=' + encodeURIComponent(b.place)).then(function (res) {
        if (B !== b || text(kid.q) !== q || kid.found) return;
        kid.finding = false;
        kid.hits = res && res.ok && res.body ? res.body.kids || [] : null;
        if (!kid.hits) kid.findBad = kit().silent(res) ? 'The CRM did not answer. Type again to look once more.' : kit().said(res, 'This did not load.');
        ctx.render();
      });
    }, 250);
  }

  function handle(act, node, ctx) {
    if (String(act || '').indexOf('gc-') !== 0) return false;
    if (act === 'gc-open') { start(ctx, { sessionId: node.getAttribute('data-id') || '' }); return true; }
    if (act === 'gc-back' || act === 'gc-list') { if (B && B.step === 'done') B = null; ctx.go(node.getAttribute('data-hash')); return true; }
    if (!B) return true;
    if (act === 'gc-another' && !B.busy && B.step !== 'checking') { B = blank(ctx); ctx.render(); return true; }
    if (act === 'gc-look') { B.busy = true; ctx.render(); lookUp(ctx, B, true); return true; }
    if (B.busy || B.step !== 'form') return true;
    var kid = kidOf(node.getAttribute('data-ref'));
    if (act === 'gc-pay') { pay(ctx); return true; }
    if (act === 'gc-place') { setPlace(ctx, node.getAttribute('data-id')); }
    else if (act === 'gc-tab') B.tab = node.getAttribute('data-kind');
    else if (act === 'gc-cfg') kit().stale('pay|');
    else if (act === 'gc-price') price(ctx);
    else if (act === 'gc-add') {
      B.count += 1;
      var next = newKid(B.count);
      next.dates = B.kids[B.kids.length - 1].dates.slice(); // brothers and sisters mostly come on the same dates
      B.kids.push(next);
      ctx.side.focusOn('gc-' + next.ref + '-find');
      price(ctx);
    }
    else if (act === 'gc-drop') { B.kids = B.kids.filter(function (one) { return one !== kid; }); ctx.side.focusOn('gc-add', true); price(ctx); }
    else if (act === 'gc-use') {
      onFile(kid, kid.hits[Number(node.getAttribute('data-at'))]);
      if (!text(B.buyer.name) && kid.found.parentName) B.buyer.name = kid.found.parentName;
      ctx.side.focusOn('gc-' + kid.ref + '-dates');
      price(ctx);
    }
    else if (act === 'gc-new') {
      var words = text(kid.q).split(/\s+/);
      kid.typed = true;
      if (!kid.v.first) { kid.v.first = words[0]; kid.v.last = words.slice(1).join(' '); }
      ctx.side.focusOn('gc-' + kid.ref + '-' + (kid.v.first ? kid.v.last ? 'birthDate' : 'last' : 'first'));
    }
    else if (act === 'gc-again') { kid.found = null; kid.typed = false; kid.hits = null; ctx.side.focusOn('gc-' + kid.ref + '-find'); price(ctx); }
    else if (act === 'gc-more') { kid.more = true; ctx.side.focusOn('gc-' + kid.ref + '-allergies'); }
    else if (act === 'gc-special') {
      var steps = ((desk().program(desk().bodyOf(ctx, B.place), B.tab) || {}).early) || [];
      B.special = { how: 'percent', percent: steps.length ? String(Math.max.apply(null, steps.map(function (step) { return step.percentOff; }))) : '', dollars: '', reason: '' };
      ctx.side.focusOn(steps.length ? 'gc-s-reason' : 'gc-s-percent');
      price(ctx);
    }
    else if (act === 'gc-special-off') { B.special = null; ctx.side.focusOn('gc-special', true); price(ctx); }
    else if (act === 'gc-way') { if (WAYS[node.getAttribute('data-way')]) B.way = node.getAttribute('data-way'); }
    else if (act === 'gc-how') { B.special.how = node.getAttribute('data-how'); price(ctx); }
    B.error = '';
    ctx.render();
    return true;
  }
  function onInput(target, ctx) {
    var id = String(target.id || '');
    if (id.indexOf('gc-') !== 0 || !B) return false;
    var part = id.slice(3).split('-');
    var kid = kidOf(part[0]);
    var had = B.error;
    if (B.at === id) B.error = '';
    if (id === 'gc-told') { B.told = target.checked; if (had) ctx.render(); }
    else if (part[0] === 'b') { B.buyer[part[1]] = target.value; if (part[1] !== 'name' && B.kids.some(function (one) { return one.dates.length; })) price(ctx, true); }
    else if (part[0] === 's') { B.special[part[1]] = target.value; if (part[1] !== 'reason') price(ctx, true); }
    else if (kid && part[1] === 'find') { kid.q = target.value; look(ctx, kid); }
    else if (kid && part[1] === 'date') {
      var at = id.slice(3 + kid.ref.length + 6);
      kid.dates = kid.dates.filter(function (one) { return one !== at; }).concat(target.checked ? [at] : []);
      price(ctx);
      ctx.render();
    }
    else if (kid) {
      kid.v[part[1]] = target.type === 'checkbox' ? target.checked : target.value;
      if (target.type === 'checkbox') { if (target.checked) kid.v.allergies = ''; ctx.render(); }
      if (part[1] === 'first' || part[1] === 'last') price(ctx, true);
      var young = el('gc-' + kid.ref + '-young');
      if (young) young.textContent = youngWords(ctx, kid);
    }
    return true;
  }
  /** Something is typed or a payment is on its way. */
  function dirty() { return !!(B && (B.busy || B.step === 'checking' || (B.step === 'form' && (text(B.buyer.name) || text(B.buyer.phone) || B.kids.some(function (kid) { return kid.found || kid.typed; }))))); }
  /** Another person may be next on this iPad. A payment without an answer is still found by its key. */
  function reset() { B = null; if (root.clearTimeout) root.clearTimeout(timer); }

  root.CrmGnCaller = { page: page, start: start, pending: pending, handle: handle, onInput: onInput, dirty: dirty, reset: reset };
})(typeof window !== 'undefined' ? window : globalThis);
