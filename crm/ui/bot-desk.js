/* Owner bot credentials, HTML newsletter, participant email, and session copy.
   Sample-safe: nothing here stores a token after the page is left. */
(function (root) {
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var SCOPES = [
    ['first_class.read', 'Read first-class bookings'],
    ['first_class.attendance', 'Mark first-class attendance'],
    ['inbox.read', 'Read unread inbox'],
    ['inbox.draft', 'Prepare inbox reply drafts'],
    ['hold_cancel.read', 'Read hold and cancel requests'],
    ['hold_cancel.request', 'Create pending hold or cancel requests'],
    ['messages.preview', 'Preview messages'],
    ['messages.draft', 'Prepare message drafts'],
    ['schedule.prepare', 'Prepare schedule changes'],
    ['events.prepare', 'Prepare event changes'],
    ['party.concierge', 'Party concierge'],
    ['newsletter.test', 'Send a newsletter test to the person who made the key'],
    ['newsletter.send', 'Ask to send a newsletter to families. An owner approves each one first'],
  ];
  var SCHOOLS = [
    ['waunakee', 'Waunakee'], ['eastmad', 'East Madison'], ['verona', 'Verona'], ['deforest', 'DeForest'],
    ['goninjaW', 'Go Ninja Waunakee'], ['goninjaV', 'Go Ninja Verona'],
  ];

  function state(ui) {
    if (!ui.botDesk) ui.botDesk = { bots: null, token: '', error: '', busy: false, flags: null, review: null };
    return ui.botDesk;
  }

  function load(ctx) {
    var st = state(ctx.ui);
    if (st.bots || st.busy) return;
    st.busy = true;
    ctx.api('/v1/crm-flags').then(function (res) {
      st.flags = res.ok && res.body ? res.body.flags : {};
      if (!st.flags.bot_access) { st.bots = []; st.busy = false; ctx.render(); return; }
      return ctx.api('/v1/owner/bots').then(function (list) {
        if (list.ok && list.body && list.body.bots) { st.bots = list.body.bots; st.error = ''; }
        else { st.bots = []; st.error = (list.body && list.body.error && list.body.error.message) || 'Bot credentials could not be loaded.'; }
        if (!st.flags.party_concierge) { st.review = []; st.busy = false; ctx.render(); return; }
        return ctx.api('/v1/owner/party-concierge').then(function (review) {
          st.busy = false;
          st.review = review.ok && review.body && review.body.parties ? review.body.parties : [];
          ctx.render();
        });
      });
    });
  }

  function page(ctx) {
    var st = state(ctx.ui);
    load(ctx);
    if (!st.flags) return '<p class="quiet">Loading bot access…</p>';
    if (!st.flags.bot_access) {
      return '<div class="card set-card"><p>Bot access is off. An owner can turn on the switch in the database after this release. Until then no bot credential works.</p></div>';
    }
    var rows = (st.bots || []).map(function (bot) {
      return '<li class="bot-row"><span><strong>' + esc(bot.name) + '</strong><span class="meta">' + esc((bot.schools || []).join(', ')) + ' · ' + esc((bot.scopes || []).join(', ')) + (bot.revokedAt ? ' · Revoked' : '') + '</span></span>' +
        (bot.revokedAt ? '' : '<button type="button" class="big" data-act="bot-revoke" data-id="' + esc(bot.id) + '">Revoke</button>') + '</li>';
    }).join('');
    return '<div class="card set-card bot-desk"><p>Each bot gets its own credential, limited to schools and actions. The secret is shown once. A bot cannot sign in as staff.</p>' +
      (st.error ? '<p class="bad">' + esc(st.error) + '</p>' : '') +
      (st.token ? '<div class="bot-token"><p>Copy this credential now. It will not be shown again.</p><code>' + esc(st.token) + '</code></div>' : '') +
      '<form class="bot-form" data-act="bot-create" onsubmit="return false">' +
      '<button type="button" class="big primary" data-act="bot-create">Create credential</button>' +
      '<label>Name<input id="bot-name" maxlength="80" placeholder="Front desk helper"></label>' +
      '<fieldset><legend>Schools</legend>' + SCHOOLS.map(function (row) {
        return '<label class="mc-check"><input type="checkbox" name="bot-school" value="' + row[0] + '"> ' + row[1] + '</label>';
      }).join('') + '</fieldset>' +
      '<fieldset><legend>Actions</legend>' + SCOPES.map(function (row) {
        return '<label class="mc-check"><input type="checkbox" name="bot-scope" value="' + row[0] + '"> ' + row[1] + '</label>';
      }).join('') + '</fieldset>' +
      '<label>Expires (optional)<input id="bot-expires" type="datetime-local"></label>' +
      '</form>' +
      '<ul class="bot-list">' + (rows || '<li class="quiet">No bot credentials yet.</li>') + '</ul></div>' + reviewHtml(st);
  }

  function reviewHtml(st) {
    if (!st.flags || !st.flags.party_concierge) return '';
    var rows = (st.review || []).map(function (party) {
      var actions = party.emailState === 'needs_review'
        ? '<button type="button" class="big" data-act="party-mark-sent" data-id="' + esc(party.id) + '">Mark already sent</button>' +
          '<button type="button" class="big" data-act="party-allow-retry" data-id="' + esc(party.id) + '">Allow a retry</button>'
        : '<button type="button" class="big primary" data-act="party-approve" data-id="' + esc(party.id) + '">Approve this email</button>';
      return '<li class="bot-row"><span><strong>' + esc(party.title) + '</strong><span class="meta">' + esc(party.to) + ' · ' + esc(party.shortLink || '') + '</span><pre>' + esc(party.content || '') + '</pre></span><span>' + actions + '</span></li>';
    }).join('');
    return '<div class="card set-card"><h2>Party email review</h2><p>An uncertain send stays here until you confirm it was sent or confirm it was not. An LVLUP email waits for your approval of this recipient, link, and content. Nothing is sent from this page.</p><ul class="bot-list">' + (rows || '<li class="quiet">No party emails need a decision.</li>') + '</ul></div>';
  }

  function handle(ctx, act, el) {
    var st = state(ctx.ui);
    if (act === 'party-approve' || act === 'party-mark-sent' || act === 'party-allow-retry') {
      var party = (st.review || []).filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      if (!party) return true;
      var path = act === 'party-approve' ? '/approve' : act === 'party-mark-sent' ? '/mark-sent' : '/allow-retry';
      var body = act === 'party-approve'
        ? { to: party.to, shortLink: party.shortLink, content: party.content }
        : act === 'party-mark-sent' ? { confirmSent: true } : { confirmNotSent: true };
      return ctx.api('/v1/owner/party-concierge/' + encodeURIComponent(party.id) + path, { method: 'POST', body: body }).then(function () {
        st.review = null; st.bots = null; ctx.render();
      });
    }
    if (act === 'bot-revoke') {
      return ctx.api('/v1/owner/bots/' + encodeURIComponent(el.getAttribute('data-id')) + '/revoke', { method: 'POST', body: {} }).then(function () {
        st.bots = null; ctx.render();
      });
    }
    if (act === 'bot-create') {
      var name = (root.document.getElementById('bot-name') || {}).value || '';
      var schools = [].map.call(root.document.querySelectorAll('input[name="bot-school"]:checked'), function (box) { return box.value; });
      var scopes = [].map.call(root.document.querySelectorAll('input[name="bot-scope"]:checked'), function (box) { return box.value; });
      var expires = (root.document.getElementById('bot-expires') || {}).value;
      return ctx.api('/v1/owner/bots', { method: 'POST', body: { name: name, schools: schools, scopes: scopes, expiresAt: expires ? new Date(expires).toISOString() : null } }).then(function (res) {
        if (res.ok && res.body && res.body.token) { st.token = res.body.token; st.bots = null; }
        else st.error = (res.body && res.body.error && res.body.error.message) || 'The credential was not created.';
        ctx.render();
      });
    }
    return false;
  }

  root.CrmBotDesk = { page: page, handle: handle, load: load };
})(typeof window !== 'undefined' ? window : globalThis);
