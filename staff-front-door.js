/* Front door for staff.lvlupma.com.
   The live staff app is the CRM at /crm/. The previous dashboard stays at
   /classic.html. This file only chooses a destination. It does not sign anyone
   in, and it does not grant CRM access. */
(function (root) {
  var CLASSIC = '/classic.html';
  var CRM = '/crm/';

  var CLASSIC_HASH = {
    clock: true,
    classic: true,
    tasks: true,
    accountability: true,
    inventory: true,
    photos: true,
    holds: true,
    applications: true,
    firstfive: true,
    reviews: true,
    incidents: true,
    development: true,
    training: true,
    handbook: true,
    forms: true,
    playbooks: true,
    scorecard: true,
    goals: true,
    marketing: true,
    financials: true,
    finance: true,
    growth: true,
    crm: true,
    leadership: true,
    rocks: true,
    performance: true,
    monthlyGoals: true,
    acq: true
  };

  var CRM_HASH = {
    home: '#today',
    l10: '#today',
    today: '#today',
    events: '#events',
    testing: '#belttest',
    belttest: '#belttest',
    feedback: '#members',
    students: '#members',
    members: '#members',
    watchlist: '#radar',
    radar: '#radar',
    retention: '#radar',
    leads: '#leads',
    pipeline: '#pipeline',
    schedule: '#schedule',
    inbox: '#inbox',
    messages: '#messages',
    waivers: '#waivers',
    billing: '#billing',
    money: '#money',
    doing: '#doing',
    pos: '#pos',
    signin: '#signin'
  };

  var CLASSIC_QUERY = ['classic', 'crmPreview', 'holdCancelFixtures', 'taskNoteFixtures', 'contentContextFixtures', 'staffScheduleFixtures'];
  var CRM_QUERY = ['tab', 'view', 'event', 'filter', 'parties', 'pane', 'slug'];

  function hashName(hash) {
    var raw = String(hash || '');
    if (raw.charAt(0) === '#') raw = raw.slice(1);
    var cut = raw.split(/[/?&]/)[0];
    return cut;
  }

  function paramsOf(search) {
    try { return new URLSearchParams(search || ''); }
    catch (err) { return new URLSearchParams(); }
  }

  function hasClassicQuery(params) {
    for (var i = 0; i < CLASSIC_QUERY.length; i++) {
      if (params.get(CLASSIC_QUERY[i]) === '1') return true;
    }
    return false;
  }

  function oauthReturn(search, hash) {
    var params = paramsOf(search);
    if (params.has('code') || params.has('state') || params.has('error') || params.has('oauth')) return true;
    var h = String(hash || '');
    return /(?:^|[&#])(access_token|id_token|oauth_token)=/.test(h);
  }

  function crmSearch(params) {
    var next = new URLSearchParams();
    for (var i = 0; i < CRM_QUERY.length; i++) {
      var key = CRM_QUERY[i];
      if (params.has(key)) next.set(key, params.get(key));
    }
    var text = next.toString();
    return text ? '?' + text : '';
  }

  function classicSearch(params) {
    var next = new URLSearchParams(params.toString());
    next.delete('classic');
    var text = next.toString();
    return text ? '?' + text : '';
  }

  function classicTarget(search, hash) {
    var name = hashName(hash);
    var keep = hash || '';
    if (name === 'classic' || name === 'home' || name === '') keep = '';
    return CLASSIC + classicSearch(paramsOf(search)) + keep;
  }

  /** Where this root visit should go. Null means the address is already the destination. */
  function destination(loc) {
    loc = loc || {};
    var path = String(loc.pathname || '/');
    if (path !== '/' && path !== '/index.html') return null;
    var search = String(loc.search || '');
    var hash = String(loc.hash || '');
    var params = paramsOf(search);
    var name = hashName(hash);

    if (name === 'clock' || hash.indexOf('#clock') === 0) {
      return CLASSIC + classicSearch(params) + '#clock';
    }
    if (hasClassicQuery(params) || name === 'classic') {
      return classicTarget(search, hash === '#classic' ? '' : hash);
    }
    if (oauthReturn(search, hash)) {
      return CRM + search + hash;
    }
    if (CLASSIC_HASH[name]) {
      return CLASSIC + classicSearch(params) + '#' + name;
    }
    if (hash.indexOf('#members/') === 0) {
      return CRM + crmSearch(params) + hash;
    }
    if (CRM_HASH[name]) {
      return CRM + crmSearch(params) + CRM_HASH[name];
    }
    return CRM + crmSearch(params) + (hash && hash !== '#' ? '' : '');
  }

  function go(loc) {
    var next = destination(loc || root.location);
    if (!next) return null;
    var here = String((loc || root.location).pathname || '') + String((loc || root.location).search || '') + String((loc || root.location).hash || '');
    if (next === here) return null;
    try { root.location.replace(next); } catch (err) { root.location.href = next; }
    return next;
  }

  root.StaffFrontDoor = {
    destination: destination,
    go: go,
    classicPath: CLASSIC,
    crmPath: CRM
  };

  if (root.location && root.document) go(root.location);
})(typeof globalThis !== 'undefined' ? globalThis : this);
