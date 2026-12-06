/* Member-facing "update your card" page.
 *
 * The member opens the secure link a staffer sent. This page RESOLVES the token
 * (GET /v1/public/card-update/:token) to a minimal confirmation (first name + school),
 * then offers to update the card. The actual card entry is the PROCESSOR's hosted form —
 * this page never collects a card number. On a real processor return it posts an opaque
 * reference to .../complete, which is GATED by CARD_UPDATE_LINKS_ENABLED and inert while
 * off. No part of this page charges or stores card data.
 *
 * Live vs sample: a live resolve runs only when an `api` origin is on the permitted list
 * (CrmStaffEnv.permitted — localhost or the sandbox). Otherwise the page renders a sample
 * confirmation so the flow demos without a backend. */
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
  var SCHOOL_NAMES = {
    waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona',
    deforest: 'DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona',
  };

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var token = qs('t');
    var api = qs('api');
    var live = !!api && permittedApi(api) && /^[A-Za-z0-9_-]{24,64}$/.test(token);

    if (!token) { render(el, { state: 'invalid' }); return; }
    if (!live) {
      // Sample confirmation — no backend. Demonstrates the flow only.
      render(el, { state: 'ready', firstName: 'Riley', school: 'waunakee', sample: true, enabled: false });
      return;
    }
    render(el, { state: 'loading' });
    fetch(api + '/v1/public/card-update/' + encodeURIComponent(token))
      .then(function (r) { return r.json(); })
      .then(function (body) {
        if (body && body.valid) {
          render(el, { state: 'ready', firstName: body.firstName, school: body.school, enabled: !!body.enabled, token: token, api: api });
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
    } else {
      var school = SCHOOL_NAMES[data.school] || data.school || '';
      inner = '<h1>Update your card</h1>' +
        '<p class="cu-lede">Hi ' + esc(data.firstName || 'there') + ', update the card on file' + (school ? ' for ' + esc(school) : '') + '.</p>' +
        '<div class="cu-card">' +
        '<p class="cu-quiet">Your card is entered securely with our payment processor. It never passes through this page.</p>' +
        '<button type="button" id="cu-go" class="cu-btn"' + (data.enabled ? '' : ' disabled') + '>Update card</button>' +
        (data.enabled
          ? ''
          : '<p class="cu-note">' + (data.sample ? 'Sample preview — card updating is not live.' : 'Card updating is not turned on yet. Please check back soon.') + '</p>') +
        '</div>';
    }
    el.innerHTML = '<div class="cu-wrap">' + inner + '</div>';
    var go = document.getElementById('cu-go');
    if (go && data.enabled && data.token && data.api) {
      go.addEventListener('click', function () {
        // In a live go-live this is where the processor's hosted field returns an opaque
        // reference. Gated OFF, complete() returns disabled and nothing persists.
        fetch(data.api + '/v1/public/card-update/' + encodeURIComponent(data.token) + '/complete', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ processorRef: 'pending-hosted-form' }),
        }).then(function (r) { return r.json(); }).then(function (body) {
          if (body && body.completed) {
            el.innerHTML = '<div class="cu-wrap"><h1>Card updated</h1><p class="cu-quiet">Thanks — your card on file is updated.</p></div>';
          } else {
            el.innerHTML = '<div class="cu-wrap"><h1>Not available yet</h1><p class="cu-quiet">Card updating is not turned on yet.</p></div>';
          }
        }).catch(function () { /* leave the page as-is */ });
      });
    }
  }

  root.CrmCardUpdate = { mount: mount };
})(typeof globalThis !== 'undefined' ? globalThis : this);
