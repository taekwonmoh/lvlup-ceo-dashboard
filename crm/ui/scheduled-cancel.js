/**
 * Staff Holds & cancellations: the public form queue, auto-processed cancels,
 * and upcoming last days. Sample rows are not real members.
 */
(function () {
  var SCHOOLS = {
    waunakee: 'Waunakee',
    eastmad: 'East Madison',
    verona: 'Verona',
    deforest: 'DeForest',
    goninjaW: 'Go Ninja Waunakee',
    goninjaV: 'Go Ninja Verona',
  };

  function schoolName(id) {
    return SCHOOLS[id] || id || 'School';
  }

  function sampleUpcoming() {
    return [
      {
        id: 'sc-sample-1',
        membershipId: '00000000-0000-4000-8000-0000000000a1',
        locationId: 'waunakee',
        effectiveOn: '2027-02-01',
        earliestOn: '2027-01-07',
        receivedOn: '2026-12-08',
        status: 'scheduled',
        reason: 'Moving away',
      },
    ];
  }

  function sampleQueue() {
    return [
      {
        id: 'req-sample-cancel',
        kind: 'cancel',
        locationId: 'verona',
        status: 'pending',
        receivedOn: '2026-12-08',
        earliestOn: '2027-01-07',
        requestedOn: '2027-02-01',
        reason: 'Moving away',
        studentName: 'Alex Sample',
        email: 'alex@example.test',
        matchStatus: 'unmatched',
        reviewReason: 'no_match',
      },
      {
        id: 'req-sample-hold',
        kind: 'hold',
        locationId: 'eastmad',
        status: 'pending',
        receivedOn: '2026-12-08',
        requestedOn: '2027-01-05',
        holdEndOn: '2027-02-01',
        reason: 'Travel',
        studentName: 'Jordan Sample',
        email: 'jordan@example.test',
        matchStatus: 'matched',
      },
      {
        id: 'req-sample-auto',
        kind: 'cancel',
        locationId: 'waunakee',
        status: 'approved',
        receivedOn: '2027-01-01',
        lastDay: '2027-01-31',
        reason: 'Schedule conflict',
        studentName: 'Sam Sample',
        email: 'sam@example.test',
        matchStatus: 'matched',
        autoProcessed: true,
        canUndo: true,
      },
    ];
  }

  function profileHtml(cancel, esc, step) {
    if (!cancel || cancel.status !== 'scheduled') {
      return '<h2>Cancellation</h2><div class="card"><p>No cancellation is scheduled.</p>' +
        '<p class="meta">You can cancel anytime. The membership stays active through the last day already paid. If they rejoin later, they join at the current rate.</p></div>';
    }
    return '<h2>Cancellation</h2><div class="card"><div class="split"><div><strong>Cancels ' + esc(cancel.effectiveOn) + '</strong>' +
      '<span class="meta">' + esc(schoolName(cancel.locationId)) + ' · notice from ' + esc(cancel.receivedOn || '') + '</span></div>' +
      '<span class="badge">Scheduled</span></div>' +
      '<p class="meta">You can cancel anytime. Stays active through the day before ' + esc(cancel.effectiveOn) + '. No further bill. If they rejoin later, they join at the current rate.</p>' + (step || '') + '</div>';
  }

  function who(row) {
    return row.studentName || 'Student not matched';
  }

  function matchLine(row) {
    if (row.matchStatus === 'matched') return 'Matched';
    if (row.matchStatus === 'ambiguous') return 'More than one student matched. Staff review.';
    if (row.matchStatus === 'unmatched') return 'No student matched. Staff review.';
    return '';
  }

  function card(esc, row) {
    var when = row.kind === 'hold'
      ? (row.requestedOn || '') + ' – ' + (row.holdEndOn || '')
      : (row.lastDay ? 'Active through ' + row.lastDay : (row.requestedOn || row.earliestOn || ''));
    var pendingHold = row.status === 'pending' && row.kind === 'hold';
    var pendingCancel = row.status === 'pending' && row.kind === 'cancel';
    var actions = '';
    if (pendingHold || pendingCancel) {
      actions = '<div class="pipe-actions"><button type="button" class="big primary" data-act="cancel-decide" data-id="' + esc(row.id) + '" data-decision="approved">' +
        (pendingHold ? 'Approve hold' : 'Approve cancel') + '</button>' +
        '<button type="button" class="big" data-act="cancel-decide" data-id="' + esc(row.id) + '" data-decision="denied">Decline</button></div>';
    } else if (row.canUndo || (row.autoProcessed && row.status === 'approved')) {
      actions = '<div class="pipe-actions"><button type="button" class="big" data-act="cancel-withdraw" data-id="' + esc(row.id) + '">Undo cancel</button></div>';
    }
    var badge = row.autoProcessed && row.status === 'approved' ? 'Cancelled' : (row.status || 'pending');
    return '<div class="card"><div class="split"><div><strong>' + esc(who(row)) + ' · ' + esc(row.kind === 'hold' ? 'Hold' : 'Cancel') + '</strong>' +
      '<span class="meta">' + esc(schoolName(row.locationId)) + (row.email ? ' · ' + esc(row.email) : '') + ' · ' + esc(when) + ' · ' + esc(row.reason || '') + '</span>' +
      (matchLine(row) ? '<span class="meta">' + esc(matchLine(row)) + '</span>' : '') +
      '</div><span class="badge">' + esc(badge) + '</span></div>' + actions + '</div>';
  }

  function pageHtml(input) {
    var esc = input.esc;
    var upcoming = input.upcoming || [];
    var queue = input.queue || [];
    var holds = queue.filter(function (row) { return row.kind === 'hold' && row.status === 'pending'; });
    var review = queue.filter(function (row) { return row.kind === 'cancel' && row.status === 'pending'; });
    var done = queue.filter(function (row) { return row.autoProcessed || (row.kind === 'cancel' && row.status === 'approved'); });
    var upcomingHtml = upcoming.length ? upcoming.map(function (row) {
      return '<div class="card"><div class="split"><div><strong>' + esc(row.effectiveOn) + '</strong>' +
        '<span class="meta">' + esc(schoolName(row.locationId)) + ' · ' + esc(row.reason || 'No reason') + '</span></div>' +
        '<span class="badge">' + esc(row.status || 'scheduled') + '</span></div>' +
        '<p class="meta">Billing stops on this date. Last paid day is the day before.</p></div>';
    }).join('') : '<p class="quiet">No upcoming cancellations.</p>';
    return '<h1>Holds &amp; cancellations</h1>' +
      '<p class="lede">Requests from lvlupma.com/hold-cancel. A matched flex or monthly cancel is scheduled through the last day already paid, and the next bill is cleared. Holds wait for a school lead or the owner. Nothing is charged here.</p>' +
      '<h2>Holds waiting for approval</h2>' + (holds.length ? holds.map(function (row) { return card(esc, row); }).join('') : '<p class="quiet">No holds waiting.</p>') +
      '<h2>Cancels waiting for review</h2>' + (review.length ? review.map(function (row) { return card(esc, row); }).join('') : '<p class="quiet">No cancels waiting.</p>') +
      '<h2>Cancelled from the form</h2>' + (done.length ? done.map(function (row) { return card(esc, row); }).join('') : '<p class="quiet">No form cancels yet.</p>') +
      '<h2>Upcoming</h2>' + upcomingHtml;
  }

  function todayHtml(input) {
    var esc = input.esc;
    var queue = input.queue || [];
    var rows = queue.filter(function (row) {
      return row.status === 'pending' || (row.autoProcessed && row.status === 'approved');
    }).slice(0, 8);
    if (!rows.length) return '';
    return '<section class="needs-you" aria-label="Holds and cancellations"><h2>Holds &amp; cancellations</h2>' +
      rows.map(function (row) {
        var label = row.autoProcessed ? (who(row) + ' was cancelled') : (who(row) + ' asked to ' + (row.kind === 'hold' ? 'hold' : 'cancel'));
        var about = schoolName(row.locationId) + (row.lastDay ? ' · active through ' + row.lastDay : '') + (row.status === 'pending' ? ' · needs a look' : ' · undo while still paid');
        return '<button type="button" class="rowbtn need-row" data-act="cmd-go" data-kind="page" data-tab="people" data-hash="#cancels"><span><strong>' +
          esc(label) + '</strong><span class="meta">' + esc(about) + '</span></span></button>';
      }).join('') + '</section>';
  }

  window.CrmScheduledCancel = {
    sampleUpcoming: sampleUpcoming,
    sampleQueue: sampleQueue,
    profileHtml: profileHtml,
    pageHtml: pageHtml,
    todayHtml: todayHtml,
  };
})();
