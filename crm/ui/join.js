/* Public per-school "join" landing page (joinwaunakee / joineastmadison / joinverona / …).
 *
 * A cold prospect from the website lands here (the site maps join<school> to this page with
 * ?school=<id>), reads a short pitch, and submits their interest. That POSTs
 * /v1/public/join, which records a CRM lead (source 'join_page') so the front desk follows
 * up. NO account, booking, or payment — this only captures interest, and never asks for a
 * card.
 *
 * Live when `?api=` is a permitted origin; otherwise it submits in sample mode (no backend)
 * so the page demos. The lead write itself is gated server-side by JOIN_PAGES_ENABLED. */
(function (root) {
  var SCHOOLS = {
    waunakee: { name: 'LVLUP Waunakee', brand: 'LVLUP' },
    eastmad: { name: 'LVLUP East Madison', brand: 'LVLUP' },
    verona: { name: 'LVLUP Verona', brand: 'LVLUP' },
    deforest: { name: 'LVLUP DeForest', brand: 'LVLUP' },
    goninjaW: { name: 'Go Ninja Waunakee', brand: 'GO NINJA' },
    goninjaV: { name: 'Go Ninja Verona', brand: 'GO NINJA' },
  };
  // joinwaunakee / joineastmadison / joinverona → canonical school id.
  var SLUGS = { waunakee: 'waunakee', eastmadison: 'eastmad', eastmad: 'eastmad', verona: 'verona', deforest: 'deforest', goninjawaunakee: 'goninjaW', goninjaverona: 'goninjaV' };

  function qs(name) { try { return new URLSearchParams(location.search).get(name) || ''; } catch (err) { return ''; } }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function permittedApi(origin) { try { return !!(root.CrmStaffEnv && root.CrmStaffEnv.permitted(origin)); } catch (err) { return false; } }

  function resolveSchool() {
    var raw = (qs('school') || '').toLowerCase().replace(/[^a-z]/g, '');
    if (SCHOOLS[qs('school')]) return qs('school');
    return SLUGS[raw] || 'waunakee';
  }

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var api = qs('api');
    var school = resolveSchool();
    var live = !!api && permittedApi(api);
    var info = SCHOOLS[school] || SCHOOLS.waunakee;
    var isNinja = info.brand === 'GO NINJA';
    try { document.body.setAttribute('data-brand', isNinja ? 'goninja' : 'lvlup'); } catch (err) { /* preview only */ }

    var state = { name: '', email: '', phone: '', childName: '', childAge: '', interest: '', busy: false, error: '', done: false };

    function post(body) {
      return fetch(api + '/v1/public/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) { return r.json(); });
    }

    function submit() {
      if (state.busy) return;
      state.error = '';
      if (!state.name.trim()) { state.error = 'Please enter your name.'; render(); return; }
      if (!/.+@.+\..+/.test(state.email) && state.phone.replace(/\D/g, '').length < 7) { state.error = 'Add an email or phone so we can reach you.'; render(); return; }
      var body = { school: school, name: state.name, email: state.email, phone: state.phone, childName: state.childName, childAge: state.childAge, interest: state.interest };
      if (!live) { state.done = true; state.sample = true; render(); return; }
      state.busy = true; render();
      post(body).then(function (res) {
        state.busy = false;
        if (res && (res.persisted || res.disabled || res.lead)) { state.done = true; state.disabled = !!(res && res.disabled); state.error = ''; }
        else state.error = (res && res.error && res.error.message) || 'Something went wrong. Please try again.';
        render();
      }).catch(function () { state.busy = false; state.error = 'Something went wrong. Please try again.'; render(); });
    }

    function doneHtml() {
      return '<div class="jn-card jn-done">' +
        '<div class="jn-check">✓</div>' +
        '<h1>Thanks, ' + esc(state.name.split(/\s+/)[0] || 'there') + '!</h1>' +
        '<p class="jn-lede">We’ve got your info for <strong>' + esc(info.name) + '</strong>. Our team will reach out shortly to set up your first class.</p>' +
        (state.sample ? '<p class="jn-note">Sample submission — nothing was saved.</p>' : '') +
      '</div>';
    }

    function formHtml() {
      var h = '<div class="jn-card">';
      h += '<div class="jn-brand' + (isNinja ? ' ninja' : '') + '">' + (isNinja ? 'GO NINJA' : 'LVLUP') + '</div>';
      h += '<h1>' + (isNinja ? 'Start your ninja’s adventure' : 'Start martial arts') + ' at ' + esc(info.name) + '</h1>';
      h += '<p class="jn-lede">Tell us a little about your family and we’ll set up your first class. No commitment — we’ll take it from here.</p>';
      if (state.error) h += '<div class="jn-error">' + esc(state.error) + '</div>';
      h += '<label class="jn-field"><span>Your name</span><input type="text" data-jn="name" value="' + esc(state.name) + '" autocomplete="name"></label>';
      h += '<label class="jn-field"><span>Email</span><input type="email" data-jn="email" value="' + esc(state.email) + '" autocomplete="email"></label>';
      h += '<label class="jn-field"><span>Phone <em>(optional)</em></span><input type="tel" data-jn="phone" value="' + esc(state.phone) + '" autocomplete="tel"></label>';
      h += '<label class="jn-field"><span>Child’s name <em>(optional)</em></span><input type="text" data-jn="childName" value="' + esc(state.childName) + '"></label>';
      h += '<label class="jn-field"><span>Child’s age <em>(optional)</em></span><input type="text" inputmode="numeric" data-jn="childAge" value="' + esc(state.childAge) + '"></label>';
      h += '<label class="jn-field"><span>What are you interested in? <em>(optional)</em></span><input type="text" data-jn="interest" value="' + esc(state.interest) + '" placeholder="' + (isNinja ? 'Ninja classes, parties…' : 'Taekwondo, after-school…') + '"></label>';
      h += '<button type="button" class="jn-btn" data-jn="submit"' + (state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Sending…' : 'Get started') + '</button>';
      h += '<p class="jn-note">We’ll only use this to contact you about classes. No payment, and we never ask for a card here.</p>';
      h += '</div>';
      return h;
    }

    function render() {
      el.innerHTML = state.done ? doneHtml() : formHtml();
      el.querySelectorAll('[data-jn]').forEach(function (node) {
        var act = node.getAttribute('data-jn');
        if (act === 'submit') node.addEventListener('click', submit);
        else node.addEventListener('input', function () { state[act] = node.value; });
      });
    }

    render();
  }

  root.CrmJoin = { mount: mount };
})(typeof window !== 'undefined' ? window : this);
