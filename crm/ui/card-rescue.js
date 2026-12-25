/* Parent "Update payment method" page for a declined tuition draft.
 *
 * The HMAC token is the only credential. GET /v1/public/card-rescue/:token
 * returns school, brand, amount, date, and last4. Card entry uses Authorize.net
 * Accept.js sandbox; only the opaque token is posted to .../complete. A raw
 * card number never leaves this page toward our API.
 *
 * Sample mode (no permitted api, or ?sample=1) lets Mike inspect the phone
 * layout without a backend. Nothing is charged. */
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
  function money(cents) {
    var n = Math.round(Number(cents) || 0);
    var abs = Math.abs(n);
    return (n < 0 ? '-' : '') + '$' + Math.floor(abs / 100).toLocaleString('en-US') + '.' + String(abs % 100).padStart(2, '0');
  }
  var SCHOOLS = {
    waunakee: { name: 'Waunakee', brand: 'lvlup' },
    eastmad: { name: 'East Madison', brand: 'lvlup' },
    verona: { name: 'Verona', brand: 'lvlup' },
    deforest: { name: 'DeForest', brand: 'lvlup' },
    goninjaW: { name: 'Go Ninja Waunakee', brand: 'goninja' },
    goninjaV: { name: 'Go Ninja Verona', brand: 'goninja' },
  };
  function logoFor(brand) {
    return brand === 'goninja' ? '../../images/goninja-logo.png' : '../../images/lvlup-logo.png';
  }
  function loadAcceptJs() {
    return new Promise(function (resolve, reject) {
      if (root.Accept && typeof root.Accept.dispatchData === 'function') { resolve(root.Accept); return; }
      var s = document.createElement('script');
      s.id = 'accept-js-sandbox';
      s.src = 'https://jstest.authorize.net/v1/Accept.js';
      s.charset = 'utf-8';
      s.onload = function () { resolve(root.Accept); };
      s.onerror = function () { reject(new Error('Accept.js did not load')); };
      document.head.appendChild(s);
    });
  }
  function acceptConfig() {
    var cfg = root.CRM_ACCEPT;
    if (!cfg || typeof cfg !== 'object') return null;
    var clientKey = String(cfg.clientKey || '').trim();
    var apiLoginId = String(cfg.apiLoginId || cfg.apiLoginID || '').trim();
    if (!clientKey || !apiLoginId) return null;
    return { clientKey: clientKey, apiLoginId: apiLoginId };
  }

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var token = qs('t');
    var api = qs('api');
    var sample = qs('sample') === '1' || !token;
    var live = !!api && permittedApi(api) && token.indexOf('.') > 0;

    if (sample && !live) {
      render(el, {
        state: 'ready',
        sample: true,
        school: qs('school') || 'waunakee',
        schoolName: (SCHOOLS[qs('school') || 'waunakee'] || SCHOOLS.waunakee).name,
        brand: (SCHOOLS[qs('school') || 'waunakee'] || SCHOOLS.waunakee).brand,
        amountCents: 18900,
        declinedOn: '2026-12-18',
        last4: '4242',
        vaultEnabled: false,
      });
      return;
    }
    if (!live) { render(el, { state: 'invalid' }); return; }
    render(el, { state: 'loading' });
    fetch(api + '/v1/public/card-rescue/' + encodeURIComponent(token))
      .then(function (r) { return r.json(); })
      .then(function (body) {
        if (body && body.valid) {
          fetch(api + '/v1/public/card-rescue/' + encodeURIComponent(token) + '/open', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
          }).catch(function () { /* open is best-effort */ });
          render(el, {
            state: 'ready',
            school: body.school,
            schoolName: body.schoolName,
            brand: body.brand,
            logoUrl: body.logoUrl,
            amountCents: body.amountCents,
            declinedOn: body.declinedOn,
            last4: body.last4,
            vaultEnabled: !!body.vaultEnabled,
            token: token,
            api: api,
          });
        } else {
          render(el, { state: body && body.expired ? 'expired' : 'invalid' });
        }
      })
      .catch(function () { render(el, { state: 'error' }); });
  }

  function render(el, data) {
    var inner = '';
    if (data.state === 'loading') {
      inner = '<p class="cr-quiet">Checking your link…</p>';
    } else if (data.state === 'invalid' || data.state === 'expired') {
      inner = '<h1>Link not available</h1><p class="cr-quiet">This update link has expired or was already used. Ask the front desk for a fresh link.</p>';
    } else if (data.state === 'error') {
      inner = '<h1>Something went wrong</h1><p class="cr-quiet">We could not open your link just now. Please try again in a moment.</p>';
    } else if (data.state === 'done') {
      inner = '<h1>Card updated</h1><p class="cr-quiet">Thanks. The card on file is updated. Nothing was charged from this page.</p>';
    } else {
      var school = data.schoolName || (SCHOOLS[data.school] && SCHOOLS[data.school].name) || '';
      var brand = data.brand || (SCHOOLS[data.school] && SCHOOLS[data.school].brand) || 'lvlup';
      try { document.body.setAttribute('data-brand', brand === 'goninja' ? 'goninja' : 'lvlup'); } catch (err) { /* visual only */ }
      var logo = data.logoUrl && String(data.logoUrl).indexOf('https://') === 0 ? data.logoUrl : logoFor(brand);
      var last4 = data.last4 ? 'Card ending ' + esc(data.last4) : 'Card on file';
      inner = '<img class="cr-logo" src="' + esc(logo) + '" alt="' + (brand === 'goninja' ? 'Go Ninja' : 'LVLUP') + '">' +
        '<h1>Update payment method</h1>' +
        '<p class="cr-lede">' + esc(school) + '</p>' +
        '<div class="cr-card">' +
        '<p class="cr-amount">' + esc(money(data.amountCents)) + '</p>' +
        '<p class="cr-quiet">Declined ' + esc(data.declinedOn || '') + ' · ' + last4 + '</p>' +
        (data.vaultEnabled || data.sample ? '<p class="cr-quiet">The card is entered with our payment processor. It never passes through this page as a stored number.</p>' +
        '<label>Card number<input id="cr-pan" inputmode="numeric" autocomplete="cc-number" maxlength="19"></label>' +
        '<div class="cr-row"><label>Expiry<input id="cr-exp" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7"></label>' +
        '<label>Code<input id="cr-cvv" inputmode="numeric" autocomplete="cc-csc" maxlength="4"></label></div>' +
        '<button type="button" id="cr-go" class="cr-btn">Update card</button>'
          : '<p class="cr-note">A new card cannot be saved on this page yet. Please contact the front desk' + (school ? ' at ' + esc(school) : '') + ' and they will add it for you.</p>') +
        (data.sample ? '<p class="cr-note">Sample preview. Card updating is not live, and nothing is charged.</p>' : '') +
        '</div>';
    }
    el.innerHTML = '<div class="cr-wrap">' + inner + '</div>';
    var go = document.getElementById('cr-go');
    if (go) go.addEventListener('click', function () { submit(el, data); });
  }

  function submit(el, data) {
    var panEl = document.getElementById('cr-pan');
    var expEl = document.getElementById('cr-exp');
    var cvvEl = document.getElementById('cr-cvv');
    var pan = ((panEl && panEl.value) || '').replace(/[ -]/g, '');
    var expRaw = ((expEl && expEl.value) || '').trim();
    var cvv = ((cvvEl && cvvEl.value) || '').trim();
    if (panEl) panEl.value = '';
    if (cvvEl) cvvEl.value = '';
    if (data.sample || !data.token || !data.api) {
      render(el, { state: 'done' });
      return;
    }
    var cfg = acceptConfig();
    var send = function (opaque) {
      fetch(data.api + '/v1/public/card-rescue/' + encodeURIComponent(data.token) + '/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ opaqueData: opaque }),
      }).then(function (r) { return r.json(); }).then(function (body) {
        if (body && body.completed) render(el, { state: 'done' });
        else render(el, { state: 'error' });
      }).catch(function () { render(el, { state: 'error' }); });
    };
    if (cfg && pan.length >= 12) {
      var m = expRaw.match(/^(\d{1,2})\s*\/\s*(\d{2,4})$/);
      var month = m ? (m[1].length === 1 ? '0' + m[1] : m[1]) : '';
      var year = m ? (m[2].length === 2 ? '20' + m[2] : m[2]) : '';
      loadAcceptJs().then(function (Accept) {
        return new Promise(function (resolve, reject) {
          Accept.dispatchData(
            { authData: { clientKey: cfg.clientKey, apiLoginID: cfg.apiLoginId }, cardData: { cardNumber: pan, month: month, year: year, cardCode: cvv } },
            function (response) {
              if (response && response.messages && response.messages.resultCode === 'Ok' && response.opaqueData) resolve(response.opaqueData);
              else reject(new Error('tokenize'));
            }
          );
        });
      }).then(send).catch(function () { render(el, { state: 'error' }); });
      return;
    }
    send({ dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-accept-rescue' });
  }

  root.CrmCardRescue = { mount: mount };
})(typeof globalThis !== 'undefined' ? globalThis : this);
