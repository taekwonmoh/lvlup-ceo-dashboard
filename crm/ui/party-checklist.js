/* Go Ninja party playbook checklist on the staff party page. Big tap targets, who initialed
   each step, and the party-level tip, incident, and supplies fields. Saved on the booking. */
(function (root) {
  var SECTIONS = [
    { id: 'pre', label: 'Pre-Party Setup', steps: [
      { n: 1, t: 'Clock in on Homebase App', d: 'Open Homebase and clock in to track attendance.', extra: { label: 'Time Clocked In', type: 'time' } },
      { n: 2, t: 'Put on Go Ninja Party Host Nametag & Lanyard' },
      { n: 3, t: 'Clean/Tidy Gym, Party Room & Bathrooms', d: 'Prioritize cleanliness throughout. Clean and sanitize the gym, party room, and bathrooms.' },
      { n: 4, t: 'Pull up the party in the CRM', d: 'Pull up the party in the CRM, Go Ninja, Parties.' },
      { n: 5, t: 'Turn on CLEAN Party Music Playlist', d: 'Open Spotify and use the GoNinja Birthday Parties playlist on the iPad.' },
      { n: 6, t: 'Set Up TV & Queue Safety Video', d: 'Turn on TV, open YouTube, go to Library, and cue the Ninja Safety Video to the start. Leave it paused — you\'ll press play once all guests have arrived.' },
      { n: 7, t: 'Host Onboarding', d: 'Review the scheduled party details, timeline, and theme.' },
      { n: 8, t: 'Set Up Obstacle Course', d: 'Set up a course on the mat area for guests to use before safety rules are explained.' },
    ] },
    { id: 'host', label: 'Host Family Arrival', steps: [
      { n: 9, t: 'Greet the Party Host Family', d: '15 minutes before start. Approach warmly and offer assistance with belongings.' },
      { n: 10, t: 'Identify Birthday Ninja & Wish Them Happy Birthday', d: 'Gift a FREE pair of GoNinja grip socks. Offer the family 20% off retail — day of party only.' },
      { n: 11, t: 'Determine Schedule', d: 'Ask parents about time allocation in the party room, any extra deliveries or activities, and whether they want to do the ninja sword cake cutting.' },
    ] },
    { id: 'guests', label: 'Guest Arrival', steps: [
      { n: 12, t: 'Welcome Guests & Check Them In', d: 'Verify guests on the roster or direct them to sign in via QR code. Have guests remove shoes and play on the mat area while others arrive.' },
    ] },
    { id: 'activities', label: 'Party Activities', steps: [
      { n: 13, t: 'Play Safety Video', d: 'Press play on the queued Ninja Safety Video.' },
      { n: 14, t: 'Introduce the Birthday Ninja', d: 'Present them with the Ninja Headband.' },
      { n: 15, t: 'Engage with Kids & Parents — No Phones', d: 'Use the Go Ninja phone to take photos and videos.' },
      { n: 16, t: 'Group Photo Before Cake Time', d: 'Take the photo at the Climbing Wall or GoNinja Sign.' },
    ] },
    { id: 'cake', label: 'Cake Time & Post-Party', steps: [
      { n: 17, t: 'Assist in Party Room', d: 'Offer help to parents. Sanitize the ninja sword after cake cutting if used.' },
      { n: 18, t: 'Announce 3-Minute Warning Before Party Ends', d: 'Start having guests get their shoes on.' },
      { n: 19, t: 'Hand Parents Thank You Coupons' },
      { n: 20, t: 'Assist with Cleanup & Loading Supplies', d: 'Charge for additional guests if necessary using the Square terminal.' },
    ] },
    { id: 'cleanup', label: 'Post-Party Cleanup', hasLastParty: true, steps: [
      { n: 21, t: 'Clean Up and Reset', d: 'Empty trash bins and replace bags. Set fresh tablecloths on table. Vacuum mats and entrance areas.' },
      { n: 22, t: 'Last Party of the Day Tasks', d: 'Empty all trash bins. Scrub mats with mat mop in sprayer. Reset tables with new tablecloths and paper (Friday & Saturday only).', lp: true },
      { n: 23, t: 'Post Group Photo & SOP Checklist on Slack' },
      { n: 24, t: 'Clock Out on Homebase App', d: 'End your shift by clocking out in the Homebase App.' },
    ] },
  ];

  function esc(ctx, value) { return ctx.esc(value == null ? '' : value); }
  function stepOf(body, n) {
    var found = null;
    (body.sections || []).forEach(function (section) {
      (section.steps || []).forEach(function (step) { if (String(step.n) === String(n) || String(step.key) === String(n)) found = step; });
    });
    return found;
  }
  function catalogStep(n) {
    var found = null;
    SECTIONS.forEach(function (section) { section.steps.forEach(function (step) { if (step.n === n) found = step; }); });
    return found;
  }
  function tipText(cents) {
    if (cents == null || cents === '') return '';
    return (Number(cents) / 100).toFixed(2);
  }
  function elapsed(iso) {
    if (!iso) return '';
    var mins = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
    var h = Math.floor(mins / 60), m = mins % 60;
    return h > 0 ? h + 'h ' + m + 'm' : m + 'm';
  }

  function progressHtml(ctx, body) {
    var done = Number(body.done) || 0;
    var required = Number(body.required) || 24;
    var pct = required ? Math.min(100, Math.round(done / required * 100)) : 0;
    return '<div class="pcl-progress" role="status"><div class="pcl-progress-top"><strong>' + done + ' of ' + required + ' steps</strong>' +
      (body.partyStartedAt ? '<span class="pcl-timer">Party timer ' + esc(ctx, elapsed(body.partyStartedAt)) + '</span>' : '') +
      '</div><div class="pcl-bar" aria-hidden="true"><span style="width:' + pct + '%"></span></div></div>';
  }

  function fieldsHtml(ctx, body, locked) {
    var incident = body.incident || {};
    var dis = locked ? ' disabled' : '';
    return '<section class="card pcl-fields"><h2>Party details</h2>' +
      '<label for="pcl-tip">Tip amount<input id="pcl-tip" inputmode="decimal" value="' + esc(ctx, tipText(body.tipCents)) + '"' + dis + '></label>' +
      '<label class="pcl-tick"><input id="pcl-incident-on" type="checkbox"' + (incident.occurred ? ' checked' : '') + dis + '> Incident or injury</label>' +
      (incident.occurred ? '<label for="pcl-incident-who">Who<input id="pcl-incident-who" value="' + esc(ctx, incident.who || '') + '"' + dis + '></label>' +
        '<label for="pcl-incident-what">What happened<textarea id="pcl-incident-what"' + dis + '>' + esc(ctx, incident.what || '') + '</textarea></label>' +
        '<label class="pcl-tick"><input id="pcl-incident-aid" type="checkbox"' + (incident.firstAid ? ' checked' : '') + dis + '> First aid applied</label>' +
        '<label class="pcl-tick"><input id="pcl-incident-parent" type="checkbox"' + (incident.parentNotified ? ' checked' : '') + dis + '> Parent notified</label>' +
        '<label class="pcl-tick"><input id="pcl-incident-manager" type="checkbox"' + (incident.managerNotified ? ' checked' : '') + dis + '> Manager notified</label>' : '') +
      '<label for="pcl-supplies">Supplies running low<textarea id="pcl-supplies" placeholder="List anything we\'re running low on..."' + dis + '>' + esc(ctx, body.suppliesLow || '') + '</textarea></label>' +
      (locked ? '' : '<button type="button" class="big" data-act="pcl-save-fields">Save party details</button>') +
      '</section>';
  }

  function stepHtml(ctx, body, step, locked) {
    var row = stepOf(body, step.n) || {};
    var lastOff = !!step.lp && !body.lastParty;
    var done = !!row.initialed;
    var html = '<article class="pcl-step' + (done ? ' done' : '') + (step.lp ? ' lp' : '') + (lastOff ? ' off' : '') + '">' +
      '<div class="pcl-step-row"><div class="pcl-num">' + step.n + '</div><div class="pcl-col">' +
      '<div class="pcl-title">' + esc(ctx, step.t) + '</div>' +
      (step.d ? '<div class="pcl-desc">' + esc(ctx, step.d) + '</div>' : '') +
      (step.lp ? '<span class="pcl-badge">Last Party Only</span>' : '') +
      (step.extra ? '<label class="pcl-extra" for="pcl-extra-' + step.n + '">' + esc(ctx, step.extra.label) +
        '<input id="pcl-extra-' + step.n + '" type="' + esc(ctx, step.extra.type) + '" value="' + esc(ctx, row.extraValue || '') + '"' + (locked ? ' disabled' : '') + '></label>' : '') +
      (step.n === 16 ? '<p class="meta">' + esc(ctx, body.photoTodo || 'Party group photos are not stored yet. Skip the photo, or keep it on the Go Ninja phone.') + '</p>' +
        (locked ? '' : '<button type="button" class="chip" data-act="pcl-skip-photo">' + (body.photoSkipped ? 'Photo skipped' : 'Skip group photo') + '</button>') : '') +
      '<label class="pcl-note" for="pcl-note-' + step.n + '">Note<textarea id="pcl-note-' + step.n + '" placeholder="Note anything unusual..."' + (locked ? ' disabled' : '') + '>' + esc(ctx, row.note || '') + '</textarea></label>' +
      (locked ? '' : '<button type="button" class="textbtn" data-act="pcl-save-note" data-n="' + step.n + '">Save note</button>') +
      '</div></div>';
    if (done) {
      html += '<div class="pcl-foot"><div class="pcl-done"><span class="pcl-check">✓</span><div><div class="pcl-who">' + esc(ctx, row.initialedName || '') + '</div>' +
        '<div class="meta">' + esc(ctx, row.initialedAtText || '') + '</div></div>' +
        (locked ? '' : '<button type="button" class="chip" data-act="pcl-undo" data-n="' + step.n + '">Undo</button>') + '</div></div>';
    } else {
      html += '<div class="pcl-foot"><button type="button" class="big pcl-initial" data-act="pcl-initial" data-n="' + step.n + '"' +
        (locked || lastOff ? ' disabled' : '') + '>' + (lastOff ? 'Last Party Only' : 'Tap to initial') + '</button></div>';
    }
    return html + '</article>';
  }

  function html(ctx, body, locked) {
    if (!body) return '<p class="quiet" role="status">Loading the checklist.</p>';
    if (body.on === false) return '<div class="card"><p>The party checklist is not turned on.</p></div>';
    var out = progressHtml(ctx, body);
    if (body.completedAt) out += '<div class="pcl-done-banner" role="status">Checklist complete' + (body.completedBy ? ' · ' + esc(ctx, body.completedBy) : '') + '</div>';
    out += fieldsHtml(ctx, body, locked);
    var sections = body.sections && body.sections.length ? body.sections : SECTIONS.map(function (section) {
      return { id: section.id, label: section.label, hasLastParty: !!section.hasLastParty, steps: section.steps.map(function (step) { return { n: step.n, key: String(step.n), title: step.t, description: step.d, extra: step.extra, lastPartyOnly: !!step.lp }; }) };
    });
    sections.forEach(function (section, index) {
      var catalog = SECTIONS[index] || SECTIONS.filter(function (row) { return row.id === section.id; })[0];
      var steps = catalog ? catalog.steps : [];
      var done = steps.filter(function (step) { var row = stepOf(body, step.n); return row && row.initialed; }).length;
      out += '<section class="pcl-section"><div class="pcl-section-hdr"><h2>' + esc(ctx, section.label) + '</h2>';
      if (section.hasLastParty || (catalog && catalog.hasLastParty)) {
        out += '<label class="pcl-tick pcl-last"><input id="pcl-last-party" type="checkbox"' + (body.lastParty ? ' checked' : '') + (locked ? ' disabled' : '') + '> Last party of the day</label>';
      }
      out += '<span class="meta">' + done + ' / ' + steps.length + '</span></div>';
      steps.forEach(function (step) { out += stepHtml(ctx, body, step, locked); });
      out += '</section>';
    });
    if (!locked && !body.completedAt) {
      out += '<button type="button" class="big primary pcl-complete" data-act="pcl-complete"' + (body.done >= body.required ? '' : ' disabled') + '>Complete checklist</button>';
    }
    return out;
  }

  function fieldValue(id) {
    var node = document.getElementById(id);
    if (!node) return '';
    if (node.type === 'checkbox') return !!node.checked;
    return String(node.value || '').trim();
  }

  function incidentFromPage(body) {
    var on = fieldValue('pcl-incident-on') === true;
    return {
      occurred: on,
      who: on ? fieldValue('pcl-incident-who') : '',
      what: on ? fieldValue('pcl-incident-what') : '',
      firstAid: on && fieldValue('pcl-incident-aid') === true,
      parentNotified: on && fieldValue('pcl-incident-parent') === true,
      managerNotified: on && fieldValue('pcl-incident-manager') === true,
    };
  }

  root.CrmPartyChecklist = {
    sections: SECTIONS,
    html: html,
    catalogStep: catalogStep,
    incidentFromPage: incidentFromPage,
    fieldValue: fieldValue,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
