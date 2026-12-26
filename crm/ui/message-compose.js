/* Shared name-tag chips and Insert link picker for every staff composer. */
(function (root) {
  var merge = root.CrmMessageMerge;
  var lastField = { id: '', start: null, end: null };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fieldById(id) {
    return id ? document.getElementById(id) : null;
  }

  function remember(el) {
    if (!el || !el.id) return;
    lastField.id = el.id;
    try {
      lastField.start = el.selectionStart;
      lastField.end = el.selectionEnd;
    } catch (err) {
      lastField.start = null;
      lastField.end = null;
    }
  }

  function trackFocus(ids) {
    (ids || []).forEach(function (id) {
      var el = fieldById(id);
      if (!el || el.getAttribute('data-merge-track') === '1') return;
      el.setAttribute('data-merge-track', '1');
      el.addEventListener('focus', function () { remember(el); });
      el.addEventListener('keyup', function () { remember(el); });
      el.addEventListener('click', function () { remember(el); });
      el.addEventListener('select', function () { remember(el); });
    });
  }

  function chipsHtml(opts) {
    opts = opts || {};
    var bodyId = opts.bodyId || 'msg-body';
    var tags = merge.STAFF_MERGE_TAGS.map(function (row) {
      return '<button type="button" class="chip compose-tag" data-act="compose-insert-tag" data-token="' + esc(row.token) + '" data-body="' + esc(bodyId) + '">' + esc(row.label) + '</button>';
    }).join('');
    var linkBtn = opts.links === false ? '' :
      '<button type="button" class="chip compose-insert-link" data-act="compose-link-open" data-body="' + esc(bodyId) + '">Insert link</button>';
    return '<div class="compose-tags" role="group" aria-label="Insert a name or a sign-up link">' + tags + linkBtn + '</div>';
  }

  function insertInto(bodyId, token) {
    var targetId = lastField.id || bodyId || 'msg-body';
    var el = fieldById(targetId) || fieldById(bodyId) || fieldById('msg-body');
    if (!el) return null;
    var start = (document.activeElement === el) ? el.selectionStart : lastField.start;
    var end = (document.activeElement === el) ? el.selectionEnd : lastField.end;
    if (lastField.id && lastField.id !== el.id && fieldById(lastField.id)) {
      el = fieldById(lastField.id);
      start = lastField.start;
      end = lastField.end;
    }
    if (start == null) start = el.value.length;
    if (end == null) end = start;
    var insert = String(token || '');
    var before = el.value.slice(0, start == null ? el.value.length : start);
    var after = el.value.slice(end == null ? (start == null ? el.value.length : start) : end);
    if (insert && before && !/\s$/.test(before) && !/^[\s,.;:!?)]/.test(insert)) insert = ' ' + insert;
    if (insert && after && !/^\s/.test(after) && !/[\s(]$/.test(insert)) insert = insert + ' ';
    var next = merge.insertAtCursor(el.value, start, end, insert);
    el.value = next.value;
    try { el.focus(); el.setSelectionRange(next.cursor, next.cursor); } catch (err) { el.focus(); }
    remember(el);
    return el;
  }

  function pickerHtml(state) {
    if (!state || !state.open) return '';
    var q = String(state.query || '').trim().toLowerCase();
    var school = state.school || 'all';
    var schools = state.schools || [];
    var schoolChips = [['all', 'All schools']].concat(schools).map(function (row) {
      var on = school === row[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="compose-link-school" data-id="' + esc(row[0]) + '">' + esc(row[1]) + '</button>';
    }).join('');
    function match(row) {
      if (school !== 'all' && row.locationId !== school) return false;
      if (!q) return true;
      return (row.name + ' ' + row.school + ' ' + (row.date || '')).toLowerCase().indexOf(q) >= 0;
    }
    var events = (state.events || []).filter(match);
    var plans = (state.plans || []).filter(match);
    var free = (state.freeClasses || []).filter(match);
    function rowBtn(row) {
      var meta = row.group === 'free_class' ? row.school + ' · they pick a day and a time' : row.group === 'event'
        ? ((row.date || '') + (row.school ? ' · ' + row.school : ''))
        : (row.school + ' · families can pay on this page');
      return '<button type="button" class="rowbtn compose-link-row" data-act="compose-insert-link" data-url="' + esc(row.url) + '" data-name="' + esc(row.name) + '">' +
        '<span><strong>' + esc(row.name) + '</strong><span class="meta">' + esc(meta) + '</span></span></button>';
    }
    return '<div class="sheet compose-link-sheet" data-compose="links">' +
      '<button type="button" class="sheet-back" data-act="compose-link-close" aria-label="Close link picker"></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-label="Insert link">' +
      '<div class="split compose-sheet-head"><h2>Insert link</h2><button type="button" class="sheet-close" data-act="compose-link-close">Close</button></div>' +
      '<label>Search<input id="compose-link-query" placeholder="' + ((state.plans || []).length ? 'Event or membership' : 'Event') + '" value="' + esc(state.query || '') + '"></label>' +
      '<div class="chips compose-link-schools" role="group" aria-label="School">' + schoolChips + '</div>' +
      (free.length ? '<h3>Free first class</h3><div class="stack">' + free.map(rowBtn).join('') + '</div>' : '') +
      '<h3>Upcoming events</h3>' +
      (events.length ? '<div class="stack">' + events.map(rowBtn).join('') + '</div>' : '<p class="quiet">No upcoming events match.</p>') +
      (!(state.plans || []).length ? '' : '<h3>Membership plans</h3>') +
      (!(state.plans || []).length ? '' : plans.length ? '<div class="stack">' + plans.map(rowBtn).join('') + '</div>' : '<p class="quiet">No membership plans match.</p>') +
      '<p class="meta">' + ((state.freeClasses || []).length ? 'The family opens the page and books or signs up there.' : 'An event link opens its sign-up page.') + ' Nothing is sent from here.</p>' +
      '</div></div>';
  }

  root.CrmMessageCompose = {
    lastField: lastField,
    remember: remember,
    trackFocus: trackFocus,
    chipsHtml: chipsHtml,
    insertInto: insertInto,
    pickerHtml: pickerHtml,
  };
})(typeof window !== 'undefined' ? window : globalThis);
