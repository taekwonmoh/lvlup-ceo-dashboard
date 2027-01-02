/* Cross-school class access on a student profile. Staff pick the other school,
   the classes that grant covers, and an optional weekly cap. */
(function (root) {
  'use strict';

  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var state = { memberId: '', body: null, error: '', busy: false, school: '', picked: {}, cap: '', name: '' };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function schoolName(ctx, id) {
    return ctx.schoolName ? ctx.schoolName(id) : id;
  }

  function clock(hhmm) {
    var parts = String(hhmm || '').split(':');
    var hour = Number(parts[0]);
    var minute = parts[1] || '00';
    if (!Number.isFinite(hour)) return String(hhmm || '');
    var suffix = hour >= 12 ? 'PM' : 'AM';
    var shown = hour % 12 || 12;
    return shown + ':' + minute + ' ' + suffix;
  }

  function classLabel(row) {
    return (DAYS[Number(row.weekday)] || '') + ' ' + clock(row.startLocal || row.start_local) + ' · ' + (row.title || 'Class');
  }

  function grantFor(school) {
    var grants = (state.body && state.body.grants) || [];
    return grants.filter(function (row) { return row.locationId === school; })[0] || null;
  }

  function templatesFor(school) {
    return ((state.body && state.body.templates) || []).filter(function (row) { return row.locationId === school; });
  }

  function summary(ctx) {
    var grants = (state.body && state.body.grants) || [];
    if (!grants.length) return '<p class="quiet">This membership is only for ' + esc(schoolName(ctx, state.body && state.body.homeLocationId)) + '.</p>';
    return grants.map(function (grant) {
      var classes = (grant.classes || []).map(classLabel);
      var scope = classes.length ? classes.join('; ') : (grant.classNameMatch ? 'Classes named ' + grant.classNameMatch : 'Every class at that school');
      var cap = grant.maxBookingsPerWeek ? grant.maxBookingsPerWeek + ' a week' : 'No weekly cap';
      return '<div class="card"><strong>' + esc(schoolName(ctx, grant.locationId)) + '</strong>' +
        '<div class="meta">' + esc(scope) + '</div>' +
        '<div class="meta">' + esc(cap) + '. The family can book these in the members portal.</div></div>';
    }).join('');
  }

  function editor(ctx) {
    if (!state.school) return '';
    var templates = templatesFor(state.school);
    var boxes = templates.length ? templates.map(function (row) {
      var on = state.picked[row.id] === true;
      return '<label style="display:flex;gap:10px;align-items:center;min-height:44px">' +
        '<input type="checkbox" data-grant-class="' + esc(row.id) + '"' + (on ? ' checked' : '') + '> ' +
        '<span>' + esc(classLabel(row)) + '</span></label>';
    }).join('') : '<p class="quiet">No weekly classes are on the schedule at that school.</p>';
    return '<div class="card">' +
      '<label>School<select id="grant-school" data-grant="school">' +
      ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'].filter(function (id) {
        return !state.body || id !== state.body.homeLocationId;
      }).map(function (id) {
        return '<option value="' + esc(id) + '"' + (id === state.school ? ' selected' : '') + '>' + esc(schoolName(ctx, id)) + '</option>';
      }).join('') + '</select></label>' +
      '<p class="meta">Leave every class unticked to allow every class at that school. Tick the classes this student may book.</p>' +
      boxes +
      '<label>Class name<input id="grant-name" data-grant="name" type="text" maxlength="80" value="' + esc(state.name) + '" placeholder="Legacy"></label>' +
      '<label>Classes per week<input id="grant-cap" data-grant="cap" type="number" min="1" max="14" value="' + esc(state.cap) + '" placeholder="No cap"></label>' +
      '<p class="meta">The week is Monday to Sunday. Only bookings under this grant count.</p>' +
      '<div class="pipe-actions">' +
      '<button type="button" class="big primary" data-act="grant-save"' + (state.busy ? ' disabled' : '') + '>Save access</button>' +
      '<button type="button" class="big" data-act="grant-clear"' + (state.busy ? ' disabled' : '') + '>Remove this school</button>' +
      '</div></div>';
  }

  function html(ctx, who) {
    if (!who || who.role === 'parent') return '';
    if (!ctx.live) return '';
    var body = '<h2>Classes at another school</h2>';
    if (state.memberId !== who.id) return body + '<p class="quiet">Loading class access.</p>';
    if (state.error) return body + '<p class="note" role="alert">' + esc(state.error) + '</p>';
    if (!state.body) return body + '<p class="quiet">Loading class access.</p>';
    return body + summary(ctx) +
      '<div class="pipe-actions"><button type="button" class="big" data-act="grant-open">Add or change another school</button></div>' +
      editor(ctx);
  }

  function load(ctx, memberId) {
    if (!ctx.live || !memberId) return;
    if (state.memberId === memberId && (state.body || state.error)) return;
    state = { memberId: memberId, body: null, error: '', busy: false, school: '', picked: {}, cap: '', name: '' };
    ctx.api('/v1/members/' + encodeURIComponent(memberId) + '/location-access').then(function (res) {
      if (state.memberId !== memberId) return;
      if (!res.ok || !res.body) {
        state.error = (res.body && res.body.error && res.body.error.message) || 'Class access did not load.';
      } else {
        state.body = res.body;
        state.error = '';
      }
      ctx.render();
    });
  }

  function openSchool(school) {
    var grant = grantFor(school);
    state.school = school;
    state.picked = {};
    ((grant && grant.classTemplateIds) || []).forEach(function (id) { state.picked[id] = true; });
    state.cap = grant && grant.maxBookingsPerWeek ? String(grant.maxBookingsPerWeek) : '';
    state.name = grant && grant.classNameMatch ? grant.classNameMatch : '';
  }

  function readForm() {
    var schoolEl = document.getElementById('grant-school');
    var nameEl = document.getElementById('grant-name');
    var capEl = document.getElementById('grant-cap');
    if (schoolEl) state.school = schoolEl.value;
    if (nameEl) state.name = nameEl.value;
    if (capEl) state.cap = capEl.value;
    state.picked = {};
    Array.prototype.forEach.call(document.querySelectorAll('[data-grant-class]'), function (box) {
      if (box.checked) state.picked[box.getAttribute('data-grant-class')] = true;
    });
  }

  function save(ctx, remove) {
    if (!state.body || state.busy) return;
    readForm();
    var grants = ((state.body.grants || []).filter(function (row) { return row.locationId !== state.school; })).map(function (row) {
      return {
        locationId: row.locationId,
        classTemplateIds: row.classTemplateIds || [],
        classNameMatch: row.classNameMatch || null,
        maxBookingsPerWeek: row.maxBookingsPerWeek || null,
      };
    });
    if (!remove) {
      var ids = Object.keys(state.picked);
      var cap = state.cap === '' ? null : Number(state.cap);
      grants.push({
        locationId: state.school,
        classTemplateIds: ids,
        classNameMatch: state.name.trim() || null,
        maxBookingsPerWeek: cap,
      });
    }
    state.busy = true;
    ctx.render();
    ctx.api('/v1/members/' + encodeURIComponent(state.memberId) + '/location-access', { method: 'PUT', body: { grants: grants } }).then(function (res) {
      state.busy = false;
      if (!res.ok || !res.body) {
        state.error = (res.body && res.body.error && res.body.error.message) || 'Class access was not saved.';
        ctx.render();
        return;
      }
      state.body = res.body;
      state.error = '';
      state.school = '';
      ctx.toast('ok', remove ? 'That school was removed from this membership.' : 'Class access saved. The family can book the covered classes in the portal.');
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (act === 'grant-open') {
      var first = state.school || ((state.body && state.body.grants && state.body.grants[0] && state.body.grants[0].locationId) || 'waunakee');
      if (state.body && first === state.body.homeLocationId) first = 'waunakee';
      openSchool(first);
      ctx.render();
      return true;
    }
    if (act === 'grant-save') { save(ctx, false); return true; }
    if (act === 'grant-clear') { save(ctx, true); return true; }
    return false;
  }

  function change(target, ctx) {
    if (!target || !target.getAttribute) return false;
    if (target.id === 'grant-school') {
      readForm();
      openSchool(target.value);
      ctx.render();
      return true;
    }
    if (target.getAttribute('data-grant') || target.getAttribute('data-grant-class')) {
      readForm();
      return true;
    }
    return false;
  }

  root.CrmLocationAccess = { html: html, load: load, handle: handle, change: change };
})(typeof window !== 'undefined' ? window : globalThis);
