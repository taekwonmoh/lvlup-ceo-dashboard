/* Live staff email and texts. Review first, then send in small batches.
 * The browser sends member ids. The API looks up contacts, opt-outs, and names. */
(function (root) {
  var HELD = {
    no_contact: 'No email on file',
    opted_out: 'Opted out',
    missing_name: 'Missing a name used in this message',
    same_contact: 'Same contact as another student here, so that family gets one message',
  };

  function newId() {
    var c = root.crypto;
    if (c && c.randomUUID) return c.randomUUID();
    var b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    var hex = Array.prototype.map.call(b, function (n) { return (n + 256).toString(16).slice(1); }).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function errorText(res) {
    if (res && res.offline) return 'The CRM did not answer.';
    var error = res && res.body && res.body.error;
    return (error && error.message) || 'The CRM did not accept that message.';
  }

  /** One id per message text, so retrying the same draft cannot reach a family twice. */
  function draftKey(draft) { return JSON.stringify([draft.channel, draft.subject || '', draft.body]); }

  function payload(draft, sendId, memberIds, confirm) {
    var body = { channel: draft.channel, body: draft.body, sendId: sendId, memberIds: memberIds };
    if (draft.channel === 'email') body.subject = draft.subject;
    if (confirm) body.confirm = true;
    return body;
  }

  function review(api, draft, sendId, memberIds) {
    return api('/v1/messages/send', { method: 'POST', body: payload(draft, sendId, memberIds, false) }).then(function (res) {
      if (res.ok && res.body && Array.isArray(res.body.readyIds)) return { ok: true, plan: res.body };
      return { ok: false, message: errorText(res) + ' Nothing was sent.' };
    });
  }

  /** Send in order. Stops at the first batch the API refuses or does not answer. */
  function send(api, draft, sendId, plan, onProgress) {
    var ids = plan.readyIds.slice();
    var total = ids.length;
    var out = { total: total, done: 0, failedIds: [], leftIds: [], message: '' };
    function next() {
      if (!ids.length) return Promise.resolve(out);
      var batch = ids.slice(0, plan.batchSize || 20);
      return api('/v1/messages/send', { method: 'POST', body: payload(draft, sendId, batch, true) }).then(function (res) {
        if (!res.ok || !res.body || !Array.isArray(res.body.results)) {
          out.leftIds = ids;
          out.message = errorText(res);
          return out;
        }
        res.body.results.forEach(function (row) {
          if (row.status === 'sent' || row.status === 'already_sent') out.done += 1;
          else out.failedIds.push(row.memberId);
        });
        ids = ids.slice(batch.length);
        if (onProgress) onProgress(out.done, total);
        return next();
      });
    }
    return next();
  }

  function resultText(out, channel) {
    var verb = channel === 'sms' ? 'Texted ' : 'Emailed ';
    var text = verb + plural(out.done, 'family', 'families') + '.';
    if (out.failedIds.length) text += ' ' + out.failedIds.length + ' did not go through and stay in the list.';
    if (out.leftIds.length) {
      text += ' Stopped with ' + out.leftIds.length + ' left. ' + out.message + ' Review and send again to finish. Nobody gets it twice.';
    }
    return text;
  }

  function heldHtml(esc, plan) {
    var groups = {};
    (plan.held || []).forEach(function (row) { (groups[row.reason] = groups[row.reason] || []).push(row.name); });
    return Object.keys(groups).map(function (reason) {
      var label = HELD[reason] || reason;
      if (reason === 'no_contact' && plan.channel === 'sms') label = 'No mobile number on file';
      var names = groups[reason];
      var shown = names.slice(0, 12).join(', ') + (names.length > 12 ? ', and ' + (names.length - 12) + ' more' : '');
      return '<p class="meta"><strong>' + esc(label) + ' (' + names.length + '):</strong> ' + esc(shown) + '</p>';
    }).join('');
  }

  function reviewHtml(esc, state) {
    var plan = state.plan;
    var n = plan.readyIds.length;
    var verb = plan.channel === 'sms' ? 'Text' : 'Email';
    var blocked = '';
    if (!plan.deliveryOn) blocked = verb + ' delivery is off on the live CRM.';
    else if (plan.testMode) blocked = 'The live CRM is in test mode, so families cannot be reached.';
    else if (plan.quietHours) blocked = 'It is quiet hours, so texts cannot go out right now. Try again in the morning, or switch to email.';
    else if (!n) blocked = 'Nobody in this list can get this message.';
    return '<div class="msg-review" role="group" aria-label="Review before sending">' +
      '<h3>' + verb + ' ' + plural(n, 'family', 'families') + '?</h3>' +
      (plan.sample ? '<div class="compose-preview"><strong>As ' + esc(plan.sample.name) + '’s family will see it</strong>' +
        (plan.sample.subject ? '<p class="meta">Subject: ' + esc(plan.sample.subject) + '</p>' : '') + '<p>' + esc(plan.sample.text) + '</p></div>' : '') +
      heldHtml(esc, plan) +
      (blocked ? '<p class="compose-warn">' + esc(blocked) + '</p>' : '') +
      (blocked ? '' : '<button type="button" class="big primary" data-act="msg-send-confirm"' + (state.busy ? ' disabled' : '') + '>' +
        esc(state.busy ? 'Sending… ' + state.done + ' of ' + n : 'Send now to ' + plural(n, 'family', 'families')) + '</button>') +
      '<button type="button" class="big" data-act="msg-send-cancel"' + (state.busy ? ' disabled' : '') + '>Keep editing</button></div>';
  }

  root.CrmMessageSend = {
    newId: newId, draftKey: draftKey, errorText: errorText, review: review, send: send,
    resultText: resultText, reviewHtml: reviewHtml,
  };
})(typeof window !== 'undefined' ? window : globalThis);
