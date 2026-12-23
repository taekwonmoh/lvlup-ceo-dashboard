/* Staff preview environment. Sample data is the default on the preview pages.
   The live desk at /crm/ sets CRM_LIVE_DESK and talks only to the production API.
   A live call is allowed only to a host on this list, to localhost, or to an
   https origin ending in .workers.dev that was saved from ?testApi=. */
(function (root) {
  var SANDBOX_ORIGIN = 'https://lvlup-crm-api.mike-moh.workers.dev';
  var PROD_ORIGIN = 'https://lvlup-crm-api-prod.mike-moh.workers.dev';
  var SAMPLE_TEST_ORIGIN = 'https://crm-test.example.test';
  var TEST_API_KEY = 'lvlupCrmTestApi';
  var ALLOWED = [SANDBOX_ORIGIN, PROD_ORIGIN, SAMPLE_TEST_ORIGIN];

  function liveDesk() {
    try { return root.CRM_LIVE_DESK === true; } catch (err) { return false; }
  }

  function originOf(value) {
    try {
      var url = new URL(String(value || '').trim());
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
      return url.origin;
    } catch (err) {
      return '';
    }
  }

  function localOrigin(origin) {
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  }

  function labelOk(label) {
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label);
  }

  /** https origin whose hostname ends in .workers.dev. Anything else is empty. */
  function workersDevOrigin(value) {
    try {
      var url = new URL(String(value || '').trim());
      if (url.protocol !== 'https:') return '';
      if (url.username || url.password) return '';
      if (url.port) return '';
      var host = String(url.hostname || '').toLowerCase().replace(/\.$/, '');
      if (!host.endsWith('.workers.dev')) return '';
      var labels = host.split('.');
      if (labels.length < 3) return '';
      if (labels[labels.length - 1] !== 'dev' || labels[labels.length - 2] !== 'workers') return '';
      var prefix = labels.slice(0, -2);
      if (!prefix.length) return '';
      for (var i = 0; i < prefix.length; i++) {
        if (!labelOk(prefix[i])) return '';
      }
      return 'https://' + host;
    } catch (err) {
      return '';
    }
  }

  function storage() {
    try { return root.localStorage || null; } catch (err) { return null; }
  }

  function readStoredTestApi() {
    var store = storage();
    if (!store) return '';
    try { return workersDevOrigin(store.getItem(TEST_API_KEY) || ''); }
    catch (err) { return ''; }
  }

  function writeStoredTestApi(origin) {
    var store = storage();
    if (!store) return;
    try {
      if (origin) store.setItem(TEST_API_KEY, origin);
      else store.removeItem(TEST_API_KEY);
    } catch (err) { /* private mode */ }
  }

  function isClear(value) {
    var raw = String(value == null ? '' : value).trim().toLowerCase();
    return raw === '' || raw === '0' || raw === 'off' || raw === 'clear' || raw === 'none';
  }

  function applyTestApiQuery() {
    var search = '';
    try { search = (root.location && root.location.search) || ''; } catch (err) { search = ''; }
    var params;
    try { params = new URLSearchParams(search); } catch (err) { return; }
    if (!params.has('testApi')) return;
    var raw = params.get('testApi');
    if (isClear(raw)) {
      writeStoredTestApi('');
      return;
    }
    var origin = workersDevOrigin(raw);
    if (origin) writeStoredTestApi(origin);
  }

  function ensureNoindex() {
    if (!readStoredTestApi()) return;
    var doc = root.document;
    if (!doc || !doc.head || typeof doc.querySelector !== 'function' || typeof doc.createElement !== 'function') return;
    var meta = null;
    try { meta = doc.querySelector('meta[name="robots"]'); } catch (err) { meta = null; }
    if (!meta) {
      meta = doc.createElement('meta');
      try { meta.setAttribute('name', 'robots'); } catch (err) { /* ignore */ }
      try { doc.head.appendChild(meta); } catch (err) { return; }
    }
    var content = '';
    try { content = meta.getAttribute('content') || ''; } catch (err) { content = ''; }
    if (!/\bnoindex\b/i.test(content)) {
      try { meta.setAttribute('content', content ? content + ', noindex' : 'noindex'); } catch (err) { /* ignore */ }
    }
  }

  function permitted(origin) {
    if (!origin) return false;
    if (localOrigin(origin)) return true;
    if (ALLOWED.indexOf(origin) !== -1) return true;
    var testApi = readStoredTestApi();
    return !!testApi && origin === testApi;
  }

  function resolve(input) {
    input = input || {};
    if (liveDesk()) {
      return {
        name: 'production',
        api: PROD_ORIGIN,
        sample: false,
        banner: false,
        noindex: true,
        testApi: '',
      };
    }
    applyTestApiQuery();
    var testApi = readStoredTestApi();
    if (testApi) ensureNoindex();
    if (input.mode !== 'live') {
      return {
        name: 'sample',
        api: '',
        sample: true,
        banner: !!testApi,
        noindex: !!testApi,
        testApi: testApi,
      };
    }
    var query = originOf(input.queryApi);
    var configured = originOf(input.configuredApi);
    var chosen = permitted(query) ? query : (permitted(configured) ? configured : (testApi || SANDBOX_ORIGIN));
    var usingTest = !!testApi && chosen === testApi;
    return {
      name: chosen === SANDBOX_ORIGIN ? 'sandbox' : (chosen === PROD_ORIGIN ? 'production' : 'test'),
      api: chosen,
      sample: false,
      banner: chosen !== PROD_ORIGIN,
      noindex: !!testApi,
      testApi: usingTest ? testApi : '',
    };
  }

  if (!liveDesk()) {
    applyTestApiQuery();
    if (readStoredTestApi()) ensureNoindex();
  }

  root.CrmStaffEnv = {
    SANDBOX_ORIGIN: SANDBOX_ORIGIN,
    PROD_ORIGIN: PROD_ORIGIN,
    SAMPLE_TEST_ORIGIN: SAMPLE_TEST_ORIGIN,
    TEST_API_KEY: TEST_API_KEY,
    liveDesk: liveDesk,
    permitted: permitted,
    resolve: resolve,
    testApi: readStoredTestApi,
    applyTestApiQuery: applyTestApiQuery,
    clearTestApi: function () { writeStoredTestApi(''); },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
