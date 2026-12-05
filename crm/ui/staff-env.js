/* Staff preview environment. Sample data is the default.
   A live call is allowed only to a host on this list, or to localhost. */
(function (root) {
  var SANDBOX_ORIGIN = 'https://lvlup-crm-api.mike-moh.workers.dev';
  var SAMPLE_TEST_ORIGIN = 'https://crm-test.example.test';
  var ALLOWED = [SANDBOX_ORIGIN, SAMPLE_TEST_ORIGIN];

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

  function permitted(origin) {
    if (!origin) return false;
    if (localOrigin(origin)) return true;
    return ALLOWED.indexOf(origin) !== -1;
  }

  function resolve(input) {
    input = input || {};
    if (input.mode !== 'live') {
      return { name: 'sample', api: '', sample: true, banner: false };
    }
    var query = originOf(input.queryApi);
    var configured = originOf(input.configuredApi);
    var chosen = permitted(query) ? query : (permitted(configured) ? configured : SANDBOX_ORIGIN);
    return {
      name: chosen === SANDBOX_ORIGIN ? 'sandbox' : 'test',
      api: chosen,
      sample: false,
      banner: true,
    };
  }

  root.CrmStaffEnv = {
    SANDBOX_ORIGIN: SANDBOX_ORIGIN,
    SAMPLE_TEST_ORIGIN: SAMPLE_TEST_ORIGIN,
    permitted: permitted,
    resolve: resolve,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
