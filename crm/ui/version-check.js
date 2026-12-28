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
  var STUCK = 10 * 1000; // a look with no answer by then has failed, so the next one can start
  var OPEN_FOR = 30 * 60 * 1000; // how long a payment with no answer keeps the page from offering the reload
  var ASSET = /^\.\/(ui|lib)\/[^"?]+\?v=[^"]+$/;
  var mine = null;
  var newer = false;
  var checkedAt = 0;
  var checking = null;
  var later = false;
  var waiting = {}; // money requests on their way or with no clear answer, by their own key: when each was sent
  var sent = 0;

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
    var stop = root.AbortController ? new root.AbortController() : null;
    var stuck = new Promise(function (_, fail) { root.setTimeout(function () { fail(new Error('No answer')); if (stop) stop.abort(); }, STUCK); });
    var look = root.fetch(root.location.pathname, { cache: 'no-store', credentials: 'same-origin', signal: stop ? stop.signal : undefined }).then(function (res) {
      var at = Date.parse((res.ok && res.headers.get('last-modified')) || '');
      if (!at || at <= own.at) return false;
      return res.text().then(function (html) {
        var tags = (html.match(/(?:href|src)="[^"]+"/g) || []).map(function (text) { return text.slice(text.indexOf('"') + 1, -1); }).filter(function (tag) { return ASSET.test(tag); });
        return tags.length > 0 && tags.sort().join('\n') !== own.tags;
      });
    });
    checking = Promise.race([look, stuck]).then(function (is) { checkedAt = Date.now(); return is; }, function () { return false; }).then(function (is) {
      checking = null;
      if (is) { newer = true; show(); }
      return newer;
    });
    return checking;
  }

  function looks() {
    if (document.visibilityState === 'hidden') return;
    later = false;
    show();
    if (Date.now() - checkedAt > FRESH / 2) check();
  }

  /** A payment that is on its way, or that may have gone through. Only this page can ask about it again without paying twice. */
  function unclear() { return Object.keys(waiting).length > 0; }
  function justSent() { return Object.keys(waiting).some(function (key) { return Date.now() - waiting[key] < OPEN_FOR; }); }

  /** Up on a phone, the page moves down by the bar's height, so no name, school, or Close button is under it. */
  function put(bar) {
    var body = document.body;
    if (body.classList) body.classList.toggle('has-new-version', !!bar);
    if (bar) body.appendChild(bar);
  }
  function take(bar) { bar.remove(); put(null); }

  function show() {
    var bar = document.getElementById('new-version');
    // Nobody is asked to reload while a payment is open.
    if (!newer || later || justSent()) { if (bar) take(bar); return; }
    if (bar) return;
    bar = document.createElement('div');
    bar.id = 'new-version';
    bar.className = 'new-version';
    bar.setAttribute('role', 'status');
    bar.innerHTML = '<span>There is a new version. Reload.</span><button type="button" class="now">Reload</button><button type="button">Later</button>';
    var asked = 0;
    var say = function (text, label) { bar.querySelector('span').textContent = text; bar.querySelector('.now').textContent = label; };
    bar.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('button') : null;
      if (!button) return;
      event.stopPropagation();
      if (button.className !== 'now') { later = true; take(bar); return; }
      if (asked) { root.location.reload(); return; }
      var mine = asked = Date.now();
      say(unclear() ? 'A payment had no clear answer. Look in Billing first.' : 'Reload now? Anything not saved is cleared.', 'Yes, reload');
      // Somebody who went on working is asked again, not reloaded by a press much later.
      root.setTimeout(function () { if (asked === mine) { asked = 0; say('There is a new version. Reload.', 'Reload'); } }, 20000);
    });
    put(bar);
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
    var off = body.enabled === false || body.finishMemberships === false || body.goninjaUsesLvlupCard === false || (body.schools || []).some(function (row) { return row.on === false || row.paused === true; });
    var on = body.enabled === true || body.finishMemberships === true || body.goninjaUsesLvlupCard === true || (body.schools || []).some(function (row) { return row.on === true || row.paused === false; });
    return on || !off;
  }

  function refused() {
    // reload: the page may offer it, because no payment here still needs its number.
    return { ok: false, status: 409, offline: false, demo: false, body: { reload: !unclear(), error: { code: 'old_page', message: justSent()
      ? 'There is a new version of the CRM, but another payment on this page has no answer yet. If it is still open, press its button again first. Then reload the page. Nothing was sent now.'
      : 'There is a new version of the CRM. Reload the page, then try again. Nothing was sent.' } } };
  }

  /** Codes that say something about this try only. The first one may still have gone through. */
  var STILL_OPEN = ['key_in_use', 'charge_unconfirmed', 'refund_unconfirmed', 'possible_duplicate'];

  /** Did this answer settle whether the money moved? Null: it says nothing, like being signed out. */
  function settled(res) {
    if (!res || !res.status || res.status >= 500) return false;
    if (res.status === 401 || res.status === 403 || res.status === 408 || res.status === 429) return null;
    var body = res.body || {};
    return !(body.unconfirmed || (body.error && STILL_OPEN.indexOf(body.error.code) >= 0));
  }

  /** `send` does the request. A money request in an old page gets a plain no instead. */
  function guard(path, options, send) {
    if (!isMoney(path, options)) return send();
    var body = options.body || {};
    // The register's card sale, its cash or check sale, and a return each name their own number.
    var key = body.idempotencyKey || body.saleKey || body.returnKey || '';
    var go = function () {
      var id = key || 'request ' + (sent += 1);
      var before = waiting[id];
      waiting[id] = Date.now();
      show();
      var after = function (answer) {
        // Without a number of its own it cannot be asked about again, so there is nothing to keep the page for.
        if (!key || answer === true || (answer === null && !before)) delete waiting[id];
        show();
      };
      return send().then(function (res) { after(settled(res)); return res; }, function (err) { after(false); throw err; });
    };
    // The first try may have gone through. Its key lives in this page, and asking again is how to find out.
    if (key && waiting[key]) return go();
    if (!newer && Date.now() - checkedAt < FRESH) return go();
    var tooLong = new Promise(function (done) { root.setTimeout(function () { done(false); }, WAIT); });
    return Promise.race([check(), tooLong]).then(function (old) {
      if (!old) return go();
      later = false;
      show();
      return refused();
    });
  }

  /** The page let go of this number, because somebody looked and started a new sale. */
  function forget(key) { if (waiting[key]) { delete waiting[key]; show(); } }

  root.CrmVersion = { check: check, guard: guard, isMoney: isMoney, forget: forget };
  if (root.CRM_LIVE_DESK === true) {
    document.addEventListener('visibilitychange', looks);
    root.setInterval(looks, EVERY);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
