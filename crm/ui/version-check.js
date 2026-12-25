/* Says so when a newer CRM was published while this page stayed open.
   It reads this page's own address again and compares the version tags on its scripts and styles.
   Both copies come from the same place, so how far along the server is does not matter. A page
   counts as old only when the tags differ and the published copy is the later one: a copy that
   is a few minutes behind never asks anybody to reload, and neither does a failed check.
   It never reloads by itself. */
(function (root) {
  var EVERY = 10 * 60 * 1000;
  var FRESH = 60 * 1000; // a money button trusts a check this recent
  var WAIT = 3000; // and waits this long for a new one before it goes on
  var ASSET = /^\.\/(ui|lib)\/[^"?]+\?v=[^"]+$/;
  var mine = null;
  var newer = false;
  var checkedAt = 0;
  var checking = null;
  var later = false;
  var unanswered = {}; // money requests with no clear answer yet, by their own key

  function mineNow() {
    if (mine) return mine;
    var tags = Array.prototype.map.call(document.querySelectorAll('link[href],script[src]'), function (el) { return el.getAttribute('href') || el.getAttribute('src'); })
      .filter(function (at) { return ASSET.test(at); });
    var at = Date.parse(document.lastModified || '');
    if (tags.length && at) mine = { tags: tags.sort().join('\n'), at: at };
    return mine;
  }

  /** Resolves to true when a newer page is published. Never fails. */
  function check() {
    if (newer) return Promise.resolve(true);
    if (checking) return checking;
    var own = mineNow();
    if (!own) return Promise.resolve(false);
    checking = root.fetch(root.location.pathname, { cache: 'no-store', credentials: 'same-origin' }).then(function (res) {
      var at = Date.parse((res.ok && res.headers.get('last-modified')) || '');
      if (!at || at <= own.at) return false;
      return res.text().then(function (html) {
        var tags = (html.match(/(?:href|src)="[^"]+"/g) || []).map(function (text) { return text.slice(text.indexOf('"') + 1, -1); }).filter(function (tag) { return ASSET.test(tag); });
        return tags.length > 0 && tags.sort().join('\n') !== own.tags;
      });
    }).then(function (is) { checkedAt = Date.now(); return is; }, function () { return false; }).then(function (is) {
      checking = null;
      if (is) { newer = true; show(); }
      return newer;
    });
    return checking;
  }

  function looks() {
    if (document.visibilityState === 'hidden') return;
    if (later) { later = false; show(); }
    if (Date.now() - checkedAt > FRESH / 2) check();
  }

  function typedText() {
    return Array.prototype.some.call(document.querySelectorAll('textarea,input:not([type]),input[type="text"],input[type="number"],input[type="email"],input[type="tel"]'), function (el) {
      return !el.readOnly && !el.disabled && String(el.value || '').trim() !== '';
    });
  }

  function show() {
    var bar = document.getElementById('new-version');
    if (!newer || later || bar) return;
    bar = document.createElement('div');
    bar.id = 'new-version';
    bar.className = 'new-version';
    bar.setAttribute('role', 'status');
    bar.innerHTML = '<span>There is a new version. Reload.</span><button type="button" class="now">Reload</button><button type="button">Later</button>';
    var asked = false;
    bar.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('button') : null;
      if (!button) return;
      event.stopPropagation();
      if (button.className !== 'now') { later = true; bar.remove(); return; }
      if (!asked && typedText()) {
        asked = true;
        bar.querySelector('span').textContent = 'Reloading clears what you typed and did not save.';
        button.textContent = 'Reload anyway';
        return;
      }
      root.location.reload();
    });
    document.body.appendChild(bar);
  }

  /** Charges, refunds, and the billing switches. Turning something off is never held back. */
  function isMoney(path, options) {
    var method = String((options && options.method) || 'GET').toUpperCase();
    var body = (options && options.body) || {};
    var at = String(path).split('?')[0];
    if (method === 'GET' || body.quote || body.dryRun === true) return false;
    if (/^\/v1\/(pos\/(charge|manual-payment)|billing\/payments\/[^/]+\/refund|billing\/failed-payments\/[^/]+\/retry|pro-shop\/sales\/[^/]+\/(refund|exchange)|installment-plans\/payments\/[^/]+\/take|admin\/billing\/run|admin\/billing\/items\/[^/]+\/retry)$/.test(at)) return true;
    if (/^\/v1\/admin\/billing\/schedules\/[^/]+\/decide$/.test(at)) return body.action === 'charge_now';
    if (at === '/v1/billing/controls') return Object.keys(body).some(function (name) { return body[name] === true; });
    if (at !== '/v1/admin/billing/config') return false;
    var off = body.enabled === false || body.finishMemberships === false || (body.schools || []).some(function (row) { return row.on === false || row.paused === true; });
    var on = body.enabled === true || body.finishMemberships === true || (body.schools || []).some(function (row) { return row.on === true || row.paused === false; });
    return on || !off;
  }

  var REFUSED = { ok: false, status: 409, offline: false, demo: false, body: { error: { code: 'old_page', message: 'There is a new version of the CRM. Reload the page, then try again. Nothing was sent.' } } };

  /** `send` does the request. A money request in an old page gets a plain no instead. */
  function guard(path, options, send) {
    if (!isMoney(path, options)) return send();
    var body = options.body || {};
    var key = body.idempotencyKey || body.returnKey || '';
    var go = function () {
      return send().then(function (res) {
        if (key) {
          if (!res || !res.status || res.status >= 500) unanswered[key] = true;
          else delete unanswered[key];
        }
        return res;
      });
    };
    // The first try may have gone through. Its key lives in this page, and asking again is how to find out.
    if (key && unanswered[key]) return go();
    if (!newer && Date.now() - checkedAt < FRESH) return go();
    var tooLong = new Promise(function (done) { root.setTimeout(function () { done(false); }, WAIT); });
    return Promise.race([check(), tooLong]).then(function (old) {
      if (!old) return go();
      later = false;
      show();
      return REFUSED;
    });
  }

  root.CrmVersion = { check: check, guard: guard, isMoney: isMoney };
  if (root.CRM_LIVE_DESK === true) {
    document.addEventListener('visibilitychange', looks);
    root.setInterval(looks, EVERY);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
