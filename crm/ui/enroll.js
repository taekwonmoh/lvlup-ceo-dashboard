/* Front-desk enrollment + the family's phone finish page. Sample preview only.
 * Dry run: no card is charged. The front desk configures the plan, discount, and
 * start date, then hands off to the family's phone (link/QR) where THEY enter
 * their own card to finish. Prices are sample (some pulled from GymDesk, the rest
 * are placeholders) — swap the real numbers in MEMBERSHIPS below. */
(function (root) {
  'use strict';

  // Schools come from the shared preview data when present.
  var SCHOOLS = (root.CRM_PREVIEW && root.CRM_PREVIEW.schools) || [
    { id: 'waunakee', name: 'Waunakee', brand: 'LVLUP' },
    { id: 'eastmad', name: 'East Madison', brand: 'LVLUP' },
    { id: 'verona', name: 'Verona', brand: 'LVLUP' },
    { id: 'deforest', name: 'DeForest', brand: 'LVLUP' },
    { id: 'goninjaW', name: 'Go Ninja Waunakee', brand: 'Go Ninja' },
    { id: 'goninjaV', name: 'Go Ninja Verona', brand: 'Go Ninja' },
  ];

  // Membership catalog. `real: true` = a price confirmed in GymDesk; otherwise it
  // is a labeled placeholder to finalize. cents is the recurring price; `every`
  // is the billing unit shown to the family.
  var MEMBERSHIPS = {
    LVLUP: [
      { id: 'standard', name: 'Standard — unlimited classes', cents: 18900, every: 'mo' },
      { id: 'mini', name: 'Mini Tigers (1× / week)', cents: 11900, every: 'mo', sample: true },
      { id: 'adp', name: 'Athlete Development (ADP)', cents: 25900, every: 'mo', upgrade: true },
      { id: 'tiger', name: 'Tiger Leaders', cents: 24900, every: 'mo', upgrade: true },
      { id: 'legacy', name: 'Legacy', cents: 34900, every: 'mo', sample: true, upgrade: true },
    ],
    'Go Ninja': (function () {
      var GP = (root.CrmPrices && root.CrmPrices.goninja) || {};
      return [
        { id: 'ma57', name: 'Movement Academy (Ages 5–7)', cents: GP.academyAges57Cents || 13900, every: 'session', sample: true, note: '8-week session — verify the rate' },
        { id: 'ma812', name: 'Movement Academy (Ages 8–12)', cents: GP.academyAges812Cents || 15900, every: 'session', sample: true, note: '8-week session — verify the rate' },
        { id: 'afterschool', name: 'After School (per week)', cents: GP.afterSchoolWeekCents || 12900, every: 'wk', sample: true, note: 'placeholder — verify the rate' },
        { id: 'camp', name: 'Summer Camp (per week)', cents: GP.campWeekCents || 29900, every: 'wk', real: true, note: 'Aug weeks are $319' },
      ];
    })(),
  };

  var DISCOUNTS = [
    { id: 'none', label: 'No discount', kind: 'none' },
    { id: 'fam30', label: 'Family discount — 30% (Waunakee)', kind: 'pct', pct: 30 },
    { id: 'fam50', label: 'Family discount — 50% (Verona / E. Mad / DeForest)', kind: 'pct', pct: 50 },
    { id: 'lvmember', label: 'LVLUP member rate (at Go Ninja)', kind: 'pct', pct: 10, sample: true, goninjaOnly: true },
    { id: 'promo', label: 'Promo code…', kind: 'promo' },
  ];

  // Which discounts make sense for a school's brand. Go Ninja offerings get the
  // cross-brand LVLUP-member rate; LVLUP schools get the family (sibling) rates.
  function discountsFor(schoolId) {
    var ids = brandOf(schoolId) === 'Go Ninja' ? ['none', 'lvmember', 'promo'] : ['none', 'fam30', 'fam50', 'promo'];
    return DISCOUNTS.filter(function (d) { return ids.indexOf(d.id) >= 0; });
  }

  var PATHS = [
    { id: 'trial', label: 'Free trial class' },
    { id: 'new', label: 'New membership' },
    { id: 'upgrade', label: 'Upgrade membership' },
  ];

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(cents) {
    return '$' + (Math.round(cents) / 100).toFixed(2);
  }
  function schoolById(id) {
    return SCHOOLS.filter(function (s) { return s.id === id; })[0] || SCHOOLS[0];
  }
  function brandOf(schoolId) {
    return schoolById(schoolId).brand;
  }
  function membershipsFor(schoolId, path) {
    var list = MEMBERSHIPS[brandOf(schoolId)] || [];
    if (path === 'upgrade') { var up = list.filter(function (m) { return m.upgrade; }); if (up.length) return up; }
    return list;
  }
  function membershipById(schoolId, id) {
    return (MEMBERSHIPS[brandOf(schoolId)] || []).filter(function (m) { return m.id === id; })[0] || null;
  }
  function discountById(id) {
    return DISCOUNTS.filter(function (d) { return d.id === id; })[0] || DISCOUNTS[0];
  }
  function everyLabel(every) {
    return every === 'wk' ? 'week' : every === 'session' ? 'session' : 'month';
  }
  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function prettyDate(iso) {
    if (!iso) return '';
    var d = new Date(iso + 'T12:00:00');
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }

  // Price after the selected discount. Trials are free.
  function quote(sel) {
    if (sel.path === 'trial') {
      return { trial: true, baseCents: 0, discountCents: 0, dueCents: 0, every: '' };
    }
    var m = membershipById(sel.school, sel.plan) || membershipsFor(sel.school, sel.path)[0];
    var base = m ? m.cents : 0;
    var d = discountById(sel.discount);
    var off = 0;
    var allowed = !d.goninjaOnly || brandOf(sel.school) === 'Go Ninja';   // cross-brand rate is Go Ninja only
    if (!allowed) off = 0;
    else if (d.kind === 'pct') off = Math.round(base * d.pct / 100);
    else if (d.kind === 'amt') off = Math.min(d.amountCents, base);
    else if (d.kind === 'promo' && (sel.promo || '').trim()) off = Math.round(base * 0.1); // sample promo = 10%
    return { trial: false, plan: m, baseCents: base, discountCents: off, dueCents: Math.max(0, base - off), every: m ? m.every : 'mo' };
  }

  // The family-facing finish URL (same folder as the current page), with the
  // selection carried in the hash so the phone opens pre-filled.
  function enrollUrl(sel) {
    var base = location.pathname.replace(/[^/]*$/, 'enroll.html');
    return location.origin + base + '#d=' + encodeURIComponent(JSON.stringify(sel));
  }
  function decodeHash() {
    var h = location.hash || '';
    var i = h.indexOf('#d=');
    if (i < 0) return null;
    try { return JSON.parse(decodeURIComponent(h.slice(i + 3))); } catch (e) { return null; }
  }

  // ─────────────────────────── Front-desk modal ───────────────────────────
  var deskState = null;
  function openDesk(opts) {
    opts = opts || {};
    var school = opts.school && opts.school !== 'all' ? opts.school : 'waunakee';
    deskState = {
      path: 'new',
      school: school,
      plan: (membershipsFor(school, 'new')[0] || {}).id || '',
      discount: 'none',
      promo: '',
      start: today(),
      family: '',
      handoff: '',
    };
    var host = document.getElementById('enroll-desk-root');
    if (!host) { host = document.createElement('div'); host.id = 'enroll-desk-root'; document.body.appendChild(host); }
    renderDesk();
    document.addEventListener('keydown', escClose);
  }
  function closeDesk() {
    var host = document.getElementById('enroll-desk-root');
    if (host) host.remove();
    document.removeEventListener('keydown', escClose);
    deskState = null;
  }
  function escClose(e) { if (e.key === 'Escape') closeDesk(); }

  function deskBody() {
    var s = deskState;
    var q = quote(s);
    var school = schoolById(s.school);
    var h = '';
    // Path
    h += '<div class="en-label">What are they here for?</div><div class="en-chips">' +
      PATHS.map(function (p) {
        return '<button type="button" class="en-chip' + (s.path === p.id ? ' on' : '') + '" data-en="path" data-v="' + p.id + '">' + esc(p.label) + '</button>';
      }).join('') + '</div>';
    // School
    h += '<label class="en-field"><span>School</span><select data-en="school">' +
      SCHOOLS.map(function (o) { return '<option value="' + o.id + '"' + (o.id === s.school ? ' selected' : '') + '>' + esc(o.name) + '</option>'; }).join('') +
      '</select></label>';
    if (s.path === 'trial') {
      h += '<label class="en-field"><span>First class date</span><input type="date" data-en="start" value="' + esc(s.start) + '"></label>';
    } else {
      // Membership
      var list = membershipsFor(s.school, s.path);
      h += '<label class="en-field"><span>' + (s.path === 'upgrade' ? 'Upgrade to' : 'Membership') + '</span><select data-en="plan">' +
        list.map(function (m) {
          var price = money(m.cents) + '/' + everyLabel(m.every);
          return '<option value="' + m.id + '"' + (m.id === s.plan ? ' selected' : '') + '>' + esc(m.name) + ' · ' + price + '</option>';
        }).join('') + '</select>' +
        (q.plan && q.plan.sample ? '<small class="en-note"><span class="sample-tag">⚠ Sample price</span> ' + esc(q.plan.note || 'Confirm the real rate before you enroll.') + '</small>' : (q.plan && q.plan.note ? '<small class="en-note">' + esc(q.plan.note) + '</small>' : '')) +
        '</label>';
      // Discount
      h += '<label class="en-field"><span>Discount or promotion</span><select data-en="discount">' +
        discountsFor(s.school).map(function (d) { return '<option value="' + d.id + '"' + (d.id === s.discount ? ' selected' : '') + '>' + esc(d.label) + '</option>'; }).join('') +
        '</select>' +
        (discountById(s.discount).sample ? '<small class="en-note">⚠ Sample rate — set your real LVLUP-member discount.</small>' : '') +
        '</label>';
      if (s.discount === 'promo') h += '<label class="en-field"><span>Promo code</span><input type="text" data-en="promo" value="' + esc(s.promo) + '" placeholder="e.g. HOLIDAY10"></label>';
      h += '<label class="en-field"><span>Start date</span><input type="date" data-en="start" value="' + esc(s.start) + '"></label>';
    }
    h += '<label class="en-field"><span>Family name <em>(optional)</em></span><input type="text" data-en="family" value="' + esc(s.family) + '" placeholder="So their phone opens pre-filled"></label>';
    // Review
    h += '<div class="en-review"><div class="en-review-row"><span>' + esc(school.name) + ' · ' + esc((PATHS.filter(function (p) { return p.id === s.path; })[0] || {}).label) + '</span></div>';
    if (q.trial) {
      h += '<div class="en-review-row"><span>Free trial class</span><strong>' + esc(prettyDate(s.start)) + '</strong></div>';
      h += '<div class="en-review-row big"><span>Due today</span><strong>' + money(0) + '</strong></div>';
    } else {
      h += '<div class="en-review-row"><span>' + esc(q.plan ? q.plan.name : '') + '</span><strong>' + money(q.baseCents) + '/' + everyLabel(q.every) + '</strong></div>';
      if (q.discountCents > 0) h += '<div class="en-review-row off"><span>' + esc(discountById(s.discount).label.split(' —')[0].split('…')[0]) + '</span><strong>−' + money(q.discountCents) + '</strong></div>';
      h += '<div class="en-review-row"><span>Starts</span><strong>' + esc(prettyDate(s.start)) + '</strong></div>';
      var dueLabel = q.every === 'wk' ? 'Per week' : q.every === 'session' ? 'Per 8-week session' : 'Billed monthly';
      h += '<div class="en-review-row big"><span>' + dueLabel + '</span><strong>' + money(q.dueCents) + '/' + everyLabel(q.every) + '</strong></div>';
    }
    h += '</div>';
    // Actions / hand-off
    if (!s.handoff) {
      h += '<div class="en-actions"><button type="button" class="en-btn ghost" data-en="finish-desk">Finish at the desk</button>' +
        '<button type="button" class="en-btn primary" data-en="handoff">Send to their phone →</button></div>';
    } else if (s.handoff === 'desk') {
      h += '<div class="en-done"><div class="en-done-mark">✓</div><div><strong>Ready to finish at the desk.</strong><div class="en-note">Collect their details and card on the desk tablet. Sandbox — nothing was charged.</div></div></div>' +
        '<div class="en-actions"><button type="button" class="en-btn ghost" data-en="back">← Back</button></div>';
    } else {
      var url = enrollUrl(deskSelection());
      var qrSrc = 'https://api.qrserver.com/v1/create-qr-code/?size=260x260&margin=10&data=' + encodeURIComponent(url);
      h += '<div class="en-handoff"><div class="en-qr"><img class="en-qr-img" data-en="qrimg" src="' + esc(qrSrc) + '" alt="Enrollment QR code"></div>' +
        '<div class="en-handoff-text"><strong>Have them scan this</strong><p>It opens their enrollment, already filled in. They review it and enter their own card to finish — nothing for the front desk to type.</p>' +
        '<a class="en-link" href="' + esc(url) + '" target="_blank" rel="noopener">Open it here to preview →</a></div></div>' +
        '<div class="en-actions"><button type="button" class="en-btn ghost" data-en="back">← Back</button></div>';
    }
    return h;
  }

  function deskSelection() {
    var s = deskState;
    return { path: s.path, school: s.school, plan: s.plan, discount: s.discount, promo: s.promo, start: s.start, family: s.family };
  }

  function renderDesk() {
    var host = document.getElementById('enroll-desk-root');
    if (!host) return;
    host.innerHTML = '<div class="en-overlay" data-en="overlay"><div class="en-sheet" role="dialog" aria-label="Enroll or upgrade">' +
      '<div class="en-head"><div><h2>Enroll / Upgrade</h2><p>Set it up here, then hand off to their phone.</p></div>' +
      '<button type="button" class="en-x" data-en="close" aria-label="Close">×</button></div>' +
      '<div class="en-scroll">' + deskBody() + '</div></div></div>';
    var overlay = host.querySelector('[data-en="overlay"]');
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeDesk(); });
    host.querySelectorAll('[data-en]').forEach(function (el) {
      var act = el.getAttribute('data-en');
      if (act === 'close') el.addEventListener('click', closeDesk);
      else if (act === 'path') el.addEventListener('click', function () { deskState.path = el.getAttribute('data-v'); deskState.plan = (membershipsFor(deskState.school, deskState.path)[0] || {}).id || ''; deskState.handoff = ''; renderDesk(); });
      else if (act === 'school') el.addEventListener('change', function () { deskState.school = el.value; deskState.plan = (membershipsFor(deskState.school, deskState.path)[0] || {}).id || ''; deskState.discount = 'none'; deskState.handoff = ''; renderDesk(); });
      else if (act === 'plan') el.addEventListener('change', function () { deskState.plan = el.value; deskState.handoff = ''; renderDesk(); });
      else if (act === 'discount') el.addEventListener('change', function () { deskState.discount = el.value; deskState.handoff = ''; renderDesk(); });
      else if (act === 'promo') el.addEventListener('input', function () { deskState.promo = el.value; });
      else if (act === 'start') el.addEventListener('change', function () { deskState.start = el.value; renderDesk(); });
      else if (act === 'family') el.addEventListener('input', function () { deskState.family = el.value; });
      else if (act === 'finish-desk') el.addEventListener('click', function () { deskState.handoff = 'desk'; renderDesk(); });
      else if (act === 'handoff') el.addEventListener('click', function () { deskState.handoff = 'phone'; renderDesk(); });
      else if (act === 'back') el.addEventListener('click', function () { deskState.handoff = ''; renderDesk(); });
      else if (act === 'qrimg') el.addEventListener('error', function () { var box = el.parentNode; if (box) box.innerHTML = '<div class="en-qr-fallback">Scan needs internet. Use the link below instead.</div>'; });
    });
  }

  // ─────────────────────────── Family phone page ───────────────────────────
  var phoneState = null;
  function mountPhone(hostId) {
    var host = document.getElementById(hostId || 'app');
    if (!host) return;
    var sel = decodeHash() || { path: 'new', school: 'waunakee', plan: 'standard', discount: 'none', promo: '', start: today(), family: '' };
    phoneState = { sel: sel, step: 'review', form: { child: '', parent: sel.family || '', email: '', phone: '', waiver: false, cardName: '', cardNum: '', exp: '', cvv: '' } };
    renderPhone(host);
  }
  function phoneValid(f, sel) {
    if (!f.child.trim() || !f.parent.trim() || !/.+@.+\..+/.test(f.email) || !f.waiver) return false;
    if (sel.path === 'trial') return true;
    return !!f.cardName.trim() && f.cardNum.replace(/\D/g, '').length >= 12 && /\d{2}\s*\/\s*\d{2}/.test(f.exp) && f.cvv.replace(/\D/g, '').length >= 3;
  }
  function renderPhone(host) {
    var st = phoneState, sel = st.sel, q = quote(sel), school = schoolById(sel.school);
    var brandClass = school.brand === 'Go Ninja' ? 'ninja' : 'lvlup';
    var h = '<div class="enp ' + brandClass + '">';
    h += '<div class="enp-top"><span class="enp-brand">' + esc(school.brand) + '</span><span class="enp-school">' + esc(school.name) + '</span></div>';
    if (st.step === 'done') {
      h += '<div class="enp-done"><div class="enp-check">✓</div><h1>' + (sel.path === 'trial' ? 'Trial booked!' : 'You’re enrolled!') + '</h1>' +
        '<p>' + esc(st.form.child || 'Your child') + ' is all set' + (sel.path === 'trial' ? ' for a free class on ' + esc(prettyDate(sel.start)) : ', starting ' + esc(prettyDate(sel.start))) + '.</p>' +
        '<div class="enp-sandbox">Sample preview — nothing was charged.</div></div></div>';
      host.innerHTML = h; return;
    }
    // Summary
    h += '<div class="enp-card enp-summary"><div class="enp-sum-title">' +
      (sel.path === 'trial' ? 'Free trial class' : (q.plan ? esc(q.plan.name) : 'Membership')) + '</div>';
    if (sel.path === 'trial') {
      h += '<div class="enp-sum-row"><span>First class</span><strong>' + esc(prettyDate(sel.start)) + '</strong></div><div class="enp-price">Free</div>';
    } else {
      h += '<div class="enp-sum-row"><span>Starts</span><strong>' + esc(prettyDate(sel.start)) + '</strong></div>';
      if (q.discountCents > 0) h += '<div class="enp-sum-row off"><span>' + esc(discountById(sel.discount).label.split(' —')[0].split('…')[0]) + '</span><strong>−' + money(q.discountCents) + '</strong></div>';
      h += '<div class="enp-price">' + money(q.dueCents) + '<small>/' + everyLabel(q.every) + '</small></div>';
    }
    h += '</div>';
    // Details
    h += '<div class="enp-card"><h2>Who’s joining?</h2>' +
      field('child', 'Student’s name', 'text', st.form.child) +
      field('parent', 'Parent / guardian', 'text', st.form.parent) +
      field('email', 'Email', 'email', st.form.email) +
      field('phone', 'Mobile', 'tel', st.form.phone) +
      '<label class="enp-check-row"><input type="checkbox" data-enp="waiver"' + (st.form.waiver ? ' checked' : '') + '> I agree to the liability waiver.</label></div>';
    // Payment (not for trial)
    if (sel.path !== 'trial') {
      h += '<div class="enp-card"><h2>Payment</h2><div class="enp-sandbox small">Sandbox — this never charges a card. Enter any numbers.</div>' +
        field('cardName', 'Name on card', 'text', st.form.cardName) +
        field('cardNum', 'Card number', 'text', st.form.cardNum) +
        '<div class="enp-two">' + field('exp', 'MM / YY', 'text', st.form.exp) + field('cvv', 'CVV', 'text', st.form.cvv) + '</div></div>';
    }
    var ok = phoneValid(st.form, sel);
    h += '<button type="button" class="enp-submit' + (ok ? '' : ' off') + '" data-enp="submit"' + (ok ? '' : ' disabled') + '>' +
      (sel.path === 'trial' ? 'Book my free class' : 'Confirm & enroll') + '</button>';
    h += '<p class="enp-foot">Sample preview on staff.lvlupma.com. Not a real enrollment.</p></div>';
    host.innerHTML = h;
    host.querySelectorAll('[data-enp]').forEach(function (el) {
      var k = el.getAttribute('data-enp');
      if (k === 'waiver') el.addEventListener('change', function () { st.form.waiver = el.checked; renderPhone(host); });
      else if (k === 'submit') el.addEventListener('click', function () { if (phoneValid(st.form, sel)) { st.step = 'done'; renderPhone(host); } });
      else el.addEventListener('input', function () { st.form[k] = el.value; var btn = host.querySelector('[data-enp="submit"]'); if (btn) { var good = phoneValid(st.form, sel); btn.classList.toggle('off', !good); btn.disabled = !good; } });
    });
  }
  function field(key, label, type, val) {
    return '<label class="enp-field"><span>' + esc(label) + '</span><input type="' + type + '" data-enp="' + key + '" value="' + esc(val) + '"></label>';
  }

  root.CrmEnroll = {
    SCHOOLS: SCHOOLS, MEMBERSHIPS: MEMBERSHIPS, DISCOUNTS: DISCOUNTS, PATHS: PATHS,
    quote: quote, enrollUrl: enrollUrl, membershipsFor: membershipsFor, discountsFor: discountsFor,
    openDesk: openDesk, closeDesk: closeDesk, mountPhone: mountPhone,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
