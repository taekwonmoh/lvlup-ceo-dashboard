'use strict';

/**
 * Waiver library for the sandbox preview and the dry-run API.
 * Templates, rules, and signing live here so memberships, events, and parties
 * can call requiredWaivers without a second copy of the rules.
 * Sample names only. WAIVER_ENFORCEMENT_ENABLED stays off.
 * Nothing here is stored on a server, and nothing is sent.
 * The consent line is ESIGN/UETA-style sample text. It is not legal advice.
 */
(function (root) {
  var PHONE = /\{phone[^}]*\}|\b(?:tel|sms):|(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/i;
  var DESK_CONSENT = 'I agree that this electronic signature is the same as a handwritten signature under the federal ESIGN Act and the Uniform Electronic Transactions Act (UETA). I can ask the school for a paper copy.';
  var CONSENT = DESK_CONSENT + ' This is sample text in a preview. It is not legal advice.';
  var FLAGS = { enabled: false, enforced: false, persisted: false, dryRun: true, sends: false, charges: false, waiverEnforcement: '0' };
  var SCHOOLS = {
    waunakee: 'Waunakee',
    eastmad: 'East Madison',
    verona: 'Verona',
    deforest: 'DeForest',
    goninjaW: 'Go Ninja Waunakee',
    goninjaV: 'Go Ninja Verona',
  };
  var MERGE_KEYS = ['participant_name', 'guardian_name', 'date', 'school', 'brand'];
  var RELATIONSHIPS = ['Parent', 'Guardian', 'Grandparent'];
  var PLAN_LABELS = {
    tkd: 'TKD',
    goninja: 'Go Ninja',
    fitboxing: 'Fitboxing',
    mini_tigers: 'Mini Tigers',
    trial: 'Trial',
  };
  var EVENT_LABELS = {
    tournament: 'Tournament',
    seminar: 'Seminar',
    camp: 'Camp',
    belt_test: 'Belt test',
    parents_night_out: "Parents' Night Out",
    clinic: 'Clinic',
  };
  var CODE_CONTEXT = {
    birthday_waiver_host: { kind: 'party', partyRole: 'host', brand: 'goninja' },
    goninja_waiver: { kind: 'party', partyRole: 'host', brand: 'goninja' },
    birthday_waiver_guest: { kind: 'party', partyRole: 'guest', brand: 'goninja' },
  };

  function fail(code, message) {
    var err = new Error(message);
    err.code = code;
    throw err;
  }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function rotr(n, x) { return (x >>> n) | (x << (32 - n)); }

  function utf8(text) {
    var bytes = [];
    var value = String(text);
    for (var i = 0; i < value.length; i++) {
      var code = value.charCodeAt(i);
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
    return bytes;
  }

  function sha256(message) {
    var K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var bytes = utf8(message);
    var bitLen = bytes.length * 8;
    bytes.push(0x80);
    while ((bytes.length % 64) !== 56) bytes.push(0);
    var hi = Math.floor(bitLen / 0x100000000);
    var lo = bitLen >>> 0;
    var i;
    for (i = 3; i >= 0; i--) bytes.push((hi >>> (i * 8)) & 0xff);
    for (i = 3; i >= 0; i--) bytes.push((lo >>> (i * 8)) & 0xff);
    for (var off = 0; off < bytes.length; off += 64) {
      var w = new Array(64);
      for (i = 0; i < 16; i++) {
        w[i] = ((bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3]) >>> 0;
      }
      for (i = 16; i < 64; i++) {
        var s0 = (rotr(7, w[i - 15]) ^ rotr(18, w[i - 15]) ^ (w[i - 15] >>> 3)) >>> 0;
        var s1 = (rotr(17, w[i - 2]) ^ rotr(19, w[i - 2]) ^ (w[i - 2] >>> 10)) >>> 0;
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i++) {
        var S1 = (rotr(6, e) ^ rotr(11, e) ^ rotr(25, e)) >>> 0;
        var ch = ((e & f) ^ ((~e >>> 0) & g)) >>> 0;
        var temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        var S0 = (rotr(2, a) ^ rotr(13, a) ^ rotr(22, a)) >>> 0;
        var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        var temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0;
      H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0;
      H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0;
      H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0;
      H[7] = (H[7] + h) >>> 0;
    }
    return H.map(function (part) { return ('00000000' + part.toString(16)).slice(-8); }).join('');
  }

  function section(id, title, mark, body) {
    return { id: id, title: title, mark: mark, body: body };
  }

  function version(code, number, requireResign, body, sections) {
    return {
      id: code + '-v' + number,
      number: number,
      requireResign: requireResign === true,
      published: true,
      body: body,
      sections: sections,
    };
  }

  function membershipSections(extra) {
    return [
      section('risk', 'Assumption of risk', 'initials', 'Training includes contact, falls, and games. I accept that risk for {participant_name}.'),
      section('medical', 'Emergency care', 'checkbox', 'If staff cannot reach the guardian, they may get emergency care for {participant_name}.'),
      section('rules', 'School rules', 'checkbox', extra || 'I will follow the school rules at {school}.'),
    ];
  }

  function buildSeed() {
    var lvlupBody = '**{brand} membership waiver**\n\nThis sample waiver is for {participant_name}. Guardian: {guardian_name}. School: {school}. Date: {date}.\n\nIt replaces the GymDesk membership document for this preview. It is not a live waiver and it is not legal advice.';
    var templates = [
      {
        code: 'lvlup_membership',
        title: 'LVLUP Membership Waiver',
        brand: 'lvlup',
        optional: false,
        perSubject: false,
        documentCodes: [],
        versions: [
          version('lvlup_membership', 1, false, lvlupBody + '\n\nVersion 1 sample.', membershipSections()),
          version('lvlup_membership', 2, true, lvlupBody + '\n\nVersion 2 adds a clearer emergency-care section. A new signature is required.', membershipSections('I will follow the school rules at {school}. Version 2.')),
        ],
      },
      {
        code: 'goninja_membership',
        title: 'Go Ninja Membership Waiver',
        brand: 'goninja',
        optional: false,
        perSubject: false,
        documentCodes: ['birthday_waiver_host', 'goninja_waiver'],
        versions: [
          version('goninja_membership', 1, false, '**Go Ninja waiver**\n\nThis is the sample Go Ninja waiver for {participant_name} at {school} on {date}. The first birthday-party booking at Go Ninja Waunakee or Go Ninja Verona asks for this waiver. Later bookings are covered once this version is signed.\n\nGuardian: {guardian_name}.', membershipSections('I understand Go Ninja games include running, climbing, and obstacles.')),
        ],
      },
      {
        code: 'event_tournament',
        title: 'Event/Tournament Waiver',
        brand: 'both',
        optional: false,
        perSubject: true,
        documentCodes: [],
        versions: [
          version('event_tournament', 1, false, '**Event waiver**\n\n{participant_name} is attending an event at {school} ({brand}) on {date}. This copy stays with this event only.', [
            section('event_risk', 'Event risk', 'initials', 'I understand this event can include contact, games, or a tournament.'),
            section('event_rules', 'Event rules', 'checkbox', 'I will follow the event rules and the staff instructions.'),
          ]),
        ],
      },
      {
        code: 'party_guest',
        title: 'Party Guest Waiver',
        brand: 'both',
        optional: false,
        perSubject: true,
        documentCodes: ['birthday_waiver_guest'],
        versions: [
          version('party_guest', 1, false, '**Party guest waiver**\n\n{participant_name} is a guest at a party at {school} on {date}. A guest signs this during RSVP. The host waiver is separate.', [
            section('guest_risk', 'Guest risk', 'initials', 'I understand party games can include running and obstacles.'),
            section('guest_pick', 'Pickup', 'checkbox', 'The guardian named here may pick up {participant_name}.'),
          ]),
        ],
      },
      {
        code: 'fitboxing_adult',
        title: 'Fitboxing/Adult Waiver',
        brand: 'lvlup',
        optional: false,
        perSubject: false,
        documentCodes: [],
        versions: [
          version('fitboxing_adult', 1, false, '**Fitboxing waiver**\n\nThis adult sample is for {participant_name} at {school} on {date}. Fitboxing is a Waunakee plan.', [
            section('fit_risk', 'Training risk', 'initials', 'I understand fitboxing includes striking pads and conditioning.'),
            section('fit_health', 'Health', 'checkbox', 'I am responsible for stopping if I feel unwell.'),
          ]),
        ],
      },
      {
        code: 'photo_release',
        title: 'Photo/Media Release',
        brand: 'both',
        optional: true,
        perSubject: false,
        documentCodes: [],
        versions: [
          version('photo_release', 1, false, '**Photo release**\n\nOptional. {brand} may use a photo of {participant_name} from {school} in a recap. Declining this does not block class.', [
            section('photo_ok', 'Media permission', 'checkbox', 'I allow sample recap photos of {participant_name}. This is optional.'),
          ]),
        ],
      },
      {
        code: 'trial_class',
        title: 'Trial Class Waiver',
        brand: 'both',
        optional: false,
        perSubject: false,
        documentCodes: [],
        versions: [
          version('trial_class', 1, false, '**Trial class waiver**\n\n{participant_name} is trying a class at {school} on {date}. Guardian: {guardian_name}.', [
            section('trial_risk', 'Trial risk', 'initials', 'I understand a trial class includes the same activity as a regular class.'),
            section('trial_once', 'One trial', 'checkbox', 'This signature covers the trial visit described here.'),
          ]),
        ],
      },
    ];
    var rules = [
      rule('m-tkd', 'membership', 'tkd', 'lvlup_membership', '', ''),
      rule('m-ninja', 'membership', 'goninja', 'goninja_membership', '', ''),
      rule('m-fit', 'membership', 'fitboxing', 'fitboxing_adult', '', 'lvlup'),
      rule('m-mini', 'membership', 'mini_tigers', 'lvlup_membership', '', ''),
      rule('m-trial', 'membership', 'trial', 'trial_class', '', ''),
      rule('e-tournament', 'event', 'tournament', 'event_tournament', '', ''),
      rule('e-seminar', 'event', 'seminar', 'event_tournament', '', ''),
      rule('e-camp', 'event', 'camp', 'event_tournament', '', ''),
      rule('e-belt', 'event', 'belt_test', 'event_tournament', '', ''),
      rule('e-pno', 'event', 'parents_night_out', 'event_tournament', '', ''),
      rule('e-clinic', 'event', 'clinic', 'event_tournament', '', ''),
      rule('p-host-ninja', 'party', 'host', 'goninja_membership', '', 'goninja'),
      rule('p-host-lvlup', 'party', 'host', 'lvlup_membership', '', 'lvlup'),
      rule('p-guest', 'party', 'guest', 'party_guest', '', ''),
    ];
    return {
      templates: templates,
      rules: rules,
      overrides: [],
      signatures: [
        sampleSignature('riley', 'Riley Sample', 'lvlup_membership', 2, true),
        sampleSignature('skyler', 'Skyler Sample', 'lvlup_membership', 2, false),
        sampleSignature('blake', 'Blake Sample', 'lvlup_membership', 2, true),
        sampleSignature('parker', 'Parker Sample', 'lvlup_membership', 1, true),
      ],
    };
  }

  function rule(id, kind, type, templateCode, locationId, brand) {
    return { id: id, kind: kind, type: type, templateCode: templateCode, locationId: locationId || '', brand: brand || '', required: true };
  }

  function sampleSignature(personId, name, templateCode, versionNumber, minor) {
    var versionId = templateCode + '-v' + versionNumber;
    return {
      id: 'sig-' + personId + '-' + templateCode + '-v' + versionNumber,
      templateCode: templateCode,
      versionId: versionId,
      versionNumber: versionNumber,
      subjectKind: 'membership',
      subjectId: personId,
      participantId: personId,
      participantName: name,
      minor: minor,
      guardianName: minor ? 'Jordan Sample' : '',
      relationship: minor ? 'Parent' : '',
      method: 'typed',
      signatureData: minor ? 'Jordan Sample' : name,
      initials: { risk: 'JS' },
      checks: { medical: true, rules: true },
      consentAccepted: true,
      signedAt: '2026-11-02T15:00:00.000Z',
      ip: 'sample',
      userAgent: 'sample',
      documentHash: sha256(versionId + '\n' + personId),
      signerGroupId: 'grp-' + personId,
      dryRun: true,
    };
  }

  var SEED = null;
  function seed() {
    if (!SEED) SEED = buildSeed();
    return clone(SEED);
  }

  function current() {
    return root.CrmWaivers && root.CrmWaivers._state ? root.CrmWaivers._state : seed();
  }

  function use(state) {
    root.CrmWaivers._state = state;
    return state;
  }

  function ensureState(saved) {
    var base = seed();
    if (!saved || typeof saved !== 'object') return base;
    if (Array.isArray(saved.templates) && saved.templates.length) base.templates = saved.templates;
    if (Array.isArray(saved.rules)) base.rules = saved.rules;
    if (Array.isArray(saved.overrides)) base.overrides = saved.overrides;
    if (Array.isArray(saved.signatures)) base.signatures = saved.signatures;
    return base;
  }

  function snapshot(state) {
    var src = state || current();
    return { templates: src.templates, rules: src.rules, overrides: src.overrides, signatures: src.signatures };
  }

  function templates(state) { return (state || current()).templates; }

  function templateByCode(code, state) {
    return templates(state).filter(function (row) { return row.code === code; })[0] || null;
  }

  function currentVersion(template, locationId) {
    var published = (template.versions || []).filter(function (row) { return row.published !== false; });
    if (locationId) {
      var own = published.filter(function (row) { return (row.locationId || '') === locationId; });
      published = own.length ? own : published.filter(function (row) { return !row.locationId; });
    } else {
      var schools = {};
      published.forEach(function (row) { if (row.locationId) schools[row.locationId] = true; });
      var ids = Object.keys(schools);
      if (ids.length !== 1 || published.some(function (row) { return !row.locationId; })) {
        var shared = published.filter(function (row) { return !row.locationId; });
        if (shared.length) published = shared;
      }
    }
    published.sort(function (a, b) { return a.number - b.number; });
    return published[published.length - 1] || null;
  }

  function versionByNumber(template, number) {
    return (template.versions || []).filter(function (row) { return row.number === number; })[0] || null;
  }

  function peopleCatalog() {
    return [
      { id: 'riley', first: 'Riley', last: 'Sample', age: 10, school: 'waunakee', program: 'Taekwondo', planId: 'core', role: 'student' },
      { id: 'avery', first: 'Avery', last: 'Sample', age: 8, school: 'goninjaW', program: 'Go Ninja', planId: 'movement', role: 'student' },
      { id: 'parker', first: 'Parker', last: 'Sample', age: 4, school: 'eastmad', program: 'Taekwondo', programCode: 'mini_tiger', planId: 'mini-1x', role: 'student' },
      { id: 'jordan', first: 'Jordan', last: 'Sample', age: 40, school: 'waunakee', role: 'parent' },
      { id: 'casey', first: 'Casey', last: 'Sample', age: 6, school: 'waunakee', program: 'Taekwondo', planId: 'trial', role: 'lead', tag: 'Trial' },
      { id: 'skyler', first: 'Skyler', last: 'Sample', age: 18, school: 'verona', program: 'Taekwondo', planId: 'core', role: 'student' },
      { id: 'blake', first: 'Blake', last: 'Sample', age: 11, school: 'verona', program: 'Taekwondo', planId: 'core', role: 'student' },
      { id: 'morgan', first: 'Morgan', last: 'Sample', age: 7, school: 'goninjaV', program: 'Go Ninja', planId: 'movement', role: 'student' },
      { id: 'quinn', first: 'Quinn', last: 'Sample', age: 11, school: 'deforest', program: 'Taekwondo', planId: 'core', role: 'student' },
    ];
  }

  function personById(id) {
    return peopleCatalog().filter(function (row) { return row.id === id; })[0] || null;
  }

  function containsPhone(value) { return PHONE.test(String(value || '')); }

  function cleanName(value, label) {
    var text = String(value || '').trim().replace(/\s+/g, ' ');
    if (text.length < 2 || text.length > 80) fail('bad_name', label + ' is required.');
    if (containsPhone(text) || /https?:|tel:|sms:/i.test(text)) fail('phone_not_accepted', 'A name cannot include a phone number.');
    return text;
  }

  function isMinor(person) {
    if (!person) return true;
    if (person.role === 'parent') return false;
    if (person.birthDate && /^\d{4}-\d{2}-\d{2}$/.test(person.birthDate)) {
      var parts = person.birthDate.split('-').map(Number);
      var adult = Date.UTC(parts[0] + 18, parts[1] - 1, parts[2]);
      var today = Date.parse(String(person.today || '2026-12-01') + 'T00:00:00Z');
      return today < adult;
    }
    if (person.age != null && person.age !== '' && Number.isFinite(Number(person.age))) return Number(person.age) < 18;
    return person.minor !== false;
  }

function planTypesOf(person) {
  var programs = person.programs || [];
  if (person.planId === 'trial' || person.tag === 'Trial' || person.role === 'lead' || person.status === 'lead') return ['trial'];
  var types = [];
  var mini = person.planId === 'mini-1x' || person.programCode === 'mini_tiger' || programs.indexOf('mini_tigers') >= 0;
  if (mini) types.push('mini_tigers');
  if (programs.indexOf('fitboxing') >= 0 || person.planId === 'fitboxing' || person.planId === 'fitboxing-2x') types.push('fitboxing');
  var ninja = programs.indexOf('movement') >= 0 || programs.indexOf('afterschool') >= 0 || person.program === 'Go Ninja' || person.programCode === 'goninja' || String(person.school || '').indexOf('goninja') === 0;
  if (ninja) types.push('goninja');
  if (!mini && !ninja && (programs.indexOf('tkd') >= 0 || person.program === 'Taekwondo' || person.programCode === 'songahm' || person.programCode === 'tiger' || person.planId === 'core')) types.push('tkd');
  if (!types.length && person.role !== 'parent') types.push('tkd');
  return types.filter(function (type, index) { return types.indexOf(type) === index; });
}

  function brandOf(locationId, hint) {
    if (hint === 'goninja' || hint === 'lvlup') return hint;
    if (String(locationId || '').indexOf('goninja') === 0) return 'goninja';
    return 'lvlup';
  }

  function eventTypeOf(value) {
    var text = String(value || '').toLowerCase().replace(/['’]/g, '');
    if (!text) return '';
    if (text.indexOf('tournament') >= 0) return 'tournament';
    if (text.indexOf('seminar') >= 0) return 'seminar';
    if (text.indexOf('summer') >= 0 || text === 'camp' || text.indexOf('camp') >= 0) return 'camp';
    if (text.indexOf('belt') >= 0) return 'belt_test';
    if (text.indexOf('parent') >= 0 || text === 'pno' || text === 'parents_night_out') return 'parents_night_out';
    if (text.indexOf('clinic') >= 0) return 'clinic';
    if (EVENT_LABELS[text]) return text;
    return '';
  }

  function participantFrom(person) {
    if (!person) return { id: '', name: '', minor: true };
    var name = person.name || [person.first, person.last].filter(Boolean).join(' ');
    return {
      id: person.id || '',
      name: name,
      age: person.age,
      birthDate: person.birthDate || '',
      minor: isMinor(person),
      role: person.role || '',
    };
  }

  function contextForPerson(person, extra) {
    extra = extra || {};
    var base = {
      kind: 'membership',
      planTypes: planTypesOf(person || {}),
      brand: brandOf(person && person.school, extra.brand),
      locationId: (person && person.school) || extra.locationId || '',
      subjectKind: 'membership',
      subjectId: person && person.id || '',
      participant: participantFrom(person),
    };
    return Object.assign(base, extra, { participant: extra.participant || base.participant });
  }

  function specificity(rule) {
    return (rule.locationId ? 4 : 0) + (rule.brand ? 2 : 0);
  }

  function ruleMatches(rule, kind, type, templateCode, context) {
    if (rule.kind !== kind || rule.type !== type || rule.templateCode !== templateCode) return false;
    if (rule.locationId && rule.locationId !== context.locationId) return false;
    if (rule.brand && rule.brand !== context.brand) return false;
    return true;
  }

  function winningRule(matches) {
    if (!matches.length) return null;
    matches.sort(function (a, b) {
      var score = specificity(b) - specificity(a);
      if (score) return score;
      return (a.required === false ? 0 : 1) - (b.required === false ? 0 : 1);
    });
    return matches[0];
  }

  function typesFor(context) {
    var kind = context.kind || 'membership';
    var rows = [];
    if (kind === 'membership' || kind === 'checkin') {
      var plans = context.planTypes || (context.planType ? [context.planType] : []);
      plans.forEach(function (type) { rows.push(['membership', type]); });
    }
    if (kind === 'event' || context.eventType) {
      var eventType = eventTypeOf(context.eventType);
      if (eventType) rows.push(['event', eventType]);
    }
    if (kind === 'party' || context.partyRole) {
      if (context.partyRole === 'host' || context.partyRole === 'guest') rows.push(['party', context.partyRole]);
    }
    return rows;
  }

  function requiredWaivers(context, state) {
    state = state || current();
    context = normalizeContext(context || {});
    var required = [];
    var seen = {};
    templates(state).forEach(function (template) {
      typesFor(context).forEach(function (pair) {
        var matches = state.rules.filter(function (row) {
          return ruleMatches(row, pair[0], pair[1], template.code, context);
        });
        var won = winningRule(matches);
        if (won && won.required !== false && !seen[template.code]) {
          seen[template.code] = true;
          required.push(template);
        }
      });
    });
    (context.overrides || state.overrides || []).forEach(function (row) {
      if (!row || row.subjectId !== context.subjectId || row.subjectKind !== context.subjectKind) return;
      if (row.mode === 'remove') required = required.filter(function (template) { return template.code !== row.templateCode; });
      if (row.mode === 'add' && !required.some(function (template) { return template.code === row.templateCode; })) {
        var added = templateByCode(row.templateCode, state);
        if (added) required.push(added);
      }
    });
    (context.overrides || []).forEach(function (row) {
      if (!row || row.subjectId) return;
      if (row.mode === 'remove') required = required.filter(function (template) { return template.code !== row.templateCode; });
      if (row.mode === 'add') {
        var extra = templateByCode(row.templateCode, state);
        if (extra && !required.some(function (template) { return template.code === extra.code; })) required.push(extra);
      }
    });
    var signed = (context.signed || state.signatures || []).filter(Boolean);
    var missing = [];
    var resign = [];
    var satisfied = [];
    required.forEach(function (template) {
      var currentRow = currentVersion(template, context.locationId);
      var cover = signed.filter(function (sig) { return signatureCovers(sig, template, context); });
      var item = packItem(template, currentRow, cover[0] || null);
      if (!cover.length) {
        var older = signed.filter(function (sig) {
          if (sig.templateCode !== template.code) return false;
          if (sig.participantId && context.participant && context.participant.id && sig.participantId !== context.participant.id) return false;
          if (template.perSubject && context.subjectId && sig.subjectId && sig.subjectId !== context.subjectId) return false;
          return true;
        })[0];
        if (older) resign.push(packItem(template, currentRow, older));
        else missing.push(item);
      } else satisfied.push(item);
    });
    return Object.assign({
      required: required.map(function (template) { return packItem(template, currentVersion(template, context.locationId), null); }),
      missing: missing,
      resign: resign,
      satisfied: satisfied,
      prompt: missing.length + resign.length > 0,
    }, FLAGS);
  }

  function normalizeContext(context) {
    var next = Object.assign({}, context);
    if (next.documentCode && CODE_CONTEXT[next.documentCode]) {
      next = Object.assign({}, CODE_CONTEXT[next.documentCode], next);
    }
    next.brand = brandOf(next.locationId, next.brand);
    next.participant = next.participant || { id: next.participantId || '', name: next.participantName || '', age: next.age, minor: next.minor };
    if (!next.participant.id && next.participantId) next.participant.id = next.participantId;
    if (next.participant.minor == null) next.participant.minor = isMinor(next.participant);
    next.subjectKind = next.subjectKind || next.kind || 'membership';
    if (next.kind === 'checkin') next.subjectKind = next.subjectKind === 'checkin' ? 'membership' : next.subjectKind;
    return next;
  }

  function signatureCovers(sig, template, context) {
    if (!sig || sig.templateCode !== template.code) return false;
    if (sig.participantId && context.participant && context.participant.id && sig.participantId !== context.participant.id) return false;
    if (template.perSubject && context.subjectId && sig.subjectId !== context.subjectId) return false;
    var currentRow = currentVersion(template, context.locationId);
    if (!currentRow) return false;
    if (sig.versionId === currentRow.id) return true;
    var sameScope = (sig.locationId || '') === (currentRow.locationId || '');
    if (sameScope && Number(sig.versionNumber) >= currentRow.number) return true;
    var bumped = (template.versions || []).some(function (row) {
      if (row.requireResign !== true) return false;
      if ((row.locationId || '') && (row.locationId || '') !== (context.locationId || '')) return false;
      if ((currentRow.locationId || '') && !(sig.locationId || '') && row.locationId) return true;
      return !(row.locationId || '') && !(sig.locationId || '') && row.number > Number(sig.versionNumber);
    });
    return !bumped;
  }

  function packItem(template, versionRow, signature) {
    return {
      templateCode: template.code,
      title: template.title,
      brand: template.brand,
      optional: template.optional === true,
      perSubject: template.perSubject === true,
      versionId: versionRow ? versionRow.id : '',
      versionNumber: versionRow ? versionRow.number : 0,
      requireResign: versionRow ? versionRow.requireResign === true : false,
      documentCodes: template.documentCodes || [],
      signatureId: signature ? signature.id : '',
      signedVersion: signature ? signature.versionNumber : 0,
    };
  }

  function partyWaivers(role, locationId, state) {
    return requiredWaivers({
      kind: 'party',
      partyRole: role === 'host' ? 'host' : 'guest',
      locationId: locationId || 'goninjaW',
      brand: brandOf(locationId || 'goninjaW'),
      subjectKind: 'party',
      subjectId: 'sample-party',
      participant: { id: 'guest-sample', name: 'Guest Sample', age: 9, minor: true },
    }, state);
  }

  function mergeFields(context) {
    var participant = context.participant || {};
    var guardian = context.guardianName || participant.guardianName || (participant.minor ? 'Guardian' : participant.name || '');
    return {
      participant_name: participant.name || 'Participant',
      guardian_name: guardian || 'Guardian',
      date: context.date || '2026-12-01',
      school: SCHOOLS[context.locationId] || context.schoolName || 'School',
      brand: context.brand === 'goninja' ? 'Go Ninja' : 'LVLUP',
    };
  }

  function applyMerge(source, fields) {
    return String(source || '').replace(/\{(participant_name|guardian_name|date|school|brand)\}/g, function (_match, key) {
      return fields[key] == null ? '' : String(fields[key]);
    });
  }

  function renderMarkup(source, fields) {
    var merged = applyMerge(source, fields);
    var escaped = esc(merged);
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    escaped = escaped.replace(/(^|\n)_([^_\n]+)_(?=\n|$)/g, '$1<em>$2</em>');
    return escaped.split(/\n\n+/).map(function (block) {
      var lines = block.split('\n');
      var list = lines.length > 0 && lines.every(function (line) { return line.indexOf('- ') === 0; });
      if (list) return '<ul>' + lines.map(function (line) { return '<li>' + line.slice(2) + '</li>'; }).join('') + '</ul>';
      return '<p>' + lines.join('<br>') + '</p>';
    }).join('');
  }

  function plainWaiver(versionRow, fields) {
    var parts = [versionRow.id, applyMerge(versionRow.body, fields)];
    (versionRow.sections || []).forEach(function (item) {
      parts.push(item.id + ':' + applyMerge(item.title + '\n' + item.body, fields));
    });
    return parts.join('\n');
  }

  function hashDocument(versionRow, fields) {
    return sha256(plainWaiver(versionRow, fields));
  }

  function cleanIp(value) {
    var ip = String(value || '');
    if (ip === 'sample') return 'sample';
    if (/^(?:203\.0\.113|192\.0\.2|198\.51\.100)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(ip)) return ip;
    return 'sample';
  }

  function cleanAgent(value) {
    var text = String(value || 'sample').replace(/[\r\n]/g, ' ').slice(0, 180);
    if (!text || containsPhone(text) || /tel:|sms:/i.test(text)) return 'sample';
    return text;
  }

  function cleanPoints(points) {
    if (!Array.isArray(points) || points.length < 8) fail('signature_required', 'Draw a signature, or type the name.');
    return points.slice(0, 400).map(function (point) {
      var x = Math.round(Number(point[0]));
      var y = Math.round(Number(point[1]));
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 2000 || y > 400) {
        fail('bad_signature', 'The drawn signature is not valid.');
      }
      return [x, y];
    });
  }

  function encodeDrawn(points) {
    return 'drawn:' + points.map(function (point) { return point[0] + ',' + point[1]; }).join(' ');
  }

  function decodeDrawn(value) {
    var text = String(value || '');
    if (text.indexOf('drawn:') !== 0) return [];
    return text.slice(6).split(' ').map(function (pair) {
      var bits = pair.split(',');
      return [Number(bits[0]), Number(bits[1])];
    }).filter(function (point) { return Number.isFinite(point[0]) && Number.isFinite(point[1]); });
  }

  function signGroup(input, state) {
    state = state || current();
    input = input || {};
    if (input.consentAccepted !== true && input.consent !== true) fail('consent_required', 'Accept the electronic-signature consent to continue.');
    var children = Array.isArray(input.children) ? input.children : [];
    if (!children.length) fail('bad_sign', 'Choose who is signing.');
    var anyMinor = children.some(function (child) { return isMinor(child.participant || child); });
    var guardian = '';
    var relationship = '';
    if (anyMinor) {
      guardian = cleanName(input.guardianName, 'Guardian name');
      if (guardian.split(' ').length < 2) fail('guardian_required', 'A guardian first and last name is required for a minor.');
      relationship = String(input.relationship || '');
      if (RELATIONSHIPS.indexOf(relationship) < 0) fail('guardian_required', 'Choose how the signer is related.');
    }
    var method = input.method === 'drawn' ? 'drawn' : 'typed';
    var signatureData = '';
    var signatureImage = '';
    var typedName = '';
    var drawnSignature = '';
    var typedRaw = String(input.typedName || '').trim();
    if (!typedRaw && method === 'typed') typedRaw = String(input.signature || input.signatureData || '').trim();
    if (typedRaw) typedName = cleanName(typedRaw, 'Typed name');
    var hasPoints = Array.isArray(input.points) && input.points.length >= 8;
    if (method === 'drawn' || hasPoints) {
      drawnSignature = encodeDrawn(cleanPoints(input.points));
      if (method === 'drawn') {
        signatureData = drawnSignature;
        signatureImage = cleanSignatureImage(input.signatureImage, signatureData);
      }
    }
    if (method !== 'drawn') signatureData = cleanName(input.signature || input.signatureData || typedName, 'Typed signature');
    var signedAt = String(input.signedAt || new Date().toISOString());
    if (!/^\d{4}-\d{2}-\d{2}T/.test(signedAt)) fail('bad_sign', 'The signature time is not valid.');
    var group = 'grp-' + sha256(signedAt + '|' + children.map(function (child) { return (child.participant || child).id || (child.participant || child).name; }).join('|')).slice(0, 12);
    var records = children.map(function (child) {
      var participant = participantFrom(child.participant || child);
      participant.name = cleanName(participant.name, 'Participant name');
      var code = child.templateCode;
      var template = templateByCode(code, state);
      if (!template) fail('unknown_template', 'That waiver is not in the library.');
      var versionRow = currentVersion(template, child.locationId || input.locationId || '');
      var initials = child.initials || {};
      var checks = child.checks || {};
      (versionRow.sections || []).forEach(function (item) {
        if (item.mark === 'initials') {
          var mark = String(initials[item.id] || '').trim();
          if (!/^[A-Za-z]{1,4}$/.test(mark)) fail('initials_required', 'Initial ' + item.title + '.');
        }
        if (item.mark === 'checkbox' && checks[item.id] !== true) fail('section_required', 'Check ' + item.title + '.');
      });
      var minor = isMinor(participant);
      var context = {
        participant: participant,
        guardianName: minor ? guardian : participant.name,
        locationId: child.locationId || input.locationId || '',
        brand: child.brand || input.brand || '',
        date: input.date || String(signedAt).slice(0, 10),
      };
      var fields = mergeFields(context);
      var record = {
        id: 'sig-' + sha256(group + '|' + participant.id + '|' + versionRow.id).slice(0, 16),
        templateCode: template.code,
        title: template.title,
        versionId: versionRow.id,
        versionNumber: versionRow.number,
        subjectKind: child.subjectKind || input.subjectKind || input.kind || 'membership',
        subjectId: child.subjectId || input.subjectId || participant.id,
        participantId: participant.id,
        participantName: participant.name,
        minor: minor,
        guardianName: minor ? guardian : '',
        relationship: minor ? relationship : '',
        method: method,
        signatureData: signatureData,
        signatureImage: signatureImage,
        typedName: typedName,
        drawnSignature: drawnSignature,
        signedText: plainWaiver(versionRow, fields),
        initials: initials,
        checks: checks,
        consentAccepted: true,
        consentText: input.desk ? DESK_CONSENT : CONSENT,
        signedAt: signedAt,
        ip: cleanIp(input.ip),
        userAgent: cleanAgent(input.userAgent),
        documentHash: hashDocument(versionRow, fields),
        signerGroupId: group,
        dryRun: true,
        persisted: false,
      };
      record.html = printHtml(record, versionRow, fields);
      return record;
    });
    return Object.assign({ signerGroupId: group, records: records }, FLAGS);
  }

  function cleanSignatureImage(value, signatureData) {
    var text = String(value || '');
    var svg = svgFor(signatureData);
    if (text.indexOf('data:image/png;base64,') === 0 && text.length > 32 && text.length < 200000 && !/tel:|sms:|https?:/i.test(text)) return text;
    return svg;
  }

  function signatureLook(record) {
    if (record.signatureImage && record.signatureImage.indexOf('data:image/png;base64,') === 0) {
      return '<img alt="Drawn signature" src="' + esc(record.signatureImage) + '">';
    }
    if (record.method === 'drawn') return record.signatureImage && record.signatureImage.indexOf('<svg') === 0 ? record.signatureImage : svgFor(record.signatureData);
    return '<p class="typed-sign">' + esc(record.signatureData) + '</p>';
  }

  function svgFor(signatureData) {
    var points = decodeDrawn(signatureData);
    if (points.length < 2) return '';
    var d = points.map(function (point, index) { return (index ? 'L' : 'M') + point[0] + ' ' + point[1]; }).join(' ');
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 140" width="320" height="140"><path d="' + d + '" fill="none" stroke="#0b0f17" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function printHtml(record, versionRow, fields) {
    var signature = record.method === 'drawn'
      ? (record.signatureImage && record.signatureImage.indexOf('data:image/') === 0
        ? '<img alt="Drawn signature" src="' + esc(record.signatureImage) + '">'
        : svgFor(record.signatureData))
      : '<p class="typed">' + esc(record.signatureData) + '</p>';
    var body = versionRow ? renderMarkup(versionRow.body, fields) : '';
    var sections = versionRow ? (versionRow.sections || []).map(function (item) {
      return '<h2>' + esc(item.title) + '</h2>' + renderMarkup(item.body, fields);
    }).join('') : '';
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>' + esc(record.title || 'Signed waiver') + '</title><style>body{font-family:Georgia,serif;color:#0b0f17;margin:32px;line-height:1.45}h1{font-family:sans-serif} .meta{color:#445;font-size:13px}.typed{font-family:cursive;font-size:28px} .box{border-top:1px solid #ccc;margin-top:24px;padding-top:12px}</style></head><body>' +
      '<p class="meta">Sample signed copy. Not legal advice. Not stored on a server.</p>' +
      '<h1>' + esc(record.title || 'Waiver') + '</h1>' +
      '<p class="meta">Version ' + esc(record.versionId) + ' · ' + esc(record.participantName) + (record.minor ? ' · signed by ' + esc(record.guardianName) + ' (' + esc(record.relationship) + ')' : '') + '</p>' +
      body + sections +
      '<div class="box"><p>Signature</p>' + signature +
      '<p class="meta">' + esc(record.signedAt) + ' · ' + esc(record.ip) + ' · hash ' + esc(record.documentHash) + '</p>' +
      '<p>' + esc(CONSENT) + '</p></div></body></html>';
  }

  function shortTitle(code) {
    return {
      lvlup_membership: 'LVLUP',
      goninja_membership: 'Go Ninja',
      event_tournament: 'Event',
      party_guest: 'Party',
      fitboxing_adult: 'Fitboxing',
      photo_release: 'Photo',
      trial_class: 'Trial',
    }[code] || code;
  }

  function matrixRows() {
    return [
      { group: 'Membership', kind: 'membership', types: [['tkd', 'TKD'], ['goninja', 'Go Ninja'], ['fitboxing', 'Fitboxing'], ['mini_tigers', 'Mini Tigers'], ['trial', 'Trial']] },
      { group: 'Events', kind: 'event', types: [['tournament', 'Tournament'], ['seminar', 'Seminar'], ['camp', 'Camp'], ['belt_test', 'Belt test'], ['parents_night_out', "Parents' Night Out"], ['clinic', 'Clinic']] },
      { group: 'Parties', kind: 'party', types: [['host', 'Host'], ['guest', 'Guest']] },
    ];
  }

  function cellOn(state, kind, type, templateCode, locationId, brand) {
    var context = {
      kind: kind === 'membership' ? 'membership' : kind,
      planType: kind === 'membership' ? type : '',
      planTypes: kind === 'membership' ? [type] : [],
      eventType: kind === 'event' ? type : '',
      partyRole: kind === 'party' ? type : '',
      locationId: locationId || (brand === 'goninja' ? 'goninjaW' : 'waunakee'),
      brand: brand || (kind === 'party' && type === 'host' ? '' : brandOf(locationId)),
      subjectKind: kind,
      subjectId: 'matrix',
      participant: { id: 'matrix', name: 'Sample Student', age: 10, minor: true },
      signed: [],
    };
    if (kind === 'party' && !brand) context.brand = 'goninja';
    if (locationId) context.brand = brand || brandOf(locationId);
    var pack = requiredWaivers(context, state);
    return pack.required.some(function (row) { return row.templateCode === templateCode; });
  }

  function toggleCell(state, spec) {
    var next = clone(state);
    var locationId = spec.locationId || '';
    var brand = spec.brand || '';
    var exact = next.rules.filter(function (row) {
      return row.kind === spec.kind && row.type === spec.type && row.templateCode === spec.templateCode && (row.locationId || '') === locationId && (row.brand || '') === brand;
    })[0];
    var on = cellOn(next, spec.kind, spec.type, spec.templateCode, locationId, brand);
    if (on) {
      if (exact) exact.required = false;
      else next.rules.push({ id: 'rule-' + sha256(spec.kind + spec.type + spec.templateCode + locationId + brand).slice(0, 8), kind: spec.kind, type: spec.type, templateCode: spec.templateCode, locationId: locationId, brand: brand, required: false });
    } else if (exact) exact.required = true;
    else next.rules.push({ id: 'rule-' + sha256('on' + spec.kind + spec.type + spec.templateCode + locationId + brand).slice(0, 8), kind: spec.kind, type: spec.type, templateCode: spec.templateCode, locationId: locationId, brand: brand, required: true });
    return next;
  }

  function publishVersion(state, code, input) {
    var next = clone(state);
    var template = templateByCode(code, next);
    if (!template) fail('unknown_template', 'That waiver is not in the library.');
    var body = String(input.body || '').trim();
    if (body.length < 8 || body.length > 20000) fail('bad_template', 'Write the waiver text.');
    if (containsPhone(body) || /tel:|sms:/i.test(body)) fail('phone_not_accepted', 'A waiver cannot include a phone number.');
    MERGE_KEYS.forEach(function () {});
    var sections = (input.sections || []).map(function (item) {
      var mark = item.mark === 'initials' || item.mark === 'checkbox' ? item.mark : 'none';
      var text = String(item.body || '').trim();
      if (!item.title || text.length < 4) fail('bad_template', 'Each section needs a title and text.');
      if (containsPhone(text) || containsPhone(item.title)) fail('phone_not_accepted', 'A waiver cannot include a phone number.');
      return { id: String(item.id || 's').replace(/[^a-z0-9_]/gi, '').slice(0, 24) || 'section', title: String(item.title).slice(0, 80), mark: mark, body: text };
    });
    var number = (currentVersion(template).number || 0) + 1;
    template.versions.push(version(template.code, number, input.requireResign === true, body, sections));
    if (input.title) template.title = String(input.title).slice(0, 80);
    if (input.brand === 'lvlup' || input.brand === 'goninja' || input.brand === 'both') template.brand = input.brand;
    return { state: next, version: currentVersion(template) };
  }

  function setOverride(state, spec) {
    var next = clone(state);
    next.overrides = (next.overrides || []).filter(function (row) {
      return !(row.subjectKind === spec.subjectKind && row.subjectId === spec.subjectId && row.templateCode === spec.templateCode);
    });
    if (spec.mode === 'add' || spec.mode === 'remove') next.overrides.push(spec);
    return next;
  }

  function itemOn(state, item, templateCode) {
    var pack = requiredWaivers(item.context, state);
    return pack.required.some(function (row) { return row.templateCode === templateCode; });
  }

  function sampleItems(state) {
    var people = {
      riley: personById('riley'),
      avery: personById('avery'),
    };
    return [
      { id: 'riley', label: 'Riley Sample · TKD membership', context: contextForPerson(people.riley) },
      { id: 'avery', label: 'Avery Sample · Go Ninja membership', context: contextForPerson(people.avery) },
      { id: 'tournament', label: 'Winter tournament', context: { kind: 'event', eventType: 'tournament', locationId: 'eastmad', brand: 'lvlup', subjectKind: 'event', subjectId: 'tournament', participant: participantFrom(people.riley) } },
      { id: 'party-host', label: 'Birthday host · Go Ninja Waunakee', context: { kind: 'party', partyRole: 'host', locationId: 'goninjaW', brand: 'goninja', subjectKind: 'party', subjectId: 'sample-party', participant: { id: 'host-sample', name: 'Host Sample', age: 8, minor: true } } },
      { id: 'party-guest', label: 'Birthday guest · Go Ninja Waunakee', context: { kind: 'party', partyRole: 'guest', locationId: 'goninjaW', brand: 'goninja', subjectKind: 'party', subjectId: 'sample-party', participant: { id: 'guest-sample', name: 'Guest Sample', age: 9, minor: true } } },
    ];
  }

  function rulesMatrixHtml(state, filter) {
    state = state || current();
    filter = filter || {};
    var cols = templates(state);
    var body = matrixRows().map(function (group) {
      var rows = group.types.map(function (type) {
        var cells = cols.map(function (template) {
          var on = cellOn(state, group.kind, type[0], template.code, filter.locationId || '', filter.brand || '');
          return '<button type="button" class="matrix-cell' + (on ? ' on' : '') + '" data-act="waiver-cell" data-kind="' + esc(group.kind) + '" data-type="' + esc(type[0]) + '" data-code="' + esc(template.code) + '" aria-pressed="' + (on ? 'true' : 'false') + '"><span>' + esc(shortTitle(template.code)) + '</span>' + (on ? 'On' : 'Off') + '</button>';
        }).join('');
        return '<article class="matrix-row"><h3>' + esc(type[1]) + '</h3><div class="matrix-cells">' + cells + '</div></article>';
      }).join('');
      return '<section class="matrix-group"><h2>' + esc(group.group) + '</h2>' + rows + '</section>';
    }).join('');
    return '<div class="waiver-matrix" role="table">' + body + '</div>';
  }

  function schoolChips(selected) {
    var chips = '<button type="button" class="chip' + (!selected ? ' on' : '') + '" data-act="waiver-school" data-id="">All schools</button>';
    Object.keys(SCHOOLS).forEach(function (id) {
      chips += '<button type="button" class="chip' + (selected === id ? ' on' : '') + '" data-act="waiver-school" data-id="' + esc(id) + '">' + esc(SCHOOLS[id]) + '</button>';
    });
    return '<div class="chips" aria-label="School override">' + chips + '</div>';
  }

  function brandChips(selected) {
    return '<div class="chips" aria-label="Brand override">' +
      ['', 'lvlup', 'goninja'].map(function (id) {
        var label = id === 'lvlup' ? 'LVLUP' : id === 'goninja' ? 'Go Ninja' : 'Any brand';
        return '<button type="button" class="chip' + (selected === id ? ' on' : '') + '" data-act="waiver-brand" data-id="' + esc(id) + '">' + label + '</button>';
      }).join('') + '</div>';
  }

  function staffPage(ctx) {
    var state = current();
    var ui = ctx.ui;
    var view = ui.waiverAdmin || 'rules';
    var nav = '<div class="chips" aria-label="Waiver settings">' +
      chipAct('waiver-admin', 'rules', 'Rules', view) +
      chipAct('waiver-admin', 'library', 'Library', view) +
      chipAct('waiver-admin', 'outstanding', 'Outstanding', view) +
      chipAct('waiver-admin', 'item', 'One item', view) +
      '</div>';
    var note = '<p class="quiet">Binding storage is off. A signature in this browser is not the legal copy. Enforcement is off. Nothing is sent.</p>';
    if (view === 'outstanding') return '<h1>Missing and outdated waivers</h1>' + note + nav + outstandingHtml(state);
    if (view === 'library') return '<h1>Waiver library</h1>' + note + nav + libraryHtml(state);
    if (view === 'edit') return '<h1>Edit waiver</h1>' + note + nav + editorHtml(state, ui.waiverEdit);
    if (view === 'item') return '<h1>Waivers on one item</h1>' + note + nav + itemHtml(state, ui.waiverItem || 'riley');
    var where = ui.waiverSchool ? SCHOOLS[ui.waiverSchool] : 'all schools';
    return '<h1>Waiver rules</h1><p class="lede">Each type picks up the waivers marked On. ' + esc(where) + '.</p>' + note + nav +
      schoolChips(ui.waiverSchool || '') + brandChips(ui.waiverBrand || '') +
      rulesMatrixHtml(state, { locationId: ui.waiverSchool || '', brand: ui.waiverBrand || '' }) +
      '<p class="meta">Photo is optional until a cell is On. A school or brand chip writes an override for that scope only.</p>';
  }

  function outstandingHtml(state) {
    var rows = outstandingPeople(state);
    if (!rows.length) return '<p class="quiet">No one in this preview is missing a current waiver.</p>';
    return '<div class="stack">' + rows.map(function (row) {
      var label = row.status === 'outdated' ? 'Outdated' : 'Missing';
      return '<article class="card"><span class="badge bad">' + label + '</span><h3>' + esc(row.name) + '</h3><p class="meta">' + esc(row.detail) + '</p></article>';
    }).join('') + '</div>';
  }

  function chipAct(act, id, label, currentId) {
    var on = currentId === id;
    return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="' + act + '" data-id="' + esc(id) + '"' + (on ? ' aria-pressed="true"' : '') + '>' + esc(label) + '</button>';
  }

  function libraryHtml(state) {
    return '<div class="stack">' + templates(state).map(function (template) {
      var versionRow = currentVersion(template);
      return '<button type="button" class="rowbtn" data-act="waiver-edit" data-code="' + esc(template.code) + '"><span><strong>' + esc(template.title) + '</strong><span class="meta">' + esc(template.brand) + ' · version ' + esc(versionRow.number) + (versionRow.requireResign ? ' · re-sign' : '') + (template.optional ? ' · optional' : '') + '</span></span></button>';
    }).join('') + '</div>';
  }

  function editorHtml(state, code) {
    var template = templateByCode(code, state) || templates(state)[0];
    var versionRow = currentVersion(template);
    var sections = (versionRow.sections || []).map(function (item, index) {
      return '<fieldset class="card" data-section-id="' + esc(item.id) + '"><legend>' + esc(item.title) + '</legend>' +
        '<label>Title<input data-section-title="' + index + '" value="' + esc(item.title) + '"></label>' +
        '<label>Mark<select data-section-mark="' + index + '">' +
        ['initials', 'checkbox', 'none'].map(function (mark) {
          return '<option' + (item.mark === mark ? ' selected' : '') + '>' + mark + '</option>';
        }).join('') + '</select></label>' +
        '<label>Text<textarea data-section-body="' + index + '">' + esc(item.body) + '</textarea></label></fieldset>';
    }).join('');
    return '<button type="button" class="textbtn" data-act="waiver-admin" data-id="library">Back to library</button>' +
      '<div class="card" data-waiver-editor="' + esc(template.code) + '"><h2>' + esc(template.title) + '</h2>' +
      '<label>Title<input id="waiver-title" value="' + esc(template.title) + '"></label>' +
      '<label>Brand<select id="waiver-brand">' + ['lvlup', 'goninja', 'both'].map(function (brand) {
        return '<option value="' + brand + '"' + (template.brand === brand ? ' selected' : '') + '>' + brand + '</option>';
      }).join('') + '</select></label>' +
      '<p class="meta">Merge fields: {participant_name} {guardian_name} {date} {school} {brand}</p>' +
      '<div class="chips">' + MERGE_KEYS.map(function (key) {
        return '<button type="button" class="chip" data-act="waiver-insert" data-token="{' + key + '}">' + esc(key) + '</button>';
      }).join('') + '</div>' +
      '<label>Waiver text<textarea id="waiver-body">' + esc(versionRow.body) + '</textarea></label>' +
      sections +
      '<label class="checkline"><input id="waiver-resign" type="checkbox" checked> Require a new signature for this version</label>' +
      '<button type="button" class="big primary" data-act="waiver-publish" data-code="' + esc(template.code) + '">Save as a new version</button>' +
      '<div class="sign-scroll" aria-label="Preview">' + renderMarkup(versionRow.body, mergeFields({ participant: { name: 'Riley Sample' }, guardianName: 'Jordan Sample', locationId: 'waunakee', brand: template.brand === 'goninja' ? 'goninja' : 'lvlup', date: '2026-12-01' })) + '</div></div>';
  }

  function itemHtml(state, itemId) {
    var items = sampleItems(state);
    var item = items.filter(function (row) { return row.id === itemId; })[0] || items[0];
    var chips = '<div class="chips">' + items.map(function (row) {
      return '<button type="button" class="chip' + (row.id === item.id ? ' on' : '') + '" data-act="waiver-item" data-id="' + esc(row.id) + '">' + esc(row.label) + '</button>';
    }).join('') + '</div>';
    var rows = templates(state).map(function (template) {
      var on = itemOn(state, item, template.code);
      var override = (state.overrides || []).filter(function (row) {
        return row.subjectId === item.context.subjectId && row.templateCode === template.code;
      })[0];
      var note = override ? ' · ' + override.mode : (template.optional ? ' · optional' : '');
      return '<div class="card split"><div><strong>' + esc(template.title) + '</strong><div class="meta">' + (on ? 'Attached' : 'Not attached') + esc(note) + '</div></div>' +
        '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="waiver-item-toggle" data-code="' + esc(template.code) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + (on ? 'Remove' : 'Add') + '</button></div>';
    }).join('');
    return chips + rows;
  }

  function statusFor(person, state) {
    if (!person || person.role === 'parent') return { missing: [], resign: [], satisfied: [] };
    return requiredWaivers(contextForPerson(person), state || current());
  }

  function memberWaiverStatus(person, state) {
    if (!person || person.role === 'parent') return { status: 'none', missing: [], resign: [], satisfied: [] };
    var pack = statusFor(person, state);
    var status = pack.missing.length ? 'missing' : (pack.resign.length ? 'outdated' : 'current');
    return { status: status, missing: pack.missing, resign: pack.resign, satisfied: pack.satisfied };
  }

  function outstandingPeople(state) {
    state = state || current();
    return peopleCatalog().filter(function (person) { return person.role !== 'parent'; }).map(function (person) {
      var view = memberWaiverStatus(person, state);
      var rows = view.status === 'outdated' ? view.resign : view.missing;
      return {
        id: person.id,
        name: person.first + ' ' + person.last,
        school: person.school || '',
        status: view.status,
        detail: rows.map(function (row) { return row.title; }).join(', '),
      };
    }).filter(function (row) { return row.status === 'missing' || row.status === 'outdated'; });
  }

  function badgeHtml(person, state) {
    var view = memberWaiverStatus(person, state);
    if (view.status === 'missing') return '<span class="badge bad">Waiver missing</span>';
    if (view.status === 'outdated') return '<span class="badge bad">Waiver outdated</span>';
    return '';
  }

  function rosterBadge(member, state) {
    var badge = badgeHtml(member, state);
    if (!badge) return '';
    if (String(member.id || '').indexOf('sample-') === 0) {
      var digits = String(member.id).replace(/\D/g, '');
      var n = Number(digits.slice(-4) || '0');
      if (n % 17 !== 0) return '';
    }
    return badge;
  }

function promptHtml(pack, extra) {
  var rows = (pack.missing || []).concat(pack.resign || []);
  if (!rows.length) return '';
  var titles = rows.map(function (row) { return row.title; });
  var unique = titles.filter(function (title, index) { return titles.indexOf(title) === index; });
  return '<div class="note waiver-prompt" data-waiver-prompt="true"><strong>Waiver needed</strong><p>' + esc(unique.join(', ')) + '</p>' +
    '<button type="button" class="big primary" data-act="waiver-sign-open"' + (extra || '') + '>Sign now</button>' +
    '<p class="quiet">Enforcement is off until cutover. This sample can continue without a signature. Nothing is sent.</p></div>';
}

  function documentsFor(person, household, state) {
    state = state || current();
    var people = (household || [person]).filter(function (row) { return row && row.role !== 'parent'; });
    if (person && person.role !== 'parent') people = [person];
    var needs = [];
    var signed = [];
    people.forEach(function (child) {
      var pack = statusFor(child, state);
      pack.missing.concat(pack.resign).forEach(function (row) {
        needs.push(Object.assign({ person: child, resign: pack.resign.indexOf(row) >= 0 }, row));
      });
      pack.satisfied.forEach(function (row) {
        var sig = (state.signatures || []).filter(function (item) {
          return item.participantId === child.id && item.templateCode === row.templateCode && item.versionId === row.versionId;
        })[0];
        signed.push(Object.assign({ person: child, signature: sig }, row));
      });
    });
    var optional = [];
    people.forEach(function (child) {
      var photo = templateByCode('photo_release', state);
      var already = (state.signatures || []).some(function (sig) { return sig.participantId === child.id && sig.templateCode === 'photo_release'; });
      var required = statusFor(child, state).required.some(function (row) { return row.templateCode === 'photo_release'; });
      if (photo && !already && !required) optional.push({ person: child, title: photo.title, templateCode: photo.code });
    });
    return { needs: needs, signed: signed, optional: optional };
  }

  function documentsHtml(person, household, state) {
    var docs = documentsFor(person, household, state);
    var needs = docs.needs.length ? docs.needs.map(function (row) {
      return '<article class="card doc-card"><span class="badge bad">' + (row.resign ? 'Needs a new signature' : 'Needs signature') + '</span><h3>' + esc(row.title) + '</h3><p>' + esc(row.person.first + ' ' + row.person.last) + ' · version ' + esc(row.versionNumber) + '</p>' +
        '<button type="button" class="big primary" data-act="waiver-sign-open" data-person="' + esc(row.person.id) + '" data-code="' + esc(row.templateCode) + '">Sign</button></article>';
    }).join('') : '<p class="quiet">Nothing waiting.</p>';
    var signed = docs.signed.length ? docs.signed.map(function (row) {
      return '<article class="card doc-card"><span class="badge ok">Signed</span><h3>' + esc(row.title) + '</h3><p>' + esc(row.person.first + ' ' + row.person.last) + ' · ' + esc(row.versionId) + '</p>' +
        '<button type="button" class="big" data-act="waiver-record" data-id="' + esc(row.signature ? row.signature.id : '') + '">View signed copy</button></article>';
    }).join('') : '<p class="quiet">No signed copies yet.</p>';
    var optional = docs.optional.length ? '<h2>Optional</h2>' + docs.optional.map(function (row) {
      return '<article class="card"><h3>' + esc(row.title) + '</h3><p>' + esc(row.person.first) + ' can sign this. It does not block class.</p>' +
        '<button type="button" class="big" data-act="waiver-sign-open" data-person="' + esc(row.person.id) + '" data-code="' + esc(row.templateCode) + '">Sign photo release</button></article>';
    }).join('') : '';
    return '<h1>Documents</h1><p class="lede">Signed copies stay on the version that was signed. A new version can ask for a new signature.</p>' +
      '<h2>Needs signature</h2>' + needs + '<h2>Signed</h2>' + signed + optional;
  }

  function signingHtml(plan) {
    var children = plan.children || [];
    var guardian = plan.guardianNeeded ? '<label>Guardian name<input id="waiver-guardian" autocomplete="name" value="' + esc(plan.guardianName || '') + '"></label>' +
      '<label>Relationship<select id="waiver-relationship">' + RELATIONSHIPS.map(function (name) {
        return '<option' + (plan.relationship === name ? ' selected' : '') + '>' + esc(name) + '</option>';
      }).join('') + '</select></label>' : '';
    var cards = children.map(function (child, index) {
      var include = child.include !== false;
      var blocks = (child.templates || []).map(function (template) {
        var versionRow = currentVersion(template, (child.context && child.context.locationId) || (child.person && child.person.school) || '');
        var fields = mergeFields(child.context);
        var sections = (versionRow.sections || []).map(function (item) {
          if (item.mark === 'initials') {
            var draftKey = child.person.id + ':' + template.code + ':' + item.id;
            var drafted = plan.draft && plan.draft.initials ? plan.draft.initials[draftKey] : '';
            return '<label>' + esc(item.title) + ' initials<input data-initial="' + esc(draftKey) + '" maxlength="4" autocapitalize="characters" value="' + esc(drafted || (child.initials && child.initials[item.id]) || '') + '"></label>';
          }
          if (item.mark === 'checkbox') {
            var checkKey = child.person.id + ':' + template.code + ':' + item.id;
            var checked = plan.draft && plan.draft.checks ? plan.draft.checks[checkKey] : (child.checks && child.checks[item.id]);
            return '<label class="checkline"><input type="checkbox" data-check="' + esc(checkKey) + '"' + (checked ? ' checked' : '') + '> ' + esc(item.title) + '</label>';
          }
          return '';
        }).join('');
        return '<div class="sign-scroll" data-sign-doc="' + esc(template.code) + '">' + renderMarkup(versionRow.body, fields) +
          (versionRow.sections || []).map(function (item) { return '<h3>' + esc(item.title) + '</h3>' + renderMarkup(item.body, fields); }).join('') +
          '</div>' + sections;
      }).join('');
      var included = plan.draft && plan.draft.include && Object.prototype.hasOwnProperty.call(plan.draft.include, child.person.id) ? plan.draft.include[child.person.id] !== false : include;
      var toggle = plan.allowSkip ? '<label class="checkline"><input type="checkbox" data-include="' + esc(child.person.id) + '"' + (included ? ' checked' : '') + '> Include ' + esc(child.person.first + ' ' + child.person.last) + '</label>' : '<h3>' + esc(child.person.first + ' ' + child.person.last) + '</h3>';
      return '<article class="card" data-sign-child="' + esc(child.person.id) + '">' + toggle + blocks + '</article>';
    }).join('');
    return '<div data-waiver-form="true"><button type="button" class="textbtn" data-act="waiver-back">Back</button><h1>Sign</h1>' +
      '<p class="lede">Scroll each waiver. Initial or check the marked sections. One signature covers every child included here.</p>' +
      guardian + cards +
      '<label>Type the signer’s name<input id="waiver-typed" autocomplete="name" value="' + esc(plan.typedName || '') + '"></label>' +
      '<canvas class="sign-pad" data-sign-pad="true" aria-label="Draw a signature"></canvas><button type="button" class="textbtn" data-act="waiver-clear">Clear</button>' +
      '<label class="checkline"><input id="waiver-consent" type="checkbox"' + (plan.consent ? ' checked' : '') + '> ' + esc(plan.desk ? DESK_CONSENT : CONSENT) + '</label>' +
      '<button type="button" class="big primary" data-act="waiver-submit"' + (plan.busy ? ' disabled' : '') + '>' + (plan.busy ? 'Saving…' : 'Sign') + '</button>' +
      '<p class="quiet">' + (plan.note ? esc(plan.note) : 'Type the name and draw the signature. This preview stays in the browser until binding records are turned on. The consent sentence is not legal advice.') + '</p></div>';
  }

  function recordHtml(record) {
    if (!record) return '<p class="quiet">That signed copy is not in this preview.</p>';
    var look = signatureLook(record);
    var who = record.minor
      ? esc(record.guardianName || record.typedName || '') + ' (' + esc(record.relationship || '') + ')'
      : esc(record.typedName || record.participantName || '');
    return '<button type="button" class="textbtn" data-act="waiver-back">Back</button><h1>' + esc(record.title || 'Signed waiver') + '</h1>' +
      '<p class="meta">' + esc(record.participantName) + ' · ' + esc(record.versionId) + ' · signed by ' + who + '</p>' +
      '<div class="card">' + look + '<p class="meta">' + esc(record.signedAt) + ' · hash ' + esc(record.documentHash) + (record.recordHash ? ' · record ' + esc(record.recordHash) : '') + '</p>' +
      '<p>' + esc(record.consentText || CONSENT) + '</p></div>' +
      '<p class="quiet">The PDF download is the signed copy once binding storage is on. This preview was not saved on a server.</p>';
  }

function profileCard(person, state, mode) {
  if (person && person.role === 'parent') {
    var parentBtn = mode === 'staff'
      ? ''
      : '<button type="button" class="big" data-act="tab" data-tab="documents">Open Documents</button>';
    return '<h2>Documents</h2><div class="card"><p>Waivers for the students in this family are on Documents.</p>' + parentBtn + '</div>';
  }
  var view = memberWaiverStatus(person, state);
  var line = view.status === 'missing'
    ? '<p><span class="badge bad">Waiver missing</span></p>'
    : view.status === 'outdated'
      ? '<p><span class="badge bad">Waiver outdated</span></p><p class="meta">Signed version ' + esc(view.resign[0] ? view.resign[0].signedVersion : '') + '. Version ' + esc(view.resign[0] ? view.resign[0].versionNumber : '') + ' needs a new signature.</p>'
      : '<p><span class="badge ok">Waiver current</span></p>';
  var button = mode === 'staff'
    ? (view.status === 'current' ? '' : '<button type="button" class="big" data-act="waiver-sign-open" data-person="' + esc(person.id) + '">Review waivers</button>')
    : '<button type="button" class="big" data-act="tab" data-tab="documents">Open Documents</button>';
  return '<h2>Documents</h2><div class="card">' + line + button +
    '<p class="meta">Imported GymDesk PDFs attach on this profile. None are stored in this preview.</p></div>';
}

  function readEditor(root) {
    var card = root.querySelector('[data-waiver-editor]');
    if (!card) return null;
    var sections = [];
    var index = 0;
    while (root.querySelector('[data-section-body="' + index + '"]')) {
      var body = root.querySelector('[data-section-body="' + index + '"]');
      var field = body && body.closest ? body.closest('[data-section-id]') : null;
      sections.push({
        id: (field && field.getAttribute('data-section-id')) || ('s' + index),
        title: (root.querySelector('[data-section-title="' + index + '"]') || {}).value || '',
        mark: (root.querySelector('[data-section-mark="' + index + '"]') || {}).value || 'none',
        body: body.value || '',
      });
      index += 1;
    }
    return {
      code: card.getAttribute('data-waiver-editor'),
      title: (root.querySelector('#waiver-title') || {}).value || '',
      brand: (root.querySelector('#waiver-brand') || {}).value || '',
      body: (root.querySelector('#waiver-body') || {}).value || '',
      requireResign: !!((root.querySelector('#waiver-resign') || {}).checked),
      sections: sections,
    };
  }

  function readSignForm(root) {
    var guardian = root.querySelector('#waiver-guardian');
    var relationship = root.querySelector('#waiver-relationship');
    var typed = root.querySelector('#waiver-typed');
    var consent = root.querySelector('#waiver-consent');
    var initials = {};
    var checks = {};
    var include = {};
    root.querySelectorAll('[data-initial]').forEach(function (input) { initials[input.getAttribute('data-initial')] = input.value; });
    root.querySelectorAll('[data-check]').forEach(function (input) { checks[input.getAttribute('data-check')] = input.checked; });
    root.querySelectorAll('[data-include]').forEach(function (input) { include[input.getAttribute('data-include')] = input.checked; });
    return {
      guardianName: guardian ? guardian.value : '',
      relationship: relationship ? relationship.value : '',
      signature: typed ? typed.value : '',
      consent: consent ? consent.checked : false,
      initials: initials,
      checks: checks,
      include: include,
      points: (root.CrmWaivers && root.CrmWaivers._padPoints) || padPoints(),
    };
  }

  function padPoints() { return root.CrmWaivers._padPoints || []; }

  function padImage() {
    var canvas = document.querySelector && document.querySelector('canvas[data-sign-pad]');
    if (!canvas || !canvas.toDataURL) return '';
    try { return canvas.toDataURL('image/png'); } catch (err) { return ''; }
  }

  function mount(scope) {
    var canvas = (scope || document).querySelector('canvas[data-sign-pad]');
    if (!canvas || canvas.getAttribute('data-ready') === '1') return;
    canvas.setAttribute('data-ready', '1');
    var width = canvas.clientWidth || 320;
    var height = 150;
    var ratio = Math.min(2, (typeof devicePixelRatio === 'number' ? devicePixelRatio : 1));
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    var ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#0b0f17';
    var points = (root.CrmWaivers._padPoints || []).slice();
    function drawAll() {
      ctx.clearRect(0, 0, width, height);
      if (points.length < 2) return;
      ctx.beginPath();
      ctx.moveTo(points[0][0], points[0][1]);
      for (var i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
      ctx.stroke();
    }
    drawAll();
    var drawing = false;
    function point(event) {
      var rect = canvas.getBoundingClientRect();
      return [Math.round(event.clientX - rect.left), Math.round(event.clientY - rect.top)];
    }
    canvas.addEventListener('pointerdown', function (event) {
      drawing = true;
      canvas.setPointerCapture(event.pointerId);
      points.push(point(event));
      root.CrmWaivers._padPoints = points.slice();
      drawAll();
    });
    canvas.addEventListener('pointermove', function (event) {
      if (!drawing) return;
      points.push(point(event));
      root.CrmWaivers._padPoints = points.slice();
      drawAll();
    });
    function stop() { drawing = false; }
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
  }

  function signPlan(person, household, focusCode, extra) {
    extra = extra || {};
    var people = (household || [person]).filter(function (row) { return row && row.role !== 'parent'; });
    if (extra.participant) people = [extra.participant];
    else if (!extra.household) people = [person].filter(Boolean);
    var focusId = extra.focusId || (person && person.id) || '';
    var children = people.map(function (child) {
      var context = extra.context ? Object.assign({}, extra.context, { participant: participantFrom(child) }) : contextForPerson(child);
      var pack = requiredWaivers(context, current());
      var own = pack.missing.concat(pack.resign).map(function (row) { return row.templateCode; });
      var codes = focusCode && child.id === focusId ? [focusCode] : own;
      if (focusCode && child.id === focusId && own.indexOf(focusCode) < 0) codes = [focusCode];
      var unique = codes.filter(function (code, index) { return codes.indexOf(code) === index; });
      return {
        person: child,
        include: child.id === focusId || !focusId,
        context: context,
        templates: unique.map(function (code) { return templateByCode(code); }).filter(Boolean),
        initials: {},
        checks: {},
      };
    }).filter(function (child) { return child.templates.length; });
    return {
      children: children,
      guardianNeeded: children.some(function (child) { return isMinor(child.person); }),
      method: extra.method || 'drawn',
      allowSkip: children.length > 1,
      consent: extra.draft && extra.draft.consent,
      draft: extra.draft || null,
      guardianName: (extra.draft && extra.draft.guardianName) || 'Jordan Sample',
      relationship: (extra.draft && extra.draft.relationship) || 'Parent',
      typedName: (extra.draft && extra.draft.signature) || '',
    };
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('waiver-') !== 0) return false;
    var state = ensureState(ctx.store.waivers);
    use(state);
    function persist(next) {
      use(next);
      ctx.store.waivers = snapshot(next);
      if (ctx.save) ctx.save();
    }
    if (act === 'waiver-admin') { ctx.ui.waiverAdmin = el.getAttribute('data-id') || 'rules'; ctx.render(); return true; }
    if (act === 'waiver-school') { ctx.ui.waiverSchool = el.getAttribute('data-id') || ''; persist(state); ctx.render(); return true; }
    if (act === 'waiver-brand') { ctx.ui.waiverBrand = el.getAttribute('data-id') || ''; ctx.render(); return true; }
    if (act === 'waiver-cell') {
      var next = toggleCell(state, {
        kind: el.getAttribute('data-kind'),
        type: el.getAttribute('data-type'),
        templateCode: el.getAttribute('data-code'),
        locationId: ctx.ui.waiverSchool || '',
        brand: ctx.ui.waiverBrand || '',
      });
      persist(next);
      ctx.toast('ok', 'Rule updated in this browser. Enforcement stays off.');
      return true;
    }
    if (act === 'waiver-edit') { ctx.ui.waiverAdmin = 'edit'; ctx.ui.waiverEdit = el.getAttribute('data-code'); ctx.render(); return true; }
    if (act === 'waiver-insert') {
      var box = document.getElementById('waiver-body');
      if (box) {
        var token = el.getAttribute('data-token') || '';
        var start = box.selectionStart || box.value.length;
        box.value = box.value.slice(0, start) + token + box.value.slice(box.selectionEnd || start);
        box.focus();
      }
      return true;
    }
    if (act === 'waiver-publish') {
      var draft = readEditor(document);
      try {
        var published = publishVersion(state, el.getAttribute('data-code') || (draft && draft.code), draft || {});
        persist(published.state);
        ctx.ui.waiverAdmin = 'library';
        ctx.toast('ok', 'Version ' + published.version.number + ' saved in this browser. Nothing was sent.');
      } catch (err) { ctx.toast('bad', err.message); }
      return true;
    }
    if (act === 'waiver-item') { ctx.ui.waiverItem = el.getAttribute('data-id'); ctx.render(); return true; }
    if (act === 'waiver-item-toggle') {
      var items = sampleItems(state);
      var item = items.filter(function (row) { return row.id === (ctx.ui.waiverItem || 'riley'); })[0] || items[0];
      var code = el.getAttribute('data-code');
      var mode = itemOn(state, item, code) ? 'remove' : 'add';
      persist(setOverride(state, { subjectKind: item.context.subjectKind, subjectId: item.context.subjectId, templateCode: code, mode: mode }));
      ctx.toast('ok', mode === 'add' ? 'Waiver added for this item.' : 'Waiver removed for this item.');
      return true;
    }
    if (act === 'waiver-method' || act === 'waiver-clear') {
      ctx.ui.waiverDraft = readSignForm(document);
      if (act === 'waiver-clear') root.CrmWaivers._padPoints = [];
      if (act === 'waiver-method') ctx.ui.waiverMethod = el.getAttribute('data-id') || 'drawn';
      ctx.render();
      return true;
    }
    if (act === 'waiver-sign-open') {
      ctx.ui.waiverDraft = null;
      ctx.ui.waiverMethod = '';
      ctx.ui.waiverScreen = 'sign';
      ctx.ui.waiverFocus = el.getAttribute('data-code') || '';
      ctx.ui.waiverPerson = el.getAttribute('data-person') || (ctx.person && ctx.person().id) || '';
      var kind = el.getAttribute('data-kind') || '';
      ctx.ui.waiverContext = kind ? {
        kind: kind,
        eventType: el.getAttribute('data-type') || '',
        partyRole: el.getAttribute('data-role') || '',
        locationId: el.getAttribute('data-school') || '',
        brand: el.getAttribute('data-brand') || '',
        subjectKind: kind === 'checkin' ? 'membership' : kind,
        subjectId: el.getAttribute('data-subject') || ctx.ui.waiverPerson,
      } : null;
      if (ctx.mode !== 'staff') {
        ctx.ui.tab = 'documents';
        ctx.ui.more = false;
        try {
          if (location.hash !== '#documents') location.hash = 'documents';
        } catch (err) { /* file preview */ }
      }
      ctx.render();
      return true;
    }
    if (act === 'waiver-back') { ctx.ui.waiverScreen = ''; ctx.ui.waiverRecord = ''; ctx.ui.waiverDraft = null; ctx.render(); return true; }
    if (act === 'waiver-record') { ctx.ui.waiverScreen = 'record'; ctx.ui.waiverRecord = el.getAttribute('data-id'); ctx.render(); return true; }
    if (act === 'waiver-submit') {
      try {
        var form = readSignForm(document);
        var plan = ctx.signPlan ? ctx.signPlan() : { children: [] };
        var selected = plan.children.filter(function (child) {
          if (!plan.allowSkip) return true;
          return form.include[child.person.id] !== false;
        });
        var kids = [];
        selected.forEach(function (child) {
          child.templates.forEach(function (template) {
            var initials = {};
            var checks = {};
            Object.keys(form.initials).forEach(function (key) {
              var bits = key.split(':');
              if (bits[0] === child.person.id && bits[1] === template.code) initials[bits[2]] = form.initials[key];
            });
            Object.keys(form.checks).forEach(function (key) {
              var bits = key.split(':');
              if (bits[0] === child.person.id && bits[1] === template.code) checks[bits[2]] = form.checks[key];
            });
            kids.push({
              participant: child.person,
              templateCode: template.code,
              initials: initials,
              checks: checks,
              locationId: child.context.locationId,
              brand: child.context.brand,
              subjectKind: child.context.subjectKind,
              subjectId: child.context.subjectId,
            });
          });
        });
        var result = signGroup({
          guardianName: form.guardianName,
          relationship: form.relationship,
          method: form.points && form.points.length >= 8 ? 'drawn' : 'typed',
          typedName: form.signature,
          signature: form.signature,
          points: form.points,
          signatureImage: padImage(),
          consent: form.consent,
          signedAt: new Date().toISOString(),
          ip: 'sample',
          userAgent: 'sample',
          children: kids,
        }, state);
        result.records.forEach(function (record) { state.signatures.push(record); });
        persist(state);
        root.CrmWaivers._padPoints = [];
        ctx.ui.waiverScreen = 'record';
        ctx.ui.waiverRecord = result.records[0].id;
        ctx.toast('ok', 'Signed in this browser. Nothing was stored on a server.');
      } catch (err) {
        ctx.ui.waiverDraft = readSignForm(document);
        ctx.toast('bad', err.message);
      }
      return true;
    }
    return false;
  }

  root.CrmWaivers = {
    CONSENT: CONSENT,
    DESK_CONSENT: DESK_CONSENT,
    FLAGS: FLAGS,
    MERGE_KEYS: MERGE_KEYS,
    SCHOOLS: SCHOOLS,
    seed: seed,
    clone: clone,
    use: use,
    ensureState: ensureState,
    snapshot: snapshot,
    sha256: sha256,
    people: peopleCatalog,
    personById: personById,
    templateByCode: templateByCode,
    currentVersion: currentVersion,
    requiredWaivers: requiredWaivers,
    partyWaivers: partyWaivers,
    contextForPerson: contextForPerson,
    planTypesOf: planTypesOf,
    eventTypeOf: eventTypeOf,
    isMinor: isMinor,
    mergeFields: mergeFields,
    renderMarkup: renderMarkup,
    hashDocument: hashDocument,
    plainWaiver: plainWaiver,
    signGroup: signGroup,
    printHtml: printHtml,
    publishVersion: publishVersion,
    toggleCell: toggleCell,
    setOverride: setOverride,
    cellOn: cellOn,
    documentsFor: documentsFor,
    memberWaiverStatus: memberWaiverStatus,
    outstandingPeople: outstandingPeople,
    badgeHtml: badgeHtml,
    rosterBadge: rosterBadge,
    promptHtml: promptHtml,
    rulesMatrixHtml: rulesMatrixHtml,
    staffPage: staffPage,
    documentsHtml: documentsHtml,
    signingHtml: signingHtml,
    recordHtml: recordHtml,
    profileCard: profileCard,
    signPlan: signPlan,
    libraryHtml: libraryHtml,
    readSignForm: readSignForm,
    readEditor: readEditor,
    handle: handle,
    mount: mount,
    padImage: padImage,
    shortTitle: shortTitle,
    matrixRows: matrixRows,
    _state: null,
    _padPoints: [],
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
