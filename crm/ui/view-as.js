/**
 * "View as family": opens the members site in a new tab, exactly as that parent sees it.
 * When two parents pay separately, staff choose which one first.
 * Read only. The server makes a link that works for 15 minutes and records who opened it.
 */
(function (root) {
  'use strict';

  var EYE = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  var SITE = 'https://lvlupma.com/members#viewas=';

  function buttonHtml(esc, who, wide) {
    if (!who || !who.id) return '';
    var name = esc((who.first || '') + ' ' + (who.last || ''));
    return '<button type="button" class="viewas-btn' + (wide ? ' is-wide' : '') + '" data-act="view-as" data-id="' + esc(who.id) + '" title="View as family" aria-label="View as family: ' + name + '">' +
      EYE + '<span>View as family</span></button>';
  }

  var asking = null; // { memberId, choices }: two parents who each see only their own payments

  function dialog(esc) {
    if (!asking) return '';
    return '<div class="sheet sp-sheet"><button type="button" class="sheet-back" data-act="view-as-close" aria-label="Close"></button><div class="panel" role="dialog" aria-modal="true" aria-label="View as family">' +
      '<h2>View as who?</h2><p>These parents pay separately. Each one sees only their own payments.</p><div class="sp-acts sp-stack">' + asking.choices.map(function (row) {
        return '<button type="button" class="big" data-act="view-as-pick" data-person="' + esc(row.guardianId) + '">View as ' + esc(row.name) + '</button>';
      }).join('') + '</div><div class="sp-acts sp-foot"><button type="button" class="big" data-act="view-as-close">Cancel</button></div></div></div>';
  }

  function ask(memberId, choices, ctx) { asking = { memberId: memberId, choices: choices }; if (ctx.render) ctx.render(); }

  function handle(act, el, ctx) {
    if (act === 'view-as') {
      var known = root.CrmSplitPay ? root.CrmSplitPay.payersOf(el.getAttribute('data-id')) : [];
      if (known.length > 1) ask(el.getAttribute('data-id'), known.map(function (row) { return { guardianId: row.id, name: row.name }; }), ctx);
      else open(el.getAttribute('data-id'), ctx);
    } else if (act === 'view-as-pick' && asking) {
      var memberId = asking.memberId;
      asking = null;
      open(memberId, ctx, el.getAttribute('data-person'));
      if (ctx.render) ctx.render();
    } else if (act === 'view-as-close') { asking = null; if (ctx.render) ctx.render(); }
    else return false;
    return true;
  }

  /** The tab has to open on the tap itself, or the browser blocks it. Its address is set after. */
  function open(memberId, ctx, guardianId) {
    var tab = root.open('', '_blank');
    if (!tab) { ctx.toast('bad', 'Your browser blocked the new tab. Allow pop-ups for this site, then try again.'); return; }
    tab.opener = null;
    try { tab.document.title = 'Opening'; tab.document.body.textContent = 'Opening the family view.'; } catch (err) { /* The tab still gets its address below. */ }
    ctx.api('/v1/desk/view-as', { method: 'POST', body: guardianId ? { memberId: memberId, guardianId: guardianId } : { memberId: memberId } }).then(function (res) {
      var body = res.body || {};
      if (!res.ok || String(body.url || '').indexOf(SITE) !== 0) {
        tab.close();
        var choices = body.error && body.error.code === 'choose_payer' && body.error.details && body.error.details.choices;
        if (choices && choices.length) { ask(memberId, choices, ctx); return; }
        ctx.toast('bad', (body.error && body.error.message) || 'The family view could not be opened. Try again.');
        return;
      }
      tab.location.replace(body.url);
      ctx.toast('ok', body.canSignIn
        ? 'Viewing as ' + body.viewing + '. You can look but not change anything.'
        : 'No email is on file, so this family cannot sign in yet. This is what they would see.');
    }).catch(function () {
      tab.close();
      ctx.toast('bad', 'The family view could not be opened. Check the connection and try again.');
    });
  }

  root.CrmViewAs = { buttonHtml: buttonHtml, open: open, dialog: dialog, handle: handle };
}(typeof window !== 'undefined' ? window : globalThis));
