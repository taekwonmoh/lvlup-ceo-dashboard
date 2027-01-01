/* Post-trial self-serve ENROLL flow for the join pages.
 *
 * A student who finished their trial scans the studio QR → this page. They see the school's
 * memberships (from GET /v1/public/enroll/plans), pick one + a term, enter their info, and
 * send it (POST /v1/public/enroll/member). The server saves a request for the front desk and
 * creates no member; the page says the school will finish it. No raw card is ever collected on the page — card capture is
 * the processor's own tokenizer (Accept.js), wired on at go-live. Nothing here charges.
 *
 * Plans are DATA-DRIVEN: whatever the catalog returns renders. Live when ?api= is permitted;
 * otherwise a sample catalog demos the flow. ?school=<id|slug> picks the school. */
(function (root) {
  var SCHOOLS = {
    waunakee: 'LVLUP Waunakee', eastmad: 'LVLUP East Madison', verona: 'LVLUP Verona',
    deforest: 'LVLUP DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona',
  };
  var SLUGS = { waunakee: 'waunakee', eastmadison: 'eastmad', eastmad: 'eastmad', verona: 'verona', deforest: 'deforest', goninjawaunakee: 'goninjaW', goninjaverona: 'goninjaV' };

  function qs(name) { try { return new URLSearchParams(location.search).get(name) || ''; } catch (err) { return ''; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  /** Whole dollars when it is, and cents when it is not. A price is never rounded. */
  function money(cents) {
    var n = Math.round(Number(cents) || 0);
    return '$' + (n / 100).toFixed(n % 100 ? 2 : 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function permittedApi(origin) { try { return !!(root.CrmStaffEnv && root.CrmStaffEnv.permitted(origin)); } catch (err) { return false; } }

  function resolveSchool() {
    if (SCHOOLS[qs('school')]) return qs('school');
    return SLUGS[(qs('school') || '').toLowerCase().replace(/[^a-z]/g, '')] || 'waunakee';
  }

  function samplePlans() {
    return {
      plans: [
        { planId: 'p_flex', name: 'FLEX — Unlimited (pay as you go)', program: 'taekwondo', amountCents: 21900, prepaid12moCents: 223380, pays: 'a month' },
        { planId: 'p_mini', name: 'Mini Tigers (ages 3–4)', program: 'mini_tiger', amountCents: 11900, prepaid12moCents: 121380, pays: 'a month' },
      ],
      terms: [
        { term: 'monthly', label: 'Monthly', discountPct: 0 },
        { term: 'prepaid_12mo', label: '12-month prepaid', discountPct: 15 },
      ],
    };
  }

  function mount(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var api = qs('api');
    var school = resolveSchool();
    try { document.body.setAttribute('data-brand', /goninja/.test(school) ? 'goninja' : 'lvlup'); } catch (err) { /* preview only */ }
    var live = !!api && permittedApi(api);
    var state = { school: school, catalog: null, planId: '', term: 'monthly', name: '', email: '', childName: '', childAge: '', busy: false, error: '', result: null };

    function apiGet(p) { return fetch(api + p).then(function (r) { return r.json(); }); }
    function apiPost(p, b) { return fetch(api + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(function (r) { return r.json(); }); }

    function load() {
      if (!live) { state.catalog = samplePlans(); render(); return; }
      render();
      apiGet('/v1/public/enroll/plans?school=' + encodeURIComponent(school)).then(function (body) {
        state.catalog = (body && Array.isArray(body.plans)) ? body : { plans: [] };
        render();
      }).catch(function () { state.catalog = { plans: [] }; render(); });
    }

    function selectedPlan() { return (state.catalog.plans || []).filter(function (p) { return p.planId === state.planId; })[0] || null; }
    /** The 12-month price is only on plans that have one, and the server works it out. */
    function yearly(plan) { return state.term === 'prepaid_12mo' && plan.prepaid12moCents != null; }
    function dueFor(plan) { return !plan ? 0 : yearly(plan) ? plan.prepaid12moCents : Number(plan.amountCents || plan.monthlyCents || 0); }
    function paysFor(plan) { return yearly(plan) ? 'for 12 months, paid up front' : (plan.pays || 'a month'); }

    function submit() {
      if (state.busy) return;
      state.error = '';
      if (!state.planId) { state.error = 'Pick a membership.'; render(); return; }
      if (!state.name.trim()) { state.error = 'Enter your name.'; render(); return; }
      if (!state.childName.trim()) { state.error = 'Enter the student’s name.'; render(); return; }
      if (!/.+@.+\..+/.test(state.email)) { state.error = 'Enter the email from your trial sign-in.'; render(); return; }
      var body = { school: school, planId: state.planId, term: state.term, email: state.email, guardianName: state.name, childName: state.childName, childAge: state.childAge };
      if (!live) {
        var plan = selectedPlan();
        state.result = { preview: true, quote: { planName: plan && plan.name, dueTodayCents: dueFor(plan), pays: plan && paysFor(plan) } };
        render(); return;
      }
      state.busy = true; render();
      apiPost('/v1/public/enroll/member', body).then(function (res) {
        state.busy = false;
        if (res && (res.quote || res.persisted)) { state.result = { sent: !!res.persisted, quote: res.quote, introWords: res.introWords }; state.error = ''; }
        else state.error = (res && res.error && res.error.message) || 'We could not start your enrollment. Please see the front desk.';
        render();
      }).catch(function () { state.busy = false; state.error = 'Something went wrong. Please see the front desk.'; render(); });
    }

    function resultHtml() {
      var r = state.result, q = r.quote || {};
      return '<div class="jn-card jn-done">' +
        '<div class="jn-check">' + (r.sent ? '✓' : '★') + '</div>' +
        '<h1>' + (r.sent ? 'We got your sign-up' : 'See the front desk to finish') + '</h1>' +
        '<dl class="jn-summary">' +
          '<div><dt>Membership</dt><dd>' + esc(q.planName || '') + '</dd></div>' +
          '<div><dt>Pays</dt><dd>' + esc(money(q.dueTodayCents) + ' ' + (q.pays || q.termLabel || '')) + '</dd></div>' +
          '<div><dt>Due</dt><dd>' + money(q.dueTodayCents) + '</dd></div>' +
        '</dl>' + (r.introWords ? '<p class="jn-offer">' + esc(r.introWords) + '</p>' : '') +
        '<p class="jn-note">' + (r.sent
          ? 'The school will finish it with you. You are not enrolled yet, and nothing was charged.'
          : 'This page only showed the price. Nothing was saved or charged.') + '</p>' +
      '</div>';
    }

    function formHtml() {
      var cat = state.catalog;
      var terms = cat.terms || samplePlans().terms;
      var h = '<div class="jn-card">';
      h += '<div class="jn-brand' + (/goninja/.test(school) ? ' ninja' : '') + '">' + (/goninja/.test(school) ? 'GO NINJA' : 'LVLUP') + '</div>';
      h += '<h1>Join ' + esc(SCHOOLS[school] || 'LVLUP') + '</h1>';
      h += '<p class="jn-lede"><strong>No contracts. No strings. Cancel anytime.</strong> You finished your trial — pick your membership to get started. No payment on this page.</p>';
      h += '<p class="jn-note">Flex and monthly memberships stay active through the last day already paid. There is no partial refund, and no further bill after that. If you rejoin later, you join at the current rate. 2027 tuition includes all belt tests.</p>';
      if (cat.introCredit) h += '<p class="jn-offer">Enroll the same day as your intro class and get ' + esc(money(cat.introCredit.amountCents)) + ' off your tuition.</p>';
      if (state.error) h += '<div class="jn-error">' + esc(state.error) + '</div>';

      if (terms.length > 1) h += '<div class="jn-terms">' + terms.map(function (t) {
        return '<button type="button" class="jn-term' + (state.term === t.term ? ' on' : '') + '" data-je="term" data-v="' + esc(t.term) + '">' + esc(t.label) + (t.discountPct ? ' <span class="jn-save">save ' + esc(String(t.discountPct)) + '%</span>' : '') + '</button>';
      }).join('') + '</div>';

      h += '<div class="jn-plans">';
      if (!cat.plans.length) h += '<p class="jn-note">No memberships to show here right now. Please ask the front desk.</p>';
      cat.plans.forEach(function (p) {
        h += '<button type="button" class="jn-plan' + (state.planId === p.planId ? ' on' : '') + '" data-je="plan" data-v="' + esc(p.planId) + '">' +
          '<span class="jn-plan-name">' + esc(p.offered ? p.group : p.name) + '</span>' +
          '<span class="jn-plan-price">' + money(dueFor(p)) + ' <small>' + esc(paysFor(p)) + '</small></span>' +
        '</button>';
      });
      h += '</div>';

      h += '<label class="jn-field"><span>Your name</span><input type="text" data-je="name" value="' + esc(state.name) + '" autocomplete="name"></label>';
      h += '<label class="jn-field"><span>Email <em>(the one from your trial)</em></span><input type="email" data-je="email" value="' + esc(state.email) + '" autocomplete="email"></label>';
      h += '<label class="jn-field"><span>Student’s name</span><input type="text" data-je="childName" value="' + esc(state.childName) + '"></label>';
      h += '<button type="button" class="jn-btn" data-je="submit"' + (state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Sending…' : 'Send to the school') + '</button>';
      h += '<p class="jn-note">No card is collected here. A coach finishes payment setup with you — nothing is charged on this page.</p>';
      h += '</div>';
      return h;
    }

    function render() {
      if (!state.catalog) { el.innerHTML = '<div class="jn-card"><p class="jn-note">Loading memberships…</p></div>'; return; }
      el.innerHTML = state.result ? resultHtml() : formHtml();
      el.querySelectorAll('[data-je]').forEach(function (node) {
        var act = node.getAttribute('data-je');
        if (act === 'term') node.addEventListener('click', function () { state.term = node.getAttribute('data-v'); render(); });
        else if (act === 'plan') node.addEventListener('click', function () { state.planId = node.getAttribute('data-v'); render(); });
        else if (act === 'submit') node.addEventListener('click', submit);
        else node.addEventListener('input', function () { state[act] = node.value; });
      });
    }

    load();
  }

  root.CrmJoinEnroll = { mount: mount };
})(typeof window !== 'undefined' ? window : this);
