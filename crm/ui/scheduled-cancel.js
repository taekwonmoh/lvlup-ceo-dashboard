/**
 * Staff preview for a future cancellation and the hold/cancel approval queue.
 * Sample rows are not real members. Writes stay off until HOLD_CANCEL_CRM_ENABLED.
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
      },
    ];
  }

  function profileHtml(cancel, esc) {
    if (!cancel || cancel.status !== 'scheduled') {
      return '<h2>Cancellation</h2><div class="card"><p>No cancellation is scheduled.</p>' +
        '<p class="meta">A cancellation needs the school’s full notice, counted from the written request. Billing stops on the effective date. The CRM path is off until cutover.</p></div>';
    }
    return '<h2>Cancellation</h2><div class="card"><div class="split"><div><strong>Cancels ' + esc(cancel.effectiveOn) + '</strong>' +
      '<span class="meta">' + esc(schoolName(cancel.locationId)) + ' · notice from ' + esc(cancel.receivedOn || '') + '</span></div>' +
      '<span class="badge">Scheduled</span></div>' +
      '<p class="meta">Billing stops on ' + esc(cancel.effectiveOn) + '. Earliest allowed date is ' + esc(cancel.earliestOn || '') + '. Nothing is charged here.</p></div>';
  }

  function pageHtml(input) {
    var esc = input.esc;
    var upcoming = input.upcoming || [];
    var queue = input.queue || [];
    var upcomingHtml = upcoming.length ? upcoming.map(function (row) {
      return '<div class="card"><div class="split"><div><strong>' + esc(row.effectiveOn) + '</strong>' +
        '<span class="meta">' + esc(schoolName(row.locationId)) + ' · ' + esc(row.reason || 'No reason') + '</span></div>' +
        '<span class="badge">' + esc(row.status || 'scheduled') + '</span></div>' +
        '<p class="meta">Billing stops on this date. Earliest ' + esc(row.earliestOn || '') + '.</p></div>';
    }).join('') : '<p class="quiet">No upcoming cancellations.</p>';
    var queueHtml = queue.length ? queue.map(function (row) {
      var when = row.kind === 'hold'
        ? (row.requestedOn || '') + ' – ' + (row.holdEndOn || '')
        : (row.requestedOn || row.earliestOn || '');
      var actions = row.status === 'pending'
        ? '<div class="pipe-actions"><button type="button" class="big primary" data-act="cancel-decide" data-id="' + esc(row.id) + '" data-decision="approved">Approve</button>' +
          '<button type="button" class="big" data-act="cancel-decide" data-id="' + esc(row.id) + '" data-decision="denied">Deny</button></div>'
        : '';
      return '<div class="card"><div class="split"><div><strong>' + esc(row.kind === 'hold' ? 'Hold' : 'Cancel') + '</strong>' +
        '<span class="meta">' + esc(schoolName(row.locationId)) + ' · ' + esc(when) + ' · ' + esc(row.reason || '') + '</span></div>' +
        '<span class="badge">' + esc(row.status || 'pending') + '</span></div>' + actions + '</div>';
    }).join('') : '<p class="quiet">The approval queue is empty.</p>';
    return '<h1>Cancels</h1>' +
      '<p class="lede">Upcoming cancellations and the hold/cancel queue. Notice is counted from the written request. Each school’s notice is in Settings, Memberships. The live form still writes to Firebase until the CRM path is turned on. Nothing is charged.</p>' +
      '<h2>Upcoming</h2>' + upcomingHtml +
      '<h2>Approval queue</h2>' + queueHtml;
  }

  window.CrmScheduledCancel = {
    sampleUpcoming: sampleUpcoming,
    sampleQueue: sampleQueue,
    profileHtml: profileHtml,
    pageHtml: pageHtml,
  };
})();
