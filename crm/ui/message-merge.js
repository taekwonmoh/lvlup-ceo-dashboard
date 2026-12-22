/* Staff-compose merge tags and sign-up links. Same rules as crm/src/message-merge.ts. */
(function (root) {
  var STAFF_MERGE_TAGS = [
    { token: '{first}', key: 'first', label: 'Participant first name' },
    { token: '{last}', key: 'last', label: 'Member last name' },
    { token: '{family_last}', key: 'familyLast', label: 'Family last name' },
  ];
  var TAG_RE = /\{\{?\s*(first_name|family_last_name|family_last|member_last|last_name|first|last)\s*\}?\}/gi;
  var ALIAS = {
    first: 'first', first_name: 'first',
    last: 'last', last_name: 'last', member_last: 'last',
    family_last: 'familyLast', family_last_name: 'familyLast',
  };
  var EVENT_SIGNUP_ORIGIN = 'https://staff.lvlupma.com/crm/preview/event.html';
  var MEMBERSHIP_SIGNUP_LINKS = [
    { id: 'wk-flex', group: 'membership', name: 'Black Belt Journey', school: 'Waunakee', locationId: 'waunakee', url: 'https://lvlupwaunakee.gymdesk.com/signup/v/Ax182', payOnline: true },
    { id: 'wk-mini', group: 'membership', name: 'Mini Tigers', school: 'Waunakee', locationId: 'waunakee', url: 'https://lvlupwaunakee.gymdesk.com/signup/v/AEG18', payOnline: true },
    { id: 'vr-flex', group: 'membership', name: 'Black Belt Journey', school: 'Verona', locationId: 'verona', url: 'https://lvlupverona.gymdesk.com/signup/v/AbwVO', payOnline: true },
    { id: 'vr-mini', group: 'membership', name: 'Mini Tigers', school: 'Verona', locationId: 'verona', url: 'https://lvlupverona.gymdesk.com/signup/v/6z5rJ', payOnline: true },
    { id: 'em-flex', group: 'membership', name: 'Black Belt Journey', school: 'East Madison', locationId: 'eastmad', url: 'https://lvlupeastmadison.gymdesk.com/signup/v/AyZ0q', payOnline: true },
    { id: 'em-mini', group: 'membership', name: 'Mini Tigers', school: 'East Madison', locationId: 'eastmad', url: 'https://lvlupeastmadison.gymdesk.com/signup/v/Dd808', payOnline: true },
    { id: 'df-flex', group: 'membership', name: 'Black Belt Journey — Flex', school: 'DeForest', locationId: 'deforest', url: 'https://lvlupdeforest.gymdesk.com/signup?membership_id=197423', payOnline: true },
    { id: 'df-committed', group: 'membership', name: 'Black Belt Journey — Committed', school: 'DeForest', locationId: 'deforest', url: 'https://lvlupdeforest.gymdesk.com/signup?membership_id=197425', payOnline: true },
    { id: 'df-allin', group: 'membership', name: 'Black Belt Journey — All-In', school: 'DeForest', locationId: 'deforest', url: 'https://lvlupdeforest.gymdesk.com/signup?membership_id=197426', payOnline: true },
    { id: 'gnw-move', group: 'membership', name: 'Movement Academy', school: 'Go Ninja Waunakee', locationId: 'goninjaW', url: 'https://goninjawaunakee.gymdesk.com/signup', payOnline: true },
    { id: 'gnv-move', group: 'membership', name: 'Movement Academy', school: 'Go Ninja Verona', locationId: 'goninjaV', url: 'https://goninjaverona.gymdesk.com/signup', payOnline: true },
  ];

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
    var text = String(template || '').replace(TAG_RE, function (_all, raw) {
      var key = ALIAS[String(raw || '').toLowerCase()];
      if (!key) return '';
      return values[key] || '';
    });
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
