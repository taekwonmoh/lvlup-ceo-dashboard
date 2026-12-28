/*
 * Public event page. Renders the LIVE persisted event from the public API
 * (GET /v1/public/events/:slug) — real price tiers, member-vs-guest paths,
 * promo-code pricing through the discount engine (POST .../quote), capacity /
 * spots-left, and the per-event availability DISPLAY mode. The sample shows only
 * when there is no API base; a missing or draft event says it is not open.
 *
 * Nothing in this file charges a card. When the school takes payment online, a paid event
 * opens event-pay.js, which does.
 *
 * API base: window.CRM_API_BASE or ?api=<origin>. The page the school shares,
 * staff.lvlupma.com with a ?slug=, reads the live CRM. Static preview demo knobs
 * (sample path only): ?tiers=1 shows sample tiers; ?spots=precise|half|limited|none
 * drives the availability display so each mode can be seen without a server.
 */
(function () {
  var rules = window.CrmRules;
  var data = window.CRM_PREVIEW;
  var params = new URLSearchParams(location.search);
  var slug = (params.get('slug') || 'parents-night-out-2026-12-04').toLowerCase();
  var shared = location.hostname === 'staff.lvlupma.com' && !!params.get('slug') && !params.get('api');
  var apiBase = (window.CRM_API_BASE || params.get('api') || (shared ? 'https://lvlup-crm-api-prod.mike-moh.workers.dev' : '')).replace(/\/$/, '');
  var demoSpots = params.get('spots');
  var demoTiers = params.get('tiers') === '1';
  var demoFields = params.get('fields') === '1';
  var SAMPLE_CUSTOM_FIELDS = [
    { key: 'division', label: 'Division', type: 'select', required: true, options: ['Tigers', 'Recreation', 'Champion'] },
    { key: 'dob', label: 'Birthdate', type: 'date', required: false, options: [] },
    { key: 'notes', label: 'Anything we should know?', type: 'text', required: false, options: [] },
  ];
  var asMember = params.get('as') === 'member';
  var MEMBER = {
    guardianName: 'Jordan Sample',
    childName: 'Riley Sample',
    childAge: '8',
    email: 'jordan.sample@example.test',
    program: 'taekwondo',
  };
  var ui = { kids: [{ name: '', age: '' }], step: 'detail', waiver: false, promo: '', error: '', result: null, results: null, extra: 0, tierId: '', dueCents: null, quoteError: '', memberPick: {} };
  var app = document.getElementById('app');
  var model = null;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  var TYPE_LABELS = {
    summer_camp: 'Summer Camp', camp: 'Camp', pno: "Parents' Night Out", belt_test: 'Belt test',
    clinic: 'Clinic', tournament: 'Tournament', party: 'Party', seminar: 'Seminar', other: 'Other',
  };

  function place(id) {
    return (data.schools || []).filter(function (row) { return row.id === id; })[0] || { name: id || '', brand: '' };
  }
  function schoolName(id) {
    if (!id) return 'All schools';
    var row = place(id);
    if (!row.name) return id || '';
    return row.brand && row.name.indexOf(row.brand) !== 0 ? row.brand + ' ' + row.name : row.name;
  }
  function today() { return rules.chicagoToday(); }
  function textSchool(m) { return window.CrmEventPay ? window.CrmEventPay.textSchool(m && m.locationId) : 'ask your school'; }
  function kidWay(m) { return { pre: '', act: 'data-act', name: 'Child name', age: 'Child age', max: m.maxChildren || 1 }; }
  function isMember() { return asMember && !(model && model.live); }

  // The four availability DISPLAY modes (mirror of the server). Display only —
  // enforcement always uses the true spots-left.
  function availText(mode, left, hasCapacity) {
    if (!hasCapacity) return '';
    if (mode === 'none') return '';
    if (left <= 0) return 'Sold out';
    if (mode === 'limited') return 'Limited space available';
    if (mode === 'half') {
      if (left <= 2) return 'Limited space available';
      var shown = Math.floor(left / 2);
      return shown === 1 ? '1 spot left' : shown + ' spots left';
    }
    return left === 1 ? '1 spot left' : left + ' spots left';
  }

  function sampleTiers(row) {
    var guest = Number(row.nonMemberPriceCents) || 0;
    var member = Number(row.memberPriceCents) || 0;
    return [
      { id: 'early', name: 'Early bird', amountCents: guest ? Math.round(guest * 0.85) : 9900, memberOnly: false },
      { id: 'regular', name: 'Regular', amountCents: guest || 12900, memberOnly: false },
      { id: 'comp', name: 'Competitor (members)', amountCents: member ? Math.round(member * 0.8) : 7900, memberOnly: true },
    ];
  }

  function buildSampleModel(row) {
    return {
      live: false, slug: row.slug, title: row.title, type: row.type, eventType: row.eventType,
      date: row.date, endDate: row.endDate, time: row.time, locationId: row.locationId, brand: row.brand,
      blurb: row.blurb, memberPriceCents: row.memberPriceCents, nonMemberPriceCents: row.nonMemberPriceCents,
      capacity: row.capacity, registered: row.registered, audience: row.audience, waiverRequired: row.waiverRequired,
      registrationOpensOn: row.registrationOpensOn, registrationClosesOn: row.registrationClosesOn,
      promoCode: row.promoCode, eligiblePrograms: row.eligiblePrograms || [],
      spotsDisplay: demoSpots || 'precise', tiers: demoTiers ? sampleTiers(row) : [],
      customFields: demoFields ? SAMPLE_CUSTOM_FIELDS : [],
      publicUrl: row.publicUrl || rules.publicEventUrl(row.brand, row.slug),
    };
  }

  function buildLiveModel(ev) {
    return {
      live: true, slug: ev.slug, title: ev.name, type: TYPE_LABELS[ev.eventType] || 'Event', eventType: ev.eventType,
      date: ev.startsOn || '', endDate: ev.endsOn || ev.startsOn || '', time: ev.startTime || '', endTime: ev.endTime || '',
      // The school decides the look, not the brand column: some Go Ninja events were saved as LVLUP.
      locationId: ev.locationId, brand: ev.locationId ? (String(ev.locationId).indexOf('goninja') === 0 ? 'goninja' : 'lvlup') : ev.brand, blurb: ev.description || '',
      photo: /^https:\/\/[^\s"'<>]+$/.test(ev.photoUrl || '') ? ev.photoUrl : '',
      memberPriceCents: Number(ev.memberPriceCents) || 0, nonMemberPriceCents: Number(ev.nonMemberPriceCents) || 0,
      // No price is not a free event. The server refuses a sign-up, so there is no button either.
      priceSet: ev.priceSet !== false,
      capacity: ev.capacity, registered: ev.registered,
      audience: ev.audience === 'members' ? 'members' : 'public', waiverRequired: false,
      registrationOpensOn: ev.registrationOpensOn || '2000-01-01', registrationClosesOn: ev.registrationClosesOn || '2999-12-31',
      promoCode: '', eligiblePrograms: [],
      spotsDisplay: ev.spotsDisplay || 'precise',
      tiers: (ev.tiers || []).map(function (t) { return { id: t.id, name: t.name, amountCents: t.amountCents, memberOnly: t.memberOnly === true }; }),
      customFields: (ev.customFields || []).map(function (f) { return { key: f.key, label: f.label, type: f.type, required: f.required === true, options: f.options || [] }; }),
      publicUrl: ev.publicUrl, maxChildren: Number(ev.maxChildren) || 1,
      tournament: ev.tournament || null,
      payOnline: !!(ev.payment && ev.payment.online) && !!window.CrmEventPay && window.CrmEventPay.trusted(apiBase),
    };
  }

  function sampleModel() {
    var row = rules.studioEvents().filter(function (r) { return r.slug === slug; })[0];
    return row ? buildSampleModel(row) : null;
  }

  function hasCapacity(m) { return m && m.capacity != null && m.capacity !== ''; }
  function spots(m) { return Math.max(0, (Number(m.capacity) || 0) - (Number(m.registered) || 0) - ui.extra); }
  function tiersForBuyer(m) { return (m.tiers || []).filter(function (t) { return isMember() || !t.memberOnly; }); }

  function basePriceCents(m) {
    if (ui.tierId) {
      var tier = (m.tiers || []).filter(function (t) { return t.id === ui.tierId; })[0];
      if (tier) return tier.amountCents;
    }
    return isMember() ? m.memberPriceCents : m.nonMemberPriceCents;
  }

  function applyCodeSample(base, code, eventType) {
    var raw = String(code || '').trim().toUpperCase();
    if (!raw) return { dueCents: base, discountCents: 0, error: '' };
    if (raw !== 'CAMP10') return { dueCents: base, discountCents: 0, error: 'Unknown code ' + raw };
    if (eventType !== 'summer_camp') return { dueCents: base, discountCents: 0, error: 'CAMP10 does not apply to this booking' };
    var d = Math.round(base * 10 / 100);
    return { dueCents: base - d, discountCents: d, error: '' };
  }

  // Price the current selection. Live → the server quote (discount engine);
  // sample → the local CAMP10 preview on the chosen base. Async; re-renders.
  function recompute() {
    if (!model) return;
    var base = basePriceCents(model);
    if (model.live && apiBase) {
      var body = { buyer: isMember() ? 'member' : 'guest', tierId: ui.tierId || null, code: ui.promo || null, on: today() };
      fetch(apiBase + '/v1/public/events/' + encodeURIComponent(slug) + '/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
        if (j && j.quote) { ui.dueCents = j.quote.totalCents; ui.quoteError = ''; }
        else { ui.dueCents = base; ui.quoteError = ''; }
        render();
      }).catch(function () { ui.dueCents = base; render(); });
      ui.dueCents = base; // optimistic until the quote returns
      return;
    }
    var q = applyCodeSample(base, ui.promo, model.eventType);
    ui.dueCents = q.dueCents;
    ui.quoteError = q.error;
  }

  function when(m) {
    if (!m.date) return 'Date to be announced';
    var text = rules.prettyDate(m.date);
    if (m.endDate && m.endDate !== m.date) text += ' – ' + rules.prettyDate(m.endDate);
    return text + ' · ' + (m.time ? rules.prettyTime(m.time) : 'Time to be announced');
  }

  function dueLabel(m) {
    var cents = ui.dueCents == null ? basePriceCents(m) : ui.dueCents;
    return !cents && !isMember() ? 'Free' : rules.priceLabel(cents);
  }

  /** The price options someone on this page could pick. For a members event, the ones members see. */
  function pageOptions(m) { return m.audience === 'members' ? m.tiers || [] : tiersForBuyer(m); }

  function costs(m) {
    var options = pageOptions(m);
    return options.length ? options.some(function (t) { return t.amountCents > 0; }) : basePriceCents(m) > 0;
  }

  function priceLine(m) {
    if (m.tournament && m.tournament.ataSite) return 'Register on the ATA site';
    if (m.live && !m.priceSet) return 'Sign-up opens soon';
    var options = m.live ? pageOptions(m) : [];
    if (options.length) {
      var prices = options.map(function (t) { return Number(t.amountCents) || 0; });
      var low = Math.min.apply(null, prices);
      var high = Math.max.apply(null, prices);
      if (!high) return 'Free';
      return low === high ? rules.priceLabel(high) : low ? 'From ' + rules.priceLabel(low) : 'Free to ' + rules.priceLabel(high);
    }
    if (m.live && m.audience === 'members') return m.memberPriceCents ? rules.priceLabel(m.memberPriceCents) : 'Free';
    // What somebody pays depends on the group and the events.
    if (m.tournament && m.nonMemberPriceCents) return 'From ' + rules.priceLabel(m.nonMemberPriceCents);
    var guest = rules.priceLabel(m.nonMemberPriceCents);
    var member = rules.priceLabel(m.memberPriceCents);
    if (guest === 'Included' && member === 'Included') return 'Free';
    if (isMember()) return member === 'Included' ? 'Included' : member;
    if (member === 'Included' && guest !== 'Included') return guest + ' · Included for members';
    return guest;
  }

  function tierPicker(m) {
    var tiers = tiersForBuyer(m);
    if (!tiers.length) return '';
    return '<label>Price option<select id="tier">' +
      '<option value=""' + (ui.tierId ? '' : ' selected') + '>' + esc(m.live ? 'Choose…' : isMember() ? rules.priceLabel(m.memberPriceCents) + ' (member)' : rules.priceLabel(m.nonMemberPriceCents) + ' (standard)') + '</option>' +
      tiers.map(function (t) {
        return '<option value="' + esc(t.id) + '"' + (ui.tierId === t.id ? ' selected' : '') + '>' + esc(t.name + ' · ' + rules.priceLabel(t.amountCents)) + (t.memberOnly ? ' (members)' : '') + '</option>';
      }).join('') + '</select></label>';
  }

  function windowState(m) {
    var on = today();
    if (on < m.registrationOpensOn) return 'Registration opens ' + rules.prettyDate(m.registrationOpensOn) + '.';
    if (on > m.registrationClosesOn) return 'Registration is closed.';
    return '';
  }
  function eligible(m) {
    if (!m.eligiblePrograms || !m.eligiblePrograms.length) return true;
    return isMember() && m.eligiblePrograms.indexOf(MEMBER.program) >= 0;
  }

  function availabilityHtml(m) {
    var text = availText(m.spotsDisplay, spots(m), hasCapacity(m));
    return text ? '<p class="spots">' + esc(text) + '</p>' : '';
  }

  function ics(m) {
    var stamp = String(m.date).replace(/-/g, '');
    var lastDay = String(m.endDate || m.date);
    var times;
    if (m.time) {
      var hm = String(m.time).slice(0, 5).replace(':', '');
      // No end time saved: block an hour and a half, never past midnight.
      var endMin = Math.min(Number(hm.slice(0, 2)) * 60 + Number(hm.slice(2)) + 90, 23 * 60 + 59);
      var endHm = m.endTime ? String(m.endTime).slice(0, 5).replace(':', '') : String(Math.floor(endMin / 60)).padStart(2, '0') + String(endMin % 60).padStart(2, '0');
      times = ['DTSTART;TZID=America/Chicago:' + stamp + 'T' + hm + '00', 'DTEND;TZID=America/Chicago:' + lastDay.replace(/-/g, '') + 'T' + endHm + '00'];
    } else {
      // No start time yet, so it is an all-day entry. The end day in a calendar file is the day after.
      times = ['DTSTART;VALUE=DATE:' + stamp, 'DTEND;VALUE=DATE:' + new Date(Date.parse(lastDay + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10).replace(/-/g, '')];
    }
    return [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//' + (m.brand === 'goninja' ? 'Go Ninja' : 'LVLUP') + '//Event preview//EN', 'BEGIN:VEVENT',
      'UID:' + m.slug + (m.brand === 'goninja' ? '@goninja.net' : '@lvlupma.com'),
      times[0],
      times[1],
      'SUMMARY:' + String(m.title).replace(/[,;\\]/g, ' '),
      'LOCATION:' + schoolName(m.locationId).replace(/[,;\\]/g, ' '),
      m.live ? 'DESCRIPTION:' + (m.brand === 'goninja' ? '' : String(m.publicUrl || '')) : 'DESCRIPTION:Preview booking. Nothing was charged.',
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n');
  }

  function detail(m) {
    var left = spots(m);
    var full = hasCapacity(m) && left === 0;
    var closed = windowState(m);
    var membersOnly = m.audience === 'members' && !isMember();
    var blocked = !eligible(m);
    var label = full ? 'Join the waitlist' : (isMember() ? 'Book as member' : 'Book');
    var fee = m.live && !m.payOnline && costs(m);
    var ata = m.tournament && m.tournament.ataSite;
    var action = ata ? '<p class="note">This tournament is out of our region. Register for it on the ATA site. LVLUP does not take the sign-up or the payment.</p>'
      : m.live && !m.priceSet ? '<p class="note">The price is not set yet, so nobody can sign up here today. Check back soon, or ' + textSchool(m) + '.</p>'
      : m.payOnline ? '<button type="button" class="big primary" data-act="' + (full ? 'book' : 'pay-live') + '"' + (closed ? ' disabled' : '') + '>' + (full ? 'Join the waitlist' : 'Sign up and pay') + '</button>' +
        '<p class="quiet">' + (full ? 'The waitlist is free. Nothing is charged. ' : '') + 'Members sign up in the member app.</p>'
      : m.tournament && !m.tournament.visitors ? '<p class="note">This tournament is for LVLUP students. Sign up in the member app.</p>'
      : m.live && membersOnly ? '<p class="note">This event is for members. Sign up in the member app.</p>'
      : fee ? '<p class="note">To sign up and pay for this event, ' + textSchool(m) + '.</p>'
      : membersOnly
      ? '<button type="button" class="big primary" data-act="as-member">Sign in as a member</button><p class="quiet">This event is for members. The preview signs in Riley Sample. Nothing is charged.</p>'
      : (blocked ? '<p class="note">This event is for selected programs.</p>'
        : '<button type="button" class="big primary" data-act="book"' + (closed ? ' disabled' : '') + '>' + label + '</button>' + (m.live ? '<p class="quiet">Members sign up in the member app.</p>' :
          '<div class="buyer-switch">' +
            (isMember()
              ? '<button type="button" class="text" data-act="as-guest">Continue as guest instead</button>'
              : '<button type="button" class="text" data-act="as-member">Sign in as a member for member pricing</button>') +
          '</div>'));
    var banner = rules.eventBannerMedia(m, esc, function (id) { return place(id).name || id; });
    return (m.photo ? '<div class="own-photo">' + banner + '</div>' : banner) +
      '<div class="event-body"><p class="kicker">' + esc(m.type) + '</p><h1>' + esc(m.title) + '</h1>' +
      '<p class="when">' + esc(when(m)) + '</p>' +
      '<p class="where">' + esc(schoolName(m.locationId)) + '</p>' +
      '<p class="price">' + esc(priceLine(m)) + '</p>' +
      availabilityHtml(m) +
      '<p class="blurb">' + esc(m.blurb || '') + '</p>' +
      (closed ? '<p class="note">' + esc(closed) + '</p>' : '') +
      (ui.error ? '<p class="note" role="alert">' + esc(ui.error) + '</p>' : '') +
      action +
      (m.live ? '' : '<p class="quiet">Preview only. Booking moves here on January 1, 2027. Nothing was charged.</p>') + '</div>';
  }

  // SmartPages custom registration fields (the event's custom_fields schema). Rendered on
  // the public page; answers are read into ui.cfData and validated server-side.
  function customFieldsHtml(m) {
    var fields = m.customFields || [];
    if (!fields.length) return '';
    ui.cfData = ui.cfData || {};
    return '<div class="cf-fields">' + fields.map(function (f) {
      var val = ui.cfData[f.key] || '';
      var req = f.required ? ' <span class="req">*</span>' : '';
      var input;
      if (f.type === 'select') {
        input = '<select id="cf_' + esc(f.key) + '" data-act="cf-field" data-key="' + esc(f.key) + '"><option value="">Choose…</option>' +
          (f.options || []).map(function (o) { return '<option' + (val === o ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select>';
      } else if (f.type === 'date') {
        input = '<input id="cf_' + esc(f.key) + '" type="date" data-act="cf-field" data-key="' + esc(f.key) + '" value="' + esc(val) + '">';
      } else if (f.type === 'number') {
        input = '<input id="cf_' + esc(f.key) + '" inputmode="numeric" data-act="cf-field" data-key="' + esc(f.key) + '" value="' + esc(val) + '">';
      } else {
        input = '<input id="cf_' + esc(f.key) + '" data-act="cf-field" data-key="' + esc(f.key) + '" value="' + esc(val) + '">';
      }
      return '<label>' + esc(f.label) + req + input + '</label>';
    }).join('') + '</div>';
  }
  function readCustomFieldInputs() {
    ui.cfData = ui.cfData || {};
    Array.prototype.forEach.call(document.querySelectorAll('[data-act="cf-field"]'), function (el) {
      ui.cfData[el.getAttribute('data-key')] = el.value || '';
    });
  }
  // The label of the first required custom field left blank, or '' when all are filled.
  function cfMissing(m) {
    var fields = m.customFields || [];
    ui.cfData = ui.cfData || {};
    for (var i = 0; i < fields.length; i++) {
      if (fields[i].required && !String(ui.cfData[fields[i].key] || '').trim()) return fields[i].label;
    }
    return '';
  }

  function form(m) {
    var waiver = m.waiverRequired
      ? '<label class="check"><input id="waiver" type="checkbox"' + (ui.waiver ? ' checked' : '') + '> I agree to the event waiver</label>'
      : '';
    return '<div class="event-body"><button type="button" class="text" data-act="back">Back</button><h1>' + (m.payOnline ? 'Join the waitlist' : 'Book') + '</h1>' +
      '<p class="when">' + esc(m.title) + '</p>' +
      (m.live ? '' : '<p class="quiet">Booking as a guest. ' + esc(isMember() ? '' : 'Members: use “Sign in as a member” for member pricing.') + '</p>') +
      (m.payOnline ? '<p>This is free. Nothing is charged. The school will contact you if a spot opens.</p>' : tierPicker(m)) +
      '<label>Your name<input id="guardian" autocomplete="name" value="' + esc(ui.guardian || '') + '"></label>' +
      window.CrmEventPay.kidRows(ui.kids, kidWay(m)) +
      '<label>Email<input id="email" type="email" autocomplete="email" value="' + esc(ui.email || '') + '"></label>' +
      customFieldsHtml(m) +
      (m.payOnline ? '' : '<label>Promo code<input id="promo" value="' + esc(ui.promo) + '" placeholder="' + esc(m.promoCode || '') + '" autocomplete="off"></label>') +
      waiver +
      (ui.quoteError ? '<p class="note">' + esc(ui.quoteError) + '</p>' : '') +
      (ui.error ? '<p class="note">' + esc(ui.error) + '</p>' : '') +
      (m.payOnline ? '' : '<p class="price">' + esc(dueLabel(m)) + '</p>') +
      '<button type="button" class="big primary" data-act="guest-next">' + (m.payOnline ? 'Join the waitlist' : (ui.dueCents || basePriceCents(m)) > 0 ? 'Continue' : (spots(m) === 0 && hasCapacity(m) ? 'Join the waitlist' : 'Confirm')) + '</button></div>';
  }

  // The sample family's students (role !== 'parent'). A signed-in parent books/
  // registers several of their own kids at once; a guest stays one at a time.
  function family() {
    return (data.family || []).filter(function (row) { return row.role !== 'parent'; });
  }
  function memberPickSet(kids) {
    var any = false;
    var k;
    for (k in ui.memberPick) { if (ui.memberPick[k]) { any = true; break; } }
    if (!any && kids.length) ui.memberPick[kids[0].id] = true;
    return ui.memberPick;
  }
  function pickedKids(kids) {
    return kids.filter(function (kid) { return ui.memberPick[kid.id]; });
  }

  function memberConfirm(m) {
    var kids = family();
    // One student (or no sample family): keep the single-member confirm.
    if (kids.length <= 1) return memberConfirmSingle(m);
    var picks = memberPickSet(kids);
    var each = ui.dueCents == null ? basePriceCents(m) : ui.dueCents;
    var count = pickedKids(kids).length;
    var rows = kids.map(function (kid) {
      var checked = picks[kid.id] ? ' checked' : '';
      return '<label class="who-row"><input type="checkbox" data-act="fam-pick" data-member="' + esc(kid.id) + '"' + checked + '>' +
        '<span class="who-name">' + esc(kid.first) + '</span>' +
        '<span class="who-price">' + esc(rules.priceLabel(each)) + '</span></label>';
    }).join('');
    var label = (each > 0 ? 'Confirm sandbox payment' : (spots(m) === 0 && hasCapacity(m) ? 'Join the waitlist' : 'Register')) + (count ? ' (' + count + ')' : '');
    return '<div class="event-body"><button type="button" class="text" data-act="back">Back</button><h1>Register your family</h1>' +
      '<p>' + esc(MEMBER.guardianName) + '</p><p class="meta">' + esc(MEMBER.email) + '</p>' +
      '<p class="when">' + esc(m.title) + ' · ' + esc(when(m)) + '</p>' +
      '<p class="where">' + esc(schoolName(m.locationId)) + '</p>' +
      tierPicker(m) +
      '<div class="who-box"><p class="who-head">Who’s coming?</p>' + rows + '</div>' +
      customFieldsHtml(m) +
      '<label>Promo code<input id="promo" value="' + esc(ui.promo) + '" placeholder="' + esc(m.promoCode || '') + '" autocomplete="off"></label>' +
      (m.waiverRequired ? '<label class="check"><input id="waiver" type="checkbox"' + (ui.waiver ? ' checked' : '') + '> I agree to the event waiver</label>' : '') +
      (ui.quoteError ? '<p class="note">' + esc(ui.quoteError) + '</p>' : '') +
      (ui.error ? '<p class="note">' + esc(ui.error) + '</p>' : '') +
      '<p class="price">' + esc(rules.priceLabel(each * Math.max(1, count))) + '</p>' +
      '<button type="button" class="big primary" data-act="member-confirm-family"' + (count ? '' : ' disabled') + '>' + esc(label) + '</button></div>';
  }

  function memberConfirmSingle(m) {
    var left = spots(m);
    return '<div class="event-body"><button type="button" class="text" data-act="back">Back</button><h1>Confirm as member</h1>' +
      '<p>' + esc(MEMBER.guardianName) + ' · ' + esc(MEMBER.childName) + ', age ' + esc(MEMBER.childAge) + '</p>' +
      '<p class="meta">' + esc(MEMBER.email) + '</p>' +
      '<p class="when">' + esc(m.title) + ' · ' + esc(when(m)) + '</p>' +
      '<p class="where">' + esc(schoolName(m.locationId)) + '</p>' +
      tierPicker(m) +
      '<label>Promo code<input id="promo" value="' + esc(ui.promo) + '" placeholder="' + esc(m.promoCode || '') + '" autocomplete="off"></label>' +
      (m.waiverRequired ? '<label class="check"><input id="waiver" type="checkbox"' + (ui.waiver ? ' checked' : '') + '> I agree to the event waiver</label>' : '') +
      (ui.quoteError ? '<p class="note">' + esc(ui.quoteError) + '</p>' : '') +
      (ui.error ? '<p class="note">' + esc(ui.error) + '</p>' : '') +
      '<p class="price">' + esc(dueLabel(m)) + '</p>' +
      '<button type="button" class="big primary" data-act="member-confirm">' + ((ui.dueCents || basePriceCents(m)) > 0 ? 'Confirm sandbox payment' : (left === 0 && hasCapacity(m) ? 'Join the waitlist' : 'Confirm')) + '</button></div>';
  }

  function pay(m) {
    return '<div class="event-body"><button type="button" class="text" data-act="back">Back</button><h1>Sandbox payment</h1>' +
      '<p>This uses the sandbox payment path. No card number is collected. Nothing is charged.</p>' +
      '<p class="price">' + esc(dueLabel(m)) + '</p>' +
      '<button type="button" class="big primary" data-act="pay">Confirm sandbox payment</button></div>';
  }

  function confirm(m) {
    // Family multi-member result: one line per child.
    if (ui.results && ui.results.length) {
      var anyReg = ui.results.some(function (r) { return r.status === 'registered'; });
      var lines = ui.results.map(function (r) {
        return '<p>' + esc(r.name) + ' · ' + esc(r.priceLabel) + ' · ' + (r.status === 'waitlisted' ? 'Waitlist' : 'Registered') + '</p>';
      }).join('');
      return '<div class="event-body"><p class="kicker">Confirmed</p><h1>' + esc(anyReg ? 'Your family is registered' : 'Your family is on the waitlist') + '</h1>' +
        '<p class="when">' + esc(m.title) + '</p><p>' + esc(when(m)) + '</p>' +
        '<p class="where">' + esc(schoolName(m.locationId)) + '</p>' + lines +
        '<p class="quiet">Preview only. This does not hold a live spot. Nothing was charged.</p>' +
        '<button type="button" class="big primary" data-act="calendar">Add to calendar</button>' +
        '<button type="button" class="big" data-act="reset">Back to the event</button></div>';
    }
    var result = ui.result;
    var heading = result.status === 'waitlisted'
      ? (result.persisted ? 'You’re on the waitlist' : 'You’re on the waitlist')
      : (result.persisted ? 'You’re registered' : 'You’re booked');
    var footnote = result.persisted
      ? 'The school has your sign-up.' + emailWords(result.mail)
      : 'Preview only. This does not hold a live spot. Nothing was charged.';
    return '<div class="event-body"><p class="kicker">Confirmed</p><h1>' + esc(heading) + '</h1>' +
      '<p class="when">' + esc(m.title) + '</p><p>' + esc(when(m)) + '</p>' +
      '<p class="where">' + esc(schoolName(m.locationId)) + '</p>' +
      kidLines(result) +
      '<p>' + (kidLines(result) ? '' : esc(result.name) + ' · ') + esc(m.payOnline ? 'Nothing was charged' : result.priceLabel) + ' · ' + esc(result.buyer === 'member' ? 'Member' : 'Guest') + '</p>' +
      '<p class="quiet">' + esc(footnote) + '</p>' +
      (m.date ? '<button type="button" class="big primary" data-act="calendar">Add to calendar</button>' : '') +
      '<button type="button" class="big" data-act="reset">Back to the event</button></div>';
  }

  function render() {
    if (ui.step === 'pay-live') return; // event-pay.js has the page
    if (!model) {
      app.innerHTML = '<div class="event-body"><h1>Event not found</h1><p>Check the link and try again.</p></div>';
      return;
    }
    document.title = model.title;
    document.body.setAttribute('data-brand', model.brand === 'goninja' ? 'goninja' : 'lvlup');
    var body = ui.step === 'form' ? form(model)
      : ui.step === 'pay' ? pay(model)
        : ui.step === 'member' ? memberConfirm(model)
          : ui.step === 'done' ? confirm(model)
            : detail(model);
    app.innerHTML = '<article class="event-page" data-step="' + ui.step + '"' + (model.live ? ' data-live="1"' : '') + '>' + body + '</article>';
  }

  function readGuest() {
    ui.guardian = (document.getElementById('guardian') || {}).value || '';
    ui.kids = window.CrmEventPay.readKids(ui.kids, kidWay(model));
    ui.email = (document.getElementById('email') || {}).value || '';
    var promoEl = document.getElementById('promo');
    if (promoEl) ui.promo = (promoEl.value || '').trim();
    var box = document.getElementById('waiver');
    if (box) ui.waiver = box.checked;
    readCustomFieldInputs();
  }

  function emailWords(mail) {
    if (!mail) return '';
    if (mail.status === 'sent') return mail.to && mail.to.length ? ' We sent an email to ' + mail.to.join(' and ') + '.' : ' We sent an email about it.';
    if (mail.status === 'later') return ' The email about it did not go out yet. We will try again.';
    if (mail.status === 'no_email') return ' There is no email on file, so no email was sent.';
    return mail.status === 'bounced' ? ' Your email address does not work, so no email was sent.' : '';
  }

  /** What they are told about each child. The CRM answers for each one. */
  function kidLines(result) {
    if (!result.children || result.children.length < 2) return '';
    return result.children.map(function (kid) { return '<p>' + esc(kid.name) + ' · ' + (kid.status === 'waitlisted' ? 'Waitlist' : 'Registered') + '</p>'; }).join('');
  }

  function finish(m, name, buyerKind) {
    var left = spots(m);
    var full = hasCapacity(m) && left === 0;
    var localStatus = full ? 'waitlisted' : 'registered';
    var priceLabel = dueLabel(m);
    function show(status, persisted, mail, children) {
      ui.result = { children: children, mail: mail, status: status, name: name, buyer: buyerKind, priceLabel: priceLabel, persisted: !!persisted };
      if (status === 'registered') ui.extra += 1;
      ui.results = null;
      ui.step = 'done';
      ui.error = '';
      render();
    }
    // A live page says "registered" only when the server saved it. A real member books
    // from the signed-in member app, which carries their token.
    function refuse(message, code) {
      // Things changed since this page was opened: a spot opened, or it has to be paid for here now.
      if (code === 'spots_open' || code === 'pay_online') { reopen(message); return; }
      if (code === 'cancelled') { load(); return; }
      // The page as it is now says why, and has no button.
      if (code === 'price_not_set' || code === 'registration_not_open' || code === 'registration_closed') { ui.step = 'detail'; load(); return; }
      ui.step = 'form';
      ui.error = message || 'That could not be saved. Nothing was booked. Try again, or ' + textSchool(m) + '.';
      render();
    }
    if (m.live && apiBase && buyerKind === 'guest') {
      var body = { name: ui.guardian, child: ui.kids[0].name, age: ui.kids[0].age, children: ui.kids.length > 1 ? ui.kids : undefined, email: ui.email, tierId: ui.tierId || null, code: ui.promo || null, on: today(), waitlist: m.payOnline || undefined };
      fetch(apiBase + '/v1/public/events/' + encodeURIComponent(slug) + '/book', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }).then(function (r) { return r.json(); }).then(function (j) {
        if (j && j.booking && j.persisted === true) show(j.booking.status, true, j.confirmation, j.booking.children);
        else refuse(j && j.error && j.error.message, j && j.error && j.error.code);
      }).catch(function () { refuse(''); });
      return;
    }
    show(localStatus, false);
  }

  // Register several checked family members at once. Member pricing per child;
  // capacity rolls the overflow to the waitlist, walked in order. Preview only.
  function finishFamily(m) {
    var kids = pickedKids(family());
    if (!kids.length) { ui.error = 'Pick at least one family member.'; render(); return; }
    var each = ui.dueCents == null ? basePriceCents(m) : ui.dueCents;
    var label = rules.priceLabel(each);
    ui.results = kids.map(function (kid) {
      var full = hasCapacity(m) && spots(m) === 0;
      var status = full ? 'waitlisted' : 'registered';
      if (!full) ui.extra += 1; // consume a seat so the next child sees one fewer
      return { name: kid.first, status: status, priceLabel: label };
    });
    ui.result = null;
    ui.memberPick = {};
    ui.step = 'done';
    ui.error = '';
    render();
  }

  app.addEventListener('click', function (evt) {
    var el = evt.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    var m = model;
    if (!m) return;
    if (act === 'back' || act === 'reset') {
      ui.step = 'detail';
      ui.error = '';
      // Live, the spots may have changed while the form was open.
      if (m.live && apiBase) load(); else render();
      return;
    }
    if (act === 'as-member') { asMember = true; ui.tierId = ''; ui.step = 'detail'; recompute(); render(); return; }
    if (act === 'as-guest') { asMember = false; ui.tierId = ''; ui.step = 'detail'; recompute(); render(); return; }
    if (act === 'book') {
      if (windowState(m) || !eligible(m)) return;
      ui.error = '';
      ui.step = isMember() ? 'member' : 'form';
      recompute();
      render();
      return;
    }
    if (act === 'add-child' || act === 'drop-child') {
      readGuest();
      ui.error = '';
      if (act === 'add-child') ui.kids = ui.kids.concat([{ name: '', age: '' }]);
      else ui.kids = ui.kids.filter(function (_, i) { return i !== Number(el.getAttribute('data-i')); });
      render();
      var box = document.getElementById(act === 'add-child' ? 'child-' + ui.kids.length : 'child');
      if (box) box.focus();
      return;
    }
    if (act === 'pay-live') { openPay(m); return; }
    if (act === 'guest-next') {
      readGuest();
      ui.error = '';
      var kid = window.CrmEventPay.kidProblem(ui.kids, kidWay(m));
      if (kid && ui.guardian.trim().length >= 2) { ui.error = kid.text; render(); return; }
      if (ui.guardian.trim().length < 2 || ui.kids[0].name.length < 2) { ui.error = 'Add your name and the child’s name.'; render(); return; }
      if (ui.kids.some(function (one) { return !/^\d{1,2}$/.test(one.age) || Number(one.age) < 3 || Number(one.age) > 17; })) { ui.error = ui.kids.length > 1 ? 'Add each child’s age, from 3 to 17.' : 'Add the child’s age.'; render(); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ui.email.trim())) { ui.error = 'Add an email address.'; render(); return; }
      if (m.waiverRequired && !ui.waiver) { ui.error = 'Check the waiver to continue.'; render(); return; }
      var missGuest = cfMissing(m);
      if (missGuest) { ui.error = '“' + missGuest + '” is required.'; render(); return; }
      if (m.live && !m.payOnline && tiersForBuyer(m).length && !ui.tierId) { ui.error = 'Choose a price option.'; render(); return; }
      recompute();
      if (ui.quoteError) { ui.error = ui.quoteError; render(); return; }
      if ((ui.dueCents || 0) > 0 && !m.live) { ui.step = 'pay'; render(); return; }
      finish(m, ui.kids[0].name, 'guest');
      return;
    }
    if (act === 'pay') { finish(m, isMember() ? MEMBER.childName : ui.kids[0].name, isMember() ? 'member' : 'guest'); return; }
    if (act === 'fam-pick') {
      var pid = el.getAttribute('data-member');
      if (ui.memberPick[pid]) delete ui.memberPick[pid]; else ui.memberPick[pid] = true;
      render();
      return;
    }
    if (act === 'member-confirm-family') {
      var fbox = document.getElementById('waiver');
      if (fbox) ui.waiver = fbox.checked;
      readCustomFieldInputs();
      if (m.waiverRequired && !ui.waiver) { ui.error = 'Check the waiver to continue.'; render(); return; }
      var missFam = cfMissing(m);
      if (missFam) { ui.error = '“' + missFam + '” is required.'; render(); return; }
      finishFamily(m);
      return;
    }
    if (act === 'member-confirm') {
      var box = document.getElementById('waiver');
      if (box) ui.waiver = box.checked;
      if (m.waiverRequired && !ui.waiver) { ui.error = 'Check the waiver to continue.'; render(); return; }
      finish(m, MEMBER.childName, 'member');
      return;
    }
    if (act === 'calendar') addToCalendar(m);
  });

  function addToCalendar(m) {
    var file = new Blob([ics(m)], { type: 'text/calendar' });
    var link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = m.slug + '.ics';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  function openPay(m, note) {
    ui.cfData = {};
    ui.step = 'pay-live';
    window.scrollTo(0, 0);
    window.CrmEventPay.open({
      app: app, api: apiBase, model: m, when: when(m), school: schoolName(m.locationId), note: note || '',
      fieldsHtml: function () { return customFieldsHtml(m); },
      readFields: readCustomFieldInputs,
      missingField: function () { return cfMissing(m); },
      answers: function () { return ui.cfData || {}; },
      calendar: m.date ? function () { addToCalendar(m); } : null,
      // Read again, so the spots left are right after a payment or a wait.
      back: function () { ui.step = 'detail'; load(); },
      waitlist: function () { m.registered = m.capacity; ui.step = 'form'; ui.error = ''; render(); },
    });
  }

  app.addEventListener('change', function (evt) {
    if (evt.target.id === 'tier') { ui.tierId = evt.target.value; recompute(); render(); return; }
    if (evt.target.id === 'promo') { ui.promo = (evt.target.value || '').trim(); recompute(); render(); return; }
    if (evt.target.getAttribute && evt.target.getAttribute('data-act') === 'cf-field') {
      ui.cfData = ui.cfData || {};
      ui.cfData[evt.target.getAttribute('data-key')] = evt.target.value || '';
      return;
    }
    if (evt.target.id === 'waiver') ui.waiver = evt.target.checked;
  });

  // Load: try the live API first (when configured), else the sample preview.
  function start() {
    model = sampleModel();
    recompute();
    render();
  }

  function closed(title, text) {
    app.innerHTML = '<main class="ev-closed" role="status"><h1>' + esc(title) + '</h1><p>' + esc(text) + '</p></main>';
  }

  /** The event as it is now, then the way to pay if it can be paid for here. */
  function reopen(note) {
    ui.step = 'detail';
    load(function () {
      if (model.payOnline && !(hasCapacity(model) && spots(model) === 0)) openPay(model, note);
      else { ui.error = 'The spots changed while this page was open. Nothing was booked. Look it over and try again.'; render(); }
    });
  }

  function load(then) {
    fetch(apiBase + '/v1/public/events/' + encodeURIComponent(slug), { headers: { accept: 'application/json' } })
      .then(function (r) {
        if (r.status >= 500) throw new Error('no answer');
        return r.ok || r.status === 409 ? r.json() : null;
      })
      .then(function (j) {
        if (j && j.event && j.event.slug) {
          model = buildLiveModel(j.event);
          ui.extra = 0;
          recompute();
          render();
          if (then) then();
          // Back after a reload: show what happened to the payment sent from this tab, even if
          // the school has stopped taking payment online since.
          else if (!opened && window.CrmEventPay && window.CrmEventPay.trusted(apiBase) && window.CrmEventPay.pending(model.slug)) openPay(model);
          opened = true;
        } else if (j && j.error && j.error.code === 'cancelled') closed('This event was canceled', 'Sign-ups are closed. Ask your school if you have a question.');
        else if (j && j.error && j.error.code === 'book_on_goninja') closed('Book this one on goninja.net', 'It cannot be booked on this page.');
        else closed('This event is not open', 'Check the link, or ask your school for a new one.');
      })
      .catch(function () { closed('This event could not be loaded', 'Check your connection and try again.'); });
    closed('Loading…', '');
  }
  var opened = false;
  if (apiBase) load();
  else start();
})();
