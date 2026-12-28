/* Staff-compose merge tags and sign-up links. Same rules as crm/src/message-merge.ts. */
(function (root) {
  var STAFF_MERGE_TAGS = [
    { token: '{first}', key: 'first', label: 'Participant first name' },
    { token: '{last}', key: 'last', label: 'Member last name' },
    { token: '{family_last}', key: 'familyLast', label: 'Family last name' },
  ];
  var PICTURE_RE = /(\[picture:[0-9a-f-]{36}:\d{2,3}:)([^[\]\n]{0,120})\]/gi;
  var TAG_RE = /\{\{?\s*(first_name|family_last_name|family_last|member_last|last_name|first|last)\s*\}?\}/gi;
  var ALIAS = {
    first: 'first', first_name: 'first',
    last: 'last', last_name: 'last', member_last: 'last',
    family_last: 'familyLast', family_last_name: 'familyLast',
  };
  var EVENT_SIGNUP_ORIGIN = 'https://staff.lvlupma.com/crm/preview/event.html';
  // Families join on the school's own pages now. The old GymDesk sign-up pages are gone, so nothing is offered here until a page is added.
  var MEMBERSHIP_SIGNUP_LINKS = [];

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }
  function participantFirstName(person) {
    if (!person) return '';
    return clean(person.preferred || person.preferredName || person.first || person.firstName);
  }
  function memberLastName(person) {
    if (!person) return '';
    return clean(person.last || person.lastName);
  }
  function familyLastName(person) {
    if (!person) return '';
    return clean(person.familyLast || person.family_last || person.familyLastName);
  }
  function mergeValues(person) {
    return { first: participantFirstName(person), last: memberLastName(person), familyLast: familyLastName(person) };
  }
  function tagsUsed(template) {
    var found = {};
    String(template || '').replace(TAG_RE, function (_all, raw) {
      var key = ALIAS[String(raw || '').toLowerCase()];
      if (key) found[key] = true;
      return _all;
    });
    return STAFF_MERGE_TAGS.map(function (row) { return row.key; }).filter(function (key) { return found[key]; });
  }
  function missingMergeFields(template, person) {
    var values = mergeValues(person);
    return tagsUsed(template).filter(function (key) { return !values[key]; });
  }
  function renderStaffMessage(template, person) {
    var values = mergeValues(person);
    var missing = missingMergeFields(template, person);
    function fill(words) {
      return words.replace(TAG_RE, function (_all, raw) {
        var key = ALIAS[String(raw || '').toLowerCase()];
        if (!key) return '';
        return values[key] || '';
      });
    }
    var text = fill(String(template || '').replace(PICTURE_RE, function (_all, start, about) {
      return start + fill(about).replace(/\[/g, '(').replace(/\]/g, ')').replace(/\s+/g, ' ').slice(0, 120).replace(/[\uD800-\uDBFF]$/, '') + ']';
    }));
    return { ok: missing.length === 0, text: text, missing: missing };
  }
  function insertAtCursor(value, start, end, token) {
    var text = String(value || '');
    var insert = String(token || '');
    var from = (start == null || !isFinite(start)) ? text.length : Math.max(0, Math.min(text.length, Number(start)));
    var to = (end == null || !isFinite(end)) ? from : Math.max(from, Math.min(text.length, Number(end)));
    return { value: text.slice(0, from) + insert + text.slice(to), cursor: from + insert.length };
  }
  function smsCountLabel(template, person, limit) {
    var raw = String(template || '');
    var rendered = renderStaffMessage(raw, person);
    var shown = rendered.ok ? rendered.text.length : raw.length;
    var who = person && (person.name || participantFirstName(person))
      ? ' for ' + (person.name || participantFirstName(person))
      : '';
    return shown + '/' + (limit || 480) + ' characters' + who + ' · tap a name tag to insert it.';
  }
  function missingRecipients(template, people) {
    return (people || []).reduce(function (out, person) {
      var missing = missingMergeFields(template, person);
      if (!missing.length) return out;
      var name = clean(person.name) || [participantFirstName(person), memberLastName(person)].filter(Boolean).join(' ') || clean(person.id) || 'Recipient';
      out.push({ id: clean(person.id) || name, name: name, missing: missing });
      return out;
    }, []);
  }
  function missingWarning(rows) {
    if (!rows || !rows.length) return '';
    var names = rows.map(function (row) { return row.name; }).join(', ');
    var n = rows.length;
    return n + ' recipient' + (n === 1 ? '' : 's') + ' missing a name (' + names + '). They stay out of this preview so nobody gets a blank or a raw tag.';
  }
  function eventSignupUrl(slug) {
    var cleanSlug = String(slug || '').trim().toLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)) return '';
    return EVENT_SIGNUP_ORIGIN + '?slug=' + encodeURIComponent(cleanSlug);
  }
  /** The website page where a family picks a free first class, for each school that has it on. */
  function freeClassLinks(schools, schoolName) {
    return (schools || []).map(function (id) {
      return {
        id: 'free-' + id, group: 'free_class', name: 'Book a free first class', school: schoolName ? schoolName(id) : id, locationId: id,
        url: 'https://lvlupma.com/book?location=' + (id === 'eastmad' ? 'east-madison' : encodeURIComponent(id)), payOnline: false,
      };
    });
  }
  function insertLinkText(link, channel) {
    var url = String((link && link.url) || '').trim();
    if (!url) return '';
    if (channel === 'sms') return url;
    var label = String((link && link.name) || 'Sign up').trim() || 'Sign up';
    return label + ': ' + url;
  }
  function upcomingEventLinks(events, today, schoolName) {
    var day = String(today || '');
    return (events || []).reduce(function (out, event) {
      if (!event || event.cancelled || event.status === 'cancelled') return out;
      var end = String(event.endDate || event.date || '');
      if (!end || (day && end < day)) return out;
      var url = eventSignupUrl(String(event.slug || ''));
      if (!url) return out;
      var locationId = String(event.locationId || '');
      out.push({
        id: String(event.id || event.slug),
        group: 'event',
        name: String(event.title || 'Event'),
        school: schoolName ? schoolName(locationId) : locationId,
        locationId: locationId,
        date: String(event.date || ''),
        url: url,
        payOnline: false,
      });
      return out;
    }, []);
  }

  root.CrmMessageMerge = {
    STAFF_MERGE_TAGS: STAFF_MERGE_TAGS,
    MEMBERSHIP_SIGNUP_LINKS: MEMBERSHIP_SIGNUP_LINKS,
    EVENT_SIGNUP_ORIGIN: EVENT_SIGNUP_ORIGIN,
    freeClassLinks: freeClassLinks,
    participantFirstName: participantFirstName,
    memberLastName: memberLastName,
    familyLastName: familyLastName,
    mergeValues: mergeValues,
    tagsUsed: tagsUsed,
    missingMergeFields: missingMergeFields,
    renderStaffMessage: renderStaffMessage,
    insertAtCursor: insertAtCursor,
    smsCountLabel: smsCountLabel,
    missingRecipients: missingRecipients,
    missingWarning: missingWarning,
    eventSignupUrl: eventSignupUrl,
    insertLinkText: insertLinkText,
    upcomingEventLinks: upcomingEventLinks,
  };
})(typeof window !== 'undefined' ? window : globalThis);
