/**
 * "View as family": opens the members site in a new tab, exactly as that parent sees it.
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

  /** The tab has to open on the tap itself, or the browser blocks it. Its address is set after. */
  function open(memberId, ctx) {
    var tab = root.open('', '_blank');
    if (!tab) { ctx.toast('bad', 'Your browser blocked the new tab. Allow pop-ups for this site, then try again.'); return; }
    tab.opener = null;
    try { tab.document.title = 'Opening'; tab.document.body.textContent = 'Opening the family view.'; } catch (err) { /* The tab still gets its address below. */ }
    ctx.api('/v1/desk/view-as', { method: 'POST', body: { memberId: memberId } }).then(function (res) {
      var body = res.body || {};
      if (!res.ok || String(body.url || '').indexOf(SITE) !== 0) {
        tab.close();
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

  root.CrmViewAs = { buttonHtml: buttonHtml, open: open };
}(typeof window !== 'undefined' ? window : globalThis));
