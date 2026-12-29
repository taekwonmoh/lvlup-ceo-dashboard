/*
 * Pro Shop discounts and free items: the card on Inventory where owners and discount managers set
 * them up, and the report card on Sales.
 *
 * The server decides everything (crm/src/shop-discount-routes.ts and shop-discount-report.ts): who
 * may see a card, what a discount takes off, and every number in the report. This page sends what
 * was picked and typed, never a price for a sale, and only says something was saved when the server
 * said so.
 *
 * While the switch shop_discounts is off the server answers { on: false }. Both cards are then an
 * empty string, nothing is drawn again, and nothing else is asked until the next sign-in.
 *
 * pos-desk.js calls card(ctx) on Inventory and report(ctx) on Sales. Every tap starts with pos-da-
 * and every box id starts with pos-da-.
 */
(function (root) {
  var SCHOOL_IDS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var KINDS = [['percent', 'Percent off'], ['amount', 'Dollars off'], ['comp', 'Free']];
  // Keep these two lists and words() the same as ruleWords in crm/src/shop-discounts.ts. A test compares them.
  var ROLE_WORDS = [['front_desk', 'Front desk'], ['coach', 'Instructors'], ['school_lead', 'School leads']];
  var GROUP_WORDS = { standard: 'Standard', adp: 'ADP', legacy: 'Legacy', tigers: 'Tiger Leaders', competition: 'Competition Team', fitboxing: 'Fitboxing', other: 'Other', fee: 'Fee' };
  var ORDER_WORDS = { needs_ordering: 'Needs ordering', ordered: 'Ordered', received: 'Received', ready_for_pickup: 'Ready for pickup', picked_up: 'Picked up', canceled: 'Canceled' };
  var SOURCE_WORDS = { desk: 'Sold at the register', adp_application: 'Automatic ADP order', staff_adp: 'ADP order added by staff', app: 'Ordered in the app' };
  var GROUP_BY = [['rule', 'Discount'], ['staff', 'Staff member'], ['school', 'School'], ['month', 'Month']];
  var REDRAW = ['pos-da-item-q', 'pos-da-member-q', 'pos-da-mark-q', 'pos-da-rep-q'];

  /** The answer of GET /v1/pro-shop/discounts: { key, at, state: 'loading' | 'ready' | 'off' | 'error', body }. */
  var list = null;
  var cardOpen = false;
  /** The discount being added or changed. See blank(). */
  var form = null;
  var busyRule = '';
  /** Students marked on one discount: { ruleId, state, rows, message, busy, q, pick, note, owed }. */
  var marks = null;
  /** The list of discount managers: { busy, message, ask }. */
  var admins = { busy: false, message: '', ask: '' };
  /** The list of who may give by hand and take back: { busy, message, ask }. */
  var givers = { busy: false, message: '', ask: '' };
  /** Where the cursor goes after the next draw of one of the two lists: the button { act, email }. */
  var wantFocus = null;
  var reportOpen = false;
  var filters = cleanFilters();
  /** The answer of the report: { key, at, state, busy, body, message }. */
  var rep = null;
  /** One sale of the report, opened: { saleKey, state, body, message }. */
  var opened = null;
  var lookupQ = '';
  var csvBusy = false;
  /** Names seen in a search, by id, so a tap only has to carry the id. */
  var names = {};
  /** Discounts and staff seen in any answer, for the two filters. */
  var known = { rules: {}, staff: {} };

  function cleanFilters() { return { from: '', to: '', ruleId: '', staff: '', freeOnly: false, groupBy: 'rule', memberId: '', memberName: '' }; }

  function said(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  /** Nothing came back, or the server fell over. What happened is not known. */
  function silent(res) { return !res || res.offline || !res.status || res.status >= 500; }
  function box(id) { return typeof document !== 'undefined' && document && document.getElementById ? document.getElementById(id) : null; }
  /** What is typed on the page now. The page is drawn again while people type. */
  function typed(id, saved) { var node = box(id); return node ? String(node.value == null ? '' : node.value) : saved; }
  function ticked(id, saved) { var node = box(id); return node ? !!node.checked : saved; }
  /** The person in the sign-in token. A renewed token is still the same person, so nothing typed is lost to it. */
  function person(ctx) {
    var raw = ctx && typeof ctx.token === 'function' ? String(ctx.token() || '') : '';
    var part = raw.split('.')[1];
    if (!part || typeof root.atob !== 'function') return raw;
    try {
      var claims = JSON.parse(root.atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      return String((claims && (claims.email || claims.sub)) || raw);
    } catch (err) { return raw; }
  }
  function scope(ctx) {
    var id = ctx && ctx.schoolId ? ctx.schoolId() : '';
    return id && id !== 'all' ? String(id) : '';
  }
  function money(ctx, cents) { return ctx.money ? ctx.money(Number(cents || 0)) : '$' + (Number(cents || 0) / 100).toFixed(2); }
  function dollars(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
  function brandOf(id) { return String(id).indexOf('goninja') === 0 ? 'goninja' : 'lvlup'; }
  function schoolName(ctx, id) {
    var rows = (list && list.body && list.body.schools) || [];
    var row = rows.filter(function (one) { return one.id === id; })[0];
    if (row) return row.name;
    var there = ctx && ctx.school ? ctx.school(id) : null;
    return (there && there.name) || id;
  }
  function fullName(person) { return ((person.first || '') + ' ' + (person.last || '')).trim(); }
  function plural(count, one, many) { return count + ' ' + (count === 1 ? one : many); }
  function longDay(day) {
    var date = new Date(String(day) + 'T12:00:00Z');
    return isNaN(date.getTime()) ? String(day) : new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(date);
  }
  function shortDay(day) {
    var date = new Date(String(day) + 'T12:00:00Z');
    return isNaN(date.getTime()) ? String(day || '') : new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(date);
  }
  /** A moment, as the schools' clocks show it. */
  function when(iso) {
    var date = new Date(String(iso || ''));
    return isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
  }
  function monthWords(key) {
    var date = new Date(String(key) + '-15T12:00:00Z');
    return isNaN(date.getTime()) ? String(key) : new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(date);
  }

  /** "45" or "45.50" in cents, or null when it is not an amount. */
  function cents(text) {
    var m = /^\$?\s*(\d{1,6})(?:\.(\d{1,2}))?$/.exec(String(text == null ? '' : text).replace(/,/g, '').trim());
    return m ? Number(m[1]) * 100 + Number(((m[2] || '') + '00').slice(0, 2)) : null;
  }
  function dollarsText(value) { return value == null ? '' : (Number(value) / 100).toFixed(2).replace(/\.00$/, ''); }
  /** A whole number as a number. Anything else goes as typed, and the server says what is wrong with it. */
  function wholeOrText(text) {
    var value = String(text == null ? '' : text).trim();
    return value === '' ? null : /^\d{1,6}$/.test(value) ? Number(value) : value;
  }

  /* ---- the list of discounts ---- */

  function askSchools(ctx) {
    var one = scope(ctx);
    if (one) return [one];
    var mine = ctx.schools ? ctx.schools() : null;
    return mine && mine.length ? mine.slice() : SCHOOL_IDS.slice();
  }

  /**
   * Asked once per person signed in. The same answer serves both cards. Who the login is and the list of every
   * discount do not depend on the school, so another school picked at the top asks nothing again.
   */
  function load(ctx, again) {
    if (!ctx || !ctx.live || !ctx.api) return null;
    var key = person(ctx);
    // Another person, or nobody: nothing the last person saw or typed stays.
    if (list && list.key !== key) reset();
    if (!key) return null;
    var same = list && list.key === key;
    // A try that failed is made again after a minute. An answer of "off" stands until the next sign-in.
    if (same && !again && !list.stale && !(list.state === 'error' && Date.now() - list.at > 60000)) return list;
    var mine = { key: key, at: Date.now(), state: same && list.body ? 'ready' : 'loading', body: same ? list.body : null, message: '' };
    list = mine;
    var schools = askSchools(ctx);
    (function ask(index) {
      ctx.api('/v1/pro-shop/discounts?locationId=' + encodeURIComponent(schools[index])).then(function (res) {
        if (list !== mine) return;
        // With every school picked at the top, the first one this login has answers.
        if (res && res.status === 403 && index + 1 < schools.length) { ask(index + 1); return; }
        var body = res && res.ok && res.body ? res.body : null;
        if (body && body.on === true) {
          mine.state = 'ready';
          mine.body = body;
          learn(body);
          if (ctx.render) ctx.render();
          return;
        }
        if ((body && body.on === false) || (res && (res.status === 403 || res.status === 404))) {
          // Off, or a server from before discounts. The page stays as it was, so it is not drawn again.
          var shown = !!mine.body;
          mine.state = 'off';
          mine.body = null;
          if (shown && ctx.render) ctx.render();
          return;
        }
        mine.state = mine.body ? 'ready' : 'error';
        mine.message = said(res, 'The discounts did not load.');
      });
    })(0);
    return mine;
  }

  function learn(body) {
    (body.allRules || body.rules || []).forEach(function (rule) { if (rule && rule.id) known.rules[rule.id] = rule.name; });
  }
  function ready() { return !!(list && list.state === 'ready' && list.body); }
  function mayManage() { return ready() && list.body.mayManage === true && Array.isArray(list.body.allRules); }
  function mayReport() { return ready() && ['owner', 'manager', 'school_lead'].indexOf(list.body.role) >= 0; }
  /** This login is on the list of who may give by hand and take back. Only then may it say a student is still owed. */
  function mayHand() { return ready() && list.body.mayHand === true; }
  function ruleOf(id) { return (list.body.allRules || []).filter(function (rule) { return rule.id === id; })[0] || null; }
  function itemOf(id) { return (list.body.items || []).filter(function (item) { return item.id === id; })[0] || null; }
  function styleName(code) {
    var row = (list.body.customStyles || []).filter(function (style) { return style.code === code; })[0];
    return row ? row.name : '';
  }

  /* ---- a discount in words ---- */

  function joined(words) { return words.length <= 1 ? words.join('') : words.slice(0, -1).join(', ') + ' and ' + words[words.length - 1]; }
  function times(count) { return count === 1 ? 'Once' : count === 2 ? 'Twice' : count + ' times'; }

  /** The same sentences as ruleWords on the server, so the line under the form reads like the saved one. */
  function sentences(rule) {
    var out = [];
    if (rule.kind === 'comp') out.push(rule.capStyleName ? 'Free up to the price of a standard ' + rule.capStyleName + ' uniform.' : rule.capCents ? 'Free up to ' + dollars(rule.capCents) + ' a piece.' : 'Free.');
    else if (rule.kind === 'percent') out.push(rule.percent + ' percent off' + (rule.capCents ? ', at most ' + dollars(rule.capCents) + ' a piece' : '') + '.');
    else out.push(dollars(rule.amountCents || 0) + ' off ' + (rule.amountPer === 'sale' ? 'the sale' : 'each piece') + '.');
    if (rule.appliesTo === 'all') out.push('Every item but gift cards.');
    else out.push(rule.covers.length ? 'Only ' + joined(rule.covers) + '.' : 'Covers nothing now.');
    if (rule.audience === 'members') out.push('Only for members.');
    if (rule.audience === 'tiers') out.push('Only students on ' + joined(rule.planGroups.map(function (group) { return GROUP_WORDS[group] || group; })) + '.');
    if (rule.audience === 'one_member') out.push('Only for ' + (rule.memberName || 'one student') + '.');
    if (rule.perMemberLimit) out.push(times(rule.perMemberLimit) + ' per student.');
    if (rule.totalLimit) out.push(times(rule.totalLimit) + ' in all.');
    if (rule.piecesPerUse && (rule.piecesPerUse > 1 || !rule.perMemberLimit)) out.push(rule.piecesPerUse + ' ' + (rule.piecesPerUse === 1 ? 'piece' : 'pieces') + ' each time.');
    if (rule.startsOn && rule.endsOn) out.push('From ' + longDay(rule.startsOn) + ' to ' + longDay(rule.endsOn) + '.');
    else if (rule.startsOn) out.push('Starts ' + longDay(rule.startsOn) + '.');
    else if (rule.endsOn) out.push('Ends ' + longDay(rule.endsOn) + '.');
    var roles = ROLE_WORDS.filter(function (role) { return rule.applyRoles.indexOf(role[0]) >= 0; }).map(function (role, index) { return index ? role[1].toLowerCase() : role[1]; });
    out.push(roles.length ? joined(roles) + ' may use it.' : 'Only owners and discount managers may use it.');
    if (rule.reasonRequired) out.push('A reason is needed.');
    return out;
  }
  function words(rule) { return sentences(rule).join(' '); }

  /**
   * Which side and which schools a discount is for, as one sentence. It is not part of the rule's own
   * words, which the server writes. Without it a discount for one school reads like one for all.
   */
  function whereWords(ctx, brand, locationIds) {
    var ids = (locationIds || []).filter(function (id) { return brand === 'both' || brandOf(id) === brand; });
    if (ids.length) return 'Only ' + joined(ids.map(function (id) { return schoolName(ctx, id); })) + '.';
    return brand === 'goninja' ? 'All Go Ninja schools.' : brand === 'both' ? 'Every school, LVLUP and Go Ninja.' : 'All LVLUP schools.';
  }

  /** What one line of "covers" is called. The server names the saved ones the same way. */
  function targetName(target) {
    if (target.name) return target.name;
    if (target.target === 'category') return 'the category ' + target.category;
    if (target.target === 'group') return 'the product ' + target.productGroup;
    if (target.target === 'custom') {
      var style = target.customStyle ? styleName(target.customStyle) : '';
      return target.customProduct === 'belt' ? 'a custom belt' : style ? 'a custom ' + style + ' uniform' : 'a custom uniform';
    }
    var item = itemOf(target.itemId);
    var name = item ? item.name : 'an item that is gone';
    return target.target === 'variant' ? name + ' in ' + target.variant : name;
  }

  /** A line of a list starts with a capital. The sentence under the form keeps the small letter. */
  function capital(text) { var value = String(text || ''); return value.charAt(0).toUpperCase() + value.slice(1); }

  function count(text) { return /^\d{1,6}$/.test(String(text).trim()) ? Number(String(text).trim()) : null; }

  function formWords() {
    var free = form.kind === 'comp';
    var out = sentences({
      kind: form.kind, percent: count(form.percent) || 0, amountCents: cents(form.amount) || 0, amountPer: form.amountPer,
      capCents: form.kind === 'amount' ? null : cents(form.cap), capStyleName: free && form.capStyle ? styleName(form.capStyle) || form.capStyle : null,
      appliesTo: free ? 'chosen' : form.appliesTo, covers: form.targets.map(targetName),
      audience: form.audience, planGroups: form.planGroups, memberName: form.memberName || null,
      perMemberLimit: count(form.per), totalLimit: count(form.total), piecesPerUse: count(form.pieces),
      startsOn: form.startsOn || null, endsOn: form.endsOn || null, applyRoles: form.applyRoles, reasonRequired: form.reasonRequired,
    });
    // A number that is not typed yet is said, and never shown as zero.
    if (form.kind === 'percent' && !count(form.percent)) out[0] = 'No percent is typed yet.';
    if (form.kind === 'amount' && !cents(form.amount)) out[0] = 'No dollar amount is typed yet.';
    return out.join(' ');
  }

  /** A free item that nothing limits is worth a second look before it is saved. */
  function formWarning() {
    return form.kind === 'comp' && !count(form.per) && !count(form.total) ? 'This free item has no limit. Staff could give it any number of times.' : '';
  }

  /** The lines under the form follow the typing without the page being drawn again. */
  function showWords() {
    if (!form) return;
    var line = box('pos-da-words');
    if (line) line.textContent = formWords();
    var where = box('pos-da-where');
    if (where) where.textContent = whereWords(null, form.brand, form.locationIds);
    var warn = box('pos-da-warn');
    if (warn) { warn.textContent = formWarning(); warn.hidden = !formWarning(); }
  }

  /* ---- the form ---- */

  function blank() {
    return {
      id: '', systemKey: null, name: '', code: '', kind: 'percent', percent: '', amount: '', amountPer: 'piece', cap: '', capStyle: '',
      appliesTo: 'all', brand: 'lvlup', locationIds: [], audience: 'anyone', planGroups: [], memberId: '', memberName: '',
      per: '', total: '', pieces: '', startsOn: '', endsOn: '',
      // Nobody at the desk until the person setting it up says so.
      applyRoles: [], reasonRequired: false, emailFamily: false, active: true, targets: [],
      itemQ: '', memberQ: '', busy: false, message: '',
    };
  }

  function fromRule(rule) {
    var text = function (value) { return value == null ? '' : String(value); };
    return Object.assign(blank(), {
      id: rule.id, systemKey: rule.systemKey || null, name: rule.name, code: rule.code || '', kind: rule.kind,
      percent: text(rule.percent), amount: dollarsText(rule.amountCents), amountPer: rule.amountPer || 'piece', cap: dollarsText(rule.capCents), capStyle: rule.capStyle || '',
      appliesTo: rule.appliesTo, brand: rule.brand, locationIds: (rule.locationIds || []).slice(), audience: rule.audience, planGroups: (rule.planGroups || []).slice(),
      memberId: rule.memberId || '', memberName: rule.memberName || '', per: text(rule.perMemberLimit), total: text(rule.totalLimit), pieces: text(rule.piecesPerUse),
      startsOn: rule.startsOn || '', endsOn: rule.endsOn || '', applyRoles: (rule.applyRoles || []).slice(),
      reasonRequired: rule.reasonRequired === true, emailFamily: rule.emailFamily === true, active: rule.active === true,
      targets: (rule.targets || []).map(function (target) {
        return { target: target.target, category: target.category || null, productGroup: target.productGroup || null, itemId: target.itemId || null, variant: target.variant || null,
          customProduct: target.customProduct || null, customStyle: target.customStyle || null, name: target.name || '' };
      }),
    });
  }

  /** What is sent to the server, or the one thing only this page can catch. */
  function bodyOf(f) {
    var amountCents = null;
    var capCents = null;
    if (f.kind === 'amount') {
      amountCents = cents(f.amount);
      if (amountCents == null) return { error: 'Type how many dollars to take off, like 5 or 5.50. Nothing was saved.' };
    } else if (String(f.cap).trim()) {
      // A limit that cannot be read must never be saved as no limit.
      capCents = cents(f.cap);
      if (capCents == null) return { error: 'Type the most to take off one piece in dollars, like 45 or 45.50. Nothing was saved.' };
    }
    var free = f.kind === 'comp';
    var chosen = free || f.appliesTo === 'chosen';
    return { body: {
      id: f.id || undefined, locationId: list.body.locationId, name: String(f.name).trim(), code: String(f.code).trim().toUpperCase(), kind: f.kind,
      percent: f.kind === 'percent' ? wholeOrText(f.percent) : null, amountCents: amountCents, amountPer: f.kind === 'amount' ? f.amountPer : null,
      capCents: capCents, capStyle: f.kind === 'amount' ? null : f.capStyle || null,
      appliesTo: chosen ? 'chosen' : 'all', brand: f.brand,
      locationIds: f.locationIds.filter(function (id) { return f.brand === 'both' || brandOf(id) === f.brand; }),
      audience: f.audience, planGroups: f.audience === 'tiers' ? f.planGroups.slice() : [], memberId: f.audience === 'one_member' ? f.memberId || null : null,
      perMemberLimit: wholeOrText(f.per), totalLimit: wholeOrText(f.total), piecesPerUse: wholeOrText(f.pieces),
      startsOn: f.startsOn || null, endsOn: f.endsOn || null, applyRoles: f.applyRoles.slice(),
      reasonRequired: !!f.reasonRequired, emailFamily: !!f.emailFamily, active: !!f.active,
      targets: !chosen ? [] : f.targets.map(function (target) {
        return { target: target.target, category: target.category, productGroup: target.productGroup, itemId: target.itemId, variant: target.variant, customProduct: target.customProduct, customStyle: target.customStyle };
      }),
    } };
  }

  /** Reads the boxes that are on the page into the form. A box that is not drawn keeps what it had. */
  function take() {
    if (marks) {
      marks.q = typed('pos-da-mark-q', marks.q);
      marks.note = typed('pos-da-mark-note', marks.note);
    }
    lookupQ = typed('pos-da-rep-q', lookupQ);
    if (!form) return;
    ['name', 'code', 'percent', 'amount', 'cap', 'per', 'total', 'pieces'].forEach(function (name) { form[name] = typed('pos-da-' + name, form[name]); });
    form.startsOn = typed('pos-da-from', form.startsOn);
    form.endsOn = typed('pos-da-to', form.endsOn);
    form.capStyle = typed('pos-da-capstyle', form.capStyle);
    form.itemQ = typed('pos-da-item-q', form.itemQ);
    form.memberQ = typed('pos-da-member-q', form.memberQ);
    function radio(name, field, options) {
      options.forEach(function (option) { if (ticked('pos-da-' + name + '-' + option, false)) form[field] = option; });
    }
    radio('kind', 'kind', ['percent', 'amount', 'comp']);
    radio('each', 'amountPer', ['piece', 'sale']);
    radio('covers', 'appliesTo', ['all', 'chosen']);
    radio('brand', 'brand', ['lvlup', 'goninja', 'both']);
    radio('who', 'audience', ['anyone', 'members', 'tiers', 'one_member']);
    function boxes(prefix, codes, held) {
      codes.forEach(function (code) {
        var node = box(prefix + code);
        if (!node) return;
        var at = held.indexOf(code);
        if (node.checked && at < 0) held.push(code);
        if (!node.checked && at >= 0) held.splice(at, 1);
      });
    }
    boxes('pos-da-school-', (list.body.schools || []).map(function (school) { return school.id; }), form.locationIds);
    boxes('pos-da-plan-', (list.body.planGroups || []).map(function (group) { return group.code; }), form.planGroups);
    boxes('pos-da-role-', ROLE_WORDS.map(function (role) { return role[0]; }), form.applyRoles);
    form.reasonRequired = ticked('pos-da-reason', form.reasonRequired);
    form.emailFamily = form.systemKey ? false : ticked('pos-da-email', form.emailFamily);
    form.active = ticked('pos-da-active', form.active);
    // The automatic ADP orders count on these two staying free. The server refuses anything else.
    if (form.systemKey) form.kind = 'comp';
    if (form.kind === 'comp') form.appliesTo = 'chosen';
    form.locationIds = form.locationIds.filter(function (id) { return form.brand === 'both' || brandOf(id) === form.brand; });
  }

  function radios(esc, name, options, picked, locked) {
    return '<div class="sda-opts">' + options.map(function (option) {
      return '<label class="sda-opt"><input type="radio" name="pos-da-' + name + '" id="pos-da-' + name + '-' + option[0] + '"' + (picked === option[0] ? ' checked' : '') + (locked ? ' disabled' : '') + '><span>' + esc(option[1]) + '</span></label>';
    }).join('') + '</div>';
  }
  function tick(esc, id, label, on) {
    return '<label class="sda-opt"><input type="checkbox" id="' + esc(id) + '"' + (on ? ' checked' : '') + '><span>' + esc(label) + '</span></label>';
  }
  function field(esc, name, label, value, attrs, help) {
    return '<label>' + esc(label) + '<input id="pos-da-' + name + '" value="' + esc(value) + '" autocomplete="off"' + (attrs || '') + '>' + (help ? '<small>' + esc(help) + '</small>' : '') + '</label>';
  }

  /** Students by name, the way the register finds them. A tap carries only the id. */
  function finderHtml(ctx, id, query, act, label) {
    var esc = ctx.esc;
    var q = String(query || '').trim().toLowerCase();
    var found = !q ? { rows: [] } : ctx.findPeople ? ctx.findPeople(q) : { rows: (ctx.people ? ctx.people() || [] : []).filter(function (person) {
      return person && person.first && fullName(person).toLowerCase().indexOf(q) >= 0;
    }) };
    var rows = (found.rows || []).slice(0, 6);
    rows.forEach(function (person) { names[person.id] = fullName(person); });
    var note = !q ? '' : found.state === 'error' ? 'The search did not load, so some students may be missing. Type again to retry.'
      : rows.length ? (found.more || (found.rows || []).length > 6 ? 'More students match. Type more of the name.' : '')
      : found.state === 'loading' ? 'Looking…' : 'No student matches.';
    return '<label>' + esc(label) + '<input id="' + id + '" value="' + esc(query) + '" placeholder="Start typing a name" autocomplete="off"></label>' +
      '<div class="sda-find">' + rows.map(function (person) {
        return '<button type="button" class="pos-saved-row" data-act="' + act + '" data-id="' + esc(person.id) + '"><strong>' + esc(fullName(person)) + '</strong>' +
          (person.about || person.school ? '<span class="meta">' + esc(person.about || schoolName(ctx, person.school)) + '</span>' : '') + '</button>';
      }).join('') + (note ? '<p class="meta" role="status">' + esc(note) + '</p>' : '') + '</div>';
  }

  function coversHtml(ctx) {
    var esc = ctx.esc;
    var free = form.kind === 'comp';
    var body = list.body;
    var q = form.itemQ.trim().toLowerCase();
    var hits = !q ? [] : (body.items || []).filter(function (item) {
      return [item.name, item.category, item.group || ''].concat(item.sizes || []).join(' ').toLowerCase().indexOf(q) >= 0;
    });
    var picked = form.targets.length ? '<ul class="sda-targets">' + form.targets.map(function (target, index) {
      return '<li><span>' + esc(capital(targetName(target))) + '</span><button type="button" class="textbtn" data-act="pos-da-drop-target" data-index="' + index + '">Remove</button></li>';
    }).join('') + '</ul>' : '<p class="meta">Nothing is chosen yet.</p>';
    // What is already chosen says so, and cannot be added a second time.
    var done = function (text) { return '<span class="sda-chosen">' + esc(text) + '</span>'; };
    /** One box to pick from and its button. A choice that is already on the list cannot be picked again. */
    var pickRow = function (label, id, button, rows, all) {
      var open = rows.filter(function (row) { return !row[2]; });
      if (!open.length) return '<div class="sda-add"><span class="meta">' + esc(label) + '</span>' + done(all) + '</div>';
      return '<div class="sda-add"><label>' + esc(label) + '<select id="' + id + '">' + rows.map(function (row) {
        return '<option value="' + esc(row[0]) + '"' + (row[2] ? ' disabled' : '') + '>' + esc(row[1] + (row[2] ? ', chosen' : '')) + '</option>';
      }).join('') + '</select></label><button type="button" class="big" data-act="' + id + '">' + esc(button) + '</button></div>';
    };
    var more = '';
    if (!free && (body.categories || []).length) {
      more += pickRow('A whole category', 'pos-da-add-category', 'Add the category', body.categories.map(function (name) { return [name, name, chosen({ target: 'category', category: name })]; }), 'Every category is chosen');
    }
    if (!free && (body.groups || []).length) {
      more += pickRow('A product group', 'pos-da-add-group', 'Add the group', body.groups.map(function (name) { return [name, name, chosen({ target: 'group', productGroup: name })]; }), 'Every group is chosen');
    }
    var uniform = function (style) { return chosen({ target: 'custom', customProduct: 'uniform', customStyle: style || null }); };
    more += (uniform('') ? '<div class="sda-add"><span class="meta">A custom uniform</span>' + done('Every style is chosen') + '</div>'
      : '<div class="sda-add"><label>A custom uniform<select id="pos-da-add-style">' + [['', 'Any style']].concat((body.customStyles || []).map(function (style) { return [style.code, style.name]; })).map(function (row) {
        return '<option value="' + esc(row[0]) + '"' + (uniform(row[0]) ? ' disabled' : '') + '>' + esc(row[1] + (uniform(row[0]) ? ', chosen' : '')) + '</option>';
      }).join('') + '</select></label><button type="button" class="big" data-act="pos-da-add-uniform">Add the uniform</button></div>') +
      '<div class="sda-add"><span class="meta">A custom belt</span>' +
      (chosen({ target: 'custom', customProduct: 'belt' }) ? done('Chosen') : '<button type="button" class="big" data-act="pos-da-add-belt">Add the custom belt</button>') + '</div>';
    return picked +
      '<label>Find a product<input id="pos-da-item-q" value="' + esc(form.itemQ) + '" placeholder="Start typing a product name" autocomplete="off"></label>' +
      '<div class="sda-find">' + hits.slice(0, 8).map(function (item) {
        var sizes = item.sizes || [];
        var whole = chosen({ target: 'item', itemId: item.id });
        return '<div class="sda-hit"><span><strong>' + esc(item.name) + '</strong><small>' + esc([item.category, sizes.join(', ')].filter(Boolean).join(' · ')) + '</small></span><span class="sda-hit-acts">' +
          (whole ? done(sizes.length > 1 ? 'Every size is chosen' : 'Chosen')
            : '<button type="button" class="big" data-act="pos-da-add-item" data-id="' + esc(item.id) + '">' + (sizes.length > 1 ? 'Every size' : 'Add') + '</button>' +
            (sizes.length > 1 ? sizes.map(function (size) {
              return chosen({ target: 'variant', itemId: item.id, variant: size }) ? done(size + ' is chosen')
                : '<button type="button" class="big" data-act="pos-da-add-item" data-id="' + esc(item.id) + '" data-size="' + esc(size) + '">' + esc(size) + '</button>';
            }).join('') : '')) + '</span></div>';
      }).join('') + (!q ? '' : !hits.length ? '<p class="meta" role="status">No product matches.</p>' : hits.length > 8 ? '<p class="meta" role="status">More products match. Type more of the name.</p>' : '') + '</div>' +
      (free ? '<p class="meta">A free item names its products, its sizes, or a custom uniform. It cannot follow a category.</p>' : '') + more;
  }

  function formHtml(ctx) {
    var esc = ctx.esc;
    take();
    var body = list.body;
    var free = form.kind === 'comp';
    var lock = form.busy ? ' disabled' : '';
    var set = function (title, inner, help) { return '<fieldset class="sda-set"><legend>' + esc(title) + '</legend>' + (help ? '<p class="meta">' + esc(help) + '</p>' : '') + inner + '</fieldset>'; };
    var capStyle = function (label) {
      return '<label>' + esc(label) + '<select id="pos-da-capstyle">' + [['', 'No']].concat((body.customStyles || []).map(function (style) { return [style.code, style.name]; })).map(function (row) {
        return '<option value="' + esc(row[0]) + '"' + (form.capStyle === row[0] ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
      }).join('') + '</select><small>The family pays the difference for a pricier uniform.</small></label>';
    };
    var does = radios(esc, 'kind', KINDS, form.kind, !!form.systemKey) +
      (form.systemKey ? '<p class="meta">The automatic ADP orders use this one. It stays a free item. It never emails the family. The welcome email covers it.</p>' : '');
    if (form.kind === 'percent') {
      does += '<div class="sda-grid">' + field(esc, 'percent', 'Percent off', form.percent, ' inputmode="numeric" maxlength="2"', 'From 1 to 99.') +
        field(esc, 'cap', 'Most to take off one piece, in dollars', form.cap, ' inputmode="decimal" maxlength="9"', 'Leave it empty for no limit.') +
        // Only a discount that already has this limit shows it here.
        (form.capStyle ? capStyle('Or at most the price of a standard uniform') : '') + '</div>';
    } else if (form.kind === 'amount') {
      does += '<div class="sda-grid">' + field(esc, 'amount', 'Dollars off', form.amount, ' inputmode="decimal" maxlength="9"') + '</div>' +
        radios(esc, 'each', [['piece', 'Off each piece'], ['sale', 'Off the sale, one time']], form.amountPer);
    } else {
      does += '<div class="sda-grid">' + field(esc, 'cap', 'Free up to this many dollars a piece', form.cap, ' inputmode="decimal" maxlength="9"', 'Leave it empty when the whole price is free.') +
        capStyle('Or free up to the price of a standard uniform') + '</div>';
    }
    var covers = (free ? '' : radios(esc, 'covers', [['all', 'Every item but gift cards'], ['chosen', 'Only what I choose']], form.appliesTo)) +
      (free || form.appliesTo === 'chosen' ? coversHtml(ctx) : '');
    var schools = (body.schools || []).filter(function (school) { return form.brand === 'both' || school.brand === form.brand; });
    var where = radios(esc, 'brand', [['lvlup', 'LVLUP'], ['goninja', 'Go Ninja'], ['both', 'Both']], form.brand) +
      '<div class="sda-opts">' + schools.map(function (school) { return tick(esc, 'pos-da-school-' + school.id, school.name, form.locationIds.indexOf(school.id) >= 0); }).join('') + '</div>';
    var who = radios(esc, 'who', [['anyone', 'Anyone'], ['members', 'Any member'], ['tiers', 'Members on these memberships'], ['one_member', 'One student']], form.audience) +
      (form.audience === 'tiers' ? '<div class="sda-opts">' + (body.planGroups || []).map(function (group) { return tick(esc, 'pos-da-plan-' + group.code, group.name, form.planGroups.indexOf(group.code) >= 0); }).join('') + '</div>' +
        '<p class="meta">A student with a saved change to one of these counts too.</p>' : '') +
      (form.audience === 'one_member' ? (form.memberId
        ? '<p class="sda-picked"><strong>' + esc(form.memberName || 'One student') + '</strong> <button type="button" class="textbtn" data-act="pos-da-member-clear">Choose another student</button></p>'
        : finderHtml(ctx, 'pos-da-member-q', form.memberQ, 'pos-da-member', 'Student')) : '');
    var limits = '<div class="sda-grid">' +
      field(esc, 'per', 'Times per student', form.per, ' inputmode="numeric" maxlength="2"') +
      field(esc, 'total', 'Times in all', form.total, ' inputmode="numeric" maxlength="6"') +
      field(esc, 'pieces', 'Pieces each time', form.pieces, ' inputmode="numeric" maxlength="2"', 'How many items one use covers. Needed when there is a limit. 1 means one item.') +
      field(esc, 'from', 'First day', form.startsOn, ' type="date"') + field(esc, 'to', 'Last day', form.endsOn, ' type="date"') + '</div>';
    var may = '<div class="sda-opts">' + ROLE_WORDS.map(function (role) { return tick(esc, 'pos-da-role-' + role[0], role[1], form.applyRoles.indexOf(role[0]) >= 0); }).join('') + '</div>' +
      '<p class="meta">Owners and discount managers always can.</p>';
    var warning = formWarning();
    return '<section class="sda-form" aria-label="' + (form.id ? 'Change a discount' : 'Add a discount') + '"><h3>' + (form.id ? 'Change this discount' : 'Add a discount') + '</h3>' +
      '<div class="sda-grid">' + field(esc, 'name', 'Name', form.name, ' maxlength="60"', 'Staff see this name at the register and on the report.') +
      field(esc, 'code', 'Code (optional)', form.code, ' maxlength="24" autocapitalize="characters"', '3 to 24 letters or numbers. Staff can type it at the register.') + '</div>' +
      set('What it does', does) +
      set('What it covers', covers) +
      set('Schools', where, 'Leave every school off for all the schools of that side.') +
      set('Who it is for', who) +
      set('Limits', limits, 'Leave a box empty for no limit.') +
      set('Who may use it at the register', may) +
      '<div class="sda-opts sda-switches">' + tick(esc, 'pos-da-reason', 'Staff must type a reason each time', form.reasonRequired) +
      // The two free ADP items never send an email of their own. The welcome email covers them.
      (body.freeEmailOn && !form.systemKey ? tick(esc, 'pos-da-email', 'Email the family when an item is free', form.emailFamily) : '') +
      tick(esc, 'pos-da-active', 'On. Staff can use it now.', form.active) + '</div>' +
      '<p class="sda-words"><span class="meta">In words</span><span id="pos-da-words">' + esc(formWords()) + '</span></p>' +
      '<p class="sda-words"><span class="meta">Where</span><span id="pos-da-where">' + esc(whereWords(ctx, form.brand, form.locationIds)) + '</span></p>' +
      '<p class="note sda-warn" id="pos-da-warn" role="status"' + (warning ? '' : ' hidden') + '>' + esc(warning) + '</p>' +
      (form.message ? '<p class="note" role="alert">' + esc(form.message) + '</p>' : '') +
      '<div class="event-actions"><button type="button" class="big primary" data-act="pos-da-save"' + lock + '>' + (form.busy ? 'Saving…' : 'Save') + '</button>' +
      '<button type="button" class="big" data-act="pos-da-cancel"' + lock + '>Cancel</button></div></section>';
  }

  /** The list in the answer of a save or a toggle replaces the one on the page. */
  function keepList(ctx, body) {
    if (body && body.on === true && Array.isArray(body.allRules)) {
      list.body = body;
      list.at = Date.now();
      learn(body);
    } else load(ctx, true);
  }

  function save(ctx) {
    if (!form || form.busy) return;
    var mine = form;
    var made = bodyOf(mine);
    if (made.error) { mine.message = made.error; ctx.render(); return; }
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/pro-shop/discounts', { method: 'POST', body: made.body }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.saved === true) {
        keepList(ctx, res.body);
        if (form === mine) form = null;
        ctx.toast('ok', 'Saved.');
      } else if (silent(res)) {
        // A new discount sent twice would be two discounts.
        mine.message = 'The connection dropped, so it may or may not be saved. Look for it in the list below before you save again.';
        load(ctx, true);
      } else mine.message = said(res, 'Not saved. Nothing was changed.');
      ctx.render();
    });
  }

  function toggle(ctx, id) {
    var rule = ruleOf(id);
    if (!rule || busyRule) return;
    var made = bodyOf(Object.assign(fromRule(rule), { active: !rule.active }));
    if (made.error) { ctx.toast('bad', made.error); return; }
    busyRule = id;
    ctx.render();
    ctx.api('/v1/pro-shop/discounts', { method: 'POST', body: made.body }).then(function (res) {
      busyRule = '';
      if (res && res.ok && res.body && res.body.saved === true) {
        keepList(ctx, res.body);
        ctx.toast('ok', rule.active ? rule.name + ' is off. Staff cannot use it now.' : rule.name + ' is on.');
      } else {
        ctx.toast('bad', silent(res) ? 'The connection dropped. Check the list before you try again.' : said(res, 'Not saved. Nothing was changed.'));
        if (silent(res)) load(ctx, true);
      }
      ctx.render();
    });
  }

  function sameTarget(a, b) {
    return ['target', 'category', 'productGroup', 'itemId', 'customProduct', 'customStyle'].every(function (name) { return (a[name] || null) === (b[name] || null); }) &&
      String(a.variant || '').toLowerCase() === String(b.variant || '').toLowerCase();
  }
  function fullTarget(target) {
    return Object.assign({ category: null, productGroup: null, itemId: null, variant: null, customProduct: null, customStyle: null, name: '' }, target);
  }
  /** This very thing is already on the list of what the discount covers. */
  function chosen(target) {
    var full = fullTarget(target);
    return form.targets.some(function (one) { return sameTarget(one, full); });
  }
  function addTarget(target) {
    var full = fullTarget(target);
    // "Every size" takes the place of the single sizes of that item, so nothing is listed twice. The same for "Any style".
    if (full.target === 'item') form.targets = form.targets.filter(function (one) { return !(one.target === 'variant' && one.itemId === full.itemId); });
    if (full.target === 'custom' && full.customProduct === 'uniform' && !full.customStyle) {
      form.targets = form.targets.filter(function (one) { return !(one.target === 'custom' && one.customProduct === 'uniform' && one.customStyle); });
    }
    if (!chosen(full)) form.targets.push(full);
  }

  /* ---- students marked as already given ---- */

  function openMarks(ctx, ruleId) {
    if (marks && marks.ruleId === ruleId) { marks = null; return; }
    var mine = { ruleId: ruleId, state: 'loading', rows: [], message: '', busy: false, q: '', pick: null, note: '', owed: '' };
    marks = mine;
    ctx.api('/v1/pro-shop/discounts/marks?ruleId=' + encodeURIComponent(ruleId)).then(function (res) {
      if (marks !== mine) return;
      var ok = res && res.ok && res.body && Array.isArray(res.body.marks);
      mine.state = ok ? 'ready' : 'error';
      mine.rows = ok ? res.body.marks : [];
      mine.message = ok ? '' : said(res, 'The marked students did not load.');
      ctx.render();
    });
  }

  function sendMark(ctx, memberId, action) {
    if (!marks || marks.busy) return;
    var mine = marks;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api('/v1/pro-shop/discounts/marks', { method: 'POST', body: { ruleId: mine.ruleId, memberId: memberId, action: action, note: action === 'add' ? String(mine.note || '').trim() : '' } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.saved === true && Array.isArray(res.body.marks)) {
        mine.rows = res.body.marks;
        mine.pick = null;
        mine.note = '';
        mine.q = '';
        mine.owed = '';
        var rule = ready() ? ruleOf(mine.ruleId) : null;
        // The count beside the discount is read again from the server.
        if (rule) load(ctx, true);
        ctx.toast('ok', action === 'add' ? 'Marked as given.' : 'The mark is off. The student is still owed.');
      } else {
        mine.message = silent(res) ? 'The connection dropped, so it may or may not be saved. Close this list and open it again to see.' : said(res, 'Not saved. Nothing was changed.');
        // This login is no longer on the list of who may give by hand. The card is read again, so the button goes.
        if (res && res.status === 403) { mine.owed = ''; load(ctx, true); }
      }
      ctx.render();
    });
  }

  function marksHtml(ctx, rule) {
    var esc = ctx.esc;
    var lock = marks.busy ? ' disabled' : '';
    var html = '<div class="sda-marks"><h4>Students marked as already given</h4>' +
      '<p class="meta">A marked student counts as having had ' + esc(rule.name) + '. The register does not offer it to them again. Still owed takes the mark off.' +
      (mayHand() ? '' : ' ' + esc(STILL_OWED_ONLY)) + '</p>';
    var hand = mayHand();
    if (marks.state === 'loading') return html + '<p class="quiet" role="status">Loading the list.</p></div>';
    if (marks.state === 'error') return html + '<p class="note" role="alert">' + esc(marks.message) + '</p></div>';
    html += marks.rows.length ? marks.rows.map(function (row) {
      var facts = [schoolName(ctx, row.locationId), row.note || (row.why === 'earlier' ? 'Given before the CRM kept track.' : 'Marked by hand.'), row.addedBy ? 'Marked by ' + row.addedBy : '', when(row.addedAt)].filter(Boolean).join(' · ');
      return '<div class="sda-mark"><span><strong>' + esc(row.name) + '</strong><small>' + esc(facts) + '</small></span>' +
        (!hand ? '' : marks.owed === row.memberId
          ? '<span class="sda-ask" role="group" aria-label="' + esc('Take the mark off ' + row.name) + '"><span>' + esc(row.name) + ' can get it one more time. Take the mark off?</span>' +
            '<button type="button" class="big primary" data-act="pos-da-mark-owed-yes" data-id="' + esc(row.memberId) + '"' + lock + '>Yes, still owed</button>' +
            '<button type="button" class="big" data-act="pos-da-mark-keep"' + lock + '>Keep the mark</button></span>'
          : '<button type="button" class="big" data-act="pos-da-mark-owed" data-id="' + esc(row.memberId) + '"' + lock + '>Still owed</button>') + '</div>';
    }).join('') : '<p class="meta">No student is marked.</p>';
    html += marks.pick
      ? '<div class="sda-ask"><span>Mark <strong>' + esc(marks.pick.name) + '</strong> as already given?</span>' +
        '<label>Note (optional)<input id="pos-da-mark-note" maxlength="200" autocomplete="off" value="' + esc(marks.note) + '"></label>' +
        '<button type="button" class="big primary" data-act="pos-da-mark-add"' + lock + '>' + (marks.busy ? 'Saving…' : 'Mark as given') + '</button>' +
        '<button type="button" class="big" data-act="pos-da-mark-cancel"' + lock + '>Cancel</button></div>'
      : finderHtml(ctx, 'pos-da-mark-q', marks.q, 'pos-da-mark-pick', 'Mark a student as given');
    return html + (marks.message ? '<p class="note" role="alert">' + esc(marks.message) + '</p>' : '') + '</div>';
  }

  /* ---- the two lists of people: who sets up discounts, and who gives by hand ---- */

  var LISTS = {
    admin: {
      path: '/v1/pro-shop/discounts/admins', rows: 'admins', state: function () { return admins; },
      title: 'Who else may set up discounts', short: 'who may set up discounts',
      words: 'Owners always can. A person on this list can also make and change discounts, mark students as already given, and see the report. A new discount can be a free item, so add only people you trust with that. They sign in with Google with this email.',
      added: ' can now set up discounts.', removed: ' can no longer set up discounts.',
    },
    giver: {
      path: '/v1/pro-shop/discounts/givers', rows: 'givers', state: function () { return givers; },
      title: 'Who may give by hand and take back', short: 'who may give by hand and take back',
      words: 'Only a person on this list can give a discount or a free item with no rule, give a free item again after its limit is used up, say a marked student is still owed, and take a free item back. Nobody else can. That includes owners and discount managers. They sign in with Google with this email.',
      empty: 'Nobody is on the list. Until someone is, nobody can do these things.',
      added: ' can now give by hand and take back.', removed: ' can no longer give by hand or take back.',
    },
  };
  // What a login that is not on the second list reads where Still owed would be.
  var STILL_OWED_ONLY = 'Only a person on the list "Who may give by hand and take back" can say a student is still owed.';

  /** The whole page was drawn again, so the cursor is put back on the list that was being worked on. */
  function giveFocus() {
    var want = wantFocus;
    wantFocus = null;
    if (!want || typeof document === 'undefined' || !document || !document.querySelectorAll) return;
    var el = [].slice.call(document.querySelectorAll('[data-act="' + want.act + '"]')).filter(function (one) {
      return !want.email || one.getAttribute('data-email') === want.email;
    })[0];
    if (!el || !el.focus) return;
    try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); }
  }

  function sendPerson(ctx, kind, email, remove) {
    var which = LISTS[kind];
    var mine = which.state();
    if (mine.busy) return;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    ctx.api(which.path, { method: 'POST', body: remove ? { email: email, remove: true } : { email: email } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.saved === true && Array.isArray(res.body[which.rows])) {
        if (ready()) list.body[which.rows] = res.body[which.rows];
        mine.ask = '';
        var typedBox = box('pos-da-' + kind + '-email');
        if (typedBox && !remove) typedBox.value = '';
        ctx.toast('ok', email + (remove ? which.removed : which.added));
        // What this very login may do may have changed with the list: at the register, and Still owed on this card.
        if (kind === 'giver') {
          if (root.CrmShopDiscountCart && root.CrmShopDiscountCart.changed) root.CrmShopDiscountCart.changed();
          load(ctx, true);
        }
      } else mine.message = silent(res) ? 'The connection dropped, so it may or may not be saved. Refresh the page to see the list.' : said(res, 'Not saved. Nothing was changed.');
      // The row that was tapped is gone or new. The cursor goes to the Add button of the same list.
      // Never to the box: that would bring the keyboard up on an iPad.
      wantFocus = { act: 'pos-da-' + kind + '-add' };
      ctx.render();
      giveFocus();
    });
  }

  function peopleHtml(ctx, kind) {
    var esc = ctx.esc;
    var which = LISTS[kind];
    var mine = which.state();
    var rows = list.body[which.rows];
    if (!Array.isArray(rows)) return '';
    var lock = mine.busy ? ' disabled' : '';
    var id = 'pos-da-' + kind;
    return '<div class="sda-admins"><h3>' + esc(which.title) + '</h3>' +
      '<p class="meta">' + esc(which.words) + '</p>' +
      (rows.length ? rows.map(function (row) {
        return '<div class="sda-mark"><span><strong>' + esc(row.email) + '</strong></span>' +
          (mine.ask === row.email
            ? '<span class="sda-ask" role="group" aria-label="' + esc('Take ' + row.email + ' off the list of ' + which.short) + '"><span>Take ' + esc(row.email) + ' off the list?</span>' +
              '<button type="button" class="big primary" data-act="' + id + '-remove-yes" data-email="' + esc(row.email) + '"' + lock + '>Yes, take them off</button>' +
              '<button type="button" class="big" data-act="' + id + '-keep" data-email="' + esc(row.email) + '"' + lock + '>Keep them</button></span>'
            : '<button type="button" class="big" data-act="' + id + '-remove" data-email="' + esc(row.email) + '" aria-label="' + esc('Remove ' + row.email + ' from ' + which.short) + '"' + lock + '>Remove</button>') + '</div>';
      }).join('') : '<p class="meta">' + esc(which.empty || 'Nobody is on the list.') + '</p>') +
      '<div class="sda-add"><label>Email they sign in with<input id="' + id + '-email" type="email" maxlength="200" autocomplete="off" aria-label="' + esc('Email they sign in with, for ' + which.short) + '" value="' + esc(typed(id + '-email', '')) + '"></label>' +
      '<button type="button" class="big" data-act="' + id + '-add" aria-label="' + esc('Add to the list of ' + which.short) + '"' + lock + '>Add to the list</button></div>' +
      (mine.message ? '<p class="note" role="alert">' + esc(mine.message) + '</p>' : '') + '</div>';
  }

  /** A tap on one of the two lists. True when the request was sent, so the page is not drawn twice. */
  function personTap(ctx, kind, act, attr) {
    var mine = LISTS[kind].state();
    var step = act.slice(('pos-da-' + kind + '-').length);
    if (step === 'add') {
      var email = typed('pos-da-' + kind + '-email', '').trim().toLowerCase();
      if (email) { sendPerson(ctx, kind, email, false); return true; }
      mine.message = 'Type the email the person signs in with. Nothing was saved.';
      wantFocus = { act: 'pos-da-' + kind + '-add' };
    }
    // The question that takes the button's place is read out, and the cursor is on the answer that changes nothing.
    else if (step === 'remove') { mine.ask = String(attr('data-email') || ''); wantFocus = { act: 'pos-da-' + kind + '-keep', email: mine.ask }; }
    else if (step === 'keep') { wantFocus = { act: 'pos-da-' + kind + '-remove', email: mine.ask }; mine.ask = ''; }
    else if (step === 'remove-yes') { sendPerson(ctx, kind, String(attr('data-email') || ''), true); return true; }
    return false;
  }

  /* ---- the card on Inventory ---- */

  function ruleHtml(ctx, rule) {
    var esc = ctx.esc;
    var facts = [rule.usedCount ? 'Used ' + times(rule.usedCount).toLowerCase() + '.' : 'Not used yet.',
      rule.marksCount ? plural(rule.marksCount, 'student', 'students') + ' marked as already given.' : ''].filter(Boolean).join(' ');
    var lock = busyRule || form ? ' disabled' : '';
    var open = marks && marks.ruleId === rule.id;
    return '<div class="sda-rule' + (rule.active ? '' : ' off') + '"><div class="sda-rule-top"><span><strong>' + esc(rule.name) + '</strong> <span class="badge' + (rule.active ? ' ok' : '') + '">' + (rule.active ? 'On' : 'Off') + '</span>' +
      (rule.code ? '<small>Code ' + esc(rule.code) + '</small>' : '') +
      '<small>' + esc(rule.words) + '</small><small>' + esc(whereWords(ctx, rule.brand, rule.locationIds)) + '</small><small>' + esc(facts) + '</small>' +
      (rule.coversNothing ? '<small class="sda-nothing">Covers nothing now. Choose Change and pick what it covers.</small>' : '') + '</span>' +
      '<span class="sda-acts"><button type="button" class="big" data-act="pos-da-edit" data-id="' + esc(rule.id) + '"' + lock + '>Change</button>' +
      '<button type="button" class="big" data-act="pos-da-toggle" data-id="' + esc(rule.id) + '"' + lock + '>' + (busyRule === rule.id ? 'Saving…' : rule.active ? 'Turn off' : 'Turn on') + '</button></span></div>' +
      (rule.perMemberLimit != null ? '<button type="button" class="textbtn" data-act="pos-da-marks" data-id="' + esc(rule.id) + '">' + (open ? 'Close the marked students' : 'Students marked as already given') + '</button>' : '') +
      (open ? marksHtml(ctx, rule) : '') + '</div>';
  }

  /** Inventory. An empty string unless the server says this login may set up discounts. */
  function card(ctx) {
    load(ctx);
    if (!mayManage()) return '';
    var rules = list.body.allRules;
    return '<details class="card sda"' + (cardOpen ? ' open' : '') + '><summary data-act="pos-da-open">Discounts and free items</summary><div class="sda-body">' +
      '<p class="meta">A discount takes money off an item at the register. A free item is given with no charge. Staff put each one on a single item, and every use is kept for the report on Sales.</p>' +
      (form ? formHtml(ctx) : '<button type="button" class="big" data-act="pos-da-new">Add a discount</button>') +
      (rules.length ? rules.map(function (rule) { return ruleHtml(ctx, rule); }).join('') : '<p class="meta">No discount is set up yet.</p>') +
      peopleHtml(ctx, 'admin') + peopleHtml(ctx, 'giver') + '</div></details>';
  }

  /* ---- the report on Sales ---- */

  function reportQuery(ctx, csv) {
    var params = new URLSearchParams();
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (scope(ctx)) params.set('locationId', scope(ctx));
    if (filters.ruleId) params.set('ruleId', filters.ruleId);
    if (filters.staff) params.set('staff', filters.staff);
    if (filters.freeOnly) params.set('freeOnly', '1');
    if (csv) params.set('format', 'csv');
    else {
      params.set('groupBy', filters.groupBy);
      if (filters.memberId) params.set('memberId', filters.memberId);
    }
    return params.toString();
  }

  /** Read once per question. An answer over a minute old is read again and stays on screen meanwhile. */
  function loadReport(ctx) {
    var key = person(ctx) + '|' + reportQuery(ctx, false);
    var same = rep && rep.key === key;
    if (same && Date.now() - rep.at < 60000) return rep;
    var mine = { key: key, at: Date.now(), state: same && rep.body ? 'ready' : 'loading', busy: true, body: same ? rep.body : null, message: '' };
    rep = mine;
    ctx.api('/v1/pro-shop/discounts/report?' + reportQuery(ctx, false)).then(function (res) {
      if (rep !== mine) return;
      var ok = res && res.ok && res.body && res.body.on === true && Array.isArray(res.body.rows);
      mine.busy = false;
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : said(res, 'The report did not load.');
      if (ok) {
        res.body.rows.forEach(function (row) {
          if (row.ruleId) known.rules[row.ruleId] = row.ruleName;
          if (row.actorEmail) known.staff[String(row.actorEmail).toLowerCase()] = true;
        });
        (res.body.groups || []).forEach(function (group) {
          if (res.body.groupBy === 'rule' && group.key !== 'hand') known.rules[group.key] = group.label;
          if (res.body.groupBy === 'staff' && group.key) known.staff[group.key] = true;
        });
      }
      ctx.render();
    });
    return mine;
  }

  /** A sale finished or a free item was taken back, so the numbers are read again. */
  function changed() {
    if (rep) rep.at = 0;
    if (list && list.state === 'ready') list.stale = true;
  }

  function select(esc, id, label, options, picked) {
    return '<label>' + esc(label) + '<select id="' + id + '">' + options.map(function (row) {
      return '<option value="' + esc(row[0]) + '"' + (String(picked) === String(row[0]) ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('') + '</select></label>';
  }

  function filterHtml(ctx) {
    var esc = ctx.esc;
    var body = rep && rep.body;
    var rules = Object.keys(known.rules).map(function (id) { return [id, known.rules[id]]; }).sort(function (a, b) { return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0; });
    var staff = Object.keys(known.staff).sort().map(function (email) { return [email, email]; });
    // An empty box means the server's own days, this month so far, and shows them.
    var from = typed('pos-da-rep-from', '') || filters.from || (body ? body.from : '');
    var to = typed('pos-da-rep-to', '') || filters.to || (body ? body.to : '');
    return '<div class="tx-filters"><div class="tx-filter-grid">' +
      '<label>From<input id="pos-da-rep-from" type="date" value="' + esc(from) + '"></label><label>To<input id="pos-da-rep-to" type="date" value="' + esc(to) + '"></label>' +
      select(esc, 'pos-da-rep-rule', 'Discount', [['', 'Every discount'], ['hand', 'Given by hand']].concat(rules), typed('pos-da-rep-rule', filters.ruleId)) +
      select(esc, 'pos-da-rep-staff', 'Staff member', [['', 'Everyone']].concat(staff), typed('pos-da-rep-staff', filters.staff)) +
      select(esc, 'pos-da-rep-group', 'Add up by', GROUP_BY, typed('pos-da-rep-group', filters.groupBy)) + '</div>' +
      '<label class="sda-opt"><input type="checkbox" id="pos-da-rep-free"' + (ticked('pos-da-rep-free', filters.freeOnly) ? ' checked' : '') + '><span>Free items only</span></label>' +
      '<p class="meta">' + esc(scope(ctx) ? schoolName(ctx, scope(ctx)) + ' only. Pick another school at the top of the page.' : 'All your schools together. Pick one school at the top of the page to see it alone.') + '</p>' +
      '<div class="tx-filter-actions"><button type="button" class="big primary" data-act="pos-da-rep-search">Search</button>' +
      '<button type="button" class="textbtn" data-act="pos-da-rep-clear">Clear</button>' +
      '<button type="button" class="big" data-act="pos-da-rep-csv"' + (csvBusy ? ' disabled' : '') + '>' + (csvBusy ? 'Making the file…' : 'Download for the accountant') + '</button></div></div>';
  }

  function saleHtml(ctx) {
    var esc = ctx.esc;
    if (opened.state === 'loading') return '<div class="sda-sale"><p class="quiet" role="status">Loading the sale.</p></div>';
    if (opened.state === 'error') return '<div class="sda-sale"><p class="note" role="alert">' + esc(opened.message) + '</p></div>';
    var sale = opened.body.sale;
    var line = function (label, amount) { return '<div class="split"><span>' + esc(label) + '</span><span class="tabular">' + esc(money(ctx, amount)) + '</span></div>'; };
    var facts = [sale.studentName || sale.buyerName || 'Walk-in', schoolName(ctx, sale.locationId), when(sale.createdAt), SOURCE_WORDS[sale.source] || '', sale.actorEmail ? 'By ' + sale.actorEmail : ''].filter(Boolean).join(' · ');
    return '<div class="sda-sale"><p><strong>Sale number ' + esc(sale.saleKey) + '</strong></p><p class="meta">' + esc(facts) + '</p>' +
      (sale.status === 'held' ? '<p class="note">The card has no answer yet. This sale is not counted until it does.</p>' : sale.status === 'void' ? '<p class="note">This sale did not go through. It is not counted.</p>' : '') +
      opened.body.uses.map(function (use) {
        var gone = use.status === 'void';
        var took = gone ? (String(use.voidBy || '').indexOf('system:') === 0 ? 'Not counted. ' + (use.voidReason || '') : 'Taken back' + (use.voidBy ? ' by ' + use.voidBy : '') + (use.voidAt ? ' on ' + when(use.voidAt) : '') + '. ' + (use.voidReason || '')) : '';
        return '<div class="sda-use' + (gone ? ' off' : '') + '"><div class="split"><strong>' + esc(use.itemName + (use.variant ? ' · ' + use.variant : '') + (use.qty > 1 ? ' × ' + use.qty : '')) + '</strong>' +
          '<strong class="tabular">' + esc(money(ctx, use.offCents)) + ' off</strong></div>' +
          '<div class="meta">' + esc([use.ruleName, use.paidCents ? 'Retail ' + money(ctx, use.listCents) + '. Paid ' + money(ctx, use.paidCents) + ' before tax.' : 'Free. Retail value ' + money(ctx, use.listCents) + '.'].join(' · ')) + '</div>' +
          (use.reason ? '<div class="meta">' + esc('Reason: ' + use.reason) + '</div>' : '') +
          (use.overLimit ? '<div class="meta">Given past the limit.</div>' : '') +
          (use.orderStatus ? '<div class="meta">' + esc('On Orders: ' + (ORDER_WORDS[use.orderStatus] || use.orderStatus) + '.') + '</div>' : '') +
          (took ? '<div class="meta sda-nothing">' + esc(took.trim()) + '</div>' : '') + '</div>';
      }).join('') +
      line('Retail price', sale.listCents) + line('Taken off', sale.offCents) + line('Paid before tax', sale.paidCents) + line('Sales tax', sale.taxCents) + line('Total paid', sale.totalCents) +
      '<div class="event-actions">' + (typeof ctx.openDiscountSale === 'function' ? '<button type="button" class="big" data-act="pos-da-rep-goto" data-key="' + esc(sale.saleKey) + '">Open the sale record</button>' : '') +
      '<button type="button" class="big" data-act="pos-da-rep-row" data-key="' + esc(sale.saleKey) + '">Close</button></div></div>';
  }

  function useHtml(ctx, row, first) {
    var esc = ctx.esc;
    var who = row.studentName || row.buyerName || 'Walk-in';
    var open = first && opened && opened.saleKey === row.saleKey;
    return '<div class="card tx-live sda-row"><div class="split"><strong>' + esc([who, row.itemName + (row.variant ? ' · ' + row.variant : '') + (row.qty > 1 ? ' × ' + row.qty : '')].join(' · ')) + '</strong>' +
      '<strong class="tabular">' + esc(money(ctx, row.offCents)) + ' off</strong></div>' +
      '<div class="meta">' + esc([shortDay(row.on), row.school, row.ruleName + (row.code ? ', code ' + row.code : ''), row.actorEmail ? 'By ' + row.actorEmail : ''].filter(Boolean).join(' · ')) + '</div>' +
      '<div class="meta">' + esc(row.free ? 'Free. Retail value ' + money(ctx, row.listCents) + '.' : 'Retail ' + money(ctx, row.listCents) + '. Paid ' + money(ctx, row.paidCents) + ' before tax.') +
      (row.overLimit ? ' Given past the limit.' : '') + (row.orderStatus ? esc(' On Orders: ' + (ORDER_WORDS[row.orderStatus] || row.orderStatus) + '.') : '') + '</div>' +
      (row.reason ? '<div class="meta">' + esc('Reason: ' + row.reason) + '</div>' : '') +
      (open ? saleHtml(ctx) : first ? '<button type="button" class="textbtn" data-act="pos-da-rep-row" data-key="' + esc(row.saleKey) + '">Open sale</button>' : '') + '</div>';
  }

  /** Rows of one list, with "Open sale" once for each sale. */
  function usesHtml(ctx, rows) {
    var seen = {};
    return rows.map(function (row) {
      var first = !seen[row.saleKey];
      seen[row.saleKey] = true;
      return useHtml(ctx, row, first);
    }).join('');
  }

  var STATE_WORDS = { given: 'Given.', marked: 'Marked as already given.', owed: 'Still owed.', open: 'Not used yet.', not_for: 'Not for this student now.' };

  function lookupHtml(ctx) {
    var esc = ctx.esc;
    var student = rep && rep.body && rep.body.student;
    var html = '<section class="sda-lookup" aria-label="Look up one student"><h3>Look up one student</h3>';
    if (!filters.memberId) return html + '<p class="meta">See what one student was given, and what they are still owed.</p>' + finderHtml(ctx, 'pos-da-rep-q', lookupQ, 'pos-da-rep-student', 'Student') + '</section>';
    html += '<p class="sda-picked"><strong>' + esc((student && student.name) || filters.memberName || 'One student') + '</strong> <button type="button" class="textbtn" data-act="pos-da-rep-student-clear">Close</button></p>';
    if (!student) return html + (rep && rep.state === 'error' ? '' : '<p class="quiet" role="status">Looking them up.</p>') + '</section>';
    html += student.rules.length ? '<ul class="sda-targets">' + student.rules.map(function (rule) {
      var last = rule.last && rule.last.on ? ' Last time ' + shortDay(rule.last.on) + '.' : '';
      return '<li><span><strong>' + esc(rule.name) + '</strong> ' + esc((STATE_WORDS[rule.state] || '') + ' ' + rule.used + ' of ' + rule.limit + ' used.' + last) + '</span></li>';
    }).join('') + '</ul>' : '<p class="meta">No discount with a limit per student fits this student.</p>';
    html += student.given.length ? '<p class="meta">What they were given, newest first. Dates and filters above do not narrow this list.</p>' + usesHtml(ctx, student.given) : '<p class="meta">Nothing was given to this student yet.</p>';
    return html + '</section>';
  }

  function reportBody(ctx) {
    var esc = ctx.esc;
    var at = loadReport(ctx);
    var html = filterHtml(ctx);
    if (at.state === 'loading') return html + '<p class="quiet" role="status">Adding it up.</p>';
    if (at.state === 'error') return html + '<p class="note" role="alert">' + esc(at.message) + ' <button type="button" class="textbtn" data-act="pos-da-rep-reload">Try again</button></p>';
    var body = at.body;
    var totals = body.totals;
    var tile = function (label, amount, fact) {
      return '<div class="till-type"><span class="meta">' + esc(label) + '</span><strong class="tabular">' + esc(money(ctx, amount)) + '</strong><span class="meta">' + esc(fact) + '</span></div>';
    };
    var by = GROUP_BY.filter(function (row) { return row[0] === body.groupBy; })[0] || GROUP_BY[0];
    html += '<p class="meta">' + esc(shortDay(body.from) + ' to ' + shortDay(body.to)) + (at.busy ? ' · Checking for new ones' : '') + '</p>' +
      '<div class="till-grid">' +
      tile('Retail value given away', totals.offCents, plural(totals.uses, 'use', 'uses') + ' on ' + plural(totals.pieces, 'item', 'items')) +
      tile('Free items', totals.freeCents, plural(totals.freePieces, 'item', 'items') + ' at retail value') +
      tile('Discounts on paid items', totals.partialCents, 'On ' + plural(totals.partialLines, 'sale line', 'sale lines')) + '</div>' +
      '<p class="meta">This is what was given away at retail value. What families paid is in the sales and payments reports, as before.</p>';
    if (!body.rows.length) return html + '<p class="empty-state">No discount or free item matches.</p>' + lookupHtml(ctx);
    html += '<h3>By ' + esc(by[1].toLowerCase()) + '</h3><div class="sda-groups">' + body.groups.map(function (group) {
      var label = body.groupBy === 'month' ? monthWords(group.key) : group.label;
      return '<div class="split"><span><strong>' + esc(label) + '</strong><div class="meta">' + esc(plural(group.uses, 'use', 'uses') + ' · ' + plural(group.pieces, 'item', 'items') +
        (group.freePieces ? ' · ' + group.freePieces + ' free' : '')) + '</div></span><strong class="tabular">' + esc(money(ctx, group.offCents)) + '</strong></div>';
    }).join('') + '</div>';
    html += '<h3>Each one</h3>' + (body.more ? '<p class="note">Only the newest 500 are listed. The totals above count all of them. Narrow the dates to see the rest.</p>' : '') + usesHtml(ctx, body.rows);
    return html + lookupHtml(ctx);
  }

  /** Sales. An empty string unless discounts are on and this login may see the report. */
  function report(ctx) {
    load(ctx);
    if (!mayReport()) return '';
    return '<details class="card sda sda-report"' + (reportOpen ? ' open' : '') + '><summary data-act="pos-da-report">Discounts and free items</summary><div class="sda-body">' +
      (reportOpen ? reportBody(ctx) : '<p class="quiet" role="status">Adding it up.</p>') + '</div></details>';
  }

  /** The filters as the boxes have them now. The student who is looked up stays. */
  function readFilters() {
    var by = typed('pos-da-rep-group', filters.groupBy);
    return {
      from: typed('pos-da-rep-from', filters.from).trim(), to: typed('pos-da-rep-to', filters.to).trim(),
      ruleId: typed('pos-da-rep-rule', filters.ruleId), staff: typed('pos-da-rep-staff', filters.staff),
      freeOnly: ticked('pos-da-rep-free', filters.freeOnly), groupBy: GROUP_BY.some(function (row) { return row[0] === by; }) ? by : 'rule',
      memberId: filters.memberId, memberName: filters.memberName,
    };
  }

  function download(ctx) {
    if (csvBusy) return;
    var next = readFilters();
    if (next.from && next.to && next.to < next.from) { ctx.toast('bad', 'The last date is before the first date.'); return; }
    filters = next;
    csvBusy = true;
    ctx.render();
    ctx.api('/v1/pro-shop/discounts/report?' + reportQuery(ctx, true)).then(function (res) {
      csvBusy = false;
      var body = res && res.ok && res.body;
      if (!body || typeof body.csv !== 'string') ctx.toast('bad', said(res, 'The file was not made. Check the connection and try again.'));
      else if (!root.Blob || !root.URL || !root.URL.createObjectURL || typeof document === 'undefined' || !document.createElement) ctx.toast('bad', 'This browser could not make the file.');
      else {
        var link = document.createElement('a');
        // The mark at the start lets a spreadsheet read names with accents.
        link.href = root.URL.createObjectURL(new root.Blob(['\ufeff' + body.csv], { type: 'text/csv;charset=utf-8' }));
        link.download = body.filename || 'discounts-and-free-items.csv';
        link.click();
        setTimeout(function () { root.URL.revokeObjectURL(link.href); }, 1000);
        ctx.toast('ok', 'The file has ' + plural(body.rowCount, 'line', 'lines') + '. It has students’ names in it, so keep it safe.' +
          (body.rowCount >= 5000 ? ' It holds the newest 5,000. Narrow the dates for the rest.' : ''));
      }
      ctx.render();
    });
  }

  function openSale(ctx, saleKey) {
    if (opened && opened.saleKey === saleKey) { opened = null; return; }
    var mine = { saleKey: saleKey, state: 'loading', body: null, message: '' };
    opened = mine;
    ctx.api('/v1/pro-shop/discounts/sales/' + encodeURIComponent(saleKey)).then(function (res) {
      if (opened !== mine) return;
      var ok = res && res.ok && res.body && res.body.sale && Array.isArray(res.body.uses);
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : said(res, 'This sale did not load.');
      ctx.render();
    });
  }

  /* ---- taps and typing ---- */

  function handle(act, el, ctx) {
    act = String(act || '');
    if (act.indexOf('pos-da-') !== 0) return false;
    var attr = function (name) { return el && el.getAttribute ? el.getAttribute(name) : null; };
    // The browser opens and closes the card by itself. This only remembers it for the next draw.
    if (act === 'pos-da-open') { cardOpen = !cardOpen; return true; }
    if (act === 'pos-da-report') {
      reportOpen = !reportOpen;
      // Nothing is added up until the card is opened. The draw comes after the browser has opened it.
      if (reportOpen && mayReport() && typeof setTimeout === 'function') setTimeout(function () { if (reportOpen && ctx.render) ctx.render(); }, 0);
      return true;
    }
    if (!ready()) return true;
    take();
    if (act.indexOf('pos-da-rep-') === 0) {
      if (!mayReport()) return true;
      if (act === 'pos-da-rep-search' || act === 'pos-da-rep-clear') {
        if (act === 'pos-da-rep-clear') {
          ['from', 'to', 'rule', 'staff', 'group'].forEach(function (name) { var node = box('pos-da-rep-' + name); if (node) node.value = name === 'group' ? 'rule' : ''; });
          var free = box('pos-da-rep-free');
          if (free) free.checked = false;
          filters = Object.assign(cleanFilters(), { memberId: filters.memberId, memberName: filters.memberName });
        }
        var next = readFilters();
        // Days the server would refuse are not kept, so the report on screen stays the one that was asked for.
        if (next.from && next.to && next.to < next.from) { ctx.toast('bad', 'The last date is before the first date.'); return true; }
        filters = next;
        opened = null;
        if (rep) rep.at = 0;
      }
      else if (act === 'pos-da-rep-reload') rep = null;
      else if (act === 'pos-da-rep-csv') { download(ctx); return true; }
      else if (act === 'pos-da-rep-row') openSale(ctx, String(attr('data-key') || ''));
      else if (act === 'pos-da-rep-goto') { if (typeof ctx.openDiscountSale === 'function') ctx.openDiscountSale(String(attr('data-key') || '')); return true; }
      else if (act === 'pos-da-rep-student') { filters.memberId = String(attr('data-id') || ''); filters.memberName = names[filters.memberId] || ''; lookupQ = ''; }
      else if (act === 'pos-da-rep-student-clear') { filters.memberId = ''; filters.memberName = ''; lookupQ = ''; }
      ctx.render();
      return true;
    }
    if (!mayManage()) return true;
    if ((form && form.busy) || busyRule) return true;
    if (act === 'pos-da-new') { if (!form) form = blank(); }
    // One form at a time, so nothing typed is lost to a tap on another discount.
    else if (act === 'pos-da-edit') { var rule = ruleOf(attr('data-id')); if (rule && !form) form = fromRule(rule); }
    else if (act === 'pos-da-cancel') form = null;
    else if (act === 'pos-da-toggle') { if (!form) toggle(ctx, String(attr('data-id') || '')); return true; }
    else if (act === 'pos-da-marks') openMarks(ctx, String(attr('data-id') || ''));
    else if (act.indexOf('pos-da-admin-') === 0) { if (personTap(ctx, 'admin', act, attr)) return true; }
    else if (act.indexOf('pos-da-giver-') === 0) { if (personTap(ctx, 'giver', act, attr)) return true; }
    else if (marks && act.indexOf('pos-da-mark-') === 0) {
      if (marks.busy) return true;
      if (act === 'pos-da-mark-pick') { var id = String(attr('data-id') || ''); marks.pick = { id: id, name: names[id] || 'this student' }; marks.owed = ''; marks.message = ''; }
      else if (act === 'pos-da-mark-cancel') { marks.pick = null; marks.note = ''; }
      else if (act === 'pos-da-mark-add') { if (marks.pick) sendMark(ctx, marks.pick.id, 'add'); return true; }
      else if (act === 'pos-da-mark-owed') { if (mayHand()) { marks.owed = String(attr('data-id') || ''); marks.pick = null; } }
      else if (act === 'pos-da-mark-keep') marks.owed = '';
      else if (act === 'pos-da-mark-owed-yes') { if (mayHand()) sendMark(ctx, String(attr('data-id') || ''), 'remove'); return true; }
    }
    else if (form) {
      if (act === 'pos-da-save') { save(ctx); return true; }
      if (act === 'pos-da-add-item') {
        var item = itemOf(attr('data-id'));
        var size = attr('data-size');
        if (item) addTarget(size ? { target: 'variant', itemId: item.id, variant: size } : { target: 'item', itemId: item.id });
      }
      else if (act === 'pos-da-add-category') { var category = typed('pos-da-add-category', ''); if (category) addTarget({ target: 'category', category: category }); }
      else if (act === 'pos-da-add-group') { var group = typed('pos-da-add-group', ''); if (group) addTarget({ target: 'group', productGroup: group }); }
      else if (act === 'pos-da-add-uniform') addTarget({ target: 'custom', customProduct: 'uniform', customStyle: typed('pos-da-add-style', '') || null });
      else if (act === 'pos-da-add-belt') addTarget({ target: 'custom', customProduct: 'belt' });
      else if (act === 'pos-da-drop-target') form.targets.splice(Number(attr('data-index')), 1);
      else if (act === 'pos-da-member') { form.memberId = String(attr('data-id') || ''); form.memberName = names[form.memberId] || ''; form.memberQ = ''; }
      else if (act === 'pos-da-member-clear') { form.memberId = ''; form.memberName = ''; }
    }
    ctx.render();
    giveFocus();
    return true;
  }

  /** True when the page has to be drawn again for this change. */
  function onInput(target) {
    var id = target && target.id ? String(target.id) : '';
    if (id.indexOf('pos-da-') !== 0) return false;
    if (!ready()) return false;
    take();
    // A choice that shows or hides other boxes, and a search that lists what it found.
    if (REDRAW.indexOf(id) >= 0 || /^pos-da-(kind|covers|brand|who)-/.test(id)) return true;
    showWords();
    return false;
  }

  /** Another person signed in. */
  function reset() {
    list = null;
    cardOpen = false;
    form = null;
    busyRule = '';
    marks = null;
    admins = { busy: false, message: '', ask: '' };
    givers = { busy: false, message: '', ask: '' };
    wantFocus = null;
    reportOpen = false;
    filters = cleanFilters();
    rep = null;
    opened = null;
    lookupQ = '';
    csvBusy = false;
    names = {};
    known = { rules: {}, staff: {} };
  }

  root.CrmShopDiscountAdmin = { card: card, report: report, handle: handle, onInput: onInput, changed: changed, reset: reset, words: words };
})(typeof globalThis !== 'undefined' ? globalThis : this);
