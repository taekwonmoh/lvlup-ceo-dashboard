/* Family referral links for staff: the Referrals page, "Who sent them?" on the enrollment form, a
 * lead and a student's profile, the family's link with its QR code, and the owner's switch.
 *
 * One free tuition payment for the family that sent a new student, after the new student's first
 * tuition payment goes through. The server works all of it out. This page shows what the server
 * said and sends one button at a time. While the switch is off nothing here is drawn, except the
 * switch itself for an owner on the Memberships page.
 *
 * It listens for its own [data-rf] buttons before the page does, so it also works on the enrollment
 * form, which is not inside the page. */
(function (root) {
  'use strict';

  var SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
  var TABS = [['check', 'Needs a look'], ['waiting', 'Waiting for first payment'], ['coming', 'Free payments coming'], ['used', 'Used'], ['all', 'All']];
  var EMPTY = {
    check: 'Nothing needs a look.', waiting: 'No new family is waiting for a first payment.', coming: 'No free payments are coming up.', used: 'No free payment was used yet.', all: 'No referrals yet.',
  };
  var STATUS = { waiting: 'Waiting for first payment', check: 'Needs a look', earned: 'Earned, waiting for a bill', placed: 'Free payment coming', used: 'Used', taken_back: 'Taken back', declined: 'Declined' };

  var ctxOf = null;   // the page's own tools: api, render, toast, esc, money, scope, openMember
  var S = fresh();

  function fresh() { return { asked: false, switchRow: null, setting: { panel: '', busy: false, problem: '' }, tab: '', lists: {}, open: '', act: null, families: {}, pickers: {}, enroll: null }; }
  function ctx() { return ctxOf ? ctxOf() : null; }
  function esc(value) { return ctx().esc(value); }
  function here(school) { return SCHOOLS.indexOf(school) >= 0; }
  function on() { return !!(S.switchRow && S.switchRow.on); }
  function draw() { if (ctx()) ctx().render(); }
  function count(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function problem(res, fallback) { return res.offline ? 'The CRM did not answer. ' + fallback : (res.body && res.body.error && res.body.error.message) || fallback; }
  function button(act, label, cls, extra) { return '<button type="button" class="' + (cls || 'big') + '" data-rf="' + act + '"' + (extra || '') + '>' + label + '</button>'; }
  function shortDay(iso) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); }

  /* ---- the switch ---- */

  /** Asked once for each sign-in. A login that does not enroll gets no answer, and sees nothing. */
  function learn() {
    if (!ctx() || !ctx().live) return;
    S.asked = true;
    var mine = S;
    ctx().api('/v1/family-referrals/settings').then(function (res) {
      if (S !== mine) return;
      S.switchRow = res.ok && res.body ? res.body : null;
      draw();
    });
  }

  /** On the Memberships page, next to the same-day intro credit. Owners only. */
  function settingHtml() {
    var row = S.switchRow;
    if (!row || !row.canChange) return '';
    var st = S.setting;
    var off = st.busy ? ' disabled' : '';
    var open = row.open || { freePayments: 0, waiting: 0, toCheck: 0 };
    var body;
    if (st.panel === 'on') {
      body = '<div class="rf-sure"><p><strong>Turn on family referral links?</strong></p><ul class="rf-facts">' +
        '<li>Each family with LVLUP lessons gets a link on their account page. No message is sent.</li>' +
        '<li>Only new families who join from today on count. Families who joined before today earn nothing.</li>' +
        '<li>When the new student’s first tuition payment goes through, the family that sent them gets their next tuition payment free. Every 2 weeks: their next two. Every 6 months or every year: one month of it.</li>' +
        '<li>The free class emails stop offering a turn at the prize dice for bringing a friend.</li></ul>' +
        '<p class="set-help">Turn it on after GymDesk no longer bills tuition, and after the check for returned bank payments is on.' + (row.contestUntil ? ' Through ' + esc(shortDay(row.contestUntil)) + ', staff are asked if a new family was already counted in the Holiday Referral Contest.' : '') + '</p>' +
        '<div class="set-bar">' + button('set-on', st.busy ? 'Saving…' : 'Yes, turn it on', 'big primary', off) + button('set-close', 'Not now', 'big', off) + '</div></div>';
    } else if (st.panel === 'off') {
      var undone = [open.freePayments ? count(open.freePayments, 'free payment that is not used yet is canceled, and that bill goes back to its full price.', 'free payments that are not used yet are canceled, and those bills go back to their full price.') : '',
        open.waiting + open.toCheck ? count(open.waiting + open.toCheck, 'new family does not earn a free payment for anyone.', 'new families do not earn a free payment for anyone.') : '',
        'Every family’s link stops counting. What was already used stays used.'].filter(Boolean);
      body = '<div class="rf-sure"><p><strong>Turn off family referral links?</strong></p><ul class="rf-facts">' + undone.map(function (text) { return '<li>' + esc(text) + '</li>'; }).join('') + '</ul>' +
        '<p class="set-help">Turning it back on does not bring these back.</p><div class="set-bar">' + button('set-off', st.busy ? 'Saving…' : 'Yes, turn it off', 'big danger', off) + button('set-close', 'Keep it on', 'big', off) + '</div></div>';
    } else {
      body = '<p><strong>' + (row.on ? 'On' : 'Off') + '</strong>' + (row.on && row.startsOn ? ' since ' + esc(shortDay(row.startsOn)) + '. New families from that day on count.' : '. Families see no link, and nobody earns anything.') + '</p>' +
        '<div class="set-bar">' + (row.on ? button('page', 'Open Referrals', 'big primary') + button('set-ask-off', 'Turn off', 'big') : button('set-ask-on', 'Turn on', 'big primary')) + '</div>';
    }
    return '<div class="card set-card mem-intro rf-setting"><h3>Family referral links</h3><p class="set-help">A family that sends a new student gets one free tuition payment, or two if they pay every 2 weeks. One switch for all four LVLUP schools. Only an owner can change it.</p>' +
      body + '<p class="set-problem" role="alert">' + esc(st.problem) + '</p></div>';
  }

  function flip(next) {
    var st = S.setting;
    if (st.busy) return;
    st.busy = true;
    st.problem = '';
    draw();
    ctx().api('/v1/family-referrals/settings', { method: 'POST', body: { on: next } }).then(function (res) {
      st.busy = false;
      if (res.ok && res.body) {
        S.switchRow = res.body;
        S.lists = {};
        S.families = {};
        st.panel = '';
        ctx().toast('ok', next ? 'Family referral links are on.' : 'Family referral links are off.');
      } else {
        st.problem = problem(res, res.offline ? 'Look at this page again before you try once more.' : 'Nothing was changed.');
        if (res.offline) learn();
      }
      draw();
    });
  }

  /* ---- picking the family that sent them ---- */

  /** One picker by name. The enrollment form, a lead and a profile each have their own. */
  function picker(id) { return S.pickers[id] || (S.pickers[id] = { q: '', hits: null, choice: null, reason: '', busy: false, problem: '', loading: false }); }
  function person(row) { return row ? '<strong>' + esc(row.name) + '</strong>' + (row.students ? ' <span class="meta">' + esc(row.students) + '</span>' : '') : ''; }

  function hitsHtml(id) {
    var p = picker(id);
    if (p.loading) return '<p class="meta">Looking…</p>';
    if (p.hits === null) return '';
    if (p.hits === false) return '<p class="meta" role="alert">The search did not work. Type again.</p>';
    return p.hits.length ? p.hits.map(function (row) {
      return '<button type="button" class="rf-hit" data-rf="pick" data-picker="' + esc(id) + '" data-id="' + esc(row.familyId) + '"><strong>' + esc(row.name) + '</strong><span>' + esc([row.students, row.school].filter(Boolean).join(' · ')) + '</span></button>';
    }).join('') : '<p class="meta">No family found. They need an LVLUP membership now.</p>';
  }

  /** `why`: true when the change has to say why. On the enrollment form it does not. */
  function pickerHtml(id, why) {
    var p = picker(id);
    var name = ' data-picker="' + esc(id) + '"';
    var off = p.busy ? ' disabled' : '';
    if (p.choice) {
      return '<div class="rf-pick"><p>' + (p.choice === 'nobody' ? '<strong>Nobody sent them</strong>' : person(p.choice)) + ' ' + button('unpick', 'Pick again', 'textbtn', name + off) + '</p>' +
        (why ? '<label>Why?<input data-rf-in="reason"' + name + ' maxlength="300" autocomplete="off" value="' + esc(p.reason) + '" placeholder="For example: they told us at the desk"></label>' : '') +
        '<p class="rf-problem" role="alert">' + esc(p.problem) + '</p><div class="rf-acts">' + button('save-pick', p.busy ? 'Saving…' : 'Save', 'big primary', name + off) + button('close-pick', 'Cancel', 'big', name + off) + '</div></div>';
    }
    return '<div class="rf-pick"><label>Find the family that sent them<input data-rf-in="q"' + name + ' type="search" autocomplete="off" value="' + esc(p.q) + '" placeholder="Parent or student name"></label>' +
      '<div class="rf-hits" data-rf-hits="' + esc(id) + '">' + hitsHtml(id) + '</div><div class="rf-acts">' + button('nobody', 'Nobody sent them', 'big', name) + button('close-pick', 'Cancel', 'big', name) + '</div></div>';
  }

  var typing = null;
  function look(id) {
    var p = picker(id);
    var q = p.q.trim();
    clearTimeout(typing);
    p.loading = q.length >= 2;
    p.hits = null;
    paintHits(id);
    if (q.length < 2) return;
    typing = setTimeout(function () {
      ctx().api('/v1/family-referrals/search?q=' + encodeURIComponent(q)).then(function (res) {
        if (S.pickers[id] !== p || p.q.trim() !== q) return;
        p.loading = false;
        p.hits = res.ok && res.body && res.body.families ? res.body.families : false;
        paintHits(id);
      });
    }, 250);
  }
  /** Only the list is drawn again, so the box being typed in stays put. */
  function paintHits(id) {
    var box = document.querySelector('[data-rf-hits="' + id + '"]');
    if (box) box.innerHTML = hitsHtml(id);
  }

  /** What Save sends: about a lead, or about a family that is enrolled. */
  function savePick(id) {
    var p = picker(id);
    var target = id.split(':');
    if (p.busy) return;
    if (id === 'enroll') {
      S.enroll.pick = p.choice;
      delete S.pickers[id];
      S.enroll.open = false;
      paintEnroll();
      return;
    }
    if (p.reason.trim().length < 3) { p.problem = 'Write a short reason.'; draw(); return; }
    var body = { referrerFamilyId: p.choice === 'nobody' ? null : p.choice.familyId, reason: p.reason };
    body[target[0] === 'lead' ? 'leadId' : 'familyId'] = target[1];
    p.busy = true;
    p.problem = '';
    draw();
    ctx().api('/v1/family-referrals/sent-by', { method: 'POST', body: body }).then(function (res) {
      p.busy = false;
      if (res.ok) {
        delete S.pickers[id];
        S.families = {};
        S.leads = {};
        S.act = null;
        ctx().toast('ok', 'Saved.');
        reload();
      } else p.problem = problem(res, res.offline ? 'Look again before you try once more.' : 'Nothing was saved.');
      draw();
    });
  }

  /* ---- the enrollment form ---- */

  /** The form says which family it is about. The link's answer is looked up. What staff picked stays while they fix an email or a
   * phone, and is forgotten with the lead or the sign-up it was picked for. */
  function enrollFor(about) {
    if (!on() || !about || !here(about.schoolId)) { S.enroll = null; return; }
    var email = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(about.email || '').trim()) ? about.email.trim() : '';
    var phone = String(about.phone || '').replace(/\D/g, '').length >= 10 ? about.phone : '';
    var key = [about.leadId || '', about.requestId || '', email, phone].join('|');
    var who = [about.leadId || '', about.requestId || ''].join('|');
    if (!S.enroll || S.enroll.form !== about.form || S.enroll.who !== who) delete S.pickers.enroll;
    var had = S.enroll && S.enroll.form === about.form && S.enroll.who === who ? S.enroll : { form: about.form, who: who, pick: null, open: false };
    if (had.key === key) { S.enroll = had; return; }
    had.key = key;
    had.found = null;
    S.enroll = had;
    if (key === '|||') { paintEnroll(); return; }
    var query = [['leadId', about.leadId], ['requestId', about.requestId], ['email', email], ['phone', phone]].filter(function (row) { return row[1]; }).map(function (row) { return row[0] + '=' + encodeURIComponent(row[1]); }).join('&');
    ctx().api('/v1/family-referrals/suggest?' + query).then(function (res) {
      if (S.enroll !== had || had.key !== key) return;
      had.found = res.ok && res.body && res.body.on ? res.body : null;
      paintEnroll();
    });
  }
  function enrollInner() {
    var row = S.enroll;
    if (row.open) return pickerHtml('enroll', false);
    var found = row.found || {};
    var text = row.pick ? (row.pick === 'nobody' ? 'Nobody' : person(row.pick)) : found.sentBy ? person(found.sentBy) + '<span class="meta rf-from">From their referral link.</span>'
      : found.two ? 'Two families may have sent them. Pick one.' : found.nobody ? 'Nobody' : 'Nobody that we know of. Ask the family.';
    return '<p>' + text + '</p>' + button('open-pick', row.pick || found.sentBy ? 'Change' : 'Pick a family', 'en-drop', ' data-picker="enroll"');
  }
  function enrollHtml() { return S.enroll ? '<div class="en-review rf-enroll"><div class="en-label">Who sent them?</div><div data-rf-enroll>' + enrollInner() + '</div></div>' : ''; }
  function paintEnroll() {
    var box = document.querySelector('[data-rf-enroll]');
    if (box && S.enroll) box.innerHTML = enrollInner();
  }
  /** For the enrollment itself. Nothing when staff left it alone: then the family's own link counts. */
  function enrollPick() { var pick = S.enroll && S.enroll.pick; return !pick ? undefined : pick === 'nobody' ? 'nobody' : pick.familyId; }

  /* ---- a lead ---- */

  function leadHtml(row) {
    if (!on() || !row || !here(row.locationId)) return '';
    var id = 'lead:' + row.id;
    S.leads = S.leads || {};
    var got = S.leads[row.id];
    if (!got) return '<div class="rf-lead">' + button('lead-open', 'Who sent them?', 'textbtn', ' data-id="' + esc(row.id) + '"') + '</div>';
    if (got.state === 'loading') return '<div class="rf-lead"><span class="meta">Who sent them? Looking…</span></div>';
    if (got.state === 'error') return '<div class="rf-lead"><span class="meta" role="alert">Who sent them did not load.</span> ' + button('lead-open', 'Try again', 'textbtn', ' data-id="' + esc(row.id) + '"') + '</div>';
    if (S.pickers[id]) return '<div class="rf-lead"><strong>Who sent them?</strong>' + pickerHtml(id, true) + '</div>';
    var body = got.body;
    return '<div class="rf-lead"><strong>Who sent them?</strong> ' + (body.sentBy ? person(body.sentBy) : body.nobody ? 'Nobody' : body.two ? 'Two families may have sent them. Pick one.' : 'Nobody that we know of.') + ' ' +
      button('open-pick', body.sentBy || body.nobody ? 'Change' : 'Pick a family', 'textbtn', ' data-picker="' + esc(id) + '"') + '</div>';
  }
  function openLead(id) {
    S.leads = S.leads || {};
    var mine = S.leads[id] = { state: 'loading' };
    draw();
    ctx().api('/v1/family-referrals/suggest?leadId=' + encodeURIComponent(id)).then(function (res) {
      if (!S.leads || S.leads[id] !== mine) return;
      mine.state = res.ok && res.body && res.body.on ? 'ready' : 'error';
      mine.body = res.body;
      draw();
    });
  }

  /* ---- a student's profile ---- */

  function loadFamily(memberId) {
    var mine = S.families[memberId] = { state: 'loading', body: (S.families[memberId] || {}).body, qr: (S.families[memberId] || {}).qr };
    ctx().api('/v1/family-referrals/family?memberId=' + encodeURIComponent(memberId)).then(function (res) {
      if (S.families[memberId] !== mine) return;
      mine.state = res.ok && res.body && res.body.on ? 'ready' : 'error';
      if (mine.state === 'ready') mine.body = res.body;
      draw();
    });
    return mine;
  }

  /** What happened, in one line. */
  function freeText(row) {
    if (!row.free.length) return row.status === 'taken_back' || row.status === 'declined' ? '' : row.status === 'waiting' ? 'Not earned yet' : row.status === 'earned' ? 'Waiting for their next bill' : '';
    return row.free.map(function (one) { return (one.used ? 'Used on ' : one.oneMonth ? 'One month off on ' : 'Free on ') + one.day + (one.cents == null ? '' : ' (' + ctx().money(one.cents) + ')'); }).join(', ');
  }

  function linkHtml(got, memberId) {
    var link = got.body.link;
    if (!got.body.trains) return '';
    if (!link) return '<div class="rf-block"><h3>Their link</h3><p class="meta">They have no link yet. They can make it on their own account page, or you can make it here to print the QR code.</p>' + button('make-link', 'Make their link', 'big', ' data-id="' + esc(memberId) + '"') + '</div>';
    return '<div class="rf-block"><h3>Their link</h3><p class="rf-url">' + esc(link.show) + '</p><div class="rf-acts">' + button('copy', 'Copy link', 'big', ' data-url="' + esc(link.url) + '"') +
      button('qr', got.qr ? 'Hide QR code' : 'Show QR code', 'big', ' data-id="' + esc(memberId) + '"') + (got.qr ? button('print', 'Print', 'big', ' data-id="' + esc(memberId) + '"') : '') + '</div>' +
      (got.qr ? '<div class="rf-qr">' + qr(link) + '<p class="meta">' + esc(link.show) + '</p></div>' : '') + '</div>';
  }
  function qr(link) { try { return root.CrmQr.svgUrl(link.qr, 'Referral link'); } catch (err) { return '<p class="meta">The QR code did not draw. Use the link.</p>'; } }

  function profileHtml(who) {
    if (!on() || !who || !here(who.school) || who.role === 'parent') return '';
    var got = S.families[who.id] || loadFamily(who.id);
    var head = '<h2 id="part-referrals">Referrals</h2>';
    if (!got.body) return head + (got.state === 'error' ? '<p class="note" role="alert">Referrals did not load. ' + button('profile-again', 'Try again', 'textbtn', ' data-id="' + esc(who.id) + '"') + '</p>' : '<p class="quiet">Loading referrals.</p>');
    var body = got.body;
    var id = 'family:' + body.familyId;
    var came = body.sentBy && body.sentBy.from && body.sentBy.status !== 'declined' ? body.sentBy : null;
    return head + '<div class="card rf-profile"><div class="rf-block"><h3>Who sent them?</h3>' + (S.pickers[id] ? pickerHtml(id, true)
      : '<p>' + (came ? person(came.from) + ' <span class="badge">' + esc(STATUS[came.status]) + '</span>' : 'Nobody.') + '</p>' + (came && came.why ? '<p class="meta">' + esc(came.why) + '</p>' : '') +
        (!came || came.can.sender ? button('open-pick', came ? 'Change' : 'Pick a family', 'textbtn', ' data-picker="' + esc(id) + '"') : '<p class="meta">A free payment was already used. Only an owner can change this.</p>')) + '</div>' +
      linkHtml(got, who.id) +
      (body.sent.length ? '<div class="rf-block"><h3>Whom they sent</h3>' + body.sent.map(function (row) {
        return '<div class="rf-line"><div>' + person(row.to) + '<div class="meta">' + esc(['Joined ' + shortDay(row.joinedOn), freeText(row)].filter(Boolean).join(' · ')) + '</div></div><span class="badge">' + esc(STATUS[row.status]) + '</span></div>';
      }).join('') + '</div>' : '') +
      (body.history.length ? '<details><summary>History</summary>' + body.history.map(function (row) { return '<p class="meta">' + esc([row.day, row.text, row.why, row.by].filter(Boolean).join(' · ')) + '</p>'; }).join('') + '</details>' : '') + '</div>';
  }

  /** The QR code on a sheet of paper of its own. Nothing about the family is on it. */
  function print(memberId) {
    var got = S.families[memberId];
    var link = got && got.body && got.body.link;
    var win = link && root.open('', '_blank', 'width=700,height=800');
    if (!win) { ctx().toast('bad', 'The print window did not open. Allow pop-ups for this page.'); return; }
    win.document.write('<!doctype html><title>Referral link</title><style>body{font:18px -apple-system,system-ui,sans-serif;text-align:center;padding:48px;color:#1d1d1f}svg{width:320px;height:320px}h1{font-size:28px;margin:0 0 8px}</style><h1>Give a friend a free class</h1><p>Scan this code to book a free class at LVLUP Martial Arts.</p>' + qr(link) + '<p>' + esc(link.show) + '</p>');
    win.document.close();
    win.focus();
    win.print();
  }

  /* ---- the Referrals page ---- */

  function listKey() { return S.tab + '|' + scope(); }
  function scope() { var id = ctx().scope(); return id && id !== 'all' ? id : ''; }
  function pull(quiet) {
    if (!on()) return;
    var key = listKey();
    var mine = S.lists[key] = { state: 'loading', body: (S.lists[key] || {}).body };
    ctx().api('/v1/family-referrals?tab=' + S.tab + (scope() ? '&locationId=' + encodeURIComponent(scope()) : '')).then(function (res) {
      if (S.lists[key] !== mine) return;
      if (res.ok && res.body && res.body.on === false) { S.switchRow = Object.assign({}, S.switchRow, { on: false }); draw(); return; }
      mine.state = res.ok && res.body && res.body.rows ? 'ready' : 'error';
      mine.message = problem(res, 'The list did not load.');
      if (mine.state === 'ready') mine.body = res.body;
      draw();
    });
    if (!quiet) draw();
  }
  function reload() { S.lists = {}; if (S.tab) pull(true); }

  function rowHtml(row) {
    var active = S.open === row.id;
    return '<button type="button" class="rf-row' + (active ? ' on' : '') + '" data-rf="open" data-id="' + esc(row.id) + '"' + (active ? ' aria-current="true"' : '') + '>' +
      '<span class="rf-row-top"><strong>' + esc((row.from ? row.from.name : 'Not chosen yet')) + '</strong><span class="badge' + (row.needsLook ? ' warn' : row.status === 'used' ? ' ok' : '') + '">' + esc(row.needsLook ? 'Needs a look' : STATUS[row.status]) + '</span></span>' +
      '<span class="meta">sent ' + esc(row.to ? row.to.name : 'a new family') + ' · ' + esc(row.school) + '</span>' +
      '<span class="meta">' + esc(['Joined ' + shortDay(row.joinedOn), freeText(row)].filter(Boolean).join(' · ')) + '</span></button>';
  }
  function fact(label, html) { return html ? '<div><dt>' + label + '</dt><dd>' + html + '</dd></div>' : ''; }
  function openable(row) { return row ? (row.memberId ? button('member', esc(row.name), 'textbtn rf-name', ' data-id="' + esc(row.memberId) + '"') : esc(row.name)) + (row.students ? '<span class="meta">' + esc(row.students) + '</span>' : '') + (row.school ? '<span class="meta">' + esc(row.school) + '</span>' : '') : ''; }

  function detailHtml(row) {
    var act = S.act && S.act.id === row.id ? S.act : null;
    var pick = 'family:' + (row.to && row.to.familyId);
    var data = ' data-id="' + esc(row.id) + '"';
    var panel = '';
    if (S.pickers[pick]) panel = '<h3>Change who sent them</h3>' + pickerHtml(pick, true);
    else if (act) panel = actHtml(row, act);
    else {
      panel = '<div class="rf-acts">' +
        (row.can.confirm ? button('ask-confirm', 'Count this referral', 'big primary', data) : '') +
        (row.can.seen ? button('go-seen', 'Got it', 'big primary', data) : '') +
        (row.can.sender && row.to && row.to.familyId ? button('open-pick', row.from ? 'Change who sent them' : 'Choose who sent them', 'big', ' data-picker="' + esc(pick) + '"') : '') +
        (row.can.student ? button('ask-student', 'Use it for another student', 'big', data) : '') +
        (row.can.decline ? button('ask-decline', 'Decline', 'big', data) : '') + '</div>';
    }
    return '<div class="card rf-detail">' + button('back', 'Back to the list', 'textbtn rf-back') +
      (row.why ? '<div class="note" role="note">' + esc(row.why) + '</div>' : '') +
      '<dl class="rf-facts-grid">' + fact('Who sent them', row.from ? openable(row.from) + (row.staffPicked ? '<span class="meta">Picked by staff</span>' : '') : 'Not chosen yet') + fact('New family', openable(row.to)) + fact('Looks like', openable(row.like)) + fact('Joined', esc(shortDay(row.joinedOn))) +
      fact('First payment', esc(row.firstPayment)) + fact(row.payments === 2 ? 'Free payments' : 'Free payment', esc(freeText(row) || 'None')) + fact('Status', esc(STATUS[row.status])) + '</dl>' + panel + '</div>';
  }

  function actHtml(row, act) {
    var off = act.busy ? ' disabled' : '';
    var data = ' data-id="' + esc(row.id) + '"';
    var bar = function (go, label, cls) { return '<p class="rf-problem" role="alert">' + esc(act.problem || '') + '</p><div class="rf-acts">' + button(go, act.busy ? 'Saving…' : label, cls || 'big primary', data + off) + button('close-act', 'Go back', 'big', off) + '</div>'; };
    if (act.kind === 'confirm') {
      return '<h3>Count this referral?</h3>' + (row.why ? '<p><strong>' + esc(row.why) + '</strong></p>' : '') + '<p>' + esc('If you checked this and it is fine, count it. If there is another question, you will see it next. ' + (row.from ? row.from.name : 'The family that sent them') + ' gets the free payment after ' + (row.to ? row.to.name : 'the new family') + '’s first tuition payment.') + '</p>' + bar('go-confirm', 'Yes, count it');
    }
    if (act.kind === 'decline') {
      return '<h3>Decline this referral?</h3><p>Nobody earns a free payment for it.' + (row.free.some(function (one) { return !one.used; }) ? ' The free payment that is coming is canceled, and that bill goes back to its full price.' : '') + '</p>' +
        '<label>Why?<input data-rf-in="act-reason" maxlength="300" autocomplete="off" value="' + esc(act.reason) + '"></label>' + bar('go-decline', 'Decline', 'big danger');
    }
    if (!act.students) return '<h3>Use it for another student</h3><p class="meta">' + (act.problem ? esc(act.problem) : 'Loading students…') + '</p><div class="rf-acts">' + button('close-act', 'Go back', 'big') + '</div>';
    return '<h3>Use it for another student</h3>' + (act.students.length < 2 ? '<p>This family has only one student with tuition.</p>' : '<fieldset class="rf-choice"><legend>Whose next tuition is free?</legend>' + act.students.map(function (one) {
      return '<label><input type="radio" name="rf-student" data-rf-in="student" value="' + esc(one.scheduleId) + '"' + (act.scheduleId === one.scheduleId ? ' checked' : '') + '><span>' + esc(one.who) + '<span class="meta">' + esc(one.plan + (one.now ? ' · now' : '')) + '</span></span></label>';
    }).join('') + '</fieldset>') + bar('go-student', 'Use it for this student');
  }

  function page() {
    if (!on()) return '<h1>Referrals</h1><p class="quiet">' + (S.asked && S.switchRow ? 'Family referral links are off.' : 'Loading referrals.') + '</p>';
    if (!S.tab) S.tab = 'check';
    var cell = S.lists[listKey()];
    if (!cell) { pull(true); cell = S.lists[listKey()]; }
    var body = cell.body;
    var rows = body ? body.rows : [];
    var row = rows.filter(function (one) { return one.id === S.open; })[0];
    return '<div class="rf-page"><h1>Referrals</h1><p class="lede">A family that sends a new student gets a free tuition payment after the new student’s first payment goes through.</p>' +
      '<div class="chips rf-tabs" role="tablist" aria-label="Referrals">' + TABS.map(function (tab) {
        var n = body && body.counts ? body.counts[tab[0]] : 0;
        return '<button type="button" class="chip' + (S.tab === tab[0] ? ' on' : '') + '" role="tab" aria-selected="' + (S.tab === tab[0]) + '" data-rf="tab" data-id="' + tab[0] + '">' + tab[1] + (n ? ' ' + n : '') + '</button>';
      }).join('') + '</div>' +
      (cell.state === 'error' ? '<p class="note" role="alert">' + esc(cell.message) + ' ' + button('again', 'Try again', 'textbtn') + '</p>' : '') +
      (!body ? (cell.state === 'loading' ? '<p class="quiet">Loading referrals.</p>' : '') : !rows.length ? '<p class="empty-state">' + EMPTY[S.tab] + '</p>'
        : '<div class="rf-split' + (row ? ' has-open' : '') + '"><div class="rf-list">' + rows.map(rowHtml).join('') + '</div><div class="rf-side">' + (row ? detailHtml(row) : '<p class="rf-none meta">Pick a referral to see it here.</p>') + '</div></div>') +
      (body && body.givenCents ? '<p class="meta rf-given">Free tuition given this year: ' + esc(ctx().money(body.givenCents)) + '. This is not income.</p>' : '') + '</div>';
  }

  function decide(id, action, body, said) {
    var act = S.act || (S.act = { id: id, kind: action, reason: '' });
    if (act.busy) return;
    act.busy = true;
    act.problem = '';
    draw();
    ctx().api('/v1/family-referrals/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: body }).then(function (res) {
      act.busy = false;
      if (res.ok) {
        S.act = null;
        S.families = {};
        // Each yes answers one question. The next one is on the page.
        ctx().toast('ok', action === 'confirm' && res.body && res.body.row && res.body.row.status === 'check' ? 'Saved. There is one more question.' : said);
        reload();
      } else {
        act.problem = problem(res, res.offline ? 'Look again before you try once more.' : 'Nothing was changed.');
        if (action === 'seen' || (action === 'confirm' && res.status === 409)) { S.act = null; ctx().toast('bad', act.problem); }
        if (res.offline || res.status === 409) reload();
      }
      draw();
    });
  }

  /* ---- buttons ---- */

  function click(el) {
    var act = el.getAttribute('data-rf');
    var id = el.getAttribute('data-id') || '';
    var pick = el.getAttribute('data-picker') || '';
    var again = function () { if (pick === 'enroll') paintEnroll(); else draw(); };
    if (act === 'open-pick') { picker(pick); if (pick === 'enroll') S.enroll.open = true; S.act = null; again(); return focusBox(pick); }
    if (act === 'close-pick') { delete S.pickers[pick]; if (pick === 'enroll') S.enroll.open = false; return again(); }
    if (act === 'nobody') { picker(pick).choice = 'nobody'; return pick === 'enroll' ? savePick(pick) : again(); }
    if (act === 'pick') {
      picker(pick).choice = (picker(pick).hits || []).filter(function (row) { return row.familyId === id; })[0] || null;
      return pick === 'enroll' && picker(pick).choice ? savePick(pick) : again();
    }
    if (act === 'unpick') { picker(pick).choice = null; picker(pick).problem = ''; again(); return focusBox(pick); }
    if (act === 'save-pick') return savePick(pick);
    if (act === 'lead-open') return openLead(id);
    if (act === 'profile-again') { loadFamily(id); return draw(); }
    if (act === 'make-link') {
      ctx().api('/v1/family-referrals/link', { method: 'POST', body: { familyId: S.families[id].body.familyId } }).then(function (res) {
        if (res.ok) loadFamily(id); else ctx().toast('bad', problem(res, 'The link was not made.'));
      });
      return;
    }
    if (act === 'copy') {
      var said = function () { ctx().toast('bad', 'The link was not copied. Press and hold the link to copy it.'); };
      if (!root.navigator.clipboard) return said();
      root.navigator.clipboard.writeText(el.getAttribute('data-url')).then(function () { ctx().toast('ok', 'Link copied.'); }, said);
      return;
    }
    if (act === 'qr') { S.families[id].qr = !S.families[id].qr; return draw(); }
    if (act === 'print') return print(id);
    if (act === 'page') return ctx().openPage();
    if (act === 'member') return ctx().openMember(id);
    if (act === 'tab') { S.tab = id; S.open = ''; S.act = null; S.pickers = {}; return pull(); }
    if (act === 'again') return pull();
    if (act === 'open') { S.open = id; S.act = null; S.pickers = {}; draw(); return; }
    if (act === 'back') { S.open = ''; S.act = null; S.pickers = {}; return draw(); }
    if (act === 'close-act') { S.act = null; return draw(); }
    if (act === 'ask-confirm' || act === 'ask-decline') {
      var asked = (((S.lists[listKey()] || {}).body || {}).rows || []).filter(function (row) { return row.id === id; })[0];
      S.act = { id: id, kind: act.slice(4), reason: '', question: asked ? asked.question : null };
      return draw();
    }
    if (act === 'ask-student') {
      var mine = S.act = { id: id, kind: 'student', students: null, scheduleId: '', reason: '' };
      draw();
      ctx().api('/v1/family-referrals/students?id=' + encodeURIComponent(id)).then(function (res) {
        if (S.act !== mine) return;
        if (res.ok && res.body && res.body.students) { mine.students = res.body.students; mine.scheduleId = (mine.students.filter(function (one) { return one.now; })[0] || {}).scheduleId || ''; }
        else mine.problem = problem(res, 'The students did not load.');
        draw();
      });
      return;
    }
    if (act === 'go-seen') { S.act = null; return decide(id, 'seen', {}, 'Taken off the list.'); }
    if (act === 'go-confirm') return decide(id, 'confirm', { question: S.act.question }, 'Confirmed.');
    if (act === 'go-decline') {
      if (S.act.reason.trim().length < 3) { S.act.problem = 'Write a short reason.'; return draw(); }
      return decide(id, 'decline', { reason: S.act.reason }, 'Declined.');
    }
    if (act === 'go-student') {
      if (!S.act.scheduleId) { S.act.problem = 'Choose a student.'; return draw(); }
      return decide(id, 'student', { scheduleId: S.act.scheduleId }, 'Saved.');
    }
    if (act === 'set-ask-on' || act === 'set-ask-off') { S.setting = { panel: act.slice(8), busy: false, problem: '' }; learn(); return draw(); }
    if (act === 'set-close') { S.setting = { panel: '', busy: false, problem: '' }; return draw(); }
    if (act === 'set-on') return flip(true);
    if (act === 'set-off') return flip(false);
  }
  function focusBox(id) {
    var box = document.querySelector('[data-rf-in][data-picker="' + id + '"]');
    if (box) box.focus({ preventScroll: true });
  }

  function typed(el) {
    var what = el.getAttribute('data-rf-in');
    if (what === 'q') { picker(el.getAttribute('data-picker')).q = el.value; look(el.getAttribute('data-picker')); }
    else if (what === 'reason') picker(el.getAttribute('data-picker')).reason = el.value;
    else if (what === 'act-reason' && S.act) S.act.reason = el.value;
    else if (what === 'student' && S.act) S.act.scheduleId = el.value;
  }

  /** `tools` is a function, so the school and the login are always the ones on screen now. */
  function start(tools) {
    var first = !ctxOf;
    ctxOf = tools;
    if (!first) return;
    document.addEventListener('click', function (event) {
      var el = event.target && event.target.closest && event.target.closest('[data-rf]');
      if (!el) {
        // A lead's card opens when it is clicked. Typing in our box on it does not.
        if (event.target && event.target.closest && event.target.closest('.rf-lead')) event.stopPropagation();
        return;
      }
      event.stopPropagation();
      event.preventDefault();
      if (!el.disabled) click(el);
    }, true);
    document.addEventListener('input', function (event) {
      if (event.target && event.target.getAttribute && event.target.getAttribute('data-rf-in')) typed(event.target);
    }, true);
  }

  root.CrmReferrals = {
    start: start, learn: learn, reset: function () { S = fresh(); }, on: on, page: page, pull: pull, settingHtml: settingHtml, profileHtml: profileHtml, leadHtml: leadHtml,
    enrollFor: enrollFor, enrollHtml: enrollHtml, enrollPick: enrollPick,
  };
})(typeof window !== 'undefined' ? window : globalThis);
