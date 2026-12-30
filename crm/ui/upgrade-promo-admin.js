/* Upgrade promotions: the card on Inventory, under "Discounts and free items" (pos-desk.js draws both).
   An owner, or a person who sets up discounts, adds a promotion on the upgrade fee: a name, the programs,
   money off the fee, how many bills keep the old price, an optional first and last day, and on or off.
   The server (crm/src/upgrade-promos.ts) decides who sees this and checks every box again. While its
   switch is off it answers { on: false } and this card is not drawn. Nothing here charges. */
(function (root) {
  var list = null; // { key, at, state: 'loading' | 'ready' | 'off' | 'error', body }
  var cardOpen = false;
  var form = null; // { id, name, programs: {adp, tiger_leaders, legacy}, amount, months, startsOn, endsOn, active, busy, message }
  var busyId = '';

  var PROGRAMS = [['adp', 'ADP'], ['tiger_leaders', 'Tiger Leaders'], ['legacy', 'Legacy']];
  var STATES = { live: 'Running today', not_started: 'Not started yet', ended: 'Ended', off: 'Turned off' };

  function said(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function silent(res) { return !res || res.offline || !res.status || res.status >= 500; }
  function box(id) { return typeof document !== 'undefined' && document && document.getElementById ? document.getElementById(id) : null; }
  function typed(id, saved) { var node = box(id); return node ? String(node.value == null ? '' : node.value) : saved; }
  function ticked(id, saved) { var node = box(id); return node ? !!node.checked : saved; }
  function person(ctx) {
    var raw = ctx && typeof ctx.token === 'function' ? String(ctx.token() || '') : '';
    var part = raw.split('.')[1];
    if (!part || typeof root.atob !== 'function') return raw;
    try {
      var claims = JSON.parse(root.atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      return String((claims && (claims.email || claims.sub)) || raw);
    } catch (err) { return raw; }
  }
  /** "45" or "45.50" in cents, or null when it is not an amount. */
  function cents(text) {
    var m = /^\$?\s*(\d{1,6})(?:\.(\d{1,2}))?$/.exec(String(text == null ? '' : text).replace(/,/g, '').trim());
    return m ? Number(m[1]) * 100 + Number(((m[2] || '') + '00').slice(0, 2)) : null;
  }
  function dollarsText(value) { return (Number(value || 0) / 100).toFixed(2).replace(/\.00$/, ''); }

  /** Asked once per person signed in. A try that failed is made again after a minute. */
  function load(ctx, again) {
    if (!ctx || !ctx.live || !ctx.api) return null;
    var key = person(ctx);
    if (list && list.key !== key) reset();
    if (!key) return null;
    var same = list && list.key === key;
    if (same && !again && !(list.state === 'error' && Date.now() - list.at > 60000)) return list;
    var mine = { key: key, at: Date.now(), state: same && list.body ? 'ready' : 'loading', body: same ? list.body : null };
    list = mine;
    ctx.api('/v1/upgrade-promos').then(function (res) {
      if (list !== mine) return;
      var body = res && res.ok && res.body ? res.body : null;
      if (body && body.on === true && body.mayManage === true && Array.isArray(body.promos)) {
        mine.state = 'ready';
        mine.body = body;
        if (ctx.render) ctx.render();
        return;
      }
      // Off, not for this login, or a server from before promotions: the page stays as it was.
      var shown = !!mine.body;
      mine.state = body || (res && (res.status === 403 || res.status === 404)) ? 'off' : mine.body ? 'ready' : 'error';
      if (mine.state === 'off') mine.body = null;
      if (shown && mine.state === 'off' && ctx.render) ctx.render();
    });
    return mine;
  }
  function ready() { return !!(list && list.state === 'ready' && list.body); }
  function promoOf(id) { return (list.body.promos || []).filter(function (row) { return row.id === id; })[0] || null; }
  /** Legacy is the owner's: another login neither picks it nor changes a promotion that has it. */
  function mayChange(promo) { return list.body.mayLegacy === true || (promo.programs || []).indexOf('legacy') < 0; }

  function blank() {
    return { id: '', name: '', programs: { adp: true, tiger_leaders: false, legacy: false }, amount: '', months: '0', startsOn: '', endsOn: '', active: true, busy: false, message: '' };
  }
  function formOf(promo) {
    var has = function (code) { return (promo.programs || []).indexOf(code) >= 0; };
    return {
      id: promo.id, name: promo.name, programs: { adp: has('adp'), tiger_leaders: has('tiger_leaders'), legacy: has('legacy') },
      amount: promo.feeOffCents ? dollarsText(promo.feeOffCents) : '', months: String(promo.monthsOff || 0), startsOn: promo.startsOn || '', endsOn: promo.endsOn || '',
      active: promo.active === true, busy: false, message: '',
    };
  }
  /** Keep what is typed on the page. The page is drawn again while people type. */
  function take() {
    if (!form) return;
    form.name = typed('pos-up-name', form.name);
    form.amount = typed('pos-up-amount', form.amount);
    form.months = typed('pos-up-months', form.months);
    form.startsOn = typed('pos-up-from', form.startsOn);
    form.endsOn = typed('pos-up-to', form.endsOn);
    form.active = ticked('pos-up-active', form.active);
    PROGRAMS.forEach(function (row) { form.programs[row[0]] = ticked('pos-up-for-' + row[0], form.programs[row[0]]); });
  }
  /** What is sent, or what is wrong in plain words. The server checks all of it again. */
  function bodyOf(mine) {
    var name = mine.name.replace(/\s+/g, ' ').trim();
    if (!name) return { error: 'Give the promotion a name.' };
    var programs = PROGRAMS.map(function (row) { return row[0]; }).filter(function (code) { return mine.programs[code]; });
    if (!programs.length) return { error: 'Pick at least one program.' };
    var off = mine.amount.trim() === '' ? 0 : cents(mine.amount);
    if (off == null) return { error: 'Enter the money off as dollars and cents, like 100 or 49.50.' };
    var months = Number(mine.months) || 0;
    if (!off && !months) return { error: 'A promotion takes money off the fee, keeps the old price for 1 or 2 bills, or both.' };
    if (mine.startsOn && mine.endsOn && mine.endsOn < mine.startsOn) return { error: 'The end date is before the start date.' };
    var body = { name: name, programs: programs, feeOffCents: off, monthsOff: months, startsOn: mine.startsOn || null, endsOn: mine.endsOn || null, active: mine.active === true };
    if (mine.id) body.id = mine.id;
    return { body: body };
  }

  function tick(esc, id, label, on) {
    return '<label class="sda-opt"><input type="checkbox" id="' + esc(id) + '"' + (on ? ' checked' : '') + '><span>' + esc(label) + '</span></label>';
  }
  function field(esc, name, label, value, attrs, help) {
    return '<label>' + esc(label) + '<input id="pos-up-' + name + '" value="' + esc(value) + '" autocomplete="off"' + (attrs || '') + '>' + (help ? '<small>' + esc(help) + '</small>' : '') + '</label>';
  }
  function formHtml(ctx) {
    var esc = ctx.esc;
    var off = form.busy ? ' disabled' : '';
    var programs = PROGRAMS.filter(function (row) { return row[0] !== 'legacy' || list.body.mayLegacy === true; });
    return '<section class="sda-form" aria-label="' + (form.id ? 'Change a promotion' : 'Add a promotion') + '"><h3>' + (form.id ? 'Change this promotion' : 'Add a promotion') + '</h3>' +
      field(esc, 'name', 'Name', form.name, ' maxlength="80"', 'Staff see this name when they upgrade a student. It is kept on the upgrade.') +
      '<fieldset class="sda-set"><legend>Which upgrades is it for?</legend><div class="sda-opts">' +
      programs.map(function (row) { return tick(esc, 'pos-up-for-' + row[0], row[1], form.programs[row[0]]); }).join('') + '</div>' +
      (list.body.mayLegacy === true ? '' : '<small>Only an owner sets up a promotion for Legacy.</small>') + '</fieldset>' +
      '<div class="sda-grid">' + field(esc, 'amount', 'Dollars off the upgrade fee', form.amount, ' inputmode="decimal" maxlength="9"', 'Leave it empty for no money off.') +
      '<label>Bills that keep the old price<select id="pos-up-months">' +
      [['0', 'None'], ['1', '1 bill'], ['2', '2 bills']].map(function (row) { return '<option value="' + row[0] + '"' + (form.months === row[0] ? ' selected' : '') + '>' + row[1] + '</option>'; }).join('') +
      '</select><small>For ADP and Tiger Leaders. Staff can give this many at most.</small></label></div>' +
      '<div class="sda-grid">' + field(esc, 'from', 'Start date', form.startsOn, ' type="date"', 'Leave it empty to start now.') +
      field(esc, 'to', 'End date', form.endsOn, ' type="date"', 'Leave it empty and it keeps running until you turn it off.') + '</div>' +
      '<div class="sda-opts sda-switches">' + tick(esc, 'pos-up-active', 'On', form.active) + '</div>' +
      (form.message ? '<p class="note" role="alert">' + esc(form.message) + '</p>' : '') +
      '<div class="sda-acts"><button type="button" class="big primary" data-act="pos-up-save"' + off + '>' + (form.busy ? 'Saving…' : 'Save') + '</button>' +
      '<button type="button" class="big" data-act="pos-up-cancel"' + off + '>Not now</button></div></section>';
  }
  function promoHtml(ctx, promo) {
    var esc = ctx.esc;
    var off = busyId || (form && form.busy) ? ' disabled' : '';
    var id = ' data-id="' + esc(promo.id) + '"';
    return '<div class="sda-rule' + (promo.state === 'live' ? '' : ' off') + '"><div class="sda-rule-top"><span><strong>' + esc(promo.name) + '</strong>' +
      '<small>' + esc(promo.words || '') + '</small><small>' + esc(STATES[promo.state] || '') + '</small></span>' +
      (mayChange(promo) ? '<span class="sda-acts"><button type="button" class="big" data-act="pos-up-edit"' + id + off + '>Change</button>' +
        '<button type="button" class="big" data-act="pos-up-toggle"' + id + off + '>' + (busyId === promo.id ? 'Saving…' : promo.active ? 'Turn off' : 'Turn on') + '</button></span>'
        : '<span class="meta">Only an owner changes this one.</span>') + '</div></div>';
  }

  function card(ctx) {
    load(ctx);
    if (!ready()) return '';
    var promos = list.body.promos || [];
    return '<details class="card sda"' + (cardOpen ? ' open' : '') + '><summary data-act="pos-up-open">Upgrade promotions</summary><div class="sda-body">' +
      '<p class="meta">A promotion takes money off the upgrade fee, keeps the old price for 1 or 2 bills, or both. Staff pick it when they upgrade a student, and they can use it only while it runs. An upgrade that is already saved does not change.</p>' +
      (form ? formHtml(ctx) : '<button type="button" class="big" data-act="pos-up-new">Add a promotion</button>') +
      (promos.length ? promos.map(function (promo) { return promoHtml(ctx, promo); }).join('') : '<p class="meta">No promotion is set up yet.</p>') + '</div></details>';
  }

  function send(ctx, body, done) {
    ctx.api('/v1/upgrade-promos', { method: 'POST', body: body }).then(function (res) {
      var ok = !!(res && res.ok && res.body && res.body.saved === true);
      if (ok && list) { list.body = res.body; list.state = 'ready'; list.at = Date.now(); }
      done(ok, res);
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    act = String(act || '');
    if (act.indexOf('pos-up-') !== 0) return false;
    // The browser opens and closes the card by itself. This only remembers it for the next draw.
    if (act === 'pos-up-open') { cardOpen = !cardOpen; return true; }
    if (!ready()) return true;
    take();
    var id = el && el.getAttribute ? el.getAttribute('data-id') : null;
    if (act === 'pos-up-new') { form = blank(); ctx.render(); return true; }
    if (act === 'pos-up-cancel') { if (!(form && form.busy)) form = null; ctx.render(); return true; }
    if (act === 'pos-up-edit') {
      var promo = promoOf(id);
      if (promo && mayChange(promo)) form = formOf(promo);
      ctx.render();
      return true;
    }
    if (act === 'pos-up-toggle') {
      var row = promoOf(id);
      if (!row || !mayChange(row) || busyId) return true;
      busyId = row.id;
      ctx.render();
      send(ctx, { id: row.id, name: row.name, programs: row.programs, feeOffCents: row.feeOffCents, monthsOff: row.monthsOff, startsOn: row.startsOn, endsOn: row.endsOn, active: !row.active }, function (ok, res) {
        busyId = '';
        if (ok) ctx.toast('ok', row.active ? 'Turned off.' : 'Turned on.');
        else { ctx.toast('bad', silent(res) ? 'The connection dropped. Look at the list before you try again.' : said(res, 'Not saved. Nothing was changed.')); load(ctx, true); }
      });
      return true;
    }
    if (act === 'pos-up-save') {
      if (!form || form.busy) return true;
      var mine = form;
      var made = bodyOf(mine);
      if (made.error) { mine.message = made.error; ctx.render(); return true; }
      mine.busy = true;
      mine.message = '';
      ctx.render();
      send(ctx, made.body, function (ok, res) {
        mine.busy = false;
        if (ok) { if (form === mine) form = null; ctx.toast('ok', 'Saved.'); return; }
        // A new promotion sent twice would be two promotions.
        if (silent(res)) { mine.message = 'The connection dropped, so it may or may not be saved. Look for it in the list below before you save again.'; load(ctx, true); }
        else mine.message = said(res, 'Not saved. Nothing was changed.');
      });
      return true;
    }
    return true;
  }

  /** Typing keeps its place: nothing is drawn again. */
  function onInput() { take(); return false; }

  /** Another person signed in. */
  function reset() { list = null; cardOpen = false; form = null; busyId = ''; }

  root.CrmUpgradePromoAdmin = { card: card, handle: handle, onInput: onInput, reset: reset };
})(typeof globalThis !== 'undefined' ? globalThis : this);
