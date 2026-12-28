/* Editing a real student or parent from the profile. The form starts from the details the
 * server sent, sends only what was changed, and closes only when the server saved it. */
(function (root) {
  var MEMBER = [
    ['firstName', 'First name', 'text', 'lead'], ['lastName', 'Last name', 'text', 'lead'],
    ['preferredName', 'Goes by', 'text', 'lead'], ['dob', 'Birthday', 'date', 'lead'],
    ['gender', 'Gender', 'gender', 'lead'], ['startDate', 'Member since', 'date', 'lead'],
    ['beltSize', 'Belt size', 'text', 'lead'], ['uniformSize', 'Uniform size', 'text', 'lead'],
    ['email', 'Student email', 'email', 'lead'],
    ['addressLine1', 'Street address', 'text'], ['addressCity', 'City', 'text'],
    ['addressRegion', 'State', 'text'], ['addressPostal', 'ZIP code', 'text'],
    ['medicalNotes', 'Medical notes', 'area'],
  ];
  var PARENT = [
    ['firstName', 'First name', 'text', 'lead'], ['lastName', 'Last name', 'text', 'lead'],
    ['relationship', 'Relationship', 'text'],
    ['phone', 'Mobile phone', 'tel'], ['phone2', 'Second phone', 'tel'],
    ['email', 'Email', 'email', 'lead'], ['secondaryEmail', 'Second email', 'email', 'lead'], ['email2', 'Other email', 'email', 'lead'],
  ];
  var GENDERS = [['', 'Not on file'], ['female', 'Female'], ['male', 'Male'], ['nonbinary', 'Nonbinary'], ['unspecified', 'Prefer not to say']];

  function fieldsFor(st) { return st.kind === 'parent' ? PARENT : MEMBER; }

  function memberValues(pack) {
    var p = pack.profile;
    var row = ((pack.family && pack.family.members) || []).filter(function (kid) { return kid.id === pack.memberId; })[0] || {};
    return {
      firstName: row.firstName || '', lastName: row.lastName || '', preferredName: p.preferredName || '', dob: p.birthDate || '',
      gender: p.gender || '', startDate: p.memberSince || '', beltSize: p.beltSize || '', uniformSize: p.uniformSize || '', email: p.email || '',
      addressLine1: p.addressLine1 || '', addressCity: p.addressCity || '', addressRegion: p.addressRegion || '', addressPostal: p.addressPostal || '',
      medicalNotes: p.medicalNotes || '',
    };
  }

  function parentValues(g) {
    var show = root.CrmMemberInfo.address;
    return { firstName: g.firstName, lastName: g.lastName, relationship: g.relationship, phone: show(g.phone), phone2: show(g.phone2), email: g.email, secondaryEmail: g.secondaryEmail, email2: g.email2 };
  }

  function open(ui, id, kind, parentId, was) {
    ui.memberEdit = { id: id, kind: kind, parentId: parentId || '', was: was, now: Object.assign({}, was), busy: false, error: '' };
  }

  function current(ui, id, kind, parentId) {
    var st = ui.memberEdit;
    return st && st.id === id && st.kind === kind && st.parentId === (parentId || '') ? st : null;
  }

  function inputHtml(esc, st, row) {
    var key = row[0];
    var value = st.now[key] == null ? '' : st.now[key];
    var common = ' id="me-' + key + '" data-me="' + key + '"';
    if (row[2] === 'area') return '<label>' + row[1] + '<textarea' + common + ' rows="3" maxlength="4000">' + esc(value) + '</textarea></label>';
    if (row[2] === 'gender') {
      return '<label>' + row[1] + '<select' + common + '>' + GENDERS.map(function (g) {
        return '<option value="' + g[0] + '"' + (value === g[0] ? ' selected' : '') + '>' + g[1] + '</option>';
      }).join('') + '</select></label>';
    }
    return '<label>' + row[1] + '<input' + common + ' type="' + row[2] + '" maxlength="200" autocomplete="off" value="' + esc(value) + '"></label>';
  }

  function formHtml(esc, ui, st) {
    // A front desk login changes phones and the address. The server refuses the rest, so do not offer it.
    var limited = ui.actorLead === false;
    var rows = fieldsFor(st).filter(function (row) { return !limited || row[3] !== 'lead'; });
    return '<div class="card info-form member-edit"><h3>' + (st.kind === 'parent' ? 'Edit parent' : 'Edit student details') + '</h3>' +
      '<div class="info-two">' + rows.filter(function (row) { return row[2] !== 'area'; }).map(function (row) { return inputHtml(esc, st, row); }).join('') + '</div>' +
      rows.filter(function (row) { return row[2] === 'area'; }).map(function (row) { return inputHtml(esc, st, row); }).join('') +
      (st.kind === 'parent' ? '<p class="meta">A parent signs in to the member app with this email.</p>' : '') +
      (limited ? '<p class="meta">A school lead changes names' + (st.kind === 'parent' ? ' and emails.' : ', emails, birthdays, and sizes.') + '</p>' : '') +
      (st.error ? '<p class="info-error" role="alert">' + esc(st.error) + '</p>' : '') +
      '<div class="info-form-acts"><button type="button" class="big primary" data-act="me-save"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : 'Save') + '</button>' +
      '<button type="button" class="big" data-act="me-cancel">Cancel</button></div></div>';
  }

  /** The Edit button on a profile, or the form once it is open. Hidden until the real details are in. */
  function memberHtml(esc, ui, pack) {
    if (!pack || !pack.profile) return '';
    var st = current(ui, pack.memberId, 'member');
    return st ? formHtml(esc, ui, st) : '<button type="button" class="big" data-act="me-member">Edit student details</button>';
  }

  function parentFormHtml(esc, ui, memberId, parentId) {
    var st = current(ui, memberId, 'parent', parentId);
    return st ? formHtml(esc, ui, st) : '';
  }

  function onInput(target, ui) {
    var key = target && target.getAttribute ? target.getAttribute('data-me') : '';
    if (!key || !ui.memberEdit) return false;
    ui.memberEdit.now[key] = target.value;
    return true;
  }

  /** Is there something in the open form that the server does not have? */
  function typed(ui, id) {
    var st = ui.memberEdit;
    return !!st && st.id === id && !st.busy && fieldsFor(st).some(function (row) { return String(st.now[row[0]] || '').trim() !== String(st.was[row[0]] || '').trim(); });
  }

  function read(st) {
    fieldsFor(st).forEach(function (row) {
      var node = root.document.getElementById('me-' + row[0]);
      if (node) st.now[row[0]] = node.value;
    });
    var patch = {};
    fieldsFor(st).forEach(function (row) {
      if (String(st.now[row[0]] || '').trim() !== String(st.was[row[0]] || '').trim()) patch[row[0]] = String(st.now[row[0]] || '').trim();
    });
    return patch;
  }

  function save(ctx, st) {
    var patch = read(st);
    if (!Object.keys(patch).length) { ctx.ui.memberEdit = null; ctx.ui.holdScroll = true; ctx.render(); return; }
    st.busy = true; st.error = '';
    ctx.ui.holdScroll = true;
    ctx.render();
    var asked = st.kind === 'parent'
      ? ctx.api('/v1/desk/members/' + encodeURIComponent(st.id) + '/guardians/' + encodeURIComponent(st.parentId), { method: 'PATCH', body: patch })
      : ctx.api('/v1/profile/edit', { method: 'POST', body: { memberId: st.id, patch: patch } });
    asked.then(function (res) {
      st.busy = false;
      var body = res.body || {};
      var saved = res.ok && (st.kind === 'parent' ? body.saved === true : body.persisted === true);
      if (!saved) {
        st.error = res.offline ? 'The CRM did not answer. Check the details before you try again.'
          : res.ok ? 'Nothing was saved. Changing student details is turned off. Ask an administrator.'
          : ((body.error && body.error.message) || 'That did not save.');
        ctx.ui.holdScroll = true;
        ctx.render();
        return;
      }
      if (ctx.ui.memberEdit === st) ctx.ui.memberEdit = null;
      ctx.ui.holdScroll = true;
      ctx.toast('ok', st.kind === 'parent' ? 'Parent saved.' : 'Student details saved.');
      ctx.reload(st.id);
    });
  }

  /** ctx: { ui, api, render, toast, pack, reload }. Returns true when it handled the click. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('me-') !== 0) return false;
    var ui = ctx.ui;
    var pack = ctx.pack(ui.drawer);
    // One form at a time. The other one is not closed with something in it.
    if ((act === 'me-member' || act === 'me-parent') && typed(ui, ui.drawer) && !root.confirm('Close without saving? What you typed will be gone.')) return true;
    if (act === 'me-member' && pack && pack.profile) open(ui, pack.memberId, 'member', '', memberValues(pack));
    else if (act === 'me-parent' && pack && pack.family) {
      var parent = (pack.family.guardians || []).filter(function (g) { return g.id === el.getAttribute('data-id'); })[0];
      if (parent) open(ui, pack.memberId, 'parent', parent.id, parentValues(parent));
    } else if (act === 'me-cancel') ui.memberEdit = null;
    else if (act === 'me-save') { if (ui.memberEdit && !ui.memberEdit.busy) save(ctx, ui.memberEdit); return true; }
    ui.holdScroll = true;
    ctx.render();
    return true;
  }

  root.CrmMemberEdit = { memberHtml: memberHtml, parentFormHtml: parentFormHtml, onInput: onInput, handle: handle, typed: typed };
})(typeof window !== 'undefined' ? window : globalThis);
