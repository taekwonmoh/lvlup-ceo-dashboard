/* The top of a student's page on the live desk: who this is and Check in, the next payment, what
 * needs you, brothers and sisters, and links to the parts of the page. Also the family's messages.
 *
 * Nothing here charges a card or sends a message. Payment facts come from the server only for a
 * login that may see payments, and an older server sends none, so nothing is shown then.
 *
 * ctx: { ui, esc, api, render, money, when, school, can, maySee, checkIn, face, openMember, openChat } */
(function (root) {
  var STATUS = { hold: 'On hold', cancelled: 'Canceled', inactive: 'Canceled', past_due: 'Past due', trial: 'Trial', prospect: 'Prospect' };
  var LEFT = { cancelled: true, inactive: true, prospect: true };
  var chats = { family: '', rows: null, error: '' };

  function nameOf(kid) { return ((kid.firstName || '') + ' ' + (kid.lastName || '')).trim(); }
  function familyOf(pack) { return (pack && pack.family && pack.family.members) || []; }
  function statusOf(pack, who) {
    var kid = familyOf(pack).filter(function (row) { return row.id === who.id; })[0];
    // A hold the family placed is on the profile, not on the student's own status.
    if (pack && pack.profile && pack.profile.status === 'hold') return 'hold';
    return (kid && kid.status) || who.status || '';
  }

  function headHtml(ctx, who, pack) {
    var esc = ctx.esc;
    var profile = (pack && pack.profile) || {};
    var status = statusOf(pack, who);
    var belt = profile.rank || (who.belt && who.belt !== 'Member' ? who.belt : '');
    var words = [profile.age != null ? 'Age ' + profile.age : '', belt, who.school ? ctx.school(who.school).name : ''].filter(Boolean);
    var badge = STATUS[status] ? '<span class="badge' + (status === 'hold' || status === 'past_due' ? ' warn' : '') + '">' + STATUS[status] + '</span>' : status ? '<span class="badge ok">Active</span>' : '';
    return '<div class="mt-head"><span class="avatar ' + (ctx.beltFrame ? ctx.beltFrame(who) : 'belt-gold') + '">' + ctx.face(who) + (ctx.degreeBars ? ctx.degreeBars(who) : '') + '</span><div class="mt-who"><div class="mt-name"><h1>' + esc(who.name) + '</h1>' + badge + '</div><p class="mt-about">' + esc(words.join(' · ')) + '</p></div>' +
      (who.school && !LEFT[status] ? '<div class="mt-in">' + root.CrmCheckIn.buttonHtml(esc, { id: who.id, name: who.name, school: who.school }, { cls: 'big primary' }) + '</div>' : '') + '</div>';
  }

  function shortDay(iso) { return new Date(String(iso).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }); }
  function nextHtml(ctx, pack) {
    if (!pack || pack.canSeeMoney !== true || !pack.top || !pack.top.nextPayment) return '';
    var next = pack.top.nextPayment;
    var how = next.how === 'desk' ? 'paid at the school' : next.how === 'saved' ? next.methodLabel : next.how === 'none' ? 'no card that works' : next.how === 'split' ? 'split between two parents' : '';
    return '<p class="mt-next">Next payment <strong>' + ctx.esc(shortDay(next.on) + ', ' + ctx.money(next.amountCents)) + '</strong>' + (next.feeCents ? ' with the ' + (next.bank ? 'bank' : 'card') + ' fee' : '') + (how ? ', <span' + (next.how === 'none' ? ' class="mt-bad"' : '') + '>' + ctx.esc(how) + '</span>' : '') + '</p>';
  }

  var ICON = { bad: '!', warn: '!', info: 'i' };
  /** `away`: only "Not seen for 20 days". A check-in takes that one off the page, so it is drawn under the
   * brothers and sisters, whose buttons must not move. */
  function alertsHtml(ctx, pack, away) {
    var rows = ((pack && pack.top && pack.top.alerts) || []).filter(function (row) { return (row.kind === 'not_seen') === !!away && (pack.canSeeMoney === true || !/^(declined|card_|money_)/.test(row.kind)); });
    if (!rows.length) return '';
    return '<ul class="mt-alerts" aria-label="What to know">' + rows.map(function (row) {
      return '<li class="mt-alert ' + (ICON[row.tone] ? row.tone : 'info') + '"' + (row.tone === 'bad' ? ' role="alert"' : '') + '><i aria-hidden="true">' + (ICON[row.tone] || 'i') + '</i><span><strong>' + ctx.esc(row.title) + '</strong> ' + ctx.esc(row.text) + '</span></li>';
    }).join('') + '</ul>';
  }

  /** Brothers and sisters this login may open. Somebody who left can be opened, not checked in. */
  function siblings(ctx, who, pack) {
    return familyOf(pack).filter(function (kid) { return kid.id !== who.id && kid.status !== 'prospect' && ctx.maySee(kid.locationId); });
  }
  /** Everyone in the family who can be checked in at this student's school now, this student first.
   * A brother or sister who trains at another school keeps their own button. */
  function toCheckIn(ctx, who, pack) {
    return [{ id: who.id, name: who.name, school: who.school, status: statusOf(pack, who) }].concat(siblings(ctx, who, pack).map(function (kid) {
      return { id: kid.id, name: nameOf(kid), school: kid.locationId, status: kid.status };
    })).filter(function (row) { return row.school && row.school === who.school && !LEFT[row.status] && row.status !== 'hold' && !root.CrmCheckIn.isIn(row.id); });
  }
  /** Each child has a row, and every button and time is as wide as the next, so nothing moves in a check-in. */
  function familyHtml(ctx, who, pack) {
    var kids = siblings(ctx, who, pack);
    if (!kids.length) return '';
    var esc = ctx.esc;
    var waiting = toCheckIn(ctx, who, pack);
    return '<div class="mt-family" role="group" aria-label="Brothers and sisters"><div class="mt-family-head"><strong>Brothers and sisters</strong>' +
      (waiting.length > 1 ? '<button type="button" class="chip mt-all" data-act="mt-all">Check in all ' + waiting.length + '</button>' : '') + '</div><div class="mt-kids">' + kids.map(function (kid) {
      var name = nameOf(kid);
      var note = [STATUS[kid.status] || '', kid.locationId !== who.school ? ctx.school(kid.locationId).name : ''].filter(Boolean).join(' · ');
      return '<div class="mt-kid"><button type="button" class="mt-kid-name" data-act="mt-open" data-id="' + esc(kid.id) + '" data-name="' + esc(name) + '" data-school="' + esc(kid.locationId) + '"><strong>' + esc(kid.firstName || name) + '</strong>' + (note ? '<span class="meta">' + esc(note) + '</span>' : '') + '</button>' +
        (LEFT[kid.status] || kid.status === 'hold' ? '' : root.CrmCheckIn.buttonHtml(esc, { id: kid.id, name: name, school: kid.locationId }, { cls: 'chip' })) + '</div>';
    }).join('') + '</div></div>';
  }

  var PARTS = [['attendance', 'Attendance'], ['belt', 'Belt'], ['payments', 'Payments'], ['family', 'Family'], ['messages', 'Messages'], ['notes', 'Notes']];
  function linksHtml(pack) {
    return '<nav class="mt-links" aria-label="Parts of this page">' + PARTS.filter(function (row) { return row[0] !== 'payments' || !pack || pack.canSeeMoney !== false; }).map(function (row) {
      return '<button type="button" data-act="mt-go" data-part="' + row[0] + '">' + row[1] + '</button>';
    }).join('') + '</nav>';
  }

  /** who: { id, name, school, status, belt } and whatever ctx.face needs. pack is GET /v1/desk/members/:id, or null while it loads. */
  function html(ctx, who, pack) {
    return '<header class="member-top">' + headHtml(ctx, who, pack) + nextHtml(ctx, pack) + alertsHtml(ctx, pack) + familyHtml(ctx, who, pack) + alertsHtml(ctx, pack, true) + linksHtml(pack) + '</header>';
  }

  /* ---- the family's messages ---- */

  function digits(value) { return String(value || '').replace(/\D/g, '').slice(-10); }
  function same(a, b) { return String(a).indexOf('@') > 0 ? String(a).toLowerCase() === String(b).toLowerCase() : digits(a).length === 10 && digits(a) === digits(b); }
  /** Only the Messages part is drawn again, because the desk may be typing somewhere else on the page. */
  function drawChats(ctx, who, pack) {
    var part = root.document.getElementById('mt-messages');
    if (!part || part.getAttribute('data-family') !== pack.familyId) return;
    var panel = part.closest('.panel, .ipad-split-detail');
    // What is being typed, or what is read under this part, stays where it is on the screen.
    var typing = root.document.activeElement;
    var held = panel && typing && panel.contains(typing) && typing !== panel ? typing : part.nextElementSibling;
    var was = held && panel ? held.getBoundingClientRect().top : 0;
    var hold = !!held && !!panel && (held === typing || was < panel.getBoundingClientRect().top + 60);
    if (panel) panel.style.overflowAnchor = 'none';
    part.innerHTML = chatsHtml(ctx, who, pack);
    if (hold && root.document.contains(held)) panel.scrollTop += held.getBoundingClientRect().top - was;
  }
  function loadChats(ctx, pack, who) {
    if (!pack || !pack.familyId || !ctx.can('messaging') || !ctx.openChat) return;
    var family = pack.familyId;
    if (chats.family !== family) chats = { family: family, rows: null, error: '' };
    ctx.api('/v1/messages/conversations').then(function (res) {
      if (chats.family !== family) return;
      var ok = res.ok && res.body && Array.isArray(res.body.conversations);
      chats.error = ok ? '' : 'Messages did not load.';
      if (ok) chats.rows = res.body.conversations;
      drawChats(ctx, who, pack);
    });
  }
  function messagesHtml(ctx, who, pack) {
    return '<section id="mt-messages" data-family="' + ctx.esc((pack && pack.familyId) || '') + '">' + chatsHtml(ctx, who, pack) + '</section>';
  }
  function chatsHtml(ctx, who, pack) {
    var esc = ctx.esc;
    var head = '<h2 id="part-messages">Messages</h2>';
    if (!ctx.can('messaging') || !ctx.openChat) return head + '<p class="quiet">Your login does not open messages.</p>';
    var reach = [];
    ((pack && pack.family && pack.family.guardians) || []).concat((pack && pack.contacts) || []).forEach(function (row) { reach = reach.concat(row.phones || [], row.emails || [], [row.phone, row.email]); });
    var kids = familyOf(pack).map(function (kid) { return kid.id; });
    var ready = pack && chats.family === pack.familyId;
    var mine = ((ready && chats.rows) || []).filter(function (row) {
      return kids.indexOf(row.memberId) >= 0 || reach.some(function (value) { return value && same(value, row.address); });
    }).slice(0, 5);
    var body = mine.map(function (row) {
      return '<button type="button" class="rowbtn mt-chat" data-act="mt-chat" data-id="' + esc(row.id) + '"><span><strong>' + esc((row.name || root.CrmMemberInfo.address(row.address)) + ' · ' + (row.channel === 'sms' ? 'Text' : 'Email')) + '</strong><span class="meta">' + esc((row.lastFrom === 'us' ? 'You: ' : '') + row.preview) + '</span></span>' +
        '<span class="meta mt-when">' + esc(ctx.when(row.at)) + (row.unread ? ' <span class="badge">' + row.unread + ' new</span>' : '') + '</span></button>';
    }).join('');
    return head + (body || '<p class="quiet">' + (ready && chats.error ? esc(chats.error) : ready && chats.rows ? 'This family has not written lately.' : 'Loading messages.') + '</p>') +
      '<div class="mt-write"><button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="text">Text</button><button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="email">Email</button></div>';
  }

  /** who is the open student, pack the same as html() got. Returns true when it handled the tap. */
  function handle(act, el, ctx, who, pack) {
    if (String(act || '').indexOf('mt-') !== 0) return false;
    if (act === 'mt-open') ctx.openMember(el.getAttribute('data-id'), el);
    else if (act === 'mt-all') root.CrmCheckIn.startAll(ctx.checkIn, toCheckIn(ctx, who, pack));
    else if (act === 'mt-chat') ctx.openChat(el);
    else if (act === 'mt-go') {
      var part = root.document.getElementById('part-' + el.getAttribute('data-part'));
      if (part && part.scrollIntoView) part.scrollIntoView({ block: 'start', behavior: root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
    return true;
  }

  root.CrmMemberTop = { html: html, handle: handle, messagesHtml: messagesHtml, load: loadChats };
})(typeof window !== 'undefined' ? window : globalThis);
