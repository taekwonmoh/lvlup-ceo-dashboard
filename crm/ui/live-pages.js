/* The pages a signed-in school may open on the live desk. A page that still runs on made-up
 * people or numbers is not listed, so the menu, the tabs, Find, and saved links all skip it.
 * The preview studio shows every page. */
(function (root) {
  var READY = {
    tab: ['today', 'radar', 'referrals', 'badges', 'lifelinks', 'family-requests', 'family-groups', 'schedule', 'people', 'events', 'private-lessons', 'inbox', 'pos', 'floor', 'money', 'waivers', 'memberships', 'afterschool', 'camps', 'nights', 'academy', 'my-schedule', 'time-off', 'staff-schedule', 'hours', 'prices', 'staff'],
    people: ['members', 'cancels', 'leads', 'pipeline', 'audience', 'ads', 'map', 'funnel', 'belttest', 'settings', 'first-classes', 'lead-duplicates'],
    floor: ['door', 'dunning', 'rescue'],
    inbox: ['history', 'family', 'compose', 'newsletters'],
    money: ['billing', 'doing', 'run', 'transactions', 'tax'],
  };
  // Staff clock in on the dashboard kiosk. Payroll reads those hours.
  var CLOCK_URL = '/#clock';
  /** The scheduler of the classic dashboard. It is linked while the CRM's own shift pages are off. */
  var SCHEDULE_URL = '/classic.html#schedule';
  // /#clock stays the public kiosk address. The front door opens /classic.html#clock.

  function live() { return root.CRM_LIVE_DESK === true; }
  function ready(kind, id) { return !live() || READY[kind].indexOf(id) >= 0; }

  /** Runs before every draw. An old link or a saved view lands on the nearest real page. */
  function settle(ui) {
    if (!live()) return;
    ui.profileScreen = '';
    if (ui.todayView === 'tasks') ui.todayView = 'desk';
    if (!ready('tab', ui.tab)) ui.tab = 'today';
    if (ui.peopleView && !ready('people', ui.peopleView)) ui.peopleView = 'members';
    if (ui.inboxView && !ready('inbox', ui.inboxView)) ui.inboxView = 'history';
    if (ui.moneyView && !ready('money', ui.moneyView)) ui.moneyView = 'billing';
  }

  root.CrmLivePages = { live: live, ready: ready, settle: settle, list: function (kind) { return READY[kind].slice(); }, clockUrl: CLOCK_URL, scheduleUrl: SCHEDULE_URL };
})(typeof window !== 'undefined' ? window : globalThis);
