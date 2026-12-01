/* Canonical prices shared across the CRM preview surfaces (the enroll flow, the
 * Go Ninja web page, and the household-discount card) so the same offering never
 * shows two different prices. Sample where noted — change a confirmed rate here
 * and every surface updates. */
(function (root) {
  'use strict';
  root.CrmPrices = {
    goninja: {
      academyAges57Cents: 13900,    // Movement Academy, 8-week session (sample — verify)
      academyAges812Cents: 15900,   // (sample — verify)
      academyUnit: 'per 8-week session',
      afterSchoolWeekCents: 12900,  // per week (sample — verify)
      campWeekCents: 29900,         // Jun–Jul
      campAugustWeekCents: 31900,   // Aug
      partyBaseCents: 29900,        // "Charge Everyone", up to 20 kids
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
