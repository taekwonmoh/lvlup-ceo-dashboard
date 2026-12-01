/* Sample studio counts as of Nov 30, 2026 (GymDesk, approximate program split).
   Counts only. Names, ids, and camp bookings are generated from this file.
   This file does not connect to GymDesk, Firebase, or Supabase. */
(function (root) {
  root.CRM_GYMDESK_COUNTS = {
    asOf: '2026-11-30',
    label: 'as of Nov 30, 2026 (GymDesk, approximate program split)',
    banner: 'Sample names, real counts as of Nov 30, 2026',
    activeExcludes: ['frozen', 'canceled'],
    lvlupActive: 691,
    schools: {
      waunakee: {
        name: 'Waunakee',
        brand: 'LVLUP',
        active: { tkdOnly: 317, fitboxingOnly: 25, both: 21, neither: 4 },
        frozen: 4,
      },
      verona: {
        name: 'Verona',
        brand: 'LVLUP',
        active: { tkdOnly: 145, fitboxingOnly: 0, both: 0, neither: 3 },
        frozen: 3,
      },
      eastmad: {
        name: 'East Madison',
        brand: 'LVLUP',
        active: { tkdOnly: 77, fitboxingOnly: 0, both: 0, neither: 0 },
        frozen: 0,
      },
      deforest: {
        name: 'DeForest',
        brand: 'LVLUP',
        active: { tkdOnly: 99, fitboxingOnly: 0, both: 0, neither: 0 },
        frozen: 0,
      },
      goninjaW: {
        name: 'Go Ninja Waunakee',
        brand: 'Go Ninja',
        active: {
          movementOnly: 101,
          movementAndAfterschool: 21,
          movementAndWaitlist: 1,
          afterschoolOnly: 9,
          noProgram: 20,
        },
        movementAcademy: 123,
        afterschool2026: 30,
        frozen: 0,
      },
      goninjaV: {
        name: 'Go Ninja Verona',
        brand: 'Go Ninja',
        active: { movementOnly: 77 },
        movementAcademy: 77,
        afterschool2026: 0,
        frozen: 0,
      },
    },
    camps: {
      season: 2026,
      totalCamperWeeks: 460,
      totalUniqueCampers: 226,
      totalUniqueApprox: true,
      crossSchoolCampers: 16,
      weeks: [
        { id: '2026-06-15', start: '2026-06-15', end: '2026-06-19', label: 'Jun 15-19' },
        { id: '2026-06-22', start: '2026-06-22', end: '2026-06-26', label: 'Jun 22-26' },
        { id: '2026-06-29', start: '2026-06-29', end: '2026-07-03', label: 'Jun 29-Jul 3' },
        { id: '2026-07-06', start: '2026-07-06', end: '2026-07-10', label: 'Jul 6-10' },
        { id: '2026-07-13', start: '2026-07-13', end: '2026-07-17', label: 'Jul 13-17' },
        { id: '2026-07-20', start: '2026-07-20', end: '2026-07-24', label: 'Jul 20-24' },
        { id: '2026-07-27', start: '2026-07-27', end: '2026-07-31', label: 'Jul 27-31' },
        { id: '2026-08-03', start: '2026-08-03', end: '2026-08-07', label: 'Aug 3-7' },
        { id: '2026-08-10', start: '2026-08-10', end: '2026-08-14', label: 'Aug 10-14' },
        { id: '2026-08-17', start: '2026-08-17', end: '2026-08-21', label: 'Aug 17-21' },
        { id: '2026-08-24', start: '2026-08-24', end: '2026-08-28', label: 'Aug 24-28' },
      ],
      programs: [
        {
          id: 'gnw-summer',
          school: 'goninjaW',
          name: 'Summer Camp',
          uniqueCampers: 107,
          weeks: {
            '2026-06-15': 26, '2026-06-22': 16, '2026-06-29': 20, '2026-07-06': 22,
            '2026-07-13': 19, '2026-07-20': 25, '2026-07-27': 23, '2026-08-03': 39,
            '2026-08-10': 40, '2026-08-17': 40, '2026-08-24': 42,
          },
        },
        {
          id: 'gnv-summer',
          school: 'goninjaV',
          name: 'Summer Camp',
          uniqueCampers: 36,
          weeks: { '2026-08-03': 6, '2026-08-10': 13, '2026-08-17': 12, '2026-08-24': 18 },
        },
        {
          id: 'wau-rat',
          school: 'waunakee',
          name: 'RAT Camp',
          uniqueCampers: 48,
          confirmed: true,
          weeks: { '2026-06-22': 48 },
        },
        {
          id: 'ver-rat',
          school: 'verona',
          name: 'RAT Camp',
          uniqueCampers: 31,
          confirmed: true,
          weeks: { '2026-08-17': 31 },
        },
        {
          id: 'emd-rat',
          school: 'eastmad',
          name: 'RAT Camp',
          uniqueCampers: 20,
          confirmed: true,
          weeks: { '2026-08-10': 20 },
        },
      ],
      /* How the sample bookings share people so the cross-school total is 226.
         A pair count is kids who attend both programs. It is not a list of people. */
      pairs: [
        { from: 'gnw-summer', to: 'wau-rat', count: 6 },
        { from: 'gnw-summer', to: 'emd-rat', count: 4 },
        { from: 'gnw-summer', to: 'ver-rat', count: 3 },
        { from: 'gnv-summer', to: 'wau-rat', count: 2 },
        { from: 'ver-rat', to: 'emd-rat', count: 1 },
      ],
    },
    nma: {
      current: [],
      upcoming: [
        { id: 'nma-56-mon', school: 'goninjaW', ages: '5-6', day: 'Mon', start: '2027-01-11', end: '2027-03-01', label: 'Jan 11, 2027 – Mar 1, 2027', enrolled: 3, capacity: 10 },
        { id: 'nma-56-thu', school: 'goninjaW', ages: '5-6', day: 'Thu', start: '2027-01-14', end: '2027-03-04', label: 'Jan 14, 2027 – Mar 4, 2027', enrolled: 1, capacity: 10 },
        { id: 'nma-67-mon', school: 'goninjaW', ages: '6-7', day: 'Mon', start: '2027-01-11', end: '2027-03-01', label: 'Jan 11, 2027 – Mar 1, 2027', enrolled: 5, capacity: 10 },
        { id: 'nma-67-thu', school: 'goninjaW', ages: '6-7', day: 'Thu', start: '2027-01-14', end: '2027-03-04', label: 'Jan 14, 2027 – Mar 4, 2027', enrolled: 3, capacity: 10 },
        { id: 'nma-812-mon', school: 'goninjaW', ages: '8-12', day: 'Mon', start: '2027-01-11', end: '2027-03-01', label: 'Jan 11, 2027 – Mar 1, 2027', enrolled: 1, capacity: 12 },
      ],
      past: [
        { id: 'nma-past-gnw-812', school: 'goninjaW', ages: '8-12', day: 'Mon', enrolled: 15, datesUnknown: true, expired: true },
        { id: 'nma-past-gnv-45', school: 'goninjaV', ages: '4-5', enrolled: 18, datesUnknown: true, expired: true },
        { id: 'nma-past-gnv-46', school: 'goninjaV', ages: '4-6', enrolled: 17, datesUnknown: true, expired: true },
        { id: 'nma-past-gnv-67', school: 'goninjaV', ages: '6-7', enrolled: 26, datesUnknown: true, expired: true },
        { id: 'nma-past-gnv-8', school: 'goninjaV', ages: '8+', enrolled: 38, datesUnknown: true, expired: true },
      ],
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
