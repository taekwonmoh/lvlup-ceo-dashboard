/* Member-facing "update your card" page.
 *
 * The member opens the secure link a staffer sent. This page RESOLVES the token
 * (GET /v1/public/card-update/:token) to a minimal confirmation (first name + school)
 * plus the school's public Accept.js keys. Card or bank entry is tokenized in the
 * browser; only opaqueData is posted to .../complete. A raw card number never
 * reaches our API. Completion is gated by CARD_UPDATE_LINKS_ENABLED.
 *
 * Live vs sample: a live resolve runs when an `api` origin is on the permitted list,
 * or when the page can use the production / sandbox API default. */
(function (root) {
  function qs(name) {
    try { return new URLSearchParams(location.search).get(name) || ''; } catch (err) { return ''; }
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function permittedApi(origin) {
    try { return !!(root.CrmStaffEnv && root.CrmStaffEnv.permitted(origin)); } catch (err) { return false; }
  }
  function defaultApi() {
    try {
      if (root.CRM_API_BASE) return String(root.CRM_API_BASE).replace(/\/$/, '');
    } catch (err) { /* ignore */ }
    return 'https://lvlup-crm-api-prod.mike-moh.workers.dev';
  }
  var SCHOOL_NAMES = {
    waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona',
    deforest: 'DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona',
  };

  function loadAcceptJs(environment) {
    return new Promise(function (resolve, reject) {
      var src = environment === 'live' ? 'https://js.authorize.net/v1/Accept.js' : 'https://jstest.authorize.net/v1/Accept.js';
      if (root.Accept && typeof root.Accept.dispatchData === 'function') { resolve(root.Accept); return; }
      var s = document.createElement('script');
      s.src = src;
      s.charset = 'utf-8';
      s.onload = function () {
        // Accept.js loads a second script. Until that one is in, dispatchData only returns an error.
        var stub = root.Accept && root.Accept.dispatchData;
        var tries = 0;
        (function check() {
          if (root.Accept && root.Accept.dispatchData !== stub) { resolve(root.Accept); return; }
          if ((tries += 1) > 100) { reject(new Error('Accept.js did not load')); return; }
          setTimeout(check, 100);
        })();
      };
      s.onerror = function () { reject(new Error('Accept.js did not load')); };
      document.head.appendChild(s);
    });
  }

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var token = qs('t');
    var api = qs('api') || defaultApi();
    var live = !!api && permittedApi(api) && /^[A-Za-z0-9_-]{24,64}$/.test(token);

    if (!token) { render(el, { state: 'invalid' }); return; }
    if (!live) {
      render(el, { state: 'ready', firstName: 'Riley', school: 'waunakee', sample: true, enabled: false });
      return;
    }
    render(el, { state: 'loading' });
    fetch(api + '/v1/public/card-update/' + encodeURIComponent(token))
      .then(function (r) { return r.json(); })
      .then(function (body) {
        if (body && body.valid) {
          render(el, {
            state: 'ready',
            firstName: body.firstName,
            school: body.school,
            enabled: !!body.enabled,
            token: token,
            api: api,
            apiLoginId: body.apiLoginId || '',
            clientKey: body.clientKey || '',
            environment: body.environment || 'sandbox',
            clientKeyConfigured: !!body.clientKeyConfigured,
            message: body.message || '',
          });
        } else {
          render(el, { state: 'invalid' });
        }
      })
      .catch(function () { render(el, { state: 'error' }); });
  }

  function render(el, data) {
    var inner = '';
    if (data.state === 'loading') {
      inner = '<p class="cu-quiet">Checking your link…</p>';
    } else if (data.state === 'invalid') {
      inner = '<h1>Link not available</h1><p class="cu-quiet">This card-update link has expired or was already used. Ask the front desk for a fresh link.</p>';
    } else if (data.state === 'error') {
      inner = '<h1>Something went wrong</h1><p class="cu-quiet">We could not open your link just now. Please try again in a moment.</p>';
    } else if (data.state === 'done') {
      inner = '<h1>Payment method updated</h1><p class="cu-quiet">Thanks — the payment method on file is updated. Nothing was charged.</p>';
    } else {
      var school = SCHOOL_NAMES[data.school] || data.school || '';
      var missing = data.enabled && !data.sample && !data.clientKeyConfigured;
      inner = '<h1>Update your payment method</h1>' +
        '<p class="cu-lede">Hi ' + esc(data.firstName || 'there') + ', update the payment method on file' + (school ? ' for ' + esc(school) : '') + '.</p>' +
        '<div class="cu-card">' +
        '<p class="cu-quiet">Your card is entered securely with our payment processor. It never passes through this page as a stored number.</p>' +
        (missing
          ? '<p class="cu-note">' + esc(data.message || 'This school is not ready to take a card yet. Please contact the front desk.') + '</p>'
          : '<label>Card number<input id="cu-pan" inputmode="numeric" autocomplete="cc-number" maxlength="19"' + (data.enabled && !data.sample ? '' : ' disabled') + '></label>' +
            '<div class="cu-row"><label>Expiry<input id="cu-exp" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7"' + (data.enabled && !data.sample ? '' : ' disabled') + '></label>' +
            '<label>Code<input id="cu-cvv" inputmode="numeric" autocomplete="cc-csc" maxlength="4"' + (data.enabled && !data.sample ? '' : ' disabled') + '></label></div>' +
            (data.problem ? '<p class="cu-note" role="alert">' + esc(data.problem) + '</p>' : '') +
            '<button type="button" id="cu-go" class="cu-btn"' + (data.enabled && !missing ? '' : ' disabled') + '>Update payment method</button>') +
        (data.enabled
          ? ''
          : '<p class="cu-note">' + (data.sample ? 'Sample preview — card updating is not live.' : 'Card updating is not turned on yet. Please check back soon.') + '</p>') +
        '</div>';
    }
    el.innerHTML = '<div class="cu-wrap">' + inner + '</div>';
    var go = document.getElementById('cu-go');
    if (go && data.enabled && data.token && data.api && data.clientKeyConfigured) {
      go.addEventListener('click', function () { submit(el, data); });
    }
  }

  function submit(el, data) {
    var panEl = document.getElementById('cu-pan');
    var expEl = document.getElementById('cu-exp');
    var cvvEl = document.getElementById('cu-cvv');
    var pan = ((panEl && panEl.value) || '').replace(/[ -]/g, '');
    var expRaw = ((expEl && expEl.value) || '').trim();
    var cvv = ((cvvEl && cvvEl.value) || '').trim();
    if (panEl) panEl.value = '';
    if (cvvEl) cvvEl.value = '';
    var m = expRaw.match(/^(\d{1,2})\s*\/\s*(\d{2,4})$/);
    if (pan.length < 12 || !m || cvv.length < 3) {
      render(el, Object.assign({}, data, { state: 'ready' }));
      return;
    }
    var month = m[1].length === 1 ? '0' + m[1] : m[1];
    var year = m[2].length === 2 ? '20' + m[2] : m[2];
    loadAcceptJs(data.environment).then(function (Accept) {
      return new Promise(function (resolve, reject) {
        Accept.dispatchData(
          { authData: { clientKey: data.clientKey, apiLoginID: data.apiLoginId }, cardData: { cardNumber: pan, month: month, year: year, cardCode: cvv } },
          function (response) {
            if (response && response.messages && response.messages.resultCode === 'Ok' && response.opaqueData) resolve(response.opaqueData);
            else reject(new Error('tokenize'));
          }
        );
      });
    }).then(function (opaqueData) {
      return fetch(data.api + '/v1/public/card-update/' + encodeURIComponent(data.token) + '/complete', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        // The date goes too: a new card can have the old number, and then only its date changes.
        body: JSON.stringify({ opaqueData: opaqueData, methodType: 'card', expMonth: Number(month), expYear: Number(year) }),
      }).then(function (r) { return r.json(); });
    }).then(function (body) {
      if (body && body.completed) render(el, { state: 'done' });
      else if (body && body.error && body.error.message) render(el, Object.assign({}, data, { problem: body.error.message }));
      else render(el, { state: 'error' });
    }).catch(function () { render(el, { state: 'error' }); });
  }

  root.CrmCardUpdate = { mount: mount };
})(typeof globalThis !== 'undefined' ? globalThis : this);
