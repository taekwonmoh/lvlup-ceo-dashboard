/* Parent "Update payment method" page for a declined tuition draft.
 *
 * The HMAC token is the only credential. GET /v1/public/card-rescue/:token
 * returns school, brand, amount, date, and last4, and, when the school can save a card
 * from here, its public Accept.js keys. Only the opaque token is posted to .../complete.
 * A raw card number never leaves this page toward our API.
 *
 * Only ?sample=1 with no token shows the invented sample. Nothing is charged. */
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
  function defaultApi() {
    return String(root.CRM_API_BASE || 'https://lvlup-crm-api-prod.mike-moh.workers.dev').replace(/\/$/, '');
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
          if ((tries += 1) > 100) { reject(new Error('Accept.js did not load')); return; }
          setTimeout(check, 100);
        })();
      };
      s.onerror = function () { reject(new Error('Accept.js did not load')); };
      document.head.appendChild(s);
    });
  }
  function prettyDate(iso) {
    var d = new Date(String(iso || '') + 'T12:00:00Z');
    return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var token = qs('t');
    var api = qs('api') || defaultApi();
    var live = permittedApi(api) && token.indexOf('.') > 0;

    if (qs('sample') === '1' && !token) {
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
            environment: body.environment,
            apiLoginId: body.apiLoginId,
            clientKey: body.clientKey,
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
      inner = '<h1>' + (data.sample ? 'End of the sample' : 'Card updated') + '</h1><p class="cr-quiet">Thanks. ' + (data.sample ? 'This is a sample, so no card was saved.' : 'The new card is saved. Nothing was charged from this page.') + '</p>';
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
        '<p class="cr-quiet">Declined ' + esc(prettyDate(data.declinedOn)) + ' · ' + last4 + '</p>' +
        (data.vaultEnabled || data.sample ? '<p class="cr-quiet">The card is entered with our payment processor. It never passes through this page as a stored number.</p>' +
        '<label>Card number<input id="cr-pan" inputmode="numeric" autocomplete="cc-number" maxlength="19"></label>' +
        '<div class="cr-row"><label>Expiry<input id="cr-exp" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7"></label>' +
        '<label>Code<input id="cr-cvv" inputmode="numeric" autocomplete="cc-csc" maxlength="4"></label></div>' +
        (data.problem ? '<p class="cr-note" role="alert">' + esc(data.problem) + '</p>' : '') +
        '<button type="button" id="cr-go" class="cr-btn"' + (data.saving ? ' disabled' : '') + '>' + (data.saving ? 'Saving the card' : 'Update card') + '</button>'
          : '<p class="cr-note">A new card cannot be saved on this page yet. Please contact the front desk' + (school ? ' at ' + esc(school) : '') + ' and they will add it for you.</p>') +
        (data.sample ? '<p class="cr-note">Sample preview. Card updating is not live, and nothing is charged.</p>' : '') +
        '</div>';
    }
    el.innerHTML = '<div class="cr-wrap">' + inner + '</div>';
    var go = document.getElementById('cr-go');
    if (go) go.addEventListener('click', function () { submit(el, data); });
    var exp = document.getElementById('cr-exp');
    if (exp && exp.addEventListener) exp.addEventListener('input', function () { typeExpiry(exp); });
  }

  /** Reads the expiry date as typed: 08/29, 8/29, 0829, 08-2029. A phone's number pad has no slash, so the digits alone must be enough. */
  function readExpiry(text) {
    var clean = String(text || '').replace(/\s/g, '');
    var m = clean.match(/^(\d{1,2})[\/.-](\d{2}|\d{4})$/) || clean.match(/^(\d{2})(\d{2}|\d{4})$/) || clean.match(/^(\d)(\d{2})$/);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) return null;
    return { month: ('0' + m[1]).slice(-2), year: m[2].length === 2 ? '20' + m[2] : m[2] };
  }
  /** Puts the slash in while the date is typed. What was already typed with a slash is left alone. */
  function typeExpiry(box) {
    var text = box.value;
    var digits = text.replace(/\D/g, '');
    if (text.indexOf('/') >= 0 || !/^\d+$/.test(text)) return;
    if (digits.length === 1 && digits > '1') box.value = '0' + digits + '/';
    else if (digits.length > 2) box.value = digits.slice(0, 2) + '/' + digits.slice(2, 6);
  }

  function submit(el, data) {
    var panEl = document.getElementById('cr-pan');
    var expEl = document.getElementById('cr-exp');
    var cvvEl = document.getElementById('cr-cvv');
    var pan = ((panEl && panEl.value) || '').replace(/[ -]/g, '');
    var expRaw = ((expEl && expEl.value) || '').trim();
    var cvv = ((cvvEl && cvvEl.value) || '').trim();
    var again = function (problem) { render(el, Object.assign({}, data, { saving: false, problem: problem })); };
    if (data.sample) { render(el, { state: 'done', sample: true }); return; }
    var date = readExpiry(expRaw);
    if (pan.length < 12 || !date || cvv.length < 3) { again('Enter the card number, the expiry date as month and year, like 0829, and the code. Nothing was saved.'); return; }
    var month = date.month;
    var year = date.year;
    render(el, Object.assign({}, data, { saving: true, problem: '' }));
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
    }).then(function (opaque) {
      return fetch(data.api + '/v1/public/card-rescue/' + encodeURIComponent(data.token) + '/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The date goes too: a new card can have the old number, and then only its date changes.
        body: JSON.stringify({ opaqueData: opaque, expMonth: Number(month), expYear: Number(year) }),
      }).then(function (r) { return r.json(); }).then(function (body) {
        if (body && body.completed && body.stored) render(el, { state: 'done' });
        else again((body && body.error && body.error.message) || 'The card was not saved. Try again, or contact the front desk.');
      }, function () { again('We did not get an answer, so we cannot say if the card was saved. Contact the front desk before trying again.'); });
    }, function () { again('That card was not accepted. Check the number, the date, and the code. Nothing was saved.'); });
  }

  root.CrmCardRescue = { mount: mount };
})(typeof globalThis !== 'undefined' ? globalThis : this);
