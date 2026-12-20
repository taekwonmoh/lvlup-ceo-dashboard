/* Go Ninja birthday party booking preview.
 *
 * Steps: pick a 105-minute slot, required child details, sandbox payment,
 * confirmation with the goninja.live link (or the public page if TinyURL is off).
 * Sample data only unless a permitted api origin is set. The card stays with Accept.js.
 * The live book still posts a host waiver. Payment uses an Accept.js sandbox token.
 */
(function (root) {
  var SCHOOLS = { goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona' };
  var TIP = 'Tipping is appreciated but never expected. You can tip your party host in cash on the day, or come back to this page after the party to add a gratuity.';
  var FAQ = 'Every child using the course counts toward the 25 spots. A toddler sibling who stays with a parent and does not use the course does not count. Watching adults do not RSVP and do not sign a waiver.';

  function qs(name) { try { return new URLSearchParams(location.search).get(name) || ''; } catch (err) { return ''; } }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(cents) { return '$' + (Math.round(Number(cents) || 0) / 100).toFixed(2); }
  function permittedApi(origin) { try { return !!(root.CrmStaffEnv && root.CrmStaffEnv.permitted(origin)); } catch (err) { return false; } }
  function fee(cents) { return Math.round(cents * 0.029) + 30; }

  function sampleCatalog(school) {
    var price = school === 'goninjaV' ? 27900 : 29900;
    var slots = [
      ['2027-05-14', '18:15', 'Fri, May 14 · 6:15 PM'],
      ['2027-05-15', '10:45', 'Sat, May 15 · 10:45 AM'],
      ['2027-05-15', '13:00', 'Sat, May 15 · 1:00 PM'],
      ['2027-05-15', '15:15', 'Sat, May 15 · 3:15 PM'],
      ['2027-05-16', '10:45', 'Sun, May 16 · 10:45 AM'],
      ['2027-05-16', '13:00', 'Sun, May 16 · 1:00 PM'],
      ['2027-05-16', '15:15', 'Sun, May 16 · 3:15 PM'],
    ].map(function (row, i) {
      return { slotId: 'sl_' + i, date: row[0], time: row[1], when: row[2] + ' · 105 min' };
    });
    return {
      locationId: school, schoolName: SCHOOLS[school] || 'Go Ninja', brand: 'goninja',
      packages: [
        { packageId: 'pk_basic', name: 'Ninja Party', durationMin: 105, priceCents: price, priceLabel: money(price), depositCents: 0, guestCapacity: 25 },
      ],
      slots: slots,
    };
  }

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var api = qs('api');
    var school = qs('school') || 'goninjaV';
    if (!SCHOOLS[school]) school = 'goninjaV';
    var live = !!api && permittedApi(api);
    var step = qs('step') || 'slot';
    var price = school === 'goninjaV' ? 27900 : 29900;
    var cardFee = fee(price);

    var state = {
      api: api, school: school, live: live, sample: !live, step: step,
      catalog: null, slotId: 'sl_1', packageId: 'pk_basic', guestCount: 12,
      childFirst: 'Riley', childLast: '', hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test',
      age: '8', theme: 'Stars', allergies: 'peanuts', notes: 'Cake in the party room', agree: true,
      busy: false, error: '', paid: step === 'confirm' || step === 'rsvp' || step === 'waiver' || step === 'host' || step === 'tip' || step === 'roster' || step === 'tipped',
    };

    function apiGet(path) { return fetch(api + path).then(function (r) { return r.json(); }); }
    function apiPost(path, body) {
      return fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) { return r.json(); });
    }

    function loadCatalog() {
      if (!live) { state.catalog = sampleCatalog(school); render(); return; }
      render();
      apiGet('/v1/public/party-booking/options?locationId=' + encodeURIComponent(school)).then(function (body) {
        state.catalog = (body && body.catalog) ? body.catalog : sampleCatalog(school);
        render();
      }).catch(function () { state.catalog = sampleCatalog(school); state.sample = true; render(); });
    }

    function quote() {
      var pkg = (state.catalog.packages || []).filter(function (p) { return p.packageId === state.packageId; })[0] || state.catalog.packages[0];
      var base = pkg ? pkg.priceCents : price;
      var extra = fee(base);
      return { pkg: pkg, base: base, fee: extra, total: base + extra };
    }

    function shortLink() {
      return 'https://goninja.live/sample0515';
    }

    function go(next) { state.step = next; state.error = ''; render(); }

    function pay() {
      state.error = '';
      if (!state.childFirst.trim()) { state.error = 'Add the birthday child’s first name.'; render(); return; }
      if (!state.age) { state.error = 'Add the child’s age.'; render(); return; }
      if (!/.+@.+\..+/.test(state.hostEmail)) { state.error = 'Add your email.'; render(); return; }
      var payload = {
        locationId: school, slotId: state.slotId, packageId: state.packageId,
        guestCount: Number(state.guestCount) || 1,
        childName: state.childFirst + ' Sample', childAge: state.age,
        contact: { name: state.hostName, email: state.hostEmail },
        waiver: { signerName: state.hostName, accepted: true },
        opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-preview-token' },
      };
      if (!live) { state.paid = true; go('confirm'); return; }
      state.busy = true; render();
      apiPost('/v1/public/party-booking/book', payload).then(function () {
        state.busy = false; state.paid = true; go('confirm');
      }).catch(function () { state.busy = false; state.error = 'The sandbox payment did not go through.'; render(); });
    }

    function slotHtml() {
      var cat = state.catalog;
      var h = '<h1>Pick a party time</h1><p class="pb-lede">' + esc(cat.schoolName) + ' · 105 minutes · paid in full, no deposit.</p>';
      h += '<div class="pb-slots">';
      cat.slots.forEach(function (s) {
        h += '<button type="button" class="pb-slot' + (state.slotId === s.slotId ? ' on' : '') + '" data-pb="slot" data-v="' + esc(s.slotId) + '">' + esc(s.when) + '</button>';
      });
      h += '</div><p class="pb-note">' + esc(cat.packages[0].name) + ' · ' + esc(cat.packages[0].priceLabel) + '</p>';
      h += '<button type="button" class="pb-btn" data-pb="next" data-v="details">Continue</button>';
      return h;
    }

    function detailsHtml() {
      return '<h1>Birthday child</h1><p class="pb-lede">We need this now, so nobody has to email you for the name.</p>' +
        '<label class="pb-field"><span>Child’s first name</span><input data-pb="childFirst" value="' + esc(state.childFirst) + '"></label>' +
        '<label class="pb-field"><span>Last name, if different</span><input data-pb="childLast" value="' + esc(state.childLast) + '" placeholder="Same as yours if blank"></label>' +
        '<label class="pb-field"><span>Age</span><input data-pb="age" inputmode="numeric" value="' + esc(state.age) + '"></label>' +
        '<label class="pb-field"><span>Your email</span><input data-pb="hostEmail" type="email" value="' + esc(state.hostEmail) + '"></label>' +
        '<label class="pb-field"><span>Theme, optional</span><input data-pb="theme" value="' + esc(state.theme) + '"></label>' +
        '<label class="pb-field"><span>Allergies, optional</span><input data-pb="allergies" value="' + esc(state.allergies) + '"></label>' +
        '<label class="pb-field"><span>Notes, optional</span><input data-pb="notes" value="' + esc(state.notes) + '"></label>' +
        '<label class="pb-field"><span>Headcount estimate</span><input data-pb="guestCount" inputmode="numeric" value="' + esc(String(state.guestCount)) + '"></label>' +
        '<button type="button" class="pb-btn" data-pb="next" data-v="pay">Continue to payment</button>';
    }

    function payHtml() {
      var q = quote();
      return '<h1>Pay in full</h1><p class="pb-lede">Authorize.net sandbox. No deposit. A tip is not part of this payment.</p>' +
        '<dl class="pb-summary"><div><dt>Party</dt><dd>' + money(q.base) + '</dd></div>' +
        '<div><dt>Tax</dt><dd>$0.00</dd></div>' +
        '<div><dt>Card fee</dt><dd>' + money(q.fee) + '</dd></div>' +
        '<div><dt>Due now</dt><dd>' + money(q.total) + '</dd></div></dl>' +
        '<p class="pb-note">The card stays with Accept.js. This preview sends a sandbox token only.</p>' +
        '<button type="button" class="pb-btn" data-pb="pay">' + (state.busy ? 'Paying…' : 'Pay with Authorize.net sandbox') + '</button>';
    }

    function confirmHtml() {
      var q = quote();
      var slot = state.catalog.slots.filter(function (s) { return s.slotId === state.slotId; })[0];
      return '<div class="pb-confirm"><h1>You’re booked</h1>' +
        '<p class="pb-lede">' + esc(state.childFirst) + '\'s Birthday Party</p>' +
        '<p>' + esc(slot ? slot.when : '') + '<br>' + esc(state.catalog.schoolName) + '</p>' +
        '<p class="pb-link">' + esc(shortLink()) + '</p>' +
        '<p class="pb-note">Short link status: sample. If TinyURL is off, the confirmation uses the public party page instead of an internal address.</p>' +
        '<p>' + esc(FAQ) + '</p><p>' + esc(TIP) + '</p>' +
        '<p>The party room has tables for cake and gifts. Park in the school lot and use the front door.</p>' +
        '<p class="pb-note">Paid ' + money(q.total) + ' in the sandbox. Nothing was sent.</p>' +
        '<a class="pb-btn ghost" href="' + esc((live ? api : '') + '/v1/public/party-booking/book/SAMPLE/calendar.ics') + '">Add to calendar</a>' +
        '<button type="button" class="pb-btn" data-pb="next" data-v="rsvp">Open the RSVP page</button></div>';
    }

    function rsvpHtml() {
      return '<p class="kicker">Birthday party</p><h1>Celebrate ' + esc(state.childFirst) + '\'s Birthday at Go Ninja!</h1>' +
        '<p class="pb-lede">' + esc(state.childFirst) + '\'s Birthday Party · Free for guests · 25 spots</p>' +
        '<img alt="" src="../../images/event-banners/party.svg" width="358" height="120">' +
        '<p>' + esc(state.catalog.schoolName) + ' · Sat, May 15 · 10:45 AM · age ' + esc(state.age) + '</p>' +
        '<p>' + esc(FAQ) + '</p>' +
        '<p class="pb-quiet">I agree to receive texts from ' + esc(state.catalog.schoolName) + ' about this party. Reply STOP to opt out.</p>' +
        '<label class="pb-field"><span>Child’s name</span><input value="Quinn Sample"></label>' +
        '<label class="pb-field"><span>Age</span><input value="7"></label>' +
        '<button type="button" class="pb-btn" data-pb="next" data-v="waiver">Sign the waiver</button>';
    }

    function waiverHtml() {
      return '<h1>Party guest waiver</h1><p class="pb-lede">Each child on the course signs before the RSVP is accepted.</p>' +
        '<div class="pb-card"><p>Go Ninja guest waiver for Quinn Sample, age 7.</p>' +
        '<label class="pb-check-row"><input type="checkbox" checked><span>I agree to the electronic signature.</span></label>' +
        '<label class="pb-field"><span>Parent signature</span><input value="Alex Sample"></label></div>' +
        '<button type="button" class="pb-btn" data-pb="next" data-v="host">Host list</button>';
    }

    function hostHtml() {
      return '<h1>Host list</h1><p class="pb-lede">' + esc(state.childFirst) + ' Sample · Sat, May 15 · 10:45 AM</p>' +
        '<p><strong>1</strong> RSVP’d · <strong>25</strong> spots · <strong>0</strong> waivers missing</p>' +
        '<ul><li><strong>Quinn S.</strong><span> Age 7 · Waiver signed</span></li></ul>' +
        '<p class="pb-link">' + esc(shortLink()) + '</p>' +
        '<p class="pb-note">This host link is private. The RSVP link does not open this list.</p>' +
        '<button type="button" class="pb-btn ghost" data-pb="next" data-v="tip">After the party</button>';
    }

    function tipHtml() {
      var thanked = state.step === 'tipped';
      var presets = [10, 15, 20].map(function (n) {
        return '<button type="button" class="pb-slot">' + n + '% · ' + money(Math.round(price * n / 100)) + '</button>';
      }).join('');
      return '<h1>Add a tip</h1><p>' + esc(TIP) + '</p>' +
        (thanked ? '<p class="pb-note">Thank you. Drew Coach will see this on the party staff row. It is not part of the party price.</p>' : '<div class="pb-slots">' + presets + '</div><label class="pb-field"><span>Custom amount</span><input value="20.00"></label><button type="button" class="pb-btn" data-pb="next" data-v="tipped">Add tip in sandbox</button>') +
        '<button type="button" class="pb-btn ghost" data-pb="next" data-v="roster">Staff sheet</button>';
    }

    function rosterHtml() {
      return '<h1>Party sheet</h1><p class="pb-lede">' + esc(state.catalog.schoolName) + ' · May 15</p>' +
        '<p><strong>' + esc(state.childFirst) + ' Sample</strong> · age ' + esc(state.age) + '<br>Allergies: peanuts<br>Host: Jordan Sample<br>Paid: ' + money(quote().total) + '<br>RSVP 1 / 25 · waivers 1/1<br>Staff: Drew Coach</p>' +
        '<button type="button" class="pb-btn ghost">Print headcount</button>';
    }

    function render() {
      if (!state.catalog) { el.innerHTML = '<div class="pb-card"><p class="pb-note">Loading party times…</p></div>'; return; }
      var body = state.step === 'details' ? detailsHtml()
        : state.step === 'pay' ? payHtml()
        : state.step === 'confirm' ? confirmHtml()
        : state.step === 'rsvp' ? rsvpHtml()
        : state.step === 'waiver' ? waiverHtml()
        : state.step === 'host' ? hostHtml()
        : state.step === 'tip' || state.step === 'tipped' ? tipHtml()
        : state.step === 'roster' ? rosterHtml()
        : slotHtml();
      if (state.error) body = '<div class="pb-error">' + esc(state.error) + '</div>' + body;
      el.innerHTML = '<div class="pb-card">' + body + '</div>';
      el.querySelectorAll('[data-pb]').forEach(function (node) {
        var act = node.getAttribute('data-pb');
        if (act === 'slot') node.addEventListener('click', function () { state.slotId = node.getAttribute('data-v'); render(); });
        else if (act === 'next') node.addEventListener('click', function () { go(node.getAttribute('data-v')); });
        else if (act === 'pay') node.addEventListener('click', pay);
        else node.addEventListener('input', function () { state[act] = node.value; });
      });
    }

    loadCatalog();
  }

  root.CrmPartyBooking = { mount: mount };
})(typeof window !== 'undefined' ? window : this);
