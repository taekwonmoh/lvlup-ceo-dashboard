/* Email and Text on an event's roster: who, the words, a look at what goes out, then send.
 * The server answers only while its switch is on, and the roster then says so. It picks the phones and emails,
 * one message for each family, and leaves out who already has it. This file never sees more than it shows. */
(function (root) {
  var SEND = function () { return root.CrmMessageSend; };
  var GROUPS = [['all', 'Everyone'], ['going', 'Going'], ['waitlist', 'Waitlist'], ['unpaid', 'Not paid'], ['no_waiver', 'No waiver']];
  var HELD = {
    no_contact: ['No phone that gets texts', 'No email on file'],
    no_consent: 'Did not agree to texts',
    opted_out: ['Asked us to stop texting', 'Asked us to stop emailing'],
    bounced: 'This email address does not work. Ask the family for a new one',
    missing_name: 'A name in this message is not on file',
    other_school: 'Goes to a school your login does not open',
    already_got: 'Already got this message',
    unclear: 'May already have it, so it is not sent again',
  };

  /** Pictures in the email. Without that file, or with its switch off, these are the plain words. */
  function pics() { return root.CrmEmailPictures; }
  function shown(ctx, text, message) { return pics() ? pics().html(text, message) : ctx.esc(text); }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function families(n) { return plural(n, 'family', 'families'); }
  function draft(ui) { return ui.eventMsg || null; }
  function log(ui, id) { return (ui.eventMsgLog || {})[id] || {}; }

  function inGroup(person, group) {
    if (group === 'going') return person.status === 'registered';
    if (group === 'waitlist') return person.status === 'waitlisted';
    if (group === 'unpaid') return person.unpaid;
    if (group === 'no_waiver') return person.noWaiver;
    return true;
  }
  function groupLabel(st) { return (GROUPS.filter(function (group) { return group[0] === st.group; })[0] || ['', ''])[1]; }
  function picked(st) { return ((st.page && st.page.people) || []).filter(function (row) { return st.on[row.id]; }); }
  function pick(st, group) {
    st.group = group;
    st.on = {};
    st.page.people.forEach(function (row) { if (inGroup(row, group)) st.on[row.id] = true; });
  }

  function url(st) { return '/v1/' + st.kind + '/' + encodeURIComponent(st.id) + '/messages'; }
  function draw(ctx) { ctx.ui.holdScroll = true; ctx.render(); }

  /** The people and what was sent before. Asked again each time the window opens, because a roster changes. */
  function load(ctx, kind, id, then) {
    var all = ctx.ui.eventMsgLog = ctx.ui.eventMsgLog || {};
    var row = all[id] = all[id] || {};
    row.asked = true;
    return ctx.api(url({ kind: kind, id: id })).then(function (res) {
      if (res.ok && res.body && Array.isArray(res.body.people)) { row.messages = res.body.messages || []; row.error = ''; if (then) then(res.body); }
      else { row.error = SEND().errorText(res); if (then) then(null, row.error); }
      draw(ctx);
    });
  }

  // ---- On the roster --------------------------------------------------------

  /** Each family got its own names, so the list says where they went. */
  function plainTags(text) {
    return String(text || '').replace(/\{\{?\s*first(_name)?\s*\}?\}/gi, '(first names)').replace(/\{\{?\s*(family_|member_)?last(_name)?\s*\}?\}/gi, '(last name)');
  }

  var WHAT = { sent: '', failed: 'did not go out', unclear: 'may have it', held: 'not delivered, held by our mail service' };

  function sentHtml(ctx, id) {
    var esc = ctx.esc;
    var row = log(ctx.ui, id);
    if (row.error && !row.messages) return '<p class="meta">Messages sent before did not load. <button type="button" class="textbtn" data-act="em-reload" data-id="' + esc(id) + '">Try again</button></p>';
    var list = row.messages || [];
    if (!list.length) return '';
    return '<details class="em-sent"' + (row.open ? ' open' : '') + '><summary data-act="em-sent" data-id="' + esc(id) + '">Messages sent (' + list.length + ')</summary>' + list.map(function (one) {
      return '<div class="em-one"><p class="em-one-head"><strong>' + (one.channel === 'sms' ? 'Text' : 'Email') + ' to ' + families(one.families) + '</strong><span class="meta">' + esc(ctx.when(one.at)) + ' · ' + esc(one.by) + '</span></p>' +
        (one.subject ? '<p class="em-one-subject">' + esc(plainTags(one.subject)) + '</p>' : '') + '<p class="em-words">' + (one.pictured ? shown(ctx, plainTags(one.pictured), one.picturesIn) : esc(plainTags(one.text))) + '</p>' +
        '<ul class="em-who">' + one.sends.map(function (send) {
          var what = WHAT[send.status] == null ? send.status : WHAT[send.status];
          return '<li><span><span class="em-name">' + esc(send.names) + '</span><span class="meta">' + esc(send.contact || '') + (what ? ' <span class="em-flag">' + esc(what) + '</span>' : '') + '</span></span>' +
            (send.conversationId && ctx.openChat ? '<button type="button" class="textbtn" data-act="em-chat" data-id="' + esc(send.conversationId) + '" aria-label="Open the conversation with ' + esc(send.contact || send.names) + '">Open</button>' : '') + '</li>';
        }).join('') + '</ul></div>';
    }).join('') + '</details>';
  }

  /** The two buttons and what was sent before. Empty while the server has this switched off. */
  function barHtml(ctx, on, kind, id, people) {
    if (!on || !ctx.can('messaging') || !SEND()) return '';
    if (!log(ctx.ui, id).asked) load(ctx, kind, id);
    var btn = function (channel, label) {
      return '<button type="button" class="big" data-act="em-open" data-kind="' + kind + '" data-id="' + ctx.esc(id) + '" data-channel="' + channel + '">' + label + '</button>';
    };
    return '<div class="em-bar">' + (people ? '<div class="em-btns">' + btn('email', 'Email') + btn('sms', 'Text') + '</div>' : '') + sentHtml(ctx, id) + '</div>';
  }

  // ---- The window: who, and the words ---------------------------------------

  function sample(st) {
    var first = picked(st)[0];
    var words = first ? first.name.replace(/ \(.*\)$/, '').split(' ') : [];
    return { name: words[0] || '', first: words[0] || 'Sam', last: words.slice(1).join(' ') || 'Sample', familyLast: words.slice(1).join(' ') || 'Sample' };
  }
  function countText(st) {
    var merge = root.CrmMessageMerge;
    return merge ? merge.smsCountLabel(st.body, sample(st)) : st.body.length + '/480 characters';
  }

  function peopleHtml(ctx, st) {
    var esc = ctx.esc;
    var people = st.page.people;
    var chips = GROUPS.map(function (group) {
      var n = people.filter(function (row) { return inGroup(row, group[0]); }).length;
      if (!n && group[0] !== 'all') return '';
      return '<button type="button" class="chip' + (st.group === group[0] ? ' on' : '') + '" data-act="em-group" data-id="' + group[0] + '" aria-pressed="' + (st.group === group[0]) + '">' + group[1] + ' <span class="em-n">' + n + '</span></button>';
    }).join('');
    var n = picked(st).length;
    return '<section class="em-people"><h3>Who gets it</h3><div class="chips em-groups" role="group" aria-label="Who gets it">' + chips + '</div>' +
      '<div class="split em-picked"><span class="meta" role="status">' + plural(n, 'person', 'people') + ' picked. Each family gets one message.</span>' +
      '<button type="button" class="textbtn em-fold" data-act="em-list" aria-expanded="' + !!st.listOpen + '">' + (st.listOpen ? 'Hide names' : 'Pick names') + '</button></div>' +
      '<div class="em-list' + (st.listOpen ? ' open' : '') + '">' + people.map(function (row) {
        var on = !!st.on[row.id];
        var note = [row.guest ? 'Guest' : '', row.status === 'waitlisted' ? 'Waitlist' : '', row.status === 'no_show' ? 'Did not come' : '', row.unpaid ? 'Not paid' : '', row.noWaiver ? 'No waiver' : ''].filter(Boolean).join(' · ');
        return '<button type="button" class="msg-to" role="checkbox" aria-checked="' + on + '" data-act="em-pick" data-id="' + esc(row.id) + '"><span class="box" aria-hidden="true"></span><span><span class="em-name">' + esc(row.name) + '</span>' + (note ? '<span class="meta">' + note + '</span>' : '') + '</span></button>';
      }).join('') + '</div></section>';
  }

  function wordsHtml(ctx, st) {
    var esc = ctx.esc;
    var text = st.channel === 'sms';
    if (pics()) pics().forChannel(st, 'body', text);
    var templates = (ctx.templates || []).map(function (row) {
      return '<button type="button" class="chip" data-act="em-template" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
    }).join('');
    return '<section class="em-write"><h3>Message</h3>' +
      (text ? '' : '<label class="msg-field">Subject<input id="em-subject" data-caret="em-subject" maxlength="200" value="' + esc(st.subject) + '" placeholder="' + esc(st.page.event.name) + '"></label>') +
      '<label class="msg-field"><span class="' + (text ? 'sr-only' : '') + '">Message</span><textarea id="em-body" data-caret="em-body"' + (text ? '' : ' data-pictures="roster-' + st.draft + '"') + ' rows="' + (text ? 5 : 8) + '" maxlength="' + (text ? 480 : 4000) + '" placeholder="Hi! {first} can bring a snack on Saturday.">' + esc(st.body) + '</textarea></label>' + (pics() ? pics().leftOut(st, 'body') : '') +
      (text ? '<p class="meta" id="em-count">' + esc(countText(st)) + '</p>' : '') +
      '<div class="em-tools">' + ctx.tools('em-body') +
      '<div class="chips compose-tags"><button type="button" class="chip" data-act="em-event">Event name and time</button>' + templates + '</div></div>' +
      '<p class="meta">A family with several children gets all their names, like “Ava and Ben”.</p>' +
      (st.error ? '<p class="compose-warn" role="alert">' + esc(st.error) + '</p>' : '') +
      '<button type="button" class="big primary" data-act="em-review"' + (st.busy || !picked(st).length ? ' disabled' : '') + '>' + (st.busy ? 'Checking…' : 'Review ' + (text ? 'text' : 'email')) + '</button></section>';
  }

  // ---- The window: what goes out --------------------------------------------

  function going(st) { return st.plan.recipients.filter(function (row) { return row.to.some(function (d) { return d.on; }); }); }

  function samplesHtml(ctx, st) {
    return st.plan.samples.map(function (one) {
      return '<div class="compose-preview"><strong>What the family of ' + ctx.esc(one.name) + ' gets</strong>' +
        (one.subject ? '<p class="meta">Subject: ' + ctx.esc(one.subject) + '</p>' : '') + '<p class="em-words">' + shown(ctx, one.text) + '</p></div>';
    }).join('');
  }

  /** The other families this same phone or email is ticked for. */
  function shares(rows, row, key) {
    return rows.filter(function (other) { return other !== row && other.to.some(function (d) { return d.on && d.key === key; }); });
  }
  function alsoFor(st, row, d) {
    var names = shares(st.plan.recipients, row, d.key).map(function (other) { return other.name; });
    return names.length ? 'one message, also for ' + names.join(', ') : '';
  }

  function toHtml(ctx, st, row) {
    var esc = ctx.esc;
    return '<li><strong>' + esc(row.name) + '</strong>' + (row.waiting ? ' <span class="meta em-inline">Waitlist</span>' : '') + row.to.map(function (d) {
      var note = [d.name, d.relation, d.people ? 'only for ' + d.people : '', d.bounced ? 'does not work' : d.optedOut ? 'asked us to stop' : '', d.got ? (d.got === 'sent' ? 'already got it' : 'may already have it') : '',
        d.before ? 'already got it for ' + d.before : '', d.on ? alsoFor(st, row, d) : ''].filter(Boolean).join(' · ');
      return '<button type="button" class="msg-to" role="checkbox" aria-checked="' + !!d.on + '" data-act="em-to" data-id="' + esc(row.id) + '" data-to="' + esc(d.key) + '"' + (st.busy || d.optedOut || d.got ? ' disabled' : '') + '>' +
        '<span class="box" aria-hidden="true"></span><span><span class="msg-to-address">' + esc(SEND().show(d.address)) + '</span><span class="meta">' + esc(note) + '</span></span></button>';
    }).join('') + '</li>';
  }

  function heldHtml(ctx, st) {
    var by = {};
    st.plan.held.forEach(function (row) { (by[row.reason] = by[row.reason] || []).push(row.name); });
    var rows = Object.keys(by).map(function (reason) {
      var label = HELD[reason] || reason;
      if (typeof label !== 'string') label = label[st.channel === 'sms' ? 0 : 1];
      return '<li><strong>' + ctx.esc(label) + ' (' + by[reason].length + ')</strong><span class="meta">' + ctx.esc(by[reason].join(', ')) + '</span></li>';
    });
    return rows.length ? '<h3>Not getting it</h3><ul class="em-held">' + rows.join('') + '</ul>' : '';
  }

  function reviewHtml(ctx, st) {
    var esc = ctx.esc;
    var plan = st.plan;
    var n = going(st).length;
    var text = st.channel === 'sms';
    var blocked = !plan.deliveryOn ? (text ? 'Texting' : 'Email') + ' is turned off in the CRM right now.'
      : plan.testMode ? 'The CRM is in test mode, so families cannot be reached.'
      : plan.quietHours ? 'Texts do not go out at night. Try again in the morning, or send an email.'
      : !n ? (plan.recipients.length ? 'Tick at least one ' + (text ? 'phone.' : 'email.') : 'Nobody here can get this message.') : '';
    var notes = [
      plan.size ? 'Up to ' + plan.size.characters + ' characters, ' + plural(plan.size.parts, 'text', 'texts') + ' for each phone.' : '',
      plan.removed ? plural(plan.removed, 'person is', 'people are') + ' no longer on the roster.' : '',
      plan.moved ? plural(plan.moved, 'person is', 'people are') + ' no longer on the list “' + groupLabel(st) + '”.' : '',
      (plan.replyElsewhere || []).length ? 'Some families go to ' + plan.replyElsewhere.join(', ') + '. Their replies go to that school’s inbox.' : '',
    ].filter(Boolean).map(function (line) { return '<p class="meta">' + esc(line) + '</p>'; }).join('');
    return '<section class="em-check"><h3>The message</h3>' + samplesHtml(ctx, st) + notes + heldHtml(ctx, st) + '</section>' +
      '<section class="em-going"><h3>' + (n ? families(n) + ' will get it' : 'Nobody will get it') + '</h3>' +
      (plan.recipients.length ? '<div class="msg-recipients"><ul>' + plan.recipients.map(function (row) { return toHtml(ctx, st, row); }).join('') + '</ul></div>' : '') +
      (blocked ? '<p class="compose-warn">' + esc(blocked) + '</p>' : '') +
      (st.error ? '<p class="compose-warn" role="alert">' + esc(st.error) + '</p>' : '') +
      '<div class="em-acts"><button type="button" class="big" data-act="em-back"' + (st.busy ? ' disabled' : '') + '>Keep editing</button>' +
      (blocked ? '' : '<button type="button" class="big primary" data-act="em-send"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Sending… ' + st.done + ' of ' + n : (text ? 'Text ' : 'Email ') + families(n)) + '</button>') + '</div></section>';
  }

  function sheetHtml(ctx) {
    var st = draft(ctx.ui);
    if (!st || !st.open) return '';
    var esc = ctx.esc;
    var inside = st.loadError ? '<p class="roster-error" role="alert">' + esc(st.loadError) + '</p><button type="button" class="big" data-act="em-again">Try again</button>'
      : !st.page ? '<p class="quiet" role="status">Loading the roster…</p>'
      : '<div class="em-cols">' + (st.plan ? reviewHtml(ctx, st) : peopleHtml(ctx, st) + wordsHtml(ctx, st)) + '</div>';
    var tab = function (channel, label) { return '<button type="button" class="chip' + (st.channel === channel ? ' on' : '') + '" data-act="em-channel" data-channel="' + channel + '" aria-pressed="' + (st.channel === channel) + '">' + label + '</button>'; };
    return '<div class="sheet em-sheet"><button type="button" class="sheet-back" data-act="em-close" aria-label="Close"></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="Message the people on this event">' +
      '<div class="split em-head"><div><h2>' + esc(st.page ? st.page.event.name : 'Message') + '</h2>' + (st.page && st.page.event.when ? '<p class="meta">' + esc(st.page.event.when) + '</p>' : '') + '</div>' +
      '<button type="button" class="sheet-close" data-act="em-close"' + (st.busy ? ' disabled' : '') + '>Close</button></div>' +
      (st.page && !st.plan ? '<div class="chips em-channel" role="group" aria-label="Email or text">' + tab('email', 'Email') + tab('sms', 'Text') + '</div>' : '') + inside + '</div></div>';
  }

  // ---- What the buttons do --------------------------------------------------

  function open(ctx, kind, id, channel) {
    var st = draft(ctx.ui);
    // Words typed before the window was closed are still there.
    if (!st || st.id !== id) {
      ctx.ui.eventMsgDraft = (ctx.ui.eventMsgDraft || 0) + 1;
      st = ctx.ui.eventMsg = { kind: kind, id: id, body: '', subject: '', on: {}, group: 'all', draft: ctx.ui.eventMsgDraft };
    }
    ctx.ui.toast = null;
    st.open = true; st.channel = channel; st.plan = null; st.error = ''; st.loadError = ''; st.page = null; st.busy = false;
    load(ctx, kind, id, function (page, error) {
      st.loadError = error || '';
      if (!page) return;
      st.page = page;
      if (st.group === 'picked') page.people.forEach(function (row) { st.on[row.id] = !!st.on[row.id]; });
      else pick(st, st.group);
    });
    draw(ctx);
  }

  function payload(st, ids, more) {
    var body = { channel: st.channel, body: st.body, sendId: st.sendId, registrationIds: ids, audience: st.group };
    if (st.channel === 'email') body.subject = st.subject;
    Object.keys(more || {}).forEach(function (key) { body[key] = more[key]; });
    return body;
  }

  function review(ctx, st) {
    if (st.busy) return;
    if (pics() && pics().busy()) { ctx.toast('bad', pics().WAIT); return; }
    // One id for the same words, so trying again cannot reach a family twice.
    var key = SEND().draftKey(st);
    if (st.sendKey !== key || !st.sendId) { st.sendKey = key; st.sendId = SEND().newId(); }
    st.busy = true; st.error = '';
    draw(ctx);
    ctx.api(url(st), { method: 'POST', body: payload(st, picked(st).map(function (row) { return row.id; })) }).then(function (res) {
      st.busy = false;
      if (res.ok && res.body && Array.isArray(res.body.recipients)) st.plan = res.body;
      else st.error = SEND().errorText(res) + ' Nothing was sent.';
      draw(ctx);
      top();
    });
  }
  function top() {
    var panel = root.document && root.document.querySelector('.em-sheet .panel');
    if (panel) panel.scrollTop = 0;
  }

  /** Families that share a ticked phone or email go out together, so it gets one message for all of them. */
  function nextBatch(left, size) {
    var batch = [];
    left.forEach(function (first) {
      if (batch.indexOf(first) >= 0) return;
      var group = [];
      (function add(row) {
        if (group.indexOf(row) >= 0) return;
        group.push(row);
        row.to.forEach(function (d) { if (d.on) shares(left, row, d.key).forEach(add); });
      })(first);
      if (!batch.length || batch.length + group.length <= size) batch = batch.concat(group);
    });
    return batch.slice(0, size);
  }

  function send(ctx, st) {
    if (st.busy) return;
    var left = going(st);
    var out = { sent: 0, failed: 0, unclear: 0, gone: 0 };
    st.busy = true; st.done = 0; st.error = '';
    draw(ctx);
    function finish(problem) {
      st.busy = false;
      load(ctx, st.kind, st.id);
      var verb = st.channel === 'sms' ? 'Texted ' : 'Emailed ';
      var said = verb + families(out.sent) + '.' + (out.unclear ? ' ' + families(out.unclear) + ' may have it, but nobody can tell. Look at Messages sent on this event.' : '') +
        (out.gone ? ' ' + plural(out.gone, 'person', 'people') + ' came off this list before it went out, so they did not get it.' : '');
      if (problem || out.failed) {
        st.plan = null;
        st.error = said + (out.failed ? ' It did not go out to ' + families(out.failed) + '.' : '') + (problem ? ' Stopped with ' + left.length + ' left. ' + problem : '') + ' Review and send again to finish. Nobody gets it twice.';
        draw(ctx);
        return;
      }
      ctx.ui.eventMsg = null;
      draw(ctx);
      ctx.toast(out.unclear ? 'bad' : 'ok', said);
    }
    function next() {
      if (!left.length) return finish('');
      var batch = nextBatch(left, st.plan.batchSize || 20);
      var ids = [];
      // Each family with its own ticks. A phone that is off for one family can be on for another.
      var to = batch.map(function (row) {
        ids = ids.concat(row.ids);
        return { ids: row.ids, keys: row.to.filter(function (d) { return d.on; }).map(function (d) { return d.key; }) };
      });
      return ctx.api(url(st), { method: 'POST', body: payload(st, ids, { to: to, confirm: true }) }).then(function (res) {
        if (!res.ok || !res.body || !Array.isArray(res.body.results)) return finish(SEND().errorText(res));
        res.body.results.forEach(function (row) {
          if (row.status === 'sent' || row.status === 'already_sent') out.sent += 1;
          else if (row.status === 'unclear') out.unclear += 1;
          else out.failed += 1;
        });
        out.gone += (res.body.removed || 0) + (res.body.moved || 0);
        left = left.filter(function (row) { return batch.indexOf(row) < 0; });
        st.done += batch.length;
        draw(ctx);
        return next();
      });
    }
    next();
  }

  /** A text is short and has no pictures. An email switched to Text and back is whole again when nobody changed the words. */
  function fitText(st) {
    if (pics()) pics().forChannel(st, 'body', true);
    var held = st.epHeld && st.epHeld.body, same = held && held.plain === st.body;
    st.body = st.body.slice(0, 480);
    if (same) held.plain = st.body;
  }

  /** Words put into the box by a button: a name tag, a link, a template, the event. */
  function keep(field) {
    var st = root.CrmEventMessages.current;
    if (!st || !field) return;
    if (field.id === 'em-body') st.body = field.value;
    if (field.id === 'em-subject') st.subject = field.value;
  }

  function handle(act, el, ctx) {
    if (!/^em-/.test(act)) return false;
    var st = draft(ctx.ui);
    var id = el.getAttribute('data-id');
    if (act === 'em-open') { open(ctx, el.getAttribute('data-kind'), id, el.getAttribute('data-channel')); return true; }
    if (act === 'em-reload') { log(ctx.ui, id).asked = false; draw(ctx); return true; }
    if (act === 'em-sent') { var row = log(ctx.ui, id); row.open = !row.open; return true; }
    if (act === 'em-chat') { ctx.openChat(el); return true; }
    if (!st) return true;
    if (act === 'em-close') { if (!st.busy || !st.plan) { st.open = false; st.busy = false; draw(ctx); } return true; }
    if (act === 'em-again') { open(ctx, st.kind, st.id, st.channel); return true; }
    if (st.busy) return true;
    if (act === 'em-review') { review(ctx, st); return true; }
    if (act === 'em-send') { if (st.plan) send(ctx, st); return true; }
    if (act === 'em-channel') { st.channel = el.getAttribute('data-channel'); st.error = ''; if (st.channel === 'sms') fitText(st); }
    if (act === 'em-group') pick(st, id);
    if (act === 'em-pick') { st.on[id] = !st.on[id]; st.group = 'picked'; }
    if (act === 'em-list') st.listOpen = !st.listOpen;
    if (act === 'em-back') st.plan = null;
    if (act === 'em-template') (ctx.templates || []).forEach(function (one) { if (one.id === id) st.body = one.body; });
    if (act === 'em-event') {
      var words = st.page.event.name + (st.page.event.when ? ', ' + st.page.event.when : '');
      root.CrmEventMessages.current = st;
      keep(root.CrmMessageCompose.insertInto('em-body', words));
    }
    if (act === 'em-to') st.plan.recipients.forEach(function (one) { if (one.id === id) one.to.forEach(function (d) { if (d.key === el.getAttribute('data-to')) d.on = !d.on; }); });
    draw(ctx);
    return true;
  }

  function onInput(target, ctx) {
    var st = draft(ctx.ui);
    if (!st || !st.open || (target.id !== 'em-body' && target.id !== 'em-subject')) return false;
    root.CrmEventMessages.current = st;
    keep(target);
    var count = root.document.getElementById('em-count');
    if (count) count.textContent = countText(st);
    return true;
  }

  /** After each draw: the boxes a name tag can go into. */
  function drawn(ui) {
    var st = draft(ui);
    root.CrmEventMessages.current = st && st.open ? st : null;
    if (st && st.open && root.CrmMessageCompose) root.CrmMessageCompose.trackFocus(['em-body', 'em-subject']);
  }

  root.CrmEventMessages = { barHtml: barHtml, sheetHtml: sheetHtml, handle: handle, onInput: onInput, drawn: drawn, keep: keep, current: null };
})(typeof window !== 'undefined' ? window : globalThis);
