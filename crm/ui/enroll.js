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
  var MEMBER_SEARCH_MS = 250;
  var deskState = null;
  var memberTimer = null;
  var memberSearchSeq = 0;
  var memberListCache = null;

  function knownSchool(id) {
    return SCHOOLS.some(function (s) { return s.id === id; });
  }
  function schoolName(id) {
    var row = SCHOOLS.filter(function (s) { return s.id === id; })[0];
    return row ? row.name : '';
  }
  function textRank(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && value.name) return String(value.name);
    return '';
  }
  function normalizeHit(row) {
    if (!row || typeof row !== 'object' || !row.id) return null;
    var name = String(row.name || [row.firstName, row.lastName].filter(Boolean).join(' ')).trim();
    if (!name) return null;
    var last = row.lastName ? String(row.lastName) : '';
    return {
      id: String(row.id),
      familyId: row.familyId ? String(row.familyId) : '',
      familyName: row.familyName ? String(row.familyName) : last,
      locationId: String(row.locationId || row.school || ''),
      name: name,
      membership: row.membership ? String(row.membership) : (row.planName ? String(row.planName) : (row.plan ? String(row.plan) : '')),
      rank: textRank(row.rank) || (row.belt && row.belt !== 'Guardian' ? String(row.belt) : ''),
    };
  }
  function previewMembers() {
    var preview = root.CRM_PREVIEW || {};
    var rows = [].concat(preview.family || [], preview.rosterExtra || []);
    var out = [];
    rows.forEach(function (row) {
      if (!row || row.role === 'parent' || !row.id) return;
      var hit = normalizeHit({
        id: row.id,
        familyId: row.familyId || '',
        familyName: row.familyName || row.last || '',
        locationId: row.school || row.locationId || '',
        name: [row.first, row.last].filter(Boolean).join(' ').trim(),
        membership: row.plan || row.program || '',
        rank: row.belt || '',
      });
      if (hit) out.push(hit);
    });
    return out;
  }
  function matchMembers(rows, query, limit) {
    var q = String(query || '').trim().toLowerCase();
    var cap = Math.min(10, Math.max(1, Number(limit) || 10));
    if (q.length < 2) return [];
    var out = [];
    (rows || []).forEach(function (row) {
      if (out.length >= cap || !row) return;
      var hay = ((row.name || '') + ' ' + (row.familyName || '')).toLowerCase();
      if (hay.indexOf(q) >= 0) out.push(row);
    });
    return out;
  }
  function memberMeta(hit) {
    return [schoolName(hit.locationId), hit.membership, hit.rank].filter(Boolean).join(' · ');
  }
  function applyMemberPick(state, hit) {
    var next = Object.assign({}, state);
    next.memberId = String(hit.id || '');
    next.familyId = hit.familyId ? String(hit.familyId) : '';
    next.memberLabel = hit.name || '';
    next.memberFamily = hit.familyName || '';
    next.memberMeta = memberMeta(hit);
    if (next.memberFamily) next.family = next.memberFamily;
    if (hit.locationId && knownSchool(hit.locationId)) {
      next.school = hit.locationId;
      next.plan = (membershipsFor(next.school, 'upgrade')[0] || {}).id || '';
      next.discount = 'none';
    }
    next.memberQuery = '';
    next.memberHits = [];
    next.memberError = '';
    next.handoff = '';
    return next;
  }
  function upgradeNeedsMember(sel) {
    return !!(sel && sel.path === 'upgrade' && !sel.memberId);
  }
  function liveDesk() {
    var ui = root.CrmUi;
    return !!(ui && ui.dataMode && ui.dataMode() === 'live' && ui.api);
  }
  function loadMemberList() {
    if (memberListCache) return memberListCache;
    memberListCache = root.CrmUi.api('/v1/members').then(function (res) {
      if (!res || !res.ok || !res.body || !res.body.members) return [];
      return res.body.members.map(normalizeHit).filter(Boolean);
    });
    return memberListCache;
  }
  function searchMembers(query) {
    var q = String(query || '').trim();
    if (q.length < 2) return Promise.resolve({ members: [], error: '' });
    if (!liveDesk()) return Promise.resolve({ members: matchMembers(previewMembers(), q, 10), error: '' });
    return root.CrmUi.api('/v1/members/search?q=' + encodeURIComponent(q) + '&limit=10').then(function (res) {
      if (res && res.ok && res.body && Array.isArray(res.body.members)) {
        return { members: res.body.members.map(normalizeHit).filter(Boolean).slice(0, 10), error: '' };
      }
      if (res && res.status === 404) {
        return loadMemberList().then(function (rows) {
          return { members: matchMembers(rows, q, 10), error: '' };
        });
      }
      if (res && (res.status === 401 || res.status === 403)) {
        return { members: [], error: 'Sign in to search members.' };
      }
      return { members: [], error: 'Could not search members.' };
    });
  }
  function paintMemberHits() {
    var box = document.querySelector('#enroll-desk-root [data-en="hits"]');
    if (!box || !deskState) return;
    var q = String(deskState.memberQuery || '').trim();
    if (q.length < 2) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    if (deskState.memberError) {
      box.innerHTML = '<p class="en-hit-empty">' + esc(deskState.memberError) + '</p>';
      return;
    }
    var hits = deskState.memberHits || [];
    if (!hits.length) {
      box.innerHTML = '<p class="en-hit-empty">' + (deskState.memberBusy ? 'Searching…' : 'No matching members.') + '</p>';
      return;
    }
    box.innerHTML = hits.map(function (hit, i) {
      return '<button type="button" class="en-hit" data-en="member-pick" data-i="' + i + '"><strong>' + esc(hit.name) + '</strong><span>' + esc(memberMeta(hit)) + '</span></button>';
    }).join('');
    box.querySelectorAll('[data-en="member-pick"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var hit = (deskState.memberHits || [])[Number(btn.getAttribute('data-i'))];
        if (!hit) return;
        deskState = applyMemberPick(deskState, hit);
        renderDesk();
      });
    });
  }
  function queueMemberSearch(query) {
    if (memberTimer) clearTimeout(memberTimer);
    memberSearchSeq += 1;
    var seq = memberSearchSeq;
    var q = String(query || '');
    deskState.memberQuery = q;
    if (q.trim().length < 2) {
      deskState.memberHits = [];
      deskState.memberError = '';
      deskState.memberBusy = false;
      paintMemberHits();
      return;
    }
    deskState.memberBusy = true;
    deskState.memberError = '';
    paintMemberHits();
    memberTimer = setTimeout(function () {
      searchMembers(q).then(function (result) {
        if (seq !== memberSearchSeq || !deskState) return;
        deskState.memberHits = result.members || [];
        deskState.memberError = result.error || '';
        deskState.memberBusy = false;
        paintMemberHits();
      });
    }, MEMBER_SEARCH_MS);
  }
  function clearSelectedMember() {
    if (!deskState) return;
    if (deskState.family === deskState.memberFamily) deskState.family = '';
    deskState.memberId = '';
    deskState.familyId = '';
    deskState.memberLabel = '';
    deskState.memberMeta = '';
    deskState.memberFamily = '';
    deskState.memberHits = [];
    deskState.memberError = '';
    deskState.handoff = '';
  }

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
      memberId: '',
      familyId: '',
      memberLabel: '',
      memberMeta: '',
      memberFamily: '',
      memberQuery: '',
      memberHits: [],
      memberError: '',
      memberBusy: false,
    };
    var host = document.getElementById('enroll-desk-root');
    if (!host) { host = document.createElement('div'); host.id = 'enroll-desk-root'; document.body.appendChild(host); }
    renderDesk();
    document.addEventListener('keydown', escClose);
  }
  function closeDesk() {
    if (memberTimer) clearTimeout(memberTimer);
    memberTimer = null;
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
    if (s.path === 'upgrade') h += memberField(s);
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
    if (s.path === 'upgrade' && s.memberLabel) h += '<div class="en-review-row"><span>Member</span><strong>' + esc(s.memberLabel) + '</strong></div>';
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
      var needMember = upgradeNeedsMember(s);
      if (needMember) h += '<p class="en-need">Pick the member this upgrade is for.</p>';
      h += '<div class="en-actions"><button type="button" class="en-btn ghost" data-en="finish-desk"' + (needMember ? ' disabled' : '') + '>Finish at the desk</button>' +
        '<button type="button" class="en-btn primary" data-en="handoff"' + (needMember ? ' disabled' : '') + '>Send to their phone →</button></div>';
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

  function memberField(s) {
    if (s.memberId) {
      return '<div class="en-field"><span>Member</span><div class="en-chip-member"><div><strong>' + esc(s.memberLabel || 'Member') + '</strong>' +
        (s.memberMeta ? '<span class="en-chip-meta">' + esc(s.memberMeta) + '</span>' : '') +
        '</div><button type="button" class="en-chip-x" data-en="member-clear" aria-label="Clear member">×</button></div></div>';
    }
    return '<label class="en-field en-member"><span>Member</span>' +
      '<input type="search" data-en="member-q" value="' + esc(s.memberQuery || '') + '" placeholder="Search by name" autocomplete="off" enterkeyhint="search">' +
      '<div class="en-hits" data-en="hits" hidden></div></label>';
  }

  function deskSelection() {
    var s = deskState;
    var out = { path: s.path, school: s.school, plan: s.plan, discount: s.discount, promo: s.promo, start: s.start, family: s.family };
    if (s.path === 'upgrade') {
      out.memberId = s.memberId || '';
      out.familyId = s.familyId || '';
    }
    return out;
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
      else if (act === 'path') el.addEventListener('click', function () {
        var next = el.getAttribute('data-v');
        if (next !== 'upgrade') clearSelectedMember();
        deskState.path = next;
        deskState.plan = (membershipsFor(deskState.school, deskState.path)[0] || {}).id || '';
        deskState.handoff = '';
        renderDesk();
      });
      else if (act === 'member-q') el.addEventListener('input', function () { queueMemberSearch(el.value); });
      else if (act === 'member-clear') el.addEventListener('click', function () { clearSelectedMember(); renderDesk(); });
      else if (act === 'school') el.addEventListener('change', function () { deskState.school = el.value; deskState.plan = (membershipsFor(deskState.school, deskState.path)[0] || {}).id || ''; deskState.discount = 'none'; deskState.handoff = ''; renderDesk(); });
      else if (act === 'plan') el.addEventListener('change', function () { deskState.plan = el.value; deskState.handoff = ''; renderDesk(); });
      else if (act === 'discount') el.addEventListener('change', function () { deskState.discount = el.value; deskState.handoff = ''; renderDesk(); });
      else if (act === 'promo') el.addEventListener('input', function () { deskState.promo = el.value; });
      else if (act === 'start') el.addEventListener('change', function () { deskState.start = el.value; renderDesk(); });
      else if (act === 'family') el.addEventListener('input', function () { deskState.family = el.value; });
      else if (act === 'finish-desk') el.addEventListener('click', function () { if (upgradeNeedsMember(deskState)) return; deskState.handoff = 'desk'; renderDesk(); });
      else if (act === 'handoff') el.addEventListener('click', function () { if (upgradeNeedsMember(deskState)) return; deskState.handoff = 'phone'; renderDesk(); });
      else if (act === 'back') el.addEventListener('click', function () { deskState.handoff = ''; renderDesk(); });
      else if (act === 'qrimg') el.addEventListener('error', function () { var box = el.parentNode; if (box) box.innerHTML = '<div class="en-qr-fallback">Scan needs internet. Use the link below instead.</div>'; });
    });
    if (deskState && deskState.path === 'upgrade' && !deskState.memberId) paintMemberHits();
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

  // ───────────────────── Family multi-member enrollment ─────────────────────
  // One parent enrolls SEVERAL children in one pass (each with their own plan),
  // or adds a new child to their existing household — sibling rates applied
  // across the set, ONE payer for the family, no profile switching. Sample
  // preview: nothing is charged. The sibling model mirrors the family-enroll
  // backend (1st child list price, 2nd 10% off, 3rd+ 20% off).
  var SIBLING_SECOND_BPS = 1000;
  var SIBLING_THIRD_PLUS_BPS = 2000;

  function siblingOffCents(rank, cents) {
    if (rank <= 1 || cents <= 0) return 0;
    var bps = rank === 2 ? SIBLING_SECOND_BPS : SIBLING_THIRD_PLUS_BPS;
    return Math.min(cents, Math.round(cents * bps / 10000));
  }
  function siblingLabel(rank) {
    if (rank === 2) return '2nd child · 10% off';
    if (rank >= 3) return '3rd+ child · 20% off';
    return '';
  }

  // A sample existing household for the "add to my household" path — these
  // occupy the earliest sibling ranks, so a new child picks up at the next rank.
  function sampleSiblings(school) {
    return [{ name: brandOf(school) === 'Go Ninja' ? 'Mia (Movement Academy)' : 'Mia (Taekwondo)' }];
  }

  // Price each new child by its household rank. Existing siblings shift the rank.
  function familyQuote(st) {
    var startRank = (st.mode === 'existing' ? st.siblings.length : 0) + 1;
    var lines = st.kids.map(function (kid, i) {
      var m = membershipById(st.school, kid.plan) || membershipsFor(st.school, 'new')[0] || null;
      var base = m ? m.cents : 0;
      var rank = startRank + i;
      var off = siblingOffCents(rank, base);
      return {
        id: kid.id, name: kid.name, plan: m, rank: rank,
        baseCents: base, discountCents: off, dueCents: Math.max(0, base - off),
        every: m ? m.every : 'mo', siblingLabel: off > 0 ? siblingLabel(rank) : '',
      };
    });
    var subtotal = lines.reduce(function (s, l) { return s + l.baseCents; }, 0);
    var discount = lines.reduce(function (s, l) { return s + l.discountCents; }, 0);
    return { lines: lines, subtotalCents: subtotal, discountCents: discount, totalCents: subtotal - discount };
  }

  var famState = null;
  function newKid() { return { id: 'k' + Math.random().toString(36).slice(2, 8), name: '', plan: '' }; }
  function defaultKid(school) { var k = newKid(); k.plan = (membershipsFor(school, 'new')[0] || {}).id || ''; return k; }

  function mountFamily(hostId) {
    var host = document.getElementById(hostId || 'app');
    if (!host) return;
    var sel = decodeHash();
    var school = (sel && sel.school) || 'waunakee';
    famState = {
      mode: 'new',
      school: school,
      siblings: sampleSiblings(school),
      kids: [defaultKid(school)],
      payer: { parent: (sel && sel.family) || '', email: '' },
      waiver: false,
      cardOnFile: false,
      step: 'build',
    };
    renderFamily(host);
  }

  function famValid(st) {
    if (!st.payer.parent.trim() || !/.+@.+\..+/.test(st.payer.email) || !st.waiver) return false;
    if (!st.kids.length) return false;
    return st.kids.every(function (k) { return k.name.trim() && k.plan; });
  }

  function renderFamily(host) {
    var st = famState;
    var school = schoolById(st.school);
    var brandClass = school.brand === 'Go Ninja' ? 'ninja' : 'lvlup';
    var q = familyQuote(st);

    if (st.step === 'done') {
      var names = st.kids.map(function (k) { return k.name.trim() || 'Your child'; });
      var joined = names.length === 1 ? names[0] : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
      host.innerHTML = '<div class="enp ' + brandClass + '"><div class="enp-done">' +
        '<div class="enp-check">✓</div><h1>' + (names.length > 1 ? 'Your family is enrolled!' : 'You’re enrolled!') + '</h1>' +
        '<p>' + esc(joined) + ' ' + (names.length > 1 ? 'are' : 'is') + ' all set at ' + esc(school.name) + ', on one family account.</p>' +
        '<div class="enp-sandbox">Sample preview — nothing was charged.</div></div></div>';
      return;
    }

    var h = '<div class="enp ' + brandClass + '">';
    h += '<div class="enp-top"><span class="enp-brand">' + esc(school.brand) + '</span><span class="enp-school">' + esc(school.name) + '</span></div>';
    h += '<div class="enp-intro"><h1 class="enp-h1">Enroll your family</h1><p class="enp-sub">Add everyone in one pass — one account, one card, sibling pricing applied automatically.</p></div>';

    // Mode: new household vs add to an existing one.
    h += '<div class="enp-seg" role="tablist">' +
      '<button type="button" class="enp-seg-btn' + (st.mode === 'new' ? ' on' : '') + '" data-fam="mode" data-v="new">New family</button>' +
      '<button type="button" class="enp-seg-btn' + (st.mode === 'existing' ? ' on' : '') + '" data-fam="mode" data-v="existing">Add to my household</button>' +
      '</div>';

    // School.
    h += '<label class="enp-field"><span>School</span><select data-fam="school">' +
      SCHOOLS.map(function (o) { return '<option value="' + o.id + '"' + (o.id === st.school ? ' selected' : '') + '>' + esc(o.name) + '</option>'; }).join('') +
      '</select></label>';

    // Existing household (sets the starting sibling rank).
    if (st.mode === 'existing') {
      h += '<div class="enp-card enp-household"><div class="enp-house-h">Your household</div>' +
        st.siblings.map(function (s) { return '<div class="enp-house-row">' + esc(s.name) + '<span class="enp-house-tag">Enrolled</span></div>'; }).join('') +
        '<p class="enp-house-note">New children you add below join this account and pick up the sibling rate.</p></div>';
    }

    // Children.
    h += '<div class="enp-card"><h2>Children to enroll</h2>';
    h += st.kids.map(function (kid, i) {
      var line = q.lines[i];
      var rowH = '<div class="enp-kid" data-kid="' + kid.id + '">';
      rowH += '<div class="enp-kid-head"><span class="enp-kid-num">Child ' + (i + 1) + '</span>' +
        (st.kids.length > 1 ? '<button type="button" class="enp-kid-x" data-fam="remove" data-v="' + kid.id + '" aria-label="Remove child">Remove</button>' : '') + '</div>';
      rowH += '<label class="enp-field"><span>Name</span><input type="text" data-fam="kidname" data-v="' + kid.id + '" value="' + esc(kid.name) + '" placeholder="Child’s name"></label>';
      rowH += '<label class="enp-field"><span>Program</span><select data-fam="kidplan" data-v="' + kid.id + '">' +
        membershipsFor(st.school, 'new').map(function (m) {
          return '<option value="' + m.id + '"' + (m.id === kid.plan ? ' selected' : '') + '>' + esc(m.name) + ' · ' + money(m.cents) + '/' + everyLabel(m.every) + '</option>';
        }).join('') + '</select></label>';
      if (line && line.siblingLabel) rowH += '<div class="enp-kid-sib">★ ' + esc(line.siblingLabel) + '</div>';
      rowH += '</div>';
      return rowH;
    }).join('');
    h += '<button type="button" class="enp-add" data-fam="add">＋ Add another child</button></div>';

    // Family total.
    h += '<div class="enp-card enp-summary"><div class="enp-sum-title">Family total</div>';
    q.lines.forEach(function (line) {
      var nm = (line.name.trim() || 'Child') + (line.plan ? ' · ' + line.plan.name : '');
      h += '<div class="enp-sum-row"><span>' + esc(nm) + '</span><strong>' + money(line.baseCents) + '</strong></div>';
      if (line.discountCents > 0) h += '<div class="enp-sum-row off"><span>' + esc(line.siblingLabel) + '</span><strong>−' + money(line.discountCents) + '</strong></div>';
    });
    if (q.discountCents > 0) h += '<div class="enp-sum-row sib-total"><span>Sibling savings</span><strong>−' + money(q.discountCents) + '</strong></div>';
    var every = (q.lines[0] && q.lines[0].every) || 'mo';
    h += '<div class="enp-price">' + money(q.totalCents) + '<small>/' + everyLabel(every) + ' · whole family</small></div>';
    h += '<div class="enp-payer">One card on file for the whole family — ' + st.kids.length + ' ' + (st.kids.length === 1 ? 'child' : 'children') + ', one payment.</div></div>';

    // One payer + waiver.
    h += '<div class="enp-card"><h2>One payer for the family</h2>' +
      '<label class="enp-field"><span>Parent / guardian</span><input type="text" data-fam="parent" value="' + esc(st.payer.parent) + '"></label>' +
      '<label class="enp-field"><span>Email</span><input type="email" data-fam="email" value="' + esc(st.payer.email) + '"></label>' +
      '<div class="enp-sandbox small">Sandbox — this never charges a card. One card would cover every child above.</div>' +
      '<label class="enp-check-row"><input type="checkbox" data-fam="waiver"' + (st.waiver ? ' checked' : '') + '> I agree to the liability waiver for everyone enrolling.</label></div>';

    var ok = famValid(st);
    h += '<button type="button" class="enp-submit' + (ok ? '' : ' off') + '" data-fam="submit"' + (ok ? '' : ' disabled') + '>' +
      (st.kids.length > 1 ? 'Enroll all ' + st.kids.length + ' children' : 'Enroll') + '</button>';
    h += '<p class="enp-foot">Sample preview on staff.lvlupma.com. Not a real enrollment.</p></div>';

    host.innerHTML = h;
    wireFamily(host);
  }

  function wireFamily(host) {
    var st = famState;
    host.querySelectorAll('[data-fam]').forEach(function (el) {
      var k = el.getAttribute('data-fam');
      if (k === 'mode') el.addEventListener('click', function () { st.mode = el.getAttribute('data-v'); renderFamily(host); });
      else if (k === 'school') el.addEventListener('change', function () {
        st.school = el.value; st.siblings = sampleSiblings(st.school);
        st.kids.forEach(function (kid) { kid.plan = (membershipsFor(st.school, 'new')[0] || {}).id || ''; });
        renderFamily(host);
      });
      else if (k === 'add') el.addEventListener('click', function () { st.kids.push(defaultKid(st.school)); renderFamily(host); });
      else if (k === 'remove') el.addEventListener('click', function () { st.kids = st.kids.filter(function (kid) { return kid.id !== el.getAttribute('data-v'); }); if (!st.kids.length) st.kids = [defaultKid(st.school)]; renderFamily(host); });
      else if (k === 'kidplan') el.addEventListener('change', function () { var kid = findKid(el.getAttribute('data-v')); if (kid) { kid.plan = el.value; renderFamily(host); } });
      else if (k === 'kidname') el.addEventListener('input', function () { var kid = findKid(el.getAttribute('data-v')); if (kid) { kid.name = el.value; refreshFamilySubmit(host); } });
      else if (k === 'parent') el.addEventListener('input', function () { st.payer.parent = el.value; refreshFamilySubmit(host); });
      else if (k === 'email') el.addEventListener('input', function () { st.payer.email = el.value; refreshFamilySubmit(host); });
      else if (k === 'waiver') el.addEventListener('change', function () { st.waiver = el.checked; refreshFamilySubmit(host); });
      else if (k === 'submit') el.addEventListener('click', function () { if (famValid(st)) { st.step = 'done'; renderFamily(host); } });
    });
  }
  function findKid(id) { return famState.kids.filter(function (k) { return k.id === id; })[0] || null; }
  function refreshFamilySubmit(host) {
    var btn = host.querySelector('[data-fam="submit"]');
    if (!btn) return;
    var ok = famValid(famState);
    btn.classList.toggle('off', !ok);
    btn.disabled = !ok;
  }

  root.CrmEnroll = {
    SCHOOLS: SCHOOLS, MEMBERSHIPS: MEMBERSHIPS, DISCOUNTS: DISCOUNTS, PATHS: PATHS,
    quote: quote, enrollUrl: enrollUrl, membershipsFor: membershipsFor, discountsFor: discountsFor,
    siblingOffCents: siblingOffCents, familyQuote: familyQuote,
    matchMembers: matchMembers, previewMembers: previewMembers, applyMemberPick: applyMemberPick,
    upgradeNeedsMember: upgradeNeedsMember, normalizeHit: normalizeHit,
    openDesk: openDesk, closeDesk: closeDesk, mountPhone: mountPhone, mountFamily: mountFamily,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
