/* "After the refund": what happens to the booking a payment was for.
   The refund window (transactions-desk.js) shows this when the payment is for an event sign-up, a party, or a
   camp date that is still ahead, or for an order a family paid in the members app that was not picked up yet.
   Tuition, a sale at the register, and everything else never get the question.
   GET /v1/billing/payments/:ref/bookings says what the payment is booked for.
   The money goes first. Only when it went back does the ordinary cancel of each booking run, so a refund that is
   refused or has no answer leaves the booking as it was. When a cancel fails, the window says that the money went
   back and offers only the cancel again. Nothing here can send a refund.
   A choice is about this family's own booking, never about the whole event.
   An app order (kind 'shop') asks for each piece that still waits on Orders: cancel the pickup, or keep it.
   Nothing is picked in advance for it, also when only a part of the money goes back. Its cancel is
   POST /v1/pro-shop/desk/status { ids, status: 'canceled', afterRefund: <the payment> }, after the money went back. */
(function (root) {
  'use strict';

  function enc(value) { return encodeURIComponent(value); }
  function errorOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  /** "Riley", for a sentence. A guest nobody named keeps the words the CRM has. */
  function first(b) { return !b.name || b.name === 'This guest' ? b.kind === 'party' ? '' : 'This guest' : b.name.split(/\s+/)[0]; }
  function whose(b) { return first(b) ? first(b) + '’s party' : 'the party'; }
  function upper(text) { return text.charAt(0).toUpperCase() + text.slice(1); }

  /** A Pro Shop payment a family made in the members app. Its invoice number starts with app, and its note says so. */
  function fromApp(row) { return /(^|, )(retail|gn_retail)(,|$)/.test(row.kind || '') && (/^app[a-z0-9]+$/.test(row.invoiceNumber || '') || row.note === 'Ordered in the app by the family'); }
  function isShop(b) { return b.kind === 'shop'; }
  /** The word for what is asked about: a pickup for an app order, a booking for everything else. */
  function noun(mine) { return fromApp(mine.row) ? 'pickup' : 'booking'; }

  /** Only a payment that can be for one of these is looked up. A camp payment asks when all of it goes back. */
  function mayBe(row) { return /(^|, )(events|gn_events|gn_parties)(,|$)/.test(row.kind || '') || !!row.partyBooked || !!(row.camp && row.camp.length) || fromApp(row); }

  /** Reads what the payment is booked for. Choices that were made stay. */
  function look(ctx, mine) {
    if (!mayBe(mine.row)) return;
    var was = mine.book ? mine.book.items : [];
    var book = mine.book = { state: 'loading', items: was, wrong: '' };
    ctx.api(path(mine)).then(function (res) {
      if (mine.book !== book) return;
      if (res && res.ok && res.body && Array.isArray(res.body.bookings)) {
        book.state = 'ready';
        book.items = res.body.bookings.map(function (b) {
          var old = was.filter(function (item) { return item.b.id === b.id; })[0];
          return { b: b, choice: (old && old.choice) || '', time: (old && old.time) || '', state: '', said: '' };
        });
      } else if (res && res.status === 404) { book.state = 'none'; book.items = []; } // an API from before this question
      else book.state = 'error';
      // The step before this one does not show it, and somebody may be typing there.
      if (mine.step === 'confirm') ctx.render();
    });
  }
  function path(mine) { return '/v1/billing/payments/' + enc(mine.row.paymentRef) + '/bookings'; }

  /** The bookings this refund is about. One child of a camp payment has its own rules, and its page asks. */
  function items(mine) {
    var book = mine.book;
    if (!book || (mine.row.camp && mine.row.camp.length && mine.part !== 'all')) return [];
    // An event payment for two or more people, and the money is for one of them.
    if (mine.row.people && mine.row.people.length > 1 && mine.part && mine.part !== 'all' && mine.part !== 'any') return book.items.filter(function (item) { return item.b.lineNo == null || String(item.b.lineNo) === mine.part; });
    return book.items;
  }
  function asks(mine) { return !!mine.book && mine.book.state !== 'none' && !(mine.row.camp && mine.row.camp.length && mine.part !== 'all') && (mine.book.state !== 'ready' || items(mine).length > 0); }
  function waiting(mine) { return asks(mine) && mine.book.state === 'loading'; }

  /** The person the money is for, when staff chose one of several on the payment. */
  function personOf(mine) { return mine.part && mine.part !== 'all' && mine.part !== 'any' && Array.isArray(mine.row.people) ? mine.row.people.filter(function (one) { return String(one.lineNo) === mine.part; })[0] : null; }
  /** The money is for somebody who is off the list already. Nothing is left to choose, and everybody else on the payment stays. */
  function goneWords(mine) {
    var who = personOf(mine);
    var book = mine.book;
    if (!who || !who.off || !book || book.state !== 'ready' || items(mine).length) return '';
    var stay = book.items.filter(function (item) { return item.b.kind === 'event'; }).map(function (item) { return first(item.b) + ' stays on the ' + (item.b.waitlisted ? 'waitlist' : 'list') + ' of ' + item.b.what + '.'; });
    return String(who.name).split(/\s+/)[0] + ' is off the list already, so nothing about the booking changes.' + (stay.length ? ' ' + stay.join(' ') : '');
  }

  /** Nothing is picked in advance when all of the money goes back. After a part, the booking stays unless somebody says so. */
  function choiceOf(item, all) { return !item.b.mayCancel ? 'keep' : item.choice || (all || isShop(item.b) ? '' : 'keep'); }

  /* ---- Before the refund ---- */

  function title(b) { return b.kind === 'party' ? upper(whose(b)) : b.name; }
  function where(b) { return [b.what, b.when].filter(Boolean).join(', '); }
  function words(b, choice) {
    var who = first(b);
    // Not at the school yet: there is nothing on the shelf to sell.
    if (isShop(b)) return choice !== 'cancel' ? 'The family still gets it.' : b.onShelf ? 'It stays on the shelf to sell.' : 'The family does not get it.';
    if (b.kind === 'party') return choice === 'cancel' ? 'Cancels the party on ' + b.when + '.' : 'The party still happens on ' + b.when + '.';
    if (choice !== 'cancel') return who + (b.waitlisted ? ' stays on the waitlist.' : ' is still coming.');
    return b.waitlisted ? 'Takes ' + who + ' off the waitlist of ' + b.what + '.' : 'Takes ' + who + ' off the list of ' + b.what + ' and opens the spot.';
  }
  function pick(ctx, item, all, value, label) {
    var on = choiceOf(item, all) === value;
    return '<button type="button" class="rb-pick' + (on ? ' on' : '') + '" role="radio" aria-checked="' + on + '" data-act="rb-choice" data-id="' + ctx.esc(item.b.id) + '" data-to="' + value + '"><span class="rb-dot" aria-hidden="true"></span><span><strong>' + label + '</strong><span>' + ctx.esc(words(item.b, value)) + '</span></span></button>';
  }
  /** What the rule of the party says about the money after this refund. The server works it out again when the party is canceled. */
  function ruleHtml(ctx, b, cents) {
    var left = Math.max(0, b.paidCents - b.wentBackCents - cents);
    var fee = Math.min(left, b.ruleFeeCents);
    var more = left - fee;
    var text = more ? (fee ? 'By the rule ' + ctx.money(fee) + ' is kept, and ' + ctx.money(more) + ' more still goes back.' : 'By the rule ' + ctx.money(more) + ' more still goes back.') + ' Parties keeps it on its list until then.'
      : fee ? 'By the rule ' + ctx.money(fee) + ' is kept.' : b.ruleFeeCents ? 'The rule would keep ' + ctx.money(b.ruleFeeCents) + '. This refund gives all of it back.' : '';
    return text ? '<p class="meta">' + ctx.esc(text) + '</p>' : '';
  }
  function timeHtml(ctx, item, cents) {
    return '<div class="rb-more">' + ruleHtml(ctx, item.b, cents) + '<p class="rb-ask" id="rb-time-' + ctx.esc(item.b.id) + '">What happens to the time?</p><div class="rb-times" role="radiogroup" aria-labelledby="rb-time-' + ctx.esc(item.b.id) + '">' +
      [['open', 'Open the time for others'], ['closed', 'Keep it closed']].map(function (row) {
        return '<button type="button" class="rb-time' + (item.time === row[0] ? ' on' : '') + '" role="radio" aria-checked="' + (item.time === row[0]) + '" data-act="rb-time" data-id="' + ctx.esc(item.b.id) + '" data-to="' + row[0] + '"><span class="rb-dot" aria-hidden="true"></span><span>' + row[1] + '</span></button>';
      }).join('') + '</div></div>';
  }
  /** On the last step before the refund. `cents` is what goes back, and `all` says that nothing is left then. */
  function askHtml(ctx, mine, cents, all) {
    var gone = goneWords(mine);
    if (gone) return '<div class="rb" id="rb"><h3>After the refund</h3><p>' + ctx.esc(gone) + '</p></div>';
    if (!asks(mine)) return '';
    var book = mine.book;
    var head = '<h3>After the refund</h3>';
    if (book.state === 'loading') return '<div class="rb" id="rb">' + head + '<p class="quiet" role="status">' + (fromApp(mine.row) ? 'Looking up what was not picked up yet.' : 'Looking up what this payment is booked for.') + '</p></div>';
    if (book.state === 'error') return '<div class="rb" id="rb">' + head + '<p class="note" role="alert">' + (fromApp(mine.row) ? 'The order did not load. If you refund now, the pickup stays on Orders.' : 'The booking did not load. If you refund now, the booking stays on the schedule.') + ' <button type="button" class="textbtn" data-act="rb-again">Look again</button></p></div>';
    var list = items(mine);
    // It was sent, so what was chosen goes with it.
    if (mine.unsure) return '<div class="rb" id="rb">' + head + '<p>' + ctx.esc('Nothing about the ' + noun(mine) + ' has changed yet. ' + (chosen(mine).length ? 'Your choice waits until the refund has an answer: ' + plan(mine) : plan(mine))) + '</p></div>';
    var shared = list.filter(function (item) { return item.b.kind !== 'party' && !isShop(item.b); });
    var shop = list.filter(function (item) { return isShop(item.b); });
    // An app order is one student's, so one name stands for every piece of it.
    var lead = shop.length && shop.length === list.length ? ctx.esc(first(shop[0].b)) + (list.length > 1 ? ' has not picked these up yet. Choose for each one.' : ' has not picked this up yet. What happens to the pickup?')
      : (list.length > 1 ? 'Choose for each one.' : 'What happens to the booking?') + ' ' + (shared.length ? 'This is only about this family. ' + (shared.every(function (item) { return item.b.kind === 'event'; }) ? 'The event stays on for everyone else.' : 'The dates stay on for everyone else.') : '');
    return '<div class="rb" id="rb">' + head + '<p>' + lead + '</p>' +
      (all || (shop.length && shop.length === list.length) ? '' : '<p class="meta">Only a part of the money goes back, so the booking stays unless you choose to cancel it.</p>') +
      list.map(function (item) {
        var b = item.b;
        return '<div class="rb-one"><p class="rb-who" id="rb-who-' + ctx.esc(b.id) + '"><strong>' + ctx.esc(title(b)) + '</strong><span>' + ctx.esc(where(b)) + '</span></p>' +
          (b.mayCancel ? '<div role="radiogroup" aria-labelledby="rb-who-' + ctx.esc(b.id) + '">' + pick(ctx, item, all, 'cancel', isShop(b) ? 'Cancel the pickup' : 'Cancel the booking') + (b.kind === 'party' && choiceOf(item, all) === 'cancel' ? timeHtml(ctx, item, cents) : '') + pick(ctx, item, all, 'keep', isShop(b) ? 'Keep the pickup' : 'Keep it on the schedule') + '</div>'
            : '<p class="note">' + ctx.esc((isShop(b) ? 'It stays on Orders. ' : 'It stays on the schedule. ') + b.why) + '</p>') + '</div>';
      }).join('') + (book.wrong ? '<p class="tx-said bad" id="rb-wrong" role="alert" tabindex="-1">' + ctx.esc(book.wrong) + '</p>' : '') + '</div>';
  }

  /** Why the refund cannot be sent yet, or ''. */
  function problem(mine, all) {
    if (!asks(mine) || mine.unsure || mine.sent) return '';
    var list = items(mine);
    var open = list.filter(function (item) { return !choiceOf(item, all); })[0];
    var time = list.filter(function (item) { return item.b.kind === 'party' && choiceOf(item, all) === 'cancel' && !item.time; })[0];
    mine.book.wrong = waiting(mine) ? (fromApp(mine.row) ? 'One moment. The order is still being looked up.' : 'One moment. The booking is still being looked up.')
      : open && isShop(open.b) ? 'Choose what happens to the pickup first. Nothing was given back.'
      : open ? 'Choose what happens to ' + (open.b.kind === 'party' ? whose(open.b) : first(open.b) + '’s booking') + ' first. Nothing was sent.'
        : time ? 'Choose what happens to the time of the party first. Nothing was sent.' : '';
    return mine.book.wrong;
  }
  /** Settles the choices for this request and says what the CRM remembers with the refund. */
  function sent(mine, all) {
    var out = {};
    if (!asks(mine) || mine.book.state !== 'ready') return out;
    items(mine).forEach(function (item) { item.goes = choiceOf(item, all); });
    var off = chosen(mine);
    var events = off.filter(function (item) { return item.b.kind === 'event'; }).map(function (item) { return item.b.id; });
    var party = off.filter(function (item) { return item.b.kind === 'party'; })[0];
    if (events.length) out.takesOff = events;
    if (party) out.cancelsParty = party.b.id;
    return out;
  }
  function chosen(mine) { return items(mine).filter(function (item) { return item.goes === 'cancel'; }); }
  /** "Riley comes off the list of Winter Camp. Morgan stays on the list." */
  function plan(mine) {
    return items(mine).map(function (item) {
      var b = item.b;
      if (isShop(b)) return item.goes !== 'cancel' ? first(b) + ' still picks up ' + b.what + '.' : 'The pickup of ' + b.what + ' is canceled.';
      if (item.goes !== 'cancel') return b.kind === 'party' ? upper(whose(b)) + ' stays on the calendar.' : first(b) + ' stays on the ' + (b.waitlisted ? 'waitlist' : 'list') + ' of ' + b.what + '.';
      return b.kind === 'party' ? upper(whose(b)) + ' is canceled, and the time ' + (item.time === 'open' ? 'opens for others.' : 'stays closed.') : first(b) + ' comes off the ' + (b.waitlisted ? 'waitlist' : 'list') + ' of ' + b.what + '.';
    }).join(' ');
  }
  /** Under an answer that says the money did not go back, or that nobody knows. */
  function untouched(mine, unknown) {
    var list = items(mine);
    if (!asks(mine) || !list.length) return '';
    if (!unknown || !chosen(mine).length) return 'Nothing about the ' + noun(mine) + ' changed.';
    var camp = list[0].b.kind === 'camp';
    // Nothing writes a note for a pickup, so the person is told where to cancel it.
    if (isShop(list[0].b)) return 'Nothing about the pickup changed. Your choice waits: ' + plan(mine) + ' If the money went back, cancel the pickup on Pro Shop, Orders.';
    return 'Nothing about the booking changed. Your choice waits: ' + plan(mine) + ' If the money went back, ' + (camp ? 'Camps asks about it under Needs a look.' : 'a note in Billing, under Payments to fix, says that the booking still has to be canceled.');
  }

  /* ---- After the refund ---- */

  var DROPPED = 'The CRM did not answer.';
  function fail(item, said) { item.state = 'failed'; item.said = said || DROPPED; }

  /** Runs what was chosen, one after the other. A booking that is off already counts as done. Never sends money. */
  function run(ctx, mine) {
    var todo = asks(mine) && mine.book.state === 'ready' ? items(mine).filter(function (item) { return item.state !== 'done' && (item.goes === 'cancel' || item.b.kind === 'camp' && item.b.mayCancel && !item.told); }) : [];
    if (!todo.length || mine.canceling) return Promise.resolve();
    mine.canceling = true;
    ctx.render();
    // A refund, or somebody else, may have changed the booking since the window opened.
    return ctx.api(path(mine)).then(function (res) {
      if (!res || !res.ok || !res.body || !Array.isArray(res.body.bookings)) {
        todo.forEach(function (item) { if (item.goes === 'cancel') fail(item, errorOf(res, '')); });
        return null;
      }
      return todo.reduce(function (before, item) {
        return before.then(function () {
          // A child who moved to another week has a new place there, for the same line of the payment.
          var now = res.body.bookings.filter(function (b) { return b.id === item.b.id || !!b.itemId && b.itemId === item.b.itemId; })[0];
          return one(ctx, mine, item, now);
        });
      }, Promise.resolve());
    }).then(function () {
      mine.canceling = false;
    });
  }

  function one(ctx, mine, item, now) {
    var cancels = item.goes === 'cancel';
    var b = item.b;
    if (!now) { if (cancels) { item.state = 'done'; item.already = true; changed(ctx, item); } return null; }
    // It is about another event or another day now, so the person looks before anything is canceled. A pickup is never moved.
    var moved = cancels && !isShop(b) && (now.when !== b.when || now.what !== b.what || (b.eventId && now.eventId !== b.eventId));
    item.b = now;
    if (moved) { changed(ctx, item); fail(item, (b.kind === 'party' ? 'The party was moved to ' + now.when : first(b) + ' was moved to ' + [now.what, now.when].filter(Boolean).join(', ')) + ' meanwhile. Press the button to cancel that one.'); return null; }
    if (cancels && !now.mayCancel) { fail(item, now.why); return null; }
    var job = !cancels ? ['/v1/goninja/spots/' + enc(now.id) + '/keep', { version: now.version, wentBackCents: now.wentBackCents }]
      : isShop(b) ? ['/v1/pro-shop/desk/status', { ids: [now.id], status: 'canceled', afterRefund: mine.row.paymentRef, note: reason(mine) }]
      : b.kind === 'event' ? ['/v1/events/' + enc(now.eventId) + '/registrations/' + enc(b.id) + '/cancel', {}]
        : b.kind === 'party' ? ['/v1/parties/bookings/' + enc(b.id) + '/cancel', { version: now.version, reason: reason(mine), oldTime: item.time, feeCents: null }]
          : ['/v1/goninja/spots/' + enc(now.id) + '/remove', { version: now.version, reason: reason(mine), giveBack: 'rule', saw: { cents: 0, credit: false } }];
    return ctx.api(job[0], { method: 'POST', body: job[1] }).then(function (res) {
      var body = (res && res.body) || {};
      if (!cancels) { item.told = !!(res && res.ok); return; }
      if (isShop(b)) {
        // Orders answers with the line as it is now. Picked up meanwhile: it was handed over, and nothing is canceled.
        var line = res && res.ok && Array.isArray(body.lines) ? body.lines[0] : null;
        if (line && line.status === 'canceled') { item.state = 'done'; item.already = !body.moved; item.body = body; changed(ctx, item); }
        else if (line && line.status === 'picked_up') { item.state = 'done'; item.already = true; changed(ctx, item); }
        else fail(item, errorOf(res, ''));
        return;
      }
      if (res && res.ok && body.persisted !== false) { item.state = 'done'; item.body = body; changed(ctx, item); return; }
      if (b.kind === 'event' && res && res.status === 404) { item.state = 'done'; item.already = true; changed(ctx, item); return; }
      if (b.kind === 'party' && res && body.error && body.error.code === 'canceled') { item.state = 'done'; item.already = true; changed(ctx, item); return; }
      fail(item, errorOf(res, ''));
    });
  }
  /** The history of a party or a camp wants a reason of 3 letters or more. */
  function reason(mine) { return ('Refunded: ' + (mine.sent ? mine.sent.reason : mine.reason)).slice(0, 200); }
  function changed(ctx, item) { if (ctx.bookingChanged) ctx.bookingChanged(item.b, item.body); }

  function failed(mine) { return items(mine).filter(function (item) { return item.state === 'failed'; }); }
  /** What became of each booking, in whole sentences. While the refund is not in the payment history yet (`unsaved`), no other amount is named beside it. */
  function results(ctx, mine) {
    if (!asks(mine) || mine.book.state === 'loading') return [];
    if (mine.book.state === 'error') return [fromApp(mine.row) ? 'The order did not load, so the pickup is still on Orders.' : 'The booking did not load, so it is still on the schedule.'];
    return items(mine).filter(function (item) { return item.state !== 'failed'; }).map(function (item) {
      var b = item.b;
      var body = item.body || {};
      var who = first(b);
      if (isShop(b)) {
        return item.goes !== 'cancel' ? who + ' still picks up ' + b.what + '.' : item.already ? b.what + ' was picked up or canceled already.'
          : 'The pickup of ' + b.what + ' is canceled.' + (b.onShelf ? ' It stays on the shelf to sell.' : '');
      }
      if (item.goes !== 'cancel') return b.kind === 'party' ? upper(whose(b)) + ' stays on the calendar, ' + b.when + '.' : who + ' stays on the ' + (b.waitlisted ? 'waitlist' : 'list') + ' of ' + b.what + '.' + (b.kind === 'camp' && !item.told ? ' Camps asks about it under Needs a look.' : '');
      if (item.already) return b.kind === 'party' ? upper(whose(b)) + ' was canceled already.' : who + ' was off the list of ' + b.what + ' already.';
      if (b.kind === 'party') {
        return upper(whose(b)) + ' is canceled. ' + (body.oldTimeNote || (item.time === 'open' ? 'The time is open for others.' : 'The time stays closed.')) + (!body.refundCents ? '' : mine.unsaved ? ' Parties says what still goes back by the rule.' : ' ' + ctx.money(body.refundCents) + ' more still goes back by the rule. Parties keeps it on its list.');
      }
      var kept = Number(body.keptCents) || 0;
      return who + ' is off the ' + (b.waitlisted ? 'waitlist' : 'list') + ' of ' + b.what + '.' + (b.waitlisted ? '' : ' The spot is open again.') + (kept ? ' ' + ctx.money(kept) + ' of what was paid is still at the school.' + (body.told ? ' A note about it is in Billing, under Payments to fix.' : '') : '');
    });
  }
  /** The money went back and a cancel did not work. Null when everything worked. */
  function trouble(mine) {
    var list = failed(mine);
    if (!list.length) return null;
    var camp = list[0].b.kind === 'camp';
    // Both read the payment history, so they wait for it.
    var later = mine.unsaved ? ' That comes once the refund is in the payment history.' : '';
    if (isShop(list[0].b)) {
      return {
        title: 'The money went back. The pickup is still on Orders.',
        text: list.map(function (item) { return item.b.what + ' for ' + first(item.b) + ' was not canceled. ' + item.said; }).join(' '),
        next: 'Try only the cancel again. It does not send any money. If you close this, cancel it on Pro Shop, Orders.',
        button: list.length > 1 ? 'Cancel the pickups' : 'Cancel the pickup',
      };
    }
    return {
      title: 'The money went back. The booking is still on the schedule.',
      text: list.map(function (item) { return (item.b.kind === 'party' ? upper(whose(item.b)) + ' was not canceled. ' : first(item.b) + ' is still on the ' + (item.b.waitlisted ? 'waitlist' : 'list') + ' of ' + item.b.what + '. ') + item.said; }).join(' '),
      next: 'Try only the cancel again. It does not send any money. ' + (camp ? 'If you close this, Camps asks about it under Needs a look.' : 'If you close this, a note in Billing, under Payments to fix, says that it still has to be canceled.') + later,
      button: list.length > 1 ? 'Cancel the bookings' : 'Cancel the booking',
    };
  }

  function handle(act, el, ctx, mine) {
    if (!/^rb-/.test(act)) return false;
    if (mine.busy || mine.canceling || !mine.book) return true;
    if (act === 'rb-again') { look(ctx, mine); ctx.render(); return true; }
    var item = mine.book.items.filter(function (one) { return one.b.id === el.getAttribute('data-id'); })[0];
    if (!item || mine.unsure || mine.step !== 'confirm') return true;
    var to = el.getAttribute('data-to');
    if (act === 'rb-choice') item.choice = to === 'cancel' ? 'cancel' : 'keep';
    if (act === 'rb-time') item.time = to === 'open' ? 'open' : 'closed';
    mine.book.wrong = '';
    ctx.render();
    return true;
  }

  root.CrmRefundBooking = {
    mayBe: mayBe, look: look, asks: asks, waiting: waiting, askHtml: askHtml, problem: problem, sent: sent, untouched: untouched, run: run, results: results, trouble: trouble, handle: handle,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
