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

  function kit() { return root.CrmSettingsDesk.kit; }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function people(n) { return n === 1 ? '1 member' : n + ' members'; }
  function prices(n) { return n === 1 ? '1 price' : n + ' prices'; }

  function state(ui) {
    if (!ui.membershipsDesk) ui.membershipsDesk = { schools: {}, form: null, move: null, busy: false, web: '', problem: '' };
    return ui.membershipsDesk;
  }
  function school(ctx) {
    var st = state(ctx.ui);
    var id = ctx.scope;
    if (!id || id === 'all') return null;
    if (!st.schools[id]) st.schools[id] = { id: id, status: '', error: '', body: null, open: {} };
    return st.schools[id];
  }
  function planOf(sc, id) { return sc.body.plans.filter(function (row) { return row.id === id; })[0]; }

  /** Everybody a price change could worry about: on this row, or paying this price on another one. */
  function onPrice(sc, plan) {
    var pays = 0;
    if (sc.body.placement) sc.body.placement.cards.forEach(function (card) { card.sale.forEach(function (row) { if (row.planId === plan.id) pays = row.members; }); });
    return Math.max(plan.members, pays);
  }

  function load(ctx, sc) {
    sc.status = 'loading';
    var asked = sc.asked = (sc.asked || 0) + 1;
    ctx.api('/v1/enroll/memberships?locationId=' + encodeURIComponent(sc.id)).then(function (res) {
      if (sc.asked !== asked) return;
      if (res.ok && res.body && Array.isArray(res.body.plans)) { sc.body = res.body; sc.status = 'ready'; }
      else { sc.status = 'error'; sc.error = kit().problem(res, 'The memberships did not load.'); }
      redraw(ctx);
    });
  }
  /** The buttons wait for the new list, so the next change starts from what was just saved. */
  function waiting(ctx, sc) { var st = state(ctx.ui); return !!(st.web || st.busy || sc.status === 'loading'); }
  function redraw(ctx) {
    if (ctx.ui.tab !== 'memberships') return;
    var doc = root.document;
    var focused = doc.activeElement && doc.activeElement.id;
    ctx.ui.holdScroll = true;
    ctx.render();
    var again = focused && String(focused).indexOf('set-plan-') === 0 ? doc.getElementById(focused) : null;
    if (again) again.focus();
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
  function wayHtml(ctx, sc, plan, count) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var busy = st.web === plan.id;
    return '<li class="mem-way"><strong class="mem-price">' + money(plan.priceCents) + '</strong><span>' + esc(plan.pays) + '</span>' +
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
    return '<details class="' + (cls || 'set-more') + '"' + (sc.open[key] ? ' open' : '') + '><summary data-act="mem-open" data-id="' + ctx.esc(key) + '">' + title + '</summary>' + html + '</details>';
  }

  /** The list to pick from, for one student or for a whole row. */
  function moveHtml(ctx, sc, all) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
    var off = waiting(ctx, sc) ? ' disabled' : '';
    return '<div class="mem-move"><label for="set-plan-move">' + (all ? 'Membership for all ' + st.move.members.length : 'Membership') + '</label><select id="set-plan-move" data-act="mem-to">' +
      '<option value="">Pick a membership</option>' + sc.body.placement.choices.map(function (row) {
        return '<option value="' + esc(row.key) + '"' + (st.move.to === row.key ? ' selected' : '') + '>' + esc(row.name) + '</option>';
      }).join('') + (st.move.byHand ? '<option value="auto"' + (st.move.to === 'auto' ? ' selected' : '') + '>Let the plan name decide</option>' : '') + '</select>' +
      '<button type="button" class="big primary" data-act="mem-place"' + off + '>' + (st.busy ? 'Saving…' : 'Save') + '</button><button type="button" class="big" data-act="mem-stay"' + off + '>Cancel</button>' +
      '<p class="set-problem" role="alert">' + esc(st.move.problem) + '</p></div>';
  }

  function whoHtml(ctx, sc, person, unplaced) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
    var moving = st.move && st.move.id === person.id;
    var off = waiting(ctx, sc) ? ' disabled' : '';
    var says = sc.body.can.change ? person.suggestion : null;
    var notes = (person.byHand ? ['Placed by hand'] : []).concat(person.notes);
    if (says) notes.push('Last paid tuition: ' + says.from + ', ' + says.on + (says.sure ? '' : '. Check this one first'));
    return '<li class="mem-who"><button type="button" class="mem-name" data-act="open-member" data-id="' + esc(person.id) + '" data-name="' + esc(person.name) + '" data-school="' + esc(sc.id) + '">' + esc(person.name) + '</button>' +
      (notes.length ? '<span class="set-help">' + notes.map(esc).join(' · ') + '</span>' : '') +
      (!sc.body.can.change || !sc.body.placement.sorts ? '' : moving ? moveHtml(ctx, sc) :
        '<span class="mem-acts">' + (says ? '<button type="button" class="big" data-act="mem-say" data-id="' + esc(person.id) + '" data-to="' + esc(says.category) + '" aria-label="Put ' + esc(person.name) + ' in ' + esc(says.name) + '"' + off + '>Put in ' + esc(says.name) + '</button>' : '') +
        '<button type="button" class="big" id="set-plan-mv-' + esc(person.id) + '" data-act="mem-move" data-id="' + esc(person.id) + '"' + (person.byHand ? ' data-hand="1"' : '') + ' aria-label="' + (unplaced ? 'Pick a membership for ' + esc(person.name) : 'Move ' + esc(person.name) + ' to another membership') + '"' + off + '>' + (says ? 'Other' : unplaced ? 'Pick' : 'Move') + '</button></span>') + '</li>';
  }
  function whoList(ctx, sc, list, unplaced) { return '<ul class="mem-people">' + list.map(function (person) { return whoHtml(ctx, sc, person, unplaced); }).join('') + '</ul>'; }

  function saleHtml(ctx, sc, row) {
    var plan = planOf(sc, row.planId);
    if (!plan) return '';
    var count = row.members ? people(row.members) + (row.members === 1 ? ' pays this' : ' pay this') : 'Nobody pays this yet';
    return wayHtml(ctx, sc, plan, row.members && row.people ? fold(ctx, sc, 'sale:' + plan.id, count, whoList(ctx, sc, row.people), 'mem-names') : '<span class="mem-count">' + count + '</span>');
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
    return '<div class="card set-card mem-group"><div class="mem-top"><h3>' + esc(card.name) + '</h3><strong>' + people(card.members) + '</strong></div>' +
      (card.sale.length ? '<ul class="mem-ways">' + card.sale.map(function (row) { return saleHtml(ctx, sc, row); }).join('') + '</ul>'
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
    return '<div class="set-head" id="mem-left"><h2>Not placed yet · ' + people(total) + '</h2></div><div class="card set-card">' +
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
      return '<li><span><strong>' + ctx.esc(row.name) + '</strong><span class="set-help">In ' + ctx.esc(row.categoryName) + '</span></span><button type="button" class="big" data-act="mem-unname" data-name="' + ctx.esc(row.name) + '" aria-label="Undo the choice for ' + ctx.esc(row.name) + '"' + (waiting(ctx, sc) ? ' disabled' : '') + '>Undo</button></li>';
    }).join('') + '</ul></div>');
  }

  /** Saves where somebody belongs. What they pay is not part of it. */
  function place(ctx, sc, body, words) {
    var st = state(ctx.ui);
    st.busy = body.suggested ? 'sure' : 'move';
    redraw(ctx);
    ctx.api('/v1/settings/' + sc.id + '/placements', { method: 'POST', body: body }).then(function (res) {
      st.busy = false;
      if (res.ok && res.body && res.body.saved) {
        st.move = null;
        load(ctx, sc);
        ctx.toast('ok', words(res.body));
      } else {
        var text = kit().problem(res, res.offline ? 'Check the list before you try again.' : 'Nothing was saved.');
        if (st.move) st.move.problem = text; else ctx.toast('bad', text);
        if (res.status === 404 || res.offline) load(ctx, sc);
      }
      redraw(ctx);
    });
  }

  function handlePlacing(act, id, el, ctx, sc) {
    var st = state(ctx.ui);
    var here = sc.body.placement;
    var nameOf = function (key) { return here.choices.filter(function (row) { return row.key === key; }).map(function (row) { return row.name; })[0] || ''; };
    if (act === 'mem-move') { st.move = { school: sc.id, id: id, members: [id], to: '', byHand: el.getAttribute('data-hand') === '1', problem: '' }; redraw(ctx); }
    else if (act === 'mem-row') {
      var row = here.notPlaced.filter(function (one) { return one.key === id; })[0];
      if (row) st.move = { school: sc.id, row: id, name: row.name, members: row.people.map(function (person) { return person.id; }), to: '', problem: '' };
      redraw(ctx);
    } else if (act === 'mem-stay') { st.move = null; redraw(ctx); }
    else if (act === 'mem-place' && st.move) {
      var move = st.move;
      if (!move.to) { move.problem = 'Pick a membership first.'; redraw(ctx); return; }
      var to = move.to === 'auto' ? null : move.to;
      move.problem = '';
      // A row with a name keeps its choice for everybody who gets that name later. One without a name is only these students.
      place(ctx, sc, move.row ? { name: move.name, category: to } : { members: move.members.map(function (one) { return { memberId: one, category: to }; }) }, function () {
        return (to ? 'Now in ' + nameOf(to) + '.' : 'The plan name decides again.') + ' What they pay is the same.';
      });
    } else if (act === 'mem-say') {
      place(ctx, sc, { members: [{ memberId: id, category: el.getAttribute('data-to') }] }, function () { return 'Now in ' + nameOf(el.getAttribute('data-to')) + '. What they pay is the same.'; });
    } else if (act === 'mem-sure') {
      place(ctx, sc, { suggested: true, members: sure(sc).map(function (person) { return { memberId: person.id, category: person.suggestion.category }; }) }, function (body) {
        return (body.placed === 1 ? '1 student' : body.placed + ' students') + ' placed. What they pay is the same.';
      });
    } else if (act === 'mem-unname') {
      var name = el.getAttribute('data-name');
      place(ctx, sc, { name: name, category: null }, function () { return name + ' is back to where its name puts it.'; });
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
    if (act === 'mem-field' || act === 'mem-to') return true;
    var st = state(ctx.ui);
    var sc = school(ctx);
    var id = el.getAttribute('data-id') || '';
    if (act === 'mem-school') { ctx.pickSchool(id); return true; }
    if (!sc) return true;
    if (act === 'mem-retry') { load(ctx, sc); ctx.render(); return true; }
    // The browser opens and closes it. This only remembers, for the next time the page is drawn.
    if (act === 'mem-open') { sc.open[id] = !sc.open[id]; return true; }
    if (act === 'mem-jump') { var left = root.document.getElementById('mem-left'); if (left && left.scrollIntoView) left.scrollIntoView({ block: 'center' }); return true; }
    if (!sc.body || st.busy || st.web || (sc.status === 'loading' && !/^mem-(close|save|stop)$/.test(act))) return true;
    if (act === 'mem-edit') {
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
    if (act !== 'mem-field') return false;
    var form = state(ctx.ui).form;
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
      list = '<p class="mem-lede"><strong>' + people(here.members) + '</strong> at this school.' + (here.sorts && out ? ' ' + (here.members - out) + ' are in a membership below, and <button type="button" class="link" data-act="mem-jump">' + out + (out === 1 ? ' is' : ' are') + ' not placed yet</button>.' : '') + '</p>' +
        (selling.length ? '' : forSaleHtml(ctx, sc, selling)) +
        here.cards.map(function (card) { return cardHtml(ctx, sc, card); }).join('') + notPlacedHtml(ctx, sc) + byNameHtml(ctx, sc) +
        // An old price somebody pays is under its membership above. Amounts are for a login that sees money.
        (sc.body.can.oldPrices ? more : '');
    } else {
      list = forSaleHtml(ctx, sc, selling) +
        oldHtml(ctx, sc, used, 'Old prices still in use (' + prices(used.length) + ', ' + people(onOld) + ')') + more;
    }
    return wrap(
      (sc.status === 'error' ? '<p class="set-problem" role="alert">' + esc(sc.error) + ' This list may be out of date. <button type="button" class="big" data-act="mem-retry">Try again</button></p>' : '') +
      '<div class="set-head"><h2>' + (here ? '' : 'For sale · ') + esc(ctx.school(sc.id)) + '</h2>' + (can ? '<button type="button" class="big" data-act="mem-edit">Add a membership</button>' : '') + '</div>' +
      '<p class="set-help mem-lede">A new price is for people who join from now on. Members keep the price they have.' + (can ? '' : ' Prices are changed by a login with Settings and Revenue access.') + '</p>' +
      '<p class="set-problem" role="alert">' + esc(st.problem) + '</p>' +
      list +
      (can ? '<p class="set-help">Hold and cancellation rules are in <a href="#settings-membership">Settings, Memberships</a>.</p>' : ''), enroll);
  }

  /** Coming in from the menu or a link reads the list again. */
  function open(ui) {
    var st = state(ui);
    if (!st.busy) { st.form = null; st.move = null; }
    st.problem = '';
    Object.keys(st.schools).forEach(function (key) { st.schools[key].status = ''; });
  }

  root.CrmMembershipsDesk = { page: page, handle: handle, change: change, open: open };
})(typeof window !== 'undefined' ? window : globalThis);
