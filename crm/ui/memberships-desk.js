/* The Memberships page on the live CRM: what each school sells, the old prices members still pay,
 * and the one place to change a price. Every number comes from the server, and a change counts only
 * after the server answers with it. The boxes are the same ones Settings uses. */
(function (root) {
  'use strict';

  var PROGRAMS = [['taekwondo', 'Taekwondo'], ['mini_tigers', 'Mini Tigers'], ['tigers', 'Tigers'], ['leadership', 'ADP'], ['goninja', 'Go Ninja']];
  var BILLS = [['every_4_weeks', 'Every 4 weeks'], ['monthly', 'Every month'], ['every_6_months', 'Every 6 months, paid up front']];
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

  function state(ui) {
    if (!ui.membershipsDesk) ui.membershipsDesk = { schools: {}, form: null, busy: false, web: '', problem: '' };
    return ui.membershipsDesk;
  }
  function school(ctx) {
    var st = state(ctx.ui);
    var id = ctx.scope;
    if (!id || id === 'all') return null;
    if (!st.schools[id]) st.schools[id] = { id: id, status: '', error: '', body: null, intro: { draft: {}, problem: '' } };
    return st.schools[id];
  }
  function planOf(sc, id) { return sc.body.plans.filter(function (row) { return row.id === id; })[0]; }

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

  function wayHtml(ctx, sc, plan) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var busy = st.web === plan.id;
    return '<li class="mem-way"><strong class="mem-price">' + money(plan.priceCents) + '</strong><span>' + esc(plan.pays) + '</span>' +
      '<span class="mem-meta">' + people(plan.members) + ' · ' + (plan.publicSale ? 'On the website' : 'Not on the website') + '</span>' +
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

  /* ---- add, change, put up for sale, stop selling ---- */

  function formHtml(ctx, sc) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var form = st.form;
    var plan = form.id ? planOf(sc, form.id) : null;
    var selling = sc.body.plans.filter(function (row) { return row.offered && row.active; });
    var title = !plan ? 'New membership' : plan.offered ? 'Change ' + esc(plan.name) : 'Put ' + esc(plan.name) + ' up for sale';
    var pick = function (key, label, options) {
      return '<div class="set-row"><label for="set-plan-' + key + '">' + label + '</label><select id="set-plan-' + key + '" data-act="mem-field" data-key="' + key + '">' + options.map(function (row) {
        return '<option value="' + row[0] + '"' + (form.draft[key] === row[0] ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
      }).join('') + '</select></div>';
    };
    var notes = [];
    if (plan && plan.offered) notes.push('A new name or price is for people who join from now on.' + (plan.members ? ' The ' + people(plan.members) + ' on it now keep what they have.' : ''));
    if (plan && !plan.offered) notes.push(plan.members ? 'The ' + people(plan.members) + ' on this price now keep it, whatever you set here.' : 'This is the price new people will get.');
    if ((!plan || !plan.offered) && !selling.length) notes.push('Once this is for sale, the enrollment form at this school lists only what is for sale.');
    var stopping = form.stop && plan;
    var last = stopping && selling.length === 1;
    return '<div class="card set-card"><h3>' + title + '</h3>' +
      (plan ? '<p class="set-help">Bills ' + esc(plan.pays) + '</p>' : pick('program', 'Program', PROGRAMS) + pick('interval', 'Bills', BILLS)) +
      FIELDS.map(function (field) { return kit().fieldHtml(ctx, field, plan || {}, form.draft, { form: 'plan', act: 'mem-field' }); }).join('') +
      notes.map(function (text) { return '<p class="set-help">' + text + '</p>'; }).join('') +
      (stopping ? '<p class="set-note">Nobody new can be enrolled in this after you stop selling it. ' + (plan.members ? 'The ' + people(plan.members) + ' on it keep it and keep paying.' : 'Nobody is on it.') + ' You can put it back up for sale later, further down this page.' +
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
    var given = intro.months || [];
    return '<div class="card set-card mem-intro"><h3>Same-day intro credit</h3><p class="set-help">New Taekwondo students who enroll the same day as their intro class get this much off their first payment. Fitboxing does not get it. A change is for new enrollments only.</p>' +
      (sc.body.can.change ? INTRO_FIELDS.map(function (field) { return kit().fieldHtml(ctx, field, intro, sc.intro.draft, { form: 'intro', act: 'mem-intro-field' }); }).join('') +
        '<p class="set-problem" role="alert">' + ctx.esc(sc.intro.problem) + '</p><div class="set-bar"><button type="button" class="big primary" data-act="mem-intro-save"' + (waiting(ctx, sc) ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : 'Save') + '</button></div>'
        : '<p>' + (intro.on ? 'On. ' + money(intro.amountCents) + ' off.' : 'Off.') + '</p>') +
      (given.length ? '<h4>Given in the last 12 months</h4><table class="mem-given"><thead><tr><th scope="col">Month</th><th scope="col">Students</th><th scope="col">Amount</th></tr></thead><tbody>' + given.map(function (row) {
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
    if (act === 'mem-field' || act === 'mem-intro-field') return true;
    var st = state(ctx.ui);
    var sc = school(ctx);
    var id = el.getAttribute('data-id') || '';
    if (act === 'mem-school') { ctx.pickSchool(id); return true; }
    if (!sc) return true;
    if (act === 'mem-retry') { load(ctx, sc); ctx.render(); return true; }
    if (!sc.body || st.busy || st.web || (sc.status === 'loading' && /^mem-(edit|web)$/.test(act))) return true;
    if (act === 'mem-intro-save') saveIntro(ctx, sc);
    else if (act === 'mem-edit') {
      st.problem = '';
      st.form = { school: sc.id, id: id, stop: false, problem: '', draft: id ? {} : { program: sc.id.indexOf('goninja') === 0 ? 'goninja' : 'taekwondo', interval: 'every_4_weeks', name: '', priceCents: '', publicSale: false } };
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
    }
    return true;
  }

  /** Typing keeps the cursor: nothing is drawn again. */
  function change(el, ctx) {
    var act = el.getAttribute && el.getAttribute('data-act');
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
    return wrap(
      (sc.status === 'error' ? '<p class="set-problem" role="alert">' + esc(sc.error) + ' This list may be out of date. <button type="button" class="big" data-act="mem-retry">Try again</button></p>' : '') +
      '<div class="set-head"><h2>For sale · ' + esc(ctx.school(sc.id)) + '</h2>' + (can ? '<button type="button" class="big" data-act="mem-edit">Add a membership</button>' : '') + '</div>' +
      '<p class="set-help mem-lede">A new price is for people who join from now on. Members keep the price they have.' + (can ? '' : ' Prices are changed by a login with Settings and Revenue access.') + '</p>' +
      '<p class="set-problem" role="alert">' + esc(st.problem) + '</p>' +
      forSaleHtml(ctx, sc, selling) +
      introHtml(ctx, sc) +
      oldHtml(ctx, sc, used, 'Old prices still in use (' + used.length + (used.length === 1 ? ' price, ' : ' prices, ') + people(onOld) + ')') +
      oldHtml(ctx, sc, unused, 'Old prices nobody is on (' + unused.length + ')') +
      oldHtml(ctx, sc, stopped, 'Stopped (' + stopped.length + ')') +
      (can ? '<p class="set-help">Hold and cancellation rules are in <a href="#settings-membership">Settings, Memberships</a>.</p>' : ''), enroll);
  }

  /** Coming in from the menu or a link reads the list again. */
  function open(ui) {
    var st = state(ui);
    if (!st.busy) st.form = null;
    st.problem = '';
    Object.keys(st.schools).forEach(function (key) { st.schools[key].status = ''; st.schools[key].intro = { draft: {}, problem: '' }; });
  }

  root.CrmMembershipsDesk = { page: page, handle: handle, change: change, open: open };
})(typeof window !== 'undefined' ? window : globalThis);
