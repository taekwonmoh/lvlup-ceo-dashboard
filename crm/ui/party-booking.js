/* Public Go Ninja birthday-party booking page (the "parties join page").
 *
 * A website visitor picks a Go Ninja location's open slot + party package, enters the
 * birthday child + a contact, agrees to the host waiver, and submits. That records a
 * PENDING booking (POST /v1/public/party-booking/book) and shows a confirmation with the
 * date/time, guest count, price, and an "Add to calendar" link. NO payment is taken here:
 * paying/confirming the party is the gated COMPLETE step the studio runs later
 * (PARTY_BOOKING_ENABLED), so this page never collects a card and never charges.
 *
 * Live vs sample: a live run needs an `api` origin on the permitted list (staff-env) and a
 * Go Ninja `school`. Otherwise the page renders a sample catalog so the flow demos with no
 * backend. Backend contract: GET .../options?locationId=, POST .../book. */
(function (root) {
  var SCHOOLS = { goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona' };

  function qs(name) { try { return new URLSearchParams(location.search).get(name) || ''; } catch (err) { return ''; } }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(cents) { return '$' + (Math.round(Number(cents) || 0) / 100).toFixed(2); }
  function permittedApi(origin) { try { return !!(root.CrmStaffEnv && root.CrmStaffEnv.permitted(origin)); } catch (err) { return false; } }

  function sampleCatalog(school) {
    return {
      locationId: school, schoolName: SCHOOLS[school] || 'Go Ninja', brand: 'goninja',
      packages: [
        { packageId: 'pk_basic', name: 'Ninja Party', durationMin: 90, priceCents: 29900, priceLabel: '$299.00', depositCents: 10000, guestCapacity: 15 },
        { packageId: 'pk_plus', name: 'Ninja Party Plus', durationMin: 120, priceCents: 39900, priceLabel: '$399.00', depositCents: 10000, guestCapacity: 25 },
      ],
      slots: [
        { slotId: 'sl_1', when: 'Sat, Jan 10 · 10:00 AM', date: '2027-01-10', time: '10:00' },
        { slotId: 'sl_2', when: 'Sat, Jan 10 · 1:00 PM', date: '2027-01-10', time: '13:00' },
        { slotId: 'sl_3', when: 'Sun, Jan 11 · 11:00 AM', date: '2027-01-11', time: '11:00' },
      ],
      addons: [
        { addonId: 'ad_pizza', code: 'pizza', name: 'Pizza package', description: 'Two large pizzas + drinks', priceLabel: '$45.00', perGuest: false },
        { addonId: 'ad_tshirt', code: 'tshirt', name: 'Party t-shirt', description: 'For the birthday star and guests', priceLabel: '$12.00 / guest', perGuest: true },
      ],
    };
  }

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var api = qs('api');
    var school = qs('school') || 'goninjaW';
    if (!SCHOOLS[school]) school = 'goninjaW';
    var live = !!api && permittedApi(api);

    var state = {
      api: api, school: school, live: live, sample: !live,
      catalog: null, slotId: '', packageId: '', guestCount: 10, addons: {},
      childName: '', childAge: '', hostName: '', hostEmail: '', agree: false,
      busy: false, error: '', confirmed: null,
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
        state.enabled = !!(body && body.enabled);
        render();
      }).catch(function () { state.catalog = sampleCatalog(school); state.sample = true; render(); });
    }

    function submit() {
      if (state.busy) return;
      state.error = '';
      if (!state.slotId) { state.error = 'Pick a party time.'; render(); return; }
      if (!state.packageId) { state.error = 'Pick a party package.'; render(); return; }
      if (!state.childName.trim()) { state.error = 'Enter the birthday child’s name.'; render(); return; }
      if (!state.hostName.trim()) { state.error = 'Enter your name.'; render(); return; }
      if (!/.+@.+\..+/.test(state.hostEmail)) { state.error = 'Enter a valid email.'; render(); return; }
      if (!state.agree) { state.error = 'Please agree to the party waiver to book.'; render(); return; }
      var addonIds = Object.keys(state.addons).filter(function (k) { return state.addons[k]; });
      var payload = {
        locationId: school, slotId: state.slotId, packageId: state.packageId,
        guestCount: Number(state.guestCount) || 1, childName: state.childName, childAge: state.childAge,
        contact: { name: state.hostName, email: state.hostEmail }, addons: addonIds,
        waiver: { signerName: state.hostName, accepted: true },
      };
      if (!live) {
        var pkg = state.catalog.packages.filter(function (p) { return p.packageId === state.packageId; })[0];
        var slot = state.catalog.slots.filter(function (s) { return s.slotId === state.slotId; })[0];
        state.confirmed = { bookingKey: 'SAMPLE-KEY', when: slot ? slot.when : '', childName: state.childName, guestCount: payload.guestCount, quote: { totalCents: pkg ? pkg.priceCents : 0, subtotalCents: pkg ? pkg.priceCents : 0 }, sample: true };
        render(); return;
      }
      state.busy = true; render();
      apiPost('/v1/public/party-booking/book', payload).then(function (body) {
        state.busy = false;
        if (body && body.booking && body.booking.bookingKey) { state.confirmed = body.booking; state.error = ''; }
        else state.error = (body && body.error && body.error.message) || 'We could not record that party. Please try again.';
        render();
      }).catch(function () { state.busy = false; state.error = 'Something went wrong. Please try again.'; render(); });
    }

    function confirmationHtml() {
      var c = state.confirmed;
      var icsLink = (live && c.bookingKey) ? (api + '/v1/public/party-booking/book/' + encodeURIComponent(c.bookingKey) + '/calendar.ics') : '';
      return '<div class="pb-card pb-confirm">' +
        '<div class="pb-check">🎉</div>' +
        '<h1>Your party is reserved!</h1>' +
        '<p class="pb-lede">We’ve held <strong>' + esc(c.when || '') + '</strong> for ' + esc(c.childName || 'the birthday star') + '.</p>' +
        '<dl class="pb-summary">' +
          '<div><dt>When</dt><dd>' + esc(c.when || '') + '</dd></div>' +
          '<div><dt>Guests</dt><dd>' + esc(String(c.guestCount || '')) + '</dd></div>' +
          '<div><dt>Package total</dt><dd>' + money(c.quote && c.quote.totalCents) + '</dd></div>' +
        '</dl>' +
        '<p class="pb-note">No payment was taken. Our team will reach out to confirm the details and arrange any deposit.</p>' +
        (icsLink ? '<a class="pb-btn ghost" href="' + esc(icsLink) + '">Add to calendar</a>' : '') +
        (c.sample ? '<p class="pb-note">This is a sample confirmation — no booking was saved.</p>' : '') +
      '</div>';
    }

    function formHtml() {
      var cat = state.catalog;
      var h = '<div class="pb-card">';
      h += '<h1>Book a birthday party</h1>';
      h += '<p class="pb-lede">' + esc(cat.schoolName) + ' · pick a time and package to reserve your party. No payment today.</p>';
      if (state.error) h += '<div class="pb-error">' + esc(state.error) + '</div>';

      h += '<fieldset class="pb-group"><legend>Pick a time</legend><div class="pb-slots">';
      if (!cat.slots.length) h += '<p class="pb-note">No open party times right now — please check back soon.</p>';
      cat.slots.forEach(function (s) {
        h += '<button type="button" class="pb-slot' + (state.slotId === s.slotId ? ' on' : '') + '" data-pb="slot" data-v="' + esc(s.slotId) + '">' + esc(s.when) + '</button>';
      });
      h += '</div></fieldset>';

      h += '<fieldset class="pb-group"><legend>Pick a package</legend><div class="pb-packages">';
      cat.packages.forEach(function (p) {
        h += '<button type="button" class="pb-pkg' + (state.packageId === p.packageId ? ' on' : '') + '" data-pb="pkg" data-v="' + esc(p.packageId) + '">' +
          '<span class="pb-pkg-name">' + esc(p.name) + '</span>' +
          '<span class="pb-pkg-price">' + esc(p.priceLabel) + '</span>' +
          '<span class="pb-pkg-meta">' + esc(String(p.durationMin)) + ' min' + (p.guestCapacity ? ' · up to ' + esc(String(p.guestCapacity)) + ' guests' : '') + '</span>' +
        '</button>';
      });
      h += '</div></fieldset>';

      if (cat.addons && cat.addons.length) {
        h += '<fieldset class="pb-group"><legend>Add-ons <em>(optional)</em></legend>';
        cat.addons.forEach(function (a) {
          h += '<label class="pb-check-row"><input type="checkbox" data-pb="addon" data-v="' + esc(a.addonId) + '"' + (state.addons[a.addonId] ? ' checked' : '') + '>' +
            '<span><strong>' + esc(a.name) + '</strong> — ' + esc(a.priceLabel) + (a.description ? '<br><span class="pb-quiet">' + esc(a.description) + '</span>' : '') + '</span></label>';
        });
        h += '</fieldset>';
      }

      h += '<fieldset class="pb-group"><legend>Party details</legend>' +
        '<label class="pb-field"><span>Birthday child’s name</span><input type="text" data-pb="childName" value="' + esc(state.childName) + '" autocomplete="off"></label>' +
        '<label class="pb-field"><span>Child’s age <em>(optional)</em></span><input type="text" inputmode="numeric" data-pb="childAge" value="' + esc(state.childAge) + '"></label>' +
        '<label class="pb-field"><span>Number of guests</span><input type="number" min="1" max="100" data-pb="guestCount" value="' + esc(String(state.guestCount)) + '"></label>' +
        '<label class="pb-field"><span>Your name</span><input type="text" data-pb="hostName" value="' + esc(state.hostName) + '" autocomplete="name"></label>' +
        '<label class="pb-field"><span>Your email</span><input type="email" data-pb="hostEmail" value="' + esc(state.hostEmail) + '" autocomplete="email"></label>' +
      '</fieldset>';

      h += '<label class="pb-check-row pb-agree"><input type="checkbox" data-pb="agree"' + (state.agree ? ' checked' : '') + '>' +
        '<span>I agree to the Go Ninja party waiver and cancellation policy.</span></label>';

      h += '<button type="button" class="pb-btn" data-pb="submit"' + (state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Reserving…' : 'Request this party') + '</button>';
      h += '<p class="pb-note">No card is collected and nothing is charged here. We’ll confirm your party by email.</p>';
      h += '</div>';
      return h;
    }

    function render() {
      if (!state.catalog) { el.innerHTML = '<div class="pb-card"><p class="pb-note">Loading party options…</p></div>'; return; }
      el.innerHTML = state.confirmed ? confirmationHtml() : formHtml();
      el.querySelectorAll('[data-pb]').forEach(function (node) {
        var act = node.getAttribute('data-pb');
        if (act === 'slot') node.addEventListener('click', function () { state.slotId = node.getAttribute('data-v'); render(); });
        else if (act === 'pkg') node.addEventListener('click', function () { state.packageId = node.getAttribute('data-v'); render(); });
        else if (act === 'addon') node.addEventListener('change', function () { state.addons[node.getAttribute('data-v')] = node.checked; });
        else if (act === 'agree') node.addEventListener('change', function () { state.agree = node.checked; });
        else if (act === 'submit') node.addEventListener('click', submit);
        else if (act === 'childName') node.addEventListener('input', function () { state.childName = node.value; });
        else if (act === 'childAge') node.addEventListener('input', function () { state.childAge = node.value; });
        else if (act === 'guestCount') node.addEventListener('input', function () { state.guestCount = node.value; });
        else if (act === 'hostName') node.addEventListener('input', function () { state.hostName = node.value; });
        else if (act === 'hostEmail') node.addEventListener('input', function () { state.hostEmail = node.value; });
      });
    }

    loadCatalog();
  }

  root.CrmPartyBooking = { mount: mount };
})(typeof window !== 'undefined' ? window : this);
