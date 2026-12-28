/* Families to group (People menu), for owners and school leads.
 * People who look like one family and sit in separate accounts. The server finds them, says why, and
 * does a trial run before anything is saved, so what this page shows before the button is what the
 * button does. Nothing is grouped by itself. The menu line shows only while the switch is on. */
(function (root) {
  var SCHOOLS = { waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona' };
  var LEVELS = [
    ['sure', 'Sure', 'Everything points to one family, and nobody’s sign-in would show more than it does now.'],
    ['likely', 'Likely', 'Good signs. Look at who would see more before you group them.'],
    ['maybe', 'Maybe', 'Only a small sign. Ask the family if you do not know them.'],
    ['question', 'Ask first', 'Something says these could be two homes. Talk to the parents before you group them.'],
  ];
  var MORE = 40;
  var state = fresh();
  function fresh() { return { on: false, off: false, data: null, error: '', tab: 'sure', picked: '', check: null, checkError: '', asked: false, busy: '', undo: '', shown: MORE, review: null }; }

  function on() { return state.on; }
  function day(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1] + ' ' + Number(m[3]) : '';
  }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
  function and(list) { return list.length < 2 ? list.join('') : list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1]; }
  function said(res, fallback) {
    var error = res.body && res.body.error;
    return res.offline ? 'The CRM did not answer. Look at the list again before you retry.' : ((error && error.message) || fallback);
  }
  function kids(group) { return group.families.reduce(function (all, home) { return all.concat(home.students); }, []); }
  function uniq(list) { return list.filter(function (one, i) { return one && list.indexOf(one) === i; }); }
  function title(group) { return and(uniq(kids(group).map(function (row) { return row.name; }))); }
  function groups(ctx, level) {
    return ((state.data && state.data.groups) || []).filter(function (group) {
      return (!level || group.level === level) && (!ctx.school || ctx.school === 'all' || kids(group).some(function (row) { return row.locationId === ctx.school; }));
    });
  }
  function find(key) { return ((state.data && state.data.groups) || []).filter(function (group) { return group.key === key; })[0]; }

  /** The menu only asks whether the switch is on. The page asks for the list. */
  function pull(ctx, full) {
    if (!ctx.live) return;
    ctx.api('/v1/desk/family-groups' + (full ? '' : '?quick=1')).then(function (res) {
      var was = JSON.stringify([state.on, state.off, state.data, state.error]);
      if (res.ok && res.body) {
        state.on = !!res.body.on; state.error = ''; if (full) state.off = !res.body.on;
        if (full) state.data = res.body.on ? res.body : null;
        if (full && state.picked && !find(state.picked)) { state.picked = ''; state.check = null; }
      } else if (full) state.error = said(res, 'The list did not load.');
      if (was !== JSON.stringify([state.on, state.off, state.data, state.error])) ctx.draw();
    });
  }

  // ---- The list ------------------------------------------------------------------------------------

  function where(home) { return uniq(home.students.map(function (row) { return SCHOOLS[row.locationId] || ''; })).join(', '); }
  function rowHtml(esc, group) {
    var own = group.key === state.picked;
    return '<button type="button" class="fg-row' + (own ? ' on' : '') + '" data-act="fg-pick" data-id="' + esc(group.key) + '"' + (own ? ' aria-current="true"' : '') + '>' +
      '<strong>' + esc(title(group)) + (group.isNew ? ' <span class="fg-new">New</span>' : '') + '</strong>' +
      '<span>' + esc(uniq(group.families.map(where)).join(', ')) + ' · ' + group.families.length + ' accounts</span>' +
      '<span>' + esc((group.questions && group.questions[0]) || group.reasons[0] || '') + '</span></button>';
  }

  function listHtml(ctx) {
    var esc = ctx.esc;
    var rows = groups(ctx, state.tab);
    var level = LEVELS.filter(function (row) { return row[0] === state.tab; })[0];
    return '<div class="fg-list"><p class="fg-hint">' + esc(level[2]) + '</p>' +
      (state.tab === 'sure' && rows.length > 1 ? '<button type="button" class="big fg-all" data-act="fg-review">Review all ' + rows.length + ' together</button>' : '') +
      (rows.length ? rows.slice(0, state.shown).map(function (group) { return rowHtml(esc, group); }).join('') : '<p class="fg-empty">Nobody here right now.</p>') +
      (rows.length > state.shown ? '<button type="button" class="big" data-act="fg-more">Show more</button>' : '') + '</div>';
  }

  // ---- One family ----------------------------------------------------------------------------------

  function studentHtml(esc, row) {
    var name = row.id ? '<button type="button" class="textbtn fg-name" data-act="fg-open" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>' : esc(row.name);
    return '<li>' + name + '<span>' + esc([row.id ? SCHOOLS[row.locationId] : '', row.adult ? 'adult' : '', row.current ? '' : 'not training now'].filter(Boolean).join(' · ')) + '</span></li>';
  }
  function accountHtml(esc, head, parents, students, cls) {
    return '<div class="fg-account ' + cls + '"><h4>' + esc(head) + '</h4><p>' + esc(parents.length ? and(parents) : 'No parent on file') + '</p><ul>' + students.map(function (row) { return studentHtml(esc, row); }).join('') + '</ul></div>';
  }
  function part(head, body) { return '<section class="fg-part"><h3>' + head + '</h3>' + body + '</section>'; }

  function billHtml(esc, bill) {
    return '<li><strong>' + esc(bill.who) + '</strong><span>' + esc([bill.plan, SCHOOLS[bill.locationId]].filter(Boolean).join(' · ')) + '</span><span>' +
      esc(money(bill.cents) + (bill.on ? ' on ' + day(bill.on) : '') + ', ' + (bill.inPerson ? 'paid at the desk' : bill.method || 'no saved card')) + '</span></li>';
  }
  function loginHtml(esc, login) {
    var gains = login.gains.length > 0;
    var reads = login.reads || [];
    return '<li' + (gains || reads.length ? ' class="fg-more-seen"' : '') + '><strong>' + esc(login.name) + '</strong><span>' + esc(login.name === login.email ? '' : login.email) + '</span>' +
      (gains ? '<span>Will now also see ' + esc(and(login.gains)) + (login.parent ? (login.cards ? ': classes, bills, messages, and saved cards' : ': classes, bills, and messages') : '') + '.</span>' : '') +
      (reads.length ? '<span>Will now also see messages for ' + esc(and(reads)) + '.</span>' : '') +
      (gains || reads.length ? '' : '<span>Sees ' + esc(and(login.before) || 'nobody') + '. No change.</span>') + '</li>';
  }

  function detailHtml(ctx) {
    var esc = ctx.esc;
    var group = find(state.picked);
    if (!group) return '<div class="fg-detail fg-none"><p>Pick a family to see what would change.</p></div>';
    var check = state.check;
    var busy = !!state.busy;
    var body = '<button type="button" class="textbtn fg-back" data-act="fg-back">Back to the list</button><h2>' + esc(title(group)) + '</h2>' +
      (group.questions.length ? '<div class="fg-ask"><h3>Ask the parents first</h3><ul>' + group.questions.map(function (words) { return '<li>' + esc(words) + '</li>'; }).join('') + '</ul></div>' : '') +
      part('Why we think so', '<ul class="fg-why">' + group.reasons.map(function (words) { return '<li>' + esc(words) + '</li>'; }).join('') + '</ul>') +
      part('Now', '<div class="fg-accounts">' + group.families.map(function (home, i) { return accountHtml(esc, 'Account ' + (i + 1), home.parents, home.students, ''); }).join('') + '</div>');
    if (!check) {
      body += state.checkError ? '<p class="info-error" role="alert">' + esc(state.checkError) + '</p><button type="button" class="big" data-act="fg-pick" data-id="' + esc(group.key) + '">Look again</button>'
        : '<p class="quiet" role="status">Checking cards, bills, and sign-ins.</p>';
    } else {
      body += part('After', accountHtml(esc, 'One account', check.parents, kids(group), 'fg-one') + (check.payer ? '<p class="fg-line">' + (check.payerEmail ? 'Payment emails go to ' + esc(check.payer) + ', ' + esc(check.payerEmail) + '.' : 'Payment emails go to nobody. No email on file for ' + esc(check.payer) + '.') + '</p>' : '') +
          check.notes.map(function (words) { return '<p class="fg-line">' + esc(words) + '</p>'; }).join('')) +
        part('Who sees whom', check.logins.length ? '<ul class="fg-rows">' + check.logins.map(function (row) { return loginHtml(esc, row); }).join('') + '</ul>' : '<p class="fg-line">Nobody has a sign-in yet.</p>') +
        part('Cards and bills', (check.bills.length ? '<ul class="fg-rows">' + check.bills.map(function (row) { return billHtml(esc, row); }).join('') + '</ul>' : '<p class="fg-line">No bills are coming up.</p>') +
          (check.cards.length ? '<p class="fg-line">Saved on the account: ' + esc(uniq(check.cards.map(function (row) { return row.label; })).join(', ')) + '.</p>' : '') +
          (check.canJoin ? '<p class="fg-line fg-same">Prices, bill dates, credits, and the card each bill uses stay the same.</p>' : ''));
      if (check.stops.length) body += '<div class="fg-stop" role="alert"><h3>Not yet</h3><ul>' + check.stops.map(function (row) { return '<li>' + esc(row.words) + '</li>'; }).join('') + '</ul></div>';
      if (check.canJoin && group.level === 'question') body += '<button type="button" class="fg-tick" role="checkbox" aria-checked="' + state.asked + '" data-act="fg-asked"><i aria-hidden="true"></i>I asked the parents. They are one family.</button>';
    }
    if (state.error) body += '<p class="info-error" role="alert">' + esc(state.error) + '</p>';
    return '<div class="fg-detail">' + body + '<div class="fg-acts">' +
      '<button type="button" class="big primary" data-act="fg-join"' + (check && check.canJoin && !busy && (group.level !== 'question' || state.asked) ? '' : ' disabled') + '>' + (state.busy === 'join' ? 'Grouping' : 'Group this family') + '</button>' +
      '<button type="button" class="big" data-act="fg-no"' + (busy ? ' disabled' : '') + '>Not a family</button></div>' +
      '<p class="fg-foot">You can undo this for 30 days, as long as the cards, parents, and bills on the account did not change since.</p></div>';
  }

  // ---- All the Sure ones ---------------------------------------------------------------------------

  /** This list is only for families where every sign-in stays as it is. */
  function same(check) { return check.logins.every(function (row) { return !row.gains.length && !(row.reads || []).length; }); }
  function ready(row) { return !!(row.check && row.check.canJoin && same(row.check)); }

  function reviewHtml(ctx) {
    var esc = ctx.esc;
    var review = state.review;
    var picked = review.rows.filter(function (row) { return row.tick && ready(row) && !row.done && !row.error; });
    var waiting = review.rows.some(function (row) { return !row.check && !row.error; });
    return '<div class="fg-review"><button type="button" class="textbtn fg-back" data-act="fg-review-close"' + (review.going ? ' disabled' : '') + '>Back to the list</button>' +
      '<h2>Review the Sure ones</h2><p class="fg-hint">Read each line. Take the tick off if you do not agree. No price, bill date, or card changes, and nobody’s sign-in shows more than it does now.</p>' +
      review.rows.map(function (row) {
        var ok = ready(row);
        var words = row.done ? 'Grouped.' : row.error ? row.error : !row.check ? 'Checking.' : ok ? row.group.reasons[0] : row.check.canJoin ? 'A sign-in would show more than it does now. Open this family from the list.' : row.check.stops[0].words;
        var ticked = !!(row.done || (ok && row.tick && !row.error));
        return '<button type="button" class="fg-tick fg-each" role="checkbox" aria-checked="' + ticked + '" data-act="fg-review-tick" data-id="' + esc(row.group.key) + '"' + (ok && !row.done && !row.error && !review.going ? '' : ' disabled') + '><i aria-hidden="true"></i>' +
          '<span><strong>' + esc(title(row.group)) + '</strong><span>' + esc(uniq(row.group.families.map(function (home) { return and(home.parents); })).join(', ') + ' · ' + uniq(row.group.families.map(where)).join(', ')) + '</span>' +
          '<span class="' + (row.done ? 'fg-done' : ok && !row.error ? '' : row.check || row.error ? 'fg-left' : '') + '">' + esc(words) + '</span></span></button>';
      }).join('') +
      '<div class="fg-acts"><button type="button" class="big primary" data-act="fg-review-go"' + (picked.length && !waiting && !review.going ? '' : ' disabled') + '>' + (review.going ? 'Grouping' : waiting ? 'Checking' : !picked.length ? 'Nothing to group' : picked.length === 1 ? 'Group 1 family' : 'Group ' + picked.length + ' families') + '</button></div></div>';
  }

  /** One after the other, so that a page with many families never asks for all of them at once. */
  function checkAll(ctx) {
    var review = state.review;
    var row = review && review.rows.filter(function (one) { return !one.check && !one.error; })[0];
    if (!row) return;
    ctx.api('/v1/desk/family-groups/check', { method: 'POST', body: { familyIds: row.group.familyIds } }).then(function (res) {
      if (state.review !== review) return;
      if (res.ok) row.check = res.body; else row.error = said(res, 'This one could not be checked.');
      ctx.draw();
      checkAll(ctx);
    });
  }
  function joinAll(ctx) {
    var review = state.review;
    var row = review.rows.filter(function (one) { return one.tick && ready(one) && !one.done && !one.error; })[0];
    if (!row) {
      review.going = false;
      var done = review.rows.filter(function (one) { return one.done; }).length;
      ctx.toast('ok', done === 1 ? '1 family grouped.' : done + ' families grouped.');
      ctx.draw(); pull(ctx, true);
      return;
    }
    ctx.api('/v1/desk/family-groups/join', { method: 'POST', body: { familyIds: row.group.familyIds, print: row.check.print, sureOnly: true } }).then(function (res) {
      if (res.ok) row.done = true; else row.error = said(res, 'This one was left alone.');
      ctx.draw();
      joinAll(ctx);
    });
  }

  // ---- Grouped lately, and "Not a family" -------------------------------------------------------------

  function pastHtml(ctx) {
    var esc = ctx.esc;
    var data = state.data;
    var names = function (home) { return and(home.students.map(function (row) { return row.name; })); };
    var joins = data.joins.map(function (row) {
      return '<li><span><strong>' + esc(names(row.family)) + '</strong><span>' + esc(day(row.on) + ' by ' + row.by + '. Undo until ' + day(row.until) + '.') + '</span></span>' +
        (state.undo === row.id ? '<span class="fg-sure"><button type="button" class="big primary" data-act="fg-undo-yes" data-id="' + esc(row.id) + '"' + (state.busy ? ' disabled' : '') + '>Yes, separate them</button><button type="button" class="big" data-act="fg-undo-no">Keep them</button></span>'
          : '<button type="button" class="big" data-act="fg-undo" data-id="' + esc(row.id) + '">Undo</button>') + '</li>';
    }).join('');
    var marks = data.notFamily.map(function (row) {
      return '<li><span><strong>' + esc(row.families.map(names).join(' | ')) + '</strong><span>' + esc(day(row.on) + ' by ' + row.by) + '</span></span><button type="button" class="big" data-act="fg-again" data-id="' + esc(row.id) + '"' + (state.busy ? ' disabled' : '') + '>Suggest again</button></li>';
    }).join('');
    return (joins ? '<section class="fg-past"><h2>Grouped in the last 30 days</h2><ul>' + joins + '</ul></section>' : '') + (marks ? '<section class="fg-past"><h2>Not a family</h2><ul>' + marks + '</ul></section>' : '');
  }

  function page(ctx) {
    var esc = ctx.esc;
    var top = '<div class="page-head"><h1>Families to group</h1></div>';
    if (state.off) return '<section class="fg-page">' + top + '<p class="quiet">This page is switched off, or it is not on your login.</p></section>';
    if (!state.data) return '<section class="fg-page">' + top + (state.error ? '<p class="info-error" role="alert">' + esc(state.error) + '</p><button type="button" class="big fg-all" data-act="fg-retry">Try again</button>' : '<p class="quiet" role="status">Looking for families.</p>') + '</section>';
    if (state.review) return '<section class="fg-page">' + top + reviewHtml(ctx) + '</section>';
    return '<section class="fg-page' + (state.picked ? ' fg-picked' : '') + '">' + top +
      '<p class="lede">These people look like one family but have separate accounts. Nothing is grouped until you press the button.</p>' +
      (state.error && !state.picked ? '<p class="info-error" role="alert">' + esc(state.error) + '</p>' : '') +
      '<div class="fg-tabs" role="group" aria-label="How sure">' + LEVELS.map(function (row) {
        return '<button type="button" class="chip' + (state.tab === row[0] ? ' on' : '') + '" aria-pressed="' + (state.tab === row[0]) + '" data-act="fg-tab" data-id="' + row[0] + '">' + row[1] + ' ' + groups(ctx, row[0]).length + '</button>';
      }).join('') + '</div><div class="fg-two">' + listHtml(ctx) + detailHtml(ctx) + '</div>' + pastHtml(ctx) + '</section>';
  }

  // ---- Clicks ----------------------------------------------------------------------------------------

  /** Another screen starts at its top. */
  function open(ctx) { ctx.render(); if (root.scrollTo) root.scrollTo(0, 0); }

  /** ctx: { esc, live, api, render, draw, toast, open, school }. draw keeps the scroll place. Returns true when it handled the click. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('fg-') !== 0) return false;
    var id = el.getAttribute('data-id') || '';
    var group = find(state.picked);
    function send(name, body, good) {
      if (state.busy) return;
      state.busy = name; state.error = '';
      ctx.draw();
      ctx.api('/v1/desk/family-groups/' + name, { method: 'POST', body: body }).then(function (res) {
        state.busy = ''; state.undo = '';
        if (res.ok) { state.picked = ''; state.check = null; ctx.toast('ok', good); } else state.error = said(res, 'That did not work.');
        ctx.draw();
        pull(ctx, true);
      });
    }
    if (act === 'fg-retry') { state.error = ''; ctx.render(); pull(ctx, true); }
    if (act === 'fg-tab') { state.tab = id; state.picked = ''; state.check = null; state.error = ''; state.shown = MORE; ctx.draw(); }
    if (act === 'fg-more') { state.shown += MORE; ctx.draw(); }
    if (act === 'fg-open') ctx.open(id);
    if (act === 'fg-back') { state.picked = ''; state.check = null; state.error = ''; open(ctx); }
    if (act === 'fg-pick') {
      state.picked = id; state.check = null; state.checkError = ''; state.error = ''; state.asked = false;
      open(ctx);
      ctx.api('/v1/desk/family-groups/check', { method: 'POST', body: { familyIds: find(id).familyIds } }).then(function (res) {
        if (state.picked !== id) return;
        if (res.ok) state.check = res.body; else state.checkError = said(res, 'This family could not be checked.');
        ctx.draw();
      });
    }
    if (act === 'fg-asked') { state.asked = !state.asked; ctx.draw(); }
    if (act === 'fg-join' && group && state.check) send('join', { familyIds: group.familyIds, print: state.check.print, asked: state.asked }, 'Grouped. They share one account now.');
    if (act === 'fg-no' && group) send('not-family', { familyIds: group.familyIds }, 'Saved. We will not suggest them again.');
    if (act === 'fg-again') send('look-again', { markId: id }, 'They can be suggested again.');
    if (act === 'fg-undo') { state.undo = id; state.error = ''; ctx.draw(); }
    if (act === 'fg-undo-no') { state.undo = ''; ctx.draw(); }
    if (act === 'fg-undo-yes') send('undo', { joinId: id }, 'Undone. They have separate accounts again.');
    if (act === 'fg-review') {
      state.review = { going: false, rows: groups(ctx, 'sure').map(function (one) { return { group: one, tick: true, check: null, error: '', done: false }; }) };
      open(ctx); checkAll(ctx);
    }
    if (act === 'fg-review-close') { state.review = null; state.picked = ''; open(ctx); pull(ctx, true); }
    if (act === 'fg-review-tick') { state.review.rows.forEach(function (row) { if (row.group.key === id) row.tick = !row.tick; }); ctx.draw(); }
    if (act === 'fg-review-go' && state.review && !state.review.going) { state.review.going = true; ctx.draw(); joinAll(ctx); }
    return true;
  }

  root.CrmFamilyGroups = { state: function () { return state; }, reset: function () { state = fresh(); }, on: on, pull: pull, page: page, handle: handle };
})(typeof window !== 'undefined' ? window : globalThis);
