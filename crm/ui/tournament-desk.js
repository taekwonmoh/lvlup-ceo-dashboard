/**
 * Tournaments on the staff page: the events and prices of one event, sign-up, changes, and the roster for rings.
 *
 * The server works out every price. This page only shows the answer, so it never adds anything up itself.
 * Nothing here takes or gives back money. The difference of a change is shown, and a person takes care of it.
 */
(function (root) {
  'use strict';

  var at = fresh('');
  var seq = 0;
  function fresh(event) {
    return { event: event, view: '', setup: null, draft: null, typed: {}, dirty: false, partner: '', active: false, roster: null, seen: '', error: '', busy: false, filter: {}, q: '', person: null, open: {}, top: false, list: null, one: null, notice: null, day: null };
  }
  function money(cents) { return '$' + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100)); }
  function said(res, fallback) { return res.offline ? 'You are offline. Nothing was saved.' : (res.body && res.body.error && res.body.error.message) || fallback; }
  function base() { return '/v1/events/' + encodeURIComponent(at.event) + '/tournament'; }
  function copy(value) { return JSON.parse(JSON.stringify(value)); }
  function named(list, key) { var hit = list.filter(function (one) { return one.key === key; })[0]; return hit ? hit.name : key; }

  function ninja(row) { return String((row && row.locationId) || '').indexOf('goninja') === 0 || !!row && row.brand === 'goninja'; }
  /** Only an LVLUP event that is a tournament, or is called one. One that was moved to Go Ninja has to be turned off. */
  function mine(row) {
    if (!row) return false;
    if (ninja(row)) return row.tournamentOn === true;
    return row.tournamentOn === true || row.eventType === 'tournament' || row.type === 'Tournament';
  }

  function ask(path, options, done) {
    var event = at.event;
    at.ctx.api(path, options).then(function (res) {
      if (at.event !== event) return;
      done(res);
      at.ctx.render();
      goTop();
    });
  }
  /** After a long form is opened or closed, start reading at its first line and not wherever the page ends up. */
  function goTop() {
    if (!at.top) return;
    at.top = false;
    var part = root.document.querySelector('.tn');
    if (part && part.scrollIntoView) part.scrollIntoView({ block: 'start' });
  }
  function loadSetup() {
    at.setup = { loading: true };
    ask(base(), undefined, function (res) {
      if (!res.ok || !res.body || !res.body.presets) { at.setup = { failed: said(res, 'The tournament settings did not load.') }; return; }
      took(res.body);
    });
  }
  function took(body) {
    at.setup = body;
    at.dirty = false; at.typed = {};
    at.draft = body.saved ? copy(body.saved.rules) : null;
    at.partner = (body.saved && body.saved.partnerEventId) || '';
    at.active = !!(body.saved && body.saved.active);
  }
  function loadRoster() {
    at.roster = at.roster && at.roster.people ? at.roster : { loading: true };
    ask(base() + '/roster', undefined, function (res) {
      if (res.ok && res.body && res.body.people) at.roster = res.body;
      else if (!at.roster.people) at.roster = { failed: said(res, 'The roster did not load.') };
    });
  }
  function reload() { loadRoster(); at.ctx.reloadRoster(at.event); }

  function retry(message, what) {
    return '<p class="roster-error" role="alert">' + at.ctx.esc(message) + '</p><button type="button" class="big" data-act="tn-retry" data-what="' + what + '">Try again</button>';
  }

  // -------------------------------------------------------------------------
  // The part on the event sheet.
  // -------------------------------------------------------------------------

  /** `ready`: the ordinary roster has loaded. `mark` changes when somebody was added, moved, or canceled there. */
  function html(row, ctx) {
    if (!mine(row)) return '';
    if (at.event !== row.id) at = fresh(row.id);
    at.ctx = ctx; at.row = row;
    if (!at.setup) loadSetup();
    // While tournaments are not in use, the sheet stays as it was for somebody who cannot set them up.
    if (!row.tournamentOn && (at.setup.loading || at.setup.failed) && ctx.mayEdit === false) return '';
    if (at.setup.loading) return '<section class="tn"><h3>Tournament</h3><p class="quiet" role="status">Loading…</p></section>';
    if (at.setup.failed) return '<section class="tn"><h3>Tournament</h3>' + retry(at.setup.failed, 'setup') + '</section>';
    var saved = at.setup.saved;
    if (ninja(row)) {
      return '<section class="tn"><h3>Tournament</h3><div class="note" role="note"><strong>This event is at a Go Ninja school now.</strong> Tournaments are only for LVLUP, so nobody can sign up online. Move the event back, or turn off its tournament prices to make it an ordinary event.' +
        (!at.setup.can.edit ? ' A school lead or an admin does that.' : '<button type="button" class="big" data-act="tn-off">Turn off the tournament prices</button>') + '</div></section>';
    }
    if (!saved && !at.setup.on && !at.setup.can.edit) return '';
    if (saved && ctx.mark != null && at.seen !== ctx.mark) { at.seen = ctx.mark; loadRoster(); }
    if (at.view === 'rules') return '<section class="tn">' + rulesHtml() + '</section>';
    return '<section class="tn"><h3>Tournament</h3>' + switchHtml() + statusHtml(saved) +
      (at.view === 'person' ? personHtml() : at.view === 'paid-list' ? listHtml() : at.view === 'paid-one' ? oneHtml() : at.view === 'notice' ? noticeHtml() : saved ? rosterHtml() : '') + '</section>';
  }

  function switchHtml() {
    var setup = at.setup;
    if (setup.on) return '';
    return '<div class="note" role="note"><strong>Tournament sign-up is off.</strong> ' + (setup.can.edit ? 'You can set up the events and prices now.' : 'A school lead or an admin sets up the events and prices.') + ' Families see nothing new until an owner turns it on.' +
      (setup.can.turnOn ? '<button type="button" class="big" data-act="tn-switch" data-on="1">Turn on tournament sign-up</button>' : '') + '</div>';
  }

  /** An ordinary price, or free: families sign up with that until the tournament has prices of its own. */
  function ownPrice(row) { var who = row.noPrice || []; return who.length < 2 && !(who.length && (row.membersOnly || row.audience === 'members')); }

  function statusHtml(saved) {
    var esc = at.ctx.esc;
    var open = saved && saved.active;
    var words = !saved ? 'No events or prices yet. ' + (at.setup.can.edit ? 'Pick a ready-made set to start.' : 'A school lead or an admin sets them up.') + (ownPrice(at.row) ? ' Until then, families sign up at the price of the event.' : ' Until then, nobody can sign up for this tournament.')
      : !open ? 'The prices are saved, but this tournament does not use them yet.'
        : !at.setup.on ? 'Set up. Families are told to call the school while tournament sign-up is off.'
          : !at.row.published ? 'Set up. The event is still a draft, so families do not see it yet.'
            : saved.rules.paidTo === 'ata' ? 'Out of our region. Families are told to register on the ATA site. Nobody can sign up here.'
            : saved.rules.paidTo === 'host' ? 'Families pick their events here and pay the host.'
              : at.ctx.payOnline ? 'Families pick their events and pay online with these prices.' : 'Families are told to call the school, because this school does not take payment online for events. The switch is in Settings.';
    return '<div class="tn-status"><p class="' + (open ? '' : 'quiet') + '">' + esc(words) + '</p>' +
      (at.setup.can.edit || saved ? '<button type="button" class="big' + (saved ? '' : ' primary') + '" data-act="tn-rules">Tournament events and prices</button>' : '') + '</div>';
  }

  /** Under the kind of event, while an event is written. `edits`: this login may set the prices. */
  function editorNote(type, id, row, edits) {
    if (type !== 'Tournament' || ninja(row)) return '';
    return '<p class="meta" id="tn-editor-note">' + (row && row.tournamentOn ? 'The prices come from Tournament events and prices, under Manage &amp; roster. The prices below are not used.'
      : edits === false ? 'Save the event first. Then ask a school lead or an admin to set up the events and prices.'
        : 'Save the event first. Then open Manage &amp; roster and press Tournament events and prices.' + (id ? ' Everybody who is signed up stays signed up.' : '')) +
      ' For an Invitational, pick All LVLUP schools under Visibility. This location only means only that school can sign up.</p>';
  }

  // -------------------------------------------------------------------------
  // The rules of one tournament.
  // -------------------------------------------------------------------------

  function box(path, on, label, more) {
    return '<label class="checkline"><input type="checkbox" data-tn="' + path + '"' + (more || '') + (on ? ' checked' : '') + (at.setup.can.edit ? '' : ' disabled') + '>' + at.ctx.esc(label) + '</label>';
  }
  function put(path, value, label, more) {
    return '<label>' + at.ctx.esc(label) + '<input data-tn="' + path + '" value="' + at.ctx.esc(value == null ? '' : value) + '"' + (more || ' maxlength="60"') + (at.setup.can.edit ? '' : ' disabled') + '></label>';
  }
  function price(path, cents, label) {
    var typed = at.typed[path];
    return put(path, typed != null ? typed : cents == null ? '' : (cents / 100).toFixed(2), label, ' data-money inputmode="decimal" maxlength="9"');
  }
  function pick(path, value, list, label) {
    return '<label>' + at.ctx.esc(label) + '<select data-tn="' + path + '"' + (at.setup.can.edit ? '' : ' disabled') + '>' + list.map(function (one) {
      return '<option value="' + at.ctx.esc(one[0]) + '"' + (one[0] === (value || '') ? ' selected' : '') + '>' + at.ctx.esc(one[1]) + '</option>';
    }).join('') + '</select></label>';
  }
  function pairs(words) { return Object.keys(words).map(function (key) { return [key, words[key]]; }); }
  function block(title, body, hint) {
    return '<div class="ev-form-group"><h4 class="ev-form-head">' + at.ctx.esc(title) + '</h4>' + (hint ? '<p class="meta">' + at.ctx.esc(hint) + '</p>' : '') + body + '</div>';
  }

  /** One part of the form. Closed, it says what is in it, so the whole form fits on about one page. */
  function fold(key, title, now, body, hint) {
    var open = at.open[key] === true;
    return '<div class="ev-form-group tn-part"><button type="button" class="tn-fold" data-act="tn-fold" data-key="' + key + '" aria-expanded="' + open + '"><span><strong>' + at.ctx.esc(title) + '</strong><span class="meta">' + at.ctx.esc(now) + '</span></span><span class="tn-turn" aria-hidden="true">' + (open ? '−' : '+') + '</span></button>' +
      (open ? (hint ? '<p class="meta">' + at.ctx.esc(hint) + '</p>' : '') + body : '') + '</div>';
  }
  function cash(cents) { return typeof cents === 'number' ? money(cents) : 'no price'; }
  var USE = 'Use these events and prices for this tournament';

  /** Why a tournament can be missing from the list for the second date. */
  function partnerPick(draft) {
    var all = at.setup.partners;
    var fits = all.filter(function (one) { return one.id === at.partner || !one.preset || !draft.preset || one.preset === draft.preset; });
    var out = all.filter(function (one) { return fits.indexOf(one) < 0; }).map(function (one) { return one.name; });
    return pick('partner', at.partner, [['', fits.length ? 'Not picked yet, so families do not see the package' : 'There is no other tournament to pick yet']].concat(fits.map(function (one) {
      var more = [one.published ? '' : 'draft', one.isSet === false ? 'no prices yet' : ''].filter(Boolean).join(', ');
      return [one.id, one.name + (one.startsOn ? ', ' + at.ctx.day(one.startsOn) : '') + (more ? ' (' + more + ')' : '')];
    })), 'The other tournament') + '<p class="meta">Is it missing? Set up the other tournament first, with a date still to come and the same ready-made set.' + (out.length ? ' Not in the list, because the set is another one: ' + at.ctx.esc(out.join(', ')) + '.' : '') + ' Families see the package only when both are published.</p>';
  }

  function rulesHtml() {
    var esc = at.ctx.esc, setup = at.setup, edit = setup.can.edit, draft = at.draft;
    var start = !edit ? '' : block('Start from', '<div class="tn-chips">' + setup.presets.map(function (one) {
      return '<button type="button" class="chip' + (draft && draft.preset === one.key ? ' on' : '') + '" data-act="tn-preset" data-key="' + esc(one.key) + '">' + esc(one.name) + '</button>';
    }).join('') + '</div>' + (setup.copyFrom.length ? '<label>Or copy another tournament<select data-tn="copy"><option value="">Pick one…</option>' + setup.copyFrom.map(function (one) {
      return '<option value="' + esc(one.id) + '">' + esc(one.name + (one.startsOn ? ', ' + at.ctx.day(one.startsOn) : '')) + '</option>';
    }).join('') + '</select></label>' : ''), 'Then change anything you need. It only changes this tournament.');
    var head = '<button type="button" class="textbtn" data-act="tn-back">‹ Back to the roster</button><h3>Tournament events and prices</h3>' + switchHtml();
    if (!draft) return head + (start || '<p class="quiet">Not set up yet.</p>');

    var words = setup.words;
    var many = function (keys, all) { return keys.length === Object.keys(all).length ? 'everybody' : keys.map(function (key) { return all[key].replace(/^(Other|Visiting)/, function (word) { return word.toLowerCase(); }); }).join(', '); };
    var oneSchool = setup.event.locationId && !at.row.allSchools && (draft.preset === 'invitational' || draft.package) ?
      '<div class="note" role="note"><strong>Only ' + esc(at.ctx.school(setup.event.locationId).name) + ' families can sign up.</strong> For every LVLUP school, press Edit on the event and pick All LVLUP schools under Visibility.</div>' : '';

    var events = fold('events', 'Names of the events', draft.events.map(function (event) { return event.name || 'No name yet'; }).join(', '), '<div class="tn-events">' + draft.events.map(function (event, i) {
      return '<div class="tn-event">' + put('events.' + i + '.name', event.name, 'Event ' + (i + 1), ' maxlength="40"') +
        (edit && draft.events.length > 1 ? '<button type="button" class="textbtn" data-act="tn-event-remove" data-i="' + i + '" aria-label="Take out ' + esc(event.name) + '">Take out</button>' : '') + '</div>';
    }).join('') + '</div>' + (edit ? '<button type="button" class="textbtn" data-act="tn-event-add">+ Add an event</button>' : ''));

    var groups = draft.groups.map(function (group, i) {
      var path = 'groups.' + i + '.';
      var inside = draft.events.filter(function (event) { return group.included.indexOf(event.key) >= 0; }).map(function (event) { return event.name; });
      var add = group.addOn, one = group.oneEvent;
      return fold('group.' + group.key, group.name || 'Group ' + (i + 1), cash(group.oneCents) + (draft.package && group.packageCents != null ? ', package ' + cash(group.packageCents) : '') + (one ? '. ' + cash(one.oneCents) + ' for one event only' : '') + (add ? '. ' + cash(add.oneCents) + ' for one or all of ' + add.events.length + ' events' : '') + '. For ' + many(group.who, words.who) + '. ' + (inside.join(', ') || 'No events in the price') + (group.extras.length ? ', and ' + group.extras.length + ' that cost extra' : '') + '.', put(path + 'name', group.name, 'Name of the group') +
        '<div class="event-grid">' + price(path + 'oneCents', group.oneCents, 'Price') + (draft.package ? price(path + 'packageCents', group.packageCents, 'Price of the package') : '') + '</div>' +
        '<fieldset class="tn-set"><legend>Who it is for</legend>' + Object.keys(words.who).map(function (who) { return box(path + 'who', group.who.indexOf(who) >= 0, words.who[who], ' data-in="' + who + '"'); }).join('') + '</fieldset>' +
        '<fieldset class="tn-set"><legend>Levels</legend>' + Object.keys(words.levels).map(function (level) { return box(path + 'levels', group.levels.indexOf(level) >= 0, words.levels[level], ' data-in="' + level + '"'); }).join('') + '</fieldset>' +
        '<div class="tn-allow">' + draft.events.map(function (event) {
          var now = group.included.indexOf(event.key) >= 0 ? 'in' : add && add.events.indexOf(event.key) >= 0 ? 'add' : group.extras.indexOf(event.key) >= 0 ? 'extra' : '';
          return pick(path + 'allow.' + event.key, now, [['in', 'In the price'], ['extra', 'Extra price'], ['add', 'In the add-on'], ['', 'Not allowed']], event.name || 'Event');
        }).join('') + '</div>' +
        (add ? '<div class="tn-who"><strong>Add-on: one price for one or all of its events</strong><div class="event-grid">' + price(path + 'addOn.oneCents', add.oneCents, 'One tournament') + (draft.package ? price(path + 'addOn.packageCents', add.packageCents, 'Both dates') : '') + '</div></div>' : '') +
        box(path + 'oneEvent', !!one, 'Another price for somebody with one event only') +
        (one ? '<div class="event-grid">' + price(path + 'oneEvent.oneCents', one.oneCents, 'Price for one event') + (draft.package ? price(path + 'oneEvent.packageCents', one.packageCents, 'Price of the package with one event') : '') + '</div>' +
          '<fieldset class="tn-set"><legend>Who pays that</legend>' + group.who.map(function (who) { return box(path + 'oneEvent.who', one.who.indexOf(who) >= 0, words.who[who], ' data-in="' + who + '"'); }).join('') + '</fieldset>' : '') +
        (edit && draft.groups.length > 1 ? '<button type="button" class="textbtn" data-act="tn-group-remove" data-i="' + i + '">Take out this group</button>' : ''));
    }).join('') + (edit ? '<button type="button" class="textbtn" data-act="tn-group-add">+ Add a group</button>' : '');

    var extras = fold('extras', 'Price of each extra event', !draft.groups.some(function (group) { return group.extras.length; }) ? 'No group has events that cost extra' : Object.keys(words.who).map(function (who) { return words.who[who] + ' ' + cash(draft.extraPrices[who].oneCents); }).join(', '), Object.keys(words.who).map(function (who) {
      return '<div class="tn-who"><strong>' + esc(words.who[who]) + '</strong><div class="event-grid">' + price('extraPrices.' + who + '.oneCents', draft.extraPrices[who].oneCents, 'One tournament') +
        (draft.package ? price('extraPrices.' + who + '.packageCents', draft.extraPrices[who].packageCents, 'Both dates') : '') + '</div></div>';
    }).join(''));

    // The lower price for the third person of one family, and everybody of that family after. Saved with the other prices.
    var third = draft.family;
    var nth = third ? ordinal(third.from || 3) : '3rd';
    var thirdOf = function (group) { return group.family || { oneCents: group.oneCents, packageCents: group.packageCents }; };
    var familyHtml = fold('family', 'Family price', !third ? 'No family price' : 'From the ' + nth + ' person of a family: ' + draft.groups.map(function (group) {
      return (group.name || 'Group') + ' ' + cash(thirdOf(group).oneCents);
    }).join(', ') + (third.extra ? ', each extra event ' + cash(third.extra.oneCents) : ''), box('family', !!third, 'Lower price from the ' + nth + ' person of one family') + (third ? draft.groups.map(function (group, i) {
      var own = thirdOf(group);
      return '<div class="tn-who"><strong>' + esc(group.name || 'Group ' + (i + 1)) + '</strong><span class="meta">Usual price ' + cash(group.oneCents) + (draft.package && group.packageCents != null ? ', package ' + cash(group.packageCents) : '') + '</span><div class="event-grid">' +
        price('groups.' + i + '.family.oneCents', own.oneCents, 'Family price') + (draft.package && group.packageCents != null ? price('groups.' + i + '.family.packageCents', own.packageCents, 'Family price of the package') : '') + '</div></div>';
    }).join('') + '<div class="tn-who"><strong>Each extra event</strong><span class="meta">Usual price ' + Object.keys(words.who).filter(function (who) { return who !== 'visiting'; }).map(function (who) { return words.who[who] + ' ' + cash(draft.extraPrices[who].oneCents); }).join(', ') + '</span><div class="event-grid">' +
      price('family.extra.oneCents', (third.extra || usualExtra(draft)).oneCents, 'One tournament') + (draft.package ? price('family.extra.packageCents', (third.extra || usualExtra(draft)).packageCents, 'Both dates') : '') + '</div></div>' : ''),
    'The CRM counts by itself. Somebody gets this price when two others of the same family account are already signed up for this tournament at the usual price, or are in the same payment before them. ' +
      'It is never more than the usual price, an add-on stays as it is, and visiting schools never get it. ' +
      'It is decided when somebody signs up and stays with them. When a brother or sister cancels or is refunded later, nobody is billed again and nobody gets money back by itself.');

    var fee = draft.fee;
    // A fee is for money LVLUP collects. The server adds none when families pay somewhere else.
    var away = draft.paidTo === 'host' || draft.paidTo === 'ata';
    var feeHtml = fold('fee', 'Fee', away ? 'No fee. Families do not pay LVLUP for this tournament' : fee ? (fee.name || 'Fee') + ', ' + cash(fee.cents) + (fee.when === 'extras' ? ', only with extra events' : fee.per === 'event' ? ', for each event' : ', once for each person') + (fee.keep ? '. Not refundable' : '') : 'No fee', box('fee', !!fee, 'Add a fee') + (fee ? '<div class="event-grid">' + put('fee.name', fee.name, 'Name of the fee', ' maxlength="40"') + price('fee.cents', fee.cents, 'Amount') + '</div>' +
      '<fieldset class="tn-set"><legend>Who pays it</legend>' + Object.keys(words.who).map(function (who) { return box('fee.who', fee.who.indexOf(who) >= 0, words.who[who], ' data-in="' + who + '"'); }).join('') + '</fieldset>' +
      '<div class="event-grid">' + pick('fee.when', fee.when, [['always', 'With the first event, whatever it is'], ['extras', 'Only with extra events']], 'When') + pick('fee.per', fee.per, [['sign_up', 'Once for each person'], ['event', 'For each event']], 'How often') + '</div>' +
      box('fee.keep', fee.keep, 'Keep the fee when there is a refund') : ''),
    // The fee is what the ATA sign-up site charges the school for each person, passed on. LVLUP tournaments have none.
    'The Invitational and the Intra-School are LVLUP tournaments and have no fee. A Standard ATA Regional has one ATA sign-up fee for each person, because the ATA sign-up site charges the school for each person. A promo code never lowers a fee.' +
      (fee ? ' Once for each person means one fee in this tournament. Adding or changing events later never adds it again.' : '') +
      // A new sign-up is priced from the start, so a kept fee would be paid a second time.
      (fee && fee.keep ? ' With Keep the fee on, a refund from the roster leaves the fee at the school. Somebody who cancels and signs up again pays the fee again. Give one of them back by hand in Billing, under Transactions.' : '') +
      (away && fee ? ' Families do not pay LVLUP for this tournament, so this fee is not added and nobody is shown it.' : ''));

    var pack = draft.package;
    var other = pack && setup.partners.filter(function (one) { return one.id === at.partner; })[0];
    var packHtml = fold('package', 'Two tournaments together', !pack ? 'No package' : other ? pack.name + ', with ' + other.name : pack.name + '. Pick the other tournament, or families do not see the package', box('package', !!pack, 'Sell a package for two tournaments') + (pack ? put('package.name', pack.name, 'Name of the package') +
      partnerPick(draft) +
      box('package.jersey', pack.jersey, 'Free jersey with the package') + (pack.jersey ? put('package.sizes', pack.sizes.join(', '), 'Jersey sizes, with a comma between them', ' maxlength="300"') : '') : ''),
    pack ? 'One payment. The student gets a spot on both dates.' : '');

    var belts = fold('belts', 'Belts', 'Which belts are Beginner, Intermediate, and Advanced', '<div class="tn-allow">' + Object.keys(words.belts).map(function (belt) {
      return pick('levelOf.' + belt, draft.levelOf[belt], ['beginner', 'intermediate', 'advanced'].map(function (level) { return [level, words.levels[level]]; }), words.belts[belt]);
    }).join('') + '</div>', 'What each belt counts as. Tigers and Mini Tigers are always Tigers.');

    var pay = block('Money and visitors', '<fieldset class="tn-set"><legend>Who gets the money</legend>' + [['lvlup', 'LVLUP. Families pay when they sign up.'], ['ata', 'Not us. It is out of our region, and families register on the ATA site.']].concat(draft.paidTo === 'host' ? [['host', 'The host. We show the price and charge nothing.']] : []).map(function (one) {
      return '<label class="checkline"><input type="radio" name="tn-paid" data-tn="paidTo" value="' + one[0] + '"' + (draft.paidTo === one[0] ? ' checked' : '') + (edit ? '' : ' disabled') + '>' + esc(one[1]) + '</label>';
    }).join('') + '</fieldset>' + box('visitors', draft.visitors, 'Students from other schools may sign up on the public link') +
      (draft.visitors && !setup.event.locationId ? pick('visitorSchool', draft.visitorSchool, [['', 'Pick a school…']].concat(at.ctx.schools.map(function (one) { return [one.id, one.name]; })), 'School that takes the payment of a visitor') : ''));

    var foot = !edit ? '<p class="meta">A school lead, operations, or an owner changes these.</p>' : '<div class="ev-form-group">' + box('active', at.active, USE) +
      '<p class="meta">' + (setup.event.signedUp ? 'Everybody who is signed up now keeps their spot and the price they agreed to.' : 'A change later never changes the price of somebody who already signed up.') + '</p>' +
      '<div class="event-actions"><button type="button" class="big primary" data-act="tn-save"' + (at.busy ? ' disabled' : '') + '>Save</button><button type="button" class="big" data-act="tn-back">Cancel</button></div></div>';
    if (setup.on && setup.can.turnOn) foot += '<div><button type="button" class="textbtn" data-act="tn-switch" data-on="">Turn off tournament sign-up for LVLUP</button><p class="meta">Families are told to call the school. Everybody who is signed up stays signed up.</p></div>';
    return head + '<div class="tn-form">' + start + oneSchool + groups + extras + familyHtml + packHtml + feeHtml + events + belts + pay + foot + '</div>';
  }

  /** The lower one of what our own students pay for an extra event. A family price for it starts there. */
  function usualExtra(draft) {
    var a = draft.extraPrices.adp, m = draft.extraPrices.member;
    return { oneCents: Math.min(a.oneCents, m.oneCents), packageCents: Math.min(a.packageCents, m.packageCents) };
  }
  function ordinal(n) { return n + (n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'); }
  function set(target, path, value) {
    var keys = path.split('.'), last = keys.pop();
    keys.forEach(function (key) { target = target[key]; });
    target[last] = value;
  }
  function toggle(list, one, on) { return on ? list.filter(function (x) { return x !== one; }).concat([one]) : list.filter(function (x) { return x !== one; }); }
  function newKey(list, name) { var n = 1; while (list.some(function (row) { return row.key === name + n; })) n += 1; return name + n; }

  /** One box of the form. True when the page has to be drawn again. */
  function typeRule(el) {
    var path = el.getAttribute('data-tn'), draft = at.draft, value = el.value, on = el.checked === true;
    if (path === 'copy') {
      var from = at.setup.copyFrom.filter(function (one) { return one.id === value; })[0];
      if (from && sure()) { at.draft = copy(from.rules); at.typed = {}; at.dirty = true; at.open = {}; }
      return true;
    }
    at.dirty = true;
    if (path === 'active') { at.active = on; return false; }
    if (path === 'partner') { at.partner = value; return false; }
    // A new fee starts as the one for each person, for everybody. Staff can sign up a guest in any tournament,
    // and the school pays the ATA sign-up site for a guest too.
    if (path === 'fee') {
      draft.fee = on ? { name: 'ATA sign-up fee', cents: 500, who: Object.keys(at.setup.words.who), when: 'always', per: 'sign_up', keep: true } : null;
      return true;
    }
    // A new family price starts at the usual prices, so nothing is lower until somebody types it.
    if (path === 'family') {
      draft.family = on ? { from: 3, extra: usualExtra(draft) } : null;
      return true;
    }
    // Drawn again, because the hint under Fee says what keeping the fee means for a second sign-up.
    if (path === 'fee.keep') { draft.fee.keep = on; return true; }
    if (path === 'package') {
      draft.package = on ? { name: '2-tournament package', jersey: true, sizes: at.setup.words.jerseySizes.slice() } : null;
      return true;
    }
    if (path === 'package.sizes') { draft.package.sizes = value.split(',').map(function (one) { return one.trim(); }).filter(Boolean); return false; }
    if (path === 'package.jersey') { draft.package.jersey = on; if (on && !draft.package.sizes.length) draft.package.sizes = at.setup.words.jerseySizes.slice(); return true; }
    if (path === 'visitors') { draft.visitors = on; return true; }
    // Drawn again, because Fee says there is none when families do not pay LVLUP.
    if (path === 'paidTo') { draft.paidTo = value; return true; }
    if (path === 'visitorSchool') { draft.visitorSchool = value || null; return false; }
    var lone = /^groups\.(\d+)\.oneEvent$/.exec(path);
    if (lone) {
      var own = draft.groups[Number(lone[1])];
      own.oneEvent = on ? { who: own.who.slice(), oneCents: own.oneCents, packageCents: own.packageCents } : null;
      return true;
    }
    var allow = /^groups\.(\d+)\.allow\.(.+)$/.exec(path);
    if (allow) {
      var group = draft.groups[Number(allow[1])];
      group.included = toggle(group.included, allow[2], value === 'in');
      group.extras = toggle(group.extras, allow[2], value === 'extra' || value === 'add');
      var was = !!group.addOn, inside = toggle(was ? group.addOn.events : [], allow[2], value === 'add');
      group.addOn = inside.length ? { events: inside, oneCents: was ? group.addOn.oneCents : 1000, packageCents: was ? group.addOn.packageCents : 2000 } : null;
      return was !== !!group.addOn;
    }
    if (el.getAttribute('data-in')) {
      var keys = path.split('.'), list = draft;
      keys.forEach(function (key) { list = list[key]; });
      set(draft, path, toggle(list, el.getAttribute('data-in'), on));
      return false;
    }
    if (el.getAttribute('data-money') != null) {
      at.typed[path] = value;
      var clean = value.replace(/[$,\s]/g, '');
      // The family price of a group, or of an extra event, is made when its first amount is typed.
      var mine = /^groups\.(\d+)\.family\./.exec(path);
      if (mine && !draft.groups[Number(mine[1])].family) draft.groups[Number(mine[1])].family = { oneCents: draft.groups[Number(mine[1])].oneCents, packageCents: draft.groups[Number(mine[1])].packageCents };
      if (/^family\.extra\./.test(path) && !draft.family.extra) draft.family.extra = usualExtra(draft);
      set(draft, path, /^\d{1,4}(\.\d{0,2})?$/.test(clean) ? Math.round(Number(clean) * 100) : /packageCents$/.test(path) && /^groups/.test(path) && clean === '' ? null : 'wrong');
      return false;
    }
    set(draft, path, el.type === 'checkbox' ? on : value);
    return false;
  }

  function sure() { return !at.dirty || root.confirm('This replaces what you typed here. Go on?'); }

  function saveRules() {
    if (at.busy) return;
    at.busy = true;
    at.ctx.render();
    ask(base(), { method: 'PUT', body: { version: at.setup.saved ? at.setup.saved.version : 0, active: at.active, rules: at.draft, partnerEventId: at.draft.package ? at.partner || null : null } }, function (res) {
      at.busy = false;
      if (!res.ok || !res.body || !res.body.presets) { at.ctx.toast('bad', said(res, 'That was not saved. Try again.')); return; }
      took(res.body);
      at.view = ''; at.seen = ''; at.open = {}; at.top = true;
      at.ctx.toast('ok', at.active ? 'Saved. New sign-ups use these events and prices.' : 'Saved. This tournament does not use them until you check “' + USE + '” and save again.');
      at.ctx.reload();
    });
  }

  // -------------------------------------------------------------------------
  // The roster.
  // -------------------------------------------------------------------------

  var STATES = {
    paid: 'Paid', package: 'Paid with the package', host: 'Pays the host', gymdesk: 'Paid before, in GymDesk', free: 'Nothing to pay', prepaid: 'Already paid, package', promo: 'Free with a promo code', unpaid: 'Not paid',
    refunded: 'Refunded', returned: 'Returned by the bank', disputed: 'Card dispute',
    package_unpaid: 'Package not paid', package_refunded: 'Package refunded', package_returned: 'Package payment returned by the bank', package_disputed: 'Card dispute on the package',
  };
  function owes(one) { return !one.waitlisted && (one.state === 'unpaid' || one.state === 'package_unpaid'); }
  function wentBack(one) { return /refunded$|returned$|disputed$/.test(one.state); }
  /** What was paid and what it costs are two numbers after a promo code or a change. */
  function payWords(one) {
    var entry = one.entry, said = STATES[one.state] || '';
    if (one.waitlisted) return 'Waiting for a spot';
    if (one.prepaid) return said + (one.prepaid.amountPaidCents == null ? '' : ' · ' + money(one.prepaid.amountPaidCents)) + (one.prepaid.boughtCents ? ', and ' + money(one.prepaid.boughtCents) + ' here' : '');
    if (one.state === 'package_unpaid') return said + (one.packageDueCents ? ' · ' + money(one.packageDueCents) : '') + (entry && entry.otherDate && !entry.otherDateOff ? ', due on ' + entry.otherDate : '');
    if (one.paidCents != null) return said + ' · ' + money(one.paidCents) + (entry && entry.totalCents !== one.paidCents ? ', price ' + money(entry.totalCents) : '');
    if (!entry || !entry.totalCents || one.state === 'package' || one.state === 'free') return said;
    return said + (one.state === 'host' || one.state === 'unpaid' ? ' · ' : ' · price ') + money(entry.totalCents);
  }

  function school(person) { return person.visiting ? person.school || 'Another school' : person.school ? at.ctx.school(person.school).name : ''; }
  function shown() {
    var f = at.filter, q = at.q.trim().toLowerCase();
    return at.roster.people.filter(function (one) {
      if (f.event && !(one.entry && one.entry.events.indexOf(f.event) >= 0)) return false;
      if (f.group && !(one.entry && one.entry.groupKey === f.group)) return false;
      if (f.belt && one.belt !== f.belt) return false;
      if (f.look === 'chosen' && !(one.prepaid && one.prepaid.chosen)) return false;
      if (f.look === 'notchosen' && !(one.prepaid && !one.prepaid.chosen)) return false;
      if (f.look === 'none' && one.entry) return false;
      if (f.look === 'check' && !checks(one)) return false;
      if (f.look === 'unpaid' && !owes(one)) return false;
      if (f.look === 'notcovered' && !(one.prepaid && one.prepaid.notPaidCents)) return false;
      if (f.look === 'back' && !wentBack(one)) return false;
      if (f.look === 'owed' && !one.owedCents) return false;
      if (f.look === 'waiting' && !one.waitlisted) return false;
      return !q || (one.name + ' ' + school(one)).toLowerCase().indexOf(q) >= 0;
    });
  }
  function checks(one) { return !!(one.entry && one.entry.checkGroup) || !!(one.prepaid && (one.prepaid.checkGroup || one.prepaid.overOne || (one.prepaid.backCents && one.prepaid.boughtCents))); }
  function filterOn() { return !!at.q.trim() || Object.keys(at.filter).some(function (key) { return at.filter[key]; }); }
  function chip(kind, key, label, people) {
    var on = at.filter[kind] === key;
    return '<button type="button" class="chip tn-count' + (on ? ' on' : '') + '" data-act="tn-filter" data-kind="' + kind + '" data-key="' + at.ctx.esc(key) + '" aria-pressed="' + on + '">' + at.ctx.esc(label) + ' <b>' + people + '</b></button>';
  }

  function rosterHtml() {
    var esc = at.ctx.esc, roster = at.roster;
    if (!roster || roster.loading) return '<p class="quiet" role="status">Loading…</p>';
    if (roster.failed) return retry(roster.failed, 'roster');
    var counts = roster.counts, people = roster.people;
    var owed = people.filter(function (one) { return one.owedCents; }).length, unpaid = people.filter(owes).length, back = people.filter(wentBack).length;
    var belts = roster.words.beltChoices.filter(function (one) { return people.some(function (person) { return person.belt === one.key; }); });
    var missing = people.filter(function (one) { return one.prepaid && one.prepaid.notPaidCents; }).length, check = people.filter(function (one) { return !one.waitlisted && checks(one); }).length;
    var look = [counts.noEvents && ['none', 'No events yet', counts.noEvents], check && ['check', people.some(function (one) { return one.prepaid && (one.prepaid.overOne || (one.prepaid.backCents && one.prepaid.boughtCents)); }) ? 'Needs a check' : 'Check the group', check], missing && ['notcovered', 'Extra event not paid', missing], unpaid && ['unpaid', 'Not paid', unpaid], back && ['back', 'Payment went back', back], owed && ['owed', 'Difference open', owed], counts.waitlisted && ['waiting', 'Waiting', counts.waitlisted]].filter(Boolean);
    var rows = shown();
    return paidHtml() + '<div class="tn-top"><p><strong>' + counts.people + (counts.people === 1 ? ' competitor' : ' competitors') + '</strong></p>' +
      (at.setup.saved.active ? '<button type="button" class="big primary" data-act="tn-add">Sign up a student</button>' : '') + '</div>' +
      '<p class="meta">By event</p><div class="tn-chips">' + counts.byEvent.map(function (one) { return chip('event', one.key, one.name, one.people); }).join('') + '</div>' +
      '<p class="meta">By group</p><div class="tn-chips">' + counts.byGroup.map(function (one) { return chip('group', one.key, one.name, one.people); }).join('') + '</div>' +
      (look.length ? '<p class="meta">To take care of</p><div class="tn-chips">' + look.map(function (one) { return chip('look', one[0], one[1], one[2]); }).join('') + '</div>' : '') +
      (counts.jerseys.length ? '<p class="tn-jerseys"><strong>Free jerseys:</strong> ' + esc(counts.jerseys.map(function (one) { return one.size + ' × ' + one.people; }).join(', ')) + '</p>' : '') +
      '<div class="event-grid"><label>Find a name or school<input id="tn-q" type="search" autocomplete="off" data-caret="tournament" value="' + esc(at.q) + '"></label>' +
      '<label>Belt<select data-tn-belt><option value="">Every belt</option>' + belts.map(function (one) { return '<option value="' + esc(one.key) + '"' + (at.filter.belt === one.key ? ' selected' : '') + '>' + esc(one.name) + '</option>'; }).join('') + '</select></label></div>' +
      '<p class="meta" role="status">' + rows.length + ' of ' + people.length + ' shown.' + (filterOn() ? ' <button type="button" class="textbtn" data-act="tn-clear">Show everybody</button>' : '') + '</p>' +
      (rows.length ? '<ul class="tn-people">' + rows.map(personRow).join('') + '</ul>' : '<p class="quiet">' + (people.length ? 'Nobody matches.' : 'Nobody is signed up yet.') + '</p>') +
      (people.length ? '<div class="tn-acts"><button type="button" class="big" data-act="tn-print" data-what="roster">Print the roster</button><button type="button" class="big" data-act="tn-print" data-what="rings">Print a list for each event</button>' + (counts.alreadyPaid && counts.alreadyPaid.notChosen ? '<button type="button" class="big" data-act="tn-print" data-what="notchosen">Print who has not chosen</button>' : '') + '<button type="button" class="big" data-act="tn-csv">Download a spreadsheet</button></div>' : '');
  }

  function difference(cents) { return cents > 0 ? money(cents) + ' more to collect' : money(-cents) + ' to give back'; }

  function personRow(one) {
    var esc = at.ctx.esc, entry = one.entry;
    var about = [one.beltName || 'No belt on file', one.age == null ? '' : 'Age ' + one.age, school(one)].filter(Boolean).join(' · ');
    var history = one.changes.length ? '<details class="tn-history"><summary>' + (one.changes.length === 1 ? '1 change' : one.changes.length + ' changes') + '</summary><ul>' + one.changes.map(function (item) {
      return '<li>' + esc(at.ctx.day(item.on) + ', ' + item.by + ': ' + item.reason) + (item.owedCents ? '. ' + esc(difference(item.owedCents)) + (item.handledBy ? ', done by ' + esc(item.handledBy) : '') : '') + '</li>';
    }).join('') + '</ul></details>' : '';
    return '<li class="tn-person' + (one.waitlisted ? ' is-waiting' : '') + '"><div class="tn-main"><strong>' + esc(one.name) + '</strong><span class="meta">' + esc(about) + '</span>' + (one.notActive ? '<span class="roster-flag">Not an active student now</span>' : '') +
      (one.maybeTwice ? '<span class="roster-flag">May be here twice: on the already paid list, and as a guest with the same name</span>' : '') +
      (entry ? '<span class="tn-group">' + esc(entry.groupName) + (entry.package ? ' · Package' + (entry.otherDate ? (entry.otherDateOff ? '. ' + esc(entry.otherDate) + ' was canceled' : ', also ' + esc(entry.otherDate)) : '') + (entry.jerseySize ? ' · Jersey ' + esc(entry.jerseySize) : '') : '') + (entry.familyPrice ? ' · Family price' : '') + '</span><span class="tn-list">' + esc(entry.eventNames.join(', ')) + '</span>' : one.prepaid ? '' : '<span class="roster-flag">No events picked yet</span>') + prepaidLine(one) +
      (entry && entry.checkGroup && !one.prepaid ? '<span class="roster-flag">Check the group' + (entry.reason ? ': ' + esc(entry.reason) : '') + '</span>' : '') + history + '</div>' +
      '<div class="tn-end"><span class="' + (owes(one) || wentBack(one) ? 'roster-flag' : 'meta') + '">' + esc(payWords(one)) + '</span>' +
      (one.owedCents ? '<span class="roster-flag">' + esc(difference(one.owedCents)) + '</span><button type="button" class="textbtn" data-act="tn-handled" data-id="' + esc(one.id) + '" data-cents="' + one.owedCents + '">Mark as done</button>' : '') +
      '<button type="button" class="textbtn" data-act="tn-edit" data-id="' + esc(one.id) + '">' + (entry ? 'Change' : 'Pick events') + '</button>' +
      (canAdd() && one.memberId && !one.waitlisted && (one.prepaid || one.state === 'unpaid' || one.state === 'gymdesk' || one.state === 'free') && !(entry && entry.package) ? '<button type="button" class="textbtn" data-act="tn-one" data-id="' + esc(one.id) + '">' + (one.prepaid ? 'Change the package' : 'Mark as already paid') + '</button>' : '') + '</div></li>';
  }

  // -------------------------------------------------------------------------
  // Already paid, package: students who paid before the CRM.
  // -------------------------------------------------------------------------

  function paidList() { return (at.roster && at.roster.paidList) || null; }
  function canAdd() { var list = paidList(); return !!(list && list.can.add); }
  function plural(count, one, many) { return count + ' ' + (count === 1 ? one : many); }

  function prepaidLine(one) {
    var esc = at.ctx.esc, paid = one.prepaid;
    if (!paid) return '';
    return '<span class="meta">Package covers ' + esc(paid.covers)  + (paid.boughtExtras ? '. ' + plural(paid.boughtExtras, 'extra event', 'extra events') + ' paid here' : '') + (paid.note ? '. ' + esc(paid.note) : '') + '</span>' +
      (paid.chosen ? '' : '<span class="roster-flag">Has not chosen events yet' + (paid.told ? '. Told ' + esc(at.ctx.day(paid.told)) : '') + '</span>') +
      (paid.checkGroup ? '<span class="roster-flag">Check the group. The belt or the plan changed since they paid</span>' : '') +
      (paid.overOne ? '<span class="roster-flag">Check: paid the price for one event, and picked ' + one.entry.events.length + '</span>' : '') +
      (paid.backCents && paid.boughtCents ? '<span class="roster-flag">Check: ' + money(paid.backCents) + ' of the payment for extra events was given back</span>' : '') +
      (paid.notPaidCents ? '<span class="roster-flag">' + money(paid.notPaidCents) + ' for an extra event is not paid</span>' : '');
  }

  /** The part on top of the roster. Nothing at all while the switch is off. */
  function paidHtml() {
    var list = paidList(), esc = at.ctx.esc;
    if (!list) return '';
    var counts = at.roster.counts.alreadyPaid;
    var day = at.day == null ? list.chooseBy || '' : at.day;
    return '<div class="card tn-paid"><h4>Already paid, package</h4>' +
      (counts.people ? '<p><strong>' + plural(counts.people, 'student', 'students') + '</strong> paid before the CRM. ' + counts.chosen + ' chose their events, ' + counts.notChosen + ' did not yet.</p><div class="tn-chips">' + chip('look', 'notchosen', 'Has not chosen', counts.notChosen) + chip('look', 'chosen', 'Has chosen', counts.chosen) + '</div>'
        : '<p class="quiet">Nobody is on the list yet.' + (list.can.add ? '' : ' An owner adds them.') + '</p>') +
      (list.can.day ? '<div class="tn-day"><label>Families can choose and change until<input id="tn-day" type="date" value="' + esc(day) + '"' + (at.setup.event.startsOn ? ' max="' + esc(at.setup.event.startsOn) + '"' : '') + '></label>' + (day !== (list.chooseBy || '') ? '<button type="button" class="big" data-act="tn-day-save"' + (at.busy ? ' disabled' : '') + '>Save the day</button>' : '') + '</div>' +
        (list.chooseBy || !list.lastDay ? '' : '<p class="meta">With no day here, they can change until ' + esc(at.ctx.day(list.lastDay)) + '.</p>') : list.lastDay ? '<p class="meta">Families can choose and change until ' + esc(at.ctx.day(list.lastDay)) + '.</p>' : '') +
      (list.can.add || (list.can.notice && counts.people) ? '<div class="tn-acts">' + (list.can.add ? '<button type="button" class="big" data-act="tn-list">Add a list</button><button type="button" class="big" data-act="tn-one">Add one student</button>' : '') +
        (list.can.notice && counts.people ? '<button type="button" class="big primary" data-act="tn-notice">Ask them to choose</button>' : '') + '</div>' : '') + '</div>';
  }

  var LIST_WORDS = { add: 'Will be added', on_list: 'Already on the list', other_numbers: 'On the list with other numbers', canceled: 'Canceled before', no_match: 'No match', more_than_one: 'More than one match', twice: 'Twice in this list', paid_here: 'Paid here', signed_up_here: 'Signed up here', checking: 'Payment being checked', fix: 'Fix this line' };

  function listHtml() {
    var esc = at.ctx.esc, list = at.list, seen = list.seen, columns = paidList().columns;
    var groups = paidList().groups;
    var example = 'Riley Sample, Waunakee, 120, ' + (groups[1] || groups[0]).name + ', 0, Bought in November';
    var rows = seen ? seen.rows.slice().sort(function (a, b) { return (a.state === 'add') - (b.state === 'add') || a.row - b.row; }) : [];
    var problems = rows.filter(function (row) { return row.state !== 'add' && row.state !== 'on_list'; }).length;
    return '<div class="card tn-person-form"><h4>Add a list of students who already paid</h4>' +
      '<p class="meta">Nothing is charged, and it does not count as new income. First you see what every line does.</p>' +
      '<label>Paste the list<textarea id="tn-list-text" data-tn-list rows="8" spellcheck="false" placeholder="' + esc(columns.join(', ') + '\n' + example) + '">' + esc(list.text) + '</textarea></label>' +
      '<p class="meta">The first line names the columns: ' + esc(columns.join(', ')) + '. A copy from a spreadsheet works. Paid as is one of: ' + esc(groups.map(function (one) { return one.name; }).join(', ')) + '. Extra events is how many extra events the package covers.</p>' +
      (list.error ? '<p class="roster-error" role="alert">' + esc(list.error) + '</p>' : '') +
      (seen ? '<p role="status"><strong>' + (seen.adding ? plural(seen.adding, 'student', 'students') + ' will be added.' : 'Nobody will be added.') + '</strong> ' + (problems ? plural(problems, 'line needs', 'lines need') + ' a look, and will not be added.' : '') + '</p><ul class="tn-people">' + rows.map(function (row) {
        var fine = row.state === 'add' || row.state === 'on_list';
        return '<li class="tn-person"><div class="tn-main"><strong>' + esc(row.student || row.name || 'Line ' + row.row) + '</strong><span class="meta">' + esc(['Line ' + row.row, row.school, row.amountPaidCents == null ? '' : money(row.amountPaidCents), row.groupName, row.extras ? plural(row.extras, 'extra event', 'extra events') : ''].filter(Boolean).join(' · ')) + '</span><span class="tn-list">' + esc(row.message) + '</span></div><div class="tn-end"><span class="' + (fine ? 'meta' : 'roster-flag') + '">' + esc(LIST_WORDS[row.state] || row.state) + '</span></div></li>';
      }).join('') + '</ul>' : '') +
      '<div class="event-actions">' + (seen && seen.adding ? '<button type="button" class="big primary" data-act="tn-list-save"' + (at.busy ? ' disabled' : '') + '>Add ' + plural(seen.adding, 'student', 'students') + '</button>' : '<button type="button" class="big primary" data-act="tn-list-check"' + (at.busy ? ' disabled' : '') + '>Check the list</button>') +
      '<button type="button" class="big" data-act="tn-paid-close">Close</button></div></div>';
  }
  function sendList(save) {
    var list = at.list;
    if (at.busy) return;
    if (!list.text.trim()) { list.error = 'Paste the list first.'; at.ctx.render(); return; }
    at.busy = true; list.error = '';
    at.ctx.render();
    ask(base() + '/paid/' + (save ? 'save' : 'check'), { method: 'POST', body: save ? { list: list.text, adding: list.seen.adding } : { list: list.text } }, function (res) {
      at.busy = false;
      if (!res.ok || !res.body || !res.body.rows) { list.seen = null; list.error = said(res, 'That did not work. Check the list again.'); return; }
      if (!save) { list.seen = res.body; return; }
      at.view = ''; at.list = null; at.top = true;
      at.ctx.toast('ok', plural(res.body.added, 'student was', 'students were') + ' added as already paid. Nothing was charged.');
      reload();
    });
  }

  function openOne(row) {
    at.view = 'paid-one';
    var paid = row && row.prepaid;
    at.one = { id: row ? row.memberId : '', name: row ? row.name : '', on: !!paid, amount: paid ? (paid.amountPaidCents / 100).toFixed(2) : '', paidAs: paid ? paid.coversGroup : row && row.entry ? row.entry.groupKey : '', extras: String(paid ? paid.coversExtras : 0), note: (paid && paid.note) || '', error: '' };
  }
  function oneHtml() {
    var esc = at.ctx.esc, one = at.one, groups = paidList().groups;
    var group = groups.filter(function (item) { return item.key === one.paidAs; })[0], most = group ? group.extras : 0, counts = [];
    for (var i = 0; i <= most; i += 1) counts.push('<option value="' + i + '"' + (String(i) === one.extras ? ' selected' : '') + '>' + (i || 'None') + '</option>');
    return '<div class="card tn-person-form"><h4>' + (one.name ? esc(one.name) : 'Add one student who already paid') + '</h4><p class="meta">Nothing is charged, and it does not count as new income.</p>' + (one.name ? '' : at.ctx.findHtml()) +
      '<div class="event-grid"><label>Amount they paid<input id="tn-one-amount" data-tn-one="amount" inputmode="decimal" maxlength="9" value="' + esc(one.amount) + '"></label>' +
      '<label>Paid as<select data-tn-one="paidAs"><option value="">Pick a group…</option>' + groups.map(function (item) { return '<option value="' + esc(item.key) + '"' + (item.key === one.paidAs ? ' selected' : '') + '>' + esc(item.name) + '</option>'; }).join('') + '</select></label>' +
      '<label>Extra events the package covers<select data-tn-one="extras">' + counts.join('') + '</select></label>' +
      '<label>Note (optional)<input id="tn-one-note" data-tn-one="note" maxlength="300" value="' + esc(one.note) + '"></label></div>' +
      (one.error ? '<p class="roster-error" role="alert">' + esc(one.error) + '</p>' : '') +
      '<div class="event-actions"><button type="button" class="big primary" data-act="tn-one-save"' + (at.busy ? ' disabled' : '') + '>' + (one.on ? 'Save' : 'Add as already paid') + '</button>' + (one.on ? '<button type="button" class="big" data-act="tn-one-off"' + (at.busy ? ' disabled' : '') + '>Take off the list</button>' : '') + '<button type="button" class="big" data-act="tn-paid-close">Close</button></div></div>';
  }
  function sendOne(off) {
    var one = at.one, picked = one.name ? null : at.ctx.picked(), id = one.id || (picked && picked.id) || '';
    if (at.busy) return;
    one.error = !id ? 'Pick a student first.' : !off && !one.amount.trim() ? 'Write the amount they paid.' : !off && !one.paidAs ? 'Pick what they paid as.' : '';
    if (one.error) { at.ctx.render(); return; }
    if (off && !root.confirm('Take ' + one.name + ' off the already paid list? Their events are removed. They stay on the roster as not paid until you cancel them.')) return;
    at.busy = true;
    at.ctx.render();
    ask(base() + '/paid/' + (off ? encodeURIComponent(id) + '/off' : 'student'), { method: 'POST', body: off ? {} : { memberId: id, amount: one.amount, paidAs: one.paidAs, extras: Number(one.extras), note: one.note } }, function (res) {
      at.busy = false;
      if (!res.ok || !res.body || !res.body.saved) { one.error = said(res, 'That was not saved. Try again.'); return; }
      at.view = ''; at.one = null;
      at.ctx.unpick();
      at.ctx.toast('ok', off ? 'Off the list.' : res.body.added ? 'Added as already paid. Nothing was charged.' : 'Saved.');
      if (!off && res.body.warning) at.ctx.toast('bad', res.body.warning);
      reload();
    });
  }

  // -------------------------------------------------------------------------
  // "Choose your events", to the families who have not.
  // -------------------------------------------------------------------------

  function loadNotice() {
    at.notice = { loading: true };
    ask(base() + '/notice/check', { method: 'POST', body: {} }, function (res) {
      at.notice = res.ok && res.body && res.body.families ? res.body : { failed: said(res, 'The message did not load.') };
    });
  }
  function problemList(title, rows) {
    return rows.length ? '<p class="meta">' + title + '</p><ul class="tn-plain">' + rows.map(function (one) { return '<li>' + at.ctx.esc(one.family + (one.note ? ': ' + one.note : '')) + '</li>'; }).join('') + '</ul>' : '';
  }
  function noticeHtml() {
    var esc = at.ctx.esc, all = at.notice, close = '<button type="button" class="big" data-act="tn-paid-close">Close</button>';
    if (all.loading) return '<p class="quiet" role="status">Loading…</p>';
    if (all.failed) return retry(all.failed, 'notice') + close;
    if (all.done) {
      var done = all.done;
      return '<div class="card tn-person-form"><h4>Choose your events</h4><p role="status"><strong>' + plural(done.families, 'family has', 'families have') + ' the message in the app.</strong> ' + plural(done.emailed, 'email', 'emails') + ' sent.' + (done.left ? ' ' + done.left + ' to go…' : '') + '</p>' +
        (all.stopped ? '<p class="roster-error" role="alert">' + esc(all.stopped) + '</p>' : '') +
        problemList('No email went to:', done.problems.filter(function (one) { return one.status === 'none'; })) +
        problemList('Look at these:', done.problems.filter(function (one) { return one.status !== 'none'; })) +
        '<div class="event-actions">' + (all.stopped && done.left ? '<button type="button" class="big primary" data-act="tn-notice-go">Send the emails that are left</button>' : '') + (at.busy ? '' : close) + '</div></div>';
    }
    var first = all.families[0], counts = all.counts;
    return '<div class="card tn-person-form"><h4>Choose your events</h4>' +
      '<p class="meta">One message for each family, only to families of students who are already paid and have not chosen. It goes to their messages in the app and by email.</p>' +
      (all.blockers.length ? '<div class="note" role="note"><strong>Not ready to send</strong><ul class="tn-plain">' + all.blockers.map(function (one) { return '<li>' + esc(one) + '</li>'; }).join('') + '</ul></div>' : '') +
      (all.unfinished ? '<div class="note" role="note"><strong>' + plural(all.unfinished.left, 'email was', 'emails were') + ' not sent last time.</strong><button type="button" class="big" data-act="tn-notice-rest"' + (at.busy || all.blockers.length ? ' disabled' : '') + '>Send the emails that are left</button></div>' : '') +
      (all.toldToday.length ? '<p class="meta">Not asked again, because they were told in the last day: ' + esc(all.toldToday.map(function (one) { return one.students.join(' and '); }).join(', ')) + '.</p>' : '') +
      (!first ? '<p class="quiet">There is nobody to ask now.</p>' : '<p role="status"><strong>' + plural(counts.families, 'family', 'families') + ', ' + plural(counts.students, 'student', 'students') + ', ' + plural(counts.emails, 'email', 'emails') + '.</strong>' + (counts.reminders ? ' ' + plural(counts.reminders, 'is a reminder', 'are reminders') + '.' : '') + '</p>' +
        '<ul class="tn-people">' + all.families.map(function (one, index) {
          return '<li class="tn-person"><div class="tn-main"><strong>' + esc(one.students.join(', ')) + '</strong><span class="meta">' + esc([one.family, one.schools.join(', '), one.lastTold ? 'Reminder, first told ' + at.ctx.day(one.lastTold) : ''].filter(Boolean).join(' · ')) + '</span><span class="' + (one.emails.length ? 'tn-list' : 'roster-flag') + '">' + esc(one.emails.join(', ') || one.noEmail + ', so only in the app') + '</span>' +
            ((one.notActive || []).length ? '<span class="roster-flag">' + esc(one.notActive.join(' and ')) + ': not an active student now</span>' : '') +
            (one.only || []).map(function (part) { return '<span class="meta">' + esc(part.emails.join(', ') + ' reads only about ' + part.students.join(' and ') + '.') + '</span>'; }).join('') +
            '<details class="tn-history"' + (index ? '' : ' open') + '><summary>Read the message</summary><p class="tn-letter"><strong>' + esc(one.subject) + '</strong>\n\n' + esc(one.body) + '</p></details></div></li>';
        }).join('') + '</ul>') +
      '<div class="event-actions">' + (first ? '<button type="button" class="big primary" data-act="tn-notice-send"' + (at.busy || all.blockers.length ? ' disabled' : '') + '>Send to ' + plural(counts.families, 'family', 'families') + '</button>' : '') + close + '</div></div>';
  }
  /** Twenty emails at a time, until none are left. The same id again never sends the same email twice. */
  function sendNotice(sendId, token) {
    var notice = at.notice;
    at.busy = true; notice.sendId = sendId; notice.token = token; notice.stopped = '';
    at.ctx.render();
    ask(base() + '/notice/send', { method: 'POST', body: { sendId: sendId, token: token, confirm: true } }, function (res) {
      if (at.notice !== notice) return;
      if (!res.ok || !res.body || !res.body.sent) {
        at.busy = false;
        if (notice.done) { notice.stopped = 'The CRM did not answer. What was sent stays sent.'; return; }
        if (!res.offline && res.body && res.body.error) { at.ctx.toast('bad', said(res, '')); loadNotice(); return; }
        at.ctx.toast('bad', 'The CRM did not answer. The message may have started. This page shows what is left.'); loadNotice(); return;
      }
      var before = notice.done && notice.done.left;
      notice.done = res.body;
      if (res.body.left && res.body.left !== before) { sendNotice(sendId, token); return; }
      at.busy = false;
      if (res.body.left) notice.stopped = res.body.refused ? 'The mail service did not take ' + plural(res.body.left, 'email', 'emails') + '. Nothing was lost. Wait a few minutes and press the button again.' : 'Some emails are still waiting.';
      loadRoster();
    });
  }
  function newId() { return root.crypto && root.crypto.randomUUID ? root.crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, function () { return Math.floor(Math.random() * 16).toString(16); }); }

  // -------------------------------------------------------------------------
  // Sign somebody up, or change them.
  // -------------------------------------------------------------------------

  function blank() { return { id: '', kind: 'member', who: '', guest: { name: '', email: '', birthDate: '', school: '', rank: '' }, view: null, group: '', events: [], package: false, size: '', plan: '', reason: '', price: null, note: '', loading: false }; }

  function subject() {
    var p = at.person;
    if (p.id) return p.visiting ? { guest: { name: p.name, rank: p.guest.rank, school: p.guest.school, birthDate: p.guest.birthDate } } : { memberId: p.who };
    return p.kind === 'member' ? { memberId: p.who } : { guest: { name: p.guest.name, email: p.guest.email || undefined, birthDate: p.guest.birthDate || undefined, school: p.guest.school, rank: p.guest.rank } };
  }
  function entryOf(p) { return { group: p.group, events: p.events, package: p.package, jerseySize: p.size || null }; }

  /** Asks the server what this person may enter and what it comes to. Writes nothing. */
  function look() {
    var p = at.person, mark = seq += 1;
    if (p.kind === 'member' ? !p.who : !p.guest.rank) { p.view = null; p.price = null; return; }
    p.loading = true;
    function late() { return at.person !== p || mark !== seq; }
    var ready = p.view && p.group && p.events.length;
    var asks = subject();
    asks.plan = p.plan || p.had || undefined;
    // Only when staff said so, or the person already has a price. Left out, the CRM counts the family.
    if (typeof p.family === 'boolean') asks.familyPrice = p.family;
    if (ready) asks.entry = entryOf(p);
    ask(base() + '/quote', { method: 'POST', body: asks }, function (res) {
      if (late()) return;
      if (!res.ok || !res.body || !res.body.person) { p.loading = false; p.price = null; p.note = said(res, 'The price did not load. Try again.'); return; }
      var first = !p.view;
      p.view = res.body.person;
      if (!p.had && !p.plan && p.view.who !== 'visiting') p.had = p.view.who;
      p.price = res.body.price; p.note = '';
      p.fam = res.body.family || null;
      if (p.fam && typeof p.hadFamily === 'boolean') p.fam.counted = p.hadFamily;
      if (first && !p.group) p.group = p.view.suggested || '';
      if (!p.id || !p.events.length) { p.loading = false; return; }
      // A change is priced with the rules this person signed up with, so only what changed makes a difference.
      ask(base() + '/entries/' + encodeURIComponent(p.id), { method: 'POST', body: { entry: entryOf(p), plan: p.plan || undefined, guest: asks.guest, familyPrice: asks.familyPrice, preview: true } }, function (seen) {
        if (late()) return;
        p.loading = false;
        if (!seen.ok || !seen.body || !seen.body.after) { p.change = null; p.price = null; p.note = said(seen, 'The price did not load. Try again.'); return; }
        p.change = seen.body;
        // What this sign-up has, not what a new one would get.
        p.fam = seen.body.family || null;
        p.price = { lines: seen.body.after.lines, totalCents: seen.body.after.totalCents, paidTo: seen.body.after.paidTo };
      });
    });
  }

  function openPerson(one) {
    var p = at.person = blank();
    at.view = 'person';
    if (!one) return;
    p.prepaid = one.prepaid || null;
    p.id = one.id; p.name = one.name; p.visiting = one.visiting; p.kind = one.visiting ? 'guest' : 'member'; p.who = one.memberId || '';
    p.guest.rank = one.belt || ''; p.guest.school = one.visiting ? one.school || '' : ''; p.guest.birthDate = (one.entry && one.entry.birthDate) || '';
    if (one.entry) {
      p.group = one.entry.groupKey; p.events = one.entry.events.slice(); p.package = one.entry.package; p.size = one.entry.jerseySize || '';
      if (one.entry.who !== 'visiting') p.had = one.entry.who;
      // The price they signed up at stays, whoever of the family signed up or canceled since.
      p.family = p.hadFamily = one.entry.familyPrice === true;
    }
    look();
  }

  function guestHtml(p) {
    var esc = at.ctx.esc;
    function field(key, label, type, more) { return '<label>' + label + '<input id="tn-guest-' + key + '" data-tn-guest="' + key + '" type="' + type + '" value="' + esc(p.guest[key]) + '"' + (more || '') + '></label>'; }
    var belt = '<label>Belt<select data-tn-guest="rank"><option value="">Pick the belt…</option>' + at.setup.words.beltChoices.map(function (one) {
      return '<option value="' + esc(one.key) + '"' + (p.guest.rank === one.key ? ' selected' : '') + '>' + esc(one.name) + '</option>';
    }).join('') + '</select></label>';
    if (p.id) return '<div class="event-grid">' + belt + field('school', 'School', 'text', ' maxlength="80"') + '</div>';
    return '<div class="event-grid">' + field('name', 'Name of the competitor', 'text', ' maxlength="60" autocomplete="off"') + field('birthDate', 'Birth date', 'date') + field('school', 'School', 'text', ' maxlength="80" autocomplete="off"') + belt + '</div>' + field('email', 'Email (optional)', 'email', ' autocomplete="off"');
  }

  function personHtml() {
    var esc = at.ctx.esc, p = at.person, view = p.view;
    if (!p.id && p.kind === 'member') {
      var found = at.ctx.picked();
      if ((found ? found.id : '') !== p.who) {
        var kept = blank();
        kept.who = found ? found.id : '';
        at.person = p = kept;
        view = null;
        look();
      }
    }
    var top = '<h4>' + (p.id ? 'Change ' + esc(p.name) : 'Sign up a student') + '</h4>' + (p.id ? (p.visiting ? guestHtml(p) : '') :
      '<div class="tn-chips"><button type="button" class="chip' + (p.kind === 'member' ? ' on' : '') + '" data-act="tn-kind" data-kind="member">Our student</button><button type="button" class="chip' + (p.kind === 'guest' ? ' on' : '') + '" data-act="tn-kind" data-kind="guest">Student from another school</button></div>' +
      (p.kind === 'member' ? at.ctx.findHtml() : guestHtml(p)));
    var group = view && view.groups.filter(function (one) { return one.key === p.group; })[0];
    var body = '';
    if (view) {
      body = '<p class="meta">' + esc([view.beltName || 'No belt on file', view.levelName, view.whoName].filter(Boolean).join(' · ')) + '</p>' + (p.prepaid ? '<p class="meta">' + esc('Already paid, package. It covers ' + p.prepaid.covers + '.') + '</p>' :
        (view.who !== 'visiting' ? '<label>Plan<select data-tn-p="plan">' + ['adp', 'member'].map(function (who) {
          return '<option value="' + who + '"' + (who === (p.plan || view.who) ? ' selected' : '') + '>' + esc(at.setup.words.who[who]) + '</option>';
        }).join('') + '</select></label>' : '') +
        '<label>Group<select data-tn-p="group"><option value="">Pick a group…</option>' + view.groups.map(function (one) {
          return '<option value="' + esc(one.key) + '"' + (one.key === p.group ? ' selected' : '') + '>' + esc(one.name + ', ' + money(one.oneCents) + (one.key === view.suggested ? ' (fits this student)' : '')) + '</option>';
        }).join('') + '</select></label>');
    }
    if (group) {
      body += '<fieldset class="tn-set tn-picks"><legend>Events</legend>' + view.events.filter(function (event) { return group.included.concat(group.extras).indexOf(event.key) >= 0; }).map(function (event) {
        var extra = group.extras.indexOf(event.key) >= 0;
        return '<label class="checkline"><input type="checkbox" data-tn-event="' + esc(event.key) + '"' + (p.events.indexOf(event.key) >= 0 ? ' checked' : '') + '><span>' + esc(event.name) + '<span class="meta">' + (!extra ? (p.prepaid ? 'Already paid' : 'In the price') : p.prepaid ? 'Extra event' : group.addOn && group.addOn.events.indexOf(event.key) >= 0 ? 'Add-on, ' + money(p.package ? group.addOn.packageCents : group.addOn.oneCents) + ' for one or all' : '+' + money(p.package ? view.extraPackageCents : view.extraCents)) + '</span></span></label>';
      }).join('') + '</fieldset>' +
        (view.package && group.packageCents != null && !p.id ? '<label class="checkline"><input type="checkbox" data-tn-p="package"' + (p.package ? ' checked' : '') + '><span>' + esc(view.package.name) + ', ' + money(group.packageCents) + '<span class="meta">Also signs them up for ' + esc(view.package.otherDate.name) + (view.package.jersey ? '. Free jersey' : '') + '. No refund after the first tournament.</span></span></label>' : '') +
        (p.package && p.id ? '<p class="meta">Part of a package. The events change on both dates.</p>' : '') + familyHtml(p) +
        (p.package && view.package && view.package.jersey ? '<label>Jersey size<select data-tn-p="size"><option value="">Not picked yet</option>' + view.package.sizes.map(function (one) { return '<option' + (one === p.size ? ' selected' : '') + '>' + esc(one) + '</option>'; }).join('') + '</select></label>' : '');
    }
    var other = view && ((p.group && view.suggested && p.group !== view.suggested) || (p.plan && p.plan !== p.had) || (p.fam && p.fam.used !== p.fam.counted));
    var why = view && (p.id || other) ? '<label>Reason<input id="tn-reason" data-tn-p="reason" maxlength="200" value="' + esc(p.reason) + '" placeholder="' + (p.id ? 'What the family asked for' : p.fam && p.fam.used !== p.fam.counted ? 'Why the family price, or why not' : 'Why another group or plan') + '"></label>' : '';
    return '<div class="card tn-person-form">' + top + body + why + totalHtml(p) +
      '<div class="event-actions"><button type="button" class="big primary" data-act="tn-person-save"' + (at.busy || p.loading || !p.price || (p.prepaid && p.price.totalCents) ? ' disabled' : '') + '>' + (p.id ? 'Save the change' : 'Sign up') + '</button><button type="button" class="big" data-act="tn-person-close">Cancel</button></div></div>';
  }

  /** The lower price for the third person of a family. The CRM counts, and staff can say otherwise with a reason. */
  function familyHtml(p) {
    var fam = p.fam;
    if (!fam || p.prepaid) return '';
    var counts = typeof p.hadFamily === 'boolean' ? (fam.counted ? 'They signed up at this price, and keep it.' : 'They signed up at the usual price, and keep it.')
      : fam.counted ? 'Two others of this family are signed up at the usual price, so the CRM counts this one as the ' + fam.name.replace(/ price$/, '') + '.'
        : 'The CRM does not count two others of this family signed up at the usual price.';
    return '<label class="checkline"><input type="checkbox" data-tn-p="family"' + (fam.used ? ' checked' : '') + '><span>' + at.ctx.esc(fam.name.charAt(0).toUpperCase() + fam.name.slice(1)) +
      '<span class="meta">' + at.ctx.esc(counts + (fam.used !== fam.counted ? ' You changed it, so write a reason.' : '')) + '</span></span></label>';
  }

  function totalHtml(p) {
    var esc = at.ctx.esc;
    if (p.note) return '<p class="roster-error" role="alert">' + esc(p.note) + '</p>';
    if (p.loading && !p.price) return '<p class="quiet" role="status">Working out the price…</p>';
    if (!p.price) return p.view ? '<p class="quiet">' + (p.group ? 'Check the events.' : 'Pick a group and check the events.') + '</p>' : '';
    var change = p.id && p.change;
    var words = !change ? (p.price.paidTo === 'host' ? 'They pay the host. Nothing is collected here.' : 'Nothing is charged now. Take the payment at the register. A card fee is added only when a family pays online.')
      : change.alreadyPaid ? (change.notCoveredCents ? 'The package does not cover this. The family can add it on their own page and pay for it there, or an owner can change what the package covers.' : 'Already paid. Nothing to collect.')
      : !change.paid ? 'Not paid yet, so this is the new price.'
        : change.noRefund && change.owedCents === 0 ? 'Nothing to give back. ' + change.noRefund
        : change.owedCents === 0 ? 'No difference. Nothing to collect or give back.'
          : 'Difference: ' + difference(change.owedCents) + '. Nothing is charged or refunded by itself.' + (change.noRefund ? ' ' + change.noRefund : '');
    return '<div class="tn-total" aria-live="polite"><dl>' + p.price.lines.map(function (line) { return '<div><dt>' + esc(line.label) + '</dt><dd>' + money(line.cents) + '</dd></div>'; }).join('') +
      '<div class="tn-sum"><dt>Total</dt><dd>' + money(p.price.totalCents) + '</dd></div></dl><p class="' + (change && change.owedCents ? 'tn-difference' : 'meta') + '">' + esc(words) + '</p></div>';
  }

  function savePerson() {
    var p = at.person;
    if (at.busy || !p.price || p.loading) return;
    if (p.kind === 'guest' && !p.id && p.guest.name.trim().length < 2) { at.ctx.toast('bad', 'Add the name of the competitor.'); return; }
    if (p.id && p.reason.trim().length < 3) { at.ctx.toast('bad', 'Write a short reason for the change.'); return; }
    at.busy = true;
    at.ctx.render();
    var body = subject();
    body.entry = entryOf(p); body.plan = p.plan && p.plan !== p.had ? p.plan : undefined; body.reason = p.reason.trim() || undefined;
    if (typeof p.family === 'boolean') body.familyPrice = p.family;
    ask(base() + (p.id ? '/entries/' + encodeURIComponent(p.id) : '/sign-up'), { method: 'POST', body: body }, function (res) {
      at.busy = false;
      var answer = res.body || {};
      if (!res.ok) { at.ctx.toast('bad', res.offline ? 'The CRM did not answer. Check the roster before you try again.' : said(res, 'That was not saved. Try again.')); if (res.offline) reload(); return; }
      if (p.id ? !answer.saved : !answer.persisted) { at.ctx.toast('bad', 'Nothing was saved. Event sign-ups are turned off in the CRM.'); return; }
      at.view = ''; at.person = null;
      at.ctx.unpick();
      if (p.id) at.ctx.toast('ok', 'Saved.' + (answer.bothDates ? ' Both dates changed.' : '') + (answer.owedCents ? ' ' + difference(answer.owedCents) + '. Mark it as done when it is.' : ''));
      else {
        var waiting = answer.draft && answer.draft.status === 'waitlisted';
        at.ctx.toast('ok', waiting ? 'This tournament is full. They are on the waitlist, and nothing was charged.' : 'Signed up' + (answer.alsoSignedUpFor ? ', and also for ' + answer.alsoSignedUpFor : '') + '. Nothing was charged.');
      }
      reload();
    });
  }

  // -------------------------------------------------------------------------
  // Paper and a file.
  // -------------------------------------------------------------------------

  /** Written as words when it starts like a formula, so a spreadsheet never runs what a family typed. */
  function cell(value) {
    var text = String(value == null ? '' : value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }
  function columns() { return at.roster.counts.byEvent; }
  function csv(people) {
    var events = columns();
    var lines = [['Name', 'School', 'Age', 'Belt', 'Group', 'Status'].concat(events.map(function (one) { return one.name; }), ['Package', 'Jersey size', 'Price', 'Paid', 'Payment', 'Difference', 'Note'], paidList() ? ['Paid before the CRM', 'Package covers', 'Chose events'] : [])];
    people.forEach(function (one) {
      var entry = one.entry;
      lines.push([one.name, school(one), one.age, one.beltName, entry ? entry.groupName : '', one.waitlisted ? 'Waiting' : 'Signed up']
        .concat(events.map(function (event) { return entry && entry.events.indexOf(event.key) >= 0 ? 'X' : ''; }),
          [entry && entry.package ? 'Yes' : '', entry && entry.jerseySize, entry ? (entry.totalCents / 100).toFixed(2) : '', one.paidCents == null ? '' : (one.paidCents / 100).toFixed(2), STATES[one.state], one.owedCents ? difference(one.owedCents) : '', !entry ? 'No events picked yet' : entry.checkGroup ? 'Check the group' : ''],
          !paidList() ? [] : one.prepaid ? [one.prepaid.amountPaidCents == null ? 'Yes' : (one.prepaid.amountPaidCents / 100).toFixed(2), one.prepaid.covers, one.prepaid.chosen ? 'Yes' : 'No'] : ['', '', '']));
    });
    return '\ufeff' + lines.map(function (line) { return line.map(cell).join(','); }).join('\r\n') + '\r\n';
  }
  function download() {
    var people = shown();
    var link = root.document.createElement('a');
    link.href = root.URL.createObjectURL(new root.Blob([csv(people)], { type: 'text/csv;charset=utf-8' }));
    link.download = (at.setup.event.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'tournament') + '-' + (at.setup.event.startsOn || 'roster') + '.csv';
    link.click();
    root.setTimeout(function () { root.URL.revokeObjectURL(link.href); }, 1000);
    at.ctx.toast('ok', 'The file has ' + people.length + (people.length === 1 ? ' person.' : ' people.') + ' It has names and ages of children in it, so keep it safe.');
  }

  function paper(what) {
    var esc = at.ctx.esc, people = shown().filter(function (one) { return !one.waitlisted; }), events = columns();
    var head = '<h1>' + esc(at.setup.event.name) + '</h1><p>' + esc((at.setup.event.startsOn ? at.ctx.day(at.setup.event.startsOn) + ' · ' : '') + people.length + (people.length === 1 ? ' competitor' : ' competitors') + (filterOn() ? ' (only the ones you filtered)' : '')) + '</p>';
    if (what === 'notchosen') {
      var late = at.roster.people.filter(function (one) { return !one.waitlisted && one.prepaid && !one.prepaid.chosen; });
      return '<h1>' + esc(at.setup.event.name) + '</h1><p>Already paid, and no events chosen yet: ' + late.length + '</p><table><thead><tr><th>Name</th><th>School</th><th>Belt</th><th>Package covers</th><th>Told</th></tr></thead><tbody>' + late.map(function (one) {
        return '<tr><td>' + esc(one.name) + '</td><td>' + esc(school(one)) + '</td><td>' + esc(one.beltName || '') + '</td><td>' + esc(one.prepaid.covers) + '</td><td>' + esc(one.prepaid.told ? at.ctx.day(one.prepaid.told) : 'Not yet') + '</td></tr>';
      }).join('') + '</tbody></table>';
    }
    if (what === 'roster') {
      var paid = people.filter(function (one) { return one.prepaid; });
      var sum = function (list, keep) { return list.map(function (one) { return one.name + ' ' + people.filter(function (person) { return keep(person, one.key); }).length; }).join(' · '); };
      head += '<p>' + esc('By event: ' + sum(events, function (one, key) { return !!one.entry && one.entry.events.indexOf(key) >= 0; })) + '<br>' + esc('By group: ' + sum(at.roster.counts.byGroup, function (one, key) { return !!one.entry && one.entry.groupKey === key; })) +
        (paid.length ? '<br>' + esc('Already paid, package: ' + paid.length + ' · chose their events ' + paid.filter(function (one) { return one.prepaid.chosen; }).length + ' · not yet ' + paid.filter(function (one) { return !one.prepaid.chosen; }).length) : '') + '</p>';
      return head + '<table class="tn-wide"><thead><tr><th class="n">Name</th><th class="a">Age</th><th>Belt</th><th>School</th><th>Group</th>' + events.map(function (one) { return '<th class="x"><span>' + esc(one.name) + '</span></th>'; }).join('') + '</tr></thead><tbody>' + people.map(function (one) {
        return '<tr><td>' + esc(one.name) + '</td><td>' + (one.age == null ? '' : one.age) + '</td><td>' + esc(one.beltName || '') + '</td><td>' + esc(school(one)) + '</td><td>' + esc(one.entry ? one.entry.groupName : 'No events yet') + '</td>' +
          events.map(function (event) { return '<td class="x">' + (one.entry && one.entry.events.indexOf(event.key) >= 0 ? 'X' : '') + '</td>'; }).join('') + '</tr>';
      }).join('') + '</tbody></table>';
    }
    // For rings: together by group, then belt, then age.
    var order = at.roster.words.beltChoices.map(function (one) { return one.key; });
    return head + events.map(function (event) {
      var here = people.filter(function (one) { return one.entry && one.entry.events.indexOf(event.key) >= 0; }).sort(function (a, b) {
        return a.entry.groupName.localeCompare(b.entry.groupName) || order.indexOf(a.belt) - order.indexOf(b.belt) || (a.age == null ? 999 : a.age) - (b.age == null ? 999 : b.age) || a.name.localeCompare(b.name);
      });
      return !here.length ? '' : '<section><h2>' + esc(event.name) + ' (' + here.length + ')</h2><table><thead><tr><th>Group</th><th>Belt</th><th>Age</th><th>Name</th><th>School</th><th>Ring</th></tr></thead><tbody>' + here.map(function (one) {
        return '<tr><td>' + esc(one.entry.groupName) + '</td><td>' + esc(one.beltName || '') + '</td><td>' + (one.age == null ? '' : one.age) + '</td><td>' + esc(one.name) + '</td><td>' + esc(school(one)) + '</td><td class="ring"></td></tr>';
      }).join('') + '</tbody></table></section>';
    }).join('');
  }
  function print(what) {
    var sheet = root.document.createElement('div');
    sheet.id = 'tn-print';
    // The roster is wide, so it asks for paper on its side. It also fits on upright paper, for a browser that does not listen.
    if (what === 'roster') sheet.className = 'tn-side';
    sheet.innerHTML = paper(what);
    root.document.body.appendChild(sheet);
    root.document.body.classList.add('tn-printing');
    try { root.print(); } finally {
      root.document.body.classList.remove('tn-printing');
      sheet.remove();
    }
  }

  // -------------------------------------------------------------------------
  // Taps and typing.
  // -------------------------------------------------------------------------

  function handle(act, el, ctx) {
    if (act.indexOf('tn-') !== 0) return false;
    at.ctx = Object.assign({}, at.ctx, ctx);
    var p = at.person;
    if (act === 'tn-retry') { if (el.getAttribute('data-what') === 'setup') loadSetup(); else if (el.getAttribute('data-what') === 'notice') loadNotice(); else loadRoster(); }
    else if (act === 'tn-switch') {
      var on = el.getAttribute('data-on') === '1';
      if (!root.confirm(on ? 'Turn on tournament sign-up for LVLUP? Families can then sign up for each tournament that uses its events and prices.' : 'Turn off tournament sign-up for LVLUP? Families can no longer sign up for a tournament online.')) return true;
      ask('/v1/tournaments/switch', { method: 'POST', body: { on: on } }, function (res) {
        if (res.ok && res.body && res.body.on === on) { at.setup.on = on; at.ctx.toast('ok', on ? 'Tournament sign-up is on.' : 'Tournament sign-up is off.'); }
        else at.ctx.toast('bad', said(res, 'That was not saved. Try again.'));
      });
      return true;
    }
    else if (act === 'tn-rules') { at.view = 'rules'; at.top = true; }
    else if (act === 'tn-fold') { var part = el.getAttribute('data-key'); at.open[part] = !at.open[part]; }
    else if (act === 'tn-off') {
      if (!root.confirm('Turn off the tournament prices? This becomes an ordinary event. Everybody who is signed up stays signed up.')) return true;
      ask(base(), { method: 'PUT', body: { version: at.setup.saved.version, active: false, rules: at.setup.saved.rules, partnerEventId: null } }, function (res) {
        at.ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? 'Turned off. This is an ordinary event now.' : said(res, 'That was not saved. Try again.'));
        if (res.ok) { took(res.body); at.ctx.reload(); }
      });
      return true;
    }
    else if (act === 'tn-back') { if (!sureToLeave()) return true; took(at.setup); at.view = ''; at.open = {}; at.top = true; }
    else if (act === 'tn-preset') {
      if (!sure()) return true;
      at.draft = copy(at.setup.presets.filter(function (one) { return one.key === el.getAttribute('data-key'); })[0].rules);
      at.typed = {}; at.dirty = true; at.open = {};
      if (!at.setup.saved) at.active = at.setup.on;
    }
    else if (act === 'tn-event-add') { at.draft.events.push({ key: newKey(at.draft.events, 'event_'), name: '' }); at.dirty = true; }
    else if (act === 'tn-event-remove') {
      var gone = at.draft.events.splice(Number(el.getAttribute('data-i')), 1)[0];
      at.draft.groups.forEach(function (group) { group.included = toggle(group.included, gone.key, false); group.extras = toggle(group.extras, gone.key, false); if (group.addOn) { group.addOn.events = toggle(group.addOn.events, gone.key, false); if (!group.addOn.events.length) group.addOn = null; } });
      at.dirty = true;
    }
    else if (act === 'tn-group-add') {
      at.draft.groups.push({ key: newKey(at.draft.groups, 'group_'), name: '', who: Object.keys(at.setup.words.who), levels: Object.keys(at.setup.words.levels), included: [], extras: [], oneCents: 0, packageCents: null, addOn: null, oneEvent: null });
      at.open['group.' + at.draft.groups[at.draft.groups.length - 1].key] = true;
      at.dirty = true;
    }
    else if (act === 'tn-group-remove') { at.draft.groups.splice(Number(el.getAttribute('data-i')), 1); at.typed = {}; at.dirty = true; }
    else if (act === 'tn-save') { saveRules(); return true; }
    else if (act === 'tn-filter') { var kind = el.getAttribute('data-kind'), key = el.getAttribute('data-key'); at.filter[kind] = at.filter[kind] === key ? '' : key; }
    else if (act === 'tn-clear') { at.filter = {}; at.q = ''; }
    else if (act === 'tn-add') { at.ctx.unpick(); openPerson(null); }
    else if (act === 'tn-kind') { at.ctx.unpick(); at.person = blank(); at.person.kind = el.getAttribute('data-kind'); }
    else if (act === 'tn-edit') openPerson(at.roster.people.filter(function (one) { return one.id === el.getAttribute('data-id'); })[0]);
    else if (act === 'tn-person-close') { at.view = ''; at.person = null; at.ctx.unpick(); }
    else if (act === 'tn-person-save') { if (p) savePerson(); return true; }
    else if (act === 'tn-handled') {
      var cents = Number(el.getAttribute('data-cents'));
      if (!root.confirm((cents > 0 ? 'Did you collect ' + money(cents) + '?' : 'Did you give back ' + money(-cents) + '?') + ' This only marks it as done. It does not take or give back money.')) return true;
      ask(base() + '/entries/' + encodeURIComponent(el.getAttribute('data-id')) + '/handled', { method: 'POST', body: { owedCents: cents } }, function (res) {
        at.ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? 'Marked as done.' : said(res, 'That was not saved. Try again.'));
        loadRoster();
      });
      return true;
    }
    else if (act === 'tn-list') { at.view = 'paid-list'; at.list = { text: '', seen: null, error: '' }; at.top = true; }
    else if (act === 'tn-list-check' || act === 'tn-list-save') { sendList(act === 'tn-list-save'); return true; }
    else if (act === 'tn-one') { at.ctx.unpick(); openOne(at.roster.people.filter(function (one) { return one.id === el.getAttribute('data-id'); })[0]); at.top = true; }
    else if (act === 'tn-one-save' || act === 'tn-one-off') { sendOne(act === 'tn-one-off'); return true; }
    else if (act === 'tn-notice') { at.view = 'notice'; at.top = true; loadNotice(); }
    else if (act === 'tn-notice-send') {
      if (at.busy || !root.confirm('Send “Choose your events” to ' + plural(at.notice.counts.families, 'family', 'families') + ' now? This cannot be taken back.')) return true;
      sendNotice(newId(), at.notice.token); return true;
    }
    else if (act === 'tn-notice-rest') { sendNotice(at.notice.unfinished.sendId, ''); return true; }
    else if (act === 'tn-notice-go') { sendNotice(at.notice.sendId, at.notice.token); return true; }
    else if (act === 'tn-paid-close') { at.view = ''; at.list = at.one = at.notice = null; at.busy = false; at.top = true; at.ctx.unpick(); }
    else if (act === 'tn-day-save') {
      if (at.busy) return true;
      at.busy = true;
      ask(base() + '/choose-by', { method: 'POST', body: { day: at.day || null } }, function (res) {
        at.busy = false;
        at.ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? 'The day is saved.' : said(res, 'That was not saved. Try again.'));
        if (res.ok) { at.day = null; loadRoster(); }
      });
    }
    else if (act === 'tn-print') { print(el.getAttribute('data-what')); return true; }
    else if (act === 'tn-csv') { download(); return true; }
    else return false;
    at.ctx.render();
    goTop();
    return true;
  }

  function typed() { return at.dirty && at.view === 'rules'; }
  function sureToLeave() {
    if (!typed()) return true;
    if (!root.confirm('Close without saving? What you typed will be gone.')) return false;
    at.dirty = false; at.view = '';
    if (at.setup && at.setup.presets) took(at.setup);
    return true;
  }

  /** Typing and picking. True when the box was its own. */
  function onInput(el, ctx) {
    if (!el || !el.getAttribute || !at.ctx) return false;
    at.ctx = Object.assign({}, at.ctx, ctx);
    if (el.id === 'tn-day') { at.day = el.value; at.ctx.render(); return true; }
    if (el.getAttribute('data-tn-list') != null) {
      if (!at.list) return true;
      at.list.text = el.value;
      if (at.list.seen || at.list.error) { at.list.seen = null; at.list.error = ''; at.ctx.render(); }
      return true;
    }
    if (el.getAttribute('data-tn-one')) {
      if (!at.one) return true;
      at.one[el.getAttribute('data-tn-one')] = el.value;
      if (el.getAttribute('data-tn-one') === 'paidAs') { at.one.extras = '0'; at.ctx.render(); }
      return true;
    }
    if (el.id === 'tn-q') { at.q = el.value; at.ctx.render(); return true; }
    if (el.getAttribute('data-tn-belt') != null) { at.filter.belt = el.value; at.ctx.render(); return true; }
    if (el.getAttribute('data-tn')) { if (at.draft || el.getAttribute('data-tn') === 'copy') { if (typeRule(el)) at.ctx.render(); } return true; }
    var p = at.person;
    var guest = el.getAttribute('data-tn-guest'), field = el.getAttribute('data-tn-p'), event = el.getAttribute('data-tn-event');
    if (!guest && !field && !event) return false;
    if (!p) return true;
    if (guest) {
      p.guest[guest] = el.value;
      if (guest !== 'rank') return true;
      p.view = null; if (!p.id) { p.group = ''; p.events = []; }
    } else if (event) p.events = toggle(p.events, event, el.checked === true);
    else if (field === 'reason') { p.reason = el.value; return true; }
    else if (field === 'package') p.package = el.checked === true;
    else if (field === 'family') p.family = el.checked === true;
    else {
      p[field] = el.value;
      if (field === 'group') {
        var group = p.view.groups.filter(function (one) { return one.key === p.group; })[0];
        p.events = group ? p.events.filter(function (one) { return group.included.concat(group.extras).indexOf(one) >= 0; }) : [];
      }
      if (field === 'plan' && !p.id) { p.view = null; p.group = ''; p.events = []; }
    }
    p.price = null; p.change = null; p.note = '';
    look();
    at.ctx.render();
    return true;
  }

  root.CrmTournamentDesk = { html: html, mine: mine, editorNote: editorNote, handle: handle, onInput: onInput, typed: typed, mayLeave: sureToLeave, reset: function () { at = fresh(''); }, csv: function () { return csv(shown()); }, paper: paper };
})(window);
