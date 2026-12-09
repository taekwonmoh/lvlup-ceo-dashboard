'use strict';

/**
 * Member profile and household edits. Pure. Dry-run.
 * PROFILE_EDIT_ENABLED and MEMBER_SELF_EDIT_ENABLED stay off.
 * This file does not write to a database and does not delete a person.
 */
(function (root) {
  var LOCATIONS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var BRANDS = ['LVLUP', 'GO NINJA'];
  var GENDERS = ['', 'female', 'male', 'nonbinary', 'unspecified'];
  var MATCH_MESSAGE = 'possible match, open existing';
  var SCHEME = /t[e]l:|s[m]s:/i;
  var FLAGS = { PROFILE_EDIT_ENABLED: false, MEMBER_SELF_EDIT_ENABLED: false };

  var PROFILE_FIELDS = [
    'firstName', 'lastName', 'preferredName', 'dob', 'gender', 'photo',
    'email', 'addressLine1', 'addressCity', 'addressRegion', 'addressPostal',
    'locationId', 'brand', 'program', 'rank', 'beltSize', 'uniformSize',
    'startDate', 'tags', 'medicalNotes', 'emailOptIn', 'smsOptIn', 'staffNotes',
  ];
  var INSTRUCTOR_FIELDS = {
    email: 1, addressLine1: 1, addressCity: 1, addressRegion: 1, addressPostal: 1,
    emailOptIn: 1, smsOptIn: 1, medicalNotes: 1, staffNotes: 1,
  };
  var PARENT_FIELDS = {
    email: 1, addressLine1: 1, addressCity: 1, addressRegion: 1, addressPostal: 1,
    emailOptIn: 1, smsOptIn: 1, medicalNotes: 1,
  };
  var LABELS = {
    firstName: 'First name', lastName: 'Last name', preferredName: 'Preferred name',
    dob: 'Date of birth', gender: 'Gender', photo: 'Photo', email: 'Email',
    addressLine1: 'Address', addressCity: 'City', addressRegion: 'State',
    addressPostal: 'Postal code', locationId: 'School', brand: 'Brand',
    program: 'Program', rank: 'Rank', beltSize: 'Belt size', uniformSize: 'Uniform size',
    startDate: 'Start date', tags: 'Tags', medicalNotes: 'Medical notes',
    emailOptIn: 'Email opt-in', smsOptIn: 'SMS opt-in', staffNotes: 'Staff notes',
    emergencyContact: 'Emergency contact', householdId: 'Household',
    isBilling: 'Billing contact', guardian: 'Guardian', canPickup: 'Can pick up',
    getsEmail: 'Gets email',
  };

  function fail(status, code, message, extra) {
    var out = { ok: false, status: status, code: code, message: message, dryRun: true, persisted: false, enabled: false, charged: false };
    if (extra) Object.keys(extra).forEach(function (key) { out[key] = extra[key]; });
    return out;
  }

  function done(body) {
    body.ok = true;
    body.status = body.status || 200;
    body.dryRun = true;
    body.persisted = false;
    body.enabled = false;
    body.charged = false;
    return body;
  }

  function tier(role) {
    var value = String(role || '').toLowerCase();
    if (value === 'owner' || value === 'admin' || value === 'lead' || value === 'school_lead') return 'lead';
    if (value === 'guardian' || value === 'member' || value === 'family' || value === 'parent') return 'parent';
    return 'instructor';
  }

  function can(role, action) {
    var who = tier(role);
    if (action === 'edit_profile' || action === 'edit_contact' || action === 'edit_medical' || action === 'edit_notes' || action === 'edit_emergency' || action === 'add_member' || action === 'set_guardian' || action === 'set_pickup' || action === 'set_email') {
      return who === 'lead' || who === 'instructor';
    }
    if (action === 'parent_edit' || action === 'parent_contact' || action === 'parent_medical' || action === 'parent_emergency') {
      return who === 'parent' || who === 'lead';
    }
    if (action === 'billing' || action === 'merge' || action === 'move' || action === 'link' || action === 'unlink') {
      return who === 'lead';
    }
    return false;
  }

  function stamp() {
    return { dryRun: true, persisted: false, enabled: false, charged: false };
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function norm(value) {
    return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function unsafe(value) {
    return SCHEME.test(String(value || ''));
  }

  function hasLongDigits(value) {
    return /\d{7,}/.test(String(value || ''));
  }

  function cleanText(value, label, max, opts) {
    var text = value == null ? '' : String(value).trim();
    if (unsafe(text)) return { error: fail(400, 'unsafe_text', label + ' cannot include a phone link.') };
    if (!opts || !opts.allowDigits) {
      if (hasLongDigits(text)) return { error: fail(400, 'unsafe_text', label + ' cannot include a phone number.') };
    }
    if (text.length > max) return { error: fail(400, 'too_long', label + ' is too long.') };
    return { value: text };
  }

  function cleanEmail(value, required) {
    var email = String(value || '').trim().toLowerCase();
    if (!email) {
      if (required) return { error: fail(400, 'required', 'Email is required.') };
      return { value: '' };
    }
    if (unsafe(email) || hasLongDigits(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
      return { error: fail(400, 'bad_email', 'Enter a valid email.') };
    }
    return { value: email };
  }

  function parseDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    var parts = value.split('-').map(Number);
    var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    if (date.getUTCFullYear() !== parts[0] || date.getUTCMonth() !== parts[1] - 1 || date.getUTCDate() !== parts[2]) return null;
    return value;
  }

  function ageYears(dob, today) {
    if (!dob || !today) return null;
    var born = dob.split('-').map(Number);
    var now = today.split('-').map(Number);
    var age = now[0] - born[0];
    if (now[1] < born[1] || (now[1] === born[1] && now[2] < born[2])) age -= 1;
    return age;
  }

  function cleanDob(value, today, required) {
    var dob = String(value || '').trim();
    if (!dob) {
      if (required) return { error: fail(400, 'required', 'Date of birth is required.') };
      return { value: '' };
    }
    if (!parseDate(dob)) return { error: fail(400, 'bad_dob', 'Use a real date of birth.') };
    var day = today || '2026-12-01';
    if (dob > day) return { error: fail(400, 'bad_dob', 'Date of birth cannot be in the future.') };
    if (dob < '1900-01-01' || ageYears(dob, day) > 120) return { error: fail(400, 'bad_dob', 'Date of birth is too far in the past.') };
    return { value: dob };
  }

  function cleanStart(value) {
    var day = String(value || '').trim();
    if (!day) return { value: '' };
    if (!parseDate(day) || day < '1990-01-01' || day > '2035-12-31') {
      return { error: fail(400, 'bad_date', 'Start date must be a real date.') };
    }
    return { value: day };
  }

  function cleanPhone(value) {
    if (value == null || value === '') return { value: null };
    var text = String(value).trim();
    if (text === 'sample') return { value: 'sample' };
    return { error: fail(400, 'bad_phone', 'This preview only keeps the sample phone value.') };
  }

  function cleanPhoto(value) {
    var text = value == null ? '' : String(value);
    if (!text) return { value: '' };
    if (unsafe(text)) return { error: fail(400, 'unsafe_text', 'Photo cannot include a phone link.') };
    if (text.indexOf('data:image/svg+xml') !== 0 && text.indexOf('data:image/png') !== 0 && text.indexOf('data:image/jpeg') !== 0) {
      return { error: fail(400, 'bad_photo', 'Use a sample photo.') };
    }
    if (text.length > 200000) return { error: fail(400, 'bad_photo', 'That photo is too large for the preview.') };
    return { value: text };
  }

  function samplePhoto(letter) {
    var safe = String(letter || 'S').slice(0, 1).toUpperCase().replace(/[^A-Z]/g, 'S');
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" rx="48" fill="#1e3a8a"/><text x="48" y="62" text-anchor="middle" font-family="sans-serif" font-size="42" fill="#ffffff">' + safe + '</text></svg>';
    return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
  }

  function addressOf(row) {
    return {
      line1: row.addressLine1 || '',
      city: row.addressCity || '',
      region: row.addressRegion || '',
      postal: row.addressPostal || '',
    };
  }

  function blankAddress() {
    return { line1: '100 Sample Lane', city: 'Waunakee', region: 'WI', postal: '53597' };
  }

  function member(partial) {
    var address = partial.address || blankAddress();
    return {
      id: partial.id,
      householdId: partial.householdId || '',
      kind: partial.kind,
      firstName: partial.firstName,
      lastName: partial.lastName,
      preferredName: partial.preferredName || '',
      dob: partial.dob || '',
      gender: partial.gender || '',
      photo: partial.photo || '',
      email: partial.email || '',
      addressLine1: address.line1,
      addressCity: address.city,
      addressRegion: address.region,
      addressPostal: address.postal,
      locationId: partial.locationId,
      brand: partial.brand,
      program: partial.program || '',
      programCode: partial.programCode || '',
      rank: partial.rank || '',
      beltSize: partial.beltSize || '',
      uniformSize: partial.uniformSize || '',
      startDate: partial.startDate || '',
      tags: partial.tags ? partial.tags.slice() : [],
      medicalNotes: partial.medicalNotes || '',
      emailOptIn: partial.emailOptIn === true,
      smsOptIn: partial.smsOptIn === true,
      staffNotes: partial.staffNotes || '',
      staffNotesInternal: true,
      guardian: partial.guardian === true,
      guardianId: partial.guardianId || '',
      canPickup: partial.canPickup === true,
      getsEmail: partial.getsEmail === true,
      isBilling: partial.isBilling === true,
      unlinkedAt: '',
      priorHouseholds: [],
      phone: null,
    };
  }

  function sampleBook() {
    var home = blankAddress();
    var other = { line1: '200 Preview Court', city: 'DeForest', region: 'WI', postal: '53532' };
    return {
      next: 100,
      households: [
        { id: 'hh_sample', name: 'Sample family', address: home, billingId: 'jordan', archivedAt: '', mergedInto: '' },
        { id: 'hh_preview', name: 'Preview household', address: other, billingId: 'sage', archivedAt: '', mergedInto: '' },
      ],
      members: [
        member({
          id: 'jordan', householdId: 'hh_sample', kind: 'adult', firstName: 'Jordan', lastName: 'Sample',
          dob: '1988-04-12', gender: 'unspecified', email: 'jordan.sample@example.com', locationId: 'waunakee',
          brand: 'LVLUP', program: 'Family', rank: 'Guardian', startDate: '2024-09-03', tags: ['Parent'],
          guardian: true, canPickup: true, getsEmail: true, isBilling: true, emailOptIn: true,
          staffNotes: 'Pays the sample draft. Internal only.',
        }),
        member({
          id: 'riley', householdId: 'hh_sample', kind: 'child', firstName: 'Riley', lastName: 'Sample',
          dob: '2016-03-02', gender: '', email: 'riley.sample@example.com', locationId: 'waunakee',
          brand: 'LVLUP', program: 'Taekwondo', rank: 'Yellow', beltSize: 'YM', uniformSize: 'YM',
          startDate: '2024-09-03', tags: ['Active'], guardianId: 'jordan',
          medicalNotes: 'No known allergies in this sample.',
          staffNotes: 'Prefers the left side of the mat. Internal only.',
        }),
        member({
          id: 'avery', householdId: 'hh_sample', kind: 'child', firstName: 'Avery', lastName: 'Sample',
          dob: '2018-06-15', locationId: 'goninjaW', brand: 'GO NINJA', program: 'Movement Academy',
          programCode: 'ninja_8wk', rank: 'White', beltSize: 'YS', uniformSize: 'YS', startDate: '2025-01-08',
          tags: ['Active'], guardianId: 'jordan', emailOptIn: false,
          staffNotes: 'Cross-brand mat note. Internal only.',
        }),
        member({
          id: 'parker', householdId: 'hh_sample', kind: 'child', firstName: 'Parker', lastName: 'Sample',
          dob: '2022-01-20', locationId: 'eastmad', brand: 'LVLUP', program: 'Mini Tigers', rank: 'White',
          beltSize: 'YS', uniformSize: 'YS', startDate: '2026-02-05', tags: ['Active'], guardianId: 'jordan',
        }),
        member({
          id: 'sage', householdId: 'hh_preview', kind: 'adult', firstName: 'Sage', lastName: 'Sample',
          dob: '1990-11-02', email: 'sage.sample@example.com', address: other, locationId: 'goninjaW',
          brand: 'GO NINJA', program: 'Family', rank: 'Guardian', startDate: '2026-02-01', tags: ['Parent'],
          guardian: true, canPickup: true, getsEmail: true, isBilling: true, emailOptIn: true,
        }),
        member({
          id: 'remy', householdId: 'hh_preview', kind: 'child', firstName: 'Remy', lastName: 'Sample',
          dob: '2017-09-01', address: other, locationId: 'goninjaW', brand: 'GO NINJA',
          program: 'Movement Academy', programCode: 'ninja_8wk', rank: 'White', startDate: '2026-02-01',
          tags: ['Active'], guardianId: 'sage',
        }),
      ],
      contacts: [
        { id: 'ec_alex', householdId: 'hh_sample', name: 'Alex Sample', relationship: 'Uncle', phone: 'sample', archivedAt: '' },
      ],
      audit: [
        {
          id: 'audit_seed',
          at: '2026-11-20T18:04:00.000Z',
          actorName: 'Jordan Sample',
          actorRole: 'parent',
          actorKind: 'parent',
          action: 'profile.edit',
          entityType: 'member',
          entityId: 'riley',
          householdId: 'hh_sample',
          field: 'medicalNotes',
          from: 'empty',
          to: 'No known allergies in this sample.',
          changedByParent: true,
        },
      ],
    };
  }

  function bookOf(input) {
    return input && input.book ? clone(input.book) : sampleBook();
  }

  function findMember(book, id) {
    var found = null;
    book.members.forEach(function (row) { if (row.id === id) found = row; });
    return found;
  }

  function findHousehold(book, id) {
    var found = null;
    book.households.forEach(function (row) { if (row.id === id) found = row; });
    return found;
  }

  function familyAllowed(actor, householdId) {
    if (!actor || tier(actor.role) !== 'parent') return true;
    var ids = actor.familyIds || [];
    return ids.indexOf(householdId) >= 0;
  }

  function nextId(book, prefix) {
    book.next += 1;
    return prefix + '_' + book.next;
  }

  function showValue(field, value) {
    if (field === 'photo') return value ? 'sample photo' : 'empty';
    if (field === 'tags') return value && value.length ? value.join(', ') : 'empty';
    if (field === 'emailOptIn' || field === 'smsOptIn' || field === 'isBilling' || field === 'guardian' || field === 'canPickup' || field === 'getsEmail') {
      return value === true ? 'yes' : 'no';
    }
    if (value == null || value === '') return 'empty';
    return String(value);
  }

  function sameValue(field, left, right) {
    if (field === 'tags') return showValue(field, left) === showValue(field, right);
    return showValue(field, left) === showValue(field, right);
  }

  function pushAudit(book, actor, action, entityId, householdId, field, from, to, at) {
    var who = tier(actor.role);
    var row = {
      id: nextId(book, 'audit'),
      at: at || '2026-12-01T15:00:00.000Z',
      actorName: actor.name || (who === 'parent' ? 'Parent sample' : 'Staff sample'),
      actorRole: who,
      actorKind: who === 'parent' ? 'parent' : 'staff',
      action: action,
      entityType: 'member',
      entityId: entityId,
      householdId: householdId || '',
      field: field,
      from: from,
      to: to,
      changedByParent: who === 'parent',
    };
    book.audit.unshift(row);
    return row;
  }

  function publicMember(row, audience, today) {
    var copy = clone(row);
    copy.age = row.dob ? ageYears(row.dob, today || '2026-12-01') : null;
    copy.staffNotesInternal = true;
    copy.phone = row.phone == null ? null : 'sample';
    if (audience !== 'staff') {
      delete copy.staffNotes;
      delete copy.staffNotesInternal;
    }
    return copy;
  }

  function audienceFor(actor) {
    return tier(actor && actor.role) === 'parent' ? 'parent' : 'staff';
  }

  function allowedField(actor, field) {
    var who = tier(actor.role);
    if (who === 'lead') return PROFILE_FIELDS.indexOf(field) >= 0;
    if (who === 'instructor') return !!INSTRUCTOR_FIELDS[field];
    if (who === 'parent') return !!PARENT_FIELDS[field];
    return false;
  }

  function cleanField(field, value, today) {
    if (field === 'firstName' || field === 'lastName') {
      var name = cleanText(value, LABELS[field], 80);
      if (name.error) return name;
      if (!name.value) return { error: fail(400, 'required', LABELS[field] + ' is required.') };
      return name;
    }
    if (field === 'preferredName' || field === 'program' || field === 'rank' || field === 'beltSize' || field === 'uniformSize') {
      return cleanText(value, LABELS[field], field === 'program' ? 80 : 40);
    }
    if (field === 'medicalNotes' || field === 'staffNotes') return cleanText(value, LABELS[field], 4000);
    if (field === 'email') return cleanEmail(value, false);
    if (field === 'dob') return cleanDob(value, today, false);
    if (field === 'startDate') return cleanStart(value);
    if (field === 'gender') {
      var gender = value == null ? '' : String(value);
      if (GENDERS.indexOf(gender) < 0) return { error: fail(400, 'bad_gender', 'Choose a gender or leave it blank.') };
      return { value: gender };
    }
    if (field === 'photo') return cleanPhoto(value);
    if (field === 'locationId') {
      var school = String(value || '');
      if (LOCATIONS.indexOf(school) < 0) return { error: fail(400, 'bad_location', 'Choose a school.') };
      return { value: school };
    }
    if (field === 'brand') {
      var brand = String(value || '');
      if (BRANDS.indexOf(brand) < 0) return { error: fail(400, 'bad_brand', 'Brand must be LVLUP or Go Ninja.') };
      return { value: brand };
    }
    if (field === 'addressLine1' || field === 'addressCity') return cleanText(value, LABELS[field], 80, { allowDigits: true });
    if (field === 'addressRegion') {
      var region = cleanText(value, 'State', 20);
      if (region.error) return region;
      return { value: region.value.toUpperCase() };
    }
    if (field === 'addressPostal') {
      var postal = String(value || '').trim();
      if (postal && !/^\d{5}$/.test(postal)) return { error: fail(400, 'bad_postal', 'Use a 5-digit postal code.') };
      return { value: postal };
    }
    if (field === 'emailOptIn' || field === 'smsOptIn') return { value: value === true };
    if (field === 'tags') {
      var list = Array.isArray(value) ? value : String(value || '').split(',');
      var tags = [];
      for (var i = 0; i < list.length; i += 1) {
        var tag = cleanText(list[i], 'Tag', 40);
        if (tag.error) return tag;
        if (tag.value && tags.indexOf(tag.value) < 0) tags.push(tag.value);
      }
      if (tags.length > 12) return { error: fail(400, 'bad_tag', 'Use 12 tags or fewer.') };
      return { value: tags };
    }
    return { error: fail(400, 'bad_field', 'That field cannot be edited.') };
  }

  function editMember(book, input) {
    var actor = input.actor || {};
    var row = findMember(book, input.memberId);
    if (!row) return fail(404, 'not_found', 'Not found.');
    if (!familyAllowed(actor, row.householdId)) return fail(404, 'not_found', 'Not found.');
    var who = tier(actor.role);
    if (who === 'parent' && !can(actor.role, 'parent_edit')) return fail(403, 'forbidden', 'A parent can edit contact info, emergency contacts, and medical notes.');
    if (who !== 'parent' && !can(actor.role, 'edit_contact')) return fail(403, 'forbidden', 'Staff can edit this profile.');
    var patch = input.patch || {};
    var keys = Object.keys(patch);
    var changes = [];
    var i;
    for (i = 0; i < keys.length; i += 1) {
      var field = keys[i];
      if (PROFILE_FIELDS.indexOf(field) < 0) return fail(400, 'bad_field', 'That field cannot be edited.');
      if (!allowedField(actor, field)) {
        return fail(403, 'forbidden', who === 'parent'
          ? 'A parent can edit contact info, emergency contacts, and medical notes.'
          : 'An instructor can edit contact info, medical notes, and staff notes. A lead or owner changes name, rank, school, and billing.');
      }
      var cleaned = cleanField(field, patch[field], input.today);
      if (cleaned.error) return cleaned.error;
      if (!sameValue(field, row[field], cleaned.value)) changes.push({ field: field, value: cleaned.value, from: showValue(field, row[field]) });
    }
    if (!changes.length && !input.contacts) return fail(400, 'empty', 'Nothing to save.');
    changes.forEach(function (change) {
      row[change.field] = change.value;
      if (change.field === 'staffNotes') row.staffNotesInternal = true;
      pushAudit(book, actor, 'profile.edit', row.id, row.householdId, change.field, change.from, showValue(change.field, change.value), input.at);
    });
    var addressChanged = changes.some(function (change) {
      return change.field === 'addressLine1' || change.field === 'addressCity' || change.field === 'addressRegion' || change.field === 'addressPostal';
    });
    var home = addressChanged && row.householdId ? findHousehold(book, row.householdId) : null;
    if (home && !home.archivedAt) {
      home.address = {
        line1: row.addressLine1,
        city: row.addressCity,
        region: row.addressRegion,
        postal: row.addressPostal,
      };
      book.members.forEach(function (other) {
        if (other.householdId !== home.id || other.unlinkedAt) return;
        other.addressLine1 = home.address.line1;
        other.addressCity = home.address.city;
        other.addressRegion = home.address.region;
        other.addressPostal = home.address.postal;
      });
    }
    var contactResult = null;
    if (input.contacts) {
      contactResult = replaceContacts(book, {
        actor: actor,
        householdId: row.householdId,
        memberId: row.id,
        contacts: input.contacts,
        at: input.at,
        nested: true,
      });
      if (!contactResult.ok) return contactResult;
    }
    var audits = book.audit.filter(function (item) { return item.at === (input.at || '2026-12-01T15:00:00.000Z') && item.entityId === row.id; });
    return done({
      member: publicMember(row, audienceFor(actor), input.today),
      audit: audits,
      book: book,
    });
  }

  function activeContacts(book, householdId) {
    return book.contacts.filter(function (row) {
      return row.householdId === householdId && !row.archivedAt;
    });
  }

  function replaceContacts(book, input) {
    var actor = input.actor || {};
    var household = findHousehold(book, input.householdId);
    if (!household || household.archivedAt) return fail(404, 'not_found', 'Not found.');
    if (!familyAllowed(actor, household.id)) return fail(404, 'not_found', 'Not found.');
    var who = tier(actor.role);
    if (who === 'parent') {
      if (!can(actor.role, 'parent_emergency')) return fail(403, 'forbidden', 'A parent can edit emergency contacts.');
    } else if (!can(actor.role, 'edit_emergency')) {
      return fail(403, 'forbidden', 'Staff can edit emergency contacts.');
    }
    var incoming = Array.isArray(input.contacts) ? input.contacts : null;
    if (!incoming) return fail(400, 'bad_contacts', 'Send the emergency contacts.');
    if (incoming.length > 6) return fail(400, 'bad_contacts', 'Use 6 emergency contacts or fewer.');
    var kept = {};
    var i;
    for (i = 0; i < incoming.length; i += 1) {
      var item = incoming[i] || {};
      var name = cleanText(item.name, 'Contact name', 80);
      if (name.error) return name.error;
      if (!name.value) return fail(400, 'required', 'Each emergency contact needs a name.');
      var relationship = cleanText(item.relationship, 'Relationship', 80);
      if (relationship.error) return relationship.error;
      if (!relationship.value) return fail(400, 'required', 'Each emergency contact needs a relationship.');
      var phone = cleanPhone(item.phone);
      if (phone.error) return phone.error;
      var existing = item.id ? book.contacts.filter(function (row) { return row.id === item.id && row.householdId === household.id; })[0] : null;
      if (!existing) {
        existing = { id: nextId(book, 'ec'), householdId: household.id, name: '', relationship: '', phone: null, archivedAt: '' };
        book.contacts.push(existing);
        pushAudit(book, actor, 'contact.add', input.memberId || household.billingId, household.id, 'emergencyContact', 'empty', name.value + ' · ' + relationship.value, input.at);
      } else if (existing.name !== name.value || existing.relationship !== relationship.value) {
        pushAudit(book, actor, 'contact.edit', input.memberId || household.billingId, household.id, 'emergencyContact', existing.name + ' · ' + existing.relationship, name.value + ' · ' + relationship.value, input.at);
      }
      existing.name = name.value;
      existing.relationship = relationship.value;
      existing.phone = phone.value;
      existing.archivedAt = '';
      kept[existing.id] = true;
    }
    activeContacts(book, household.id).forEach(function (row) {
      if (kept[row.id]) return;
      row.archivedAt = input.at || '2026-12-01T15:00:00.000Z';
      pushAudit(book, actor, 'contact.archive', input.memberId || household.billingId, household.id, 'emergencyContact', row.name + ' · ' + row.relationship, 'archived', input.at);
    });
    if (input.nested) return done({ book: book });
    return done({ book: book, contacts: publicContacts(book, household.id), household: publicHousehold(book, household.id, input.today) });
  }

  function publicContacts(book, householdId) {
    return activeContacts(book, householdId).map(function (row) {
      return { id: row.id, name: row.name, relationship: row.relationship, phone: row.phone === 'sample' ? 'sample' : null };
    });
  }

  function adultsIn(book, householdId) {
    return book.members.filter(function (row) {
      return row.householdId === householdId && row.kind === 'adult' && !row.unlinkedAt;
    });
  }

  function prefill(book, household) {
    var guardian = adultsIn(book, household.id).filter(function (row) { return row.guardian; })[0] || adultsIn(book, household.id)[0] || null;
    return {
      address: clone(household.address),
      guardianId: guardian ? guardian.id : '',
      guardianName: guardian ? (guardian.firstName + ' ' + guardian.lastName) : '',
    };
  }

  function addMember(book, input) {
    var actor = input.actor || {};
    if (!can(actor.role, 'add_member')) return fail(403, 'forbidden', 'Staff can add a family member.');
    var household = findHousehold(book, input.householdId);
    if (!household || household.archivedAt) return fail(404, 'not_found', 'Not found.');
    var person = input.person || {};
    var kind = person.kind === 'adult' ? 'adult' : person.kind === 'child' ? 'child' : '';
    if (!kind) return fail(400, 'required', 'Choose child or adult.');
    var first = cleanText(person.firstName, 'First name', 80);
    if (first.error) return first.error;
    if (!first.value) return fail(400, 'required', 'First name is required.');
    var last = cleanText(person.lastName, 'Last name', 80);
    if (last.error) return last.error;
    if (!last.value) return fail(400, 'required', 'Last name is required.');
    var dob = cleanDob(person.dob, input.today, kind === 'child');
    if (dob.error) return dob.error;
    var email = cleanEmail(person.email, false);
    if (email.error) return email.error;
    var school = person.locationId || (household.address && book.members[0] && book.members[0].locationId) || 'waunakee';
    if (LOCATIONS.indexOf(school) < 0) return fail(400, 'bad_location', 'Choose a school.');
    var brand = person.brand || (String(school).indexOf('goninja') === 0 ? 'GO NINJA' : 'LVLUP');
    if (BRANDS.indexOf(brand) < 0) return fail(400, 'bad_brand', 'Brand must be LVLUP or Go Ninja.');
    var filled = prefill(book, household);
    var program = cleanText(person.program || (brand === 'GO NINJA' ? 'Movement Academy' : 'Taekwondo'), 'Program', 80);
    if (program.error) return program.error;
    var rank = cleanText(person.rank || 'White', 'Rank', 40);
    if (rank.error) return rank.error;
    var created = member({
      id: nextId(book, 'p'),
      householdId: household.id,
      kind: kind,
      firstName: first.value,
      lastName: last.value,
      dob: dob.value,
      email: email.value,
      address: filled.address,
      locationId: school,
      brand: brand,
      program: program.value,
      programCode: person.programCode || (brand === 'GO NINJA' ? 'ninja_8wk' : ''),
      rank: rank.value,
      startDate: input.today || '2026-12-01',
      guardianId: kind === 'child' ? filled.guardianId : '',
      guardian: kind === 'adult',
      canPickup: kind === 'adult',
      getsEmail: kind === 'adult',
      tags: ['Active'],
    });
    book.members.push(created);
    pushAudit(book, actor, 'member.add', created.id, household.id, 'firstName', 'empty', created.firstName + ' ' + created.lastName, input.at);
    return done({
      member: publicMember(created, 'staff', input.today),
      prefilled: filled,
      book: book,
      quote: quoteHousehold(book, household.id),
      household: publicHousehold(book, household.id, input.today),
    });
  }

  function linkMember(book, input) {
    var actor = input.actor || {};
    if (!can(actor.role, 'link')) return fail(403, 'forbidden', 'Only a lead or owner can link a member to a household.');
    var row = findMember(book, input.memberId);
    var household = findHousehold(book, input.householdId);
    if (!row || !household || household.archivedAt) return fail(404, 'not_found', 'Not found.');
    if (row.householdId && !row.unlinkedAt) return fail(400, 'use_move', 'That member is already in a household. Move them instead.');
    var from = row.householdId || 'empty';
    row.householdId = household.id;
    row.unlinkedAt = '';
    row.isBilling = false;
    if (row.kind === 'child') {
      var filled = prefill(book, household);
      if (!row.guardianId) row.guardianId = filled.guardianId;
      row.addressLine1 = filled.address.line1;
      row.addressCity = filled.address.city;
      row.addressRegion = filled.address.region;
      row.addressPostal = filled.address.postal;
    }
    pushAudit(book, actor, 'household.link', row.id, household.id, 'householdId', from, household.name, input.at);
    return done({ member: publicMember(row, 'staff', input.today), book: book, quote: quoteHousehold(book, household.id), household: publicHousehold(book, household.id, input.today) });
  }

  function moveMember(book, input) {
    var actor = input.actor || {};
    if (!can(actor.role, 'move')) return fail(403, 'forbidden', 'Only a lead or owner can move a household.');
    var row = findMember(book, input.memberId);
    var household = findHousehold(book, input.householdId);
    if (!row || !household || household.archivedAt) return fail(404, 'not_found', 'Not found.');
    if (!row.householdId || row.unlinkedAt) return fail(400, 'use_link', 'Link this member before moving them.');
    if (row.householdId === household.id) return fail(400, 'same_household', 'They are already in this household.');
    var previous = findHousehold(book, row.householdId);
    row.priorHouseholds.push({ householdId: row.householdId, unlinkedAt: input.at || '2026-12-01T15:00:00.000Z', reason: 'move' });
    if (row.isBilling && previous) {
      row.isBilling = false;
      if (previous.billingId === row.id) previous.billingId = '';
      pushAudit(book, actor, 'household.billing', row.id, previous.id, 'isBilling', 'yes', 'no', input.at);
    }
    var fromName = previous ? previous.name : row.householdId;
    row.householdId = household.id;
    row.unlinkedAt = '';
    if (row.kind === 'child') {
      var filled = prefill(book, household);
      row.guardianId = filled.guardianId;
      row.addressLine1 = filled.address.line1;
      row.addressCity = filled.address.city;
      row.addressRegion = filled.address.region;
      row.addressPostal = filled.address.postal;
    }
    pushAudit(book, actor, 'household.move', row.id, household.id, 'householdId', fromName, household.name, input.at);
    return done({
      member: publicMember(row, 'staff', input.today),
      book: book,
      quote: quoteHousehold(book, household.id),
      household: publicHousehold(book, household.id, input.today),
    });
  }

  function unlinkMember(book, input) {
    var actor = input.actor || {};
    if (!can(actor.role, 'unlink')) return fail(403, 'forbidden', 'Only a lead or owner can remove someone from a household.');
    var row = findMember(book, input.memberId);
    if (!row) return fail(404, 'not_found', 'Not found.');
    if (!input.confirm) {
      return fail(400, 'needs_confirm', 'Remove ' + row.firstName + ' ' + row.lastName + ' from this household? The member stays on file.');
    }
    if (!row.householdId || row.unlinkedAt) return fail(400, 'already_unlinked', 'They are not in a household.');
    var previous = findHousehold(book, row.householdId);
    var fromName = previous ? previous.name : row.householdId;
    row.priorHouseholds.push({ householdId: row.householdId, unlinkedAt: input.at || '2026-12-01T15:00:00.000Z', reason: 'unlink' });
    if (row.isBilling && previous && previous.billingId === row.id) previous.billingId = '';
    row.isBilling = false;
    row.householdId = '';
    row.unlinkedAt = input.at || '2026-12-01T15:00:00.000Z';
    pushAudit(book, actor, 'household.unlink', row.id, previous ? previous.id : '', 'householdId', fromName, 'unlinked', input.at);
    return done({
      member: publicMember(row, 'staff', input.today),
      removed: false,
      archived: true,
      book: book,
      quote: previous ? quoteHousehold(book, previous.id) : null,
      household: previous ? publicHousehold(book, previous.id, input.today) : null,
    });
  }

  function setBilling(book, input) {
    var actor = input.actor || {};
    if (!can(actor.role, 'billing')) return fail(403, 'forbidden', 'Only a lead or owner can change the billing contact.');
    var row = findMember(book, input.memberId);
    var household = findHousehold(book, input.householdId || (row && row.householdId));
    if (!row || !household || row.householdId !== household.id || row.unlinkedAt) return fail(404, 'not_found', 'Not found.');
    if (row.kind !== 'adult') return fail(400, 'bad_billing', 'The billing contact is an adult.');
    if (row.isBilling && household.billingId === row.id) return fail(400, 'empty', 'They are already the billing contact.');
    book.members.forEach(function (other) {
      if (other.householdId === household.id && other.isBilling && other.id !== row.id) {
        other.isBilling = false;
        pushAudit(book, actor, 'household.billing', other.id, household.id, 'isBilling', 'yes', 'no', input.at);
      }
    });
    row.isBilling = true;
    household.billingId = row.id;
    pushAudit(book, actor, 'household.billing', row.id, household.id, 'isBilling', 'no', 'yes', input.at);
    return done({ member: publicMember(row, 'staff', input.today), book: book, household: publicHousehold(book, household.id, input.today) });
  }

  function setFlags(book, input) {
    var actor = input.actor || {};
    var row = findMember(book, input.memberId);
    if (!row || row.unlinkedAt || !row.householdId) return fail(404, 'not_found', 'Not found.');
    if (row.kind !== 'adult') return fail(400, 'bad_adult', 'Only an adult can be a guardian, pick up, or get household email.');
    var flags = [
      ['guardian', 'set_guardian', 'Guardian'],
      ['canPickup', 'set_pickup', 'Pickup'],
      ['getsEmail', 'set_email', 'Email'],
    ];
    var changed = false;
    for (var i = 0; i < flags.length; i += 1) {
      var key = flags[i][0];
      if (input[key] == null) continue;
      if (!can(actor.role, flags[i][1])) return fail(403, 'forbidden', 'Staff set guardians, pickup, and email.');
      var next = input[key] === true;
      if (row[key] === next) continue;
      var from = row[key] === true ? 'yes' : 'no';
      row[key] = next;
      changed = true;
      pushAudit(book, actor, 'household.flag', row.id, row.householdId, key, from, next ? 'yes' : 'no', input.at);
    }
    if (!changed) return fail(400, 'empty', 'Nothing to save.');
    return done({ member: publicMember(row, 'staff', input.today), book: book, household: publicHousehold(book, row.householdId, input.today) });
  }

  function mergeHouseholds(book, input) {
    var actor = input.actor || {};
    if (!can(actor.role, 'merge')) return fail(403, 'forbidden', 'Only a lead or owner can merge households.');
    var source = findHousehold(book, input.sourceId);
    var target = findHousehold(book, input.targetId);
    if (!source || !target || source.archivedAt || target.archivedAt) return fail(404, 'not_found', 'Not found.');
    if (source.id === target.id) return fail(400, 'same_household', 'Choose a different household.');
    if (!input.confirm) {
      return fail(400, 'needs_confirm', 'Merge ' + source.name + ' into ' + target.name + '? Members move. The old household is archived. Nothing is deleted.');
    }
    book.members.forEach(function (row) {
      if (row.householdId !== source.id || row.unlinkedAt) return;
      row.priorHouseholds.push({ householdId: source.id, unlinkedAt: input.at || '2026-12-01T15:00:00.000Z', reason: 'merge' });
      if (row.isBilling) {
        row.isBilling = false;
        pushAudit(book, actor, 'household.billing', row.id, source.id, 'isBilling', 'yes', 'no', input.at);
      }
      row.householdId = target.id;
      if (row.kind === 'child') {
        var filled = prefill(book, target);
        row.guardianId = filled.guardianId || row.guardianId;
        row.addressLine1 = target.address.line1;
        row.addressCity = target.address.city;
        row.addressRegion = target.address.region;
        row.addressPostal = target.address.postal;
      }
      pushAudit(book, actor, 'household.merge', row.id, target.id, 'householdId', source.name, target.name, input.at);
    });
    source.billingId = '';
    source.archivedAt = input.at || '2026-12-01T15:00:00.000Z';
    source.mergedInto = target.id;
    return done({
      archived: true,
      removed: false,
      book: book,
      quote: quoteHousehold(book, target.id),
      household: publicHousehold(book, target.id, input.today),
    });
  }

  function peopleMatch(book, person, skipId) {
    var email = norm(person.email);
    var first = norm(person.firstName || person.first);
    var last = norm(person.lastName || person.last);
    var dob = String(person.dob || '');
    return book.members.filter(function (row) {
      if (row.id === skipId) return false;
      if (email && norm(row.email) === email) return true;
      var sameName = first && last && norm(row.firstName) === first && norm(row.lastName) === last;
      if (!sameName) return false;
      if (dob && row.dob && dob === row.dob) return true;
      return true;
    }).map(function (row) {
      return { id: row.id, firstName: row.firstName, lastName: row.lastName, email: row.email || '', dob: row.dob || '' };
    });
  }

  function addFamily(book, input) {
    var actor = input.actor || {};
    if (!can(actor.role, 'add_member')) return fail(403, 'forbidden', 'Staff can add a family.');
    var parent = input.parent || {};
    var kids = Array.isArray(input.children) ? input.children : [];
    if (!kids.length) return fail(400, 'required', 'Add at least one child.');
    var first = cleanText(parent.firstName, 'First name', 80);
    if (first.error) return first.error;
    if (!first.value) return fail(400, 'required', 'Parent first name is required.');
    var last = cleanText(parent.lastName, 'Last name', 80);
    if (last.error) return last.error;
    if (!last.value) return fail(400, 'required', 'Parent last name is required.');
    var email = cleanEmail(parent.email, true);
    if (email.error) return email.error;
    var school = parent.locationId || 'waunakee';
    if (LOCATIONS.indexOf(school) < 0) return fail(400, 'bad_location', 'Choose a school.');
    var brand = parent.brand || (String(school).indexOf('goninja') === 0 ? 'GO NINJA' : 'LVLUP');
    if (BRANDS.indexOf(brand) < 0) return fail(400, 'bad_brand', 'Brand must be LVLUP or Go Ninja.');
    var line = cleanText(parent.addressLine1 || '100 Sample Lane', 'Address', 80, { allowDigits: true });
    if (line.error) return line.error;
    var city = cleanText(parent.addressCity || 'Waunakee', 'City', 80);
    if (city.error) return city.error;
    var region = cleanText(parent.addressRegion || 'WI', 'State', 20);
    if (region.error) return region.error;
    var postal = String(parent.addressPostal || '53597').trim();
    if (!/^\d{5}$/.test(postal)) return fail(400, 'bad_postal', 'Use a 5-digit postal code.');
    var candidates = [{ firstName: first.value, lastName: last.value, email: email.value, dob: parent.dob || '' }];
    var cleanedKids = [];
    var i;
    for (i = 0; i < kids.length; i += 1) {
      var kid = kids[i] || {};
      var kidFirst = cleanText(kid.firstName, 'Child first name', 80);
      if (kidFirst.error) return kidFirst.error;
      if (!kidFirst.value) return fail(400, 'required', 'Each child needs a first name.');
      var kidLast = cleanText(kid.lastName || last.value, 'Child last name', 80);
      if (kidLast.error) return kidLast.error;
      if (!kidLast.value) return fail(400, 'required', 'Each child needs a last name.');
      var kidDob = cleanDob(kid.dob, input.today, true);
      if (kidDob.error) return kidDob.error;
      var kidSchool = kid.locationId || school;
      if (LOCATIONS.indexOf(kidSchool) < 0) return fail(400, 'bad_location', 'Choose a school.');
      var kidBrand = kid.brand || (String(kidSchool).indexOf('goninja') === 0 ? 'GO NINJA' : brand);
      if (BRANDS.indexOf(kidBrand) < 0) return fail(400, 'bad_brand', 'Brand must be LVLUP or Go Ninja.');
      cleanedKids.push({
        firstName: kidFirst.value,
        lastName: kidLast.value,
        dob: kidDob.value,
        locationId: kidSchool,
        brand: kidBrand,
        program: kid.program || (kidBrand === 'GO NINJA' ? 'Movement Academy' : 'Taekwondo'),
        programCode: kid.programCode || (kidBrand === 'GO NINJA' ? 'ninja_8wk' : ''),
      });
      candidates.push({ firstName: kidFirst.value, lastName: kidLast.value, dob: kidDob.value, email: '' });
    }
    var matches = [];
    var seen = {};
    candidates.forEach(function (person) {
      peopleMatch(book, person).forEach(function (hit) {
        if (seen[hit.id]) return;
        seen[hit.id] = true;
        matches.push(hit);
      });
    });
    if (matches.length) {
      return fail(409, 'possible_match', MATCH_MESSAGE, { matches: matches });
    }
    var address = { line1: line.value, city: city.value, region: region.value.toUpperCase(), postal: postal };
    var household = {
      id: nextId(book, 'hh'),
      name: last.value + ' family',
      address: address,
      billingId: '',
      archivedAt: '',
      mergedInto: '',
    };
    var parentRow = member({
      id: nextId(book, 'p'),
      householdId: household.id,
      kind: 'adult',
      firstName: first.value,
      lastName: last.value,
      email: email.value,
      address: address,
      locationId: school,
      brand: brand,
      program: 'Family',
      rank: 'Guardian',
      startDate: input.today || '2026-12-01',
      guardian: true,
      canPickup: true,
      getsEmail: true,
      isBilling: true,
      emailOptIn: true,
      tags: ['Parent'],
    });
    household.billingId = parentRow.id;
    book.households.push(household);
    book.members.push(parentRow);
    pushAudit(book, actor, 'family.add', parentRow.id, household.id, 'firstName', 'empty', parentRow.firstName + ' ' + parentRow.lastName, input.at);
    var childRows = cleanedKids.map(function (kid) {
      var child = member({
        id: nextId(book, 'p'),
        householdId: household.id,
        kind: 'child',
        firstName: kid.firstName,
        lastName: kid.lastName,
        dob: kid.dob,
        address: address,
        locationId: kid.locationId,
        brand: kid.brand,
        program: kid.program,
        programCode: kid.programCode,
        rank: 'White',
        startDate: input.today || '2026-12-01',
        guardianId: parentRow.id,
        tags: ['Active'],
      });
      book.members.push(child);
      pushAudit(book, actor, 'family.add', child.id, household.id, 'firstName', 'empty', child.firstName + ' ' + child.lastName, input.at);
      return publicMember(child, 'staff', input.today);
    });
    return done({
      household: publicHousehold(book, household.id, input.today),
      parent: publicMember(parentRow, 'staff', input.today),
      children: childRows,
      quote: quoteHousehold(book, household.id),
      book: book,
    });
  }

  // LVLUP (taekwondo) family discount. The 3rd paying child in a household and
  // beyond saves at that child's school rate. Mirrors familyDiscountPreview in
  // src/billing.ts. Sample prices; nothing is charged.
  var LVLUP_FAMILY_PCT = { waunakee: 30, verona: 50, eastmad: 50, deforest: 50 };
  var LVLUP_SAMPLE_TUITION_CENTS = 17900;

  function lvlupFamilyTrack(book, householdId) {
    var kids = book.members.filter(function (row) {
      return row.householdId === householdId
        && row.kind === 'child'
        && !row.unlinkedAt
        && LVLUP_FAMILY_PCT[row.locationId] != null   // an LVLUP school with a family rate
        && row.program
        && (row.tags || []).indexOf('Active') >= 0;
    }).slice().sort(function (a, b) {
      return String(a.startDate).localeCompare(String(b.startDate)) || String(a.id).localeCompare(String(b.id));
    });
    var listCents = 0, discountCents = 0;
    var children = kids.map(function (kid, index) {
      var unit = LVLUP_SAMPLE_TUITION_CENTS;
      var rate = index >= 2 ? LVLUP_FAMILY_PCT[kid.locationId] : 0;   // 3rd child and up
      var off = Math.round(unit * rate / 100);
      listCents += unit;
      discountCents += off;
      return {
        childKey: kid.id,
        name: kid.firstName + ' ' + kid.lastName,
        program: kid.program,
        locationId: kid.locationId,
        listCents: unit,
        dueCents: unit - off,
        discountCents: off,
        siblingLabel: rate ? ('Family ' + rate + '% off') : '',
        rank: index + 1,
        brand: 'LVLUP',
      };
    });
    return { listCents: listCents, discountCents: discountCents, dueCents: listCents - discountCents, children: children };
  }

  function quoteHousehold(book, householdId) {
    var hd = root.HouseholdDiscounts;
    // Go Ninja sibling track (unchanged rules).
    var gnKids = book.members.filter(function (row) {
      return row.householdId === householdId && row.kind === 'child' && !row.unlinkedAt && row.programCode && (row.locationId === 'goninjaW' || row.locationId === 'goninjaV');
    }).slice().sort(function (a, b) {
      return String(a.startDate).localeCompare(String(b.startDate)) || String(a.id).localeCompare(String(b.id));
    });
    var gn = { listCents: 0, discountCents: 0, dueCents: 0, children: [] };
    if (hd && gnKids.length) {
      var lines = gnKids.map(function (kid) {
        return {
          lineId: 'line_' + kid.id,
          childKey: kid.id,
          label: kid.firstName + ' ' + kid.lastName,
          program: kid.programCode,
          locationId: kid.locationId,
          unitPriceCents: ((root.CrmPrices && root.CrmPrices.goninja && root.CrmPrices.goninja.academyAges57Cents) || 13900),
          quantity: 1,
        };
      });
      gn = hd.quoteHousehold({ rules: hd.defaultRules(), lines: lines });
      gn.children.forEach(function (child) {
        var kid = gnKids.filter(function (row) { return row.id === child.childKey; })[0];
        child.name = kid ? (kid.firstName + ' ' + kid.lastName) : child.childKey;
      });
    }
    // LVLUP family track (3rd paying child and up).
    var lvl = lvlupFamilyTrack(book, householdId);
    var children = gn.children.concat(lvl.children);
    var listCents = (gn.listCents || 0) + lvl.listCents;
    var discountCents = (gn.discountCents || 0) + lvl.discountCents;
    var dueCents = (gn.dueCents || 0) + lvl.dueCents;
    var note;
    if (!children.length) {
      note = 'No sibling discount on this household yet. A 2nd Go Ninja child, or a 3rd LVLUP child, discounts automatically.';
    } else if (discountCents > 0) {
      note = 'Sample prices. Nothing was charged.';
    } else {
      note = 'Sample prices. A 2nd Go Ninja child, or a 3rd LVLUP child, discounts automatically. Nothing was charged.';
    }
    return { charged: false, preview: true, listCents: listCents, discountCents: discountCents, dueCents: dueCents, children: children, note: note };
  }

  function hideStaffNotes(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      var i;
      for (i = node.length - 1; i >= 0; i--) {
        if (node[i] && node[i].field === 'staffNotes') node.splice(i, 1);
        else hideStaffNotes(node[i]);
      }
      return;
    }
    delete node.staffNotes;
    delete node.staffNotesInternal;
    Object.keys(node).forEach(function (key) { hideStaffNotes(node[key]); });
  }

  function publicHousehold(book, householdId, today, audience) {
    var household = findHousehold(book, householdId);
    if (!household) return null;
    var who = audience || 'staff';
    var people = book.members.filter(function (row) { return row.householdId === household.id && !row.unlinkedAt; });
    return {
      id: household.id,
      name: household.name,
      archivedAt: household.archivedAt || '',
      mergedInto: household.mergedInto || '',
      address: clone(household.address),
      billingId: household.billingId || '',
      prefilled: prefill(book, household),
      members: people.map(function (row) { return publicMember(row, who, today); }),
      contacts: publicContacts(book, household.id),
      quote: quoteHousehold(book, household.id),
    };
  }

  function historyRows(book, memberId, audience) {
    var row = findMember(book, memberId);
    var householdId = row ? row.householdId : '';
    return book.audit.filter(function (item) {
      if (audience !== 'staff' && item.field === 'staffNotes') return false;
      return item.entityId === memberId || (householdId && item.householdId === householdId && item.entityId === memberId);
    });
  }

  function adopt(book, input) {
    var actor = input.actor || { name: 'Staff sample', role: 'lead' };
    if (findMember(book, input.id)) return done({ book: book, member: publicMember(findMember(book, input.id), 'staff', input.today) });
    var first = cleanText(input.firstName || input.first, 'First name', 80);
    if (first.error || !first.value) return fail(400, 'required', 'First name is required.');
    var last = cleanText(input.lastName || input.last, 'Last name', 80);
    if (last.error || !last.value) return fail(400, 'required', 'Last name is required.');
    var school = LOCATIONS.indexOf(input.locationId) >= 0 ? input.locationId : 'waunakee';
    var brand = BRANDS.indexOf(input.brand) >= 0 ? input.brand : (String(school).indexOf('goninja') === 0 ? 'GO NINJA' : 'LVLUP');
    var created = member({
      id: String(input.id),
      householdId: '',
      kind: input.kind === 'adult' ? 'adult' : 'child',
      firstName: first.value,
      lastName: last.value,
      locationId: school,
      brand: brand,
      program: input.program || '',
      rank: input.rank || '',
      startDate: input.today || '2026-12-01',
      tags: ['Active'],
    });
    created.unlinkedAt = input.today || '2026-12-01';
    book.members.push(created);
    pushAudit(book, actor, 'member.adopt', created.id, '', 'firstName', 'empty', created.firstName + ' ' + created.lastName, input.at);
    return done({ book: book, member: publicMember(created, 'staff', input.today) });
  }

  function apply(action, input) {
    var body = input || {};
    var book = bookOf(body);
    var today = body.today || '2026-12-01';
    body.today = today;
    function forActor(result) {
      if (result && audienceFor(body.actor) !== 'staff') hideStaffNotes(result);
      return result;
    }
    if (action === 'flags') return done(Object.assign({ flags: FLAGS }, stamp()));
    if (action === 'view') {
      var row = findMember(book, body.memberId);
      if (!row) return fail(404, 'not_found', 'Not found.');
      if (!familyAllowed(body.actor, row.householdId || '')) return fail(404, 'not_found', 'Not found.');
      var audience = audienceFor(body.actor);
      return forActor(done({
        member: publicMember(row, audience, today),
        contacts: row.householdId ? publicContacts(book, row.householdId) : [],
        household: row.householdId ? publicHousehold(book, row.householdId, today, audience) : null,
        history: historyRows(book, row.id, audience),
      }));
    }
    if (action === 'history') {
      var subject = findMember(book, body.memberId);
      if (!subject) return fail(404, 'not_found', 'Not found.');
      if (!familyAllowed(body.actor, subject.householdId || '')) return fail(404, 'not_found', 'Not found.');
      return forActor(done({ history: historyRows(book, subject.id, audienceFor(body.actor)), member: publicMember(subject, audienceFor(body.actor), today) }));
    }
    if (action === 'quote') {
      if (!findHousehold(book, body.householdId)) return fail(404, 'not_found', 'Not found.');
      return forActor(done({ quote: quoteHousehold(book, body.householdId), household: publicHousehold(book, body.householdId, today, audienceFor(body.actor)) }));
    }
    var result;
    if (action === 'edit') result = editMember(book, body);
    else if (action === 'contacts') result = replaceContacts(book, body);
    else if (action === 'add-member') result = addMember(book, body);
    else if (action === 'link') result = linkMember(book, body);
    else if (action === 'move') result = moveMember(book, body);
    else if (action === 'unlink') result = unlinkMember(book, body);
    else if (action === 'billing') result = setBilling(book, body);
    else if (action === 'adults') result = setFlags(book, body);
    else if (action === 'merge') result = mergeHouseholds(book, body);
    else if (action === 'add-family') result = addFamily(book, body);
    else if (action === 'duplicates') {
      return done({ matches: peopleMatch(book, body.person || {}, body.memberId), message: MATCH_MESSAGE });
    } else if (action === 'adopt') result = adopt(book, body);
    else return fail(404, 'unknown_action', 'That profile action is not available.');
    return forActor(result);
  }

  var api = {
    FLAGS: FLAGS,
    MATCH_MESSAGE: MATCH_MESSAGE,
    LOCATIONS: LOCATIONS,
    BRANDS: BRANDS,
    LABELS: LABELS,
    flags: function () { return { PROFILE_EDIT_ENABLED: false, MEMBER_SELF_EDIT_ENABLED: false }; },
    tier: tier,
    can: can,
    ageYears: ageYears,
    samplePhoto: samplePhoto,
    sampleBook: sampleBook,
    apply: apply,
    quoteHousehold: quoteHousehold,
  };
  root.ProfileEdit = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
