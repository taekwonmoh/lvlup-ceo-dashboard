/**
 * Promote testers review screen. Classic script for the staff desk and a
 * plain object on globalThis so tests can load it. Sample data is invented.
 */
(function (root) {
  var OUTCOMES = [
    { id: 'pass', label: 'Pass' },
    { id: 'midterm', label: 'Midterm' },
    { id: 'no_show', label: 'No-show' },
    { id: 'not_passed', label: 'Did not pass' },
  ];

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function clone(model) {
    return JSON.parse(JSON.stringify(model));
  }

  function sample() {
    return {
      event: { id: 'sample', name: 'December belt test', testOn: '2026-12-12', locationId: 'waunakee', status: 'planned' },
      tigerSession: false,
      batch: null,
      enabled: true,
      testers: [
        row('t1', 'Ada Nguyen', 'White', 'songahm.white', 'Orange', 'songahm.orange', 'color', 'pass', false, '#f1f5f9'),
        row('t2', 'Ben Ortiz', 'Yellow', 'songahm.yellow', 'Camo - Recommended', 'songahm.camo_recommended', 'color', 'pass', false, '#facc15'),
        row('t3', 'Noa Kim', 'Tiger White', 'tiger.white', 'Orange', 'songahm.orange', 'tiger_to_tkd', 'pass', false, '#f1f5f9'),
        row('t4', 'Remy Shah', 'Tiger Green', 'tiger.green', 'Yellow', 'songahm.yellow', 'tiger_to_tkd', 'pass', false, '#16a34a'),
        row('t5', 'Sloane Park', '1st Degree Black Belt', 'songahm.bb1', '1st Degree Black Belt', 'songahm.bb1', 'midterm', 'midterm', true, '#141414'),
        row('t6', 'Cy Alvarez', '2nd Degree Black Belt', 'songahm.bb2', '3rd Degree Black Belt', 'songahm.bb3', 'degree', 'pass', true, '#141414'),
        row('t7', 'Lux Bennett', 'Orange', 'songahm.orange', 'Orange', 'songahm.orange', 'color', 'no_show', false, '#f97316'),
        row('t8', 'Mira Cole', 'Camo - Decided', 'songahm.camo_decided', 'Camo - Decided', 'songahm.camo_decided', 'color', 'not_passed', false, '#557142'),
        Object.assign(row('t9', 'Eden Walsh', 'Purple - Recommended', 'songahm.purple_recommended', 'Purple - Recommended', 'songahm.purple_recommended', 'color', 'pass', false, '#7c3aed'), { done: true, alreadyPromoted: true }),
      ],
    };
  }

  function row(id, name, current, currentId, next, nextId, testType, outcome, blackBelt, color) {
    return {
      memberId: id,
      registrationId: id,
      name: name,
      currentRankName: current,
      currentRankId: currentId,
      proposedRankName: next,
      proposedRankId: nextId,
      testType: testType,
      outcome: outcome,
      promotes: outcome === 'pass',
      blackBelt: blackBelt,
      beltColor: color,
      done: false,
      alreadyPromoted: false,
      rankChoices: [
        { canonicalId: currentId, name: current },
        { canonicalId: nextId, name: next },
        { canonicalId: 'songahm.camo_recommended', name: 'Camo - Recommended' },
        { canonicalId: 'songahm.yellow', name: 'Yellow' },
        { canonicalId: 'songahm.orange', name: 'Orange' },
        { canonicalId: 'songahm.bb2', name: '2nd Degree Black Belt' },
        { canonicalId: 'songahm.bb3', name: '3rd Degree Black Belt' },
      ],
    };
  }

  function outcomeLabel(outcome) {
    if (outcome === 'no_show') return 'No-show';
    if (outcome === 'not_passed') return 'Did not pass';
    if (outcome === 'midterm') return 'Midterm';
    return 'Pass';
  }

  function typeLabel(type) {
    if (type === 'tiger_to_tkd') return 'Tiger to Taekwondo';
    if (type === 'midterm') return 'Midterm';
    if (type === 'degree') return 'Degree';
    if (type === 'double') return 'Double promotion';
    if (type === 'manual') return 'Chosen rank';
    return 'Next rank';
  }

  function counts(model) {
    var testers = model.testers || [];
    var promote = testers.filter(function (row) { return row.promotes && !row.done; }).length;
    var hold = testers.filter(function (row) { return !row.promotes && !row.done; }).length;
    var done = testers.filter(function (row) { return row.done; }).length;
    return { total: testers.length, promote: promote, hold: hold, done: done };
  }

  function applyChange(model, change) {
    var next = clone(model);
    if (change.type === 'tiger') {
      next.tigerSession = change.value === true;
      return next;
    }
    var row = (next.testers || []).filter(function (item) { return item.memberId === change.memberId; })[0];
    if (!row || row.done) return next;
    if (change.type === 'outcome') {
      row.outcome = change.value;
      if (row.outcome === 'no_show' || row.outcome === 'not_passed' || row.outcome === 'midterm') {
        row.promotes = false;
        row.proposedRankId = row.currentRankId;
        row.proposedRankName = row.currentRankName;
        if (row.outcome === 'midterm') row.testType = 'midterm';
      } else {
        row.promotes = row.proposedRankId && row.proposedRankId !== row.currentRankId;
      }
    }
    if (change.type === 'rank') {
      row.proposedRankId = change.value;
      var choice = (row.rankChoices || []).filter(function (item) { return item.canonicalId === change.value; })[0];
      row.proposedRankName = choice ? choice.name : change.value;
      row.outcome = 'pass';
      row.testType = change.value === row.currentRankId ? (row.blackBelt ? 'midterm' : 'manual') : 'manual';
      row.promotes = change.value !== row.currentRankId;
    }
    if (change.type === 'double') {
      row.testType = 'double';
      row.outcome = 'pass';
      var choices = row.rankChoices || [];
      var index = -1;
      for (var i = 0; i < choices.length; i++) if (choices[i].canonicalId === row.currentRankId) index = i;
      var hop = choices[index + 2] || choices[index + 1];
      if (hop) {
        row.proposedRankId = hop.canonicalId;
        row.proposedRankName = hop.name;
        row.promotes = true;
      }
    }
    return next;
  }

  function testerCard(row, locked) {
    var frame = row.blackBelt ? ' is-black' : '';
    var done = row.done ? ' is-done' : '';
    var status = row.done
      ? '<span class="pt-pill ok">Done</span>'
      : '<span class="pt-pill">' + esc(outcomeLabel(row.outcome)) + '</span>';
    var ranks = '<div class="pt-ranks"><span>' + esc(row.currentRankName) + '</span><span class="pt-arrow" aria-hidden="true">→</span><strong>' + esc(row.proposedRankName || row.currentRankName) + '</strong></div>';
    var controls = '';
    if (!locked && !row.done) {
      controls = '<div class="pt-controls">' +
        '<label>Result<select data-act="pt-outcome" data-id="' + esc(row.memberId) + '">' +
        OUTCOMES.map(function (item) {
          return '<option value="' + item.id + '"' + (row.outcome === item.id ? ' selected' : '') + '>' + item.label + '</option>';
        }).join('') +
        '</select></label>' +
        '<label>New rank<select data-act="pt-rank" data-id="' + esc(row.memberId) + '">' +
        (row.rankChoices || []).map(function (choice) {
          return '<option value="' + esc(choice.canonicalId) + '"' + (row.proposedRankId === choice.canonicalId ? ' selected' : '') + '>' + esc(choice.name) + '</option>';
        }).join('') +
        '</select></label>' +
        '<button type="button" class="pt-chip" data-act="pt-double" data-id="' + esc(row.memberId) + '">Double promotion</button>' +
        '</div>';
    }
    return '<article class="pt-row' + frame + done + '" style="--belt:' + esc(row.beltColor || '#cbd5e1') + '">' +
      '<div class="pt-who"><i></i><div><strong>' + esc(row.name) + '</strong><div class="pt-meta">' + esc(typeLabel(row.testType)) + '</div></div>' + status + '</div>' +
      ranks + controls + '</article>';
  }

  function render(model) {
    var event = model.event || {};
    var tally = counts(model);
    var locked = Boolean(model.batch);
    var rows = (model.testers || []).map(function (row) { return testerCard(row, locked); }).join('') ||
      '<p class="pt-empty">No booked testers on this event yet.</p>';
    var confirm = locked
      ? '<button type="button" class="pt-undo" data-act="pt-undo">Undo this promotion batch</button>'
      : '<button type="button" class="pt-confirm" data-act="pt-confirm"' + (model.busy ? ' disabled' : '') + '>Confirm promotions</button>';
    return '<div class="pt-page">' +
      '<header class="pt-top">' +
      '<button type="button" class="pt-back" data-act="pt-back" aria-label="Testing event">‹</button>' +
      '<div><h1>Promote testers</h1><p>' + esc(event.name || 'Belt test') + ' · ' + esc(event.testOn || '') + '</p></div>' +
      '</header>' +
      '<p class="pt-lede">Review every booked tester, fix exceptions, then confirm once. A second confirm does not promote anyone again.</p>' +
      '<div class="pt-summary">' +
      '<div><b>' + tally.total + '</b><span>Booked</span></div>' +
      '<div><b>' + tally.promote + '</b><span>To promote</span></div>' +
      '<div><b>' + tally.hold + '</b><span>No change</span></div>' +
      '<div><b>' + tally.done + '</b><span>Already done</span></div>' +
      '</div>' +
      '<label class="pt-switch"><input type="checkbox" data-act="pt-tiger"' + (model.tigerSession ? ' checked' : '') + (locked ? ' disabled' : '') + '> Tiger session (Tigers stay on the Tiger ladder)</label>' +
      (locked ? '<p class="pt-done">Confirmed by ' + esc(model.batch.confirmedBy || 'staff') + '. Testers already promoted are marked Done.</p>' : '') +
      '<div class="pt-list">' + rows + '</div>' +
      '<div class="pt-bar">' + confirm + '</div>' +
      '</div>';
  }

  root.CrmPromoteTesters = {
    sample: sample,
    render: render,
    applyChange: applyChange,
    counts: counts,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
