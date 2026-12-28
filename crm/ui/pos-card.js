/**
 * The card form at the register, for a card that is not saved yet.
 *
 * The number goes from these boxes straight to Authorize.net, which gives back a token that works
 * once. The number is never sent to our server, never kept, and never written down here: it is in
 * the boxes and nowhere else. pos-desk.js decides when to charge. This file only asks for the card.
 */
(function (root) {
  'use strict';

  var FIELDS = ['pc-name', 'pc-email', 'pc-num', 'pc-exp', 'pc-cvv', 'pc-save'];
  /** { school, state: 'loading' | 'ready' | 'error', form, message } */
  var setup = null;
  var problems = {};
  /** What was in the boxes, held for the moment between two draws of the page. */
  var kept = null;

  function box(id) { return typeof document !== 'undefined' && document.getElementById ? document.getElementById(id) : null; }
  function value(id) { var el = box(id); return el ? String(el.value || '') : ''; }
  function digits(text) { return String(text || '').replace(/\D/g, ''); }

  function brandOf(num) {
    if (/^4/.test(num)) return 'Visa';
    if (/^3[47]/.test(num)) return 'American Express';
    if (/^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/.test(num)) return 'Mastercard';
    if (/^(6011|65|64[4-9])/.test(num)) return 'Discover';
    return '';
  }

  function luhn(num) {
    var sum = 0;
    for (var i = 0; i < num.length; i += 1) {
      var n = Number(num[num.length - 1 - i]);
      if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
      sum += n;
    }
    return sum % 10 === 0;
  }

  function sizeOf(num) { var brand = brandOf(num); return brand === 'American Express' ? 15 : brand ? 16 : 19; }

  function spaced(num) {
    return (brandOf(num) === 'American Express' ? [num.slice(0, 4), num.slice(4, 10), num.slice(10)] : num.match(/.{1,4}/g) || []).filter(Boolean).join(' ');
  }

  /** 1229, 12/29, 12/2029, 1/29, and 12 - 29 are all the same date. Null when it is not one yet. */
  function dateOf(text) {
    var raw = String(text || '').trim();
    var parts = raw.split(/[^\d]+/).filter(Boolean);
    var all = digits(raw);
    var month = parts.length > 1 ? parts[0] : all.slice(0, 2);
    var year = parts.length > 1 ? parts[1] : all.slice(2);
    if (!month || (year.length !== 2 && year.length !== 4)) return null;
    var out = { month: Number(month), year: Number(year.length === 2 ? '20' + year : year) };
    return out.month >= 1 && out.month <= 12 && out.year >= 2000 && out.year < 2100 ? out : null;
  }

  function gone(date) {
    var now = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
    return date.year + '-' + String(date.month).padStart(2, '0') < now;
  }

  /** The slash goes in by itself. A digit taken away never brings it back. */
  function dateText(text, erasing) {
    var raw = String(text || '');
    if (/[^\d]/.test(raw)) {
      var parts = raw.split(/[^\d]+/);
      if (!parts[0]) return '';
      var month = parts[0].length === 1 && Number(parts[0]) > 0 ? '0' + parts[0] : parts[0].slice(0, 2);
      return erasing && !parts[1] ? parts[0] : month + '/' + (parts[1] || '').slice(0, 4);
    }
    var all = digits(raw).slice(0, 6);
    if (all.length === 1 && Number(all) > 1 && !erasing) all = '0' + all;
    if (all.length < 2 || (all.length === 2 && erasing)) return all;
    return all.slice(0, 2) + '/' + all.slice(2);
  }

  /**
   * A card number in a box that is not for one, typed or swiped. Those boxes go to our server. Keep in
   * step with holdsCardNumber in crm/src/card-guard.ts.
   */
  function holds(text) {
    var flat = String(text || '').replace(/[\s.-]+/g, ' ');
    if (/%?B[\d ]{12,23}\^|;\d{12,19}=|\d{16}/i.test(flat)) return true;
    return (flat.match(/\d+(?: \d+)*/g) || []).some(function (run) {
      return run.split(' ').some(function (_part, from, parts) {
        for (var to = from, all = '', years = true; to < parts.length; to += 1) {
          all += parts[to];
          // Years in a row, such as the years of a title, are not a card number.
          years = years && /^(199\d|20[0-3]\d)$/.test(parts[to]);
          if (!years && /^[2-6](?:\d{12,15}|\d{18})$/.test(all) && luhn(all)) return true;
        }
        return false;
      });
    });
  }

  /** "Visa ending 1234" once the number is in, else "a new card". The page and the button say the same. */
  function name() {
    var num = digits(value('pc-num') || (kept && kept.values['pc-num']) || '');
    var brand = brandOf(num);
    return num.length >= 13 && luhn(num) ? (brand || 'Card') + ' ending ' + num.slice(-4) : 'a new card';
  }

  function say(id, text) {
    problems[id] = text || '';
    var el = box(id + '-err');
    if (el) el.textContent = text || '';
    var field = box(id);
    if (field && field.setAttribute) field.setAttribute('aria-invalid', text ? 'true' : 'false');
  }

  /* ---- the form ---- */

  /** staff.js draws the whole page again on every tap. What was typed goes back in the new boxes right after. */
  function keep() {
    var now = { values: {}, save: false, focus: '', any: false };
    FIELDS.forEach(function (id) {
      var el = box(id);
      if (!el) return;
      now.values[id] = id === 'pc-save' ? '' : String(el.value || '');
      if (id === 'pc-save') now.save = !!el.checked;
      if (now.values[id] || (id === 'pc-save' && now.save)) now.any = true;
      if (document.activeElement === el) now.focus = id;
    });
    if (now.any || (now.focus && !kept)) kept = now;
    if (!kept) return;
    var mine = kept;
    Promise.resolve().then(function () {
      if (kept !== mine) return;
      kept = null;
      FIELDS.forEach(function (id) {
        var el = box(id);
        if (!el) return;
        if (id === 'pc-save') el.checked = mine.save;
        else if (mine.values[id] != null && !(id === 'pc-name' && !mine.values[id])) el.value = mine.values[id];
      });
      showNumber();
      var focus = mine.focus && box(mine.focus);
      if (focus && focus.focus) focus.focus({ preventScroll: true });
    });
  }

  function clear() {
    kept = null;
    problems = {};
    FIELDS.forEach(function (id) {
      var el = box(id);
      if (!el) return;
      if (id === 'pc-save') el.checked = false; else el.value = '';
    });
  }

  /** The buyer's name and email again, after their card was taken out of the form. */
  function fill(walkIn) {
    kept = { values: { 'pc-name': walkIn.name || '', 'pc-email': walkIn.email || '' }, save: false, focus: '' };
    ['pc-name', 'pc-email'].forEach(function (id) { if (box(id)) box(id).value = kept.values[id]; });
  }

  function field(ctx, id, label, attrs) {
    var esc = ctx.esc;
    var wrong = problems[id] || '';
    return '<label class="pc-field ' + id + '">' + esc(label) + '<input id="' + id + '" autocomplete="off" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" aria-describedby="' + id + '-err" aria-invalid="' + (wrong ? 'true' : 'false') + '" ' + attrs + '>' +
      (id === 'pc-num' ? '<span class="pc-brand" id="pc-brand" aria-live="polite"></span>' : '') +
      '<span class="pc-err" id="' + id + '-err" role="alert">' + esc(wrong) + '</span></label>';
  }

  /** `ask`: { school, walkIn, name, offerSave, busy } */
  function html(ctx, ask) {
    load(ctx, ask.school);
    if (setup.state === 'error') {
      return '<div class="pos-newcard"><p class="note" role="alert">' + ctx.esc(setup.message) + ' <button type="button" class="textbtn" data-act="pos-card-retry">Try again</button></p></div>';
    }
    keep();
    var stop = ask.busy ? ' disabled' : '';
    return '<div class="pos-newcard" role="group" aria-label="New card">' +
      (ask.walkIn ? '<div class="pc-row">' + field(ctx, 'pc-name', 'Name', 'maxlength="80" value="' + ctx.esc(ask.name || '') + '"' + stop) +
        field(ctx, 'pc-email', 'Email for the receipt', 'type="email" inputmode="email" autocapitalize="none" maxlength="200" placeholder="Optional"' + stop) + '</div>' : '') +
      field(ctx, 'pc-num', 'Card number', 'inputmode="numeric" maxlength="23" placeholder="1234 1234 1234 1234"' + stop) +
      '<div class="pc-row">' + field(ctx, 'pc-exp', 'Expires', 'inputmode="numeric" maxlength="9" placeholder="MM/YY"' + stop) +
      field(ctx, 'pc-cvv', 'Security code', 'inputmode="numeric" maxlength="4" placeholder="3 or 4 digits"' + stop) + '</div>' +
      (ask.offerSave ? '<label class="check pc-save"><input type="checkbox" id="pc-save"' + stop + '> Save this card for the family</label>' : '') +
      '<p class="meta">' + (setup.state === 'loading' ? 'Getting the card form ready. You can start typing.' : 'The number goes straight to the card company. It is not kept here.') + '</p></div>';
  }

  /* ---- getting ready ---- */

  function script(environment) {
    return new Promise(function (resolve, reject) {
      var failed = function () { reject(new Error('The secure card form did not load. Check the connection and try again.')); };
      if (root.Accept && typeof root.Accept.dispatchData === 'function' && root.Accept.__lvlupEnv === environment) { resolve(root.Accept); return; }
      // The same script tag as the card form on a profile, so the two never load it over each other.
      var old = document.getElementById('accept-js-staff');
      if (old) old.parentNode.removeChild(old);
      var tag = document.createElement('script');
      tag.id = 'accept-js-staff';
      tag.charset = 'utf-8';
      tag.src = environment === 'live' ? 'https://js.authorize.net/v1/Accept.js' : 'https://jstest.authorize.net/v1/Accept.js';
      tag.onerror = failed;
      tag.onload = function () {
        // Authorize.net first puts a stand-in there, and a moment later the real one.
        var first = root.Accept && root.Accept.dispatchData;
        var tries = 0;
        (function look() {
          if (root.Accept && root.Accept.dispatchData !== first) { root.Accept.__lvlupEnv = environment; resolve(root.Accept); return; }
          if ((tries += 1) > 100) { failed(); return; }
          setTimeout(look, 100);
        })();
      };
      document.head.appendChild(tag);
    });
  }

  function load(ctx, school) {
    if (setup && setup.school === school) return;
    var mine = setup = { school: school, state: 'loading', form: null, message: '' };
    mine.ready = ctx.api('/v1/pos/categories?locationId=' + encodeURIComponent(school) + '&cardForm=1').then(function (res) {
      var form = res && res.ok && res.body && res.body.cardForm;
      if (!form || !form.ready) throw new Error((form && form.message) || 'The card form did not load.');
      mine.form = form;
      return script(form.environment);
    }).then(function (accept) { mine.state = 'ready'; return accept; });
    mine.ready.then(function () { if (setup === mine && ctx.render) ctx.render(); }, function (err) {
      mine.state = 'error';
      mine.message = err.message;
      if (setup === mine && ctx.render) ctx.render();
    });
  }

  /* ---- the card itself ---- */

  var NOT_HERE = 'Type the card number in the Card number box.';

  /** Every box, checked. The first one that is wrong is where the typing goes next. */
  function check() {
    var num = digits(value('pc-num'));
    var date = dateOf(value('pc-exp'));
    var code = digits(value('pc-cvv'));
    var amex = brandOf(num) === 'American Express';
    var email = value('pc-email').trim();
    say('pc-name', holds(value('pc-name')) ? NOT_HERE : box('pc-name') && !value('pc-name').trim() ? 'Type the name of whoever is paying.' : '');
    say('pc-email', holds(email) ? NOT_HERE : email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? 'That email does not look right. Fix it, or leave it blank.' : '');
    say('pc-num', !num ? 'Type the card number.' : num.length < 13 || !luhn(num) ? 'That card number is not right. Check it.' : '');
    say('pc-exp', !date ? 'Type the date like 12/29.' : gone(date) ? 'That card has expired.' : '');
    say('pc-cvv', code.length !== (amex ? 4 : 3) ? (amex ? 'Type the 4 digits on the front.' : 'Type the 3 digits on the back.') : '');
    var wrong = FIELDS.filter(function (id) { return problems[id]; })[0];
    var el = wrong && box(wrong);
    if (el && el.focus) el.focus();
    return !wrong;
  }

  /** What Authorize.net says about a box, under that box. */
  var THEIR_WORDS = {
    E_WC_05: ['pc-num', 'That card number is not right. Check it.'], E_WC_06: ['pc-exp', 'That month is not right.'], E_WC_07: ['pc-exp', 'That year is not right.'],
    E_WC_08: ['pc-exp', 'That card has expired.'], E_WC_15: ['pc-cvv', 'That security code is not right.'],
  };

  function token(accept, secure) {
    return new Promise(function (resolve, reject) {
      var late = setTimeout(function () { reject(new Error('The card company did not answer. Check the connection and try again.')); }, 25000);
      accept.dispatchData(secure, function (res) {
        clearTimeout(late);
        var said = res && res.messages && res.messages.resultCode === 'Error' && ((res.messages.message || [])[0] || {});
        var known = said && THEIR_WORDS[said.code];
        if (known) say(known[0], known[1]);
        if (said || !res || !res.opaqueData) { reject(new Error(known ? known[1] : (said && said.text) || 'The card could not be read. Try again.')); return; }
        resolve({ dataDescriptor: res.opaqueData.dataDescriptor, dataValue: res.opaqueData.dataValue });
      });
    });
  }

  /**
   * The typed card as something that can be charged once. Resolves to { opaqueData, card, walkIn, save }.
   * To keep the card too, a second token is made, because each works one time.
   */
  function read() {
    var mine = setup;
    var num = digits(value('pc-num'));
    var date = dateOf(value('pc-exp'));
    // All of it is read now. The page is drawn again while the card company answers, with new, empty boxes.
    var code = digits(value('pc-cvv'));
    var keepIt = !!(box('pc-save') && box('pc-save').checked);
    var out = {
      card: { brand: brandOf(num), last4: num.slice(-4) }, name: name(),
      walkIn: box('pc-name') ? { name: value('pc-name').trim(), email: value('pc-email').trim() } : null,
      save: null,
    };
    var secure = function () {
      return {
        authData: { clientKey: mine.form.clientKey, apiLoginID: mine.form.apiLoginId },
        cardData: { cardNumber: num, month: String(date.month).padStart(2, '0'), year: String(date.year), cardCode: code },
      };
    };
    return mine.ready.then(function (accept) {
      return token(accept, secure()).then(function (first) {
        out.opaqueData = first;
        if (!keepIt) return out;
        return token(accept, secure()).then(function (second) {
          out.save = { opaqueData: second, expMonth: date.month, expYear: date.year };
          return out;
        });
      });
    });
  }

  function showNumber() {
    var num = digits(value('pc-num'));
    var brand = box('pc-brand');
    if (brand) brand.textContent = brandOf(num).replace('American Express', 'Amex');
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    var words = name();
    Array.prototype.forEach.call(document.querySelectorAll('[data-pc-name]'), function (el) { el.textContent = words; });
  }

  /** The charge button stays at the bottom of the cart, over whatever is under it. The box being typed in, and what is said under it, is never there. */
  function reveal(el) {
    var cart = el.closest && el.closest('.pos-cart');
    if (!cart || !el.scrollIntoView) return;
    var button = cart.querySelector('.big.primary');
    var at = el.getBoundingClientRect();
    var low = Math.min(cart.getBoundingClientRect().bottom, button ? button.getBoundingClientRect().top : Infinity);
    if (at.bottom + 40 > low || at.top < cart.getBoundingClientRect().top + 120) el.scrollIntoView({ block: 'center' });
  }

  function next(from, to) {
    var el = box(to);
    if (el && el.focus && document.activeElement === from) el.focus();
  }

  /** True when the box was one of these. The page is not drawn again while a card is typed. */
  function onInput(event) {
    var el = event && event.target;
    var id = el ? el.id : '';
    if (FIELDS.indexOf(id) < 0) return false;
    if (problems[id]) say(id, '');
    if ((id === 'pc-name' || id === 'pc-email') && holds(el.value)) say(id, NOT_HERE);
    var erasing = /^delete/.test(String(event.inputType || ''));
    if (id === 'pc-num') {
      var typed = String(el.value || '');
      var before = digits(typed.slice(0, el.selectionStart == null ? typed.length : el.selectionStart)).length;
      var num = digits(typed);
      num = num.slice(0, sizeOf(num));
      el.value = spaced(num);
      if (before < num.length && el.setSelectionRange) {
        for (var at = 0, seen = 0; at < el.value.length && seen < before; at += 1) if (/\d/.test(el.value[at])) seen += 1;
        el.setSelectionRange(at, at);
      }
      showNumber();
      if (!erasing && num.length === sizeOf(num)) {
        if (luhn(num)) next(el, 'pc-exp'); else say('pc-num', 'That card number is not right. Check it.');
      }
    } else if (id === 'pc-exp') {
      el.value = dateText(el.value, erasing);
      var date = dateOf(el.value);
      // 12/20 may be the start of 12/2029, so only a date that can still be used moves on.
      if (!erasing && date && !gone(date)) next(el, 'pc-cvv');
    } else if (id === 'pc-cvv') el.value = digits(el.value).slice(0, 4);
    return true;
  }

  function handle(act, el, ctx) {
    if (act !== 'pos-card-retry') return false;
    setup = null;
    if (ctx && ctx.render) ctx.render();
    return true;
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('focusin', function (event) { if (event.target && FIELDS.indexOf(event.target.id) >= 0) reveal(event.target); });
  }

  root.CrmPosCard = { html: html, handle: handle, onInput: onInput, check: check, read: read, clear: clear, fill: fill, holds: holds, reveal: reveal, name: name };
})(typeof globalThis !== 'undefined' ? globalThis : this);
