/* Message center on the live CRM. All messages is one row per person or family: what they
 * wrote and what we wrote, texts and emails together, oldest to newest when opened. Receipts,
 * reminders, bulk mail and other system messages are hidden until staff ask for them.
 * Conversations is one row per phone or email. A reply goes only to the address chosen.
 * Shows live data only. When it cannot load, it says so instead of showing samples. */
(function (root) {
  function sendMax(channel) { return channel === 'email' ? 4000 : 480; }
  /** Any other status means it did not go out. */
  var STATUS = { failed: 'Failed', deferred: 'Waiting until morning', suppressed: 'Not sent, opted out', held: 'Not delivered. Held by our mail service.' };

  function state(ui) {
    if (!ui.center) {
      // `view` is '', 'unanswered' or 'unmatched'. `system` shows receipts, reminders, bulk mail and the like.
      ui.center = {
        unread: 0, channel: '', view: '', system: false, thread: null, log: null, logError: '', more: null, moreBusy: false,
        list: null, listError: '', open: null, busy: false, school: '', logKey: '', listKey: '',
      };
    }
    return ui.center;
  }

  /** The words, with the pictures of an email in them. */
  function shown(esc, text, message) { return root.CrmEmailPictures ? root.CrmEmailPictures.html(text, message) : esc(text); }

  function kindName(channel) { return channel === 'sms' ? 'Text' : 'Email'; }
  function show(address) { return root.CrmMemberInfo ? root.CrmMemberInfo.address(address) : String(address || ''); }
  function failText(res, what) {
    if (res.offline) return 'The CRM did not answer. ' + what + ' could not be loaded.';
    return what + ' could not be loaded.';
  }

  /** Redraw without losing the reply being typed. Another half-typed form is left alone. */
  function draw(ctx, quiet) {
    var doc = root.document;
    var active = doc && doc.activeElement;
    if (active && active.isContentEditable && active.closest('.ep')) active = doc.getElementById(active.closest('.ep').getAttribute('data-ep-for'));
    if (active && active.id === 'staff-draft') {
      ctx.ui.draft = active.value;
      ctx.ui.composeFocusId = 'staff-draft';
      ctx.ui.composeCursor = active.selectionStart;
    } else if (quiet && active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName || '')) return;
    ctx.ui.holdScroll = true;
    ctx.render();
  }

  /** The side, when the page is on one (ui/side.js), and the chosen location. */
  function sideParam(ctx) { return ctx.side ? ['side=' + ctx.side] : []; }
  function scopeParam(ctx) { return sideParam(ctx).concat(ctx.scope && ctx.scope !== 'all' ? ['locationId=' + encodeURIComponent(ctx.scope)] : []); }
  function withSide(path, ctx) { return path + (ctx.side ? '?side=' + ctx.side : ''); }

  /* ---- loading ---- */

  function pullLog(ctx, older) {
    var st = state(ctx.ui);
    var q = ['limit=50'].concat(scopeParam(ctx));
    if (st.channel) q.push('channel=' + st.channel);
    // No answer yet: they asked last. Not matched: nobody on file, or no school yet.
    if (st.view) q.push('view=' + st.view);
    if (st.system) q.push('system=1');
    if (older) {
      if (!st.more || st.moreBusy) return;
      st.moreBusy = true;
      q.push('before=' + encodeURIComponent(st.more));
      draw(ctx);
    }
    var key = st.logKey = q.join('&');
    ctx.api('/v1/messages/people?' + key).then(function (res) {
      if (st.logKey !== key) return; // a newer filter is loading
      st.moreBusy = false;
      if (res.ok && res.body && Array.isArray(res.body.threads)) {
        st.log = older ? (st.log || []).concat(res.body.threads) : res.body.threads;
        st.more = res.body.nextBefore || null;
        st.logError = '';
      } else st.logError = failText(res, 'Messages');
      draw(ctx);
    });
  }

  function pullList(ctx) {
    var st = state(ctx.ui);
    var q = scopeParam(ctx).concat(st.channel ? ['channel=' + st.channel] : []);
    var key = st.listKey = q.join('&');
    ctx.api('/v1/messages/conversations' + (key ? '?' + key : '')).then(function (res) {
      if (st.listKey !== key) return;
      if (res.ok && res.body && Array.isArray(res.body.conversations)) { st.list = res.body.conversations; st.listError = ''; }
      else st.listError = failText(res, 'Conversations');
      draw(ctx);
    });
  }

  function pull(ctx) {
    if (ctx.ui.inboxView === 'history') pullLog(ctx);
    else if (ctx.ui.inboxView === 'family') pullList(ctx);
  }

  /** Clears rows that belong to another filter, then loads. */
  function reload(ctx) {
    var st = state(ctx.ui);
    st.log = null; st.more = null; st.moreBusy = false; st.list = null; st.logError = ''; st.listError = '';
    st.logKey = ''; st.listKey = '';
    pull(ctx);
  }

  /** Unread count for the badge. New mail also refreshes what is on screen. */
  function poll(ctx) {
    var st = state(ctx.ui);
    var asked = st.side = ctx.side || '';
    ctx.api(withSide('/v1/messages/unread', ctx)).then(function (res) {
      if (!res.ok || !res.body || st.side !== asked) return; // the side changed while this was on its way
      if (asked && res.body.sides) st.sides = res.body.sides;
      var count = Number(res.body.count) || 0;
      var changed = count !== st.unread;
      st.unread = count;
      if (!changed) return;
      draw(ctx, true);
      if (ctx.ui.tab !== 'inbox') return;
      if (st.thread && ctx.ui.inboxView === 'history') { loadThread(ctx); if (!((st.log || []).length > 50)) pullLog(ctx); }
      else if (st.open && ctx.ui.inboxView === 'family') loadOpen(ctx, st.open.id);
      // Older pages already on screen stay put. The next visit starts from the top.
      else if (!(ctx.ui.inboxView === 'history' && (st.log || []).length > 50)) pull(ctx);
    });
  }

  function loadOpen(ctx, id) {
    var st = state(ctx.ui);
    // In a thread the reply box belongs to one of its addresses. The whole thread is read again.
    if (st.thread) { loadThread(ctx); return; }
    var path = '/v1/messages/conversations/' + encodeURIComponent(id);
    ctx.api(withSide(path, ctx)).then(function (res) {
      if (!st.open || st.open.id !== id) return;
      if (!(res.ok && res.body && res.body.conversation)) {
        // Keep what is already on screen when a refresh fails.
        if (!st.open.messages) st.open.error = failText(res, 'That conversation');
        draw(ctx);
        return;
      }
      st.open.who = res.body.conversation;
      st.open.messages = res.body.messages || [];
      st.open.error = '';
      draw(ctx);
      ctx.api(path + '/read', { method: 'POST', body: ctx.side ? { side: ctx.side } : {} }).then(function (done) { if (done.ok) poll(ctx); });
    });
  }

  /* ---- a thread: everybody of one family at one school ---- */

  function addressKey(who) { return who.channel + ' ' + who.address; }

  /** The address the reply box writes to. The rest of this file works on `st.open`, as for one conversation. */
  function pickAddress(st, key) {
    var t = st.thread, rows = (t.data && t.data.addresses) || [], before = st.open;
    var who = rows.filter(function (row) { return addressKey(row) === key; })[0] ||
      rows.filter(function (row) { return row.id === t.data.replyTo; })[0] || rows[0] || null;
    if (!who) { st.open = null; return; }
    t.to = addressKey(who);
    var same = before && before.key === t.to;
    st.open = {
      id: who.id, key: t.to, who: who, messages: t.messages, error: '', draft: t.draft,
      sendKey: same ? before.sendKey : '', sendId: same ? before.sendId : '', find: same ? before.find : null, newsAsk: same ? before.newsAsk : false, late: same ? before.late : null,
    };
  }

  function loadThread(ctx) {
    var st = state(ctx.ui), t = st.thread;
    if (!t) return;
    var path = '/v1/messages/people/' + encodeURIComponent(t.id);
    ctx.api(withSide(path, ctx)).then(function (res) {
      if (st.thread !== t) return;
      if (!(res.ok && res.body && res.body.thread)) {
        // Keep what is already on screen when a refresh fails.
        if (!t.messages) t.error = failText(res, 'That conversation');
        draw(ctx);
        return;
      }
      t.data = res.body.thread;
      t.messages = res.body.messages || [];
      t.error = '';
      // The row in the list follows what the thread now says.
      (st.log || []).forEach(function (row) { if (row.id === t.id) row.unanswered = !!t.data.unanswered; });
      pickAddress(st, t.to);
      draw(ctx);
      ctx.api(path + '/read', { method: 'POST', body: ctx.side ? { side: ctx.side } : {} }).then(function (done) {
        if (!done.ok) return;
        (st.log || []).forEach(function (row) { if (row.id === t.id) row.unread = 0; });
        poll(ctx);
      });
    });
  }

  function openThread(ctx, id) {
    var st = state(ctx.ui);
    ctx.ui.draft = '';
    st.drafts = (st.drafts || 0) + 1;
    st.open = null;
    st.thread = { id: id, data: null, messages: null, error: '', to: '', draft: st.drafts };
    st.school = '';
    ctx.render();
    loadThread(ctx);
  }

  function open(ctx, id) {
    var st = state(ctx.ui);
    ctx.ui.draft = '';
    st.thread = null;
    ctx.ui.inboxView = 'family';
    st.drafts = (st.drafts || 0) + 1;
    st.open = { id: id, who: null, messages: null, error: '', sendKey: '', sendId: '', draft: st.drafts };
    st.school = '';
    ctx.render();
    loadOpen(ctx, id);
  }

  /* ---- screens ---- */

  function badge(ui) { return ui.center ? ui.center.unread : 0; }

  function filters(ctx, withDirection) {
    var st = state(ctx.ui);
    function chips(act, label, current, options) {
      return '<div class="mc-chips" role="group" aria-label="' + label + '">' + options.map(function (o) {
        var on = current === o[0];
        return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="' + act + '" data-val="' + o[0] + '" aria-pressed="' + on + '">' + o[1] + '</button>';
      }).join('') + '</div>';
    }
    return '<div class="mc-filters"><label class="mc-school">' + (ctx.side === 'goninja' ? 'Location' : 'School') + '<select id="mc-school">' + ctx.schools.map(function (row) {
      return '<option value="' + ctx.esc(row.id) + '"' + (row.id === ctx.scope ? ' selected' : '') + '>' + ctx.esc(row.name) + '</option>';
    }).join('') + '</select></label>' +
      chips('mc-channel', 'Type', st.channel, [['', 'Texts and emails'], ['sms', 'Texts'], ['email', 'Emails']]) +
      (withDirection ? chips('mc-view', 'Show', st.view, [['', 'Everyone'], ['unanswered', 'No answer yet'], ['unmatched', 'Not matched']]) +
        '<button type="button" class="chip mt-system' + (st.system ? ' on' : '') + '" data-act="mc-system" aria-pressed="' + !!st.system + '">Show system messages</button>' : '') + '</div>';
  }

  function errorCard(ctx, text) {
    return '<div class="card"><p>' + ctx.esc(text) + '</p><button type="button" class="big" data-act="mc-retry">Try again</button></div>';
  }

  function where(ctx, id) { return id ? ctx.school(id) : 'No school yet'; }

  /** "Text", "Email", or both when a thread has both. */
  function kinds(row) {
    var list = row.channels && row.channels.length ? row.channels : [row.last.channel];
    return (list.indexOf('sms') >= 0 ? ['Text'] : []).concat(list.indexOf('email') >= 0 ? ['Email'] : []).join(' and ');
  }

  function threadRow(ctx, row) {
    var esc = ctx.esc, st = state(ctx.ui), last = row.last;
    var on = st.thread && st.thread.id === row.id;
    var ours = last.from === 'us';
    var failed = ours && !last.system && last.status !== 'sent' && last.status !== 'delivered';
    var from = last.system ? 'System' : ours ? (failed ? 'We wrote, not sent' : 'We wrote') : 'They wrote';
    var text = (last.subject && last.channel === 'email' && last.preview.indexOf(last.subject.slice(0, 60)) !== 0 ? last.subject + ' · ' : '') + last.preview;
    return '<button type="button" class="mc-row mt-row' + (row.unread ? ' unread' : '') + (on ? ' on' : '') + '" data-act="mc-thread" data-id="' + esc(row.id) + '"' + (on ? ' aria-current="true"' : '') + '>' +
      '<span class="mc-row-top"><strong>' + esc(row.name || show(last.address)) + '</strong>' +
      (row.unanswered ? '<span class="mt-flag">No answer yet</span>' : '') +
      (row.unread ? '<span class="nav-badge" aria-label="' + row.unread + ' new">' + row.unread + '</span>' : '') +
      '<span class="meta">' + esc(ctx.when(last.at)) + '</span></span>' +
      '<span class="mc-row-text"><span class="mt-from ' + (last.system ? 'sys' : ours ? 'us' : 'them') + '">' + from + '</span> ' + esc(text) + '</span>' +
      '<span class="meta">' + esc([kinds(row), about(row), where(ctx, row.locationId), row.unmatched ? 'Not matched' : ''].filter(Boolean).join(' · ')) + '</span></button>';
  }

  function threadList(ctx) {
    var st = state(ctx.ui);
    var filtered = st.channel || (ctx.scope && ctx.scope !== 'all');
    var hidden = st.system ? '' : '<p class="meta mt-note">Receipts, reminders, bulk mail and other system messages are hidden.</p>';
    // The page can land here by itself, from an old link or a login that may not write. Then nobody asked yet.
    if (!st.log && !st.logError && !st.logKey) pullLog(ctx);
    if (st.logError && !st.log) return errorCard(ctx, st.logError);
    if (!st.log) return '<p class="quiet">Loading messages.</p>';
    if (!st.log.length) {
      var none = st.view === 'unmatched' ? 'Nothing is waiting to be matched. Every incoming message here has a person and a school.'
        : st.view === 'unanswered' ? 'Nobody is waiting for an answer.'
        : filtered ? 'No conversations match these filters.'
        : 'No conversations yet. When a family writes, or you write to one, it shows here.';
      return '<div class="card"><p class="meta">' + none + '</p></div>' + hidden;
    }
    return hidden + '<div class="mc-list">' + st.log.map(function (row) { return threadRow(ctx, row); }).join('') + '</div>' +
      (st.logError ? '<p class="compose-warn">' + ctx.esc(st.logError) + '</p>' : '') +
      (st.more ? '<button type="button" class="big" data-act="mc-older"' + (st.moreBusy ? ' disabled' : '') + '>' + (st.moreBusy ? 'Loading…' : 'Load older conversations') + '</button>' : '');
  }

  /** One message in an open thread. A system message is one quiet line. */
  function threadMsg(ctx, msg, many) {
    var esc = ctx.esc;
    var ours = msg.direction === 'sent';
    var kind = kindName(msg.channel);
    var note = ours && msg.status !== 'sent' && msg.status !== 'delivered' ? (STATUS[msg.status] || 'Not sent') : '';
    var bad = note ? ' · <span class="mc-bad">' + esc(note) + '</span>' : '';
    if (msg.system) {
      var what = msg.sort === 'group' ? 'Group ' + kind.toLowerCase() + ' to ' + msg.people + ' people' : kind + ' · ' + (msg.notice || 'Automatic message');
      var words = msg.sort === 'notice' ? '' : String(msg.subject && msg.channel === 'email' ? msg.subject : msg.body || '').replace(/\s+/g, ' ').trim();
      return '<div class="mt-sys"><span class="mt-sys-tag">System</span> ' + esc(what) + (words ? ' · “' + esc(words.length > 160 ? words.slice(0, 159) + '…' : words) + '”' : '') +
        (msg.by ? ' · Sent by ' + esc(msg.by) : '') + ' · ' + esc(ctx.when(msg.at)) + bad + '</div>';
    }
    var whose = ours ? (many ? kind + ' to ' + show(msg.address) : kind) : kind + (msg.from ? ' from ' + msg.from : '') + (many || !msg.from ? ' · ' + show(msg.address) : '');
    return '<div class="mc-msg ' + (ours ? 'out' : 'in') + '">' +
      '<span class="mt-tag ' + (msg.channel === 'sms' ? 'txt' : 'email') + '">' + esc(whose) + '</span>' +
      (msg.channel === 'email' && msg.subject ? '<strong>' + esc(msg.subject) + '</strong>' : '') +
      '<p>' + shown(esc, msg.pictured || msg.body || '', msg.id) + '</p><span class="meta">' +
      (ours ? (msg.by ? 'Sent by ' + esc(msg.by) + ' · ' : 'Sent ') : 'Received ') + esc(ctx.when(msg.at)) +
      (msg.typed ? ' · Typed as ' + esc(msg.typed) : '') + bad + '</span></div>';
  }

  function threadHtml(ctx) {
    var st = state(ctx.ui), esc = ctx.esc, t = st.thread;
    var back = '<button type="button" class="textbtn mc-back" data-act="mc-back">‹ All messages</button>';
    if (t.error) return back + errorCard(ctx, t.error);
    if (!t.messages) return back + '<p class="quiet">Loading.</p>';
    var data = t.data, who = st.open && st.open.who;
    var many = data.addresses.length > 1;
    var head = '<div class="mc-head"><div><h2>' + esc(data.name || (who ? show(who.address) : 'Conversation')) + '</h2><p class="meta">' +
      esc([about(data), many ? data.addresses.length + ' phones and emails' : (data.name && who ? show(who.address) : ''), where(ctx, data.locationId)].filter(Boolean).join(' · ')) + '</p></div>' +
      (data.unanswered ? '<span class="mt-flag">No answer yet</span>' : '') +
      (data.memberId ? '<button type="button" class="big" data-act="open" data-id="' + esc(data.memberId) + '">Open profile</button>' : '') + '</div>';
    var list = t.messages.filter(function (msg) { return st.system || !msg.system; });
    var quiet = data.system ? '<p class="meta mt-note">' + (st.system
      ? 'System messages are showing. <button type="button" class="textbtn" data-act="mc-system">Hide them</button>'
      : data.system + (data.system === 1 ? ' system message is' : ' system messages are') + ' hidden: receipts, reminders and bulk mail. <button type="button" class="textbtn" data-act="mc-system">Show</button>') + '</p>' : '';
    var log = '<div class="mc-thread mt-thread" tabindex="0" role="log" aria-label="Messages"><div>' +
      (list.length ? list.map(function (msg) { return threadMsg(ctx, msg, many); }).join('') : '<p class="meta">Only system messages so far.</p>') + '</div></div>';
    if (!who) return back + head + quiet + log;
    var to = many ? '<div class="mc-chips mt-to" role="group" aria-label="Reply to">' + data.addresses.map(function (row) {
      var on = addressKey(row) === t.to;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="mc-to" data-key="' + esc(addressKey(row)) + '" aria-pressed="' + on + '">' +
        esc(kindName(row.channel) + ' ' + (row.name ? row.name + ' · ' : '') + show(row.address)) + '</button>';
    }).join('') + '</div>' : '';
    return back + head + quiet + log + to + tailHtml(ctx, who, true);
  }

  /** All messages: the list, and beside it on a wide screen the open thread. */
  function logHtml(ctx) {
    var st = state(ctx.ui);
    // A conversation left open on the other tab is not this page's.
    if (st.open && !st.thread) st.open = null;
    return '<div class="mt-wrap' + (st.thread ? ' has-open' : '') + '"><div class="mt-side">' + filters(ctx, true) + threadList(ctx) + '</div>' +
      '<div class="mt-main">' + (st.thread ? threadHtml(ctx) : '<p class="meta mt-empty">Choose a conversation to read the whole thread.</p>') + '</div></div>';
  }

  function listHtml(ctx) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
    // A thread left open on All messages is not this page's.
    if (st.thread) { st.thread = null; st.open = null; }
    if (st.open) return openHtml(ctx);
    var body;
    if (!st.list && !st.listError && !st.listKey) pullList(ctx);
    if (st.listError && !st.list) body = errorCard(ctx, st.listError);
    else if (!st.list) body = '<p class="quiet">Loading conversations.</p>';
    else if (!st.list.length) {
      body = '<div class="card"><p class="meta">' + (st.channel || (ctx.scope && ctx.scope !== 'all') ? 'No conversations match these filters.' : 'No one has written yet. When a family texts back, the conversation shows here.') + '</p></div>';
    } else {
      body = '<div class="mc-list">' + st.list.map(function (row) {
        return '<button type="button" class="mc-row' + (row.unread ? ' unread' : '') + '" data-act="mc-open" data-id="' + esc(row.id) + '">' +
          '<span class="mc-row-top"><strong>' + esc(row.name || show(row.address)) + '</strong>' + (row.unread ? '<span class="nav-badge" aria-label="' + row.unread + ' new">' + row.unread + '</span>' : '') +
          '<span class="meta">' + esc(ctx.when(row.at)) + '</span></span>' +
          '<span class="mc-row-text">' + (row.lastFrom === 'us' ? 'You: ' : '') + esc(row.preview) + '</span>' +
          '<span class="meta">' + esc([kindName(row.channel), about(row), where(ctx, row.locationId)].filter(Boolean).join(' · ')) + '</span></button>';
      }).join('') + '</div>';
    }
    return filters(ctx, false) + body;
  }

  /** "Mom of Ana Alder", or just the student when the student wrote. */
  function about(who) {
    if (!who.student) return who.relation === 'Lead' ? 'Lead' : who.name ? '' : 'Not on file';
    return who.relation === 'Student' ? 'Student' : (who.relation || 'Parent') + ' of ' + who.student;
  }

  function bubble(ctx, msg, channel) {
    var esc = ctx.esc;
    var ours = msg.direction === 'sent';
    var note = ours && msg.status !== 'sent' && msg.status !== 'delivered' ? (STATUS[msg.status] || 'Not sent') : '';
    var text = msg.body || (msg.kind ? 'Automatic message: ' + String(msg.kind).replace(/_/g, ' ') : '');
    return '<div class="mc-msg ' + (ours ? 'out' : 'in') + '">' +
      (channel === 'email' && msg.subject ? '<strong>' + esc(msg.subject) + '</strong>' : '') +
      '<p>' + shown(esc, msg.pictured || text, msg.id) + '</p><span class="meta">' + (ours ? 'Sent ' : 'Received ') + esc(ctx.when(msg.at)) + (note ? ' · <span class="mc-bad">' + esc(note) + '</span>' : '') + '</span></div>';
  }

  var STOPPED = { link: 'They used the link in a newsletter.', spam: 'They marked one of our emails as spam.', reply: 'They wrote to us to stop.', staff: 'Staff turned them off.', form: 'They said no on a form.', self: 'They turned them off in their own sign-in. Only they can turn them on.' };
  /** Whether newsletters go to this email, with the button that changes it. */
  function newsHtml(ctx, who) {
    var news = who.newsletters, st = state(ctx.ui);
    if (!news || who.optedOut || !who.locationId) return '';
    var off = st.newsBusy ? ' disabled' : '';
    if (st.open.newsAsk) {
      return '<div class="mc-news stopped" role="group" aria-label="Newsletters"><p><strong>Did the family ask for newsletters again?</strong></p><span class="mc-news-acts"><button type="button" class="textbtn" data-act="mc-news-on"' + off + '>Yes, turn on</button><button type="button" class="textbtn" data-act="mc-news-no">No</button></span></div>';
    }
    if (!news.stopped) return '<div class="mc-news"><p>Newsletters are on</p><button type="button" class="textbtn" data-act="mc-news-off"' + off + '>Turn off</button></div>';
    return '<div class="mc-news stopped" role="status"><p><strong>Newsletters stopped.</strong> ' + ctx.esc(STOPPED[news.by] || '') + ' Other emails still go out.</p><button type="button" class="textbtn" data-act="mc-news-ask"' + off + '>Turn back on</button></div>';
  }
  function setNews(ctx, on) {
    var st = state(ctx.ui), current = st.open, box = root.document.getElementById('staff-draft');
    if (!current || !current.who || st.newsBusy) return;
    if (box) ctx.ui.draft = box.value;
    st.newsBusy = true;
    ctx.ui.holdScroll = true;
    ctx.render();
    ctx.api('/v1/messages/conversations/' + encodeURIComponent(current.id) + '/newsletters', { method: 'POST', body: { on: on } }).then(function (res) {
      st.newsBusy = false;
      ctx.ui.holdScroll = true;
      current.newsAsk = false;
      if (res.ok && res.body && res.body.newsletters) { current.who.newsletters = res.body.newsletters; ctx.toast('ok', on ? 'Newsletters are on.' : 'Newsletters stopped. Other emails still go out.'); }
      else ctx.toast('bad', root.CrmMessageSend.errorText(res));
    });
  }

  /** "Who is this?": staff attach a sender nobody knows to a student or a lead. Only while the switch is on. */
  function attachOn() { return !!root.CrmTools && root.CrmTools.flag('message_attach'); }
  function whoHtml(ctx, who) {
    var st = state(ctx.ui), esc = ctx.esc, find = st.open.find || {};
    if (!attachOn() || who.memberId || who.leadId || who.student || who.relation === 'Instructor' || String(st.open.id).indexOf('in_') !== 0) return '';
    var rows = find.rows ? (find.rows.length ? '<div class="mc-list">' + find.rows.map(function (row) {
      var lead = row.kind === 'lead';
      return '<button type="button" class="mc-row" data-act="mc-who-pick" data-id="' + esc(row.id) + '" data-kind="' + (lead ? 'lead' : 'student') + '" data-name="' + esc(row.name) + '"' + (st.busy ? ' disabled' : '') + '>' +
        '<span class="mc-row-top"><strong>' + esc(row.name) + '</strong></span>' +
        '<span class="meta">' + esc([lead ? 'Lead' : 'Student', row.parent ? 'Parent: ' + row.parent : '', ctx.school(row.locationId)].filter(Boolean).join(' · ')) + '</span></button>';
    }).join('') + '</div>' : '<p class="meta">Nobody matches. Try another name, or a phone or an email.</p>') : '';
    return '<div class="card mc-who"><label>Who is this?<input id="mc-who-q" autocomplete="off" placeholder="A name, a parent, a phone or an email" value="' + esc(find.q || '') + '"></label>' +
      '<button type="button" class="big" data-act="mc-who-find"' + (find.busy ? ' disabled' : '') + '>' + (find.busy ? 'Searching…' : 'Search') + '</button>' + rows +
      '<p class="meta">Nobody on file has this ' + (who.channel === 'sms' ? 'number' : 'email') + '. Pick the student or lead it belongs to, and this conversation is kept with them. Nothing is sent.</p></div>';
  }
  function whoFind(ctx) {
    var st = state(ctx.ui), current = st.open, box = root.document.getElementById('mc-who-q');
    if (!current || !current.who) return;
    var find = current.find = current.find || {};
    if (box) find.q = box.value;
    var q = String(find.q || '').trim();
    if (q.length < 2) { ctx.toast('bad', 'Type at least two letters or digits.'); return; }
    find.busy = true;
    ctx.ui.holdScroll = true;
    ctx.render();
    var ask = ['q=' + encodeURIComponent(q), 'limit=8', 'leads=1'].concat(current.who.locationId ? ['locationId=' + encodeURIComponent(current.who.locationId)] : []);
    ctx.api('/v1/members/search?' + ask.join('&')).then(function (res) {
      find.busy = false;
      ctx.ui.holdScroll = true;
      if (res.ok && res.body && Array.isArray(res.body.members)) { find.rows = res.body.members; ctx.render(); }
      else ctx.toast('bad', failText(res, 'The search'));
    });
  }
  function whoPick(ctx, el) {
    var st = state(ctx.ui), current = st.open;
    if (!current || st.busy) return;
    var id = el.getAttribute('data-id'), name = el.getAttribute('data-name') || 'them';
    st.busy = true;
    ctx.ui.holdScroll = true;
    ctx.render();
    ctx.api('/v1/messages/conversations/' + encodeURIComponent(current.id) + '/person', { method: 'POST', body: el.getAttribute('data-kind') === 'lead' ? { leadId: id } : { memberId: id } }).then(function (res) {
      st.busy = false;
      ctx.ui.holdScroll = true;
      if (!res.ok) { ctx.toast('bad', root.CrmMessageSend.errorText(res)); return; }
      ctx.toast('ok', 'Attached to ' + name + '.');
      if (st.open === current) { current.find = null; loadOpen(ctx, current.id); }
    });
  }

  function openHtml(ctx) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
    var back = '<button type="button" class="textbtn mc-back" data-act="mc-back">‹ All conversations</button>';
    if (st.open.error) return back + errorCard(ctx, st.open.error);
    if (!st.open.messages) return back + '<p class="quiet">Loading.</p>';
    var who = st.open.who;
    var head = '<div class="mc-head"><div><h2>' + esc(who.name || show(who.address)) + '</h2><p class="meta">' +
      esc([about(who), who.name ? show(who.address) : '', where(ctx, who.locationId)].filter(Boolean).join(' · ')) + '</p></div>' +
      (who.memberId ? '<button type="button" class="big" data-act="open" data-id="' + esc(who.memberId) + '">Open profile</button>' : '') + '</div>';
    var log = '<div class="mc-thread" tabindex="0" role="log" aria-label="Messages"><div>' + st.open.messages.map(function (msg) { return bubble(ctx, msg, who.channel); }).join('') + '</div></div>';
    if (!who.locationId) return back + head + log + tailHtml(ctx, who, false);
    head += newsHtml(ctx, who);
    return back + head + log + tailHtml(ctx, who, false);
  }

  /** What is under the messages: who this is, which school, and the reply box. `news` puts the newsletter row here too. */
  function tailHtml(ctx, who, news) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
    var sms = who.channel === 'sms';
    if (!who.locationId) {
      return whoHtml(ctx, who) + '<div class="card mc-assign"><label>Which school is this for?<select id="mc-assign"><option value="">Choose a school</option>' + ctx.schools.filter(function (row) { return row.id !== 'all'; }).map(function (row) {
        return '<option value="' + esc(row.id) + '"' + (st.school === row.id ? ' selected' : '') + '>' + esc(row.name) + '</option>';
      }).join('') + '</select></label><button type="button" class="big primary" data-act="mc-assign-save"' + (st.busy ? ' disabled' : '') + '>Save school</button>' +
        '<p class="meta">We could not tell which school this is for. Only owners, and staff who have every school, can see it. After you choose, that school’s staff can read and reply.' + (st.open.messages.some(function (msg) { return /\[Sent to the .+ number\.\]$/.test(msg.body || ''); }) ? ' The end of the text says which number it was sent to. If it says Go Ninja, pick a Go Ninja school. If it says LVLUP, pick one of the others. Then our reply comes from the same number. If both are here, start with either one. The rest waits until you pick a school for it.' : '') + '</p></div>';
    }
    var top = (news ? newsHtml(ctx, who) : '') + whoHtml(ctx, who);
    if (who.optedOut) {
      return top + '<p class="compose-warn">' + (sms ? 'This phone opted out of texts by replying STOP. We can text again after they reply START.' : who.bounced ? 'This email address does not work. Ask the family for a new one.' : 'This email unsubscribed, so we cannot email it.') + '</p>';
    }
    var on = who.deliveryOn && ctx.canSend(who.channel);
    // After hours: the server refused the text and said this login may send it anyway. Two presses, both here.
    var late = sms && on && st.open && st.open.late && st.open.late.address === who.address ? st.open.late : null;
    var whom = (who.name ? who.name + ' at ' : '') + show(who.address);
    var lateHtml = !late ? '' : '<div class="compose-warn mc-late" role="group" aria-label="Send after hours">' + (late.ask
      ? '<p><strong>Send this text now to ' + esc(whom) + '?</strong> It is after hours. Their phone gets it right away, and only this one text goes out.</p>' +
        '<button type="button" class="big primary" data-act="mc-late-send"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Sending…' : 'Yes, send it now') + '</button> ' +
        '<button type="button" class="big" data-act="mc-late-cancel"' + (st.busy ? ' disabled' : '') + '>Do not send</button>'
      : '<p>It is after hours, so this text was not sent. ' + esc(whom) + ' texted us in the last day, so you can still answer now.</p>' +
        '<button type="button" class="big" data-act="mc-late-ask">Send anyway</button>') + '</div>';
    return top + '<div class="family-compose"><label>Reply by ' + (sms ? 'text' : 'email') + '<textarea id="staff-draft"' + (sms ? '' : ' data-pictures="open-' + st.open.draft + '"') + ' maxlength="' + sendMax(who.channel) + '">' + esc(ctx.ui.draft || '') + '</textarea></label>' +
      ctx.tools('staff-draft') +
      '<button type="button" class="big primary" data-act="mc-send"' + (!on || st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Sending…' : (sms ? 'Send text' : 'Send email')) + '</button>' +
      '<p class="meta">' + (on ? 'Goes right away to ' + esc(show(who.address)) + ' only.' : (sms ? 'Texting' : 'Email') + ' is turned off on the live CRM. Nothing can be sent.') + '</p>' + lateHtml + '</div>';
  }

  /* ---- clicks ---- */

  /** `anyway` is the second press of Send anyway: the same words, sent after hours. Only an owner's is accepted. */
  function send(ctx, anyway) {
    var st = state(ctx.ui);
    var current = st.open;
    if (!current || !current.who || st.busy) return;
    var late = current.late;
    var box = root.document.getElementById('staff-draft');
    if (box) ctx.ui.draft = box.value;
    var text = String(ctx.ui.draft || '').trim();
    if (!text) { ctx.toast('bad', 'Write a reply first.'); return; }
    if (root.CrmEmailPictures && root.CrmEmailPictures.busy()) { ctx.toast('bad', root.CrmEmailPictures.WAIT); return; }
    // The same words keep the same id, so pressing send again after a lost answer cannot send twice.
    if (current.sendKey !== text) { current.sendKey = text; current.sendId = root.CrmMessageSend.newId(); }
    // The offer was for those words to that number. Anything else starts over with a normal send.
    anyway = !!(anyway && late && late.ask && late.text === text && late.address === current.who.address && current.who.channel === 'sms');
    current.late = anyway ? late : null;
    st.busy = true;
    ctx.ui.holdScroll = true;
    ctx.render();
    ctx.api('/v1/messages/conversations/' + encodeURIComponent(current.id) + '/reply', { method: 'POST', body: anyway ? { body: text, sendId: current.sendId, afterHours: true } : { body: text, sendId: current.sendId } }).then(function (res) {
      st.busy = false;
      ctx.ui.holdScroll = true;
      current.late = null;
      if (!res.ok) {
        var error = res.body && res.body.error;
        // Only the server offers this, and only to an owner for a number that texted in the last day.
        if (!anyway && error && error.code === 'quiet_hours' && error.details && error.details.sendAnyway === true && current.who.channel === 'sms') {
          current.late = { address: current.who.address, text: text, ask: false };
        }
        ctx.toast('bad', root.CrmMessageSend.errorText(res) + (res.offline ? ' Press send again. They will not get it twice.' : ''));
        return;
      }
      if (st.open === current) { ctx.ui.draft = ''; current.sendKey = ''; loadOpen(ctx, current.id); }
      ctx.toast('ok', res.body && res.body.status === 'already_sent' ? 'That reply already went out.' : (current.who.channel === 'sms' ? 'Text' : 'Email') + ' sent to ' + show(current.who.address) + '.');
    });
  }

  function assign(ctx) {
    var st = state(ctx.ui);
    var box = root.document.getElementById('mc-assign');
    if (box) st.school = box.value;
    if (!st.open || st.busy) return;
    if (!st.school) { ctx.toast('bad', 'Choose a school first.'); return; }
    var id = st.open.id;
    st.busy = true;
    ctx.api('/v1/messages/conversations/' + encodeURIComponent(id) + '/school', { method: 'POST', body: { locationId: st.school } }).then(function (res) {
      st.busy = false;
      if (!res.ok) { ctx.toast('bad', root.CrmMessageSend.errorText(res)); return; }
      ctx.toast('ok', 'Moved to ' + ctx.school(st.school) + '.' + (res.body && res.body.waiting ? ' What they sent to our other number still needs a school.' : ''));
      if (st.open && st.open.id === id) { st.school = ''; loadOpen(ctx, id); }
    });
  }

  /** Returns true when it handled the click. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('mc-') !== 0) return false;
    var st = state(ctx.ui);
    if (act === 'mc-open') open(ctx, el.getAttribute('data-id'));
    else if (act === 'mc-thread') openThread(ctx, el.getAttribute('data-id'));
    else if (act === 'mc-to') {
      var box = root.document.getElementById('staff-draft');
      if (box) ctx.ui.draft = box.value;
      if (st.thread && st.thread.data) { pickAddress(st, el.getAttribute('data-key')); ctx.ui.holdScroll = true; ctx.render(); }
    }
    else if (act === 'mc-back' && st.thread) { st.thread = null; st.open = null; ctx.ui.draft = ''; ctx.render(); pullLog(ctx); }
    else if (act === 'mc-back') { st.open = null; ctx.ui.draft = ''; ctx.render(); pullList(ctx); }
    else if (act === 'mc-channel') { st.channel = el.getAttribute('data-val') || ''; reload(ctx); draw(ctx); }
    else if (act === 'mc-view') { st.view = el.getAttribute('data-val') || ''; reload(ctx); draw(ctx); }
    // One switch for the list and for the open thread. The thread already has its system messages, so it only redraws.
    else if (act === 'mc-system') { st.system = !st.system; reload(ctx); draw(ctx); }
    else if (act === 'mc-older') pullLog(ctx, true);
    else if (act === 'mc-retry') {
      if (st.thread && st.thread.error) { st.thread.error = ''; loadThread(ctx); draw(ctx); }
      else if (st.open && ctx.ui.inboxView === 'family') { st.open.error = ''; loadOpen(ctx, st.open.id); draw(ctx); }
      else { reload(ctx); draw(ctx); }
    }
    else if (act === 'mc-news-off') setNews(ctx, false);
    else if (act === 'mc-news-on') setNews(ctx, true);
    else if (act === 'mc-news-ask' || act === 'mc-news-no') { if (st.open) st.open.newsAsk = act === 'mc-news-ask'; draw(ctx); }
    else if (act === 'mc-send') send(ctx);
    else if (act === 'mc-late-ask' || act === 'mc-late-cancel') {
      if (st.open && st.open.late) { if (act === 'mc-late-ask') st.open.late.ask = true; else st.open.late = null; }
      draw(ctx);
    }
    else if (act === 'mc-late-send') { if (st.open && st.open.late && st.open.late.ask) send(ctx, true); }
    else if (act === 'mc-assign-save') assign(ctx);
    else if (act === 'mc-who-find') whoFind(ctx);
    else if (act === 'mc-who-pick') whoPick(ctx, el);
    return true;
  }

  root.CrmMessageCenter = { logHtml: logHtml, listHtml: listHtml, handle: handle, pull: pull, reload: reload, poll: poll, badge: badge };
})(typeof window !== 'undefined' ? window : globalThis);
