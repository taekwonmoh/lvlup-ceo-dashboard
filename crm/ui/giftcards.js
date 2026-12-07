/* Gift cards for the CRM preview. Staff issue a code for any amount; it keeps a
 * reusable balance that can be applied to events, private lessons, or
 * merchandise. The family can open the code on their phone (gift.html) to see
 * the balance and apply it. Sample preview only — dry run, nothing is charged.
 *
 * Cards live in this browser (localStorage). The staff desk and the phone page
 * are the same origin here, so a card issued at the desk is visible on the phone
 * in the same browser. A real build would keep cards on the CRM backend so the
 * code works across devices. */
(function (root) {
  'use strict';

  var STORAGE_KEY = 'lvlupGiftCardsV1';
  var CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous 0/O/1/I
  var USES = ['Event', 'Private lesson', 'Merchandise'];

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(cents) { return '$' + (Math.round(cents) / 100).toFixed(2); }

  var BRANDS = ['LVLUP', 'GO NINJA'];
  function normalizeBrand(b) { return (b === 'GO NINJA' || b === 'goninja' || b === 'Go Ninja') ? 'GO NINJA' : 'LVLUP'; }
  // Brand logo for the gift surfaces. Served from the repo images folder (works
  // from the preview pages and the staff desk). `white` for dark backgrounds.
  function brandLogo(brand, white) {
    var go = normalizeBrand(brand) === 'GO NINJA';
    var file = go ? (white ? 'goninja-logo-white.png' : 'goninja-logo.png') : (white ? 'lvlup-logo-white.png' : 'lvlup-logo.png');
    return '<img src="../../images/' + file + '" alt="' + (go ? 'Go Ninja' : 'LVLUP Martial Arts') + '" class="gc-logo' + (white ? ' on-dark' : '') + '">';
  }
  function brandChips(current, attr) {
    return '<div class="gc-brandpick">' + BRANDS.map(function (b) {
      return '<button type="button" class="gc-brandbtn' + (normalizeBrand(current) === b ? ' on' : '') + '" data-' + attr + '="brand" data-v="' + b + '">' + (b === 'GO NINJA' ? 'Go Ninja' : 'LVLUP') + '</button>';
    }).join('') + '</div>';
  }

  // "$50", "50", "50.00" → cents. Returns NaN when it isn't a positive amount.
  function parseAmount(str) {
    var n = Number(String(str == null ? '' : str).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(n) || n <= 0) return NaN;
    return Math.round(n * 100);
  }

  // Pure: how much a card can cover and what's left after.
  function redeemAmount(balanceCents, requestCents) {
    var applied = Math.max(0, Math.min(balanceCents, requestCents));
    return { applied: applied, remaining: balanceCents - applied };
  }

  function randCode() {
    function block() {
      var s = '';
      for (var i = 0; i < 4; i++) s += CODE_ALPHABET.charAt(Math.floor(Math.random() * CODE_ALPHABET.length));
      return s;
    }
    return 'GIFT-' + block() + '-' + block();
  }
  function normalizeCode(code) { return String(code || '').trim().toUpperCase(); }

  function load() {
    try { var raw = localStorage.getItem(STORAGE_KEY); return raw ? JSON.parse(raw) : []; } catch (e) { return []; }
  }
  function save(cards) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cards)); } catch (e) { /* private mode */ }
  }
  // Live wiring: when the staff desk is in live mode it passes an api fn via
  // configure(); issue/redeem then go to the real gift-card backend (gated by
  // GIFT_CARDS_ENABLED), and the list reads from the server. Demo mode is unchanged.
  var apiFn = null;
  var isLive = false;
  var serverCards = null; // cached GET /v1/giftcards result in live mode
  function configure(ctx) {
    apiFn = ctx && ctx.api ? ctx.api : null;
    isLive = !!(ctx && ctx.live && apiFn);
  }
  function refreshServer() {
    if (!isLive || !apiFn) return;
    apiFn('/v1/giftcards').then(function (res) {
      if (res && res.ok && res.body && res.body.cards) { serverCards = res.body.cards; renderDesk(); }
    });
  }

  function list() {
    if (isLive && serverCards) return serverCards.slice();
    return load().slice().sort(function (a, b) { return (b.issuedAt || 0) - (a.issuedAt || 0); });
  }
  function lookup(code) {
    var c = normalizeCode(code);
    return load().filter(function (card) { return card.code === c; })[0] || null;
  }

  function issue(input) {
    input = input || {};
    var cents = typeof input.amountCents === 'number' ? input.amountCents : parseAmount(input.amount);
    if (!Number.isFinite(cents) || cents <= 0) return { error: 'Enter a dollar amount.' };
    var cards = load();
    var code;
    do { code = randCode(); } while (cards.some(function (c) { return c.code === code; }));
    var now = Date.now();
    var card = {
      code: code,
      amountCents: cents,
      balanceCents: cents,
      recipient: String(input.recipient || '').trim(),
      note: String(input.note || '').trim(),
      from: String(input.from || '').trim(),
      email: String(input.email || '').trim(),
      brand: normalizeBrand(input.brand),
      issuedAt: now,
      history: [{ on: now, kind: 'issued', amountCents: cents, memo: 'Issued' }],
    };
    cards.push(card);
    save(cards);
    return { card: card };
  }

  function redeem(code, requestCents, use) {
    var cards = load();
    var c = normalizeCode(code);
    var card = cards.filter(function (x) { return x.code === c; })[0];
    if (!card) return { error: 'No gift card with that code.' };
    if (card.balanceCents <= 0) return { error: 'This card has no balance left.' };
    var r = redeemAmount(card.balanceCents, requestCents);
    if (r.applied <= 0) return { error: 'Enter an amount to apply.' };
    card.balanceCents = r.remaining;
    card.history.push({ on: Date.now(), kind: 'redeemed', amountCents: -r.applied, memo: use || 'Applied' });
    save(cards);
    return { applied: r.applied, remaining: r.remaining, card: card };
  }

  function voidCard(code) {
    var cards = load();
    var c = normalizeCode(code);
    var card = cards.filter(function (x) { return x.code === c; })[0];
    if (!card) return { error: 'No gift card with that code.' };
    if (card.status === 'void') return { error: 'This card is already void.' };
    card.status = 'void';
    card.history.push({ on: Date.now(), kind: 'void', amountCents: 0, memo: 'Voided' });
    save(cards);
    return { card: card };
  }

  function giftUrl(code) {
    var base = location.pathname.replace(/[^/]*$/, 'gift.html');
    return location.origin + base + '#' + normalizeCode(code);
  }

  // ─────────────────────────── Front-desk modal ───────────────────────────
  var deskState = null;
  function openDesk() {
    deskState = { tab: 'issue', brand: 'LVLUP', amount: '', recipient: '', note: '', issued: null, redeemFor: '' };
    var host = document.getElementById('gc-desk-root');
    if (!host) { host = document.createElement('div'); host.id = 'gc-desk-root'; document.body.appendChild(host); }
    renderDesk();
    if (isLive) refreshServer();
    document.addEventListener('keydown', escClose);
  }
  function closeDesk() {
    var host = document.getElementById('gc-desk-root');
    if (host) host.remove();
    document.removeEventListener('keydown', escClose);
    deskState = null;
  }
  function escClose(e) { if (e.key === 'Escape') closeDesk(); }

  function deskBody() {
    var s = deskState, h = '';
    h += '<div class="gc-tabs"><button type="button" class="gc-tab' + (s.tab === 'issue' ? ' on' : '') + '" data-gc="tab" data-v="issue">Issue a card</button>' +
      '<button type="button" class="gc-tab' + (s.tab === 'cards' ? ' on' : '') + '" data-gc="tab" data-v="cards">Cards &amp; balances</button></div>';
    if (s.tab === 'issue') {
      if (s.issued) {
        var url = giftUrl(s.issued.code);
        var qrSrc = 'https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=10&data=' + encodeURIComponent(url);
        h += '<div class="gc-issued"><div class="gc-issued-logo">' + brandLogo(s.issued.brand) + '</div>' +
          '<div class="gc-issued-amt">' + money(s.issued.amountCents) + ' gift card</div>' +
          '<div class="gc-code">' + esc(s.issued.code) + '</div>' +
          (s.issued.recipient ? '<div class="gc-meta">For ' + esc(s.issued.recipient) + '</div>' : '') +
          '<div class="gc-qr"><img class="gc-qr-img" data-gc="qrimg" src="' + esc(qrSrc) + '" alt="Gift card QR"></div>' +
          '<p class="gc-hint">Hand them the code, or have them scan this to open the balance on their phone.</p>' +
          '<a class="gc-link" href="' + esc(url) + '" target="_blank" rel="noopener">Open it here to preview →</a>' +
          '<button type="button" class="gc-btn ghost" data-gc="issue-another">Issue another</button></div>';
      } else {
        h += '<div class="gc-pick-label">Which brand?</div>' + brandChips(s.brand, 'gc') +
          '<label class="gc-field"><span>Amount</span><input type="text" data-gc="amount" value="' + esc(s.amount) + '" inputmode="decimal" placeholder="$50"></label>' +
          '<label class="gc-field"><span>Recipient <em>(optional)</em></span><input type="text" data-gc="recipient" value="' + esc(s.recipient) + '" placeholder="Who it’s for"></label>' +
          '<label class="gc-field"><span>Note <em>(optional)</em></span><input type="text" data-gc="note" value="' + esc(s.note) + '" placeholder="Happy birthday!"></label>' +
          (s.error ? '<div class="gc-error">' + esc(s.error) + '</div>' : '') +
          '<button type="button" class="gc-btn primary" data-gc="issue">Issue gift card</button>' +
          '<p class="gc-sandbox">Sample preview — no money moves. The code keeps a reusable balance for events, private lessons, or merch.</p>';
      }
    } else {
      var cards = list();
      if (!cards.length) h += '<p class="gc-empty">No gift cards issued yet.</p>';
      cards.forEach(function (card) {
        var isVoid = card.status === 'void';
        h += '<div class="gc-row' + (isVoid ? ' gc-row-void' : '') + '"><div class="gc-row-main"><div class="gc-row-code">' + esc(card.code) + (isVoid ? ' <span class="gc-void-tag">Void</span>' : '') + '</div>' +
          '<div class="gc-meta">' + (card.recipient ? esc(card.recipient) + ' · ' : '') + money(card.amountCents) + ' issued</div></div>' +
          '<div class="gc-row-bal">' + money(card.balanceCents) + '<small>left</small></div>' +
          (isVoid
            ? ''
            : '<button type="button" class="gc-btn small" data-gc="redeem-open" data-code="' + esc(card.code) + '">Apply</button>' +
              '<button type="button" class="gc-btn small ghost" data-gc="void-open" data-code="' + esc(card.code) + '">Void</button>') +
          '</div>';
        if (s.redeemOpen === card.code && !isVoid) {
          h += '<div class="gc-redeem"><label class="gc-field"><span>Apply amount</span><input type="text" data-gc="redeem-amt" value="' + esc(s.redeemAmt || '') + '" inputmode="decimal" placeholder="$25"></label>' +
            '<label class="gc-field"><span>For</span><select data-gc="redeem-for">' + USES.map(function (u) { return '<option' + (s.redeemFor === u ? ' selected' : '') + '>' + esc(u) + '</option>'; }).join('') + '</select></label>' +
            (s.redeemError ? '<div class="gc-error">' + esc(s.redeemError) + '</div>' : '') +
            (s.redeemOk ? '<div class="gc-ok">Applied ' + esc(s.redeemOk) + '. Nothing was charged.</div>' : '') +
            '<button type="button" class="gc-btn primary" data-gc="redeem-do" data-code="' + esc(card.code) + '">Apply to a purchase</button></div>';
        }
        if (s.voidOpen === card.code && !isVoid) {
          h += '<div class="gc-redeem"><div class="gc-meta">Void this card? It keeps its balance on record but can no longer be redeemed. Nothing is deleted.</div>' +
            (s.voidError ? '<div class="gc-error">' + esc(s.voidError) + '</div>' : '') +
            '<button type="button" class="gc-btn primary" data-gc="void-do" data-code="' + esc(card.code) + '">Void card</button></div>';
        }
      });
    }
    return h;
  }

  function renderDesk() {
    var host = document.getElementById('gc-desk-root');
    if (!host) return;
    host.innerHTML = '<div class="gc-overlay" data-gc="overlay"><div class="gc-sheet" role="dialog" aria-label="Gift cards">' +
      '<div class="gc-head"><div><h2>🎁 Gift cards</h2><p>Issue a code for any amount. Reusable balance.</p></div>' +
      '<button type="button" class="gc-x" data-gc="close" aria-label="Close">×</button></div>' +
      '<div class="gc-scroll">' + deskBody() + '</div></div></div>';
    var overlay = host.querySelector('[data-gc="overlay"]');
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeDesk(); });
    host.querySelectorAll('[data-gc]').forEach(function (el) {
      var act = el.getAttribute('data-gc');
      if (act === 'close') el.addEventListener('click', closeDesk);
      else if (act === 'overlay') { /* handled above */ }
      else if (act === 'tab') el.addEventListener('click', function () { deskState.tab = el.getAttribute('data-v'); deskState.error = ''; renderDesk(); });
      else if (act === 'amount') el.addEventListener('input', function () { deskState.amount = el.value; });
      else if (act === 'recipient') el.addEventListener('input', function () { deskState.recipient = el.value; });
      else if (act === 'note') el.addEventListener('input', function () { deskState.note = el.value; });
      else if (act === 'brand') el.addEventListener('click', function () { deskState.brand = el.getAttribute('data-v'); renderDesk(); });
      else if (act === 'issue') el.addEventListener('click', function () {
        if (isLive && apiFn) {
          var cents = parseAmount(deskState.amount);
          if (!Number.isFinite(cents) || cents <= 0) { deskState.error = 'Enter a dollar amount.'; renderDesk(); return; }
          apiFn('/v1/giftcards', { method: 'POST', body: { amountCents: cents, brand: deskState.brand, recipient: deskState.recipient, note: deskState.note } }).then(function (res) {
            if (res.offline) { deskState.error = 'The sandbox API is offline. Nothing was issued.'; renderDesk(); return; }
            if (res.body && res.body.disabled) { deskState.error = 'Gift cards are gated off (GIFT_CARDS_ENABLED=0). Nothing was issued.'; renderDesk(); return; }
            if (!res.ok || !res.body || !res.body.card) { deskState.error = (res.body && res.body.error && res.body.error.message) || 'Could not issue the card.'; renderDesk(); return; }
            deskState.issued = res.body.card; deskState.error = ''; refreshServer(); renderDesk();
          });
          return;
        }
        var res = issue({ amount: deskState.amount, recipient: deskState.recipient, note: deskState.note, brand: deskState.brand });
        if (res.error) { deskState.error = res.error; renderDesk(); return; }
        deskState.issued = res.card; deskState.error = ''; renderDesk();
      });
      else if (act === 'issue-another') el.addEventListener('click', function () { deskState.issued = null; deskState.amount = ''; deskState.recipient = ''; deskState.note = ''; renderDesk(); });
      else if (act === 'qrimg') el.addEventListener('error', function () { var box = el.parentNode; if (box) box.innerHTML = '<div class="gc-qr-fallback">Scan needs internet. Use the code.</div>'; });
      else if (act === 'redeem-open') el.addEventListener('click', function () { var code = el.getAttribute('data-code'); deskState.redeemOpen = deskState.redeemOpen === code ? '' : code; deskState.redeemAmt = ''; deskState.redeemError = ''; deskState.redeemOk = ''; deskState.redeemFor = USES[0]; renderDesk(); });
      else if (act === 'redeem-amt') el.addEventListener('input', function () { deskState.redeemAmt = el.value; });
      else if (act === 'redeem-for') el.addEventListener('change', function () { deskState.redeemFor = el.value; });
      else if (act === 'redeem-do') el.addEventListener('click', function () {
        var code = el.getAttribute('data-code');
        var cents = parseAmount(deskState.redeemAmt);
        if (!Number.isFinite(cents)) { deskState.redeemError = 'Enter an amount.'; deskState.redeemOk = ''; renderDesk(); return; }
        if (isLive && apiFn) {
          apiFn('/v1/giftcards/' + encodeURIComponent(normalizeCode(code)) + '/redeem', { method: 'POST', body: { amountCents: cents, use: deskState.redeemFor || USES[0] } }).then(function (res) {
            if (res.offline) { deskState.redeemError = 'The sandbox API is offline. Nothing was applied.'; deskState.redeemOk = ''; renderDesk(); return; }
            if (res.body && res.body.disabled) { deskState.redeemError = 'Gift cards are gated off (GIFT_CARDS_ENABLED=0). Nothing was applied.'; deskState.redeemOk = ''; renderDesk(); return; }
            if (!res.ok || !res.body) { deskState.redeemError = (res.body && res.body.error && res.body.error.message) || 'Could not apply the card.'; deskState.redeemOk = ''; renderDesk(); return; }
            deskState.redeemError = ''; deskState.redeemOk = money(res.body.appliedCents) + ' (' + money(res.body.remainingCents) + ' left)'; deskState.redeemAmt = ''; refreshServer(); renderDesk();
          });
          return;
        }
        var res = redeem(code, cents, deskState.redeemFor || USES[0]);
        if (res.error) { deskState.redeemError = res.error; deskState.redeemOk = ''; renderDesk(); return; }
        deskState.redeemError = ''; deskState.redeemOk = money(res.applied) + ' (' + money(res.remaining) + ' left)'; deskState.redeemAmt = ''; renderDesk();
      });
      else if (act === 'void-open') el.addEventListener('click', function () { var code = el.getAttribute('data-code'); deskState.voidOpen = deskState.voidOpen === code ? '' : code; deskState.voidError = ''; deskState.redeemOpen = ''; renderDesk(); });
      else if (act === 'void-do') el.addEventListener('click', function () {
        var code = el.getAttribute('data-code');
        if (isLive && apiFn) {
          apiFn('/v1/giftcards/' + encodeURIComponent(normalizeCode(code)) + '/void', { method: 'POST', body: { reason: 'Voided from the desk' } }).then(function (res) {
            if (res.offline) { deskState.voidError = 'The sandbox API is offline. Nothing was voided.'; renderDesk(); return; }
            if (res.body && res.body.disabled) { deskState.voidError = 'Gift cards are gated off (GIFT_CARDS_ENABLED=0). Nothing was voided.'; renderDesk(); return; }
            if (!res.ok || !res.body) { deskState.voidError = (res.body && res.body.error && res.body.error.message) || 'Could not void the card.'; renderDesk(); return; }
            deskState.voidOpen = ''; deskState.voidError = ''; refreshServer(); renderDesk();
          });
          return;
        }
        var res = voidCard(code);
        if (res.error) { deskState.voidError = res.error; renderDesk(); return; }
        deskState.voidOpen = ''; deskState.voidError = ''; renderDesk();
      });
    });
  }

  // ─────────────────────────── Family phone page ───────────────────────────
  function mountPhone(hostId) {
    var host = document.getElementById(hostId || 'app');
    if (!host) return;
    var code = normalizeCode((location.hash || '').replace(/^#/, ''));
    renderPhone(host, { code: code, amt: '', use: USES[0], msg: '' });
  }
  function renderPhone(host, st) {
    var card = st.code ? lookup(st.code) : null;
    var h = '<div class="gcp">';
    h += '<div class="gcp-top">' + brandLogo(card ? card.brand : 'LVLUP') + '<span class="gcp-tag">Gift card</span></div>';
    if (!st.code) {
      h += '<div class="gcp-card"><h2>Enter your gift card code</h2>' + field('code', 'Code', 'text', '') +
        '<button type="button" class="gcp-submit" data-gcp="find">Check balance</button></div>';
    } else if (!card) {
      h += '<div class="gcp-card"><div class="gcp-sandbox">We couldn’t find a card with the code <b>' + esc(st.code) + '</b> in this browser. In the real app the code works on any device.</div>' +
        field('code', 'Try another code', 'text', '') + '<button type="button" class="gcp-submit" data-gcp="find">Check balance</button></div>';
    } else {
      h += '<div class="gcp-card gcp-balance"><div class="gcp-bal-logo">' + brandLogo(card.brand, true) + '</div><div class="gcp-bal-label">Balance</div><div class="gcp-bal">' + money(card.balanceCents) + '</div>' +
        '<div class="gcp-bal-sub">' + esc(card.code) + ' · ' + money(card.amountCents) + ' issued' + (card.recipient ? ' · for ' + esc(card.recipient) : '') + '</div></div>';
      if (card.balanceCents > 0) {
        h += '<div class="gcp-card"><h2>Apply it</h2><div class="gcp-sandbox small">Sandbox — nothing is charged.</div>' +
          field('amt', 'Amount to apply', 'text', st.amt) +
          '<label class="gcp-field"><span>For</span><select data-gcp="use">' + USES.map(function (u) { return '<option' + (st.use === u ? ' selected' : '') + '>' + esc(u) + '</option>'; }).join('') + '</select></label>' +
          (st.msg ? '<div class="gcp-ok">' + esc(st.msg) + '</div>' : '') +
          '<button type="button" class="gcp-submit" data-gcp="apply">Apply to a purchase</button></div>';
      } else {
        h += '<div class="gcp-card"><div class="gcp-used">This card is all used up.</div></div>';
      }
      if (card.history && card.history.length) {
        h += '<div class="gcp-card"><h2>History</h2>' + card.history.slice().reverse().map(function (x) {
          return '<div class="gcp-hist"><span>' + esc(x.memo || x.kind) + '</span><strong>' + (x.amountCents < 0 ? '−' : '') + money(Math.abs(x.amountCents)) + '</strong></div>';
        }).join('') + '</div>';
      }
    }
    h += '<p class="gcp-foot">Sample preview on staff.lvlupma.com. Not a real gift card.</p></div>';
    host.innerHTML = h;
    host.querySelectorAll('[data-gcp]').forEach(function (el) {
      var k = el.getAttribute('data-gcp');
      if (k === 'find') el.addEventListener('click', function () { var input = host.querySelector('[data-gcp="code"]'); var c = normalizeCode(input ? input.value : ''); location.hash = '#' + c; renderPhone(host, { code: c, amt: '', use: USES[0], msg: '' }); });
      else if (k === 'use') el.addEventListener('change', function () { st.use = el.value; });
      else if (k === 'amt') el.addEventListener('input', function () { st.amt = el.value; });
      else if (k === 'apply') el.addEventListener('click', function () {
        var cents = parseAmount(st.amt);
        if (!Number.isFinite(cents)) { st.msg = 'Enter an amount.'; renderPhone(host, st); return; }
        var res = redeem(st.code, cents, st.use);
        if (res.error) { st.msg = res.error; renderPhone(host, st); return; }
        renderPhone(host, { code: st.code, amt: '', use: st.use, msg: 'Applied ' + money(res.applied) + ' to ' + st.use + '. ' + money(res.remaining) + ' left.' });
      });
      else if (k === 'code') el.addEventListener('keydown', function (e) { if (e.key === 'Enter') { var c = normalizeCode(el.value); location.hash = '#' + c; renderPhone(host, { code: c, amt: '', use: USES[0], msg: '' }); } });
    });
  }
  function field(key, label, type, val) {
    return '<label class="gcp-field"><span>' + esc(label) + '</span><input type="' + type + '" data-gcp="' + key + '" value="' + esc(val) + '"></label>';
  }

  // ───────────────── Public "buy a gift card" page (gift-giver) ─────────────────
  var PRESETS = [2500, 5000, 10000, 15000];
  var buyState = null;
  function mountBuy(hostId) {
    var host = document.getElementById(hostId || 'app');
    if (!host) return;
    buyState = { step: 'form', brand: 'LVLUP', amountCents: 5000, custom: '', recipient: '', email: '', from: '', message: '', cardName: '', cardNum: '', exp: '', cvv: '', error: '', issued: null };
    renderBuy(host);
  }
  function buyAmount() {
    if (buyState.custom.trim()) { var c = parseAmount(buyState.custom); return Number.isFinite(c) ? c : NaN; }
    return buyState.amountCents;
  }
  function buyValid() {
    var s = buyState, amt = buyAmount();
    if (!Number.isFinite(amt)) return false;
    if (!s.recipient.trim() || !/.+@.+\..+/.test(s.email) || !s.from.trim()) return false;
    return !!s.cardName.trim() && s.cardNum.replace(/\D/g, '').length >= 12 && /\d{2}\s*\/\s*\d{2}/.test(s.exp) && s.cvv.replace(/\D/g, '').length >= 3;
  }
  function renderBuy(host) {
    var s = buyState;
    if (s.step === 'done' && s.issued) {
      var card = s.issued, url = giftUrl(card.code);
      var h2 = '<div class="gcb"><div class="gcp-top">' + brandLogo(card.brand) + '<span class="gcp-tag">Gift card</span></div>';
      h2 += '<div class="gcb-done"><div class="enp-check">✓</div><h1>Gift card sent!</h1>' +
        '<p>' + esc(card.from) + ' → ' + esc(card.recipient) + '</p></div>';
      h2 += '<div class="gcb-ticket"><div class="gcb-ticket-logo">' + brandLogo(card.brand, true) + '</div><div class="gcb-ticket-amt">' + money(card.amountCents) + '</div>' +
        '<div class="gcb-ticket-code">' + esc(card.code) + '</div>' +
        '<div class="gcb-ticket-row"><span>To</span><strong>' + esc(card.recipient) + '</strong></div>' +
        '<div class="gcb-ticket-row"><span>From</span><strong>' + esc(card.from) + '</strong></div>' +
        (card.note ? '<div class="gcb-ticket-msg">“' + esc(card.note) + '”</div>' : '') + '</div>';
      h2 += '<div class="gcp-ok">✓ We emailed the code to ' + esc(card.email) + ' with your note. <span class="gcb-sim">(simulated in this preview)</span></div>';
      h2 += '<a class="gcp-submit gcb-linkbtn" href="' + esc(url) + '" target="_blank" rel="noopener">Open the recipient’s gift page →</a>';
      h2 += '<button type="button" class="gcb-again" data-gcb="again">Buy another</button>';
      h2 += '<p class="gcp-foot">Sample preview. No money moved and no email was actually sent.</p></div>';
      host.innerHTML = h2;
      host.querySelector('[data-gcb="again"]').addEventListener('click', function () { mountBuy(host.id || 'app'); });
      return;
    }
    var amt = buyAmount();
    var h = '<div class="gcb"><div class="gcp-top">' + brandLogo(s.brand) + '<span class="gcp-tag">Gift card</span></div>';
    h += '<div class="gcp-card"><h2>Give the gift of training</h2><p class="gcb-lede">For classes, events, private lessons, or the Pro Shop.</p>';
    h += '<div class="gc-pick-label">Which brand?</div>' + brandChips(s.brand, 'gcb');
    h += '<div class="gcb-presets">' + PRESETS.map(function (p) {
      var on = !s.custom.trim() && s.amountCents === p;
      return '<button type="button" class="gcb-preset' + (on ? ' on' : '') + '" data-gcb="preset" data-v="' + p + '">' + money(p) + '</button>';
    }).join('') + '</div>';
    h += '<label class="gcp-field"><span>Or a custom amount</span><input type="text" data-gcb="custom" value="' + esc(s.custom) + '" inputmode="decimal" placeholder="$ Custom"></label></div>';
    h += '<div class="gcp-card"><h2>Who’s it for?</h2>' +
      bfield('recipient', 'Recipient name', 'text', s.recipient) +
      bfield('email', 'Recipient email', 'email', s.email) +
      bfield('from', 'From (your name)', 'text', s.from) +
      '<label class="gcp-field"><span>Message <em style="font-weight:500;color:#9aa3b5">(optional)</em></span><input type="text" data-gcb="message" value="' + esc(s.message) + '" placeholder="Happy birthday!"></label></div>';
    h += '<div class="gcp-card"><h2>Payment</h2><div class="gcp-sandbox small">Sandbox — this never charges a card. Enter any numbers.</div>' +
      bfield('cardName', 'Name on card', 'text', s.cardName) +
      bfield('cardNum', 'Card number', 'text', s.cardNum) +
      '<div class="enp-two">' + bfield('exp', 'MM / YY', 'text', s.exp) + bfield('cvv', 'CVV', 'text', s.cvv) + '</div></div>';
    var ok = buyValid();
    h += '<button type="button" class="gcp-submit' + (ok ? '' : ' off') + '" data-gcb="buy"' + (ok ? '' : ' disabled') + '>Buy ' + (Number.isFinite(amt) ? money(amt) : '') + ' gift card</button>';
    h += '<p class="gcp-foot">Sample preview on staff.lvlupma.com. Not a real purchase.</p></div>';
    host.innerHTML = h;
    host.querySelectorAll('[data-gcb]').forEach(function (el) {
      var k = el.getAttribute('data-gcb');
      if (k === 'brand') el.addEventListener('click', function () { buyState.brand = el.getAttribute('data-v'); renderBuy(host); });
      else if (k === 'preset') el.addEventListener('click', function () { buyState.amountCents = Number(el.getAttribute('data-v')); buyState.custom = ''; renderBuy(host); });
      else if (k === 'custom') el.addEventListener('input', function () { buyState.custom = el.value; renderBuy(host); });
      else if (k === 'buy') el.addEventListener('click', function () {
        if (!buyValid()) return;
        var res = issue({ amountCents: buyAmount(), recipient: buyState.recipient, note: buyState.message, from: buyState.from, email: buyState.email, brand: buyState.brand });
        if (res.error) { buyState.error = res.error; renderBuy(host); return; }
        buyState.step = 'done'; buyState.issued = res.card; renderBuy(host);
      });
      else el.addEventListener('input', function () { buyState[k] = el.value; var b = host.querySelector('[data-gcb="buy"]'); if (b) { var good = buyValid(); b.classList.toggle('off', !good); b.disabled = !good; } });
    });
  }
  function bfield(key, label, type, val) {
    return '<label class="gcp-field"><span>' + esc(label) + '</span><input type="' + type + '" data-gcb="' + key + '" value="' + esc(val) + '"></label>';
  }

  root.CrmGiftCards = {
    issue: issue, redeem: redeem, lookup: lookup, list: list, configure: configure,
    parseAmount: parseAmount, redeemAmount: redeemAmount, giftUrl: giftUrl,
    openDesk: openDesk, closeDesk: closeDesk, mountPhone: mountPhone, mountBuy: mountBuy,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
