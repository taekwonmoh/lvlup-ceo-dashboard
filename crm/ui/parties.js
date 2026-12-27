/* Birthday party RSVP preview. Sample names only. Nothing is saved or sent. */
(function (root) {
  var DEFAULT_CAPACITY = 25;
  var PACKAGES = {
    ninja: { brand: 'goninja', name: 'Ninja party', guestCapacity: 12 },
    'ninja-plus': { brand: 'goninja', name: 'Ninja party plus cake table', guestCapacity: null },
    lvlup: { brand: 'lvlup', name: 'Martial arts party', guestCapacity: 16 },
    'lvlup-plus': { brand: 'lvlup', name: 'Martial arts party plus cake table', guestCapacity: null },
  };
  var SCHOOLS = {
    waunakee: 'Waunakee',
    eastmad: 'East Madison',
    verona: 'Verona',
    deforest: 'DeForest',
    goninjaW: 'Go Ninja Waunakee',
    goninjaV: 'Go Ninja Verona',
  };

  function addDays(iso, days) {
    var parts = String(iso).split('-').map(Number);
    return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days)).toISOString().slice(0, 10);
  }

  function onOrAfter(today, iso) {
    var cursor = iso;
    while (cursor < today) cursor = addDays(cursor, 7);
    return cursor;
  }

  function chicagoToday(now) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now || new Date());
  }

  function clock(now) {
    var fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    var parts = {};
    fmt.formatToParts(now || new Date()).forEach(function (part) { parts[part.type] = part.value; });
    var hour = Number(parts.hour);
    if (hour === 24) hour = 0;
    return { date: parts.year + '-' + parts.month + '-' + parts.day, minutes: hour * 60 + Number(parts.minute) };
  }

  function minutesOf(hhmm) {
    var bits = String(hhmm || '0:00').split(':');
    return Number(bits[0]) * 60 + Number(bits[1] || 0);
  }

  function compareStart(now, date, time) {
    var here = clock(now);
    if (here.date < date) return -1;
    if (here.date > date) return 1;
    var start = minutesOf(time);
    if (here.minutes < start) return -1;
    if (here.minutes > start) return 1;
    return 0;
  }

  function hostWindow(party, now) {
    var days = party.hostViewDays == null ? 7 : party.hostViewDays;
    if (compareStart(now, party.date, party.time) < 0) return 'open';
    if (compareStart(now, addDays(party.date, days), party.time) < 0) return 'readonly';
    return 'expired';
  }

  function brandFor(locationId) {
    return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'lvlup';
  }

  function publicUrl(brand, slug) {
    return (brand === 'goninja' ? 'https://goninja.net' : 'https://lvlupma.com') + '/events/' + slug;
  }

  function hostUrl(brand, token) {
    return (brand === 'goninja' ? 'https://goninja.net' : 'https://lvlupma.com') + '/party-host/' + token;
  }

  function partyCopy(party) {
    var place = party.brand === 'goninja' ? 'Go Ninja' : 'LVLUP';
    var goninjaTitle = party.childFirst
      ? party.childFirst + "'s Birthday Party"
      : (party.childLast || 'Family') + ' Family Birthday Party';
    var saved = String(party.title || '').trim();
    return {
      title: saved || (party.brand === 'goninja' ? goninjaTitle : 'RSVP for ' + party.childFirst + ' ' + party.childLast + ' Birthday Party'),
      headline: saved || ("Celebrate " + party.childFirst + "'s Birthday at " + place + '!'),
      ask: party.brand === 'goninja'
        ? 'Please send an RSVP for each child taking part.'
        : 'Please send an RSVP for each attendee participating in the party.',
      bring: party.brand === 'goninja'
        ? 'Socks are required. Grip socks are sold on-site.'
        : 'Wear comfortable clothing.',
      priceLabel: 'Included',
    };
  }

  function prettyWhen(date, time) {
    var parts = String(date).split('-').map(Number);
    var day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])));
    var bits = String(time || '00:00').split(':');
    var h = Number(bits[0]);
    return day + ' · ' + ((h % 12) || 12) + ':' + (bits[1] || '00') + ' ' + (h >= 12 ? 'PM' : 'AM');
  }

  function prettyRsvp(iso) {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    }).format(new Date(iso));
  }

  function childLabel(row) {
    var initial = row.childLast ? row.childLast.charAt(0).toUpperCase() + '.' : '';
    return (row.childFirst + (initial ? ' ' + initial : '')).trim();
  }

  function g(id, token, first, last, age, parent, email, allergy, waiver, signer, at) {
    return {
      id: id, token: token, childFirst: first, childLast: last, age: age,
      parentName: parent, parentEmail: email, allergyNote: allergy,
      status: 'rsvp', waiverAccepted: waiver, waiverSigner: signer, rsvpedAt: at,
    };
  }

  function finish(row) {
    row.publicUrl = publicUrl(row.brand, row.slug);
    row.hostUrl = hostUrl(row.brand, row.hostToken);
    row.sample = true;
    return row;
  }

  function catalog(now) {
    var today = chicagoToday(now);
    var soon = function (iso) { return onOrAfter(today, iso); };
    return [
      finish({
        id: 'party-parker', brand: 'lvlup', locationId: 'eastmad', date: today, time: '15:30',
        packageId: 'lvlup-plus', packageName: PACKAGES['lvlup-plus'].name, guestCapacity: 25,
        hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostMemberId: 'parker',
        childFirst: 'Parker', childLast: 'Sample', childAge: '4', slug: 'parkersample',
        hostToken: 'samplehostparker5d3a62e8c17b9044', fullPolicy: 'waitlist', hostViewDays: 7,
        guests: [
          g('g-lane', 'sampleguestlane7h2k9p4m1', 'Lane', 'Sample', '5', 'Alex Sample', 'alex.sample@example.test', '', true, 'Alex Sample', '2026-11-18T20:10:00.000Z'),
          g('g-remy', 'sampleguestremy3c8n6q1w5', 'Remy', 'Sample', '4', 'Sam Preview', 'sam.preview@example.test', '', false, '', '2026-11-19T18:45:00.000Z'),
        ],
      }),
      finish({
        id: 'party-avery', brand: 'goninja', locationId: 'goninjaW', date: soon('2027-01-16'), time: '11:00',
        packageId: 'ninja', packageName: PACKAGES.ninja.name, guestCapacity: 12,
        hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostMemberId: 'avery',
        childFirst: 'Avery', childLast: 'Sample', childAge: '8', slug: 'averysample',
        hostToken: 'samplehostavery8c2f19ab6d704e31aa', fullPolicy: 'waitlist', hostViewDays: 7,
        guests: [
          g('g-reese', 'sampleguestreese4k9m2p7qw8', 'Reese', 'Sample', '7', 'Morgan Sample', 'morgan.sample@example.test', '', true, 'Morgan Sample', '2026-11-20T21:04:00.000Z'),
          g('g-quinn', 'sampleguestquinn6n3v8c1hd5', 'Quinn', 'Sample', '6', 'Casey Sample', 'casey.sample@example.test', 'peanuts', false, '', '2026-11-21T22:30:00.000Z'),
          g('g-blake', 'sampleguestblake2m8q4t7yr1', 'Blake', 'Sample', '8', 'Skyler Sample', 'skyler.sample@example.test', '', true, 'Skyler Sample', '2026-11-22T19:15:00.000Z'),
        ],
      }),
      finish({
        id: 'party-riley', brand: 'lvlup', locationId: 'waunakee', date: soon('2027-01-23'), time: '13:30',
        packageId: 'lvlup', packageName: PACKAGES.lvlup.name, guestCapacity: 16,
        hostName: 'Jordan Sample', hostEmail: 'jordan.sample@example.test', hostMemberId: 'riley',
        childFirst: 'Riley', childLast: 'Sample', childAge: '10', slug: 'rileysample',
        hostToken: 'samplehostriley1b7e44cd90aa2188ff', fullPolicy: 'contact_host', hostViewDays: 7,
        guests: [
          g('g-riley-lane', 'sampleguestrileylane8p2', 'Lane', 'Sample', '9', 'Alex Sample', 'alex.sample@example.test', '', true, 'Alex Sample', '2026-11-25T16:00:00.000Z'),
        ],
      }),
      finish({
        id: 'party-morgan', brand: 'goninja', locationId: 'goninjaV', date: soon('2027-02-06'), time: '11:00',
        packageId: 'ninja', packageName: PACKAGES.ninja.name, guestCapacity: 2,
        hostName: 'Alex Sample', hostEmail: 'alex.sample@example.test', hostMemberId: null,
        childFirst: 'Morgan', childLast: 'Sample', childAge: '7', slug: 'morgansample',
        hostToken: 'samplehostmorgan0f6c28ab55e19377', fullPolicy: 'waitlist', hostViewDays: 7,
        guests: [
          g('g-morgan-a', 'sampleguestmorgana1', 'Lane', 'Sample', '7', 'Alex Sample', 'alex.sample@example.test', '', true, 'Alex Sample', '2026-11-12T15:00:00.000Z'),
          g('g-morgan-b', 'sampleguestmorganb2', 'Remy', 'Sample', '6', 'Sam Preview', 'sam.preview@example.test', '', true, 'Sam Preview', '2026-11-12T16:00:00.000Z'),
        ],
      }),
      finish({
        id: 'party-eden', brand: 'lvlup', locationId: 'verona', date: soon('2027-02-20'), time: '13:30',
        packageId: 'lvlup', packageName: PACKAGES.lvlup.name, guestCapacity: 1,
        hostName: 'Alex Sample', hostEmail: 'alex.sample@example.test', hostMemberId: null,
        childFirst: 'Eden', childLast: 'Sample', childAge: '9', slug: 'edensample',
        hostToken: 'samplehosteden3a91d4c77b2e60815', fullPolicy: 'contact_host', hostViewDays: 7,
        guests: [
          g('g-eden-a', 'sampleguestedena1', 'Noah', 'Sample', '9', 'Alex Sample', 'alex.sample@example.test', '', true, 'Alex Sample', '2026-11-02T17:00:00.000Z'),
        ],
      }),
      finish({
        id: 'party-cameron', brand: 'goninja', locationId: 'goninjaW', date: addDays(today, -3), time: '11:00',
        packageId: 'ninja-plus', packageName: PACKAGES['ninja-plus'].name, guestCapacity: 25,
        hostName: 'Alex Sample', hostEmail: 'alex.sample@example.test', hostMemberId: null,
        childFirst: 'Cameron', childLast: 'Sample', childAge: '8', slug: 'cameronsample',
        hostToken: 'samplehostcameron6e44b19a02d7538c', fullPolicy: 'waitlist', hostViewDays: 7,
        guests: [
          g('g-cameron-a', 'sampleguestcamerona1', 'Reese', 'Sample', '8', 'Morgan Sample', 'morgan.sample@example.test', '', true, 'Morgan Sample', '2026-11-01T18:00:00.000Z'),
        ],
      }),
      finish({
        id: 'party-drew', brand: 'lvlup', locationId: 'deforest', date: addDays(today, -40), time: '11:00',
        packageId: 'lvlup', packageName: PACKAGES.lvlup.name, guestCapacity: 16,
        hostName: 'Alex Sample', hostEmail: 'alex.sample@example.test', hostMemberId: null,
        childFirst: 'Drew', childLast: 'Sample', childAge: '6', slug: 'drewsample',
        hostToken: 'samplehostdrew9c15f70d44a2861be', fullPolicy: 'waitlist', hostViewDays: 7,
        guests: [
          g('g-drew-a', 'sampleguestdrewa1', 'Lane', 'Sample', '6', 'Alex Sample', 'alex.sample@example.test', '', true, 'Alex Sample', '2026-10-01T18:00:00.000Z'),
        ],
      }),
    ];
  }

  function readStore(key) {
    try {
      if (typeof sessionStorage === 'undefined') return [];
      return JSON.parse(sessionStorage.getItem(key) || '[]');
    } catch (err) { return []; }
  }

  function writeStore(key, rows) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      sessionStorage.setItem(key, JSON.stringify(rows));
    } catch (err) { /* private mode */ }
  }

  function sampleParties(now) {
    return catalog(now).concat(readStore('lvlupPartyBookings'));
  }

  function counts(guests) {
    var rsvped = 0;
    var waitlist = 0;
    var missing = 0;
    (guests || []).forEach(function (row) {
      if (row.status === 'rsvp') {
        rsvped += 1;
        if (!row.waiverAccepted) missing += 1;
      } else if (row.status === 'waitlist') waitlist += 1;
    });
    return { rsvped: rsvped, waitlist: waitlist, waiversMissing: missing };
  }

  function spots(party) {
    return Math.max(0, (party.guestCapacity || 0) - counts(party.guests).rsvped);
  }

  function reminder(party) {
    var copy = partyCopy(party);
    return [
      "You're invited to " + party.childFirst + "'s birthday at " + (SCHOOLS[party.locationId] || party.locationId) + ' on ' + prettyWhen(party.date, party.time) + '.',
      copy.ask,
      party.publicUrl,
      copy.bring,
    ].join('\n');
  }

  function waiverStep(audience, party) {
    var lib = root.CrmWaivers;
    var guest = audience !== 'host';
    var brand = party && party.brand ? party.brand : (guest ? 'goninja' : 'lvlup');
    var locationId = party && party.locationId ? party.locationId : (brand === 'goninja' ? 'goninjaW' : 'waunakee');
    if (lib) {
      var pack = lib.requiredWaivers({
        kind: 'party',
        partyRole: guest ? 'guest' : 'host',
        brand: brand,
        locationId: locationId,
        subjectKind: 'party',
        subjectId: party && party.id ? party.id : 'party',
        participant: { id: 'party-signer', name: 'Guest Sample', age: 9, minor: true },
      });
      var row = pack.required[0];
      if (row) {
        return {
          documentCode: guest ? 'birthday_waiver_guest' : 'birthday_waiver_host',
          title: row.title,
          templateCode: row.templateCode,
          versionId: row.versionId,
          mode: 'sign',
          source: 'requiredWaivers',
        };
      }
    }
    return {
      documentCode: guest ? 'birthday_waiver_guest' : 'birthday_waiver_host',
      title: guest ? 'Party Guest Waiver' : 'Go Ninja Membership Waiver',
      mode: 'sign',
      source: 'requiredWaivers',
    };
  }

  function guestWaiverFields(party, ui) {
    var lib = root.CrmWaivers;
    var step = waiverStep('guest', party);
    if (!lib || !step.templateCode) {
      return '<p class="meta">' + esc(step.title) + '</p>';
    }
    var template = lib.templateByCode(step.templateCode);
    var version = lib.currentVersion(template);
    var child = ui.childName || 'Guest Sample';
    var fields = lib.mergeFields({
      participant: { name: child, minor: true },
      guardianName: ui.parentName || 'Guardian',
      locationId: party.locationId,
      brand: party.brand,
      date: party.date,
    });
    var sections = (version.sections || []).map(function (section) {
      var body = '<h3>' + esc(section.title) + '</h3>' + lib.renderMarkup(section.body, fields);
      if (section.mark === 'initials') {
        return body + '<label>' + esc(section.title) + ' initials<input name="initial-' + esc(section.id) + '" maxlength="4" autocapitalize="characters" value="' + esc((ui.initials && ui.initials[section.id]) || '') + '"></label>';
      }
      if (section.mark === 'checkbox') {
        return body + '<label class="check"><input type="checkbox" name="check-' + esc(section.id) + '"' + (ui.checks && ui.checks[section.id] ? ' checked' : '') + '> ' + esc(section.title) + '</label>';
      }
      return body;
    }).join('');
    var drawn = ui.signMethod !== 'typed';
    var choice = '<div class="chips" aria-label="Signature type"><button type="button" class="chip' + (drawn ? ' on' : '') + '" data-act="party-sign-method" data-id="drawn">Draw</button><button type="button" class="chip' + (!drawn ? ' on' : '') + '" data-act="party-sign-method" data-id="typed">Type</button></div>';
    var pad = drawn
      ? '<canvas class="sign-pad" data-sign-pad="true" aria-label="Draw a signature"></canvas><button type="button" class="textbtn" data-act="party-sign-clear">Clear</button>'
      : '<label>Type the signer’s name<input name="signerName" autocomplete="name" value="' + esc(ui.signerName || '') + '"></label>';
    return '<div class="sign-scroll" data-party-waiver="' + esc(step.templateCode) + '" data-version="' + esc(step.versionId) + '">' +
      lib.renderMarkup(version.body, fields) + '</div>' + sections + choice + pad +
      '<label class="check"><input name="waiverAccepted" type="checkbox"' + (ui.waiverAccepted ? ' checked' : '') + '> ' + esc(lib.CONSENT) + '</label>';
  }

  function findSlug(slug, now) {
    return sampleParties(now).filter(function (row) { return row.slug === String(slug || '').toLowerCase(); })[0] || null;
  }

  function findToken(token, now) {
    return sampleParties(now).filter(function (row) { return row.hostToken === token; })[0] || null;
  }

  function findId(id, now) {
    return sampleParties(now).filter(function (row) { return row.id === id; })[0] || null;
  }

  function partiesForMember(personId, now) {
    var family = { riley: 1, avery: 1, parker: 1, jordan: 1 };
    return sampleParties(now).filter(function (row) {
      if (!row.hostMemberId) return false;
      if (personId === 'jordan') return !!family[row.hostMemberId];
      return row.hostMemberId === personId;
    });
  }

  function logo(brand, onDark) {
    if (brand === 'goninja') return onDark ? '../../images/goninja-logo-white.png' : '../../images/goninja-logo.png';
    return onDark ? '../../images/lvlup-logo-white.png' : '../../images/lvlup-logo.png';
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function hostView(party, now) {
    if (!party) return null;
    var windowState = hostWindow(party, now || new Date());
    if (windowState === 'expired') return null;
    var tally = counts(party.guests);
    var copy = partyCopy(party);
    return {
      id: party.id,
      slug: party.slug,
      window: windowState,
      readOnly: windowState === 'readonly',
      title: copy.title,
      headline: copy.headline,
      childName: party.childFirst + ' ' + party.childLast,
      when: party.when || prettyWhen(party.date, party.time),
      schoolName: party.schoolName || SCHOOLS[party.locationId] || party.locationId,
      brand: party.brand,
      shareUrl: party.publicUrl,
      qrText: party.publicUrl,
      reminder: reminder(party),
      totals: {
        rsvped: tally.rsvped,
        capacity: party.guestCapacity,
        spotsLeft: party.spotsLeft != null ? party.spotsLeft : spots(party),
        waiversMissing: tally.waiversMissing,
        waitlist: tally.waitlist,
      },
      guests: (party.guests || []).filter(function (row) { return row.status === 'rsvp' || row.status === 'waitlist'; }).map(function (row) {
        return {
          id: row.id,
          childLabel: childLabel(row),
          age: row.age,
          waiver: row.waiverAccepted ? 'signed' : 'missing',
          allergy: !!(row.allergyNote && String(row.allergyNote).trim()),
          rsvpTime: prettyRsvp(row.rsvpedAt),
          status: row.status,
        };
      }),
    };
  }

  function hostHtml(party, opts) {
    opts = opts || {};
    var view = hostView(party, opts.now);
    if (!view) {
      return '<section class="party-host" data-host-view="expired"><h2>This host link has expired</h2><p>The list closes ' + (party && party.hostViewDays != null ? party.hostViewDays : 7) + ' days after the party starts.</p></section>';
    }
    var mark = '<img class="party-logo" src="' + logo(view.brand, false) + '" alt="' + (view.brand === 'goninja' ? 'Go Ninja' : 'LVLUP') + '">';
    var guests = view.guests.map(function (row) {
      var bits = ['Age ' + row.age, row.waiver === 'signed' ? 'Waiver signed' : 'Waiver missing'];
      if (row.allergy) bits.push('Allergy noted');
      if (row.status === 'waitlist') bits.push('Waitlist');
      bits.push(row.rsvpTime);
      return '<li data-guest="' + esc(row.id) + '"><strong>' + esc(row.childLabel) + '</strong><span>' + esc(bits.join(' · ')) + '</span></li>';
    }).join('');
    var qr = opts.qr ? '<div class="party-qr">' + opts.qr + '</div>' : '';
    var tipBlock = '';
    if (opts.showTip) {
      tipBlock = '<section data-party-tip="open"><h2>Add a tip</h2>' +
        '<p>Tips are appreciated but never expected. You can tip party staff in cash, or by credit card on the on-site Square terminal.</p>' +
        '<div class="chips"><button type="button" class="chip">10%</button><button type="button" class="chip">15%</button><button type="button" class="chip">20%</button></div>' +
        '<label>Custom amount<input name="tipAmount" inputmode="decimal" value=""></label>' +
        '<p class="quiet">Sandbox only. The tip is separate from the party price.</p></section>';
    }
    return '<section class="party-host" data-host-view="' + esc(view.slug) + '">' + mark +
      '<p class="kicker">Host list' + (view.readOnly ? ' · Read only' : '') + '</p>' +
      '<h2>' + esc(view.title || view.childName) + '</h2>' +
      '<p class="when">' + esc(view.when) + '</p><p class="where">' + esc(view.schoolName) + '</p>' +
      (view.readOnly ? '<p class="note">The party has started. This list is read only.</p>' : '') +
      tipBlock +
      '<div class="party-stats"><span><strong>' + view.totals.rsvped + '</strong> RSVP\'d</span><span><strong>' + view.totals.capacity + '</strong> spots</span><span><strong>' + view.totals.waiversMissing + '</strong> waivers missing</span></div>' +
      (view.totals.waitlist ? '<p class="meta">' + view.totals.waitlist + ' on the waitlist</p>' : '') +
      '<ul class="party-guests">' + guests + '</ul>' +
      '<p class="share-link">' + esc(view.shareUrl) + '</p>' +
      '<button type="button" class="big primary" data-act="party-copy" data-url="' + esc(view.shareUrl) + '">Share RSVP link</button>' +
      qr +
      '<label>Reminder<textarea id="party-reminder" readonly>' + esc(view.reminder) + '</textarea></label>' +
      '<button type="button" class="big" data-act="party-copy" data-target="party-reminder">Copy reminder</button>' +
      '<p class="quiet">Preview only. Nothing was sent. Parent emails stay on the staff list.</p></section>';
  }

  function guestHtml(party, ui) {
    ui = ui || {};
    if (!party) return '<div class="event-body"><h1>Party not found</h1><p>Check the link and try again.</p></div>';
    var copy = partyCopy(party);
    var left = party.spotsLeft != null ? party.spotsLeft : spots(party);
    var open = hostWindow(party, ui.now) === 'open';
    var banner = '<span class="event-banner-media"><img class="event-banner-img" alt="" src="../../images/event-banners/party.svg">' +
      '<img class="event-banner-logo" alt="" src="' + logo(party.brand, true) + '">' +
      '<span class="event-banner-loc">' + esc(SCHOOLS[party.locationId] || '') + '</span></span>';
    var closed = open ? '' : '<p class="note">RSVPs close when the party starts.</p>';
    var fullNote = '';
    var form = '';
    if (open && left === 0 && party.fullPolicy === 'contact_host') {
      fullNote = '<p class="note">This party is full. Contact the host to ask about a spot.</p>';
    } else if (open && !ui.done) {
      form = '<form data-party-form="rsvp">' +
        '<label>Child name<input name="childName" autocomplete="off" value="' + esc(ui.childName || '') + '"></label>' +
        '<label>Age<input name="childAge" inputmode="numeric" value="' + esc(ui.childAge || '') + '"></label>' +
        '<label>Parent name<input name="parentName" autocomplete="name" value="' + esc(ui.parentName || '') + '"></label>' +
        '<label>Email<input name="email" type="email" autocomplete="email" value="' + esc(ui.email || '') + '"></label>' +
        '<label>Allergy note, optional<input name="allergyNote" value="' + esc(ui.allergyNote || '') + '"></label>' +
        '<h2>Party guest waiver</h2>' + guestWaiverFields(party, ui) +
        (ui.error ? '<p class="note">' + esc(ui.error) + '</p>' : '') +
        '<button type="submit" class="big primary">' + (left === 0 ? 'Join the waitlist' : 'RSVP') + '</button></form>';
    }
    var done = '';
    if (ui.done) {
      var shot = ui.done.image && ui.done.image.indexOf('data:image/') === 0
        ? '<img class="sign-preview" alt="Drawn signature" src="' + esc(ui.done.image) + '">'
        : (ui.done.image && ui.done.image.indexOf('<svg') === 0 ? ui.done.image : '');
      done = '<p class="kicker">' + (ui.done.status === 'waitlist' ? 'Waitlist' : 'RSVP saved') + '</p>' +
        '<p>' + esc(ui.done.childLabel) + ' · ' + esc(ui.done.status === 'waitlist' ? 'We will hold a waitlist spot in this preview.' : 'You are on the list.') + '</p>' +
        shot +
        '<p class="quiet">Preview only. Nothing was saved. You can change or cancel this RSVP on this page.</p>' +
        '<button type="button" class="big" data-act="party-edit">Change RSVP</button>' +
        '<button type="button" class="big" data-act="party-cancel">Cancel RSVP</button>';
    }
    var rules = party.brand === 'goninja'
      ? '<p class="note">Every child using the course counts toward the guest cap. A toddler sibling who stays with a parent does not. Watching adults do not RSVP and do not sign.</p>'
      : '';
    var consent = party.locationId === 'goninjaW'
      ? '<p class="quiet">I agree to receive texts from Go Ninja Waunakee about this party. Reply STOP to opt out.</p>'
      : (party.locationId === 'goninjaV'
        ? '<p class="quiet">I agree to receive texts from Go Ninja Verona about this party. Reply STOP to opt out.</p>'
        : '');
    return banner + '<div class="event-body" data-party-page="' + esc(party.slug) + '"><p class="kicker">Birthday party</p><h1>' + esc(copy.headline) + '</h1>' +
      '<p class="meta">' + esc(copy.title) + '</p>' + rules + consent +
      '<p class="when">' + esc(party.when || prettyWhen(party.date, party.time)) + '</p>' +
      '<p class="where">' + esc(party.schoolName || SCHOOLS[party.locationId] || '') + '</p>' +
      '<p class="price">Included</p>' +
      '<p class="spots" data-spots="' + left + '">' + (left === 0 ? 'Full' : left + ' spots left') + '</p>' +
      '<p class="blurb">' + esc(copy.ask) + '</p><p>' + esc(copy.bring) + '</p>' +
      closed + fullNote + (ui.error && !form ? '<p class="note">' + esc(ui.error) + '</p>' : '') + form + done +
      '<p class="quiet">Preview only. Guest RSVP is free. Nothing was charged.</p></div>';
  }

  function staffGroups(now, allow) {
    var today = chicagoToday(now);
    var rows = sampleParties(now).filter(function (row) { return !allow || allow(row.locationId); });
    function card(row) {
      var tally = counts(row.guests);
      return {
        id: row.id,
        childName: row.childFirst + ' ' + row.childLast,
        when: prettyWhen(row.date, row.time),
        schoolName: SCHOOLS[row.locationId] || row.locationId,
        rsvped: tally.rsvped,
        capacity: row.guestCapacity,
        waiversMissing: tally.waiversMissing,
        window: hostWindow(row, now),
      };
    }
    rows.sort(function (a, b) { return a.date.localeCompare(b.date) || a.time.localeCompare(b.time); });
    return {
      today: rows.filter(function (row) { return row.date === today; }).map(card),
      upcoming: rows.filter(function (row) { return row.date > today && hostWindow(row, now) === 'open'; }).map(card),
      recent: rows.filter(function (row) { return row.date < today && hostWindow(row, now) === 'readonly'; }).map(card),
    };
  }

  function cardButton(row) {
    return '<button type="button" class="card party-card" data-act="party-open" data-id="' + esc(row.id) + '"><strong>' + esc(row.childName) + '</strong><span>' + esc(row.schoolName) + ' · ' + esc(row.when) + '</span><span class="meta">' + row.rsvped + ' RSVP\'d · ' + row.capacity + ' spots · ' + row.waiversMissing + ' waiver missing</span></button>';
  }

  function staffListHtml(groups) {
    function block(title, rows) {
      return '<h2>' + title + '</h2>' + (rows.length ? rows.map(cardButton).join('') : '<p class="quiet">None.</p>');
    }
    return '<section class="party-board" data-party-board="list"><p class="kicker">Parties</p><h1>Today and upcoming</h1>' +
      '<p class="lede">RSVP counts update from the sample list. Nothing is sent.</p>' +
      block('Today', groups.today) + block('Upcoming', groups.upcoming) + block('Started', groups.recent) +
      '<button type="button" class="textbtn" data-act="party-close">Back to today</button></section>';
  }

  function staffDetailHtml(party, opts) {
    opts = opts || {};
    var tally = counts(party.guests);
    var guests = (party.guests || []).filter(function (row) { return row.status !== 'cancelled'; });
    var list = guests.map(function (row) {
      return '<li><strong>' + esc(row.childFirst + ' ' + row.childLast) + '</strong><span>Age ' + esc(row.age) + ' · ' + esc(row.parentName) + ' · ' + esc(row.parentEmail) + '</span><span class="meta">' + (row.waiverAccepted ? 'Waiver signed' : 'Waiver missing') + (row.allergyNote ? ' · Allergy: ' + esc(row.allergyNote) : '') + ' · ' + esc(row.status) + ' · ' + esc(prettyRsvp(row.rsvpedAt)) + '</span></li>';
    }).join('');
    var sheets = '<section class="party-sheets"><h2>Check-in sheet</h2><ul>' + guests.map(function (row) {
      return '<li>' + esc(row.childFirst + ' ' + row.childLast) + ' · age ' + esc(row.age) + (row.allergyNote ? ' · ' + esc(row.allergyNote) : '') + '</li>';
    }).join('') + '</ul><h2>Waiver sheet</h2><ul>' + guests.map(function (row) {
      return '<li>' + esc(row.childFirst + ' ' + row.childLast) + ' · ' + (row.waiverAccepted ? 'signed by ' + esc(row.waiverSigner) : 'missing') + '</li>';
    }).join('') + '</ul></section>';
    var leads = '';
    if (opts.leadsOpen) {
      var coming = guests.filter(function (row) { return row.status === 'rsvp'; });
      leads = '<div class="note" data-lead-preview="true"><strong>Party-guest lead preview</strong><p>These guests would be tagged party guest. The follow-up is not sent.</p><ul>' +
        coming.map(function (row) { return '<li>' + esc(childLabel(row)) + ' · ' + esc(row.parentName) + '</li>'; }).join('') +
        '</ul><p class="meta">Subject: Thanks for celebrating with us. Delivery: not sent.</p></div>';
    }
    return '<section class="party-board" data-party-board="detail"><button type="button" class="textbtn" data-act="party-back">All parties</button>' +
      '<img class="party-logo" src="' + logo(party.brand, false) + '" alt="' + (party.brand === 'goninja' ? 'Go Ninja' : 'LVLUP') + '">' +
      '<h1>' + esc(party.childFirst + ' ' + party.childLast) + '</h1>' +
      '<p>' + esc(prettyWhen(party.date, party.time)) + ' · ' + esc(SCHOOLS[party.locationId] || '') + '</p>' +
      '<p class="meta">' + tally.rsvped + ' RSVP\'d · ' + party.guestCapacity + ' spots · ' + tally.waiversMissing + ' waiver missing</p>' +
      '<p class="meta">Host: ' + esc(party.hostName) + ' · ' + esc(party.hostEmail) + '</p>' +
      '<ul class="party-guests">' + list + '</ul>' + sheets +
      '<button type="button" class="big" data-act="party-print">Print check-in and waiver sheets</button>' +
      '<button type="button" class="big" data-act="party-leads" data-id="' + esc(party.id) + '">Preview party-guest leads</button>' +
      leads + '<p class="quiet">Preview only. Nothing was sent.</p></section>';
  }

  function bookFromPreview(input) {
    var pack = PACKAGES[input.packageId];
    if (!pack) return null;
    var bits = String(input.childName || '').trim().split(/\s+/);
    if (bits.length < 2) return null;
    var first = bits.slice(0, -1).join(' ');
    var last = bits[bits.length - 1];
    var slug = (first + last).toLowerCase().replace(/[^a-z0-9]/g, '');
    var taken = {};
    sampleParties(new Date()).forEach(function (row) { taken[row.slug] = true; });
    if (taken[slug]) {
      var n = 2;
      while (taken[slug + '-' + n]) n += 1;
      slug = slug + '-' + n;
    }
    var alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var token = 'samplehost';
    for (var i = 0; i < 24; i++) token += alphabet[Math.floor(Math.random() * alphabet.length)];
    var brand = brandFor(input.locationId);
    var capacity = input.guestCapacity || pack.guestCapacity || DEFAULT_CAPACITY;
    var row = finish({
      id: 'party-' + slug,
      brand: brand,
      locationId: input.locationId,
      date: input.date,
      time: input.time,
      packageId: input.packageId,
      packageName: pack.name,
      guestCapacity: capacity,
      hostName: input.hostName,
      hostEmail: input.hostEmail,
      hostMemberId: input.hostMemberId || null,
      childFirst: first,
      childLast: last,
      childAge: String(input.childAge || ''),
      slug: slug,
      hostToken: token,
      fullPolicy: 'waitlist',
      hostViewDays: 7,
      guests: [],
    });
    var saved = readStore('lvlupPartyBookings');
    saved.push(row);
    writeStore('lvlupPartyBookings', saved);
    return row;
  }

  root.CrmParties = {
    sampleParties: sampleParties,
    partyCopy: partyCopy,
    findSlug: findSlug,
    findToken: findToken,
    findId: findId,
    partiesForMember: partiesForMember,
    hostView: hostView,
    hostHtml: hostHtml,
    guestHtml: guestHtml,
    staffGroups: staffGroups,
    staffListHtml: staffListHtml,
    staffDetailHtml: staffDetailHtml,
    bookFromPreview: bookFromPreview,
    waiverStep: waiverStep,
    guestWaiverFields: guestWaiverFields,
    spots: spots,
    hostWindow: hostWindow,
    reminder: reminder,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
