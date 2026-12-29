/* The Memberships page on the live CRM: each membership with everybody who is in it, what they pay,
 * and the one place to change a price or to move somebody to another membership. Every number comes
 * from the server, and a change counts only after the server answers with it. Moving somebody is a
 * label: it never changes what they pay. The boxes are the same ones Settings uses. */
(function (root) {
  'use strict';

  var PROGRAMS = [['taekwondo', 'Taekwondo'], ['mini_tigers', 'Mini Tigers'], ['tigers', 'Tigers'], ['leadership', 'ADP'], ['goninja', 'Go Ninja']];
  var BILLS = [['every_4_weeks', 'Every 4 weeks'], ['monthly', 'Every month'], ['every_6_months', 'Every 6 months, paid up front']];
  /** The program a new price starts with. The rest are Taekwondo. */
  var PROGRAM_OF = { adp: 'leadership', mini_tigers: 'mini_tigers' };
  var FIELDS = [
    { key: 'name', label: 'Name', kind: 'text' },
    { key: 'priceCents', label: 'Price', kind: 'decimal', scale: 100, unit: '$' },
    { key: 'publicSale', label: 'Show on the website join page', kind: 'switch' },
  ];

  var INTRO_FIELDS = [
    { key: 'on', label: 'Give the credit', kind: 'switch' },
    { key: 'amountCents', label: 'Amount', kind: 'decimal', scale: 100, unit: '$' },
  ];

  function kit() { return root.CrmSettingsDesk.kit; }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function people(n) { return n === 1 ? '1 member' : n + ' members'; }
  function prices(n) { return n === 1 ? '1 price' : n + ' prices'; }

  function state(ui) {
    if (!ui.membershipsDesk) ui.membershipsDesk = { schools: {}, form: null, move: null, undo: null, focus: null, busy: false, web: '', problem: '' };
    return ui.membershipsDesk;
  }
  function school(ctx) {
    var st = state(ctx.ui);
    var id = ctx.scope;
    if (!id || id === 'all') return null;
    if (!st.schools[id]) st.schools[id] = { id: id, status: '', error: '', body: null, open: {}, intro: { draft: {}, problem: '' } };
    return st.schools[id];
  }
  function planOf(sc, id) { return sc.body.plans.filter(function (row) { return row.id === id; })[0]; }

  /** Everybody a price change could worry about: on this row, or paying this price on another one. */
  function onPrice(sc, plan) {
    var pays = 0;
    if (sc.body.placement) sc.body.placement.cards.forEach(function (card) { card.sale.forEach(function (row) { if (row.planId === plan.id) pays = row.members; }); });
    return Math.max(plan.members, pays);
  }

  /** `saved`: what was just saved, to say when the new list does not come. */
  function load(ctx, sc, saved) {
    sc.status = 'loading';
    var asked = sc.asked = (sc.asked || 0) + 1;
    ctx.api('/v1/enroll/memberships?locationId=' + encodeURIComponent(sc.id)).then(function (res) {
      if (sc.asked !== asked) return;
      if (res.ok && res.body && Array.isArray(res.body.plans)) { sc.body = res.body; sc.status = 'ready'; }
      else { sc.status = 'error'; sc.error = kit().problem(res, 'The memberships did not load.'); }
      // Somebody who is not in the list any more has nothing to pick for.
      var st = state(ctx.ui);
      if (st.move && st.move.school === sc.id && sc.status === 'ready' && !movingNow(st, sc).length) st.move = null;
      if (saved && sc.status === 'error' && ctx.ui.tab === 'memberships') { keepFocus(ctx); ctx.toast('bad', saved + ' The list did not load again, so it still shows the old one.'); }
      redraw(ctx);
    });
  }
  /** The buttons wait for the new list, so the next change starts from what was just saved. */
  function waiting(ctx, sc) { var st = state(ctx.ui); return !!(st.web || st.busy || sc.status === 'loading'); }
  /** Drawing again takes the keyboard's place away. This remembers it, unless the person went somewhere else. */
  function keepFocus(ctx) {
    var st = state(ctx.ui);
    var at = root.document.activeElement;
    if (at && String(at.id || '').indexOf('set-plan-') === 0) st.focus = [at.id];
    else if (at && at !== root.document.body) st.focus = null;
  }
  /** `to`: where the keyboard goes next, the first of these that is on the page. */
  function redraw(ctx, to) {
    if (ctx.ui.tab !== 'memberships') return;
    var st = state(ctx.ui);
    if (to) st.focus = to; else keepFocus(ctx);
    ctx.ui.holdScroll = true;
    ctx.render();
    var next = (st.focus || []).map(function (id) { return root.document.getElementById(id); }).filter(Boolean)[0];
    // A button that waits for the new list gets it when it works again.
    if (!next || next.disabled) return;
    st.focus = null;
    next.focus(to ? undefined : { preventScroll: true });
  }

  /* ---- for sale ---- */

  /** The server already put each membership's ways to pay next to each other. */
  function groups(plans) {
    var out = [];
    plans.forEach(function (plan) {
      var last = out[out.length - 1];
      if (last && last.name.toLowerCase() === plan.group.toLowerCase() && last.program === plan.program) last.plans.push(plan);
      else out.push({ name: plan.group, program: plan.program, programName: plan.programName, plans: [plan] });
    });
    return out;
  }

  /** `count` says who pays this price. An older server only counts the people on the row. */
  function wayHtml(ctx, sc, plan, count, called) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var busy = st.web === plan.id;
    return '<li class="mem-way">' + (called ? '<span class="mem-called">' + esc(called) + '</span>' : '') + '<strong class="mem-price">' + money(plan.priceCents) + '</strong><span>' + esc(plan.pays) + '</span>' +
      (count || '') + '<span class="mem-meta">' + (count ? '' : people(plan.members) + ' · ') + (plan.publicSale ? 'On the website' : 'Not on the website') + '</span>' +
      (sc.body.can.change ? '<span class="mem-acts"><button type="button" class="big" data-act="mem-edit" data-id="' + esc(plan.id) + '" aria-label="Change ' + esc(plan.name) + '"' + (waiting(ctx, sc) ? ' disabled' : '') + '>Change</button>' +
        '<button type="button" class="big" data-act="mem-web" data-id="' + esc(plan.id) + '"' + (waiting(ctx, sc) ? ' disabled' : '') + ' aria-label="' + (plan.publicSale ? 'Take ' + esc(plan.name) + ' off the website' : 'Put ' + esc(plan.name) + ' on the website') + '">' +
        (busy ? 'Saving…' : plan.publicSale ? 'Take off website' : 'Put on website') + '</button></span>' : '') + '</li>';
  }

  function forSaleHtml(ctx, sc, plans) {
    if (!plans.length) {
      return '<div class="card set-card"><p>Nothing is marked for sale at this school yet, so the enrollment form lists the old prices.</p>' +
        (sc.body.can.change ? '<p class="set-help">Add a membership, or put an old price up for sale. From then on, the enrollment form lists only what is for sale.</p>' : '') + '</div>';
    }
    return groups(plans).map(function (group) {
      return '<div class="card set-card mem-group"><h3>' + ctx.esc(group.name) + '</h3>' +
        (group.programName && group.name.toLowerCase().indexOf(group.programName.toLowerCase()) < 0 ? '<p class="set-help">' + ctx.esc(group.programName) + '</p>' : '') +
        '<ul class="mem-ways">' + group.plans.map(function (plan) { return wayHtml(ctx, sc, plan); }).join('') + '</ul></div>';
    }).join('');
  }

  function oldHtml(ctx, sc, plans, title) {
    if (!plans.length) return '';
    var esc = ctx.esc;
    return '<details class="set-more"' + '><summary>' + title + '</summary><div class="card set-card"><ul class="set-list">' + plans.map(function (plan) {
      return '<li><span><strong>' + esc(plan.name) + '</strong><span class="set-help">' + people(plan.members) + '</span></span>' +
        '<span class="set-price">' + money(plan.priceCents) + ' ' + esc(plan.pays) + '</span>' +
        (sc.body.can.change && BILLS.some(function (row) { return row[0] === plan.interval; })
          ? '<button type="button" class="big" data-act="mem-edit" data-id="' + esc(plan.id) + '" aria-label="Put ' + esc(plan.name) + ' up for sale"' + (waiting(ctx, sc) ? ' disabled' : '') + '>Put up for sale</button>' : '') + '</li>';
    }).join('') + '</ul></div></details>';
  }

  /* ---- who is in each membership ---- */

  /** A part that opens and closes, and stays as it was when the page is drawn again. */
  function fold(ctx, sc, key, title, html, cls) {
    return '<details class="' + (cls || 'set-more') + '" data-school="' + ctx.esc(sc.id) + '" data-fold="' + ctx.esc(key) + '"' + (sc.open[key] ? ' open' : '') + '><summary>' + title + '</summary>' + html + '</details>';
  }

  /** What is open now, however it was opened: a tap, the keyboard, or Find in page. */
  function readFolds(sc) {
    Array.prototype.forEach.call(root.document.querySelectorAll('.mem-desk details[data-fold]'), function (el) {
      if (el.getAttribute('data-school') === sc.id) sc.open[el.getAttribute('data-fold')] = !!el.open;
    });
  }

  /** The students a row or a name stands for in the list as it is now. */
  function rowNow(sc, key) { return sc.body.placement ? sc.body.placement.notPlaced.filter(function (row) { return row.key === key; })[0] : null; }
  /** Every list of names on the page, with the membership it is under. Null: not placed yet. */
  function lists(sc) {
    var out = [];
    if (!sc.body.placement) return out;
    sc.body.placement.cards.forEach(function (card) {
      card.sale.concat(card.other || [], card.people ? [{ people: card.people }] : []).forEach(function (row) { if (row.people) out.push({ card: card.key, people: row.people }); });
    });
    sc.body.placement.notPlaced.forEach(function (row) { out.push({ card: null, people: row.people }); });
    return out;
  }
  function placeOf(sc, id) { return lists(sc).filter(function (list) { return list.people.some(function (one) { return one.id === id; }); })[0]; }
  function movingNow(st, sc) {
    if (st.move.row == null) return placeOf(sc, st.move.id) ? [st.move.id] : [];
    var row = rowNow(sc, st.move.row);
    return row ? row.people.map(function (one) { return one.id; }) : [];
  }
  /** After somebody moved: the next name in the same list, then the heading they went to. */
  function nextTo(sc, id, to) {
    var list = placeOf(sc, id);
    var at = list ? list.people.map(function (one) { return one.id; }).indexOf(id) : -1;
    var near = list ? list.people[at + 1] || list.people[at - 1] : null;
    return (near ? ['set-plan-who-' + near.id] : []).concat(to ? ['set-plan-card-' + to] : [], ['set-plan-left']);
  }

  /** The list to pick from, for one student or for a whole row. */
  function moveHtml(ctx, sc, all) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
    var off = waiting(ctx, sc) ? ' disabled' : '';
    return '<div class="mem-move"><label for="set-plan-move">' + (all ? 'Membership for all ' + movingNow(st, sc).length : 'Membership') + '</label><select id="set-plan-move" data-act="mem-to">' +
      '<option value="">Pick a membership</option>' + sc.body.placement.choices.map(function (row) {
        return '<option value="' + esc(row.key) + '"' + (st.move.to === row.key ? ' selected' : '') + '>' + esc(row.name) + '</option>';
      }).join('') + (st.move.byHand ? '<option value="auto"' + (st.move.to === 'auto' ? ' selected' : '') + '>Let the plan name decide</option>' : '') + '</select>' +
      '<button type="button" class="big primary" id="set-plan-place" data-act="mem-place"' + off + '>' + (st.busy ? 'Saving…' : 'Save') + '</button><button type="button" class="big" id="set-plan-stay" data-act="mem-stay"' + off + '>Cancel</button>' +
      '<p class="set-problem" role="alert">' + esc(st.move.problem) + '</p></div>';
  }

  function whoHtml(ctx, sc, person, unplaced) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
    var moving = st.move && st.move.id === person.id;
    var off = waiting(ctx, sc) ? ' disabled' : '';
    var says = sc.body.can.change ? person.suggestion : null;
    var notes = (person.byHand ? ['Placed by hand'] : []).concat(person.notes);
    if (says) notes.push('Last paid tuition: ' + says.from + (says.on ? ', ' + says.on : '') + (says.sure ? '' : '. Check this one first'));
    return '<li class="mem-who"><button type="button" class="mem-name" id="set-plan-who-' + esc(person.id) + '" data-act="open-member" data-id="' + esc(person.id) + '" data-name="' + esc(person.name) + '" data-school="' + esc(sc.id) + '">' + esc(person.name) + '</button>' +
      (notes.length ? '<span class="set-help">' + notes.map(esc).join(' · ') + '</span>' : '') +
      (!sc.body.can.change || !sc.body.placement.sorts ? '' : moving ? moveHtml(ctx, sc) :
        '<span class="mem-acts">' + (says ? '<button type="button" class="big" data-act="mem-say" data-id="' + esc(person.id) + '" data-to="' + esc(says.category) + '" aria-label="Put ' + esc(person.name) + ' in ' + esc(says.name) + '"' + off + '>Put in ' + esc(says.name) + '</button>' : '') +
        '<button type="button" class="big" id="set-plan-mv-' + esc(person.id) + '" data-act="mem-move" data-id="' + esc(person.id) + '"' + (person.byHand ? ' data-hand="1"' : '') + ' aria-label="' + (unplaced ? 'Pick a membership for ' + esc(person.name) : 'Move ' + esc(person.name) + ' to another membership') + '"' + off + '>' + (says ? 'Other' : unplaced ? 'Pick' : 'Move') + '</button></span>') + '</li>';
  }
  function whoList(ctx, sc, list, unplaced) { return '<ul class="mem-people">' + list.map(function (person) { return whoHtml(ctx, sc, person, unplaced); }).join('') + '</ul>'; }

  function saleHtml(ctx, sc, row, many) {
    var plan = planOf(sc, row.planId);
    if (!plan) return '';
    var count = row.members ? people(row.members) + (row.members === 1 ? ' pays this' : ' pay this') : 'Nobody pays this yet';
    return wayHtml(ctx, sc, plan, row.members && row.people ? fold(ctx, sc, 'sale:' + plan.id, count, whoList(ctx, sc, row.people), 'mem-names') : '<span class="mem-count">' + count + '</span>', many ? plan.group : '');
  }

  /** One price old members pay. Rows with different names and the same price are one line. */
  function priceHtml(ctx, sc, card, line) {
    var esc = ctx.esc;
    var pay = line.pays.length === 1 ? line.pays[0] : null;
    var key = 'price:' + card.key + ':' + line.pays.map(function (row) { return row.interval + row.cents; }).join('+');
    var price = line.pays.map(function (row) { return money(row.cents) + ' ' + esc(row.words); }).join(' + ') || 'No bill set up here';
    var sells = sc.body.can.change && pay && pay.cents > 0 && BILLS.some(function (row) { return row[0] === pay.interval; });
    var sold = card.sale.map(function (row) { return planOf(sc, row.planId); }).filter(Boolean)[0];
    return '<li>' + fold(ctx, sc, key, '<span class="mem-line"><strong class="set-price">' + price + '</strong><span>' + people(line.members) + '</span>' +
      '<span class="set-help">' + (line.pays.length ? '' : 'Prepaid, free, or a bill is missing. ') + esc(line.names.join(', ')) + '</span></span>',
      (sells ? '<p class="mem-sell"><button type="button" class="big" data-act="mem-edit" data-id="' + esc(line.planId || '') + '" data-cents="' + pay.cents + '" data-interval="' + esc(pay.interval) + '" data-name="' + esc(line.names[0] || card.name) + '"' +
        ' data-program="' + esc(sold ? sold.program : PROGRAM_OF[card.key] || (sc.id.indexOf('goninja') === 0 ? 'goninja' : 'taekwondo')) + '" aria-label="Put ' + price + ' up for sale"' + (waiting(ctx, sc) ? ' disabled' : '') + '>Put up for sale</button></p>' : '') +
      whoList(ctx, sc, line.people), 'mem-price-line') + '</li>';
  }

  function cardHtml(ctx, sc, card) {
    var esc = ctx.esc;
    var other = card.other || [];
    var priced = other.filter(function (line) { return line.pays.length; }).length;
    var rest = other.reduce(function (sum, line) { return sum + line.members; }, 0);
    var hidden = card.people ? card.members - card.sale.reduce(function (sum, row) { return sum + row.members; }, 0) : 0;
    // Two memberships for sale under one heading need their own names on the boxes.
    var names = {};
    card.sale.forEach(function (row) { var plan = planOf(sc, row.planId); if (plan) names[plan.group.toLowerCase()] = 1; });
    var many = Object.keys(names).length > 1;
    return '<div class="card set-card mem-group"><div class="mem-top"><h3 id="set-plan-card-' + esc(card.key) + '" tabindex="-1">' + esc(card.name) + '</h3><strong>' + people(card.members) + '</strong></div>' +
      (card.sale.length ? '<ul class="mem-ways">' + card.sale.map(function (row) { return saleHtml(ctx, sc, row, many); }).join('') + '</ul>'
        : sc.body.placement.sorts ? '<p class="set-help">Nothing is for sale here under this membership.</p>' : '') +
      (rest ? fold(ctx, sc, 'other:' + card.key, priced ? 'Other prices members pay (' + prices(priced) + ', ' + people(rest) + ')' : 'No bill set up here (' + people(rest) + ')',
        '<ul class="mem-lines">' + other.map(function (line) { return priceHtml(ctx, sc, card, line); }).join('') + '</ul>') : '') +
      (hidden ? '<p class="set-help">' + people(hidden) + (hidden === 1 ? ' pays' : ' pay') + ' another price.</p>' : '') +
      (card.people && card.people.length ? fold(ctx, sc, 'names:' + card.key, 'Names (' + card.people.length + ')', whoList(ctx, sc, card.people)) : '') + '</div>';
  }

  /** The students whose latest paid tuition names a membership for sure. */
  function sure(sc) {
    var out = [];
    sc.body.placement.notPlaced.forEach(function (row) { row.people.forEach(function (person) { if (person.suggestion && person.suggestion.sure) out.push(person); }); });
    return out;
  }

  function staleHtml(ctx, sc, first) {
    return sc.status !== 'error' ? '' : '<p class="set-problem"' + (first ? ' role="alert"' : '') + '>' + ctx.esc(sc.error) + ' This list may be out of date. <button type="button" class="big" data-act="mem-retry">Try again</button></p>';
  }

  /** What a whole row was just placed in, and the way back. */
  function undoHtml(ctx, sc) {
    var st = state(ctx.ui);
    if (!st.undo || st.undo.school !== sc.id || !sc.body.can.change) return '';
    return '<div class="card set-card mem-undo"><p>' + ctx.esc(st.undo.text) + '</p><button type="button" class="big" id="set-plan-undo" data-act="mem-undo"' + (waiting(ctx, sc) ? ' disabled' : '') + '>' + (st.busy === 'undo' ? 'Saving…' : 'Undo') + '</button></div>';
  }

  function notPlacedHtml(ctx, sc) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var here = sc.body.placement;
    var can = sc.body.can.change;
    var total = here.notPlaced.reduce(function (sum, row) { return sum + row.members; }, 0);
    if (!total) return '';
    if (!here.sorts) {
      return here.notPlaced.map(function (row) {
        return '<div class="card set-card mem-group"><div class="mem-top"><h3>No membership name</h3><strong>' + people(row.members) + '</strong></div>' +
          '<p class="set-help">GymDesk gave no name for these. Go Ninja is sold by the session, so there is nothing to sort.</p>' + fold(ctx, sc, 'names:none', 'Names (' + row.members + ')', whoList(ctx, sc, row.people)) + '</div>';
      }).join('');
    }
    var ready = can ? sure(sc) : [];
    var kinds = here.choices.map(function (choice) {
      var n = ready.filter(function (person) { return person.suggestion.category === choice.key; }).length;
      return n ? n + ' in ' + choice.name : '';
    }).filter(Boolean);
    return '<div class="set-head" id="mem-left"><h2 id="set-plan-left" tabindex="-1">Not placed yet · ' + people(total) + '</h2></div>' + staleHtml(ctx, sc) + '<div class="card set-card">' +
      '<p class="set-help">The plan name does not say which membership these are.' + (can ? ' Pick one for the whole row, or open the row and pick for one student. What they pay stays the same.' : ' A login with Settings and Revenue access can place them.') + '</p>' +
      (ready.length ? '<div class="mem-sure"><p>The latest paid tuition of ' + (ready.length === 1 ? '1 student' : ready.length + ' students') + ' says it: ' + esc(kinds.join(', ')) + '.</p>' +
        '<button type="button" class="big primary" data-act="mem-sure"' + (waiting(ctx, sc) ? ' disabled' : '') + '>' + (st.busy === 'sure' ? 'Saving…' : ready.length === 1 ? 'Place this student' : 'Place these ' + ready.length + ' students') + '</button></div>' : '') +
      '<ul class="mem-lines">' + here.notPlaced.map(function (row) {
        var name = row.name || 'No membership name';
        return '<li>' + fold(ctx, sc, 'left:' + row.key, '<span class="mem-line"><strong>' + esc(name) + '</strong><span>' + people(row.members) + '</span>' +
          (row.key ? '' : '<span class="set-help">GymDesk gave no name. They are prepaid, free, or a bill is missing.</span>') + '</span>', whoList(ctx, sc, row.people, true), 'mem-price-line') +
          (!can ? '' : st.move && st.move.row === row.key ? moveHtml(ctx, sc, true) :
            '<button type="button" class="big mem-all" id="set-plan-all-' + esc(row.key) + '" data-act="mem-row" data-id="' + esc(row.key) + '" aria-label="Pick a membership for everybody under ' + esc(name) + '"' + (waiting(ctx, sc) ? ' disabled' : '') + '>' + (row.members === 1 ? 'Pick' : 'Pick for all ' + row.members) + '</button>') + '</li>';
      }).join('') + '</ul></div>';
  }

  function byNameHtml(ctx, sc) {
    var rows = sc.body.placement.byName;
    if (!rows.length || !sc.body.can.change) return '';
    return fold(ctx, sc, 'byname', 'Plan names placed by hand (' + rows.length + ')', '<div class="card set-card"><ul class="set-list">' + rows.map(function (row) {
      return '<li><span><strong>' + ctx.esc(row.name) + '</strong><span class="set-help">In ' + ctx.esc(row.categoryName) + '</span></span><button type="button" class="big" data-act="mem-unname" data-to="' + ctx.esc(row.category) + '" data-name="' + ctx.esc(row.name) + '" aria-label="Undo the choice for ' + ctx.esc(row.name) + '"' + (waiting(ctx, sc) ? ' disabled' : '') + '>Undo</button></li>';
    }).join('') + '</ul></div>');
  }

  function students(n) { return n === 1 ? '1 student' : n + ' students'; }

  /** Saves where somebody belongs. What they pay is not part of it. `words` gives the message, and where the keyboard goes. */
  function place(ctx, sc, busy, body, words) {
    var st = state(ctx.ui);
    st.busy = busy;
    redraw(ctx);
    ctx.api('/v1/settings/' + sc.id + '/placements', { method: 'POST', body: body }).then(function (res) {
      st.busy = false;
      var to = null;
      if (res.ok && res.body && res.body.saved) {
        st.move = null;
        st.undo = null;
        var said = words(res.body);
        to = said.to;
        load(ctx, sc, said.text);
        keepFocus(ctx);
        ctx.toast('ok', said.text);
      } else {
        var text = kit().problem(res, res.offline ? 'Check the list before you try again.' : 'Nothing was saved.');
        // They left, or somebody else moved them. The new list says where they are, so the choice starts again.
        var over = res.status === 404 || res.status === 409;
        if (st.move && !over) { st.move.problem = text; to = ['set-plan-move']; }
        else {
          if (st.move) to = backTo(st.move);
          st.move = null;
          keepFocus(ctx);
          ctx.toast('bad', text);
        }
        if (over || res.offline) load(ctx, sc);
      }
      redraw(ctx, to);
    });
  }
  /** The button that opened the list to pick from. */
  function backTo(move) { return [move.row == null ? 'set-plan-mv-' + move.id : 'set-plan-all-' + move.row, 'set-plan-left']; }

  /** After a whole row: how many were placed, who was left alone, and one button to take it back. */
  function rowDone(st, sc, body, where, back) {
    var text = (body.placed ? students(body.placed) + ' placed' + where + '. What they pay is the same.' : 'Nobody was placed.') +
      (body.kept ? ' Somebody else already placed ' + students(body.kept) + ', and that was kept.' : '') + (body.gone ? ' ' + students(body.gone) + (body.gone === 1 ? ' is' : ' are') + ' not a member here any more.' : '');
    if (body.placed && body.memberIds) st.undo = { school: sc.id, text: students(body.placed) + ' placed' + where + '.', body: { whole: true, members: back.filter(function (row) { return body.memberIds.indexOf(row.memberId) >= 0; }) } };
    return { text: text, to: ['set-plan-undo', 'set-plan-left'] };
  }

  function handlePlacing(act, id, el, ctx, sc) {
    var st = state(ctx.ui);
    var here = sc.body.placement;
    var nameOf = function (key) { return here.choices.filter(function (row) { return row.key === key; }).map(function (row) { return row.name; })[0] || ''; };
    var one = function (member, to) {
      var list = placeOf(sc, member);
      var next = nextTo(sc, member, to);
      place(ctx, sc, 'move', { members: [{ memberId: member, category: to, was: list ? list.card : null }] }, function () {
        return { text: (to ? 'Now in ' + nameOf(to) + '.' : 'The plan name decides again.') + ' What they pay is the same.', to: next };
      });
    };
    if (act === 'mem-move') { st.move = { school: sc.id, id: id, to: '', byHand: el.getAttribute('data-hand') === '1', problem: '' }; redraw(ctx, ['set-plan-move']); }
    else if (act === 'mem-row') {
      if (rowNow(sc, id)) st.move = { school: sc.id, row: id, to: '', problem: '' };
      redraw(ctx, ['set-plan-move']);
    } else if (act === 'mem-stay') { var from = st.move && backTo(st.move); st.move = null; redraw(ctx, from); }
    else if (act === 'mem-place' && st.move) {
      var move = st.move;
      if (!move.to) { move.problem = 'Pick a membership first.'; redraw(ctx, ['set-plan-move']); return; }
      var to = move.to === 'auto' ? null : move.to;
      move.problem = '';
      if (move.row == null) { one(move.id, to); return; }
      var row = rowNow(sc, move.row);
      if (!row) { st.move = null; redraw(ctx, ['set-plan-left']); return; }
      // A row with a name keeps its choice for everybody who gets that name later. One without a name is only these students.
      if (row.name) {
        place(ctx, sc, 'move', { name: row.name, category: to, was: null }, function () {
          st.undo = { school: sc.id, text: row.name + ' is now in ' + nameOf(to) + '.', body: { name: row.name, category: null, was: to } };
          return { text: 'Now in ' + nameOf(to) + '. What they pay is the same.', to: ['set-plan-undo', 'set-plan-left'] };
        });
        return;
      }
      place(ctx, sc, 'move', { whole: true, members: row.people.map(function (person) { return { memberId: person.id, category: to, was: null }; }) }, function (body) {
        return rowDone(st, sc, body, ' in ' + nameOf(to), row.people.map(function (person) { return { memberId: person.id, category: null, was: to }; }));
      });
    } else if (act === 'mem-say') one(id, el.getAttribute('data-to'));
    else if (act === 'mem-sure') {
      var ready = sure(sc).map(function (person) { return { memberId: person.id, category: person.suggestion.category }; });
      place(ctx, sc, 'sure', { suggested: true, members: ready }, function (body) {
        return rowDone(st, sc, body, '', ready.map(function (row) { return { memberId: row.memberId, category: null, was: row.category }; }));
      });
    } else if (act === 'mem-undo' && st.undo) {
      var undo = st.undo;
      place(ctx, sc, 'undo', undo.body, function (body) {
        return { text: undo.body.name ? undo.body.name + ' is back under Not placed yet.' : students(body.placed) + ' put back under Not placed yet.' +
          (body.kept ? ' Somebody else moved ' + students(body.kept) + ' since, and that was kept.' : ''), to: ['set-plan-left'] };
      });
    } else if (act === 'mem-unname') {
      var name = el.getAttribute('data-name');
      place(ctx, sc, 'move', { name: name, category: null, was: el.getAttribute('data-to') }, function () { return { text: name + ' is back to where its name puts it.', to: ['set-plan-left'] }; });
    }
  }

  /* ---- add, change, put up for sale, stop selling ---- */

  function formHtml(ctx, sc) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var form = st.form;
    var plan = form.id ? planOf(sc, form.id) : null;
    var on = plan ? onPrice(sc, plan) : 0;
    var selling = sc.body.plans.filter(function (row) { return row.offered && row.active; });
    var title = !plan ? 'New membership' : plan.offered ? 'Change ' + esc(plan.name) : 'Put ' + esc(plan.name) + ' up for sale';
    var pick = function (key, label, options) {
      return '<div class="set-row"><label for="set-plan-' + key + '">' + label + '</label><select id="set-plan-' + key + '" data-act="mem-field" data-key="' + key + '">' + options.map(function (row) {
        return '<option value="' + row[0] + '"' + (form.draft[key] === row[0] ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
      }).join('') + '</select></div>';
    };
    var notes = [];
    if (plan && plan.offered) notes.push('A new name or price is for people who join from now on.' + (on ? ' The ' + people(on) + ' on it now keep what they have.' : ''));
    if (plan && !plan.offered) notes.push(on ? 'The ' + people(on) + ' on this price now keep it, whatever you set here.' : 'This is the price new people will get.');
    if ((!plan || !plan.offered) && !selling.length) notes.push('Once this is for sale, the enrollment form at this school lists only what is for sale.');
    var stopping = form.stop && plan;
    var last = stopping && selling.length === 1;
    return '<div class="card set-card"><h3>' + title + '</h3>' +
      (plan ? '<p class="set-help">Bills ' + esc(plan.pays) + '</p>' : pick('program', 'Program', PROGRAMS) + pick('interval', 'Bills', BILLS)) +
      FIELDS.map(function (field) { return kit().fieldHtml(ctx, field, plan || {}, form.draft, { form: 'plan', act: 'mem-field' }); }).join('') +
      notes.map(function (text) { return '<p class="set-help">' + text + '</p>'; }).join('') +
      (stopping ? '<p class="set-note">Nobody new can be enrolled in this after you stop selling it. ' + (on ? 'The ' + people(on) + ' on it keep it and keep paying.' : 'Nobody is on it.') + ' You can put it back up for sale later, further down this page.' +
        (last ? ' It is the last one for sale here, so the enrollment form goes back to listing old prices.' : '') + '</p>' : '') +
      '<p class="set-problem" id="set-problem" role="alert">' + esc(form.problem || '') + '</p>' +
      '<div class="set-bar">' + (plan && plan.offered ? '<button type="button" class="big danger" data-act="mem-stop"' + (st.busy ? ' disabled' : '') + '>' + (stopping ? 'Yes, stop selling it' : 'Stop selling') + '</button>' : '') +
      '<button type="button" class="big" data-act="mem-close"' + (st.busy ? ' disabled' : '') + '>Cancel</button><button type="button" class="big primary" data-act="mem-save"' + (st.busy ? ' disabled' : '') + '>' +
      (st.busy ? 'Saving…' : plan && !plan.offered ? 'Put up for sale' : 'Save') + '</button></div></div>';
  }

  /* ---- $100 off for enrolling the day of the intro class ---- */

  function monthName(key) { return new Date(key + '-15T12:00:00Z').toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }); }

  function introHtml(ctx, sc) {
    var intro = sc.body.introCredit;
    if (!intro) return '';
    var st = state(ctx.ui);
    var given = intro.months;
    return '<div class="card set-card mem-intro"><h3>Same-day intro credit</h3><p class="set-help">New Taekwondo students who enroll the same day as their intro class get this much off their first payment. Fitboxing does not get it. A change is for new enrollments only.</p>' +
      (sc.body.can.change ? INTRO_FIELDS.map(function (field) { return kit().fieldHtml(ctx, field, intro, sc.intro.draft, { form: 'intro', act: 'mem-intro-field' }); }).join('') +
        '<p class="set-problem" role="alert">' + ctx.esc(sc.intro.problem) + '</p><div class="set-bar"><button type="button" class="big primary" data-act="mem-intro-save"' + (waiting(ctx, sc) ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : 'Save') + '</button></div>'
        : '<p>' + (intro.on ? 'On. ' + money(intro.amountCents) + ' off.' : 'Off.') + '</p>') +
      (!given ? '' : given.length ? '<h4>Given in the last 12 months</h4><table class="mem-given"><thead><tr><th scope="col">Month</th><th scope="col">Students</th><th scope="col">Amount</th></tr></thead><tbody>' + given.map(function (row) {
        return '<tr><td>' + monthName(row.month) + '</td><td>' + row.students + (row.canceled ? ' <span class="set-help">' + row.canceled + ' canceled</span>' : '') + '</td><td>' + money(row.amountCents) + '</td></tr>';
      }).join('') + '</tbody></table><p class="set-help">Not income. This is money taken off tuition.</p>' : '<p class="set-help">None given in the last 12 months.</p>') + '</div>';
  }

  function saveIntro(ctx, sc) {
    var st = state(ctx.ui);
    var intro = sc.body.introCredit;
    var out = kit().changesOf(INTRO_FIELDS, intro, sc.intro.draft);
    sc.intro.problem = out.error || (out.any ? '' : 'Nothing was changed.');
    if (sc.intro.problem) { redraw(ctx); return; }
    st.busy = true;
    redraw(ctx);
    var next = Object.assign({ on: intro.on, amountCents: intro.amountCents }, out.changes);
    ctx.api('/v1/enroll/intro-credit', { method: 'POST', body: { locationId: sc.id, on: next.on, amountCents: next.amountCents } }).then(function (res) {
      st.busy = false;
      if (res.ok && res.body && res.body.introCredit) {
        Object.assign(intro, res.body.introCredit);
        sc.intro.draft = {};
        ctx.toast('ok', intro.on ? 'Saved. New students get ' + money(intro.amountCents) + ' off at ' + ctx.school(sc.id) + '.' : 'Saved. The credit is off at ' + ctx.school(sc.id) + '.');
      } else {
        sc.intro.problem = kit().problem(res, res.offline ? 'Check this page before you try again.' : 'Nothing was saved.');
        if (res.offline) load(ctx, sc);
      }
      redraw(ctx);
    });
  }

  function send(ctx, sc, plan, changes, failed, words) {
    var st = state(ctx.ui);
    ctx.api('/v1/settings/' + sc.id + '/plans' + (plan ? '/' + plan.id : ''), {
      method: plan ? 'PATCH' : 'POST', body: plan ? { version: plan.version, changes: changes } : { changes: changes },
    }).then(function (res) {
      st.busy = false;
      st.web = '';
      if (res.ok && res.body && res.body.plan) {
        st.form = null;
        // Shows what was saved right away. The list still loads, for the counts and the order.
        if (sc.body && plan && res.body.plan.id === plan.id) Object.assign(plan, res.body.plan, { amountCents: res.body.plan.priceCents });
        load(ctx, sc);
        ctx.toast('ok', words(res.body));
      } else {
        failed(kit().problem(res, res.offline ? 'Check the list before you try again.' : 'Nothing was saved.'));
        // Somebody else saved first, or no answer came. Show what the server has now.
        if (res.status === 409 || res.offline) load(ctx, sc);
      }
      redraw(ctx);
    });
  }

  function save(ctx, sc) {
    var st = state(ctx.ui);
    var form = st.form;
    var plan = form.id ? planOf(sc, form.id) : null;
    if (form.id && !plan) { st.form = null; redraw(ctx); return; }
    var out = kit().changesOf(FIELDS, plan || {}, form.draft);
    if (!plan && !out.error && (!out.changes.name || out.changes.priceCents == null)) out.error = 'A membership needs a name and a price.';
    if (out.error) { form.problem = out.error; redraw(ctx); return; }
    if (!plan) { out.changes.program = form.draft.program; out.changes.interval = form.draft.interval; }
    else if (!plan.offered) out.changes.offered = true;
    if (plan && !Object.keys(out.changes).length) { st.form = null; redraw(ctx); return; }
    st.busy = true;
    form.problem = '';
    form.stop = false;
    redraw(ctx);
    send(ctx, sc, plan, out.changes, function (text) { if (st.form) st.form.problem = text; }, function (body) {
      return body.plan.name + (plan && plan.offered ? ' saved.' : ' is for sale.') + (body.keptMembers ? ' ' + people(body.keptMembers) + ' on the old price keep it.' : '');
    });
  }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('mem-') !== 0) return false;
    if (act === 'mem-field' || act === 'mem-to' || act === 'mem-intro-field') return true;
    var st = state(ctx.ui);
    var sc = school(ctx);
    var id = el.getAttribute('data-id') || '';
    if (act === 'mem-school') { ctx.pickSchool(id); return true; }
    if (!sc) return true;
    if (act === 'mem-retry') { load(ctx, sc); ctx.render(); return true; }
    if (act === 'mem-jump') { var left = root.document.getElementById('mem-left'); if (left && left.scrollIntoView) left.scrollIntoView({ block: 'center' }); return true; }
    if (!sc.body || st.busy || st.web || (sc.status === 'loading' && !/^mem-(close|save|stop)$/.test(act))) return true;
    if (act === 'mem-intro-save') saveIntro(ctx, sc);
    else if (act === 'mem-edit') {
      st.problem = '';
      // An old price with no row of its own starts a new membership with that price filled in.
      var cents = id ? '' : el.getAttribute('data-cents') || '';
      st.form = { school: sc.id, id: id, stop: false, problem: '', draft: id ? {} : {
        program: el.getAttribute('data-program') || (sc.id.indexOf('goninja') === 0 ? 'goninja' : 'taekwondo'), interval: el.getAttribute('data-interval') || 'every_4_weeks',
        name: el.getAttribute('data-name') || '', priceCents: cents && (Number(cents) / 100).toFixed(2), publicSale: false,
      } };
      st.move = null;
      ctx.render();
      root.scrollTo(0, 0);
    } else if (act === 'mem-close') { st.form = null; ctx.render(); }
    else if (act === 'mem-save') save(ctx, sc);
    else if (act === 'mem-stop' && st.form) {
      var plan = planOf(sc, st.form.id);
      if (!st.form.stop || !plan) { st.form.stop = true; redraw(ctx); return true; }
      st.busy = true;
      redraw(ctx);
      send(ctx, sc, plan, { offered: false }, function (text) { if (st.form) { st.form.problem = text; st.form.stop = false; } }, function () { return plan.name + ' is no longer for sale.'; });
    } else if (act === 'mem-web') {
      var shown = planOf(sc, id);
      if (!shown) return true;
      st.web = id;
      st.problem = '';
      redraw(ctx);
      send(ctx, sc, shown, { publicSale: !shown.publicSale }, function (text) { st.problem = text; }, function (body) {
        return body.plan.name + (body.plan.publicSale ? ' is on the website.' : ' is off the website.');
      });
    } else if (sc.body.placement) handlePlacing(act, id, el, ctx, sc);
    return true;
  }

  /** Typing keeps the cursor: nothing is drawn again. */
  function change(el, ctx) {
    var act = el.getAttribute && el.getAttribute('data-act');
    if (act === 'mem-to') { if (state(ctx.ui).move) state(ctx.ui).move.to = el.value; return true; }
    if (act !== 'mem-field' && act !== 'mem-intro-field') return false;
    var form = act === 'mem-field' ? state(ctx.ui).form : (school(ctx) || {}).intro;
    if (form) form.draft[el.getAttribute('data-key')] = el.type === 'checkbox' ? el.checked : el.value;
    return true;
  }

  /* ---- the page ---- */

  function page(ctx) {
    var sc = school(ctx);
    var st = state(ctx.ui);
    var esc = ctx.esc;
    var wrap = function (html, head) { return '<div class="set-desk mem-desk"><section class="set-body"><div class="set-head"><h1>Memberships</h1>' + (head || '') + '</div>' + html + '</section></div>'; };
    if (!ctx.signedIn) return wrap('<p class="quiet">Sign in to see memberships.</p>');
    if (!sc) {
      return wrap('<div class="card set-card"><p>Each school has its own prices. Pick a school.</p><div class="set-schools">' + ctx.schools.filter(function (row) { return row.id !== 'all'; }).map(function (row) {
        return '<button type="button" class="big" data-act="mem-school" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
      }).join('') + '</div></div>');
    }
    if (st.move && st.move.school !== sc.id) st.move = null;
    if (st.undo && st.undo.school !== sc.id) st.undo = null;
    readFolds(sc);
    if (!sc.status) load(ctx, sc);
    if (!sc.body) {
      return wrap(sc.status === 'error' ? '<div class="card"><p>' + esc(sc.error) + '</p><button type="button" class="big" data-act="mem-retry">Try again</button></div>' : '<p class="quiet">Loading memberships…</p>');
    }
    var can = sc.body.can.change;
    var enroll = '<button type="button" class="big primary" data-act="open-enroll">Enroll someone</button>';
    if (can && st.form && st.form.school === sc.id && (!st.form.id || planOf(sc, st.form.id))) return wrap(formHtml(ctx, sc));
    var plans = sc.body.plans;
    var selling = plans.filter(function (row) { return row.offered && row.active; });
    var rest = plans.filter(function (row) { return selling.indexOf(row) < 0; });
    var used = rest.filter(function (row) { return row.members > 0; });
    // One-time items and the free trial are not a price somebody could be sold every month.
    var unused = rest.filter(function (row) { return !row.members && row.active && row.interval !== 'prepaid_term'; });
    var stopped = rest.filter(function (row) { return !row.members && !row.active && row.interval !== 'prepaid_term'; });
    var onOld = used.reduce(function (sum, row) { return sum + row.members; }, 0);
    var here = sc.body.placement;
    var more = oldHtml(ctx, sc, unused, 'Old prices nobody is on (' + unused.length + ')') + oldHtml(ctx, sc, stopped, 'Stopped (' + stopped.length + ')');
    var list;
    if (here) {
      var out = here.notPlaced.reduce(function (sum, row) { return sum + row.members; }, 0);
      // Everybody with a membership, the ones on hold too. Today's "Active members" leaves out a student on hold, so it can be lower.
      list = '<p class="mem-lede"><strong>' + (here.members === 1 ? '1 student has' : here.members + ' students have') + ' a membership</strong> at this school, counting students on hold.' + (here.sorts && out ? ' ' + (here.members - out) + ' are in a membership below, and <button type="button" class="link" data-act="mem-jump">' + out + (out === 1 ? ' is' : ' are') + ' not placed yet</button>.' : '') + '</p>' +
        (selling.length ? '' : forSaleHtml(ctx, sc, selling)) +
        here.cards.map(function (card) { return cardHtml(ctx, sc, card); }).join('') + undoHtml(ctx, sc) + notPlacedHtml(ctx, sc) + byNameHtml(ctx, sc) +
        // An old price somebody pays is under its membership above. Amounts are for a login that sees money.
        (sc.body.can.oldPrices ? more : '');
    } else {
      list = forSaleHtml(ctx, sc, selling) +
        oldHtml(ctx, sc, used, 'Old prices still in use (' + prices(used.length) + ', ' + people(onOld) + ')') + more;
    }
    return wrap(
      staleHtml(ctx, sc, true) +
      '<div class="set-head"><h2>' + (here ? '' : 'For sale · ') + esc(ctx.school(sc.id)) + '</h2>' + (can ? '<button type="button" class="big" data-act="mem-edit">Add a membership</button>' : '') + '</div>' +
      '<p class="set-help mem-lede">A new price is for people who join from now on. Members keep the price they have.' + (can ? '' : ' Prices are changed by a login with Settings and Revenue access.') + '</p>' +
      '<p class="set-problem" role="alert">' + esc(st.problem) + '</p>' +
      list + introHtml(ctx, sc) + (root.CrmReferrals ? root.CrmReferrals.settingHtml() : '') +
      (can ? '<p class="set-help">Hold and cancellation rules are in <a href="#settings-membership">Settings, Memberships</a>.</p>' : ''), enroll);
  }

  /** Coming in from the menu or a link reads the list again. */
  function open(ui) {
    var st = state(ui);
    if (!st.busy) { st.form = null; st.move = null; st.undo = null; }
    st.problem = '';
    Object.keys(st.schools).forEach(function (key) { st.schools[key].status = ''; st.schools[key].intro = { draft: {}, problem: '' }; });
  }

  root.CrmMembershipsDesk = { page: page, handle: handle, change: change, open: open };
})(typeof window !== 'undefined' ? window : globalThis);
