/* Message center on the live CRM: every text and email, in and out, plus one
 * conversation per phone or email. A reply goes only to the address that wrote.
 * Shows live data only. When it cannot load, it says so instead of showing samples. */
(function (root) {
  function sendMax(channel) { return channel === 'email' ? 4000 : 480; }
  /** Any other status means it did not go out. */
  var STATUS = { failed: 'Failed', deferred: 'Waiting until morning', suppressed: 'Not sent, opted out', held: 'Not delivered. Held by our mail service.' };

  function state(ui) {
    if (!ui.center) {
      // Messages opens on what came in. In and out is one press away.
      ui.center = {
        unread: 0, channel: '', dir: 'received', log: null, logError: '', more: null, moreBusy: false,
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
    // Not matched: what came in with nobody on file, or with no school yet.
    if (st.dir === 'unmatched') q.push('direction=received', 'unmatched=1');
    else if (st.dir) q.push('direction=' + st.dir);
    if (older) {
      if (!st.more || st.moreBusy) return;
      st.moreBusy = true;
      q.push('before=' + encodeURIComponent(st.more));
      draw(ctx);
    }
    var key = st.logKey = q.join('&');
    ctx.api('/v1/messages/history?' + key).then(function (res) {
      if (st.logKey !== key) return; // a newer filter is loading
      st.moreBusy = false;
      if (res.ok && res.body && Array.isArray(res.body.items)) {
        st.log = older ? (st.log || []).concat(res.body.items) : res.body.items;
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
      if (st.open && ctx.ui.inboxView === 'family') loadOpen(ctx, st.open.id);
      // Older pages already on screen stay put. The next visit starts from the top.
      else if (!(ctx.ui.inboxView === 'history' && (st.log || []).length > 50)) pull(ctx);
    });
  }

  function loadOpen(ctx, id) {
    var st = state(ctx.ui);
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

  function open(ctx, id) {
    var st = state(ctx.ui);
    ctx.ui.draft = '';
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
      (withDirection ? chips('mc-dir', 'Direction', st.dir, [['', 'In and out'], ['received', 'In'], ['sent', 'Out'], ['unmatched', 'Not matched']]) : '') + '</div>';
  }

  function errorCard(ctx, text) {
    return '<div class="card"><p>' + ctx.esc(text) + '</p><button type="button" class="big" data-act="mc-retry">Try again</button></div>';
  }

  function where(ctx, id) { return id ? ctx.school(id) : 'No school yet'; }

  function logRow(ctx, it) {
    var esc = ctx.esc;
    var received = it.direction === 'received';
    var address = received ? it.from : it.to;
    var name = it.party && it.party !== address ? it.party : '';
    var title = name || (address ? show(address) : (received ? 'Unknown sender' : 'Recipient not recorded'));
    var note = received || it.status === 'sent' || it.status === 'delivered' ? '' : (STATUS[it.status] || 'Not sent');
    var text = it.body && it.subjectOrPreview && it.body.indexOf(it.subjectOrPreview.slice(0, 60)) !== 0 && it.channel === 'email'
      ? '<strong>' + esc(it.subjectOrPreview) + '</strong> ' + shown(esc, it.pictured || it.body, it.conversationId) : shown(esc, it.pictured || it.body || it.subjectOrPreview || '', it.conversationId);
    var inside = '<span class="mc-row-top"><span class="mc-way ' + (received ? 'in' : 'out') + '">' + (received ? 'In' : 'Out') + '</span><strong>' + esc(title) + '</strong><span class="meta">' + esc(ctx.when(it.at)) + '</span></span>' +
      '<span class="mc-row-text">' + text + '</span>' +
      '<span class="meta">' + esc([kindName(it.channel), it.partyKind === 'lead' ? 'Lead' : '', it.unmatched ? 'Not matched' : '', name && address ? show(address) : '', it.recipientFrom === 'family_record' ? 'from the family record' : '', it.typed ? 'Typed as ' + it.typed : '', it.typed && it.sentBy ? 'Sent by ' + it.sentBy : '', where(ctx, it.locationId)].filter(Boolean).join(' · ')) +
      (note ? ' · <span class="mc-bad">' + esc(note) + '</span>' : '') + '</span>';
    return it.conversationId
      ? '<button type="button" class="mc-row" data-act="mc-open" data-id="' + esc(it.conversationId) + '">' + inside + '</button>'
      : '<div class="mc-row">' + inside + '</div>';
  }

  function logHtml(ctx) {
    var st = state(ctx.ui);
    var filtered = st.channel || st.dir === 'sent' || (ctx.scope && ctx.scope !== 'all');
    var body;
    // The page can land here by itself, from an old link or a login that may not write. Then nobody asked yet.
    if (!st.log && !st.logError && !st.logKey) pullLog(ctx);
    if (st.logError && !st.log) body = errorCard(ctx, st.logError);
    else if (!st.log) body = '<p class="quiet">Loading messages.</p>';
    else if (!st.log.length && st.dir === 'unmatched') body = '<div class="card"><p class="meta">Nothing is waiting to be matched. Every incoming message here has a person and a school.</p></div>';
    // The page opens on incoming only, so an empty list can look like nothing was ever sent. Say which list this is, with one tap to the other.
    else if (!st.log.length && st.dir === 'received') {
      body = '<div class="card"><p class="meta">' + (st.channel || (ctx.scope && ctx.scope !== 'all') ? 'No incoming messages match these filters. Sent messages are on their own list.' : 'Nothing has come in yet. This list shows incoming messages only.') + '</p>' +
        '<button type="button" class="big" data-act="mc-dir" data-val="sent">Show sent messages</button></div>';
    }
    else if (!st.log.length) body = '<div class="card"><p class="meta">' + (filtered ? 'No messages match these filters.' : 'No messages yet. Texts and emails show here as they go out and come in.') + '</p></div>';
    else {
      body = '<div class="mc-list">' + st.log.map(function (it) { return logRow(ctx, it); }).join('') + '</div>' +
        (st.logError ? '<p class="compose-warn">' + ctx.esc(st.logError) + '</p>' : '') +
        (st.more ? '<button type="button" class="big" data-act="mc-older"' + (st.moreBusy ? ' disabled' : '') + '>' + (st.moreBusy ? 'Loading…' : 'Load older messages') + '</button>' : '');
    }
    return filters(ctx, true) + body;
  }

  function listHtml(ctx) {
    var st = state(ctx.ui);
    var esc = ctx.esc;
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
    var sms = who.channel === 'sms';
    var head = '<div class="mc-head"><div><h2>' + esc(who.name || show(who.address)) + '</h2><p class="meta">' +
      esc([about(who), who.name ? show(who.address) : '', where(ctx, who.locationId)].filter(Boolean).join(' · ')) + '</p></div>' +
      (who.memberId ? '<button type="button" class="big" data-act="open" data-id="' + esc(who.memberId) + '">Open profile</button>' : '') + '</div>';
    var log = '<div class="mc-thread" tabindex="0" role="log" aria-label="Messages"><div>' + st.open.messages.map(function (msg) { return bubble(ctx, msg, who.channel); }).join('') + '</div></div>';
    if (!who.locationId) {
      return back + head + log + whoHtml(ctx, who) + '<div class="card mc-assign"><label>Which school is this for?<select id="mc-assign"><option value="">Choose a school</option>' + ctx.schools.filter(function (row) { return row.id !== 'all'; }).map(function (row) {
        return '<option value="' + esc(row.id) + '"' + (st.school === row.id ? ' selected' : '') + '>' + esc(row.name) + '</option>';
      }).join('') + '</select></label><button type="button" class="big primary" data-act="mc-assign-save"' + (st.busy ? ' disabled' : '') + '>Save school</button>' +
        '<p class="meta">We could not tell which school this is for. Only owners, and staff who have every school, can see it. After you choose, that school’s staff can read and reply.' + (st.open.messages.some(function (msg) { return /\[Sent to the .+ number\.\]$/.test(msg.body || ''); }) ? ' The end of the text says which number it was sent to. If it says Go Ninja, pick a Go Ninja school. If it says LVLUP, pick one of the others. Then our reply comes from the same number. If both are here, start with either one. The rest waits until you pick a school for it.' : '') + '</p></div>';
    }
    head += newsHtml(ctx, who);
    log += whoHtml(ctx, who);
    if (who.optedOut) {
      return back + head + log + '<p class="compose-warn">' + (sms ? 'This phone opted out of texts by replying STOP. We can text again after they reply START.' : who.bounced ? 'This email address does not work. Ask the family for a new one.' : 'This email unsubscribed, so we cannot email it.') + '</p>';
    }
    var on = who.deliveryOn && ctx.canSend(who.channel);
    return back + head + log + '<div class="family-compose"><label>Reply by ' + (sms ? 'text' : 'email') + '<textarea id="staff-draft"' + (sms ? '' : ' data-pictures="open-' + st.open.draft + '"') + ' maxlength="' + sendMax(who.channel) + '">' + esc(ctx.ui.draft || '') + '</textarea></label>' +
      ctx.tools('staff-draft') +
      '<button type="button" class="big primary" data-act="mc-send"' + (!on || st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Sending…' : (sms ? 'Send text' : 'Send email')) + '</button>' +
      '<p class="meta">' + (on ? 'Goes right away to ' + esc(show(who.address)) + ' only.' : (sms ? 'Texting' : 'Email') + ' is turned off on the live CRM. Nothing can be sent.') + '</p></div>';
  }

  /* ---- clicks ---- */

  function send(ctx) {
    var st = state(ctx.ui);
    var current = st.open;
    if (!current || !current.who || st.busy) return;
    var box = root.document.getElementById('staff-draft');
    if (box) ctx.ui.draft = box.value;
    var text = String(ctx.ui.draft || '').trim();
    if (!text) { ctx.toast('bad', 'Write a reply first.'); return; }
    if (root.CrmEmailPictures && root.CrmEmailPictures.busy()) { ctx.toast('bad', root.CrmEmailPictures.WAIT); return; }
    // The same words keep the same id, so pressing send again after a lost answer cannot send twice.
    if (current.sendKey !== text) { current.sendKey = text; current.sendId = root.CrmMessageSend.newId(); }
    st.busy = true;
    ctx.ui.holdScroll = true;
    ctx.render();
    ctx.api('/v1/messages/conversations/' + encodeURIComponent(current.id) + '/reply', { method: 'POST', body: { body: text, sendId: current.sendId } }).then(function (res) {
      st.busy = false;
      ctx.ui.holdScroll = true;
      if (!res.ok) {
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
    else if (act === 'mc-back') { st.open = null; ctx.ui.draft = ''; ctx.render(); pullList(ctx); }
    else if (act === 'mc-channel') { st.channel = el.getAttribute('data-val') || ''; reload(ctx); draw(ctx); }
    else if (act === 'mc-dir') { st.dir = el.getAttribute('data-val') || ''; reload(ctx); draw(ctx); }
    else if (act === 'mc-older') pullLog(ctx, true);
    else if (act === 'mc-retry') {
      if (st.open && ctx.ui.inboxView === 'family') { st.open.error = ''; loadOpen(ctx, st.open.id); draw(ctx); }
      else { reload(ctx); draw(ctx); }
    }
    else if (act === 'mc-news-off') setNews(ctx, false);
    else if (act === 'mc-news-on') setNews(ctx, true);
    else if (act === 'mc-news-ask' || act === 'mc-news-no') { if (st.open) st.open.newsAsk = act === 'mc-news-ask'; draw(ctx); }
    else if (act === 'mc-send') send(ctx);
    else if (act === 'mc-assign-save') assign(ctx);
    else if (act === 'mc-who-find') whoFind(ctx);
    else if (act === 'mc-who-pick') whoPick(ctx, el);
    return true;
  }

  root.CrmMessageCenter = { logHtml: logHtml, listHtml: listHtml, handle: handle, pull: pull, reload: reload, poll: poll, badge: badge };
})(typeof window !== 'undefined' ? window : globalThis);
