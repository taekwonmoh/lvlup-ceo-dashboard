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
  };
  root.CrmSampleRoster = {
    members: function () { return []; },
    member: function () { return null; },
    selectedMembers: function () { return []; },
    membersHtml: function () { return ''; },
    campHtml: function () { return ''; },
    nmaHtml: function () { return ''; },
    legacyRosterHtml: function () { return ''; },
    profileFamilyHtml: function () { return ''; },
    familyRequest: function () { return null; },
    handle: function () { return false; },
    homeHtml: function () { return ''; },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
