/* Public event page. Sample data only. Nothing is charged and nothing is saved. */
(function () {
  var rules = window.CrmRules;
  var data = window.CRM_PREVIEW;
  var params = new URLSearchParams(location.search);
  var slug = (params.get('slug') || 'parents-night-out-2026-12-04').toLowerCase();
  var asMember = params.get('as') === 'member';
  var MEMBER = {
    guardianName: 'Jordan Sample',
    childName: 'Riley Sample',
    childAge: '8',
    email: 'jordan.sample@example.test',
    program: 'taekwondo',
  };
  var ui = { step: 'detail', waiver: false, promo: '', error: '', result: null, extra: 0 };
  var app = document.getElementById('app');

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function event() {
    return rules.studioEvents().filter(function (row) { return row.slug === slug; })[0] || null;
  }

  function place(id) {
    return (data.schools || []).filter(function (row) { return row.id === id; })[0] || { name: id || '', brand: '' };
  }

  function schoolName(id) {
    var row = place(id);
    if (!row.name) return id || '';
    return row.brand && row.name.indexOf(row.brand) !== 0 ? row.brand + ' ' + row.name : row.name;
  }

  function today() {
    return rules.chicagoToday();
  }

  function buyer() {
    return asMember ? 'member' : 'guest';
  }

  function priceCents(row) {
    return asMember ? row.memberPriceCents : row.nonMemberPriceCents;
  }

  function spots(row) {
    return Math.max(0, (Number(row.capacity) || 0) - (Number(row.registered) || 0) - ui.extra);
  }

  function windowState(row) {
    var on = today();
    if (on < row.registrationOpensOn) return 'Registration opens ' + rules.prettyDate(row.registrationOpensOn) + '.';
    if (on > row.registrationClosesOn) return 'Registration is closed.';
    return '';
  }

  function eligible(row) {
    if (!row.eligiblePrograms || !row.eligiblePrograms.length) return true;
    return asMember && row.eligiblePrograms.indexOf(MEMBER.program) >= 0;
  }

  function ics(row) {
    var stamp = row.date.replace(/-/g, '');
    var hm = String(row.time || '09:00').replace(':', '');
    var endMin = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(2)) + 90;
    var endH = String(Math.floor(endMin / 60)).padStart(2, '0');
    var endM = String(endMin % 60).padStart(2, '0');
    var endDay = String(row.endDate || row.date).replace(/-/g, '');
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//LVLUP//Event preview//EN',
      'BEGIN:VEVENT',
      'UID:' + row.slug + '@lvlupma.com',
      'DTSTART;TZID=America/Chicago:' + stamp + 'T' + hm + '00',
      'DTEND;TZID=America/Chicago:' + endDay + 'T' + endH + endM + '00',
      'SUMMARY:' + row.title.replace(/[,;\\]/g, ' '),
      'LOCATION:' + schoolName(row.locationId).replace(/[,;\\]/g, ' '),
      'DESCRIPTION:Preview booking. Nothing was charged.',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
  }

  function when(row) {
    var text = rules.prettyDate(row.date);
    if (row.endDate && row.endDate !== row.date) text += ' – ' + rules.prettyDate(row.endDate);
    return text + ' · ' + rules.prettyTime(row.time);
  }

  function priceLine(row) {
    var guest = rules.priceLabel(row.nonMemberPriceCents);
    var member = rules.priceLabel(row.memberPriceCents);
    if (guest === 'Included' && member === 'Included') return 'Included';
    if (asMember) return member === 'Included' ? 'Included' : member;
    if (member === 'Included' && guest !== 'Included') return guest + ' · Included for members';
    return guest;
  }

  function detail(row) {
    var left = spots(row);
    var closed = windowState(row);
    var membersOnly = row.audience === 'members' && !asMember;
    var blocked = !eligible(row);
    var label = left === 0 ? 'Join the waitlist' : 'Book';
    var action = membersOnly ? '<button type="button" class="big primary" data-act="as-member">Continue as a member</button><p class="quiet">This event is for members. The preview signs in Riley Sample. Nothing is charged.</p>'
      : (blocked ? '<p class="note">This event is for selected programs.</p>'
        : '<button type="button" class="big primary" data-act="book"' + (closed ? ' disabled' : '') + '>' + label + '</button>');
    return rules.eventBannerMedia(row, esc, function (id) { return place(id).name || id; }) +
      '<div class="event-body"><p class="kicker">' + esc(row.type) + '</p><h1>' + esc(row.title) + '</h1>' +
      '<p class="when">' + esc(when(row)) + '</p>' +
      '<p class="where">' + esc(schoolName(row.locationId)) + '</p>' +
      '<p class="price">' + esc(priceLine(row)) + '</p>' +
      '<p class="spots">' + (left === 0 ? 'Full' : left + ' spots left') + '</p>' +
      '<p class="blurb">' + esc(row.blurb || '') + '</p>' +
      (closed ? '<p class="note">' + esc(closed) + '</p>' : '') +
      action +
      '<p class="quiet">Preview only. Booking moves here on January 1, 2027. Nothing was charged.</p></div>';
  }

  function form(row) {
    var quote = rules.quoteEventPrice(row, 'new_customer', ui.promo);
    var waiver = row.waiverRequired
      ? '<label class="check"><input id="waiver" type="checkbox"' + (ui.waiver ? ' checked' : '') + '> I agree to the event waiver</label>'
      : '';
    return '<div class="event-body"><button type="button" class="text" data-act="back">Back</button><h1>Book</h1>' +
      '<p class="when">' + esc(row.title) + '</p>' +
      '<label>Parent name<input id="guardian" autocomplete="name" value="' + esc(ui.guardian || '') + '"></label>' +
      '<label>Child name<input id="child" autocomplete="off" value="' + esc(ui.child || '') + '"></label>' +
      '<label>Child age<input id="age" inputmode="numeric" value="' + esc(ui.age || '') + '"></label>' +
      '<label>Email<input id="email" type="email" autocomplete="email" value="' + esc(ui.email || '') + '"></label>' +
      '<label>Promo code<input id="promo" value="' + esc(ui.promo) + '" placeholder="' + esc(row.promoCode || '') + '" autocomplete="off"></label>' +
      waiver +
      (quote.error ? '<p class="note">' + esc(quote.error) + '</p>' : '') +
      (ui.error ? '<p class="note">' + esc(ui.error) + '</p>' : '') +
      '<p class="price">' + esc(quote.error ? rules.priceLabel(priceCents(row)) : rules.priceLabel(quote.dueCents)) + '</p>' +
      '<button type="button" class="big primary" data-act="guest-next">' + (quote.dueCents > 0 ? 'Continue' : (spots(row) === 0 ? 'Join the waitlist' : 'Confirm')) + '</button></div>';
  }

  function pay(row) {
    var quote = rules.quoteEventPrice(row, buyer() === 'member' ? 'member' : 'new_customer', ui.promo);
    return '<div class="event-body"><button type="button" class="text" data-act="back">Back</button><h1>Sandbox payment</h1>' +
      '<p>This uses the sandbox payment path. No card number is collected. Nothing is charged.</p>' +
      '<p class="price">' + esc(rules.priceLabel(quote.dueCents)) + '</p>' +
      '<button type="button" class="big primary" data-act="pay">Confirm sandbox payment</button></div>';
  }

  function confirm(row) {
    var result = ui.result;
    return '<div class="event-body"><p class="kicker">Confirmed</p><h1>' + esc(result.status === 'waitlisted' ? 'You’re on the waitlist' : 'You’re booked') + '</h1>' +
      '<p class="when">' + esc(row.title) + '</p><p>' + esc(when(row)) + '</p>' +
      '<p class="where">' + esc(schoolName(row.locationId)) + '</p>' +
      '<p>' + esc(result.childName) + ' · ' + esc(result.priceLabel) + '</p>' +
      '<p class="quiet">Preview only. This does not hold a live spot. Nothing was charged.</p>' +
      '<button type="button" class="big primary" data-act="calendar">Add to calendar</button>' +
      '<button type="button" class="big" data-act="reset">Back to the event</button></div>';
  }

  function memberConfirm(row) {
    var quote = rules.quoteEventPrice(row, 'member', ui.promo);
    var left = spots(row);
    return '<div class="event-body"><button type="button" class="text" data-act="back">Back</button><h1>Confirm</h1>' +
      '<p>' + esc(MEMBER.guardianName) + ' · ' + esc(MEMBER.childName) + ', age ' + esc(MEMBER.childAge) + '</p>' +
      '<p class="meta">' + esc(MEMBER.email) + '</p>' +
      '<p class="when">' + esc(row.title) + ' · ' + esc(when(row)) + '</p>' +
      '<p class="where">' + esc(schoolName(row.locationId)) + '</p>' +
      (row.waiverRequired ? '<label class="check"><input id="waiver" type="checkbox"' + (ui.waiver ? ' checked' : '') + '> I agree to the event waiver</label>' : '') +
      (ui.error ? '<p class="note">' + esc(ui.error) + '</p>' : '') +
      '<p class="price">' + esc(rules.priceLabel(quote.dueCents)) + '</p>' +
      '<button type="button" class="big primary" data-act="member-confirm">' + (quote.dueCents > 0 ? 'Confirm sandbox payment' : (left === 0 ? 'Join the waitlist' : 'Confirm')) + '</button></div>';
  }

  function render() {
    var row = event();
    if (!row) {
      app.innerHTML = '<div class="event-body"><h1>Event not found</h1><p>Check the link and try again.</p></div>';
      return;
    }
    document.title = row.title;
    var body = ui.step === 'form' ? form(row)
      : ui.step === 'pay' ? pay(row)
        : ui.step === 'member' ? memberConfirm(row)
          : ui.step === 'done' ? confirm(row)
            : detail(row);
    app.innerHTML = '<article class="event-page" data-step="' + ui.step + '">' + body + '</article>';
  }

  function readGuest() {
    ui.guardian = (document.getElementById('guardian') || {}).value || '';
    ui.child = (document.getElementById('child') || {}).value || '';
    ui.age = (document.getElementById('age') || {}).value || '';
    ui.email = (document.getElementById('email') || {}).value || '';
    ui.promo = ((document.getElementById('promo') || {}).value || '').trim();
    var box = document.getElementById('waiver');
    if (box) ui.waiver = box.checked;
  }

  function finish(row, who, quote) {
    var left = spots(row);
    ui.result = {
      status: left === 0 ? 'waitlisted' : 'registered',
      childName: who.childName,
      priceLabel: rules.priceLabel(quote.dueCents),
    };
    if (left > 0) ui.extra += 1;
    ui.step = 'done';
    ui.error = '';
    render();
  }

  app.addEventListener('click', function (evt) {
    var el = evt.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    var row = event();
    if (!row) return;
    if (act === 'back' || act === 'reset') { ui.step = 'detail'; ui.error = ''; render(); return; }
    if (act === 'as-member') {
      asMember = true;
      ui.step = 'detail';
      render();
      return;
    }
    if (act === 'book') {
      if (windowState(row) || !eligible(row)) return;
      ui.promo = '';
      ui.error = '';
      ui.step = asMember ? 'member' : 'form';
      render();
      return;
    }
    if (act === 'guest-next') {
      readGuest();
      ui.error = '';
      if (ui.guardian.trim().length < 2 || ui.child.trim().length < 2) { ui.error = 'Add the parent and child names.'; render(); return; }
      if (!/^\d{1,2}$/.test(ui.age.trim()) || Number(ui.age) < 3 || Number(ui.age) > 17) { ui.error = 'Add the child’s age.'; render(); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ui.email.trim())) { ui.error = 'Add an email address.'; render(); return; }
      if (row.waiverRequired && !ui.waiver) { ui.error = 'Check the waiver to continue.'; render(); return; }
      var quote = rules.quoteEventPrice(row, 'new_customer', ui.promo);
      if (quote.error) { ui.error = quote.error; render(); return; }
      if (quote.dueCents > 0) { ui.step = 'pay'; render(); return; }
      finish(row, { childName: ui.child.trim() }, quote);
      return;
    }
    if (act === 'pay') {
      var paid = rules.quoteEventPrice(row, asMember ? 'member' : 'new_customer', ui.promo);
      finish(row, { childName: asMember ? MEMBER.childName : ui.child.trim() }, paid);
      return;
    }
    if (act === 'member-confirm') {
      var box = document.getElementById('waiver');
      if (box) ui.waiver = box.checked;
      if (row.waiverRequired && !ui.waiver) { ui.error = 'Check the waiver to continue.'; render(); return; }
      var memberQuote = rules.quoteEventPrice(row, 'member', '');
      finish(row, MEMBER, memberQuote);
      return;
    }
    if (act === 'calendar') {
      var file = new Blob([ics(row)], { type: 'text/calendar' });
      var link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = row.slug + '.ics';
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
  });

  app.addEventListener('change', function (evt) {
    if (evt.target.id === 'promo' && ui.step === 'form') {
      readGuest();
      render();
    }
    if (evt.target.id === 'waiver') ui.waiver = evt.target.checked;
  });

  render();
})();
