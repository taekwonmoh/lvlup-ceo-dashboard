/* Who needs a word more than the clock record says. One list for the classic dashboard and for the schedule in
 * the CRM. It was moved out of classic.html, so nobody is written down twice.
 *
 * Display and schedule only. No clock record is changed by it, and no login is given by it.
 * For somebody new, do not add a line here: write `name` in full, and use `schedLocs` or `schedAll` on the
 * clock record (Staff schedule, People and setup, "Also works at"). Then this file can go one day. */
(function (root) {
  // Whole-name labels, by clock id or by email. The stored clock name is not rewritten.
  var full = {
    tc_muloo5prks0u: 'Sue Kondratowicz',
    'msk.lvlupma@gmail.com': 'Sue Kondratowicz',
  };
  // Surnames supplied for a one-word clock name. A stored name that already has a last name is kept.
  var last = {
    tc_bryan: 'Goad', 'bgoad.lvlupma@gmail.com': 'Goad',                 // “Bryan Goad”, Mr. Goad, hbGuessSeat goad
    tc_joey: 'Zaworski', 'jz.lvlupma@gmail.com': 'Zaworski',             // hbGuessSeat zaworski → joeyZ
    tc_miranda: 'Smith', 'msmith.lvlupma@gmail.com': 'Smith',            // Ms. Smith, hbGuessSeat smith → mirandaS
    tc_ash: 'Mouille', 'amouille.lvlupma@gmail.com': 'Mouille',
    tc_mumrsmkzjt7z: 'Trevino', 'ctrevino.lvlupma@gmail.com': 'Trevino',
    tc_mario: 'Sanchez', 'mariosanchez566@gmail.com': 'Sanchez',
    tc_muq58dnhkazw: 'Hoefling', 'ahoefling7@gmail.com': 'Hoefling',
    tc_ruthe: 'Sagartz', 'ruthe.sagartz@gmail.com': 'Sagartz',
  };
  root.LvlupClockPeople = {
    // Not people. They are on no schedule and no clock.
    off: ['tc_jam', 'tc_grokbot'],
    full: full,
    last: last,
    // A second record of somebody, without a school. Punches and history stay. `bare` is a first name with no school and no email.
    hidden: { ids: ['tc_mvvjbiq88fhd'], bare: ['meredith'] },
    // May be scheduled at `loc` before the first shift there. `posted`: also on the posted board of that school.
    also: [
      { loc: 'eastmad', ids: ['tc_tarik'], emails: ['tmurrell.lvlupma@gmail.com'], nameHas: 'murrell' },
      { loc: 'goninjaW', ids: ['tc_muq58dnhkazw'], emails: ['ahoefling7@gmail.com'], posted: true },
    ],
  };
})(typeof window !== 'undefined' ? window : globalThis);
