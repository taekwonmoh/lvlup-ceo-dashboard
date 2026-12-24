/* Live desk catalog. School names only. Roster and staff come from the API. */
(function (root) {
  var schools = [
    { id: 'waunakee', name: 'Waunakee', brand: 'LVLUP', city: 'Waunakee, WI', partyBrand: 'lvlup' },
    { id: 'eastmad', name: 'East Madison', brand: 'LVLUP', city: 'Madison, WI', partyBrand: 'lvlup' },
    { id: 'verona', name: 'Verona', brand: 'LVLUP', city: 'Verona, WI', partyBrand: 'lvlup' },
    { id: 'deforest', name: 'DeForest', brand: 'LVLUP', city: 'DeForest, WI', partyBrand: 'lvlup' },
    { id: 'goninjaW', name: 'Go Ninja Waunakee', brand: 'Go Ninja', city: 'Waunakee, WI', partyBrand: 'goninja' },
    { id: 'goninjaV', name: 'Go Ninja Verona', brand: 'Go Ninja', city: 'Verona, WI', partyBrand: 'goninja' },
  ];
  root.CRM_PREVIEW = {
    apiDefault: 'https://lvlup-crm-api-prod.mike-moh.workers.dev',
    schools: schools,
    family: [],
    rosterExtra: [],
    templates: [
      { id: 'remind', name: 'Class reminder', body: 'See you at class. Please arrive a few minutes early.' },
      { id: 'ready', name: 'Pickup ready', body: 'Your Pro Shop order is ready at the front desk.' },
      { id: 'trial', name: 'Trial thanks', body: 'Thanks for coming in. Reply here if you want to book another class.' },
    ],
    emailCodes: [
      { code: 'booking_confirmation', name: 'Booking confirmation' },
      { code: 'class_reminder', name: 'Class reminder' },
      { code: 'receipt', name: 'Receipt' },
      { code: 'failed_payment', name: 'Failed payment' },
      { code: 'new_member_staff_alert', name: 'New member staff alert' },
    ],
    financials: {
      collectedCents: 0,
      lastMonthCents: 0,
      scheduledCents: 0,
      pastDueCents: 0,
      categories: [{ name: 'Tuition', cents: 0 }],
      soldBy: [],
    },
    tuitionNote: 'Belt testing is included with tuition.',
  };
  root.CrmSampleRoster = {
    members: function () { return []; },
    member: function () { return null; },
    selectedMembers: function () { return []; },
    membersHtml: function () { return ''; },
    campHtml: function () { return ''; },
    nmaHtml: function () { return ''; },
    legacyRosterHtml: function () { return ''; },
    profileFamilyHtml: function (who, ui) {
      function text(value) {
        return String(value == null ? '' : value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }
      var pack = ui && ui.memberDesk && who && ui.memberDesk[who.id];
      if (!pack || !pack.family) return '<h2>Family</h2><p class="quiet">Loading family.</p>';
      var members = (pack.family.members || []).map(function (row) {
        return '<div class="card"><strong>' + text(row.firstName) + ' ' + text(row.lastName) + '</strong><div class="meta">' + text(row.status) + '</div></div>';
      }).join('');
      var guardians = (pack.family.guardians || []).map(function (row) {
        return '<div class="card"><strong>' + text(row.firstName) + ' ' + text(row.lastName) + '</strong><div class="meta">' + text(row.role || 'guardian') + '</div></div>';
      }).join('');
      // The student info panel already lists parents with their phone and email.
      if (pack.profile) guardians = '';
      if (!members && !guardians) return '<h2>Family</h2><p class="quiet">No family links on file.</p>';
      return '<h2>Family</h2>' + guardians + members;
    },
    familyRequest: function () { return null; },
    handle: function () { return false; },
    homeHtml: function () { return ''; },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
