/*
 * Free ADP and Tiger Leaders items: the card at the top of Pro Shop, Orders.
 *
 * A family sends the ADP or Tiger Leaders form on the website. Each form is one block here, with one
 * line that says why it still waits. The server decides everything (crm/src/adp-orders.ts and
 * adp-order-routes.ts): the line, the value of each item, and which buttons a login gets (`may`).
 * This page sends what was picked and typed. It never sends a price, a value or a state, and it only
 * says something happened when the server said so.
 *
 * While the switches adp_auto_orders or shop_discounts are off the server answers { on: false }. The
 * card is then an empty string and the Orders page is the page it was. It is also an empty string in
 * sample mode, before the first answer, and on the Go Ninja side of the CRM: ADP and Tiger Leaders are
 * LVLUP programs, so nothing is asked and nothing is drawn there.
 *
 * pos-desk.js calls card(ctx) on Orders and passes every tap and every box that starts with pos-adp-.
 */
(function (root) {
  var SCHOOLS = { waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona' };
  var PROGRAMS = { adp: 'ADP', 'tiger-leaders': 'Tiger Leaders' };
  var STATUS = { needs_ordering: 'Needs ordering', ordered: 'Ordered', received: 'Received', ready_for_pickup: 'Ready for pickup', picked_up: 'Picked up', canceled: 'Canceled' };
  var SIZE_WORDS = { youth: 'Youth', adult: 'Adult' };
  var FROM_WORDS = { birth_date: 'from the birth date on file', form: 'from the form', staff: 'picked by staff' };
  var NO_ANSWER = 'No answer came back. Refresh the page and look before you try again.';
  var TITLE = 'Free ADP and Tiger Leaders items';
  /** How many forms are drawn before the rest are folded away, so the order list under the card stays near. */
  var FIRST_FORMS = 3;

  /** The answer of GET /v1/pro-shop/adp-orders: { key, state: 'loading' | 'ready' | 'off' | 'error', body, stale }. */
  var list = null;
  var show = 'open';
  /** The one open box: { id, kind, item, values }. id is a form id, or 'settings'. */
  var open = null;
  /** The form with a press on its way, or 'settings'. */
  var busy = '';
  /** What the server said last, by form id: { tone, text }. */
  var notes = {};
  /** A ready answer came for this person, so the card keeps its place while another list loads. */
  var seen = '';
  /** When the last press was answered. A list asked before that is not shown. */
  var pressedAt = 0;
  /** Every form is drawn, not only the first few. */
  var showAll = false;

  function said(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function silent(res) { return !res || res.offline || !res.status || res.status >= 500; }
  function node(id) { return typeof document !== 'undefined' && document && document.getElementById ? document.getElementById(id) : null; }
  function typed(id, saved) { var box = node(id); return box ? String(box.value == null ? '' : box.value) : saved; }
  function ticked(id, saved) { var box = node(id); return box ? !!box.checked : saved; }
  /** The person in the sign-in token. Another person gets a fresh card. */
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
    return id && id !== 'all' ? String(id) : 'all';
  }
  function schoolName(ctx, id) {
    var there = ctx && ctx.school ? ctx.school(id) : null;
    return (there && there.name) || SCHOOLS[id] || String(id || '');
  }
  function money(ctx, cents) { return ctx && ctx.money ? ctx.money(Number(cents || 0)) : '$' + (Number(cents || 0) / 100).toFixed(2); }
  function longDay(day) {
    var date = new Date(String(day) + 'T12:00:00Z');
    return isNaN(date.getTime()) ? String(day || '') : new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(date);
  }
  function fullName(one) { return ((one.first || '') + ' ' + (one.last || '')).trim(); }
  /** The Go Ninja side of the CRM is on the screen. This card is for the LVLUP schools only. */
  function ninjaSide() { return !!(root.CrmSide && root.CrmSide.now && root.CrmSide.now() === 'goninja'); }
  /** Put the cursor in a box, or on a block, that was just drawn. Nothing happens when it is not on the page. */
  function focusOn(id) {
    var box = node(id);
    if (!box || !box.focus) return;
    try { box.focus(); if (box.scrollIntoView) box.scrollIntoView({ block: 'nearest' }); } catch (err) { /* not on the page any more */ }
  }
  /** The first box of each kind of open box. */
  var FIRST_BOX = { pick: 'pos-adp-q', fee: 'pos-adp-note', hold: 'pos-adp-note', decline: 'pos-adp-note', takeback: 'pos-adp-note', settings: 'pos-adp-set-auto' };
  /** Open as the server counts it: an item still waits, or is on Orders and not picked up. */
  function isOpen(form) {
    return (form.items || []).some(function (one) { return one.state === 'waiting' || (one.state === 'placed' && !!one.line && one.line.status !== 'picked_up'); });
  }
  function nameOf(form) { return (form.student && form.student.name) || form.applicantName || ''; }
  /** "50" or "50.00" in cents, or null when it is not an amount. */
  function cents(text) {
    var m = /^\$?\s*(\d{1,4})(?:\.(\d{1,2}))?$/.exec(String(text == null ? '' : text).trim());
    return m ? Number(m[1]) * 100 + Number(((m[2] || '') + '00').slice(0, 2)) : null;
  }

  /* ---- reading ---- */

  function load(ctx) {
    var key = [person(ctx), scope(ctx), show].join('|');
    var same = !!list && list.key === key;
    if (same && !list.stale && list.state !== 'error') return list;
    if (same && list.state === 'error' && Date.now() - list.at < 60000) return list;
    if (!same) { open = null; busy = ''; notes = {}; }
    if (seen !== person(ctx)) seen = '';
    var mine = { key: key, at: Date.now(), state: same && list.body ? 'ready' : 'loading', body: same ? list.body : null, stale: false };
    list = mine;
    ctx.api('/v1/pro-shop/adp-orders?school=' + encodeURIComponent(scope(ctx)) + '&show=' + show).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      if (list !== mine) return;
      var body = res.ok && res.body ? res.body : null;
      if (body && body.on === true && Array.isArray(body.applications)) {
        // A press was answered after this list was asked for. The list is older than the page, so it is asked again.
        if (mine.at < pressedAt && mine.body) { mine.stale = true; if (ctx.render) ctx.render(); return; }
        mine.state = 'ready';
        mine.body = body;
        seen = person(ctx);
      } else if ((body && body.on === false) || res.status === 403 || res.status === 404) {
        // Off, or a server from before this card. Nothing is drawn.
        mine.state = 'off';
        mine.body = null;
        seen = '';
      } else {
        mine.state = mine.body ? 'ready' : 'error';
      }
      if (ctx.render) ctx.render();
    });
    return mine;
  }
  function ready() { return !!(list && list.state === 'ready' && list.body); }
  function formOf(id) { return ready() ? list.body.applications.filter(function (one) { return one.id === id; })[0] || null : null; }
  function itemOf(form, name) { return form ? (form.items || []).filter(function (one) { return one.item === name; })[0] || null : null; }

  /* ---- what is typed ---- */

  /** Keep what is in the boxes. The page is drawn again while people type. */
  function take() {
    if (!open) return;
    var v = open.values;
    if (open.kind === 'pick') v.q = typed('pos-adp-q', v.q);
    if (open.kind === 'details') {
      v.size = typed('pos-adp-size', v.size);
      v.name = typed('pos-adp-name', v.name);
      v.weapon = typed('pos-adp-weapon', v.weapon);
      v.adidas = ticked('pos-adp-adidas', v.adidas);
    }
    if (open.kind === 'fee' || open.kind === 'hold' || open.kind === 'decline' || open.kind === 'takeback') v.note = typed('pos-adp-note', v.note);
    if (open.kind === 'takeback') v.restock = ticked('pos-adp-restock', v.restock);
    if (open.kind === 'settings') {
      v.auto = ticked('pos-adp-set-auto', v.auto);
      v.days = typed('pos-adp-set-days', v.days);
      v.youth = typed('pos-adp-set-youth', v.youth);
      v.adult = typed('pos-adp-set-adult', v.adult);
      v.sizes = typed('pos-adp-set-sizes', v.sizes);
      v.adidas = typed('pos-adp-set-adidas', v.adidas);
    }
  }

  /* ---- drawing ---- */

  function button(esc, act, label, id, more) {
    return '<button type="button" class="' + ((more && more.cls) || 'big') + '" data-act="' + act + '"' + (id ? ' data-id="' + esc(id) + '"' : '') +
      (more && more.item ? ' data-item="' + esc(more.item) + '"' : '') + (more && more.value != null ? ' data-value="' + esc(more.value) + '"' : '') +
      (busy ? ' disabled' : '') + '>' + esc(label) + '</button>';
  }
  function saveRow(esc, act, label, id) {
    return '<div class="adp-acts">' + button(esc, act, label, id, { cls: 'big primary' }) + button(esc, 'pos-adp-close', 'Never mind', id) + '</div>';
  }
  function noteBox(esc, label, value) {
    return '<label>' + esc(label) + '<input id="pos-adp-note" data-caret="pos-adp-note" value="' + esc(value || '') + '" maxlength="200" autocomplete="off"></label>';
  }
  function select(esc, id, label, options, picked) {
    return '<label>' + esc(label) + '<select id="' + id + '" data-caret="' + id + '">' + options.map(function (row) {
      return '<option value="' + esc(row[0]) + '"' + (String(picked) === String(row[0]) ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('') + '</select></label>';
  }

  function pickHtml(ctx, form) {
    var esc = ctx.esc;
    var v = open.values;
    var q = String(v.q || '').trim().toLowerCase();
    var found = !q ? { rows: [] } : ctx.findPeople ? ctx.findPeople(q) : { rows: (ctx.people ? ctx.people() || [] : []).filter(function (one) {
      return one && one.first && fullName(one).toLowerCase().indexOf(q) >= 0;
    }) };
    var rows = (found.rows || []).slice(0, 6);
    var hint = !q ? '' : found.state === 'error' ? 'The search did not load. Type again to retry.'
      : rows.length ? (found.more || (found.rows || []).length > 6 ? 'More students match. Type more of the name.' : '')
      : found.state === 'loading' ? 'Looking…' : 'No student matches.';
    var first = (form.suggestions || []).map(function (one) {
      return '<button type="button" class="pos-saved-row" data-act="pos-adp-pick-one" data-id="' + esc(form.id) + '" data-value="' + esc(one.id) + '"' + (busy ? ' disabled' : '') + '><strong>' + esc(one.name) + '</strong>' +
        '<span class="meta">' + esc(schoolName(ctx, one.schoolId)) + '</span></button>';
    }).join('');
    return '<div class="adp-box">' + (first ? '<p class="meta">Students in families with this email.</p><div class="adp-find">' + first + '</div>' : '') +
      '<label>Student<input id="pos-adp-q" data-caret="pos-adp-q" value="' + esc(v.q || '') + '" placeholder="Start typing a name" autocomplete="off"></label>' +
      '<div class="adp-find">' + rows.map(function (one) {
        return '<button type="button" class="pos-saved-row" data-act="pos-adp-pick-one" data-id="' + esc(form.id) + '" data-value="' + esc(one.id) + '"' + (busy ? ' disabled' : '') + '><strong>' + esc(fullName(one)) + '</strong>' +
          (one.about || one.school ? '<span class="meta">' + esc(one.about || schoolName(ctx, one.school)) + '</span>' : '') + '</button>';
      }).join('') + (hint ? '<p class="meta" role="status">' + esc(hint) + '</p>' : '') + '</div>' +
      '<div class="adp-acts">' + button(esc, 'pos-adp-close', 'Never mind', form.id) + '</div></div>';
  }

  function detailsHtml(ctx, form) {
    var esc = ctx.esc;
    var v = open.values;
    var sizes = ((list.body.settings || {}).uniformSizes || []).map(function (size) { return [size, size]; });
    if (!sizes.some(function (row) { return row[0] === v.size; })) sizes.unshift([v.size || '', v.size ? v.size + ', not on the list' : 'Pick a size']);
    var weapon = [['youth', 'Youth'], ['adult', 'Adult']];
    if (!v.weapon) weapon.unshift(['', 'Pick a size']);
    var uniform = itemOf(form, 'uniform');
    var dragon = itemOf(form, 'weapon');
    return '<div class="adp-box"><div class="adp-grid">' +
      (uniform && uniform.state === 'waiting' ? select(esc, 'pos-adp-size', 'Uniform size', sizes, v.size) +
        '<label>Name on the back<input id="pos-adp-name" data-caret="pos-adp-name" value="' + esc(v.name || '') + '" maxlength="60" autocomplete="off"></label>' : '') +
      (dragon && dragon.state === 'waiting' ? select(esc, 'pos-adp-weapon', 'Weapon size', weapon, v.weapon) : '') + '</div>' +
      (uniform && uniform.state === 'waiting' ? '<label class="adp-opt"><input type="checkbox" id="pos-adp-adidas"' + (v.adidas ? ' checked' : '') + '>Family wants Adidas</label>' : '') +
      saveRow(esc, 'pos-adp-details-save', 'Save', form.id) + '</div>';
  }

  function askHtml(ctx, form) {
    var esc = ctx.esc;
    var v = open.values;
    if (open.kind === 'pick') return pickHtml(ctx, form);
    if (open.kind === 'details') return detailsHtml(ctx, form);
    if (open.kind === 'fee') return '<div class="adp-box">' + noteBox(esc, 'How was the fee paid?', v.note) + saveRow(esc, 'pos-adp-fee-save', 'Save', form.id) + '</div>';
    if (open.kind === 'hold') return '<div class="adp-box">' + noteBox(esc, 'Why is it on hold?', v.note) + saveRow(esc, 'pos-adp-hold-save', 'Save', form.id) + '</div>';
    if (open.kind === 'decline') {
      return '<div class="adp-box">' + noteBox(esc, 'Why is it declined?', v.note) + '<p class="meta">This declines every item still waiting on this form.</p>' +
        saveRow(esc, 'pos-adp-decline-save', 'Decline', form.id) + '</div>';
    }
    if (open.kind === 'takeback') {
      var item = itemOf(form, open.item);
      var handed = item && item.item === 'weapon' && item.line && item.line.status === 'picked_up';
      // The box sits under both items, so it names the one it takes back.
      var weapon = open.item === 'weapon';
      return '<div class="adp-box">' + noteBox(esc, weapon ? 'Why take back the Dragon combat weapon?' : 'Why take back the uniform?', v.note) +
        (handed ? '<label class="adp-opt"><input type="checkbox" id="pos-adp-restock"' + (v.restock ? ' checked' : '') + '>Put the piece back on the shelf count</label>' : '') +
        saveRow(esc, 'pos-adp-takeback-save', weapon ? 'Take back weapon' : 'Take back uniform', form.id) + '</div>';
    }
    return '';
  }

  function itemLine(ctx, form, item) {
    var esc = ctx.esc;
    var says = '';
    if (item.state === 'waiting') says = 'Waiting.';
    else if (item.state === 'placed') {
      says = item.line && item.line.status === 'canceled'
        ? 'Canceled on Orders. This still counts as the student\'s free item. Move the order back to Needs ordering, or ask someone who is allowed to take free items back.'
        : 'On Orders. ' + (STATUS[item.line ? item.line.status : ''] || 'Needs ordering') + '.';
    } else if (item.state === 'had_before') says = item.note || 'This student already had it.';
    else if (item.state === 'declined') says = 'Declined by ' + (item.closedBy || 'a school lead') + ' on ' + longDay(item.closedOn) + '. ' + (item.note || '');
    else if (item.state === 'taken_back') says = 'Taken back on ' + longDay(item.closedOn) + '.';
    var more = [];
    // A Tiger Leaders form says Tiger Leaders, as the family's page does.
    if (item.valueCents != null) more.push('Value ' + money(ctx, item.valueCents) + '. Free with ' + (PROGRAMS[form.program] || 'ADP') + '.');
    // The size and the name stay on the card once the uniform is on Orders, so nobody has to find the order line.
    if (item.item === 'uniform' && (item.state === 'waiting' || item.state === 'placed') && (form.uniformSize || form.nameOnUniform)) {
      more.push('Size ' + (form.uniformSize || 'not given') + '. Name on the back: ' + (form.nameOnUniform || 'not given') + '.');
    }
    if (item.item === 'uniform' && item.state === 'waiting') more.push('Middleweight uniform. An Adidas uniform is ' + money(ctx, (list.body.settings || {}).adidasExtraCents) + ' more.');
    if (item.item === 'weapon' && form.weaponSize && item.state === 'waiting') more.push(SIZE_WORDS[form.weaponSize] + ', ' + (FROM_WORDS[form.weaponSizeFrom] || 'from the form') + '.');
    var shelf = item.item === 'weapon' && item.mayHandOver && item.freeOnShelf != null;
    // Youth and Adult are sizes of one item, and the shelf is counted for the item.
    if (shelf) more.push(item.freeOnShelf > 0 ? item.freeOnShelf + ' on the shelf at ' + schoolName(ctx, form.schoolId) + (item.shelfAllSizes ? ', Youth and Adult together. Check the size before you hand it over.' : '.') : 'None on the shelf. Order it on Orders.');
    var acts = '';
    if (item.mayHandOver && (item.freeOnShelf == null || item.freeOnShelf > 0)) acts += button(esc, 'pos-adp-handover', 'Hand over from the shelf', form.id);
    if (form.may.takeBack && item.state === 'placed' && item.saleKey) acts += button(esc, 'pos-adp-takeback', 'Take back', form.id, { item: item.item });
    // One line of small print for each item, so a form is short.
    return '<div class="adp-item"><div><strong>' + esc(item.label) + '</strong><span class="adp-says"> ' + esc(says.trim()) + '</span>' +
      (more.length ? '<div class="meta">' + esc(more.join(' ')) + '</div>' : '') + '</div>' +
      (acts ? '<div class="adp-acts">' + acts + '</div>' : '') + '</div>';
  }

  function twoFormsHtml(ctx, form) {
    var esc = ctx.esc;
    var two = form.twoForms;
    var line = function (size, name, weapon) {
      return 'Size ' + (size || 'not given') + '. Name on the back: ' + (name || 'not given') + '. Weapon: ' + (SIZE_WORDS[weapon] || 'not given') + '.';
    };
    return '<div class="adp-box"><p class="meta"><strong>First form, ' + esc(longDay(form.receivedOn)) + '.</strong> ' + esc(line(form.uniformSize, form.nameOnUniform, form.weaponSize)) + '</p>' +
      '<p class="meta"><strong>Newer form, ' + esc(longDay(two.receivedOn)) + '.</strong> ' + esc(line(two.uniformSize, two.nameOnUniform, two.weaponSize)) + '</p>' +
      (form.may.details ? '<div class="adp-acts">' + button(esc, 'pos-adp-use', 'Use the first', form.id, { value: 'first' }) + button(esc, 'pos-adp-use', 'Use the newer one', form.id, { value: 'newer' }) + '</div>' : '') + '</div>';
  }

  function formHtml(ctx, form) {
    var esc = ctx.esc;
    var may = form.may || {};
    var mine = open && open.id === form.id;
    var facts = [];
    // Whether the CRM found the student by itself, or a person picked.
    if (form.student && form.matchedBy === 'auto') facts.push('Matched to ' + form.student.name + ' by the email and the name on the form.');
    if (form.student && form.matchedBy === 'staff') facts.push('Student picked by staff.');
    if (form.formSchoolId && form.schoolId && form.formSchoolId !== form.schoolId) facts.push('Form said ' + schoolName(ctx, form.formSchoolId) + '.');
    if (form.familySchool === 'here') facts.push(form.formSchoolId ? 'This form came for ' + schoolName(ctx, form.formSchoolId) + '. The family has a student at your school.' : 'The family has a student at your school.');
    if (form.familySchool === 'elsewhere') facts.push('No student at your school fits this family. The student\'s school sees this form too.');
    if (form.sentTwice) facts.push('Sent twice.');
    if (form.secondFormOn) facts.push('A second form came on ' + longDay(form.secondFormOn) + '. Nothing new was ordered.');
    if (form.leftProgram) facts.push('Not on ADP or Tiger Leaders now. Decide what to do with the open items.');
    if (form.approved) facts.push('Approved by ' + (form.approved.by || 'a school lead') + ' on ' + longDay(form.approved.on) + '.');
    if (form.fee === 'confirmed' && form.feeNote) facts.push('Fee confirmed. ' + form.feeNote);
    var acts = '';
    if (may.match) acts += button(esc, 'pos-adp-pick', form.student ? 'Pick another student' : 'Pick student', form.id);
    if (may.details) acts += button(esc, 'pos-adp-details', 'Fix details', form.id);
    if (may.details && form.checkSize) acts += button(esc, 'pos-adp-size-ok', 'Size is right', form.id);
    if (may.approve) acts += form.approved ? button(esc, 'pos-adp-approve', 'Take approval back', form.id, { value: 'back' }) : button(esc, 'pos-adp-approve', 'Approve', form.id, { value: 'yes', cls: 'big primary' });
    if (may.fee) acts += button(esc, 'pos-adp-fee', 'The fee is paid', form.id);
    if (may.order) acts += button(esc, 'pos-adp-order', 'Order now', form.id, { cls: 'big primary' });
    if (may.hold) acts += button(esc, 'pos-adp-hold', 'Put on hold', form.id);
    // On a held form this is the main button: nothing else moves until the hold is off.
    if (may.holdOff) acts += button(esc, 'pos-adp-hold-off', 'Take off hold', form.id, { cls: 'big primary' });
    if (may.decline) acts += button(esc, 'pos-adp-decline', 'Decline', form.id);
    if (may.reopen) acts += button(esc, 'pos-adp-reopen', 'Open again', form.id);
    var note = notes[form.id];
    // data-caret: the page puts the cursor back here when the list under the card is drawn again.
    return '<article class="adp-form" id="pos-adp-form-' + esc(form.id) + '" tabindex="-1" data-caret="pos-adp-form-' + esc(form.id) + '" data-form="' + esc(form.id) + '">' +
      '<div class="adp-head"><strong>' + esc(form.student ? form.student.name : form.applicantName) + '</strong><span class="badge">' + esc(PROGRAMS[form.program] || 'ADP') + '</span>' +
      '<span class="meta">' + esc('Form from ' + longDay(form.receivedOn) + '. ' + (form.student && form.student.name !== form.applicantName ? 'Name on the form: ' + form.applicantName + '. ' : '') + form.email) + '</span></div>' +
      (form.headline ? '<p class="adp-headline' + ((form.blockers || []).length ? '' : ' ok') + '">' + esc(form.headline) + '</p>' : '') +
      (facts.length ? '<p class="meta">' + esc(facts.join(' ')) + '</p>' : '') +
      '<div class="adp-items">' + (form.items || []).map(function (item) { return itemLine(ctx, form, item); }).join('') + '</div>' +
      (form.twoForms ? twoFormsHtml(ctx, form) : '') +
      (acts ? '<div class="adp-acts">' + acts + '</div>' : '') +
      (mine ? askHtml(ctx, form) : '') +
      (note ? '<p class="' + (note.tone === 'ok' ? 'meta adp-ok' : 'note') + '" role="status">' + esc(note.text) + '</p>' : '') + '</article>';
  }

  function settingsHtml(ctx) {
    var esc = ctx.esc;
    var v = open.values;
    var choices = ((list.body.settings || {}).weaponChoices || []).map(function (one) { return [one.itemId + '|' + one.variant, one.label]; });
    var pick = function (id, label, picked) {
      var rows = [['', 'Not picked']].concat(choices);
      if (picked && !rows.some(function (row) { return row[0] === picked; })) rows.push([picked, 'The item picked now']);
      return select(esc, id, label, rows, picked);
    };
    var note = notes.settings;
    return '<div class="adp-box"><label class="adp-opt"><input type="checkbox" id="pos-adp-set-auto"' + (v.auto ? ' checked' : '') + '>Put cleared forms on Orders automatically</label>' +
      '<div class="adp-grid"><label>Ask to check the size after this many days<input id="pos-adp-set-days" data-caret="pos-adp-set-days" inputmode="numeric" value="' + esc(v.days) + '" autocomplete="off"></label>' +
      pick('pos-adp-set-youth', 'Youth Dragon', v.youth) + pick('pos-adp-set-adult', 'Adult Dragon', v.adult) +
      '<label>Extra uniform sizes<input id="pos-adp-set-sizes" data-caret="pos-adp-set-sizes" value="' + esc(v.sizes) + '" autocomplete="off"></label>' +
      '<label>Extra Adidas cost shown to families<input id="pos-adp-set-adidas" data-caret="pos-adp-set-adidas" inputmode="decimal" value="' + esc(v.adidas) + '" autocomplete="off"></label></div>' +
      (choices.length ? '' : '<p class="meta">The free weapon rule covers no item yet. An owner adds the Dragon combat weapon under Discounts and free items first.</p>') +
      saveRow(esc, 'pos-adp-set-save', 'Save', 'settings') +
      (note ? '<p class="' + (note.tone === 'ok' ? 'meta adp-ok' : 'note') + '" role="status">' + esc(note.text) + '</p>' : '') + '</div>';
  }

  /** What the server said about a form that is no longer in this list: it moved to the other tab, or to another school. */
  function leftHtml(ctx, forms) {
    var esc = ctx.esc;
    return Object.keys(notes).filter(function (id) {
      return id !== 'settings' && notes[id].tone === 'ok' && notes[id].name && !forms.some(function (form) { return form.id === id; });
    }).map(function (id) {
      var note = notes[id];
      var tail = note.open === (show === 'open') ? '' : note.open ? ' This form is now under Open.' : ' This form is now under Done.';
      // It has the id the form had, so the cursor that was on the form is put on this line (data-caret).
      return '<p class="meta adp-ok adp-left" id="pos-adp-form-' + esc(id) + '" tabindex="-1" data-caret="pos-adp-form-' + esc(id) + '" role="status">' + esc(note.name + ': ' + note.text + tail) + '</p>';
    }).join('');
  }

  function card(ctx) {
    if (!ctx || ctx.live !== true || !ctx.api || ninjaSide()) return '';
    load(ctx);
    var esc = ctx.esc;
    var tabs = [['open', 'Open'], ['done', 'Done']].map(function (tab) {
      return '<button type="button" class="chip' + (show === tab[0] ? ' on' : '') + '" data-act="pos-adp-show" data-value="' + tab[0] + '" aria-pressed="' + (show === tab[0]) + '">' + tab[1] + '</button>';
    }).join('');
    var top = '<p class="meta">Forms from the website. Each student gets one uniform and one Dragon combat weapon.</p>';
    if (!ready()) {
      // The other list is on its way, or did not come. The card keeps its place and says so. Before the first answer, and when off, nothing is drawn.
      if (!list || !seen || (list.state !== 'loading' && list.state !== 'error')) return '';
      return '<section class="card adp" aria-label="' + TITLE + '"><div class="adp-top"><h3>' + TITLE + '</h3></div>' + top + '<div class="chips">' + tabs + '</div>' +
        (list.state === 'loading' ? '<p class="meta" role="status">Loading…</p>'
          : '<p class="note" role="status">The list of free items did not load. Nothing was changed.</p><div class="adp-acts">' + button(esc, 'pos-adp-retry', 'Try again') + '</div>') + '</section>';
    }
    var body = list.body;
    var forms = body.applications || [];
    // Only the first few forms are drawn until somebody asks for all of them. A form with an open box, a press on
    // its way or an answer from the server is always drawn.
    var shown = forms.filter(function (form, at) {
      return showAll || at < FIRST_FORMS || (open && open.id === form.id) || busy === form.id || !!notes[form.id];
    });
    var folded = forms.length - shown.length;
    var fold = folded > 0 ? '<div class="adp-acts adp-fold"><span class="meta">' + folded + (folded === 1 ? ' more form.' : ' more forms.') + '</span>' +
        button(esc, 'pos-adp-all', 'Show all ' + forms.length + ' forms', '', { cls: 'textbtn', value: 'yes' }) + '</div>'
      : showAll && forms.length > FIRST_FORMS ? '<div class="adp-acts adp-fold">' + button(esc, 'pos-adp-all', 'Show fewer', '', { cls: 'textbtn', value: 'no' }) + '</div>' : '';
    // One group per school when every school is on the page. A form with no school is its own group.
    var groups = [];
    shown.forEach(function (form) {
      var key = form.schoolId || '';
      var group = groups.filter(function (one) { return one.key === key; })[0];
      if (!group) { group = { key: key, forms: [] }; groups.push(group); }
      group.forms.push(form);
    });
    var titled = groups.length > 1 || groups.some(function (group) { return !group.key; });
    var settings = open && open.id === 'settings';
    return '<section class="card adp" aria-label="' + TITLE + '"><div class="adp-top"><h3>' + TITLE + '</h3>' +
      (body.may && body.may.settings && !settings ? button(esc, 'pos-adp-set', 'Settings', 'settings', { cls: 'textbtn' }) : '') + '</div>' +
      top +
      (settings ? settingsHtml(ctx) : notes.settings ? '<p class="meta adp-ok" role="status">' + esc(notes.settings.text) + '</p>' : '') +
      '<div class="chips">' + tabs + '</div>' + leftHtml(ctx, forms) +
      (forms.length ? groups.map(function (group) {
        return (titled ? '<h4>' + esc(group.key ? schoolName(ctx, group.key) : 'No school given') + '</h4>' : '') + group.forms.map(function (form) { return formHtml(ctx, form); }).join('');
      }).join('') : '<p class="meta">' + (show === 'open' ? 'No forms are waiting.' : 'No forms are done yet.') + '</p>') + fold +
      (body.more ? '<p class="note">Only the newest 100 forms are shown.</p>' : '') + '</section>';
  }

  /* ---- pressing ---- */

  /** The Owed chips at the register and the discount report read again. */
  function tellOthers() {
    if (root.CrmShopDiscountCart && root.CrmShopDiscountCart.changed) root.CrmShopDiscountCart.changed();
    if (root.CrmShopDiscountAdmin && root.CrmShopDiscountAdmin.changed) root.CrmShopDiscountAdmin.changed();
  }
  function redraw(ctx, orders) {
    // A line on Orders moved: the list under this card is read again, through the board's own act.
    if (orders && root.CrmPosDesk && root.CrmPosDesk.handle) { root.CrmPosDesk.handle('pos-desk-retry', null, ctx); return; }
    if (ctx.render) ctx.render();
  }

  /** One press on a form. The body carries only what was picked or typed. */
  function send(ctx, id, path, body, orders) {
    if (busy) return;
    busy = id;
    var key = list.key;
    if (ctx.render) ctx.render();
    ctx.api(path, { method: 'POST', body: body }).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      busy = '';
      pressedAt = Date.now();
      if (!list || list.key !== key) return;
      if (res.ok && res.body && res.body.on === true) {
        // The name and the tab the form is on now. If the fresh list no longer has it, the answer is shown at the top of the card.
        var now = res.body.application || formOf(id);
        notes[id] = { tone: 'ok', text: res.body.message || 'Saved.', name: now ? nameOf(now) : '', open: now ? isOpen(now) : show === 'open' };
        if (open && open.id === id) open = null;
        if (res.body.application && ready()) {
          list.body.applications = list.body.applications.map(function (one) { return one.id === id ? res.body.application : one; });
        }
        // The Open and Done lists are read again behind the page.
        list.stale = true;
        tellOthers();
        redraw(ctx, orders);
        focusOn('pos-adp-form-' + id);
        return;
      }
      if (res.body && res.body.on === false) { list.state = 'off'; list.body = null; if (ctx.render) ctx.render(); return; }
      notes[id] = { tone: 'warn', text: silent(res) ? NO_ANSWER : said(res, 'That did not work. Nothing was changed.') };
      // What happened is not known, so the form is read again.
      if (silent(res)) list.stale = true;
      if (ctx.render) ctx.render();
      focusOn(open && open.id === id && FIRST_BOX[open.kind] ? FIRST_BOX[open.kind] : 'pos-adp-form-' + id);
    });
  }
  var route = function (id, press) { return '/v1/pro-shop/adp-orders/' + encodeURIComponent(id) + '/' + press; };

  function takeBack(ctx, form) {
    var item = itemOf(form, open.item);
    var key = item ? String(item.saleKey || '') : '';
    // The sale number goes in the address as it is. The built route does not decode it.
    if (!/^adp:[0-9a-f-]{36}:(uniform|weapon)$/.test(key) || busy) return;
    var id = form.id;
    var listKey = list.key;
    busy = id;
    if (ctx.render) ctx.render();
    ctx.api('/v1/pro-shop/discounts/sales/' + key + '/void', { method: 'POST', body: { reason: String(open.values.note || '').trim(), restock: open.values.restock === true } })
      .then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
        busy = '';
        pressedAt = Date.now();
        if (!list || list.key !== listKey) return;
        if (res.ok && res.body && res.body.on === true) {
          // The item is taken back now. Whether the form is still open is worked out from what is left on it.
          var left = { items: (form.items || []).map(function (one) { return one.saleKey === key ? { state: 'taken_back' } : one; }) };
          notes[id] = { tone: 'ok', text: res.body.message || 'Taken back.', name: nameOf(form), open: isOpen(left) };
          open = null;
          list.stale = true;
          tellOthers();
          redraw(ctx, true);
          focusOn('pos-adp-form-' + id);
          return;
        }
        notes[id] = { tone: 'warn', text: silent(res) ? NO_ANSWER : said(res, 'That did not work. Nothing was changed.') };
        if (silent(res)) list.stale = true;
        if (ctx.render) ctx.render();
      });
  }

  function saveSettings(ctx) {
    if (busy) return;
    var v = open.values;
    var was = open.was;
    var body = {};
    if (v.auto !== was.auto) body.autoPlace = v.auto === true;
    if (String(v.days).trim() !== was.days) body.staleAfterDays = /^\d{1,4}$/.test(String(v.days).trim()) ? Number(String(v.days).trim()) : String(v.days);
    ['youth', 'adult'].forEach(function (size) {
      if (v[size] === was[size]) return;
      var at = String(v[size] || '').indexOf('|');
      var name = size === 'youth' ? 'weaponYouth' : 'weaponAdult';
      body[name + 'ItemId'] = v[size] ? v[size].slice(0, at) : null;
      body[name + 'Variant'] = v[size] ? v[size].slice(at + 1) : '';
    });
    if (String(v.sizes).trim() !== was.sizes) body.uniformSizesExtra = String(v.sizes).split(',').map(function (one) { return one.trim(); }).filter(Boolean);
    // Words only: what the card and the website say an Adidas uniform costs more. It prices nothing.
    if (String(v.adidas).trim() !== was.adidas) { var extra = cents(v.adidas); body.adidasExtraCents = extra == null ? String(v.adidas) : extra; }
    if (!Object.keys(body).length) { open = null; if (ctx.render) ctx.render(); return; }
    busy = 'settings';
    var listKey = list.key;
    if (ctx.render) ctx.render();
    ctx.api('/v1/pro-shop/adp-orders/settings', { method: 'PUT', body: body }).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      busy = '';
      pressedAt = Date.now();
      if (!list || list.key !== listKey) return;
      if (res.ok && res.body && res.body.on === true) {
        notes.settings = { tone: 'ok', text: res.body.message || 'Saved.' };
        open = null;
        list.stale = true;
      } else {
        notes.settings = { tone: 'warn', text: silent(res) ? NO_ANSWER : said(res, 'That did not work. Nothing was saved.') };
      }
      if (ctx.render) ctx.render();
    });
  }

  function openBox(ctx, form, kind, item) {
    var values = { note: '', q: '', restock: false };
    if (kind === 'details') values = { size: form.uniformSize || '', name: form.nameOnUniform || '', weapon: form.weaponSize || '', adidas: form.adidas === true };
    open = { id: form.id, kind: kind, item: item || '', values: values };
    delete notes[form.id];
    if (ctx.render) ctx.render();
    // The box may open below the screen. Its first field takes the cursor, so one tap is enough to type.
    var uniform = itemOf(form, 'uniform');
    focusOn(kind === 'details' ? (uniform && uniform.state === 'waiting' ? 'pos-adp-size' : 'pos-adp-weapon') : FIRST_BOX[kind]);
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('pos-adp-') !== 0) return false;
    var id = el && el.getAttribute ? String(el.getAttribute('data-id') || '') : '';
    var value = el && el.getAttribute ? String(el.getAttribute('data-value') || '') : '';
    if (act === 'pos-adp-show') {
      if (list && !busy && value !== show && (value === 'open' || value === 'done')) { show = value; open = null; showAll = false; }
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-adp-all') {
      // Draws more or fewer forms. Nothing is asked and nothing is sent.
      showAll = value === 'yes';
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-adp-retry') {
      // The list did not load. Ask again now and do not wait for the next minute.
      if (list && list.state === 'error') list.at = 0;
      if (ctx.render) ctx.render();
      return true;
    }
    if (!ready()) return true;
    take();
    if (act === 'pos-adp-close') { open = null; if (ctx.render) ctx.render(); return true; }
    if (act === 'pos-adp-set' || act === 'pos-adp-set-save') {
      // Owners and discount managers only. The server refuses anybody else as well.
      if (!(list.body.may && list.body.may.settings) || busy) return true;
    }
    if (act === 'pos-adp-set') {
      var s = list.body.settings || {};
      var one = function (weapon) { return weapon ? weapon.itemId + '|' + (weapon.variant || '') : ''; };
      var was = { auto: s.autoPlace === true, days: String(s.staleAfterDays == null ? '' : s.staleAfterDays), youth: one(s.weaponYouth), adult: one(s.weaponAdult),
        sizes: (s.uniformSizesExtra || []).join(', '), adidas: (Number(s.adidasExtraCents || 0) / 100).toFixed(2) };
      open = { id: 'settings', kind: 'settings', item: '', was: was, values: { auto: was.auto, days: was.days, youth: was.youth, adult: was.adult, sizes: was.sizes, adidas: was.adidas } };
      delete notes.settings;
      if (ctx.render) ctx.render();
      focusOn(FIRST_BOX.settings);
      return true;
    }
    if (act === 'pos-adp-set-save') { if (open && open.kind === 'settings') saveSettings(ctx); return true; }
    var form = formOf(id);
    if (!form || busy) return true;
    var may = form.may || {};
    if (act === 'pos-adp-pick' && may.match) openBox(ctx, form, 'pick');
    else if (act === 'pos-adp-pick-one' && may.match && value) send(ctx, id, route(id, 'match'), { memberId: value }, false);
    else if (act === 'pos-adp-details' && may.details) openBox(ctx, form, 'details');
    else if (act === 'pos-adp-details-save' && open && open.id === id && open.kind === 'details') {
      var v = open.values;
      var body = {};
      var uniform = itemOf(form, 'uniform');
      var dragon = itemOf(form, 'weapon');
      if (uniform && uniform.state === 'waiting') {
        if (v.size !== (form.uniformSize || '')) body.uniformSize = v.size;
        if (String(v.name).trim() !== (form.nameOnUniform || '')) body.nameOnUniform = String(v.name).trim();
        if (v.adidas !== (form.adidas === true)) body.adidas = v.adidas === true;
      }
      // Only a size that staff changed is sent. One the birth date or the form gave stays theirs.
      if (dragon && dragon.state === 'waiting' && v.weapon && v.weapon !== (form.weaponSize || '')) body.weaponSize = v.weapon;
      if (!Object.keys(body).length) { open = null; if (ctx.render) ctx.render(); return true; }
      send(ctx, id, route(id, 'details'), body, false);
    }
    else if (act === 'pos-adp-size-ok' && may.details) send(ctx, id, route(id, 'details'), { sizeChecked: true }, false);
    else if (act === 'pos-adp-use' && may.details && (value === 'first' || value === 'newer')) send(ctx, id, route(id, 'details'), { useForm: value }, false);
    else if (act === 'pos-adp-approve' && may.approve) send(ctx, id, route(id, 'approve'), { approve: value !== 'back' }, value !== 'back');
    else if (act === 'pos-adp-fee' && may.fee) openBox(ctx, form, 'fee');
    else if (act === 'pos-adp-fee-save' && open && open.id === id && open.kind === 'fee') send(ctx, id, route(id, 'fee'), { note: String(open.values.note || '').trim() }, true);
    else if (act === 'pos-adp-hold' && may.hold) openBox(ctx, form, 'hold');
    else if (act === 'pos-adp-hold-save' && open && open.id === id && open.kind === 'hold') send(ctx, id, route(id, 'hold'), { on: true, note: String(open.values.note || '').trim() }, false);
    else if (act === 'pos-adp-hold-off' && may.holdOff) send(ctx, id, route(id, 'hold'), { on: false }, false);
    else if (act === 'pos-adp-order' && may.order) send(ctx, id, route(id, 'order'), {}, true);
    else if (act === 'pos-adp-decline' && may.decline) openBox(ctx, form, 'decline');
    else if (act === 'pos-adp-decline-save' && open && open.id === id && open.kind === 'decline') send(ctx, id, route(id, 'decline'), { note: String(open.values.note || '').trim() }, false);
    else if (act === 'pos-adp-reopen' && may.reopen) send(ctx, id, route(id, 'decline'), { reopen: true }, false);
    else if (act === 'pos-adp-handover') send(ctx, id, route(id, 'hand-over'), {}, true);
    else if (act === 'pos-adp-takeback' && may.takeBack) openBox(ctx, form, 'takeback', el.getAttribute('data-item') || '');
    else if (act === 'pos-adp-takeback-save' && open && open.id === id && open.kind === 'takeback' && may.takeBack) takeBack(ctx, form);
    return true;
  }

  /** A box changed. True when the page has to be drawn again: only the search lists what it found. */
  function onInput(target) {
    var id = target && target.id ? String(target.id) : '';
    if (id.indexOf('pos-adp-') !== 0 || !ready()) return false;
    take();
    return id === 'pos-adp-q';
  }

  /** Something outside this card changed what a form can do: a sale at the register, a line on Orders. */
  function changed() { if (list) list.stale = true; }

  /** Another person signed in. */
  function reset() {
    list = null;
    show = 'open';
    open = null;
    busy = '';
    notes = {};
    seen = '';
    pressedAt = 0;
    showAll = false;
  }

  root.CrmAdpOrders = { card: card, handle: handle, onInput: onInput, changed: changed, reset: reset };
})(typeof globalThis !== 'undefined' ? globalThis : this);
