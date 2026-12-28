/* A parent's own part of the tuition, where two people pay. GET /v1/me/split has only this
   parent's share, GET /v1/me/payment-methods only their own cards. POST /v1/me/split/agree is
   their own yes. Nothing here changes a share, and the other parent is never named. */
(function (root) {
  var page = null; // the last answer of GET /v1/me/split
  var methods = null; // the last answer of GET /v1/me/payment-methods
  var state = 'none'; // 'none' | 'loading' | 'ready' | 'error'
  var ticked = {}; // agree boxes by share id
  var messages = {}; // what went wrong, by share id
  var busy = false;

  function day(iso) {
    return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }) : '';
  }
  function money(cents) { return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' }); }
  function names(list) { return list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ', and ' + list[list.length - 1]; }
  function said(res, otherwise) { return (res && res.body && res.body.error && res.body.error.message) || otherwise; }

  var STATE = {
    by_hand: 'You pay the school yourself. Nothing is charged to a card.',
    nothing_to_pay: 'You have nothing to pay here.',
    needs_method: 'Add your card or bank account first. Then come back here to agree.',
    needs_agreement: 'We need your OK before anything is charged.',
    needs_date: 'You agreed. The school will confirm your first charge date.',
    ready: 'You are all set.',
  };

  function nextText(share) {
    if (share.state === 'by_hand' || share.state === 'nothing_to_pay') return '';
    if (share.onHold) return 'This membership is on hold.';
    if (share.collector === 'gymdesk') return 'Your share starts after the school moves billing to this system. The school will tell you the date.';
    // Before they agree, the words they agree to have the date.
    if (share.state === 'needs_method' || share.state === 'needs_agreement') return '';
    if (share.checking) return 'The school is checking a payment you made. After that we can tell you the next charge date.';
    return share.state === 'ready' && share.nextOnKnown && share.nextOn ? 'Next charge: ' + day(share.nextOn) + '.' : 'The school will confirm your first charge date.';
  }

  function shareHtml(ctx, share) {
    var esc = ctx.esc;
    var next = nextText(share);
    var off = busy ? ' disabled' : '';
    return '<div class="card my-split-card"><div class="meta">' + esc([names(share.students), share.planLabel].filter(Boolean).join(' · ')) + '</div>' +
      '<div class="price">' + esc(money(share.yourShareCents)) + '</div><p>' + (share.whole ? 'You pay all of this' + (share.until ? ' before ' + esc(day(share.until)) : '') : 'Your share') + ', ' + esc(share.every) + '</p>' +
      (share.whole ? '<p class="meta">This one is not split' : '<p class="meta">Full price ' + esc(money(share.priceCents))) + (share.yourPercent == null ? '' : '. You pay ' + esc(share.yourPercent) + '%') + '. A credit can make a bill lower.</p>' +
      (share.changes || []).map(function (row) { return '<p class="meta">From ' + esc(day(row.on)) + ' ' + (share.whole ? 'it' : 'your share') + ' is ' + esc(money(row.yourShareCents)) + '.</p>'; }).join('') +
      '<p><strong>' + esc(STATE[share.state] || '') + '</strong>' + (next && share.state !== 'needs_date' ? ' ' + esc(next) : '') + '</p>' +
      (share.state === 'needs_agreement' && share.agreeText && !page.readOnly
        ? '<label class="fam-hold-choice"><input type="checkbox" data-act="ms-tick" data-id="' + esc(share.id) + '"' + (ticked[share.id] ? ' checked' : '') + off + '><span>' + esc(share.agreeText) + '</span></label>' +
          (messages[share.id] ? '<p class="note" role="alert">' + esc(messages[share.id]) + '</p>' : '') +
          '<button type="button" class="big primary" data-act="ms-agree" data-id="' + esc(share.id) + '"' + off + '>' + (busy ? 'Saving…' : 'Agree') + '</button>'
        : share.state === 'needs_agreement' && page.readOnly ? '<p class="meta">The parent agrees here. This view only reads.</p>' : '') +
      (share.agreed && share.state !== 'needs_agreement' ? '<p class="meta">You agreed on ' + esc(day(share.agreed.on)) + '.</p>' : '') + '</div>';
  }

  function openHtml(ctx) {
    if (!page.open.length) return '';
    return '<h3>Not paid yet</h3>' + page.open.map(function (row) {
      return '<div class="card"><strong>' + ctx.esc(money(row.dueCents)) + '</strong><div class="meta">' + ctx.esc(names(row.students) + ' · due ' + day(row.dueOn)) + '</div><p>' + ctx.esc(row.message || '') + '</p></div>';
    }).join('');
  }

  function methodsHtml(ctx) {
    if (!methods) return '';
    return '<div class="card"><h3>Your cards and bank accounts</h3>' + (methods.methods.length ? '<ul class="fam-hold-list">' + methods.methods.map(function (row) {
      return '<li>' + ctx.esc([row.label, row.schoolName, row.expired ? 'Expired' : '', row.isDefault ? 'Used for your share' : ''].filter(Boolean).join(' · ')) + '</li>';
    }).join('') + '</ul>' : '<p>None yet. Use the link in the email from the school, or ask the front desk.</p>') + '<p class="meta">Nobody else in your family can see these.</p></div>';
  }

  function html(ctx) {
    if (!ctx.live) return '';
    if (state === 'error') return '<h2>Your share</h2><div class="card"><p>Your share did not load.</p><button type="button" class="big" data-act="ms-reload">Try again</button></div>';
    if (!page || !page.separate) return '';
    if (page.you !== 'payer') return '<h2>Tuition</h2><div class="card"><p>Two people each pay their own share of this tuition. There is nothing for you to pay here.</p></div>';
    return '<h2>Your share of tuition</h2>' + page.shares.map(function (share) { return shareHtml(ctx, share); }).join('') + openHtml(ctx) + methodsHtml(ctx) +
      (page.contactEmail ? '<p class="meta">To change your share, email ' + ctx.esc(page.contactEmail) + '.</p>' : page.note ? '<p class="meta">' + ctx.esc(page.note) + '</p>' : '');
  }

  function load(ctx) {
    if (!ctx.live) { page = null; methods = null; state = 'none'; return; }
    state = 'loading';
    ctx.api('/v1/me/split').then(function (res) {
      if (res && res.ok && res.body && Array.isArray(res.body.shares)) { page = res.body; state = 'ready'; }
      // Signed out, or a login with no family: the rest of the page says so.
      else if (res && (res.status === 401 || res.status === 403)) { page = null; state = 'none'; }
      else { page = null; state = 'error'; }
      if (page && page.you === 'payer') ctx.api('/v1/me/payment-methods').then(function (own) {
        methods = own && own.ok && own.body && Array.isArray(own.body.methods) ? own.body : null;
        ctx.render();
      });
      ctx.render();
    });
  }

  function agree(ctx, id) {
    var share = page && page.shares.filter(function (row) { return row.id === id; })[0];
    if (!share || busy) return;
    messages[id] = '';
    if (!ticked[id]) { messages[id] = 'Tick the box to agree.'; ctx.render(); return; }
    busy = true;
    ctx.render();
    ctx.api('/v1/me/split/agree', { method: 'POST', body: { id: id, agreeKey: share.agreeKey, agree: true } }).then(function (res) {
      busy = false;
      if (res && res.ok && res.body && res.body.agreed) { ticked[id] = false; ctx.toast('ok', 'Thank you. Your OK is saved. Nothing was charged.'); }
      else {
        var code = res && res.body && res.body.error && res.body.error.code;
        // New words need a new yes, so the tick comes off.
        if (code === 'terms_changed') ticked[id] = false;
        messages[id] = said(res, 'No answer came back. Please try again.');
      }
      load(ctx);
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (act.indexOf('ms-') !== 0) return false;
    if (act === 'ms-tick') { ticked[el.getAttribute('data-id')] = !!el.checked; return true; }
    if (act === 'ms-agree') { agree(ctx, el.getAttribute('data-id')); return true; }
    if (act === 'ms-reload') { load(ctx); ctx.render(); return true; }
    return false;
  }

  /** True when the balance on the page is this parent's own, not the family's. */
  function separate() { return !!(page && page.separate); }

  root.CrmMySplit = { html: html, load: load, handle: handle, separate: separate };
})(typeof window !== 'undefined' ? window : globalThis);
