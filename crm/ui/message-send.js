/* Live staff email and texts. Review first, then send in small batches.
 * The browser sends member ids. The API looks up contacts, opt-outs, and names, and
 * returns every phone or email it would use. Staff can untick any of them. */
(function (root) {
  var HELD = {
    no_contact: 'No email on file',
    opted_out: 'Opted out',
    typed_opted_out: 'Opted out, so nothing can be sent here',
    missing_name: 'Missing a name used in this message',
    same_contact: 'Same contact as another student here, so that family gets one message',
    no_text_consent: 'Lead who did not agree to texts. Text them one at a time, or email them',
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

  function show(address) { return root.CrmMemberInfo ? root.CrmMemberInfo.address(address) : address; }

  /** Recipients with at least one ticked destination. An older API sends no recipient list. */
  function chosen(plan) {
    return (plan.recipients || []).filter(function (row) { return row.to.some(function (d) { return d.on; }); });
  }

  function readyIds(plan) {
    return plan.recipients ? chosen(plan).map(function (row) { return row.memberId; }) : plan.readyIds;
  }

  /** The ticked destinations for one batch. The API sends to these and nothing else. */
  function ticked(plan, memberIds) {
    var out = [];
    chosen(plan).forEach(function (row) {
      if (memberIds.indexOf(row.memberId) >= 0) row.to.forEach(function (d) { if (d.on) out.push(d.address); });
    });
    return out;
  }

  function toggle(plan, memberId, address) {
    (plan.recipients || []).forEach(function (row) {
      if (row.memberId === memberId) row.to.forEach(function (d) { if (d.address === address && !d.optedOut) { d.on = !d.on; d.unticked = !d.on; } });
    });
  }

  /** `typed` is one number or address that staff typed, with the school it is sent from. It goes by itself. */
  function payload(draft, sendId, memberIds, confirm, to, typed) {
    var body = { channel: draft.channel, body: draft.body, sendId: sendId, memberIds: typed ? [] : memberIds };
    if (draft.channel === 'email') body.subject = draft.subject;
    if (confirm) body.confirm = true;
    if (to && !typed) body.to = to;
    if (typed) { body.typed = typed.value; body.locationId = typed.locationId; }
    return body;
  }

  /** `only` limits the message to one phone or email that is on file. */
  function review(api, draft, sendId, memberIds, only, typed) {
    return api('/v1/messages/send', { method: 'POST', body: payload(draft, sendId, memberIds, false, only ? [only] : null, typed) }).then(function (res) {
      if (res.ok && res.body && Array.isArray(res.body.readyIds)) {
        if (typed) res.body.typedSend = typed;
        return { ok: true, plan: res.body };
      }
      return { ok: false, message: errorText(res) + ' Nothing was sent.' };
    });
  }

  /** Send in order. Stops at the first batch the API refuses or does not answer. */
  function send(api, draft, sendId, plan, onProgress) {
    var ids = readyIds(plan).slice();
    var total = ids.length;
    var out = { total: total, done: 0, failedIds: [], leftIds: [], sentTo: [], message: '', typed: plan.typedSend ? plan.typedSend.value : '' };
    function next() {
      if (!ids.length) return Promise.resolve(out);
      var batch = ids.slice(0, plan.batchSize || 20);
      return api('/v1/messages/send', { method: 'POST', body: payload(draft, sendId, batch, true, plan.recipients ? ticked(plan, batch) : null, plan.typedSend) }).then(function (res) {
        if (!res.ok || !res.body || !Array.isArray(res.body.results)) {
          out.leftIds = ids;
          out.message = errorText(res);
          return out;
        }
        res.body.results.forEach(function (row) {
          (row.to || []).forEach(function (address) { if (out.sentTo.indexOf(address) < 0) out.sentTo.push(address); });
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
    if (out.typed) {
      if (out.done) return verb + out.typed + '.';
      return 'That did not go through to ' + out.typed + '. ' + (out.message || 'Nothing was sent.') + ' Review and send again. They will not get it twice.';
    }
    var text = verb + plural(out.done, 'family', 'families') + '.';
    if (out.sentTo.length && out.sentTo.length <= 3) text += ' Went to ' + out.sentTo.map(show).join(', ') + '.';
    else if (out.sentTo.length) text += ' History lists all ' + out.sentTo.length + (channel === 'sms' ? ' numbers.' : ' addresses.');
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
      var label = HELD[plan.typedSend && reason === 'opted_out' ? 'typed_opted_out' : reason] || reason;
      if (reason === 'no_contact' && plan.channel === 'sms') label = 'No mobile number on file';
      var names = groups[reason];
      var shown = names.slice(0, 12).join(', ') + (names.length > 12 ? ', and ' + (names.length - 12) + ' more' : '');
      return '<p class="meta"><strong>' + esc(label) + ' (' + names.length + '):</strong> ' + esc(shown) + '</p>';
    }).join('');
  }

  /** Who gets it, with the exact phone or email. Long lists fold and show ticked ones only. */
  function recipientsHtml(esc, state) {
    var plan = state.plan;
    var rows = plan.recipients || [];
    if (!rows.length) return '';
    var long = rows.length > 10;
    var count = 0;
    var list = rows.map(function (row) {
      // A typed number or address: exactly as typed, with whose it is. There is nothing to untick.
      if (row.typed) return '<li><strong class="msg-to-address">' + esc(row.typed) + '</strong>' + (row.note ? '<span class="meta">' + esc(row.note) + '</span>' : '') + '</li>';
      return '<li><strong>' + esc(row.name) + '</strong>' + row.to.map(function (d) {
        if (d.on) count += 1;
        if (long && !d.on && !d.unticked) return '';
        return '<button type="button" class="msg-to" role="checkbox" aria-checked="' + (d.on ? 'true' : 'false') + '" data-act="msg-to" data-id="' + esc(row.memberId) + '" data-to="' + esc(d.address) + '"' + (state.busy || d.optedOut ? ' disabled' : '') + '>' +
          '<span class="box" aria-hidden="true"></span><span><span class="msg-to-address">' + esc(show(d.address)) + '</span><span class="meta">' + esc([d.name, d.relation, d.optedOut ? 'opted out' : ''].filter(Boolean).join(' · ')) + '</span></span></button>';
      }).join('') + '</li>';
    }).join('');
    var label = plan.channel === 'sms' ? plural(count, 'phone number', 'phone numbers') : plural(count, 'email address', 'email addresses');
    if (plan.typedSend) return '<div class="msg-recipients"><p class="meta">Going to this ' + (plan.channel === 'sms' ? 'number' : 'address') + ', as you typed it.</p><ul>' + list + '</ul></div>';
    if (!long) return '<div class="msg-recipients"><p class="meta">Going to ' + label + '. Untick any you don’t want.</p><ul>' + list + '</ul></div>';
    return '<details class="msg-recipients"' + (state.listOpen ? ' open' : '') + '><summary data-act="msg-to-list">See all ' + label + '</summary><ul>' + list + '</ul></details>';
  }

  function reviewHtml(esc, state) {
    var plan = state.plan;
    var n = readyIds(plan).length;
    var verb = plan.channel === 'sms' ? 'Text' : 'Email';
    var blocked = '';
    if (!plan.deliveryOn) blocked = verb + ' delivery is off on the live CRM.';
    else if (plan.testMode) blocked = 'The live CRM is in test mode, so families cannot be reached.';
    else if (plan.quietHours) blocked = 'It is quiet hours, so texts cannot go out right now. Try again in the morning, or switch to email.';
    else if (!n) blocked = plan.typedSend ? 'This message cannot go to ' + plan.typedSend.value + '. The reason is below.' : plan.recipients && plan.recipients.length ? 'Tick at least one phone or email.' : 'Nobody in this list can get this message.';
    var typed = plan.typedSend ? (plan.channel === 'sms' ? 'this number' : 'this address') : '';
    return '<div class="msg-review" role="group" aria-label="Review before sending">' +
      '<h3>' + verb + ' ' + (typed || plural(n, 'family', 'families')) + '?</h3>' +
      (plan.sample ? '<div class="compose-preview"><strong>' + (typed ? 'As they will see it' : 'As ' + esc(plan.sample.name) + '’s family will see it') + '</strong>' +
        (plan.sample.subject ? '<p class="meta">Subject: ' + esc(plan.sample.subject) + '</p>' : '') + '<p>' + (root.CrmEmailPictures ? root.CrmEmailPictures.html(plan.sample.text) : esc(plan.sample.text)) + '</p></div>' : '') +
      recipientsHtml(esc, state) + heldHtml(esc, plan) +
      (blocked ? '<p class="compose-warn">' + esc(blocked) + '</p>' : '') +
      (blocked ? '' : '<button type="button" class="big primary" data-act="msg-send-confirm"' + (state.busy ? ' disabled' : '') + '>' +
        esc(state.busy ? 'Sending… ' + state.done + ' of ' + n : 'Send now to ' + (typed || plural(n, 'family', 'families'))) + '</button>') +
      '<button type="button" class="big" data-act="msg-send-cancel"' + (state.busy ? ' disabled' : '') + '>Keep editing</button></div>';
  }

  root.CrmMessageSend = {
    newId: newId, draftKey: draftKey, errorText: errorText, review: review, send: send,
    resultText: resultText, reviewHtml: reviewHtml, toggle: toggle, show: show,
  };
})(typeof window !== 'undefined' ? window : globalThis);
