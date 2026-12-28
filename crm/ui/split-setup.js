/* The page behind the link in the "your share of tuition" email. No sign-in: the link is one
   parent's own, for one use. It shows that parent's share, takes their card or bank account,
   and records their yes. Accept.js turns the numbers into a token in this browser, so they
   never reach our server. Nothing is charged here.

   The token sits after the #, so it is in no server log. It is only ever sent in a request body. */
(function (root) {
  var api = '';
  var token = '';
  var box = null;
  var data = null; // the last answer of /open
  var kind = 'card';
  var agreed = false;
  var busy = false;
  var message = '';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function money(cents) { return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' }); }
  function day(iso) { return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }) : ''; }
  function names(list) { return list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ', and ' + list[list.length - 1]; }

  /** Another server can be named only while this page itself runs on a developer's machine. A link must never point the card form elsewhere. */
  function chosenApi() {
    var asked = '';
    if (/^(localhost|127\.0\.0\.1)$/.test(root.location.hostname || '')) {
      try { asked = new URLSearchParams(root.location.search).get('api') || ''; } catch (err) { /* old browser */ }
    }
    return asked ? asked.replace(/\/$/, '') : 'https://lvlup-crm-api-prod.mike-moh.workers.dev';
  }

  function post(step, body) {
    return root.fetch(api + '/v1/public/split-setup/' + step, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ token: token }, body || {})) })
      .then(function (res) { return res.json().then(function (answer) { return { ok: res.ok, status: res.status, body: answer }; }); });
  }

  function loadAcceptJs(environment) {
    return new Promise(function (resolve, reject) {
      if (root.Accept && typeof root.Accept.dispatchData === 'function') { resolve(root.Accept); return; }
      var s = document.createElement('script');
      s.src = environment === 'live' ? 'https://js.authorize.net/v1/Accept.js' : 'https://jstest.authorize.net/v1/Accept.js';
      s.charset = 'utf-8';
      s.onload = function () {
        // Accept.js loads a second script. Until that one is in, dispatchData only returns an error.
        var stub = root.Accept && root.Accept.dispatchData;
        var tries = 0;
        (function check() {
          if (root.Accept && root.Accept.dispatchData !== stub) { resolve(root.Accept); return; }
          if ((tries += 1) > 100) { reject(new Error('slow')); return; }
          setTimeout(check, 100);
        })();
      };
      s.onerror = function () { reject(new Error('blocked')); };
      document.head.appendChild(s);
    });
  }

  function field(id, label, attrs) { return '<label>' + label + '<input id="' + id + '" ' + attrs + (busy ? ' disabled' : '') + '></label>'; }

  function formHtml() {
    var off = busy ? ' disabled' : '';
    var pick = function (value, label) {
      return '<label class="ss-choice"><input type="radio" name="ss-kind" value="' + value + '"' + (kind === value ? ' checked' : '') + off + '><span>' + label + '</span></label>';
    };
    return '<fieldset class="ss-kind"><legend>How do you want to pay?</legend>' + pick('card', 'Card') + pick('bank', 'Bank account') + '</fieldset>' +
      // The fee is in the words they agree to. Said here only when it is not.
      (data.feeText && String(data.agreeText).indexOf(data.feeText) < 0 ? '<p class="ss-quiet">' + esc(data.feeText) + '</p>' : '') +
      (kind === 'card'
        ? field('ss-pan', 'Card number', 'inputmode="numeric" autocomplete="cc-number" maxlength="23"') + '<div class="ss-row">' + field('ss-exp', 'Expires', 'inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7"') +
          field('ss-cvv', 'Security code', 'inputmode="numeric" autocomplete="cc-csc" maxlength="4"') + '</div>'
        : field('ss-name', 'Name on the account', 'autocomplete="name" maxlength="22"') + field('ss-routing', 'Routing number', 'inputmode="numeric" autocomplete="off" maxlength="9"') +
          field('ss-account', 'Account number', 'inputmode="numeric" autocomplete="off" maxlength="17"') +
          '<label>Kind of account<select id="ss-type"' + off + '><option value="checking">Checking</option><option value="savings">Savings</option></select></label>') +
      '<label class="ss-choice ss-agree"><input type="checkbox" id="ss-agree"' + (agreed ? ' checked' : '') + off + '><span>' + esc(data.agreeText) + '</span></label>' +
      '<p class="ss-note" role="alert" id="ss-message"' + (message ? '' : ' hidden') + '>' + esc(message) + '</p>' +
      '<button type="button" id="ss-go" class="ss-btn"' + off + '>' + (busy ? 'Saving…' : 'Save and agree') + '</button>' +
      '<p class="ss-quiet">Nothing is charged today. Your numbers go straight to our payment company, not to the school. Nobody else in your family can see what you add here.</p>';
  }

  function lines(list) { return (list || []).map(function (text) { return '<p class="ss-note">' + esc(text) + '</p>'; }).join(''); }

  /** What this parent pays, as cards. */
  function sharesHtml() {
    return (data.shares || []).map(function (share) {
      return '<div class="ss-card"><strong>' + esc((share.whole ? 'All of ' : '') + names(share.students) + (share.whole ? '’s tuition' + (share.until ? ' before ' + day(share.until) : '') : '')) + '</strong><p class="ss-price">' + esc(money(share.yourShareCents)) + ' <span>' + esc(share.every) + '</span></p>' +
        (share.changes || []).map(function (row) { return '<p class="ss-quiet">From ' + esc(day(row.on)) + ': ' + esc(money(row.yourShareCents)) + '</p>'; }).join('') + '</div>';
    }).join('');
  }
  function firstChargeHtml() { return '<p>' + (data.firstWords ? esc(data.firstWords) : data.firstChargeOn ? 'Your first charge is on ' + esc(day(data.firstChargeOn)) + '.' : 'The school will confirm your first charge date.') + '</p>'; }

  /** "You are all set" only when nothing is left to do. */
  function doneHtml() {
    var owes = (data.unpaid || []).length > 0;
    return '<h1>' + (owes ? 'Your payment method is saved' : 'You are all set') + '</h1>' + ((data.shares || []).length ? '' : '<p>' + esc(data.message) + '</p>') + lines(data.unpaid) +
      ((data.shares || []).length ? '<h2>What happens next</h2>' + sharesHtml() + firstChargeHtml() : '') +
      (data.methodLabel ? '<p>Charged to: ' + esc(data.methodLabel) + '</p>' : '') + '<p class="ss-quiet">Nothing was charged today.</p>';
  }

  function draw() {
    var inner;
    if (!data) inner = message ? '<h1>This did not open</h1><p>' + esc(message) + '</p><button type="button" id="ss-again" class="ss-btn">Try again</button>' : '<p class="ss-quiet" role="status">Opening your link.</p>';
    else if (data.state !== 'open') inner = data.state === 'done' ? doneHtml() : '<h1>This link has ended</h1><p>' + esc(data.message) + '</p>';
    else {
      inner = '<h1>Your share of tuition</h1><p>' + esc(data.school) + '</p>' + lines(data.unpaid) + sharesHtml() + firstChargeHtml() +
        (data.canSave && data.accept ? formHtml() : '<p class="ss-note">' + esc(data.message) + '</p>') + '<p class="ss-quiet">This link is only for you. It works until ' + esc(day(data.expiresOn)) + '.</p>';
    }
    box.innerHTML = '<main class="ss-wrap">' + inner + '</main>';
    var go = document.getElementById('ss-go');
    if (go) go.addEventListener('click', save);
    var again = document.getElementById('ss-again');
    if (again) again.addEventListener('click', open);
    var tick = document.getElementById('ss-agree');
    if (tick) tick.addEventListener('change', function () { agreed = tick.checked; });
    Array.prototype.forEach.call(document.querySelectorAll('input[name="ss-kind"]'), function (radio) {
      radio.addEventListener('change', function () { kind = radio.value; message = ''; draw(); });
    });
  }

  function open() {
    message = '';
    data = null;
    draw();
    return post('open').then(function (res) {
      if (res.ok && res.body && res.body.state) data = res.body;
      else message = (res.body && res.body.error && res.body.error.message) || 'Please try again in a moment.';
      draw();
    }, function () { message = 'No answer came back. Check your connection and try again.'; draw(); });
  }

  /** Say what is wrong without drawing the form again, so nothing typed is lost. */
  function fail(text) {
    message = text;
    var line = document.getElementById('ss-message');
    if (line) { line.textContent = text; line.hidden = false; }
  }
  function value(id) { var node = document.getElementById(id); return node ? String(node.value || '').trim() : ''; }

  /** What Accept.js needs, or a sentence about what is missing. */
  function secret() {
    if (kind === 'bank') {
      var bank = { nameOnAccount: value('ss-name'), routingNumber: value('ss-routing').replace(/\D/g, ''), accountNumber: value('ss-account').replace(/\D/g, ''), accountType: value('ss-type') || 'checking' };
      if (!bank.nameOnAccount) return 'Add the name on the account.';
      if (bank.routingNumber.length !== 9) return 'The routing number has 9 digits.';
      if (bank.accountNumber.length < 4) return 'Check the account number.';
      return { bankData: bank };
    }
    var pan = value('ss-pan').replace(/\D/g, '');
    var exp = value('ss-exp').match(/^(\d{1,2})\s*\/?\s*(\d{2}|\d{4})$/);
    var cvv = value('ss-cvv').replace(/\D/g, '');
    if (pan.length < 12) return 'Check the card number.';
    if (!exp || Number(exp[1]) < 1 || Number(exp[1]) > 12) return 'Check the date it expires, like 04/29.';
    if (cvv.length < 3) return 'Check the security code.';
    return { cardData: { cardNumber: pan, month: ('0' + exp[1]).slice(-2), year: exp[2].length === 2 ? '20' + exp[2] : exp[2], cardCode: cvv } };
  }

  function save() {
    if (busy) return;
    var typed = secret();
    if (typeof typed === 'string') { fail(typed); return; }
    if (!agreed) { fail('Tick the box to agree.'); return; }
    busy = true;
    message = '';
    var keys = data.accept;
    var terms = data.agreeKey;
    var how = kind;
    draw(); // takes the numbers off the page
    loadAcceptJs(keys.environment).then(function (Accept) {
      return new Promise(function (resolve, reject) {
        Accept.dispatchData(Object.assign({ authData: { clientKey: keys.clientKey, apiLoginID: keys.apiLoginId } }, typed), function (answer) {
          if (answer && answer.messages && answer.messages.resultCode === 'Ok' && answer.opaqueData) resolve(answer.opaqueData);
          else reject(new Error('refused'));
        });
      });
    }).then(function (opaque) {
      return post('complete', { agree: true, agreeKey: terms, methodType: how, opaqueData: { dataDescriptor: opaque.dataDescriptor, dataValue: opaque.dataValue } }).then(function (res) {
        busy = false;
        if (res.ok && res.body && res.body.state) { data = res.body; draw(); return; }
        var error = (res.body && res.body.error) || {};
        // The price or the date changed since the page opened. Show the new words and ask again.
        if (error.code === 'terms_changed' || error.code === 'link_done' || error.code === 'link_ended') {
          agreed = false;
          return open().then(function () { if (data && data.state === 'open') { message = error.message; draw(); } });
        }
        message = error.message || 'That was not saved. Please try again.';
        draw();
      }, function () {
        busy = false;
        // It may have been saved. Opening the link again says which.
        return open().then(function () { if (data && data.state === 'open') { message = 'No answer came back, and nothing is saved yet. Please try again.'; draw(); } });
      });
    }, function (error) {
      busy = false;
      message = error && error.message === 'refused' ? 'Those numbers were not accepted. Check them and try again. Nothing was saved.' : 'The secure form did not load. Check your connection and try again.';
      draw();
    });
  }

  function mount(id) {
    box = document.getElementById(id);
    if (!box) return;
    api = chosenApi();
    token = String((root.location.hash || '').match(/^#t=([A-Za-z0-9_-]{20,100})$/) ? root.location.hash.slice(3) : '');
    if (!token) { data = { state: 'ended', message: 'Open the whole link from the email, or ask the school for a new one.' }; draw(); return; }
    open();
  }

  root.CrmSplitSetup = { mount: mount };
})(typeof globalThis !== 'undefined' ? globalThis : this);
