/* Staff referral desk. Sample families only. Nothing is charged or sent. */
(function (root) {
  var STAGES = [
    ['invited', 'Invited'],
    ['lead', 'Lead'],
    ['trial', 'Trial / first class'],
    ['signed_up', 'Signed up'],
    ['confirmed', 'Confirmed'],
    ['rewarded', 'Rewarded'],
    ['closed', 'Rejected / expired'],
  ];

  function data() { return root.CRM_PREVIEW; }

  function rows() { return (data().referrals || []).slice(); }

  function bag(store) {
    store.referralDesk = store.referralDesk || { overrides: {}, added: [] };
    return store.referralDesk;
  }

  function inSchool(ctx, school) {
    if (typeof ctx.inView === 'function') return ctx.inView(school);
    var scope = (ctx.store && ctx.store.schoolScope) || 'all';
    return scope === 'all' || scope === school;
  }

  function merged(ctx) {
    var desk = bag(ctx.store);
    return rows().concat(desk.added || []).map(function (row) {
      var over = desk.overrides[row.id];
      return over ? Object.assign({}, row, over) : row;
    }).filter(function (row) { return inSchool(ctx, row.school); });
  }

  function stageOf(status) {
    if (status === 'trial_booked' || status === 'first_class') return 'trial';
    if (status === 'converted') return 'signed_up';
    if (status === 'rejected' || status === 'expired' || status === 'voided') return 'closed';
    return status;
  }

  function monthOf(ctx) {
    var day = String(ctx.asOf || '').slice(0, 7);
    return /^\d{4}-\d{2}$/.test(day) ? day : '2026-11';
  }

  function stats(ctx, month) {
    var list = merged(ctx).filter(function (row) { return String(row.createdOn || '').slice(0, 7) === month; });
    var confirmed = list.filter(function (row) { return row.status === 'confirmed' || row.status === 'rewarded'; }).length;
    return {
      referralsThisMonth: list.length,
      confirmedThisMonth: confirmed,
      conversionPct: list.length ? Math.round((confirmed / list.length) * 1000) / 10 : 0,
    };
  }

  function rewardLabel(row) {
    if (row.reward === 'applied') return 'Applied';
    if (row.reward === 'pending') return 'Pending';
    if (row.reward === 'reversed') return 'Reversed';
    return 'None yet';
  }

  function page(ctx) {
    var esc = ctx.esc;
    var list = merged(ctx);
    var scope = (ctx.store && ctx.store.schoolScope) || 'all';
    var place = scope === 'all' ? 'All Schools' : (root.CrmUi.school(scope).name || scope);
    var month = monthOf(ctx);
    var numbers = stats(ctx, month);
    var counts = {};
    list.forEach(function (row) {
      var key = stageOf(row.status);
      counts[key] = (counts[key] || 0) + 1;
    });
    var tops = {};
    list.forEach(function (row) {
      if (stageOf(row.status) === 'closed') return;
      if (row.status !== 'confirmed' && row.status !== 'rewarded' && row.status !== 'signed_up') return;
      tops[row.referrer] = (tops[row.referrer] || 0) + 1;
    });
    var topNames = Object.keys(tops).sort(function (a, b) { return tops[b] - tops[a] || a.localeCompare(b); }).slice(0, 3);
    var ref = '';
    try { ref = new URLSearchParams(location.search).get('ref') || ''; } catch (err) { ref = ''; }
    var query = (ctx.ui && ctx.ui.referrerQuery) || '';
    var matches = referrerChoices(ctx, query);
    var board = STAGES.map(function (stage) {
      var cards = list.filter(function (row) { return stageOf(row.status) === stage[0]; });
      return '<section class="ref-col" data-ref-stage="' + stage[0] + '"><h2>' + esc(stage[1]) + '</h2><p class="meta">' + cards.length + '</p>' +
        (cards.length ? cards.map(function (row) { return card(ctx, row); }).join('') : '<p class="quiet">None in this school.</p>') +
        '</section>';
    }).join('');
    return '<h1>Referrals</h1>' +
      '<p class="lede">' + esc(place) + '. Bonus months waive tuition after a friend is a paying member and the first tuition draft succeeds. Sample families. Nothing was charged.</p>' +
      '<div class="kpis" data-referral-stats="true">' +
      '<div class="card"><div class="meta">Referrals this month</div><strong>' + numbers.referralsThisMonth + '</strong></div>' +
      '<div class="card"><div class="meta">Conversion</div><strong>' + numbers.conversionPct + '%</strong></div>' +
      '<div class="card"><div class="meta">Rewards pending</div><strong>' + list.filter(function (row) { return row.reward === 'pending'; }).length + '</strong></div>' +
      '<div class="card"><div class="meta">Rewards applied</div><strong>' + list.filter(function (row) { return row.reward === 'applied'; }).length + '</strong></div>' +
      '</div>' +
      '<h2>Top referrers</h2>' +
      (topNames.length ? topNames.map(function (name) {
        return '<p class="meta">' + esc(name) + ' · ' + tops[name] + '</p>';
      }).join('') : '<p class="quiet">No confirmed referrals in this school yet.</p>') +
      '<div class="ref-board" data-referrals="board">' + board + '</div>' +
      '<h2>Add a referred lead</h2>' +
      '<form class="card" data-referral-form="staff">' +
      '<p class="meta">Search the referrer by name, or keep the code from a share link.</p>' +
      '<label>Referrer<input id="ref-referrer" value="' + esc(query) + '" placeholder="Jordan Sample"></label>' +
      (matches.length ? '<div class="chips">' + matches.map(function (row) {
        return '<button type="button" class="chip" data-act="ref-pick" data-id="' + esc(row.memberId) + '" data-name="' + esc(row.name) + '">' + esc(row.name) + '</button>';
      }).join('') + '</div>' : '') +
      '<label>Referral code<input id="ref-code" value="' + esc(ref || (ctx.ui && ctx.ui.referrerCode) || '') + '" placeholder="SAMPLE8K"></label>' +
      '<label>Friend<input id="ref-friend" value="' + esc((ctx.ui && ctx.ui.referrerFriend) || '') + '" placeholder="Parker Sample"></label>' +
      '<label>Email<input id="ref-email" value="' + esc((ctx.ui && ctx.ui.referrerEmail) || '') + '" placeholder="parker.sample@example.test"></label>' +
      '<label>Reason for a manual change<input id="ref-reason" value="' + esc((ctx.ui && ctx.ui.referrerReason) || '') + '" placeholder="Confirmed at the front desk"></label>' +
      '<button type="button" class="big primary" data-act="ref-save">Save lead</button>' +
      '</form>';
  }

  function card(ctx, row) {
    var esc = ctx.esc;
    var school = root.CrmUi.school(row.school).name;
    return '<article class="card" data-referral="' + esc(row.id) + '"><strong>' + esc(row.referrer) + ' → ' + esc(row.friend) + '</strong>' +
      '<p class="meta">' + esc(school) + ' · ' + esc(row.code) + ' · ' + esc(rewardLabel(row)) + '</p>' +
      '<div class="chips">' +
      '<button type="button" class="chip" data-act="ref-approve" data-id="' + esc(row.id) + '">Approve</button>' +
      '<button type="button" class="chip" data-act="ref-reverse" data-id="' + esc(row.id) + '">Reverse</button>' +
      '</div></article>';
  }

  function referrerChoices(ctx, query) {
    var q = String(query || '').trim().toLowerCase();
    if (q.length < 2) return [];
    var seen = {};
    return (data().referrers || []).filter(function (row) {
      if (!inSchool(ctx, row.school)) return false;
      if (row.name.toLowerCase().indexOf(q) < 0) return false;
      if (seen[row.memberId]) return false;
      seen[row.memberId] = true;
      return true;
    }).slice(0, 6);
  }

  function metricsHtml(ctx) {
    var esc = ctx.esc || function (value) {
      return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    };
    var month = ctx.month || monthOf(ctx);
    var numbers = stats(ctx, month);
    var scope = (ctx.store && ctx.store.schoolScope) || ctx.schoolScope || 'all';
    var place = scope === 'all' ? 'All Schools' : (root.CrmUi.school(scope).name || scope);
    return '<h2>Referrals</h2><div class="kpis" data-referral-metrics="true">' +
      '<div class="card"><div class="meta">' + esc(place) + ' · referrals this month</div><strong>' + numbers.referralsThisMonth + '</strong></div>' +
      '<div class="card"><div class="meta">Conversion</div><strong>' + numbers.conversionPct + '%</strong></div>' +
      '</div><p class="meta">Confirmed and rewarded referrals divided by referrals opened this month. The school selector above filters this.</p>';
  }

  function reason(ctx) {
    var box = document.getElementById('ref-reason');
    return (box && box.value.trim()) || (ctx.ui && ctx.ui.referrerReason) || '';
  }

  function handle(act, el, ctx) {
    if (act === 'ref-pick') {
      ctx.ui.referrerCode = '';
      ctx.ui.referrerId = el.getAttribute('data-id');
      ctx.ui.referrerQuery = el.getAttribute('data-name') || '';
      ctx.render();
      return true;
    }
    if (act === 'ref-save') {
      var friend = ((document.getElementById('ref-friend') || {}).value || '').trim();
      var code = ((document.getElementById('ref-code') || {}).value || '').trim().toUpperCase();
      var email = ((document.getElementById('ref-email') || {}).value || '').trim();
      if (!friend || !code) { ctx.toast('warn', 'Add the friend and the referral code.'); return true; }
      if (email && email.indexOf('@') < 0) { ctx.toast('warn', 'Use an email like parker.sample@example.test.'); return true; }
      var scope = ctx.store.schoolScope && ctx.store.schoolScope !== 'all' ? ctx.store.schoolScope : (ctx.schoolId || 'waunakee');
      bag(ctx.store).added.push({
        id: 'ref-local-' + Date.now().toString(36),
        school: scope,
        referrer: ctx.ui.referrerQuery || 'Sample family',
        friend: friend,
        code: code,
        status: 'lead',
        reward: 'none',
        createdOn: String(ctx.asOf || '2026-11-28').slice(0, 10),
      });
      ctx.save();
      ctx.toast('ok', 'Lead saved in the sample studio. Nothing was sent.');
      ctx.render();
      return true;
    }
    if (act === 'ref-approve' || act === 'ref-reverse') {
      var why = reason(ctx);
      if (why.length < 3) { ctx.toast('warn', 'Add a short reason first.'); return true; }
      var id = el.getAttribute('data-id');
      bag(ctx.store).overrides[id] = act === 'ref-approve'
        ? { status: 'rewarded', reward: 'pending', reason: why }
        : { status: 'rejected', reward: 'reversed', reason: why };
      ctx.save();
      ctx.toast('ok', act === 'ref-approve' ? 'Approved in the sample studio. Nothing was charged.' : 'Reversed in the sample studio. Nothing was charged.');
      ctx.render();
      return true;
    }
    return false;
  }

  root.CrmReferrals = { page: page, metricsHtml: metricsHtml, handle: handle, stats: stats };
})(typeof globalThis !== 'undefined' ? globalThis : this);
