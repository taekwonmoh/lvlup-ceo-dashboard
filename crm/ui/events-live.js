/**
 * Events when the desk is live: save, delete, draft or published, and who ranked up.
 * Nothing is kept on this device. A message says saved only after the server stored it.
 */
(function (root) {
  'use strict';

  var busy = false;
  // Saved results per event. data is null while loading.
  var results = {};

  function said(res, fallback) { return res.offline ? 'You are offline. Nothing was saved.' : (res.body && res.body.error && res.body.error.message) || fallback; }

  function send(ctx, path, options, fallback, done) {
    if (busy) return;
    busy = true;
    document.querySelectorAll('[data-act="event-save"], [data-act="event-delete"], [data-act="event-publish"], [data-act="event-free"], [data-act="event-results-save"]').forEach(function (el) { el.disabled = true; });
    ctx.api(path, options).then(function (res) {
      busy = false;
      if (res.ok && res.body && res.body.persisted === true) { done(res.body); return; }
      // The form stays as typed, so nothing has to be entered again.
      document.querySelectorAll('[data-act^="event-"][disabled]').forEach(function (el) { el.disabled = false; });
      ctx.toast('bad', said(res, fallback));
    });
  }

  function save(row, id, ctx) {
    send(ctx, '/v1/events/admin' + (id ? '/' + encodeURIComponent(id) : ''), { method: id ? 'PATCH' : 'POST', body: row }, 'The event was not saved. Try again.', function (body) {
      ctx.closeEditor();
      ctx.toast('ok', body.event && body.event.published ? 'Event saved. Families can see the change now.' : 'Event saved as a draft. Families cannot see it until you publish it.');
      ctx.reload();
    });
  }

  function remove(id, ctx) {
    if (!root.confirm('Delete this event? This cannot be undone.')) return;
    send(ctx, '/v1/events/admin/' + encodeURIComponent(id), { method: 'DELETE' }, 'The event was not deleted. Try again.', function () {
      ctx.closeEditor();
      ctx.toast('ok', 'Event deleted.');
      ctx.reload();
    });
  }

  function publish(id, on, ctx) {
    send(ctx, '/v1/events/admin/' + encodeURIComponent(id), { method: 'PATCH', body: { published: on } }, 'That was not saved. Try again.', function () {
      var row = ctx.event(id);
      ctx.toast('ok', !on ? 'Changed to a draft. Families no longer see it.'
        : row && row.hiddenFromStudents ? 'Published, but “Hide from students” is still on, so families do not see it.' : 'Published. Families can see it now.');
      ctx.reload();
    });
  }

  function dollars(cents) { return '$' + (Number(cents) / 100).toFixed(2); }

  /** Who cannot sign up because nobody set a price, as the server says it. */
  function noPrice(row) {
    var who = row.noPrice || [];
    return row.membersOnly || row.audience === 'members' ? who.filter(function (one) { return one === 'member'; }) : who;
  }

  /** The words about a blank price. '' when there is nothing to say. */
  function priceWords(row) {
    var who = noPrice(row);
    var members = row.membersOnly || row.audience === 'members';
    if (who.length === 2 || (who.length && members)) return 'No price set. Families cannot sign up yet.';
    if (who[0] === 'guest') return 'No guest price set. Guests cannot sign up yet.';
    if (who[0] === 'member') return 'No member price set. Members cannot sign up yet.';
    var tiers = row.tiers || [];
    var pays = row.pays || {};
    if (!tiers.length && row.nonMemberPriceCents == null && pays.guest > 0 && !members) return 'No guest price set. Guests pay ' + dollars(pays.guest) + '.';
    if (!tiers.length && row.memberPriceCents == null && pays.member > 0) return 'No member price set. Members pay ' + dollars(pays.member) + '.';
    return '';
  }

  function priceNote(row, esc, mayEdit) {
    var words = priceWords(row);
    if (!words) return '';
    var shut = noPrice(row).length > 0;
    return '<div class="price-note"><p class="' + (shut ? 'roster-error' : 'meta') + '">' + esc(words) + '</p>' +
      (shut && mayEdit ? '<button type="button" class="big" data-act="event-free" data-id="' + esc(row.id) + '">Make it free</button>' : '') + '</div>';
  }

  /** The same words while the price boxes are being typed in. The server uses the same rule, in event-open.ts. */
  function typedPriceNote(form, esc) {
    var member = form.memberPriceCents;
    var guest = form.nonMemberPriceCents;
    var pays = { member: member != null ? member : guest > 0 ? guest : null, guest: guest != null ? guest : member > 0 ? member : null };
    var row = {
      memberPriceCents: member, nonMemberPriceCents: guest, tiers: form.tiers, audience: form.membersOnly ? 'members' : 'public', pays: pays,
      noPrice: [].concat(pays.member == null && !form.tiers.length ? ['member'] : [], pays.guest == null && !form.tiers.some(function (tier) { return !tier.memberOnly; }) ? ['guest'] : []),
    };
    var words = priceWords(row);
    if (!words) return '';
    return '<p class="' + (noPrice(row).length ? 'roster-error' : 'meta') + '">' + esc(words) + '</p>' +
      (noPrice(row).length ? '<button type="button" class="big" data-act="event-price-free">Make it free</button>' : '');
  }

  /** The price line of an event that has no price options. '' leaves it to the page. */
  function rosterPrice(row) {
    if (!row.pays) return '';
    var cents = row.membersOnly || row.audience === 'members' ? row.pays.member : row.pays.guest;
    return cents == null ? 'No price set' : cents === 0 ? 'Free' : dollars(cents);
  }

  function makeFree(id, ctx) {
    var row = ctx.event(id);
    if (!root.confirm('Make ' + ((row && row.title) || 'this event') + ' free? Families can then sign up and pay nothing.')) return;
    send(ctx, '/v1/events/admin/' + encodeURIComponent(id), { method: 'PATCH', body: { free: true } }, 'That was not saved. Try again.', function () {
      ctx.toast('ok', 'This event is free now.');
      ctx.reload();
    });
  }

  /**
   * The link staff share, as the server gave it. Nothing here makes one up: a made-up link does not open.
   * note is what to say with it, or instead of it. Practice rows have their own sample link.
   */
  function link(row) {
    // Its prices are its own, so the price boxes of the event say nothing about who can sign up.
    if (row.tournamentOn && row.publicUrl && !(row.membersOnly || row.audience === 'members')) {
      return {
        url: row.publicUrl,
        note: row.tournamentAta ? 'Out of our region. Families register on the ATA site.' : row.tournamentOpen === false ? 'Tournament sign-up is off. Families are told to call the school.'
          : row.tournamentVisitors === false ? 'LVLUP students only. They sign in to the member app.' : '',
      };
    }
    if (row.bookOnGoNinja) return { url: '', note: 'Families book this one on goninja.net.' };
    if (!row.publicUrl) return { url: '', note: row.published ? 'No link yet. Open this event and save it to get one.' : 'No link yet. Publish this event to get one.' };
    var guests = (row.tiers || []).filter(function (tier) { return !tier.memberOnly; }).map(function (tier) { return Number(tier.amountCents) || 0; });
    var shut = noPrice(row).indexOf('guest') >= 0;
    var cents = row.pays ? row.pays.guest : row.nonMemberPriceCents;
    var free = guests.length ? guests.every(function (one) { return !one; }) : cents != null && !Number(cents);
    return {
      url: row.publicUrl,
      note: row.membersOnly || row.audience === 'members' ? 'Members only. Guests are told to sign in to the member app.' : shut ? 'Nobody can sign up with this link until a price is set.' : free ? 'Free online: anyone with this link can sign up.' : '',
    };
  }
  function linkNote(row, esc) { var note = link(row).note; return note ? '<p class="meta link-note">' + esc(note) + '</p>' : ''; }
  function copyButton(row, esc, main) {
    var share = link(row);
    return share.url ? '<button type="button" class="big' + (main ? ' primary' : '') + '" data-act="copy-event-link" data-url="' + esc(share.url) + '" data-note="' + esc(share.note) + '">Copy link</button>' : '';
  }

  function membersBox(on) {
    return '<label class="checkline"><input id="event-members" type="checkbox"' + (on ? ' checked' : '') + '>Members only</label>' +
      '<p class="meta">Guests cannot sign up on the link. Families sign up in the member app. Belt tests always work this way.</p>';
  }

  function badge(row) { return row.published ? '<span class="badge portal">Published</span>' : '<span class="badge">Draft</span>'; }

  function publishButton(row, today, esc) {
    if (!row.published && String(row.endDate || row.date) < today) return '';
    return '<button type="button" class="big" data-act="event-publish" data-id="' + esc(row.id) + '" data-on="' + (row.published ? '' : '1') + '">' + (row.published ? 'Change to draft' : 'Publish') + '</button>';
  }

  function toggles(rankOn, tourneyOn) {
    return '<label class="checkline"><input id="event-rank-advancement" type="checkbox"' + (rankOn ? ' checked' : '') + '>Belt test: students who come move up one belt</label>' +
      '<label class="checkline"><input id="event-tournament" type="checkbox"' + (tourneyOn ? ' checked' : '') + '>Tournament: black belts who come get credit</label>' +
      '<p class="meta">On the day of the event, open Manage &amp; roster and check who came. Nobody moves up until you save that list.</p>';
  }

  function loadResults(id, ctx) {
    results[id] = { data: null, failed: false, skipped: [], already: [] };
    ctx.api('/v1/rank-events/results?eventId=' + encodeURIComponent(id)).then(function (res) {
      if (res.ok && res.body && res.body.results) results[id].data = res.body.results; else results[id].failed = true;
      ctx.render();
    });
  }

  function blackBeltChoices(label) {
    var api = root.CrmRankEvents;
    var ids = ['songahm.red_black'];
    for (var i = 1; i <= 9; i += 1) ids.push('songahm.bb' + i);
    var id = ids.filter(function (one) { return api.rankName(one) === label; })[0];
    return id ? api.tourChoices(id) : null;
  }

  function resultsHtml(row, attendees, ctx) {
    if (!row.rankAdvancement && !row.tournament) return '';
    var esc = ctx.esc;
    var head = '<h3>Who came</h3>';
    if (row.date > ctx.today) return head + '<p class="quiet">Check people off here on ' + esc(ctx.day(row.date)) + '.</p>';
    if (!results[row.id]) loadResults(row.id, ctx);
    var pack = results[row.id];
    if (pack.failed) return head + '<p class="roster-error" role="alert">The saved results could not be loaded.</p><button type="button" class="big" data-act="event-results-retry" data-id="' + esc(row.id) + '">Try again</button>';
    if (!pack.data) return head + '<p class="quiet">Loading…</p>';
    var students = attendees.filter(function (a) { return a.kind === 'member' && a.memberId && a.status !== 'cancelled'; });
    var left = 0;
    var list = students.map(function (a) {
      var mine = pack.data.filter(function (item) { return item.memberId === a.memberId; });
      var moved = mine.filter(function (item) { return item.kind === 'rank_advancement'; })[0];
      var credit = mine.filter(function (item) { return item.kind === 'tournament'; })[0];
      var why = pack.skipped.filter(function (item) { return item.memberId === a.memberId; })[0];
      var notes = [];
      if (moved) notes.push('Moved up: ' + (moved.from || 'no belt') + ' to ' + moved.to);
      if (pack.already.some(function (item) { return item.memberId === a.memberId; })) notes.push('Already moved up on this day, so the belt did not change again');
      if (credit) notes.push(credit.counted ? 'Tournament credit saved' : 'Tournament saved, does not count toward rank');
      if (why) notes.push('Not moved up. ' + why.reason);
      var choices = row.tournament && !credit ? blackBeltChoices(a.rankLabel) : null;
      var open = (row.rankAdvancement && !moved) || !!choices;
      if (open) left += 1;
      var pick = choices ? '<div class="event-grid"><label>Division<select data-result-division="' + esc(a.memberId) + '"><option value="">Not set</option><option value="champion">Champion</option><option value="recreational">Recreational</option></select></label>' +
        '<label>Requirement<select data-result-req="' + esc(a.memberId) + '"><option value="">Not matched yet</option>' + choices.map(function (one) { return '<option value="' + esc(one.key) + '">' + esc(one.label) + '</option>'; }).join('') + '</select></label></div>' : '';
      return '<li class="roster-item"><label class="checkline"><input type="checkbox" data-came="' + esc(a.memberId) + '"' + (open ? '' : ' checked disabled') + '><span><strong>' + esc(a.name) + '</strong> <span class="meta">' +
        esc([a.rankLabel].concat(notes).filter(Boolean).join(' · ')) + '</span></span></label>' + pick + '</li>';
    }).join('');
    if (!students.length) return head + '<p class="quiet">Nobody is signed up yet. Add people to the roster first.</p>';
    return head + '<ul class="roster-list">' + list + '</ul>' +
      (left ? '<button type="button" class="big primary" data-act="event-results-save" data-id="' + esc(row.id) + '">' + (row.rankAdvancement ? 'Save and move up' : 'Save tournament credit') + '</button>' : '');
  }

  function saveResults(id, ctx) {
    var attended = Array.prototype.slice.call(document.querySelectorAll('[data-came]')).filter(function (box) { return box.checked && !box.disabled; }).map(function (box) {
      var memberId = box.getAttribute('data-came');
      function value(name) { var el = document.querySelector('[' + name + '="' + memberId + '"]'); return el ? el.value : ''; }
      return { memberId: memberId, division: value('data-result-division'), requirement: value('data-result-req') };
    });
    if (!attended.length) { ctx.toast('bad', 'Check who came first.'); return; }
    send(ctx, '/v1/rank-events/results', { method: 'POST', body: { eventId: id, attended: attended } }, 'That was not saved. Nobody moved up. Try again.', function (body) {
      results[id] = { data: body.results, failed: false, skipped: body.skipped || [], already: body.already || [] };
      var held = (body.skipped || []).length;
      var same = (body.already || []).length;
      ctx.toast(held ? 'bad' : 'ok', held ? 'Saved. ' + held + (held === 1 ? ' student' : ' students') + ' did not move up. The reason is next to the name.' : 'Saved.' + (same ? ' ' + same + (same === 1 ? ' student' : ' students') + ' already moved up on this day.' : ''));
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    var id = el.getAttribute('data-id');
    if (act === 'event-free') makeFree(id, ctx);
    else if (act === 'event-publish') publish(id, el.getAttribute('data-on') === '1', ctx);
    else if (act === 'event-results-save') saveResults(id, ctx);
    else if (act === 'event-results-retry') { loadResults(id, ctx); ctx.render(); }
    else return false;
    return true;
  }

  root.CrmEventsLive = { priceNote: priceNote, typedPriceNote: typedPriceNote, rosterPrice: rosterPrice, save: save, remove: remove, badge: badge, link: link, linkNote: linkNote, copyButton: copyButton, membersBox: membersBox, publishButton: publishButton, toggles: toggles, resultsHtml: resultsHtml, handle: handle };
})(window);
