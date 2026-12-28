/* Newsletter, participant email, and selected-session copy. Hidden while the switch is off. */
(function (root) {
  var flags = null;
  var loading = false;
  var sendIds = {};

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function flag(key) {
    return !!(flags && flags[key]);
  }

  function ensure(ctx) {
    if (flags || loading || !ctx || !ctx.api) return;
    loading = true;
    ctx.api('/v1/crm-flags').then(function (res) {
      loading = false;
      flags = res.ok && res.body && res.body.flags ? res.body.flags : {};
      if (ctx.render) ctx.render();
    }).catch(function () {
      loading = false;
      flags = {};
    });
  }

  function sendId(key) {
    if (!sendIds[key]) sendIds[key] = root.crypto && crypto.randomUUID ? crypto.randomUUID() : '00000000-0000-4000-8000-000000000001';
    return sendIds[key];
  }

  function newsletterHtml() {
    if (!flag('html_newsletter')) return '';
    return '<section class="card crm-tool" id="newsletter-desk"><h2>HTML newsletter</h2>' +
      '<p class="meta">Preview first. Images must be https. A plain-text alternative is required. Sending stays with a signed-in person.</p>' +
      '<label>Subject<input id="nl-subject" maxlength="200"></label>' +
      '<label>HTML<textarea id="nl-html" rows="8" placeholder="<p>This week at the school</p>"></textarea></label>' +
      '<label>Plain text<textarea id="nl-text" rows="4"></textarea></label>' +
      '<label>Member ids<textarea id="nl-ids" rows="2" placeholder="One member id per line"></textarea></label>' +
      '<div class="crm-tool-actions"><button type="button" class="big" data-act="nl-preview">Preview</button>' +
      '<button type="button" class="big primary" data-act="nl-send">Send newsletter</button></div>' +
      '<div id="nl-preview" class="nl-preview" hidden></div></section>';
  }

  function copyHtml() {
    if (!flag('session_copy')) return '';
    return '<section class="card crm-tool" id="session-copy"><h2>Copy selected sessions</h2>' +
      '<p class="meta">Copies one-off sessions such as belt tests. Nothing at the other school is deleted or overwritten. Bookings are not copied. Preview first.</p>' +
      '<label>Session ids<textarea id="sc-ids" rows="3" placeholder="One session id per line"></textarea></label>' +
      '<label>Copy to schools<input id="sc-to" placeholder="eastmad, verona"></label>' +
      '<label>New date (optional)<input id="sc-date" type="date"></label>' +
      '<label class="mc-check"><input id="sc-cross" type="checkbox"> Allow LVLUP and Go Ninja together</label>' +
      '<div class="crm-tool-actions"><button type="button" class="big" data-act="sc-preview">Preview copy</button>' +
      '<button type="button" class="big primary" data-act="sc-copy">Copy sessions</button></div>' +
      '<div id="sc-preview"></div></section>';
  }

  function participantHtml(sessionId) {
    if (!flag('participant_email')) return '';
    return '<section class="card crm-tool" id="participant-mail"><h2>Email participants</h2>' +
      '<p class="meta">Members and visitor guests. Canceled bookings are left out. Confirmed participants are the default.</p>' +
      '<div class="chips"><button type="button" class="chip on" data-act="pm-group" data-group="confirmed">Confirmed</button>' +
      '<button type="button" class="chip" data-act="pm-group" data-group="waitlist">Waitlist</button>' +
      '<button type="button" class="chip" data-act="pm-group" data-group="no_show">No-show</button>' +
      '<button type="button" class="chip" data-act="pm-group" data-group="attended">Attended</button></div>' +
      '<label>Subject<input id="pm-subject" maxlength="200"></label>' +
      '<label>Message<textarea id="pm-body" rows="4"></textarea></label>' +
      '<div class="crm-tool-actions"><button type="button" class="big" data-act="pm-preview" data-id="' + esc(sessionId) + '">Preview</button>' +
      '<button type="button" class="big primary" data-act="pm-send" data-id="' + esc(sessionId) + '">Send</button></div>' +
      '<div id="pm-preview"></div></section>';
  }

  function ids(id) {
    return String((root.document.getElementById(id) || {}).value || '').split(/\s+/).map(function (row) { return row.trim(); }).filter(Boolean);
  }

  function handle(ctx, act, el) {
    if (act === 'nl-preview' || act === 'nl-send') {
      if (!flag('html_newsletter')) return true;
      var newsKey = 'nl';
      return ctx.api('/v1/messages/newsletter', { method: 'POST', body: {
        subject: (root.document.getElementById('nl-subject') || {}).value,
        html: (root.document.getElementById('nl-html') || {}).value,
        text: (root.document.getElementById('nl-text') || {}).value,
        memberIds: ids('nl-ids'), sendId: sendId(newsKey), confirm: act === 'nl-send',
      } }).then(function (res) {
        if (act === 'nl-send' && res.ok) delete sendIds[newsKey];
        var box = root.document.getElementById('nl-preview');
        if (!box) return;
        box.hidden = false;
        box.innerHTML = res.ok ? '<p>Preview ready for ' + esc((res.body.readyIds || []).length) + ' families.</p><iframe title="Newsletter preview" sandbox="" srcdoc="' + esc(res.body.html || '') + '"></iframe><pre>' + esc(res.body.text || '') + '</pre>'
          : '<p>' + esc((res.body && res.body.error && res.body.error.message) || 'Preview failed.') + '</p>';
      });
    }
    if (act === 'sc-preview' || act === 'sc-copy') {
      if (!flag('session_copy')) return true;
      var dates = {};
      var on = (root.document.getElementById('sc-date') || {}).value;
      var sessionIds = ids('sc-ids');
      if (on) sessionIds.forEach(function (id) { dates[id] = on; });
      var path = act === 'sc-preview' ? '/v1/schedule/sessions/copy/preview' : '/v1/schedule/sessions/copy';
      return ctx.api(path, { method: 'POST', body: {
        sessionIds: sessionIds,
        toLocationIds: String((root.document.getElementById('sc-to') || {}).value || '').split(/[,\s]+/).filter(Boolean),
        dates: dates,
        allowCrossBrand: !!(root.document.getElementById('sc-cross') || {}).checked,
        confirm: act === 'sc-copy',
      } }).then(function (res) {
        var box = root.document.getElementById('sc-preview');
        if (box) box.innerHTML = '<pre>' + esc(JSON.stringify(res.body, null, 2)) + '</pre>';
      });
    }
    if (act === 'pm-preview' || act === 'pm-send') {
      if (!flag('participant_email')) return true;
      var sessionId = el.getAttribute('data-id');
      var group = (root.document.querySelector('#participant-mail .chip.on') || {}).getAttribute('data-group') || 'confirmed';
      var key = 'pm:' + sessionId + ':' + group;
      return ctx.api('/v1/schedule/sessions/' + encodeURIComponent(sessionId) + '/participants/email?group=' + group, { method: 'POST', body: {
        subject: (root.document.getElementById('pm-subject') || {}).value,
        body: (root.document.getElementById('pm-body') || {}).value,
        group: group,
        sendId: sendId(key),
        confirm: act === 'pm-send',
      } }).then(function (res) {
        if (act === 'pm-send' && res.ok) delete sendIds[key];
        var box = root.document.getElementById('pm-preview');
        if (box) box.innerHTML = '<pre>' + esc(JSON.stringify(res.body, null, 2)) + '</pre>';
      });
    }
    if (act === 'pm-group') {
      root.document.querySelectorAll('#participant-mail .chip').forEach(function (chip) { chip.classList.toggle('on', chip === el); });
      return true;
    }
    return false;
  }

  root.CrmTools = { newsletterHtml: newsletterHtml, copyHtml: copyHtml, participantHtml: participantHtml, handle: handle, ensure: ensure, flag: flag, known: function () { return flags !== null; } };
})(typeof window !== 'undefined' ? window : globalThis);
