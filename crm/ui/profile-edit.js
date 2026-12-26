/* Profile edit, household manager, and parent self-edit. Sample preview only. */
(function (root) {
  var PE = root.ProfileEdit;
  var KEY = 'lvlupCrmProfileBookV1';
  var book = null;

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function money(cents) {
    var n = Math.round(Number(cents) || 0);
    var abs = Math.abs(n);
    return (n < 0 ? '-' : '') + '$' + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
  }

  function storage() {
    try { return root.localStorage; } catch (err) { return null; }
  }

  function load() {
    var store = storage();
    if (!store) return PE.sampleBook();
    try {
      var parsed = JSON.parse(store.getItem(KEY) || 'null');
      if (parsed && parsed.members && parsed.households) return parsed;
    } catch (err) { /* keep the sample book */ }
    return PE.sampleBook();
  }

  function ensure() {
    if (!book) book = load();
    return book;
  }

  function persist() {
    var store = storage();
    if (!store) return;
    try { store.setItem(KEY, JSON.stringify(book)); } catch (err) { /* private mode */ }
  }

  function reset() {
    book = PE.sampleBook();
    persist();
  }

  function todayOf(ctx) {
    return (ctx && ctx.today) || '2026-12-01';
  }

  function actor(ctx) {
    if (ctx && ctx.mode === 'parent') return { name: 'Jordan Sample', role: 'parent', familyIds: ['hh_sample'] };
    var role = ctx && ctx.ui && ctx.ui.profileRole === 'instructor' ? 'instructor' : 'lead';
    return { name: role === 'lead' ? 'Alex Sample' : 'Sam Preview', role: role, familyIds: [] };
  }

  function atNow() {
    return new Date().toISOString();
  }

  function run(action, ctx, extra) {
    ensure();
    var input = Object.assign({
      book: book,
      actor: actor(ctx),
      today: todayOf(ctx),
      at: atNow(),
    }, extra || {});
    return PE.apply(action, input);
  }

  function member(id) {
    ensure();
    var found = null;
    book.members.forEach(function (row) { if (row.id === id) found = row; });
    return found;
  }

  function householdOf(row) {
    if (!row || !row.householdId) return null;
    var found = null;
    book.households.forEach(function (item) { if (item.id === row.householdId) found = item; });
    return found;
  }

  function adopt(ctx, id) {
    var existing = member(id);
    if (existing) return existing;
    var who = ctx && ctx.findPerson ? ctx.findPerson(id) : null;
    if (!who || who.id !== id) return null;
    var result = run('adopt', ctx, {
      id: who.id,
      firstName: who.first,
      lastName: who.last,
      locationId: who.school,
      brand: String(who.school || '').indexOf('goninja') === 0 ? 'GO NINJA' : 'LVLUP',
      kind: who.role === 'parent' ? 'adult' : 'child',
      program: who.programLabel || who.program || '',
      rank: who.belt || '',
    });
    if (!result.ok) return null;
    book = result.book;
    persist();
    return member(id);
  }

  function pencil() {
    return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  }

  function cashIcon() {
    return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/></svg>';
  }

  // ---- Point-of-sale "Create a charge" (preview; nothing is charged) -----------
  // The revenue categories a charge line can use. Ids match the backend
  // POS_REVENUE_CATEGORIES / qbo-export, so a line posts to the right income account.
  var POS_CATEGORIES = [
    { id: 'tuition', label: 'Tuition', brand: 'LVLUP' },
    { id: 'events', label: 'Events', brand: 'LVLUP' },
    { id: 'tournaments', label: 'Tournaments', brand: 'LVLUP' },
    { id: 'retail', label: 'Retail / Pro Shop', brand: 'LVLUP' },
    { id: 'private_lessons', label: 'Private Lessons', brand: 'LVLUP' },
    { id: 'lvlup_parties', label: 'Birthday Parties', brand: 'LVLUP' },
    { id: 'gn_classes', label: 'Classes', brand: 'GO NINJA' },
    { id: 'gn_after_school', label: 'After School', brand: 'GO NINJA' },
    { id: 'gn_summer_camp', label: 'Summer Camp', brand: 'GO NINJA' },
    { id: 'gn_events', label: 'Events', brand: 'GO NINJA' },
    { id: 'gn_parties', label: 'Birthday Parties', brand: 'GO NINJA' },
    { id: 'gn_retail', label: 'Retail', brand: 'GO NINJA' },
  ];
  // Sample saved payment methods (opaque ids — never a real card number).
  var POS_METHODS = [
    { id: 'pm_visa_4242', label: 'Visa ···· 4242' },
    { id: 'pm_mc_5309', label: 'Mastercard ···· 5309' },
    { id: 'pm_ach_1121', label: 'Bank ···· 1121 (ACH)' },
  ];
  // Sample upcoming events a member can be registered for (price in cents).
  var POS_EVENTS = [
    { id: 'ev_winter_camp', name: 'Winter Break Camp', cents: 29900, cat: 'events' },
    { id: 'ev_belt_test', name: 'Belt Test', cents: 4900, cat: 'events' },
    { id: 'ev_tournament', name: 'In-house Tournament', cents: 5500, cat: 'tournaments' },
    { id: 'ev_pno', name: "Parents' Night Out", cents: 3500, cat: 'gn_events' },
    { id: 'ev_gn_camp', name: 'Go Ninja Summer Camp', cents: 29900, cat: 'gn_summer_camp' },
  ];
  // Sample pro-shop items.
  var POS_ITEMS = [
    { id: 'it_belt', name: 'Replacement belt', cents: 2500 },
    { id: 'it_socks', name: 'Grip socks', cents: 1200 },
    { id: 'it_tee', name: 'LVLUP tee', cents: 2000 },
    { id: 'it_gloves', name: 'Sparring gloves', cents: 3900 },
    { id: 'it_bottle', name: 'Water bottle', cents: 1500 },
  ];

  function isNinja(row) { return row && row.brand === 'GO NINJA'; }
  function catLabel(id) {
    var c = POS_CATEGORIES.filter(function (x) { return x.id === id; })[0];
    return c ? c.label : id;
  }
  function categorySelect(id, selected) {
    var byBrand = { LVLUP: [], 'GO NINJA': [] };
    POS_CATEGORIES.forEach(function (c) { byBrand[c.brand].push(c); });
    function group(brand) {
      return '<optgroup label="' + esc(brand === 'LVLUP' ? 'LVLUP' : 'Go Ninja') + '">' + byBrand[brand].map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (c.id === selected ? ' selected' : '') + '>' + esc(c.label) + '</option>';
      }).join('') + '</optgroup>';
    }
    return '<select id="' + esc(id) + '">' + group('LVLUP') + group('GO NINJA') + '</select>';
  }

  function posLines(ui) { return Array.isArray(ui.posLines) ? ui.posLines : []; }
  function posTotal(ui) {
    return posLines(ui).reduce(function (sum, l) { return sum + l.amountCents * (l.qty || 1); }, 0);
  }
  function posByCategory(ui) {
    var map = {};
    var order = [];
    posLines(ui).forEach(function (l) {
      if (map[l.category] == null) { map[l.category] = 0; order.push(l.category); }
      map[l.category] += l.amountCents * (l.qty || 1);
    });
    return order.map(function (id) { return { category: id, label: catLabel(id), amountCents: map[id] }; });
  }

  function addLineForm(ui, row) {
    var kind = ui.posAddKind || 'misc';
    function tab(k, label) {
      return '<button type="button" class="chip' + (kind === k ? ' on' : '') + '" data-act="profile-charge-kind" data-kind="' + k + '" aria-pressed="' + (kind === k ? 'true' : 'false') + '">' + esc(label) + '</button>';
    }
    var body = '';
    if (kind === 'misc') {
      body = '<label>Category' + categorySelect('pos-misc-cat', isNinja(row) ? 'gn_retail' : 'retail') + '</label>' +
        '<label>Description<input id="pos-misc-desc" placeholder="What is this charge for?"></label>' +
        '<label>Amount<input id="pos-misc-amt" inputmode="decimal" placeholder="0.00"></label>';
    } else if (kind === 'event') {
      body = '<label>Event<select id="pos-event-id">' + POS_EVENTS.map(function (e) {
        return '<option value="' + esc(e.id) + '">' + esc(e.name) + ' — ' + money(e.cents) + '</option>';
      }).join('') + '</select></label>' +
        '<p class="meta">Registers ' + esc(row.firstName) + ' and adds the fee. Preview only.</p>';
    } else {
      body = '<label>Item<select id="pos-item-id">' + POS_ITEMS.map(function (i) {
        return '<option value="' + esc(i.id) + '">' + esc(i.name) + ' — ' + money(i.cents) + '</option>';
      }).join('') + '</select></label>' +
        '<label>Quantity<input id="pos-item-qty" inputmode="numeric" value="1"></label>';
    }
    return '<div class="card pos-add"><div class="chips" role="group" aria-label="Line type">' +
      tab('misc', 'Misc charge') + tab('event', 'Event') + tab('item', 'Pro shop') + '</div>' +
      '<div class="profile-form">' + body + '</div>' +
      '<button type="button" class="big" data-act="profile-charge-add">Add to charge</button></div>';
  }

  function chargeHtml(ui, row) {
    var lines = posLines(ui);
    var method = ui.posMethod || POS_METHODS[0].id;
    var total = posTotal(ui);
    var linesHtml = lines.length ? lines.map(function (l, i) {
      var qty = l.qty || 1;
      return '<div class="pos-line"><div><strong>' + esc(l.description || catLabel(l.category)) + '</strong>' +
        '<div class="meta">' + esc(catLabel(l.category)) + (qty > 1 ? ' · ×' + qty : '') + '</div></div>' +
        '<div class="pos-line-amt">' + money(l.amountCents * qty) + '</div>' +
        '<button type="button" class="textbtn" data-act="profile-charge-remove" data-index="' + i + '" aria-label="Remove line">Remove</button></div>';
    }).join('') : '<p class="quiet">No lines yet. Add a misc charge, an event, or a pro-shop item.</p>';
    var breakdown = total > 0 ? '<div class="pos-breakdown"><div class="pos-breakdown-k">By category</div>' +
      posByCategory(ui).map(function (c) {
        return '<div class="pos-break-row"><span>' + esc(c.label) + '</span><span>' + money(c.amountCents) + '</span></div>';
      }).join('') + '</div>' : '';
    var methodSel = '<label>Charge to<select id="pos-method">' + POS_METHODS.map(function (m) {
      return '<option value="' + esc(m.id) + '"' + (m.id === method ? ' selected' : '') + '>' + esc(m.label) + '</option>';
    }).join('') + '</select></label>';
    var posLive = ui.chargesOn === true && ui.posChargesOn === true;
    var chargeNote = posLive
      ? 'This charge is sent to the server. A saved card is charged when the school and gateway allow it.'
      : (ui.chargesOn === true
        ? 'Billing charges are on. Point-of-sale charging is still gated off — nothing is sent or charged.'
        : 'Preview only. Point-of-sale charging is gated off — nothing is sent or charged.');
    return '<section id="profile-editor" class="profile-editor" aria-label="Create a charge">' +
      '<h1>Create a charge</h1><p class="lede">For ' + esc(row.firstName + ' ' + row.lastName) + ' · ' + esc(isNinja(row) ? 'Go Ninja' : 'LVLUP') + '</p>' +
      errorBox(ui) +
      addLineForm(ui, row) +
      '<h2>Charge</h2><div class="pos-lines">' + linesHtml + '</div>' +
      breakdown +
      '<div class="pos-total"><span>Total</span><strong>' + money(total) + '</strong></div>' +
      '<div class="card">' + methodSel + '</div>' +
      '<p class="internal-flag">' + chargeNote + '</p>' +
      '<p class="meta"><button type="button" class="textbtn" data-act="open-pos" data-pos-tab="register">Open the Pro Shop register</button> for a sale, another charge, a guest, or inventory.</p>' +
      '<div class="profile-actions"><button type="button" class="big primary"' + (total > 0 ? '' : ' disabled') + ' data-act="profile-charge-submit" data-id="' + esc(row.id) + '">Charge ' + money(total) + '</button>' +
      '<button type="button" class="big" data-act="profile-charge-cancel">Cancel</button></div>' +
      banner() + '</section>';
  }

  function field(id, label, value, opts) {
    opts = opts || {};
    var locked = opts.locked ? ' disabled' : '';
    var type = opts.type || 'text';
    var extra = opts.placeholder ? ' placeholder="' + esc(opts.placeholder) + '"' : '';
    if (opts.kind === 'area') {
      return '<label>' + esc(label) + '<textarea id="' + id + '"' + locked + '>' + esc(value || '') + '</textarea></label>';
    }
    if (opts.kind === 'select') {
      var options = (opts.options || []).map(function (row) {
        var selected = row[0] === value ? ' selected' : '';
        return '<option value="' + esc(row[0]) + '"' + selected + '>' + esc(row[1]) + '</option>';
      }).join('');
      return '<label>' + esc(label) + '<select id="' + id + '"' + locked + '>' + options + '</select></label>';
    }
    if (opts.kind === 'check') {
      return '<label class="profile-check"><input id="' + id + '" type="checkbox"' + (value ? ' checked' : '') + locked + '> ' + esc(label) + '</label>';
    }
    return '<label>' + esc(label) + '<input id="' + id + '" type="' + type + '" value="' + esc(value || '') + '"' + extra + locked + ' autocomplete="off"></label>';
  }

  function val(ui, id, fallback) {
    if (ui && ui.profileDraft && Object.prototype.hasOwnProperty.call(ui.profileDraft, id)) return ui.profileDraft[id];
    return fallback;
  }

  function roleBar(ui) {
    var role = ui.profileRole === 'instructor' ? 'instructor' : 'lead';
    return '<div class="chips" role="group" aria-label="Sample role"><button type="button" class="chip' + (role === 'lead' ? ' on' : '') + '" data-act="profile-role" data-role="lead" aria-pressed="' + (role === 'lead' ? 'true' : 'false') + '">Lead / owner</button><button type="button" class="chip' + (role === 'instructor' ? ' on' : '') + '" data-act="profile-role" data-role="instructor" aria-pressed="' + (role === 'instructor' ? 'true' : 'false') + '">Instructor</button></div>';
  }

  function banner() {
    return '<p class="meta">Preview only. Profile edit flags are off. Nothing is written to the studio database.</p>';
  }

  function errorBox(ui) {
    return ui && ui.profileError ? '<div class="toast bad" role="alert">' + esc(ui.profileError) + '</div>' : '';
  }

  function schools() {
    return [
      ['waunakee', 'Waunakee'],
      ['eastmad', 'East Madison'],
      ['verona', 'Verona'],
      ['deforest', 'DeForest'],
      ['goninjaW', 'Go Ninja Waunakee'],
      ['goninjaV', 'Go Ninja Verona'],
    ];
  }

  function brands() {
    return [['LVLUP', 'LVLUP'], ['GO NINJA', 'Go Ninja']];
  }

  function contactFields(prefix, rows) {
    var list = rows || [];
    var html = list.map(function (row, index) {
      return '<div class="card profile-contact"><input type="hidden" id="' + prefix + '-id-' + index + '" value="' + esc(row.id || '') + '">' +
        field(prefix + '-name-' + index, 'Name', row.name) +
        field(prefix + '-rel-' + index, 'Relationship', row.relationship, { placeholder: 'Uncle' }) +
        '<label>Phone<input id="' + prefix + '-phone-' + index + '" value="sample" readonly autocomplete="off"></label>' +
        '<p class="meta">Sample value only. This preview does not keep a real number.</p>' +
        '<button type="button" class="textbtn" data-act="profile-contact-remove" data-prefix="' + prefix + '" data-index="' + index + '">Remove contact</button></div>';
    }).join('');
    return html + '<button type="button" class="big" data-act="profile-contact-add" data-prefix="' + prefix + '">Add emergency contact</button>';
  }

  function readNodes(prefix) {
    var draft = {};
    if (typeof document === 'undefined' || !document.querySelectorAll) return draft;
    document.querySelectorAll('[id^="' + prefix + '"]').forEach(function (el) {
      draft[el.id] = el.type === 'checkbox' ? el.checked : el.value;
    });
    return draft;
  }

  function readContacts(prefix) {
    var rows = [];
    if (typeof document === 'undefined') return rows;
    var index = 0;
    while (document.getElementById(prefix + '-name-' + index)) {
      var name = document.getElementById(prefix + '-name-' + index).value.trim();
      var relationship = document.getElementById(prefix + '-rel-' + index).value.trim();
      var id = document.getElementById(prefix + '-id-' + index).value;
      if (name || relationship || id) rows.push({ id: id, name: name, relationship: relationship, phone: 'sample' });
      index += 1;
    }
    return rows;
  }

  function ageText(dob, today) {
    var age = PE.ageYears(dob, today || '2026-12-01');
    if (age == null || age < 0) return 'Age appears after a real date of birth.';
    if (age === 1) return '1 year old';
    return age + ' years old';
  }

  function editForm(ui, row, locked) {
    var today = '2026-12-01';
    var tags = (row.tags || []).join(', ');
    var contacts = ui.profileContacts || activeContacts(row.householdId);
    var dob = val(ui, 'pf-dob', row.dob);
    var photo = (ui && ui.profilePhoto) || row.photo;
    return '<section id="profile-editor" class="profile-editor" aria-label="Edit profile"><div class="profile-head"><img class="profile-photo" alt="" src="' + esc(photo || PE.samplePhoto(row.firstName)) + '"><div><h1>Edit ' + esc(row.firstName + ' ' + row.lastName) + '</h1><p class="lede">' + esc(row.kind === 'adult' ? 'Adult' : 'Child') + ' · ' + esc(ageText(dob, today)) + '</p></div></div>' +
      roleBar(ui) + errorBox(ui) +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="profile-save">Save</button><button type="button" class="big" data-act="profile-cancel">Cancel</button></div>' +
      '<div class="profile-form">' +
      field('pf-first', 'First name', val(ui, 'pf-first', row.firstName), { locked: locked }) +
      field('pf-last', 'Last name', val(ui, 'pf-last', row.lastName), { locked: locked }) +
      field('pf-preferred', 'Preferred name', val(ui, 'pf-preferred', row.preferredName), { locked: locked }) +
      field('pf-dob', 'Date of birth', dob, { type: 'date', locked: locked }) +
      '<p id="pf-age" class="meta">' + esc(ageText(dob, today)) + '</p>' +
      field('pf-gender', 'Gender', val(ui, 'pf-gender', row.gender), { kind: 'select', locked: locked, options: [['', 'Optional'], ['female', 'Female'], ['male', 'Male'], ['nonbinary', 'Nonbinary'], ['unspecified', 'Unspecified']] }) +
      (locked ? '' : '<button type="button" class="big" data-act="profile-photo">Use sample photo</button>') +
      field('pf-email', 'Email', val(ui, 'pf-email', row.email), { type: 'email', placeholder: 'name@example.com' }) +
      field('pf-line', 'Address', val(ui, 'pf-line', row.addressLine1)) +
      field('pf-city', 'City', val(ui, 'pf-city', row.addressCity)) +
      field('pf-region', 'State', val(ui, 'pf-region', row.addressRegion)) +
      field('pf-postal', 'Postal code', val(ui, 'pf-postal', row.addressPostal), { placeholder: '53597' }) +
      field('pf-school', 'School', val(ui, 'pf-school', row.locationId), { kind: 'select', locked: locked, options: schools() }) +
      field('pf-brand', 'Brand', val(ui, 'pf-brand', row.brand), { kind: 'select', locked: locked, options: brands() }) +
      field('pf-program', 'Program', val(ui, 'pf-program', row.program), { locked: locked }) +
      field('pf-rank', 'Rank', val(ui, 'pf-rank', row.rank), { locked: locked }) +
      field('pf-belt', 'Belt size', val(ui, 'pf-belt', row.beltSize), { locked: locked, placeholder: 'YM' }) +
      field('pf-uniform', 'Uniform size', val(ui, 'pf-uniform', row.uniformSize), { locked: locked, placeholder: 'YM' }) +
      field('pf-start', 'Start date', val(ui, 'pf-start', row.startDate), { type: 'date', locked: locked }) +
      field('pf-tags', 'Tags', val(ui, 'pf-tags', tags), { locked: locked, placeholder: 'Active, Trial' }) +
      '<h2>Medical and allergy notes</h2>' +
      field('pf-medical', 'Medical notes', val(ui, 'pf-medical', row.medicalNotes), { kind: 'area' }) +
      '<h2>Emergency contacts</h2><p class="meta">Name and relationship. Phone stays a sample value.</p>' +
      contactFields('pf-ec', contacts) +
      '<h2>Communication</h2>' +
      field('pf-email-opt', 'Email opt-in', val(ui, 'pf-email-opt', row.emailOptIn), { kind: 'check' }) +
      field('pf-sms-opt', 'SMS opt-in', val(ui, 'pf-sms-opt', row.smsOptIn), { kind: 'check' }) +
      '<h2>Staff notes</h2><p class="internal-flag">Internal. Never shown to members or parents.</p>' +
      field('pf-notes', 'Staff notes', val(ui, 'pf-notes', row.staffNotes), { kind: 'area', locked: false }) +
      '</div>' +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="profile-save">Save</button><button type="button" class="big" data-act="profile-cancel">Cancel</button></div>' +
      banner() + '</section>';
  }

  function activeContacts(householdId) {
    return book.contacts.filter(function (row) { return row.householdId === householdId && !row.archivedAt; });
  }

  function historyHtml(rows) {
    if (!rows.length) return '<p class="quiet">No edits yet.</p>';
    return rows.map(function (row) {
      var who = row.changedByParent ? 'changed by parent' : row.actorName;
      var label = (PE.LABELS && PE.LABELS[row.field]) || row.field;
      return '<article class="card"><strong>' + esc(who) + '</strong><div class="meta">' + esc(label) + ' · ' + esc(row.from) + ' → ' + esc(row.to) + '</div><div class="meta">' + esc(row.at) + '</div></article>';
    }).join('');
  }

  function viewHtml(ui, row) {
    var history = run('history', { ui: ui }, { memberId: row.id });
    var contacts = row.householdId ? activeContacts(row.householdId) : [];
    var refundDesk = typeof window !== 'undefined' ? window.CrmRefundDesk : null;
    var refundDialog = refundDesk ? refundDesk.dialog({ esc: esc, money: money }) : '';
    return refundDialog + '<section id="profile-editor" class="profile-editor" aria-label="Member profile"><div class="profile-head"><img class="profile-photo" alt="" src="' + esc(row.photo || PE.samplePhoto(row.firstName)) + '"><div><h1>' + esc(row.firstName + ' ' + row.lastName) + '</h1><p class="lede">' + esc((row.program || 'Member') + ' · ' + row.rank) + '</p></div></div>' +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="profile-edit" data-id="' + esc(row.id) + '">' + pencil() + ' Edit</button><button type="button" class="big" data-act="profile-charge" data-id="' + esc(row.id) + '">' + cashIcon() + ' Create charge</button><button type="button" class="big" data-act="profile-household" data-id="' + esc(row.id) + '">Household</button><button type="button" class="big" data-act="profile-history" data-id="' + esc(row.id) + '">History</button><button type="button" class="big" data-act="compose-member" data-id="' + esc(row.id) + '" data-channel="text">Text</button><button type="button" class="big" data-act="compose-member" data-id="' + esc(row.id) + '" data-channel="email">Email</button></div>' +
      '<div class="card"><div class="meta">Age</div><strong>' + esc(ageText(row.dob, '2026-12-01')) + '</strong><p>' + esc(row.email || 'No email yet') + '</p><p>' + esc(row.addressLine1 + ', ' + row.addressCity) + '</p><p class="meta">' + esc(row.brand === 'GO NINJA' ? 'Go Ninja' : 'LVLUP') + ' · ' + esc(row.locationId) + '</p></div>' +
      '<h2>Emergency contacts</h2>' + (contacts.length ? contacts.map(function (item) {
        return '<div class="card"><strong>' + esc(item.name) + '</strong><div class="meta">' + esc(item.relationship) + ' · Phone sample</div></div>';
      }).join('') : '<p class="quiet">None yet.</p>') +
      '<h2>Medical notes</h2><div class="card">' + esc(row.medicalNotes || 'None') + '</div>' +
      '<h2>Staff notes</h2><p class="internal-flag">Internal. Never shown to members or parents.</p><div class="card">' + esc(row.staffNotes || 'None') + '</div>' +
      (refundDesk ? refundDesk.profilePayments(row, { esc: esc, money: money }) : '') +
      '<h2>History</h2>' + historyHtml((history.history || []).slice(0, 3)) +
      familySection(ui, row) +
      '<button type="button" class="textbtn" data-act="profile-back">Back to members</button>' + banner() + '</section>';
  }

  function familySection(ui, row) {
    var home = householdOf(row);
    var people = home ? book.members.filter(function (item) { return item.householdId === home.id && !item.unlinkedAt; }) : [];
    var guardian = null;
    people.forEach(function (item) { if (item.isBilling || item.guardian) guardian = guardian || item; });
    var others = people.filter(function (item) { return item.id !== row.id; });
    var lead = ui.profileRole !== 'instructor';
    var heading = home
      ? '<div class="card"><strong>' + esc(home.name) + '</strong><p class="meta">' + people.length + (people.length === 1 ? ' member' : ' members') + (guardian ? ' · ' + esc(guardian.firstName + ' ' + guardian.lastName) : '') + '</p></div>'
      : '<p class="quiet">Not in a family yet.</p>';
    var links = others.length ? '<div class="stack">' + others.map(function (item) {
      return '<button type="button" class="rowbtn" data-act="profile-open" data-id="' + esc(item.id) + '"><span><strong>' + esc(item.firstName + ' ' + item.lastName) + '</strong><span class="meta">' + esc((item.program || 'Member') + (item.rank ? ' · ' + item.rank : '')) + '</span></span></button>';
    }).join('') + '</div>' : (home ? '<p class="meta">No other members in this family.</p>' : '');
    if (!lead) {
      return '<section class="family-section" aria-label="Family"><h2>Family</h2>' + heading + links +
        '<p class="meta">Only a lead or owner can link this profile to a family.</p></section>';
    }
    var confirm = '';
    if (ui.profileConfirm === 'unlink:' + row.id && home) {
      confirm = '<div class="card" role="alert"><strong>Remove ' + esc(row.firstName + ' ' + row.lastName) + ' from ' + esc(home.name) + '?</strong><p>The member stays on file. This only unlinks them.</p>' +
        '<button type="button" class="big primary" data-act="profile-unlink-confirm" data-id="' + esc(row.id) + '">Confirm remove</button>' +
        '<button type="button" class="big" data-act="profile-confirm-cancel">Cancel</button></div>';
    }
    var picker = '';
    if (ui.familyPicker === row.id) {
      var q = String(ui.familyQuery || '').trim().toLowerCase();
      var matches = q ? book.households.filter(function (item) {
        if (item.archivedAt || (home && item.id === home.id)) return false;
        if (item.name.toLowerCase().indexOf(q) >= 0) return true;
        return book.members.some(function (person) {
          return person.householdId === item.id && !person.unlinkedAt && (person.firstName + ' ' + person.lastName).toLowerCase().indexOf(q) >= 0;
        });
      }).slice(0, 8) : [];
      var choices = !q
        ? '<p class="meta">Type a family or member name.</p>'
        : (matches.length ? matches.map(function (item) {
          var count = book.members.filter(function (person) { return person.householdId === item.id && !person.unlinkedAt; }).length;
          return '<button type="button" class="rowbtn" data-act="profile-family-link" data-household="' + esc(item.id) + '"><span><strong>' + esc(item.name) + '</strong><span class="meta">' + count + (count === 1 ? ' member' : ' members') + '</span></span></button>';
        }).join('') : '<p class="quiet">No family matches.</p>');
      picker = '<div class="family-pick"><label>Search families<input id="profile-family-q" placeholder="Family or member name" value="' + esc(ui.familyQuery || '') + '"></label><div class="stack">' + choices + '</div></div>';
    }
    var remove = home
      ? '<button type="button" class="textbtn" data-act="profile-family-remove" data-id="' + esc(row.id) + '">Remove from family</button>'
      : '';
    return '<section class="family-section" aria-label="Family"><h2>Family</h2>' + heading + links + confirm +
      '<div class="family-actions">' +
      '<button type="button" class="big" data-act="profile-family-picker" data-id="' + esc(row.id) + '">' + (ui.familyPicker === row.id ? 'Hide family search' : 'Link to a family') + '</button>' +
      picker +
      '<button type="button" class="big" data-act="profile-family-create" data-id="' + esc(row.id) + '">Create a new family</button>' +
      remove + '</div></section>';
  }

  function quoteHtml(quote) {
    if (!quote) return '';
    var lines = (quote.children || []).map(function (child) {
      var name = child.name || child.childKey;
      return '<div class="hh-line"><span>' + esc(name + (child.siblingLabel ? ' · ' + child.siblingLabel : '')) + '</span><strong>' + esc(money(child.dueCents)) + '</strong></div>';
    }).join('');
    var kids = (quote.children || []).length;
    var saveLine = quote.discountCents > 0
      ? '<p class="hh-save">💰 This household saves ' + esc(money(quote.discountCents)) + (kids ? ' across ' + kids + (kids === 1 ? ' kid' : ' kids') : '') + '.</p>'
      : '';
    return '<div class="card"><h3>Household discount</h3>' + saveLine + (lines || '<p class="quiet">No Go Ninja sibling discount on this household yet.</p>') +
      '<div class="hh-line"><span>Sample due</span><strong>' + esc(money(quote.dueCents || 0)) + '</strong></div>' +
      '<p class="meta">Savings ' + esc(money(quote.discountCents || 0)) + '. ' + esc(quote.note || '') + '</p></div>';
  }

  function householdHtml(ui, row) {
    var home = householdOf(row);
    if (!home) {
      return '<section id="profile-editor" class="profile-editor"><h1>Household</h1><p class="lede">' + esc(row.firstName) + ' is not in a household.</p>' +
        roleBar(ui) + linkBox(ui, row) + '<button type="button" class="textbtn" data-act="profile-back">Back</button></section>';
    }
    var lead = ui.profileRole !== 'instructor';
    var people = book.members.filter(function (item) { return item.householdId === home.id && !item.unlinkedAt; });
    var cards = people.map(function (item) {
      var flags = item.kind === 'adult'
        ? '<div class="chips"><button type="button" class="chip' + (item.guardian ? ' on' : '') + '" data-act="profile-flag" data-id="' + esc(item.id) + '" data-flag="guardian" aria-pressed="' + (item.guardian ? 'true' : 'false') + '">Guardian</button>' +
          '<button type="button" class="chip' + (item.canPickup ? ' on' : '') + '" data-act="profile-flag" data-id="' + esc(item.id) + '" data-flag="canPickup" aria-pressed="' + (item.canPickup ? 'true' : 'false') + '">Can pick up</button>' +
          '<button type="button" class="chip' + (item.getsEmail ? ' on' : '') + '" data-act="profile-flag" data-id="' + esc(item.id) + '" data-flag="getsEmail" aria-pressed="' + (item.getsEmail ? 'true' : 'false') + '">Gets email</button></div>'
        : '<p class="meta">Child · guardian ' + esc(guardianName(item.guardianId)) + '</p>';
      var billing = item.isBilling ? '<span class="badge">Billing contact</span>' : '';
      var billingBtn = lead && item.kind === 'adult' && !item.isBilling
        ? '<button type="button" class="big" data-act="profile-billing" data-id="' + esc(item.id) + '">Make billing contact</button>'
        : '';
      var remove = lead
        ? '<button type="button" class="textbtn" data-act="profile-unlink" data-id="' + esc(item.id) + '">Remove from household</button>'
        : '';
      return '<article class="card"><strong>' + esc(item.firstName + ' ' + item.lastName) + '</strong> ' + billing +
        '<div class="meta">' + esc(item.kind) + ' · ' + esc(item.program || 'Member') + ' · ' + esc(item.rank || '') + '</div>' +
        flags + billingBtn + remove + '</article>';
    }).join('');
    var confirm = '';
    if (ui.profileConfirm && ui.profileConfirm.indexOf('unlink:') === 0) {
      var who = member(ui.profileConfirm.slice(7));
      confirm = '<div class="card" role="alert"><strong>Remove ' + esc(who ? who.firstName + ' ' + who.lastName : 'this member') + ' from ' + esc(home.name) + '?</strong><p>The member stays on file. This only unlinks them.</p><button type="button" class="big primary" data-act="profile-unlink-confirm" data-id="' + esc(who ? who.id : '') + '">Confirm remove</button><button type="button" class="big" data-act="profile-confirm-cancel">Cancel</button></div>';
    }
    if (ui.profileConfirm && ui.profileConfirm.indexOf('merge:') === 0) {
      var source = book.households.filter(function (item) { return item.id === ui.profileConfirm.slice(6); })[0];
      confirm = '<div class="card" role="alert"><strong>Merge ' + esc(source ? source.name : 'that household') + ' into ' + esc(home.name) + '?</strong><p>Members move. The old household is archived. Nothing is deleted.</p><button type="button" class="big primary" data-act="profile-merge-confirm" data-source="' + esc(source ? source.id : '') + '" data-target="' + esc(home.id) + '">Confirm merge</button><button type="button" class="big" data-act="profile-confirm-cancel">Cancel</button></div>';
    }
    var adults = people.filter(function (item) { return item.kind === 'adult'; });
    var billingControl = lead && adults.length
      ? '<h2>Billing contact</h2><label>Adult<select id="ha-billing">' + adults.map(function (item) {
        return '<option value="' + esc(item.id) + '"' + (item.isBilling ? ' selected' : '') + '>' + esc(item.firstName + ' ' + item.lastName) + '</option>';
      }).join('') + '</select></label><button type="button" class="big" data-act="profile-billing">Make billing contact</button>'
      : '';
    var gate = lead ? '' : '<p class="meta">Only a lead or owner can change the billing contact, merge households, or move someone.</p>';
    return '<section id="profile-editor" class="profile-editor" aria-label="Household"><h1>' + esc(home.name) + '</h1><p class="lede">' + esc(home.address.line1 + ', ' + home.address.city) + '</p>' +
      roleBar(ui) + errorBox(ui) + confirm + gate + billingControl + cards + quoteHtml(run('quote', { ui: ui }, { householdId: home.id }).quote) +
      addMemberBox(ui, home) + (lead ? linkBox(ui, row) + moveBox(ui, home) + mergeBox(ui, home) : '') +
      '<button type="button" class="textbtn" data-act="profile-open" data-id="' + esc(row.id) + '">Back to profile</button>' + banner() + '</section>';
  }

  function guardianName(id) {
    var row = member(id);
    return row ? row.firstName + ' ' + row.lastName : 'the household guardian';
  }

  function addMemberBox(ui, home) {
    var filled = run('view', { ui: ui }, { memberId: home.billingId || ui.profileId });
    var pre = filled.household && filled.household.prefilled ? filled.household.prefilled : { address: home.address, guardianName: '' };
    var open = ui.profileAddOpen ? '<div class="profile-form">' +
      '<p class="meta">Address prefilled from the household: ' + esc(pre.address.line1 + ', ' + pre.address.city) + '. Guardian: ' + esc(pre.guardianName || 'the billing adult') + '.</p>' +
      field('ha-kind', 'Child or adult', val(ui, 'ha-kind', 'child'), { kind: 'select', options: [['child', 'Child'], ['adult', 'Adult']] }) +
      field('ha-first', 'First name', val(ui, 'ha-first', '')) +
      field('ha-last', 'Last name', val(ui, 'ha-last', '')) +
      field('ha-dob', 'Date of birth', val(ui, 'ha-dob', ''), { type: 'date' }) +
      field('ha-school', 'School', val(ui, 'ha-school', 'goninjaW'), { kind: 'select', options: schools() }) +
      field('ha-brand', 'Brand', val(ui, 'ha-brand', 'GO NINJA'), { kind: 'select', options: brands() }) +
      '<button type="button" class="big primary" data-act="profile-add-member" data-household="' + esc(home.id) + '">Save family member</button></div>' : '';
    return '<h2>Add a family member</h2><button type="button" class="big" data-act="profile-add-open">' + (ui.profileAddOpen ? 'Hide the form' : 'Add a child or adult') + '</button>' + open;
  }

  function otherPeople(homeId) {
    return book.members.filter(function (row) { return row.householdId !== homeId; });
  }

  function otherHomes(homeId) {
    return book.households.filter(function (row) { return row.id !== homeId && !row.archivedAt; });
  }

  function linkBox(ui, row) {
    var options = otherPeople(row.householdId).map(function (item) {
      var place = item.householdId ? 'in another household' : 'not in a household';
      return '<option value="' + esc(item.id) + '">' + esc(item.firstName + ' ' + item.lastName + ' · ' + place) + '</option>';
    }).join('');
    if (!options) return '';
    return '<h2>Link an existing member</h2><label>Member<select id="ha-link">' + options + '</select></label><button type="button" class="big" data-act="profile-link" data-household="' + esc(row.householdId || '') + '">Link or move here</button>';
  }

  function moveBox(ui, home) {
    var people = book.members.filter(function (item) { return item.householdId && !item.unlinkedAt && item.householdId !== home.id; });
    if (!people.length) return '';
    var options = people.map(function (item) {
      return '<option value="' + esc(item.id) + '">' + esc(item.firstName + ' ' + item.lastName) + '</option>';
    }).join('');
    return '<h2>Move into ' + esc(home.name) + '</h2><label>Member<select id="ha-move">' + options + '</select></label><button type="button" class="big" data-act="profile-move" data-household="' + esc(home.id) + '">Move into this household</button>';
  }

  function mergeBox(ui, home) {
    var homes = otherHomes(home.id);
    if (!homes.length) return '';
    var options = homes.map(function (item) {
      return '<option value="' + esc(item.id) + '">' + esc(item.name) + '</option>';
    }).join('');
    return '<h2>Merge</h2><label>Other household<select id="ha-merge">' + options + '</select></label><button type="button" class="big" data-act="profile-merge" data-target="' + esc(home.id) + '">Merge into this household</button>';
  }

  function kidFields(ui) {
    var count = ui.profileKids || 1;
    var html = '';
    var i;
    for (i = 0; i < count; i += 1) {
      html += '<h2>Child ' + (i + 1) + '</h2>' +
        field('af-k-' + i + '-first', 'First name', val(ui, 'af-k-' + i + '-first', '')) +
        field('af-k-' + i + '-last', 'Last name', val(ui, 'af-k-' + i + '-last', '')) +
        field('af-k-' + i + '-dob', 'Date of birth', val(ui, 'af-k-' + i + '-dob', ''), { type: 'date' }) +
        field('af-k-' + i + '-school', 'School', val(ui, 'af-k-' + i + '-school', 'waunakee'), { kind: 'select', options: schools() }) +
        field('af-k-' + i + '-brand', 'Brand', val(ui, 'af-k-' + i + '-brand', 'LVLUP'), { kind: 'select', options: brands() });
    }
    return html;
  }

  function matchCards(matches) {
    if (!matches || !matches.length) return '';
    return '<div class="card match-card" role="status"><strong>' + esc(PE.MATCH_MESSAGE) + '</strong>' + matches.map(function (row) {
      return '<button type="button" class="big" data-act="profile-open" data-id="' + esc(row.id) + '">Open ' + esc(row.firstName + ' ' + row.lastName) + '</button>';
    }).join('') + '</div>';
  }

  function addHtml(ui) {
    return '<section id="profile-editor" class="profile-editor" aria-label="Add a family"><h1>Add a family</h1><p class="lede">A parent and one or more kids, in one pass.</p>' +
      roleBar(ui) + errorBox(ui) + matchCards(ui.profileMatches) +
      '<div class="profile-form"><h2>Parent</h2>' +
      field('af-first', 'First name', val(ui, 'af-first', '')) +
      field('af-last', 'Last name', val(ui, 'af-last', '')) +
      field('af-email', 'Email', val(ui, 'af-email', ''), { type: 'email', placeholder: 'name@example.com' }) +
      field('af-line', 'Address', val(ui, 'af-line', '100 Sample Lane')) +
      field('af-city', 'City', val(ui, 'af-city', 'Waunakee')) +
      field('af-region', 'State', val(ui, 'af-region', 'WI')) +
      field('af-postal', 'Postal code', val(ui, 'af-postal', '53597')) +
      field('af-school', 'School', val(ui, 'af-school', 'waunakee'), { kind: 'select', options: schools() }) +
      field('af-brand', 'Brand', val(ui, 'af-brand', 'LVLUP'), { kind: 'select', options: brands() }) +
      kidFields(ui) +
      '<button type="button" class="big" data-act="profile-add-kid">Add another child</button>' +
      '<button type="button" class="big primary" data-act="profile-family-save">Save family</button>' +
      '<button type="button" class="big" data-act="profile-back">Cancel</button></div>' + banner() + '</section>';
  }

  function historyPage(ui, row) {
    var history = run('history', { ui: ui }, { memberId: row.id });
    return '<section id="profile-editor" class="profile-editor" aria-label="Profile history"><h1>History</h1><p class="lede">' + esc(row.firstName + ' ' + row.lastName) + '</p>' +
      historyHtml(history.history || []) +
      '<button type="button" class="textbtn" data-act="profile-open" data-id="' + esc(row.id) + '">Back to profile</button>' + banner() + '</section>';
  }

  function screen(ui) {
    ensure();
    var mode = ui.profileScreen || 'view';
    if (mode === 'add') return addHtml(ui);
    var row = member(ui.profileId || 'riley');
    if (!row) return '<section id="profile-editor"><h1>Profile</h1><p class="quiet">That sample member is not on file.</p></section>';
    if (mode === 'edit') return editForm(ui, row, ui.profileRole === 'instructor');
    if (mode === 'household') return householdHtml(ui, row);
    if (mode === 'history') return historyPage(ui, row);
    if (mode === 'charge') return chargeHtml(ui, row);
    return viewHtml(ui, row);
  }

  function billingMember() {
    return member('jordan') || book.members.filter(function (row) { return row.isBilling && row.householdId === 'hh_sample'; })[0];
  }

  // Member belt card for the family profile — shares window.CrmBelts with the
  // member app. "Update My Rank" emits the same rank-open action member.js owns,
  // so the ±2 picker sheet opens. Accessed lazily so load order does not matter.
  function rankCardHtml(person) {
    var B = root.CrmBelts;
    if (!B || !person || person.role === 'parent') return '';
    var state = B.stateFor(person, {});
    if (!state || !state.verified) return '';
    var next = state.hasLadder && state.nextRank
      ? '<div class="meta">Next · ' + esc(state.nextRank.name) + (state.projectedTestDate ? ' · next belt test ' + esc(B.prettyDate(state.projectedTestDate)) : '') + '</div>'
      : (state.hasLadder ? '<div class="meta">Top of the ladder — degree tests are set by the instructor.</div>'
        : '<div class="meta">Go Ninja progresses by skill level, set by the coach.</div>');
    var btn = state.hasLadder
      ? '<button type="button" class="big" data-act="rank-open" data-id="' + esc(person.id) + '">Update My Rank</button>'
      : '';
    return '<div class="card belt-card"><h3>Belt</h3><div class="belt-hero">' + B.beltIcon(state.verified) +
      '<div><strong>' + esc(state.verified.name) + '</strong><small>Current belt on file</small></div></div>' +
      next + btn + '</div>';
  }

  function parentScreen(person, ui) {
    ensure();
    ui = ui || {};
    var row = member(person && person.id) || member('riley');
    var payer = billingMember();
    var contacts = ui.profileContacts || activeContacts('hh_sample');
    var history = run('history', { mode: 'parent', ui: ui }, { memberId: row.id });
    return '<section id="profile-editor" class="profile-editor" aria-label="Family profile"><h1>Family profile</h1><p class="lede">Update contact info, emergency contacts, and medical notes for ' + esc(row.firstName) + '.</p>' +
      errorBox(ui) +
      rankCardHtml(person) +
      '<div class="profile-actions"><button type="button" class="big primary" data-act="profile-parent-save" data-id="' + esc(row.id) + '">Save</button><button type="button" class="big" data-act="tab" data-tab="profile">Cancel</button></div>' +
      '<div class="profile-form">' +
      field('pp-email', 'Email', val(ui, 'pp-email', payer.email), { type: 'email' }) +
      field('pp-line', 'Address', val(ui, 'pp-line', payer.addressLine1)) +
      field('pp-city', 'City', val(ui, 'pp-city', payer.addressCity)) +
      field('pp-region', 'State', val(ui, 'pp-region', payer.addressRegion)) +
      field('pp-postal', 'Postal code', val(ui, 'pp-postal', payer.addressPostal)) +
      field('pp-email-opt', 'Email opt-in', val(ui, 'pp-email-opt', payer.emailOptIn), { kind: 'check' }) +
      field('pp-sms-opt', 'SMS opt-in', val(ui, 'pp-sms-opt', payer.smsOptIn), { kind: 'check' }) +
      '<h2>Emergency contacts</h2>' + contactFields('pp-ec', contacts) +
      '<h2>Medical notes</h2>' + field('pp-medical', 'Medical notes for ' + row.firstName, val(ui, 'pp-medical', row.medicalNotes), { kind: 'area' }) +
      '</div><h2>Recent changes</h2>' + historyHtml((history.history || []).slice(0, 4)) + banner() + '</section>';
  }

  function rosterBar() {
    return '<div class="profile-bar"><button type="button" class="big primary" data-act="profile-add">+ Add family</button><button type="button" class="big" data-act="profile-open" data-id="riley">Sample family</button></div>';
  }

  function drawerActions(who) {
    if (!who || !who.id) return '';
    return '<div class="profile-actions"><button type="button" class="big primary" data-act="profile-edit" data-id="' + esc(who.id) + '">' + pencil() + ' Edit</button><button type="button" class="big" data-act="profile-household" data-id="' + esc(who.id) + '">Household</button><button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="text">Text</button><button type="button" class="big" data-act="compose-member" data-id="' + esc(who.id) + '" data-channel="email">Email</button></div>';
  }

  function remember(ctx, prefix) {
    if (!ctx.ui) return;
    var draft = readNodes(prefix);
    ctx.ui.profileDraft = Object.assign({}, ctx.ui.profileDraft || {}, draft);
  }

  function toast(ctx, tone, text) {
    if (ctx.toast) ctx.toast(tone, text);
    else if (ctx.ui) ctx.ui.profileError = tone === 'bad' ? text : '';
    if (ctx.render) ctx.render();
  }

  function openScreen(ctx, mode, id) {
    if (id) {
      if (!adopt(ctx, id) && !member(id)) {
        toast(ctx, 'bad', 'That sample member is not on file.');
        return;
      }
      ctx.ui.profileId = id;
    }
    ctx.ui.profileScreen = mode;
    ctx.ui.profileError = '';
    ctx.ui.profileConfirm = '';
    ctx.ui.profileDraft = null;
    ctx.ui.profileContacts = null;
    ctx.ui.profilePhoto = '';
    ctx.ui.profileMatches = null;
    ctx.ui.drawer = '';
    if (mode === 'charge') {
      ctx.ui.posLines = [];
      ctx.ui.posAddKind = 'misc';
      ctx.ui.posMethod = POS_METHODS[0].id;
    }
    var hash = mode === 'add' ? '#member-add' : mode === 'household' ? '#member-household' : mode === 'history' ? '#member-history' : mode === 'charge' ? '#member-charge' : mode === 'edit' ? '#member-profile' : '#member-profile';
    try { history.replaceState(null, '', hash); } catch (err) { /* file preview */ }
    if (ctx.render) ctx.render();
  }

  function patchFrom(prefixMap) {
    var patch = {};
    Object.keys(prefixMap).forEach(function (id) {
      var el = document.getElementById(id);
      if (!el || el.disabled) return;
      patch[prefixMap[id]] = el.type === 'checkbox' ? el.checked : el.value;
    });
    if (patch.tags != null) patch.tags = String(patch.tags).split(',');
    return patch;
  }

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // When live and the member is a real (UUID) row, also persist through the real
  // backend (POST /v1/profile/edit): scalar fields, a staff note, and the emergency
  // contacts. Gated by PROFILE_EDIT_ENABLED / MEMBER_SELF_EDIT_ENABLED — while off the
  // backend validates and reports but writes nothing. The client book still updates
  // for immediate display; this adds the real persistence + an honest toast.
  function liveHouseholdPost(ctx, op, body) {
    var memberId = body && body.memberId;
    if (!ctx || !ctx.api || !ctx.live || !UUID_RE.test(String(memberId || ''))) return false;
    ctx.api('/v1/profile/household', { method: 'POST', body: {
      op: op,
      memberId: memberId,
      householdId: body.householdId || '',
      confirm: body.confirm === true,
    } }).then(function (res) {
      if (res.offline) { toast(ctx, 'bad', 'The sandbox API is offline. The family change stayed in this preview.'); return; }
      if (!res.ok) { toast(ctx, 'bad', (res.body && res.body.error && res.body.error.message) || 'The family was not updated.'); return; }
      var saved = res.body || {};
      if (saved.persisted) toast(ctx, 'ok', 'Family updated in the studio database. Nothing was charged.');
      else toast(ctx, 'ok', 'Family change checked. The studio database was not updated.');
    });
    return true;
  }

  function liveProfilePost(ctx, memberId, patch, contacts) {
    if (!ctx || !ctx.api || !ctx.live || !UUID_RE.test(String(memberId || ''))) return false;
    ctx.api('/v1/profile/edit', { method: 'POST', body: { memberId: memberId, patch: patch, contacts: contacts || [], today: todayOf(ctx), at: atNow() } }).then(function (res) {
      if (res.offline) { toast(ctx, 'bad', 'The sandbox API is offline. The studio database was not updated.'); return; }
      if (!res.ok) { toast(ctx, 'bad', (res.body && res.body.error && res.body.error.message) || 'The studio database was not updated.'); return; }
      var b = res.body || {};
      if (b.persisted) toast(ctx, 'ok', 'Saved to the studio database. Nothing was charged.');
      else toast(ctx, 'ok', 'Profile edits are gated off (' + (b.writeFlag || 'PROFILE_EDIT_ENABLED') + '=0). Validated but not saved.');
    });
    return true;
  }

  function saveProfile(ctx) {
    var row = member(ctx.ui.profileId);
    if (!row || typeof document === 'undefined') return;
    var patch = patchFrom({
      'pf-first': 'firstName', 'pf-last': 'lastName', 'pf-preferred': 'preferredName', 'pf-dob': 'dob',
      'pf-gender': 'gender', 'pf-email': 'email', 'pf-line': 'addressLine1', 'pf-city': 'addressCity',
      'pf-region': 'addressRegion', 'pf-postal': 'addressPostal', 'pf-school': 'locationId', 'pf-brand': 'brand',
      'pf-program': 'program', 'pf-rank': 'rank', 'pf-belt': 'beltSize', 'pf-uniform': 'uniformSize',
      'pf-start': 'startDate', 'pf-tags': 'tags', 'pf-medical': 'medicalNotes', 'pf-notes': 'staffNotes',
      'pf-email-opt': 'emailOptIn', 'pf-sms-opt': 'smsOptIn',
    });
    if (ctx.ui.profilePhoto) patch.photo = ctx.ui.profilePhoto;
    var result = run('edit', ctx, { memberId: row.id, patch: patch, contacts: readContacts('pf-ec') });
    if (!result.ok) {
      ctx.ui.profileError = result.message;
      toast(ctx, 'bad', result.message);
      return;
    }
    book = result.book;
    persist();
    ctx.ui.profileDraft = null;
    ctx.ui.profileContacts = null;
    ctx.ui.profilePhoto = '';
    ctx.ui.profileScreen = 'view';
    // Live + real member: persist through the backend and let it toast the result.
    if (!liveProfilePost(ctx, row.id, patch, readContacts('pf-ec'))) {
      toast(ctx, 'ok', 'Saved in this preview. Nothing was written to the studio database.');
    }
  }

  function saveParent(ctx, id) {
    var row = member(id);
    var payer = billingMember();
    if (!row || !payer || typeof document === 'undefined') return;
    var contact = patchFrom({
      'pp-email': 'email', 'pp-line': 'addressLine1', 'pp-city': 'addressCity', 'pp-region': 'addressRegion',
      'pp-postal': 'addressPostal', 'pp-email-opt': 'emailOptIn', 'pp-sms-opt': 'smsOptIn',
    });
    var medical = (document.getElementById('pp-medical') || {}).value || '';
    var parentCtx = Object.assign({}, ctx, { mode: 'parent' });
    var first = run('edit', parentCtx, { memberId: payer.id, patch: contact });
    if (!first.ok && first.code !== 'empty') {
      ctx.ui.profileError = first.message;
      toast(ctx, 'bad', first.message);
      return;
    }
    if (first.ok) book = first.book;
    var second = run('edit', parentCtx, { memberId: row.id, patch: { medicalNotes: medical }, contacts: readContacts('pp-ec') });
    if (!second.ok) {
      ctx.ui.profileError = second.message;
      toast(ctx, 'bad', second.message);
      return;
    }
    book = second.book;
    persist();
    ctx.ui.profileDraft = null;
    ctx.ui.profileContacts = null;
    // Live + real member: persist the member's own medical note + contacts through the
    // backend (member self-edit path). Falls back to the preview toast otherwise.
    if (!liveProfilePost(ctx, row.id, { medicalNotes: medical }, readContacts('pp-ec'))) {
      toast(ctx, 'ok', 'Saved. Staff will see a changed by parent entry in History.');
    }
  }

  function parseCents(raw) {
    var n = Number(String(raw == null ? '' : raw).replace(/[^0-9.]/g, ''));
    if (!isFinite(n) || n <= 0) return 0;
    return Math.round(n * 100);
  }

  function addChargeLine(ctx) {
    if (typeof document === 'undefined') return;
    var row = member(ctx.ui.profileId);
    var kind = ctx.ui.posAddKind || 'misc';
    var line = null;
    if (kind === 'misc') {
      var cat = (document.getElementById('pos-misc-cat') || {}).value || '';
      var desc = (document.getElementById('pos-misc-desc') || {}).value || '';
      var cents = parseCents((document.getElementById('pos-misc-amt') || {}).value);
      if (!cents) { toast(ctx, 'bad', 'Enter an amount over $0.'); return; }
      line = { kind: 'misc', category: cat, description: desc || catLabel(cat), amountCents: cents, qty: 1 };
    } else if (kind === 'event') {
      var evId = (document.getElementById('pos-event-id') || {}).value || '';
      var ev = POS_EVENTS.filter(function (e) { return e.id === evId; })[0];
      if (!ev) { toast(ctx, 'bad', 'Pick an event.'); return; }
      line = { kind: 'event', category: ev.cat, description: ev.name, amountCents: ev.cents, qty: 1, refId: ev.id };
    } else {
      var itId = (document.getElementById('pos-item-id') || {}).value || '';
      var it = POS_ITEMS.filter(function (i) { return i.id === itId; })[0];
      if (!it) { toast(ctx, 'bad', 'Pick an item.'); return; }
      var qty = Math.max(1, Math.min(999, Math.round(Number((document.getElementById('pos-item-qty') || {}).value) || 1)));
      line = { kind: 'item', category: isNinja(row) ? 'gn_retail' : 'retail', description: it.name, amountCents: it.cents, qty: qty, refId: it.id };
    }
    if (!ctx.ui.posLines) ctx.ui.posLines = [];
    ctx.ui.posLines.push(line);
    ctx.ui.profileError = '';
    if (ctx.render) ctx.render();
  }

  function submitCharge(ctx) {
    var row = member(ctx.ui.profileId);
    var lines = posLines(ctx.ui);
    if (!row || !lines.length) { toast(ctx, 'bad', 'Add at least one line.'); return; }
    if (typeof document !== 'undefined') {
      var sel = document.getElementById('pos-method');
      if (sel) ctx.ui.posMethod = sel.value;
    }
    var method = ctx.ui.posMethod || POS_METHODS[0].id;
    var total = posTotal(ctx.ui);
    // Live + real (UUID) member: submit the cart. The server charges only when
    // POS_CHARGES_ENABLED and BILLING_CHARGES_ENABLED are both on.
    if (ctx.api && ctx.live && UUID_RE.test(String(row.id || ''))) {
      ctx.api('/v1/pos/charge', { method: 'POST', body: {
        memberId: row.id, locationId: row.locationId, paymentMethodId: method,
        lineItems: lines.map(function (l) { return { kind: l.kind, category: l.category, description: l.description, amountCents: l.amountCents, qty: l.qty || 1, refId: l.refId }; }),
      } }).then(function (res) {
        if (res.offline) { toast(ctx, 'bad', 'The sandbox API is offline. Nothing was charged.'); return; }
        if (!res.ok) { toast(ctx, 'bad', (res.body && res.body.error && res.body.error.message) || 'The charge was not accepted.'); return; }
        if (res.body && res.body.charged) toast(ctx, 'ok', 'Charge of ' + money(total) + ' submitted.');
        else toast(ctx, 'ok', 'Charge of ' + money(total) + ' validated. POS charging is gated off — nothing was charged.');
        openScreen(ctx, 'view', row.id);
      });
      return;
    }
    toast(ctx, 'ok', 'Preview: ' + money(total) + ' to ' + (POS_METHODS.filter(function (m) { return m.id === method; })[0] || {}).label + '. Nothing was charged.');
    openScreen(ctx, 'view', row.id);
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('profile-') !== 0) return false;
    if (!ctx.ui) ctx.ui = {};
    ensure();
    if (act === 'profile-add') { openScreen(ctx, 'add'); return true; }
    if (act === 'profile-open') { openScreen(ctx, 'view', el.getAttribute('data-id') || 'riley'); return true; }
    if (act === 'profile-edit') { openScreen(ctx, 'edit', el.getAttribute('data-id') || ctx.ui.profileId); return true; }
    if (act === 'profile-household') { openScreen(ctx, 'household', el.getAttribute('data-id') || ctx.ui.profileId); return true; }
    if (act === 'profile-history') { openScreen(ctx, 'history', el.getAttribute('data-id') || ctx.ui.profileId); return true; }
    if (act === 'profile-charge') { openScreen(ctx, 'charge', el.getAttribute('data-id') || ctx.ui.profileId); return true; }
    if (act === 'profile-charge-cancel') { openScreen(ctx, 'view', ctx.ui.profileId); return true; }
    if (act === 'profile-charge-kind') {
      ctx.ui.posAddKind = el.getAttribute('data-kind') || 'misc';
      ctx.ui.profileError = '';
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-charge-remove') {
      var idx = Number(el.getAttribute('data-index'));
      if (Array.isArray(ctx.ui.posLines) && idx >= 0) ctx.ui.posLines.splice(idx, 1);
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-charge-add') { addChargeLine(ctx); return true; }
    if (act === 'profile-charge-submit') { submitCharge(ctx); return true; }
    if (act === 'profile-back' || act === 'profile-cancel') {
      ctx.ui.profileScreen = act === 'profile-cancel' ? 'view' : '';
      ctx.ui.profileDraft = null;
      ctx.ui.profileContacts = null;
      ctx.ui.profilePhoto = '';
      ctx.ui.profileError = '';
      ctx.ui.profileMatches = null;
      try { history.replaceState(null, '', '#members'); } catch (err) { /* file preview */ }
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-role') {
      remember(ctx, 'pf-');
      remember(ctx, 'af-');
      remember(ctx, 'ha-');
      ctx.ui.profileRole = el.getAttribute('data-role') === 'instructor' ? 'instructor' : 'lead';
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-photo') {
      remember(ctx, 'pf-');
      var current = member(ctx.ui.profileId);
      ctx.ui.profilePhoto = PE.samplePhoto(current ? current.firstName : 'S');
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-save') { saveProfile(ctx); return true; }
    if (act === 'profile-parent-save') { saveParent(ctx, el.getAttribute('data-id')); return true; }
    if (act === 'profile-contact-add' || act === 'profile-contact-remove') {
      var prefix = el.getAttribute('data-prefix') || 'pf-ec';
      remember(ctx, prefix.indexOf('pp-') === 0 ? 'pp-' : 'pf-');
      var list = readContacts(prefix);
      if (act === 'profile-contact-remove') list.splice(Number(el.getAttribute('data-index')), 1);
      else list.push({ id: '', name: '', relationship: '', phone: 'sample' });
      ctx.ui.profileContacts = list;
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-add-open') {
      remember(ctx, 'ha-');
      ctx.ui.profileAddOpen = !ctx.ui.profileAddOpen;
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-add-kid') {
      remember(ctx, 'af-');
      ctx.ui.profileKids = (ctx.ui.profileKids || 1) + 1;
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-add-member') {
      var result = run('add-member', ctx, {
        householdId: el.getAttribute('data-household'),
        person: {
          kind: (document.getElementById('ha-kind') || {}).value,
          firstName: (document.getElementById('ha-first') || {}).value,
          lastName: (document.getElementById('ha-last') || {}).value,
          dob: (document.getElementById('ha-dob') || {}).value,
          locationId: (document.getElementById('ha-school') || {}).value,
          brand: (document.getElementById('ha-brand') || {}).value,
        },
      });
      if (!result.ok) { toast(ctx, 'bad', result.message); return true; }
      book = result.book;
      persist();
      ctx.ui.profileAddOpen = false;
      ctx.ui.profileDraft = null;
      toast(ctx, 'ok', 'Family member added in this preview. The household discount was recalculated. Nothing was charged.');
      return true;
    }
    if (act === 'profile-link') {
      var chosen = (document.getElementById('ha-link') || {}).value;
      var target = member(chosen);
      var op = target && target.householdId && !target.unlinkedAt ? 'move' : 'link';
      var here = member(ctx.ui.profileId);
      var linked = run(op, ctx, { memberId: chosen, householdId: el.getAttribute('data-household') || (here && here.householdId) });
      if (!linked.ok) { toast(ctx, 'bad', linked.message); return true; }
      book = linked.book;
      persist();
      toast(ctx, 'ok', op === 'move' ? 'Moved in this preview. Nothing was deleted.' : 'Linked in this preview. Nothing was deleted.');
      return true;
    }
    if (act === 'profile-move') {
      var moved = run('move', ctx, { memberId: (document.getElementById('ha-move') || {}).value, householdId: el.getAttribute('data-household') });
      if (!moved.ok) { toast(ctx, 'bad', moved.message); return true; }
      book = moved.book;
      persist();
      toast(ctx, 'ok', 'Moved in this preview. The household discount was recalculated.');
      return true;
    }
    if (act === 'profile-unlink') {
      ctx.ui.profileConfirm = 'unlink:' + el.getAttribute('data-id');
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-unlink-confirm') {
      var removedId = el.getAttribute('data-id');
      var removed = run('unlink', ctx, { memberId: removedId, confirm: true });
      if (!removed.ok) { toast(ctx, 'bad', removed.message); return true; }
      book = removed.book;
      persist();
      ctx.ui.profileConfirm = '';
      if (!liveHouseholdPost(ctx, 'unlink', { memberId: removedId, confirm: true })) {
        toast(ctx, 'ok', 'Removed from the family. The member stays on file.');
      }
      return true;
    }
    if (act === 'profile-family-picker') {
      var pickId = el.getAttribute('data-id') || ctx.ui.profileId;
      ctx.ui.familyPicker = ctx.ui.familyPicker === pickId ? '' : pickId;
      ctx.ui.familyQuery = '';
      ctx.ui.profileConfirm = '';
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-family-remove') {
      var dropId = el.getAttribute('data-id') || ctx.ui.profileId;
      var drop = member(dropId);
      if (!drop || !drop.householdId || drop.unlinkedAt) { toast(ctx, 'bad', 'They are not in a family.'); return true; }
      ctx.ui.profileConfirm = 'unlink:' + dropId;
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-family-link') {
      var here = member(ctx.ui.profileId);
      var householdId = el.getAttribute('data-household') || '';
      if (!here || !householdId) { toast(ctx, 'bad', 'Choose a family first.'); return true; }
      var linkOp = here.householdId && !here.unlinkedAt ? 'move' : 'link';
      var linkedFamily = run(linkOp, ctx, { memberId: here.id, householdId: householdId });
      if (!linkedFamily.ok) { toast(ctx, 'bad', linkedFamily.message); return true; }
      book = linkedFamily.book;
      persist();
      ctx.ui.familyPicker = '';
      ctx.ui.familyQuery = '';
      if (!liveHouseholdPost(ctx, linkOp, { memberId: here.id, householdId: householdId })) {
        toast(ctx, 'ok', 'Linked in this preview. Nothing was written to the studio database.');
      }
      return true;
    }
    if (act === 'profile-family-create') {
      var subject = member(ctx.ui.profileId);
      if (!subject) { toast(ctx, 'bad', 'That member is not on file.'); return true; }
      ensure();
      book.next = (book.next || 100) + 1;
      var newId = 'hh_staff_' + book.next;
      var newName = (subject.firstName || 'New') + ' ' + (subject.lastName || 'Family') + ' family';
      book.households.push({
        id: newId,
        name: newName,
        address: {
          line1: subject.addressLine1 || '',
          city: subject.addressCity || '',
          region: subject.addressRegion || '',
          postal: subject.addressPostal || '',
        },
        billingId: '',
        archivedAt: '',
        mergedInto: '',
      });
      var createOp = subject.householdId && !subject.unlinkedAt ? 'move' : 'link';
      var started = run(createOp, ctx, { memberId: subject.id, householdId: newId });
      if (!started.ok) {
        book.households = book.households.filter(function (item) { return item.id !== newId; });
        toast(ctx, 'bad', started.message);
        return true;
      }
      book = started.book;
      persist();
      ctx.ui.familyPicker = '';
      ctx.ui.profileConfirm = '';
      if (!liveHouseholdPost(ctx, createOp, { memberId: subject.id, householdId: newId })) {
        toast(ctx, 'ok', 'New family saved in this preview. Nothing was written to the studio database.');
      }
      return true;
    }
    if (act === 'profile-billing') {
      var billed = run('billing', ctx, { memberId: el.getAttribute('data-id') || (document.getElementById('ha-billing') || {}).value });
      if (!billed.ok) { toast(ctx, 'bad', billed.message); return true; }
      book = billed.book;
      persist();
      toast(ctx, 'ok', 'Billing contact updated in this preview.');
      return true;
    }
    if (act === 'profile-flag') {
      var person = member(el.getAttribute('data-id'));
      var flag = el.getAttribute('data-flag');
      var extra = {};
      extra.memberId = person.id;
      extra[flag] = person[flag] !== true;
      var flagged = run('adults', ctx, extra);
      if (!flagged.ok) { toast(ctx, 'bad', flagged.message); return true; }
      book = flagged.book;
      persist();
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-merge') {
      ctx.ui.profileConfirm = 'merge:' + ((document.getElementById('ha-merge') || {}).value || '');
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-merge-confirm') {
      var merged = run('merge', ctx, { sourceId: el.getAttribute('data-source'), targetId: el.getAttribute('data-target'), confirm: true });
      if (!merged.ok) { toast(ctx, 'bad', merged.message); return true; }
      book = merged.book;
      persist();
      ctx.ui.profileConfirm = '';
      toast(ctx, 'ok', 'Households merged in this preview. The old household is archived. Nothing was deleted.');
      return true;
    }
    if (act === 'profile-confirm-cancel') {
      ctx.ui.profileConfirm = '';
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'profile-family-save') {
      var kids = [];
      var count = ctx.ui.profileKids || 1;
      var n;
      for (n = 0; n < count; n += 1) {
        kids.push({
          firstName: (document.getElementById('af-k-' + n + '-first') || {}).value,
          lastName: (document.getElementById('af-k-' + n + '-last') || {}).value,
          dob: (document.getElementById('af-k-' + n + '-dob') || {}).value,
          locationId: (document.getElementById('af-k-' + n + '-school') || {}).value,
          brand: (document.getElementById('af-k-' + n + '-brand') || {}).value,
        });
      }
      var created = run('add-family', ctx, {
        parent: {
          firstName: (document.getElementById('af-first') || {}).value,
          lastName: (document.getElementById('af-last') || {}).value,
          email: (document.getElementById('af-email') || {}).value,
          addressLine1: (document.getElementById('af-line') || {}).value,
          addressCity: (document.getElementById('af-city') || {}).value,
          addressRegion: (document.getElementById('af-region') || {}).value,
          addressPostal: (document.getElementById('af-postal') || {}).value,
          locationId: (document.getElementById('af-school') || {}).value,
          brand: (document.getElementById('af-brand') || {}).value,
        },
        children: kids,
      });
      if (!created.ok) {
        ctx.ui.profileMatches = created.matches || null;
        ctx.ui.profileError = created.message;
        remember(ctx, 'af-');
        toast(ctx, 'bad', created.message);
        return true;
      }
      book = created.book;
      persist();
      ctx.ui.profileMatches = null;
      ctx.ui.profileId = created.parent.id;
      ctx.ui.profileScreen = 'household';
      ctx.ui.profileDraft = null;
      toast(ctx, 'ok', 'Family added in this preview. Nothing was written to the studio database.');
      return true;
    }
    return false;
  }

  function paintAge(value, today) {
    var node = document.getElementById('pf-age');
    if (node) node.textContent = ageText(value, today || '2026-12-01');
  }

  root.CrmProfile = {
    screen: screen,
    parentScreen: parentScreen,
    rosterBar: rosterBar,
    drawerActions: drawerActions,
    handle: handle,
    paintAge: paintAge,
    reset: reset,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
